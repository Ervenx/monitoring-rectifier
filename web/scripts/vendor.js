// Menyalin pustaka pihak ketiga dari node_modules ke public/vendor supaya ikut di-hosting.
// Dijalankan otomatis oleh "npm run deploy" dan "npm run emulator".
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const out = path.join(root, 'public', 'vendor');
const nm = (...p) => path.join(root, 'node_modules', ...p);

const files = [
  [nm('chart.js', 'dist', 'chart.umd.js'), 'chart.umd.js'],
  [nm('chart.js', 'dist', 'chart.umd.js.map'), 'chart.umd.js.map'],
  [nm('exceljs', 'dist', 'exceljs.min.js'), 'exceljs.min.js'],
  [nm('@fontsource-variable', 'plus-jakarta-sans', 'index.css'), 'font/index.css'],
];
const fontFiles = nm('@fontsource-variable', 'plus-jakarta-sans', 'files');
for (const f of fs.readdirSync(fontFiles)) if (f.endsWith('.woff2')) files.push([path.join(fontFiles, f), `font/files/${f}`]);

for (const [src, dst] of files) {
  const target = path.join(out, dst);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.copyFileSync(src, target);
}
console.log(`vendor: ${files.length} file disalin ke public/vendor`);
