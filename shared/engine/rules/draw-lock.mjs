/**
 * @file "Your opponent can't draw any cards during their next turn" (customhb Hisuian Goodra V
 * Goo Trap). The attack leaves a `draw` entry in the target's `playLocks` (atkOppPlayLock);
 * `advanceTurn` drops entries once their turn has passed, so any entry still present is live and
 * the effect draw sites (which hold no turn number) only ask whether one exists.
 * Pure: reads the player object it is given.
 */

/** Does `player` carry a live "can't draw" lock? */
export function isDrawLocked(player) {
  return (player?.playLocks || []).some((lock) => (lock.kinds || []).includes('draw'));
}

/** Drops play locks that ended before `turnNumber` began; replaces the array (clone-safe). */
export function expirePlayLocks(draft, turnNumber) {
  for (const player of Object.values(draft.players || {})) {
    if (!Array.isArray(player?.playLocks) || player.playLocks.length === 0) continue;
    player.playLocks = player.playLocks.filter((lock) => (lock.untilTurn || 0) >= turnNumber);
  }
}
