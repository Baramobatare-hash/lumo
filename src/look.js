/* Lumo — улучшение картинки: чёткость, тёмные места, контраст, цвет.
   Работает фильтром видеокарты прямо на экране, поэтому эфир, запись и друг видят исходную картинку. */
(() => {
  'use strict';
  const KEY = 'lumo-look-v1'; const $ = (q) => document.querySelector(q); const app = $('#app');
  const PRE = { off: [0, 0, 0, 0], crisp: [45, 0, 5, 5], dark: [25, 45, 0, 10], vivid: [30, 0, 15, 30] };
  const IDS = ['lookSharp', 'lookDark', 'lookContrast', 'lookColor'];
  let v = PRE.off.slice();
  try { const s = JSON.parse(localStorage.getItem(KEY)); if (Array.isArray(s) && s.length === 4 && s.every((x) => x >= 0 && x <= 100)) v = s; } catch { /* первый запуск */ }

  /** Ядро чёткости: сумма ровно 1, чтобы яркость не менялась */
  const kernel = (p) => { const a = (p / 100) * 0.32; const b = a * 0.35; const n = (x) => x.toFixed(4); return [-b, -a, -b, -a, 1 + 4 * a + 4 * b, -a, -b, -a, -b].map(n).join(' '); };
  /** Тёмное светлее, а чёрное и белое на месте */
  const table = (p) => Array.from({ length: 17 }, (_, i) => { const x = i / 16; return (x + (p / 100) * 0.9 * x * (1 - x) ** 3).toFixed(4); }).join(' ');

  function apply() {
    $('#lookKernel').setAttribute('kernelMatrix', kernel(v[0]));
    for (const f of document.querySelectorAll('#lumoLook feFuncR, #lumoLook feFuncG, #lumoLook feFuncB')) f.setAttribute('tableValues', table(v[1]));
    const parts = [];
    if (v[0] || v[1]) parts.push('url(#lumoLook)');
    if (v[2]) parts.push(`contrast(${1 + v[2] / 250})`);
    if (v[3]) parts.push(`saturate(${1 + v[3] / 100})`);
    // Пусто — фильтра нет совсем: картинка идёт самым коротким путём
    document.documentElement.style.setProperty('--look', parts.join(' ') || 'none');
    IDS.forEach((id, i) => { const r = $('#' + id); r.value = v[i]; r.style.setProperty('--val', v[i]); $(`#${id}Val`).textContent = v[i]; });
    for (const b of document.querySelectorAll('#segLook button')) b.classList.toggle('on', PRE[b.dataset.k].every((x, i) => x === v[i]));
  }
  const save = () => { try { localStorage.setItem(KEY, JSON.stringify(v)); } catch { /* ignore */ } };
  for (const b of document.querySelectorAll('#segLook button')) b.addEventListener('click', () => { v = PRE[b.dataset.k].slice(); save(); apply(); });
  // Пока тянешь ползунок, окно настроек прозрачное: видно, что меняется
  const peek = (on) => app.classList.toggle('peek', on);
  IDS.forEach((id, i) => {
    const r = $('#' + id);
    r.addEventListener('input', () => { v[i] = Number(r.value); save(); apply(); });
    r.addEventListener('pointerdown', () => peek(true));
  });
  for (const e of ['pointerup', 'pointercancel', 'blur']) window.addEventListener(e, () => peek(false));
  apply();
  window.LumoLook = { kernel, table, get v() { return v.slice(); } };
})();
