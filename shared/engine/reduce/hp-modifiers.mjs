// The HP modifiers on a player's Pokémon in play, read the way a Knock Out reads them
// (cardEffectiveHp): the view carries them so the card-focus overlay shows what the server judges
// by, not the printed HP. Only a Pokémon whose HP differs from its printed HP is listed.
import { cardHpBreakdown } from './shared.mjs';
import { isAttached } from '../cards.mjs';

/**
 * @param {object} state GameState
 * @param {string} playerId the player whose Pokémon are read
 * @returns {Record<number, { base: number, total: number, parts: Array<{ kind: string, name: string, amount: number }> }>}
 *   keyed by the in-play root (the Basic); `{}` when nothing is modified
 */
export function hpModifiersFor(state, playerId) {
  const out = {};
  const zones = state?.players?.[playerId]?.zones;
  for (const zoneId of ['active', 'bench']) {
    for (const card of zones?.[zoneId] || []) {
      if (isAttached(card) || card?.instanceId == null) continue;
      const { base, total, parts } = cardHpBreakdown(state, card, playerId);
      if (parts.length > 0 || total !== base) out[card.instanceId] = { base, total, parts };
    }
  }
  return out;
}
