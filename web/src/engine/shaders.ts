/** All GLSL. Texture rows run top to bottom (row 0 = top of the photo); only the final canvas pass flips. */
import { filmic, FLAT_WHITE_EV, LAB_TO_LMS, LMS_TO_LAB, LMS_TO_WORK, LUMA, WORK_TO_LMS } from './math'
import type { M3 } from './math'
import { LENS_N, LENS_R } from './geometry'
import { LOOK_LOG } from './types'

const f = (x: number) => { const s = x.toPrecision(9); return /[.e]/.test(s) ? s : s + '.0' }
const mat = (m: M3) => `mat3(${[0, 3, 6, 1, 4, 7, 2, 5, 8].map((i) => f(m[i])).join(',')})`

/** end-point corrections of flatCurve() */
const FLATK = `vec2(${f(0.539 / (filmic(FLAT_WHITE_EV) - 0.461) - 1)}, ${f(0.461 / (0.461 - filmic(-9)) - 1)})`

export const TAB_W = 1024
export const ROW = { curves: 0, hue: 1, lens: 2, unroll: 3 } as const
export const TAB_H = 4

const HEAD = `#version 300 es
precision highp float; precision highp int; precision highp sampler2D; precision highp sampler3D;
const vec3 LUMA = vec3(${LUMA.map(f).join(',')});
const mat3 W2LMS = ${mat(WORK_TO_LMS)}; const mat3 LMS2W = ${mat(LMS_TO_WORK)};
const mat3 LMS2LAB = ${mat(LMS_TO_LAB)}; const mat3 LAB2LMS = ${mat(LAB_TO_LMS)};
#define sat(x) clamp(x, 0.0, 1.0)
float lum(vec3 c){ return dot(c, LUMA); }
vec3 cbrt3(vec3 v){ return sign(v) * pow(abs(v), vec3(1.0 / 3.0)); }
vec3 toLab(vec3 c){ return LMS2LAB * cbrt3(W2LMS * c); }
vec3 fromLab(vec3 v){ vec3 l = LAB2LMS * v; return LMS2W * (l * l * l); }
vec3 enc(vec3 x){ x = max(x, 0.0); return mix(12.92 * x, 1.055 * pow(max(x, 1e-7), vec3(1.0 / 2.4)) - 0.055, step(0.0031308, x)); }
vec3 dec(vec3 y){ y = max(y, 0.0); return mix(y / 12.92, pow((y + 0.055) / 1.055, vec3(2.4)), step(0.04045, y)); }
vec4 tab(sampler2D t, int row, float x, int n){ float q = clamp(x, 0.0, 1.0) * float(n - 1); int i = min(int(q), n - 2); return mix(texelFetch(t, ivec2(i, row), 0), texelFetch(t, ivec2(i + 1, row), 0), q - float(i)); }
float filmic(float ev){ float up = step(0.0, ev); float span = mix(0.457, 0.544, up); float u = abs(ev) * 0.185 / span; float p = mix(3.0, 4.0, up);
  float g = u / pow(1.0 + pow(u, p), 1.0 / p); return sat(0.461 + (up * 2.0 - 1.0) * span * g); }
float hash(vec2 p){ vec3 q = fract(vec3(p.xyx) * 0.1031); q += dot(q, q.yzx + 33.33); return fract((q.x + q.y) * q.z); }
`
/** files that arrive already rendered are unrolled to pseudo scene light so tone tools and looks behave the same */
const UNROLL = `
uniform bool uFlat;
vec3 unroll(vec3 c, sampler2D t){ if (!uFlat) return c; vec3 e = enc(clamp(c, 0.0, 1.0));
  return 0.18 * exp2(vec3(tab(t, ${ROW.unroll}, e.r, ${TAB_W}).r, tab(t, ${ROW.unroll}, e.g, ${TAB_W}).r, tab(t, ${ROW.unroll}, e.b, ${TAB_W}).r)); }
`
const LENS = `
uniform sampler2D uTab; uniform mat3 uOutToLens; uniform vec2 uHalf;
vec4 lensTab(float r){ return tab(uTab, ${ROW.lens}, r / ${f(LENS_R)}, ${LENS_N}); }
bool lensPlane(vec2 px, out vec2 p){ vec3 h = uOutToLens * vec3(px, 1.0); p = h.xy / h.z; return h.z > 1e-6; }
vec2 planeToUv(vec2 p){ return p / uHalf * 0.5 + 0.5; }
`
const OUT = `layout(location = 0) out vec4 o;
`

// ================================================================ source preparation
/** exact area average for any (also odd) size: writes one mip level from the level above */
export const MIP = () => HEAD + OUT + `
uniform sampler2D uSrc; uniform ivec2 uFrom; uniform ivec2 uTo; uniform int uLevel;
void main(){
  vec2 k = vec2(uFrom) / vec2(uTo); vec2 a = floor(gl_FragCoord.xy) * k, b = a + k; ivec2 i0 = ivec2(floor(a + 1e-4));
  vec4 s = vec4(0.0); float w = 0.0;
  for (int y = 0; y < 3; y++) for (int x = 0; x < 3; x++) {
    ivec2 q = i0 + ivec2(x, y); vec2 d = min(vec2(q) + 1.0, b) - max(vec2(q), a);
    if (d.x <= 1e-4 || d.y <= 1e-4) continue;
    float t = d.x * d.y; s += t * texelFetch(uSrc, min(q, uFrom - 1), uLevel); w += t;
  }
  o = s / w;
}`
export const COPY_RGB = () => HEAD + OUT + `
uniform sampler2D uSrc; uniform ivec2 uOff;
void main(){ vec3 c = texelFetch(uSrc, ivec2(gl_FragCoord.xy) - uOff, 0).rgb; if (any(isnan(c)) || any(isinf(c))) c = vec3(0.0); o = vec4(clamp(c, -4.0, 4000.0), 1.0); }`
/** heal patch over source: a = blend weight */
export const PATCH = () => HEAD + OUT + `
uniform sampler2D uPatch; uniform vec4 uRect;
void main(){ vec2 uv = (gl_FragCoord.xy - uRect.xy) / uRect.zw; o = texture(uPatch, uv); }`

