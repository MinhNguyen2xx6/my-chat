# MyChat — Ứng dụng Nhắn tin & Gọi điện Thời gian thực (Backend & Hạ tầng)

Repository chứa mã nguồn **Backend** (Node.js ESM, Express 5, Mongoose 9, Socket.IO 4) và cấu hình triển khai **Kubernetes / Docker** cho ứng dụng nhắn tin thời gian thực **MyChat**.

## Tính năng chính đã triển khai

1. **Xác thực & Quản lý phiên (`/api/auth`)**:
   - Đăng ký / Đăng nhập hỗ trợ song song Web (`HttpOnly Cookie`) và Mobile (`x-client: mobile`).
   - **Refresh Token Rotation** với bản băm **SHA-256** lưu trong MongoDB TTL 14 ngày, xem & thu hồi phiên theo thiết bị (`/sessions`).
   - Quên mật khẩu bằng **OTP 6 số** qua Brevo Email API (tách `OTP_SECRET`, HMAC + `timingSafeEqual`, khóa 5 lần sai → `429`).
2. **Hồ sơ, Mã QR, Chặn & Bạn bè (`/api/users`, `/api/friends`)**:
   - Cập nhật hồ sơ (`PATCH /me`), đổi avatar (`POST /me/avatar`), đổi mật khẩu (`PATCH /me/password`), chặn / bỏ chặn người dùng (`/me/blocked`).
   - Mã QR định danh cố định (`MYCHAT-XXXXXXXX`), giải mã QR từ ảnh (`jimp` + `jsqr`), tìm kiếm chống ReDoS.
   - Lời mời kết bạn (nhận / đã gửi / thu hồi / chấp nhận / từ chối), danh bạ A–Z và **gợi ý bạn chung** (`/friends/suggestions`).
3. **Chat 1-1 & Nhóm, Đa dạng File (`/api/conversations`, `/api/files`, `/api/stickers`)**:
   - **Chat nhóm**: tạo nhóm ≥ 3 người, trần **100 thành viên nguyên tử**, phân quyền Owner/Admin, `joinedAt` chống lộ tin cũ, chuyển quyền kế nhiệm tự động khi Owner rời nhóm, thông báo `member_removed` cho cả người bị kick, `typing` nhóm.
   - **Đa phương tiện**: ảnh (≤10MB), audio / voice note `.m4a` & `.webm` (≤15MB), tài liệu `pdf/docx/xlsx/pptx/txt/csv/zip/rar/7z` (≤25MB), video (≤50MB) — xác thực **magic bytes** (`file-type`), `StorageService` lưu `key` (Local PVC / Cloudflare R2 Presigned URL) + **Stable Signed URL** đổi đúng `00:00 UTC`.
   - **Tương tác & Xóa 1 phía**: `unreadCount` O(1) (`$inc`), `POST /:id/read` + `message:seen`, ghim / tắt thông báo (`/preferences`), sửa / thu hồi tin nhắn, reaction emoji, trả lời (`replyTo`), tìm kiếm trong hội thoại, xóa 1 phía kiểu Zalo (`clearedAt` / `hiddenAt` + tự purge vật lý khi cả 2 bên đã xóa), Push FCM khi offline.
4. **Gọi Thoại & Video 1-1 WebRTC (`/api/calls`, `callHandlers.js`)**:
   - Signaling 1-1 đầy đủ (chặn gọi nhóm `GROUP_CALL_NOT_SUPPORTED`), đa thiết bị (`answered_elsewhere`), grace period 10s khi rớt mạng, lịch sử `CallLog` + tin nhắn `type: 'call'`.
   - Đánh thức app ở nền/tắt bằng **FCM high-priority** + `GET /api/calls/pending`.
   - Cấu hình **STUN + TURN** linh hoạt: **Cloudflare Calls TURN** (chạy xuyên CGNAT trên `qm-server`) và **`coturn`** (`k8s/07-coturn.yaml` / `backend/docker-compose.coturn.yml`).
5. **Tự Sao lưu & Khôi phục Tin nhắn (`/api/backups`)**:
   - Hỗ trợ **Google Drive** (OAuth2 scope `drive.file`, auto-refresh token, Resumable Upload) và **Local Export/Import** (≤ 80 MiB, TTL 30 phút, Temp File Sweeper).
   - Mã hóa tùy chọn bằng **async `scrypt` + `libsodium` `crypto_secretstream_xchacha20poly1305`**, ký **Canonical HMAC (`sigKeyId`)** chống giả mạo manifest, chống Zip Slip / Mass Assignment / Path Traversal, khôi phục idempotent tương thích Soft-Delete & `joinedAt`.
6. **Bảo mật & Giám sát**:
   - `helmet`, `express-rate-limit`, Prometheus metrics (`GET /metrics`), OpenAPI 3.1 / Swagger UI (`GET /api/docs`), và bộ kiểm thử tự động **Vitest + Supertest + Socket.IO + MongoMemoryServer**.

## Cấu trúc thư mục

```text
my-chat/
├── backend/
│   ├── src/
│   │   ├── app.js               # Khởi tạo Express App (tách biệt để test)
│   │   ├── server.js            # HTTP Server + Socket.IO + MongoDB + Sweeper
│   │   ├── models/              # User, Session, Friendship, Conversation, Message, CallLog, BackupConnection, BackupJob
│   │   ├── controllers/         # Auth, Password, User, Friend, Conversation, File, Call, Backup
│   │   ├── routes/              # REST API routes
│   │   ├── middlewares/         # JWT authMiddleware, Multer + magic-bytes upload
│   │   ├── socket/              # Socket.IO auth, presence, chatHandlers, callHandlers
│   │   └── libs/                # storage (Local + R2), backup, push (FCM), iceServers, metrics, openapi, stickerCatalog
│   ├── scripts/                 # backup.sh, deploy.sh, migrate-conversations.js, migrate-media-keys.js
│   ├── tests/                   # Bộ kiểm thử tự động Vitest
│   └── docker-compose.coturn.yml
└── k8s/                         # Production Kubernetes manifests (Deployment, Service, Ingress, HPA, PVC, coturn)
```

## Chạy nhanh & Kiểm thử

```bash
cd backend
npm install
cp .env.example .env   # hoặc cấu hình backend/.env theo backend/README.md
npm test               # Chạy toàn bộ bộ test tự động (không cần MongoDB ngoài)
npm run dev            # Chạy local tại http://localhost:5001 (Swagger: /api/docs)
```

Xem chi tiết biến môi trường, scripts migration và triển khai tại [backend/README.md](backend/README.md).
