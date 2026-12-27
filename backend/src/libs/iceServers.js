import crypto from 'crypto';

const DEFAULT_STUN_URLS = ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'];
const TURN_CREDENTIAL_TTL_SEC = Math.max(parseInt(process.env.TURN_CREDENTIAL_TTL_SEC, 10) || 3600, 300); // Mặc định 1 giờ

const parseList = (raw, fallback = []) => {
    if (!raw || typeof raw !== 'string') return fallback;
    const arr = raw
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
    return arr.length > 0 ? arr : fallback;
};

// Sinh ephemeral HMAC-SHA1 credentials chuẩn coturn use-auth-secret
export const buildCoturnIceServers = (userId) => {
    const turnUrls = parseList(process.env.TURN_URLS);
    const turnSecret = process.env.TURN_SECRET;
    if (turnUrls.length === 0 || !turnSecret) return [];

    const expiry = Math.floor(Date.now() / 1000) + TURN_CREDENTIAL_TTL_SEC;
    const username = `${expiry}:${String(userId)}`;
    const credential = crypto.createHmac('sha1', turnSecret).update(username).digest('base64');

    return [{ urls: turnUrls, username, credential }];
};

// Lấy short-lived TURN credentials từ Cloudflare Calls TURN (chạy xuyên CGNAT)
export const fetchCloudflareTurnIceServers = async () => {
    const tokenId = process.env.CLOUDFLARE_TURN_TOKEN_ID;
    const apiToken = process.env.CLOUDFLARE_TURN_API_TOKEN;
    if (!tokenId || !apiToken) return [];

    const url = `https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(
        tokenId
    )}/credentials/generate-ice-servers`;

    const resp = await fetch(url, {
        method: 'POST',
        headers: {
            Authorization: `Bearer ${apiToken}`,
            'Content-Type': 'application/json',
        },
        body: JSON.stringify({ ttl: TURN_CREDENTIAL_TTL_SEC }),
    });

    if (!resp.ok) {
        throw new Error(`Cloudflare TURN API error: ${resp.status}`);
    }
    const data = await resp.json();
    return Array.isArray(data?.iceServers) ? data.iceServers : [];
};

export const getIceServersForUser = async (userId) => {
    const stunUrls = parseList(process.env.STUN_URLS, DEFAULT_STUN_URLS);
    const servers = [{ urls: stunUrls }];

    const provider = (process.env.TURN_PROVIDER || '').trim().toLowerCase();
    try {
        if (provider === 'cloudflare') {
            const cfServers = await fetchCloudflareTurnIceServers();
            servers.push(...cfServers);
        } else if (provider === 'coturn' || process.env.TURN_SECRET) {
            servers.push(...buildCoturnIceServers(userId));
        }
    } catch (err) {
        console.error('[iceServers] Lỗi lấy cấu hình TURN:', err.message);
    }

    return servers;
};
