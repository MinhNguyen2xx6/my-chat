import crypto from 'crypto';
import fs from 'fs';
import fsp from 'fs/promises';
import BackupConnection from '../../models/BackupConnection.js';
import { encryptCredentials, decryptCredentials } from './keyManager.js';

// Chỉ dùng duy nhất scope drive.file (thư mục MyChat Backups); cần publish OAuth "In production"
export const GOOGLE_DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.file';
const DRIVE_FOLDER_NAME = 'MyChat Backups';
const UPLOAD_CHUNK_SIZE = 4 * 1024 * 1024; // 4 MiB = 16 * 256 KiB

let mockAdapter = null;
export const setGoogleDriveAdapterForTest = (adapter) => {
    mockAdapter = adapter;
};

const getStateSecret = () =>
    process.env.GOOGLE_OAUTH_STATE_SECRET ||
    process.env.BACKUP_HMAC_KEY ||
    'dev-only-google-oauth-state-secret';

export const createOAuthState = (userId) => {
    const payload = {
        userId: String(userId),
        exp: Date.now() + 10 * 60 * 1000,
        nonce: crypto.randomBytes(8).toString('hex'),
    };
    const encoded = Buffer.from(JSON.stringify(payload)).toString('base64url');
    const sig = crypto.createHmac('sha256', getStateSecret()).update(encoded).digest('hex');
    return `${encoded}.${sig}`;
};

export const verifyOAuthState = (state) => {
    if (typeof state !== 'string') return null;
    const parts = state.split('.');
    if (parts.length !== 2) return null;
    const [encoded, sig] = parts;
    if (!/^[a-f0-9]{64}$/i.test(sig)) return null;
    const expected = crypto.createHmac('sha256', getStateSecret()).update(encoded).digest('hex');
    const a = Buffer.from(sig.toLowerCase(), 'hex');
    const b = Buffer.from(expected, 'hex');
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    try {
        const parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
        if (!parsed?.userId || !parsed?.exp || parsed.exp < Date.now()) return null;
        return parsed;
    } catch {
        return null;
    }
};

export const buildGoogleAuthUrl = (userId) => {
    const clientId = process.env.GOOGLE_OAUTH_CLIENT_ID;
    const redirectUri = process.env.GOOGLE_OAUTH_REDIRECT_URI;
    if (!clientId || !redirectUri) {
        const err = new Error('Chưa cấu hình GOOGLE_OAUTH_CLIENT_ID / GOOGLE_OAUTH_REDIRECT_URI');
        err.code = 'GOOGLE_OAUTH_NOT_CONFIGURED';
        throw err;
    }
    const state = createOAuthState(userId);
    const params = new URLSearchParams({
        client_id: clientId,
        redirect_uri: redirectUri,
        response_type: 'code',
        scope: `${GOOGLE_DRIVE_SCOPE} https://www.googleapis.com/auth/userinfo.email`,
        access_type: 'offline',
        prompt: 'consent',
        state,
    });
    return {
        authUrl: `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`,
        state,
    };
};

// KHÔNG nhận redirectUri từ client; dùng hằng số server (hoặc "" cho mobile serverAuthCode)
export const exchangeAuthCode = async ({ code, isMobileSdk = false }) => {
    if (mockAdapter?.exchangeAuthCode) {
        return mockAdapter.exchangeAuthCode({ code, isMobileSdk });
    }
    const clientId = process.env.GOOGLE_OAUTH_CLIENT_ID;
    const clientSecret = process.env.GOOGLE_OAUTH_CLIENT_SECRET;
    if (!clientId || !clientSecret) {
        const err = new Error('Chưa cấu hình Google OAuth trên máy chủ');
        err.code = 'GOOGLE_OAUTH_NOT_CONFIGURED';
        throw err;
    }

    const body = new URLSearchParams({
        code,
        client_id: clientId,
        client_secret: clientSecret,
        redirect_uri: isMobileSdk ? '' : process.env.GOOGLE_OAUTH_REDIRECT_URI || '',
        grant_type: 'authorization_code',
    });

    const resp = await fetch('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body,
    });
    const data = await resp.json();
    if (!resp.ok || !data.access_token) {
        const err = new Error(data.error_description || data.error || 'Đổi mã OAuth thất bại');
        err.code = 'OAUTH_EXCHANGE_FAILED';
        throw err;
    }

    let email = null;
    try {
        const uResp = await fetch('https://www.googleapis.com/oauth2/v2/userinfo', {
            headers: { Authorization: `Bearer ${data.access_token}` },
        });
        if (uResp.ok) {
            const uData = await uResp.json();
            email = uData.email || null;
        }
    } catch {
        // tùy chọn
    }

    return {
        accessToken: data.access_token,
        refreshToken: data.refresh_token || null,
        expiryDate: Date.now() + (Number(data.expires_in) || 3600) * 1000,
        scope: data.scope || GOOGLE_DRIVE_SCOPE,
        email,
    };
};

