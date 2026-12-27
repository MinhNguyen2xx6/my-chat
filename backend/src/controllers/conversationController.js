import mongoose from 'mongoose';
import fs from 'fs';
import Conversation from '../models/Conversation.js';
import Message from '../models/Message.js';
import Friendship from '../models/Friendship.js';
import User from '../models/User.js';
import { getStorage } from '../libs/storage/index.js';
import { resolveSticker } from '../libs/stickerCatalog.js';
import {
    USER_PUBLIC_FIELDS,
    areUsersBlocked,
    formatConversationForUser,
    getMemberMeta,
    buildVisibilityDateFilter,
    isMessageVisibleToMember,
    serializeMessage,
    loadSenderMap,
    loadReplyMap,
    createMessageAndBroadcast,
    purgeDirectClearedMessages,
} from '../libs/chatHelpers.js';
import { emitToUser } from '../socket/io.js';

const MAX_GROUP_MEMBERS = 100;
const MIN_GROUP_MEMBERS = 3;

const makePairKey = (a, b) => [String(a), String(b)].sort().join('_');

const areFriends = async (a, b) =>
    !!(await Friendship.exists({
        status: 'accepted',
        $or: [
            { requester: a, recipient: b },
            { requester: b, recipient: a },
        ],
    }));

const getFriendIdSet = async (me, candidateIds) => {
    const docs = await Friendship.find({
        status: 'accepted',
        $or: [
            { requester: me, recipient: { $in: candidateIds } },
            { requester: { $in: candidateIds }, recipient: me },
        ],
    })
        .select('requester recipient')
        .lean();

    const set = new Set();
    for (const d of docs) {
        const other = String(d.requester) === String(me) ? String(d.recipient) : String(d.requester);
        set.add(other);
    }
    return set;
};

const isOwner = (conv, userId) =>
    conv.type === 'group' && String(conv.group?.createdBy) === String(userId);

const isAdmin = (conv, userId) =>
    conv.type === 'group' &&
    (isOwner(conv, userId) ||
        (conv.group?.admins || []).some((a) => String(a) === String(userId)));

const unlinkQuiet = (p) => {
    if (p) fs.unlink(p, () => {});
};

// POST /api/conversations  { userId } -> mở hoặc tạo cuộc trò chuyện 1-1 với bạn bè
export const openConversation = async (req, res) => {
    try {
        const me = req.user._id;
        const { userId } = req.body;

        if (!userId || !mongoose.isValidObjectId(userId)) {
            return res.status(400).json({ message: 'userId không hợp lệ' });
        }
        if (String(me) === String(userId)) {
            return res.status(400).json({ message: 'Không thể nhắn tin cho chính mình' });
        }
        if (await areUsersBlocked(me, userId)) {
            return res.status(403).json({ message: 'Không thể nhắn tin do người dùng đã bị chặn' });
        }
        if (!(await areFriends(me, userId))) {
            return res.status(403).json({ message: 'Chỉ có thể nhắn tin với bạn bè' });
        }

        const pairKey = makePairKey(me, userId);
        let conv = await Conversation.findOne({ pairKey });
        if (!conv) {
            const now = new Date();
            try {
                conv = await Conversation.create({
                    type: 'direct',
                    participants: [me, userId],
                    pairKey,
                    membersMeta: [
                        { user: me, joinedAt: now, unreadCount: 0 },
                        { user: userId, joinedAt: now, unreadCount: 0 },
                    ],
                });
            } catch (error) {
                if (error.code !== 11000) throw error;
                conv = await Conversation.findOne({ pairKey });
            }
        } else {
            // Đảm bảo membersMeta đầy đủ cho bản ghi cũ chưa migrate
            const hasMe = (conv.membersMeta || []).some((m) => String(m.user) === String(me));
            if (!hasMe) {
                await Conversation.updateOne(
                    { _id: conv._id },
                    {
                        $set: { type: 'direct' },
                        $push: {
                            membersMeta: {
                                $each: conv.participants
                                    .filter(
                                        (p) =>
                                            !(conv.membersMeta || []).some(
                                                (m) => String(m.user) === String(p)
                                            )
                                    )
                                    .map((p) => ({
                                        user: p,
                                        joinedAt: conv.createdAt || new Date(),
                                        unreadCount: 0,
                                    })),
                            },
                        },
                    }
                );
                conv = await Conversation.findById(conv._id);
            }
        }

        await conv.populate('participants', USER_PUBLIC_FIELDS);
        return res.status(200).json({ conversation: formatConversationForUser(conv, me) });
    } catch (error) {
        console.error('Loi khi goi openConversation', error);
        return res.status(500).json({ message: 'Lỗi hệ thống' });
    }
};

// POST /api/conversations/group  { name, memberIds }
export const createGroup = async (req, res) => {
    try {
        const me = req.user._id;
        const name = String(req.body?.name ?? '').trim();
        const rawMembers = Array.isArray(req.body?.memberIds) ? req.body.memberIds : [];

        if (!name || name.length > 100) {
            return res.status(400).json({ message: 'Tên nhóm phải từ 1 đến 100 ký tự' });
        }

        const otherIds = [
            ...new Set(
                rawMembers
                    .filter((id) => mongoose.isValidObjectId(id) && String(id) !== String(me))
                    .map((id) => String(id))
            ),
        ];

        const totalMembers = 1 + otherIds.length;
        if (totalMembers < MIN_GROUP_MEMBERS) {
            return res.status(400).json({ message: 'Nhóm phải có ít nhất 3 thành viên (bạn và ít nhất 2 người khác)' });
        }
        if (totalMembers > MAX_GROUP_MEMBERS) {
            return res.status(400).json({ message: `Nhóm tối đa ${MAX_GROUP_MEMBERS} thành viên` });
        }

        const existingUsers = await User.find({ _id: { $in: otherIds } }).select('_id').lean();
        if (existingUsers.length !== otherIds.length) {
            return res.status(400).json({ message: 'Có thành viên không tồn tại' });
        }

        // Yêu cầu các thành viên được mời khi tạo nhóm phải là bạn bè của người tạo
        const friendSet = await getFriendIdSet(me, otherIds);
        const nonFriends = otherIds.filter((id) => !friendSet.has(id));
        if (nonFriends.length > 0) {
            return res.status(403).json({ message: 'Chỉ có thể thêm bạn bè khi tạo nhóm' });
        }

        const now = new Date();
        const allParticipants = [me, ...otherIds.map((id) => new mongoose.Types.ObjectId(id))];
        const conv = await Conversation.create({
            type: 'group',
            participants: allParticipants,
            group: {
                name,
                createdBy: me,
                admins: [me],
                allowMemberInvite: Boolean(req.body?.allowMemberInvite),
            },
            membersMeta: allParticipants.map((uid) => ({
                user: uid,
                joinedAt: now,
                unreadCount: 0,
            })),
        });

        await createMessageAndBroadcast(
            conv,
            me,
            {
                type: 'system',
                text: `${req.user.displayName} đã tạo nhóm "${name}"`,
                systemAction: {
                    code: 'group_created',
                    actorId: me,
                    targetIds: allParticipants,
                    meta: { name },
                },
            },
            { incrementUnread: false }
        );

        const populated = await Conversation.findById(conv._id).populate('participants', USER_PUBLIC_FIELDS);
        allParticipants.forEach((uid) => {
            emitToUser(uid, 'conversation:created', {
                conversation: formatConversationForUser(populated, uid),
            });
        });

        return res.status(201).json({ conversation: formatConversationForUser(populated, me) });
    } catch (error) {
        console.error('Loi khi goi createGroup', error);
        return res.status(500).json({ message: 'Lỗi hệ thống' });
    }
};

