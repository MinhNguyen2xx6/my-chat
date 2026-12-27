// Giữ instance socket.io và danh sách người đang online (trong bộ nhớ — replicas = 1)
let io = null;
const online = new Map(); // userId -> Set(socketId)

export const setIO = (instance) => {
    io = instance;
};

export const getIO = () => io;

export const resetOnlineState = () => {
    online.clear();
};

export const emitToUser = (userId, event, payload) => {
    io?.to(`user:${String(userId)}`).emit(event, payload);
};

export const emitToSocket = (socketId, event, payload) => {
    if (!socketId) return;
    io?.to(socketId).emit(event, payload);
};

export const emitToUserExceptSocket = (userId, excludeSocketId, event, payload) => {
    const set = online.get(String(userId));
    if (!set || !io) return;
    for (const sid of set) {
        if (sid !== excludeSocketId) {
            io.to(sid).emit(event, payload);
        }
    }
};

export const getUserSocketIds = (userId) => {
    const set = online.get(String(userId));
    return set ? [...set] : [];
};

// Trả về true nếu user vừa chuyển từ offline sang online
export const markOnline = (userId, socketId) => {
    const key = String(userId);
    let set = online.get(key);
    const wasOffline = !set || set.size === 0;
    if (!set) {
        set = new Set();
        online.set(key, set);
    }
    set.add(socketId);
    return wasOffline;
};

// Trả về true nếu user không còn kết nối nào
export const markOffline = (userId, socketId) => {
    const key = String(userId);
    const set = online.get(key);
    if (!set) return false;
    set.delete(socketId);
    if (set.size === 0) {
        online.delete(key);
        return true;
    }
    return false;
};

export const isOnline = (userId) => online.has(String(userId));

export const getOnlineUserCount = () => online.size;

// Ngắt kết nối Socket.IO tức thời khi thu hồi phiên hoặc đổi mật khẩu
export const disconnectSessionSockets = (sessionId) => {
    if (!sessionId || !io) return;
    io.in(`session:${String(sessionId)}`).disconnectSockets(true);
};

export const disconnectUserSockets = (userId) => {
    if (!userId || !io) return;
    io.in(`user:${String(userId)}`).disconnectSockets(true);
};
