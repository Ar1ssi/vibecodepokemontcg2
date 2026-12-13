// Design 095 § D6 G2: the `glyph` drawer's material sigils as lit volumes, one per type that drew
// its sigil as a filled outline: ghost's slit eyes in a shadow, poison's venom pool with bubbles
// rising, ground's glowing fissure, fighting's barrage of impacts, steel's locking glint. Each is
// built from the same pieces as the canvas one (its pose helpers), as tubes, rods, smoke, sprites
// and light on the board.
import { eyeOpenness, slitEyes } from '../materials/ghost.js';
import { bubbleRise, poolSpread } from '../materials/poison.js';
import { fissureSeams } from '../materials/ground.js';
import { barrageStamps } from '../materials/fighting.js';
import { elementKit } from './_kit.js';
import { alphaOf, emit, rgb01, stageLen, stageOf } from './_emit.js';
import { emitGlow, emitLightAt, emitPath, emitSphere, volumeColours } from './_volumes.js';

const TAU = Math.PI * 2;
/** Where the poison pool and the ground fissure sit below the glyph's centre, × r, and their squash. */
const POOL_DROP = 0.45;
const POOL_SQUASH = 0.42;
const IMPACT_TEXTURE = 'TEX_VFX_ImpactSpikes_White.webp';

/** A quadratic curve from p0 through control c to p1, as `n` + 1 points. */
const curve = (p0, c, p1, n = 8) =>
  Array.from({ length: n + 1 }, (_, i) => {
    const t = i / n;
    const u = 1 - t;
    return [u * u * p0[0] + 2 * u * t * c[0] + t * t * p1[0], u * u * p0[1] + 2 * u * t * c[1] + t * t * p1[1]];
  });

/** Ghost: two slit eyes opening in a shadow — glowing lids, dark pupils, violet light. */
function ghostSigil(ctx, x, y, r, s) {
  const open = eyeOpenness(s);
  if (!(r > 0) || !(open > 0)) return;
  const c = volumeColours(this.base.palette);
  const a = Math.min(1, open * 2);
  emit(ctx, 'smoke', { at: stageOf(ctx, x, y), radius: stageLen(ctx, r * 1.1), alpha: alphaOf(ctx, 0.85 * a), seed: r * 0.3, tint: c.deep, light: c.body, density: 0.7, rise: 0.15, glow: 0.2 });
  for (const eye of slitEyes(x, y, r, open)) {
    for (const lid of [eye.top, eye.bottom]) {
      const path = curve(eye.inner, lid, eye.outer);
      const mid = Math.floor(path.length / 2);
      const look = { body: c.hot, hot: c.core, alpha: a, flow: 0.8, glow: 1.4, seed: lid[0] };
      emitPath(ctx, path.slice(0, mid + 1), { ...look, radius: r * 0.012, radiusEnd: r * 0.05 });
      emitPath(ctx, path.slice(mid), { ...look, radius: r * 0.05, radiusEnd: r * 0.012 });
    }
    emitSphere(ctx, eye.pupil.x, eye.pupil.y, Math.max(eye.pupil.rx, eye.pupil.ry) * 0.9, { body: c.deep, hot: c.hot, alpha: a, dz: r * 0.02 });
  }
  emitLightAt(ctx, x, y, c.hot, 1.6 * a, { rise: 0.35, radius: 1.4 });
}

/** Poison: a venom pool of glossy globs spreading low on the card, hollow bubbles rising out of it. */
function poisonSigil(ctx, x, y, r, s) {
  const spread = poolSpread(s);
  if (!(r > 0) || !(spread > 0)) return;
  const c = volumeColours(this.base.palette);
  const px = x;
  const py = y + r * POOL_DROP;
  const globs = 7;
  for (let k = 0; k < globs; k += 1) {
    const angle = (k / globs) * TAU + 0.4;
    const reach = k === 0 ? 0 : r * spread * 0.55;
    emitSphere(ctx, px + Math.cos(angle) * reach, py + Math.sin(angle) * reach * POOL_SQUASH, r * spread * (k === 0 ? 0.42 : 0.26), { body: c.body, hot: c.core, alpha: 0.95, seed: k, grain: 0.2 });
  }
  for (const b of bubbleRise(s, r)) {
    emitPath(ctx, [[px + b.dx - b.radius * 0.01, py + b.dy, r * 0.25], [px + b.dx + b.radius * 0.01, py + b.dy, r * 0.25]], {
      kind: 'tube',
      radius: b.radius,
      body: c.body.map((v) => v * 0.4),
      hot: c.hot,
      alpha: b.alpha,
      glow: 0.4,
      grain: 0,
    });
  }
  emitLightAt(ctx, px, py, c.body, 1.2 * spread, { rise: 0.3, radius: 1.3 });
}

