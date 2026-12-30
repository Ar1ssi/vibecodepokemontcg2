// Piece B of Gap #1 (taxonomy Section D): a pure damage-expression parser.
//
// It reads an attack's printed `text` (the real input — `ensureCardData`
// stores `{ name, cost[], damage, text }` per attack) and computes the
// *effective base damage number*, i.e. the value that belongs in
// `attack.damage` when the existing, already-tested
// `computeAttackDamage()` (attack-engine.mjs) applies weakness/resistance.
//
// Pure + DOM-free + no state mutation: it never touches rulesState, never
// flips coins, never applies damage. Coin outcomes are supplied by the
// caller via `ctx.coin`. This is the "announce-only doctrine" in parser
// form: execution/wiring (Pieces C/D) is a separate, user-confirmed step.
//
// Shape contract:
//   parseAttackDamage(attack, attacker, defender, ctx) →
//     { base, total, components[], notes[], bench, heal, selfDamage, resolved }
//   - `base`      : printed damage number (attack.damage, default 0)
//   - `total`     : effective base damage AFTER text scaling (BEFORE
//                   weakness/resistance — feed it to computeAttackDamage)
//   - `components`: which scaling pieces fired (DAMAGE_COMPONENTS values)
//   - `notes`     : human-readable caveats (unresolved conditions, coin
//                   not yet flipped, …)
//   - `bench`     : bonus damage available against a benched Pokémon (0 = none)
//   - `heal`      : damage counters removed (0 = none)
//   - `selfDamage`: damage the attack deals to itself (e.g. coin tails)
//   - `selfDamageUnlessKo`: recoil dealt only when the Defending Pokémon is not Knocked Out
//   - `resolved`  : true when `total` is final (no pending coin/condition)
//
// ctx (all optional, defaulted):
//   { energyCount, opponentPrizes, turnCount,
//     attackerHp, defenderHp, coin: 'heads'|'tails',
//     defenderDamage /* damage counters on the defender; leave undefined
//                         when unknown — enables "is damaged" */,
//     attackerDamage /* damage counters on the attacker (this Pokémon) */ }

import { parseSearchDeckParams } from './trainer-effects.mjs';
import { isBasicPokemon } from '../cards.mjs';
import { isExCard, isGxCard, isMegaCard } from './card-classify.mjs';
import { parseEachFilter } from './each-filter.mjs';
import { TYPE_LETTER } from './tool-combat.mjs';
import { parseConditionClause, attackConditionMet } from './attack-conditions.mjs';
import { normalizeAttackText, replaceSelfName, symbolizeTypeWords } from './attack-text.mjs';
import { optionalCostBonusClause } from './optional-cost-bonus.mjs';
import { countUnit, normalizeUnit, scalingCap } from './scaling-count.mjs';

// Scalings that count what an optional "You may discard …" cost paid.
const COST_SCALING_COMPONENTS = new Set([
  'per-energy-discarded',
  'per-milled',
  'per-hand-discarded',
  'per-revealed',
]);

export const DAMAGE_COMPONENTS = [
  'per-energy',
  'per-each',
  'per-prize',
  'per-turn',
  'per-hp',
  'extra-by-type',
  'conditional',
  'coin',
  'per-heads',
  'bench',
  'heal',
  'self-damage',
];

// Normalize curly quotes so card text matches our patterns.
const lower = (v) =>
  String(v ?? '')
    .toLowerCase()
    .replace(/[\u2018\u2019]/g, "'");

