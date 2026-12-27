import http from 'http';
import fs from 'fs';
import fsp from 'fs/promises';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import mongoose from 'mongoose';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcrypt';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { io as ioClient } from 'socket.io-client';
import { createApp } from '../src/app.js';
import { initSocket } from '../src/socket/index.js';
import { resetOnlineState } from '../src/socket/io.js';
import { resetCallManager } from '../src/socket/callHandlers.js';
import { resetStorageToLocal } from '../src/libs/storage/index.js';
import User from '../src/models/User.js';
import Friendship from '../src/models/Friendship.js';
import Conversation from '../src/models/Conversation.js';
import Message from '../src/models/Message.js';
import BackupJob from '../src/models/BackupJob.js';
import BackupConnection from '../src/models/BackupConnection.js';
import CallLog from '../src/models/CallLog.js';

let mongod = null;
let tempRoot = null;

export const setupTestEnv = async () => {
    process.env.NODE_ENV = 'test';
    process.env.ACCESS_TOKEN_SECRET = 'test-access-token-secret-123456';
    process.env.FILE_SIGNING_SECRET = 'test-file-signing-secret-separate-987654';
    process.env.BACKUP_MASTER_KEY = crypto.randomBytes(32).toString('hex');
    process.env.BACKUP_HMAC_KEY = crypto.randomBytes(32).toString('hex');
    process.env.BACKUP_HMAC_ACTIVE_KEY_ID = 'v1';

    tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'mychat-test-'));
    const uploadsDir = path.join(tempRoot, 'uploads');
    const backupDir = path.join(tempRoot, 'backups');
    fs.mkdirSync(uploadsDir, { recursive: true });
    fs.mkdirSync(backupDir, { recursive: true });
    process.env.UPLOADS_DIR = uploadsDir;
    process.env.BACKUP_TEMP_DIR = backupDir;
    resetStorageToLocal(uploadsDir);

    const mongoCacheDir = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../.cache/mongodb-binaries');
    fs.mkdirSync(mongoCacheDir, { recursive: true });
    mongod = await MongoMemoryServer.create({
        binary: {
            version: '8.0.4',
            downloadDir: mongoCacheDir,
        },
    });
    await mongoose.connect(mongod.getUri());
    await Promise.all([
        Conversation.syncIndexes(),
        Message.syncIndexes(),
        BackupJob.syncIndexes(),
        BackupConnection.syncIndexes(),
        CallLog.syncIndexes(),
    ]);

    return { tempRoot, uploadsDir, backupDir };
};

export const teardownTestEnv = async () => {
    resetCallManager();
    resetOnlineState();
    await mongoose.disconnect();
    if (mongod) {
        await mongod.stop();
        mongod = null;
    }
    if (tempRoot) {
        await fsp.rm(tempRoot, { recursive: true, force: true }).catch(() => {});
        tempRoot = null;
    }
};

export const clearDatabase = async () => {
    resetCallManager();
    const collections = mongoose.connection.collections;
    for (const key of Object.keys(collections)) {
        await collections[key].deleteMany({});
    }
};

let userCounter = 0;
export const createUserAndToken = async (label = 'user') => {
    userCounter++;
    const uname = `${label}_${userCounter}_${crypto.randomBytes(2).toString('hex')}`.toLowerCase();
    const hashedPassword = await bcrypt.hash('password123', 4);
    const user = await User.create({
        username: uname,
        email: `${uname}@example.com`,
        displayName: `User ${label} ${userCounter}`,
        hashedPassword,
    });
    const token = jwt.sign({ userId: String(user._id) }, process.env.ACCESS_TOKEN_SECRET, {
        expiresIn: '1h',
    });
    return { user, token, authHeader: `Bearer ${token}` };
};

export const makeFriends = async (userA, userB) => {
    await Friendship.create({
        requester: userA._id,
        recipient: userB._id,
        status: 'accepted',
    });
};

export const startTestServer = async () => {
    const app = createApp();
    const server = http.createServer(app);
    const io = initSocket(server);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    return {
        app,
        server,
        io,
        port,
        close: async () => {
            await new Promise((resolve) => io.close(() => resolve()));
            await new Promise((resolve) => server.close(() => resolve()));
        },
    };
};

export const connectTestSocket = (port, token) =>
    new Promise((resolve, reject) => {
        const socket = ioClient(`http://127.0.0.1:${port}`, {
            auth: { token },
            transports: ['websocket'],
            reconnection: false,
        });
        socket.once('connect', () => resolve(socket));
        socket.once('connect_error', reject);
    });

export const waitForEvent = (socket, event, timeoutMs = 4000) =>
    new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            socket.off(event, handler);
            reject(new Error(`Timeout waiting for event ${event}`));
        }, timeoutMs);
        const handler = (data) => {
            clearTimeout(timer);
            resolve(data);
        };
        socket.once(event, handler);
    });

// Các buffer chuẩn magic bytes để test thực tế file-type
export const FIXTURES = {
    // 1x1 PNG hợp lệ
    png: Buffer.from(
        '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
        'hex'
    ),
    // PDF hợp lệ
    pdf: Buffer.from('%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n', 'utf8'),
    // MP4 / M4A container (voice note Android thường trả video/mp4 với ftyp isom/mp42)
    mp4Voice: Buffer.concat([
        Buffer.from([0x00, 0x00, 0x00, 0x18]),
        Buffer.from('ftypmp42', 'ascii'),
        Buffer.from([0x00, 0x00, 0x00, 0x00]),
        Buffer.from('mp42isom', 'ascii'),
        Buffer.alloc(32, 0),
    ]),
    // WebM EBML container (audio-only WebM trả video/webm)
    webmAudio: Buffer.concat([
        Buffer.from('1a45dfa39f4286810142f7810142f2810442f381084282847765626d4287810242858102', 'hex'),
        Buffer.alloc(32, 0),
    ]),
    // HTML nguy hiểm (phải bị chặn!)
    html: Buffer.from('<!DOCTYPE html><html><script>alert(1)</script></html>', 'utf8'),
    // TXT UTF-8 hợp lệ
    txt: Buffer.from('Xin chào MyChat - báo cáo kiểm thử UTF-8\n', 'utf8'),
};
