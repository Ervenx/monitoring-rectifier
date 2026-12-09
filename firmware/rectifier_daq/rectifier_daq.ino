/*
  Monitoring DC Rectifier - firmware ESP32 (versi Cloudflare Workers + D1, dengan OLED diagnostik lokal)
  ------------------------------------------------------------------------------------------------------
  Membaca PZEM-017 DC (Modbus-RTU, RS485) tiap 10 detik dan langsung mengirimnya ke Cloudflare Worker
  (POST <API_BASE_URL>/api/device/ingest, header "Authorization: Bearer <DEVICE_TOKEN>") lewat HTTPS.
  Kalau WiFi/internet putus, data disimpan di flash (LittleFS) dan dikirim ulang setelah tersambung.
  Ambang notifikasi dihitung di alat; kalibrasi dan ambang dari halaman Pengaturan web ikut terbawa di
  balasan setiap kiriman, jadi tidak ada permintaan tambahan.

  Layar OLED 0,96" (SSD1306, I2C) dan 2 tombol menjadi panel diagnostik lokal. Tombol NEXT dan PREV
  berpindah antar 4 halaman:
    1 DATA   : V dan I (terkalibrasi), hambatan (V/I), daya, status kirim, buffer
    2 WIFI   : nama WiFi, status (terhubung/sambung ulang/tanpa internet/mati), latensi, sinyal, status token
    3 SISTEM : status ESP, RS485, PZEM, range PZEM, memori, penyebab reset, lama menyala
    4 ERROR  : daftar error aktif beserta petunjuk (halaman 1-3 hanya memberi petunjuk "lihat hal 4")
  Layar hanya menampilkan hasil pengecekan nyata dari program:
    - WiFi        : WiFi.status() dan kekuatan sinyal (RSSI); "tanpa internet" = WiFi OK tetapi server tidak terjangkau
    - Latensi     : lama permintaan ke Cloudflare terakhir (ms). ESP32 tidak bisa mengukur kecepatan link dalam Mbps
    - Jam         : dari NTP; kalau NTP diblokir jaringan (sering di WiFi kampus), jam diambil dari server Cloudflare
    - Token/Kirim : kode HTTP kiriman terakhir (401 = token salah) dan umur kiriman sukses terakhir
    - RS485       : OK kalau ada balasan sekecil apa pun (termasuk balasan rusak), ERROR kalau tidak ada sama sekali
    - PZEM        : OK kalau balasan sah (ID dan CRC benar), selain itu ERROR dengan kode Modbus
  Catatan: kode 0xE2 (timeout) berarti tidak ada balasan sama sekali. Dari sisi ESP32, kabel A/B yang putus dan
  PZEM yang tidak dicatu 5V terlihat sama; layar hanya bisa memberi petunjuk, bukan memastikan.

  Perubahan versi 3.1 (dari 2.5 Firebase):
    - Firebase (login akun alat, PATCH multi-path, GET settings, POST notifikasi) diganti SATU permintaan per
      pembacaan ke Cloudflare Worker. Notifikasi ikut di dalam kiriman yang sama.
    - Pin, interval, dan mode kalibrasi diatur di config.h (tidak lagi ditimpa di file ini).
    - Buffer offline lama dari versi Firebase (/fb_*.csv) dipindahkan ke buffer Cloudflare dan ikut dikirim.
    - Jam cadangan dari server Cloudflare kalau NTP tidak bisa dijangkau.
    - Peringatan di OLED kalau token yang terpasang milik alat lain (server memakai alat sesuai TOKEN).

  Mode kalibrasi (CAL_IN_FIRMWARE di config.h):
    0 = (bawaan) D1 menyimpan nilai MENTAH, halaman web yang menerapkan gain/offset dari halaman Pengaturan.
        OLED tetap menampilkan nilai terkalibrasi memakai gain/offset terakhir dari server (disimpan di flash).
    1 = alat menerapkan kalibrasi sendiri (CAL_V_GAIN dst. di bawah) SEBELUM mengirim. WAJIB di halaman Pengaturan
        web: v_gain = 1, v_offset = 0, i_gain = 1, i_offset = 0; kalau tidak, halaman ERROR menampilkan
        "Kalibrasi ganda!" dan satu notifikasi dikirim ke web. Energi terkalibrasi dihitung berjalan (lihat calEnergy).
    Versi firmware di web ("3.1-cf-kal-web" atau "3.1-cf-kal-alat") menunjukkan mode yang sedang berjalan.

  Board   : ESP32 DevKitC V4 (WROOM-32U/32D) -> pilih "ESP32 Dev Module" atau "DOIT ESP32 DEVKIT V1"
  Library : ModbusMaster (Doc Walker), Adafruit SSD1306, Adafruit GFX
            WiFi, WiFiClientSecure, HTTPClient, LittleFS, Preferences, Wire sudah termasuk paket board ESP32.
  Serial  : 115200 baud, data dicetak dalam format CSV.

  Pin (atur di config.h):
            RS485 : pin TXD modul -> GPIO18 (PIN_RX), pin RXD modul -> GPIO19 (PIN_TX), VCC -> 3V3, GND -> GND
            OLED  : SDA -> GPIO21 (PIN_SDA), SCL -> GPIO22 (PIN_SCL), VCC -> 3V3, GND -> GND
            Tombol: NEXT -> GPIO27, PREV -> GPIO26; kaki lain tiap tombol ke GND (pull-up internal, tanpa resistor)
            PZEM A/B/GND -> modul A+/B-/GND; 5V sisi komunikasi PZEM dari charger terpisah

  Isi kiriman ke /api/device/ingest (lihat web/src/index.js):
    {"fw":"3.1-cf-kal-web",
     "readings":[[ts,seq,v,i,p,e,buf], ...],                       data per 10 detik (buf=1: dari buffer offline)
     "agg1m":[[menit,n,nb,v,vmin,vmax,i,imin,imax,p,e0,e1], ...],   rata-rata, min, maks per menit
     "alerts":[{"t":..,"kind":"v_high","value":..,"message":".."}], notifikasi (ambang, menyala, sempat offline)
     "live":{"t":..,"seq":..,"v":..,"i":..,"p":..,"e":..,"alarm":{"v":"ok","i":"ok"}}}
  Balasan: {"ok":true,"device":"rectifier01","serverTime":..,"settings":{"v_gain":..,"v_offset":..,...,"i_max":..}}
*/
#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <HTTPClient.h>
#include <ModbusMaster.h>
#include <LittleFS.h>
#include <Preferences.h>
#include <esp_task_wdt.h>
#include <sys/time.h>
#include <time.h>
#include <math.h>
#include <esp_system.h>
#include <Wire.h>                       // [OLED]
#include <Adafruit_GFX.h>               // [OLED]
#include <Adafruit_SSD1306.h>           // [OLED]
#if __has_include(<esp_arduino_version.h>)
#include <esp_arduino_version.h>
#endif
#include "config.h"

// ---- nilai bawaan kalau tidak diatur di config.h ----
#ifndef READ_INTERVAL_MS
#define READ_INTERVAL_MS 10000
#endif
#if READ_INTERVAL_MS < 10000
#warning "READ_INTERVAL_MS di bawah 10 detik: tiap pembacaan = 1 request, kuota gratis Cloudflare bisa habis untuk 3 alat"
#endif
#ifndef PIN_RX
#define PIN_RX 18
#endif
#ifndef PIN_TX
#define PIN_TX 19
#endif

// [KALIBRASI] lihat penjelasan mode di atas
#ifndef CAL_IN_FIRMWARE
#define CAL_IN_FIRMWARE 0
#endif
// Konstanta mode 1: rata-rata dua kalibrasi Anda (5 Nov: V 1,0178 / I 0,9133; 6 Nov: V 1,0127 / I 0,9105).
// Hasilnya berbeda paling banyak 0,25% (V) dan 0,15% (I) dari masing-masing kalibrasi. Ganti dengan hasil
// Lembar_Kalibrasi_PZEM017.xlsx kalau Anda mengkalibrasi ulang dengan alat acuan.
#ifndef CAL_V_GAIN
#define CAL_V_GAIN 1.01525f
#endif
#ifndef CAL_V_OFFSET
#define CAL_V_OFFSET 0.0f
#endif
#ifndef CAL_I_GAIN
#define CAL_I_GAIN 0.9119f
#endif
#ifndef CAL_I_OFFSET
#define CAL_I_OFFSET 0.0f
#endif

// [OLED] nilai bawaan; timpa di config.h kalau perlu
#ifndef PIN_SDA
#define PIN_SDA 21                      // jangan GPIO12 (pin strapping, lihat peringatan boot di Serial)
#endif
#ifndef PIN_SCL
#define PIN_SCL 22
#endif
#ifndef OLED_ADDR
#define OLED_ADDR 0x3C
#endif
#ifndef PIN_BTN_NEXT
#define PIN_BTN_NEXT 27                 // tombol halaman berikutnya (kaki lain ke GND)
#endif
#ifndef PIN_BTN_PREV
#define PIN_BTN_PREV 26                 // tombol halaman sebelumnya (kaki lain ke GND)
#endif
#ifndef OLED_SLEEP_MS
#define OLED_SLEEP_MS 0                 // layar mati setelah sekian ms tanpa tombol (0 = selalu menyala); tetap menyala saat ada error
#endif
#ifndef OLED_AUTO_ERR_PAGE
#define OLED_AUTO_ERR_PAGE 0            // 1 = loncat otomatis ke halaman ERROR saat muncul error baru
#endif
#ifndef HEAP_MIN_BYTES
#define HEAP_MIN_BYTES 15000            // memori bebas di bawah ini membuat status ESP menjadi ERROR
#endif
#define OLED_PAGES 4
#ifndef NET_RETRY_MS
#define NET_RETRY_MS 30000              // setelah permintaan gagal tersambung, jangan coba lagi selama ini
#endif
#ifndef HTTP_CONNECT_TIMEOUT_MS
#define HTTP_CONNECT_TIMEOUT_MS 4000
#endif
#ifndef HTTP_READ_TIMEOUT_MS
#define HTTP_READ_TIMEOUT_MS 8000
#endif
#ifndef OLED_REFRESH_MS
#define OLED_REFRESH_MS 500             // layar digambar ulang tiap 0,5 detik
#endif
#ifndef OLED_I2C_HZ
#define OLED_I2C_HZ 400000              // turunkan ke 100000 kalau layar sering berkedip/acak (noise)
#endif

