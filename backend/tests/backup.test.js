import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import request from 'supertest';
import fs from 'fs';
import fsp from 'fs/promises';
import path from 'path';
import crypto from 'crypto';
import { ZipArchive } from 'archiver';
import {
    setupTestEnv,
    teardownTestEnv,
    clearDatabase,
    createUserAndToken,
    makeFriends,
    FIXTURES,
} from './setup.js';
import { createApp } from '../src/app.js';
import Conversation from '../src/models/Conversation.js';
import Message from '../src/models/Message.js';
import BackupJob from '../src/models/BackupJob.js';
import BackupConnection from '../src/models/BackupConnection.js';
import { getStorage } from '../src/libs/storage/index.js';
import { waitForBackupQueueIdle } from '../src/libs/backup/backupQueue.js';
import {
    signManifest,
    verifyManifestSignature,
    canonicalJson,
    encryptCredentials,
} from '../src/libs/backup/keyManager.js';
import { wrapBackupFile, unwrapBackupFile } from '../src/libs/backup/backupCrypto.js';
import { setGoogleDriveAdapterForTest } from '../src/libs/backup/googleDriveProvider.js';
import { sweepBackupTempDir } from '../src/libs/backup/sweeper.js';
import { getBackupTempDir } from '../src/middlewares/upload.js';

