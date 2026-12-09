#!/usr/bin/env node
// Simulator ESP32 untuk Cloudflare Workers + D1:
// Membaca tiap 2 detik dan mengirim batch tiap 10 detik ke POST /api/device/ingest.
//
// Pakai:
//   node tools/simulator.js                              # pakai tools/simulator.env
//   node tools/simulator.js --device rectifier01 --token <TOKEN>
//   node tools/simulator.js --device rectifier02 --token <TOKEN> --drop 30
//
// Profil default per alat:
//   rectifier01 (Moeez)      -> 30 V, maks 6 A
//   rectifier02 (Rachmad)    -> 30 V, maks 30 A
//   rectifier03 (Zain Adita) -> 60 V, maks 30 A
const fs = require('fs');
const path = require('path');

const arg = (name, def) => {
  const i = process.argv.indexOf('--' + name);
  return i > 0 ? process.argv[i + 1] : def;
};

const env = {};
const envFile = path.join(__dirname, 'simulator.env');
if (fs.existsSync(envFile)) {
  for (const line of fs.readFileSync(envFile, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z_]+)\s*=\s*(.*?)\s*$/);
    if (m) env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
}

const PROFILES = {
  rectifier01: { owner: 'Moeez', v: 24, iTarget: 4.5 },
  rectifier02: { owner: 'Rachmad', v: 24, iTarget: 22 },
  rectifier03: { owner: 'Zain Adita', v: 52, iTarget: 24 },
};

const DEVICE = arg('device', env.DEVICE_ID || 'rectifier01');
const BASE_URL = (arg('url', env.API_BASE_URL || 'http://127.0.0.1:8787')).replace(/\/+$/, '');
const TOKEN = arg('token', env.DEVICE_TOKEN || '');
const INTERVAL = Number(arg('interval', 2));
const BATCH_EVERY = Number(arg('batch', 10));
const DROP = Number(arg('drop', 0));
const prof = PROFILES[DEVICE] || { owner: DEVICE, v: 30, iTarget: 5 };
const V_SET = Number(arg('volt', prof.v));
const I_TARGET = Number(arg('amp', prof.iTarget));

if (!TOKEN || TOKEN.startsWith('ISI_')) {
  console.error('DEVICE_TOKEN belum diisi. Jalankan `npm run setup` di folder web lalu isi tools/simulator.env atau pass --token <TOKEN>.');
  process.exit(1);
}

const OFFLINE_ALERT_S = 20;
const WIB = 7 * 3600;
const pad = (n) => String(n).padStart(2, '0');
const hhmm = (ts) => { const d = new Date((ts + WIB) * 1000); return `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`; };
const round = (x, d) => Math.round(x * 10 ** d) / 10 ** d;

let settings = { v_gain: 1, v_offset: 0, i_gain: 1, i_offset: 0 };
const alarm = { v: 'ok', i: 'ok' };

function checkLimits(r) {
  const alerts = [];
  const cal = { v: r.v * settings.v_gain + settings.v_offset, i: r.i * settings.i_gain + settings.i_offset };
  for (const [k, unit, name] of [['v', 'V', 'Tegangan'], ['i', 'A', 'Arus']]) {
    const lo = settings[k + '_min'], hi = settings[k + '_max'], x = cal[k], prev = alarm[k];
    let now = 'ok';
    if (hi != null && (x > hi || (prev === 'high' && x > hi - Math.abs(hi) * 0.02))) now = 'high';
    else if (lo != null && (x < lo || (prev === 'low' && x < lo + Math.abs(lo) * 0.02))) now = 'low';
    if (now === prev) continue;
    const msg = now === 'high' ? `${name} ${x.toFixed(2)} ${unit} di atas batas ${hi.toFixed(2)} ${unit}`
      : now === 'low' ? `${name} ${x.toFixed(2)} ${unit} di bawah batas ${lo.toFixed(2)} ${unit}`
        : `${name} kembali normal (${x.toFixed(2)} ${unit})`;
    alerts.push({ t: r.ts, kind: `${k}_${now}`, value: round(x, 3), message: msg });
    alarm[k] = now;
  }
  return alerts;
}

let agg = null;
function addToAgg(r, buffered) {
  const m = Math.floor(r.ts / 60) * 60;
  let finished = null;
  if (agg && agg.min !== m) { finished = agg; agg = null; }
  if (!agg) agg = { min: m, n: 0, nb: 0, sv: 0, si: 0, sp: 0, vmin: r.v, vmax: r.v, imin: r.i, imax: r.i, e0: r.e, e1: r.e };
  agg.n++; if (buffered) agg.nb++;
  agg.sv += r.v; agg.si += r.i; agg.sp += r.p;
  agg.vmin = Math.min(agg.vmin, r.v); agg.vmax = Math.max(agg.vmax, r.v);
  agg.imin = Math.min(agg.imin, r.i); agg.imax = Math.max(agg.imax, r.i);
  agg.e1 = r.e;
  return finished;
}
const toAggArr = (a) => [a.min, a.n, a.nb, round(a.sv / a.n, 3), a.vmin, a.vmax, round(a.si / a.n, 3), a.imin, a.imax, round(a.sp / a.n, 2), a.e0, a.e1];

