'use strict';

// Студия Lumo: сцена (чат, виджеты по ссылке, веб-камера), микрофон,
// эфир на Twitch через ffmpeg, буфер клипов. Работает поверх ядра из renderer.js.
(() => {
const core = window.NovaCore;
const api = window.api;
if (!core || !api || !api.out) return;

const { app, video, toast } = core;
const $ = (s) => document.querySelector(s);

/* ================= Настройки студии ================= */

const QUALITY = {
  '1080p60': { w: 1920, h: 1080, fps: 60, kbps: 6000, label: '1080p · 60 fps' },
  '1080p30': { w: 1920, h: 1080, fps: 30, kbps: 6000, label: '1080p · 30 fps' },
  '720p60': { w: 1280, h: 720, fps: 60, kbps: 4500, label: '720p · 60 fps' },
  '720p30': { w: 1280, h: 720, fps: 30, kbps: 3000, label: '720p · 30 fps' },
};
const ENC_NAMES = {
  h264_nvenc: 'Видеокарта NVIDIA (NVENC)',
  h264_amf: 'Видеокарта AMD (AMF)',
  h264_qsv: 'Intel Quick Sync',
  libx264: 'Процессор (x264)',
};

const STORE = 'nova-studio-v1';
const DEFAULTS = {
  server: 'rtmp://live.twitch.tv/app', quality: '1080p30', bitrate: 6000, encoder: 'auto',
  micId: 'none', micVol: 1, micNoise: true, gameVol: 1, alertVol: 1, avOffset: 0,
  replayOn: true, clipLen: 30, globalF9: true, recScene: true,
  sources: [],
};
const SS = (() => {
  try { return { ...DEFAULTS, ...JSON.parse(localStorage.getItem(STORE) || '{}') }; }
  catch { return { ...DEFAULTS }; }
})();
if (!QUALITY[SS.quality]) SS.quality = '1080p30';
const save = () => { try { localStorage.setItem(STORE, JSON.stringify(SS)); } catch { /* ignore */ } };
const uid = () => Math.random().toString(36).slice(2, 10);

/* ================= Сцена: слой поверх видео ================= */

const OW = 1920;
const OH = 1080;
const ovl = $('#ovl');
const octx = ovl.getContext('2d');
const editLayer = $('#editLayer');
const stage = $('#stage');

function layoutOverlay() {
  const sw = stage.clientWidth;
  const sh = stage.clientHeight;
  const ar = 16 / 9;
  const fit = core.S.fit;
  let w;
  let h;
  if (fit === 'fill') { w = sw; h = sh; }
  else if (fit === 'cover') { if (sw / sh > ar) { w = sw; h = sw / ar; } else { h = sh; w = sh * ar; } }
  else if (sw / sh > ar) { h = sh; w = sh * ar; }
  else { w = sw; h = sw / ar; }
  const css = { left: `${(sw - w) / 2}px`, top: `${(sh - h) / 2}px`, width: `${w}px`, height: `${h}px` };
  Object.assign(ovl.style, css);
  Object.assign(editLayer.style, css);
}
new ResizeObserver(layoutOverlay).observe(stage);
new MutationObserver(() => {
  layoutOverlay();
  // Настройки и студия не открываются одновременно
  if (app.classList.contains('drawer-open') && app.classList.contains('studio-open')) app.classList.remove('studio-open');
}).observe(app, { attributes: true, attributeFilter: ['class'] });

/* ---------- Источники: данные времени выполнения ---------- */

const rt = new Map();

function createRuntime(s) {
  const r = { type: s.type };
  if (s.type === 'browser') {
    r.canvas = document.createElement('canvas');
    r.ctx = r.canvas.getContext('2d');
    r.hasFrame = false;
  } else if (s.type === 'webcam') {
    r.video = document.createElement('video');
    r.video.muted = true;
    r.video.playsInline = true;
    r.deviceId = null;
  } else if (s.type === 'chat') {
    r.msgs = [];
    r.channel = null;
  }
  return r;
}

function destroyRuntime(r) {
  if (r.stream) r.stream.getTracks().forEach((t) => t.stop());
  if (r.chat) r.chat.close();
}

async function syncWebcam(s, r) {
  const want = s.visible ? (s.deviceId || 'default') : null;
  if (want === r.deviceId) return;
  r.deviceId = want;
  if (r.stream) { r.stream.getTracks().forEach((t) => t.stop()); r.stream = null; }
  if (!want) return;
  try {
    r.stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: {
        deviceId: s.deviceId ? { exact: s.deviceId } : undefined,
        width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 },
      },
    });
    r.video.srcObject = r.stream;
    r.video.play().catch(() => {});
  } catch (e) {
    r.deviceId = null;
    toast(`Веб-камера не открылась: ${e.name === 'NotReadableError' ? 'занята другой программой' : e.message}`, 'warn');
  }
}

