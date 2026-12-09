// Distorted-twin probe (design 094 § Test plan, modelled on the evolved twin, D263). Distortion
// World exchanges what the Bench and the Active Spot mean; the engine reads roles through a
// per-command frame (shared/engine/zone-roles.mjs). Every card text is written against one Active
// Pokémon, so a frame read that slips back to physical zones shows only on a swapped board. Each
// attack, Ability and Trainer the oracle boards can play is run three ways, seed by seed:
//   lone   the harness board, a stand-in Stadium in play with no text (so "the Stadium in play"
//          means the same card on every board);
//   iso    the isomorphism twin: the same board with each side's Active Spot and Bench row
//          exchanged and Distortion World in play. Its one fighter (Bench row) is the lone board's
//          Active Pokémon, its reserve (Active Spot) the lone Bench. Read back through the swap it
//          must end exactly like the lone board, and it must never ask which Active is meant;
//   flank  the iso board plus two decoy fighters per side: the decoys must be untouched unless the
//          text is plural (R9, R10, R12). A `zoneFocus` question is answered with the original
//          fighter of the side it asks about; every question is counted.
// Flags: distorted:outcome (iso ≠ lone), distorted:error (a twin refused or threw what the lone
// board played), distorted:flank (a decoy touched by a singular text), distorted:unplayed (the
// lone board refused the effect on every seed, so nothing was compared). A difference the rulings
// require is an expectation named in EXPECTED below, never a baseline row.
import { createCard, isPokemon } from '../../shared/engine/cards.mjs';
import { createRng } from '../../shared/engine/rng.mjs';
import { applyCommand } from '../../shared/engine/reduce.mjs';
import { frameState } from '../../shared/engine/zone-roles.mjs';
import { isRoleSwapStadium } from '../../shared/engine/rules/zone-roles.mjs';
import { liftReserveLimit } from '../../shared/engine/rules/ability-combat.mjs';
import { GUARD_THROW, setFocusGuardMode } from '../../shared/engine/stack-guard.mjs';
import { topPokemonCard } from '../../shared/engine/pokemon-in-play.mjs';
import { listConditions } from '../../shared/engine/rules/special-conditions.mjs';
import { classifyStadiumEffect } from '../../shared/engine/rules/stadium-effects.mjs';
import {
  isBenchPlayedTrigger,
  isDiscardActivatedAbility,
  isEvolvePlayedTrigger,
  isHandActivatedAbility,
} from '../../shared/engine/rules/ability-executors.mjs';
import { PROBE_ATTACK, addProbeAttacks, outcomePrint, printDifference } from './evolved-twin.mjs';
import { buildState, mon, pickSelection } from './oracle-harness.mjs';
import { richAttackBoard } from './attack-harness.mjs';
import { attackKey, attackBoardFor, costPoolFor, engineAttacksOf } from './attack-behaviour.mjs';
import { abilityPlan } from './ability-behaviour.mjs';
import { engineSubtype, trainerKey } from './trainer-behaviour.mjs';
import { splitCard } from './split-card-text.mjs';

// The never-prompt focus guard (design 094 step 2) throws in test runs only: the twins turn it on,
// so an unfocused "the Active Pokémon" read in a turn boundary is a distorted:error. (Importing
// evolved-twin.mjs already turned the stack guard on.) The reserve holds what the lone Bench holds
// (design 094 § Capacity), so placement texts compare.
if (!process.env.FOCUS_GUARD) setFocusGuardMode(GUARD_THROW);
liftReserveLimit(true);

export const DISTORTED_SEEDS = [1, 2];
export const FLAG_OUTCOME = 'distorted:outcome';
export const FLAG_ERROR = 'distorted:error';
export const FLAG_FLANK = 'distorted:flank';
export const FLAG_UNPLAYED = 'distorted:unplayed';

