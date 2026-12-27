import mongoose from 'mongoose';

const attachmentSchema = new mongoose.Schema(
    {
        key: { type: String },
        fileName: { type: String, maxlength: 200 },
        mimeType: { type: String, maxlength: 120 },
        size: { type: Number, min: 0 },
        duration: { type: Number, min: 0 },
        waveform: { type: [Number], default: undefined },
        width: { type: Number, min: 0 },
        height: { type: Number, min: 0 },
        thumbnailKey: { type: String },
    },
    { _id: false }
);

const stickerSchema = new mongoose.Schema(
    {
        packId: { type: String, required: true },
        stickerId: { type: String, required: true },
    },
    { _id: false }
);

const locationSchema = new mongoose.Schema(
    {
        lat: { type: Number, required: true },
        lng: { type: Number, required: true },
        address: { type: String, maxlength: 300 },
    },
    { _id: false }
);

const callInfoSchema = new mongoose.Schema(
    {
        callId: { type: mongoose.Schema.Types.ObjectId, ref: 'CallLog' },
        mediaType: { type: String, enum: ['audio', 'video'], required: true },
        status: {
            type: String,
            enum: ['ended', 'missed', 'rejected', 'cancelled', 'busy'],
            required: true,
        },
        durationSec: { type: Number, default: 0, min: 0 },
    },
    { _id: false }
);

const systemActionSchema = new mongoose.Schema(
    {
        code: { type: String, required: true },
        actorId: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
        targetIds: [{ type: mongoose.Schema.Types.ObjectId, ref: 'User' }],
        meta: { type: mongoose.Schema.Types.Mixed },
    },
    { _id: false }
);

const messageSchema = new mongoose.Schema(
    {
        conversation: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'Conversation',
            required: true,
        },
        sender: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'User',
            required: true,
        },
        type: {
            type: String,
            enum: ['text', 'image', 'video', 'audio', 'file', 'sticker', 'location', 'call', 'system'],
            default: 'text',
        },
        text: { type: String, maxlength: 2000 },
        // Giữ lại chỉ để đọc dữ liệu ảnh legacy trước khi migrate sang attachment.key
        imageUrl: { type: String },
        attachment: { type: attachmentSchema },
        sticker: { type: stickerSchema },
        location: { type: locationSchema },
        callInfo: { type: callInfoSchema },
        systemAction: { type: systemActionSchema },
        clientMessageId: { type: String, maxlength: 100, trim: true },
        replyTo: { type: mongoose.Schema.Types.ObjectId, ref: 'Message' },
        isEdited: { type: Boolean, default: false },
        editedAt: { type: Date },
        isRecalled: { type: Boolean, default: false },
        recalledAt: { type: Date },
        reactions: {
            type: [
                {
                    _id: false,
                    user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
                    emoji: { type: String, required: true, maxlength: 16 },
                },
            ],
            default: [],
        },
    },
    { timestamps: true }
);

// Giữ nguyên index cốt lõi phục vụ phân trang chat và Keyset Pagination khi Backup
messageSchema.index({ conversation: 1, _id: -1 });
// Phục vụ kho Ảnh & Tệp trên ConversationInfoScreen
messageSchema.index({ conversation: 1, type: 1, _id: -1 });
// Phục vụ POST /api/files/sign tra cứu O(log N) không quét cả collection
messageSchema.index({ 'attachment.key': 1 }, { sparse: true });
messageSchema.index({ 'attachment.thumbnailKey': 1 }, { sparse: true });
// Idempotency key chống tạo tin trùng khi client retry sau timeout mạng
messageSchema.index(
    { conversation: 1, sender: 1, clientMessageId: 1 },
    {
        unique: true,
        name: 'msg_client_idempotency_unique',
        partialFilterExpression: { clientMessageId: { $type: 'string' } },
    }
);

const Message = mongoose.model('Message', messageSchema);
export default Message;
