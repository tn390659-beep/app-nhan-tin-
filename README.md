# Nhắn Nhanh

Ứng dụng nhắn tin web chạy bằng Node.js, không cần cài thêm gói nào.

## Chạy thử trên máy
    node server.js
Mở http://localhost:3000, đăng ký hai tài khoản (một cửa sổ thường, một cửa sổ ẩn danh) rồi nhắn cho nhau.

## Biến môi trường
- PORT: cổng chạy (mặc định 3000)
- DATA_FILE: nơi lưu dữ liệu (mặc định data.json cạnh server.js)

## Đưa lên mạng
Chạy `node server.js` trên một máy chủ có Node 18 trở lên (Render, Railway, Fly.io, VPS...) và đặt sau HTTPS.
Cần HTTPS để dùng camera trên điện thoại và để mật khẩu không bị lộ khi truyền.
Dữ liệu nằm trong một file JSON, hợp cho vài chục người dùng. Dùng nhiều người hơn thì chuyển sang cơ sở dữ liệu thật.

## Chưa làm thật
Tin (24 giờ), ảnh đại diện, ghim và lưu trữ chỉ lưu trên máy của bạn. Cuộc gọi thoại và video là mô phỏng.