// PATCH /api/conversations/:id/group  { name?, allowMemberInvite? }
export const updateGroup = async (req, res) => {
    try {
        const me = req.user._id;
        const { id } = req.params;
        if (!mongoose.isValidObjectId(id)) {
            return res.status(400).json({ message: 'id không hợp lệ' });
        }

        const conv = await Conversation.findOne({ _id: id, type: 'group', participants: me });
        if (!conv) {
            return res.status(404).json({ message: 'Không tìm thấy nhóm' });
        }
        if (!isAdmin(conv, me)) {
            return res.status(403).json({ message: 'Chỉ quản trị viên mới có thể chỉnh sửa nhóm' });
        }

        const updates = {};
        let renamedTo = null;
        if (req.body?.name !== undefined) {
            const name = String(req.body.name).trim();
            if (!name || name.length > 100) {
                return res.status(400).json({ message: 'Tên nhóm phải từ 1 đến 100 ký tự' });
            }
            if (name !== conv.group.name) {
                updates['group.name'] = name;
                renamedTo = name;
            }
        }

        if (req.body?.allowMemberInvite !== undefined) {
            if (!isOwner(conv, me)) {
                return res.status(403).json({ message: 'Chỉ trưởng nhóm mới có thể đổi quyền mời thành viên' });
            }
            updates['group.allowMemberInvite'] = Boolean(req.body.allowMemberInvite);
        }

        if (Object.keys(updates).length === 0) {
            await conv.populate('participants', USER_PUBLIC_FIELDS);
            return res.status(200).json({ conversation: formatConversationForUser(conv, me) });
        }

        await Conversation.updateOne({ _id: id }, { $set: updates });

        if (renamedTo) {
            await createMessageAndBroadcast(
                conv,
                me,
                {
                    type: 'system',
                    text: `${req.user.displayName} đã đổi tên nhóm thành "${renamedTo}"`,
                    systemAction: {
                        code: 'group_renamed',
                        actorId: me,
                        meta: { name: renamedTo },
                    },
                },
                { incrementUnread: false }
            );
        }

        const populated = await Conversation.findById(id).populate('participants', USER_PUBLIC_FIELDS);
        populated.participants.forEach((p) => {
            emitToUser(p._id, 'conversation:updated', {
                conversation: formatConversationForUser(populated, p._id),
            });
        });

        return res.status(200).json({ conversation: formatConversationForUser(populated, me) });
    } catch (error) {
        console.error('Loi khi goi updateGroup', error);
        return res.status(500).json({ message: 'Lỗi hệ thống' });
    }
};

// POST /api/conversations/:id/group/avatar  (multipart field "image")
export const updateGroupAvatar = async (req, res) => {
    try {
        const me = req.user._id;
        const { id } = req.params;
        if (!req.file || !req.fileMeta) {
            return res.status(400).json({ message: 'Chưa chọn ảnh đại diện nhóm' });
        }
        if (!mongoose.isValidObjectId(id)) {
            unlinkQuiet(req.file.path);
            return res.status(400).json({ message: 'id không hợp lệ' });
        }

        const conv = await Conversation.findOne({ _id: id, type: 'group', participants: me });
        if (!conv) {
            unlinkQuiet(req.file.path);
            return res.status(404).json({ message: 'Không tìm thấy nhóm' });
        }
        if (!isAdmin(conv, me)) {
            unlinkQuiet(req.file.path);
            return res.status(403).json({ message: 'Chỉ quản trị viên mới có thể đổi ảnh nhóm' });
        }

        const storage = getStorage();
        const saved = await storage.save({
            tempFilePath: req.file.path,
            category: 'avatars',
            ext: req.fileMeta.ext,
            mimeType: req.fileMeta.mimeType,
        });

        const oldKey = conv.group?.avatarKey;
        await Conversation.updateOne({ _id: id }, { $set: { 'group.avatarKey': saved.key } });
        if (oldKey) await storage.delete(oldKey).catch(() => {});

        await createMessageAndBroadcast(
            conv,
            me,
            {
                type: 'system',
                text: `${req.user.displayName} đã cập nhật ảnh đại diện nhóm`,
                systemAction: {
                    code: 'group_avatar_updated',
                    actorId: me,
                },
            },
            { incrementUnread: false }
        );

        const populated = await Conversation.findById(id).populate('participants', USER_PUBLIC_FIELDS);
        populated.participants.forEach((p) => {
            emitToUser(p._id, 'conversation:updated', {
                conversation: formatConversationForUser(populated, p._id),
            });
        });

        return res.status(200).json({ conversation: formatConversationForUser(populated, me) });
    } catch (error) {
        unlinkQuiet(req.file?.path);
        console.error('Loi khi goi updateGroupAvatar', error);
        return res.status(500).json({ message: 'Lỗi hệ thống' });
    }
};

// POST /api/conversations/:id/members  { memberIds }
export const addGroupMembers = async (req, res) => {
    try {
        const me = req.user._id;
        const { id } = req.params;
        if (!mongoose.isValidObjectId(id)) {
            return res.status(400).json({ message: 'id không hợp lệ' });
        }

        const conv = await Conversation.findOne({ _id: id, type: 'group', participants: me });
        if (!conv) {
            return res.status(404).json({ message: 'Không tìm thấy nhóm' });
        }
        if (!isAdmin(conv, me) && !conv.group?.allowMemberInvite) {
            return res.status(403).json({ message: 'Chỉ quản trị viên mới có thể thêm thành viên' });
        }

        const rawIds = Array.isArray(req.body?.memberIds) ? req.body.memberIds : [];
        const existingSet = new Set(conv.participants.map((p) => String(p)));
        const toAddStr = [
            ...new Set(
                rawIds
                    .filter((uid) => mongoose.isValidObjectId(uid))
                    .map((uid) => String(uid))
                    .filter((uid) => !existingSet.has(uid))
            ),
        ];

        if (toAddStr.length === 0) {
            return res.status(400).json({ message: 'Không có thành viên mới hợp lệ để thêm' });
        }

        const k = toAddStr.length;
        if (k > MAX_GROUP_MEMBERS) {
            return res.status(400).json({ message: `Nhóm tối đa ${MAX_GROUP_MEMBERS} thành viên` });
        }

        const users = await User.find({ _id: { $in: toAddStr } }).select('_id displayName').lean();
        if (users.length !== k) {
            return res.status(400).json({ message: 'Có thành viên không tồn tại' });
        }

        const toAddObjIds = toAddStr.map((uid) => new mongoose.Types.ObjectId(uid));
        const now = new Date();
        const newMetas = toAddObjIds.map((uid) => ({
            user: uid,
            joinedAt: now,
            unreadCount: 0,
        }));

        // Điều kiện nguyên tử đảm bảo length hiện tại <= (100 - k) => sau khi thêm luôn <= 100
        const capIndex = MAX_GROUP_MEMBERS - k;
        const atomicFilter = {
            _id: id,
            type: 'group',
            participants: { $nin: toAddObjIds },
            [`participants.${capIndex}`]: { $exists: false },
        };

        const updated = await Conversation.findOneAndUpdate(
            atomicFilter,
            {
                $push: {
                    participants: { $each: toAddObjIds },
                    membersMeta: { $each: newMetas },
                },
            },
            { returnDocument: 'after' }
        );

        if (!updated) {
            return res.status(400).json({
                message: `Không thể thêm thành viên (vượt giới hạn ${MAX_GROUP_MEMBERS} người hoặc thành viên đã ở trong nhóm)`,
            });
        }

        const addedNames = users.map((u) => u.displayName).join(', ');
        await createMessageAndBroadcast(
            updated,
            me,
            {
                type: 'system',
                text: `${req.user.displayName} đã thêm ${addedNames} vào nhóm`,
                systemAction: {
                    code: 'member_added',
                    actorId: me,
                    targetIds: toAddObjIds,
                },
            },
            { incrementUnread: false }
        );

        const populated = await Conversation.findById(id).populate('participants', USER_PUBLIC_FIELDS);
        populated.participants.forEach((p) => {
            emitToUser(p._id, 'conversation:member_added', {
                conversationId: String(id),
                addedIds: toAddStr,
                addedBy: String(me),
                conversation: formatConversationForUser(populated, p._id),
            });
        });

        return res.status(200).json({ conversation: formatConversationForUser(populated, me) });
    } catch (error) {
        console.error('Loi khi goi addGroupMembers', error);
        return res.status(500).json({ message: 'Lỗi hệ thống' });
    }
};

