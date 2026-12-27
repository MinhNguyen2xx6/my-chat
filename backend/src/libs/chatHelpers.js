import User from '../models/User.js';
import Conversation from '../models/Conversation.js';
import Message from '../models/Message.js';
import { getStorage, isValidStorageKey } from './storage/index.js';
import { resolveSticker } from './stickerCatalog.js';
import { emitToUser, isOnline } from '../socket/io.js';

export const USER_PUBLIC_FIELDS = 'displayName username avatarUrl avatarKey lastSeenAt';

export const getUserAvatarUrl = (u) => {
    if (!u) return null;
    if (u.avatarKey && isValidStorageKey(u.avatarKey)) {
        return getStorage().getUrl(u.avatarKey);
    }
    return u.avatarUrl || null;
};

export const formatUserBrief = (u, fallbackId = null) => {
    if (!u) {
        return {
            _id: fallbackId ? String(fallbackId) : null,
            displayName: 'Người dùng đã xóa',
            username: null,
            avatarUrl: null,
            deleted: true,
        };
    }
    return {
        _id: String(u._id),
        displayName: u.displayName,
        username: u.username,
        avatarUrl: getUserAvatarUrl(u),
    };
};

export const formatParticipant = (u) => ({
    _id: String(u._id),
    displayName: u.displayName,
    username: u.username,
    avatarUrl: getUserAvatarUrl(u),
    online: isOnline(u._id),
    lastSeenAt: u.lastSeenAt ?? null,
});

export const getMemberMeta = (conv, userId) => {
    if (!conv?.membersMeta) return null;
    const uid = String(userId);
    return conv.membersMeta.find((m) => String(m.user) === uid) || null;
};

// Tính filter MongoDB theo joinedAt và clearedAt cho 1 thành viên
export const buildVisibilityDateFilter = (meta) => {
    if (!meta) return null;
    const joinedAt = meta.joinedAt ? new Date(meta.joinedAt) : null;
    const clearedAt = meta.clearedAt ? new Date(meta.clearedAt) : null;

    if (clearedAt && joinedAt) {
        if (clearedAt.getTime() >= joinedAt.getTime()) {
            return { $gt: clearedAt };
        }
        return { $gte: joinedAt };
    }
    if (clearedAt) return { $gt: clearedAt };
    if (joinedAt) return { $gte: joinedAt };
    return null;
};

export const isMessageVisibleToMember = (msgCreatedAt, meta) => {
    if (!meta) return true;
    const ts = new Date(msgCreatedAt).getTime();
    if (meta.joinedAt && ts < new Date(meta.joinedAt).getTime()) return false;
    if (meta.clearedAt && ts <= new Date(meta.clearedAt).getTime()) return false;
    return true;
};

export const serializeMessage = (doc, senderMap = null) => {
    const raw = typeof doc.toObject === 'function' ? doc.toObject() : { ...doc };
    const senderId = String(raw.sender);
    const out = {
        _id: String(raw._id),
        conversation: String(raw.conversation),
        sender: senderId, // Luôn giữ chuỗi ObjectId để tương thích MessageBubble & MMKV Mobile
        type: raw.type,
        createdAt: raw.createdAt,
        updatedAt: raw.updatedAt,
    };

    if (senderMap) {
        out.senderInfo = formatUserBrief(senderMap.get(senderId), senderId);
    }

    if (raw.text !== undefined) out.text = raw.text;

    const storage = getStorage();
    if (raw.attachment && raw.attachment.key) {
        const disp = raw.type === 'file' ? 'attachment' : 'inline';
        const signedUrl = storage.getUrl(raw.attachment.key, { disposition: disp });
        const thumbUrl = raw.attachment.thumbnailKey
            ? storage.getUrl(raw.attachment.thumbnailKey, { disposition: 'inline' })
            : undefined;
        out.attachment = {
            key: raw.attachment.key,
            url: signedUrl,
            fileName: raw.attachment.fileName,
            mimeType: raw.attachment.mimeType,
            size: raw.attachment.size,
            ...(raw.attachment.duration !== undefined ? { duration: raw.attachment.duration } : {}),
            ...(raw.attachment.waveform !== undefined ? { waveform: raw.attachment.waveform } : {}),
            ...(raw.attachment.width !== undefined ? { width: raw.attachment.width } : {}),
            ...(raw.attachment.height !== undefined ? { height: raw.attachment.height } : {}),
            ...(raw.attachment.thumbnailKey
                ? { thumbnailKey: raw.attachment.thumbnailKey, thumbnailUrl: thumbUrl }
                : {}),
        };
        if (raw.type === 'image') {
            out.imageUrl = signedUrl; // Tương thích ngược client cũ
        }
    } else if (raw.imageUrl) {
        out.imageUrl = raw.imageUrl;
    }

    if (raw.sticker) {
        const resolved = resolveSticker(raw.sticker.packId, raw.sticker.stickerId);
        out.sticker = resolved || {
            packId: raw.sticker.packId,
            stickerId: raw.sticker.stickerId,
        };
    }

    if (raw.location) out.location = raw.location;
    if (raw.callInfo) out.callInfo = raw.callInfo;
    if (raw.systemAction) out.systemAction = raw.systemAction;

    return out;
};

export const loadSenderMap = async (messages) => {
    const ids = [...new Set(messages.map((m) => String(m.sender)))];
    if (ids.length === 0) return new Map();
    const users = await User.find({ _id: { $in: ids } })
        .select('displayName username avatarUrl avatarKey')
        .lean();
    return new Map(users.map((u) => [String(u._id), u]));
};

