# Mô phỏng mạch bằng Wokwi

Project đã có `diagram.json` và `wokwi.toml` ở thư mục gốc. Mạch Wokwi có một ESP32 DevKit V1, tối đa 10 HX711 5 kg (mỗi khay một cảm biến), OLED SSD1306 I2C, 10 NeoPixel nối chuỗi (mỗi khay một đèn) và còi piezo thụ động. Đèn của khay nào nhấp nháy đỏ khi khay đó xuống dưới 15%; còi chung bíp 2 kHz theo nhịp 200 ms bật / 800 ms tắt nếu có ít nhất một khay thấp. Cảnh báo được gỡ khi khay hồi phục đến 20%. Wokwi Simulator extension `wokwi.wokwi-vscode` đã cài trong VS Code.

Trong diagram Wokwi, VCC của HX711 và OLED nối với `VIN` 5V vì hai part model của Wokwi khai báo nguồn 5V. Đây chỉ là cách mô phỏng; **không sao chép dây 5V này sang phần cứng thật**. Hướng dẫn phần cứng thật dùng 3V3 để giữ mức GPIO ESP32 an toàn; đối chiếu datasheet module thực. Các pin HX711 trong profile Wokwi được khai báo riêng như sau:

| Khay | DOUT | SCK |
|---:|---:|---:|
| 1–5 | GPIO16, 17, 18, 19, 23 | GPIO0, 2, 4, 5, 12 |
| 6–10 | GPIO32, 39, 34, 35, 36 | GPIO13, 14, 15, 21, 22 |

OLED Wokwi dùng SDA GPIO27 và SCL GPIO33 để tránh trùng chân cảm biến. Dải NeoPixel dùng GPIO25 làm DATA; DOUT của mỗi đèn nối tới DIN đèn kế tiếp. Cả 10 đèn dùng chung nguồn và GND. Đây là pinout của **profile Wokwi 10 khay**, không phải hướng dẫn nối 10 HX711 ngoài đời. Profile phần cứng `esp32dev` vẫn chỉ khởi tạo một HX711 và một LED cảnh báo chung theo [docs/hardware-setup.md](hardware-setup.md).

## Chạy simulator

1. Mở project root `E:\doan_iot` trong VS Code.
2. Build đúng profile simulation:

```powershell
& 'C:\Users\as\AppData\Local\Programs\Python\Python314\Scripts\pio.exe' run -e esp32dev_wokwi
```

Hoặc chạy `PlatformIO: Build` với environment `esp32dev_wokwi`.

3. Mở Command Palette (`Ctrl+Shift+P`), chạy **Wokwi: Start Simulator**. Nếu simulator đang mở từ trước khi build profile hoặc sửa diagram, bấm Stop rồi Start lại để nạp firmware mới.
4. Khởi động Docker stack và chạy `npm run dev` trong thư mục `web`; mở URL Vite, chọn **Mô phỏng mạch**.
5. Nhập số khay 1–10 và bấm **Áp dụng**. Đợi firmware kết nối MQTT và nhận cấu hình khay. Wokwi load được gửi từ web qua Node-RED tới đúng `trayId`.
6. Kéo một khay xuống 14% để đèn NeoPixel đúng khay đó nhấp nháy đỏ và còi chung kêu; đưa khay lên 20% để tắt cảnh báo. Thử một khay thấp cạnh một khay bình thường để xác nhận chỉ đèn của khay thấp sáng.
7. Xem Wokwi Terminal/Serial Monitor. Kết nối thành công in dòng MQTT connected/subscribed; mỗi lần lấy mẫu in `[WOKWI] tray-demo-02 net=... units=... stock=... low=...` cho từng khay đang dùng. OLED hiển thị trang tổng số chiếc/khay cần nạp rồi luân phiên chi tiết từng khay.

Web còn có trang **Kệ 10 khay** để xem mô hình kệ 5 tầng × 2 khay, chỉnh % và bật/tắt riêng từng khay. Khay tắt không được lấy mẫu, không tham gia cảnh báo; các khay còn lại vẫn hoạt động bình thường dù không liên tiếp. Bật/tắt khay không xóa tải mô phỏng cuối trong phiên firmware, nên khay không tụt về giá trị HX711 mặc định khi bật lại. Bấm **Bật đủ 10 khay để điều khiển Wokwi** nếu muốn bật toàn bộ; thay đổi slider trong MQTT mode tự gửi tới khay tương ứng sau debounce.

Có thể thay đổi trực tiếp thuộc tính `load` của từng HX711 trong diagram để thử cảm biến Wokwi. Nếu đang dùng web để demo, web gửi gross weight giả lập tới firmware; dữ liệu đó điều khiển cùng luồng xử lý tồn kho và cảnh báo trên Wokwi.

Nếu lệnh Wokwi yêu cầu quyền truy cập/account, đăng nhập Wokwi trong VS Code theo hướng dẫn extension. Diagram và firmware config vẫn nằm trong repository.

