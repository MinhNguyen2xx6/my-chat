/**
 * MyChat Empirical Benchmark Script (KLTN Evaluation)
 * Đo thực nghiệm:
 *  1) 100 kết nối Socket.IO đồng thời + độ trễ gửi->nhận (p50/p95/p99), tỉ lệ mất/trùng tin, RAM RSS
 *  2) Độ trễ chat (p50/p95/p99) khi chạy song song job Backup mã hóa (scrypt N=32768 + ZIP 2.000 tin)
 *
 * Chạy: node backend/scripts/benchmark.mjs
 */
import crypto from 'crypto';
import request from 'supertest';
import {
    setupTestEnv,
    teardownTestEnv,
    clearDatabase,
    startTestServer,
    createUserAndToken,
    makeFriends,
    connectTestSocket,
} from '../tests/setup.js';
import Message from '../src/models/Message.js';
import Conversation from '../src/models/Conversation.js';

const percentile = (sorted, p) => {
    if (sorted.length === 0) return 0;
    const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
    return Number(sorted[idx].toFixed(2));
};

const memMB = () => {
    const m = process.memoryUsage();
    return {
        rssMB: Number((m.rss / 1024 / 1024).toFixed(1)),
        heapUsedMB: Number((m.heapUsed / 1024 / 1024).toFixed(1)),
    };
};