// DELETE /api/conversations/:id/members/:userId
export const removeGroupMember = async (req, res) => {
    try {
        const me = req.user._id;
        const { id, userId } = req.params;
        if (!mongoose.isValidObjectId(id) || !mongoose.isValidObjectId(userId)) {
            return res.status(400).json({ message: 'Tham số không hợp lệ' });
        }
        if (String(me) === String(userId)) {
            return res.status(400).json({ message: 'Hãy dùng API rời nhóm để tự rời khỏi nhóm' });
        }

        const conv = await Conversation.findOne({ _id: id, type: 'group', participants: me });
        if (!conv) {
            return res.status(404).json({ message: 'Không tìm thấy nhóm' });
        }
        if (!isAdmin(conv, me)) {
            return res.status(403).json({ message: 'Chỉ quản trị viên mới có thể xóa thành viên' });
        }
        if (!conv.participants.some((p) => String(p) === String(userId))) {
            return res.status(404).json({ message: 'Người dùng không thuộc nhóm này' });
        }
        if (isOwner(conv, userId)) {
            return res.status(403).json({ message: 'Không thể xóa trưởng nhóm' });
        }
        if (isAdmin(conv, userId) && !isOwner(conv, me)) {
            return res.status(403).json({ message: 'Chỉ trưởng nhóm mới có thể xóa quản trị viên khác' });
        }

        const targetUser = await User.findById(userId).select('displayName').lean();
        const targetObjId = new mongoose.Types.ObjectId(userId);

        const updated = await Conversation.findOneAndUpdate(
            { _id: id, type: 'group' },
            {
                $pull: {
                    participants: targetObjId,
                    membersMeta: { user: targetObjId },
                    'group.admins': targetObjId,
                },
            },
            { returnDocument: 'after' }
        );

        await createMessageAndBroadcast(
            updated,
            me,
            {
                type: 'system',
                text: `${req.user.displayName} đã xóa ${targetUser?.displayName || 'một thành viên'} khỏi nhóm`,
                systemAction: {
                    code: 'member_removed',
                    actorId: me,
                    targetIds: [targetObjId],
                },
            },
            { incrementUnread: false }
        );

        const populated = await Conversation.findById(id).populate('participants', USER_PUBLIC_FIELDS);

        // Emit tới participants ∪ { removedUser } để UI người bị kick cập nhật ngay
        populated.participants.forEach((p) => {
            emitToUser(p._id, 'conversation:member_removed', {
                conversationId: String(id),
                removedUserId: String(userId),
                removedBy: String(me),
                conversation: formatConversationForUser(populated, p._id),
            });
        });
        emitToUser(userId, 'conversation:member_removed', {
            conversationId: String(id),
            removedUserId: String(userId),
            removedBy: String(me),
            conversation: null,
        });

        return res.status(200).json({ conversation: formatConversationForUser(populated, me) });
    } catch (error) {
        console.error('Loi khi goi removeGroupMember', error);
        return res.status(500).json({ message: 'Lỗi hệ thống' });
    }
};

// POST /api/conversations/:id/leave
export const leaveGroup = async (req, res) => {
    try {
        const me = req.user._id;
        const { id } = req.params;
        if (!mongoose.isValidObjectId(id)) {
            return res.status(400).json({ message: 'id không hợp lệ' });
        }

        const conv = await Conversation.findOne({ _id: id, type: 'group', participants: me });
        if (!conv) {
            return res.status(404).json({ message: 'Không tìm thấy nhóm' });
        }

        const remainingIds = conv.participants
            .map((p) => String(p))
            .filter((uid) => uid !== String(me));

        // Nếu không còn thành viên nào -> giải tán nhóm & xóa toàn bộ dữ liệu + file
        if (remainingIds.length === 0) {
            await hardDeleteGroup(conv);
            emitToUser(me, 'conversation:deleted', { conversationId: String(id) });
            return res.status(200).json({ message: 'Đã rời và giải tán nhóm' });
        }

        let newOwnerId = null;
        if (isOwner(conv, me)) {
            const adminSet = new Set((conv.group?.admins || []).map((a) => String(a)));
            const remainingMetas = remainingIds.map((uid) => {
                const m = getMemberMeta(conv, uid);
                return {
                    uid,
                    isAdmin: adminSet.has(uid),
                    joinedAt: m?.joinedAt ? new Date(m.joinedAt).getTime() : 0,
                };
            });
            remainingMetas.sort((a, b) => {
                if (a.isAdmin !== b.isAdmin) return a.isAdmin ? -1 : 1;
                return a.joinedAt - b.joinedAt;
            });
            newOwnerId = remainingMetas[0].uid;
        }

        const pullUpdate = {
            $pull: {
                participants: me,
                membersMeta: { user: me },
                'group.admins': me,
            },
        };
        if (newOwnerId) {
            pullUpdate.$set = { 'group.createdBy': new mongoose.Types.ObjectId(newOwnerId) };
        }

        await Conversation.updateOne({ _id: id }, pullUpdate);
        // Đảm bảo người kế nhiệm luôn có mặt trong group.admins (tách khỏi $pull để tránh xung đột cùng path)
        if (newOwnerId) {
            await Conversation.updateOne(
                { _id: id },
                { $addToSet: { 'group.admins': new mongoose.Types.ObjectId(newOwnerId) } }
            );
        }

        const updated = await Conversation.findById(id);
        await createMessageAndBroadcast(
            updated,
            me,
            {
                type: 'system',
                text: `${req.user.displayName} đã rời khỏi nhóm`,
                systemAction: {
                    code: 'member_left',
                    actorId: me,
                    meta: newOwnerId ? { newOwnerId } : undefined,
                },
            },
            { incrementUnread: false }
        );

        const populated = await Conversation.findById(id).populate('participants', USER_PUBLIC_FIELDS);
        populated.participants.forEach((p) => {
            emitToUser(p._id, 'conversation:member_left', {
                conversationId: String(id),
                userId: String(me),
                newOwnerId,
                conversation: formatConversationForUser(populated, p._id),
            });
        });
        emitToUser(me, 'conversation:member_left', {
            conversationId: String(id),
            userId: String(me),
            newOwnerId,
            conversation: null,
        });

        return res.status(200).json({ message: 'Đã rời khỏi nhóm', newOwnerId });
    } catch (error) {
        console.error('Loi khi goi leaveGroup', error);
        return res.status(500).json({ message: 'Lỗi hệ thống' });
    }
};

