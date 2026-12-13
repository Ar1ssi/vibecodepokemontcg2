// The Lost Zone rift on the 3D board (lost-zone-rift.mjs): drawn over the Lost Zone pile in the FX
// layer's top pass, so the cards sinking through it show fogged under its void and the pile is
// hidden while it gapes. One palette (violet); the only near-white is its filament edge.
//
// Its lines are light, never drawn strokes: every one fades out toward its tips, the soft glows
// carry scrolling grain, and the hot lines carry light crawling along them (the GPU canvas's
// `energy` style), so none reads as an even ribbon lying on the card.
// Design 095: with element kits live the lips and the seam are discharges (the `bolt` kind,
// crackling, tapered to the tips), the void shows its far wall under the far lip, and the rift
// lights the board (`light`) instead of ringing the pile's card; the strokes stay the 2D fallback.
import { getBoardScene } from '../../board3d/board3d.js';
import { CARD_UNITS, cardScaleFor } from '../../board3d/card-geometry.mjs';
import { LAYER_Z } from '../../board3d/fx/fx-stage.mjs';
import { pilePose, pileThicknessPx } from '../../board3d/pile-poses.mjs';
import { pileVisualCount } from '../../board3d/pile-stack.mjs';
import { cardHalo, playStageFx, sprite } from './board-fx.js';
import { emit, rgb01 } from './moves/elements/_emit.js';
import {
  RIFT_LIGHT,
  RIFT_RGB,
  TEAR_HALF_LENGTH,
  TEAR_LEAN,
  burstMote,
  inflowMote,
  lipTongues,
  outlineS,
  seamPath,
  seamReach,
  spineX,
  tearBulge,
  voidStar,
  riftOpening,
  riftSeam,
  riftLightGain,
  riftTimeline,
  seamStrike,
  tearOutline,
  tearSpine,
} from './lost-zone-rift.mjs';

const TEXTURES = Object.freeze({
  sparkle: 'TEX_VFX_Sparkle_2x2.webp',
  stars: 'TEX_VFX_Star_Variants_SubUV_2x2.webp',
  // Live (WebGL): motes are streaks of light along their flight, far stars soft points, the void a nebula.
  streak: 'TEX_VFX_Trail_Soft.webp',
  point: 'TEX_VFX_Gradient_Radial_Small.webp',
  nebula: 'T_VFX_Dark_Clouds_Cosmic.webp',
});
const INFLOW_MOTES = 14;
/** How far back (ms) a mote is sampled to find its heading and speed. */
const MOTE_DT = 12;
const BURST_MOTES = 24;
const VOID_STARS = 11;
/** The pile's bottom layer sits this far off the cloth (pile-mesh.js PILE_LIFT_PX). */
const PILE_LIFT_PX = 1.5;
/** Light crawling along a hot line: bright packets over a stepped flicker; only the filament's bloom. */
const CRAWL = Object.freeze({ id: 'energy', streak: 0.8, speed: 0.9, gain: 0.7 });
/** Grain scrolling through a soft glow, so it is never an even band. */
const GLOW_GRAIN = Object.freeze({ detail: Object.freeze({ amount: 0.55, speed: 0.5, scale: 6, angle: -90 }) });
/** A line's brightness from one tip of the tear to the other: nothing at the tips, full mid-way. */
const TIP_TAPER = Object.freeze([
  [0, 0],
  [0.12, 0.3],
  [0.3, 0.8],
  [0.5, 1],
  [0.7, 0.8],
  [0.88, 0.3],
  [1, 0],
]);

const rgba = ([r, g, b], a) => `rgba(${r}, ${g}, ${b}, ${Math.max(0, Math.min(1, a)).toFixed(3)})`;

/** How far toward the near lip the void's floor sits under the far wall (tear units), live. */
const WALL_DEPTH = 0.08;
const HOT = rgb01(RIFT_RGB.filament);
const GLOW = rgb01(RIFT_RGB.body);
const DEEP = rgb01(RIFT_RGB.deep);
const LIP_HOT = rgb01(RIFT_RGB.hot, 1.15);
/** Each wisp off a lip is puffs along its tongue: [share of its reach, size × its width, alpha]. */
const WISP_PUFFS = Object.freeze([
  [0.15, 0.9, 0.7],
  [0.55, 1.25, 0.45],
  [0.95, 1.6, 0.22],
]);
/**
 * The lit lip, in tear units: its radius where the tear gapes most (a lip thins to nothing at the
 * tips), and how far its brightness wanders along it (0 even … 1 patches out entirely).
 */
