import express from 'express';
import { protectedRoute } from '../middlewares/authMiddleware.js';
import { uploadBackupFile } from '../middlewares/upload.js';
import {
    getGoogleDriveStatus,
    getGoogleDriveAuthUrl,
    googleDriveCallback,
    connectGoogleDriveSdk,
    disconnectGoogleDrive,
    listGoogleDriveFiles,
    deleteGoogleDriveFile,
    startBackup,
    downloadLocalBackup,
    startRestoreFromDrive,
    startRestoreFromLocal,
    cancelBackupJob,
    getActiveBackupJob,
    listBackupJobs,
    getBackupJob,
} from '../controllers/backupController.js';

const router = express.Router();

// Callback OAuth là public (đã xác thực bằng state ký HMAC)
router.get('/google-drive/callback', googleDriveCallback);

// Mọi route bên dưới yêu cầu JWT
router.use(protectedRoute);

router.get('/google-drive/status', getGoogleDriveStatus);
router.get('/google-drive/auth-url', getGoogleDriveAuthUrl);
router.post('/google-drive/connect', connectGoogleDriveSdk);
router.delete('/google-drive', disconnectGoogleDrive);
router.get('/google-drive/files', listGoogleDriveFiles);
router.delete('/google-drive/files/:fileId', deleteGoogleDriveFile);

router.post('/run', startBackup);
router.get('/local/:jobId/download', downloadLocalBackup);
router.post('/restore/google-drive', startRestoreFromDrive);
router.post('/restore/local', uploadBackupFile, startRestoreFromLocal);

router.get('/jobs/active', getActiveBackupJob);
router.get('/jobs', listBackupJobs);
router.get('/jobs/:jobId', getBackupJob);
router.post('/jobs/:jobId/cancel', cancelBackupJob);

export default router;
