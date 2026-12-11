// Design 063: the pure beat math behind every move drawer, lifted from the Fire Blast look
// test and extended with the drawers the move table needs. One
// function per drawer, `(s, h, params) -> plain objects`; move-drawers.js maps them to
// material calls. `s` is the beat's progress (clamped to [0, 1]), `h` the card height in
// px, params are the drawer's (defaults filled here). Returned lengths are px; offsets are
// from the beat's target centre unless stated (lane-frame ones say so). DOM-free.
import { seededRandom } from '../flow-pose.mjs';
import { LEAD_H, SKY_HEIGHT, SKY_LEAN } from './move-geometry.mjs';
import { withDefaults } from './move-spec.mjs';

const TAU = Math.PI * 2;
const clamp01 = (t) => Math.max(0, Math.min(1, t));
const easeOutCubic = (t) => 1 - (1 - t) ** 3;
const easeInCubic = (t) => t ** 3;
const easeInQuad = (t) => t * t;
const rad = (deg) => (deg * Math.PI) / 180;

/** The 大 of the sprite: one arm straight up, two raised arms, two legs. Screen degrees, reach in h. */
export const FLARE_ARMS = Object.freeze([
  { angle: -90, reach: 1.25 },
  { angle: -160, reach: 1.0 },
  { angle: -20, reach: 1.0 },
  { angle: 125, reach: 1.1 },
  { angle: 55, reach: 1.1 },
]);

const CROSS_ARMS = Object.freeze([-90, 0, 90, 180].map((angle) => ({ angle, reach: 1.0 })));
const RING_ARMS = Object.freeze(Array.from({ length: 8 }, (_, i) => ({ angle: -90 + i * 45, reach: 0.8 })));

/** An `arms` param ('dai' | 'cross' | 'ring' | explicit array) as an array of { angle, reach }. */
export function resolveArms(arms) {
  if (Array.isArray(arms)) return arms;
  if (arms === 'cross') return CROSS_ARMS;
  if (arms === 'ring') return RING_ARMS;
  return FLARE_ARMS;
}

/**
 * Charge: `count` bodies orbit the attacker on a tilted ellipse, speeding up and tightening
 * until they sit as one at the card's leading edge. `depth` is -1 behind the card to +1 in
 * front; `heading` is the orbit's direction of travel (degrees). dx/dy are screen offsets
 * from the attacker centre.
 * @returns {{dx:number, dy:number, r:number, alpha:number, depth:number, heading:number}[]}
 */
export function chargeOrbs(s, h, params) {
  const { count, r0, r1, tilt } = withDefaults('orbitCharge', params);
  const c = clamp01(s);
  const spin = TAU * (0.9 * c + 1.6 * c * c);
  const radius = h * (0.85 - 0.6 * easeInCubic(c));
  const fadeIn = clamp01(c / 0.12);
  const orbs = [];
  for (let i = 0; i < count; i += 1) {
    const theta = (i / count) * TAU + spin;
    const depth = Math.sin(theta);
    orbs.push({
      dx: Math.cos(theta) * radius,
      dy: depth * radius * tilt - h * 0.04,
      r: h * (r0 + (r1 - r0) * c) * (1 + 0.22 * depth),
      alpha: fadeIn * (0.75 + 0.25 * depth),
      depth,
      heading: (Math.atan2(Math.cos(theta) * tilt, -Math.sin(theta)) * 180) / Math.PI,
    });
  }
  return orbs;
}

/** The body building at the attacker's leading edge; x along the lane, y along its normal (px). */
export function chargeCore(s, h, params) {
  const { lead, r0, r1, from } = withDefaults('coreCharge', params);
  const c = clamp01(s);
  const build = easeInCubic(clamp01((c - from) / (1 - from)));
  return { x: h * lead, y: 0, r: h * (r0 + (r1 - r0) * build), alpha: build };
}

/** Shock rings leaving the attacker as the move is released, each `delay` later than the last. */
export function releaseRings(s, h, params) {
  const { count, delay, r0, r1 } = withDefaults('shockRings', params);
  const rings = [];
  s = clamp01(s);
  for (let i = 0; i < count; i += 1) {
    const start = i * delay;
    if (s < start || start >= 1) continue;
    const c = clamp01((s - start) / (1 - start));
    rings.push({
      r: h * (r0 + (r1 - r0) * easeOutCubic(c)),
      alpha: 0.7 * (1 - c) ** 1.5,
      width: h * 0.07 * (1 - 0.5 * c),
    });
  }
  return rings;
}

const EASES = {
  in: easeInQuad,
  linear: (t) => t,
  out: (t) => 1 - (1 - t) ** 2,
};

/**
 * The projectile's place on the lane: `f` the fraction covered (leading edge -> defender),
 * `side` the offset along the normal (px), `headingDeg` relative to the lane direction.
 */
export function projectilePose(s, h, params) {
  const { path, r0, r1, bow, ease } = withDefaults('projectile', params);
  const c = clamp01(s);
  const arc = path === 'straight' ? 0 : Math.sin(c * Math.PI) * bow * h;
  const wave = path === 'spiral' ? Math.sin(6 * Math.PI * c) * 0.12 * h : 0;
  return { f: EASES[ease](c), side: arc + wave, r: h * (r0 + (r1 - r0) * c), alpha: 1, headingDeg: 0 };
}

