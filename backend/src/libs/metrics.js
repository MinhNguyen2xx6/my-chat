import { getOnlineUserCount } from '../socket/io.js';
import { getActiveCallCount } from '../socket/callHandlers.js';

const startedAt = Date.now();
let httpRequestsTotal = 0;
let httpErrors5xxTotal = 0;

export const metricsMiddleware = (req, res, next) => {
    httpRequestsTotal++;
    res.on('finish', () => {
        if (res.statusCode >= 500) httpErrors5xxTotal++;
    });
    next();
};

// Xuất metrics chuẩn Prometheus text exposition format (khớp annotation k8s/02-deployment.yaml)
export const renderPrometheusMetrics = () => {
    const mem = process.memoryUsage();
    const uptimeSec = Math.floor((Date.now() - startedAt) / 1000);
    const lines = [
        '# HELP mychat_uptime_seconds Process uptime in seconds',
        '# TYPE mychat_uptime_seconds gauge',
        `mychat_uptime_seconds ${uptimeSec}`,
        '# HELP mychat_http_requests_total Total HTTP requests handled',
        '# TYPE mychat_http_requests_total counter',
        `mychat_http_requests_total ${httpRequestsTotal}`,
        '# HELP mychat_http_errors_5xx_total Total HTTP 5xx responses',
        '# TYPE mychat_http_errors_5xx_total counter',
        `mychat_http_errors_5xx_total ${httpErrors5xxTotal}`,
        '# HELP mychat_process_resident_memory_bytes Resident set size in bytes',
        '# TYPE mychat_process_resident_memory_bytes gauge',
        `mychat_process_resident_memory_bytes ${mem.rss}`,
        '# HELP mychat_process_heap_used_bytes V8 heap used in bytes',
        '# TYPE mychat_process_heap_used_bytes gauge',
        `mychat_process_heap_used_bytes ${mem.heapUsed}`,
        '# HELP mychat_online_users Current online users connected via Socket.IO',
        '# TYPE mychat_online_users gauge',
        `mychat_online_users ${getOnlineUserCount()}`,
        '# HELP mychat_active_calls Current active 1-1 calls',
        '# TYPE mychat_active_calls gauge',
        `mychat_active_calls ${getActiveCallCount()}`,
    ];
    return `${lines.join('\n')}\n`;
};
