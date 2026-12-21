/**
 * @file Special-Condition clauses an attack prints (design 036 A2).
 *
 * The reducer used to resolve statuses through `classifyAttackEffect`'s family plus a
 * coin-gate guard that bailed out when BOTH an "If heads" and an "If tails" status clause
 * existed — so the 73 dual-branch attacks applied neither branch. This module reads the
 * printed clauses directly:
 *
 *   parseAttackStatusBranches(text, { selfName }) → [{ when, target, statuses }]
 *   statusesFromBranches(branches, { coin, headsCount, flips }) → { defenderConditions, attackerConditions }
 *
 * `when` is 'always', 'heads', 'tails', { firstFlip:'heads'|'tails' }, { headsAtLeast:n },
 * { headsExactly:n }, { tailsAtLeast:n }, { allHeads:true } or { condition } (a printed board
 * condition from attack-conditions, evaluated by the caller's `conditionMet`). Threshold chains
 * ("if 1 / if 2 / if all of them are heads") are exclusive: only the highest matching
 * clause's statuses apply, so a 2-heads flip does not also apply the 1-head status.
 *
 * The target comes from the status clause's own subject: "your opponent's Active Pokémon"
 * (the defender) unless the clause says "this Pokémon" (the attacker, after the parser folds
 * the attacker's own name into it); a clause naming both applies to both. A conditional
 * sentence that does not match one of the known coin/threshold gates applies NOTHING —
 * "if …" wordings this parser cannot evaluate must not leak in as unconditional statuses.
 *
 * Unknown wording returns [] (the legacy family detection still covers a bare "… is Poisoned"
 * defender wording). Pure: no state, no randomness.
 */

import { normalizeAttackText } from './attack-steps.mjs';
import { classifyAttackEffect } from './attack-effects.mjs';
import { parseConditionClause } from './attack-conditions.mjs';
import { optionalCostBonusClause } from './optional-cost-bonus.mjs';

const STATUS_WORDS = {
  asleep: 'Asleep',
  paralyzed: 'Paralyzed',
  poisoned: 'Poisoned',
  burned: 'Burned',
  confused: 'Confused',
};
const STATUS_RE = Object.keys(STATUS_WORDS).join('|');
const VERB_STATUS = {
  paralyze: 'Paralyzed',
  poison: 'Poisoned',
  burn: 'Burned',
  confuse: 'Confused',
};

const properStatus = (word) => STATUS_WORDS[String(word || '').toLowerCase()] || null;

// Leading coin/threshold gate of a status sentence. Order matters: the specific wordings must
// come before the bare "if N of them is heads" form. Anything starting with "if " that no gate
// matches is skipped, never treated as unconditional.
const GATES = [
  [/^if heads?,?\s+/, () => 'heads'],
  [/^if tails,?\s+/, () => 'tails'],
  [/^if (?:the )?first flip is tails,?\s+/, () => ({ firstFlip: 'tails' })],
  [/^if (?:the )?first coin is (heads|tails),?\s+/, (m) => ({ firstFlip: m[1] })],
  [/^if all (?:of them )?are heads,?\s+/, () => ({ allHeads: true })],
  [/^if at least (\d+) of them are heads,?\s+/, (m) => ({ headsAtLeast: Number(m[1]) })],
  [/^if (\d+) or more (?:of them )?(?:are|is) heads,?\s+/, (m) => ({ headsAtLeast: Number(m[1]) })],
  [/^if you get (\d+) or more heads,?\s+/, (m) => ({ headsAtLeast: Number(m[1]) })],
  [/^if all \d+ are heads,?\s+/, () => ({ allHeads: true })],
  [/^if you get at least (\d+) heads,?\s+/, (m) => ({ headsAtLeast: Number(m[1]) })],
  [/^if exactly (\d+) (?:of them )?(?:is|are) heads,?\s+/, (m) => ({ headsExactly: Number(m[1]) })],
  [/^if either (?:coin|of the coins) is heads,?\s+/, () => ({ headsAtLeast: 1 })],
  [/^if (\d+) is heads,?\s+/, (m) => ({ headsExactly: Number(m[1]) })],
  [/^if any of them (?:is|are) heads,?\s+/, () => ({ headsAtLeast: 1 })],
  [/^if (?:either|1 or both) of them (?:is|are) heads,?\s+/, () => ({ headsAtLeast: 1 })],
  [/^if both (?:of them )?are heads,?\s+/, () => ({ headsAtLeast: 2 })],
  [/^if (?:either|1 or both) of them (?:is|are) tails,?\s+/, () => ({ tailsAtLeast: 1 })],
  [/^if both (?:of them )?are tails,?\s+/, () => ({ tailsAtLeast: 2 })],
  [/^if only (\d+) (?:of them )?(?:is|are) heads,?\s+/, (m) => ({ headsExactly: Number(m[1]) })],
  [/^if (\d+) of them (?:is|are) heads,?\s+/, (m) => ({ headsExactly: Number(m[1]) })],
];