/** Local darkening around the target (house rule: <= 1.6 card heights). */
export function vignettePose(s, h, params) {
  const { maxAlpha, inner, outer } = withDefaults('vignette', params);
  const c = clamp01(s);
  let a;
  if (c < 0.2) a = easeOutCubic(c / 0.2);
  else if (c < 0.7) a = 1;
  else a = Math.max(0, 1 - (c - 0.7) / 0.3);
  return { alpha: maxAlpha * a, inner: h * inner, outer: h * outer };
}

/** Radial speed lines around the target, fading as they lengthen. */
export function raysPose(s, h, params) {
  const { count, inner, outer } = withDefaults('speedRays', params);
  const c = clamp01(s);
  return {
    alpha: 0.5 * (1 - c) ** 2,
    inner: h * inner,
    outer: h * (outer - 0.6 + 0.6 * easeOutCubic(c)),
    count,
    spin: c * 0.25,
  };
}

/**
 * The flare over the target: arms grow out of a core, hold while flickering, then break into
 * fragments that drift outward and fade. Arm angles are screen degrees.
 * @returns {{core:{r:number, alpha:number}, breakUp:number, arms:{angle:number, length:number,
 *   width:number, drift:number, alpha:number}[]}}
 */
export function flarePose(s, h, params) {
  const { arms, width, core, grow, breakAt, size } = withDefaults('starFlare', params);
  const c = clamp01(s);
  const g = grow > 0 ? easeOutCubic(clamp01(c / grow)) : 1;
  const breakUp = clamp01((c - breakAt) / (1 - breakAt));
  const alpha = 1 - easeInCubic(breakUp);
  return flareShape({ arms, width, core, h: h * size, g, breakUp, alpha });
}

const flareShape = ({ arms, width, core, h, g, breakUp, alpha }) => ({
  core: { r: h * core * g * (1 - 0.6 * breakUp), alpha },
  breakUp,
  arms: resolveArms(arms).map(({ angle, reach }) => ({
    angle,
    length: h * reach * g,
    width: h * width * (1 - 0.45 * breakUp),
    drift: h * 0.4 * breakUp,
    alpha,
  })),
});

/**
 * A flare flown down the lane (projectile `flare`): it ignites at a third of its size, grows on
 * the way and lands whole at `size`, so a `grow: 0` starFlare of the same size takes over at
 * contact without a jump (give it the starFlare's width and core). Same shape as flarePose.
 */
export function shotFlarePose(s, h, params) {
  const { flare, size, flareWidth, flareCore } = withDefaults('projectile', params);
  const c = clamp01(s);
  const g = 0.3 + 0.7 * easeOutCubic(c);
  return flareShape({ arms: flare, width: flareWidth, core: flareCore, h: h * size, g, breakUp: 0, alpha: clamp01(c / 0.1) });
}

/**
 * Tongues that make up one flare arm: a main tongue with two shorter side tongues for mass;
 * while breaking up the main tongue splits into fragments that slide outward.
 * @returns {{angleDeg:number, from:number, length:number, width:number, alpha:number}[]}
 */
export function armTongues(arm, breakUp) {
  if (!(arm.length > 0)) return [];
  const tongues = [];
  if (breakUp < 0.35) {
    tongues.push({ angleDeg: arm.angle, from: arm.drift, length: arm.length, width: arm.width, alpha: arm.alpha });
  } else {
    const parts = 3;
    for (let k = 0; k < parts; k += 1) {
      tongues.push({
        angleDeg: arm.angle,
        from: (k / parts) * arm.length + arm.drift * (0.6 + 0.4 * k),
        length: (arm.length / parts) * (1.1 - 0.25 * breakUp),
        width: arm.width * (0.8 - 0.2 * k) * (1 - 0.3 * breakUp),
        alpha: arm.alpha,
      });
    }
  }
  for (const side of [-14, 14]) {
    tongues.push({
      angleDeg: arm.angle + side,
      from: arm.drift * 0.5,
      length: arm.length * 0.6,
      width: arm.width * 0.55,
      alpha: arm.alpha * 0.85,
    });
  }
  return tongues;
}

/** The white-hot core at contact: instant peak, fast falloff, swelling as it fades. */
export function flashPose(s, h, params) {
  const { r0, r1 } = withDefaults('impactFlash', params);
  const c = clamp01(s);
  return {
    alpha: c < 0.12 ? c / 0.12 : (1 - (c - 0.12) / 0.88) ** 2,
    r: h * (r0 + (r1 - r0) * c),
  };
}

/** Soot after the flare: puffs rising off the target, spreading and thinning. */
export function smokePuffs(s, h, params) {
  const { count, rise } = withDefaults('smoke', params);
  const c = clamp01(s);
  const puffs = [];
  for (let k = 0; k < count; k += 1) {
    const stagger = clamp01((c - k * 0.07) / (1 - k * 0.07));
    if (stagger <= 0) continue;
    const spread = ((k % 2 ? 1 : -1) * (0.15 + 0.12 * k)) / 2;
    puffs.push({
      dx: h * spread * (0.4 + easeOutCubic(stagger)),
      dy: -h * (0.1 + (rise - 0.1) * easeOutCubic(stagger)),
      r: h * (0.18 + 0.32 * stagger),
      alpha: 0.32 * Math.sin(stagger * Math.PI) ** 0.8,
    });
  }
  return puffs;
}

const BEAM_SEGMENTS = 6;

/**
 * A lane-aligned strip from the attacker's leading edge to the defender. `from`/`to` are
 * fractions along the lane (0 = leading edge, 1 = defender centre); it grows from the
 * attacker over the first `growIn`, holds, and retracts from the attacker over the last
 * `retract`. Segments are the strip's pieces (see kinds); `side` is a px amplitude.
 */
