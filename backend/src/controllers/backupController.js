import fs from 'fs';
import fsp from 'fs/promises';
import mongoose from 'mongoose';
import BackupConnection from '../models/BackupConnection.js';
import BackupJob from '../models/BackupJob.js';
import { encryptCredentials } from '../libs/backup/keyManager.js';
import {
    buildGoogleAuthUrl,
    verifyOAuthState,
    exchangeAuthCode,
    ensureBackupFolder,
    listDriveBackups,
    deleteDriveBackup,
    revokeGoogleConnection,
} from '../libs/backup/googleDriveProvider.js';
import { enqueueBackupTask, cancelQueuedOrRunningJob } from '../libs/backup/backupQueue.js';
import { runBackupJob } from '../libs/backup/backupWorker.js';
import { runRestoreJob } from '../libs/backup/restoreWorker.js';

const unlinkQuiet = (p) => {
    if (p) fs.unlink(p, () => {});
};

// GET /api/backups/google-drive/status
export const getGoogleDriveStatus = async (req, res) => {
    try {
        const conn = await BackupConnection.findOne({
            userId: req.user._id,
            provider: 'google_drive',
        }).lean();

        if (!conn) {
            return res.status(200).json({
                connected: false,
                status: 'disconnected',
                accountLabel: null,
                lastBackupAt: null,
            });
        }

        return res.status(200).json({
            connected: conn.status === 'connected',
            status: conn.status,
            accountLabel: conn.accountLabel || null,
            lastBackupAt: conn.lastBackupAt || null,
        });
    } catch (error) {
        console.error('Loi getGoogleDriveStatus', error);
        return res.status(500).json({ message: 'Lỗi hệ thống' });
    }
};

// GET /api/backups/google-drive/auth-url
export const getGoogleDriveAuthUrl = async (req, res) => {
    try {
        const { authUrl } = buildGoogleAuthUrl(req.user._id);
        return res.status(200).json({ authUrl });
    } catch (error) {
        if (error.code === 'GOOGLE_OAUTH_NOT_CONFIGURED') {
            return res.status(503).json({ message: error.message });
        }
        console.error('Loi getGoogleDriveAuthUrl', error);
        return res.status(500).json({ message: 'Lỗi hệ thống' });
    }
};

const saveGoogleConnection = async (userId, tokenData) => {
    const existing = await BackupConnection.findOne({
        userId,
        provider: 'google_drive',
    }).select('+encryptedCredentials');

    let prevRefreshToken = null;
    if (existing?.encryptedCredentials) {
        try {
            const { decryptCredentials } = await import('../libs/backup/keyManager.js');
            prevRefreshToken = decryptCredentials(existing.encryptedCredentials)?.refreshToken || null;
        } catch {
            // bỏ qua
        }
    }

    const encryptedCredentials = encryptCredentials({
        accessToken: tokenData.accessToken,
        refreshToken: tokenData.refreshToken || prevRefreshToken,
        expiryDate: tokenData.expiryDate,
        scope: tokenData.scope,
        folderId: null,
    });

    const conn = await BackupConnection.findOneAndUpdate(
        { userId, provider: 'google_drive' },
        {
            $set: {
                status: 'connected',
                accountLabel: tokenData.email || existing?.accountLabel || 'Google Drive',
                encryptedCredentials,
            },
        },
        { upsert: true, returnDocument: 'after' }
    ).select('+encryptedCredentials');

    await ensureBackupFolder(conn);
    return conn;
};

// GET /api/backups/google-drive/callback (Public — xác thực qua state đã ký HMAC)
export const googleDriveCallback = async (req, res) => {
    try {
        const { code, state, error: oauthErr } = req.query;
        if (oauthErr) {
            return res.status(400).json({ message: `Google từ chối ủy quyền: ${oauthErr}` });
        }
        const verified = verifyOAuthState(state);
        if (!verified || !code) {
            return res.status(400).json({ message: 'Tham số OAuth state hoặc code không hợp lệ' });
        }

        const tokenData = await exchangeAuthCode({ code: String(code), isMobileSdk: false });
        await saveGoogleConnection(verified.userId, tokenData);

        const appRedirect = process.env.BACKUP_OAUTH_SUCCESS_REDIRECT || 'mychat://backup-connected?provider=google_drive';
        return res.redirect(302, appRedirect);
    } catch (error) {
        console.error('Loi googleDriveCallback', error);
        return res.status(400).json({ message: error.message || 'Kết nối Google Drive thất bại' });
    }
};

