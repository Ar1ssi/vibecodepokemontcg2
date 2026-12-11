// Design 095 § D6: lit volumes for every type. The design 065/092 units (a blade, a hoop, a hex
// cell, a star, a crystal facet, a spiked ball, a fist, a coin, a berry, a butterfly) and the
// helpers the drawers' element overrides share: a path as a `tube` (light) or `rod` (matter), a
// ring, a sphere. Each unit is built from real volumes — capsules, tori, tumbling meshes — lit from
// the board's key light, instead of a filled outline on the GPU canvas.
import { tubeSegments } from '../../../../board3d/fx/elements/tube.mjs';
import { alphaOf, dissolveOf, emit, rgb01, stageAngle, stageLen, stageOf } from './_emit.js';

const TAU = Math.PI * 2;
const DEG = Math.PI / 180;
const GLOW_TEXTURE = 'TEX_VFX_Gradient_Radial.webp';
const WING_TEXTURE = 'T_VFX_Fairy_Petal_Soft_2x2.webp';

/** A kit palette (0–255) as the 0–1 colours a volume takes. */
export const volumeColours = (palette) => ({
  deep: rgb01(palette?.deep),
  body: rgb01(palette?.body),
  hot: rgb01(palette?.hot),
  core: rgb01(palette?.core ?? palette?.hot),
});

/**
 * A path in the kit's space (`points` [x, y] or [x, y, dz] with dz extra height in kit px) as a
 * `tube` (light) or `rod` (matter) through the ctx's transform and lift. Radii are kit px.
 * @returns {number} segments queued
 */
export function emitPath(ctx, points, { kind = 'tube', radius, radiusEnd = radius, alpha = 1, ...rest }) {
  if (!(radius >= 0) || !(alpha > 0) || !Array.isArray(points) || points.length < 2) return 0;
  const scale = ctx.stageScale?.() ?? 1;
  const stage = points.map(([x, y, dz = 0]) => {
    const at = stageOf(ctx, x, y);
    return { x: at.x, y: at.y, z: at.z + dz * scale };
  });
  let queued = 0;
  for (const segment of tubeSegments(stage, { radius: Math.max(0.3, radius * scale), radiusEnd: Math.max(0, radiusEnd * scale), alpha: alphaOf(ctx, alpha), ...rest })) {
    queued += emit(ctx, kind, segment) ? 1 : 0;
  }
  return queued;
}

/** Points round an ellipse in the kit's space: centre, radii, its turn (deg) and a tilt that lifts its far side. */
export function ellipsePoints(x, y, rx, ry, { turnDeg = 0, tilt = 0, count = 28, from = 0, to = TAU } = {}) {
  const turn = turnDeg * DEG;
  const points = [];
  const closed = Math.abs(to - from - TAU) < 1e-9;
  const n = closed ? count : count + 1;
  for (let i = 0; i < n; i += 1) {
    const t = from + ((to - from) * i) / count;
    const px = Math.cos(t) * rx;
    const py = Math.sin(t) * ry;
    points.push([x + px * Math.cos(turn) - py * Math.sin(turn), y + px * Math.sin(turn) + py * Math.cos(turn), -Math.sin(t) * tilt]);
  }
  return points;
}

/** A lit ball of matter at (x, y): a rod too short to have a length, which is a sphere. */
export function emitSphere(ctx, x, y, r, { body, hot, alpha = 1, seed = 0, dz = 0, grain = 0.3 }) {
  return emitPath(ctx, [[x - r * 0.01, y, dz], [x + r * 0.01, y, dz]], { kind: 'rod', radius: r, body, hot, alpha, seed, grain });
}

/** A soft light sprite (additive) and, with `light`, a light on the board under it. */
export function emitGlow(ctx, x, y, r, colour, alpha, { light = 0 } = {}) {
  if (!(r > 0) || !(alpha > 0)) return;
  const at = stageOf(ctx, x, y);
  emit(ctx, 'sprite', { texture: GLOW_TEXTURE, at, size: stageLen(ctx, r) * 2, colour, alpha: alphaOf(ctx, alpha) * 0.5, dissolve: dissolveOf(ctx) });
  if (light > 0) {
    const unit = ctx.stageUnit?.() ?? 100;
    emit(ctx, 'light', { at: { ...at, z: at.z + 0.3 * unit }, rgb: colour.map((v) => v * light * alphaOf(ctx, alpha)), radius: Math.max(stageLen(ctx, r) * 3, unit * 0.8) });
  }
}

/** A light on the board at the kit point (x, y), `rise` card heights over it. */
export function emitLightAt(ctx, x, y, rgb, strength, { rise = 0.3, radius = 1.5 } = {}) {
  if (!(strength > 0)) return;
  const unit = ctx.stageUnit?.() ?? 100;
  const at = stageOf(ctx, x, y);
  emit(ctx, 'light', { at: { ...at, z: at.z + rise * unit }, rgb: rgb.map((v) => v * strength), radius: radius * unit });
}

