import mongoose from 'mongoose';

const userSchema = new mongoose.Schema({
    username: {
        type: String,
        required: true,
        unique: true,
        trim: true,
        lowercase: true
    },
    hashedPassword: {
        type: String,
        required: true
    },
    email: {
        type: String,
        required: true,
        unique: true,
        trim: true,
        lowercase: true
    },
    displayName: {
        type: String,
        required: true,
        trim: true
    },
    avatarUrl: {
        type: String //Link CDN de hien thi avt (hoac tu dong tinh tu avatarKey)
    },
    avatarKey: {
        type: String //Khoa luu tru trong StorageService (vd avatars/<hex>.jpg)
    },
    avatarId: {
        type: String //Cloudinary public_id de xoa hinh di
    },
    fcmTokens: {
        type: [
            {
                _id: false,
                token: { type: String, required: true },
                platform: { type: String, enum: ['android', 'ios', 'web'], default: 'android' },
                updatedAt: { type: Date, default: Date.now },
            },
        ],
        default: [],
        select: false,
    },
    blockedUsers: {
        type: [{ type: mongoose.Schema.Types.ObjectId, ref: 'User' }],
        default: [],
    },
    bio: {
        type: String,
        maxLength: 500, // Gioi han do dai bio la 500 ky tu
    },
    phone: {
        type: String,
        trim: true,
    },
    qrCode: {
        type: String,
        unique: true,
        sparse: true, //Tu dong sinh cho ca tai khoan cu lan moi
        trim: true,
        uppercase: true,
    },
    lastSeenAt: {
        type: Date, //Lan cuoi online, dung de hien "Hoat dong X phut truoc"
    },
    //Quen mat khau bang OTP: luu ban hash cua ma + han + so lan nhap sai
    resetOtp: {
        type: String,
        select: false,
    },
    resetOtpExpires: {
        type: Date,
        select: false,
    },
    resetOtpAttempts: {
        type: Number,
        default: 0,
        select: false,
    },
    resetOtpLastSentAt: {
        type: Date,
        select: false,
    },
    resetOtpSendCount: {
        type: Number,
        default: 0,
        select: false,
    },
    resetOtpWindowStart: {
        type: Date,
        select: false,
    },
},
{
    timestamps: true //Tao createdAt va updatedAt tu dong
});

userSchema.index(
    { phone: 1 },
    {
        unique: true,
        name: 'user_phone_partial_unique',
        partialFilterExpression: { phone: { $type: 'string', $gt: '' } },
    }
);

const User = mongoose.model('User', userSchema);
export default User;