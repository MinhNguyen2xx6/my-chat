import multer from 'multer';
import crypto from 'crypto';
import fs from 'fs';
import fsp from 'fs/promises';
import path from 'path';
import { fileTypeFromFile } from 'file-type';
import yauzl from 'yauzl-promise';
import { getStorage, DEFAULT_UPLOADS_DIR } from '../libs/storage/index.js';

export const uploadsDir = DEFAULT_UPLOADS_DIR;
const getTempDir = () => {
    const dir = path.join(getStorage().getRootDir(), '.tmp');
    fs.mkdirSync(dir, { recursive: true });
    return dir;
};

export const getBackupTempDir = () => {
    const dir = process.env.BACKUP_TEMP_DIR || '/tmp/mychat-backups';
    fs.mkdirSync(dir, { recursive: true });
    return dir;
};

// Giới hạn dung lượng theo từng loại (đều <= 80 MiB để lọt trần 100 MB của Cloudflare Free)
export const MAX_SIZE_BY_KIND = {
    image: 10 * 1024 * 1024, // 10 MB
    audio: 15 * 1024 * 1024, // 15 MB
    file: 25 * 1024 * 1024,  // 25 MB
    video: 50 * 1024 * 1024, // 50 MB
};

export const MAX_BACKUP_BYTES = 80 * 1024 * 1024; // 80 MiB (khớp Export cap = Upload cap)

const BLOCKED_EXTENSIONS = new Set([
    '.html', '.htm', '.svg', '.js', '.mjs', '.cjs', '.jsx', '.ts',
    '.exe', '.dll', '.sh', '.bash', '.bat', '.cmd', '.ps1', '.apk', '.php', '.phtml',
]);

// Bảng tương thích (kind, detectedMime) -> { ext, mimeType, category }
const IMAGE_MIMES = {
    'image/jpeg': { ext: 'jpg', mimeType: 'image/jpeg' },
    'image/png': { ext: 'png', mimeType: 'image/png' },
    'image/webp': { ext: 'webp', mimeType: 'image/webp' },
    'image/gif': { ext: 'gif', mimeType: 'image/gif' },
};

const AUDIO_MIMES = {
    'audio/mpeg': { ext: 'mp3', mimeType: 'audio/mpeg' },
    'audio/mp4': { ext: 'm4a', mimeType: 'audio/mp4' },
    'video/mp4': { ext: 'm4a', mimeType: 'audio/mp4' }, // Voice note Android m4a/aac trong container mp4
    'audio/aac': { ext: 'aac', mimeType: 'audio/aac' },
    'audio/ogg': { ext: 'ogg', mimeType: 'audio/ogg' },
    'audio/opus': { ext: 'ogg', mimeType: 'audio/ogg' },
    'audio/wav': { ext: 'wav', mimeType: 'audio/wav' },
    'audio/vnd.wave': { ext: 'wav', mimeType: 'audio/wav' },
    'audio/webm': { ext: 'webm', mimeType: 'audio/webm' },
    'video/webm': { ext: 'webm', mimeType: 'audio/webm' }, // Audio-only WebM
    'audio/3gpp': { ext: '3gp', mimeType: 'audio/3gpp' },
    'video/3gpp': { ext: '3gp', mimeType: 'audio/3gpp' },
};

const VIDEO_MIMES = {
    'video/mp4': { ext: 'mp4', mimeType: 'video/mp4' },
    'video/webm': { ext: 'webm', mimeType: 'video/webm' },
    'video/quicktime': { ext: 'mov', mimeType: 'video/quicktime' },
};

const FILE_MIMES = {
    'application/pdf': { ext: 'pdf', mimeType: 'application/pdf' },
    'application/zip': { ext: 'zip', mimeType: 'application/zip' },
    'application/x-cfb': { ext: 'doc', mimeType: 'application/msword' },
    'application/x-rar-compressed': { ext: 'rar', mimeType: 'application/vnd.rar' },
    'application/vnd.rar': { ext: 'rar', mimeType: 'application/vnd.rar' },
    'application/x-7z-compressed': { ext: '7z', mimeType: 'application/x-7z-compressed' },
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document': {
        ext: 'docx',
        mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    },
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': {
        ext: 'xlsx',
        mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    },
    'application/vnd.openxmlformats-officedocument.presentationml.presentation': {
        ext: 'pptx',
        mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    },
};

export const sanitizeOriginalName = (rawName) => {
    if (!rawName || typeof rawName !== 'string') return 'file';
    // Multer nhận tên file ở latin1; chỉ chuyển UTF-8 nếu hợp lệ
    let name = rawName;
    try {
        const decoded = Buffer.from(rawName, 'latin1').toString('utf8');
        if (!decoded.includes('\uFFFD')) name = decoded;
    } catch {
        // giữ nguyên
    }
    name = path.basename(name.replace(/\\/g, '/'));
    // Loại bỏ ký tự điều khiển
    name = name.replace(/[\x00-\x1f\x7f]/g, '').trim();
    if (!name || name === '.' || name === '..') return 'file';
    return name.slice(0, 180);
};