#if CAL_IN_FIRMWARE
#define FW_VERSION "3.1-cf-kal-alat"    // nilai di D1 sudah terkalibrasi oleh alat
#else
#define FW_VERSION "3.1-cf-kal-web"     // nilai di D1 mentah; web yang mengalibrasi
#endif

// ------------------------------------------------------------------
ModbusMaster     pzem;
Preferences      prefs;
WiFiClientSecure tlsApi;

const char *BUF_NEW = "/cf_new.csv";   // data terbaru yang belum terkirim
const char *BUF_OLD = "/cf_old.csv";   // data lebih lama (dikirim lebih dulu)
const uint32_t SEQ_SAVE_EVERY = 50;    // seq disimpan ke flash tiap 50 data (hemat umur flash)
const int FLUSH_LINES = 30;            // baris buffer per kiriman (= batas sampel per baris D1 di server)

// kode hasil khusus dari apiIngest (kode HTTP asli tetap dikembalikan apa adanya)
const int E_NOTOKEN = -100;            // DEVICE_TOKEN di config.h belum diisi
const int E_NOWIFI  = -101;            // WiFi tidak tersambung
const int E_WAIT    = -102;            // permintaan ditunda: belum waktunya mencoba lagi setelah gagal tersambung

uint32_t seqNo = 0, seqSaved = 0, bootId = 0;
bool     rangeSet = false, fsOk = false, bufHasData = false, bootAlertSent = false;
uint32_t lastRead = 0, lastWifiTry = 0, lastTimeWarn = 0, lastTimeSync = 0;
uint32_t okCount = 0, failCount = 0;
uint32_t offlineSince = 0;             // detik unix saat kiriman mulai gagal; 0 = tersambung
uint32_t netBlockedUntil = 0;          // millis(): sebelum ini tidak ada permintaan baru ke server (setelah gagal tersambung)
uint32_t flushBlockedUntil = 0;        // millis(): sebelum ini kirim ulang buffer ditunda (setelah gagal)
bool     calKnown = false;             // kalibrasi sudah diketahui (dari server atau dari flash)
bool     calDouble = false;            // mode alat aktif tetapi gain/offset di web bukan 1/0 (kalibrasi ganda)
bool     calAlertSent = false;         // notifikasi kalibrasi ganda sudah dikirim sejak boot

// posisi pengiriman ulang buffer
String   flushFile = "";
size_t   flushPos = 0;

// kalibrasi dan ambang dari balasan server (halaman Pengaturan web); NAN = ambang tidak dipakai
struct Settings {
  float vGain = 1, vOff = 0, iGain = 1, iOff = 0;
  float vMin = NAN, vMax = NAN, iMin = NAN, iMax = NAN;
} cfg;
const char *ALARM_NAME[] = { "ok", "high", "low" };
int alarmV = 0, alarmI = 0;            // 0 = normal, 1 = di atas batas, 2 = di bawah batas

// notifikasi yang ikut dikirim bersama data
// (semua struct ditaruh di atas fungsi karena Arduino IDE menyisipkan prototipe fungsi sebelum fungsi pertama)
struct PendingAlert { uint32_t t; char kind[16]; bool hasValue; float value; char msg[200]; };
const int ALERT_MAX = 6;

// rata-rata per menit
struct Agg {
  uint32_t min = 0, e0 = 0, e1 = 0;
  uint16_t n = 0, nb = 0;
  float sv = 0, si = 0, sp = 0, vmin = 0, vmax = 0, imin = 0, imax = 0;
} agg;
bool aggActive = false;

// [OLED] status WiFi untuk layar
enum { WS_OFF = 0, WS_CONNECTING, WS_RECONNECT, WS_NOINET, WS_OK };

// [OLED] satu baris error untuk halaman ERROR: judul dan petunjuk (maksimal 21 karakter)
struct ErrItem { char t[22]; char h[22]; };

// [OLED] status diagnostik yang dicatat dari hasil pengecekan nyata
struct Diag {
  uint8_t  pzemCode = 0xFF;            // hasil Modbus terakhir: 0 = sukses, 0xE2 = timeout, 0xE3 = CRC, 0xFF = belum pernah baca
  uint16_t pzemFailStreak = 0;         // jumlah gagal baca beruntun
  uint32_t pzemLastOkMs = 0;           // millis() pembacaan sukses terakhir; 0 = belum pernah
  float    v = 0, i = 0, p = 0;        // nilai mentah sukses terakhir (belum dikalibrasi)
  uint32_t e = 0;
  int      sendCode = 0;               // hasil kiriman terakhir: 200 = sukses; 0 = belum pernah
  uint32_t sendOkMs = 0;               // millis() kiriman sukses terakhir
  uint16_t sendFailStreak = 0;         // jumlah kiriman gagal beruntun
  uint32_t rttMs = 0;                  // latensi permintaan terakhir ke Cloudflare (ms)
  uint32_t sentCount = 0;              // jumlah data terkirim sejak boot (termasuk kirim ulang buffer)
  bool     wifiEver = false;           // pernah tersambung WiFi sejak boot (membedakan "menyambung" dan "sambung ulang")
  bool     timeFromServer = false;     // jam diambil dari server Cloudflare karena NTP gagal
  char     srvDevice[16] = "";         // ID alat menurut server (dari token); beda dengan DEVICE_ID = token salah pasang
  char     lastErr[22] = "";           // error aktif terakhir (untuk halaman ERROR)
  uint32_t lastErrMs = 0;
} diag;

Adafruit_SSD1306 oled(128, 64, &Wire, -1);
bool     oledOk = false;
uint8_t  oledAddr = OLED_ADDR;
uint32_t lastOled = 0, lastOledProbe = 0;
uint8_t  oledPage = 0;                 // halaman yang sedang tampil (0-3)
uint32_t lastActivity = 0;             // waktu tombol terakhir ditekan
bool     oledSleeping = false;
volatile uint32_t btnRise[2] = { 0, 0 };         // kapan tombol terakhir terlihat terlepas (menolak pantulan kontak)
volatile bool     btnFlag[2] = { false, false }; // tekanan yang menunggu diproses

// ------------------------------------------------------------------
bool timeValid() { return time(nullptr) > 1700000000; }

void saveSeq() { prefs.putUInt("seq", seqNo); seqSaved = seqNo; }

uint32_t nextSeq() {
  uint32_t s = seqNo++;
  if (seqNo - seqSaved >= SEQ_SAVE_EVERY) saveSeq();
  return s;
}

// Jam WIB "19:47"
void hhmm(uint32_t ts, char *out) {
  time_t w = (time_t)ts + 7 * 3600;
  struct tm tm;
  gmtime_r(&w, &tm);
  strftime(out, 6, "%H:%M", &tm);
}

// DEVICE_TOKEN sudah diisi (bukan teks contoh)
bool tokenSet() { return strncmp(DEVICE_TOKEN, "ISI_", 4) != 0 && strlen(DEVICE_TOKEN) >= 16; }

// Gagal tersambung ke server (bukan kode HTTP dari server): timeout, koneksi ditolak, dsb.
bool isNetErr(int c) { return c < 0 && c != E_NOWIFI && c != E_NOTOKEN && c != E_WAIT; }

// Ambil nilai teks dari JSON sederhana: "kunci": "nilai"
String jsonString(const String &body, const char *key) {
  String k = String("\"") + key + "\"";
  int i = body.indexOf(k);
  if (i < 0) return "";
  i = body.indexOf(':', i + k.length());
  if (i < 0) return "";
  i = body.indexOf('"', i + 1);
  if (i < 0) return "";
  int j = body.indexOf('"', i + 1);
  return j < 0 ? "" : body.substring(i + 1, j);
}

// Ambil angka dari JSON sederhana: "kunci": 1.23 ; NAN kalau tidak ada atau null.
// Pakai double supaya detik unix (10 digit) tidak kehilangan presisi.
double jsonDouble(const String &body, const char *key) {
  String k = String("\"") + key + "\"";
  int i = body.indexOf(k);
  if (i < 0) return NAN;
  i = body.indexOf(':', i + k.length());
  if (i < 0) return NAN;
  const char *p = body.c_str() + i + 1;
  while (*p == ' ') p++;
  char *end;
  double v = strtod(p, &end);
  return end == p ? NAN : v;
}
float jsonNumber(const String &body, const char *key) { return (float)jsonDouble(body, key); }

// ---------------- Kalibrasi ----------------
// Nilai mentah PZEM dikalibrasi dengan gain dan offset dari halaman Pengaturan web (dibawa balasan server).
// Disimpan di flash supaya OLED tetap menampilkan nilai terkalibrasi saat alat offline atau baru menyala.
float calV(float v) {
#if CAL_IN_FIRMWARE
  return fmaxf(0.0f, v * CAL_V_GAIN + CAL_V_OFFSET);
#else
  return fmaxf(0.0f, v * cfg.vGain + cfg.vOff);
#endif
}
float calI(float i) {
#if CAL_IN_FIRMWARE
  return fmaxf(0.0f, i * CAL_I_GAIN + CAL_I_OFFSET);
#else
  return fmaxf(0.0f, i * cfg.iGain + cfg.iOff);
#endif
}

