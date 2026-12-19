import crypto from 'crypto';
import fs from 'fs';
import fsp from 'fs/promises';
import sodium from 'libsodium-wrappers';

const MAGIC = Buffer.from('MCBK', 'ascii'); // 4 bytes
const FORMAT_VERSION = 1;
const FLAG_ENCRYPTED = 0x01;
const CHUNK_SIZE = 64 * 1024; // 64 KiB plaintext per secretstream frame

// Tham số scrypt cố định — chặn CHÍNH XÁC khi restore để chống DoS RAM & downgrade
export const EXPECTED_KDF = Object.freeze({
    kdf: 'scrypt',
    N: 32768,
    r: 8,
    p: 1,
    saltBytes: 32,
    keyLen: 32,
    maxmem: 64 * 1024 * 1024, // 64 MiB (vượt default 32 MiB của Node OpenSSL)
});

// Chạy async trên libuv threadpool -> KHÔNG chặn event loop của Socket.IO / WebRTC
export const deriveKeyAsync = (passphrase, salt) =>
    new Promise((resolve, reject) => {
        crypto.scrypt(
            passphrase,
            salt,
            EXPECTED_KDF.keyLen,
            {
                N: EXPECTED_KDF.N,
                r: EXPECTED_KDF.r,
                p: EXPECTED_KDF.p,
                maxmem: EXPECTED_KDF.maxmem,
            },
            (err, derivedKey) => {
                if (err) return reject(err);
                resolve(derivedKey);
            }
        );
    });

const writeFrame = async (outFd, buf) => {
    const lenBuf = Buffer.alloc(4);
    lenBuf.writeUInt32BE(buf.length, 0);
    await outFd.write(lenBuf);
    await outFd.write(buf);
};

const readExact = async (fd, length, position) => {
    const buf = Buffer.alloc(length);
    let offset = 0;
    while (offset < length) {
        const { bytesRead } = await fd.read(buf, offset, length - offset, position + offset);
        if (bytesRead === 0) break;
        offset += bytesRead;
    }
    return { buf: buf.subarray(0, offset), bytesRead: offset };
};

/**
 * Đóng gói file ZIP sang định dạng .mcbackup (có hoặc không có mã hóa passphrase).
 * Dùng async scrypt (libuv) + libsodium crypto_secretstream_xchacha20poly1305 (64 KiB/chunk).
 */
