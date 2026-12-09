'use strict';
// Обновления Lumo через GitHub Releases — как в ROSHIQ:
// программа смотрит последний релиз, по кнопке «Обновить» скачивает Lumo-Setup-<версия>.exe,
// сверяет его с SHA256SUMS.txt из того же релиза, тихо ставит поверх и запускается новой версией.
// Переносная версия (zip) обновиться сама не может — для неё открываем страницу релиза.
const { app, net } = require('electron');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { spawn } = require('child_process');

const REPO = 'Baramobatare-hash/lumo';
const API_LATEST = `https://api.github.com/repos/${REPO}/releases/latest`;
const RELEASES_PAGE = `https://github.com/${REPO}/releases/latest`;
const SETUP_RE = /^Lumo-Setup-.+\.exe$/i;

function parseVer(v) {
  const m = String(v || '').trim().replace(/^v/i, '').match(/^(\d+)(?:\.(\d+))?(?:\.(\d+))?/);
  return m ? [Number(m[1]), Number(m[2] || 0), Number(m[3] || 0)] : null;
}

/** > 0, если a новее b */
function compareVersions(a, b) {
  const x = parseVer(a); const y = parseVer(b);
  if (!x || !y) return 0;
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i];
  return 0;
}

/** Строка из SHA256SUMS.txt для файла (формат «хэш  имя» или «хэш *имя») */
function findSha(sumsText, fileName) {
  for (const line of String(sumsText).split(/\r?\n/)) {
    const m = line.trim().match(/^([0-9a-fA-F]{64})\s+\*?(.+)$/);
    if (m && m[2].trim().toLowerCase() === fileName.toLowerCase()) return m[1].toLowerCase();
  }
  return null;
}

/** Установлена ли программа установщиком (рядом лежит деинсталлятор Inno Setup) */
function isInstalled() {
  return app.isPackaged && process.platform === 'win32'
    && fs.existsSync(path.join(path.dirname(process.execPath), 'unins000.exe'));
}

const HEADERS = { 'User-Agent': `Lumo/${app.getVersion()}`, Accept: 'application/vnd.github+json' };

async function getJson(url) {
  const r = await net.fetch(url, { headers: HEADERS });
  if (r.status === 404) throw new Error('на GitHub ещё нет ни одного релиза');
  if (r.status === 403 || r.status === 429) throw new Error('GitHub временно ограничил проверки — попробуй через час');
  if (!r.ok) throw new Error(`GitHub ответил ${r.status}`);
  return r.json();
}

async function getText(url) {
  const r = await net.fetch(url, { headers: { 'User-Agent': HEADERS['User-Agent'] } });
  if (!r.ok) throw new Error(`не удалось скачать ${path.basename(url)} (${r.status})`);
  return r.text();
}

let lastInfo = null;

/**
 * Последняя версия без API GitHub: ссылка /releases/latest перенаправляет на /releases/tag/vX.Y.Z.
 * У API лимит 60 запросов в час на IP (а через VPN IP общий, лимит кончается быстро),
 * у обычных страниц и файлов релиза такого лимита нет.
 */
