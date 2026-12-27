import mongoose from 'mongoose';
import User from '../models/User.js';
import Friendship from '../models/Friendship.js';
import { areUsersBlocked, formatUserBrief } from '../libs/chatHelpers.js';

const USER_FIELDS = 'displayName username avatarUrl avatarKey';

// POST /api/friends/requests  { userId }
export const sendRequest = async (req, res) => {
    try {
        const me = req.user._id;
        const { userId } = req.body || {};

        if (!userId || !mongoose.isValidObjectId(userId)) {
            return res.status(400).json({ message: 'userId không hợp lệ' });
        }
        if (String(me) === String(userId)) {
            return res.status(400).json({ message: 'Không thể kết bạn với chính mình' });
        }

        const target = await User.findById(userId).select('_id');
        if (!target) {
            return res.status(404).json({ message: 'Không tìm thấy người dùng' });
        }

        if (await areUsersBlocked(me, userId)) {
            return res.status(403).json({ message: 'Không thể gửi lời mời kết bạn do đang bị chặn' });
        }

        const pairKey = [String(me), String(userId)].sort().join('_');
        const existing = await Friendship.findOne({
            $or: [
                { pairKey },
                { requester: me, recipient: userId },
                { requester: userId, recipient: me },
            ],
        });

        if (existing) {
            if (existing.status === 'accepted') {
                return res.status(409).json({ message: 'Hai bạn đã là bạn bè' });
            }
            if (String(existing.requester) === String(me)) {
                return res.status(409).json({ message: 'Bạn đã gửi lời mời cho người này' });
            }
            existing.status = 'accepted';
            if (!existing.pairKey) existing.pairKey = pairKey;
            await existing.save();
            return res.status(200).json({ message: 'Hai bạn đã trở thành bạn bè', status: 'friend' });
        }

        const doc = await Friendship.create({ requester: me, recipient: userId, pairKey });
        return res.status(201).json({
            message: 'Đã gửi lời mời kết bạn',
            status: 'sent',
            friendshipId: String(doc._id),
        });
    } catch (error) {
        if (error.code === 11000) {
            return res.status(409).json({ message: 'Lời mời đã tồn tại' });
        }
        console.error('Loi khi goi sendRequest', error);
        return res.status(500).json({ message: 'Lỗi hệ thống' });
    }
};

// GET /api/friends/requests -> lời mời mình đã nhận
export const getRequests = async (req, res) => {
    try {
        const docs = await Friendship.find({ recipient: req.user._id, status: 'pending' })
            .sort({ createdAt: -1 })
            .populate('requester', USER_FIELDS);

        const requests = docs
            .filter((d) => d.requester)
            .map((d) => ({
                _id: d._id,
                user: formatUserBrief(d.requester),
                createdAt: d.createdAt,
            }));

        return res.status(200).json({ requests });
    } catch (error) {
        console.error('Loi khi goi getRequests', error);
        return res.status(500).json({ message: 'Lỗi hệ thống' });
    }
};

// GET /api/friends/requests/sent -> lời mời mình đã gửi (đang chờ)
export const getSentRequests = async (req, res) => {
    try {
        const docs = await Friendship.find({ requester: req.user._id, status: 'pending' })
            .sort({ createdAt: -1 })
            .populate('recipient', USER_FIELDS);

        const requests = docs
            .filter((d) => d.recipient)
            .map((d) => ({
                _id: d._id,
                user: formatUserBrief(d.recipient),
                createdAt: d.createdAt,
            }));

        return res.status(200).json({ requests });
    } catch (error) {
        console.error('Loi khi goi getSentRequests', error);
        return res.status(500).json({ message: 'Lỗi hệ thống' });
    }
};

// DELETE /api/friends/requests/:id -> thu hồi lời mời mình đã gửi
export const cancelSentRequest = async (req, res) => {
    try {
        const { id } = req.params;
        if (!mongoose.isValidObjectId(id)) {
            return res.status(400).json({ message: 'id không hợp lệ' });
        }

        const doc = await Friendship.findOneAndDelete({
            _id: id,
            requester: req.user._id,
            status: 'pending',
        });
        if (!doc) {
            return res.status(404).json({ message: 'Không tìm thấy lời mời đã gửi' });
        }
        return res.status(200).json({ message: 'Đã thu hồi lời mời kết bạn' });
    } catch (error) {
        console.error('Loi khi goi cancelSentRequest', error);
        return res.status(500).json({ message: 'Lỗi hệ thống' });
    }
};

// POST /api/friends/requests/:id/accept
export const acceptRequest = async (req, res) => {
    try {
        const { id } = req.params;
        if (!mongoose.isValidObjectId(id)) {
            return res.status(400).json({ message: 'id không hợp lệ' });
        }

        const doc = await Friendship.findOneAndUpdate(
            { _id: id, recipient: req.user._id, status: 'pending' },
            { status: 'accepted' },
            { returnDocument: 'after' }
        );
        if (!doc) {
            return res.status(404).json({ message: 'Không tìm thấy lời mời' });
        }
        return res.status(200).json({ message: 'Đã chấp nhận lời mời' });
    } catch (error) {
        console.error('Loi khi goi acceptRequest', error);
        return res.status(500).json({ message: 'Lỗi hệ thống' });
    }
};