// Distortion World, the user's scan of 2026-12-09 (unreleased Homebrew card), verbatim from the
// header of design 094. The twins recognise it by this text (rules/zone-roles.mjs), never by id.
export const DISTORTION_WORLD_TEXT =
  "While this Stadium is in play, each player's Bench is treated as their Active Spot, and each player's Active Spot is treated as their Bench. Any of a player's Benched Pokémon can attack any of their opponent's Benched Pokémon. Apply Weakness and Resistance for Benched Pokémon. If this card is played and either player has only 1 Pokémon in play, that player moves that Pokémon to their Bench. When this card leaves play and a player's Active Spot is empty, that player moves 1 of their Pokémon to the Active Spot.";
const STADIUM_NAME = 'Distortion World';
const STADIUM_ID = 99500;
const FLANK_NAME = 'Flank Decoy';
const FLANK_ID_BASE = 710000;
const MAX_CHOICES = 80;
const CHOICE_SEED_OFFSET = 100;
const EXCHANGE_SEED_OFFSET = 7;
const IN_PLAY = ['active', 'bench'];
const PILES = ['hand', 'deck', 'discard', 'lostZone', 'prizes'];
const ROLE_ZONE = { active: 'bench', bench: 'active' };
const TARGET_PROMPT = 'Choose the Pokémon to attack';
const DETAIL_TOKENS = 4;

const stadiumCard = (text) =>
  createCard({
    instanceId: STADIUM_ID,
    name: STADIUM_NAME,
    supertype: 'Trainer',
    subtypes: ['Stadium'],
    type: 'Stadium',
    trainerType: 'Stadium',
    text,
    ownerId: 'p2',
  });

const isFlank = (card) => String(card?.name || '').startsWith(FLANK_NAME);
const rootsOfZone = (zone) => (zone || []).filter((c) => c.attachedTo == null && isPokemon(c));

/** The array holding `playerId`'s Pokémon of `role` ('active' | 'bench') in a physical state. */
export function roleZone(state, playerId, role) {
  const zones = state.players[playerId].zones;
  return zones[state.zoneRoles?.[playerId] ? ROLE_ZONE[role] : role];
}

/** The lone board: a Stadium named Distortion World with no text, so it does nothing. */
export function standIn(state) {
  state.stadium = stadiumCard('');
  return state;
}

/**
 * The isomorphism twin, in place: each side's Active Spot and Bench row exchanged, both sides
 * swapped, Distortion World in play. The lone Active is the one fighter; the lone Bench the reserve.
 */
export function distort(state) {
  for (const player of Object.values(state.players)) {
    const zones = player.zones;
    [zones.active, zones.bench] = [zones.bench, zones.active];
  }
  state.zoneRoles = Object.fromEntries(Object.keys(state.players).map((id) => [id, true]));
  state.stadium = stadiumCard(DISTORTION_WORLD_TEXT);
  return state;
}

/** Two decoy fighters per side, after the original fighter on the Bench row. */
export function addFlank(state) {
  let instanceId = FLANK_ID_BASE;
  for (const playerId of Object.keys(state.players)) {
    for (const n of [1, 2]) {
      roleZone(state, playerId, 'active').push(
        createCard({
          instanceId: instanceId++,
          name: `${FLANK_NAME} ${n}`,
          supertype: 'Pokémon',
          type: 'Pokémon',
          stage: 'Basic',
          subtypes: ['Basic'],
          types: ['Colorless'],
          hp: 300,
          attacks: [],
          abilities: [],
          enteredPlayTurn: state.turn.number - 1,
        })
      );
    }
  }
  return state;
}

/** A side's first fighter that is not a decoy (the Active Pokémon on the lone board), else null. */
function originalOf(state, playerId) {
  return rootsOfZone(roleZone(state, playerId, 'active')).find((c) => !isFlank(c)) || null;
}

/** What a board came to, read through the roles it ends with, decoys left out. */
export function rolePrint(state) {
  return outcomePrint(frameState(state))
    .split('\n')
    .filter((token) => !token.includes(FLANK_NAME))
    .join('\n');
}

const LOCK_FIELDS = ['cannotAttackUntilTurn', 'cannotRetreatUntilTurn', 'cannotAttackAttackName', 'attackLockedWhileActive'];