// PATCH /api/conversations/:id/admins  { userId, isAdmin: boolean }
export const updateGroupAdmin = async (req, res) => {
    try {
        const me = req.user._id;
        const { id } = req.params;
        const { userId, isAdmin: makeAdmin } = req.body || {};

        if (!mongoose.isValidObjectId(id) || !mongoose.isValidObjectId(userId)) {
            return res.status(400).json({ message: 'Tham số không hợp lệ' });
        }

        const conv = await Conversation.findOne({ _id: id, type: 'group', participants: me });
        if (!conv) {
            return res.status(404).json({ message: 'Không tìm thấy nhóm' });
        }
        if (!isOwner(conv, me)) {
            return res.status(403).json({ message: 'Chỉ trưởng nhóm mới có thể phân quyền quản trị viên' });
        }
        if (String(userId) === String(me)) {
            return res.status(400).json({ message: 'Không thể thay đổi quyền của trưởng nhóm' });
        }
        if (!conv.participants.some((p) => String(p) === String(userId))) {
            return res.status(404).json({ message: 'Người dùng không thuộc nhóm này' });
        }

        const targetObjId = new mongoose.Types.ObjectId(userId);
        const op = makeAdmin
            ? { $addToSet: { 'group.admins': targetObjId } }
            : { $pull: { 'group.admins': targetObjId } };

        await Conversation.updateOne({ _id: id }, op);

        const targetUser = await User.findById(userId).select('displayName').lean();
        await createMessageAndBroadcast(
            conv,
            me,
            {
                type: 'system',
                text: makeAdmin
                    ? `${targetUser?.displayName || 'Thành viên'} đã được chỉ định làm quản trị viên`
                    : `${targetUser?.displayName || 'Thành viên'} đã bị gỡ quyền quản trị viên`,
                systemAction: {
                    code: 'admin_changed',
                    actorId: me,
                    targetIds: [targetObjId],
                    meta: { isAdmin: Boolean(makeAdmin) },
                },
            },
            { incrementUnread: false }
        );

        const populated = await Conversation.findById(id).populate('participants', USER_PUBLIC_FIELDS);
        populated.participants.forEach((p) => {
            emitToUser(p._id, 'conversation:updated', {
                conversation: formatConversationForUser(populated, p._id),
            });
        });

        return res.status(200).json({ conversation: formatConversationForUser(populated, me) });
    } catch (error) {
        console.error('Loi khi goi updateGroupAdmin', error);
        return res.status(500).json({ message: 'Lỗi hệ thống' });
    }
};

// Xóa cứng nhóm + toàn bộ tin nhắn + tệp đính kèm + ảnh nhóm
const hardDeleteGroup = async (conv) => {
    const storage = getStorage();
    const msgs = await Message.find({
        conversation: conv._id,
        $or: [
            { 'attachment.key': { $exists: true } },
            { 'attachment.thumbnailKey': { $exists: true } },
        ],
    })
        .select('attachment.key attachment.thumbnailKey')
        .lean();

    for (const m of msgs) {
        if (m.attachment?.key) await storage.delete(m.attachment.key).catch(() => {});
        if (m.attachment?.thumbnailKey) await storage.delete(m.attachment.thumbnailKey).catch(() => {});
    }
    if (conv.group?.avatarKey) {
        await storage.delete(conv.group.avatarKey).catch(() => {});
    }

    await Message.deleteMany({ conversation: conv._id });
    await Conversation.deleteOne({ _id: conv._id });
};

// GET /api/conversations/:id -> lấy chi tiết 1 cuộc trò chuyện
export const getConversation = async (req, res) => {
    try {
        const me = req.user._id;
        const { id } = req.params;
        if (!mongoose.isValidObjectId(id)) {
            return res.status(400).json({ message: 'id không hợp lệ' });
        }

        const conv = await Conversation.findOne({ _id: id, participants: me }).populate(
            'participants',
            USER_PUBLIC_FIELDS
        );
        if (!conv) {
            return res.status(404).json({ message: 'Không tìm thấy cuộc trò chuyện' });
        }

        return res.status(200).json({ conversation: formatConversationForUser(conv, me) });
    } catch (error) {
        console.error('Loi khi goi getConversation', error);
        return res.status(500).json({ message: 'Lỗi hệ thống' });
    }
};

// DELETE /api/conversations/:id
// Direct: xóa 1 phía kiểu Zalo (clearedAt + hiddenAt + reset unreadCount = 0; purge khi cả 2 bên đã xóa)
// Group: chỉ Owner được giải tán nhóm
export const deleteConversation = async (req, res) => {
    try {
        const me = req.user._id;
        const { id } = req.params;
        if (!mongoose.isValidObjectId(id)) {
            return res.status(400).json({ message: 'id không hợp lệ' });
        }

        const conv = await Conversation.findOne({ _id: id, participants: me });
        if (!conv) {
            return res.status(404).json({ message: 'Không tìm thấy cuộc trò chuyện' });
        }

        if (conv.type === 'group') {
            if (!isOwner(conv, me)) {
                return res.status(403).json({ message: 'Chỉ trưởng nhóm mới có quyền giải tán nhóm' });
            }
            const memberIds = conv.participants.map((p) => String(p));
            await hardDeleteGroup(conv);
            memberIds.forEach((uid) =>
                emitToUser(uid, 'conversation:deleted', { conversationId: String(id) })
            );
            return res.status(200).json({ message: 'Đã giải tán nhóm' });
        }

        // Direct chat: soft-delete 1 phía
        const now = new Date();
        const hasMeta = (conv.membersMeta || []).some((m) => String(m.user) === String(me));
        if (hasMeta) {
            await Conversation.updateOne(
                { _id: id, 'membersMeta.user': me },
                {
                    $set: {
                        'membersMeta.$.clearedAt': now,
                        'membersMeta.$.hiddenAt': now,
                        'membersMeta.$.unreadCount': 0,
                    },
                }
            );
        } else {
            await Conversation.updateOne(
                { _id: id },
                {
                    $push: {
                        membersMeta: {
                            user: me,
                            joinedAt: conv.createdAt || now,
                            clearedAt: now,
                            hiddenAt: now,
                            unreadCount: 0,
                        },
                    },
                }
            );
        }

        // Kiểm tra & purge tin nhắn/file vật lý nếu cả 2 bên đã xóa qua mốc min(clearedAt)
        const purgedCount = await purgeDirectClearedMessages(id);

        return res.status(200).json({
            message: 'Đã xóa cuộc trò chuyện phía bạn',
            purgedCount,
        });
    } catch (error) {
        console.error('Loi khi xoa cuoc tro chuyen', error);
        return res.status(500).json({ message: 'Lỗi hệ thống' });
    }
};

// DELETE /api/conversations/:id/messages -> xóa lịch sử tin nhắn 1 phía (reset unreadCount = 0)
export const clearMessages = async (req, res) => {
    try {
        const me = req.user._id;
        const { id } = req.params;
        if (!mongoose.isValidObjectId(id)) {
            return res.status(400).json({ message: 'id không hợp lệ' });
        }

        const conv = await Conversation.findOne({ _id: id, participants: me });
        if (!conv) {
            return res.status(404).json({ message: 'Không tìm thấy cuộc trò chuyện' });
        }

        const now = new Date();
        const hasMeta = (conv.membersMeta || []).some((m) => String(m.user) === String(me));
        if (hasMeta) {
            await Conversation.updateOne(
                { _id: id, 'membersMeta.user': me },
                {
                    $set: {
                        'membersMeta.$.clearedAt': now,
                        'membersMeta.$.unreadCount': 0,
                    },
                },
                { timestamps: false }
            );
        } else {
            await Conversation.updateOne(
                { _id: id },
                {
                    $push: {
                        membersMeta: {
                            user: me,
                            joinedAt: conv.createdAt || now,
                            clearedAt: now,
                            unreadCount: 0,
                        },
                    },
                },
                { timestamps: false }
            );
        }

        let purgedCount = 0;
        if (conv.type !== 'group') {
            purgedCount = await purgeDirectClearedMessages(id);
        }

        return res.status(200).json({
            message: 'Đã xóa lịch sử tin nhắn phía bạn',
            purgedCount,
        });
    } catch (error) {
        console.error('Loi khi xoa lich su tin nhan', error);
        return res.status(500).json({ message: 'Lỗi hệ thống' });
    }
};