function syncChat(s, r) {
  const ch = (s.channel || '').trim().toLowerCase().replace(/^#/, '').replace(/^https?:\/\/(www\.)?twitch\.tv\//, '').split(/[/?]/)[0];
  const want = s.visible && /^[a-z0-9_]{3,25}$/.test(ch) ? ch : null;
  if (want === r.channel) return;
  if (r.chat) { r.chat.close(); r.chat = null; }
  r.channel = want;
  r.msgs = [];
  if (!want) return;
  r.chat = new TwitchChat(want, (m) => {
    r.msgs.push(m);
    if (r.msgs.length > 60) r.msgs.shift();
  }, (user, msgId) => {
    r.msgs = r.msgs.filter((m) => (msgId ? m.id !== msgId : user ? m.user !== user : false));
  });
  r.msgs.push({ id: 'hello', user: 'lumo', name: 'Lumo', color: '#8a7dff', text: `чат #${want} подключён — сообщения появятся здесь`, t: performance.now() });
}

let syncTimer = 0;
function syncSources() {
  clearTimeout(syncTimer);
  syncTimer = setTimeout(() => {
    const ids = new Set(SS.sources.map((s) => s.id));
    for (const [id, r] of rt) if (!ids.has(id)) { destroyRuntime(r); rt.delete(id); }
    for (const s of SS.sources) {
      let r = rt.get(s.id);
      if (!r) { r = createRuntime(s); rt.set(s.id, r); }
      if (s.type === 'webcam') syncWebcam(s, r);
      if (s.type === 'chat') syncChat(s, r);
    }
    api.overlays.sync(SS.sources.filter((s) => s.type === 'browser').map((s) => ({
      id: s.id, url: s.url, w: s.pw, h: s.ph, visible: s.visible,
    })));
    if (app.classList.contains('editing')) renderEditBoxes();
  }, 250);
}

// Кадры браузерных источников приходят из скрытых окон в формате BGRA
api.overlays.onFrame((m) => {
  const r = rt.get(m.id);
  if (!r || r.type !== 'browser' || !m.data) return;
  const len = m.w * m.h * 4;
  if (m.data.byteLength < len) return;
  const px = new Uint8ClampedArray(m.data.buffer, m.data.byteOffset, len);
  for (let i = 0; i < len; i += 4) {
    const b = px[i];
    px[i] = px[i + 2];
    px[i + 2] = b;
  }
  if (r.canvas.width !== m.w || r.canvas.height !== m.h) { r.canvas.width = m.w; r.canvas.height = m.h; }
  r.ctx.putImageData(new ImageData(px, m.w, m.h), 0, 0);
  r.hasFrame = true;
});
api.overlays.onError((m) => {
  const s = SS.sources.find((x) => x.id === m.id);
  toast(`Виджет «${s ? s.name : ''}» не загрузился: ${m.error}`, 'err');
});

/* ---------- Чат Twitch (анонимное чтение через IRC) ---------- */

function unescapeTag(v) {
  return v.replace(/\\(.)/g, (_m, c) => ({ s: ' ', ':': ';', '\\': '\\', r: '\r', n: '\n' }[c] ?? c));
}

function parseIrc(line) {
  let rest = line;
  const tags = {};
  if (rest[0] === '@') {
    const i = rest.indexOf(' ');
    for (const kv of rest.slice(1, i).split(';')) {
      const j = kv.indexOf('=');
      if (j > 0) tags[kv.slice(0, j)] = unescapeTag(kv.slice(j + 1));
    }
    rest = rest.slice(i + 1);
  }
  let prefix = null;
  if (rest[0] === ':') {
    const i = rest.indexOf(' ');
    prefix = rest.slice(1, i);
    rest = rest.slice(i + 1);
  }
  let trailing = null;
  const ti = rest.indexOf(' :');
  if (ti >= 0) { trailing = rest.slice(ti + 2); rest = rest.slice(0, ti); }
  const parts = rest.split(' ');
  return { tags, prefix, command: parts[0], params: parts.slice(1), trailing };
}

class TwitchChat {
  constructor(channel, onMsg, onClear) {
    this.ch = channel;
    this.onMsg = onMsg;
    this.onClear = onClear;
    this.backoff = 1000;
    this.closed = false;
    this.connect();
  }

  connect() {
    if (this.closed) return;
    const ws = new WebSocket('wss://irc-ws.chat.twitch.tv:443');
    this.ws = ws;
    ws.onopen = () => {
      ws.send('CAP REQ :twitch.tv/tags twitch.tv/commands');
      ws.send('PASS SCHMOOPIIE');
      ws.send(`NICK justinfan${10000 + Math.floor(Math.random() * 80000)}`);
      ws.send(`JOIN #${this.ch}`);
      this.backoff = 1000;
    };
    ws.onmessage = (e) => {
      for (const line of String(e.data).split('\r\n')) if (line) this.handle(line);
    };
    ws.onclose = () => {
      if (this.closed) return;
      setTimeout(() => this.connect(), this.backoff);
      this.backoff = Math.min(30000, this.backoff * 2);
    };
    ws.onerror = () => {};
  }

  handle(line) {
    if (line.startsWith('PING')) { try { this.ws.send('PONG :tmi.twitch.tv'); } catch { /* ignore */ } return; }
    const m = parseIrc(line);
    if (m.command === 'PRIVMSG') {
      let text = m.trailing || '';
      if (text.startsWith('\x01ACTION ')) text = text.slice(8).replace(/\x01$/, '');
      const user = (m.prefix || '').split('!')[0];
      this.onMsg({ id: m.tags.id, user, name: m.tags['display-name'] || user, color: m.tags.color, text, t: performance.now() });
    } else if (m.command === 'CLEARCHAT') {
      this.onClear(m.trailing ? m.trailing.toLowerCase() : null, null);
    } else if (m.command === 'CLEARMSG') {
      this.onClear(null, m.tags['target-msg-id']);
    }
  }

  close() {
    this.closed = true;
    try { if (this.ws) this.ws.close(); } catch { /* ignore */ }
  }
}

/* ---------- Рисование сцены ---------- */

const NAME_COLORS = ['#8a7dff', '#5b9dff', '#45e3a0', '#f5c451', '#ff7a7a', '#c38bff', '#7fd3ff', '#9fe36b'];
function nameColor(m) {
  if (m.color && /^#[0-9a-f]{6}$/i.test(m.color)) {
    const n = parseInt(m.color.slice(1), 16);
    const lum = 0.299 * (n >> 16) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255);
    if (lum > 90) return m.color;
  }
  let h = 0;
  for (const ch of m.user || m.name || '') h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return NAME_COLORS[h % NAME_COLORS.length];
}

function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