/** Every fact about the decoys, physical zones: where each is, what is on it, what marks it. */
export function decoyTokens(state) {
  const tokens = [];
  for (const [playerId, player] of Object.entries(state?.players || {})) {
    const zones = player?.zones || {};
    for (const zoneId of IN_PLAY) {
      const zone = zones[zoneId] || [];
      for (const root of rootsOfZone(zone).filter(isFlank)) {
        const at = `${playerId} ${zoneId} ${root.name}`;
        tokens.push(`${at}: ${root.damage || 0} damage`);
        tokens.push(...listConditions(root).map((condition) => `${at}: ${condition}`));
        tokens.push(...(root.attackMarkers || []).map((marker) => `${at}: marker ${marker.kind}`));
        const locks = LOCK_FIELDS.filter((field) => root[field] != null).map((field) => `${field}=${root[field]}`);
        if (locks.length) tokens.push(`${at}: ${locks.join(' ')}`);
        tokens.push(...zone.filter((c) => c.attachedTo === root.instanceId).map((c) => `${at} + ${c.name || '?'}`));
      }
    }
    for (const pile of PILES) {
      for (const card of zones[pile] || []) if (isFlank(card)) tokens.push(`${playerId} ${pile}: ${card.name}`);
    }
  }
  return tokens.sort();
}

// Options as a player sees them with the decoys last, so the harness picker (`pickSelection`) takes
// the same Pokémon on the flank board as on the lone one whenever it can.
const decoysLast = (options) => [...(options || [])].sort((a, b) => Number(isFlank(a)) - Number(isFlank(b)));

function promptKind(choice) {
  if (String(choice.prompt || '').startsWith(TARGET_PROMPT)) return 'target';
  return choice.resumeToken?.side === 'opponent' ? 'opponent' : 'own';
}

// A `zoneFocus` question: the original fighter of the side it asks about, else the first option
// that is not a decoy.
function focusAnswer(state, choice) {
  const token = choice.resumeToken;
  const acting = token.command?.playerId;
  const sideId = token.side === 'own' ? acting : Object.keys(state.players).find((id) => id !== acting);
  const options = choice.options || [];
  const original = originalOf(state, sideId);
  const pick = options.find((o) => o.instanceId === original?.instanceId) || options.find((o) => !isFlank(o)) || options[0];
  return pick ? [pick.instanceId] : [];
}

/**
 * Applies `command` and answers every choice it raises. `log.prompts` collects each `zoneFocus`
 * question by kind ('target' | 'own' | 'opponent'); `log.draws` counts the random numbers drawn.
 * @returns {{ state: object } | { error: string }}
 */
function drive(state, command, seed, log) {
  let res;
  const run = (from, next, rngSeed) => {
    const rng = createRng(rngSeed);
    const out = applyCommand(from, next, rng);
    log.draws += rng.cursor;
    return out;
  };
  try {
    res = run(state, command, seed);
    for (let n = 0; res && !res.error && res.state?.pendingChoice && n < MAX_CHOICES; n++) {
      const choice = res.state.pendingChoice;
      const focus = choice.resumeToken?.effectType === 'zoneFocus';
      if (focus) log.prompts.push(promptKind(choice));
      const selection = focus ? focusAnswer(res.state, choice) : pickSelection({ ...choice, options: decoysLast(choice.options) });
      // The answer to a focus question runs the deferred command: on the command's own seed, so its
      // coin flips match the board that was not asked.
      res = run(
        res.state,
        { type: 'resolveChoice', playerId: choice.player, payload: { choiceId: choice.choiceId, selection } },
        focus ? seed : seed + CHOICE_SEED_OFFSET
      );
    }
  } catch (e) {
    return { error: `THROW ${String(e.message).split('\n')[0]}` };
  }
  if (!res || res.error) return { error: `${res?.error || 'no-result'}${res?.reason ? ` ${res.reason}` : ''}` };
  return { state: res.state };
}

