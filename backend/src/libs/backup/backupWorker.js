import fs from 'fs';
import fsp from 'fs/promises';
import path from 'path';
import crypto from 'crypto';
import { ZipArchive } from 'archiver';
import mongoose from 'mongoose';
import Conversation from '../../models/Conversation.js';
import Message from '../../models/Message.js';
import BackupConnection from '../../models/BackupConnection.js';
import BackupJob from '../../models/BackupJob.js';
import { getStorage, isValidStorageKey } from '../storage/index.js';
import { getBackupTempDir, MAX_BACKUP_BYTES } from '../../middlewares/upload.js';
import { getMemberMeta, buildVisibilityDateFilter } from '../chatHelpers.js';
import { signManifest } from './keyManager.js';
import { wrapBackupFile, sha256File } from './backupCrypto.js';
import { uploadStagedFileToDrive, abortUploadSession } from './googleDriveProvider.js';
import { emitToUser } from '../../socket/io.js';

const KEYSET_BATCH_SIZE = 500;
const LOCAL_EXPORT_TTL_MS = 30 * 60 * 1000; // 30 phút (không xóa ngay sau khi tải)
const HEARTBEAT_INTERVAL_MS = 15_000;

const checkAborted = (signal) => {
    if (signal?.aborted) {
        const err = new Error('Đã hủy tiến trình sao lưu');
        err.code = 'ABORTED';
        throw err;
    }
};

const emitProgress = async (job, { stage, progress, processedMessages, totalMessages }) => {
    await BackupJob.updateOne(
        { _id: job._id },
        {
            $set: {
                stage,
                progress: Math.min(100, Math.max(0, Math.round(progress))),
                lastHeartbeatAt: new Date(),
            },
        }
    );
    emitToUser(job.userId, 'backup:progress', {
        jobId: String(job._id),
        direction: 'backup',
        stage,
        progress: Math.min(100, Math.max(0, Math.round(progress))),
        processedMessages,
        totalMessages,
    });
};

// Allowlist message export — tuyệt đối không ghi imageUrl hay sticker.url tự do
const sanitizeMessageForExport = (m) => {
    const out = {
        _id: String(m._id),
        conversation: String(m.conversation),
        sender: String(m.sender),
        type: m.type,
        createdAt: new Date(m.createdAt).toISOString(),
        updatedAt: new Date(m.updatedAt || m.createdAt).toISOString(),
    };
    if (m.text !== undefined) out.text = m.text;
    if (m.attachment?.key && isValidStorageKey(m.attachment.key)) {
        out.attachment = {
            key: m.attachment.key,
            fileName: m.attachment.fileName,
            mimeType: m.attachment.mimeType,
            size: m.attachment.size,
            ...(m.attachment.duration !== undefined ? { duration: m.attachment.duration } : {}),
            ...(m.attachment.waveform !== undefined ? { waveform: m.attachment.waveform } : {}),
            ...(m.attachment.width !== undefined ? { width: m.attachment.width } : {}),
            ...(m.attachment.height !== undefined ? { height: m.attachment.height } : {}),
            ...(m.attachment.thumbnailKey && isValidStorageKey(m.attachment.thumbnailKey)
                ? { thumbnailKey: m.attachment.thumbnailKey }
                : {}),
        };
    }
    if (m.sticker?.packId && m.sticker?.stickerId) {
        out.sticker = { packId: m.sticker.packId, stickerId: m.sticker.stickerId };
    }
    if (m.location && Number.isFinite(m.location.lat) && Number.isFinite(m.location.lng)) {
        out.location = {
            lat: m.location.lat,
            lng: m.location.lng,
            ...(m.location.address ? { address: m.location.address } : {}),
        };
    }
    if (m.callInfo) {
        // Không đưa callId vì CallLog không nằm trong bản sao lưu
        out.callInfo = {
            mediaType: m.callInfo.mediaType,
            status: m.callInfo.status,
            durationSec: m.callInfo.durationSec || 0,
        };
    }
    if (m.systemAction?.code) {
        out.systemAction = {
            code: m.systemAction.code,
            ...(m.systemAction.actorId ? { actorId: String(m.systemAction.actorId) } : {}),
            ...(Array.isArray(m.systemAction.targetIds)
                ? { targetIds: m.systemAction.targetIds.map((x) => String(x)) }
                : {}),
            ...(m.systemAction.meta ? { meta: m.systemAction.meta } : {}),
        };
    }
    return out;
};