function layoutMessage(m, maxW, fs) {
  const key = `${Math.round(maxW)}|${fs}`;
  if (m._key === key) return m._lines;
  const bold = `800 ${fs}px Montserrat, "Segoe UI", sans-serif`;
  const reg = `600 ${fs}px Montserrat, "Segoe UI", sans-serif`;
  const color = nameColor(m);
  const lines = [];
  let line = [];
  let x = 0;
  const place = (t, font, c) => {
    octx.font = font;
    let w = octx.measureText(t).width;
    if (/^\s+$/.test(t)) { if (x > 0 && x + w <= maxW) { x += w; } return; }
    if (x > 0 && x + w > maxW) { lines.push(line); line = []; x = 0; }
    // слишком длинное слово — режем по буквам
    while (w > maxW && t.length > 1) {
      let n = t.length;
      while (n > 1 && octx.measureText(t.slice(0, n)).width > maxW) n--;
      line.push({ t: t.slice(0, n), f: font, c, x });
      lines.push(line); line = []; x = 0;
      t = t.slice(n);
      w = octx.measureText(t).width;
    }
    line.push({ t, f: font, c, x });
    x += w;
  };
  place(`${m.name}:`, bold, color);
  place(' ', reg, '#fff');
  for (const part of m.text.split(/(\s+)/)) if (part) place(part, reg, '#f4f0ff');
  if (line.length) lines.push(line);
  m._key = key;
  m._lines = lines;
  return lines;
}

function drawChat(s, r, x, y, w, h, now) {
  const fs = s.font || 26;
  const pad = Math.round(fs * 0.55);
  const lh = Math.round(fs * 1.3);
  const gap = Math.round(fs * 0.3);
  octx.save();
  octx.beginPath();
  octx.rect(x, y, w, h);
  octx.clip();
  octx.textBaseline = 'alphabetic';
  let bottom = y + h;
  for (let i = r.msgs.length - 1; i >= 0; i--) {
    const m = r.msgs[i];
    const age = (now - m.t) / 1000;
    let alpha = 1;
    if (m.id === 'hello') {
      if (age > 9) continue;
      if (age > 8) alpha = 9 - age;
    } else if (s.fade > 0) {
      if (age > s.fade + 1) continue;
      if (age > s.fade) alpha = 1 - (age - s.fade);
    }
    const lines = layoutMessage(m, w - pad * 2 - 6, fs);
    const bh = lines.length * lh + pad;
    const top = bottom - bh;
    if (top + bh < y) break;
    // появление снизу
    const enter = Math.min(1, age / 0.25);
    octx.globalAlpha = alpha * enter;
    const ty = top + (1 - enter) * 20;
    roundRect(octx, x, ty, w, bh, Math.round(fs * 0.5));
    octx.fillStyle = 'rgba(10, 12, 20, 0.66)';
    octx.fill();
    octx.fillStyle = nameColor(m);
    octx.fillRect(x, ty + 6, 4, bh - 12);
    lines.forEach((ln, li) => {
      const by = ty + pad / 2 + lh * li + fs;
      for (const run of ln) {
        octx.font = run.f;
        octx.fillStyle = run.c;
        octx.fillText(run.t, x + pad + 6 + run.x, by);
      }
    });
    bottom = top - gap;
  }
  octx.restore();
  octx.globalAlpha = 1;
}

function drawContain(img, iw, ih, x, y, w, h) {
  const k = Math.min(w / iw, h / ih);
  const dw = iw * k;
  const dh = ih * k;
  octx.drawImage(img, x + (w - dw) / 2, y + (h - dh) / 2, dw, dh);
}

function drawWebcam(r, x, y, w, h) {
  const v = r.video;
  if (v.readyState < 2 || !v.videoWidth) return;
  const k = Math.max(w / v.videoWidth, h / v.videoHeight);
  const sw = w / k;
  const sh = h / k;
  octx.save();
  roundRect(octx, x, y, w, h, 18);
  octx.clip();
  octx.drawImage(v, (v.videoWidth - sw) / 2, (v.videoHeight - sh) / 2, sw, sh, x, y, w, h);
  octx.restore();
  roundRect(octx, x, y, w, h, 18);
  octx.lineWidth = 4;
  octx.strokeStyle = '#8a7dff';
  octx.shadowColor = 'rgba(138, 125, 255, 0.6)';
  octx.shadowBlur = 12;
  octx.stroke();
  octx.shadowBlur = 0;
}

let lastOverlayDraw = 0;
let overlayEmpty = true;
function drawOverlay(now) {
  const visible = SS.sources.filter((s) => s.visible);
  if (!visible.length) {
    if (!overlayEmpty) { octx.clearRect(0, 0, OW, OH); overlayEmpty = true; }
    return;
  }
  overlayEmpty = false;
  octx.clearRect(0, 0, OW, OH);
  for (const s of visible) {
    const r = rt.get(s.id);
    if (!r) continue;
    const x = s.x * OW;
    const y = s.y * OH;
    const w = s.w * OW;
    const h = s.h * OH;
    if (s.type === 'browser' && r.hasFrame) drawContain(r.canvas, r.canvas.width, r.canvas.height, x, y, w, h);
    else if (s.type === 'webcam') drawWebcam(r, x, y, w, h);
    else if (s.type === 'chat') drawChat(s, r, x, y, w, h, now);
  }
}

/* ================= Микс звука для эфира ================= */

const mix = { ctx: null };

function ensureMix() {
  if (mix.ctx) return;
  const ctx = new AudioContext({ latencyHint: 'playback', sampleRate: 48000 });
  mix.ctx = ctx;
  mix.dest = ctx.createMediaStreamDestination();
  mix.gameGain = ctx.createGain();
  mix.delay = ctx.createDelay(1.0);
  mix.gameGain.connect(mix.delay);
  mix.delay.connect(mix.dest);
  mix.micGain = ctx.createGain();
  mix.micGain.connect(mix.dest);
  mix.micAnalyser = ctx.createAnalyser();
  mix.micAnalyser.fftSize = 512;
  mix.alertGain = ctx.createGain();
  mix.alertGain.connect(mix.dest);
  mix.alertGain.connect(ctx.destination); // алерты слышно и тебе
  applyMix();
}

