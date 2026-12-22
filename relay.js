'use strict';
/* Посредник для игры с другом (Cloudflare TURN). Нужен, когда провайдеры не дают соединиться напрямую.
   Ключ хозяин создаёт сам; он лежит только на этом компьютере в зашифрованном виде.
   Другу в ссылке уходит временный пропуск на несколько часов, а не сам ключ. */
const { app, ipcMain, safeStorage } = require('electron');
const fs = require('fs');
const path = require('path');

const file = () => path.join(app.getPath('userData'), 'relay.json');
const TTL = 6 * 3600;

function load() {
  try {
    const j = JSON.parse(fs.readFileSync(file(), 'utf8'));
    const token = safeStorage.decryptString(Buffer.from(j.token, 'base64'));
    return /^[A-Za-z0-9]{16,64}$/.test(j.id) && token ? { id: j.id, token } : null;
  } catch { return null; }
}
/** Временный пропуск: { ok, user, pass } или { ok: false, error } */
async function pass(c) {
  let r;
  try {
    r = await fetch(`https://rtc.live.cloudflare.com/v1/turn/keys/${c.id}/credentials/generate-ice-servers`, {
      method: 'POST', headers: { Authorization: `Bearer ${c.token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ ttl: TTL }), signal: AbortSignal.timeout(12000),
    });
  } catch { return { ok: false, error: 'Cloudflare не отвечает. Проверь интернет и выключи VPN' }; }
  if (r.status === 401 || r.status === 403 || r.status === 404) return { ok: false, bad: true, error: 'Cloudflare не принял ключ. Проверь, что ID и токен скопированы целиком и не перепутаны' };
  if (!r.ok) return { ok: false, error: `Cloudflare ответил ошибкой ${r.status}` };
  const j = await r.json().catch(() => null);
  const list = j && (Array.isArray(j.iceServers) ? j.iceServers : [j.iceServers]);
  const s = list && list.find((x) => x && typeof x.username === 'string' && typeof x.credential === 'string');
  return s ? { ok: true, user: s.username, pass: s.credential } : { ok: false, error: 'Cloudflare прислал непонятный ответ' };
}

function setup() {
  ipcMain.handle('relay:info', () => ({ on: !!load() }));
  ipcMain.handle('relay:save', async (_e, o) => {
    const c = { id: String((o && o.id) || '').trim(), token: String((o && o.token) || '').trim() };
    if (!/^[A-Za-z0-9]{16,64}$/.test(c.id)) return { ok: false, error: 'TURN Token ID — это строка из букв и цифр, без пробелов' };
    if (!/^[A-Za-z0-9_.-]{20,200}$/.test(c.token)) return { ok: false, error: 'API Token не похож на настоящий: скопируй его целиком' };
    if (!safeStorage.isEncryptionAvailable()) return { ok: false, error: 'Windows не даёт зашифровать ключ, поэтому Lumo его не сохранит' };
    const r = await pass(c);
    if (!r.ok) return { ok: false, error: r.error };
    fs.writeFileSync(file(), JSON.stringify({ id: c.id, token: safeStorage.encryptString(c.token).toString('base64') }));
    return { ok: true };
  });
  ipcMain.handle('relay:clear', () => { try { fs.unlinkSync(file()); } catch { /* нет файла */ } });
  ipcMain.handle('relay:pass', async () => { const c = load(); return c ? pass(c) : { ok: false, none: true }; });
}
module.exports = { setup };
