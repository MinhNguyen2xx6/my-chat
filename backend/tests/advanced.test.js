import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import request from 'supertest';
import {
    setupTestEnv,
    teardownTestEnv,
    clearDatabase,
    createUserAndToken,
    makeFriends,
    startTestServer,
    connectTestSocket,
    waitForEvent,
    FIXTURES,
} from './setup.js';
import User from '../src/models/User.js';
import Session from '../src/models/Session.js';
import { getStorage, R2StorageDriver } from '../src/libs/storage/index.js';
import { setPushSenderForTest } from '../src/libs/push.js';

describe('Phase Hoàn thiện: Profile/Avatar/Block, Friends+, Edit/Recall/Reaction/Reply/Search, Pin/Mute, Auth Rotation & Metrics', () => {
    let srv;
    let alice, bob, charlie, dave;
    let pushedEvents = [];

    beforeAll(async () => {
        await setupTestEnv();
        srv = await startTestServer();
    });

    afterAll(async () => {
        setPushSenderForTest(null);
        await srv.close();
        await teardownTestEnv();
    });

    beforeEach(async () => {
        await clearDatabase();
        pushedEvents = [];
        setPushSenderForTest(async (evt) => {
            pushedEvents.push(evt);
        });
        alice = await createUserAndToken('alice');
        bob = await createUserAndToken('bob');
        charlie = await createUserAndToken('charlie');
        dave = await createUserAndToken('dave');
    });

    it('cập nhật hồ sơ (PATCH /me), upload avatar (xóa key cũ), đổi mật khẩu (thu hồi toàn bộ session)', async () => {
        // Cập nhật hồ sơ
        const upd = await request(srv.app)
            .patch('/api/users/me')
            .set('Authorization', alice.authHeader)
            .send({ displayName: 'Alice Nguyễn', bio: 'Xin chào MyChat', phone: '0901234567' });
        expect(upd.status).toBe(200);
        expect(upd.body.user.displayName).toBe('Alice Nguyễn');
        expect(upd.body.user.bio).toBe('Xin chào MyChat');
        expect(upd.body.user.phone).toBe('0901234567');

        // Trùng số điện thoại -> 409
        const dupPhone = await request(srv.app)
            .patch('/api/users/me')
            .set('Authorization', bob.authHeader)
            .send({ phone: '0901234567' });
        expect(dupPhone.status).toBe(409);

        // Upload avatar lần 1 & lần 2 -> key cũ bị xóa, avatarUrl là Signed URL hợp lệ
        const av1 = await request(srv.app)
            .post('/api/users/me/avatar')
            .set('Authorization', alice.authHeader)
            .attach('image', FIXTURES.png, { filename: 'av1.png', contentType: 'image/png' });
        expect(av1.status).toBe(200);
        const key1 = av1.body.user.avatarKey;
        expect(key1).toMatch(/^avatars\/[a-f0-9]{32}\.png$/);
        expect(av1.body.user.avatarUrl).toMatch(/^\/api\/files\/avatars\//);
        expect(await getStorage().exists(key1)).toBe(true);

        const av2 = await request(srv.app)
            .post('/api/users/me/avatar')
            .set('Authorization', alice.authHeader)
            .attach('image', FIXTURES.png, { filename: 'av2.png', contentType: 'image/png' });
        expect(av2.status).toBe(200);
        const key2 = av2.body.user.avatarKey;
        expect(key2).not.toBe(key1);
        expect(await getStorage().exists(key1)).toBe(false);
        expect(await getStorage().exists(key2)).toBe(true);

        // Đăng nhập tạo session -> đổi mật khẩu -> session bị xóa sạch
        await Session.create({
            userId: alice.user._id,
            refreshTokenHash: 'dummyhash123',
            expiresAt: new Date(Date.now() + 60_000),
        });
        const wrongPwd = await request(srv.app)
            .patch('/api/users/me/password')
            .set('Authorization', alice.authHeader)
            .send({ currentPassword: 'wrongpassword', newPassword: 'newpassword123' });
        expect(wrongPwd.status).toBe(400);

        const okPwd = await request(srv.app)
            .patch('/api/users/me/password')
            .set('Authorization', alice.authHeader)
            .send({ currentPassword: 'password123', newPassword: 'newpassword123' });
        expect(okPwd.status).toBe(200);
        expect(await Session.countDocuments({ userId: alice.user._id })).toBe(0);
    });

    it('chặn/bỏ chặn người dùng, lời mời đã gửi, thu hồi lời mời & gợi ý bạn chung', async () => {
        // Thiết lập mạng bạn chung: Alice <-> Bob, Bob <-> Charlie, Bob <-> Dave, Alice <-> Dave
        // => Charlie là bạn chung của Alice thông qua Bob (và Dave nếu Dave kết bạn Charlie)
        await makeFriends(alice.user, bob.user);
        await makeFriends(bob.user, charlie.user);
        await makeFriends(alice.user, dave.user);
        await makeFriends(dave.user, charlie.user);

        const sugRes = await request(srv.app)
            .get('/api/friends/suggestions')
            .set('Authorization', alice.authHeader);
        expect(sugRes.status).toBe(200);
        expect(sugRes.body.suggestions).toHaveLength(1);
        expect(sugRes.body.suggestions[0].user._id).toBe(String(charlie.user._id));
        expect(sugRes.body.suggestions[0].mutualFriendsCount).toBe(2);

        // Alice gửi lời mời cho Charlie -> kiểm tra /requests/sent -> thu hồi
        const sendReq = await request(srv.app)
            .post('/api/friends/requests')
            .set('Authorization', alice.authHeader)
            .send({ userId: String(charlie.user._id) });
        expect(sendReq.status).toBe(201);

        const sentList = await request(srv.app)
            .get('/api/friends/requests/sent')
            .set('Authorization', alice.authHeader);
        expect(sentList.status).toBe(200);
        expect(sentList.body.requests).toHaveLength(1);
        const reqId = sentList.body.requests[0]._id;

        const cancelReq = await request(srv.app)
            .delete(`/api/friends/requests/${reqId}`)
            .set('Authorization', alice.authHeader);
        expect(cancelReq.status).toBe(200);

        // Alice chặn Bob -> hủy bạn bè, Bob không gửi được lời mời, không nhắn tin, không gọi điện
        const convBefore = await request(srv.app)
            .post('/api/conversations')
            .set('Authorization', alice.authHeader)
            .send({ userId: String(bob.user._id) });
        const convId = convBefore.body.conversation._id;

        const blk = await request(srv.app)
            .post(`/api/users/me/blocked/${bob.user._id}`)
            .set('Authorization', alice.authHeader);
        expect(blk.status).toBe(200);

        const blkList = await request(srv.app)
            .get('/api/users/me/blocked')
            .set('Authorization', alice.authHeader);
        expect(blkList.body.blockedUsers).toHaveLength(1);

        const bobReqBlocked = await request(srv.app)
            .post('/api/friends/requests')
            .set('Authorization', bob.authHeader)
            .send({ userId: String(alice.user._id) });
        expect(bobReqBlocked.status).toBe(403);

        const bobMsgBlocked = await request(srv.app)
            .post(`/api/conversations/${convId}/messages`)
            .set('Authorization', bob.authHeader)
            .send({ text: 'Hello?' });
        expect(bobMsgBlocked.status).toBe(403);

        const bobSock = await connectTestSocket(srv.port, bob.token);
        try {
            const callAck = await new Promise((resolve) =>
                bobSock.emit('call:initiate', { conversationId: convId, mediaType: 'audio' }, resolve)
            );
            expect(callAck.ok).toBe(false);
            expect(callAck.code).toBe('BLOCKED');
        } finally {
            bobSock.disconnect();
        }

        // Bỏ chặn -> danh sách chặn trống
        await request(srv.app)
            .delete(`/api/users/me/blocked/${bob.user._id}`)
            .set('Authorization', alice.authHeader);
        const afterUnblk = await request(srv.app)
            .get('/api/users/me/blocked')
            .set('Authorization', alice.authHeader);
        expect(afterUnblk.body.blockedUsers).toHaveLength(0);
    });

    it('sửa tin nhắn, thu hồi tin nhắn (xóa file vật lý), reaction toggle, replyTo, search, ghim/tắt thông báo & FCM offline', async () => {
        await makeFriends(alice.user, bob.user);
        await makeFriends(alice.user, charlie.user);

        const c1Res = await request(srv.app)
            .post('/api/conversations')
            .set('Authorization', alice.authHeader)
            .send({ userId: String(bob.user._id) });
        const conv1 = c1Res.body.conversation._id;

        const c2Res = await request(srv.app)
            .post('/api/conversations')
            .set('Authorization', alice.authHeader)
            .send({ userId: String(charlie.user._id) });
        const conv2 = c2Res.body.conversation._id;

        // Đăng ký FCM cho Bob (Bob đang offline) -> gửi tin -> đẩy FCM message_new
        await request(srv.app)
            .post('/api/users/me/fcm-token')
            .set('Authorization', bob.authHeader)
            .send({ token: 'bob-fcm-msg-token', platform: 'android' });

        const m1 = await request(srv.app)
            .post(`/api/conversations/${conv1}/messages`)
            .set('Authorization', alice.authHeader)
            .send({ text: 'Xin chào đồ án MyChat' });
        expect(m1.status).toBe(201);
        expect(pushedEvents.some((e) => e.data.event === 'message_new')).toBe(true);

        // Bob tắt thông báo conv1 -> Alice gửi tin mới KHÔNG đẩy FCM
        pushedEvents = [];
        await request(srv.app)
            .patch(`/api/conversations/${conv1}/preferences`)
            .set('Authorization', bob.authHeader)
            .send({ mutedUntil: new Date(Date.now() + 3600_000).toISOString() });

        const mReply = await request(srv.app)
            .post(`/api/conversations/${conv1}/messages`)
            .set('Authorization', alice.authHeader)
            .send({ text: 'Trả lời tin đầu', replyTo: m1.body.message._id });
        expect(mReply.status).toBe(201);
        expect(mReply.body.message.replyTo).toBe(m1.body.message._id);
        expect(mReply.body.message.replyToInfo.text).toBe('Xin chào đồ án MyChat');
        expect(pushedEvents).toHaveLength(0);

        // Sửa tin nhắn mReply -> cập nhật isEdited + lastMessage
        const editRes = await request(srv.app)
            .patch(`/api/conversations/${conv1}/messages/${mReply.body.message._id}`)
            .set('Authorization', alice.authHeader)
            .send({ text: 'Trả lời đã chỉnh sửa' });
        expect(editRes.status).toBe(200);
        expect(editRes.body.message.isEdited).toBe(true);
        expect(editRes.body.message.text).toBe('Trả lời đã chỉnh sửa');

        // Reaction toggle: add -> update -> remove
        const rAdd = await request(srv.app)
            .post(`/api/conversations/${conv1}/messages/${m1.body.message._id}/reactions`)
            .set('Authorization', bob.authHeader)
            .send({ emoji: '❤️' });
        expect(rAdd.body.action).toBe('added');
        expect(rAdd.body.reactions).toHaveLength(1);

        const rRem = await request(srv.app)
            .post(`/api/conversations/${conv1}/messages/${m1.body.message._id}/reactions`)
            .set('Authorization', bob.authHeader)
            .send({ emoji: '❤️' });
        expect(rRem.body.action).toBe('removed');
        expect(rRem.body.reactions).toHaveLength(0);

        // Tìm kiếm trong hội thoại
        const searchRes = await request(srv.app)
            .get(`/api/conversations/${conv1}/messages/search?q=chỉnh sửa`)
            .set('Authorization', bob.authHeader);
        expect(searchRes.status).toBe(200);
        expect(searchRes.body.messages).toHaveLength(1);
        expect(searchRes.body.messages[0]._id).toBe(mReply.body.message._id);

        // Gửi ảnh rồi thu hồi -> xóa file vật lý & ẩn nội dung
        const imgMsg = await request(srv.app)
            .post(`/api/conversations/${conv1}/messages/image`)
            .set('Authorization', alice.authHeader)
            .attach('image', FIXTURES.png, { filename: 'recall.png', contentType: 'image/png' });
        const imgKey = imgMsg.body.message.attachment.key;
        expect(await getStorage().exists(imgKey)).toBe(true);

        const recRes = await request(srv.app)
            .delete(`/api/conversations/${conv1}/messages/${imgMsg.body.message._id}`)
            .set('Authorization', alice.authHeader);
        expect(recRes.status).toBe(200);
        expect(recRes.body.message.isRecalled).toBe(true);
        expect(recRes.body.message.attachment).toBeUndefined();
        expect(await getStorage().exists(imgKey)).toBe(false);

        // Ghim conv1 -> gửi tin mới ở conv2 -> conv1 vẫn đứng đầu listConversations của Alice!
        await request(srv.app)
            .patch(`/api/conversations/${conv1}/preferences`)
            .set('Authorization', alice.authHeader)
            .send({ isPinned: true });
        await new Promise((r) => setTimeout(r, 20));
        await request(srv.app)
            .post(`/api/conversations/${conv2}/messages`)
            .set('Authorization', alice.authHeader)
            .send({ text: 'Tin mới ở conv2' });

        const listPinned = await request(srv.app)
            .get('/api/conversations')
            .set('Authorization', alice.authHeader);
        expect(listPinned.body.conversations[0]._id).toBe(conv1);
        expect(listPinned.body.conversations[0].isPinned).toBe(true);
    });

    it('Auth Refresh Token Rotation (hash SHA-256), quản lý phiên thiết bị, Helmet, Prometheus /metrics, OpenAPI /api/docs & R2 driver', async () => {
        // SignIn mobile -> lưu refreshTokenHash (KHÔNG lưu plaintext)
        const loginRes = await request(srv.app)
            .post('/api/auth/signin')
            .set('x-client', 'mobile')
            .set('x-device-name', 'Pixel 8 Pro')
            .send({ username: alice.user.username, password: 'password123' });
        expect(loginRes.status).toBe(200);
        expect(loginRes.headers['x-content-type-options']).toBe('nosniff'); // helmet
        const rt1 = loginRes.body.refreshToken;

        const sessDoc = await Session.findOne({ userId: alice.user._id }).lean();
        expect(sessDoc.refreshToken).toBeUndefined(); // không lưu plaintext!
        expect(sessDoc.refreshTokenHash).toMatch(/^[a-f0-9]{64}$/);
        expect(sessDoc.deviceName).toBe('Pixel 8 Pro');

        // Refresh Token Rotation: cấp rt2 mới & vô hiệu hóa rt1 ngay lập tức
        const refRes = await request(srv.app)
            .post('/api/auth/refresh')
            .set('x-client', 'mobile')
            .send({ refreshToken: rt1 });
        expect(refRes.status).toBe(200);
        expect(refRes.body.accessToken).toBeTruthy();
        expect(refRes.body.refreshToken).toBeTruthy();
        expect(refRes.body.refreshToken).not.toBe(rt1);

        // Dùng lại rt1 cũ TRONG Grace Window (45s) -> trả lại cùng cặp token mới (chống 401 khi rớt mạng)
        const graceRes = await request(srv.app)
            .post('/api/auth/refresh')
            .set('x-client', 'mobile')
            .send({ refreshToken: rt1 });
        expect(graceRes.status).toBe(200);
        expect(graceRes.body.refreshToken).toBe(refRes.body.refreshToken);
        expect(graceRes.body.accessToken).toBe(refRes.body.accessToken);

        // Hết Grace Window -> dùng lại rt1 cũ phải bị từ chối 401 VÀ tự thu hồi chuỗi phiên (Reuse Detection)!
        await Session.updateOne(
            { userId: alice.user._id },
            { $set: { graceUntil: new Date(Date.now() - 1000) } }
        );
        const reuseRes = await request(srv.app)
            .post('/api/auth/refresh')
            .set('x-client', 'mobile')
            .send({ refreshToken: rt1 });
        expect(reuseRes.status).toBe(401);

        const revokedCheck = await request(srv.app)
            .get('/api/auth/sessions')
            .set('Authorization', `Bearer ${refRes.body.accessToken}`);
        expect(revokedCheck.status).toBe(401);

        // Đăng nhập lại để kiểm tra liệt kê & thu hồi session từ xa
        const login2 = await request(srv.app)
            .post('/api/auth/signin')
            .set('x-client', 'mobile')
            .set('x-device-name', 'Pixel 8 Pro')
            .send({ username: alice.user.username, password: 'password123' });
        expect(login2.status).toBe(200);

        const sessList = await request(srv.app)
            .get('/api/auth/sessions')
            .set('Authorization', `Bearer ${login2.body.accessToken}`);
        expect(sessList.status).toBe(200);
        expect(sessList.body.sessions).toHaveLength(1);

        const rev = await request(srv.app)
            .delete(`/api/auth/sessions/${sessList.body.sessions[0]._id}`)
            .set('Authorization', `Bearer ${login2.body.accessToken}`);
        expect(rev.status).toBe(200);

        // /metrics Prometheus & /api/docs OpenAPI 3.1
        const metricsRes = await request(srv.app).get('/metrics');
        expect(metricsRes.status).toBe(200);
        expect(metricsRes.text).toContain('mychat_http_requests_total');
        expect(metricsRes.text).toContain('mychat_online_users');

        const specRes = await request(srv.app).get('/api/docs/openapi.json');
        expect(specRes.status).toBe(200);
        expect(specRes.body.openapi).toBe('3.1.0');
        expect(specRes.body.paths['/api/users/me/avatar']).toBeTruthy();

        // R2StorageDriver chống SSRF accountId
        expect(() => new R2StorageDriver({ accountId: 'evil.com/path', bucketName: 'b' })).toThrow();
        const r2 = new R2StorageDriver({
            accountId: 'a'.repeat(32),
            bucketName: 'mychat-media',
            accessKeyId: 'k',
            secretAccessKey: 's',
        });
        expect(r2.isRemote).toBe(true);
        expect(r2.getUrl(`images/${'b'.repeat(32)}.png`)).toMatch(/^\/api\/files\/images\//);
    });
});
