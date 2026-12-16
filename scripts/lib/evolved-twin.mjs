// Evolved-twin probe. The engine stores an evolved Pokémon as its Basic (the root) with the
// Evolution cards attached to it, so a rule that reads the root's printed fields reads the wrong
// card — and on a board of lone Basics nothing can show it, because there the root is the Pokémon.
// The twin is the same board with a decoy Basic stored under every Pokémon in play: each root
// keeps its id, damage and markers, and every printed field moves to a card on top of it. An
// effect that never names evolution must end the same on both boards, and nothing a player is
// shown may name the decoy. Used by the attack, Ability and Trainer behaviour gates.
import { createCard, isPokemon } from '../../shared/engine/cards.mjs';
import { createRng } from '../../shared/engine/rng.mjs';
import { applyCommand } from '../../shared/engine/reduce.mjs';
import { topPokemonCard } from '../../shared/engine/pokemon-in-play.mjs';
import { MARKER_KEYS, listConditions } from '../../shared/engine/rules/special-conditions.mjs';
import { withShownPokemonOptions } from '../../shared/engine/rules/shown-pokemon.mjs';
import { pickSelection } from './oracle-harness.mjs';
import { GUARD_THROW, setStackGuardMode } from '../../shared/engine/stack-guard.mjs';

// The gates run outside `node --test`, where the stack guard is off: turn it on, so a printed
// field read off a decoy throws while the command runs and the twin reports it (evolved:error).
if (!process.env.STACK_GUARD) setStackGuardMode(GUARD_THROW);

export const DECOY_NAME = 'Decoy Basic';

/** Seeds each row is twinned on: a subset of the gate's, to keep the added runtime small. */
export const TWIN_SEEDS = [1, 2];

export const FLAG_OUTCOME = 'evolved:outcome';
/** The lone board refused the effect, so the twin compared nothing: a hole in the probe. */
export const FLAG_UNPLAYED = 'twin:unplayed';
export const FLAG_SHOWN = 'evolved:shown';
export const FLAG_ERROR = 'evolved:error';

const DECOY_ID_BASE = 700000;
const MAX_CHOICES = 80;
const IN_PLAY = ['active', 'bench'];
const PILES = ['hand', 'deck', 'discard', 'lostZone', 'prizes'];

// What a harness board puts on a root that is the Pokémon's state rather than its print. Every
// other key on the card moves to the top card.
const STATE_KEYS = new Set([
  'instanceId',
  'syncInstance',
  'ownerId',
  'damage',
  'specialCondition',
  // Poisoned and Burned are markers of their own beside the rotation condition (special-conditions.mjs).
  ...Object.values(MARKER_KEYS),
  'poisonCounters',
  'burnCounters',
  'abilityUsed',
  'attachedTo',
  'revealed',
  'enteredPlayTurn',
  'playedToBenchTurn',
]);

// A print unlike any card on the harness boards: no type, no attack, no Ability, and so little HP
// that the damage a harness root starts with would Knock it Out.
const decoyPrint = (card) => ({
  name: DECOY_NAME,
  supertype: card.supertype,
  type: card.type,
  stage: 'Basic',
  subtypes: ['Basic'],
  types: [],
  hp: 10,
  attacks: [],
  abilities: [],
  weaknesses: [],
  retreatCost: [],
  set: '',
  number: '',
  id: '',
  src: '',
});

const isDecoy = (card) => card?.name === DECOY_NAME;

function stackOnDecoy(zone, root, topId) {
  const top = createCard({
    ...root,
    instanceId: topId,
    syncInstance: topId,
    attachedTo: root.instanceId,
    damage: 0,
    specialCondition: null,
    abilityUsed: false,
  });
  for (const key of [...Object.values(MARKER_KEYS), 'poisonCounters', 'burnCounters']) delete top[key];
  // The turn stamps stay on both cards: the engine stamps an Evolution card with the turn it came in.
  const print = decoyPrint(root);
  for (const key of Object.keys(root)) if (!STATE_KEYS.has(key)) delete root[key];
  Object.assign(root, print);
  zone.splice(zone.indexOf(root) + 1, 0, top);
}

/**
 * Stores a decoy Basic under every Pokémon in play, in place: the root keeps its id and state and
 * takes the decoy's print; the Pokémon's own print moves to a new card attached on top of it.
 * @param {object} state Harness game state
 * @returns {object} the same state
 */
export function stackOnDecoys(state) {
  let nextId = DECOY_ID_BASE;
  for (const player of Object.values(state?.players || {})) {
    for (const zoneId of IN_PLAY) {
      const zone = player?.zones?.[zoneId] || [];
      for (const root of zone.filter((c) => c.attachedTo == null && isPokemon(c))) {
        stackOnDecoy(zone, root, nextId++);
      }
    }
  }
  return state;
}

