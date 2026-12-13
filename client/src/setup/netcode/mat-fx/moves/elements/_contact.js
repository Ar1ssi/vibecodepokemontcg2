// I324: our own hit contact, in place of TCG Live's impact prefab and of the stamped contact
// textures (spiked star, impact ring, flash lines, splash sheet, crack sheet, star flare). Every
// style is matter and light: a light on the board that spikes and falls off, a short hot flash,
// then what the material throws — sparks that streak along their flight, a ball of plasma, water
// drops, forked bolts, lit shards, dust. Stage space throughout: `at` and `size` in stage px.
import { boltSegments } from '../../../../board3d/fx/elements/bolt.mjs';
import { tubeSegments } from '../../../../board3d/fx/elements/tube.mjs';
import { fractalBolt } from '../move-poses.mjs';
import { flashAt, flight, hash01, lightAt } from '../contact-pose.mjs';
import { emit, rgb01 } from './_emit.js';

const TEXTURES = Object.freeze({
  glow: 'TEX_VFX_Gradient_Radial.webp',
  point: 'TEX_VFX_Gradient_Radial_Small.webp',
  streak: 'TEX_VFX_Trail_Soft.webp',
});
const WHITE = Object.freeze([255, 255, 255]);
/** The contact's light: its strength over the palette's hot colour, its radius and height in sizes. */
export const CONTACT_LIGHT = Object.freeze({ gain: 2.4, radius: 1.8, rise: 0.45 });
/**
 * How much each style glows (light and flash): energy lights the board; water, stone and leaves
 * only catch the blow's flash. A full-strength light under a splash read as a flat blue disc.
 */
export const CONTACT_GLOW = Object.freeze({ bloom: 1, crack: 1, star: 0.75, spike: 0.5, shatter: 0.3, scatter: 0.25, splash: 0.2 });
/** Glossy, smooth shards for ice; matte stone (with dust) for the rest of `shatter`. */
const ICE = new Set(['ice', 'aurora']);
/** Flame blooms as a fireball under soot; the other blooms are plasma. */
const FLAME = new Set(['fire', 'solar', 'dragon']);
/** Light that blooms out of dark matter wears a shroud of its own smoke. */
const SHROUDED = new Set(['ghost', 'dark', 'poison']);
const BOLT_HZ = 14;

const mix = (a, b, t) => a.map((v, i) => v + (b[i] - v) * t);
const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
const lifted = (at, x, y, z, size) => ({ x: at.x + x * size, y: at.y + y * size, z: at.z + z * size });

/** A spark as a soft streak along its flight, head first, longer the faster it goes. */
function streak(ctx, o, piece, { width, colour, alpha }) {
  const length = Math.min(o.size * 0.5, Math.max(width * 1.4, piece.speed * o.size * 0.09));
  emit(ctx, 'sprite', {
    texture: TEXTURES.streak,
    at: lifted(o.at, piece.x, piece.y, piece.z, o.size),
    size: length,
    aspect: Math.min(0.5, width / length),
    alignDeg: piece.headingDeg + 180,
    colour,
    alpha: clamp01(alpha),
    dissolve: o.dissolve,
  });
}

function sparks(ctx, o, { count, salt, width, colour, fade = 1, ...throwing }) {
  for (let i = 0; i < count; i += 1) {
    const piece = flight(o.s, i + salt, { seed: o.seed, direction: o.direction, ...throwing });
    if (!piece) continue;
    streak(ctx, o, piece, { width: width * o.size, colour, alpha: o.a * (1 - piece.age) ** fade });
  }
}