// ---- units ----------------------------------------------------------------------------------

/** Forward (along the heading) and across, as kit-space offsets. */
const frame = (x, y, angleDeg) => {
  const a = angleDeg * DEG;
  const ux = Math.cos(a);
  const uy = Math.sin(a);
  return (along, across) => [x + ux * along - uy * across, y + uy * along + ux * across];
};

/** A blade bent across its heading, tapering to both tips (Tachyon Cutter, Psycho Cut). */
function crescent(ctx, { x, y, r, headingDeg, alpha, seed }, c) {
  const at = frame(x, y, headingDeg);
  const points = [];
  for (let i = 0; i <= 14; i += 1) {
    const t = -1 + (2 * i) / 14;
    points.push([...at(r * 0.6 * (1 - t * t) - r * 0.2, r * t), 0]);
  }
  const mid = Math.floor(points.length / 2);
  const look = { body: c.body, hot: c.hot, alpha, seed, flow: 2.5, glow: 0.9, grain: 0.4 };
  emitPath(ctx, points.slice(0, mid + 1), { ...look, radius: r * 0.02, radiusEnd: r * 0.2 });
  emitPath(ctx, points.slice(mid), { ...look, radius: r * 0.2, radiusEnd: r * 0.02 });
}

/** A hoop of light, seen tilted: a torus. */
function hoop(ctx, { x, y, r, headingDeg, alpha, seed, time = 0 }, c) {
  emitPath(ctx, ellipsePoints(x, y, r, r * 0.55, { turnDeg: headingDeg + 90, tilt: r * 0.25 }), {
    radius: r * 0.13,
    body: c.body,
    hot: c.hot,
    alpha,
    seed,
    closed: true,
    flow: 1.5 + 0.2 * Math.sin(time),
    glow: 1,
  });
}

/** A hex cell: a bevelled plate of light — its rim a tube, its face a soft glow. */
function hex(ctx, { x, y, r, headingDeg, alpha, seed }, c) {
  const points = [];
  for (let i = 0; i < 6; i += 1) {
    const a = (headingDeg + 30 + i * 60) * DEG;
    points.push([x + Math.cos(a) * r, y + Math.sin(a) * r, 0]);
  }
  emitPath(ctx, points, { radius: r * 0.11, body: c.body, hot: c.hot, alpha, seed, closed: true, glow: 0.8, grain: 0.3 });
  emitGlow(ctx, x, y, r * 0.95, c.body, alpha * 0.6);
}

/** A five-point star of light: tapered rays round a hot core. */
function star(ctx, { x, y, r, headingDeg, alpha, seed }, c, s = 0) {
  const spin = headingDeg + 180 * s;
  for (let k = 0; k < 5; k += 1) {
    const a = (spin - 90 + k * 72) * DEG;
    emitPath(ctx, [[x, y, 0], [x + Math.cos(a) * r, y + Math.sin(a) * r, 0]], { radius: r * 0.26, radiusEnd: r * 0.03, body: c.body, hot: c.hot, alpha, seed: seed + k, glow: 0.7 });
  }
  emitGlow(ctx, x, y, r * 0.8, c.hot, alpha * 0.7);
}

/** A crystal facet: a glossy stone stretched along its heading. */
function facet(ctx, { x, y, r, headingDeg, alpha, seed, time = 0 }, c) {
  emit(ctx, 'debris', {
    at: stageOf(ctx, x, y),
    size: stageLen(ctx, r) * 0.55,
    alpha: alphaOf(ctx, alpha),
    seed,
    colour: c.body,
    light: c.hot,
    stretch: 2,
    headingDeg: stageAngle(ctx, headingDeg),
    spin: time * 2 + seed,
    gloss: 0.85,
    smooth: 0.1,
    dissolve: dissolveOf(ctx),
  });
}

/** A spiked ball: a dark round core and spikes standing out of it all round. */
function spiked(ctx, { x, y, r, headingDeg, alpha, seed, time = 0 }, c) {
  const at = stageOf(ctx, x, y);
  const size = stageLen(ctx, r);
  emit(ctx, 'debris', { at, size: size * 0.5, alpha: alphaOf(ctx, alpha), seed, colour: c.deep, light: c.hot, smooth: 0.7, gloss: 0.4, spin: time, dissolve: dissolveOf(ctx) });
  for (let k = 0; k < 7; k += 1) {
    const a = headingDeg + k * (360 / 7) + time * 40;
    const spike = frame(x, y, a)(r * 0.62, 0);
    emit(ctx, 'debris', {
      at: stageOf(ctx, spike[0], spike[1]),
      size: size * 0.16,
      alpha: alphaOf(ctx, alpha),
      seed: seed + k,
      colour: c.body,
      light: c.hot,
      stretch: 3,
      headingDeg: stageAngle(ctx, a),
      gloss: 0.5,
      dissolve: dissolveOf(ctx),
    });
  }
}

