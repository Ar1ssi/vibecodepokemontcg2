// Design 079 slice 6: the rock, ground and grass element kits. Rock and ground are solid: their
// boulders and clods become real tumbling 3-D stones (debris), their spires, shards and spikes
// stretched stones along the tongue, a thrown rock a stone trailing dust, and their smoke beats
// dust. Grass leaves become TCG Live leaf sprites turned along the leaf. Larger than the canvas
// shapes (user: bigger effects, 2026-10-29).
import { elementKit } from './_kit.js';
import { energyElements } from './energy.js';
import { smokeBeats } from './_smoke.js';
import { alphaOf, dissolveOf, emit, rgb01, stageAngle, stageLen, stageOf } from './_emit.js';
// design 092 ground-rock-steel
import { monolithBase } from '../move-drawers.js';
import { monolithPose } from '../max/ground-rock-steel-poses.mjs';

export const EARTH_SCALE = Object.freeze({ body: 1.25, projectile: 1.35, shard: 1.3, leaf: 1.5 });
const MAX_STRETCH = 4;
// Design 089: a rock tongue wider than `over` card heights is a column of earth (Earthquake's
// pillar: 0.7 wide, 2.1 tall). One stone that size is a boulder that buries the struck card and
// its damage; it is drawn as a crown of spires instead, each `width` of the tongue's width, set
// `across` it (in tongue widths), `length` of its length and leaning `lean` degrees outward.
const SPIRES = Object.freeze({
  over: 0.42,
  width: 0.36,
  each: Object.freeze([
    Object.freeze({ across: -0.36, length: 0.62, lean: -13 }),
    Object.freeze({ across: -0.1, length: 1, lean: -3 }),
    Object.freeze({ across: 0.16, length: 0.84, lean: 5 }),
    Object.freeze({ across: 0.38, length: 0.55, lean: 14 }),
  ]),
});
// Design 089: a tongue longer than this many of its own widths is a sweep (a slash arc), not one
// leaf: it is drawn as leaves of LEAF_ASPECT widths strung along it. One sprite stretched over a
// whole slash was a leaf half a card long.
const SWEEP_ASPECT = 6;
const LEAF_ASPECT = 3.2;
const MAX_SWEEP_LEAVES = 6;
const DUST_PUFFS = 3;
// Design 089: a stone darkens the cloth under it. `reach` is how far up (in stone sizes) the
// shadow lasts: a stone thrown high leaves none. It rides `clear` px up, over the card faces.
const SHADOW = Object.freeze({ texture: 'TEX_VFX_Gradient_Radial.webp', size: 3.1, alpha: 0.42, reach: 5, clear: 7 });

/** The contact shadow of a stone of `size` px whose foot is over `foot` (stage px, its height in z). */
function stoneShadow(ctx, foot, size, alpha, heightPx = 0) {
  const near = 1 - Math.min(1, Math.max(0, heightPx) / (size * SHADOW.reach));
  if (!(near > 0) || !(alpha > 0)) return;
  emit(ctx, 'sprite', {
    texture: SHADOW.texture,
    at: { x: foot.x, y: foot.y, z: SHADOW.clear },
    size: size * SHADOW.size,
    colour: [0, 0, 0],
    alpha: alpha * SHADOW.alpha * near,
    blend: 'over',
  });
}

const LEAF_TEXTURE = 'T_VFX_Leaves_2x2.webp';
const PETAL_TEXTURE = 'T_VFX_Fairy_Petal_Soft_2x2.webp';
const DEG = Math.PI / 180;

