/**
 * @file Which of a swapped side's several Active Pokémon a command means (design 094 § Focus).
 * `applyWithFocus` wraps every command. Steps 1–2: a command on a board with no swapped side, an
 * `undo`, or a command that never prompts runs once on the caller's RNG (in test runs a never-prompt
 * command that reads "the Active Pokémon" of a multi-Active side unfocused throws). Step 3: an
 * attack with no target while the opponent has 2+ Actives asks the attacker which one to attack.
 * Answering a `zoneFocus` choice re-applies the deferred command with the chosen id. Steps 4–6 (the
 * probe and per-candidate dry-runs for Trainers and Abilities) are slice 4.
 */

import { hasSwappedSide, frameState } from '../zone-roles.mjs';
import { activesOf, armActiveLedger, disarmActiveLedger } from '../pokemon-in-play.mjs';
import { GUARD_THROW, focusGuardMode } from '../stack-guard.mjs';
import { createRng } from '../rng.mjs';
import { cloneGameState } from '../state.mjs';
import { createPendingChoice } from '../effects/pending-choice.mjs';

export const ZONE_FOCUS_EFFECT = 'zoneFocus';

// Turn boundaries and setup: nothing in them may ask which Active is meant (step 2).
const NEVER_PROMPT_TYPES = new Set(['pass', 'takeTurn', 'setup', 'loadDeck', 'timeOut']);
// Choices whose answer is itself a Pokémon to place or to focus on.
const NEVER_PROMPT_CHOICES = new Set(['promote', ZONE_FOCUS_EFFECT]);
// The payload field that names the focus of each side, per command type.
const FOCUS_FIELDS = {
  attack: { own: 'attackerInstanceId', opponent: 'targetInstanceId' },
};
const DEFAULT_FOCUS_FIELDS = { own: 'ownActiveId', opponent: 'opponentActiveId' };
const TARGET_PROMPT = 'Choose the Pokémon to attack';

function answersNeverPromptChoice(state, command) {
  if (command?.type !== 'resolveChoice') return false;
  const choice = state?.pendingChoice;
  return NEVER_PROMPT_CHOICES.has(choice?.source) || NEVER_PROMPT_CHOICES.has(choice?.resumeToken?.effectType);
}

function isNeverPrompt(state, command) {
  return NEVER_PROMPT_TYPES.has(command?.type) || answersNeverPromptChoice(state, command);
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
  return !isNeverPrompt(state, command);
}

const opponentOf = (state, playerId) => Object.keys(state?.players || {}).find((id) => id !== playerId) || null;

// The caller's RNG position on a fresh generator: a dry-run never advances the caller's RNG.
function rngClone(state, rng) {
  return createRng(state.seed || 0, rng ? rng.cursor : state.rngCursor || 0);
}

/** `command` with the focus of `side` ('own' | 'opponent') set to `instanceId`. */
export function withFocus(command, side, instanceId) {
  const fields = FOCUS_FIELDS[command?.type] || DEFAULT_FOCUS_FIELDS;
  return { ...command, payload: { ...(command?.payload || {}), [fields[side]]: instanceId } };
}

// Step 2: a never-prompt command on a swapped board. In test runs an unfocused singular read of a
// multi-Active side throws, naming the read, so the loop that made it is made plural.
function runNeverPrompt(state, command, rng, run) {
  if (focusGuardMode() !== GUARD_THROW) return run(state, command, rng);
  const ledger = armActiveLedger();
  let result;
  let closed;
  try {
    result = run(state, command, rng);
  } finally {
    closed = disarmActiveLedger(ledger);
  }
  const { misses, firstSite } = closed;
  if (misses.length > 0) {
    throw new Error(
      `Never-prompt command "${command?.type}" read "the Active Pokémon" of ${misses.join(', ')} with no focus while ` +
        `that side has several Active Pokémon (design 094 R12: make the loop visit every Active).\n${firstSite}`
    );
  }
  return result;
}