let seq = Math.floor(Date.now() / 1000) % 100000, energyWh = 0;
const t0 = Date.now();
function reading() {
  const t = (Date.now() - t0) / 1000, cycle = t % 600;
  const rBase = V_SET / Math.max(0.5, I_TARGET);
  const rCell = rBase * (0.85 + 0.3 * (1 - Math.exp(-cycle / 120))) + (Math.random() - 0.5) * 0.08;
  const v = Math.max(0, V_SET + (Math.random() - 0.5) * 0.12), i = v / rCell, p = v * i;
  energyWh += (p * INTERVAL) / 3600;
  return { ts: Math.floor(Date.now() / 1000), seq: seq++, v: round(v, 2), i: round(i, 2), p: round(p, 1), e: Math.floor(energyWh) };
}
const offlineNow = () => DROP > 0 && ((Date.now() - t0) / 1000) % 120 > 120 - DROP;

const ramReadings = [];
const ramAggs = [];
const offlineReadings = [];
const offlineAggs = [];
let offlineSince = null, booted = false, busy = false, lastSend = Date.now();

async function ingest(payload) {
  const res = await fetch(`${BASE_URL}/api/device/ingest`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify(payload),
  });
  const j = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${j.error || 'gagal'}`);
  if (j.settings) settings = { ...settings, ...j.settings };
  return j;
}

function sampleTick() {
  const r = reading();
  const off = offlineNow();
  const done = addToAgg(r, off);
  ramReadings.push([r.ts, r.seq, r.v, r.i, r.p, r.e, 0]);
  if (done) ramAggs.push(toAggArr(done));
  console.log(`${new Date().toLocaleTimeString('id-ID')}  [${DEVICE}]  ${r.v.toFixed(2)} V  ${r.i.toFixed(2)} A  ${r.p.toFixed(1)} W  ${r.e} Wh  ${off ? 'buffer' : `batch(${ramReadings.length})`}`);
}

async function flushTick() {
  if (busy || ramReadings.length === 0) return;
  busy = true;
  const batchR = ramReadings.splice(0, ramReadings.length);
  const batchA = ramAggs.splice(0, ramAggs.length);
  const last = batchR[batchR.length - 1];
  const off = offlineNow();
  const prevAlarm = { ...alarm };

  try {
    if (off) throw new Error('WiFi "putus" (simulasi)');
    const alerts = [];
    if (!booted) alerts.push({ t: last[0], kind: 'boot', message: `Simulator ${DEVICE} (${prof.owner}) dinyalakan` });
    if (offlineSince != null) {
      const dur = last[0] - offlineSince;
      if (dur >= OFFLINE_ALERT_S) {
        const lama = dur < 90 ? `${dur} detik` : `${Math.round(dur / 60)} menit`;
        alerts.push({ t: last[0], kind: 'reconnect', message: `Koneksi alat sempat terputus ${lama} (${hhmm(offlineSince)}–${hhmm(last[0])} WIB), data dikirim ulang dari buffer` });
      }
    }
    for (const s of batchR) {
      alerts.push(...checkLimits({ ts: s[0], v: s[2], i: s[3] }));
    }

    await ingest({
      fw: 'simulator-cf',
      readings: batchR,
      agg1m: batchA,
      alerts,
      live: { t: last[0], seq: last[1], v: last[2], i: last[3], p: last[4], e: last[5], alarm: { ...alarm } },
    });
    booted = true;
    offlineSince = null;
    console.log(`[sim] batch terkirim (${batchR.length} sampel) -> ${BASE_URL}`);

    while (offlineReadings.length || offlineAggs.length) {
      const chunkR = offlineReadings.splice(0, 25);
      const chunkA = offlineAggs.splice(0, 5);
      await ingest({ fw: 'simulator-cf', readings: chunkR, agg1m: chunkA });
      console.log(`[sim] kirim ulang buffer (${chunkR.length} sampel) OK`);
    }
  } catch (e) {
    alarm.v = prevAlarm.v; alarm.i = prevAlarm.i;
    if (offlineSince == null) { offlineSince = batchR[0][0]; console.log(`[sim] ${e.message}, masuk buffer`); }
    offlineReadings.push(...batchR.map((x) => [x[0], x[1], x[2], x[3], x[4], x[5], 1]));
    offlineAggs.push(...batchA);
  } finally {
    busy = false;
  }
}

console.log(`[sim] ${DEVICE} (${prof.owner}) -> ${BASE_URL}, baca tiap ${INTERVAL}s, batch tiap ${BATCH_EVERY}s${DROP ? `, drop ${DROP}s/2m` : ''}`);
setInterval(() => {
  sampleTick();
  if (Date.now() - lastSend >= BATCH_EVERY * 1000) {
    lastSend = Date.now();
    flushTick();
  }
}, INTERVAL * 1000);
sampleTick();