/** A berry: a glossy fruit and a stalk. */
function berry(ctx, { x, y, r, headingDeg, alpha, seed }, c) {
  emitSphere(ctx, x, y, r * 0.7, { body: c.body, hot: c.core, alpha, seed, grain: 0.15 });
  const stalk = frame(x, y, headingDeg - 90);
  emitPath(ctx, [[...stalk(r * 0.55, 0), r * 0.2], [...stalk(r * 0.95, r * 0.15), r * 0.3]], { kind: 'rod', radius: r * 0.08, radiusEnd: r * 0.05, body: c.deep, hot: c.body, alpha, seed });
}

/** A gold coin rocking about its upright: a lit rim and a lit face. */
function coin(ctx, { x, y, r, headingDeg, alpha, seed }, c, s = 0) {
  const rock = Math.cos(headingDeg * DEG + s * TAU * 1.5);
  const squash = 0.62 + 0.38 * Math.abs(rock);
  emitPath(ctx, ellipsePoints(x, y, r * squash, r, { count: 22 }), { kind: 'rod', radius: r * 0.12, body: c.body, hot: c.core, alpha, seed, closed: true, grain: 0.1 });
  emitGlow(ctx, x, y, r * 0.85 * squash, c.hot, alpha * 0.9);
}

/** A fist of capsules: the back of the hand, four finger rolls across its front, a thumb. */
function fist(ctx, { x, y, r, headingDeg, alpha, seed }, c) {
  const at = frame(x, y, headingDeg);
  const look = { kind: 'rod', body: c.body, hot: c.hot, alpha, seed, grain: 0.2 };
  emitPath(ctx, [[...at(-r * 0.55, 0), r * 0.1], [...at(r * 0.05, 0), r * 0.12]], { ...look, radius: r * 0.42 });
  for (let k = 0; k < 4; k += 1) {
    const across = -r * 0.36 + k * r * 0.24;
    emitPath(ctx, [[...at(r * 0.28, across), r * 0.16], [...at(r * 0.52, across), r * 0.16]], { ...look, radius: r * 0.13, body: c.hot, hot: c.core, seed: seed + k });
  }
  emitPath(ctx, [[...at(-r * 0.1, -r * 0.42), r * 0.18], [...at(r * 0.22, -r * 0.5), r * 0.2]], { ...look, radius: r * 0.12 });
  emitGlow(ctx, x, y, r * 1.3, c.body, alpha * 0.4);
}

/** A butterfly: two pairs of wings (soft petal sprites) flapping round a rod of a body. */
function butterfly(ctx, { x, y, r, headingDeg, alpha, seed, time = 0 }, c) {
  const at = frame(x, y, headingDeg);
  const flap = 0.55 + 0.45 * Math.abs(Math.sin(time * 9 + seed));
  emitPath(ctx, [[...at(-r * 0.4, 0), r * 0.1], [...at(r * 0.4, 0), r * 0.1]], { kind: 'rod', radius: r * 0.09, radiusEnd: r * 0.05, body: c.deep, hot: c.body, alpha, seed });
  for (const [along, across, size, frameIndex] of [
    [r * 0.1, -r * 0.45, 0.85, 0],
    [r * 0.1, r * 0.45, 0.85, 1],
    [-r * 0.3, -r * 0.35, 0.6, 2],
    [-r * 0.3, r * 0.35, 0.6, 3],
  ]) {
    const [wx, wy] = at(along, across * flap);
    emit(ctx, 'sprite', {
      texture: WING_TEXTURE,
      at: stageOf(ctx, wx, wy),
      size: stageLen(ctx, r) * size,
      aspect: flap,
      rotation: stageAngle(ctx, headingDeg + (across < 0 ? -60 : 60)),
      colour: c.body.map((v) => v * 1.2),
      alpha: alphaOf(ctx, alpha),
      frame: frameIndex,
      blend: 'over',
      channel: 'a',
    });
  }
}

const UNIT_VOLUMES = Object.freeze({ crescent, hoop, hex, star, facet, spiked, berry, coin, fist, maxFist: fist, butterfly });

/**
 * Design 095: unit `unit` as lit volumes in `palette` at `body` ({ x, y, r, headingDeg, time, seed,
 * alpha }, kit space). False when the unit has no volume form (the caller draws it on the canvas).
 */
export function emitUnitVolume(ctx, unit, body, palette, s = 0) {
  const draw = UNIT_VOLUMES[unit];
  if (!draw || !(body?.r > 0) || !(body.alpha > 0)) return Boolean(draw);
  draw(ctx, { seed: 0, headingDeg: 0, ...body }, volumeColours(palette), s);
  return true;
}

export const UNIT_VOLUME_NAMES = Object.freeze(Object.keys(UNIT_VOLUMES));
