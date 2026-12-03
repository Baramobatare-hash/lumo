@echo off
rem Быстрый запуск без установки (для проверки и разработки)
chcp 65001 >nul
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js не найден. Скачай LTS-версию с https://nodejs.org и запусти этот файл снова.
  pause
  exit /b 1
)
if not exist node_modules (
  echo Первый запуск: устанавливаю зависимости...
  call npm install --no-audit --no-fund
  if errorlevel 1 ( pause & exit /b 1 )
)
if not exist native\bin\LumoAudio.exe (
  where dotnet >nul 2>nul
  if not errorlevel 1 (
    echo Собираю аудиомодуль LumoAudio.exe...
    dotnet publish native\LumoAudio\LumoAudio.csproj -c Release -r win-x64 --self-contained true -p:PublishSingleFile=true -p:IncludeNativeLibrariesForSelfExtract=true -p:EnableCompressionInSingleFile=true -p:DebugType=none -o native\bin
  ) else (
    echo .NET SDK не найден — звук будет работать в обычном режиме.
  )
)
call npm start