const LIP = Object.freeze({ radius: 0.034, minRadius: 0.004, patchy: 0.6 });
const VOID_POINTS = 16;
const DEG = 180 / Math.PI;
/** The tear's length runs along its frame's y: on the stage that heading, in degrees. */
const TEAR_HEADING = 90 + TEAR_LEAN * DEG;

/** A cheap smooth noise along the lip (0 … 1), steady between frames, drifting with time. */
const lipNoise = (s, t, seed) => 0.5 + 0.25 * Math.sin(s * 7.3 + t * 2.1 + seed) + 0.25 * Math.sin(s * 13.1 - t * 3.4 + seed * 1.7);

/**
 * The lit lip round the open tear: a lit tube along the outline, thickest where the tear gapes and
 * thinning to nothing at the tips, its brightness wandering in patches along it, so the edge reads
 * as torn energy rather than a stroked outline.
 */
function emitLips(ctx, outline, open, elapsed, seed) {
  const scale = ctx.stageScale();
  const t = elapsed / 1000;
  const n = outline.length;
  for (let i = 0; i < n; i += 1) {
    const j = (i + 1) % n;
    const sa = outlineS(i);
    const sb = outlineS(j);
    // The two sides meet at each tip: no segment across the tip.
    if (Math.sign(sa) !== Math.sign(sb) && Math.abs(sa) > 0.9) continue;
    const ra = LIP.minRadius + (LIP.radius - LIP.minRadius) * tearBulge(sa) * open;
    const rb = LIP.minRadius + (LIP.radius - LIP.minRadius) * tearBulge(sb) * open;
    const patch = 1 - LIP.patchy * (1 - Math.min(1, Math.max(0, lipNoise((sa + sb) / 2 + (i > n / 2 ? 3 : 0), t, seed))));
    const a = ctx.stagePoint(outline[i][0], outline[i][1]);
    const b = ctx.stagePoint(outline[j][0], outline[j][1]);
    // Its core in the rift's own hot violet: a near-white core drew the lip as a crisp pale edge.
    emit(ctx, 'tube', { a, b, radius: ra * scale, radiusEnd: rb * scale, body: GLOW, hot: LIP_HOT, alpha: open * patch, seed, along: i * 9, flow: 1.6, glow: 1.6, grain: 0.7 });
  }
}

/**
 * The void leaking at its lips: soft wisps of violet vapour, lit from inside, drifting out of each
 * lip and up off the board as they thin (flame jets here read as straight thorns).
 */
function emitWisps(ctx, opening, elapsed, seed) {
  const scale = ctx.stageScale();
  lipTongues(elapsed, opening, seed).forEach((tongue, index) => {
    if (!(tongue.length > 0.004) || !(tongue.alpha > 0.02)) return;
    for (const [along, grow, fade] of WISP_PUFFS) {
      const at = ctx.stagePoint(tongue.x + tongue.out * tongue.length * along, tongue.y - tongue.length * 0.25 * along);
      emit(ctx, 'smoke', {
        at: { ...at, z: at.z + tongue.rise * along * scale },
        radius: tongue.width * grow * scale,
        alpha: tongue.alpha * fade,
        seed: seed + index * 1.7 + along,
        tint: DEEP,
        light: rgb01(RIFT_RGB.hot, 1.3),
        density: 0.45,
        rise: 0.6,
        glow: 0.55,
      });
    }
  });
}

/**
 * Deep space through the tear: a nebula turning slowly far down (two layers at two depths) and
 * points of light falling away from the lips toward the spine, shrinking as they recede.
 */
