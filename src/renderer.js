'use strict';

// Весь код — внутри функции: contextBridge уже создал глобальный `api`,
// а повторное объявление на верхнем уровне ломает скрипт целиком.
(() => {
const api = window.api;
const $ = (s) => document.querySelector(s);

const app = $('#app');
const video = $('#video');
const hud = $('#hud');
const el = {
  status: $('#statusText'), emptyTitle: $('#emptyTitle'), emptyText: $('#emptyText'),
  start: $('#btnStart'), power: $('#btnPower'), mute: $('#btnMute'), volume: $('#volume'),
  meter: $('#meter'), shot: $('#btnShot'), rec: $('#btnRec'), settings: $('#btnSettings'),
  full: $('#btnFull'), close: $('#btnClose'), scrim: $('#scrim'), dock: $('#dock'),
  recTime: $('#recTime'), flash: $('#flash'), toasts: $('#toasts'),
  selVideo: $('#selVideo'), selPreset: $('#selPreset'), selAudio: $('#selAudio'), selOutput: $('#selOutput'),
  segFit: $('#segFit'), selEngine: $('#selEngine'), segBuffer: $('#segBuffer'), chkExclusive: $('#chkExclusive'),
  chkLowLat: $('#chkLowLat'), chkFG: $('#chkFG'), chkFGNv: $('#chkFGNv'), chkFGFast: $('#chkFGFast'),
  btnUpdate: $('#btnUpdate'), updState: $('#updState'), updVersion: $('#updVersion'), chkUpdAuto: $('#chkUpdAuto'), chkAuto: $('#chkAuto'), chkTop: $('#chkTop'), chkHud: $('#chkHud'),
};

/* ================= Настройки ================= */

const PRESETS = {
  '2160p60': { w: 3840, h: 2160, fps: 60, label: '4K (2160p) · 60 fps' },
  '2160p30': { w: 3840, h: 2160, fps: 30, label: '4K (2160p) · 30 fps' },
  '1440p60': { w: 2560, h: 1440, fps: 60, label: '1440p · 60 fps' },
  '1080p120': { w: 1920, h: 1080, fps: 120, label: '1080p · 120 fps' },
  '1080p60': { w: 1920, h: 1080, fps: 60, label: '1080p · 60 fps (рекомендуется)' },
  '720p60': { w: 1280, h: 720, fps: 60, label: '720p · 60 fps' },
};

// Как обычно называются карты захвата в Windows
const CAPTURE_RE = /(elgato|avermedia|live ?gamer|cam ?link|hd60|4k ?(x|s|pro|60)|game ?capture|capture|usb ?video|uvc|hdmi|magewell|ripsaw|ezcap|mirabox|ugreen|grabber|acasis|genki)/i;

const STORE_KEY = 'nova-capture-settings-v1';
const DEFAULTS = {
  videoId: '', audioId: '', outputId: '', preset: '1080p60',
  volume: 0.8, muted: false, fit: 'contain',
  lowLatency: true, autostart: true, onTop: false, showHud: true,
  // прямой звук (WASAPI)
  engine: 'native', nCapId: '', nRenId: '', bufferMs: 20, exclusive: false,
  // генерация кадров в превью
  frameGen: false,
  fgNvidia: true,
  fgFast: false,
  updateAuto: true,
};
const S = loadSettings();

function loadSettings() {
  try { return { ...DEFAULTS, ...JSON.parse(localStorage.getItem(STORE_KEY) || '{}') }; }
  catch { return { ...DEFAULTS }; }
}
function saveSettings() {
  try { localStorage.setItem(STORE_KEY, JSON.stringify(S)); } catch { /* ignore */ }
}

/* ================= Состояние ================= */

const st = {
  phase: 'idle', busy: false, wantRunning: false,
  videoStream: null, audioStream: null,
  ctx: null, ctxLowLat: null, src: null, gain: null, analyser: null,
  devices: { video: [], audio: [], output: [] },
  fps: 0, vfc: 0, level: 0,
  recorder: null, recStartedAt: 0, recTimer: 0,
  retryTimer: 0, errorTitle: '', errorText: '',
  recExtra: null,
  fgDelay: 0, // на сколько мс генерация кадров задерживает картинку — на столько же задерживаем звук
};

// Аудиомодуль LumoAudio.exe: null — ещё не проверяли, true/false — есть/нет
const native = {
  available: null, captures: [], renders: [],
  running: false, info: null, level: 0, bufferedMs: 0, restartTimer: 0,
};
const useNative = () => S.engine === 'native' && native.available === true;

/* ================= UI-состояния ================= */

const PHASE_TEXT = {
  idle: 'ОЖИДАНИЕ', connecting: 'ПОДКЛЮЧЕНИЕ…', live: 'LIVE', lost: 'СИГНАЛ ПОТЕРЯН', error: 'ОШИБКА',
};

function setPhase(p) {
  st.phase = p;
  app.classList.remove('idle', 'connecting', 'live', 'lost', 'error');
  app.classList.add(p);
  el.status.textContent = PHASE_TEXT[p];
  if (p !== 'live') app.classList.remove('ui-hidden');
  updateEmpty();
  updateButtons();
  window.dispatchEvent(new CustomEvent('nova:phase', { detail: p }));
}

function updateEmpty() {
  const texts = {
    idle: ['Подключи PS5 через карту захвата', 'HDMI из PS5 → в карту захвата → USB в компьютер. Звук идёт по тому же кабелю.'],
    connecting: ['Подключаемся…', 'Открываем карту захвата и звук.'],
    lost: ['Сигнал потерян', 'Ждём, пока карта захвата снова появится, — переподключимся сами.'],
    error: [st.errorTitle || 'Не удалось открыть карту', st.errorText || 'Проверь подключение и попробуй снова.'],
  }[st.phase];
  if (texts) {
    el.emptyTitle.textContent = texts[0];
    el.emptyText.textContent = texts[1];
  }
  el.start.disabled = st.phase === 'connecting';
  el.start.textContent = {
    idle: 'Начать трансляцию', connecting: 'Подключение…', lost: 'Переподключить',
    error: 'Попробовать снова', live: 'Начать трансляцию',
  }[st.phase];
}

function updateButtons() {
  const live = st.phase === 'live';
  el.power.classList.toggle('on', live || st.phase === 'connecting');
  el.shot.disabled = !live;
  el.rec.disabled = !live;
  el.rec.classList.toggle('on', !!st.recorder);
  app.classList.toggle('muted', S.muted);
}

/* ================= Устройства ================= */

async function refreshDevices() {
  let list = await navigator.mediaDevices.enumerateDevices();

  // Названия устройств видны только после первого доступа
  if (list.some((d) => (d.kind === 'videoinput' || d.kind === 'audioinput') && !d.label)) {
    for (const c of [{ video: true, audio: true }, { video: true }, { audio: true }]) {
      try {
        const tmp = await navigator.mediaDevices.getUserMedia(c);
        tmp.getTracks().forEach((t) => t.stop());
        break;
      } catch { /* пробуем следующий вариант */ }
    }
    list = await navigator.mediaDevices.enumerateDevices();
  }

  const isAlias = (d) => d.deviceId === 'default' || d.deviceId === 'communications';
  st.devices.video = list.filter((d) => d.kind === 'videoinput');
  st.devices.audio = list.filter((d) => d.kind === 'audioinput' && !isAlias(d));
  st.devices.output = list.filter((d) => d.kind === 'audiooutput' && !isAlias(d));

  await refreshNativeDevices();
  autoPick();
  fillSelects();
}

async function refreshNativeDevices() {
  if (native.available === false) return;
  const r = await api.audio.list();
  if (r && r.ok) {
    native.available = true;
    native.captures = r.result.captures || [];
    native.renders = r.result.renders || [];
  } else {
    native.available = false;
    if (S.engine === 'native') {
      toast(r && r.missing ? 'Прямой звук недоступен — работаю через браузер' : `Прямой звук недоступен: ${r && r.error}`, 'warn');
    }
  }
  applyEngineUi();
}

function matchNativeCapture(videoDev) {
  const cs = native.captures;
  // Сначала — устройство с тем же именем, что выбрано в браузерном режиме
  const chromeDev = st.devices.audio.find((d) => d.deviceId === S.audioId);
  if (chromeDev) {
    const same = cs.find((c) => c.name === chromeDev.label);
    if (same) return same;
  }
  if (videoDev) {
    const word = (videoDev.label.split(/[\s(]+/).find((w) => w.length >= 4) || '').toLowerCase();
    const byWord = word && cs.find((c) => c.name.toLowerCase().includes(word));
    if (byWord) return byWord;
  }
  return cs.find((c) => CAPTURE_RE.test(c.name));
}

function matchAudioFor(videoDev) {
  const as = st.devices.audio;
  if (!videoDev) return as.find((d) => CAPTURE_RE.test(d.label));
  const byGroup = videoDev.groupId && as.find((d) => d.groupId === videoDev.groupId);
  if (byGroup) return byGroup;
  const word = (videoDev.label.split(/[\s(]+/).find((w) => w.length >= 4) || '').toLowerCase();
  return (word && as.find((d) => d.label.toLowerCase().includes(word))) || as.find((d) => CAPTURE_RE.test(d.label));
}

function autoPick() {
  const vs = st.devices.video;
  if (!vs.some((d) => d.deviceId === S.videoId)) {
    const capture = vs.find((d) => CAPTURE_RE.test(d.label));
    // Если сохранённая карта просто отключена — не подменяем её вебкамерой
    if (capture) S.videoId = capture.deviceId;
    else if (!S.videoId && vs[0]) S.videoId = vs[0].deviceId;
  }
  if (S.audioId !== 'none' && !st.devices.audio.some((d) => d.deviceId === S.audioId)) {
    const a = matchAudioFor(vs.find((d) => d.deviceId === S.videoId));
    if (a) S.audioId = a.deviceId;
  }
  if (native.available && S.nCapId !== 'none' && !native.captures.some((c) => c.id === S.nCapId)) {
    const c = matchNativeCapture(vs.find((d) => d.deviceId === S.videoId));
    if (c) S.nCapId = c.id;
  }
  if (S.nRenId && native.available && !native.renders.some((r) => r.id === S.nRenId)) S.nRenId = '';
  saveSettings();
}

function option(value, text, selected) {
  const o = document.createElement('option');
  o.value = value;
  o.textContent = text;
  o.selected = !!selected;
  return o;
}

function fillSelects() {
  const { video: vs, audio: as, output: os } = st.devices;

  el.selVideo.replaceChildren(
    ...(vs.length ? vs.map((d, i) => option(d.deviceId, d.label || `Видеоустройство ${i + 1}`, d.deviceId === S.videoId))
                  : [option('', 'Устройства не найдены', true)]),
  );

  if (useNative()) {
    const known = native.captures.some((c) => c.id === S.nCapId);
    el.selAudio.replaceChildren(
      option('none', 'Без звука', !known),
      ...native.captures.map((c) => option(c.id, c.name, c.id === S.nCapId)),
    );
    el.selOutput.replaceChildren(
      option('', 'Системное устройство по умолчанию', !S.nRenId),
      ...native.renders.map((r) => option(r.id, r.name, r.id === S.nRenId)),
    );
    return;
  }

  const audioKnown = as.some((d) => d.deviceId === S.audioId);
  el.selAudio.replaceChildren(
    option('none', 'Без звука', !audioKnown),
    ...as.map((d, i) => option(d.deviceId, d.label || `Аудиовход ${i + 1}`, d.deviceId === S.audioId)),
  );

  el.selOutput.replaceChildren(
    option('', 'Системное устройство по умолчанию', !S.outputId),
    ...os.map((d, i) => option(d.deviceId, d.label || `Выход ${i + 1}`, d.deviceId === S.outputId)),
  );
}

function applyEngineUi() {
  const nativeOn = useNative();
  app.classList.toggle('engine-native', nativeOn);
  app.classList.toggle('engine-browser', !nativeOn);
  el.selEngine.value = S.engine;
  el.selEngine.disabled = native.available === false;
  el.selEngine.options[0].textContent = native.available === false
    ? 'Прямой WASAPI — недоступен' : 'Прямой WASAPI — без задержки';
  el.segBuffer.querySelectorAll('button').forEach((b) => b.classList.toggle('on', Number(b.dataset.ms) === S.bufferMs));
  el.chkExclusive.checked = S.exclusive;
}

function fillPresets() {
  el.selPreset.replaceChildren(
    ...Object.entries(PRESETS).map(([k, p]) => option(k, p.label, k === S.preset)),
  );
}

/* ================= Старт / стоп ================= */

function videoError(e) {
  switch (e && e.name) {
    case 'NotReadableError':
    case 'TrackStartError':
      return ['Карта захвата занята', 'Закрой программы, которые могут её использовать: OBS, Discord, браузер, ПО от Elgato/AVerMedia.'];
    case 'NotAllowedError':
      return ['Windows не даёт доступ к камере', 'Параметры → Конфиденциальность → Камера и Микрофон → разреши доступ классическим приложениям.'];
    case 'OverconstrainedError':
      return ['Режим не поддерживается', 'Карта не умеет такой режим. Открой настройки и выбери другой, например 1080p · 60 fps.'];
    case 'NotFoundError':
      return ['Карта захвата не найдена', 'Подключи карту к USB 3.0 (синий порт) и подожди пару секунд.'];
    default:
      return ['Не удалось запустить видео', (e && e.message) || String(e)];
  }
}

async function start() {
  if (st.busy) return;
  st.busy = true;
  st.wantRunning = true;
  clearTimeout(st.retryTimer);
  teardown();
  setPhase('connecting');

  try {
    await refreshDevices();
    if (!st.devices.video.some((d) => d.deviceId === S.videoId)) {
      throw Object.assign(new Error('not found'), { name: 'NotFoundError' });
    }

    const p = PRESETS[S.preset] || PRESETS['1080p60'];
    st.videoStream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: {
        deviceId: { exact: S.videoId },
        width: { ideal: p.w },
        height: { ideal: p.h },
        frameRate: { ideal: p.fps },
      },
    });

    const vt = st.videoStream.getVideoTracks()[0];
    try { vt.contentHint = 'motion'; } catch { /* ignore */ }
    vt.addEventListener('ended', onSignalLost);

    video.srcObject = st.videoStream;
    await video.play().catch(() => {});

    await startAudio();
    window.dispatchEvent(new Event('nova:audio'));

    setPhase('live');
    api.preventSleep(true);
    startFrameMeter();
    poke();
  } catch (e) {
    console.error(e);
    teardown();
    [st.errorTitle, st.errorText] = videoError(e);
    setPhase('error');
  } finally {
    st.busy = false;
  }
}

function teardown() {
  stopRecording();
  cancelFrameMeter();
  stopAudio();
  if (st.videoStream) {
    st.videoStream.getTracks().forEach((t) => { t.removeEventListener('ended', onSignalLost); t.stop(); });
    st.videoStream = null;
  }
  video.srcObject = null;
  hud.textContent = '';
  api.preventSleep(false);
}

function stop() {
  st.wantRunning = false;
  clearTimeout(st.retryTimer);
  teardown();
  setPhase('idle');
}

function togglePower() {
  if (st.phase === 'live' || st.phase === 'connecting' || st.phase === 'lost') stop();
  else start();
}

function restartIfActive() {
  if (st.phase !== 'idle') start();
}

/* ---------- Потеря сигнала и переподключение ---------- */

function onSignalLost() {
  if (st.phase !== 'live') return;
  teardown();
  setPhase('lost');
  toast('Карта захвата отключилась — ждём её возвращения', 'warn');
  scheduleRetry(1500);
}

function scheduleRetry(delay = 2500) {
  clearTimeout(st.retryTimer);
  st.retryTimer = setTimeout(async () => {
    if (!st.wantRunning || st.phase !== 'lost') return;
    try { await refreshDevices(); } catch { /* ignore */ }
    if (st.devices.video.some((d) => d.deviceId === S.videoId)) {
      await start();
      if (st.phase === 'live') { toast('Сигнал восстановлен', 'ok'); return; }
      setPhase('lost');
    }
    scheduleRetry();
  }, delay);
}

let devTimer = 0;
navigator.mediaDevices.addEventListener('devicechange', () => {
  clearTimeout(devTimer);
  devTimer = setTimeout(async () => {
    if (st.busy) return;
    try { await refreshDevices(); } catch { /* ignore */ }
    if (st.phase === 'lost' && st.wantRunning) scheduleRetry(300);
  }, 600);
});

/* ================= Звук ================= */

function ensureAudioGraph() {
  if (st.ctx && st.ctxLowLat === S.lowLatency) return;
  if (st.ctx) st.ctx.close().catch(() => {});
  // Без принудительной частоты: лишний ресемплинг = лишняя задержка. latencyHint 0 — минимальный буфер устройства
  st.ctx = new AudioContext({ latencyHint: S.lowLatency ? 0 : 'playback' });
  st.ctxLowLat = S.lowLatency;
  st.gain = st.ctx.createGain();
  st.gain.connect(st.ctx.destination);
  st.analyser = st.ctx.createAnalyser();
  st.analyser.fftSize = 1024;
  applyVolume(true);
  applyOutput();
}

async function startAudio() {
  if (useNative()) {
    if (await startNativeAudio()) return;
    toast('Переключаюсь на звук через браузер', 'warn');
  }
  await startBrowserAudio();
}

async function startNativeAudio() {
  if (S.nCapId === 'none') return true;
  if (!native.captures.some((c) => c.id === S.nCapId)) {
    toast('Аудиовход карты не найден — выбери его в настройках', 'warn');
    return true;
  }
  const r = await api.audio.start({
    capture: S.nCapId, render: S.nRenId, bufferMs: Math.min(200, S.bufferMs + st.fgDelay), gain: currentGain(), exclusive: S.exclusive,
  });
  if (!r.ok) {
    const busy = /0x8889000A|in use|используется/i.test(r.error || '');
    toast(`Прямой звук не запустился: ${busy ? 'устройство занято в эксклюзивном режиме другой программой' : r.error}`, 'err');
    return false;
  }
  native.running = true;
  native.info = r.result;
  if (S.exclusive && !r.result.exclusive) toast('Эксклюзивный режим недоступен на этом устройстве — работаю в обычном', 'warn');
  return true;
}

async function startBrowserAudio() {
  if (!S.audioId || S.audioId === 'none' || !st.devices.audio.some((d) => d.deviceId === S.audioId)) {
    if (S.audioId !== 'none') toast('Аудиовход карты не найден — выбери его в настройках', 'warn');
    return;
  }
  try {
    st.audioStream = await navigator.mediaDevices.getUserMedia({
      video: false,
      audio: {
        deviceId: { exact: S.audioId },
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
        channelCount: { ideal: 2 },
        sampleRate: { ideal: 48000 },
        latency: { ideal: S.lowLatency ? 0.01 : 0.05 },
      },
    });
  } catch (e) {
    const why = e.name === 'NotReadableError' ? 'аудиовход занят другой программой' : (e.message || e.name);
    toast(`Звук не запустился: ${why}`, 'err');
    return;
  }
  ensureAudioGraph();
  st.src = st.ctx.createMediaStreamSource(st.audioStream);
  st.src.connect(st.gain);
  st.src.connect(st.analyser);
  if (st.ctx.state === 'suspended') await st.ctx.resume().catch(() => {});
}

function stopAudio() {
  clearTimeout(native.restartTimer);
  if (native.running) {
    native.running = false;
    native.info = null;
    native.level = 0;
    api.audio.stop();
  }
  if (st.src) { try { st.src.disconnect(); } catch { /* ignore */ } st.src = null; }
  if (st.audioStream) { st.audioStream.getTracks().forEach((t) => t.stop()); st.audioStream = null; }
}

async function restartAudio() {
  if (st.phase !== 'live') return;
  if (st.recorder) { stopRecording(); toast('Запись остановлена из-за смены звука', 'warn'); }
  applyEngineUi();
  fillSelects();
  stopAudio();
  await startAudio();
  renderHud();
  window.dispatchEvent(new Event('nova:audio'));
}

function applyVolume(instant) {
  el.volume.value = Math.round(S.volume * 100);
  el.volume.style.setProperty('--val', S.volume * 100);
  app.classList.toggle('muted', S.muted);
  if (native.running) api.audio.volume(currentGain());
  if (!st.gain) return;
  const target = currentGain();
  if (instant) st.gain.gain.value = target;
  else st.gain.gain.setTargetAtTime(target, st.ctx.currentTime, 0.03);
}

function currentGain() {
  return S.muted ? 0 : S.volume * S.volume; // плавная, «на слух» кривая
}

function setVolume(v) {
  S.volume = Math.min(1, Math.max(0, v));
  if (S.volume > 0) S.muted = false;
  applyVolume();
  saveSettings();
}

function toggleMute() {
  S.muted = !S.muted;
  applyVolume();
  saveSettings();
}

function applyOutput() {
  if (!st.ctx || typeof st.ctx.setSinkId !== 'function') return;
  st.ctx.setSinkId(S.outputId || '').catch((e) => toast(`Не удалось сменить вывод звука: ${e.message}`, 'err'));
}

// Индикатор уровня звука
const levelBuf = new Float32Array(1024);
function meterLoop() {
  let lvl = 0;
  if (native.running) {
    lvl = Math.min(1, Math.sqrt(native.level) * 1.05);
  } else if (st.analyser && st.src) {
    st.analyser.getFloatTimeDomainData(levelBuf);
    let peak = 0;
    for (let i = 0; i < levelBuf.length; i++) {
      const a = Math.abs(levelBuf[i]);
      if (a > peak) peak = a;
    }
    lvl = Math.min(1, Math.sqrt(peak) * 1.05);
  }
  st.level = Math.max(lvl, st.level * 0.88);
  el.meter.style.setProperty('--level', st.level.toFixed(3));
  requestAnimationFrame(meterLoop);
}

/* ================= HUD (разрешение / FPS) ================= */

function startFrameMeter() {
  cancelFrameMeter();
  if (typeof video.requestVideoFrameCallback !== 'function') return;
  frozen.last = performance.now();
  let frames = 0;
  let t0 = performance.now();
  const tick = (now) => {
    frames++;
    frozen.last = performance.now();
    const dt = now - t0;
    if (dt >= 1000) {
      st.fps = Math.round((frames * 1000) / dt);
      frames = 0;
      t0 = now;
      renderHud();
    }
    st.vfc = video.requestVideoFrameCallback(tick);
  };
  st.vfc = video.requestVideoFrameCallback(tick);
}

/* Карта «жива», но кадры не идут (дешёвые карты так зависают) — переподключаемся сами */
const frozen = { last: 0, tries: 0, since: 0 };
setInterval(() => {
  const now = performance.now();
  if (st.phase !== 'live' || st.busy || document.hidden || !frozen.last) { if (st.phase === 'live') frozen.last = now; return; }
  if (now - frozen.last < 3000) { if (now - frozen.since > 60000) frozen.tries = 0; return; }
  // Во время записи или стрима не рвём: там переподключение дороже паузы
  if (st.recorder || app.classList.contains('streaming')) return;
  if (now - frozen.last < Math.min(120000, 6000 * 3 ** frozen.tries)) return;
  frozen.tries++;
  frozen.since = now;
  frozen.last = 0;
  teardown();
  setPhase('lost');
  toast('Карта захвата перестала присылать кадры — переподключаюсь', 'warn');
  scheduleRetry(500);
}, 1000);

function cancelFrameMeter() {
  if (st.vfc) { video.cancelVideoFrameCallback(st.vfc); st.vfc = 0; }
  st.fps = 0;
}

function renderHud() {
  if (!st.videoStream) return;
  const s = st.videoStream.getVideoTracks()[0].getSettings();
  const w = video.videoWidth || s.width;
  const h = video.videoHeight || s.height;
  let text = `${w}×${h} · ${st.fps} fps`;
  if (native.running && native.info) {
    text += ` · ${Math.round(native.info.captureRate / 1000)} kHz · звук ${Math.round(native.bufferedMs)} мс${native.info.exclusive ? ' · EXCL' : ''}`;
  } else if (st.audioStream) {
    const a = st.audioStream.getAudioTracks()[0].getSettings();
    text += ` · ${Math.round((a.sampleRate || 48000) / 1000)} kHz`;
  } else {
    text += ' · без звука';
  }
  const fg = window.LumoFG && window.LumoFG.hudText();
  if (fg) text += ` · ${fg}`;
  hud.textContent = text;
}

/* ================= Генерация кадров ================= */

const fg = window.LumoFG;
if (fg) {
  fg.attach(video, $('#fgCanvas'));
  fg.onError = (why) => {
    S.frameGen = false;
    saveSettings();
    el.chkFG.checked = false;
    toast(`Генерация кадров выключена: ${why}`, 'err');
  };
  // Картинка отстаёт на один кадр игры — сдвигаем прямой звук на столько же, чтобы не обгонял
  fg.onMode((mode, delay) => {
    if (delay === st.fgDelay) return;
    st.fgDelay = delay;
    renderHud();
    if (native.running && st.phase === 'live') retuneNativeAudio();
  });
}

async function retuneNativeAudio() {
  clearTimeout(native.restartTimer);
  native.running = false;
  native.info = null;
  api.audio.stop();
  if (!(await startNativeAudio())) toast('Не удалось подстроить звук под генерацию кадров', 'warn');
}

function applyFrameGen(announce) {
  el.chkFG.checked = S.frameGen;
  if (el.chkFGNv) el.chkFGNv.checked = S.fgNvidia;
  el.chkFGFast.checked = S.fgFast;
  if (!fg) return;
  fg.lead = S.fgFast ? 0.5 : 0; // показ на полкадра игры раньше
  // Расчёт движения на блоке NVIDIA: модуль запускается только пока генерация включена
  if (fg.setHw) fg.setHw(S.frameGen && S.fgNvidia, api.flow);
  if (!fg.setEnabled(S.frameGen) && S.frameGen) {
    S.frameGen = false;
    el.chkFG.checked = false;
    saveSettings();
    toast(`Генерация кадров недоступна: ${fg.failed || 'нет WebGL2'}`, 'err');
    return;
  }
  if (announce) toast(S.frameGen ? 'Генерация кадров включена' : 'Генерация кадров выключена', 'info');
}

function toggleFrameGen() {
  S.frameGen = !S.frameGen;
  saveSettings();
  applyFrameGen(true);
}

/* ================= Обновления ================= */

const upd = { info: null, busy: false };

function setUpdState(text) { el.updState.textContent = text; }

function renderUpdate() {
  const i = upd.info;
  el.btnUpdate.disabled = upd.busy;
  if (upd.busy) return;
  if (i && i.available) el.btnUpdate.textContent = i.canInstall ? `Обновить до ${i.latest}` : `Скачать ${i.latest}`;
  else el.btnUpdate.textContent = 'Проверить обновления';
}

async function checkUpdates(manual) {
  if (upd.busy || !api.update) return;
  upd.busy = true;
  renderUpdate();
  if (manual) setUpdState('Проверяю…');
  const r = await api.update.check();
  upd.busy = false;
  if (!r.ok) {
    if (manual) setUpdState(`Не удалось проверить: ${r.error}`);
    renderUpdate();
    return;
  }
  upd.info = r.result;
  const i = upd.info;
  if (i.available) {
    setUpdState(i.canInstall
      ? `Вышла версия ${i.latest}. Нажми «Обновить» — Lumo скачает её и перезапустится.`
      : `Вышла версия ${i.latest}. Это переносная версия — скачай новую со страницы релиза.`);
    toast(`Доступна Lumo ${i.latest}`, 'info', { label: i.canInstall ? 'Обновить' : 'Скачать', fn: updateNow });
  } else {
    setUpdState(`Установлена последняя версия (${i.current}).`);
  }
  renderUpdate();
}

async function updateNow() {
  const i = upd.info;
  if (!i || !i.available) return checkUpdates(true);
  if (!i.canInstall) { api.update.open(i.page); return; }
  if (app.classList.contains('streaming')) {
    return toast('Идёт эфир — обнови Lumo после него', 'warn');
  }
  upd.busy = true;
  renderUpdate();
  el.btnUpdate.textContent = 'Скачиваю…';
  setUpdState('Скачиваю установщик…');
  const r = await api.update.install();
  if (!r.ok) {
    upd.busy = false;
    setUpdState(`Обновление не удалось: ${r.error}`);
    toast(`Обновление не удалось: ${r.error}`, 'err');
    renderUpdate();
    return;
  }
  setUpdState(`Ставлю версию ${r.result.version} — Lumo перезапустится через пару секунд…`);
}

if (api.update) {
  api.update.onProgress(({ done, total }) => {
    if (!upd.busy) return;
    const mb = (n) => (n / 1048576).toFixed(0);
    el.btnUpdate.textContent = total ? `Скачиваю… ${Math.floor((done / total) * 100)}%` : 'Скачиваю…';
    setUpdState(total ? `Скачано ${mb(done)} из ${mb(total)} МБ` : `Скачано ${mb(done)} МБ`);
  });
}

/* ================= Скриншот ================= */

async function screenshot() {
  if (st.phase !== 'live' || !video.videoWidth) return toast('Нет картинки для скриншота', 'warn');
  const c = document.createElement('canvas');
  c.width = video.videoWidth;
  c.height = video.videoHeight;
  c.getContext('2d').drawImage(video, 0, 0);
  const blob = await new Promise((r) => c.toBlob(r, 'image/png'));
  el.flash.classList.remove('go');
  void el.flash.offsetWidth;
  el.flash.classList.add('go');
  try {
    const file = await api.saveScreenshot(await blob.arrayBuffer());
    toast('Скриншот сохранён', 'ok', { label: 'Показать', fn: () => api.showInFolder(file) });
  } catch (e) {
    toast(`Не удалось сохранить скриншот: ${e.message}`, 'err');
  }
}

/* ================= Запись ================= */

const MIME_CANDIDATES = [
  'video/mp4;codecs=avc1.640033,mp4a.40.2',
  'video/mp4;codecs=avc1,mp4a',
  'video/mp4',
  'video/webm;codecs=h264,opus',
  'video/webm;codecs=vp9,opus',
  'video/webm;codecs=vp8,opus',
  'video/webm',
];

function toggleRec() {
  if (st.recorder) stopRecording();
  else startRecording();
}

async function startRecording(skip = 0) {
  if (st.phase !== 'live') return toast('Сначала запусти трансляцию', 'warn');

  // skip — сколько подходящих форматов пропустить (если первый не пишет данные, пробуем следующий)
  const mime = MIME_CANDIDATES.filter((m) => MediaRecorder.isTypeSupported(m))[skip] || '';
  if (skip && !mime) return toast('Запись не удалась: ни один формат не пишет данные', 'err');
  const ext = mime.startsWith('video/mp4') ? 'mp4' : 'webm';
  const h = video.videoHeight || 1080;
  const videoBitsPerSecond = h >= 2000 ? 45e6 : h >= 1400 ? 28e6 : h >= 1000 ? 16e6 : 8e6;
  // Сцена студии (оверлеи + микрофон), если включено «Запись со сценой»
  let prog = null;
  if (window.NovaStudio && window.NovaStudio.wantsSceneRecording()) {
    try { prog = await window.NovaStudio.acquireProgram('rec'); } catch (e) { console.error(e); }
  }
  // В прямом режиме звук для записи берём отдельно через браузер (на воспроизведение это не влияет)
  if (!prog && native.running && native.info && !st.audioStream) {
    const name = native.info.captureName;
    const dev = st.devices.audio.find((d) => d.label === name)
      || st.devices.audio.find((d) => d.label && (d.label.includes(name) || name.includes(d.label)));
    if (dev) {
      try {
        st.recExtra = await navigator.mediaDevices.getUserMedia({
          video: false,
          audio: { deviceId: { exact: dev.deviceId }, echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: { ideal: 2 } },
        });
      } catch { st.recExtra = null; }
    }
    if (!st.recExtra) toast('Запись пойдёт без звука: не удалось открыть аудиовход для записи', 'warn');
  }
  const recAudio = st.audioStream || st.recExtra;
  const tracks = prog ? prog.getTracks() : [
    ...st.videoStream.getVideoTracks(),
    ...(recAudio ? recAudio.getAudioTracks() : []),
  ];

  let rec;
  try {
    rec = new MediaRecorder(new MediaStream(tracks), {
      mimeType: mime || undefined, videoBitsPerSecond, audioBitsPerSecond: 192000,
    });
  } catch (e) {
    if (st.recExtra) { st.recExtra.getTracks().forEach((t) => t.stop()); st.recExtra = null; }
    if (prog) window.NovaStudio.releaseProgram('rec');
    return toast(`Запись не поддерживается: ${e.message}`, 'err');
  }

  const { id } = await api.recStart(ext);
  const extra = st.recExtra;
  st.recExtra = null;
  let queue = Promise.resolve();

  let gotData = false;
  rec.ondataavailable = (e) => {
    if (!e.data || !e.data.size) return;
    gotData = true;
    const blob = e.data;
    queue = queue.then(async () => api.recChunk(id, await blob.arrayBuffer())).catch((err) => console.error(err));
  };
  let retry = false;
  rec.onstop = async () => {
    if (extra) extra.getTracks().forEach((t) => t.stop());
    if (prog) window.NovaStudio.releaseProgram('rec');
    await queue;
    const file = await api.recStop(id, !gotData);
    if (retry) return;
    if (file && gotData) toast('Запись сохранена', 'ok', { label: 'Показать', fn: () => api.showInFolder(file) });
    else toast('Запись пустая — формат не записал ни кадра', 'err');
  };
  // Некоторые видеокарты и драйверы «принимают» MP4, но не отдают ни байта — тогда переключаемся на другой формат
  setTimeout(() => {
    if (gotData || st.recorder !== rec) return;
    retry = true;
    stopRecording();
    toast(`Формат ${mime || 'по умолчанию'} не пишет — пробую другой`, 'warn');
    setTimeout(() => startRecording(skip + 1), 300);
  }, 3500);
  rec.onerror = (e) => toast(`Ошибка записи: ${e.error ? e.error.message : 'неизвестно'}`, 'err');

  rec.start(1000);
  st.recorder = rec;
  st.recStartedAt = Date.now();
  app.classList.add('recording');
  updateRecTime();
  st.recTimer = setInterval(updateRecTime, 500);
  updateButtons();
}

function stopRecording() {
  if (!st.recorder) return;
  const r = st.recorder;
  st.recorder = null;
  clearInterval(st.recTimer);
  app.classList.remove('recording');
  try { if (r.state !== 'inactive') r.stop(); } catch { /* ignore */ }
  updateButtons();
}

function updateRecTime() {
  const s = Math.floor((Date.now() - st.recStartedAt) / 1000);
  const p = (n) => String(n).padStart(2, '0');
  el.recTime.textContent = s >= 3600
    ? `${Math.floor(s / 3600)}:${p(Math.floor((s % 3600) / 60))}:${p(s % 60)}`
    : `${p(Math.floor(s / 60))}:${p(s % 60)}`;
}

/* ================= Уведомления ================= */

window.toast = toast; // подсказки из kbm.js
function toast(msg, type = 'info', action) {
  const t = document.createElement('div');
  t.className = `toast ${type}`;
  const dot = document.createElement('span');
  dot.className = 'tdot';
  const text = document.createElement('span');
  text.textContent = msg;
  t.append(dot, text);
  const close = () => { t.classList.remove('show'); setTimeout(() => t.remove(), 300); };
  if (action) {
    const b = document.createElement('button');
    b.textContent = action.label;
    b.onclick = () => { action.fn(); close(); };
    t.append(b);
  }
  el.toasts.append(t);
  while (el.toasts.children.length > 4) el.toasts.firstChild.remove();
  requestAnimationFrame(() => t.classList.add('show'));
  setTimeout(close, action ? 6000 : 3500);
}

/* ================= Внешний вид ================= */

function applyFit() {
  app.classList.remove('fit-contain', 'fit-cover', 'fit-fill');
  app.classList.add(`fit-${S.fit}`);
  el.segFit.querySelectorAll('button').forEach((b) => b.classList.toggle('on', b.dataset.fit === S.fit));
}

function applyHud() {
  app.classList.toggle('hide-hud', !S.showHud);
}

// Автоскрытие панели и курсора
let idleTimer = 0;
let dockHover = false;
function poke() {
  app.classList.remove('ui-hidden');
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => {
    const busy = ['drawer-open', 'studio-open', 'editing'].some((c) => app.classList.contains(c));
    if (st.phase === 'live' && !dockHover && !busy) {
      app.classList.add('ui-hidden');
    }
  }, 2500);
}

function openDrawer(v) {
  app.classList.toggle('drawer-open', v);
  if (!v) poke();
}

/* ================= События ================= */

el.start.addEventListener('click', start);
el.power.addEventListener('click', togglePower);
el.mute.addEventListener('click', toggleMute);
el.volume.addEventListener('input', () => setVolume(el.volume.value / 100));
el.shot.addEventListener('click', screenshot);
el.rec.addEventListener('click', toggleRec);
el.full.addEventListener('click', () => api.toggleFullscreen());
el.settings.addEventListener('click', () => openDrawer(!app.classList.contains('drawer-open')));
el.close.addEventListener('click', () => openDrawer(false));
el.scrim.addEventListener('click', () => openDrawer(false));
$('#stage').addEventListener('dblclick', (e) => { if (!e.target.closest('.dock, .empty-card')) api.toggleFullscreen(); });
el.dock.addEventListener('mouseenter', () => { dockHover = true; });
el.dock.addEventListener('mouseleave', () => { dockHover = false; poke(); });
document.addEventListener('mousemove', poke);
document.addEventListener('wheel', (e) => {
  if (st.phase === 'live' && !e.target.closest('.drawer')) setVolume(S.volume + (e.deltaY < 0 ? 0.05 : -0.05));
}, { passive: true });

api.onFullscreen((v) => app.classList.toggle('fullscreen', v));

el.selVideo.addEventListener('change', () => {
  S.videoId = el.selVideo.value;
  const a = matchAudioFor(st.devices.video.find((d) => d.deviceId === S.videoId));
  if (a) S.audioId = a.deviceId;
  saveSettings();
  fillSelects();
  restartIfActive();
});
el.selPreset.addEventListener('change', () => { S.preset = el.selPreset.value; saveSettings(); restartIfActive(); });
el.selAudio.addEventListener('change', () => {
  if (useNative()) S.nCapId = el.selAudio.value;
  else S.audioId = el.selAudio.value;
  saveSettings();
  restartAudio();
});
el.selOutput.addEventListener('change', () => {
  if (useNative()) { S.nRenId = el.selOutput.value; saveSettings(); restartAudio(); }
  else { S.outputId = el.selOutput.value; saveSettings(); applyOutput(); }
});
el.selEngine.addEventListener('change', () => {
  S.engine = el.selEngine.value;
  saveSettings();
  autoPick();
  applyEngineUi();
  fillSelects();
  restartAudio();
});
el.segBuffer.addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  S.bufferMs = Number(b.dataset.ms);
  saveSettings();
  applyEngineUi();
  restartAudio();
});
el.chkExclusive.addEventListener('change', () => { S.exclusive = el.chkExclusive.checked; saveSettings(); restartAudio(); });