void loadCal() {
#if CAL_IN_FIRMWARE
  calKnown = true;                                        // kalibrasi tertanam di alat
  return;
#endif
  float vg = prefs.getFloat("vg", NAN);
  if (isnan(vg)) return;                                  // belum pernah tersimpan
  cfg.vGain = vg;
  cfg.vOff  = prefs.getFloat("vo", 0.0f);
  cfg.iGain = prefs.getFloat("ig", 1.0f);
  cfg.iOff  = prefs.getFloat("io", 0.0f);
  calKnown = true;
}

// Ditulis hanya kalau berubah (hemat umur flash)
void saveCalIfChanged() {
  if (prefs.getFloat("vg", NAN) != cfg.vGain) prefs.putFloat("vg", cfg.vGain);
  if (prefs.getFloat("vo", NAN) != cfg.vOff)  prefs.putFloat("vo", cfg.vOff);
  if (prefs.getFloat("ig", NAN) != cfg.iGain) prefs.putFloat("ig", cfg.iGain);
  if (prefs.getFloat("io", NAN) != cfg.iOff)  prefs.putFloat("io", cfg.iOff);
}

#if CAL_IN_FIRMWARE
// Energi terkalibrasi (Wh) dihitung BERJALAN: tiap pembacaan menambahkan selisih penghitung PZEM x (gain V x gain I).
// Dengan cara ini angka tidak melompat saat mode diaktifkan (mulai dari nilai mentah) atau saat konstanta diganti
// (gain baru hanya berlaku untuk energi berikutnya). Disimpan ke flash tiap 1 Wh atau 10 menit.
double   eCal = -1.0, eSavedCal = 0.0;
uint32_t eLastRaw = 0, eSavedAt = 0;
uint32_t calEnergy(uint32_t eRaw) {
  const double K = (double)CAL_V_GAIN * (double)CAL_I_GAIN;
  if (eCal < 0.0) {                                       // pertama kali sejak boot: muat dari flash
    eCal = prefs.getDouble("ec", -1.0);
    eLastRaw = prefs.getUInt("er", 0);
    if (eCal < 0.0) { eCal = (double)eRaw; eLastRaw = eRaw; }   // belum pernah ada: mulai dari nilai mentah, tanpa lompatan
    eSavedCal = eCal;
    eSavedAt = millis();
  }
  if (eRaw >= eLastRaw) eCal += (double)(eRaw - eLastRaw) * K;
  else                  eCal += (double)eRaw * K;         // penghitung PZEM direset
  eLastRaw = eRaw;
  if (eCal - eSavedCal >= 1.0 || millis() - eSavedAt > 600000UL) {
    prefs.putDouble("ec", eCal);
    prefs.putUInt("er", eRaw);
    eSavedCal = eCal;
    eSavedAt = millis();
  }
  return (uint32_t)llround(eCal);
}
#endif

// ---------------- OLED: panel diagnostik lokal dengan 2 tombol ----------------
// Layar 128x64 dengan font 6x8 = 8 baris x 21 karakter. Baris 0 = judul, baris 1-7 = isi.
// Halaman: 1 DATA, 2 WIFI, 3 SISTEM, 4 ERROR. Tombol NEXT dan PREV berpindah halaman.
bool i2cPresent(uint8_t addr) {
  Wire.beginTransmission(addr);
  return Wire.endTransmission() == 0;
}

void oledLine(uint8_t row, const char *text) {
  oled.setCursor(0, row * 8);
  oled.print(text);
}

// Baris 7 dibalik (putih) supaya petunjuk error menarik perhatian
void oledHint(const char *text) {
  oled.fillRect(0, 56, 128, 8, SSD1306_WHITE);
  oled.setTextColor(SSD1306_BLACK);
  oled.setCursor(0, 56);
  oled.print(text);
  oled.setTextColor(SSD1306_WHITE);
}

// Umur sejak millis() tertentu: "5s", "3m", "2j"
void fmtAge(uint32_t sinceMs, char *out, size_t n) {
  uint32_t s = (millis() - sinceMs) / 1000;
  if (s < 90)        snprintf(out, n, "%lus", (unsigned long)s);
  else if (s < 5400) snprintf(out, n, "%lum", (unsigned long)((s + 30) / 60));
  else               snprintf(out, n, "%luj", (unsigned long)((s + 1800) / 3600));
}

void noteSend(int code) {
  diag.sendCode = code;
  if (code == 200) { diag.sendOkMs = millis(); diag.sendFailStreak = 0; }
  else if (diag.sendFailStreak < 65535) diag.sendFailStreak++;
}

// Hasil kiriman terakhir dalam kata-kata singkat
void sendDetail(char *out, size_t n) {
  int c = diag.sendCode;
  char age[8];
  if (c == 0)              snprintf(out, n, "belum ada");
  else if (c == 200)     { fmtAge(diag.sendOkMs, age, sizeof(age)); snprintf(out, n, "OK %s lalu", age); }
  else if (c == E_NOWIFI)  snprintf(out, n, "WiFi putus");
  else if (c == E_NOTOKEN) snprintf(out, n, "token kosong");
  else if (c == 401)       snprintf(out, n, "token DITOLAK");
  else if (c == -11)       snprintf(out, n, "GAGAL timeout");
  else if (c < 0)          snprintf(out, n, "GAGAL err %d", c);
  else                     snprintf(out, n, "GAGAL HTTP %d", c);
}

// ---- WiFi ----
// WiFi tersambung belum tentu internet jalan: "tanpa internet" = WiFi OK tetapi permintaan ke server gagal tersambung.
// Kode HTTP positif (mis. 401) berarti server terjangkau, jadi internet jalan.
bool noInternet() {
  if (WiFi.status() != WL_CONNECTED) return false;
  if (diag.sendFailStreak < 1) return false;
  return isNetErr(diag.sendCode);
}

int wifiState() {
  if (WiFi.getMode() == WIFI_MODE_NULL) return WS_OFF;
  if (WiFi.status() == WL_CONNECTED) return noInternet() ? WS_NOINET : WS_OK;
  return diag.wifiEver ? WS_RECONNECT : WS_CONNECTING;
}

const char *wifiStateText(int s) {
  switch (s) {
    case WS_OFF:        return "MATI";
    case WS_CONNECTING: return "MENYAMBUNG";
    case WS_RECONNECT:  return "SAMBUNG ULANG";
    case WS_NOINET:     return "TANPA INTERNET";
    default:            return "TERHUBUNG";
  }
}

int rssiLevel(int rssi) {              // 0-4 batang
  if (rssi >= -55) return 4;
  if (rssi >= -65) return 3;
  if (rssi >= -75) return 2;
  if (rssi >= -85) return 1;
  return 0;
}

// Batang sinyal 4 tingkat; y = batas atas area setinggi 8 piksel
void drawSignalBars(int x, int y, int level) {
  for (int b = 0; b < 4; b++) {
    int h = 2 + b * 2;                 // tinggi 2, 4, 6, 8
    int bx = x + b * 5;
    if (b < level) oled.fillRect(bx, y + 8 - h, 4, h, SSD1306_WHITE);
    else           oled.drawFastHLine(bx, y + 7, 4, SSD1306_WHITE);
  }
}

// ---- Status ESP ----
const char *resetName() {
  switch (esp_reset_reason()) {
    case ESP_RST_POWERON:   return "POWER-ON";
    case ESP_RST_EXT:       return "TOMBOL RESET";
    case ESP_RST_SW:        return "SOFTWARE";
    case ESP_RST_PANIC:     return "PANIC/CRASH";
    case ESP_RST_INT_WDT:   return "WDT INTERRUPT";
    case ESP_RST_TASK_WDT:  return "WDT TASK";
    case ESP_RST_WDT:       return "WDT";
    case ESP_RST_DEEPSLEEP: return "DEEP SLEEP";
    case ESP_RST_BROWNOUT:  return "BROWNOUT";
    default:                return "LAINNYA";
  }
}

const char *resetHint() {
  switch (esp_reset_reason()) {
    case ESP_RST_BROWNOUT: return "catu 5V/USB lemah";
    case ESP_RST_PANIC:    return "program crash";
    default:               return "program macet";
  }
}

bool resetAbnormal() {
  esp_reset_reason_t r = esp_reset_reason();
  return r == ESP_RST_PANIC || r == ESP_RST_INT_WDT || r == ESP_RST_TASK_WDT || r == ESP_RST_WDT || r == ESP_RST_BROWNOUT;
}

// Reset tak normal dianggap masalah selama 30 menit pertama setelah boot
bool resetWarn() { return resetAbnormal() && millis() < 1800000UL; }

// true = ESP baik; detail singkat penyebab kalau tidak
bool espStatus(char *d, size_t n) {
  d[0] = '\0';
  if (ESP.getFreeHeap() < HEAP_MIN_BYTES) { snprintf(d, n, "heap"); return false; }
  if (!fsOk)                              { snprintf(d, n, "FS");   return false; }
  if (resetWarn())                        { snprintf(d, n, "reset"); return false; }
  return true;
}

// Total ukuran file buffer offline (disegarkan tiap 3 detik)
uint32_t bufBytesCache = 0, bufBytesAt = 0;
uint32_t bufferBytes() {
  uint32_t now = millis();
  if (bufBytesAt != 0 && now - bufBytesAt < 3000) return bufBytesCache;
  bufBytesAt = now;
  bufBytesCache = 0;
  if (!fsOk) return 0;
  const char *files[2] = { BUF_OLD, BUF_NEW };
  for (int k = 0; k < 2; k++) {
    if (!LittleFS.exists(files[k])) continue;
    File f = LittleFS.open(files[k], FILE_READ);
    if (f) { bufBytesCache += (uint32_t)f.size(); f.close(); }
  }
  return bufBytesCache;
}

