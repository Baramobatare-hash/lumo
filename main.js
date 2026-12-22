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

  // Окно упало (драйвер, нехватка памяти) — перезагружаем его, а не оставляем пустым
  let crashes = [];
  win.webContents.on('render-process-gone', (_e, d) => {
    if (d.reason === 'clean-exit') return;
    console.error('[Lumo] окно упало:', d.reason, d.exitCode);
    const t = Date.now();
    crashes = crashes.filter((x) => t - x < 60000);
    crashes.push(t);
    flowStop();
    if (crashes.length <= 3) setTimeout(() => { if (win && !win.isDestroyed()) win.reload(); }, 500);
  });
}

app.whenReady().then(() => {
  Menu.setApplicationMenu(null);

  const allowed = new Set(['media', 'fullscreen', 'speaker-selection', 'pointerLock']);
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

/* ---------- Ускорение генерации кадров: LumoFlow.exe (аппаратный расчёт движения NVIDIA) ---------- */
const flow = { proc: null };

function flowPath() {
  return app.isPackaged
    ? path.join(process.resourcesPath, 'LumoFlow.exe')
    : path.join(__dirname, 'native', 'bin', 'LumoFlow.exe');
}

function sendFlow(m) {
  if (win && !win.isDestroyed()) win.webContents.send('flow:msg', m);
}

function flowStart() {
  if (flow.proc) return { ok: true };
  const exe = flowPath();
  if (process.platform !== 'win32' || !fs.existsSync(exe)) return { ok: false, error: 'модуль LumoFlow.exe не найден' };
  const p = spawn(exe, [], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  flow.proc = p;
  // Куски копим списком и склеиваем только когда пришло сообщение целиком (ответ ~4 МБ)
  let parts = []; let have = 0; let need = 24; let head = null;
  p.stdout.on('data', (chunk) => {
    parts.push(chunk); have += chunk.length;
    while (have >= need) {
      const all = parts.length === 1 ? parts[0] : Buffer.concat(parts, have);
      parts = [all];
      if (!head) {
        if (all.toString('ascii', 0, 4) !== 'LFR1') { parts = []; have = 0; break; }
        head = { id: all.readUInt32LE(4), kind: all.readUInt32LE(8), len: all.readUInt32LE(12),
          ow: all.readUInt16LE(16), oh: all.readUInt16LE(18), ms: all.readFloatLE(20) };
        need = 24 + head.len;
        continue;
      }
      const data = all.subarray(24, need);
      if (head.kind === 0) sendFlow({ id: head.id, kind: 0, ow: head.ow, oh: head.oh, ms: head.ms, data: new Uint8Array(data) });
      else sendFlow({ id: head.id, kind: head.kind, text: data.toString('utf8') });
      const rest = all.subarray(need);
      parts = rest.length ? [rest] : []; have = rest.length; head = null; need = 24;
    }
  });
  p.stderr.on('data', (d) => console.error('[LumoFlow]', String(d)));
  const gone = (why) => {
    if (flow.proc !== p) return;
    flow.proc = null;
    sendFlow({ id: 0, kind: 2, text: why, exit: true });
  };
  p.on('exit', (code) => gone(`модуль LumoFlow завершился (код ${code})`));
  p.on('error', (err) => gone(err.message));
  p.stdin.on('error', () => {});
  return { ok: true };
}

function flowStop() {
  const p = flow.proc;
  flow.proc = null;
  if (p) {
    try { p.stdin.end(); } catch { /* ignore */ }
    try { p.kill(); } catch { /* ignore */ }
  }
}

ipcMain.handle('flow:start', () => flowStart());
ipcMain.handle('flow:stop', () => { flowStop(); return { ok: true }; });
// Кадр на расчёт: без ответа через invoke — результат придёт сообщением flow:msg
ipcMain.on('flow:frame', (_e, m) => {
  const p = flow.proc;
  if (!p || !m || !m.data) return;
  if (p.stdin.writableLength > 8 * 1024 * 1024) return; // модуль завис — не копим кадры в памяти, Lumo его перезапустит
  const h = Buffer.alloc(16);
  h.write('LFQ1', 0, 'ascii');
  h.writeUInt32LE(m.id >>> 0, 4);
  h.writeUInt16LE(m.w, 8);
  h.writeUInt16LE(m.h, 10);
  h.writeUInt8(m.perf || 10, 12);
  h.writeUInt8(m.flags || 0, 13);
  try {
    p.stdin.write(h);
    p.stdin.write(Buffer.from(m.data.buffer, m.data.byteOffset, m.data.byteLength));
  } catch { /* модуль закрылся — сообщение придёт из 'exit' */ }
});

/* ---------- Мышь и клавиатура: LumoPad.exe (виртуальный геймпад через драйвер ViGEmBus) ---------- */
const pad = { proc: null };
const PAD_LINKS = {
  driver: 'https://github.com/nefarius/ViGEmBus/releases/latest',
  client: 'https://github.com/streetpea/chiaki-ng/releases/latest',
};
const sendPad = (m) => { if (win && !win.isDestroyed()) win.webContents.send('pad:msg', m); };

function padStart(kind) {
  const k = kind === 'x360' ? 'x360' : 'ds4';
  if (!pad.proc) {
    const exe = app.isPackaged ? path.join(process.resourcesPath, 'LumoPad.exe') : path.join(__dirname, 'native', 'bin', 'LumoPad.exe');
    if (process.platform !== 'win32' || !fs.existsSync(exe)) return { ok: false, error: 'модуль LumoPad.exe не найден' };
    const p = spawn(exe, [], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    pad.proc = p;
    let tail = '';
    p.stdout.setEncoding('utf8');
    p.stdout.on('data', (d) => {
      const lines = (tail + d).split(/\r?\n/);
      tail = lines.pop();
      lines.filter(Boolean).forEach(sendPad);
    });
    p.stderr.on('data', (d) => console.error('[LumoPad]', String(d)));
    const gone = (why) => { if (pad.proc !== p) return; pad.proc = null; sendPad('exit ' + why); };
    p.on('exit', (code) => gone(`код ${code}`));
    p.on('error', (e) => gone(e.message));
    p.stdin.on('error', () => {});
  }
  pad.proc.stdin.write(`start ${k}\n`);
  return { ok: true };
}

function padStop() {
  const p = pad.proc;
  pad.proc = null;
  // Закрытый stdin — модуль сам отключает геймпад и выходит
  if (p) { try { p.stdin.end(); } catch { /* ignore */ } setTimeout(() => { try { p.kill(); } catch { /* ignore */ } }, 1500).unref(); }
}

ipcMain.handle('pad:start', (_e, kind) => padStart(kind));
ipcMain.handle('pad:stop', () => { padStop(); return { ok: true }; });
ipcMain.handle('pad:open', (_e, what) => { if (PAD_LINKS[what]) shell.openExternal(PAD_LINKS[what]); });
ipcMain.on('pad:state', (_e, s) => {
  if (pad.proc && typeof s === 'string' && /^(-?\d{1,5} ){6}\d{1,5}$/.test(s)) pad.proc.stdin.write(`s ${s}\n`);
});

app.on('will-quit', () => {
  padStop();
  flowStop();
  if (audio.proc) {
    try { audio.proc.stdin.end(); } catch { /* ignore */ }
    try { audio.proc.kill(); } catch { /* ignore */ }
  }
});
