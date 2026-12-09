// Kalibrasi, hambatan sel, dan format waktu WIB.
// ESP32 hanya mengirim nilai mentah; semua koreksi dihitung di sini supaya
// kalibrasi bisa diubah dari web tanpa upload ulang firmware.

const WIB_OFFSET_S = 7 * 3600;

const round = (x, d) => (x == null || !Number.isFinite(x) ? null : Math.round(x * 10 ** d) / 10 ** d);

function calibrate(row, s) {
  const v = round(row.v_raw * s.v_gain + s.v_offset, 3);
  const i = round(row.i_raw * s.i_gain + s.i_offset, 3);
  // Daya: pakai daya PZEM (lebih teliti dari V×I yang sudah dibulatkan), dikoreksi faktor kalibrasi
  const p = row.v_raw > 0 && row.i_raw > 0
    ? round(row.p_raw * (v / row.v_raw) * (i / row.i_raw), 2)
    : round(Math.max(0, v * i), 2);
  const r = i > 0.01 ? round(v / i, 2) : null;   // R = V / I, tidak dihitung kalau arus ~0
  return {
    device: row.device,
    seq: row.seq,
    ts: row.ts,
    v, i, p,
    e: row.e_raw,
    r,
    v_raw: row.v_raw,
    i_raw: row.i_raw,
    p_raw: row.p_raw,
    e_raw: row.e_raw,
    buffered: !!row.buffered,
    n: row.n,                                       // jumlah data per titik (kalau dirata-rata)
  };
}

// "2026-10-26 15:04:05" dalam WIB
function wib(ts) {
  return new Date((ts + WIB_OFFSET_S) * 1000).toISOString().replace('T', ' ').slice(0, 19);
}

// "2026-10-26T15:04" (WIB) -> detik Unix UTC
function parseWibLocal(str) {
  if (!str) return null;
  if (/^\d+$/.test(str)) return Number(str);
  const m = String(str).match(/^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?)?$/);
  if (!m) return null;
  const [, Y, M, D, h = '0', mi = '0', se = '0'] = m;
  return Math.floor(Date.UTC(+Y, +M - 1, +D, +h, +mi, +se) / 1000) - WIB_OFFSET_S;
}

module.exports = { calibrate, wib, parseWibLocal, round, WIB_OFFSET_S };