function applyMix() {
  if (!mix.ctx) return;
  const t = mix.ctx.currentTime;
  mix.gameGain.gain.setTargetAtTime(SS.gameVol, t, 0.03);
  mix.micGain.gain.setTargetAtTime(SS.micVol, t, 0.03);
  mix.alertGain.gain.setTargetAtTime(SS.alertVol, t, 0.03);
  mix.delay.delayTime.setTargetAtTime(SS.avOffset / 1000, t, 0.05);
}

function detachGame() {
  if (mix.gameSrc) { try { mix.gameSrc.disconnect(); } catch { /* ignore */ } mix.gameSrc = null; }
  if (mix.gameOwn && mix.gameStream) mix.gameStream.getTracks().forEach((t) => t.stop());
  mix.gameStream = null;
  mix.gameOwn = false;
}

async function attachGameAudio() {
  detachGame();
  if (!prog.active) return;
  const { st, S, native } = core;
  let stream = st.audioStream;
  let own = false;
  if (!stream) {
    const devs = st.devices.audio;
    let dev = null;
    if (native.running && native.info) {
      const name = native.info.captureName;
      dev = devs.find((d) => d.label === name) || devs.find((d) => d.label && (d.label.includes(name) || name.includes(d.label)));
    }
    if (!dev) dev = devs.find((d) => d.deviceId === S.audioId);
    if (dev) {
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          video: false,
          audio: { deviceId: { exact: dev.deviceId }, echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: { ideal: 2 } },
        });
        own = true;
      } catch {
        toast('Звук игры не попадёт в эфир: аудиовход карты занят', 'warn');
      }
    }
  }
  if (!stream || !prog.active) { if (own && stream) stream.getTracks().forEach((t) => t.stop()); return; }
  mix.gameStream = stream;
  mix.gameOwn = own;
  mix.gameSrc = mix.ctx.createMediaStreamSource(stream);
  mix.gameSrc.connect(mix.gameGain);
}

let micKey = null;
async function refreshMic() {
  const need = SS.micId !== 'none' && (prog.active || app.classList.contains('studio-open'));
  const key = need ? `${SS.micId}|${SS.micNoise}` : null;
  if (key === micKey) return;
  micKey = key;
  if (mix.micSrc) { try { mix.micSrc.disconnect(); } catch { /* ignore */ } mix.micSrc = null; }
  if (mix.micStream) { mix.micStream.getTracks().forEach((t) => t.stop()); mix.micStream = null; }
  if (!need) return;
  ensureMix();
  try {
    mix.micStream = await navigator.mediaDevices.getUserMedia({
      video: false,
      audio: {
        deviceId: SS.micId === 'default' ? undefined : { exact: SS.micId },
        noiseSuppression: SS.micNoise, echoCancellation: SS.micNoise, autoGainControl: SS.micNoise,
      },
    });
    if (micKey !== key) { mix.micStream.getTracks().forEach((t) => t.stop()); mix.micStream = null; return; }
    mix.micSrc = mix.ctx.createMediaStreamSource(mix.micStream);
    mix.micSrc.connect(mix.micGain);
    mix.micSrc.connect(mix.micAnalyser);
  } catch (e) {
    micKey = null;
    toast(`Микрофон не открылся: ${e.message}`, 'warn');
  }
}

// Звуки алертов из виджетов
api.overlays.onSound(async (m) => {
  const s = SS.sources.find((x) => x.id === m.id);
  if (!s || !s.visible || !m.buf) return;
  ensureMix();
  try {
    const ab = m.buf instanceof ArrayBuffer ? m.buf : m.buf.buffer.slice(m.buf.byteOffset, m.buf.byteOffset + m.buf.byteLength);
    const audio = await mix.ctx.decodeAudioData(ab);
    const n = mix.ctx.createBufferSource();
    n.buffer = audio;
    const g = mix.ctx.createGain();
    g.gain.value = (m.vol ?? 1) * (s.vol ?? 1);
    n.connect(g);
    g.connect(mix.alertGain);
    n.start();
  } catch { /* формат не поддерживается */ }
});

/* ================= Программа: сцена для эфира, клипов и записи ================= */

const prog = { active: false, consumers: new Set(), vfc: 0, timer: 0, lastDraw: 0 };

function drawProgram() {
  if (!prog.active) return;
  const { g, canvas: c } = prog;
  if (video.readyState >= 2 && video.videoWidth && video.srcObject) g.drawImage(video, 0, 0, c.width, c.height);
  else { g.fillStyle = '#07080c'; g.fillRect(0, 0, c.width, c.height); }
  if (!overlayEmpty) g.drawImage(ovl, 0, 0, c.width, c.height);
  prog.lastDraw = performance.now();
}

async function startProgram() {
  const q = QUALITY[SS.quality];
  const c = document.createElement('canvas');
  c.width = q.w;
  c.height = q.h;
  prog.canvas = c;
  prog.g = c.getContext('2d', { alpha: false });
  prog.q = q;
  prog.stream = c.captureStream(q.fps);
  prog.active = true;
  ensureMix();
  if (mix.ctx.state === 'suspended') await mix.ctx.resume().catch(() => {});
  prog.stream.addTrack(mix.dest.stream.getAudioTracks()[0]);
  drawProgram();
  const onFrame = () => {
    if (!prog.active) return;
    drawProgram();
    prog.vfc = video.requestVideoFrameCallback(onFrame);
  };
  prog.vfc = video.requestVideoFrameCallback(onFrame);
  // если сигнала нет — рисуем сцену по таймеру, чтобы эфир не замирал
  prog.timer = setInterval(() => { if (performance.now() - prog.lastDraw > 150) drawProgram(); }, 1000 / q.fps);
  await attachGameAudio();
  await refreshMic();
}

