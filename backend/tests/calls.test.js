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
} from './setup.js';
import CallLog from '../src/models/CallLog.js';
import Message from '../src/models/Message.js';
import { setPushSenderForTest } from '../src/libs/push.js';
import { setCallTimeoutsForTest } from '../src/socket/callHandlers.js';

describe('Phase 3: Gọi Thoại & Video 1-1 WebRTC + TURN + FCM', () => {
    let srv;
    let alice, bob, charlie;
    let directConvId, groupConvId;
    let pushedEvents = [];

    beforeAll(async () => {
        await setupTestEnv();
        process.env.TURN_PROVIDER = 'coturn';
        process.env.TURN_URLS = 'turn:turn.example.com:3478,turns:turn.example.com:5349';
        process.env.TURN_SECRET = 'super-secret-coturn-key';
        srv = await startTestServer();
    });

    afterAll(async () => {
        setPushSenderForTest(null);
        if (srv) await srv.close();
        await teardownTestEnv();
    });

    beforeEach(async () => {
        await clearDatabase();
        pushedEvents = [];
        setPushSenderForTest(async (evt) => {
            pushedEvents.push(evt);
        });
        setCallTimeoutsForTest({ ringMs: 45_000, disconnectGraceMs: 10_000 });

        alice = await createUserAndToken('alice');
        bob = await createUserAndToken('bob');
        charlie = await createUserAndToken('charlie');
        await makeFriends(alice.user, bob.user);
        await makeFriends(alice.user, charlie.user);

        const dRes = await request(srv.app)
            .post('/api/conversations')
            .set('Authorization', alice.authHeader)
            .send({ userId: String(bob.user._id) });
        directConvId = dRes.body.conversation._id;

        const gRes = await request(srv.app)
            .post('/api/conversations/group')
            .set('Authorization', alice.authHeader)
            .send({ name: 'Group No Call', memberIds: [String(bob.user._id), String(charlie.user._id)] });
        groupConvId = gRes.body.conversation._id;
    });

    it('từ chối call:initiate trên conversation nhóm với GROUP_CALL_NOT_SUPPORTED', async () => {
        const aliceSock = await connectTestSocket(srv.port, alice.token);
        try {
            const ack = await new Promise((resolve) =>
                aliceSock.emit(
                    'call:initiate',
                    { conversationId: groupConvId, mediaType: 'video' },
                    resolve
                )
            );
            expect(ack.ok).toBe(false);
            expect(ack.code).toBe('GROUP_CALL_NOT_SUPPORTED');
        } finally {
            aliceSock.disconnect();
        }
    });

    it('vòng đời gọi 1-1 đầy đủ (đa thiết bị answered_elsewhere, offer/answer/ICE relay, CallLog & Message)', async () => {
        const aliceSock = await connectTestSocket(srv.port, alice.token);
        const bobDev1 = await connectTestSocket(srv.port, bob.token);
        const bobDev2 = await connectTestSocket(srv.port, bob.token);

        try {
            const incoming1P = waitForEvent(bobDev1, 'call:incoming');
            const incoming2P = waitForEvent(bobDev2, 'call:incoming');

            const initAck = await new Promise((resolve) =>
                aliceSock.emit(
                    'call:initiate',
                    { conversationId: directConvId, mediaType: 'video' },
                    resolve
                )
            );
            expect(initAck.ok).toBe(true);
            expect(initAck.callId).toBeTruthy();
            expect(initAck.iceServers.length).toBeGreaterThanOrEqual(2);

            const [inc1, inc2] = await Promise.all([incoming1P, incoming2P]);
            expect(inc1.callId).toBe(initAck.callId);
            expect(inc2.callId).toBe(initAck.callId);

            // Device 1 chấp nhận -> Alice nhận call:accepted, Device 2 nhận call:answered_elsewhere
            const acceptedP = waitForEvent(aliceSock, 'call:accepted');
            const elsewhereP = waitForEvent(bobDev2, 'call:answered_elsewhere');

            const accAck = await new Promise((resolve) =>
                bobDev1.emit('call:accept', { callId: initAck.callId }, resolve)
            );
            expect(accAck.ok).toBe(true);

            const [accEvt, elseEvt] = await Promise.all([acceptedP, elsewhereP]);
            expect(accEvt.callId).toBe(initAck.callId);
            expect(elseEvt.callId).toBe(initAck.callId);

            // Relay SDP offer / answer / ICE candidate
            const offerP = waitForEvent(bobDev1, 'call:offer');
            aliceSock.emit('call:offer', { callId: initAck.callId, sdp: { type: 'offer', sdp: 'v=0...' } });
            const offerEvt = await offerP;
            expect(offerEvt.sdp.type).toBe('offer');

            const answerP = waitForEvent(aliceSock, 'call:answer');
            bobDev1.emit('call:answer', { callId: initAck.callId, sdp: { type: 'answer', sdp: 'v=0...' } });
            const answerEvt = await answerP;
            expect(answerEvt.sdp.type).toBe('answer');

            const iceP = waitForEvent(bobDev1, 'call:ice-candidate');
            aliceSock.emit('call:ice-candidate', {
                callId: initAck.callId,
                candidate: { candidate: 'candidate:1' },
            });
            expect((await iceP).candidate.candidate).toBe('candidate:1');

            // Kết thúc cuộc gọi
            const endedP = waitForEvent(bobDev1, 'call:ended');
            await new Promise((resolve) =>
                aliceSock.emit('call:end', { callId: initAck.callId }, resolve)
            );
            const endEvt = await endedP;
            expect(endEvt.status).toBe('ended');

            // Kiểm tra CallLog, Message(type='call') và API /api/calls/history
            const log = await CallLog.findById(initAck.callId).lean();
            expect(log.status).toBe('ended');

            const callMsg = await Message.findOne({ conversation: directConvId, type: 'call' }).lean();
            expect(callMsg.callInfo.mediaType).toBe('video');
            expect(callMsg.callInfo.status).toBe('ended');

            const histRes = await request(srv.app)
                .get('/api/calls/history')
                .set('Authorization', bob.authHeader);
            expect(histRes.status).toBe(200);
            expect(histRes.body.calls).toHaveLength(1);
            expect(histRes.body.calls[0].direction).toBe('incoming');
        } finally {
            aliceSock.disconnect();
            bobDev1.disconnect();
            bobDev2.disconnect();
        }
    });

    it('đánh thức callee offline qua FCM high-priority + GET /api/calls/pending + tự phát lại call:incoming khi mở lại socket', async () => {
        // Bob đăng ký FCM token rồi offline (không mở socket)
        const fcmRes = await request(srv.app)
            .post('/api/users/me/fcm-token')
            .set('Authorization', bob.authHeader)
            .send({ token: 'fcm-device-token-bob-1', platform: 'android' });
        expect(fcmRes.status).toBe(200);

        const aliceSock = await connectTestSocket(srv.port, alice.token);
        try {
            const initAck = await new Promise((resolve) =>
                aliceSock.emit(
                    'call:initiate',
                    { conversationId: directConvId, mediaType: 'audio' },
                    resolve
                )
            );
            // Không trả offline ngay mà vẫn giữ ringing & đẩy FCM!
            expect(initAck.ok).toBe(true);
            expect(pushedEvents.length).toBeGreaterThanOrEqual(1);
            expect(pushedEvents[0].data.event).toBe('call_incoming');
            expect(pushedEvents[0].data.callId).toBe(initAck.callId);

            // Bob gọi GET /api/calls/pending lấy đúng cuộc gọi đang đổ chuông
            const pendRes = await request(srv.app)
                .get('/api/calls/pending')
                .set('Authorization', bob.authHeader);
            expect(pendRes.status).toBe(200);
            expect(pendRes.body.call.callId).toBe(initAck.callId);

            // Bob vừa bật app kết nối lại socket -> gắn listener trước khi connect để bắt call:incoming ngay lập tức
            const { io: ioClient } = await import('socket.io-client');
            const bobSock = ioClient(`http://127.0.0.1:${srv.port}`, {
                auth: { token: bob.token },
                transports: ['websocket'],
                reconnection: false,
                autoConnect: false,
            });
            try {
                const reIncomingP = waitForEvent(bobSock, 'call:incoming');
                bobSock.connect();
                const reIncoming = await reIncomingP;
                expect(reIncoming.callId).toBe(initAck.callId);
                await new Promise((resolve) =>
                    bobSock.emit('call:reject', { callId: initAck.callId }, resolve)
                );
            } finally {
                bobSock.disconnect();
            }
        } finally {
            aliceSock.disconnect();
        }
    });

    it('xử lý timeout (missed), disconnect grace period giải phóng busy & GET /api/calls/ice-servers', async () => {
        setCallTimeoutsForTest({ ringMs: 120, disconnectGraceMs: 120 });

        const iceRes = await request(srv.app)
            .get('/api/calls/ice-servers')
            .set('Authorization', alice.authHeader);
        expect(iceRes.status).toBe(200);
        const turnEntry = iceRes.body.iceServers.find((s) => s.username && s.credential);
        expect(turnEntry).toBeTruthy();
        expect(turnEntry.username).toContain(String(alice.user._id));

        const aliceSock = await connectTestSocket(srv.port, alice.token);
        const bobSock = await connectTestSocket(srv.port, bob.token);
        try {
            // Test ringing timeout -> missed
            const endedP = waitForEvent(aliceSock, 'call:ended');
            const init1 = await new Promise((resolve) =>
                aliceSock.emit(
                    'call:initiate',
                    { conversationId: directConvId, mediaType: 'audio' },
                    resolve
                )
            );
            expect(init1.ok).toBe(true);
            const end1 = await endedP;
            expect(end1.status).toBe('missed');

            // Test disconnect giữa cuộc gọi đang ongoing -> tự kết thúc sau grace period và không treo busy
            setCallTimeoutsForTest({ ringMs: 5000, disconnectGraceMs: 120 });
            const init2 = await new Promise((resolve) =>
                aliceSock.emit(
                    'call:initiate',
                    { conversationId: directConvId, mediaType: 'audio' },
                    resolve
                )
            );
            await new Promise((resolve) =>
                bobSock.emit('call:accept', { callId: init2.callId }, resolve)
            );

            const bobEndedP = waitForEvent(bobSock, 'call:ended');
            aliceSock.disconnect();
            const end2 = await bobEndedP;
            expect(end2.status).toBe('ended');
            expect(end2.reason).toBe('disconnected');
        } finally {
            aliceSock.disconnect();
            bobSock.disconnect();
        }
    });
});
