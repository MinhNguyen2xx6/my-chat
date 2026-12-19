import fs from 'fs';
import fsp from 'fs/promises';
import path from 'path';
import crypto from 'crypto';
import readline from 'readline';
import yauzl from 'yauzl-promise';
import mongoose from 'mongoose';
import Conversation from '../../models/Conversation.js';
import Message from '../../models/Message.js';
import Friendship from '../../models/Friendship.js';
import User from '../../models/User.js';
import BackupConnection from '../../models/BackupConnection.js';
import BackupJob from '../../models/BackupJob.js';
import { getStorage, isValidStorageKey } from '../storage/index.js';
import { resolveSticker } from '../stickerCatalog.js';
import {
    getBackupTempDir,
    MAX_BACKUP_BYTES,
    detectAndValidateFile,
    sanitizeOriginalName,
} from '../../middlewares/upload.js';
import { verifyManifestSignature } from './keyManager.js';
import { unwrapBackupFile } from './backupCrypto.js';
import { downloadDriveFileToPath } from './googleDriveProvider.js';
import { emitToUser } from '../../socket/io.js';

const MAX_UNZIPPED_TOTAL_BYTES = 200 * 1024 * 1024; // 200 MiB (Zip Bomb protection)
const MAX_ZIP_ENTRIES = 5000;
const HEARTBEAT_INTERVAL_MS = 15_000;
const ALLOWED_MESSAGE_TYPES = new Set([
    'text', 'image', 'video', 'audio', 'file', 'sticker', 'location', 'call', 'system',
]);

const makePairKey = (a, b) => [String(a), String(b)].sort().join('_');

const areFriends = async (a, b) =>
    !!(await Friendship.exists({
        status: 'accepted',
        $or: [
            { requester: a, recipient: b },
            { requester: b, recipient: a },
        ],
    }));

const checkAborted = (signal) => {
    if (signal?.aborted) {
        const err = new Error('Đã hủy tiến trình khôi phục');
        err.code = 'ABORTED';
        throw err;
    }
};

// Kiểm tra đường dẫn entry trong ZIP chống Zip Slip
const isSafeZipEntryPath = (entryName) => {
    if (!entryName || typeof entryName !== 'string') return false;
    if (entryName.includes('\0') || entryName.startsWith('/') || entryName.startsWith('\\')) return false;
    if (entryName.includes('\\')) return false;
    const segments = entryName.split('/');
    if (segments.some((s) => s === '' || s === '.' || s === '..')) return false;
    return true;
};

const emitRestoreProgress = async (job, { stage, progress }) => {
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
        direction: 'restore',
        stage,
        progress: Math.min(100, Math.max(0, Math.round(progress))),
    });
};

// Giải nén entry từ ZIP ra file tạm và vừa ghi vừa tính SHA-256 + kiểm tra giới hạn Zip Bomb
const extractEntryToFile = async (entry, destPath, budget) => {
    const rs = await entry.openReadStream();
    const ws = fs.createWriteStream(destPath);
    const hash = crypto.createHash('sha256');
    let sizeBytes = 0;

    try {
        for await (const chunk of rs) {
            sizeBytes += chunk.length;
            budget.used += chunk.length;
            if (budget.used > MAX_UNZIPPED_TOTAL_BYTES) {
                const err = new Error('Dữ liệu giải nén vượt quá giới hạn an toàn (Zip Bomb)');
                err.code = 'ZIP_BOMB_DETECTED';
                throw err;
            }
            hash.update(chunk);
            if (!ws.write(chunk)) {
                await new Promise((r) => ws.once('drain', r));
            }
        }
        await new Promise((resolve, reject) => {
            ws.end(() => resolve());
            ws.on('error', reject);
        });
        return { sizeBytes, sha256: hash.digest('hex') };
    } catch (err) {
        rs.destroy();
        ws.destroy();
        await fsp.unlink(destPath).catch(() => {});
        throw err;
    }
};

