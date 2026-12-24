'use strict';
/* Управление PS5 мышью и клавиатурой.
   Нажатия превращаются в состояние геймпада и уходят в консоль через LumoLink.exe (Remote Play). */
(() => {
  const KEY = 'lumo-kbm-v1';
  const BIT = { cross: 0, circle: 1, square: 2, triangle: 3, l1: 4, r1: 5, l3: 6, r3: 7, share: 8, options: 9, ps: 10, touch: 11, up: 12, down: 13, left: 14, right: 15 };
  // Две раскладки: пешком и за рулём. [код, подпись, клавиша по умолчанию, что жмёт на геймпаде]
  // «cross+l1» — несколько кнопок сразу, «aim:up» — только пока держишь прицел, ly+ / ly- / lx+ / lx- — левый стик
  const FOOT = [
    ['fwd', 'Вперёд', 'KeyW', 'ly+'], ['back', 'Назад', 'KeyS', 'ly-'], ['stl', 'Влево', 'KeyA', 'lx-'], ['str', 'Вправо', 'KeyD', 'lx+'],
    ['run', 'Бег (L3)', 'ShiftLeft', 'l3'], ['walk', 'Шагом (держать)', 'AltLeft', 'walk'],
    ['jump', 'Прыжок (✕)', 'Space', 'cross'], ['crouch', 'Присесть (○)', 'ControlLeft', 'circle'],
    ['fire', 'Огонь (R2)', 'Mouse0', 'r2'], ['aim', 'Прицел (L2)', 'Mouse2', 'l2'],
    ['cover', 'Укрытие (R1)', 'KeyQ', 'r1'], ['melee', 'Удар (□)', 'KeyR', 'square'],
    ['enter', 'Сесть в машину (△)', 'KeyF', 'triangle'], ['use', 'Действие (△)', 'KeyE', 'triangle'],
    ['gear', 'Снаряжение (L1)', 'Tab', 'l1'], ['look', 'Назад / зум (R3)', 'KeyC', 'r3'], ['zoom', 'Назад / зум (R3)', 'Mouse1', 'r3'],
    ['zin', 'Прицел ближе', 'WheelUp', 'aim:up'], ['zout', 'Прицел дальше', 'WheelDown', 'aim:down'],
    ['phone', 'Телефон (↑)', 'ArrowUp', 'up'], ['down', 'Навигация (↓)', 'ArrowDown', 'down'], ['radar', 'Мини-карта (↓)', 'KeyZ', 'down'],
    ['left', 'Радио (←)', 'ArrowLeft', 'left'], ['right', 'Партнёр (→)', 'ArrowRight', 'right'], ['boom', 'Подрыв (→)', 'KeyG', 'right'],
    ['focus', 'Фокус (L3+R3)', 'CapsLock', 'l3+r3'], ['map', 'Карта (тачпад)', 'KeyM', 'touch'],
    ['pause', 'Пауза (Options)', 'KeyP', 'options'], ['ok', 'Выбрать (✕)', 'Enter', 'cross'], ['esc', 'Отмена (○)', 'Backspace', 'circle'],
    ['share', 'Create', 'Insert', 'share'], ['ps', 'Кнопка PS', 'Home', 'ps'], ['mode', 'За руль', 'KeyT', 'mode'],
  ];
  const DRIVE = [
    ['fwd', 'Газ (R2)', 'KeyW', 'r2'], ['back', 'Тормоз (L2)', 'KeyS', 'l2'], ['stl', 'Влево', 'KeyA', 'lx-'], ['str', 'Вправо', 'KeyD', 'lx+'],
    ['hand', 'Ручник (✕)', 'Space', 'cross'], ['fire', 'Огонь (R1)', 'Mouse0', 'r1'], ['gun', 'Оружие (L1)', 'Mouse2', 'l1'], ['gear', 'Выбор оружия (L1)', 'Tab', 'l1'],
    ['exit', 'Выйти (△)', 'KeyF', 'triangle'], ['nitro', 'Нитро (L3)', 'ShiftLeft', 'l3'], ['horn', 'Гудок (L3)', 'KeyE', 'l3'],
    ['light', 'Фары (○)', 'KeyH', 'circle'], ['duck', 'Пригнуться (○)', 'KeyX', 'circle'], ['melee', 'Удар (□)', 'KeyR', 'square'],
    ['look', 'Назад (R3)', 'KeyC', 'r3'], ['radio', 'Радио, меню (←)', 'KeyQ', 'left'],
    ['leanf', 'Наклон вперёд', 'Numpad8', 'ly+'], ['leanb', 'Наклон назад', 'ControlLeft', 'ly-'],
    ['phone', 'Телефон (↑)', 'ArrowUp', 'up'], ['down', 'Навигация (↓)', 'ArrowDown', 'down'], ['radar', 'Мини-карта (↓)', 'KeyZ', 'down'],
    ['left', 'Поворотник ←', 'ArrowLeft', 'left'], ['right', 'Поворотник →', 'ArrowRight', 'right'],
    ['focus', 'Фокус (L3+R3)', 'CapsLock', 'l3+r3'], ['map', 'Карта (тачпад)', 'KeyM', 'touch'],
    ['pause', 'Пауза (Options)', 'KeyP', 'options'], ['ok', 'Выбрать (✕)', 'Enter', 'cross'], ['esc', 'Отмена (○)', 'Backspace', 'circle'],
    ['share', 'Create', 'Insert', 'share'], ['ps', 'Кнопка PS', 'Home', 'ps'], ['mode', 'Пешком', 'KeyT', 'mode'],
  ];
  const LAYERS = { foot: FOOT, drive: DRIVE };
  const defaults = (l) => Object.fromEntries(LAYERS[l].map((a) => [a[0], a[2]]));
  const NAMES = { Mouse0: 'ЛКМ', Mouse1: 'СКМ', Mouse2: 'ПКМ', Mouse3: 'Мышь 4', Mouse4: 'Мышь 5', WheelUp: 'Колесо ↑', WheelDown: 'Колесо ↓', Space: 'Пробел',
    ShiftLeft: 'Shift', ShiftRight: 'Shift пр.', ControlLeft: 'Ctrl', ControlRight: 'Ctrl пр.', AltLeft: 'Alt', AltRight: 'Alt пр.', ArrowUp: '↑', ArrowDown: '↓', ArrowLeft: '←', ArrowRight: '→', CapsLock: 'Caps', Backspace: 'Backsp.' };
  const keyName = (c) => (c ? NAMES[c] || c.replace(/^(Key|Digit)/, '').replace('Numpad', 'Num ') : '—');

  /** Какое отклонение стика даёт нужную скорость поворота r (0…1 от самой быстрой).
      c — замер игры [[отклонение, скорость], …] из feel.js; без него угадываем обычную для стика кривую */
  function deflect(r, dead, c) {
    if (!c) return dead + (1 - dead) * Math.pow(r, 0.7);
    for (let i = 1; i < c.length; i++) if (r <= c[i][1]) { const [d0, r0] = c[i - 1]; const [d1, r1] = c[i]; return d0 + ((d1 - d0) * (r - r0)) / Math.max(1e-6, r1 - r0); }
    return 1;
  }
  const SPREAD = 28;  // мс: игра читает геймпад раз в кадр, поэтому движение растягиваем примерно на кадр
  const DEBT = 170;   // мс: сколько поворота можно «задолжать», если рукой двинули быстрее, чем умеет игра
  class Kbm {
    constructor(send) {
      this.send = send;
      this.o = { sens: 1, aim: 1, dead: 0.18, feel: null, invertY: false, bind: { foot: defaults('foot'), drive: defaults('drive') } };
      this.layer = 'foot'; this.leaving = false; this.onLayer = () => {};
      this.clear();
    }
    clear() { this.keys = new Set(); this.hit = new Map(); this.pulse = new Map(); this.dx = 0; this.dy = 0; this.px = 0; this.py = 0; this.moved = false; this.movedAt = 0; this.t = 0; this.last = ''; this.sentAt = 0; }
    /** by: hand — клавишей, exit — вышел из машины, auto — Lumo по картинке */
    setLayer(l, by) { this.leaving = false; if (l !== this.layer) { this.layer = l; this.onLayer(l, by); } }
    down(c) {
      const b = this.o.bind[this.layer];
      if (c === b.mode) { this.setLayer(this.layer === 'foot' ? 'drive' : 'foot', 'hand'); return; }
      this.keys.add(c); this.hit.set(c, 0);
      if (this.layer === 'drive' && c === b.exit) this.leaving = true;
    }
    up(c) {
      // Очень короткое нажатие всё равно должно дойти до консоли
      if (this.hit.get(c) === 0) this.pulse.set(c, this.t + 40);
      this.hit.delete(c); this.keys.delete(c);
      if (this.leaving && c === this.o.bind.drive.exit) this.setLayer('foot', 'exit'); // вышел из машины — дальше пешком
    }
    move(x, y) { this.dx += x; this.dy += y; this.moved = true; }
    wheel(d, now) { this.pulse.set(d < 0 ? 'WheelUp' : 'WheelDown', now + 90); }
    held(c, now) { return !!c && (this.keys.has(c) || (this.pulse.get(c) || 0) > now); }

    /** Один шаг: собираем состояние геймпада и отправляем, если изменилось (или раз в 100 мс — «я жив») */
    step(now) {
      const dt = this.t ? Math.min(50, Math.max(1, now - this.t)) : 4;
      this.t = now;
      for (const c of this.keys) this.hit.set(c, 1);
      const bind = this.o.bind[this.layer]; const out = new Set(); const aimed = [];
      for (const [a, , , what] of LAYERS[this.layer]) {
        if (!this.held(bind[a], now)) continue;
        if (what.startsWith('aim:')) aimed.push(what.slice(4)); else for (const w of what.split('+').length > 1 && !/^l[xy]\+$/.test(what) ? what.split('+') : [what]) out.add(w);
      }
      if (out.has('l2')) aimed.forEach((w) => out.add(w));
      const on = (w) => out.has(w);
      let lx = on('lx+') - on('lx-'); let ly = on('ly+') - on('ly-');
      const n = Math.hypot(lx, ly) || 1; const w = on('walk') ? 0.5 : 1;
      lx = (lx / n) * w; ly = (ly / n) * w;
      // Мышь на ПК поворачивает на расстояние, а стик — на скорость. Копим пройденный мышью путь и отдаём его игре
      // скоростью так, чтобы сумма сошлась: сдвинул мышь на столько же — повернулся на столько же
      const l2 = on('l2'); const f = this.o.feel;
      const g = this.o.sens * (l2 ? this.o.aim * ((f && f.aimK) || 1) : 1) * 0.42;
      this.px += this.dx * g; this.py += this.dy * g * (this.o.invertY ? 1 : -1);
      this.dx = 0; this.dy = 0;
      if (this.moved) { this.movedAt = now; this.moved = false; }
      let p = Math.hypot(this.px, this.py); let rx = 0; let ry = 0;
      if (p > DEBT) { this.px *= DEBT / p; this.py *= DEBT / p; p = DEBT; }
      if (p > 0.12 || (p > 0 && now - this.movedAt < 40)) {
        const rate = Math.min(1, p / SPREAD); const d = Math.min(1, deflect(rate, this.o.dead, f && ((l2 && f.aimCurve) || f.curve)));
        rx = (this.px / p) * d; ry = (this.py / p) * d;
        const left = Math.max(0, 1 - (rate * dt) / p); this.px *= left; this.py *= left;
      } else { this.px = 0; this.py = 0; }
      let mask = 0;
      for (const [a, b] of Object.entries(BIT)) if (on(a)) mask |= 1 << b;
      const r = (x) => Math.round(x * 1000);
      const s = `${r(lx)} ${r(ly)} ${r(rx)} ${r(ry)} ${on('l2') ? 255 : 0} ${on('r2') ? 255 : 0} ${mask}`;
      if (s !== this.last || now - this.sentAt > 100) { this.last = s; this.sentAt = now; this.send(s); }
    }
    release() { this.clear(); this.send('0 0 0 0 0 0 0'); }
  }

  /* Подсказки поверх игры: столбик у правого края, только главное. F1 — показать или скрыть.
     auto — появляются на 10 секунд при входе и смене раскладки, on — всегда, off — только по F1 */
  const TIPS = {
    foot: [['run', 'бег'], ['jump', 'прыжок'], ['crouch', 'присесть'], ['cover', 'укрытие'], ['melee', 'удар'], ['use', 'действие'], ['enter', 'сесть в машину'], ['gear', 'снаряжение'], ['look', 'назад'], ['phone', 'телефон'], ['map', 'карта'], ['pause', 'пауза'], ['mode', 'я за рулём']],
    drive: [['fwd', 'газ'], ['back', 'тормоз'], ['hand', 'ручник'], ['nitro', 'нитро'], ['horn', 'гудок'], ['light', 'фары'], ['fire', 'огонь'], ['radio', 'радио, меню'], ['look', 'назад'], ['map', 'карта'], ['pause', 'пауза'], ['exit', 'выйти'], ['mode', 'я пешком']],
  };
  class Tips {
    constructor(box, kbm, mode) { this.box = box; this.kbm = kbm; this.mode = mode; this.timer = 0; this.shown = false; box.classList.add('tips'); }
    draw() {
      this.box.textContent = '';
      const row = (key, text) => { const d = document.createElement('div'); const s = document.createElement('span'); s.textContent = text; const k = document.createElement('kbd'); k.textContent = key; d.append(s, k); this.box.append(d); };
      const b = this.kbm.o.bind[this.kbm.layer];
      for (const [a, text] of TIPS[this.kbm.layer]) if (b[a]) row(keyName(b[a]), text);
      row('F1', 'подсказки');
    }
    show(ms) { clearTimeout(this.timer); this.draw(); this.shown = true; this.box.classList.add('on'); if (ms) this.timer = setTimeout(() => this.hide(), ms); }
    hide() { clearTimeout(this.timer); this.shown = false; this.box.classList.remove('on'); }
    /** Вошли в игру или сменили раскладку */
    enter() { if (this.mode === 'on') this.show(0); else if (this.mode === 'auto') this.show(10000); else this.hide(); }
    toggle() { if (this.shown) this.hide(); else this.show(this.mode === 'on' ? 0 : 10000); }
    layer() { if (this.mode === 'on' && !this.shown) return; if (this.mode === 'off') { if (this.shown) this.draw(); return; } this.enter(); }
  }

  /** Замер из настроек или от друга: берём, только если он похож на правду */
  function goodFeel(f) {
    const curve = (c) => Array.isArray(c) && c.length > 2 && c.length < 40 && c.every((p, i) => Array.isArray(p) && p.length === 2 && p.every((x) => typeof x === 'number' && x >= 0 && x <= 1) && (!i || (p[0] > c[i - 1][0] && p[1] >= c[i - 1][1]))) && c[c.length - 1][1] === 1;
    if (!f || !curve(f.curve)) return null;
    return { curve: f.curve, ...(curve(f.aimCurve) && f.aimK >= 0.4 && f.aimK <= 3 ? { aimCurve: f.aimCurve, aimK: f.aimK } : {}) };
  }

  if (typeof document === 'undefined' || !window.api) { window.LumoKbmCore = { Kbm, deflect, goodFeel, LAYERS, Tips, TIPS }; return; }

  /* ---------- Захват и настройки ---------- */
  const $ = (q) => document.querySelector(q);
  const app = $('#app'); const stage = $('#stage'); const link = window.api.link;
  const kbm = new Kbm((s) => { if (!(window.LumoGuest && window.LumoGuest.busy)) link.input(s); }); // пока играет друг, свои нажатия молчат
  const cfg = { enabled: false, nick: '', ...load() };
  Object.assign(kbm.o, { sens: cfg.sens || 1, aim: cfg.aim || 1, feel: goodFeel(cfg.feel), dead: cfg.dead ?? 0.18, invertY: !!cfg.invertY });
  // keys2: раскладка с версии 1.6.2, прежняя (bind) к ней не подходит
  for (const l of Object.keys(LAYERS)) for (const a of Object.keys(kbm.o.bind[l])) if (typeof ((cfg.keys2 || {})[l] || {})[a] === 'string') kbm.o.bind[l][a] = cfg.keys2[l][a];
  // Раскладка из 1.6.2: Shift за рулём был наклоном, теперь это нитро
  const old = cfg.keys2 && cfg.keys2.drive;
  if (old && old.nitro === undefined) {
    const d = kbm.o.bind.drive;
    if (d.leanf === 'ShiftLeft') d.leanf = Object.values(d).includes('Numpad8') ? '' : 'Numpad8';
    if (Object.keys(d).some((a) => a !== 'nitro' && d[a] === 'ShiftLeft')) d.nitro = ''; // Shift занят своим действием
  }
  const tips = new Tips($('#kbmTips'), kbm, ['auto', 'on', 'off'].includes(cfg.tips) ? cfg.tips : 'auto');
  let paired = false; let account = false; let state = 'off'; let active = false; let timer = 0; let listening = null;

  function load() { try { return JSON.parse(localStorage.getItem(KEY) || '{}'); } catch { return {}; } }
  function save() {
    const { sens, aim, feel, dead, invertY, bind } = kbm.o;
    try { localStorage.setItem(KEY, JSON.stringify({ enabled: cfg.enabled, scene: cfg.scene, nick: cfg.nick, sens, aim, feel, dead, invertY, keys2: bind, tips: tips.mode })); } catch { /* ignore */ }
  }
  const say = (t, k) => (window.toast ? window.toast(t, k) : console.log(t));

  const TEXT = {
    off: 'Нажми F8, чтобы играть.', connecting: 'Подключаюсь к PS5…', wake: 'Бужу PS5…', on: 'PS5 подключена. F8 — войти в игру и выйти.', unpaired: '',
  };
  function show_state(text) {
    $('#kbmPair').style.display = paired ? 'none' : '';
    $('#kbmPower').style.display = paired ? '' : 'none';
    $('#btnWake').style.display = paired ? '' : 'none';
    $('#btnKbmLogin').textContent = account ? '1. Аккаунт PSN получен ✓' : '1. Войти в PSN';
    $('#btnKbmLogin').classList.toggle('accent', !account);
    $('#btnKbmPair').classList.toggle('accent', account);
    $('#btnKbmForget').style.display = paired ? '' : 'none';
    $('#kbmPinBox').style.display = state === 'pin' ? '' : 'none';
    const t = state === 'retry' ? `Переподключаюсь: ${text}` : state === 'error' ? `Не получилось: ${text}. Нажми F8, чтобы попробовать снова.` : state === 'pin' ? text : TEXT[state] || text;
    $('#kbmState').textContent = paired ? (!cfg.enabled && state === 'off' ? `${name} привязана.` : `${name}. ${t}`) : text || '';
  }
  let name = 'PS5';

  async function apply() {
    $('#chkKbm').checked = cfg.enabled;
    $('#kbmBox').style.display = cfg.enabled ? '' : 'none';
    if (!cfg.enabled) { deactivate(); link.disconnect(); }
    // Вход в PSN и привязку читаем всегда: питание PS5 и игра с другом нужны и без мыши с клавиатурой
    const i = await link.info();
    paired = !!(i && i.paired); account = !!(i && i.account); if (i && i.name) name = i.name;
    show_state(i && i.broken ? 'Ключ PS5 не читается. Привяжи её заново: в PSN входить не нужно, хватит кода с экрана PS5.' : '');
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
    else if (m.state === 'pin') { deactivate(); app.classList.add('drawer-open'); window.LumoTabs.reveal($('#kbmPinBox')); $('#kbmPin').focus(); }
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

  // Для игры с другом: связь с PS5 нужна, даже если сам мышью и клавиатурой не играешь
  window.LumoKbmHost = {
    async connect() {
      if (!cfg.enabled) { cfg.enabled = true; save(); await apply(); }
      if (!paired) { app.classList.add('drawer-open'); window.LumoTabs.reveal($('#kbmPair')); say('Сначала привяжи PS5 — это один раз', 'info'); return false; }
      deactivate();
      if (state !== 'on') link.connect();
      return true;
    },
  };

  /* ---------- Настройка мыши под игру: замер по картинке, см. feel.js ---------- */
  let tuning = null; // { off } — идёт замер
  async function tune() {
    if (tuning) return;
    const F = window.LumoFeel; const video = $('#video'); const box = $('#feelBox');
    if (!video.videoWidth || video.paused) { say('Сначала включи картинку с карты захвата', 'warn'); return; }
    if (window.LumoGuest && window.LumoGuest.busy) { say('Сначала забери управление у друга', 'warn'); return; }
    if (!(await window.LumoKbmHost.connect())) return;
    const T = { off: false }; tuning = T;
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const show = (t, p) => { box.firstElementChild.textContent = t; box.lastElementChild.style.width = `${Math.round(p * 100)}%`; };
    const cancel = (e) => { if (e.type === 'keydown') stop(e); T.off = true; };
    app.classList.remove('drawer-open'); box.classList.add('on');
    window.addEventListener('keydown', cancel, true); window.addEventListener('mousedown', cancel, true); window.addEventListener('blur', cancel);
    // PS5 должна слышать геймпад постоянно: молчание дольше 0,4 с она примет за отпущенный стик
    let line = '0 0 0 0 0 0 0'; const beat = setInterval(() => { if (!T.off) link.input(line); }, 50);
    const send = (s) => { line = s; link.input(s); };
    const c = document.createElement('canvas'); c.width = F.W; c.height = F.H;
    const g = c.getContext('2d', { willReadFrequently: true }); let sink = null; let aiming = false;
    const frame = () => {
      if (tuning !== T) return;
      if (sink) { const w = video.videoWidth; const h = video.videoHeight; g.drawImage(video, 0, h * 0.24, w, h * 0.38, 0, 0, F.W, F.H); sink(F.edges(g.getImageData(0, 0, F.W, F.H).data, aiming)); }
      video.requestVideoFrameCallback(frame);
    };
    video.requestVideoFrameCallback(frame);
    let res = null; let why = '';
    try {
      for (let i = 0; i < 300 && state !== 'on' && !T.off; i++) { show('Подключаюсь к PS5…', 0); if (state === 'error' || state === 'pin') { why = 'Нет связи с PS5'; T.off = true; } await wait(100); }
      if (state !== 'on' && !T.off) { why = 'PS5 не ответила'; T.off = true; }
      for (let i = 3; i > 0 && !T.off; i--) { show(`Начинаю через ${i}. Ничего не трогай`, 0); await wait(1000); }
      if (!T.off) res = await F.run({ send, wait, now: () => performance.now(), onFrame: (f) => { sink = f; }, stopped: () => T.off || state !== 'on', step: (p, aim) => { aiming = aim; show(aim ? 'Меряю камеру с прицелом…' : 'Меряю камеру…', p); } });
    } finally {
      clearInterval(beat); link.input('0 0 0 0 0 0 0'); tuning = null; box.classList.remove('on');
      window.removeEventListener('keydown', cancel, true); window.removeEventListener('mousedown', cancel, true); window.removeEventListener('blur', cancel);
    }
    const good = goodFeel(res);
    if (good) { kbm.o.feel = good; save(); show_feel(); say(good.aimCurve ? 'Мышь настроена под игру. F8 — играть' : 'Мышь настроена, но прицел измерить не вышло. Возьми оружие в руки и повтори', good.aimCurve ? 'ok' : 'warn'); }
    else if (T.off) say(why || 'Настройка мыши остановлена', why ? 'err' : 'info');
    else if (state !== 'on') say('Связь с PS5 прервалась, настройка не закончена', 'err');
    else say('Не вижу, как крутится камера. Встань на открытом месте, закрой меню игры и повтори', 'warn');
  }
  function show_feel() {
    const f = kbm.o.feel;
    $('#kbmDeadBox').style.display = f ? 'none' : '';
    $('#btnFeelOff').style.display = f ? '' : 'none';
    $('#btnFeel').textContent = f ? 'Настроить заново' : 'Настроить мышь под игру';
    $('#btnFeel').classList.toggle('accent', !f);
    $('#feelState').textContent = f ? (f.aimCurve ? 'Настроено. Поменял чувствительность в самой игре — настрой заново.' : 'Настроено без прицела. Возьми оружие и настрой заново.') : 'Встань на открытом месте без людей, с оружием в руках. Полминуты камера будет крутиться сама.';
  }

  async function activate() {
    if (active || tuning) return;
    if (window.LumoGuest && window.LumoGuest.busy) window.LumoGuest.take(true); // F8 — забрать управление у друга
    if (!cfg.enabled || !paired) {
      if (!cfg.enabled) { cfg.enabled = true; save(); await apply(); }
      if (!paired) { app.classList.add('drawer-open'); window.LumoTabs.reveal($('#kbmPair')); $(account ? '#kbmCode' : '#btnKbmLogin').focus(); say('Сначала привяжи PS5 — это один раз', 'info'); return; }
    }
    if (app.classList.contains('editing')) return;
    app.classList.remove('drawer-open');
    if (document.activeElement) document.activeElement.blur();
    if (state !== 'on') link.connect();
    try { await stage.requestPointerLock({ unadjustedMovement: true }); }
    catch { try { await stage.requestPointerLock(); } catch { say('Не удалось захватить мышь, щёлкни по картинке и нажми F8 ещё раз', 'warn'); } }
  }

  /* ---------- Сам понимает, пешком ты или за рулём: см. scene.js ---------- */
  const scene = new window.LumoScene.Scene({
    video: $('#video'),
    change: (l) => { if (active) kbm.setLayer(l, 'auto'); },
    progress: (done) => { show_scene(); if (done) say('Научился: раскладка теперь меняется сама, когда садишься за руль', 'ok'); },
  });
  scene.on = cfg.scene !== false;
  function show_scene() {
    const L = scene.L; const p = Math.round(L.progress() * 100);
    $('#chkScene').checked = scene.on;
    $('#sceneState').textContent = !scene.on ? '' : L.ready ? 'Готово: раскладка меняется сама. Ошиблась — нажми T, запомню.' : p ? `Учусь: ${p}%. Пока переключай сам: T, когда сел за руль.` : 'Первые поездки переключай сам: T, когда сел за руль. Я запомню, чем отличается экран.';
    $('#btnSceneReset').style.display = scene.on && p ? '' : 'none';
  }

  kbm.onLayer = (l, by) => {
    if (active) scene.note(l, by);
    app.classList.toggle('kbm-drive', l === 'drive');
    if (active) tips.layer();
    if (active) say(l === 'drive' ? `За рулём: ${keyName(kbm.o.bind.drive.fwd)} — газ, ${keyName(kbm.o.bind.drive.back)} — тормоз` : 'Пешком', 'info');
  };

  function deactivate() {
    if (document.pointerLockElement) document.exitPointerLock();
    if (!active) return;
    active = false;
    scene.stop(); show_scene();
    clearInterval(timer);
    kbm.release();
    tips.hide();
    app.classList.remove('kbm-on');
  }

  document.addEventListener('pointerlockchange', () => {
    if (document.pointerLockElement !== stage) { if (active) { deactivate(); say('Мышь и клавиатура свободны. F8 — вернуться в игру', 'info'); } return; }
    kbm.clear();
    kbm.setLayer('foot');
    active = true;
    scene.start('foot');
    app.classList.add('kbm-on');
    tips.enter();
    clearInterval(timer);
    timer = setInterval(() => kbm.step(performance.now()), 4);
    say(state === 'on' ? 'Управление игрой включено. F8 или Esc — выйти' : 'Подключаюсь к PS5…', state === 'on' ? 'ok' : 'info');
  });
  window.addEventListener('blur', deactivate);

  // Перехватываем раньше горячих клавиш Lumo: в игре S — это «назад», а не скриншот
  const now = () => kbm.step(performance.now()); // нажатие уходит сразу, не дожидаясь таймера
  const stop = (e) => { e.preventDefault(); e.stopImmediatePropagation(); };
  window.addEventListener('keydown', (e) => {
    if (listening) { stop(e); if (!['Escape', 'F8', 'F1'].includes(e.code)) bind(e.code); else bind(null); return; }
    if (tuning) return;
    if (e.code === 'F8') { stop(e); if (!e.repeat) { if (active) deactivate(); else activate(); } return; }
    if (!active) return;
    // F11 — полный экран: работает и во время игры
    if (e.code === 'F11' || e.code === 'Escape') return;
    stop(e);
    if (e.code === 'F1') { if (!e.repeat) tips.toggle(); return; }
    if (!e.repeat) { kbm.down(e.code); now(); }
  }, true);
  window.addEventListener('keyup', (e) => { if (active) { kbm.up(e.code); now(); if (e.code !== 'F11') stop(e); } }, true);
  window.addEventListener('mousedown', (e) => { if (listening) { stop(e); bind('Mouse' + e.button); } else if (active) { stop(e); kbm.down('Mouse' + e.button); now(); } }, true);
  window.addEventListener('mouseup', (e) => { if (active) { stop(e); kbm.up('Mouse' + e.button); now(); } }, true);
  // Обычные события мыши браузер копит до следующего кадра (до 10 мс), сырые приходят сразу.
  // Обычными только сверяемся: если сырые чего-то не досчитали, добавляем разницу
  let rx = 0; let ry = 0;
  window.addEventListener('pointerrawupdate', (e) => { if (active) { rx += e.movementX; ry += e.movementY; kbm.move(e.movementX, e.movementY); } }, true);
  window.addEventListener('mousemove', (e) => {
    if (!active) { rx = 0; ry = 0; return; }
    e.stopImmediatePropagation();
    const x = e.movementX - rx; const y = e.movementY - ry;
    rx = 0; ry = 0;
    if (x || y) kbm.move(x, y);
  }, true);
  window.addEventListener('wheel', (e) => { if (listening) { stop(e); bind(e.deltaY < 0 ? 'WheelUp' : 'WheelDown'); } else if (active) { stop(e); kbm.wheel(e.deltaY, performance.now()); } }, { capture: true, passive: false });
  let justBound = false;
  for (const t of ['click', 'dblclick', 'contextmenu', 'auxclick']) window.addEventListener(t, (e) => { if (active || justBound) { stop(e); justBound = false; } }, true);

  /* ---------- Раскладка ---------- */
  let tab = 'foot';
  function drawKeys() {
    const box = $('#kbmKeys');
    box.textContent = '';
    for (const b of document.querySelectorAll('#segKbm button')) b.classList.toggle('on', b.dataset.l === tab);
    for (const [a, label] of LAYERS[tab]) {
      const row = document.createElement('div');
      const b = document.createElement('button');
      b.className = 'btn small';
      b.textContent = listening === a ? 'Нажми…' : keyName(kbm.o.bind[tab][a]);
      b.addEventListener('click', () => { listening = a; drawKeys(); });
      const s = document.createElement('span');
      s.textContent = label;
      row.append(b, s);
      box.append(row);
    }
  }
  function bind(code) {
    const a = listening; const m = kbm.o.bind[tab];
    listening = null;
    if (code) {
      // Одна клавиша — одно действие: у прежнего владельца забираем
      for (const k of Object.keys(m)) if (m[k] === code) m[k] = '';
      m[a] = code;
      justBound = code.startsWith('Mouse');
      setTimeout(() => { justBound = false; }, 300);
      save();
    }
    drawKeys();
  }
  for (const b of document.querySelectorAll('#segKbm button')) b.addEventListener('click', () => { tab = b.dataset.l; listening = null; drawKeys(); });

  for (const b of document.querySelectorAll('#segTips button')) b.addEventListener('click', () => { tips.mode = b.dataset.t; save(); show(); });

  const show = () => {
    for (const b of document.querySelectorAll('#segTips button')) b.classList.toggle('on', b.dataset.t === tips.mode);
    $('#kbmSens').value = kbm.o.sens; $('#kbmSensVal').textContent = kbm.o.sens.toFixed(2);
    $('#kbmAim').value = kbm.o.aim; $('#kbmAimVal').textContent = kbm.o.aim.toFixed(2);
    $('#kbmDead').value = kbm.o.dead; $('#kbmDeadVal').textContent = Math.round(kbm.o.dead * 100) + '%';
    for (const r of [$('#kbmSens'), $('#kbmAim'), $('#kbmDead')]) r.style.setProperty('--val', ((r.value - r.min) / (r.max - r.min)) * 100);
    show_feel();
    $('#chkKbmInv').checked = kbm.o.invertY; $('#kbmNick').value = cfg.nick || '';
  };
  $('#chkKbm').addEventListener('change', (e) => { cfg.enabled = e.target.checked; save(); apply(); });
  $('#kbmSens').addEventListener('input', (e) => { kbm.o.sens = Number(e.target.value); save(); show(); });
  $('#kbmAim').addEventListener('input', (e) => { kbm.o.aim = Number(e.target.value); save(); show(); });
  $('#chkScene').addEventListener('change', (e) => { cfg.scene = scene.on = e.target.checked; save(); show_scene(); });
  $('#btnSceneReset').addEventListener('click', () => scene.reset());
  $('#btnFeel').addEventListener('click', tune);
  $('#btnFeelOff').addEventListener('click', () => { kbm.o.feel = null; save(); show_feel(); });
  $('#kbmDead').addEventListener('input', (e) => { kbm.o.dead = Number(e.target.value); save(); show(); });
  $('#chkKbmInv').addEventListener('change', (e) => { kbm.o.invertY = e.target.checked; save(); });
  $('#btnKbmPair').addEventListener('click', pair);
  $('#btnKbmLogin').addEventListener('click', login);
  for (const q of ['#kbmNick', '#kbmCode']) $(q).addEventListener('keydown', (e) => { if (e.key === 'Enter') pair(); });
  $('#btnKbmPin').addEventListener('click', () => { link.pin($('#kbmPin').value); $('#kbmPin').value = ''; });
  $('#btnKbmForget').addEventListener('click', async () => { deactivate(); await link.forget(); paired = false; account = false; state = 'off'; show_state(); });
  $('#btnKbmReset').addEventListener('click', () => { kbm.o.bind[tab] = defaults(tab); save(); drawKeys(); });

  /* ---------- Питание PS5 ---------- */
  const power = window.api.link.power;
  const pw = { busy: false };
  async function show_power() { const p = await power.info(); if (!p) return; $('#chkPowOn').checked = !!p.on; $('#chkPowOff').checked = !!p.off; }
  async function do_power(on) {
    if (pw.busy) return;
    pw.busy = true; $('#btnWake').disabled = $('#btnPowOn').disabled = $('#btnPowOff').disabled = true;
    $('#powState').textContent = on ? 'Бужу PS5…' : 'Усыпляю PS5…';
    if (!on) deactivate();
    const r = await (on ? power.wake() : power.sleep());
    pw.busy = false; $('#btnWake').disabled = $('#btnPowOn').disabled = $('#btnPowOff').disabled = false;
    $('#powState').textContent = r && r.ok ? (on ? 'PS5 включена' : 'PS5 уходит в режим покоя') : (r && r.error) || 'Не получилось';
  }
  $('#btnPowOn').addEventListener('click', () => do_power(true));
  $('#btnWake').addEventListener('click', async () => { say('Бужу PS5…', 'info'); await do_power(true); say($('#powState').textContent, $('#powState').textContent === 'PS5 включена' ? 'ok' : 'warn'); });
  $('#btnPowOff').addEventListener('click', () => do_power(false));
  for (const q of ['#chkPowOn', '#chkPowOff']) $(q).addEventListener('change', () => power.set({ on: $('#chkPowOn').checked, off: $('#chkPowOff').checked }));
  power.onMsg((m) => { $('#powState').textContent = m.text; say(m.text, m.kind || 'info'); });
  show_power(); show_scene();
  show(); drawKeys(); apply();
  window.LumoKbm = kbm;
})();