// ================================================================ low-res guides (source space, whole photo)
const SRC_AVG = `
uniform sampler2D uSrc; uniform vec2 uTexel; uniform float uLod;
vec3 srcAvg(vec2 uv){ vec3 c = vec3(0.0); for (int y = 0; y < 2; y++) for (int x = 0; x < 2; x++) c += textureLod(uSrc, uv + (vec2(x, y) - 0.5) * 0.5 * uTexel, uLod).rgb; return c * 0.25; }
`
export const GUIDE_LUM = () => HEAD + UNROLL + SRC_AVG + OUT + `
uniform sampler2D uTab;
void main(){ vec3 c = unroll(srcAvg(gl_FragCoord.xy * uTexel), uTab); float l = log2(max(lum(c), 2e-5) / 0.18); o = vec4(l, l * l, 0.0, 1.0); }`
export const BOX_DOWN = () => HEAD + OUT + `
uniform sampler2D uTex; uniform vec2 uTexel; uniform vec2 uK;
void main(){ vec2 uv = gl_FragCoord.xy * uTexel; vec4 s = vec4(0.0); for (int y = 0; y < 4; y++) for (int x = 0; x < 4; x++) s += textureLod(uTex, uv + ((vec2(x, y) + 0.5) / 4.0 - 0.5) * uTexel, 0.0); o = s / 16.0; }`
export const GAUSS = () => HEAD + OUT + `
uniform sampler2D uTex; uniform vec2 uDir; uniform vec2 uTexel; uniform float uSigma;
void main(){ vec2 uv = gl_FragCoord.xy * uTexel; int n = int(ceil(uSigma * 2.6)); vec4 s = textureLod(uTex, uv, 0.0); float w = 1.0;
  // pairs of taps folded into one bilinear fetch
  for (int i = 1; i <= n; i += 2) { float a = float(i), b = a + 1.0; float wa = exp(-0.5 * a * a / (uSigma * uSigma)), wb = exp(-0.5 * b * b / (uSigma * uSigma)); float t = wa + wb; float d = (a * wa + b * wb) / t;
    s += t * (textureLod(uTex, uv + uDir * uTexel * d, 0.0) + textureLod(uTex, uv - uDir * uTexel * d, 0.0)); w += 2.0 * t; }
  o = s / w; }`
/** guided filter: (mean, mean of squares) -> linear model (a, b) */
export const GUIDE_AB = () => HEAD + OUT + `
uniform sampler2D uTex; uniform float uEps;
void main(){ vec2 m = texelFetch(uTex, ivec2(gl_FragCoord.xy), 0).rg; float v = max(m.g - m.r * m.r, 0.0); float a = v / (v + uEps); o = vec4(a, m.r * (1.0 - a), 0.0, 1.0); }`
export const HAZE_MIN = () => HEAD + UNROLL + SRC_AVG + OUT + `
uniform sampler2D uTab; uniform vec3 uAir;
void main(){ vec3 c = max(unroll(srcAvg(gl_FragCoord.xy * uTexel), uTab), 0.0); vec3 q = c / uAir; o = vec4(min(min(q.r, q.g), min(q.b, 1.0)), sqrt(min(lum(c) / lum(uAir), 2.0)), 0.0, 1.0); }`
export const HAZE_ERODE = () => HEAD + OUT + `
uniform sampler2D uTex; uniform ivec2 uDir; uniform int uR; uniform ivec2 uSize; uniform bool uLast;
void main(){ ivec2 p = ivec2(gl_FragCoord.xy); vec2 c = texelFetch(uTex, p, 0).rg; float m = c.r;
  for (int i = -uR; i <= uR; i++) m = min(m, texelFetch(uTex, clamp(p + uDir * i, ivec2(0), uSize - 1), 0).r);
  o = uLast ? vec4(m, c.g, m * c.g, c.g * c.g) : vec4(m, c.g, 0.0, 1.0); }`
export const HAZE_AB = () => HEAD + OUT + `
uniform sampler2D uTex;
void main(){ vec4 m = texelFetch(uTex, ivec2(gl_FragCoord.xy), 0); float v = max(m.a - m.g * m.g, 0.0); float a = (m.b - m.r * m.g) / (v + 0.004); o = vec4(a, m.r - a * m.g, 0.0, 1.0); }`
/** bright-light extraction for bloom (rgb) and halation (a) */
export const GLOW_SRC = () => HEAD + UNROLL + SRC_AVG + OUT + `
uniform sampler2D uTab; uniform mat3 uPre; uniform float uGain;
void main(){ vec3 c = max(uPre * unroll(srcAvg(gl_FragCoord.xy * uTexel), uTab) * uGain, 0.0); float y = lum(c);
  float k = smoothstep(0.35, 2.2, y); c *= min(1.0, 6.0 / max(y, 1e-4)); o = vec4(c * k, min(y, 6.0) * smoothstep(0.7, 2.4, y)); }`

// ================================================================ 1. geometry
export const GEO = () => HEAD + UNROLL + LENS + OUT + `
uniform sampler2D uSrc; uniform vec2 uSrcSize; uniform float uMaxLod; uniform bool uCa;
void cr(float t, out vec4 w){ float t2 = t * t, t3 = t2 * t; w = vec4(-0.5 * t3 + t2 - 0.5 * t, 1.5 * t3 - 2.5 * t2 + 1.0, -1.5 * t3 + 2.0 * t2 + 0.5 * t, 0.5 * t3 - 0.5 * t2); }
/** Catmull-Rom, with ringing held to a sliver beyond the neighbourhood so hard edges against bright light don't get dark rims */
vec3 cubic(vec2 sp){
  vec2 q = sp - 0.5; ivec2 b = ivec2(floor(q)); vec2 t = q - floor(q); vec4 wx, wy; cr(t.x, wx); cr(t.y, wy);
  ivec2 lim = ivec2(uSrcSize) - 1; vec3 s = vec3(0.0), mn = vec3(1e9), mx = vec3(-1e9);
  for (int y = 0; y < 4; y++) for (int x = 0; x < 4; x++) {
    vec3 c = texelFetch(uSrc, clamp(b + ivec2(x - 1, y - 1), ivec2(0), lim), 0).rgb; s += c * wx[x] * wy[y];
    if (x > 0 && x < 3 && y > 0 && y < 3) { mn = min(mn, c); mx = max(mx, c); }
  }
  vec3 d = (mx - mn) * 0.12; return clamp(s, mn - d, mx + d);
}
float kern(float x){ x = abs(x); if (x >= 1.5) return 0.0; float a = 3.14159265 * x; float w = cos(a / 3.0); return (x < 1e-4 ? 1.0 : sin(a) / a) * w * w; }
/** 36 taps spread over one output pixel's footprint, on the mip level just finer than needed */
vec3 minify(vec2 sp, mat2 J, float lod, vec2 dr, vec2 db){
  vec3 s = vec3(0.0), W = vec3(0.0);
  for (int y = 0; y < 6; y++) for (int x = 0; x < 6; x++) {
    vec2 e = (vec2(x, y) - 2.5) * 0.5; vec3 c = textureLod(uSrc, (sp + J * e) / uSrcSize, lod).rgb;
    vec3 w = vec3(kern(e.x - dr.x) * kern(e.y - dr.y), kern(e.x) * kern(e.y), kern(e.x - db.x) * kern(e.y - db.y));
    s += w * c; W += w;
  }
  return s / W;
}
void main(){
  vec2 p; bool ok = lensPlane(gl_FragCoord.xy, p);
  float rd = length(p); vec2 q = p * lensTab(rd).r; vec2 uv = planeToUv(q); vec2 sp = uv * uSrcSize;
  vec2 jx = dFdx(sp), jy = dFdy(sp); mat2 J = mat2(jx, jy); float ratio = max(length(jx), length(jy));
  vec2 slack = vec2(0.8 * max(ratio, 1.0)) / uSrcSize;
  if (!ok || any(lessThan(uv, -slack)) || any(greaterThan(uv, 1.0 + slack))) { o = vec4(0.0); return; }
  vec4 lt = lensTab(length(q)); vec2 sr = sp, sb = sp;
  if (uCa) { sr = planeToUv(q * lt.g) * uSrcSize; sb = planeToUv(q * lt.b) * uSrcSize; }
  vec3 c;
  if (ratio <= 1.02) { c = cubic(sp); if (uCa) { c.r = cubic(sr).r; c.b = cubic(sb).b; } }
  else {
    float lod = min(floor(log2(ratio) + 0.02), uMaxLod); mat2 Ji = inverse(J); vec2 dr = Ji * (sr - sp), db = Ji * (sb - sp);
    if (uCa && max(dot(dr, dr), dot(db, db)) > 0.36) { c.g = minify(sp, J, lod, vec2(0.0), vec2(0.0)).g; c.r = minify(sr, J, lod, vec2(0.0), vec2(0.0)).r; c.b = minify(sb, J, lod, vec2(0.0), vec2(0.0)).b; }
    else c = minify(sp, J, lod, dr, db);
  }
  o = vec4(unroll(c, uTab) * lt.a, 1.0);
}`

