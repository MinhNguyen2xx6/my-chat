import express from 'express';
import { serveSignedFile, signFileKeys } from '../controllers/fileController.js';
import { protectedRoute } from '../middlewares/authMiddleware.js';

const router = express.Router();

// Gia hạn Signed URL cho các key (cần đăng nhập + kiểm tra thành viên)
router.post('/sign', protectedRoute, signFileKeys);

// Phục vụ tệp qua Signed URL (được xác minh HMAC + expiry)
router.get('/:category/:filename', serveSignedFile);

export default router;
