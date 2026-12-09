// Pure classification + ratchet gate over the Trainer corpus (design 035 slice 12). Each unique
// card (name + text) gets gap tags describing what the authoritative server cannot do with it;
// the gate fails when a card that is in the committed baseline gains a tag it did not have, or
// loses its parsed play condition or a parsed step type, or when a baseline card vanishes from the
// corpus (a text edit re-hashes its key). Cards new to the corpus are reported, never failed.
import { parseTrainerEffect } from '../../shared/engine/rules/trainer-effects.mjs';
import { isExecutableStepType } from '../../shared/engine/effects/executor.mjs';
import { legacyAttachedTrainer } from '../../shared/engine/rules/legacy-attached-trainer.mjs';
import {
  classifyStadiumEffect,
  hasRecognizedPassiveStadiumEffect,
  stadiumHasWhenPlayedEffect,
} from '../../shared/engine/rules/stadium-effects.mjs';
import { parseHpBonus } from '../../shared/engine/rules/ability-executors.mjs';
import { parseToolCondition } from '../../shared/engine/rules/tool-conditions.mjs';
import { createCard } from '../../shared/engine/cards.mjs';
import { buildState, mon } from './oracle-harness.mjs';
import { TWIN_SEEDS, flagsOf, scenarioTwin, unplayedFindings } from './evolved-twin.mjs';

// Parsed steps with no server handler of their own: `passive` is announced (Tool modifiers are
// read by tool-combat / tool-conditions), `discardCost` is paid by the playTrainer case.
const NON_EXECUTED_OK = new Set(['passive', 'discardCost']);

// A step type may be replaced by a richer one without counting as a lost step.
const STEP_UPGRADES = {
  searchDeck: new Set(['searchDeckSequence']),
  discardCost: new Set(['optionalDiscardCost']),
  // I224: WotC attach-Trainers (PlusPower, Defender, …) were passive-only before they attached.
  // Acerola's Mischief, Roxie's Performance and Briar were passive-only before their windows ran.
  passive: new Set(['attachLegacyTrainer', 'shieldOwnPokemon', 'poisonedCannotRetreat', 'turnKoPrizeBonus', 'turnKoLostZone']),
};

const PICK_STEPS = new Set(['searchDeck', 'recursion', 'shuffleFromDiscard']);
const DRAW_STEPS = new Set(['draw', 'variableDraw', 'drawUntil', 'shuffleHandThenDraw']);
const KIND = '(?:supporter|item|stadium|tool|trainer|energy|pok[ée]mon|basic|evolution)';
const KINDED_SEARCH_RE = new RegExp(`search your deck for (?:an?|\\d+|up to \\d+) [^,.]*?\\b${KIND}\\b`);
const KINDED_DISCARD_RE = new RegExp(
  `put (?:up to )?(?:\\d+|an?) [^,.•]*?\\b${KIND}\\b[^,.•]*? from your discard pile`
);
const TWO_KIND_RE = /search your deck for (?:an?|\d+|up to \d+) [^,.]+? and (?:an?|\d+|up to \d+) [^,.]+?(?=,|\.)/;
// Printed counts on a card pick only: "put 2 damage counters" is not a count of cards.
const COUNTED_RES = [
  /search your deck for (?:up to )?(\d+) /,
  /put (?:up to )?(\d+) [^,.•]*? from your discard pile/,
];
const LEADING_DRAW_RE = /^draw (?:\d+|an?) cards?\./;

function stepCount(step) {
  if (!step || typeof step !== 'object') return 0;
  if (Array.isArray(step.stages)) return step.stages.reduce((n, s) => n + (s.count || 1), 0);
  if (Array.isArray(step.choices)) return step.choices.reduce((n, c) => n + (c.count || 1), 0);
  if (Array.isArray(step.alternatives)) return Math.max(...step.alternatives.map((a) => a.count || 1));
  // A coin flip carries its picks in its branches (Larry, Energy Amplifier, Poké Ball).
  if (step.type === 'coinFlip') {
    const outcomeSteps = (step.outcomes || []).flatMap((o) => o.steps || []);
    const branches = [step.heads, step.tails, ...outcomeSteps].flat().filter(Boolean);
    return branches.length ? Math.max(...branches.map(stepCount)) : 0;
  }
  // A modal card carries its picks in its modes (Klara, Ordinary Rod).
  if (step.type === 'chooseMode') {
    const modeSteps = (step.modes || []).flatMap((m) => m.steps || []);
    return modeSteps.length ? Math.max(...modeSteps.map(stepCount)) : 0;
  }
  return step.count || 1;
}