describe('Phase 4 (MVP): Backup & Restore (Google Drive + Local) & Bảo mật chống giả mạo', () => {
    let app;
    let alice, bob, charlie;

    beforeAll(async () => {
        await setupTestEnv();
        app = createApp();
    });

    afterAll(async () => {
        setGoogleDriveAdapterForTest(null);
        await teardownTestEnv();
    });

    beforeEach(async () => {
        await clearDatabase();
        setGoogleDriveAdapterForTest(null);
        alice = await createUserAndToken('alice');
        bob = await createUserAndToken('bob');
        charlie = await createUserAndToken('charlie');
        await makeFriends(alice.user, bob.user);
        await makeFriends(alice.user, charlie.user);
    });

    it('Local backup có passphrase + media -> tải 2 lần (TTL 30m) -> soft-delete -> Restore hạ clearedAt, sinh key mới, strip callId, idempotent', async () => {
        const dRes = await request(app)
            .post('/api/conversations')
            .set('Authorization', alice.authHeader)
            .send({ userId: String(bob.user._id) });
        const convId = dRes.body.conversation._id;

        await request(app)
            .post(`/api/conversations/${convId}/messages`)
            .set('Authorization', alice.authHeader)
            .send({ text: 'Tin nhắn quan trọng cần sao lưu' });

        const imgRes = await request(app)
            .post(`/api/conversations/${convId}/messages/image`)
            .set('Authorization', bob.authHeader)
            .attach('image', FIXTURES.png, { filename: 'ky-niem.png', contentType: 'image/png' });
        const oldMediaKey = imgRes.body.message.attachment.key;

        // Thêm 1 tin nhắn cuộc gọi có callId để xác minh callId bị strip khi restore
        await Message.create({
            conversation: convId,
            sender: alice.user._id,
            type: 'call',
            callInfo: {
                callId: new (await import('mongoose')).default.Types.ObjectId(),
                mediaType: 'video',
                status: 'ended',
                durationSec: 42,
            },
        });

        // Chạy sao lưu Local có mã hóa passphrase + includeMedia
        const runRes = await request(app)
            .post('/api/backups/run')
            .set('Authorization', alice.authHeader)
            .send({ provider: 'local', includeMedia: true, passphrase: 'my-strong-passphrase' });
        expect(runRes.status).toBe(202);
        const backupJobId = runRes.body.job._id;

        await waitForBackupQueueIdle();

        const jobCheck = await request(app)
            .get(`/api/backups/jobs/${backupJobId}`)
            .set('Authorization', alice.authHeader);
        expect(jobCheck.body.job.status).toBe('completed');
        expect(jobCheck.body.job.stats.messageCount).toBe(3);
        expect(jobCheck.body.job.stats.mediaCount).toBe(1);

        // Tải 2 lần liên tiếp đều thành công (không xóa ngay sau khi tải!)
        const dl1 = await request(app)
            .get(`/api/backups/local/${backupJobId}/download`)
            .set('Authorization', alice.authHeader)
            .buffer(true)
            .parse((res, cb) => {
                const chunks = [];
                res.on('data', (c) => chunks.push(c));
                res.on('end', () => cb(null, Buffer.concat(chunks)));
            });
        expect(dl1.status).toBe(200);
        expect(dl1.body.subarray(0, 4).toString('ascii')).toBe('MCBK');

        const dl2 = await request(app)
            .get(`/api/backups/local/${backupJobId}/download`)
            .set('Authorization', alice.authHeader);
        expect(dl2.status).toBe(200);

        // Sai passphrase khi restore -> fail-fast INVALID_PASSPHRASE ở Chunk 0
        const badPassRes = await request(app)
            .post('/api/backups/restore/local')
            .set('Authorization', alice.authHeader)
            .field('passphrase', 'wrong-passphrase')
            .attach('backup', dl1.body, 'backup.mcbackup');
        expect(badPassRes.status).toBe(202);
        await waitForBackupQueueIdle();
        const badPassJob = await BackupJob.findById(badPassRes.body.job._id).lean();
        expect(badPassJob.status).toBe('failed');
        expect(badPassJob.errorCode).toBe('INVALID_PASSPHRASE');

        // Alice xóa cuộc trò chuyện (soft-delete đặt clearedAt + hiddenAt) + giả lập xóa sạch tin nhắn & media cũ
        await request(app)
            .delete(`/api/conversations/${convId}`)
            .set('Authorization', alice.authHeader);
        await Message.deleteMany({ conversation: convId });
        await getStorage().delete(oldMediaKey);

        // Kiểm tra Alice hiện không thấy hội thoại trong danh sách
        const hiddenList = await request(app)
            .get('/api/conversations')
            .set('Authorization', alice.authHeader);
        expect(hiddenList.body.conversations).toHaveLength(0);

        // Restore đúng passphrase -> phải hạ clearedAt, xóa hiddenAt, sinh key mới cho ảnh, strip callInfo.callId
        const restore1 = await request(app)
            .post('/api/backups/restore/local')
            .set('Authorization', alice.authHeader)
            .field('passphrase', 'my-strong-passphrase')
            .attach('backup', dl1.body, 'backup.mcbackup');
        expect(restore1.status).toBe(202);
        await waitForBackupQueueIdle();

        const r1Job = await BackupJob.findById(restore1.body.job._id).lean();
        expect(r1Job.status).toBe('completed');
        expect(r1Job.stats.restoredMessages).toBe(3);
        expect(r1Job.stats.restoredMedia).toBe(1);

        // Hội thoại hiện lại và Alice đọc được đầy đủ 3 tin nhắn!
        const restoredList = await request(app)
            .get('/api/conversations')
            .set('Authorization', alice.authHeader);
        expect(restoredList.body.conversations).toHaveLength(1);

        const restoredMsgs = await request(app)
            .get(`/api/conversations/${convId}/messages`)
            .set('Authorization', alice.authHeader);
        expect(restoredMsgs.body.messages).toHaveLength(3);

        const restoredImgMsg = restoredMsgs.body.messages.find((m) => m.type === 'image');
        expect(restoredImgMsg.attachment.key).not.toBe(oldMediaKey); // Bắt buộc sinh key mới!
        expect(await getStorage().exists(restoredImgMsg.attachment.key)).toBe(true);

        const restoredCallMsg = restoredMsgs.body.messages.find((m) => m.type === 'call');
        expect(restoredCallMsg.callInfo.durationSec).toBe(42);
        expect(restoredCallMsg.callInfo.callId).toBeUndefined(); // callId đã bị strip!

        // Chạy Restore lần 2 -> 100% idempotent (0 tin trùng!)
        const restore2 = await request(app)
            .post('/api/backups/restore/local')
            .set('Authorization', alice.authHeader)
            .field('passphrase', 'my-strong-passphrase')
            .attach('backup', dl1.body, 'backup.mcbackup');
        await waitForBackupQueueIdle();
        const r2Job = await BackupJob.findById(restore2.body.job._id).lean();
        expect(r2Job.status).toBe('completed');
        expect(r2Job.stats.restoredMessages).toBe(0);
        expect(r2Job.stats.skippedDuplicates).toBe(3);
    });

    it('KHÔNG hạ joinedAt khi restore (chống lộ tin lúc vắng mặt); nhóm đã giải tán chỉ tạo lại gồm [me]; direct trùng pairKey tự map', async () => {
        // 1. Tạo nhóm Alice, Bob, Charlie
        const gRes = await request(app)
            .post('/api/conversations/group')
            .set('Authorization', alice.authHeader)
            .send({ name: 'Nhóm cũ', memberIds: [String(bob.user._id), String(charlie.user._id)] });
        const groupId = gRes.body.conversation._id;

        await request(app)
            .post(`/api/conversations/${groupId}/messages`)
            .set('Authorization', bob.authHeader)
            .send({ text: 'Tin lúc Bob còn trong nhóm' });

        // Bob backup trước khi rời nhóm
        const bRun = await request(app)
            .post('/api/backups/run')
            .set('Authorization', bob.authHeader)
            .send({ provider: 'local' });
        await waitForBackupQueueIdle();
        const bobBackupBuf = (
            await request(app)
                .get(`/api/backups/local/${bRun.body.job._id}/download`)
                .set('Authorization', bob.authHeader)
                .buffer(true)
                .parse((res, cb) => {
                    const chunks = [];
                    res.on('data', (c) => chunks.push(c));
                    res.on('end', () => cb(null, Buffer.concat(chunks)));
                })
        ).body;

        // Bob rời nhóm -> Alice nhắn tin bí mật lúc Bob vắng mặt -> Alice thêm Bob vào lại (joinedAt mới!)
        await request(app)
            .post(`/api/conversations/${groupId}/leave`)
            .set('Authorization', bob.authHeader);
        await new Promise((r) => setTimeout(r, 20));
        await request(app)
            .post(`/api/conversations/${groupId}/messages`)
            .set('Authorization', alice.authHeader)
            .send({ text: 'Tin bí mật lúc Bob không ở trong nhóm' });
        await new Promise((r) => setTimeout(r, 20));
        await request(app)
            .post(`/api/conversations/${groupId}/members`)
            .set('Authorization', alice.authHeader)
            .send({ memberIds: [String(bob.user._id)] });

        const joinedBefore = (await Conversation.findById(groupId).lean()).membersMeta.find(
            (m) => String(m.user) === String(bob.user._id)
        ).joinedAt;

        // Bob restore backup cũ -> joinedAt KHÔNG được hạ, không lộ tin bí mật lúc vắng mặt!
        await request(app)
            .post('/api/backups/restore/local')
            .set('Authorization', bob.authHeader)
            .attach('backup', bobBackupBuf, 'bob.mcbackup');
        await waitForBackupQueueIdle();

        const joinedAfter = (await Conversation.findById(groupId).lean()).membersMeta.find(
            (m) => String(m.user) === String(bob.user._id)
        ).joinedAt;
        expect(new Date(joinedAfter).getTime()).toBe(new Date(joinedBefore).getTime());

        const bobVisibleMsgs = await request(app)
            .get(`/api/conversations/${groupId}/messages`)
            .set('Authorization', bob.authHeader);
        expect(
            bobVisibleMsgs.body.messages.some((m) => m.text === 'Tin bí mật lúc Bob không ở trong nhóm')
        ).toBe(false);

        // 2. Alice giải tán nhóm (xóa cứng) -> Bob restore -> nhóm khôi phục CHỈ có [bob], createdBy=bob, admins=[bob], vẫn giữ tin của thành viên cũ
        await request(app)
            .delete(`/api/conversations/${groupId}`)
            .set('Authorization', alice.authHeader);
        expect(await Conversation.findById(groupId)).toBeNull();

        await request(app)
            .post('/api/backups/restore/local')
            .set('Authorization', bob.authHeader)
            .attach('backup', bobBackupBuf, 'bob2.mcbackup');
        await waitForBackupQueueIdle();

        const recreated = await Conversation.findById(groupId).lean();
        expect(recreated.participants.map(String)).toEqual([String(bob.user._id)]);
        expect(String(recreated.group.createdBy)).toBe(String(bob.user._id));
        expect(recreated.group.admins.map(String)).toEqual([String(bob.user._id)]);

        // 3. Direct trùng pairKey với _id khác -> map sang conversation hiện có không lỗi E11000
        const dOld = await request(app)
            .post('/api/conversations')
            .set('Authorization', alice.authHeader)
            .send({ userId: String(bob.user._id) });
        const oldDirectId = dOld.body.conversation._id;
        await request(app)
            .post(`/api/conversations/${oldDirectId}/messages`)
            .set('Authorization', alice.authHeader)
            .send({ text: 'Tin direct cũ' });

        const aRun = await request(app)
            .post('/api/backups/run')
            .set('Authorization', alice.authHeader)
            .send({ provider: 'local', conversationIds: [oldDirectId] });
        await waitForBackupQueueIdle();
        const aliceDirectBuf = (
            await request(app)
                .get(`/api/backups/local/${aRun.body.job._id}/download`)
                .set('Authorization', alice.authHeader)
                .buffer(true)
                .parse((res, cb) => {
                    const chunks = [];
                    res.on('data', (c) => chunks.push(c));
                    res.on('end', () => cb(null, Buffer.concat(chunks)));
                })
        ).body;

        // Xóa cứng conversation cũ và tạo mới với _id khác nhưng cùng pairKey
        await Message.deleteMany({ conversation: oldDirectId });
        await Conversation.deleteOne({ _id: oldDirectId });
        const dNew = await request(app)
            .post('/api/conversations')
            .set('Authorization', alice.authHeader)
            .send({ userId: String(bob.user._id) });
        const newDirectId = dNew.body.conversation._id;
        expect(newDirectId).not.toBe(oldDirectId);

        const rDirect = await request(app)
            .post('/api/backups/restore/local')
            .set('Authorization', alice.authHeader)
            .attach('backup', aliceDirectBuf, 'direct.mcbackup');
        await waitForBackupQueueIdle();
        const rDirectJob = await BackupJob.findById(rDirect.body.job._id).lean();
        expect(rDirectJob.status).toBe('completed');
        expect(rDirectJob.stats.restoredMessages).toBe(1);

        const mappedMsgs = await Message.find({ conversation: newDirectId }).lean();
        expect(mappedMsgs).toHaveLength(1);
        expect(mappedMsgs[0].text).toBe('Tin direct cũ');
    });

    it('chặn các tấn công Restore: sai HMAC/cross-user, Zip Slip, KDF header giả, canonicalJson + sigKeyId rotation', async () => {
        // Test canonicalJson bất biến thứ tự key & sigKeyId rotation
        expect(canonicalJson({ b: 1, a: { d: 2, c: 3 } })).toBe('{"a":{"c":3,"d":2},"b":1}');
        const signed = signManifest({ ownerUserId: '123', counts: { b: 2, a: 1 } });
        expect(signed.sigKeyId).toBe('v1');
        expect(verifyManifestSignature(signed)).toBe(true);
        expect(verifyManifestSignature({ ...signed, ownerUserId: '999' })).toBe(false);

        // 1. Tạo tệp .mcbackup giả mạo KDF header N = 65536 (DoS RAM) -> bị chặn INVALID_KDF_PARAMS ngay!
        const forgedKdfHeader = Buffer.from(
            JSON.stringify({
                encrypted: true,
                alg: 'xchacha20poly1305',
                kdf: 'scrypt',
                kdfParams: { N: 65536, r: 8, p: 1 },
                salt: crypto.randomBytes(32).toString('base64'),
                streamHeader: crypto.randomBytes(24).toString('base64'),
            }),
            'utf8'
        );
        const prefix = Buffer.alloc(10);
        Buffer.from('MCBK').copy(prefix, 0);
        prefix.writeUInt8(1, 4);
        prefix.writeUInt8(1, 5);
        prefix.writeUInt32BE(forgedKdfHeader.length, 6);
        const forgedBuf = Buffer.concat([prefix, forgedKdfHeader, Buffer.alloc(32)]);

        const kdfRes = await request(app)
            .post('/api/backups/restore/local')
            .set('Authorization', alice.authHeader)
            .field('passphrase', 'anypass')
            .attach('backup', forgedBuf, 'dos.mcbackup');
        await waitForBackupQueueIdle();
        const kdfJob = await BackupJob.findById(kdfRes.body.job._id).lean();
        expect(kdfJob.status).toBe('failed');
        expect(kdfJob.errorCode).toBe('INVALID_KDF_PARAMS');

        // 2. Tạo tệp ZIP thô chứa đường dẫn Zip Slip thật ("../evil.txt") -> bị chặn ZIP_SLIP_DETECTED!
        const tmpZip = path.join(getBackupTempDir(), 'zipslip.zip');
        const tmpMc = path.join(getBackupTempDir(), 'zipslip.mcbackup');
        const badName = Buffer.from('../evil.txt', 'utf8');
        const data = Buffer.from('evil', 'utf8');
        const lfh = Buffer.alloc(30);
        lfh.writeUInt32LE(0x04034b50, 0);
        lfh.writeUInt16LE(20, 4);
        lfh.writeUInt32LE(data.length, 18);
        lfh.writeUInt32LE(data.length, 22);
        lfh.writeUInt16LE(badName.length, 26);
        const cdOffset = lfh.length + badName.length + data.length;
        const cdh = Buffer.alloc(46);
        cdh.writeUInt32LE(0x02014b50, 0);
        cdh.writeUInt16LE(20, 4);
        cdh.writeUInt16LE(20, 6);
        cdh.writeUInt32LE(data.length, 20);
        cdh.writeUInt32LE(data.length, 24);
        cdh.writeUInt16LE(badName.length, 28);
        const eocd = Buffer.alloc(22);
        eocd.writeUInt32LE(0x06054b50, 0);
        eocd.writeUInt16LE(1, 8);
        eocd.writeUInt16LE(1, 10);
        eocd.writeUInt32LE(cdh.length + badName.length, 12);
        eocd.writeUInt32LE(cdOffset, 16);
        await fsp.writeFile(tmpZip, Buffer.concat([lfh, badName, data, cdh, badName, eocd]));
        await wrapBackupFile(tmpZip, tmpMc, null);
        const zipSlipBuf = await fsp.readFile(tmpMc);
        await fsp.unlink(tmpZip).catch(() => {});
        await fsp.unlink(tmpMc).catch(() => {});

        const slipRes = await request(app)
            .post('/api/backups/restore/local')
            .set('Authorization', alice.authHeader)
            .attach('backup', zipSlipBuf, 'slip.mcbackup');
        await waitForBackupQueueIdle();
        const slipJob = await BackupJob.findById(slipRes.body.job._id).lean();
        expect(slipJob.status).toBe('failed');
        expect(slipJob.errorCode).toBe('ZIP_SLIP_DETECTED');

        // 3. Tạo bản sao lưu hợp lệ của Alice rồi Charlie thử restore -> bị chặn BACKUP_OWNER_MISMATCH!
        const aRun = await request(app)
            .post('/api/backups/run')
            .set('Authorization', alice.authHeader)
            .send({ provider: 'local' });
        await waitForBackupQueueIdle();
        const aliceBuf = (
            await request(app)
                .get(`/api/backups/local/${aRun.body.job._id}/download`)
                .set('Authorization', alice.authHeader)
                .buffer(true)
                .parse((res, cb) => {
                    const chunks = [];
                    res.on('data', (c) => chunks.push(c));
                    res.on('end', () => cb(null, Buffer.concat(chunks)));
                })
        ).body;

        const crossRes = await request(app)
            .post('/api/backups/restore/local')
            .set('Authorization', charlie.authHeader)
            .attach('backup', aliceBuf, 'stolen.mcbackup');
        await waitForBackupQueueIdle();
        const crossJob = await BackupJob.findById(crossRes.body.job._id).lean();
        expect(crossJob.status).toBe('failed');
        expect(crossJob.errorCode).toBe('BACKUP_OWNER_MISMATCH');
    });

    it('Google Drive mock: OAuth auto-refresh token, Resumable Upload, invalid_grant -> revoked, Concurrency Lock 409 & Sweeper', async () => {
        const storedFiles = new Map();
        let refreshCalls = 0;
        let shouldRevoke = false;

        setGoogleDriveAdapterForTest({
            exchangeAuthCode: async ({ code, isMobileSdk }) => {
                expect(isMobileSdk).toBe(true);
                expect(code).toBe('valid-mobile-code');
                return {
                    accessToken: 'expired-token',
                    refreshToken: 'refresh-tok-1',
                    expiryDate: Date.now() - 10_000, // cố tình cho hết hạn ngay để test auto-refresh
                    scope: 'https://www.googleapis.com/auth/drive.file',
                    email: 'alice@gmail.com',
                };
            },
            refreshToken: async () => {
                refreshCalls++;
                if (shouldRevoke) return { error: 'invalid_grant' };
                return {
                    accessToken: `fresh-token-${refreshCalls}`,
                    refreshToken: 'refresh-tok-1',
                    expiryDate: Date.now() + 3600 * 1000,
                };
            },
            ensureBackupFolder: async () => 'folder-mychat-123',
            uploadStagedFile: async ({ filePath, fileName, totalBytes }) => {
                const content = await fsp.readFile(filePath);
                expect(content.length).toBe(totalBytes);
                const id = `gdrive_file_${Date.now()}`;
                storedFiles.set(id, { fileName, content });
                return { fileId: id, fileName, sizeBytes: totalBytes };
            },
            listFiles: async () =>
                [...storedFiles.entries()].map(([fileId, v]) => ({
                    fileId,
                    fileName: v.fileName,
                    sizeBytes: v.content.length,
                })),
            downloadFileToPath: async ({ fileId, destPath }) => {
                const entry = storedFiles.get(fileId);
                await fsp.writeFile(destPath, entry.content);
                return entry.content.length;
            },
        });

        // Kết nối Drive từ Mobile SDK (không truyền redirectUri)
        const connRes = await request(app)
            .post('/api/backups/google-drive/connect')
            .set('Authorization', alice.authHeader)
            .send({ authCode: 'valid-mobile-code' });
        expect(connRes.status).toBe(200);
        expect(connRes.body.accountLabel).toBe('alice@gmail.com');
        expect(refreshCalls).toBeGreaterThanOrEqual(1); // đã tự refresh khi tạo folder!

        // Chạy backup lên Drive + bắn song song request thứ 2 -> dính concurrency lock 409!
        const [r1, r2] = await Promise.all([
            request(app)
                .post('/api/backups/run')
                .set('Authorization', alice.authHeader)
                .send({ provider: 'google_drive' }),
            request(app)
                .post('/api/backups/run')
                .set('Authorization', alice.authHeader)
                .send({ provider: 'google_drive' }),
        ]);
        const statuses = [r1.status, r2.status].sort();
        expect(statuses).toEqual([202, 409]);

        await waitForBackupQueueIdle();
        const filesRes = await request(app)
            .get('/api/backups/google-drive/files')
            .set('Authorization', alice.authHeader);
        expect(filesRes.status).toBe(200);
        expect(filesRes.body.files).toHaveLength(1);

        // Giả lập token hết hạn + Google trả invalid_grant -> BackupConnection chuyển status='revoked'
        const connDoc = await BackupConnection.findOne({ userId: alice.user._id }).select('+encryptedCredentials');
        connDoc.encryptedCredentials = encryptCredentials({
            accessToken: 'old',
            refreshToken: 'revoked-refresh',
            expiryDate: Date.now() - 10_000,
            folderId: 'folder-mychat-123',
        });
        await connDoc.save();
        shouldRevoke = true;

        const revokedRes = await request(app)
            .get('/api/backups/google-drive/files')
            .set('Authorization', alice.authHeader);
        expect(revokedRes.status).toBe(401);
        expect(revokedRes.body.code).toBe('PROVIDER_AUTH_REVOKED');
        const updatedConn = await BackupConnection.findById(connDoc._id).lean();
        expect(updatedConn.status).toBe('revoked');

        // Test Sweeper dọn tệp mồ côi trong /tmp/mychat-backups
        const orphanPath = path.join(getBackupTempDir(), 'orphan-test.mcbackup');
        await fsp.writeFile(orphanPath, Buffer.from('stale'));
        const deleted = await sweepBackupTempDir({ maxOrphanAgeMs: 0 });
        expect(deleted).toBeGreaterThanOrEqual(1);
        await expect(fsp.stat(orphanPath)).rejects.toThrow();
    });

    it('benchmark sao lưu mã hóa 10.000 tin nhắn ổn định dưới ngưỡng RAM 450Mi (Keyset Pagination + async scrypt)', async () => {
        const dRes = await request(app)
            .post('/api/conversations')
            .set('Authorization', alice.authHeader)
            .send({ userId: String(bob.user._id) });
        const convId = dRes.body.conversation._id;

        const pastJoined = new Date(Date.now() - 30_000);
        await Conversation.updateOne(
            { _id: convId },
            { $set: { createdAt: pastJoined, 'membersMeta.$[].joinedAt': pastJoined } }
        );

        const baseTime = Date.now() - 20_000;
        const docs = Array.from({ length: 10000 }, (_, i) => ({
            conversation: convId,
            sender: i % 2 === 0 ? alice.user._id : bob.user._id,
            type: 'text',
            text: `Tin nhắn benchmark số ${i} kiểm tra giới hạn RAM 450Mi`,
            createdAt: new Date(baseTime + i),
            updatedAt: new Date(baseTime + i),
        }));
        await Message.insertMany(docs);

        const runRes = await request(app)
            .post('/api/backups/run')
            .set('Authorization', alice.authHeader)
            .send({ provider: 'local', passphrase: 'bench-passphrase-123' });
        expect(runRes.status).toBe(202);
        await waitForBackupQueueIdle();

        const j = await BackupJob.findById(runRes.body.job._id).lean();
        expect(j.status).toBe('completed');
        expect(j.stats.messageCount).toBe(10000);
        const rssMiB = Math.round(process.memoryUsage().rss / (1024 * 1024));
        expect(rssMiB).toBeLessThan(450);
    });
});
