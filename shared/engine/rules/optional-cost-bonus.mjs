/**
 * @file Cost-for-damage clauses the reducer settles before damage:
 *   "You may <cost>. If you do, this attack does N more damage."
 *   "Discard an Energy … in order to use this attack. If the discarded card is …" (mandatory)
 *   "Put up to 12 damage counters on this Pokémon. This attack does 20 damage for each …"
 *
 * The reducer offers the cost, pays it, and passes `ctx.optionalCostPaid` (and the paid count)
 * to parseAttackDamage, whose "if you do" condition reads it; a discarded card is recorded for
 * "If you discard a {F} Energy card in this way" conditions. Only costs the reducer can pay are
 * read; any other wording returns null (no offer, no bonus). Per-card scalings ("… for each card
 * you discarded") belong to the discard/mill scaling parsers and are not read here.
 * Pure.
 */

import { normalizeAttackText } from './attack-text.mjs';

const LETTER_TYPES = {
  g: 'Grass',
  r: 'Fire',
  w: 'Water',
  l: 'Lightning',
  p: 'Psychic',
  f: 'Fighting',
  d: 'Darkness',
  m: 'Metal',
  y: 'Fairy',
  n: 'Dragon',
  c: 'Colorless',
};

const COUNT_WORDS = { a: 1, an: 1 };

// Each entry: [anchored cost wording, match → cost descriptor].
const COSTS = [
  [
    /^discard (all|an?|\d+) (basic )?(?:\{([a-z])\} )?energy(?: cards?)? (?:attached to|from) this pokémon$/,
    (m) => ({
      kind: 'discardEnergy',
      ...(m[1] === 'all' ? { all: true } : { count: COUNT_WORDS[m[1]] || Number(m[1]) }),
      energyType: LETTER_TYPES[m[3]] || null,
      basicOnly: Boolean(m[2]),
    }),
  ],
  // Magcargo Crushing Lava: "discard a {R} or {F} basic Energy card attached to Magcargo".
  [
    /^discard an? \{([a-z])\} or \{([a-z])\} (basic )?energy cards? (?:attached to|from) this pokémon$/,
    (m) => ({
      kind: 'discardEnergy',
      count: 1,
      energyType: [LETTER_TYPES[m[1]], LETTER_TYPES[m[2]]].filter(Boolean),
      basicOnly: Boolean(m[3]),
    }),
  ],
  [
    /^put an? (?:\{([a-z])\} )?energy(?: card)? attached to this pokémon into your hand$/,
    (m) => ({ kind: 'returnEnergy', energyType: LETTER_TYPES[m[1]] || null }),
  ],
  [
    /^return all (?:\{([a-z])\} )?energy(?: cards?)? attached to this pokémon to your hand$/,
    (m) => ({ kind: 'returnEnergy', all: true, energyType: LETTER_TYPES[m[1]] || null }),
  ],
  [/^discard (?:a|any) stadium(?: card)? in play$/, () => ({ kind: 'discardStadium' })],
  // Kommo-o Scaly Uppercut / Aegislash Smart Strike (customhb).
  [/^discard a pokémon tool(?: card)? (?:attached to|from) this pokémon$/, () => ({ kind: 'discardTool' })],
  // Dialga Chrono Burst (customhb).
  [/^shuffle all energy(?: cards?)? attached to this pokémon into your deck$/, () => ({ kind: 'shuffleEnergy', all: true })],
  [/^show your hand to your opponent$/, () => ({ kind: 'showHand' })],
  // Mega Excadrill ex Triple Drill (customhb-435, set.json record): "discard the top 3 cards of your deck".
  [/^discard the top (?:(\d+) cards|card) of your deck$/, (m) => ({ kind: 'mill', count: m[1] ? Number(m[1]) : 1 })],
  [/^put up to (\d+) damage counters on this pokémon$/, (m) => ({ kind: 'selfCounters', upTo: Number(m[1]) })],
  // Mega Manectric ex Riotous Blasting (customhb-777): "You may put 10 damage counters on this Pokémon."
  [/^put (\d+) damage counters on this pokémon$/, (m) => ({ kind: 'selfCounters', exactly: Number(m[1]) })],
];

