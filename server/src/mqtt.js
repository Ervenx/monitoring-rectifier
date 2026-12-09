// Menerima data dari ESP32 lewat MQTT, memvalidasi, menyimpan, dan meneruskan ke browser.
//
// Kontrak data (lihat PRD):
//   ek/<device>/telemetry  {"seq":1,"ts":1792573200,"v":12.04,"i":1.37,"p":16.5,"e":42,"buf":false}
//   ek/<device>/status     "online" | "offline" (retain, Last Will)
// Server juga mengirim jam ke ESP32 (ek/time, retain) supaya data tetap bertanggal benar
// walau jaringan lab tidak punya akses internet untuk NTP.
const mqtt = require('mqtt');
const { calibrate } = require('./calc');

const DEVICE_RE = /^[A-Za-z0-9_-]{1,32}$/;

function start({ url, user, pass, db, io, offlineAfterS, log = console.log }) {
  const devices = new Map();   // device -> { online, lastSeen, lastTs, alarm: {v, i} }
  const state = (d) => {
    if (!devices.has(d)) devices.set(d, { device: d, online: false, lastSeen: 0, lastTs: null, alarm: { v: 'ok', i: 'ok' } });
    return devices.get(d);
  };
  // Muat alat yang sudah pernah tercatat supaya dashboard langsung tahu ID-nya
  for (const r of db.devices()) state(r.device).lastTs = r.last_ts;

  const client = mqtt.connect(url, {
    username: user || undefined,
    password: pass || undefined,
    clientId: 'ek-server-' + Math.random().toString(16).slice(2, 8),
    reconnectPeriod: 2000,
  });

  const publishTime = () => client.connected &&
    client.publish('ek/time', String(Math.floor(Date.now() / 1000)), { retain: true, qos: 0 });

  client.on('connect', () => {
    log('[mqtt] tersambung ke broker', url);
    client.subscribe(['ek/+/telemetry', 'ek/+/status'], { qos: 1 });
    publishTime();
  });
  client.on('error', (e) => log('[mqtt] error:', e.message));
  client.on('offline', () => log('[mqtt] terputus dari broker, mencoba lagi...'));
  const timeTimer = setInterval(publishTime, 60_000);

  function setOnline(st, online, reason) {
    if (st.online === online) return;
    st.online = online;
    const now = Math.floor(Date.now() / 1000);
    io.emit('status', statusOf(st));
    if (!online) raise(st.device, now, 'offline', null, `Alat ${st.device} offline (${reason})`);
    else log(`[mqtt] ${st.device} online`);
  }

  function raise(device, ts, kind, value, message) {
    db.addAlert(device, ts, kind, value, message);
    io.emit('alert', { device, ts, kind, value, message });
    log('[alert]', message);
  }

  function checkLimits(st, rec, s) {
    const fmt = (x) => (x == null ? '-' : x.toFixed(2));
    for (const [key, unit, name] of [['v', 'V', 'Tegangan'], ['i', 'A', 'Arus']]) {
      const lo = s[key + '_min'], hi = s[key + '_max'], x = rec[key];
      // Histeresis 2%: status baru kembali normal setelah nilai cukup jauh dari batas (supaya tidak berkedip)
      const prevSt = st.alarm[key];
      let now = 'ok';
      if (hi != null && (x > hi || (prevSt === 'high' && x > hi - Math.abs(hi) * 0.02))) now = 'high';
      else if (lo != null && (x < lo || (prevSt === 'low' && x < lo + Math.abs(lo) * 0.02))) now = 'low';
      if (now !== st.alarm[key]) {
        if (now === 'high') raise(st.device, rec.ts, key + '_high', x, `${name} ${fmt(x)} ${unit} di atas batas ${fmt(hi)} ${unit}`);
        if (now === 'low') raise(st.device, rec.ts, key + '_low', x, `${name} ${fmt(x)} ${unit} di bawah batas ${fmt(lo)} ${unit}`);
        if (now === 'ok') raise(st.device, rec.ts, key + '_ok', x, `${name} kembali normal (${fmt(x)} ${unit})`);
        st.alarm[key] = now;
      }
    }
  }

  client.on('message', (topic, payload) => {
    const [, device, kind] = topic.split('/');
    if (!DEVICE_RE.test(device || '')) return;
    const st = state(device);
    const text = payload.toString().trim();

    if (kind === 'status') {
      if (text === 'online') { st.lastSeen = Date.now(); setOnline(st, true, 'status'); }
      if (text === 'offline') setOnline(st, false, 'koneksi ESP32 terputus');
      return;
    }
    if (kind !== 'telemetry') return;

    let m;
    try { m = JSON.parse(text); } catch { return log('[mqtt] JSON rusak dari', device, text.slice(0, 80)); }
    const num = (x) => typeof x === 'number' && Number.isFinite(x);
    if (!Number.isInteger(m.seq) || m.seq < 0 || !num(m.v) || !num(m.i) || !num(m.p) || !num(m.e)) {
      return log('[mqtt] data tidak lengkap dari', device, text.slice(0, 80));
    }
    const nowS = Math.floor(Date.now() / 1000);
    // ts = 0 artinya jam ESP32 belum tersinkron; pakai waktu terima server
    const tsOk = Number.isInteger(m.ts) && m.ts > 1_600_000_000 && m.ts < nowS + 86_400;
    const row = {
      device, seq: m.seq, ts: tsOk ? m.ts : nowS,
      v: m.v, i: m.i, p: m.p, e: Math.round(m.e),
      buf: m.buf ? 1 : 0, received_at: nowS,
    };
    const fresh = db.insert(row);            // false = duplikat (seq sudah ada), diabaikan
    if (!fresh) return;

    st.lastSeen = Date.now();
    st.lastTs = Math.max(st.lastTs || 0, row.ts);
    setOnline(st, true, 'telemetry');

    const s = db.getSettings(device);
    const rec = calibrate({ ...row, v_raw: row.v, i_raw: row.i, p_raw: row.p, e_raw: row.e, buffered: row.buf }, s);
    io.emit('telemetry', rec);
    if (!row.buf) checkLimits(st, rec, s);   // data lama dari buffer tidak memicu notifikasi
  });

  // Tandai offline kalau lama tidak ada data (misal ESP32 dicabut tanpa sempat kirim Last Will)
  const staleTimer = setInterval(() => {
    for (const st of devices.values()) {
      if (st.online && Date.now() - st.lastSeen > offlineAfterS * 1000) setOnline(st, false, `tidak ada data ${offlineAfterS} detik`);
    }
  }, 2000);

  function statusOf(st) {
    return { device: st.device, online: st.online, lastTs: st.lastTs, lastSeen: st.lastSeen ? Math.floor(st.lastSeen / 1000) : null };
  }

  return {
    client,
    devices: () => [...devices.values()].map(statusOf),
    status: (d) => statusOf(state(d)),
    resetAlarm: (d) => { state(d).alarm = { v: 'ok', i: 'ok' }; },
    stop: () => { clearInterval(staleTimer); clearInterval(timeTimer); client.end(true); },
  };
}

module.exports = { start };