/** A stone kit in a palette role: `look(palette)` → `{ colour, light, dust }` (0–1 rgb). */
function stoneKit(look) {
  const lookOf = (kit) => look(kit.palette, kit.smoke);

  /** A boulder or clod: one stone, its tumble fixed by its size so it holds still. */
  function body(ctx, x, y, r, alpha) {
    if (!(r > 0) || !(alpha > 0)) return;
    const { colour, light } = lookOf(this.base);
    const at = stageOf(ctx, x, y);
    stoneShadow(ctx, at, stageLen(ctx, r) * EARTH_SCALE.body, alphaOf(ctx, alpha), at.z);
    emit(ctx, 'debris', {
      at,
      size: stageLen(ctx, r) * EARTH_SCALE.body,
      alpha: alphaOf(ctx, alpha),
      seed: r * 0.37,
      spin: r * 0.11,
      colour,
      light,
      dissolve: dissolveOf(ctx),
    });
  }

  /** One stretched stone from (spec.x, spec.y) along spec.angleDeg, its root on that point. */
  function stone(ctx, kit, spec, alpha, maxStretch = MAX_STRETCH) {
    const { colour, light } = lookOf(kit);
    const stretch = Math.min(maxStretch, Math.max(1, spec.length / spec.width));
    // A stone whose stretch is capped is shorter than its tongue: it stands on the tongue's root,
    // not at the tongue's middle (where it hung in the air).
    const mid = 0.5 * Math.min(spec.length, spec.width * EARTH_SCALE.shard * stretch);
    // A spire throws its shadow at its root, where it leaves the ground.
    const root = stageOf(ctx, spec.x, spec.y);
    stoneShadow(ctx, root, stageLen(ctx, spec.width) * 0.5 * EARTH_SCALE.shard, alphaOf(ctx, alpha), root.z);
    emit(ctx, 'debris', {
      at: stageOf(ctx, spec.x + Math.cos(spec.angleDeg * DEG) * mid, spec.y + Math.sin(spec.angleDeg * DEG) * mid),
      size: stageLen(ctx, spec.width) * 0.5 * EARTH_SCALE.shard,
      stretch,
      headingDeg: stageAngle(ctx, spec.angleDeg),
      alpha: alphaOf(ctx, alpha),
      seed: spec.seed ?? 0,
      spin: (spec.seed ?? 0) * 0.7,
      colour,
      light,
      dissolve: dissolveOf(ctx),
    });
  }

  /** A spire, shard or spike from (spec.x, spec.y) along spec.angleDeg; a wide one is a crown of spires. */
  function tongue(ctx, spec, { alpha = 1 } = {}) {
    if (!(spec?.length > 0) || !(spec.width > 0) || !(alpha > 0)) return;
    const cardHeight = ctx.stageUnit?.() ?? 0;
    if (!(cardHeight > 0) || stageLen(ctx, spec.width) * EARTH_SCALE.shard <= cardHeight * SPIRES.over) {
      stone(ctx, this.base, spec, alpha);
      return;
    }
    const cos = Math.cos(spec.angleDeg * DEG);
    const sin = Math.sin(spec.angleDeg * DEG);
    SPIRES.each.forEach((spire, index) => {
      stone(
        ctx,
        this.base,
        {
          x: spec.x - sin * spire.across * spec.width,
          y: spec.y + cos * spire.across * spec.width,
          angleDeg: spec.angleDeg + spire.lean,
          length: spec.length * spire.length,
          width: spec.width * SPIRES.width,
          seed: (spec.seed ?? 0) + index * 1.3,
        },
        alpha,
        // The shorter spires are shorter stones too (the cap alone would level them all).
        Math.max(1, MAX_STRETCH * spire.length)
      );
    });
  }

  /** A thrown rock: a stone tumbling with time along its heading, dust trailing behind. */
  function projectile(ctx, { x, y, r, headingDeg = 0, time = 0, seed = 0, alpha = 1, tongues = DUST_PUFFS }) {
    if (!(r > 0) || !(alpha > 0)) return;
    const { colour, light, dust } = lookOf(this.base);
    const at = stageOf(ctx, x, y);
    const size = stageLen(ctx, r) * EARTH_SCALE.projectile;
    const back = stageAngle(ctx, headingDeg) * DEG + Math.PI;
    const a = alphaOf(ctx, alpha);
    const dissolve = dissolveOf(ctx);
    for (let k = 0; k < Math.max(0, tongues); k += 1) {
      const phase = (((time * 1.8 + k / Math.max(1, tongues) + seed * 0.19) % 1) + 1) % 1;
      const distance = size * (1 + phase * 2.4);
      emit(ctx, 'smoke', {
        at: { x: at.x + Math.cos(back) * distance, y: at.y + Math.sin(back) * distance, z: at.z * (1 - 0.5 * phase) },
        radius: size * (0.7 + 0.7 * phase),
        alpha: a * (1 - phase) * 0.7,
        seed: seed + k * 1.9,
        tint: dust,
        light,
        density: 0.5,
        rise: 0.5,
        dissolve,
      });
    }
    stoneShadow(ctx, at, size, a, at.z);
    emit(ctx, 'debris', { at, size, alpha: a, seed, spin: time * 4 + seed, colour, light, dissolve });
  }

  // design 092 ground-rock-steel: the monolith as one real slab of stone (a stone stretched up the
  // screen, falling onto its foot), its contact shadow tightening as it nears, and dust thrown out
  // round its foot as it lands.
  const MONOLITH_DUST = 5;
  function monolith(ctx, lane, s, info) {
    const pose = monolithPose(s, lane.h, { ...info.params, beatMs: info.beatMs });
    if (!(pose.alpha > 0)) return true;
    const { colour, light, dust } = look(info.material.palette, info.material.smoke);
    const base = monolithBase(lane, info.params);
    const a = alphaOf(ctx, pose.alpha);
    const dissolve = dissolveOf(ctx);
    const w = pose.w * pose.scale;
    const half = stageLen(ctx, w) / 2;
    stoneShadow(ctx, stageOf(ctx, base.x, base.y), half * (1.1 + 0.7 * (1 - pose.shadow)), a * pose.shadow, 0);
    const visible = Math.max(0, pose.tall - pose.sink) * pose.scale;
    if (visible > 0) {
      const lean = pose.lean * DEG;
      emit(ctx, 'debris', {
        at: stageOf(ctx, base.x + Math.sin(lean) * visible * 0.5, base.y - pose.height - Math.cos(lean) * visible * 0.5),
        size: half,
        stretch: Math.max(1, visible / w),
        headingDeg: stageAngle(ctx, -90 + pose.lean),
        alpha: a,
        seed: 3.7,
        spin: 0.4,
        colour,
        light,
        dissolve,
      });
    }
    for (let k = 0; pose.impact > 0 && k < MONOLITH_DUST; k += 1) {
      const angle = (k / MONOLITH_DUST) * Math.PI * 2 + 0.3;
      const reach = lane.h * (0.25 + 0.45 * (1 - pose.impact));
      emit(ctx, 'smoke', {
        at: stageOf(ctx, base.x + Math.cos(angle) * reach, base.y + Math.sin(angle) * reach * 0.45),
        radius: stageLen(ctx, lane.h * (0.22 + 0.2 * (1 - pose.impact))),
        alpha: a * pose.impact * 0.7,
        seed: (info.seed ?? 0) + k * 1.7,
        tint: dust,
        light,
        density: 0.55,
        rise: 0.4,
        dissolve,
      });
    }
    return true;
  }

  return elementKit({
    body,
    tongue,
    projectile,
    // Design 095: a stone kit's glow (dust lit in the sun, a glint) is a light sprite, not a flat disc.
    glow: energyElements.methods.glow,
    beats: {
      ...smokeBeats((info) => {
        const style = look(info.material.palette, info.material.smoke);
        return { tint: style.dust, light: style.light, density: 0.5, rise: 0.4, glow: 0, cloudGlow: 0, alphaGain: 2 };
      }),
      monolith,
    },
  });
}

