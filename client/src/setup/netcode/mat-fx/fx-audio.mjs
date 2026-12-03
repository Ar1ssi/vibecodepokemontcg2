// Design 024 slice 1: the board's master gain bound, kept DOM-free so it is unit-testable. The board's
// sounds themselves are the sampled TCG Live cues (sfx-cues.mjs); nothing is synthesized.

export const MAX_GAIN = 0.8;

/** Gains are clamped so the master bus never clips; junk is silence. */
export const clampGain = (gain) =>
  typeof gain === 'number' && Number.isFinite(gain) ? Math.min(MAX_GAIN, Math.max(0, gain)) : 0;
