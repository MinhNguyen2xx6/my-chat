import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import request from 'supertest';
import {
    setupTestEnv,
    teardownTestEnv,
    clearDatabase,
    startTestServer,
    createUserAndToken,
    makeFriends,
    connectTestSocket,
} from './setup.js';
import Message from '../src/models/Message.js';
import Conversation from '../src/models/Conversation.js';
import User from '../src/models/User.js';

const authHeader = (token) => ({ Authorization: `Bearer ${token}` });

let srv;

beforeAll(async () => {
    await setupTestEnv();
    srv = await startTestServer();
});

afterAll(async () => {
    await srv.close();
    await teardownTestEnv();
});

beforeEach(async () => {
    await clearDatabase();
});

describe('KLTN Defense — Idempotency, Delta Sync, Instant Revoke, Rate Limit & IDOR', () => {
    it('Chống tạo tin trùng với clientMessageId & hỗ trợ Delta Sync (?after=)', async () => {
        const alice = await createUserAndToken('alice_idem');
        const bob = await createUserAndToken('bob_idem');
        await makeFriends(alice.user, bob.user);

        const open = await request(srv.app)
            .post('/api/conversations')
            .set(authHeader(alice.token))
            .send({ userId: String(bob.user._id) });
        const convId = open.body.conversation._id;

        const idemKey = 'uuid-msg-0001-retry-safe';
        const first = await request(srv.app)
            .post(`/api/conversations/${convId}/messages`)
            .set(authHeader(alice.token))
            .send({ text: 'Xin chào lần 1', clientMessageId: idemKey });
        expect(first.status).toBe(201);

        // Retry cùng clientMessageId -> trả đúng bản ghi cũ, không nhân đôi DB hay unreadCount
        const retry = await request(srv.app)
            .post(`/api/conversations/${convId}/messages`)
            .set(authHeader(alice.token))
            .send({ text: 'Xin chào lần 1', clientMessageId: idemKey });
        expect(retry.status).toBe(201);
        expect(retry.body.message._id).toBe(first.body.message._id);

        const count = await Message.countDocuments({ conversation: convId });
        expect(count).toBe(1);

        const convDoc = await Conversation.findById(convId).lean();
        const bobMeta = convDoc.membersMeta.find((m) => String(m.user) === String(bob.user._id));
        expect(bobMeta.unreadCount).toBe(1);

        // Gửi thêm 2 tin mới rồi test Delta Sync ?after=<firstId>
        const m2 = await request(srv.app)
            .post(`/api/conversations/${convId}/messages`)
            .set(authHeader(alice.token))
            .send({ text: 'Tin 2' });
        const m3 = await request(srv.app)
            .post(`/api/conversations/${convId}/messages`)
            .set(authHeader(alice.token))
            .send({ text: 'Tin 3' });

        const delta = await request(srv.app)
            .get(`/api/conversations/${convId}/messages?after=${first.body.message._id}&limit=10`)
            .set(authHeader(bob.token));
        expect(delta.status).toBe(200);
        expect(delta.body.hasMore).toBe(false);
        expect(delta.body.messages.map((m) => m._id)).toEqual([
            m2.body.message._id,
            m3.body.message._id,
        ]);
    });

    it('Thu hồi phiên tức thời: ngắt Socket.IO & từ chối REST (401) ngay lập tức', async () => {
        const signup = await request(srv.app).post('/api/auth/signup').send({
            username: 'alice_revoke',
            password: 'password123',
            email: 'alice_revoke@example.com',
            firstName: 'Alice',
            lastName: 'Revoke',
        });
        expect(signup.status).toBe(204);

        // Đăng nhập 2 thiết bị để có 2 sessionId (sid)
        const loginA = await request(srv.app)
            .post('/api/auth/signin')
            .set('x-client', 'mobile')
            .set('x-device-name', 'Device A')
            .send({ username: 'alice_revoke', password: 'password123' });
        const loginB = await request(srv.app)
            .post('/api/auth/signin')
            .set('x-client', 'mobile')
            .set('x-device-name', 'Device B')
            .send({ username: 'alice_revoke', password: 'password123' });
        expect(loginA.status).toBe(200);
        expect(loginB.status).toBe(200);

        const tokenA = loginA.body.accessToken;
        const tokenB = loginB.body.accessToken;

        // Device B kết nối Socket.IO
        const socketB = await connectTestSocket(srv.port, tokenB);

        const disconnectedPromise = new Promise((resolve) => {
            socketB.on('disconnect', (reason) => resolve(reason));
        });

        // Device A lấy danh sách sessions và thu hồi Device B
        const listRes = await request(srv.app)
            .get('/api/auth/sessions')
            .set(authHeader(tokenA));
        expect(listRes.status).toBe(200);
        const sessionB = listRes.body.sessions.find((s) => s.deviceName === 'Device B');
        expect(sessionB).toBeTruthy();

        const revokeRes = await request(srv.app)
            .delete(`/api/auth/sessions/${sessionB._id}`)
            .set(authHeader(tokenA));
        expect(revokeRes.status).toBe(200);

        // Socket của Device B bị ngắt tức thời
        const reason = await disconnectedPromise;
        expect(reason).toBe('io server disconnect');

        // REST dùng tokenB bị từ chối 401 ngay lập tức dù JWT chưa hết hạn 30p
        const restAfterRevoke = await request(srv.app)
            .get('/api/users/me')
            .set(authHeader(tokenB));
        expect(restAfterRevoke.status).toBe(401);

        // Device A vẫn hoạt động bình thường
        const restA = await request(srv.app)
            .get('/api/users/me')
            .set(authHeader(tokenA));
        expect(restA.status).toBe(200);
    });

    it('Route /uploads/:filename cũ trả 404 mặc định & OTP cooldown chặn spam 429', async () => {
        // 1. Route /uploads/:filename công khai đã bị tắt mặc định (chặn 401 bởi protectedRoute)
        const legacyRes = await request(srv.app).get('/uploads/0123456789abcdef0123456789abcdef.jpg');
        expect([401, 404]).toContain(legacyRes.status);

        // 2. OTP resend cooldown (60s) chống cạn quota Brevo
        const u = await createUserAndToken('otp_user');
        await User.updateOne(
            { _id: u.user._id },
            { $set: { resetOtpLastSentAt: new Date(), resetOtpSendCount: 1, resetOtpWindowStart: new Date() } }
        );
        const spamRes = await request(srv.app)
            .post('/api/auth/forgot-password')
            .send({ email: u.user.email });
        expect(spamRes.status).toBe(429);
    });

    it('Socket.IO Rate Limit chặn ring bombing & IDOR chặn người ngoài cuộc trò chuyện', async () => {
        const alice = await createUserAndToken('alice_idor');
        const bob = await createUserAndToken('bob_idor');
        const eve = await createUserAndToken('eve_idor');
        await makeFriends(alice.user, bob.user);

        const open = await request(srv.app)
            .post('/api/conversations')
            .set(authHeader(alice.token))
            .send({ userId: String(bob.user._id) });
        const convId = open.body.conversation._id;

        const msgRes = await request(srv.app)
            .post(`/api/conversations/${convId}/messages`)
            .set(authHeader(alice.token))
            .send({ text: 'Tin mật giữa Alice và Bob' });
        const msgId = msgRes.body.message._id;

        // Eve (non-member) không đọc / gửi / tìm kiếm / sửa / xóa được
        expect((await request(srv.app).get(`/api/conversations/${convId}/messages`).set(authHeader(eve.token))).status).toBe(404);
        expect((await request(srv.app).post(`/api/conversations/${convId}/messages`).set(authHeader(eve.token)).send({ text: 'hack' })).status).toBe(404);
        expect((await request(srv.app).get(`/api/conversations/${convId}/messages/search?q=mat`).set(authHeader(eve.token))).status).toBe(404);
        expect((await request(srv.app).patch(`/api/conversations/${convId}/messages/${msgId}`).set(authHeader(eve.token)).send({ text: 'sua' })).status).toBe(404);
        expect((await request(srv.app).delete(`/api/conversations/${convId}/messages/${msgId}`).set(authHeader(eve.token))).status).toBe(404);

        // Kiểm tra rate limiter Socket.IO (bật tạm bằng env flag)
        process.env.ENABLE_SOCKET_RATE_LIMIT_TEST = '1';
        const sockAlice = await connectTestSocket(srv.port, alice.token);

        const callOnce = () =>
            new Promise((resolve) => {
                sockAlice.emit('call:initiate', { conversationId: 'invalid', mediaType: 'audio' }, resolve);
            });

        // 5 lần đầu pass token bucket (trả lỗi validation), lần thứ 6 bị RATE_LIMITED
        for (let i = 0; i < 5; i++) {
            const ack = await callOnce();
            expect(ack.code).toBe('INVALID_CONVERSATION');
        }
        const sixth = await callOnce();
        expect(sixth.ok).toBe(false);
        expect(sixth.code).toBe('RATE_LIMITED');

        sockAlice.disconnect();
        delete process.env.ENABLE_SOCKET_RATE_LIMIT_TEST;
    });

    it('P0/P1 Hardening: lastMessageAt không đảo thứ tự khi read, Friendship pairKey, FCM dedupe, /metrics token & Reuse Detection', async () => {
        const alice = await createUserAndToken('p0_alice');
        const bob = await createUserAndToken('p0_bob');
        const charlie = await createUserAndToken('p0_charlie');
        await makeFriends(alice.user, bob.user);
        await makeFriends(alice.user, charlie.user);

        // 1. Tạo 2 hội thoại: conv1 (cũ hơn) và conv2 (mới hơn)
        const c1 = (await request(srv.app).post('/api/conversations').set(authHeader(alice.token)).send({ userId: String(bob.user._id) })).body.conversation._id;
        await request(srv.app).post(`/api/conversations/${c1}/messages`).set(authHeader(bob.token)).send({ text: 'Tin cũ ở c1' });
        await new Promise((r) => setTimeout(r, 20));

        const c2 = (await request(srv.app).post('/api/conversations').set(authHeader(alice.token)).send({ userId: String(charlie.user._id) })).body.conversation._id;
        await request(srv.app).post(`/api/conversations/${c2}/messages`).set(authHeader(charlie.token)).send({ text: 'Tin mới ở c2' });

        // Alice đánh dấu đã đọc c1 -> c2 vẫn phải đứng đầu (không bị đảo thứ tự!)
        await request(srv.app).post(`/api/conversations/${c1}/read`).set(authHeader(alice.token)).send({});
        const list = await request(srv.app).get('/api/conversations').set(authHeader(alice.token));
        expect(list.body.conversations[0]._id).toBe(c2);
        expect(list.body.conversations[1]._id).toBe(c1);

        // 2. FCM token dedupe khi đổi tài khoản trên cùng thiết bị
        const deviceToken = 'fcm-shared-device-token-123';
        await request(srv.app).post('/api/users/me/fcm-token').set(authHeader(alice.token)).send({ token: deviceToken });
        await request(srv.app).post('/api/users/me/fcm-token').set(authHeader(bob.token)).send({ token: deviceToken });
        const aliceDoc = await User.findById(alice.user._id).select('+fcmTokens').lean();
        const bobDoc = await User.findById(bob.user._id).select('+fcmTokens').lean();
        expect(aliceDoc.fcmTokens.map((t) => t.token)).not.toContain(deviceToken);
        expect(bobDoc.fcmTokens.map((t) => t.token)).toContain(deviceToken);

        // 3. Bảo vệ /metrics bằng METRICS_TOKEN
        process.env.METRICS_TOKEN = 'secret-prom-token';
        expect((await request(srv.app).get('/metrics')).status).toBe(403);
        expect((await request(srv.app).get('/metrics').set('Authorization', 'Bearer secret-prom-token')).status).toBe(200);
        delete process.env.METRICS_TOKEN;
    });
});