/** Dust kicked up round the card (from its edge, `from` sizes out), never smeared over its face. */
function dust(ctx, o, { count, salt, tint, light, alpha, radius = 0.16, density = 0.55, glow = 0, ...throwing }) {
  for (let i = 0; i < count; i += 1) {
    const piece = flight(o.s, i + salt, { seed: o.seed, direction: o.direction, lift: 0.04, gravity: 0, drag: 2.5, from: 0.5, ...throwing });
    if (!piece) continue;
    const swell = Math.min(1, piece.age * 6) * (1 - piece.age) ** 1.3;
    emit(ctx, 'smoke', {
      at: lifted(o.at, piece.x, piece.y, piece.z + 0.05, o.size),
      radius: o.size * radius * (0.6 + 0.9 * piece.age),
      alpha: clamp01(o.a * alpha * swell),
      seed: o.seed + i * 1.7,
      tint,
      light,
      density,
      rise: 0.4,
      glow,
      dissolve: o.dissolve,
    });
  }
}

function points(ctx, o, { count, salt, width, colour, alpha, ...throwing }) {
  for (let i = 0; i < count; i += 1) {
    const piece = flight(o.s, i + salt, { seed: o.seed, direction: o.direction, ...throwing });
    if (!piece) continue;
    const twinkle = 0.6 + 0.4 * Math.sin(piece.age * 20 + i * 2.3);
    emit(ctx, 'sprite', {
      texture: TEXTURES.point,
      at: lifted(o.at, piece.x, piece.y, piece.z, o.size),
      size: o.size * width,
      colour,
      alpha: clamp01(o.a * alpha * twinkle * (1 - piece.age) * Math.min(1, piece.age * 8)),
      dissolve: o.dissolve,
    });
  }
}

function shards(ctx, o, { count, salt, scale, colour, light, gloss, smooth, ...throwing }) {
  for (let i = 0; i < count; i += 1) {
    const piece = flight(o.s, i + salt, { seed: o.seed, direction: o.direction, ...throwing });
    if (!piece) continue;
    const h = hash01(o.seed, i + salt, 6);
    emit(ctx, 'debris', {
      at: lifted(o.at, piece.x, piece.y, piece.z, o.size),
      size: o.size * scale * (0.6 + 0.8 * h),
      alpha: clamp01(o.a * (1 - piece.age ** 4)),
      seed: o.seed + i * 3.1,
      colour,
      light,
      stretch: 1.3 + 1.2 * h,
      headingDeg: piece.headingDeg,
      spin: piece.age * (4 + 6 * h) * (h > 0.5 ? 1 : -1),
      gloss,
      smooth,
      dissolve: o.dissolve,
    });
  }
}

/** Leaves: lit blades of matter (a rod swelling from tip to tip) that tumble as they fly and fall. */
function blades(ctx, o, { count, salt, length, width, ...throwing }) {
  for (let i = 0; i < count; i += 1) {
    const piece = flight(o.s, i + salt, { seed: o.seed, direction: o.direction, ...throwing });
    if (!piece) continue;
    const h = hash01(o.seed, i + salt, 6);
    const turn = (piece.headingDeg + 360 * h + piece.age * 540 * (h > 0.5 ? 1 : -1)) * (Math.PI / 180);
    const tilt = 0.6 * Math.sin(piece.age * 9 + h * 6);
    const half = (o.size * length * (0.7 + 0.6 * h)) / 2;
    const ax = Math.cos(turn) * Math.cos(tilt) * half;
    const ay = Math.sin(turn) * Math.cos(tilt) * half;
    const az = Math.sin(tilt) * half;
    const mid = lifted(o.at, piece.x, piece.y, piece.z + 0.04, o.size);
    const tipA = { x: mid.x - ax, y: mid.y - ay, z: mid.z - az };
    const tipB = { x: mid.x + ax, y: mid.y + ay, z: mid.z + az };
    const r = o.size * width;
    const look = { body: o.c.body, hot: o.c.hot, alpha: clamp01(o.a * (1 - piece.age ** 3)), seed: o.seed + i, grain: 0.5 };
    for (const [from, to] of [[tipA, mid], [mid, tipB]]) {
      const swell = from === mid ? [r, r * 0.15] : [r * 0.15, r];
      for (const segment of tubeSegments([from, to], { radius: swell[0], radiusEnd: swell[1], ...look })) emit(ctx, 'rod', segment);
    }
  }
}

