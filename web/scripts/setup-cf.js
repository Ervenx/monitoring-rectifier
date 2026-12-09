#!/usr/bin/env node
/**
 * Generator seed SQL awal untuk Cloudflare D1 (user Admin + 3 user DC Supply + 3 Device Token).
 * Jalankan: node scripts/setup-cf.js
 * Output  : migrations/0002_seed_users.sql + ringkasan kredensial di terminal.
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const derived = crypto.pbkdf2Sync(password, salt, 100000, 32, 'sha256');
  return `pbkdf2$100000$${salt.toString('hex')}$${derived.toString('hex')}`;
}

function sha256Hex(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

function makeToken(deviceId) {
  return `cf_${deviceId}_${crypto.randomBytes(18).toString('hex')}`;
}

function makePass(prefix) {
  return `${prefix}-${crypto.randomBytes(4).toString('hex')}`;
}

const accounts = [
  { id: 'admin', username: 'admin', display_name: 'Administrator', role: 'admin', device_id: null, password: makePass('Admin') },
  { id: 'moeez', username: 'moeez', display_name: 'Moeez', role: 'user', device_id: 'rectifier01', password: makePass('Moeez') },
  { id: 'rachmad', username: 'rachmad', display_name: 'Rachmad', role: 'user', device_id: 'rectifier02', password: makePass('Rachmad') },
  { id: 'zain', username: 'zain', display_name: 'Zain Adita', role: 'user', device_id: 'rectifier03', password: makePass('Zain') },
];

const devices = [
  { id: 'rectifier01', owner: 'Moeez (30V / 6A)', token: makeToken('rectifier01') },
  { id: 'rectifier02', owner: 'Rachmad (30V / 30A)', token: makeToken('rectifier02') },
  { id: 'rectifier03', owner: 'Zain Adita (60V / 30A)', token: makeToken('rectifier03') },
];

const now = Math.floor(Date.now() / 1000);
const escSql = (s) => `'${String(s).replace(/'/g, "''")}'`;

const lines = [
  '-- Dihasilkan oleh scripts/setup-cf.js (JANGAN di-commit ke repo publik bersama token/password asli!)',
  '',
];

for (const u of accounts) {
  const hash = hashPassword(u.password);
  const devVal = u.device_id ? escSql(u.device_id) : 'NULL';
  lines.push(
    `INSERT OR REPLACE INTO users (id, username, display_name, role, device_id, password_hash, active, created_at) ` +
    `VALUES (${escSql(u.id)}, ${escSql(u.username)}, ${escSql(u.display_name)}, ${escSql(u.role)}, ${devVal}, ${escSql(hash)}, 1, ${now});`
  );
}

lines.push('');
for (const d of devices) {
  lines.push(`UPDATE devices SET token_hash = ${escSql(sha256Hex(d.token))} WHERE id = ${escSql(d.id)};`);
}

const outPath = path.join(__dirname, '..', 'migrations', '0002_seed_users.sql');
fs.writeFileSync(outPath, lines.join('\n') + '\n', 'utf8');

console.log('=== File migrasi kredensial dibuat: web/migrations/0002_seed_users.sql ===\n');
console.log('1. Akun Login Web (segera ganti password dari halaman Pengaturan jika perlu):');
for (const u of accounts) {
  console.log(`   - ${u.username.padEnd(8)} | role: ${u.role.padEnd(5)} | alat: ${(u.device_id || 'SEMUA').padEnd(11)} | password: ${u.password}`);
}
console.log('\n2. Device Token untuk config.h (ESP32) dan tools/simulator.env:');
for (const d of devices) {
  console.log(`   - ${d.id} (${d.owner}): ${d.token}`);
}
console.log('\nLangkah selanjutnya:');
console.log('  1) Terapkan migrasi ke D1 lokal  : npm run db:migrate:local');
console.log('  2) Terapkan migrasi ke D1 remote : npm run db:migrate:remote');
console.log('  3) Deploy ke Cloudflare          : npm run deploy');