const costOf = (wording) => {
  for (const [re, build] of COSTS) {
    const m = re.exec(wording);
    if (m) return build(m);
  }
  return null;
};

// "If you do [and if …], this attack does [N damage plus] M more damage [for each …]", or the
// discard-reading form "If you discard a {F} Energy card in this way, …". A "for each" tail
// scales: the damage parser gates that scaling on the paid cost.
const BONUS =
  /^if (?:you do(?: and if ([^,]+))?|you discard[^,]* in this way), this attack does (?:\d+ damage plus )?(\d+) more damage( for each [^.(]+)?/;

// Flareon Burn Booster: a mandatory cost whose discarded card the bonus reads.
const MANDATORY = /^(discard .+?) in order to use this attack\.$/;
const DISCARDED_BONUS = /^if the discarded card is [^,]+, this attack does (?:\d+ damage plus )?(\d+) more damage/;

// Slaking Dynamic Swing: "You may do 100 more damage. If you do, <drawback>." Older prints:
// "You may do 40 damage plus 60 more damage. If you do, Electrode does 100 damage to itself."
// M Ampharos-EX Exavolt adds "… and leave your opponent's Active Pokémon Paralyzed".
const DO_MORE =
  /^you may do (?:\d+ damage plus )?(\d+) more damage(?: and leave your opponent's active pokémon (asleep|burned|confused|paralyzed|poisoned))?\.$/;

// Ampharos Lightning Strike / Staraptor FB LV.X Defog: "If you do, this attack's base damage is
// 80 instead of 40." — the bonus is the difference.
const BASE_BONUS = /^if you do, this attack's base damage is (\d+) instead of (\d+)/;

// Mamoswine Forceful Tackle (sm4-21) prints "You may put up to 9 …".
const PUT_COUNTERS = /^(?:you may )?put up to (\d+) damage counters on this pokémon\.$/;
const PER_COUNTER = /^this attack does (\d+) (?:more )?damage for each damage counter you (?:put|placed)(?: on this pokémon)? in this way\.$/;

// Blacephalon (Cosmic Eclipse 104) Mind Blown: the self-counter cost picks which spread lands.
const SWAP_COST = /^you may put (\d+) damage counters on this pokémon\.$/;
const SWAP_PAID = /^if you do, put (\d+) damage counters on your opponent's pokémon in any way you like\.$/;
const SWAP_UNPAID = /^otherwise, put (\d+) damage counters on your opponent's pokémon in any way you like\.$/;

// Homebrew Blacephalon Mind Blown: the self-counter cost unlocks the Bench spread — "You may put
// 5 damage counters on this Pokémon. If you do, this attack does 30 damage to each of your
// opponent's Benched Pokémon." The reducer applies the spread only when the cost was paid.
const BENCH_IF_PAID = /^if you do, this attack does (\d+) damage to each of your opponent's benched pokémon\.$/;

// Mega Manectric ex Flash Ray (customhb-777, set.json record): "You may put 5 damage counters on this
// Pokémon. If you do, your opponent's Active Pokémon is now Paralyzed and can't be moved out of the
// Active Spot." The status is a paid-gated branch (attack-status.mjs); the lock is the cost's `then`.
const LOCK_IF_PAID =
  /^if you do, (?:your opponent's active pokémon is now [^.]+? and |your opponent's active pokémon )can't be moved out of the active spot\.$/;
const LOCK_THEN = "your opponent's active pokémon can't be moved out of the active spot";

// Tsareena V / Aegislash ex Royal Command: "You may discard any number of your Benched Pokémon.
// This attack does 40 more damage for each Benched Pokémon you discarded in this way." M
// Gardevoir-EX: "Discard as many of your Benched Pokémon as you like. …".
// Cofagrigus Spirit Juggling (sm8-100): "Discard any number of your Benched Pokémon."
const DISCARD_BENCH = /^(?:(?:you may )?discard any number of your benched pokémon|discard as many of your benched pokémon as you like)\.$/;
const PER_BENCH = /^this attack does (\d+) more damage for each benched pokémon you discarded in this way\.$/;
// customhb Golem ex Dynamic Roll (sv03.5-076 reworded): "Discard as many {F} Pokémon on your Bench as
// you like. This attack does 50 damage and discards a card from the top of your opponent's deck for
// each Pokémon discarded in that way." The mill rides on the cost (`cost.millOpponent`, one card per
// Pokémon paid).
const DISCARD_TYPED_BENCH = /^discard as many \{([a-z])\} pokémon on your bench as you like\.$/;
const PER_TYPED_BENCH_MILL =
  /^this attack does (\d+) damage and discards a card from the top of your opponent's deck for each pokémon discarded in (?:that|this) way\.$/;

// Gourgeist Pumpkin Bomb (sm4-45): "Before doing damage, you may discard any number of Pokémon Tool
// cards from your Pokémon. This attack does 40 more damage for each card you discarded in this way."
const DISCARD_OWN_TOOLS = /^(?:before doing damage, )?you may discard any number of pokémon tool cards from your pokémon\.$/;
// Miltank Milk Cannon (sm8-158): "Reveal any number of Moomoo Milk cards in your hand. This attack
// does 60 damage for each card you revealed in this way."
const REVEAL_NAMED = /^reveal any number of (.+?) cards in your hand\.$/;
const PER_CARD = /^this attack does (\d+) (more )?damage for each card you (discarded|revealed) in this way\.$/;

// customhb Infernape Fling (sv06-033): "Discard a Pokémon Tool from this Pokémon. If you do, this
// attack does 50 more damage and discard the top card of your opponent's deck." The Tool discard
// is the cost; the mill rides on it (`cost.then`, run by payOptionalCost).
const MANDATORY_TOOL = /^discard an? pokémon tool(?: card)? (?:attached to|from) this pokémon\.$/;
const TOOL_THEN =
  /^if you do, this attack does (\d+) more damage and (discard the top (?:\d+ cards?|card) of your opponent's deck)\.$/;

// customhb Krookodile Super Chomp (me02-066): "If your opponent's Active Pokémon has any Special
// Energy attached, discard 1 of those Special Energy from it. If you do, this attack does 50 more
// damage." The chosen Special Energy is the cost; with none attached the bonus is not owed.
const OPP_SPECIAL_COST =
  /^if your opponent's active pokémon has any special energy(?: cards?)? attached(?: to it)?, discard (?:an?|1) of those special energy(?: cards?)? from it\.$/;
const PLAIN_IF_YOU_DO_BONUS = /^if you do, this attack does (\d+) more damage\.$/;

// customhb Archaludon Extended Arms (sv08.5-070, set.json record customhb-792): "You may choose not to
// deal any damage this turn. If you do so, this attack does 50 more damage next turn." Paying the
// offer drops this turn's damage; the bonus becomes a next-turn marker on the attacker.
const FORGO_DAMAGE = /^you may choose not to deal any damage this turn\.$/;
const FORGO_BONUS = /^if you do(?: so)?, this attack does (\d+) more damage next turn\.$/;

// customhb Galarian Articuno Freezing Glare (customhb-112, set.json record): "You may discard 2 {P}
// Energy from this Pokémon and make your opponent's Active Pokémon Paralyzed." The Energy is the
// cost and the status (attack-status.mjs) is what it buys: declining does neither.
const DISCARD_FOR_STATUS =
  /^you may discard (an?|\d+) (basic )?(?:\{([a-z])\} )?energy(?: cards?)? from this pokémon and make your opponent's active pokémon (asleep|burned|confused|paralyzed|poisoned)\.$/;

const stripPeriod = (sentence) => sentence.replace(/\.$/, '');

/**
 * @param {string} attackText Printed attack text
 * @param {string} [selfName] The attacker's printed name (older prints name themselves)
 * @returns {{ cost: object, bonus: number, extraCondition: string|null, perEach: boolean,
 *   mandatory?: boolean, counterSwap?: { paid: number, unpaid: number },
 *   benchSpread?: { amount: number }, paidStatus?: string, consumed?: string[] }|null} `consumed` lists the
 *   normalized sentences this clause owns, so the step parser does not also run them. `paidStatus` is the
 *   Special Condition the defender gets only when the cost was paid.
 */
export function optionalCostBonusClause(attackText, selfName = '') {
  const sentences = normalizeAttackText(attackText, selfName).split(/(?<=\.)\s+/);
  for (const sentence of sentences) {
    const forStatus = DISCARD_FOR_STATUS.exec(sentence);
    if (!forStatus) continue;
    const [, count, basic, letter, status] = forStatus;
    return {
      cost: {
        kind: 'discardEnergy',
        count: COUNT_WORDS[count] || Number(count),
        energyType: LETTER_TYPES[letter] || null,
        basicOnly: Boolean(basic),
      },
      bonus: 0,
      extraCondition: null,
      perEach: false,
      paidStatus: status[0].toUpperCase() + status.slice(1),
      consumed: [stripPeriod(sentence)],
    };
  }
  for (let i = 0; i < sentences.length - 1; i++) {
    const swapCost = SWAP_COST.exec(sentences[i]);
    const swapPaid = swapCost && SWAP_PAID.exec(sentences[i + 1]);
    const swapUnpaid = swapPaid && SWAP_UNPAID.exec(sentences[i + 2] || '');
    if (swapUnpaid) {
      return {
        cost: { kind: 'selfCounters', exactly: Number(swapCost[1]) },
        bonus: 0,
        extraCondition: null,
        perEach: false,
        counterSwap: { paid: Number(swapPaid[1]), unpaid: Number(swapUnpaid[1]) },
        consumed: [i, i + 1, i + 2].map((j) => stripPeriod(sentences[j])),
      };
    }
    const benchIfPaid = swapCost && BENCH_IF_PAID.exec(sentences[i + 1]);
    if (benchIfPaid) {
      return {
        cost: { kind: 'selfCounters', exactly: Number(swapCost[1]) },
        bonus: 0,
        extraCondition: null,
        perEach: false,
        benchSpread: { amount: Number(benchIfPaid[1]) },
        consumed: [i, i + 1].map((j) => stripPeriod(sentences[j])),
      };
    }
    const lockIfPaid = swapCost && LOCK_IF_PAID.test(sentences[i + 1]);
    if (lockIfPaid) {
      return {
        cost: { kind: 'selfCounters', exactly: Number(swapCost[1]), then: LOCK_THEN },
        bonus: 0,
        extraCondition: null,
        perEach: false,
        consumed: [i, i + 1].map((j) => stripPeriod(sentences[j])),
      };
    }
    const forgoBonus = FORGO_DAMAGE.test(sentences[i]) && FORGO_BONUS.exec(sentences[i + 1]);
    if (forgoBonus) {
      return {
        cost: { kind: 'forgoDamage', nextTurnBonus: Number(forgoBonus[1]) },
        bonus: 0,
        extraCondition: null,
        perEach: false,
        consumed: [i, i + 1].map((j) => stripPeriod(sentences[j])),
      };
    }
    const perCard = PER_CARD.exec(sentences[i + 1]);
    const ownTools = perCard?.[3] === 'discarded' && DISCARD_OWN_TOOLS.test(sentences[i]);
    const revealed = perCard?.[3] === 'revealed' && REVEAL_NAMED.exec(sentences[i]);
    if (ownTools || revealed) {
      return {
        cost: ownTools ? { kind: 'discardOwnTools' } : { kind: 'revealHandNamed', name: revealed[1] },
        bonus: Number(perCard[1]),
        extraCondition: null,
        perEach: true,
        consumed: [stripPeriod(sentences[i])],
      };
    }
    const typedBench = DISCARD_TYPED_BENCH.exec(sentences[i]);
    const typedMill = typedBench && PER_TYPED_BENCH_MILL.exec(sentences[i + 1]);
    if (typedMill) {
      return {
        cost: { kind: 'discardBench', pokemonType: LETTER_TYPES[typedBench[1]], millOpponent: true },
        bonus: Number(typedMill[1]),
        extraCondition: null,
        perEach: true,
        consumed: [i, i + 1].map((j) => stripPeriod(sentences[j])),
      };
    }
    const perBench = DISCARD_BENCH.test(sentences[i]) && PER_BENCH.exec(sentences[i + 1]);
    if (perBench) {
      return {
        cost: { kind: 'discardBench' },
        bonus: Number(perBench[1]),
        extraCondition: null,
        perEach: true,
        consumed: [stripPeriod(sentences[i])],
      };
    }
    // Annihilape ex Angry Grudge: a mandatory "up to" cost the damage counts.
    const counters = PUT_COUNTERS.exec(sentences[i]);
    const scaled = counters && PER_COUNTER.exec(sentences[i + 1]);
    if (scaled) {
      return {
        cost: { kind: 'selfCounters', upTo: Number(counters[1]) },
        bonus: Number(scaled[1]),
        extraCondition: null,
        perEach: true,
        mandatory: true,
        consumed: [stripPeriod(sentences[i])],
      };
    }
    const toolThen = MANDATORY_TOOL.test(sentences[i]) && TOOL_THEN.exec(sentences[i + 1]);
    if (toolThen) {
      return {
        cost: { kind: 'discardTool', then: toolThen[2] },
        bonus: Number(toolThen[1]),
        extraCondition: null,
        perEach: false,
        mandatory: true,
        consumed: [i, i + 1].map((j) => stripPeriod(sentences[j])),
      };
    }
    const oppSpecial = OPP_SPECIAL_COST.test(sentences[i]) && PLAIN_IF_YOU_DO_BONUS.exec(sentences[i + 1]);
    if (oppSpecial) {
      return {
        cost: { kind: 'discardOppSpecialEnergy' },
        bonus: Number(oppSpecial[1]),
        extraCondition: null,
        perEach: false,
        mandatory: true,
        consumed: [i, i + 1].map((j) => stripPeriod(sentences[j])),
      };
    }
    const mandatory = MANDATORY.exec(sentences[i]);
    const readsDiscard = mandatory && DISCARDED_BONUS.exec(sentences[i + 1]);
    const mandatoryCost = readsDiscard && costOf(mandatory[1]);
    if (mandatoryCost) {
      return {
        cost: mandatoryCost,
        bonus: Number(readsDiscard[1]),
        extraCondition: null,
        perEach: false,
        mandatory: true,
        consumed: [stripPeriod(sentences[i])],
      };
    }
    const doMore = DO_MORE.exec(sentences[i]);
    const drawback = doMore && /^if you do, (.+)$/.exec(sentences[i + 1]);
    if (drawback) {
      const condition = doMore[2] ? doMore[2][0].toUpperCase() + doMore[2].slice(1) : null;
      return {
        cost: { kind: 'drawback', text: drawback[1], ...(condition ? { condition } : {}) },
        bonus: Number(doMore[1]),
        extraCondition: null,
        perEach: false,
      };
    }
    // Dark Magcargo: "… when you use this attack"; Staraptor FB LV.X: "Before doing damage, you may …".
    const offer = /^(?:before doing damage, )?you may (.+?)(?: when you use this attack)?\.$/.exec(sentences[i]);
    if (!offer) continue;
    const base = BASE_BONUS.exec(sentences[i + 1] || '');
    const baseCost = base && costOf(offer[1]);
    if (baseCost) {
      return {
        cost: baseCost,
        bonus: Number(base[1]) - Number(base[2]),
        extraCondition: null,
        perEach: false,
        consumed: [stripPeriod(sentences[i]), stripPeriod(sentences[i + 1])],
      };
    }
    // The bonus may follow a sibling clause ("If you discard a {R} … Burned. If you discard a
    // {F} …, this attack does 40 damage plus 20 more damage.").
    const bonusAt = [i + 1, i + 2].find((j) => BONUS.test(sentences[j] || ''));
    if (bonusAt === undefined) continue;
    const bonus = BONUS.exec(sentences[bonusAt]);
    const cost = costOf(offer[1]);
    if (!cost) return null;
    return {
      cost,
      bonus: Number(bonus[2]),
      extraCondition: bonus[1] || null,
      perEach: Boolean(bonus[3]),
      consumed: [stripPeriod(sentences[i])],
    };
  }
  return null;
}