## Mốc demo theo scope gốc

Khay demo có sức chứa 200 chiếc, khối lượng 2.5 g/chiếc, ngưỡng 15%, hồi phục 20%. Firmware tare khi khay ảo rỗng. HX711 Wokwi part loại `5kg` có raw range xấp xỉ 0–2100; profile `esp32dev_wokwi` dùng calibration factor mô phỏng `0.42 counts/g`. Profile phần cứng `esp32dev` không đổi và không dùng factor mô phỏng này.

| HX711 load | Net mass ước tính | Số chiếc | Mức tồn | LED / còi |
|---:|---:|---:|---:|---|
| `0.100 kg` | 100 g | 40 | 20% | Tắt |
| `0.075 kg` | 75 g | 30 | 15% | Tắt, điều kiện là `<15%` |
| `0.070 kg` | 70 g | 28 | 14% | Nhấp nháy / bíp |
| `0.050 kg` | 50 g | 20 | 10% | LED khay đó nhấp nháy đỏ / còi bíp |

Kịch bản quay: bắt đầu 100 g/20%; giảm tải của một khay xuống 70 g/14% để thấy đúng NeoPixel của khay đó nhấp nháy đỏ và còi chung bíp; tăng lại 100 g/20% để tắt cảnh báo. Số chiếc là ước tính có làm tròn.

Nếu Serial báo `low=0`, kiểm tra tải/tare/ngưỡng. Nếu `low=1` nhưng đèn không sáng, kiểm tra GPIO25 → DIN, chuỗi DOUT → DIN giữa các NeoPixel và nguồn/GND chung; Stop/Start simulator sau khi build lại. Nếu không nghe còi, kiểm tra GPIO26 → chân `1` của buzzer và chân `2` → GND trong sơ đồ.

## Ranh giới với Docker demo

Profile `esp32dev_wokwi` kết nối Wi-Fi mô phỏng `Wokwi-GUEST`, subscribe MQTT public topic `rack30/wokwi/a6c13d8e/load` và **không** đọc `include/secrets.h`. Node-RED bridge API/web slider phát gross weight giả lập lên topic này; firmware Wokwi dùng giá trị nhận được để cập nhật OLED/LED. Mạch thật/profile `esp32dev` vẫn dùng `include/secrets.h` và broker local/LAN riêng.

Để nối web với Wokwi: khởi động Docker stack, build `esp32dev_wokwi`, Stop/Start Wokwi Simulator, kiểm tra dòng MQTT connected/subscribed, chạy `npm run dev`, rồi vào **Mô phỏng mạch** hoặc **Kệ 10 khay**. Chọn số khay và bấm **Áp dụng** nếu cần; trên trang kệ, dùng nút **Bật/Tắt** để thay đổi trạng thái riêng của từng khay. API `/api/demo/rack` phát cấu hình retained riêng theo khay; API `/api/trays/:trayId/config` gửi thay đổi bật/tắt và API `/api/simulation` gửi `trayId` cùng gross weight lên HiveMQ topic load. Chỉ tải mô phỏng của các khay đang bật mới được gửi tới Wokwi.

Wokwi gửi telemetry, trạng thái kết nối/LWT và cấu hình ACK ngược về Node-RED qua HiveMQ; Node-RED chuyển chúng vào topic inventory local để cập nhật web. Trạng thái trên trang **Kệ 10 khay** báo riêng khi Wokwi thực sự gửi uplink; chỉ thấy “Node-RED OK · chờ Wokwi” nghĩa là simulator chưa chạy hoặc chưa kết nối broker.

Để kéo thanh tồn trên Vite dev server và đồng bộ tự động với Wokwi, khởi động Docker Compose rồi chạy `npm run dev` trong thư mục `web`. Mở URL Vite hiển thị (thường là `http://localhost:5173/app/`; nếu cổng bận, Vite có thể chọn cổng khác). Chế độ mặc định proxy API sang Node-RED; kéo thanh trên **Tổng quan**, **Mô phỏng mạch** hoặc **Kệ 10 khay** sẽ gửi mức cuối sau 300 ms không thay đổi. Dùng `npm run dev:local` nếu cần mô phỏng nội bộ không qua MQTT. Dùng mức 14% để kích hoạt cảnh báo (đúng 15% chưa thấp hơn ngưỡng); tăng lên 20% để phục hồi.

Bridge này dùng HiveMQ public broker, nên topic/payload demo có thể quan sát được bởi bên thứ ba. Chỉ gửi khối lượng/SKU demo; không đưa Wi-Fi password, MQTT credentials hay dữ liệu cá nhân lên broker public. Không dùng topic bridge này cho cảm biến/mua hàng thật.

Hai màn demo bổ sung nhau: Wokwi chứng minh mạch/firmware; web+HA chứng minh 4 tầng MQTT/backend/application.

Wokwi load cell là mô hình ảo, không phải phép hiệu chuẩn hay đo sai số của loadcell vật lý.