// Step 3: the opponent's Active Pokémon an attack may target, as dry-run on cloned RNGs. No legal
// target → the default run's error (or, should that run not fail, the first target's).
function attackTargetPrompt(state, command, rng, run) {
  const oppId = opponentOf(state, command.playerId);
  const targets = activesOf(frameState(state).players?.[oppId]);
  if (targets.length < 2) return null;
  const dryRuns = targets.map((target) => run(state, withFocus(command, 'opponent', target.instanceId), rngClone(state, rng)));
  const legal = targets.filter((_, index) => !dryRuns[index].error);
  if (legal.length === 0) {
    const fallback = run(state, command, rngClone(state, rng));
    return fallback.error ? fallback : dryRuns[0];
  }
  if (legal.length === 1) return run(state, withFocus(command, 'opponent', legal[0].instanceId), rng);
  return openFocusChoice(state, command, { side: 'opponent', options: legal, prompt: TARGET_PROMPT });
}

// Nothing happens before the choice is answered: the command is logged (so a replay asks again)
// and the choice is open. Cancellable the way every optional in-play pick is: min 0, an empty answer.
function openFocusChoice(state, command, { side, options, prompt }) {
  const draft = cloneGameState(state);
  draft.stateVersion = (state.stateVersion || 0) + 1;
  draft.pendingChoice = createPendingChoice({
    player: command.playerId,
    source: ZONE_FOCUS_EFFECT,
    prompt,
    options,
    min: 0,
    max: 1,
    cancellable: true,
    stateVersion: draft.stateVersion,
    resumeToken: {
      effectType: ZONE_FOCUS_EFFECT,
      side,
      command: { type: command.type, playerId: command.playerId, payload: { ...(command.payload || {}) } },
      suspended: state.pendingChoice ?? null,
    },
  });
  draft.commandLog.push({ ...command, stateVersion: draft.stateVersion });
  return { state: draft, events: [], pendingChoice: draft.pendingChoice, error: null };
}

const answersZoneFocus = (state, command) =>
  command?.type === 'resolveChoice' && state?.pendingChoice?.resumeToken?.effectType === ZONE_FOCUS_EFFECT;

// The answer is checked by the reducer's own choice gates (reduce/choice.mjs puts the suspended
// choice back). An empty answer cancels: the deferred command never ran. Otherwise the deferred
// command runs with the chosen id, and the log keeps the answer, not the deferred command, so a
// replay asks and answers again.
function resolveFocusChoice(state, command, rng, run) {
  const selection = command.payload?.selection;
  if (!Array.isArray(selection) || selection.length === 0) return run(state, command, rng);
  const answered = run(state, command, rngClone(state, rng));
  if (answered.error) return answered;
  const token = state.pendingChoice.resumeToken;
  const resumedFrom = { ...state, pendingChoice: token.suspended ?? null };
  const resumed = applyWithFocus(resumedFrom, withFocus(token.command, token.side, selection[0]), rng, run);
  if (resumed.error) return { ...resumed, state, pendingChoice: state.pendingChoice };
  const log = resumed.state.commandLog;
  log[log.length - 1] = answered.state.commandLog.at(-1);
  return resumed;
}

/**
 * Runs `command` through `run(state, command, rng)`, the framed reducer. The returned run is always
 * the one executed on the caller's `rng`; dry-runs use clones and never advance it.
 * @param {object} state
 * @param {object} command
 * @param {object|null} rng
 * @param {(state: object, command: object, rng: object|null) => object} run
 * @returns {object} the reducer result
 */
export function applyWithFocus(state, command, rng, run) {
  if (answersZoneFocus(state, command)) return resolveFocusChoice(state, command, rng, run);
  // Step 1: no swapped side, or `undo`.
  if (!hasSwappedSide(state) || command?.type === 'undo') return run(state, command, rng);
  // Step 2: never-prompt commands.
  if (isNeverPrompt(state, command)) return runNeverPrompt(state, command, rng, run);
  // Step 3: the attacker picks the target; skipped when only one target exists.
  if (command?.type === 'attack' && command.payload?.targetInstanceId == null && !state.pendingChoice) {
    const prompted = attackTargetPrompt(state, command, rng, run);
    if (prompted) return prompted;
  }
  // Steps 4–6 (probe and dry-runs for Trainers and Abilities) are slice 4: run once, unfocused.
  return run(state, command, rng);
}
