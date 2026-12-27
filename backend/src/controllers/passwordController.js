import bcrypt from 'bcrypt';
import crypto from 'crypto';
import User from '../models/User.js';
import Session from '../models/Session.js';
import { sendEmail } from '../libs/sendEmail.js';
import { disconnectUserSockets } from '../socket/io.js';

const OTP_TTL = 10 * 60 * 1000; // 10 phut
const MAX_ATTEMPTS = 5;
const OTP_RESEND_COOLDOWN_MS = 60 * 1000; // 60 giay giua cac lan gui lai
const OTP_WINDOW_MS = 60 * 60 * 1000; // Cua so 1 gio
const MAX_OTP_PER_HOUR = 3; // Toi da 3 email OTP / email / gio (bao ve quota Brevo)

// Tách secret riêng cho OTP (không dùng trực tiếp ACCESS_TOKEN_SECRET)
const getOtpSecret = () => {
    if (process.env.OTP_SECRET) return process.env.OTP_SECRET;
    return crypto
        .createHmac('sha256', 'mychat-otp-domain-separation-v1')
        .update(process.env.ACCESS_TOKEN_SECRET || 'dev-otp-fallback')
        .digest('hex');
};

// Gắn email vào đầu vào HMAC OTP để cô lập theo từng tài khoản
const hashOtp = (email, otp) =>
    crypto.createHmac('sha256', getOtpSecret()).update(`${String(email).toLowerCase()}:${otp}`).digest('hex');

// POST /api/auth/forgot-password  { email }
export const forgotPassword = async (req, res) => {
    // Luon tra cung 1 message de khong lo email nao co trong he thong
    const genericResponse = {
        message: 'Neu email ton tai, chung toi da gui ma xac nhan.',
    };

    try {
        let { email } = req.body;
        if (!email) {
            return res.status(400).json({ message: 'Vui long nhap email' });
        }

        email = email.trim().toLowerCase();
        const user = await User.findOne({ email }).select(
            '+resetOtpLastSentAt +resetOtpSendCount +resetOtpWindowStart'
        );
        if (!user) {
            return res.status(200).json(genericResponse);
        }

        const nowMs = Date.now();
        if (user.resetOtpLastSentAt && nowMs - user.resetOtpLastSentAt.getTime() < OTP_RESEND_COOLDOWN_MS) {
            return res.status(429).json({
                message: 'Vui long cho 60 giay truoc khi yeu cau gui lai ma OTP',
            });
        }

        const inSameWindow =
            user.resetOtpWindowStart && nowMs - user.resetOtpWindowStart.getTime() < OTP_WINDOW_MS;
        const sendCount = inSameWindow ? user.resetOtpSendCount || 0 : 0;
        if (sendCount >= MAX_OTP_PER_HOUR) {
            return res.status(429).json({
                message: 'Ban da yeu cau OTP qua nhieu lan, vui long thu lai sau 1 gio',
            });
        }

        const otp = crypto.randomInt(100000, 1000000).toString(); // 6 so
        user.resetOtp = hashOtp(email, otp);
        user.resetOtpExpires = new Date(nowMs + OTP_TTL);
        user.resetOtpAttempts = 0;
        user.resetOtpLastSentAt = new Date(nowMs);
        user.resetOtpWindowStart = inSameWindow ? user.resetOtpWindowStart : new Date(nowMs);
        user.resetOtpSendCount = sendCount + 1;
        await user.save();

        try {
            await sendEmail({
                to: user.email,
                subject: 'Ma xac nhan dat lai mat khau - My Chat App',
                html: `
                    <p>Xin chao ${user.displayName},</p>
                    <p>Ma xac nhan dat lai mat khau cua ban la:</p>
                    <p style="font-size:28px;font-weight:bold;letter-spacing:6px;color:#FF7A45;">${otp}</p>
                    <p>Ma co hieu luc trong 10 phut. Neu ban khong yeu cau, hay bo qua email nay.</p>
                `,
            });
        } catch (mailError) {
            user.resetOtp = undefined;
            user.resetOtpExpires = undefined;
            await user.save();
            console.error('Loi khi gui mail OTP', mailError);
            return res.status(500).json({ message: 'Khong the gui email, thu lai sau' });
        }

        return res.status(200).json(genericResponse);
    } catch (error) {
        console.error('Loi khi goi forgotPassword', error);
        return res.status(500).json({ message: 'Loi he thong khi quen mat khau' });
    }
};

// POST /api/auth/reset-password  { email, otp, password }
export const resetPassword = async (req, res) => {
    const invalid = { message: 'Ma xac nhan khong dung hoac da het han' };

    try {
        let { email, otp, password } = req.body;

        if (!email || !otp || !password) {
            return res.status(400).json({ message: 'Vui long nhap day du email, ma xac nhan va mat khau moi' });
        }
        if (password.length < 6) {
            return res.status(400).json({ message: 'Mat khau phai co it nhat 6 ky tu' });
        }

        email = email.trim().toLowerCase();
        const user = await User.findOne({ email }).select(
            '+resetOtp +resetOtpExpires +resetOtpAttempts'
        );

        if (!user || !user.resetOtp || !user.resetOtpExpires || user.resetOtpExpires < new Date()) {
            return res.status(400).json(invalid);
        }

        // Đồng nhất mã lỗi 400 để không làm lộ email tồn tại hay đã vượt số lần thử
        if (user.resetOtpAttempts >= MAX_ATTEMPTS) {
            return res.status(400).json(invalid);
        }

        const a = Buffer.from(hashOtp(email, String(otp).trim()));
        const b = Buffer.from(user.resetOtp);
        const match = a.length === b.length && crypto.timingSafeEqual(a, b);

        if (!match) {
            // Tăng bộ đếm nguyên tử để chống race condition request song song
            await User.findOneAndUpdate(
                { _id: user._id, resetOtpAttempts: { $lt: MAX_ATTEMPTS } },
                { $inc: { resetOtpAttempts: 1 } }
            );
            return res.status(400).json(invalid);
        }

        user.hashedPassword = await bcrypt.hash(password, 10);
        user.resetOtp = undefined;
        user.resetOtpExpires = undefined;
        user.resetOtpAttempts = 0;
        await user.save();

        // Dang xuat moi thiet bi va ngat ket noi socket tuc thoi
        await Session.deleteMany({ userId: user._id });
        disconnectUserSockets(user._id);

        return res.status(200).json({ message: 'Dat lai mat khau thanh cong, hay dang nhap lai' });
    } catch (error) {
        console.error('Loi khi goi resetPassword', error);
        return res.status(500).json({ message: 'Loi he thong khi dat lai mat khau' });
    }
};