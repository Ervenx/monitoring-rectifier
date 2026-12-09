@echo off
REM Jalankan server monitoring (klik dua kali file ini)
cd /d "%~dp0"
if not exist .env copy .env.example .env
if not exist node_modules (
  echo Menginstal paket, butuh internet, sekali saja...
  call npm install
)
node src\index.js
pause
