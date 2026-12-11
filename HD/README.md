# Thư viện hướng dẫn Y Cao Hoa Hồng

Trang tra cứu tài liệu công ty tại đường dẫn `/hd/`. Người dùng chọn file rồi đọc nội dung trên trang HTML có link riêng. Tìm kiếm theo tiêu đề và nội dung, có hỗ trợ gõ tiếng Việt không dấu.

## Chạy trên Windows

Cần Python 3.12 trở lên. Trong PowerShell tại thư mục này:

```powershell
py -3.12 -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
.\.venv\Scripts\python.exe app.py
```

Mở [thư viện local](http://127.0.0.1:8080/hd/). Ai cũng có thể đọc và tìm kiếm các bài đã xuất bản. Tài khoản quản trị local dùng tên đăng nhập `admin` và mật khẩu ban đầu `admin` khi khởi tạo cơ sở dữ liệu. Chọn **Đổi mật khẩu** để đặt mật khẩu mới.

Soạn bài hoặc tải Word/Excel để lưu bản nháp. Kiểm tra nội dung và chuyên mục trên trang xem trước rồi bấm **Xuất bản**. Để cập nhật một bài đang công khai, dùng **Thay tệp** để xem bản mới trước khi cập nhật vào đường dẫn cũ. **Sửa tên và chuyên mục** chỉ lưu thông tin bài, nên không phải gửi lại nội dung và ảnh. Trong **Quản lý bài viết**, quản trị viên có thể tìm bản nháp hoặc khôi phục bài đã chuyển vào thùng rác.

Mục **Giao diện** cho phép đổi cỡ chữ, chiều rộng và màu của trang. Trình duyệt ghi nhớ lựa chọn. Chế độ màu **Tự động** theo cài đặt sáng/tối của thiết bị.

Trên điện thoại, mở chuyên mục, tìm kiếm, giao diện và tài khoản bằng các biểu tượng ở đầu trang. Bài có đề mục sẽ hiện nút mục lục cạnh tiêu đề.

Trong **Thư viện tài liệu**, các bài được gom theo chuyên mục. Chọn một mục ở cột trái để xem hoặc tìm trong mục đó. Sau khi đăng nhập, mở **Quản lý chuyên mục** để thêm mục mới hoặc bấm **Đổi tên** bên cạnh mục cần sửa. Đường dẫn và các bài đã xếp trong mục được giữ nguyên khi đổi tên.

Chọn **Chuyên mục** khi soạn, tải hoặc sửa bài. **Tự phân loại** dò từ khóa trong tiêu đề rồi đến nội dung. Bài chưa được xếp mục hoặc chưa có kết quả rõ ràng sẽ nằm trong nhóm **Chưa phân mục**. Bạn cũng có thể đổi nhãn của nhóm này trong trang quản lý.

Dữ liệu và mật khẩu đã băm nằm trong `data/documents.sqlite3`, được bỏ qua bởi Git. Có thể dùng `HD_PORT` để đổi cổng và `HD_DATA` để đổi thư mục lưu.

- Word `.docx` giữ nội dung, tiêu đề, danh sách, bảng và ảnh thông dụng. Dùng kiểu Heading trong Word để tạo mục lục. Lưu lại file Word `.doc` thành `.docx` trước khi tải.
- Excel `.xlsx` và `.xls` hiển thị từng sheet đang hiện. Dòng đầu có dữ liệu trở thành tiêu đề cột. Tính công thức và lưu file trong Excel trước khi tải nếu cần xem kết quả công thức. Bản web tập trung vào giá trị và cấu trúc bảng, nên định dạng, biểu đồ và bố cục in có thể khác bản gốc.
- Giới hạn mỗi lượt là 12 MB tổng dung lượng yêu cầu tải lên và 100.000 ô Excel.

## Docker Compose

Tạo file `.env` ở thư mục này và đặt `HD_ADMIN_PASSWORD` thành mật khẩu riêng để khởi tạo tài khoản `admin`. Biến này chỉ dùng khi tạo tài khoản lần đầu. Nếu chuyển cơ sở dữ liệu từ máy local, đăng nhập và đổi mật khẩu trên cơ sở dữ liệu đó. Có thể đặt `HD_SECRET_KEY` thành chuỗi ngẫu nhiên dành riêng cho môi trường này để giữ phiên đăng nhập qua các lần khởi động lại.

```powershell
docker compose up --build -d
docker compose logs -f hd
```

Mở cùng địa chỉ local. Dữ liệu trong volume `documents`. Mặc định chỉ mở cổng trên loopback. Khi đưa lên domain, cấu hình reverse proxy HTTPS chuyển nguyên prefix `/hd/` vào dịch vụ, giới hạn số lần thử `POST /hd/dang-nhap` theo IP tại proxy và đặt `HD_SECURE_COOKIE=1` trong `.env`.

### Sao lưu dữ liệu

Dùng lệnh sao lưu của SQLite để chụp cơ sở dữ liệu khi ứng dụng đang chạy. Tạo thư mục `data` ở máy chủ trước khi sao chép và dùng tên có ngày giờ cho từng bản.

```text
docker compose exec -T hd python -c "import sqlite3; source=sqlite3.connect('file:/data/documents.sqlite3?mode=ro',uri=True); backup=sqlite3.connect('/tmp/hd-backup.sqlite3'); source.backup(backup); backup.close(); source.close()"
docker compose cp hd:/tmp/hd-backup.sqlite3 ./data/hd-backup-YYYY-MM-DD.sqlite3
```

Bản sao lưu chứa bài viết, trạng thái xuất bản, chuyên mục và mật khẩu đã băm. Giữ bản sao ngoài máy chủ và kiểm tra phục hồi bằng cách chạy một bản local với `HD_DATA` trỏ tới thư mục thử nghiệm có bản sao tên `documents.sqlite3`.