export const wrapBackupFile = async (zipPath, outPath, passphrase = null, { maxBytes, signal } = {}) => {
    await sodium.ready;
    const encrypted = typeof passphrase === 'string' && passphrase.length > 0;
    const inFd = await fsp.open(zipPath, 'r');
    const outFd = await fsp.open(outPath, 'w');

    let totalWritten = 0;
    const checkLimit = (add) => {
        totalWritten += add;
        if (maxBytes && totalWritten > maxBytes) {
            const err = new Error('Bản sao lưu vượt quá giới hạn dung lượng cho phép');
            err.code = 'BACKUP_SIZE_LIMIT_EXCEEDED';
            throw err;
        }
    };

    try {
        if (!encrypted) {
            const headerObj = { encrypted: false };
            const headerBuf = Buffer.from(JSON.stringify(headerObj), 'utf8');
            const prefix = Buffer.alloc(10);
            MAGIC.copy(prefix, 0);
            prefix.writeUInt8(FORMAT_VERSION, 4);
            prefix.writeUInt8(0, 5);
            prefix.writeUInt32BE(headerBuf.length, 6);
            checkLimit(prefix.length + headerBuf.length);
            await outFd.write(prefix);
            await outFd.write(headerBuf);

            const st = await inFd.stat();
            let pos = 0;
            const buf = Buffer.alloc(CHUNK_SIZE);
            while (pos < st.size) {
                if (signal?.aborted) {
                    const err = new Error('Đã hủy');
                    err.code = 'ABORTED';
                    throw err;
                }
                const { bytesRead } = await inFd.read(buf, 0, CHUNK_SIZE, pos);
                if (bytesRead === 0) break;
                pos += bytesRead;
                checkLimit(bytesRead);
                await outFd.write(buf, 0, bytesRead);
            }
            return { sizeBytes: totalWritten, encrypted: false };
        }

        // Mã hóa: dẫn xuất khóa bằng async scrypt, xóa tham chiếu passphrase ngay sau khi xong
        const salt = crypto.randomBytes(EXPECTED_KDF.saltBytes);
        const keyBuf = await deriveKeyAsync(passphrase, salt);
        passphrase = null;

        const keyU8 = new Uint8Array(keyBuf);
        const { state, header: streamHeader } =
            sodium.crypto_secretstream_xchacha20poly1305_init_push(keyU8);
        keyBuf.fill(0);
        keyU8.fill(0);

        const headerObj = {
            encrypted: true,
            alg: 'xchacha20poly1305',
            kdf: EXPECTED_KDF.kdf,
            kdfParams: {
                N: EXPECTED_KDF.N,
                r: EXPECTED_KDF.r,
                p: EXPECTED_KDF.p,
            },
            salt: salt.toString('base64'),
            streamHeader: Buffer.from(streamHeader).toString('base64'),
            chunkSize: CHUNK_SIZE,
        };

        const headerBuf = Buffer.from(JSON.stringify(headerObj), 'utf8');
        const prefix = Buffer.alloc(10);
        MAGIC.copy(prefix, 0);
        prefix.writeUInt8(FORMAT_VERSION, 4);
        prefix.writeUInt8(FLAG_ENCRYPTED, 5);
        prefix.writeUInt32BE(headerBuf.length, 6);
        checkLimit(prefix.length + headerBuf.length);
        await outFd.write(prefix);
        await outFd.write(headerBuf);

        // Dùng SHA-256 của raw header làm AAD cho chunk đầu (chống giả mạo header)
        const headerHash = new Uint8Array(crypto.createHash('sha256').update(headerBuf).digest());

        const st = await inFd.stat();
        let pos = 0;
        let chunkIndex = 0;
        const buf = Buffer.alloc(CHUNK_SIZE);

        while (pos < st.size || chunkIndex === 0) {
            if (signal?.aborted) {
                const err = new Error('Đã hủy');
                err.code = 'ABORTED';
                throw err;
            }
            const { bytesRead } = await inFd.read(buf, 0, CHUNK_SIZE, pos);
            pos += bytesRead;
            const isFinal = pos >= st.size;
            const tag = isFinal
                ? sodium.crypto_secretstream_xchacha20poly1305_TAG_FINAL
                : sodium.crypto_secretstream_xchacha20poly1305_TAG_MESSAGE;

            const plainChunk = new Uint8Array(buf.subarray(0, bytesRead));
            const aad = chunkIndex === 0 ? headerHash : null;
            const cipherChunk = sodium.crypto_secretstream_xchacha20poly1305_push(
                state,
                plainChunk,
                aad,
                tag
            );
            const frameBuf = Buffer.from(cipherChunk);
            checkLimit(4 + frameBuf.length);
            await writeFrame(outFd, frameBuf);
            chunkIndex++;
            if (isFinal) break;
        }

        return { sizeBytes: totalWritten, encrypted: true };
    } finally {
        await inFd.close().catch(() => {});
        await outFd.close().catch(() => {});
    }
};

/**
 * Đọc header và giải mã/gỡ bọc tệp .mcbackup thành tệp ZIP để xác minh & restore.
 * Chặn chính xác thông số KDF (N===32768, r===8, p===1) và fail-fast ở Chunk 0 nếu sai passphrase.
 */