const DETAIL_TOKENS = 4;

function stackTokens(where, zone, root) {
  const top = topPokemonCard(zone, root) || root;
  const pokemon = `${where} ${top.name || '?'}`;
  return [
    `${pokemon}: ${root.damage || 0} damage`,
    ...listConditions(root).map((condition) => `${pokemon}: ${condition}`),
    ...(root.attackMarkers || []).map((marker) => `${pokemon}: marker ${marker.kind}`),
    ...zone
      .filter((c) => c.attachedTo === root.instanceId && c !== top && !isDecoy(c))
      .map((c) => `${pokemon} + ${c.name || '?'}`),
  ];
}

/**
 * What a board came to, in terms both boards share, one fact per line: each in-play Pokémon by
 * the name on top of its stack with its damage, Special Conditions, timed attack effects and
 * attached cards; each card
 * in each pile by name; the turn, the winner and the Stadium. Decoy cards are left out, so a
 * lone-card board and its twin print the same when the effect did the same.
 * @param {object} state
 * @returns {string}
 */
export function outcomePrint(state) {
  const tokens = [
    `turn ${state?.turn?.player ?? '-'}`,
    `winner ${state?.winner ?? '-'}`,
    `stadium ${state?.stadium?.name ?? '-'}`,
  ];
  for (const [playerId, player] of Object.entries(state?.players || {})) {
    const zones = player?.zones || {};
    for (const zoneId of IN_PLAY) {
      const zone = zones[zoneId] || [];
      for (const root of zone.filter((c) => c.attachedTo == null)) {
        tokens.push(...stackTokens(`${playerId} ${zoneId}`, zone, root));
      }
    }
    for (const pile of PILES) {
      for (const card of zones[pile] || []) if (!isDecoy(card)) tokens.push(`${playerId} ${pile}: ${card.name || '?'}`);
    }
    if ((zones.deck || []).some(isDecoy)) tokens.push(`${DECOY_IN_DECK}${playerId}`);
  }
  return tokens.sort().join('\n');
}

// A stack shuffled into a deck takes its decoy along: the deck is one card larger, so the shuffle
// lands differently and the next draw is another card. For that player the hand and the deck are
// then compared as one pile.
const DECOY_IN_DECK = '!decoy in deck of ';

function comparablePrints(lonePrint, twinPrint) {
  const twinTokens = twinPrint.split('\n');
  const players = twinTokens.filter((t) => t.startsWith(DECOY_IN_DECK)).map((t) => t.slice(DECOY_IN_DECK.length));
  if (players.length === 0) return [lonePrint, twinPrint];
  const merge = (tokens) =>
    tokens
      .filter((t) => !t.startsWith(DECOY_IN_DECK))
      .map((t) => {
        const player = players.find((id) => t.startsWith(`${id} hand: `) || t.startsWith(`${id} deck: `));
        return player ? `${player} hand or deck: ${t.slice(t.indexOf(': ') + 2)}` : t;
      })
      .sort()
      .join('\n');
  return [merge(lonePrint.split('\n')), merge(twinTokens)];
}

const samePrint = (lonePrint, twinPrint) => {
  const [lone, twin] = comparablePrints(lonePrint, twinPrint);
  return lone === twin;
};

/**
 * The parts of a pending choice a player is shown that name the decoy: the prompt, or an option
 * that stands for an in-play Pokémon (the view names those by their top card, shown-pokemon.mjs).
 * A decoy card offered as itself (in a pile, or among its own stack's cards) is not a leak.
 * @param {object} state the state holding the choice
 * @returns {string[]} e.g. ['prompt: Choose an Energy to move from Decoy Basic']
 */
export function shownDecoys(state) {
  const choice = state?.pendingChoice;
  if (!choice) return [];
  const leaks = [];
  if (String(choice.prompt || '').includes(DECOY_NAME)) leaks.push(`prompt: ${choice.prompt}`);
  const rootIds = new Set(
    Object.values(state.players || {}).flatMap((player) =>
      IN_PLAY.flatMap((zoneId) =>
        (player?.zones?.[zoneId] || []).filter((c) => c.attachedTo == null).map((c) => c.instanceId)
      )
    )
  );
  const optionIds = new Set((choice.options || []).map((o) => o?.instanceId));
  const stackCardOffered = Object.values(state.players || {}).some((player) =>
    IN_PLAY.some((zoneId) =>
      (player?.zones?.[zoneId] || []).some((c) => c.attachedTo != null && isPokemon(c) && optionIds.has(c.instanceId))
    )
  );
  if (!stackCardOffered) {
    const shown = withShownPokemonOptions(state, choice.options) || [];
    if (shown.some((o) => rootIds.has(o?.instanceId) && isDecoy(o))) leaks.push(`option in: ${choice.prompt}`);
  }
  return leaks;
}