export function beamPose(s, lane, params) {
  const { kind, w, gap, turns, speed, growIn, retract } = withDefaults('beam', params);
  const c = clamp01(s);
  const to = easeOutCubic(clamp01(c / growIn));
  const from = c > 1 - retract ? easeInQuad((c - (1 - retract)) / retract) : 0;
  const width = lane.h * w * (kind === 'widening' ? 0.3 + 0.7 * c : 1);
  const reach = Math.max(to - from, 0);
  const segments = [];
  if (reach > 0) {
    if (kind === 'solid' || kind === 'widening') {
      segments.push({ f0: from, f1: to, side: 0, alpha: 1 });
    } else if (kind === 'segmented') {
      for (let i = 0; i < BEAM_SEGMENTS; i += 1) {
        const f0 = from + (reach * i) / BEAM_SEGMENTS;
        segments.push({ f0, f1: f0 + (reach / BEAM_SEGMENTS) * 0.6, side: 0, alpha: 1 });
      }
    } else if (kind === 'pulse-train') {
      const step = (gap * lane.h) / Math.max(lane.length, 1);
      const shift = c * speed * 0.5;
      for (let i = 0; i < BEAM_SEGMENTS; i += 1) {
        const f = from + ((i * step + shift) % reach);
        segments.push({ f0: f, f1: f, side: 0, alpha: 1 });
      }
    } else {
      for (const strand of [1, -1]) {
        segments.push({
          f0: from,
          f1: to,
          side: strand * width * 0.9,
          alpha: 1,
          phase: (strand > 0 ? 0 : Math.PI) + c * 8,
          turns,
        });
      }
    }
  }
  return { from, to, width, segments };
}

/**
 * `count` tongues leaving the target in a fan of `arc` degrees centred on `direction`
 * (screen degrees), staggered and falling under `gravity`. Offsets from the target centre.
 */
export function splashPose(s, h, seed, params) {
  const { count, arc, direction, gravity, len, stagger } = withDefaults('splash', params);
  const rand = seededRandom(seed);
  const c = clamp01(s);
  const out = [];
  for (let i = 0; i < count; i += 1) {
    const angle = direction - arc / 2 + (arc * (i + 0.3 + 0.4 * rand())) / count;
    const reach = len[0] + (len[1] - len[0]) * rand();
    const delay = Math.min(0.5, stagger * i);
    const local = clamp01((c - delay) / (1 - delay));
    if (local <= 0) continue;
    const travel = h * reach * easeOutCubic(local);
    out.push({
      x: Math.cos(rad(angle)) * travel,
      y: Math.sin(rad(angle)) * travel + gravity * h * local * local,
      angleDeg: angle,
      length: h * reach * (0.5 + 0.3 * local),
      width: h * 0.14 * (1 - 0.4 * local),
      alpha: local < 0.1 ? local / 0.1 : (1 - local) ** 0.8,
    });
  }
  return out;
}

/**
 * A vertical (screen) column: rises from the floor ('below') or drops from above onto the
 * target, holds, then dissolves. `x, y` is the column's base, `angleDeg` points where it grows.
 */
export function pillarPose(s, h, params) {
  const { height, w, from } = withDefaults('pillar', params);
  const c = clamp01(s);
  const grow = easeOutCubic(clamp01(c / 0.3));
  const dissolve = clamp01((c - 0.7) / 0.3);
  const full = height * h;
  if (from === 'above') {
    return {
      x: 0,
      y: 0.5 * h - full + full * grow * dissolve,
      angleDeg: 90,
      length: full * grow * (1 - dissolve),
      width: h * w * (0.6 + 0.4 * grow) * (1 - 0.3 * dissolve),
      alpha: 1 - dissolve ** 2,
      hot: 1 - 0.4 * dissolve,
    };
  }
  return {
    x: 0,
    y: 0.5 * h - full * 0.6 * dissolve,
    angleDeg: -90,
    length: full * grow * (1 - dissolve),
    width: h * w * (0.6 + 0.4 * grow) * (1 - 0.3 * dissolve),
    alpha: 1 - dissolve ** 2,
    hot: 1 - 0.4 * dissolve,
  };
}

/**
 * Arc-shaped slashes sweeping across the target. Each is a tongue running from the arc's
 * trailing point to its tip (`x, y` the tail, `angleDeg` toward the tip); `edge` is the
 * tip's progress along the sweep. Offsets from the target centre.
 */
export function slashPose(s, h, params) {
  const { sweep, radius, count, gapDeg, angle, thick } = withDefaults('slashArc', params);
  const c = clamp01(s);
  const edge = easeOutCubic(clamp01(c / 0.6));
  const fade = c < 0.6 ? 1 : 1 - (c - 0.6) / 0.4;
  const out = [];
  for (let i = 0; i < count; i += 1) {
    const start = angle - sweep / 2 + (i - (count - 1) / 2) * gapDeg;
    const tip = start + sweep * edge;
    const tail = start + sweep * Math.max(0, edge - 0.55);
    const r = h * radius;
    const tx = Math.cos(rad(tail)) * r;
    const ty = Math.sin(rad(tail)) * r;
    const ex = Math.cos(rad(tip)) * r;
    const ey = Math.sin(rad(tip)) * r;
    out.push({
      x: tx,
      y: ty,
      angleDeg: (Math.atan2(ey - ty, ex - tx) * 180) / Math.PI,
      length: Math.hypot(ex - tx, ey - ty),
      width: h * thick * (0.5 + 0.5 * edge),
      alpha: fade,
      edge,
    });
  }
  return out;
}