export const ensureValidAccessToken = async (connDoc, { forceRefresh = false } = {}) => {
    const creds = decryptCredentials(connDoc.encryptedCredentials);
    const needsRefresh =
        forceRefresh || !creds.accessToken || !creds.expiryDate || creds.expiryDate - Date.now() < 5 * 60 * 1000;

    if (!needsRefresh) {
        return { creds, accessToken: creds.accessToken };
    }

    if (!creds.refreshToken) {
        await BackupConnection.updateOne({ _id: connDoc._id }, { $set: { status: 'revoked' } });
        const err = new Error('Thiếu refresh token Google Drive, vui lòng kết nối lại');
        err.code = 'PROVIDER_AUTH_REVOKED';
        throw err;
    }

    let refreshed;
    if (mockAdapter?.refreshToken) {
        refreshed = await mockAdapter.refreshToken(creds.refreshToken);
    } else {
        const body = new URLSearchParams({
            client_id: process.env.GOOGLE_OAUTH_CLIENT_ID || '',
            client_secret: process.env.GOOGLE_OAUTH_CLIENT_SECRET || '',
            refresh_token: creds.refreshToken,
            grant_type: 'refresh_token',
        });
        const resp = await fetch('https://oauth2.googleapis.com/token', {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body,
        });
        const data = await resp.json();
        if (!resp.ok) {
            if (data.error === 'invalid_grant') {
                await BackupConnection.updateOne({ _id: connDoc._id }, { $set: { status: 'revoked' } });
                const err = new Error('Quyền truy cập Google Drive đã bị thu hồi, vui lòng kết nối lại');
                err.code = 'PROVIDER_AUTH_REVOKED';
                throw err;
            }
            const err = new Error(data.error_description || 'Làm mới Google token thất bại');
            err.code = 'OAUTH_REFRESH_FAILED';
            throw err;
        }
        refreshed = {
            accessToken: data.access_token,
            refreshToken: data.refresh_token || creds.refreshToken,
            expiryDate: Date.now() + (Number(data.expires_in) || 3600) * 1000,
        };
    }

    if (refreshed?.error === 'invalid_grant') {
        await BackupConnection.updateOne({ _id: connDoc._id }, { $set: { status: 'revoked' } });
        const err = new Error('Quyền truy cập Google Drive đã bị thu hồi, vui lòng kết nối lại');
        err.code = 'PROVIDER_AUTH_REVOKED';
        throw err;
    }

    const updatedCreds = {
        ...creds,
        accessToken: refreshed.accessToken,
        refreshToken: refreshed.refreshToken || creds.refreshToken,
        expiryDate: refreshed.expiryDate,
    };
    const encryptedCredentials = encryptCredentials(updatedCreds);
    await BackupConnection.updateOne(
        { _id: connDoc._id },
        { $set: { encryptedCredentials, status: 'connected' } }
    );
    connDoc.encryptedCredentials = encryptedCredentials;
    return { creds: updatedCreds, accessToken: updatedCreds.accessToken };
};

export const ensureBackupFolder = async (connDoc) => {
    const { creds, accessToken } = await ensureValidAccessToken(connDoc);
    if (creds.folderId) return creds.folderId;

    let folderId;
    if (mockAdapter?.ensureBackupFolder) {
        folderId = await mockAdapter.ensureBackupFolder(accessToken);
    } else {
        const q = encodeURIComponent(
            `name='${DRIVE_FOLDER_NAME}' and mimeType='application/vnd.google-apps.folder' and trashed=false`
        );
        const searchResp = await fetch(
            `https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id,name)&pageSize=1`,
            { headers: { Authorization: `Bearer ${accessToken}` } }
        );
        const searchData = await searchResp.json();
        if (searchData?.files?.[0]?.id) {
            folderId = searchData.files[0].id;
        } else {
            const createResp = await fetch('https://www.googleapis.com/drive/v3/files?fields=id', {
                method: 'POST',
                headers: {
                    Authorization: `Bearer ${accessToken}`,
                    'Content-Type': 'application/json',
                },
                body: JSON.stringify({
                    name: DRIVE_FOLDER_NAME,
                    mimeType: 'application/vnd.google-apps.folder',
                }),
            });
            const created = await createResp.json();
            if (!createResp.ok || !created.id) {
                throw new Error('Không thể tạo thư mục MyChat Backups trên Google Drive');
            }
            folderId = created.id;
        }
    }

    const updatedCreds = { ...creds, folderId };
    const encryptedCredentials = encryptCredentials(updatedCreds);
    await BackupConnection.updateOne({ _id: connDoc._id }, { $set: { encryptedCredentials } });
    connDoc.encryptedCredentials = encryptedCredentials;
    return folderId;
};

