import mongoose from 'mongoose';

const sessionSchema = new mongoose.Schema(
    {
        userId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'User',
            required: true,
            index: true,
        },
        // Lưu bản băm SHA-256 của refresh token (không lưu plaintext trong DB)
        refreshTokenHash: {
            type: String,
            unique: true,
            sparse: true,
        },
        // Grace window (45s) cho refresh token cũ khi client rớt mạng lúc nhận response
        previousRefreshTokenHash: {
            type: String,
            index: true,
            sparse: true,
        },
        graceUntil: {
            type: Date,
        },
        // Giữ lại optional/sparse để tương thích session cũ trước khi hết hạn 14 ngày
        refreshToken: {
            type: String,
            unique: true,
            sparse: true,
        },
        deviceName: { type: String, maxlength: 120 },
        ipAddress: { type: String, maxlength: 64 },
        userAgent: { type: String, maxlength: 300 },
        lastUsedAt: { type: Date, default: Date.now },
        expiresAt: {
            type: Date,
            required: true,
        },
    },
    {
        timestamps: true,
    }
);

// Tự động xóa session khi hết hạn
sessionSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export default mongoose.model('Session', sessionSchema);