/**
 * The table layer under the target: branching cracks, rolling waves, low dust, or a quake.
 * Unused arrays are empty. Coordinates are offsets from the target centre; `jitter` is the
 * host offset a quake applies (px).
 */
export function terrainPose(s, h, seed, params) {
  const { kind, radius, amp } = withDefaults('terrain', params);
  const rand = seededRandom(seed);
  const c = clamp01(s);
  const pose = { cracks: [], waves: [], dust: [], jitter: { x: 0, y: 0 }, alpha: 1 - clamp01((c - 0.6) / 0.4) };
  if (kind === 'crack') {
    const reach = radius * h * easeOutCubic(clamp01(c / 0.5));
    const branches = 5;
    for (let i = 0; i < branches; i += 1) {
      const angle = ((i + 0.3 * rand()) / branches) * TAU;
      const line = [];
      for (let j = 0; j <= 4; j += 1) {
        const d = (j / 4) * reach;
        const jag = j === 0 ? 0 : (rand() - 0.5) * 0.12 * h;
        line.push([Math.cos(angle) * d - Math.sin(angle) * jag, Math.sin(angle) * d * 0.6 + Math.cos(angle) * jag * 0.6]);
      }
      pose.cracks.push(line);
    }
  } else if (kind === 'wave') {
    for (let i = 0; i < 3; i += 1) {
      const local = clamp01((c - i * 0.15) / 0.7);
      if (local <= 0) continue;
      pose.waves.push({ r: radius * h * easeOutCubic(local), alpha: 0.6 * (1 - local) ** 1.5 });
    }
  } else if (kind === 'dust') {
    for (let i = 0; i < 6; i += 1) {
      pose.dust.push({
        dx: ((i - 2.5) / 2.5) * radius * h * 0.8 * easeOutCubic(c),
        dy: 0.45 * h - 0.1 * h * c,
        r: h * (0.15 + 0.25 * c) * (0.8 + 0.4 * rand()),
        alpha: 0.35 * Math.sin(Math.PI * c),
      });
    }
  } else {
    const decay = 1 - c;
    pose.jitter = { x: amp * h * Math.sin(c * Math.PI * 12) * decay, y: amp * h * 0.6 * Math.cos(c * Math.PI * 9) * decay };
  }
  return pose;
}

/** Overlapping bodies drifting `drift` h along `direction` (screen degrees): gas, mist, spore. */
export function cloudPose(s, h, seed, params) {
  const { count, radius, drift, direction, alpha } = withDefaults('cloud', params);
  const rand = seededRandom(seed);
  const c = clamp01(s);
  const out = [];
  for (let i = 0; i < count; i += 1) {
    const baseX = (rand() - 0.5) * radius * h * 1.6;
    const baseY = (rand() - 0.5) * radius * h * 1.2;
    const delay = (i / count) * 0.4;
    const local = clamp01((c - delay) / (1 - delay));
    if (local <= 0) continue;
    const d = drift * h * easeOutCubic(local);
    out.push({
      dx: baseX + Math.cos(rad(direction)) * d,
      dy: baseY + Math.sin(rad(direction)) * d,
      r: h * radius * (0.7 + 0.5 * local),
      alpha: alpha * Math.sin(Math.PI * local) ** 0.8,
    });
  }
  return out;
}

/** Tongues along an Archimedean spiral around the target (whirlpool, twister, vortex). */
export function spiralPose(s, h, params) {
  const { turns, r0, r1, rpm, tongues } = withDefaults('spiral', params);
  const c = clamp01(s);
  const spin = (rpm / 90) * TAU * c;
  const envelope = Math.sin(Math.PI * c) ** 0.7;
  const out = [];
  for (let k = 0; k < tongues; k += 1) {
    const u = k / tongues;
    const theta = TAU * turns * u + spin;
    const radius = h * (r0 + (r1 - r0) * u);
    out.push({
      x: Math.cos(theta) * radius,
      y: Math.sin(theta) * radius * 0.7,
      angleDeg: (theta * 180) / Math.PI + 90,
      length: h * 0.35,
      width: h * 0.12,
      alpha: envelope * (0.5 + 0.5 * u),
    });
  }
  return out;
}

/**
 * `count` projectiles staggered by `stagger` ms along slightly different bows; one entry per
 * body in flight. `beatMs` (the beat's length in ms) turns the stagger into progress.
 */
export function volleyPose(s, h, params) {
  const { count, stagger, r0, r1, bow } = withDefaults('volley', params);
  const beatMs = Number.isFinite(params?.beatMs) && params.beatMs > 0 ? params.beatMs : 400;
  const flight = Math.max(beatMs - (count - 1) * stagger, 60);
  const out = [];
  for (let i = 0; i < count; i += 1) {
    const local = (clamp01(s) * beatMs - i * stagger) / flight;
    if (local <= 0 || local >= 1) continue;
    const dir = i % 2 ? 1 : -1;
    out.push({
      f: easeInQuad(local),
      side: Math.sin(Math.PI * local) * bow * h * dir * (0.5 + i / count),
      r: h * (r0 + (r1 - r0) * local),
      alpha: 1,
      headingDeg: 0,
    });
  }
  return out;
}