// ---- Daftar error aktif (ditampilkan di halaman terakhir) ----
// Masalah komunikasi baru dianggap error setelah gagal beruntun (supaya layar tidak berkedip karena satu kegagalan).
int collectErrors(ErrItem *e, int maxN) {
  int n = 0;
  uint32_t up = millis();
  auto add = [&](const char *t, const char *h) {
    if (n >= maxN) return;
    snprintf(e[n].t, sizeof(e[n].t), "%.21s", t);
    snprintf(e[n].h, sizeof(e[n].h), "%.21s", h);
    n++;
  };
  char buf[24];

  int ws = wifiState();
  if (ws == WS_OFF)                           add("WiFi mati", "mode WiFi nonaktif");
  else if (ws == WS_RECONNECT)                add("WiFi putus", "cek router/antena");
  else if (ws == WS_CONNECTING && up > 20000) add("WiFi belum tersambung", "cek SSID/sandi");
  else if (ws == WS_NOINET)                   add("Tanpa internet", "WiFi ok,server gagal");

  if (WiFi.status() == WL_CONNECTED && !timeValid() && up > 45000) add("Jam belum valid", "NTP & server gagal");

  if (calDouble) add("Kalibrasi ganda!", "set gain web = 1");     // alat sudah mengalibrasi; web jangan lagi

  if (!tokenSet()) add("Token belum diisi", "isi DEVICE_TOKEN");
  else if (diag.sendCode == 401) add("Token ditolak (401)", "cek DEVICE_TOKEN");
  else if (diag.sendFailStreak >= 2 && diag.sendCode != E_NOWIFI) {
    if (diag.sendCode == 404) add("API tidak ditemukan", "cek API_BASE_URL");
    else { sendDetail(buf, sizeof(buf)); add("Kirim gagal", buf); }
  }
  if (diag.srvDevice[0] && strcmp(diag.srvDevice, DEVICE_ID) != 0) {
    snprintf(buf, sizeof(buf), "data ke %s", diag.srvDevice);
    add("Token alat lain!", buf);                            // server memakai alat sesuai token, bukan DEVICE_ID
  }

  if (diag.pzemCode != 0xFF && diag.pzemCode != 0 && diag.pzemFailStreak >= 3) {
    if (diag.pzemCode == 0xE2)      add("RS485 tak ada balasan", "cek 5V,A/B,GND PZEM");
    else if (diag.pzemCode == 0xE3) add("RS485 CRC rusak", "noise/baud/kabel A-B");
    else { snprintf(buf, sizeof(buf), "PZEM error 0x%02X", diag.pzemCode); add(buf, "cek alamat/baud PZEM"); }
  }

  if (ESP.getFreeHeap() < HEAP_MIN_BYTES) add("Memori ESP rendah", "heap kecil");
  if (!fsOk)                              add("LittleFS gagal", "buffer offline mati");
  if (resetWarn()) {
    snprintf(buf, sizeof(buf), "Reset: %s", resetName());
    add(buf, resetHint());
  }

  if (alarmV) {
    float cal = calV(diag.v), lim = (alarmV == 1) ? cfg.vMax : cfg.vMin;
    snprintf(buf, sizeof(buf), "%.2fV batas %.2fV", cal, lim);
    add(alarmV == 1 ? "ALARM V tinggi" : "ALARM V rendah", buf);
  }
  if (alarmI) {
    float cal = calI(diag.i), lim = (alarmI == 1) ? cfg.iMax : cfg.iMin;
    snprintf(buf, sizeof(buf), "%.2fA batas %.2fA", cal, lim);
    add(alarmI == 1 ? "ALARM I tinggi" : "ALARM I rendah", buf);
  }
  return n;
}

// ---- Gambar halaman ----
void drawHeader(int page, int nErr) {
  static const char *title[OLED_PAGES] = { "DATA", "WIFI", "SISTEM", "ERROR" };
  char flag[8] = "";
  if (nErr > 0) snprintf(flag, sizeof(flag), "ERR%d", nErr);
  char h[32];
  snprintf(h, sizeof(h), "%-9s%-5s %d/%d", title[page], flag, page + 1, OLED_PAGES);
  oled.fillRect(0, 0, 128, 8, SSD1306_WHITE);
  oled.setTextColor(SSD1306_BLACK);
  oled.setCursor(0, 0);
  oled.print(h);
  oled.setTextColor(SSD1306_WHITE);
}

// Halaman 1: data PZEM (terkalibrasi kalau kalibrasi sudah diketahui), hambatan, pengiriman, buffer
void drawPageData(int nErr) {
  char b[32], age[8];
  if (diag.pzemCode == 0) {
    const char *tag = calKnown ? "kal" : "mentah";   // "kal" = sudah dikalibrasi; "mentah" = kalibrasi belum diketahui
    float vc = calV(diag.v), ic = calI(diag.i);
    snprintf(b, sizeof(b), "V = %.2f V %s", vc, tag);  oledLine(1, b);
    snprintf(b, sizeof(b), "I = %.2f A %s", ic, tag);  oledLine(2, b);
    if (ic > 0.01f) {                              // arus nol: hambatan tak bisa dihitung (sama dengan aturan di web)
      float r = vc / ic;
      if (r > 9999.0f) snprintf(b, sizeof(b), "R > 9999 ohm");
      else             snprintf(b, sizeof(b), "R = %.2f ohm", r);
    } else             snprintf(b, sizeof(b), "R = --- (I=0)");
    oledLine(3, b);
    snprintf(b, sizeof(b), "P = %.1f W %s", vc * ic, tag);  oledLine(4, b);
  } else {                                         // PZEM gagal: jangan tampilkan angka usang
    oledLine(1, "V = ---");
    oledLine(2, "I = ---");
    oledLine(3, "R = ---");
    oledLine(4, "P = ---");
  }

  if (diag.sendCode == 200) {
    fmtAge(diag.sendOkMs, age, sizeof(age));
    snprintf(b, sizeof(b), "Kirim: OK %s #%lu", age, (unsigned long)diag.sentCount);
  } else {
    char d[20];
    sendDetail(d, sizeof(d));
    snprintf(b, sizeof(b), "Kirim: %s", d);
  }
  oledLine(5, b);

  uint32_t bb = bufHasData ? bufferBytes() : 0;
  if (bb == 0)        snprintf(b, sizeof(b), "Buffer: kosong");
  else if (bb < 1024) snprintf(b, sizeof(b), "Buffer: %lu B", (unsigned long)bb);
  else                snprintf(b, sizeof(b), "Buffer: %lu KB", (unsigned long)(bb / 1024));
  oledLine(6, b);

  if (nErr > 0) {
    snprintf(b, sizeof(b), "ERROR(%d): lihat hal 4", nErr);
    oledHint(b);
  } else if (diag.pzemLastOkMs) {
    fmtAge(diag.pzemLastOkMs, age, sizeof(age));
    snprintf(b, sizeof(b), "Data: %s lalu", age);
    oledLine(7, b);
  } else {
    oledLine(7, "Data: belum ada");
  }
}

// Halaman 2: WiFi dan server Cloudflare
void drawPageWifi(int nErr) {
  char b[32];
  snprintf(b, sizeof(b), "SSID: %.15s", WIFI_SSID);                 oledLine(1, b);
  snprintf(b, sizeof(b), "WiFi : %s", wifiStateText(wifiState()));  oledLine(2, b);
  if (diag.rttMs) snprintf(b, sizeof(b), "Latensi: %lu ms", (unsigned long)diag.rttMs);
  else            snprintf(b, sizeof(b), "Latensi: -");
  oledLine(3, b);

  bool up = (WiFi.status() == WL_CONNECTED);
  int rssi = up ? (int)WiFi.RSSI() : -127;
  oledLine(4, "Sinyal:");
  drawSignalBars(44, 32, up ? rssiLevel(rssi) : 0);
  oled.setCursor(72, 32);
  if (up) { snprintf(b, sizeof(b), "%ddBm", rssi); oled.print(b); }
  else    oled.print("--");

  if (!tokenSet())                snprintf(b, sizeof(b), "Token: belum diisi");
  else if (diag.sendCode == 401)  snprintf(b, sizeof(b), "Token: DITOLAK (401)");
  else if (diag.sendCode == 200)  snprintf(b, sizeof(b), "Server: OK");
  else if (diag.sendCode == 0)    snprintf(b, sizeof(b), "Server: belum dites");
  else if (diag.sendCode == E_NOWIFI || diag.sendCode == E_WAIT) snprintf(b, sizeof(b), "Server: menunggu");
  else                            snprintf(b, sizeof(b), "Server: GAGAL (%d)", diag.sendCode);
  oledLine(5, b);

  if (up) { String ip = WiFi.localIP().toString(); snprintf(b, sizeof(b), "IP: %s", ip.c_str()); }
  else    snprintf(b, sizeof(b), "IP: -");
  oledLine(6, b);

  if (nErr > 0) {
    snprintf(b, sizeof(b), "ERROR(%d): lihat hal 4", nErr);
    oledHint(b);
  } else if (up) {
    snprintf(b, sizeof(b), "Kanal:%d Jam:%s", (int)WiFi.channel(), !timeValid() ? "-" : diag.timeFromServer ? "server" : "NTP");
    oledLine(7, b);
  }
}

