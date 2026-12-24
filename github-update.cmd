@echo off
chcp 65001 >nul
rem Обновить репозиторий Lumo на GitHub текущим состоянием этой папки (как в ROSHIQ).
rem Лишнее (node_modules, dist, native\bin, логи) не загружается — см. .gitignore.
cd /d "%~dp0"
set REPO=https://Baramobatare-hash@github.com/Baramobatare-hash/lumo.git
set LOG=%~dp0github-update.log
echo === %date% %time% === > "%LOG%"

where git >nul 2>&1 || (echo Git не найден. Установите Git: https://git-scm.com & echo git not found >> "%LOG%" & pause & exit /b 1)

set FIRST=
if not exist ".git" (
  git init >> "%LOG%" 2>&1
  git symbolic-ref HEAD refs/heads/main >> "%LOG%" 2>&1
  set FIRST=1
)
git remote get-url origin >nul 2>&1 && git remote set-url origin %REPO% || git remote add origin %REPO%

git config user.name >nul 2>&1 || git config user.name "Baramobatare-hash"
git config user.email >nul 2>&1 || git config user.email "Baramobatare-hash@users.noreply.github.com"

rem Первый запуск в этой папке: на GitHub уже есть история. Встаём на неё, не трогая файлы здесь,
rem чтобы следующий коммит лёг поверх неё, а не рядом.
if defined FIRST (
  echo Первый запуск: подключаюсь к истории на GitHub...
  git fetch origin main >> "%LOG%" 2>&1
  git rev-parse --verify -q origin/main >nul 2>&1 && git reset -q origin/main >> "%LOG%" 2>&1
)

rem Сценарий сборки релиза лежит в tools\workflow — кладём его туда, где его ищет GitHub Actions
if not exist ".github\workflows" mkdir ".github\workflows"
copy /y "tools\workflow\release.yml" ".github\workflows\release.yml" >nul

rem Файлы эфира и клипов, убранные в 1.11 (прежний код остался в истории git)
for %%f in (outputs.js overlay-preload.js src\studio.js docs\img\screen-studio.png docs\img\screen-edit.png) do if exist "%%f" del /q "%%f"

git add -A >> "%LOG%" 2>&1
set MSG=%~1
if "%MSG%"=="" set MSG=Lumo update %date%
git diff --cached --quiet || git commit -m "%MSG%" >> "%LOG%" 2>&1

echo Получаю текущее состояние GitHub...
git fetch origin main >> "%LOG%" 2>&1
git rev-parse --verify -q origin/main >nul 2>&1 || goto push
git merge --no-edit origin/main >> "%LOG%" 2>&1
if errorlevel 1 (
  git merge --abort >> "%LOG%" 2>&1
  echo ОШИБКА: изменения здесь и на GitHub затрагивают одни и те же строки. Подробности в github-update.log
  echo MERGE CONFLICT >> "%LOG%"
  pause
  exit /b 1
)

:push
echo Загружаю на GitHub (если откроется окно входа — войдите)...
git push -u origin main >> "%LOG%" 2>&1
if errorlevel 1 (
  echo ОШИБКА: не удалось загрузить. Подробности в github-update.log
  echo PUSH FAILED >> "%LOG%"
) else (
  echo Готово: https://github.com/Baramobatare-hash/lumo
  echo PUSH OK >> "%LOG%"
)
pause