/** A glow pulsing at `hz` hugging a card (`beatMs` sets how many pulses the beat holds). */
export function auraPose(s, h, params) {
  const { hz, alpha, r0, r1 } = withDefaults('aura', params);
  const beatMs = Number.isFinite(params?.beatMs) && params.beatMs > 0 ? params.beatMs : 700;
  const c = clamp01(s);
  const pulse = 0.5 + 0.5 * Math.sin(TAU * hz * c * (beatMs / 1000));
  const envelope = c < 0.15 ? c / 0.15 : c > 0.85 ? (1 - c) / 0.15 : 1;
  return { r: h * (r0 + (r1 - r0) * pulse), alpha: alpha * envelope * (0.7 + 0.3 * pulse) };
}

/** Short vertical tongues falling from above into the target's footprint, each splashing on landing. */
export function rainPose(s, h, seed, params) {
  const { count, height, spread } = withDefaults('rain', params);
  const rand = seededRandom(seed);
  const c = clamp01(s);
  const out = [];
  for (let i = 0; i < count; i += 1) {
    const x = (rand() - 0.5) * spread * h;
    const delay = rand() * 0.5;
    const local = clamp01((c - delay) / 0.5);
    if (local <= 0) continue;
    if (local < 1) {
      out.push({
        x,
        y: -height * h * (1 - easeInQuad(local)),
        length: h * 0.25,
        width: h * 0.05,
        alpha: 1,
        splash: 0,
      });
      continue;
    }
    const splash = clamp01((c - delay - 0.5) / 0.3);
    if (splash >= 1) continue;
    out.push({ x, y: 0, length: h * 0.1, width: h * 0.05, alpha: 1 - splash, splash });
  }
  return out;
}

/** Angular fragments bursting from the target along `arc`, rotating as they fly. */
export function shardsPose(s, h, seed, params) {
  const { count, arc, direction, distance, spin } = withDefaults('shards', params);
  const rand = seededRandom(seed);
  const c = clamp01(s);
  const out = [];
  for (let i = 0; i < count; i += 1) {
    const angle = arc >= 360 ? direction + ((i + rand() * 0.8) / count) * 360 : direction - arc / 2 + arc * rand();
    const reach = distance * (0.6 + 0.5 * rand());
    const travel = h * reach * easeOutCubic(c);
    out.push({
      x: Math.cos(rad(angle)) * travel,
      y: Math.sin(rad(angle)) * travel,
      angleDeg: angle + spin * c * (i % 2 ? 1 : -1),
      length: h * (0.16 + 0.14 * rand()),
      width: h * 0.09,
      alpha: c < 0.6 ? 1 : 1 - (c - 0.6) / 0.4,
    });
  }
  return out;
}

/** Design 095: the midpoint-displacement octaves inside each macro segment, as shares of the macro jag. */
export const BOLT_OCTAVES = Object.freeze([0.38, 0.16]);
/** A bolt is a stroke on every re-roll until this share of its beat; after it, only its afterglow. */
export const STRIKE_TAIL = 0.72;
const STRIKE = Object.freeze({ gapChance: 0.25, gap: 0.12, min: 0.55, afterglow: 0.35 });

/**
 * Design 095 § D3: a discharge path from `start` to `end` ([x, y] pairs): `kinks` macro joints at
 * seeded, uneven spacing pushed off the axis by up to `jag` px, then `octaves` rounds of midpoint
 * displacement (BOLT_OCTAVES shares of `jag`), so the path has bends inside its bends. The ends are
 * exact. `rand` is the caller's seeded generator.
 * @returns {Array<[number, number]>}
 */
export function fractalBolt(start, end, { kinks = 9, jag = 0, rand, octaves = BOLT_OCTAVES.length }) {
  const dx = end[0] - start[0];
  const dy = end[1] - start[1];
  const len = Math.hypot(dx, dy);
  if (!(len > 0)) return [[...start], [...end]];
  const nx = -dy / len;
  const ny = dx / len;
  const count = Math.max(1, Math.round(kinks));
  let points = [];
  for (let i = 0; i <= count; i += 1) {
    const edge = i === 0 || i === count;
    const f = edge ? i / count : (i + (rand() - 0.5) * 0.4) / count;
    const offset = edge ? 0 : (rand() * 2 - 1) * jag;
    points.push([start[0] + dx * f + nx * offset, start[1] + dy * f + ny * offset]);
  }
  for (const share of BOLT_OCTAVES.slice(0, Math.max(0, octaves))) {
    const next = [points[0]];
    for (let i = 1; i < points.length; i += 1) {
      const [ax, ay] = points[i - 1];
      const [bx, by] = points[i];
      const sx = bx - ax;
      const sy = by - ay;
      const span = Math.hypot(sx, sy) || 1;
      const offset = (rand() * 2 - 1) * jag * share;
      next.push([(ax + bx) / 2 - (sy / span) * offset, (ay + by) / 2 + (sx / span) * offset], points[i]);
    }
    points = next;
  }
  return points;
}

/**
 * Design 095 § D3: how bright a bolt is on re-roll `step` at beat progress `c`: on at full on its
 * first frame, then a re-strike per re-roll (0.55–1, one in four a dark gap at 0.12), and from
 * STRIKE_TAIL on no stroke at all, only an afterglow fading from 0.35.
 * @returns {{ alpha: number, afterglow: number }}
 */
