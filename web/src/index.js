/**
 * Monitoring DC Rectifier · Cloudflare Worker + D1 + Static Assets
 * Migrasi total dari Firebase: Auth (PBKDF2 + HMAC cookie), Device Bearer Token, dan D1 SQLite.
 */

const SESSION_COOKIE = 'rectifier_session';
const SESSION_TTL_S = 7 * 86400; // 7 hari
const OFFLINE_AFTER_S = 25;      // toleransi batch 10 detik + jeda jaringan
const AGG_ABOVE_S = 6 * 3600;
const MAX_BATCH_CHUNK = 30;      // maks 30 sampel per baris D1 agar rentang query selalu ketat
const encoder = new TextEncoder();

// ---------------- utilitas kripto (Web Crypto API) ----------------
const toHex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
const fromHex = (hex) => {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
};

async function sha256Hex(text) {
  return toHex(await crypto.subtle.digest('SHA-256', encoder.encode(text)));
}

function timingSafeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function hashPassword(password, saltHex = null) {
  const salt = saltHex ? fromHex(saltHex) : crypto.getRandomValues(new Uint8Array(16));
  const key = await crypto.subtle.importKey('raw', encoder.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt, iterations: 100000, hash: 'SHA-256' },
    key,
    256,
  );
  return `pbkdf2$100000$${toHex(salt)}$${toHex(bits)}`;
}

async function verifyPassword(password, stored) {
  const parts = String(stored || '').split('$');
  if (parts.length !== 4 || parts[0] !== 'pbkdf2') return false;
  const [, iterStr, saltHex] = parts;
  if (Number(iterStr) !== 100000) return false;
  const check = await hashPassword(password, saltHex);
  return timingSafeEqual(check, stored);
}

let cachedSecret = null;
async function getSessionSecret(env) {
  if (env.SESSION_SECRET) return env.SESSION_SECRET;
  if (cachedSecret) return cachedSecret;
  const row = await env.DB.prepare("SELECT value FROM app_config WHERE key = 'session_secret'").first();
  if (row?.value) {
    cachedSecret = row.value;
    return cachedSecret;
  }
  const generated = toHex(crypto.getRandomValues(new Uint8Array(32)));
  await env.DB.prepare("INSERT OR IGNORE INTO app_config (key, value) VALUES ('session_secret', ?)").bind(generated).run();
  const after = await env.DB.prepare("SELECT value FROM app_config WHERE key = 'session_secret'").first();
  cachedSecret = after?.value || generated;
  return cachedSecret;
}

async function hmacSign(secret, data) {
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return toHex(await crypto.subtle.sign('HMAC', key, encoder.encode(data)));
}

function encodeB64Url(str) {
  return btoa(unescape(encodeURIComponent(str))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function decodeB64Url(str) {
  const pad = '='.repeat((4 - (str.length % 4)) % 4);
  return decodeURIComponent(escape(atob(str.replace(/-/g, '+').replace(/_/g, '/') + pad)));
}

async function createSessionToken(env, user) {
  const payload = encodeB64Url(JSON.stringify({
    uid: user.id,
    exp: Math.floor(Date.now() / 1000) + SESSION_TTL_S,
  }));
  const sig = await hmacSign(await getSessionSecret(env), payload);
  return `${payload}.${sig}`;
}

async function readSessionUser(request, env) {
  const cookie = request.headers.get('Cookie') || '';
  const match = cookie.match(new RegExp(`(?:^|;\\s*)${SESSION_COOKIE}=([^;]+)`));
  if (!match) return null;
  const parts = decodeURIComponent(match[1]).split('.');
  if (parts.length !== 2) return null;
  const [payload, sig] = parts;
  const expected = await hmacSign(await getSessionSecret(env), payload);
  if (!timingSafeEqual(sig, expected)) return null;
  let data;
  try { data = JSON.parse(decodeB64Url(payload)); } catch { return null; }
  if (!data?.uid || !data?.exp || data.exp < Math.floor(Date.now() / 1000)) return null;
  const user = await env.DB.prepare(
    'SELECT id, username, display_name, role, device_id, active FROM users WHERE id = ?'
  ).bind(data.uid).first();
  if (!user || !user.active) return null;
  return user;
}

// ---------------- helper HTTP & format ----------------
const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers },
  });