api.audio.onEvent((m) => {
  if (m.type === 'level') {
    native.level = m.v || 0;
    native.bufferedMs = m.bufferedMs || 0;
  } else if ((m.type === 'stopped' || m.type === 'exit') && native.running) {
    native.running = false;
    native.level = 0;
    if (st.phase === 'live') {
      toast(m.type === 'exit' ? 'Аудиомодуль перезапускается…' : `Звук прервался: ${m.reason}. Перезапускаю…`, 'warn');
      clearTimeout(native.restartTimer);
      native.restartTimer = setTimeout(async () => {
        try { await refreshDevices(); } catch { /* ignore */ }
        restartAudio();
      }, 1500);
    }
  }
});
el.segFit.addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  S.fit = b.dataset.fit;
  saveSettings();
  applyFit();
});
el.chkLowLat.addEventListener('change', () => { S.lowLatency = el.chkLowLat.checked; saveSettings(); restartAudio(); });
el.chkAuto.addEventListener('change', () => { S.autostart = el.chkAuto.checked; saveSettings(); });
el.chkTop.addEventListener('change', () => { S.onTop = el.chkTop.checked; saveSettings(); api.setOnTop(S.onTop); });
el.chkHud.addEventListener('change', () => { S.showHud = el.chkHud.checked; saveSettings(); applyHud(); });
el.btnUpdate.addEventListener('click', () => (upd.info && upd.info.available ? updateNow() : checkUpdates(true)));
el.chkUpdAuto.addEventListener('change', () => { S.updateAuto = el.chkUpdAuto.checked; saveSettings(); });
el.chkFG.addEventListener('change', () => { S.frameGen = el.chkFG.checked; saveSettings(); applyFrameGen(false); });
el.chkFGFast.addEventListener('change', () => { S.fgFast = el.chkFGFast.checked; saveSettings(); applyFrameGen(false); });
if (el.chkFGNv) el.chkFGNv.addEventListener('change', () => { S.fgNvidia = el.chkFGNv.checked; saveSettings(); applyFrameGen(false); });

