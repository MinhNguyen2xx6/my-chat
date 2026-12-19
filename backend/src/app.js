import express from 'express';
import cors from 'cors';
import cookieParser from 'cookie-parser';
import path from 'path';
import authRoute from './routes/authRoute.js';
import userRoute from './routes/userRoute.js';
import friendRoute from './routes/friendRoute.js';
import conversationRoute from './routes/conversationRoute.js';
import fileRoute from './routes/fileRoute.js';
import callRoute from './routes/callRoute.js';
import backupRoute from './routes/backupRoute.js';
import { protectedRoute } from './middlewares/authMiddleware.js';
import { getStorage } from './libs/storage/index.js';
import { listStickerPacks } from './libs/stickerCatalog.js';

export const createApp = () => {
    const app = express();

    // middlewares
    app.use(express.json());
    app.use(cookieParser());
    app.use(cors({ origin: process.env.CLIENT_URL || true, credentials: true }));

    // public routes
    app.use('/api/auth', authRoute);
    app.get('/health', (req, res) => res.status(200).json({ ok: true }));
    app.get('/api/stickers', (req, res) => res.status(200).json({ packs: listStickerPacks() }));

    // File route: GET /:category/:filename xác minh HMAC Signed URL; POST /sign yêu cầu JWT
    app.use('/api/files', fileRoute);

    // Backup route: /google-drive/callback public (state ký HMAC); còn lại yêu cầu JWT
    app.use('/api/backups', backupRoute);

    // Fallback read-only CHỈ cho ảnh phẳng legacy /uploads/<32-hex>.<ext> trước khi chạy migrate-media-keys.js
    // Tuyệt đối không mở thư mục con (images/, files/, videos/, audios/, avatars/) qua static route
    app.get('/uploads/:filename', (req, res) => {
        const { filename } = req.params;
        if (!/^[a-f0-9]{32}\.(jpg|jpeg|png|webp|gif)$/i.test(filename)) {
            return res.status(404).json({ message: 'Không tìm thấy tệp' });
        }
        const rootDir = getStorage().getRootDir();
        const filePath = path.resolve(rootDir, filename);
        if (!filePath.startsWith(`${rootDir}${path.sep}`)) {
            return res.status(403).end();
        }
        res.setHeader('X-Content-Type-Options', 'nosniff');
        return res.sendFile(filePath, (err) => {
            if (err && !res.headersSent) {
                res.status(404).json({ message: 'Không tìm thấy tệp' });
            }
        });
    });

    // private routes
    app.use(protectedRoute);
    app.use('/api/users', userRoute);
    app.use('/api/friends', friendRoute);
    app.use('/api/conversations', conversationRoute);
    app.use('/api/calls', callRoute);

    return app;
};

const app = createApp();
export default app;