// Kiểm tra file text thuần UTF-8 (cho .txt / .csv khi magic bytes không tồn tại)
const isValidPlainTextFile = async (filePath) => {
    const fd = await fsp.open(filePath, 'r');
    try {
        const buf = Buffer.alloc(8192);
        const { bytesRead } = await fd.read(buf, 0, buf.length, 0);
        const slice = buf.subarray(0, bytesRead);
        if (slice.includes(0x00)) return false; // binary file
        const text = slice.toString('utf8');
        if (text.includes('\uFFFD')) return false;
        // Chặn HTML/SVG giả dạng txt
        if (/^\s*<(?:!doctype\s+html|html|svg|script)\b/i.test(text)) return false;
        return true;
    } finally {
        await fd.close();
    }
};

// Kiểm tra cấu trúc OOXML bên trong file ZIP để phân biệt docx/xlsx/pptx thật
const detectOoxmlInsideZip = async (filePath) => {
    let zip;
    try {
        zip = await yauzl.open(filePath);
        let hasContentTypes = false;
        let kind = null;
        let count = 0;
        for await (const entry of zip) {
            count++;
            if (count > 500) break;
            if (entry.filename === '[Content_Types].xml') hasContentTypes = true;
            if (entry.filename.startsWith('word/')) kind = 'docx';
            else if (entry.filename.startsWith('xl/')) kind = 'xlsx';
            else if (entry.filename.startsWith('ppt/')) kind = 'pptx';
            if (hasContentTypes && kind) break;
        }
        if (hasContentTypes && kind) {
            if (kind === 'docx') {
                return {
                    ext: 'docx',
                    mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
                };
            }
            if (kind === 'xlsx') {
                return {
                    ext: 'xlsx',
                    mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
                };
            }
            if (kind === 'pptx') {
                return {
                    ext: 'pptx',
                    mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
                };
            }
        }
        return null;
    } catch {
        return null;
    } finally {
        if (zip) await zip.close().catch(() => {});
    }
};

export const inferKindFromMime = (mime = '') => {
    if (mime.startsWith('image/')) return 'image';
    if (mime.startsWith('audio/')) return 'audio';
    if (mime.startsWith('video/')) return 'video';
    return 'file';
};

export const kindToCategory = (kind) => {
    switch (kind) {
        case 'image':
            return 'images';
        case 'video':
            return 'videos';
        case 'audio':
            return 'audios';
        default:
            return 'files';
    }
};

/**
 * Xác thực file bằng magic bytes (file-type) theo `kind`, sinh `ext` từ kết quả detect.
 * Trả về { kind, category, ext, mimeType } hoặc null nếu không hợp lệ.
 */
export const detectAndValidateFile = async (filePath, { kind, clientMime = '', originalName = '' } = {}) => {
    const cleanName = sanitizeOriginalName(originalName);
    const clientExt = path.extname(cleanName).toLowerCase();
    if (BLOCKED_EXTENSIONS.has(clientExt)) {
        return null;
    }

    const detected = await fileTypeFromFile(filePath);
    const targetKind = ['image', 'audio', 'video', 'file'].includes(kind)
        ? kind
        : inferKindFromMime(detected?.mime || clientMime);

    if (targetKind === 'image') {
        if (!detected || !IMAGE_MIMES[detected.mime]) return null;
        return { kind: 'image', category: 'images', ...IMAGE_MIMES[detected.mime] };
    }

    if (targetKind === 'audio') {
        if (!detected || !AUDIO_MIMES[detected.mime]) return null;
        return { kind: 'audio', category: 'audios', ...AUDIO_MIMES[detected.mime] };
    }

    if (targetKind === 'video') {
        if (!detected || !VIDEO_MIMES[detected.mime]) return null;
        return { kind: 'video', category: 'videos', ...VIDEO_MIMES[detected.mime] };
    }

    // targetKind === 'file'
    if (detected) {
        if (detected.mime === 'application/zip') {
            const ooxml = await detectOoxmlInsideZip(filePath);
            if (ooxml) return { kind: 'file', category: 'files', ...ooxml };
            return { kind: 'file', category: 'files', ext: 'zip', mimeType: 'application/zip' };
        }
        if (FILE_MIMES[detected.mime]) {
            const info = FILE_MIMES[detected.mime];
            if (detected.mime === 'application/x-cfb') {
                // Phân biệt doc/xls/ppt an toàn trong allowlist CFB
                if (clientExt === '.xls') {
                    return { kind: 'file', category: 'files', ext: 'xls', mimeType: 'application/vnd.ms-excel' };
                }
                if (clientExt === '.ppt') {
                    return { kind: 'file', category: 'files', ext: 'ppt', mimeType: 'application/vnd.ms-powerpoint' };
                }
            }
            return { kind: 'file', category: 'files', ...info };
        }
        return null;
    }

    // Không có magic bytes -> chỉ chấp nhận .txt hoặc .csv là UTF-8 thuần hợp lệ
    if (clientExt === '.txt' || clientExt === '.csv' || clientMime === 'text/plain' || clientMime === 'text/csv') {
        if (!(await isValidPlainTextFile(filePath))) return null;
        const isCsv = clientExt === '.csv' || clientMime === 'text/csv';
        return {
            kind: 'file',
            category: 'files',
            ext: isCsv ? 'csv' : 'txt',
            mimeType: isCsv ? 'text/csv' : 'text/plain',
        };
    }

    return null;
};

