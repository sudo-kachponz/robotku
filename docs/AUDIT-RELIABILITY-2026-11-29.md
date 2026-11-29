# Audit reliabilitas Robotku — 29 Nov 2026

Cakupan: firmware ESP32-S3 (`firmware/robotku-esp32`, 2.7.0-mk), web app (`src/`), backend
(relay Cloudflare, AI worker, server TTS lokal) dan pipeline deploy. Audit baca-kode, belum diuji di
hardware (board sedang brownout). **Terverifikasi** = jalur kodenya sudah dicek ulang manual;
**Kode** = dilacak oleh auditor dari kode; **Dugaan** = tergantung perilaku runtime yang belum diukur.

## P0 — kerjakan dulu (keamanan dan robot yang tidak mau berhenti)

| # | Area | Masalah | Dampak | Perbaikan terkecil | Status |
|---|------|---------|--------|--------------------|--------|
| 1 | Deploy | Password FTP hosting tertulis sebagai fallback di `.github/workflows/deploy.yml:71-73` dan `scripts/deploy.py:9-11`; repo **PUBLIC** | Siapa pun bisa login FTP, mengganti isi hub.robotku.id, menanam JS pencuri token/password robot | Ganti password FTP di panel hosting **sekarang** (password lama tetap ada di riwayat git), simpan hanya di GitHub Secrets, hapus fallback | Terverifikasi |
| 2 | Deploy | lftp `ftp:ssl-allow false` dan `ftplib.FTP()` → kredensial + file lewat FTP polos, padahal step bernama "FTPS" | Kredensial bisa disadap di jalur jaringan | `ftp:ssl-force true; ftp:ssl-protect-data true`; Python `FTP_TLS` + `prot_p()` | Terverifikasi |
| 3 | Firmware | `OTA_UPDATE`, `SET_WIFI`, JSON `SET_RELAY` diterima dari BLE (tanpa pairing), WS LAN :81 (tanpa auth) dan relay; URL bebas, `http` boleh, `https` `setInsecure()`, tanpa tanda tangan | Orang di dekat robot / satu WiFi / yang tahu kode relay bisa mem-flash firmware jahat permanen | Tolak 3 perintah itu kecuali dari USB (atau BLE + sentuh TOUCH 1); OTA hanya dari `https://hub.robotku.id/` dengan CA | Kode |
| 4 | Relay | Kode relay 6 karakter saja cukup untuk mengendalikan robot (`REQUIRE_WEB_LOGIN` mati) dan controller terbaru menendang yang lama (4412, tidak di-retry) | Murid membaca kode teman di layar lalu mengambil alih robotnya | Aktifkan `REQUIRE_WEB_LOGIN=1` setelah `/login` di-deploy; sementara tolak takeover tanpa token | Terverifikasi |
| 5 | Firmware | Perintah BLE diproses langsung di task NimBLE (`main.cpp:2164` `onWrite` → `feed` → `handleCommand`), paralel dengan `loop()` | Race di TLS relay, String OLED, servo/NeoPixel → PANIC/relay putus; OTA via BLE bisa stack overflow (stack 4 KB) | `onWrite` hanya mengisi `xStreamBuffer`; `loop()` yang memproses | Terverifikasi |
| 6 | Firmware | Putusnya WS LAN tidak menghentikan motor (`main.cpp:2200` hanya `wsClients--`), tanpa heartbeat WS; `watchdogArmed` global dimatikan oleh link lain; DRIVE_DIRECT diterima tanpa HELLO | Robot bisa terus melaju penuh setelah WiFi laptop putus | `stopAllActuators()` di WS DISCONNECTED, `wsServer.enableHeartbeat(2000,1000,2)`, arm watchdog di setiap perintah gerak | Terverifikasi |
| 7 | Web | Loop reconnect tanpa akhir: `teardown()` memanggil `disconnect()` saat store masih menunjuk transport lama → `scheduleReconnect()` → timer tidak dibersihkan saat link baru tersambung (`connection.ts:155-161, 179-212`) | Setiap klik "sambung" kedua / blip sinyal → koneksi diputus-sambung terus; di serial bisa me-reset ESP32 | `storeSetTransport(null)` sebelum `disconnect()`, abaikan callback dari transport lama, `clearReconnect()` saat `connected` | Kode + probe test |
| 8 | Web | Program blok tetap jalan setelah keluar dari Block Coding (cleanup unmount tidak memanggil `runner.stop()`) | Robot terus bergerak tanpa tombol Stop yang terlihat; heartbeat menjaga watchdog tetap hidup | `useEffect(() => () => runnerRef.current?.stop(), [])` | Kode |
| 9 | Web | Mode Joystick/Base/Lab I/O tidak mengirim stop saat unmount, window blur, atau `pointercancel` | Tombol W ditahan lalu alt-tab → robot menabrak dinding | Listener `blur` + cleanup yang memanggil `stopAll()`; `onPointerCancel` di slider | Kode |
| 10 | AI | AI worker tanpa auth/rate limit; `/stt` tanpa batas ukuran body | Siapa pun bisa menghabiskan kuota LLM/Whisper/TTS berbayar | Rate limit Cloudflare per IP, token bertanda tangan, tolak body `/stt` > 2 MB, batas biaya di akun provider | Kode |

## P1 — reliabilitas harian di kelas

