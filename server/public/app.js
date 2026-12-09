/* Monitoring DC Rectifier: skrip bersama untuk dashboard, riwayat, dan pengaturan. */
'use strict';

const WIB = 7 * 3600;
const $ = (s, el = document) => el.querySelector(s);
const qs = new URLSearchParams(location.search);
let DEVICE = qs.get('device') || localStorage.getItem('ek_device') || '';

// ---------- format ----------
const pad = (n) => String(n).padStart(2, '0');
function wibParts(ts) { const d = new Date((ts + WIB) * 1000); return { Y: d.getUTCFullYear(), M: pad(d.getUTCMonth() + 1), D: pad(d.getUTCDate()), h: pad(d.getUTCHours()), m: pad(d.getUTCMinutes()), s: pad(d.getUTCSeconds()) }; }
const fmtTime = (ts) => { const p = wibParts(ts); return `${p.h}:${p.m}:${p.s}`; };
const fmtDateTime = (ts) => { const p = wibParts(ts); return `${p.D}/${p.M}/${p.Y} ${p.h}:${p.m}:${p.s}`; };
const toInputValue = (ts) => { const p = wibParts(ts); return `${p.Y}-${p.M}-${p.D}T${p.h}:${p.m}`; };
const num = (x, d) => (x == null || !Number.isFinite(x) ? '–' : x.toLocaleString('id-ID', { minimumFractionDigits: d, maximumFractionDigits: d }));
function ago(ts) {
  if (!ts) return 'belum ada data';
  const s = Math.max(0, Math.round(Date.now() / 1000 - ts));
  if (s < 60) return `${s} detik lalu`;
  if (s < 3600) return `${Math.floor(s / 60)} menit lalu`;
  if (s < 86400) return `${Math.floor(s / 3600)} jam lalu`;
  return `${Math.floor(s / 86400)} hari lalu`;
}
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

async function api(path, opts = {}) {
  const sep = path.includes('?') ? '&' : '?';
  const url = DEVICE && !/device=/.test(path) ? `${path}${sep}device=${encodeURIComponent(DEVICE)}` : path;
  const res = await fetch(url, { headers: { 'Content-Type': 'application/json' }, ...opts });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || res.statusText);
  return body;
}

// ---------- pemilih alat ----------
// Menu buatan sendiri (bukan <select>) supaya daftar alat bisa menampilkan status dan waktu data terakhir.
const deviceState = (d) => (!d || !d.lastTs ? 'none' : d.online ? 'on' : 'off');
function setDeviceState(state) { $('#device-pick').dataset.state = state; }

