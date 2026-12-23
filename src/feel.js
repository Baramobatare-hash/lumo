/* Lumo — настройка мыши под игру.
   Игра видит мышь как правый стик, а у стика своя мёртвая зона, своя кривая и свой предел скорости.
   Наклоняем стик на известные значения, по картинке меряем, как быстро едет камера, — и дальше kbm.js
   точно знает, какой наклон даёт нужную скорость. */
(() => {
  'use strict';
  const W = 480; const H = 36; const MAX = 150;
  const LEVELS = [0.05, 0.08, 0.12, 0.16, 0.2, 0.25, 0.3, 0.4, 0.5, 0.65, 0.8, 0.92, 1];
  const SETTLE = 480; const MEASURE = 420;

  /* При повороте края картинки едут быстрее середины. Разворачиваем полосу в «цилиндр», чтобы она сдвигалась целиком.
     Точный угол обзора не нужен: хватает примерного */
  const unroll = (deg) => { const h = (deg * Math.PI) / 360; const f = W / 2 / Math.tan(h); return Int16Array.from({ length: W }, (_, x) => Math.max(1, Math.min(W - 2, Math.round(W / 2 + f * Math.tan(((x - W / 2) / (W / 2)) * h))))); };
  const MAPS = { look: unroll(62), aim: unroll(42) };
  /** Полоса кадра → перепады яркости по горизонтали. Середину (там сам герой) не берём */
  function edges(rgba, aim) {
    const map = aim ? MAPS.aim : MAPS.look; const o = new Int16Array(W * H);
    for (let y = 0; y < H; y++) for (let x = 1; x < W - 1; x++) {
      if (x > W * 0.33 && x < W * 0.64) continue;
      const i = (y * W + map[x]) * 4;
      o[y * W + x] = (rgba[i + 4] + 2 * rgba[i + 5] + rgba[i + 6] - rgba[i - 4] - 2 * rgba[i - 3] - rgba[i - 2]) >> 2;
    }
    return o;
  }
  /** Похожесть двух полос при сдвиге s: 1 — совпали, 0 — ничего общего */
  function match(a, b, s) {
    let ab = 0; let aa = 0; let bb = 0;
    const x0 = Math.max(1, -s); const x1 = Math.min(W - 1, W - s);
    for (let y = 0; y < H; y += 1) for (let x = x0, i = y * W + x0; x < x1; x++, i++) {
      if ((x > W * 0.33 && x < W * 0.64) || (x + s > W * 0.33 && x + s < W * 0.64)) continue;
      const p = a[i]; const q = b[i + s]; ab += p * q; aa += p * p; bb += q * q;
    }
    return aa && bb ? ab / Math.sqrt(aa * bb) : 0;
  }
  /** На сколько точек картинка b уехала относительно a. near — где искать в первую очередь */
  function shift(a, b, near) {
    let best = -1; let at = 0; const c = new Map();
    const m = (s) => { if (!c.has(s)) c.set(s, match(a, b, s)); return c.get(s); };
    const scan = (from, to, st) => { for (let s = from; s <= to; s += st) if (Math.abs(s) <= MAX && m(s) > best) { best = m(s); at = s; } };
    scan(near - 8, near + 8, 1);
    if (best < 0.75) { scan(-MAX, MAX, 2); scan(at - 2, at + 2, 1); }
    const l = m(at - 1); const r = m(at + 1); const d = l - 2 * best + r;
    return { s: at + (d < 0 ? Math.max(-0.5, Math.min(0.5, (0.5 * (l - r)) / d)) : 0), q: best };
  }
  /** Копит путь картинки. Опорный кадр меняем, только когда уехали заметно: так видны и очень медленные повороты */
  class Track {
    constructor() { this.ref = null; this.base = 0; this.near = 0; this.last = 0; this.segs = [[]]; this.bad = 0; this.n = 0; }
    add(e, t) {
      const seg = this.segs[this.segs.length - 1]; this.n++;
      if (!this.ref) { this.ref = e; seg.push([t, 0]); return; }
      const r = shift(this.ref, e, Math.round(this.near + this.last)); // ищем там, куда камера доедет с прежней скоростью
      // Кадр не узнали: сколько проехали за это время, неизвестно — начинаем новый отрезок
      if (r.q < 0.4 || Math.abs(r.s) > MAX - 4) { this.bad++; this.ref = e; this.base = 0; this.near = 0; this.last = 0; this.segs.push([[t, 0]]); return; }
      if (Math.abs(r.s - this.near) > 0.5) this.last = r.s - this.near;
      this.near = r.s; seg.push([t, this.base + r.s]);
      if (Math.abs(r.s) > 24) { this.ref = e; this.base += r.s; this.near = 0; }
    }
    /** Скорость (точек в мс) — общий наклон прямых по всем отрезкам. null — картинку не разобрать */
    speed() {
      if (this.n < 8 || this.bad > this.n * 0.35) return null;
      let u = 0; let v = 0;
      for (const s of this.segs) {
        if (s.length < 2) continue;
        let a = 0; let b = 0; for (const [t, p] of s) { a += t; b += p; } a /= s.length; b /= s.length;
        for (const [t, p] of s) { u += (t - a) * (p - b); v += (t - a) ** 2; }
      }
      return v ? u / v : null;
    }
  }
  /** Замеры [[наклон, скорость]] → кривая для kbm.js и предельная скорость. null — камера не поворачивалась */
  function fit(raw) {
    const p = raw.filter((x) => x[1] !== null).map(([d, v]) => [d, Math.abs(v)]);
    if (p.length < raw.length - 2 || p[p.length - 1][0] !== 1) return null;
    const max = Math.max(...p.slice(-2).map((x) => x[1]));
    if (max < 0.04) return null;
    // Сильнее наклон — быстрее поворот. Если замер идёт вразнобой, он испорчен (потеряли кадры, что-то мешало)
    let peak = 0; for (const [, v] of p) { if (v < peak - max * 0.08) return null; peak = Math.max(peak, v); }
    const floor = Math.max(0.0012, max * 0.004);
    const k = p.findIndex((x, i) => x[1] > floor && (i + 1 >= p.length || p[i + 1][1] > floor));
    if (k < 0 || k > p.length - 4) return null;
    const up = []; let top = 0;
    for (const [d, v] of p.slice(k)) { const r = Math.min(1, v / max); if (r > top + 0.002) { up.push([d, r]); top = r; } }
    if (up.length < 3) return null;
    // Край мёртвой зоны лежит между последним «стоит» и первым «едет»
    const lo = k ? p[k - 1][0] : 0; const [[d0, r0], [d1, r1]] = up;
    const edge = Math.min(d0 - 0.002, Math.max(lo, d0 - (r0 * (d1 - d0)) / (r1 - r0)));
    up[up.length - 1][1] = 1;
    return { curve: [[edge, 0], ...up].map(([d, r]) => [Math.round(d * 1000) / 1000, Math.round(r * 10000) / 10000]), max };
  }

  /** Весь замер. send(строка геймпада), grab(cb) — подписка на кадры, step(доля, прицел) — ход работы */
  async function run({ send, onFrame, wait, now, step, stopped }) {
    const pass = async (aim, from) => {
      const l2 = aim ? 255 : 0; const raw = []; let dir = 1;
      if (aim) { send(`0 0 0 0 ${l2} 0 0`); await wait(900); }
      for (let i = 0; i < LEVELS.length; i++) {
        if (stopped()) return null;
        step(from + (i / LEVELS.length) * 0.5, aim);
        const s = `0 0 ${Math.round(LEVELS[i] * 1000) * dir} 0 ${l2} 0 0`; dir = -dir;
        send(s);
        await wait(SETTLE);
        const t = new Track(); onFrame((e) => t.add(e, now()));
        await wait(MEASURE);
        onFrame(null);
        raw.push([LEVELS[i], t.speed()]);
      }
      send('0 0 0 0 0 0 0');
      return fit(raw);
    };
    const look = await pass(false, 0);
    if (!look || stopped()) return null;
    await wait(400);
    const aim = await pass(true, 0.5);
    if (stopped()) return null;
    const out = { curve: look.curve };
    // С прицелом камера медленнее: выравниваем, чтобы мышь двигала картинку одинаково
    if (aim) { out.aimCurve = aim.curve; out.aimK = Math.round(Math.max(0.4, Math.min(3, look.max / aim.max)) * 100) / 100; }
    return out;
  }

  window.LumoFeel = { W, H, edges, shift, Track, fit, run, LEVELS };
})();
