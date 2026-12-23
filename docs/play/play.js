'use strict';
/* Страница для друга: принимает картинку и звук из Lumo и отправляет нажатия. Файл kbm.js — копия src/kbm.js. */
(() => {
  const ICE = [{ urls: ['stun:stun.cloudflare.com:3478', 'stun:stun.l.google.com:19302'] }];
  const TURN = ['turn:turn.cloudflare.com:3478?transport=udp', 'turn:turn.cloudflare.com:3478?transport=tcp', 'turns:turn.cloudflare.com:443?transport=tcp'];
  const $ = (q) => document.querySelector(q);
  const { Kbm, LAYERS, Tips } = window.LumoKbmCore;
  const NEUTRAL = '0 0 0 0 0 0 0';
  let pc = null; let inp = null; let ctl = null; let live = false; let ended = false;
  let control = false; let ps5 = 'off'; let wanted = false; let failed = false; let active = false; let padOn = false; let hintTimer = 0; let quietTimer = 0;

  const show = (id) => { for (const s of ['sNone', 'sHello', 'sCode', 'sEnd']) $('#' + s).hidden = s !== id; };
  const err = (t) => { $('#err').textContent = t || ''; };
  function hint(t, ms) { clearTimeout(hintTimer); $('#hint').textContent = t || ''; if (t && ms) hintTimer = setTimeout(() => { $('#hint').textContent = ''; }, ms); }

  /* ---------- Приглашение и ответ ---------- */
  async function pipe(data, stream) { return new Uint8Array(await new Response(new Blob([data]).stream().pipeThrough(stream)).arrayBuffer()); }
  function slim(sdp) {
    return sdp.split('\r\n').filter((l) => !l.startsWith('a=extmap-allow-mixed') && !(l.startsWith('a=candidate:') && / tcp /i.test(l))).join('\r\n');
  }
  async function pack(sdp) {
    const z = await pipe(new TextEncoder().encode(slim(sdp)), new CompressionStream('deflate-raw'));
    let b = ''; for (const x of z) b += String.fromCharCode(x);
    return 'A1.' + btoa(b).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }
  async function readInvite() {
    const m = /^#L1\.([A-Za-z0-9_-]{100,20000})(?:\.([A-Za-z0-9_-]{10,2000}))?$/.exec(location.hash);
    if (!m) return null;
    try { const [u, p] = JSON.parse(atob((m[2] || '').replace(/-/g, '+').replace(/_/g, '/'))); if (typeof u === 'string' && typeof p === 'string') relay = { urls: TURN, username: u, credential: p }; } catch { relay = null; }
    try {
      const b = atob(m[1].replace(/-/g, '+').replace(/_/g, '/'));
      const s = new TextDecoder().decode(await pipe(Uint8Array.from(b, (c) => c.charCodeAt(0)), new DecompressionStream('deflate-raw')));
      return s.startsWith('v=0') ? s : null;
    } catch { return null; }
  }
  const gathered = () => new Promise((res) => {
    if (pc.iceGatheringState === 'complete') { res(); return; }
    const t = setTimeout(res, 6000);
    pc.addEventListener('icegatheringstatechange', () => { if (pc.iceGatheringState === 'complete') { clearTimeout(t); res(); } });
  });

  let offer = null; let relay = null;
  async function start() {
    $('#btnStart').disabled = true; err('');
    try {
      pc = new RTCPeerConnection({ iceServers: relay ? [...ICE, relay] : ICE, bundlePolicy: 'max-bundle', rtcpMuxPolicy: 'require' });
      const media = new MediaStream();
      pc.ontrack = (e) => {
        // Не копим запас кадров: важнее быстрый отклик
        try { e.receiver.jitterBufferTarget = 0; } catch { /* старый браузер */ }
        try { e.receiver.playoutDelayHint = 0; } catch { /* старый браузер */ }
        media.addTrack(e.track); $('#video').srcObject = media;
      };
      pc.ondatachannel = (e) => {
        if (e.channel.label === 'i') { inp = e.channel; return; }
        ctl = e.channel;
        ctl.onmessage = (x) => onCtl(x.data);
        ctl.onclose = () => end('Соединение закрыто', 'Попроси друга прислать новое приглашение.');
        ctl.onopen = begin;
        if (ctl.readyState === 'open') begin();
      };
      pc.onconnectionstatechange = () => {
        const s = pc.connectionState;
        if (!live) return;
        if (s === 'disconnected') hint('Связь прерывается…');
        if (s === 'connected') hint('');
        if (s === 'failed') end('Связь потеряна', 'Попроси друга прислать новое приглашение.');
      };
      await pc.setRemoteDescription({ type: 'offer', sdp: offer });
      const a = await pc.createAnswer();
      a.sdp = a.sdp.replace(/(a=fmtp:\d+ [^\r\n]*useinbandfec=1)(?![^\r\n]*stereo)/g, '$1;stereo=1;maxaveragebitrate=160000');
      await pc.setLocalDescription(a);
      await gathered();
      $('#code').value = await pack(pc.localDescription.sdp);
      show('sCode');
      keepTrying();
    } catch (e) {
      console.error(e);
      $('#btnStart').disabled = false;
      err('Не получилось открыть приглашение. Попроси друга прислать новое и открой его в Chrome или Edge.');
    }
  }
  /* Пока друг вставляет код, браузер стучится к нему ~15 секунд и сдаётся, а домашний роутер закрывает проход.
     Подаём те же адреса с чуть другим приоритетом: точный повтор браузер молча пропускает */
  function keepTrying() {
    const cands = offer.split('\r\n').filter((l) => l.startsWith('a=candidate:')).map((l) => l.slice(12).split(' '));
    let n = 0;
    const t = setInterval(() => {
      if (live || ended || !pc || pc.connectionState === 'connected') { clearInterval(t); return; }
      if (pc.iceConnectionState === 'connected' || pc.iceConnectionState === 'checking') return;
      n++;
      cands.forEach((c, i) => {
        const x = [...c]; x[0] = String(1000 * n + i); x[3] = String(Math.max(1, Number(c[3]) - n));
        pc.addIceCandidate({ candidate: 'candidate:' + x.join(' '), sdpMLineIndex: 0 }).catch(() => {});
      });
    }, 1000);
  }

  function begin() {
    if (live) return;
    live = true;
    history.replaceState(null, '', location.pathname); // приглашение одноразовое
    $('#card').hidden = true; $('#game').hidden = false;
    $('#video').play().catch(() => { hint('Щёлкни по картинке, чтобы включить видео и звук'); });
    ctl.send(JSON.stringify({ t: 'hi' }));
    status(); wake();
    hint('Пока ты только смотришь. Управление включает друг', 6000);
  }
  function end(title, text) {
    if (ended) return;
    ended = true; free();
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    $('#game').hidden = true; $('#card').hidden = false;
    show('sEnd'); $('#endTitle').textContent = title; $('#endText').textContent = text; err('');
    if (pc) setTimeout(() => pc.close(), 150);
  }
  /** Почему управления ещё нет */
  function why() {
    if (control) return '';
    if (wanted) return ps5 === 'retry' ? 'Друг дал управление, но его Lumo не может подключиться к PS5. Пробует ещё раз…' : 'Друг дал управление. Lumo подключается к PS5…';
    if (failed) return 'Управление не включилось: у друга нет связи с PS5. Причина написана у него в Lumo';
    return 'Управление пока у друга. Попроси его нажать «Дать управление»';
  }
  function onCtl(s) {
    let m; try { m = JSON.parse(s); } catch { return; }
    if (m.t === 'bye') { end('Друг завершил игру', 'Чтобы продолжить, попроси новое приглашение.'); return; }
    if (m.t !== 'state') return;
    kbm.o.feel = window.LumoKbmCore.goodFeel(m.feel); // замер камеры сделан у друга, а мышь здесь
    const was = control; const before = why();
    control = !!m.control; ps5 = String(m.ps5); wanted = !!m.wanted; failed = !!m.failed;
    if (control && !was) hint('Управление у тебя! Щёлкни по картинке или возьми геймпад');
    if (!control && was) free();
    if (!control) { if (was && !wanted && !failed) hint('Друг забрал управление', 4000); else if (why() !== before) hint(why(), wanted ? 0 : 6000); }
    status();
  }

  /* ---------- Управление ---------- */
  const send = (s) => { if (control && inp && inp.readyState === 'open' && inp.bufferedAmount < 2000) inp.send(s); };
  const kbm = new Kbm((s) => { if (!padOn) send(s); });
  // В браузере Ctrl+W закрывает вкладку, поэтому Ctrl в раскладке не используем
  kbm.o.bind.foot.crouch = 'KeyX'; kbm.o.bind.drive.leanb = 'Numpad5'; kbm.o.bind.foot.ps = kbm.o.bind.drive.ps = kbm.o.bind.foot.share = kbm.o.bind.drive.share = '';
  try { kbm.o.sens = Number(localStorage.getItem('lumo-play-sens')) || 1; } catch { /* без памяти */ }
  const tips = new Tips($('#tips'), kbm, 'auto');
  kbm.onLayer = (l) => { document.body.classList.toggle('drive', l === 'drive'); if (active) tips.layer(); if (active) hint(l === 'drive' ? 'За рулём: W — газ, S — тормоз' : 'Пешком', 2000); };

  async function grab() {
    if (!live || active || ended) return;
    if (!control) { hint(why(), wanted ? 0 : 6000); return; }
    try { await $('#video').requestPointerLock({ unadjustedMovement: true }); } catch { try { await $('#video').requestPointerLock(); } catch { hint('Щёлкни по картинке ещё раз', 3000); return; } }
    // Во весь экран браузер отдаёт игре и служебные сочетания клавиш
    if (!document.fullscreenElement) $('#game').requestFullscreen().then(() => { if (navigator.keyboard && navigator.keyboard.lock) navigator.keyboard.lock().catch(() => {}); }).catch(() => { /* можно и в окне */ });
  }
  function free() { if (document.pointerLockElement) document.exitPointerLock(); drop(); }
  function drop() { if (!active) return; active = false; tips.hide(); kbm.clear(); send(NEUTRAL); document.body.classList.remove('playing'); wake(); status(); }
  document.addEventListener('pointerlockchange', () => {
    if (document.pointerLockElement !== $('#video')) { if (active) { drop(); if (!ended && control) hint('Мышь свободна. Щёлкни по картинке, чтобы играть', 4000); } return; }
    active = true; kbm.clear(); kbm.setLayer('foot');
    document.body.classList.add('playing', 'quiet'); $('#keys').hidden = true; tips.enter();
    hint('Играешь! F8 — освободить мышь, F1 — подсказки', 4000); status();
  });
  const step = () => kbm.step(performance.now());
  setInterval(() => { if (active) step(); pad(); }, 4);
  const stop = (e) => { e.preventDefault(); e.stopImmediatePropagation(); };
  addEventListener('keydown', (e) => {
    if (e.code === 'F8') { stop(e); if (e.repeat) return; if (active) free(); else grab(); return; }
    if (!active || e.code === 'Escape' || e.code === 'F11') return;
    stop(e);
    if (e.code === 'F1') { if (!e.repeat) tips.toggle(); return; }
    if (!e.repeat) { kbm.down(e.code); step(); }
  }, true);
  addEventListener('keyup', (e) => { if (active) { stop(e); kbm.up(e.code); step(); } }, true);
  addEventListener('mousedown', (e) => { if (active) { stop(e); kbm.down('Mouse' + e.button); step(); } }, true);
  addEventListener('mouseup', (e) => { if (active) { stop(e); kbm.up('Mouse' + e.button); step(); } }, true);
  let rx = 0; let ry = 0;
  addEventListener('pointerrawupdate', (e) => { if (active) { rx += e.movementX; ry += e.movementY; kbm.move(e.movementX, e.movementY); } }, true);
  addEventListener('mousemove', (e) => {
    if (!active) { rx = 0; ry = 0; wake(); return; }
    const x = e.movementX - rx; const y = e.movementY - ry; rx = 0; ry = 0;
    if (x || y) kbm.move(x, y);
  }, true);
  addEventListener('wheel', (e) => { if (active) { stop(e); kbm.wheel(e.deltaY, performance.now()); } }, { capture: true, passive: false });
  addEventListener('contextmenu', (e) => { if (live && !ended) e.preventDefault(); });
  addEventListener('blur', () => { free(); send(NEUTRAL); });

  /** Геймпад со стандартной раскладкой браузера */
  let padLast = ''; let padAt = 0;
  function pad() {
    if (!live || ended || !control || !document.hasFocus()) { padLast = ''; padOn = false; return; }
    const p = [...navigator.getGamepads()].find((x) => x && x.connected && x.mapping === 'standard');
    if (!p) { if (padOn) { padOn = false; padLast = ''; send(NEUTRAL); } return; }
    const st = (x, y) => { const v = Math.hypot(x, y); if (v < 0.08) return [0, 0]; const k = Math.min(1, (v - 0.08) / 0.9) / v; return [Math.round(x * k * 1000), Math.round(-y * k * 1000)]; };
    const b = (i) => p.buttons[i] || { pressed: false, value: 0 };
    let mask = 0;
    [0, 1, 2, 3, 4, 5, 10, 11, -1, 9, -1, 17, 12, 13, 14, 15].forEach((i, bit) => { if (i >= 0 && b(i).pressed) mask |= 1 << bit; });
    const s = [...st(p.axes[0], p.axes[1]), ...st(p.axes[2], p.axes[3]), Math.round(b(6).value * 255), Math.round(b(7).value * 255), mask].join(' ');
    const now = performance.now();
    if (!padOn) { if (s === NEUTRAL) return; padOn = true; hint('Геймпад подключён, играй', 3000); document.body.classList.add('quiet'); } // включается первым нажатием
    if (active && s === NEUTRAL && padLast === NEUTRAL && now - padMoved > 1500) { padOn = false; return; } // снова взялся за мышь
    if (s !== NEUTRAL) padMoved = now;
    if (s !== padLast || now - padAt > 100) { padLast = s; padAt = now; send(s); }
  }
  let padMoved = 0;

  /* ---------- Панель ---------- */
  function wake() {
    document.body.classList.remove('quiet'); clearTimeout(quietTimer);
    quietTimer = setTimeout(() => { if (live && !$('#bar').matches(':hover, :focus-within')) document.body.classList.add('quiet'); }, 3500);
  }
  let rtt = null;
  function status() {
    const who = !control ? (wanted ? 'Подключение к PS5…' : 'Ты смотришь') : active || padOn ? 'Ты играешь' : 'Управление у тебя';
    $('#status').textContent = who + (rtt === null ? '' : ` · ${rtt} мс`);
    $('#btnPlay').disabled = !control;
  }
  setInterval(async () => {
    if (!live || ended) return;
    (await pc.getStats()).forEach((r) => { if (r.type === 'candidate-pair' && r.nominated && r.currentRoundTripTime != null) rtt = Math.round(r.currentRoundTripTime * 1000); });
    status();
  }, 1000);
  const NAMES = { Mouse0: 'ЛКМ', Mouse1: 'СКМ', Mouse2: 'ПКМ', WheelUp: 'Колесо ↑', WheelDown: 'Колесо ↓', Space: 'Пробел', ShiftLeft: 'Shift', AltLeft: 'Alt', ArrowUp: '↑', ArrowDown: '↓', ArrowLeft: '←', ArrowRight: '→', CapsLock: 'Caps' };
  for (const [l, id] of [['foot', '#kFoot'], ['drive', '#kDrive']]) for (const [a, label] of LAYERS[l]) {
    const c = kbm.o.bind[l][a]; if (!c) continue;
    const t = document.createElement('dt'); t.textContent = NAMES[c] || c.replace('Key', '').replace('Numpad', 'Num ');
    const d = document.createElement('dd'); d.textContent = label;
    $(id).append(t, d);
  }
  $('#sens').value = kbm.o.sens;
  $('#sens').addEventListener('input', (e) => { kbm.o.sens = Number(e.target.value); try { localStorage.setItem('lumo-play-sens', e.target.value); } catch { /* без памяти */ } });
  $('#vol').value = 1; $('#vol').addEventListener('input', (e) => { $('#video').volume = Number(e.target.value); });
  $('#video').addEventListener('click', () => { $('#video').play().catch(() => {}); grab(); });
  $('#btnPlay').addEventListener('click', grab);
  $('#btnKeys').addEventListener('click', () => { $('#keys').hidden = !$('#keys').hidden; });
  $('#btnKeysClose').addEventListener('click', () => { $('#keys').hidden = true; });
  $('#btnFull').addEventListener('click', () => { if (document.fullscreenElement) document.exitFullscreen(); else $('#game').requestFullscreen().catch(() => {}); });
  $('#btnExit').addEventListener('click', () => { try { ctl.send(JSON.stringify({ t: 'bye' })); } catch { /* уже закрыто */ } end('Ты вышел из игры', 'Чтобы вернуться, попроси новое приглашение.'); });
  $('#btnStart').addEventListener('click', start);
  $('#btnCopy').addEventListener('click', async () => {
    const t = $('#code');
    try { await navigator.clipboard.writeText(t.value); } catch { t.focus(); t.select(); document.execCommand('copy'); }
    $('#btnCopy').textContent = 'Скопировано ✓'; setTimeout(() => { $('#btnCopy').textContent = 'Скопировать код'; }, 2000);
  });
  addEventListener('beforeunload', (e) => { if (!ended && (live || !$('#sCode').hidden)) e.preventDefault(); });
  addEventListener('pagehide', () => { try { send(NEUTRAL); ctl.send(JSON.stringify({ t: 'bye' })); } catch { /* уже закрыто */ } });

  (async () => {
    if (!window.RTCPeerConnection || !window.CompressionStream) { show('sNone'); err('Этот браузер не подходит. Открой ссылку в свежем Chrome или Edge.'); return; }
    offer = await readInvite();
    show(offer ? 'sHello' : 'sNone');
    if (!offer && location.hash) err('Ссылка неполная. Скопируй её целиком и открой ещё раз.');
  })();
  addEventListener('hashchange', () => { if (!pc) location.reload(); });
})();
