import fs from 'fs';
import fsp from 'fs/promises';
import path from 'path';
import crypto from 'crypto';
import { fileURLToPath } from 'url';

export const DEFAULT_UPLOADS_DIR = fileURLToPath(new URL('../../../uploads', import.meta.url));

const KEY_REGEX = /^(images|videos|audios|files|avatars)\/[a-f0-9]{32}\.[a-z0-9]{1,8}$/;
const ALLOWED_CATEGORIES = new Set(['images', 'videos', 'audios', 'files', 'avatars']);
const ALLOWED_DISPOSITIONS = new Set(['inline', 'attachment']);

let warnedMissingSecret = false;
const getSigningSecret = () => {
    if (process.env.FILE_SIGNING_SECRET) {
        return process.env.FILE_SIGNING_SECRET;
    }
    if (process.env.NODE_ENV === 'production') {
        throw new Error('FILE_SIGNING_SECRET bắt buộc phải được cấu hình ở production');
    }
    if (!warnedMissingSecret && process.env.NODE_ENV !== 'test') {
        warnedMissingSecret = true;
        console.warn('[storage] FILE_SIGNING_SECRET chưa đặt — đang dùng khóa dev tạm thời');
    }
    return 'dev-only-file-signing-secret-do-not-use-in-prod';
};

export const isValidStorageKey = (key) => typeof key === 'string' && KEY_REGEX.test(key);

// Làm tròn exp lên cuối ngày UTC + 12h -> đổi đúng 00:00 UTC mỗi ngày, hạn 12..36 giờ
export const computeStableExpiry = (nowMs = Date.now()) => {
    const d = new Date(nowMs);
    return Math.floor(
        Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1, 12, 0, 0) / 1000
    );
};

export const signKey = (key, exp, disposition = 'inline') => {
    const payload = `${key}|${exp}|${disposition}`;
    return crypto.createHmac('sha256', getSigningSecret()).update(payload).digest('hex');
};

export const verifySignedKey = ({ key, exp, disposition = 'inline', sig, nowMs = Date.now() }) => {
    if (!isValidStorageKey(key)) return false;
    if (!ALLOWED_DISPOSITIONS.has(disposition)) return false;
    const expNum = Number(exp);
    if (!Number.isInteger(expNum) || expNum * 1000 <= nowMs) return false;
    if (typeof sig !== 'string' || !/^[a-f0-9]{64}$/i.test(sig)) return false;

    const expected = signKey(key, expNum, disposition);
    const a = Buffer.from(sig.toLowerCase(), 'hex');
    const b = Buffer.from(expected, 'hex');
    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
};

export class LocalStorageDriver {
    constructor(rootDir = process.env.UPLOADS_DIR || DEFAULT_UPLOADS_DIR) {
        this.rootDir = path.resolve(rootDir);
        fs.mkdirSync(this.rootDir, { recursive: true });
        for (const cat of ALLOWED_CATEGORIES) {
            fs.mkdirSync(path.join(this.rootDir, cat), { recursive: true });
        }
    }

    getRootDir() {
        return this.rootDir;
    }

    resolveSafePath(key) {
        if (!isValidStorageKey(key)) {
            throw new Error('INVALID_STORAGE_KEY');
        }
        const resolved = path.resolve(this.rootDir, key);
        const prefix = this.rootDir.endsWith(path.sep) ? this.rootDir : `${this.rootDir}${path.sep}`;
        if (!resolved.startsWith(prefix)) {
            throw new Error('PATH_TRAVERSAL_BLOCKED');
        }
        return resolved;
    }

    async save({ tempFilePath, category, ext }) {
        if (!ALLOWED_CATEGORIES.has(category)) {
            throw new Error('INVALID_STORAGE_CATEGORY');
        }
        const cleanExt = String(ext || '')
            .toLowerCase()
            .replace(/^\./, '');
        if (!/^[a-z0-9]{1,8}$/.test(cleanExt)) {
            throw new Error('INVALID_STORAGE_EXT');
        }

        const filename = `${crypto.randomBytes(16).toString('hex')}.${cleanExt}`;
        const key = `${category}/${filename}`;
        const destPath = this.resolveSafePath(key);
        await fsp.mkdir(path.dirname(destPath), { recursive: true });

        try {
            await fsp.rename(tempFilePath, destPath);
        } catch (err) {
            if (err.code !== 'EXDEV') throw err;
            await fsp.copyFile(tempFilePath, destPath);
            await fsp.unlink(tempFilePath).catch(() => {});
        }

        const st = await fsp.stat(destPath);
        return { key, size: st.size };
    }

    async saveBuffer({ buffer, category, ext }) {
        if (!ALLOWED_CATEGORIES.has(category)) {
            throw new Error('INVALID_STORAGE_CATEGORY');
        }
        const cleanExt = String(ext || '')
            .toLowerCase()
            .replace(/^\./, '');
        if (!/^[a-z0-9]{1,8}$/.test(cleanExt)) {
            throw new Error('INVALID_STORAGE_EXT');
        }
        const filename = `${crypto.randomBytes(16).toString('hex')}.${cleanExt}`;
        const key = `${category}/${filename}`;
        const destPath = this.resolveSafePath(key);
        await fsp.mkdir(path.dirname(destPath), { recursive: true });
        await fsp.writeFile(destPath, buffer);
        return { key, size: buffer.length };
    }

    getReadStream(key, options) {
        const filePath = this.resolveSafePath(key);
        return fs.createReadStream(filePath, options);
    }

    async stat(key) {
        const filePath = this.resolveSafePath(key);
        const realRoot = await fsp.realpath(this.rootDir);
        const realFile = await fsp.realpath(filePath);
        const prefix = realRoot.endsWith(path.sep) ? realRoot : `${realRoot}${path.sep}`;
        if (!realFile.startsWith(prefix)) {
            throw new Error('PATH_TRAVERSAL_BLOCKED');
        }
        return fsp.stat(realFile);
    }

    async exists(key) {
        try {
            await this.stat(key);
            return true;
        } catch {
            return false;
        }
    }

    async delete(key) {
        if (!isValidStorageKey(key)) return false;
        try {
            const filePath = this.resolveSafePath(key);
            await fsp.unlink(filePath);
            return true;
        } catch (err) {
            if (err.code === 'ENOENT') return false;
            throw err;
        }
    }

    getUrl(key, { disposition, nowMs } = {}) {
        if (!isValidStorageKey(key)) return null;
        const defaultDisposition = key.startsWith('files/') ? 'attachment' : 'inline';
        const disp = ALLOWED_DISPOSITIONS.has(disposition) ? disposition : defaultDisposition;
        const exp = computeStableExpiry(nowMs);
        const sig = signKey(key, exp, disp);
        return `/api/files/${key}?exp=${exp}&d=${disp}&sig=${sig}`;
    }
}