function stopProgram() {
  if (!prog.active) return;
  prog.active = false;
  clearInterval(prog.timer);
  if (prog.vfc) { video.cancelVideoFrameCallback(prog.vfc); prog.vfc = 0; }
  prog.stream.getVideoTracks().forEach((t) => t.stop()); // аудиодорожка микса общая — её не останавливаем
  prog.stream = null;
  detachGame();
  refreshMic();
}

async function acquireProgram(who) {
  prog.consumers.add(who);
  if (!prog.active) await startProgram();
  return prog.stream;
}

function releaseProgram(who) {
  prog.consumers.delete(who);
  if (!prog.consumers.size) stopProgram();
}

let reattachTimer = 0;
const reattachGame = () => {
  clearTimeout(reattachTimer);
  reattachTimer = setTimeout(() => { if (prog.active) attachGameAudio(); }, 400);
};
window.addEventListener('nova:audio', reattachGame);

/* ================= Выходы: эфир и буфер клипов ================= */

const outs = { stream: null, replay: null };
const MIMES = ['video/webm;codecs=h264,opus', 'video/webm;codecs=avc1,opus', 'video/webm;codecs=vp8,opus', 'video/webm'];

async function startOut(kind, opts, timeslice) {
  const q = QUALITY[SS.quality];
  const stream = await acquireProgram(kind);
  const r = await api.out.start({ kind, fps: q.fps, encoder: SS.encoder, ...opts });
  if (!r.ok) { releaseProgram(kind); throw new Error(r.error); }
  let rec;
  try {
    rec = new MediaRecorder(stream, {
      mimeType: MIMES.find((m) => MediaRecorder.isTypeSupported(m)) || undefined,
      videoBitsPerSecond: q.h >= 1080 ? 25e6 : 12e6,
      audioBitsPerSecond: 256000,
    });
  } catch (e) {
    api.out.stop(r.id);
    releaseProgram(kind);
    throw e;
  }
  let queue = Promise.resolve();
  rec.ondataavailable = (e) => {
    if (!e.data || !e.data.size) return;
    const blob = e.data;
    queue = queue.then(async () => api.out.chunk(r.id, await blob.arrayBuffer())).catch(() => {});
  };
  rec.onstop = async () => {
    await queue;
    api.out.stop(r.id);
    releaseProgram(kind);
  };
  rec.start(timeslice);
  const o = { id: r.id, kind, rec, encoder: r.encoder, startedAt: Date.now(), stats: null };
  outs[kind] = o;
  return o;
}

function stopOut(kind) {
  const o = outs[kind];
  if (!o) return;
  outs[kind] = null;
  try {
    if (o.rec.state !== 'inactive') o.rec.stop();
    else { api.out.stop(o.id); releaseProgram(kind); }
  } catch {
    api.out.stop(o.id);
    releaseProgram(kind);
  }
}

api.out.onStatus((m) => {
  const o = outs[m.kind];
  if (o && o.id === m.id) o.stats = m;
  if (m.kind === 'stream') updateLiveUi();
});

api.out.onEnded((m) => {
  const o = outs[m.kind];
  if (!o || o.id !== m.id) return;
  outs[m.kind] = null;
  try { if (o.rec.state !== 'inactive') o.rec.stop(); } catch { /* ignore */ }
  if (!m.expected) {
    const why = (m.error || '').split('\n').pop() || `код ${m.code}`;
    toast(m.kind === 'stream' ? `Эфир прервался: ${why}` : `Буфер клипов остановился: ${why}`, 'err');
  }
  updateLiveUi();
  updateReplayUi();
});

/* ---------- Эфир ---------- */

const btnLive = $('#btnLive');
let liveTimer = 0;