const HALF_REMAINING_HP =
  /^does damage (?:to (?:the defending|your opponent's active) pok[\u00e9e]mon )?equal to half (?:of )?(?:the defending|your opponent's active) pok[\u00e9e]mon's remaining hp \(rounded (up|down) to the nearest 10\)/;

// Recognized types for "if the Defending Pokémon is a [type] Pokémon" checks.
export const TYPES = [
  'grass',
  'fire',
  'water',
  'lightning',
  'psychic',
  'fighting',
  'dark',
  'metal',
  'fairy',
  'dragon',
];

// First number in `text` matching `re` (pattern must have one capture group).
function amount(text, re) {
  const m = text.match(re);
  return m ? parseInt(m[1], 10) || 0 : 0;
}

/**
 * Tiered coin bonuses → Map(heads → bonus), or null. Reads "If 1 of them is heads" / "If you
 * get 2 heads" / "If all (both) of them are heads" sentences after a "Flip N coins".
 */
function coinTierBonuses(text) {
  const flips = /flip (\d+) coins/.exec(text);
  if (!flips) return null;
  const tiers = new Map();
  // Seaking [Neo Revelation 37] Horn Swipe prints "If both are heads, …".
  const re =
    /if (?:(\d+|all|both) of them (?:is|are) heads|(both) are heads|you get (\d+) heads), this attack does (?:\d+ damage plus )?(\d+) more damage/g;
  for (const m of text.matchAll(re)) {
    const word = m[1] ?? m[2] ?? m[3];
    const heads = word === 'all' || word === 'both' ? Number(flips[1]) : Number(word);
    tiers.set(heads, Number(m[4]));
  }
  // Scyther [Neo Discovery 46] Fury Cutter: "… 10 more damage if exactly 1 is heads, or 20 more
  // damage if exactly 2 are heads, … or 80 more damage if all 4 are heads."
  for (const m of text.matchAll(/(\d+) more damage if (?:exactly (\d+) (?:is|are)|all (?:\d+ )?are) heads/g)) {
    tiers.set(m[2] ? Number(m[2]) : Number(flips[1]), Number(m[1]));
  }
  return tiers.size > 0 ? tiers : null;
}

/** A "for each <unit>" count from the shared counter, for a server-built ctx only. */
function serverCount(unit, ctx, attacker) {
  if (!Array.isArray(ctx?.benchNames)) return null;
  return countUnit(normalizeUnit(unit, attacker?.name), ctx);
}

/**
 * The whole-attack condition vocabulary (attack-conditions.mjs) read against a server-built
 * ctx (buildServerAttackContext: `benchNames` marks it). One vocabulary for "does nothing"
 * gates and "N more damage" bonuses. null = unread wording or no server ctx.
 */
function sharedCondition(cond, ctx, attacker) {
  if (!Array.isArray(ctx?.benchNames)) return null;
  const desc = parseConditionClause(normalizeAttackText(cond, attacker?.name));
  if (!desc) return null;
  return attackConditionMet(desc, ctx);
}

// Evaluate a single printed "if …" condition against the available card data.
// `cond` is the lowercased condition clause (text between "if" and the
// "…more damage" clause). Returns true/false when determinable, or null when
// the condition depends on something not present in card data (e.g. "you
// have an Energy attached…") — the caller keeps an honest unresolved note.
function evalCondition(cond, defender, ctx, attacker = {}) {
  // "You may <cost>. If you do [and if …], …" — the reducer settled the offer before damage.
  const optional = /^you do(?: and if (.+))?$/.exec(cond.trim());
  if (optional && typeof ctx?.optionalCostPaid === 'boolean') {
    if (!ctx.optionalCostPaid) return false;
    return optional[1] ? evalCondition(optional[1], defender, ctx, attacker) : true;
  }
  // "You may discard … / Choose … and attach them … If you do, …" where the damage already
  // counts what was paid (discard-to-scale, hand discard, attach): paid when anything moved.
  if (optional && !optional[1]) {
    const paid = [ctx?.energyDiscarded, ctx?.handDiscarded, ctx?.attachedForDamage].find(
      (value) => typeof value === 'number' && value > 0
    );
    if (paid !== undefined) return true;
    if (
      typeof ctx?.energyDiscarded === 'number' ||
      typeof ctx?.handDiscarded === 'number' ||
      typeof ctx?.attachedForDamage === 'number'
    ) {
      return false;
    }
  }
  const shared = sharedCondition(cond, ctx, attacker);
  if (shared !== null) return shared;
  // Design 036 A11: the hand cards the attack's own before-damage discard took
  // (ctx.handDiscarded, set by the reducer only for such attacks).
  if (ctx.handDiscarded !== undefined) {
    const clause = cond.trim();
    if (/^you (?:do|discarded any cards in this way)$/.test(clause)) return ctx.handDiscarded > 0;
    const atLeast = clause.match(/^you discarded (\d+) or more cards in this way$/);
    if (atLeast) return ctx.handDiscarded >= Number(atLeast[1]);
  }
  // "If there is any Stadium card in play" / "If a Stadium is in play" (Gaia Volcano family).
  // ctx.stadiumInPlay is a buildServerAttackContext read; without it stay unresolved.
  if (/^(?:there is (?:a|any) stadium card in play|a stadium is in play)$/.test(cond)) {
    return typeof ctx?.stadiumInPlay === 'boolean' ? ctx.stadiumInPlay : null;
  }
  const hp = Number(defender?.hp) || 0;
  const hpMore = cond.match(/(\d+) hp or more/);
  if (hpMore) {
    if (hp <= 0) return null; // HP unknown — can't decide
    return hp >= parseInt(hpMore[1], 10);
  }
  const hpLess = cond.match(/(\d+) hp or less/);
  if (hpLess) {
    if (hp <= 0) return null;
    return hp <= parseInt(hpLess[1], 10);
  }
  const stage = cond.match(/\bstage (1|2)\b/);
  if (stage) {
    const defenderStage = String(defender?.stage ?? '').toLowerCase();
    if (!defenderStage) return null;
    return defenderStage.includes(`stage ${stage[1]}`);
  }
  if (/is damaged/.test(cond)) {
    const dmg = ctx?.defenderDamage;
    if (typeof dmg !== 'number') return null;
    return dmg > 0;
  }
  if (/\bex pok[ée]mon/.test(cond)) {
    if (typeof defender?.ex === 'boolean') return defender.ex;
    const name = String(defender?.name ?? '').toLowerCase();
    if (name) return / ex$/.test(name);
    return null;
  }
  if (/is a basic pok[ée]mon/.test(cond)) return defender?.basic !== false;
  if (/^this pok[ée]mon has any damage counters on it$/.test(cond)) {
    const counters = ctx?.attackerDamageCounters;
    return typeof counters === 'number' ? counters > 0 : null;
  }
  if (
    /^(?:your opponent's active pok[ée]mon|the defending pok[ée]mon) (?:already )?has any damage counters on it$/.test(
      cond
    )
  ) {
    const dmg = ctx?.defenderDamage;
    return typeof dmg === 'number' ? dmg > 0 : null;
  }
  if (/^your benched pok[ée]mon have any damage counters on them$/.test(cond)) {
    const damaged = ctx?.damagedBenchCount;
    return typeof damaged === 'number' ? damaged > 0 : null;
  }
  if (/^you have the same number of cards in your hand as your opponent$/.test(cond)) {
    return typeof ctx?.ownHandCount === 'number' && typeof ctx?.opponentHandCount === 'number'
      ? ctx.ownHandCount === ctx.opponentHandCount
      : null;
  }
  return null;
}

// Printed Energy-symbol letter → lowercase type name used by ctx lists. The board stores the
// Darkness type as 'Dark'/'dark'; 'darkness' appears in some card data, so compare both.
const SYMBOL_TO_TYPE = {
  g: 'grass',
  r: 'fire',
  w: 'water',
  l: 'lightning',
  p: 'psychic',
  f: 'fighting',
  d: 'dark',
  m: 'metal',
  y: 'fairy',
  n: 'dragon',
  c: 'colorless',
};

const sameEnergyType = (a, b) =>
  a === b || (a === 'darkness' && b === 'dark') || (a === 'dark' && b === 'darkness');

// "this Pokémon" scopes must not swallow compound clauses ("…this Pokémon and the Defending
// Pokémon"), which stay unresolved rather than guessing the attacker's count.
const THIS_ONLY = `this pok[ée]mon(?!\\s+(?:and|or)\\b)`;

/**
 * Count + label for a "times the amount of <unit>" scaling clause, or null when the context
 * cannot supply the count (the caller keeps an unresolved note). Pure.
 */
function amountScale(unit, ctx) {
  const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  const typedBasic = unit.match(
    /basic \{([a-z])\} and basic \{([a-z])\} energy attached to your pok[ée]mon/
  );
  if (typedBasic) {
    if (!Array.isArray(ctx.ownBasicEnergyTypes)) return null;
    const wanted = typedBasic.slice(1).map((letter) => SYMBOL_TO_TYPE[letter]);
    return {
      count: ctx.ownBasicEnergyTypes.filter((t) => wanted.some((w) => sameEnergyType(t, w))).length,
      label: 'basic printed Energy on your Pokémon',
    };
  }
  const typed = unit.match(
    new RegExp(`\\{([a-z])\\} energy attached to (${THIS_ONLY}|(?:all of )?your pok[ée]mon)`)
  );
  if (typed) {
    const type = SYMBOL_TO_TYPE[typed[1]];
    const list = /^this /.test(typed[2]) ? ctx.attackerEnergyTypeList : ctx.ownEnergyTypeList;
    if (!type || !Array.isArray(list)) return null;
    return {
      count: list.filter((t) => sameEnergyType(t, type)).length,
      label: `${type} Energy attached`,
    };
  }
  if (
    new RegExp(`^basic energy attached to ${THIS_ONLY}`).test(unit) &&
    Array.isArray(ctx.attackerBasicEnergyTypes)
  ) {
    return {
      count: ctx.attackerBasicEnergyTypes.length,
      label: 'basic Energy on this Pokémon',
    };
  }
  // Energy Burst: "… attached to Mewtwo and the Defending Pokémon" (the name is "this pokémon").
  if (/energy attached to (?:both active pok[ée]mon|this pok[ée]mon and (?:the defending|your opponent's active) pok[ée]mon)/.test(unit)) {
    const own = num(ctx.energyCount);
    const opponent = num(ctx.opponentEnergyCount);
    if (own == null || opponent == null) return null;
    return { count: own + opponent, label: 'Energy on both Active Pokémon' };
  }
  if (/energy attached to your opponent's active pok[ée]mon/.test(unit)) {
    const n = num(ctx.opponentEnergyCount);
    return n == null ? null : { count: n, label: "Energy on opponent's Active Pokémon" };
  }
  if (/energy attached to all of your opponent's pok[ée]mon/.test(unit)) {
    const n = num(ctx.opponentAllEnergyCount);
    return n == null ? null : { count: n, label: "Energy on all opponent's Pokémon" };
  }
  if (/energy attached to (?:all of )?your pok[ée]mon/.test(unit)) {
    const n = num(ctx.ownEnergyCount);
    return n == null ? null : { count: n, label: 'Energy on all your Pokémon' };
  }
  if (new RegExp(`energy attached to ${THIS_ONLY}`).test(unit)) {
    const n = num(ctx.energyCount);
    return n == null ? null : { count: n, label: 'attached Energy' };
  }
  return null;
}

// Older prints scale with "does 10 damage times the number of damage counters on this Pokémon".
// Non-Energy units read as the "for each" form the per-each chain resolves; Energy units keep
// the "times" wording for the per-energy branch.
function timesAsForEach(text) {
  return text
    .split(/(?<=\.)\s+/)
    .map((printed) => {
      // Older prints drop the "more" (Granbull [Neo Genesis 37] Raging Charge: "10 damage plus 10
      // damage for each damage counter on Granbull").
      // customhb Golem ex Dynamic Roll: "This attack does 50 damage and discards a card from the top of
      // your opponent's deck for each Pokémon discarded in that way." The damage counts the benched
      // discards; the mill rides on the optional cost (optional-cost-bonus.mjs).
      const sentence = printed
        .replace(
          /does (\d+) damage and discards a card from the top of your opponent's deck for each pokémon discarded in (?:that|this) way/,
          'does $1 damage for each benched pokémon you discarded in this way'
        )
        .replace(/plus (\d+) damage for each/, 'plus $1 more damage for each')
        // customhb Mega Slowbro ex Tumbling Spin: "For each heads, this attack does 30 damage."
        .replace(/^for each heads, this attack does (\d+) damage(\.?)$/, 'this attack does $1 damage for each heads$2')
        // customhb Wishiwashi ex School Attack: "For each damage counter on this Pokémon, this attack does 10
        // less damage" reads as the "does 10 less damage for each …" reduction.
        .replace(/^for each ([^,]+), this attack does (\d+) less damage(\.?)$/, 'this attack does $2 less damage for each $1$3');
      const unit = /damage times the (?:amount|number) of (.+)/.exec(sentence)?.[1];
      // Magnezone Lost Burn (hgss4-96): "times the number of Energy cards put in the Lost Zone in
      // this way" counts the cards the attack moved (ctx.lostZoned), not the Energy still attached.
      const lostZoneCount = /put (?:in|into) the lost zone in this way/.test(unit ?? '');
      if (!unit || (/\benergy\b/.test(unit) && !lostZoneCount)) return sentence;
      return sentence
        .replace(/plus (\d+) (?:more )?damage times the (?:amount|number) of/, 'plus $1 more damage for each')
        .replace(/(\d+) (more )?damage times the (?:amount|number) of/, '$1 $2damage for each');
    })
    .join(' ');
}

const BASE_SWAP = [
  /^if (.+?), this attack's base damage is (\d+)(?: instead of \d+)?\.?$/,
  // Cinccino Amazing Plea (sm4-86): "If no, this attack does 80 damage to your opponent's Active Pokémon."
  /^if (no), this attack does (\d+) damage to your opponent's active pokémon\.?$/,
  /^if (.+?), this attack does (\d+) damage instead of \d+\.?$/,
];

/**
 * First "If <cond>, this attack's base damage is N [instead of M]" sentence whose condition
 * holds: `{ value, cond }`; `{ value: null }` when a condition cannot be read; null when the
 * text has no such sentence or none holds.
 */
function replacedBase(text, conditionHolds) {
  let unread = false;
  const sentences = text.split(/(?<=\.)\s+/);
  for (const [index, sentence] of sentences.entries()) {
    const m = BASE_SWAP.map((re) => re.exec(sentence.trim())).find(Boolean);
    if (!m) continue;
    const cond = /^you do\b/.test(m[1]) ? 'you do' : m[1];
    // Light Machamp Beatdown: "If the Defending Pokémon has Dark in its name …, flip a coin. If
    // heads, …" — the coin only counts when the earlier condition held.
    const flipGate = /^if (.+?), flip a coin\.$/.exec((sentences[index - 1] || '').trim());
    if (flipGate && (cond === 'heads' || cond === 'tails')) {
      const gate = conditionHolds(flipGate[1]);
      if (gate === null) unread = true;
      if (gate !== true) continue;
    }
    const held = conditionHolds(cond);
    if (held === true) return { value: Number(m[2]), cond };
    if (held === null) unread = true;
  }
  return unread ? { value: null } : null;
}

// Parse the attack text into an effective base damage number + breakdown.
// See the module header for the shape contract and ctx options.
const NEW_ACTIVE_DAMAGE = /this attack does (\d+) damage to the new (?:active|defending) pokémon/;
const CHOSEN_TARGET_ONLY_DAMAGE = /^this attack does (\d+) damage to 1 of your opponent's pokémon\./;
// Mewtwo ex Photon Bullets (customhb-713, set.json record): the Active takes the first amount with no
// Bench to snipe, else the second (the Benched share is attackTargetClause's).
const ACTIVE_OR_SNIPE =
  /if your opponent has no benched pokémon, this attack does (\d+) damage to your opponent's active pokémon\. otherwise, this attack does (\d+) damage to your opponent's active pokémon and \d+ damage to \d+ of your opponent's benched pokémon/;

const PER_DISCARD_BENCH_SPREAD_CLAUSE =
  /damage to your opponent's benched pokémon for each (?:\{[a-z]\} |basic )?(?:energy )?(?:cards? )?(?:you )?discard/;
const FORGO_DAMAGE_CLAUSE = /you may choose not to deal any damage this turn\./;

export function parseAttackDamage(
  attack,
  attacker = {},
  defender = {},
  ctx = {}
) {
  // Older printings name the attacker ("Arcanine does 40 damage to itself"); TCGdex prints
  // curly apostrophes the sub-readers below match as straight ones, and type words for {X}.
  if (attack?.text) {
    const straight = symbolizeTypeWords(attack.text).replace(/[‘’]/g, "'");
    attack = { ...attack, text: attacker?.name ? replaceSelfName(straight, attacker.name) : straight };
  }
  // Mewtwo / Gardevoir Energy Burst: "times the total amount of Energy attached to …".
  const text = timesAsForEach(lower(attack?.text ?? '').replace(/times the total amount of/g, 'times the amount of'));
  // TCGdex prints scaling attacks' damage as strings ("30+", "20×"); their printed number
  // is still the base the "more damage" clauses add to (I117).
  const base = Number.isFinite(attack?.damage)
    ? attack.damage
    : Number.parseInt(String(attack?.damage ?? ''), 10) || 0;
  const components = [];
  const notes = [];

  const energyCount = ctx.energyCount ?? 0;
  const opponentPrizes = ctx.opponentPrizes ?? 0;
  const turnCount = ctx.turnCount ?? 1;
  const attackerHp = ctx.attackerHp ?? attacker?.hp ?? 0;
  const defenderHp = ctx.defenderHp ?? defender?.hp ?? 0;
  // Live game-state counts for "for each …" scaling (Mega Evolution audit A).
  // Each is OPTIONAL: when the caller has not supplied the relevant field we
  // keep an honest unresolved note instead of silently computing 0.
  const ownEnergyCount = ctx.ownEnergyCount; // Energy on ALL of your Pokémon
  const opponentEnergyCount = ctx.opponentEnergyCount; // Energy on opponent's Active
  const speciesCount = ctx.speciesCount; // e.g. Beedrill + Beedrill ex in play
  const opponentHandCount = ctx.opponentHandCount; // cards in opponent's hand
  const retreatCostColorless = ctx.retreatCostColorless; // Colorless in opponent's Active's Retreat Cost
  const ownBenchCount = ctx.ownBenchCount; // your Benched Pokémon
  const opponentBenchCount = ctx.opponentBenchCount; // opponent's Benched Pokémon
  const damagedBenchCount = ctx.damagedBenchCount; // your Benched Pokémon with damage counters
  const attackerDamage = ctx.attackerDamage; // damage counters on this Pokémon
  const defenderDamage = ctx.defenderDamage; // damage counters on opponent's Active
  const headsCount = ctx.headsCount; // heads from a "flip … for each heads" coin
  const ownHandCount = ctx.ownHandCount; // cards in your hand
  const ownPokemonInPlayCount = ctx.ownPokemonInPlayCount;
  const roundAttackCount = ctx.roundAttackCount;
  const teamRocketCount = ctx.teamRocketCount;
  const ancientCount = ctx.ancientCount;
  const grassPokemonCount = ctx.grassPokemonCount;
  const specialEnergyOnSelfCount = ctx.specialEnergyOnSelfCount;
  const opponentStatusCount = ctx.opponentStatusCount;
  const damagedOwnPokemonCount = ctx.damagedOwnPokemonCount;
  const taurosDamagedCount = ctx.taurosDamagedCount;
  const stage2BenchCount = ctx.stage2BenchCount;
  const stage2InPlayCount = ctx.stage2InPlayCount;

  // Malamar Drag Off (customhb set.json) prints no number: "This attack does 30 damage to the new
  // Active Pokémon" is the attack's damage, dealt after the switch.
  // customhb Lycanroc V Rock Throw prints "40" and "This attack does 40 damage to 1 of your opponent's
  // Pokémon": the header number is the chosen target's damage, not a second hit on the Active Pokémon.
  const chosenTargetOnly = base > 0 && Number(CHOSEN_TARGET_ONLY_DAMAGE.exec(text)?.[1]) === base;
  let total = chosenTargetOnly ? 0 : base || Number(NEW_ACTIVE_DAMAGE.exec(text)?.[1] ?? 0);
  const activeOrSnipe = ACTIVE_OR_SNIPE.exec(text);
  if (activeOrSnipe) {
    if (typeof opponentBenchCount === 'number') {
      total = Number(activeOrSnipe[opponentBenchCount === 0 ? 1 : 2]);
      components.push('conditional');
      notes.push(`${total} to the Active Pokémon (${opponentBenchCount === 0 ? 'no' : 'a'} Bench to snipe)`);
    } else {
      notes.push('Active damage — resolve whether your opponent has Benched Pokémon');
    }
  }

  // Raticate Super Fang / Scizor False Swipe ("?" damage): "Does damage … equal to half the
  // Defending Pokémon's remaining HP (rounded up / down to the nearest 10)." Weakness and
  // Resistance then apply as to any attack damage (none is excluded).
  const halfHp = text ? HALF_REMAINING_HP.exec(text) : null;
  if (halfHp) {
    if (typeof ctx.defenderRemainingHp === 'number') {
      const round = halfHp[1] === 'up' ? Math.ceil : Math.floor;
      total = round(ctx.defenderRemainingHp / 2 / 10) * 10;
      components.push('half-remaining-hp');
      notes.push(`half of ${ctx.defenderRemainingHp} remaining HP, rounded ${halfHp[1]} = ${total}`);
    } else {
      notes.push('half remaining HP — resolve the printed count');
    }
  }

  // ── Scaling damage ──
  // Discard-to-scale (taxonomy §D damage-scaling family): "Discard up to N
  // Energy cards from this Pokémon… does X damage for each card you
  // discarded in this way" (Mega Diancie ex / Garland Ray). The multiplier is
  // the number of Energy the player chose to discard (ctx.energyDiscarded),
  // NOT the attached count. 0 discarded → 0 damage, per the printed text.
  const mill = text ? deckMillScaling(attack?.text) : null;
  if (mill) {
    // Deck mill (Flareon VMAX, Radiant Steelix, Camerupt ex): the multiplier is
    // how many of the discarded deck cards match the printed kind
    // (ctx.milledMatches), resolved by the reducer after the cards move.
    const counted = ctx.milledMatches ?? 0;
    const printed = base || parseInt(String(attack?.damage ?? ''), 10) || 0;
    if (mill.plusBase !== null) total = mill.plusBase + mill.perUnit * counted;
    else if (mill.additive) total = printed + mill.perUnit * counted;
    else total = mill.perUnit * counted;
    components.push('per-milled');
    notes.push(`${mill.perUnit} × ${counted} discarded from the deck`);
  } else if (text && deckRevealScaling(attack?.text)) {
    // Mud Flood / Destructo-Press: the reducer reveals the top cards and counts the kind.
    const reveal = deckRevealScaling(attack.text);
    const counted = ctx.revealedMatches ?? 0;
    total = (reveal.additive ? base : 0) + reveal.perUnit * counted;
    components.push('per-revealed');
    notes.push(`${reveal.perUnit} × ${counted} revealed from the deck`);
  } else if (
    text &&
    discardEnergyScaling(attack?.text) &&
    // Electivire Discharge: the discard sets the coin count; the heads scale the damage.
    // (timesAsForEach has already rewritten "times the number of heads" to "for each heads").
    !/damage (?:times the number of|for each) heads/.test(text) &&
    // Max Hailstorm: the discard scales the Bench spread, the Active keeps its printed damage.
    !PER_DISCARD_BENCH_SPREAD_CLAUSE.test(text) &&
    // Homebrew Dragapult ex Phantom Dive: the discard scales the counters placed, not the
    // printed 160 (reduce/attack-effect.mjs reads energyDiscarded for the spread).
    !/for each (?:\{[a-z]\} )?(?:basic )?energy (?:cards? )?discarded in this way, (?:place|put) \d+ damage counters?/i.test(
      text
    )
  ) {
    const discarded = ctx.energyDiscarded ?? 0;
    // "does N more damage for each card" (Mega Clefable ex) adds to the base;
    // "does N damage for each card" (Inferno X) replaces it.
    const more =
      /(\d+) more damage for each (?:\{[a-z]\} )?(?:basic )?(?:energy )?(?:cards? )?(?:you )?(?:discard|shuffle)/.exec(
        text
      );
    // TCGdex prints "+" attacks as strings ("50+"), which leave `base` at 0.
    const printed = base || parseInt(String(attack?.damage ?? ''), 10) || 0;
    total = more ? printed + parseInt(more[1], 10) * discarded : printed * discarded;
    components.push('per-energy-discarded');
    notes.push(`× ${discarded} Energy discarded in this way`);
  } else if (
    text &&
    /times the (?:amount|number) of/.test(text) &&
    /\benergy\b/.test((text.match(/times the (?:amount|number) of (.+)/) || [])[1] || '')
  ) {
    // GX prints say "times the amount of" where older cards print "× the number of". Resolve
    // the printed unit to a board count; non-Energy units fall through to the legacy chain, and
    // unreadable Energy units or choose-target tails keep a note instead of guessing.
    const unit = (text.match(/times the (?:amount|number) of (.+)/) || [])[1] || '';
    const scaled = serverCount(unit, ctx, attacker) || amountScale(unit, ctx);
    // "Does 10 damage plus 10 damage times the number of …" (Feraligatr Riptide) adds to its base.
    const plus = /damage plus (\d+) (?:more )?damage times the (?:amount|number) of/.exec(text);
    const per = plus
      ? Number(plus[1])
      : amount(text, /does (\d+)(?: more)? damage times the (?:amount|number) of/) || base;
    const isMore = Boolean(plus) || /more damage times the (?:amount|number) of/.test(text);
    const targetsTail = / to \d+ of your opponent's pok[ée]mon/.test(text);
    components.push('per-energy');
    if (scaled && !targetsTail) {
      total = isMore ? base + per * scaled.count : per * scaled.count;
      notes.push(`${isMore ? `+ ${per} × ` : `${per} × `}${scaled.count} (${scaled.label})`);
    } else if (!targetsTail && /number of energy|× the number|\* the number/.test(text)) {
      // Unreadable "number of Energy …" scope: keep the historical attacker-Energy count.
      total = base * energyCount;
      notes.push(`× ${energyCount} attached Energy`);
    } else {
      notes.push(
        targetsTail
          ? 'per-energy scaling — resolve the attack target'
          : 'per-energy scaling — resolve the printed count'
      );
    }
  } else if (
    text &&
    // timesAsForEach has already rewritten "times the number of" to "for each" for non-Energy units.
    /damage for each [^.(]+? to \d+ of your opponent['’]s pok[ée]mon/.test(text)
  ) {
    // 7/108 Beedrill Swarming Sting: the chosen Pokémon takes the per-unit damage (attack-effect.mjs),
    // so the attack-level total is 0 rather than the printed base.
    total = 0;
    components.push('per-chosen-target');
    notes.push('per-count damage applied to the chosen Pokémon');
  } else if (
    text &&
    /discarded in this way/.test(text) &&
    /this attack does \d+ damage for each/.test(text) &&
    // Golem ex Dynamic Roll: the Benched discard is an optional cost (ctx.optionalCostCount).
    !/for each benched pokémon you discarded in this way/.test(text)
  ) {
    // Hand-discard scaling (design 048): "Discard any number of Supporter cards … This attack
    // does 40 damage for each card you discarded in this way." The reducer marks the discard
    // step `countsForDamage` and passes the count as ctx.handDiscarded.
    const per = amount(text, /this attack does (\d+) damage for each/);
    const discarded = typeof ctx.handDiscarded === 'number' ? ctx.handDiscarded : 0;
    total = per * discarded;
    components.push('per-hand-discarded');
    notes.push(`${per} × ${discarded} cards discarded in this way`);
  } else if (text && /(?:does \d+ (?:less damage|damage less)|damage minus \d+ damage) for each/.test(text)) {
    // Reduction scaling ("does 10 less damage for each damage counter on this Pokémon"; older
    // prints "does 100 damage minus 10 damage for each …").
    const per = amount(text, /(?:does (\d+) (?:less damage|damage less)|damage minus (\d+) damage) for each/) ||
      amount(text, /damage minus (\d+) damage for each/);
    const unit = (text.match(/(?:less damage|damage less|damage minus \d+ damage) for each (.+)/) || [])[1] || '';
    const counted = serverCount(unit, ctx, attacker);
    components.push('per-each');
    if (counted) {
      total = Math.max(0, base - per * counted.count);
      notes.push(`− ${per} × ${counted.count} (${counted.label})`);
    } else if (
      /damage counter/.test(unit) &&
      /this pok[ée]mon/.test(unit) &&
      typeof ctx.attackerDamageCounters === 'number'
    ) {
      total = Math.max(0, base - per * ctx.attackerDamageCounters);
      notes.push(`− ${per} × ${ctx.attackerDamageCounters} damage counters on this Pokémon`);
    } else if (
      // customhb Galvantula ex Crushing Grip: "20 less damage for each Retreat Cost your
      // opponent's Active Pokémon has" — each {C} of that Retreat Cost.
      /retreat cost/.test(unit) &&
      /opponent's active|defending/.test(unit) &&
      typeof ctx.retreatCostColorless === 'number'
    ) {
      total = Math.max(0, base - per * ctx.retreatCostColorless);
      notes.push(`− ${per} × ${ctx.retreatCostColorless} {C} in the opponent's Active's Retreat Cost`);
    } else {
      notes.push('per-counter reduction — resolve the printed count');
    }
  } else if (text && namedInPlayClauses(text)) {
    // Aegislash ex Royal Guard (customhb): "30 more damage for each Honedge in play, 40 more damage
    // for each Doublade in play, and 60 more damage Aegislash in play (both yours and your
    // opponent's)" — one per-name bonus per clause, counted on both sides.
    const names = (ctx.allInPlayNames || []).map((n) => String(n).toLowerCase());
    let added = 0;
    for (const { per, name } of namedInPlayClauses(text)) {
      const count = names.filter((n) => n === name).length;
      added += per * count;
      notes.push(`+ ${per} × ${count} (${name} in play)`);
    }
    total = base + added;
    components.push('per-each');
  } else if (
    text &&
    /number of energy|× the number|\* the number/.test(text) &&
    // Only a sentence that talks about damage scales the attack: "Move any number of Energy …"
    // (Kaleidostorm) must not fabricate a multiplier from the move clause (design 048).
    text
      .split(/(?<=\.)\s+/)
      .some(
        (sentence) =>
          /number of energy|× the number|\* the number/.test(sentence) && /\bdamage\b/.test(sentence)
      )
  ) {
    total = base * energyCount;
    components.push('per-energy');
    notes.push(`× ${energyCount} attached Energy`);
  } else if (
    text &&
    /damage for each/.test(text) &&
    !/damage for each \d+ hp/.test(text) &&
    // Palkia-EX Dimension Heal: "Heal from this Pokémon 20 damage for each …" scales a heal.
    !/^heal [^.]*damage for each/.test(text)
  ) {
    // "for each …" scaling (Mega Evolution audit A). "does N damage for each X"
    // → total = N × count (N is the per-unit value, so the printed base = N).
    // "does N more damage for each X" → total = base + N × count (N is a
    // per-unit bonus on top of the printed base). The live count comes from ctx
    // (caller supplies the game value); when the needed ctx field is absent we
    // keep an honest unresolved note instead of silently computing 0.
    const isMore = /more damage for each/.test(text);
    // Old prints say "does 20 damage plus 10 more damage for each …": the per-unit is the
    // "more" number.
    const per = amount(text, /(\d+) more damage for each/) || amount(text, /does (\d+) damage for each/);
    // Anchor on the DAMAGE clause ("…damage for each X") so a coin-count
    // clause like "flip a coin for each Energy attached" is not mistaken for
    // the damage unit (Work Rush: damage scales per HEADS, not per Energy).
    // customhb Mega Mawile ex Gobble Down: "… If your opponent has no cards in their Lost Zone, this attack
    // does 50 damage." is a flat fallback, not part of the counted unit.
    const emptyLostZone = /\s*if your opponent has no cards in their lost zone, this attack does (\d+) damage\.?\s*$/.exec(text);
    const unit = ((text.replace(emptyLostZone?.[0] ?? '', '').match(/damage for each (.+)/) || [])[1] || '').replace(
      /\bthe defending pok[ée]mon\b/g,
      "your opponent's active pokémon"
    );
    let count;
    let label;
    const handKind = /^(trainer|energy) cards? (?:you find there|in your opponent's hand)/.exec(unit)?.[1];
    // Anchored units the shared counter reads (scaling-count.mjs) win over the loose chain below.
    const counted = serverCount(unit, ctx, attacker);
    if (counted) {
      ({ count, label } = counted);
    } else if (handKind) {
      // Revealed-hand scaling (Poltergeist, Liberation-GX, Wonder Flare) counts one card kind.
      count = handKind === 'trainer' ? ctx.opponentHandTrainerCount : ctx.opponentHandEnergyCount;
      label = `${handKind === 'trainer' ? 'Trainer' : 'Energy'} cards in opponent's hand`;
    } else if (
      /^(?:energy )?cards? you returned|^damage counters? you (?:put|placed)|^benched pok[ée]mon you discarded in this way/.test(unit) ||
      // Gourgeist Pumpkin Bomb (sm4-45) / Miltank Milk Cannon (sm8-158): an optional cost's count.
      (/^cards? you (?:discarded|revealed) in this way/.test(unit) && typeof ctx.optionalCostCount === 'number')
    ) {
      // Yanmega Wind Return / Meganium Bouncy Move: the optional cost the player paid
      // (ctx.optionalCostCount, set with ctx.optionalCostPaid by the reducer).
      count = ctx.optionalCostCount;
      label = 'paid for the optional cost';
    } else if (/special energy (?:card )?attached to this pok[ée]mon/.test(unit)) {
      // Rayquaza ex Spiral Burst: Special Energy only, so it must precede the all-Energy branch below.
      count = specialEnergyOnSelfCount;
      label = 'Special Energy attached to this Pokémon';
    } else if (/energy attached to all of your pok[ée]mon/.test(unit)) {
      count = ownEnergyCount;
      label = 'Energy on all your Pokémon';
    } else if (/^(?:energy )?cards? (?:you )?put (?:in|into) the lost zone in this way/.test(unit)) {
      // Rotom V Scrap Short / Blacephalon-GX Mind Blown: the cards the attack's own
      // before-damage step moved (ctx.lostZoned, set by the reducer).
      count = ctx.lostZoned;
      label = 'cards put in the Lost Zone';
    } else if (
      /energy (card )?attached to your opponent's active pok[ée]mon/.test(unit)
    ) {
      count = opponentEnergyCount;
      label = "Energy on opponent's Active Pokémon";
    } else if (/energy attached to both active pok[ée]mon/.test(unit)) {
      // Teal Mask Ogerpon ex Myriad Leaf Shower: the count spans both Active
      // Pokémon. Stay unresolved unless the caller supplied both counts.
      const own = typeof ctx.energyCount === 'number' ? ctx.energyCount : undefined;
      count =
        own === undefined || typeof opponentEnergyCount !== 'number'
          ? undefined
          : own + opponentEnergyCount;
      label = 'Energy on both Active Pokémon';
    } else if (/energy attached/.test(unit)) {
      count = energyCount;
      label = 'Energy attached';
    } else if (/beedrill/.test(unit)) {
      count = speciesCount;
      label = 'Beedrill/Beedrill ex in play';
    } else if (/card in your hand/.test(unit)) {
      count = ownHandCount;
      label = 'cards in your hand';
    } else if (
      /pok[ée]mon that has any damage counters/.test(unit) &&
      !/benched/.test(unit)
    ) {
      count = damagedOwnPokemonCount;
      label = 'your Pokémon with damage counters';
    } else if (
      /tauros.*in its name/.test(unit) &&
      /damage counter/.test(unit)
    ) {
      count = taurosDamagedCount;
      label = 'Tauros with damage counters';
    } else if (/card in your opponent's hand/.test(unit)) {
      count = opponentHandCount;
      label = "cards in opponent's hand";
    } else if (/pok[ée]mon in play with the (.+?) ability/.test(unit)) {
      const named = /pok[ée]mon in play with the (.+?) ability/.exec(unit)[1];
      count = Array.isArray(ctx.inPlayAbilityNames)
        ? ctx.inPlayAbilityNames.filter((names) => names.includes(named)).length
        : undefined;
      label = `Pokémon in play with the ${named} Ability`;
    } else if (/round attack/.test(unit)) {
      count = roundAttackCount;
      label = 'Pokémon in play with the Round attack';
    } else if (/team rocket's pok[ée]mon/.test(unit)) {
      count = teamRocketCount;
      label = "Team Rocket's Pokémon in play";
    } else if (/ancient pok[ée]mon/.test(unit)) {
      count = ancientCount;
      label = 'Ancient Pokémon in play';
    } else if (/stage 2 pok[ée]mon (?:on your bench|benched)/.test(unit)) {
      count = stage2BenchCount;
      label = 'Stage 2 Pokémon on your Bench';
    } else if (/stage 2 pok[ée]mon in play/.test(unit)) {
      count = stage2InPlayCount;
      label = 'Stage 2 Pokémon in play';
    } else if (/\{g\} pok[ée]mon in play/.test(unit)) {
      count = grassPokemonCount;
      label = '{G} Pokémon in play';
    } else if (/pok[ée]mon-gx and pok[ée]mon-ex in play/.test(unit)) {
      // Mega Lopunny & Jigglypuff-GX Jumping Balloon (design 048).
      count = ctx.opponentGxExCount;
      label = "opponent's Pokémon-GX/EX in play";
    } else if (/pok[ée]mon in play/.test(unit)) {
      count = ownPokemonInPlayCount;
      label = 'Pokémon in play';
    } else if (
      /special condition affecting your opponent's active/.test(unit)
    ) {
      count = opponentStatusCount;
      label = "Special Conditions on opponent's Active";
    } else if (/retreat cost/.test(unit)) {
      count = retreatCostColorless;
      label = "Colorless in opponent's Active's Retreat Cost";
    } else if (
      /(both yours and (your )?opponent's)|each benched pok[ée]mon/.test(unit)
    ) {
      count =
        ownBenchCount === undefined && opponentBenchCount === undefined
          ? undefined
          : (ownBenchCount ?? 0) + (opponentBenchCount ?? 0);
      label = 'Benched Pokémon (both sides)';
    } else if (/damage counter|damaged/.test(unit)) {
      if (
        /(?:your )?benched pok[ée]mon|benched.*damage counter|damaged benched/.test(
          unit
        )
      ) {
        count = damagedBenchCount;
        label = 'your damaged Benched Pokémon';
      } else if (
        /on this pok[ée]mon|this pok[ée]mon.*damage counter|damage counter.*on this pok/.test(
          unit
        )
      ) {
        count = attackerDamage;
        label = 'damage counter on this Pokémon';
      } else if (
        /opponent's active|defending pok[ée]mon|damage counter.*on your opponent/.test(
          unit
        )
      ) {
        count = defenderDamage;
        label = "damage counter on opponent's Active Pokémon";
      } else {
        count = undefined;
        label = unit || 'damage counter';
      }
    } else if (/(?:benched pok[ée]mon|pok[ée]mon on your bench)/.test(unit)) {
      count = ownBenchCount;
      label = 'your Benched Pokémon';
    } else if (/heads/.test(unit)) {
      // Per-heads coin scaling (audit I): "flip … for each heads". The heads
      // count is supplied by the caller after the flip (ctx.headsCount).
      count = headsCount;
      label = 'heads';
    } else if (/prize card/.test(unit)) {
      count = opponentPrizes;
      label = 'opponent Prize cards';
    } else {
      count = undefined;
      label = unit || 'the printed count';
    }
    // "Flip a coin. If heads, this attack does 10 damage plus 10 more damage for each …" (Kabuto
    // Work Together): tails leaves the printed damage.
    const scaleSentence = text.split(/(?<=\.)\s+/).find((s) => /damage for each/.test(s)) || '';
    const headsGated = /^if heads,/.test(scaleSentence) && !/heads/.test(unit);
    // Toxapex Venom Fever (sm8-69): "If your opponent's Active Pokémon is Poisoned, this attack does
    // 50 damage for each …" — a "does N damage for each" scaling gated by a board condition.
    const stateGate = !isMore && !headsGated ? /^if (.+?), this attack does \d+ damage for each\b/.exec(scaleSentence)?.[1] : null;
    const stateGateMet = stateGate ? sharedCondition(stateGate, ctx, attacker) : null;
    if (stateGateMet === false) {
      total = 0;
      components.push('per-each');
      notes.push(`scaling not applied (condition not met: ${stateGate})`);
    } else if (headsGated && ctx.coin !== 'heads') {
      components.push('per-each');
      notes.push(
        ctx.coin === 'tails' ? 'scaling not applied (tails)' : 'heads-gated scaling — resolve the coin'
      );
    } else if (emptyLostZone && count === 0 && /lost zone/.test(unit)) {
      total = Number(emptyLostZone[1]);
      components.push('per-each');
      notes.push(`${total} (no cards in the Lost Zone)`);
    } else if (per > 0 && typeof count === 'number' && count >= 0) {
      // "You can't add more than 60 damage in this way" caps the added part; "You can't do
      // more than 130 damage in this way" caps the whole.
      const cap = scalingCap(text);
      total = isMore ? base + Math.min(per * count, cap ?? Infinity) : Math.min(per * count, cap ?? Infinity);
      components.push('per-each');
      notes.push(
        `${isMore ? `+ ${per} × ${count}` : `${per} × ${count}`} (${label})`
      );
    } else {
      components.push('per-each');
      notes.push(`per-${label} scaling — resolve the printed count`);
    }
  } else if (
    text &&
    /prize card/.test(text) &&
    // Scaling needs a damage amount: "Your opponent takes 1 Prize card" (Mewtwo & Thanos-GX Soul Gem) has none.
    /(\d+) more damage|does (\d+) damage/.test(text) &&
    !/\b(?:or fewer|or more) prize cards?\b/.test(text) &&
    // Prize-count comparisons are conditional bonuses (attack-conditions.mjs), not per-Prize scaling.
    !/\b(?:more|fewer|less) prize cards? remaining than\b/.test(text) &&
    // "If your opponent has exactly 6 Prize cards remaining" (customhb Kartana Divine Paper) is a condition too.
    !/\b\d+ prize cards? (?:remaining|left)\b/.test(text) &&
    // "If your opponent has not taken any Prize cards" (Archeops Undefeated) is a condition too.
    !/\bhas (?:not )?taken any prize cards?\b/.test(text)
  ) {
    const per = amount(text, /(\d+) more damage|does (\d+) damage/);
    total = base + per * opponentPrizes;
    components.push('per-prize');
    notes.push(`+ ${per} × ${opponentPrizes} opponent Prize cards`);
  } else if (text && /for each turn|each turn/.test(text)) {
    const per = amount(text, /(\d+) more damage|does (\d+) damage/);
    total = base + per * turnCount;
    components.push('per-turn');
    notes.push(`+ ${per} × turn ${turnCount}`);
  } else if (text && /for each \d+ hp/.test(text)) {
    // Per-HP scaling (e.g. "…10 more damage for each 10 HP of the Defending
    // Pokémon"). The HP reference defaults to the Defending Pokémon (the
    // common printed form); "…of this Pokémon" uses the attacker's HP.
    const step = amount(text, /for each (\d+) hp/) || 10;
    const per =
      amount(text, /(\d+) more damage/) || amount(text, /does (\d+) damage/);
    const attackerSide = /for each \d+ hp of this pok[ée]mon/.test(text);
    const hp = attackerSide ? attackerHp : defenderHp;
    if (per > 0) {
      const blocks = hp > 0 ? Math.floor(hp / step) : 0;
      total = base + per * blocks;
      components.push('per-hp');
      notes.push(
        `+ ${per} × ${blocks} (per ${step} HP ${attackerSide ? 'of this Pokémon' : 'of the Defending Pokémon'})`
      );
    } else {
      notes.push('per-HP scaling — resolve the printed amount');
    }
  }

  // ── Optional return-energy bonus (Mega Greninja ex — Ninja Spinner) ──
  // "You may put a {W} Energy attached to this Pokémon into your hand and have
  // this attack do 80 more damage." The reducer resolves the player's choice
  // before damage and passes it as `ctx.energyReturned`; the printed bonus
  // applies only when an Energy was actually returned.
  const returnBonus = text ? returnEnergyBonusClause(attack?.text) : null;
  if (returnBonus) {
    if (ctx.energyReturned === true) {
      total += returnBonus.bonus;
      components.push('conditional');
      notes.push(`+ ${returnBonus.bonus} (Energy returned to hand)`);
    } else if (ctx.energyReturned !== false) {
      notes.push(
        `conditional +${returnBonus.bonus} bonus — resolve the printed condition`
      );
    }
  }

  // ── Type-gated bonus: "+N if the Defending Pokémon is a [type] Pokémon" ──
  // symbolizeTypeWords hands this reader "{w}"; older callers and tests pass the word.
  const typeMatch = text
    .replace(/\{([a-z])\}(?= pokémon)/g, (m, symbol) => lower(energyTypeOf(symbol)) || m)
    .match(/if the defending pokémon is a (grass|fire|water|lightning|psychic|fighting|dark|metal|fairy|dragon) pokémon.*?does (\d+) more damage/);
  if (typeMatch) {
    const bonus = parseInt(typeMatch[2], 10) || 0;
    const defenderType = lower(defender?.types?.[0] ?? defender?.type);
    if (defenderType === typeMatch[1]) {
      total += bonus;
      components.push('extra-by-type');
      notes.push(`+ ${bonus} (Defending Pokémon is ${typeMatch[1]})`);
    } else {
      notes.push(
        `+ ${bonus} not applied (Defending Pokémon is not ${typeMatch[1]})`
      );
    }
  } else if (text && coinTierBonuses(text)) {
    // Fury Cutter: "Flip 3 coins. If 1 of them is heads, … 10 more damage. If 2 of them are
    // heads, … 30 more damage. If all of them are heads, … 50 more damage."
    const tiers = coinTierBonuses(text);
    if (typeof headsCount !== 'number') {
      notes.push('coin-tier bonus — resolve the printed count');
    } else {
      const bonus = tiers.get(headsCount) ?? 0;
      total = base + bonus;
      components.push('coin-tier');
      notes.push(`+ ${bonus} (${headsCount} heads)`);
    }
  } else if (
    text &&
    !/if heads|if tails/.test(text) &&
    // Mega Lopunny ex Frustration (customhb-699) puts the condition last: "… does 50 more damage if this Pokémon has …".
    (/if .* this attack does \d+ more|if .*more damage/.test(text) || /\d+ more damage if (?!exactly|all )/.test(text)) &&
    // Archaludon Extended Arms: the bonus is a next-turn marker the offer's payment sets.
    !FORGO_DAMAGE_CLAUSE.test(text) &&
    // "During your next turn, if an attack does damage to the Defending Pokémon …, that attack
    // does 40 more damage" is a next-turn marker (attack-markers.mjs), not a bonus on this attack.
    !/that attack does \d+ more damage/.test(text) &&
    // Raichu ex Power Short: a bonus on the chosen target, read by the reducer's target clause.
    !/if that pok[ée]mon has/.test(text)
  ) {
    // Conditional bonus ("if …, this attack does N more"). The printed
    // condition clause is evaluated from card data where possible (HP
    // comparison, Stage, damaged state via ctx.defenderDamage, ex, Basic);
    // conditions not derivable from card data stay honest unresolved notes.
    // Coin-conditional bonuses ("if heads/if tails") are handled by the coin
    // block below and must not be misfiled here as an unresolved condition.
    // The "if" that gates the bonus is the one in the bonus's own sentence (Castform Weather
    // Ball prints an unrelated "If you have a Stadium …" first).
    const bonusSentence =
      text.split(/(?<=\.)\s+/).find((s) => /\bif\b/.test(s) && /\d+ more damage/.test(s)) || text;
    // Slaking Dynamic Swing prints its bonus before the "If you do" drawback sentence.
    const optionalCost = optionalCostBonusClause(attack?.text, attacker?.name);
    // Counter: "… this attack does that much more damage" repeats the damage this Pokémon took.
    const thatMuch = /that much more damage/.test(bonusSentence);
    let bonus =
      optionalCost && !optionalCost.perEach
        ? optionalCost.bonus
        : amount(bonusSentence, /(\d+) more damage/);
    if (thatMuch) bonus = Number(ctx.attackerDamageTakenLastTurn) || 0;
    let cond =
      (bonusSentence.match(/\bif (.+?),? this attack (?:does|do)\b/) ||
        bonusSentence.match(/\bif (.+?)(?:,| this attack)/) ||
        bonusSentence.match(/\d+ more damage if (.+?)\.?$/) ||
        [])[1] || '';
    // Arcanine Fire Blow: "If you do, flip … . This attack does …" — the gate is "you do".
    if (/^you do,/.test(cond.trim())) cond = 'you do';
    const result = evalCondition(cond, defender, ctx, attacker);
    // "You may discard … If you do, … for each card you discarded": the discard/mill scaling
    // above already counted what the player paid; there is no separate bonus to gate.
    const paidByScaling =
      /^you do\b/.test(cond.trim()) && components.some((c) => COST_SCALING_COMPONENTS.has(c));
    // "If X, this attack does 30 more damage for each Y" (Deoxys-EX Helix Force): the
    // condition gates the scaling computed above rather than adding a flat bonus.
    const gatesScaling =
      /more damage for each/.test(bonusSentence) && components.includes('per-each');
    if (paidByScaling) {
      // The scaling note already explains the damage.
    } else if (gatesScaling) {
      if (result !== true) total = base;
      notes.push(
        result === null
          ? `conditional scaling — resolve the printed condition`
          : `${result ? 'scaling applied' : 'scaling not applied'} (condition ${result ? 'met' : 'not met'}: ${cond.trim()})`
      );
    } else if (result === null) {
      notes.push(`conditional +${bonus} bonus — resolve the printed condition`);
    } else if (result) {
      total += bonus;
      components.push('conditional');
      notes.push(`+ ${bonus} (condition met: ${cond.trim()})`);
    } else {
      notes.push(`+ ${bonus} not applied (condition not met: ${cond.trim()})`);
    }
  }

  // "You may do 40 damage plus 60 more damage. If you do, Electrode does 100 damage to itself."
  // The offer carries the bonus; the conditional block above never sees an "if … more damage".
  const drawbackOffer = text ? optionalCostBonusClause(attack?.text, attacker?.name) : null;
  if (drawbackOffer?.cost?.kind === 'drawback' && !/\bif\b[^.]*more damage/.test(text)) {
    if (ctx.optionalCostPaid === true) {
      total += drawbackOffer.bonus;
      components.push('conditional');
      notes.push(`+ ${drawbackOffer.bonus} (you did)`);
    } else {
      notes.push(`+ ${drawbackOffer.bonus} not applied (you didn't)`);
    }
  }

  // "If the Defending Pokémon is a {F} Pokémon, this attack's base damage is 80 instead of 30"
  // (Dewgong Ice Shard); Light Arcanine prints "this attack does 10 damage instead of 50". The
  // first sentence whose condition holds replaces the printed base.
  // Arceus LV.X Meteor Blast: "Flip a coin. If tails, this attack's base damage is 50 instead of 100."
  const baseSwap = replacedBase(text, (cond) => {
    if (cond === 'heads' || cond === 'tails') {
      if (ctx.coin == null && typeof headsCount !== 'number') return null;
      return cond === 'heads' ? ctx.coin === 'heads' || headsCount > 0 : ctx.coin === 'tails';
    }
    return evalCondition(cond, defender, ctx, attacker);
  });
  if (baseSwap) {
    if (baseSwap.value == null) {
      notes.push('base damage replacement — resolve the printed condition');
    } else {
      total += baseSwap.value - base;
      components.push('base-replaced');
      notes.push(`base ${baseSwap.value} instead of ${base} (condition met: ${baseSwap.cond})`);
    }
  }

  // ── Exact-heads branch: "If exactly N is/are heads, this attack does X damage" (Misty's
  // Psyduck ESP, design 049). Applies only on exactly N heads; the count comes from the caller.
  const exactHeads = text.match(/if exactly (\d+) (?:is|are) heads, this attack does (\d+) damage/);
  if (exactHeads && Number.isFinite(headsCount)) {
    const needed = Number(exactHeads[1]);
    if (headsCount === needed) {
      total += Number(exactHeads[2]);
      components.push('coin');
      notes.push(`coin: exactly ${needed} heads → +${exactHeads[2]}`);
    }
  }

  // ── Coin flip (outcome supplied by caller; we never flip) ──
  const headsBonus =
    /if heads, this attack does (\d+) more|if heads, .*(\d+) more damage/.test(
      text
    )
      ? amount(
          text,
          /if heads, this attack does (\d+) more|if heads, .*(\d+) more damage/
        )
      : 0;
  const tailsSelfMatch = text.match(
    /(?:if tails|if both (?:of them )?are tails)[^.]*(?:also )?do(?:es)? (\d+) damage to (?:itself|yourself)/
  );
  const tailsSelf = tailsSelfMatch ? parseInt(tailsSelfMatch[1], 10) || 0 : 0;
  // "If tails, this attack does nothing" (e.g. Fly): tails zeroes the whole
  // attack, not just a bonus/self-damage component.
  const tailsFizzles = /if tails, this attack does nothing/.test(text);
  let selfDamage = 0;
  // Tapu Koko ex Supercell Slam (customhb-126, set.json record): "If this attack does not Knock Out your
  // opponent's Active Pokémon, this Pokémon also does 80 damage to itself." The recoil needs the
  // Knock Out result, which only attack-effect knows: it adds this when the Defending Pokémon survives.
  let selfDamageUnlessKo = 0;
  if (
    (headsBonus > 0 || tailsSelf > 0 || tailsFizzles) &&
    /flip a coin|flip \d+ coins?/.test(text)
  ) {
    if (tailsSelf > 0 && !components.includes('self-damage')) {
      components.push('self-damage');
    }
    if (ctx.coin === 'heads') {
      total += headsBonus;
      components.push('coin');
      notes.push(`coin: heads → +${headsBonus}`);
    } else if (ctx.coin === 'tails') {
      if (tailsFizzles) {
        total = 0;
        components.push('coin');
        notes.push('coin: tails → attack does nothing');
      } else {
        selfDamage += tailsSelf || amount(text, /do (\d+) damage to yourself/);
        // High Jump Kick: "If tails, this attack does no damage and this Pokémon does 60 damage to itself."
        if (/if tails, this attack does no damage/.test(text)) total = 0;
        components.push('coin');
        notes.push(`coin: tails → ${selfDamage} to self`);
      }
    } else {
      notes.push('coin flip pending — pass ctx.coin to resolve');
    }
  } else if (
    /flip a coin|flip \d+ coins?|a coin/.test(text) &&
    !components.includes('per-heads')
  ) {
    components.push('coin');
    notes.push(`coin: ${ctx.coin || 'pending'} (attack effect)`);
  }

  // Alolan Graveler Rolling Tackle (customhb): "This attack does 20 more damage each time it is
  // used" — once for each earlier use by this Pokémon (ctx.earlierUses).
  const perUse = /this attack does (\d+) more damage each time it is used/.exec(text);
  if (perUse && typeof ctx.earlierUses === 'number') {
    total += Number(perUse[1]) * ctx.earlierUses;
    if (!components.includes('per-each')) components.push('per-each');
    notes.push(`+ ${perUse[1]} × ${ctx.earlierUses} (earlier uses)`);
  }

  // Recoil / self-damage (printed text specifies damage dealt to this Pokémon)
  const perCounterSelf = amount(
    text,
    /(?:this pok[ée]mon|it) (?:also )?does (\d+) damage to itself for each damage counter on it/
  );
  if (perCounterSelf > 0) {
    // The server ctx carries damage points in attackerDamage and counters in attackerDamageCounters.
    const counters = ctx.attackerDamageCounters ?? ctx.attackerDamage ?? 0;
    selfDamage += perCounterSelf * counters;
    if (!components.includes('self-damage')) components.push('self-damage');
    notes.push(
      `${perCounterSelf} damage to self per counter (${counters} counters = ${selfDamage})`
    );
  } else {
    const directSelfDamage = amount(
      text,
      /(?:this pok[ée]mon|it) (?:also )?does (\d+) damage to itself/
    );
    // Electrode Ion Blast: "You may do 40 damage plus 60 more damage. If you do, Electrode does
    // 100 damage to itself." — the recoil is part of the accepted offer.
    const selfSentence = text.split(/(?<=\.)\s+/).find((s) => /does \d+ damage to itself/.test(s)) || '';
    const declinedRecoil = /^if you do,/.test(selfSentence) && ctx.optionalCostPaid !== true;
    // Alolan Golem Electromagnetic Catapult (customhb): "Flip 4 coins. … This Pokémon does 70
    // damage to itself for each tails."
    const perTails = /does \d+ damage to itself for each tails/.test(selfSentence);
    if (directSelfDamage > 0 && /^if this attack does not knock out your opponent's active pok[ée]mon,/.test(selfSentence)) {
      selfDamageUnlessKo = directSelfDamage;
    } else if (
      directSelfDamage > 0 &&
      !declinedRecoil &&
      !perTails &&
      !/if tails|if both of them are tails/.test(text)
    ) {
      selfDamage += directSelfDamage;
    }
    const flipCount = Number(/\bflip (\d+) coins\b/.exec(text)?.[1]);
    if (perTails && flipCount > 0 && typeof headsCount === 'number') {
      selfDamage += directSelfDamage * Math.max(0, flipCount - headsCount);
    }
  }
  // Beldum Metal Charge / Gengar V Pain Explosion: "Put 3 damage counters on this Pokémon."
  const selfCounters = /(?:^|\. )put (\d+) damage counters? on this pok[ée]mon\./.exec(text);
  if (selfCounters) selfDamage += Number(selfCounters[1]) * 10;
  // customhb Hisuian Arcanine V Head Smash: "Flip a coin. If heads, put 6 damage counters on this Pokémon."
  const headsSelfCounters = /(?:^|\. )if heads, put (\d+) damage counters? on this pok[ée]mon\./.exec(text);
  if (headsSelfCounters && ctx.coin === 'heads') selfDamage += Number(headsSelfCounters[1]) * 10;
  // Lt. Surge's Raticate Focus Energy doubles the next Double-edge's recoil (attack-damage-context.mjs).
  if (ctx.selfDamageDoubled) selfDamage *= 2;
  if (ctx.selfDamageDoubled) selfDamageUnlessKo *= 2;
  if (selfDamage > 0) {
    if (!components.includes('self-damage')) components.push('self-damage');
    notes.push(`${selfDamage} damage to self`);
  }
  if (selfDamageUnlessKo > 0) {
    if (!components.includes('self-damage')) components.push('self-damage');
    notes.push(`${selfDamageUnlessKo} damage to self unless the Defending Pokémon is Knocked Out`);
  }

  // ── Side effects (reported, never executed) ──
  let bench = 0;
  if (
    text &&
    /benched pok[ée]mon|your bench/.test(text) &&
    /damage|do(?:es)? \d/.test(text)
  ) {
    // Only damage done TO a Benched Pokémon: "… 10 more damage for each Kabuto … on your Bench"
    // (Kabuto Work Together) counts the Bench, it does not hit it.
    bench = amount(text, /(?:also )?do(?:es)? (\d+) damage to [^.]*bench/);
    if (bench > 0) components.push('bench');
  }
  let heal = 0;
  // Heal family (audit B): "Heal N damage from …" removes N damage; "remove N damage
  // counter(s)" removes N × 10. The target (attacker / defender / all) is resolved
  // separately by healTarget().
  const healRe = /(?:heal|remove) (?:up to )?(\d+) damage( counters?)?/;
  // "At the end of your next turn, heal 100 damage …" (Jirachi Wish) is atkDeferredActiveHeal.
  const healMatch = text && !/\bat the end of your next turn, heal \d+ damage/.test(text) ? healRe.exec(text) : null;
  if (healMatch) {
    heal = amount(text, healRe) * (healMatch[2] ? 10 : 1);
    if (heal > 0) components.push('heal');
  }

  // Archaludon Extended Arms: the accepted offer is the choice to deal no damage this turn.
  if (FORGO_DAMAGE_CLAUSE.test(text)) {
    if (ctx.optionalCostPaid === true) {
      total = 0;
      components.push('forgone');
      notes.push('no damage (chosen)');
    } else {
      notes.push('damage dealt (not forgone)');
    }
  }

  const resolved =
    !/(coin flip pending)/.test(notes.join(' ')) &&
    !/resolve the printed (condition|amount|count)/.test(notes.join(' '));

  return {
    base,
    total,
    components,
    notes,
    bench,
    heal,
    selfDamage,
    selfDamageUnlessKo,
    resolved,
  };
}

// Several "N more damage for each <Name> in play" clauses in one sentence, both sides
// ("(both yours and your opponent's)"). Null unless the sentence lists two or more names.
function namedInPlayClauses(text) {
  const sentence = /this attack does (\d+) more damage for each [^.]* in play[^.]*\(both yours and your opponent's\)/.exec(text)?.[0];
  if (!sentence) return null;
  const clauses = [...sentence.matchAll(/(\d+) more damage (?:for each )?([a-z][a-z' -]*?) in play/g)].map((m) => ({
    per: Number(m[1]),
    name: m[2].trim(),
  }));
  return clauses.length >= 2 && clauses.every((c) => !/pok[ée]mon/.test(c.name)) ? clauses : null;
}

// ── §D heal family helpers (pure — execution happens in attack()) ──
// Who receives the heal, from the printed text: "Defending Pokémon" →
// defender; otherwise the common "your Active Pokémon" / self form.
export function healTarget(attackText) {
  const t = String(attackText || '').toLowerCase();
  if (/(heal|remove)[^.]*defending pok[ée]mon/.test(t)) return 'defender';
  // "Heal N damage from each/all of your Pokémon" (audit B) → heals every one
  // of your Pokémon, not just the Active (Ethan's Ho-Oh / Shining Feathers).
  if (/(heal|remove)[^.]*(?:each|all) of your pok[ée]mon/.test(t)) return 'all';
  return 'attacker';
}

// How many counters a heal of `heal` removes from a Pokémon currently holding
// `current` counters. Plan only — the caller applies it to the DOM.
export function planHeal(current, heal) {
  const removed = Math.max(0, Math.min(heal, current));
  return {
    removed,
    zeroOut: removed > 0 && removed === current,
    remaining: current - removed,
  };
}

// Which benched Pokémon an attack's bench damage applies to (taxonomy §D
// bench family), given how many benched Pokémon the opponent has. Pure.
//   0 benched → null (no valid target; caller announces the fizzle)
//   1 benched → 0   (auto-apply to that Pokémon)
//   2+ benched → -1 (caller applies to the first and announces the heuristic;
//                   a picker is a separate UI concern)
export function planBenchTarget(benchCount) {
  const n = Math.max(0, Number(benchCount) || 0);
  if (n === 0) return null;
  return n === 1 ? 0 : -1;
}

// Number of cards to draw from attack text (taxonomy §D draw family).
// Matches "draw/draws N card(s)", singular "draw a card", or attack named "Collect";
// returns 0 when the text has no such clause. Pure.
export function drawCount(attackText) {
  let text = '';
  let name = '';
  if (typeof attackText === 'object' && attackText !== null) {
    text = String(attackText.text || attackText.effect || '');
    name = String(attackText.name || '');
  } else {
    text = String(attackText || '');
  }
  if (/draw\s+cards\s+until\s+you have\s+\d+\s+cards?/i.test(text)) return 0;
  // "Your opponent draws a card" (Comfey Sweet Kiss) is the opponent's draw, not the attacker's.
  text = text.replace(/\byour opponent\b[^.]*?\bdraws?\b[^.]*/gi, '');
  const m = /draws?\s+(\d+)\s+cards?/i.exec(text);
  if (m) return Math.max(0, parseInt(m[1], 10));
  if (
    /draws?\s+(?:a|an|the|1)\s+cards?/i.test(text) ||
    /draws?\s+(?:a|an)\s+card\b/i.test(text)
  )
    return 1;
  if (
    /^collect$/i.test(text.trim()) ||
    /^collect$/i.test(name.trim()) ||
    /\bcollect\b/i.test(text)
  )
    return 1;
  return 0;
}

// Draw-until target hand size (taxonomy §D draw-until family). Pure.
// Same pattern as attack-effects draw-until / trainer-effects drawUntil.
export function drawUntilTarget(attackText) {
  const m = /draw\s+cards\s+until\s+you have\s+(\d+)\s+cards?/i.exec(
    String(attackText || '')
  );
  return m ? Math.max(0, parseInt(m[1], 10)) : 0;
}

// Number of Energy cards to attach from attack text (taxonomy §D attach
// family). Matches "attach … Energy" clauses; an unnumbered clause attaches
// 1 (the common printed form). Returns 0 when the text has no such clause.
// Pure.
export function attachEnergyCount(attackText) {
  const m = /attach(?:es)?\b[^.;]*?(\d+)?\s*Energy/i.exec(
    String(attackText || '')
  );
  if (!m) return 0;
  return m[1] ? Math.max(1, parseInt(m[1], 10)) : 1;
}

// Whether attack text contains a "switch your Active" clause (taxonomy §D
// switch family). Matches the common printed forms: "switch your Active
// Pokémon with …", "then switch your Active", "you may switch your Active".
// Only applied to attack text (abilities are classified separately).
// Pure.
export function switchClause(attackText) {
  return /switch your (?:active|bench|pok[ée]mon)/i.test(
    String(attackText || '')
  );
}

// Whether attack text moves attached Energy to a Benched Pokémon (taxonomy §D
// move-energy family). Matches Wheel Pass: "Move an Energy from this Pokémon
// to 1 of your Benched Pokémon". Pure.
export function moveEnergyClause(attackText) {
  const text = String(attackText || '').replace(/[‘’]/g, "'");
  return (
    /move an? energy from this pok[ée]mon/i.test(text) ||
    (/move\b[^.;]*\benergy\b/i.test(text) &&
      /benched pok[ée]mon|your bench/i.test(text)) ||
    (/move\b[^.;]*\benergy\b/i.test(text) &&
      /opponent's pok[ée]mon/i.test(text)) ||
    /move any amount of (?:\{[a-zA-Z]\} )?energy from your pok[ée]mon to your other pok[ée]mon/i.test(
      text
    )
  );
}

// Whether attack text reveals the opponent's hand (taxonomy §D reveal-hand
// family). Matches Silent Wing: "Your opponent reveals their hand". Pure.
export function revealHandClause(attackText) {
  return /your opponent reveal(?:s)? (?:their )?hand/i.test(
    String(attackText || '')
  );
}

// Whether attack text Knocks Out the opponent's Active when it has a Special
// Condition (taxonomy §D conditional-ko family). Matches Abyss Eye. Pure.
export function conditionalKoClause(attackText) {
  const text = String(attackText || '').replace(/[‘’]/g, "'");
  if (
    /if your opponent's active pok[ée]mon is affected by a special condition/i.test(
      text
    ) &&
    /knocked out/i.test(text)
  ) {
    return true;
  }
  if (
    /if your opponent's active pok[ée]mon is a basic pok[ée]mon/i.test(text) &&
    /knocked out/i.test(text)
  ) {
    return true;
  }
  if (
    /if your opponent's active pok[ée]mon has any special energy attached/i.test(
      text
    ) &&
    /knocked out/i.test(text)
  ) {
    return true;
  }
  if (/both active pok[ée]mon are knocked out/i.test(text)) {
    return true;
  }
  if (/exactly \d+ damage counters?/.test(text) && /knocked out/i.test(text)) {
    return true;
  }
  if (/least hp remaining/.test(text) && /knocked out/i.test(text)) {
    return true;
  }
  if (
    /knock out 1 of your opponent's pok[ée]mon that has exactly \d+ damage counters/i.test(
      text
    )
  ) {
    return true;
  }
  return false;
}

// ── extra Prize on Knock Out (design 036 A3) ────────────────────────────────
// "If your opponent's Pokémon is Knocked Out by damage from this attack, take N more
// Prize card(s)." The clause's subject narrows which Knock Out pays: the generic wording,
// Basic Pokémon, Pokémon-GX/-EX, Mega Evolution Pokémon, or the Defending Pokémon ("…by
// this attack" — Cresselia LV.X Moon Skip). The delayed "During your next turn, if the
// Defending Pokémon is Knocked Out…" wording is a marker (attack-markers.mjs), and the
// damage-scaling "If you have more Prize cards remaining" wording never matches. Pure.
const PRIZE_ON_KO_CLAUSES = [
  [
    /(?:1 of )?your opponent's pok[ée]mon-gx or pok[ée]mon-ex is knocked out (?:by damage from this attack|by this attack), take (a|\d+) more prize cards?/,
    'gx-ex',
  ],
  [
    /your opponent's mega evolution pok[ée]mon is knocked out (?:by damage from this attack|by this attack), take (a|\d+) more prize cards?/,
    'mega',
  ],
  [
    /your opponent's basic pok[ée]mon is knocked out (?:by damage from this attack|by this attack), take (a|\d+) more prize cards?/,
    'basic',
  ],
  [
    /(?:1 of )?your opponent's pok[ée]mon is knocked out (?:by damage from this attack|by this attack), take (a|\d+) more prize cards?/,
    null,
  ],
  [
    /the defending pok[ée]mon is knocked out (?:by damage from this attack|by this attack), take (a|\d+) more prize cards?/,
    null,
  ],
  // Beedrill Fell Stinger (customhb): "If this attack knocks out the Defending Pokémon, take an
  // additional Prize card".
  [
    /if this attack knocks out the defending pok[ée]mon, take (an?|\d+) (?:additional|more) prize cards?/,
    null,
  ],
];

/**
 * @param {string} attackText Printed attack effect text
 * @returns {{count: number, filter?: {ruleBox: 'basic'|'gx-ex'|'mega'}}|null}
 */
export function parsePrizeOnKo(attackText) {
  const text = lower(attackText).replace(/\s+/g, ' ');
  if (!text) return null;
  // Pheromosa & Buzzwole-GX Beast Game-GX: "If this Pokémon has at least 7 extra Energy …, take
  // 3 more Prize cards instead." reduce.mjs checks the condition when it pays.
  const instead = /(?:^|\. )if ([^,]+), take (\d+) more prize cards? instead/.exec(text);
  for (const [re, ruleBox] of PRIZE_ON_KO_CLAUSES) {
    const m = re.exec(text);
    if (!m) continue;
    return {
      count: parseInt(m[1], 10) || 1,
      ...(ruleBox ? { filter: { ruleBox } } : {}),
      ...(instead ? { instead: { condition: instead[1], count: Number(instead[2]) } } : {}),
    };
  }
  return null;
}

/** The A3 rule-box labels a Knock Out victim can match: basic / gx-ex / mega. */
export function prizeRuleBoxes(card) {
  if (!card) return [];
  const boxes = [];
  if (isBasicPokemon(card)) boxes.push('basic');
  if (isGxCard(card) || isExCard(card)) boxes.push('gx-ex');
  if (isMegaCard(card)) boxes.push('mega');
  return boxes;
}

/** Whether a `{ruleBox}` filter accepts the victim's labels (a missing filter accepts all). */
export function prizeFilterMatches(filter, ruleBoxes) {
  return !filter || (ruleBoxes || []).includes(filter.ruleBox);
}

/** Exact damage-counter threshold for conditional KO (e.g. exactly 6 counters). */
export function exactCounterKoThreshold(attackText) {
  const m = /exactly (\d+) damage counters?/i.exec(String(attackText || ''));
  return m ? Math.max(0, parseInt(m[1], 10)) : null;
}

/** Place N damage counters on the Attacking Pokémon (redirect-damage family). */
export function redirectDamageCount(attackText) {
  const m = /place (\d+) damage counters? on the attacking pok[ée]mon/i.exec(
    String(attackText || '')
  );
  return m ? Math.max(0, parseInt(m[1], 10)) : 0;
}

/** Place N counters on opponent Active per card in your hand (hand-scaling). */
export function handScalingDamage(attackText) {
  const m =
    /place (\d+) damage counters? on your opponent's active pok[ée]mon for each card in your hand/i.exec(
      String(attackText || '')
    );
  return m ? Math.max(0, parseInt(m[1], 10)) : 0;
}

/** Put attached Energy from this Pokémon into your hand (return-energy). */
export function returnEnergyClause(attackText) {
  return /put (?:\d+|an?) [^.]*energy[^.]*attached to this pok[ée]mon into your hand/i.test(
    String(attackText || '')
  );
}

export function returnEnergyCount(attackText) {
  const text = String(attackText || '').replace(/[‘’]/g, "'");
  const m = /put (\d+)/i.exec(text);
  if (m) return Math.max(1, parseInt(m[1], 10));
  return /put an energy/i.test(text) ? 1 : 1;
}

/**
 * Optional return-energy-for-damage clause (Mega Greninja ex — Ninja Spinner):
 * "You may put a {W} Energy attached to this Pokémon into your hand and have
 * this attack do 80 more damage." The Energy return is the player's choice; the
 * bonus applies only when they choose it. Returns `{ count, energyType, bonus }`
 * or null when the attack has no such clause. Pure.
 */
export function returnEnergyBonusClause(attackText) {
  const m =
    /you may put (?:\d+|an?) (?:\{([a-z])\} )?energy[^.]*?attached to this pok[ée]mon into your hand and have this attack do (\d+) more damage/i.exec(
      String(attackText || '')
    );
  if (!m) return null;
  return {
    count: 1,
    energyType: energyTypeOf(m[1]),
    bonus: Math.max(0, parseInt(m[2], 10) || 0),
  };
}

/** Damage ignores Weakness and Resistance (immunity family). */
export function immunityClause(attackText) {
  return /isn't affected by|is not affected by|not affected by (?:any )?(?:weakness|resistance)/i.test(
    String(attackText || '')
  );
}

/** Heal self for damage dealt this attack (mirror-heal family). */
export function mirrorHealClause(attackText) {
  return /heal from this pok[ée]mon the same amount of damage you did/i.test(
    String(attackText || '')
  );
}

/** Copy another Pokémon's attack (copy-attack family). Returns target scope or null. */
export function copyAttackScope(attackText) {
  const t = String(attackText || '').toLowerCase();
  if (
    !/choose 1 of .* attacks and use it as this attack/.test(t) &&
    !/choose an attack from .* and use it as this attack/.test(t)
  ) {
    return null;
  }
  if (/benched n's pok[ée]mon/.test(t)) return 'own-bench-ns';
  if (/opponent's active tera/.test(t)) return 'opp-active-tera';
  if (/opponent's active/.test(t)) return 'opp-active';
  if (/opponent's pok[ée]mon in play/.test(t)) return 'opp-in-play';
  return 'unknown';
}

/** Retaliate/thorns: counters on Attacking Pokémon if damaged next turn. */
export function retaliateCount(attackText) {
  const t = String(attackText || '').replace(/[‘’]/g, "'");
  if (
    !/if this pok[ée]mon is damaged by an attack/i.test(t) ||
    !/put (\d+ )?damage counters on the attacking pok[ée]mon/i.test(t)
  ) {
    return 0;
  }
  const m = /put (\d+) damage counters/i.exec(t);
  return m ? Math.max(0, parseInt(m[1], 10)) : 0;
}

/** Put this Pokémon and attachments into your hand. */
export function returnSelfClause(attackText) {
  const t = String(attackText || '').replace(/[‘’]/g, "'");
  return (
    /put this pok[ée]mon and all attached cards into your hand/i.test(t) ||
    /put 1 of your benched pok[ée]mon and all attached cards into your hand/i.test(
      t
    )
  );
}

/** Deferred damage at end of opponent's next turn. */
export function deferredDamageCount(attackText) {
  const m =
    /at the end of your opponent's next turn, put (\d+) damage counters/i.exec(
      String(attackText || '')
    );
  return m ? Math.max(0, parseInt(m[1], 10)) : 0;
}

/** Look at top N of opponent's deck. */
export function lookOpponentDeckCount(attackText) {
  const m = /look at the top (\d+) cards of your opponent's deck/i.exec(
    String(attackText || '')
  );
  return m ? Math.max(0, parseInt(m[1], 10)) : 0;
}

/** Look at top N of your own deck. */
export function lookOwnDeckCount(attackText) {
  const t = String(attackText || '').replace(/[‘’]/g, "'");
  if (/opponent's deck/i.test(t)) return 0;
  const m = /look at the top (\d+) cards of your deck/i.exec(t);
  return m ? Math.max(0, parseInt(m[1], 10)) : 0;
}

/** Each player draws N cards. */
export function eachPlayerDrawCount(attackText) {
  const m = /each player draws (\d+) cards?/i.exec(String(attackText || ''));
  return m ? Math.max(0, parseInt(m[1], 10)) : 0;
}

/**
 * Put/place damage counters on opponent Pokémon. `scope: 'bench'` when the text names the
 * Bench (Dragapult ex Phantom Dive, Ting-Lu ex Land Scoop, Reuniclus Cell Fork).
 */
export function opponentCounterClause(attackText) {
  // Older prints name "the Defending Pokémon" (Shedinja Curse and Deceive).
  const t = String(attackText || '')
    .replace(/[‘’]/g, "'")
    .replace(/\bthe defending pok[ée]mon\b/gi, "your opponent's Active Pokémon")
    // Wobbuffet Shadow Tag: counters placed "at the end of your opponent's next turn" are a
    // timed marker (attack-steps.mjs), not this attack's counters.
    .replace(/[^.]*at the end of your opponent's next turn\./gi, '')
    // Delibird Souvenir's coin tiers ("If 1 of them is heads, put 4 damage counters …") are not
    // an unconditional placement; Magneton Electric Blast's reminder "(For example, … put 1
    // damage counter on 1 of your opponent's Benched Pokémon …)" is not one either.
    .replace(/[^.]*\bif (?:\d+|all|none) of them (?:is|are) (?:heads|tails)[^.]*\./gi, '')
    // Primarina Sparkling Aria (customhb-1364): an optional placement the counters-then-cure step runs.
    .replace(/[^.]*\bis affected by any special conditions?, you may (?:place|put) \d+ damage counters?[^.]*\./gi, '')
    .replace(/\s*\([^)]*\)/g, '');
  let m =
    /choose (\d+) of your opponent's (benched )?pok[ée]mon and put (\d+) damage counters? on each/i.exec(
      t
    );
  if (m) {
    return {
      mode: 'multi',
      targets: parseInt(m[1], 10) || 1,
      count: parseInt(m[3], 10) || 0,
      ...(m[2] ? { scope: 'bench' } : {}),
    };
  }
  m = /(?:place|put) (\d+) damage counters? on 1 of your opponent's benched pok[ée]mon/i.exec(t);
  if (m) return { mode: 'any', count: parseInt(m[1], 10) || 0, scope: 'bench' };
  m = /(?:place|put) (\d+) damage counters? on your opponent's benched pok[ée]mon in any way/i.exec(t);
  if (m) return { mode: 'any', count: parseInt(m[1], 10) || 0, scope: 'bench', anyWay: true };
  m =
    /(?:place|put) (\d+) damage counters? on your opponent's active pok[ée]mon/i.exec(
      t
    );
  if (m) return { mode: 'active', count: parseInt(m[1], 10) || 0 };
  m =
    /(?:place|put) (\d+) damage counters? on 1 of your opponent's pok[ée]mon/i.exec(
      t
    );
  if (m) return { mode: 'any', count: parseInt(m[1], 10) || 0 };
  m =
    /(?:place|put) (\d+) damage counters? on your opponent's pok[ée]mon in any way/i.exec(
      t
    );
  if (m) return { mode: 'any', count: parseInt(m[1], 10) || 0 };
  return null;
}

/** Devolve a single opponent Active if evolved. */
export function devolveActiveClause(attackText) {
  return (
    /if your opponent's active pok[ée]mon is an evolved pok[ée]mon/i.test(
      String(attackText || '')
    ) && /devolve it by putting/i.test(String(attackText || ''))
  );
}

/** Both Active Pokémon are Knocked Out. */
export function bothActiveKoClause(attackText) {
  return /both active pok[ée]mon are knocked out/i.test(
    String(attackText || '')
  );
}

/** KO if opponent Active has Special Energy attached. */
export function specialEnergyKoClause(attackText) {
  const t = String(attackText || '').replace(/[‘’]/g, "'");
  return (
    /if your opponent's active pok[ée]mon has any special energy attached/i.test(
      t
    ) && /knocked out/i.test(t)
  );
}

/** Next-turn named attack bonus (Echoed Voice, Meteor Mash, …). */
export function nextTurnBonusClause(attackText) {
  const m =
    /during your next turn, this pok[ée]mon's ([^.]+?) attack does (\d+) more damage/i.exec(
      String(attackText || '')
    );
  if (!m) return null;
  return { attackName: m[1].trim(), bonus: parseInt(m[2], 10) || 0 };
}