/**
 * Gap tags the step types alone cannot show: a pick whose `what` is any card while the
 * text names a kind, a two-kind search parsed as one pick, a printed count the steps drop,
 * and a leading "Draw N cards." with no draw step. (Each one was found by hand in S325–S331.)
 * @param {string} text Printed card text
 * @param {Array<object>} steps Parsed steps
 * @returns {string[]}
 */
export function semanticGaps(text, steps = []) {
  const lower = String(text || '').toLowerCase().replace(/\s+/g, ' ');
  const tags = [];
  const picks = steps.filter((s) => PICK_STEPS.has(s.type));
  const loose = picks.some((s) => !s.what || s.what === 'card');
  if (loose && (KINDED_SEARCH_RE.test(lower) || KINDED_DISCARD_RE.test(lower))) tags.push('loose-what');
  if (TWO_KIND_RE.test(lower) && !steps.some((s) => s.type === 'searchDeckSequence' || s.oneEach)) {
    tags.push('merged-kinds');
  }
  const counted = COUNTED_RES.map((re) => lower.match(re)).find(Boolean);
  if (counted && Number(counted[1]) >= 2 && steps.length) {
    const max = Math.max(...steps.map(stepCount));
    if (max < Number(counted[1])) tags.push('dropped-count');
  }
  if (LEADING_DRAW_RE.test(lower) && steps.length && !steps.some((s) => DRAW_STEPS.has(s.type) || /draw/i.test(s.type))) {
    tags.push('lost-draw');
  }
  return tags;
}

/** Stable key for a card printing group: reprints with identical text share one key. */
export function trainerKey(row) {
  const text = String(row?.text || '');
  let hash = 0;
  for (let i = 0; i < text.length; i++) hash = (hash * 31 + text.charCodeAt(i)) >>> 0;
  return `${row?.name || '(unnamed)'}#${hash.toString(36)}`;
}

// Step types with a coin flip's branches and outcomes, and a modal card's modes, unfolded, so a
// step moving into a flip or a mode (Old Rod's recovery, Klara's picks) is not a lost step.
function flattenStepTypes(steps) {
  return steps.flatMap((s) => {
    if (s.type === 'chooseMode') {
      return [s.type, ...flattenStepTypes((s.modes || []).flatMap((m) => m.steps || []))];
    }
    if (s.type !== 'coinFlip') return [s.type];
    const nested = [s.heads, s.tails, ...(s.outcomes || []).map((o) => o.steps)].flat().filter(Boolean);
    return [s.type, ...flattenStepTypes(nested)];
  });
}

/**
 * A Stadium or Tool that parseTrainerEffect cannot read but the engine's own passive readers do:
 * Stadiums run through stadium-effects.mjs (standing effect, read from the printed text), Tools
 * through tool-conditions / ability-executors (a holder condition and an HP bonus). Without this a
 * Stadium such as Dyna Tree Hill, or "If the Basic Pokémon this card is attached to … it has +50 HP",
 * showed up as unrecognizable although the engine runs it.
 */
function enginePassiveRead(row) {
  const subtype = String(row?.subtype || '');
  const text = row?.text || '';
  if (/stadium/i.test(subtype)) {
    const card = { name: row?.name, text, effect: text, category: 'Trainer', trainerType: 'Stadium', subtypes: ['Stadium'] };
    const family = classifyStadiumEffect(card);
    return hasRecognizedPassiveStadiumEffect(card) || family === 'setup-once' || family === 'once-per-turn';
  }
  if (/tool/i.test(subtype)) {
    const card = { name: row?.name, text, effect: text, category: 'Trainer', trainerType: 'Tool', subtypes: ['Pokémon Tool'] };
    return parseHpBonus(card).bonus !== 0 && parseToolCondition(card) !== null;
  }
  return false;
}

/**
 * @param {{name: string, text: string, subtype?: string}} row A corpus row
 * @returns {{key: string, name: string, subtype: string, gaps: string[], serverMissing: string[],
 *   playCondition: string|null, steps: string[]}}
 */