// Горячие клавиши (по физическим кнопкам — работают и на русской раскладке)
document.addEventListener('keydown', (e) => {
  const t = e.target;
  if (t.tagName === 'SELECT' || t.tagName === 'TEXTAREA' || (t.tagName === 'INPUT' && t.type !== 'range' && t.type !== 'checkbox')) return;
  if (e.ctrlKey || e.altKey || e.metaKey) return;
  switch (e.code) {
    case 'F11':
    case 'KeyF': api.toggleFullscreen(); break;
    case 'KeyM': toggleMute(); break;
    case 'KeyS': screenshot(); break;
    case 'KeyR': toggleRec(); break;
    case 'KeyG': toggleFrameGen(); break;
    case 'Space': togglePower(); break;
    case 'ArrowUp': setVolume(S.volume + 0.05); break;
    case 'ArrowDown': setVolume(S.volume - 0.05); break;
    case 'Escape':
      if (app.classList.contains('editing') || app.classList.contains('studio-open')) return; // закрывает студия
      if (app.classList.contains('drawer-open')) openDrawer(false);
      else if (app.classList.contains('fullscreen')) api.setFullscreen(false);
      break;
    default: return;
  }
  e.preventDefault();
});

/* ================= Для студии ================= */

window.NovaCore = {
  app, video, el, api, st, S, native, toast, poke,
  isLive: () => st.phase === 'live',
  openSettings: (v) => openDrawer(v),
};

/* ================= Запуск ================= */

(async function init() {
  fillPresets();
  applyFit();
  applyHud();
  applyVolume(true);
  el.chkLowLat.checked = S.lowLatency;
  el.chkAuto.checked = S.autostart;
  el.chkTop.checked = S.onTop;
  el.chkHud.checked = S.showHud;
  if (S.onTop) api.setOnTop(true);
  applyEngineUi();
  applyFrameGen(false);
  el.chkUpdAuto.checked = S.updateAuto;
  if (api.update) {
    api.update.version().then((v) => { el.updVersion.textContent = `Версия ${v}`; }).catch(() => {});
    if (S.updateAuto) setTimeout(() => checkUpdates(false), 6000);
  }
  renderUpdate();

  setPhase('idle');
  meterLoop();

  try { await refreshDevices(); } catch (e) { console.error(e); }
  if (S.autostart && st.devices.video.some((d) => d.deviceId === S.videoId)) start();
})();
})();