/** Devolve each opponent evolved Pokémon. */
export function devolveOpponentClause(attackText) {
  return /devolve each of your opponent's evolved pok[ée]mon/i.test(
    String(attackText || '')
  );
}

/** Recovers from all Special Conditions. */
export function recoverAllStatusClause(attackText) {
  return /recovers from all special conditions/i.test(String(attackText || ''));
}

/** Remaining HP cap for damage placement. */
export function hpCapRemaining(attackText) {
  const m = /until its remaining hp is (\d+)/i.exec(String(attackText || ''));
  return m ? Math.max(0, parseInt(m[1], 10)) : null;
}

/** Return opponent Active Energy to their hand. */
export function returnOpponentEnergyClause(attackText) {
  return /put .* energy attached to your opponent's active pok[ée]mon into their hand/i.test(
    String(attackText || '')
  );
}

export function returnOpponentEnergyCount(attackText) {
  const m = /put (\d+) energy/i.exec(String(attackText || ''));
  return m ? Math.max(1, parseInt(m[1], 10)) : 1;
}

/** Bench exact-counter KO threshold. */
export function benchExactKoThreshold(attackText) {
  const m =
    /knock out 1 of your opponent's pok[ée]mon that has exactly (\d+) damage counters/i.exec(
      String(attackText || '')
    );
  return m ? Math.max(0, parseInt(m[1], 10)) : null;
}