async function initDevicePicker(onChange) {
  const box = $('#device-pick'), btn = $('#device-btn'), menu = $('#device-menu');
  let list = await api('/api/devices').catch(() => []);
  if (!DEVICE) DEVICE = list.length ? [...list].sort((a, b) => (b.lastTs || 0) - (a.lastTs || 0))[0].device : 'rectifier01';

  function paintButton() {
    $('#device-name').textContent = DEVICE;
    setDeviceState(deviceState(list.find((d) => d.device === DEVICE)));
  }
  function renderMenu() {
    const ids = [...new Set([DEVICE, ...list.map((d) => d.device)])];
    const row = (id) => {
      const d = list.find((x) => x.device === id), st = deviceState(d);
      const note = st === 'none' ? 'Belum ada data' : `<em>${st === 'on' ? 'Online' : 'Offline'}</em> · data ${ago(d.lastTs)}`;
      return `<button type="button" role="option" class="dp-opt" data-device="${esc(id)}" data-state="${st}" aria-selected="${id === DEVICE}">`
        + `<span class="dp-ic"><svg class="ic"><use href="/img/ikon.svg#cpu"/></svg><i class="dp-dot"></i></span>`
        + `<span class="dp-txt"><b>${esc(id)}</b><small>${note}</small></span>`
        + `<svg class="ic dp-check"><use href="/img/ikon.svg#check"/></svg></button>`;
    };
    menu.innerHTML = `<div class="dp-head"><b>Pilih alat</b><span>${ids.length} alat</span></div>`
      + `<div class="dp-list" role="listbox" aria-label="Daftar alat">${ids.map(row).join('')}</div>`
      + `<div class="dp-foot"><svg class="ic"><use href="/img/ikon.svg#info"/></svg>Alat baru muncul otomatis begitu ESP32 mengirim data dengan DEVICE_ID-nya.</div>`;
  }
  const options = () => [...menu.querySelectorAll('.dp-opt')];
  async function open() {
    list = await api('/api/devices').catch(() => list);   // status terbaru setiap menu dibuka
    renderMenu();
    menu.hidden = false; btn.setAttribute('aria-expanded', 'true');
    (menu.querySelector('[aria-selected="true"]') || options()[0]).focus();
  }
  function close(focusButton) {
    if (menu.hidden) return;
    menu.hidden = true; btn.setAttribute('aria-expanded', 'false');
    if (focusButton) btn.focus();
  }

  btn.onclick = () => (menu.hidden ? open() : close(false));
  btn.onkeydown = (ev) => { if (ev.key === 'ArrowDown' && menu.hidden) { ev.preventDefault(); open(); } };
  menu.onclick = (ev) => {
    const opt = ev.target.closest('.dp-opt');
    if (!opt) return;
    const changed = opt.dataset.device !== DEVICE;
    DEVICE = opt.dataset.device; localStorage.setItem('ek_device', DEVICE);
    paintButton(); close(true);
    if (changed && onChange) onChange();
  };
  menu.onkeydown = (ev) => {
    const all = options(), i = all.indexOf(document.activeElement);
    const go = (k) => { ev.preventDefault(); all[(k + all.length) % all.length].focus(); };
    if (ev.key === 'ArrowDown') go(i + 1);
    else if (ev.key === 'ArrowUp') go(i - 1);
    else if (ev.key === 'Home') go(0);
    else if (ev.key === 'End') go(all.length - 1);
    else if (ev.key === 'Escape') close(true);
    else if (ev.key === 'Tab') close(false);
  };
  document.addEventListener('click', (ev) => { if (!box.contains(ev.target)) close(false); });

  paintButton();
  return list;
}

