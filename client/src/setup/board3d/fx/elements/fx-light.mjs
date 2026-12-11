// Design 095 § D1: effect light — the pure half. Element kits emit three pseudo-kinds while an FX
// frame records: `light` (a point light in the stage frame), `dim` (the scene darkening round a
// point, toward a tint) and `occluder` (a card quad at a height, which shadows the lights). The
// relight pass (fx-light.js) maps every canvas pixel onto the table plane and multiplies the board
// there by what reaches it, so effects light the cloth, the card art, foil and piles alike.
// Stage frame: px, x right, y down the screen (fx-stage.mjs), z up off the cloth. Pure: no `three`.
import { TONE } from '../tone.mjs';
import { finite, positive, rgb, stagePoint, unit } from './element-params.mjs';

export const MAX_LIGHTS = 12;
export const MAX_DIMS = 4;
export const MAX_OCCLUDERS = 4;
/**
 * The least albedo a lit surface is taken to have (linear). The board copy is the cloth as the
 * dim room lights it, far darker than the cloth itself: multiplied alone, a near-black cloth stays
 * near-black under any light. Card art is unlit (its copy is its albedo) and passes the floor.
 */
export const LIT_FLOOR = 0.18;
/** How much of a light a shadowed pixel still gets, and the shadow's soft edge (share of the quad). */
export const SHADOW = Object.freeze({ keep: 0.12, soft: 0.03 });

const finiteRgb = (value) => Array.isArray(value) && value.length >= 3 && value.slice(0, 3).every((v) => Number.isFinite(v) && v >= 0);

/** `{ at, rgb, radius }` → a light, or null. `rgb` 0–∞ (intensity folded in); radius px. */
export function normalizeLight(params) {
  if (!params || !finiteRgb(params.rgb)) return null;
  const at = stagePoint(params.at);
  const radius = positive(params.radius);
  if (!at || !radius) return null;
  const colour = params.rgb.slice(0, 3).map(Number);
  if (Math.max(...colour) <= 0) return null;
  return { at, rgb: colour, radius };
}

/**
 * `{ at, radius, inner?, amount, tint }` → a dim, or null. `tint` is what the light becomes there
 * (1 = none). With `inner` (px) the middle stays lit, a spotlight: the dim rises from `inner`.
 */
export function normalizeDim(params) {
  if (!params) return null;
  const at = stagePoint(params.at);
  const radius = positive(params.radius);
  const amount = unit(params.amount, 0);
  if (!at || !radius || !(amount > 0)) return null;
  const inner = finite(params.inner) ? Math.min(Math.max(0, params.inner), radius * 0.9) : 0;
  return { at, radius, inner, amount, tint: rgb(params.tint, [0.35, 0.35, 0.4]).map((v) => Math.min(1, Math.max(0, v))) };
}

/** `{ corners: [4 × {x, y}], z }` → an occluder, or null. */
export function normalizeOccluder(params) {
  const corners = params?.corners;
  if (!Array.isArray(corners) || corners.length !== 4) return null;
  const points = corners.map((c) => (c && Number.isFinite(c.x) && Number.isFinite(c.y) ? { x: c.x, y: c.y } : null));
  if (points.some((p) => !p)) return null;
  const z = finite(params.z) ? Math.max(0, params.z) : 0;
  return { corners: points, z };
}

/** The `cap` heaviest of `list` by `weight`, in their emit order. */
export function keepStrongest(list, cap, weight) {
  if (list.length <= cap) return list;
  const ranked = list.map((item, index) => ({ item, index, w: weight(item) })).sort((a, b) => b.w - a.w || a.index - b.index);
  const kept = new Set(ranked.slice(0, cap).map((entry) => entry.index));
  return list.filter((_, index) => kept.has(index));
}

export const lightWeight = (light) => Math.max(...light.rgb);
export const dimWeight = (dim) => dim.amount;

/** Windowed inverse-square falloff: 1 at the light, 0 at `radius`, half by a quarter of it. */
export function lightFalloff(distance, radius) {
  if (!(radius > 0)) return 0;
  const k = distance / radius;
  if (k >= 1) return 0;
  const window = (1 - k ** 4) ** 2;
  return window / (1 + 16 * k * k);
}

const smoothstep = (a, b, x) => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

/**
 * The dim's darkening at a distance: without `inner`, full inside half its radius; with it, rising
 * from `inner` to its peak 45 % of the way out (the old vignette's ring); smooth to none at its edge.
 */
export function dimFalloff(distance, radius, inner = 0) {
  if (!(radius > 0) || distance >= radius) return 0;
  const mid = inner > 0 ? inner + 0.45 * (radius - inner) : 0.5 * radius;
  const rise = inner > 0 ? smoothstep(inner, mid, distance) : 1;
  return rise * (1 - smoothstep(mid, radius, distance));
}

/**
 * A relit colour (linear, any channel may pass 1) back into range by its brightest channel, so it
 * keeps its hue: a white card under gold light turns gold-white instead of staying a clipped white.
 * Light many times over leans to white as tone.mjs allows (D249), never all the way.
 */