const STYLES = {
  /** A blow: hot sparks thrown on through the target, and dust kicked up round it. */
  spike(ctx, o) {
    sparks(ctx, o, { count: 10, salt: 0, width: 0.03, colour: mix(o.c.hot, o.c.white, 0.45).map((v) => v * 2.2), spread: 150, reach: 0.75, drag: 5, lift: 0.25, gravity: 0.55, fade: 1.2 });
    dust(ctx, o, { count: 6, salt: 40, tint: mix(o.c.deep, [0.55, 0.52, 0.5], 0.6), light: o.c.hot, alpha: 0.6, spread: 360, reach: 0.3 });
  },
  /**
   * Light and gas: a ball swells and burns out, shedding embers. Flame is a fireball that leaves
   * soot rising off it; the others are plasma, the dark ones in a shroud of their own smoke.
   */
  bloom(ctx, o) {
    const grow = 1 - (1 - o.s) ** 2;
    if (FLAME.has(o.key)) {
      emit(ctx, 'fireball', {
        at: lifted(o.at, 0, 0, 0.14 + 0.1 * grow, o.size),
        radius: o.size * (0.16 + 0.24 * grow),
        alpha: clamp01(o.a * (1 - o.s) ** 1.2),
        heat: clamp01(1 - o.s * 1.4),
        boil: 0.7,
        seed: o.seed,
        dissolve: clamp01(o.dissolve + Math.max(0, o.s - 0.45) * 1.4),
        palette: { deep: o.c.deep, body: o.c.body, hot: o.c.hot, core: o.c.core },
      });
      dust(ctx, o, { count: 4, salt: 40, tint: [0.16, 0.13, 0.12], light: o.c.hot, alpha: 0.75, glow: 0.2, spread: 360, from: 0.1, reach: 0.25, lift: 0.5, gravity: -0.2, delay: 0.25, radius: 0.18 });
      sparks(ctx, o, { count: 10, salt: 0, width: 0.02, colour: o.c.hot.map((v) => v * 1.8), spread: 360, reach: 0.6, drag: 3, lift: 0.55, gravity: 0.7, delay: 0.1 });
      return;
    }
    emit(ctx, 'plasma', {
      at: lifted(o.at, 0, 0, 0.12, o.size),
      radius: o.size * (0.16 + 0.3 * grow),
      alpha: clamp01(o.a * (1 - o.s) ** 1.4),
      heat: clamp01(1 - o.s * 1.2),
      arcs: 0,
      shell: 0.35,
      seed: o.seed,
      dissolve: o.dissolve,
      hot: o.c.core,
      glow: o.c.body,
    });
    sparks(ctx, o, { count: 10, salt: 0, width: 0.02, colour: o.c.hot.map((v) => v * 1.5), spread: 360, reach: 0.55, drag: 3, lift: 0.55, gravity: 0.25, delay: 0.15 });
    if (SHROUDED.has(o.key)) dust(ctx, o, { count: 4, salt: 40, tint: o.c.deep, light: o.c.body, alpha: 0.7, glow: 0.35, spread: 360, reach: 0.3, radius: 0.2 });
  },
  /** Water: a spray of drops arcing out and falling, a plume of bigger ones thrown up, a mist. */
  splash(ctx, o) {
    const palette = { deep: o.c.deep, body: o.c.body, hot: o.c.hot };
    const drops = (count, salt, radius, throwing) => {
      for (let i = 0; i < count; i += 1) {
        const piece = flight(o.s, i + salt, { seed: o.seed, direction: o.direction, ...throwing });
        if (!piece) continue;
        emit(ctx, 'waterDrop', {
          at: lifted(o.at, piece.x, piece.y, piece.z, o.size),
          radius: o.size * radius * (0.7 + 0.6 * hash01(o.seed, i + salt, 6)) * (1 - 0.45 * piece.age),
          alpha: clamp01(o.a * (1 - piece.age ** 3)),
          seed: o.seed + i * 0.37,
          dissolve: o.dissolve,
          palette,
        });
      }
    };
    drops(16, 0, 0.055, { spread: 240, reach: 0.75, drag: 2.5, lift: 0.55, gravity: 1, delay: 0.1 });
    drops(6, 30, 0.09, { spread: 360, reach: 0.2, drag: 2, lift: 1, gravity: 1.1, delay: 0.05 });
    dust(ctx, o, { count: 4, salt: 60, tint: mix(o.c.body, [1, 1, 1], 0.6), light: o.c.hot, alpha: 0.35, density: 0.35, spread: 360, reach: 0.35 });
  },
  /** Electricity: forked bolts crawl out of a crackling heart, re-striking, and throw sparks. */
  crack(ctx, o) {
    const strike = 1 - clamp01((o.s - 0.4) / 0.25);
    if (strike > 0) {
      const step = Math.floor(o.time * BOLT_HZ);
      for (let k = 0; k < 4; k += 1) {
        let state = Math.floor(hash01(o.seed + step * 0.61, k, 7) * 2 ** 31);
        const rand = () => {
          state = (Math.imul(state, 1103515245) + 12345) >>> 0;
          return state / 4294967296;
        };
        const flicker = rand() < 0.2 ? 0.2 : 1;
        const angle = (o.direction + k * 90 + (rand() - 0.5) * 70) * (Math.PI / 180);
        const reach = o.size * (0.35 + 0.3 * rand());
        const path = fractalBolt([o.at.x, o.at.y], [o.at.x + Math.cos(angle) * reach, o.at.y + Math.sin(angle) * reach], { kinks: 5, jag: reach * 0.22, rand });
        const z = o.at.z + o.size * 0.06;
        for (const segment of boltSegments(path.map(([x, y], i) => ({ x, y, z: z + (i / path.length) * o.size * 0.08 })), { width: o.size * 0.035, alpha: clamp01(o.a * strike * flicker), seed: o.seed + k, hot: o.c.white, glow: o.c.body, taper: 0.3 })) {
          emit(ctx, 'bolt', segment);
        }
      }
    }
    emit(ctx, 'plasma', { at: lifted(o.at, 0, 0, 0.1, o.size), radius: o.size * 0.16 * (1 - o.s * 0.6), alpha: clamp01(o.a * (1 - o.s) ** 2), heat: 1, arcs: 1, shell: 0.6, seed: o.seed, dissolve: o.dissolve, hot: o.c.white, glow: o.c.body });
    sparks(ctx, o, { count: 8, salt: 0, width: 0.016, colour: mix(o.c.hot, o.c.white, 0.6).map((v) => v * 1.8), spread: 360, reach: 0.7, drag: 6, lift: 0.3, gravity: 0.8 });
  },
  /** Ice and stone: lit shards thrown out and tumbling, chips flung wider, and dust or frost. */
  shatter(ctx, o) {
    const ice = ICE.has(o.key);
    const look = ice ? { colour: o.c.body, light: o.c.hot, gloss: 0.85, smooth: 0.6 } : { colour: mix(o.c.deep, o.c.body, 0.5), light: o.c.hot, gloss: 0.1, smooth: 0 };
    shards(ctx, o, { count: 9, salt: 0, scale: 0.06, ...look, spread: 260, reach: 0.65, drag: 3.5, lift: 0.45, gravity: 0.9 });
    shards(ctx, o, { count: 7, salt: 20, scale: 0.025, ...look, spread: 360, reach: 0.85, drag: 3, lift: 0.35, gravity: 0.8 });
    if (ice) dust(ctx, o, { count: 4, salt: 40, tint: mix(o.c.hot, [1, 1, 1], 0.5), light: o.c.hot, alpha: 0.4, density: 0.3, spread: 360, reach: 0.35 });
    else dust(ctx, o, { count: 6, salt: 40, tint: mix(o.c.body, [0.6, 0.56, 0.5], 0.5), light: o.c.hot, alpha: 0.7, spread: 360, reach: 0.35, radius: 0.2 });
  },
  /** Metal, gems and fairy light: a white-hot pop, a burst of fine sparks that fall, glints that linger. */
  star(ctx, o) {
    emit(ctx, 'plasma', { at: lifted(o.at, 0, 0, 0.1, o.size), radius: o.size * 0.18 * (1 - o.s * 0.5), alpha: clamp01(o.a * (1 - o.s) ** 3), heat: 1, arcs: 0, shell: 0.25, seed: o.seed, dissolve: o.dissolve, hot: o.c.white, glow: o.c.hot });
    sparks(ctx, o, { count: 16, salt: 0, width: 0.013, colour: mix(o.c.hot, o.c.white, 0.55).map((v) => v * 1.9), spread: 360, reach: 0.8, drag: 6, lift: 0.3, gravity: 0.95, fade: 0.8 });
    points(ctx, o, { count: 6, salt: 30, width: 0.09, colour: mix(o.c.hot, o.c.white, 0.4).map((v) => v * 1.6), alpha: 0.9, spread: 360, reach: 0.5, drag: 3, lift: 0.4, gravity: 0.1, delay: 0.2 });
  },
  /** Leaves, wings and bugs: lit blades flung out that tumble down, and soft motes drifting up. */
  scatter(ctx, o) {
    blades(ctx, o, { count: 9, salt: 0, length: 0.14, width: 0.028, spread: 300, reach: 0.6, drag: 2.5, lift: 0.45, gravity: 0.4 });
    points(ctx, o, { count: 8, salt: 30, width: 0.07, colour: o.c.hot.map((v) => v * 1.4), alpha: 0.8, spread: 360, reach: 0.45, drag: 2, lift: 0.6, gravity: -0.1, delay: 0.15 });
  },
};