function fmtTime(ms) {
  const s = Math.floor(ms / 1000);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(Math.floor(s / 3600))}:${p(Math.floor((s % 3600) / 60))}:${p(s % 60)}`;
}

function updateLiveUi() {
  const o = outs.stream;
  app.classList.toggle('streaming', !!o);
  $('#btnLiveText').textContent = o ? 'Закончить' : 'В эфир';
  $('#selQuality').disabled = !!(o || outs.replay);
  if (o) {
    const s = o.stats;
    $('#liveText').textContent = `В ЭФИРЕ ${fmtTime(Date.now() - o.startedAt)}${s ? ` · ${Math.round(s.kbps)} кбит/с` : ''}`;
    $('#liveStats').textContent = s
      ? `${ENC_NAMES[o.encoder] || o.encoder} · ${Math.round(s.fps)} fps · ${Math.round(s.kbps)} кбит/с · скорость ${s.speed.toFixed(2)}x${s.drop ? ` · пропущено кадров: ${s.drop}` : ''}`
      : `Подключаемся… (${ENC_NAMES[o.encoder] || o.encoder})`;
    if (!liveTimer) liveTimer = setInterval(updateLiveUi, 1000);
  } else {
    clearInterval(liveTimer);
    liveTimer = 0;
    $('#liveStats').textContent = '';
  }
}

async function toggleLive() {
  if (outs.stream) {
    stopOut('stream');
    updateLiveUi();
    toast('Эфир завершён', 'ok');
    return;
  }
  if (!(await api.studio.hasKey())) {
    toast('Сначала вставь ключ трансляции в Студии', 'warn');
    openStudio(true);
    window.LumoTabs.reveal($('#inKey'));
    setTimeout(() => $('#inKey').focus(), 300);
    return;
  }
  if (!core.isLive()) toast('Картинки с карты пока нет — в эфир пойдёт только сцена', 'warn');
  btnLive.disabled = true;
  try {
    await startOut('stream', { server: SS.server, kbps: SS.bitrate }, 250);
    toast('Ты в эфире! 🔴', 'ok');
  } catch (e) {
    toast(`Эфир не запустился: ${e.message}`, 'err');
  } finally {
    btnLive.disabled = false;
    updateLiveUi();
  }
}

/* ---------- Клипы ---------- */

let replayBusy = false;
function updateReplayUi() {
  app.classList.toggle('replaying', !!outs.replay);
  $('#selQuality').disabled = !!(outs.stream || outs.replay);
}

async function syncReplay() {
  if (replayBusy) return;
  const want = SS.replayOn && core.isLive();
  replayBusy = true;
  try {
    if (want && !outs.replay) {
      const q = QUALITY[SS.quality];
      await startOut('replay', { bufferSec: Math.max(30, SS.clipLen) + 6, kbps: q.h >= 1080 ? 16000 : 10000 }, 1000);
    } else if (!want && outs.replay) {
      stopOut('replay');
    }
  } catch (e) {
    toast(`Буфер клипов не запустился: ${e.message}`, 'warn');
  } finally {
    replayBusy = false;
    updateReplayUi();
  }
}

async function saveClip() {
  if (!outs.replay) {
    toast(SS.replayOn ? 'Буфер клипов запустится, когда пойдёт картинка с карты' : 'Включи «Буфер клипов» в Студии', 'warn');
    return;
  }
  const r = await api.out.clip(SS.clipLen);
  if (r.ok) toast(`Клип сохранён (${r.seconds} с)`, 'ok', { label: 'Показать', fn: () => api.showInFolder(r.file) });
  else toast(`Клип не сохранился: ${r.error}`, 'err');
}

window.addEventListener('nova:phase', () => setTimeout(syncReplay, 300));

/* ================= Панель «Студия» ================= */

function openStudio(v) {
  if (v) core.openSettings(false);
  app.classList.toggle('studio-open', v);
  if (v) { loadKeyState(); loadEncoders(); fillMics(); }
  refreshMic();
  if (!v) core.poke();
}

async function loadKeyState() {
  const has = await api.studio.hasKey();
  $('#keyState').textContent = has
    ? '✓ Ключ сохранён и зашифрован. Вставь новый, чтобы заменить, или сохрани пустое поле, чтобы удалить.'
    : 'Twitch → Панель автора → Настройки → Трансляция → Основной ключ трансляции';
}

let encodersLoaded = false;
async function loadEncoders() {
  if (encodersLoaded) return;
  encodersLoaded = true;
  const sel = $('#selEncoder');
  sel.replaceChildren(new Option('Определяем…', 'auto'));
  const r = await api.studio.encoders();
  const list = r && r.ok ? r.list : [];
  sel.replaceChildren(
    new Option(list.length ? `Авто — ${ENC_NAMES[list[0]] || list[0]}` : 'Авто', 'auto'),
    ...list.map((e) => new Option(ENC_NAMES[e] || e, e)),
  );
  sel.value = list.includes(SS.encoder) ? SS.encoder : 'auto';
  if (r && !r.ok) toast('ffmpeg не найден — пересобери программу через build.cmd', 'err');
}

async function fillMics() {
  const devs = (await navigator.mediaDevices.enumerateDevices())
    .filter((d) => d.kind === 'audioinput' && d.deviceId !== 'communications');
  const sel = $('#selMic');
  sel.replaceChildren(
    new Option('Без микрофона', 'none'),
    ...devs.map((d) => new Option(d.deviceId === 'default' ? `По умолчанию — ${d.label.replace(/^По умолчанию - |^Default - /, '')}` : (d.label || 'Микрофон'), d.deviceId)),
  );
  sel.value = devs.some((d) => d.deviceId === SS.micId) ? SS.micId : 'none';
}

function setRange(el, v) {
  el.value = v;
  el.style.setProperty('--val', (v / el.max) * 100);
}

function initStudioUi() {
  $('#inServer').value = SS.server;
  $('#selQuality').replaceChildren(...Object.entries(QUALITY).map(([k, q]) => new Option(q.label, k)));
  $('#selQuality').value = SS.quality;
  $('#inBitrate').value = SS.bitrate;
  setRange($('#volMic'), Math.round(SS.micVol * 100));
  setRange($('#volGame'), Math.round(SS.gameVol * 100));
  setRange($('#volAlerts'), Math.round(SS.alertVol * 100));
  setRange($('#avOffset'), SS.avOffset);
  $('#avOffsetVal').textContent = `${SS.avOffset} мс`;
  $('#chkMicNoise').checked = SS.micNoise;
  $('#chkReplay').checked = SS.replayOn;
  $('#selClipLen').value = String(SS.clipLen);
  $('#chkGlobalF9').checked = SS.globalF9;
  $('#chkRecScene').checked = SS.recScene;
  renderSourceList();
}

$('#btnStudio').addEventListener('click', () => openStudio(!app.classList.contains('studio-open')));
$('#btnStudioClose').addEventListener('click', () => openStudio(false));
$('#scrim').addEventListener('click', () => { if (app.classList.contains('studio-open')) openStudio(false); });
btnLive.addEventListener('click', toggleLive);
$('#btnClip').addEventListener('click', saveClip);
$('#btnClip2').addEventListener('click', saveClip);

$('#inServer').addEventListener('change', (e) => { SS.server = e.target.value.trim() || DEFAULTS.server; e.target.value = SS.server; save(); });
$('#btnSaveKey').addEventListener('click', async () => {
  const r = await api.studio.setKey($('#inKey').value);
  if (!r.ok) { toast(r.error, 'err'); return; }
  $('#inKey').value = '';
  toast(r.has ? 'Ключ сохранён' : 'Ключ удалён', 'ok');
  loadKeyState();
});
$('#selQuality').addEventListener('change', (e) => {
  const old = QUALITY[SS.quality];
  SS.quality = e.target.value;
  if (SS.bitrate === old.kbps) { SS.bitrate = QUALITY[SS.quality].kbps; $('#inBitrate').value = SS.bitrate; }
  save();
});
$('#inBitrate').addEventListener('change', (e) => {
  SS.bitrate = Math.min(12000, Math.max(1000, Math.round(Number(e.target.value) || 6000)));
  e.target.value = SS.bitrate;
  save();
});
$('#selEncoder').addEventListener('change', (e) => { SS.encoder = e.target.value; save(); });
$('#selMic').addEventListener('change', (e) => { SS.micId = e.target.value; save(); refreshMic(); });
$('#chkMicNoise').addEventListener('change', (e) => { SS.micNoise = e.target.checked; save(); refreshMic(); });
for (const [id, key] of [['volMic', 'micVol'], ['volGame', 'gameVol'], ['volAlerts', 'alertVol']]) {
  $(`#${id}`).addEventListener('input', (e) => {
    SS[key] = e.target.value / 100;
    e.target.style.setProperty('--val', (e.target.value / e.target.max) * 100);
    save();
    applyMix();
  });
}
$('#avOffset').addEventListener('input', (e) => {
  SS.avOffset = Number(e.target.value);
  e.target.style.setProperty('--val', (SS.avOffset / 500) * 100);
  $('#avOffsetVal').textContent = `${SS.avOffset} мс`;
  save();
  applyMix();
});
$('#chkReplay').addEventListener('change', (e) => { SS.replayOn = e.target.checked; save(); syncReplay(); });
$('#selClipLen').addEventListener('change', (e) => {
  SS.clipLen = Number(e.target.value);
  save();
  if (outs.replay) { stopOut('replay'); setTimeout(syncReplay, 800); } // перезапуск с новым размером буфера
});
$('#chkGlobalF9').addEventListener('change', (e) => { SS.globalF9 = e.target.checked; save(); api.studio.hotkeys(SS.globalF9); });
$('#chkRecScene').addEventListener('change', (e) => { SS.recScene = e.target.checked; save(); });