// POST /api/backups/google-drive/connect  { authCode } (KHÔNG nhận redirectUri từ client)
export const connectGoogleDriveSdk = async (req, res) => {
    try {
        const authCode = String(req.body?.authCode ?? '').trim();
        if (!authCode) {
            return res.status(400).json({ message: 'Thiếu authCode' });
        }

        const tokenData = await exchangeAuthCode({ code: authCode, isMobileSdk: true });
        const conn = await saveGoogleConnection(req.user._id, tokenData);

        return res.status(200).json({
            connected: true,
            status: conn.status,
            accountLabel: conn.accountLabel,
        });
    } catch (error) {
        if (error.code === 'GOOGLE_OAUTH_NOT_CONFIGURED') {
            return res.status(503).json({ message: error.message });
        }
        console.error('Loi connectGoogleDriveSdk', error);
        return res.status(400).json({ message: error.message || 'Kết nối Google Drive thất bại' });
    }
};

// DELETE /api/backups/google-drive
export const disconnectGoogleDrive = async (req, res) => {
    try {
        const conn = await BackupConnection.findOne({
            userId: req.user._id,
            provider: 'google_drive',
        }).select('+encryptedCredentials');

        if (conn) {
            await revokeGoogleConnection(conn);
            await BackupConnection.deleteOne({ _id: conn._id });
        }
        return res.status(200).json({ message: 'Đã ngắt kết nối Google Drive' });
    } catch (error) {
        console.error('Loi disconnectGoogleDrive', error);
        return res.status(500).json({ message: 'Lỗi hệ thống' });
    }
};

// GET /api/backups/google-drive/files
export const listGoogleDriveFiles = async (req, res) => {
    try {
        const conn = await BackupConnection.findOne({
            userId: req.user._id,
            provider: 'google_drive',
            status: 'connected',
        }).select('+encryptedCredentials');
        if (!conn) {
            return res.status(400).json({ message: 'Chưa kết nối Google Drive' });
        }

        const files = await listDriveBackups(conn);
        return res.status(200).json({ files });
    } catch (error) {
        if (error.code === 'PROVIDER_AUTH_REVOKED') {
            return res.status(401).json({ message: error.message, code: error.code });
        }
        console.error('Loi listGoogleDriveFiles', error);
        return res.status(500).json({ message: 'Lỗi hệ thống' });
    }
};

// DELETE /api/backups/google-drive/files/:fileId
export const deleteGoogleDriveFile = async (req, res) => {
    try {
        const { fileId } = req.params;
        if (!fileId || !/^[a-zA-Z0-9_-]{5,128}$/.test(fileId)) {
            return res.status(400).json({ message: 'fileId không hợp lệ' });
        }

        const conn = await BackupConnection.findOne({
            userId: req.user._id,
            provider: 'google_drive',
            status: 'connected',
        }).select('+encryptedCredentials');
        if (!conn) {
            return res.status(400).json({ message: 'Chưa kết nối Google Drive' });
        }

        await deleteDriveBackup(conn, fileId);
        return res.status(200).json({ message: 'Đã xóa bản sao lưu trên Google Drive' });
    } catch (error) {
        if (error.code === 'NOT_FOUND') return res.status(404).json({ message: error.message });
        if (error.code === 'FORBIDDEN') return res.status(403).json({ message: error.message });
        if (error.code === 'PROVIDER_AUTH_REVOKED') {
            return res.status(401).json({ message: error.message, code: error.code });
        }
        console.error('Loi deleteGoogleDriveFile', error);
        return res.status(500).json({ message: 'Lỗi hệ thống' });
    }
};

