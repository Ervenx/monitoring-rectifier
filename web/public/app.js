/* Monitoring DC Rectifier: skrip bersama untuk dashboard, riwayat, dan pengaturan.
   Terhubung ke Cloudflare Workers + D1 (/api/*). Setiap user melihat unit masing-masing; Admin memantau semua unit & user. */
import { apiGet, apiPost, apiPut, apiPatch, apiDelete } from './api.js';

const WIB = 7 * 3600;
const POLL_MS = 15000;             // dashboard & pengaturan meminta data realtime ke server tiap 15 detik (hemat kuota Cloudflare)
const DEVICE_OFFLINE_S = 25;       // alat dianggap offline jika server tidak menerima batch > 25 detik
// Di browser, "data terakhir" bisa sudah berumur hingga satu interval polling sebelum diperbarui,
// jadi toleransinya ditambah POLL_MS agar status tidak berkedip "Offline" di antara dua polling.
const OFFLINE_AFTER_S = DEVICE_OFFLINE_S + POLL_MS / 1000;
const AGG_ABOVE_S = 6 * 3600;      // riwayat lebih panjang dari ini memakai rata-rata per menit
const MAX_POINTS = 2500;
const MAX_GAP_S = 60;
const LINE_GAP_S = 30;             // jarak antar data > 30 detik digambar sebagai garis putus (ESP32 kirim tiap 10 detik)
const DEFAULT_SETTINGS = { v_gain: 1, v_offset: 0, i_gain: 1, i_offset: 0, v_min: null, v_max: null, i_min: null, i_max: null };

const $ = (s, el = document) => el.querySelector(s);
const qs = new URLSearchParams(location.search);
let DEVICE = qs.get('device') || localStorage.getItem('ek_device') || '';
let CURRENT_USER = null;
let DEVICE_LIST = [];

let serverOffsetMs = 0;
const syncClock = (serverTimeMs) => {
  if (Number.isFinite(serverTimeMs)) serverOffsetMs = serverTimeMs - Date.now();
};
const nowS = () => (Date.now() + serverOffsetMs) / 1000;

// ---------- format ----------
const pad = (n) => String(n).padStart(2, '0');
function wibParts(ts) { const d = new Date((ts + WIB) * 1000); return { Y: d.getUTCFullYear(), M: pad(d.getUTCMonth() + 1), D: pad(d.getUTCDate()), h: pad(d.getUTCHours()), m: pad(d.getUTCMinutes()), s: pad(d.getUTCSeconds()) }; }
const fmtTime = (ts) => { const p = wibParts(ts); return `${p.h}:${p.m}:${p.s}`; };
const fmtDateTime = (ts) => { const p = wibParts(ts); return `${p.D}/${p.M}/${p.Y} ${p.h}:${p.m}:${p.s}`; };
const wib = (ts) => { const p = wibParts(ts); return `${p.Y}-${p.M}-${p.D} ${p.h}:${p.m}:${p.s}`; };
const toInputValue = (ts) => { const p = wibParts(ts); return `${p.Y}-${p.M}-${p.D}T${p.h}:${p.m}`; };
const num = (x, d) => (x == null || !Number.isFinite(x) ? '–' : x.toLocaleString('id-ID', { minimumFractionDigits: d, maximumFractionDigits: d }));
function ago(ts) {
  if (!ts) return 'belum ada data';
  const s = Math.max(0, Math.round(nowS() - ts));
  if (s < 60) return `${s} detik lalu`;
  if (s < 3600) return `${Math.floor(s / 60)} menit lalu`;
  if (s < 86400) return `${Math.floor(s / 3600)} jam lalu`;
  return `${Math.floor(s / 86400)} hari lalu`;
}
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

function parseWibLocal(str) {
  const m = String(str || '').match(/^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?)?$/);
  if (!m) return null;
  const [, Y, M, D, h = '0', mi = '0', se = '0'] = m;
  return Math.floor(Date.UTC(+Y, +M - 1, +D, +h, +mi, +se) / 1000) - WIB;
}

const dayStart = (ts) => Math.floor((ts + WIB) / 86400) * 86400 - WIB;

// ---------- status, kalibrasi, dan ringkasan ----------
function statusOf(live) {
  if (!live) return { online: false, lastTs: null };
  const seen = live.lastSeen ? live.lastSeen / 1000 : live.t;
  return { online: nowS() - seen < OFFLINE_AFTER_S, lastTs: live.t };
}

const round = (x, d) => (x == null || !Number.isFinite(x) ? null : Math.round(x * 10 ** d) / 10 ** d);
const withDefaults = (s) => ({ ...DEFAULT_SETTINGS, ...(s || {}) });

function calibrate(r, s) {
  const cv = (x) => (x == null ? null : round(x * s.v_gain + s.v_offset, 3));
  const ci = (x) => (x == null ? null : round(x * s.i_gain + s.i_offset, 3));
  const v = cv(r.v), i = ci(r.i);
  const p = r.v > 0 && r.i > 0 ? round(r.p * (v / r.v) * (i / r.i), 2) : round(Math.max(0, v * i), 2);
  return {
    ts: r.ts, seq: r.seq, v, i, p, e: r.e, r: i > 0.01 ? round(v / i, 2) : null,
    v_raw: r.v, i_raw: r.i, p_raw: r.p, e_raw: r.e, buffered: !!r.buf || (r.nb || 0) > 0,
    n: r.n, nb: r.nb, e0: r.e0, v_min: cv(r.vmin), v_max: cv(r.vmax), i_min: ci(r.imin), i_max: ci(r.imax),
  };
}

function summarize(points) {
  let n = 0, nb = 0, sv = 0, si = 0, sp = 0, wh = 0, prev = null;
  let vMin = Infinity, vMax = -Infinity, iMin = Infinity, iMax = -Infinity, eFirst = null, eLast = null;
  for (const r of points) {
    const w = r.n || 1;
    n += w; nb += r.n ? (r.nb || 0) : (r.buffered ? 1 : 0);
    sv += r.v * w; si += r.i * w; sp += r.p * w;
    vMin = Math.min(vMin, r.v_min ?? r.v); vMax = Math.max(vMax, r.v_max ?? r.v);
    iMin = Math.min(iMin, r.i_min ?? r.i); iMax = Math.max(iMax, r.i_max ?? r.i);
    if (eFirst == null) eFirst = r.e0 ?? r.e;
    eLast = r.e;
    if (prev) {
      const dt = r.ts - prev.ts;
      if (dt > 0 && dt <= (r.n ? 2 * MAX_GAP_S : MAX_GAP_S)) wh += ((prev.p + r.p) / 2) * dt / 3600;
    }
    prev = r;
  }
  if (!n) return { n: 0 };
  const t0 = points[0].ts, t1 = points[points.length - 1].ts + (points[0].n ? 59 : 0);
  return {
    n, n_buffered: nb, t0, t1, duration_s: t1 - t0,
    v_avg: round(sv / n, 3), v_min: round(vMin, 2), v_max: round(vMax, 2),
    i_avg: round(si / n, 3), i_min: round(iMin, 2), i_max: round(iMax, 2),
    p_avg: round(sp / n, 2), e_pzem_wh: Math.max(0, eLast - eFirst), e_integrated_wh: round(wh, 3),
  };
}

