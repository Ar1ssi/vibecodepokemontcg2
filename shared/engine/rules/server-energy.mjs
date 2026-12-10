// How attached Energy pays attack and Retreat costs. The server-authoritative reducer and the
// playtest bot (e2e-options.mjs) both use this, and it reads Energy through the same
// classification the client guidance uses (energy-effects.mjs), so all three agree. Pure and DOM-free.

import {
  classifyEnergyEffect,
  resolveAttachedEnergyType,
  rewriteEnergyDescriptor,
} from './energy-effects.mjs';
import { isAttached } from '../pokemon-in-play.mjs';

/**
 * @param {object|string|null} card An attached Energy card, or a bare type name
 * @param {{stadiumCard?:object|null, hostPokemon?:object|null, attachedCards?:object[], board?:object}} [options]
 *   Stadium / host context for the in-play Energy rewrites (Temple of Sinnoh,
 *   Crystal Beach, Holon Research Tower) and the special-Energy provision
 *   conditions (see rewriteEnergyDescriptor). Safe to pass as the second arg of
 *   `Array.prototype.map` — a numeric index destructures to no context.
 * @returns {{type: string, family: string, dualType?: string}} Input for expandEnergyEntries
 */
export function serverEnergyDescriptor(card, options = {}) {
  const { stadiumCard = null, hostPokemon = null, attachedCards = [], board = {} } = options || {};
  if (!card) return { type: 'Colorless', family: 'basic' };
  if (typeof card === 'string') return { type: card, family: 'basic' };
  // A Pokémon attached as Special Energy by its own Ability (Buzzap, Battery).
  // Unown I Hidden Power's face-down Energy provides {C} only on the Pokémon it was turned on.
  const faceDownElsewhere = card.faceDownHostId != null && card.attachedTo !== card.faceDownHostId;
  if (card.asEnergy && isAttached(card) && !faceDownElsewhere) {
    const provides = [...(card.asEnergy.provides || [])];
    return applyInPlayEnergyOverrides(
      rewriteEnergyDescriptor(
        {
          type: provides[0] || 'Colorless',
          family: 'attach-type',
          provides: provides.length ? provides : ['Colorless'],
        },
        { stadiumCard }
      ),
      board?.energyOverrides
    );
  }
  const descriptor = {
    type: resolveAttachedEnergyType(card),
    family: classifyEnergyEffect(card),
  };
  return applyInPlayEnergyOverrides(
    rewriteEnergyDescriptor(descriptor, { card, stadiumCard, hostPokemon, attachedCards, board }),
    board?.energyOverrides
  );
}

/**
 * Design 075 slice 17: in-play Ability rewrites of what attached Energy provides, read by
 * the caller (reduce/shared.mjs energyOverridesFor) into `board.energyOverrides`:
 * - `specialAsColorless` — Dusknoir Spectral Breach (corpus Vivid Voltage 071): every
 *   Special Energy provides one {C}.
 * - `attachedAs` — Hydreigon Dark Aura (corpus Noble Victories 79): the host's Energy is
 *   that type instead, the same amount.
 */
function applyInPlayEnergyOverrides(descriptor, overrides) {
  if (!overrides || !descriptor) return descriptor;
  let out = descriptor;
  if (overrides.specialAsColorless && out.family !== 'basic') out = { type: 'Colorless', family: 'basic' };
  if (overrides.attachedAs) {
    const amount = Array.isArray(out.provides)
      ? out.provides.length
      : out.family === 'double' || out.family === 'double-colorless'
        ? 2
        : 1;
    out = { type: overrides.attachedAs, family: out.family, provides: Array(amount).fill(overrides.attachedAs) };
  }
  return out;
}
