// Server monitoring DC rectifier: broker MQTT (opsional), penyimpanan SQLite, API, dan web realtime.
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
const path = require('path');
const http = require('http');
const net = require('net');
const os = require('os');
const crypto = require('crypto');
const express = require('express');
const { Server } = require('socket.io');

const store = require('./db');
const { calibrate, parseWibLocal } = require('./calc');
const { summarize, sendCsv, sendXlsx } = require('./export');
const mqttIngest = require('./mqtt');

const cfg = {
  httpPort: Number(process.env.HTTP_PORT || 3000),
  mqttEmbedded: String(process.env.MQTT_EMBEDDED ?? 'true') === 'true',
  mqttPort: Number(process.env.MQTT_PORT || 1883),
  mqttUrl: process.env.MQTT_URL || 'mqtt://127.0.0.1:1883',
  mqttUser: process.env.MQTT_USER || '',
  mqttPass: process.env.MQTT_PASS || '',
  adminPassword: process.env.ADMIN_PASSWORD || 'admin123',
  dbFile: path.resolve(__dirname, '..', process.env.DB_FILE || './data/monitoring.db'),
  offlineAfterS: Number(process.env.OFFLINE_AFTER_S || 20),
};
const DEFAULT_DEVICE = 'rectifier01';
const DEVICE_RE = /^[A-Za-z0-9_-]{1,32}$/;

const db = store.open(cfg.dbFile);

// ---------- Broker MQTT bawaan (pengganti Mosquitto) ----------
let broker = null, brokerServer = null;
if (cfg.mqttEmbedded) {
  broker = require('aedes')();
  if (cfg.mqttUser) {
    broker.authenticate = (client, username, password, cb) => {
      const ok = username === cfg.mqttUser && password && password.toString() === cfg.mqttPass;
      if (!ok) console.log('[broker] login ditolak dari', client && client.id);
      cb(null, ok);
    };
  }
  broker.on('client', (c) => console.log('[broker] klien masuk:', c.id));
  broker.on('clientDisconnect', (c) => console.log('[broker] klien keluar:', c.id));
  brokerServer = net.createServer(broker.handle);
  brokerServer.on('error', (e) => {
    console.error(`[broker] gagal membuka port ${cfg.mqttPort}: ${e.message}`);
    console.error('         Port mungkin dipakai Mosquitto. Matikan Mosquitto, atau set MQTT_EMBEDDED=false di .env');
    process.exit(1);
  });
  brokerServer.listen(cfg.mqttPort, () => console.log(`[broker] broker MQTT bawaan aktif di port ${cfg.mqttPort}`));
}

// ---------- Web ----------
const app = express();
const server = http.createServer(app);
const io = new Server(server);
app.use(express.json({ limit: '50kb' }));

const ingest = mqttIngest.start({
  url: cfg.mqttEmbedded ? `mqtt://127.0.0.1:${cfg.mqttPort}` : cfg.mqttUrl,
  user: cfg.mqttUser, pass: cfg.mqttPass, db, io, offlineAfterS: cfg.offlineAfterS,
});

// Login admin sederhana: token acak di cookie, berlaku 12 jam
const sessions = new Map();
const SESSION_MS = 12 * 3600 * 1000;
const cookieToken = (req) => {
  const m = (req.headers.cookie || '').match(/(?:^|;\s*)ek_auth=([a-f0-9]{48})/);
  return m ? m[1] : null;
};
const isAdmin = (req) => {
  const t = cookieToken(req); const exp = t && sessions.get(t);
  if (!exp) return false;
  if (exp < Date.now()) { sessions.delete(t); return false; }
  return true;
};
const requireAdmin = (req, res, next) => (isAdmin(req) ? next() : res.status(401).json({ error: 'Perlu login admin' }));

app.post('/api/login', (req, res) => {
  const pw = String((req.body && req.body.password) || '');
  const a = Buffer.from(pw), b = Buffer.from(cfg.adminPassword);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return res.status(401).json({ error: 'Password salah' });
  const token = crypto.randomBytes(24).toString('hex');
  sessions.set(token, Date.now() + SESSION_MS);
  res.setHeader('Set-Cookie', `ek_auth=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${SESSION_MS / 1000}`);
  res.json({ ok: true });
});
app.post('/api/logout', (req, res) => {
  const t = cookieToken(req); if (t) sessions.delete(t);
  res.setHeader('Set-Cookie', 'ek_auth=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0');
  res.json({ ok: true });
});
app.get('/api/session', (req, res) => res.json({ admin: isAdmin(req) }));

// Helper parameter
const deviceOf = (req) => {
  const d = String(req.query.device || req.body?.device || '');
  if (DEVICE_RE.test(d)) return d;
  const known = ingest.devices();
  return known.length ? known.sort((x, y) => (y.lastTs || 0) - (x.lastTs || 0))[0].device : DEFAULT_DEVICE;
};
function rangeOf(req) {
  const now = Math.floor(Date.now() / 1000);
  if (req.query.minutes) {
    const m = Math.min(Math.max(Number(req.query.minutes) || 10, 1), 60 * 24 * 31);
    return { from: now - m * 60, to: now + 60 };
  }
  const from = parseWibLocal(req.query.from) ?? now - 3600;
  const to = parseWibLocal(req.query.to) ?? now + 60;
  return from <= to ? { from, to } : { from: to, to: from };
}

