// Design 079: the element kinds the layer builds, by the name element kits emit. Each entry is
// `define({ three, textures, uniforms, layer, debug })` → { kind, object3d, needsBoard(), begin(),
// push(params) → boolean, finish(uniforms), counts?(), dispose() }.
import { defineBolt } from './bolt.js';
import { boltSamples } from './bolt.mjs';
import { defineDebris } from './debris.js';
import { debrisSamples } from './debris.mjs';
import { defineFireball } from './fireball.js';
import { fireballSamples } from './fireball.mjs';
import { defineFlameJet } from './flame-jet.js';
import { defineDim, defineLight, defineOccluder } from './fx-light.js';
import { dimSamples, lightSamples, occluderSamples } from './fx-light.mjs';
import { flameJetSamples } from './flame-jet.mjs';
import { defineHaze } from './haze.js';
import { hazeSamples } from './haze.mjs';
import { defineLens } from './lens.js';
import { lensSamples } from './lens.mjs';
import { definePlasma } from './plasma.js';
import { plasmaSamples } from './plasma.mjs';
import { defineSmoke } from './smoke.js';
import { smokeSamples } from './smoke.mjs';
import { defineSprite } from './sprite.js';
import { defineWaterBeam } from './water-beam.js';
import { waterBeamSamples } from './water-beam.mjs';
import { defineWaterDrop } from './water-drop.js';
import { waterDropSamples } from './water-drop.mjs';
import { spriteSamples } from './sprite.mjs';
import { defineRod, defineTube } from './tube.js';
import { rodSamples, tubeSamples } from './tube.mjs';

export const ELEMENT_KINDS = Object.freeze({
  sprite: defineSprite,
  fireball: defineFireball,
  flameJet: defineFlameJet,
  bolt: defineBolt,
  plasma: definePlasma,
  waterBeam: defineWaterBeam,
  waterDrop: defineWaterDrop,
  lens: defineLens,
  smoke: defineSmoke,
  debris: defineDebris,
  haze: defineHaze,
  // Design 095: lit round volumes along a path (light and matter).
  tube: defineTube,
  rod: defineRod,
  // Design 095: collectors for the relight pass (they draw nothing themselves).
  light: defineLight,
  dim: defineDim,
  occluder: defineOccluder,
});

/** Per kind, emits that exercise its shader paths (scripts/fx/check-element-shaders.mjs). */
export const ELEMENT_SAMPLES = Object.freeze({
  sprite: spriteSamples,
  fireball: fireballSamples,
  flameJet: flameJetSamples,
  bolt: boltSamples,
  plasma: plasmaSamples,
  waterBeam: waterBeamSamples,
  waterDrop: waterDropSamples,
  lens: lensSamples,
  smoke: smokeSamples,
  debris: debrisSamples,
  haze: hazeSamples,
  tube: tubeSamples,
  rod: rodSamples,
  light: lightSamples,
  dim: dimSamples,
  occluder: occluderSamples,
});
