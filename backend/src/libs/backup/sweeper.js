import fsp from 'fs/promises';
import path from 'path';
import BackupJob from '../../models/BackupJob.js';
import CallLog from '../../models/CallLog.js';
import { getBackupTempDir } from '../../middlewares/upload.js';
import { abortUploadSession } from './googleDriveProvider.js';

// Đóng các CallLog bị treo (ringing/ongoing) khi server restart làm mất CallManager trong RAM
export const recoverStaleCalls = async () => {
    const now = new Date();
    const res = await CallLog.updateMany(
        { status: { $in: ['ringing', 'ongoing'] } },
        { $set: { status: 'ended', endedAt: now } }
    );
    return res.modifiedCount || 0;
};

const LEASE_EXPIRE_MS = 2 * 60 * 1000; // 2 phút
const ORPHAN_FILE_MAX_AGE_MS = 60 * 60 * 1000; // 1 giờ
const SWEEP_INTERVAL_MS = 10 * 60 * 1000; // 10 phút

let sweepTimer = null;

// Dọn các job bị treo (crash/restart) có lastHeartbeatAt quá hạn lease
export const recoverStaleJobs = async () => {
    const staleBefore = new Date(Date.now() - LEASE_EXPIRE_MS);
    const staleJobs = await BackupJob.find({
        status: { $in: ['queued', 'running'] },
        $or: [
            { lastHeartbeatAt: { $lt: staleBefore } },
            { lastHeartbeatAt: { $exists: false }, createdAt: { $lt: staleBefore } },
        ],
    });

    for (const job of staleJobs) {
        if (job.uploadSession?.sessionUri) {
            await abortUploadSession(job.uploadSession.sessionUri).catch(() => {});
        }
        await BackupJob.updateOne(
            { _id: job._id },
            {
                $set: {
                    status: 'failed',
                    errorCode: 'WORKER_CRASHED',
                    errorMessage: 'Tiến trình sao lưu bị gián đoạn do máy chủ khởi động lại',
                    completedAt: new Date(),
                },
            }
        );
    }
    return staleJobs.length;
};

// Dọn tệp tạm quá TTL 30 phút và tệp mồ côi trong /tmp/mychat-backups
export const sweepBackupTempDir = async ({ maxOrphanAgeMs = ORPHAN_FILE_MAX_AGE_MS } = {}) => {
    const dir = getBackupTempDir();
    const now = new Date();
    let deleted = 0;

    // 1. Xóa các bản local export đã quá hạn localExpiresAt
    const expiredLocalJobs = await BackupJob.find({
        provider: 'local',
        direction: 'backup',
        localExpiresAt: { $lt: now },
        localFilePath: { $exists: true, $ne: null },
    }).select('+localFilePath');

    for (const job of expiredLocalJobs) {
        if (job.localFilePath) {
            await fsp.unlink(job.localFilePath).catch(() => {});
            deleted++;
        }
        await BackupJob.updateOne(
            { _id: job._id },
            { $unset: { localFilePath: '' } }
        );
    }

    // 2. Tập các file đang còn hợp lệ (job running hoặc local còn hạn)
    const activeJobs = await BackupJob.find({
        $or: [
            { status: { $in: ['queued', 'running'] } },
            { localExpiresAt: { $gte: now }, localFilePath: { $exists: true, $ne: null } },
        ],
    })
        .select('+localFilePath')
        .lean();

    const keepPaths = new Set(activeJobs.map((j) => j.localFilePath && path.resolve(j.localFilePath)).filter(Boolean));

    // 3. Quét thư mục tạm xóa file mồ côi quá hạn
    let entries = [];
    try {
        entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
        return deleted;
    }

    for (const ent of entries) {
        if (!ent.isFile()) continue;
        const full = path.resolve(dir, ent.name);
        if (keepPaths.has(full)) continue;
        try {
            const st = await fsp.stat(full);
            if (Date.now() - st.mtimeMs >= maxOrphanAgeMs) {
                await fsp.unlink(full).catch(() => {});
                deleted++;
            }
        } catch {
            // file đã bị xóa
        }
    }

    return deleted;
};

export const startBackupSweeper = () => {
    if (sweepTimer) return;
    // Chạy ngay lúc boot: dọn BackupJob treo, CallLog treo và file tạm quá hạn
    recoverStaleJobs()
        .then(() => recoverStaleCalls())
        .then(() => sweepBackupTempDir())
        .catch((err) => console.error('[backup-sweeper] Loi boot sweep:', err));

    sweepTimer = setInterval(() => {
        sweepBackupTempDir().catch((err) => console.error('[backup-sweeper] Loi periodic sweep:', err));
    }, SWEEP_INTERVAL_MS);
    if (typeof sweepTimer.unref === 'function') sweepTimer.unref();
};

export const stopBackupSweeper = () => {
    if (sweepTimer) {
        clearInterval(sweepTimer);
        sweepTimer = null;
    }
};