// POST /api/friends/requests/:id/decline
export const declineRequest = async (req, res) => {
    try {
        const { id } = req.params;
        if (!mongoose.isValidObjectId(id)) {
            return res.status(400).json({ message: 'id không hợp lệ' });
        }

        const doc = await Friendship.findOneAndDelete({
            _id: id,
            recipient: req.user._id,
            status: 'pending',
        });
        if (!doc) {
            return res.status(404).json({ message: 'Không tìm thấy lời mời' });
        }
        return res.status(200).json({ message: 'Đã từ chối lời mời' });
    } catch (error) {
        console.error('Loi khi goi declineRequest', error);
        return res.status(500).json({ message: 'Lỗi hệ thống' });
    }
};

// GET /api/friends
export const getFriends = async (req, res) => {
    try {
        const me = req.user._id;
        const docs = await Friendship.find({
            status: 'accepted',
            $or: [{ requester: me }, { recipient: me }],
        })
            .populate('requester', USER_FIELDS)
            .populate('recipient', USER_FIELDS);

        const friends = docs
            .map((d) => {
                if (!d.requester || !d.recipient) return null;
                const other = String(d.requester._id) === String(me) ? d.recipient : d.requester;
                return { friendshipId: d._id, user: formatUserBrief(other) };
            })
            .filter(Boolean)
            .sort((a, b) => a.user.displayName.localeCompare(b.user.displayName));

        return res.status(200).json({ friends });
    } catch (error) {
        console.error('Loi khi goi getFriends', error);
        return res.status(500).json({ message: 'Lỗi hệ thống' });
    }
};

// GET /api/friends/suggestions -> gợi ý bạn chung (bạn của bạn chưa kết bạn & không bị chặn)
export const getFriendSuggestions = async (req, res) => {
    try {
        const me = req.user._id;
        const meStr = String(me);

        // Lấy toàn bộ quan hệ (accepted + pending) của mình để loại trừ
        const myRelations = await Friendship.find({
            $or: [{ requester: me }, { recipient: me }],
        })
            .select('requester recipient status')
            .lean();

        const excludeIds = new Set([meStr, ...(req.user.blockedUsers || []).map(String)]);
        const myFriendObjIds = [];

        for (const r of myRelations) {
            const otherId = String(r.requester) === meStr ? String(r.recipient) : String(r.requester);
            excludeIds.add(otherId);
            if (r.status === 'accepted') {
                myFriendObjIds.push(new mongoose.Types.ObjectId(otherId));
            }
        }

        if (myFriendObjIds.length === 0) {
            return res.status(200).json({ suggestions: [] });
        }

        // Tìm bạn bè của bạn bè mình
        const fofDocs = await Friendship.find({
            status: 'accepted',
            $or: [
                { requester: { $in: myFriendObjIds } },
                { recipient: { $in: myFriendObjIds } },
            ],
        })
            .select('requester recipient')
            .lean();

        const myFriendSet = new Set(myFriendObjIds.map(String));
        const mutualCounts = new Map(); // candidateId -> Set<mutualFriendId>

        for (const d of fofDocs) {
            const r = String(d.requester);
            const p = String(d.recipient);
            if (myFriendSet.has(r) && !excludeIds.has(p)) {
                if (!mutualCounts.has(p)) mutualCounts.set(p, new Set());
                mutualCounts.get(p).add(r);
            }
            if (myFriendSet.has(p) && !excludeIds.has(r)) {
                if (!mutualCounts.has(r)) mutualCounts.set(r, new Set());
                mutualCounts.get(r).add(p);
            }
        }

        const candidateIds = [...mutualCounts.keys()];
        if (candidateIds.length === 0) {
            return res.status(200).json({ suggestions: [] });
        }

        const users = await User.find({
            _id: { $in: candidateIds },
            blockedUsers: { $ne: me },
        })
            .select(USER_FIELDS)
            .lean();

        const suggestions = users
            .map((u) => ({
                user: formatUserBrief(u),
                mutualFriendsCount: mutualCounts.get(String(u._id))?.size || 0,
            }))
            .sort((a, b) => b.mutualFriendsCount - a.mutualFriendsCount)
            .slice(0, 20);

        return res.status(200).json({ suggestions });
    } catch (error) {
        console.error('Loi khi goi getFriendSuggestions', error);
        return res.status(500).json({ message: 'Lỗi hệ thống' });
    }
};

// DELETE /api/friends/:id   (id = friendshipId)
export const removeFriend = async (req, res) => {
    try {
        const { id } = req.params;
        const me = req.user._id;
        if (!mongoose.isValidObjectId(id)) {
            return res.status(400).json({ message: 'id không hợp lệ' });
        }

        const doc = await Friendship.findOneAndDelete({
            _id: id,
            status: 'accepted',
            $or: [{ requester: me }, { recipient: me }],
        });
        if (!doc) {
            return res.status(404).json({ message: 'Không tìm thấy quan hệ bạn bè' });
        }
        return res.status(200).json({ message: 'Đã hủy kết bạn' });
    } catch (error) {
        console.error('Loi khi goi removeFriend', error);
        return res.status(500).json({ message: 'Lỗi hệ thống' });
    }
};
