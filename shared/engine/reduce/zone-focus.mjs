/**
 * @file Which of a swapped side's several Active Pokémon a command means (design 094 § Focus).
 * `applyWithFocus` wraps every command. Steps 1–2 of the design are here: a command on a board
 * with no swapped side, an `undo`, or a command that never prompts runs once on the caller's RNG.
 * Steps 3–6 (the attack-target prompt, the probe and the per-candidate dry-runs) need the
 * focus-aware `activeOf` of slice 3; until they land, every command runs once, unfocused.
 */

import { hasSwappedSide } from '../zone-roles.mjs';

// Turn boundaries and setup: nothing in them may ask which Active is meant (step 2).
const NEVER_PROMPT_TYPES = new Set(['pass', 'takeTurn', 'setup', 'loadDeck', 'timeOut']);
// Choices whose answer is itself a Pokémon to place or to focus on.
const NEVER_PROMPT_CHOICES = new Set(['promote', 'zoneFocus']);

function answersNeverPromptChoice(state, command) {
  if (command?.type !== 'resolveChoice') return false;
  const choice = state?.pendingChoice;
  return NEVER_PROMPT_CHOICES.has(choice?.source) || NEVER_PROMPT_CHOICES.has(choice?.resumeToken?.effectType);
}

/**
 * Whether the focus pass (steps 3–6) applies to a command: false with no swapped side, for `undo`
 * (its replay re-enters `applyCommand` once per logged command), and for never-prompt commands.
 * @param {object} state
 * @param {object} command
 * @returns {boolean}
 */
export function focusPassApplies(state, command) {
  if (!hasSwappedSide(state) || command?.type === 'undo') return false;
  if (NEVER_PROMPT_TYPES.has(command?.type)) return false;
  return !answersNeverPromptChoice(state, command);
}

/**
 * Runs `command` through `run(state, command, rng)`, the framed reducer. The returned run is always
 * the one executed on the caller's `rng`; probes and dry-runs (steps 4–5) never advance it.
 * @param {object} state
 * @param {object} command
 * @param {object|null} rng
 * @param {(state: object, command: object, rng: object|null) => object} run
 * @returns {object} the reducer result
 */
export function applyWithFocus(state, command, rng, run) {
  // Steps 1–2: run once on the caller's RNG.
  if (!focusPassApplies(state, command)) return run(state, command, rng);
  // Steps 3–6 branch here once `activeOf` reads the focus (slice 3); until then, run once unfocused.
  return run(state, command, rng);
}