function bucketize(points, from, to) {
  if (points.length <= MAX_POINTS) return { points, bucket: 0 };
  const b = Math.max(2, Math.ceil((to - from) / MAX_POINTS));
  const map = new Map();
  for (const p of points) {
    const k = Math.floor(p.ts / b) * b;
    let a = map.get(k);
    if (!a) map.set(k, (a = { ts: k, v: 0, i: 0, p: 0, r: 0, rn: 0, c: 0 }));
    a.v += p.v; a.i += p.i; a.p += p.p; a.c++;
    if (p.r != null) { a.r += p.r; a.rn++; }
  }
  return { points: [...map.values()].map((a) => ({ ts: a.ts, v: a.v / a.c, i: a.i / a.c, p: a.p / a.c, r: a.rn ? a.r / a.rn : null })), bucket: b };
}

// ---------- export CSV dan Excel ----------
const HEAD = ['waktu_WIB', 'tegangan_V', 'arus_A', 'daya_W', 'energi_Wh', 'hambatan_Ohm',
  'v_mentah', 'i_mentah', 'p_mentah', 'e_mentah', 'dari_buffer', 'seq'];
const rowValues = (r) => [wib(r.ts), r.v, r.i, r.p, r.e, r.r, r.v_raw, r.i_raw, r.p_raw, r.e_raw, r.buffered ? 1 : 0, r.seq];
const stamp = (t) => wib(t).slice(0, 16).replace(/[-: ]/g, '');
const fileName = (dev, from, to, ext) => `${dev}_${stamp(from)}-${stamp(to)}.${ext}`;

function download(blob, name) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob); a.download = name;
  document.body.append(a); a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
}

function exportCsv(points, dev, from, to) {
  const lines = [HEAD.join(',')];
  for (const r of points) lines.push(rowValues(r).map((x) => (x == null ? '' : x)).join(','));
  download(new Blob(['\uFEFF' + lines.join('\r\n') + '\r\n'], { type: 'text/csv;charset=utf-8' }), fileName(dev, from, to, 'csv'));
}

async function loadExcelJs() {
  if (window.ExcelJS) return;
  await new Promise((ok, fail) => {
    const s = document.createElement('script');
    s.src = '/vendor/exceljs.min.js'; s.onload = ok; s.onerror = () => fail(new Error('gagal memuat pustaka Excel'));
    document.head.append(s);
  });
}

async function exportXlsx(points, sum, s, devInfo, from, to) {
  await loadExcelJs();
  const wb = new window.ExcelJS.Workbook();
  wb.creator = 'Monitoring DC Rectifier';
  const devLabel = devInfo ? `${devInfo.label} (${devInfo.owner_name} · ${devInfo.v_rated}V/${devInfo.i_rated}A)` : DEVICE;

  const ws1 = wb.addWorksheet('Ringkasan');
  ws1.columns = [{ width: 34 }, { width: 32 }];
  ws1.addRow(['Ringkasan sesi uji', '']).font = { bold: true, size: 14 };
  const lines = [['Alat', devLabel], ['ID alat', DEVICE], ['Rentang dipilih (WIB)', `${wib(from)} s.d. ${wib(to)}`], ['Jumlah data', sum.n]];
  if (sum.n) {
    const h = Math.floor(sum.duration_s / 3600), m = Math.floor((sum.duration_s % 3600) / 60), sec = sum.duration_s % 60;
    lines.push(
      ['Data pertama (WIB)', wib(sum.t0)], ['Data terakhir (WIB)', wib(sum.t1)],
      ['Durasi', `${h} jam ${m} menit ${sec} detik`],
      ['Tegangan rata-rata (V)', sum.v_avg], ['Tegangan min / maks (V)', `${sum.v_min} / ${sum.v_max}`],
      ['Arus rata-rata (A)', sum.i_avg], ['Arus min / maks (A)', `${sum.i_min} / ${sum.i_max}`],
      ['Daya rata-rata (W)', sum.p_avg],
      ['Energi terpakai, penghitung PZEM (Wh)', sum.e_pzem_wh],
      ['Energi terpakai, integrasi daya (Wh)', sum.e_integrated_wh],
      ['Data yang dikirim ulang dari buffer', sum.n_buffered],
    );
  }
  lines.push(
    ['', ''],
    ['Kalibrasi tegangan', `V = V_mentah x ${s.v_gain} + ${s.v_offset}`],
    ['Kalibrasi arus', `I = I_mentah x ${s.i_gain} + ${s.i_offset}`],
    ['Hambatan', 'R = V / I (kosong bila arus <= 0,01 A)'],
  );
  for (const l of lines) ws1.addRow(l).getCell(1).font = { bold: true };

  const ws = wb.addWorksheet('Data', { views: [{ state: 'frozen', ySplit: 1 }] });
  ws.columns = [
    { header: 'Waktu (WIB)', width: 20, style: { numFmt: 'yyyy-mm-dd hh:mm:ss' } },
    { header: 'Tegangan (V)', width: 13, style: { numFmt: '0.00' } },
    { header: 'Arus (A)', width: 11, style: { numFmt: '0.00' } },
    { header: 'Daya (W)', width: 11, style: { numFmt: '0.0' } },
    { header: 'Energi (Wh)', width: 12, style: { numFmt: '0' } },
    { header: 'Hambatan (Ohm)', width: 15, style: { numFmt: '0.00' } },
    { header: 'V mentah', width: 10, style: { numFmt: '0.00' } },
    { header: 'I mentah', width: 10, style: { numFmt: '0.00' } },
    { header: 'P mentah', width: 10, style: { numFmt: '0.0' } },
    { header: 'E mentah', width: 10, style: { numFmt: '0' } },
    { header: 'Dari buffer', width: 11 },
    { header: 'Seq', width: 9 },
  ];
  const hr = ws.getRow(1);
  hr.font = { bold: true, color: { argb: 'FFFFFFFF' } };
  hr.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF2C2C2C' } };
  for (const r of points) {
    const v = rowValues(r);
    v[0] = new Date((r.ts + WIB) * 1000);
    v[10] = r.buffered ? 'ya' : '';
    ws.addRow(v);
  }
  const buf = await wb.xlsx.writeBuffer();
  download(new Blob([buf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }), fileName(DEVICE, from, to, 'xlsx'));
}