// ================================================================ 2. noise
/** square-root domain makes shot noise the same size at every brightness; Y / R-G / B-G split */
const NOISE = `
uniform float uK; uniform ivec2 uReg;
vec3 stab(vec3 c){ c += uK; return sign(c) * sqrt(abs(c)); }
vec3 unstab(vec3 v){ return v * abs(v) - uK; }
vec3 toYC(vec3 v){ return vec3((v.r + 2.0 * v.g + v.b) * 0.25, v.r - v.g, v.b - v.g); }
vec3 fromYC(vec3 y){ float g = y.x - (y.y + y.z) * 0.25; return vec3(g + y.y, g, g + y.z); }
ivec2 cl(ivec2 p, ivec2 n){ return clamp(p, ivec2(0), n - 1); }
`
export const NR_CPACK = () => HEAD + NOISE + OUT + `
uniform sampler2D uTex;
void main(){ ivec2 p = ivec2(gl_FragCoord.xy) * 2; vec3 s = vec3(0.0); float w = 0.0;
  for (int y = 0; y < 2; y++) for (int x = 0; x < 2; x++) { vec4 c = texelFetch(uTex, cl(p + ivec2(x, y), uReg), 0); if (c.a > 0.0) { s += toYC(stab(c.rgb)); w += 1.0; } }
  o = w > 0.0 ? vec4(s / w, 1.0) : vec4(0.0); }`
export const NR_CHROMA = () => HEAD + NOISE + OUT + `
uniform sampler2D uTex; uniform int uStep; uniform float uSc; uniform float uSy;
void main(){ ivec2 p = ivec2(gl_FragCoord.xy); vec4 c = texelFetch(uTex, p, 0); if (c.a <= 0.0) { o = c; return; }
  const float h[3] = float[3](0.375, 0.25, 0.0625); vec3 s = vec3(0.0); float W = 0.0;
  for (int y = -2; y <= 2; y++) for (int x = -2; x <= 2; x++) {
    vec4 q = texelFetch(uTex, cl(p + ivec2(x, y) * uStep, uReg), 0); vec3 d = q.xyz - c.xyz;
    float w = q.a * h[abs(x)] * h[abs(y)] * exp(-dot(d.yz, d.yz) / (uSc * uSc) - d.x * d.x / (uSy * uSy)); s += w * q.xyz; W += w; }
  o = vec4(c.x, s.yz / W, 1.0); }`
/** luma + a 3x3 mean of it: comparing means instead of single pixels keeps noise from steering the filter */
export const NR_LPACK = () => HEAD + NOISE + OUT + `
uniform sampler2D uTex;
void main(){ ivec2 p = ivec2(gl_FragCoord.xy); float s = 0.0, y0 = 0.0;
  for (int y = -1; y <= 1; y++) for (int x = -1; x <= 1; x++) { float v = toYC(stab(texelFetch(uTex, cl(p + ivec2(x, y), uReg), 0).rgb)).x; if (x == 0 && y == 0) y0 = v; s += v * float((2 - abs(x)) * (2 - abs(y))); }
  o = vec4(y0, s / 16.0, 0.0, 1.0); }`
export const NR_LUMA = () => HEAD + NOISE + OUT + `
uniform sampler2D uTex; uniform int uStep; uniform float uH;
void main(){ ivec2 p = ivec2(gl_FragCoord.xy); vec2 c = texelFetch(uTex, p, 0).rg; const float h[3] = float[3](0.375, 0.25, 0.0625); vec2 s = vec2(0.0); float W = 0.0;
  for (int y = -2; y <= 2; y++) for (int x = -2; x <= 2; x++) { vec2 q = texelFetch(uTex, cl(p + ivec2(x, y) * uStep, uReg), 0).rg; float d = (q.g - c.g) / uH; float w = h[abs(x)] * h[abs(y)] * exp(-d * d); s += w * q; W += w; }
  o = vec4(s / W, 0.0, 1.0); }`
export const NR_COMBINE = () => HEAD + NOISE + OUT + `
uniform sampler2D uTex; uniform sampler2D uChroma; uniform sampler2D uLuma; uniform sampler2D uLocal;
uniform bool uDoC; uniform bool uDoL; uniform float uTc; uniform float uSy; uniform float uTl; uniform vec3 uAmt; /* global, local?, 1/max */ uniform float uDefringe; uniform float uScale; uniform ivec2 uHalfReg;
void main(){
  ivec2 p = ivec2(gl_FragCoord.xy); vec4 src = texelFetch(uTex, p, 0); if (src.a <= 0.0) { o = src; return; }
  vec3 v = toYC(stab(src.rgb));
  if (uDoC) {
    vec2 q = (vec2(p) + 0.5) * 0.5 - 0.5; ivec2 b = ivec2(floor(q)); vec2 t = q - vec2(b); vec2 s = vec2(0.0); float W = 0.0;
    for (int y = 0; y < 2; y++) for (int x = 0; x < 2; x++) { vec4 c = texelFetch(uChroma, cl(b + ivec2(x, y), uHalfReg), 0); float d = (c.x - v.x) / uSy;
      float w = c.a * mix(1.0 - t.x, t.x, float(x)) * mix(1.0 - t.y, t.y, float(y)) * exp(-d * d) + 1e-5 * c.a; s += w * c.yz; W += w; }
    vec2 lo = W > 0.0 ? s / W : v.yz, r = v.yz - lo; float r2 = dot(r, r); v.yz = lo + r * r2 / (r2 + uTc * uTc);
  }
  if (uDoL) {
    float a = uAmt.y > 0.0 ? sat((uAmt.x + texelFetch(uLocal, p, 0).r) * uAmt.z) : 1.0;
    float y = texelFetch(uLuma, p, 0).r, r = v.x - y; v.x = mix(v.x, y + r * (r * r) / (r * r + uTl * uTl), a);
  }
  if (uDefringe > 0.0) {
    float mn = v.x, mx = v.x; int R = max(1, int(ceil(2.5 * uScale)));
    for (int i = 0; i < 8; i++) { ivec2 e = ivec2(round(vec2(cos(float(i) * 0.7853982), sin(float(i) * 0.7853982)) * float(R))); float y = toYC(stab(texelFetch(uTex, cl(p + e, uReg), 0).rgb)).x; mn = min(mn, y); mx = max(mx, y); }
    float edge = smoothstep(0.08, 0.3, (mx - mn) / max(mx, 0.05)); vec2 c = v.yz / max(v.x, 0.05);
    float purple = smoothstep(0.02, 0.12, min(c.y, c.x + 0.35 * c.y)), green = smoothstep(0.03, 0.14, min(-c.x, -c.y));
    v.yz *= 1.0 - uDefringe * edge * max(purple, green);
  }
  o = vec4(unstab(fromYC(v)), src.a);
}`

