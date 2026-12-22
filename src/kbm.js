'use strict';
/* Управление PS5 мышью и клавиатурой.
   Нажатия превращаются в состояние геймпада и уходят в консоль через LumoLink.exe (Remote Play). */
(() => {
  const KEY = 'lumo-kbm-v1';
  const BIT = { cross: 0, circle: 1, square: 2, triangle: 3, l1: 4, r1: 5, l3: 6, r3: 7, share: 8, options: 9, ps: 10, touch: 11, up: 12, down: 13, left: 14, right: 15 };
  // [действие, подпись, клавиша по умолчанию]
  const ACTIONS = [
    ['fwd', 'Вперёд', 'KeyW'], ['back', 'Назад', 'KeyS'], ['stl', 'Влево', 'KeyA'], ['str', 'Вправо', 'KeyD'], ['walk', 'Шагом (держать)', 'AltLeft'],
    ['r2', 'R2 — огонь', 'Mouse0'], ['l2', 'L2 — прицел', 'Mouse2'], ['r3', 'R3', 'Mouse1'], ['l3', 'L3', 'ControlLeft'],
    ['cross', '✕', 'ShiftLeft'], ['square', '□', 'Space'], ['circle', '○', 'KeyR'], ['triangle', '△', 'KeyF'],
    ['l1', 'L1', 'Tab'], ['r1', 'R1', 'KeyQ'],
    ['up', 'Крестовина ↑', 'ArrowUp'], ['down', 'Крестовина ↓', 'ArrowDown'], ['left', 'Крестовина ←', 'WheelUp'], ['right', 'Крестовина →', 'WheelDown'],
    ['touch', 'Тачпад', 'KeyV'], ['options', 'Options (меню)', 'Enter'], ['share', 'Create', 'Backspace'], ['ps', 'Кнопка PS', 'Home'],
  ];
  const NAMES = { Mouse0: 'ЛКМ', Mouse1: 'СКМ', Mouse2: 'ПКМ', Mouse3: 'Мышь 4', Mouse4: 'Мышь 5', WheelUp: 'Колесо ↑', WheelDown: 'Колесо ↓', Space: 'Пробел',
    ShiftLeft: 'Shift', ShiftRight: 'Shift пр.', ControlLeft: 'Ctrl', ControlRight: 'Ctrl пр.', AltLeft: 'Alt', AltRight: 'Alt пр.', ArrowUp: '↑', ArrowDown: '↓', ArrowLeft: '←', ArrowRight: '→' };
  const keyName = (c) => (c ? NAMES[c] || c.replace(/^(Key|Digit)/, '').replace('Numpad', 'Num ') : '—');

  /** Скорость мыши (пикс/мс) → отклонение стика. Мёртвую зону игры перепрыгиваем, дальше растём почти линейно */
  function stick(vx, vy, o) {
    const v = Math.hypot(vx, vy);
    if (v < 0.004) return [0, 0];
    const m = Math.min(1, v * o.sens * 0.42);
    const out = Math.min(1, o.dead + (1 - o.dead) * Math.pow(m, 0.85));
    return [(vx / v) * out, (vy / v) * out];
  }

  class Kbm {
    constructor(send) {
      this.send = send;
      this.o = { sens: 1, dead: 0.18, invertY: false, bind: Object.fromEntries(ACTIONS.map((a) => [a[0], a[2]])) };
      this.clear();
    }
    clear() { this.keys = new Set(); this.pulse = new Map(); this.dx = 0; this.dy = 0; this.vx = 0; this.vy = 0; this.moved = false; this.movedAt = 0; this.t = 0; this.last = ''; this.sentAt = 0; }
    down(c) { this.keys.add(c); }
    up(c) { this.keys.delete(c); }
    move(x, y) { this.dx += x; this.dy += y; this.moved = true; }
    wheel(d, now) { this.pulse.set(d < 0 ? 'WheelUp' : 'WheelDown', now + 90); }
    on(a, now) { const c = this.o.bind[a]; return !!c && (this.keys.has(c) || (this.pulse.get(c) || 0) > now); }

    /** Один шаг: собираем состояние геймпада и отправляем, если изменилось (или раз в 100 мс — «я жив») */
    step(now) {
      const dt = this.t ? Math.min(50, Math.max(1, now - this.t)) : 4;
      this.t = now;
      // Мышь шлёт события рывками — сглаживаем ~14 мс, полный останов — без хвоста
      const k = 1 - Math.exp(-dt / 14);
      this.vx += (this.dx / dt - this.vx) * k; this.vy += (this.dy / dt - this.vy) * k;
      this.dx = 0; this.dy = 0;
      if (this.moved) { this.movedAt = now; this.moved = false; } else if (now - this.movedAt > 40) { this.vx = 0; this.vy = 0; }
      const on = (a) => this.on(a, now);
      let lx = on('str') - on('stl'); let ly = on('fwd') - on('back');
      const n = Math.hypot(lx, ly) || 1; const w = on('walk') ? 0.5 : 1;
      lx = (lx / n) * w; ly = (ly / n) * w;
      const [rx, ry] = stick(this.vx, this.vy * (this.o.invertY ? 1 : -1), this.o);
      let mask = 0;
      for (const [a, b] of Object.entries(BIT)) if (on(a)) mask |= 1 << b;
      const r = (x) => Math.round(x * 1000);
      const s = `${r(lx)} ${r(ly)} ${r(rx)} ${r(ry)} ${on('l2') ? 255 : 0} ${on('r2') ? 255 : 0} ${mask}`;
      if (s !== this.last || now - this.sentAt > 100) { this.last = s; this.sentAt = now; this.send(s); }
    }
    release() { this.clear(); this.send('0 0 0 0 0 0 0'); }
  }

  if (typeof document === 'undefined' || !window.api) { window.LumoKbmCore = { Kbm, stick, ACTIONS }; return; }

  /* ---------- Захват и настройки ---------- */
  const $ = (q) => document.querySelector(q);
  const app = $('#app'); const stage = $('#stage'); const link = window.api.link;
  const kbm = new Kbm((s) => link.input(s));
  const cfg = { enabled: false, nick: '', ...load() };
  Object.assign(kbm.o, { sens: cfg.sens || 1, dead: cfg.dead ?? 0.18, invertY: !!cfg.invertY });
  Object.assign(kbm.o.bind, cfg.bind || {});
  let paired = false; let account = false; let state = 'off'; let active = false; let timer = 0; let listening = null;

  function load() { try { return JSON.parse(localStorage.getItem(KEY) || '{}'); } catch { return {}; } }
  function save() {
    const { sens, dead, invertY, bind } = kbm.o;
    try { localStorage.setItem(KEY, JSON.stringify({ enabled: cfg.enabled, nick: cfg.nick, sens, dead, invertY, bind })); } catch { /* ignore */ }
  }
  const say = (t, k) => (window.toast ? window.toast(t, k) : console.log(t));

  const TEXT = {
    off: 'Нажми F8, чтобы играть.', connecting: 'Подключаюсь к PS5…', wake: 'Бужу PS5…', on: 'PS5 подключена. F8 — войти в игру и выйти.', unpaired: '',
  };
  function show_state(text) {
    $('#kbmPair').style.display = paired ? 'none' : '';
    $('#btnKbmLogin').textContent = account ? '1. Аккаунт PSN получен ✓' : '1. Войти в PSN';
    $('#btnKbmLogin').classList.toggle('accent', !account);
    $('#btnKbmPair').classList.toggle('accent', account);
    $('#btnKbmForget').style.display = paired ? '' : 'none';
    $('#kbmPinBox').style.display = state === 'pin' ? '' : 'none';
    const t = state === 'retry' ? `Переподключаюсь: ${text}` : state === 'error' ? `Не получилось: ${text}. Нажми F8, чтобы попробовать снова.` : state === 'pin' ? text : TEXT[state] || text;
    $('#kbmState').textContent = paired ? `${name}. ${t}` : text || '';
  }
  let name = 'PS5';

  async function apply() {
    $('#chkKbm').checked = cfg.enabled;
    $('#kbmBox').style.display = cfg.enabled ? '' : 'none';
    if (!cfg.enabled) { deactivate(); link.disconnect(); return; }
    const i = await link.info();
    paired = !!(i && i.paired); account = !!(i && i.account); if (i && i.name) name = i.name;
    show_state();
  }

  link.onMsg((m) => {
    const was = state;
    state = m.state;
    if (m.state === 'unpaired') paired = false;
    show_state(m.text);
    if (!active) return;
    if (m.state === 'on') say('PS5 подключена, можно играть', 'ok');
    else if (m.state === 'retry' && was !== 'retry') say(`Связь с PS5 прервалась: ${m.text}. Переподключаюсь`, 'warn');
    else if (m.state === 'error') { deactivate(); say(`Нет связи с PS5: ${m.text}`, 'err'); }
    else if (m.state === 'pin') { deactivate(); app.classList.add('drawer-open'); $('#kbmPinBox').scrollIntoView({ block: 'center' }); $('#kbmPin').focus(); }
  });

  async function login() {
    const b = $('#btnKbmLogin');
    b.disabled = true; $('#kbmState').textContent = '';
    const r = await link.login();
    b.disabled = false;
    if (r && r.ok) { account = true; show_state('Аккаунт получен. Введи код с экрана PS5'); $('#kbmCode').focus(); }
    else show_state((r && r.error) || '');
  }

  async function pair() {
    const b = $('#btnKbmPair');
    cfg.nick = $('#kbmNick').value.trim(); save();
    b.disabled = true; b.textContent = 'Привязываю…'; $('#kbmState').textContent = '';
    const r = await link.pair({ nick: cfg.nick, pin: $('#kbmCode').value });
    b.disabled = false; b.textContent = '3. Привязать PS5';
    if (r && r.ok) { paired = true; name = r.name || 'PS5'; state = 'off'; $('#kbmCode').value = ''; show_state(); say(`${name} привязана. Нажми F8, чтобы играть`, 'ok'); }
    else $('#kbmState').textContent = (r && r.error) || 'Не получилось';
  }

  async function activate() {
    if (active) return;
    if (!cfg.enabled || !paired) {
      if (!cfg.enabled) { cfg.enabled = true; save(); await apply(); }
      if (!paired) { app.classList.add('drawer-open'); $('#kbmPair').scrollIntoView({ block: 'center' }); $(account ? '#kbmCode' : '#btnKbmLogin').focus(); say('Сначала привяжи PS5 — это один раз', 'info'); return; }
    }
    if (app.classList.contains('editing')) return;
    app.classList.remove('drawer-open', 'studio-open');
    if (document.activeElement) document.activeElement.blur();
    if (state !== 'on') link.connect();
    try { await stage.requestPointerLock({ unadjustedMovement: true }); }
    catch { try { await stage.requestPointerLock(); } catch { say('Не удалось захватить мышь, щёлкни по картинке и нажми F8 ещё раз', 'warn'); } }
  }

  function deactivate() {
    if (document.pointerLockElement) document.exitPointerLock();
    if (!active) return;
    active = false;
    clearInterval(timer);
    kbm.release();
    app.classList.remove('kbm-on');
  }

  document.addEventListener('pointerlockchange', () => {
    if (document.pointerLockElement !== stage) { if (active) { deactivate(); say('Мышь и клавиатура свободны. F8 — вернуться в игру', 'info'); } return; }
    active = true;
    kbm.clear();
    app.classList.add('kbm-on');
    clearInterval(timer);
    timer = setInterval(() => kbm.step(performance.now()), 4);
    say(state === 'on' ? 'Управление игрой включено. F8 или Esc — выйти' : 'Подключаюсь к PS5…', state === 'on' ? 'ok' : 'info');
  });
  window.addEventListener('blur', deactivate);

  // Перехватываем раньше горячих клавиш Lumo: в игре S — это «назад», а не скриншот
  const stop = (e) => { e.preventDefault(); e.stopImmediatePropagation(); };
  window.addEventListener('keydown', (e) => {
    if (listening) { stop(e); if (e.code !== 'Escape' && e.code !== 'F8') bind(e.code); else bind(null); return; }
    if (e.code === 'F8') { stop(e); if (!e.repeat) { if (active) deactivate(); else activate(); } return; }
    if (!active) return;
    // F9 — клип, F11 — полный экран: работают и во время игры
    if (e.code === 'F9' || e.code === 'F11' || e.code === 'Escape') return;
    stop(e);
    if (!e.repeat) kbm.down(e.code);
  }, true);
  window.addEventListener('keyup', (e) => { if (active) { kbm.up(e.code); if (e.code !== 'F9' && e.code !== 'F11') stop(e); } }, true);
  window.addEventListener('mousedown', (e) => { if (listening) { stop(e); bind('Mouse' + e.button); } else if (active) { stop(e); kbm.down('Mouse' + e.button); } }, true);
  window.addEventListener('mouseup', (e) => { if (active) { stop(e); kbm.up('Mouse' + e.button); } }, true);
  window.addEventListener('mousemove', (e) => { if (active) { e.stopImmediatePropagation(); kbm.move(e.movementX, e.movementY); } }, true);
  window.addEventListener('wheel', (e) => { if (listening) { stop(e); bind(e.deltaY < 0 ? 'WheelUp' : 'WheelDown'); } else if (active) { stop(e); kbm.wheel(e.deltaY, performance.now()); } }, { capture: true, passive: false });
  let justBound = false;
  for (const t of ['click', 'dblclick', 'contextmenu', 'auxclick']) window.addEventListener(t, (e) => { if (active || justBound) { stop(e); justBound = false; } }, true);

  /* ---------- Раскладка ---------- */
  function drawKeys() {
    const box = $('#kbmKeys');
    box.textContent = '';
    for (const [a, label] of ACTIONS) {
      const row = document.createElement('div');
      const b = document.createElement('button');
      b.className = 'btn small';
      b.textContent = listening === a ? 'Нажми…' : keyName(kbm.o.bind[a]);
      b.addEventListener('click', () => { listening = a; drawKeys(); });
      const s = document.createElement('span');
      s.textContent = label;
      row.append(b, s);
      box.append(row);
    }
  }
  function bind(code) {
    const a = listening;
    listening = null;
    if (code) {
      // Одна клавиша — одно действие: у прежнего владельца забираем
      for (const k of Object.keys(kbm.o.bind)) if (kbm.o.bind[k] === code) kbm.o.bind[k] = '';
      kbm.o.bind[a] = code;
      justBound = code.startsWith('Mouse');
      setTimeout(() => { justBound = false; }, 300);
      save();
    }
    drawKeys();
  }

  const show = () => {
    $('#kbmSens').value = kbm.o.sens; $('#kbmSensVal').textContent = kbm.o.sens.toFixed(2);
    $('#kbmDead').value = kbm.o.dead; $('#kbmDeadVal').textContent = Math.round(kbm.o.dead * 100) + '%';
    for (const r of [$('#kbmSens'), $('#kbmDead')]) r.style.setProperty('--val', ((r.value - r.min) / (r.max - r.min)) * 100);
    $('#chkKbmInv').checked = kbm.o.invertY; $('#kbmNick').value = cfg.nick || '';
  };
  $('#chkKbm').addEventListener('change', (e) => { cfg.enabled = e.target.checked; save(); apply(); });
  $('#kbmSens').addEventListener('input', (e) => { kbm.o.sens = Number(e.target.value); save(); show(); });
  $('#kbmDead').addEventListener('input', (e) => { kbm.o.dead = Number(e.target.value); save(); show(); });
  $('#chkKbmInv').addEventListener('change', (e) => { kbm.o.invertY = e.target.checked; save(); });
  $('#btnKbmPair').addEventListener('click', pair);
  $('#btnKbmLogin').addEventListener('click', login);
  for (const q of ['#kbmNick', '#kbmCode']) $(q).addEventListener('keydown', (e) => { if (e.key === 'Enter') pair(); });
  $('#btnKbmPin').addEventListener('click', () => { link.pin($('#kbmPin').value); $('#kbmPin').value = ''; });
  $('#btnKbmForget').addEventListener('click', async () => { deactivate(); await link.forget(); paired = false; account = false; state = 'off'; show_state(); });
  $('#btnKbmReset').addEventListener('click', () => { for (const [a, , c] of ACTIONS) kbm.o.bind[a] = c; save(); drawKeys(); });
  show(); drawKeys(); apply();
  window.LumoKbm = kbm;
})();