export const runRestoreJob = async ({
    jobId,
    remoteFileId = null,
    uploadedBackupPath = null,
    passphrase = null,
    signal,
}) => {
    const job = await BackupJob.findById(jobId);
    if (!job) return;

    const tempDir = getBackupTempDir();
    const workDir = path.join(tempDir, `restore-work-${job._id}`);
    const downloadedPath = uploadedBackupPath || path.join(workDir, 'source.mcbackup');
    const unwrappedZipPath = path.join(workDir, 'unwrapped.zip');

    const heartbeat = setInterval(() => {
        BackupJob.updateOne({ _id: job._id }, { $set: { lastHeartbeatAt: new Date() } }).catch(() => {});
    }, HEARTBEAT_INTERVAL_MS);
    if (typeof heartbeat.unref === 'function') heartbeat.unref();

    try {
        checkAborted(signal);
        await fsp.mkdir(workDir, { recursive: true });
        await BackupJob.updateOne(
            { _id: job._id },
            {
                $set: {
                    status: 'running',
                    stage: 'downloading',
                    progress: 5,
                    startedAt: new Date(),
                    lastHeartbeatAt: new Date(),
                },
            }
        );

        // 1. Lấy tệp .mcbackup (từ Google Drive hoặc tệp đã upload)
        if (job.provider === 'google_drive') {
            const driveConn = await BackupConnection.findOne({
                userId: job.userId,
                provider: 'google_drive',
                status: 'connected',
            }).select('+encryptedCredentials');
            if (!driveConn) {
                const err = new Error('Chưa kết nối tài khoản Google Drive');
                err.code = 'PROVIDER_NOT_CONNECTED';
                throw err;
            }
            await downloadDriveFileToPath({
                connDoc: driveConn,
                fileId: remoteFileId,
                destPath: downloadedPath,
                maxBytes: MAX_BACKUP_BYTES,
                signal,
            });
        } else {
            const st = await fsp.stat(downloadedPath);
            if (st.size > MAX_BACKUP_BYTES) {
                const err = new Error('Tệp sao lưu vượt quá giới hạn 80MB');
                err.code = 'BACKUP_SIZE_LIMIT_EXCEEDED';
                throw err;
            }
        }

        // 2. Giải mã/gỡ bọc .mcbackup -> ZIP (chặn chính xác KDF params, fail-fast Chunk 0)
        await emitRestoreProgress(job, { stage: 'verifying', progress: 20 });
        await unwrapBackupFile(downloadedPath, unwrappedZipPath, passphrase, {
            maxZipBytes: MAX_BACKUP_BYTES,
            signal,
        });
        passphrase = null;

        // 3. Mở ZIP bằng yauzl-promise, chống Zip Slip & Zip Bomb, trích xuất và tính SHA-256 từng file
        const extractedDir = path.join(workDir, 'extracted');
        await fsp.mkdir(extractedDir, { recursive: true });

        const extractedFiles = new Map(); // entryName -> { diskPath, sizeBytes, sha256 }
        const budget = { used: 0 };
        let entryCount = 0;

        const zip = await yauzl.open(unwrappedZipPath).catch((err) => {
            if (/relative path|invalid filename|path/i.test(err?.message || '')) {
                const e = new Error(`Phát hiện đường dẫn không an toàn trong tệp sao lưu: ${err.message}`);
                e.code = 'ZIP_SLIP_DETECTED';
                throw e;
            }
            throw err;
        });
        try {
            for await (const entry of zip) {
                checkAborted(signal);
                entryCount++;
                if (entryCount > MAX_ZIP_ENTRIES) {
                    const err = new Error('Tệp sao lưu chứa quá nhiều mục (Zip Bomb)');
                    err.code = 'ZIP_BOMB_DETECTED';
                    throw err;
                }
                if (entry.filename.endsWith('/')) continue;

                if (!isSafeZipEntryPath(entry.filename)) {
                    const err = new Error(`Phát hiện đường dẫn không an toàn trong tệp sao lưu: ${entry.filename}`);
                    err.code = 'ZIP_SLIP_DETECTED';
                    throw err;
                }

                // Lưu vào tên phẳng ngẫu nhiên trong extractedDir (không bao giờ dùng tên entry trực tiếp trên OS)
                const safeFlatPath = path.join(extractedDir, `entry-${entryCount}.bin`);
                const info = await extractEntryToFile(entry, safeFlatPath, budget);
                extractedFiles.set(entry.filename, {
                    diskPath: safeFlatPath,
                    sizeBytes: info.sizeBytes,
                    sha256: info.sha256,
                });
            }
        } catch (err) {
            if (!err.code && /relative path|invalid filename|path/i.test(err?.message || '')) {
                const e = new Error(`Phát hiện đường dẫn không an toàn trong tệp sao lưu: ${err.message}`);
                e.code = 'ZIP_SLIP_DETECTED';
                throw e;
            }
            throw err;
        } finally {
            await zip.close().catch(() => {});
        }

        // 4. Đọc & xác minh chữ ký Canonical HMAC của server trên manifest.json + SHA-256 mọi file
        const manifestEntry = extractedFiles.get('manifest.json');
        const convsEntry = extractedFiles.get('conversations.json');
        const msgsEntry = extractedFiles.get('messages.jsonl');
        if (!manifestEntry || !convsEntry || !msgsEntry) {
            const err = new Error('Tệp sao lưu thiếu manifest.json, conversations.json hoặc messages.jsonl');
            err.code = 'INVALID_BACKUP_STRUCTURE';
            throw err;
        }

        let manifest;
        try {
            manifest = JSON.parse(await fsp.readFile(manifestEntry.diskPath, 'utf8'));
        } catch {
            const err = new Error('manifest.json không hợp lệ');
            err.code = 'INVALID_BACKUP_STRUCTURE';
            throw err;
        }

        if (!verifyManifestSignature(manifest)) {
            const err = new Error('Chữ ký xác thực bản sao lưu không hợp lệ hoặc tệp đã bị chỉnh sửa');
            err.code = 'INVALID_BACKUP_SIGNATURE';
            throw err;
        }

        if (String(manifest.ownerUserId) !== String(job.userId)) {
            const err = new Error('Bản sao lưu này không thuộc tài khoản của bạn');
            err.code = 'BACKUP_OWNER_MISMATCH';
            throw err;
        }

        if (!Array.isArray(manifest.files)) {
            const err = new Error('manifest.files không hợp lệ');
            err.code = 'INVALID_BACKUP_STRUCTURE';
            throw err;
        }

        for (const listed of manifest.files) {
            const actual = extractedFiles.get(listed.path);
            if (!actual || actual.sha256 !== listed.sha256 || actual.sizeBytes !== listed.sizeBytes) {
                const err = new Error(`Sai checksum SHA-256 cho tệp ${listed.path}`);
                err.code = 'BACKUP_CHECKSUM_MISMATCH';
                throw err;
            }
        }

        // 5. Khôi phục Media an toàn (kiểm tra magic bytes -> SINH KEY NGẪU NHIÊN MỚI)
        await emitRestoreProgress(job, { stage: 'restoring_media', progress: 45 });
        const keyRemap = new Map(); // oldKey -> newKey
        let restoredMediaCount = 0;

        if (job.options?.restoreMedia !== false) {
            const storage = getStorage();
            for (const [entryName, info] of extractedFiles.entries()) {
                checkAborted(signal);
                if (!entryName.startsWith('media/')) continue;
                const oldKey = entryName.slice('media/'.length);
                if (!isValidStorageKey(oldKey)) continue;

                // Suy loại kind từ prefix category cũ và xác thực lại bằng magic bytes thực tế
                const prefix = oldKey.split('/')[0];
                const kind =
                    prefix === 'images'
                        ? 'image'
                        : prefix === 'videos'
                        ? 'video'
                        : prefix === 'audios'
                        ? 'audio'
                        : 'file';

                const validated = await detectAndValidateFile(info.diskPath, {
                    kind,
                    originalName: path.basename(oldKey),
                });
                if (!validated) continue;

                const saved = await storage.save({
                    tempFilePath: info.diskPath,
                    category: validated.category,
                    ext: validated.ext,
                    mimeType: validated.mimeType,
                });
                keyRemap.set(oldKey, saved.key);
                restoredMediaCount++;
            }
        }

        // 6. Đọc trước mốc minRestoredCreatedAt cho từng conversationId trong messages.jsonl
        await emitRestoreProgress(job, { stage: 'restoring_db', progress: 60 });
        const backupConvs = JSON.parse(await fsp.readFile(convsEntry.diskPath, 'utf8'));
        if (!Array.isArray(backupConvs)) {
            const err = new Error('conversations.json không hợp lệ');
            err.code = 'INVALID_BACKUP_STRUCTURE';
            throw err;
        }

        const minDateByOldConv = new Map(); // oldConvId -> Date
        {
            const rl = readline.createInterface({
                input: fs.createReadStream(msgsEntry.diskPath, { encoding: 'utf8' }),
                crlfDelay: Infinity,
            });
            for await (const line of rl) {
                if (!line.trim()) continue;
                try {
                    const parsed = JSON.parse(line);
                    if (!parsed?.conversation || !parsed?.createdAt) continue;
                    const d = new Date(parsed.createdAt);
                    if (Number.isNaN(d.getTime())) continue;
                    const cid = String(parsed.conversation);
                    const prev = minDateByOldConv.get(cid);
                    if (!prev || d.getTime() < prev.getTime()) {
                        minDateByOldConv.set(cid, d);
                    }
                } catch {
                    // bỏ qua dòng lỗi cú pháp
                }
            }
        }

        // 7. Khôi phục Conversations với kiểm tra quyền nghiêm ngặt & khớp Soft-Delete
        const me = job.userId;
        const meStr = String(me);
        const convRestorePlan = new Map(); // oldConvId -> { targetConvId, allowedSenders: Set<string>, minDate }
        let restoredConversations = 0;
        let rejectedConversations = 0;

        for (const rawConv of backupConvs) {
            checkAborted(signal);
            if (!rawConv?._id || !mongoose.isValidObjectId(rawConv._id)) {
                rejectedConversations++;
                continue;
            }
            const oldConvIdStr = String(rawConv._id);
            const backupParticipants = Array.isArray(rawConv.participants)
                ? rawConv.participants.filter((p) => mongoose.isValidObjectId(p)).map((p) => String(p))
                : [];
            const knownSenders = new Set([
                ...backupParticipants,
                ...(Array.isArray(rawConv.knownSenderIds)
                    ? rawConv.knownSenderIds.filter((s) => mongoose.isValidObjectId(s)).map((s) => String(s))
                    : []),
            ]);

            if (!backupParticipants.includes(meStr)) {
                rejectedConversations++;
                continue;
            }

            const existingById = await Conversation.findById(oldConvIdStr);
            const minDate = minDateByOldConv.get(oldConvIdStr) || null;

            if (existingById) {
                // Nếu conversation đã tồn tại nhưng user KHÔNG phải thành viên hiện tại -> REJECT!
                const isMemberNow = existingById.participants.some((p) => String(p) === meStr);
                if (!isMemberNow) {
                    rejectedConversations++;
                    continue;
                }

                // Hạ clearedAt xuống trước tin cũ nhất được khôi phục và xóa hiddenAt;
                // TUYỆT ĐỐI KHÔNG hạ joinedAt (tránh lộ tin trong khoảng user không phải thành viên!)
                await adjustMemberVisibilityOnRestore(existingById, me, minDate);

                const allowedSenders = new Set([
                    ...existingById.participants.map((p) => String(p)),
                    ...knownSenders,
                ]);
                convRestorePlan.set(oldConvIdStr, {
                    targetConvId: existingById._id,
                    allowedSenders,
                });
                continue;
            }

            // Conversation chưa tồn tại trong DB
            const convType = rawConv.type === 'group' ? 'group' : 'direct';
            if (convType === 'direct') {
                const otherId = backupParticipants.find((p) => p !== meStr);
                if (!otherId || !mongoose.isValidObjectId(otherId)) {
                    rejectedConversations++;
                    continue;
                }
                const otherExists = await User.exists({ _id: otherId });
                if (!otherExists || !(await areFriends(me, otherId))) {
                    rejectedConversations++;
                    continue;
                }

                const pairKey = makePairKey(meStr, otherId);
                const existingByPair = await Conversation.findOne({ pairKey });
                if (existingByPair) {
                    // Map _id cũ sang conversation direct hiện có trùng pairKey (tránh E11000)
                    await adjustMemberVisibilityOnRestore(existingByPair, me, minDate);
                    const allowedSenders = new Set([
                        ...existingByPair.participants.map((p) => String(p)),
                        ...knownSenders,
                    ]);
                    convRestorePlan.set(oldConvIdStr, {
                        targetConvId: existingByPair._id,
                        allowedSenders,
                    });
                    continue;
                }

                const createdAt = rawConv.createdAt ? new Date(rawConv.createdAt) : new Date();
                const otherObjId = new mongoose.Types.ObjectId(otherId);
                const newConv = await Conversation.create({
                    _id: new mongoose.Types.ObjectId(oldConvIdStr),
                    type: 'direct',
                    participants: [me, otherObjId],
                    pairKey,
                    // Khởi tạo đầy đủ membersMeta cho MỌI participant
                    membersMeta: [
                        { user: me, joinedAt: createdAt, unreadCount: 0 },
                        { user: otherObjId, joinedAt: createdAt, unreadCount: 0 },
                    ],
                    createdAt,
                });
                restoredConversations++;
                convRestorePlan.set(oldConvIdStr, {
                    targetConvId: newConv._id,
                    allowedSenders: new Set([meStr, otherId, ...knownSenders]),
                });
            } else {
                // Nhóm đã bị giải tán: CHỈ đưa người restore vào, đặt createdBy = me & admins = [me]
                // Không kéo người khác vào nhóm mà không hỏi và không tin createdBy/admins từ file
                const createdAt = rawConv.createdAt ? new Date(rawConv.createdAt) : new Date();
                const safeName = String(rawConv.group?.name || 'Nhóm đã khôi phục').trim().slice(0, 100);
                const newConv = await Conversation.create({
                    _id: new mongoose.Types.ObjectId(oldConvIdStr),
                    type: 'group',
                    participants: [me],
                    group: {
                        name: safeName,
                        createdBy: me,
                        admins: [me],
                        allowMemberInvite: false,
                    },
                    membersMeta: [{ user: me, joinedAt: createdAt, unreadCount: 0 }],
                    createdAt,
                });
                restoredConversations++;
                convRestorePlan.set(oldConvIdStr, {
                    targetConvId: newConv._id,
                    allowedSenders: new Set([meStr, ...knownSenders]),
                });
            }
        }

        // 8. Khôi phục Messages (Allowlist chặt, chống Mass Assignment, Idempotent Bulk Upsert)
        let restoredMessages = 0;
        let skippedDuplicates = 0;
        const touchedConvIds = new Set();
        let bulkOps = [];

        const flushBulk = async () => {
            if (bulkOps.length === 0) return;
            // Dùng collection.bulkWrite để giữ chính xác createdAt/updatedAt, tránh xung đột timestamps của Mongoose
            const res = await Message.collection.bulkWrite(bulkOps, { ordered: false });
            restoredMessages += res.upsertedCount || 0;
            skippedDuplicates += bulkOps.length - (res.upsertedCount || 0);
            bulkOps = [];
        };

        const rl = readline.createInterface({
            input: fs.createReadStream(msgsEntry.diskPath, { encoding: 'utf8' }),
            crlfDelay: Infinity,
        });

        for await (const line of rl) {
            checkAborted(signal);
            if (!line.trim()) continue;

            let raw;
            try {
                raw = JSON.parse(line);
            } catch {
                continue;
            }

            if (!raw?._id || !mongoose.isValidObjectId(raw._id)) continue;
            if (!raw.conversation || !mongoose.isValidObjectId(raw.conversation)) continue;
            if (!raw.sender || !mongoose.isValidObjectId(raw.sender)) continue;
            if (!ALLOWED_MESSAGE_TYPES.has(raw.type)) continue;

            const plan = convRestorePlan.get(String(raw.conversation));
            if (!plan) continue; // conversation bị reject
            if (!plan.allowedSenders.has(String(raw.sender))) continue; // sender không hợp lệ

            const createdAt = raw.createdAt ? new Date(raw.createdAt) : new Date();
            const updatedAt = raw.updatedAt ? new Date(raw.updatedAt) : createdAt;
            if (Number.isNaN(createdAt.getTime())) continue;

            // Allowlist field chặt — tuyệt đối không spread ...raw, strip imageUrl, sticker.url, callInfo.callId
            const safeDoc = {
                _id: new mongoose.Types.ObjectId(raw._id),
                conversation: plan.targetConvId,
                sender: new mongoose.Types.ObjectId(raw.sender),
                type: raw.type,
                createdAt,
                updatedAt,
            };

            if (typeof raw.text === 'string' && raw.text.length <= 2000) {
                safeDoc.text = raw.text;
            }

            if (raw.attachment && typeof raw.attachment === 'object') {
                const oldKey = raw.attachment.key;
                const mappedKey = oldKey && keyRemap.get(oldKey);
                const oldThumb = raw.attachment.thumbnailKey;
                const mappedThumb = oldThumb && keyRemap.get(oldThumb);

                // Chỉ lưu attachment khi key hợp lệ (ưu tiên newKey mới sinh; nếu không restore media thì giữ key cũ nếu file vẫn tồn tại và hợp lệ)
                let finalKey = mappedKey || null;
                if (!finalKey && oldKey && isValidStorageKey(oldKey) && (await getStorage().exists(oldKey))) {
                    finalKey = oldKey;
                }
                if (finalKey) {
                    safeDoc.attachment = {
                        key: finalKey,
                        fileName: sanitizeOriginalName(raw.attachment.fileName || 'file'),
                        mimeType: typeof raw.attachment.mimeType === 'string'
                            ? raw.attachment.mimeType.slice(0, 120)
                            : 'application/octet-stream',
                        size: Number.isFinite(raw.attachment.size) && raw.attachment.size >= 0
                            ? raw.attachment.size
                            : 0,
                    };
                    if (Number.isFinite(raw.attachment.duration) && raw.attachment.duration >= 0) {
                        safeDoc.attachment.duration = raw.attachment.duration;
                    }
                    if (Array.isArray(raw.attachment.waveform)) {
                        safeDoc.attachment.waveform = raw.attachment.waveform
                            .slice(0, 32)
                            .map(Number)
                            .filter((x) => Number.isFinite(x) && x >= 0 && x <= 1);
                    }
                    if (Number.isFinite(raw.attachment.width) && raw.attachment.width >= 0) {
                        safeDoc.attachment.width = raw.attachment.width;
                    }
                    if (Number.isFinite(raw.attachment.height) && raw.attachment.height >= 0) {
                        safeDoc.attachment.height = raw.attachment.height;
                    }
                    if (mappedThumb) {
                        safeDoc.attachment.thumbnailKey = mappedThumb;
                    }
                }
            }

            if (raw.type === 'sticker' && raw.sticker) {
                const resolved = resolveSticker(raw.sticker.packId, raw.sticker.stickerId);
                if (!resolved) continue;
                safeDoc.sticker = { packId: resolved.packId, stickerId: resolved.stickerId };
            }

            if (raw.type === 'location' && raw.location) {
                const lat = Number(raw.location.lat);
                const lng = Number(raw.location.lng);
                if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) {
                    continue;
                }
                safeDoc.location = {
                    lat,
                    lng,
                    ...(typeof raw.location.address === 'string'
                        ? { address: raw.location.address.slice(0, 300) }
                        : {}),
                };
            }

            if (raw.type === 'call' && raw.callInfo) {
                if (
                    !['audio', 'video'].includes(raw.callInfo.mediaType) ||
                    !['ended', 'missed', 'rejected', 'cancelled', 'busy'].includes(raw.callInfo.status)
                ) {
                    continue;
                }
                // Bỏ callInfo.callId vì CallLog không được backup
                safeDoc.callInfo = {
                    mediaType: raw.callInfo.mediaType,
                    status: raw.callInfo.status,
                    durationSec:
                        Number.isFinite(raw.callInfo.durationSec) && raw.callInfo.durationSec >= 0
                            ? raw.callInfo.durationSec
                            : 0,
                };
            }

            if (raw.type === 'system' && raw.systemAction?.code) {
                safeDoc.systemAction = {
                    code: String(raw.systemAction.code).slice(0, 64),
                    ...(raw.systemAction.actorId && mongoose.isValidObjectId(raw.systemAction.actorId)
                        ? { actorId: new mongoose.Types.ObjectId(raw.systemAction.actorId) }
                        : {}),
                };
            }

            touchedConvIds.add(String(plan.targetConvId));
            bulkOps.push({
                updateOne: {
                    filter: { _id: safeDoc._id },
                    update: { $setOnInsert: safeDoc },
                    upsert: true,
                },
            });

            if (bulkOps.length >= 500) {
                await flushBulk();
            }
        }
        await flushBulk();

        // 9. Tính lại lastMessage mới nhất cho các hội thoại bị ảnh hưởng
        for (const cid of touchedConvIds) {
            const latest = await Message.findOne({ conversation: cid }).sort({ createdAt: -1, _id: -1 }).lean();
            if (latest) {
                await Conversation.updateOne(
                    { _id: cid },
                    {
                        $set: {
                            lastMessage: {
                                sender: latest.sender,
                                type: latest.type,
                                text: latest.text,
                                fileName: latest.attachment?.fileName,
                                createdAt: latest.createdAt,
                            },
                        },
                    }
                );
            }
        }

        const stats = {
            conversationCount: backupConvs.length,
            messageCount: restoredMessages + skippedDuplicates,
            mediaCount: restoredMediaCount,
            skippedMediaCount: 0,
            restoredConversations,
            restoredMessages,
            skippedDuplicates,
            restoredMedia: restoredMediaCount,
            rejectedConversations,
        };

        await BackupJob.updateOne(
            { _id: job._id },
            {
                $set: {
                    status: 'completed',
                    stage: 'completed',
                    progress: 100,
                    stats,
                    completedAt: new Date(),
                },
            }
        );

        emitToUser(job.userId, 'backup:completed', {
            jobId: String(job._id),
            direction: 'restore',
            provider: job.provider,
            stats,
        });
    } catch (err) {
        const isCancelled = err.code === 'ABORTED' || signal?.aborted;
        await BackupJob.updateOne(
            { _id: job._id },
            {
                $set: {
                    status: isCancelled ? 'cancelled' : 'failed',
                    stage: isCancelled ? 'cancelled' : 'failed',
                    errorCode: isCancelled ? 'CANCELLED' : err.code || 'RESTORE_FAILED',
                    errorMessage: isCancelled ? 'Người dùng đã hủy khôi phục' : err.message || 'Khôi phục thất bại',
                    completedAt: new Date(),
                },
            }
        );

        if (isCancelled) {
            emitToUser(job.userId, 'backup:cancelled', {
                jobId: String(job._id),
                direction: 'restore',
            });
        } else {
            emitToUser(job.userId, 'backup:failed', {
                jobId: String(job._id),
                direction: 'restore',
                errorCode: err.code || 'RESTORE_FAILED',
                errorMessage: err.message || 'Khôi phục thất bại',
            });
        }
    } finally {
        passphrase = null;
        clearInterval(heartbeat);
        await fsp.rm(workDir, { recursive: true, force: true }).catch(() => {});
        if (uploadedBackupPath) {
            await fsp.unlink(uploadedBackupPath).catch(() => {});
        }
    }
};

