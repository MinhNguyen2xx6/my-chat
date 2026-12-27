import express from 'express';
import {
    signUp,
    signIn,
    signOut,
    refreshToken,
    listSessions,
    revokeSession,
} from '../controllers/authController.js';
import { forgotPassword, resetPassword } from '../controllers/passwordController.js';
import { protectedRoute } from '../middlewares/authMiddleware.js';

const router = express.Router();

router.post('/signup', signUp);
router.post('/signin', signIn);
router.post('/signout', signOut);
router.post('/refresh', refreshToken);

// Quên mật khẩu
router.post('/forgot-password', forgotPassword);
router.post('/reset-password', resetPassword);

// Quản lý phiên đăng nhập theo thiết bị (yêu cầu Bearer JWT)
router.get('/sessions', protectedRoute, listSessions);
router.delete('/sessions/:sessionId', protectedRoute, revokeSession);

export default router;
