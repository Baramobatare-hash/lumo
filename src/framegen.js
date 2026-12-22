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
const HW_WAIT_MS = 10;
const HW_DELAY_MAX = 16;     // на сколько мс можно сдвинуть показ, чтобы ответ NVIDIA успевал к первому промежуточному кадру
const HW_SILENT_MS = 1500;   // модуль NVIDIA молчит дольше — перезапускаем
const PAUSE_MS = 10000;      // пауза генерации, если видеокарта не успевает; потом включаемся снова
const HARD_RESET = 60;       // столько кадров карты без «новых» — забываем всё, что выучили
const STALL_MS = 150;       // дольше без нового кадра на экране — показываем живое видео       // сколько можно подождать ответ NVIDIA для промежуточного кадра, прежде чем считать самим
const CUT_T = 28;          // выше — возможная смена сцены (средняя разница яркости на уровне 1/32)
const CUT_HIST = 0.6;      // …и только если заметно поменялась гистограмма яркости: при резком повороте камеры она почти та же
const CUT_HARD = 70;       // такая разница — смена сцены в любом случае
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
  o = vec4(min(d * 16.0, 1.0), min(d * 2.0, 1.0), texelFetch(uA, q, 0).r, texelFetch(uB, q, 0).r);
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

// Упаковка яркости (половинное разрешение) по 4 пикселя в один RGBA — для отправки в модуль NVIDIA
const FS_PACK = HEAD + `
uniform sampler2D uSrc;
void main() {
  ivec2 q = ivec2(gl_FragCoord.xy);
  int x = q.x * 4;
  o = vec4(texelFetch(uSrc, ivec2(x, q.y), 0).r, texelFetch(uSrc, ivec2(x + 1, q.y), 0).r,
           texelFetch(uSrc, ivec2(x + 2, q.y), 0).r, texelFetch(uSrc, ivec2(x + 3, q.y), 0).r);
}`;