/** Whether attack text carries a "Once during your turn" clause (taxonomy §D
 * once-per-turn family). Matches the common printed forms: "Once during your
 * turn: …", "Once during your turn, you may …". Only applied to attack text;
 * ability-side once-per-turn tracking is handled by the rules-state flag map.
 * Pure.
 */
export function oncePerTurnClause(attackText) {
  return /once during your turn/i.test(String(attackText || ''));
}

// Whether an attack is a GX attack (App. 19): the printed name carries the GX
// marker as its final token ("Blaze Burn GX", "Double Blaze-GX"). A player may
// use only one GX attack per game; this is the classifier that gate reads.
export function isGxAttack(attack) {
  const name = typeof attack === 'string' ? attack : String(attack?.name ?? '');
  return /(?:^|[\s-])GX$/i.test(name.trim());
}

// Whether an attack is a VSTAR Power attack (App. 9): its text carries the once-per-game marker —
// corpus "(You can't use more than 1 VSTAR Power in a game.)", TCGdex "(Can't use more than 1
// VSTAR Power per game.)". Read from the attack itself so a copied attack keeps it (design 049).
export function isVstarPowerAttack(attack) {
  return /more than 1 VSTAR Power/i.test(String(attack?.text ?? attack?.effect ?? ''));
}

