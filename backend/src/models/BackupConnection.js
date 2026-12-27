import mongoose from 'mongoose';

const encryptedCredentialsSchema = new mongoose.Schema(
    {
        keyVersion: { type: String, required: true, default: 'v1' },
        iv: { type: String, required: true },
        authTag: { type: String, required: true },
        ciphertext: { type: String, required: true },
    },
    { _id: false }
);

const backupConnectionSchema = new mongoose.Schema(
    {
        userId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'User',
            required: true,
        },
        provider: {
            type: String,
            enum: ['google_drive'],
            required: true,
        },
        status: {
            type: String,
            enum: ['connected', 'revoked', 'error'],
            default: 'connected',
        },
        accountLabel: { type: String, trim: true },
        encryptedCredentials: {
            type: encryptedCredentialsSchema,
            select: false,
        },
        lastBackupAt: { type: Date },
    },
    { timestamps: true }
);

backupConnectionSchema.index({ userId: 1, provider: 1 }, { unique: true });

const BackupConnection = mongoose.model('BackupConnection', backupConnectionSchema);
export default BackupConnection;
