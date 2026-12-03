'use strict';
// Студия: эфир (RTMP), буфер повтора/клипы, браузерные источники (как в OBS), ключ трансляции.
const { app, BrowserWindow, ipcMain, safeStorage, net, globalShortcut } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawn, execFile } = require('child_process');

let getWin = () => null;
function send(channel, msg) {
  const w = getWin();
  if (w && !w.isDestroyed()) w.webContents.send(channel, msg);
}

/* ================= ffmpeg ================= */

function ffmpegPath() {
  if (app.isPackaged) return path.join(process.resourcesPath, process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg');
  try { return require('ffmpeg-static'); } catch { return null; }
}

let encoderCache = null;
function testEncoder(ff, enc) {
  return new Promise((resolve) => {
    execFile(ff, ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=black:s=640x360:r=30',
      '-t', '0.3', '-c:v', enc, '-f', 'null', '-'], { windowsHide: true, timeout: 20000 }, (err) => resolve(!err));
  });
}
async function detectEncoders() {
  if (encoderCache) return encoderCache;
  const ff = ffmpegPath();
  if (!ff || !fs.existsSync(ff)) return { ok: false, list: [], error: 'ffmpeg не найден' };
  const list = [];
  for (const e of ['h264_nvenc', 'h264_amf', 'h264_qsv']) {
    if (await testEncoder(ff, e)) list.push(e);
  }
  list.push('libx264');
  encoderCache = { ok: true, list };
  return encoderCache;
}

function videoEncoderArgs(enc, kbps, fps, gopSec) {
  const g = String(Math.max(1, Math.round(fps * gopSec)));
  const rate = ['-b:v', `${kbps}k`, '-maxrate', `${kbps}k`, '-bufsize', `${kbps * 2}k`, '-g', g, '-keyint_min', g, '-pix_fmt', 'yuv420p'];
  switch (enc) {
    case 'h264_nvenc': return ['-c:v', 'h264_nvenc', '-preset', 'p5', '-tune', 'hq', '-rc', 'cbr', '-profile:v', 'high', ...rate];
    case 'h264_amf': return ['-c:v', 'h264_amf', '-quality', 'balanced', '-rc', 'cbr', ...rate];
    case 'h264_qsv': return ['-c:v', 'h264_qsv', '-preset', 'faster', ...rate];
    default: return ['-c:v', 'libx264', '-preset', 'veryfast', '-profile:v', 'high', ...rate];
  }
}

// Вход — webm-поток из MediaRecorder (сцена, собранная в окне программы)
const INPUT_ARGS = ['-hide_banner', '-loglevel', 'warning', '-nostats', '-progress', 'pipe:2',
  '-fflags', '+genpts', '-analyzeduration', '2000000', '-thread_queue_size', '2048', '-i', 'pipe:0',
  '-map', '0:v:0', '-map', '0:a:0?'];

function buildArgs(o) {
  const fps = o.fps;
  if (o.kind === 'stream') {
    return [...INPUT_ARGS, '-fps_mode', 'cfr', '-r', String(fps),
      ...videoEncoderArgs(o.encoder, o.kbps, fps, 2),
      '-c:a', 'aac', '-b:a', '160k', '-ar', '48000', '-ac', '2',
      '-flvflags', 'no_duration_filesize', '-f', 'flv', o.url];
  }
  if (o.kind === 'replay') {
    return [...INPUT_ARGS, '-fps_mode', 'cfr', '-r', String(fps),
      ...videoEncoderArgs(o.encoder, o.kbps, fps, 1),
      '-force_key_frames', `expr:gte(t,n_forced*${o.segSec})`,
      '-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-ac', '2',
      '-f', 'segment', '-segment_time', String(o.segSec), '-segment_wrap', String(o.wrap),
      '-reset_timestamps', '1', '-segment_format', 'mpegts', path.join(o.dir, 'seg%03d.ts')];
  }
  throw new Error(`unknown output ${o.kind}`);
}

/* ================= Выходы (эфир, повтор) ================= */

