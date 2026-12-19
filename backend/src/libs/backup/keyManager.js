import crypto from 'crypto';

let warnedMaster = false;
let warnedHmac = false;

const parseKeyMap = (jsonEnv, singleEnv, fallbackDevKey, envName, warnFlagSetter) => {
    const map = {};
    if (process.env[jsonEnv]) {
        try {
            const parsed = JSON.parse(process.env[jsonEnv]);
            for (const [k, v] of Object.entries(parsed)) {
                if (typeof v === 'string' && /^[a-f0-9]{64}$/i.test(v)) {
                    map[k] = Buffer.from(v, 'hex');
                }
            }
        } catch (err) {
            throw new Error(`${jsonEnv} không phải JSON hợp lệ: ${err.message}`);
        }
    }
    if (process.env[singleEnv]) {
        const hex = process.env[singleEnv].trim();
        if (!/^[a-f0-9]{64}$/i.test(hex)) {
            throw new Error(`${singleEnv} phải là chuỗi 64 ký tự hex (32 bytes)`);
        }
        if (!map.v1) map.v1 = Buffer.from(hex, 'hex');
    }
    if (Object.keys(map).length === 0) {
        if (process.env.NODE_ENV === 'production') {
            throw new Error(`${envName} bắt buộc phải được cấu hình ở production`);
        }
        warnFlagSetter();
        map.v1 = crypto.createHash('sha256').update(fallbackDevKey).digest();
    }
    return map;
};

const getMasterKeys = () =>
    parseKeyMap(
        'BACKUP_MASTER_KEYS',
        'BACKUP_MASTER_KEY',
        'dev-only-backup-master-key-do-not-use-in-prod',
        'BACKUP_MASTER_KEY',
        () => {
            if (!warnedMaster && process.env.NODE_ENV !== 'test') {
                warnedMaster = true;
                console.warn('[backup] BACKUP_MASTER_KEY chưa đặt — đang dùng khóa dev tạm thời');
            }
        }
    );

const getHmacKeys = () =>
    parseKeyMap(
        'BACKUP_HMAC_KEYS',
        'BACKUP_HMAC_KEY',
        'dev-only-backup-hmac-key-do-not-use-in-prod',
        'BACKUP_HMAC_KEY',
        () => {
            if (!warnedHmac && process.env.NODE_ENV !== 'test') {
                warnedHmac = true;
                console.warn('[backup] BACKUP_HMAC_KEY chưa đặt — đang dùng khóa dev tạm thời');
            }
        }
    );

export const encryptCredentials = (obj) => {
    const keys = getMasterKeys();
    const activeVersion = process.env.BACKUP_ACTIVE_KEY_VERSION || 'v1';
    const key = keys[activeVersion];
    if (!key) throw new Error(`Không tìm thấy BACKUP_MASTER_KEY phiên bản ${activeVersion}`);

    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const plaintext = Buffer.from(JSON.stringify(obj), 'utf8');
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const authTag = cipher.getAuthTag();

    return {
        keyVersion: activeVersion,
        iv: iv.toString('base64'),
        authTag: authTag.toString('base64'),
        ciphertext: ciphertext.toString('base64'),
    };
};

export const decryptCredentials = (enc) => {
    if (!enc || !enc.iv || !enc.authTag || !enc.ciphertext) {
        throw new Error('Dữ liệu credentials đã mã hóa không hợp lệ');
    }
    const keys = getMasterKeys();
    const version = enc.keyVersion || 'v1';
    const key = keys[version];
    if (!key) throw new Error(`Không tìm thấy khóa giải mã phiên bản ${version}`);

    const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(enc.iv, 'base64'));
    decipher.setAuthTag(Buffer.from(enc.authTag, 'base64'));
    const plaintext = Buffer.concat([
        decipher.update(Buffer.from(enc.ciphertext, 'base64')),
        decipher.final(),
    ]);
    return JSON.parse(plaintext.toString('utf8'));
};

// Canonical JSON: sắp xếp đệ quy key theo thứ tự từ điển cố định để verify HMAC ổn định
export const canonicalJson = (value) => {
    if (value === null || typeof value !== 'object') {
        return JSON.stringify(value);
    }
    if (Array.isArray(value)) {
        return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
    }
    const sortedKeys = Object.keys(value)
        .filter((k) => value[k] !== undefined)
        .sort();
    const pairs = sortedKeys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`);
    return `{${pairs.join(',')}}`;
};

export const signManifest = (manifestWithoutSig) => {
    const keys = getHmacKeys();
    const sigKeyId = process.env.BACKUP_HMAC_ACTIVE_KEY_ID || 'v1';
    const key = keys[sigKeyId];
    if (!key) throw new Error(`Không tìm thấy BACKUP_HMAC_KEY phiên bản ${sigKeyId}`);

    const body = { ...manifestWithoutSig, sigKeyId };
    delete body.sig;
    const sig = crypto.createHmac('sha256', key).update(canonicalJson(body)).digest('hex');
    return { ...body, sig };
};

export const verifyManifestSignature = (manifest) => {
    if (!manifest || typeof manifest !== 'object') return false;
    const { sig, sigKeyId } = manifest;
    if (typeof sig !== 'string' || !/^[a-f0-9]{64}$/i.test(sig)) return false;
    if (typeof sigKeyId !== 'string' || !sigKeyId) return false;

    const keys = getHmacKeys();
    const key = keys[sigKeyId];
    if (!key) return false;

    const body = { ...manifest };
    delete body.sig;
    const expected = crypto.createHmac('sha256', key).update(canonicalJson(body)).digest('hex');
    const a = Buffer.from(sig.toLowerCase(), 'hex');
    const b = Buffer.from(expected, 'hex');
    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
};