// Halaman 3: status ESP, RS485, PZEM dan tambahan
void drawPageSystem(int nErr) {
  char b[32], d[12];
  if (espStatus(d, sizeof(d))) snprintf(b, sizeof(b), "ESP   : OK");
  else                         snprintf(b, sizeof(b), "ESP   : ERROR %s", d);
  oledLine(1, b);

  // RS485: "OK" kalau ada balasan sekecil apa pun (termasuk balasan rusak); "ERROR" kalau sama sekali tidak ada.
  switch (diag.pzemCode) {
    case 0xFF: snprintf(b, sizeof(b), "RS485 : belum dites"); break;
    case 0xE2: snprintf(b, sizeof(b), "RS485 : ERROR timeout"); break;
    case 0xE3: snprintf(b, sizeof(b), "RS485 : ERROR CRC"); break;
    default:   snprintf(b, sizeof(b), "RS485 : OK"); break;
  }
  oledLine(2, b);

  if (diag.pzemCode == 0xFF)   snprintf(b, sizeof(b), "PZEM  : belum dites");
  else if (diag.pzemCode == 0) snprintf(b, sizeof(b), "PZEM  : OK");
  else                         snprintf(b, sizeof(b), "PZEM  : ERROR 0x%02X", diag.pzemCode);
  oledLine(3, b);

  snprintf(b, sizeof(b), "Range:%s Heap:%luKB", rangeSet ? "OK" : "--", (unsigned long)(ESP.getFreeHeap() / 1024));
  oledLine(4, b);
  snprintf(b, sizeof(b), "Reset: %s", resetName());
  oledLine(5, b);

  uint32_t s = millis() / 1000;
  unsigned long dd = s / 86400, h = (s % 86400) / 3600, m = (s % 3600) / 60;
  if (dd) snprintf(b, sizeof(b), "Aktif: %lu hr %lu j %lu m", dd, h, m);
  else    snprintf(b, sizeof(b), "Aktif: %lu j %lu m", h, m);
  oledLine(6, b);

  if (nErr > 0) {
    snprintf(b, sizeof(b), "ERROR(%d): lihat hal 4", nErr);
    oledHint(b);
  } else {
    if (diag.pzemCode == 0) snprintf(b, sizeof(b), "Mentah:%.2fV %.2fA", diag.v, diag.i);
    else                    snprintf(b, sizeof(b), "FW %s #%lu", FW_VERSION, (unsigned long)bootId);
    oledLine(7, b);
  }
}

// Halaman 4: informasi error (3 error per layar, berganti otomatis tiap 3 detik kalau lebih dari 3)
void drawPageError(const ErrItem *errs, int nErr) {
  char b[32];
  if (nErr == 0) {
    oledLine(2, "Tidak ada error aktif");
    oledLine(3, "Semua berjalan normal");
    if (diag.lastErr[0]) {
      char age[8];
      fmtAge(diag.lastErrMs, age, sizeof(age));
      oledLine(5, "Error terakhir:");
      oledLine(6, diag.lastErr);
      snprintf(b, sizeof(b), "(%s lalu)", age);
      oledLine(7, b);
    } else {
      oledLine(5, "Belum ada error");
    }
    return;
  }
  int groups = (nErr + 2) / 3;
  int g = (int)((millis() / 3000) % (uint32_t)groups);
  for (int k = 0; k < 3; k++) {
    int idx = g * 3 + k;
    if (idx >= nErr) break;
    oledLine(1 + k * 2, errs[idx].t);
    snprintf(b, sizeof(b), " %.20s", errs[idx].h);
    oledLine(2 + k * 2, b);
  }
  if (groups > 1) snprintf(b, sizeof(b), "Aktif:%d  grup %d/%d", nErr, g + 1, groups);
  else            snprintf(b, sizeof(b), "Aktif: %d error", nErr);
  oledLine(7, b);
}

void oledRefresh(bool force) {
  static int prevErr = 0;
  uint32_t now = millis();
  if (!oledOk) {                                         // layar belum ada/terlepas: cek lagi tiap 30 detik
    if (now - lastOledProbe < 30000) return;
    lastOledProbe = now;
    if (!i2cPresent(oledAddr)) return;
    oledOk = oled.begin(SSD1306_SWITCHCAPVCC, oledAddr, true, false);
    if (!oledOk) return;
    oled.setTextSize(1); oled.setTextWrap(false); oled.setTextColor(SSD1306_WHITE);
  }
  if (!force && now - lastOled < OLED_REFRESH_MS) return;
  lastOled = now;
  if (!i2cPresent(oledAddr)) { oledOk = false; return; } // layar terlepas: jangan sampai menghambat program

  ErrItem errs[12];
  int nErr = collectErrors(errs, 12);
  if (nErr > 0) {                                        // simpan error terakhir untuk halaman 4
    snprintf(diag.lastErr, sizeof(diag.lastErr), "%.21s", errs[0].t);
    diag.lastErrMs = now;
  }
#if OLED_AUTO_ERR_PAGE
  if (nErr > prevErr) oledPage = OLED_PAGES - 1;         // error baru: loncat ke halaman error
#endif
  prevErr = nErr;
  (void)prevErr;

#if OLED_SLEEP_MS
  bool shouldSleep = (nErr == 0) && (now - lastActivity > OLED_SLEEP_MS);
  if (shouldSleep && !oledSleeping)  { oled.ssd1306_command(SSD1306_DISPLAYOFF); oledSleeping = true; }
  if (!shouldSleep && oledSleeping)  { oled.ssd1306_command(SSD1306_DISPLAYON);  oledSleeping = false; }
  if (oledSleeping) return;
#endif

  oled.clearDisplay();
  oled.setTextColor(SSD1306_WHITE);
  drawHeader(oledPage, nErr);
  switch (oledPage) {
    case 0:  drawPageData(nErr);          break;
    case 1:  drawPageWifi(nErr);          break;
    case 2:  drawPageSystem(nErr);        break;
    default: drawPageError(errs, nErr);   break;
  }
  oled.display();
}

// ---- Tombol ----
// Pin tombol: satu kaki ke GPIO, kaki lain ke GND (pull-up internal). Interrupt menangkap tekanan walau program
// sedang menunggu internet. Tekanan baru diterima kalau tombol sudah terlepas stabil >40 ms (menolak pantulan kontak).
void IRAM_ATTR btnHandle(uint8_t k, uint8_t pin) {
  uint32_t t = millis();
  if (digitalRead(pin) == HIGH) btnRise[k] = t;
  else if (t - btnRise[k] > 40) { btnFlag[k] = true; btnRise[k] = t; }
}
void IRAM_ATTR isrNext() { btnHandle(0, PIN_BTN_NEXT); }
void IRAM_ATTR isrPrev() { btnHandle(1, PIN_BTN_PREV); }

void setupButtons() {
  pinMode(PIN_BTN_NEXT, INPUT_PULLUP);
  pinMode(PIN_BTN_PREV, INPUT_PULLUP);
  attachInterrupt(digitalPinToInterrupt(PIN_BTN_NEXT), isrNext, CHANGE);
  attachInterrupt(digitalPinToInterrupt(PIN_BTN_PREV), isrPrev, CHANGE);
}

void handleButtons() {
  bool next = btnFlag[0], prev = btnFlag[1];
  if (!next && !prev) return;
  btnFlag[0] = false;
  btnFlag[1] = false;
  lastActivity = millis();
#if OLED_SLEEP_MS
  if (oledSleeping) { oledRefresh(true); return; }       // tekanan pertama hanya membangunkan layar
#endif
  if (next) oledPage = (oledPage + 1) % OLED_PAGES;
  if (prev) oledPage = (oledPage + OLED_PAGES - 1) % OLED_PAGES;
  oledRefresh(true);
}

void setupOled() {
  Wire.begin(PIN_SDA, PIN_SCL);
  Wire.setClock(OLED_I2C_HZ);
  Wire.setTimeOut(50);                                   // bus macet karena noise tidak membekukan program
  oledAddr = OLED_ADDR;
  if (!i2cPresent(oledAddr)) oledAddr = (OLED_ADDR == 0x3C) ? 0x3D : 0x3C;   // coba alamat satunya
  if (!i2cPresent(oledAddr)) {
    Serial.printf("# OLED tidak ditemukan (SDA=GPIO%d SCL=GPIO%d); cek kabel dan VCC, program tetap jalan\n", PIN_SDA, PIN_SCL);
    return;
  }
  oledOk = oled.begin(SSD1306_SWITCHCAPVCC, oledAddr, true, false);
  Serial.printf("# OLED: %s (alamat 0x%02X)\n", oledOk ? "OK" : "gagal diinisialisasi", oledAddr);
  if (!oledOk) return;
  oled.setTextSize(1);
  oled.setTextWrap(false);
  oled.setTextColor(SSD1306_WHITE);
  oled.clearDisplay();
  oledLine(0, "RECTIFIER MON");
  oledLine(1, "FW " FW_VERSION);
  oledLine(2, DEVICE_ID);
  oledLine(3, "-> Cloudflare");
  oledLine(5, "Memulai...");
  oled.display();
}

// ---------------- PZEM ----------------
uint8_t readPzem(float &v, float &i, float &p, uint32_t &e) {
  uint8_t r = pzem.readInputRegisters(0x0000, 6);
  if (r == pzem.ku8MBSuccess) {
    v = pzem.getResponseBuffer(0) / 100.0f;
    i = pzem.getResponseBuffer(1) / 100.0f;
    p = (pzem.getResponseBuffer(2) | ((uint32_t)pzem.getResponseBuffer(3) << 16)) / 10.0f;
    e =  pzem.getResponseBuffer(4) | ((uint32_t)pzem.getResponseBuffer(5) << 16);
  }
  return r;
}

void setPzemRange() {
  uint8_t r = pzem.writeSingleRegister(0x0003, PZEM_RANGE);
  rangeSet = (r == pzem.ku8MBSuccess);
  Serial.printf("# set range arus PZEM (%d): %s (0x%02X)\n", PZEM_RANGE, rangeSet ? "OK" : "gagal", r);
}

// ---------------- WiFi ----------------
void ensureWifi() {
  if (WiFi.status() == WL_CONNECTED) { diag.wifiEver = true; return; }   // [OLED]
  if (millis() - lastWifiTry < 15000 && lastWifiTry != 0) return;
  lastWifiTry = millis();
  Serial.printf("# menyambung WiFi \"%s\"...\n", WIFI_SSID);
  WiFi.disconnect();
  WiFi.begin(WIFI_SSID, WIFI_PASS);
}