// The probe attack of `playerId`'s first fighter (on the flank board the original, aimed at the
// opposing original), or null when it has none.
function probeAttackCommand(state, playerId, flank) {
  const zone = roleZone(state, playerId, 'active');
  const root = flank ? originalOf(state, playerId) : rootsOfZone(zone)[0];
  if (!root) return null;
  const attackIndex = ((topPokemonCard(zone, root) || root).attacks || []).findIndex((a) => a.name === PROBE_ATTACK.name);
  if (attackIndex < 0) return null;
  if (!flank) return { type: 'attack', playerId, payload: { attackIndex } };
  // With the opposing original gone only decoys are left to hit: nothing the lone board can match.
  const opponent = Object.keys(state.players).find((id) => id !== playerId);
  const target = originalOf(state, opponent);
  if (!target) return null;
  return { type: 'attack', playerId, payload: { attackIndex, attackerInstanceId: root.instanceId, targetInstanceId: target.instanceId } };
}

// The turn player's first fighter attacks with the probe attack, `turns` times: a marker, a lock
// or a damage modifier an effect leaves shows only when damage is dealt.
function exchange(state, seed, { flank, turns, log }) {
  let current = state;
  for (let turn = 0; turn < turns; turn++) {
    if (current.winner || current.pendingChoice) break;
    const command = probeAttackCommand(current, current.turn?.player, flank);
    if (!command) break;
    const result = drive(current, command, seed + EXCHANGE_SEED_OFFSET + turn, log);
    if (result.error) return { error: result.error };
    current = result.state;
  }
  return { print: rolePrint(current), decoys: decoyTokens(current) };
}

/**
 * One seed of an effect on one of the three boards.
 * @param {object} args
 * @param {() => object} args.build a fresh lone harness board with the effect's card on it
 * @param {((state: object, ctx: object) => object)[]} [args.commands] builders of the commands that
 *   play or use the effect; `ctx` is `{ flank, originals }`
 * @param {number} args.seed
 * @param {'lone' | 'iso' | 'flank'} args.variant
 * @param {number} [args.turns] probe-attack turns after the effect
 */
export function runVariant({ build, commands = [], seed, variant, turns = 2 }) {
  let state = addProbeAttacks(build());
  if (variant === 'lone') standIn(state);
  else distort(state);
  const flank = variant === 'flank';
  if (flank) addFlank(state);
  const originals = Object.fromEntries(Object.keys(state.players).map((id) => [id, originalOf(state, id)?.instanceId ?? null]));
  const decoysBefore = decoyTokens(state);
  const log = { prompts: [], draws: 0 };
  for (const command of commands) {
    const played = drive(state, command(state, { flank, originals }), seed, log);
    if (played.error) return { error: played.error, prompts: log.prompts, draws: log.draws };
    state = played.state;
  }
  const stadiumLeft = variant !== 'lone' && !isRoleSwapStadium(state.stadium);
  const result = { print: rolePrint(state), decoysBefore, decoys: decoyTokens(state), prompts: log.prompts, stadiumLeft };
  // A board the Stadium left is no longer a role swap of the lone one (its reserve was lifted past 1).
  if (!stadiumLeft) result.exchange = exchange(state, seed, { flank, turns, log });
  result.draws = log.draws;
  return result;
}