/**
 * The harness's answer to the pending choice, picked from the options as the chooser is shown
 * them: `pickSelection` reads option names (a "No" goes last), and on the twin a raw option
 * carries the decoy's name where the lone board carries the Pokémon's.
 * @param {object} state the state holding the choice
 * @returns {number[]} option ids
 */
export function pickShown(state) {
  const choice = state.pendingChoice;
  return pickSelection({ ...choice, options: withShownPokemonOptions(state, choice.options) });
}

/**
 * Applies `command` and answers every choice it raises (`pickShown`).
 * @returns {{ state: object, events: object[], shown: string[] } | { error: string }}
 */
export function drive(state, command, seed) {
  const events = [];
  const shown = [];
  let res;
  try {
    res = applyCommand(state, command, createRng(seed));
    for (let n = 0; res && !res.error && res.state?.pendingChoice && n < MAX_CHOICES; n++) {
      events.push(...(res.events || []));
      shown.push(...shownDecoys(res.state));
      const pc = res.state.pendingChoice;
      res = applyCommand(
        res.state,
        { type: 'resolveChoice', playerId: pc.player, payload: { choiceId: pc.choiceId, selection: pickShown(res.state) } },
        createRng(seed + 100)
      );
    }
  } catch (e) {
    return { error: `THROW ${e.message}` };
  }
  if (!res || res.error) return { error: `${res?.error || 'no-result'}${res?.reason ? ` ${res.reason}` : ''}` };
  events.push(...(res.events || []));
  return { state: res.state, events, shown };
}

export const PROBE_ATTACK = { name: 'Probe Strike', cost: [], damage: '30', text: '' };
const EXCHANGE_SEED_OFFSET = 7;

/** Gives every Pokémon in play a plain 30-damage attack, for `exchange`. Call before `stackOnDecoys`. */
export function addProbeAttacks(state) {
  for (const player of Object.values(state?.players || {})) {
    for (const zoneId of IN_PLAY) {
      for (const card of player?.zones?.[zoneId] || []) {
        if (card.attachedTo == null && isPokemon(card)) card.attacks = [...(card.attacks || []), { ...PROBE_ATTACK }];
      }
    }
  }
  return state;
}

function probeAttackCommand(state, playerId) {
  const zone = state.players?.[playerId]?.zones?.active || [];
  const root = zone.find((c) => c.attachedTo == null);
  const attackIndex = ((topPokemonCard(zone, root) || root)?.attacks || []).findIndex((a) => a.name === PROBE_ATTACK.name);
  return attackIndex < 0 ? null : { type: 'attack', playerId, payload: { attackIndex } };
}

/**
 * Each Active Pokémon attacks once with the probe attack, the turn player first: what a standing
 * effect (a passive Ability, a Tool, a Stadium, a "during your opponent's next turn" marker) does
 * to damage shows only when damage is dealt.
 * @returns {{ print: string, shown: string[] } | { error: string }}
 */
export function exchange(state, seed) {
  const shown = [];
  let current = state;
  for (let turn = 0; turn < 2; turn++) {
    if (current.winner || current.pendingChoice) break;
    const command = probeAttackCommand(current, current.turn?.player);
    if (!command) break;
    const result = drive(current, command, seed + EXCHANGE_SEED_OFFSET + turn);
    if (result.error) return { error: result.error };
    shown.push(...result.shown);
    current = result.state;
  }
  return { print: outcomePrint(current), shown };
}

/**
 * One seed of an effect on a fresh board: each of `commands` in turn (none for a standing effect
 * that is already on the board), then `exchange`.
 * @param {object} args
 * @param {() => object} args.build a fresh lone-card board with the effect's card on it
 * @param {((state: object) => object)[]} [args.commands] builders of the commands that play or
 *   use the effect, each given the board the one before it left
 * @param {number} args.seed
 * @param {boolean} [args.twin] stack the board on decoys first
 * @returns {{ print: string, shown: string[], exchange: object } | { error: string }}
 */
export function runScenario({ build, commands = [], seed, twin = false }) {
  let state = addProbeAttacks(build());
  if (twin) stackOnDecoys(state);
  const shown = [];
  for (const command of commands) {
    const played = drive(state, command(state), seed);
    if (played.error) return { error: played.error };
    shown.push(...played.shown);
    state = played.state;
  }
  return { print: outcomePrint(state), shown, exchange: exchange(state, seed) };
}

