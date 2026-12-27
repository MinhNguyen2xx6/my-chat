import dns from 'node:dns';
// Mặc định giữ DNS hệ thống (không phá vỡ DNS nội bộ Docker/K8s); chỉ bật DNS công khai khi USE_PUBLIC_DNS=true
if (process.env.USE_PUBLIC_DNS === 'true') {
    dns.setServers(['8.8.8.8', '8.8.4.4']);
}
import dotenv from 'dotenv';
import http from 'http';
import mongoose from 'mongoose';
import app from './app.js';
import { connectDB } from './libs/db.js';
import { initSocket } from './socket/index.js';
import { startBackupSweeper } from './libs/backup/sweeper.js';

dotenv.config();

const PORT = process.env.PORT || 5001;

// Socket.IO dùng chung cổng với Express
const httpServer = http.createServer(app);
const io = initSocket(httpServer);

let isShuttingDown = false;
const gracefulShutdown = (signal) => {
    if (isShuttingDown) return;
    isShuttingDown = true;
    console.log(`[server] Nhận tín hiệu ${signal}, đang đóng kết nối an toàn...`);

    const forceTimer = setTimeout(() => {
        console.error('[server] Quá thời gian graceful shutdown (10s), buộc thoát');
        process.exit(1);
    }, 10_000);
    forceTimer.unref();

    io.close(() => {
        httpServer.close(async () => {
            try {
                await mongoose.connection.close(false);
                console.log('[server] Đã đóng HTTP, Socket.IO và MongoDB sạch sẽ');
                process.exit(0);
            } catch (err) {
                console.error('[server] Lỗi khi đóng MongoDB:', err);
                process.exit(1);
            }
        });
    });
};

process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));

connectDB().then(() => {
    startBackupSweeper();
    httpServer.listen(PORT, () => {
        console.log(`server bắt đầu trên cổng ${PORT}`);
    });
});