// POST /api/conversations/:id/read  { messageId? }
export const markAsRead = async (req, res) => {
    try {
        const me = req.user._id;
        const { id } = req.params;
        if (!mongoose.isValidObjectId(id)) {
            return res.status(400).json({ message: 'id không hợp lệ' });
        }

        const conv = await Conversation.findOne({ _id: id, participants: me })
            .select('_id participants membersMeta')
            .lean();
        if (!conv) {
            return res.status(404).json({ message: 'Không tìm thấy cuộc trò chuyện' });
        }

        let lastReadMessageId = null;
        if (req.body?.messageId && mongoose.isValidObjectId(req.body.messageId)) {
            const exists = await Message.exists({ _id: req.body.messageId, conversation: id });
            if (exists) lastReadMessageId = new mongoose.Types.ObjectId(req.body.messageId);
        }
        if (!lastReadMessageId) {
            const latest = await Message.findOne({ conversation: id })
                .sort({ _id: -1 })
                .select('_id')
                .lean();
            if (latest) lastReadMessageId = latest._id;
        }

        const now = new Date();
        const hasMeta = (conv.membersMeta || []).some((m) => String(m.user) === String(me));
        if (hasMeta) {
            await Conversation.updateOne(
                { _id: id, 'membersMeta.user': me },
                {
                    $set: {
                        'membersMeta.$.unreadCount': 0,
                        'membersMeta.$.lastReadAt': now,
                        ...(lastReadMessageId
                            ? { 'membersMeta.$.lastReadMessageId': lastReadMessageId }
                            : {}),
                    },
                },
                { timestamps: false }
            );
        } else {
            await Conversation.updateOne(
                { _id: id },
                {
                    $push: {
                        membersMeta: {
                            user: me,
                            joinedAt: now,
                            unreadCount: 0,
                            lastReadAt: now,
                            ...(lastReadMessageId ? { lastReadMessageId } : {}),
                        },
                    },
                },
                { timestamps: false }
            );
        }

        conv.participants
            .filter((p) => String(p) !== String(me))
            .forEach((uid) =>
                emitToUser(uid, 'message:seen', {
                    conversationId: String(id),
                    userId: String(me),
                    lastReadMessageId: lastReadMessageId ? String(lastReadMessageId) : null,
                    lastReadAt: now,
                })
            );

        return res.status(200).json({
            message: 'Đã đánh dấu đã đọc',
            lastReadMessageId: lastReadMessageId ? String(lastReadMessageId) : null,
        });
    } catch (error) {
        console.error('Loi khi goi markAsRead', error);
        return res.status(500).json({ message: 'Lỗi hệ thống' });
    }
};

// GET /api/conversations?type=direct|group
export const listConversations = async (req, res) => {
    try {
        const me = req.user._id;
        const typeFilter = req.query.type;
        const query = {
            participants: me,
            $or: [{ 'lastMessage.createdAt': { $exists: true } }, { type: 'group' }],
        };
        if (typeFilter === 'direct' || typeFilter === 'group') {
            query.type = typeFilter;
        }

        const convs = await Conversation.find(query)
            .sort({ lastMessageAt: -1, createdAt: -1 })
            .limit(100)
            .populate('participants', USER_PUBLIC_FIELDS);

        const conversations = convs
            .filter((c) => {
                const meta = getMemberMeta(c, me);
                // Ẩn hội thoại đã bị xóa (hiddenAt) cho tới khi có tin mới xóa hiddenAt
                if (meta?.hiddenAt) return false;
                if (c.type !== 'group') {
                    const other = c.participants.find((p) => p && String(p._id) !== String(me));
                    if (!other) return false;
                }
                return true;
            })
            .map((c) => formatConversationForUser(c, me))
            .sort((a, b) => {
                // Hội thoại đã ghim luôn nổi lên đầu danh sách
                if (a.isPinned !== b.isPinned) return a.isPinned ? -1 : 1;
                if (a.isPinned && b.isPinned) {
                    const pa = a.pinnedAt ? new Date(a.pinnedAt).getTime() : 0;
                    const pb = b.pinnedAt ? new Date(b.pinnedAt).getTime() : 0;
                    if (pa !== pb) return pb - pa;
                }
                // Sắp xếp theo thời điểm tin nhắn mới nhất (tránh đảo vị trí khi chỉ đọc/pin/mute)
                const ta = new Date(a.lastMessage?.createdAt || a.createdAt || 0).getTime();
                const tb = new Date(b.lastMessage?.createdAt || b.createdAt || 0).getTime();
                return tb - ta;
            });

        return res.status(200).json({ conversations });
    } catch (error) {
        console.error('Loi khi goi listConversations', error);
        return res.status(500).json({ message: 'Lỗi hệ thống' });
    }
};

// GET /api/conversations/:id/messages?before=<messageId>&after=<messageId>&limit=30
// Hỗ trợ phân trang lùi (before) và Delta Sync đồng bộ bù sau reconnect (after)
export const getMessages = async (req, res) => {
    try {
        const me = req.user._id;
        const { id } = req.params;
        if (!mongoose.isValidObjectId(id)) {
            return res.status(400).json({ message: 'id không hợp lệ' });
        }

        const conv = await Conversation.findOne({ _id: id, participants: me })
            .select('_id type membersMeta')
            .lean();
        if (!conv) {
            return res.status(404).json({ message: 'Không tìm thấy cuộc trò chuyện' });
        }

        const { before, after } = req.query;
        const isDeltaSync = Boolean(after && mongoose.isValidObjectId(after));
        const maxLimit = isDeltaSync ? 100 : 50;
        const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 30, 1), maxLimit);
        const filter = { conversation: id };

        if (isDeltaSync) {
            filter._id = { $gt: new mongoose.Types.ObjectId(after) };
        } else if (before && mongoose.isValidObjectId(before)) {
            filter._id = { $lt: new mongoose.Types.ObjectId(before) };
        }

        const meta = getMemberMeta(conv, me);
        const dateFilter = buildVisibilityDateFilter(meta);
        if (dateFilter) filter.createdAt = dateFilter;

        const docs = await Message.find(filter)
            .sort({ _id: isDeltaSync ? 1 : -1 })
            .limit(limit + 1)
            .lean();

        const slice = docs.slice(0, limit);
        const [senderMap, replyMap] = await Promise.all([loadSenderMap(slice), loadReplyMap(slice)]);
        const messages = slice.map((m) => serializeMessage(m, senderMap, replyMap));

        return res.status(200).json({
            messages,
            hasMore: docs.length > limit,
        });
    } catch (error) {
        console.error('Loi khi goi getMessages', error);
        return res.status(500).json({ message: 'Lỗi hệ thống' });
    }
};

// GET /api/conversations/:id/media?category=media|file|audio&before=<id>&limit=30
export const getConversationMedia = async (req, res) => {
    try {
        const me = req.user._id;
        const { id } = req.params;
        if (!mongoose.isValidObjectId(id)) {
            return res.status(400).json({ message: 'id không hợp lệ' });
        }

        const conv = await Conversation.findOne({ _id: id, participants: me })
            .select('_id membersMeta')
            .lean();
        if (!conv) {
            return res.status(404).json({ message: 'Không tìm thấy cuộc trò chuyện' });
        }

        const category = String(req.query.category || 'media').toLowerCase();
        const typeMap = {
            media: ['image', 'video'],
            image: ['image'],
            video: ['video'],
            audio: ['audio'],
            file: ['file'],
        };
        const types = typeMap[category];
        if (!types) {
            return res.status(400).json({ message: 'category không hợp lệ (media, image, video, audio, file)' });
        }

        const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 30, 1), 50);
        const filter = {
            conversation: id,
            type: { $in: types },
        };
        if (req.query.before && mongoose.isValidObjectId(req.query.before)) {
            filter._id = { $lt: new mongoose.Types.ObjectId(req.query.before) };
        }

        const meta = getMemberMeta(conv, me);
        const dateFilter = buildVisibilityDateFilter(meta);
        if (dateFilter) filter.createdAt = dateFilter;

        const docs = await Message.find(filter)
            .sort({ _id: -1 })
            .limit(limit + 1)
            .lean();

        const slice = docs.slice(0, limit);
        const senderMap = await loadSenderMap(slice);
        return res.status(200).json({
            items: slice.map((m) => serializeMessage(m, senderMap)),
            hasMore: docs.length > limit,
        });
    } catch (error) {
        console.error('Loi khi goi getConversationMedia', error);
        return res.status(500).json({ message: 'Lỗi hệ thống' });
    }
};