/**
 * `runScenario` on the lone board and on its twin, over the twin seeds.
 * @returns {{ findings: { flag: string, detail: string }[], unplayed: string | null }} `unplayed`
 *   is why the lone board refused the effect on every seed (nothing was compared), else null
 */
export function scenarioTwin(text, { build, commands = [], seeds = TWIN_SEEDS }) {
  const findings = [];
  const refusals = [];
  for (const seed of seeds) {
    const lone = runScenario({ build, commands, seed });
    if (lone.error) refusals.push(lone.error);
    else findings.push(...twinFindings(text, lone, runScenario({ build, commands, seed, twin: true })));
  }
  return { findings, unplayed: refusals.length === seeds.length ? refusals[0] : null };
}

/** `unplayed` (a refusal, or null) as a finding list, so a gate can ratchet it by name. */
export const unplayedFindings = (unplayed) => (unplayed ? [{ flag: FLAG_UNPLAYED, detail: unplayed }] : []);

// Wordings whose effect depends on what is under a Pokémon: on the twin every Pokémon is evolved.
// "Basic {L} Energy", "basic Fire Energy" and the older "a basic {F} card" / "any basic {R} attached"
// name a kind of Energy card, not a Pokémon's stage.
const STACK_WORDING =
  /evol|\bbasic pok[ée]mon\b|\bstage [12]\b|\bbasic\b(?!(?: \{[a-z]\}| [a-z]+)?(?: and basic \{[a-z]\})? (?:energy|attached|card\b))/i;
// When an Ability may be used, not what it does: the effect after it is compared like any other.
const EVOLVE_TRIGGER =
  /when you play (?:this pok[eé]mon|[a-z0-9é' -]+?) from your hand to evolve 1 of your pok[eé]mon(?: during your turn)?/gi;

/** Whether the effect in `text` reads the stack itself, so its outcome may differ on the twin by design. */
export function readsTheStack(text) {
  return STACK_WORDING.test(String(text || '').replace(EVOLVE_TRIGGER, ''));
}

/**
 * Compares one seed's lone-card run with its twin run. A run may carry an `exchange` (the probe
 * attacks after the effect, `runScenario`); it is compared the same way.
 * @param {string} text the effect's printed text
 * @param {{ print?: string, error?: string, exchange?: object }} lone
 * @param {{ print?: string, error?: string, shown?: string[], exchange?: object }} twin
 * @returns {{ flag: string, detail: string }[]}
 */
export function twinFindings(text, lone, twin) {
  // An effect the lone board cannot run says nothing about the stack.
  if (!lone || lone.error) return [];
  if (!twin || twin.error) return [{ flag: FLAG_ERROR, detail: twin?.error || 'no twin run' }];
  const findings = (twin.shown || []).map((detail) => ({ flag: FLAG_SHOWN, detail }));
  const compared = !readsTheStack(text);
  const sameEffect = samePrint(lone.print, twin.print);
  if (compared && !sameEffect) {
    findings.push({ flag: FLAG_OUTCOME, detail: printDifference(lone.print, twin.print) });
  }
  if (lone.exchange && !lone.exchange.error) {
    if (twin.exchange?.error) findings.push({ flag: FLAG_ERROR, detail: `after it: ${twin.exchange.error}` });
    else {
      findings.push(...(twin.exchange?.shown || []).map((detail) => ({ flag: FLAG_SHOWN, detail })));
      // Only when the effect itself ended the same: a different board attacks differently.
      if (compared && sameEffect && !samePrint(lone.exchange.print, twin.exchange?.print || '')) {
        findings.push({ flag: FLAG_OUTCOME, detail: `after it: ${printDifference(lone.exchange.print, twin.exchange.print)}` });
      }
    }
  }
  return findings;
}

// The facts only one board ends with: "lone: … | twin: …".
export function printDifference(loneRaw, twinRaw) {
  const [lonePrint, twinPrint] = comparablePrints(loneRaw, twinRaw);
  const only = (from, other) => {
    const left = [...other];
    return from.filter((token) => {
      const at = left.indexOf(token);
      if (at < 0) return true;
      left.splice(at, 1);
      return false;
    });
  };
  const lone = lonePrint.split('\n');
  const twin = twinPrint.split('\n');
  const show = (tokens) => tokens.slice(0, DETAIL_TOKENS).join('; ') + (tokens.length > DETAIL_TOKENS ? '; …' : '');
  return `lone: ${show(only(lone, twin)) || '-'} | twin: ${show(only(twin, lone)) || '-'}`;
}

/** The distinct flags of a list of findings, sorted. */
export const flagsOf = (findings) => [...new Set((findings || []).map((f) => f.flag))].sort();
