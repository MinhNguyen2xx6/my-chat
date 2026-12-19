import { Server } from 'socket.io';
import jwt from 'jsonwebtoken';
import User from '../models/User.js';
import Friendship from '../models/Friendship.js';
import { setIO, emitToUser, markOnline, markOffline, isOnline } from './io.js';
import { registerChatHandlers } from './chatHandlers.js';
import { registerCallHandlers, emitPendingCallOnConnect } from './callHandlers.js';

const OFFLINE_GRACE_MS = 3000; // tránh nhấp nháy khi app chuyển nền / mất mạng chớp nhoáng

const getFriendIds = async (userId) => {
    const docs = await Friendship.find({
        status: 'accepted',
        $or: [{ requester: userId }, { recipient: userId }],
    })
        .select('requester recipient')
        .lean();
    return docs.map((d) =>
        String(d.requester) === String(userId) ? d.recipient : d.requester
    );
};

const broadcastPresence = async (userId, online, lastSeenAt) => {
    try {
        const friendIds = await getFriendIds(userId);
        friendIds.forEach((fid) =>
            emitToUser(fid, 'presence:update', { userId, online, lastSeenAt })
        );
    } catch (error) {
        console.error('Loi khi broadcast presence', error);
    }
};

export const initSocket = (httpServer) => {
    const io = new Server(httpServer, { cors: { origin: '*' } });
    setIO(io);

    // Xác thực bằng access token ngay lúc kết nối
    io.use((socket, next) => {
        const token = socket.handshake.auth?.token;
        if (!token) return next(new Error('unauthorized'));
        jwt.verify(token, process.env.ACCESS_TOKEN_SECRET, (err, decoded) => {
            if (err) return next(new Error('unauthorized'));
            socket.userId = String(decoded.userId);
            next();
        });
    });

    io.on('connection', (socket) => {
        const userId = socket.userId;
        socket.join(`user:${userId}`);

        if (markOnline(userId, socket.id)) {
            broadcastPresence(userId, true, null);
        }

        // Phát lại cuộc gọi đang đổ chuông (trường hợp app vừa được FCM đánh thức)
        emitPendingCallOnConnect(socket, userId);

        registerChatHandlers(socket, userId);
        registerCallHandlers(socket, userId);

        socket.on('disconnect', () => {
            if (!markOffline(userId, socket.id)) return;

            setTimeout(async () => {
                if (isOnline(userId)) return; // đã kết nối lại
                const lastSeenAt = new Date();
                try {
                    await User.updateOne({ _id: userId }, { lastSeenAt });
                } catch (error) {
                    console.error('Loi khi luu lastSeenAt', error);
                }
                broadcastPresence(userId, false, lastSeenAt);
            }, OFFLINE_GRACE_MS);
        });
    });

    return io;
};
