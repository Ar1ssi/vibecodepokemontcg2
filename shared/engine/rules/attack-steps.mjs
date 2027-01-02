/**
 * @file Printed attack clauses → resumable executor steps (design 030).
 *
 * The server attack phase runs damage, recoil, statuses, spread, draws, self Energy discards,
 * locks and deck searches through dedicated helpers. Every other clause is read here, one
 * anchored sentence template at a time, and emitted as a step for `executeSteps`
 * (handlers: effects/attack-steps.mjs, plus existing executor cases). A sentence that matches
 * no template is ignored: a missing effect is safer than a wrong one.
 * Pure: no state, no randomness.
 */

import { parseAbility } from './abilities.mjs';
import { MARKER_TEMPLATES, parseMarkerSentence } from './attack-markers.mjs';
import {
  attachDiscardToBenchSpread,
  deckMillScaling,
  parseAttackSearchClause,
} from './damage-parser.mjs';
import { parseEachFilter } from './each-filter.mjs';
import { normalizeAttackText } from './attack-text.mjs';
import { optionalCostBonusClause } from './optional-cost-bonus.mjs';
import { rewriteLegacyAttackWording } from './legacy-attack-wording.mjs';
import { TYPE_LETTER } from './tool-combat.mjs';

const WORD_COUNTS = { a: 1, an: 1, one: 1, two: 2, three: 3 };

function countOf(word) {
  const w = String(word || '').trim();
  if (/^\d+$/.test(w)) return Number(w);
  return WORD_COUNTS[w] || 1;
}

// Card kinds a printed play lock names ("Pokémon Tool, Special Energy, or Stadium") → the
// kinds reduce.mjs playLockReason compares against. No list is "any card".
const PLAY_LOCK_KINDS = {
  // Chimecho Bell of Silence (sm4-43): "any Pokémon that has an Ability" (played or evolved).
  'pokémon that has an ability': ['pokemonWithAbility'],
  item: ['item'],
  supporter: ['supporter'],
  stadium: ['stadium'],
  trainer: ['trainer'],
  'pokémon tool': ['tool'],
  'special energy': ['specialEnergy'],
  'basic energy': ['basicEnergy'],
  energy: ['basicEnergy', 'specialEnergy'],
};

function playLockStep(list, toEvolve) {
  if (toEvolve) return list === 'pokémon' ? { type: 'atkOppPlayLock', kinds: ['evolve'] } : null;
  if (!list || /^cards?$/.test(list)) return { type: 'atkOppPlayLock', kinds: ['any'] };
  // "Pokémon Tools or Stadium cards" (customhb Ice Rider Calyrex ex Pierce) names plural kinds.
  const names = list.split(/,\s*(?:or\s+)?|\s+or\s+/).map((name) => name.trim().replace(/(?<=tool|item|supporter|stadium)s$/, ''));
  const kinds = names.map((name) => PLAY_LOCK_KINDS[name]);
  return kinds.every(Boolean) ? { type: 'atkOppPlayLock', kinds: kinds.flat() } : null;
}

// Design 036 A9: "put N damage counters on each [of your opponent's] [benched] Pokémon
// <filter>". "Each Defending Pokémon" is the Active. An unowned "each Pokémon" is both
// sides: every such card prints "(both yours and your opponent's)", which the parser strips
// as reminder text. The plain opponent-wide form stays atkCountersEach.
function countersEachFiltered([, amount, opponentWord, bench, noun, tail]) {
  const filter = parseEachFilter(tail);
  if (filter === undefined) return null;
  const count = countOf(amount);
  if (noun === 'defending pokémon') {
    if (opponentWord || bench) return null;
    return { type: 'atkCountersEachFiltered', count, side: 'opponent', scope: 'active', filter };
  }
  return {
    type: 'atkCountersEachFiltered',
    count,
    side: opponentWord ? 'opponent' : 'both',
    scope: bench ? 'bench' : 'all',
    filter,
  };
}

// Re-exported: callers import the normalizer from here (attack-text.mjs is the leaf home).
export { normalizeAttackText };