// Per-Pokémon spread damage to a whole Bench, per side. Matches "Do 10 damage to each of your
// opponent's Benched Pokémon", "20 damage to all of your opponent's Benched Pokémon", the
// self-recoil "30 damage to each of your Benched Pokémon" and "10 damage to each Benched
// Pokémon (both yours and your opponent's)". An unowned "each Benched Pokémon" is the
// opponent's. Pure.
function benchSpreadClauses(attackText) {
  const text = String(attackText || '').replace(/[‘’]/g, "'");
  const clauses = [];
  const re = /(\d+)\s*damage\s+to\s+(?:each|every|all)\b([^.;()]*?)benched pok[ée]mon(\s*\(both yours and your opponent's\))?/gi;
  for (const m of text.matchAll(re)) {
    const owner = m[2].toLowerCase();
    // Aggron V Earthquake (customhb-147, set.json record): "each of your and your opponent's Benched Pokémon".
    const both = Boolean(m[3]) || /\byour and your opponent's\b/.test(owner);
    const own = both || (/\byour\b/.test(owner) && !owner.includes("opponent's"));
    // Primal Groudon ex Precipice Blades (customhb-1343, set.json record): "… to each of your opponent's Benched
    // Pokémon for each {W} Energy attached to that Pokémon." The amount scales per victim.
    const perEnergy = /^\s+for each (?:\{([a-z])\} )?energy attached to that pok[ée]mon/i.exec(
      text.slice(m.index + m[0].length)
    );
    clauses.push({
      amount: Math.max(0, parseInt(m[1], 10)),
      own,
      opponent: both || !own,
      ...(perEnergy ? { perAttachedEnergy: (perEnergy[1] || '').toUpperCase() } : {}),
    });
  }
  // customhb Kyurem VMAX Max Hailstorm (swsh11-049, set.json record customhb-1312): "This attack does 10
  // damage to your opponent's Benched Pokémon for each Energy discarded in this way." Every Benched
  // Pokémon takes 10 per discarded Energy; the Active keeps the printed damage.
  for (const m of text.matchAll(PER_DISCARD_BENCH_SPREAD)) {
    clauses.push({ amount: Math.max(0, parseInt(m[1], 10)), own: false, opponent: true, perDiscard: true });
  }
  return clauses;
}

const PER_DISCARD_BENCH_SPREAD =
  /(\d+)\s*damage\s+to\s+your\s+opponent's\s+benched\s+pok[ée]mon\s+for\s+each\s+(?:\{[a-z]\}\s+|basic\s+)?energy\s+(?:cards?\s+)?(?:you\s+)?discard(?:ed)?(?:\s+in\s+this\s+way)?/gi;

/** True when the Bench spread scales with the Energy discarded as the attack's cost. */
export function benchSpreadPerDiscard(attackText) {
  return benchSpreadClauses(attackText).some((c) => c.opponent && c.perDiscard);
}

/**
 * Precipice Blades: the Bench spread scales with the Energy on each victim. Returns the counted
 * type letter ('' for any Energy), or null when the spread is flat.
 */
export function benchSpreadPerAttachedEnergy(attackText) {
  const clause = benchSpreadClauses(attackText).find((c) => c.opponent && c.perAttachedEnergy !== undefined);
  return clause ? clause.perAttachedEnergy : null;
}

// Damage to each of the OPPONENT's Benched Pokémon. Returns 0 when the text has no such
// clause OR the clause is unnumbered (caller announces the fizzle rather than guessing).
export function allBenchDamage(attackText) {
  return benchSpreadClauses(attackText).find((c) => c.opponent)?.amount || 0;
}

/**
 * Design 036 A9: "This attack does N damage to each of your opponent's Pokémon [filter]" and
 * the old "Does N damage to each Defending Pokémon" (the Active only). A sentence-leading
 * clause, or a coin-gated one (Chingling Uproar: "If heads, … to each …", `gate`). Pure.
 * @returns {{ amount: number, activeOnly: boolean, filter: object, gate?: string }|null}
 */
export function eachPokemonDamage(attackText) {
  const text = String(attackText || '')
    .replace(/[‘’]/g, "'")
    .toLowerCase()
    .replace(/pokemon/g, 'pokémon');
  // Mega Zygarde ex Nullifying Zero: "For each of your opponent's Pokémon, flip a coin. If heads,
  // this attack does 150 damage to that Pokémon." One flip per Pokémon (reduce.mjs).
  const perTarget =
    /(?:^|\.\s+)for each of your opponent's pokémon, flip a coin\. if heads, this attack does (\d+) damage to that pokémon/.exec(
      text
    );
  if (perTarget) return { amount: Number(perTarget[1]), activeOnly: false, filter: {}, perTargetCoin: true };
  // Pichu [Neo Genesis 12] Zzzap: "Does 20 damage to each Pokémon in play that has a Pokémon
  // Power."; Pupitar [Neo Discovery 45] Dust Devil: "Does 10 damage to each non-{F} Pokémon in
  // play." Both sides, the attacker too when it matches.
  // Pupitar [Celestial Storm 75] Dust Devil: "This attack does 20 damage to each non-Fighting
  // Pokémon (both yours and your opponent's)." (TCGdex spells the type.)
  const inPlay =
    /(?:^|\.\s+)does (\d+) damage to each (?:non-\{([a-z])\} )?pokémon in play( that has a pokémon power)?\./.exec(text) ||
    /(?:^|\.\s+)this attack does (\d+) damage to each non-\{([a-z])\} pokémon \(both yours and your opponent's\)()/.exec(
      symbolizeTypeWords(text).toLowerCase()
    );
  if (inPlay) {
    const [, amount, exceptType, power] = inPlay;
    const filter = {
      ...(exceptType ? { excludeTypes: [TYPE_LETTER[exceptType]] } : {}),
      ...(power ? { hasPokemonPower: true } : {}),
    };
    return { amount: Number(amount), activeOnly: false, filter, bothSides: true };
  }
  const m = /(?:^|\.\s+)(?:if (heads|tails), )?(for each energy (?:card )?you discard(?:ed)?(?: in this way)?, )?(?:this attack )?(?:also )?does (\d+) damage to each (of your opponent's pokémon|defending pokémon|pokémon)([^.(]*)(\(both yours and your opponent's\))?/.exec(
    text
  );
  if (!m) return null;
  const [, gate, leadingPerDiscard, amount, scope, fullTail, both] = m;
  // customhb Tapu Lele GX Expanding Force: "… does 20 damage to each of your opponent's Pokémon for
  // each Energy you discard in this way." The per-discard phrase after the target, as Surf's before it.
  const trailing = /\s+for each (?:\{[a-z]\} )?(?:basic )?energy (?:card )?you discard(?:ed)?(?: in this way)?\s*$/.exec(fullTail);
  const perDiscard = leadingPerDiscard || trailing;
  const rawTail = trailing ? fullTail.slice(0, trailing.index) : fullTail;
  const gated = { ...(gate ? { gate } : {}), ...(perDiscard ? { perDiscard: true } : {}) };
  const tail = rawTail.trimEnd();
  if (scope === 'defending pokémon') return tail ? null : { amount: Number(amount), activeOnly: true, filter: {}, ...gated };
  // Manectric Power Wave: "each Pokémon that has any Poké-Powers (both yours and your opponent's)".
  const bothSides = scope === 'pokémon';
  if (bothSides && !both) return null;
  const filter = parseEachFilter(tail);
  return filter === undefined
    ? null
    : { amount: Number(amount), activeOnly: false, filter, ...(bothSides ? { bothSides } : {}), ...gated };
}

