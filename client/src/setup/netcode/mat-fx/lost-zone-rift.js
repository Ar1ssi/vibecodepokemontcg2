// The Lost Zone rift on the 3D board (lost-zone-rift.mjs): drawn over the Lost Zone pile in the FX
// layer's top pass, so the cards sinking through it show fogged under its void and the pile is
// hidden while it gapes. One palette (violet); the only near-white is its filament edge.
//
// Its lines are light, never drawn strokes: every one fades out toward its tips, the soft glows
// carry scrolling grain, and the hot lines carry light crawling along them (the GPU canvas's
// `energy` style), so none reads as an even ribbon lying on the card.
import { getBoardScene } from '../../board3d/board3d.js';
import { CARD_UNITS, cardScaleFor } from '../../board3d/card-geometry.mjs';
import { LAYER_Z } from '../../board3d/fx/fx-stage.mjs';
import { pilePose, pileThicknessPx } from '../../board3d/pile-poses.mjs';
import { pileVisualCount } from '../../board3d/pile-stack.mjs';
import { cardHalo, playStageFx, sprite } from './board-fx.js';
import {
  RIFT_RGB,
  TEAR_HALF_LENGTH,
  TEAR_LEAN,
  burstMote,
  inflowMote,
  riftOpening,
  riftSeam,
  riftTimeline,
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

  // The void: the darkest thing on the board, so the pile's face under it never shows through as a
  // tinted film; only its middle is a little fogged, where a sinking card fades out of sight.
  ctx.globalCompositeOperation = 'source-over';
  const fog = ctx.createRadialGradient(0, 0, 0, 0, 0, 0.42);
  fog.addColorStop(0, rgba(RIFT_RGB.deep, 0.82));
  fog.addColorStop(0.55, rgba(RIFT_RGB.deep, 0.93));
  fog.addColorStop(1, 'rgba(8, 3, 22, 0.97)');
  ctx.fillStyle = fog;
  tracePath(ctx, outline, true);
  ctx.fill();

  // Far stars and a faint inner light, drifting toward the spine, inside the lips only.
  ctx.save();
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

/**
 * The shut tear's seam along its spine, and the scar it fades to. Light, not a tube: a wide grained
 * glow, a soft hot body and a fine filament core with light crawling along it, each fading out at
 * the seam's ends.
 */
function drawSeam(ctx, spine, seam) {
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
      // The pile glows on the cloth round it as the tear shuts: the seam is the one line over it.
      if (seam.glow > 0.01) back((ctx) => cardHalo(ctx, pile, RIFT_RGB.body, 0.4 * seam.glow));
      top(Math.max(LAYER_Z.top, pile.z), (ctx) => {
        const outline = tearOutline(opening, seed);
        ctx.save();
        tearFrame(ctx);
        if (outline.length > 0) drawTear(ctx, outline, opening, elapsed, seed);
        if (seam.scar > 0 || seam.seam > 0) drawSeam(ctx, spine, seam);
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
