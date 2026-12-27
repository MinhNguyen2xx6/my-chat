import path from 'path';
import Conversation from '../models/Conversation.js';
import Message from '../models/Message.js';
import {
    getStorage,
    isValidStorageKey,
    verifySignedKey,
} from '../libs/storage/index.js';
import { getMemberMeta, isMessageVisibleToMember } from '../libs/chatHelpers.js';

const MIME_BY_EXT = {
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.png': 'image/png',
    '.webp': 'image/webp',
    '.gif': 'image/gif',
    '.mp4': 'video/mp4',
    '.webm': 'video/webm',
    '.mov': 'video/quicktime',
    '.mp3': 'audio/mpeg',
    '.m4a': 'audio/mp4',
    '.aac': 'audio/aac',
    '.ogg': 'audio/ogg',
    '.wav': 'audio/wav',
    '.3gp': 'audio/3gpp',
    '.pdf': 'application/pdf',
    '.zip': 'application/zip',
    '.rar': 'application/vnd.rar',
    '.7z': 'application/x-7z-compressed',
    '.doc': 'application/msword',
    '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    '.xls': 'application/vnd.ms-excel',
    '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    '.ppt': 'application/vnd.ms-powerpoint',
    '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    '.txt': 'text/plain; charset=utf-8',
    '.csv': 'text/csv; charset=utf-8',
};

// GET /api/files/:category/:filename?exp=<ts>&d=<inline|attachment>&sig=<hmac>
export const serveSignedFile = async (req, res) => {
    try {
        const { category, filename } = req.params;
        const key = `${category}/${filename}`;
        const disposition = req.query.d === 'attachment' ? 'attachment' : 'inline';
        const ok = verifySignedKey({
            key,
            exp: req.query.exp,
            disposition,
            sig: req.query.sig,
        });

        if (!ok) {
            return res.status(403).json({ message: 'Liên kết tệp không hợp lệ hoặc đã hết hạn' });
        }

        const storage = getStorage();
        const effectiveDisposition = category === 'files' ? 'attachment' : disposition;

        // Hỗ trợ R2StorageDriver: redirect tới Presigned URL ngắn hạn (không dùng public domain)
        if (storage.isRemote && typeof storage.getPresignedUrl === 'function') {
            if (!(await storage.exists(key))) {
                return res.status(404).json({ message: 'Không tìm thấy tệp' });
            }
            const presigned = await storage.getPresignedUrl(key, {
                expiresInSec: 900,
                disposition: effectiveDisposition,
                filename,
            });
            res.setHeader('Cache-Control', 'private, no-store');
            return res.redirect(302, presigned);
        }

        let st;
        try {
            st = await storage.stat(key);
        } catch {
            return res.status(404).json({ message: 'Không tìm thấy tệp' });
        }

        const ext = path.extname(filename).toLowerCase();
        const contentType = MIME_BY_EXT[ext] || 'application/octet-stream';

        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Content-Type', contentType);
        res.setHeader('Accept-Ranges', 'bytes');
        res.setHeader('Cache-Control', 'private, max-age=43200');
        if (effectiveDisposition === 'attachment') {
            res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
            res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'");
        }

        const range = req.headers.range;
        if (range) {
            const match = /^bytes=(\d*)-(\d*)$/.exec(range);
            if (!match) {
                res.setHeader('Content-Range', `bytes */${st.size}`);
                return res.status(416).end();
            }
            const start = match[1] ? parseInt(match[1], 10) : 0;
            const end = match[2] ? parseInt(match[2], 10) : st.size - 1;
            if (start >= st.size || end >= st.size || start > end) {
                res.setHeader('Content-Range', `bytes */${st.size}`);
                return res.status(416).end();
            }
            res.status(206);
            res.setHeader('Content-Range', `bytes ${start}-${end}/${st.size}`);
            res.setHeader('Content-Length', end - start + 1);
            return storage.getReadStream(key, { start, end }).pipe(res);
        }

        res.setHeader('Content-Length', st.size);
        return storage.getReadStream(key).pipe(res);
    } catch (error) {
        console.error('Loi serveSignedFile', error);
        return res.status(500).json({ message: 'Lỗi hệ thống' });
    }
};

// POST /api/files/sign  { keys: [string] } (tối đa 50 keys/lần)
export const signFileKeys = async (req, res) => {
    try {
        const me = req.user._id;
        const rawKeys = req.body?.keys;
        if (!Array.isArray(rawKeys) || rawKeys.length === 0 || rawKeys.length > 50) {
            return res.status(400).json({ message: 'keys phải là mảng từ 1 đến 50 phần tử' });
        }

        const uniqueKeys = [...new Set(rawKeys.filter((k) => typeof k === 'string'))];
        const storage = getStorage();
        const urls = {};
        const denied = [];

        const avatarKeys = [];
        const chatKeys = [];

        for (const key of uniqueKeys) {
            if (!isValidStorageKey(key)) {
                denied.push(key);
            } else if (key.startsWith('avatars/')) {
                avatarKeys.push(key);
            } else {
                chatKeys.push(key);
            }
        }

        // Quy tắc cho avatar: chỉ cần đã đăng nhập và file tồn tại
        for (const key of avatarKeys) {
            if (await storage.exists(key)) {
                urls[key] = storage.getUrl(key, { disposition: 'inline' });
            } else {
                denied.push(key);
            }
        }

        // Quy tắc cho file chat: tra cứu qua index attachment.key / thumbnailKey + kiểm tra quyền thành viên
        if (chatKeys.length > 0) {
            const messages = await Message.find({
                $or: [
                    { 'attachment.key': { $in: chatKeys } },
                    { 'attachment.thumbnailKey': { $in: chatKeys } },
                ],
            })
                .select('conversation createdAt type attachment.key attachment.thumbnailKey')
                .lean();

            const convIds = [...new Set(messages.map((m) => String(m.conversation)))];
            const convs = convIds.length
                ? await Conversation.find({ _id: { $in: convIds }, participants: me })
                      .select('_id membersMeta')
                      .lean()
                : [];
            const convMap = new Map(convs.map((c) => [String(c._id), c]));

            const allowedKeys = new Map(); // key -> disposition
            for (const msg of messages) {
                const conv = convMap.get(String(msg.conversation));
                if (!conv) continue;
                const meta = getMemberMeta(conv, me);
                if (!isMessageVisibleToMember(msg.createdAt, meta)) continue;

                if (msg.attachment?.key && chatKeys.includes(msg.attachment.key)) {
                    allowedKeys.set(
                        msg.attachment.key,
                        msg.type === 'file' ? 'attachment' : 'inline'
                    );
                }
                if (msg.attachment?.thumbnailKey && chatKeys.includes(msg.attachment.thumbnailKey)) {
                    allowedKeys.set(msg.attachment.thumbnailKey, 'inline');
                }
            }

            for (const key of chatKeys) {
                if (allowedKeys.has(key)) {
                    urls[key] = storage.getUrl(key, { disposition: allowedKeys.get(key) });
                } else {
                    denied.push(key);
                }
            }
        }

        return res.status(200).json({ urls, denied });
    } catch (error) {
        console.error('Loi khi goi signFileKeys', error);
        return res.status(500).json({ message: 'Lỗi hệ thống' });
    }
};
