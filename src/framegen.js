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

vec2 gRef = vec2(0.0);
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
  // Штраф за отклонение от плавного движения (с грубого уровня), а не от нуля:
  // в однообразных текстурах так не появляются «дикие» векторы
  return s + uLambda * length(d - gRef);
}

void main() {
  ivec2 q = ivec2(gl_FragCoord.xy);
  vec2 uv = gl_FragCoord.xy / uSize;
  vec2 best = vec2(0.0);
  if (uHasInit == 1) gRef = texture(uInit, uv).xy / uScale;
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

// ---------- Оптический поток DIS (Dense Inverse Search, Kroeger et al. 2016) ----------
// 1) Для каждого участка 8×8 уточняем движение методом Лукаса–Канаде (обратная композиция)
//    с нормировкой по средней яркости — устойчиво к повторяющимся узорам и смене освещения.
const FS_DIS_PATCH = HEAD + `
uniform sampler2D uI0;
uniform sampler2D uI1;
uniform sampler2D uInit;
uniform int uHasInit;
uniform vec2 uSize;
uniform float uScale;
uniform int uStride;
uniform int uIters;
uniform float uMinEig;
uniform sampler2D uCand;
uniform int uProp;
float L0(ivec2 p) { return texelFetch(uI0, clamp(p, ivec2(0), ivec2(uSize) - 1), 0).r; }
void main() {
  ivec2 org = min(ivec2(gl_FragCoord.xy) * uStride, ivec2(uSize) - 8);
  org = max(org, ivec2(0));
  vec2 center = vec2(org) + 4.0;
  vec2 u = vec2(0.0);
  if (uHasInit == 1) u = texture(uInit, center / uSize).xy / uScale;
  vec2 u0 = u;
  float T[64]; float GX[64]; float GY[64];
  float mT = 0.0; float h11 = 0.0; float h12 = 0.0; float h22 = 0.0;
  for (int y = 0; y < 8; y++) {
    for (int x = 0; x < 8; x++) {
      ivec2 p = org + ivec2(x, y);
      int i = y * 8 + x;
      float gx = 0.5 * (L0(p + ivec2(1, 0)) - L0(p - ivec2(1, 0)));
      float gy = 0.5 * (L0(p + ivec2(0, 1)) - L0(p - ivec2(0, 1)));
      T[i] = L0(p); GX[i] = gx; GY[i] = gy;
      mT += T[i]; h11 += gx * gx; h12 += gx * gy; h22 += gy * gy;
    }
  }
  mT /= 64.0;
  // Распространение: пробуем движение соседних участков из прошлого прохода и берём то,
  // при котором участок совпадает лучше. Так удачная оценка расходится по повторяющимся узорам.
  if (uProp == 1) {
    ivec2 pid = ivec2(gl_FragCoord.xy);
    ivec2 ghi = textureSize(uCand, 0) - 1;
    float best = 1e9;
    for (int k = 0; k < 9; k++) {
      ivec2 off = ivec2(k % 3 - 1, k / 3 - 1);
      vec2 cu = texelFetch(uCand, clamp(pid + off, ivec2(0), ghi), 0).xy / uScale;
      float mI = 0.0; float Iw[64];
      for (int i = 0; i < 64; i++) { Iw[i] = texture(uI1, (vec2(org + ivec2(i % 8, i / 8)) + 0.5 + cu) / uSize).r; mI += Iw[i]; }
      mI /= 64.0;
      float ssd = 0.0;
      for (int i = 0; i < 64; i++) { float d = (Iw[i] - mI) - (T[i] - mT); ssd += d * d; }
      if (ssd < best) { best = ssd; u = cu; }
    }
    u0 = u;
  }
  h11 += 1e-4; h22 += 1e-4;
  float det = h11 * h22 - h12 * h12;
  // Однотонный участок (небо, заливка) — уточнять не по чему, оставляем подсказку с грубого уровня
  float tr = h11 + h22;
  float lmin = 0.5 * (tr - sqrt(max(tr * tr - 4.0 * det, 0.0)));
  int iters = lmin < uMinEig ? 0 : uIters;
  for (int it = 0; it < iters; it++) {
    float Iw[64]; float mI = 0.0;
    for (int y = 0; y < 8; y++) {
      for (int x = 0; x < 8; x++) {
        int i = y * 8 + x;
        Iw[i] = texture(uI1, (vec2(org + ivec2(x, y)) + 0.5 + u) / uSize).r;
        mI += Iw[i];
      }
    }
    mI /= 64.0;
    vec2 b = vec2(0.0);
    for (int i = 0; i < 64; i++) {
      float d = (Iw[i] - mI) - (T[i] - mT);
      b += vec2(GX[i], GY[i]) * d;
    }
    vec2 du = vec2(h22 * b.x - h12 * b.y, -h12 * b.x + h11 * b.y) / det;
    u -= du;
    if (dot(du, du) < 1e-6) break;
  }
  // Ушли слишком далеко от подсказки — не верим, оставляем подсказку
  if (length(u - u0) > 8.0) u = u0;
  o = vec4(u * uScale, 0.0, 1.0);
}`;

// 2) Плотное поле: каждый пиксель берёт движение накрывающих его участков с весом
//    по тому, насколько хорошо это движение объясняет именно этот пиксель.
const FS_DIS_DENSE = HEAD + `
uniform sampler2D uI0;
uniform sampler2D uI1;
uniform sampler2D uPatch;
uniform sampler2D uInit;
uniform int uHasInit;
uniform vec2 uSize;
uniform float uScale;
uniform int uStride;
void main() {
  ivec2 x = ivec2(gl_FragCoord.xy);
  ivec2 grid = textureSize(uPatch, 0);
  float i0 = texelFetch(uI0, x, 0).r;
  vec2 acc = vec2(0.0); float ws = 0.0;
  ivec2 top = x / uStride;
  for (int dy = 0; dy <= 2; dy++) {
    for (int dx = 0; dx <= 2; dx++) {
      ivec2 pid = top - ivec2(dx, dy);
      if (any(lessThan(pid, ivec2(0))) || any(greaterThanEqual(pid, grid))) continue;
      ivec2 org = max(min(pid * uStride, ivec2(uSize) - 8), ivec2(0));
      if (any(lessThan(x, org)) || any(greaterThanEqual(x, org + 8))) continue;
      vec2 u = texelFetch(uPatch, pid, 0).xy / uScale;
      float d = abs(texture(uI1, (vec2(x) + 0.5 + u) / uSize).r - i0) * 255.0;
      float w = 1.0 / max(1.0, d);
      acc += u * w; ws += w;
    }
  }
  vec2 u = ws > 0.0 ? acc / ws : (uHasInit == 1 ? texture(uInit, (vec2(x) + 0.5) / uSize).xy / uScale : vec2(0.0));
  o = vec4(u * uScale, 0.0, 1.0);
}`;

// 3) Доводка поля (аналог вариационного шага DIS): несколько проходов сглаживания,
//    которое не переходит через края объектов и тянет движение от надёжных мест к ненадёжным.
const FS_REFINE = HEAD + `
uniform sampler2D uFlow;
uniform sampler2D uI0;
uniform sampler2D uI1;
uniform vec2 uSize;
uniform float uScale;
void main() {
  ivec2 x = ivec2(gl_FragCoord.xy);
  ivec2 hi = ivec2(uSize) - 1;
  float i0 = texelFetch(uI0, x, 0).r;
  vec2 acc = vec2(0.0); float ws = 0.0;
  for (int dy = -2; dy <= 2; dy++) {
    for (int dx = -2; dx <= 2; dx++) {
      ivec2 n = clamp(x + ivec2(dx, dy) * 2, ivec2(0), hi);
      vec2 f = texelFetch(uFlow, n, 0).xy;
      float in0 = texelFetch(uI0, n, 0).r;
      float e = abs(texture(uI1, (vec2(n) + 0.5 + f / uScale) / uSize).r - in0) * 255.0;
      float conf = 1.0 / (1.0 + e * e * 0.0625);
      float dc = (in0 - i0) * 255.0;
      float w = exp(-dc * dc / 288.0) * conf * ((dx == 0 && dy == 0) ? 2.0 : 1.0);
      acc += f * w; ws += w;
    }
  }
  o = vec4(acc / max(ws, 1e-6), 0.0, 1.0);
}`;

// 4) Стабильность во времени: если движение в этом месте почти такое же, как в прошлой паре кадров,
//    немного подтягиваем к прошлому — так стены и пол не подрагивают от пары к паре.
const FS_TEMPORAL = HEAD + `
uniform sampler2D uFlow;
uniform sampler2D uPrevFlow;
uniform vec2 uSize;
uniform vec2 uFull;
uniform float uSign;
uniform int uHasPrev;
void main() {
  vec2 uv = gl_FragCoord.xy / uSize;
  vec2 f = texture(uFlow, uv).xy;
  if (uHasPrev == 0) { o = vec4(f, 0.0, 1.0); return; }
  vec2 pv = texture(uPrevFlow, uv + uSign * f / uFull).xy;
  float d = length(f - pv);
  float a = 0.35 * (1.0 - smoothstep(1.0, 3.0, d));
  o = vec4(mix(f, pv, a), 0.0, 1.0);
}`;

// 5) Карта видимости: что из прошлого кадра видно в следующем и наоборот (проверка «туда и обратно»).
//    Там, где кусок открылся или закрылся (край персонажа, машины), берём его только из того кадра, где он есть.
const FS_VIS = HEAD + `
uniform sampler2D uF;
uniform sampler2D uB;
uniform vec2 uSize;
uniform vec2 uFull;
void main() {
  vec2 uv = gl_FragCoord.xy / uSize;
  vec2 F = texture(uF, uv).xy;
  vec2 B = texture(uB, uv).xy;
  float cF = length(F + texture(uB, uv + F / uFull).xy);
  float cB = length(B + texture(uF, uv + B / uFull).xy);
  o = vec4(exp(-cF * cF / 8.0), exp(-cB * cB / 8.0), 0.0, 1.0);
}`;

const FS_BLUR = HEAD + `
uniform sampler2D uSrc;
void main() {
  ivec2 x = ivec2(gl_FragCoord.xy);
  ivec2 hi = textureSize(uSrc, 0) - 1;
  vec4 acc = vec4(0.0);
  for (int dy = -2; dy <= 2; dy++)
    for (int dx = -2; dx <= 2; dx++)
      acc += texelFetch(uSrc, clamp(x + ivec2(dx, dy), ivec2(0), hi), 0);
  o = acc / 25.0;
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
uniform float uFallback;
uniform int uHyps;
uniform float uEdgeR;
uniform float uSharpW;
uniform float uBorder;
uniform sampler2D uVis;
uniform sampler2D uG0;
uniform sampler2D uG1;

// Растягиваем поле движения с половинного разрешения с оглядкой на картинку:
// движение фона не «залезает» на персонажа и наоборот
vec2 flowEA(sampler2D fl, sampler2D guide, vec2 uv, float lum) {
  vec2 sz = vec2(textureSize(fl, 0));
  vec2 pos = uv * sz - 0.5;
  vec2 base = floor(pos);
  vec2 fr = pos - base;
  ivec2 hi = ivec2(sz) - 1;
  vec2 acc = vec2(0.0); float ws = 0.0;
  for (int j = 0; j < 2; j++) {
    for (int i = 0; i < 2; i++) {
      ivec2 t = clamp(ivec2(base) + ivec2(i, j), ivec2(0), hi);
      float bw = (i == 0 ? 1.0 - fr.x : fr.x) * (j == 0 ? 1.0 - fr.y : fr.y);
      float dc = (texelFetch(guide, t, 0).r - lum) * 255.0;
      float w = bw * (exp(-dc * dc / 512.0) + 1e-3);
      acc += texelFetch(fl, t, 0).xy * w; ws += w;
    }
  }
  return acc / max(ws, 1e-6);
}

// Бикубическая выборка (Катмулл–Ром, 9 билинейных выборок): цвет не мылится при дробном сдвиге
vec3 sharpTex(sampler2D tex, vec2 uv) {
  vec2 sz = vec2(textureSize(tex, 0));
  vec2 sp = uv * sz;
  vec2 tp = floor(sp - 0.5) + 0.5;
  vec2 f = sp - tp;
  vec2 w0 = f * (-0.5 + f * (1.0 - 0.5 * f));
  vec2 w1 = 1.0 + f * f * (-2.5 + 1.5 * f);
  vec2 w2 = f * (0.5 + f * (2.0 - 1.5 * f));
  vec2 w3 = f * f * (-0.5 + 0.5 * f);
  vec2 w12 = w1 + w2;
  vec2 o12 = w2 / w12;
  vec2 t0 = (tp - 1.0) / sz;
  vec2 t3 = (tp + 2.0) / sz;
  vec2 t12 = (tp + o12) / sz;
  vec3 r = vec3(0.0);
  r += texture(tex, vec2(t0.x, t0.y)).rgb * w0.x * w0.y;
  r += texture(tex, vec2(t12.x, t0.y)).rgb * w12.x * w0.y;
  r += texture(tex, vec2(t3.x, t0.y)).rgb * w3.x * w0.y;
  r += texture(tex, vec2(t0.x, t12.y)).rgb * w0.x * w12.y;
  r += texture(tex, vec2(t12.x, t12.y)).rgb * w12.x * w12.y;
  r += texture(tex, vec2(t3.x, t12.y)).rgb * w3.x * w12.y;
  r += texture(tex, vec2(t0.x, t3.y)).rgb * w0.x * w3.y;
  r += texture(tex, vec2(t12.x, t3.y)).rgb * w12.x * w3.y;
  r += texture(tex, vec2(t3.x, t3.y)).rgb * w3.x * w3.y;
  return clamp(r, 0.0, 1.0);
}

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
  const vec3 LW = vec3(0.299, 0.587, 0.114);
  // У краёв кадра поиск движения слепнет (патчи обрезаны, часть картинки только въезжает).
  // Движение камеры там почти всегда такое же, как чуть глубже в кадре, — берём его оттуда.
  vec2 bm = uBorder * px;
  vec2 uvIn = clamp(uv, bm, 1.0 - bm);
  float ed = length((uv - uvIn) * uSize) / uBorder;   // 0 внутри, 1 у самого края
  vec2 F = flowEA(uF, uG0, uv, dot(p0, LW));
  vec2 B = flowEA(uB, uG1, uv, dot(p1, LW));
  if (ed > 0.0) {
    vec2 Fi = texture(uF, uvIn).xy; vec2 Bi = texture(uB, uvIn).xy;
    float k = smoothstep(0.0, 0.6, ed);
    F = mix(F, Fi, k); B = mix(B, Bi, k);
  }
  if (length(p0 - p1) < 0.03 && (length(F) < 1.5 || hudAt(uv, F, uPrev, uCur, px))) {
    o = vec4(mix(p0, p1, t), 1.0);
    return;
  }
  // Три гипотезы, откуда взять пиксель: формула Super SloMo (оба направления), только прямое,
  // только обратное движение. Каждую оцениваем по небольшому участку вокруг пикселя, а не по одной точке,
  // и смешиваем мягко по весам — иначе соседние пиксели выбирают разное и картинка «сыплется».
  vec2 h0[7]; vec2 h1[7];
  h0[0] = -(1.0 - t) * t * F + t * t * B;  h1[0] = (1.0 - t) * (1.0 - t) * F - t * (1.0 - t) * B;
  h0[1] = -t * F;                          h1[1] = (1.0 - t) * F;
  h0[2] = t * B;                           h1[2] = -(1.0 - t) * B;
  // На границах объектов движение фона «заезжает» на объект (ореол) — пробуем движение соседних точек
  for (int k = 0; k < 4; k++) {
    vec2 off = (k == 0 ? vec2(uEdgeR, 0.0) : k == 1 ? vec2(-uEdgeR, 0.0) : k == 2 ? vec2(0.0, uEdgeR) : vec2(0.0, -uEdgeR)) * px;
    vec2 Fn = texture(uF, uv + off).xy;
    vec2 Bn = texture(uB, uv + off).xy;
    h0[3 + k] = -(1.0 - t) * t * Fn + t * t * Bn;
    h1[3 + k] = (1.0 - t) * (1.0 - t) * Fn - t * (1.0 - t) * Bn;
  }
  vec2 offs[5];
  offs[0] = vec2(0.0); offs[1] = vec2(2.0, 0.0); offs[2] = vec2(-2.0, 0.0); offs[3] = vec2(0.0, 2.0); offs[4] = vec2(0.0, -2.0);
  vec3 acc = vec3(0.0); float wsum = 0.0;
  for (int i = 0; i < 7; i++) {
    if (i >= uHyps) break;
    vec2 ua = uv + h0[i] * px;
    vec2 ub = uv + h1[i] * px;
    bool okA = inside(ua) && !(length(h0[i]) > 1.5 && hudAt(ua, texture(uF, ua).xy, uPrev, uCur, px));
    bool okB = inside(ub) && !(length(h1[i]) > 1.5 && hudAt(ub, texture(uB, ub).xy, uCur, uPrev, px));
    vec3 a = sharpTex(uPrev, ua);
    vec3 b = sharpTex(uCur, ub);
    float e = 0.0;
    for (int k = 0; k < 5; k++) e += length(texture(uPrev, ua + offs[k] * px).rgb - texture(uCur, ub + offs[k] * px).rgb);
    e /= 5.0;
    vec3 c;
    if (okA && okB) {
      // Видимость: кусок, который в одном из кадров закрыт (край персонажа), берём из того кадра, где он виден
      float wa = (1.0 - t) * (texture(uVis, ua).x + 0.02);
      float wb = t * (texture(uVis, ub).y + 0.02);
      c = (a * wa + b * wb) / (wa + wb);
      // Участки всё равно не совпали — плавно уходим к более надёжной стороне
      c = mix(c, wa >= wb ? a : b, smoothstep(0.12, 0.40, e));
    } else if (okA) { c = a; e += 0.15; }
    else if (okB) { c = b; e += 0.15; }
    else { c = t < 0.5 ? p0 : p1; e += 0.5; }
    // соседние гипотезы чуть штрафуем, чтобы брались только там, где явно лучше
    float w = exp(-(e + (i >= 3 ? 0.01 : 0.0)) * uSharpW) + 1e-6;
    acc += c * w; wsum += w;
  }
  // Запасной вариант «не дорисовывать»: если ни одна гипотеза не сошлась (повторяющийся узор,
  // быстрое приближение, перекрытие), здесь лучше честно показать ближайший настоящий кадр,
  // чем размазанную или «рваную» картинку. Локально это лёгкий рывок вместо искажения.
  float wfb = exp(-uFallback * 30.0);
  acc += (t < 0.5 ? p0 : p1) * wfb; wsum += wfb;
  vec3 outc = acc / wsum;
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
    this.fallback = 0.10;
    this.border = 32;      // ширина полосы у краёв кадра (px), где движение берём из глубины кадра
    this.hyps = 3;
    this.edgeR = 8;
    this.sharpW = 30;
    this.minEig = 0.002; // ниже — чаще показываем настоящий кадр вместо сомнительного дорисованного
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
    this.hitch = { late: 0, reset: 0, cut: 0, slow: 0 }; this.hitchShow = null; this.hitchT0 = 0;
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
      const h = this.hitchShow;
      const hs = h ? ` · за 10 с: опозд ${h.late} · сброс ${h.reset} · сцена ${h.cut} · медл ${h.slow}` : '';
      return `ген. кадров ${src}→${Math.round(this.stats.outFps)} · +${Math.round(this.cadence * this.frameMs)} мс · GPU ${this.stats.gpuMs.toFixed(1)} мс${hs}`;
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
        disPatch: this.program(FS_DIS_PATCH),
        disDense: this.program(FS_DIS_DENSE),
        refine: this.program(FS_REFINE),
        temporal: this.program(FS_TEMPORAL),
        vis: this.program(FS_VIS),
        blur: this.program(FS_BLUR),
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
    const STRIDE = 4;
    const grid = (i) => [Math.max(1, Math.ceil((lv[i][0] - 8) / STRIDE) + 1), Math.max(1, Math.ceil((lv[i][1] - 8) / STRIDE) + 1)];
    const pt = (i) => { const [w, h] = grid(i); return this.target(w, h, gl.RGBA16F, gl.RGBA, gl.HALF_FLOAT, gl.NEAREST); };
    // d[i] — плотное поле на уровне i (0 = 1/2 кадра ... 4 = 1/32), p[i] — поле по участкам
    const dir = () => ({ d: [f(0), f(1), f(2), f(3), f(4)], p: [pt(0), pt(1), pt(2), pt(3), pt(4)], q: [pt(0), pt(1), pt(2), pt(3), pt(4)], prev: f(0), tmp: f(0), st: f(0) });
    this.disStride = STRIDE;
    this.vis = f(0);
    this.visB = f(0);
    this.fw = dir();
    this.bw = dir();
    this.flow = {};
    for (const [n, D] of [['fw', this.fw], ['bw', this.bw]]) {
      D.d.forEach((t, i) => { this.flow[`${n}_d${i}`] = t; });
      D.p.forEach((t, i) => { this.flow[`${n}_p${i}`] = t; });
      D.q.forEach((t, i) => { this.flow[`${n}_q${i}`] = t; });
      this.flow[`${n}_prev`] = D.prev;
      this.flow[`${n}_tmp`] = D.tmp;
      this.flow[`${n}_st`] = D.st;
    }
    this.flow.vis = this.vis;
    this.flow.visB = this.visB;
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
    // Без подсказки всё равно привязываем текстуру — любую, кроме той, в которую рисуем
    this.bindTex(2, (init || (dst === this.fw.d[0] ? this.fw.d[1] : this.fw.d[0])).tex, p.u.uInit);
    gl.uniform1i(p.u.uHasInit, init ? 1 : 0);
    gl.uniform1i(p.u.uRadius, radius);
    gl.uniform1f(p.u.uStep, step);
    gl.uniform1f(p.u.uLambda, lambda);
    gl.uniform2f(p.u.uSize, L.w, L.h);
    gl.uniform2f(p.u.uScale, this.W / L.w, this.H / L.h);
    this.draw();
  }

  median(src, dst) {
    const p = this.p.median;
    this.pass(p, dst);
    this.bindTex(0, src.tex, p.u.uFlow);
    this.draw();
  }

  flowDir(a, b, f, sign) {
    const gl = this.gl;
    const pp = this.p.disPatch;
    const pd = this.p.disDense;
    // Подсказка для самого грубого уровня — движение из прошлой пары кадров
    if (this.temporal) {
      this.median(f.st, f.prev);
    }
    // Грубые уровни (1/32 и 1/16) — полный перебор блоков: он не теряет быстрое движение камеры.
    // Тонкие уровни — DIS: точно и устойчиво к повторяющимся узорам.
    this.search(a, b, 4, f.d[4], this.temporal ? f.prev : null, 4, 1, 0.04);
    this.search(a, b, 3, f.d[3], f.d[4], 2, 1, 0.06);
    for (let i = 2; i >= 0; i--) {
      const L = a.lum[i];
      const scale = this.W / L.w;
      const init = f.d[i + 1];
      // участки
      this.pass(pp, f.p[i]);
      this.bindTex(0, L.tex, pp.u.uI0);
      this.bindTex(1, b.lum[i].tex, pp.u.uI1);
      this.bindTex(2, (init || f.d[i === 0 ? 1 : 0]).tex, pp.u.uInit);
      gl.uniform1i(pp.u.uHasInit, init ? 1 : 0);
      gl.uniform2f(pp.u.uSize, L.w, L.h);
      gl.uniform1f(pp.u.uScale, scale);
      gl.uniform1i(pp.u.uStride, this.disStride);
      gl.uniform1i(pp.u.uIters, i === 0 ? 12 : 16);
      gl.uniform1f(pp.u.uMinEig, this.minEig);
      gl.uniform1i(pp.u.uProp, 0);
      this.bindTex(3, f.q[i].tex, pp.u.uCand);
      this.draw();
      // второй проход: распространение от соседей + доуточнение
      this.pass(pp, f.q[i]);
      this.bindTex(3, f.p[i].tex, pp.u.uCand);
      gl.uniform1i(pp.u.uProp, 1);
      gl.uniform1i(pp.u.uIters, 6);
      this.draw();
      // плотное поле
      this.pass(pd, f.d[i]);
      this.bindTex(0, L.tex, pd.u.uI0);
      this.bindTex(1, b.lum[i].tex, pd.u.uI1);
      this.bindTex(2, f.q[i].tex, pd.u.uPatch);
      this.bindTex(3, init.tex, pd.u.uInit);
      gl.uniform1i(pd.u.uHasInit, init ? 1 : 0);
      gl.uniform2f(pd.u.uSize, L.w, L.h);
      gl.uniform1f(pd.u.uScale, scale);
      gl.uniform1i(pd.u.uStride, this.disStride);
      this.draw();
    }
    // доводка: два прохода сглаживания с учётом краёв
    const pr = this.p.refine;
    const L0 = a.lum[0];
    for (let k = 0; k < 2; k++) {
      const src = k === 0 ? f.d[0] : f.tmp;
      const dst = k === 0 ? f.tmp : f.d[0];
      this.pass(pr, dst);
      this.bindTex(0, src.tex, pr.u.uFlow);
      this.bindTex(1, L0.tex, pr.u.uI0);
      this.bindTex(2, b.lum[0].tex, pr.u.uI1);
      gl.uniform2f(pr.u.uSize, L0.w, L0.h);
      gl.uniform1f(pr.u.uScale, this.W / L0.w);
      this.draw();
    }
    // стабильность во времени
    const pt = this.p.temporal;
    this.pass(pt, f.st);
    this.bindTex(0, f.d[0].tex, pt.u.uFlow);
    this.bindTex(1, f.prev.tex, pt.u.uPrevFlow);
    gl.uniform2f(pt.u.uSize, L0.w, L0.h);
    gl.uniform2f(pt.u.uFull, this.W, this.H);
    gl.uniform1f(pt.u.uSign, sign);
    gl.uniform1i(pt.u.uHasPrev, this.temporal ? 1 : 0);
    this.draw();
  }

  computeFlow(prev, cur) {
    this.flowDir(prev, cur, this.fw, -1);
    this.flowDir(cur, prev, this.bw, 1);
    // карта видимости и её сглаживание
    const gl = this.gl;
    const pv = this.p.vis;
    this.pass(pv, this.vis);
    this.bindTex(0, this.fw.st.tex, pv.u.uF);
    this.bindTex(1, this.bw.st.tex, pv.u.uB);
    gl.uniform2f(pv.u.uSize, this.vis.w, this.vis.h);
    gl.uniform2f(pv.u.uFull, this.W, this.H);
    this.draw();
    const pb = this.p.blur;
    this.pass(pb, this.visB);
    this.bindTex(0, this.vis.tex, pb.u.uSrc);
    this.draw();
    this.lastPrev = prev;
    this.lastCur = cur;
    this.temporal = true;
  }


  output(prev, cur, t, copy) {
    const gl = this.gl;
    const p = this.p.out;
    this.pass(p, null);
    this.bindTex(0, prev.rgb.tex, p.u.uPrev);
    this.bindTex(1, (cur || prev).rgb.tex, p.u.uCur);
    this.bindTex(2, this.fw.st.tex, p.u.uF);
    this.bindTex(3, this.bw.st.tex, p.u.uB);
    this.bindTex(4, this.visB.tex, p.u.uVis);
    this.bindTex(5, (this.lastPrev || prev).lum[0].tex, p.u.uG0);
    this.bindTex(6, (this.lastCur || cur || prev).lum[0].tex, p.u.uG1);
    gl.uniform1f(p.u.uT, t);
    gl.uniform2f(p.u.uSize, this.W, this.H);
    gl.uniform1i(p.u.uMode, copy ? 1 : 0);
    gl.uniform1f(p.u.uFallback, this.fallback);
    gl.uniform1f(p.u.uBorder, this.border);
    gl.uniform1i(p.u.uHyps, this.hyps);
    gl.uniform1f(p.u.uEdgeR, this.edgeR);
    gl.uniform1f(p.u.uSharpW, this.sharpW);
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
        if (!this.flowOk) { this.temporal = false; this.hitch.cut++; }
        if (this.flowOk) this.computeFlow(S[this.prevI], S[this.curI]);
        this.output(S[this.prevI], null, 0, true);
        this.tNew = now;
        this.lastT = 0;
      } else if (this.cadence <= 1) {
        this.output(S[this.curI], null, 0, true);
      } else {
        this.flowOk = coarse < CUT_T;
        if (!this.flowOk) { this.temporal = false; this.hitch.cut++; }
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
        if (k === this.cadence) this.hitch.late++;
        if (k > Math.max(6, this.cadence * 3)) {
          this.hitch.reset++;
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
    const spent = performance.now() - t0;
    if (spent > 16) this.hitch.slow++;
    this.stats.gpuMs += (spent - this.stats.gpuMs) * 0.1;
    // Счётчики рывков показываем за последние 10 секунд
    if (!this.hitchT0) this.hitchT0 = now;
    if (now - this.hitchT0 >= 10000) { this.hitchShow = { ...this.hitch }; this.hitch = { late: 0, reset: 0, cut: 0, slow: 0 }; this.hitchT0 = now; }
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