// Растягивание грубого поля движения (от NVIDIA) до размера рабочего поля, билинейно
const FS_UPS = HEAD + `
uniform sampler2D uSrc;
uniform vec2 uSize;
void main() {
  o = vec4(texture(uSrc, gl_FragCoord.xy / uSize).xy, 0.0, 1.0);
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
uniform float uStill;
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
  float t = uT;             // больше 1 — продолжаем движение за последний настоящий кадр
  float tm = min(t, 1.0);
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
    o = vec4(mix(p0, p1, tm), 1.0);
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
  // Вариант «здесь ничего не двигается»: меню, карта, телефон и другой интерфейс поверх движущейся игры.
  // Если кадры на месте совпадают лучше, чем со сдвигом, пиксель не двигаем — иначе интерфейс «едет» вместе с игрой.
  {
    float e = 0.0;
    for (int k = 0; k < 5; k++) e += length(texture(uPrev, uv + offs[k] * px).rgb - texture(uCur, uv + offs[k] * px).rgb);
    e /= 5.0;
    float w = exp(-(e + uStill) * uSharpW) + 1e-6;
    acc += mix(p0, p1, tm) * w; wsum += w;
  }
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
      float wa = (1.0 - tm) * (texture(uVis, ua).x + 0.02);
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
    this.lead = 0;         // на какую долю интервала показ опережает обычный (режим «быстрый отклик»)
    this.still = -0.05;    // небольшое преимущество варианту «на месте»: интерфейс не «едет», меньше рывков на текстурах
    this.border = 32;      // ширина полосы у краёв кадра (px), где движение берём из глубины кадра
    this.hyps = 3;
    this.edgeR = 8;
    this.sharpW = 30;
    this.minEig = 0.002; // ниже — чаще показываем настоящий кадр вместо сомнительного дорисованного
    this.raf = 0;
    this.rafTick = this.rafTick.bind(this);
    // Аппаратный расчёт движения NVIDIA (модуль LumoFlow). Если не отвечает вовремя — считаем сами.
    this.hw = { want: false, state: 'off', api: null, gpu: '', err: '', perf: 5 /* лучшее качество: ~8 мс на RTX 3050 */, id: 0, pairId: 0, inflight: 0,
      seq: -1, newSeq: 0, ms: 0, used: 0, late: 0, usedShow: null, listening: false,
      delay: 8, lastReply: 0, startedAt: 0, restarts: 0, retryTimer: 0 };
    this.flowReady = false;
    this.pendingOut = null;
    this.waitTimer = 0;
    this.stalled = false;
    this.lastOut = 0;
    this.lastRaf = 0;
    this.errTimes = []; this.pauses = [];
  }

  /** Включить/выключить расчёт движения на видеокарте NVIDIA. api — window.api.flow из preload. */
  setHw(on, api) {
    const hw = this.hw;
    hw.want = !!on && !!api;
    if (api) hw.api = api;
    if (hw.api && !hw.listening) { hw.listening = true; hw.api.onMsg((m) => this.onHwMsg(m)); }
    if (hw.want && (hw.state === 'off' || hw.state === 'failed')) {
      clearTimeout(hw.retryTimer); hw.restarts = 0;
      this.startHw();
    } else if (!hw.want && hw.state !== 'off') {
      clearTimeout(hw.retryTimer);
      hw.state = 'off';
      if (hw.api) hw.api.stop();
    }
  }

  startHw() {
    const hw = this.hw;
    hw.state = 'starting'; hw.err = ''; hw.seq = -1; hw.inflight = 0; hw.pairId = 0;
      hw.api.start().then((r) => {
        if (!r || !r.ok) { hw.state = 'failed'; hw.err = (r && r.error) || 'не запустился'; }
      }).catch((e) => { hw.state = 'failed'; hw.err = String(e && e.message || e); });
  }

  /** Модуль NVIDIA сломался или замолчал: считаем сами, а его через паузу запускаем заново */
  hwFail(why) {
    const hw = this.hw;
    const worked = hw.state === 'on';
    if (hw.state === 'failed' || hw.state === 'off') return;
    hw.err = why; hw.state = 'failed'; hw.inflight = 0; hw.seq = -1; hw.pairId = 0; hw.msg = null;
    console.warn('[framegen] NVIDIA:', why);
    // Не запустился ни разу (нет драйвера или подходящей видеокарты) — повторять незачем
    if (!worked || !hw.want || hw.restarts >= 5) return;
    const wait = 1000 * 2 ** hw.restarts++;
    clearTimeout(hw.retryTimer);
    hw.retryTimer = setTimeout(async () => {
      if (!hw.want || hw.state !== 'failed') return;
      try { await hw.api.stop(); } catch { /* уже закрыт */ }
      if (hw.want && hw.state === 'failed') this.startHw();
    }, wait);
  }

  hwActive() {
    return this.hw.want && (this.hw.state === 'on' || this.hw.state === 'starting') && this.hwFit;
  }

  onHwMsg(m) {
    const hw = this.hw;
    if (!m) return;
    if (m.kind === 1) { hw.gpu = m.text; if (hw.want) { hw.state = 'on'; hw.startedAt = hw.lastReply = performance.now(); } return; }
    if (m.kind === 2) {
      // Ошибка модуля: дальше считаем движение сами, как раньше
      this.hwFail(m.text || 'ошибка');
      return;
    }
    hw.inflight = Math.max(0, hw.inflight - 1);
    hw.lastReply = performance.now();
    if (hw.restarts && hw.lastReply - hw.startedAt > 60000) hw.restarts = 0;
    if (m.kind !== 0) return;
    hw.ms += (m.ms - hw.ms) * 0.2;
    if (m.id === hw.pairId) {
      // Через сколько после нового кадра приходит ответ: на столько сдвигаем показ (растёт быстро, спадает медленно)
      const lag = Math.min(HW_DELAY_MAX, Math.max(0, hw.lastReply - this.tNew + 1));
      hw.delay += (lag - hw.delay) * (lag > hw.delay ? 0.3 : 0.03);
    }
    // Ответ для текущей пары, которую ещё не посчитали сами — берём
    if (m.id !== hw.pairId || this.flowReady || !this.enabled || !this.gl || !this.sets) return;
    // Прошлая пара ещё на экране — применим ответ, когда дойдёт очередь новой
    if (this.old && this.old.ok && this.rafAlive()) { hw.msg = m; return; }
    try {
      this.applyHwFlow(m);
      hw.used++;
      if (this.pendingOut && this.pendingOut.pairId === m.id) this.flushPending(false);
    } catch (e) { console.error('[framegen]', e); }
  }

  /** Показать отложенный промежуточный кадр (ответ NVIDIA пришёл или ждать больше нельзя) */
  flushPending(timeout) {
    const po = this.pendingOut;
    this.pendingOut = null;
    clearTimeout(this.waitTimer);
    if (!po || !this.enabled || !this.gl || !this.sets) return;
    try {
      if (timeout) this.ensureFlow(false);
      if (this.flowReady) this.output(this.sets[this.prevI], this.sets[this.curI], po.t, false);
    } catch (e) { console.error('[framegen]', e); }
  }

  /** Отправить новый кадр в модуль NVIDIA. Возвращает true, если для пары (прошлый→новый) ждём ответ. */
  sendHw(set, pairWanted) {
    const hw = this.hw;
    const gl = this.gl;
    const L = set.lum[0];
    hw.pairId = 0;
    // Модуль не отвечает — не копим кадры в памяти; молчит долго — перезапускаем
    if (hw.inflight > 0 && performance.now() - hw.lastReply > HW_SILENT_MS) { this.hwFail('модуль не отвечает'); return false; }
    if (hw.inflight >= 3) return false;
    const pp = this.p.pack;
    this.pass(pp, this.packT);
    this.bindTex(0, L.tex, pp.u.uSrc);
    this.draw();
    const seq = hw.newSeq;
    // Модуль помнит прошлый кадр сам; если какой-то кадр ему не отправили — пусть начнёт заново
    const continuous = hw.seq === seq - 1;
    const flags = (continuous ? 0 : 2) | (pairWanted ? 0 : 1);
    hw.id = (hw.id + 1) >>> 0 || 1;
    // Кадр забираем с видеокарты без ожидания (буфер + метка готовности): под нагрузкой в тяжёлой сцене
    // синхронное чтение останавливало бы всю программу, пока видеокарта не доделает очередь работы
    if (!hw.inflight) hw.lastReply = performance.now(); // отсчёт молчания — от первого неотвеченного кадра
    if (!this.readAsync(this.packT, { id: hw.id, w: L.w, h: L.h, perf: hw.perf, flags })) return false;
    hw.inflight++;
    hw.seq = seq;
    const waiting = continuous && pairWanted;
    hw.pairId = waiting ? hw.id : 0;
    return waiting;
  }

  readAsync(target, msg) {
    const gl = this.gl;
    const size = target.w * target.h * 4;
    if (!this.pbos) this.pbos = [];
    let pb = this.pbos.find((b) => !b.busy && b.size === size);
    if (!pb) {
      // Буферы старого размера больше не нужны
      this.pbos = this.pbos.filter((b) => { if (b.busy || b.size === size) return true; gl.deleteBuffer(b.buf); return false; });
      if (this.pbos.length >= 4) return false; // видеокарта не отдала прошлые кадры — этот пропускаем
      pb = { buf: gl.createBuffer(), size, busy: false };
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, pb.buf);
      gl.bufferData(gl.PIXEL_PACK_BUFFER, size, gl.STREAM_READ);
      this.pbos.push(pb);
    }
    pb.busy = true;
    gl.bindFramebuffer(gl.FRAMEBUFFER, target.fbo);
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, pb.buf);
    gl.readPixels(0, 0, target.w, target.h, gl.RGBA, gl.UNSIGNED_BYTE, 0);
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
    const sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
    gl.flush();
    if (!this.readQ) this.readQ = [];
    this.readQ.push({ pb, sync, msg, t: performance.now() });
    if (this.readQ.length === 1) setTimeout(() => this.pollReads(), 0);
    return true;
  }

  /** Отправляем готовые кадры строго по порядку */
  pollReads() {
    const gl = this.gl;
    const q = this.readQ;
    while (q && q.length) {
      const r = q[0];
      if (!gl) { q.length = 0; return; }
      const st = gl.clientWaitSync(r.sync, 0, 0);
      // Слишком долго (видеокарта занята) — всё равно дочитываем, чтобы модуль не потерял нить
      if (st === gl.TIMEOUT_EXPIRED && performance.now() - r.t < 30) { setTimeout(() => this.pollReads(), 1); return; }
      q.shift();
      gl.deleteSync(r.sync);
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, r.pb.buf);
      const buf = this.packBuf && this.packBuf.length === r.pb.size ? this.packBuf : new Uint8Array(r.pb.size);
      gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, buf);
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
      r.pb.busy = false;
      if (this.hw.want && this.hw.state === 'on') this.hw.api.frame({ ...r.msg, data: buf });
    }
  }

  applyHwFlow(m) {
    const gl = this.gl;
    const L = this.sets[this.prevI].lum[0];
    if (m.ow !== this.hwT.w || m.oh !== this.hwT.h) return;
    const n = m.ow * m.oh;
    const raw = m.data.byteOffset % 2 ? m.data.slice() : m.data;
    if (raw.byteLength < n * 8) return;
    const i16 = new Int16Array(raw.buffer, raw.byteOffset, n * 4);
    const F = this.hwF;
    // S10.5 в пикселях 1/2 кадра → пиксели полного кадра (×2 / 32)
    for (const [D, off] of [[this.fw, 0], [this.bw, n * 2]]) {
      for (let k = 0; k < n; k++) { F[k * 4] = i16[off + k * 2] / 16; F[k * 4 + 1] = i16[off + k * 2 + 1] / 16; }
      gl.bindTexture(gl.TEXTURE_2D, this.hwT.tex);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, m.ow, m.oh, gl.RGBA, gl.FLOAT, F);
      const pu = this.p.ups;
      this.pass(pu, D.st);
      this.bindTex(0, this.hwT.tex, pu.u.uSrc);
      gl.uniform2f(pu.u.uSize, L.w, L.h);
      this.draw();
    }
    this.finishFlow(this.sets[this.prevI], this.sets[this.curI]);
    this.flowReady = true;
  }

  /** Движение для текущей пары готово? Если ответ NVIDIA не успел — считаем сами прямо сейчас. */
  ensureFlow(canWait) {
    if (this.flowReady) return true;
    const m = this.hw.msg;
    this.hw.msg = null;
    if (m && m.id === this.hw.pairId) {
      this.applyHwFlow(m);
      if (this.flowReady) { this.hw.used++; return true; }
    }
    if (canWait && this.hw.pairId && this.hwActive()) return false;
    if (this.hw.pairId) {
      this.hw.late++; this.hw.pairId = 0;
      // Ответ NVIDIA опоздал (обычно — видеокарта занята в тяжёлой сцене). Тяжёлый расчёт сейчас только
      // добавил бы нагрузки и рывков — берём движение прошлой пары: при плавном движении камеры оно почти то же.
      if (this.temporal) { this.flowReady = true; return true; }
    }
    this.computeFlow(this.sets[this.prevI], this.sets[this.curI]);
    this.flowReady = true;
    return true;
  }

  reset() {
    this.freeAll(); // иначе текстуры прошлого запуска остаются в видеопамяти
    this.W = 0; this.H = 0;
    this.sets = null;
    this.lateShown = false; if (this.hw) this.hw.msg = null;
    this.old = null; this.lastPrev = null; this.lastCur = null; this.temporal = false;
    this.lastPresented = 0; this.frameMsS = 1000 / 60; this.frameN = 0; this.pausedUntil = 0; this.slowFrames = 0;
    if (this.stats) this.stats.gpuMs = 0;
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
    if (this.hw) { this.hw.seq = -1; this.hw.pairId = 0; }
    this.lastOut = 0;
    if (this.stalled && this.canvas) { this.stalled = false; if (this.enabled) this.canvas.classList.add('on'); }
    this.flowReady = false;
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
    this.wantBack = false;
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
      clearTimeout(this.waitTimer); this.pendingOut = null;
      this.freeAll(); // выключено — видеопамять не держим
    }
    return true;
  }

  hudText() {
    if (!this.enabled) return '';
    const cap = Math.round(this.stats.capFps);
    if (this.pausedUntil) return 'ген. кадров: пауза, видеокарта занята — включится сама';
    if (this.mode === 'interp') {
      const src = Math.round(this.stats.srcFps);
      const h = this.hitchShow;
      const hs = h ? ` · за 10 с: опозд ${h.late} · сброс ${h.reset} · сцена ${h.cut} · медл ${h.slow}${h.stall ? ` · застой ${h.stall}` : ''}` : '';
      const hw = this.hw;
      let nv = '';
      if (hw.want && hw.state === 'failed') nv = ' · NVIDIA: выкл (' + hw.err + ')';
      else if (hw.want && hw.state === 'on' && hw.usedShow) {
        const u = hw.usedShow; const all = u.used + u.late;
        nv = ` · NVIDIA ${hw.ms.toFixed(1)} мс, вовремя ${all ? Math.round(u.used * 100 / all) : 100}%`;
      } else if (hw.want && hw.state !== 'off') nv = ' · NVIDIA: запуск';
      return `ген. кадров ${src}→${Math.round(this.stats.outFps)} · +${this.delayMs()} мс · GPU ${this.stats.gpuMs.toFixed(1)} мс${nv}${hs}`;
    }
    if (this.mode === 'pass') {
      return `ген. кадров: повторов нет, игра в полной частоте захвата ${cap} fps (Δ ${this.diffInfo()})`;
    }
    return 'ген. кадров: ждём картинку';
  }

  /* ---------- WebGL ---------- */

  /** Драйвер сбросил видеокарту: ждём, пока она вернётся, и включаемся снова сами */
  bindContextEvents() {
    if (this.ctxBound) return;
    this.ctxBound = true;
    this.canvas.addEventListener('webglcontextlost', (e) => {
      e.preventDefault();
      const was = this.enabled;
      this.gl = null; this.sets = null; this.pbos = []; this.readQ = [];
      this.hw.inflight = 0; this.hw.seq = -1; this.hw.pairId = 0;
      this.failed = 'видеокарта сбросила WebGL';
      this.setEnabled(false);
      this.wantBack = was;
      clearTimeout(this.lostTimer);
      this.lostTimer = setTimeout(() => {
        if (this.wantBack) { this.wantBack = false; if (this.onError) this.onError(this.failed); }
      }, 15000);
    });
    this.canvas.addEventListener('webglcontextrestored', () => {
      clearTimeout(this.lostTimer);
      this.failed = '';
      const back = this.wantBack;
      this.wantBack = false;
      if (back) this.setEnabled(true);
    });
  }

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
        pack: this.program(FS_PACK),
        ups: this.program(FS_UPS),
        out: this.program(FS_OUT),
      };
      this.readBuf = null;
      this.bindContextEvents();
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
    // Для модуля NVIDIA: упакованная яркость 1/2 кадра (ширина должна делиться на 4)
    const [hw2, hh2] = lv[0];
    this.hwFit = hw2 % 4 === 0 && hw2 <= 4096 && hh2 <= 4096;
    if (this.hwFit) {
      this.packT = this.target(hw2 / 4, hh2, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, gl.NEAREST);
      this.flow.pack = this.packT;
      this.packBuf = new Uint8Array(hw2 * hh2);
      // ответ NVIDIA приходит с сеткой 2 — грубое поле
      const gw = Math.ceil(hw2 / 2), gh = Math.ceil(hh2 / 2);
      this.hwF = new Float32Array(gw * gh * 4);
      this.hwT = this.target(gw, gh, gl.RGBA16F, gl.RGBA, gl.HALF_FLOAT, gl.LINEAR);
      this.flow.hwT = this.hwT;
    }
    this.hw.seq = -1; this.hw.newSeq = 0;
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
    if (!this.lh || this.lh.length !== 32) this.lh = new Float64Array(32);
    const lh = this.lh; lh.fill(0);
    for (let i = 0; i < px.length; i += 4) { hist[px[i]]++; coarse += px[i + 1]; lh[px[i + 2] >> 4]++; lh[16 + (px[i + 3] >> 4)]++; }
    // Насколько поменялась гистограмма яркости (0 — та же, 2 — совсем другая)
    let hd = 0;
    for (let k = 0; k < 16; k++) hd += Math.abs(lh[k] - lh[16 + k]);
    this.histDist = hd / n;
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
    this.finishFlow(prev, cur);
  }

  /** Карта видимости по готовому движению в обе стороны */
  finishFlow(prev, cur) {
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
    gl.uniform1f(p.u.uStill, this.still);
    gl.uniform1i(p.u.uHyps, this.hyps);
    gl.uniform1f(p.u.uEdgeR, this.edgeR);
    gl.uniform1f(p.u.uSharpW, this.sharpW);
    this.draw();
    this.outCount++;
    this.lastOut = performance.now();
    if (this.stalled) { this.stalled = false; this.canvas.classList.add('on'); }
  }

  /* ---------- Каждый кадр с карты ---------- */

  loop() {
    if (!this.enabled) return;
    this.vfc = this.video.requestVideoFrameCallback((now, meta) => {
      try {
        if (this.pausedUntil) {
          if (performance.now() < this.pausedUntil) { this.loop(); return; }
          this.reset();
          this.canvas.classList.add('on');
        }
        this.onFrame(now, meta);
      } catch (e) {
        console.error('[framegen]', e);
        if (!this.recover(e)) return;
      }
      this.loop();
    });
  }

  /** Ошибка в обработке кадра. Разовую переживаем, частые — пауза, и только если паузы не помогают — выключаемся */
  recover(e) {
    const t = performance.now();
    this.errTimes = this.errTimes.filter((x) => t - x < 10000);
    this.errTimes.push(t);
    if (this.errTimes.length < 5) {
      if (this.gl) this.reset();
      return true;
    }
    this.errTimes = [];
    return this.pause(e.message || String(e));
  }

  /** Показываем живое видео и пробуем снова через PAUSE_MS */
  pause(why) {
    const t = performance.now();
    this.pauses = this.pauses.filter((x) => t - x < 180000);
    this.pauses.push(t);
    if (this.pauses.length > 3) {
      this.pauses = [];
      this.failed = why;
      this.setEnabled(false);
      if (this.onError) this.onError(why);
      return false;
    }
    this.pausedUntil = t + PAUSE_MS;
    this.canvas.classList.remove('on');
    this.setMode('pass');
    return true;
  }

  onFrame(now, meta) {
    const v = this.video;
    const W = v.videoWidth; const H = v.videoHeight;
    if (!W || !H || !this.gl) return;
    const t0 = performance.now();
    if (W !== this.W || H !== this.H || !this.sets) this.alloc(W, H);

    if (this.lastNow) {
      // Кадры карты, которые мы не увидели (программа была занята): учитываем, иначе сбивается ритм
      const pf = (meta && meta.presentedFrames) || 0;
      const missed = pf && this.lastPresented ? Math.min(5, Math.max(0, pf - this.lastPresented - 1)) : 0;
      const dt = (now - this.lastNow) / (missed + 1);
      if (dt > 2 && dt < 100) {
        this.frameMs += (dt - this.frameMs) * 0.05;
        // Для часов показа нужна оценка поспокойнее
        this.frameMsS += (dt - this.frameMsS) * (this.frameN++ < 60 ? 0.05 : 0.01);
        if (Math.abs(this.frameMsS - this.frameMs) > this.frameMs * 0.2) this.frameMsS = this.frameMs;
      }
      this.sinceNew += missed;
    }
    this.lastPresented = (meta && meta.presentedFrames) || 0;
    this.lastNow = now;
    this.old = null; // сейчас перезапишем самый старый кадр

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
    // Карта сама отдаёт ~30 fps: настоящих повторов нет, каждый кадр новый — даже если в кадре почти ничего не меняется
    // (иначе в спокойной сцене картинка застывает, пока не начнёшь двигаться)
    const slowCap = this.frameMs > (this.timeMode ? SLOW_CAPTURE_MS - 3 : SLOW_CAPTURE_MS);
    if (slowCap && this.cadence > 1) { this.cadence = 1; this.gaps = []; }
    const isNew = fine > dupT || slowCap;
    // Шум учим только по явным повторам и с потолком — иначе порог «разгоняется» и картинка замирает
    if (!isNew && fine < DUP_MIN * 2) this.noise = Math.min(NOISE_MAX, this.noise + (fine - this.noise) * 0.05);
    // Карта сама отдаёт ~30 fps — повторов не будет, дорисовываем между кадрами по частоте монитора
    this.timeMode = slowCap;

    if (isNew) {
      const oldOk = this.flowReady && this.flowOk && !this.lateShown;
      this.lateShown = false;
      this.hw.msg = null;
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
      // Прошлая пара ещё цела до следующего кадра карты — доигрываем её, пока NVIDIA считает новую
      this.old = { a: oldPrev, b: this.prevI, ok: oldOk, t: this.lastT };
      this.hasPrev = true;
      this.newCount++;
      this.hw.newSeq++;
      this.flowReady = false;
      this.pendingOut = null; clearTimeout(this.waitTimer);
      this.hw.pairId = 0;

      if (this.cadence <= 1 && this.timeMode) {
        this.flowOk = !this.isCut(coarse);
        if (!this.flowOk) { this.temporal = false; this.hitch.cut++; }
        this.startFlow(S[this.curI]);
        // Если кадры рисуются по экрану (rafTick), настоящий кадр он и покажет в свой момент;
        // нарисуй мы его здесь — затёрли бы промежуточный кадр, который ещё не успел показаться
        if (!this.rafAlive(now)) this.output(S[this.prevI], null, 0, true);
        this.tNew = this.nextClock(now);
        this.lastT = this.rafAlive(now) ? -1 : 0;
      } else if (this.cadence <= 1) {
        this.output(S[this.curI], null, 0, true);
      } else {
        this.flowOk = !this.isCut(coarse);
        if (!this.flowOk) { this.temporal = false; this.hitch.cut++; }
        this.startFlow(S[this.curI]);
        // Если кадры рисуются по экрану (rafTick), настоящий кадр он и покажет в свой момент;
        // нарисуй мы его здесь — затёрли бы промежуточный кадр, который ещё не успел показаться
        if (!this.rafAlive(now)) this.output(S[this.prevI], null, 0, true);
        this.tNew = this.nextClock(now);
        this.lastT = this.rafAlive(now) ? -1 : 0;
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
        if (this.rafAlive(now)) {
          // Промежуточные кадры рисует rafTick с частотой монитора (100 Гц → 3 кадра между настоящими)
        } else if (this.flowOk && !this.flowReady && this.hw.pairId && this.hwActive()) {
          // Ответ NVIDIA вот-вот придёт: покажем промежуточный кадр, как только он будет (или через HW_WAIT_MS)
          this.pendingOut = { t, pairId: this.hw.pairId };
          clearTimeout(this.waitTimer);
          this.waitTimer = setTimeout(() => this.flushPending(true), HW_WAIT_MS);
        } else if (this.flowOk && this.ensureFlow(false)) this.output(S[this.prevI], S[this.curI], t, false);
        else this.output(t < 0.5 ? S[this.prevI] : S[this.curI], null, 0, true);
      } else {
        // Новый кадр запаздывает. Показываем то, что пришло с карты, а не застывший кадр:
        // если это и правда повтор, картинка та же; если мы ошиблись — изображение не замрёт.
        this.output(inc, null, 0, true);
        this.lateShown = true; // новый кадр уже на экране — конец прошлой пары больше не доигрываем
        if (k === this.cadence) this.hitch.late++;
        // Игра замерла ненадолго (меню, стоишь на месте) — ритм помним, чтобы сразу продолжить без рывка
        if (k >= HARD_RESET) {
          this.sinceNew = 0;
          this.hitch.reset++;
          // Долго нет «новых» кадров — сбрасываем всё, что выучили, и начинаем заново без задержки
          this.gaps = []; this.diffs = []; this.noise = 0; this.cadence = 1; this.temporal = false;
        }
      }
    }
    this.tick(t0, now);
  }

  /** Время между настоящими кадрами игры */
  period() {
    return this.timeMode ? this.frameMsS : this.cadence * this.frameMsS;
  }

  /** Ровные часы показа: приход кадров дрожит на ±кадр монитора, поэтому время пары берём сглаженное */
  nextClock(now) {
    const P = this.period();
    const err = now - (this.tNew + P);
    if (!this.tNew || Math.abs(err) > P * 0.45) return now;
    return this.tNew + P + err * 0.12;
  }

  /** Дорисовка по частоте монитора */
  rafTick(now) {
    this.raf = 0;
    if (!this.enabled) return;
    this.raf = requestAnimationFrame(this.rafTick);
    if (this.pausedUntil) return;
    // Страховка: дорисованная картинка давно не обновлялась — показываем живое видео с карты, а не застывший кадр
    if (this.hasCur && !this.stalled && this.lastOut && performance.now() - this.lastOut > STALL_MS) {
      this.stalled = true;
      this.hitch.stall = (this.hitch.stall || 0) + 1;
      this.canvas.classList.remove('on');
    }
    this.lastRaf = performance.now();
    const paced = this.timeMode || (this.cadence >= 2 && this.sinceNew < this.cadence);
    if (!paced || !this.hasPrev || !this.sets || !this.gl) return;
    const S = this.sets;
    const P = this.period();
    const hwOn = this.hwActive() && this.hw.state === 'on';
    let t = (now - this.tNew - (hwOn ? this.hw.delay : 0)) / P;
    try {
      if (t < 0 && this.old && this.old.ok && !this.flowReady) {
        // Движение новой пары ещё считается — доигрываем конец прошлой
        const o = 1 + t + this.lead;
        if (o > 0.08 && (o < 0.98 || this.lead) && o > this.old.t + 0.04) { this.output(S[this.old.a], S[this.old.b], o, false); return; }
      }
      if (this.lead) t = Math.min(t + this.lead, 1 + this.lead);
      // Каждый кадр экрана показывает картинку ровно для своего момента времени, включая настоящий кадр (t≈0)
      if (t >= (this.lead ? 1.001 + this.lead : 0.98) || Math.max(t, 0) - this.lastT < 0.04) return;
      if (!this.flowOk) {
        // Смена сцены: дорисовывать нечего, показываем ближайший настоящий кадр
        this.output(t < 0.5 ? S[this.prevI] : S[this.curI], null, 0, true);
        this.lastT = t < 0.5 ? 0 : 0.97;
        return;
      }
      // Ответ NVIDIA ещё не пришёл — до середины интервала ждём его, показывая настоящий кадр
      if (t < 0.08 || !this.ensureFlow(this.lead ? t - this.lead < 0.02 : t < 0.5)) {
        if (this.lead) return; // показ уже ушёл вперёд — назад не отматываем
        if (this.lastT !== 0) { this.output(S[this.prevI], null, 0, true); this.lastT = 0; this.old = null; }
        return;
      }
      this.output(S[this.prevI], S[this.curI], t, false);
      this.lastT = t;
    } catch (e) { console.error('[framegen]', e); }
  }

  /** Работает ли отрисовка по кадрам монитора (окно видно и не приторможено) */
  rafAlive(now) {
    return this.lastRaf > 0 && performance.now() - this.lastRaf < 50;
  }

  /** Новый кадр пришёл: движение для пары (прошлый→новый) — в модуль NVIDIA или посчитаем сами при выводе */
  startFlow(cur) {
    if (this.hwActive() && this.hw.state === 'on') {
      try { this.sendHw(cur, this.flowOk); } catch (e) { console.error('[framegen]', e); this.hw.pairId = 0; }
    }
    // Без модуля NVIDIA считаем сразу, как раньше (меньше работы в момент вывода промежуточного кадра)
    if (this.flowOk && !this.hw.pairId) this.ensureFlow(false);
  }

  /** Смена сцены: картинка сменилась целиком, а не просто камера резко повернулась */
  isCut(coarse) {
    return coarse > CUT_HARD || (coarse > CUT_T && this.histDist > CUT_HIST);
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
    if (now - this.hitchT0 >= 10000) { this.hw.usedShow = { used: this.hw.used, late: this.hw.late }; this.hw.used = 0; this.hw.late = 0; this.hitchShow = { ...this.hitch }; this.hitch = { late: 0, reset: 0, cut: 0, slow: 0 }; this.hitchT0 = now; }
    // Видеокарта не успевает — лучше выключить генерацию, чем подвесить картинку
    if (this.stats.gpuMs > SLOW_GPU_MS && !this.noGuard) {
      this.slowFrames = (this.slowFrames || 0) + 1;
      if (this.slowFrames > 120) {
        this.slowFrames = 0;
        this.pause(`видеокарта не успевает (${Math.round(this.stats.gpuMs)} мс на кадр) — попробуй режим захвата 720p или 1080p`);
        return;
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

  delayMs() {
    return Math.round(this.period() * (1 - this.lead) + (this.hwActive() && this.hw.state === 'on' ? 10 : 0));
  }

  setMode(m, now) {
    this.mode = m;
    const delay = m === 'interp' ? this.delayMs() : 0;
    const same = this.reported.mode === m && Math.abs(this.reported.delay - delay) < 6;
    if (same) { clearTimeout(this.modeTimer); this.modeTimer = 0; return; }
    if (this.modeTimer && !now) return;
    clearTimeout(this.modeTimer);
    const fire = () => {
      this.modeTimer = 0;
      const d = this.mode === 'interp' ? this.delayMs() : 0;
      this.reported = { mode: this.mode, delay: d };
      this.listeners.forEach((fn) => fn(this.mode, d));
    };
    if (now) fire();
    else this.modeTimer = setTimeout(fire, delay < this.reported.delay ? MODE_DEBOUNCE * 5 : MODE_DEBOUNCE);
  }
}

window.LumoFG = new FrameGen();
window.LumoFG._splitThreshold = splitThreshold;
})();