// ---------- pemilih alat (terbatas ke alat milik user; admin bisa pilih semua 3 unit) ----------
const deviceState = (d) => (!d || !d.lastTs ? 'none' : d.online ? 'on' : 'off');
function setDeviceState(state) {
  const box = $('#device-pick');
  if (box) box.dataset.state = state;
}
const currentDeviceMeta = () => DEVICE_LIST.find((d) => d.id === DEVICE) || null;
const formatDeviceTitle = (d) => (d ? `${d.owner_name} (${d.v_rated}V/${d.i_rated}A)` : DEVICE);
const deviceLabel = (d) => (d ? `${d.label} · ${d.owner_name} (${d.v_rated} V / ${d.i_rated} A)` : DEVICE);

async function initDevicePicker(onChange) {
  const box = $('#device-pick'), btn = $('#device-btn'), menu = $('#device-menu');
  const isAdmin = CURRENT_USER?.role === 'admin';

  if (!isAdmin) {
    DEVICE = CURRENT_USER.device_id;
    localStorage.setItem('ek_device', DEVICE);
    btn.classList.add('locked');
    btn.title = 'Unit DC Supply milik Anda';
    btn.onclick = null;
  } else {
    if (!DEVICE || !DEVICE_LIST.some((d) => d.id === DEVICE)) {
      DEVICE = DEVICE_LIST.length
        ? [...DEVICE_LIST].sort((a, b) => (b.lastTs || 0) - (a.lastTs || 0))[0].id
        : 'rectifier01';
    }
  }

  function paintButton() {
    const d = currentDeviceMeta();
    $('#device-name').textContent = d ? `${d.owner_name} · ${d.v_rated}V/${d.i_rated}A` : DEVICE;
    setDeviceState(deviceState(d));
  }

  function renderMenu() {
    const row = (d) => {
      const st = deviceState(d);
      const note = st === 'none'
        ? `${d.v_rated}V / ${d.i_rated}A · Belum ada data`
        : `<em>${st === 'on' ? 'Online' : 'Offline'}</em> · ${d.v_rated}V/${d.i_rated}A · ${ago(d.lastTs)}`;
      return `<button type="button" role="option" class="dp-opt" data-device="${esc(d.id)}" data-state="${st}" aria-selected="${d.id === DEVICE}">`
        + `<span class="dp-ic"><svg class="ic"><use href="/img/ikon.svg#cpu"/></svg><i class="dp-dot"></i></span>`
        + `<span class="dp-txt"><b>${esc(d.label)} · ${esc(d.owner_name)}</b><small>${note}</small></span>`
        + `<svg class="ic dp-check"><use href="/img/ikon.svg#check"/></svg></button>`;
    };
    menu.innerHTML = `<div class="dp-head"><b>Pilih DC Supply</b><span>${DEVICE_LIST.length} unit</span></div>`
      + `<div class="dp-list" role="listbox" aria-label="Daftar alat">${DEVICE_LIST.map(row).join('')}</div>`;
  }

  const options = () => [...menu.querySelectorAll('.dp-opt')];
  async function open() {
    if (!isAdmin) return;
    try {
      const res = await apiGet('/api/devices');
      DEVICE_LIST = res.devices || DEVICE_LIST;
      syncClock(res.serverTimeMs);
    } catch { /* fallback cache */ }
    renderMenu();
    menu.hidden = false; btn.setAttribute('aria-expanded', 'true');
    (menu.querySelector('[aria-selected="true"]') || options()[0])?.focus();
  }
  function close(focusButton) {
    if (menu.hidden) return;
    menu.hidden = true; btn.setAttribute('aria-expanded', 'false');
    if (focusButton) btn.focus();
  }

  if (isAdmin) {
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
  }

  paintButton();
  return paintButton;
}

// ---------- grafik ----------
const css = (v) => getComputedStyle(document.documentElement).getPropertyValue(v).trim();
const rgba = (hex, a) => { const n = parseInt(hex.slice(1), 16); return `rgba(${n >> 16},${(n >> 8) & 255},${n & 255},${a})`; };
function makeChart(canvas, { kind = 'v', withR = false } = {}) {
  Chart.defaults.font.family = css('--font');
  Chart.defaults.color = css('--muted');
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
  const isV = kind === 'v';
  const datasets = [
    isV
      ? { ...ds('Tegangan (V)', css('--v'), fade(css('--blue'), 0.75), 'y'), order: 2 }
      : { ...ds('Arus (A)', css('--i'), fade(css('--coral'), 0.45), 'y'), order: 2 },
  ];
  if (!isV && withR) {
    datasets.push({ ...ds('Hambatan (Ω)', css('--r'), null, 'yR', true), borderDash: [5, 4], borderWidth: 1.5, order: 1 });
  }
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
        legend: { align: 'end', labels: { usePointStyle: true, pointStyle: 'circle', boxWidth: 7, boxHeight: 7, padding: 14, sort: byIndex } },
        tooltip: { backgroundColor: css('--ink'), padding: 10, cornerRadius: 10, boxPadding: 4, usePointStyle: true, itemSort: byIndex,
          titleFont: { weight: 600 }, callbacks: { title: (it) => (it.length ? fmtDateTime(Math.round(it[0].parsed.x / 1000)) : '') } },
      },
      scales: {
        x: { type: 'linear', ticks: { maxTicksLimit: 7, callback: (v) => fmtTime(Math.round(v / 1000)).slice(0, 5) }, grid: { display: false }, border: noBorder },
        y: { position: 'left', ticks: { callback: unit(isV ? 'V' : 'A') }, grid: { color: '#EEF0F2' }, border: { display: false, dash: [4, 4] }, beginAtZero: true },
        ...(!isV && withR ? { yR: { position: 'right', display: 'auto', ticks: { callback: unit('Ω') }, grid: { display: false }, border: noBorder } } : {}),
      },
    },
  });
  if (document.fonts) document.fonts.ready.then(() => chart.update('none'));
  return chart;
}

function toSeries(points, key, gapS) {
  const out = []; let prev = null;
  for (const p of points) {
    if (prev && p.ts - prev > gapS) out.push({ x: (prev + 1) * 1000, y: null });
    out.push({ x: p.ts * 1000, y: p[key] });
    prev = p.ts;
  }
  return out;
}

// ---------- unduh grafik sebagai PNG ----------
// Grafik digambar ulang minimal 2x lebih tajam (layak untuk laporan), ditempel di latar putih bersama judul
// dan keterangan alat/rentang waktu, lalu resolusi grafik di layar dikembalikan seperti semula.
function downloadChartPng(chart, title, sub, name) {
  const prevRatio = chart.options.devicePixelRatio;
  const ratio = Math.max(2, window.devicePixelRatio || 1);
  chart.options.devicePixelRatio = ratio;
  chart.resize();
  try {
    const src = chart.canvas, w = src.width / ratio, h = src.height / ratio;
    const pad = 24, head = 66;
    const out = document.createElement('canvas');
    out.width = Math.round((w + pad * 2) * ratio);
    out.height = Math.round((h + head + pad) * ratio);
    const ctx = out.getContext('2d');
    ctx.scale(ratio, ratio);
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, w + pad * 2, h + head + pad);
    ctx.fillStyle = css('--ink');
    ctx.font = `600 16px ${css('--font')}`;
    ctx.fillText(title, pad, pad + 14);
    ctx.fillStyle = css('--muted');
    ctx.font = `12px ${css('--font')}`;
    ctx.fillText(sub, pad, pad + 34);
    ctx.drawImage(src, pad, head, w, h);
    out.toBlob((blob) => { if (blob) download(blob, name); }, 'image/png');
  } finally {
    chart.options.devicePixelRatio = prevRatio;
    chart.resize();
  }
}
const CHART_TITLE = { v: 'Grafik Tegangan (V)', i: 'Grafik Arus (A)' };
const CHART_FILE = { v: 'tegangan', i: 'arus' };

