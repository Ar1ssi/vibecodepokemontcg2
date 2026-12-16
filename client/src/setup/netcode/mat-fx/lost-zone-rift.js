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
import { boltSegments } from '../../board3d/fx/elements/bolt.mjs';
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
  crackle,
  inflowMote,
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
});
const INFLOW_MOTES = 14;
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

/**
 * Design 095 § D5, in tear units (× the pile card's height): the lips' and the seam's bolt core
 * widths and how far their crackle strays off the path; how deep the far wall shows.
 */
const CRACKLE = Object.freeze({ lipWidth: 0.022, lipJag: 0.02, seamWidth: 0.026, seamJag: 0.035, scarWidth: 0.014 });
const WALL_DEPTH = 0.08;
const HOT = rgb01(RIFT_RGB.filament);
const GLOW = rgb01(RIFT_RGB.body);

/** TIP_TAPER at `u` (0 one tip … 1 the other). */
const taperAt = (u) => {
  const c = Math.max(0, Math.min(1, u));
  for (let i = 1; i < TIP_TAPER.length; i += 1) {
    const [x1, k1] = TIP_TAPER[i];
    const [x0, k0] = TIP_TAPER[i - 1];
    if (c <= x1) return k0 + ((c - x0) / (x1 - x0)) * (k1 - k0);
  }
  return 0;
};

/**
 * A tear-unit path as crackling `bolt` segments (stage px through the ctx's transform), each as
 * bright as TIP_TAPER says at its place along the tear (`halfLength`), so the discharge thins out
 * toward the tips as the strokes do.
 */
function emitCrackle(ctx, path, { width, alpha, seed, halfLength, floor = 0 }) {
  if (!(alpha > 0) || !(halfLength > 0)) return;
  // A repeated point would make no segment and shift the rest off their place on the path.
  const points = path.filter((p, i) => i === 0 || p[0] !== path[i - 1][0] || p[1] !== path[i - 1][1]);
  if (points.length < 2) return;
  const stage = points.map(([x, y]) => ctx.stagePoint(x, y));
  const segments = boltSegments(stage, { width: width * ctx.stageScale(), alpha, seed, hot: HOT, glow: GLOW });
  segments.forEach((segment, index) => {
    const y = (points[index][1] + points[index + 1][1]) / 2;
    const k = floor + (1 - floor) * taperAt((y / halfLength + 1) / 2);
    if (k > 0.01) emit(ctx, 'bolt', { ...segment, alpha: segment.alpha * k });
  });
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
    drawVoid(ctx, outline, open, elapsed, seed);
    // The lips stay lit nearer their tips than the strokes do (a floor on the taper): they are the
    // tear's edge, and a dark ragged edge reads as torn paper.
    emitCrackle(ctx, crackle(outline, { jag: CRACKLE.lipJag, seed, elapsed, closed: true }), { width: CRACKLE.lipWidth, alpha: open, seed, halfLength, floor: 0.35 });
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
function drawSeam(ctx, spine, seam, { strike = 0, elapsed = 0, seed = 1 } = {}) {
  if (ctx.fxElements?.live) {
    // Design 095: the seal is a discharge along the spine, re-striking while it holds; the scar its
    // thin afterglow; both crackle and thin out to the tips.
    const path = crackle(spine, { jag: CRACKLE.seamJag, seed: seed + 11, elapsed });
    emitCrackle(ctx, path, { width: CRACKLE.seamWidth, alpha: strike, seed: seed + 3, halfLength: TEAR_HALF_LENGTH });
    emitCrackle(ctx, path, { width: CRACKLE.scarWidth, alpha: 0.4 * seam.scar, seed: seed + 5, halfLength: TEAR_HALF_LENGTH });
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
        if (seam.scar > 0 || seam.seam > 0) drawSeam(ctx, spine, seam, { strike: seamStrike(elapsed, timeline, seed), elapsed, seed });
        ctx.restore();
        for (let index = 0; index < INFLOW_MOTES; index += 1) {
          const mote = inflowMote(elapsed, index, INFLOW_MOTES, timeline, seed);
          if (!mote) continue;
          const at = toStage(mote.x, mote.y);
          sprite(ctx, TEXTURES.sparkle, { ...at, z: pile.z + 2 }, mote.size * pile.h, RIFT_RGB.hot, 1.2, mote.alpha, { frame: mote.frame });
        }
        for (let index = 0; index < BURST_MOTES; index += 1) {
          const mote = burstMote(elapsed, index, BURST_MOTES, timeline, seed);
          if (!mote) continue;
          const at = toStage(mote.x, mote.y);
          const colour = index % 3 === 0 ? RIFT_RGB.filament : RIFT_RGB.hot;
          sprite(ctx, TEXTURES.stars, { ...at, z: pile.z + 3 }, mote.size * pile.h * 1.3, colour, 1.3, mote.alpha, { frame: mote.frame, rotation: index * 41 });
        }
      });
    },
  });
  return played ? timeline.ms : 0;
}
