import mongoose from "mongoose";
import Session from "../models/Session.js";

// Tự động nâng cấp index cũ refreshToken_1 (unique không sparse) sang sparse unique
// để tránh lỗi E11000 duplicate key { refreshToken: null } khi đăng nhập phiên thứ 2 trở đi.
const migrateLegacySessionIndex = async () => {
  try {
    const indexes = await Session.collection.indexes();
    const legacy = indexes.find(
      (idx) => idx.name === "refreshToken_1" && idx.unique && !idx.sparse
    );
    if (legacy) {
      await Session.collection.dropIndex("refreshToken_1");
      await Session.syncIndexes();
      console.log("Đã migrate index refreshToken_1 của Session sang sparse unique!");
    }
  } catch (error) {
    // Bỏ qua nếu collection sessions chưa tồn tại (NamespaceNotFound = 26)
    if (error?.code !== 26) {
      console.warn("Cảnh báo khi kiểm tra/migrate index Session:", error?.message || error);
    }
  }
};

export const connectDB = async () => {
  try {
    // @ts-ignore
    await mongoose.connect(process.env.MONGODB_CONNECTION_STRING);
    console.log("Liên kết CSDL thành công!");
    await migrateLegacySessionIndex();
  } catch (error) {
    console.log("Lỗi khi kết nối CSDL:", error);
    process.exit(1);
  }
};
