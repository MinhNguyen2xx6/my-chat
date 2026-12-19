// Hàng đợi tuần tự toàn cục (concurrency = 1 cho toàn server, replicas = 1)
// Passphrase chỉ được giữ trong closure RAM của task, tuyệt đối không ghi xuống DB/Redis/log.
const pendingQueue = [];
let running = false;
const activeControllers = new Map(); // jobId -> AbortController

const drain = async () => {
    if (running) return;
    running = true;
    try {
        while (pendingQueue.length > 0) {
            const item = pendingQueue.shift();
            const controller = item.controller;
            try {
                await item.task(controller.signal);
            } catch (err) {
                console.error(`[backupQueue] Unhandled error in job ${item.jobId}:`, err);
            } finally {
                activeControllers.delete(item.jobId);
            }
        }
    } finally {
        running = false;
    }
};

export const enqueueBackupTask = (jobId, task) => {
    const key = String(jobId);
    const controller = new AbortController();
    activeControllers.set(key, controller);
    pendingQueue.push({ jobId: key, task, controller });
    setImmediate(() => drain());
    return controller;
};

export const cancelQueuedOrRunningJob = (jobId) => {
    const key = String(jobId);
    const ctrl = activeControllers.get(key);
    if (ctrl) {
        ctrl.abort();
        return true;
    }
    return false;
};

export const waitForBackupQueueIdle = async () => {
    while (running || pendingQueue.length > 0) {
        await new Promise((r) => setTimeout(r, 25));
    }
};
