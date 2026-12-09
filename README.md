# Monitoring DC Rectifier · Elektrokoagulasi (Cloudflare Edition)

Sistem pemantauan tegangan, arus, daya, dan energi DC rectifier secara realtime, bermigrasi penuh ke **Cloudflare Workers + D1 + Static Assets** (tanpa Firebase).

```
PZEM-017 ──RS485── ESP32 ──WiFi/HTTPS (tiap 10 dtk)───► Cloudflare Worker (/api/device/ingest)
                                                               │
                                                        Cloudflare D1 (SQLite)
                                                               │
Browser / HP (Login per-User & Admin) ◄─── Workers Static Assets + /api/*
```

## Spesifikasi 3 Unit DC Supply

| Unit | Pemilik | ID Alat (`DEVICE_ID`) | Tegangan Maks | Arus Maks | Daya Maks | Shunt (`PZEM_RANGE`) |
| --- | --- | --- | --- | --- | --- | --- |
| DC Supply 1 | Moeez | `rectifier01` | 30 V | 6 A | 180 W | 50 A / 75 mV (`1`) |
| DC Supply 2 | Rachmad | `rectifier02` | 30 V | 30 A | 900 W | 50 A / 75 mV (`1`) |
| DC Supply 3 | Zain Adita | `rectifier03` | 60 V | 30 A | 1.800 W | 50 A / 75 mV (`1`) |

**Hak akses web (wajib login):**
- **User (`moeez`, `rachmad`, `zain`)**: hanya dapat memantau, melihat riwayat/export, dan mengatur kalibrasi unit miliknya sendiri.
- **Admin (`admin`)**: memantau ringkasan & detail ketiga unit sekaligus, mengelola akun user, dan merotasi token ESP32.

---

## 1. Persiapan & Deploy ke Cloudflare

Butuh **Node.js 20+** dan akun Cloudflare (paket Free sudah cukup).

Di terminal folder `web/`:

```powershell
npm install
npx wrangler login
npx wrangler d1 create monitoring-rectifier-db
```

1. Salin `database_id` hasil perintah `wrangler d1 create` ke file `web/wrangler.jsonc`.
2. Buat kredensial awal (akun `admin`, `moeez`, `rachmad`, `zain`, serta `DEVICE_TOKEN` untuk ketiga ESP32):
   ```powershell
   npm run setup
   ```
   Simpan password dan `DEVICE_TOKEN` yang tercetak di terminal.
3. Terapkan skema & seed ke D1 remote, lalu set secret sesi dan deploy:
   ```powershell
   npm run db:migrate:remote
   npx wrangler secret put SESSION_SECRET
   npm run deploy
   ```
   *(Isi `SESSION_SECRET` dengan teks acak panjang, misalnya 32+ karakter).*

---

## 2. Uji Lokal Sebelum Deploy (Opsional)

Di folder `web/`:

```powershell
npm run setup
npm run db:migrate:local
npm run dev
```

Buka `http://127.0.0.1:8787`, lalu jalankan simulator dari terminal lain di folder proyek:

```powershell
# Salin tools/simulator.env.example -> tools/simulator.env lalu isi DEVICE_TOKEN
node tools/simulator.js --device rectifier01 --token <TOKEN_RECTIFIER01>
node tools/simulator.js --device rectifier02 --token <TOKEN_RECTIFIER02>
node tools/simulator.js --device rectifier03 --token <TOKEN_RECTIFIER03>
```

---

## 3. Upload Firmware ESP32

1. Arduino IDE → Boards Manager → install **esp32 by Espressif Systems** (board **ESP32 Dev Module** atau **DOIT ESP32 DEVKIT V1**).
2. Library Manager → install **ModbusMaster** (Doc Walker), **Adafruit SSD1306**, dan **Adafruit GFX Library**.
3. Salin `firmware/rectifier_daq/config.example.h` menjadi `config.h` di folder yang sama. `config.h` berisi password WiFi dan token, jadi sengaja tidak ikut ke Git (lihat `.gitignore`).
   Lalu buka `rectifier_daq.ino` dan ubah tab `config.h`:
   - `WIFI_SSID` & `WIFI_PASS`: WiFi 2,4 GHz dengan akses internet.
   - `API_BASE_URL`: URL Cloudflare Worker hasil `npm run deploy` (tanpa `/` di akhir).
   - `DEVICE_ID`: `rectifier01` (Moeez), `rectifier02` (Rachmad), atau `rectifier03` (Zain Adita).
   - `DEVICE_TOKEN`: login web sebagai admin → **Pengaturan → Token ESP32 per Alat → Buat / Ganti Token ESP32** pada unit yang sama, lalu tempel. Server menentukan alat dari token, bukan dari `DEVICE_ID`.
   - `CAL_IN_FIRMWARE`: `0` (disarankan, web yang mengalibrasi) atau `1` (alat mengalibrasi sendiri; isi gain 1 / offset 0 di halaman Pengaturan).
