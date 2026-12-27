// Token-bucket rate limiter cho các sự kiện Socket.IO (chống ring bombing & typing flood)
const buckets = new Map(); // `${socketId}:${event}` -> { tokens, lastRefillMs }

export const consumeSocketToken = (socketId, event, { capacity, refillPerSec }) => {
    if (process.env.NODE_ENV === 'test' && process.env.ENABLE_SOCKET_RATE_LIMIT_TEST !== '1') {
        return true;
    }
    const now = Date.now();
    const key = `${socketId}:${event}`;
    let b = buckets.get(key);
    if (!b) {
        b = { tokens: capacity, lastRefillMs: now };
        buckets.set(key, b);
    } else {
        const elapsedSec = (now - b.lastRefillMs) / 1000;
        b.tokens = Math.min(capacity, b.tokens + elapsedSec * refillPerSec);
        b.lastRefillMs = now;
    }
    if (b.tokens < 1) {
        return false;
    }
    b.tokens -= 1;
    return true;
};

export const clearSocketBuckets = (socketId) => {
    const prefix = `${socketId}:`;
    for (const key of buckets.keys()) {
        if (key.startsWith(prefix)) buckets.delete(key);
    }
};
