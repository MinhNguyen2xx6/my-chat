import mongoose from 'mongoose';
import Conversation from '../models/Conversation.js';
import User from '../models/User.js';
import { emitToUser } from './io.js';
import { consumeSocketToken } from './rateLimiter.js';

export const registerChatHandlers = (socket, userId) => {
    // Đang nhập: { conversationId, isTyping } — hỗ trợ cả 1-1 lẫn nhóm (có rate limit chống flood)
    socket.on('typing', async (payload) => {
        try {
            if (!consumeSocketToken(socket.id, 'typing', { capacity: 15, refillPerSec: 2 })) {
                return;
            }
            const { conversationId, isTyping } = payload || {};
            if (!mongoose.isValidObjectId(conversationId)) return;

            const conv = await Conversation.findOne({
                _id: conversationId,
                participants: userId,
            })
                .select('participants')
                .lean();
            if (!conv) return;

            const user = await User.findById(userId).select('displayName').lean();
            const displayName = user?.displayName || '';

            for (const p of conv.participants) {
                if (String(p) !== userId) {
                    emitToUser(p, 'typing', {
                        conversationId: String(conversationId),
                        userId,
                        displayName,
                        isTyping: !!isTyping,
                    });
                }
            }
        } catch (error) {
            console.error('Loi su kien typing', error);
        }
    });
};
