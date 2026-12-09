-- Skema D1 (SQLite) untuk Monitoring DC Rectifier (Migrasi total dari Firebase)
-- Dirancang hemat write agar 3 perangkat (baca tiap 2 detik, batch tiap 10 detik) aman 24/7 di Cloudflare Free Tier.

CREATE TABLE IF NOT EXISTS app_config (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('admin', 'user')),
  device_id TEXT,
  password_hash TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS devices (
  id TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  owner_name TEXT NOT NULL,
  v_rated REAL NOT NULL,
  i_rated REAL NOT NULL,
  p_rated REAL NOT NULL,
  shunt_a INTEGER NOT NULL DEFAULT 50,
  token_hash TEXT NOT NULL,
  v_gain REAL NOT NULL DEFAULT 1,
  v_offset REAL NOT NULL DEFAULT 0,
  i_gain REAL NOT NULL DEFAULT 1,
  i_offset REAL NOT NULL DEFAULT 0,
  v_min REAL,
  v_max REAL,
  i_min REAL,
  i_max REAL,
  last_ts INTEGER,
  last_seq INTEGER,
  last_v REAL,
  last_i REAL,
  last_p REAL,
  last_e INTEGER,
  alarm_v TEXT NOT NULL DEFAULT 'ok',
  alarm_i TEXT NOT NULL DEFAULT 'ok',
  fw TEXT,
  last_seen_ms INTEGER
) WITHOUT ROWID;

-- Satu baris per batch kiriman (berisi ~5 pembacaan 2-detikan dalam JSON array ringkas),
-- sehingga 3 alat x 24 jam hanya ~25.920 row write/hari (aman di batas gratis D1 100.000 write/hari).
CREATE TABLE IF NOT EXISTS reading_batches (
  device_id TEXT NOT NULL,
  ts_start INTEGER NOT NULL,
  ts_end INTEGER NOT NULL,
  samples_json TEXT NOT NULL,
  PRIMARY KEY (device_id, ts_start)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS agg1m (
  device_id TEXT NOT NULL,
  min_ts INTEGER NOT NULL,
  n INTEGER NOT NULL,
  nb INTEGER NOT NULL DEFAULT 0,
  v REAL NOT NULL,
  vmin REAL NOT NULL,
  vmax REAL NOT NULL,
  i REAL NOT NULL,
  imin REAL NOT NULL,
  imax REAL NOT NULL,
  p REAL NOT NULL,
  e0 INTEGER NOT NULL,
  e1 INTEGER NOT NULL,
  PRIMARY KEY (device_id, min_ts)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS alerts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  device_id TEXT NOT NULL,
  t INTEGER NOT NULL,
  kind TEXT NOT NULL,
  value REAL,
  message TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_alerts_dev_t ON alerts (device_id, t DESC, id DESC);

-- Data awal 3 unit DC Supply sesuai spesifikasi (shunt 50 A / 75 mV)
-- token_hash awal adalah placeholder; jalankan `npm run setup` atau rotasi token dari panel Admin.
INSERT OR IGNORE INTO devices (id, label, owner_name, v_rated, i_rated, p_rated, shunt_a, token_hash, v_max, i_max)
VALUES
  ('rectifier01', 'DC Supply 1', 'Moeez',      30,  6,  180, 50, 'UNSET_TOKEN_01', 31.0,  6.3),
  ('rectifier02', 'DC Supply 2', 'Rachmad',    30, 30,  900, 50, 'UNSET_TOKEN_02', 31.0, 31.0),
  ('rectifier03', 'DC Supply 3', 'Zain Adita', 60, 30, 1800, 50, 'UNSET_TOKEN_03', 61.0, 31.0);