/** The gate at the start of a sentence, or null. */
function sentenceGate(sentence) {
  for (const [re, build] of GATES) {
    const m = re.exec(sentence);
    if (m) return { when: build(m), length: m[0].length };
  }
  return null;
}

// Kyogre ex Water Pulse (customhb-546, set.json record) prints "your opponent's Pokémon is now
// Confused": the Defending Pokémon, like the Active wording.
const SUBJECT = `(?:this pokémon|your opponent's active pokémon|your opponent's pokémon)`;
// One or more status nouns joined by "and" / "or" / commas ("Burned, Paralyzed, and Poisoned").
const STATUS_LIST = `(?:'?(?:${STATUS_RE})'?)(?:\\s*(?:,\\s*(?:and|or)?\\s*|and\\s+|or\\s+)'?(?:${STATUS_RE})'?)*`;
const BOTH_RE = new RegExp(`both (${SUBJECT}) and (${SUBJECT}) (?:is|are) (?:now|also) (${STATUS_LIST})`);
const NOW_RE = new RegExp(`(${SUBJECT}) (?:is|are) (?:now|also) (${STATUS_LIST})`);
// customhb Hattrem Serenity: "This Pokémon and your opponent's Active Pokémon are both Asleep."
const ARE_BOTH_RE = new RegExp(`(${SUBJECT}) and (${SUBJECT}) are both (${STATUS_LIST})`);
const BOTH_ACTIVE_RE = new RegExp(`both active pokémon are now (${STATUS_LIST})`);
// "If your opponent's Active Pokémon is Confused, it is now Paralyzed": inside a conditional
// sentence the pronoun is the Pokémon the condition names, which in print is always the defender.
const PRONOUN_RE = new RegExp(`^(?:it|that pokémon) is now (${STATUS_LIST})`);
const PUT_RE = new RegExp(`put (${SUBJECT}) to sleep`);
const VERB_RE = new RegExp(`\\b(paralyze|poison|burn|confuse) (${SUBJECT})`);

const statusList = (text) => [
  ...new Set((String(text || '').match(new RegExp(STATUS_RE, 'g')) || []).map(properStatus).filter(Boolean)),
];
const targetOf = (subject) => (/this pokémon/.test(subject) ? 'attacker' : 'defender');

/**
 * The status application inside a sentence: `{ target, statuses }`, or null when the
 * sentence does not apply one (conditions like "is still asleep" are not applications).
 */