// ---------- notifikasi ----------
const ALERT_TAGS = { offline: 'Offline', reconnect: 'Sempat offline', boot: 'Menyala', v_high: 'Di atas batas', i_high: 'Di atas batas',
  v_low: 'Di bawah batas', i_low: 'Di bawah batas', v_ok: 'Normal', i_ok: 'Normal', cal_double: 'Kalibrasi ganda' };
function renderAlerts(list, el) {
  if (!list.length) { el.innerHTML = '<li class="empty">Belum ada notifikasi.</li>'; return; }
  el.innerHTML = list.map((a) => {
    const good = a.kind.endsWith('_ok') || a.kind === 'boot';
    const icon = a.kind === 'offline' || a.kind === 'reconnect' ? 'wifi-off' : a.kind === 'boot' ? 'zap' : good ? 'ok' : 'alert';
    return `<li class="k-${esc(a.kind)}"><span class="a-ic${good ? ' good' : ''}"><svg class="ic"><use href="/img/ikon.svg#${icon}"/></svg></span>`
      + `<div class="a-msg">${esc(a.message)}<time>${fmtDateTime(a.t)}</time></div>`
      + `<span class="tag${good ? ' blue' : ''}">${esc(ALERT_TAGS[a.kind] || a.kind)}</span></li>`;
  }).join('');
}
function greeting() {
  const h = +wibParts(Math.floor(nowS())).h;
  return h < 4 ? 'Selamat malam' : h < 11 ? 'Selamat pagi' : h < 15 ? 'Selamat siang' : h < 18 ? 'Selamat sore' : 'Selamat malam';
}

