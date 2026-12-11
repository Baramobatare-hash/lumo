<p align="center">
  <img src="docs/img/banner.png" alt="Lumo — карта захвата и эфир на Twitch" width="100%">
</p>

<p align="center">
  <a href="https://baramobatare-hash.github.io/lumo/"><img src="https://img.shields.io/badge/сайт-lumo-8a7dff?style=for-the-badge" alt="Сайт"></a>
  <img src="https://img.shields.io/badge/Windows-10%20%7C%2011-5b7cff?style=for-the-badge&logo=windows&logoColor=white" alt="Windows 10/11">
  <img src="https://img.shields.io/badge/Electron-37-2b3245?style=for-the-badge&logo=electron&logoColor=white" alt="Electron">
  <img src="https://img.shields.io/badge/лицензия-MIT-45e3a0?style=for-the-badge" alt="MIT">
</p>

<p align="center">
  <b>Lumo</b> — программа для ПК, которая показывает консоль через карту видеозахвата<br>
  с картинкой до 4K и звуком почти без задержки, а ещё стримит на Twitch прямо из коробки:<br>
  с чатом, плашками донатов, веб-камерой, микрофоном и клипами по F9.
</p>

<p align="center">
  <a href="https://github.com/Baramobatare-hash/lumo/releases/latest"><b>⬇ Скачать последнюю версию</b></a> — установщик <code>Lumo-Setup-…exe</code> (дальше обновляется сам) или <code>Lumo-Portable-…zip</code> без установки
</p>

---

<p align="center">
  <img src="docs/img/screen-main.png" alt="Lumo в эфире: игра, алерт доната и чат Twitch" width="92%">
</p>

## ✨ Возможности

| | |
|---|---|
| 🎮 **Картинка с карты захвата** | Elgato, AVerMedia, Ugreen, Cam Link и любые UVC-карты. Режимы от 720p60 до 4K60 и 1080p120, полный экран, автопереподключение. |
| 🎞 **Генерация кадров** | Игры с 30 fps выглядят как 60: Lumo дорисовывает промежуточные кадры прямо в превью (клавиша `G`). Работает на любой видеокарте, а на NVIDIA RTX движение считает отдельный блок видеокарты — точнее и без лишней нагрузки. Звук сам подстраивается под картинку. |
| 🔊 **Звук без задержки** | Собственный аудиомодуль на WASAPI: около 20–30 мс от карты до колонок. Задержка не растёт со временем, есть эксклюзивный режим. |
| 🔴 **Эфир на Twitch** | Вставил ключ, нажал «В эфир». Кодирование на видеокарте (NVENC / AMF / Quick Sync), ключ хранится зашифрованным. |
| 💬 **Сцена, как в OBS** | Виджеты по ссылке (DonationAlerts, StreamElements), встроенный чат Twitch, веб-камера. Всё двигается мышкой прямо поверх картинки. |
| 🎙 **Микрофон** | Шумодав, отдельная громкость игры, голоса и алертов, сдвиг звука для синхронизации. |
| ✂️ **Клипы по F9** | Последние 15 секунд — 2 минуты сохраняются одной клавишей, даже из другой программы. |
| ⏺ **Запись и скриншоты** | MP4 со сценой и микрофоном, PNG-скриншоты в один клик. |
| 🔄 **Обновления в один клик** | Lumo сам видит новую версию на GitHub, скачивает её, проверяет контрольную сумму и перезапускается. |

## 🖼 Скриншоты

<table>
  <tr>
    <td><img src="docs/img/screen-studio.png" alt="Студия: эфир, микрофон, сцена"></td>
    <td><img src="docs/img/screen-edit.png" alt="Редактор расположения источников"></td>
  </tr>
  <tr>
    <td align="center"><sub>Студия: эфир, микрофон, сцена и клипы</sub></td>
    <td align="center"><sub>Расстановка чата и виджетов мышкой</sub></td>
  </tr>
  <tr>
    <td colspan="2"><img src="docs/img/screen-settings.png" alt="Настройки видео и звука"></td>
  </tr>
  <tr>
    <td colspan="2" align="center"><sub>Настройки карты захвата и звука</sub></td>
  </tr>
