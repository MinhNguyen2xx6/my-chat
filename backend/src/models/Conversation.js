import mongoose from 'mongoose';

const lastMessageSchema = new mongoose.Schema(
    {
        sender: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
        type: { type: String },
        text: { type: String },
        fileName: { type: String },
        createdAt: { type: Date },
    },
    { _id: false }
);

const memberMetaSchema = new mongoose.Schema(
    {
        user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
        joinedAt: { type: Date, default: Date.now },
        clearedAt: { type: Date },
        hiddenAt: { type: Date },
        unreadCount: { type: Number, default: 0, min: 0 },
        lastReadMessageId: { type: mongoose.Schema.Types.ObjectId, ref: 'Message' },
        lastReadAt: { type: Date },
        isPinned: { type: Boolean, default: false },
        pinnedAt: { type: Date },
        mutedUntil: { type: Date },
    },
    { _id: false }
);

const groupSchema = new mongoose.Schema(
    {
        name: { type: String, trim: true, maxlength: 100 },
        avatarKey: { type: String },
        createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
        admins: [{ type: mongoose.Schema.Types.ObjectId, ref: 'User' }],
        allowMemberInvite: { type: Boolean, default: false },
    },
    { _id: false }
);

const conversationSchema = new mongoose.Schema(
    {
        type: {
            type: String,
            enum: ['direct', 'group'],
            default: 'direct',
            index: true,
        },
        // Số lượng thành viên & trần 100 được enforce nguyên tử ở tầng Service
        participants: [{ type: mongoose.Schema.Types.ObjectId, ref: 'User' }],
        // Chỉ sử dụng cho direct chat ("idA_idB" đã sắp xếp)
        pairKey: { type: String },
        group: { type: groupSchema },
        membersMeta: { type: [memberMetaSchema], default: [] },
        lastMessage: { type: lastMessageSchema },
        // Chỉ cập nhật khi có tin nhắn mới (tránh đảo thứ tự hội thoại khi read/pin/mute/clear)
        lastMessageAt: { type: Date, default: null },
    },
    { timestamps: true }
);

conversationSchema.index({ participants: 1, lastMessageAt: -1, createdAt: -1 });
conversationSchema.index({ participants: 1, updatedAt: -1 });
conversationSchema.index(
    { pairKey: 1 },
    { unique: true, partialFilterExpression: { pairKey: { $type: 'string' } } }
);

const Conversation = mongoose.model('Conversation', conversationSchema);
export default Conversation;
