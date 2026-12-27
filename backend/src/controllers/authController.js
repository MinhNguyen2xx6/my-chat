import bcrypt from 'bcrypt';
import jwt from 'jsonwebtoken';
import crypto from 'crypto';
import mongoose from 'mongoose';
import User from '../models/User.js';
import Session from '../models/Session.js';

const ACCESS_TOKEN_TTL = '30m';
const REFRESH_TOKEN_TTL = 14 * 24 * 60 * 60 * 1000; // 14 ngày

const isMobileClient = (req) => req.headers['x-client'] === 'mobile';
const getRefreshTokenFromReq = (req) => req.cookies?.refreshToken || req.body?.refreshToken;
const hashToken = (token) => crypto.createHash('sha256').update(String(token)).digest('hex');

const setRefreshCookie = (res, refreshToken) => {
    res.cookie('refreshToken', refreshToken, {
        httpOnly: true,
        secure: process.env.NODE_ENV === 'production',
        sameSite: process.env.NODE_ENV === 'production' ? 'none' : 'lax',
        maxAge: REFRESH_TOKEN_TTL,
    });
};

const getSessionMeta = (req) => ({
    deviceName: String(req.headers['x-device-name'] || (isMobileClient(req) ? 'Mobile App' : 'Web Browser')).slice(0, 120),
    ipAddress: String(req.ip || req.socket?.remoteAddress || '').slice(0, 64),
    userAgent: String(req.headers['user-agent'] || '').slice(0, 300),
});

// POST /api/auth/signup
export const signUp = async (req, res) => {
    try {
        let { username, password, email, firstName, lastName } = req.body || {};

        if (!username || !password || !email || !firstName || !lastName) {
            return res.status(400).json({
                message: 'Khong the thieu username, password, email, fristName va lastName',
            });
        }
        if (String(password).length < 6) {
            return res.status(400).json({ message: 'Mật khẩu phải có ít nhất 6 ký tự' });
        }

        username = String(username).trim().toLowerCase();
        email = String(email).trim().toLowerCase();

        const duplicate = await User.findOne({ username });
        if (duplicate) {
            return res.status(409).json({ message: 'Username da ton tai' });
        }

        const emailExists = await User.findOne({ email });
        if (emailExists) {
            return res.status(409).json({ message: 'Email da ton tai' });
        }

        const hashedPassword = await bcrypt.hash(password, 10);

        await User.create({
            username,
            hashedPassword,
            email,
            displayName: `${String(firstName).trim()} ${String(lastName).trim()}`.trim(),
        });

        return res.sendStatus(204);
    } catch (error) {
        console.error('Loi khi goi signUp', error);
        return res.status(500).json({ message: 'Loi he thong khi dang ky' });
    }
};

// POST /api/auth/signin
export const signIn = async (req, res) => {
    try {
        let { username, password } = req.body || {};

        if (!username || !password) {
            return res.status(400).json({ message: 'Khong the thieu username hoac password' });
        }

        username = String(username).trim().toLowerCase();
        const user = await User.findOne({ username });

        if (!user) {
            return res.status(401).json({ message: 'Username hoac password khong chinh xac' });
        }

        const passwordCorrect = await bcrypt.compare(password, user.hashedPassword);
        if (!passwordCorrect) {
            return res.status(401).json({ message: 'username hoac password khong chinh xac' });
        }

        const accessToken = jwt.sign({ userId: user.id }, process.env.ACCESS_TOKEN_SECRET, {
            expiresIn: ACCESS_TOKEN_TTL,
        });

        // Tạo refresh token và chỉ lưu bản băm SHA-256 trong DB
        const refreshToken = crypto.randomBytes(64).toString('hex');
        const refreshTokenHash = hashToken(refreshToken);

        await Session.create({
            userId: user._id,
            refreshTokenHash,
            ...getSessionMeta(req),
            lastUsedAt: new Date(),
            expiresAt: new Date(Date.now() + REFRESH_TOKEN_TTL),
        });

        if (isMobileClient(req)) {
            return res.status(200).json({
                message: `User ${user.displayName} da Logged in!`,
                accessToken,
                refreshToken,
            });
        }

        setRefreshCookie(res, refreshToken);
        return res.status(200).json({
            message: `User ${user.displayName} da Logged in!`,
            accessToken,
        });
    } catch (error) {
        console.error('Loi khi goi signIn', error);
        return res.status(500).json({ message: 'Loi he thong khi dang nhap' });
    }
};