// ---------------- Cloudflare Worker lewat HTTPS ----------------
// Balasan server membawa kalibrasi & ambang terbaru dari halaman Pengaturan, ID alat sesuai token, dan jam server.
void applyServerResp(const String &resp) {
  if (!resp.length()) return;
  Settings s;                           // default: gain 1, offset 0, tanpa ambang
  float x;
  if (!isnan(x = jsonNumber(resp, "v_gain")))   s.vGain = x;
  if (!isnan(x = jsonNumber(resp, "v_offset"))) s.vOff = x;
  if (!isnan(x = jsonNumber(resp, "i_gain")))   s.iGain = x;
  if (!isnan(x = jsonNumber(resp, "i_offset"))) s.iOff = x;
  s.vMin = jsonNumber(resp, "v_min"); s.vMax = jsonNumber(resp, "v_max");   // null -> NAN = ambang tidak dipakai
  s.iMin = jsonNumber(resp, "i_min"); s.iMax = jsonNumber(resp, "i_max");
  cfg = s;
  calDouble = CAL_IN_FIRMWARE && (fabsf(s.vGain - 1.0f) > 0.0005f || fabsf(s.vOff) > 0.0005f ||
                                  fabsf(s.iGain - 1.0f) > 0.0005f || fabsf(s.iOff) > 0.0005f);
  calKnown = true;
#if !CAL_IN_FIRMWARE
  saveCalIfChanged();                   // simpan kalibrasi ke flash kalau berubah
#endif

  String dev = jsonString(resp, "device");
  if (dev.length()) {
    if (dev != DEVICE_ID && strcmp(diag.srvDevice, dev.c_str()) != 0)
      Serial.printf("# PERINGATAN: token ini milik %s, bukan %s -> data masuk ke %s\n", dev.c_str(), DEVICE_ID, dev.c_str());
    snprintf(diag.srvDevice, sizeof(diag.srvDevice), "%s", dev.c_str());
  }

  // jam cadangan: kalau NTP belum berhasil (misalnya diblokir jaringan), pakai jam server Cloudflare
  double st = jsonDouble(resp, "serverTime");
  if (!timeValid() && st > 1700000000.0) {
    struct timeval tv = { (time_t)st, 0 };
    settimeofday(&tv, nullptr);
    diag.timeFromServer = true;
    Serial.println("# jam diambil dari server Cloudflare (NTP belum berhasil)");
  }
}

// POST <API_BASE_URL>/api/device/ingest dengan header Authorization: Bearer <DEVICE_TOKEN>.
// Mengembalikan kode HTTP (negatif = gagal tersambung), atau E_NOTOKEN / E_NOWIFI / E_WAIT kalau belum dikirim.
int apiIngest(const String &body) {
  if (!tokenSet()) return E_NOTOKEN;
  if (WiFi.status() != WL_CONNECTED) return E_NOWIFI;
  if ((int32_t)(netBlockedUntil - millis()) > 0) return E_WAIT;   // baru saja gagal tersambung: jangan menahan program lagi
  HTTPClient http;
  http.setReuse(true);                 // pakai ulang koneksi TLS supaya tidak jabat tangan tiap kiriman
  http.setConnectTimeout(HTTP_CONNECT_TIMEOUT_MS);
  http.setTimeout(HTTP_READ_TIMEOUT_MS);
  esp_task_wdt_reset();
  uint32_t t0 = millis();
  int code = -1;
  String resp;
  if (http.begin(tlsApi, String(API_BASE_URL) + "/api/device/ingest")) {
    http.addHeader("Content-Type", "application/json");
    http.addHeader("Authorization", String("Bearer ") + DEVICE_TOKEN);
    code = http.POST(body);
    if (code > 0) resp = http.getString();
    http.end();
  }
  if (code > 0) diag.rttMs = millis() - t0;             // [OLED] latensi permintaan terakhir (ms)
  if (isNetErr(code)) { netBlockedUntil = millis() + NET_RETRY_MS; tlsApi.stop(); }   // koneksi rusak: buka baru nanti
  if (code == 401) Serial.printf("# server menolak token (401): %s -> cek DEVICE_TOKEN untuk %s\n", jsonString(resp, "error").c_str(), DEVICE_ID);
  if (code == 200) applyServerResp(resp);
  return code;
}

// Jam belum valid (NTP gagal): kirim kiriman kosong ke server untuk mengambil jam dari balasannya
void syncTimeFromServer() {
  if (timeValid() || WiFi.status() != WL_CONNECTED) return;
  if (millis() < 20000) return;                          // beri NTP kesempatan dulu setelah boot
  if (lastTimeSync != 0 && millis() - lastTimeSync < 30000) return;
  lastTimeSync = millis();
  int code = apiIngest(String("{\"fw\":\"") + FW_VERSION + "\"}");
  if (code != E_WAIT) noteSend(code);
}

// ---------------- isi kiriman (JSON ringkas sesuai /api/device/ingest) ----------------
void appendReadingJson(String &out, uint32_t ts, uint32_t seq, float v, float i, float p, uint32_t e, bool buffered) {
  char tmp[128];
  snprintf(tmp, sizeof(tmp), "[%lu,%lu,%.2f,%.2f,%.1f,%lu,%d]",
           (unsigned long)ts, (unsigned long)seq, v, i, p, (unsigned long)e, buffered ? 1 : 0);
  out += tmp;
}

void appendAggJson(String &out, const Agg &a) {
  char tmp[220];
  snprintf(tmp, sizeof(tmp), "[%lu,%u,%u,%.3f,%.2f,%.2f,%.3f,%.2f,%.2f,%.2f,%lu,%lu]",
           (unsigned long)a.min, (unsigned)a.n, (unsigned)a.nb,
           a.sv / a.n, a.vmin, a.vmax, a.si / a.n, a.imin, a.imax, a.sp / a.n,
           (unsigned long)a.e0, (unsigned long)a.e1);
  out += tmp;
}

void appendAlertJson(String &out, const PendingAlert &a) {
  char tmp[320];
  if (a.hasValue)
    snprintf(tmp, sizeof(tmp), "{\"t\":%lu,\"kind\":\"%s\",\"value\":%.3f,\"message\":\"%s\"}", (unsigned long)a.t, a.kind, a.value, a.msg);
  else
    snprintf(tmp, sizeof(tmp), "{\"t\":%lu,\"kind\":\"%s\",\"message\":\"%s\"}", (unsigned long)a.t, a.kind, a.msg);
  out += tmp;
}

void addAlert(PendingAlert *list, int &n, uint32_t ts, const char *kind, bool hasValue, float value, const char *msg) {
  if (n >= ALERT_MAX) return;
  PendingAlert &a = list[n++];
  a.t = ts;
  snprintf(a.kind, sizeof(a.kind), "%s", kind);
  a.hasValue = hasValue;
  a.value = value;
  snprintf(a.msg, sizeof(a.msg), "%s", msg);
}

// ---------------- ambang notifikasi ----------------
// Histeresis 2%: status baru kembali normal setelah nilai cukup jauh dari batas (supaya tidak berkedip)
int evalLimit(int prev, float x, float lo, float hi) {
  if (!isnan(hi) && (x > hi || (prev == 1 && x > hi - fabsf(hi) * 0.02f))) return 1;
  if (!isnan(lo) && (x < lo || (prev == 2 && x < lo + fabsf(lo) * 0.02f))) return 2;
  return 0;
}

// Hitung status alarm dari nilai terkalibrasi; perubahan status dicatat sebagai notifikasi
void checkLimits(uint32_t ts, float v, float i, PendingAlert *list, int &n) {
  float cal[2] = { calV(v), calI(i) };                     // v dan i = nilai MENTAH PZEM
  float lo[2] = { cfg.vMin, cfg.iMin }, hi[2] = { cfg.vMax, cfg.iMax };
  int *state[2] = { &alarmV, &alarmI };
  const char *key[2] = { "v", "i" }, *unit[2] = { "V", "A" }, *name[2] = { "Tegangan", "Arus" };
  for (int k = 0; k < 2; k++) {
    int now = evalLimit(*state[k], cal[k], lo[k], hi[k]);
    if (now == *state[k]) continue;
    char kind[16], msg[160];
    snprintf(kind, sizeof(kind), "%s_%s", key[k], ALARM_NAME[now]);
    if (now == 1)      snprintf(msg, sizeof(msg), "%s %.2f %s di atas batas %.2f %s", name[k], cal[k], unit[k], hi[k], unit[k]);
    else if (now == 2) snprintf(msg, sizeof(msg), "%s %.2f %s di bawah batas %.2f %s", name[k], cal[k], unit[k], lo[k], unit[k]);
    else               snprintf(msg, sizeof(msg), "%s kembali normal (%.2f %s)", name[k], cal[k], unit[k]);
    addAlert(list, n, ts, kind, true, cal[k], msg);
    *state[k] = now;
  }
}

// ---------------- rata-rata per menit ----------------
void addToAgg(uint32_t ts, float v, float i, float p, uint32_t e, bool buffered) {
  if (!aggActive) {
    agg = Agg();
    agg.min = ts - ts % 60; agg.e0 = e;
    agg.vmin = agg.vmax = v; agg.imin = agg.imax = i;
    aggActive = true;
  }
  agg.n++; if (buffered) agg.nb++;
  agg.sv += v; agg.si += i; agg.sp += p;
  agg.vmin = fminf(agg.vmin, v); agg.vmax = fmaxf(agg.vmax, v);
  agg.imin = fminf(agg.imin, i); agg.imax = fmaxf(agg.imax, i);
  agg.e1 = e;
}