// =====================================================================
// Halaman: dashboard
// =====================================================================
async function pageDashboard() {
  const WINDOW_S = 600;
  const chartV = makeChart($('#chart-v'), { kind: 'v' });
  const chartI = makeChart($('#chart-i'), { kind: 'i' });
  let settings = withDefaults(), devInfo = currentDeviceMeta(), live = null, liveLoaded = false, dismissedKey = null;
  let raw = new Map();
  let repaintDeviceBtn = () => {};
  const isAdmin = CURRENT_USER?.role === 'admin';

  const lastData = () => (live ? calibrate({ ts: live.t, seq: live.seq, v: live.v, i: live.i, p: live.p, e: live.e }, settings) : null);

  function setBar(el, val, max) {
    if (!el) return;
    if (val == null || !(max > 0)) { el.style.width = '0%'; el.classList.remove('warn'); return; }
    const pct = Math.max(0, Math.min(100, (val / max) * 100));
    el.style.width = `${pct.toFixed(1)}%`;
    el.classList.toggle('warn', pct >= 95);
  }

  function paintCards() {
    const d = lastData();
    const stale = !statusOf(live).online;
    document.querySelectorAll('.metric, .hero-info').forEach((c) => c.classList.toggle('stale', stale));
    $('#v').textContent = num(d && d.v, 2); $('#i').textContent = num(d && d.i, 2);
    $('#p').textContent = num(d && d.p, 1); $('#e').textContent = num(d && d.e, 0);
    $('#r').textContent = num(d && d.r, 1);
    $('#v_raw').textContent = d ? `mentah ${num(d.v_raw, 2)} V` : '';
    $('#i_raw').textContent = d ? `mentah ${num(d.i_raw, 2)} A` : '';
    $('#p_raw').textContent = d ? `mentah ${num(d.p_raw, 1)} W` : '';
    $('#e_raw').textContent = d ? 'penghitung PZEM' : '';
    $('#r_note').textContent = d && d.r == null ? 'arus terlalu kecil' : 'R = V / I';

    if (devInfo) {
      $('#v_cap').textContent = `maks ${devInfo.v_rated} V`;
      $('#i_cap').textContent = `maks ${devInfo.i_rated} A`;
      $('#p_cap').textContent = `maks ${devInfo.p_rated} W`;
      setBar($('#v_bar'), d && !stale ? d.v : 0, devInfo.v_rated);
      setBar($('#i_bar'), d && !stale ? d.i : 0, devInfo.i_rated);
      setBar($('#p_bar'), d && !stale ? d.p : 0, devInfo.p_rated);
    }
  }

  function paintStatus() {
    const st = statusOf(live), pill = $('#online');
    pill.className = 'pill ' + (st.online ? 'on' : 'off');
    pill.textContent = liveLoaded ? (st.online ? 'Online' : 'Offline') : 'Memuat';
    if (liveLoaded) setDeviceState(deviceState(st));
    $('#last').textContent = st.lastTs ? `Data terakhir ${fmtTime(st.lastTs)} WIB (${ago(st.lastTs)})` : liveLoaded ? 'Belum ada data dari alat' : '';
    $('#hero-device').textContent = devInfo ? `${devInfo.label} · ${devInfo.owner_name}` : DEVICE;
    $('#hero-spec').textContent = devInfo ? `${devInfo.v_rated} V · ${devInfo.i_rated} A (${devInfo.p_rated} W)` : 'DC Supply';
    $('#hero-lead').textContent = devInfo
      ? `Pemantauan ${devInfo.label} milik ${devInfo.owner_name} (kapasitas ${devInfo.v_rated} V / ${devInfo.i_rated} A).`
      : 'Pemantauan DC supply secara realtime.';
    $('#greet').textContent = `${greeting()}, ${CURRENT_USER.display_name}`;
  }

  function bannerMessages() {
    const st = statusOf(live), d = lastData(), msgs = [];
    if (st.lastTs && !st.online) msgs.push({ key: 'offline', bad: true, text: `Alat ${formatDeviceTitle(devInfo)} offline. Data terakhir ${ago(st.lastTs)}.` });
    if (st.online && live.alarm) {
      for (const [k, name, unit] of [['v', 'Tegangan', 'V'], ['i', 'Arus', 'A']]) {
        const a = live.alarm[k];
        if (a !== 'high' && a !== 'low') continue;
        const lim = settings[`${k}_${a === 'high' ? 'max' : 'min'}`];
        msgs.push({ key: `${k}_${a}`, bad: false, text: `${name} ${num(d[k], 2)} ${unit} ${a === 'high' ? 'di atas' : 'di bawah'} batas ${num(lim, 2)} ${unit}` });
      }
    }
    return msgs;
  }
  function paintBanner() {
    const msgs = bannerMessages(), key = msgs.map((m) => m.key).join('|'), b = $('#banner');
    if (!msgs.length || key === dismissedKey) { b.className = 'banner'; return; }
    b.className = 'banner show' + (msgs.some((m) => m.bad) ? ' bad' : '');
    $('#banner-text').innerHTML = msgs.map((m) => esc(m.text)).join('<br>');
  }

  function paintChart() {
    const cut = nowS() - WINDOW_S;
    for (const t of raw.keys()) if (t < cut - 60) raw.delete(t);
    const pts = [...raw.values()].filter((r) => r.ts >= cut).sort((a, b) => a.ts - b.ts).map((r) => calibrate(r, settings));
    const xMin = cut * 1000, xMax = (nowS() + 2) * 1000;

    chartV.data.datasets[0].data = toSeries(pts, 'v', LINE_GAP_S);
    chartV.options.scales.x.min = xMin; chartV.options.scales.x.max = xMax;
    if (devInfo) chartV.options.scales.y.suggestedMax = devInfo.v_rated;
    chartV.update('none');

    chartI.data.datasets[0].data = toSeries(pts, 'i', LINE_GAP_S);
    chartI.options.scales.x.min = xMin; chartI.options.scales.x.max = xMax;
    if (devInfo) chartI.options.scales.y.suggestedMax = devInfo.i_rated;
    chartI.update('none');

    if (liveLoaded) {
      $('#chart-v-empty').hidden = pts.length > 0;
      $('#chart-i-empty').hidden = pts.length > 0;
    }
  }

  function renderAdminOverview(devices) {
    const box = $('#admin-overview');
    if (!isAdmin || !box) return;
    box.hidden = false;
    box.innerHTML = devices.map((d) => {
      const st = deviceState(statusOf(d.live));
      const cal = d.live ? calibrate({ ts: d.live.t, seq: d.live.seq, v: d.live.v, i: d.live.i, p: d.live.p, e: d.live.e }, withDefaults(d.settings)) : null;
      return `<button type="button" class="ov-card${d.id === DEVICE ? ' active' : ''}" data-ov-dev="${esc(d.id)}">`
        + `<div class="ov-top"><b>${esc(d.owner_name)}</b><span class="pill ${st === 'on' ? 'on' : 'off'}">${st === 'on' ? 'Online' : st === 'off' ? 'Offline' : 'Kosong'}</span></div>`
        + `<div class="ov-spec">${esc(d.label)} · ${d.v_rated} V / ${d.i_rated} A (${d.p_rated} W)</div>`
        + `<div class="ov-vals"><span>${cal ? num(cal.v, 2) + ' V' : '– V'}</span><span>${cal ? num(cal.i, 2) + ' A' : '– A'}</span><span>${cal ? num(cal.p, 1) + ' W' : '– W'}</span></div>`
        + `</button>`;
    }).join('');
    box.querySelectorAll('[data-ov-dev]').forEach((b) => {
      b.onclick = () => {
        if (b.dataset.ovDev === DEVICE) return;
        DEVICE = b.dataset.ovDev;
        localStorage.setItem('ek_device', DEVICE);
        resetAndFetch();
      };
    });
  }

  const paintAll = () => { paintCards(); paintStatus(); paintBanner(); paintChart(); };

  let fetchSeq = 0;
  async function pullLive() {
    const seq = ++fetchSeq;
    try {
      const reqs = [apiGet(`/api/live?device=${encodeURIComponent(DEVICE)}`)];
      if (isAdmin) reqs.push(apiGet('/api/devices'));
      const [res, devRes] = await Promise.all(reqs);
      if (seq !== fetchSeq) return;
      syncClock(res.serverTimeMs);
      devInfo = res.device;
      settings = withDefaults(res.settings);
      live = res.live;
      liveLoaded = true;
      raw = new Map();
      for (const r of res.recentReadings || []) raw.set(r.ts, r);
      renderAlerts(res.alerts || [], $('#alerts'));
      if (devRes?.devices) {
        DEVICE_LIST = devRes.devices;
        renderAdminOverview(DEVICE_LIST);
      } else {
        DEVICE_LIST = DEVICE_LIST.map((d) => (d.id === devInfo.id ? devInfo : d));
      }
      repaintDeviceBtn();
      $('#conn').textContent = '';
      paintAll();
    } catch (e) {
      if (e.status === 401) { location.reload(); return; }
      $('#conn').textContent = '· gagal terhubung ke Cloudflare, mencoba lagi...';
    }
  }

  function resetAndFetch() {
    live = null; liveLoaded = false; settings = withDefaults(); dismissedKey = null;
    raw = new Map(); devInfo = currentDeviceMeta();
    renderAlerts([], $('#alerts'));
    if (isAdmin && DEVICE_LIST.length) renderAdminOverview(DEVICE_LIST);
    repaintDeviceBtn();
    paintAll();
    pullLive();
  }

  $('#banner-close').onclick = () => { dismissedKey = bannerMessages().map((m) => m.key).join('|'); paintBanner(); };
  document.querySelectorAll('[data-dl]').forEach((b) => {
    b.onclick = () => {
      const k = b.dataset.dl, t1 = Math.floor(nowS()), t0 = t1 - WINDOW_S;
      downloadChartPng(k === 'v' ? chartV : chartI, CHART_TITLE[k], `${deviceLabel(devInfo)} · ${wib(t0)} s.d. ${wib(t1)} WIB`,
        `grafik-${CHART_FILE[k]}_${fileName(DEVICE, t0, t1, 'png')}`);
    };
  });
  setInterval(() => {
    paintCards(); paintStatus(); paintBanner(); paintChart();
  }, 1000);
  setInterval(() => {
    if (!document.hidden) pullLive();
  }, POLL_MS);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) pullLive();
  });

  repaintDeviceBtn = await initDevicePicker(resetAndFetch);
  resetAndFetch();
}