// Leading clauses that gate a sentence on the attack's own coin flip, move it before
// damage, or make it optional. One gate per sentence; "You may" may follow another gate.
const GATES = [
  [/^if heads, /, { gate: 'heads' }],
  [/^if tails, /, { gate: 'tails' }],
  [/^for each heads, /, { perHeads: true }],
  // Garchomp ex Scale Shot: every coin of the flip came up heads.
  [/^if (?:all of them are|both are) heads, /, { allHeads: true }],
  [/^before doing damage, /, { before: true }],
  // Metagross X-Beam (customhb-1280): "Before you attack, you may discard …".
  [/^before you attack, /, { before: true }],
  // Hypno Spiral Aura.
  [/^if your opponent's active pokémon isn't knocked out by the damage from this attack, /, { requiresDefenderSurvived: true }],
  // Scizor Accelerate.
  // Corviknight Accelerate (customhb) says "your opponent's Pokémon".
  [/^if your opponent's (?:active )?pokémon is knocked out by (?:damage from )?this attack, /, { requiresDefenderKnockedOut: true }],
  // Centiskorch VMAX G-Max Centiferno, Blissey V Blissful Blast.
  [/^if you did any damage with this attack, /, { requiresDamageDealt: true }],
  [/^after your attack, /, {}],
  [/^after doing damage, /, {}],
  [/^then, /, {}],
];

function stripGates(sentence) {
  let rest = sentence;
  const flags = {};
  // "If exactly N is/are heads, …" (Misty's Psyduck ESP, design 049): runs on exactly N heads.
  const exact = /^if exactly (\d+) (?:is|are) heads, /.exec(rest);
  // Giovanni's Nidoking Intimidate: "If the Defending Pokémon's maximum HP is 50 or less, it
  // can't attack …" — read by the marker step (effects/attack-steps.mjs atkAddMarker) only.
  const maxHp = /^if your opponent's active pokémon's maximum hp is (\d+) or less, (?=it can't attack this pokémon )/.exec(rest);
  if (exact) {
    rest = rest.slice(exact[0].length);
    flags.headsExactly = Number(exact[1]);
  } else if (maxHp) {
    rest = rest.slice(maxHp[0].length);
    flags.defenderMaxHpAtMost = Number(maxHp[1]);
  } else {
    for (const [re, flag] of GATES) {
      if (re.test(rest)) {
        rest = rest.replace(re, '');
        Object.assign(flags, flag);
        break;
      }
    }
  }
  if (/^you may /.test(rest)) {
    rest = rest.replace(/^you may /, '');
    flags.optional = true;
  }
  return { rest, flags };
}

// Leading "If this Pokémon has at least N extra [type] Energy attached to it (in addition to
// this attack's cost), …" gates the rest of the sentence (design 048). Compound clauses
// ("1 extra {P} Energy and 1 extra {D} Energy") yield one requirement each.
const EXTRA_ENERGY_PREFIX = /^if this pokémon has at least (.+?) attached to it, (?:and )?/;
function leadingExtraEnergy(sentence) {
  const m = EXTRA_ENERGY_PREFIX.exec(sentence);
  if (!m) return null;
  if (!/^(?:\d+ extra (?:\{[a-z]\} )?energy(?:,? and )?)+$/.test(m[1])) return null;
  const requirements = [...m[1].matchAll(/(\d+) extra (?:\{([a-z])\} )?energy/g)].map((r) => ({
    count: Number(r[1]),
    energyType: r[2] ? r[2].toUpperCase() : null,
  }));
  return requirements.length > 0 ? { length: m[0].length, requirements } : null;
}

// Paldean Tauros Jet Headbutt (customhb-672): a leading "If this Pokémon has any {F} Energy
// attached, …" gates the rest of the sentence. A damage clause behind it ("this attack does …")
// belongs to the damage parser (reduce/attack-effect.mjs), not to a step.
const ATTACHED_ENERGY_PREFIX = /^if this pokémon has any \{([a-z])\} energy attached(?: to it)?, (?!this attack does)/;
function leadingAttachedEnergy(sentence) {
  const m = ATTACHED_ENERGY_PREFIX.exec(sentence);
  return m ? { length: m[0].length, energyType: m[1].toUpperCase() } : null;
}

const ENERGY_TYPE = String.raw`(?:basic )?(?:\{([a-z])\} )?(?:basic )?`;

// The five Special Conditions: lower-case words for the printed-text patterns, and capitalised
// names for the steps.
const CONDITION_WORDS = ['asleep', 'burned', 'confused', 'paralyzed', 'poisoned'];
const CONDITION = CONDITION_WORDS.join('|');
const capitalize = (word) => word[0].toUpperCase() + word.slice(1);
const SPECIAL_CONDITIONS = CONDITION_WORDS.map(capitalize);

// "heal 30 damage" / "heal all damage" / "remove 3 damage counters" / "remove a damage counter".
const HEAL = String.raw`(?:heal (\d+|all) damage|remove (\d+|an?|all) damage counters?)`;

// The two HEAL captures → a step amount in damage counters, or `all`.
function healAmount(healWord, removeWord) {
  const word = healWord ?? removeWord;
  if (word === 'all') return { all: true };
  if (healWord != null) return { count: Math.floor(Number(healWord) / 10) };
  return { count: countOf(removeWord) };
}

// ── single-sentence templates ───────────────────────────────────────────────
// Each entry: [regex, (match, sentence) => step | null]. The regex is anchored on the
// sentence with its gate removed and its final period stripped.
const TEMPLATES = [
  // Imakuni?'s Doduo Harmonize: joke text with no rules effect beyond the printed damage — a
  // recognized no-op so the engine (and audits) don't read it as unparsed.
  [
    /^from the moment you use this attack, you must begin to sing a song$/,
    () => ({ type: 'atkJokeNoOp' }),
  ],
  // Switch / gust
  [/^switch this pokémon with 1 of your benched pokémon(?:, if any)?$/, () => ({ type: 'atkSwitchSelf' })],
  [
    /^(?:switch (?:in )?1 of your opponent's benched pokémon (?:with|to) (?:their active pokémon|your opponent's active pokémon|the active spot)|switch your opponent's active pokémon with 1 of (?:their|your opponent's) benched pokémon(?:, if any)?)$/,
    () => ({ type: 'atkGust', chooser: 'self' }),
  ],
  [
    /^(?:switch out your opponent's (?:active )?pokémon(?: to the bench)?|have your opponent switch (?:their|your opponent's) active pokémon with 1 of their benched pokémon|your opponent switches (?:their|your opponent's) active pokémon with 1 of their benched pokémon(?:, if any)?)$/,
    () => ({ type: 'atkGust', chooser: 'opponent' }),
  ],
  // Older wordings ("1 of the Defending Pokémon" is the Active Pokémon): Kabutops Luring Antenna,
  // Feraligatr / Machamp Drag Off, Wurmple String Pull, Scizor Snatch, Hypno Spiral Aura.
  [
    /^(?:choose 1 of your opponent's benched pokémon( with no damage counters on it)? and switch (?:it with (?:1 of )?your opponent's active pokémon|your opponent's active pokémon with it)|switch 1 of your opponent's benched pokémon with 1 of your opponent's active pokémon|if your opponent has any benched pokémon, choose 1 of them and switch it with your opponent's active pokémon)$/,
    (m) => ({ type: 'atkGust', chooser: 'self', ...(m[1] ? { filter: 'undamaged' } : {}) }),
  ],
  // Celebi Prism Star Time Distortion, Porygon-Z Digital Reboot.
  [
    /^devolve (?:any number of|as many of) your benched pokémon as many times as you like$/,
    () => ({ type: 'atkDevolveOwnBench' }),
  ],
  // Technical Machine: Confuse Trick.
  [
    /^move the pokémon tool attached to this pokémon to your opponent's active pokémon(?:\. if that pokémon already has a pokémon tool attached to it, discard that pokémon tool and attach the moved pokémon tool to it instead)?$/,
    () => ({ type: 'atkMoveToolToOpponent' }),
  ],
  // Kleavor V Stone Axe (customhb-1214).
  [
    /^if your opponent's active pokémon is knocked out, their new active pokémon takes (\d+) damage when moving to the active spot$/,
    (m) => ({ type: 'atkPromotionDamage', amount: Number(m[1]) }),
  ],
  // Hisuian Zorua Trick (customhb-749).
  [
    /^switch your opponent's (?:active )?pokémon tool card with this pokémon's attached pokémon tool card$/,
    () => ({ type: 'atkSwapTools' }),
  ],
  // Cofagrigus Slap of Misfortune, Unown E Hidden Power.
  [
    /^(?:whenever your opponent flips a coin during their next turn|during your opponent's next turn, whenever your opponent flips a coin), treat it as tails$/,
    () => ({ type: 'atkOppCoinsTails' }),
  ],
  // customhb Drednaw VMAX G-Max Stonesurge (effects/attack-steps.mjs atkOppAttachTrap).
  [
    /^during your opponent's next turn, whenever your opponent attaches an? energy(?: card)? to (?:a|1 of their) pokémon, put (\d+) damage counters? on that pokémon$/,
    (m) => ({ type: 'atkOppAttachTrap', count: Number(m[1]) }),
  ],
  // customhb Heatran VMAX Max Flare (swsh10-026, set.json record customhb-1313): the trap puts a
  // Special Condition on the Active Pokémon an Energy is attached to.
  [
    /^during your opponent's next turn, if they attach any energy(?: cards?)? to their active pokémon, that pokémon is now (asleep|burned|confused|paralyzed|poisoned)$/,
    (m) => ({ type: 'atkOppAttachTrap', status: m[1][0].toUpperCase() + m[1].slice(1) }),
  ],
  // Max Flare's second sentence rides the first one's window: Energy attached to a Benched Pokémon leaves counters on it.
  [
    /^if they attach any energy(?: cards?)? to their benched pokémon, put (\d+) damage counters? on that pokémon$/,
    (m) => ({ type: 'atkOppAttachTrap', count: Number(m[1]), zone: 'bench' }),
  ],
  // Torterra Land Shake.
  [
    /^during your opponent's next turn, when your opponent puts a basic pokémon from their hand onto their bench, put (\d+) damage counters on that pokémon$/,
    (m) => ({ type: 'atkOppBenchTrap', count: Number(m[1]) }),
  ],
  // Wobbuffet Shadow Tag (reduce.mjs resolveDeferredKnockouts places them).
  [
    /^put (\d+) damage counters on your opponent's active pokémon at the end of your opponent's next turn$/,
    (m) => ({
      type: 'atkAddMarker',
      target: 'opponentActive',
      window: 'opponentNextTurn',
      marker: { kind: 'deferredCounters', count: Number(m[1]) },
    }),
  ],
  // Giratina ex Shadow Force (customhb): whichever Pokémon is Active then takes the damage
  // (turn.mjs resolveDeferredKnockouts).
  [
    /^at the end of your opponent's next turn, (?:(?:their|your opponent's) active pokémon takes|this attack does) (\d+) damage(?: to their active pokémon)?$/,
    (m) => ({ type: 'atkDeferredActiveDamage', amount: Number(m[1]) }),
  ],
  // Yveltal-GX Doom Count GX (customhb-1051): whichever Pokémon is Active at the end of the attacker's
  // next turn is Knocked Out (turn.mjs applyDeferredActiveDamage).
  [
    /^at the end of your next turn, your opponent's active pokémon is knocked out$/,
    () => ({ type: 'atkDeferredActiveDamage', knockOut: true, turns: 2 }),
  ],
  // Jirachi Wish (custom set): the heal waits for the end of the attacker's next turn
  // (turn.mjs applyDeferredActiveHeal); damage-parser.mjs leaves it out of the immediate heal.
  [
    /^at the end of your next turn, heal (\d+) damage from your active pokémon$/,
    (m) => ({ type: 'atkDeferredActiveHeal', amount: Number(m[1]) }),
  ],
  // Garchomp Outrage (customhb-041, set.json record): the retreat lock is parseNextTurnLock's; the forced
  // use is legality.mjs mustUseAttackBlockReason's.
  [
    /^during your next turn, this pokémon can't retreat, and you must use (.+?) before you end your turn$/,
    (m) => ({ type: 'atkMustUseNextTurn', attackName: m[1].trim() }),
  ],
  // Garchomp Outrage: the Confusion lands on this Pokémon when your next turn ends
  // (turn.mjs applyDeferredSelfConditions).
  [
    new RegExp(String.raw`^at the end of your next turn, this pokémon is now (${CONDITION})$`),
    (m) => ({ type: 'atkDeferredSelfCondition', condition: capitalize(m[1]) }),
  ],
  // Unown Hidden Power (Unseen Forces I): after its switch, "The new Defending Pokémon is now
  // Burned and Confused." Delcatty Captivating Tail (swsh3-142), Roserade Inviting Poison
  // (sm5-5): "The new Active Pokémon is now …" — with no switch there is no new Active Pokémon,
  // so nothing is affected (compendium 366, 498).
  [
    new RegExp(String.raw`^the new (?:defending|active) pokémon is now (${CONDITION})(?: and (${CONDITION}))?$`),
    (m) =>
      conditionList(m.slice(1).filter(Boolean).join(' ')).map((condition) => ({
        type: 'atkApplyCondition',
        condition,
        requiresSwitch: true,
      })),

  ],
  // Forretress Rapid Spin: the opponent switches first, then the attacker.
  [
    /^if your opponent has any benched pokémon, (?:he or she|they) chooses? 1 of them and switch(?:es)? it with their active pokémon, then, if you have any benched pokémon, you switch 1 of them with your active pokémon$/,
    () => [{ type: 'atkGust', chooser: 'opponent' }, { type: 'atkSwitchSelf' }],
  ],

  // Golduck Mind Play: a random card from the opponent's hand is looked at before damage (the
  // damage reads it); a Trainer is then discarded, anything else stays in their hand.
  [
    /^choose 1 card from your opponent's hand without looking$/,
    () => ({ type: 'atkPickOppHandCard', beforeDamage: true, countsForDamage: true }),
  ],
  [
    /^if that card is an? (.+?) card, this attack does \d+ damage plus \d+ more damage, and discard that card$/,
    (m) => ({ type: 'atkDiscardRecordedIf', phrase: `${m[1]} card` }),
  ],
  // Coalossal VMAX Eruption Shot: the damage bonus is the damage parser's; the attach runs after.
  [
    /^if that card is an? (.+?) card, this attack does \d+ more damage, and attach that card to this pokémon$/,
    (m) => ({ type: 'atkAttachDiscardedForDamage', phrase: `${m[1]} card` }),
  ],

  // Move Energy. Articuno ex Ice Gift: "You may move a {W} Energy attached to Articuno ex to 1
  // of your Pokémon" — to itself would do nothing, so the choice is among the others.
  [
    new RegExp(String.raw`^move (an?|\d+) ${ENERGY_TYPE}energy(?: cards?)? (?:from|attached to) this pokémon to 1 of your pokémon$`),
    (m, s) => ({ type: 'atkMoveEnergy', from: 'self', to: 'bench', count: countOf(m[1]), ...energyFilter(m[2], s) }),
  ],
  [
    new RegExp(String.raw`^move (an?|\d+|all) ${ENERGY_TYPE}energy(?: cards?)? (?:from|attached to) this pokémon to 1 of your benched pokémon$`),
    (m, s) => ({
      type: 'atkMoveEnergy',
      from: 'self',
      to: 'bench',
      ...(m[1] === 'all' ? { all: true } : { count: countOf(m[1]) }),
      ...energyFilter(m[2], s),
    }),
  ],
  [
    new RegExp(String.raw`^move all ${ENERGY_TYPE}energy(?: cards?)? (?:from|attached to) this pokémon to your benched pokémon in any way you like$`),
    (m, s) => ({ type: 'atkMoveEnergy', from: 'self', to: 'bench', all: true, spread: true, ...energyFilter(m[1], s) }),
  ],
  [
    new RegExp(String.raw`^move (an?|any number of|any amount of) ${ENERGY_TYPE}energy(?: cards?)? from (?:1 of )?your benched pokémon to this pokémon$`),
    (m, s) => ({
      type: 'atkMoveEnergy',
      from: 'bench',
      to: 'self',
      ...(/any/.test(m[1]) ? { anyNumber: true } : { count: 1 }),
      ...energyFilter(m[2], s),
    }),
  ],
  [
    // Shaymin LV.X Energy Flare prints "is any way you like".
    new RegExp(String.raw`^move (?:any number of|any amount of|as many) ${ENERGY_TYPE}energy(?: cards?)? (?:from|attached to) your pokémon to your other pokémon i[ns] any way you like$`),
    (m, s) => ({ type: 'atkMoveEnergy', from: 'any', to: 'any', anyNumber: true, spread: true, ...energyFilter(m[1], s) }),
  ],
  [
    new RegExp(String.raw`^move (an?|\d+) ${ENERGY_TYPE}energy(?: cards?)? (?:from|attached to) 1 of your benched pokémon to your active pokémon$`),
    (m, s) => ({ type: 'atkMoveEnergy', from: 'bench', to: 'active', count: countOf(m[1]), ...energyFilter(m[2], s) }),
  ],
  [
    new RegExp(String.raw`^move an? ${ENERGY_TYPE}energy(?: cards?)? (?:from|attached to) 1 of your pokémon to another of your pokémon$`),
    (m, s) => ({ type: 'atkMoveEnergy', from: 'any', to: 'any', count: 1, ...energyFilter(m[1], s) }),
  ],
  // Mothim/Ninjask Quick Touch: "You may switch this Pokémon with 1 of your Benched Pokémon. If
  // you do, [you may] move {as many/any number of} [{type}] Energy cards attached to this
  // Pokémon [as you like] to the new Active Pokémon." Chained after the optional switch step.
  [
    new RegExp(String.raw`^move (?:as many|any number of) ${ENERGY_TYPE}energy(?: cards?)? (?:from|attached to) this pokémon(?: as you like)? to the new active pokémon$`),
    (m, s) => ({ type: 'atkMoveEnergy', from: 'selfToNewActive', anyNumber: true, ...energyFilter(m[1], s) }),
  ],
  // Rest-of-game effects (design 036 E): kept on the attacking player, read by the damage path
  // and the attack legality gate.
  [
    /^for the rest of this game, your pokémon's attacks do (\d+) more damage to your opponent's active pokémon$/,
    (m) => ({ type: 'atkRestOfGame', effect: { kind: 'damageBonus', amount: Number(m[1]) } }),
  ],
  [
    /^for the rest of this game, your \{([a-z])\} pokémon take (\d+) less damage from your opponent's attacks$/,
    (m) => ({ type: 'atkRestOfGame', effect: { kind: 'damageReduce', amount: Number(m[2]), pokemonType: m[1] } }),
  ],
  [/^for the rest of this game, your opponent can't use any gx attacks$/, () => ({ type: 'atkRestOfGame', effect: { kind: 'gxLock' } })],
  // customhb Latios GX Jetstream GX.
  [/^for the rest of this game, your pokémon have no retreat cost$/, () => ({ type: 'atkRestOfGame', effect: { kind: 'noRetreatCost' } })],
  // customhb Scyther Harvesting Scythe: the opponent's Energy onto your own Pokémon.
  [
    new RegExp(String.raw`^move (?:an?|1) ${ENERGY_TYPE}energy(?: card)? (?:from|attached to) your opponent's active pokémon to 1 of your (benched )?pokémon$`),
    (m, s) => ({
      type: 'atkMoveEnergy',
      from: 'opponentActive',
      to: m[2] ? 'ownBench' : 'own',
      count: 1,
      ...energyFilter(m[1], s),
    }),
  ],
  // Orthworm Earth Eater (custom set): the opponent's Active Energy onto this Pokémon.
  [
    new RegExp(String.raw`^(?:you may )?move (?:an?|1) ${ENERGY_TYPE}energy(?: card)? (?:from|attached to) your opponent's active pokémon to this pokémon$`),
    (m, s) => ({ type: 'atkMoveEnergy', from: 'opponentActive', to: 'self', count: 1, ...energyFilter(m[1], s) }),
  ],
  // customhb Zweilous Split the difference (sv02-139 reprint): across the two sides, one Energy each way.
  [
    new RegExp(String.raw`^move (?:an?|1) ${ENERGY_TYPE}energy(?: card)? (?:from|attached to) 1 of your opponent's pokémon to 1 of your pokémon$`),
    (m, s) => ({ type: 'atkMoveEnergy', from: 'opponentToOwn', count: 1, ...energyFilter(m[1], s) }),
  ],
  [
    new RegExp(String.raw`^move (?:an?|1) ${ENERGY_TYPE}energy(?: card)? (?:from|attached to) 1 of your pokémon to 1 of your opponent's pokémon$`),
    (m, s) => ({ type: 'atkMoveEnergy', from: 'ownToOpponent', count: 1, ...energyFilter(m[1], s) }),
  ],
  // Opponent Energy between their own Pokémon.
  [
    new RegExp(String.raw`^move (?:an?|1) ${ENERGY_TYPE}energy(?: card)? (?:from|attached to) your opponent's active pokémon to (?:1 of (?:their|your opponent's) benched pokémon|another of (?:their|your opponent's) pokémon)$`),
    (m, s) => ({ type: 'atkMoveEnergy', from: 'opponentActive', to: 'opponentBench', count: 1, ...energyFilter(m[1], s) }),
  ],
  [
    new RegExp(String.raw`^move (?:an?|1) ${ENERGY_TYPE}energy(?: card)? (?:from|attached to) 1 of your opponent's pokémon to another of (?:their|your opponent's) pokémon$`),
    (m, s) => ({ type: 'atkMoveEnergy', from: 'opponentAny', to: 'opponentAny', count: 1, ...energyFilter(m[1], s) }),
  ],
  [
    new RegExp(String.raw`^move (?:an?|1) ${ENERGY_TYPE}energy(?: card)? (?:from|attached to) 1 of your opponent's benched pokémon to their active pokémon$`),
    (m, s) => ({ type: 'atkMoveEnergy', from: 'opponentBench', to: 'opponentActive', count: 1, ...energyFilter(m[1], s) }),
  ],
  // Deck look / reorder (the opponent-only block form stays atkLookOppDeck).
  [
    /^look at the top (\d+) cards (?:of|on) (your|your opponent's|either player's) deck,? and put them back (?:on top of (?:your|their|that player's|your opponent's) deck )?in any order(?: you like)?$/,
    (m) => ({
      type: 'atkLookDeckReorder',
      count: Number(m[1]),
      side: m[2] === 'your' ? 'self' : m[2] === 'either player\'s' ? 'either' : 'opponent',
    }),
  ],
  // customhb Alolan Diglett Spelunk (set.json record customhb-1354, from cardback): the bottom cards
  // come back to the top in an order the player picks.
  [
    /^look at the bottom (\d+) cards of your deck and put them on top of your deck in any order$/,
    (m) => ({ type: 'atkLookDeckReorder', count: Number(m[1]), side: 'self', fromBottom: true }),
  ],
  // Krokorok Vision (customhb-589, set.json record from cardback): "you may look at the top 2 cards
  // of your deck and rearrange them in any way you like".
  [
    /^(?:you may )?look at the top (\d+) cards (?:of|on) (your|your opponent's) deck and rearrange them in any way you like$/,
    (m) => ({ type: 'atkLookDeckReorder', count: Number(m[1]), side: m[2] === 'your' ? 'self' : 'opponent' }),
  ],
  // Hypno [Fossil 8] Prophecy: "Look at up to 3 cards from the top of either player's deck and
  // rearrange them as you like."
  [
    /^look at up to (\d+) cards from the top of (your|your opponent's|either player's) deck and rearrange them as you like$/,
    (m) => ({
      type: 'atkLookDeckReorder',
      count: Number(m[1]),
      side: m[2] === 'your' ? 'self' : m[2] === "either player's" ? 'either' : 'opponent',
      upTo: true,
    }),
  ],
  // Per-Bench attach (Mega Gardevoir ex Overflowing Wishes, Mudsdale Mud Stock).
  [
    new RegExp(String.raw`^for each of your benched pokémon, search your deck for an? ${ENERGY_TYPE}energy card and attach it to that pokémon$`),
    (m, s) => ({ type: 'atkAttachEachBench', source: 'deck', ...energyFilter(m[1], s) }),
  ],
  [
    new RegExp(String.raw`^attach an? ${ENERGY_TYPE}energy card from your discard pile to each of your benched pokémon$`),
    (m, s) => ({ type: 'atkAttachEachBench', source: 'discard', ...energyFilter(m[1], s) }),
  ],
  // Blaziken VMAX Max Blaze: "… of your Benched Rapid Strike Pokémon …" (`tag`).
  [
    new RegExp(String.raw`^choose up to (\d+) of your benched (rapid strike |single strike |fusion strike |team plasma )?pokémon and attach an? ${ENERGY_TYPE}energy card from your discard pile to each of them$`),
    (m, s) => ({
      type: 'atkAttachEachBench',
      source: 'discard',
      max: Number(m[1]),
      ...(m[2] ? { tag: m[2].trim() } : {}),
      ...energyFilter(m[3], s),
    }),
  ],
  // Latias Prism Star Dreamy Mist: "… to each of your Basic Benched {N} Pokémon".
  [
    new RegExp(String.raw`^attach an? ${ENERGY_TYPE}energy card from your discard pile to each of your basic benched \{([a-z])\} pokémon$`),
    (m, s) => ({ type: 'atkAttachEachBench', source: 'discard', basicOnly: true, pokemonType: m[2], ...energyFilter(m[1], s) }),
  ],
  // Druddigon Dragon's Fury: a typed attach target; Carbink BREAK Diamond Gift attaches 2.
  [
    new RegExp(String.raw`^attach (an?|\d+) ${ENERGY_TYPE}energy cards? from your discard pile to 1 of your \{([a-z])\} pokémon$`),
    (m, s) => ({ type: 'atkAttach', source: 'discard', count: countOf(m[1]), ...energyFilter(m[2], s), target: 'any', pokemonType: m[3] }),
  ],
  // Thundurus-EX Raiden Knuckle: "… to 1 of your Benched Team Plasma Pokémon".
  [
    new RegExp(String.raw`^attach (an?|\d+) ${ENERGY_TYPE}energy cards? from your discard pile to 1 of your benched team plasma pokémon$`),
    (m, s) => ({ type: 'atkAttach', source: 'discard', count: countOf(m[1]), ...energyFilter(m[2], s), target: 'bench', tag: 'team plasma' }),
  ],
  // Pichu Paste: "… attach it to 1 of your Pokémon that has δ on its card".
  [
    new RegExp(String.raw`^search your discard pile for an? ${ENERGY_TYPE}energy card and attach it to 1 of your pokémon that has δ on its card$`),
    (m, s) => ({ type: 'atkAttach', source: 'discard', count: 1, ...energyFilter(m[1], s), target: 'any', tag: 'δ' }),
  ],
  // Magneton Plasma: "If there are any {L} Energy cards in your discard pile, attach 1 of them".
  [
    /^if there are any \{([a-z])\} energy cards in your discard pile, attach 1 of them to this pokémon$/,
    (m) => ({ type: 'atkAttach', source: 'discard', count: 1, energyType: m[1].toUpperCase(), target: 'self' }),
  ],
  // Solgaleo / Lunala Prism Star: "For each of your opponent's Pokémon in play, attach a {M}
  // Energy card from your discard pile to your Pokémon in any way you like."
  [
    new RegExp(String.raw`^for each of your opponent's pokémon in play, attach an? ${ENERGY_TYPE}energy card from your discard pile to your pokémon in any way you like$`),
    (m, s) => ({ type: 'atkAttach', source: 'discard', countFrom: 'opponentInPlay', ...energyFilter(m[1], s), target: 'any', spread: true }),
  ],
  // Alolan Marowak Dance of Flames (sm4-12).
  [
    new RegExp(String.raw`^for each energy attached to your opponent's pokémon, attach an? ${ENERGY_TYPE}energy card from your discard pile to your pokémon in any way you like$`),
    (m, s) => ({ type: 'atkAttach', source: 'discard', countFrom: 'opponentEnergy', ...energyFilter(m[1], s), target: 'any', spread: true }),
  ],
  // Shuffle clauses.
  // Flabébé Secret Blessings (sm6-84): "Shuffle 3 in any combination of Pokémon and basic Energy
  // cards from your discard pile into your deck."
  [
    /^shuffle (up to \d+|\d+) in any combination of pokémon and basic energy cards from your discard pile into your deck$/,
    (m) => ({ type: 'atkShuffleFromDiscard', ...attachCount(m[1]), what: 'Pokémon or Basic Energy' }),
  ],
  [
    // customhb Snorlax VMAX G-Max Replenish: "Shuffle any 4 cards from your discard pile back into your deck."
    new RegExp(String.raw`^shuffle (up to \d+|(?:any )?\d+|an?) ((?:basic )?(?:\{[a-z]\} )?(?:basic )?energy|item|trainer|pokémon)?\s?cards? from your discard pile (?:back )?into your deck$`),
    (m, s) => ({
      type: 'atkShuffleFromDiscard',
      ...attachCount(m[1].replace(/^any /, '')),
      ...(m[2] && /energy/.test(m[2]) ? { what: 'energy', ...energyFilter(/\{([a-z])\}/.exec(m[2])?.[1], s) } : {}),
      ...(m[2] && !/energy/.test(m[2]) ? { what: recoverWhat(m[2]) } : {}),
    }),
  ],
  [
    /^(?:your opponent shuffles their active pokémon and all (?:attached cards|cards attached to it) into their deck|shuffle your opponent's active pokémon and all cards attached to it into their deck)$/,
    () => ({ type: 'atkShuffleOppActive' }),
  ],
  [
    /^shuffle 1 of your benched pokémon and all attached cards into your deck$/,
    () => ({ type: 'atkShuffleOwnBench' }),
  ],
  // Palkia-GX Zero Vanish-GX: every opponent Pokémon sheds its Energy into their deck.
  [
    // Rowlet & Alolan Exeggutor-GX Tropical Hour-GX: "your opponent shuffles all Energy from
    // all of their Pokémon into their deck".
    /^(?:shuffle all energy (?:from|attached to) each of your opponent's pokémon|your opponent shuffles all energy from all of their pokémon) into their deck$/,
    () => ({ type: 'atkShuffleOppEnergy' }),
  ],
  // Banette Cursed Words: the opponent picks the cards.
  [
    /^your opponent chooses (\d+) cards? from their hand and shuffles (?:those|that) cards? into their deck$/,
    (m) => ({ type: 'atkOppHandToDeck', count: Number(m[1]) }),
  ],
  [
    /^your opponent shuffles their hand into their deck and draws (\d+) cards$/,
    (m) => ({ type: 'atkOppShuffleHandDraw', count: Number(m[1]) }),
  ],
  // Old switch wordings with a Bench qualifier (Vikavolt Volt Switch, Honchkrow Callous Wings).
  [
    /^switch this pokémon with 1 of your benched (?:\{([a-z])\} pokémon|([a-z][a-z' .-]*?))$/,
    (m) => ({ type: 'atkSwitchSelf', ...(m[1] ? { benchType: m[1] } : { benchName: m[2] }) }),
  ],
  [
    /^move (\d+|a) damage counters? from 1 of your ((?:[a-z'.-]+ )*?)pokémon to another of your pokémon$/,
    (m) => ({
      type: 'atkMoveCounterBetween',
      count: countOf(m[1]),
      ...(m[2].trim() ? { fromName: m[2].trim() } : {}),
    }),
  ],
  [/^switch a card from your hand with the top card of your deck$/, () => ({ type: 'atkHandDeckTopSwap' })],
  [
    /^switch 1 of your opponent's face-down prize cards with the top card of their deck$/,
    () => ({ type: 'atkOpponentPrizeDeckSwap' }),
  ],
  // Mr. Mime Pantomime / Rattata Trickery: the same swap on your own Prizes.
  [
    /^switch 1 of your (?:face-down )?prize(?: card)?s? with the top card of your deck$/,
    () => ({ type: 'atkOpponentPrizeDeckSwap', own: true }),
  ],

  // Self Energy discard behind the attack's own coin (design 032); parseAttackSteps drops
  // the ungated form, which parseAttackEnergyDiscard runs.
  // Latias Mist Ball (SM135): "If tails, discard a {R} Energy and a {P} Energy from this Pokémon."
  [
    /^discard an? \{([a-z])\} energy and an? \{([a-z])\} energy from this pokémon$/,
    (m) => ({ type: 'atkDiscardSelfEnergy', count: 2, energyPair: [m[1].toUpperCase(), m[2].toUpperCase()] }),
  ],
  [
    /^discard (an?|\d+|all) (?:\{([a-z])\} )?energy(?: cards?)? (?:from|attached to) this pokémon$/,
    (m) => ({
      type: 'atkDiscardSelfEnergy',
      ...discardCount(m[1]),
      ...(m[2] ? { energyType: m[2].toUpperCase() } : {}),
    }),
  ],

  // customhb Dondozo ex Swallow Whole (set.json record customhb-1368): "If you do, discard all Energy and
  // Pokémon Tool cards attached to this Pokémon." (the drawback of a "You may do N more damage" offer).
  [
    /^discard all energy(?: cards?)? and pokémon tools?(?: cards?)? attached to this pokémon$/,
    () => ({ type: 'atkDiscardSelfAttached' }),
  ],

  // "…this attack does N more damage. [Then,] discard that Stadium." (Gaia Volcano, Draconic
  // Disaster, Desert Hurricane, Somersault Dive): the damage parser reads the bonus, this
  // clears the Stadium after damage. (Flygon Desert Geyser's conditional wording is a BLOCK.)
  [/^discard that stadium(?: card)?$/, () => ({ type: 'atkDiscardStadium', owner: 'any' })],
  // Single Strike Urshifu Field Crush (customhb).
  // Bergmite Break Open (sm6-29): with a status that reads the discard ("If you discarded a
  // Stadium in this way, …", attack-conditions.mjs discardedCardIs), it goes before damage.
  [
    /^if your opponent has a stadium in play, discard it$/,
    (m, rest, context) =>
      context?.fullText && /if you discarded a stadium in this way, [^.]*\bis now\b/.test(context.fullText)
        ? { type: 'atkDiscardStadium', owner: 'opponent', beforeDamage: true, countsForDamage: true }
        : { type: 'atkDiscardStadium', owner: 'opponent' },
  ],
  // Great Tusk ex Bedrock Breaker, Kingdra-EX Big Storm, Lugia VSTAR Tempest Dive ("You may …"),
  // Brock's Primeape Mega Thrash / Light Piloswine Knock Over ("If there is a Stadium card in
  // play, [you may] discard it").
  [
    /^(you may )?discard (?:a|any|the) stadium(?: card)? in play$/,
    (m) => ({ type: 'atkDiscardStadium', owner: 'any', ...(m[1] ? { optional: true } : {}) }),
  ],
  [
    /^if there is (?:a|any) stadium card in play, (you may )?discard it$/,
    (m) => ({ type: 'atkDiscardStadium', owner: 'any', ...(m[1] ? { optional: true } : {}) }),
  ],
  // Corviknight VMAX G-Max Wind Rage (customhb-1092, set.json record): the Stadium and every opponent's Tool.
  [
    /^discard a stadium in play and (?:discard )?all pokémon tools attached to your opponent's pokémon$/,
    () => [
      { type: 'atkDiscardStadium', owner: 'any' },
      { type: 'atkDiscardOppTools', scope: 'any', all: true },
    ],
  ],

  // Discard from the opponent. Exploud ex Derail: "Discard a Special Energy card, if any,
  // attached to the Defending Pokémon"; Typhlosion Evaporating Heat: "Discard a {W} Energy …".
  [
    /^discard (an?|\d+|all|up to \d+) (?:(special )|(basic )|\{([a-z])\} )?energy(?: cards?)?(?:, if any,)? (?:from|attached to) your opponent's active pokémon(?:, if any)?$/,
    (m) => ({
      type: 'atkDiscardOppEnergy',
      scope: 'active',
      ...discardCount(m[1]),
      ...(m[2] ? { special: true } : {}),
      ...(m[3] ? { basic: true } : {}),
      ...(m[4] ? { energyType: m[4].toUpperCase() } : {}),
    }),
  ],
  // Primal Kyogre ex Primordial Sea (customhb-1342, set.json record): "Discard a {F} or {R} Energy from your opponent's Active Pokémon."
  [
    /^discard an? \{([a-z])\} or \{([a-z])\} energy(?: cards?)? from your opponent's active pokémon$/,
    (m) => ({ type: 'atkDiscardOppEnergy', scope: 'active', count: 1, energyTypes: [m[1].toUpperCase(), m[2].toUpperCase()] }),
  ],
  // Primal Groudon ex Desolate Land (customhb-1343, set.json record): "Choose 1 of your opponent's Pokémon in play and
  // discard a {W} Energy from that Pokémon." Picking the Energy picks the Pokémon.
  [
    /^choose 1 of your opponent's pokémon in play and discard (an?|\d+) (?:\{([a-z])\} )?energy(?: cards?)? from that pokémon$/,
    (m) => ({ type: 'atkDiscardOppEnergy', scope: 'any', count: countOf(m[1]), ...(m[2] ? { energyType: m[2].toUpperCase() } : {}) }),
  ],
  // Hoopa GX Wormhole GX (customhb-1050): "Put all Energy attached to your opponent's Active Pokémon into the Lost Zone."
  [
    /^put all energy attached to your opponent's active pokémon (?:into|in) the lost zone$/,
    () => ({ type: 'atkDiscardOppEnergy', scope: 'active', all: true, toLostZone: true }),
  ],
  // Decidueye Poltergeist (customhb-1158): "If your opponent's Active Pokémon has a Pokémon Tool attached, put it into the Lost Zone."
  [
    /^if your opponent's active pokémon has a pokémon tool attached, put it (?:into|in) the lost zone$/,
    () => ({ type: 'atkDiscardOppTools', scope: 'active', all: true, toLostZone: true }),
  ],
  // Technical Machine: Spite (customhb-523): the offer exists only while the Defending Pokémon
  // has a Special Condition.
  [
    /^if your opponent's active pokémon has a special condition, you may discard (an?) energy(?: cards?)? attached to that pokémon$/,
    () => ({ type: 'atkDiscardOppEnergy', scope: 'active', count: 1, optional: true, requiresOppCondition: true }),
  ],
  // customhb Mega Dragalge ex Poison Pulse: every Tool and every Special Energy on the Defending Pokémon.
  [
    /^discard all pokémon tools and special energy(?: cards?)? (?:from|attached to) your opponent's active pokémon$/,
    () => [
      { type: 'atkDiscardOppTools', scope: 'active', all: true },
      { type: 'atkDiscardOppEnergy', scope: 'active', all: true, special: true },
    ],
  ],
  // Scizor V Hack Off.
  [
    /^discard a pokémon tool and a special energy from your opponent's active pokémon$/,
    () => [
      { type: 'atkDiscardOppTools', scope: 'active', count: 1 },
      { type: 'atkDiscardOppEnergy', scope: 'active', count: 1, special: true },
    ],
  ],
  // Giratina Distortion Door (sm8-97), via effect-wording.mjs: "put 1 damage counter on 2 of your
  // opponent's Benched Pokémon" reads as choosing the 2 first.
  [
    /^choose (\d+) of your opponent's (benched )?pokémon and put (\d+) damage counters? on each of them$/,
    // Attacks place these counters through the damage parser's target clause (attackTargetClause).
    (m, rest, context) =>
      context?.forAbility
        ? { type: 'atkCountersOnChosen', targets: Number(m[1]), count: Number(m[3]), scope: m[2] ? 'bench' : 'all' }
        : null,
  ],
  // Marshadow Let Loose (sm3.5-45).
  [
    /^have each player shuffle their hand into their deck and draw (\d+) cards$/,
    (m) => ({ type: 'ionoShuffle', drawCount: Number(m[1]) }),
  ],
  // Banette Red Eyes (sm7-65).
  [
    /^put a basic pokémon from your opponent's discard pile onto their bench$/,
    () => ({ type: 'atkBenchFromAnyDiscard', side: 'opponent' }),
  ],
  // Ninjask Molting (sm8-30): a named Pokémon.
  [
    /^put an? ([a-z][a-z'’ -]*?) from your discard pile onto your bench$/,
    (m) => (/pokémon|card/.test(m[1]) ? null : { type: 'atkBenchFromDiscard', count: 1, name: m[1].trim() }),
  ],
  // Darkrai-GX Restoration / Giratina Distortion Door: the Ability's own card, from the discard.
  [/^put it onto your bench$/, () => ({ type: 'atkSourceFromDiscardToBench' })],
  // Gengar Netherworld Gate (SWSH241): "If you do, put 3 damage counters on this Pokémon."
  // Attacks read self-counters through the damage parser, so only an Ability takes this step.
  [
    /^put (\d+) damage counters? on this pokémon$/,
    (m, rest, context) => (context?.forAbility ? { type: 'selfDamageAbility', count: Number(m[1]) } : null),
  ],
  // Wishiwashi Cowardice (sm1-44): an Ability's effect.
  [/^discard all cards attached to this pokémon and return it to your hand$/, () => ({ type: 'atkReturnSelfToHand' })],
  // Florges Wondrous Gift (sm6-86), after "Flip a coin. If heads,".
  [
    /^put an? (item|supporter|pokémon tool|trainer) card from your discard pile on top of your deck$/,
    (m) => ({ type: 'atkRecover', count: 1, what: recoverWhat(m[1]), to: 'deckTop' }),
  ],
  // Typhlosion Blazing Energy (sm8-42): every attached Energy provides {R} this turn.
  [
    /^all energy attached to your pokémon are \{([a-z])\} energy instead of their usual type until the end of your turn$/,
    (m) => ({ type: 'abilityEnergyTypeThisTurn', energyType: m[1].toUpperCase() }),
  ],
  // Patrat Glance (sm2-107), Chinchou Searching Light (sm1-49), Porygon Code Check (sm3-103),
  // Poipole Eye Opener (sm8-107): the attacker sees the card(s), privately.
  [
    /^look at 1 of your (opponent's )?face-down prize cards$/,
    (m) => ({ type: 'atkLookAt', source: m[1] ? 'oppPrize' : 'ownPrize' }),
  ],
  [/^look at your face-down prize cards$/, () => ({ type: 'atkLookAt', source: 'ownPrize', all: true })],
  // Espurr Energy Teaser (sm6-44).
  [
    /^move an? energy from 1 of your opponent's benched pokémon to another of (?:their|your opponent's) pokémon$/,
    () => ({ type: 'atkMoveEnergy', from: 'opponentBenchAny', to: 'opponentAny', count: 1 }),
  ],
  // Watchog Scrutinize (sm2-108).
  [
    /^look at the top (\d+) cards of your opponent's deck, discard (\d+) of them, and put the other cards? back$/,
    (m) => ({ type: 'atkOppDeckTopDiscard', look: Number(m[1]), discard: Number(m[2]) }),
  ],
  // Tapu Lele Magical Swap (sm5-94).
  [
    /^move any number of damage counters on your opponent's pokémon to their other pokémon in any way you like$/,
    () => ({ type: 'atkMoveOppCountersAnyWay' }),
  ],
  // customhb Lycanroc GX Bite Marks GX (set.json record customhb-1242, from cardback): one placement
  // per counter on the opponent's Pokémon, each optional.
  [
    /^for each damage counter on your opponent's pokémon, you may (?:put|place) (\d+|a|an) damage counters? on any of your opponent's benched pokémon$/,
    (m) => ({ type: 'atkCountersPerCounter', count: countOf(m[1]) }),
  ],
  // Masquerain Surprising Pattern (sm7-16) / Skarmory Metallic Sound (sm1-88, both sides).
  [
    /^discard all special energy from each of your opponent's pokémon$/,
    () => ({ type: 'atkDiscardOppEnergy', scope: 'any', all: true, special: true }),
  ],
  [/^discard all special energy from each pokémon$/, () => ({ type: 'atkDiscardAllSpecialEnergy' })],
  // Mega Dragalge ex Corrosive Liquid.
  [
    /^discard all pokémon tools and special energy from all of your opponent's pokémon$/,
    () => [
      { type: 'atkDiscardOppTools', scope: 'any', all: true },
      { type: 'atkDiscardOppEnergy', scope: 'any', all: true, special: true },
    ],
  ],
  // Skuntank Plunder: "Before doing damage, discard all Trainer cards attached to the Defending
  // Pokémon" — the attached Trainers are its Pokémon Tools.
  [
    /^(?:before doing damage, )?discard all trainer cards attached to your opponent's active pokémon$/,
    () => ({ type: 'atkDiscardOppTools', scope: 'active', all: true, beforeDamage: true }),
  ],
  // Araquanid Drowning Ball (customhb): "… is now Paralyzed, and discard an Energy from that
  // Pokémon" — the status is read by attack-status.mjs; this clause is the discard.
  [
    new RegExp(String.raw`^your opponent's active pokémon is now (?:${CONDITION}), and discard (an?|\d+) (special )?energy(?: cards?)? from (?:it|that pokémon)$`),
    (m) => ({ type: 'atkDiscardOppEnergy', scope: 'active', ...discardCount(m[1]), ...(m[2] ? { special: true } : {}) }),
  ],
  // Articuno-GX Cold Crush-GX: both Active Pokémon shed all their Energy.
  [
    /^discard all (special )?energy(?: cards?)? (?:from|attached to) both active pokémon$/,
    (m) => ({ type: 'atkDiscardBothActiveEnergy', ...(m[1] ? { special: true } : {}) }),
  ],
  // Mega Latias ex Luster Purge (customhb, set.json record customhb-1082): "this Pokémon and your
  // opponent's Active Pokémon" is both Actives; parseAttackEnergyDiscard leaves this sentence to the step.
  [
    /^discard all (special )?energy(?: cards?)? (?:from|attached to) this pokémon and your opponent's active pokémon$/,
    (m) => ({ type: 'atkDiscardBothActiveEnergy', ...(m[1] ? { special: true } : {}) }),
  ],
  // Vise Grip (user's scan): "Discard 1 Energy from both Active Pokémon".
  [
    /^discard (an?|\d+) (special )?energy(?: cards?)? (?:from|attached to) both active pokémon$/,
    (m) => ({ type: 'atkDiscardBothActiveEnergy', count: countOf(m[1]), ...(m[2] ? { special: true } : {}) }),
  ],
  // Blastoise ex Hyper Whirlpool: the opponent picks the Energy.
  [
    /^your opponent discards (an?|\d+) (special )?energy(?: cards?)? (?:from|attached to) your opponent's active pokémon$/,
    (m) => ({
      type: 'atkDiscardOppEnergy',
      scope: 'active',
      count: countOf(m[1]),
      chooser: 'opponent',
      ...(m[2] ? { special: true } : {}),
    }),
  ],
  // customhb Tapu Bulu GX Guardian of Alola GX: the attach count is the Energy discarded; the damage is flat.
  [
    /^discard all energy(?: cards)? from your opponent's active pokémon, then for each energy card discarded, search your deck and attach an? (?:\{([a-z])\} )?energy(?: card)? to this pokémon$/,
    (m) => ({ type: 'atkDiscardOppEnergyAttachFromDeck', ...(m[1] ? { energyType: m[1].toUpperCase() } : {}) }),
  ],
  // Smoochum Psykiss
  [
    /^choose a special energy card attached to 1 of your opponent's pokémon and have your opponent shuffle that card into their deck$/,
    () => ({ type: 'atkDiscardOppEnergy', scope: 'any', count: 1, special: true, toDeck: true }),
  ],
  // Mewtwo & Thanos-GX Decimation GX (user's scan): "Discard half the Energy, (rounded down) from each
  // Pokémon." Both sides; the attacker picks which Energy.
  [/^discard half (?:of )?the energy,? from each pokémon$/, () => ({ type: 'atkDiscardHalfEnergyEach' })],
  [
    /^discard an? (special )?energy(?: card)? (?:from|attached to) each of your opponent's pokémon$/,
    (m) => ({ type: 'atkDiscardOppEnergy', scope: 'each', count: 1, ...(m[1] ? { special: true } : {}) }),
  ],
  [
    /^discard (an?|\d+|up to \d+) (special )?energy(?: cards?)? (?:from|attached to) (?:1 of )?your opponent's pokémon$/,
    (m) => ({ type: 'atkDiscardOppEnergy', scope: 'any', ...discardCount(m[1]), ...(m[2] ? { special: true } : {}) }),
  ],
  [
    /^discard (all|an?|up to \d+) pokémon tools?(?: cards?)? (?:from|attached to) (?:1 of )?your opponent's (active )?pokémon$/,
    (m) => ({ type: 'atkDiscardOppTools', scope: m[2] ? 'active' : 'any', ...discardCount(m[1]) }),
  ],
  [
    /^(?:discard a random card from your opponent's hand|choose 1 card from your opponent's hand without looking and discard it)$/,
    () => ({ type: 'atkDiscardOppHand', random: true, count: 1 }),
  ],
  // customhb Krookodile ex Chomper (me04-055): "… If you do, put 3 damage counters on this
  // Pokémon." Abilities only: an attack's own self-counters belong to the damage parser.
  [
    /^put (\d+) damage counters? on this pokémon$/,
    (m, rest, context) => (context?.forAbility ? { type: 'selfDamageAbility', count: Number(m[1]) } : null),
  ],
  // Alakazam Card Trick: the opponent discards one card for each {P} Energy on this Pokémon.
  [
    /^for each \{([a-z])\} energy attached to this pokémon, discard (an?|\d+) cards? from your opponent's hand$/,
    (m) => ({ type: 'atkDiscardOppHand', count: countOf(m[2]), perAttachedEnergyType: m[1].toUpperCase() }),
  ],
  [
    /^your opponent (?:must )?discards? (an?|\d+) cards? from their hand$/,
    (m) => ({ type: 'atkDiscardOppHand', count: countOf(m[1]) }),
  ],
  // Ninjask Chip Off (random) / Feraligatr Pull Away ("5 of more", sic; the opponent picks).
  [
    /^if your opponent has \d+ o[rf] more cards in their hand, (?:discard a number of cards without looking|your opponent discards a number of cards) until your opponent has (\d+) cards left in their hand$/,
    (m) => ({ type: 'atkDiscardOppHand', leaveCount: Number(m[1]), random: /without looking/.test(m[0]) }),
  ],
  // Purugly Toss Aside (sm5-109): random cards until the hand holds N.
  [
    /^discard random cards from your opponent's hand until they have (\d+) cards in their hand$/,
    (m) => ({ type: 'atkDiscardOppHand', leaveCount: Number(m[1]), random: true }),
  ],
  // Glaceon Ice Bind.
  [
    new RegExp(String.raw`^if your opponent doesn't discard a card from their hand, your opponent's active pokémon is now (${CONDITION})$`),
    (m) => ({ type: 'atkOppDiscardOrCondition', condition: conditionList(m[1])[0] }),
  ],
  // Umbreon-EX Veil of Darkness: "Discard as many cards as you like from your hand. Then, draw
  // that many cards."
  [/^discard as many cards as you like from your hand$/, () => ({ type: 'atkDiscardOwnHand', count: 'any' })],
  [/^(?:then, )?draw that many cards$/, () => ({ type: 'atkDraw', countFrom: 'handDiscarded' })],
  // Ludicolo Healing Steps: after "You may discard as many cards as you like from your hand".
  [
    /^remove that many damage counters from this pokémon$/,
    () => ({ type: 'atkHealCounted', target: 'self', countFrom: 'handDiscarded' }),
  ],

  // Own-hand discards (design 036 A11). A cost the attack cannot be used without, or a discard
  // the damage counts, moves before damage in parseAttackSteps; "If you do, …" chains on it.
  [/^discard your hand$/, () => ({ type: 'atkDiscardOwnHand', count: 'all' })],
  [/^discard any number of cards from your hand$/, () => ({ type: 'atkDiscardOwnHand', count: 'any' })],
  // Ditch and Splash / Chuck Away (design 048): a kind-filtered or "up to N" hand discard whose
  // count scales the damage (parseAttackSteps moves it before damage when the text says so).
  [
    /^discard any number of supporter cards? from your hand$/,
    () => ({ type: 'atkDiscardOwnHand', count: 'any', what: 'Supporter' }),
  ],
  // Snubbull Make a Mess (sm8-137): its damage counts the discard (parseAttackSteps moves it first).
  [
    /^discard up to (\d+) trainer cards? from your hand$/,
    (m) => ({ type: 'atkDiscardOwnHand', count: Number(m[1]), upTo: true, what: 'Trainer' }),
  ],
  [
    /^discard up to (\d+) cards? from your hand$/,
    (m) => ({ type: 'atkDiscardOwnHand', count: Number(m[1]), upTo: true }),
  ],
  // Dark Slowking Litter: "discard a combination of up to 2 Pokémon Tool cards and Rocket's
  // Secret Machine cards from your hand".
  [
    /^discard a combination of up to (\d+) (.+?) cards and (.+?) cards from your hand$/,
    (m) => ({ type: 'atkDiscardOwnHand', count: Number(m[1]), upTo: true, whatAny: [m[2], m[3]] }),
  ],
  [/^discard (an?|\d+) cards? from your hand$/, (m) => ({ type: 'atkDiscardOwnHand', count: countOf(m[1]) })],
  [
    new RegExp(String.raw`^discard (an?|\d+) ${ENERGY_TYPE}energy cards? from your hand$`),
    (m, s) => ({ type: 'atkDiscardHandEnergy', count: countOf(m[1]), ...energyFilter(m[2], s) }),
  ],

  // Raichu LV.X Voltage Shoot: the hand discard pays for the chosen-target damage, so it
  // runs before damage and the attack is refused without the cards (handEnergyDiscardCost).
  [
    new RegExp(String.raw`^discard (an?|\d+) ${ENERGY_TYPE}energy cards? from your hand and choose 1 of your opponent's pokémon$`),
    (m, s) => ({ type: 'atkDiscardHandEnergy', count: countOf(m[1]), ...energyFilter(m[2], s), beforeDamage: true }),
  ],

  // Mill (the "for each card discarded" forms are deckMillScaling's; see parseAttackSteps)
  [
    // Dusk Mane Necrozma-GX (customhb): "Discard the top 5 cards of both yours and your opponent's deck."
    // Archaludon Raze (sv08.5-070, set.json record customhb-792): "Discard the top card of both decks."
    /^discard the top (?:(\d+) cards|card) (?:of|from) (your|your opponent's|each player's|both (?:yours|your) and your opponent's|both) decks?$/,
    (m) => ({
      type: 'atkMill',
      side: m[2] === 'your' ? 'self' : /^(?:each|both)/.test(m[2]) ? 'each' : 'opponent',
      count: m[1] ? Number(m[1]) : 1,
    }),
  ],
  // Drilbur Dig Up (me05-046, set.json record customhb-076 from cardback).
  [
    /^put the bottom card of your deck (?:in|into) your hand$/,
    () => ({ type: 'atkBottomToHand' }),
  ],
  // Tyranitar V Tyrant's Will (customhb-431): "draw the top card of your opponent's deck and put
  // it into your hand."
  [
    /^draw the top card of your opponent's deck and put it into your hand$/,
    () => ({ type: 'atkTakeOppDeckTop' }),
  ],
  [
    /^your opponent discards the top (?:(\d+) cards|card) (?:of|from) their deck$/,
    (m) => ({ type: 'atkMill', side: 'opponent', count: m[1] ? Number(m[1]) : 1 }),
  ],
  // Joltik Jolting Charge (customhb): "For each Energy card attached, discard a card from the top
  // of your deck." — the cards this attack attached.
  [
    /^for each energy card attached(?: in this way)?, discard a card from the top of your deck$/,
    () => ({ type: 'atkMill', side: 'self', perAttachedThisEffect: true }),
  ],
  // Dialga-EX Fast Forward.
  [
    /^for each (plasma) energy attached to this pokémon, discard the top card of your opponent's deck$/,
    (m) => ({ type: 'atkMill', side: 'opponent', perAttachedEnergy: m[1] }),
  ],
  // customhb Hisuian Avalugg Crush (swsh10-048, set.json record customhb-1205): "For every 2 cards in your
  // opponent's hand, discard the top card of their deck."
  [
    /^for every (\d+) cards in your opponent's hand, discard the top card of their deck$/,
    (m) => ({ type: 'atkMill', side: 'opponent', perOpponentHandCards: Number(m[1]) }),
  ],
  // customhb Centiskorch Flamethrower (swsh1-39): "For each {R} Energy attached to this Pokémon,
  // discard the top card of your opponent's deck."
  [
    /^for each (?:\{([a-z])\} )?energy(?: cards?)? attached to this pokémon, discard the top card of your opponent's deck$/,
    (m) => ({ type: 'atkMill', side: 'opponent', perAttachedEnergyOf: { ...(m[1] ? { energyType: m[1].toUpperCase() } : {}) } }),
  ],

  // Attach from the discard pile / hand
  [
    new RegExp(String.raw`^attach (an?|up to \d+|\d+|any number of) ${ENERGY_TYPE}energy(?: cards?)? from your (discard pile|hand) to (this pokémon|1 of your (?:benched )?pokémon|your (?:benched )?pokémon(-ex)? in any way you like)$`),
    (m, s) => {
      if (attachDiscardToBenchSpread(s)) return null;
      const target = m[4];
      return {
        type: 'atkAttach',
        source: m[3] === 'hand' ? 'hand' : 'discard',
        ...attachCount(m[1]),
        ...energyFilter(m[2], s),
        target: target === 'this pokémon' ? 'self' : /benched/.test(target) ? 'bench' : 'any',
        ...(/any way you like/.test(target) ? { spread: true } : {}),
        // Sableye Energy Hunt: only the old uppercase Pokémon-EX.
        ...(m[5] ? { targetEx: true } : {}),
      };
    },
  ],

  // Zygarde-GX Cell Connector (customhb): an Energy card and a Pokémon Tool, both from the discard pile.
  [
    new RegExp(String.raw`^attach an? ${ENERGY_TYPE}energy card and an? pokémon tool from your discard pile to this pokémon$`),
    (m, s) => [
      { type: 'atkAttach', source: 'discard', count: 1, ...energyFilter(m[1], s), target: 'self' },
      { type: 'atkAttachToolFromDiscard', target: 'self' },
    ],
  ],

  // Draws
  [/^draw cards until you have (\d+) cards in your hand$/, (m) => ({ type: 'drawUntil', target: Number(m[1]) })],
  [/^discard your hand and draw (\d+) cards$/, (m) => ({ type: 'discardHandThenDraw', count: Number(m[1]) })],

  // Discard pile → Bench / hand
  [
    new RegExp(String.raw`^put (up to \d+|an?|\d+) (basic )?(?:\{([a-z])\} )?pokémon(?: with (\d+) hp or less)?(?: cards?)? from your discard pile onto your bench$`),
    (m) => ({
      type: 'atkBenchFromDiscard',
      ...attachCount(m[1]),
      // Booming Call / King's Order ("{N} Pokémon"): no "Basic" word, so any stage qualifies.
      ...(m[2] ? { basic: true } : {}),
      ...(m[3] ? { pokemonType: m[3] } : {}),
      ...(m[4] ? { maxHp: Number(m[4]) } : {}),
    }),
  ],
  // Ho-Oh-GX Eternal Flame-GX / Greninja & Zoroark-GX Dark Union-GX (design 048): typed
  // Pokémon-GX/-EX in any combination.
  [
    new RegExp(String.raw`^put (up to \d+|\d+) in any combination of \{([a-z])\} pokémon-gx (?:or|and) (?:\{[a-z]\} )?pokémon-ex from your discard pile onto your bench$`),
    (m) => ({
      type: 'atkBenchFromDiscard',
      ...attachCount(m[1]),
      pokemonType: m[2],
      ruleBoxes: ['gx', 'ex'],
    }),
  ],
  // Carracosta-GX Stone Age-GX: anything that evolves from Unidentified Fossil.
  [
    /^put any number of pokémon that evolve from (.+?) from your discard pile onto your bench$/,
    (m) => ({ type: 'atkBenchFromDiscard', anyNumber: true, evolvesFrom: m[1].trim() }),
  ],
  [
    /^put (up to \d+|an?|\d+) (?:((?:trainer|item|supporter|pokémon tool|stadium|basic energy|energy|pokémon) )?)cards? from your discard pile into your hand$/,
    (m) => ({ type: 'atkRecover', ...attachCount(m[1]), what: m[2] ? recoverWhat(m[2].trim()) : null }),
  ],
  // Wartortle Free Diving (customhb-1099): "Put up to 3 Basic {W} Energy cards from your discard pile into your hand."
  [
    /^put (up to \d+|an?|\d+) (basic )?\{([a-z])\} energy cards? from your discard pile into your hand$/,
    (m) => ({ type: 'atkRecover', ...attachCount(m[1]), what: `${m[2] ? 'basic ' : ''}{${m[3].toUpperCase()}} Energy` }),
  ],
  // Virizion Bail Out: "Put 2 Pokémon …" (xy7-12) takes as many as it can, at least 1 when any
  // are there (compendium 1632); "Put up to 2 Pokémon …" (swsh8-15) may take 0 (2301).
  [
    /^put (up to \d+|an?|\d+) pokémon from your discard pile into your hand$/,
    (m) => ({ type: 'atkRecover', ...attachCount(m[1]), what: 'Pokémon' }),
  ],
  // Ampharos-GX Power Recharge (design 048): every named card (e.g. Electropower) comes back.
  [
    /^put all (.+?) cards? from your discard pile into your hand$/,
    (m) => ({ type: 'atkRecover', all: true, what: m[1].trim() }),
  ],
  // Mareanie / Keldeo Bail Out (sm2-39, sm3.5-26): "Put a [Water] Pokémon from your discard pile
  // into your hand" (no "card").
  [
    /^put (up to \d+|an?|\d+) ((?:basic )?(?:\{[a-z]\} )?)pokémon from your discard pile into your hand$/,
    (m) => ({
      type: 'atkRecover',
      ...attachCount(m[1]),
      what: `${m[2].replace(/\{([a-z])\}/, (_, l) => `{${l.toUpperCase()}}`).replace(/^basic/, 'Basic')}Pokémon`,
    }),
  ],
  // Oranguru Resource Management (sm5-114).
  [
    /^put (\d+) cards from your discard pile on the bottom of your deck(?: in any order)?$/,
    (m) => ({ type: 'atkRecover', count: Number(m[1]), what: null, to: 'deckBottom' }),
  ],
  // Any card: Dialga-EX Reverse Edge, Xatu Warp Hole, Unown Hidden Power; Azurill Delivery
  // ("Put any 1 card …").
  [/^put (?:a|any 1) card from your discard pile into your hand$/, () => ({ type: 'atkRecover', count: 1, what: null })],
  // Older wording: Heracross Dig Deep ("Search your discard pile for an Energy card, show it to
  // your opponent, and put it into your hand"), Pichu Electric Circuit ("up to 4 {L} Energy
  // cards"), Sunny Castform Sunshine ("a Stadium card").
  [
    /^search your discard pile for (up to \d+|an?|\d+) ((?:basic )?(?:\{([a-z])\} )?(?:basic )?energy|trainer|item|supporter|stadium|pokémon tool|pokémon) cards?, show (?:it|them) to your opponent, and put (?:it|them) into your hand$/,
    (m) => ({
      type: 'atkRecover',
      ...attachCount(m[1]),
      what: m[3] ? `${/basic/.test(m[2]) ? 'basic ' : ''}{${m[3].toUpperCase()}} Energy` : recoverWhat(m[2].replace(/\{[a-z]\} /, '')),
    }),
  ],
  [
    /^(?:choose a card from your discard pile and put it|search your discard pile for a card, show it to your opponent, and put it) on top of your deck$/,
    () => ({ type: 'atkRecover', count: 1, what: null, to: 'deckTop' }),
  ],

  // Shaymin LV.X Seed Flare: "Choose as many {G} Energy cards from your hand as you like and
  // attach them to your Pokémon in any way you like."
  [
    new RegExp(String.raw`^choose as many ${ENERGY_TYPE}energy cards from your hand as you like and attach them to your pokémon in any way you like$`),
    (m, s) => ({ type: 'atkAttach', source: 'hand', anyNumber: true, ...energyFilter(m[1], s), target: 'any', spread: true }),
  ],
  // Old wording of an attach from the discard pile ("Search your discard pile for … and attach it to …")
  [
    new RegExp(String.raw`^search your discard pile for (an?|up to \d+|\d+|as many) ${ENERGY_TYPE}energy cards?(?: as you like)? and attach (?:it|them) to (this pokémon|1 of your (?:benched )?pokémon|your (?:benched )?pokémon in any way you like)$`),
    (m, s) => {
      const target = m[3];
      return {
        type: 'atkAttach',
        source: 'discard',
        ...(m[1] === 'as many' ? { anyNumber: true } : attachCount(m[1])),
        ...energyFilter(m[2], s),
        target: target === 'this pokémon' ? 'self' : /benched/.test(target) ? 'bench' : 'any',
        ...(/any way you like/.test(target) ? { spread: true } : {}),
      };
    },
  ],

  // Lost Zone
  [
    // Dawn Wings Necrozma-GX (customhb): "Put the top 3 cards of both yours and your opponent's deck into the Lost Zone."
    /^put the top (?:(\d+) cards|card) of (your|your opponent's|both (?:yours|your) and your opponent's) deck in the lost zone$/,
    (m) => ({
      type: 'atkLostZoneDeckTop',
      side: m[2] === 'your' ? 'self' : m[2] === "your opponent's" ? 'opponent' : 'each',
      count: m[1] ? Number(m[1]) : 1,
    }),
  ],
  [
    // Coalossal VMAX Eruption Shot (customhb-1273, set.json record from cardback): "You may put up to 4 cards
    // from the top of your deck into the Lost Zone." The player picks how many, 0 to the count.
    /^put up to (\d+) cards? from the top of your deck (?:in|into) the lost zone$/,
    (m) => ({ type: 'atkLostZoneDeckTop', side: 'self', count: Number(m[1]), upTo: true }),
  ],
  [
    // "Move 2 Energy attached to this Pokémon into the Lost Zone" (customhb Coalossal Bulky Bump) is the same move.
    new RegExp(String.raw`^(?:put|move) (any number of|any amount of|as many|an?|\d+) ${ENERGY_TYPE}energy(?: cards?)? attached to (this pokémon|your pokémon|your opponent's active pokémon|1 of your opponent's pokémon)(?: as you like)? (?:in|into) the lost zone$`),
    (m, s) => ({
      type: 'atkLostZoneEnergy',
      from: { 'this pokémon': 'self', 'your pokémon': 'yours', "your opponent's active pokémon": 'opponentActive' }[m[3]] || 'opponentAny',
      ...(/any|as many/.test(m[1]) ? { anyNumber: true } : { count: countOf(m[1]) }),
      ...energyFilter(m[2], s),
    }),
  ],
  // Banette Lost Crush (hgss4-14), Darkrai & Cresselia LEGEND Lost Crisis (hgss4-100): the
  // "Choose N Energy attached to … and put them in the Lost Zone" order of the same move.
  [
    new RegExp(String.raw`^choose (an?|\d+) ${ENERGY_TYPE}energy(?: cards?)? attached to (this pokémon|your pokémon|your opponent's active pokémon|1 of your opponent's pokémon) and put (?:it|them) in the lost zone$`),
    (m, s) => ({
      type: 'atkLostZoneEnergy',
      from: { 'this pokémon': 'self', 'your pokémon': 'yours', "your opponent's active pokémon": 'opponentActive' }[m[3]] || 'opponentAny',
      count: countOf(m[1]),
      ...energyFilter(m[2], s),
    }),
  ],
  // Arceus Power Blast (customhb-1167): "Put a Special Energy attached to this card into the Lost Zone."
  [
    /^put (an?|\d+) special energy(?: cards?)? attached to this pokémon in the lost zone$/,
    (m) => ({ type: 'atkLostZoneEnergy', from: 'self', count: countOf(m[1]), special: true }),
  ],
  [
    /^(?:put all energy(?: cards)? attached to this pokémon in the lost zone|remove all energy cards attached to this pokémon and put them in the lost zone)$/,
    () => ({ type: 'atkLostZoneEnergy', from: 'self', all: true }),
  ],
  // Design 036 A12: Lost Zone from a hand, the discard pile, or play.
  [
    /^(?:put (an?|\d+) cards? from your hand in the lost zone|choose (a|1) card from your hand and put it in the lost zone)$/,
    (m) => ({ type: 'atkLostZoneFromHand', count: countOf(m[1] || m[2]) }),
  ],
  // customhb Alolan Raticate Chew And Spit (set.json record customhb-1351, from cardback): "You may put up
  // to 3 cards from your hand into the Lost Zone. This attack does 40 damage for each card you put …"
  [
    /^put up to (\d+) cards from your hand (?:in|into) the lost zone$/,
    (m) => ({ type: 'atkLostZoneFromHand', count: Number(m[1]), upTo: true }),
  ],
  [
    /^choose (a|1) pokémon from your hand and put it in the lost zone$/,
    () => ({ type: 'atkLostZoneFromHand', count: 1, what: 'pokemon' }),
  ],
  // customhb Whimsicott Silly Bargain (sm2-91): "put a Pokémon or Supporter from your hand in the
  // Lost Zone" — either kind pays the cost.
  [
    /^put an? (pokémon|supporter|item|stadium|trainer|pokémon tool) or (pokémon|supporter|item|stadium|trainer|pokémon tool)(?: cards?)? from your hand in the lost zone$/,
    (m) => ({ type: 'atkLostZoneFromHand', count: 1, what: `${m[1]} or ${m[2]}` }),
  ],
  [
    /^(?:put a random card from your opponent's hand in the lost zone|choose 1 card from your opponent's hand without looking and put it in the lost zone)$/,
    () => ({ type: 'atkLostZoneOppHandRandom', count: 1 }),
  ],
  [
    /^put (an?|\d+) cards? from your opponent's discard pile in the lost zone$/,
    (m) => ({ type: 'atkLostZoneOppDiscard', count: countOf(m[1]) }),
  ],
  // Custom-set Make It Rain: "Put any number of Basic Energy cards from your hand into the Lost
  // Zone. This attack does 50 damage for each card you discarded in this way."
  [
    new RegExp(String.raw`^put any number of ${ENERGY_TYPE}energy cards? from your hand (?:in|into) the lost zone$`),
    (m, s) => ({ type: 'atkLostZoneFromHand', anyNumber: true, what: 'energy', ...energyFilter(m[1], s) }),
  ],
  [/^put this pokémon and all (?:attached cards|cards attached to it) in the lost zone$/, () => ({ type: 'atkLostZoneSelf' })],
  // Mewtwo & Thanos-GX Soul Gem (user's scan): "Move an opponent's Benched Pokémon and all cards attached
  // to it, to the Lost Zone." The attacker picks the Benched Pokémon.
  [
    /^(?:move|put) (?:an?|1 of your) opponent's benched pokémon and all cards attached to it,? (?:to|in|into) the lost zone$/,
    () => ({ type: 'atkLostZoneOppBench', count: 1 }),
  ],
  [
    /^put your opponent's active pokémon and all cards attached to it in the lost zone$/,
    () => ({ type: 'atkLostZoneOppActive' }),
  ],
  [
    /^put a special energy attached to 1 of your opponent's pokémon in the lost zone$/,
    () => ({ type: 'atkLostZoneEnergy', from: 'opponentAny', count: 1, special: true }),
  ],
  // Dialga G LV.X Remove Lost
  [
    /^remove (an?|\d+) energy cards? attached to your opponent's active pokémon and put (?:it|them) in the lost zone$/,
    (m) => ({ type: 'atkLostZoneEnergy', from: 'opponentActive', count: countOf(m[1]) }),
  ],
  [
    /^put any number of (pokémon tool|item|trainer) cards from your discard pile in the lost zone$/,
    (m) => ({ type: 'atkLostZoneFromDiscard', what: recoverWhat(m[1]), anyNumber: true }),
  ],

  // Energy back to the opponent's hand
  // Palkia Pearl Blast: "choose an Energy card attached to the Defending Pokémon and return it".
  [
    /^choose an energy card attached to your opponent's active pokémon and return it to your opponent's hand$/,
    () => ({ type: 'atkDiscardOppEnergy', scope: 'active', count: 1, toHand: true }),
  ],
  [
    /^put (an?|\d+) energy(?: cards?)? attached to your opponent's active pokémon into their hand$/,
    (m) => ({ type: 'atkDiscardOppEnergy', scope: 'active', count: countOf(m[1]), toHand: true }),
  ],

  // Self care
  [
    /^(?:this pokémon recovers from all special conditions|remove all special conditions from this pokémon)$/,
    () => ({ type: 'atkCureSelf' }),
  ],
  [
    /^heal from this pokémon the same amount of damage you did to your opponent's active pokémon$/,
    () => ({ type: 'atkMirrorHeal' }),
  ],
  // Dark Wigglytuff [Neo Destiny 40] Slap Awake: "Then, the Defending Pokémon is no longer Asleep or Confused."
  [
    new RegExp(String.raw`^your opponent's active pokémon is no longer ((?:${CONDITION})(?: or (?:${CONDITION}))*)$`),
    (m) => ({ type: 'atkCureOppConditions', conditions: conditionList(m[1]) }),
  ],

  // Choose-and-Knock-Out
  [
    /^knock out 1 of your opponent's pokémon(?: in play)? that has (?:exactly (\d+) damage counters on it|(\d+) hp or less remaining)$/,
    (m) => ({
      type: 'atkKnockOutChoose',
      ...(m[1] ? { exactCounters: Number(m[1]) } : { maxRemainingHp: Number(m[2]) }),
    }),
  ],
  // A4 (design 036): least remaining HP among every Pokémon in play except the attacker
  // (Inteleon/Greninja Bring Down, Gardevoir LV.X Bring Down), and Noivern Radiant Hunt.
  [
    /^choose a pokémon in play that has the least hp remaining, except for this pokémon, and it is knocked out$/,
    () => ({ type: 'atkKnockOutChoose', leastHp: true }),
  ],
  [
    /^the pokémon that has the least hp remaining, except for this pokémon, is knocked out$/,
    () => ({ type: 'atkKnockOutChoose', leastHp: true }),
  ],
  [
    /^choose 1 pokémon with the fewest remaining hp and that pokémon is now knocked out$/,
    () => ({ type: 'atkKnockOutChoose', leastHp: true }),
  ],
  [
    /^knock out 1 of your opponent's radiant pokémon$/,
    () => ({ type: 'atkKnockOutChoose', ruleBox: 'radiant' }),
  ],

  [/^have your opponent shuffle their deck$/, () => ({ type: 'atkShuffleOppDeck' })],
  // Porygon [Base Set 39] Conversion 1 / Conversion 2: a type marker that lasts until the
  // Pokémon is Benched or evolves.
  [
    /^if your opponent's active pokémon has a weakness, you may change it to a type of your choice other than colorless$/,
    () => ({ type: 'atkChangeType', what: 'weakness', target: 'opponentActive', mayDecline: true }),
  ],
  // customhb Tapu Fini GX Soak: the Defending Pokémon's Weakness becomes the named type (x2) until it
  // is Benched or evolves, whether or not it printed a Weakness.
  [
    /^your opponent's active pokémon is now weak to \{([a-z])\}$/,
    (m) => ({
      type: 'atkAddMarker',
      target: 'opponentActive',
      window: 'whileActive',
      marker: { kind: 'weaknessSet', type: String(TYPE_LETTER[m[1]] || '').toLowerCase() },
    }),
  ],
  [
    // The possessive self name stays in place ("porygon's").
    /^change (?!your opponent's)[^,]+?'s resistance to a type of your choice other than colorless$/,
    () => ({ type: 'atkChangeType', what: 'resistance', target: 'self' }),
  ],

  // Leave play
  [/^shuffle this pokémon and all (?:attached cards|cards attached to it) (?:back )?into your deck$/, () => ({ type: 'atkShuffleSelf' })],
  [/^shuffle your hand into your deck$/, () => ({ type: 'atkShuffleHandIntoDeck' })],
  // Houndstone ex Ghosting (customhb-771, set.json record): read by reduce/turn.mjs advanceTurn.
  [/^at the start of your next turn, draw an additional card$/, () => ({ type: 'atkDrawNextTurn', count: 1 })],
  // customhb Celesteela GX Desperation GX (set.json record customhb-1222): read by reduce/turn.mjs advanceTurn.
  [
    /^for the (?:rest|remainder) of the game, draw (an|a|\d+) additional cards? at the start of your turn$/,
    (m) => ({ type: 'atkDrawEveryTurn', count: countOf(m[1]) }),
  ],
  [/^shuffle all energy attached to this pokémon into your deck$/, () => ({ type: 'atkShuffleSelfEnergy' })],
  // Magearna Change Clothes / Genesect ex Drive Change (customhb).
  [
    /^put a pokémon tool(?: card)? attached to (this pokémon|1 of your pokémon) into your hand$/,
    (m) => ({ type: 'atkToolToHand', from: m[1] === 'this pokémon' ? 'self' : 'any' }),
  ],
  // Lucario Precognitive Aura (customhb): the opponent picks the Trainer card to show.
  [/^have your opponent reveal a trainer card in their hand$/, () => ({ type: 'atkOppRevealsKind', kind: 'Trainer' })],
  // Jellicent Deep Sea Draw (customhb): after "Draw a card. If you do, …".
  [/^put a card from your hand on the bottom of your deck$/, () => ({ type: 'atkHandToDeckBottom', count: 1 })],
  // customhb Braixen Magic Trick (me04-012): the shuffled card is the hand cost "If you do" reads.
  [/^shuffle (an?|\d+) cards? from your hand into your deck$/, (m) => ({ type: 'atkHandToDeck', count: countOf(m[1]) })],
  [
    /^each player shuffles (a|an|\d+) cards? from their hand into their deck$/,
    (m) => ({ type: 'atkEachShuffleHandCards', count: countOf(m[1]) }),
  ],
  // After a switch: Clefable Baton Pass "Transfer all attached cards from this Pokémon to the new
  // Active Pokémon"; Origin Forme Palkia ex Spacial Rend "Move all cards attached from that
  // Pokémon to the new Active Pokémon" (customhb).
  [
    /^(?:transfer|move) all (?:attached cards|cards attached) from (this|that) pokémon to the new active pokémon$/,
    (m) => ({ type: 'atkMoveAttachedToNewActive', side: m[1] === 'this' ? 'self' : 'opponent' }),
  ],
  // Shaymin-EX Sky Return; Team Rocket's Crobat ex ("… into your hand", its reminder discards
  // the attached cards); Revavroom ex / Weezing ("Discard this Pokémon …"); Uxie Psychic Restore.
  [/^return this pokémon and all cards attached to it to your hand$/, () => ({ type: 'atkPutSelf', to: 'hand', attached: 'hand' })],
  [/^put this pokémon into your hand$/, () => ({ type: 'atkPutSelf', to: 'hand', attached: 'discard' })],
  // Abra [Team Rocket 49] Vanish: "Shuffle Abra into your deck. (Discard all cards attached to Abra.)"
  [/^shuffle this pokémon into your deck$/, () => ({ type: 'atkPutSelf', to: 'deck', attached: 'discard' })],
  [/^discard this pokémon and all (?:attached cards|cards attached to it)$/, () => ({ type: 'atkPutSelf', to: 'discard' })],
  [
    /^put this pokémon and all cards attached to it on the bottom of your deck in any order$/,
    () => ({ type: 'atkPutSelf', to: 'deckBottom' }),
  ],
  // Comfey Sweet Kiss / Light Togetic Sweet Kiss.
  [/^your opponent (may )?draws? (a|an|\d+) cards?$/, (m) => ({ type: 'atkDraw', side: 'opponent', count: countOf(m[2]), ...(m[1] ? { opponentMay: true } : {}) })],
  // Togetic Shared Peace: both players draw.
  [/^each player draws (a|an|\d+) cards?$/, (m) => ({ type: 'atkDraw', side: 'each', count: countOf(m[1]) })],
  [/^draw up to (\d+) cards$/,(m) => ({ type: 'atkDraw', count: Number(m[1]), upTo: true })],
  [/^draw (a|an|\d+) cards?$/, (m) => ({ type: 'atkDraw', count: countOf(m[1]) })],
  [/^draw a number of cards equal to the number of cards in your opponent's hand$/, () => ({ type: 'atkDraw', countFrom: 'opponentHand' })],
  // Hisuian Zoroark Try Again (customhb-776): the Prize cards this player has left, read after the hand shuffle.
  [/^(?:then, )?draw cards equal to the number of prize cards you have remaining$/, () => ({ type: 'atkDraw', countFrom: 'ownPrizes' })],
  // Mega Glimmora ex Mortal Spin (customhb-1374): one card per Special Condition on the Defending Pokémon.
  [/^draw a card for each special condition on your opponent's active pokémon$/, () => ({ type: 'atkDraw', countFrom: 'opponentConditions' })],
  [
    new RegExp(String.raw`^if your opponent's active pokémon is (${CONDITION}), your opponent shuffles all energy from it into their deck$`),
    (m) => ({ type: 'atkShuffleOppActiveEnergy', condition: capitalize(m[1]) }),
  ],

  // Damage counters
  [
    /^put (\d+) damage counters? on each of your opponent's (benched )?pokémon$/,
    (m) => ({ type: 'atkCountersEach', count: Number(m[1]), scope: m[2] ? 'bench' : 'all' }),
  ],
  // Mr. Mime-GX Breakdown: one counter per card in the opponent's hand on their Active.
  [
    /^for each card in your opponent's hand, put (\d+|a|an) damage counters? on their active pokémon$/,
    (m) => ({ type: 'atkCountersEach', count: countOf(m[1]), scope: 'active', perOpponentHand: true }),
  ],
  // customhb Alolan Ninetales GX Ice Path GX: each Pokémon takes the counters once per Energy card on it.
  [
    /^put (\d+|a|an) damage counters? on each of your opponent's pokémon for each energy(?: card)? attached to that pokémon$/,
    (m) => ({
      type: 'atkCountersEachFiltered',
      count: countOf(m[1]),
      side: 'opponent',
      scope: 'all',
      filter: {},
      perEnergyOnTarget: true,
    }),
  ],
  [
    /^put (\d+|a|an) damage counters? (?:on )?each (of your opponent's |)(benched )?(pokémon|defending pokémon)(.*)$/,
    countersEachFiltered,
  ],
  // N's Vanilluxe Snow Coating / Lunala Lunar Pain / Aegislash Painful Sword.
  [/^double the number of damage counters on each of your opponent's pokémon$/, () => ({ type: 'atkDoubleCountersEach' })],
  // Yveltal ex Soul Destroyer.
  [
    /^knock out each of your opponent's pokémon that has (\d+) hp or less remaining$/,
    (m) => ({ type: 'atkKnockOutAll', maxRemainingHp: Number(m[1]) }),
  ],
  // customhb Gardevoir GX Twilight-GX: "have 30 or less HP" reads as remaining HP, like Soul Destroyer.
  [
    /^if any of your opponent's pokémon have (\d+) or less hp(?: remaining)?, they are knocked out$/,
    (m) => ({ type: 'atkKnockOutAll', maxRemainingHp: Number(m[1]) }),
  ],
  [
    /^put damage counters on (1 of your opponent's pokémon|your opponent's active pokémon) until its remaining hp is (\d+)$/,
    (m) => ({ type: 'atkHpCap', target: m[1].startsWith('1 of') ? 'opponentAny' : 'opponentActive', hp: Number(m[2]) }),
  ],
  // Reshiram & Zekrom-GX Fabled Flarebolts: the discard its damage counts, before damage.
  [
    /^discard up to (\d+) in any combination of basic \{([a-z])\} and basic \{([a-z])\} energy cards from your benched pokémon$/,
    (m) => ({
      type: 'atkDiscardBenchEnergy',
      count: Number(m[1]),
      energyTypes: [m[2].toUpperCase(), m[3].toUpperCase()],
      beforeDamage: true,
      countsForDamage: true,
    }),
  ],
  // Toxtricity ex Gaia Punk.
  [
    /^discard (\d+) (?:\{([a-z])\} )?energy from your pokémon$/,
    (m) => ({ type: 'atkDiscardOwnEnergy', count: Number(m[1]), ...(m[2] ? { energyType: m[2].toUpperCase() } : {}) }),
  ],
  // Arcanine ex Flame Swirl.
  [
    /^discard (\d+) \{([a-z])\} energy or 1 (react) energy card attached to this pokémon$/,
    (m) => ({ type: 'atkDiscardSelfEnergyEither', count: Number(m[1]), energyType: m[2].toUpperCase(), name: m[3] }),
  ],
  // Palossand ex Barite Jail.
  [
    /^put damage counters on each of your opponent's benched pokémon until its remaining hp is (\d+)$/,
    (m) => ({ type: 'atkHpCap', target: 'opponentBenchEach', hp: Number(m[1]) }),
  ],
  // Bronzong Heavy Potential: "… on each of your opponent's Pokémon equal to the number of {C}
  // Energy in that Pokémon's Retreat Cost (after applying effects to the Retreat Cost)".
  [
    /^put a number of damage counters on each of your opponent's pokémon equal to the number of \{c\} energy in that pokémon's retreat cost/,
    () => ({ type: 'atkCountersByRetreat' }),
  ],
  [
    /^move all damage counters from (?:1|one) of your benched pokémon (?:to|onto) your opponent's active pokémon$/,
    () => ({ type: 'atkMoveAllCounters' }),
  ],
  // Design 036 D: your damage counters onto the opponent (Xerneas-GX Sanctuary, Drifloon Transfer Pain).
  // Yveltal GX Oblivion GX (customhb) words the source "on this Pokémon".
  // Dusknoir Reaper Pulse: "Move UP TO 2 damage counters …" — the player chooses how many, not a
  // fixed amount (`upTo: true` lets the executor ask instead of always moving the max).
  [
    /^move (up to )?(all|\d+|an?) damage counters? (?:from|on) (this pokémon|each of your pokémon|(?:1|one) of your benched pokémon|(?:1|one|any) of your pokémon) (?:to|onto) (your opponent's active pokémon|(?:1|one|any) of your opponent's (?:benched )?pokémon)$/,
    (m) => ({
      type: 'atkMoveCounterToOpponent',
      count: m[2] === 'all' ? 'all' : countOf(m[2]),
      ...(m[1] && m[2] !== 'all' ? { upTo: true } : {}),
      from: m[3] === 'this pokémon' ? 'self' : /^each/.test(m[3]) ? 'each' : /benched/.test(m[3]) ? 'bench' : 'one',
      // Dusknoir Reaper Pulse: "to 1 of your opponent's Benched Pokémon".
      to: /active/.test(m[4]) ? 'active' : /benched/.test(m[4]) ? 'bench' : 'any',
    }),
  ],
  // Wobbuffet V Gritty Comeback, Unown J Hidden Power.
  [
    /^switch all damage counters on this pokémon with those on your opponent's active pokémon$/,
    () => ({ type: 'atkSwapCounters' }),
  ],
  // Unown L Hidden Power.
  [
    /^put damage counters on your opponent's active pokémon until it is (\d+) hp away from being knocked out$/,
    (m) => ({ type: 'atkCountersUntilHp', hp: Number(m[1]) }),
  ],

  // Opponent's Active back to their hand (Fan Rotom Spin Storm, Unown Hidden Power)
  [
    /^your opponent returns your opponent's active pokémon and all cards attached to it to their hand$/,
    () => ({ type: 'atkBounceOppActive' }),
  ],
  // Phanpy Endure / Meditite Bide (sm7-72, sm7-76), after "If heads,".
  [
    /^if this pokémon would be knocked out by damage from an attack during your opponent's next turn, it is not knocked out, and its remaining hp becomes 10$/,
    () => ({ type: 'atkAddMarker', target: 'self', window: 'opponentNextTurn', marker: { kind: 'surviveKnockOutHp10' } }),
  ],
  // Dragonair Dragon's Wish (sm1-95): reduce/legality.mjs lifts the one-Energy rule next turn.
  [
    /^during your next turn, you may attach any number of energy cards from your hand to your pokémon$/,
    () => ({ type: 'atkUnlimitedAttachNextTurn' }),
  ],
  // Plusle Draw for Everybody (sm7-53): "draw a card for each Benched Pokémon (both yours and your
  // opponent's)" — the reminder is stripped before templates read the sentence.
  [/^draw a card for each benched pokémon$/, () => ({ type: 'atkDrawPerBench', sides: 'both' })],
  // Mega Dragonite ex Dragon Rush (customhb-441, set.json record).
  [
    /^draw a card for (?:each|every (\d+)) (?:\{([a-z])\} )?pokémon you have in play$/,
    (m) => ({
      type: 'atkDrawPerInPlay',
      ...(m[2] ? { energyType: m[2].toUpperCase() } : {}),
      ...(Number(m[1]) > 1 ? { per: Number(m[1]) } : {}),
    }),
  ],
  // Pinsir Roof Fling (TCGdex sm1-6): "put your opponent's Active Pokémon and all cards attached
  // to it into your opponent's hand".
  [
    /^put your opponent's active pokémon and all cards attached to it into (?:your opponent's|their) hand$/,
    () => ({ type: 'atkBounceOppActive' }),
  ],
  // Pelipper Courier (sm1-38): one Benched Pokémon back to your hand.
  [
    /^put (1|a) of your benched pokémon and all cards attached to it into your hand$/,
    () => ({ type: 'atkBounceOwnInPlay', count: 1, scope: 'bench' }),
  ],
  // Milotic TLC (sm4-27): only a damaged Benched Pokémon.
  [
    /^shuffle 1 of your opponent's benched pokémon that has any damage counters on it and all cards attached to it into their deck$/,
    () => ({ type: 'atkShuffleOppBench', count: 1, scope: 'bench', damagedOnly: true }),
  ],
  // Azelf Psychic Abduction (sm6-43).
  [
    /^shuffle 1 of your opponent's benched pokémon and all cards attached to it into their deck$/,
    () => ({ type: 'atkShuffleOppBench', count: 1, scope: 'bench' }),
  ],
  // Alomomola Borne Ashore (sm2-36) / Marshadow Shadowy Echoes (SM93).
  [
    /^put a basic pokémon from (either|each) player's discard pile onto its owner's bench$/,
    (m) => ({ type: 'atkBenchFromAnyDiscard', each: m[1] === 'each' }),
  ],
  // Sylveon-GX Plea-GX / Greninja-GX Dark Mist-GX (design 048).
  [
    /^put (a|an|\d+) of your opponent's benched pokémon and all cards attached to (?:it|them) into your opponent's hand$/,
    (m) => ({ type: 'atkBounceOppBench', count: countOf(m[1]) }),
  ],
  // Virizion-GX Breeze Away-GX: your own in-play Pokémon back to your hand ("any number").
  [
    /^put any number of your pokémon in play and all cards attached to them into your hand$/,
    () => ({ type: 'atkBounceOwnInPlay', anyNumber: true }),
  ],

  // Volcarona-GX Backfire (design 048): attached Energy back to the attacker's hand.
  [
    new RegExp(String.raw`^put (\d+|a|an) ${ENERGY_TYPE}energy(?: cards?)? attached to this pokémon (?:back )?into your hand$`),
    (m, s) => ({ type: 'atkMoveSelfEnergyToHand', count: countOf(m[1]), ...energyFilter(m[2], s) }),
  ],
  // Kyogre-EX Giant Whirlpool / Deoxys Energy Loop / Starmie Energy Loop: "Return 2 {W} Energy
  // attached to this Pokémon to your hand."
  [
    new RegExp(String.raw`^return (\d+|a|an) ${ENERGY_TYPE}energy(?: cards?)? attached to this pokémon to your hand$`),
    (m, s) => ({ type: 'atkMoveSelfEnergyToHand', count: countOf(m[1]), ...energyFilter(m[2], s) }),
  ],

  // Opponent play/attack locks and extra turns (design 048): Noivern-GX Distort/Sonic Volume,
  // Alolan Golem-GX Heavy Rock-GX, Gengar & Mimikyu-GX Horror House-GX, Umbreon & Darkrai-GX
  // Dark Moon-GX, Cobalion-GX Iron Rule-GX, Dialga-GX Timeless-GX, Supreme Puff-GX.
  // Every era's wording: "Your opponent can't play any Item cards from their hand during their
  // next turn" and the Scarlet & Violet "During your opponent's next turn, they can't play any
  // Item cards from their hand" (Budew Itchy Pollen, Banette ex, Pikachu V-UNION), lists
  // ("Pokémon Tool, Special Energy, or Stadium", Giratina-EX Chaos Wheel), Azelf Bind Pulse's
  // "can't attach any Special Energy cards", and Banette Evolution Jammer's "Pokémon … to evolve".
  [
    /^your opponent can't play any (?:(.+?) )?(?:cards? )?from (?:their|his or) hand( to evolve their pokémon)? during (?:their|your opponent's) next turn$/,
    (m) => playLockStep(m[1], m[2]),
  ],
  // customhb Mega Abomasnow ex Avalanche: "your opponent can't play any Trainer cards during their next turn".
  [
    /^your opponent can't play any (.+?) cards? during (?:their|your opponent's) next turn$/,
    (m) => playLockStep(m[1]),
  ],
  // Gardevoir Psychic Lock / Jirachi ex Shield Beam: "During your opponent's next turn, your
  // opponent can't use any Poké-Powers on his or her Pokémon." A player-wide lock, stored with
  // the play locks as an `ability:<kind>` entry.
  [
    /^during your opponent's next turn, your opponent can't use any (poké-powers|poké-bodies|abilities)(?: or (poké-powers|poké-bodies))? on their pokémon$/,
    (m) => ({
      type: 'atkOppPlayLock',
      kinds: [m[1], m[2]].filter(Boolean).map((word) => `ability:${/power/.test(word) ? 'power' : /bod/.test(word) ? 'body' : 'ability'}`),
    }),
  ],
  [
    /^during your opponent's next turn, (?:they|your opponent) can't (?:play|attach) any (?:(.+?) )?(?:cards? )?from their hand(?: to any of their pokémon)?( to evolve their pokémon)?$/,
    (m) => playLockStep(m[1], m[2]),
  ],
  // customhb Hisuian Goodra V Goo Trap: a 'draw' play lock (effects/attack-steps.mjs atkOppPlayLock;
  // rules/draw-lock.mjs is what every draw site consults).
  [
    /^(?:your opponent can't draw any cards during their next turn|during your opponent's next turn, (?:they|your opponent) can't draw any cards)$/,
    () => ({ type: 'atkOppPlayLock', kinds: ['draw'] }),
  ],
  // customhb Ninetales Outfoxed (swsh8-31): "they can't play any Supporter cards" without the hand.
  [
    /^during your opponent's next turn, (?:they|your opponent) can't play any (.+?) cards?$/,
    (m) => playLockStep(m[1]),
  ],
  // Dialga-GX Roar of Time (customhb): "During your opponent's next turn, they can't evolve any Pokémon."
  [
    /^during your opponent's next turn, (?:they|your opponent) can't evolve (?:any|their) pokémon$/,
    () => playLockStep('pokémon', ' to evolve their pokémon'),
  ],
  // Eternatus World Ender (customhb): the hand attach is the Energy play lock; Abilities and Trainer
  // cards that attach Energy are refused through the `energyAttachEffect` kind (reduce/legality.mjs).
  [
    /^during your opponent's next turn, (?:they|your opponent) can't attach any energy from their hand, or attach any energy by using abilities or trainer cards$/,
    () => ({ type: 'atkOppPlayLock', kinds: ['basicEnergy', 'specialEnergy', 'energyAttachEffect'] }),
  ],
  [
    /^during your opponent's next turn, their pokémon can't attack$/,
    () => ({ type: 'atkOppAttackLock' }),
  ],
  [/^take another turn after this one$/, () => ({ type: 'atkTakeAnotherTurn' })],
  [
    /^your opponent shuffles all of their benched pokémon and all cards attached to them into their deck$/,
    () => ({ type: 'atkShuffleOppAllBench' }),
  ],
  [
    /^each player draws cards until they have (\d+) cards in their hand$/,
    (m) => ({ type: 'atkBothDrawUntil', count: Number(m[1]) }),
  ],

  // Devolve
  [
    /^choose 1 of either player's evolved pokémon, remove the highest stage evolution card from that pokémon, and put it into that player's hand$/,
    () => ({ type: 'atkDevolve', scope: 'chooseAny', to: 'hand' }),
  ],
  [
    /^devolve each of your opponent's evolved pokémon (?:by shuffling|and shuffle) the highest stage evolution card on it into your opponent's deck$/,
    () => ({ type: 'atkDevolve', scope: 'all', to: 'deck' }),
  ],
  [
    /^devolve each of your opponent's evolved pokémon (?:by putting|and put) the highest stage evolution card on it into your opponent's hand$/,
    () => ({ type: 'atkDevolve', scope: 'all', to: 'hand' }),
  ],
  // Archeops Ancient Wing (corpus: White Flare 132; customhb-881): the player picks 1 of the opponent's Evolved Pokémon.
  [
    /^devolve 1 of your opponent's evolved pokémon by putting the highest stage evolution card on it into your opponent's hand$/,
    () => ({ type: 'atkDevolve', scope: 'chooseOpponent', to: 'hand' }),
  ],
  [
    /^if your opponent's active pokémon is an evolved pokémon, devolve it by putting the highest stage evolution card on it into your opponent's hand$/,
    () => ({ type: 'atkDevolve', scope: 'active', to: 'hand' }),
  ],
  // Shining Jirachi Stellar Reign (sm3.5-42): every Evolution card, back to the Basic.
  [
    /^if your opponent's active pokémon is an evolved pokémon, devolve it by putting all of the evolution cards on it into your opponent's hand$/,
    () => ({ type: 'atkDevolve', scope: 'active', to: 'hand', toBasic: true }),
  ],

  // Alolan Exeggutor ex Swinging Sphene
  [/^knock out your opponent's active basic pokémon$/, () => ({ type: 'atkKnockOut', condition: 'basic' })],
  [
    /^knock out 1 of your opponent's benched basic pokémon$/,
    () => ({ type: 'atkKnockOutChoose', scope: 'bench', basicOnly: true }),
  ],

  // Porygon2 Delta Beam: "choose whether … becomes Asleep, Confused, or Paralyzed"
  [
    new RegExp(String.raw`^choose whether your opponent's active pokémon becomes ((?:${CONDITION})(?:,? (?:or )?(?:${CONDITION}))+)$`),
    (m) => ({ type: 'atkChooseCondition', options: conditionList(m[1]) }),
  ],

  // Prizes / Knock Out
  [/^(?:discard all energy from this pokémon, and )?take (a|\d+) prize cards?$/, (m) => ({ type: 'atkTakePrize', count: countOf(m[1]) })],
  // Mewtwo & Thanos-GX Soul Gem (user's scan): "Your opponent takes 1 Prize Card." — they pick it.
  [/^your opponent takes (a|\d+) prize cards?$/, (m) => ({ type: 'atkTakePrize', count: countOf(m[1]), side: 'opponent' })],
  // Prize manipulation (design 048): Nihilego-GX Symbiont-GX, Naganadel-GX Injection-GX,
  // Celesteela-GX Blaster-GX. Stinger/Discovery/Burst are multi-sentence BLOCKS below.
  [
    /^add the top (\d+) cards? of your opponent's deck to their prize cards?$/,
    (m) => ({ type: 'atkOppDeckToPrizes', count: Number(m[1]) }),
  ],
  [
    /^add a card from your opponent's discard pile to their prize cards face down$/,
    () => ({ type: 'atkOppDiscardToPrizes', count: 1 }),
  ],
  // Mega Gengar / Shedinja / Metagross GX (customhb set.json records): "Flip all of your Prize cards face up
  // for the remainder of the game", "Flip 1 of your Prize cards face up for the rest of the game".
  [
    /^(?:turn|flip) all of your prize cards face up(?: for the (?:rest|remainder) of the game)?$/,
    () => ({ type: 'atkPrizesFaceUp' }),
  ],
  // Homebrew Blacephalon Blazer: the player picks the card; the "remains face up" reminder is rules text.
  [
    /^(?:turn|flip) 1 of your (?:face-down )?prize cards face up(?: for the (?:rest|remainder) of the game)?$/,
    () => ({ type: 'atkPrizesFaceUp', count: 1 }),
  ],
  [/^your opponent's active pokémon is knocked out$/, () => ({ type: 'atkKnockOut', condition: null })],
  // A4 (design 036): the Active is Knocked Out when its printed condition holds
  // (Haxorus Axe Blast, Haxorus Bring Down the Axe, Armaldo Reaping Claw), and the
  // "Both Active Pokémon are Knocked Out" wording (Annihilape, Forretress, Beedrill).
  [
    /^if your opponent's active pokémon is a basic pokémon, (?:it|that pokémon) is knocked out$/,
    () => ({ type: 'atkKnockOut', condition: 'basic' }),
  ],
  [
    /^if your opponent's active pokémon has any special energy attached, (?:it|that pokémon) is knocked out$/,
    () => ({ type: 'atkKnockOut', condition: 'specialEnergy' }),
  ],
  [
    /^if your opponent's active pokémon has (\d+) hp or less remaining, (?:it|that pokémon) is knocked out$/,
    (m) => ({ type: 'atkKnockOut', condition: 'maxRemainingHp', maxRemainingHp: Number(m[1]) }),
  ],
  [/^both active pokémon are knocked out$/, () => ({ type: 'atkKnockOut', scope: 'both' })],
  // Homebrew Regieleki Overclocked Explosion: "After using this attack, this Pokémon is Knocked Out."
  [/^(?:after using this attack, )?this pokémon is (?:also )?knocked out$/, () => ({ type: 'atkKnockOut', scope: 'self' })],
  [
    /^if your opponent's active pokémon is affected by a special condition, (?:it|that pokémon) is knocked out$/,
    () => ({ type: 'atkKnockOut', condition: 'specialCondition' }),
  ],
  [
    new RegExp(String.raw`^if your opponent's active pokémon is (${CONDITION}), (?:it|that pokémon) is knocked out$`),
    (m) => ({ type: 'atkKnockOut', condition: capitalize(m[1]) }),
  ],
  [
    /^if your opponent's active pokémon has exactly (\d+) damage counters on it, (?:it|that pokémon) is knocked out$/,
    (m) => ({ type: 'atkKnockOut', condition: 'exactCounters', counters: Number(m[1]) }),
  ],
  // Silvally-GX Silver Knight-GX: the Active is an Ultra Beast (design 048).
  [
    /^if your opponent's active pokémon is an ultra beast, it is knocked out$/,
    () => ({ type: 'atkKnockOut', condition: 'ultraBeast' }),
  ],
  // Lunala-GX Lunar Fall-GX: 1 of the opponent's Basic non-GX Pokémon (design 048).
  [
    /^knock out 1 of your opponent's basic pokémon that isn't a pokémon-gx$/,
    () => ({ type: 'atkKnockOutChoose', basicOnly: true, notGx: true }),
  ],
  // customhb-1249 Lunala GX Lunar Fall GX (set.json record): "Knock Out 1 of your opponent's Basic Pokémon
  // that doesn't have a Rule Box."
  [
    /^knock out 1 of your opponent's basic pokémon that (?:doesn't|does not) have a rule box$/,
    () => ({ type: 'atkKnockOutChoose', basicOnly: true, noRuleBox: true }),
  ],

  // Discard (not Knock Out) opponent Pokémon: Garchomp & Giratina-GX GG End-GX,
  // Bewear-GX Big Throw-GX (design 048).
  [
    /^discard your opponent's active pokémon and all cards attached to it$/,
    () => ({ type: 'atkDiscardOppPokemon', count: 1, scope: 'active' }),
  ],
  [
    /^discard (a|an|\d+) of your opponent's pokémon and all cards attached to (?:it|them)$/,
    (m) => ({ type: 'atkDiscardOppPokemon', count: countOf(m[1]), scope: 'any' }),
  ],

  // Heal (design 036 A6). Amounts are damage counters (`count`, so "For each heads" scales
  // them) or `all`; "heal 30 damage" is 3 counters.
  [
    new RegExp(String.raw`^${HEAL} from (?:each|all) of your (benched )?(basic )?(?:\{([a-z])\} )?pokémon(?: (?:that has any|with an?) (?:\{([a-z])\} )?(energy) attached(?: to it)?)?$`),
    (m) => ({
      type: 'atkHealEach',
      ...healAmount(m[1], m[2]),
      scope: m[3] ? 'bench' : 'all',
      ...(m[4] ? { basicOnly: true } : {}),
      ...(m[5] ? { pokemonType: m[5] } : {}),
      ...(m[7] ? { hasEnergy: true, ...(m[6] ? { energyType: m[6].toUpperCase() } : {}) } : {}),
    }),
  ],
  // customhb Primarina GX Aqua Blessing / Ho-Oh GX Warmth: "… each of your Pokémon with a {R} Energy
  // attached" and "… with {W} or {Y} Energy attached" (any one of the listed types qualifies).
  [
    new RegExp(String.raw`^${HEAL} from (?:each|all) of your pokémon with (?:an? )?((?:\{[a-z]\})(?: or \{[a-z]\})*) energy(?: cards?)? attached(?: to (?:it|them))?$`),
    (m) => ({
      type: 'atkHealEach',
      ...healAmount(m[1], m[2]),
      scope: 'all',
      hasEnergy: true,
      energyTypes: [...m[3].matchAll(/\{([a-z])\}/g)].map(([, letter]) => letter.toUpperCase()),
    }),
  ],
  [
    new RegExp(String.raw`^${HEAL} from each pokémon$`),
    (m) => ({ type: 'atkHealEach', ...healAmount(m[1], m[2]), scope: 'all', side: 'both' }),
  ],
  [
    new RegExp(String.raw`^${HEAL} from both active pokémon$`),
    (m) => ({ type: 'atkHealCounted', ...healAmount(m[1], m[2]), target: 'bothActive' }),
  ],
  [
    new RegExp(String.raw`^(?:discard (?:an?|\d+) (?:\{[a-z]\} )?energy(?: cards?)? (?:attached to|from) this pokémon and )?${HEAL} from this pokémon$`),
    (m) => ({ type: 'atkHealCounted', ...healAmount(m[1], m[2]), target: 'self' }),
  ],
  [
    new RegExp(String.raw`^discard (?:an?|\d+) (?:\{[a-z]\} )?energy(?: cards?)? (?:attached to|from) this pokémon and ${HEAL} from it$`),
    (m) => ({ type: 'atkHealCounted', ...healAmount(m[1], m[2]), target: 'self' }),
  ],
  [
    /^remove all special conditions and (\d+|an?|all) damage counters? from this pokémon$/,
    (m) => ({ type: 'atkHealCounted', ...healAmount(undefined, m[1]), target: 'self', cure: true }),
  ],
  [
    new RegExp(String.raw`^${HEAL} (?:and remove all special conditions from this pokémon|from this pokémon, and it recovers from all special conditions)$`),
    (m) => ({ type: 'atkHealCounted', ...healAmount(m[1], m[2]), target: 'self', cure: true }),
  ],
  [
    new RegExp(String.raw`^${HEAL} from your opponent's active pokémon$`),
    (m) => ({ type: 'atkHealCounted', ...healAmount(m[1], m[2]), target: 'opponentActive' }),
  ],
  [
    new RegExp(String.raw`^${HEAL} from (\d+) of your (benched )?(?:\{([a-z])\} )?pokémon$`),
    (m) => ({
      type: 'atkHealCounted',
      ...healAmount(m[1], m[2]),
      target: 'chosen',
      scope: m[4] ? 'bench' : 'all',
      ...(Number(m[3]) > 1 ? { targets: Number(m[3]) } : {}),
      ...(m[5] ? { pokemonType: m[5] } : {}),
    }),
  ],
  // "If heads, this attack does 20 more damage and heal 20 damage from this Pokémon": the
  // damage half is the damage parser's; the heal follows the same coin.
  [
    new RegExp(String.raw`^this attack does \d+ (?:more )?damage(?: plus \d+ more damage)?,? and ${HEAL} from this pokémon$`),
    (m) => ({ type: 'atkHealCounted', ...healAmount(m[1], m[2]), target: 'self' }),
  ],
  // Mr. Mime E4 Magic Heal / Lopunny Healing Wish: one counter per heads.
  [
    /^remove a number of damage counters equal to the number of heads from (your pokémon in any way you like|1 of your pokémon)$/,
    (m) => ({ type: 'atkHealCounted', count: 1, perHeads: true, target: /any way/.test(m[1]) ? 'distribute' : 'chosen', scope: 'all' }),
  ],
  // The drain wordings: as many counters as the damage this attack did.
  [
    /^(?:remove from this pokémon the number of damage counters equal to the damage you did to your opponent's active pokémon|remove a number of damage counters from this pokémon equal to the damage done to your opponent's active pokémon)$/,
    () => ({ type: 'atkMirrorHeal' }),
  ],
  // Venusaur / Erika's Vileplume Mega Drain: half the damage done, rounded up to the nearest 10.
  [
    /^(?:if this pokémon does damage to your opponent's active pokémon(?: \(after applying weakness and resistance\))?, )?remove a number of damage counters from this pokémon equal to half the damage done to your opponent's active pokémon(?: \(after applying weakness and resistance\))?(?: \(rounded up to the nearest 10\))?$/,
    () => ({ type: 'atkMirrorHeal', half: true }),
  ],

  // Timed effects on later turns (design 031)
  ...MARKER_TEMPLATES,
];

function conditionList(phrase) {
  return phrase.match(new RegExp(CONDITION, 'g')).map(capitalize);
}

function energyFilter(symbol, sentence) {
  const basic = /\bbasic\b/.test(sentence.split(/ from /)[0]);
  return {
    ...(symbol ? { energyType: symbol.toUpperCase() } : {}),
    ...(basic ? { basic: true } : {}),
  };
}

function discardCount(word) {
  if (word === 'all') return { all: true };
  const upTo = /^up to (\d+)$/.exec(word);
  if (upTo) return { count: Number(upTo[1]), upTo: true };
  return { count: countOf(word) };
}

function attachCount(word) {
  if (word === 'any number of') return { anyNumber: true };
  const upTo = /^up to (\d+)$/.exec(word);
  if (upTo) return { count: Number(upTo[1]), upTo: true };
  return { count: countOf(word) };
}

function recoverWhat(kind) {
  const map = {
    trainer: 'Trainer',
    item: 'Item',
    supporter: 'Supporter',
    'pokémon tool': 'Pokémon Tool',
    stadium: 'Stadium',
    'basic energy': 'Basic Energy',
    energy: 'Energy',
    pokémon: 'Pokémon',
  };
  return map[kind];
}

// ── multi-sentence templates ────────────────────────────────────────────────
// Clauses printed across sentences. Each match is replaced by a placeholder sentence so its
// position in the printed order is kept.
const BLOCKS = [
  // Alcremie ex Bakery Bunker (customhb): the attacker's Bench takes no attack damage for the
  // window (player-level, effects/attack-steps.mjs atkBenchShield) and the attacker takes N less.
  // The printed "During your next turn" is read as the opponent's next turn: attacks only land then.
  [
    /during (?:your opponent's|your) next turn, (?:your benched pokémon can't take damage|prevent all damage done to your benched pokémon by attacks)(?:, and this pokémon takes (\d+) less damage(?: from attacks)?)?\./g,
    (m) => [
      { type: 'atkBenchShield' },
      ...(m[1]
        ? [
            {
              type: 'atkAddMarker',
              target: 'self',
              window: 'opponentNextTurn',
              marker: { kind: 'incomingReduce', amount: Number(m[1]), afterWR: true, filter: null },
            },
          ]
        : []),
    ],
  ],
  // Sprigatito Cat's Eye (customhb-702): both sentences are one reveal-and-take step.
  [
    /your opponent reveals an item card from their hand\. you may put that card into your hand\./g,
    () => ({ type: 'atkRevealItemTake' }),
  ],
  // Brock's Mankey [Gym Heroes 68] Fidget: "Shuffle your deck." as the whole effect. Anchored on
  // the whole text: the same sentence after a deck search is that search's own shuffle.
  [/^shuffle your deck\.$/g, () => ({ type: 'atkShuffleOwnDeck' })],
  // Primarina Sparkling Aria (customhb): the cure replaces the heal while a Special Condition is on
  // this Pokémon (effects/attack-steps.mjs atkHealCounted `cureSelfInstead`).
  [
    /remove all special conditions from this pokémon\. if this pokémon has no special condition, heal (\d+) damage from 1 of your benched pokémon\./g,
    (m) => ({ type: 'atkHealCounted', count: Math.floor(Number(m[1]) / 10), target: 'chosen', scope: 'bench', cureSelfInstead: true }),
  ],
  // Primarina Sparkling Aria (customhb-1364, set.json record): the offer exists only while the Defending Pokémon has a
  // Special Condition; the cure follows only if the counters landed (effects/attack-steps.mjs atkCountersThenCureOpp).
  [
    /if your opponent's active pokémon is affected by any special conditions?, you may (?:place|put) (\d+) damage counters? on 1 of your opponent's benched pokémon\. if you do(?: so)?, your opponent's active pokémon recovers from all special conditions\./g,
    (m) => ({ type: 'atkCountersThenCureOpp', count: Number(m[1]), optional: true, requiresOppCondition: true }),
  ],
  // Klefki Return Keys: the Energy and Pokémon Tools move, then this Pokémon is discarded. Both
  // sentences are one step, so the discard waits on the move.
  [
    /move all attached energy and pokémon tools from this pokémon to 1 of your benched pokémon\. then, discard this pokémon\./g,
    () => ({ type: 'atkMoveAttachedToBench' }),
  ],
  // Alolan Meowth Thief (set.json record customhb-1352, from cardback): the Defending Pokémon's Tool moves onto
  // this Pokémon; a Tool it has no room for goes to its owner's discard pile (trainer-steps.mjs stealOppTool).
  [
    /if your opponent's active pokémon has a pokémon tool, move it from that pokémon to this pokémon\. put that card into your opponent's discard pile\./g,
    () => ({ type: 'atkStealOppTool' }),
  ],
  // Weavile Ransack: on at least one heads the opponent's hand is revealed, then the attacker
  // puts one revealed card per heads on the bottom of their deck.
  [
    /if either of them is heads, your opponent reveals their hand\. for each heads, choose a card you find there and put it on the bottom of (?:your opponent's|their) deck in any order\./g,
    () => [
      { type: 'atkRevealOppHand', anyHeads: true },
      { type: 'atkOppHandToDeck', count: 1, perHeads: true, chooser: 'attacker', bottom: true },
    ],
  ],
  // Ultra Necrozma GX Light That Burns The Sky (customhb): the chosen Rule Box Pokémon is Knocked Out
  // and the attacker's Prize take for it shrinks (effects/attack-steps.mjs atkKnockOutChoose `prizeReduce`).
  [
    /choose 1 of your opponent's pokémon that has a rule box\. that pokémon is knocked out\.(?: you take (\d+) fewer prize cards?\.)?/g,
    (m) => ({ type: 'atkKnockOutChoose', ruleBox: 'rulebox', ...(m[1] ? { prizeReduce: Number(m[1]) } : {}) }),
  ],
  // Giratina ex Alpha Rage (customhb): one of the opponent's Pokémon attacks another of theirs
  // (effects/attack-steps.mjs atkOpponentAttacksOwn).
  [
    /choose 1 of your opponent's pokémon\. that pokémon attacks 1 of your opponent's other pokémon\./g,
    () => ({ type: 'atkOpponentAttacksOwn' }),
  ],
  // Gardevoir Telekinesis (customhb): damage to a chosen opposing Pokémon, then an Energy moves
  // from it to another of their Pokémon (effects/attack-steps.mjs atkSnipeMoveEnergy).
  [
    /this attack does (\d+) damage to 1 of your opponent's pokémon\. move an energy from that pokémon to another of their pokémon\.(?: this attack's damage isn't affected by weakness or resistance\.)?/g,
    (m) => ({
      type: 'atkSnipeMoveEnergy',
      amount: Number(m[1]),
      immunity: /isn't affected by weakness or resistance/.test(m[0]) ? { ignoreWeakness: true, ignoreResistance: true } : null,
    }),
  ],
  // Dragapult Dragon Launcher: discard Benched Dreepy, then 100 damage to a different Pokémon of
  // the opponent's for each one discarded (see effects/attack-steps.mjs atkBenchDiscardDamageEach).
  [
    /discard a number of your benched dreepy up to the number of your opponent's pokémon in play\. then, for each dreepy you discarded in this way, choose 1 of your opponent's pokémon and do (\d+) damage to it\. you can't choose the same pokémon more than once\. this damage isn't affected by weakness or resistance\./g,
    (m) => ({
      type: 'atkBenchDiscardDamageEach',
      name: 'dreepy',
      amount: Number(m[1]),
      immunity: { ignoreWeakness: true, ignoreResistance: true },
    }),
  ],
  // Origin Forme Dialga ex Time Sickness: Checkup counters by the Defending Pokémon's stage, kept
  // until it is switched out (the marker is cleared with the Active Spot; evolving ends it).
  [
    /if your opponent's active pokémon is a basic pokémon, put (\d+) damage counters? on it during pokémon checkup\. if your opponent's active pokémon is an evolution pokémon, put (\d+) damage counters? on it during pokémon checkup\. this effect lasts until your opponent's active pokémon is switched out\./g,
    (m) => ({
      type: 'atkAddMarker',
      target: 'opponentActive',
      window: 'whileActive',
      marker: { kind: 'checkupCounters', basic: Number(m[1]), evolution: Number(m[2]) },
    }),
  ],
  // Origin Forme Dialga ex Temporal Freeze (see effects/attack-steps.mjs atkFreezeBoth).
  [
    /neither player can attack or retreat during their next turn\. trainer cards and abilities can't affect either active pokémon\./g,
    () => ({ type: 'atkFreezeBoth' }),
  ],
  // Moltres [Fossil 12] Wildfire: as many of the opponent's top cards as {R} Energy discarded.
  // customhb Raticate Gnaw prints the same with no Energy type.
  [
    /you may discard any number of (?:\{([a-z])\} )?energy cards attached to this pokémon when you use this attack\. if you do, discard that many cards from the top of your opponent's deck\./g,
    (m) => ({ type: 'atkDiscardSelfEnergyMillOpp', ...(m[1] ? { energyType: m[1].toUpperCase() } : {}) }),
  ],
  // customhb Mega Diancie ex Diamond Storm: each Energy discarded buys a next-turn damage reduction.
  [
    /discard up to (\d+) energy cards? from this pokémon, for each energy card you discard, this pokémon takes (\d+) less damage from attacks during your opponent's next turn(?: <wr:(before|after)>)?\./g,
    (m) => ({ type: 'atkDiscardSelfEnergyReduce', upTo: Number(m[1]), perEnergy: Number(m[2]), beforeWR: m[3] === 'before' }),
  ],
  // customhb Mega Audino ex Premium Package (set.json record customhb-1373): the healed Benched
  // Pokémon takes the Active Spot and carries the next-turn damage reduction.
  [
    /heal (\d+) damage from 1 of your benched pokémon, then switch that pokémon with this pokémon\.(?: during your opponent's next turn, that pokémon takes (\d+) less damage from attacks(?: <wr:(before|after)>)?\.)?/g,
    (m) => ({
      type: 'atkHealBenchSwitch',
      amount: Number(m[1]),
      ...(m[2] ? { reduce: Number(m[2]), beforeWR: m[3] === 'before' } : {}),
    }),
  ],
  // Magneton [Skyridge 19] Electric Blast: all the {L} Energy, paid back as counters on the Bench.
  [
    /you may discard all (?:\{([a-z])\} )?energy cards attached to this pokémon when you use this attack\. if you do, put damage counters equal to the amount of energy cards removed in this way on any number of your opponent's benched pokémon in the way you like\./g,
    (m) => ({ type: 'atkDiscardAllSelfEnergyBenchCounters', optional: true, ...(m[1] ? { energyType: m[1].toUpperCase() } : {}) }),
  ],
  // customhb Regigigas ex Creation: the Wildfire discard, paid back in draws.
  [
    /you may discard any number of (?:\{([a-z])\} )?energy cards attached to this pokémon when you use this attack\. if you do, draw (\d+) cards for each card you discarded in this way\./g,
    (m) => ({
      type: 'atkDiscardSelfEnergyDraw',
      drawEach: Number(m[2]),
      ...(m[1] ? { energyType: m[1].toUpperCase() } : {}),
    }),
  ],
  // customhb Mega Absol ex Terminal Cut. The HP floor sentence is optional.
  [
    /double the number of damage counters on your opponent's active pokémon\.(?: this attack can't leave it with less than (\d+) hp remaining\.?)?/g,
    (m) => ({ type: 'atkDoubleDefenderCounters', minHp: m[1] ? Number(m[1]) : 0 }),
  ],
  // Delibird Souvenir (Team Rocket Returns 21): one outcome per heads tier of the 3 coins.
  [
    /if 1 of them is heads, put (\d+) damage counters on your opponent's active pokémon\. if 2 of them are heads, remove (\d+|a) damage counters? from your opponent's active pokémon\. if all of them are heads, put (\d+) damage counters on your opponent's active pokémon\. if all of them are tails, remove all damage counters from your opponent's active pokémon\./g,
    (m) => {
      const counters = (count, headsExactly) => ({
        type: 'atkCountersEachFiltered',
        count,
        side: 'opponent',
        scope: 'active',
        filter: {},
        headsExactly,
      });
      const heal = (amount, headsExactly) => ({ type: 'atkHealCounted', ...amount, target: 'opponentActive', headsExactly });
      return [
        counters(Number(m[1]), 1),
        heal({ count: countOf(m[2]) }, 2),
        counters(Number(m[3]), 3),
        heal({ all: true }, 0),
      ];
    },
  ],
  // Unown Hidden Power (Unseen Forces): the opponent guesses the face-down hand card's kind.
  [
    /choose a card from your hand and put it face down\. your opponent guesses if the card is a pokémon, trainer, or energy card\. reveal the card\. if your opponent guessed wrong, draw (\d+) cards\. put the card back into your hand\./g,
    (m) => ({ type: 'atkGuessHandCard', draw: Number(m[1]) }),
  ],
  // Banette Ghost Head (Secret Wonders 23, TCGdex dp3-23). Printed, the cap is Banette's remaining
  // HP; the errata (ruling 727) must leave Banette at least 10 HP (`keepAlive`).
  [
    /put as many damage counters as you like on this pokémon\.( <noselfko>)? put that many damage counters on your opponent's active pokémon\./g,
    (m) => ({ type: 'atkSelfCountersToDefender', keepAlive: Boolean(m[1]) }),
  ],
  // Unown Z Hidden Power (Secret Wonders 72).
  [
    /remove as many damage counters as you like from each (unown) you have in play\. put that many damage counters on your opponent's active pokémon\./g,
    (m) => ({ type: 'atkMoveCountersFromNamed', name: m[1] }),
  ],
  // Unown I Hidden Power (Mysterious Treasures 37).
  [
    /choose an energy card attached to your opponent's active pokémon and put it face down\. treat that card as a special energy card that provides \{c\} energy and doesn't have any effects? other than providing energy\. put that card face up at the end of your opponent's next turn\./g,
    () => ({ type: 'atkFaceDownOppEnergy' }),
  ],
  // Crobat BREAK Silent Bite ("… all cards attached to into your deck", sic).
  [
    new RegExp(String.raw`you may leave your opponent's active pokémon (${CONDITION})\. if you do, shuffle this pokémon and all cards attached to (?:it )?into your deck\.`, 'g'),
    (m) => [
      { type: 'atkApplyCondition', condition: conditionList(m[1])[0], optional: true, cost: true },
      { type: 'atkShuffleSelf' },
    ],
  ],
  // Spiritomb Color Tag.
  [
    /choose \{g\}\{r\}\{w\}\{l\}\{p\}\{f\}\{d\}\{m\} or \{c\} type\. put 1 damage counter on each pokémon your opponent has in play of the type you chose\./g,
    () => ({ type: 'atkCountersEachChosenType', count: 1 }),
  ],
  // Deck-top Energy attach: Lapras ex Larimar Rain, Dragonite VSTAR Draconic Star ("{W} or {L}"),
  // Ampharos-EX Thunder Rod, Hatterene V Horoscope ("put the other cards back in any order").
  [
    /look at the top (\d+) cards of your deck(?: and|\. you may) attach (?:any number of|as many) ((?:\{[a-z]\}(?: or \{[a-z]\})? )?)energy cards you find there (?:as you like )?to (this pokémon|your pokémon in any way you like|1 of your pokémon)\. (shuffle the other cards back into your deck|put the other cards back in any order|discard the other cards)\./g,
    (m) => {
      const types = [...m[2].matchAll(/\{([a-z])\}/g)].map((t) => t[1].toUpperCase());
      return {
        type: 'atkAttach',
        source: 'deckTop',
        look: Number(m[1]),
        anyNumber: true,
        ...(types.length ? { energyTypes: types } : {}),
        target: m[3] === 'this pokémon' ? 'self' : 'any',
        // Heatran Steelworks (sm7-98): "to 1 of your Pokémon" — every card to the one Pokémon.
        ...(m[3] === 'your pokémon in any way you like' ? { spread: true } : {}),
        // Hydreigon Tri Howl (customhb): "Discard the other cards."
        rest: /shuffle/.test(m[4]) ? 'shuffle' : /discard/.test(m[4]) ? 'discard' : 'keep',
      };
    },
  ],
  // Dunsparce Strike and Run (sm7-110): the Bench search runs as a step so the switch after it can
  // read whether it put a Pokémon onto the Bench (executor.mjs attackBenchedFromDeck).
  [
    /search your deck for up to (\d+) basic pokémon and put them onto your bench\. then, shuffle your deck\. if you put any pokémon onto your bench in this way, you may switch this pokémon with 1 of your benched pokémon\./g,
    (m) => [
      { type: 'searchAbility', what: 'Basic Pokémon', count: Number(m[1]), destination: 'bench', upTo: true, reveal: false },
      { type: 'atkSwitchSelf', optional: true, requiresBenchedThisAttack: true },
    ],
  ],
  // Thwackey Jungle Opener (customhb, via effect-wording.mjs): one Basic Energy of a type from the
  // top of the deck to a Benched Pokémon.
  [
    /look at the top (\d+) cards of your deck and attach an? (basic )?\{([a-z])\} energy card you find there to 1 of your benched pokémon\. shuffle the other cards back into your deck\./g,
    (m) => ({
      type: 'atkAttach',
      source: 'deckTop',
      look: Number(m[1]),
      count: 1,
      upTo: true,
      ...(m[2] ? { basic: true } : {}),
      energyTypes: [m[3].toUpperCase()],
      target: 'bench',
      rest: 'shuffle',
    }),
  ],
  // Gengar Hurl into Darkness.
  [
    /look at your opponent's hand and choose a number of pokémon you find there up to the number of \{([a-z])\} energy attached to this pokémon\. put the pokémon you chose in the lost zone\./g,
    (m) => ({ type: 'atkLostZoneOppHandPokemon', energyType: m[1].toUpperCase() }),
  ],
  // customhb Mega Gardevoir ex Mind Read: any Item or Supporter in the revealed hand, its effects used as the attack's own.
  [
    /your opponent reveals their hand\. you may choose 1 card in it and use its effects as your own\./g,
    () => ({ type: 'atkUseSupporter', source: 'oppHand', optional: true, anyTrainer: true }),
  ],
  // "Use the effect of that Supporter card as the effect of this attack" (design 036 E): where
  // the Supporter comes from, and whether it is discarded on the way.
  [
    /(?:your opponent reveals? their hand|look at your opponent's hand)\. you may (discard a supporter card you find there and )?use the effect of (?:that card|a supporter card you find there) as the effect of this attack\./g,
    (m) => ({ type: 'atkUseSupporter', source: 'oppHand', optional: true, ...(m[1] ? { discard: true } : {}) }),
  ],
  [
    /(?:your opponent reveals? their hand\. discard a supporter card you find there\.|look at your opponent's hand, choose a supporter card you find there, and discard it\. then,) use the effect of that card as the effect of this attack\./g,
    () => ({ type: 'atkUseSupporter', source: 'oppHand', discard: true }),
  ],
  // Jirachi / Magby Detour ("the effect on that card", Team Rocket Returns).
  [
    /if you have a supporter card in play, use the effect (?:of|on) that card as the effect of this attack\./g,
    () => ({ type: 'atkUseSupporter', source: 'played' }),
  ],
  [
    /discard a supporter card from your hand\. if you do, use the effect of that card as the effect of this attack\./g,
    () => ({ type: 'atkUseSupporter', source: 'hand', discard: true }),
  ],
  [
    /(?:choose a supporter card from|search) (your opponent's|your) discard pile(?: for a supporter card)? and use (?:the effect of that card|it) as the effect of this attack\./g,
    (m) => ({ type: 'atkUseSupporter', source: m[1] === 'your' ? 'discard' : 'oppDiscard' }),
  ],
  [
    /discard the top card of your deck, and if that card is a supporter card, use the effect of that card as the effect of this attack\./g,
    () => ({ type: 'atkUseSupporter', source: 'deckTop', discard: true }),
  ],
  [
    /search your deck for a supporter card and discard it\. shuffle your deck afterward\. then, use the effect of that card as the effect of this attack\./g,
    () => ({ type: 'atkUseSupporter', source: 'deck', discard: true }),
  ],
  [
    // Wishiwashi-GX Massive Catch-GX prints the same clause without "you may" (design 048).
    /look at the top (\d+) cards of your deck(?:, and| and|\.) (?:you may )?put any number of (basic )?pokémon you find there onto your bench\. shuffle the other cards back into your deck\./g,
    (m) => ({ type: 'atkBenchFromDeckTop', look: Number(m[1]) }),
  ],
  [
    // Drakloak Recon Directive: "Put the other card on the bottom of your deck." Comfey Flower Selecting
    // (Crown Zenith GG14): "Put the other card in the Lost Zone."
    /look at the top (\d+) cards of your deck(?:, choose (\d+) of them,)? and put (\d+|it) (?:of them )?into your hand\. (shuffle the other cards back into your deck|put the other cards? in the lost zone|put the other cards? on the bottom of your deck)\./g,
    (m) => ({
      type: 'atkLookTopTake',
      look: Number(m[1]),
      take: m[2] ? Number(m[2]) : m[3] === 'it' ? 1 : Number(m[3]),
      rest: /lost zone/.test(m[4]) ? 'lostZone' : /bottom/.test(m[4]) ? 'bottom' : 'shuffle',
    }),
  ],
  // Tropius Fresh Harvest (customhb): the looked-at {G} Energy each heal the Active Pokémon.
  [
    /look at the top (\d+) cards of your deck\. for each \{([a-z])\} energy(?: card)? you find(?: there)?, heal (\d+) damage from your active pokémon\. shuffle your deck afterwards?\./g,
    (m) => ({ type: 'atkLookTopHealPerEnergy', look: Number(m[1]), energyType: m[2].toUpperCase(), amount: Number(m[3]) }),
  ],
  // Slowbro Open Book (customhb-1306): the reveal; the damage counts the revealed Energy (scaling-count.mjs).
  [/reveal all of your remaining prize cards\./g, () => ({ type: 'atkRevealOwnPrizes', beforeDamage: true })],
  // Hoopa ex Ring Around The Rosie (customhb-1294): "Each player switches their Active Pokémon with 1 of their Benched
  // Pokémon. Your opponent switches first." The Rapid Spin pair: the opponent picks theirs, then the attacker.
  [
    /each player switches (?:their|his or her) active pokémon with 1 of (?:their|his or her) benched pokémon\. your opponent switches first\./g,
    () => [{ type: 'atkGust', chooser: 'opponent' }, { type: 'atkSwitchSelf' }],
  ],
  // Defense Forme Deoxys Adaptation (customhb-581); its "does nothing" gate is read by attack-conditions.mjs.
  [/put the top card of your opponent's deck face down as a prize card\./g, () => ({ type: 'atkOppDeckTopToPrize' })],
  // Wailord ex Gulp (customhb-1288).
  [
    /move all attached energy and pokémon tools from 1 of your benched pokémon to this pokémon\. then, discard that pokémon\./g,
    () => ({ type: 'atkGulpBench' }),
  ],
  // Aerodactyl GX Ancient Power GX (customhb-1267).
  [
    /you may devolve any number of your benched pokémon by putting their top card (?:into|in) the lost zone\. for each pokémon you devolved in this way, this attack does (\d+) damage to 1 of your opponent's pokémon\./g,
    (m) => ({ type: 'atkDevolveBenchDamage', to: 'lostZone', amount: Number(m[1]) }),
  ],
  // Dialga ex Time Twister (customhb set.json, the user's custom set): no shuffle afterward.
  [
    /look at the top and bottom cards of your deck\. put one into your hand and discard the other\./g,
    () => ({ type: 'atkLookTopTake', look: 'topAndBottom', take: 1, rest: 'discard' }),
  ],
  [
    /choose (\d+) of your opponent's benched pokémon\. shuffle those pokémon and all attached cards into your opponent's deck\./g,
    (m) => ({ type: 'atkShuffleOppBench', count: Number(m[1]) }),
  ],
  // Butterfree Bye-Bye Flight (customhb): the chosen Benched Pokémon and the attacker both go
  // back to their decks; the gate "no Benched Pokémon, this attack does nothing" is a condition.
  [
    /choose 1 of your opponent's benched pokémon\. shuffle that pokémon and all attached cards into their deck, and then shuffle this pokémon and all attached cards into your deck\./g,
    () => [{ type: 'atkShuffleOppBench', count: 1, scope: 'bench' }, { type: 'atkShuffleSelf' }],
  ],
  // Mimikyu-GX Dream Fear-GX / Shiftry-GX Den of Iniquity-GX (design 048): the singular
  // "that Pokémon" wording, on the Bench or on any of the opponent's Pokémon.
  [
    /choose 1 of your opponent's benched pokémon\. your opponent shuffles that pokémon and all cards attached to it into their deck\./g,
    () => ({ type: 'atkShuffleOppBench', count: 1, scope: 'bench' }),
  ],
  [
    /choose 1 of your opponent's pokémon\. your opponent shuffles that pokémon and all cards attached to it into their deck\./g,
    () => ({ type: 'atkShuffleOppBench', count: 1, scope: 'any' }),
  ],
  // Naganadel-GX Stinger-GX / Celesteela-GX Discovery-GX / Blacephalon-GX Burst-GX.
  [
    /both players shuffle their prize cards? into their decks\. then, each player puts the top (\d+) cards? of their deck face down as their prize cards?\./g,
    (m) => ({ type: 'atkShufflePrizesAndRedraw', count: Number(m[1]) }),
  ],
  [
    /count your prize cards and put them into your hand\. then, take that many cards from the top of your deck and put them face down as your prize cards?\./g,
    () => ({ type: 'atkPrizeDiscovery' }),
  ],
  // customhb Stakataka GX Assembly Line GX (set.json record customhb-1223).
  [
    /turn all of your prize cards face up\. put as many of them as you like into your hand\. then, for each card you put into your hand in this way, put the top card of your deck as a new prize card\./g,
    () => ({ type: 'atkPrizeExchange' }),
  ],
  [
    /discard 1 of your prize cards\. if it's an energy card, attach it to 1 of your pokémon\./g,
    () => ({ type: 'atkDiscardPrize', count: 1, attachIfEnergy: true }),
  ],
  // Cinccino Amazing Plea (sm4-86): the opponent's "no" is read by the damage parser's base swap.
  [
    /choose (\d+) cards from your discard pile\. then, ask your opponent if you may put them into your hand\. if yes, put those cards into your hand\. if no, this attack does \d+ damage to your opponent's active pokémon\./g,
    (m) => ({ type: 'atkPleaRecover', count: Number(m[1]), beforeDamage: true }),
  ],
  // Patrat Glance (sm2-107): only as the whole attack text, so an Ability's "look at the top card
  // of your opponent's deck. If you do, …" (Malamar Psychic Insight) keeps its own reader.
  [/^look at the top card of your opponent's deck\.$/g, () => ({ type: 'atkLookAt', source: 'oppDeckTop', count: 1 })],
  // Rockruff Dig It Up (customcheck set.json): the attacker sees their own top card and may discard it.
  [/look at the top card of your deck\. you may discard that card\./g, () => ({ type: 'atkLookTopMayDiscard' })],
  // Meganium Quick-Ripening Herb (sm8-8): a Stage 2 from the hand onto a chosen Basic.
  [
    /choose 1 of your basic pokémon in play\. if you have a stage 2 card in your hand that evolves from that pokémon, put that card onto the basic pokémon to evolve it\./g,
    () => ({ type: 'abilityStage2OntoBasic' }),
  ],
  // Trumbeak Mountain Pass (sm8-165), from the hand: this card to the Lost Zone, and the opponent's
  // top card too when it is a Supporter.
  [
    /reveal it\. if you do, look at the top card of your opponent's deck and put this pokémon in the lost zone\. if that card is a supporter card, you may put it in the lost zone\./g,
    () => ({ type: 'atkLostZoneSourceAndOppTopSupporter' }),
  ],
  // Nuzleaf Clear the Room (sm7-13).
  [
    /your opponent reveals their hand\. choose a supporter card you find there\. your opponent shuffles that card into their deck\./g,
    () => ({ type: 'atkRevealOppHand', then: { action: 'deckShuffle', count: 1, filter: 'supporter' } }),
  ],
  // Slowking Memory Melt (sm8-55).
  [
    /look at your opponent's hand and put a card you find there in the lost zone\./g,
    () => ({ type: 'atkRevealOppHand', then: { action: 'lostZone', count: 1 } }),
  ],
  // Mega Gengar ex Void Gale (customhb-445, set.json record).
  [
    /your opponent reveals their hand\. put (?:a|1) (supporter|item|trainer) card from their hand (?:in|into) the lost zone\./g,
    (m) => ({ type: 'atkRevealOppHand', then: { action: 'lostZone', count: 1, filter: m[1] } }),
  ],
  // Mawile Mining (sm7-91): an Item to the hand; a Pokémon Tool may be attached instead.
  [
    /search your deck for an item card, reveal it, and put it into your hand\. then, shuffle your deck\. if that card is a pokémon tool card, instead of putting it into your hand, you may attach it to 1 of your pokémon that doesn't already have a pokémon tool attached to it\./g,
    () => ({ type: 'atkSearchItemToolOption' }),
  ],
  // Pachirisu Snuggly Generator (sm5-49).
  [
    /for each of your benched pokémon that has the (.+?) attack, search your deck for an? \{([a-z])\} energy card and attach it to that pokémon\. then, shuffle your deck\./g,
    (m) => ({ type: 'atkAttachEachBench', source: 'deck', withAttack: m[1], energyType: m[2].toUpperCase() }),
  ],
  // Delibird Happy Delivery (sm8-57).
  [
    /choose any number of your benched pokémon that don't already have a pokémon tool attached to them\. for each of those pokémon, search your deck for a pokémon tool card and attach it to that pokémon\. then, shuffle your deck\./g,
    () => ({ type: 'atkAttachEachBench', source: 'deck', what: 'tool', anyNumber: true, noTool: true }),
  ],
  // Guzzlord-GX Eat Sloppily (sm4-63) / Torkoal Flaming Honk (sm7-29): the milled Energy is attached.
  [
    /discard the top (\d+) cards of your deck\. if any of those cards are (?:\{([a-z])\} )?energy cards, attach them to (this pokémon|your pokémon in any way you like)\./g,
    (m) => ({
      type: 'atkMillAttachMatching',
      count: Number(m[1]),
      ...(m[2] ? { energyType: m[2].toUpperCase() } : {}),
      target: m[3] === 'this pokémon' ? 'self' : 'any',
    }),
  ],
  // Archaludon Gathering Storm (me02-075, set.json record customhb-1320 from cardback): the Basic
  // Energy among the milled cards all goes onto 1 chosen Benched Pokémon of the printed type.
  [
    /discard the top (\d+) cards of your deck\. if any of those cards are basic energy cards, attach them to 1 of your benched \{([a-z])\} pokémon\./g,
    (m) => ({ type: 'atkMillAttachMatching', count: Number(m[1]), basic: true, target: 'oneBench', pokemonType: m[2] }),
  ],
  // Mimikyu GX Copycat GX (sm8-149, set.json record customhb-1309 from cardback).
  [
    /choose 1 of your opponent's benched pokémon\. you may move all cards attached to that pokémon to 1 of your benched pokémon\./g,
    () => ({ type: 'atkMoveBenchAttached' }),
  ],
  // Greninja GX Assassination GX (sma-SV56, set.json record customhb-1059 from cardback): the draw
  // belongs to the Knock Out ("If you do"), so both sentences are one step.
  [
    /knock out (?:1|one) of your opponent's basic pokémon\. if you do, draw (\d+) cards?\./g,
    (m) => ({ type: 'atkKnockOutChoose', basicOnly: true, drawOnKo: Number(m[1]) }),
  ],
  // Gengar VMAX G-Max Swallow Up (customhb-987, set.json record from cardback): the Energy in the
  // opponent's top cards is attached to your Pokémon; it is discarded into its owner's pile later.
  [
    /look at the top (\d+) cards of your opponent's deck\. if there are any energy cards, attach them to your own pokémon in any way you like\. these energy cards are discarded into their discard pile\./g,
    (m) => ({ type: 'atkMillAttachMatching', from: 'opponent', count: Number(m[1]), target: 'any' }),
  ],
  // Magcargo-GX Crushing Charge (design 048): mill the deck top, attach it if it is a Basic
  // Energy. The block consumes both sentences so the plain atkMill template cannot drop the
  // conditional attach.
  [
    /discard the top card of your deck\. if it(?:'s| is) a basic energy card, attach it to 1 of your pokémon\./g,
    () => ({ type: 'atkMillAttachIfEnergy' }),
  ],
  // Caterpie Feed (customhb-007, set.json record from cardback): the optional mill attaches an Energy
  // card to this Pokémon, any other card heals it. One block so the heal is not read alone.
  [
    /you may discard the top card of your deck\. if it(?:'s| is) an energy card, attach it to this pokémon\. otherwise, heal (\d+) damage from this pokémon\./g,
    (m) => ({
      type: 'atkMillAttachIfEnergy',
      optional: true,
      anyEnergy: true,
      target: 'self',
      healOtherwise: Number(m[1]),
    }),
  ],
  // Kyurem VMAX Glaciated World (set.json record customhb-1312, from cardback): the milled card is
  // attached to 1 of your Pokémon when it is the named Energy ("a Water Energy card" is a Basic one).
  [
    /(you may )?discard the top card of your deck\. if (?:that card|it)(?:'s| is) an? (?:\{([a-z])\} |(grass|fire|water|lightning|psychic|fighting|darkness|metal|fairy|dragon) )energy card, attach it to 1 of your pokémon\./g,
    (m) => ({
      type: 'atkMillAttachIfEnergy',
      energyType: m[2] ? m[2].toUpperCase() : NAMED_ENERGY_LETTER[m[3]],
      ...(m[3] ? { basic: true } : {}),
      ...(m[1] ? { optional: true } : {}),
    }),
  ],
  // Hisuian Basculin Swim (customhb-1201, set.json record from cardback): the drawn card goes onto the attacker when it is an Energy card.
  [/draw a card\. if it(?:'s| is) an energy card, attach it to this pokémon\./g, () => ({ type: 'atkDrawAttachIfEnergy' })],
  // Excadrill Excavation (customhb-1194): look at the deck bottom; a matching Energy is attached to
  // one of your Pokémon, any other card goes to the hand. One block so neither sentence is read alone.
  [
    /look at the bottom card of your deck\. if it(?:'s| is) an? (?:\{([a-z])\} )?energy(?: card)?, attach it to (?:1|one) of your pokémon\. otherwise, put that card (?:in|into) your hand\./g,
    (m) => ({ type: 'atkLookBottomAttachElseHand', ...(m[1] ? { energyType: m[1].toUpperCase() } : {}) }),
  ],
  // Xerneas Geomancy (Steam Siege 81): choose exactly 2 Benched Pokémon, and each takes a Fairy
  // Energy from the deck. The block consumes all three sentences so the chosen targets stay
  // attached to the search rather than the search going to the hand.
  [
    // Hisuian Voltorb Cheerful Charge (customhb-1322), Chi-Yu ex Flame Surge, Cobalion Follow-Up: "Choose up to N …" and
    // "Then, shuffle your deck."
    new RegExp(String.raw`choose (up to )?(\d+) of your benched pokémon\. for each of those pokémon, search your deck for an? ${ENERGY_TYPE}energy card and attach it to that pokémon\.(?: shuffle your deck afterward\.| then, shuffle your deck\.)?`, 'g'),
    (m) => ({ type: 'atkAttachEachBench', source: 'deck', max: Number(m[2]), ...(m[1] ? { upTo: true } : { exact: true }), ...energyFilter(m[3], m[0]) }),
  ],
  // Marshadow GX Soul-Stealing 7-Star Strikes GX (customhb-1074, set.json record from cardback): all the
  // Defending Pokémon's Energy moves to the attacker. Each card keeps its `ownerId`, so the second sentence
  // ("goes to your opponent's discard pile") is returnOffBoardCardsToOwners' rule, not a step.
  [
    /move all energy from your opponent's active pokémon to this pokémon\.(?: energy moved this way goes to your opponent's discard pile when it is discarded\.)?/g,
    () => ({ type: 'atkMoveEnergy', from: 'opponentActive', to: 'self', all: true }),
  ],
  // Aerodactyl VSTAR Ancient Star (customhb-1325, set.json record from cardback): the Pokémon gains
  // the quoted Ability until it leaves play. The VSTAR Power reminder is stripped as reminder text.
  [
    /until this pokémon leaves play, it gains an ability that has the effect ["“]([^"”]+?)["”]\.?/g,
    (m) => ({ type: 'atkGrantAbility', text: m[1] }),
  ],
  // Marshadow & Machamp-GX Acme of Heroism-GX: survive a Knock Out at 10 HP next turn, gated on
  // the extra Energy. (The sentence order is printed with the condition first.)
  [
    /if this pokémon has at least 1 extra energy attached to it,? and if it would be knocked out by damage from an opponent's attack during their next turn, it is not knocked out, and its remaining hp becomes 10\./g,
    () => ({
      type: 'atkAddMarker',
      target: 'self',
      window: 'opponentNextTurn',
      marker: { kind: 'surviveKnockOutHp10' },
      requiresExtraEnergy: [{ count: 1, energyType: null }],
    }),
  ],
  // Mewtwo & Thanos-GX Decimation GX (user's scan): "Discard half the Energy, (rounded down) from each
  // Pokémon. If this Pokémon has a {W}, {R}, {F}, and {L} Energy attached to it (in addition to this
  // attack's cost), Discard (rounded down): Half of your opponent's Deck, cards in hand, and Bench, then
  // take half of your remaining Prize Cards." The Energy condition is the attack's power-up, read as the
  // attack is used: the gated half runs first, so the Energy halving cannot strip the four Energy it
  // asks for. Every card either half moves ends in the same pile in either order.
  [
    /discard half (?:of )?the energy,? from each pokémon\. if this pokémon has (?:an? )?((?:\{[a-z]\}(?:, and |, | and | ))+)energy attached to it, discard:? half of your opponent's deck, (?:the )?cards in (?:their )?hand,? and bench, then take half of your remaining prize cards\./g,
    (m) => {
      const requiresExtraEnergy = [...m[1].matchAll(/\{([a-z])\}/g)].map((t) => ({ count: 1, energyType: t[1].toUpperCase() }));
      return [
        { type: 'atkMill', side: 'opponent', half: true, requiresExtraEnergy },
        { type: 'atkDiscardOppHand', random: true, half: true, requiresExtraEnergy },
        { type: 'atkDiscardOppPokemon', scope: 'bench', half: true, requiresExtraEnergy },
        { type: 'atkTakePrize', half: true, requiresExtraEnergy },
        { type: 'atkDiscardHalfEnergyEach' },
      ];
    },
  ],
  // Garchomp & Giratina-GX GG End-GX: the extra-Energy clause raises the discard count.
  [
    /discard (a|an|\d+) of your opponent's pokémon and all cards attached to (?:it|them)\. if this pokémon has at least (\d+) extra (?:\{([a-z])\} )?energy attached to it, discard (\d+) of your opponent's pokémon instead\./g,
    (m) => ({
      type: 'atkDiscardOppPokemon',
      count: countOf(m[1]),
      scope: 'any',
      alternateCount: Number(m[4]),
      requiresExtraEnergy: [
        { count: Number(m[2]), energyType: m[3] ? m[3].toUpperCase() : null },
      ],
    }),
  ],
  // Greninja & Zoroark-GX Dark Union-GX: bench placement plus the extra-Energy attach.
  [
    /put (\d+|up to \d+) in any combination of \{([a-z])\} pokémon-gx (?:or|and) (?:\{[a-z]\} )?pokémon-ex from your discard pile onto your bench\. if this pokémon has at least (\d+) extra energy attached to it, attach (\d+) energy cards? from your discard pile to each pokémon that you put onto your bench in this way\./g,
    (m) => ({
      type: 'atkBenchFromDiscard',
      ...attachCount(m[1]),
      pokemonType: m[2],
      ruleBoxes: ['gx', 'ex'],
      requiresExtraEnergy: { count: Number(m[3]), energyType: null },
      thenAttachPerPlaced: Number(m[4]),
    }),
  ],
  [
    /(?:choose (a|\d+) random cards? from your opponent's hand\. your opponent reveals (?:that card|those cards) and shuffles (?:it|them)|choose 1 card from your opponent's hand without looking\. look at (?:the|that) card you chose, then have your opponent shuffle that card) into their deck\./g,
    (m) => ({ type: 'atkOppHandRandomToDeck', count: countOf(m[1]) }),
  ],
  // Articuno Freeze Solid / Zapdos Plasma / Moltres Collect Fire: the condition only decides
  // whether the coin is flipped; with no such Energy the step finds nothing either way.
  [
    /if there are any \{([a-z])\} energy cards in your discard pile, flip a coin\. if heads, attach 1 of them to this pokémon\./g,
    (m) => ({ type: 'atkAttach', source: 'discard', count: 1, energyType: m[1].toUpperCase(), target: 'self', gate: 'heads' }),
  ],
  // customhb Garbodor Garbage Collection (sm2-51): the Energy comes from the opponent's discard pile.
  [
    /look at your opponent's discard pile\. you may attach an energy card from there to 1 of your pokémon\./g,
    () => ({ type: 'atkAttach', source: 'oppDiscard', count: 1, upTo: true, target: 'any', lookAtOppDiscard: true }),
  ],
  // Design 075 slice 10: one searchEvolve family. Every attack that searches the deck for an
  // Evolution puts the card onto the Pokémon it evolves from — never into the hand — and the
  // attack-borne evolution bypasses the first-turn and just-played bans (compendium 342, 2054).
  // Finizen Valiant Evolution (sv03-060): the mandatory switch happens first, the evolution
  // follows ("If you do"). It must sit above the plain self wording, whose unanchored match
  // would otherwise swallow the evolution clause and strand the switch.
  [
    /switch this pokémon with 1 of your benched pokémon\. if you do, search your deck for a card that evolves from this pokémon and put it onto this pokémon( to evolve it)?\. then, shuffle your deck\./g,
    () => [{ type: 'atkSwitchSelf' }, { type: 'searchEvolve', target: 'self' }],
  ],
  // customhb Necrozma GX Ascension GX: the named card evolves this Pokémon whatever its "evolves
  // from" line says, then the Energy search attaches to the evolved Pokémon.
  [
    /search your deck for an? ([^.]+?) and (\d+|an?) energy cards?\. put the [^.]+? onto this pokémon to evolve it, and attach the energy cards? to this pokémon\./g,
    (m) => [
      { type: 'searchEvolve', ontoSource: true, named: m[1] },
      searchAttachStep(`search your deck for ${m[2]} energy cards and attach them to this pokémon.`, null, false),
    ],
  ],
  // Self: Kakuna Dangerous Evolution / Speed Evolution (hgss2-32), Dwebble Ascension (sv10-011),
  // Team Rocket's Pupitar Explosive Ascension (sv10-095), Exeggcute Precocious Evolution
  // (sv08-001), Magikarp Waterfall Evolution (sm4-17), Glaceon V Frozen Awakening (swsh7-40),
  // Pupitar Rocket Evolution (swsh3-87). The shuffle tail is left to the sentence loop.
  [
    /search your deck for (?:an evolution card|a card) that evolves from this pokémon and put it on(?:to)? this pokémon( to evolve it)?\./g,
    () => ({ type: 'searchEvolve', target: 'self' }),
  ],
  // 1 of your Pokémon: Technical Machine TS-1 Evoluter (Legends Awakened 136), Diancie
  // Sparkling Wish (sm3-94), Duosion Cellular Evolution (sv10.5b-038), Phione Evolution Wish
  // (dp5-12), Spiritomb Darkness Grace and Unown M Hidden Power ("… put it onto that Pokémon.
  // If you do, put 1 damage counter on this Pokémon.").
  [
    /search your deck for a card that evolves from 1 of your pokémon and put it on(?:to)? that pokémon( to evolve it)?\./g,
    () => ({ type: 'searchEvolve', target: 'chooseOne' }),
  ],
  // Each Benched Pokémon: Vivillon Evo-Powder (sv08-007) and Celebi Amazing Bloom (swsh4-9;
  // ruling 2054 — works on Pokémon just put into play), Leafeon-GX Grand Bloom-GX (sm5-13,
  // Basic only).
  [
    /for each of your benched (basic )?pokémon, search your deck for a card that evolves from that pokémon and put it onto that pokémon( to evolve it)?\. then, shuffle your deck\./g,
    (m) => ({ type: 'searchEvolve', target: 'eachBenched', ...(m[1] ? { basicOnly: true } : {}) }),
  ],
  // Team Rocket's Nidorina Dark Awakening (sv10-115): up to 2 Darkness Pokémon.
  [
    /choose up to (\d+) of your (?:\{([a-z])\} )?pokémon\. for each of those pokémon, search your deck for a card that evolves from that pokémon and put it onto that pokémon( to evolve it)?\. then, shuffle your deck\./g,
    (m) => ({
      type: 'searchEvolve',
      target: 'chooseUpTo',
      count: Number(m[1]),
      ...(m[2] ? { typeFilter: m[2].toUpperCase() } : {}),
    }),
  ],
  // Clefable Moonlit Miracle (swsh9-054): in play up to the number of heads.
  [
    /flip (\d+) coins\. choose a number of your pokémon in play up to the number of heads\. for each of those pokémon, search your deck for a card that evolves from that pokémon and put it onto that pokémon( to evolve it)?\. then, shuffle your deck\./g,
    (m) => ({ type: 'searchEvolve', target: 'chooseUpTo', flipCount: Number(m[1]) }),
  ],
  // Rowlet & Alolan Exeggutor-GX Super Growth (sm11-1): one typed target, then the printed
  // chain to Stage 2 (no stage skipping otherwise, compendium 1212).
  [
    /search your deck for a card that evolves from 1 of your \{([a-z])\} pokémon and put it onto that pokémon to evolve it\. if that pokémon is now a stage 1 pokémon, search your deck for a stage 2 pokémon that evolves from that pokémon and put it onto that pokémon to evolve it\. then, shuffle your deck\./g,
    (m) => ({ type: 'searchEvolve', target: 'chooseOne', typeFilter: m[1].toUpperCase(), chainStage2: true }),
  ],
  // Leavanny Nurturing (bw2-7): the target is chosen first, then the search reads it.
  [
    /choose 1 of your pokémon\. search your deck for a card that evolves from that pokémon and put it onto that pokémon\.(?: then, shuffle your deck| shuffle your deck afterward)\./g,
    () => ({ type: 'searchEvolve', target: 'chooseOne' }),
  ],
  // Technical Machine: Fluorite (customhb-521): the search for the primary kind falls back to a
  // Supporter and an Energy, paid for by the Technical Machine itself.
  [
    /discard all energy from this pokémon, and search your deck for an ace spec card\. if you do not find one, discard this card from your active pokémon and instead search your deck for a supporter card and an energy card\./g,
    () => [
      { type: 'atkDiscardSelfEnergy', all: true },
      { type: 'atkSearchDeckFallback', primary: 'aceSpec', fallback: ['supporter', 'energy'], discardGrantingTool: true },
    ],
  ],
  // Technical Machine TS-2 Devoluter (Legends Awakened 137).
  [
    /choose 1 of your opponent's evolved pokémon( but not pokémon lv\.x)?\. remove the highest stage evolution card from that pokémon and put that card back into your opponent's hand\./g,
    (m) => ({ type: 'atkDevolve', scope: 'chooseOpponent', to: 'hand', ...(m[1] ? { excludeLvX: true } : {}) }),
  ],
  // Raticate Pickup: one card of each kind (its "(or Evolution card)" reminder is stripped).
  [
    /search your discard pile for a basic pokémon, a trainer card, and an energy card\. show them to your opponent and put them into your hand\./g,
    () => [
      { type: 'atkRecover', count: 1, what: 'Pokémon' },
      { type: 'atkRecover', count: 1, what: 'Trainer' },
      { type: 'atkRecover', count: 1, what: 'Energy' },
    ],
  ],
  // Octillery Smokescreen Shot / Eevee VMAX G-Max Cuddle: the opponent flips when attacking.
  // Older Smokescreen (Weezing, Magcargo, Solrock Sun Flash): "If the Defending Pokémon tries
  // to attack during your opponent's next turn, … If tails, that attack does nothing."
  [
    /(?:during your opponent's next turn, if your opponent's active pokémon tries to (?:use an )?attack|if your opponent's active pokémon tries to attack during your opponent's next turn), your opponent flips a coin\. if tails, (?:that|this) attack (?:doesn't happen|does nothing)\./g,
    () => ({ type: 'atkAddMarker', target: 'opponentActive', window: 'opponentNextTurn', marker: { kind: 'attackFlipOrFail' } }),
  ],
  // Dragonite ex Fly (customhb): "During your opponent's next turn, if their Active Pokémon tries
  // to attack, your opponent flips a coin. If tails, this Pokémon takes no damage." The marker sits
  // on this Pokémon; the attack command flips when the opponent attacks (reduce/attack.mjs).
  [
    /during your opponent's next turn, if (?:their|your opponent's) active pokémon tries to attack, your opponent flips a coin\. if tails, this pokémon takes no damage\./g,
    () => ({ type: 'atkAddMarker', target: 'self', window: 'opponentNextTurn', marker: { kind: 'flipOrTakeNoDamage' } }),
  ],
  // Machamp LV.X Strong-Willed: the printed name is the attacker's short name, so any name.
  [
    /during your opponent's next turn, if [^,.]+ would be knocked out by damage from an attack, flip a coin\. if heads, [^,.]+ is not knocked out and its remaining hp becomes 10 instead\./g,
    () => ({ type: 'atkAddMarker', target: 'self', window: 'opponentNextTurn', marker: { kind: 'surviveKnockOutCoin' } }),
  ],
  // Bellossom Miracle Powder / Tropius Miracle Blow
  [
    /choose 1 special condition\. your opponent's active pokémon is now affected by that special condition\./g,
    () => ({ type: 'atkChooseCondition', options: SPECIAL_CONDITIONS }),
  ],
  // Staraptor Strong Breeze: on top of the deck, then shuffled — the same as shuffled in.
  [
    /put 1 of your opponent's benched pokémon and all cards attached to it on top of your opponent's deck\. your opponent shuffles their deck afterward\./g,
    () => ({ type: 'atkShuffleOppBench', count: 1 }),
  ],
  // Dark Feraligatr Crushing Blow / Vaporeon Aqua Trick: the condition only decides whether
  // the coin is flipped; with no Energy the step finds nothing either way.
  [
    /if your opponent's active pokémon has any energy cards attached to it, flip a coin\. if heads, choose 1 of those (?:energy )?cards and discard it\./g,
    () => ({ type: 'atkDiscardOppEnergy', scope: 'active', count: 1, gate: 'heads' }),
  ],
  [
    /if your opponent's active pokémon has any energy cards attached to it, flip a coin\. if heads, choose 1 of those energy cards and move it to 1 of your opponent's benched pokémon\.(?: if your opponent has no benched pokémon, ignore this effect\.)?/g,
    () => ({ type: 'atkMoveEnergy', from: 'opponentActive', to: 'opponentBench', count: 1, gate: 'heads' }),
  ],
  // "If you do" after a discard: the marker runs only when the discard happened (design 033).
  // Iron Treads ex Iron-Clad Roll.
  [
    /(?<=^|\. )(?:after doing damage, )?(you may )?discard all ([a-z][a-z' -]*?) from this pokémon\. if you do, ([^.]+)\./g,
    (m) => chainedMarkerStep({ type: 'atkDiscardSelfTool', toolName: m[2].replace(/s$/, ''), ...(m[1] ? { optional: true } : {}) }, m[3]),
  ],
  // Flygon Sand Wall: "Discard a Stadium card your opponent has in play. If you do, …".
  [
    /(?<=^|\. )discard a stadium card your opponent has in play\. if you do, ([^.]+)\./g,
    (m) => chainedMarkerStep({ type: 'atkDiscardStadium', owner: 'opponent' }, m[1]),
  ],
  // Electivire LV.X Pulse Barrier.
  [
    /(?<=^|\. )discard all of your opponent's pokémon tool cards and stadium cards in play\. if you do, ([^.]+)\./g,
    (m) => chainedMarkerStep({ type: 'atkDiscardOppToolsAndStadium' }, m[1]),
  ],
  // Flygon Desert Geyser.
  [
    /(?<=^|\. )if your opponent has a stadium in play, discard it\. if you discarded a stadium in this way, ([^.]+)\./g,
    (m) => chainedMarkerStep({ type: 'atkDiscardStadium', owner: 'opponent' }, m[1]),
  ],
  // Eternatus World Ender: the discard is the cost its gate names (the gate itself lives in
  // rules/attack-conditions.mjs). The block consumes both sentences so no bare template picks
  // up the other "Discard a Stadium in play." printings, whose damage bonus is not modelled yet.
  [
    /discard a stadium in play\. if you can't, this attack does nothing\./g,
    () => ({ type: 'atkDiscardStadium', owner: 'any' }),
  ],
  // Mime Jr. Encore ("can use only") / Unown Amnesia ("can't use"): an attack lock marker on
  // the opponent's Active, read by the attack legality gate.
  [
    /choose 1 of your opponent's active pokémon's attacks\. (?:during your opponent's next turn, that pokémon (can't use|can use only) that attack|that pokémon (can't use|can use only) that attack during your opponent's next turn)\./g,
    (m) => ({ type: 'atkLockAttack', mode: (m[1] || m[2]) === "can't use" ? 'except' : 'only' }),
  ],
  // Stantler [Neo Revelation 38] Terrorize: Amnesia behind "If the Defending Pokémon is a Basic Pokémon".
  [
    /if your opponent's active pokémon is a basic pokémon, choose 1 of its attacks\. that pokémon can't use that attack during your opponent's next turn\./g,
    () => ({ type: 'atkLockAttack', mode: 'except', basicOnly: true }),
  ],
  // Unown T Hidden Power: each player loses 1 hand card to their deck, picked by the other.
  [
    /look at your opponent's hand and choose 1 card, then have your opponent shuffle that card into their deck\. then, show your opponent your hand and (?:they choose|he or she chooses) 1 card\. shuffle that card into your deck\./g,
    () => ({ type: 'atkHandCardsToDecks' }),
  ],
  // customhb Mega Excadrill ex Undermine: the bottom of the deck, the rest stays.
  [
    /look at the bottom (\d+) cards of your opponent's deck\. discard (\d+) of them\./g,
    (m) => ({ type: 'atkOppDeckTopDiscard', look: Number(m[1]), discard: Number(m[2]), bottom: true }),
  ],
  // Inkay Mischievous Tentacles / Gothorita Fortunate Eye.
  [
    /look at the top card of your opponent's deck\. you may have your opponent shuffle their deck\./g,
    () => ({ type: 'atkLookOppDeck', count: 1, offerShuffle: true }),
  ],
  [
    /look at the top (\d+) cards of your opponent's deck and put them back in any order\./g,
    (m) => ({ type: 'atkLookOppDeck', count: Number(m[1]), reorder: true }),
  ],
  // Metagross Analysis (customhb): one random card from the hand is revealed, not the whole hand.
  [
    /(?<=(?:^|\. )(?:(?:if heads|if tails), )?)your opponent reveals a random card from their hand\./g,
    () => ({ type: 'atkRevealOppHand', random: true }),
  ],
  // "…reveals their hand. Put a Basic Pokémon (with 70 HP or less) you find there onto their
  // Bench(, and put 3 damage counters on that Pokémon)." (Mandibuzz, Mawile-GX, Dusknoir).
  [
    /(?<=(?:^|\. )(?:(?:if heads|if tails|for each heads), )?)your opponent reveals their hand\. put (a|any number of) (basic pokémon(?: with \d+ hp or less)?) (?:that )?you find there onto their bench(?:, and put (\d+) damage counters on that pokémon)?\./g,
    (m) => ({
      type: 'atkRevealOppHand',
      then: {
        action: 'bench',
        count: m[1] === 'a' ? 1 : 'any',
        filter: m[2],
        ...(m[3] ? { counters: Number(m[3]) } : {}),
      },
    }),
  ],
  // customhb Naganadel GX Stinger GX (set.json record customhb-1228): one revealed card per Prize card the opponent has taken.
  [
    /(?<=(?:^|\. )(?:(?:if heads|if tails|for each heads), )?)your opponent reveals their hand\. for each prize card they have taken, put a card from their hand in(?:to)? the lost zone\./g,
    () => ({ type: 'atkRevealOppHand', then: { action: 'lostZone', count: 'prizesTaken' } }),
  ],
  // Only at a sentence start (behind a coin gate at most), so "if you do, your opponent
  // reveals …" stays unparsed instead of losing its condition.
  [
    /(?<=(?:^|\. )(?:(?:if heads|if tails|for each heads), )?)your opponent reveals their hand(?:, and you discard (a) card you find there|\. (discard|choose|add) (a|\d+|all) (trainer |supporter |energy )?cards? (?:you find there|from it)(?: (and put it on the bottom of their deck|to their prize cards face down|and shuffle them into their deck))?)?\./g,
    (m) => revealHandStep(m[1] ? 'discard' : m[2], m[1] || m[3], m[4], m[5]),
  ],
];

// Read after BLOCKS, which take their coin gate from the sentence start (see gatedBlock).
const SEARCH_ATTACH_BLOCK = [
  /(?:(if heads|for each heads|for each energy card in it|for each prize card your opponent has taken), )?(you may )?search your deck for [^.]*? and attach (?:it|them) to [^.]*\.(?: then,? shuffle your deck\.)?(?: then,? heal (?:that pokémon for (\d+) hp|(\d+) damage from that pokémon)\.)?/g,
  (m) => {
    const heal = m[3] ?? m[4];
    const search = searchAttachStep(heal ? m[0].replace(/ then,? heal [^.]*\.$/, '') : m[0], m[1], Boolean(m[2]));
    // customhb Alcremie VMAX Adornment: "Then, heal that Pokémon for 30 HP." follows the attach it names.
    if (!search || !heal) return search;
    return [...[].concat(search), { type: 'heal', amount: Number(heal), target: 'attached Pokémon', requiresAttach: true }];
  },
];

const BLOCK_GATES = { 'if heads': { gate: 'heads' }, 'if tails': { gate: 'tails' }, 'for each heads': { perHeads: true } };

// A block optionally behind the attack's own coin gate at a sentence start
// ("If heads, choose 1 card from your opponent's hand without looking. …"): the gate is
// kept on the step, so resolveCoinGates drops or scales it like a one-sentence clause.
function gatedBlock([re, build]) {
  const gated = new RegExp(String.raw`(?:(?<=^|\. )(if heads|if tails|for each heads), )?(?:${re.source})`, 'g');
  return [
    gated,
    ([whole, gate, ...rest]) => {
      const step = build([whole.replace(/^(?:if heads|if tails|for each heads), /, ''), ...rest]);
      return step && gate ? { ...step, ...BLOCK_GATES[gate] } : step;
    },
  ];
}

const ALL_BLOCKS = [...BLOCKS.map(gatedBlock), SEARCH_ATTACH_BLOCK];

// A step whose follow-up sentence is a timed marker: `then` holds the marker step, or the
// whole block stays unread when the follow-up is not a marker the templates know.
function chainedMarkerStep(step, markerSentence) {
  const wrOrder = /<wr:(before|after)>/.exec(markerSentence)?.[1];
  const then = parseMarkerSentence(markerSentence.replace(/\s*<wr:(?:before|after)>/g, '').trim(), { wrOrder });
  return then ? { ...step, then } : null;
}

// "Your opponent reveals their hand. Discard a Trainer card you find there." →
// { type: 'atkRevealOppHand', then: { action: 'discard', count: 1, filter: 'trainer' } }.
// A bare reveal has no `then`; "choose … and put" / "add … to" name the destination.
function revealHandStep(verb, countWord, kindWord, destination) {
  if (!verb) return { type: 'atkRevealOppHand' };
  let action = 'discard';
  if (verb === 'choose') {
    if (/shuffle them into their deck/.test(destination || '')) action = 'deckShuffle';
    else if (/bottom of their deck/.test(destination || '')) action = 'deckBottom';
    else return null;
  } else if (verb === 'add') {
    if (!/prize cards/.test(destination || '')) return null;
    action = 'prize';
  } else if (destination) {
    return null;
  }
  const filter = kindWord ? kindWord.trim() : undefined;
  return {
    type: 'atkRevealOppHand',
    then: { action, count: countWord === 'all' ? 'all' : countOf(countWord), ...(filter ? { filter } : {}) },
  };
}

// "search your deck for up to 2 Basic {G} Energy cards" → { what, count, upTo }
function searchEnergyParams(body) {
  const m = /^search your deck for (an?|up to \d+|\d+) (basic )?(?:\{([a-z])\} )?(basic )?energy cards?/.exec(body);
  if (!m) return null;
  const basic = m[2] || m[4] ? 'Basic ' : '';
  const type = m[3] ? `{${m[3].toUpperCase()}} ` : '';
  return { what: `${basic}${type}Energy`, ...attachCount(m[1]) };
}

// "… up to 2 Basic {G} Energy cards and up to 2 Basic {L} Energy cards and attach them …"
// (Joltik, Jolting Charge) is one search per Energy type; the single-type reader sees only the first.
// Two kinds in one search: "up to 2 {G} Energy cards and up to 2 {L} Energy cards" (Joltik), or
// one card each, "a Basic Energy card and a Pokémon Tool card," (Tyranitar Tyrant's Roar, customhb).
const SEARCH_KIND = String.raw`(?:up to \d+|\d+|an?) [^.,]*?(?:energy(?: cards?)?|pokémon tool(?: cards?)?)`;
const MULTI_TYPE_SEARCH = new RegExp(String.raw`^(search your deck for )(${SEARCH_KIND}),? and (${SEARCH_KIND}),?( and attach (?:it|them) to [^.]*)$`);
// One card of a split two-kind search is attached as "it".
const singleAttach = (kind, tail) => (/^an? /.test(kind) ? tail.replace(/ attach them /, ' attach it ') : tail);

function searchAttachStep(clause, gate, optional) {
  const multi = MULTI_TYPE_SEARCH.exec(clause.replace(/^(?:if heads|for each heads|for each energy card in it|for each prize card your opponent has taken), /, '').replace(/^you may /, '').replace(/\.(?: then,? shuffle your deck\.)?$/, ''));
  if (multi) {
    const [, lead, first, second, tail] = multi;
    const steps = [`${lead}${first}${singleAttach(first, tail)}.`, `${lead}${second}${singleAttach(second, tail)}.`].map((part) =>
      searchAttachStep(part, gate, optional)
    );
    return steps.every(Boolean) ? steps : null;
  }
  const body = clause.replace(/^(?:if heads|for each heads|for each energy card in it|for each prize card your opponent has taken), /, '').replace(/^you may /, '');
  const parsed = parseAbility(body);
  const steps = Array.isArray(parsed) ? parsed : parsed?.steps || [];
  const search = steps.find((s) => s.type === 'searchAbility' && s.destination === 'attach');
  if (!search) return null;
  // The ability parser reads the attach target; the attack search parser reads the card
  // filter ("a Lightning Energy card" → Basic Lightning Energy), which the ability one drops.
  // Both parsers miss a plain count ("2 {G} Energy cards"), read here first.
  const clauseParams = searchEnergyParams(body) || parseAttackSearchClause(body) || {};
  const { guidance, ...step } = search;
  return {
    ...step,
    // A Tool search keeps the ability parser's filter; the attack one reads it as a Pokémon.
    ...(clauseParams.what && step.what !== 'Pokémon Tool' ? { what: clauseParams.what } : {}),
    ...(clauseParams.count ? { count: clauseParams.count } : {}),
    ...(clauseParams.upTo ? { upTo: true } : {}),
    // "You may search": finding nothing is the way to decline.
    ...(optional ? { upTo: true } : {}),
    ...(gate === 'if heads' ? { gate: 'heads' } : {}),
    ...(gate === 'for each heads' ? { perHeads: true } : {}),
    // customhb Mischievous Hands: one search per Energy card in the revealed opponent's hand.
    ...(gate === 'for each energy card in it' ? { countFromOppHandEnergy: true, upTo: true } : {}),
    // customhb Buzzwole GX Steroid GX: one search per Prize card the opponent has taken, each card to a Pokémon of its own.
    ...(gate === 'for each prize card your opponent has taken'
      ? { countFromOppPrizesTaken: true, upTo: true, attachEach: true }
      : {}),
  };
}

// "Once during your turn, you may …" and the other activation wordings an Ability's effect
// follows. A preamble with its own condition ("if this Pokémon is on your Bench, …") is not
// stripped, so the effect is not read without it.
const ABILITY_PREAMBLE =
  /^(?:(?:once during your turn|as often as you like during your turn|during your turn|when you play this pokémon from your hand (?:to evolve 1 of your pokémon|(?:on)?to your bench) during your turn|when this pokémon is put into play), (?:you may use this (?:ability|power)\. )?(?:you may |you must )?)/;
// Primal Kyogre ex Primordial Sea / Primal Groudon ex Desolate Land (customhb-1342, customhb-1343): the "you may" the
// preamble strips is the player's choice to discard at all.
const PUT_INTO_PLAY_MAY = /^when this pokémon is put into play, you may /;

const NAMED_ENERGY_LETTER = {
  grass: 'G', fire: 'R', water: 'W', lightning: 'L', psychic: 'P',
  fighting: 'F', darkness: 'D', metal: 'M', fairy: 'Y', dragon: 'N',
};

/**
 * An activated Ability's effect read with the attack templates (I89, I95): the effect half
 * of the text, after the activation preamble. Empty when the text is not an activated
 * Ability the templates can read in full order.
 *
 * @param {string} text Printed Ability text
 * @param {{ selfName?: string }} [options] The holder's printed name
 * @returns {{ steps: object[], holderZone: 'active'|'bench'|null }} `holderZone` is where
 *   the holder must be for the Ability to work, when the text says so.
 */
export function parseAbilityEffectSteps(text, { selfName = '' } = {}) {
  let normalized = normalizeAttackText(text, selfName)
    .replace(/\s*\([^)]*\)/g, '')
    .replace(PASSIVE_LEAD, '');
  // Mega Absol Z ex Mercy Killing: the use gate is ability-combat.mjs's; the Knock Out re-checks the HP itself.
  const mercy = /^you can use this ability only if your opponent's active pokémon has (\d+) hp or less\. you may knock out your opponent's active pokémon\.?$/.exec(normalized);
  if (mercy) {
    return { steps: [{ type: 'atkKnockOut', condition: 'maxRemainingHp', maxRemainingHp: Number(mercy[1]) }], holderZone: null };
  }
  // Xurkitree GX Livewire: the Energy gate before the effect is legality's (ability-executors holderEnergyBlockReason).
  normalized = normalized.replace(HOLDER_ENERGY_GATE, '');
  if (!ABILITY_PREAMBLE.test(normalized) && !UNLIMITED_ENERGY_STEAL.test(normalized)) {
    return { steps: [], holderZone: null };
  }
  let effect = normalized.replace(ABILITY_PREAMBLE, '');
  // "if this Pokémon is in the Active Spot / on your Bench, …" is the one condition read.
  let holderZone = null;
  const position = HOLDER_POSITION.exec(effect);
  if (position) {
    holderZone = /bench/.test(position[1])
      ? 'bench'
      : /discard/.test(position[1])
        ? 'discard'
        : /hand/.test(position[1])
          ? 'hand'
          : 'active';
    effect = effect.slice(position[0].length);
  }
  // Milk Drink's "if this Pokémon was healed during this turn" is its activation gate
  // (ability-combat.mjs abilityActivationBlockReason).
  effect = effect.replace(/^if this pokémon was healed during this turn, (?:you may )?/, '');
  if (/^if /.test(effect)) return { steps: [], holderZone: null };
  // Gholdengo ex Coin Bonus / Slurpuff Tasting: "… draw a card. If this Pokémon is in the Active
  // Spot, draw 1 more card." The bonus draw runs only where it names (`whenHolder`).
  const bonus = POSITION_BONUS_DRAW.exec(effect);
  if (bonus) effect = effect.slice(0, bonus.index).trim();
  const parsed = parseAttackSteps(abilityRevealVoice(effect), { forAbility: true });
  const steps = [...parsed.before, ...parsed.after].map((step) =>
    PUT_INTO_PLAY_MAY.test(normalized) && step.type === 'atkDiscardOppEnergy' && !step.optional ? { ...step, optional: true } : step
  );
  if (bonus && steps.length > 0) {
    steps.push({ type: 'atkDraw', count: Number(bonus[2]), whenHolder: /bench/.test(bonus[1]) ? 'bench' : 'active' });
  }
  return { steps, holderZone };
}

const POSITION_BONUS_DRAW =
  /\s*if this pokémon is (in the active spot|your active pokémon|on your bench), draw (\d+) more cards?\.?$/;

// Abilities print a reveal in the player's voice ("have your opponent reveal their hand, and
// then you choose …"); the attack templates read the attack voice ("your opponent reveals
// their hand. choose …").
function abilityRevealVoice(effect) {
  return effect
    .replace(/^have your opponent reveal their hand/, 'your opponent reveals their hand')
    .replace(/^(your opponent reveals their hand),? and (?:then )?(?:you )?/, '$1. ')
    .replace(/^(your opponent reveals their hand\.) then, /, '$1 ')
    .replace(/(your opponent reveals their hand\. \w+ .*?)\byour opponent's (deck|bench)\b/, '$1their $2');
}

const HOLDER_ENERGY_GATE =
  /^you can only use this ability if this pokémon has at least \d+ (?:\{[a-z]\} )?energy attached to it\.\s*/;
// Orthworm Earth Eater (custom set): a passive shield sentence ahead of the activated move; the
// damage code (ability-combat.mjs sourceConditionMet) enforces it, the templates read the move.
const PASSIVE_LEAD =
  /^if your opponent's active pokémon has any \{[a-z]\} energy attached, prevent all damage done to this pokémon by attacks from your opponent's pokémon\. /;
const UNLIMITED_ENERGY_STEAL =
  /^you may move (?:an?|1) [^.]*energy[^.]* from your opponent's active pokémon to this pokémon\.?$/;

const HOLDER_POSITION =
  /^if this pokémon is (in (?:the|your) active spot|your active pokémon|on your bench|in your discard pile|in your hand), (?:you may )?/;

/**
 * Applies a coin result to gated steps: "If heads/tails" steps are dropped on the other face
 * and "For each heads" steps scale their count by the heads flipped.
 *
 * @param {object[]} steps
 * "If all of them are heads" / "If either of them is heads" read every flip of an N-coin attack.
 * @param {{ coin: 'heads'|'tails'|null, headsCount?: number, flips?: string[] }} flip
 * @returns {object[]}
 */
export function resolveCoinGates(steps, { coin, headsCount, flips = [] }) {
  const heads = coin === 'heads' ? Math.max(1, headsCount || 0) : headsCount || 0;
  return steps
    .filter((step) => {
      if (step.gate === 'heads') return coin === 'heads';
      if (step.gate === 'tails') return coin === 'tails';
      if (step.perHeads) return heads > 0;
      if (step.headsExactly != null) return (headsCount || 0) === step.headsExactly;
      if (step.allHeads) return flips.length > 0 && (headsCount || 0) === flips.length;
      if (step.anyHeads) return (headsCount || 0) > 0;
      return true;
    })
    .map(({ gate, perHeads, headsExactly, allHeads, anyHeads, ...step }) =>
      perHeads ? { ...step, count: (step.count || 1) * heads } : step
    );
}

const ATTACH_CHAIN = /^if (?:you do(?: so)?|you attached energy (?:to this pokémon )?in this way), /;
// "If you do" and the older "If you do so" (Regigigas ex Destruction) both read the step before them.
const IF_YOU_DO = /^if you do(?: so)?, /;
const ENERGY_DISCARD_SENTENCE = /^discard (?:an?|\d+) (?:basic )?(?:\{[a-z]\} )?energy(?: cards?)? (?:attached to|from) this pokémon\.?$/;
const HAND_COST_TYPES = new Set(['atkDiscardOwnHand', 'atkDiscardHandEnergy', 'atkLostZoneFromHand', 'atkHandToDeck']);

function isAttachStep(step) {
  return step?.type === 'atkAttach' || (step?.type === 'searchAbility' && step.destination === 'attach');
}

// Sentences that only make sense after an attach: "it" / "that Pokémon" is the Pokémon the
// Energy went to.
// Steps whose "If you do, …" runs only when they happened (a switch, Distortion Door's return).
// Rayquaza-GX Stormy Winds (sm7-109): "discard the top 3 cards of your deck. If you do, attach …".
const SWITCH_STEP_TYPES = new Set(['atkGust', 'atkSwitchSelf', 'atkSourceFromDiscardToBench', 'atkMill']);

const CHAIN_TEMPLATES = [
  [/^switch it with 1 of your benched pokémon$/, () => ({ type: 'atkSwitchSelf' })],
  [
    /^heal (\d+) damage from that pokémon$/,
    (m) => ({ type: 'healAbility', amount: Number(m[1]), target: 'attached Pokémon' }),
  ],
  // "Search your deck for a card that evolves from 1 of your Pokémon and put it onto that
  // Pokémon. If you do, put 1 damage counter on this Pokémon." (Spiritomb Darkness Grace,
  // Unown M Hidden Power) — chained after searchEvolve with requiresEvolved. Chain-only: a
  // plain "put N damage counters on this Pokémon" is the damage parser's self-damage.
  [
    /^put (\d+|a|an) damage counters? on this pokémon$/,
    (m) => ({ type: 'damageCounters', count: countOf(m[1]), target: 'this pokémon' }),
  ],
];

/**
 * @param {string} text Printed attack effect text
 * @param {{ selfName?: string }} [options] The attacker's printed name ("Mew ex")
 * @returns {{ before: object[], after: object[], handlesSearch: boolean }}
 *   `before` runs ahead of damage ("Before doing damage, …"); `after` runs after it.
 *   `handlesSearch` means a deck search-and-attach was emitted here, so the attack
 *   phase's own search clause must not run it again.
 */
// "If <condition>, <effect>" split at the comma after which a template reads the effect. The
// condition may hold commas of its own (Guzzlord Lord's Valley: "exactly 2, 4, or 6 Prize cards").
function splitBoardGate(sentence, templates) {
  if (!/^if /.test(sentence)) return null;
  // "If your opponent's Active Pokémon has a Rule Box, discard 1 Energy from that Pokémon" (customhb
  // Zacian ex Beheamoth Blade): "that Pokémon" is the Defending Pokémon the condition names.
  const namesDefender = /^if your opponent's active pokémon /.test(sentence);
  for (let at = sentence.indexOf(', '); at > 0; at = sentence.indexOf(', ', at + 2)) {
    const slice = sentence.slice(at + 2);
    const effect = namesDefender ? slice.replace(/\b(from|attached to) that pokémon$/, "$1 your opponent's active pokémon") : slice;
    if (templates.some(([re]) => re.test(effect))) return [sentence, sentence.slice(3, at), effect];
  }
  return null;
}

export function parseAttackSteps(text, { selfName = '', forAbility = false } = {}) {
  const result = { before: [], after: [], handlesSearch: false };
  // EX-era "Pokémon-ex" (Deoxys ex) and XY-era "Pokémon-EX" differ only by case, which the
  // normalizer drops; the lowercase printing keeps an explicit marker for attacker filters.
  let normalized = normalizeAttackText(String(text || '').replace(/Pokémon-ex\b/g, 'Pokémon-ex-era'), selfName)
    // Keeps the Weakness order of timed damage changes as a token each sentence lifts off.
    // customhb Yveltal Coccoon / Arcanine Growl print "(before applying Weakness or Resistance.)".
    .replace(/\s*\((before|after) app(?:ly|yl)ing weakness (?:and|or) resistance\.?\)/g, ' <wr:$1>')
    // Printed after the sentence's full stop ("… from attacks. (Before applying Weakness and Resistance.)"):
    // the order belongs to the sentence before it.
    .replace(/\.\s*<wr:(before|after)>/g, ' <wr:$1>.')
    // Devoluter's "(excluding Pokémon LV.X)" limits the target, so it survives the strip below.
    .replace(/evolved pokémon \(excluding pokémon lv\.x\)/g, 'evolved pokémon but not pokémon lv.x')
    // Lt. Surge's Raticate Focus Energy: the "(base damage and damage to itself)" note widens the
    // doubling to the recoil, so it survives the strip below.
    .replace(/attack's damage \(base damage and damage to itself\) is doubled/g, "attack's base damage and damage to itself are doubled")
    // Banette Ghost Head's errata (ruling 727) lives in its reminder text, so it survives the strip.
    .replace(/\s*\(you can't knock out this pokémon\.\)/g, ' <noselfko>')
    // Reminder text never carries an effect ("(Your opponent chooses the new Active Pokémon.)").
    .replace(/\s*\([^)]*\)/g, '');
  normalized = rewriteLegacyAttackWording(normalized);
  if (!normalized) return result;

  const blockSteps = [];
  for (const [re, build] of ALL_BLOCKS) {
    normalized = normalized.replace(re, (...args) => {
      const built = build(args);
      if (!built) return args[0];
      const placeholders = [];
      for (const step of [].concat(built)) {
        blockSteps.push(step);
        if (
          step.type === 'searchAbility' ||
          step.type === 'searchEvolve' ||
          step.type === 'atkSearchDeckFallback' ||
          step.type === 'atkSearchItemToolOption'
        ) {
          result.handlesSearch = true;
        }
        placeholders.push(`@block${blockSteps.length - 1}.`);
      }
      return ` ${placeholders.join(' ')} `;
    });
  }

  // Plain mill only when the damage parser does not already mill for scaling.
  const millHandled = Boolean(deckMillScaling(text));
  // A hand discard whose count this attack's damage reads ("… for each card you discarded in
  // this way"): Ditch and Splash / Chuck Away. Needed both for the before-damage move and to
  // suppress a same-wording discard whose count something else uses (Unown ? Hidden Power
  // draws instead — design 048 review).
  const handScaled =
    /(?:if you do|if you discarded [^,]* in this way), this attack does/.test(normalized) ||
    /this attack does \d+ (?:more )?damage for each card you discarded in this way/.test(normalized) ||
    /for each card you discarded in this way, this attack does/.test(normalized);
  // A gated self discard runs as a step unless the damage counts it (Raikou Lightning
  // Sphere) or the printed cost can cancel the attack (Charizard Blast Burn): neither is
  // modelled, and a partial effect is worse than none.
  const selfDiscardOpen = !/discarded in this way|this attack does nothing/.test(
    normalizeAttackText(text, selfName)
  );

  // "You may <cost>. If you do, this attack does N more damage": the reducer offers and pays
  // that cost before damage (optional-cost-bonus.mjs), so neither sentence is a step here.
  const optionalClause = optionalCostBonusClause(text, selfName);
  const optionalCost = Boolean(optionalClause);
  const sentences = normalized.split(/(?<=\.)\s+/);
  for (const [index, raw] of sentences.entries()) {
    const sentence = raw.trim().replace(/\.$/, '');
    if (!sentence) continue;
    if (
      optionalCost &&
      ((/^you may /.test(sentence) && /^if you do\b/.test(sentences[index + 1]?.trim() || '')) ||
        (/^if you do\b/.test(sentence) && /^you may /.test(sentences[index - 1]?.trim() || '')) ||
        (optionalClause.consumed || []).includes(sentence))
    ) {
      continue;
    }
    const block = /^@block(\d+)$/.exec(sentence);
    if (block) {
      // A block step marked `beforeDamage` (Cinccino Amazing Plea) runs ahead of the damage.
      for (const { beforeDamage, ...built } of [blockSteps[Number(block[1])]].flat()) {
        (beforeDamage ? result.before : result.after).push(built);
      }
      continue;
    }
    // "If you do, …" / "If you attached Energy in this way, …" after an attach: the executor
    // runs it only when the attach happened (requiresAttach, I93).
    const wrOrder = /<wr:(before|after)>/.exec(sentence)?.[1];
    const plain = sentence.replace(/\s*<wr:(?:before|after)>/g, '');
    const extra = leadingExtraEnergy(plain);
    const attached = extra ? null : leadingAttachedEnergy(plain);
    const gate = extra || attached;
    const body = gate ? plain.slice(gate.length) : plain;
    const chained = ATTACH_CHAIN.exec(body);
    const previous = result.after[result.after.length - 1];
    // "Discard a card from your hand. If you do, draw 3 cards." runs only when the hand paid.
    const handChain =
      Boolean(chained) && IF_YOU_DO.test(body) && (HAND_COST_TYPES.has(previous?.type) || previous?.type === 'atkDiscardOppHand');
    // Chomper: the opponent's hand card discarded by the ability is the cost the next step reads.
    if (handChain && previous?.type === 'atkDiscardOppHand') previous.paysCost = true;
    // "Search your deck for a card that evolves from 1 of your Pokémon and put it onto that
    // Pokémon. If you do, put 1 damage counter on this Pokémon." (Spiritomb Darkness Grace):
    // the follow-up runs only when the search-evolve actually evolved (design 075 slice 10).
    const evolveChain = Boolean(chained) && IF_YOU_DO.test(body) && previous?.type === 'searchEvolve';

    // "You may <step>. If you do, <step>." (Palkia Pearl Blast): the optional step becomes the
    // cost the executor checks; a declined or skipped cost ends the effect.
    const optionalChain =
      Boolean(chained) && IF_YOU_DO.test(body) && !handChain && !isAttachStep(previous) && previous?.optional;
    if (optionalChain) previous.cost = true;
    // Golisopod ex Swing and Skedaddle: "Discard an Energy from this Pokémon. If you do, switch
    // it …" runs only when the printed discard moved an Energy (requiresEnergyDiscard).
    const discardChain =
      Boolean(chained) && IF_YOU_DO.test(body) && ENERGY_DISCARD_SENTENCE.test((sentences[index - 1] || '').trim());
    // Floette Swirling Petals / Donphan Rapid Spin (sm6-85, sm7-73): "Switch …. If you do, switch …"
    // — the first switch is the cost; with no Benched Pokémon to switch, nothing follows.
    const switchChain =
      Boolean(chained) && IF_YOU_DO.test(body) && !optionalChain && SWITCH_STEP_TYPES.has(previous?.type);
    if (switchChain) previous.cost = true;
    if (chained && !handChain && !isAttachStep(previous) && !optionalChain && !discardChain && !switchChain && !evolveChain) continue;
    let { rest, flags } = stripGates(chained ? body.slice(chained[0].length) : body);
    if (extra) flags.requiresExtraEnergy = extra.requirements;
    if (attached) flags.requiresAttachedEnergy = attached.energyType;
    if (handChain) flags.requiresHandCost = true;
    else if (evolveChain) flags.requiresEvolved = true;
    else if (discardChain) flags.requiresEnergyDiscard = true;
    else if (chained && !optionalChain && !switchChain) flags.requiresAttach = true;
    const templates = chained && !handChain && !optionalChain && !switchChain ? [...CHAIN_TEMPLATES, ...TEMPLATES] : TEMPLATES;
    // Ariados Spider Trap (sm7-6): a status printed after a switch of the opponent's Active lands on
    // the new Active, so it runs as a step after the switch (attack-status.mjs leaves it alone).
    const afterGust = previous?.type === 'atkGust' && /^your opponent's (?:new )?active pokémon is now (.+)$/.exec(rest);
    if (afterGust) {
      result.after.push(...conditionList(afterGust[1]).map((condition) => ({ type: 'atkApplyCondition', condition })));
      continue;
    }
    // "If <board condition>, <effect>" (Paldean Tauros Jet Headbutt: "If this Pokémon has any {F}
    // Energy attached, discard a random card from your opponent's hand"): the executor runs the
    // effect only when the condition holds (attack-conditions.mjs reads it).
    const boardGate = !templates.some(([re]) => re.test(rest)) && splitBoardGate(rest, templates);
    if (boardGate) {
      rest = boardGate[2];
      flags = { ...flags, boardCondition: boardGate[1] };
    }
    for (const [re, build] of templates) {
      const m = re.exec(rest);
      if (!m) continue;
      const step = build(m, rest, { wrOrder, fullText: normalized, forAbility });
      if (!step) break;
      // One sentence, several steps (Scizor V Hack Off: a Tool and a Special Energy).
      if (Array.isArray(step)) {
        const { before, ...stepFlags } = flags;
        for (const { beforeDamage, ...built } of step) {
          (before || beforeDamage ? result.before : result.after).push({ ...built, ...stepFlags });
        }
        break;
      }
      if (step.type === 'atkMill' && millHandled) break;
      // Hydreigon Dark Destruction (sm4-62): "You may discard an Energy from this Pokémon. If you
      // do, <effect>." — the optional discard is the step the next sentence's cost gate reads.
      const optionalCostDiscard = flags.optional && /^if you do,/.test(sentences[index + 1]?.trim() || '');
      if (step.type === 'atkDiscardSelfEnergy' && !optionalCostDiscard && !(selfDiscardOpen && (flags.gate || flags.perHeads))) break;
      if (step.type === 'atkDiscardOwnHand' && (step.upTo || step.what) && !handScaled) break;
      const { before, ...stepFlags } = flags;
      const { beforeDamage, ...built } = step;
      (before || beforeDamage ? result.before : result.after).push({ ...built, ...stepFlags });
      break;
    }
  }

  // Malamar V Drag Off: "This attack does 30 damage to the new Active Pokémon" — the switch
  // happens before the damage.
  if (/damage to the new (?:active|defending) pokémon/.test(normalized)) {
    const gusts = result.after.filter((step) => step.type === 'atkGust');
    result.after = result.after.filter((step) => !gusts.includes(step));
    result.before.push(...gusts);
  }

  // "This attack does N damage for each card put in the Lost Zone in this way": the Lost
  // Zone step is the cost the damage counts, so it runs before damage and is counted.
  if (/(?:for each|times the number of) (?:energy )?cards? (?:you )?put in the lost zone in this way/.test(normalized)) {
    const costs = result.after.filter((step) => step.type.startsWith('atkLostZone'));
    result.after = result.after.filter((step) => !costs.includes(step));
    result.before.push(...costs.map((step) => ({ ...step, countsForDamage: true })));
  }

  // "… for each {G} Energy attached in this way" (Shaymin LV.X Seed Flare): the attach the damage
  // counts runs first and is recorded.
  if (/for each [^.]*energy(?: cards?)? attached in this way/.test(normalized)) {
    const counted = result.after.filter((step) => step.type === 'atkAttach');
    result.after = result.after.filter((step) => !counted.includes(step));
    result.before.push(...counted.map((step) => ({ ...step, countsForDamage: true })));
  }

  // Mewtwo & Thanos-GX Titan Crush (user's scan): "Draw 1 card. If it is a {D} Energy, this attack does
  // 100 more damage." The draw runs first; the reducer reads the drawn card (attack-conditions.mjs).
  if (/draw (?:a|1) card\. if (?:it|that card) is /.test(normalized)) {
    const drawn = result.after.filter((step) => step.type === 'atkDraw' && !step.side);
    result.after = result.after.filter((step) => !drawn.includes(step));
    result.before.push(...drawn.map((step) => ({ ...step, countsForDamage: true })));
  }

  // "Discard the top card of your deck. If that card is a {R} Energy card, this attack does 90
  // more damage" (Torkoal V) / "If you discarded a Pokémon Tool in this way" (Dracovish V): the
  // damage reads what the discard found, so the discard runs first and is recorded.
  if (/if (?:that card|the discarded card) is |if you discard(?:ed)? an? [^,]+ in this way, this attack does/.test(normalized)) {
    const reads = (step) => step.type === 'atkMill' || step.type === 'atkDiscardOppTools';
    const moved = result.after.filter(reads);
    result.after = result.after.filter((step) => !reads(step));
    result.before = [...result.before, ...moved].map((step) => (reads(step) ? { ...step, countsForDamage: true } : step));
  }

  // A hand cost the attack cannot be used without ("(If you can't discard a card from your hand,
  // this attack does nothing.)") pays before damage, and the legality gate refuses the attack
  // without the cards (D114). A discard the damage counts ("If you do, this attack does 70 more
  // damage") also runs first, and the reducer counts it.
  const handCost = /if you (?:can't|don't)[^.]*this attack does nothing/.test(normalizeAttackText(text, selfName));
  if (handCost || handScaled) {
    const costs = result.after.filter((step) => HAND_COST_TYPES.has(step.type));
    result.after = result.after.filter((step) => !costs.includes(step));
    result.before.push(...costs.map((step) => (handScaled ? { ...step, countsForDamage: true } : step)));
  }
  // Overflowing Wishes / Mud Stock search the deck once per Benched Pokémon themselves.
  if ([...result.before, ...result.after].some((step) => step.type === 'atkAttachEachBench' && step.source === 'deck')) {
    result.handlesSearch = true;
  }
  return result;
}
