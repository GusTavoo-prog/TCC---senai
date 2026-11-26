@echo off
setlocal
cd /d "%~dp0"

if /i "%~1"=="--servidor" goto servidor

where node >nul 2>&1
if errorlevel 1 (
    echo Node.js nao foi encontrado. Instale o Node.js e tente novamente.
    pause
    exit /b 1
)

set "URL=http://127.0.0.1:8000/"
powershell -NoProfile -Command "try { if ((Invoke-WebRequest -UseBasicParsing -TimeoutSec 2 'http://127.0.0.1:8000/api/me').StatusCode -eq 200) { exit 0 } } catch {}; exit 1" >nul 2>&1
if not errorlevel 1 goto abrir

start "Recebe Certo - Servidor" "%ComSpec%" /k ""%~f0" --servidor"

for /l %%i in (1,1,120) do (
    powershell -NoProfile -Command "try { if ((Invoke-WebRequest -UseBasicParsing -TimeoutSec 2 'http://127.0.0.1:8000/api/me').StatusCode -eq 200) { exit 0 } } catch {}; exit 1" >nul 2>&1
    if not errorlevel 1 goto abrir
    timeout /t 1 /nobreak >nul
)

echo O servidor nao respondeu. Confira a janela "Recebe Certo - Servidor".
pause
exit /b 1

:abrir
start "" "%URL%"
exit /b 0

:servidor
node "%~dp0server.js"
if errorlevel 1 pause

:end
endlocal
