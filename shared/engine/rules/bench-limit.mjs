// Design 075 slice 12: the server's bench limit. `reduce/legality.mjs` and the effect
// handlers gate bench plays and bench overflow on this instead of the hard-coded 5.
// Sky Field raises to 8; Area Zero Underdepths raises to 8 only while that player has a
// Tera Pokémon in play; Collapsed Stadium tightens to 4 (compendium 2305, 2039, 2132).
import { isPokemon } from '../cards.mjs';
import { getEffectiveBenchLimitFor } from './stadium-effects.mjs';
import { isTeraCard } from './card-classify.mjs';

export const DEFAULT_BENCH_LIMIT = 5;

/**
 * Bench Pokémon the player may have, from the in-play Stadium (5 when none).
 * @param {object} state Game state (reads state.stadium and the player's zones)
 * @param {string} playerId
 */
export function benchLimitFor(state, playerId) {
  const stadium = state?.stadium?.card || state?.stadium || null;
  if (!stadium) return DEFAULT_BENCH_LIMIT;
  const player = state?.players?.[playerId];
  const inPlay = [...(player?.zones?.active || []), ...(player?.zones?.bench || [])];
  const hasTera = inPlay.some((c) => !c.attachedTo && isPokemon(c) && isTeraCard(c));
  return getEffectiveBenchLimitFor(stadium, hasTera);
}

/** Bench space the player has left. */
export function benchSpaceFor(state, playerId) {
  const player = state?.players?.[playerId];
  const benchRoots = (player?.zones?.bench || []).filter((c) => !c.attachedTo);
  return Math.max(0, benchLimitFor(state, playerId) - benchRoots.length);
}