// ================================================================ fine detail (sharpening + texture signals), independent of tone sliders
const FINE = `
uniform float uBase; uniform ivec2 uReg; uniform vec2 uTexel; uniform float uSigS; uniform float uSigT; uniform bool uTexture;
const float E0 = 0.008;
float P(vec3 c){ return log2(max(lum(c) * uBase, 0.0) + E0); }
vec2 cuv(vec2 px){ return clamp(px, vec2(0.5), vec2(uReg) - 0.5) * uTexel; }
`
export const FINE_H = () => HEAD + FINE + OUT + `
uniform sampler2D uTex;
void main(){
  vec2 px = gl_FragCoord.xy; float p0 = P(texelFetch(uTex, ivec2(px), 0).rgb); float ss = max(1.0, uSigS / 2.2), st = max(1.0, uSigT / 2.2);
  float a = p0, wa = 1.0, g = p0, wg = 1.0, e = 0.0, we = 0.0;
  for (int i = 1; i <= 6; i++) { float d = float(i) * ss, w = exp(-0.5 * d * d / (uSigS * uSigS));
    float l = P(textureLod(uTex, cuv(px - vec2(d, 0.0)), 0.0).rgb), r = P(textureLod(uTex, cuv(px + vec2(d, 0.0)), 0.0).rgb); a += w * (l + r); wa += 2.0 * w;
    if (i <= 3) { e += abs(r - l) / float(i); we += 1.0; } }
  if (uTexture) for (int i = 1; i <= 6; i++) { float d = float(i) * st, k = exp(-0.5 * d * d / (uSigT * uSigT));
    float l = P(textureLod(uTex, cuv(px - vec2(d, 0.0)), 0.0).rgb), r = P(textureLod(uTex, cuv(px + vec2(d, 0.0)), 0.0).rgb);
    vec2 q = (vec2(l, r) - p0) / 0.7; vec2 w = k * exp(-q * q); g += dot(w, vec2(l, r)); wg += w.x + w.y; }
  o = vec4(a / wa, g / wg, e / we, p0);
}`
export const FINE_V = () => HEAD + FINE + OUT + `
uniform sampler2D uTex; uniform float uDetail; uniform float uMasking; uniform float uSigma; uniform float uHf;
void main(){
  vec2 px = gl_FragCoord.xy; ivec2 ip = ivec2(px); vec4 c = texelFetch(uTex, ip, 0); float p0 = c.a; float ss = max(1.0, uSigS / 2.2), st = max(1.0, uSigT / 2.2);
  float a = c.r, wa = 1.0, g = c.g, wg = 1.0, e = c.b, we = 1.0, ev = 0.0;
  for (int i = 1; i <= 6; i++) { float d = float(i) * ss, w = exp(-0.5 * d * d / (uSigS * uSigS));
    vec4 l = textureLod(uTex, cuv(px - vec2(0.0, d)), 0.0), r = textureLod(uTex, cuv(px + vec2(0.0, d)), 0.0); a += w * (l.r + r.r); wa += 2.0 * w;
    if (i <= 3) { ev += abs(r.a - l.a) / float(i) / 3.0; e += l.b + r.b; we += 2.0; } }
  if (uTexture) for (int i = 1; i <= 6; i++) { float d = float(i) * st, k = exp(-0.5 * d * d / (uSigT * uSigT));
    float l = textureLod(uTex, cuv(px - vec2(0.0, d)), 0.0).g, r = textureLod(uTex, cuv(px + vec2(0.0, d)), 0.0).g;
    vec2 q = (vec2(l, r) - c.g) / 0.7; vec2 w = k * exp(-q * q); g += dot(w, vec2(l, r)); wg += w.x + w.y; }
  a /= wa; g /= wg; float grad = length(vec2(e / we, ev));
  ivec2 m = uReg - 1; float n4 = 0.25 * (texelFetch(uTex, clamp(ip + ivec2(1, 0), ivec2(0), m), 0).a + texelFetch(uTex, clamp(ip - ivec2(1, 0), ivec2(0), m), 0).a + texelFetch(uTex, clamp(ip + ivec2(0, 1), ivec2(0), m), 0).a + texelFetch(uTex, clamp(ip - ivec2(0, 1), ivec2(0), m), 0).a);
  float lin = max(exp2(p0) - E0, 0.0) / uBase; float sg = 1.44 * uSigma * sqrt(max(lin, 1e-4) / 0.18) / (lin + E0 / uBase);
  float d = (p0 - a) + (p0 - n4) * uHf * uDetail; float core = sg * mix(1.6, 0.25, uDetail); d *= d * d / (d * d + core * core + 1e-9);
  float lim = mix(0.22, 0.75, uDetail); d /= 1.0 + abs(d) / lim;
  float th = uMasking * uMasking * 0.55 + uMasking * 0.05; float mask = uMasking > 0.0 ? smoothstep(th * 0.35, th * 1.1, grad) : 1.0;
  float tx = mix(p0, a, 0.35) - g; tx *= tx * tx / (tx * tx + 0.35 * sg * sg + 1e-9);
  o = vec4(d * mask, tx, mask, 1.0);
}`