/**
 * Hisuian Samurott V Slice and Dice (customhb-1198): "This attack does 70 damage to each of your
 * opponent's Pokémon. This attack does 10 less damage for each Pokémon on your opponent's Bench."
 * The reduction is read off the each-damage amount (the printed header has no number to reduce).
 * @returns {{ per: number, unit: string }|null}
 */
export function eachDamageReduction(attackText) {
  const text = String(attackText || '').replace(/[‘’]/g, "'").toLowerCase();
  const m = /this attack does (\d+) less damage for each ([^.(]+)/.exec(text);
  return m ? { per: Number(m[1]), unit: m[2].trim() } : null;
}

// Damage the attack also does to each of the ATTACKER's own Benched Pokémon (recoil). Pure.
export function ownBenchDamage(attackText) {
  return benchSpreadClauses(attackText).find((c) => c.own)?.amount || 0;
}

// A printed attack clause that lets the player choose WHICH of the opponent's
// Pokémon take damage — "This attack does N damage to M of your opponent's
// Pokémon" / "…to 1 of your opponent's Benched Pokémon". Returns
// { kind: 'damage', amount, count, scope } or null. `scope` is 'bench' when the
// text names the Bench, otherwise 'any' (Active or Bench). Pure.
// The chosen Pokémon's description → a candidate filter reduce.mjs attackTargetOptions reads.
const TARGET_FILTERS = [
  [/^pok[ée]mon$/i, null],
  [/^pok[ée]mon that has any damage counters on it$/i, 'damaged'],
  [/^pok[ée]mon-gx or pok[ée]mon-ex$/i, 'gxOrEx'],
  [/^pok[ée]mon lv\.x$/i, 'lvx'],
];
const targetFilter = (phrase) => {
  const row = TARGET_FILTERS.find(([re]) => re.test(phrase.trim()));
  return row ? { filter: row[1] } : null;
};

export function attackTargetClause(attackText) {
  // TCGdex prints typographic apostrophes ("opponent’s"); normalize them so the
  // patterns below match the fetched card text (Dusk Shot et al.).
  const t = String(attackText || '').replace(/[‘’]/g, "'").replace(/\s+/g, ' ');
  // Gardevoir Telekinesis: the snipe and its Energy move are one step (atkSnipeMoveEnergy).
  if (/damage to 1 of your opponent's pok[ée]mon\. move an energy from that pok[ée]mon to another of their pok[ée]mon/i.test(t)) return null;
  // Aerodactyl GX Ancient Power GX: one pick per devolved Pokémon is the step's (atkDevolveBenchDamage).
  if (/for each pok[ée]mon you devolved in this way, this attack does \d+ damage to 1 of your opponent's pok[ée]mon/i.test(t)) return null;
  const withFilter = (clause, phrase) => {
    const described = targetFilter(phrase);
    if (!described) return null;
    return described.filter ? { ...clause, filter: described.filter } : clause;
  };
  // Arboliva ex Oil Salvo / Zeraora VSTAR: "Choose 1 of your opponent's Pokémon 6 times. … For
  // each time you chose a Pokémon, do 20 damage to it." One pick per hit, repeats allowed.
  const repeated =
    /choose 1 of your opponent's (pok[ée]mon(?:-gx or pok[ée]mon-ex)?) (\d+) times\.(?: \([^)]*\))? for each time you chose a pok[ée]mon, do (\d+) damage to it/i.exec(
      t
    );
  if (repeated) {
    return withFilter(
      {
        kind: 'damage',
        amount: Number(repeated[3]),
        count: 1,
        scope: 'any',
        distributable: true,
        remaining: Number(repeated[2]),
      },
      repeated[1]
    );
  }
  // Older wording (Raichu LV.X Voltage Shoot): "choose 1 of your opponent's Pokémon. This
  // attack does 80 to that Pokémon."; Aggron ex Split Bomb: "Choose 2 … This attack does 30
  // damage to each of them."; Shedinja Spike Wound: "… Pokémon that has any damage counters on it".
  const chosen =
    // Jumpluff Cottonweed Punch: "… For each heads, this attack does 30 damage to that Pokémon."
    // (targetClauseGate reads the coin gate).
    /choose (\d+) of your opponent's (benched )?(pok[ée]mon[^.]*?)\. (?:(?:for each|if) heads, )?this attack does (\d+)(?: damage)? to (?:that pok[ée]mon|each of them|each of those pok[ée]mon)/i.exec(
      t
    );
  if (chosen) {
    return withFilter(
      {
        kind: 'damage',
        amount: Math.max(0, parseInt(chosen[4], 10) || 0),
        count: Math.max(1, parseInt(chosen[1], 10) || 1),
        scope: chosen[2] ? 'bench' : 'any',
      },
      chosen[3]
    );
  }
  // Erika's Bellsprout Stretch Vine: "Choose 1 of your opponent's Benched Pokémon, and this
  // attack does 10 damage to it."; Gengar Dark Mind: "If your opponent has any Benched Pokémon,
  // choose 1 of them and this attack does 10 damage to it."
  const joined =
    /(?:choose (\d+) of your opponent's (benched )?pok[ée]mon,|if your opponent has any benched pok[ée]mon, choose 1 of them) and this attack does (\d+) damage to it/i.exec(
      t
    );
  if (joined) {
    return {
      kind: 'damage',
      amount: Number(joined[3]),
      count: Number(joined[1] || 1),
      scope: joined[2] || !joined[1] ? 'bench' : 'any',
    };
  }
  // Bronzong BREAK Metal Rain: "For each Energy card discarded in this way, choose 1 of your
  // opponent's Pokémon and do 30 damage to it." One pick per discarded card (reduce.mjs sets
  // `remaining` from the discard; repeats allowed).
  const perDiscard =
    /for each energy card discarded in this way, choose 1 of your opponent's pok[ée]mon and do (\d+) damage to it/i.exec(t);
  if (perDiscard) {
    return {
      kind: 'damage',
      amount: Number(perDiscard[1]),
      count: 1,
      scope: 'any',
      distributable: true,
      remaining: 0,
      remainingFromDiscard: true,
    };
  }
  // 7/108 Beedrill Swarming Sting: "This attack does 40 damage times the number of Beedrill you have
  // in play to 1 of your opponent's Pokémon." The count is read by the attack effect step.
  const perNamedCount =
    /does (\d+) damage times the (?:amount|number) of ([^.(]+?) to (\d+) of your opponent's pok[ée]mon/i.exec(t);
  if (perNamedCount && !/\benergy\b/i.test(perNamedCount[2])) {
    return { kind: 'damage', amount: Number(perNamedCount[1]), count: Number(perNamedCount[3]) || 1, scope: 'any' };
  }
  // Alolan Exeggutor-GX Tropical Head: "This attack does 20 damage times the amount of Energy
  // attached to this Pokémon to 1 of your opponent's Pokémon." reduce.mjs multiplies `amount`.
  // Corsola Bubble Shoot (sm7.5-27) prints the type: "… times the amount of Water Energy attached …".
  const perEnergy =
    /does (\d+) damage times the amount of (?:\{([a-z])\} )?energy attached to (?:this pok[ée]mon|[^.]+?) to 1 of your opponent's pok[ée]mon/i.exec(
      symbolizeTypeWords(t)
    );
  if (perEnergy) {
    return {
      kind: 'damage',
      amount: Number(perEnergy[1]),
      count: 1,
      scope: 'any',
      amountPerEnergy: true,
      ...(perEnergy[2] ? { amountPerEnergyType: perEnergy[2].toUpperCase() } : {}),
    };
  }
  // Dark Ivysaur Fury Strikes: "Your opponent puts 3 markers onto his or her Pokémon (divided as
  // he or she chooses). … this attack does 10 damage to each Pokémon for each marker on it." The
  // opponent places each 10 damage (`chooser: 'opponent'`).
  const markers =
    /your opponent puts (\d+) markers onto (?:his or her|their) pok[ée]mon \(divided as (?:he or she|they) chooses?\)\.(?: \([^)]*\))? then, this attack does (\d+) damage to each pok[ée]mon for each marker on it/i.exec(
      t
    );
  if (markers) {
    return {
      kind: 'damage',
      amount: Number(markers[2]),
      count: 1,
      scope: 'any',
      distributable: true,
      remaining: Number(markers[1]),
      chooser: 'opponent',
    };
  }
  // Probopass Metal Bomber: "Choose a number of your opponent's Benched Pokémon up to the amount
  // of {M} Energy attached to Probopass. This attack does 20 damage to each of them." The count
  // is the attacker's Energy of that type (reduce.mjs resolves `countFromEnergy`).
  const energyCounted =
    /choose a number of your opponent's benched pok[ée]mon up to the amount of \{([a-z])\} energy attached to [^.]+\. this attack does (\d+) damage to each of them/i.exec(
      t
    );
  if (energyCounted) {
    return {
      kind: 'damage',
      amount: Number(energyCounted[2]),
      count: 1,
      countFromEnergy: energyCounted[1].toUpperCase(),
      // "Choose a number … UP TO the amount of Energy": the player picks how many Benched
      // Pokémon to hit, from 0 up to the Energy count — not always the maximum.
      upTo: true,
      scope: 'bench',
    };
  }
  // Mega Eelektross ex Split Bomb: "This attack does 60 damage to each of 2 of your opponent's Pokémon."
  const each = /does (\d+) damage to each of (\d+) of your opponent's (benched )?pok[ée]mon/i.exec(t);
  if (each) {
    return { kind: 'damage', amount: Number(each[1]), count: Number(each[2]), scope: each[3] ? 'bench' : 'any' };
  }
  // Excadrill ex Piercing Drill: "… to 1 of your opponent's Benched Pokémon that has any damage
  // counters on it" — only a damaged Pokémon may be chosen.
  const m = /(?:does|and) (\d+) damage to (\d+) of your opponent's (benched )?(rule box )?pok[ée]mon( v\b)?( that has any damage counters on it)?/i.exec(
    t
  );
  if (!m) return null;
  return {
    kind: 'damage',
    amount: Math.max(0, parseInt(m[1], 10) || 0),
    count: Math.max(1, parseInt(m[2], 10) || 1),
    scope: m[3] ? 'bench' : 'any',
    // Deoxys VSTAR Psychic Javelin: "… 1 of your opponent's Benched Pokémon V" (customhb-1310: "Benched Rule Box Pokémon").
    ...(m[4] ? { filter: 'ruleBox' } : m[5] ? { filter: 'v' } : m[6] ? { filter: 'damaged' } : {}),
  };
}