// GET /api/conversations/:id/messages/:messageId/download
export const downloadMessageFile = async (req, res) => {
    try {
        const me = req.user._id;
        const { id, messageId } = req.params;
        if (!mongoose.isValidObjectId(id) || !mongoose.isValidObjectId(messageId)) {
            return res.status(400).json({ message: 'Tham số không hợp lệ' });
        }

        const conv = await Conversation.findOne({ _id: id, participants: me })
            .select('_id membersMeta')
            .lean();
        if (!conv) {
            return res.status(404).json({ message: 'Không tìm thấy cuộc trò chuyện' });
        }

        const msg = await Message.findOne({ _id: messageId, conversation: id }).lean();
        if (!msg || !msg.attachment?.key) {
            return res.status(404).json({ message: 'Không tìm thấy tệp đính kèm' });
        }

        const meta = getMemberMeta(conv, me);
        if (!isMessageVisibleToMember(msg.createdAt, meta)) {
            return res.status(403).json({ message: 'Bạn không có quyền truy cập tệp này' });
        }

        const storage = getStorage();
        let st;
        try {
            st = await storage.stat(msg.attachment.key);
        } catch {
            return res.status(404).json({ message: 'Tệp không còn tồn tại trên máy chủ' });
        }

        const downloadName = msg.attachment.fileName || 'download';
        const asciiFallback = downloadName.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
        const encoded = encodeURIComponent(downloadName);

        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Content-Type', msg.attachment.mimeType || 'application/octet-stream');
        res.setHeader('Content-Length', st.size);
        res.setHeader(
            'Content-Disposition',
            `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encoded}`
        );

        return storage.getReadStream(msg.attachment.key).pipe(res);
    } catch (error) {
        console.error('Loi khi goi downloadMessageFile', error);
        return res.status(500).json({ message: 'Lỗi hệ thống' });
    }
};

// Kiểm tra quyền gửi tin: là thành viên; nếu direct thì không bị chặn và vẫn còn là bạn bè
const getSendableConversation = async (id, me) => {
    if (!mongoose.isValidObjectId(id)) {
        return { status: 400, message: 'id không hợp lệ' };
    }
    const conv = await Conversation.findOne({ _id: id, participants: me });
    if (!conv) {
        return { status: 404, message: 'Không tìm thấy cuộc trò chuyện' };
    }
    if (conv.type !== 'group') {
        const other = conv.participants.find((p) => String(p) !== String(me));
        if (!other) {
            return { status: 404, message: 'Không tìm thấy cuộc trò chuyện' };
        }
        if (await areUsersBlocked(me, other)) {
            return { status: 403, message: 'Không thể gửi tin nhắn do người dùng đã bị chặn' };
        }
        if (!(await areFriends(me, other))) {
            return { status: 403, message: 'Hai bạn không còn là bạn bè' };
        }
    }
    return { conv };
};

const resolveValidReplyTo = async (conv, me, rawReplyTo) => {
    if (!rawReplyTo) return { replyTo: undefined };
    if (!mongoose.isValidObjectId(rawReplyTo)) {
        return { status: 400, message: 'replyTo không hợp lệ' };
    }
    const target = await Message.findOne({ _id: rawReplyTo, conversation: conv._id })
        .select('_id createdAt')
        .lean();
    if (!target) {
        return { status: 404, message: 'Không tìm thấy tin nhắn được trả lời' };
    }
    const meta = getMemberMeta(conv, me);
    if (!isMessageVisibleToMember(target.createdAt, meta)) {
        return { status: 403, message: 'Không có quyền trả lời tin nhắn này' };
    }
    return { replyTo: target._id };
};

// POST /api/conversations/:id/messages  { type?: 'text'|'sticker'|'location', text?, sticker?, location? }
export const sendText = async (req, res) => {
    try {
        const reqType = req.body?.type || 'text';
        if (!['text', 'sticker', 'location'].includes(reqType)) {
            return res.status(400).json({ message: 'Loại tin nhắn không hợp lệ' });
        }

        let payloadData;
        if (reqType === 'text') {
            const text = String(req.body?.text ?? '').trim();
            if (!text) {
                return res.status(400).json({ message: 'Tin nhắn không được để trống' });
            }
            if (text.length > 2000) {
                return res.status(400).json({ message: 'Tin nhắn quá dài (tối đa 2000 ký tự)' });
            }
            payloadData = { type: 'text', text };
        } else if (reqType === 'sticker') {
            const packId = req.body?.sticker?.packId ?? req.body?.packId;
            const stickerId = req.body?.sticker?.stickerId ?? req.body?.stickerId;
            const resolved = resolveSticker(packId, stickerId);
            if (!resolved) {
                return res.status(400).json({ message: 'Sticker không hợp lệ' });
            }
            // Tuyệt đối không lưu sticker.url từ client
            payloadData = {
                type: 'sticker',
                sticker: { packId: resolved.packId, stickerId: resolved.stickerId },
            };
        } else {
            const lat = Number(req.body?.location?.lat);
            const lng = Number(req.body?.location?.lng);
            const address = String(req.body?.location?.address ?? '').trim().slice(0, 300);
            if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) {
                return res.status(400).json({ message: 'Tọa độ vị trí không hợp lệ' });
            }
            payloadData = {
                type: 'location',
                location: { lat, lng, ...(address ? { address } : {}) },
            };
        }

        const r = await getSendableConversation(req.params.id, req.user._id);
        if (r.status) return res.status(r.status).json({ message: r.message });

        const rep = await resolveValidReplyTo(r.conv, req.user._id, req.body?.replyTo);
        if (rep.status) return res.status(rep.status).json({ message: rep.message });
        if (rep.replyTo) payloadData.replyTo = rep.replyTo;

        const rawIdem = req.body?.clientMessageId || req.headers['idempotency-key'];
        if (typeof rawIdem === 'string' && rawIdem.trim()) {
            payloadData.clientMessageId = rawIdem.trim().slice(0, 100);
        }

        const message = await createMessageAndBroadcast(r.conv, req.user._id, payloadData);
        return res.status(201).json({ message });
    } catch (error) {
        console.error('Loi khi goi sendText', error);
        return res.status(500).json({ message: 'Lỗi hệ thống' });
    }
};

const parseOptionalNumber = (v) => {
    if (v === undefined || v === null || v === '') return undefined;
    const n = Number(v);
    return Number.isFinite(n) && n >= 0 ? n : undefined;
};

const parseOptionalWaveform = (raw) => {
    if (!raw) return undefined;
    let arr = raw;
    if (typeof raw === 'string') {
        try {
            arr = JSON.parse(raw);
        } catch {
            return undefined;
        }
    }
    if (!Array.isArray(arr)) return undefined;
    const cleaned = arr
        .slice(0, 32)
        .map((x) => Number(x))
        .filter((x) => Number.isFinite(x) && x >= 0 && x <= 1);
    return cleaned.length > 0 ? cleaned : undefined;
};

