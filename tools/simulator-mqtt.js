#!/usr/bin/env node
// Simulator ESP32: mengirim data seperti firmware asli, supaya web bisa diuji tanpa hardware.
//
// Pakai (dari folder server):
//   npm run sim
//   npm run sim -- --device rectifier02 --interval 1
//   npm run sim -- --drop 30        # pura-pura WiFi putus 30 detik tiap 2 menit (uji buffer)
//
// Opsi:
//   --url mqtt://127.0.0.1:1883   alamat broker
//   --user / --pass               login MQTT (default dari server/.env)
//   --device rectifier01          ID alat
//   --interval 2                  detik antar data
//   --volt 60                     tegangan setelan
//   --drop 0                      lama putus (detik) tiap 120 detik, 0 = tidak pernah putus
const path = require('path');
const serverDir = path.join(__dirname, '..', 'server');
require(path.join(serverDir, 'node_modules', 'dotenv')).config({ path: path.join(serverDir, '.env') });
const mqtt = require(path.join(serverDir, 'node_modules', 'mqtt'));

const arg = (name, def) => { const i = process.argv.indexOf('--' + name); return i > 0 ? process.argv[i + 1] : def; };
const url = arg('url', `mqtt://127.0.0.1:${process.env.MQTT_PORT || 1883}`);
const device = arg('device', 'rectifier01');
const interval = Number(arg('interval', 2));
const vSet = Number(arg('volt', 60));
const drop = Number(arg('drop', 0));
const user = arg('user', process.env.MQTT_USER || '');
const pass = arg('pass', process.env.MQTT_PASS || '');

const base = `ek/${device}`;
let seq = Math.floor(Date.now() / 1000) % 100000;   // seperti ESP32 yang sudah lama jalan
let energyWh = 0, t0 = Date.now(), buffer = [];

const client = mqtt.connect(url, {
  clientId: `sim-${device}-${Math.random().toString(16).slice(2, 6)}`,
  username: user || undefined, password: pass || undefined,
  will: { topic: `${base}/status`, payload: 'offline', qos: 1, retain: true },
  keepalive: 15, reconnectPeriod: 2000,
});

client.on('connect', () => {
  console.log(`[sim] tersambung ke ${url} sebagai ${device}`);
  client.publish(`${base}/status`, 'online', { qos: 1, retain: true });
});
client.on('error', (e) => console.log('[sim] error:', e.message));

// Model sederhana sel elektrokoagulasi: hambatan naik karena gelembung gas/lapisan,
// lalu turun lagi secara berkala (seperti plat dibersihkan atau polaritas dibalik).
function reading() {
  const t = (Date.now() - t0) / 1000;
  const cycle = t % 600;
  const rCell = 60 + 30 * (1 - Math.exp(-cycle / 120)) + (Math.random() - 0.5) * 1.5;
  const v = Math.max(0, vSet + (Math.random() - 0.5) * 0.06);
  const i = v / rCell;
  const p = v * i;
  energyWh += (p * interval) / 3600;
  return {
    seq: seq++, ts: Math.floor(Date.now() / 1000),
    v: Math.round(v * 100) / 100, i: Math.round(i * 100) / 100, p: Math.round(p * 10) / 10, e: Math.floor(energyWh),
  };
}

function offlineNow() {
  if (!drop) return false;
  const t = ((Date.now() - t0) / 1000) % 120;
  return t > 120 - drop;
}

let wasOffline = false;
setInterval(() => {
  const r = reading();
  const off = offlineNow() || !client.connected;
  if (off) {
    if (!wasOffline) console.log('[sim] WiFi "putus", data disimpan di buffer');
    wasOffline = true;
    buffer.push(r);
    return;
  }
  if (wasOffline) { console.log(`[sim] tersambung lagi, kirim ulang ${buffer.length} data dari buffer`); wasOffline = false; }
  while (buffer.length) client.publish(`${base}/telemetry`, JSON.stringify({ ...buffer.shift(), buf: true }), { qos: 1 });
  client.publish(`${base}/telemetry`, JSON.stringify({ ...r, buf: false }), { qos: 1 });
  console.log(`${new Date().toLocaleTimeString('id-ID')}  ${r.v.toFixed(2)} V  ${r.i.toFixed(2)} A  ${r.p.toFixed(1)} W  ${r.e} Wh`);
}, interval * 1000);

process.on('SIGINT', () => {
  client.publish(`${base}/status`, 'offline', { qos: 1, retain: true }, () => client.end(false, () => process.exit(0)));
});