/**
 * The coin gate on a chosen-target / counter-placement sentence: 'heads' / 'tails' ("If heads,
 * put 3 damage counters …"), 'perHeads' ("For each heads, put 1 damage counter …"), or null.
 */
export function targetClauseGate(attackText) {
  const sentence = normalizeAttackText(attackText)
    .split(/(?<=\.)\s+/)
    .find((s) => /damage counters? on|does \d+ damage to (?:\d+|each of \d+|1) of|damage to (?:that pokémon|it|each of them)\b/.test(s));
  if (!sentence) return null;
  if (/^if heads\b/.test(sentence)) return 'heads';
  if (/^if tails\b/.test(sentence)) return 'tails';
  if (/^for each heads\b/.test(sentence)) return 'perHeads';
  return null;
}

/**
 * Counters whose number the board decides, on the Defending Pokémon or 1 chosen opponent Pokémon:
 * Mr. Mime ex Breakdown ("Count the number of cards in your opponent's hand. Put that many damage
 * counters on the Defending Pokémon"), Dusknoir Pain Pellets ("… equal to the number of damage
 * counters on this Pokémon"), Dusclops ex Shadow Beam ("2 damage counters … for each Energy
 * attached to …"), Shedinja Damage Curse ("1 damage counter, plus 1 more … for each …"), Dusknoir
 * Hard Feelings ("5 damage counters … Then, count the number of Prize cards your opponent has
 * taken and put that many …"). Returns `{ unit, per, base, target: 'active'|'choose', cap }`;
 * reduce.mjs counts `unit` (scaling-count.mjs countUnit). Pure.
 */