const err = (message, status = 400) => json({ error: message }, status);

function sessionCookieHeader(request, token, maxAge = SESSION_TTL_S) {
  const isHttps = new URL(request.url).protocol === 'https:';
  return `${SESSION_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${isHttps ? '; Secure' : ''}`;
}

async function readJson(request) {
  try { return await request.json(); } catch { return null; }
}

function deviceDto(row) {
  const nowMs = Date.now();
  const seenMs = row.last_seen_ms || (row.last_ts ? row.last_ts * 1000 : null);
  const online = seenMs != null && (nowMs - seenMs) < OFFLINE_AFTER_S * 1000;
  return {
    id: row.id,
    label: row.label,
    owner_name: row.owner_name,
    v_rated: row.v_rated,
    i_rated: row.i_rated,
    p_rated: row.p_rated,
    shunt_a: row.shunt_a,
    online,
    lastTs: row.last_ts,
    lastSeenMs: row.last_seen_ms,
    live: row.last_ts != null ? {
      t: row.last_ts,
      seq: row.last_seq,
      v: row.last_v,
      i: row.last_i,
      p: row.last_p,
      e: row.last_e,
      alarm: { v: row.alarm_v || 'ok', i: row.alarm_i || 'ok' },
      fw: row.fw || '',
      lastSeen: row.last_seen_ms,
    } : null,
    settings: {
      v_gain: row.v_gain ?? 1,
      v_offset: row.v_offset ?? 0,
      i_gain: row.i_gain ?? 1,
      i_offset: row.i_offset ?? 0,
      v_min: row.v_min ?? null,
      v_max: row.v_max ?? null,
      i_min: row.i_min ?? null,
      i_max: row.i_max ?? null,
    },
  };
}

function canAccessDevice(user, deviceId) {
  if (!user || !deviceId) return false;
  if (user.role === 'admin') return true;
  return user.device_id === deviceId;
}

async function getAuthorizedDevices(env, user) {
  const sql = user.role === 'admin'
    ? 'SELECT * FROM devices ORDER BY id ASC'
    : 'SELECT * FROM devices WHERE id = ? ORDER BY id ASC';
  const stmt = user.role === 'admin' ? env.DB.prepare(sql) : env.DB.prepare(sql).bind(user.device_id || '');
  const { results } = await stmt.all();
  return (results || []).map(deviceDto);
}

function resolveDeviceId(user, requested) {
  if (user.role !== 'admin') return user.device_id;
  return requested || 'rectifier01';
}

function unpackBatches(rows, fromTs, toTs) {
  const map = new Map();
  for (const row of rows) {
    let arr;
    try { arr = JSON.parse(row.samples_json); } catch { continue; }
    if (!Array.isArray(arr)) continue;
    for (const item of arr) {
      if (!Array.isArray(item) || item.length < 6) continue;
      const ts = Number(item[0]);
      if (!Number.isFinite(ts) || ts < fromTs || ts > toTs) continue;
      map.set(ts, {
        ts,
        seq: Number(item[1]),
        v: Number(item[2]),
        i: Number(item[3]),
        p: Number(item[4]),
        e: Number(item[5]),
        buf: Boolean(item[6]),
      });
    }
  }
  return [...map.values()].sort((a, b) => a.ts - b.ts);
}

// ---------------- handler autentikasi ----------------
async function handleAuthMe(request, env) {
  const user = await readSessionUser(request, env);
  if (!user) {
    const countRow = await env.DB.prepare('SELECT COUNT(*) AS c FROM users').first();
    return json({ user: null, needsBootstrap: (countRow?.c || 0) === 0, serverTimeMs: Date.now() });
  }
  const devices = await getAuthorizedDevices(env, user);
  return json({ user, devices, needsBootstrap: false, serverTimeMs: Date.now() });
}