// ================================================================ masks
export const MASK_SHAPE = () => HEAD + LENS + OUT + `
uniform sampler2D uPix; uniform sampler2D uA; uniform sampler2D uB; uniform int uKind; uniform bool uInvert; uniform vec4 uP; uniform vec4 uQ; uniform vec2 uLong; uniform float uBaseEv; uniform vec3 uSamples[8]; uniform int uCount; uniform float uErase;
void main(){
  vec2 p; lensPlane(gl_FragCoord.xy, p); vec4 c = texelFetch(uPix, ivec2(gl_FragCoord.xy), 0); if (c.a <= 0.0) { o = vec4(0.0); return; }
  float rd = length(p); vec2 pl = p * lensTab(rd).r; vec2 uv = planeToUv(pl); vec2 q = uv * uLong; float w = 0.0;
  if (uKind == 0) { w = texture(uA, uv).r; float s = texture(uB, uv).r; w = mix(w + s * (1.0 - w), w * (1.0 - s), uErase); }
  else if (uKind == 1) { vec2 a = uP.xy * uLong, d = uP.zw * uLong - a; float t = dot(q - a, d) / max(dot(d, d), 1e-9); w = 1.0 - smoothstep(0.0, 1.0, t); }
  else if (uKind == 2) { vec2 d = q - uP.xy * uLong; d = vec2(d.x * uQ.x + d.y * uQ.y, -d.x * uQ.y + d.y * uQ.x) / max(uP.zw, 1e-5); float r = length(d); w = 1.0 - smoothstep(1.0 - uQ.z, 1.0 + 1e-3 + uQ.z * 0.15, r); }
  else {
    vec3 lin = max(c.rgb / lensTab(length(pl)).a, 0.0);
    if (uKind == 3) { float l = filmic(log2(max(lum(lin), 1e-6) / 0.18) + uBaseEv); float s = 0.004 + uP.z * 0.4; w = smoothstep(uP.x - s, uP.x + 1e-4, l + (uP.x <= 0.0 ? 1.0 : 0.0)) * (1.0 - smoothstep(uP.y - 1e-4, uP.y + s, l - (uP.y >= 1.0 ? 1.0 : 0.0))); }
    else if (uKind == 4) { vec3 b = toLab(lin * exp2(uBaseEv)); float L = max(b.x, 0.05); float th = 0.035 + 0.32 * uP.x;
      for (int i = 0; i < uCount; i++) { vec3 s = uSamples[i]; vec2 dc = b.yz / L - s.yz / max(s.x, 0.05); float dl = (b.x - s.x) * 0.42; float d = sqrt(dot(dc, dc) + dl * dl); w = max(w, 1.0 - smoothstep(th * 0.45, th * 1.25, d)); }
      w *= smoothstep(0.02, 0.1, b.x); }
    else { w = texture(uA, uv).r; w = smoothstep(0.02, 0.98, w); }
  }
  o = vec4(uInvert ? 1.0 - w : w);
}`
export const MASK_ACC = () => HEAD + `
layout(location = 0) out vec4 o0; layout(location = 1) out vec4 o1; layout(location = 2) out vec4 o2; layout(location = 3) out vec4 o3;
uniform sampler2D uW; uniform bool uInvert; uniform vec4 uAdj[4];
void main(){ float w = texelFetch(uW, ivec2(gl_FragCoord.xy), 0).r; if (uInvert) w = 1.0 - w; o0 = uAdj[0] * w; o1 = uAdj[1] * w; o2 = uAdj[2] * w; o3 = uAdj[3] * w; }`
export const MASK_ACC1 = () => HEAD + OUT + `
uniform sampler2D uW; uniform bool uInvert; uniform float uAdj;
void main(){ float w = texelFetch(uW, ivec2(gl_FragCoord.xy), 0).r; o = vec4((uInvert ? 1.0 - w : w) * uAdj); }`
export const BRUSH_VERT = `#version 300 es
precision highp float; layout(location = 0) in vec3 aA; layout(location = 1) in vec3 aB; uniform vec2 uSize; uniform float uR; out vec2 vP; flat out vec3 vA; flat out vec3 vB;
void main(){ vec2 c = vec2(gl_VertexID & 1, gl_VertexID >> 1) * 2.0 - 1.0; vec2 d = aB.xy - aA.xy; float l = length(d); vec2 u = l > 1e-4 ? d / l : vec2(1.0, 0.0), n = vec2(-u.y, u.x); float r = uR + 1.0;
  vec2 p = (c.x < 0.0 ? aA.xy - u * r : aB.xy + u * r) + n * c.y * r; vP = p; vA = aA; vB = aB; gl_Position = vec4(p / uSize * 2.0 - 1.0, 0.0, 1.0); }`
export const BRUSH_FRAG = () => HEAD + OUT + `
in vec2 vP; flat in vec3 vA; flat in vec3 vB; uniform float uR; uniform float uFeather; uniform float uFlow;
void main(){ vec2 d = vB.xy - vA.xy; float t = clamp(dot(vP - vA.xy, d) / max(dot(d, d), 1e-6), 0.0, 1.0); float r = distance(vP, vA.xy + d * t);
  float R = uR, e = max(uFeather * R, 1.0); o = vec4(uFlow * mix(vA.z, vB.z, t) * (1.0 - smoothstep(R - e, R + 0.5, r))); }`
export const BLIT = () => HEAD + OUT + `
uniform sampler2D uTex; void main(){ o = texelFetch(uTex, ivec2(gl_FragCoord.xy), 0); }`