// POST /api/backups/run  { provider: 'google_drive'|'local', includeMedia?, conversationIds?, passphrase? }
export const startBackup = async (req, res) => {
    try {
        const me = req.user._id;
        const provider = req.body?.provider === 'google_drive' ? 'google_drive' : req.body?.provider === 'local' ? 'local' : null;
        if (!provider) {
            return res.status(400).json({ message: 'provider phải là google_drive hoặc local' });
        }

        if (provider === 'google_drive') {
            const connected = await BackupConnection.exists({
                userId: me,
                provider: 'google_drive',
                status: 'connected',
            });
            if (!connected) {
                return res.status(400).json({ message: 'Vui lòng kết nối Google Drive trước khi sao lưu' });
            }
        }

        const passphrase =
            typeof req.body?.passphrase === 'string' && req.body.passphrase.length > 0
                ? req.body.passphrase
                : null;
        if (passphrase && passphrase.length < 6) {
            return res.status(400).json({ message: 'Mật khẩu mã hóa sao lưu tối thiểu 6 ký tự' });
        }

        const rawConvIds = Array.isArray(req.body?.conversationIds) ? req.body.conversationIds : [];
        const conversationIds = rawConvIds
            .filter((id) => mongoose.isValidObjectId(id))
            .map((id) => new mongoose.Types.ObjectId(id));

        const now = new Date();
        let job;
        try {
            job = await BackupJob.create({
                userId: me,
                provider,
                direction: 'backup',
                status: 'queued',
                stage: 'queued',
                progress: 0,
                cutoffAt: now,
                lastHeartbeatAt: now,
                options: {
                    includeMedia: Boolean(req.body?.includeMedia),
                    encrypted: Boolean(passphrase),
                    conversationIds,
                },
            });
        } catch (err) {
            if (err.code === 11000) {
                return res.status(409).json({
                    message: 'Bạn đang có một tiến trình sao lưu/khôi phục đang chạy',
                    code: 'BACKUP_ALREADY_RUNNING',
                });
            }
            throw err;
        }

        // Passphrase chỉ truyền trong RAM closure — tuyệt đối không lưu MongoDB/Redis/log
        let secretPassphrase = passphrase;
        enqueueBackupTask(job._id, async (signal) => {
            const p = secretPassphrase;
            secretPassphrase = null;
            await runBackupJob({ jobId: job._id, passphrase: p, signal });
        });

        return res.status(202).json({ job });
    } catch (error) {
        console.error('Loi startBackup', error);
        return res.status(500).json({ message: 'Lỗi hệ thống' });
    }
};

// GET /api/backups/local/:jobId/download (giữ file theo TTL 30 phút, hỗ trợ tải lại)
export const downloadLocalBackup = async (req, res) => {
    try {
        const { jobId } = req.params;
        if (!mongoose.isValidObjectId(jobId)) {
            return res.status(400).json({ message: 'jobId không hợp lệ' });
        }

        const job = await BackupJob.findOne({
            _id: jobId,
            userId: req.user._id,
            provider: 'local',
            direction: 'backup',
            status: 'completed',
        })
            .select('+localFilePath')
            .lean();

        if (!job || !job.localFilePath) {
            return res.status(404).json({ message: 'Không tìm thấy bản sao lưu cục bộ' });
        }
        if (job.localExpiresAt && new Date(job.localExpiresAt).getTime() < Date.now()) {
            return res.status(410).json({ message: 'Bản sao lưu cục bộ đã hết hạn, vui lòng tạo lại' });
        }

        let st;
        try {
            st = await fsp.stat(job.localFilePath);
        } catch {
            return res.status(404).json({ message: 'Tệp sao lưu không còn tồn tại trên máy chủ' });
        }

        const name = job.localFileName || `mychat-backup-${jobId}.mcbackup`;
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Content-Type', 'application/octet-stream');
        res.setHeader('Content-Length', st.size);
        res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
        return fs.createReadStream(job.localFilePath).pipe(res);
    } catch (error) {
        console.error('Loi downloadLocalBackup', error);
        return res.status(500).json({ message: 'Lỗi hệ thống' });
    }
};

// POST /api/backups/restore/google-drive  { remoteFileId, passphrase?, restoreMedia? }
export const startRestoreFromDrive = async (req, res) => {
    try {
        const me = req.user._id;
        const remoteFileId = String(req.body?.remoteFileId ?? '').trim();
        if (!remoteFileId || !/^[a-zA-Z0-9_-]{5,128}$/.test(remoteFileId)) {
            return res.status(400).json({ message: 'remoteFileId không hợp lệ' });
        }

        const connected = await BackupConnection.exists({
            userId: me,
            provider: 'google_drive',
            status: 'connected',
        });
        if (!connected) {
            return res.status(400).json({ message: 'Vui lòng kết nối Google Drive trước khi khôi phục' });
        }

        const passphrase =
            typeof req.body?.passphrase === 'string' && req.body.passphrase.length > 0
                ? req.body.passphrase
                : null;

        const now = new Date();
        let job;
        try {
            job = await BackupJob.create({
                userId: me,
                provider: 'google_drive',
                direction: 'restore',
                status: 'queued',
                stage: 'queued',
                progress: 0,
                lastHeartbeatAt: now,
                remoteFile: { fileId: remoteFileId },
                options: {
                    restoreMedia: req.body?.restoreMedia !== false,
                    encrypted: Boolean(passphrase),
                },
            });
        } catch (err) {
            if (err.code === 11000) {
                return res.status(409).json({
                    message: 'Bạn đang có một tiến trình sao lưu/khôi phục đang chạy',
                    code: 'BACKUP_ALREADY_RUNNING',
                });
            }
            throw err;
        }

        let secretPassphrase = passphrase;
        enqueueBackupTask(job._id, async (signal) => {
            const p = secretPassphrase;
            secretPassphrase = null;
            await runRestoreJob({ jobId: job._id, remoteFileId, passphrase: p, signal });
        });

        return res.status(202).json({ job });
    } catch (error) {
        console.error('Loi startRestoreFromDrive', error);
        return res.status(500).json({ message: 'Lỗi hệ thống' });
    }
};

