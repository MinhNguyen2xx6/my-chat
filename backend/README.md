# MyChat Backend

## Yêu cầu môi trường
- Node.js `>= 20` (Docker production dùng `node:22-slim`)
- MongoDB Atlas (hoặc MongoDB `>= 7.0`)

## Biến môi trường (`backend/.env`)

### 1. Bắt buộc khi chạy Production (`NODE_ENV=production`)
```env
PORT=5001
NODE_ENV=production
CLIENT_URL=https://app.minhng.id.vn
MONGODB_CONNECTION_STRING=mongodb+srv://...

# Secret nội bộ (tự sinh bằng: node -e "console.log(require('crypto').randomBytes(32).toString('hex'))")
ACCESS_TOKEN_SECRET=<random-64-hex>
OTP_SECRET=<random-64-hex>
FILE_SIGNING_SECRET=<random-64-hex>
BACKUP_MASTER_KEY=<random-64-hex>
BACKUP_HMAC_KEY=<random-64-hex>
BACKUP_HMAC_ACTIVE_KEY_ID=v1
```

### 2. Dịch vụ bên thứ 3 (tùy chọn theo tính năng)
```env
# Email OTP (Brevo API v3 hoặc SMTP dự phòng)
BREVO_API_KEY=...
MAIL_FROM=no-reply@minhng.id.vn

# Storage Driver: local (mặc định, cần PVC/Volume) hoặc r2 (Cloudflare R2 Presigned URL)
STORAGE_DRIVER=local
# R2_ACCOUNT_ID=<32-hex>
# R2_BUCKET_NAME=mychat-media
# R2_ACCESS_KEY_ID=...
# R2_SECRET_ACCESS_KEY=...

# WebRTC TURN (khuyên dùng cloudflare cho máy chủ sau CGNAT)
TURN_PROVIDER=cloudflare
CLOUDFLARE_TURN_TOKEN_ID=...
CLOUDFLARE_TURN_API_TOKEN=...
# Hoặc tự host coturn trên VPS IP Public:
# TURN_PROVIDER=coturn
# TURN_URLS=turn:turn.minhng.id.vn:3478,turns:turn.minhng.id.vn:5349
# TURN_SECRET=<random-64-hex>

# Firebase Cloud Messaging (đánh thức cuộc gọi & thông báo tin nhắn khi offline)
FIREBASE_SERVICE_ACCOUNT_JSON={"type":"service_account",...}

# Google Drive Backup OAuth2 (scope drive.file — publish Consent Screen sang "In production")
GOOGLE_OAUTH_CLIENT_ID=...
GOOGLE_OAUTH_CLIENT_SECRET=...
GOOGLE_OAUTH_REDIRECT_URI=https://api.minhng.id.vn/api/backups/google-drive/callback
BACKUP_OAUTH_SUCCESS_REDIRECT=mychat://backup-connected?provider=google_drive

# Bật Swagger UI (/api/docs) ở production nếu cần
ENABLE_API_DOCS=false
```

## Scripts vận hành & Migration

| Lệnh | Mục đích |
| --- | --- |
| `npm run dev` | Chạy phát triển với `nodemon` |
| `npm start` | Chạy production (`node src/server.js`) |
| `npm test` | Chạy toàn bộ bộ test Vitest (dùng `mongodb-memory-server` cục bộ) |
| `node scripts/migrate-conversations.js` | Chuẩn hóa hội thoại 1-1 cũ (`type`, `membersMeta`) & đồng bộ partial unique index `pairKey` |
| `node scripts/migrate-media-keys.js` | Chuyển ảnh tin nhắn & `User.avatarUrl` cũ từ `/uploads/` sang `StorageService` (`images/`, `avatars/`). *Lưu ý K8s: copy `/uploads` cũ vào PVC trước khi mount!* |
| `./scripts/backup.sh` | Sao lưu MongoDB Atlas bằng `mongodump` (giữ 7 ngày) |

## Endpoints hệ thống
- `GET /health` — Kiểm tra tình trạng sống (`200 { ok: true }`)
- `GET /metrics` — Xuất metrics chuẩn Prometheus (uptime, HTTP requests, RAM RSS/heap, online users, active calls)
- `GET /api/docs` & `GET /api/docs/openapi.json` — Tài liệu OpenAPI 3.1 / Swagger UI (bật mặc định ở dev/staging)