const outputs = new Map();
let outSeq = 0;

const keyFile = () => path.join(app.getPath('userData'), 'stream-key.bin');
function saveKey(key) {
  if (!key) { try { fs.unlinkSync(keyFile()); } catch { /* нет файла */ } return; }
  const data = safeStorage.isEncryptionAvailable()
    ? safeStorage.encryptString(key)
    : Buffer.from(`plain:${key}`, 'utf8');
  fs.writeFileSync(keyFile(), data);
}
function readKey() {
  try {
    const d = fs.readFileSync(keyFile());
    if (d.subarray(0, 6).toString('utf8') === 'plain:') return d.subarray(6).toString('utf8');
    return safeStorage.decryptString(d);
  } catch { return null; }
}

function replayDir() {
  return path.join(os.tmpdir(), 'lumo-replay');
}

async function startOutput(opts = {}) {
  const ff = ffmpegPath();
  if (!ff || !fs.existsSync(ff)) return { ok: false, error: 'ffmpeg не найден — пересобери программу' };

  const encs = await detectEncoders();
  const encoder = opts.encoder && opts.encoder !== 'auto' && encs.list.includes(opts.encoder) ? opts.encoder : encs.list[0];
  const fps = Math.min(120, Math.max(10, Number(opts.fps) || 30));
  const kbps = Math.min(60000, Math.max(500, Number(opts.kbps) || 6000));
  const o = { kind: opts.kind, encoder, fps, kbps };

  if (o.kind === 'stream') {
    for (const x of outputs.values()) if (x.kind === 'stream') return { ok: false, error: 'Эфир уже идёт' };
    const key = readKey();
    if (!key) return { ok: false, error: 'Не указан ключ трансляции' };
    const server = String(opts.server || 'rtmp://live.twitch.tv/app').trim().replace(/\/+$/, '');
    if (!/^rtmps?:\/\/[^\s]+$/i.test(server)) return { ok: false, error: 'Неверный адрес сервера (нужен rtmp://…)' };
    o.url = `${server}/${key}`;
  } else if (o.kind === 'replay') {
    for (const x of outputs.values()) if (x.kind === 'replay') stopOutput(x.id);
    o.segSec = 2;
    o.wrap = Math.ceil(Math.min(300, Math.max(10, Number(opts.bufferSec) || 30)) / o.segSec) + 3;
    o.dir = replayDir();
    fs.rmSync(o.dir, { recursive: true, force: true });
    fs.mkdirSync(o.dir, { recursive: true });
  } else {
    return { ok: false, error: 'Неизвестный тип вывода' };
  }

  const id = ++outSeq;
  const proc = spawn(ff, buildArgs(o), { windowsHide: true, stdio: ['pipe', 'ignore', 'pipe'] });
  const entry = { id, ...o, proc, errTail: [], stats: {}, stopping: false, bytes: 0 };
  outputs.set(id, entry);

  let buf = '';
  proc.stderr.setEncoding('utf8');
  proc.stderr.on('data', (chunk) => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      const kv = /^([a-z_0-9]+)=(.*)$/.exec(line);
      if (kv) {
        entry.stats[kv[1]] = kv[2];
        if (kv[1] === 'progress') {
          const s = entry.stats;
          send('out:status', {
            id, kind: entry.kind, encoder,
            fps: parseFloat(s.fps) || 0,
            kbps: parseFloat(s.bitrate) || 0,
            drop: parseInt(s.drop_frames, 10) || 0,
            speed: parseFloat(s.speed) || 0,
          });
        }
      } else {
        entry.errTail.push(line.replace(/[0-9a-z_]{20,}/gi, '***')); // ключ не должен попасть в лог
        if (entry.errTail.length > 12) entry.errTail.shift();
      }
    }
  });
  proc.stdin.on('error', () => { /* ffmpeg закрылся */ });
  proc.on('error', (e) => { entry.errTail.push(e.message); });
  proc.on('exit', (code) => {
    outputs.delete(id);
    send('out:ended', { id, kind: entry.kind, code, expected: entry.stopping, error: entry.errTail.slice(-4).join('\n') });
  });

  return { ok: true, id, encoder };
}