function statusesIn(sentence, { conditional = false } = {}) {
  const text = String(sentence || '');
  const both = BOTH_RE.exec(text);
  if (both) {
    const statuses = statusList(both[3]);
    if (statuses.length > 0) return { target: 'both', statuses };
  }
  const areBoth = ARE_BOTH_RE.exec(text);
  if (areBoth) {
    const statuses = statusList(areBoth[3]);
    if (statuses.length > 0) return { target: 'both', statuses };
  }
  const bothActive = BOTH_ACTIVE_RE.exec(text);
  if (bothActive) return { target: 'both', statuses: statusList(bothActive[1]) };
  const pronoun = conditional ? PRONOUN_RE.exec(text) : null;
  if (pronoun) return { target: 'defender', statuses: statusList(pronoun[1]) };
  const now = NOW_RE.exec(text);
  if (now) {
    const statuses = statusList(now[2]);
    if (statuses.length > 0) return { target: targetOf(now[1]), statuses };
  }
  const put = PUT_RE.exec(text);
  if (put) return { target: targetOf(put[1]), statuses: ['Asleep'] };
  const verb = VERB_RE.exec(text);
  if (verb) return { target: targetOf(verb[2]), statuses: [VERB_STATUS[verb[1]]] };
  return null;
}

// The legacy family detection, kept as a fallback for bare wordings the clause patterns above
// do not read ("Your opponent's Active Pokémon is Poisoned.").
function legacyBranches(normalized) {
  const familyStatus = {
    'status-asleep': 'Asleep',
    'status-paralyzed': 'Paralyzed',
    'status-poisoned': 'Poisoned',
    'status-burned': 'Burned',
    'status-confused': 'Confused',
  }[classifyAttackEffect({ text: normalized, damage: 0 })];
  return familyStatus
    ? [{ when: 'always', target: 'defender', statuses: [familyStatus] }]
    : [];
}

// "If <board condition>, [this attack does N more damage, and] <status clause>" (design 036
// A10): a branch whose `when` is `{ condition }`, the attack-conditions descriptor that holds
// when the printed clause is true. Null when the clause or the status is not read.
function conditionBranch(sentence) {
  const lead = /^if ([^,]+),\s*(.+)$/.exec(sentence);
  if (!lead) return null;
  const condition = parseConditionClause(lead[1]);
  if (!condition) return null;
  const application = statusesIn(lead[2], { conditional: true });
  if (!application || application.statuses.length === 0) return null;
  return { when: { condition }, target: application.target, statuses: application.statuses };
}

/**
 * @param {string} text Printed attack effect text
 * @param {{ selfName?: string }} [options] The attacker's printed name
 * @returns {Array<{when: string|object, target: 'defender'|'attacker'|'both', statuses: string[]}>}
 */