const run = async () => {
    await setupTestEnv();
    const srv = await startTestServer();
    try {
        await clearDatabase();

        // --- SCENARIO 1: 100 concurrent Socket.IO connections + 200 realtime messages ---
        const NUM_SOCKETS = 100;
        const NUM_MSGS = 200;

        const alice = await createUserAndToken('bench_alice');
        const bob = await createUserAndToken('bench_bob');
        await makeFriends(alice.user, bob.user);

        const open = await request(srv.app)
            .post('/api/conversations')
            .set('Authorization', `Bearer ${alice.token}`)
            .send({ userId: String(bob.user._id) });
        const convId = open.body.conversation._id;

        // Tạo 98 kết nối Socket.IO nền (mô phỏng 100 kết nối đồng thời)
        const bgSockets = [];
        const tConn0 = performance.now();
        const extraUsers = await Promise.all(
            Array.from({ length: NUM_SOCKETS - 2 }, (_, i) => createUserAndToken(`bench_u${i}`))
        );
        const allSockets = await Promise.all([
            connectTestSocket(srv.port, alice.token),
            connectTestSocket(srv.port, bob.token),
            ...extraUsers.map((u) => connectTestSocket(srv.port, u.token)),
        ]);
        const sockAlice = allSockets[0];
        const sockBob = allSockets[1];
        bgSockets.push(...allSockets.slice(2));
        const connMs = Number((performance.now() - tConn0).toFixed(1));
        const memAfter100 = memMB();

        // Đo độ trễ gửi (REST) -> nhận (Socket.IO message:new)
        const latencies = [];
        const receivedIds = new Set();
        let duplicateCount = 0;

        const tSendStart = performance.now();
        for (let i = 0; i < NUM_MSGS; i++) {
            const clientMessageId = `bench-${i}-${crypto.randomUUID()}`;
            const t0 = performance.now();
            const recvPromise = new Promise((resolve, reject) => {
                const timer = setTimeout(() => reject(new Error('timeout')), 5000);
                const onMsg = (evt) => {
                    if (evt?.message?.text === `bench-msg-${i}`) {
                        clearTimeout(timer);
                        sockBob.off('message:new', onMsg);
                        if (receivedIds.has(evt.message._id)) duplicateCount += 1;
                        receivedIds.add(evt.message._id);
                        resolve(performance.now() - t0);
                    }
                };
                sockBob.on('message:new', onMsg);
            });

            const res = await request(srv.app)
                .post(`/api/conversations/${convId}/messages`)
                .set('Authorization', `Bearer ${alice.token}`)
                .send({ text: `bench-msg-${i}`, clientMessageId });
            if (res.status !== 201) throw new Error(`Send failed: ${res.status}`);

            const dt = await recvPromise;
            latencies.push(dt);
        }
        const totalSendSec = (performance.now() - tSendStart) / 1000;
        latencies.sort((a, b) => a - b);

        const scenario1 = {
            concurrentSockets: NUM_SOCKETS,
            connectAllMs: connMs,
            messagesSent: NUM_MSGS,
            messagesReceived: receivedIds.size,
            lossRatePct: Number((((NUM_MSGS - receivedIds.size) / NUM_MSGS) * 100).toFixed(2)),
            duplicateCount,
            throughputMsgPerSec: Number((NUM_MSGS / totalSendSec).toFixed(1)),
            latencyMs: {
                p50: percentile(latencies, 50),
                p95: percentile(latencies, 95),
                p99: percentile(latencies, 99),
                avg: Number((latencies.reduce((a, b) => a + b, 0) / latencies.length).toFixed(2)),
            },
            memoryAfter100Sockets: memAfter100,
        };

        // --- SCENARIO 2: Chat latency WHILE encrypted backup (2,000 msgs + scrypt N=32768) runs ---
        const convObjId = (await Conversation.findById(convId))._id;
        const bulk = Array.from({ length: 2000 }, (_, i) => ({
            conversation: convObjId,
            sender: alice.user._id,
            type: 'text',
            text: `Seed history message #${i} — nội dung thử nghiệm sao lưu mã hóa MyChat`,
            createdAt: new Date(Date.now() - (2000 - i) * 1000),
            updatedAt: new Date(Date.now() - (2000 - i) * 1000),
        }));
        await Message.collection.insertMany(bulk);

        const tBackup0 = performance.now();
        const backupStart = await request(srv.app)
            .post('/api/backups/run')
            .set('Authorization', `Bearer ${alice.token}`)
            .send({
                provider: 'local',
                includeMedia: false,
                passphrase: 'StrongBenchmarkPassphrase!2026',
            });
        if (backupStart.status !== 202) {
            throw new Error(`Backup start failed: ${backupStart.status} ${JSON.stringify(backupStart.body)}`);
        }
        const jobId = backupStart.body.job._id;

        // Gửi 50 tin nhắn liên tiếp trong lúc backup chạy nền
        const duringLatencies = [];
        let peakRssMB = memMB().rssMB;
        for (let i = 0; i < 50; i++) {
            const t0 = performance.now();
            const recvP = new Promise((resolve, reject) => {
                const timer = setTimeout(() => reject(new Error('timeout')), 5000);
                const onMsg = (evt) => {
                    if (evt?.message?.text === `during-backup-${i}`) {
                        clearTimeout(timer);
                        sockBob.off('message:new', onMsg);
                        resolve(performance.now() - t0);
                    }
                };
                sockBob.on('message:new', onMsg);
            });
            await request(srv.app)
                .post(`/api/conversations/${convId}/messages`)
                .set('Authorization', `Bearer ${alice.token}`)
                .send({ text: `during-backup-${i}` });
            duringLatencies.push(await recvP);
            peakRssMB = Math.max(peakRssMB, memMB().rssMB);
        }

        // Chờ job backup hoàn tất
        let finalJob = null;
        for (let i = 0; i < 60; i++) {
            const jRes = await request(srv.app)
                .get(`/api/backups/jobs/${jobId}`)
                .set('Authorization', `Bearer ${alice.token}`);
            finalJob = jRes.body.job;
            peakRssMB = Math.max(peakRssMB, memMB().rssMB);
            if (['completed', 'failed', 'cancelled'].includes(finalJob.status)) break;
            await new Promise((r) => setTimeout(r, 100));
        }
        const backupDurationMs = Number((performance.now() - tBackup0).toFixed(1));
        duringLatencies.sort((a, b) => a - b);

        const scenario2 = {
            backupMessages: finalJob?.stats?.messageCount ?? 0,
            backupStatus: finalJob?.status,
            backupDurationMs,
            backupFileBytes: finalJob?.result?.fileSizeBytes ?? 0,
            chatLatencyDuringBackupMs: {
                p50: percentile(duringLatencies, 50),
                p95: percentile(duringLatencies, 95),
                p99: percentile(duringLatencies, 99),
            },
            peakRssMB,
        };

        console.log(JSON.stringify({ scenario1, scenario2 }, null, 2));

        sockAlice.disconnect();
        sockBob.disconnect();
        bgSockets.forEach((s) => s.disconnect());
    } finally {
        await srv.close();
        await teardownTestEnv();
    }
};

run().catch((err) => {
    console.error(err);
    process.exit(1);
});