// A Stadium is read by stadium-effects.mjs, not by the Trainer step parser (Lost City, Dyna Tree
// Hill): its text is recognized there, or not at all.
function stadiumRecognized(row) {
  const card = { name: row?.name, subtypes: ['Stadium'], text: row?.text };
  return (
    hasRecognizedPassiveStadiumEffect(card) ||
    stadiumHasWhenPlayedEffect(card) ||
    classifyStadiumEffect(card) === 'once-per-turn'
  );
}

export function classifyTrainer(row) {
  // executeTrainer plays a WotC attach-Trainer as one attachLegacyTrainer step (I224).
  const parsed = legacyAttachedTrainer({ type: 'Trainer', name: row?.name, text: row?.text })
    ? { recognizable: true, steps: [{ type: 'attachLegacyTrainer' }] }
    : parseTrainerEffect(row?.text || '');
  // A standing effect the engine reads from the card text has nothing to play and nothing missing.
  const engineRead = !parsed.recognizable && enginePassiveRead(row);
  const steps = flattenStepTypes(engineRead ? [{ type: 'passive' }] : parsed.steps || []);
  const gaps = [];
  if (/stadium/i.test(row?.subtype || '') && stadiumRecognized(row)) {
    return { key: trainerKey(row), name: row?.name || '', subtype: row?.subtype || '', gaps, serverMissing: [], playCondition: null, steps };
  }
  if (!engineRead) {
    if (!parsed.recognizable) gaps.push('unrecognizable');
    else if (steps.length === 0) gaps.push('empty');
    else if (steps.every((t) => t === 'passive')) gaps.push('passive-only');
  }
  const serverMissing = [
    ...new Set(steps.filter((t) => !NON_EXECUTED_OK.has(t) && !isExecutableStepType(t))),
  ].sort();
  for (const t of serverMissing) gaps.push(`server-missing:${t}`);
  if (parsed.recognizable) gaps.push(...semanticGaps(row?.text || '', parsed.steps || []));
  return {
    key: trainerKey(row),
    name: row?.name || '',
    subtype: row?.subtype || '',
    gaps,
    serverMissing,
    playCondition: parsed.playCondition || null,
    steps,
  };
}

const TWIN_CARD_ID = 600000;
const HELD_TOOL = 'Held Tool';

/** The corpus subtype as the engine's: a WotC "(Item)" row is a Trainer with no printed subtype. */
export function engineSubtype(subtype) {
  if (/stadium/i.test(subtype || '')) return 'Stadium';
  if (/tool/i.test(subtype || '')) return 'Pokémon Tool';
  return /supporter/i.test(subtype || '') ? 'Supporter' : 'Item';
}

// How each kind of Trainer gets from the hand into play.
const playOf = (payload) => () => ({ type: 'playTrainer', playerId: 'p1', payload });
const TWIN_PLAY = {
  Supporter: () => [playOf({ instanceId: TWIN_CARD_ID })],
  Item: () => [playOf({ instanceId: TWIN_CARD_ID })],
  'Pokémon Tool': () => [
    (state) => ({
      type: 'attachCard',
      playerId: 'p1',
      payload: {
        instanceId: TWIN_CARD_ID,
        targetInstanceId: state.players.p1.zones.active.find((c) => c.attachedTo == null).instanceId,
      },
    }),
  ],
  Stadium: (card) => [
    () => ({ type: 'moveCard', playerId: 'p1', payload: { instanceId: TWIN_CARD_ID, from: 'hand', to: 'stadium' } }),
    ...(classifyStadiumEffect(card) === 'once-per-turn'
      ? [() => ({ type: 'stadium-effect', playerId: 'p1', payload: {} })]
      : []),
  ],
};

/**
 * The Trainer played from the hand on the oracle board and on its evolved twin (evolved-twin.mjs),
 * rules on, and then each Active Pokémon attacks once: `{ findings: [{ flag, detail }], unplayed }`.
 * A card the lone board cannot play (an unmet play condition) has nothing to compare: `unplayed`
 * carries the refusal.
 */
