// Catalog sticker cố định phía server (khớp 8 bộ sticker tiếng Việt trên Mobile App)
// Không chấp nhận URL tự do từ client để chống rò rỉ IP người nhận.
const STICKER_PACKS = {
    'mychat-vn': {
        hello: { label: 'Xin chào' },
        thanks: { label: 'Cảm ơn' },
        haha: { label: 'Haha' },
        love: { label: 'Yêu thương' },
        ok: { label: 'OK luôn' },
        sorry: { label: 'Xin lỗi' },
        cry: { label: 'Hu hu' },
        bye: { label: 'Tạm biệt' },
    },
    'mychat-cat': {
        happy: { label: 'Mèo vui' },
        sleep: { label: 'Buồn ngủ' },
        angry: { label: 'Giận dỗi' },
        eat: { label: 'Ăn thôi' },
    },
    'mychat-bear': {
        hug: { label: 'Ôm cái nào' },
        cheer: { label: 'Cố lên' },
        wow: { label: 'Wow' },
        think: { label: 'Suy nghĩ' },
    },
    'mychat-duck': {
        run: { label: 'Chạy ngay đi' },
        cool: { label: 'Ngầu' },
        wink: { label: 'Nháy mắt' },
        sad: { label: 'Buồn quá' },
    },
    'mychat-bunny': {
        heart: { label: 'Thả tim' },
        clap: { label: 'Vỗ tay' },
        shy: { label: 'Ngại quá' },
        jump: { label: 'Tuyệt vời' },
    },
    'mychat-office': {
        deadline: { label: 'Chạy deadline' },
        coffee: { label: 'Cà phê thôi' },
        meeting: { label: 'Đang họp' },
        done: { label: 'Xong rồi' },
    },
    'mychat-tet': {
        lixi: { label: 'Lì xì nha' },
        chucmung: { label: 'Chúc mừng năm mới' },
        banhchung: { label: 'Bánh chưng' },
        firework: { label: 'Pháo hoa' },
    },
    'mychat-meme': {
        stonks: { label: 'Đỉnh cao' },
        shock: { label: 'Bất ngờ chưa' },
        sweat: { label: 'Toát mồ hôi' },
        gg: { label: 'GG' },
    },
};

export const resolveSticker = (packId, stickerId) => {
    if (typeof packId !== 'string' || typeof stickerId !== 'string') return null;
    const pack = STICKER_PACKS[packId];
    if (!pack) return null;
    const item = pack[stickerId];
    if (!item) return null;
    return {
        packId,
        stickerId,
        label: item.label,
    };
};

export const listStickerPacks = () =>
    Object.entries(STICKER_PACKS).map(([packId, items]) => ({
        packId,
        stickers: Object.entries(items).map(([stickerId, meta]) => ({
            stickerId,
            label: meta.label,
        })),
    }));
