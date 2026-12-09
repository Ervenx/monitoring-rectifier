// =====================================================================
//  Pengaturan firmware (versi Cloudflare Workers + D1, dengan OLED diagnostik).
//  TEMPLATE: salin file ini menjadi config.h, isi WiFi & token, lalu upload.
//  config.h tidak ikut ke Git karena berisi password WiFi dan token alat.
// =====================================================================
#pragma once

// ---- WiFi: harus 2,4 GHz dan terhubung ke internet tanpa halaman login (hotspot HP paling aman) ----
#define WIFI_SSID        "NAMA_WIFI_2_4GHZ"
#define WIFI_PASS        "PASSWORD_WIFI"

// ---- Server Cloudflare Workers (tanpa "/" di akhir) ----
#define API_BASE_URL     "https://monitoring-rectifier.elektrokoagulasi.workers.dev"

// ---- Identitas & token alat ----
//   DC Supply 1 (Moeez,      30 V /  6 A) -> DEVICE_ID = "rectifier01"
//   DC Supply 2 (Rachmad,    30 V / 30 A) -> DEVICE_ID = "rectifier02"
//   DC Supply 3 (Zain Adita, 60 V / 30 A) -> DEVICE_ID = "rectifier03"
// DEVICE_TOKEN: login web sebagai admin -> Pengaturan -> "Token ESP32 per Alat" -> "Buat / Ganti Token ESP32"
// pada unit yang sama dengan DEVICE_ID, lalu tempel di sini. Server menentukan alat dari TOKEN, jadi token
// rectifier02 yang terpasang di alat rectifier01 akan membuat data masuk ke rectifier02 (OLED memberi peringatan).
#define DEVICE_ID        "rectifier01"
#define DEVICE_TOKEN     "ISI_DEVICE_TOKEN_DARI_PANEL_ADMIN"

// ---- PZEM-017 lewat modul TTL-RS485 (wiring terbaru) ----
#define PIN_RX           18      // RX ESP32 <- pin TXD modul RS485
#define PIN_TX           19      // TX ESP32 -> pin RXD modul RS485
#define PZEM_ADDR        0x01
#define PZEM_RANGE       1       // range shunt: 0 = 100 A, 1 = 50 A, 2 = 200 A, 3 = 300 A (ketiga unit 50 A / 75 mV)

// ---- OLED SSD1306 0,96" (I2C) dan 2 tombol halaman ----
#define PIN_SDA          21      // hindari GPIO12 (pin strapping, bisa membuat ESP32 gagal boot)
#define PIN_SCL          22
#define PIN_BTN_NEXT     27      // kaki lain tombol ke GND (pull-up internal, tanpa resistor)
#define PIN_BTN_PREV     26

// ---- Kalibrasi ----
//   0 = data di D1 MENTAH, halaman web yang menerapkan gain/offset dari halaman Pengaturan (disarankan)
//   1 = alat mengalibrasi sendiri memakai CAL_V_GAIN dst. di rectifier_daq.ino;
//       WAJIB isi v_gain = 1, v_offset = 0, i_gain = 1, i_offset = 0 di halaman Pengaturan web
#define CAL_IN_FIRMWARE  0

// ---- Waktu ----
// Tiap pembacaan langsung dikirim (1 request). Jangan di bawah 10000: 3 alat x 1 request / 10 detik
// = 25.920 request/hari, masih aman di kuota gratis Cloudflare (100.000 request/hari).
#define READ_INTERVAL_MS  10000  // baca PZEM sekaligus kirim ke Cloudflare tiap 10 detik
#define OFFLINE_ALERT_S   20     // koneksi putus selama ini atau lebih dicatat sebagai notifikasi
#define NTP_SERVER_1      "pool.ntp.org"
#define NTP_SERVER_2      "time.google.com"

// ---- Buffer offline di flash (LittleFS) ----
// Dua file x 600 KB = sekitar 1,2 MB, cukup untuk kira-kira 2 hari data tiap 10 detik.
// Kalau penuh, data paling lama dibuang.
#define BUFFER_FILE_MAX  (600UL * 1024UL)

// ---- Watchdog: ESP32 restart sendiri kalau macet selama ini ----
#define WDT_TIMEOUT_S    30
