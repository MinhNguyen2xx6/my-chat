import dns from 'node:dns';
dns.setServers(['8.8.8.8', '8.8.4.4']);
import dotenv from 'dotenv';
import http from 'http';
import app from './app.js';
import { connectDB } from './libs/db.js';
import { initSocket } from './socket/index.js';
import { startBackupSweeper } from './libs/backup/sweeper.js';

dotenv.config();

const PORT = process.env.PORT || 5001;

// Socket.IO dùng chung cổng với Express
const httpServer = http.createServer(app);
initSocket(httpServer);

connectDB().then(() => {
    startBackupSweeper();
    httpServer.listen(PORT, () => {
        console.log(`server bắt đầu trên cổng ${PORT}`);
    });
});