// ---------------- Buffer offline ----------------
// Baris "R,ts,seq,v,i,p,e" = data; "A,menit,n,nb,v,vmin,vmax,i,imin,imax,p,e0,e1" = rata-rata per menit
void bufferAppend(const char *line) {
  if (!fsOk) return;
  File f = LittleFS.open(BUF_NEW, FILE_APPEND);
  if (!f) { Serial.println("# gagal membuka buffer"); return; }
  f.println(line);
  size_t size = f.size();
  f.close();
  bufHasData = true;
  if (size > BUFFER_FILE_MAX) {           // penuh: buang data paling lama, mulai file baru
    if (LittleFS.exists(BUF_OLD)) { LittleFS.remove(BUF_OLD); Serial.println("# buffer penuh, data paling lama dibuang"); }
    LittleFS.rename(BUF_NEW, BUF_OLD);
    flushFile = ""; flushPos = 0;
  }
}

void bufferReading(uint32_t ts, uint32_t seq, float v, float i, float p, uint32_t e) {
  char line[96];
  snprintf(line, sizeof(line), "R,%lu,%lu,%.2f,%.2f,%.1f,%lu", (unsigned long)ts, (unsigned long)seq, v, i, p, (unsigned long)e);
  bufferAppend(line);
}

void bufferAgg(const Agg &a) {
  char line[160];
  snprintf(line, sizeof(line), "A,%lu,%u,%u,%.3f,%.2f,%.2f,%.3f,%.2f,%.2f,%.2f,%lu,%lu", (unsigned long)a.min, (unsigned)a.n, (unsigned)a.nb,
           a.sv / a.n, a.vmin, a.vmax, a.si / a.n, a.imin, a.imax, a.sp / a.n, (unsigned long)a.e0, (unsigned long)a.e1);
  bufferAppend(line);
}

// Kirim maksimal FLUSH_LINES baris dalam satu kiriman; kalau gagal, dicoba lagi dari posisi yang sama.
void bufferFlush() {
  if (!fsOk || !bufHasData) return;
  if ((int32_t)(flushBlockedUntil - millis()) > 0) return;       // baru gagal: tunggu dulu
  if (flushFile == "") {
    if (LittleFS.exists(BUF_OLD)) flushFile = BUF_OLD;
    else if (LittleFS.exists(BUF_NEW)) flushFile = BUF_NEW;
    else { bufHasData = false; return; }
    flushPos = 0;
  }
  File f = LittleFS.open(flushFile, FILE_READ);
  if (!f) { flushFile = ""; return; }
  f.seek(flushPos);
  String rJson, aJson;
  int rCount = 0, aCount = 0;
  size_t endPos = flushPos;
  for (int lines = 0; f.available() && lines < FLUSH_LINES; lines++) {
    String line = f.readStringUntil('\n');
    endPos = f.position();
    unsigned long ts, seq, e, e0, e1; unsigned n, nb; float v, i, p, vmin, vmax, imin, imax;
    if (sscanf(line.c_str(), "R,%lu,%lu,%f,%f,%f,%lu", &ts, &seq, &v, &i, &p, &e) == 6) {
      if (rCount > 0) rJson += ',';
      appendReadingJson(rJson, ts, seq, v, i, p, e, true);
      rCount++;
    } else if (sscanf(line.c_str(), "A,%lu,%u,%u,%f,%f,%f,%f,%f,%f,%f,%lu,%lu", &ts, &n, &nb, &v, &vmin, &vmax, &i, &imin, &imax, &p, &e0, &e1) == 12 && n > 0) {
      Agg a;                              // simpan kembali sebagai jumlah supaya appendAggJson menghitung rata-rata yang sama
      a.min = ts; a.n = n; a.nb = nb; a.sv = v * n; a.si = i * n; a.sp = p * n;
      a.vmin = vmin; a.vmax = vmax; a.imin = imin; a.imax = imax; a.e0 = e0; a.e1 = e1;
      if (aCount > 0) aJson += ',';
      appendAggJson(aJson, a);
      aCount++;
    }
  }
  bool done = !f.available();
  f.close();
  if (rCount > 0 || aCount > 0) {
    String body = String("{\"fw\":\"") + FW_VERSION + "\",\"readings\":[" + rJson + "],\"agg1m\":[" + aJson + "]}";
    int code = apiIngest(body);
    if (code == E_WAIT) return;           // belum waktunya mencoba lagi; posisi buffer tidak berubah
    noteSend(code);                       // [OLED] hasil kirim ulang buffer ikut tercatat
    if (code == 400) {
      Serial.println("# server menolak isi buffer (HTTP 400), bagian ini dilewati supaya buffer tidak macet");
    } else if (code != 200) {
      flushBlockedUntil = millis() + 10000;   // jangan mengulang tiap 5 ms
      Serial.printf("# kirim ulang buffer gagal (kode %d), dicoba lagi 10 detik lagi\n", code);
      return;
    } else {
      diag.sentCount += rCount;           // [OLED]
      Serial.printf("# kirim ulang buffer OK (%d data, %d rata-rata menit)\n", rCount, aCount);
    }
  }
  flushPos = endPos;
  if (done) {
    LittleFS.remove(flushFile);
    Serial.printf("# buffer %s terkirim semua\n", flushFile.c_str());
    flushFile = ""; flushPos = 0;
    bufHasData = LittleFS.exists(BUF_OLD) || LittleFS.exists(BUF_NEW);
  }
}

// ---------------- satu pembacaan (baca lalu langsung kirim) ----------------
void takeReading() {
  float v, i, p; uint32_t e;
  uint8_t r = readPzem(v, i, p, e);
  diag.pzemCode = r;                                      // [OLED] simpan hasil Modbus apa adanya
  if (r != pzem.ku8MBSuccess) {
    failCount++;
    if (diag.pzemFailStreak < 65535) diag.pzemFailStreak++;
    Serial.printf("# gagal baca PZEM (0x%02X)%s | sukses=%lu gagal=%lu\n", r,
                  r == 0xE2 ? " timeout: cek wiring RS485 dan catu PZEM" : "",
                  (unsigned long)okCount, (unsigned long)failCount);
    oledRefresh(true);                                    // [OLED]
    return;
  }
  okCount++;
  diag.pzemFailStreak = 0;                                // [OLED]
  diag.pzemLastOkMs = millis();
  diag.v = v; diag.i = i; diag.p = p; diag.e = e;
  oledRefresh(true);                                      // [OLED] tampilkan hasil PZEM sebelum menunggu internet
  if (!rangeSet) setPzemRange();
  if (!timeValid()) syncTimeFromServer();                 // NTP belum berhasil: coba jam dari server
  if (!timeValid()) {                     // tanpa jam yang benar data tidak bisa diberi kunci waktu
    if (millis() - lastTimeWarn > 10000) { lastTimeWarn = millis(); Serial.println("# menunggu jam dari NTP / server (perlu internet), data belum dicatat"); }
    oledRefresh(true);                                    // [OLED]
    return;
  }
  uint32_t ts = (uint32_t)time(nullptr);
  uint32_t seq = nextSeq();

  const float vRaw = v, iRaw = i;       // nilai mentah PZEM (untuk ambang alarm, layar, dan Serial)
#if CAL_IN_FIRMWARE
  // Mode 1: seluruh data yang disimpan, dikirim, dan di-buffer sudah terkalibrasi. Energi (Wh) dihitung berjalan
  // (lihat calEnergy) sehingga tidak ada lompatan.
  v = calV(vRaw);
  i = calI(iRaw);
  p = v * i;
  e = calEnergy(e);
#endif

  // Menit berganti: rata-rata menit sebelumnya ikut dikirim bersama data ini
  Agg done; bool hasDone = false;
  if (aggActive && agg.min != ts - ts % 60) { done = agg; hasDone = true; aggActive = false; }

  // Notifikasi ikut di kiriman yang sama; kalau gagal terkirim, semuanya dihitung ulang saat tersambung lagi.
  bool online = WiFi.status() == WL_CONNECTED;
  int prevV = alarmV, prevI = alarmI;
  static PendingAlert alerts[ALERT_MAX];
  int nAlerts = 0;
  bool calAlertIncluded = false;
  if (online) {
    if (!bootAlertSent) {
      char msg[170];
#if CAL_IN_FIRMWARE
      snprintf(msg, sizeof(msg), "Alat %s dinyalakan (boot ke-%lu, reset: %s, kalibrasi di alat: V x%.4f %+.3f, I x%.4f %+.3f)", DEVICE_ID,
               (unsigned long)bootId, resetName(), CAL_V_GAIN, CAL_V_OFFSET, CAL_I_GAIN, CAL_I_OFFSET);
#else
      snprintf(msg, sizeof(msg), "Alat %s dinyalakan (boot ke-%lu, reset: %s, nilai mentah, kalibrasi di web)", DEVICE_ID, (unsigned long)bootId, resetName());
#endif
      addAlert(alerts, nAlerts, ts, "boot", false, 0, msg);
    }
    if (offlineSince != 0) {
      uint32_t dur = ts > offlineSince ? ts - offlineSince : 0;
      if (dur >= OFFLINE_ALERT_S) {
        char a[6], b[6], lama[24], msg[160];
        hhmm(offlineSince, a); hhmm(ts, b);
        if (dur < 90) snprintf(lama, sizeof(lama), "%lu detik", (unsigned long)dur);
        else          snprintf(lama, sizeof(lama), "%lu menit", (unsigned long)((dur + 30) / 60));
        snprintf(msg, sizeof(msg), "Koneksi alat sempat terputus %s (%s\xE2\x80\x93%s WIB), data dikirim ulang dari buffer", lama, a, b);
        addAlert(alerts, nAlerts, ts, "reconnect", false, 0, msg);
      }
    }
    checkLimits(ts, vRaw, iRaw, alerts, nAlerts);         // data dari buffer tidak memicu notifikasi
    if (calDouble && !calAlertSent) {
      addAlert(alerts, nAlerts, ts, "cal_double", false, 0,
               "Alat memakai kalibrasi sendiri tetapi gain/offset di web bukan 1/0: hasil terkalibrasi dua kali. Isi v_gain=1, v_offset=0, i_gain=1, i_offset=0 di halaman Pengaturan");
      calAlertIncluded = true;
    }
  }

  String body = String("{\"fw\":\"") + FW_VERSION + "\",\"readings\":[";
  appendReadingJson(body, ts, seq, v, i, p, e, false);
  body += "],\"agg1m\":[";
  if (hasDone) appendAggJson(body, done);           // rata-rata menit sebelumnya
  body += "],\"alerts\":[";
  for (int k = 0; k < nAlerts; k++) {
    if (k > 0) body += ',';
    appendAlertJson(body, alerts[k]);
  }
  char liveBuf[220];
  snprintf(liveBuf, sizeof(liveBuf),
    "],\"live\":{\"t\":%lu,\"seq\":%lu,\"v\":%.2f,\"i\":%.2f,\"p\":%.1f,\"e\":%lu,\"alarm\":{\"v\":\"%s\",\"i\":\"%s\"}}}",
    (unsigned long)ts, (unsigned long)seq, v, i, p, (unsigned long)e, ALARM_NAME[alarmV], ALARM_NAME[alarmI]);
  body += liveBuf;

  int sendCode = online ? apiIngest(body) : E_NOWIFI;
  if (sendCode != E_WAIT) noteSend(sendCode);             // [OLED] E_WAIT = belum mencoba, bukan hasil baru
  bool sent = (sendCode == 200);

  if (sent) {
    diag.sentCount++;                                     // [OLED]
    bootAlertSent = true;
    offlineSince = 0;
    if (calAlertIncluded) calAlertSent = true;
    for (int k = 0; k < nAlerts; k++) Serial.printf("# notifikasi: %s\n", alerts[k].msg);
  } else {
    alarmV = prevV; alarmI = prevI;       // belum terkirim: notifikasi dihitung ulang saat tersambung
    if (offlineSince == 0) offlineSince = ts;
    bufferReading(ts, seq, v, i, p, e);
    if (hasDone) bufferAgg(done);
  }
  addToAgg(ts, v, i, p, e, !sent);
  float vc = calV(vRaw), ic = calI(iRaw);
  Serial.printf("%lu,%lu,%.3f,%.3f,%.2f,%lu,%.2f,%.2f,%s\n", (unsigned long)ts, (unsigned long)seq, vc, ic, vc * ic,
                (unsigned long)e, vRaw, iRaw, sent ? "cloudflare" : "buffer");
  oledRefresh(true);                                      // [OLED] tampilkan hasil kirim
}