export const formatConversationForUser = (conv, meId) => {
    const me = String(meId);
    const meta = getMemberMeta(conv, me);
    const isGroup = conv.type === 'group';
    const populatedParticipants = (conv.participants || []).filter(Boolean);
    const other = !isGroup
        ? populatedParticipants.find((p) => String(p._id || p) !== me)
        : null;

    // Ẩn preview lastMessage nếu đã xóa lịch sử qua mốc đó hoặc trước joinedAt
    let visibleLastMessage = conv.lastMessage || null;
    if (visibleLastMessage?.createdAt && !isMessageVisibleToMember(visibleLastMessage.createdAt, meta)) {
        visibleLastMessage = null;
    }

    const storage = getStorage();
    const groupAvatarUrl =
        isGroup && conv.group?.avatarKey && isValidStorageKey(conv.group.avatarKey)
            ? storage.getUrl(conv.group.avatarKey)
            : null;

    return {
        _id: String(conv._id),
        type: conv.type || 'direct',
        // Giữ field participant cho direct chat (tương thích ngược Mobile cũ)
        participant: other && typeof other === 'object' && other._id ? formatParticipant(other) : null,
        participants: populatedParticipants
            .filter((p) => typeof p === 'object' && p._id)
            .map(formatParticipant),
        memberCount: populatedParticipants.length,
        group: isGroup
            ? {
                  name: conv.group?.name || '',
                  avatarKey: conv.group?.avatarKey || null,
                  avatarUrl: groupAvatarUrl,
                  createdBy: conv.group?.createdBy ? String(conv.group.createdBy) : null,
                  admins: (conv.group?.admins || []).map((a) => String(a)),
                  allowMemberInvite: !!conv.group?.allowMemberInvite,
              }
            : null,
        lastMessage: visibleLastMessage,
        unreadCount: meta?.unreadCount ?? 0,
        lastReadMessageId: meta?.lastReadMessageId ? String(meta.lastReadMessageId) : null,
        joinedAt: meta?.joinedAt ?? conv.createdAt,
        updatedAt: conv.updatedAt,
        createdAt: conv.createdAt,
    };
};

// Tạo tin nhắn, cập nhật Conversation bằng 2 updateOne tách biệt và broadcast Socket
export const createMessageAndBroadcast = async (conv, senderId, data, { incrementUnread = true } = {}) => {
    const message = await Message.create({
        conversation: conv._id,
        sender: senderId,
        ...data,
    });

    // Update 1a: xóa hiddenAt cho TẤT CẢ thành viên (tách riêng để tránh ConflictingUpdateOperators với $inc cùng path membersMeta)
    await Conversation.updateOne(
        { _id: conv._id, membersMeta: { $exists: true, $type: 'array' } },
        { $unset: { 'membersMeta.$[].hiddenAt': '' } }
    );

    // Update 1b: tăng unreadCount cho thành viên khác
    if (incrementUnread) {
        await Conversation.updateOne(
            { _id: conv._id, membersMeta: { $exists: true, $type: 'array' } },
            { $inc: { 'membersMeta.$[m].unreadCount': 1 } },
            { arrayFilters: [{ 'm.user': { $ne: senderId } }] }
        );
    }

    // Update 2 (có điều kiện thời gian): chống tin cũ ghi đè lastMessage mới hơn
    await Conversation.updateOne(
        {
            _id: conv._id,
            $or: [
                { 'lastMessage.createdAt': { $exists: false } },
                { 'lastMessage.createdAt': { $lte: message.createdAt } },
            ],
        },
        {
            $set: {
                lastMessage: {
                    sender: senderId,
                    type: message.type,
                    text: message.text,
                    fileName: message.attachment?.fileName,
                    createdAt: message.createdAt,
                },
            },
        }
    );

    const senderMap = await loadSenderMap([message]);
    const payload = serializeMessage(message, senderMap);

    // Đọc danh sách participants mới nhất để phát realtime
    const fresh = await Conversation.findById(conv._id).select('participants').lean();
    const recipients = fresh?.participants || conv.participants || [];
    recipients.forEach((p) =>
        emitToUser(p, 'message:new', { conversationId: String(conv._id), message: payload })
    );

    return payload;
};

// Dọn vật lý tin nhắn + file khi cả 2 bên trong direct chat đã xóa lịch sử
export const purgeDirectClearedMessages = async (convId) => {
    const conv = await Conversation.findById(convId).select('type participants membersMeta').lean();
    if (!conv || conv.type !== 'direct') return 0;

    const participantIds = conv.participants.map((p) => String(p));
    if (participantIds.length < 2) return 0;

    const clearedDates = participantIds.map((uid) => {
        const m = (conv.membersMeta || []).find((x) => String(x.user) === uid);
        return m?.clearedAt ? new Date(m.clearedAt) : null;
    });

    if (clearedDates.some((d) => !d)) return 0;

    const purgeCutoff = new Date(Math.min(...clearedDates.map((d) => d.getTime())));
    const toDelete = await Message.find({
        conversation: convId,
        createdAt: { $lte: purgeCutoff },
    })
        .select('_id attachment.key attachment.thumbnailKey')
        .lean();

    if (toDelete.length === 0) return 0;

    const storage = getStorage();
    for (const m of toDelete) {
        if (m.attachment?.key) await storage.delete(m.attachment.key).catch(() => {});
        if (m.attachment?.thumbnailKey) await storage.delete(m.attachment.thumbnailKey).catch(() => {});
    }

    const ids = toDelete.map((m) => m._id);
    await Message.deleteMany({ _id: { $in: ids } });
    return ids.length;
};