export const rockElements = stoneKit((palette, smoke) => ({
  colour: rgb01(palette.body),
  light: rgb01(palette.hot, 1.1),
  dust: rgb01(smoke ?? palette.body, 0.85),
}));

export const groundElements = stoneKit((palette, smoke) => ({
  colour: rgb01(palette.body),
  light: rgb01(palette.hot, 1.05),
  dust: rgb01(smoke ?? palette.body, 0.85),
}));

/**
 * Leaves from (spec.x, spec.y) along spec.angleDeg: a TCG Live leaf sprite laid along it on
 * screen. `texture` / `channel` pick the sheet (green leaves keep their own colour; petals are a
 * mask tinted by `tint(palette)`).
 */
function leafKit({ texture, channel, blend, tint }) {
  /** One leaf sprite, `length` long, its middle at (x, y), lying along `angleDeg`. */
  function one(ctx, kit, { x, y, angleDeg, length, seed, alpha }) {
    emit(ctx, 'sprite', {
      texture,
      channel,
      blend,
      at: stageOf(ctx, x, y),
      size: stageLen(ctx, length) * EARTH_SCALE.leaf,
      // The sheet's leaves point up the texture; laid along the leaf, that is a quarter turn.
      alignDeg: stageAngle(ctx, angleDeg),
      rotation: -90,
      frame: Math.abs(Math.round(seed * 7)) % 4,
      colour: tint(kit.palette),
      alpha: alphaOf(ctx, alpha),
      dissolve: dissolveOf(ctx),
    });
  }

  function leaf(ctx, spec, { alpha = 1 } = {}) {
    if (!(spec?.length > 0) || !(alpha > 0)) return;
    const cos = Math.cos(spec.angleDeg * DEG);
    const sin = Math.sin(spec.angleDeg * DEG);
    const seed = spec.seed ?? 0;
    const sweep = spec.width > 0 && spec.length > spec.width * SWEEP_ASPECT;
    if (!sweep) {
      one(ctx, this.base, { x: spec.x + cos * 0.5 * spec.length, y: spec.y + sin * 0.5 * spec.length, angleDeg: spec.angleDeg, length: spec.length, seed, alpha });
      return;
    }
    const length = spec.width * LEAF_ASPECT;
    const count = Math.min(MAX_SWEEP_LEAVES, Math.max(2, Math.round(spec.length / length)));
    for (let k = 0; k < count; k += 1) {
      const along = ((k + 0.5) / count) * spec.length;
      // Each leaf rides the sweep a little off its line and turned its own way, fixed by its seed.
      const wander = Math.sin(seed * 5.3 + k * 2.7);
      const off = wander * spec.width * 0.9;
      one(ctx, this.base, {
        x: spec.x + cos * along - sin * off,
        y: spec.y + sin * along + cos * off,
        angleDeg: spec.angleDeg + wander * 35,
        length: length * (0.85 + 0.3 * Math.abs(Math.sin(seed * 3.1 + k * 1.3))),
        seed: seed + k * 0.37,
        // The leading leaves are whole; the ones behind thin out.
        alpha: alpha * (0.55 + 0.45 * ((k + 1) / count)),
      });
    }
  }
  /**
   * Design 095: a living seed or bolt of nature thrown along `headingDeg`: a ball of the type's
   * light (energy's force sphere) shedding leaves behind it, turning as they fall away.
   */
  function projectile(ctx, { x, y, r, headingDeg = 0, time = 0, seed = 0, alpha = 1 }) {
    if (!(r > 0) || !(alpha > 0)) return;
    seed0.call(this, ctx, x, y, r * 0.8, alpha, 0.7);
    const back = (headingDeg + 180) * DEG;
    for (let k = 0; k < TRAIL_LEAVES; k += 1) {
      const along = r * (1.1 + k * 0.85);
      const off = Math.sin(time * 6 + seed + k * 2.1) * r * 0.6;
      leaf.call(this, ctx, {
        x: x + Math.cos(back) * along - Math.sin(back) * off,
        y: y + Math.sin(back) * along + Math.cos(back) * off,
        angleDeg: headingDeg + 180 + 40 * Math.sin(seed * 3 + k + time * 4),
        length: r * (1.1 - k * 0.15),
        seed: seed + k * 0.7,
      }, { alpha: alpha * (1 - k / (TRAIL_LEAVES + 1)) });
    }
  }

  /**
   * Design 095: a seed of light: a soft orb with a bright heart, no hard shell (energy's force
   * sphere rim read as a hollow ring round a leaf volley), in the type's light.
   */
  function seed0(ctx, x, y, r, alpha, hot = 1) {
    if (!(r > 0) || !(alpha > 0)) return;
    emit(ctx, 'plasma', {
      at: stageOf(ctx, x, y),
      radius: stageLen(ctx, r) * 1.2,
      alpha: alphaOf(ctx, alpha),
      heat: Math.min(1, Math.max(0, hot)) * 0.9,
      arcs: 0,
      shell: 0.15,
      seed: r * 0.37,
      dissolve: dissolveOf(ctx),
      hot: rgb01(this.base.palette.hot),
      glow: rgb01(this.base.palette.body),
    });
  }

  // Design 095: a seed or a spore cloud is the type's light (a soft orb and energy's halo).
  return elementKit({ tongue: leaf, projectile, body: seed0, glow: energyElements.methods.glow });
}

/** Design 095: leaves shed behind a thrown seed. */
const TRAIL_LEAVES = 3;

export const grassElements = leafKit({ texture: LEAF_TEXTURE, channel: 'rgba', blend: 'over', tint: () => [1, 1, 1] });
export const petalElements = leafKit({ texture: PETAL_TEXTURE, channel: 'a', blend: 'over', tint: (palette) => rgb01(palette.body, 1.1) });