function writeChunk(id, data) {
  const o = outputs.get(id);
  if (!o || o.stopping) return;
  try {
    o.proc.stdin.write(Buffer.from(data));
    o.bytes += data.byteLength || data.length || 0;
  } catch { /* ignore */ }
}

function stopOutput(id) {
  const o = outputs.get(id);
  if (!o) return;
  o.stopping = true;
  try { o.proc.stdin.end(); } catch { /* ignore */ }
  setTimeout(() => { if (outputs.has(id)) { try { o.proc.kill(); } catch { /* ignore */ } } }, 6000);
}

function runFfmpeg(args) {
  return new Promise((resolve, reject) => {
    execFile(ffmpegPath(), args, { windowsHide: true, timeout: 120000 }, (err, _o, stderr) => {
      if (err) reject(new Error(String(stderr || err.message).split('\n').slice(-3).join(' ')));
      else resolve();
    });
  });
}

function stamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}-${p(d.getMinutes())}-${p(d.getSeconds())}`;
}

async function saveClip(seconds) {
  const r = [...outputs.values()].find((o) => o.kind === 'replay');
  if (!r) return { ok: false, error: 'Буфер клипов не запущен' };
  const files = fs.readdirSync(r.dir)
    .filter((f) => f.endsWith('.ts'))
    .map((f) => { const full = path.join(r.dir, f); const st = fs.statSync(full); return { full, t: st.mtimeMs, size: st.size }; })
    .filter((x) => x.size > 0)
    .sort((a, b) => a.t - b.t);
  if (!files.length) return { ok: false, error: 'Буфер ещё пустой — подожди пару секунд' };

  const need = Math.ceil(Math.max(5, Number(seconds) || 30) / r.segSec) + 1;
  const pick = files.slice(-need);
  // Копируем, чтобы ffmpeg не перезаписал сегменты, пока склеиваем
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lumo-clip-'));
  const list = pick.map((x, i) => {
    const dst = path.join(tmp, `p${String(i).padStart(3, '0')}.ts`);
    fs.copyFileSync(x.full, dst);
    return `file '${dst.replace(/\\/g, '/').replace(/'/g, "'\\''")}'`;
  });
  const listFile = path.join(tmp, 'list.txt');
  fs.writeFileSync(listFile, list.join('\n'));

  const dir = path.join(app.getPath('videos'), 'Lumo', 'Клипы');
  fs.mkdirSync(dir, { recursive: true });
  const out = path.join(dir, `Clip_${stamp()}.mp4`);
  try {
    await runFfmpeg(['-hide_banner', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', listFile,
      '-c', 'copy', '-bsf:a', 'aac_adtstoasc', '-movflags', '+faststart', '-y', out]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  return { ok: true, file: out, seconds: pick.length * r.segSec };
}

/* ================= Браузерные источники (виджеты донатов и т.п.) ================= */

const overlays = new Map();

function createOverlay(id, cfg) {
  const win = new BrowserWindow({
    show: false, width: cfg.w, height: cfg.h, frame: false, transparent: true, backgroundColor: '#00000000',
    webPreferences: {
      offscreen: true, sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false,
      preload: path.join(__dirname, 'overlay-preload.js'),
    },
  });
  const o = { id, win, url: cfg.url, w: cfg.w, h: cfg.h, last: null, timer: null };
  win.webContents.setFrameRate(30);
  win.webContents.setAudioMuted(true); // звук перехватываем и сводим в эфир сами
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('paint', (_e, _dirty, image) => {
    o.last = image;
    if (o.timer) return;
    o.timer = setTimeout(() => {
      o.timer = null;
      const img = o.last;
      if (!img || win.isDestroyed() || img.isEmpty()) return;
      const s = img.getSize();
      send('ov:frame', { id, w: s.width, h: s.height, data: img.toBitmap() });
    }, 33);
  });
  win.webContents.on('did-fail-load', (_e, code, desc, url, isMain) => {
    if (isMain) send('ov:error', { id, error: `${desc} (${code})` });
  });
  win.loadURL(cfg.url).catch(() => { /* сообщит did-fail-load */ });
  return o;
}

function syncOverlays(list) {
  const want = new Map();
  for (const c of Array.isArray(list) ? list : []) {
    if (!c || !c.id || !c.visible || !/^https?:\/\//i.test(c.url || '')) continue;
    want.set(String(c.id), {
      url: String(c.url),
      w: Math.min(3840, Math.max(100, Math.round(c.w) || 800)),
      h: Math.min(2160, Math.max(100, Math.round(c.h) || 600)),
    });
  }
  for (const [id, o] of overlays) {
    if (!want.has(id)) { if (!o.win.isDestroyed()) o.win.destroy(); overlays.delete(id); }
  }
  for (const [id, cfg] of want) {
    const o = overlays.get(id);
    if (!o) { overlays.set(id, createOverlay(id, cfg)); continue; }
    if (o.w !== cfg.w || o.h !== cfg.h) { o.win.setContentSize(cfg.w, cfg.h); o.w = cfg.w; o.h = cfg.h; }
    if (o.url !== cfg.url) { o.url = cfg.url; o.win.loadURL(cfg.url).catch(() => {}); }
  }
}

function reloadOverlay(id) {
  const o = overlays.get(String(id));
  if (o && !o.win.isDestroyed()) o.win.webContents.reloadIgnoringCache();
}

async function onOverlayAudio(e, m) {
  const o = [...overlays.values()].find((x) => !x.win.isDestroyed() && x.win.webContents === e.sender);
  if (!o || !m) return;
  try {
    let buf = m.buf;
    if (!buf && typeof m.url === 'string' && /^https?:\/\//i.test(m.url)) {
      const res = await net.fetch(m.url, { session: e.sender.session });
      if (!res.ok) return;
      buf = await res.arrayBuffer();
    }
    if (!buf || buf.byteLength > 30 * 1024 * 1024) return;
    send('ov:sound', { id: o.id, buf, vol: Math.min(1, Math.max(0, Number(m.vol) || 1)) });
  } catch { /* звук не скачался */ }
}

/* ================= Регистрация ================= */

function setupStudio(winGetter) {
  getWin = winGetter;

  ipcMain.handle('studio:encoders', () => detectEncoders());
  ipcMain.handle('studio:has-key', () => !!readKey());
  ipcMain.handle('studio:set-key', (_e, key) => {
    const k = String(key || '').trim();
    if (k && !/^[\w-]{6,200}$/.test(k)) return { ok: false, error: 'Ключ выглядит неправильно' };
    saveKey(k);
    return { ok: true, has: !!k };
  });

  ipcMain.handle('out:start', (_e, opts) => startOutput(opts));
  ipcMain.on('out:chunk', (_e, id, data) => writeChunk(id, data));
  ipcMain.handle('out:stop', (_e, id) => stopOutput(id));
  ipcMain.handle('out:clip', (_e, seconds) => saveClip(seconds).catch((err) => ({ ok: false, error: err.message })));

  ipcMain.handle('ov:sync', (_e, list) => syncOverlays(list));
  ipcMain.handle('ov:reload', (_e, id) => reloadOverlay(id));
  ipcMain.on('ov:audio', onOverlayAudio);

  ipcMain.handle('hotkeys:set', (_e, enabled) => {
    globalShortcut.unregister('F9');
    if (!enabled) return true;
    return globalShortcut.register('F9', () => send('hotkey', 'clip'));
  });

  app.on('will-quit', () => {
    globalShortcut.unregisterAll();
    for (const o of outputs.values()) { try { o.proc.stdin.end(); } catch { /* ignore */ } }
    for (const o of overlays.values()) { if (!o.win.isDestroyed()) o.win.destroy(); }
  });
}

module.exports = { setupStudio, buildArgs, videoEncoderArgs };
