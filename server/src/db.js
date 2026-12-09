// SQLite: satu file database, tanpa server database.
// Semua waktu disimpan dalam detik Unix (UTC). Tampilan dan export memakai WIB.
const path = require('path');
const fs = require('fs');
const Database = require('better-sqlite3');

const DEFAULT_SETTINGS = {
  v_gain: 1, v_offset: 0,          // V_kalibrasi = v_raw * v_gain + v_offset
  i_gain: 1, i_offset: 0,          // I_kalibrasi = i_raw * i_gain + i_offset
  v_min: null, v_max: null,        // ambang notifikasi (null = tidak dipakai)
  i_min: null, i_max: null,
};

function open(file) {
  const full = path.resolve(file);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  const db = new Database(full);
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = NORMAL');

  db.exec(`
    CREATE TABLE IF NOT EXISTS measurements (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      device      TEXT    NOT NULL,
      seq         INTEGER NOT NULL,
      ts          INTEGER NOT NULL,      -- waktu baca (UTC, detik)
      v_raw       REAL    NOT NULL,
      i_raw       REAL    NOT NULL,
      p_raw       REAL    NOT NULL,
      e_raw       INTEGER NOT NULL,
      buffered    INTEGER NOT NULL DEFAULT 0,
      received_at INTEGER NOT NULL,      -- waktu diterima server (UTC, detik)
      UNIQUE(device, seq)
    );
    CREATE INDEX IF NOT EXISTS idx_meas_device_ts ON measurements(device, ts);

    CREATE TABLE IF NOT EXISTS settings (
      device TEXT PRIMARY KEY,
      json   TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS alerts (
      id      INTEGER PRIMARY KEY AUTOINCREMENT,
      device  TEXT    NOT NULL,
      ts      INTEGER NOT NULL,
      kind    TEXT    NOT NULL,
      value   REAL,
      message TEXT    NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_alerts_ts ON alerts(ts);
  `);

  const st = {
    insert: db.prepare(`INSERT OR IGNORE INTO measurements
      (device, seq, ts, v_raw, i_raw, p_raw, e_raw, buffered, received_at)
      VALUES (@device, @seq, @ts, @v, @i, @p, @e, @buf, @received_at)`),
    latest: db.prepare(`SELECT * FROM measurements WHERE device = ? ORDER BY ts DESC, id DESC LIMIT 1`),
    range: db.prepare(`SELECT * FROM measurements WHERE device = ? AND ts BETWEEN ? AND ? ORDER BY ts, seq`),
    count: db.prepare(`SELECT COUNT(*) AS n FROM measurements WHERE device = ? AND ts BETWEEN ? AND ?`),
    bucket: db.prepare(`SELECT (ts / @b) * @b AS ts,
        AVG(v_raw) AS v_raw, AVG(i_raw) AS i_raw, AVG(p_raw) AS p_raw, MAX(e_raw) AS e_raw,
        COUNT(*) AS n, MAX(buffered) AS buffered
      FROM measurements WHERE device = @device AND ts BETWEEN @from AND @to
      GROUP BY ts / @b ORDER BY ts`),
    summary: db.prepare(`SELECT COUNT(*) AS n, MIN(ts) AS t0, MAX(ts) AS t1,
        AVG(v_raw) AS v_avg, MIN(v_raw) AS v_min, MAX(v_raw) AS v_max,
        AVG(i_raw) AS i_avg, MIN(i_raw) AS i_min, MAX(i_raw) AS i_max,
        AVG(p_raw) AS p_avg, MIN(e_raw) AS e_first, MAX(e_raw) AS e_last,
        SUM(buffered) AS n_buffered
      FROM measurements WHERE device = ? AND ts BETWEEN ? AND ?`),
    devices: db.prepare(`SELECT device, MAX(ts) AS last_ts, COUNT(*) AS n FROM measurements GROUP BY device`),
    getSettings: db.prepare(`SELECT json FROM settings WHERE device = ?`),
    putSettings: db.prepare(`INSERT INTO settings (device, json) VALUES (?, ?)
      ON CONFLICT(device) DO UPDATE SET json = excluded.json`),
    addAlert: db.prepare(`INSERT INTO alerts (device, ts, kind, value, message) VALUES (?, ?, ?, ?, ?)`),
    alerts: db.prepare(`SELECT * FROM alerts WHERE device = ? ORDER BY ts DESC, id DESC LIMIT ?`),
    clear: db.prepare(`DELETE FROM measurements WHERE device = ? AND ts BETWEEN ? AND ?`),
    clearAlerts: db.prepare(`DELETE FROM alerts WHERE device = ?`),
  };

  return {
    raw: db,
    insert: (row) => st.insert.run(row).changes === 1,
    latest: (device) => st.latest.get(device),
    count: (device, from, to) => st.count.get(device, from, to).n,
    range: (device, from, to) => st.range.all(device, from, to),
    iterate: (device, from, to) => st.range.iterate(device, from, to),
    // b sebagai BigInt supaya terikat INTEGER: angka JS biasa terikat REAL dan ts / b jadi pembagian desimal
    bucket: (device, from, to, b) => st.bucket.all({ device, from, to, b: BigInt(b) }),
    summary: (device, from, to) => st.summary.get(device, from, to),
    devices: () => st.devices.all(),
    getSettings(device) {
      const r = st.getSettings.get(device);
      return { ...DEFAULT_SETTINGS, ...(r ? JSON.parse(r.json) : {}) };
    },
    putSettings(device, s) {
      const merged = { ...this.getSettings(device), ...s };
      st.putSettings.run(device, JSON.stringify(merged));
      return merged;
    },
    addAlert: (device, ts, kind, value, message) => st.addAlert.run(device, ts, kind, value, message),
    alerts: (device, limit = 50) => st.alerts.all(device, limit),
    clear: (device, from, to) => st.clear.run(device, from, to).changes,
    clearAlerts: (device) => st.clearAlerts.run(device).changes,
  };
}

module.exports = { open, DEFAULT_SETTINGS };
