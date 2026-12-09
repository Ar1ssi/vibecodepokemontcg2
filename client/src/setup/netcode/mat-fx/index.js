// Design 022: client effect registry. Each effect is `(plan) => void` keyed by
// the `effect` name in advisory-animations.mjs's EVENT_FX. `STATIC_FALLBACKS`
// holds the reduced-motion variant of state-reflecting effects; a transient
// effect has no entry there, which skips it under `prefers-reduced-motion`.
import { fxDisabled, motionReduced, soundDisabled } from '../../image-logic/mat-fx.mjs';
import { getCardRegistry } from '../apply-view.js';
import { resolveCoinEffect } from '../../deck-builder/core/coin-effects.mjs';
import { getSelectedCoin, pickDefaultCoin } from '../../rules/mat-coin.js';
import { signatureEntryKind } from './entry-kind.mjs';
import { playFxSound } from './fx-audio.js';
import { coinSoundMaterial, withSoundCard } from './sfx-cues.mjs';
import { holdFor } from './fx-holds.mjs';
import { playsOppPreview } from './opp-play.mjs';
import { attack, attackBanner, attackSoundFor, damage, installImpactWarmup } from './combat.js';
import { createFxDispatcher } from './dispatcher.mjs';
import { enter, signatureBurstMs } from './entry.js';
import { abilityBanner, gameOver, turnBanner } from './flow.js';
import { installTeraSkins } from './tera-skin.js';
import {
  attach,
  devolve,
  discard,
  evolve,
  promote,
  retreat,
  stadiumPlay,
  trainerPlay,
} from './lifecycle.js';
import { prizeClaim } from './prize.js';
import { attackFail, block, prizePulse, retreatBlocked } from './board-fx.js';
import { pileCatch, prizesDeal, transit } from './transit.js';
import { coinFlip } from './coin.js';
import { status, statusClear } from './status.js';
import { zoneRoles, zoneRolesStill } from './zone-roles.js';

const EFFECTS = {
  damage,
  attack,
  'attack-banner': attackBanner,
  status,
  'status-clear': statusClear,
  evolve,
  enter,
  devolve,
  attach,
  promote,
  discard,
  'coin-flip': coinFlip,
  retreat,
  'trainer-play': trainerPlay,
  'stadium-play': stadiumPlay,
  'turn-banner': turnBanner,
  'ability-banner': abilityBanner,
  'prize-claim': prizeClaim,
  'game-over': gameOver,
  // Design 089: what the engine reported and nothing showed.
  block,
  'retreat-blocked': retreatBlocked,
  'attack-fail': attackFail,
  'prize-pulse': prizePulse,
  'prizes-set': prizesDeal,
  transit,
  'pile-catch': pileCatch,
  // Design 094: a role-swap Stadium flipped a side's roles.
  'zone-roles': zoneRoles,
};
// The coin ceremony has its own reduced-motion form (faces shown without the tumble).
// The swapped-zones cue lands on the view at once.
const STATIC_FALLBACKS = { 'coin-flip': coinFlip, 'zone-roles': zoneRolesStill };

// Design 041: a Mega/Tera evolution sounds as `evolve` under its signature entry, the sample's
// peak on the entry's burst (`signatureBurstMs`); any other plays the evolution scene's score.
// The dispatcher sounds before the effect runs, so the evolved card is read here.
// Design 043: the opponent's Trainer sounds with its preview's timing.
const cardOf = (instanceId) => getCardRegistry().get(instanceId)?.card;

// The coin ceremony's sound follows the coin the player flips with and the motion setting.
const withCoinSound = (plan) => {
  const coin = getSelectedCoin(plan.user === 'opp' ? 'opp' : 'self') || pickDefaultCoin();
  return {
    ...plan,
    coinMaterial: coinSoundMaterial(resolveCoinEffect(coin).material),
    coinReducedMotion: motionReduced(),
  };
};

// A Mega or Tera coming into play: when its entry's burst lands, for the cue (sfx-cues.mjs).
const withSignature = (plan) => {
  const burstMs = signatureBurstMs(signatureEntryKind(cardOf(plan.instanceId)));
  return burstMs === null ? plan : { ...plan, signatureBurstMs: burstMs };
};

// Design 063: an attack sounds with its move's family (the same pure pick the scene plays).
const soundPlanFor = (plan) => {
  if (plan?.effect === 'coin-flip') return withCoinSound(plan);
  if (plan?.effect === 'trainer-play' && playsOppPreview(plan)) return { ...plan, effect: 'opp-trainer-play' };
  if (plan?.effect === 'attack') return { ...plan, ...attackSoundFor(plan) };
  if (plan?.effect === 'enter') return withSignature(withSoundCard(plan, cardOf));
  if (plan?.effect !== 'evolve') return withSoundCard(plan, cardOf);
  return signatureEntryKind(cardOf(plan.instanceId)) ? withSignature(plan) : { ...plan, effect: 'evolve-scene' };
};

export const playFx = createFxDispatcher({
  effects: EFFECTS,
  staticFallbacks: STATIC_FALLBACKS,
  isDisabled: fxDisabled,
  isMotionReduced: motionReduced,
  isSoundDisabled: soundDisabled,
  playSound: (plan) => playFxSound(soundPlanFor(plan)),
  holdFor,
});

// Design 037: Tera Pokémon keep their crystal skin while in play.
installTeraSkins();
// Design 068: the Active Pokémon's impact prefabs load ahead of the first hit.
installImpactWarmup();