function emitDepths(ctx, opening, elapsed, seed) {
  const open = Math.min(1, opening.width);
  const scale = ctx.stageScale();
  const centre = ctx.stagePoint(spineX(0, seed), 0);
  const length = 2 * TEAR_HALF_LENGTH * opening.length * scale;
  // Faint: the void stays the darkest thing on the board, with structure far down in it.
  for (const [size, spin, gain, frame] of [
    [1.05, 6, 0.32, 0],
    [0.62, -11, 0.22, 0],
  ]) {
    emit(ctx, 'sprite', {
      texture: TEXTURES.nebula,
      channel: 'rgba',
      at: centre,
      size: length * size,
      aspect: 0.42 * open,
      alignDeg: TEAR_HEADING,
      rotation: spin * Math.sin(elapsed / 900),
      colour: [3.2 * gain, 1.3 * gain, 1.4 * gain],
      alpha: open,
      frame,
    });
  }
  for (let index = 0; index < VOID_POINTS; index += 1) {
    const star = voidStar(elapsed, index, VOID_POINTS, opening, seed);
    if (!star || !(star.alpha > 0.01)) continue;
    const colour = index % 3 === 0 ? rgb01(RIFT_RGB.filament, 1.6) : rgb01(RIFT_RGB.hot, 1.4);
    emit(ctx, 'sprite', { texture: TEXTURES.point, at: ctx.stagePoint(star.x, star.y), size: star.size * scale, colour, alpha: star.alpha });
  }
}

/**
 * A mote as a streak of light along its flight: a stretched soft trail whose bright head leads,
 * longer the faster it goes (tear units per ms → its length).
 */
function emitStreak(at, heading, speed, size, colour, alpha, ctx) {
  const length = size * (1.2 + Math.min(2.5, speed * 500));
  emit(ctx, 'sprite', { texture: TEXTURES.streak, at, size: length, aspect: Math.min(0.5, size / length) * 1.1, alignDeg: heading + 180, colour, alpha });
}

/** The Lost Zone pile of `user` as the scene draws it: stage centre, card size, top's height. Null when not drawn. */
function lostZonePile(scene, user) {
  const { layout, model } = scene?.inspect?.() ?? {};
  const pose = layout ? pilePose(user, 'lostZone', layout) : null;
  const box = layout?.[user]?.cardBox?.lostZone;
  if (!pose || !(box?.h > 0)) return null;
  const count = Math.max(0, Number(model?.piles?.[user]?.lostZone?.count) || 0);
  const scale = cardScaleFor(pose.widthPx);
  const layers = Math.max(0, pileVisualCount(count) - 1);
  const top = PILE_LIFT_PX + pileThicknessPx(layers, scale) + (count > 0 ? CARD_UNITS.t * scale : 0);
  return { x: pose.x, y: -pose.y, w: box.w, h: box.h, z: top + 1 };
}

/** A stroke colour that fades out at both tips (tear units: the tear's length runs along y). */
const tapered = (ctx, halfLength, rgb, alpha) => {
  const gradient = ctx.createLinearGradient(0, -halfLength, 0, halfLength);
  for (const [at, k] of TIP_TAPER) gradient.addColorStop(at, rgba(rgb, alpha * k));
  return gradient;
};

const tracePath = (ctx, points, close) => {
  ctx.beginPath();
  points.forEach(([x, y], index) => (index === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y)));
  if (close) ctx.closePath();
};

/** The tear in tear units (the pile card's height), drawn under `ctx`'s transform. */
function drawTear(ctx, outline, opening, elapsed, seed) {
  const open = Math.min(1, opening.width);
  const halfLength = TEAR_HALF_LENGTH * opening.length;
  const live = Boolean(ctx.fxElements?.live);
  if (live) {
    // The user's second look pass ("look at the stars and the outline"): no outline traced round
    // the tear and no star stamps. Its edge is torn energy (a lit lip of uneven light, the void
    // leaking off it as vapour) and inside it is deep space. Thin bolts here read as beaded stitching.
    drawVoid(ctx, outline, open, elapsed, seed);
    emitDepths(ctx, opening, elapsed, seed);
    emitLips(ctx, outline, open, elapsed, seed);
    emitWisps(ctx, opening, elapsed, seed);
    return;
  }
  // The grained glow round the lips: under the void, so only its outer half shows.
  ctx.globalCompositeOperation = 'lighter';
  tracePath(ctx, outline, true);
  ctx.fxMod = GLOW_GRAIN;
  ctx.filter = 'blur(0.05px)';
  ctx.lineWidth = 0.11;
  ctx.strokeStyle = tapered(ctx, halfLength, RIFT_RGB.body, 0.5 * open);
  ctx.stroke();
  ctx.filter = 'blur(0.012px)';
  ctx.lineWidth = 0.04;
  ctx.strokeStyle = tapered(ctx, halfLength, RIFT_RGB.hot, 0.6 * open);
  ctx.stroke();
  ctx.filter = 'none';
  ctx.fxMod = null;

  drawVoid(ctx, outline, open, elapsed, seed);

  // The lips: a hot band with a fine filament on its edge, light crawling along both.
  ctx.globalCompositeOperation = 'lighter';
  tracePath(ctx, outline, true);
  ctx.fxStyle = CRAWL;
  ctx.lineWidth = 0.026;
  ctx.strokeStyle = tapered(ctx, halfLength, RIFT_RGB.hot, 0.7 * open);
  ctx.stroke();
  ctx.lineWidth = 0.009;
  ctx.strokeStyle = tapered(ctx, halfLength, RIFT_RGB.filament, 0.9 * open);
  ctx.stroke();
  ctx.fxStyle = null;
}