// ---------- grafik ----------
const css = (v) => getComputedStyle(document.documentElement).getPropertyValue(v).trim();
const rgba = (hex, a) => { const n = parseInt(hex.slice(1), 16); return `rgba(${n >> 16},${(n >> 8) & 255},${n & 255},${a})`; };
function makeChart(canvas, { withR = false } = {}) {
  Chart.defaults.font.family = css('--font');
  Chart.defaults.color = css('--muted');
  // Area bergradasi seperti grafik referensi: pekat di atas, memudar ke bawah
  const fade = (hex, top) => ({ chart }) => {
    const a = chart.chartArea;
    if (!a) return rgba(hex, top / 2);
    const g = chart.ctx.createLinearGradient(0, a.top, 0, a.bottom);
    g.addColorStop(0, rgba(hex, top)); g.addColorStop(1, rgba(hex, 0));
    return g;
  };
  const ds = (label, color, area, axis, hidden = false) => ({ label, data: [], borderColor: color, backgroundColor: area || color,
    pointBackgroundColor: color, pointBorderColor: '#fff', yAxisID: axis, fill: area ? 'origin' : false,
    borderWidth: 2, pointRadius: 0, pointHoverRadius: 4, pointHitRadius: 6, tension: 0.25, spanGaps: false, hidden });
  // order: angka kecil digambar paling atas, supaya garis arus tidak tertutup area tegangan
  const datasets = [{ ...ds('Tegangan (V)', css('--v'), fade(css('--blue'), 0.75), 'yV'), order: 3 }, { ...ds('Arus (A)', css('--i'), fade(css('--coral'), 0.4), 'yI'), order: 2 }];
  if (withR) datasets.push({ ...ds('Hambatan (Ω)', css('--r'), null, 'yR', true), borderDash: [5, 4], borderWidth: 1.5, order: 1 });
  const noBorder = { display: false };
  const byIndex = (a, b) => a.datasetIndex - b.datasetIndex;
  const unit = (u) => (v) => `${v.toLocaleString('id-ID')} ${u}`;
  const chart = new Chart(canvas, {
    type: 'line',
    data: { datasets },
    options: {
      animation: false, parsing: false, normalized: true, responsive: true, maintainAspectRatio: false,
      interaction: { mode: 'index', intersect: false },
      plugins: {
        legend: { align: 'end', labels: { usePointStyle: true, pointStyle: 'circle', boxWidth: 7, boxHeight: 7, padding: 16, sort: byIndex } },
        tooltip: { backgroundColor: css('--ink'), padding: 10, cornerRadius: 10, boxPadding: 4, usePointStyle: true, itemSort: byIndex,
          titleFont: { weight: 600 }, callbacks: { title: (it) => (it.length ? fmtDateTime(Math.round(it[0].parsed.x / 1000)) : '') } },
      },
      scales: {
        x: { type: 'linear', ticks: { maxTicksLimit: 7, callback: (v) => fmtTime(Math.round(v / 1000)).slice(0, 5) }, grid: { display: false }, border: noBorder },
        yV: { position: 'left', ticks: { callback: unit('V') }, grid: { color: '#EEF0F2' }, border: { display: false, dash: [4, 4] }, beginAtZero: true },
        yI: { position: 'right', ticks: { callback: unit('A') }, grid: { display: false }, border: noBorder, beginAtZero: true },
        ...(withR ? { yR: { position: 'right', display: 'auto', ticks: { callback: unit('Ω') }, grid: { display: false }, border: noBorder } } : {}),
      },
    },
  });
  // Gambar ulang setelah font selesai dimuat supaya label grafik ikut memakai Plus Jakarta Sans
  if (document.fonts) document.fonts.ready.then(() => chart.update('none'));
  return chart;
}
// Putus garis grafik kalau ada jeda data lebih dari gapS detik
function toSeries(points, key, gapS) {
  const out = []; let prev = null;
  for (const p of points) {
    if (prev && p.ts - prev > gapS) out.push({ x: (prev + 1) * 1000, y: null });
    out.push({ x: p.ts * 1000, y: p[key] });
    prev = p.ts;
  }
  return out;
}

// ---------- notifikasi ----------
const ALARM_KINDS = { v_high: 'v', v_low: 'v', v_ok: 'v', i_high: 'i', i_low: 'i', i_ok: 'i' };
const ALERT_TAGS = { offline: 'Offline', v_high: 'Di atas batas', i_high: 'Di atas batas', v_low: 'Di bawah batas', i_low: 'Di bawah batas', v_ok: 'Normal', i_ok: 'Normal' };
function renderAlerts(list, el) {
  if (!list.length) { el.innerHTML = '<li class="empty">Belum ada notifikasi.</li>'; return; }
  el.innerHTML = list.map((a) => {
    const good = a.kind.endsWith('_ok');
    const icon = a.kind === 'offline' ? 'wifi-off' : good ? 'ok' : 'alert';
    return `<li class="k-${esc(a.kind)}"><span class="a-ic${good ? ' good' : ''}"><svg class="ic"><use href="/img/ikon.svg#${icon}"/></svg></span>`
      + `<div class="a-msg">${esc(a.message)}<time>${fmtDateTime(a.ts)}</time></div>`
      + `<span class="tag${good ? ' blue' : ''}">${esc(ALERT_TAGS[a.kind] || a.kind)}</span></li>`;
  }).join('');
}
function greeting() {
  const h = +wibParts(Math.floor(Date.now() / 1000)).h;
  return h < 4 ? 'Selamat malam' : h < 11 ? 'Selamat pagi' : h < 15 ? 'Selamat siang' : h < 18 ? 'Selamat sore' : 'Selamat malam';
}

