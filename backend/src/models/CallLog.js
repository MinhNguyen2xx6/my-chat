import mongoose from 'mongoose';

const callLogSchema = new mongoose.Schema(
    {
        conversation: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'Conversation',
            required: true,
            index: true,
        },
        caller: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'User',
            required: true,
        },
        callee: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'User',
            required: true,
        },
        mediaType: {
            type: String,
            enum: ['audio', 'video'],
            required: true,
        },
        status: {
            type: String,
            enum: ['ringing', 'ongoing', 'ended', 'missed', 'rejected', 'cancelled', 'busy'],
            default: 'ringing',
        },
        startedAt: { type: Date, default: Date.now },
        answeredAt: { type: Date },
        endedAt: { type: Date },
        durationSec: { type: Number, default: 0, min: 0 },
    },
    { timestamps: true }
);

callLogSchema.index({ caller: 1, _id: -1 });
callLogSchema.index({ callee: 1, _id: -1 });
callLogSchema.index({ caller: 1, startedAt: -1 });
callLogSchema.index({ callee: 1, startedAt: -1 });

const CallLog = mongoose.model('CallLog', callLogSchema);
export default CallLog;
