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
      this.o = { sens: 1, dead: 0.18, invertY: false, bind: { foot: defaults('foot'), drive: defaults('drive') } };
      this.layer = 'foot'; this.leaving = false; this.onLayer = () => {};
      this.clear();
    }
    clear() { this.keys = new Set(); this.hit = new Map(); this.pulse = new Map(); this.dx = 0; this.dy = 0; this.vx = 0; this.vy = 0; this.moved = false; this.movedAt = 0; this.t = 0; this.last = ''; this.sentAt = 0; }
    setLayer(l) { this.leaving = false; if (l !== this.layer) { this.layer = l; this.onLayer(l); } }
    down(c) {
      const b = this.o.bind[this.layer];
      if (c === b.mode) { this.setLayer(this.layer === 'foot' ? 'drive' : 'foot'); return; }
      this.keys.add(c); this.hit.set(c, 0);
      if (this.layer === 'drive' && c === b.exit) this.leaving = true;
    }
    up(c) {
      // Очень короткое нажатие всё равно должно дойти до консоли
      if (this.hit.get(c) === 0) this.pulse.set(c, this.t + 40);
      this.hit.delete(c); this.keys.delete(c);
      if (this.leaving && c === this.o.bind.drive.exit) this.setLayer('foot'); // вышел из машины — дальше пешком
    }
    move(x, y) { this.dx += x; this.dy += y; this.moved = true; }
    wheel(d, now) { this.pulse.set(d < 0 ? 'WheelUp' : 'WheelDown', now + 90); }
    held(c, now) { return !!c && (this.keys.has(c) || (this.pulse.get(c) || 0) > now); }

    /** Один шаг: собираем состояние геймпада и отправляем, если изменилось (или раз в 100 мс — «я жив») */
    step(now) {
      const dt = this.t ? Math.min(50, Math.max(1, now - this.t)) : 4;
      this.t = now;
      // Скорость мыши сглаживаем совсем чуть-чуть (~6 мс), полный останов — без хвоста
      const k = 1 - Math.exp(-dt / 6);
      this.vx += (this.dx / dt - this.vx) * k; this.vy += (this.dy / dt - this.vy) * k;
      this.dx = 0; this.dy = 0;
      if (this.moved) { this.movedAt = now; this.moved = false; } else if (now - this.movedAt > 40) { this.vx = 0; this.vy = 0; }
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
      const [rx, ry] = stick(this.vx, this.vy * (this.o.invertY ? 1 : -1), this.o);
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

  if (typeof document === 'undefined' || !window.api) { window.LumoKbmCore = { Kbm, stick, LAYERS, Tips, TIPS }; return; }

  /* ---------- Захват и настройки ---------- */
  const $ = (q) => document.querySelector(q);
  const app = $('#app'); const stage = $('#stage'); const link = window.api.link;
  const kbm = new Kbm((s) => { if (!(window.LumoGuest && window.LumoGuest.busy)) link.input(s); }); // пока играет друг, свои нажатия молчат
  const cfg = { enabled: false, nick: '', ...load() };
  Object.assign(kbm.o, { sens: cfg.sens || 1, dead: cfg.dead ?? 0.18, invertY: !!cfg.invertY });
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
    const { sens, dead, invertY, bind } = kbm.o;
    try { localStorage.setItem(KEY, JSON.stringify({ enabled: cfg.enabled, nick: cfg.nick, sens, dead, invertY, keys2: bind, tips: tips.mode })); } catch { /* ignore */ }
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

  async function activate() {
    if (active) return;
    if (window.LumoGuest && window.LumoGuest.busy) window.LumoGuest.take(true); // F8 — забрать управление у друга
    if (!cfg.enabled || !paired) {
      if (!cfg.enabled) { cfg.enabled = true; save(); await apply(); }
      if (!paired) { app.classList.add('drawer-open'); window.LumoTabs.reveal($('#kbmPair')); $(account ? '#kbmCode' : '#btnKbmLogin').focus(); say('Сначала привяжи PS5 — это один раз', 'info'); return; }
    }
    if (app.classList.contains('editing')) return;
    app.classList.remove('drawer-open', 'studio-open');
    if (document.activeElement) document.activeElement.blur();
    if (state !== 'on') link.connect();
    try { await stage.requestPointerLock({ unadjustedMovement: true }); }
    catch { try { await stage.requestPointerLock(); } catch { say('Не удалось захватить мышь, щёлкни по картинке и нажми F8 ещё раз', 'warn'); } }
  }

  kbm.onLayer = (l) => {
    app.classList.toggle('kbm-drive', l === 'drive');
    if (active) tips.layer();
    if (active) say(l === 'drive' ? `За рулём: ${keyName(kbm.o.bind.drive.fwd)} — газ, ${keyName(kbm.o.bind.drive.back)} — тормоз` : 'Пешком', 'info');
  };

  function deactivate() {
    if (document.pointerLockElement) document.exitPointerLock();
    if (!active) return;
    active = false;
    clearInterval(timer);
    kbm.release();
    tips.hide();
    app.classList.remove('kbm-on');
  }

  document.addEventListener('pointerlockchange', () => {
    if (document.pointerLockElement !== stage) { if (active) { deactivate(); say('Мышь и клавиатура свободны. F8 — вернуться в игру', 'info'); } return; }
    active = true;
    kbm.clear();
    kbm.setLayer('foot');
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
    if (e.code === 'F8') { stop(e); if (!e.repeat) { if (active) deactivate(); else activate(); } return; }
    if (!active) return;
    // F9 — клип, F11 — полный экран: работают и во время игры
    if (e.code === 'F9' || e.code === 'F11' || e.code === 'Escape') return;
    stop(e);
    if (e.code === 'F1') { if (!e.repeat) tips.toggle(); return; }
    if (!e.repeat) { kbm.down(e.code); now(); }
  }, true);
  window.addEventListener('keyup', (e) => { if (active) { kbm.up(e.code); now(); if (e.code !== 'F9' && e.code !== 'F11') stop(e); } }, true);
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
  $('#btnKbmReset').addEventListener('click', () => { kbm.o.bind[tab] = defaults(tab); save(); drawKeys(); });
  show(); drawKeys(); apply();
  window.LumoKbm = kbm;
})();