// POST /api/conversations/:id/messages/image  (multipart, field "image" — tương thích ngược)
export const sendImage = async (req, res) => {
    try {
        if (!req.file || !req.fileMeta) {
            return res.status(400).json({ message: 'Chưa chọn ảnh' });
        }

        const r = await getSendableConversation(req.params.id, req.user._id);
        if (r.status) {
            unlinkQuiet(req.file.path);
            return res.status(r.status).json({ message: r.message });
        }

        const caption = String(req.body?.text ?? '').trim();
        if (caption.length > 2000) {
            unlinkQuiet(req.file.path);
            return res.status(400).json({ message: 'Chú thích quá dài (tối đa 2000 ký tự)' });
        }

        const rep = await resolveValidReplyTo(r.conv, req.user._id, req.body?.replyTo);
        if (rep.status) {
            unlinkQuiet(req.file.path);
            return res.status(rep.status).json({ message: rep.message });
        }

        const saved = await getStorage().save({
            tempFilePath: req.file.path,
            category: 'images',
            ext: req.fileMeta.ext,
            mimeType: req.fileMeta.mimeType,
        });

        const rawIdem = req.body?.clientMessageId || req.headers['idempotency-key'];
        const clientMessageId =
            typeof rawIdem === 'string' && rawIdem.trim() ? rawIdem.trim().slice(0, 100) : undefined;

        const message = await createMessageAndBroadcast(r.conv, req.user._id, {
            type: 'image',
            ...(caption ? { text: caption } : {}),
            ...(rep.replyTo ? { replyTo: rep.replyTo } : {}),
            ...(clientMessageId ? { clientMessageId } : {}),
            attachment: {
                key: saved.key,
                fileName: req.fileMeta.fileName,
                mimeType: req.fileMeta.mimeType,
                size: saved.size,
                width: parseOptionalNumber(req.body?.width),
                height: parseOptionalNumber(req.body?.height),
            },
        });
        return res.status(201).json({ message });
    } catch (error) {
        unlinkQuiet(req.file?.path);
        console.error('Loi khi goi sendImage', error);
        return res.status(500).json({ message: 'Lỗi hệ thống' });
    }
};

// POST /api/conversations/:id/messages/file  (multipart, field "file", optional kind, text, duration, waveform, width, height)
export const sendFile = async (req, res) => {
    try {
        if (!req.file || !req.fileMeta) {
            return res.status(400).json({ message: 'Chưa chọn tệp' });
        }

        const r = await getSendableConversation(req.params.id, req.user._id);
        if (r.status) {
            unlinkQuiet(req.file.path);
            return res.status(r.status).json({ message: r.message });
        }

        const caption = String(req.body?.text ?? '').trim();
        if (caption.length > 2000) {
            unlinkQuiet(req.file.path);
            return res.status(400).json({ message: 'Chú thích quá dài (tối đa 2000 ký tự)' });
        }

        const rep = await resolveValidReplyTo(r.conv, req.user._id, req.body?.replyTo);
        if (rep.status) {
            unlinkQuiet(req.file.path);
            return res.status(rep.status).json({ message: rep.message });
        }

        const saved = await getStorage().save({
            tempFilePath: req.file.path,
            category: req.fileMeta.category,
            ext: req.fileMeta.ext,
            mimeType: req.fileMeta.mimeType,
        });

        const attachment = {
            key: saved.key,
            fileName: req.fileMeta.fileName,
            mimeType: req.fileMeta.mimeType,
            size: saved.size,
        };
        const duration = parseOptionalNumber(req.body?.duration);
        const width = parseOptionalNumber(req.body?.width);
        const height = parseOptionalNumber(req.body?.height);
        const waveform = parseOptionalWaveform(req.body?.waveform);

        if (duration !== undefined) attachment.duration = duration;
        if (width !== undefined) attachment.width = width;
        if (height !== undefined) attachment.height = height;
        if (waveform !== undefined) attachment.waveform = waveform;

        const rawIdem = req.body?.clientMessageId || req.headers['idempotency-key'];
        const clientMessageId =
            typeof rawIdem === 'string' && rawIdem.trim() ? rawIdem.trim().slice(0, 100) : undefined;

        const message = await createMessageAndBroadcast(r.conv, req.user._id, {
            type: req.fileMeta.kind,
            ...(caption ? { text: caption } : {}),
            ...(rep.replyTo ? { replyTo: rep.replyTo } : {}),
            ...(clientMessageId ? { clientMessageId } : {}),
            attachment,
        });

        return res.status(201).json({ message });
    } catch (error) {
        unlinkQuiet(req.file?.path);
        console.error('Loi khi goi sendFile', error);
        return res.status(500).json({ message: 'Lỗi hệ thống' });
    }
};

const EDIT_WINDOW_MS = 15 * 60 * 1000; // 15 phút
const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// PATCH /api/conversations/:id/preferences  { isPinned?, mutedUntil? }
export const updateConversationPreferences = async (req, res) => {
    try {
        const me = req.user._id;
        const { id } = req.params;
        if (!mongoose.isValidObjectId(id)) {
            return res.status(400).json({ message: 'id không hợp lệ' });
        }

        const conv = await Conversation.findOne({ _id: id, participants: me });
        if (!conv) {
            return res.status(404).json({ message: 'Không tìm thấy cuộc trò chuyện' });
        }

        const setOps = {};
        const unsetOps = {};

        if (req.body?.isPinned !== undefined) {
            const pinned = Boolean(req.body.isPinned);
            setOps['membersMeta.$.isPinned'] = pinned;
            if (pinned) setOps['membersMeta.$.pinnedAt'] = new Date();
            else unsetOps['membersMeta.$.pinnedAt'] = '';
        }

        if (req.body?.mutedUntil !== undefined) {
            if (req.body.mutedUntil === null || req.body.mutedUntil === '') {
                unsetOps['membersMeta.$.mutedUntil'] = '';
            } else {
                const d = new Date(req.body.mutedUntil);
                if (Number.isNaN(d.getTime())) {
                    return res.status(400).json({ message: 'mutedUntil không hợp lệ' });
                }
                setOps['membersMeta.$.mutedUntil'] = d;
            }
        }

        const updateOp = {};
        if (Object.keys(setOps).length > 0) updateOp.$set = setOps;
        if (Object.keys(unsetOps).length > 0) updateOp.$unset = unsetOps;

        if (Object.keys(updateOp).length > 0) {
            const hasMeta = (conv.membersMeta || []).some((m) => String(m.user) === String(me));
            if (hasMeta) {
                await Conversation.updateOne({ _id: id, 'membersMeta.user': me }, updateOp, {
                    timestamps: false,
                });
            } else {
                await Conversation.updateOne(
                    { _id: id },
                    {
                        $push: {
                            membersMeta: {
                                user: me,
                                joinedAt: conv.createdAt || new Date(),
                                unreadCount: 0,
                                isPinned: Boolean(req.body?.isPinned),
                                ...(req.body?.isPinned ? { pinnedAt: new Date() } : {}),
                                ...(req.body?.mutedUntil ? { mutedUntil: new Date(req.body.mutedUntil) } : {}),
                            },
                        },
                    },
                    { timestamps: false }
                );
            }
        }

        const populated = await Conversation.findById(id).populate('participants', USER_PUBLIC_FIELDS);
        return res.status(200).json({ conversation: formatConversationForUser(populated, me) });
    } catch (error) {
        console.error('Loi khi goi updateConversationPreferences', error);
        return res.status(500).json({ message: 'Lỗi hệ thống' });
    }
};

// PATCH /api/conversations/:id/messages/:messageId  { text }
export const editMessage = async (req, res) => {
    try {
        const me = req.user._id;
        const { id, messageId } = req.params;
        if (!mongoose.isValidObjectId(id) || !mongoose.isValidObjectId(messageId)) {
            return res.status(400).json({ message: 'Tham số không hợp lệ' });
        }

        const text = String(req.body?.text ?? '').trim();
        if (!text || text.length > 2000) {
            return res.status(400).json({ message: 'Nội dung tin nhắn phải từ 1 đến 2000 ký tự' });
        }

        const conv = await Conversation.findOne({ _id: id, participants: me });
        if (!conv) {
            return res.status(404).json({ message: 'Không tìm thấy cuộc trò chuyện' });
        }

        const msg = await Message.findOne({ _id: messageId, conversation: id });
        if (!msg) {
            return res.status(404).json({ message: 'Không tìm thấy tin nhắn' });
        }
        if (String(msg.sender) !== String(me)) {
            return res.status(403).json({ message: 'Chỉ người gửi mới có thể chỉnh sửa tin nhắn' });
        }
        if (msg.isRecalled) {
            return res.status(400).json({ message: 'Không thể sửa tin nhắn đã thu hồi' });
        }
        if (msg.type !== 'text') {
            return res.status(400).json({ message: 'Chỉ hỗ trợ chỉnh sửa tin nhắn văn bản' });
        }
        if (Date.now() - new Date(msg.createdAt).getTime() > EDIT_WINDOW_MS) {
            return res.status(400).json({ message: 'Đã quá thời gian cho phép chỉnh sửa (15 phút)' });
        }

        msg.text = text;
        msg.isEdited = true;
        msg.editedAt = new Date();
        await msg.save();

        // Cập nhật preview lastMessage nếu đây là tin mới nhất (không làm đảo updatedAt)
        if (
            conv.lastMessage?.createdAt &&
            new Date(conv.lastMessage.createdAt).getTime() === new Date(msg.createdAt).getTime() &&
            String(conv.lastMessage.sender) === String(me)
        ) {
            await Conversation.updateOne(
                { _id: id },
                { $set: { 'lastMessage.text': text } },
                { timestamps: false }
            );
        }

        const [senderMap, replyMap] = await Promise.all([loadSenderMap([msg]), loadReplyMap([msg])]);
        const payload = serializeMessage(msg, senderMap, replyMap);
        conv.participants.forEach((p) =>
            emitToUser(p, 'message:updated', { conversationId: String(id), message: payload })
        );

        return res.status(200).json({ message: payload });
    } catch (error) {
        console.error('Loi khi goi editMessage', error);
        return res.status(500).json({ message: 'Lỗi hệ thống' });
    }
};