| # | Area | Masalah | Perbaikan terkecil | Status |
|---|------|---------|--------------------|--------|
| 11 | Deploy | `scripts/deploy.py` (fallback saat lftp gagal) mengabaikan `FTP_REMOTE_DIR` → build `/development` bisa tertulis ke root produksi | `cwd(FTP_REMOTE_DIR)` setelah login, keluar bila kosong | Terverifikasi |
| 12 | Deploy | Deploy tidak atomik: pass 1 `--delete` chunk lama sebelum HTML baru naik; `cancel-in-progress: true` bisa memotong mirror | Pass 1 tanpa `--delete`, hapus di akhir; `cancel-in-progress: false` | Kode |
| 13 | Firmware | Upload MIC_STT memblok `loop()` puluhan detik (setiap frame juga dicetak ke Serial 115200) → FAILSAFE palsu setelah tiap ucapan, relay/WS tidak dilayani | Mirror ke Serial hanya bila USB aktif; kirim 1 frame per `loop()` | Kode |
| 14 | Firmware | OTA tanpa validasi pasca-boot (Arduino menandai image valid sebelum `setup()`), loop download tanpa timeout | `verifyRollbackLater()` + tandai valid setelah 30 s stabil; timeout 15 s tanpa data | Kode |
| 15 | Firmware | Reconnect relay tiap 3 s tanpa backoff; DISCONNECTED dari percobaan gagal ikut `stopAllActuators()` | Stop hanya jika sebelumnya tersambung; backoff sampai 60 s | Kode |
| 16 | Firmware | ESTOP/STOP_SOUNDS tidak menghentikan TTS yang sedang di-stream (chunk berikutnya menyalakan lagi) | Set `pcmStreamRecv=false; pcmStreamPlay=false` di kedua handler | Terverifikasi |
| 17 | Firmware | Hal yang menambah lonjakan arus (relevan dengan brownout): TTS mu-law skala penuh di volume 100, servo langsung ke kecepatan penuh, servo P5 ditahan di posisi stall, `loop()` tanpa yield | Volume default 60, slew-limit servo, lepas P5 setelah deadline, `delay(1)` di akhir `loop()` | Dugaan (listrik) |
| 18 | Firmware | Pemulihan brownout lemah: flag `wifiTry` hanya ingat satu boot | Penghitung `RTC_NOINIT` brownout beruntun → safe mode (WiFi/LED/volume dibatasi) | Kode |
| 19 | Web | Watchdog browser diberi makan oleh *write* yang sukses, bukan balasan robot → link WS/relay setengah mati tetap tampil "terhubung" | Untuk ws/relay pakai `lastRxTime`; BLE/serial putus setelah ±3 ACK hilang | Kode |
| 20 | Web | Heartbeat relay 1000 ms vs timeout firmware 2000 ms; frame `FAILSAFE` dari robot tidak ditangani di web | Heartbeat relay 500 ms; tampilkan toast saat `FAILSAFE` | Kode |
| 21 | Web | Panggilan AI tanpa timeout (`fetch` TTS, stream chat); stream putus di tengah ditambah teks "mode demo" | `AbortSignal.timeout`; fallback demo hanya jika belum ada konten | Kode |
| 22 | Web/FW | Karakter `;` di string (password WiFi, teks OLED) memotong perintah | `JSON.stringify(cmd).replace(/;/g, '\\u003b')` | Kode |
| 23 | Web | Listener `visibilitychange` di `ControlLayout.tsx:52` tidak pernah dilepas → menumpuk per halaman, tiap tab disembunyikan mengirim N× ESTOP | Handler bernama + `removeEventListener` di cleanup | Terverifikasi |
| 24 | Web | Link relay tersimpan auto-tersambung saat app dibuka → di PC lab bersama merebut robot orang lain | Simpan di `sessionStorage` atau tanya dulu | Kode |
| 25 | Web | Panel OTA menawarkan "pembaruan" ke 2.4.0-mk (tanpa BLE) karena cek versi hanya `!==`; status "updating" bisa macet | Perbarui `ota.json`, bandingkan semver, timeout 120 s | Kode |
| 26 | Relay | Durable Object tidak memakai Hibernation API → setiap robot yang menyala ditagih sepanjang hari | `state.acceptWebSocket` + auto-response untuk `robot_alive` | Kode (biaya dugaan) |
| 27 | Relay | Rate limiter menghitung "robot offline" (4404) sebagai gagal → satu kelas di balik satu NAT bisa terkunci 10 menit | Jangan hitung 4404; rate limit token salah di Worker | Kode |
| 28 | Relay | `/login` belum di-deploy (404 di produksi); client menampilkan "Login robot gagal." tanpa alasan; 4401 tidak ada di `RELAY_CLOSE` → di-retry 30× | Deploy relay; cek `res.ok`; `4401: {retry:'no'}` | Terverifikasi |

## P2 — dicatat

- Heap churn: buffer baris firmware ditambah per karakter (`String +=`) → `reserve(9100)` sekali di `setup()`.
- `ultrasonicRead` memakai `pulseIn` 25 ms di jalur perintah; `oledStatus()` render sinkron ~30 ms.
- `esp-web-tools@10` dimuat dari unpkg tanpa versi pasti → pin versi atau self-host.
- `localStorage` dibaca tanpa try/catch di `BlockCoding.tsx` → crash bila storage diblokir sekolah.
- Server TTS lokal: `Content-Length` negatif membaca tanpa batas, tanpa timeout, bind `0.0.0.0`.
- Token robot dibandingkan dengan `!==` (bukan constant-time); token web lewat query string (masuk log).

## Hardware: fitur yang dihapus dari UI (29 Nov, commit c96dd4e)

Profil board default sekarang **Makerkit S3 v1.3** (bukan Robotku V3). Dihapus dari tampilan: slider cahaya/suhu/
kelembapan, readout heading & jarak tempuh, Button 2, capit & penanda kepala di simulator; template "Pecahkan
Balon" dan "Ikuti Garis"; port P3/P4 dan "4 WHEEL"; keybind Grab/Release dan mapping Arms; sumber kamera
ESP32-Cam; kartu firmware board non-S3. Definisi blok lama tetap terdaftar agar proyek lama tetap terbuka.
