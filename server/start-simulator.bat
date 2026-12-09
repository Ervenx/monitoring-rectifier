@echo off
REM Simulator ESP32 untuk uji web tanpa hardware
cd /d "%~dp0"
node ..\tools\simulator-mqtt.js %*
pause