// ================================================================ 3-7. tone and colour
export const MAIN = () => HEAD + LENS + OUT + `
uniform sampler2D uPix; uniform sampler2D uFine; uniform sampler2D uBaseL; uniform sampler2D uBaseM; uniform sampler2D uHaze; uniform sampler2D uGlow1; uniform sampler2D uGlow2;
uniform sampler2D uD0; uniform sampler2D uD1; uniform sampler2D uD2; uniform sampler2D uD3; uniform highp sampler3D uLookA; uniform highp sampler3D uLookB;
uniform bool uMasked; uniform mat3 uPre; uniform float uEv; uniform float uBaseEv;
uniform vec4 uTone; /* highlights shadows whites blacks */ uniform vec4 uPres; /* contrast texture clarity dehaze */ uniform vec4 uCol; /* vibrance saturation sharpen shadowTint */
uniform vec3 uAir; uniform vec2 uGlow; /* halation bloom */ uniform bool uHue; uniform bool uBw; uniform bool uCurve; uniform bool uHasFine;
uniform float uLook; uniform int uLookNA; uniform int uLookNB; uniform bool uFlatBase; uniform bool uLookFlat;
uniform vec4 uGrade[4]; /* a b lum on */ uniform vec4 uGradeR; /* lo mid hi width */ uniform float uFade;
uniform vec4 uVig; /* amount roundness highlights on */ uniform vec4 uVigR; uniform vec4 uOutMap; /* output px centre + 1/half size */

float cubicW(float x){ x = abs(x); return x < 1.0 ? (4.0 + x * x * (3.0 * x - 6.0)) / 6.0 : x < 2.0 ? pow(2.0 - x, 3.0) / 6.0 : 0.0; }
/** B-spline upsampling so low-res glows stay perfectly smooth at 100 % and beyond */
vec4 smoothTex(sampler2D t, vec2 uv){ vec2 n = vec2(textureSize(t, 0)); vec2 p = uv * n - 0.5, i = floor(p), x = p - i;
  vec2 w0 = (1.0 - x) * (1.0 - x) * (1.0 - x) / 6.0, w1 = (4.0 + x * x * (3.0 * x - 6.0)) / 6.0, w3 = x * x * x / 6.0, w2 = 1.0 - w0 - w1 - w3; vec2 g0 = w0 + w1, g1 = w2 + w3;
  vec2 a = (i - 0.5 + w1 / g0) / n, b = (i + 1.5 + w3 / g1) / n;
  return g0.y * (g0.x * textureLod(t, vec2(a.x, a.y), 0.0) + g1.x * textureLod(t, vec2(b.x, a.y), 0.0)) + g1.y * (g0.x * textureLod(t, vec2(a.x, b.y), 0.0) + g1.x * textureLod(t, vec2(b.x, b.y), 0.0)); }
vec3 look(highp sampler3D t, int N, vec3 e){
  vec3 q = e * float(N - 1); ivec3 i = min(ivec3(q), N - 2); vec3 d = q - vec3(i); vec3 a = texelFetch(t, i, 0).rgb, z = texelFetch(t, i + 1, 0).rgb; ivec3 u, v; vec3 s;
  if (d.r >= d.g) { if (d.g >= d.b) { u = ivec3(1,0,0); v = ivec3(1,1,0); s = d.rgb; } else if (d.r >= d.b) { u = ivec3(1,0,0); v = ivec3(1,0,1); s = d.rbg; } else { u = ivec3(0,0,1); v = ivec3(1,0,1); s = d.brg; } }
  else { if (d.b >= d.g) { u = ivec3(0,0,1); v = ivec3(0,1,1); s = d.bgr; } else if (d.b >= d.r) { u = ivec3(0,1,0); v = ivec3(0,1,1); s = d.gbr; } else { u = ivec3(0,1,0); v = ivec3(1,1,0); s = d.grb; } }
  return a * (1.0 - s.x) + texelFetch(t, i + u, 0).rgb * (s.x - s.y) + texelFetch(t, i + v, 0).rgb * (s.y - s.z) + z * s.z; }
float flat1(float ev){ if (ev >= 0.0) { float w = min(ev / 4.5, 1.0); return ev >= 4.5 ? 1.0 : 0.461 + (filmic(ev) - 0.461) * (1.0 + ${FLATK}.x * w * w * w); } float w = min(-ev / 9.0, 1.0); return ev <= -9.0 ? 0.0 : 0.461 - (0.461 - filmic(ev)) * (1.0 + ${FLATK}.y * w * w * w); }
vec3 flatLook(vec3 c){ vec3 e = log2(max(c, 1e-7) / 0.18); return vec3(flat1(e.r), flat1(e.g), flat1(e.b)); }
float ramp(float t, float k){ t = max(t, 0.0); return t * t / (t + k); }

void main(){
  ivec2 ip = ivec2(gl_FragCoord.xy); vec4 px = texelFetch(uPix, ip, 0); if (px.a <= 0.0) { o = vec4(0.0); return; }
  vec2 lp; lensPlane(gl_FragCoord.xy, lp); lp *= lensTab(length(lp)).r; vec2 uv = planeToUv(lp); float vg = lensTab(length(lp)).a;
  vec4 d0 = vec4(0.0), d1 = d0, d2 = d0, d3 = d0;
  if (uMasked) { d0 = texelFetch(uD0, ip, 0); d1 = texelFetch(uD1, ip, 0); d2 = texelFetch(uD2, ip, 0); d3 = texelFetch(uD3, ip, 0); }
  vec4 tone = clamp(uTone + vec4(d0.zw, d1.xy), -1.5, 1.5); vec4 pres = clamp(uPres + vec4(d0.y, d2.xyz), -1.5, 1.5);
  vec3 c = px.rgb / vg; float Ls = log2(max(lum(c), 2e-5) / 0.18);

  // haze: blend toward or away from the light scattered in the air
  if (pres.w != 0.0) { vec2 ab = textureLod(uHaze, uv, 0.0).rg; float dark = sat(ab.r * sqrt(min(max(lum(c), 0.0) / lum(uAir), 2.0)) + ab.g);
    if (pres.w > 0.0) { float t = max(1.0 - 0.88 * min(pres.w, 1.1) * dark, 0.1); vec3 j = (c - uAir) / t + uAir; float y = lum(j), y0 = max(lum(c), 1e-6); float keep = max(y, y0 * 0.06); j = y > 1e-6 ? j * (keep / y) : c * 0.06; c = mix(j, c * (keep / y0), 0.38); c *= 1.0 + 0.25 * pres.w * dark; }
    else { float a = min(-pres.w, 1.0) * (0.22 + 0.5 * dark); c = mix(c, uAir * 0.85, a); } }

  c = uPre * c * vg * exp2(uEv + d0.x);
  if (uMasked && (d1.z != 0.0 || d1.w != 0.0)) { float y = lum(c); c *= exp2(vec3(0.5 * d1.z + 0.18 * d1.w, -0.28 * d1.w, -0.62 * d1.z + 0.18 * d1.w)); c *= y / max(lum(c), 1e-7) * step(1e-7, y) + step(y, 1e-7); }
  float Y = max(lum(c), 3e-6), L = log2(Y / 0.18), shift = L - Ls;
  if (uCol.w != 0.0) { float w = smoothstep(1.0, -4.0, L); c.g *= exp2(-0.55 * uCol.w * w); c.rb *= exp2(0.25 * uCol.w * w); }

  // tone from an edge-aware base so detail rides along untouched
  vec2 abL = textureLod(uBaseL, uv, 0.0).rg, abM = textureLod(uBaseM, uv, 0.0).rg; float bL = abL.r * Ls + abL.g + shift, bM = abM.r * Ls + abM.g + shift;
  float g = 0.0;
  { float t = bL + 0.25; g += tone.x * (tone.x < 0.0 ? 0.57 : 0.44) * ramp(t, 1.8); }
  { float t = max(0.4 - bL, 0.0); float w = t * t / (t * t + 3.4) * exp(-pow(t / 9.5, 2.0)); g += tone.y * (tone.y > 0.0 ? 1.95 : 1.55) * w; }
  float N = L + g; float cl = pres.z;
  if (cl != 0.0) { float d = L - bM; float w = exp(-pow((N + 0.3) / 4.2, 2.0)); g += cl > 0.0 ? cl * 1.3 * w * d / (1.0 + 0.9 * abs(d)) : cl * 0.62 * d / (1.0 + 0.25 * abs(d)); }
  if (uHasFine) { vec4 fn = texelFetch(uFine, ip, 0); float e = 0.18 * exp2(Ls + uBaseEv); float k = min((e + 0.008) / max(e, 1e-5), 2.0); g += k * (fn.r * clamp(uCol.z + d3.y * 1.2, -1.0, 2.6) * 2.3 + fn.g * pres.y * (pres.y > 0.0 ? 1.5 : 0.85)); }
  N = L + g;
  g += tone.z * (tone.z > 0.0 ? 0.55 : 0.40) * ramp(N, 1.4);
  { float t = -(N + 1.2); g += tone.w * (tone.w > 0.0 ? 0.50 : 1.15) * ramp(t, 1.5); }
  N = L + g; g += pres.x * (pres.x > 0.0 ? 0.62 : 0.5) * N * exp(-pow(N / 4.4, 2.0));
  c *= exp2(g);

  if (uVig.w > 0.0) { // crop vignette, as light falloff in front of the film so it rolls off naturally
    vec2 q = (gl_FragCoord.xy + uOutMap.xy) * uOutMap.zw; float ex = uVig.y < 0.0 ? mix(2.0, 9.0, -uVig.y) : 2.0; float r = pow(pow(abs(q.x), ex) + pow(abs(q.y), ex), 1.0 / ex); float v = smoothstep(uVigR.x, uVigR.y, r);
    if (uVig.x < 0.0) { float hp = 1.0 - 0.85 * uVig.z * smoothstep(-0.5, 2.5, L + g); float a = -uVig.x * v * hp; c *= pow(max(1.0 - 0.93 * a, 0.0), 1.9); } else { float a = uVig.x * v; c = c * exp2(1.5 * a) + 0.75 * a * a; } }
  if (uGlow.x > 0.0 || uGlow.y > 0.0) { vec4 g1 = smoothTex(uGlow1, uv), g2 = smoothTex(uGlow2, uv);
    float core = 1.0 - 0.8 * smoothstep(0.8, 3.0, lum(c)); c += vec3(1.0, 0.23, 0.045) * uGlow.x * 0.85 * core * (g1.a * 0.75 + g2.a * 0.9);
    vec3 b = g1.rgb * 0.3 + g2.rgb * 0.8; c = c * (1.0 - 0.12 * uGlow.y) + b * 0.55 * uGlow.y; }

  // colour, in Oklab with chroma measured relative to lightness so it works at any brightness
  { vec3 b = toLab(c); float l = max(b.x, 1e-4), C = length(b.yz), S = C / l; float h = atan(b.z, b.y); float hd = h * 57.29577951; if (hd < 0.0) hd += 360.0; float k = 1.0, dl = 0.0, dh = d3.x * 3.14159265;
    if (uHue || uBw) { vec4 m = mix(texelFetch(uTab, ivec2(int(hd), ${ROW.hue}), 0), texelFetch(uTab, ivec2(int(hd) + 1, ${ROW.hue}), 0), fract(hd)); float cw = smoothstep(0.015, 0.16, S); dh += m.r * cw; k *= m.g; dl += (uBw ? m.a : m.b) * cw; }
    if (uBw) { c = vec3(max(lum(c), 0.0) * exp2(dl)); }
    else {
      float v = uCol.x; if (v != 0.0) { float skin = exp(-pow((hd - 52.0) / 27.0, 2.0)); float w = v > 0.0 ? (1.0 - smoothstep(0.06, 0.42, S)) * (1.0 - 0.62 * skin) : (1.0 - 0.35 * smoothstep(0.05, 0.35, S)) * (1.0 - 0.3 * skin); k *= 1.0 + v * (v > 0.0 ? 0.85 : 0.72) * w; }
      float s = clamp(uCol.y + d2.w, -1.0, 1.6); k *= 1.0 + s * (s > 0.0 ? 0.9 : 1.0);
      if (k > 1.0) { float S1 = S * k, kn = 0.30; if (S1 > max(kn, S)) { float a = max(kn, S); S1 = a + (S1 - a) / (1.0 + (S1 - a) / 0.16); k = S1 / max(S, 1e-5); } }
      if (k != 1.0 || dh != 0.0 || dl != 0.0) { float ch = cos(dh), sh = sin(dh); b.yz = mat2(ch, sh, -sh, ch) * b.yz * k; c = fromLab(b * exp2(dl / 3.0)); }
      if (uMasked && (d3.z != 0.0 || d3.w != 0.0)) { vec3 q = toLab(c); float a = min(length(d3.zw), 1.0); q.yz = mix(q.yz, q.yz * 0.45 + d3.zw * 0.24 * q.x, a); c = fromLab(q); }
    }
    float mn = min(c.r, min(c.g, c.b)), y = max(lum(c), 1e-7); float dd = (y - mn) / y; if (!uFlatBase && dd > 0.94) { float t = (0.94 + 0.06 * (1.0 - exp(-(dd - 0.94) / 0.06))) / dd; c = y + (c - y) * t; } }

  // film look: scene light in, display-encoded out
  vec3 le = sat((log2(max(c, 1e-7) / ${f(LOOK_LOG.grey)}) - ${f(LOOK_LOG.minEv)}) / ${f(LOOK_LOG.maxEv - LOOK_LOG.minEv)}); vec3 e;
  if (uLook == 1.0) e = uLookFlat ? flatLook(c) : look(uLookA, uLookNA, le);
  else { vec3 a = uFlatBase ? flatLook(c) : look(uLookB, uLookNB, le); vec3 b = uLookFlat ? flatLook(c) : look(uLookA, uLookNA, le); e = a + (b - a) * uLook;
    if (uLook > 1.0) { float y = clamp(lum(e), 0.0, 1.0); vec3 q = e - y; float m = max(max(q.r, max(q.g, q.b)) / max(1.0 - y, 1e-4), max(-q.r, max(-q.g, -q.b)) / max(y, 1e-4)); if (m > 1.0) e = y + q / m; } }

  if (uCurve) { float lo = min(e.r, min(e.g, e.b)), hi = max(e.r, max(e.g, e.b)); float a = tab(uTab, ${ROW.curves}, lo, ${TAB_W}).a, b = tab(uTab, ${ROW.curves}, hi, ${TAB_W}).a;
    e = hi - lo < 1e-4 ? e + (a - lo) : a + (e - lo) / (hi - lo) * (b - a); e = vec3(tab(uTab, ${ROW.curves}, e.r, ${TAB_W}).r, tab(uTab, ${ROW.curves}, e.g, ${TAB_W}).g, tab(uTab, ${ROW.curves}, e.b, ${TAB_W}).b); }
  if (uGrade[0].w > 0.0) { vec3 b = toLab(dec(e)); float l = b.x; float sh = 1.0 - smoothstep(uGradeR.x - uGradeR.w, uGradeR.x + uGradeR.w, l), hi = smoothstep(uGradeR.z - uGradeR.w, uGradeR.z + uGradeR.w, l), md = max(1.0 - sh - hi, 0.0);
    vec3 a = uGrade[0].xyz * sh + uGrade[1].xyz * md + uGrade[2].xyz * hi + uGrade[3].xyz; b.yz += a.xy * smoothstep(0.0, 0.2, l) * (1.0 - 0.75 * smoothstep(0.88, 1.0, l)); b.x = max(l + a.z * (0.25 + 0.75 * smoothstep(0.0, 0.3, l)) * (a.z > 0.0 ? 1.0 - 0.6 * smoothstep(0.75, 1.0, l) : 1.0), 0.0);
    vec3 q = fromLab(b); float y = clamp(lum(q), 0.0, 1.0); vec3 d = q - y; float m = max(max(d.r, max(d.g, d.b)) / max(1.0 - y, 1e-4), max(-d.r, max(-d.g, -d.b)) / max(y, 1e-4)); if (m > 0.9) d *= (0.9 + 0.1 * (1.0 - exp(-(m - 0.9) / 0.1))) / m; e = enc(sat(y + d)); }
  if (uFade > 0.0) { vec3 i = 1.0 - sat(e); e += uFade * 0.2 * i * i * i; }
  o = vec4(sat(e), 1.0);
}`