const tempStorage = multer.diskStorage({
    destination: (req, file, cb) => cb(null, getTempDir()),
    filename: (req, file, cb) => cb(null, `up-${crypto.randomBytes(16).toString('hex')}`),
});

const rawImageUpload = multer({
    storage: tempStorage,
    limits: { fileSize: MAX_SIZE_BY_KIND.image, files: 1 },
});

const rawAttachmentUpload = multer({
    storage: tempStorage,
    limits: { fileSize: MAX_SIZE_BY_KIND.video, files: 1 },
});

const backupDiskStorage = multer.diskStorage({
    destination: (req, file, cb) => cb(null, getBackupTempDir()),
    filename: (req, file, cb) => cb(null, `restore-up-${crypto.randomBytes(16).toString('hex')}.mcbackup`),
});

const rawBackupUpload = multer({
    storage: backupDiskStorage,
    limits: { fileSize: MAX_BACKUP_BYTES, files: 1 },
});

const unlinkQuiet = (p) => {
    if (p) fs.unlink(p, () => {});
};

// Middleware upload ảnh (QR scan, group avatar, /messages/image tương thích ngược)
export const uploadImage = (req, res, next) => {
    rawImageUpload.single('image')(req, res, async (err) => {
        if (err) {
            if (err.code === 'LIMIT_FILE_SIZE') {
                return res.status(400).json({ message: 'Ảnh quá lớn (tối đa 10MB)' });
            }
            console.error('Loi upload anh', err);
            return res.status(500).json({ message: 'Lỗi khi tải ảnh lên' });
        }
        if (!req.file) return next();

        try {
            const validated = await detectAndValidateFile(req.file.path, {
                kind: 'image',
                clientMime: req.file.mimetype,
                originalName: req.file.originalname,
            });
            if (!validated) {
                unlinkQuiet(req.file.path);
                return res.status(400).json({ message: 'Chỉ hỗ trợ ảnh JPG, PNG, WEBP, GIF hợp lệ' });
            }
            req.fileMeta = {
                ...validated,
                fileName: sanitizeOriginalName(req.file.originalname),
                size: req.file.size,
            };
            return next();
        } catch (e) {
            unlinkQuiet(req.file.path);
            console.error('Loi xac thuc anh', e);
            return res.status(500).json({ message: 'Lỗi khi xác thực ảnh' });
        }
    });
};

// Middleware upload đa phương tiện (/messages/file)
export const uploadAttachment = (req, res, next) => {
    rawAttachmentUpload.single('file')(req, res, async (err) => {
        if (err) {
            if (err.code === 'LIMIT_FILE_SIZE') {
                return res.status(400).json({ message: 'Tệp quá lớn (tối đa 50MB)' });
            }
            console.error('Loi upload tep', err);
            return res.status(500).json({ message: 'Lỗi khi tải tệp lên' });
        }
        if (!req.file) return next();

        try {
            const requestedKind = typeof req.body?.kind === 'string' ? req.body.kind.trim().toLowerCase() : undefined;
            if (requestedKind && !['image', 'audio', 'video', 'file'].includes(requestedKind)) {
                unlinkQuiet(req.file.path);
                return res.status(400).json({ message: 'kind không hợp lệ (image, audio, video, file)' });
            }

            const validated = await detectAndValidateFile(req.file.path, {
                kind: requestedKind,
                clientMime: req.file.mimetype,
                originalName: req.file.originalname,
            });
            if (!validated) {
                unlinkQuiet(req.file.path);
                return res.status(400).json({ message: 'Định dạng tệp không được hỗ trợ hoặc không hợp lệ' });
            }

            const maxAllowed = MAX_SIZE_BY_KIND[validated.kind];
            if (req.file.size > maxAllowed) {
                unlinkQuiet(req.file.path);
                const maxMb = Math.round(maxAllowed / (1024 * 1024));
                return res.status(400).json({ message: `Tệp ${validated.kind} quá lớn (tối đa ${maxMb}MB)` });
            }

            req.fileMeta = {
                ...validated,
                fileName: sanitizeOriginalName(req.file.originalname),
                size: req.file.size,
            };
            return next();
        } catch (e) {
            unlinkQuiet(req.file.path);
            console.error('Loi xac thuc tep', e);
            return res.status(500).json({ message: 'Lỗi khi xác thực tệp' });
        }
    });
};

// Middleware upload bản sao lưu .mcbackup (tối đa 80 MiB)
export const uploadBackupFile = (req, res, next) => {
    rawBackupUpload.single('backup')(req, res, (err) => {
        if (err) {
            if (err.code === 'LIMIT_FILE_SIZE') {
                return res.status(400).json({ message: 'Tệp sao lưu quá lớn (tối đa 80MB)' });
            }
            console.error('Loi upload backup', err);
            return res.status(500).json({ message: 'Lỗi khi tải tệp sao lưu lên' });
        }
        return next();
    });
};
