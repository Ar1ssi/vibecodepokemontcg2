/**
 * @file Which of a swapped side's several Active Pokémon a command means (design 094 § Focus).
 * `applyWithFocus` wraps every command. Steps 1–2: a command on a board with no swapped side, an
 * `undo`, or a command that never prompts runs once on the caller's RNG (in test runs a never-prompt
 * command that reads "the Active Pokémon" of a multi-Active side unfocused throws). Step 3: an
 * attack with no target while the opponent has 2+ Actives asks the attacker which one to attack.
 * Steps 4–6: any other command is probed on a cloned RNG with the unfocused-read ledger armed; a
 * side read unfocused is dry-run once per candidate Active, and the acting player is asked only when
 * the legal candidates give different outcomes. Answering a `zoneFocus` choice re-applies the
 * deferred command with the chosen id.
 */

import { ZONE_FOCUS_EFFECT, hasSwappedSide, frameState } from '../zone-roles.mjs';
import { activesOf, armActiveLedger, disarmActiveLedger, setActiveFocus, watchStacks } from '../pokemon-in-play.mjs';
import { GUARD_THROW, focusGuardMode, unguarded } from '../stack-guard.mjs';
import { createRng } from '../rng.mjs';
import { cloneGameState, hashState } from '../state.mjs';
import { createPendingChoice } from '../effects/pending-choice.mjs';

export { ZONE_FOCUS_EFFECT };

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
const OWN_PROMPT = 'Choose which of your Pokémon this applies to';
const OPPONENT_PROMPT = "Choose which of your opponent's Pokémon this applies to";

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

// A run that is thrown away (the probe, a dry-run): on a deep copy of the state and a cloned RNG.
// `cloneGameState` shares what it does not know (a card's nested lists, a queue an effect keeps on
// the state), and a handler that writes one in place would otherwise write it once per rehearsal:
// Spell Tag (Lost Thunder 190) placed 2 of its 4 counters, the probe having consumed the others.
function rehearse(state, command, rng, run) {
  // The copy reads every field of every card (the stack guard would report that) and is guarded
  // like the state it copies.
  const copy = unguarded(() => structuredClone(state));
  watchStacks(copy);
  return run(copy, command, rngClone(state, rng));
}

// A rehearsal's refusal, as the caller gets it: on the state it gave, not on the copy.
const refusedOn = (state, result) => ({ ...result, state, pendingChoice: state.pendingChoice });

const focusFieldsOf = (command) => FOCUS_FIELDS[command?.type] || DEFAULT_FOCUS_FIELDS;

/** `command` with the focus of `side` ('own' | 'opponent') set to `instanceId`. */
export function withFocus(command, side, instanceId) {
  return { ...command, payload: { ...(command?.payload || {}), [focusFieldsOf(command)[side]]: instanceId } };
}

/**
 * Sets the focus the command's payload names (`ownActiveId` / `opponentActiveId`; for `attack` its
 * attacker and target) on a framed state, for each swapped side whose named id is one of its Active
 * Pokémon. `frameState` gives every swapped side a fresh player object, so the stored state is not
 * touched. Validation of the ids is `focusFieldReason` (reduce/legality.mjs).
 * @param {object} framed a state returned by `frameState`
 * @param {object} command
 */
export function focusFromPayload(framed, command) {
  if (!framed?.zoneFrame) return;
  const fields = focusFieldsOf(command);
  const sides = { own: command?.playerId, opponent: opponentOf(framed, command?.playerId) };
  for (const side of ['own', 'opponent']) {
    const id = command?.payload?.[fields[side]];
    const player = framed.players?.[sides[side]];
    if (id == null || !framed.zoneFrame[sides[side]]) continue;
    if (activesOf(player).some((card) => card.instanceId === id)) setActiveFocus(player, id);
  }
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
  const dryRuns = targets.map((target) => rehearse(state, withFocus(command, 'opponent', target.instanceId), rng, run));
  const legal = targets.filter((_, index) => !dryRuns[index].error);
  if (legal.length === 0) {
    const fallback = rehearse(state, command, rng, run);
    return refusedOn(state, fallback.error ? fallback : dryRuns[0]);
  }
  if (legal.length === 1) return run(state, withFocus(command, 'opponent', legal[0].instanceId), rng);
  return openFocusChoice(state, command, { side: 'opponent', options: legal, prompt: TARGET_PROMPT });
}

