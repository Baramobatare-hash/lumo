'use strict';
const { app, BrowserWindow, ipcMain, session, powerSaveBlocker, shell, Menu, nativeTheme } = require('electron');
const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');
const { setupStudio } = require('./outputs');
const updater = require('./updater');

const APP_NAME = 'Lumo';

// Программа раньше называлась Nova Capture: настройки, сцена и ключ трансляции остаются в прежней папке
const legacyData = path.join(app.getPath('appData'), 'Nova Capture');
if (fs.existsSync(legacyData)) app.setPath('userData', legacyData);

// Без «засыпания» видео и звука, когда окно в фоне или перекрыто
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-background-timer-throttling');
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');

let win = null;
let sleepBlockId = null;
const recordings = new Map();
let recSeq = 0;

function createWindow() {
  nativeTheme.themeSource = 'dark';
  win = new BrowserWindow({
    width: 1440,
    height: 860,
    minWidth: 900,
    minHeight: 540,
    backgroundColor: '#07080c',
    title: APP_NAME,
    icon: path.join(__dirname, 'build', 'icon.png'),
    show: false,
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: '#0b0c11', symbolColor: '#c9cedb', height: 40 },
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
    },
  });

  win.once('ready-to-show', () => win.show());
  win.loadFile(path.join(__dirname, 'src', 'index.html'));

  win.on('enter-full-screen', () => win.webContents.send('win:fullscreen', true));
  win.on('leave-full-screen', () => win.webContents.send('win:fullscreen', false));

  // Ctrl+Shift+I — инструменты разработчика (на случай отладки)
  win.webContents.on('before-input-event', (e, input) => {
    const devtools = (input.control && input.shift && input.code === 'KeyI') || input.key === 'F12';
    if (input.type === 'keyDown' && devtools) {
      win.webContents.toggleDevTools();
      e.preventDefault();
    }
  });
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
}

app.whenReady().then(() => {
  Menu.setApplicationMenu(null);

  const allowed = new Set(['media', 'fullscreen', 'speaker-selection']);
  const ses = session.defaultSession;
  ses.setPermissionRequestHandler((_wc, permission, cb) => cb(allowed.has(permission)));
  ses.setPermissionCheckHandler((_wc, permission) => allowed.has(permission));

  setupStudio(() => win);
  createWindow();
});

app.on('window-all-closed', () => app.quit());
app.on('before-quit', () => {
  for (const r of recordings.values()) r.stream.end();
  recordings.clear();
});

/* ---------- Обновления (GitHub Releases) ---------- */
let updating = false;
ipcMain.handle('update:check', async () => {
  try { return { ok: true, result: await updater.check() }; } catch (e) { return { ok: false, error: e.message }; }
});
ipcMain.handle('update:install', async () => {
  if (updating) return { ok: false, error: 'обновление уже скачивается' };
  updating = true;
  try {
    const r = await updater.install((done, total) => {
      if (win && !win.isDestroyed()) win.webContents.send('update:progress', { done, total });
    });
    return { ok: true, result: r };
  } catch (e) {
    updating = false;
    return { ok: false, error: e.message };
  }
});
ipcMain.handle('update:open', (_e, url) => {
  const u = typeof url === 'string' && /^https:\/\/github\.com\/Baramobatare-hash\/lumo\//i.test(url) ? url : updater.RELEASES_PAGE;
  shell.openExternal(u);
});
ipcMain.handle('app:version', () => app.getVersion());

/* ---------- Окно ---------- */
ipcMain.handle('win:toggle-fullscreen', () => {
  win.setFullScreen(!win.isFullScreen());
  return win.isFullScreen();
});
ipcMain.handle('win:set-fullscreen', (_e, v) => win.setFullScreen(!!v));
ipcMain.handle('win:ontop', (_e, v) => win.setAlwaysOnTop(!!v, 'floating'));

/* ---------- Не гасить экран во время трансляции ---------- */
ipcMain.handle('power:block', (_e, v) => {
  if (v && sleepBlockId === null) {
    sleepBlockId = powerSaveBlocker.start('prevent-display-sleep');
  } else if (!v && sleepBlockId !== null) {
    powerSaveBlocker.stop(sleepBlockId);
    sleepBlockId = null;
  }
});

/* ---------- Файлы ---------- */
function outDir(kind) {
  const dir = path.join(app.getPath(kind), APP_NAME);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}
function stamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}-${p(d.getMinutes())}-${p(d.getSeconds())}`;
}

ipcMain.handle('shot:save', async (_e, data) => {
  const file = path.join(outDir('pictures'), `PS5_${stamp()}.png`);
  await fs.promises.writeFile(file, Buffer.from(data));
  return file;
});

ipcMain.handle('rec:start', (_e, ext) => {
  const safeExt = ext === 'mp4' ? 'mp4' : 'webm';
  const file = path.join(outDir('videos'), `PS5_${stamp()}.${safeExt}`);
  const id = ++recSeq;
  recordings.set(id, { file, stream: fs.createWriteStream(file) });
  return { id, file };
});

ipcMain.handle('rec:chunk', (_e, id, data) => new Promise((resolve, reject) => {
  const r = recordings.get(id);
  if (!r) return resolve(false);
  r.stream.write(Buffer.from(data), (err) => (err ? reject(err) : resolve(true)));
}));

ipcMain.handle('rec:stop', (_e, id, discard) => new Promise((resolve) => {
  const r = recordings.get(id);
  if (!r) return resolve(null);
  recordings.delete(id);
  r.stream.end(() => {
    // Пустой файл (формат не записал ни кадра) не оставляем
    if (discard) { fs.rm(r.file, { force: true }, () => resolve(null)); return; }
    resolve(r.file);
  });
}));

ipcMain.handle('shell:show', (_e, file) => {
  if (typeof file === 'string' && file) shell.showItemInFolder(file);
});

/* ---------- Прямой звук: аудиомодуль LumoAudio.exe (WASAPI) ---------- */
const audio = { proc: null, seq: 0, pending: new Map(), buf: '' };

function helperPath() {
  return app.isPackaged
    ? path.join(process.resourcesPath, 'LumoAudio.exe')
    : path.join(__dirname, 'native', 'bin', 'LumoAudio.exe');
}

function sendAudioEvent(m) {
  if (win && !win.isDestroyed()) win.webContents.send('audio:event', m);
}

function ensureHelper() {
  if (audio.proc) return true;
  const exe = helperPath();
  if (process.platform !== 'win32' || !fs.existsSync(exe)) return false;

  const p = spawn(exe, [], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  audio.proc = p;
  audio.buf = '';
  p.stdout.setEncoding('utf8');
  p.stdout.on('data', (chunk) => {
    audio.buf += chunk;
    let i;
    while ((i = audio.buf.indexOf('\n')) >= 0) {
      const line = audio.buf.slice(0, i).trim();
      audio.buf = audio.buf.slice(i + 1);
      if (!line) continue;
      let m;
      try { m = JSON.parse(line); } catch { continue; }
      if (m.id && audio.pending.has(m.id)) {
        const { resolve, timer } = audio.pending.get(m.id);
        clearTimeout(timer);
        audio.pending.delete(m.id);
        resolve(m.ok ? { ok: true, result: m.result } : { ok: false, error: m.error });
      } else if (m.type) {
        sendAudioEvent(m);
      }
    }
  });
  p.stderr.on('data', (d) => console.error('[LumoAudio]', String(d)));

  const gone = (why) => {
    if (audio.proc !== p) return;
    audio.proc = null;
    for (const { resolve, timer } of audio.pending.values()) {
      clearTimeout(timer);
      resolve({ ok: false, error: why });
    }
    audio.pending.clear();
    sendAudioEvent({ type: 'exit', reason: why });
  };
  p.on('exit', (code) => gone(`Аудиомодуль завершился (код ${code})`));
  p.on('error', (err) => gone(err.message));
  p.stdin.on('error', () => {});
  return true;
}

function audioCmd(cmd, payload = {}, timeoutMs = 8000) {
  if (!ensureHelper()) return Promise.resolve({ ok: false, missing: true, error: 'Аудиомодуль LumoAudio.exe не найден' });
  return new Promise((resolve) => {
    const id = ++audio.seq;
    const timer = setTimeout(() => {
      audio.pending.delete(id);
      resolve({ ok: false, error: 'Аудиомодуль не отвечает' });
    }, timeoutMs);
    audio.pending.set(id, { resolve, timer });
    try {
      audio.proc.stdin.write(`${JSON.stringify({ id, cmd, ...payload })}\n`);
    } catch (e) {
      clearTimeout(timer);
      audio.pending.delete(id);
      resolve({ ok: false, error: e.message });
    }
  });
}

ipcMain.handle('audio:list', () => audioCmd('list'));
ipcMain.handle('audio:start', (_e, o = {}) => audioCmd('start', {
  capture: String(o.capture || ''),
  render: String(o.render || ''),
  bufferMs: Number(o.bufferMs) || 20,
  gain: Number(o.gain) || 0,
  exclusive: !!o.exclusive,
}));
ipcMain.handle('audio:stop', () => (audio.proc ? audioCmd('stop') : { ok: true }));
ipcMain.handle('audio:volume', (_e, gain) => (audio.proc ? audioCmd('volume', { gain: Number(gain) || 0 }) : { ok: true }));

app.on('will-quit', () => {
  if (audio.proc) {
    try { audio.proc.stdin.end(); } catch { /* ignore */ }
    try { audio.proc.kill(); } catch { /* ignore */ }
  }
});
