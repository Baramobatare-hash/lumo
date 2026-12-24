'use strict';
// Связь с PS5 через LumoLink.exe (Remote Play в домашней сети): поиск, привязка, подключение, переподключение
const { app, ipcMain, safeStorage, BrowserWindow, session } = require('electron');
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');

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
/** Журнал связи с PS5 (link.log в папке настроек): только шаги и причины, без ключей и кодов */
function note(s) {
  try {
    const f = path.join(app.getPath('userData'), 'link.log');
    if (fs.existsSync(f) && fs.statSync(f).size > 200000) fs.renameSync(f, `${f}.old`);
    fs.appendFileSync(f, `${new Date().toLocaleString('ru-RU')}  ${s}\n`);
  } catch { /* журнал не важнее игры */ }
}
function set(state, text = '') { L.state = state; note(`${state}${text ? `: ${text}` : ''}`); L.send({ state, text }); }

function start() {
  if (L.proc) return true;
  const exe = app.isPackaged ? path.join(process.resourcesPath, 'LumoLink.exe') : path.join(__dirname, 'native', 'bin', 'LumoLink.exe');
  if (process.platform !== 'win32' || !fs.existsSync(exe)) return false;
  const p = spawn(exe, [], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  L.proc = p;
  // Нажатия не должны ждать, пока игра занимает процессор
  try { os.setPriority(p.pid, os.constants.priority.PRIORITY_HIGH); } catch { /* не критично */ }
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
  else if (kind === 'quit') note(`PS5 закрыла связь, код ${m[1]}${L.want ? '' : ' (мы сами отключились)'}`);
  if (kind === 'quit' && L.want) retry(QUIT[Number(m[1])] || m[2]);
}

let finding = null;
/** Поиск консолей в сети. Одновременные запросы ждут один и тот же ответ */
function find() { finding = finding || search().finally(() => { finding = null; }); return finding; }
async function search() {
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
  note(h ? `консоль найдена, состояние ${h.state}` : 'поиск не нашёл консоль, пробую прежний адрес');
  if (h && h.ip !== c.ip) { c.ip = h.ip; store(c); }
  write(`connect ${c.ip} ${c.regist} ${c.key}`);
}

function disconnect() {
  L.want = false; L.tries = 0; L.run++;
  clearTimeout(L.timer);
  write('stop');
  if (L.state !== 'off') set('off');
}

/* ---------- Питание: разбудить и усыпить ---------- */
const powFile = () => path.join(app.getPath('userData'), 'power.json');
function power() { try { const j = JSON.parse(fs.readFileSync(powFile(), 'utf8')); return { on: !!j.on, off: !!j.off }; } catch { return { on: false, off: false }; } }
/** Наша консоль и её состояние: standby — спит, ready — включена, null — не отвечает */
async function look(c) { const hosts = await find(); return hosts.find((x) => x.id === c.mac) || (hosts.length === 1 && !c.mac ? hosts[0] : null); }

async function wake() {
  const c = load();
  if (!c) return { ok: false, error: 'Сначала привяжи PS5' };
  if (!start()) return { ok: false, error: 'Модуль LumoLink.exe не найден' };
  for (let i = 0, seen = false; i < 14; i++) {
    const h = await look(c);
    if (h && h.state !== 'standby') return { ok: true, was: !i };
    if (!h && !seen && i >= 2) return { ok: false, error: 'PS5 не отвечает. Проверь, что на ней включено «Включение PS5 по сети», а VPN на компьютере выключен' };
    if (h) { seen = true; write(`wake ${h.ip} ${c.regist}`); }
    await sleep(2000);
  }
  return { ok: false, error: 'PS5 не проснулась' };
}

/** Усыпить можно только через открытую связь: если её нет, ненадолго подключаемся */
async function rest() {
  const c = load();
  if (!c) return { ok: false, error: 'Сначала привяжи PS5' };
  if (!start()) return { ok: false, error: 'Модуль LumoLink.exe не найден' };
  if (L.state !== 'on') {
    // connect() будит спящую консоль, поэтому сначала смотрим, не спит ли она уже
    const h = await look(c) || await look(c);
    if (!h) return { ok: false, error: 'PS5 не отвечает' };
    if (h.state === 'standby') return { ok: true, was: true };
    if (!L.want) { L.want = true; L.tries = 0; connect(); }
    for (let i = 0; i < 120 && L.state !== 'on'; i++) { if (L.state === 'error' || L.state === 'pin' || !L.want) break; await sleep(100); }
    if (L.state !== 'on') { disconnect(); return { ok: false, error: 'Не удалось подключиться к PS5, чтобы её усыпить' }; }
    await sleep(500);
  }
  // Дальше связь закроет сама консоль — это не обрыв
  L.want = false; L.tries = 0; L.run++; clearTimeout(L.timer);
  const r = await ask('bed', ['bed'], 3000);
  await sleep(1500);
  write('stop'); set('off');
  return r && r[1] === '1' ? { ok: true } : { ok: false, error: 'PS5 не приняла команду' };
}
let powering = null;
const once = (f) => { powering = powering || f().finally(() => { powering = null; }); return powering; };
/** При запуске Lumo */
async function onStart(say) {
  if (!power().on || !load()) return;
  const t = setTimeout(() => say({ text: 'Бужу PS5…' }), 2500);
  const r = await once(wake);
  clearTimeout(t);
  if (!r.ok) say({ text: r.error, kind: 'warn' }); else if (!r.was) say({ text: 'PS5 включена', kind: 'ok' });
}
/** При выходе из Lumo: true — нужно подождать */
const restOnExit = () => power().off && !!load();

function shutdown() {
  L.want = false; L.run++;
  clearTimeout(L.timer);
  const p = L.proc;
  L.proc = null;
  // Закрытый stdin: модуль сам прощается с консолью и выходит
  if (p) { try { p.stdin.end(); } catch { /* ignore */ } }
}

/* ---------- Вход в PSN: номер аккаунта приходит от самой Sony ---------- */
// Данные клиента Remote Play для Windows, ими же пользуется chiaki-ng
const PSN = {
  id: 'ba495a24-818c-472b-b12d-ff231c1b5745', secret: 'mvaiZkRsAsI1IBkY',
  auth: 'https://auth.api.sonyentertainmentnetwork.com/2.0/oauth/', back: 'https://remoteplay.dl.playstation.net/remoteplay/redirect',
};
const accFile = () => path.join(app.getPath('userData'), 'psn.json');
function savedAccount() {
  try { const id = JSON.parse(fs.readFileSync(accFile(), 'utf8')).id; return /^[A-Za-z0-9+/]{11}=$/.test(id) ? id : ''; } catch { return ''; }
}
/** Номер аккаунта для Remote Play: 8 байт, младшие вперёд, в base64 */
function encodeId(userId) {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(BigInt(userId));
  return b.toString('base64');
}

/** Окно входа Sony. Пароль видит только страница Sony, cookies живут в памяти и стираются вместе с окном */
function askCode(parent) {
  return new Promise((resolve) => {
    const ses = session.fromPartition(`psn-login-${Date.now()}`);
    ses.setUserAgent(ses.getUserAgent().replace(/ (?:Electron|Lumo|lumo)\/\S+/g, ''));
    const w = new BrowserWindow({ width: 520, height: 760, parent, modal: !!parent, autoHideMenuBar: true, title: 'Вход в PSN', backgroundColor: '#ffffff', webPreferences: { session: ses, sandbox: true, contextIsolation: true, nodeIntegration: false } });
    let out = { cancelled: true };
    const check = (e, url) => {
      if (!url.startsWith(PSN.back)) return;
      if (e && e.preventDefault) e.preventDefault();
      const code = new URL(url).searchParams.get('code');
      out = code ? { code } : { error: 'Sony не подтвердила вход. Попробуй ещё раз' };
      setImmediate(() => { if (!w.isDestroyed()) w.close(); });
    };
    w.webContents.on('will-redirect', check);
    w.webContents.on('will-navigate', check);
    w.webContents.on('did-fail-load', (_e, num, _text, url, main) => {
      if (!main || num === -3 || url.startsWith(PSN.back)) return; // -3: переход отменили мы сами
      out = { error: 'Страница входа Sony не открылась. Проверь интернет или включи VPN на время входа' };
      if (!w.isDestroyed()) w.close();
    });
    w.webContents.setWindowOpenHandler(() => ({ action: 'allow', overrideBrowserWindowOptions: { autoHideMenuBar: true, parent: w } }));
    w.on('closed', () => { ses.clearStorageData().catch(() => {}); resolve(out); });
    const q = new URLSearchParams({
      service_entity: 'urn:service-entity:psn', response_type: 'code', client_id: PSN.id, redirect_uri: PSN.back, scope: 'psn:clientapp',
      request_locale: 'ru_RU', ui: 'pr', service_logo: 'ps', layout_type: 'popup', smcid: 'remoteplay', prompt: 'always', PlatformPrivacyWs1: 'minimal',
    });
    w.loadURL(`${PSN.auth}authorize?${q}`).catch(() => {});
  });
}

async function login(parent) {
  const r = await askCode(parent);
  if (!r.code) return { ok: false, error: r.error || '' };
  try {
    const headers = { Authorization: `Basic ${Buffer.from(`${PSN.id}:${PSN.secret}`).toString('base64')}` };
    const t = await fetch(`${PSN.auth}token`, {
      method: 'POST', headers: { ...headers, 'Content-Type': 'application/x-www-form-urlencoded' }, signal: AbortSignal.timeout(20000),
      body: new URLSearchParams({ grant_type: 'authorization_code', code: r.code, redirect_uri: PSN.back }).toString(),
    }).then((x) => x.json());
    if (!t.access_token) return { ok: false, error: 'Sony не подтвердила вход. Попробуй ещё раз' };
    const u = await fetch(`${PSN.auth}token/${encodeURIComponent(t.access_token)}`, { headers, signal: AbortSignal.timeout(20000) }).then((x) => x.json());
    if (!/^\d{1,20}$/.test(String(u.user_id || ''))) return { ok: false, error: 'Sony не сообщила номер аккаунта' };
    // Сохраняем только номер: ключ доступа к аккаунту больше не нужен
    fs.writeFileSync(accFile(), JSON.stringify({ id: encodeId(u.user_id) }));
    return { ok: true };
  } catch { return { ok: false, error: 'Sony не ответила. Проверь интернет или включи VPN на время входа' }; }
}

/* ---------- Привязка ---------- */
async function accountId(nick) {
  const s = String(nick || '').trim();
  const saved = savedAccount();
  if (saved) return { id: saved };
  if (!s) return { error: 'Сначала войди в PSN — кнопка выше' };
  if (/^[A-Za-z0-9+/]{11}=$/.test(s)) return { id: s }; // уже готовый номер
  if (!/^[A-Za-z][A-Za-z0-9_-]{2,15}$/.test(s)) return { error: 'Проверь ник PSN: 3–16 латинских букв, цифр, «-» или «_»' };
  try {
    const r = await fetch(`https://psn.flipscreen.games/search.php?username=${encodeURIComponent(s)}`, { signal: AbortSignal.timeout(15000) });
    const j = await r.json();
    if (j && /^[A-Za-z0-9+/]{11}=$/.test(j.encoded_id || '')) return { id: j.encoded_id };
    return { error: 'Такой ник не найден. Проверь написание и что профиль PSN не скрыт' };
  } catch { return { error: 'Сайт, который ищет номер по нику, не работает. Нажми «Войти в PSN»' }; }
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
  ipcMain.handle('link:info', () => { const c = load(); return { paired: !!c, broken: !c && fs.existsSync(file()), name: c ? c.name : '', state: L.state, account: !!savedAccount() }; });
  ipcMain.handle('link:login', (e) => login(BrowserWindow.fromWebContents(e.sender)));
  ipcMain.handle('link:pair', (_e, o) => pair(o));
  ipcMain.handle('link:forget', () => { disconnect(); for (const f of [file(), accFile()]) try { fs.unlinkSync(f); } catch { /* нет файла */ } });
  ipcMain.handle('link:connect', () => { if (!L.want) { L.want = true; L.tries = 0; connect(); } });
  ipcMain.handle('link:disconnect', () => disconnect());
  ipcMain.handle('power:info', () => power());
  ipcMain.handle('power:set', (_e, o) => { try { fs.writeFileSync(powFile(), JSON.stringify({ on: !!(o && o.on), off: !!(o && o.off) })); } catch { /* ignore */ } });
  ipcMain.handle('power:wake', () => once(wake));
  ipcMain.handle('power:sleep', () => once(rest));
  ipcMain.handle('link:pin', (_e, s) => { if (/^\d{4,8}$/.test(s)) { write(`pin ${s}`); set('connecting'); } });
  ipcMain.on('link:input', (_e, s) => { if (L.state === 'on' && typeof s === 'string' && /^(-?\d{1,5} ){6}\d{1,5}$/.test(s)) write(`s ${s}`); });
}
module.exports = { setup, shutdown, encodeId, onStart, restOnExit, rest: () => once(rest) };
