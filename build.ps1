<#
  Lumo — сборка аудиомодуля, упаковка программы и установщик (как у ROSHIQ).
  Запуск:  build.cmd  (двойной клик)  или  powershell -ExecutionPolicy Bypass -File .\build.ps1
  Результат в папке dist:
    Lumo-Setup-<версия>.exe     установщик (Inno Setup)
    Lumo-Portable-<версия>.zip  переносная версия без установки
#>
$ErrorActionPreference = 'Continue'  # ошибки отслеживаются по $LASTEXITCODE
Set-Location -Path $PSScriptRoot
$env:DOTNET_CLI_UI_LANGUAGE = 'en'
$env:DOTNET_CLI_TELEMETRY_OPTOUT = '1'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$log = Join-Path $PSScriptRoot 'build.log'
"=== Lumo build $(Get-Date -Format s) ===" | Out-File $log -Encoding utf8

function Step($name, [scriptblock]$action) {
    Write-Host ""
    Write-Host "==> $name" -ForegroundColor Magenta
    "==> $name" | Out-File $log -Append -Encoding utf8
    & $action 2>&1 | Tee-Object -FilePath $log -Append
    if ($LASTEXITCODE -ne 0) {
        Write-Host "ОШИБКА на шаге: $name (подробности в build.log)" -ForegroundColor Red
        exit $LASTEXITCODE
    }
}

# 1. Node.js и .NET SDK
if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
    Write-Host "Node.js не найден. Установите LTS-версию: https://nodejs.org" -ForegroundColor Red
    exit 1
}
Write-Host "Node: $(node --version)"
if (-not (Get-Command dotnet -ErrorAction SilentlyContinue)) {
    Write-Host ".NET SDK не найден. Установите .NET 8 SDK: https://dotnet.microsoft.com/download/dotnet/8.0" -ForegroundColor Red
    exit 1
}
$sdks = & dotnet --list-sdks
if (-not ($sdks | Where-Object { $_ -match '^(8|9|10|11)\.' })) {
    Write-Host "Нужен .NET SDK 8.0 или новее. Найдено:`n$sdks" -ForegroundColor Red
    exit 1
}
Write-Host "SDK: $(($sdks | Select-Object -Last 1))"

# Версия берётся из package.json — менять её нужно только там
$version = (Get-Content (Join-Path $PSScriptRoot 'package.json') -Raw -Encoding UTF8 | ConvertFrom-Json).version
if (-not $version) { Write-Host "Не найдена version в package.json" -ForegroundColor Red; exit 1 }
Write-Host "Версия: $version"

# 2. Зависимости
Step "Установка зависимостей (npm)" { npm.cmd install --no-audit --no-fund }

# 3. Аудиомодуль (WASAPI, автономный EXE — .NET у пользователя не нужен)
$nativeOut = Join-Path $PSScriptRoot 'native\bin'
if (Test-Path $nativeOut) { Remove-Item $nativeOut -Recurse -Force }
Step "Аудиомодуль LumoAudio.exe" {
    dotnet publish native/LumoAudio/LumoAudio.csproj -c Release -r win-x64 --self-contained true `
        -p:PublishSingleFile=true -p:IncludeNativeLibrariesForSelfExtract=true -p:EnableCompressionInSingleFile=true `
        -p:DebugType=none -o $nativeOut
}
Step "Виртуальный геймпад LumoPad.exe" {
    dotnet publish native/LumoPad/LumoPad.csproj -c Release -r win-x64 --self-contained true `
        -p:PublishSingleFile=true -p:IncludeNativeLibrariesForSelfExtract=true -p:EnableCompressionInSingleFile=true `
        -p:DebugType=none -o $nativeOut
}

Step "Модуль ускорения генерации кадров LumoFlow.exe (NVIDIA)" {
    dotnet publish native/LumoFlow/LumoFlow.csproj -c Release -r win-x64 --self-contained true `
        -p:PublishSingleFile=true -p:IncludeNativeLibrariesForSelfExtract=true -p:EnableCompressionInSingleFile=true `
        -p:DebugType=none -o $nativeOut
}

# 4. Программа
$distRoot = Join-Path $PSScriptRoot 'dist'
$appDir = Join-Path $distRoot 'electron\Lumo-win32-x64'
Step "Упаковка программы (Electron)" { node tools/package.js }
Write-Host "Программа: $appDir\Lumo.exe" -ForegroundColor Green

# 5. Переносная версия (zip без установки)
$portable = Join-Path $distRoot "Lumo-Portable-$version.zip"
if (Test-Path $portable) { Remove-Item $portable -Force }
Compress-Archive -Path (Join-Path $appDir '*') -DestinationPath $portable
Write-Host "Переносная версия: $portable" -ForegroundColor Green

# 6. Установщик (Inno Setup 6/7, если установлен)
function Find-Iscc {
    $cmd = Get-Command ISCC.exe -ErrorAction SilentlyContinue
    if ($cmd) { return $cmd.Source }
    $candidates = @()
    foreach ($v in '7', '6') {
        $candidates += "${env:ProgramFiles(x86)}\Inno Setup $v\ISCC.exe", "$env:ProgramFiles\Inno Setup $v\ISCC.exe",
            "$env:LOCALAPPDATA\Programs\Inno Setup $v\ISCC.exe"
    }
    $keys = 'HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\Inno Setup*',
            'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\Inno Setup*',
            'HKCU:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\Inno Setup*'
    foreach ($k in $keys) {
        Get-ItemProperty $k -ErrorAction SilentlyContinue | ForEach-Object {
            if ($_.InstallLocation) { $candidates += (Join-Path $_.InstallLocation 'ISCC.exe') }
        }
    }
    foreach ($d in (Get-PSDrive -PSProvider FileSystem -ErrorAction SilentlyContinue)) {
        foreach ($v in '6', '7') { $candidates += (Join-Path $d.Root "Inno Setup $v\ISCC.exe") }
    }
    return ($candidates | Where-Object { $_ -and (Test-Path $_) } | Select-Object -First 1)
}

$iscc = Find-Iscc
$setup = Join-Path $distRoot "Lumo-Setup-$version.exe"
if ($iscc) {
    Write-Host "Inno Setup: $iscc"
    if (Test-Path $setup) { Remove-Item $setup -Force }
    Step "Установщик (Inno Setup)" { & $iscc "/DAppVersion=$version" "installer\Lumo.iss" }
    Write-Host "Установщик: $setup" -ForegroundColor Green
} else {
    Write-Host "Inno Setup не найден — установщик пропущен. Скачать: https://jrsoftware.org/isdl.php" -ForegroundColor Yellow
}

# 7. Контрольные суммы — по ним программа проверяет скачанное обновление
$sumsFile = Join-Path $distRoot 'SHA256SUMS.txt'
$sums = Get-ChildItem $distRoot -File |
    Where-Object { $_.Name -in @("Lumo-Setup-$version.exe", "Lumo-Portable-$version.zip") } |
    ForEach-Object { '{0}  {1}' -f (Get-FileHash $_.FullName -Algorithm SHA256).Hash.ToLowerInvariant(), $_.Name }
[IO.File]::WriteAllLines($sumsFile, [string[]]$sums)
Write-Host "Контрольные суммы: $sumsFile" -ForegroundColor Green

Write-Host ""
Write-Host "Готово!" -ForegroundColor Green
Get-ChildItem $distRoot -File | ForEach-Object { Write-Host ("  {0}  ({1:N1} МБ)" -f $_.Name, ($_.Length / 1MB)) }
