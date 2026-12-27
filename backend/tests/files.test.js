import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import request from 'supertest';
import {
    setupTestEnv,
    teardownTestEnv,
    clearDatabase,
    createUserAndToken,
    makeFriends,
    FIXTURES,
} from './setup.js';
import { createApp } from '../src/app.js';
import { getStorage, computeStableExpiry, verifySignedKey } from '../src/libs/storage/index.js';
import Message from '../src/models/Message.js';
import User from '../src/models/User.js';

describe('Phase 1: StorageService, Stable Signed URL & Đa dạng File', () => {
    let app;
    let alice, bob, charlie;
    let convId;

    beforeAll(async () => {
        await setupTestEnv();
        app = createApp();
    });

    afterAll(async () => {
        await teardownTestEnv();
    });

    beforeEach(async () => {
        await clearDatabase();
        alice = await createUserAndToken('alice');
        bob = await createUserAndToken('bob');
        charlie = await createUserAndToken('charlie');
        await makeFriends(alice.user, bob.user);

        const res = await request(app)
            .post('/api/conversations')
            .set('Authorization', alice.authHeader)
            .send({ userId: String(bob.user._id) });
        expect(res.status).toBe(200);
        convId = res.body.conversation._id;
    });

    it('upload ảnh qua /messages/image lưu attachment.key (không lưu /uploads/) và tương thích imageUrl', async () => {
        const res = await request(app)
            .post(`/api/conversations/${convId}/messages/image`)
            .set('Authorization', alice.authHeader)
            .attach('image', FIXTURES.png, { filename: 'anh-test.png', contentType: 'image/png' });

        expect(res.status).toBe(201);
        const msg = res.body.message;
        expect(msg.type).toBe('image');
        expect(msg.sender).toBe(String(alice.user._id));
        expect(msg.attachment.key).toMatch(/^images\/[a-f0-9]{32}\.png$/);
        expect(msg.imageUrl).toBe(msg.attachment.url);
        expect(msg.attachment.url).toMatch(/^\/api\/files\/images\//);

        // Kiểm tra DB chỉ lưu key, không lưu /uploads/
        const dbMsg = await Message.findById(msg._id).lean();
        expect(dbMsg.attachment.key).toBe(msg.attachment.key);
        expect(dbMsg.imageUrl).toBeUndefined();

        // Tải ảnh bằng Signed URL hợp lệ -> 200 + X-Content-Type-Options: nosniff
        const fileRes = await request(app).get(msg.attachment.url);
        expect(fileRes.status).toBe(200);
        expect(fileRes.headers['x-content-type-options']).toBe('nosniff');
        expect(Buffer.compare(fileRes.body, FIXTURES.png)).toBe(0);
    });

    it('chấp nhận voice note Android (.m4a container video/mp4) & audio WebM khi gửi kind=audio', async () => {
        const m4aRes = await request(app)
            .post(`/api/conversations/${convId}/messages/file`)
            .set('Authorization', alice.authHeader)
            .field('kind', 'audio')
            .field('duration', '12.5')
            .field('waveform', JSON.stringify([0.1, 0.5, 0.9, 0.3]))
            .attach('file', FIXTURES.mp4Voice, { filename: 'voice_note.m4a', contentType: 'audio/mp4' });

        expect(m4aRes.status).toBe(201);
        expect(m4aRes.body.message.type).toBe('audio');
        expect(m4aRes.body.message.attachment.key).toMatch(/^audios\/[a-f0-9]{32}\.m4a$/);
        expect(m4aRes.body.message.attachment.duration).toBe(12.5);
        expect(m4aRes.body.message.attachment.waveform).toEqual([0.1, 0.5, 0.9, 0.3]);

        const webmRes = await request(app)
            .post(`/api/conversations/${convId}/messages/file`)
            .set('Authorization', alice.authHeader)
            .field('kind', 'audio')
            .attach('file', FIXTURES.webmAudio, { filename: 'record.webm', contentType: 'audio/webm' });

        expect(webmRes.status).toBe(201);
        expect(webmRes.body.message.type).toBe('audio');
        expect(webmRes.body.message.attachment.key).toMatch(/^audios\/[a-f0-9]{32}\.webm$/);
    });

    it('upload PDF & TXT thành công với Content-Disposition: attachment; chặn HTML & giả mạo magic bytes', async () => {
        const pdfRes = await request(app)
            .post(`/api/conversations/${convId}/messages/file`)
            .set('Authorization', alice.authHeader)
            .field('kind', 'file')
            .attach('file', FIXTURES.pdf, { filename: 'Báo cáo quý 1.pdf', contentType: 'application/pdf' });

        expect(pdfRes.status).toBe(201);
        expect(pdfRes.body.message.type).toBe('file');
        expect(pdfRes.body.message.attachment.key).toMatch(/^files\/[a-f0-9]{32}\.pdf$/);

        const signedGet = await request(app).get(pdfRes.body.message.attachment.url);
        expect(signedGet.status).toBe(200);
        expect(signedGet.headers['content-disposition']).toContain('attachment');
        expect(signedGet.headers['x-content-type-options']).toBe('nosniff');

        const txtRes = await request(app)
            .post(`/api/conversations/${convId}/messages/file`)
            .set('Authorization', alice.authHeader)
            .field('kind', 'file')
            .attach('file', FIXTURES.txt, { filename: 'ghi-chu.txt', contentType: 'text/plain' });
        expect(txtRes.status).toBe(201);
        expect(txtRes.body.message.attachment.key).toMatch(/^files\/[a-f0-9]{32}\.txt$/);

        // Chặn HTML trực tiếp
        const htmlRes = await request(app)
            .post(`/api/conversations/${convId}/messages/file`)
            .set('Authorization', alice.authHeader)
            .field('kind', 'file')
            .attach('file', FIXTURES.html, { filename: 'xss.html', contentType: 'text/html' });
        expect(htmlRes.status).toBe(400);

        // Chặn file HTML đổi đuôi thành .jpg (giả mạo magic bytes)
        const spoofRes = await request(app)
            .post(`/api/conversations/${convId}/messages/image`)
            .set('Authorization', alice.authHeader)
            .attach('image', FIXTURES.html, { filename: 'fake.jpg', contentType: 'image/jpeg' });
        expect(spoofRes.status).toBe(400);
    });

    it('Signed URL ổn định trong cùng ngày UTC (đổi đúng 00:00 UTC, sống 12-36h) & chặn chữ ký sai/hết hạn', async () => {
        const morning = Date.UTC(2026, 5, 10, 0, 1, 0);
        const night = Date.UTC(2026, 5, 10, 23, 59, 0);
        const nextDay = Date.UTC(2026, 5, 11, 0, 0, 1);

        const expMorning = computeStableExpiry(morning);
        const expNight = computeStableExpiry(night);
        const expNext = computeStableExpiry(nextDay);

        expect(expMorning).toBe(expNight);
        expect(expNext).toBeGreaterThan(expNight);
        // Sống tối đa 36h (lúc 00:00 UTC) và tối thiểu 12h (lúc 23:59 UTC)
        expect(expMorning * 1000 - morning).toBeLessThanOrEqual(36 * 3600 * 1000);
        expect(expNight * 1000 - night).toBeGreaterThanOrEqual(12 * 3600 * 1000);

        const uploadRes = await request(app)
            .post(`/api/conversations/${convId}/messages/image`)
            .set('Authorization', alice.authHeader)
            .attach('image', FIXTURES.png, { filename: 'cache.png', contentType: 'image/png' });

        const url1 = uploadRes.body.message.attachment.url;
        const listRes = await request(app)
            .get(`/api/conversations/${convId}/messages`)
            .set('Authorization', alice.authHeader);
        const url2 = listRes.body.messages[0].attachment.url;
        expect(url1).toBe(url2);

        // Sửa chữ ký -> 403
        const tamperedUrl = `${url1.slice(0, -2)}00`;
        const badRes = await request(app).get(tamperedUrl);
        expect(badRes.status).toBe(403);

        // Chặn path traversal trên LocalStorage
        expect(() => getStorage().resolveSafePath('images/../../etc/passwd')).toThrow();
        expect(verifySignedKey({ key: 'images/../secret.txt', exp: expMorning, sig: 'a'.repeat(64) })).toBe(false);
    });

    it('phân quyền chặt cho non-member trên /media, /download và POST /api/files/sign (kèm quy tắc avatars/*)', async () => {
        const upRes = await request(app)
            .post(`/api/conversations/${convId}/messages/file`)
            .set('Authorization', alice.authHeader)
            .field('kind', 'file')
            .attach('file', FIXTURES.pdf, { filename: 'secret.pdf', contentType: 'application/pdf' });

        const msgId = upRes.body.message._id;
        const fileKey = upRes.body.message.attachment.key;

        // Non-member Charlie bị từ chối trên /media và /download
        const nonMemberMedia = await request(app)
            .get(`/api/conversations/${convId}/media?category=file`)
            .set('Authorization', charlie.authHeader);
        expect(nonMemberMedia.status).toBe(404);

        const nonMemberDownload = await request(app)
            .get(`/api/conversations/${convId}/messages/${msgId}/download`)
            .set('Authorization', charlie.authHeader);
        expect(nonMemberDownload.status).toBe(404);

        // Member Bob tải được bình thường
        const memberDownload = await request(app)
            .get(`/api/conversations/${convId}/messages/${msgId}/download`)
            .set('Authorization', bob.authHeader);
        expect(memberDownload.status).toBe(200);
        expect(memberDownload.headers['content-disposition']).toContain('secret.pdf');

        // Tạo 1 avatar file để kiểm tra quy tắc avatars/*
        const avatarSaved = await getStorage().saveBuffer({
            buffer: FIXTURES.png,
            category: 'avatars',
            ext: 'png',
        });

        // Charlie (đã đăng nhập nhưng không phải thành viên chat) xin sign cả avatarKey lẫn fileKey
        const charlieSign = await request(app)
            .post('/api/files/sign')
            .set('Authorization', charlie.authHeader)
            .send({ keys: [avatarSaved.key, fileKey, 'images/../../etc/passwd'] });
        expect(charlieSign.status).toBe(200);
        expect(charlieSign.body.urls[avatarSaved.key]).toMatch(/^\/api\/files\/avatars\//);
        expect(charlieSign.body.urls[fileKey]).toBeUndefined();
        expect(charlieSign.body.denied).toContain(fileKey);
        expect(charlieSign.body.denied).toContain('images/../../etc/passwd');

        // Bob (thành viên) xin sign fileKey -> được cấp
        const bobSign = await request(app)
            .post('/api/files/sign')
            .set('Authorization', bob.authHeader)
            .send({ keys: [fileKey] });
        expect(bobSign.status).toBe(200);
        expect(bobSign.body.urls[fileKey]).toMatch(/^\/api\/files\/files\//);
    });

    it('chặn sticker.url tự do từ client và xử lý fallback an toàn khi sender đã xóa tài khoản', async () => {
        // Gửi sticker kèm url độc hại -> server bỏ qua url, chỉ resolve từ catalog
        const stRes = await request(app)
            .post(`/api/conversations/${convId}/messages`)
            .set('Authorization', alice.authHeader)
            .send({
                type: 'sticker',
                sticker: {
                    packId: 'mychat-vn',
                    stickerId: 'hello',
                    url: 'https://evil-tracker.example.com/pixel.png',
                },
            });
        expect(stRes.status).toBe(201);
        expect(stRes.body.message.sticker).toEqual({
            packId: 'mychat-vn',
            stickerId: 'hello',
            label: 'Xin chào',
        });
        expect(stRes.body.message.sticker.url).toBeUndefined();

        // Xóa tài khoản Alice rồi Bob đọc tin nhắn -> không crash, có fallback deleted: true
        await User.deleteOne({ _id: alice.user._id });
        const listRes = await request(app)
            .get(`/api/conversations/${convId}/messages`)
            .set('Authorization', bob.authHeader);
        expect(listRes.status).toBe(200);
        expect(listRes.body.messages[0].senderInfo.deleted).toBe(true);
        expect(listRes.body.messages[0].senderInfo.displayName).toBe('Người dùng đã xóa');
    });
});
