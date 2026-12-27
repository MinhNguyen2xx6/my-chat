import express from 'express';
import {
    authMe,
    updateProfile,
    updateAvatar,
    changePassword,
    listBlockedUsers,
    blockUser,
    unblockUser,
    searchUsers,
    getMyQrCode,
    findUserByQr,
    scanQrFromImage,
    registerFcmToken,
    unregisterFcmToken,
} from '../controllers/userController.js';
import { uploadImage } from '../middlewares/upload.js';

const router = express.Router();

router.get('/me', authMe);
router.patch('/me', updateProfile);
router.post('/me/avatar', uploadImage, updateAvatar);
router.patch('/me/password', changePassword);

router.get('/me/blocked', listBlockedUsers);
router.post('/me/blocked/:userId', blockUser);
router.delete('/me/blocked/:userId', unblockUser);

router.post('/me/fcm-token', registerFcmToken);
router.delete('/me/fcm-token', unregisterFcmToken);
router.get('/me/qr', getMyQrCode);
router.get('/by-qr', findUserByQr);
router.post('/scan-qr-image', uploadImage, scanQrFromImage);
router.get('/search', searchUsers);

export default router;
