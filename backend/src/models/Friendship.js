import mongoose from 'mongoose';

const friendshipSchema = new mongoose.Schema(
    {
        requester: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'User',
            required: true,
        },
        recipient: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'User',
            required: true,
        },
        status: {
            type: String,
            enum: ['pending', 'accepted'],
            default: 'pending',
        },
        // Khóa vô hướng ("minId_maxId") chống race condition gửi lời mời chéo A->B và B->A cùng lúc
        pairKey: {
            type: String,
        },
    },
    { timestamps: true }
);

// Mot cap (nguoi gui, nguoi nhan) chi co 1 ban ghi
friendshipSchema.index({ requester: 1, recipient: 1 }, { unique: true });
friendshipSchema.index(
    { pairKey: 1 },
    { unique: true, partialFilterExpression: { pairKey: { $type: 'string' } } }
);
friendshipSchema.index({ recipient: 1, status: 1 });

const Friendship = mongoose.model('Friendship', friendshipSchema);
export default Friendship;
