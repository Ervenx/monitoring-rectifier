// Ringkasan sesi, export CSV, dan export Excel (.xlsx).
// Nilai di file sudah terkalibrasi dan waktunya WIB; nilai mentah PZEM ikut disertakan.
const ExcelJS = require('exceljs');
const { calibrate, wib, round, WIB_OFFSET_S } = require('./calc');

const MAX_GAP_S = 60;   // jeda lebih dari ini (alat mati/putus) tidak dihitung ke energi integrasi

function summarize(db, device, from, to) {
  const s = db.getSettings(device);
  let n = 0, t0 = null, t1 = null, sv = 0, si = 0, sp = 0, wh = 0, nBuf = 0;
  let vMin = Infinity, vMax = -Infinity, iMin = Infinity, iMax = -Infinity, eFirst = null, eLast = null;
  let prev = null;
  for (const row of db.iterate(device, from, to)) {
    const r = calibrate(row, s);
    n++; if (t0 == null) t0 = r.ts; t1 = r.ts;
    sv += r.v; si += r.i; sp += r.p;
    vMin = Math.min(vMin, r.v); vMax = Math.max(vMax, r.v);
    iMin = Math.min(iMin, r.i); iMax = Math.max(iMax, r.i);
    if (eFirst == null) eFirst = r.e; eLast = r.e;
    if (r.buffered) nBuf++;
    if (prev) {
      const dt = r.ts - prev.ts;
      if (dt > 0 && dt <= MAX_GAP_S) wh += ((prev.p + r.p) / 2) * dt / 3600;   // trapesium
    }
    prev = r;
  }
  if (!n) return { device, n: 0, from, to };
  return {
    device, n, from, to, t0, t1,
    duration_s: t1 - t0,
    v_avg: round(sv / n, 3), v_min: round(vMin, 2), v_max: round(vMax, 2),
    i_avg: round(si / n, 3), i_min: round(iMin, 2), i_max: round(iMax, 2),
    p_avg: round(sp / n, 2),
    e_pzem_wh: Math.max(0, eLast - eFirst),             // dari penghitung energi PZEM (resolusi 1 Wh)
    e_integrated_wh: round(wh, 3),         // dari integrasi daya terhadap waktu
    n_buffered: nBuf,
    settings: s,
  };
}

const HEAD = ['waktu_WIB', 'tegangan_V', 'arus_A', 'daya_W', 'energi_Wh', 'hambatan_Ohm',
  'v_mentah', 'i_mentah', 'p_mentah', 'e_mentah', 'dari_buffer', 'seq'];
const rowValues = (r) => [wib(r.ts), r.v, r.i, r.p, r.e, r.r, r.v_raw, r.i_raw, r.p_raw, r.e_raw, r.buffered ? 1 : 0, r.seq];

function fileName(device, from, to, ext) {
  const d = (t) => wib(t).slice(0, 16).replace(/[-: ]/g, '');
  return `${device}_${d(from)}-${d(to)}.${ext}`;
}

function sendCsv(res, db, device, from, to) {
  const s = db.getSettings(device);
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${fileName(device, from, to, 'csv')}"`);
  res.write('﻿' + HEAD.join(',') + '\r\n');     // BOM supaya Excel membaca UTF-8
  for (const row of db.iterate(device, from, to)) {
    res.write(rowValues(calibrate(row, s)).map((x) => (x == null ? '' : x)).join(',') + '\r\n');
  }
  res.end();
}

async function sendXlsx(res, db, device, from, to) {
  const sum = summarize(db, device, from, to);
  const s = db.getSettings(device);
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="${fileName(device, from, to, 'xlsx')}"`);

  const wb = new ExcelJS.stream.xlsx.WorkbookWriter({ stream: res, useStyles: true });
  wb.creator = 'Monitoring DC Rectifier';

  // Sheet 1: ringkasan
  const ws1 = wb.addWorksheet('Ringkasan');
  ws1.columns = [{ width: 34 }, { width: 26 }];
  const head = ws1.addRow(['Ringkasan sesi uji', '']); head.font = { bold: true, size: 14 }; head.commit();
  const lines = [
    ['ID alat', device],
    ['Rentang dipilih (WIB)', `${wib(from)} s.d. ${wib(to)}`],
    ['Jumlah data', sum.n],
  ];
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
  for (const l of lines) { const r = ws1.addRow(l); r.getCell(1).font = { bold: true }; r.commit(); }
  await ws1.commit();

  // Sheet 2: data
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
  hr.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1F4E79' } };
  hr.commit();
  for (const row of db.iterate(device, from, to)) {
    const r = calibrate(row, s);
    const v = rowValues(r); v[10] = r.buffered ? 'ya' : '';
    v[0] = new Date((r.ts + WIB_OFFSET_S) * 1000);   // tanggal Excel asli, tampil sebagai WIB
    ws.addRow(v).commit();
  }
  await ws.commit();
  await wb.commit();
}

module.exports = { summarize, sendCsv, sendXlsx };
