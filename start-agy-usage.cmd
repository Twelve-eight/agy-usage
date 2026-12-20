@echo off
setlocal
cd /d "%~dp0"
echo Starting Antigravity Usage Dashboard at http://127.0.0.1:3439 ...
start "" http://127.0.0.1:3439
node server.mjs --port 3439
pause
