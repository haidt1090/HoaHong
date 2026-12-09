# Chạy Kho trên máy chủ

Gói dùng một container Node.js. Nginx cần chạy trên cùng máy chủ và truy cập được cổng loopback 8001.

1. Giải nén gói vào `/home/kho` trên máy chủ có Docker Compose. Tạo thư mục dữ liệu bằng `sudo install -d -m 0750 -o 1000 -g 1000 /home/kho/data`. Container chạy bằng tài khoản `node` có UID 1000.
2. Từ `/home/kho`, chạy `docker compose up -d --build`.
2. Kiểm tra bằng `docker compose ps` và `curl -f http://127.0.0.1:8001/kho/login`.
3. Đưa cấu hình trong `nginx-kho.conf` vào khối HTTPS hiện có. Khi tạo cơ sở dữ liệu mới, giới hạn truy cập `/kho/` cho người triển khai trong lúc lập tài khoản quản trị đầu tiên. Sau khi sửa cấu hình, chạy `sudo nginx -t && sudo systemctl reload nginx`.
4. Mở `https://ycaohoahong.com/kho/` để kiểm tra đăng nhập, phân quyền và Excel.

SQLite nằm tại `/home/kho/data/kho.sqlite` trên máy chủ và được gắn vào `/data/kho.sqlite` trong container. Giữ thư mục `data` khi cập nhật mã nguồn.

Để chuyển dữ liệu cũ, đóng Kho trên máy nguồn trước khi lấy bản sao `kho.sqlite`. Sau khi tạo thư mục dữ liệu, chép bản sao vào `/home/kho/kho.sqlite` và chạy từ `/home/kho` các lệnh dưới đây trước khi bật Kho. Lệnh nhập từ chối ghi đè nếu đích đã có dữ liệu.

```sh
docker compose build
docker compose run --rm --no-deps -T kho node -e +  "const fs = require('node:fs'); process.stdin.pipe(fs.createWriteStream('/data/kho.sqlite', {flags:'wx'}));" +  < kho.sqlite
docker compose up -d
```