export const abortUploadSession = async (sessionUri) => {
    if (!sessionUri) return;
    if (mockAdapter?.abortUploadSession) {
        await mockAdapter.abortUploadSession(sessionUri);
        return;
    }
    await fetch(sessionUri, { method: 'DELETE' }).catch(() => {});
};

/**
 * Resumable Upload với totalBytes biết trước từ file staging -> Content-Range: bytes X-Y/<totalBytes> từ chunk đầu.
 */
export const uploadStagedFileToDrive = async ({
    connDoc,
    filePath,
    fileName,
    onSessionUri,
    onProgress,
    signal,
}) => {
    const st = await fsp.stat(filePath);
    const totalBytes = st.size;
    const folderId = await ensureBackupFolder(connDoc);

    if (mockAdapter?.uploadStagedFile) {
        const { accessToken } = await ensureValidAccessToken(connDoc);
        return mockAdapter.uploadStagedFile({
            accessToken,
            folderId,
            filePath,
            fileName,
            totalBytes,
            onSessionUri,
            onProgress,
            signal,
        });
    }

    let { accessToken } = await ensureValidAccessToken(connDoc);
    const initResp = await fetch(
        'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&fields=id,name,size',
        {
            method: 'POST',
            headers: {
                Authorization: `Bearer ${accessToken}`,
                'Content-Type': 'application/json; charset=UTF-8',
                'X-Upload-Content-Type': 'application/octet-stream',
                'X-Upload-Content-Length': String(totalBytes),
            },
            body: JSON.stringify({
                name: fileName,
                parents: [folderId],
            }),
            signal,
        }
    );

    if (!initResp.ok) {
        throw new Error(`Không thể khởi tạo phiên tải lên Google Drive (${initResp.status})`);
    }
    const sessionUri = initResp.headers.get('location');
    if (!sessionUri) throw new Error('Google Drive không trả về sessionUri');
    if (onSessionUri) await onSessionUri(sessionUri);

    const fd = await fsp.open(filePath, 'r');
    try {
        let offset = 0;
        while (offset < totalBytes) {
            if (signal?.aborted) {
                await abortUploadSession(sessionUri);
                const err = new Error('Đã hủy tải lên Google Drive');
                err.code = 'ABORTED';
                throw err;
            }

            ({ accessToken } = await ensureValidAccessToken(connDoc));
            const len = Math.min(UPLOAD_CHUNK_SIZE, totalBytes - offset);
            const buf = Buffer.alloc(len);
            const { bytesRead } = await fd.read(buf, 0, len, offset);
            const chunk = buf.subarray(0, bytesRead);
            const end = offset + bytesRead - 1;

            const putChunk = async (token) =>
                fetch(sessionUri, {
                    method: 'PUT',
                    headers: {
                        Authorization: `Bearer ${token}`,
                        'Content-Length': String(bytesRead),
                        'Content-Range': `bytes ${offset}-${end}/${totalBytes}`,
                    },
                    body: chunk,
                    signal,
                });

            let resp = await putChunk(accessToken);
            if (resp.status === 401) {
                ({ accessToken } = await ensureValidAccessToken(connDoc, { forceRefresh: true }));
                resp = await putChunk(accessToken);
            }

            if (resp.status === 308) {
                offset += bytesRead;
                if (onProgress) await onProgress(offset, totalBytes);
                continue;
            }

            if (resp.status === 200 || resp.status === 201) {
                const fileData = await resp.json();
                offset += bytesRead;
                if (onProgress) await onProgress(offset, totalBytes);
                return {
                    fileId: fileData.id,
                    fileName: fileData.name || fileName,
                    sizeBytes: totalBytes,
                };
            }

            await abortUploadSession(sessionUri);
            throw new Error(`Google Drive trả lỗi ${resp.status} khi tải chunk`);
        }

        throw new Error('Phiên tải lên Google Drive kết thúc bất thường');
    } catch (err) {
        if (err.name === 'AbortError' || signal?.aborted) {
            await abortUploadSession(sessionUri);
        }
        throw err;
    } finally {
        await fd.close().catch(() => {});
    }
};