// Hạ clearedAt xuống trước minDate và xóa hiddenAt; KHÔNG BAO GIỜ hạ joinedAt!
const adjustMemberVisibilityOnRestore = async (convDoc, me, minRestoredDate) => {
    const meStr = String(me);
    const meta = (convDoc.membersMeta || []).find((m) => String(m.user) === meStr);
    if (!meta) return;

    const update = { $unset: { 'membersMeta.$.hiddenAt': '' } };
    if (meta.clearedAt && minRestoredDate) {
        const currentCleared = new Date(meta.clearedAt).getTime();
        const targetCleared = minRestoredDate.getTime() - 1;
        if (currentCleared >= minRestoredDate.getTime()) {
            // Không vượt quá joinedAt về phía trước (joinedAt giữ nguyên bất biến!)
            const joinedTs = meta.joinedAt ? new Date(meta.joinedAt).getTime() : 0;
            if (targetCleared < joinedTs) {
                update.$unset['membersMeta.$.clearedAt'] = '';
            } else {
                update.$set = { 'membersMeta.$.clearedAt': new Date(targetCleared) };
            }
        }
    } else if (meta.clearedAt && !minRestoredDate) {
        // không có tin nào để hạ clearedAt, chỉ bỏ hiddenAt
    }

    await Conversation.updateOne({ _id: convDoc._id, 'membersMeta.user': me }, update);
};
