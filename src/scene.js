/* Lumo — сам понимает, когда ты за рулём.
   Мини-карта и приборы в углах экрана у игры разные пешком и за рулём, а сам мир под ними всё время движется.
   Поэтому запоминаем не картинку, а то, что в углах стоит на месте. Учимся на том, как человек сам переключает раскладку,
   и включаемся, только когда догадки сходятся с его выбором. */
(() => {
  'use strict';
  const RW = 96; const RH = 81; const LEN = RW * RH * 2 * 2; // два нижних угла, перепады яркости по X и Y
  const NEED = 40; const RIDES = 2; const KEY = 'lumo-scene-v1';

  class Learner {
    constructor() { this.reset(); }
    reset() { this.m = { foot: new Float32Array(LEN), drive: new Float32Array(LEN) }; this.n = { foot: 0, drive: 0 }; this.rides = { foot: 0, drive: 0 }; this.hits = { foot: [], drive: [] }; this.ready = false; this.w = null; this.wrong = 0; }
    /** Кадр с известным ответом. fresh — новая поездка или новая прогулка */
    learn(x, layer, fresh) {
      if (this.ready) { this.nudge(x, layer); return; }
      if (fresh) this.rides[layer]++;
      // Сначала угадываем, потом учимся: так точность честная
      const p = this.score(x);
      if (p !== null) { const h = this.hits[layer]; h.push(layer === 'drive' ? p > 0.6 : p < 0.4); if (h.length > 30) h.shift(); }
      const m = this.m[layer]; const n = ++this.n[layer]; const k = 1 / Math.min(n, 300);
      for (let i = 0; i < LEN; i++) m[i] += (x[i] / 127 - m[i]) * k;
      if (n % 4 === 0) this.w = null;
      const acc = (l) => (this.hits[l].length >= 20 ? this.hits[l].filter(Boolean).length / this.hits[l].length : 0);
      this.ready = ['foot', 'drive'].every((l) => this.n[l] >= NEED && this.rides[l] >= RIDES && acc(l) >= 0.93);
    }
    /** Уже умеем: человек поправил — мягко сдвигаемся к его ответу */
    nudge(x, layer) { const m = this.m[layer]; for (let i = 0; i < LEN; i++) m[i] += (x[i] / 127 - m[i]) * 0.01; this.w = null; }
    /** Подряд три спора без единой верной догадки — значит, экран игры изменился, учимся с начала */
    dispute() { if (++this.wrong >= 3) this.reset(); }
    /** 0 — точно пешком, 1 — точно за рулём, null — ещё не знаем */
    score(x) {
      if (this.n.foot < 10 || this.n.drive < 10) return null;
      if (!this.w) {
        const f = this.m.foot; const d = this.m.drive; const w = new Float32Array(LEN); let base = 0; let span = 0; let used = 0;
        for (let i = 0; i < LEN; i++) { const v = d[i] - f[i]; if (Math.abs(v) < 0.22) continue; w[i] = v; base += f[i] * v; span += v * v; used++; }
        this.w = { w, base, span, used };
      }
      const { w, base, span, used } = this.w;
      if (used < 40) return null; // углы одинаковые — различать не по чему
      let s = 0; for (let i = 0; i < LEN; i++) if (w[i]) s += (x[i] / 127) * w[i];
      return (s - base) / span;
    }
    /** Готовность 0…1 */
    progress() { if (this.ready) return 1; const p = (l) => (Math.min(1, this.n[l] / NEED) + Math.min(1, this.rides[l] / RIDES)) / 2; return Math.min(0.99, (p('foot') + p('drive')) / 2); }
    dump() {
      const pack = (m) => { const b = new Uint8Array(LEN); for (let i = 0; i < LEN; i++) b[i] = Math.round(m[i] * 127) + 128; let s = ''; for (let i = 0; i < LEN; i += 4096) s += String.fromCharCode(...b.subarray(i, i + 4096)); return btoa(s); };
      return { v: 1, n: this.n, rides: this.rides, hits: { foot: this.hits.foot.map(Number), drive: this.hits.drive.map(Number) }, ready: this.ready, foot: pack(this.m.foot), drive: pack(this.m.drive) };
    }
    restore(j) {
      if (!j || j.v !== 1) return;
      try {
        for (const l of ['foot', 'drive']) { const s = atob(j[l]); if (s.length !== LEN) throw new Error('размер'); for (let i = 0; i < LEN; i++) this.m[l][i] = (s.charCodeAt(i) - 128) / 127; this.n[l] = Number(j.n[l]) || 0; this.rides[l] = Number(j.rides[l]) || 0; this.hits[l] = (j.hits[l] || []).map(Boolean); }
        this.ready = !!j.ready; this.w = null;
      } catch { this.reset(); }
    }
  }

  /** Решает, когда переключать: садимся быстро, а выходим осторожно — в меню и роликах приборы тоже пропадают */
  class Judge {
    constructor() { this.clear('foot', 0); }
    clear(layer, now) { this.layer = layer; this.since = now; this.for = 0; this.held = false; this.left = -1e9; }
    /** Раскладку сменили не мы. exit — клавишей выхода из машины */
    manual(layer, now, exit) { this.layer = layer; this.since = now; this.for = 0; if (exit) this.left = now; else this.held = true; }
    /** Возвращает раскладку, на которую пора перейти, или null */
    step(p, now) {
      const want = p > 0.62 ? 'drive' : p < 0.3 ? 'foot' : null;
      if (want === null) { this.for = 0; return null; }
      if (want === this.layer) { this.for = 0; this.held = false; this.fine = true; return null; }
      if (this.held) return null; // человек переключил сам — не спорим, пока картинка с ним не согласится
      if (want === 'drive' && now - this.left < 3500) return null; // ещё выходим из машины
      if (!this.for) this.for = now;
      if (now - this.for < (want === 'drive' ? 550 : 2500)) return null;
      this.layer = want; this.for = 0; this.since = now;
      return want;
    }
  }

  /* Разбор кадра — в отдельном потоке, чтобы не задерживать картинку. Функция уезжает туда текстом */
  function worker(RW, RH) {
    const c = new OffscreenCanvas(RW * 2, RH); const g = c.getContext('2d', { willReadFrequently: true });
    const s = new OffscreenCanvas(32, 18); const q = s.getContext('2d', { willReadFrequently: true });
    let old = null;
    onmessage = (e) => {
      const f = e.data; const w = f.displayWidth; const h = f.displayHeight;
      g.drawImage(f, 0, h * 0.55, w * 0.3, h * 0.45, 0, 0, RW, RH);
      g.drawImage(f, w * 0.7, h * 0.55, w * 0.3, h * 0.45, RW, 0, RW, RH);
      q.drawImage(f, 0, 0, 32, 18);
      f.close();
      const small = q.getImageData(0, 0, 32, 18).data; let diff = 0; let lum = 0;
      for (let i = 1; i < small.length; i += 4) { if (old) diff += Math.abs(small[i] - old[i]); lum += small[i]; }
      const moved = !!old && diff / 576 > 2.5 && lum / 576 > 6; old = small;
      const d = g.getImageData(0, 0, RW * 2, RH).data; const W = RW * 2;
      const y8 = new Int16Array(W * RH); for (let i = 0; i < y8.length; i++) y8[i] = (d[i * 4] + 2 * d[i * 4 + 1] + d[i * 4 + 2]) >> 2;
      const x = new Int8Array(W * RH * 2);
      for (let y = 1; y < RH - 1; y++) for (let a = 1; a < W - 1; a++) {
        if (a % RW === 0 || a % RW === RW - 1) continue;
        const i = y * W + a; const gx = y8[i + 1] - y8[i - 1]; const gy = y8[i + W] - y8[i - W]; const k = 127 / (Math.hypot(gx, gy) + 24);
        x[i * 2] = gx * k; x[i * 2 + 1] = gy * k;
      }
      postMessage({ x, moved }, [x.buffer]);
    };
  }

  /** Живая часть: кадры → учёба или решение. kbm сообщает о смене раскладки через note() */
  class Scene {
    constructor({ video, change, progress }) {
      this.video = video; this.change = change; this.progress = progress;
      this.L = new Learner(); this.J = new Judge(); this.timer = 0; this.wk = null; this.busy = 0; this.on = true; this.layer = 'foot'; this.at = 0; this.fresh = true; this.teach = false; this.dirty = 0;
      try { this.L.restore(JSON.parse(localStorage.getItem(KEY) || 'null')); } catch { /* начнём заново */ }
    }
    start(layer) {
      this.stop();
      if (!this.on || typeof VideoFrame === 'undefined') return;
      const now = performance.now();
      this.layer = layer; this.at = now; this.fresh = true; this.teach = false; this.J.clear(layer, now);
      if (!this.wk) {
        try {
          const url = URL.createObjectURL(new Blob([`(${worker})(${RW},${RH})`], { type: 'text/javascript' }));
          this.wk = new Worker(url); URL.revokeObjectURL(url);
          this.wk.onmessage = (e) => { this.busy = 0; if (this.timer) this.frame(e.data.x, e.data.moved, performance.now()); };
          this.wk.onerror = () => { this.stop(); this.wk = null; this.on = false; };
        } catch { this.wk = null; return; }
      }
      this.timer = setInterval(() => {
        const t = performance.now(); if (this.busy && t - this.busy < 2000) return;
        if (!this.video.videoWidth || this.video.readyState < 2) return;
        try { const f = new VideoFrame(this.video, { timestamp: 0 }); this.busy = t; this.wk.postMessage(f, [f]); } catch { /* кадра ещё нет */ }
      }, 180);
    }
    stop() { clearInterval(this.timer); this.timer = 0; this.busy = 0; this.save(); }
    save() { if (!this.dirty) return; this.dirty = 0; try { localStorage.setItem(KEY, JSON.stringify(this.L.dump())); } catch { /* место кончилось */ } }
    reset() { this.L.reset(); this.dirty = 0; try { localStorage.removeItem(KEY); } catch { /* ignore */ } this.progress(); }
    /** Раскладка сменилась. by: hand — клавишей T, exit — выходом из машины, auto — нами */
    note(layer, by) {
      const now = performance.now(); this.layer = layer; this.at = now; this.fresh = true;
      if (by === 'auto') { this.teach = false; return; }
      this.teach = by === 'hand'; this.J.manual(layer, now, by === 'exit');
    }
    frame(x, moved, now) {
      const L = this.L;
      // Пока учимся — верим человеку. Когда научились — учимся только на его поправках
      if (moved && now - this.at > 2500 && (!L.ready || (this.teach && this.J.held && now - this.at < 9000))) {
        const was = L.ready; L.learn(x, this.layer, this.fresh); if (was && this.fresh) { L.dispute(); this.progress(); }
        this.fresh = false; this.dirty++;
        if (this.dirty > 60) this.save();
        if (was !== L.ready || this.dirty % 10 === 1) this.progress(L.ready && !was);
      }
      if (!L.ready) return;
      const p = L.score(x); if (p === null) return;
      const to = this.J.step(p, now);
      if (this.J.fine) { this.J.fine = false; if (!this.teach) L.wrong = 0; }
      if (to) this.change(to);
    }
  }
  window.LumoScene = { Learner, Judge, Scene, worker, RW, RH, LEN };
})();