// =====================================================================
// Halaman: dashboard
// =====================================================================
async function pageDashboard() {
  const WINDOW_S = 600;
  let points = [], status = null, lastData = null, alerts = [], active = {}, dismissed = false;
  const chart = makeChart($('#chart'));
  const socket = io();

  function paintCards() {
    const d = lastData;
    const stale = !status || !status.online;
    document.querySelectorAll('.metric, .hero-info').forEach((c) => c.classList.toggle('stale', stale));
    $('#v').textContent = num(d && d.v, 2); $('#i').textContent = num(d && d.i, 2);
    $('#p').textContent = num(d && d.p, 1); $('#e').textContent = num(d && d.e, 0);
    $('#r').textContent = num(d && d.r, 1);
    $('#v_raw').textContent = d ? `mentah ${num(d.v_raw, 2)} V` : '';
    $('#i_raw').textContent = d ? `mentah ${num(d.i_raw, 2)} A` : '';
    $('#p_raw').textContent = d ? `mentah ${num(d.p_raw, 1)} W` : '';
    $('#e_raw').textContent = d ? 'penghitung PZEM' : '';
    $('#r_note').textContent = d && d.r == null ? 'arus terlalu kecil' : 'R = V / I';
  }
  function paintStatus() {
    const pill = $('#online');
    const on = status && status.online;
    pill.className = 'pill ' + (on ? 'on' : 'off');
    pill.textContent = on ? 'Online' : 'Offline';
    if (status) setDeviceState(on ? 'on' : status.lastTs ? 'off' : 'none');   // titik status di tombol pemilih alat ikut live
    const t = lastData ? lastData.ts : status && status.lastTs;
    $('#last').textContent = t ? `Data terakhir ${fmtTime(t)} WIB (${ago(t)})` : 'Belum ada data dari alat';
    $('#hero-device').textContent = DEVICE;
    $('#greet').textContent = greeting();
  }
  function paintBanner() {
    const msgs = [];
    if (status && !status.online && lastData) msgs.push({ bad: true, text: `Alat ${DEVICE} offline. Data terakhir ${ago(lastData.ts)}.` });
    for (const k of ['v', 'i']) if (active[k]) msgs.push({ bad: false, text: active[k] });
    const b = $('#banner');
    if (!msgs.length || dismissed) { b.className = 'banner'; return; }
    b.className = 'banner show' + (msgs.some((m) => m.bad) ? ' bad' : '');
    $('#banner-text').innerHTML = msgs.map((m) => esc(m.text)).join('<br>');
  }
  function paintChart() {
    const cut = Date.now() / 1000 - WINDOW_S;
    points = points.filter((p) => p.ts >= cut);
    chart.data.datasets[0].data = toSeries(points, 'v', 10);
    chart.data.datasets[1].data = toSeries(points, 'i', 10);
    chart.options.scales.x.min = cut * 1000; chart.options.scales.x.max = Date.now() + 2000;
    chart.update('none');
    if (status) $('#chart-empty').hidden = points.length > 0;   // status terisi setelah data pertama dimuat
  }

  async function load() {
    dismissed = false; active = {};
    const [latest, hist, al] = await Promise.all([api('/api/latest'), api(`/api/history?minutes=${WINDOW_S / 60}`), api('/api/alerts?limit=30')]);
    status = latest.status; lastData = latest.data; points = hist.points; alerts = al;
    // Notifikasi batas yang masih aktif = notifikasi terakhir per besaran yang bukan "kembali normal"
    for (const a of [...al].reverse()) { const k = ALARM_KINDS[a.kind]; if (k) active[k] = a.kind.endsWith('_ok') ? null : a.message; }
    renderAlerts(alerts, $('#alerts'));
    paintCards(); paintStatus(); paintBanner(); paintChart();
  }

  socket.on('telemetry', (r) => {
    if (r.device !== DEVICE) return;
    if (!lastData || r.ts >= lastData.ts) lastData = r;
    points.push(r); points.sort((a, b) => a.ts - b.ts);
    status = { ...(status || {}), online: true, lastTs: r.ts };
    paintCards(); paintStatus(); paintBanner(); paintChart();
  });
  socket.on('status', (s) => { if (s.device === DEVICE) { status = s; paintCards(); paintStatus(); paintBanner(); } });
  socket.on('alert', (a) => {
    if (a.device !== DEVICE) return;
    alerts.unshift(a); alerts = alerts.slice(0, 30); renderAlerts(alerts, $('#alerts'));
    const k = ALARM_KINDS[a.kind]; if (k) active[k] = a.kind.endsWith('_ok') ? null : a.message;
    dismissed = false; paintBanner();
  });
  socket.on('settings', (s) => { if (s.device === DEVICE) load(); });
  socket.on('connect', () => { $('#conn').textContent = ''; load(); });
  socket.on('disconnect', () => { $('#conn').textContent = '· koneksi ke server terputus, mencoba lagi...'; });
  $('#banner-close').onclick = () => { dismissed = true; paintBanner(); };
  setInterval(() => { paintStatus(); paintChart(); }, 1000);

  await initDevicePicker(load);
  await load();
}