// POST /api/backups/restore/local  (multipart field "backup", optional passphrase, restoreMedia)
export const startRestoreFromLocal = async (req, res) => {
    try {
        if (!req.file) {
            return res.status(400).json({ message: 'Chưa chọn tệp sao lưu (.mcbackup)' });
        }

        const me = req.user._id;
        const passphrase =
            typeof req.body?.passphrase === 'string' && req.body.passphrase.length > 0
                ? req.body.passphrase
                : null;
        const restoreMedia = req.body?.restoreMedia !== 'false' && req.body?.restoreMedia !== false;

        const now = new Date();
        let job;
        try {
            job = await BackupJob.create({
                userId: me,
                provider: 'local',
                direction: 'restore',
                status: 'queued',
                stage: 'queued',
                progress: 0,
                lastHeartbeatAt: now,
                options: {
                    restoreMedia,
                    encrypted: Boolean(passphrase),
                },
            });
        } catch (err) {
            unlinkQuiet(req.file.path);
            if (err.code === 11000) {
                return res.status(409).json({
                    message: 'Bạn đang có một tiến trình sao lưu/khôi phục đang chạy',
                    code: 'BACKUP_ALREADY_RUNNING',
                });
            }
            throw err;
        }

        const uploadedPath = req.file.path;
        let secretPassphrase = passphrase;
        enqueueBackupTask(job._id, async (signal) => {
            const p = secretPassphrase;
            secretPassphrase = null;
            await runRestoreJob({
                jobId: job._id,
                uploadedBackupPath: uploadedPath,
                passphrase: p,
                signal,
            });
        });

        return res.status(202).json({ job });
    } catch (error) {
        unlinkQuiet(req.file?.path);
        console.error('Loi startRestoreFromLocal', error);
        return res.status(500).json({ message: 'Lỗi hệ thống' });
    }
};

// POST /api/backups/jobs/:jobId/cancel
export const cancelBackupJob = async (req, res) => {
    try {
        const { jobId } = req.params;
        if (!mongoose.isValidObjectId(jobId)) {
            return res.status(400).json({ message: 'jobId không hợp lệ' });
        }

        const job = await BackupJob.findOne({
            _id: jobId,
            userId: req.user._id,
            status: { $in: ['queued', 'running'] },
        });
        if (!job) {
            return res.status(404).json({ message: 'Không tìm thấy tiến trình đang chạy' });
        }

        await BackupJob.updateOne({ _id: job._id }, { $set: { cancelRequested: true } });
        cancelQueuedOrRunningJob(job._id);

        return res.status(200).json({ message: 'Đã gửi yêu cầu hủy tiến trình' });
    } catch (error) {
        console.error('Loi cancelBackupJob', error);
        return res.status(500).json({ message: 'Lỗi hệ thống' });
    }
};

// GET /api/backups/jobs/active
export const getActiveBackupJob = async (req, res) => {
    try {
        const job = await BackupJob.findOne({
            userId: req.user._id,
            status: { $in: ['queued', 'running'] },
        }).lean();

        return res.status(200).json({ job: job || null });
    } catch (error) {
        console.error('Loi getActiveBackupJob', error);
        return res.status(500).json({ message: 'Lỗi hệ thống' });
    }
};

// GET /api/backups/jobs
export const listBackupJobs = async (req, res) => {
    try {
        const jobs = await BackupJob.find({ userId: req.user._id })
            .sort({ createdAt: -1 })
            .limit(30)
            .lean();
        return res.status(200).json({ jobs });
    } catch (error) {
        console.error('Loi listBackupJobs', error);
        return res.status(500).json({ message: 'Lỗi hệ thống' });
    }
};

// GET /api/backups/jobs/:jobId
export const getBackupJob = async (req, res) => {
    try {
        const { jobId } = req.params;
        if (!mongoose.isValidObjectId(jobId)) {
            return res.status(400).json({ message: 'jobId không hợp lệ' });
        }
        const job = await BackupJob.findOne({ _id: jobId, userId: req.user._id }).lean();
        if (!job) {
            return res.status(404).json({ message: 'Không tìm thấy tiến trình' });
        }
        return res.status(200).json({ job });
    } catch (error) {
        console.error('Loi getBackupJob', error);
        return res.status(500).json({ message: 'Lỗi hệ thống' });
    }
};
