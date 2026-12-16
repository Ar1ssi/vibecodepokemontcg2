// Design 095 § D7: tube (light) and rod (matter) — lit round volumes swept along a polyline. Each
// segment is a camera-facing quad over its capsule. The fragment measures where it lies across
// the capsule (in radii), rebuilds the round normal there and lights it from the board's key
// direction (upper left, toward the camera): a Lambert body, a Fresnel rim and a glint, with grain
// running along the tube. A `tube` is light: a hot core, lit flanks and a short halo, blended by
// MAX so its joints meet without knots. A `rod` is matter: opaque, darker on its far flank, and
// writes depth so a bent rod and the cards in front of it occlude it properly.
import { NOISE_GLSL, SHARED_UNIFORMS_GLSL } from './element-glsl.mjs';
import { TUBE_ATTRIBUTES, TUBE_FLOATS, normalizeTubeSegment, packTubeSegment } from './tube.mjs';
import { defineInstancedKind } from './instanced-kind.js';

export const TUBE_CAPACITY = 2048;
export const ROD_CAPACITY = 1024;

const VERTEX = `
${SHARED_UNIFORMS_GLSL}
in vec4 iA;
in vec4 iB;
in vec4 iC;
in vec4 iD;
in vec4 iE;
out vec2 vView;
flat out vec2 vA;
flat out vec2 vB;
flat out vec2 vRadius;
flat out vec4 vC;
flat out vec4 vD;
flat out vec4 vE;
void main() {
  vec4 a = viewMatrix * (uStageToWorld * vec4(iA.xyz, 1.0));
  vec4 b = viewMatrix * (uStageToWorld * vec4(iB.xyz, 1.0));
  vec2 axis = b.xy - a.xy;
  float span = length(axis);
  vec2 dir = span > 1e-3 ? axis / span : vec2(1.0, 0.0);
  vec2 side = vec2(-dir.y, dir.x);
  float reach = max(iA.w, iB.w) * (1.0 + iE.z) + 1.0;
  float u = position.y + 0.5;
  vec4 at = mix(a, b, u);
  at.xy += dir * reach * (u * 2.0 - 1.0) + side * position.x * 2.0 * reach;
  vView = at.xy;
  // Lean toward the camera by the tube's own radius, so it is not cut by the card it lies over.
  at.xyz += normalize(-at.xyz) * max(iA.w, iB.w);
  gl_Position = projectionMatrix * at;
  vA = a.xy;
  vB = b.xy;
  vRadius = vec2(iA.w, iB.w);
  vC = iC;
  vD = iD;
  vE = iE;
}
`;

const fragment = (matter) => `
${SHARED_UNIFORMS_GLSL}
in vec2 vView;
flat in vec2 vA;
flat in vec2 vB;
flat in vec2 vRadius;
flat in vec4 vC;
flat in vec4 vD;
flat in vec4 vE;
out vec4 fragColor;
${NOISE_GLSL}
void main() {
  vec2 ab = vB - vA;
  float len2 = max(dot(ab, ab), 1e-6);
  float h = clamp(dot(vView - vA, ab) / len2, 0.0, 1.0);
  float span = sqrt(len2);
  vec2 dir = ab / span;
  vec2 side = vec2(-dir.y, dir.x);
  float r = max(mix(vRadius.x, vRadius.y, h), 0.25);
  vec2 off = vView - (vA + ab * h);
  vec2 q = vec2(dot(off, side), dot(off, dir)) / r;
  float d = length(q);
  // The round normal across the tube (view space: +z toward the camera).
  vec3 n = normalize(vec3(side * q.x + dir * q.y, sqrt(max(0.0, 1.0 - min(d * d, 1.0)))));
  vec3 L = normalize(vec3(-0.45, 0.55, 0.7));
  // A groove (a crack, a seam) is the rod turned inside out: lit on its far wall, shaded near.
  if (vE.z < 0.0) n.xy = -n.xy;
  float lambert = max(0.0, dot(n, L));
  float rim = pow(1.0 - n.z, 3.0);
  float glint = pow(max(0.0, dot(reflect(-L, n), vec3(0.0, 0.0, 1.0))), 28.0);
  float seed = vD.w;
  float along = (vE.x + h * span) / r;
  float grain = elFbm(vec3(along * 0.45 - uTime * vE.y, q.x * 1.6, seed));
  float textured = mix(1.0, 0.7 + 0.6 * grain, vE.w);
  float aa = max(fwidth(d), 1e-3);
  float cover = 1.0 - smoothstep(1.0 - aa, 1.0 + aa, d);
  vec3 body = vC.rgb;
  vec3 hot = vD.rgb;
${
  matter
    ? `  // Matter: a lit solid. The far flank falls into its own shade; a glint and a rim catch the light.
  vec3 colour = body * (0.3 + 0.75 * lambert) * textured + hot * (glint * 0.55 + rim * 0.22);
  float alpha = cover * vC.a;
  if (alpha <= 0.004) discard;
  fragColor = vec4(colour * alpha, alpha);`
    : `  // Light: a hot core, flanks lit from the key side, a rim, and a short halo outside.
  float core = pow(max(0.0, 1.0 - d), 1.6);
  vec3 inside = body * (0.45 + 0.6 * lambert) * textured + hot * (core * 1.1 + rim * 0.55 + glint * 0.5);
  float halo = d > 1.0 && vE.z > 0.0 ? exp(-(d - 1.0) * 3.0 / vE.z) * 0.32 : 0.0;
  vec3 colour = (inside * cover + body * halo * (1.0 - cover)) * vC.a;
  if (max(colour.r, max(colour.g, colour.b)) <= 0.002) discard;
  fragColor = vec4(colour, 0.0);`
}
}
`;

/** @param {{ three: object, textures: object, uniforms: object, layer: number, debug?: Function }} options */
export function defineTube(options) {
  const kind = defineInstancedKind({
    ...options,
    kind: 'tube',
    floats: TUBE_FLOATS,
    attributes: TUBE_ATTRIBUTES,
    capacity: TUBE_CAPACITY,
    vertexShader: VERTEX,
    fragmentShader: fragment(false),
    blend: 'add',
    renderOrder: 33,
    normalize: normalizeTubeSegment,
    pack: packTubeSegment,
  });
  // Brightest wins, as for the bolt: a bent tube's segments overlap at every joint.
  const { three } = options;
  const material = kind.object3d.material;
  material.blendEquation = three.MaxEquation;
  material.blendEquationAlpha = three.MaxEquation;
  return kind;
}

/** @param {{ three: object, textures: object, uniforms: object, layer: number, debug?: Function }} options */
export function defineRod(options) {
  return defineInstancedKind({
    ...options,
    kind: 'rod',
    floats: TUBE_FLOATS,
    attributes: TUBE_ATTRIBUTES,
    capacity: ROD_CAPACITY,
    vertexShader: VERTEX,
    fragmentShader: fragment(true),
    blend: 'over',
    depthWrite: true,
    renderOrder: 26,
    // A rod has no halo; `groove: true` packs it as a recess (glow −1).
    normalize: (params) => {
      const row = normalizeTubeSegment(params);
      return row ? { ...row, glow: params.groove ? -1 : 0 } : null;
    },
    pack: packTubeSegment,
  });
}
