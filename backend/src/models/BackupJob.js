import mongoose from 'mongoose';

const backupJobSchema = new mongoose.Schema(
    {
        userId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'User',
            required: true,
        },
        provider: {
            type: String,
            enum: ['google_drive', 'local'],
            required: true,
        },
        direction: {
            type: String,
            enum: ['backup', 'restore'],
            required: true,
        },
        status: {
            type: String,
            enum: ['queued', 'running', 'completed', 'failed', 'cancelled'],
            default: 'queued',
            index: true,
        },
        stage: { type: String, default: 'queued' },
        progress: { type: Number, default: 0, min: 0, max: 100 },
        cancelRequested: { type: Boolean, default: false },
        cutoffAt: { type: Date },
        lastHeartbeatAt: { type: Date },
        options: {
            includeMedia: { type: Boolean, default: false },
            encrypted: { type: Boolean, default: false },
            restoreMedia: { type: Boolean, default: true },
            conversationIds: [{ type: mongoose.Schema.Types.ObjectId }],
        },
        uploadSession: {
            sessionUri: { type: String },
        },
        remoteFile: {
            fileId: { type: String },
            fileName: { type: String },
            sizeBytes: { type: Number },
            checksumSha256: { type: String },
        },
        localFilePath: { type: String, select: false },
        localFileName: { type: String },
        localExpiresAt: { type: Date },
        stats: {
            conversationCount: { type: Number, default: 0 },
            messageCount: { type: Number, default: 0 },
            mediaCount: { type: Number, default: 0 },
            skippedMediaCount: { type: Number, default: 0 },
            restoredConversations: { type: Number, default: 0 },
            restoredMessages: { type: Number, default: 0 },
            skippedDuplicates: { type: Number, default: 0 },
            restoredMedia: { type: Number, default: 0 },
            rejectedConversations: { type: Number, default: 0 },
        },
        warnings: {
            type: [
                {
                    _id: false,
                    code: String,
                    messageId: String,
                    path: String,
                    reason: String,
                },
            ],
            default: [],
        },
        errorCode: { type: String },
        errorMessage: { type: String },
        startedAt: { type: Date },
        completedAt: { type: Date },
    },
    { timestamps: true }
);

// Atomic Concurrency Lock: mỗi user chỉ chạy tối đa 1 job queued/running cùng lúc
backupJobSchema.index(
    { userId: 1 },
    {
        name: 'backup_job_active_lock',
        unique: true,
        partialFilterExpression: { status: { $in: ['queued', 'running'] } },
    }
);
backupJobSchema.index({ userId: 1, createdAt: -1 });

const BackupJob = mongoose.model('BackupJob', backupJobSchema);
export default BackupJob;