api.studio.onHotkey((name) => { if (name === 'clip') saveClip(); });
document.addEventListener('keydown', (e) => {
  const t = e.target;
  if (t.tagName === 'INPUT' && t.type !== 'range' && t.type !== 'checkbox') return;
  if (e.key === 'F9' && !SS.globalF9) { saveClip(); e.preventDefault(); }
  if (e.key === 'Escape') {
    if (app.classList.contains('editing')) exitEdit();
    else if (app.classList.contains('studio-open')) openStudio(false);
  }
});

/* ---------- Список источников ---------- */

const TYPE_NAMES = { chat: 'Чат', browser: 'Виджет', webcam: 'Камера' };

function addSource(type) {
  const s = { id: uid(), type, visible: true, vol: 1 };
  if (type === 'chat') Object.assign(s, { name: 'Чат Twitch', channel: 'baramobatare', font: 26, fade: 0, x: 0.7, y: 0.28, w: 0.28, h: 0.56 });
  if (type === 'browser') {
    Object.assign(s, { name: 'Донаты', url: '', pw: 800, ph: 600, x: 0.3, y: 0.03, w: 0.4 });
    s.h = (s.w * OW * (s.ph / s.pw)) / OH;
  }
  if (type === 'webcam') {
    Object.assign(s, { name: 'Веб-камера', deviceId: '', x: 0.76, y: 0.7, w: 0.22 });
    s.h = (s.w * OW * (9 / 16)) / OH;
  }
  SS.sources.push(s);
  save();
  renderSourceList();
  syncSources();
}

function field(label, input) {
  const l = document.createElement('label');
  const span = document.createElement('span');
  span.textContent = label;
  l.append(span, input);
  return l;
}

function mkInput(type, value, onChange, attrs = {}) {
  const i = document.createElement('input');
  i.type = type;
  i.value = value ?? '';
  i.spellcheck = false;
  Object.assign(i, attrs);
  i.addEventListener('change', () => onChange(i.value, i));
  return i;
}

async function webcamSelect(s) {
  const sel = document.createElement('select');
  const cams = (await navigator.mediaDevices.enumerateDevices())
    .filter((d) => d.kind === 'videoinput' && d.deviceId !== core.S.videoId);
  sel.append(new Option('Камера по умолчанию', ''), ...cams.map((d) => new Option(d.label || 'Камера', d.deviceId)));
  sel.value = cams.some((d) => d.deviceId === s.deviceId) ? s.deviceId : '';
  sel.addEventListener('change', () => { s.deviceId = sel.value; save(); syncSources(); });
  return sel;
}

function renderSourceList() {
  const list = $('#sourceList');
  list.replaceChildren();
  if (!SS.sources.length) {
    const p = document.createElement('p');
    p.className = 'note';
    p.textContent = 'Пока пусто. Добавь чат, виджет донатов или веб-камеру.';
    list.append(p);
    return;
  }
  for (const s of SS.sources) {
    const card = document.createElement('div');
    card.className = 'src-card';
    const head = document.createElement('div');
    head.className = 'head';
    const tag = document.createElement('span');
    tag.className = 'tag';
    tag.textContent = TYPE_NAMES[s.type];
    const name = mkInput('text', s.name, (v) => { s.name = v.trim() || TYPE_NAMES[s.type]; save(); });
    const vis = document.createElement('label');
    vis.className = 'switch';
    vis.title = 'Показывать';
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = s.visible;
    cb.addEventListener('change', () => { s.visible = cb.checked; save(); syncSources(); });
    vis.append(cb, document.createElement('i'));
    const del = document.createElement('button');
    del.className = 'ibtn small x';
    del.title = 'Удалить';
    del.innerHTML = '<svg viewBox="0 0 24 24"><path d="M3 6h18M8 6V4h8v2M6 6l1 14h10l1-14"/></svg>';
    del.addEventListener('click', () => {
      SS.sources = SS.sources.filter((x) => x !== s);
      save();
      renderSourceList();
      syncSources();
    });
    head.append(tag, name, vis, del);

    const body = document.createElement('div');
    body.className = 'body';
    if (s.type === 'chat') {
      body.append(field('Канал Twitch', mkInput('text', s.channel, (v) => { s.channel = v.trim(); save(); syncSources(); }, { placeholder: 'имя канала' })));
      const size = mkInput('range', s.font, () => {}, { min: 16, max: 48 });
      size.style.setProperty('--val', ((s.font - 16) / 32) * 100);
      size.addEventListener('input', () => { s.font = Number(size.value); size.style.setProperty('--val', ((s.font - 16) / 32) * 100); save(); });
      body.append(field('Размер текста', size));
      const fade = document.createElement('select');
      fade.append(new Option('Не скрывать сообщения', '0'), new Option('Скрывать через 15 с', '15'), new Option('Скрывать через 30 с', '30'), new Option('Скрывать через 60 с', '60'));
      fade.value = String(s.fade);
      fade.addEventListener('change', () => { s.fade = Number(fade.value); save(); });
      body.append(field('Старые сообщения', fade));
    } else if (s.type === 'browser') {
      body.append(field('Ссылка на виджет', mkInput('url', s.url, (v) => { s.url = v.trim(); save(); syncSources(); }, { placeholder: 'https://www.donationalerts.com/widget/alerts?…' })));
      const row = document.createElement('div');
      row.className = 'row2';
      const setSize = () => { save(); syncSources(); };
      row.append(
        field('Ширина страницы', mkInput('number', s.pw, (v, i) => { s.pw = Math.min(3840, Math.max(100, Math.round(Number(v) || 800))); i.value = s.pw; setSize(); })),
        field('Высота страницы', mkInput('number', s.ph, (v, i) => { s.ph = Math.min(2160, Math.max(100, Math.round(Number(v) || 600))); i.value = s.ph; setSize(); })),
      );
      body.append(row);
      const reload = document.createElement('button');
      reload.className = 'btn small';
      reload.textContent = 'Обновить виджет';
      reload.addEventListener('click', () => api.overlays.reload(s.id));
      body.append(reload);
    } else if (s.type === 'webcam') {
      webcamSelect(s).then((sel) => body.prepend(field('Камера', sel)));
    }
    card.append(head, body);
    list.append(card);
  }
}

