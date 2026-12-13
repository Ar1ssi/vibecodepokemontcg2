// Design 079 slice 7: element beats every type shares. The impact flash (the most used drawer) is
// our own 3D contact (I324: `_contact.js`, matter and light in the material's contact style); a
// slash keeps the type's tongue for its body and gains a bright slash streak along it; an aura is a
// soft glow breathing round the card. A type's own element kit may still replace any of them.
import { centreOf } from '../move-drawers.js';
import { auraPose, flashPose, slashPose, vignettePose } from '../move-poses.mjs';
import { emitContact } from './_contact.js';
import { elementKit } from './_kit.js';
import { alphaOf, dissolveOf, emit, rgb01, stageAngle, stageLen, stageOf } from './_emit.js';

const WHITE = Object.freeze([255, 255, 255]);
const TEXTURES = Object.freeze({
  glow: 'TEX_VFX_Gradient_Radial.webp',
  slash: 'T_VFX_Slash_1x4.webp',
});
/** A Slash_1x4 frame is four times as wide as it is tall. */
const SLASH_ASPECT = 0.25;
const DEG = Math.PI / 180;
/** A contact's size over the flash's final radius (r1 lane heights, 1.3 by default). */
const CONTACT_SCALE = 0.8;

/**
 * Design 089: how each material's hit lands (`_contact.js` draws each style). One flash for every
 * type made a Fire move and a Rock move meet their target alike; a blow (fighting, aura, normal)
 * throws sparks and dust. Light blooms, water splashes, electricity cracks, hard things shatter into
 * shards, bright things burst into fine sparks, living things scatter flakes.
 */
export const CONTACT_STYLE = Object.freeze({
  fire: 'bloom',
  solar: 'bloom',
  dragon: 'bloom',
  psychic: 'bloom',
  ghost: 'bloom',
  dark: 'bloom',
  poison: 'bloom',
  water: 'splash',
  mud: 'splash',
  electric: 'crack',
  buzz: 'crack',
  ice: 'shatter',
  aurora: 'shatter',
  rock: 'shatter',
  ground: 'shatter',
  ancient: 'shatter',
  steel: 'star',
  gem: 'star',
  silver: 'star',
  fairy: 'star',
  stellar: 'star',
  grass: 'scatter',
  petal: 'scatter',
  bug: 'scatter',
  flying: 'scatter',
});

/**
 * The impact flash at the target: our own contact in its material's style over the beat, sized
 * by the flash's final radius.
 */
function impactFlash(ctx, lane, s, info) {
  const c = centreOf(lane, info.params?.target);
  const { palette, key } = info.material;
  emitContact(ctx, {
    at: stageOf(ctx, c.x, c.y),
    size: stageLen(ctx, flashPose(1, lane.h, info.params).r) * CONTACT_SCALE,
    s,
    a: alphaOf(ctx, 1),
    palette,
    style: Object.hasOwn(CONTACT_STYLE, key) ? CONTACT_STYLE[key] : 'spike',
    key,
    seed: info.seed ?? 0,
    direction: stageAngle(ctx, lane.angleDeg ?? -90),
    time: info.time ?? s,
    dissolve: dissolveOf(ctx),
  });
}

/**
 * The slash: each arc keeps the type's own tongue (its element or canvas body) and gains a
 * TCG Live slash streak laid along it on screen, where the canvas drew a thin white line.
 */
function slashArc(ctx, lane, s, info) {
  const c = centreOf(lane, info.params?.target);
  const { palette } = info.material;
  const white = palette.white ?? WHITE;
  slashPose(s, lane.h, info.params).forEach((t, index) => {
    if (!(t.length > 0) || !(t.alpha > 0)) return;
    const x = c.x + t.x;
    const y = c.y + t.y;
    info.material.tongue(
      ctx,
      { x, y, angleDeg: t.angleDeg, length: t.length, width: t.width, time: info.time, seed: (info.seed ?? 0) + index * 2.7 },
      { alpha: t.alpha, hot: 1 }
    );
    const mid = 0.5 * t.length;
    emit(ctx, 'sprite', {
      texture: TEXTURES.slash,
      channel: 'a',
      at: stageOf(ctx, x + Math.cos(t.angleDeg * DEG) * mid, y + Math.sin(t.angleDeg * DEG) * mid),
      size: stageLen(ctx, t.length) * 1.3,
      aspect: SLASH_ASPECT * 1.6,
      alignDeg: stageAngle(ctx, t.angleDeg),
      frame: 3 - (index % 2),
      colour: rgb01(palette.hot, 0.6).map((v, i) => v + rgb01(white, 1.2)[i]),
      alpha: alphaOf(ctx, t.alpha * (0.5 + 0.5 * t.edge)),
      dissolve: dissolveOf(ctx),
    });
  });
}

/**
 * The aura: a soft glow breathing round the card. Design 089: no ring. The energy ring and the
 * ring-with-inner-glow texture it carried each drew a circle on the cloth round the attacker,
 * which the user had already cut from the canvas drawer as clip art ("charge rings on the floor
 * around the attacker"). The breathing is a second, tighter glow.
 */
function aura(ctx, lane, s, info) {
  const pose = auraPose(s, lane.h, { ...info.params, beatMs: info.beatMs });
  if (!(pose.alpha > 0)) return;
  const c = centreOf(lane, info.params?.target);
  const at = stageOf(ctx, c.x, c.y);
  const size = stageLen(ctx, pose.r) * 2.7;
  const { palette } = info.material;
  const a = alphaOf(ctx, pose.alpha);
  const breath = 1 + 0.06 * Math.sin((info.time ?? 0) * 6);
  emit(ctx, 'sprite', { texture: TEXTURES.glow, at, size: size * 1.3, colour: rgb01(palette.body, 1), alpha: a * 0.45 });
  emit(ctx, 'sprite', { texture: TEXTURES.glow, at, size: size * 0.8 * breath, colour: rgb01(palette.hot, 1.1), alpha: a * 0.3 });
}

/**
 * Design 095 § D4: how a vignette dims the scene. `gain` × the pose's alpha is the dim's amount (up
 * to `max`); the light becomes the material's shade, lifted `lift` of the way to white, so a fire
 * storm darkens toward ember-brown and a thunderstorm toward slate, never to black.
 */
export const VIGNETTE_DIM = Object.freeze({ gain: 1.4, max: 0.6, lift: 0.25 });
const DEFAULT_SHADE = Object.freeze([20, 20, 30]);

/**
 * Design 095 § D4: a vignette is the scene's light dropping round the target, not a painted ring:
 * a `dim` on the relit board, clear over the card (the pose's inner radius) and darkest round it.
 */
function vignette(ctx, lane, s, info) {
  const v = vignettePose(s, lane.h, info.params);
  if (!(v.alpha > 0)) return;
  const c = centreOf(lane, info.params.target);
  const tint = rgb01(info.material.shade ?? DEFAULT_SHADE).map((value) => value + (1 - value) * VIGNETTE_DIM.lift);
  emit(ctx, 'dim', {
    at: stageOf(ctx, c.x, c.y),
    radius: stageLen(ctx, v.outer),
    inner: stageLen(ctx, v.inner),
    amount: Math.min(VIGNETTE_DIM.max, v.alpha * VIGNETTE_DIM.gain),
    tint,
  });
}

export const sharedBeats = elementKit({ beats: { impactFlash, slashArc, aura, vignette } });
