'use strict';
// Связь с PS5 через LumoLink.exe (Remote Play в домашней сети): поиск, привязка, подключение, переподключение
const { app, ipcMain, safeStorage } = require('electron');
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');

const L = { proc: null, wait: [], hosts: [], want: false, state: 'off', timer: 0, tries: 0, send: () => {}, run: 0 };
const file = () => path.join(app.getPath('userData'), 'ps5.json');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ---------- Данные привязки: ключи шифруются средствами Windows ---------- */
function load() {
  try {
    const j = JSON.parse(fs.readFileSync(file(), 'utf8'));
    const keys = j.enc ? JSON.parse(safeStorage.decryptString(Buffer.from(j.enc, 'base64'))) : j.keys;
    return keys && keys.regist && keys.key ? { ip: j.ip, mac: j.mac, name: j.name, ...keys } : null;
  } catch { return null; }
}
function store(c) {
  const keys = { regist: c.regist, key: c.key };
  const j = { ip: c.ip, mac: c.mac, name: c.name };
  if (safeStorage.isEncryptionAvailable()) j.enc = safeStorage.encryptString(JSON.stringify(keys)).toString('base64');
  else j.keys = keys;
  fs.writeFileSync(file(), JSON.stringify(j));
}

/* ---------- Модуль ---------- */
function set(state, text = '') { L.state = state; L.send({ state, text }); }