// =====================================================================
// Halaman: riwayat + export
// =====================================================================
async function pageHistory() {
  const chart = makeChart($('#chart'), { withR: true });
  const from = $('#from'), to = $('#to');
  const now = Math.floor(Date.now() / 1000);
  from.value = qs.get('from') || toInputValue(now - 3600);
  to.value = qs.get('to') || toInputValue(now + 60);

  function setQuick(kind) {
    const n = Math.floor(Date.now() / 1000);
    const p = wibParts(n);
    const midnight = Math.floor(Date.UTC(p.Y, +p.M - 1, +p.D) / 1000) - WIB;
    const ranges = { h1: [n - 3600, n], h6: [n - 6 * 3600, n], today: [midnight, n], yesterday: [midnight - 86400, midnight - 60], d7: [n - 7 * 86400, n] };
    const [a, b] = ranges[kind]; from.value = toInputValue(a); to.value = toInputValue(b + 60);
    markChip(kind);
    load();
  }
  const chips = document.querySelectorAll('[data-quick]');
  const markChip = (kind) => chips.forEach((b) => b.classList.toggle('on', b.dataset.quick === kind));
  chips.forEach((b) => (b.onclick = () => setQuick(b.dataset.quick)));
  from.oninput = to.oninput = () => markChip(null);
  if (!qs.get('from') && !qs.get('to')) markChip('h1');

  const rangeQuery = () => `from=${encodeURIComponent(from.value)}&to=${encodeURIComponent(to.value)}&device=${encodeURIComponent(DEVICE)}`;
  function updateLinks() {
    $('#csv').href = `/api/export.csv?${rangeQuery()}`;
    $('#xlsx').href = `/api/export.xlsx?${rangeQuery()}`;
  }

  async function load() {
    updateLinks();
    $('#info').textContent = 'Memuat...';
    const [h, s] = await Promise.all([api(`/api/history?${rangeQuery()}`), api(`/api/summary?${rangeQuery()}`)]);
    const gap = Math.max(10, (h.bucket || 2) * 3);
    chart.data.datasets[0].data = toSeries(h.points, 'v', gap);
    chart.data.datasets[1].data = toSeries(h.points, 'i', gap);
    chart.data.datasets[2].data = toSeries(h.points, 'r', gap);
    chart.options.scales.x.min = h.from * 1000; chart.options.scales.x.max = h.to * 1000;
    chart.update('none');
    $('#chart-empty').hidden = h.total > 0;

    $('#info').textContent = h.total
      ? `${h.total.toLocaleString('id-ID')} data` + (h.bucket ? ` · grafik dan tabel dirata-rata per ${h.bucket} detik (export berisi semua data)` : '')
      : 'Tidak ada data di rentang ini.';
    const dur = s.n ? `${Math.floor(s.duration_s / 3600)} j ${Math.floor((s.duration_s % 3600) / 60)} m ${s.duration_s % 60} d` : '–';
    $('#summary').innerHTML = [
      ['Durasi', dur], ['Tegangan rata-rata', `${num(s.v_avg, 2)} V`], ['Arus rata-rata', `${num(s.i_avg, 2)} A`], ['Daya rata-rata', `${num(s.p_avg, 1)} W`],
      ['Tegangan min–maks', s.n ? `${num(s.v_min, 2)}–${num(s.v_max, 2)} V` : '–'], ['Arus min–maks', s.n ? `${num(s.i_min, 2)}–${num(s.i_max, 2)} A` : '–'],
      ['Energi (integrasi daya)', `${num(s.e_integrated_wh, 2)} Wh`], ['Energi (penghitung PZEM)', s.n ? `${num(s.e_pzem_wh, 0)} Wh` : '–'],
    ].map(([k, v]) => `<div><span>${k}</span><b>${v}</b></div>`).join('');

    // Bilah komposisi data: biru = langsung terkirim, arsir koral = dikirim ulang dari buffer
    const live = s.n ? s.n - s.n_buffered : 0;
    $('#seg').innerHTML = s.n
      ? `<div class="seg-bar"><i style="flex:${live}"></i>${s.n_buffered ? `<i class="hatch" style="flex:${s.n_buffered}"></i>` : ''}</div>`
        + `<div class="seg-legend"><span><i></i>Langsung terkirim · ${live.toLocaleString('id-ID')}</span>`
        + `<span><i class="hatch"></i>Dikirim ulang dari buffer · ${s.n_buffered.toLocaleString('id-ID')}</span></div>`
      : '';

    const rows = [...h.points].reverse().slice(0, 2000);
    $('#rows').innerHTML = rows.length ? rows.map((p) => `<tr class="${p.buffered ? 'buf' : ''}"><td>${fmtDateTime(p.ts)}</td><td>${num(p.v, 2)}</td><td>${num(p.i, 2)}</td><td>${num(p.p, 1)}</td><td>${num(p.e, 0)}</td><td>${num(p.r, 1)}</td><td>${num(p.v_raw, 2)}</td><td>${num(p.i_raw, 2)}</td></tr>`).join('')
      : '<tr><td colspan="8" class="empty-cell"><img src="/img/menunggu-data.svg" alt=""><span class="empty">Tidak ada data di rentang ini.</span></td></tr>';
    $('#rows-note').textContent = h.points.length > 2000 ? 'Tabel menampilkan 2.000 baris terbaru; gunakan export untuk data lengkap.' : 'Baris berwarna koral = data yang dikirim ulang dari buffer ESP32 setelah WiFi putus.';
  }

  $('#show').onclick = () => { markChip(null); load(); };
  await initDevicePicker(load);
  await load();
}

