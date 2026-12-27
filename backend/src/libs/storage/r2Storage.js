import fs from 'fs';
import fsp from 'fs/promises';
import crypto from 'crypto';
import {
    S3Client,
    PutObjectCommand,
    GetObjectCommand,
    HeadObjectCommand,
    DeleteObjectCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import {
    isValidStorageKey,
    computeStableExpiry,
    signKey,
} from './localStorage.js';

const ALLOWED_CATEGORIES = new Set(['images', 'videos', 'audios', 'files', 'avatars']);
const ALLOWED_DISPOSITIONS = new Set(['inline', 'attachment']);

/**
 * Cloudflare R2 Storage Driver (kích hoạt bằng STORAGE_DRIVER=r2).
 * Không dùng public custom domain cho file chat; dùng Stable Signed URL nội bộ
 * kết hợp Presigned URL ngắn hạn (15 phút) từ R2 để giữ tương thích cache RN/MMKV.
 */
export class R2StorageDriver {
    constructor({ accountId, bucketName, accessKeyId, secretAccessKey, prefix = '' } = {}) {
        const acc = accountId || process.env.R2_ACCOUNT_ID || '';
        if (!/^[a-f0-9]{32}$/i.test(acc)) {
            throw new Error('R2_ACCOUNT_ID không hợp lệ (cần đúng 32 ký tự hex)');
        }
        this.bucketName = bucketName || process.env.R2_BUCKET_NAME;
        if (!this.bucketName) {
            throw new Error('Thiếu R2_BUCKET_NAME');
        }
        this.prefix = prefix ? `${prefix.replace(/^\/+|\/+$/g, '')}/` : '';
        this.isRemote = true;
        this.client = new S3Client({
            region: 'auto',
            endpoint: `https://${acc}.r2.cloudflarestorage.com`,
            credentials: {
                accessKeyId: accessKeyId || process.env.R2_ACCESS_KEY_ID || '',
                secretAccessKey: secretAccessKey || process.env.R2_SECRET_ACCESS_KEY || '',
            },
        });
    }

    _objectKey(key) {
        if (!isValidStorageKey(key)) throw new Error('INVALID_STORAGE_KEY');
        return `${this.prefix}${key}`;
    }

    async save({ tempFilePath, category, ext, mimeType }) {
        if (!ALLOWED_CATEGORIES.has(category)) throw new Error('INVALID_STORAGE_CATEGORY');
        const cleanExt = String(ext || '').toLowerCase().replace(/^\./, '');
        if (!/^[a-z0-9]{1,8}$/.test(cleanExt)) throw new Error('INVALID_STORAGE_EXT');

        const filename = `${crypto.randomBytes(16).toString('hex')}.${cleanExt}`;
        const key = `${category}/${filename}`;
        const st = await fsp.stat(tempFilePath);
        const body = fs.createReadStream(tempFilePath);

        try {
            await this.client.send(
                new PutObjectCommand({
                    Bucket: this.bucketName,
                    Key: this._objectKey(key),
                    Body: body,
                    ContentLength: st.size,
                    ContentType: mimeType || 'application/octet-stream',
                })
            );
            return { key, size: st.size };
        } finally {
            await fsp.unlink(tempFilePath).catch(() => {});
        }
    }

    async saveBuffer({ buffer, category, ext, mimeType }) {
        if (!ALLOWED_CATEGORIES.has(category)) throw new Error('INVALID_STORAGE_CATEGORY');
        const cleanExt = String(ext || '').toLowerCase().replace(/^\./, '');
        if (!/^[a-z0-9]{1,8}$/.test(cleanExt)) throw new Error('INVALID_STORAGE_EXT');

        const filename = `${crypto.randomBytes(16).toString('hex')}.${cleanExt}`;
        const key = `${category}/${filename}`;
        await this.client.send(
            new PutObjectCommand({
                Bucket: this.bucketName,
                Key: this._objectKey(key),
                Body: buffer,
                ContentLength: buffer.length,
                ContentType: mimeType || 'application/octet-stream',
            })
        );
        return { key, size: buffer.length };
    }

    async stat(key) {
        const res = await this.client.send(
            new HeadObjectCommand({
                Bucket: this.bucketName,
                Key: this._objectKey(key),
            })
        );
        return { size: Number(res.ContentLength) || 0, contentType: res.ContentType };
    }

    async exists(key) {
        try {
            await this.stat(key);
            return true;
        } catch {
            return false;
        }
    }

    async getReadStreamAsync(key, options = {}) {
        const range =
            options.start !== undefined && options.end !== undefined
                ? `bytes=${options.start}-${options.end}`
                : undefined;
        const res = await this.client.send(
            new GetObjectCommand({
                Bucket: this.bucketName,
                Key: this._objectKey(key),
                ...(range ? { Range: range } : {}),
            })
        );
        return res.Body;
    }

    async getPresignedUrl(key, { expiresInSec = 900, disposition = 'inline', filename } = {}) {
        const cmd = new GetObjectCommand({
            Bucket: this.bucketName,
            Key: this._objectKey(key),
            ResponseContentDisposition:
                disposition === 'attachment'
                    ? `attachment${filename ? `; filename="${filename}"` : ''}`
                    : 'inline',
        });
        return getSignedUrl(this.client, cmd, { expiresIn: expiresInSec });
    }

    async delete(key) {
        if (!isValidStorageKey(key)) return false;
        await this.client.send(
            new DeleteObjectCommand({
                Bucket: this.bucketName,
                Key: this._objectKey(key),
            })
        );
        return true;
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
