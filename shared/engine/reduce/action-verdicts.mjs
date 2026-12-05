// The server's own verdict on the actions a player's Active Pokémon can take right now: Retreat
// (and what it costs after every reduction) and each attack. The client prices its Retreat and
// attack tiles from these instead of re-deriving them, so a cost the server accepts (Dark Aura,
// Float Stone, an Ability's discount, Aura Break's Energy) never shows as unpaid.
import { validateLegality } from './legality.mjs';
import { computeEffectiveRetreatCost } from './retreat.mjs';
import { attackExtrasFor } from './attack.mjs';
import { inPlayView } from './shared.mjs';
import { attackDamagePreview } from './attack-damage-preview.mjs';
import { isRoot } from '../pokemon-in-play.mjs';

const NOT_ENOUGH_ENERGY = 'Not enough energy attached.';

const verdictOf = (state, playerId, type, payload) => {
  const result = validateLegality(state, { type, playerId, payload });
  return result.allowed ? { allowed: true } : { allowed: false, reason: result.reason || '' };
};

/**
 * @param {object} state GameState
 * @param {string} playerId the player the verdicts are for
 * @returns {{ activeId: number, retreat: { allowed: boolean, reason?: string, cost: number },
 *   attacks: Array<{ allowed: boolean, reason?: string, energy: boolean, damage?: object }> } | null}
 *   `attacks` in the server's attackIndex order (printed, then extras); `energy` is false only when
 *   the attached Energy cannot pay; `damage` is attackDamagePreview's read against the opponent's
 *   Active. null with rules off or no Active Pokémon.
 */
export function actionVerdictsFor(state, playerId) {
  if (!state?.rulesEnabled) return null;
  const active = (state.players?.[playerId]?.zones?.active || []).find(isRoot);
  if (!active) return null;
  const printed = inPlayView(state, active)?.attacks?.length || 0;
  const count = printed + attackExtrasFor(state, active).length;
  const attacks = Array.from({ length: count }, (_, attackIndex) => {
    const verdict = verdictOf(state, playerId, 'attack', { attackIndex });
    const damage = attackDamagePreview(state, playerId, attackIndex);
    return { ...verdict, energy: verdict.reason !== NOT_ENOUGH_ENERGY, ...(damage ? { damage } : {}) };
  });
  return {
    activeId: active.instanceId,
    retreat: { ...verdictOf(state, playerId, 'retreat', {}), cost: computeEffectiveRetreatCost(state, active, playerId) },
    attacks,
  };
}