</table>

## 🚀 Быстрый старт

1. Подключи консоль: **HDMI OUT консоли → HDMI IN карты → USB карты в ПК** (лучше USB 3.0).
2. На PS5 выключи HDCP: *Настройки → Система → HDMI → «Включить HDCP»*. Иначе будет чёрный экран.
3. Запусти Lumo — карта и её звук найдутся сами.
4. Для стрима открой **Студию** (кнопка с монитором), вставь ключ трансляции Twitch и нажми **«В эфир»**.

### Горячие клавиши

| Клавиша | Действие |
|---|---|
| `Пробел` | старт / стоп картинки |
| `F` / `F11` / двойной клик | полный экран |
| `M`, `↑` `↓`, колесо мыши | звук и громкость |
| `S` | скриншот |
| `R` | запись |
| `G` | генерация кадров (30 → 60 fps) |
| `F9` | клип (работает из любой программы) |

## 🛠 Сборка из исходников

Нужны **Node.js LTS**, **.NET 8 SDK** и **[Inno Setup](https://jrsoftware.org/isdl.php)**.

```bat
build.cmd
```

В папке `dist` появятся:
- `Lumo-Setup-<версия>.exe` — установщик без прав администратора;
- `Lumo-Portable-<версия>.zip` — переносная версия.

Быстрый запуск без установки — `start.bat`. Версия задаётся в `package.json`.

Выпуск новой версии (GitHub Actions соберёт и опубликует релиз, а установленные копии обновятся сами) — `github-release.cmd`, подробности в [RELEASING.md](RELEASING.md). Что нового — в [CHANGELOG.md](CHANGELOG.md).

<details>
<summary><b>Как устроено внутри</b></summary>

```
Карта захвата ──► Chromium (видео) ──────────────► окно Lumo
      │                                   │
      └─► LumoAudio.exe (WASAPI) ──► колонки, ~20–30 мс
                                          │
   чат Twitch · виджеты · вебка ──► сцена (canvas) ──► MediaRecorder ──► ffmpeg (NVENC)
                                                                   ├─► RTMP → Twitch
                                                                   └─► буфер клипов → MP4
```

- `main.js`, `outputs.js` — окно, ffmpeg (эфир и клипы), браузерные источники в offscreen-окнах.
- `src/renderer.js` — картинка с карты, звук, запись, интерфейс.
- `src/framegen.js` — генерация кадров: поиск повторов, оптический поток и промежуточные кадры на WebGL2.
- `updater.js` — обновления через GitHub Releases.
- `src/studio.js` — сцена, чат Twitch (IRC), микрофон, эфир.
- `native/LumoAudio` — аудиомодуль на C# / NAudio.
- `installer/Lumo.iss` — установщик Inno Setup.

</details>

## ❓ Если что-то не работает

- **Чёрный экран** — выключи HDCP на консоли.
- **Карта занята** — закрой OBS, Discord, браузер и фирменное ПО карты.
- **Нет доступа** — Параметры Windows → Конфиденциальность → Камера и Микрофон → разреши классическим приложениям.
- **Генерация кадров даёт артефакты** — это оптический поток без нейросети: на очень быстром движении края объектов могут «плыть». Выключи клавишей `G`.
- **Звук трещит** — увеличь буфер звука до 20–40 мс и выключи эксклюзивный вывод.
- **Эфир не стартует** — проверь ключ трансляции и пришли текст ошибки из уведомления в [Issues](https://github.com/Baramobatare-hash/lumo/issues).

---

<p align="center">
  <sub>Сделано для стримов на <a href="https://twitch.tv/baramobatare">twitch.tv/baramobatare</a> · Lumo — независимый проект. PlayStation и PS5 — товарные знаки Sony Interactive Entertainment, проект с ними не связан.</sub>
</p>
