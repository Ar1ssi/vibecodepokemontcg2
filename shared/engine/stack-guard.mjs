// An evolved Pokémon is stored as its Basic (the root) with the Evolution cards attached to it.
// The root keeps the damage, the conditions and the id; what the Pokémon *is* is printed on the
// card on top. A printed field read from the root of an evolved Pokémon is the Basic's, which is
// a bug unless the code means that one card. This guard turns such a read into a thrown error
// while a command is applied in a test run, so the read is found when it is written, not when a
// player meets it. This file is the mechanism only and imports nothing: pokemon-in-play.mjs knows
// what a stack is and opens the sessions. Off outside test runs.

/** What a card prints about the Pokémon it is. On an evolved Pokémon these come from the top card. */
export const PRINTED_FIELDS = Object.freeze([
  'name',
  'hp',
  'types',
  'stage',
  'subtypes',
  'attacks',
  'abilities',
  'ability',
  'weakness',
  'resistance',
  'weaknesses',
  'resistances',
  'retreatCost',
  'evolvesFrom',
  'evolvesFromBase',
  'form',
  'text',
  'rarity',
]);

export const GUARD_OFF = 'off';
export const GUARD_THROW = 'throw';
export const GUARD_RECORD = 'record';

const env = typeof process !== 'undefined' && process.env ? process.env : {};

// Record mode keys a read by this many frames of its stack: 2 names the read and its caller.
const RECORD_DEPTH = Math.max(1, Number.parseInt(env.STACK_GUARD_DEPTH, 10) || 2);

// STACK_GUARD picks the mode. Unset, the guard throws inside `node --test` (which sets
// NODE_TEST_CONTEXT for every test file) and is off everywhere else: the server, the bot, a script.
function initialMode() {
  if ([GUARD_OFF, GUARD_THROW, GUARD_RECORD].includes(env.STACK_GUARD)) return env.STACK_GUARD;
  return env.NODE_TEST_CONTEXT ? GUARD_THROW : GUARD_OFF;
}

let mode = initialMode();
let sanctionDepth = 0;
/** Open guard sessions, innermost last: `{ armed: [restore], violations: [] }`. */
const sessions = [];
const armedCards = new WeakSet();
/** `site kind field` → reads seen, in record mode. */
const recorded = new Map();

export class StackReadError extends Error {
  constructor(field, card, site) {
    super(
      `Read ${field} from the Basic under an evolved Pokémon (instanceId ${card.instanceId}) at ${site}. ` +
        'Read the Pokémon through pokemon-in-play.mjs (evolvedView, an entry), or the one card through cardItself().'
    );
    this.name = 'StackReadError';
    this.field = field;
  }
}

export function stackGuardMode() {
  return mode;
}

/** Sets the mode and returns the previous one. */
export function setStackGuardMode(next) {
  const previous = mode;
  mode = next;
  return previous;
}

// Design 094: an unfocused singular "the Active Pokémon" read of a side with several Active Pokémon,
// inside a command that may never prompt (turn boundaries), is a bug. FOCUS_GUARD picks the mode;
// unset, it throws inside `node --test` and is off everywhere else (pokemon-in-play.mjs reads it).
let focusMode = [GUARD_OFF, GUARD_THROW].includes(env.FOCUS_GUARD)
  ? env.FOCUS_GUARD
  : env.NODE_TEST_CONTEXT
    ? GUARD_THROW
    : GUARD_OFF;

export function focusGuardMode() {
  return focusMode;
}

/** Sets the focus guard's mode (`GUARD_OFF` or `GUARD_THROW`) and returns the previous one. */
export function setFocusGuardMode(next) {
  const previous = focusMode;
  focusMode = next;
  return previous;
}

/** Runs `read` with the guard lifted: for code that means the stored card, not the Pokémon. */
export function unguarded(read) {
  sanctionDepth += 1;
  try {
    return read();
  } finally {
    sanctionDepth -= 1;
  }
}

