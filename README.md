# PhishGuard AI — Chrome / Edge extension

Project Manifest V3 độc lập, React + TypeScript + Vite + Tailwind + Lucide. Chỉ gọi backend U-PIG (repo `BEPBL6`) chạy trên máy bạn hoặc trong mạng LAN.

Sáu repo của dự án nối với nhau thế nào và chạy theo thứ tự nào: xem mục "Toàn bộ hệ thống" ở đầu [README của BEPBL6](https://github.com/SongHao-afk/BEPBL6#toàn-bộ-hệ-thống).

## Cài đặt trên Windows PowerShell

Cần Node.js 22.12+ hoặc 24+. Dùng `npm.cmd` nếu PowerShell chặn `npm.ps1`.

```powershell
cd PBL6_extension
npm.cmd install
npm.cmd run build
```

Mở `chrome://extensions` (Edge: `edge://extensions`), bật **Developer mode**, chọn **Load unpacked** và thư mục `PBL6_extension\dist`. Ghim biểu tượng PhishGuard. Vào **Settings**, nhập **API Base URL** (địa chỉ BEPBL6, ví dụ `http://192.168.2.156:8010`) và **U-PIG API key** (`API_KEY` trong `.env` của BEPBL6), rồi bấm **Test connection**.

Sau khi cập nhật source: build lại, bấm Reload extension tại trang quản lý extension. `npm.cmd run dev` tự build khi source đổi; không load source hoặc Vite dev server làm extension.

## Tích hợp backend

Mặc định là địa chỉ BEPBL6 trong mạng LAN, đặt ở `DEFAULT_SETTINGS.apiBase` (`src/services/storage.ts`); đổi được trong Settings. Extension chỉ được gọi các host có trong `host_permissions` của `manifest.json`: khi IP của máy chạy BEPBL6 đổi, thêm `http://<IP mới>/*` vào đó, build lại và Reload extension. HTTP thường chỉ được phép với localhost và địa chỉ LAN riêng (10.x, 172.16–31.x, 192.168.x); host khác phải dùng HTTPS. Extension đọc `/openapi.json` để chọn đúng API đã đối chiếu với source hiện có; không thử endpoint khác khi inference thất bại.

| Backend | Model information | Scan | Screenshot |
| --- | --- | --- | --- |
| U-PIG, repo `BEPBL6` | `GET /api/v1/model` | `POST /api/v1/scans` với `{url}`, sau đó poll `GET /api/v1/scans/{scan_id}` | `GET /api/v1/screenshots/{preview_id}` |
| CrossPhire, thư mục `../PhishGuard_Backend` | `GET /model-info` | `POST /scan` với `{url}` | `GET /scans/{scan_id}/screenshot` |

Cả hai dùng `GET /health`. **Settings → Test connection** kiểm tra health và metadata model. U-PIG trả một chế độ suy luận đã chọn; các chế độ khác hiển thị **Not returned**, không bịa xác suất. CrossPhire hiển thị từng chế độ có dữ liệu. Adapter kiểm label, xác suất, bằng chứng và mode trước khi đưa lên UI. Giữ nguyên nhãn backend vì U-PIG dùng threshold riêng từng mode, không tự áp threshold 50%.

Không train hoặc chạy PyTorch trong extension. Khi backend hoặc model chưa sẵn sàng, hiển thị lỗi và Retry, không dùng mock prediction. Backend đang chạy phải cung cấp OpenAPI contract tương ứng. URL website cần dùng port HTTP/HTTPS tiêu chuẩn; U-PIG giới hạn 2048 ký tự.

## Chức năng và quyền

- Popup 400px: website hiện tại, skeleton, prediction, xác suất, inference mode, timestamp, ảnh xem trước và cảnh báo phishing.
- Tự quét: mỗi website tải xong được quét không kèm nhận diện thương hiệu (gửi `"brand": false`). BENIGN chỉ đặt badge `OK`; PHISHING đặt badge `WARN` và mở một cửa sổ cảnh báo (một lần cho mỗi website trong một phiên trình duyệt). Tab đã mở sẵn được quét khi extension vừa nạp hoặc khi chuyển sang tab đó. Không tự quét: trang localhost/LAN và trang kết quả của công cụ tìm kiếm (Google, Bing, Yahoo Search, DuckDuckGo, Brave Search, Baidu, Cốc Cốc, Yandex). Tắt bằng ô **Automatic scan** trong Settings.
- Thương hiệu chỉ được nhận diện khi bấm **Identify brand** trong popup (quét lại kèm thương hiệu, có thể mất vài phút). **Scan Current Website** quét tay, không kèm thương hiệu.
- Offscreen document tạo Web Worker để tiếp tục quét khi đóng popup. Timeout toàn lượt 360 giây; watchdog xử lý lượt bị gián đoạn. Chỉ một lượt đồng thời; nhấn trùng không gửi thêm request.
- Badge riêng từng tab: `...`, `OK`, `WARN`, `!`. Đổi URL sẽ xóa trạng thái, không gắn kết quả cũ vào trang mới.
- Lịch sử `chrome.storage.local`: URL bỏ query/fragment, domain, prediction, probability, model, mode, timestamp, status; tìm kiếm, lọc, xóa từng bản ghi hoặc toàn bộ; giới hạn 10–500.
- URL đầy đủ và trạng thái quét chỉ nằm trong `storage.session`; không lưu HTML, ảnh hoặc API key vào lịch sử.
- Khi bật tự quét, địa chỉ mỗi website bạn mở được gửi tới backend của bạn. Notifications mặc định tắt; chỉ xin optional permission khi người dùng bật và lưu. Không tự chặn/đóng/chuyển hướng website.
- Dashboard mở URL đã cấu hình (mặc định `http://localhost:5173`); lịch sử extension độc lập với frontend.

Quyền trong manifest: `activeTab`, `tabs` (đọc địa chỉ tab để tự quét), `storage`, `offscreen`, `alarms`; host: localhost, 127.0.0.1 và các IP LAN của backend đã khai báo. Host permission không giới hạn cổng. Với backend mới, thêm đúng host của nó vào `manifest.json`, build lại và Reload.

Enter the U-PIG API key in Settings. It is saved in extension settings and sent only to U-PIG API routes, not scan history. Use an authenticated server proxy for public distribution.

## Kiểm thử

```powershell
npm.cmd run typecheck
npm.cmd run lint
npm.cmd run build
npm.cmd test
# Cần Chrome và backend thật đang chạy:
npm.cmd run test:browser
```

`tests/extension.test.ts` kiểm adapter cả hai backend (có response U-PIG thực đã thu), missing modalities, threshold theo backend, schema không hợp lệ, URL, HTTP 401/403/404/429/500/503, offline, timeout, polling job lỗi, quét trùng/đồng thời, đổi URL, toàn bộ badge, watchdog, giới hạn/xóa lịch sử và manifest build. Fixture chỉ dùng trong test, không được đóng gói vào extension.

`tests/browser.mjs` dùng Chrome DevTools Protocol và profile tạm, không thay đổi profile duyệt web của bạn. Có thể đặt `CHROME_PATH` và `PHISHGUARD_API_BASE` nếu khác mặc định. Trong môi trường sandbox không chạy được renderer, cờ `PHISHGUARD_NO_SANDBOX=1` chỉ dùng cho tiến trình kiểm thử với profile tạm; extension không yêu cầu cờ này khi sử dụng bình thường.

Đã kiểm tra Chrome 157 headless với U-PIG thật (epoch 8, CPU): kết nối model, nút Test connection, lưu/validate Settings, thao tác toolbar cấp activeTab, quét website, đóng giao diện khi quét, hiển thị verdict/probability/mode/ảnh, badge, đổi URL khi quét, chuyển tab, tìm kiếm/lọc/xóa lịch sử, trang không hỗ trợ, lỗi offline và kết nối lại. `example.com` trả **BENIGN**, phishing probability **0.01245097**, mode **full**. Đây là kết quả model, không phải nhãn ground truth hoặc bằng chứng đánh giá độ chính xác tổng thể.

Giới hạn kiểm thử: popup gốc của toolbar không render ổn định qua headless automation; suite kích hoạt toolbar thật để cấp activeTab rồi kiểm cùng tài liệu popup trong tab extension. Chưa xác nhận trực quan popup gốc bằng thao tác tay, thông báo hệ điều hành hoặc Edge. Các trường hợp PHISHING, lỗi HTTP và thiếu modality được kiểm bằng fixture/mô phỏng, không truy cập website phishing thật. Backend không bị dừng hoặc sửa trong kiểm thử offline: chỉ đổi API Base URL trong profile kiểm thử rồi khôi phục.

Chrome giới hạn thời gian chờ fetch ở service worker; request dài và polling chạy trong Web Worker thuộc offscreen document. Xem [Chrome service worker lifecycle](https://developer.chrome.com/docs/extensions/develop/concepts/service-workers/lifecycle).

Source, cấu hình, test và output build là các file cần thiết; không tạo ZIP trùng lặp. `dist/` là thư mục load unpacked.

## API key khi build

Tệp `.env.local` (không đưa lên git) có thể đặt `UPIG_API_KEY`. Khi build, khóa này được ghi vào `dist/local-config.json` và extension dùng nó khi Settings chưa có khóa cho backend mặc định. Bản build như vậy chứa khóa: không chia sẻ thư mục `dist` đó; build không có biến này nếu cần phát hành.

## Hiển thị thương hiệu

Extension đọc `result.brand_analysis` từ API U-PIG (`app/brand_analysis.py` trong BEPBL6, provider `brand_discovery`) và không tự gọi dịch vụ thương hiệu nào. Thẻ thương hiệu hiện tên, tên miền đã quét, các tên miền chính thức trong BKB, logo BKB và ghi chú về câu trả lời của máy Brand_Discovery (xem README của BEPBL6). Kết quả thương hiệu không làm đổi nhãn của U-PIG và không được lưu vào lịch sử.