async function handleLogin(request, env) {
  const body = await readJson(request);
  const username = String(body?.username || '').trim().toLowerCase();
  const password = String(body?.password || '');
  if (!username || !password) return err('Username dan password wajib diisi.', 400);

  const user = await env.DB.prepare(
    'SELECT id, username, display_name, role, device_id, password_hash, active FROM users WHERE username = ?'
  ).bind(username).first();

  if (!user || !(await verifyPassword(password, user.password_hash))) {
    return err('Username atau password salah.', 401);
  }
  if (!user.active) return err('Akun ini sedang dinonaktifkan oleh admin.', 403);

  const token = await createSessionToken(env, user);
  const safeUser = { id: user.id, username: user.username, display_name: user.display_name, role: user.role, device_id: user.device_id };
  const devices = await getAuthorizedDevices(env, safeUser);
  return json(
    { user: safeUser, devices, serverTimeMs: Date.now() },
    200,
    { 'Set-Cookie': sessionCookieHeader(request, token) },
  );
}

async function handleBootstrap(request, env) {
  const countRow = await env.DB.prepare('SELECT COUNT(*) AS c FROM users').first();
  if ((countRow?.c || 0) > 0) return err('Setup awal sudah pernah dilakukan.', 409);

  const body = await readJson(request);
  const username = String(body?.username || 'admin').trim().toLowerCase();
  const password = String(body?.password || '');
  if (!/^[a-z0-9._-]{3,32}$/.test(username)) return err('Username harus 3–32 karakter (huruf kecil, angka, titik, _ atau -).');
  if (password.length < 6) return err('Password minimal 6 karakter.');

  const hash = await hashPassword(password);
  const now = Math.floor(Date.now() / 1000);
  await env.DB.prepare(
    "INSERT INTO users (id, username, display_name, role, device_id, password_hash, active, created_at) VALUES ('admin', ?, 'Administrator', 'admin', NULL, ?, 1, ?)"
  ).bind(username, hash, now).run();

  const user = { id: 'admin', username, display_name: 'Administrator', role: 'admin', device_id: null };
  const token = await createSessionToken(env, user);
  const devices = await getAuthorizedDevices(env, user);
  return json(
    { user, devices, serverTimeMs: Date.now() },
    201,
    { 'Set-Cookie': sessionCookieHeader(request, token) },
  );
}

