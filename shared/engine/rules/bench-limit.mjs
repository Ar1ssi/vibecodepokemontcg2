// The Bench limit as the reducers and effect handlers read it (design 075 slice 12). The rule
// itself lives in ability-combat.mjs (benchLimitOfSide): Sky Field, Area Zero Underdepths,
// Collapsed Stadium, the Abilities that widen or narrow the Bench, and the role frame.
import { isRoot } from '../pokemon-in-play.mjs';
import { benchLimitFor } from './ability-combat.mjs';

export { benchLimitFor };

/** Bench space the player has left. */
export function benchSpaceFor(state, playerId) {
  const benchRoots = (state?.players?.[playerId]?.zones?.bench || []).filter(isRoot);
  return Math.max(0, benchLimitFor(state, playerId) - benchRoots.length);
}