export function computedCounterClause(attackText, selfName = '') {
  const t = normalizeAttackText(attackText, selfName).replace(/\s*\([^)]*\)/g, '');
  const ACTIVE = "your opponent's active pokémon";
  const targetOf = (phrase) => (phrase === ACTIVE ? 'active' : 'choose');
  const cap = Number((/you can't put more than (\d+) damage counters in this way/.exec(t) || [])[1]) || null;
  let m = /count the (?:amount|number) of ([^.]+)\. put that many damage counters on (your opponent's active pokémon|1 of your opponent's pokémon)\b/.exec(t);
  if (m) return { unit: m[1], per: 1, base: 0, target: targetOf(m[2]), cap };
  m = /put damage counters on (1 of your opponent's pokémon|your opponent's active pokémon) equal to the number of ([^.]+)\./.exec(t);
  if (m) return { unit: m[2], per: 1, base: 0, target: targetOf(m[1]), cap };
  m = /put (\d+) damage counters?, plus (\d+) more damage counters? for each ([^,]+), on your opponent's active pokémon/.exec(t);
  if (m) return { unit: m[3], per: Number(m[2]), base: Number(m[1]), target: 'active', cap };
  m = /put (\d+) damage counters? on (your opponent's active pokémon|that pokémon) for each ([^.]+)\./.exec(t);
  if (m) return { unit: m[3], per: Number(m[1]), base: 0, target: targetOf(m[2]), cap };
  m = /put (\d+) damage counters on your opponent's active pokémon\. then, count the number of ([^.]+?) and put that many damage counters on your opponent's active pokémon/.exec(t);
  if (m) return { unit: m[2], per: 1, base: Number(m[1]), target: 'active', cap };
  return null;
}

/**
 * Damage or counters the attacker puts on 1 of its own Pokémon: Drapion V Dynamic Tail ("This
 * attack also does 60 damage to 1 of your Pokémon"), Raikou Raging Thunder ("Does 20 damage to 1
 * of your Pokémon and don't apply Weakness and Resistance"), Giratina Shadow Impact ("Put 4
 * damage counters on 1 of your Pokémon"). Never Weakness or Resistance. Pure.
 */
export function ownTargetClause(attackText) {
  const t = String(attackText || '').replace(/[‘’]/g, "'");
  const damage = /does (\d+) damage to 1 of your pok[ée]mon\b/i.exec(t);
  if (damage) return { kind: 'damage', amount: Number(damage[1]), count: 1, scope: 'any', side: 'own', activeWR: false };
  const counters = /put (\d+) damage counters? on 1 of your pok[ée]mon\b/i.exec(t);
  if (counters) {
    return { kind: 'counters', amount: Number(counters[1]) * 10, count: 1, scope: 'any', side: 'own', activeWR: false };
  }
  return null;
}

// Parse a printed "discard Energy to scale damage" clause
// (taxonomy §D damage-scaling family, distinct from the fixed discard-cost
// family): the discard amount is a *choice* ("up to N" / "any amount of")
// and the damage scales with what was actually discarded. Pure.
// e.g. Mega Diancie ex / Garland Ray: "Discard up to 2 Energy cards from
// this Pokémon, and this attack does 120 damage for each card you
// discarded in this way."
// Mega Charizard X ex / Inferno X: "Discard any amount of {R} Energy from
// among your Pokémon, and this attack does 90 damage for each card you
// discarded in this way."
// Returns { max, source, energyType, basicOnly } or null:
//   max        — Infinity for "any amount"; 1 for an unnumbered clause
//   source     — 'self' (this Pokémon) | 'bench' (Benched) | 'all' (any of yours)
//                | 'hand' (Energy cards from your hand: Gholdengo ex, Blastoise ex)
//   energyType — printed type filter ('Fire' for {R}) or null
// Older wordings are covered too: Groudon ex ("discard from your hand as many
// Energy cards as you like") and Metagross / Heatran ("discard as many Energy
// cards as you like attached to your Pokémon in play"). Deck-mill attacks
// (Flareon VMAX) never match a discard-Energy clause, so they return null.
const ENERGY_SYMBOL_TYPES = {
  G: 'Grass', R: 'Fire', W: 'Water', L: 'Lightning', P: 'Psychic',
  F: 'Fighting', D: 'Darkness', M: 'Metal', Y: 'Fairy', N: 'Dragon', C: 'Colorless',
};
const energyTypeOf = (symbol) =>
  symbol ? ENERGY_SYMBOL_TYPES[symbol.toUpperCase()] || null : null;
const discardSourceOf = (from) => {
  if (/hand/i.test(from)) return 'hand';
  if (/benched/i.test(from)) return 'bench';
  if (/your\s+pok[ée]mon/i.test(from)) return 'all';
  return 'self';
};

// One typed group of a discard clause: "all basic {R} Energy", "up to 2 basic {L} Energy",
// "any amount of basic {R} Energy", "2 basic {W} Energy cards".
const DISCARD_GROUP = String.raw`(?:(all)|up\s+to\s+(\d+)|(any\s+(?:amount|number)\s+of)|(\d+))\s+(basic\s+)?\{([A-Z])\}\s+Energy(?:\s+cards?)?`;
const discardGroupOf = ([all, upTo, anyAmount, exact, basic, symbol]) => {
  let max = 1;
  if (all || anyAmount) max = Infinity;
  else if (upTo || exact) max = Math.max(0, parseInt(upTo || exact, 10));
  return {
    energyType: energyTypeOf(symbol),
    basicOnly: Boolean(basic),
    max,
    ...(all ? { all: true } : {}),
  };
};

// Rayquaza-EX / Rayquaza ex / Rayquaza V / VMAX: "Discard [either] <group> or <group>
// attached to / from this Pokémon" — the player discards from ONE group only; `all`
// groups discard every matching card. Pikachu-EX Overspark / Raichu / Infernape: a lone
// "Discard all {L} Energy attached to …" discards every match, no choice.
// Returns the scaling shape (with `groups` for the "or" form, `all` for the lone form) or null.
function discardEnergyGroups(text) {
  const pair = new RegExp(
    String.raw`discard\s+(?:either\s+)?${DISCARD_GROUP}\s+or\s+${DISCARD_GROUP}\s+(?:attached\s+to|from)\s+(this\s+Pok[ée]mon|[^.,]+?)[.,]`,
    'i'
  ).exec(text);
  if (pair) {
    const groups = [discardGroupOf(pair.slice(1, 7)), discardGroupOf(pair.slice(7, 13))];
    return {
      max: Math.max(...groups.map((g) => g.max)),
      source: discardSourceOf(pair[13]),
      energyType: null,
      basicOnly: groups.every((g) => g.basicOnly),
      groups,
    };
  }
  const all =
    /discard\s+all\s+(basic\s+)?(?:\{([A-Z])\}\s+)?Energy(?:\s+cards?)?\s+(?:attached\s+to|from)\s+([^.,]+?)[.,]/i.exec(
      text
    );
  if (!all) return null;
  return {
    max: Infinity,
    source: discardSourceOf(all[3]),
    energyType: energyTypeOf(all[2]),
    basicOnly: Boolean(all[1]),
    all: true,
  };
}

/**
 * Primal Kyogre ex Origin Pulse (customhb-1342, set.json record): "Discard all Energy from this Pokémon. For each
 * {W} Energy discarded in this way, …" counts only the named type of what the discard took. Null when the
 * text counts every Energy discarded.
 * @returns {string|null} the type letter, upper-case
 */
export function discardedCountType(attackText) {
  const m = /discard all energy[^.]*\.\s*for each \{([a-z])\} energy discarded in this way/i.exec(String(attackText || ''));
  return m ? m[1].toUpperCase() : null;
}

export function discardEnergyScaling(attackText) {
  const scaling = discardEnergyScalingClause(attackText);
  // Raikou Lightning Sphere: "If heads, discard all {L} Energy …" discards only on heads.
  if (scaling && /if heads,\s+discard/i.test(String(attackText || ''))) return { ...scaling, coinGate: 'heads' };
  return scaling;
}

function discardEnergyScalingClause(attackText) {
  const text = String(attackText || '').replace(/[‘’]/g, "'");
  // Tapu Bulu GX Guardian of Alola GX: the discard count sets how many Energy are attached from
  // the deck (atkDiscardOppEnergyAttachFromDeck); it never scales the printed damage.
  if (/for each energy cards? discarded, search your deck and attach/i.test(text)) return null;
  // Blastoise-GX Rocket Splash shuffles the Energy into the deck instead ("for each card
  // you shuffled into your deck in this way"): destination 'deck'.
  const shuffled = /for each (?:energy )?card you shuffled into your deck/i.test(text);
  // Older prints scale with "… damage times the number (amount) of Energy you discarded".
  // "for each card you discarded", "for each Energy card discarded in this way" (Ninetales
  // BREAK), "for each {M} Energy you discarded" (Genesect-EX).
  const discardedScaling =
    /for each (?:\{[A-Z]\} )?(?:basic )?(?:energy )?(?:cards? )?(?:you )?discard(ed)?\b/i.test(text) ||
    // Arcanine Fire Blow: the coins flipped equal the Energy discarded.
    /flip a number of coins equal to the number of [^.]*you discarded/i.test(text) ||
    /times the (?:number|amount) of [^.]*?Energy[^.]*?discarded/i.test(text);
  if (!shuffled && !discardedScaling) return null;

  if (!shuffled) {
    const grouped = discardEnergyGroups(text);
    if (grouped) return grouped;
  }

  const counted = new RegExp(
    String.raw`${shuffled ? 'shuffle' : 'discard'}\s+(?:up\s+to\s+(\d+)|(\d+)|(any\s+(?:amount|number)\s+of))?\s*(basic\s+)?(?:\{([A-Z])\}\s+)?Energy(?:\s+cards?)?\s+from\s+(this\s+Pok[ée]mon|(?:among\s+)?your\s+Benched\s+Pok[ée]mon|(?:among\s+)?your\s+Pok[ée]mon|your\s+hand)`,
    'i'
  ).exec(text);
  if (counted) {
    const [, upTo, exact, anyAmount, basic, symbol, from] = counted;
    let max = 1;
    if (anyAmount) max = Infinity;
    else if (upTo || exact) max = Math.max(0, parseInt(upTo || exact, 10));
    return {
      max,
      source: discardSourceOf(from),
      energyType: energyTypeOf(symbol),
      basicOnly: Boolean(basic),
      ...(shuffled ? { destination: 'deck' } : {}),
    };
  }
  if (shuffled) return null;

  // Groudon ex: "discard from your hand as many Energy cards as you like".
  const fromHand =
    /discard\s+from\s+your\s+hand\s+as\s+many\s+(basic\s+)?(?:\{([A-Z])\}\s+)?Energy\s+cards?\s+as\s+you\s+like/i.exec(
      text
    );
  if (fromHand) {
    return {
      max: Infinity,
      source: 'hand',
      energyType: energyTypeOf(fromHand[2]),
      basicOnly: Boolean(fromHand[1]),
    };
  }

  // Metagross / Heatran / M Salamence-EX: "discard as many Energy cards as you
  // like attached to <your Pokémon in play | this Pokémon | its own name>".
  const attached =
    /discard\s+as\s+many\s+(basic\s+)?(?:\{([A-Z])\}\s+)?Energy(?:\s+cards?)?\s+(?:as\s+you\s+like\s+)?attached\s+to\s+(your\s+Pok[ée]mon(?:\s+in\s+play)?|[^.,]+?)(?:\s+as\s+you\s+like)?[.,]/i.exec(
      text
    );
  if (attached) {
    return {
      max: Infinity,
      source: discardSourceOf(attached[3]),
      energyType: energyTypeOf(attached[2]),
      basicOnly: Boolean(attached[1]),
    };
  }

  // Homebrew Dragapult ex Phantom Dive: "Discard as many Energy cards as you like from this
  // Pokémon." (the "as you like" follows the noun, unlike the "attached to" prints above).
  const asManyFrom =
    /discard\s+as\s+(?:many|much)\s+(basic\s+)?(?:\{([A-Z])\}\s+)?Energy(?:\s+cards?)?\s+as\s+you\s+like\s+from\s+(this\s+Pok[ée]mon|(?:among\s+)?your\s+Benched\s+Pok[ée]mon|(?:among\s+)?your\s+Pok[ée]mon)/i.exec(
      text
    );
  if (asManyFrom) {
    return {
      max: Infinity,
      source: discardSourceOf(asManyFrom[3]),
      energyType: energyTypeOf(asManyFrom[2]),
      basicOnly: Boolean(asManyFrom[1]),
    };
  }

  // Magcargo Lava Flow: "discard any number of {R} Energy cards attached to Magcargo when you
  // use this attack".
  const anyNumber =
    /discard\s+any\s+(?:number|amount)\s+of\s+(basic\s+)?\{([A-Z])\}\s+Energy(?:\s+cards?)?\s+attached\s+to\s+([^.,]+?)(?:\s+when\s+you\s+use\s+this\s+attack)?[.,]/i.exec(
      text
    );
  if (anyNumber) {
    return {
      max: Infinity,
      source: discardSourceOf(anyNumber[3]),
      energyType: energyTypeOf(anyNumber[2]),
      basicOnly: Boolean(anyNumber[1]),
    };
  }

  // Flygon ex: "discard any number of React Energy cards attached to Flygon ex"
  // — a named Energy family, counted by card name.
  const named =
    /discard\s+any\s+number\s+of\s+([A-Z][\w'-]*)\s+Energy\s+cards?\s+attached\s+to\s+([^.,]+?)[.,]/.exec(
      text
    );
  if (named && !/^basic$/i.test(named[1])) {
    return {
      max: Infinity,
      source: discardSourceOf(named[2]),
      energyType: null,
      basicOnly: false,
      name: `${named[1]} Energy`,
    };
  }
  return null;
}

// Parse a printed "discard from the top of the deck, then scale" clause (deck
// mill). Returns null, or:
//   { players: 'self'|'each', count, keep, upTo, optional, filter, perUnit,
//     additive, plusBase }
//   count    — cards to discard per deck (null when `keep` is set)
//   keep     — "until only N cards remain" (Radiant Steelix), else null
//   upTo     — the player picks 0..count ("you may discard up to 5", Simisear VSTAR)
//   optional — "you may discard ... If you do" (M Camerupt-EX): all or nothing
//   filter   — { kind: 'any'|'energy'|'supporter'|'name', energyType, basicOnly, name }
//   damage   — "N damage for each" → N × count; "N more damage" → printed + N × count;
//              "N damage plus M more" → N + M × count
//   attachMatched — Raikou: "then attach those {L} Energy cards to 1 of your Pokémon"
//   lookAndChoose — Palossand-GX: look at the top N of the opponent's deck and
//                   discard any number of the counted kind (players: 'opponent')
// Pure.
export function deckMillScaling(attackText) {
  const text = String(attackText || '').replace(/[‘’]/g, "'");
  // Tyranitar Dark Mountain prints "for each Supporter card discard in this way".
  const each =
    /for each ([^.]+?) (?:that )?(?:you )?(?:discarded(?: in this way)?|discard in this way)/i.exec(text);
  if (!each) return null;

  let players = 'self';
  let count = null;
  let keep = null;
  let upTo = false;
  let lookAndChoose = false;
  let m;
  if ((m = /look at the top (\d+) cards of your opponent's deck and discard any number of/i.exec(text))) {
    count = parseInt(m[1], 10);
    players = 'opponent';
    lookAndChoose = true;
  } else if ((m = /discard the top (?:(\d+) )?cards? of (your|each player's) deck/i.exec(text))) {
    count = m[1] ? parseInt(m[1], 10) : 1;
    if (/each/i.test(m[2])) players = 'each';
  } else if ((m = /each player discards the top (?:(\d+) )?cards? of (?:his or her|their) deck/i.exec(text))) {
    count = m[1] ? parseInt(m[1], 10) : 1;
    players = 'each';
  } else if ((m = /discard (up to )?(\d+) cards from the top of your deck/i.exec(text))) {
    count = parseInt(m[2], 10);
    upTo = Boolean(m[1]);
  } else if ((m = /discard up to the top (\d+) cards? of your deck/i.exec(text))) {
    // Quagsire Drenched Headbutt: the player picks 0..N, and each card discarded scales the damage.
    count = parseInt(m[1], 10);
    upTo = true;
  } else if ((m = /discard cards from the top of your deck until only (\d+) cards? remains?/i.exec(text))) {
    keep = parseInt(m[1], 10);
  } else {
    return null;
  }

  // Palossand-GX counts "each card you discarded" of the kind it names earlier.
  const counted = lookAndChoose
    ? /discard any number of (\w[^.]*?) you find there/i.exec(text)?.[1] || 'card'
    : each[1];
  const filter = countedKindFilter(counted);

  const plus = /(\d+) damage plus (\d+) more damage for each/i.exec(text);
  const more = /(\d+) more damage for each/i.exec(text);
  const flat = /(\d+) damage for each/i.exec(text);
  if (!plus && !more && !flat) return null;
  return {
    players,
    count,
    keep,
    upTo,
    optional: !upTo && /you may discard/i.test(text),
    filter,
    perUnit: parseInt((plus ? plus[2] : (more || flat)[1]), 10),
    additive: Boolean(more) && !plus,
    plusBase: plus ? parseInt(plus[1], 10) : null,
    attachMatched: /then,? attach those/i.test(text),
    lookAndChoose,
  };
}

// The printed kind a deck scaling counts ("{W} Energy", "Supporter cards", "Unown") as
// { kind: 'any'|'energy'|'supporter'|'pokemon'|'name', energyType, basicOnly, name }.
function countedKindFilter(counted) {
  const kind = counted.replace(/\s+cards?$/i, '').trim();
  if (/^card$/i.test(counted.trim()) || kind === '') {
    return { kind: 'any', energyType: null, basicOnly: false, name: null };
  }
  if (/energy/i.test(kind)) {
    const symbol = /\{([A-Z])\}/i.exec(kind);
    return {
      kind: 'energy',
      energyType: energyTypeOf(symbol?.[1]),
      basicOnly: /basic/i.test(kind),
      name: null,
    };
  }
  if (/supporter/i.test(kind)) return { kind: 'supporter', energyType: null, basicOnly: false, name: null };
  if (/^pok[ée]mon$/i.test(kind)) return { kind: 'pokemon', energyType: null, basicOnly: false, name: null };
  // The Paradox tags are printed on the card, never in its name.
  const tag = /^(ancient|future)$/i.exec(kind);
  if (tag) return { kind: tag[1].toLowerCase(), energyType: null, basicOnly: false, name: null };
  return { kind: 'name', energyType: null, basicOnly: false, name: kind };
}

// Deck reveal scaling. Returns null, or { count, perUnit, additive, discardMatched, filter }
// (filter as deckMillScaling's). Pure.
//   Swampert-EX Mud Flood: "Reveal the top 4 cards of your deck. This attack does 40 more
//   damage for each {W} Energy you find there. Shuffle the revealed cards back into your
//   deck." — additive, nothing discarded.
//   Iron Thorns Destructo-Press (TCGdex sv05-062): "… This attack does 70 damage for each
//   Future card you find there. Then, discard those Future cards and shuffle the other cards
//   back into your deck." — replaces the printed base, the counted cards are discarded.
export function deckRevealScaling(attackText) {
  const m =
    /reveal the top (\d+) cards of your deck\. this attack does (\d+) (more )?damage for each ([^.]+?) you find there\. (?:shuffle the revealed cards back into your deck|then, discard those [^.]+? and shuffle the other cards back into your deck)/i.exec(
      String(attackText || '').replace(/\s+/g, ' ')
    );
  if (!m) return null;
  return {
    count: parseInt(m[1], 10),
    perUnit: parseInt(m[2], 10),
    additive: Boolean(m[3]),
    discardMatched: /then, discard those/i.test(m[0]),
    filter: countedKindFilter(m[4]),
  };
}

// Parse "Attach up to N Basic {T} Energy cards from your discard pile to your Benched
// Pokémon in any way you like" (Mega Lucario ex Aura Jab). Returns null, or
// { count, search } where `search` is the matchesSearch filter ("Basic {F} Energy").
// Pure.
export function attachDiscardToBenchSpread(attackText) {
  const m =
    /attach up to (\d+) basic (\{[a-z]\}) energy cards? from your discard pile to your benched pok[ée]mon in any way you like/i.exec(
      String(attackText || '')
    );
  if (!m) return null;
  return { count: parseInt(m[1], 10), search: `Basic ${m[2].toUpperCase()} Energy` };
}

// Parse a printed discard-cost clause (taxonomy §D discard-cost family).
// Returns { energy, hand } counts (0 when absent):
//   energy: Energy cards to discard from the Active Pokémon
//     ("discard an Energy card", "discard 2 Energy cards from this Pokémon")
//   hand:   cards to discard from your hand ("discard 2 cards from your hand")
// An unnumbered clause counts as 1 (the common printed form). Pure.
export function discardCost(attackText) {
  const text = String(attackText || '').replace(/[‘’]/g, "'");
  const has = (re) => re.test(text);
  const firstNum = (re) => {
    const m = re.exec(text);
    return m && m[1] ? parseInt(m[1], 10) || 1 : 1;
  };
  const energyRe = /discard(?:s|ing)?\s+(?:a|an|\d+)\s+Energy/i;
  const handRe =
    /discard(?:s|ing)?\s+(?:a|an|\d+)\s+cards?\s+from\s+your\s+hand/i;
  return {
    energy: has(energyRe) ? firstNum(/discard(?:s|ing)?\s+(\d+)\s+Energy/i) : 0,
    hand: has(handRe)
      ? firstNum(/discard(?:s|ing)?\s+(\d+)\s+cards?\s+from\s+your\s+hand/i)
      : 0,
  };
}

// Parse a printed shuffle-cost clause (taxonomy §D shuffle-cost family):
// "shuffle your hand into your deck, then draw N cards". An unnumbered
// clause counts as drawing 1 (consistent with the discardCost convention).
// Returns { draw: N } with N = 0 when the text has no such clause. Pure.
export function shuffleDrawClause(attackText) {
  const text = String(attackText || '').replace(/[‘’]/g, "'");
  if (
    !/shuffle\s+(?:your\s+)?hand\s+into\s+(?:your\s+|the\s+)?deck/i.test(text)
  ) {
    return { draw: 0 };
  }
  const m = /draw\s+(?:up\s+to\s+)?(\d+)?\s+cards?/i.exec(text);
  return { draw: m && m[1] ? Math.max(0, parseInt(m[1], 10)) : 1 };
}

// Parse a deck-search clause from attack text (Call for Family, Flock, …).
// Returns { what, count, destination } or null when absent. Pure.
export function parseAttackSearchClause(attackText) {
  const text =
    typeof attackText === 'object' && attackText !== null
      ? String(
          attackText.text || attackText.effect || attackText.description || ''
        )
      : String(attackText || '');
  if (!/search your deck for/i.test(text)) return null;
  // "put them on your Bench" / "place them on your Bench" read as the modern "onto".
  return parseSearchDeckParams(
    lower(text).replace(/\b(?:put|place)\s+(it|them)\s+(?:on|onto)\s+your\s+bench/g, 'put $1 onto your bench')
  );
}

// Resolve printed attack effect text from the attack object or its parent card.
// Board cards sometimes carry stub attacks (name/cost/damage) before enrichment
// fills `text` — always read through this before text-driven attack logic.
export function resolveAttackText(card, attack) {
  if (!attack) return '';
  const direct = attack.text || attack.effect || '';
  if (direct) return direct;
  const match = card?.attacks?.find((a) => a?.name && a.name === attack.name);
  const matched = match?.text || match?.effect || '';
  if (matched) return matched;
  if (/^collect$/i.test(attack.name || '')) return 'Draw a card.';
  return '';
}

// One-line human summary of the parsed damage (for announcements).
export function describeParsedDamage(
  attack,
  attacker = {},
  defender = {},
  ctx = {}
) {
  const parsed = parseAttackDamage(attack, attacker, defender, ctx);
  const name = attacker?.name || attack?.name || 'This attack';
  const parts = [
    `${name}: base ${parsed.base} → effective ${parsed.total} (before weakness/resistance)`,
  ];
  for (const note of parsed.notes) parts.push(note);
  if (parsed.bench > 0)
    parts.push(`${parsed.bench} available on a benched Pokémon`);
  if (parsed.heal > 0)
    parts.push(`removes up to ${parsed.heal} damage counters`);
  if (parsed.selfDamage > 0) parts.push(`${parsed.selfDamage} to itself`);
  if (!parsed.resolved) parts.push('not fully resolved yet');
  return parts.join('; ');
}