// Nothing happens before the choice is answered: the command is logged (so a replay asks again)
// and the choice is open. Cancellable the way every optional in-play pick is (min 0, an empty
// answer), unless `committed`: the rehearsals that led to the question read something hidden, so
// the question itself tells the player what the command will do and backing out would be free.
function openFocusChoice(state, command, { side, options, prompt, chooser = command.playerId, committed = false }) {
  const draft = cloneGameState(state);
  draft.stateVersion = (state.stateVersion || 0) + 1;
  draft.pendingChoice = createPendingChoice({
    player: chooser,
    source: ZONE_FOCUS_EFFECT,
    prompt,
    options,
    min: committed ? 1 : 0,
    max: 1,
    cancellable: !committed,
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
  const answered = rehearse(state, command, rng, run);
  if (answered.error) return refusedOn(state, answered);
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
  return runWithFocus(state, command, rng, run);
}

// The acting player (R9): who plays the card or uses the Ability — for an answer to a choice, the
// player whose effect raised it. Escape Rope's owner half asks its owner itself (R11).
function actingPlayerOf(state, command) {
  if (command?.type !== 'resolveChoice') return command?.playerId;
  return state?.pendingChoice?.resumeToken?.initiatorPlayerId || command.playerId;
}

// A rehearsal of `command`: the sides it read unfocused (by playerId) and what it came to.
function probe(state, command, rng, run) {
  const ledger = armActiveLedger();
  let result;
  let closed;
  try {
    result = rehearse(state, command, rng, run);
  } finally {
    closed = disarmActiveLedger(ledger);
  }
  return { misses: closed.misses, result };
}

const idsOf = (cards) => (cards || []).map((card) => card.instanceId).join(',');

// What `chooser` cannot see: the order of every deck, the Prizes, and the other players' hands.
function hiddenKey(state, chooser) {
  return Object.entries(state?.players || {})
    .map(([id, player]) => [idsOf(player.zones?.deck), idsOf(player.zones?.prizes), id === chooser ? '' : idsOf(player.zones?.hand)].join('/'))
    .join('|');
}

// Whether a rehearsal drew a random number or moved a card `chooser` cannot see. A question that
// follows such a run gives its result away (Pokémon Reversal, HeartGold & SoulSilver 99, asked
// which Active only when its coin was heads), so that question cannot be cancelled.
function readHidden(state, rng, chooser, results) {
  const cursor = rng ? rng.cursor : state.rngCursor || 0;
  const before = hiddenKey(state, chooser);
  return results.some((result) => result?.state && ((result.state.rngCursor || 0) !== cursor || hiddenKey(result.state, chooser) !== before));
}

// What a dry-run did, as far as anyone can tell: the board, the events, the RNG draws, and an
// open chain's choice and the focus it carries on (a later step reads that focus).
function outcomeKey(result) {
  const { state } = result;
  const chainFocus = state.pendingChoice
    ? Object.keys(state.players || {}).map((id) => state.players[id]?.activeFocus?.id ?? null)
    : [];
  return [hashState(state), JSON.stringify(result.events), state.rngCursor, JSON.stringify(state.pendingChoice), chainFocus].join('|');
}

// Steps 4–6. Probe: if no side with 2+ Actives was read unfocused, which Active is meant does not
// matter and the command runs once for real. Else, for the first such side (the command's own side
// first) with no focus named, dry-run each candidate: no legal one → the unfocused run's error; one
// outcome → that candidate is filled in and the command is probed again (another side may still be
// read unfocused); several → the acting player is asked.
function runWithFocus(state, command, rng, run) {
  const fields = focusFieldsOf(command);
  const sideOf = (playerId) => (playerId === command.playerId ? 'own' : 'opponent');
  const probed = probe(state, command, rng, run);
  const misses = probed.misses
    .filter((playerId) => state.players?.[playerId] && command.payload?.[fields[sideOf(playerId)]] == null)
    .sort((a, b) => Number(b === command.playerId) - Number(a === command.playerId));
  if (misses.length === 0) return run(state, command, rng);
  const sideId = misses[0];
  const side = sideOf(sideId);
  const candidates = activesOf(frameState(state).players[sideId]);
  const outcomes = new Set();
  const legal = [];
  const dryRuns = [];
  for (const candidate of candidates) {
    const dryRun = rehearse(state, withFocus(command, side, candidate.instanceId), rng, run);
    if (dryRun.error) continue;
    legal.push(candidate);
    dryRuns.push(dryRun);
    outcomes.add(outcomeKey(dryRun));
  }
  if (legal.length === 0) return run(state, command, rng);
  if (outcomes.size === 1) return applyWithFocus(state, withFocus(command, side, legal[0].instanceId), rng, run);
  const chooser = actingPlayerOf(state, command);
  const prompt = sideId === chooser ? OWN_PROMPT : OPPONENT_PROMPT;
  const committed = readHidden(state, rng, chooser, [probed.result, ...dryRuns]);
  return openFocusChoice(state, command, { side, options: legal, prompt, chooser, committed });
}
