@echo off
setlocal
set "ROOT=%~dp0"
set "API_DIR=%ROOT%teach-me-back-api"
set "WEB_DIR=%ROOT%teach-me-back"
start "Teach Me Back API (:4000)" /D "%API_DIR%" cmd /k cargo run
start "Teach Me Back Web (:3000)" /D "%WEB_DIR%" cmd /k npm run dev
timeout /t 4 /nobreak >nul
start "" "http://localhost:3000"
endlocal
