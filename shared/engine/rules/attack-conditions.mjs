/**
 * @file Whole-attack state conditions (design 036 A1).
 *
 * An attack can be printed with a condition that gates the entire attack:
 *   "If your opponent's Active Pokémon isn't Confused, this attack does nothing."
 * The clause gates damage and every effect step, so the reduce attack phase evaluates it once
 * before any effect runs — it is not an executor step.
 *
 * `parseAttackCondition(text, { selfName })` reads the clause and returns a descriptor of the
 * state in which the attack PROCEEDS (`null` = no gate). The descriptor names the printed
 * condition plus a `negated` flag; `attackConditionMet(cond, ctx)` evaluates the base check and
 * flips it when `negated` is set. Most printed clauses are negative ("isn't", "don't have"), so
 * the gate descriptor is usually the positive form of the clause:
 *
 *   "…isn't Confused, this attack does nothing"   → { kind:'defenderStatus', status:'Confused' }
 *   "…has 4 or fewer Benched Pokémon, …nothing"   → { kind:'benchCount', op:'lte', n:4, negated:true }
 *
 * Coin-gated "does nothing" clauses ("If tails, this attack does nothing") belong to design
 * 032's `resolveCoinGates` and are deliberately not read here. Hand-Energy-discard costs
 * ("If you can't discard …") stay with the attack-legality gate (D114). Unknown or malformed
 * wording returns null: no gate rather than a wrong one.
 *
 * A `ctx` field that cannot be computed is absent, and a condition that needs it is treated as
 * met (the attack proceeds) — an effect-only attack with no defender must not fizzle.
 *
 * Pure: reads only its arguments, no state, no randomness.
 */

import { escapeRegExp, normalizeAttackText } from './attack-text.mjs';
import { prizesTakenOf } from '../formats.mjs';
import { hybridsPaidByType } from './hybrid-cost.mjs';

const STATUS_WORDS = {
  asleep: 'Asleep',
  paralyzed: 'Paralyzed',
  poisoned: 'Poisoned',
  burned: 'Burned',
  confused: 'Confused',
};
const STATUS_RE = Object.keys(STATUS_WORDS).join('|');

const ENERGY_LETTER_TYPES = {
  c: 'Colorless',
  g: 'Grass',
  r: 'Fire',
  w: 'Water',
  l: 'Lightning',
  p: 'Psychic',
  f: 'Fighting',
  d: 'Darkness',
  m: 'Metal',
  n: 'Dragon',
  y: 'Fairy',
};
const ENERGY_WORD_TYPES = {
  colorless: 'Colorless',
  grass: 'Grass',
  fire: 'Fire',
  water: 'Water',
  lightning: 'Lightning',
  psychic: 'Psychic',
  fighting: 'Fighting',
  darkness: 'Darkness',
  dark: 'Darkness',
  metal: 'Metal',
  dragon: 'Dragon',
  fairy: 'Fairy',
};
const KNOWN_TYPES = new Set(Object.values(ENERGY_WORD_TYPES).map((type) => type.toLowerCase()));


/** Does an in-play card name equal `wanted` as a whole word ("Uxie LV.X" matches "uxie")? */
function nameMatches(actual, wanted) {
  const name = String(actual || '').toLowerCase();
  const word = String(wanted || '').trim().toLowerCase();
  if (!name || !word) return false;
  return new RegExp(`(?:^|[^a-z0-9])${escapeRegExp(word)}(?:$|[^a-z0-9])`).test(name);
}

/**
 * "uxie and azelf" → ['uxie', 'azelf']; "lunatone" → ['lunatone']. A phrase naming a class
 * ("any Team Plasma Pokémon") rather than card names returns null — unknown wording, no gate.
 */
function splitNames(phrase) {
  const raw = String(phrase || '').trim();
  if (/\b(any|all|each|card|cards|pokémon|pokemon|energy|tool|stadium|supporter|item|trainer|basic)\b/.test(raw)) {
    return null;
  }
  const names = raw
    .split(/\s+and\s+/)
    .map((name) => name.trim())
    .filter(Boolean);
  return names.length > 0 ? names : null;
}

/** The energy a "no {L} Energy" / "no Voltaic {L} Energy" phrase names. */
function energyFromPhrase(phrase) {
  const raw = String(phrase || '').trim();
  const symbol = /\{([a-z])\}/i.exec(raw)?.[1];
  const words = raw.replace(/\{[a-z]\}/gi, '').replace(/\bbasic\b/g, '').trim();
  if (words) return { name: words };
  return { type: ENERGY_LETTER_TYPES[String(symbol || '').toLowerCase()] || null };
}

function energyWordType(phrase) {
  const symbol = /\{([a-z])\}/i.exec(String(phrase || ''))?.[1];
  if (symbol) return ENERGY_LETTER_TYPES[symbol.toLowerCase()] || null;
  return ENERGY_WORD_TYPES[String(phrase || '').trim().toLowerCase()] || null;
}

const DEFENDER = "(?:your opponent's active pokémon|the defending pokémon)";
const NOT_A_NAME = new Set(['damaged', 'evolved', 'active', 'benched', 'healthy', 'unaffected', 'knocked']);