const combineDateFilter = (visFilter, cutoffAt) => {
    const f = { $lte: cutoffAt };
    if (visFilter?.$gt) f.$gt = visFilter.$gt;
    if (visFilter?.$gte) f.$gte = visFilter.$gte;
    return f;
};

export const runBackupJob = async ({ jobId, passphrase = null, signal }) => {
    const job = await BackupJob.findById(jobId);
    if (!job) return;

    const tempDir = getBackupTempDir();
    const rawZipPath = path.join(tempDir, `backup-${job._id}.zip`);
    const msgsTmpPath = path.join(tempDir, `msgs-${job._id}.jsonl`);
    const stagedMcbackupPath = path.join(tempDir, `backup-${job._id}.mcbackup`);
    let keepLocalFile = false;
    let sessionUri = null;

    const heartbeat = setInterval(() => {
        BackupJob.updateOne({ _id: job._id }, { $set: { lastHeartbeatAt: new Date() } }).catch(() => {});
    }, HEARTBEAT_INTERVAL_MS);
    if (typeof heartbeat.unref === 'function') heartbeat.unref();

    try {
        checkAborted(signal);
        const now = new Date();
        const cutoffAt = job.cutoffAt || now;
        await BackupJob.updateOne(
            { _id: job._id },
            {
                $set: {
                    status: 'running',
                    stage: 'preflight',
                    progress: 2,
                    startedAt: now,
                    lastHeartbeatAt: now,
                    cutoffAt,
                },
            }
        );

        let driveConn = null;
        if (job.provider === 'google_drive') {
            driveConn = await BackupConnection.findOne({
                userId: job.userId,
                provider: 'google_drive',
                status: 'connected',
            }).select('+encryptedCredentials');
            if (!driveConn) {
                const err = new Error('Chưa kết nối tài khoản Google Drive');
                err.code = 'PROVIDER_NOT_CONNECTED';
                throw err;
            }
        }

        // 1. Lấy các hội thoại mà user là thành viên tại mốc cutoffAt
        const convFilter = {
            participants: job.userId,
            createdAt: { $lte: cutoffAt },
        };
        if (job.options?.conversationIds?.length > 0) {
            convFilter._id = { $in: job.options.conversationIds };
        }
        const conversations = await Conversation.find(convFilter).lean();

        // 2. Pre-flight Size Check (ước lượng dung lượng trước khi nén)
        let totalMessagesEstimate = 0;
        let totalMediaBytesEstimate = 0;
        const convMetaFilters = new Map(); // convId -> createdAt filter

        for (const conv of conversations) {
            const meta = getMemberMeta(conv, job.userId);
            const visFilter = buildVisibilityDateFilter(meta);
            const dateFilter = combineDateFilter(visFilter, cutoffAt);
            convMetaFilters.set(String(conv._id), dateFilter);

            const msgMatch = { conversation: conv._id, createdAt: dateFilter };
            const count = await Message.countDocuments(msgMatch);
            totalMessagesEstimate += count;

            if (job.options?.includeMedia && count > 0) {
                const agg = await Message.aggregate([
                    { $match: { ...msgMatch, 'attachment.size': { $gt: 0 } } },
                    { $group: { _id: null, total: { $sum: '$attachment.size' } } },
                ]);
                totalMediaBytesEstimate += agg[0]?.total || 0;
            }
        }

        const estimatedBytes = totalMediaBytesEstimate + totalMessagesEstimate * 512;
        if (estimatedBytes > MAX_BACKUP_BYTES) {
            const err = new Error('Ước lượng dung lượng sao lưu vượt quá giới hạn 80MB');
            err.code = 'BACKUP_SIZE_LIMIT_EXCEEDED';
            throw err;
        }

        await emitProgress(job, {
            stage: 'exporting_db',
            progress: 10,
            processedMessages: 0,
            totalMessages: totalMessagesEstimate,
        });

        // 3. Xuất messages.jsonl bằng Keyset Pagination (500/lô — không bao giờ dính cursor timeout 10p)
        const msgsWs = fs.createWriteStream(msgsTmpPath, { encoding: 'utf8' });
        const msgsHash = crypto.createHash('sha256');
        let msgsSizeBytes = 0;
        let exportedMessages = 0;
        const mediaKeysToPack = new Map(); // key -> { messageId }
        const convExports = [];

        try {
            for (const conv of conversations) {
                checkAborted(signal);
                const convIdStr = String(conv._id);
                const dateFilter = convMetaFilters.get(convIdStr);
                const knownSenders = new Set(conv.participants.map((p) => String(p)));
                let lastId = null;

                while (true) {
                    checkAborted(signal);
                    const batchFilter = {
                        conversation: conv._id,
                        createdAt: dateFilter,
                        ...(lastId ? { _id: { $gt: lastId } } : {}),
                    };
                    const batch = await Message.find(batchFilter)
                        .sort({ _id: 1 })
                        .limit(KEYSET_BATCH_SIZE)
                        .lean();

                    if (batch.length === 0) break;

                    for (const m of batch) {
                        knownSenders.add(String(m.sender));
                        const clean = sanitizeMessageForExport(m);
                        const line = `${JSON.stringify(clean)}\n`;
                        const lineBuf = Buffer.from(line, 'utf8');
                        msgsHash.update(lineBuf);
                        msgsSizeBytes += lineBuf.length;

                        if (!msgsWs.write(lineBuf)) {
                            await new Promise((r) => msgsWs.once('drain', r));
                        }

                        if (job.options?.includeMedia && clean.attachment?.key) {
                            mediaKeysToPack.set(clean.attachment.key, { messageId: clean._id });
                            if (clean.attachment.thumbnailKey) {
                                mediaKeysToPack.set(clean.attachment.thumbnailKey, { messageId: clean._id });
                            }
                        }

                        exportedMessages++;
                        lastId = m._id;
                    }

                    if (totalMessagesEstimate > 0) {
                        const pct = 10 + Math.floor((exportedMessages / totalMessagesEstimate) * 35);
                        await emitProgress(job, {
                            stage: 'exporting_db',
                            progress: Math.min(45, pct),
                            processedMessages: exportedMessages,
                            totalMessages: totalMessagesEstimate,
                        });
                    }
                }

                convExports.push({
                    _id: convIdStr,
                    type: conv.type || 'direct',
                    pairKey: conv.type === 'group' ? undefined : conv.pairKey,
                    participants: conv.participants.map((p) => String(p)),
                    knownSenderIds: [...knownSenders],
                    group:
                        conv.type === 'group'
                            ? {
                                  name: conv.group?.name || 'Nhóm khôi phục',
                                  allowMemberInvite: Boolean(conv.group?.allowMemberInvite),
                              }
                            : undefined,
                    createdAt: new Date(conv.createdAt).toISOString(),
                });
            }

            await new Promise((resolve, reject) => {
                msgsWs.end(() => resolve());
                msgsWs.on('error', reject);
            });
        } catch (err) {
            msgsWs.destroy();
            throw err;
        }

        // 4. Đóng gói ZIP (archiver: deflate cho JSON, store: true cho media đã nén + trailing signed manifest.json)
        await emitProgress(job, {
            stage: 'packing_media',
            progress: 50,
            processedMessages: exportedMessages,
            totalMessages: totalMessagesEstimate,
        });

        const convJsonBuf = Buffer.from(JSON.stringify(convExports), 'utf8');
        const convSha256 = crypto.createHash('sha256').update(convJsonBuf).digest('hex');
        const msgsSha256 = msgsHash.digest('hex');

        const manifestFiles = [
            { path: 'conversations.json', sizeBytes: convJsonBuf.length, sha256: convSha256 },
            { path: 'messages.jsonl', sizeBytes: msgsSizeBytes, sha256: msgsSha256 },
        ];
        const missingMedia = [];
        const warnings = [];
        let packedMediaCount = 0;

        await new Promise((resolve, reject) => {
            const output = fs.createWriteStream(rawZipPath);
            const archive = new ZipArchive({ zlib: { level: 6 } });

            let failed = false;
            const fail = (err) => {
                if (failed) return;
                failed = true;
                archive.abort();
                output.destroy();
                reject(err);
            };

            output.on('close', () => {
                if (!failed) resolve();
            });
            output.on('error', fail);
            archive.on('error', fail);

            archive.pipe(output);
            archive.append(convJsonBuf, { name: 'conversations.json' });
            archive.file(msgsTmpPath, { name: 'messages.jsonl' });

            (async () => {
                try {
                    const storage = getStorage();
                    for (const [key, info] of mediaKeysToPack.entries()) {
                        checkAborted(signal);
                        try {
                            const st = await storage.stat(key);
                            const filePath = storage.resolveSafePath(key);
                            const hash = await sha256File(filePath);
                            const entryPath = `media/${key}`;
                            // Media đã nén sẵn -> dùng store: true để tiết kiệm CPU
                            archive.file(filePath, { name: entryPath, store: true });
                            manifestFiles.push({
                                path: entryPath,
                                sizeBytes: st.size,
                                sha256: hash,
                            });
                            packedMediaCount++;
                        } catch (mediaErr) {
                            const entry = {
                                code: 'MEDIA_MISSING',
                                messageId: info.messageId,
                                path: key,
                                reason: mediaErr.code || mediaErr.message,
                            };
                            missingMedia.push(entry);
                            if (warnings.length < 100) warnings.push(entry);
                        }
                    }

                    // Ký Canonical HMAC-SHA256 cho manifest ở cuối archive
                    const signedManifest = signManifest({
                        schemaVersion: 1,
                        app: 'MyChat',
                        ownerUserId: String(job.userId),
                        cutoffAt: cutoffAt.toISOString(),
                        exportedAt: new Date().toISOString(),
                        options: {
                            includeMedia: Boolean(job.options?.includeMedia),
                            encrypted: Boolean(job.options?.encrypted),
                        },
                        counts: {
                            conversations: convExports.length,
                            messages: exportedMessages,
                            media: packedMediaCount,
                            missingMedia: missingMedia.length,
                        },
                        missingMedia,
                        files: manifestFiles,
                    });

                    archive.append(Buffer.from(JSON.stringify(signedManifest), 'utf8'), {
                        name: 'manifest.json',
                    });

                    await archive.finalize();
                } catch (err) {
                    fail(err);
                }
            })();
        });

        // Xóa file jsonl tạm sớm để giải phóng emptyDir
        await fsp.unlink(msgsTmpPath).catch(() => {});

        // 5. Đóng bọc .mcbackup (tùy chọn mã hóa async scrypt + libsodium secretstream), giới hạn <= 80 MiB
        await emitProgress(job, {
            stage: 'encrypting',
            progress: 70,
            processedMessages: exportedMessages,
            totalMessages: totalMessagesEstimate,
        });

        const wrapped = await wrapBackupFile(rawZipPath, stagedMcbackupPath, passphrase, {
            maxBytes: MAX_BACKUP_BYTES,
            signal,
        });
        // Đảm bảo xóa tham chiếu passphrase khỏi RAM
        passphrase = null;

        await fsp.unlink(rawZipPath).catch(() => {});

        const checksumSha256 = await sha256File(stagedMcbackupPath);
        const tsSlug = new Date().toISOString().replace(/[:.]/g, '-');
        const fileName = `mychat-backup-${tsSlug}.mcbackup`;

        const stats = {
            conversationCount: convExports.length,
            messageCount: exportedMessages,
            mediaCount: packedMediaCount,
            skippedMediaCount: missingMedia.length,
            restoredConversations: 0,
            restoredMessages: 0,
            skippedDuplicates: 0,
            restoredMedia: 0,
            rejectedConversations: 0,
        };

        if (job.provider === 'google_drive') {
            await emitProgress(job, {
                stage: 'uploading',
                progress: 75,
                processedMessages: exportedMessages,
                totalMessages: totalMessagesEstimate,
            });

            const uploaded = await uploadStagedFileToDrive({
                connDoc: driveConn,
                filePath: stagedMcbackupPath,
                fileName,
                signal,
                onSessionUri: async (uri) => {
                    sessionUri = uri;
                    await BackupJob.updateOne(
                        { _id: job._id },
                        { $set: { 'uploadSession.sessionUri': uri } }
                    );
                },
                onProgress: async (sent, total) => {
                    const pct = 75 + Math.floor((sent / Math.max(1, total)) * 23);
                    await emitProgress(job, {
                        stage: 'uploading',
                        progress: Math.min(98, pct),
                        processedMessages: exportedMessages,
                        totalMessages: totalMessagesEstimate,
                    });
                },
            });

            const completedAt = new Date();
            await BackupConnection.updateOne(
                { _id: driveConn._id },
                { $set: { lastBackupAt: completedAt } }
            );

            await BackupJob.updateOne(
                { _id: job._id },
                {
                    $set: {
                        status: 'completed',
                        stage: 'completed',
                        progress: 100,
                        remoteFile: {
                            fileId: uploaded.fileId,
                            fileName: uploaded.fileName,
                            sizeBytes: wrapped.sizeBytes,
                            checksumSha256,
                        },
                        stats,
                        warnings,
                        completedAt,
                    },
                    $unset: { uploadSession: '' },
                }
            );

            emitToUser(job.userId, 'backup:completed', {
                jobId: String(job._id),
                direction: 'backup',
                provider: 'google_drive',
                stats,
                warnings,
                remoteFile: {
                    fileId: uploaded.fileId,
                    fileName: uploaded.fileName,
                    sizeBytes: wrapped.sizeBytes,
                    checksumSha256,
                },
            });
        } else {
            // provider === 'local': giữ file staging với TTL 30 phút (không xóa ngay sau khi tải)
            keepLocalFile = true;
            const completedAt = new Date();
            const localExpiresAt = new Date(completedAt.getTime() + LOCAL_EXPORT_TTL_MS);

            await BackupJob.updateOne(
                { _id: job._id },
                {
                    $set: {
                        status: 'completed',
                        stage: 'completed',
                        progress: 100,
                        localFilePath: stagedMcbackupPath,
                        localFileName: fileName,
                        localExpiresAt,
                        remoteFile: {
                            fileName,
                            sizeBytes: wrapped.sizeBytes,
                            checksumSha256,
                        },
                        stats,
                        warnings,
                        completedAt,
                    },
                }
            );

            emitToUser(job.userId, 'backup:completed', {
                jobId: String(job._id),
                direction: 'backup',
                provider: 'local',
                stats,
                warnings,
                downloadUrl: `/api/backups/local/${job._id}/download`,
                expiresAt: localExpiresAt,
                remoteFile: {
                    fileName,
                    sizeBytes: wrapped.sizeBytes,
                    checksumSha256,
                },
            });
        }
    } catch (err) {
        const isCancelled = err.code === 'ABORTED' || signal?.aborted;
        if (sessionUri) {
            await abortUploadSession(sessionUri).catch(() => {});
        }
        await BackupJob.updateOne(
            { _id: job._id },
            {
                $set: {
                    status: isCancelled ? 'cancelled' : 'failed',
                    stage: isCancelled ? 'cancelled' : 'failed',
                    errorCode: isCancelled ? 'CANCELLED' : err.code || 'BACKUP_FAILED',
                    errorMessage: isCancelled ? 'Người dùng đã hủy sao lưu' : err.message || 'Sao lưu thất bại',
                    completedAt: new Date(),
                },
                $unset: { uploadSession: '' },
            }
        );

        if (isCancelled) {
            emitToUser(job.userId, 'backup:cancelled', {
                jobId: String(job._id),
                direction: 'backup',
            });
        } else {
            emitToUser(job.userId, 'backup:failed', {
                jobId: String(job._id),
                direction: 'backup',
                errorCode: err.code || 'BACKUP_FAILED',
                errorMessage: err.message || 'Sao lưu thất bại',
            });
        }
    } finally {
        passphrase = null;
        clearInterval(heartbeat);
        await fsp.unlink(msgsTmpPath).catch(() => {});
        await fsp.unlink(rawZipPath).catch(() => {});
        if (!keepLocalFile) {
            await fsp.unlink(stagedMcbackupPath).catch(() => {});
        }
    }
};