function start() {
  if (L.proc) return true;
  const exe = app.isPackaged ? path.join(process.resourcesPath, 'LumoLink.exe') : path.join(__dirname, 'native', 'bin', 'LumoLink.exe');
  if (process.platform !== 'win32' || !fs.existsSync(exe)) return false;
  const p = spawn(exe, [], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  L.proc = p;
  let tail = '';
  p.stdout.setEncoding('utf8');
  p.stdout.on('data', (d) => {
    const lines = (tail + d).split(/\r?\n/);
    tail = lines.pop();
    for (const l of lines) if (l) onLine(l.split('\t'));
  });
  p.stderr.on('data', (d) => console.error('[LumoLink]', String(d)));
  const gone = () => {
    if (L.proc !== p) return;
    L.proc = null;
    L.wait.splice(0).forEach((w) => w.done(null));
    if (L.want) retry('модуль связи закрылся');
  };
  p.on('exit', gone);
  p.on('error', gone);
  p.stdin.on('error', () => {});
  return true;
}
const write = (s) => { if (L.proc) L.proc.stdin.write(s + '\n'); };

/** Команда и ожидание одного из ответов */
function ask(cmd, kinds, ms) {
  return new Promise((resolve) => {
    if (!start()) { resolve(null); return; }
    const w = { kinds, done: (v) => { clearTimeout(t); L.wait = L.wait.filter((x) => x !== w); resolve(v); } };
    const t = setTimeout(() => w.done(null), ms);
    L.wait.push(w);
    write(cmd);
  });
}

const QUIT = {
  3: 'PS5 не отвечает. Проверь, что она включена и «Дистанционная игра» разрешена', 4: 'к PS5 уже подключено другое устройство, например chiaki-ng. Закрой его',
  5: 'на PS5 сбился сервис дистанционной игры, перезагрузи консоль', 6: 'версия протокола PS5 не подошла', 8: 'связь с PS5 не установилась', 9: 'PS5 отказала в подключении',
  11: 'PS5 прервала связь', 12: 'PS5 завершила дистанционную игру',
};

function onLine(m) {
  const kind = m[0];
  if (kind === 'log') { if (m[1] === 'E' || m[1] === 'W') console.warn('[LumoLink]', m[2]); return; }
  if (kind === 'host') L.hosts.push({ ip: m[1], state: m[2], id: (m[3] || '').toLowerCase(), name: m[4] || 'PS5' });
  const w = L.wait.find((x) => x.kinds.includes(kind));
  if (w) { w.done(m); return; }
  if (kind === 'connected' && L.want) { L.tries = 0; set('on'); }
  else if (kind === 'pin') set('pin', m[1] === '1' ? 'Пароль не подошёл, попробуй ещё раз' : 'PS5 просит пароль пользователя');
  else if (kind === 'quit' && L.want) retry(QUIT[Number(m[1])] || m[2]);
}

async function find() {
  L.hosts = [];
  const r = await ask('find', ['found'], 6000);
  const seen = new Map(L.hosts.map((h) => [h.id || h.ip, h]));
  return r ? [...seen.values()] : [];
}

/* ---------- Подключение ---------- */
function retry(why) {
  clearTimeout(L.timer);
  L.tries++;
  if (L.tries > 6) { L.want = false; set('error', why); return; }
  set('retry', why);
  L.timer = setTimeout(connect, Math.min(10000, 1000 * L.tries));
}

async function connect() {
  const run = ++L.run;
  const stale = () => run !== L.run || !L.want;
  const c = load();
  if (!c) { L.want = false; set('unpaired'); return; }
  if (!start()) { L.want = false; set('error', 'модуль LumoLink.exe не найден'); return; }
  set('connecting');
  // Адрес консоли мог смениться, а сама она — спать
  let h = null;
  for (let i = 0; i < 12; i++) {
    const hosts = await find();
    if (stale()) return;
    h = hosts.find((x) => x.id === c.mac) || (hosts.length === 1 && !c.mac ? hosts[0] : null);
    if (!h && i >= 1) break; // поиск могла закрыть сеть — пробуем последний адрес напрямую
    if (h && h.state !== 'standby') break;
    if (h) { if (i === 0) set('wake'); write(`wake ${h.ip} ${c.regist}`); await sleep(2500); if (stale()) return; }
  }
  if (h && h.ip !== c.ip) { c.ip = h.ip; store(c); }
  write(`connect ${c.ip} ${c.regist} ${c.key}`);
}

function disconnect() {
  L.want = false; L.tries = 0; L.run++;
  clearTimeout(L.timer);
  write('stop');
  if (L.state !== 'off') set('off');
}

function shutdown() {
  L.want = false; L.run++;
  clearTimeout(L.timer);
  const p = L.proc;
  L.proc = null;
  // Закрытый stdin: модуль сам прощается с консолью и выходит
  if (p) { try { p.stdin.end(); } catch { /* ignore */ } }
}

/* ---------- Привязка ---------- */
async function accountId(nick) {
  const s = String(nick || '').trim();
  if (/^[A-Za-z0-9+/]{11}=$/.test(s)) return { id: s }; // уже готовый номер
  if (!/^[A-Za-z][A-Za-z0-9_-]{2,15}$/.test(s)) return { error: 'Проверь ник PSN: 3–16 латинских букв, цифр, «-» или «_»' };
  try {
    const r = await fetch(`https://psn.flipscreen.games/search.php?username=${encodeURIComponent(s)}`, { signal: AbortSignal.timeout(15000) });
    const j = await r.json();
    if (j && /^[A-Za-z0-9+/]{11}=$/.test(j.encoded_id || '')) return { id: j.encoded_id };
    return { error: 'Такой ник не найден. Проверь написание и что профиль PSN не скрыт' };
  } catch { return { error: 'Не удалось узнать номер аккаунта по нику. Проверь интернет или попробуй с VPN' }; }
}

async function pair({ nick, pin } = {}) {
  const code = String(pin || '').replace(/\D/g, '');
  if (code.length !== 8) return { ok: false, error: 'Код с экрана PS5 — 8 цифр' };
  if (!start()) return { ok: false, error: 'Модуль LumoLink.exe не найден' };
  disconnect();
  const acc = await accountId(nick);
  if (acc.error) return { ok: false, error: acc.error };
  const hosts = await find();
  if (!hosts.length) return { ok: false, error: 'PS5 не найдена. Она должна быть включена и в одной сети с компьютером. Если включён VPN, выключи его на время привязки' };
  const ready = hosts.filter((h) => h.state !== 'standby');
  let last = '';
  for (const h of ready.length ? ready : hosts) {
    const m = await ask(`regist ${h.ip} ${acc.id} ${code}`, ['registered', 'regist-failed'], 20000);
    if (m && m[0] === 'registered') {
      store({ ip: h.ip, mac: (m[3] || h.id).toLowerCase(), name: m[4] || h.name, regist: m[1], key: m[2] });
      return { ok: true, name: m[4] || h.name };
    }
    last = m ? 'PS5 не приняла код. Код живёт несколько минут: держи окно с ним открытым, а ник должен быть от аккаунта, под которым ты сейчас на консоли' : 'PS5 не ответила на привязку';
  }
  return { ok: false, error: last };
}

function setup(send) {
  L.send = send;
  ipcMain.handle('link:info', () => { const c = load(); return { paired: !!c, name: c ? c.name : '', state: L.state }; });
  ipcMain.handle('link:pair', (_e, o) => pair(o));
  ipcMain.handle('link:forget', () => { disconnect(); try { fs.unlinkSync(file()); } catch { /* нет файла */ } });
  ipcMain.handle('link:connect', () => { if (!L.want) { L.want = true; L.tries = 0; connect(); } });
  ipcMain.handle('link:disconnect', () => disconnect());
  ipcMain.handle('link:pin', (_e, s) => { if (/^\d{4,8}$/.test(s)) { write(`pin ${s}`); set('connecting'); } });
  ipcMain.on('link:input', (_e, s) => { if (L.state === 'on' && typeof s === 'string' && /^(-?\d{1,5} ){6}\d{1,5}$/.test(s)) write(`s ${s}`); });
}
module.exports = { setup, shutdown };
