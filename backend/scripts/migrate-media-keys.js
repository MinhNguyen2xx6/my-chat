/**
 * Di chuyển media cũ từ /uploads/<flat-file> sang StorageService chuẩn hóa (images/<file>, avatars/<file>).
 * LƯU Ý RUNBOOK K8S: Copy toàn bộ dữ liệu /uploads hiện có vào PVC (chat-backend-uploads-pvc)
 * TRƯỚC KHI bật mount PVC mới rồi mới chạy script này!
 */
import dotenv from 'dotenv';
import path from 'path';
import fsp from 'fs/promises';
import mongoose from 'mongoose';
import Message from '../src/models/Message.js';
import User from '../src/models/User.js';
import { getStorage } from '../src/libs/storage/index.js';

dotenv.config();

const FLAT_UPLOAD_RE = /^\/uploads\/([a-f0-9]{32}\.(jpg|jpeg|png|webp|gif))$/i;

const moveFlatFile = async (rootDir, filename, targetCategory) => {
    const src = path.resolve(rootDir, filename);
    const key = `${targetCategory}/${filename.toLowerCase()}`;
    const dest = path.resolve(rootDir, key);
    await fsp.mkdir(path.dirname(dest), { recursive: true });

    let size = 0;
    try {
        const st = await fsp.stat(src);
        size = st.size;
        try {
            await fsp.rename(src, dest);
        } catch (err) {
            if (err.code !== 'EXDEV') throw err;
            await fsp.copyFile(src, dest);
            await fsp.unlink(src).catch(() => {});
        }
        return { key, size };
    } catch {
        // Kiểm tra xem đã được chuyển trước đó chưa
        try {
            const st = await fsp.stat(dest);
            return { key, size: st.size };
        } catch {
            return null;
        }
    }
};

const mimeFromExt = (ext) => {
    const e = ext.toLowerCase();
    if (e === 'png') return 'image/png';
    if (e === 'webp') return 'image/webp';
    if (e === 'gif') return 'image/gif';
    return 'image/jpeg';
};

const run = async () => {
    await mongoose.connect(process.env.MONGODB_CONNECTION_STRING);
    const rootDir = getStorage().getRootDir();
    console.log(`[migrate-media-keys] Root uploads: ${rootDir}`);

    // 1. Migrate Message.imageUrl cũ -> Message.attachment.key
    let msgCount = 0;
    const msgCursor = Message.find({
        imageUrl: { $regex: '^/uploads/' },
        'attachment.key': { $exists: false },
    }).cursor();

    for await (const msg of msgCursor) {
        const match = FLAT_UPLOAD_RE.exec(msg.imageUrl || '');
        if (!match) continue;
        const filename = match[1];
        const ext = match[2];
        const moved = await moveFlatFile(rootDir, filename, 'images');
        if (!moved) continue;

        await Message.updateOne(
            { _id: msg._id },
            {
                $set: {
                    attachment: {
                        key: moved.key,
                        fileName: filename,
                        mimeType: mimeFromExt(ext),
                        size: moved.size,
                    },
                },
                $unset: { imageUrl: '' },
            }
        );
        msgCount++;
    }
    console.log(`[migrate-media-keys] Đã migrate ${msgCount} ảnh tin nhắn`);

    // 2. Migrate User.avatarUrl cũ (dạng /uploads/<flat-file>) -> User.avatarKey
    let avatarCount = 0;
    const userCursor = User.find({
        avatarUrl: { $regex: '^/uploads/' },
        avatarKey: { $exists: false },
    }).cursor();

    for await (const user of userCursor) {
        const match = FLAT_UPLOAD_RE.exec(user.avatarUrl || '');
        if (!match) continue;
        const filename = match[1];
        const moved = await moveFlatFile(rootDir, filename, 'avatars');
        if (!moved) continue;

        await User.updateOne(
            { _id: user._id },
            {
                $set: { avatarKey: moved.key },
                $unset: { avatarUrl: '' },
            }
        );
        avatarCount++;
    }
    console.log(`[migrate-media-keys] Đã migrate ${avatarCount} avatar người dùng`);

    await mongoose.disconnect();
};

run().catch((err) => {
    console.error('[migrate-media-keys] Lỗi:', err);
    process.exit(1);
});