export const unwrapBackupFile = async (backupPath, destZipPath, passphrase = null, { maxZipBytes, signal } = {}) => {
    await sodium.ready;
    const inFd = await fsp.open(backupPath, 'r');
    const outFd = await fsp.open(destZipPath, 'w');

    try {
        const st = await inFd.stat();
        if (st.size < 10) {
            const err = new Error('Tệp sao lưu không hợp lệ');
            err.code = 'INVALID_BACKUP_FORMAT';
            throw err;
        }

        const { buf: prefix, bytesRead: prefixRead } = await readExact(inFd, 10, 0);
        if (prefixRead < 10 || !prefix.subarray(0, 4).equals(MAGIC)) {
            const err = new Error('Định dạng tệp sao lưu không hợp lệ (sai magic header)');
            err.code = 'INVALID_BACKUP_FORMAT';
            throw err;
        }

        const version = prefix.readUInt8(4);
        const flags = prefix.readUInt8(5);
        const headerLen = prefix.readUInt32BE(6);

        if (version !== FORMAT_VERSION || headerLen === 0 || headerLen > 16384 || 10 + headerLen > st.size) {
            const err = new Error('Header tệp sao lưu không hợp lệ');
            err.code = 'INVALID_BACKUP_FORMAT';
            throw err;
        }

        const { buf: headerBuf, bytesRead: hdrRead } = await readExact(inFd, headerLen, 10);
        if (hdrRead !== headerLen) {
            const err = new Error('Header tệp sao lưu bị cắt cụt');
            err.code = 'INVALID_BACKUP_FORMAT';
            throw err;
        }

        let headerObj;
        try {
            headerObj = JSON.parse(headerBuf.toString('utf8'));
        } catch {
            const err = new Error('Header JSON không hợp lệ');
            err.code = 'INVALID_BACKUP_FORMAT';
            throw err;
        }

        const isEncrypted = (flags & FLAG_ENCRYPTED) !== 0;
        let pos = 10 + headerLen;
        let totalOut = 0;

        if (!isEncrypted) {
            const buf = Buffer.alloc(CHUNK_SIZE);
            while (pos < st.size) {
                if (signal?.aborted) {
                    const err = new Error('Đã hủy');
                    err.code = 'ABORTED';
                    throw err;
                }
                const { bytesRead } = await inFd.read(buf, 0, CHUNK_SIZE, pos);
                if (bytesRead === 0) break;
                pos += bytesRead;
                totalOut += bytesRead;
                if (maxZipBytes && totalOut > maxZipBytes) {
                    const err = new Error('Tệp sao lưu vượt quá giới hạn dung lượng');
                    err.code = 'BACKUP_SIZE_LIMIT_EXCEEDED';
                    throw err;
                }
                await outFd.write(buf, 0, bytesRead);
            }
            return { encrypted: false, zipSizeBytes: totalOut };
        }

        // Xác thực CHÍNH XÁC tham số KDF trước khi gọi scrypt (chống DoS RAM & downgrade)
        const kp = headerObj?.kdfParams || {};
        const salt = typeof headerObj?.salt === 'string' ? Buffer.from(headerObj.salt, 'base64') : null;
        const streamHeader =
            typeof headerObj?.streamHeader === 'string'
                ? Buffer.from(headerObj.streamHeader, 'base64')
                : null;

        if (
            headerObj?.alg !== 'xchacha20poly1305' ||
            headerObj?.kdf !== EXPECTED_KDF.kdf ||
            kp.N !== EXPECTED_KDF.N ||
            kp.r !== EXPECTED_KDF.r ||
            kp.p !== EXPECTED_KDF.p ||
            !salt ||
            salt.length !== EXPECTED_KDF.saltBytes ||
            !streamHeader ||
            streamHeader.length !== sodium.crypto_secretstream_xchacha20poly1305_HEADERBYTES
        ) {
            const err = new Error('Tham số KDF hoặc header mã hóa không được phép');
            err.code = 'INVALID_KDF_PARAMS';
            throw err;
        }

        if (typeof passphrase !== 'string' || passphrase.length === 0) {
            const err = new Error('Bản sao lưu được mã hóa — vui lòng nhập mật khẩu');
            err.code = 'PASSPHRASE_REQUIRED';
            throw err;
        }

        const keyBuf = await deriveKeyAsync(passphrase, salt);
        passphrase = null;

        const keyU8 = new Uint8Array(keyBuf);
        const state = sodium.crypto_secretstream_xchacha20poly1305_init_pull(
            new Uint8Array(streamHeader),
            keyU8
        );
        keyBuf.fill(0);
        keyU8.fill(0);

        const headerHash = new Uint8Array(crypto.createHash('sha256').update(headerBuf).digest());
        const maxFrameLen = CHUNK_SIZE + sodium.crypto_secretstream_xchacha20poly1305_ABYTES + 1024;
        let chunkIndex = 0;
        let sawFinal = false;

        while (pos < st.size) {
            if (signal?.aborted) {
                const err = new Error('Đã hủy');
                err.code = 'ABORTED';
                throw err;
            }
            const { buf: lenBuf, bytesRead: lbRead } = await readExact(inFd, 4, pos);
            if (lbRead < 4) {
                const err = new Error('Dữ liệu mã hóa bị cắt cụt');
                err.code = 'BACKUP_CORRUPTED';
                throw err;
            }
            pos += 4;
            const frameLen = lenBuf.readUInt32BE(0);
            if (frameLen === 0 || frameLen > maxFrameLen || pos + frameLen > st.size) {
                const err = new Error('Khung dữ liệu mã hóa không hợp lệ');
                err.code = 'BACKUP_CORRUPTED';
                throw err;
            }

            const { buf: frameBuf, bytesRead: fbRead } = await readExact(inFd, frameLen, pos);
            if (fbRead !== frameLen) {
                const err = new Error('Khung dữ liệu mã hóa bị cắt cụt');
                err.code = 'BACKUP_CORRUPTED';
                throw err;
            }
            pos += frameLen;

            const aad = chunkIndex === 0 ? headerHash : null;
            let pulled;
            try {
                pulled = sodium.crypto_secretstream_xchacha20poly1305_pull(
                    state,
                    new Uint8Array(frameBuf),
                    aad
                );
            } catch {
                pulled = false;
            }

            if (!pulled) {
                const err = new Error(
                    chunkIndex === 0
                        ? 'Sai mật khẩu bản sao lưu hoặc header bị thay đổi'
                        : 'Dữ liệu bản sao lưu bị hỏng hoặc bị chỉnh sửa'
                );
                err.code = chunkIndex === 0 ? 'INVALID_PASSPHRASE' : 'BACKUP_CORRUPTED';
                throw err;
            }

            const plainBuf = Buffer.from(pulled.message);
            totalOut += plainBuf.length;
            if (maxZipBytes && totalOut > maxZipBytes) {
                const err = new Error('Tệp sao lưu vượt quá giới hạn dung lượng');
                err.code = 'BACKUP_SIZE_LIMIT_EXCEEDED';
                throw err;
            }
            if (plainBuf.length > 0) {
                await outFd.write(plainBuf);
            }

            chunkIndex++;
            if (pulled.tag === sodium.crypto_secretstream_xchacha20poly1305_TAG_FINAL) {
                sawFinal = true;
                break;
            }
        }

        if (!sawFinal || pos !== st.size) {
            const err = new Error('Bản sao lưu bị cắt cụt hoặc chứa dữ liệu thừa');
            err.code = 'BACKUP_CORRUPTED';
            throw err;
        }

        return { encrypted: true, zipSizeBytes: totalOut };
    } finally {
        await inFd.close().catch(() => {});
        await outFd.close().catch(() => {});
    }
};

export const sha256File = (filePath) =>
    new Promise((resolve, reject) => {
        const hash = crypto.createHash('sha256');
        const rs = fs.createReadStream(filePath);
        rs.on('data', (chunk) => hash.update(chunk));
        rs.on('end', () => resolve(hash.digest('hex')));
        rs.on('error', reject);
    });