async function checkViaRedirect() {
  let r; let m;
  for (const method of ['HEAD', 'GET']) {
    r = await net.fetch(RELEASES_PAGE, { method, headers: { 'User-Agent': HEADERS['User-Agent'] } });
    m = String(r.url || '').match(/\/releases\/tag\/v?([^/?#]+)/i);
    if (m) break;
  }
  if (!m) throw new Error(r.ok ? 'на GitHub ещё нет ни одного релиза' : `GitHub ответил ${r.status}`);
  const latest = decodeURIComponent(m[1]);
  const base = `https://github.com/${REPO}/releases/download/v${latest}`;
  const name = `Lumo-Setup-${latest}.exe`;
  return {
    latest,
    notes: '',
    page: `https://github.com/${REPO}/releases/tag/v${latest}`,
    setup: { name, url: `${base}/${name}`, size: 0 },
    sumsUrl: `${base}/SHA256SUMS.txt`,
  };
}

async function checkViaApi() {
  const rel = await getJson(API_LATEST);
  const latest = String(rel.tag_name || '').replace(/^v/i, '');
  const assets = Array.isArray(rel.assets) ? rel.assets : [];
  const setup = assets.find((a) => SETUP_RE.test(a.name));
  const sums = assets.find((a) => a.name === 'SHA256SUMS.txt');
  return {
    latest,
    notes: String(rel.body || '').slice(0, 4000),
    page: rel.html_url || RELEASES_PAGE,
    setup: setup ? { name: setup.name, url: setup.browser_download_url, size: setup.size } : null,
    sumsUrl: sums ? sums.browser_download_url : null,
  };
}

async function check() {
  let rel;
  try {
    rel = await checkViaRedirect();
  } catch (e) {
    // Запасной путь — API (если GitHub поменяет переадресацию)
    try { rel = await checkViaApi(); } catch (e2) { throw new Error(`${e.message}; ${e2.message}`); }
  }
  const current = app.getVersion();
  lastInfo = {
    current,
    ...rel,
    available: compareVersions(rel.latest, current) > 0,
    installed: isInstalled(),
  };
  lastInfo.canInstall = lastInfo.available && lastInfo.installed && !!lastInfo.setup && !!lastInfo.sumsUrl;
  return lastInfo;
}

async function download(info, onProgress) {
  const expected = findSha(await getText(info.sumsUrl), info.setup.name);
  if (!expected) throw new Error('в SHA256SUMS.txt нет контрольной суммы установщика');

  const dir = path.join(app.getPath('temp'), 'Lumo-update');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, info.setup.name);
  const part = `${file}.part`;

  const r = await net.fetch(info.setup.url, { headers: { 'User-Agent': HEADERS['User-Agent'] } });
  if (!r.ok || !r.body) throw new Error(`не удалось скачать установщик (${r.status})`);
  const total = Number(r.headers.get('content-length')) || info.setup.size || 0;

  const hash = crypto.createHash('sha256');
  const out = fs.createWriteStream(part);
  const reader = r.body.getReader();
  let done = 0; let lastSent = 0;
  try {
    for (;;) {
      const { value, done: end } = await reader.read();
      if (end) break;
      const buf = Buffer.from(value);
      hash.update(buf);
      if (!out.write(buf)) await new Promise((res) => out.once('drain', res));
      done += buf.length;
      const now = Date.now();
      if (onProgress && now - lastSent > 150) { lastSent = now; onProgress(done, total); }
    }
  } finally {
    await new Promise((res) => out.end(res));
  }
  if (onProgress) onProgress(done, total);

  const got = hash.digest('hex');
  if (got !== expected) {
    fs.rmSync(part, { force: true });
    throw new Error('установщик скачался повреждённым (не совпала контрольная сумма) — попробуй ещё раз');
  }
  fs.rmSync(file, { force: true });
  fs.renameSync(part, file);
  return file;
}

/** Запускает установщик тихо и закрывает Lumo. Установщик сам запустит новую версию (см. Lumo.iss, [Run]). */
function runInstaller(file) {
  const p = spawn(file, ['/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART', '/CLOSEAPPLICATIONS'], {
    detached: true, stdio: 'ignore', windowsHide: false,
  });
  p.unref();
  setTimeout(() => app.quit(), 300);
}

async function install(onProgress) {
  const info = lastInfo && lastInfo.canInstall ? lastInfo : await check();
  if (!info.available) throw new Error('у тебя уже последняя версия');
  if (!info.installed) throw new Error('переносная версия не обновляется сама — скачай новую со страницы релиза');
  if (!info.setup || !info.sumsUrl) throw new Error('в релизе нет установщика или SHA256SUMS.txt');
  const file = await download(info, onProgress);
  runInstaller(file);
  return { file, version: info.latest };
}

module.exports = { check, install, download, compareVersions, findSha, isInstalled, RELEASES_PAGE };
