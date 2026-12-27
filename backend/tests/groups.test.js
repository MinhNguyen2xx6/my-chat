import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import request from 'supertest';
import mongoose from 'mongoose';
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
import Conversation from '../src/models/Conversation.js';
import Message from '../src/models/Message.js';
import User from '../src/models/User.js';
import { getStorage } from '../src/libs/storage/index.js';
import { createMessageAndBroadcast } from '../src/libs/chatHelpers.js';

describe('Phase 2: Chat Nhóm, Trần 100 nguyên tử, Unread/Seen & Soft-Delete 1 phía', () => {
    let srv;
    let alice, bob, charlie, dave;

    beforeAll(async () => {
        await setupTestEnv();
        srv = await startTestServer();
    });

    afterAll(async () => {
        if (srv) await srv.close();
        await teardownTestEnv();
    });

    beforeEach(async () => {
        await clearDatabase();
        alice = await createUserAndToken('alice');
        bob = await createUserAndToken('bob');
        charlie = await createUserAndToken('charlie');
        dave = await createUserAndToken('dave');

        await makeFriends(alice.user, bob.user);
        await makeFriends(alice.user, charlie.user);
        await makeFriends(alice.user, dave.user);
    });

    it('tạo nhóm >= 3 người thành công, chặn < 3 người, giữ partial unique pairKey cho 1-1', async () => {
        const failRes = await request(srv.app)
            .post('/api/conversations/group')
            .set('Authorization', alice.authHeader)
            .send({ name: 'Nhóm thiếu người', memberIds: [String(bob.user._id)] });
        expect(failRes.status).toBe(400);

        const g1 = await request(srv.app)
            .post('/api/conversations/group')
            .set('Authorization', alice.authHeader)
            .send({ name: 'Nhóm Đồ Án 1', memberIds: [String(bob.user._id), String(charlie.user._id)] });
        expect(g1.status).toBe(201);
        expect(g1.body.conversation.type).toBe('group');
        expect(g1.body.conversation.memberCount).toBe(3);

        // Tạo thêm nhóm thứ 2 không dính lỗi duplicate pairKey
        const g2 = await request(srv.app)
            .post('/api/conversations/group')
            .set('Authorization', alice.authHeader)
            .send({ name: 'Nhóm Đồ Án 2', memberIds: [String(bob.user._id), String(charlie.user._id)] });
        expect(g2.status).toBe(201);

        // Chat 1-1 vẫn đảm bảo duy nhất theo pairKey
        const d1 = await request(srv.app)
            .post('/api/conversations')
            .set('Authorization', alice.authHeader)
            .send({ userId: String(bob.user._id) });
        const d2 = await request(srv.app)
            .post('/api/conversations')
            .set('Authorization', bob.authHeader)
            .send({ userId: String(alice.user._id) });
        expect(d1.body.conversation._id).toBe(d2.body.conversation._id);
    });

    it('enforce trần 100 thành viên nguyên tử (98 người thêm 5 người bị chặn bởi participants.95)', async () => {
        const gRes = await request(srv.app)
            .post('/api/conversations/group')
            .set('Authorization', alice.authHeader)
            .send({ name: 'Nhóm lớn', memberIds: [String(bob.user._id), String(charlie.user._id)] });
        const groupId = gRes.body.conversation._id;

        // Điền sẵn thành 98 thành viên trong DB
        const dummyUsers = [];
        for (let i = 0; i < 95; i++) {
            dummyUsers.push({
                username: `dummy_${i}_${Date.now()}`,
                email: `dummy_${i}_${Date.now()}@example.com`,
                displayName: `Dummy ${i}`,
                hashedPassword: 'x',
            });
        }
        const insertedDummies = await User.insertMany(dummyUsers);
        await Conversation.updateOne(
            { _id: groupId },
            {
                $push: {
                    participants: { $each: insertedDummies.map((u) => u._id) },
                },
            }
        );

        // Tạo 5 user mới muốn thêm vào nhóm đang 98 người -> 98 + 5 = 103 > 100 -> phải bị từ chối!
        const extra5 = [];
        for (let i = 0; i < 5; i++) {
            const u = await createUserAndToken(`extra${i}`);
            extra5.push(String(u.user._id));
        }

        const addFail = await request(srv.app)
            .post(`/api/conversations/${groupId}/members`)
            .set('Authorization', alice.authHeader)
            .send({ memberIds: extra5 });
        expect(addFail.status).toBe(400);

        // Thêm đúng 2 người (98 + 2 = 100) -> thành công!
        const addOk = await request(srv.app)
            .post(`/api/conversations/${groupId}/members`)
            .set('Authorization', alice.authHeader)
            .send({ memberIds: extra5.slice(0, 2) });
        expect(addOk.status).toBe(200);
        expect(addOk.body.conversation.memberCount).toBe(100);
    });

    it('kick thành viên báo socket cho cả người bị kick, thu hồi quyền ngay; joinedAt chặn lịch sử cũ; Owner rời nhóm chuyển quyền & thêm vào admins', async () => {
        const gRes = await request(srv.app)
            .post('/api/conversations/group')
            .set('Authorization', alice.authHeader)
            .send({ name: 'Team Dev', memberIds: [String(bob.user._id), String(charlie.user._id)] });
        const groupId = gRes.body.conversation._id;

        // Alice gửi 1 tin nhắn trước khi Dave vào nhóm
        await request(srv.app)
            .post(`/api/conversations/${groupId}/messages`)
            .set('Authorization', alice.authHeader)
            .send({ text: 'Tin bí mật trước khi Dave vào' });

        await new Promise((r) => setTimeout(r, 20));

        // Thêm Dave vào nhóm -> Dave không thấy tin nhắn trước joinedAt
        const addDave = await request(srv.app)
            .post(`/api/conversations/${groupId}/members`)
            .set('Authorization', alice.authHeader)
            .send({ memberIds: [String(dave.user._id)] });
        expect(addDave.status).toBe(200);

        const daveMsgs = await request(srv.app)
            .get(`/api/conversations/${groupId}/messages`)
            .set('Authorization', dave.authHeader);
        expect(daveMsgs.status).toBe(200);
        expect(daveMsgs.body.messages.some((m) => m.text === 'Tin bí mật trước khi Dave vào')).toBe(false);

        // Kết nối socket của Bob (còn lại) và Dave (sắp bị kick)
        const bobSock = await connectTestSocket(srv.port, bob.token);
        const daveSock = await connectTestSocket(srv.port, dave.token);
        try {
            const bobEventP = waitForEvent(bobSock, 'conversation:member_removed');
            const daveEventP = waitForEvent(daveSock, 'conversation:member_removed');

            const kickRes = await request(srv.app)
                .delete(`/api/conversations/${groupId}/members/${dave.user._id}`)
                .set('Authorization', alice.authHeader);
            expect(kickRes.status).toBe(200);

            const [bobEvt, daveEvt] = await Promise.all([bobEventP, daveEventP]);
            expect(bobEvt.removedUserId).toBe(String(dave.user._id));
            expect(daveEvt.removedUserId).toBe(String(dave.user._id));

            // Dave gọi /messages lập tức bị 404
            const afterKick = await request(srv.app)
                .get(`/api/conversations/${groupId}/messages`)
                .set('Authorization', dave.authHeader);
            expect(afterKick.status).toBe(404);

            // Kiểm tra typing nhóm phát tới tất cả thành viên còn lại kèm displayName
            const charlieSock = await connectTestSocket(srv.port, charlie.token);
            try {
                const typingBobP = waitForEvent(bobSock, 'typing');
                const typingCharlieP = waitForEvent(charlieSock, 'typing');
                const aliceSock = await connectTestSocket(srv.port, alice.token);
                aliceSock.emit('typing', { conversationId: groupId, isTyping: true });
                const [tBob, tCharlie] = await Promise.all([typingBobP, typingCharlieP]);
                expect(tBob.displayName).toBe(alice.user.displayName);
                expect(tCharlie.isTyping).toBe(true);
                aliceSock.disconnect();
            } finally {
                charlieSock.disconnect();
            }
        } finally {
            bobSock.disconnect();
            daveSock.disconnect();
        }

        // Alice (Owner) rời nhóm -> người kế nhiệm trở thành createdBy VÀ nằm trong group.admins
        const leaveRes = await request(srv.app)
            .post(`/api/conversations/${groupId}/leave`)
            .set('Authorization', alice.authHeader);
        expect(leaveRes.status).toBe(200);
        const newOwnerId = leaveRes.body.newOwnerId;
        expect([String(bob.user._id), String(charlie.user._id)]).toContain(newOwnerId);

        const updatedGroup = await Conversation.findById(groupId).lean();
        expect(String(updatedGroup.group.createdBy)).toBe(newOwnerId);
        expect(updatedGroup.group.admins.map(String)).toContain(newOwnerId);
    });

    it('unreadCount tách khỏi điều kiện lastMessage, xóa hiddenAt cả cho sender, xóa 1 phía ẩn preview & purge khi cả 2 xóa', async () => {
        const openRes = await request(srv.app)
            .post('/api/conversations')
            .set('Authorization', alice.authHeader)
            .send({ userId: String(bob.user._id) });
        const convId = openRes.body.conversation._id;

        const outOfOrderDate = new Date(Date.now() + 10);
        await new Promise((r) => setTimeout(r, 30));

        // Alice gửi ảnh -> Bob có unreadCount = 1
        const imgRes = await request(srv.app)
            .post(`/api/conversations/${convId}/messages/image`)
            .set('Authorization', alice.authHeader)
            .attach('image', FIXTURES.png, { filename: 'photo.png', contentType: 'image/png' });
        const imgKey = imgRes.body.message.attachment.key;

        // Thử tin đến trễ (createdAt cũ hơn ảnh nhưng sau joinedAt) -> không ghi đè lastMessage NHƯNG vẫn $inc unreadCount!
        const convDoc = await Conversation.findById(convId);
        await createMessageAndBroadcast(convDoc, alice.user._id, {
            type: 'text',
            text: 'Tin đến trễ',
            createdAt: outOfOrderDate,
        });

        const bobList1 = await request(srv.app)
            .get('/api/conversations')
            .set('Authorization', bob.authHeader);
        expect(bobList1.body.conversations[0].unreadCount).toBe(2);
        expect(bobList1.body.conversations[0].lastMessage.type).toBe('image'); // không bị tin cũ ghi đè!

        // Bob bấm đọc -> unreadCount về 0
        await request(srv.app)
            .post(`/api/conversations/${convId}/read`)
            .set('Authorization', bob.authHeader)
            .send({});
        const bobListRead = await request(srv.app)
            .get('/api/conversations')
            .set('Authorization', bob.authHeader);
        expect(bobListRead.body.conversations[0].unreadCount).toBe(0);

        // Alice xóa cuộc trò chuyện phía mình (soft delete) -> ẩn khỏi list của Alice, nhưng Bob vẫn thấy ảnh!
        await new Promise((r) => setTimeout(r, 20));
        await request(srv.app)
            .delete(`/api/conversations/${convId}`)
            .set('Authorization', alice.authHeader);

        const aliceListHidden = await request(srv.app)
            .get('/api/conversations')
            .set('Authorization', alice.authHeader);
        expect(aliceListHidden.body.conversations).toHaveLength(0);

        // Chi tiết hội thoại phía Alice phải ẩn lastMessage (createdAt <= clearedAt)
        const aliceDetail = await request(srv.app)
            .get(`/api/conversations/${convId}`)
            .set('Authorization', alice.authHeader);
        expect(aliceDetail.body.conversation.lastMessage).toBeNull();
        expect(aliceDetail.body.conversation.unreadCount).toBe(0);

        // Bob vẫn thấy đủ tin nhắn & file vật lý vẫn còn
        const bobMsgs = await request(srv.app)
            .get(`/api/conversations/${convId}/messages`)
            .set('Authorization', bob.authHeader);
        expect(bobMsgs.body.messages).toHaveLength(2);
        expect(await getStorage().exists(imgKey)).toBe(true);

        // Bob cũng xóa lịch sử -> cả 2 bên đều có clearedAt -> trigger purge xóa cứng tin nhắn & file vật lý!
        const bobClear = await request(srv.app)
            .delete(`/api/conversations/${convId}/messages`)
            .set('Authorization', bob.authHeader);
        expect(bobClear.status).toBe(200);
        expect(bobClear.body.purgedCount).toBe(2);
        expect(await Message.countDocuments({ conversation: convId })).toBe(0);
        expect(await getStorage().exists(imgKey)).toBe(false);

        // Alice (đang bị hiddenAt) nhắn tin mới -> hiddenAt của Alice phải được gỡ bỏ để hiện lại trong danh sách!
        await request(srv.app)
            .post(`/api/conversations/${convId}/messages`)
            .set('Authorization', alice.authHeader)
            .send({ text: 'Nhắn lại sau khi ẩn' });

        const aliceListBack = await request(srv.app)
            .get('/api/conversations')
            .set('Authorization', alice.authHeader);
        expect(aliceListBack.body.conversations).toHaveLength(1);
        expect(aliceListBack.body.conversations[0].lastMessage.text).toBe('Nhắn lại sau khi ẩn');
    });
});
