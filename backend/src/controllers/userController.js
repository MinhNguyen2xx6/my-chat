import crypto from 'crypto';
import fs from 'fs';
import bcrypt from 'bcrypt';
import mongoose from 'mongoose';
import QRCode from 'qrcode';
import { Jimp } from 'jimp';
import jsQR from 'jsqr';
import User from '../models/User.js';
import Session from '../models/Session.js';
import Friendship from '../models/Friendship.js';
import { getStorage } from '../libs/storage/index.js';
import { getUserAvatarUrl, formatUserBrief } from '../libs/chatHelpers.js';
import { disconnectUserSockets } from '../socket/io.js';

const unlinkQuiet = (p) => {
    if (p) fs.unlink(p, () => {});
};

const generateUniqueQrCode = async () => {
    for (let i = 0; i < 5; i++) {
        const code = `MYCHAT-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
        const exists = await User.exists({ qrCode: code });
        if (!exists) return code;
    }
    return `MYCHAT-${crypto.randomBytes(6).toString('hex').toUpperCase()}`;
};

// Đảm bảo cả tài khoản cũ lẫn tài khoản mới đều có qrCode cố định trong DB (có retry nếu trùng 11000)
const ensureUserQrCode = async (user) => {
    if (user.qrCode) return user.qrCode;
    for (let attempt = 0; attempt < 5; attempt++) {
        const code = await generateUniqueQrCode();
        try {
            await User.updateOne({ _id: user._id }, { $set: { qrCode: code } });
            user.qrCode = code;
            return code;
        } catch (err) {
            if (err?.code !== 11000 || attempt === 4) throw err;
        }
    }
    return user.qrCode;
};

const serializeSelfUser = (user) => {
    const plain = typeof user.toObject === 'function' ? user.toObject() : { ...user };
    delete plain.hashedPassword;
    delete plain.resetOtp;
    delete plain.resetOtpExpires;
    delete plain.resetOtpAttempts;
    delete plain.fcmTokens;
    const computedAvatar = getUserAvatarUrl(plain);
    if (computedAvatar) plain.avatarUrl = computedAvatar;
    return plain;
};

// GET /api/users/me
export const authMe = async (req, res) => {
    try {
        const user = req.user;
        await ensureUserQrCode(user);
        return res.status(200).json({ user: serializeSelfUser(user) });
    } catch (error) {
        console.error('Loi khi goi authMe', error);
        return res.status(500).json({ message: 'Loi he thong' });
    }
};

// PATCH /api/users/me  { displayName?, bio?, phone? }
export const updateProfile = async (req, res) => {
    try {
        const updates = {};
        const unset = {};

        if (req.body?.displayName !== undefined) {
            const displayName = String(req.body.displayName).trim();
            if (!displayName || displayName.length > 80) {
                return res.status(400).json({ message: 'Tên hiển thị phải từ 1 đến 80 ký tự' });
            }
            updates.displayName = displayName;
        }

        if (req.body?.bio !== undefined) {
            const bio = String(req.body.bio).trim();
            if (bio.length > 500) {
                return res.status(400).json({ message: 'Tiểu sử tối đa 500 ký tự' });
            }
            updates.bio = bio;
        }

        if (req.body?.phone !== undefined) {
            const phone = String(req.body.phone ?? '').trim();
            if (!phone) {
                unset.phone = '';
            } else {
                if (!/^\+?[0-9]{8,15}$/.test(phone)) {
                    return res.status(400).json({ message: 'Số điện thoại không hợp lệ' });
                }
                const dup = await User.exists({ phone, _id: { $ne: req.user._id } });
                if (dup) {
                    return res.status(409).json({ message: 'Số điện thoại đã được sử dụng' });
                }
                updates.phone = phone;
            }
        }

        if (Object.keys(updates).length === 0 && Object.keys(unset).length === 0) {
            return res.status(200).json({ user: serializeSelfUser(req.user) });
        }

        const updateOp = {};
        if (Object.keys(updates).length > 0) updateOp.$set = updates;
        if (Object.keys(unset).length > 0) updateOp.$unset = unset;

        const updated = await User.findByIdAndUpdate(req.user._id, updateOp, {
            returnDocument: 'after',
        }).select('-hashedPassword');

        return res.status(200).json({ user: serializeSelfUser(updated) });
    } catch (error) {
        if (error.code === 11000) {
            return res.status(409).json({ message: 'Thông tin bị trùng lặp' });
        }
        console.error('Loi khi goi updateProfile', error);
        return res.status(500).json({ message: 'Lỗi hệ thống' });
    }
};

// POST /api/users/me/avatar  (multipart field "image")
export const updateAvatar = async (req, res) => {
    try {
        if (!req.file || !req.fileMeta) {
            return res.status(400).json({ message: 'Chưa chọn ảnh đại diện' });
        }

        const storage = getStorage();
        const saved = await storage.save({
            tempFilePath: req.file.path,
            category: 'avatars',
            ext: req.fileMeta.ext,
            mimeType: req.fileMeta.mimeType,
        });

        const oldKey = req.user.avatarKey;
        const updated = await User.findByIdAndUpdate(
            req.user._id,
            {
                $set: { avatarKey: saved.key },
                $unset: { avatarUrl: '' },
            },
            { returnDocument: 'after' }
        ).select('-hashedPassword');

        if (oldKey) await storage.delete(oldKey).catch(() => {});

        return res.status(200).json({ user: serializeSelfUser(updated) });
    } catch (error) {
        unlinkQuiet(req.file?.path);
        console.error('Loi khi goi updateAvatar', error);
        return res.status(500).json({ message: 'Lỗi hệ thống' });
    }
};

// PATCH /api/users/me/password  { currentPassword, newPassword }
export const changePassword = async (req, res) => {
    try {
        const { currentPassword, newPassword } = req.body || {};
        if (!currentPassword || !newPassword) {
            return res.status(400).json({ message: 'Vui lòng nhập mật khẩu hiện tại và mật khẩu mới' });
        }
        if (String(newPassword).length < 6) {
            return res.status(400).json({ message: 'Mật khẩu mới phải có ít nhất 6 ký tự' });
        }
        if (currentPassword === newPassword) {
            return res.status(400).json({ message: 'Mật khẩu mới phải khác mật khẩu hiện tại' });
        }

        const user = await User.findById(req.user._id);
        if (!user) {
            return res.status(404).json({ message: 'Không tìm thấy tài khoản' });
        }

        const ok = await bcrypt.compare(String(currentPassword), user.hashedPassword);
        if (!ok) {
            return res.status(400).json({ message: 'Mật khẩu hiện tại không chính xác' });
        }

        user.hashedPassword = await bcrypt.hash(String(newPassword), 10);
        await user.save();

        // Thu hồi toàn bộ session & ngắt kết nối socket tức thời trên mọi thiết bị
        await Session.deleteMany({ userId: user._id });
        disconnectUserSockets(user._id);

        return res.status(200).json({ message: 'Đổi mật khẩu thành công, vui lòng đăng nhập lại' });
    } catch (error) {
        console.error('Loi khi goi changePassword', error);
        return res.status(500).json({ message: 'Lỗi hệ thống' });
    }
};

// GET /api/users/me/blocked
export const listBlockedUsers = async (req, res) => {
    try {
        const user = await User.findById(req.user._id)
            .select('blockedUsers')
            .populate('blockedUsers', 'displayName username avatarUrl avatarKey')
            .lean();
        const blocked = (user?.blockedUsers || []).filter(Boolean).map((u) => formatUserBrief(u));
        return res.status(200).json({ blockedUsers: blocked });
    } catch (error) {
        console.error('Loi khi goi listBlockedUsers', error);
        return res.status(500).json({ message: 'Lỗi hệ thống' });
    }
};

// POST /api/users/me/blocked/:userId
export const blockUser = async (req, res) => {
    try {
        const me = req.user._id;
        const { userId } = req.params;
        if (!mongoose.isValidObjectId(userId)) {
            return res.status(400).json({ message: 'userId không hợp lệ' });
        }
        if (String(me) === String(userId)) {
            return res.status(400).json({ message: 'Không thể tự chặn chính mình' });
        }
        const exists = await User.exists({ _id: userId });
        if (!exists) {
            return res.status(404).json({ message: 'Không tìm thấy người dùng' });
        }

        await User.updateOne(
            { _id: me },
            { $addToSet: { blockedUsers: new mongoose.Types.ObjectId(userId) } }
        );
        // Xóa quan hệ bạn bè / lời mời đang có giữa 2 người
        await Friendship.deleteMany({
            $or: [
                { requester: me, recipient: userId },
                { requester: userId, recipient: me },
            ],
        });

        return res.status(200).json({ message: 'Đã chặn người dùng' });
    } catch (error) {
        console.error('Loi khi goi blockUser', error);
        return res.status(500).json({ message: 'Lỗi hệ thống' });
    }
};

// DELETE /api/users/me/blocked/:userId
export const unblockUser = async (req, res) => {
    try {
        const me = req.user._id;
        const { userId } = req.params;
        if (!mongoose.isValidObjectId(userId)) {
            return res.status(400).json({ message: 'userId không hợp lệ' });
        }
        await User.updateOne(
            { _id: me },
            { $pull: { blockedUsers: new mongoose.Types.ObjectId(userId) } }
        );
        return res.status(200).json({ message: 'Đã bỏ chặn người dùng' });
    } catch (error) {
        console.error('Loi khi goi unblockUser', error);
        return res.status(500).json({ message: 'Lỗi hệ thống' });
    }
};

// POST /api/users/me/fcm-token  { token, platform?: 'android'|'ios'|'web' }
export const registerFcmToken = async (req, res) => {
    try {
        const token = String(req.body?.token ?? '').trim();
        const platform = ['android', 'ios', 'web'].includes(req.body?.platform)
            ? req.body.platform
            : 'android';

        if (!token || token.length > 512) {
            return res.status(400).json({ message: 'FCM token không hợp lệ' });
        }

        // Gỡ FCM token khỏi mọi tài khoản khác trên cùng thiết bị (tránh gửi nhầm push khi đổi nick)
        await User.updateMany(
            { _id: { $ne: req.user._id }, 'fcmTokens.token': token },
            { $pull: { fcmTokens: { token } } }
        );
        await User.updateOne({ _id: req.user._id }, { $pull: { fcmTokens: { token } } });
        await User.updateOne(
            { _id: req.user._id },
            {
                $push: {
                    fcmTokens: {
                        $each: [{ token, platform, updatedAt: new Date() }],
                        $slice: -5,
                    },
                },
            }
        );

        return res.status(200).json({ message: 'Đã đăng ký FCM token' });
    } catch (error) {
        console.error('Loi khi goi registerFcmToken', error);
        return res.status(500).json({ message: 'Lỗi hệ thống' });
    }
};

// DELETE /api/users/me/fcm-token  { token }
export const unregisterFcmToken = async (req, res) => {
    try {
        const token = String(req.body?.token ?? '').trim();
        if (!token) {
            return res.status(400).json({ message: 'Thiếu FCM token' });
        }
        // Gỡ FCM token khỏi mọi tài khoản khác trên cùng thiết bị (tránh gửi nhầm push khi đổi nick)
        await User.updateMany(
            { _id: { $ne: req.user._id }, 'fcmTokens.token': token },
            { $pull: { fcmTokens: { token } } }
        );
        await User.updateOne({ _id: req.user._id }, { $pull: { fcmTokens: { token } } });
        return res.status(200).json({ message: 'Đã hủy đăng ký FCM token' });
    } catch (error) {
        console.error('Loi khi goi unregisterFcmToken', error);
        return res.status(500).json({ message: 'Lỗi hệ thống' });
    }
};

// GET /api/users/me/qr
export const getMyQrCode = async (req, res) => {
    try {
        const qrCode = await ensureUserQrCode(req.user);
        const qrImage = await QRCode.toDataURL(qrCode, {
            width: 320,
            margin: 2,
            color: {
                dark: '#0F172A',
                light: '#FFFFFF',
            },
        });
        return res.status(200).json({ qrCode, qrImage });
    } catch (error) {
        console.error('Loi khi goi getMyQrCode', error);
        return res.status(500).json({ message: 'Lỗi hệ thống' });
    }
};

const lookupUserByQrCode = async (me, rawInput) => {
    let raw = String(rawInput ?? '').trim();
    if (!raw) {
        return { status: 400, message: 'Vui lòng nhập hoặc quét mã QR' };
    }

    raw = raw.replace(/^mychat:\/\/qr\//i, '').trim();
    const upperCode = raw.toUpperCase();
    const lowerUsername = raw.replace(/^@/, '').toLowerCase();

    const target = await User.findOne({
        $or: [{ qrCode: upperCode }, { username: lowerUsername }],
    })
        .select('displayName username avatarUrl avatarKey qrCode')
        .lean();

    if (!target) {
        return { status: 404, message: 'Không tìm thấy tài khoản với mã QR này' };
    }

    if (String(target._id) === String(me)) {
        return { status: 400, message: 'Đây là mã QR của chính bạn' };
    }

    const f = await Friendship.findOne({
        $or: [
            { requester: me, recipient: target._id },
            { requester: target._id, recipient: me },
        ],
    }).lean();

    let relation = 'none';
    if (f) {
        if (f.status === 'accepted') relation = 'friend';
        else relation = String(f.requester) === String(me) ? 'sent' : 'received';
    }

    return {
        status: 200,
        user: {
            _id: target._id,
            displayName: target.displayName,
            username: target.username,
            avatarUrl: getUserAvatarUrl(target),
            qrCode: target.qrCode,
            relation,
            friendshipId: f ? f._id : undefined,
        },
    };
};

// GET /api/users/by-qr?code=MYCHAT-XXXXXXXX
export const findUserByQr = async (req, res) => {
    try {
        const r = await lookupUserByQrCode(req.user._id, req.query.code);
        if (r.status !== 200) {
            return res.status(r.status).json({ message: r.message });
        }
        return res.status(200).json({ user: r.user });
    } catch (error) {
        console.error('Loi khi goi findUserByQr', error);
        return res.status(500).json({ message: 'Lỗi hệ thống' });
    }
};

// Đọc kích thước (width, height) từ header ảnh PNG/JPEG/GIF/WebP trước khi decode (chống Decompression Bomb OOM)
const MAX_QR_PIXELS = 25_000_000; // 25 megapixels
const MAX_QR_DIM = 8000;

const probeImageDimensions = (filePath) => {
    const fd = fs.openSync(filePath, 'r');
    try {
        const buf = Buffer.alloc(65536);
        const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
        const slice = buf.subarray(0, bytesRead);
        // PNG: signature 89 50 4E 47 0D 0A 1A 0A, IHDR width/height at offsets 16..24
        if (slice.length >= 24 && slice[0] === 0x89 && slice[1] === 0x50 && slice[2] === 0x4e && slice[3] === 0x47) {
            return { width: slice.readUInt32BE(16), height: slice.readUInt32BE(20) };
        }
        // GIF: GIF87a / GIF89a, width/height at 6..10 LE
        if (slice.length >= 10 && slice[0] === 0x47 && slice[1] === 0x49 && slice[2] === 0x46) {
            return { width: slice.readUInt16LE(6), height: slice.readUInt16LE(8) };
        }
        // JPEG: scan SOF0..SOF3 markers
        if (slice.length >= 4 && slice[0] === 0xff && slice[1] === 0xd8) {
            let offset = 2;
            while (offset + 8 < slice.length) {
                if (slice[offset] !== 0xff) break;
                const marker = slice[offset + 1];
                const len = slice.readUInt16BE(offset + 2);
                if (marker >= 0xc0 && marker <= 0xc3) {
                    return {
                        height: slice.readUInt16BE(offset + 5),
                        width: slice.readUInt16BE(offset + 7),
                    };
                }
                if (len < 2) break;
                offset += 2 + len;
            }
        }
        return null;
    } finally {
        fs.closeSync(fd);
    }
};

// POST /api/users/scan-qr-image
export const scanQrFromImage = async (req, res) => {
    try {
        if (!req.file) {
            return res.status(400).json({ message: 'Chưa chọn ảnh mã QR' });
        }

        const dims = probeImageDimensions(req.file.path);
        if (
            dims &&
            (dims.width > MAX_QR_DIM ||
                dims.height > MAX_QR_DIM ||
                dims.width * dims.height > MAX_QR_PIXELS)
        ) {
            unlinkQuiet(req.file.path);
            return res.status(400).json({ message: 'Kích thước ảnh quá lớn (tối đa 8000x8000 / 25MP)' });
        }

        const image = await Jimp.read(req.file.path);
        unlinkQuiet(req.file.path);

        let decoded = jsQR(
            new Uint8ClampedArray(image.bitmap.data),
            image.bitmap.width,
            image.bitmap.height
        );

        if (!decoded && image.bitmap.width > 800) {
            image.resize({ w: 800 });
            decoded = jsQR(
                new Uint8ClampedArray(image.bitmap.data),
                image.bitmap.width,
                image.bitmap.height
            );
        }

        if (!decoded?.data) {
            return res
                .status(400)
                .json({ message: 'Không nhận diện được mã QR trong hình ảnh này' });
        }

        const r = await lookupUserByQrCode(req.user._id, decoded.data);
        if (r.status !== 200) {
            return res.status(r.status).json({ message: r.message, qrCode: decoded.data });
        }

        return res.status(200).json({ qrCode: decoded.data, user: r.user });
    } catch (error) {
        unlinkQuiet(req.file?.path);
        console.error('Loi khi goi scanQrFromImage', error);
        return res
            .status(500)
            .json({ message: 'Không thể đọc hình ảnh này (hỗ trợ PNG, JPG)' });
    }
};

const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// GET /api/users/search?q=ten
export const searchUsers = async (req, res) => {
    try {
        const me = req.user._id;
        const q = String(req.query.q ?? '').trim().slice(0, 50);

        if (!q) {
            return res.status(200).json({ users: [] });
        }

        const myBlocked = (req.user.blockedUsers || []).map((id) => new mongoose.Types.ObjectId(id));
        const regex = escapeRegex(q);
        const users = await User.find({
            _id: { $ne: me, $nin: myBlocked },
            blockedUsers: { $ne: me },
            $or: [
                { displayName: { $regex: regex, $options: 'i' } },
                { username: { $regex: regex, $options: 'i' } },
            ],
        })
            .select('displayName username avatarUrl avatarKey qrCode')
            .limit(20)
            .lean();

        const ids = users.map((u) => u._id);
        const relations = await Friendship.find({
            $or: [
                { requester: me, recipient: { $in: ids } },
                { requester: { $in: ids }, recipient: me },
            ],
        }).lean();

        const result = users.map((u) => {
            const f = relations.find(
                (r) => String(r.requester) === String(u._id) || String(r.recipient) === String(u._id)
            );
            let relation = 'none';
            if (f) {
                if (f.status === 'accepted') relation = 'friend';
                else relation = String(f.requester) === String(me) ? 'sent' : 'received';
            }
            return {
                _id: u._id,
                displayName: u.displayName,
                username: u.username,
                avatarUrl: getUserAvatarUrl(u),
                qrCode: u.qrCode,
                relation,
                friendshipId: f ? f._id : undefined,
            };
        });

        return res.status(200).json({ users: result });
    } catch (error) {
        console.error('Loi khi goi searchUsers', error);
        return res.status(500).json({ message: 'Lỗi hệ thống' });
    }
};