// ---------------- handler ingest perangkat (ESP32 / Simulator) ----------------
async function handleDeviceIngest(request, env) {
  const auth = request.headers.get('Authorization') || '';
  const m = auth.match(/^Bearer\s+(.+)$/i);
  if (!m) return err('Header Authorization Bearer token wajib ada.', 401);

  const tokenHash = await sha256Hex(m[1].trim());
  const device = await env.DB.prepare('SELECT * FROM devices WHERE token_hash = ?').bind(tokenHash).first();
  if (!device) return err('Token alat tidak valid.', 401);

  const body = await readJson(request);
  if (!body || typeof body !== 'object') return err('Payload JSON tidak valid.', 400);

  const stmts = [];
  const readings = Array.isArray(body.readings) ? body.readings : [];

  // Normalisasi dan pecah ke chunk <= MAX_BATCH_CHUNK agar rentang query selalu efisien
  const normalized = [];
  for (const r of readings) {
    if (!Array.isArray(r) || r.length < 6) continue;
    const ts = Math.floor(Number(r[0]));
    const seq = Math.floor(Number(r[1]));
    const v = Number(r[2]);
    const i = Number(r[3]);
    const p = Number(r[4]);
    const e = Math.floor(Number(r[5]));
    const buf = r[6] ? 1 : 0;
    if (![ts, seq, v, i, p, e].every(Number.isFinite)) continue;
    normalized.push([ts, seq, Math.round(v * 100) / 100, Math.round(i * 100) / 100, Math.round(p * 10) / 10, e, buf]);
  }
  normalized.sort((a, b) => a[0] - b[0]);

  for (let idx = 0; idx < normalized.length; idx += MAX_BATCH_CHUNK) {
    const chunk = normalized.slice(idx, idx + MAX_BATCH_CHUNK);
    const tsStart = chunk[0][0];
    const tsEnd = chunk[chunk.length - 1][0];
    stmts.push(
      env.DB.prepare(
        // REPLACE (bukan IGNORE): kalau ESP32 timeout padahal server sudah menyimpan 1 data, data itu ikut di-buffer
        // dan dikirim ulang sebagai awal potongan 30 data. Dengan IGNORE seluruh potongan itu akan terbuang.
        'INSERT OR REPLACE INTO reading_batches (device_id, ts_start, ts_end, samples_json) VALUES (?, ?, ?, ?)'
      ).bind(device.id, tsStart, tsEnd, JSON.stringify(chunk))
    );
  }

  const aggs = Array.isArray(body.agg1m) ? body.agg1m : [];
  for (const a of aggs) {
    if (!Array.isArray(a) || a.length < 12) continue;
    const vals = a.slice(0, 12).map(Number);
    if (!vals.every(Number.isFinite) || vals[1] <= 0) continue;
    stmts.push(
      env.DB.prepare(
        `INSERT OR REPLACE INTO agg1m
         (device_id, min_ts, n, nb, v, vmin, vmax, i, imin, imax, p, e0, e1)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).bind(device.id, ...vals)
    );
  }

  const alerts = Array.isArray(body.alerts) ? body.alerts : [];
  for (const al of alerts) {
    if (!al || typeof al.message !== 'string' || typeof al.kind !== 'string') continue;
    const t = Math.floor(Number(al.t));
    if (!Number.isFinite(t)) continue;
    const val = al.value != null && Number.isFinite(Number(al.value)) ? Number(al.value) : null;
    stmts.push(
      env.DB.prepare(
        'INSERT INTO alerts (device_id, t, kind, value, message) VALUES (?, ?, ?, ?, ?)'
      ).bind(device.id, t, al.kind.slice(0, 24), val, al.message.slice(0, 200))
    );
  }

  const nowMs = Date.now();
  const live = body.live && typeof body.live === 'object' ? body.live : null;
  const fw = typeof body.fw === 'string' ? body.fw.slice(0, 40) : (device.fw || '');
  if (live && [live.t, live.v, live.i, live.p, live.e].every((x) => Number.isFinite(Number(x)))) {
    stmts.push(
      env.DB.prepare(
        `UPDATE devices SET
          last_ts = ?, last_seq = ?, last_v = ?, last_i = ?, last_p = ?, last_e = ?,
          alarm_v = ?, alarm_i = ?, fw = ?, last_seen_ms = ?
         WHERE id = ?`
      ).bind(
        Math.floor(Number(live.t)),
        Math.floor(Number(live.seq || 0)),
        Number(live.v),
        Number(live.i),
        Number(live.p),
        Math.floor(Number(live.e)),
        String(live.alarm?.v || 'ok').slice(0, 12),
        String(live.alarm?.i || 'ok').slice(0, 12),
        fw,
        nowMs,
        device.id,
      )
    );
  } else {
    stmts.push(env.DB.prepare('UPDATE devices SET last_seen_ms = ?, fw = ? WHERE id = ?').bind(nowMs, fw, device.id));
  }

  if (stmts.length) await env.DB.batch(stmts);

  return json({
    ok: true,
    device: device.id,
    serverTime: Math.floor(nowMs / 1000),
    settings: {
      v_gain: device.v_gain ?? 1,
      v_offset: device.v_offset ?? 0,
      i_gain: device.i_gain ?? 1,
      i_offset: device.i_offset ?? 0,
      v_min: device.v_min ?? null,
      v_max: device.v_max ?? null,
      i_min: device.i_min ?? null,
      i_max: device.i_max ?? null,
    },
  });
}

// ---------------- handler dashboard, riwayat, & pengaturan ----------------
async function handleLive(request, env, user, url) {
  const deviceId = resolveDeviceId(user, url.searchParams.get('device'));
  if (!canAccessDevice(user, deviceId)) return err('Anda tidak memiliki akses ke alat ini.', 403);

  const row = await env.DB.prepare('SELECT * FROM devices WHERE id = ?').bind(deviceId).first();
  if (!row) return err('Alat tidak ditemukan.', 404);

  const nowSec = Math.floor(Date.now() / 1000);
  const reqSince = Number(url.searchParams.get('since'));
  const windowFrom = nowSec - 620;
  const fromTs = Number.isFinite(reqSince) && reqSince > windowFrom ? Math.floor(reqSince) - 2 : windowFrom;

  const [batchesRes, alertsRes] = await Promise.all([
    env.DB.prepare(
      'SELECT samples_json FROM reading_batches WHERE device_id = ? AND ts_start >= ? AND ts_start <= ? ORDER BY ts_start ASC'
    ).bind(deviceId, fromTs - 300, nowSec + 10).all(),
    env.DB.prepare(
      'SELECT id, t, kind, value, message FROM alerts WHERE device_id = ? ORDER BY t DESC, id DESC LIMIT 30'
    ).bind(deviceId).all(),
  ]);

  const recentReadings = unpackBatches(batchesRes.results || [], fromTs, nowSec + 10);
  const dto = deviceDto(row);
  return json({
    device: dto,
    settings: dto.settings,
    live: dto.live,
    recentReadings,
    alerts: alertsRes.results || [],
    serverTimeMs: Date.now(),
  });
}

async function handleHistory(request, env, user, url) {
  const deviceId = resolveDeviceId(user, url.searchParams.get('device'));
  if (!canAccessDevice(user, deviceId)) return err('Anda tidak memiliki akses ke alat ini.', 403);

  const row = await env.DB.prepare('SELECT * FROM devices WHERE id = ?').bind(deviceId).first();
  if (!row) return err('Alat tidak ditemukan.', 404);

  const fromTs = Math.floor(Number(url.searchParams.get('from')));
  const toTs = Math.floor(Number(url.searchParams.get('to')));
  if (!Number.isFinite(fromTs) || !Number.isFinite(toTs)) return err('Rentang waktu tidak valid.');
  const lo = Math.min(fromTs, toTs);
  const hi = Math.max(fromTs, toTs);
  const modeParam = url.searchParams.get('mode') || 'auto';
  const useAgg = modeParam === 'agg1m' || (modeParam === 'auto' && hi - lo > AGG_ABOVE_S);

  let points = [];
  if (useAgg) {
    const { results } = await env.DB.prepare(
      `SELECT min_ts AS ts, n, nb, v, vmin, vmax, i, imin, imax, p, e0, e1 AS e
       FROM agg1m WHERE device_id = ? AND min_ts >= ? AND min_ts <= ? ORDER BY min_ts ASC`
    ).bind(deviceId, lo - 60, hi).all();
    points = results || [];
  } else {
    const { results } = await env.DB.prepare(
      'SELECT samples_json FROM reading_batches WHERE device_id = ? AND ts_start >= ? AND ts_start <= ? ORDER BY ts_start ASC'
    ).bind(deviceId, lo - 300, hi).all();
    points = unpackBatches(results || [], lo, hi);
  }

  return json({
    device: deviceDto(row),
    settings: deviceDto(row).settings,
    mode: useAgg ? 'agg1m' : 'raw',
    points,
  });
}

async function handleSaveSettings(request, env, user, url) {
  const deviceId = resolveDeviceId(user, url.searchParams.get('device'));
  if (!canAccessDevice(user, deviceId)) return err('Anda tidak memiliki akses ke alat ini.', 403);

  const body = await readJson(request);
  if (!body || typeof body !== 'object') return err('Payload tidak valid.');

  const numOrNull = (v) => (v === null || v === undefined || v === '' ? null : Number(v));
  const vGain = Number(body.v_gain ?? 1);
  const vOff = Number(body.v_offset ?? 0);
  const iGain = Number(body.i_gain ?? 1);
  const iOff = Number(body.i_offset ?? 0);
  const vMin = numOrNull(body.v_min);
  const vMax = numOrNull(body.v_max);
  const iMin = numOrNull(body.i_min);
  const iMax = numOrNull(body.i_max);

  if (!Number.isFinite(vGain) || vGain <= 0 || vGain > 10) return err('v_gain harus di antara 0 dan 10.');
  if (!Number.isFinite(iGain) || iGain <= 0 || iGain > 10) return err('i_gain harus di antara 0 dan 10.');
  if (!Number.isFinite(vOff) || !Number.isFinite(iOff)) return err('Offset harus berupa angka.');
  for (const [name, val] of [['v_min', vMin], ['v_max', vMax], ['i_min', iMin], ['i_max', iMax]]) {
    if (val !== null && !Number.isFinite(val)) return err(`${name} harus berupa angka.`);
  }

  await env.DB.prepare(
    `UPDATE devices SET
      v_gain = ?, v_offset = ?, i_gain = ?, i_offset = ?,
      v_min = ?, v_max = ?, i_min = ?, i_max = ?
     WHERE id = ?`
  ).bind(vGain, vOff, iGain, iOff, vMin, vMax, iMin, iMax, deviceId).run();

  return json({ ok: true });
}

async function handleDeleteData(request, env, user, url) {
  const deviceId = resolveDeviceId(user, url.searchParams.get('device'));
  if (!canAccessDevice(user, deviceId)) return err('Anda tidak memiliki akses ke alat ini.', 403);

  await env.DB.batch([
    env.DB.prepare('DELETE FROM reading_batches WHERE device_id = ?').bind(deviceId),
    env.DB.prepare('DELETE FROM agg1m WHERE device_id = ?').bind(deviceId),
    env.DB.prepare('DELETE FROM alerts WHERE device_id = ?').bind(deviceId),
    env.DB.prepare(
      `UPDATE devices SET
        last_ts = NULL, last_seq = NULL, last_v = NULL, last_i = NULL, last_p = NULL, last_e = NULL,
        alarm_v = 'ok', alarm_i = 'ok', last_seen_ms = NULL
       WHERE id = ?`
    ).bind(deviceId),
  ]);

  return json({ ok: true });
}

// ---------------- handler khusus Admin (User & Token Alat) ----------------
async function handleAdminUsersList(env) {
  const { results } = await env.DB.prepare(
    'SELECT id, username, display_name, role, device_id, active, created_at FROM users ORDER BY role ASC, username ASC'
  ).all();
  return json({ users: results || [] });
}

async function handleAdminCreateUser(request, env) {
  const body = await readJson(request);
  const username = String(body?.username || '').trim().toLowerCase();
  const displayName = String(body?.display_name || '').trim();
  const password = String(body?.password || '');
  const role = body?.role === 'admin' ? 'admin' : 'user';
  const deviceId = role === 'admin' ? null : String(body?.device_id || '').trim();

  if (!/^[a-z0-9._-]{3,32}$/.test(username)) return err('Username harus 3–32 karakter (huruf kecil, angka, titik, _ atau -).');
  if (!displayName) return err('Nama tampilan wajib diisi.');
  if (password.length < 6) return err('Password minimal 6 karakter.');
  if (role === 'user') {
    const dev = await env.DB.prepare('SELECT id FROM devices WHERE id = ?').bind(deviceId).first();
    if (!dev) return err('Alat DC Supply yang dipilih tidak valid.');
  }

  const existing = await env.DB.prepare('SELECT id FROM users WHERE username = ?').bind(username).first();
  if (existing) return err('Username sudah digunakan.', 409);

  const id = 'u_' + toHex(crypto.getRandomValues(new Uint8Array(6)));
  const hash = await hashPassword(password);
  const now = Math.floor(Date.now() / 1000);
  await env.DB.prepare(
    'INSERT INTO users (id, username, display_name, role, device_id, password_hash, active, created_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?)'
  ).bind(id, username, displayName, role, deviceId, hash, now).run();

  return json({ ok: true, id }, 201);
}

async function handleAdminPatchUser(request, env, adminUser, targetId) {
  const target = await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(targetId).first();
  if (!target) return err('User tidak ditemukan.', 404);

  const body = await readJson(request);
  const displayName = body?.display_name != null ? String(body.display_name).trim() : target.display_name;
  const role = body?.role ? (body.role === 'admin' ? 'admin' : 'user') : target.role;
  const deviceId = role === 'admin' ? null : (body?.device_id !== undefined ? String(body.device_id || '') : target.device_id);
  const active = body?.active !== undefined ? (body.active ? 1 : 0) : target.active;

  if (targetId === adminUser.id && (!active || role !== 'admin')) {
    return err('Tidak bisa menonaktifkan atau menurunkan peran akun admin yang sedang dipakai.');
  }
  if (!displayName) return err('Nama tampilan tidak boleh kosong.');
  if (role === 'user') {
    const dev = await env.DB.prepare('SELECT id FROM devices WHERE id = ?').bind(deviceId || '').first();
    if (!dev) return err('Alat DC Supply tidak valid.');
  }

  let passwordHash = target.password_hash;
  if (body?.password) {
    if (String(body.password).length < 6) return err('Password baru minimal 6 karakter.');
    passwordHash = await hashPassword(String(body.password));
  }

  await env.DB.prepare(
    'UPDATE users SET display_name = ?, role = ?, device_id = ?, active = ?, password_hash = ? WHERE id = ?'
  ).bind(displayName, role, deviceId, active, passwordHash, targetId).run();

  return json({ ok: true });
}

async function handleAdminDeleteUser(env, adminUser, targetId) {
  if (targetId === adminUser.id) return err('Tidak bisa menghapus akun yang sedang dipakai.');
  await env.DB.prepare('DELETE FROM users WHERE id = ?').bind(targetId).run();
  return json({ ok: true });
}

async function handleAdminRotateToken(env, deviceId) {
  const dev = await env.DB.prepare('SELECT id FROM devices WHERE id = ?').bind(deviceId).first();
  if (!dev) return err('Alat tidak ditemukan.', 404);
  const plainToken = `cf_${deviceId}_` + toHex(crypto.getRandomValues(new Uint8Array(18)));
  const tokenHash = await sha256Hex(plainToken);
  await env.DB.prepare('UPDATE devices SET token_hash = ? WHERE id = ?').bind(tokenHash, deviceId).run();
  return json({ ok: true, device_id: deviceId, token: plainToken });
}

// ---------------- router utama ----------------
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const { pathname } = url;

    if (!pathname.startsWith('/api/')) {
      return env.ASSETS.fetch(request);
    }

    try {
      if (pathname === '/api/health' && (request.method === 'GET' || request.method === 'HEAD')) {
        return json({ ok: true, serverTimeMs: Date.now() });
      }
      if (pathname === '/api/auth/me' && request.method === 'GET') return handleAuthMe(request, env);
      if (pathname === '/api/auth/login' && request.method === 'POST') return handleLogin(request, env);
      if (pathname === '/api/auth/logout' && request.method === 'POST') {
        return json({ ok: true }, 200, { 'Set-Cookie': sessionCookieHeader(request, '', 0) });
      }
      if (pathname === '/api/auth/bootstrap' && request.method === 'POST') return handleBootstrap(request, env);

      // Jalur ESP32 & simulator (Bearer token per alat)
      if (pathname === '/api/device/ingest' && request.method === 'POST') return handleDeviceIngest(request, env);

      // Semua endpoint web berikutnya wajib login
      const user = await readSessionUser(request, env);
      if (!user) return err('Silakan login terlebih dahulu.', 401);

      if (pathname === '/api/devices' && request.method === 'GET') {
        return json({ devices: await getAuthorizedDevices(env, user), serverTimeMs: Date.now() });
      }
      if (pathname === '/api/live' && request.method === 'GET') return handleLive(request, env, user, url);
      if (pathname === '/api/history' && request.method === 'GET') return handleHistory(request, env, user, url);
      if (pathname === '/api/settings' && request.method === 'PUT') return handleSaveSettings(request, env, user, url);
      if (pathname === '/api/data' && request.method === 'DELETE') return handleDeleteData(request, env, user, url);

      // Endpoint khusus Admin
      if (pathname.startsWith('/api/admin/')) {
        if (user.role !== 'admin') return err('Hanya admin yang diizinkan mengakses menu ini.', 403);
        if (pathname === '/api/admin/users' && request.method === 'GET') return handleAdminUsersList(env);
        if (pathname === '/api/admin/users' && request.method === 'POST') return handleAdminCreateUser(request, env);
        const userMatch = pathname.match(/^\/api\/admin\/users\/([^/]+)$/);
        if (userMatch && request.method === 'PATCH') return handleAdminPatchUser(request, env, user, decodeURIComponent(userMatch[1]));
        if (userMatch && request.method === 'DELETE') return handleAdminDeleteUser(env, user, decodeURIComponent(userMatch[1]));
        const tokMatch = pathname.match(/^\/api\/admin\/devices\/([^/]+)\/rotate-token$/);
        if (tokMatch && request.method === 'POST') return handleAdminRotateToken(env, decodeURIComponent(tokMatch[1]));
      }

      return err('Endpoint tidak ditemukan.', 404);
    } catch (e) {
      console.error('Worker error:', e);
      return err('Terjadi kesalahan server: ' + (e?.message || 'internal error'), 500);
    }
  },
};
