import dotenv from 'dotenv';
import mongoose from 'mongoose';
import Conversation from '../src/models/Conversation.js';

dotenv.config();

const run = async () => {
    await mongoose.connect(process.env.MONGODB_CONNECTION_STRING);
    console.log('[migrate-conversations] Đã kết nối MongoDB');

    // 1. Gán type: 'direct' và khởi tạo membersMeta cho các hội thoại 1-1 cũ
    const cursor = Conversation.find({
        $or: [{ type: { $exists: false } }, { membersMeta: { $exists: false } }, { membersMeta: { $size: 0 } }],
    }).cursor();

    let updated = 0;
    for await (const conv of cursor) {
        const type = conv.type || 'direct';
        const existingSet = new Set((conv.membersMeta || []).map((m) => String(m.user)));
        const missingMetas = (conv.participants || [])
            .filter((p) => !existingSet.has(String(p)))
            .map((p) => ({
                user: p,
                joinedAt: conv.createdAt || new Date(),
                unreadCount: 0,
            }));

        await Conversation.updateOne(
            { _id: conv._id },
            {
                $set: { type },
                ...(missingMetas.length > 0 ? { $push: { membersMeta: { $each: missingMetas } } } : {}),
            }
        );
        updated++;
    }
    console.log(`[migrate-conversations] Đã chuẩn hóa ${updated} hội thoại cũ`);

    // 2. Drop index pairKey_1 cũ (unique toàn bộ) và tạo lại partial unique index cho direct chat
    const indexes = await Conversation.collection.indexes();
    const oldPairIdx = indexes.find((idx) => idx.name === 'pairKey_1' && !idx.partialFilterExpression);
    if (oldPairIdx) {
        await Conversation.collection.dropIndex('pairKey_1');
        console.log('[migrate-conversations] Đã xóa index pairKey_1 cũ');
    }

    await Conversation.syncIndexes();
    console.log('[migrate-conversations] Đã đồng bộ partial unique index thành công');

    await mongoose.disconnect();
};

run().catch((err) => {
    console.error('[migrate-conversations] Lỗi:', err);
    process.exit(1);
});