export const listDriveBackups = async (connDoc) => {
    const folderId = await ensureBackupFolder(connDoc);
    const { accessToken } = await ensureValidAccessToken(connDoc);

    if (mockAdapter?.listFiles) {
        return mockAdapter.listFiles({ accessToken, folderId });
    }

    const q = encodeURIComponent(`'${folderId}' in parents and trashed=false`);
    const resp = await fetch(
        `https://www.googleapis.com/drive/v3/files?q=${q}&orderBy=createdTime desc&pageSize=50&fields=files(id,name,size,createdTime,modifiedTime)`,
        { headers: { Authorization: `Bearer ${accessToken}` } }
    );
    if (!resp.ok) throw new Error(`Không thể lấy danh sách bản sao lưu (${resp.status})`);
    const data = await resp.json();
    return (data.files || []).map((f) => ({
        fileId: f.id,
        fileName: f.name,
        sizeBytes: Number(f.size) || 0,
        createdAt: f.createdTime,
    }));
};

export const deleteDriveBackup = async (connDoc, fileId) => {
    const folderId = await ensureBackupFolder(connDoc);
    const { accessToken } = await ensureValidAccessToken(connDoc);

    if (mockAdapter?.deleteFile) {
        return mockAdapter.deleteFile({ accessToken, folderId, fileId });
    }

    // Xác minh file thuộc đúng thư mục MyChat Backups của app
    const metaResp = await fetch(
        `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?fields=id,parents`,
        { headers: { Authorization: `Bearer ${accessToken}` } }
    );
    if (metaResp.status === 404) {
        const err = new Error('Không tìm thấy tệp trên Google Drive');
        err.code = 'NOT_FOUND';
        throw err;
    }
    const meta = await metaResp.json();
    if (!meta?.parents?.includes(folderId)) {
        const err = new Error('Tệp không thuộc thư mục sao lưu của MyChat');
        err.code = 'FORBIDDEN';
        throw err;
    }

    const delResp = await fetch(
        `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}`,
        { method: 'DELETE', headers: { Authorization: `Bearer ${accessToken}` } }
    );
    if (!delResp.ok && delResp.status !== 204) {
        throw new Error(`Không thể xóa tệp trên Google Drive (${delResp.status})`);
    }
};

export const downloadDriveFileToPath = async ({ connDoc, fileId, destPath, maxBytes, signal }) => {
    const folderId = await ensureBackupFolder(connDoc);
    const { accessToken } = await ensureValidAccessToken(connDoc);

    if (mockAdapter?.downloadFileToPath) {
        return mockAdapter.downloadFileToPath({ accessToken, folderId, fileId, destPath, maxBytes, signal });
    }

    const resp = await fetch(
        `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media`,
        { headers: { Authorization: `Bearer ${accessToken}` }, signal }
    );
    if (!resp.ok || !resp.body) {
        throw new Error(`Không thể tải bản sao lưu từ Google Drive (${resp.status})`);
    }

    const ws = fs.createWriteStream(destPath);
    let total = 0;
    try {
        for await (const chunk of resp.body) {
            if (signal?.aborted) {
                const err = new Error('Đã hủy tải xuống');
                err.code = 'ABORTED';
                throw err;
            }
            total += chunk.length;
            if (maxBytes && total > maxBytes) {
                const err = new Error('Bản sao lưu vượt quá giới hạn 80MB');
                err.code = 'BACKUP_SIZE_LIMIT_EXCEEDED';
                throw err;
            }
            if (!ws.write(chunk)) {
                await new Promise((r) => ws.once('drain', r));
            }
        }
        await new Promise((resolve, reject) => {
            ws.end(() => resolve());
            ws.on('error', reject);
        });
        return total;
    } catch (err) {
        ws.destroy();
        await fsp.unlink(destPath).catch(() => {});
        throw err;
    }
};

export const revokeGoogleConnection = async (connDoc) => {
    try {
        const creds = decryptCredentials(connDoc.encryptedCredentials);
        const token = creds.refreshToken || creds.accessToken;
        if (token && !mockAdapter) {
            await fetch(`https://oauth2.googleapis.com/revoke?token=${encodeURIComponent(token)}`, {
                method: 'POST',
            }).catch(() => {});
        }
    } catch {
        // bỏ qua lỗi giải mã/revoke khi xóa kết nối
    }
};
