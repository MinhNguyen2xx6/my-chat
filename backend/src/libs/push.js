import admin from 'firebase-admin';
import User from '../models/User.js';

let messagingInstance = null;
let initialized = false;
let customSender = null; // Cho phép mock trong integration test

export const setPushSenderForTest = (fn) => {
    customSender = fn;
};

const getMessaging = () => {
    if (initialized) return messagingInstance;
    initialized = true;
    const raw = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
    if (!raw) return null;
    try {
        const serviceAccount = JSON.parse(raw);
        const app = admin.apps.length
            ? admin.app()
            : admin.initializeApp({
                  credential: admin.credential.cert(serviceAccount),
              });
        messagingInstance = app.messaging();
    } catch (err) {
        console.error('[push] Không thể khởi tạo Firebase Admin:', err.message);
        messagingInstance = null;
    }
    return messagingInstance;
};

const toStringMap = (data) => {
    const out = {};
    for (const [k, v] of Object.entries(data || {})) {
        if (v !== undefined && v !== null) out[k] = String(v);
    }
    return out;
};

export const getUserFcmTokens = async (userId) => {
    const user = await User.findById(userId).select('+fcmTokens').lean();
    return (user?.fcmTokens || []).map((t) => t.token).filter(Boolean);
};

export const sendPushToUser = async (userId, data, { ttlMs = 45000 } = {}) => {
    const tokens = await getUserFcmTokens(userId);
    if (tokens.length === 0) return { sent: 0, tokensCount: 0 };

    const strData = toStringMap(data);

    if (customSender) {
        await customSender({ userId: String(userId), tokens, data: strData, ttlMs });
        return { sent: tokens.length, tokensCount: tokens.length };
    }

    const messaging = getMessaging();
    if (!messaging) {
        return { sent: 0, tokensCount: tokens.length, skipped: true };
    }

    try {
        const resp = await messaging.sendEachForMulticast({
            tokens,
            data: strData,
            android: {
                priority: 'high',
                ttl: ttlMs,
            },
            apns: {
                headers: {
                    'apns-priority': '10',
                    'apns-expiration': String(Math.floor((Date.now() + ttlMs) / 1000)),
                },
                payload: {
                    aps: { 'content-available': 1 },
                },
            },
        });

        const invalidTokens = [];
        resp.responses.forEach((r, idx) => {
            if (
                !r.success &&
                (r.error?.code === 'messaging/registration-token-not-registered' ||
                    r.error?.code === 'messaging/invalid-registration-token')
            ) {
                invalidTokens.push(tokens[idx]);
            }
        });

        if (invalidTokens.length > 0) {
            await User.updateOne(
                { _id: userId },
                { $pull: { fcmTokens: { token: { $in: invalidTokens } } } }
            ).catch(() => {});
        }

        return { sent: resp.successCount, tokensCount: tokens.length };
    } catch (err) {
        console.error('[push] Lỗi gửi FCM:', err.message);
        return { sent: 0, tokensCount: tokens.length, error: err.message };
    }
};

export const sendCallIncomingPush = (calleeId, { callId, conversationId, mediaType, caller }) =>
    sendPushToUser(
        calleeId,
        {
            event: 'call_incoming',
            callId,
            conversationId,
            mediaType,
            callerId: caller._id,
            callerName: caller.displayName,
            callerAvatar: caller.avatarUrl || '',
        },
        { ttlMs: 45000 }
    );

export const sendCallEndedPush = (targetUserId, { callId, reason }) =>
    sendPushToUser(
        targetUserId,
        {
            event: 'call_ended',
            callId,
            reason,
        },
        { ttlMs: 30000 }
    );

export const sendNewMessagePush = (recipientId, { conversationId, messageId, senderName, type, preview }) =>
    sendPushToUser(
        recipientId,
        {
            event: 'message_new',
            conversationId,
            messageId,
            senderName: senderName || 'Tin nhắn mới',
            type: type || 'text',
            preview: String(preview || '').slice(0, 120),
        },
        { ttlMs: 3600 * 1000 }
    );