// One printed Pokémon kind ("a Pokémon-EX", "an Evolution Pokémon", "a TAG TEAM", "a {D} Pokémon")
// → the key `ruleBoxKinds` (attack-damage-context.mjs) lists for an in-play Pokémon, or null.
const KIND_PHRASES = [
  [/^(?:an? )?pokémon[- ]ex$/, () => 'ex'],
  [/^(?:an? )?pokémon[- ]gx$/, () => 'gx'],
  [/^(?:an? )?pokémon v$/, () => 'v'],
  [/^(?:an? )?pokémon vmax$/, () => 'vmax'],
  [/^(?:an? )?pokémon vstar$/, () => 'vstar'],
  [/^(?:an? )?tag team(?: pokémon)?$/, () => 'tagteam'],
  [/^(?:an? )?ultra beasts?$/, () => 'ultrabeast'],
  [/^(?:an? )?(?:evolved|evolution) pokémon$/, () => 'evolved'],
  [/^(?:an? )?basic pokémon$/, () => 'basic'],
  [/^(?:an? )?stage (1|2)(?: evolved)? pokémon$/, (m) => `stage${m[1]}`],
  [/^(?:an? )?(tera|radiant|mega) pokémon$/, (m) => m[1]],
  // customhb Gardevoir Psyshock: "for each Rule Box Pokémon your opponent has in play".
  [/^(?:an? )?(?:rule box pokémon|pokémon (?:that has|with) a rule box)$/, () => 'rulebox'],
  [/^(?:an? )?(ancient|future) pokémon$/, (m) => m[1]],
  // Snorlax Teampact ("Team Plasma Pokémon"), Blaziken VMAX ("Rapid Strike Pokémon").
  [
    /^(?:an? )?(single strike|rapid strike|fusion strike|team plasma|team aqua|team magma|team rocket's) pokémon$/,
    (m) => `group:${m[1]}`,
  ],
  [/^(?:an? )?\{([a-z])\} pokémon$/, (m) => (ENERGY_LETTER_TYPES[m[1]] ? `type:${ENERGY_LETTER_TYPES[m[1]].toLowerCase()}` : null)],
  [/^(?:an? )?([a-z]+) pokémon$/, (m) => (ENERGY_WORD_TYPES[m[1]] ? `type:${ENERGY_WORD_TYPES[m[1]].toLowerCase()}` : null)],
];

function kindOf(phrase) {
  for (const [re, build] of KIND_PHRASES) {
    const m = re.exec(phrase.trim());
    if (m) return build(m);
  }
  return null;
}

/** "a Pokémon-GX or a Pokémon-EX" → ['gx', 'ex']; null when any part is not a known kind. */
export function kindsOf(phrase) {
  const parts = String(phrase || '').split(/,? or /);
  // Rapid Strike Urshifu Surging Strikes: "{F} or {W} Pokémon" — the last part's noun is shared.
  const noun = / (pokémon)$/.exec(parts[parts.length - 1])?.[1];
  const kinds = parts
    .map((part, i) => (noun && i < parts.length - 1 && /^(?:an? )?\{[a-z]\}$/.test(part.trim()) ? `${part} ${noun}` : part))
    // "a Pokémon ex or VMAX": a later part may be the bare suffix, sharing the leading "Pokémon".
    .map((part, i) => (i > 0 && /^(?:an? )?(?:ex|gx|v|vmax|vstar)$/.test(part.trim()) ? `pokémon ${part.trim().replace(/^an? /, '')}` : part))
    .map(kindOf);
  return kinds.length > 0 && kinds.every(Boolean) ? kinds : null;
}

const ABILITY_KIND_WORDS = { ability: 'ability', abilities: 'ability', 'poké-power': 'power', 'poké-powers': 'power', 'poké-body': 'body', 'poké-bodies': 'body' };

/** "any Poké-Powers or Poké-Bodies" / "an Ability" → ['power', 'body'] / ['ability'], or null. */
function abilityKindsOf(phrase) {
  const words = String(phrase || '')
    .replace(/^(?:any|an?)\s+/, '')
    .split(/\s+or\s+/)
    .map((word) => ABILITY_KIND_WORDS[word.trim()]);
  return words.length > 0 && words.every(Boolean) ? words : null;
}

/**
 * A printed card kind ("{R} Energy card", "Trainer card", "Pokémon Tool") → predicate over a
 * discard entry (attack-damage-context.mjs discardEntry), or null for an unread phrase.
 */
function discardedPhraseMatcher(phrase) {
  const text = String(phrase || '').trim().replace(/ cards?$/, '');
  const energy = /^(basic )?(?:\{([a-z])\} )?energy$/.exec(text);
  if (energy) {
    const type = ENERGY_LETTER_TYPES[energy[2]];
    return (c) =>
      c.category === 'energy' &&
      (!energy[1] || c.basicEnergy) &&
      (!type || String(c.energyType || '').toLowerCase() === type.toLowerCase());
  }
  if (text === 'trainer') return (c) => c.category === 'trainer';
  if (/^(supporter|item|pokémon tool|stadium)$/.test(text)) {
    const kind = text === 'pokémon tool' ? 'tool' : text;
    return (c) => c.trainerKind === kind;
  }
  if (text === 'pokémon') return (c) => c.category === 'pokemon';
  return null;
}

/** "10 or more basic {f} Energy cards in your discard pile" → a discardEnergyCount descriptor. */
function discardEnergyDescriptor(phrase, basicWord, op, n) {
  const energy = energyFromPhrase(phrase);
  return {
    kind: 'discardEnergyCount',
    ...(energy.type ? { type: energy.type } : {}),
    ...(energy.name ? { name: energy.name } : {}),
    ...(basicWord ? { basic: true } : {}),
    op,
    n,
  };
}

// Each entry maps a printed clause (lowercased, "if" stripped) to `{ desc, printedNegated }`:
// `desc` is the positive predicate, `printedNegated` is true when the printed clause says the
// predicate is FALSE. `parseAttackCondition` flips that into the gate's `negated` flag.
// Order matters: the more specific wording must come first.
const CLAUSES = [
  // "If you do, …" after an offered cost (optional-cost-bonus.mjs): the reducer passes whether it was paid.
  [/^you do(?: so)?$/, () => ({ desc: { kind: 'optionalCostPaid' }, printedNegated: false })],
  // ── Stadium ────────────────────────────────────────────────────────────────
  [/^there is no stadium(?: card)? in play$/, () => ({ desc: { kind: 'noStadium' }, printedNegated: false })],
  [
    /^(?:there is (?:a|any) stadium(?: card)? in play|a stadium(?: card)? is in play)$/,
    () => ({ desc: { kind: 'noStadium' }, printedNegated: true }),
  ],
  [/^you don't have a stadium card in play$/, () => ({ desc: { kind: 'noStadium' }, printedNegated: false })],

  // ── Hand size ──────────────────────────────────────────────────────────────
  [
    /^you don't have the same number of cards in your hand as your opponent$/,
    () => ({ desc: { kind: 'sameHandCountAsOpponent' }, printedNegated: true }),
  ],
  [
    /^you have more or the same number of cards in your hand as your opponent$/,
    () => ({ desc: { kind: 'handCountVsOpponent', op: 'gte' }, printedNegated: false }),
  ],
  [
    /^you have more cards in your hand than your opponent$/,
    () => ({ desc: { kind: 'handCountVsOpponent', op: 'gt' }, printedNegated: false }),
  ],
  // customhb Kommo-o GX Punch Up: the opponent's hand is the larger one.
  [
    /^your opponent has more cards in (?:their|his or her) hand than you(?: do)?$/,
    () => ({ desc: { kind: 'handCountVsOpponent', op: 'lt' }, printedNegated: false }),
  ],
  [
    /^you don't have exactly (\d+) cards? in your hand$/,
    (m) => ({ desc: { kind: 'handCount', op: 'eq', n: Number(m[1]) }, printedNegated: true }),
  ],
  [
    /^you have exactly (\d+) cards? in your hand$/,
    (m) => ({ desc: { kind: 'handCount', op: 'eq', n: Number(m[1]) }, printedNegated: false }),
  ],
  [/^you have no cards? in your hand$/, () => ({ desc: { kind: 'handCount', op: 'eq', n: 0 }, printedNegated: false })],
  // customhb Coalossal Tar Cannon (me02.5-120 reworded): "If you don't have 10 cards in the Lost Zone,
  // this attack does nothing."
  [
    /^you don't have (\d+) or more cards? in the lost zone$/,
    (m) => ({ desc: { kind: 'lostZoneCount', op: 'gte', n: Number(m[1]) }, printedNegated: true }),
  ],
  // Hisuian Overqwil Dirty Press (customhb-1208): "If you have at least 5 cards in the Lost Zone".
  [
    /^you have (?:at least )?(\d+)(?: or more)? cards? in the lost zone$/,
    (m) => ({ desc: { kind: 'lostZoneCount', op: 'gte', n: Number(m[1]) }, printedNegated: false }),
  ],
  [
    /^you don't have (\d+) cards? in the lost zone$/,
    (m) => ({ desc: { kind: 'lostZoneCount', op: 'gte', n: Number(m[1]) }, printedNegated: true }),
  ],
  [
    /^you don't have (\d+) or more cards? in your hand$/,
    (m) => ({ desc: { kind: 'handCount', op: 'gte', n: Number(m[1]) }, printedNegated: true }),
  ],
  [
    /^you have (\d+) or more cards? in your hand$/,
    (m) => ({ desc: { kind: 'handCount', op: 'gte', n: Number(m[1]) }, printedNegated: false }),
  ],
  [
    /^you have (\d+) or fewer cards? in your hand$/,
    (m) => ({ desc: { kind: 'handCount', op: 'lte', n: Number(m[1]) }, printedNegated: false }),
  ],
  [/^you have any cards in your hand$/, () => ({ desc: { kind: 'handCount', op: 'gte', n: 1 }, printedNegated: false })],
  [
    /^you have the same (?:number|amount) of cards in your hand as your opponent$/,
    () => ({ desc: { kind: 'sameHandCountAsOpponent' }, printedNegated: false }),
  ],
  [
    /^you don't have any pokémon in your hand$/,
    () => ({ desc: { kind: 'handPokemonCount', op: 'gte', n: 1 }, printedNegated: true }),
  ],

  // ── Bench size / named Pokémon ─────────────────────────────────────────────
  [/^you don't have any benched pokémon$/, () => ({ desc: { kind: 'benchCount', op: 'gte', n: 1 }, printedNegated: true })],
  [/^you have no benched pokémon$/, () => ({ desc: { kind: 'benchCount', op: 'gte', n: 1 }, printedNegated: true })],
  [
    /^you have (\d+) or fewer benched pokémon$/,
    (m) => ({ desc: { kind: 'benchCount', op: 'lte', n: Number(m[1]) }, printedNegated: false }),
  ],
  [
    /^you have (\d+) or more benched pokémon$/,
    (m) => ({ desc: { kind: 'benchCount', op: 'gte', n: Number(m[1]) }, printedNegated: false }),
  ],
  [
    /^you have (\d+) or fewer (?:(?:basic )?(?:([a-z]+)|\{([a-z])\}) )?pokémon on your bench$/,
    (m) => {
      const type = energyWordType(m[2] || (m[3] ? `{${m[3]}}` : ''));
      return {
        desc: { kind: 'benchCount', op: 'lte', n: Number(m[1]), ...(type ? { type } : {}) },
        printedNegated: false,
      };
    },
  ],
  [
    /^you have (?:less|fewer) benched pokémon than your opponent$/,
    () => ({ desc: { kind: 'benchVsOpponent', op: 'lt' }, printedNegated: false }),
  ],
  [
    /^you have more benched pokémon than your opponent$/,
    () => ({ desc: { kind: 'benchVsOpponent', op: 'gt' }, printedNegated: false }),
  ],
  // Nidoqueen Give Aid: "the same number of or less Benched Pokémon than your opponent".
  [
    /^you have the same number of or (?:less|fewer) benched pokémon than your opponent$/,
    () => ({ desc: { kind: 'benchVsOpponent', op: 'lte' }, printedNegated: false }),
  ],
  [
    // Also "any of your Benched Pokémon have damage counters on them" (customhb Druddigon, design 091).
    /^(?:any of )?your benched (?:\{([a-z])\} )?pokémon have (?:any )?damage counters on them$/,
    (m) => ({
      desc: { kind: 'damagedBench', ...(m[1] ? { type: ENERGY_LETTER_TYPES[m[1]] } : {}) },
      printedNegated: false,
    }),
  ],
  // ── SM-LOT bonus conditions (TCGdex sm-series texts named per row) ─────────
  // Dedenne Electrichain (sm6-88): "If you have any Lightning Pokémon on your Bench".
  [
    /^you have any (?:\{([a-z])\} )?pokémon on your bench$/,
    (m) => ({ desc: { kind: 'benchHasType', ...(m[1] ? { type: ENERGY_LETTER_TYPES[m[1]] } : {}) }, printedNegated: false }),
  ],
  // Slowbro Facade (sm2-49): "If this Pokémon is Burned or Poisoned".
  [
    new RegExp(`^this pokémon is (${STATUS_RE}) or (${STATUS_RE})$`),
    (m) => ({ desc: { kind: 'attackerStatus', statuses: [STATUS_WORDS[m[1]], STATUS_WORDS[m[2]]] }, printedNegated: false }),
  ],
  // Darkrai Dark Raid (sm3-87) / Zygarde Calm Strike (sm6-72).
  [/^your opponent has (?:already )?used their gx attack$/, () => ({ desc: { kind: 'opponentGxUsed' }, printedNegated: false })],
  [/^you have (?:already )?used your gx attack$/, () => ({ desc: { kind: 'ownGxUsed' }, printedNegated: false })],
  // Wigglytuff Punishing Slap (sm4-72).
  [
    /^any of your opponent's pokémon (?:have|has) any \{([a-z])\} energy(?: cards?)? attached(?: to (?:them|it))?$/,
    (m) => ({ desc: { kind: 'opponentInPlayEnergyType', type: ENERGY_LETTER_TYPES[m[1]] }, printedNegated: false }),
  ],
  // Hippopotas Eleventh Hour Tackle (sm5-68).
  [
    /^there (?:are|is) (\d+) or fewer cards? in your deck$/,
    (m) => ({ desc: { kind: 'ownDeckCount', op: 'lte', n: Number(m[1]) }, printedNegated: false }),
  ],
  // Araquanid Bubble Trap (sm6-33): any of your Pokémon; Volbeat Pheromone Catch (sm7-17): a named one.
  [
    /^1 of your pokémon used (.+?) during your last turn$/,
    (m) => ({ desc: { kind: 'ownUsedAttackLastTurn', attackName: m[1].trim() }, printedNegated: false }),
  ],
  [
    /^your (?!opponent)(.+?) used (.+?) during your last turn$/,
    (m) => ({
      desc: { kind: 'ownUsedAttackLastTurn', attackName: m[2].trim(), attackerName: m[1].trim() },
      printedNegated: false,
    }),
  ],
  // Grumpig Mirror Step (sm7-60).
  [
    /^1 of your opponent's pokémon in play has the same name as 1 of your pokémon in play$/,
    () => ({ desc: { kind: 'sameNameInPlay' }, printedNegated: false }),
  ],
  // Medicham Strike of Enlightenment (sm7-77).
  [
    /^this pokémon's remaining hp is (\d+) or less$/,
    (m) => ({ desc: { kind: 'attackerRemainingHp', op: 'lte', n: Number(m[1]) }, printedNegated: false }),
  ],
  // Raikou Lost Voltage (sm8-79).
  [
    /^you have any \{([a-z])\} energy cards? in the lost zone$/,
    (m) => ({ desc: { kind: 'lostZoneEnergyType', type: ENERGY_LETTER_TYPES[m[1]] }, printedNegated: false }),
  ],
  // Sudowoodo Reply Strongly (sm8-110): attack damage is only recorded on the Active.
  [
    /^this pokémon was damaged by an attack during your opponent's last turn while it was your active pokémon$/,
    () => ({ desc: { kind: 'damagedLastOpponentTurn' }, printedNegated: false }),
  ],
  // Alolan Meowth Spoil the Fun (sm8-118): "If you go second, … during your first turn."
  // Azelf Psychic Abduction (sm6-43): "only if you go second, and only on your first turn";
  // customhb Hisuian Voltorb Cheerful Charge prints "during".
  // Cinccino Amazing Plea: the opponent answered "no" (effects/attack-steps.mjs atkPleaRecover).
  [/^no$/, () => ({ desc: { kind: 'pleaRefused' }, printedNegated: false })],
  [/^you go second(?:,? and only (?:on|during) your first turn)?$/, () => ({ desc: { kind: 'goingSecondFirstTurn' }, printedNegated: false })],
  // Wigglytuff Charmed Slap (sm8-134).
  [
    /^this pokémon has a pokémon tool(?: card)? that has ["“](.+?)["”] in its name attached to it$/,
    (m) => ({ desc: { kind: 'attackerToolNamed', nameContains: m[1] }, printedNegated: false }),
  ],
  // Gumshoos Identify (sm5-113) / Xatu Energy Gaze (sm8-88): after "Your opponent reveals their hand."
  [/^you find (?:a|any) pokémon there$/, () => ({ desc: { kind: 'opponentHandHas', what: 'pokemon' }, printedNegated: false })],
  [/^you find (?:an|any) energy(?: cards?)? there$/, () => ({ desc: { kind: 'opponentHandHas', what: 'energy' }, printedNegated: false })],
  // Sableye Cocky Claw (me02-059): "any Stage 2 {D} Pokémon on your Bench".
  [
    /^you have any (stage [12]) (?:\{([a-z])\} )?pokémon on your bench$/,
    (m) => ({
      desc: {
        kind: 'benchHasStage',
        stage: m[1].replace(/^./, 'S'),
        ...(m[2] ? { type: ENERGY_LETTER_TYPES[m[2]] } : {}),
      },
      printedNegated: false,
    }),
  ],
  [
    /^(.+?) (?:is|are) on your bench$/,
    (m) => {
      const names = splitNames(m[1]);
      return names ? { desc: { kind: 'benchHasName', names }, printedNegated: false } : null;
    },
  ],
  [
    /^(.+?) (?:is|are) in your discard pile$/,
    (m) => {
      const names = splitNames(m[1]);
      return names ? { desc: { kind: 'discardHasName', names }, printedNegated: false } : null;
    },
  ],
  [
    /^(.+?) is anywhere under this pokémon$/,
    (m) => {
      const names = splitNames(m[1]);
      return names ? { desc: { kind: 'stackHasName', names }, printedNegated: false } : null;
    },
  ],
  [
    /^you don't have (.+?) on your bench$/,
    (m) => {
      const names = splitNames(m[1]);
      return names ? { desc: { kind: 'benchHasName', names }, printedNegated: true } : null;
    },
  ],
  [
    /^you have (.+?) on your bench$/,
    (m) => {
      const names = splitNames(m[1]);
      return names ? { desc: { kind: 'benchHasName', names }, printedNegated: false } : null;
    },
  ],
  [
    /^you don't have (.+?) in play$/,
    (m) => {
      const names = splitNames(m[1]);
      return names ? { desc: { kind: 'inPlayHasName', names }, printedNegated: true } : null;
    },
  ],
  // customhb Ninetales 27 Tails: "you have 3 Ninetales in play" counts the Pokémon by name.
  // The attacker's own printed name reads as "this pokémon" once normalizeAttackText ran.
  [
    /^you have (\d+) ([^,]+?) in play$/,
    (m) => ({
      desc: { kind: 'inPlayNameCount', n: Number(m[1]), ...(m[2] === 'this pokémon' ? { self: true } : { name: m[2] }) },
      printedNegated: false,
    }),
  ],
  [
    /^you have (.+?) in play$/,
    (m) => {
      const names = splitNames(m[1]);
      return names ? { desc: { kind: 'inPlayHasName', names }, printedNegated: false } : null;
    },
  ],

  // ── Special conditions ─────────────────────────────────────────────────────
  [
    new RegExp(`^(?:your opponent's active pokémon|the defending pokémon) (?:isn't|is not) (${STATUS_RE})$`),
    (m) => ({ desc: { kind: 'defenderStatus', status: STATUS_WORDS[m[1]] }, printedNegated: true }),
  ],
  [
    new RegExp(`^(?:your opponent's active pokémon|the defending pokémon) is (?:already )?(${STATUS_RE})$`),
    (m) => ({ desc: { kind: 'defenderStatus', status: STATUS_WORDS[m[1]] }, printedNegated: false }),
  ],
  // Dark Wigglytuff [Neo Destiny 40] Slap Awake: "If the Defending Pokémon is Asleep or Confused".
  [
    new RegExp(`^(?:your opponent's active pokémon|the defending pokémon) is (${STATUS_RE}) or (${STATUS_RE})$`),
    (m) => ({ desc: { kind: 'defenderStatus', statuses: [STATUS_WORDS[m[1]], STATUS_WORDS[m[2]]] }, printedNegated: false }),
  ],
  [
    new RegExp(`^this pokémon (?:isn't|is not) (${STATUS_RE})$`),
    (m) => ({ desc: { kind: 'attackerStatus', status: STATUS_WORDS[m[1]] }, printedNegated: true }),
  ],
  [
    new RegExp(`^this pokémon is (${STATUS_RE})$`),
    (m) => ({ desc: { kind: 'attackerStatus', status: STATUS_WORDS[m[1]] }, printedNegated: false }),
  ],
  [
    new RegExp(`^it is not (${STATUS_RE})$`),
    (m) => ({ desc: { kind: 'attackerStatus', status: STATUS_WORDS[m[1]] }, printedNegated: true }),
  ],
  [
    new RegExp(`^${DEFENDER} is (?:not )?affected by (?:a|any) special conditions?$`),
    (m) => ({ desc: { kind: 'defenderAnyStatus' }, printedNegated: / is not /.test(m[0]) }),
  ],
  [
    /^this pokémon is (?:not )?affected by (?:a|any) special conditions?$/,
    (m) => ({ desc: { kind: 'attackerAnyStatus' }, printedNegated: / is not /.test(m[0]) }),
  ],

  // ── Rule box / stage of the defender ───────────────────────────────────────
  [
    /^(?:your opponent's active pokémon|the defending pokémon) (?:isn't|is not) (?:a )?pokémon[- ]ex$/,
    () => ({ desc: { kind: 'defenderRuleBox', value: 'ex' }, printedNegated: true }),
  ],
  [
    /^(?:your opponent's active pokémon|the defending pokémon) is (?:a )?pokémon[- ]ex$/,
    () => ({ desc: { kind: 'defenderRuleBox', value: 'ex' }, printedNegated: false }),
  ],
  [
    /^(?:your opponent's active pokémon|the defending pokémon) (?:isn't|is not) a basic pokémon$/,
    () => ({ desc: { kind: 'defenderRuleBox', value: 'basic' }, printedNegated: true }),
  ],
  [
    /^(?:your opponent's active pokémon|the defending pokémon) is a basic pokémon$/,
    () => ({ desc: { kind: 'defenderRuleBox', value: 'basic' }, printedNegated: false }),
  ],
  [
    /^(?:your opponent's active pokémon|the defending pokémon) (?:isn't|is not) a (tera|radiant|mega) pokémon$/,
    (m) => ({ desc: { kind: 'defenderRuleBox', value: m[1] }, printedNegated: true }),
  ],
  [
    /^(?:your opponent's active pokémon|the defending pokémon) is a (tera|radiant|mega) pokémon$/,
    (m) => ({ desc: { kind: 'defenderRuleBox', value: m[1] }, printedNegated: false }),
  ],
  // customhb Eternatus ex Dynamax Cannon, Zacian ex Beheamoth Blade: "has a Rule Box".
  [
    new RegExp(`^${DEFENDER} (?:doesn't|does not) have a rule box$`),
    () => ({ desc: { kind: 'defenderRuleBox', value: 'rulebox' }, printedNegated: true }),
  ],
  [
    new RegExp(`^${DEFENDER} has a rule box$`),
    () => ({ desc: { kind: 'defenderRuleBox', value: 'rulebox' }, printedNegated: false }),
  ],
  // Light Machamp Beatdown: the same two tests in the other order.
  [
    new RegExp(`^${DEFENDER} has (\\w+) in its name or is an? \\{([a-z])\\} pokémon$`),
    (m) => ({
      desc: {
        kind: 'defenderKindOrName',
        values: [`type:${String(ENERGY_LETTER_TYPES[m[2]] || '').toLowerCase()}`],
        nameWord: m[1],
      },
      printedNegated: false,
    }),
  ],
  // Poliwrath Beatdown: "a {D} Pokémon or has Dark in its name".
  [
    new RegExp(`^${DEFENDER} is an? \\{([a-z])\\} pokémon or has (\\w+) in its name$`),
    (m) => ({
      desc: {
        kind: 'defenderKindOrName',
        values: [`type:${String(ENERGY_LETTER_TYPES[m[1]] || '').toLowerCase()}`],
        nameWord: m[2],
      },
      printedNegated: false,
    }),
  ],
  // Any other printed kind list ("an Evolution Pokémon", "a Pokémon-GX or a Pokémon-EX", "a
  // TAG TEAM"); a bare name ("Seviper") names the defender.
  [
    new RegExp(`^${DEFENDER} (is|isn't|is not) (.+)$`),
    (m) => {
      const negated = m[1] !== 'is';
      const values = kindsOf(m[2]);
      if (values) return { desc: { kind: 'defenderRuleBox', values }, printedNegated: negated };
      // A name is one printed word ("Seviper"); anything longer is a state we do not read.
      if (!/^[a-z][\w.'-]*$/.test(m[2]) || NOT_A_NAME.has(m[2])) return null;
      return { desc: { kind: 'defenderName', names: [m[2]] }, printedNegated: negated };
    },
  ],
  [
    /^your opponent has (?:any|an?) (.+?) in play$/,
    (m) => {
      const values = kindsOf(m[1]);
      return values ? { desc: { kind: 'opponentInPlayKind', values }, printedNegated: false } : null;
    },
  ],

  // ── Abilities ──────────────────────────────────────────────────────────────
  [
    new RegExp(`^${DEFENDER} has (an ability|any abilities|any poké-powers or poké-bodies|any poké-bodies or poké-powers|any poké-powers|any poké-bodies)$`),
    (m) => ({ desc: { kind: 'defenderAbility', abilityKinds: abilityKindsOf(m[1]) }, printedNegated: false }),
  ],
  [
    new RegExp(`^${DEFENDER} has no abilities$`),
    () => ({ desc: { kind: 'defenderAbility', abilityKinds: ['ability'] }, printedNegated: true }),
  ],
  [
    /^you don't have any pokémon with (any poké-powers|any poké-bodies|an ability|any abilities) in play$/,
    (m) => ({ desc: { kind: 'ownInPlayAbility', abilityKinds: abilityKindsOf(m[1]) }, printedNegated: true }),
  ],

  // ── Resistance ─────────────────────────────────────────────────────────────
  [
    new RegExp(`^${DEFENDER} has \\{([a-z])\\} resistance$`),
    (m) => ({ desc: { kind: 'defenderResistance', type: ENERGY_LETTER_TYPES[m[1]] }, printedNegated: false }),
  ],
  // Tapu Lele Psyshock (customhb): "If your opponent's Active Pokémon is weak to {P}".
  // Ultra Necrozma GX Photon Geyser (customhb): "is weak to {M} or {P}" — any listed type counts.
  [
    new RegExp(
      `^${DEFENDER} (?:is weak to|has (?:a )?weakness to) (\\{[a-z]\\}(?:(?:,| or|, or) \\{[a-z]\\})*)(?: type)?$`
    ),
    (m) => ({
      desc: { kind: 'defenderWeakness', types: [...m[1].matchAll(/\{([a-z])\}/g)].map((t) => ENERGY_LETTER_TYPES[t[1]]) },
      printedNegated: false,
    }),
  ],
  // Armaldo ex Vortex Chop: "If the Defending Pokémon has any Resistance".
  [
    new RegExp(`^${DEFENDER} has any resistance$`),
    () => ({ desc: { kind: 'defenderResistance', type: null }, printedNegated: false }),
  ],

  // ── What happened this turn ────────────────────────────────────────────────
  [
    /^this pokémon didn't move from (?:the|your) bench to the active spot this turn$/,
    () => ({ desc: { kind: 'movedToActiveThisTurn' }, printedNegated: true }),
  ],
  [
    // Swellow Mach Descent: "If Swellow was on your Bench this turn"; Mega Golisopod ex First
    // Impression: "moved into your Active Spot this turn".
    /^this pokémon (?:moved from (?:the|your) bench to the active spot|moved into (?:the|your) active spot|was on (?:the|your) bench and became your active pokémon|was on (?:the|your) bench) this turn$/,
    () => ({ desc: { kind: 'movedToActiveThisTurn' }, printedNegated: false }),
  ],
  [
    /^this pokémon evolved during this turn$/,
    () => ({ desc: { kind: 'evolvedThisTurn' }, printedNegated: false }),
  ],
  [
    /^this pokémon didn't evolve during this turn$/,
    () => ({ desc: { kind: 'evolvedThisTurn' }, printedNegated: true }),
  ],
  [
    /^this pokémon evolved from (.+?) during this turn$/,
    (m) => {
      const names = splitNames(m[1]);
      return names ? { desc: { kind: 'evolvedThisTurn', fromNames: names }, printedNegated: false } : null;
    },
  ],
  // What a before-damage discard found (Torkoal V "If that card is a {R} Energy card", Flareon
  // "If the discarded card is …", Dracovish V "If you discarded a Pokémon Tool in this way"), or
  // a before-damage draw drew (Mewtwo & Thanos-GX Titan Crush "If it is a {D} Energy").
  [
    /^(?:that card|the discarded card|the drawn card|it) is (not )?(?:an? )?(.+)$/,
    (m) => (discardedPhraseMatcher(m[2]) ? { desc: { kind: 'discardedCardIs', phrase: m[2] }, printedNegated: Boolean(m[1]) } : null),
  ],
  [
    /^you discard(?:ed)? (?:an?|any) (.+?) in this way$/,
    (m) => (discardedPhraseMatcher(m[1]) ? { desc: { kind: 'discardedCardIs', phrase: m[1] }, printedNegated: false } : null),
  ],
  [
    // Horsea [Neo Genesis 62] Fin Slap prints "an attack damaged Horsea during …".
    /^(?:this pokémon was damaged by an attack|an attack damaged this pokémon) during your opponent's last turn$/,
    () => ({ desc: { kind: 'damagedLastOpponentTurn' }, printedNegated: false }),
  ],
  [
    /^this pokémon was healed during this turn$/,
    () => ({ desc: { kind: 'healedThisTurn' }, printedNegated: false }),
  ],
  // Gardevoir ex Swelling Pulse (customhb): "If this Pokémon was healed during your last turn".
  [
    /^this pokémon was healed during your last turn$/,
    () => ({ desc: { kind: 'healedLastOwnTurn' }, printedNegated: false }),
  ],
  // Tapu Fini Shining Currents: "If any of your Water Pokémon were healed during this turn".
  [
    /^any of your (?:\{([a-z])\} )?pokémon were healed during this turn$/,
    (m) => ({
      desc: { kind: 'ownHealedThisTurn', ...(m[1] ? { type: ENERGY_LETTER_TYPES[m[1]] } : {}) },
      printedNegated: false,
    }),
  ],
  // Rillaboom ex Drum Solo: "If Rillaboom is your only Pokémon in play".
  [
    /^this pokémon is your only pokémon in play$/,
    () => ({ desc: { kind: 'ownInPlayCount', op: 'eq', n: 1 }, printedNegated: false }),
  ],
  // Butterfree Bye-Bye Flight: "If your opponent has no Benched Pokémon, this attack does nothing."
  [
    /^your opponent has no benched pokémon$/,
    () => ({ desc: { kind: 'opponentBenchCount', op: 'eq', n: 0 }, printedNegated: false }),
  ],
  // Kommo-o War Cry.
  [
    /^you have (?:less|fewer) pokémon in play than your opponent$/,
    () => ({ desc: { kind: 'inPlayVsOpponent', op: 'lt' }, printedNegated: false }),
  ],
  // Galarian Moltres ex Fiery Wrath: the Pokémon's remaining HP, not its printed HP.
  [
    /^this pokémon has less than (\d+) hp(?: remaining| left)?$/,
    (m) => ({ desc: { kind: 'attackerRemainingHp', op: 'lt', n: Number(m[1]) }, printedNegated: false }),
  ],
  // Alakazam ex Spoon Bend: "If the opponent's Active Pokémon has any {M} Energy attached".
  [
    /^(?:your opponent's active pokémon|the defending pokémon) has any \{([a-z])\}(?: or \{([a-z])\})? energy(?: cards?)? attached(?: to it)?$/,
    // Melmetal ex Fire Punch (customhb): "… has any {M} or {G} Energy attached".
    (m) => ({
      desc: {
        kind: 'defenderEnergyType',
        type: ENERGY_LETTER_TYPES[m[1]],
        ...(m[2] ? { types: [ENERGY_LETTER_TYPES[m[1]], ENERGY_LETTER_TYPES[m[2]]] } : {}),
      },
      printedNegated: false,
    }),
  ],
  [
    /^you attach(?:ed)? an? (?:\{([a-z])\} )?energy card from your hand to this pokémon during this turn$/,
    (m) => ({
      desc: { kind: 'handEnergyAttachedThisTurn', ...(m[1] ? { type: ENERGY_LETTER_TYPES[m[1]] } : {}) },
      printedNegated: false,
    }),
  ],
  [
    /^you played (?:a|any) supporter card from your hand during this turn$/,
    () => ({ desc: { kind: 'supporterPlayedThisTurn' }, printedNegated: false }),
  ],
  [
    /^you played a supporter card that has "(.+?)" in its name from your hand during this turn$/,
    (m) => ({ desc: { kind: 'supporterPlayedThisTurn', nameContains: m[1] }, printedNegated: false }),
  ],
  [
    /^you played (.+?) from your hand during this turn$/,
    (m) => {
      if (/\b(?:card|cards|any|a)\b/.test(m[1])) return null;
      return { desc: { kind: 'supporterPlayedThisTurn', names: [m[1].trim()] }, printedNegated: false };
    },
  ],
  [
    /^this pokémon used (.+?) during your last turn$/,
    (m) => ({ desc: { kind: 'usedAttackLastTurn', attackName: m[1].trim() }, printedNegated: false }),
  ],

  // ── Knock Outs during the opponent's last turn ─────────────────────────────
  [
    /^any of your (?:\{([a-z])\} )?pokémon were knocked out( by damage from (?:an|an opponent's|your opponent's) attacks?)? during (?:your opponent's|their) last turn$/,
    (m) => ({
      desc: {
        kind: 'koLastOpponentTurn',
        ...(m[1] ? { type: ENERGY_LETTER_TYPES[m[1]] } : {}),
        ...(m[2] ? { byAttackDamage: true } : {}),
      },
      printedNegated: false,
    }),
  ],

  // Mega Golisopod ex First Impression: "your Active Pokémon was Knocked Out by damage from an
  // attack during your opponent's last turn".
  [
    /^your active pokémon was knocked out by damage from (?:an|an opponent's|your opponent's) attack during (?:your opponent's|their) last turn$/,
    () => ({ desc: { kind: 'koLastOpponentTurn', byAttackDamage: true, wasActive: true }, printedNegated: false }),
  ],

  // ── Damage counters ────────────────────────────────────────────────────────
  [
    /^this pokémon has no damage counters on it$/,
    () => ({ desc: { kind: 'attackerDamageCounters', op: 'gte', n: 1 }, printedNegated: true }),
  ],
  [
    /^this pokémon (?:already )?has any damage counters on it$/,
    () => ({ desc: { kind: 'attackerDamageCounters', op: 'gte', n: 1 }, printedNegated: false }),
  ],
  [
    /^this pokémon (?:already )?has (?:(\d+) or more|at least (\d+)) damage counters on it$/,
    (m) => ({ desc: { kind: 'attackerDamageCounters', op: 'gte', n: Number(m[1] || m[2]) }, printedNegated: false }),
  ],
  [
    /^this pokémon has (\d+) or fewer damage counters on it$/,
    (m) => ({ desc: { kind: 'attackerDamageCounters', op: 'lte', n: Number(m[1]) }, printedNegated: false }),
  ],
  [
    /^(?:your opponent's active pokémon|the defending pokémon) has no damage counters on it(?: before this attack does damage)?$/,
    () => ({ desc: { kind: 'defenderDamageCounters', op: 'eq', n: 0 }, printedNegated: false }),
  ],
  // Feraligatr Rending Jaws prints "If here are no damage counters on the Defending Pokémon".
  [
    /^t?here are no damage counters on (?:your opponent's active pokémon|the defending pokémon)$/,
    () => ({ desc: { kind: 'defenderDamageCounters', op: 'eq', n: 0 }, printedNegated: false }),
  ],
  [
    /^(?:your opponent's active pokémon|the defending pokémon) (?:already )?has any damage counters on it(?: before this attack does damage)?$/,
    () => ({ desc: { kind: 'defenderDamageCounters', op: 'gte', n: 1 }, printedNegated: false }),
  ],
  [
    /^(?:your opponent's active pokémon|the defending pokémon) (?:already )?has (?:(\d+) or more|at least (\d+)) damage counters on it$/,
    (m) => ({ desc: { kind: 'defenderDamageCounters', op: 'gte', n: Number(m[1] || m[2]) }, printedNegated: false }),
  ],
  [
    /^(?:your opponent's active pokémon|the defending pokémon) has (\d+) or fewer damage counters on it$/,
    (m) => ({ desc: { kind: 'defenderDamageCounters', op: 'lte', n: Number(m[1]) }, printedNegated: false }),
  ],

  // ── Prizes ─────────────────────────────────────────────────────────────────
  // Archeops Undefeated (customcheck-009): "If your opponent has not taken any Prize cards".
  [
    /^your opponent has not taken any prize cards?$/,
    () => ({ desc: { kind: 'opponentPrizesTaken', op: 'eq', n: 0 }, printedNegated: false }),
  ],
  [
    /^your opponent has taken any prize cards?$/,
    () => ({ desc: { kind: 'opponentPrizesTaken', op: 'gt', n: 0 }, printedNegated: false }),
  ],
  [
    /^your opponent doesn't have exactly (\d+) or (\d+) prize cards? remaining$/,
    (m) => ({
      desc: { kind: 'opponentPrizes', op: 'eq', n: [Number(m[1]), Number(m[2])] },
      printedNegated: true,
    }),
  ],
  [
    /^your opponent has exactly (\d+) or (\d+) prize cards? remaining$/,
    (m) => ({
      desc: { kind: 'opponentPrizes', op: 'eq', n: [Number(m[1]), Number(m[2])] },
      printedNegated: false,
    }),
  ],
  [
    // Defense Forme Deoxys Adaptation (customhb-581): "If your opponent has 6 Prize cards, this attack does nothing."
    /^your opponent has (?:(?:exactly|only) )?(\d+) prize cards?(?: remaining| left)?$/,
    (m) => ({ desc: { kind: 'opponentPrizes', op: 'eq', n: Number(m[1]) }, printedNegated: false }),
  ],
  [
    // customhb Celesteela GX Desperation GX prints "has more 3 or less Prize cards remaining" (set.json record customhb-1222).
    /^your opponent has (?:more )?(\d+) or (?:fewer|less) prize cards? (?:remaining|left)$/,
    (m) => ({ desc: { kind: 'opponentPrizes', op: 'lte', n: Number(m[1]) }, printedNegated: false }),
  ],
  [
    /^your opponent has (\d+) or more prize cards? (?:remaining|left)$/,
    (m) => ({ desc: { kind: 'opponentPrizes', op: 'gte', n: Number(m[1]) }, printedNegated: false }),
  ],
  [
    /^you have exactly (\d+), (\d+), or (\d+) prize cards? remaining$/,
    (m) => ({
      desc: { kind: 'ownPrizes', op: 'eq', n: [Number(m[1]), Number(m[2]), Number(m[3])] },
      printedNegated: false,
    }),
  ],
  // customhb Naganadel Turning Point USA: "If you have exactly 3 or 4 Prize cards remaining".
  [
    /^you have exactly (\d+) or (\d+) prize cards? remaining$/,
    (m) => ({
      desc: { kind: 'ownPrizes', op: 'eq', n: [Number(m[1]), Number(m[2])] },
      printedNegated: false,
    }),
  ],
  [
    /^you have (?:exactly|only) (\d+) prize cards? (?:remaining|left)$/,
    (m) => ({ desc: { kind: 'ownPrizes', op: 'eq', n: Number(m[1]) }, printedNegated: false }),
  ],
  // customhb Poipole Last Scene: "If each player has exactly 1 Prize card remaining".
  [
    /^each player has (?:exactly|only) (\d+) prize cards? (?:remaining|left)$/,
    (m) => ({ desc: { kind: 'eachPlayerPrizes', op: 'eq', n: Number(m[1]) }, printedNegated: false }),
  ],
  [
    /^you have more prize cards (?:remaining|left) than your opponent$/,
    () => ({ desc: { kind: 'prizesVsOpponent', op: 'gt' }, printedNegated: false }),
  ],
  [
    /^you have (?:fewer|less) prize cards (?:remaining|left) than your opponent$/,
    () => ({ desc: { kind: 'prizesVsOpponent', op: 'lt' }, printedNegated: false }),
  ],

  // ── Opponent hand ──────────────────────────────────────────────────────────
  [
    /^your opponent has (\d+) or fewer cards? in their hand$/,
    (m) => ({ desc: { kind: 'opponentHandCount', op: 'lte', n: Number(m[1]) }, printedNegated: false }),
  ],
  [
    /^your opponent has (\d+) or more cards? in their hand$/,
    (m) => ({ desc: { kind: 'opponentHandCount', op: 'gte', n: Number(m[1]) }, printedNegated: false }),
  ],

  // ── Attached / discarded Energy ────────────────────────────────────────────
  [
    /^this pokémon has any special energy(?: cards?)? attached(?: to it)?$/,
    () => ({ desc: { kind: 'attackerSpecialEnergy' }, printedNegated: false }),
  ],
  [
    /^this pokémon has no special energy(?: cards?)? attached(?: to it)?$/,
    () => ({ desc: { kind: 'attackerSpecialEnergy' }, printedNegated: true }),
  ],
  [
    /^this pokémon has at least (\d+) extra (?:\{([a-z])\} )?energy attached(?: to it)?(?: \(in addition to this attack's cost\))?$/,
    (m) => ({
      desc: { kind: 'attackerExtraEnergy', n: Number(m[1]), ...(m[2] ? { type: ENERGY_LETTER_TYPES[m[2]] } : {}) },
      printedNegated: false,
    }),
  ],
  [
    /^this pokémon has no (.+?) energy(?: cards?)? attached(?: to it)?$/,
    (m) => ({
      desc: { kind: 'attackerEnergyType', ...energyFromPhrase(m[1]), n: 1 },
      printedNegated: true,
    }),
  ],
  [
    /^this pokémon has (any|an?|at least \d+|\d+ or more) (.+?) energy(?: cards?)? attached(?: to it)?$/,
    (m) => ({
      desc: { kind: 'attackerEnergyType', ...energyFromPhrase(m[2]), n: Number(/\d+/.exec(m[1])?.[0] || 1) },
      printedNegated: false,
    }),
  ],
  [
    /^this pokémon and (?:your opponent's active pokémon|the defending pokémon) have the same (?:amount|number) of energy(?: cards)? attached(?: to them)?$/,
    () => ({ desc: { kind: 'energyVsDefender', op: 'eq' }, printedNegated: false }),
  ],
  // Deoxys / Mew / Metagross Link Blast ("a different amount of Energy"), Alakazam Syncroblast
  // ("don't have the same number of Energy cards").
  [
    /^this pokémon and (?:your opponent's active pokémon|the defending pokémon) (?:have a different (?:amount|number) of energy(?: cards)?|don't have the same (?:amount|number) of energy(?: cards)?) attached(?: to them)?$/,
    () => ({ desc: { kind: 'energyVsDefender', op: 'eq' }, printedNegated: true }),
  ],
  [
    /^this pokémon has (?:less|fewer) energy attached(?: to it)? than (?:your opponent's active pokémon|the defending pokémon)$/,
    () => ({ desc: { kind: 'energyVsDefender', op: 'lt' }, printedNegated: false }),
  ],
  // Light Slowbro [Neo Destiny 51] Splash About: "there are more Energy attached to the Defending
  // Pokémon than to Light Slowbro".
  [
    /^there (?:are|is) more energy attached to (?:your opponent's active pokémon|the defending pokémon) than to this pokémon$/,
    () => ({ desc: { kind: 'energyVsDefender', op: 'lt' }, printedNegated: false }),
  ],
  [
    /^this pokémon has more energy attached(?: to it)? than (?:your opponent's active pokémon|the defending pokémon)$/,
    () => ({ desc: { kind: 'energyVsDefender', op: 'gt' }, printedNegated: false }),
  ],
  [
    /^(?:your opponent's active pokémon|the defending pokémon) has no energy(?: cards?)? attached(?: to it)?$/,
    () => ({ desc: { kind: 'defenderEnergyCount', op: 'eq', n: 0 }, printedNegated: false }),
  ],
  // customhb Tapu Lele GX Tapu's Wrath GX: "If your opponent's Active Pokémon has 4 or more Energy attached".
  [
    /^(?:your opponent's active pokémon|the defending pokémon) has (\d+) or (more|fewer) energy(?: cards?)? attached(?: to it)?$/,
    (m) => ({ desc: { kind: 'defenderEnergyCount', op: m[2] === 'more' ? 'gte' : 'lte', n: Number(m[1]) }, printedNegated: false }),
  ],
  [
    /^you don't have (\d+) or more (basic )?(.+?) energy cards? in your discard pile$/,
    (m) => ({
      desc: discardEnergyDescriptor(m[3], m[2], 'gte', Number(m[1])),
      printedNegated: true,
    }),
  ],
  [
    /^you have fewer than (\d+) (basic )?(.+?) energy cards? in your discard pile$/,
    (m) => ({
      desc: discardEnergyDescriptor(m[3], m[2], 'lt', Number(m[1])),
      printedNegated: false,
    }),
  ],

  // ── Pokémon Tools ──────────────────────────────────────────────────────────
  [
    /^this pokémon has (?:a|any) pokémon tools?(?: cards?)? attached(?: to it)?$/,
    () => ({ desc: { kind: 'attackerToolCount', op: 'gte', n: 1 }, printedNegated: false }),
  ],
  // Porygon2 Machine Burst: "If Porygon2 has a Technical Machine card attached to it".
  [
    /^this pokémon has a technical machine card attached(?: to it)?$/,
    () => ({ desc: { kind: 'attackerTechnicalMachine' }, printedNegated: false }),
  ],
  [
    /^this pokémon has no pokémon tools?(?: cards?)? attached(?: to it)?$/,
    () => ({ desc: { kind: 'attackerToolCount', op: 'gte', n: 1 }, printedNegated: true }),
  ],
  [
    /^(?:your opponent's active pokémon|the defending pokémon) has (?:a|any) pokémon tools?(?: cards?)? attached(?: to it)?$/,
    () => ({ desc: { kind: 'defenderToolCount', op: 'gte', n: 1 }, printedNegated: false }),
  ],

  // ── Stadium ownership ──────────────────────────────────────────────────────
  [/^you have a stadium(?: card)? in play$/, () => ({ desc: { kind: 'stadiumOwner', owner: 'self' }, printedNegated: false })],
  [
    /^your opponent has a stadium(?: card)? in play$/,
    () => ({ desc: { kind: 'stadiumOwner', owner: 'opponent' }, printedNegated: false }),
  ],
  [
    /^(.+?) is in play$/,
    (m) => {
      const names = splitNames(m[1]);
      return names ? { desc: { kind: 'namedCardInPlay', names }, printedNegated: false } : null;
    },
  ],

  // ── HP ─────────────────────────────────────────────────────────────────────
  [
    /^(?:your opponent's active pokémon|the defending pokémon)'s maximum hp is (\d+) or more$/,
    (m) => ({ desc: { kind: 'defenderMaxHp', op: 'gte', n: Number(m[1]) }, printedNegated: false }),
  ],
  [
    /^(?:your opponent's active pokémon|the defending pokémon)'s maximum hp is (\d+) or less$/,
    (m) => ({ desc: { kind: 'defenderMaxHp', op: 'lte', n: Number(m[1]) }, printedNegated: false }),
  ],
  [
    /^(?:your opponent's active pokémon|the defending pokémon) has the same or less remaining hp as this pokémon$/,
    () => ({ desc: { kind: 'defenderRemainingHpVsAttacker', op: 'lte' }, printedNegated: false }),
  ],
  // Sableye Overconfident / Wormadam Leaf Hurricane: "has fewer remaining HP than this Pokémon".
  [
    /^(?:your opponent's active pokémon|the defending pokémon) has (?:fewer|less) remaining hp than this pokémon$/,
    () => ({ desc: { kind: 'defenderRemainingHpVsAttacker', op: 'lt' }, printedNegated: false }),
  ],

  // Luxray ex Me First (customhb): "has a higher Retreat Cost than this Pokémon" (printed cost).
  [
    /^(?:your opponent's active pokémon|the defending pokémon) has a (higher|lower) retreat cost than this pokémon$/,
    (m) => ({ desc: { kind: 'defenderRetreatVsAttacker', op: m[1] === 'higher' ? 'gt' : 'lt' }, printedNegated: false }),
  ],

  // ── Special Energy on the defender ─────────────────────────────────────────
  [
    /^(?:your opponent's active pokémon|the defending pokémon) has any special energy(?: cards?)? attached(?: to it)?$/,
    () => ({ desc: { kind: 'defenderHasSpecialEnergy' }, printedNegated: false }),
  ],
  [
    /^(?:your opponent's active pokémon|the defending pokémon) has no special energy(?: cards?)? attached(?: to it)?$/,
    () => ({ desc: { kind: 'defenderHasSpecialEnergy' }, printedNegated: true }),
  ],
];

/** Printed clause text → `{ desc, printedNegated }`, or null for unread wording. */
function parseClause(raw) {
  const clause = String(raw || '')
    .trim()
    .replace(/^if,?\s+/, '')
    .replace(/^before this pokémon does damage,?\s+/, '')
    .replace(/[.\s]+$/, '')
    .replace(/\s+/g, ' ');
  if (!clause) return null;
  for (const [re, build] of CLAUSES) {
    const m = re.exec(clause);
    const printed = m ? build(m, clause) : null;
    // A row that matches but cannot read its phrase (an unknown name or kind) falls through.
    if (printed) return printed;
  }
  // "<clause>, or if <clause>" (Mega Golisopod ex First Impression): either side opens the gate.
  const either = /^(.+?), or (?:if )?(.+)$/.exec(clause);
  if (either) {
    const sides = [parseClause(either[1]), parseClause(either[2])];
    if (sides.every(Boolean)) {
      const of = sides.map((side) => ({ ...side.desc, negated: side.printedNegated }));
      return { desc: { kind: 'anyOf', of }, printedNegated: false };
    }
  }
  return null;
}

/**
 * A bare "if <clause>" condition (design 036 A10: "If X, this attack does 30 more damage, and
 * the Defending Pokémon is now Confused") as a descriptor that holds when the clause is TRUE.
 * @param {string} clause Normalized clause text, with or without the leading "if"
 * @returns {object|null}
 */
export function parseConditionClause(clause) {
  const printed = parseClause(clause);
  return printed ? { ...printed.desc, negated: printed.printedNegated } : null;
}

const DOES_NOTHING = /^(?:if )?(.+?),?\s*this attack does nothing\.?$/;
// "You can use this attack only if <clause>." Unlike a "does nothing" gate the printed
// polarity is already the state the attack proceeds in, so `negated` keeps it as parsed.
// Only clauses the CLAUSES table knows produce a gate (Beedrill Destiny Stinger's damage
// counters today); the other 28 use-only-if wordings stay ungated until added there.
// customhb Ninetales 27 Tails prints "You may only use this attack if …".
const USE_ONLY_IF = /^you (?:can use this attack only if|may only use this attack if) (.+)$/;
// "Discard a Stadium in play. If you can't, this attack does nothing." — the printed cost the
// attack's condition names. Read as one gate: the attack proceeds only with a Stadium to discard.
const DISCARD_STADIUM_GATE = /discard a stadium in play\. if you can't, this attack does nothing/;

/**
 * @param {string} text Printed attack effect text
 * @param {{ selfName?: string }} [options] The attacker's printed name
 * @returns {object|null} Descriptor of the state the attack proceeds in, or null for no gate
 */
export function parseAttackCondition(text, { selfName = '' } = {}) {
  const normalized = normalizeAttackText(text, selfName);
  if (!normalized) return null;
  if (DISCARD_STADIUM_GATE.test(normalized)) {
    return { kind: 'noStadium', negated: true };
  }
  for (const sentence of normalized.split(/(?<=\.)\s+/)) {
    const trimmed = sentence.trim();
    const useOnly = USE_ONLY_IF.exec(trimmed);
    if (useOnly) {
      const printed = parseClause(useOnly[1]);
      if (!printed) continue;
      return { ...printed.desc, negated: printed.printedNegated };
    }
    const m = DOES_NOTHING.exec(trimmed);
    if (!m) continue;
    const printed = parseClause(m[1]);
    if (!printed) continue;
    // The gate holds when the printed clause is FALSE, so its `negated` flag is the inverse of
    // the clause's own polarity.
    return { ...printed.desc, negated: !printed.printedNegated };
  }
  return null;
}

/**
 * Only the "You can use this attack only if …" gate of an attack's text, or null. A copy attack
 * cannot choose an attack whose use gate fails (Mimed Games ruling, 2024-02-01); a "does
 * nothing" gate stays the copied attack's own business (design 049 O6).
 * @param {string} text Printed attack effect text
 * @param {{ selfName?: string }} [options] The copier's printed name
 * @returns {object|null}
 */
export function parseAttackUseGate(text, { selfName = '' } = {}) {
  const normalized = normalizeAttackText(text, selfName);
  if (!normalized) return null;
  for (const sentence of normalized.split(/(?<=\.)\s+/)) {
    const useOnly = USE_ONLY_IF.exec(sentence.trim());
    if (!useOnly) continue;
    const printed = parseClause(useOnly[1]);
    if (printed) return { ...printed.desc, negated: printed.printedNegated };
  }
  return null;
}

const CMP = {
  eq: (a, b) => a === b,
  neq: (a, b) => a !== b,
  lte: (a, b) => a <= b,
  gte: (a, b) => a >= b,
  lt: (a, b) => a < b,
  gt: (a, b) => a > b,
};

const num = (value) => (Number.isFinite(Number(value)) ? Number(value) : 0);
const list = (value) => (Array.isArray(value) ? value : []);

function compare(value, op, n) {
  const fn = CMP[op];
  if (!fn) return false;
  return Array.isArray(n) ? n.some((target) => fn(value, target)) : fn(value, n);
}

function damageCounters(damage) {
  return Math.max(0, Math.floor(num(damage) / 10));
}

// The board stores the Darkness type as 'Dark' or 'Darkness'.
const canonicalType = (t) => (String(t).toLowerCase() === 'dark' ? 'darkness' : String(t).toLowerCase());
const sameType = (a, b) => canonicalType(a) === canonicalType(b);

function benchCount(ctx, cond) {
  const names = list(ctx.benchNames);
  const types = list(ctx.benchTypes);
  if (!cond.type) return names.length;
  const wanted = String(cond.type).toLowerCase();
  return types.filter((entry) => list(entry).some((t) => String(t).toLowerCase() === wanted)).length;
}

function energyCheck(cond, ctx) {
  const wanted = cond.type || cond.name;
  if (!wanted) return false;
  const word = String(wanted).toLowerCase();
  // A Holon Research Tower unit is a dual token ("Lightning|Fighting"): it provides either type.
  const typeMatches = (token) =>
    String(token)
      .toLowerCase()
      .split('|')
      .some((part) => part === word);
  const count = KNOWN_TYPES.has(word)
    ? list(ctx.attackerEnergyTypes).filter(typeMatches).length
    : list(ctx.attackerEnergyNames).filter((n) => nameMatches(n, wanted)).length;
  return count >= num(cond.n || 1);
}

function discardEnergyCount(ctx, cond) {
  return list(ctx.ownDiscardEnergy).filter((entry) => {
    if (cond.basic && entry?.basic !== true) return false;
    if (cond.type && String(entry?.type || '').toLowerCase() !== String(cond.type).toLowerCase()) return false;
    if (cond.name && !nameMatches(entry?.name, cond.name)) return false;
    return true;
  }).length;
}

const RULE_BOX_FLAGS = {
  basic: (ctx) => ctx.defenderIsBasic,
  ex: (ctx) => ctx.defenderIsEx,
  tera: (ctx) => ctx.defenderIsTera,
  radiant: (ctx) => ctx.defenderIsRadiant,
  mega: (ctx) => ctx.defenderIsMega,
};

/** A flag the caller set wins (unit tests set them alone); else the defender's kind list. */
function defenderIsKind(ctx, value) {
  const flag = RULE_BOX_FLAGS[value]?.(ctx);
  if (typeof flag === 'boolean') return flag;
  return list(ctx.defenderKinds).includes(value);
}

const COST_LETTERS = { g: 'grass', r: 'fire', w: 'water', l: 'lightning', p: 'psychic', f: 'fighting', d: 'darkness', m: 'metal', y: 'fairy', n: 'dragon', c: 'colorless' };

/** A printed cost symbol ("Fire", "{R}", "R") → lowercase type word. */
function costType(symbol) {
  const raw = String(symbol || '').replace(/[{}]/g, '').trim().toLowerCase();
  const word = COST_LETTERS[raw] || raw;
  return word === 'dark' ? 'darkness' : word;
}

/**
 * Energy attached beyond the attack's printed cost (App. "extra Energy"): of `type` when
 * printed ("2 extra {W} Energy" counts Water beyond the cost's Water symbols), else in total.
 */
function extraEnergyCount(ctx, type) {
  const units = list(ctx.attackerEnergyUnits).map((unit) => String(unit).toLowerCase());
  const cost = list(ctx.attackCost).map((symbol) => String(symbol || '').split('|').map(costType));
  if (!type) return units.length - cost.length;
  const wanted = costType(type);
  const provides = (unit) => unit.split('|').map(costType).includes(wanted);
  const plain = cost.filter((symbol) => symbol.length === 1 && symbol[0] === wanted).length;
  // A hybrid symbol ("Fire|Water") spends the counted type only when no other Energy can pay it.
  const pool = units.map((unit) => (unit === 'wildcard' ? '*' : unit.split('|').map(costType)));
  const coloured = cost.filter((symbol) => !(symbol.length === 1 && symbol[0] === 'colorless'));
  return units.filter(provides).length - plain - hybridsPaidByType(wanted, pool, coloured);
}

const CHECKS = {
  optionalCostPaid: (cond, ctx) => ctx.optionalCostPaid === true,
  defenderStatus: (cond, ctx) => (cond.statuses || [cond.status]).some((status) => list(ctx.defenderConditions).includes(status)),
  attackerStatus: (cond, ctx) => (cond.statuses || [cond.status]).some((status) => list(ctx.attackerConditions).includes(status)),
  benchHasType: (cond, ctx) =>
    cond.type
      ? list(ctx.benchTypes).some((types) => list(types).some((t) => sameType(t, cond.type)))
      : list(ctx.benchNames).length > 0,
  opponentGxUsed: (cond, ctx) => ctx.opponentGxUsed === true,
  ownGxUsed: (cond, ctx) => ctx.ownGxUsed === true,
  opponentInPlayEnergyType: (cond, ctx) =>
    list(ctx.opponentInPlayEnergyUnits).some((unit) =>
      String(unit)
        .split('|')
        .some((part) => sameType(part, cond.type))
    ),
  ownDeckCount: (cond, ctx) => compare(num(ctx.ownDeckCount), cond.op, cond.n),
  ownUsedAttackLastTurn: (cond, ctx) =>
    Boolean(ctx.ownLastTurnAttack) &&
    String(ctx.ownLastTurnAttack.name).toLowerCase() === String(cond.attackName).toLowerCase() &&
    (!cond.attackerName || nameMatches(ctx.ownLastTurnAttack.attackerName, cond.attackerName)),
  sameNameInPlay: (cond, ctx) =>
    list(ctx.opponentInPlayNames).some((theirs) =>
      list(ctx.ownInPlayNames).some((ours) => String(ours).trim().toLowerCase() === String(theirs).trim().toLowerCase())
    ),
  lostZoneEnergyType: (cond, ctx) => list(ctx.ownLostZoneEnergyTypes).some((t) => sameType(t, cond.type)),
  goingSecondFirstTurn: (cond, ctx) => ctx.goingSecondFirstTurn === true,
  pleaRefused: (cond, ctx) => ctx.pleaRefused === true,
  attackerToolNamed: (cond, ctx) =>
    list(ctx.attackerAttachedCards).some(
      (card) => card.tool && String(card.name).toLowerCase().includes(String(cond.nameContains).toLowerCase())
    ),
  opponentHandHas: (cond, ctx) =>
    num(cond.what === 'pokemon' ? ctx.opponentHandPokemonCount : ctx.opponentHandEnergyCount) > 0,
  noStadium: (cond, ctx) => !ctx.stadiumInPlay,
  handCount: (cond, ctx) => compare(num(ctx.ownHandCount), cond.op, cond.n),
  lostZoneCount: (cond, ctx) => compare(list(ctx.ownLostZoneCards).length, cond.op, cond.n),
  handCountVsOpponent: (cond, ctx) => compare(num(ctx.ownHandCount), cond.op, num(ctx.opponentHandCount)),
  sameHandCountAsOpponent: (cond, ctx) => num(ctx.ownHandCount) === num(ctx.opponentHandCount),
  benchCount: (cond, ctx) => compare(benchCount(ctx, cond), cond.op, cond.n),
  benchHasStage: (cond, ctx) =>
    list(ctx.benchStages).some(
      (stage, i) =>
        stage === cond.stage &&
        (!cond.type || list(list(ctx.benchTypes)[i]).some((t) => sameType(t, cond.type)))
    ),
  benchHasName: (cond, ctx) => list(cond.names).every((name) => list(ctx.benchNames).some((actual) => nameMatches(actual, name))),
  inPlayNameCount: (cond, ctx) => {
    const wanted = cond.self ? ctx.attackerName : cond.name;
    return list(ctx.ownInPlayNames).filter((actual) => nameMatches(actual, wanted)).length >= num(cond.n);
  },
  inPlayHasName: (cond, ctx) => list(cond.names).every((name) => list(ctx.ownInPlayNames).some((actual) => nameMatches(actual, name))),
  opponentPrizes: (cond, ctx) => compare(num(ctx.opponentPrizes), cond.op, cond.n),
  opponentPrizesTaken: (cond, ctx) =>
    compare(prizesTakenOf(ctx.opponentPrizesTaken, ctx.opponentPrizes, ctx.opponentDeckFormat), cond.op, cond.n),
  ownPrizes: (cond, ctx) => compare(num(ctx.ownPrizes), cond.op, cond.n),
  eachPlayerPrizes: (cond, ctx) =>
    compare(num(ctx.ownPrizes), cond.op, cond.n) && compare(num(ctx.opponentPrizes), cond.op, cond.n),
  opponentHandCount: (cond, ctx) => compare(num(ctx.opponentHandCount), cond.op, cond.n),
  attackerEnergyType: (cond, ctx) => energyCheck(cond, ctx),
  discardEnergyCount: (cond, ctx) => compare(discardEnergyCount(ctx, cond), cond.op, cond.n),
  attackerDamageCounters: (cond, ctx) => compare(damageCounters(ctx.attackerDamage), cond.op, cond.n),
  defenderDamageCounters: (cond, ctx) => compare(damageCounters(ctx.defenderDamage), cond.op, cond.n),
  defenderRuleBox: (cond, ctx) => (cond.values || [cond.value]).some((value) => defenderIsKind(ctx, value)),
  movedToActiveThisTurn: (cond, ctx) => ctx.attackerMovedToActiveThisTurn === true,
  evolvedThisTurn: (cond, ctx) =>
    ctx.attackerEvolvedThisTurn === true &&
    (!cond.fromNames ||
      cond.fromNames.every((name) => list(ctx.attackerStackNames).some((actual) => nameMatches(actual, name)))),
  defenderMaxHp: (cond, ctx) => compare(num(ctx.defenderMaxHp), cond.op, cond.n),
  defenderRemainingHpVsAttacker: (cond, ctx) =>
    compare(num(ctx.defenderRemainingHp), cond.op, num(ctx.attackerRemainingHp)),
  defenderRetreatVsAttacker: (cond, ctx) => compare(num(ctx.retreatCostColorless), cond.op, num(ctx.attackerRetreatCost)),
  defenderHasSpecialEnergy: (cond, ctx) => num(ctx.defenderSpecialEnergyCount) > 0,
  defenderAnyStatus: (cond, ctx) => list(ctx.defenderConditions).length > 0,
  attackerAnyStatus: (cond, ctx) => list(ctx.attackerConditions).length > 0,
  defenderKindOrName: (cond, ctx) =>
    cond.values.some((value) => defenderIsKind(ctx, value)) ||
    new RegExp(`\\b${escapeRegExp(String(cond.nameWord || ''))}\\b`, 'i').test(String(ctx.defenderName || '')),
  defenderName: (cond, ctx) => list(cond.names).some((name) => nameMatches(ctx.defenderName, name)),
  opponentInPlayKind: (cond, ctx) =>
    list(ctx.opponentInPlayKinds).some((kinds) => cond.values.some((value) => list(kinds).includes(value))),
  defenderAbility: (cond, ctx) => list(ctx.defenderAbilityKinds).some((kind) => list(cond.abilityKinds).includes(kind)),
  ownInPlayAbility: (cond, ctx) =>
    list(ctx.ownInPlayAbilityKinds).some((kinds) => list(kinds).some((kind) => list(cond.abilityKinds).includes(kind))),
  defenderResistance: (cond, ctx) =>
    list(ctx.defenderResistanceTypes).some(
      (type) => cond.type == null || String(type).toLowerCase() === String(cond.type).toLowerCase()
    ),
  defenderWeakness: (cond, ctx) =>
    list(ctx.defenderWeaknessTypes).some((type) =>
      cond.types.some((wanted) => String(type).toLowerCase() === String(wanted).toLowerCase())
    ),
  healedThisTurn: (cond, ctx) => ctx.attackerHealedThisTurn === true,
  healedLastOwnTurn: (cond, ctx) => ctx.attackerHealedLastOwnTurn === true,
  ownHealedThisTurn: (cond, ctx) =>
    list(ctx.ownHealedTypesThisTurn).some(
      (types) => !cond.type || list(types).some((t) => sameType(t, cond.type))
    ),
  opponentBenchCount: (cond, ctx) => compare(num(ctx.opponentBenchCount), cond.op, cond.n),
  ownInPlayCount: (cond, ctx) => compare(num(ctx.ownPokemonInPlayCount), cond.op, cond.n),
  inPlayVsOpponent: (cond, ctx) =>
    compare(num(ctx.ownPokemonInPlayCount), cond.op, list(ctx.opponentPokemon).length),
  attackerRemainingHp: (cond, ctx) => compare(num(ctx.attackerRemainingHp), cond.op, cond.n),
  defenderEnergyType: (cond, ctx) =>
    list(ctx.defenderEnergyUnits).some((unit) =>
      String(unit)
        .toLowerCase()
        .split('|')
        .some((part) => (cond.types || [cond.type]).some((type) => sameType(part, type)))
    ),
  damagedLastOpponentTurn: (cond, ctx) => num(ctx.attackerDamageTakenLastTurn) > 0,
  discardedCardIs: (cond, ctx) => {
    const matches = discardedPhraseMatcher(cond.phrase);
    return Boolean(matches) && list(ctx.discardedForDamage).some(matches);
  },
  handEnergyAttachedThisTurn: (cond, ctx) => {
    const types = list(ctx.attackerHandEnergyTypesThisTurn);
    if (!cond.type) return types.length > 0;
    return types.some((type) => String(type).toLowerCase() === String(cond.type).toLowerCase());
  },
  supporterPlayedThisTurn: (cond, ctx) => {
    const names = list(ctx.supporterNamesThisTurn);
    if (cond.names) return cond.names.some((wanted) => names.some((actual) => nameMatches(actual, wanted)));
    if (cond.nameContains) {
      const word = String(cond.nameContains).toLowerCase();
      return names.some((actual) => String(actual).toLowerCase().includes(word));
    }
    return ctx.supporterPlayedThisTurn === true || names.length > 0;
  },
  usedAttackLastTurn: (cond, ctx) =>
    String(ctx.attackerLastTurnAttackName || '').toLowerCase() === String(cond.attackName).toLowerCase(),
  anyOf: (cond, ctx) => list(cond.of).some((sub) => attackConditionMet(sub, ctx)),
  koLastOpponentTurn: (cond, ctx) =>
    list(ctx.koLastOpponentTurnVictims).some(
      (victim) =>
        (!cond.byAttackDamage || victim?.byAttackDamage === true) &&
        (!cond.wasActive || victim?.wasActive === true) &&
        (!cond.type || list(victim?.types).some((t) => String(t).toLowerCase() === String(cond.type).toLowerCase()))
    ),
  handPokemonCount: (cond, ctx) => compare(num(ctx.ownHandPokemonCount), cond.op, cond.n),
  benchVsOpponent: (cond, ctx) => compare(list(ctx.benchNames).length, cond.op, num(ctx.opponentBenchCount)),
  damagedBench: (cond, ctx) =>
    list(ctx.benchDamaged).some(
      (damaged, i) =>
        damaged === true &&
        (!cond.type ||
          list(list(ctx.benchTypes)[i]).some((t) => String(t).toLowerCase() === String(cond.type).toLowerCase()))
    ),
  discardHasName: (cond, ctx) =>
    list(cond.names).every((name) => list(ctx.ownDiscardNames).some((actual) => nameMatches(actual, name))),
  stackHasName: (cond, ctx) =>
    list(cond.names).every((name) => list(ctx.attackerStackNames).some((actual) => nameMatches(actual, name))),
  prizesVsOpponent: (cond, ctx) => compare(num(ctx.ownPrizes), cond.op, num(ctx.opponentPrizes)),
  attackerSpecialEnergy: (cond, ctx) => num(ctx.specialEnergyOnSelfCount) > 0,
  attackerExtraEnergy: (cond, ctx) => extraEnergyCount(ctx, cond.type) >= num(cond.n),
  energyVsDefender: (cond, ctx) => compare(num(ctx.energyCount), cond.op, num(ctx.opponentEnergyCount)),
  defenderEnergyCount: (cond, ctx) => compare(num(ctx.opponentEnergyCount), cond.op, cond.n),
  attackerToolCount: (cond, ctx) => compare(num(ctx.attackerToolCount), cond.op, cond.n),
  attackerTechnicalMachine: (cond, ctx) =>
    Array.isArray(ctx.attackerAttachedCards)
      ? ctx.attackerAttachedCards.some((c) => /technical machine/i.test(String(c?.name || '')))
      : null,
  defenderToolCount: (cond, ctx) => compare(num(ctx.defenderToolCount), cond.op, cond.n),
  stadiumOwner: (cond, ctx) => ctx.stadiumOwner === cond.owner,
  namedCardInPlay: (cond, ctx) =>
    list(cond.names).every((name) =>
      [ctx.stadiumName, ...list(ctx.allInPlayNames)].some((actual) => nameMatches(actual, name))
    ),
};

// A condition about the defender is skipped (attack proceeds) when there is no defender: an
// effect-only attack against an empty board must not fizzle on a missing read.
const DEFENDER_KINDS = new Set([
  'defenderStatus',
  'defenderDamageCounters',
  'defenderRuleBox',
  'defenderMaxHp',
  'defenderRemainingHpVsAttacker',
  'defenderRetreatVsAttacker',
  'defenderHasSpecialEnergy',
  'defenderAnyStatus',
  'defenderKindOrName',
  'defenderName',
  'defenderAbility',
  'defenderResistance',
  'defenderWeakness',
  'energyVsDefender',
  'defenderEnergyCount',
  'defenderEnergyType',
  'defenderToolCount',
]);

/**
 * @param {object|null} cond Descriptor from `parseAttackCondition`
 * @param {object} ctx Extended `buildServerAttackContext` output
 * @returns {boolean} Whether the attack proceeds
 */
export function attackConditionMet(cond, ctx = {}) {
  if (!cond || !cond.kind) return true;
  const check = CHECKS[cond.kind];
  // Unknown kinds fail open (the attack proceeds): a parser we did not write must not silently
  // delete an attack.
  if (!check) return true;
  if (!ctx.defenderPresent && DEFENDER_KINDS.has(cond.kind)) return true;
  const base = Boolean(check(cond, ctx));
  return cond.negated ? !base : base;
}