// The first frames outside this file: where the read was written, and who called it.
function readSite() {
  return String(new Error().stack || '')
    .split('\n')
    .slice(1)
    .filter((line) => !line.includes('stack-guard.mjs'))
    .slice(0, RECORD_DEPTH)
    .map((frame) => frame.replace(/^\s*at\s+/, '').replace(/^.*\((.*)\)$/, '$1').replace(/^file:\/\//, ''))
    .join(' < ');
}

function report(card, field) {
  const site = readSite();
  if (mode === GUARD_RECORD) {
    const key = `${site} read ${field}`;
    recorded.set(key, (recorded.get(key) || 0) + 1);
    return;
  }
  const error = new StackReadError(field, card, site);
  // Every open session hears of it: an outer one must not lose a read an inner one's caller swallowed.
  for (const session of sessions) session.violations.push(error);
  throw error;
}

/**
 * Replaces each printed field of `card` with an accessor that reports a read while `isLive()`
 * holds, and returns the function that puts the plain values back. Writes and deletes made while
 * armed are kept.
 */
function arm(card, isLive) {
  const values = {};
  const present = new Set();
  const getters = {};
  const install = (field, enumerable) =>
    Object.defineProperty(card, field, {
      configurable: true,
      // A field the card does not carry stays out of copies and key lists.
      enumerable,
      get: getters[field],
      set(value) {
        values[field] = value;
        if (present.has(field)) return;
        // Written while armed: the card carries the field from now on.
        present.add(field);
        install(field, true);
      },
    });
  for (const field of PRINTED_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(card, field)) present.add(field);
    values[field] = card[field];
    getters[field] = () => {
      if (sanctionDepth === 0 && mode !== GUARD_OFF && isLive()) report(card, field);
      return values[field];
    };
    install(field, present.has(field));
  }
  armedCards.add(card);
  // Redefined in place, so the card's key order is what it was.
  return () => {
    for (const field of PRINTED_FIELDS) {
      // Deleted while armed (and perhaps written again): the card is already as the work left it.
      if (Object.getOwnPropertyDescriptor(card, field)?.get !== getters[field]) continue;
      if (present.has(field)) {
        Object.defineProperty(card, field, { value: values[field], writable: true, enumerable: true, configurable: true });
      } else {
        delete card[field];
      }
    }
    armedCards.delete(card);
  };
}

/**
 * Arms cards into the innermost open session; does nothing when none is open or the guard is off.
 * @param {(armRoot: (card: object, isLive: () => boolean) => void) => void} pick calls `armRoot`
 *   for each root to guard; `isLive` says, at each read, whether the card is an evolved root now
 */
export function armInOpenSession(pick) {
  const session = sessions.at(-1);
  if (!session || mode === GUARD_OFF) return;
  pick((card, isLive) => {
    if (armedCards.has(card) || !Object.isExtensible(card)) return;
    session.armed.push(arm(card, isLive));
  });
}

/**
 * Runs `work` inside a guard session and lifts the guard from every card armed in it before
 * returning, so the caller reads the result freely. A guarded read that `work` caught and
 * swallowed is thrown again here.
 * @param {(armRoot: (card: object, isLive: () => boolean) => void) => void} pick as `armInOpenSession`
 * @param {() => T} work
 * @returns {T}
 * @template T
 */
export function guardSession(pick, work) {
  if (mode === GUARD_OFF) return work();
  const session = { armed: [], violations: [] };
  sessions.push(session);
  let result;
  try {
    armInOpenSession(pick);
    result = work();
  } finally {
    sessions.pop();
    for (const restore of session.armed) restore();
  }
  if (session.violations.length > 0) throw session.violations[0];
  return result;
}

/** Record mode: every guarded read seen so far, as `[site, count]`, most frequent first. */
export function recordedStackReads() {
  return [...recorded.entries()].sort((a, b) => b[1] - a[1]);
}