export const CONTACT_STYLES = Object.freeze(Object.keys(STYLES));

/**
 * The contact of a hit at `at` (stage px, z the card face's height), `size` px across, at its
 * progress `s` (0–1). `palette` is a material palette (0–255); `style` a CONTACT_STYLE value
 * (unknown = a blow); `key` the material key; `direction` the stage heading the blow travels;
 * `time` seconds for the bolts' re-strikes; `a` its alpha.
 * @returns {boolean} whether anything was drawn
 */
export function emitContact(ctx, { at, size, s, a = 1, palette, style, key = '', seed = 0, direction = -90, time = s, dissolve = 0 }) {
  if (!ctx?.fxElements?.live || !(size > 0) || !(a > 0) || !(s >= 0 && s <= 1) || !at) return false;
  const c = {
    deep: rgb01(palette?.deep ?? palette?.body),
    body: rgb01(palette?.body),
    hot: rgb01(palette?.hot ?? palette?.body),
    core: rgb01(palette?.core ?? palette?.hot ?? palette?.body),
    white: rgb01(palette?.white ?? WHITE),
  };
  const o = { at, size, s, a, c, key, seed, direction, time, dissolve };
  const draw = Object.hasOwn(STYLES, style) ? style : 'spike';
  const glow = CONTACT_GLOW[draw];
  const light = lightAt(s) * a * glow;
  if (light > 0.005) {
    emit(ctx, 'light', { at: lifted(at, 0, 0, CONTACT_LIGHT.rise, size), rgb: c.hot.map((v) => v * CONTACT_LIGHT.gain * light), radius: size * CONTACT_LIGHT.radius });
  }
  // The flash is the hot colour lifted a little toward white, not a white disc over the card.
  const flash = flashAt(s) * a * (0.4 + 0.6 * glow);
  if (flash > 0.005) {
    emit(ctx, 'sprite', { texture: TEXTURES.glow, at: lifted(at, 0, 0, 0.1, size), size: size * (0.38 + 0.25 * s), colour: mix(c.hot, c.white, 0.25).map((v) => v * 1.4), alpha: clamp01(flash * 0.85), dissolve });
  }
  STYLES[draw](ctx, o);
  return true;
}