// Texts whose effect reaches every Pokémon, or every Active Pokémon, of a side: a decoy fighter is
// one of those. Up to two qualifiers may stand before "Pokémon" ("each of your {G} Pokémon", "each
// Active Pokémon"), but not "Benched" (only the reserve), nor a phrase about something else ("all
// Energy attached to this Pokémon"). "Both Active Pokémon" and "each player's Active Pokémon" are one
// per side (R10). R12: an automatic effect between turns on "your (opponent's) Active Pokémon" reaches
// every Active.
const QUALIFIER = String.raw`(?:(?!benched\b|attached\b|to\b|from\b|on\b|in\b|that\b|with\b|of\b)(?:\{[a-z]\}|[a-z-]+) ){0,2}`;
const PLURAL = [
  new RegExp(String.raw`\b(?:each|all|every)(?: of)? (?:your |your opponent's |their |his or her |the )?${QUALIFIER}pok[eé]mon\b(?! tools?\b)`),
  new RegExp(String.raw`\b(?:each player's|both players') (?!active\b)${QUALIFIER}pok[eé]mon\b(?! tools?\b)`),
  /\b(?:during|at) (?:pok[eé]mon checkup|any time between turns|the end of each turn)\b[^.]*\b(?:your|your opponent's|their) active pok[eé]mon\b/,
];

/** Whether `text` may touch every Active Pokémon of a side (design 094 R9, R10, R12). */
export function isPluralText(text) {
  const lower = String(text || '').toLowerCase().replace(/[‘’]/g, "'");
  return PLURAL.some((re) => re.test(lower));
}

/** The expectation counted when a plural text touches the decoy fighters. */
export const PLURAL_REACH = 'R9/R12: a plural text reaches every Active Pokémon (flank decoys)';

/**
 * Differences between the lone board and the isomorphism twin that a ruling requires. Each entry:
 * `{ name, ruling, applies(text, lone, iso) }`. An outcome difference an entry explains is counted
 * under its name, never flagged.
 */
export const EXPECTED = [];

const tokensOf = (print) => String(print || '').split('\n').filter(Boolean);

function onlyIn(from, other) {
  const left = [...other];
  return from.filter((token) => {
    const at = left.indexOf(token);
    if (at < 0) return true;
    left.splice(at, 1);
    return false;
  });
}

function expectationFor(text, lone, iso) {
  const diff = { lone: onlyIn(tokensOf(lone.print), tokensOf(iso.print)), iso: onlyIn(tokensOf(iso.print), tokensOf(lone.print)) };
  return EXPECTED.find((entry) => entry.applies(text, diff, { lone, iso }))?.name || null;
}

const decoyChange = (before, after) => {
  const gone = onlyIn(before, after);
  const added = onlyIn(after, before);
  if (!gone.length && !added.length) return null;
  const show = (tokens) => tokens.slice(0, DETAIL_TOKENS).join('; ') + (tokens.length > DETAIL_TOKENS ? '; …' : '');
  return `before: ${show(gone) || '-'} | after: ${show(added) || '-'}`;
};

/**
 * One seed's three runs compared.
 * @param {string} text the effect's printed text
 * @returns {{ findings: { flag: string, detail: string }[], expected: string[], stadiumLeft: boolean }}
 */
export function distortedFindings(text, { lone, iso, flank }) {
  const out = { findings: [], expected: [], stadiumLeft: false };
  // An effect the lone board cannot run says nothing about the swap.
  if (!lone || lone.error) return out;
  const push = (flag, detail) => out.findings.push({ flag, detail });
  if (iso.error) push(FLAG_ERROR, `iso: ${iso.error}`);
  else {
    if (iso.prompts.length) push(FLAG_ERROR, `iso asked which Active (${iso.prompts.join(', ')})`);
    out.stadiumLeft = iso.stadiumLeft;
    if (!iso.stadiumLeft) {
      if (lone.print !== iso.print) {
        const name = expectationFor(text, lone, iso);
        if (name) out.expected.push(name);
        else push(FLAG_OUTCOME, printDifference(lone.print, iso.print));
      } else if (lone.exchange && !lone.exchange.error) {
        // Only when the effect itself ended the same: a different board attacks differently.
        if (iso.exchange?.error) push(FLAG_ERROR, `iso, after it: ${iso.exchange.error}`);
        else if (lone.exchange.print !== iso.exchange.print) {
          const name = expectationFor(text, lone.exchange, iso.exchange);
          if (name) out.expected.push(name);
          else push(FLAG_OUTCOME, `after it: ${printDifference(lone.exchange.print, iso.exchange.print)}`);
        }
      }
    }
  }
  if (flank.error) push(FLAG_ERROR, `flank: ${flank.error}`);
  else {
    const touched = decoyChange(flank.decoysBefore, flank.decoys);
    const later = flank.exchange && !flank.exchange.error ? decoyChange(flank.decoys, flank.exchange.decoys) : null;
    if ((touched || later) && isPluralText(text)) out.expected.push(PLURAL_REACH);
    else if (touched || later) push(FLAG_FLANK, touched || `after it: ${later}`);
    if (lone.exchange && !lone.exchange.error && flank.exchange?.error) push(FLAG_ERROR, `flank, after it: ${flank.exchange.error}`);
  }
  return out;
}

/**
 * The effect on the three boards over `seeds`.
 * @returns {{ findings: object[], expected: string[], prompts: { iso: number, flank: Record<string, number> },
 *   stadiumLeft: boolean, unplayed: string | null }}
 */
export function distortedTwin(text, { build, commands = [], seeds = DISTORTED_SEEDS, turns = 2 }) {
  const out = { findings: [], expected: [], prompts: { iso: 0, flank: {} }, stadiumLeft: false, unplayed: null };
  let played = false;
  let refusal = null;
  for (const seed of seeds) {
    const lone = runVariant({ build, commands, seed, variant: 'lone', turns });
    if (lone.error) {
      refusal ??= lone.error;
      if (!lone.draws) break;
      continue;
    }
    played = true;
    const iso = runVariant({ build, commands, seed, variant: 'iso', turns });
    const flank = runVariant({ build, commands, seed, variant: 'flank', turns });
    out.prompts.iso += iso.prompts?.length || 0;
    for (const kind of flank.prompts || []) out.prompts.flank[kind] = (out.prompts.flank[kind] || 0) + 1;
    const compared = distortedFindings(text, { lone, iso, flank });
    out.findings.push(...compared.findings);
    out.expected.push(...compared.expected);
    out.stadiumLeft ||= compared.stadiumLeft;
    // No board drew a random number: another seed replays the same three runs.
    if (!lone.draws && !iso.draws && !flank.draws) break;
  }
  if (!played) out.unplayed = refusal;
  out.expected = [...new Set(out.expected)].sort();
  return out;
}

/** The distinct flags of a twin result, `distorted:unplayed` included. */
export const flagsOf = (twin) =>
  [...new Set([...(twin.findings || []).map((f) => f.flag), ...(twin.unplayed ? [FLAG_UNPLAYED] : [])])].sort();

// ---- The corpus as tasks: one per unique attack, Ability and Trainer. ----

/**
 * Every unique attack (name + text) with effect text, every unique Ability (card + name + text) in
 * the Pokémon corpus, and every unique Trainer (name + text) in the Trainer corpus, first printing first.
 * @returns {{ kind: 'attack' | 'ability' | 'trainer', key: string, card: object, index?: number, name?: string }[]}
 */
export function distortedTasks(pokemonCorpus, trainerCorpus) {
  const tasks = [];
  const seen = new Set();
  const add = (task) => {
    const id = `${task.kind}:${task.key}`;
    if (seen.has(id)) return;
    seen.add(id);
    tasks.push({ ...task, key: id });
  };
  for (const card of pokemonCorpus || []) {
    let index = -1;
    for (const item of splitCard(card).items) {
      if (item.kind === 'attack') {
        index += 1;
        if (String(item.text || '').trim()) add({ kind: 'attack', key: attackKey(item.name, item.text), card, index, name: item.name });
      } else if (item.kind === 'ability') {
        add({ kind: 'ability', key: `${card.name}|${attackKey(item.name, item.text)}`, card, name: item.name });
      }
    }
  }
  for (const row of trainerCorpus || []) add({ kind: 'trainer', key: trainerKey(row), card: row, name: row.name });
  return tasks;
}

function attackScenario(task) {
  const { items } = splitCard(task.card);
  const item = items.filter((i) => i.kind === 'attack')[task.index];
  const allAttacks = engineAttacksOf(items);
  const holder = () => {
    const m = mon(task.card.name, { hp: 200, attacks: allAttacks });
    m.type = 'Pokémon';
    return m;
  };
  const costPool = costPoolFor(allAttacks);
  const board = attackBoardFor(item.text);
  // On the flank board the attacker and its target are named, as the client sends them once the
  // player has picked (R2): the target question itself is the same for every attack.
  const attack = (state, { flank, originals }) => ({
    type: 'attack',
    playerId: 'p1',
    payload: { attackIndex: task.index, ...(flank ? { attackerInstanceId: originals.p1, targetInstanceId: originals.p2 } : {}) },
  });
  return { text: item.text, label: `${task.card.name} ${item.name}`, runs: [{ build: () => richAttackBoard(holder, costPool, board), commands: [attack], turns: 1 }] };
}

function abilityScenario(task) {
  const item = splitCard(task.card).items.find((i) => i.kind === 'ability' && i.name === task.name);
  const ability = { name: item.name, type: item.abilityType, text: item.text };
  const holder = () => mon(task.card.name, { hp: 200, abilities: [ability] });
  const plan = abilityPlan(item.text, task.card.name);
  const awayFromPlay = isHandActivatedAbility({ abilities: [ability] })
    ? 'hand'
    : isDiscardActivatedAbility({ abilities: [ability] })
      ? 'discard'
      : null;
  const holderIn = (state, zone) => (awayFromPlay ? state.players.p1.zones[zone] : roleZone(state, 'p1', zone)).find((c) => c.abilities?.length);
  const runs = (awayFromPlay ? [awayFromPlay] : ['active', 'bench']).map((zone) => ({
    build: () => {
      const state = Object.assign(buildState(holder, zone), { rulesEnabled: true });
      const entered = state.players.p1.zones[zone].find((c) => c.abilities?.length);
      if (!awayFromPlay && isEvolvePlayedTrigger(entered)) entered.enteredPlayTurn = state.turn.number;
      if (zone === 'bench' && isBenchPlayedTrigger(entered)) entered.playedToBenchTurn = state.turn.number;
      return state;
    },
    commands: plan.activated
      ? [(state) => ({ type: 'useAbility', playerId: 'p1', payload: { instanceId: holderIn(state, zone).instanceId, abilityIndex: 0 } })]
      : [],
    // A passive Ability flips no coin before the probe attacks: one seed covers it.
    seeds: plan.activated ? DISTORTED_SEEDS : DISTORTED_SEEDS.slice(0, 1),
  }));
  return { text: item.text, label: `${task.card.name} ${item.name}`, runs };
}

const TRAINER_ID = 600000;
const HELD_TOOL = 'Held Tool';

function trainerScenario(task) {
  const row = task.card;
  const subtype = engineSubtype(row.subtype);
  const card = { name: row.name || '', supertype: 'Trainer', subtypes: [subtype], type: subtype, text: row.text || '' };
  const build = () => {
    const state = Object.assign(buildState(() => mon('p1Active', { hp: 200 }), 'active'), { rulesEnabled: true });
    const zones = state.players.p1.zones;
    if (subtype === 'Pokémon Tool') zones.active = zones.active.filter((c) => c.name !== HELD_TOOL);
    zones.hand.push(createCard({ ...card, instanceId: TRAINER_ID }));
    return state;
  };
  const play = () => ({ type: 'playTrainer', playerId: 'p1', payload: { instanceId: TRAINER_ID } });
  const commands = {
    Supporter: [play],
    Item: [play],
    'Pokémon Tool': [
      (state) => ({
        type: 'attachCard',
        playerId: 'p1',
        payload: { instanceId: TRAINER_ID, targetInstanceId: rootsOfZone(roleZone(state, 'p1', 'active'))[0].instanceId },
      }),
    ],
    Stadium: [
      () => ({ type: 'moveCard', playerId: 'p1', payload: { instanceId: TRAINER_ID, from: 'hand', to: 'stadium' } }),
      ...(classifyStadiumEffect(card) === 'once-per-turn' ? [() => ({ type: 'stadium-effect', playerId: 'p1', payload: {} })] : []),
    ],
  }[subtype];
  // Only a card played for an effect flips coins or shuffles: the standing kinds need one seed.
  const seeds = subtype === 'Supporter' || subtype === 'Item' ? DISTORTED_SEEDS : DISTORTED_SEEDS.slice(0, 1);
  return { text: card.text, label: row.name, runs: [{ build, commands, seeds }] };
}

const SCENARIOS = { attack: attackScenario, ability: abilityScenario, trainer: trainerScenario };

/**
 * One `distortedTasks` task played on the three boards. A row with several runs (an Ability used
 * from the Active Spot and from the Bench) is unplayed only when every run is.
 * @returns {{ key: string, kind: string, label: string, flags: string[], findings: object[],
 *   expected: string[], prompts: object, stadiumLeft: boolean, unplayed: string | null }}
 */
export function classifyDistortedTask(task) {
  const scenario = SCENARIOS[task.kind](task);
  const results = scenario.runs.map((run) => distortedTwin(scenario.text, run));
  const played = results.filter((r) => !r.unplayed);
  const twin = {
    findings: played.flatMap((r) => r.findings),
    unplayed: played.length ? null : results[0].unplayed,
  };
  const prompts = { iso: 0, flank: {} };
  for (const r of results) {
    prompts.iso += r.prompts.iso;
    for (const [kind, n] of Object.entries(r.prompts.flank)) prompts.flank[kind] = (prompts.flank[kind] || 0) + n;
  }
  return {
    key: task.key,
    kind: task.kind,
    label: scenario.label,
    flags: flagsOf(twin),
    findings: twin.findings,
    expected: [...new Set(results.flatMap((r) => r.expected))].sort(),
    prompts,
    stadiumLeft: results.some((r) => r.stadiumLeft),
    unplayed: twin.unplayed,
  };
}

// Why an unplayed row is accepted: its `refusal` comes from the lone board, before any swap.
const UNPLAYED_NOTE =
  'distorted:unplayed rows: the lone harness board refuses the card (its play condition or cost is not met there, '
  + 'the `refusal`), as the evolved audits refuse the same rows (twin:unplayed); nothing is compared.';

/** The committed snapshot: every row that carries a flag, with the first detail of each. */
export function baselineOf(rows, { seeds = DISTORTED_SEEDS, why = {} } = {}) {
  const flagged = {};
  for (const row of [...rows].sort((a, b) => a.key.localeCompare(b.key))) {
    if (!row.flags.length) continue;
    flagged[row.key] = {
      label: row.label,
      flags: row.flags,
      ...(row.unplayed ? { refusal: row.unplayed } : {}),
      ...(why[row.key] ? { why: why[row.key] } : {}),
    };
  }
  return { seeds, rows: rows.length, note: UNPLAYED_NOTE, flagged };
}

/**
 * Per-row ratchet: a flag a row did not carry in the baseline fails by name (on a row new to the
 * corpus too); a flag gone is an improvement; a baseline row gone from the corpus is a warning.
 */
export function checkDistortedGate(rows, baseline) {
  const failures = [];
  const improvements = [];
  const warnings = [];
  const flagged = baseline?.flagged || {};
  const now = new Map(rows.map((row) => [row.key, row]));
  for (const row of rows) {
    const before = new Set(flagged[row.key]?.flags || []);
    for (const flag of row.flags) {
      if (before.has(flag)) continue;
      const detail = row.findings.find((f) => f.flag === flag)?.detail || row.unplayed || '';
      failures.push(`${row.label}: new ${flag}${detail ? ` — ${detail}` : ''}`);
    }
  }
  for (const [key, entry] of Object.entries(flagged)) {
    const row = now.get(key);
    if (!row) {
      warnings.push(`${entry.label}: in the baseline but not in the corpus (text edited?)`);
      continue;
    }
    for (const flag of entry.flags) if (!row.flags.includes(flag)) improvements.push(`${entry.label}: ${flag} gone`);
  }
  return { failures, improvements, warnings };
}