// DELETE /api/conversations/:id/messages/:messageId -> thu hồi tin nhắn cho cả phòng
export const recallMessage = async (req, res) => {
    try {
        const me = req.user._id;
        const { id, messageId } = req.params;
        if (!mongoose.isValidObjectId(id) || !mongoose.isValidObjectId(messageId)) {
            return res.status(400).json({ message: 'Tham số không hợp lệ' });
        }

        const conv = await Conversation.findOne({ _id: id, participants: me });
        if (!conv) {
            return res.status(404).json({ message: 'Không tìm thấy cuộc trò chuyện' });
        }

        const msg = await Message.findOne({ _id: messageId, conversation: id });
        if (!msg) {
            return res.status(404).json({ message: 'Không tìm thấy tin nhắn' });
        }

        const canRecall =
            String(msg.sender) === String(me) || (conv.type === 'group' && isAdmin(conv, me));
        if (!canRecall) {
            return res.status(403).json({ message: 'Bạn không có quyền thu hồi tin nhắn này' });
        }
        if (msg.type === 'system' || msg.type === 'call') {
            return res.status(400).json({ message: 'Không thể thu hồi thông báo hệ thống hoặc lịch sử cuộc gọi' });
        }

        if (!msg.isRecalled) {
            const storage = getStorage();
            if (msg.attachment?.key) await storage.delete(msg.attachment.key).catch(() => {});
            if (msg.attachment?.thumbnailKey) await storage.delete(msg.attachment.thumbnailKey).catch(() => {});

            msg.isRecalled = true;
            msg.recalledAt = new Date();
            msg.text = undefined;
            msg.attachment = undefined;
            msg.imageUrl = undefined;
            msg.sticker = undefined;
            msg.location = undefined;
            await msg.save();

            if (
                conv.lastMessage?.createdAt &&
                new Date(conv.lastMessage.createdAt).getTime() === new Date(msg.createdAt).getTime()
            ) {
                await Conversation.updateOne(
                    { _id: id },
                    {
                        $set: {
                            'lastMessage.type': 'recalled',
                            'lastMessage.text': 'Tin nhắn đã được thu hồi',
                        },
                        $unset: { 'lastMessage.fileName': '' },
                    }
                );
            }
        }

        const payload = serializeMessage(msg);
        conv.participants.forEach((p) =>
            emitToUser(p, 'message:recalled', {
                conversationId: String(id),
                messageId: String(msg._id),
                recalledBy: String(me),
                recalledAt: msg.recalledAt,
            })
        );

        return res.status(200).json({ message: payload });
    } catch (error) {
        console.error('Loi khi goi recallMessage', error);
        return res.status(500).json({ message: 'Lỗi hệ thống' });
    }
};

// POST /api/conversations/:id/messages/:messageId/reactions  { emoji }
export const toggleReaction = async (req, res) => {
    try {
        const me = req.user._id;
        const { id, messageId } = req.params;
        if (!mongoose.isValidObjectId(id) || !mongoose.isValidObjectId(messageId)) {
            return res.status(400).json({ message: 'Tham số không hợp lệ' });
        }

        const emoji = String(req.body?.emoji ?? '').trim();
        if (!emoji || emoji.length > 16) {
            return res.status(400).json({ message: 'emoji không hợp lệ' });
        }

        const conv = await Conversation.findOne({ _id: id, participants: me }).lean();
        if (!conv) {
            return res.status(404).json({ message: 'Không tìm thấy cuộc trò chuyện' });
        }

        const msg = await Message.findOne({ _id: messageId, conversation: id });
        if (!msg) {
            return res.status(404).json({ message: 'Không tìm thấy tin nhắn' });
        }
        if (msg.isRecalled) {
            return res.status(400).json({ message: 'Không thể thả cảm xúc vào tin nhắn đã thu hồi' });
        }
        const meta = getMemberMeta(conv, me);
        if (!isMessageVisibleToMember(msg.createdAt, meta)) {
            return res.status(403).json({ message: 'Bạn không có quyền truy cập tin nhắn này' });
        }

        const existingIdx = (msg.reactions || []).findIndex((r) => String(r.user) === String(me));
        let action = 'added';
        if (existingIdx >= 0) {
            if (msg.reactions[existingIdx].emoji === emoji) {
                msg.reactions.splice(existingIdx, 1);
                action = 'removed';
            } else {
                msg.reactions[existingIdx].emoji = emoji;
                action = 'updated';
            }
        } else {
            msg.reactions.push({ user: me, emoji });
        }
        await msg.save();

        const reactions = msg.reactions.map((r) => ({ user: String(r.user), emoji: r.emoji }));
        conv.participants.forEach((p) =>
            emitToUser(p, 'message:reaction', {
                conversationId: String(id),
                messageId: String(msg._id),
                userId: String(me),
                emoji,
                action,
                reactions,
            })
        );

        return res.status(200).json({ messageId: String(msg._id), action, reactions });
    } catch (error) {
        console.error('Loi khi goi toggleReaction', error);
        return res.status(500).json({ message: 'Lỗi hệ thống' });
    }
};

// GET /api/conversations/:id/messages/search?q=tu-khoa&limit=20
export const searchConversationMessages = async (req, res) => {
    try {
        const me = req.user._id;
        const { id } = req.params;
        if (!mongoose.isValidObjectId(id)) {
            return res.status(400).json({ message: 'id không hợp lệ' });
        }

        const q = String(req.query.q ?? '').trim().slice(0, 100);
        if (!q) {
            return res.status(200).json({ messages: [] });
        }

        const conv = await Conversation.findOne({ _id: id, participants: me })
            .select('_id membersMeta')
            .lean();
        if (!conv) {
            return res.status(404).json({ message: 'Không tìm thấy cuộc trò chuyện' });
        }

        const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 20, 1), 50);
        const filter = {
            conversation: id,
            isRecalled: { $ne: true },
            text: { $regex: escapeRegex(q), $options: 'i' },
        };
        const meta = getMemberMeta(conv, me);
        const dateFilter = buildVisibilityDateFilter(meta);
        if (dateFilter) filter.createdAt = dateFilter;

        const docs = await Message.find(filter).sort({ _id: -1 }).limit(limit).lean();
        const [senderMap, replyMap] = await Promise.all([loadSenderMap(docs), loadReplyMap(docs)]);
        return res.status(200).json({
            messages: docs.map((m) => serializeMessage(m, senderMap, replyMap)),
        });
    } catch (error) {
        console.error('Loi khi goi searchConversationMessages', error);
        return res.status(500).json({ message: 'Lỗi hệ thống' });
    }
};