export function strikeEnvelope(c, step, seed, tailAt = STRIKE_TAIL) {
  if (c >= tailAt) return { alpha: 0, afterglow: STRIKE.afterglow * Math.max(0, 1 - (c - tailAt) / Math.max(1e-6, 1 - tailAt)) };
  if (step <= 0) return { alpha: 1, afterglow: 0 };
  const rand = seededRandom(Math.floor(seed * 131 + step * 977));
  const alpha = rand() < STRIKE.gapChance ? STRIKE.gap : STRIKE.min + (1 - STRIKE.min) * rand();
  return { alpha, afterglow: 0 };
}

/** A bolt that lands on the contact frame keeps striking this long after it, then glows out. */
const CONTACT_HOLD_MS = 90;
/** The shortest afterglow a bolt keeps at the end of its beat. */
const MIN_GLOW_MS = 60;

/**
 * Design 095: where a bolt beat's strokes end (share of the beat). A beat that holds the contact
 * frame strikes through it and CONTACT_HOLD_MS past, then glows for at least MIN_GLOW_MS; any other
 * beat (a charge before the hit, a crackle after it) ends its strokes at STRIKE_TAIL.
 */
export function strikeTailAt({ beatMs, beatStartMs, contactMs }) {
  if (!(beatMs > 0) || !Number.isFinite(beatStartMs) || !Number.isFinite(contactMs)) return STRIKE_TAIL;
  const share = (contactMs - beatStartMs) / beatMs;
  if (!(share > 0 && share <= 1)) return STRIKE_TAIL;
  const latest = Math.max(0, 1 - MIN_GLOW_MS / beatMs);
  return Math.min(latest, Math.max(STRIKE_TAIL, share + CONTACT_HOLD_MS / beatMs));
}

/** One fork off `trunk`: a short fractal path leaving at 25–55° from its local heading. */
function boltFork(trunk, rand, reach, jag) {
  const index = Math.max(1, Math.min(trunk.length - 2, Math.floor(trunk.length * (0.15 + 0.65 * rand()))));
  const at = trunk[index];
  const ahead = trunk[index + 1];
  const heading = Math.atan2(ahead[1] - at[1], ahead[0] - at[0]);
  const angle = heading + (rand() < 0.5 ? -1 : 1) * (0.44 + 0.52 * rand());
  const end = [at[0] + Math.cos(angle) * reach, at[1] + Math.sin(angle) * reach];
  return fractalBolt(at, end, { kinks: 3, jag, rand, octaves: 1 });
}

/**
 * A discharge from the attacker (or from 1.6 h above the defender on screen) to the defender: a
 * fractal path with forks that fork again, re-rolled every `rerollMs` (each re-roll a new stroke),
 * its brightness from `strikeEnvelope`. `lane` is host-local; points are host-local px.
 */
export function boltPose(s, lane, seed, elapsedMs, params, { tailAt = STRIKE_TAIL } = {}) {
  const { from, segments, jag, branches, rerollMs, width, count } = withDefaults('bolt', params);
  const c = clamp01(s);
  const step = Math.floor(Math.max(0, elapsedMs) / rerollMs);
  const rand = seededRandom(Math.floor(seed + step * 7919));
  const start =
    from === 'sky'
      ? [lane.bx, lane.by - 1.6 * lane.h]
      : [lane.ax + lane.ux * lane.h * 0.42, lane.ay + lane.uy * lane.h * 0.42];
  const end = [lane.bx, lane.by];
  // A cage of many bolts keeps one octave: the bolt kind draws at most 1024 segments a frame.
  const octaves = count > 4 ? 1 : BOLT_OCTAVES.length;
  const points = fractalBolt(start, end, { kinks: segments, jag: jag * lane.h, rand, octaves });
  const forks = [];
  for (let b = 0; b < branches; b += 1) {
    const reach = lane.h * (0.25 + 0.3 * rand());
    const fork = boltFork(points, rand, reach, jag * lane.h * 0.5);
    forks.push(fork);
    // Half the forks fork once more, shorter.
    if (rand() < 0.5) forks.push(boltFork(fork, rand, reach * 0.5, jag * lane.h * 0.3));
  }
  const { alpha, afterglow } = strikeEnvelope(c, step, seed, tailAt);
  return { points, branches: forks, alpha, afterglow, width: lane.h * width };
}

/** Expanding rings around the target (a floor shockwave or a face-on sonic ring). */
export function ringPose(s, h, params) {
  const { count, r0, r1, width } = withDefaults('ring', params);
  const rings = [];
  s = clamp01(s);
  for (let i = 0; i < count; i += 1) {
    const start = (i * 0.5) / count;
    const c = clamp01((s - start) / (1 - start));
    if (c <= 0) continue;
    rings.push({ r: h * (r0 + (r1 - r0) * easeOutCubic(c)), alpha: 0.7 * (1 - c) ** 1.5, width: h * width * (1 - 0.5 * c) });
  }
  return rings;
}

/** A sigil over the target: radius, opacity envelope and a spin in degrees. */
export function glyphPose(s, h, params) {
  const { r } = withDefaults('glyph', params);
  const c = clamp01(s);
  const envelope = c < 0.2 ? c / 0.2 : c > 0.75 ? (1 - c) / 0.25 : 1;
  return { r: h * r * (0.7 + 0.3 * easeOutCubic(c)), alpha: envelope, spin: 120 * c };
}

// ---- design 065 § New pieces B–D -----------------------------------------------------

/**
 * Where an anchored beat sits (host-local px): the attacker / defender centre moved `dx` h
 * along the lane and `dy` h along its normal, or a sky point (`'sky'` over the defender,
 * `'sky-attacker'` over the attacker: 1.7 h up, 0.5 h left on screen) moved `dx`, `dy` h on
 * screen. Offsets of 0 give the centre untouched.
 */
