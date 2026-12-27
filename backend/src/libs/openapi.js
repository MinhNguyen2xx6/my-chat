export const openApiSpec = {
    openapi: '3.1.0',
    info: {
        title: 'MyChat Backend API',
        version: '2.0.0',
        description:
            'RESTful API & Socket.IO Backend cho ứng dụng nhắn tin thời gian thực MyChat (Auth/OTP, Kết bạn QR, Chat 1-1 & Nhóm, Đa phương tiện Signed URL, Gọi 1-1 WebRTC + TURN + FCM, Sao lưu & Khôi phục Google Drive / Local).',
    },
    servers: [
        { url: 'http://localhost:5001', description: 'Local Development' },
        { url: 'https://api.minhng.id.vn', description: 'Production (Cloudflare Tunnel)' },
    ],
    components: {
        securitySchemes: {
            bearerAuth: {
                type: 'http',
                scheme: 'bearer',
                bearerFormat: 'JWT',
            },
        },
    },
    security: [{ bearerAuth: [] }],
    paths: {
        '/health': { get: { tags: ['System'], security: [], summary: 'Health check', responses: { 200: { description: 'OK' } } } },
        '/metrics': { get: { tags: ['System'], security: [], summary: 'Prometheus metrics', responses: { 200: { description: 'Metrics text' } } } },
        '/api/stickers': { get: { tags: ['Files'], security: [], summary: 'Danh sách 8 bộ sticker tiếng Việt hợp lệ', responses: { 200: { description: 'OK' } } } },

        '/api/auth/signup': { post: { tags: ['Auth'], security: [], summary: 'Đăng ký tài khoản mới', responses: { 204: { description: 'Created' } } } },
        '/api/auth/signin': { post: { tags: ['Auth'], security: [], summary: 'Đăng nhập (Web Cookie / Mobile x-client: mobile)', responses: { 200: { description: 'OK' } } } },
        '/api/auth/refresh': { post: { tags: ['Auth'], security: [], summary: 'Làm mới Access Token (Refresh Token Rotation)', responses: { 200: { description: 'OK' } } } },
        '/api/auth/signout': { post: { tags: ['Auth'], security: [], summary: 'Đăng xuất phiên hiện tại', responses: { 204: { description: 'No Content' } } } },
        '/api/auth/forgot-password': { post: { tags: ['Auth'], security: [], summary: 'Gửi OTP đặt lại mật khẩu qua Email', responses: { 200: { description: 'OK' } } } },
        '/api/auth/reset-password': { post: { tags: ['Auth'], security: [], summary: 'Đặt lại mật khẩu bằng OTP', responses: { 200: { description: 'OK' } } } },
        '/api/auth/sessions': { get: { tags: ['Auth'], summary: 'Liệt kê thiết bị đang đăng nhập', responses: { 200: { description: 'OK' } } } },
        '/api/auth/sessions/{sessionId}': { delete: { tags: ['Auth'], summary: 'Thu hồi phiên đăng nhập từ xa', responses: { 200: { description: 'OK' } } } },

        '/api/users/me': {
            get: { tags: ['Users'], summary: 'Thông tin tài khoản hiện tại', responses: { 200: { description: 'OK' } } },
            patch: { tags: ['Users'], summary: 'Cập nhật hồ sơ (displayName, bio, phone)', responses: { 200: { description: 'OK' } } },
        },
        '/api/users/me/avatar': { post: { tags: ['Users'], summary: 'Upload & đổi ảnh đại diện cá nhân', responses: { 200: { description: 'OK' } } } },
        '/api/users/me/password': { patch: { tags: ['Users'], summary: 'Đổi mật khẩu khi đang đăng nhập', responses: { 200: { description: 'OK' } } } },
        '/api/users/me/blocked': { get: { tags: ['Users'], summary: 'Danh sách người dùng đã chặn', responses: { 200: { description: 'OK' } } } },
        '/api/users/me/blocked/{userId}': {
            post: { tags: ['Users'], summary: 'Chặn người dùng (hủy kết bạn & chặn tin/gọi)', responses: { 200: { description: 'OK' } } },
            delete: { tags: ['Users'], summary: 'Bỏ chặn người dùng', responses: { 200: { description: 'OK' } } },
        },
        '/api/users/me/fcm-token': {
            post: { tags: ['Users'], summary: 'Đăng ký FCM device token', responses: { 200: { description: 'OK' } } },
            delete: { tags: ['Users'], summary: 'Hủy FCM device token', responses: { 200: { description: 'OK' } } },
        },
        '/api/users/me/qr': { get: { tags: ['Users'], summary: 'Lấy mã QR định danh MYCHAT-XXXXXXXX', responses: { 200: { description: 'OK' } } } },
        '/api/users/by-qr': { get: { tags: ['Users'], summary: 'Tra cứu người dùng bằng mã QR', responses: { 200: { description: 'OK' } } } },
        '/api/users/scan-qr-image': { post: { tags: ['Users'], summary: 'Giải mã QR từ ảnh tải lên', responses: { 200: { description: 'OK' } } } },
        '/api/users/search': { get: { tags: ['Users'], summary: 'Tìm kiếm người dùng theo tên/username', responses: { 200: { description: 'OK' } } } },

        '/api/friends': { get: { tags: ['Friends'], summary: 'Danh sách bạn bè (A-Z)', responses: { 200: { description: 'OK' } } } },
        '/api/friends/suggestions': { get: { tags: ['Friends'], summary: 'Gợi ý bạn chung', responses: { 200: { description: 'OK' } } } },
        '/api/friends/requests': {
            get: { tags: ['Friends'], summary: 'Lời mời kết bạn đã nhận', responses: { 200: { description: 'OK' } } },
            post: { tags: ['Friends'], summary: 'Gửi lời mời kết bạn', responses: { 201: { description: 'Created' } } },
        },
        '/api/friends/requests/sent': { get: { tags: ['Friends'], summary: 'Lời mời kết bạn đã gửi', responses: { 200: { description: 'OK' } } } },
        '/api/friends/requests/{id}': { delete: { tags: ['Friends'], summary: 'Thu hồi lời mời đã gửi', responses: { 200: { description: 'OK' } } } },
        '/api/friends/requests/{id}/accept': { post: { tags: ['Friends'], summary: 'Chấp nhận lời mời kết bạn', responses: { 200: { description: 'OK' } } } },
        '/api/friends/requests/{id}/decline': { post: { tags: ['Friends'], summary: 'Từ chối lời mời kết bạn', responses: { 200: { description: 'OK' } } } },
        '/api/friends/{id}': { delete: { tags: ['Friends'], summary: 'Hủy kết bạn', responses: { 200: { description: 'OK' } } } },

        '/api/conversations': {
            get: { tags: ['Conversations'], summary: 'Danh sách hội thoại (ưu tiên ghim lên đầu, kèm unreadCount)', responses: { 200: { description: 'OK' } } },
            post: { tags: ['Conversations'], summary: 'Mở hoặc tạo hội thoại 1-1', responses: { 200: { description: 'OK' } } },
        },
        '/api/conversations/group': { post: { tags: ['Groups'], summary: 'Tạo nhóm chat mới (>= 3 bạn bè, tối đa 100)', responses: { 201: { description: 'Created' } } } },
        '/api/conversations/{id}': {
            get: { tags: ['Conversations'], summary: 'Chi tiết hội thoại', responses: { 200: { description: 'OK' } } },
            delete: { tags: ['Conversations'], summary: 'Xóa 1 phía (direct) hoặc giải tán nhóm (Owner)', responses: { 200: { description: 'OK' } } },
        },
        '/api/conversations/{id}/preferences': { patch: { tags: ['Conversations'], summary: 'Ghim hội thoại / tắt thông báo (isPinned, mutedUntil)', responses: { 200: { description: 'OK' } } } },
        '/api/conversations/{id}/group': { patch: { tags: ['Groups'], summary: 'Đổi tên nhóm / quyền allowMemberInvite', responses: { 200: { description: 'OK' } } } },
        '/api/conversations/{id}/group/avatar': { post: { tags: ['Groups'], summary: 'Đổi ảnh đại diện nhóm', responses: { 200: { description: 'OK' } } } },
        '/api/conversations/{id}/members': { post: { tags: ['Groups'], summary: 'Thêm thành viên (trần 100 nguyên tử)', responses: { 200: { description: 'OK' } } } },
        '/api/conversations/{id}/members/{userId}': { delete: { tags: ['Groups'], summary: 'Xóa thành viên khỏi nhóm', responses: { 200: { description: 'OK' } } } },
        '/api/conversations/{id}/leave': { post: { tags: ['Groups'], summary: 'Rời nhóm (tự chuyển quyền kế nhiệm + thêm admins)', responses: { 200: { description: 'OK' } } } },
        '/api/conversations/{id}/admins': { patch: { tags: ['Groups'], summary: 'Phong / gỡ quyền quản trị viên', responses: { 200: { description: 'OK' } } } },
        '/api/conversations/{id}/read': { post: { tags: ['Conversations'], summary: 'Đánh dấu đã đọc (reset unreadCount & phát message:seen)', responses: { 200: { description: 'OK' } } } },
        '/api/conversations/{id}/media': { get: { tags: ['Messages'], summary: 'Kho Ảnh/Video/Tệp/Audio đã chia sẻ', responses: { 200: { description: 'OK' } } } },
        '/api/conversations/{id}/messages': {
            get: { tags: ['Messages'], summary: 'Lấy tin nhắn phân trang cursor (?before&limit)', responses: { 200: { description: 'OK' } } },
            post: { tags: ['Messages'], summary: 'Gửi tin nhắn text / sticker / location (hỗ trợ replyTo)', responses: { 201: { description: 'Created' } } },
            delete: { tags: ['Messages'], summary: 'Xóa lịch sử tin nhắn 1 phía (kèm purge khi cả 2 xóa)', responses: { 200: { description: 'OK' } } },
        },
        '/api/conversations/{id}/messages/search': { get: { tags: ['Messages'], summary: 'Tìm kiếm tin nhắn trong hội thoại (?q&limit)', responses: { 200: { description: 'OK' } } } },
        '/api/conversations/{id}/messages/image': { post: { tags: ['Messages'], summary: 'Gửi ảnh (tương thích ngược)', responses: { 201: { description: 'Created' } } } },
        '/api/conversations/{id}/messages/file': { post: { tags: ['Messages'], summary: 'Gửi đa dạng file (image/video/audio/file) với magic bytes', responses: { 201: { description: 'Created' } } } },
        '/api/conversations/{id}/messages/{messageId}': {
            patch: { tags: ['Messages'], summary: 'Chỉnh sửa tin nhắn văn bản (trong 15 phút)', responses: { 200: { description: 'OK' } } },
            delete: { tags: ['Messages'], summary: 'Thu hồi tin nhắn (xóa media & ẩn nội dung)', responses: { 200: { description: 'OK' } } },
        },
        '/api/conversations/{id}/messages/{messageId}/reactions': { post: { tags: ['Messages'], summary: 'Thả / gỡ / đổi cảm xúc (emoji)', responses: { 200: { description: 'OK' } } } },
        '/api/conversations/{id}/messages/{messageId}/download': { get: { tags: ['Messages'], summary: 'Tải tệp đính kèm đúng tên gốc tiếng Việt', responses: { 200: { description: 'File stream' } } } },

        '/api/files/sign': { post: { tags: ['Files'], summary: 'Gia hạn Stable Signed URL cho tối đa 50 keys', responses: { 200: { description: 'OK' } } } },
        '/api/files/{category}/{filename}': { get: { tags: ['Files'], security: [], summary: 'Phục vụ tệp qua Signed URL (HMAC + exp)', responses: { 200: { description: 'File stream / 302 R2 Presigned URL' } } } },

        '/api/calls/ice-servers': { get: { tags: ['Calls'], summary: 'Lấy STUN + TURN credentials (Cloudflare / coturn)', responses: { 200: { description: 'OK' } } } },
        '/api/calls/pending': { get: { tags: ['Calls'], summary: 'Lấy cuộc gọi đang đổ chuông (FCM wake-up)', responses: { 200: { description: 'OK' } } } },
        '/api/calls/history': { get: { tags: ['Calls'], summary: 'Lịch sử cuộc gọi 1-1', responses: { 200: { description: 'OK' } } } },

        '/api/backups/google-drive/status': { get: { tags: ['Backups'], summary: 'Trạng thái kết nối Google Drive', responses: { 200: { description: 'OK' } } } },
        '/api/backups/google-drive/auth-url': { get: { tags: ['Backups'], summary: 'Lấy Google OAuth2 URL (scope drive.file)', responses: { 200: { description: 'OK' } } } },
        '/api/backups/google-drive/callback': { get: { tags: ['Backups'], security: [], summary: 'Callback Google OAuth2', responses: { 302: { description: 'Redirect app deeplink' } } } },
        '/api/backups/google-drive/connect': { post: { tags: ['Backups'], summary: 'Kết nối Drive bằng serverAuthCode từ Mobile SDK', responses: { 200: { description: 'OK' } } } },
        '/api/backups/google-drive': { delete: { tags: ['Backups'], summary: 'Ngắt kết nối & revoke token Google Drive', responses: { 200: { description: 'OK' } } } },
        '/api/backups/google-drive/files': { get: { tags: ['Backups'], summary: 'Danh sách bản sao lưu trên Google Drive', responses: { 200: { description: 'OK' } } } },
        '/api/backups/google-drive/files/{fileId}': { delete: { tags: ['Backups'], summary: 'Xóa bản sao lưu trên Google Drive', responses: { 200: { description: 'OK' } } } },
        '/api/backups/run': { post: { tags: ['Backups'], summary: 'Chạy sao lưu bất đồng bộ (google_drive / local, <= 80 MiB)', responses: { 202: { description: 'Accepted' } } } },
        '/api/backups/local/{jobId}/download': { get: { tags: ['Backups'], summary: 'Tải bản sao lưu cục bộ (.mcbackup, TTL 30 phút)', responses: { 200: { description: 'Binary stream' } } } },
        '/api/backups/restore/google-drive': { post: { tags: ['Backups'], summary: 'Khôi phục tin nhắn từ Google Drive', responses: { 202: { description: 'Accepted' } } } },
        '/api/backups/restore/local': { post: { tags: ['Backups'], summary: 'Khôi phục tin nhắn từ tệp .mcbackup tải lên', responses: { 202: { description: 'Accepted' } } } },
        '/api/backups/jobs/active': { get: { tags: ['Backups'], summary: 'Lấy tiến trình backup/restore đang chạy', responses: { 200: { description: 'OK' } } } },
        '/api/backups/jobs': { get: { tags: ['Backups'], summary: 'Lịch sử các tiến trình backup/restore', responses: { 200: { description: 'OK' } } } },
        '/api/backups/jobs/{jobId}': { get: { tags: ['Backups'], summary: 'Chi tiết tiến độ 1 job', responses: { 200: { description: 'OK' } } } },
        '/api/backups/jobs/{jobId}/cancel': { post: { tags: ['Backups'], summary: 'Hủy job đang chạy', responses: { 200: { description: 'OK' } } } },
    },
};

export const renderSwaggerHtml = () => `<!DOCTYPE html>
<html lang="vi">
<head>
  <meta charset="UTF-8" />
  <title>MyChat API Docs</title>
  <link rel="stylesheet" href="https://unpkg.com/swagger-ui-dist@5/swagger-ui.css" />
</head>
<body>
  <div id="swagger-ui"></div>
  <script src="https://unpkg.com/swagger-ui-dist@5/swagger-ui-bundle.js"></script>
  <script>
    window.ui = SwaggerUIBundle({ url: '/api/docs/openapi.json', dom_id: '#swagger-ui' });
  </script>
</body>
</html>`;