// POST /api/auth/refresh — Refresh Token Rotation + SHA-256 hash (tương thích session plaintext cũ)
export const refreshToken = async (req, res) => {
    try {
        const token = getRefreshTokenFromReq(req);
        if (!token) {
            return res.status(401).json({ message: 'Khong tim thay refresh token' });
        }

        const tokenHash = hashToken(token);
        const session = await Session.findOne({
            $or: [{ refreshTokenHash: tokenHash }, { refreshToken: token }],
        });

        if (!session || session.expiresAt < new Date()) {
            return res.status(401).json({ message: 'Refresh token het han hoac khong dung' });
        }

        // Xoay vòng (Rotate) refresh token mỗi lần refresh để chống tái sử dụng token bị rò
        const newRefreshToken = crypto.randomBytes(64).toString('hex');
        const newHash = hashToken(newRefreshToken);
        const now = new Date();

        await Session.updateOne(
            { _id: session._id },
            {
                $set: {
                    refreshTokenHash: newHash,
                    lastUsedAt: now,
                    expiresAt: new Date(now.getTime() + REFRESH_TOKEN_TTL),
                },
                $unset: { refreshToken: '' },
            }
        );

        const accessToken = jwt.sign(
            { userId: String(session.userId) },
            process.env.ACCESS_TOKEN_SECRET,
            { expiresIn: ACCESS_TOKEN_TTL }
        );

        if (isMobileClient(req) || req.body?.refreshToken) {
            return res.status(200).json({
                accessToken,
                refreshToken: newRefreshToken,
            });
        }

        setRefreshCookie(res, newRefreshToken);
        return res.status(200).json({ accessToken });
    } catch (error) {
        console.error('Loi khi goi refreshToken', error);
        return res.status(500).json({ message: 'Loi he thong khi lam moi token' });
    }
};

// POST /api/auth/signout
export const signOut = async (req, res) => {
    try {
        const token = getRefreshTokenFromReq(req);
        if (token) {
            const tokenHash = hashToken(token);
            await Session.deleteOne({
                $or: [{ refreshTokenHash: tokenHash }, { refreshToken: token }],
            });
            res.clearCookie('refreshToken', {
                httpOnly: true,
                secure: process.env.NODE_ENV === 'production',
                sameSite: process.env.NODE_ENV === 'production' ? 'none' : 'lax',
            });
        }
        return res.sendStatus(204);
    } catch (error) {
        console.error('Loi khi goi signOut', error);
        return res.status(500).json({ message: 'Loi he thong khi dang xuat khoi tai khoan' });
    }
};

// GET /api/auth/sessions (protected) — xem danh sách thiết bị đang đăng nhập
export const listSessions = async (req, res) => {
    try {
        const sessions = await Session.find({
            userId: req.user._id,
            expiresAt: { $gt: new Date() },
        })
            .select('_id deviceName ipAddress userAgent lastUsedAt createdAt expiresAt')
            .sort({ lastUsedAt: -1 })
            .lean();

        return res.status(200).json({ sessions });
    } catch (error) {
        console.error('Loi khi goi listSessions', error);
        return res.status(500).json({ message: 'Lỗi hệ thống' });
    }
};

// DELETE /api/auth/sessions/:sessionId (protected) — đăng xuất 1 thiết bị từ xa
export const revokeSession = async (req, res) => {
    try {
        const { sessionId } = req.params;
        if (!mongoose.isValidObjectId(sessionId)) {
            return res.status(400).json({ message: 'sessionId không hợp lệ' });
        }
        const deleted = await Session.findOneAndDelete({
            _id: sessionId,
            userId: req.user._id,
        });
        if (!deleted) {
            return res.status(404).json({ message: 'Không tìm thấy phiên đăng nhập' });
        }
        return res.status(200).json({ message: 'Đã thu hồi phiên đăng nhập' });
    } catch (error) {
        console.error('Loi khi goi revokeSession', error);
        return res.status(500).json({ message: 'Lỗi hệ thống' });
    }
};