document.querySelectorAll('[data-add]').forEach((b) => b.addEventListener('click', () => addSource(b.dataset.add)));

/* ---------- Редактор расположения ---------- */

let selected = null;

function enterEdit() {
  if (!SS.sources.some((s) => s.visible)) { toast('Сначала добавь источник в сцену', 'warn'); return; }
  openStudio(false);
  app.classList.add('editing');
  layoutOverlay();
  renderEditBoxes();
}

function exitEdit() {
  app.classList.remove('editing');
  editLayer.replaceChildren();
  save();
  core.poke();
}

function placeBox(box, s) {
  Object.assign(box.style, { left: `${s.x * 100}%`, top: `${s.y * 100}%`, width: `${s.w * 100}%`, height: `${s.h * 100}%` });
}

function renderEditBoxes() {
  editLayer.replaceChildren();
  for (const s of SS.sources) {
    if (!s.visible) continue;
    const box = document.createElement('div');
    box.className = `src-box${selected === s.id ? ' sel' : ''}`;
    const lbl = document.createElement('div');
    lbl.className = 'lbl';
    lbl.textContent = s.name;
    if (s.y < 0.04) Object.assign(lbl.style, { top: '2px', left: '2px', borderRadius: '6px' }); // у верхнего края подпись внутри
    const rz = document.createElement('div');
    rz.className = 'rz';
    box.append(lbl, rz);
    placeBox(box, s);
    box.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      selected = s.id;
      editLayer.querySelectorAll('.src-box').forEach((b) => b.classList.remove('sel'));
      box.classList.add('sel');
      const rect = editLayer.getBoundingClientRect();
      const resize = e.target === rz;
      const start = { mx: e.clientX, my: e.clientY, x: s.x, y: s.y, w: s.w, h: s.h };
      const keepAspect = s.type !== 'chat';
      box.setPointerCapture(e.pointerId);
      const move = (ev) => {
        const dx = (ev.clientX - start.mx) / rect.width;
        const dy = (ev.clientY - start.my) / rect.height;
        if (resize) {
          s.w = Math.min(1 - s.x, Math.max(0.05, start.w + dx));
          s.h = keepAspect ? (start.h * s.w) / start.w : Math.min(1 - s.y, Math.max(0.05, start.h + dy));
        } else {
          s.x = Math.min(1 - s.w, Math.max(0, start.x + dx));
          s.y = Math.min(1 - s.h, Math.max(0, start.y + dy));
        }
        placeBox(box, s);
      };
      const up = () => {
        box.removeEventListener('pointermove', move);
        box.removeEventListener('pointerup', up);
        save();
      };
      box.addEventListener('pointermove', move);
      box.addEventListener('pointerup', up);
    });
    editLayer.append(box);
  }
}

$('#btnEditScene').addEventListener('click', enterEdit);
$('#btnEditDone').addEventListener('click', exitEdit);

/* ================= Главный цикл ================= */

const micBuf = new Float32Array(512);
let micLevel = 0;
function loop(now) {
  if (now - lastOverlayDraw >= 33) {
    lastOverlayDraw = now;
    drawOverlay(now);
  }
  if (app.classList.contains('studio-open')) {
    let lvl = 0;
    if (mix.micSrc) {
      mix.micAnalyser.getFloatTimeDomainData(micBuf);
      for (const v of micBuf) { const a = Math.abs(v); if (a > lvl) lvl = a; }
      lvl = Math.min(1, Math.sqrt(lvl) * SS.micVol);
    }
    micLevel = Math.max(lvl, micLevel * 0.88);
    $('#micMeter').style.setProperty('--level', micLevel.toFixed(3));
  }
  requestAnimationFrame(loop);
}

/* ================= Для ядра (запись со сценой) ================= */

window.NovaStudio = {
  wantsSceneRecording: () => SS.recScene && (SS.sources.some((s) => s.visible) || SS.micId !== 'none'),
  acquireProgram,
  releaseProgram,
};

initStudioUi();
layoutOverlay();
syncSources();
api.studio.hotkeys(SS.globalF9);
ensureMix();
requestAnimationFrame(loop);
setTimeout(syncReplay, 1500);
})();
