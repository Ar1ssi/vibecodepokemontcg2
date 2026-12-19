// When the 3D board rebuilds after the browser drops its WebGL context, and when it stops trying. Phones drop
// contexts routinely (memory pressure, the app going to the background); giving up after the second loss left
// a phone with the bare legacy mats and no cards for the rest of the game.

/** Losses this close together mean the GPU cannot hold the board. */
export const LOSS_WINDOW_MS = 60000;
/** This many losses inside the window give up. */
export const MAX_LOSSES_IN_WINDOW = 3;
/** Waits before each rebuild attempt (a fresh context right after a loss is often refused or lost again). */
export const REBUILD_DELAYS_MS = Object.freeze([300, 1000, 3000]);

/**
 * Records a loss at `now` among the earlier ones.
 * @param {number[]} lossTimes earlier loss timestamps (ms)
 * @param {number} now
 * @returns {{ losses: number[], giveUp: boolean }} `losses` keeps only those inside the window
 */
export function recordContextLoss(lossTimes, now) {
  const at = Number.isFinite(now) ? now : 0;
  const recent = (Array.isArray(lossTimes) ? lossTimes : []).filter(
    (time) => Number.isFinite(time) && at - time < LOSS_WINDOW_MS
  );
  const losses = [...recent, at];
  return { losses, giveUp: losses.length >= MAX_LOSSES_IN_WINDOW };
}

/** The wait before rebuild attempt `attempt` (0-based), or null once the attempts are spent. */
export function rebuildDelayMs(attempt) {
  return Number.isInteger(attempt) && attempt >= 0 && attempt < REBUILD_DELAYS_MS.length ? REBUILD_DELAYS_MS[attempt] : null;
}