export function anchorPoint(lane, target, dx = 0, dy = 0) {
  const h = lane.h;
  if (target === 'sky' || target === 'sky-attacker') {
    const base = target === 'sky' ? { x: lane.bx, y: lane.by } : { x: lane.ax, y: lane.ay };
    return { x: base.x - SKY_LEAN * h + dx * h, y: base.y - SKY_HEIGHT * h + dy * h };
  }
  const c = target === 'attacker' ? { x: lane.ax, y: lane.ay } : { x: lane.bx, y: lane.by };
  if (!dx && !dy) return c;
  return { x: c.x + (lane.ux * dx + lane.nx * dy) * h, y: c.y + (lane.uy * dx + lane.ny * dy) * h };
}

/**
 * A lane from the screen point (sx, sy) onto the defender, shaped like `skyLane`'s:
 * `lanePoint(l, 0)` is the point and `lanePoint(l, 1)` the defender centre.
 */
export function laneFromPoint(lane, sx, sy) {
  const drop = Math.max(Math.hypot(lane.bx - sx, lane.by - sy), 1);
  const ux = (lane.bx - sx) / drop;
  const uy = (lane.by - sy) / drop;
  const lead = lane.h * LEAD_H;
  return {
    ...lane,
    ax: sx - ux * lead,
    ay: sy - uy * lead,
    ux,
    uy,
    nx: -uy,
    ny: ux,
    angleDeg: (Math.atan2(uy, ux) * 180) / Math.PI,
    length: drop + lead,
  };
}

const beatMsOf = (params, fallback) => (Number.isFinite(params?.beatMs) && params.beatMs > 0 ? params.beatMs : fallback);

/**
 * Pillar columns: `count` columns spread evenly over ±spread/2 h across the screen, each
 * `stagger` ms after the last; `s` is each column's own progress (null before it starts).
 * One column with no spread is 063's pillar.
 */
export function pillarColumns(s, h, params) {
  const { count, spread, stagger } = withDefaults('pillar', params);
  const beatMs = beatMsOf(params, 600);
  const out = [];
  for (let i = 0; i < count; i += 1) {
    const x = count > 1 ? (-spread / 2 + (spread * i) / (count - 1)) * h : 0;
    const delay = (i * stagger) / beatMs;
    if (delay === 0) out.push({ x, s });
    else out.push({ x, s: s < delay || delay >= 1 ? null : (s - delay) / (1 - delay) });
  }
  return out;
}

/**
 * Fins: `count` short tongue spokes round the anchor spinning at `rpm` (ring kind 'fins').
 * Offsets from the anchor, screen degrees.
 */
export function finsPose(s, h, params) {
  const { count, r0, rpm } = withDefaults('ring', params);
  const beatMs = beatMsOf(params, 600);
  const c = clamp01(s);
  const turn = (rpm / 60) * 360 * c * (beatMs / 1000);
  const env = Math.sin(Math.PI * c) ** 0.6;
  const out = [];
  for (let i = 0; i < count; i += 1) {
    const angleDeg = (i * 360) / count + turn;
    out.push({
      x: Math.cos(rad(angleDeg)) * r0 * h,
      y: Math.sin(rad(angleDeg)) * r0 * h * 0.6,
      angleDeg,
      length: h * 0.3 * env,
      width: h * 0.12,
      alpha: env,
    });
  }
  return out;
}

/** Shards in `cluster` mode: still fragments at the anchor's base, fading in and held to the end. */
export function clusterPose(s, h, seed, params) {
  const { count } = withDefaults('shards', params);
  const rand = seededRandom(seed);
  const c = clamp01(s);
  const grow = easeOutCubic(clamp01(c / 0.2));
  const out = [];
  for (let i = 0; i < count; i += 1) {
    const u = count > 1 ? i / (count - 1) - 0.5 : 0;
    const length = h * (0.22 + 0.2 * rand()) * grow;
    out.push({
      x: u * h * 0.9,
      y: 0.5 * h - h * 0.02 * rand(),
      angleDeg: -90 + (rand() - 0.5) * 50,
      length,
      width: h * 0.14,
      alpha: clamp01(c / 0.15),
    });
  }
  return out;
}

/**
 * Bolts: `count` jagged polylines (boltPose each), their ends fanned over `spread` h across
 * the defender's footprint on screen, bowed `curve` h along each bolt's normal. One bolt with
 * no curve is 063's bolt.
 */
export function boltPoses(s, lane, seed, elapsedMs, params, timing = {}) {
  const p = withDefaults('bolt', params);
  if (p.count === 1 && p.curve === 0) return [boltPose(s, lane, seed, elapsedMs, p, timing)];
  const out = [];
  for (let i = 0; i < p.count; i += 1) {
    const shift = p.count > 1 ? (-p.spread / 2 + (p.spread * i) / (p.count - 1)) * lane.h : 0;
    const shifted = { ...lane, bx: lane.bx + shift };
    const pose = boltPose(s, shifted, seed + i * 31, elapsedMs, p, timing);
    if (p.curve !== 0) {
      const [x0, y0] = pose.points[0];
      const [x1, y1] = pose.points[pose.points.length - 1];
      const len = Math.hypot(x1 - x0, y1 - y0) || 1;
      const nx = -(y1 - y0) / len;
      const ny = (x1 - x0) / len;
      const n = pose.points.length - 1;
      pose.points = pose.points.map(([x, y], k) => {
        const bow = Math.sin((Math.PI * k) / n) * p.curve * lane.h;
        return [x + nx * bow, y + ny * bow];
      });
    }
    out.push(pose);
  }
  return out;
}