// =====================================================================
// Halaman: riwayat + export
// =====================================================================
async function pageHistory() {
  const chartV = makeChart($('#chart-v'), { kind: 'v' });
  const chartI = makeChart($('#chart-i'), { kind: 'i', withR: true });
  let repaintDeviceBtn = () => {};
  const from = $('#from'), to = $('#to');
  const now = Math.floor(nowS());
  from.value = qs.get('from') || toInputValue(now - 3600);
  to.value = qs.get('to') || toInputValue(now + 60);

  function setQuick(kind) {
    const n = Math.floor(nowS());
    const midnight = dayStart(n);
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

  function range() {
    const n = Math.floor(nowS());
    const a = parseWibLocal(from.value) ?? n - 3600, b = parseWibLocal(to.value) ?? n + 60;
    return a <= b ? { from: a, to: b } : { from: b, to: a };
  }

  async function load() {
    const { from: f, to: t } = range();
    const devInfo = currentDeviceMeta();
    $('#history-sub').textContent = devInfo
      ? `${devInfo.label} · ${devInfo.owner_name} (${devInfo.v_rated} V / ${devInfo.i_rated} A) — pilih rentang waktu lalu export datanya.`
      : 'Pilih rentang waktu, lihat ringkasan sesi uji, lalu export datanya.';
    $('#info').textContent = 'Memuat...';
    $('#fatal').textContent = '';

    const res = await apiGet(`/api/history?device=${encodeURIComponent(DEVICE)}&from=${f}&to=${t}&mode=auto`);
    const useAgg = res.mode === 'agg1m';
    const settings = withDefaults(res.settings);
    const points = (res.points || []).map((r) => calibrate(r, settings));
    const s = summarize(points);
    const { points: cp, bucket } = bucketize(points, f, t);
    const gap = useAgg ? Math.max(180, bucket * 3) : Math.max(LINE_GAP_S, (bucket || 2) * 3);
    chartV.data.datasets[0].data = toSeries(cp, 'v', gap);
    chartV.options.scales.x.min = f * 1000; chartV.options.scales.x.max = t * 1000;
    chartV.update('none');

    chartI.data.datasets[0].data = toSeries(cp, 'i', gap);
    chartI.data.datasets[1].data = toSeries(cp, 'r', gap);
    chartI.options.scales.x.min = f * 1000; chartI.options.scales.x.max = t * 1000;
    chartI.update('none');

    $('#chart-v-empty').hidden = points.length > 0;
    $('#chart-i-empty').hidden = points.length > 0;

    $('#info').textContent = s.n
      ? `${s.n.toLocaleString('id-ID')} data`
        + (useAgg ? ' · grafik, ringkasan, dan tabel memakai rata-rata per menit (export berisi semua data mentah)'
          : bucket ? ` · grafik dirata-rata per ${bucket} detik (export berisi semua data)` : '')
      : 'Tidak ada data di rentang ini.';
    const dur = s.n ? `${Math.floor(s.duration_s / 3600)} j ${Math.floor((s.duration_s % 3600) / 60)} m ${s.duration_s % 60} d` : '–';
    $('#summary').innerHTML = [
      ['Durasi', dur], ['Tegangan rata-rata', `${num(s.v_avg, 2)} V`], ['Arus rata-rata', `${num(s.i_avg, 2)} A`], ['Daya rata-rata', `${num(s.p_avg, 1)} W`],
      ['Tegangan min–maks', s.n ? `${num(s.v_min, 2)}–${num(s.v_max, 2)} V` : '–'], ['Arus min–maks', s.n ? `${num(s.i_min, 2)}–${num(s.i_max, 2)} A` : '–'],
      ['Energi (integrasi daya)', `${num(s.e_integrated_wh, 2)} Wh`], ['Energi (penghitung PZEM)', s.n ? `${num(s.e_pzem_wh, 0)} Wh` : '–'],
    ].map(([k, v]) => `<div><span>${k}</span><b>${v}</b></div>`).join('');

    const direct = s.n ? s.n - s.n_buffered : 0;
    $('#seg').innerHTML = s.n
      ? `<div class="seg-bar"><i style="flex:${direct}"></i>${s.n_buffered ? `<i class="hatch" style="flex:${s.n_buffered}"></i>` : ''}</div>`
        + `<div class="seg-legend"><span><i></i>Langsung terkirim · ${direct.toLocaleString('id-ID')}</span>`
        + `<span><i class="hatch"></i>Dikirim ulang dari buffer · ${s.n_buffered.toLocaleString('id-ID')}</span></div>`
      : '';

    const rows2 = [...points].reverse().slice(0, 2000);
    $('#rows').innerHTML = rows2.length ? rows2.map((p) => `<tr class="${p.buffered ? 'buf' : ''}"><td>${fmtDateTime(p.ts)}</td><td>${num(p.v, 2)}</td><td>${num(p.i, 2)}</td><td>${num(p.p, 1)}</td><td>${num(p.e, 0)}</td><td>${num(p.r, 1)}</td><td>${num(p.v_raw, 2)}</td><td>${num(p.i_raw, 2)}</td></tr>`).join('')
      : '<tr><td colspan="8" class="empty-cell"><img src="/img/menunggu-data.svg" alt=""><span class="empty">Tidak ada data di rentang ini.</span></td></tr>';
    $('#rows-note').textContent = useAgg
      ? 'Tabel menampilkan rata-rata per menit. Baris berwarna koral = menit yang berisi data dari buffer ESP32.'
      : points.length > 2000 ? 'Tabel menampilkan 2.000 baris terbaru; gunakan export untuk data lengkap.'
        : 'Baris berwarna koral = data yang dikirim ulang dari buffer ESP32 setelah WiFi putus.';
  }

  async function doExport(kind, btn) {
    if (btn.classList.contains('busy')) return;
    const { from: f, to: t } = range();
    const label = btn.lastChild.nodeValue;
    const say = (txt) => { btn.lastChild.nodeValue = txt; };
    btn.classList.add('busy');
    try {
      say('Mengunduh...');
      const res = await apiGet(`/api/history?device=${encodeURIComponent(DEVICE)}&from=${f}&to=${t}&mode=raw`);
      const settings = withDefaults(res.settings);
      const points = (res.points || []).map((r) => calibrate(r, settings));
      if (!points.length) { $('#info').textContent = 'Tidak ada data untuk diexport di rentang ini.'; return; }
      if (kind === 'csv') exportCsv(points, DEVICE, f, t);
      else { say('Menyusun Excel...'); await exportXlsx(points, summarize(points), settings, res.device, f, t); }
    } catch (e) {
      $('#fatal').textContent = 'Export gagal: ' + e.message;
    } finally {
      say(label); btn.classList.remove('busy');
    }
  }
  document.querySelectorAll('[data-dl]').forEach((b) => {
    b.onclick = () => {
      const k = b.dataset.dl, { from: f, to: t } = range();
      downloadChartPng(k === 'v' ? chartV : chartI, CHART_TITLE[k], `${deviceLabel(currentDeviceMeta())} · ${wib(f)} s.d. ${wib(t)} WIB`,
        `grafik-${CHART_FILE[k]}_${fileName(DEVICE, f, t, 'png')}`);
    };
  });
  $('#csv').onclick = (ev) => { ev.preventDefault(); doExport('csv', ev.currentTarget); };
  $('#xlsx').onclick = (ev) => { ev.preventDefault(); doExport('xlsx', ev.currentTarget); };
  $('#show').onclick = () => { markChip(null); load().catch(showFatal); };

  repaintDeviceBtn = await initDevicePicker(() => { repaintDeviceBtn(); load().catch(showFatal); });
  await load();
}

// =====================================================================
// Halaman: pengaturan (kalibrasi, ambang batas, & panel admin)
// =====================================================================
async function pageSettings() {
  const F = ['v_gain', 'v_offset', 'i_gain', 'i_offset', 'v_min', 'v_max', 'i_min', 'i_max'];
  let live = null, devInfo = currentDeviceMeta();
  let repaintDeviceBtn = () => {};
  const isAdmin = CURRENT_USER?.role === 'admin';
  const say = (el, text, ok) => { el.textContent = text; el.className = 'msg ' + (ok ? 'ok' : 'err'); };

  function paintLive() {
    $('#live').textContent = live
      ? `Pembacaan terakhir (mentah): ${num(live.v, 2)} V, ${num(live.i, 2)} A · ${fmtTime(live.t)} WIB`
      : 'Belum ada pembacaan dari alat.';
    const fw = live?.fw || '';
    $('#who').textContent = devInfo
      ? `Unit: ${devInfo.label} · ${devInfo.owner_name} (Kapasitas ${devInfo.v_rated} V / ${devInfo.i_rated} A · Shunt ${devInfo.shunt_a} A)`
        + (fw ? ` · Firmware ${fw}` : '')
        + (fw.includes('kal-alat') ? ' — alat sudah mengalibrasi sendiri, jadi isi gain 1 dan offset 0 di sini.' : '')
      : '';
    $('#limit-hint').textContent = devInfo
      ? `Rekomendasi batas aman unit ${devInfo.owner_name}: V maks ${round(devInfo.v_rated * 1.03, 1)} V, I maks ${round(devInfo.i_rated * 1.05, 1)} A.`
      : 'Kalau nilai keluar dari batas, muncul banner di dashboard dan tercatat di daftar notifikasi.';
  }

  async function loadDevice(fillForm = true) {
    const res = await apiGet(`/api/live?device=${encodeURIComponent(DEVICE)}`);
    devInfo = res.device;
    live = res.live;
    paintLive();
    if (fillForm) {
      const s = withDefaults(res.settings);
      for (const k of F) $('#' + k).value = s[k] == null ? '' : s[k];
    }
    repaintDeviceBtn();
  }

  $('#fill-rated').onclick = () => {
    if (!devInfo) return;
    $('#v_min').value = 0;
    $('#v_max').value = round(devInfo.v_rated * 1.03, 1);
    $('#i_min').value = 0;
    $('#i_max').value = round(devInfo.i_rated * 1.05, 1);
    say($('#save-msg'), `Batas aman standar ${devInfo.v_rated}V/${devInfo.i_rated}A diisi. Klik Simpan untuk menerapkan.`, true);
  };

  for (const k of ['v', 'i']) {
    $(`#calc_${k}`).onclick = () => {
      const refVal = parseFloat($(`#ref_${k}`).value.replace(',', '.'));
      const raw = live ? live[k] : NaN;
      const out = $(`#calc_${k}_msg`);
      if (!(refVal > 0) || !(raw > 0)) { say(out, 'Isi nilai multimeter dan pastikan alat sedang mengirim data.', false); return; }
      const g = Math.round((refVal / raw) * 10000) / 10000;
      $(`#${k}_gain`).value = g; $(`#${k}_offset`).value = 0;
      say(out, `Gain ${g} (selisih ${((g - 1) * 100).toFixed(2)}%). Klik Simpan untuk menerapkan.`, true);
    };
  }

  $('#save').onclick = async (ev) => {
    ev.preventDefault();
    const out = {}, msg = $('#save-msg');
    for (const k of F) {
      const txt = $('#' + k).value.trim().replace(',', '.');
      if (txt === '') {
        if (k.endsWith('gain')) out[k] = 1;
        else if (k.endsWith('offset')) out[k] = 0;
        else out[k] = null;
        continue;
      }
      const x = Number(txt);
      if (!Number.isFinite(x)) return say(msg, `${k} harus angka`, false);
      if (k.endsWith('gain') && (x <= 0 || x > 10)) return say(msg, `${k} harus di antara 0 dan 10`, false);
      out[k] = x;
    }
    try {
      await apiPut(`/api/settings?device=${encodeURIComponent(DEVICE)}`, out);
      say(msg, 'Tersimpan di D1. ESP32 memakai nilai baru pada kiriman berikutnya (≤ 10 detik).', true);
    } catch (e) { say(msg, e.message, false); }
  };

  let armed = false;
  $('#clear').onclick = async () => {
    const b = $('#clear span'), msg = $('#clear-msg');
    if (!armed) { armed = true; b.textContent = 'Klik sekali lagi untuk menghapus SEMUA data alat ini'; setTimeout(() => { armed = false; b.textContent = 'Hapus semua data alat ini'; }, 5000); return; }
    armed = false; b.textContent = 'Hapus semua data alat ini';
    try {
      await apiDelete(`/api/data?device=${encodeURIComponent(DEVICE)}`);
      live = null;
      paintLive();
      say(msg, 'Semua data dan riwayat alat ini telah dihapus dari D1.', true);
    } catch (e) { say(msg, e.message, false); }
  };

  // ---------- Panel Admin: Manajemen User & Rotasi Token ----------
  async function initAdminPanel() {
    if (!isAdmin) return;
    $('#admin-panel').hidden = false;

    const devLabel = (id) => {
      const d = DEVICE_LIST.find((x) => x.id === id);
      return d ? `${d.label} (${d.owner_name})` : (id || 'Semua unit');
    };

    async function loadUsers() {
      const res = await apiGet('/api/admin/users');
      const users = res.users || [];
      $('#users-rows').innerHTML = users.map((u) => `<tr>
        <td><b>${esc(u.username)}</b></td>
        <td>${esc(u.display_name)}</td>
        <td><span class="tag${u.role === 'admin' ? ' blue' : ''}">${esc(u.role)}</span></td>
        <td>${esc(devLabel(u.device_id))}</td>
        <td>${u.active ? 'Aktif' : 'Nonaktif'}</td>
        <td style="display:flex;gap:6px;justify-content:flex-end">
          <button type="button" class="ghost btn-xs" data-act="pw" data-id="${esc(u.id)}" data-name="${esc(u.username)}">Reset PW</button>
          ${u.id !== CURRENT_USER.id ? `<button type="button" class="ghost btn-xs" data-act="toggle" data-id="${esc(u.id)}" data-active="${u.active}">${u.active ? 'Nonaktifkan' : 'Aktifkan'}</button>` : ''}
          ${u.id !== CURRENT_USER.id ? `<button type="button" class="danger btn-xs" data-act="del" data-id="${esc(u.id)}" data-name="${esc(u.username)}">Hapus</button>` : ''}
        </td>
      </tr>`).join('');
    }

    $('#users-rows').onclick = async (ev) => {
      const btn = ev.target.closest('button[data-act]');
      if (!btn) return;
      const { act, id, name, active } = btn.dataset;
      const msg = $('#nu_msg');
      try {
        if (act === 'pw') {
          const pw = prompt(`Masukkan password baru untuk ${name} (minimal 6 karakter):`);
          if (!pw) return;
          await apiPatch(`/api/admin/users/${encodeURIComponent(id)}`, { password: pw });
          say(msg, `Password ${name} berhasil diperbarui.`, true);
        } else if (act === 'toggle') {
          await apiPatch(`/api/admin/users/${encodeURIComponent(id)}`, { active: active !== '1' });
          say(msg, 'Status akun diperbarui.', true);
          await loadUsers();
        } else if (act === 'del') {
          if (!confirm(`Hapus akun ${name}?`)) return;
          await apiDelete(`/api/admin/users/${encodeURIComponent(id)}`);
          say(msg, `Akun ${name} dihapus.`, true);
          await loadUsers();
        }
      } catch (e) { say(msg, e.message, false); }
    };

    $('#nu_add').onclick = async () => {
      const msg = $('#nu_msg');
      const [role, devId] = $('#nu_role_dev').value.split(':');
      try {
        await apiPost('/api/admin/users', {
          username: $('#nu_user').value.trim(),
          display_name: $('#nu_name').value.trim(),
          password: $('#nu_pass').value,
          role,
          device_id: devId || null,
        });
        $('#nu_user').value = ''; $('#nu_name').value = ''; $('#nu_pass').value = '';
        say(msg, 'User baru berhasil ditambahkan.', true);
        await loadUsers();
      } catch (e) { say(msg, e.message, false); }
    };

    $('#token-grid').innerHTML = DEVICE_LIST.map((d) => `<div class="token-card">
      <div><b>${esc(d.label)} · ${esc(d.owner_name)}</b><small>${d.v_rated}V / ${d.i_rated}A · ID: <code>${esc(d.id)}</code></small></div>
      <button type="button" class="ghost sm" data-rot="${esc(d.id)}">Buat / Ganti Token ESP32</button>
    </div>`).join('');

    $('#token-grid').onclick = async (ev) => {
      const btn = ev.target.closest('button[data-rot]');
      if (!btn) return;
      const id = btn.dataset.rot;
      if (!confirm(`Buat token baru untuk ${id}? Token lama di ESP32 akan langsung tidak berlaku.`)) return;
      try {
        const res = await apiPost(`/api/admin/devices/${encodeURIComponent(id)}/rotate-token`);
        const box = $('#token-result');
        box.hidden = false;
        box.innerHTML = `<b>Token baru untuk ${esc(res.device_id)}:</b><br><code>${esc(res.token)}</code><br><small>Salin token ini ke <code>DEVICE_TOKEN</code> di <code>firmware/rectifier_daq/config.h</code> (hanya tampil sekali).</small>`;
      } catch (e) { alert(e.message); }
    };

    await loadUsers();
  }

  repaintDeviceBtn = await initDevicePicker(() => loadDevice(true).catch(showFatal));
  await loadDevice(true);
  await initAdminPanel();
  setInterval(() => {
    if (!document.hidden) loadDevice(false).catch(() => {});
  }, POLL_MS);
}

// =====================================================================
// Gerbang Login & Mulai
// =====================================================================
function renderAuthGate(needsBootstrap) {
  const host = $('#auth-host');
  host.hidden = false;
  $('#app-main').hidden = true;
  $('#top-right').hidden = true;

  host.innerHTML = `<section class="card split" style="max-width:860px;margin:28px auto">
    <div>
      <div class="card-head">
        <div>
          <h2>${needsBootstrap ? 'Setup Admin Pertama Kali' : 'Masuk ke Monitoring DC Rectifier'}</h2>
          <p>${needsBootstrap
            ? 'Database belum memiliki user. Buat akun Admin pertama untuk mengelola alat dan akun Moeez, Rachmad, & Zain Adita.'
            : 'Setiap user hanya dapat memantau DC supply miliknya. Akun Admin dapat memantau semua unit.'}</p>
        </div>
      </div>
      <form class="stack" id="auth-form" style="gap:10px;margin-top:8px">
        <input type="text" id="login_user" placeholder="${needsBootstrap ? 'Username admin (mis. admin)' : 'Username (mis. moeez / rachmad / zain / admin)'}" autocomplete="username" required>
        <input type="password" id="login_pass" placeholder="Password${needsBootstrap ? ' (minimal 6 karakter)' : ''}" autocomplete="current-password" required>
        <div class="row" style="margin-top:4px">
          <button type="submit" id="login_submit"><svg class="ic"><use href="/img/ikon.svg#lock"/></svg>${needsBootstrap ? 'Buat Akun Admin & Masuk' : 'Masuk'}</button>
          <span id="login_msg" class="msg"></span>
        </div>
      </form>
    </div>
    <div class="illus-panel"><img src="/img/login.svg" alt="Ilustrasi gembok dan perisai"></div>
  </section>`;

  $('#auth-form').onsubmit = async (ev) => {
    ev.preventDefault();
    const msg = $('#login_msg');
    const btn = $('#login_submit');
    msg.textContent = '';
    btn.disabled = true;
    try {
      const endpoint = needsBootstrap ? '/api/auth/bootstrap' : '/api/auth/login';
      await apiPost(endpoint, {
        username: $('#login_user').value.trim(),
        password: $('#login_pass').value,
      });
      location.reload();
    } catch (e) {
      msg.textContent = e.message;
      msg.className = 'msg err';
      btn.disabled = false;
    }
  };
}

function showFatal(e) {
  console.error(e);
  const el = $('#fatal');
  if (el) el.textContent = 'Gagal memuat: ' + (e && e.message ? e.message : e);
}

async function start() {
  const page = document.body.dataset.page;
  document.querySelectorAll('header nav a').forEach((a) => a.classList.toggle('on', a.dataset.page === page));

  let me;
  try {
    me = await apiGet('/api/auth/me');
  } catch (e) {
    $('#auth-host').hidden = false;
    $('#auth-host').innerHTML = `<div class="card"><p class="msg err">Gagal terhubung ke Cloudflare Worker API: ${esc(e.message)}</p></div>`;
    return;
  }

  syncClock(me.serverTimeMs);
  if (!me.user) {
    renderAuthGate(Boolean(me.needsBootstrap));
    return;
  }

  CURRENT_USER = me.user;
  DEVICE_LIST = me.devices || [];

  $('#auth-host').hidden = true;
  $('#app-main').hidden = false;
  $('#top-right').hidden = false;

  const badge = $('#user-badge');
  badge.textContent = CURRENT_USER.role === 'admin' ? `${CURRENT_USER.display_name} · Admin` : CURRENT_USER.display_name;
  badge.classList.toggle('admin', CURRENT_USER.role === 'admin');
  $('#top-logout').onclick = async () => {
    await apiPost('/api/auth/logout').catch(() => {});
    location.reload();
  };

  const run = { dashboard: pageDashboard, history: pageHistory, settings: pageSettings }[page];
  if (run) run().catch(showFatal);
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
else start();
