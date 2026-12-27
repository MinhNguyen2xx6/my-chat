import mongoose from 'mongoose';
import CallLog from '../models/CallLog.js';
import { getIceServersForUser } from '../libs/iceServers.js';
import { getPendingCallForUser } from '../socket/callHandlers.js';
import { formatUserBrief } from '../libs/chatHelpers.js';

// GET /api/calls/ice-servers
export const getIceServers = async (req, res) => {
    try {
        const iceServers = await getIceServersForUser(req.user._id);
        return res.status(200).json({ iceServers });
    } catch (error) {
        console.error('Loi khi goi getIceServers', error);
        return res.status(500).json({ message: 'Lỗi hệ thống' });
    }
};

// GET /api/calls/pending
export const getPendingCall = async (req, res) => {
    try {
        const call = await getPendingCallForUser(req.user._id);
        return res.status(200).json({ call });
    } catch (error) {
        console.error('Loi khi goi getPendingCall', error);
        return res.status(500).json({ message: 'Lỗi hệ thống' });
    }
};

// GET /api/calls/history?before=<id>&limit=20
export const getCallHistory = async (req, res) => {
    try {
        const me = req.user._id;
        const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 20, 1), 50);
        const filter = {
            $or: [{ caller: me }, { callee: me }],
        };
        if (req.query.before && mongoose.isValidObjectId(req.query.before)) {
            filter._id = { $lt: new mongoose.Types.ObjectId(req.query.before) };
        }

        const docs = await CallLog.find(filter)
            .sort({ _id: -1 })
            .limit(limit + 1)
            .populate('caller', 'displayName username avatarUrl avatarKey')
            .populate('callee', 'displayName username avatarUrl avatarKey')
            .lean();

        const slice = docs.slice(0, limit);
        const calls = slice.map((c) => {
            const isOutgoing = String(c.caller?._id || c.caller) === String(me);
            const peerDoc = isOutgoing ? c.callee : c.caller;
            const peerId = peerDoc?._id || peerDoc;
            return {
                _id: String(c._id),
                conversationId: String(c.conversation),
                direction: isOutgoing ? 'outgoing' : 'incoming',
                mediaType: c.mediaType,
                status: c.status,
                durationSec: c.durationSec || 0,
                startedAt: c.startedAt,
                answeredAt: c.answeredAt || null,
                endedAt: c.endedAt || null,
                peer: formatUserBrief(peerDoc && peerDoc._id ? peerDoc : null, peerId),
            };
        });

        return res.status(200).json({
            calls,
            hasMore: docs.length > limit,
        });
    } catch (error) {
        console.error('Loi khi goi getCallHistory', error);
        return res.status(500).json({ message: 'Lỗi hệ thống' });
    }
};
