import mongoose from 'mongoose';
import Conversation from '../models/Conversation.js';
import Friendship from '../models/Friendship.js';
import User from '../models/User.js';
import CallLog from '../models/CallLog.js';
import {
    emitToUser,
    emitToSocket,
    emitToUserExceptSocket,
    isOnline,
} from './io.js';
import { formatUserBrief, createMessageAndBroadcast, areUsersBlocked } from '../libs/chatHelpers.js';
import { consumeSocketToken } from './rateLimiter.js';
import { getIceServersForUser } from '../libs/iceServers.js';
import { getUserFcmTokens, sendCallIncomingPush, sendCallEndedPush } from '../libs/push.js';

let RING_TIMEOUT_MS = parseInt(process.env.CALL_RING_TIMEOUT_MS, 10) || 45_000;
let DISCONNECT_GRACE_MS = parseInt(process.env.CALL_DISCONNECT_GRACE_MS, 10) || 10_000;

export const setCallTimeoutsForTest = ({ ringMs, disconnectGraceMs } = {}) => {
    if (ringMs !== undefined) RING_TIMEOUT_MS = ringMs;
    if (disconnectGraceMs !== undefined) DISCONNECT_GRACE_MS = disconnectGraceMs;
};

// Trạng thái cuộc gọi đang hoạt động (replicas = 1)
const activeCalls = new Map(); // callId -> CallSession
const userActiveCall = new Map(); // userId -> callId

export const getActiveCallCount = () => activeCalls.size;

export const resetCallManager = () => {
    for (const s of activeCalls.values()) {
        if (s.ringTimer) clearTimeout(s.ringTimer);
        if (s.disconnectTimers) {
            for (const t of s.disconnectTimers.values()) clearTimeout(t);
        }
    }
    activeCalls.clear();
    userActiveCall.clear();
};

const areFriends = async (a, b) =>
    !!(await Friendship.exists({
        status: 'accepted',
        $or: [
            { requester: a, recipient: b },
            { requester: b, recipient: a },
        ],
    }));

const safeAck = (ack, payload) => {
    if (typeof ack === 'function') ack(payload);
};

const clearSessionTimers = (session) => {
    if (session.ringTimer) {
        clearTimeout(session.ringTimer);
        session.ringTimer = null;
    }
    if (session.disconnectTimers) {
        for (const t of session.disconnectTimers.values()) clearTimeout(t);
        session.disconnectTimers.clear();
    }
};

const finalizeCall = async (session, finalStatus, reason = finalStatus) => {
    if (!activeCalls.has(session.callId)) return; // đã kết thúc trước đó
    clearSessionTimers(session);
    activeCalls.delete(session.callId);

    if (userActiveCall.get(session.callerId) === session.callId) {
        userActiveCall.delete(session.callerId);
    }
    if (userActiveCall.get(session.calleeId) === session.callId) {
        userActiveCall.delete(session.calleeId);
    }

    const endedAt = new Date();
    const durationSec =
        finalStatus === 'ended' && session.answeredAt
            ? Math.max(0, Math.round((endedAt.getTime() - session.answeredAt.getTime()) / 1000))
            : 0;

    try {
        await CallLog.updateOne(
            { _id: session.callId },
            {
                $set: {
                    status: finalStatus,
                    endedAt,
                    durationSec,
                },
            }
        );

        const conv = await Conversation.findById(session.conversationId);
        if (conv) {
            await createMessageAndBroadcast(conv, session.callerId, {
                type: 'call',
                callInfo: {
                    callId: new mongoose.Types.ObjectId(session.callId),
                    mediaType: session.mediaType,
                    status: finalStatus,
                    durationSec,
                },
            });
        }
    } catch (error) {
        console.error('[call] Lỗi lưu lịch sử cuộc gọi:', error);
    }

    const endPayload = {
        callId: session.callId,
        conversationId: session.conversationId,
        status: finalStatus,
        reason,
        durationSec,
    };

    emitToUser(session.callerId, 'call:ended', endPayload);
    emitToUser(session.calleeId, 'call:ended', endPayload);

    if (['cancelled', 'missed', 'ended'].includes(finalStatus)) {
        sendCallEndedPush(session.calleeId, { callId: session.callId, reason }).catch(() => {});
    }
};

export const getPendingCallForUser = async (userId) => {
    const uid = String(userId);
    const callId = userActiveCall.get(uid);
    if (!callId) return null;
    const session = activeCalls.get(callId);
    if (!session || session.status !== 'ringing' || session.calleeId !== uid) return null;

    const iceServers = await getIceServersForUser(uid);
    return {
        callId: session.callId,
        conversationId: session.conversationId,
        mediaType: session.mediaType,
        caller: session.callerBrief,
        startedAt: session.startedAt,
        iceServers,
    };
};