// =====================================================================
// Halaman: pengaturan (kalibrasi + ambang batas)
// =====================================================================
async function pagesettings() {
  const socket = io();
  let live = null;
  const F = ['v_gain', 'v_offset', 'i_gain', 'i_offset', 'v_min', 'v_max', 'i_min', 'i_max'];

  async function load() {
    const s = await api('/api/settings');
    $('#login').hidden = s.admin; $('#form').hidden = !s.admin;
    for (const k of F) $('#' + k).value = s.settings[k] == null ? '' : s.settings[k];
    const l = await api('/api/latest'); live = l.data; paintLive();
  }
  function paintLive() {
    $('#live').textContent = live ? `Pembacaan terakhir (mentah): ${num(live.v_raw, 2)} V, ${num(live.i_raw, 2)} A · ${fmtTime(live.ts)} WIB` : 'Belum ada pembacaan dari alat.';
  }
  socket.on('telemetry', (r) => { if (r.device === DEVICE) { live = r; paintLive(); } });

  $('#login-btn').onclick = async (ev) => {
    ev.preventDefault();
    try { await api('/api/login', { method: 'POST', body: JSON.stringify({ password: $('#password').value }) }); $('#password').value = ''; $('#login-msg').textContent = ''; load(); }
    catch (e) { $('#login-msg').textContent = e.message; $('#login-msg').className = 'msg err'; }
  };
  $('#logout').onclick = async () => { await api('/api/logout', { method: 'POST' }); load(); };

  // Bantuan kalibrasi: gain = nilai alat ukur referensi / nilai mentah PZEM
  for (const k of ['v', 'i']) {
    $(`#calc_${k}`).onclick = () => {
      const ref = parseFloat($(`#ref_${k}`).value.replace(',', '.'));
      const raw = live ? live[`${k}_raw`] : NaN;
      const out = $(`#calc_${k}_msg`);
      if (!(ref > 0) || !(raw > 0)) { out.textContent = 'Isi nilai multimeter dan pastikan alat sedang mengirim data.'; out.className = 'msg err'; return; }
      const g = Math.round((ref / raw) * 10000) / 10000;
      $(`#${k}_gain`).value = g; $(`#${k}_offset`).value = 0;
      const sel = ((g - 1) * 100).toFixed(2);
      out.textContent = `Gain ${g} (selisih ${sel}%). Klik Simpan untuk menerapkan.`; out.className = 'msg ok';
    };
  }

  $('#save').onclick = async (ev) => {
    ev.preventDefault();
    const settings = {};
    for (const k of F) settings[k] = $('#' + k).value.trim() === '' ? (k.includes('gain') ? 1 : k.includes('offset') ? 0 : null) : Number($('#' + k).value.replace(',', '.'));
    const msg = $('#save-msg');
    try { await api('/api/settings', { method: 'POST', body: JSON.stringify({ device: DEVICE, settings }) }); msg.textContent = 'Tersimpan. Dashboard langsung memakai nilai baru.'; msg.className = 'msg ok'; }
    catch (e) { msg.textContent = e.message; msg.className = 'msg err'; }
  };

  let armed = false;
  $('#clear').onclick = async () => {
    const b = $('#clear span');
    if (!armed) { armed = true; b.textContent = 'Klik sekali lagi untuk menghapus SEMUA data alat ini'; setTimeout(() => { armed = false; b.textContent = 'Hapus semua data alat ini'; }, 5000); return; }
    armed = false; b.textContent = 'Hapus semua data alat ini';
    try { const r = await api('/api/clear', { method: 'POST', body: JSON.stringify({ device: DEVICE }) }); $('#clear-msg').textContent = `${r.deleted.toLocaleString('id-ID')} data dihapus.`; $('#clear-msg').className = 'msg ok'; }
    catch (e) { $('#clear-msg').textContent = e.message; $('#clear-msg').className = 'msg err'; }
  };

  await initDevicePicker(load);
  await load();
}

// ---------- mulai ----------
document.addEventListener('DOMContentLoaded', () => {
  const page = document.body.dataset.page;
  document.querySelectorAll('header nav a').forEach((a) => a.classList.toggle('on', a.dataset.page === page));
  const run = { dashboard: pageDashboard, history: pageHistory, settings: pagesettings }[page];
  if (run) run().catch((e) => { console.error(e); const el = $('#fatal'); if (el) el.textContent = 'Gagal memuat: ' + e.message; });
});