/** Ground: the ground splitting — recessed seams with heat glowing inside, a pool of light, dust. */
function groundSigil(ctx, x, y, r, s) {
  const { spread, seams } = fissureSeams(s, r);
  if (!(spread > 0)) return;
  const c = volumeColours(this.base.palette);
  const px = x;
  const py = y + r * POOL_DROP;
  const pulse = 0.75 + 0.25 * Math.sin(Math.min(1, Math.max(0, s)) * TAU * 3);
  for (const line of seams) {
    const path = line.map(([dx, dy]) => [px + dx, py + dy]);
    emitPath(ctx, path, { kind: 'rod', groove: true, radius: r * 0.045, radiusEnd: r * 0.015, body: c.deep, hot: c.body, alpha: 1, grain: 0.6 });
    emitPath(ctx, path, { radius: r * 0.016, radiusEnd: r * 0.004, body: c.hot, hot: c.core, alpha: 0.8 * pulse, glow: 1.6, flow: 0.6 });
  }
  emitGlow(ctx, px, py, r * 0.8 * spread, c.hot, 0.5 * pulse);
  emitLightAt(ctx, px, py, c.hot, 1.4 * spread * pulse, { rise: 0.25, radius: 1.3 });
}

/** Fighting: the barrage — each impact a spiked flash and a ring of force, lighting the card as it lands. */
function fightingSigil(ctx, x, y, r, s) {
  const c = volumeColours(this.base.palette);
  for (const stamp of barrageStamps(s, r)) {
    const sx = x + stamp.dx;
    const sy = y + stamp.dy;
    const colour = c.hot.map((v, i) => v + (c.core[i] - v) * stamp.hot);
    emit(ctx, 'sprite', { texture: IMPACT_TEXTURE, at: stageOf(ctx, sx, sy), size: stageLen(ctx, stamp.r * 2.2), colour: colour.map((v) => v * 1.2), alpha: alphaOf(ctx, stamp.alpha), rotation: stamp.dx * 7 });
    emitPath(ctx, ellipsePath(sx, sy, stamp.r * (1.3 - 0.5 * stamp.alpha)), { radius: stamp.r * 0.07, body: c.body, hot: colour, alpha: stamp.alpha * 0.8, closed: true, glow: 1 });
    emitLightAt(ctx, sx, sy, colour, 1.4 * stamp.alpha, { rise: 0.2, radius: 0.9 });
  }
}

const ellipsePath = (x, y, r) => Array.from({ length: 20 }, (_, i) => [x + Math.cos((i / 20) * TAU) * r, y + Math.sin((i / 20) * TAU) * r * 0.6]);

/** Steel: a cool glint that flares and turns as it locks — four tapered rays of light round a hot core. */
function steelSigil(ctx, x, y, r, s) {
  if (!(r > 0)) return;
  const c = volumeColours(this.base.palette);
  const lock = Math.sin(Math.PI * Math.max(0, Math.min(1, s)));
  if (!(lock > 0)) return;
  const turn = (45 * s * Math.PI) / 180;
  const reach = r * (0.35 + 0.45 * lock);
  for (let k = 0; k < 4; k += 1) {
    const a = turn + (k * Math.PI) / 2;
    emitPath(ctx, [[x, y], [x + Math.cos(a) * reach, y + Math.sin(a) * reach]], { radius: reach * 0.1, radiusEnd: reach * 0.01, body: c.hot, hot: rgb01(this.base.palette.white ?? this.base.palette.core), alpha: 0.9 * lock, glow: 1.2 });
  }
  emitGlow(ctx, x, y, r * 0.9, c.body, 0.45 * lock, { light: 1.2 });
}

export const ghostSigilKit = elementKit({ sigil: ghostSigil });
export const poisonSigilKit = elementKit({ sigil: poisonSigil });
export const groundSigilKit = elementKit({ sigil: groundSigil });
export const fightingSigilKit = elementKit({ sigil: fightingSigil });
export const steelSigilKit = elementKit({ sigil: steelSigil });