// ================================================================ 8-9. grain, gamut, transfer
export const FINAL = () => HEAD + OUT + `
uniform sampler2D uTex; uniform sampler2D uGrain; uniform sampler2D uMask; uniform sampler2D uFine; uniform sampler2D uPix;
uniform ivec2 uOrg; uniform int uFlipH; uniform mat3 uToOut; uniform vec3 uOutLuma; uniform bool uAdobe; uniform bool uSoft; uniform float uLevels; uniform vec2 uPos; uniform float uS;
uniform vec4 uGr; /* amount, coarse mix, 1/size, on */ uniform ivec2 uClip; uniform vec4 uOver; uniform int uMode; /* 0 photo 1 mask solo 2 sharpen mask 3 spots */ uniform bool uInvert; uniform float uSpot; uniform ivec2 uReg; uniform bool uOpaque; uniform float uPixelBase;
vec4 grainAt(vec2 q, float lod){ return textureLod(uGrain, q, lod); }
float spotP(vec2 p){ return sqrt(max(lum(texelFetch(uPix, clamp(ivec2(p), ivec2(0), uReg - 1), 0).rgb) * uPixelBase, 0.0)); }
void main(){
  ivec2 ip = ivec2(gl_FragCoord.xy) - uOrg; if (uFlipH > 0) ip.y = uFlipH - 1 - ip.y; vec4 t = texelFetch(uTex, ip, 0); vec2 pos = vec2(ip) + 0.5 + uPos;
  if (uMode == 1) { float w = texelFetch(uMask, ip, 0).r; if (uInvert) w = 1.0 - w; o = vec4(vec3(enc(vec3(w * w))), 1.0); return; }
  if (uMode == 2) { o = vec4(vec3(texelFetch(uFine, ip, 0).b), 1.0); return; }
  if (uMode == 3) { vec2 p = vec2(ip) + 0.5; float a = 0.0, b = 0.0, r1 = clamp(2.0 * uS, 1.0, 3.0), r2 = clamp(14.0 * uS, 5.0, 16.0); for (int y = -1; y <= 1; y++) for (int x = -1; x <= 1; x++) a += spotP(p + vec2(x, y) * r1) / 9.0;
    float mn = 9.0, mx = 0.0; for (int i = 0; i < 24; i++) { float g = float(i) * 0.2617994; float v = spotP(p + vec2(cos(g), sin(g)) * r2 * (i % 2 == 0 ? 1.0 : 0.72)); b += v / 24.0; mn = min(mn, v); mx = max(mx, v); }
    float d = abs(a - b) / (b + 0.05); float th = mix(0.09, 0.006, uSpot); float v = smoothstep(th * 0.6, th * 2.2, d); o = vec4(vec3(v), 1.0); return; }
  if (t.a <= 0.0) { o = vec4(0.0, 0.0, 0.0, 1.0); return; }
  vec3 e = t.rgb;
  if (uGr.w > 0.0) { // film grain: density noise fixed to the photo, averaging out naturally when zoomed out
    vec2 q = pos / uS * uGr.z / 512.0; float lod = max(0.0, log2(uGr.z / uS)); vec2 q2 = mat2(0.7986, 0.6018, -0.6018, 0.7986) * q * 0.83 + 0.37; vec4 a = grainAt(q, lod), b = grainAt(q2, max(lod - 0.27, 0.0));
    float n = mix(a.r + b.r, a.g + b.g, uGr.y) * 0.7071; vec3 cn = vec3(a.b, b.b, a.a) * 0.7071; float y = sat(lum(e)); float w = sqrt(max(y * (1.0 - y), 0.0)) * 2.0; w = w * mix(1.15, 0.72, y) + 0.05; n = n > 0.0 ? n * (1.0 - 0.25 * y) : n; e = sat(e + uGr.x * w * (n + cn * 0.16 * smoothstep(0.0, 0.02, max(e.r, max(e.g, e.b)) - min(e.r, min(e.g, e.b))))); }
  vec3 c = uToOut * dec(e); float y = clamp(dot(c, uOutLuma), 0.0, 1.0); vec3 d = c - y; float m = max(max(d.r, max(d.g, d.b)) / max(1.0 - y, 1e-5), max(-d.r, max(-d.g, -d.b)) / max(y, 1e-5));
  if (uSoft) { if (m > 0.96) d *= (0.96 + 0.04 * (1.0 - exp(-(m - 0.96) / 0.04))) / m; } else if (m > 1.0) d /= m; // finished files keep their edge-of-gamut colours exactly
  c = sat(y + d); e = uAdobe ? pow(c, vec3(1.0 / 2.19921875)) : enc(c);
  if (uClip.x > 0 && min(e.r, min(e.g, e.b)) <= 0.0125) e = vec3(0.10, 0.32, 1.0); else if (uClip.y > 0 && max(e.r, max(e.g, e.b)) >= 0.988) e = vec3(1.0, 0.12, 0.10);
  if (uOver.a > 0.0) { float w = texelFetch(uMask, ip, 0).r; if (uInvert) w = 1.0 - w; e = mix(e, uOver.rgb * (0.35 + 0.65 * lum(e)), sat(w) * uOver.a); }
  if (uLevels > 0.0) { vec2 g = floor(pos); e += (vec3(hash(g), hash(g + 71.3), hash(g + 151.7)) + vec3(hash(g + 233.1), hash(g + 311.9), hash(g + 419.3)) - 1.0) * (0.5 / uLevels) * step(0.5 / uLevels, e) * step(e, vec3(1.0 - 0.5 / uLevels)); }
  o = vec4(sat(e), 1.0);
}`
/** export sharpening on the finished, resized picture: luma only, overshoot limited */
export const OUT_SHARP = () => HEAD + OUT + `
uniform sampler2D uTex; uniform ivec2 uReg; uniform float uAmt; uniform float uSig; uniform vec3 uOutLuma; uniform float uLevels; uniform vec2 uPos;
float Yp(ivec2 p){ return dot(texelFetch(uTex, clamp(p, ivec2(0), uReg - 1), 0).rgb, uOutLuma); }
void main(){ ivec2 p = ivec2(gl_FragCoord.xy); vec3 c = texelFetch(uTex, p, 0).rgb; float y0 = dot(c, uOutLuma), s = 0.0, W = 0.0, mn = 1.0, mx = 0.0;
  for (int y = -2; y <= 2; y++) for (int x = -2; x <= 2; x++) { float v = Yp(p + ivec2(x, y)); float w = exp(-0.5 * float(x * x + y * y) / (uSig * uSig)); s += w * v; W += w; if (abs(x) < 2 && abs(y) < 2) { mn = min(mn, v); mx = max(mx, v); } }
  float d = (y0 - s / W) * uAmt; float r = clamp(y0 + d, mn - 0.035, mx + 0.035); c += r - y0;
  if (uLevels > 0.0) { vec2 g = floor(gl_FragCoord.xy + uPos); c += (vec3(hash(g), hash(g + 71.3), hash(g + 151.7)) + vec3(hash(g + 233.1), hash(g + 311.9), hash(g + 419.3)) - 1.0) * (0.5 / uLevels) * step(0.5 / uLevels, c) * step(c, vec3(1.0 - 0.5 / uLevels)); }
  o = vec4(sat(c), 1.0); }`
