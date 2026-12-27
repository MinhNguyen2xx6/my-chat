import User from '../models/User.js';
import Conversation from '../models/Conversation.js';
import Message from '../models/Message.js';
import { getStorage, isValidStorageKey } from './storage/index.js';
import { resolveSticker } from './stickerCatalog.js';
import { emitToUser, isOnline } from '../socket/io.js';
import { sendNewMessagePush } from './push.js';

export const USER_PUBLIC_FIELDS = 'displayName username avatarUrl avatarKey lastSeenAt';

export const areUsersBlocked = async (a, b) => {
    const blocked = await User.exists({
        $or: [
            { _id: a, blockedUsers: b },
            { _id: b, blockedUsers: a },
        ],
    });
    return !!blocked;
};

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

export const serializeMessage = (doc, senderMap = null, replyMap = null) => {
    const raw = typeof doc.toObject === 'function' ? doc.toObject() : { ...doc };
    const senderId = String(raw.sender);
    const out = {
        _id: String(raw._id),
        conversation: String(raw.conversation),
        sender: senderId, // Luôn giữ chuỗi ObjectId để tương thích MessageBubble & MMKV Mobile
        type: raw.type,
        isEdited: Boolean(raw.isEdited),
        ...(raw.editedAt ? { editedAt: raw.editedAt } : {}),
        isRecalled: Boolean(raw.isRecalled),
        ...(raw.recalledAt ? { recalledAt: raw.recalledAt } : {}),
        reactions: (raw.reactions || []).map((r) => ({
            user: String(r.user),
            emoji: r.emoji,
        })),
        createdAt: raw.createdAt,
        updatedAt: raw.updatedAt,
    };

    if (senderMap) {
        out.senderInfo = formatUserBrief(senderMap.get(senderId), senderId);
    }

    if (raw.replyTo) {
        const replyId = String(raw.replyTo);
        out.replyTo = replyId;
        if (replyMap && replyMap.has(replyId)) {
            const rm = replyMap.get(replyId);
            out.replyToInfo = {
                _id: String(rm._id),
                sender: String(rm.sender),
                type: rm.type,
                isRecalled: Boolean(rm.isRecalled),
                text: rm.isRecalled ? undefined : rm.text,
                fileName: rm.isRecalled ? undefined : rm.attachment?.fileName,
            };
        }
    }

    // Tin nhắn đã thu hồi không trả lại nội dung gốc hay media
    if (raw.isRecalled) {
        return out;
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

export const loadReplyMap = async (messages) => {
    const ids = [...new Set(messages.map((m) => (m.replyTo ? String(m.replyTo) : null)).filter(Boolean))];
    if (ids.length === 0) return new Map();
    const docs = await Message.find({ _id: { $in: ids } })
        .select('_id sender type text isRecalled attachment.fileName')
        .lean();
    return new Map(docs.map((d) => [String(d._id), d]));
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
        isPinned: Boolean(meta?.isPinned),
        pinnedAt: meta?.pinnedAt ?? null,
        mutedUntil: meta?.mutedUntil ?? null,
        joinedAt: meta?.joinedAt ?? conv.createdAt,
        updatedAt: conv.updatedAt,
        createdAt: conv.createdAt,
    };
};

const previewForMessage = (msg) => {
    if (msg.text) return msg.text;
    switch (msg.type) {
        case 'image':
            return 'Đã gửi một hình ảnh';
        case 'video':
            return 'Đã gửi một video';
        case 'audio':
            return 'Đã gửi tin nhắn thoại';
        case 'file':
            return `Đã gửi tệp: ${msg.attachment?.fileName || 'tệp đính kèm'}`;
        case 'sticker':
            return 'Đã gửi một sticker';
        case 'location':
            return 'Đã chia sẻ vị trí';
        default:
            return 'Tin nhắn mới';
    }
};

// Tạo tin nhắn (hỗ trợ idempotency key clientMessageId chống tin trùng khi retry),
// cập nhật Conversation bằng 2 updateOne tách biệt, broadcast Socket & đẩy FCM cho người offline
export const createMessageAndBroadcast = async (conv, senderId, data, { incrementUnread = true } = {}) => {
    let message;
    try {
        message = await Message.create({
            conversation: conv._id,
            sender: senderId,
            ...data,
        });
    } catch (error) {
        if (error?.code === 11000 && data?.clientMessageId) {
            const existing = await Message.findOne({
                conversation: conv._id,
                sender: senderId,
                clientMessageId: data.clientMessageId,
            }).lean();
            if (existing) {
                const [senderMap, replyMap] = await Promise.all([
                    loadSenderMap([existing]),
                    loadReplyMap([existing]),
                ]);
                return serializeMessage(existing, senderMap, replyMap);
            }
        }
        throw error;
    }

    // Update 1 (luôn chạy, timestamps: false để không đảo thứ tự hội thoại):
    // tăng unreadCount cho thành viên khác + xóa hiddenAt cho TẤT CẢ (kể cả sender)
    const update1 = {
        $unset: { 'membersMeta.$[].hiddenAt': '' },
    };
    const update1Opts = { timestamps: false };
    if (incrementUnread) {
        update1.$inc = { 'membersMeta.$[m].unreadCount': 1 };
        update1Opts.arrayFilters = [{ 'm.user': { $ne: senderId } }];
    }
    await Conversation.updateOne({ _id: conv._id }, update1, update1Opts);

    // Update 2 (có điều kiện thời gian): chống tin cũ ghi đè lastMessage mới hơn & cập nhật lastMessageAt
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
                lastMessageAt: message.createdAt,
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

    const [senderMap, replyMap] = await Promise.all([
        loadSenderMap([message]),
        loadReplyMap([message]),
    ]);
    const payload = serializeMessage(message, senderMap, replyMap);

    const fresh = await Conversation.findById(conv._id).select('participants membersMeta').lean();
    const recipients = fresh?.participants || conv.participants || [];
    recipients.forEach((p) =>
        emitToUser(p, 'message:new', { conversationId: String(conv._id), message: payload })
    );

    // Gửi FCM push cho các thành viên đang offline & không tắt thông báo (trừ system/call)
    if (incrementUnread && !['system', 'call'].includes(message.type)) {
        const now = Date.now();
        const senderName = payload.senderInfo?.displayName || 'Tin nhắn mới';
        const preview = previewForMessage(message);
        const pushPromises = [];
        for (const p of recipients) {
            if (String(p) === String(senderId)) continue;
            if (isOnline(p)) continue;
            const meta = getMemberMeta(fresh, p);
            if (meta?.mutedUntil && new Date(meta.mutedUntil).getTime() > now) continue;
            pushPromises.push(
                sendNewMessagePush(p, {
                    conversationId: String(conv._id),
                    messageId: String(message._id),
                    senderName,
                    type: message.type,
                    preview,
                }).catch(() => {})
            );
        }
        if (pushPromises.length > 0) {
            await Promise.all(pushPromises);
        }
    }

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
