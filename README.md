# EN–VI Live Translator — OpenAI V2.3.1

Website cá nhân thu âm thanh từ tab/cửa sổ/màn hình máy tính, micro laptop hoặc hai nguồn cùng lúc; dịch sang tiếng Việt theo thời gian thực và nhận diện tiếng Anh bằng một phiên transcription độc lập.

## Kiến trúc

- Frontend: React + Vite.
- Backend: FastAPI; API key gốc chỉ nằm trong `backend/.env`.
- Translation: `gpt-realtime-translate` qua `/v1/realtime/translations` WebRTC.
- English source transcript: `gpt-live-transcribe` trong một Realtime transcription session riêng, qua `/v1/realtime/client_secrets` và `/v1/realtime/calls`.
- Source language hint: `languages: ["en"]` và prompt ngữ cảnh bài giảng chỉ gửi trong schema `type: "transcription"`. Không thêm tham số `language` vào translation client-secret endpoint.
- Browser audio capture: `getDisplayMedia()` (computer/tab audio) và `getUserMedia()` (microphone). Cả hai nguồn được mix bằng Web Audio API.
- Dedicated transcription session uses client-side commit: commit sau khoảng 550 ms im lặng hoặc tối đa 3,5 giây khi audio liên tục. VAD dùng ngưỡng âm lượng thấp hơn (RMS 0,0035 / peak 0,012) để không bỏ qua giọng giảng nhỏ từ micro laptop; các ngưỡng này có thể điều chỉnh theo thiết bị và môi trường.
- Persistence: IndexedDB local browser profile.

## Cài đặt

Yêu cầu: Windows 10/11, Chrome/Edge mới, Node.js 22.12+, Python 3.10+.

1. Copy `backend/.env.example` thành `backend/.env`.
2. Đặt `OPENAI_API_KEY=sk-...` trong `backend/.env`; không đặt key ở frontend.
3. Terminal 1:

```powershell
cd backend
py -m venv .venv
.venv\Scripts\activate
pip install -r requirements.txt
python -m uvicorn main:app --host 127.0.0.1 --port 8000 --reload
```

4. Terminal 2:

```powershell
cd frontend
npm install
npm run dev
```

5. Mở `http://localhost:5173`.

## Dùng website

- Chọn Computer Audio, Microphone hoặc Cả hai nguồn.
- Microphone: cấp quyền microphone và đặt thiết bị input đúng trong Windows Sound Settings.
- Computer Audio: chọn tab đang phát và bật Share tab audio.
- Transcript English nhận từ `gpt-live-transcribe`; bản dịch Vietnamese nhận từ `gpt-realtime-translate`.
- Chọn phạm vi Anh + Việt / chỉ Anh / chỉ Việt rồi sao chép hoặc xuất `.md`, `.txt`, `.json`.
- Nút tạo prompt mở bản xem trước; có thể sao chép hoặc tải prompt `.txt`.

## Nhận diện lời nói nhanh và nhạc

Phiên bản 2.3.1 tạo `AudioContext` ngay trong thao tác nhấn nút bắt đầu rồi tái sử dụng cho VAD, tránh tạo audio context quá muộn sau các lần chờ mạng. Bộ dò âm thanh được hạ ngưỡng và cắt đoạn liên tục ngắn hơn (3,5 giây) để transcript tiếng Anh có cơ hội cập nhật sớm hơn. Nếu luồng transcription không khởi động, thông báo lỗi được giữ lại thay vì bị thông báo thành công ghi đè.

`gpt-live-transcribe` là mô hình realtime speech-to-text, có gợi ý ngôn ngữ, prompt ngữ cảnh và low-latency mode. Nó có thể cải thiện nhận diện lời giảng nói nhanh so với việc lấy transcript phụ từ phiên dịch, nhưng không đảm bảo bắt đúng mọi từ. Giọng hát, nhạc nền lớn, reverb, bè và lời bị che bởi nhạc vẫn có thể làm sai hoặc mất từ. Hãy đánh giá bằng đoạn giảng nói thật; không dùng bài hát làm bài test chính cho chất lượng phiên âm bài giảng.

## Chi phí tham khảo

Theo trang giá/model OpenAI được kiểm tra khi tạo bản này:
- `gpt-realtime-translate`: khoảng **$0.034/phút**.
- `gpt-live-transcribe`: khoảng **$0.017/phút**.
- Chạy đồng thời hai luồng: khoảng **$0.051/phút**, tương đương khoảng **$3.06/giờ**. Chi phí thực tế có thể thay đổi; hãy theo dõi Usage/Billing trong Platform.

## Xuất file / prompt

- Dropdown phạm vi áp dụng cho cả sao chép và tải file.
- `Chỉ tiếng Anh` tạo `.md`, `.txt` hoặc `.json` chỉ chứa English transcript.
- `Chỉ tiếng Việt` chỉ chứa Vietnamese translation.
- `Anh + Việt` chứa cả hai.
- Menu Xuất file mở bằng click, không phụ thuộc hover.
- Prompt tạo bài học mở modal xem trước để có thể kiểm tra nội dung trước khi copy; có fallback clipboard và tải prompt TXT.

## Giới hạn và quyền riêng tư

- Transcript lưu trên máy/trình duyệt hiện tại bằng IndexedDB; không tự đồng bộ cloud.
- MVP lưu văn bản, không lưu file audio gốc.
- Không thu âm lớp học/cuộc gọi khi chưa có quyền hoặc chưa thông báo phù hợp.
- Realtime ASR có thể sai tên riêng, số, từ chuyên ngành và giọng hát. Hãy rà soát trước khi sử dụng làm tài liệu học chính thức.
- Hai phiên OpenAI chạy song song làm tăng chi phí. Khi chỉ muốn dịch, cần bổ sung tùy chọn tắt luồng transcription hoặc dừng cả hai phiên để tránh phát sinh chi phí ngoài dự kiến.

## Troubleshooting

- `/api/health` phải trả `openai_configured: true` và `dedicated_transcription: true`.
- Nếu tiếng Việt hoạt động nhưng English không hiện, kiểm tra Network tab request `/api/transcription-session`, sau đó kiểm tra lỗi `conversation.item.input_audio_transcription...` trong Console.
- Nếu chọn chỉ English mà file vẫn có Vietnamese, kiểm tra dropdown phạm vi; V2.3 áp dụng cùng scope cho copy và export.
- Nếu menu export không mở, click nút `Xuất file` (không cần hover).
- Nếu prompt không copy được, modal vẫn cho xem/chọn toàn bộ nội dung và tải prompt `.txt`.