app.get('/api/devices', (req, res) => res.json(ingest.devices()));

app.get('/api/latest', (req, res) => {
  const device = deviceOf(req);
  const row = db.latest(device);
  res.json({
    device,
    status: ingest.status(device),
    data: row ? calibrate(row, db.getSettings(device)) : null,
    serverTime: Math.floor(Date.now() / 1000),
  });
});

app.get('/api/history', (req, res) => {
  const device = deviceOf(req);
  const { from, to } = rangeOf(req);
  const s = db.getSettings(device);
  const total = db.count(device, from, to);
  const MAX_POINTS = 2500;
  let points, bucket = 0;
  if (total > MAX_POINTS) {
    bucket = Math.max(2, Math.ceil((to - from) / MAX_POINTS));
    points = db.bucket(device, from, to, bucket).map((r) => calibrate({ ...r, device, seq: null }, s));
  } else {
    points = db.range(device, from, to).map((r) => calibrate(r, s));
  }
  res.json({ device, from, to, total, bucket, points });
});

app.get('/api/summary', (req, res) => {
  const device = deviceOf(req); const { from, to } = rangeOf(req);
  res.json(summarize(db, device, from, to));
});

app.get('/api/export.csv', (req, res) => {
  const device = deviceOf(req); const { from, to } = rangeOf(req);
  sendCsv(res, db, device, from, to);
});
app.get('/api/export.xlsx', async (req, res, next) => {
  try { const device = deviceOf(req); const { from, to } = rangeOf(req); await sendXlsx(res, db, device, from, to); }
  catch (e) { next(e); }
});

app.get('/api/settings', (req, res) => {
  const device = deviceOf(req);
  res.json({ device, settings: db.getSettings(device), admin: isAdmin(req) });
});
app.post('/api/settings', requireAdmin, (req, res) => {
  const device = deviceOf(req);
  const body = req.body?.settings || {};
  const out = {};
  for (const k of ['v_gain', 'v_offset', 'i_gain', 'i_offset']) {
    if (k in body) {
      const x = Number(body[k]);
      if (!Number.isFinite(x)) return res.status(400).json({ error: `${k} harus angka` });
      if (k.endsWith('gain') && (x <= 0 || x > 10)) return res.status(400).json({ error: `${k} harus di antara 0 dan 10` });
      out[k] = x;
    }
  }
  for (const k of ['v_min', 'v_max', 'i_min', 'i_max']) {
    if (k in body) {
      if (body[k] === null || body[k] === '') { out[k] = null; continue; }
      const x = Number(body[k]);
      if (!Number.isFinite(x)) return res.status(400).json({ error: `${k} harus angka atau kosong` });
      out[k] = x;
    }
  }
  const saved = db.putSettings(device, out);
  ingest.resetAlarm(device);
  io.emit('settings', { device, settings: saved });
  res.json({ device, settings: saved });
});

app.get('/api/alerts', (req, res) => {
  const device = deviceOf(req);
  res.json(db.alerts(device, Math.min(Number(req.query.limit) || 50, 500)));
});

app.post('/api/clear', requireAdmin, (req, res) => {
  const device = deviceOf(req);
  const n = db.clear(device, 0, 4_102_444_800);
  db.clearAlerts(device);
  res.json({ device, deleted: n });
});

app.use('/vendor', express.static(path.join(require.resolve('chart.js'), '..', '..', 'dist')));
// Font disajikan dari server sendiri supaya tetap tampil di jaringan lab tanpa internet
app.use('/vendor/font', express.static(path.join(__dirname, '..', 'node_modules', '@fontsource-variable', 'plus-jakarta-sans')));
app.use(express.static(path.join(__dirname, '..', 'public')));
app.use((err, req, res, next) => { console.error(err); if (!res.headersSent) res.status(500).json({ error: err.message }); });

server.listen(cfg.httpPort, () => {
  console.log('');
  console.log('========================================================');
  console.log(' Monitoring DC Rectifier berjalan');
  console.log(`   Di laptop ini : http://localhost:${cfg.httpPort}`);
  for (const ip of lanIps()) console.log(`   Dari HP/laptop lain : http://${ip}:${cfg.httpPort}   (MQTT_HOST di config.h = "${ip}")`);
  console.log(`   Database      : ${cfg.dbFile}`);
  console.log('========================================================');
  console.log('');
});

function lanIps() {
  const out = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list || []) if (a.family === 'IPv4' && !a.internal) out.push(a.address);
  }
  return out;
}

function shutdown() {
  console.log('\nMenutup server...');
  ingest.stop();
  io.close();
  server.close();
  if (brokerServer) brokerServer.close();
  if (broker) broker.close();
  db.raw.close();
  setTimeout(() => process.exit(0), 300);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
