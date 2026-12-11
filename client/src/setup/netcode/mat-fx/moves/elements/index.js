// Design 079: element kits by material key (materials/index.js). Every material gets the shared
// beats (impact flash, slash, aura) under its own kit; design 095: five types' glyph sigils as volumes (_sigils.js); a material with no kit of its own draws
// everything else with its canvas kit. `default` serves a spec whose type has no kit: fire's.
import { combineKits } from './_kit.js';
import { sharedBeats } from './_shared-beats.js';
import { airElements } from './air.js';
import { gemElements, iceElements, needleElements, steelElements } from './crystal.js';
import { grassElements, groundElements, petalElements, rockElements } from './earth.js';
import { electricElements } from './electric.js';
import { energyElements } from './energy.js';
import { fireElements } from './fire.js';
import { psychicElements } from './psychic.js';
import { darkElements, ghostElements } from './shadow.js';
import { smokeBeats } from './_smoke.js';
import { volumeBeats } from './_volume-beats.js';
import { thickLiquidElements, waterElements } from './water.js';
import { rgb01 } from './_emit.js';
import { fightingSigilKit, ghostSigilKit, groundSigilKit, poisonSigilKit, steelSigilKit } from './_sigils.js';

/** Poison and mud are thick liquids (water's streams in their palette, solid glossy balls) with their own gas. */
const liquidGas = (glow) =>
  combineKits(
    thickLiquidElements,
    { methods: {}, beats: smokeBeats((info) => ({
      tint: rgb01(info.material.smoke ?? info.material.palette.deep, 1),
      light: rgb01(info.material.palette.hot, 1.3),
      density: 0.55,
      rise: 0.5,
      glow,
      cloudGlow: glow * 1.5,
      alphaGain: 2,
    })) }
  );

export const ELEMENT_KITS = Object.freeze({
  fire: fireElements,
  solar: fireElements,
  dragon: fireElements,
  electric: electricElements,
  water: waterElements,
  poison: combineKits(liquidGas(0.35), poisonSigilKit),
  mud: liquidGas(0),
  psychic: psychicElements,
  fairy: psychicElements,
  stellar: psychicElements,
  ghost: combineKits(ghostElements, ghostSigilKit),
  dark: darkElements,
  rock: rockElements,
  ancient: rockElements,
  ground: combineKits(groundElements, groundSigilKit),
  grass: grassElements,
  petal: petalElements,
  fighting: combineKits(energyElements, fightingSigilKit),
  aura: energyElements,
  normal: energyElements,
  ice: iceElements,
  aurora: iceElements,
  gem: gemElements,
  steel: combineKits(steelElements, steelSigilKit),
  bug: needleElements,
  buzz: energyElements,
  silver: airElements,
  flying: airElements,
  default: fireElements,
});

/** The element kit `key` draws with: the shared beats under its own kit. */
export const elementsFor = (key) => combineKits(sharedBeats, volumeBeats, Object.hasOwn(ELEMENT_KITS, key) ? ELEMENT_KITS[key] : null);