/** Design 089: which re-roll of its path a bolt is on (its forks show on some and not others). */
export const boltStep = (elapsedMs, params) => Math.floor(Math.max(0, Number(elapsedMs) || 0) / withDefaults('bolt', params).rerollMs);

/**
 * Design 089: the bolts as they ran one re-roll ago (`[]` during the first): what the eye still
 * holds of a discharge that has already jumped to a new path.
 */
export function boltAfterimage(s, lane, seed, elapsedMs, params, timing = {}) {
  const { rerollMs } = withDefaults('bolt', params);
  if (!(elapsedMs >= rerollMs)) return [];
  return boltPoses(s, lane, seed, elapsedMs - rerollMs, params, timing);
}

/**
 * Fan: `count` tapered tongues from the anchor, spread evenly over `spread` degrees about
 * `direction` (lane degrees, 180 = away from the defender; 360 = all round), lengths
 * alternating lenMin / lenMax h, growing over the first `grow`, flapping ±flap° at 3 Hz,
 * spinning `spin`°/s, fading over the last 20 %. Angles are lane degrees.
 */
export function fanPose(s, h, params) {
  const { count, spread, direction, lenMin, lenMax, width, grow, flap, spin } = withDefaults('fan', params);
  const beatMs = beatMsOf(params, 600);
  const c = clamp01(s);
  const t = (c * beatMs) / 1000;
  const g = easeOutCubic(clamp01(c / grow));
  const alpha = c > 0.8 ? Math.max(0, (1 - c) / 0.2) : 1;
  const turn = spin * t + flap * Math.sin(TAU * 3 * t);
  const tongues = [];
  for (let i = 0; i < count; i += 1) {
    let offset = 0;
    if (spread >= 360) offset = (i * 360) / count;
    else if (count > 1) offset = -spread / 2 + (spread * i) / (count - 1);
    tongues.push({
      x: 0,
      y: 0,
      angleDeg: direction + offset + turn,
      length: h * (i % 2 ? lenMax : lenMin) * g,
      width: h * width * (0.5 + 0.5 * g),
    });
  }
  return { tongues, alpha };
}

/**
 * Shade: a volume round the anchor growing over the first 25 %, holding, shrinking over the
 * last 25 %. `x, y` the centre (offset from the anchor), `rx, ry` its radii, `swirl` the
 * mottling's turn in radians.
 */
export function shadePose(s, h, params) {
  const { kind, r, rimAlpha, swirl } = withDefaults('shade', params);
  const beatMs = beatMsOf(params, 800);
  const c = clamp01(s);
  const env = c < 0.25 ? easeOutCubic(c / 0.25) : c > 0.75 ? 1 - easeInQuad((c - 0.75) / 0.25) : 1;
  const rx = h * r * env;
  let ry = rx;
  let y = 0;
  if (kind === 'disc') {
    ry = rx * 0.45;
    y = 0.5 * h;
  } else if (kind === 'dome') {
    ry = rx * 1.1;
    y = 0.5 * h;
  } else if (kind === 'giant') {
    ry = 1.1 * h * env;
    y = 0.5 * h - ry;
  }
  return {
    x: 0,
    y,
    rx: kind === 'giant' ? rx * 0.55 : rx,
    ry,
    rimAlpha: rimAlpha * env,
    swirl: (swirl / 60) * TAU * c * (beatMs / 1000),
    alpha: env,
  };
}

const CHAIN_STRING = 0.6;

/**
 * Chain: `links` rings string out along the lane (leading edge -> a head at f = s'²) over the
 * first 60 %, then slide onto an ellipse round the defender (0.75 h along, 0.55 h across)
 * over the last 40 %. Lane frame: `x` along the lane, `y` along its normal, both px from the
 * defender centre; `rotDeg` in lane degrees. `length` (the lane length, px) defaults to 3 h.
 */
export function chainPose(s, h, params) {
  const { links } = withDefaults('chain', params);
  const length = Number.isFinite(params?.length) && params.length > 0 ? params.length : 3 * h;
  const c = clamp01(s);
  const run = length - LEAD_H * h;
  const head = clamp01(c / CHAIN_STRING) ** 2;
  const wrap = easeOutCubic(clamp01((c - CHAIN_STRING) / (1 - CHAIN_STRING)));
  const out = [];
  for (let i = 0; i < links; i += 1) {
    const f = (head * (i + 0.5)) / links;
    const sx = -run * (1 - f);
    const theta = Math.PI + (i / links) * TAU;
    const ex = Math.cos(theta) * 0.75 * h;
    const ey = Math.sin(theta) * 0.55 * h;
    out.push({ x: sx + (ex - sx) * wrap, y: ey * wrap, rotDeg: i % 2 ? 90 : 0 });
  }
  return { links: out, alpha: c > 0.92 ? (1 - c) / 0.08 : 1 };
}

/** Grip: `y` 0 (the sky point) -> 1 (the defender) over 40 %, fingers curling 0 -> 70° over 40–70 %. */
export function gripPose(s) {
  const c = clamp01(s);
  return {
    y: easeOutCubic(clamp01(c / 0.4)),
    curl: 70 * easeOutCubic(clamp01((c - 0.4) / 0.3)),
    alpha: clamp01(c / 0.1),
  };
}