export function parseAttackStatusBranches(text, { selfName = '' } = {}) {
  // "The new Active/Defending Pokémon is now …" belongs to the switch step (atkApplyCondition
  // `requiresSwitch`), never to the Pokémon Active when the attack began (compendium 366, 498).
  const normalized = normalizeAttackText(text, selfName).replace(
    /(?:^|\s)the new (?:defending|active) pokémon is now [^.]*\./g,
    ''
  );
  if (!normalized) return [];
  // An "If you do" the reducer offers and settles (Flash Ray's self-counters cost) is gated on the
  // payment, unlike the always-paid "you may" steps below.
  const paidClause = optionalCostBonusClause(text, selfName);
  const paidGated = new Set(paidClause?.consumed || []);
  const branches = [];
  let sawConditional = false;
  let previousWasOptionalCost = false;
  let afterOpponentSwitch = false;
  for (const raw of normalized.split(/(?<=\.)\s+/)) {
    const sentence = raw.trim().replace(/\.$/, '');
    if (!sentence) continue;
    if (paidClause?.paidStatus && paidGated.has(sentence)) {
      branches.push({
        when: { condition: { kind: 'optionalCostPaid', negated: false } },
        target: 'defender',
        statuses: [paidClause.paidStatus],
      });
      continue;
    }
    // Magcargo Lava Plume: "You may discard the top card of your deck. If you do, the
    // Defending Pokémon is now Burned." — the engine always pays optional "you may" costs
    // (attack-steps.mjs's `optional` executors), so "if you do" after one is unconditional.
    const doChain = previousWasOptionalCost && /^if you do,\s*/.test(sentence) && !paidGated.has(sentence);
    previousWasOptionalCost = /^you may\b/.test(sentence);
    if (doChain) {
      const body = sentence.replace(/^if you do,\s*/, '');
      const application = statusesIn(body);
      if (application) {
        branches.push({ when: 'always', target: application.target, statuses: application.statuses });
        continue;
      }
    }
    // A status after a switch of the opponent's Active (Ariados Spider Trap) is attack-steps.mjs's
    // atkApplyCondition step, run after the switch on the new Active Pokémon.
    if (afterOpponentSwitch && /^your opponent's active pokémon is now /.test(sentence)) continue;
    afterOpponentSwitch = /\bswitch\b[^.]*\byour opponent's (?:benched|active) pokémon\b/.test(sentence);
    const gate = sentenceGate(sentence);
    if (!gate && /^if\b/.test(sentence)) {
      const condition = conditionBranch(sentence);
      if (condition) branches.push(condition);
      // A conditional wording this parser cannot evaluate: apply nothing rather than
      // everything (the condition may be a damage gate, a discard chain or a prize count).
      else sawConditional = true;
      continue;
    }
    const body = gate ? sentence.slice(gate.length).trim() : sentence;
    const application = statusesIn(body);
    if (!application) continue;
    branches.push({
      when: gate ? gate.when : 'always',
      target: application.target,
      statuses: application.statuses,
    });
  }
  if (branches.length > 0) return branches;
  // "This Pokémon can't become Asleep, Confused, Paralyzed, or Poisoned" names statuses it
  // blocks (a statusImmunity marker), not ones it applies.
  const applied = normalized.replace(/can't (?:be|become) (?:asleep|burned|confused|paralyzed|poisoned)[^.]*/g, '');
  return sawConditional ? [] : legacyBranches(applied);
}

// `firstFlip` is a one-off condition, not a rung on the heads-count ladder.
const isThreshold = (when) =>
  typeof when === 'object' && when !== null && when.firstFlip == null && when.condition == null;
const rankOf = (when) => {
  if (when.allHeads) return Infinity;
  if (when.headsExactly != null) return when.headsExactly;
  if (when.headsAtLeast != null) return when.headsAtLeast;
  if (when.tailsAtLeast != null) return when.tailsAtLeast;
  return 0;
};

/**
 * @param {Array} branches From `parseAttackStatusBranches`
 * @param {{ coin?: 'heads'|'tails'|null, headsCount?: number, flips?: string[],
 *   conditionMet?: (condition: object) => boolean }} flip `conditionMet` evaluates a
 *   `{ condition }` branch; without it those branches never apply.
 * @returns {{ defenderConditions: string[], attackerConditions: string[] }}
 */
export function statusesFromBranches(
  branches,
  { coin = null, headsCount = 0, flips = [], conditionMet = () => false } = {}
) {
  const defender = new Set();
  const attacker = new Set();
  const heads = Number(headsCount) || 0;
  const flipList = Array.isArray(flips) ? flips : [];
  const tailsCount = flipList.filter((face) => face === 'tails').length;

  const applies = (when) => {
    if (when === 'heads') return coin === 'heads' || heads >= 1;
    if (when === 'tails') return coin === 'tails' || tailsCount >= 1;
    if (when.condition) return conditionMet(when.condition) === true;
    if (when.firstFlip) return flipList[0] === when.firstFlip;
    if (when.allHeads) return flipList.length > 0 && heads === flipList.length;
    if (when.headsExactly != null) return heads === when.headsExactly;
    if (when.headsAtLeast != null) return heads >= when.headsAtLeast;
    if (when.tailsAtLeast != null) return tailsCount >= when.tailsAtLeast;
    return false;
  };

  const apply = (branch) => {
    const targets =
      branch.target === 'both' ? [defender, attacker] : [branch.target === 'attacker' ? attacker : defender];
    for (const set of targets) {
      for (const status of branch.statuses) set.add(status);
    }
  };

  const always = branches.filter((branch) => branch.when === 'always');
  const gated = branches.filter((branch) => branch.when !== 'always');
  for (const branch of always) apply(branch);

  for (const branch of gated.filter((branch) => !isThreshold(branch.when))) {
    if (applies(branch.when)) apply(branch);
  }
  // A threshold chain is a ladder: only the highest matching clause's statuses apply.
  const matching = gated
    .filter((branch) => isThreshold(branch.when) && applies(branch.when))
    .sort((a, b) => rankOf(b.when) - rankOf(a.when));
  if (matching.length > 0) apply(matching[0]);

  return { defenderConditions: [...defender], attackerConditions: [...attacker] };
}

// The printed wordings of a stronger Poison, every era (corpus rows in poison-counters.test):
//   SV/SWSH  "During Pokémon Checkup, put|place N damage counters on that Pokémon instead of 1."
//   XY–BW    "Put N damage counters instead of 1 on that|the Defending Pokémon between turns."
//   WotC/EX  "Your opponent now puts N damage counters on it instead of 1 …"
const POISON_COUNTERS =
  /\b(?:put|place)s? (\d+) damage counters? (?:on (?:that|the defending|this) pok[eé]mon |on it )?instead of 1\b/;
// WotC Toxic: "It now takes 20 Poison damage instead of 10 after each player's turn."
const POISON_DAMAGE = /\btakes (\d+)0 poison damage instead of 10\b/;
// Nasty Goo Mix-GX: "If this Pokémon has at least 4 extra Energy attached to it (…), put 15 …".
const POISON_EXTRA_ENERGY =
  /\bif this pok[eé]mon has at least (\d+) extra (?:\{([a-z])\} )?energy attached to it[^,]*, (?:put|place)s? \d+ damage counters? /;

/**
 * The Poison an attack applies that deals more than 1 damage counter each Checkup: `{ counters,
 * requiresExtraEnergy }` (the requirement null unless printed as a gate), or null.
 */
export function poisonCheckupClause(text) {
  const t = String(text || '')
    .toLowerCase()
    .replace(/[’‘]/g, "'");
  const counters = POISON_COUNTERS.exec(t)?.[1] ?? POISON_DAMAGE.exec(t)?.[1];
  if (counters == null) return null;
  const gate = POISON_EXTRA_ENERGY.exec(t);
  return {
    counters: Number(counters),
    requiresExtraEnergy: gate ? { count: Number(gate[1]), energyType: gate[2] ? gate[2].toUpperCase() : null } : null,
  };
}

/** The counter count the Poison an attack applies deals each Checkup, or null (gate ignored). */
export function poisonCheckupCounters(text) {
  return poisonCheckupClause(text)?.counters ?? null;
}

/**
 * customhb Centiskorch V Skorchin Time: "Your opponent's Active Pokémon is now Burned. During
 * Pokémon Checkup, put 4 damage counters on that Pokémon." — the Burn it just applied deals that
 * many counters each Checkup instead of 2. Poison's "instead of 1" wording is poisonCheckupCounters'.
 */
export function burnCheckupCounters(text) {
  // customhb Charizard VMAX G-Max Wildfire: "put 2 additional damage counters on them" adds to the Burn's own 2.
  const extra = /during pok[eé]mon checkup, put (\d+) additional damage counters? on (?:that pok[eé]mon|them|it)\b/i.exec(
    String(text || '')
  );
  if (extra) return 2 + Number(extra[1]);
  const m = /during pok[eé]mon checkup, put (\d+) damage counters? on that pok[eé]mon(?: instead of 2)?(?!\s+instead of 1)/i.exec(
    String(text || '')
  );
  if (m) return Number(m[1]);
  // customhb Coalossal VMAX G-Max Volcalith: "Put 4 damage counters on that Pokémon instead of 2 during
  // Pokémon Checkup." The "instead of 2" names the Burn; "instead of 1" (Poison) never matches.
  const reversed = /put (\d+) damage counters? on that pok[eé]mon instead of 2 during pok[eé]mon checkup/i.exec(
    String(text || '')
  );
  return reversed ? Number(reversed[1]) : null;
}