export function relitRollOff(colour, tone = TONE) {
  const c = colour.map((v) => Math.max(0, Number(v) || 0));
  const peak = Math.max(...c);
  if (peak <= 1) return c;
  const lean = tone.whiten * smoothstep(tone.whitenFrom, tone.whitenTo, peak);
  return c.map((v) => (v / peak) * (1 - lean) + lean);
}

/** Inside the convex quad `corners` (either winding), by its edge signs. */
export function insideQuad(p, corners) {
  let sign = 0;
  for (let i = 0; i < 4; i += 1) {
    const a = corners[i];
    const b = corners[(i + 1) % 4];
    const cross = (b.x - a.x) * (p.y - a.y) - (b.y - a.y) * (p.x - a.x);
    if (cross === 0) continue;
    const s = Math.sign(cross);
    if (sign === 0) sign = s;
    else if (s !== sign) return false;
  }
  return true;
}

/**
 * Whether `light` reaches the table point `p` past `occluder`: the ray p → light crosses the
 * occluder's height at q; q inside the quad shadows p, unless p lies in the quad's own footprint
 * (that pixel is the card itself, lit).
 */
export function shadowed(p, light, occluder) {
  if (!(light.at.z > occluder.z) || !(occluder.z > 0)) return false;
  if (insideQuad(p, occluder.corners)) return false;
  const t = occluder.z / light.at.z;
  const q = { x: p.x + (light.at.x - p.x) * t, y: p.y + (light.at.y - p.y) * t };
  return insideQuad(q, occluder.corners);
}

/**
 * The light that reaches table point `p` (z 0, facing up) from every light, shadows applied: the
 * multiplier's added part, per channel.
 */
export function lightAt(p, lights, occluders = []) {
  const sum = [0, 0, 0];
  for (const light of lights) {
    const dx = light.at.x - p.x;
    const dy = light.at.y - p.y;
    const dz = light.at.z;
    const d = Math.hypot(dx, dy, dz);
    if (!(d > 0)) continue;
    const lambert = Math.max(0, dz / d);
    let reach = lightFalloff(d, light.radius) * lambert;
    if (!(reach > 0)) continue;
    if (occluders.some((occluder) => shadowed(p, light, occluder))) reach *= SHADOW.keep;
    for (let i = 0; i < 3; i += 1) sum[i] += light.rgb[i] * reach;
  }
  return sum;
}

/** The dims' per-channel factor at table point `p`. */
export function dimAt(p, dims) {
  const factor = [1, 1, 1];
  for (const dim of dims) {
    const amount = dim.amount * dimFalloff(Math.hypot(dim.at.x - p.x, dim.at.y - p.y), dim.radius, dim.inner);
    for (let i = 0; i < 3; i += 1) factor[i] *= 1 + (dim.tint[i] - 1) * amount;
  }
  return factor;
}

/**
 * A board colour (linear) at table point `p`, relit: dimmed, then each light adds its colour times
 * the surface's albedo (the board, at least LIT_FLOOR), rolled off. The shader's maths.
 */
export function relitColour(board, p, { lights = [], dims = [], occluders = [] } = {}) {
  const lit = lightAt(p, lights, occluders);
  const dim = dimAt(p, dims);
  return relitRollOff(board.map((b, i) => dim[i] * (b + Math.max(b, LIT_FLOOR) * lit[i])));
}

/**
 * Where a view ray meets the table (stage z = 0): `near` and `far` stage points of the pixel's ray.
 * Null when the ray runs parallel to the table or meets it behind the eye.
 */
export function stagePointOnTable(near, far) {
  const dz = far.z - near.z;
  if (Math.abs(dz) < 1e-9) return null;
  const t = -near.z / dz;
  if (!(t >= 0)) return null;
  return { x: near.x + (far.x - near.x) * t, y: near.y + (far.y - near.y) * t, z: 0 };
}

const f = (value) => Number(value).toFixed(4);

