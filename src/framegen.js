'use strict';

// Генерация кадров для превью (как Lossless Scaling, только внутри Lumo).
//
// PS5 в 30-кадровых играх всё равно выдаёт 60 Гц: каждый кадр повторяется дважды.
// Мы находим повторы, считаем оптический поток между двумя настоящими кадрами
// (WebGL2, пирамида из 5 уровней) и вместо повтора показываем промежуточный кадр.
// Цена — картинка отстаёт на один настоящий кадр игры (~33 мс при 30 fps).
// Если игра и так идёт с частотой захвата (60 fps), модуль ничего не генерирует
// и показывает кадр сразу, без задержки.
(() => {

const DUP_MIN = 0.6;       // порог «кадр повторился», в единицах яркости 0..255 (по 5% самых изменившихся участков 1/32)
const CUT_T = 28;          // выше — смена сцены, промежуточный кадр не строим
const MAX_GAP = 6;         // максимум повторов подряд, который считаем каденсом (30 fps при захвате 120 → 4)
const MODE_DEBOUNCE = 1500;
const HIST = 48;           // сколько последних разниц кадров храним для автопорога
const SLOW_CAPTURE_MS = 25;
const AUTO_T_MAX = 6;      // выше порог не поднимаем — иначе живые кадры начнут считаться повторами
const NOISE_MAX = 1.2;     // шум сжатия карты больше этого не бывает
const SLOW_GPU_MS = 22;    // столько мс на кадр видеокарта не должна тратить (при 60 fps бюджет ~16) // захват реже ~40 fps (карта сама отдаёт 30) — дорисовываем по частоте монитора

const VS = `#version 300 es
void main() {
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`;

const HEAD = `#version 300 es
precision highp float;
precision highp int;
out vec4 o;
`;

// Яркость (из RGB кадра) или уменьшение предыдущего уровня в 2 раза
const FS_LUMA = HEAD + `
uniform sampler2D uSrc;
uniform vec2 uDst;
uniform int uRGB;
void main() {
  vec4 c = texture(uSrc, gl_FragCoord.xy / uDst);
  float y = uRGB == 1 ? dot(c.rgb, vec3(0.299, 0.587, 0.114)) : c.r;
  o = vec4(y, 0.0, 0.0, 1.0);
}`;

// Разница двух кадров на самом мелком уровне: r — точная (для повторов), g — грубая (для смены сцены)
const FS_DIFF = HEAD + `
uniform sampler2D uA;
uniform sampler2D uB;
void main() {
  ivec2 q = ivec2(gl_FragCoord.xy);
  float d = abs(texelFetch(uA, q, 0).r - texelFetch(uB, q, 0).r);
  o = vec4(min(d * 16.0, 1.0), min(d * 2.0, 1.0), 0.0, 1.0);
}`;

// Поиск движения блоками 5×5 на одном уровне пирамиды.
// Вектор хранится в пикселях полного кадра: prev(p) ≈ cur(p + f).
const FS_SEARCH = HEAD + `
uniform sampler2D uPrev;
uniform sampler2D uCur;
uniform sampler2D uInit;
uniform int uHasInit;
uniform int uRadius;
uniform float uStep;
uniform float uLambda;
uniform vec2 uSize;
uniform vec2 uScale;

float cost(ivec2 q, vec2 d) {
  float s = 0.0;
  ivec2 hi = ivec2(uSize) - 1;
  for (int y = -2; y <= 2; y++) {
    for (int x = -2; x <= 2; x++) {
      ivec2 p = clamp(q + ivec2(x, y), ivec2(0), hi);
      float a = texelFetch(uPrev, p, 0).r;
      float b = texture(uCur, (vec2(p) + 0.5 + d) / uSize).r;
      s += abs(a - b);
    }
  }
  return s + uLambda * length(d);
}

void main() {
  ivec2 q = ivec2(gl_FragCoord.xy);
  vec2 uv = gl_FragCoord.xy / uSize;
  vec2 best = vec2(0.0);
  float bc = cost(q, best);
  if (uHasInit == 1) {
    vec2 px = 2.0 / uSize;
    vec2 c[5];
    c[0] = texture(uInit, uv).xy;
    c[1] = texture(uInit, uv + vec2(px.x, 0.0)).xy;
    c[2] = texture(uInit, uv - vec2(px.x, 0.0)).xy;
    c[3] = texture(uInit, uv + vec2(0.0, px.y)).xy;
    c[4] = texture(uInit, uv - vec2(0.0, px.y)).xy;
    for (int i = 0; i < 5; i++) {
      vec2 d = c[i] / uScale;
      float k = cost(q, d);
      if (k < bc) { bc = k; best = d; }
    }
  }
  vec2 c0 = best;
  for (int y = -uRadius; y <= uRadius; y++) {
    for (int x = -uRadius; x <= uRadius; x++) {
      if (x == 0 && y == 0) continue;
      vec2 d = c0 + vec2(float(x), float(y)) * uStep;
      float k = cost(q, d);
      if (k < bc) { bc = k; best = d; }
    }
  }
  o = vec4(best * uScale, bc, 1.0);
}`;

// Векторная медиана 3×3 — убирает одиночные «дикие» векторы
const FS_MEDIAN = HEAD + `
uniform sampler2D uFlow;
void main() {
  ivec2 q = ivec2(gl_FragCoord.xy);
  ivec2 hi = textureSize(uFlow, 0) - 1;
  vec2 v[9];
  int n = 0;
  for (int y = -1; y <= 1; y++)
    for (int x = -1; x <= 1; x++)
      v[n++] = texelFetch(uFlow, clamp(q + ivec2(x, y), ivec2(0), hi), 0).xy;
  int bi = 4;
  float bs = 1e9;
  for (int i = 0; i < 9; i++) {
    float s = 0.0;
    for (int j = 0; j < 9; j++) s += length(v[i] - v[j]);
    if (s < bs) { bs = s; bi = i; }
  }
  o = vec4(v[bi], 0.0, 1.0);
}`;

// Вывод на экран: промежуточный кадр (uMode 0) или просто кадр (uMode 1)
// Вывод на экран: промежуточный кадр (uMode 0) или просто кадр (uMode 1).
// Движение считается в обе стороны (uF: из прошлого кадра в следующий, uB: обратно), и для момента t
// векторы берутся по формуле Super SloMo. Где прямое и обратное движение не сходятся (перекрытие,
// ошибка поиска), берём сторону, которой можно верить больше; неподвижное (интерфейс игры) не трогаем.
const FS_OUT = HEAD + `
uniform sampler2D uPrev;
uniform sampler2D uCur;
uniform sampler2D uF;
uniform sampler2D uB;
uniform float uT;
uniform vec2 uSize;
uniform int uMode;

bool inside(vec2 u) { return all(greaterThanEqual(u, vec2(0.0))) && all(lessThanEqual(u, vec2(1.0))); }

// Неподвижный пиксель интерфейса: на месте совпадает сам с собой, а движение его не объясняет
// (однотонная заливка совпадает с обоими — её неподвижной не считаем)
bool hudAt(vec2 u, vec2 mv, sampler2D a, sampler2D b, vec2 px) {
  vec3 c = texture(a, u).rgb;
  return length(c - texture(b, u).rgb) < 0.03 && length(c - texture(b, u + mv * px).rgb) > 0.10;
}

void main() {
  vec2 uv = gl_FragCoord.xy / uSize;
  uv.y = 1.0 - uv.y;
  if (uMode == 1) { o = vec4(texture(uPrev, uv).rgb, 1.0); return; }
  float t = uT;
  vec2 px = 1.0 / uSize;
  vec3 p0 = texture(uPrev, uv).rgb;
  vec3 p1 = texture(uCur, uv).rgb;
  vec2 F = texture(uF, uv).xy;
  vec2 B = texture(uB, uv).xy;
  if (length(p0 - p1) < 0.03 && (length(F) < 1.5 || hudAt(uv, F, uPrev, uCur, px))) {
    o = vec4(mix(p0, p1, t), 1.0);
    return;
  }
  // Три гипотезы, откуда взять пиксель: формула Super SloMo (оба направления), только прямое,
  // только обратное движение. Берём ту, где выборки из двух кадров лучше всего совпадают.
  vec2 h0[3]; vec2 h1[3];
  h0[0] = -(1.0 - t) * t * F + t * t * B;  h1[0] = (1.0 - t) * (1.0 - t) * F - t * (1.0 - t) * B;
  h0[1] = -t * F;                          h1[1] = (1.0 - t) * F;
  h0[2] = t * B;                           h1[2] = -(1.0 - t) * B;
  float best = 1e9; vec3 ra = p0; vec3 rb = p1; bool va = true; bool vb = true;
  for (int i = 0; i < 3; i++) {
    vec2 ua = uv + h0[i] * px;
    vec2 ub = uv + h1[i] * px;
    bool okA = inside(ua) && !(length(h0[i]) > 1.5 && hudAt(ua, texture(uF, ua).xy, uPrev, uCur, px));
    bool okB = inside(ub) && !(length(h1[i]) > 1.5 && hudAt(ub, texture(uB, ub).xy, uCur, uPrev, px));
    vec3 a = texture(uPrev, ua).rgb;
    vec3 b = texture(uCur, ub).rgb;
    // Если одна из выборок негодна, гипотеза хуже, но не исключена
    float e = length(a - b) + (okA ? 0.0 : 0.5) + (okB ? 0.0 : 0.5) + 0.002 * float(i);
    if (e < best) { best = e; ra = a; rb = b; va = okA; vb = okB; }
  }
  vec3 outc;
  if (va && vb) {
    // Совпали — смешиваем по времени; не совпали (перекрытие) — берём ближайший по времени
    outc = mix(mix(ra, rb, t), t < 0.5 ? ra : rb, smoothstep(0.12, 0.40, length(ra - rb)));
  } else if (va) {
    outc = ra;
  } else if (vb) {
    outc = rb;
  } else {
    outc = t < 0.5 ? p0 : p1;
  }
  o = vec4(outc, 1.0);
}`;

/**
 * Делит историю разниц на две кучки (повторы и новые кадры) двумя средними в лог-шкале.
 * Возвращает порог между ними или null, если кучек не видно (игра в полной частоте или стоит на месте).
 */
function splitThreshold(hist) {
  if (hist.length < 16) return null;
  const v = hist.map((d) => Math.log(d + 0.05));
  let lo = Math.min(...v); let hi = Math.max(...v);
  if (hi - lo < Math.log(4)) return null;
  let nl = 0; let nh = 0;
  for (let it = 0; it < 10; it++) {
    const mid = (lo + hi) / 2;
    let sl = 0; let sh = 0; nl = 0; nh = 0;
    for (const x of v) { if (x < mid) { sl += x; nl++; } else { sh += x; nh++; } }
    if (!nl || !nh) return null;
    lo = sl / nl; hi = sh / nh;
  }
  // Обе кучки заметные и далеко друг от друга, а «новые» кадры — правда движение, а не шум
  if (nl < hist.length * 0.3 || nh < hist.length * 0.15) return null;
  if (hi - lo < Math.log(2)) return null;
  if (Math.exp(hi) - 0.05 < DUP_MIN * 2) return null;
  return Math.exp((lo + hi) / 2) - 0.05;
}

class FrameGen {
  constructor() {
    this.video = null;
    this.canvas = null;
    this.gl = null;
    this.enabled = false;
    this.failed = '';
    this.vfc = 0;
    this.listeners = [];
    this.onError = null;
    this.reset();
    this.mode = 'off';
    this.reported = { mode: 'off', delay: 0 };
    this.modeTimer = 0;
    this.stats = { gpuMs: 0, outFps: 0, srcFps: 0, capFps: 0 };
    this.raf = 0;
    this.rafTick = this.rafTick.bind(this);
  }

  reset() {
    this.W = 0; this.H = 0;
    this.sets = null;
    this.prevI = 0; this.curI = 1; this.inI = 2;
    this.hasCur = false; this.hasPrev = false;
    this.sinceNew = 0;
    this.gaps = [];
    this.cadence = 1;
    this.flowOk = false;
    this.noise = 0;
    this.diffs = [];
    this.autoT = null;
    this.timeMode = false;
    this.tNew = 0;
    this.lastT = 0;
    this.lastNow = 0;
    this.frameMs = 1000 / 60;
    this.newCount = 0; this.outCount = 0; this.statT0 = 0;
  }

  attach(video, canvas) {
    this.video = video;
    this.canvas = canvas;
  }

  /** Вызывается с ('interp' | 'pass' | 'off', задержка картинки в мс) после того, как режим устоялся */
  onMode(fn) { this.listeners.push(fn); }

  supported() {
    return !!(this.video && typeof this.video.requestVideoFrameCallback === 'function' && this.initGl());
  }

  setEnabled(v) {
    v = !!v;
    if (v && !this.initGl()) {
      this.enabled = false;
      this.setMode('off', true);
      return false;
    }
    this.enabled = v;
    this.canvas.classList.toggle('on', v);
    if (v) {
      this.reset();
      this.loop();
      if (!this.raf) this.raf = requestAnimationFrame(this.rafTick);
    } else {
      if (this.vfc) { this.video.cancelVideoFrameCallback(this.vfc); this.vfc = 0; }
      if (this.raf) { cancelAnimationFrame(this.raf); this.raf = 0; }
      this.setMode('off', true);
    }
    return true;
  }

  hudText() {
    if (!this.enabled) return '';
    const cap = Math.round(this.stats.capFps);
    if (this.mode === 'interp') {
      const src = Math.round(this.stats.srcFps);
      return `ген. кадров ${src}→${Math.round(this.stats.outFps)} · +${Math.round(this.cadence * this.frameMs)} мс · GPU ${this.stats.gpuMs.toFixed(1)} мс`;
    }
    if (this.mode === 'pass') {
      return `ген. кадров: повторов нет, игра в полной частоте захвата ${cap} fps (Δ ${this.diffInfo()})`;
    }
    return 'ген. кадров: ждём картинку';
  }

  /* ---------- WebGL ---------- */

  initGl() {
    if (this.gl) return true;
    if (this.failed) return false;
    try {
      const gl = this.canvas.getContext('webgl2', {
        alpha: false, antialias: false, depth: false, stencil: false,
        desynchronized: true, preserveDrawingBuffer: false, powerPreference: 'high-performance',
      });
      if (!gl) throw new Error('WebGL2 недоступен');
      if (!gl.getExtension('EXT_color_buffer_float') && !gl.getExtension('EXT_color_buffer_half_float')) {
        throw new Error('видеокарта не умеет рендерить в float-текстуры');
      }
      this.gl = gl;
      this.vao = gl.createVertexArray();
      this.p = {
        luma: this.program(FS_LUMA),
        diff: this.program(FS_DIFF),
        search: this.program(FS_SEARCH),
        median: this.program(FS_MEDIAN),
        out: this.program(FS_OUT),
      };
      this.readBuf = null;
      this.canvas.addEventListener('webglcontextlost', (e) => {
        e.preventDefault();
        this.gl = null;
        this.failed = 'видеокарта сбросила WebGL';
        this.setEnabled(false);
        if (this.onError) this.onError(this.failed);
      });
      return true;
    } catch (e) {
      this.failed = e.message || String(e);
      console.error('[framegen]', e);
      return false;
    }
  }

  program(fs) {
    const gl = this.gl;
    const sh = (type, src) => {
      const s = gl.createShader(type);
      gl.shaderSource(s, src);
      gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(`шейдер: ${gl.getShaderInfoLog(s)}`);
      return s;
    };
    const pr = gl.createProgram();
    gl.attachShader(pr, sh(gl.VERTEX_SHADER, VS));
    gl.attachShader(pr, sh(gl.FRAGMENT_SHADER, fs));
    gl.linkProgram(pr);
    if (!gl.getProgramParameter(pr, gl.LINK_STATUS)) throw new Error(`программа: ${gl.getProgramInfoLog(pr)}`);
    const u = {};
    const n = gl.getProgramParameter(pr, gl.ACTIVE_UNIFORMS);
    for (let i = 0; i < n; i++) {
      const name = gl.getActiveUniform(pr, i).name;
      u[name] = gl.getUniformLocation(pr, name);
    }
    return { pr, u };
  }

  target(w, h, internal, format, type, filter) {
    const gl = this.gl;
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texImage2D(gl.TEXTURE_2D, 0, internal, w, h, 0, format, type, null);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    const fbo = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) throw new Error('framebuffer не собирается');
    return { tex, fbo, w, h };
  }

  freeAll() {
    const gl = this.gl;
    if (!gl || !this.sets) return;
    const kill = (t) => { gl.deleteTexture(t.tex); gl.deleteFramebuffer(t.fbo); };
    for (const s of this.sets) { kill(s.rgb); s.lum.forEach(kill); }
    Object.values(this.flow).forEach(kill);
    kill(this.diffT);
    this.sets = null;
  }

  alloc(W, H) {
    const gl = this.gl;
    this.freeAll();
    this.W = W; this.H = H;
    this.canvas.width = W;
    this.canvas.height = H;
    const lv = [2, 4, 8, 16, 32].map((s) => [Math.max(1, Math.ceil(W / s)), Math.max(1, Math.ceil(H / s))]);
    const set = () => ({
      rgb: this.target(W, H, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, gl.LINEAR),
      lum: lv.map(([w, h]) => this.target(w, h, gl.R8, gl.RED, gl.UNSIGNED_BYTE, gl.LINEAR)),
    });
    this.sets = [set(), set(), set()];
    const f = (i) => this.target(lv[i][0], lv[i][1], gl.RGBA16F, gl.RGBA, gl.HALF_FLOAT, gl.LINEAR);
    // уровни: 0→1/2, 1→1/4, 2→1/8, 3→1/16, 4→1/32
    const dir = () => ({ f32: f(4), f16: f(3), f8: f(2), f4: f(1), f4s: f(1), f4m: f(1) });
    this.fw = dir();
    this.bw = dir();
    this.flow = { ...Object.fromEntries(Object.entries(this.fw).map(([k, v]) => [`fw_${k}`, v])), ...Object.fromEntries(Object.entries(this.bw).map(([k, v]) => [`bw_${k}`, v])) };
    this.temporal = false;
    this.diffT = this.target(lv[4][0], lv[4][1], gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, gl.NEAREST);
    this.readBuf = new Uint8Array(lv[4][0] * lv[4][1] * 4);
    this.prevI = 0; this.curI = 1; this.inI = 2;
    this.hasCur = false; this.hasPrev = false; this.flowOk = false;
  }

  bindTex(unit, tex, loc) {
    const gl = this.gl;
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.uniform1i(loc, unit);
  }

  pass(prog, dst) {
    const gl = this.gl;
    gl.useProgram(prog.pr);
    gl.bindFramebuffer(gl.FRAMEBUFFER, dst ? dst.fbo : null);
    if (dst) gl.viewport(0, 0, dst.w, dst.h);
    else gl.viewport(0, 0, this.W, this.H);
  }

  draw() {
    const gl = this.gl;
    gl.bindVertexArray(this.vao);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  pyramid(set) {
    const gl = this.gl;
    const p = this.p.luma;
    let src = set.rgb;
    set.lum.forEach((dst, i) => {
      this.pass(p, dst);
      this.bindTex(0, src.tex, p.u.uSrc);
      gl.uniform2f(p.u.uDst, dst.w, dst.h);
      gl.uniform1i(p.u.uRGB, i === 0 ? 1 : 0);
      this.draw();
      src = dst;
    });
  }

  /** Средняя разница с последним настоящим кадром: [точная, грубая] в единицах 0..255 */
  measure(a, b) {
    const gl = this.gl;
    const p = this.p.diff;
    const t = this.diffT;
    this.pass(p, t);
    this.bindTex(0, a.lum[4].tex, p.u.uA);
    this.bindTex(1, b.lum[4].tex, p.u.uB);
    this.draw();
    gl.readPixels(0, 0, t.w, t.h, gl.RGBA, gl.UNSIGNED_BYTE, this.readBuf);
    // fine — среднее по 5% самых изменившихся участков: шум сжатия карты размазан по всему кадру,
    // а движение в игре сосредоточено, поэтому так повтор и новый кадр различаются даже в спокойных сценах.
    // coarse — среднее по всему кадру, для смены сцены.
    const px = this.readBuf;
    const n = t.w * t.h;
    if (!this.hist || this.hist.length !== 256) this.hist = new Uint32Array(256);
    const hist = this.hist;
    hist.fill(0);
    let coarse = 0;
    for (let i = 0; i < px.length; i += 4) { hist[px[i]]++; coarse += px[i + 1]; }
    let need = Math.max(3, Math.ceil(n * 0.05));
    const take = need;
    let sum = 0;
    for (let v = 255; v >= 0 && need > 0; v--) {
      const c = Math.min(hist[v], need);
      sum += c * v;
      need -= c;
    }
    return [sum / take / 16, coarse / n / 2];
  }

  search(prev, cur, lvl, dst, init, radius, step, lambda) {
    const gl = this.gl;
    const p = this.p.search;
    const L = prev.lum[lvl];
    this.pass(p, dst);
    this.bindTex(0, L.tex, p.u.uPrev);
    this.bindTex(1, cur.lum[lvl].tex, p.u.uCur);
    // Без начального приближения всё равно привязываем текстуру (не ту, в которую рисуем)
    this.bindTex(2, (init || (dst === this.fw.f16 ? this.fw.f8 : this.fw.f16)).tex, p.u.uInit);
    gl.uniform1i(p.u.uHasInit, init ? 1 : 0);
    gl.uniform1i(p.u.uRadius, radius);
    gl.uniform1f(p.u.uStep, step);
    gl.uniform1f(p.u.uLambda, lambda);
    gl.uniform2f(p.u.uSize, L.w, L.h);
    gl.uniform2f(p.u.uScale, this.W / L.w, this.H / L.h);
    this.draw();
  }

  flowDir(a, b, f) {
    // На самом грубом уровне подсказкой служит движение из прошлой пары кадров:
    // так продолжающийся поворот камеры отслеживается дальше, чем позволяет сам поиск.
    this.search(a, b, 4, f.f32, this.temporal ? f.f4m : null, 4, 1, 0.04);
    this.search(a, b, 3, f.f16, f.f32, 2, 1, 0.03);
    this.search(a, b, 2, f.f8, f.f16, 1, 1, 0.02);
    this.search(a, b, 1, f.f4, f.f8, 1, 1, 0.02);
    this.search(a, b, 1, f.f4s, f.f4, 1, 0.5, 0.01);
    const p = this.p.median;
    this.pass(p, f.f4m);
    this.bindTex(0, f.f4s.tex, p.u.uFlow);
    this.draw();
  }

  computeFlow(prev, cur) {
    this.flowDir(prev, cur, this.fw);
    this.flowDir(cur, prev, this.bw);
    this.temporal = true;
  }


  output(prev, cur, t, copy) {
    const gl = this.gl;
    const p = this.p.out;
    this.pass(p, null);
    this.bindTex(0, prev.rgb.tex, p.u.uPrev);
    this.bindTex(1, (cur || prev).rgb.tex, p.u.uCur);
    this.bindTex(2, this.fw.f4m.tex, p.u.uF);
    this.bindTex(3, this.bw.f4m.tex, p.u.uB);
    gl.uniform1f(p.u.uT, t);
    gl.uniform2f(p.u.uSize, this.W, this.H);
    gl.uniform1i(p.u.uMode, copy ? 1 : 0);
    this.draw();
    this.outCount++;
  }

  /* ---------- Каждый кадр с карты ---------- */

  loop() {
    if (!this.enabled) return;
    this.vfc = this.video.requestVideoFrameCallback((now) => {
      try { this.onFrame(now); } catch (e) {
        console.error('[framegen]', e);
        this.failed = e.message || String(e);
        this.setEnabled(false);
        if (this.onError) this.onError(this.failed);
        return;
      }
      this.loop();
    });
  }

  onFrame(now) {
    const v = this.video;
    const W = v.videoWidth; const H = v.videoHeight;
    if (!W || !H || !this.gl) return;
    const t0 = performance.now();
    if (W !== this.W || H !== this.H || !this.sets) this.alloc(W, H);

    if (this.lastNow) {
      const dt = now - this.lastNow;
      if (dt > 2 && dt < 100) this.frameMs += (dt - this.frameMs) * 0.05;
    }
    this.lastNow = now;

    const gl = this.gl;
    const S = this.sets;
    const inc = S[this.inI];
    gl.bindTexture(gl.TEXTURE_2D, inc.rgb.tex);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, v);
    this.pyramid(inc);

    if (!this.hasCur) {
      [this.curI, this.inI] = [this.inI, this.curI];
      this.hasCur = true;
      this.output(S[this.curI], null, 0, true);
      return this.tick(t0, now);
    }

    const [fine, coarse] = this.measure(inc, S[this.curI]);
    this.diffs.push(fine);
    if (this.diffs.length > HIST) this.diffs.shift();
    // Порог «повтор/новый кадр» подбираем по истории: у 30-кадровой игры разницы
    // делятся на две кучки — почти ноль (повтор, или шум сжатия карты) и заметно больше (новый кадр).
    this.autoT = splitThreshold(this.diffs);
    const dupT = Math.min(AUTO_T_MAX, this.autoT !== null ? Math.max(DUP_MIN, this.autoT) : Math.max(DUP_MIN, this.noise * 3));
    const isNew = fine > dupT;
    // Шум учим только по явным повторам и с потолком — иначе порог «разгоняется» и картинка замирает
    if (!isNew && fine < DUP_MIN * 2) this.noise = Math.min(NOISE_MAX, this.noise + (fine - this.noise) * 0.05);
    // Карта сама отдаёт ~30 fps — повторов не будет, дорисовываем между кадрами по частоте монитора
    this.timeMode = this.cadence <= 1 && this.frameMs > SLOW_CAPTURE_MS;

    if (isNew) {
      const gap = this.sinceNew + 1;
      this.sinceNew = 0;
      if (gap <= MAX_GAP) {
        this.gaps.push(gap);
        if (this.gaps.length > 16) this.gaps.shift();
      }
      this.cadence = this.modeOfGaps();
      // Сдвигаем: старый «текущий» становится предыдущим
      const oldPrev = this.prevI;
      this.prevI = this.curI;
      this.curI = this.inI;
      this.inI = oldPrev;
      this.hasPrev = true;
      this.newCount++;

      if (this.cadence <= 1 && this.timeMode) {
        this.flowOk = coarse < CUT_T;
        if (!this.flowOk) this.temporal = false;
        if (this.flowOk) this.computeFlow(S[this.prevI], S[this.curI]);
        this.output(S[this.prevI], null, 0, true);
        this.tNew = now;
        this.lastT = 0;
      } else if (this.cadence <= 1) {
        this.output(S[this.curI], null, 0, true);
      } else {
        this.flowOk = coarse < CUT_T;
        if (!this.flowOk) this.temporal = false;
        if (this.flowOk) this.computeFlow(S[this.prevI], S[this.curI]);
        this.output(S[this.prevI], null, 0, true);
      }
    } else {
      this.sinceNew++;
      const k = this.sinceNew;
      if (this.cadence <= 1 && this.timeMode && this.hasPrev) {
        // Ложный «повтор» при медленном захвате — ничего не делаем, кадры рисует rafTick
      } else if (this.cadence <= 1 || !this.hasPrev) {
        // Игра в полной частоте (или стоит на месте) — показываем то, что пришло, без задержки
        this.output(inc, null, 0, true);
      } else if (k < this.cadence) {
        const t = k / this.cadence;
        if (this.flowOk) this.output(S[this.prevI], S[this.curI], t, false);
        else this.output(t < 0.5 ? S[this.prevI] : S[this.curI], null, 0, true);
      } else {
        // Новый кадр запаздывает. Показываем то, что пришло с карты, а не застывший кадр:
        // если это и правда повтор, картинка та же; если мы ошиблись — изображение не замрёт.
        this.output(inc, null, 0, true);
        if (k > Math.max(6, this.cadence * 3)) {
          // Долго нет «новых» кадров — сбрасываем всё, что выучили, и начинаем заново без задержки
          this.gaps = []; this.diffs = []; this.noise = 0; this.cadence = 1; this.temporal = false;
        }
      }
    }
    this.tick(t0, now);
  }

  /** Дорисовка по частоте монитора, когда сама карта отдаёт ~30 fps */
  rafTick(now) {
    this.raf = 0;
    if (!this.enabled) return;
    this.raf = requestAnimationFrame(this.rafTick);
    if (!this.timeMode || !this.hasPrev || !this.flowOk || !this.sets || !this.gl) return;
    const t = (now - this.tNew) / this.frameMs;
    if (t > 0.12 && t < 0.98 && t - this.lastT > 0.1) {
      try {
        this.output(this.sets[this.prevI], this.sets[this.curI], t, false);
        this.lastT = t;
      } catch (e) { console.error('[framegen]', e); }
    }
  }

  diffInfo() {
    if (!this.diffs.length) return '—';
    const v = [...this.diffs].sort((a, b) => a - b);
    const q = (p) => v[Math.min(v.length - 1, Math.floor(p * v.length))].toFixed(1);
    return `${q(0.1)}…${q(0.9)}`;
  }

  modeOfGaps() {
    if (this.gaps.length < 4) return 1;
    const cnt = new Map();
    for (const g of this.gaps) cnt.set(g, (cnt.get(g) || 0) + 1);
    let best = 1; let bc = 0;
    for (const [g, c] of cnt) if (c > bc || (c === bc && g < best)) { best = g; bc = c; }
    // Каденс засчитываем, только если он устойчив (больше половины)
    return bc * 2 > this.gaps.length ? best : 1;
  }

  tick(t0, now) {
    this.stats.gpuMs += (performance.now() - t0 - this.stats.gpuMs) * 0.1;
    // Видеокарта не успевает — лучше выключить генерацию, чем подвесить картинку
    if (this.stats.gpuMs > SLOW_GPU_MS && !this.noGuard) {
      this.slowFrames = (this.slowFrames || 0) + 1;
      if (this.slowFrames > 120) {
        this.slowFrames = 0;
        throw new Error(`видеокарта не успевает (${Math.round(this.stats.gpuMs)} мс на кадр) — попробуй режим захвата 720p или 1080p`);
      }
    } else this.slowFrames = 0;
    if (!this.statT0) this.statT0 = now;
    const dt = now - this.statT0;
    if (dt >= 1000) {
      this.stats.srcFps = (this.newCount * 1000) / dt;
      this.stats.outFps = (this.outCount * 1000) / dt;
      this.stats.capFps = 1000 / this.frameMs;
      this.newCount = 0; this.outCount = 0; this.statT0 = now;
    }
    this.setMode(this.cadence > 1 || this.timeMode ? 'interp' : 'pass');
  }

  setMode(m, now) {
    this.mode = m;
    const delay = m === 'interp' ? Math.round(this.cadence * this.frameMs) : 0;
    const same = this.reported.mode === m && Math.abs(this.reported.delay - delay) < 6;
    if (same) { clearTimeout(this.modeTimer); this.modeTimer = 0; return; }
    if (this.modeTimer && !now) return;
    clearTimeout(this.modeTimer);
    const fire = () => {
      this.modeTimer = 0;
      const d = this.mode === 'interp' ? Math.round(this.cadence * this.frameMs) : 0;
      this.reported = { mode: this.mode, delay: d };
      this.listeners.forEach((fn) => fn(this.mode, d));
    };
    if (now) fire();
    else this.modeTimer = setTimeout(fire, MODE_DEBOUNCE);
  }
}

window.LumoFG = new FrameGen();
window.LumoFG._splitThreshold = splitThreshold;
})();