// Khi app callee vừa được FCM đánh thức và kết nối lại socket -> phát lại call:incoming ngay
export const emitPendingCallOnConnect = async (socket, userId) => {
    try {
        const pending = await getPendingCallForUser(userId);
        if (pending) {
            emitToSocket(socket.id, 'call:incoming', pending);
        }
    } catch (err) {
        console.error('[call] Lỗi emitPendingCallOnConnect:', err);
    }
};

export const registerCallHandlers = (socket, userId) => {
    // 1. Khởi tạo cuộc gọi 1-1: { conversationId, mediaType: 'audio' | 'video' }
    socket.on('call:initiate', async (payload, ack) => {
        try {
            if (!consumeSocketToken(socket.id, 'call:initiate', { capacity: 5, refillPerSec: 1 / 12 })) {
                return safeAck(ack, {
                    ok: false,
                    code: 'RATE_LIMITED',
                    message: 'Bạn gọi quá nhanh, vui lòng thử lại sau ít giây',
                });
            }
            const { conversationId, mediaType } = payload || {};
            if (!mongoose.isValidObjectId(conversationId)) {
                return safeAck(ack, { ok: false, code: 'INVALID_CONVERSATION', message: 'conversationId không hợp lệ' });
            }
            if (!['audio', 'video'].includes(mediaType)) {
                return safeAck(ack, { ok: false, code: 'INVALID_MEDIA_TYPE', message: 'mediaType phải là audio hoặc video' });
            }

            const conv = await Conversation.findOne({ _id: conversationId, participants: userId }).lean();
            if (!conv) {
                return safeAck(ack, { ok: false, code: 'NOT_FOUND', message: 'Không tìm thấy cuộc trò chuyện' });
            }
            if (conv.type === 'group') {
                return safeAck(ack, {
                    ok: false,
                    code: 'GROUP_CALL_NOT_SUPPORTED',
                    message: 'Hiện chỉ hỗ trợ gọi thoại và gọi video 1-1',
                });
            }

            const calleeObjId = conv.participants.find((p) => String(p) !== userId);
            if (!calleeObjId) {
                return safeAck(ack, { ok: false, code: 'NOT_FOUND', message: 'Không tìm thấy người nhận' });
            }
            const calleeId = String(calleeObjId);

            if (await areUsersBlocked(userId, calleeId)) {
                return safeAck(ack, { ok: false, code: 'BLOCKED', message: 'Không thể gọi do người dùng đã bị chặn' });
            }
            if (!(await areFriends(userId, calleeId))) {
                return safeAck(ack, { ok: false, code: 'NOT_FRIENDS', message: 'Hai bạn không còn là bạn bè' });
            }

            // Kiểm tra trạng thái bận
            if (userActiveCall.has(userId)) {
                return safeAck(ack, { ok: false, code: 'CALLER_BUSY', message: 'Bạn đang ở trong một cuộc gọi khác' });
            }
            if (userActiveCall.has(calleeId)) {
                const busyLog = await CallLog.create({
                    conversation: conv._id,
                    caller: userId,
                    callee: calleeId,
                    mediaType,
                    status: 'busy',
                    endedAt: new Date(),
                });
                const convDoc = await Conversation.findById(conv._id);
                if (convDoc) {
                    await createMessageAndBroadcast(convDoc, userId, {
                        type: 'call',
                        callInfo: {
                            callId: busyLog._id,
                            mediaType,
                            status: 'busy',
                            durationSec: 0,
                        },
                    });
                }
                return safeAck(ack, { ok: false, code: 'CALLEE_BUSY', reason: 'busy', message: 'Người nhận đang bận' });
            }

            // Kiểm tra online HOẶC có FCM token để đánh thức app background/killed
            const calleeOnline = isOnline(calleeId);
            const fcmTokens = await getUserFcmTokens(calleeId);
            if (!calleeOnline && fcmTokens.length === 0) {
                const missedLog = await CallLog.create({
                    conversation: conv._id,
                    caller: userId,
                    callee: calleeId,
                    mediaType,
                    status: 'missed',
                    endedAt: new Date(),
                });
                const convDoc = await Conversation.findById(conv._id);
                if (convDoc) {
                    await createMessageAndBroadcast(convDoc, userId, {
                        type: 'call',
                        callInfo: {
                            callId: missedLog._id,
                            mediaType,
                            status: 'missed',
                            durationSec: 0,
                        },
                    });
                }
                return safeAck(ack, {
                    ok: false,
                    code: 'CALLEE_OFFLINE',
                    reason: 'offline',
                    message: 'Người nhận hiện không trực tuyến',
                });
            }

            const callerUser = await User.findById(userId)
                .select('displayName username avatarUrl avatarKey')
                .lean();
            const callerBrief = formatUserBrief(callerUser, userId);

            const callLog = await CallLog.create({
                conversation: conv._id,
                caller: userId,
                callee: calleeId,
                mediaType,
                status: 'ringing',
                startedAt: new Date(),
            });

            const callId = String(callLog._id);
            const [callerIceServers, calleeIceServers] = await Promise.all([
                getIceServersForUser(userId),
                getIceServersForUser(calleeId),
            ]);

            const session = {
                callId,
                conversationId: String(conv._id),
                callerId: userId,
                calleeId,
                callerSocketId: socket.id,
                calleeSocketId: null,
                callerBrief,
                mediaType,
                status: 'ringing',
                startedAt: callLog.startedAt,
                answeredAt: null,
                ringTimer: null,
                disconnectTimers: new Map(),
            };

            session.ringTimer = setTimeout(() => {
                finalizeCall(session, 'missed', 'timeout').catch(() => {});
            }, RING_TIMEOUT_MS);

            activeCalls.set(callId, session);
            userActiveCall.set(userId, callId);
            userActiveCall.set(calleeId, callId);

            // Gửi realtime tới mọi thiết bị của callee (nếu đang mở app)
            emitToUser(calleeId, 'call:incoming', {
                callId,
                conversationId: String(conv._id),
                mediaType,
                caller: callerBrief,
                startedAt: callLog.startedAt,
                iceServers: calleeIceServers,
            });

            // Đẩy FCM high-priority để đánh thức app khi background/killed
            if (fcmTokens.length > 0) {
                await sendCallIncomingPush(calleeId, {
                    callId,
                    conversationId: String(conv._id),
                    mediaType,
                    caller: callerBrief,
                }).catch(() => {});
            }

            return safeAck(ack, {
                ok: true,
                callId,
                conversationId: String(conv._id),
                mediaType,
                iceServers: callerIceServers,
            });
        } catch (error) {
            console.error('[call] Loi call:initiate', error);
            return safeAck(ack, { ok: false, code: 'SERVER_ERROR', message: 'Lỗi hệ thống' });
        }
    });

    // 2. Callee chấp nhận cuộc gọi
    socket.on('call:accept', async (payload, ack) => {
        try {
            const { callId } = payload || {};
            const session = activeCalls.get(String(callId));
            if (!session || session.calleeId !== userId || session.status !== 'ringing') {
                return safeAck(ack, { ok: false, code: 'INVALID_CALL', message: 'Cuộc gọi không còn hiệu lực' });
            }

            if (session.ringTimer) {
                clearTimeout(session.ringTimer);
                session.ringTimer = null;
            }
            session.status = 'ongoing';
            session.calleeSocketId = socket.id;
            session.answeredAt = new Date();

            await CallLog.updateOne(
                { _id: session.callId },
                { $set: { status: 'ongoing', answeredAt: session.answeredAt } }
            );

            emitToSocket(session.callerSocketId, 'call:accepted', {
                callId: session.callId,
                acceptedBy: userId,
            });

            // Tắt chuông trên các thiết bị khác của callee
            emitToUserExceptSocket(userId, socket.id, 'call:answered_elsewhere', {
                callId: session.callId,
            });

            return safeAck(ack, { ok: true, callId: session.callId });
        } catch (error) {
            console.error('[call] Loi call:accept', error);
            return safeAck(ack, { ok: false, code: 'SERVER_ERROR' });
        }
    });

    // 3. Callee từ chối cuộc gọi
    socket.on('call:reject', async (payload, ack) => {
        const session = activeCalls.get(String(payload?.callId));
        if (!session || session.calleeId !== userId || session.status !== 'ringing') {
            return safeAck(ack, { ok: false, code: 'INVALID_CALL' });
        }
        await finalizeCall(session, 'rejected', payload?.reason || 'rejected');
        return safeAck(ack, { ok: true });
    });

    // 4. Caller hủy trước khi bắt máy
    socket.on('call:cancel', async (payload, ack) => {
        const session = activeCalls.get(String(payload?.callId));
        if (!session || session.callerId !== userId || session.status !== 'ringing') {
            return safeAck(ack, { ok: false, code: 'INVALID_CALL' });
        }
        await finalizeCall(session, 'cancelled', 'cancelled');
        return safeAck(ack, { ok: true });
    });

    // 5. Kết thúc cuộc gọi đang diễn ra
    socket.on('call:end', async (payload, ack) => {
        const session = activeCalls.get(String(payload?.callId));
        if (!session || (session.callerId !== userId && session.calleeId !== userId)) {
            return safeAck(ack, { ok: false, code: 'INVALID_CALL' });
        }
        const status = session.status === 'ringing'
            ? session.callerId === userId
                ? 'cancelled'
                : 'rejected'
            : 'ended';
        await finalizeCall(session, status, 'ended');
        return safeAck(ack, { ok: true });
    });

    // Helper relay chỉ chuyển tiếp giữa đúng 2 socket thuộc cuộc gọi
    const getPeerSocketId = (callId) => {
        const session = activeCalls.get(String(callId));
        if (!session || session.status !== 'ongoing') return null;
        if (session.callerId === userId && session.callerSocketId === socket.id) {
            return session.calleeSocketId;
        }
        if (session.calleeId === userId && session.calleeSocketId === socket.id) {
            return session.callerSocketId;
        }
        return null;
    };

    socket.on('call:offer', (payload) => {
        const peerSocketId = getPeerSocketId(payload?.callId);
        if (!peerSocketId || !payload?.sdp) return;
        emitToSocket(peerSocketId, 'call:offer', {
            callId: String(payload.callId),
            sdp: payload.sdp,
            fromUserId: userId,
        });
    });

    socket.on('call:answer', (payload) => {
        const peerSocketId = getPeerSocketId(payload?.callId);
        if (!peerSocketId || !payload?.sdp) return;
        emitToSocket(peerSocketId, 'call:answer', {
            callId: String(payload.callId),
            sdp: payload.sdp,
            fromUserId: userId,
        });
    });

    socket.on('call:ice-candidate', (payload) => {
        const peerSocketId = getPeerSocketId(payload?.callId);
        if (!peerSocketId || !payload?.candidate) return;
        emitToSocket(peerSocketId, 'call:ice-candidate', {
            callId: String(payload.callId),
            candidate: payload.candidate,
            fromUserId: userId,
        });
    });

    socket.on('call:media_state', (payload) => {
        const peerSocketId = getPeerSocketId(payload?.callId);
        if (!peerSocketId) return;
        emitToSocket(peerSocketId, 'call:media_state', {
            callId: String(payload.callId),
            userId,
            micEnabled: Boolean(payload.micEnabled),
            camEnabled: Boolean(payload.camEnabled),
        });
    });

    socket.on('call:renegotiate', (payload) => {
        const peerSocketId = getPeerSocketId(payload?.callId);
        if (!peerSocketId) return;
        emitToSocket(peerSocketId, 'call:renegotiate', {
            callId: String(payload.callId),
            userId,
            mediaType: payload.mediaType,
        });
    });

    // Kết nối lại socket trong cửa sổ grace period 10s khi rớt mạng giữa cuộc gọi
    socket.on('call:resume', (payload, ack) => {
        const session = activeCalls.get(String(payload?.callId));
        if (!session || session.status !== 'ongoing') {
            return safeAck(ack, { ok: false, code: 'INVALID_CALL' });
        }
        if (session.callerId !== userId && session.calleeId !== userId) {
            return safeAck(ack, { ok: false, code: 'FORBIDDEN' });
        }
        const timer = session.disconnectTimers.get(userId);
        if (timer) {
            clearTimeout(timer);
            session.disconnectTimers.delete(userId);
        }
        if (session.callerId === userId) {
            session.callerSocketId = socket.id;
            emitToSocket(session.calleeSocketId, 'call:peer_reconnected', {
                callId: session.callId,
                userId,
            });
        } else {
            session.calleeSocketId = socket.id;
            emitToSocket(session.callerSocketId, 'call:peer_reconnected', {
                callId: session.callId,
                userId,
            });
        }
        return safeAck(ack, { ok: true, callId: session.callId });
    });

    // Xử lý rớt mạng đột ngột để không treo trạng thái busy
    socket.on('disconnect', () => {
        const callId = userActiveCall.get(userId);
        if (!callId) return;
        const session = activeCalls.get(callId);
        if (!session) return;

        if (session.status === 'ringing') {
            if (session.callerId === userId && session.callerSocketId === socket.id) {
                finalizeCall(session, 'cancelled', 'caller_disconnected').catch(() => {});
            }
            return;
        }

        if (session.status === 'ongoing') {
            const isCallerSocket = session.callerId === userId && session.callerSocketId === socket.id;
            const isCalleeSocket = session.calleeId === userId && session.calleeSocketId === socket.id;
            if (!isCallerSocket && !isCalleeSocket) return;

            const peerSocketId = isCallerSocket ? session.calleeSocketId : session.callerSocketId;
            emitToSocket(peerSocketId, 'call:peer_disconnected', {
                callId: session.callId,
                userId,
                graceMs: DISCONNECT_GRACE_MS,
            });

            if (session.disconnectTimers.has(userId)) {
                clearTimeout(session.disconnectTimers.get(userId));
            }
            const t = setTimeout(() => {
                finalizeCall(session, 'ended', 'disconnected').catch(() => {});
            }, DISCONNECT_GRACE_MS);
            session.disconnectTimers.set(userId, t);
        }
    });
};