/** The void inside the lips (matter: it covers the pile), its far wall, its fog and far stars. */
function drawVoid(ctx, outline, open, elapsed, seed) {
  // The void: the darkest thing on the board, so the pile's face under it never shows through as a
  // tinted film; only its middle is a little fogged, where a sinking card fades out of sight.
  ctx.globalCompositeOperation = 'source-over';
  const fog = ctx.createRadialGradient(0, 0, 0, 0, 0, 0.42);
  fog.addColorStop(0, rgba(RIFT_RGB.deep, 0.82));
  fog.addColorStop(0.55, rgba(RIFT_RGB.deep, 0.93));
  fog.addColorStop(1, 'rgba(8, 3, 22, 0.97)');
  ctx.save();
  tracePath(ctx, outline, true);
  ctx.clip();
  if (ctx.fxElements?.live) {
    // Design 095: a hole seen from above and a little toward the player shows its far side under
    // the far lip: the wall in the rift's light, then the floor (the outline shifted toward the
    // near lip) in the dark over it.
    const wall = ctx.createLinearGradient(0, -0.6, 0, 0.6);
    wall.addColorStop(0, rgba(RIFT_RGB.body, 0.92));
    wall.addColorStop(0.45, rgba(RIFT_RGB.deep, 0.96));
    wall.addColorStop(1, 'rgba(8, 3, 22, 0.97)');
    ctx.fillStyle = wall;
    tracePath(ctx, outline, true);
    ctx.fill();
    ctx.fillStyle = fog;
    tracePath(ctx, outline.map(([x, y]) => [x * 0.94, y + WALL_DEPTH * open]), true);
    ctx.fill();
  } else {
    ctx.fillStyle = fog;
    tracePath(ctx, outline, true);
    ctx.fill();
  }

  if (ctx.fxElements?.live) {
    // Live, the far stars and the inner light are emitDepths' (points of light and a nebula).
    ctx.restore();
    return;
  }
  // Far stars and a faint inner light, drifting toward the spine, inside the lips only.
  tracePath(ctx, outline, true);
  ctx.clip();
  ctx.globalCompositeOperation = 'lighter';
  const haze = ctx.createRadialGradient(0, 0, 0, 0, 0, 0.3);
  haze.addColorStop(0, rgba(RIFT_RGB.body, 0.2 * open));
  haze.addColorStop(1, rgba(RIFT_RGB.body, 0));
  ctx.fillStyle = haze;
  ctx.fillRect(-0.4, -0.8, 0.8, 1.6);
  for (let index = 0; index < VOID_STARS; index += 1) {
    const a = Math.sin(seed * 12.9898 + index * 78.233) * 43758.5453;
    const b = Math.sin(seed * 39.3468 + index * 11.135) * 24634.6345;
    const fx = a - Math.floor(a);
    const fy = b - Math.floor(b);
    const drift = 1 - 0.25 * ((elapsed / 900 + fx) % 1);
    const twinkle = 0.55 + 0.45 * Math.sin(elapsed / 140 + index * 2.3);
    ctx.fillStyle = rgba(index % 3 === 0 ? RIFT_RGB.filament : RIFT_RGB.hot, 0.75 * twinkle * open);
    ctx.beginPath();
    ctx.arc((fx - 0.5) * 0.36 * drift, (fy - 0.5) * 1.2, 0.007 + 0.006 * fx, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.restore();
}

/**
 * The shut tear's seam along its spine, and the scar it fades to. Light, not a tube: a wide grained
 * glow, a soft hot body and a fine filament core with light crawling along it, each fading out at
 * the seam's ends.
 */
function drawSeam(ctx, spine, seam, { strike = 0, elapsed = 0, seed = 1, timeline } = {}) {
  if (ctx.fxElements?.live) {
    // The seal: a seam of light along the spine that zips shut from both tips toward the middle
    // (seamReach), thickest at its middle, flaring with each re-strike while it holds (no thin
    // discharge along it: at this size a bolt's core reads as beaded stitching).
    const reach = seamReach(elapsed, timeline);
    const path = seamPath(seed, reach);
    if (path.length < 2) return;
    const scale = ctx.stageScale();
    const glow = Math.max(seam.seam * (0.6 + 0.4 * strike), 0.5 * seam.scar);
    for (let i = 1; i < path.length; i += 1) {
      const sa = (-1 + (2 * (i - 1)) / (path.length - 1)) * reach;
      const sb = (-1 + (2 * i) / (path.length - 1)) * reach;
      const ra = (0.005 + 0.026 * tearBulge(sa / Math.max(reach, 1e-3))) * scale;
      const rb = (0.005 + 0.026 * tearBulge(sb / Math.max(reach, 1e-3))) * scale;
      emit(ctx, 'tube', { a: ctx.stagePoint(...path[i - 1]), b: ctx.stagePoint(...path[i]), radius: ra, radiusEnd: rb, body: GLOW, hot: HOT, alpha: glow, seed, along: i * 9, flow: 2.4, glow: 1.8, grain: 0.5 });
    }
    return;
  }
  ctx.globalCompositeOperation = 'lighter';
  tracePath(ctx, spine, false);
  ctx.lineCap = 'round';
  if (seam.scar > 0) {
    ctx.lineWidth = 0.022;
    ctx.strokeStyle = tapered(ctx, TEAR_HALF_LENGTH, RIFT_RGB.body, 0.45 * seam.scar);
    ctx.stroke();
  }
  if (seam.seam > 0.01) {
    ctx.fxMod = GLOW_GRAIN;
    ctx.filter = 'blur(0.06px)';
    ctx.lineWidth = 0.2;
    ctx.strokeStyle = tapered(ctx, TEAR_HALF_LENGTH, RIFT_RGB.body, 0.34 * seam.seam);
    ctx.stroke();
    ctx.fxMod = null;
    ctx.filter = 'blur(0.022px)';
    ctx.lineWidth = 0.06;
    ctx.strokeStyle = tapered(ctx, TEAR_HALF_LENGTH, RIFT_RGB.hot, 0.5 * seam.seam);
    ctx.stroke();
    ctx.filter = 'none';
    ctx.fxStyle = CRAWL;
    ctx.lineWidth = 0.014;
    ctx.strokeStyle = tapered(ctx, TEAR_HALF_LENGTH, RIFT_RGB.filament, 0.9 * seam.seam);
    ctx.stroke();
    ctx.fxStyle = null;
  }
}

/**
 * Plays the rift on `user`'s Lost Zone pile for cards that land there at `arrivals` ms (none: it
 * only opens and shuts). Returns the scene's length in ms (the plan's hold), 0 when no scene
 * draws the pile.
 * @param {'self'|'opp'} user
 * @param {number[]} [arrivals]
 */
export function playLostZoneRift(user, arrivals = []) {
  const scene = getBoardScene();
  const pile = scene ? lostZonePile(scene, user) : null;
  if (!pile) return 0;
  const seed = 1 + Math.floor(Math.random() * 1e6);
  const timeline = riftTimeline(arrivals);
  const spine = tearSpine(seed);
  const cos = Math.cos(TEAR_LEAN);
  const sin = Math.sin(TEAR_LEAN);
  const toStage = (ux, uy) => ({ x: pile.x + (ux * cos - uy * sin) * pile.h, y: pile.y + (ux * sin + uy * cos) * pile.h });
  const tearFrame = (ctx) => {
    ctx.translate(pile.x, pile.y);
    ctx.rotate(TEAR_LEAN);
    ctx.scale(pile.h, pile.h);
  };

  const played = playStageFx(scene, {
    ms: timeline.ms,
    unit: pile.h,
    seed,
    draw({ back, top }, _t, elapsed) {
      const opening = riftOpening(elapsed, timeline);
      const seam = riftSeam(elapsed, timeline);
      back((ctx) => {
        if (ctx.fxElements?.live) {
          // Design 095: the rift lights the pile and the cloth round it, flashing as it seals.
          const gain = riftLightGain(elapsed, timeline);
          if (gain > 0.01) {
            emit(ctx, 'light', { at: { x: pile.x, y: pile.y, z: pile.z + RIFT_LIGHT.rise * pile.h }, rgb: GLOW.map((v) => v * gain), radius: RIFT_LIGHT.radius * pile.h });
          }
          return;
        }
        // 2D: the pile glows on the cloth round it as the tear shuts: the seam is the one line over it.
        if (seam.glow > 0.01) cardHalo(ctx, pile, RIFT_RGB.body, 0.4 * seam.glow);
      });
      top(Math.max(LAYER_Z.top, pile.z), (ctx) => {
        const outline = tearOutline(opening, seed);
        ctx.save();
        tearFrame(ctx);
        if (outline.length > 0) drawTear(ctx, outline, opening, elapsed, seed);
        if (seam.scar > 0 || seam.seam > 0) drawSeam(ctx, spine, seam, { strike: seamStrike(elapsed, timeline, seed), elapsed, seed, timeline });
        ctx.restore();
        const live = Boolean(ctx.fxElements?.live);
        /** A mote's stage heading (degrees) and speed (tear units per ms), from where it was a moment ago. */
        const flight = (mote, before) => {
          if (!before) return { heading: TEAR_HEADING, speed: 0 };
          const a = toStage(before.x, before.y);
          const b = toStage(mote.x, mote.y);
          return { heading: Math.atan2(b.y - a.y, b.x - a.x) * DEG, speed: Math.hypot(mote.x - before.x, mote.y - before.y) / MOTE_DT };
        };
        for (let index = 0; index < INFLOW_MOTES; index += 1) {
          const mote = inflowMote(elapsed, index, INFLOW_MOTES, timeline, seed);
          if (!mote) continue;
          const at = toStage(mote.x, mote.y);
          if (live) {
            // Matter pulled in: it comes down out of the air as it spirals into the tear.
            const { heading, speed } = flight(mote, inflowMote(elapsed - MOTE_DT, index, INFLOW_MOTES, timeline, seed));
            const height = Math.hypot(mote.x, mote.y) * 0.35 * pile.h;
            emitStreak({ ...at, z: pile.z + 2 + height }, heading, speed, mote.size * 0.4 * pile.h, rgb01(RIFT_RGB.hot, 1.5), mote.alpha, ctx);
            continue;
          }
          sprite(ctx, TEXTURES.sparkle, { ...at, z: pile.z + 2 }, mote.size * pile.h, RIFT_RGB.hot, 1.2, mote.alpha, { frame: mote.frame });
        }
        for (let index = 0; index < BURST_MOTES; index += 1) {
          const mote = burstMote(elapsed, index, BURST_MOTES, timeline, seed);
          if (!mote) continue;
          const at = toStage(mote.x, mote.y);
          const colour = index % 3 === 0 ? RIFT_RGB.filament : RIFT_RGB.hot;
          if (live) {
            // Sparks blown off the seam as it shuts, streaking out and slowing.
            const { heading, speed } = flight(mote, burstMote(elapsed - MOTE_DT, index, BURST_MOTES, timeline, seed));
            emitStreak({ ...at, z: pile.z + 3 + mote.size * pile.h }, heading, speed, mote.size * 0.35 * pile.h, rgb01(colour, 1.6), mote.alpha, ctx);
            continue;
          }
          sprite(ctx, TEXTURES.stars, { ...at, z: pile.z + 3 }, mote.size * pile.h * 1.3, colour, 1.3, mote.alpha, { frame: mote.frame, rotation: index * 41 });
        }
      });
    },
  });
  return played ? timeline.ms : 0;
}