// ---------------- Setup & loop ----------------
void setupWatchdog() {
#if defined(ESP_ARDUINO_VERSION_MAJOR) && ESP_ARDUINO_VERSION_MAJOR >= 3
  esp_task_wdt_config_t wdt = { .timeout_ms = WDT_TIMEOUT_S * 1000, .idle_core_mask = 0, .trigger_panic = true };
  if (esp_task_wdt_reconfigure(&wdt) != ESP_OK) esp_task_wdt_init(&wdt);   // belum aktif: aktifkan
#else
  esp_task_wdt_init(WDT_TIMEOUT_S, true);
#endif
  esp_task_wdt_add(NULL);
}

// Pin strapping ESP32 (0, 2, 5, 12, 15) menentukan mode boot; rangkaian eksternal yang menahannya HIGH/LOW saat reset
// bisa membuat alat gagal boot. GPIO12 paling berisiko: HIGH saat reset memilih flash 1,8 V sehingga modul 3,3 V tidak bisa boot.
void warnStrappingPins() {
  const int pins[6] = { PIN_SDA, PIN_SCL, PIN_BTN_NEXT, PIN_BTN_PREV, PIN_RX, PIN_TX };
  const char *names[6] = { "SDA OLED", "SCL OLED", "tombol NEXT", "tombol PREV", "RX RS485", "TX RS485" };
  for (int k = 0; k < 6; k++) {
    int g = pins[k];
    if (g == 12)
      Serial.printf("# PERINGATAN: %s di GPIO12 (pin strapping). Pull-up I2C yang menahannya HIGH saat reset bisa membuat ESP32-WROOM-32 gagal boot; "
                    "kalau alat sering tidak menyala atau restart sendiri, pindahkan ke pin lain (mis. GPIO25, GPIO21, atau GPIO22)\n", names[k]);
    else if (g == 0 || g == 2 || g == 5 || g == 15)
      Serial.printf("# PERINGATAN: %s di GPIO%d (pin strapping); pastikan tidak menahannya saat reset\n", names[k], g);
  }
}

// Buffer dari firmware versi Firebase (format barisnya sama) dipindahkan supaya datanya ikut terkirim ke Cloudflare
void migrateOldBuffers() {
  const char *from[2] = { "/fb_old.csv", "/fb_new.csv" };
  const char *to[2]   = { BUF_OLD, BUF_NEW };
  for (int k = 0; k < 2; k++) {
    if (!LittleFS.exists(from[k])) continue;
    if (!LittleFS.exists(to[k]) && LittleFS.rename(from[k], to[k]))
      Serial.printf("# buffer lama %s dipindah ke %s (akan dikirim ke Cloudflare)\n", from[k], to[k]);
    else
      Serial.printf("# buffer lama %s dibiarkan (%s sudah ada)\n", from[k], to[k]);
  }
  // buffer dari firmware versi MQTT memakai format lain, tidak dipakai lagi
  if (LittleFS.exists("/buf.csv")) LittleFS.remove("/buf.csv");
  if (LittleFS.exists("/buf_old.csv")) LittleFS.remove("/buf_old.csv");
}

void setup() {
  Serial.begin(115200);
  delay(500);
  Serial.println();
  Serial.println("# Monitoring DC Rectifier - " DEVICE_ID " (firmware " FW_VERSION ") -> " API_BASE_URL);
  warnStrappingPins();
  setupButtons();                                         // [OLED] tombol halaman
  setupOled();                                            // [OLED] layar menyala paling awal supaya masalah boot terlihat
  if (!tokenSet()) Serial.println("# PERINGATAN: DEVICE_TOKEN di config.h belum diisi; data disimpan di buffer sampai token diisi");

  prefs.begin("ek", false);
  loadCal();                                              // kalibrasi terakhir dari flash
  bootId = prefs.getUInt("boot", 0) + 1;
  prefs.putUInt("boot", bootId);
  seqNo = prefs.getUInt("seq", 0) + SEQ_SAVE_EVERY;   // lompat ke depan supaya seq tidak pernah terulang
  saveSeq();
  Serial.printf("# boot ke-%lu, seq mulai %lu, penyebab reset: %s\n", (unsigned long)bootId, (unsigned long)seqNo, resetName());
#if CAL_IN_FIRMWARE
  Serial.printf("# kalibrasi DI ALAT: V x%.4f %+.3f | I x%.4f %+.3f | interval baca %d detik | pastikan v_gain=1 dan i_gain=1 di web\n",
                CAL_V_GAIN, CAL_V_OFFSET, CAL_I_GAIN, CAL_I_OFFSET, (int)(READ_INTERVAL_MS / 1000));
#else
  Serial.printf("# kalibrasi %s: V x%.4f %+.3f | I x%.4f %+.3f | interval baca %d detik\n", calKnown ? "dari flash" : "belum diketahui (nilai mentah)",
                cfg.vGain, cfg.vOff, cfg.iGain, cfg.iOff, (int)(READ_INTERVAL_MS / 1000));
#endif

  fsOk = LittleFS.begin(true);
  Serial.printf("# LittleFS: %s\n", fsOk ? "OK" : "GAGAL (buffer offline tidak aktif)");
  if (fsOk) {
    migrateOldBuffers();
    bufHasData = LittleFS.exists(BUF_OLD) || LittleFS.exists(BUF_NEW);
    Serial.printf("# LittleFS terpakai %u dari %u byte%s\n", (unsigned)LittleFS.usedBytes(), (unsigned)LittleFS.totalBytes(),
                  bufHasData ? ", ada data buffer dari sebelumnya" : "");
  }

  Serial2.begin(9600, SERIAL_8N2, PIN_RX, PIN_TX);    // PZEM-017: 9600 baud, 8 data, tanpa paritas, 2 stop
  pzem.begin(PZEM_ADDR, Serial2);
  delay(200);
  setPzemRange();

  // Sertifikat server tidak diverifikasi supaya firmware tidak perlu diperbarui saat sertifikat Cloudflare berganti.
  // Data tetap terenkripsi TLS. Untuk pemakaian produksi, pasang sertifikat root lewat setCACert().
  tlsApi.setInsecure();

  WiFi.mode(WIFI_STA);
  WiFi.setAutoReconnect(true);
  ensureWifi();
  configTime(0, 0, NTP_SERVER_1, NTP_SERVER_2);       // waktu disimpan UTC; web menampilkan WIB

  setupWatchdog();
  oledRefresh(true);                                      // [OLED]
  Serial.println("waktu_unix,seq,V_kal,I_kal,P_kal,E_Wh,V_mentah,I_mentah,terkirim");
}

void loop() {
  esp_task_wdt_reset();
  ensureWifi();

  if (millis() - lastRead >= READ_INTERVAL_MS || lastRead == 0) {
    lastRead = millis();
    takeReading();
  }

  // kirim ulang buffer hanya saat kiriman terakhir berhasil (berarti sedang tersambung)
  if (offlineSince == 0 && bufHasData && WiFi.status() == WL_CONNECTED) bufferFlush();
  handleButtons();                                        // [OLED] proses tombol
  oledRefresh(false);                                     // [OLED] gambar ulang layar tiap OLED_REFRESH_MS
  delay(5);
}