/** The relight fragment: the board copy, lit at each pixel's table point (`relitColour` in GLSL). */
export const RELIGHT_FRAGMENT = `
precision highp float;
uniform sampler2D uBoard;
uniform mat4 uInvViewProj;
uniform mat4 uWorldToStage;
uniform vec4 uLights[${MAX_LIGHTS}];
uniform vec3 uLightRgb[${MAX_LIGHTS}];
uniform int uLightCount;
uniform vec4 uDims[${MAX_DIMS}];
uniform vec4 uDimTint[${MAX_DIMS}];
uniform int uDimCount;
uniform vec4 uOccluderXY[${MAX_OCCLUDERS * 2}];
uniform float uOccluderZ[${MAX_OCCLUDERS}];
uniform int uOccluderCount;
in vec2 vUv;
out vec4 outColor;

vec3 toLinear(vec3 c) {
  return mix(c / 12.92, pow((c + 0.055) / 1.055, vec3(2.4)), step(vec3(0.04045), c));
}
vec3 toSrgb(vec3 c) {
  return mix(c * 12.92, 1.055 * pow(c, vec3(1.0 / 2.4)) - 0.055, step(vec3(0.0031308), c));
}
vec3 stageAt(float ndcZ) {
  vec4 world = uInvViewProj * vec4(vUv * 2.0 - 1.0, ndcZ, 1.0);
  return (uWorldToStage * vec4(world.xyz / world.w, 1.0)).xyz;
}
float edgeCross(vec2 a, vec2 b, vec2 p) {
  return (b.x - a.x) * (p.y - a.y) - (b.y - a.y) * (p.x - a.x);
}
// Soft inside test: 1 well inside the quad, 0 outside, a band of \`soft\` px at its edges.
float insideQuad(vec2 p, vec2 c0, vec2 c1, vec2 c2, vec2 c3, float soft) {
  float s0 = edgeCross(c0, c1, p) / max(length(c1 - c0), 1e-3);
  float s1 = edgeCross(c1, c2, p) / max(length(c2 - c1), 1e-3);
  float s2 = edgeCross(c2, c3, p) / max(length(c3 - c2), 1e-3);
  float s3 = edgeCross(c3, c0, p) / max(length(c0 - c3), 1e-3);
  float sgn = sign(s0 + s1 + s2 + s3);
  float m = min(min(s0 * sgn, s1 * sgn), min(s2 * sgn, s3 * sgn));
  return smoothstep(-soft * 0.5, soft * 0.5, m);
}
float falloff(float d, float r) {
  float k = d / r;
  if (k >= 1.0) return 0.0;
  float w = 1.0 - k * k * k * k;
  return w * w / (1.0 + 16.0 * k * k);
}
vec3 relitRollOff(vec3 c) {
  float peak = max(max(c.r, c.g), c.b);
  if (peak <= 1.0) return c;
  float lean = ${f(TONE.whiten)} * smoothstep(${f(TONE.whitenFrom)}, ${f(TONE.whitenTo)}, peak);
  return mix(c / peak, vec3(1.0), lean);
}
void main() {
  vec4 board = texture(uBoard, vUv);
  vec3 near = stageAt(-1.0);
  vec3 far = stageAt(1.0);
  float dz = far.z - near.z;
  float t = abs(dz) < 1e-6 ? -1.0 : -near.z / dz;
  if (t < 0.0) {
    outColor = board;
    return;
  }
  vec2 p = mix(near.xy, far.xy, t);
  vec3 lit = vec3(0.0);
  for (int i = 0; i < ${MAX_LIGHTS}; i++) {
    if (i >= uLightCount) break;
    vec3 L = uLights[i].xyz;
    float d = length(vec3(L.xy - p, L.z));
    if (d <= 0.0) continue;
    float reach = falloff(d, uLights[i].w) * max(0.0, L.z / d);
    if (reach <= 0.0) continue;
    for (int o = 0; o < ${MAX_OCCLUDERS}; o++) {
      if (o >= uOccluderCount) break;
      float z = uOccluderZ[o];
      if (z <= 0.0 || L.z <= z) continue;
      vec4 ab = uOccluderXY[o * 2];
      vec4 cd = uOccluderXY[o * 2 + 1];
      float soft = ${f(SHADOW.soft)} * length(ab.zw - ab.xy);
      float own = insideQuad(p, ab.xy, ab.zw, cd.xy, cd.zw, soft);
      vec2 q = p + (L.xy - p) * (z / L.z);
      float shade = insideQuad(q, ab.xy, ab.zw, cd.xy, cd.zw, soft) * (1.0 - own);
      reach *= 1.0 - shade * ${f(1 - SHADOW.keep)};
    }
    lit += uLightRgb[i] * reach;
  }
  vec3 dimFactor = vec3(1.0);
  for (int i = 0; i < ${MAX_DIMS}; i++) {
    if (i >= uDimCount) break;
    float d = length(uDims[i].xy - p);
    float inner = uDims[i].z;
    float radius = uDims[i].w;
    float mid = inner > 0.0 ? inner + 0.45 * (radius - inner) : 0.5 * radius;
    float rise = inner > 0.0 ? smoothstep(inner, mid, d) : 1.0;
    float amount = uDimTint[i].a * rise * (1.0 - smoothstep(mid, radius, d));
    dimFactor *= 1.0 + (uDimTint[i].rgb - 1.0) * amount;
  }
  vec3 base = toLinear(board.rgb);
  vec3 colour = dimFactor * (base + max(base, vec3(${f(LIT_FLOOR)})) * lit);
  outColor = vec4(toSrgb(relitRollOff(colour)), board.a);
}
`;

/** Emits for scripts/fx/check-element-shaders.mjs (the collectors draw nothing). */
export const lightSamples = () => [{ at: { x: 0, y: 0, z: 60 }, rgb: [2, 1.6, 0.4], radius: 300 }];
export const dimSamples = () => [{ at: { x: 0, y: 0, z: 0 }, radius: 300, inner: 60, amount: 0.4, tint: [0.3, 0.35, 0.5] }];
export const occluderSamples = () => [{ corners: [{ x: -50, y: -70 }, { x: 50, y: -70 }, { x: 50, y: 70 }, { x: -50, y: 70 }], z: 12 }];