export function trainerTwin(row) {
  const subtype = engineSubtype(row?.subtype);
  const card = { name: row?.name || '', supertype: 'Trainer', subtypes: [subtype], type: subtype, text: row?.text || '' };
  const build = () => {
    const state = Object.assign(buildState(() => mon('p1Active', { hp: 200 }), 'active'), { rulesEnabled: true });
    const zones = state.players.p1.zones;
    // A Pokémon holds one Tool: the stock one makes room for the card under test.
    if (subtype === 'Pokémon Tool') zones.active = zones.active.filter((c) => c.name !== HELD_TOOL);
    zones.hand.push(createCard({ ...card, instanceId: TWIN_CARD_ID }));
    return state;
  };
  // Only a card played for an effect flips coins or shuffles: the standing kinds need one seed.
  const seeds = subtype === 'Supporter' || subtype === 'Item' ? TWIN_SEEDS : TWIN_SEEDS.slice(0, 1);
  return scenarioTwin(card.text, { build, commands: TWIN_PLAY[subtype](card), seeds });
}

/**
 * Dedupes reprints and classifies every unique card, sorted by key. With `play`, each card is also
 * played on the evolved twin (`trainerTwin`): its `evolved:*` flags join its gaps, and a card the
 * board could not play carries the gap `twin:unplayed`, with `unplayed` saying why.
 */
export function classifyCorpus(rows, { play = false } = {}) {
  const byKey = new Map();
  for (const row of rows || []) {
    const key = trainerKey(row);
    if (byKey.has(key)) continue;
    const classed = classifyTrainer(row);
    const { findings, unplayed } = play ? trainerTwin(row) : { findings: [], unplayed: null };
    const twin = [...findings, ...unplayedFindings(unplayed)];
    byKey.set(key, { ...classed, gaps: [...classed.gaps, ...flagsOf(twin)], twin, unplayed });
  }
  return [...byKey.values()].sort((a, b) => a.key.localeCompare(b.key));
}

/** The committed snapshot: only what the gate compares, keyed by card. */
export function baselineOf(classified) {
  const cards = {};
  for (const c of classified) {
    const steps = [...new Set(c.steps || [])].sort();
    cards[c.key] = {
      ...(c.gaps.length ? { gaps: c.gaps } : {}),
      ...(c.playCondition ? { playCondition: c.playCondition } : {}),
      ...(steps.length ? { steps } : {}),
    };
  }
  return { cards: Object.keys(cards).length, entries: cards };
}

/** Per-tag card counts, for the summary table. */
export function gapTally(classified) {
  const tally = {};
  for (const c of classified) {
    for (const g of c.gaps) tally[g] = (tally[g] || 0) + 1;
  }
  return tally;
}

/**
 * A baseline entry without `steps` (pre-design-038 format) records no steps, so none can be lost.
 * @returns {{failures: string[], improvements: string[], added: string[], removed: string[]}}
 */
export function checkTrainerGate(classified, baseline) {
  const failures = [];
  const improvements = [];
  const added = [];
  const entries = baseline?.entries || {};
  for (const c of classified) {
    const before = entries[c.key];
    if (!before) {
      added.push(c.key);
      continue;
    }
    const beforeGaps = new Set(before.gaps || []);
    const nowGaps = new Set(c.gaps);
    for (const g of nowGaps) {
      if (!beforeGaps.has(g)) failures.push(`${c.key}: new gap ${g}`);
    }
    for (const g of beforeGaps) {
      if (!nowGaps.has(g)) improvements.push(`${c.key}: closed ${g}`);
    }
    if (before.playCondition && before.playCondition !== c.playCondition) {
      failures.push(`${c.key}: play condition ${before.playCondition} → ${c.playCondition || 'none'}`);
    } else if (!before.playCondition && c.playCondition) {
      improvements.push(`${c.key}: play condition ${c.playCondition}`);
    }
    const nowSteps = new Set(c.steps || []);
    for (const t of before.steps || []) {
      if (nowSteps.has(t)) continue;
      const upgraded = [...(STEP_UPGRADES[t] || [])].some((u) => nowSteps.has(u));
      if (upgraded) improvements.push(`${c.key}: step ${t} upgraded`);
      else failures.push(`${c.key}: lost step ${t}`);
    }
  }
  const corpusKeys = new Set(classified.map((c) => c.key));
  const removed = Object.keys(entries).filter((key) => !corpusKeys.has(key));
  for (const key of removed) failures.push(`${key}: in the baseline but not in the corpus`);
  return { failures, improvements, added, removed };
}