4. Wiring: RS485 TXD → GPIO18, RXD → GPIO19; OLED SDA → GPIO21, SCL → GPIO22; tombol NEXT → GPIO27, PREV → GPIO26 (kaki lain ke GND). Semua pin bisa diubah di `config.h`.
5. Upload dan buka Serial Monitor 115200. ESP32 membaca PZEM dan langsung mengirim tiap **10 detik** (baris CSV berakhiran `cloudflare`). Jika WiFi putus, data disimpan ke LittleFS (`/cf_new.csv`) dan dikirim ulang otomatis saat tersambung; buffer lama dari firmware versi Firebase (`/fb_*.csv`) ikut dipindahkan dan dikirim.
6. OLED menampilkan 4 halaman (tombol NEXT/PREV): **DATA**, **WIFI** (termasuk status token/server), **SISTEM**, dan **ERROR** (mis. "Token belum diisi", "Token ditolak (401)", "RS485 tak ada balasan").

---

## 4. Estimasi Kuota Cloudflare Free (3 Alat Aktif 24/7)

| Kuota Cloudflare Free | Pemakaian Sistem Ini (3 Alat × 24 Jam Nonstop) |
| --- | --- |
| Worker Requests: 100.000 / hari | ~25.920 request ingest/hari (1 kiriman tiap 10 detik per alat) + polling browser tiap 15 detik selama tab dashboard/pengaturan terbuka (±5.760 request/hari per tab, ±11.520 untuk tab admin; polling berhenti saat tab disembunyikan). File statis (`html/js/css/vendor`) disajikan oleh Workers Static Assets tanpa memakan kuota Worker. |
| D1 Rows Written: 100.000 / hari | ~56.160 row write/hari (`25.920` `reading_batches` + `25.920` update `devices` + `4.320` `agg1m`), tetap menyimpan seluruh pembacaan 10-detikan secara utuh. |
| D1 Storage: 5 GB | ±15 MB / bulan untuk 3 alat. |

---

## 5. Endpoint API

Semua endpoint ada di `web/src/index.js`. Waktu memakai detik unix (UTC); web menampilkannya dalam WIB.

| Metode & Path | Akses | Fungsi |
| --- | --- | --- |
| `GET /api/health` | publik | Cek Worker hidup. |
| `GET /api/auth/me` | publik | User yang sedang login (atau `null`). |
| `POST /api/auth/login` · `POST /api/auth/logout` | publik | Login `{username, password}` (cookie sesi 7 hari) / keluar. |
| `POST /api/device/ingest` | ESP32 (`Authorization: Bearer <DEVICE_TOKEN>`) | Kirim data, rata-rata per menit, notifikasi, dan status live. Balasan berisi kalibrasi & ambang terbaru. |
| `GET /api/devices` | login | Daftar alat yang boleh dilihat + status online. |
| `GET /api/live?device=rectifier01` | login | Data terakhir, ±10 menit data, dan 30 notifikasi terakhir. |
| `GET /api/history?device=..&from=..&to=..&mode=auto\|raw\|agg1m` | login | Riwayat; `auto` memakai rata-rata per menit untuk rentang > 6 jam. |
| `PUT /api/settings?device=..` | login | Simpan kalibrasi & ambang. |
| `DELETE /api/data?device=..` | login | Hapus semua data alat. |
| `GET/POST /api/admin/users`, `PATCH/DELETE /api/admin/users/<id>` | admin | Kelola akun. |
| `POST /api/admin/devices/<id>/rotate-token` | admin | Buat token ESP32 baru (tampil sekali). |

Cara melihatnya:
- **Browser:** login di web, lalu buka mis. `https://<worker>/api/live?device=rectifier01` di tab yang sama (cookie login ikut terkirim), hasilnya JSON.
- **DevTools:** F12 → tab **Network** → filter `api` → klik request → **Preview/Response** (dashboard memanggil `/api/live` tiap 15 detik).
- **Log realtime Worker:** `npx wrangler tail` di folder `web/`, atau Cloudflare Dashboard → Workers & Pages → `monitoring-rectifier` → **Logs**.
- **Isi database:** `npx wrangler d1 execute monitoring-rectifier-db --remote --command "SELECT id, last_ts, last_v, last_i, fw FROM devices"`.
