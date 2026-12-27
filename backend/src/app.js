import express from 'express';
import cors from 'cors';
import cookieParser from 'cookie-parser';
import helmet from 'helmet';
import { rateLimit } from 'express-rate-limit';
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
import { metricsMiddleware, renderPrometheusMetrics } from './libs/metrics.js';
import { openApiSpec, renderSwaggerHtml } from './libs/openapi.js';

export const createApp = () => {
    const app = express();
    app.set('trust proxy', 1);

    // HTTP Security Headers (cho phép ảnh/media cross-origin với Mobile/Web)
    app.use(
        helmet({
            crossOriginResourcePolicy: { policy: 'cross-origin' },
            contentSecurityPolicy: false,
        })
    );

    app.use(metricsMiddleware);
    app.use(express.json({ limit: '1mb' }));
    app.use(cookieParser());
    app.use(cors({ origin: process.env.CLIENT_URL || true, credentials: true }));

    // Rate limiting (tự skip trong test trừ khi gửi header x-test-rate-limit: 1)
    const skipRateLimit = (req) =>
        process.env.NODE_ENV === 'test' && req.headers['x-test-rate-limit'] !== '1';

    const authLimiter = rateLimit({
        windowMs: 60 * 1000,
        max: 25,
        standardHeaders: true,
        legacyHeaders: false,
        skip: skipRateLimit,
        message: { message: 'Quá nhiều yêu cầu xác thực, vui lòng thử lại sau 1 phút' },
    });

    const apiLimiter = rateLimit({
        windowMs: 60 * 1000,
        max: 300,
        standardHeaders: true,
        legacyHeaders: false,
        skip: skipRateLimit,
        message: { message: 'Quá nhiều yêu cầu, vui lòng thử lại sau giây lát' },
    });

    // Public system routes
    app.get('/health', (req, res) => res.status(200).json({ ok: true }));
    app.get('/metrics', (req, res) => {
        res.setHeader('Content-Type', 'text/plain; version=0.0.4; charset=utf-8');
        res.status(200).send(renderPrometheusMetrics());
    });

    // OpenAPI / Swagger UI (bật ở Staging/Development hoặc khi ENABLE_API_DOCS=true)
    if (process.env.NODE_ENV !== 'production' || process.env.ENABLE_API_DOCS === 'true') {
        app.get('/api/docs/openapi.json', (req, res) => res.status(200).json(openApiSpec));
        app.get('/api/docs', (req, res) => {
            res.setHeader('Content-Type', 'text/html; charset=utf-8');
            res.status(200).send(renderSwaggerHtml());
        });
    }

    app.use('/api', apiLimiter);
    app.use('/api/auth', authLimiter, authRoute);
    app.get('/api/stickers', (req, res) => res.status(200).json({ packs: listStickerPacks() }));

    // File route: GET /:category/:filename xác minh HMAC Signed URL; POST /sign yêu cầu JWT
    app.use('/api/files', fileRoute);

    // Backup route: /google-drive/callback public (state ký HMAC); còn lại yêu cầu JWT
    app.use('/api/backups', backupRoute);

    // Fallback read-only CHỈ cho ảnh phẳng legacy /uploads/<32-hex>.<ext> trước khi chạy migrate-media-keys.js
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

    // Private routes
    app.use(protectedRoute);
    app.use('/api/users', userRoute);
    app.use('/api/friends', friendRoute);
    app.use('/api/conversations', conversationRoute);
    app.use('/api/calls', callRoute);

    return app;
};

const app = createApp();
export default app;
