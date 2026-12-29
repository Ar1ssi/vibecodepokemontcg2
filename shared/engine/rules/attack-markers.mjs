/**
 * @file Timed attack effects on in-play Pokémon (design 031).
 *
 * An attack that changes how later damage works ("During your opponent's next turn, this
 * Pokémon has no Weakness") leaves a marker on the root card: `card.attackMarkers =
 * [{ kind, untilTurn, topId, sourceAttack, ...params }]`. A marker counts only while its
 * Pokémon is Active, its turn window is open, and the Pokémon has not evolved since
 * (`topId` is the top card when the marker landed). Retreat, switch and Knock Out clear them.
 * Also reads the immunity wording ("This attack's damage isn't affected by ...").
 * Pure: no state beyond the card passed in, no randomness.
 */

import { isRoot, topPokemonCard } from '../pokemon-in-play.mjs';
import { isExCard, isGxCard, isRuleBoxPokemon, isTagTeamCard, isVCard, isVmaxCard } from './card-classify.mjs';
import { attackerTypes, cardHasAbility, isEvolutionCard, TYPE_LETTER } from './tool-combat.mjs';

/**
 * @param {object} card In-play root card
 * @param {object} marker `{ kind, untilTurn, topId?, sourceAttack?, ...params }`
 */
export function addAttackMarker(card, marker) {
  if (!card || !marker?.kind) return;
  card.attackMarkers = [...(card.attackMarkers || []), marker];
}

export function clearAttackMarkers(card) {
  if (card) delete card.attackMarkers;
}

/**
 * Retreating or switching ends an attack's timed effects on the Pokémon, but not a shield a
 * Trainer put on it ("Choose 1 of your Pokémon in play. During your opponent's next turn, …"):
 * those carry `persistent` and last their printed window wherever the Pokémon stands.
 */
export function clearMovementMarkers(card) {
  if (!card?.attackMarkers) return;
  const kept = card.attackMarkers.filter((marker) => marker.persistent);
  if (kept.length > 0) card.attackMarkers = kept;
  else delete card.attackMarkers;
}

/**
 * Markers still in force on an Active Pokémon. The caller checks the card is Active.
 * @param {object} card In-play root card
 * @param {{ turnNumber: number, zoneCards?: object[], sourceZoneCards?: object[] }} options
 *   `zoneCards` holds the stack; `sourceZoneCards` is the other player's Active Spot, which a
 *   presence-scoped marker (`sourceId`) needs its source in
 * @returns {object[]}
 */
export function liveAttackMarkers(card, { turnNumber, zoneCards = [], sourceZoneCards = [] } = {}) {
  const markers = card?.attackMarkers;
  if (!Array.isArray(markers) || markers.length === 0) return [];
  const topId = topPokemonCard(zoneCards, card)?.instanceId;
  return markers.filter(
    (marker) =>
      marker.untilTurn >= turnNumber &&
      (marker.fromTurn == null || marker.fromTurn <= turnNumber) &&
      (marker.topId == null || marker.topId === topId) &&
      sourceStillActive(marker, sourceZoneCards)
  );
}

/**
 * Leer "can't attack Cyndaquil … (Benching or evolving either Pokémon ends this effect)", Mean
 * Look "as long as Murkrow remains your Active Pokémon": the marker holds only while the
 * Pokémon that set it is still that Active Pokémon, unevolved.
 */
function sourceStillActive(marker, sourceZoneCards) {
  if (marker.sourceId == null) return true;
  const source = sourceZoneCards.find((c) => c.instanceId === marker.sourceId && isRoot(c));
  if (!source) return false;
  return marker.sourceTopId == null || topPokemonCard(sourceZoneCards, source)?.instanceId === marker.sourceTopId;
}

export function hasMarker(markers, kind) {
  return (markers || []).some((marker) => marker.kind === kind);
}

/** Does a statusImmunity marker stop `condition` ("Poisoned", …) landing? */
export function markersBlockCondition(markers, condition) {
  const wanted = String(condition || '').toLowerCase();
  return (markers || []).some(
    (marker) =>
      marker.kind === 'statusImmunity' &&
      (marker.conditions == null || marker.conditions.some((c) => c.toLowerCase() === wanted))
  );
}

/** A `healLock` marker in force on `card` (an in-play root) at `turnNumber`. */
export function healLocked(card, turnNumber) {
  return (card?.attackMarkers || []).some(
    (marker) =>
      marker.kind === 'healLock' &&
      marker.untilTurn >= turnNumber &&
      (marker.fromTurn == null || marker.fromTurn <= turnNumber)
  );
}

/**
 * Does an `effectPrevent` marker ("prevent all effects of attacks … done to this Pokémon")
 * stop an attack's effects from `attacker` (its top card) landing on the marked Pokémon?
 */
export function markersPreventEffects(markers, attacker) {
  return (markers || []).some((marker) => marker.kind === 'effectPrevent' && attackerMatchesFilter(marker.filter, attacker));
}

function stageOf(card) {
  const labels = [card?.stage, ...(card?.subtypes || [])].map((s) => String(s || '').toLowerCase());
  if (labels.includes('stage 2')) return 2;
  if (labels.includes('stage 1')) return 1;
  return isEvolutionCard(card) ? 1 : 0;
}

const FILTER_KINDS = {
  basic: (card) => !isEvolutionCard(card),
  evolution: (card) => isEvolutionCard(card),
  stage1: (card) => stageOf(card) === 1,
  stage2: (card) => stageOf(card) === 2,
  vmax: (card) => isVmaxCard(card),
  gx: (card) => isGxCard(card),
  // Modern lowercase "ex" and "V" (Fantina: "from your opponent's Pokémon ex").
  ex: (card) => isExCard(card),
  v: (card) => isVCard(card),
  // Uppercase "-EX" only: the old Pokémon-EX, not the modern lowercase "ex".
  EX: (card) => /-EX$/.test(String(card?.name || '')),
  // "Pokémon-ex" of the EX era (Deoxys ex): normalized text cannot tell it from "Pokémon-EX".
  exEra: (card) => / ex$/.test(String(card?.name || '')),
  tagTeam: (card) => isTagTeamCard(card),
  ruleBox: (card) => isRuleBoxPokemon(card),
  ability: (card) => cardHasAbility(card),
};

/**
 * Does the attacking Pokémon fall under a marker's "attacks from …" filter?
 * @param {object|null} filter `{ any: string[], types?: string[], excludeTypes?: string[], exceptName? }`
 * @param {object} attacker Attacker as its top card
 * @returns {boolean} true for a missing filter
 */
export function attackerMatchesFilter(filter, attacker) {
  if (!filter) return true;
  if (!attacker) return false;
  const types = attackerTypes(attacker);
  if (filter.any?.length && !filter.any.some((kind) => FILTER_KINDS[kind]?.(attacker))) return false;
  if (filter.types?.length && !filter.types.some((t) => types.includes(t))) return false;
  if (filter.excludeTypes?.some((t) => types.includes(t))) return false;
  if (filter.exceptName && String(attacker.name || '').toLowerCase() === filter.exceptName) return false;
  // `attackEnergyCount` is stamped by reduce.mjs when the attack resolves; unknown never matches.
  if (filter.maxEnergy != null && !((attacker.attackEnergyCount ?? Infinity) <= filter.maxEnergy)) return false;
  return true;
}

export const SELF_NAME = '@self';

const FILTER_PHRASES = [
  [/^basic pokémon$/, () => ({ any: ['basic'] })],
  [/^basic non-\{([a-z])\} pokémon$/, (m) => ({ any: ['basic'], excludeTypes: [TYPE_LETTER[m[1]]] })],
  [/^pokémon vmax$/, () => ({ any: ['vmax'] })],
  [/^pokémon-gx and pokémon-ex$/, () => ({ any: ['gx', 'EX'] })],
  [/^pokémon-ex$/, () => ({ any: ['EX'] })],
  [/^pokémon-ex-era$/, () => ({ any: ['exEra'] })],
  // Zygarde-GX Verdict-GX (customhb): "attacks from Rule Box Pokémon".
  [/^(?:rule box pokémon|pokémon with a rule box)$/, () => ({ any: ['ruleBox'] })],
  [/^tag team pokémon$/, () => ({ any: ['tagTeam'] })],
  [/^evolution pokémon$/, () => ({ any: ['evolution'] })],
  [/^stage 1 or stage 2 pokémon$/, () => ({ any: ['stage1', 'stage2'] })],
  [/^stage 2 evolved pokémon$/, () => ({ any: ['stage2'] })],
  [/^\{([a-z])\} pokémon$/, (m) => ({ types: [TYPE_LETTER[m[1]]] })],
  // Dusknoir Night Spin: "by your opponent's Pokémon that has 2 or less Energy attached to it".
  [/^pokémon that has (\d+) or less energy attached to it$/, (m) => ({ maxEnergy: Number(m[1]) })],
  // "except any Simisage": the parser has already turned the attacker's own name into
  // "this pokémon"; the handler swaps SELF_NAME for the attacker's printed name.
  [
    /^pokémon that have an ability(?:, except any (.+))?$/,
    (m) => ({ any: ['ability'], ...(m[1] ? { exceptName: m[1] === 'this pokémon' ? SELF_NAME : m[1] } : {}) }),
  ],
];

/**
 * @param {string|undefined} phrase The "attacks from …" tail, or undefined for all attacks
 * @returns {object|null|undefined} null = no filter, undefined = unknown wording (no step)
 */
function parseAttackerFilter(phrase) {
  if (!phrase) return null;
  const tail = phrase.replace(/^your opponent's /, '');
  for (const [re, build] of FILTER_PHRASES) {
    const m = re.exec(tail);
    if (m) return build(m);
  }
  return undefined;
}

const REMINDER_ONLY = /\(don't apply weakness and resistance for benched pokémon\.?\)/g;

/**
 * Immunity wording on an attack's own damage.
 * @param {string} text Printed attack effect text
 * @returns {{ ignoreWeakness: boolean, ignoreResistance: boolean, ignoreDefenderEffects: boolean }|null}
 */
export function parseDamageImmunity(text) {
  const lower = String(text || '')
    .replace(/[’‘]/g, "'")
    .toLowerCase()
    .replace(/pokemon/g, 'pokémon')
    .replace(REMINDER_ONLY, '');
  const clauses = [
    // customhb Mega Greninja ex Water Shuriken: "This attack is not affected by Resistance."
    ...lower.matchAll(/(?:damage|this attack) (?:isn't|is not) affected by ([^.]*)/g),
    ...lower.matchAll(/don't apply ([^.]*)/g),
    // Dawn Wings / Dusk Mane Necrozma-GX (customhb): "This attack ignores all Abilities in play and Resistance."
    ...lower.matchAll(/this attack ignores ([^.]*)/g),
  ].map((m) => m[1]);
  // Tyranitar-GX Beatdown GX (customhb): every protection of the Defending Pokémon is skipped. Tapu Lele GX
  // Tapu's Wrath GX (customhb-1232) prints "This attack's damage bypasses all forms of damage reduction and immunity".
  const bypassAll =
    /this attack(?:'s damage)? bypasses all forms of (?:immunity and damage reduction|damage reduction and immunity)/.test(lower);
  if (clauses.length === 0 && !bypassAll) return null;
  const immunity = {
    ignoreWeakness: clauses.some((c) => /\bweakness\b/.test(c)),
    ignoreResistance: bypassAll || clauses.some((c) => /\bresistance\b/.test(c)),
    ignoreDefenderEffects: bypassAll || clauses.some((c) => /\beffects on\b/.test(c)),
    ...(bypassAll ? { ignoreStadiumProtection: true } : {}),
    ...(clauses.some((c) => /\babilities\b/.test(c) && !/opponent's active/.test(c)) ? { ignoreAbilities: true } : {}),
    // "… Abilities … attached to your opponent's Active Pokémon" skips only the Defending Pokémon's own.
    ...(clauses.some((c) => /\babilities\b/.test(c) && /opponent's active/.test(c)) ? { ignoreDefenderAbilities: true } : {}),
    // customhb Rillaboom VMAX G-Max Drum Solo: "ignores Abilities, Resistance, and Pokémon Tools attached to your opponent's Active Pokémon."
    ...(clauses.some((c) => /\bpokémon tools?\b/.test(c)) ? { ignoreDefenderTools: true } : {}),
  };
  return Object.values(immunity).some(Boolean) ? immunity : null;
}

// ── marker templates ─────────────────────────────────────────────────────────
// Same shape as rules/attack-steps.mjs TEMPLATES: anchored on a normalized, gate-stripped
// sentence ("this pokémon" = the attacker, "your opponent's active pokémon" = the defender).
// `window`: 'opponentNextTurn' (turn + 1), 'yourNextTurn' (turn + 2), 'throughYourNextTurn'
// (now until turn + 2), 'whileActive'. The parser passes `context.wrOrder` ('before'/'after')
// from a "(before/after applying Weakness and Resistance)" note it lifted off the sentence.
// A third element rewrites the body so a condition folded into the window survives.
const WINDOW_PHRASES = [
  [/^during your opponent's next turn, (.+)$/, 'opponentNextTurn'],
  [/^at the end of your opponent's next turn, (.+)$/, 'opponentNextTurn', (body) => `at the end of the turn, ${body}`],
  [
    /^if an attack does damage to this pokémon during your opponent's next turn, (.+)$/,
    'opponentNextTurn',
    (body) => `if this pokémon is damaged by an attack, ${body}`,
  ],
  // Cubone Snivel / Chikorita Growl: "If the Defending Pokémon attacks Cubone during your
  // opponent's next turn, any damage done by the attack is reduced by 20 …".
  [
    /^if your opponent's active pokémon attacks this pokémon during your opponent's next turn, (.+)$/,
    'opponentNextTurn',
    (body) => `when it attacks this pokémon, ${body}`,
  ],
  [/^(.+) during your opponent's next turn$/, 'opponentNextTurn'],
  // Mega Lucario ex Close Combat (customhb-442, set.json record): "During your next turn, this Pokémon
  // takes 50 more damage from attacks." Attacks reach this Pokémon only on the opponent's turn, so it
  // reads as that turn (as Alcremie ex Bakery Bunker's "During your next turn" does).
  [/^during your next turn, (this pokémon takes \d+ more damage.*)$/, 'opponentNextTurn'],
  [/^during your next turn, (.+)$/, 'yourNextTurn'],
  // Galarian Zapdos ex Bulk Up: lasts while this Pokémon stays in the Active Spot
  // (stampActivePromotions in reduce/knockout.mjs ends `whileActive` markers when it leaves).
  [/^as long as this pokémon (?:remains|is) in (?:the|your) active spot, (.+)$/, 'whileActive'],
  // Marshadow Shadow Flicker: "If the Defending Pokémon is Knocked Out during your next
  // turn, take N more Prize cards." Rewrites to the clause form the marker body reads.
  [
    /^if your opponent's active pokémon is knocked out during your next turn, (.+)$/,
    'yourNextTurn',
    (body) => `if your opponent's active pokémon is knocked out, ${body}`,
  ],
  // Lucario Stance / Pupitar Hard Shell Evolution: "… until the end of your opponent's next turn".
  [/^(.+) until the end of your opponent's next turn$/, 'opponentNextTurn'],
  [/^(.+) until the end of your next turn$/, 'throughYourNextTurn'],
  [/^until the end of your next turn, (.+)$/, 'throughYourNextTurn'],
  // Older wording: "Your opponent can't attach Energy … during his or her next turn."
  [/^(.+) during their next turn$/, 'opponentNextTurn'],
];

// "poké-powers" → 'power' (the kinds attack-damage-context.mjs abilityKinds reports).
const abilityKindWord = (word) => (/power/.test(word) ? 'power' : /bod/.test(word) ? 'body' : 'ability');

// "{c}{c}" → 2
const symbolCount = (symbols) => (String(symbols).match(/\{[a-z]\}/g) || []).length;

const FROM_ATTACKS = "by attacks(?: from ((?:your opponent's )?[^,]+?(?:, except any [^,]+)?))?";

// [body regex, target, required window (null = any opponent-turn window), build(m, context) => marker | null]
const MARKER_BODIES = [
  [/^this pokémon has no weakness$/, 'self', null, () => ({ kind: 'noWeakness' })],
  [
    // Lillipup Play Nice (customhb) leaves off "from attacks".
    /^(?:this pokémon|it) takes (\d+) less damage(?: from attacks)?$/,
    'self',
    null,
    (m, { wrOrder }) => incomingReduce(m[1], undefined, wrOrder),
  ],
  [
    new RegExp(
      `^(?:prevent all effects of an attack, and )?any damage done to this pokémon ${FROM_ATTACKS} (?:is|in) reduced by (\\d+)$`
    ),
    'self',
    null,
    (m, { wrOrder }) => incomingReduce(m[2], m[1], wrOrder),
  ],
  [
    new RegExp(`^prevent all damage done to this pokémon ${FROM_ATTACKS}$`),
    'self',
    null,
    (m) => incomingPrevent(m[1]),
  ],
  // Jirachi-GX Star Shield-GX, Celebi ex Psychic Shield ("… by your opponent's Pokémon-ex"),
  // Aerodactyl Speed Stroke ("… by attacks from your opponent's Pokémon-ex"): damage and every
  // other effect of the attack.
  [
    new RegExp(
      `^prevent all effects(?: of (?:an attack|attacks?))?, including damage, done to this pokémon(?: (?:by (your opponent's [^,]+?)|${FROM_ATTACKS}))?$`
    ),
    'self',
    null,
    (m) => {
      const filter = parseAttackerFilter(m[1] || m[2]);
      return filter === undefined ? null : [{ kind: 'incomingPrevent', filter }, { kind: 'effectPrevent', filter }];
    },
  ],
  // Entei Protective Flame: each of the attacker's Benched Pokémon (atkAddMarker 'ownBench').
  [
    /^prevent all effects of attacks, including damage, done to your benched pokémon$/,
    'ownBench',
    null,
    () => [
      { kind: 'incomingPrevent', filter: null },
      { kind: 'effectPrevent', filter: null },
    ],
  ],
  // Lucario Stance (sm3-71): damage and every other effect.
  [
    /^prevent all effects of (?:your opponent's attacks|attacks), including damage, done to this pokémon$/,
    'self',
    null,
    () => [
      { kind: 'incomingPrevent', filter: null },
      { kind: 'effectPrevent', filter: null },
    ],
  ],
  // Pupitar Hard Shell Evolution (sm8-116).
  [/^prevent all damage done to this pokémon by your opponent's attacks$/, 'self', null, () => ({ kind: 'incomingPrevent', filter: null })],
  // Latios-EX / Slurpuff Light Pulse ("except damage"), Light Dragonite ("other than damage"),
  // Venomoth ("excluding damage"), Altaria ex Light Pulse ("attacks used by your opponent's
  // Pokémon done to this Pokémon", reminder "Damage is not an effect").
  [
    /^prevent all effects of (?:your opponent's attacks|attacks|an attack)(?: used by your opponent's pokémon)?(?:, (?:except|other than|excluding) damage,)? done to this pokémon$/,
    'self',
    null,
    () => ({ kind: 'effectPrevent', filter: null }),
  ],
  // Damage part only; "effects of attacks" stays with the effect-prevention family.
  [
    /^prevent all damage from and effects of attacks done to this pokémon$/,
    'self',
    null,
    () => ({ kind: 'incomingPrevent', filter: null }),
  ],
  [
    // Seedot Harden (sm7-11): "prevent all damage done to this Pokémon by attacks if that damage is 40 or less".
    /^(?:if this pokémon would be damaged by an attack, prevent that attack's damage done to this pokémon|prevent all damage done to this pokémon by attacks) if that damage is (\d+) or (less|more)$/,
    'self',
    null,
    // Light Jolteon [Neo Destiny 48] Pulse Guard prints "30 or more".
    (m) => ({ kind: 'incomingPrevent', filter: null, [m[2] === 'less' ? 'maxDamage' : 'minDamage']: Number(m[1]) }),
  ],
  // Chikorita / Erika's Exeggcute Deflector: "whenever Chikorita takes damage, divide that damage
  // in half (rounded down to the nearest 10)". Halves the attack's final damage.
  [/^whenever this pokémon takes damage, divide that damage in half$/, 'self', null, () => ({ kind: 'incomingHalve' })],
  // M Diancie-EX: guards the whole side while it stays Active.
  [
    /^prevent all damage done to each of your pokémon from (your opponent's pokémon-ex)$/,
    'self',
    null,
    (m) => ({ ...incomingPrevent(m[1]), scope: 'side' }),
  ],
  [
    // customhb Arcanine Growl: "their Active Pokémon's attacks do 30 less damage".
    /^(?:(?:your opponent's|their) active pokémon's attacks do|attacks used by your opponent's active pokémon do) (\d+) less damage$/,
    'opponentActive',
    null,
    (m, { wrOrder }) => outgoingReduce(m[1], wrOrder),
  ],
  [
    /^any damage done by attacks from your opponent's active pokémon is reduced by (\d+)$/,
    'opponentActive',
    null,
    (m, { wrOrder }) => outgoingReduce(m[1], wrOrder),
  ],
  // Snivel reduces all the attack's damage, Growl only the damage done to Chikorita
  // (`toSource`). Either holds only while the attacker stays the Active Pokémon it attacks.
  [
    /^when it attacks this pokémon, any damage done (by the attack|to this pokémon) is reduced by (\d+)$/,
    'opponentActive',
    null,
    (m, { wrOrder }) => ({
      ...outgoingReduce(m[2], wrOrder),
      whileSourceActive: true,
      ...(m[1] === 'to this pokémon' ? { toSource: true } : {}),
    }),
  ],
  // Galarian Zapdos ex Bulk Up: both halves of one "as long as this Pokémon remains in the Active
  // Spot" effect; the attack phase sums them while it stays Active.
  [
    /^its attacks do (\d+) more damage and it takes (\d+) less damage$/,
    'self',
    'whileActive',
    (m) => [{ kind: 'nextTurnBonus', amount: Number(m[1]), attackName: null }, incomingReduce(m[2])],
  ],
  // Hisuian Lilligant V Victory Dance (customhb-1203): Bulk Up's two halves plus the free Retreat.
  [
    /^its attacks do (\d+) more damage, it takes (\d+) less damage, and it has no retreat cost$/,
    'self',
    'whileActive',
    (m) => [{ kind: 'nextTurnBonus', amount: Number(m[1]), attackName: null }, incomingReduce(m[2]), { kind: 'freeRetreat' }],
  ],
  // customhb Rayquaza VMAX Max Wyrmwind drops the word "attack": "this Pokémon's Max Wyrmwind does 30 more damage".
  [
    /^this pokémon's (.+?)(?: attack)? does (\d+) more damage$/,
    'self',
    'yourNextTurn',
    (m) => ({ kind: 'nextTurnBonus', amount: Number(m[2]), attackName: m[1] }),
  ],
  // Metang: "During your next turn, Extra Comet Punch does 30 damage plus 30 more damage."
  [
    /^(?!this attack\b)([a-z][a-z' -]*?) does \d+ damage plus (\d+) more damage$/,
    'self',
    'yourNextTurn',
    (m) => ({ kind: 'nextTurnBonus', amount: Number(m[2]), attackName: m[1] }),
  ],
  // Vespiquen Mach Wind: read by the Retreat cost while the Pokémon is Active. The
  // possessive self name stays in place ("vespiquen's"); an apostrophe-free name excludes
  // "your opponent's active pokémon's".
  [/^(?:this pokémon|[a-z .-]+)'s retreat cost is 0$/, 'self', 'yourNextTurn', () => ({ kind: 'freeRetreat' })],
  // "Deoxys's attacks": the parser leaves a possessive self name in place.
  [
    /^(?:attacks used by this pokémon do|each of this pokémon's attacks does|[^,]+'s attacks do) (\d+) more damage(?: to your opponent's active pokémon)?$/,
    'self',
    'yourNextTurn',
    (m) => ({ kind: 'nextTurnBonus', amount: Number(m[1]), attackName: null }),
  ],
  // Design 036 A7/A8a. "Takes N more damage" / "is increased by N": computeAttackDamage adds
  // it when the attack does damage (after Weakness and Resistance unless printed before).
  [
    /^(?:this pokémon takes (\d+) more damage(?: from (?:attacks|your opponent's active pokémon))?|any damage done to this pokémon by attacks is increased by (\d+))$/,
    'self',
    null,
    (m, { wrOrder }) => incomingBonus(m[1] || m[2], wrOrder),
  ],
  [
    /^(?:your opponent's active pokémon takes (\d+) more damage from attacks|any damage done to your opponent's active pokémon by attacks is increased by (\d+))$/,
    'opponentActive',
    'yourNextTurn',
    (m, { wrOrder }) => incomingBonus(m[1] || m[2], wrOrder),
  ],
  // Armaldo Crush Claw / Dustox ex Silver Wind ("During your next turn, if an attack does damage
  // to the Defending Pokémon …, that attack does 40 more damage") and Sharpedo Crunch ("… to
  // that Pokémon until the end of your next turn"): the same incoming bonus on the defender.
  [
    /^if an attack does damage to your opponent's active pokémon, that attack does (\d+) more damage(?: to that pokémon)?$/,
    'opponentActive',
    ['yourNextTurn', 'throughYourNextTurn'],
    (m, { wrOrder }) => incomingBonus(m[1], wrOrder),
  ],
  // Zeraora ex Plasma Fists (customhb): "During your opponent's next turn, their Active Pokémon is
  // treated as a {L} type." Read by inPlayView (reduce/shared.mjs).
  [
    /^(?:their|your opponent's) active pokémon is treated as an? \{([a-z])\} (?:type|pokémon)$/,
    'opponentActive',
    null,
    (m) => {
      const type = TYPE_LETTER[m[1]];
      return type ? { kind: 'typeOverride', type: type[0].toUpperCase() + type.slice(1) } : null;
    },
  ],
  // Oranguru: only the Weakness type changes, not its amount.
  [
    // Spiritomb Ticking Terror (TCGdex swsh9-089) prints the type as a word: "is now Darkness".
    /^your opponent's active pokémon's weakness is now (?:\{([a-z])\}|(grass|fire|water|lightning|psychic|fighting|darkness|metal|fairy|dragon|colorless))$/,
    'opponentActive',
    'throughYourNextTurn',
    (m) => {
      const type = m[1] ? TYPE_LETTER[m[1]] : m[2];
      return type ? { kind: 'weaknessOverride', type } : null;
    },
  ],
  // Flapple V / Mawile: read by attackCostPayable and computeEffectiveRetreatCost.
  [
    /^(?:your opponent's active pokémon's attacks|attacks used by your opponent's active pokémon) cost ((?:\{[a-z]\})+) more(?:, and its retreat cost is ((?:\{[a-z]\})+) more)?$/,
    'opponentActive',
    null,
    (m) => [
      { kind: 'attackCostIncrease', count: symbolCount(m[1]) },
      ...(m[2] ? [{ kind: 'retreatDelta', amount: symbolCount(m[2]) }] : []),
    ],
  ],
  [
    /^your opponent's active pokémon's retreat cost is ((?:\{[a-z]\})+) more$/,
    'opponentActive',
    null,
    (m) => ({ kind: 'retreatDelta', amount: symbolCount(m[1]) }),
  ],
  // Design 036 A8b. Energy attach lock on the Defending Pokémon, read by attachCard legality.
  [
    /^(?:your opponent can't attach (?:any )?(special )?energy(?: cards)? (?:from their hand )?to (?:your opponent's|their|the) active pokémon|energy cards can't be attached from your opponent's hand to (?:your opponent's active pokémon|that pokémon))$/,
    'opponentActive',
    null,
    (m) => ({ kind: 'attachLock', ...(m[1] ? { specialOnly: true } : {}) }),
  ],
  // Dark Omastar Dark Tentacle: blocks evolving from the hand only.
  [
    /^your opponent's active pokémon can't evolve(?: except from effects of attacks or pokémon powers)?$/,
    'opponentActive',
    null,
    () => ({ kind: 'evolveLock' }),
  ],
  // Eevee Tail Wag / Rhyhorn, Cyndaquil, Totodile Leer / Giovanni's Nidoking Intimidate: "the
  // Defending Pokémon can't attack Eevee during your opponent's next turn. (Benching either
  // Pokémon ends this effect.)" Every attack is made against the Active Pokémon, so the lock
  // holds while the attacker stays that Active Pokémon (`whileSourceActive`).
  [
    /^(?:it|your opponent's active pokémon) can't attack this pokémon$/,
    'opponentActive',
    null,
    () => ({ kind: 'cantAttack', whileSourceActive: true }),
  ],
  // Normal Forme Deoxys Taunt (customhb-579): "Your opponent's Active Pokémon can't use any attacks that do no damage
  // during your opponent's next turn." An attack with printed damage stays usable (legality.mjs).
  [
    /^your opponent's active pokémon can't use any attacks that do no damage$/,
    'opponentActive',
    null,
    () => ({ kind: 'cantAttack', noDamageOnly: true }),
  ],
  // Lunala-GX Moongeist Beam: "The Defending Pokémon can't be healed during your opponent's next turn."
  [/^your opponent's active pokémon can't be healed$/, 'opponentActive', null, () => ({ kind: 'healLock' })],
  // Shiftry Seal Off: "The Defending Pokémon can't use any Poké-Powers or Poké-Bodies …";
  // Umbreon ex Black Cry: "… can't retreat or use any Poké-Powers …" (the retreat half is
  // attack-effects.mjs parseNextTurnLock's).
  [
    /^your opponent's active pokémon can't (?:retreat or )?use any (poké-powers|poké-bodies|abilities)(?: or (poké-powers|poké-bodies))?$/,
    'opponentActive',
    null,
    (m) => ({ kind: 'abilityLock', abilityKinds: [m[1], m[2]].filter(Boolean).map(abilityKindWord) }),
  ],
  // Goodra Shining Breath / Bayleef Pollen Shield. `conditions: null` blocks every one.
  [/^this pokémon can't (?:be|become) affected by (?:any special conditions|a special condition)$/, 'self', null, () => ({ kind: 'statusImmunity', conditions: null })],
  [
    /^this pokémon can't become ((?:asleep|burned|confused|paralyzed|poisoned)(?:,? (?:or )?(?:asleep|burned|confused|paralyzed|poisoned))*)$/,
    'self',
    null,
    (m) => ({
      kind: 'statusImmunity',
      conditions: m[1].match(/asleep|burned|confused|paralyzed|poisoned/g).map((c) => c[0].toUpperCase() + c.slice(1)),
    }),
  ],
  // "During your next turn, this Pokémon's X attack's base damage is N": computeAttackDamage
  // swaps the printed base for the named attack. Possessive self names stay in place.
  [
    /^(?:(?:this pokémon|[^,]+)'s )?([^,]+?)(?: attack)?'s base damage is (\d+)(?: instead of \d+)?$/,
    'self',
    'yourNextTurn',
    (m) => ({ kind: 'nextTurnBaseDamage', attackName: m[1], value: Number(m[2]) }),
  ],
  [
    /^base damage of (?:this pokémon|[^,]+)'s ([^,]+?)(?: is attack)? is (\d+) instead of \d+$/,
    'self',
    'yourNextTurn',
    (m) => ({ kind: 'nextTurnBaseDamage', attackName: m[1], value: Number(m[2]) }),
  ],
  [
    /^(?:this pokémon|[^,]+)'s ([^,]+?) attack does (\d+) damage instead of \d+$/,
    'self',
    'yourNextTurn',
    (m) => ({ kind: 'nextTurnBaseDamage', attackName: m[1], value: Number(m[2]) }),
  ],
  // Lt. Surge's Raticate [Gym Challenge 53] Focus Energy: the recoil doubles too.
  [
    /^(?:this pokémon|[^,]+)'s ([^,]+?)(?: attack)?'s base damage and damage to itself are doubled$/,
    'self',
    'yourNextTurn',
    (m) => ({ kind: 'nextTurnBaseDamage', attackName: m[1], doubled: true, selfDamageDoubled: true }),
  ],
  [
    /^(?:this pokémon|[^,]+)'s ([^,]+?)(?: attack)?'s (?:base )?damage(?: \([^)]*\))? is doubled$/,
    'self',
    'yourNextTurn',
    (m) => ({ kind: 'nextTurnBaseDamage', attackName: m[1], doubled: true }),
  ],
  // Aegislash Ticking Knock Out (sm6-49): reduce/attack-effect.mjs Knocks Out the marked Pokémon
  // when an attack damages it during the window.
  [
    /^if your opponent's active pokémon is damaged by an attack, it will be knocked out$/,
    'opponentActive',
    'yourNextTurn',
    () => ({ kind: 'koIfDamaged' }),
  ],
  // Poipole Knockout Reviver (sm6-55): handleKnockout pays no Prizes for the marked Pokémon.
  [
    /^if this pokémon is knocked out, your opponent can't take any prize cards for it$/,
    'self',
    null,
    () => ({ kind: 'noPrizesOnKo' }),
  ],
  // Alolan Geodude Rock Polish (sm2-40): the freeRetreat marker reduce/retreat.mjs reads.
  [/^this pokémon has no retreat cost$/, 'self', 'yourNextTurn', () => ({ kind: 'freeRetreat' })],
  // Galarian Slowking V Word of Ruin: resolveCheckup knocks the marked Pokémon out.
  [
    /^at the end of the turn, your opponent's active pokémon will be knocked out$/,
    'opponentActive',
    null,
    () => ({ kind: 'deferredKnockOut' }),
  ],
  // Ribombee Plentiful Pollen / Marshadow Shadow Flicker: `handleKnockout` pays the
  // marker's count when the marked Pokémon is Knocked Out inside the next-turn window.
  [
    /^if your opponent's active pokémon is knocked out, take (\d+) more prize cards?$/,
    'opponentActive',
    'yourNextTurn',
    (m) => ({ kind: 'prizeBonus', count: Number(m[1]) }),
  ],
  // Wobbuffet BREAK / Rocket's Moltres: strike back at the Pokémon that damaged this one.
  [
    /^if this pokémon is damaged by an attack, put damage counters on the attacking pokémon equal to the damage done to this pokémon$/,
    'self',
    null,
    () => ({ kind: 'retaliate', mode: 'counters' }),
  ],
  // Dracozolt VMAX Spark Trap, Turtonator-GX Shell Trap, Iron Boulder ex Repulsor Axe.
  [
    /^if this pokémon is damaged by an attack(?: \(even if (?:it|this pokémon) is knocked out\))?, (?:put|place) (\d+) damage counters on the attacking pokémon$/,
    'self',
    null,
    (m) => ({ kind: 'retaliate', mode: 'fixedCounters', count: Number(m[1]) }),
  ],
  [
    /^if this pokémon is damaged by an attack, this pokémon attacks your opponent's active pokémon for (\d+) damage$/,
    'self',
    null,
    (m) => ({ kind: 'retaliate', mode: 'attack', amount: Number(m[1]) }),
  ],
];

function incomingReduce(amount, filterPhrase, wrOrder) {
  const filter = parseAttackerFilter(filterPhrase);
  if (filter === undefined) return null;
  return { kind: 'incomingReduce', amount: Number(amount), afterWR: wrOrder !== 'before', filter };
}

function incomingPrevent(filterPhrase) {
  const filter = parseAttackerFilter(filterPhrase);
  return filter === undefined ? null : { kind: 'incomingPrevent', filter };
}

function incomingBonus(amount, wrOrder) {
  return { kind: 'incomingBonus', amount: Number(amount), afterWR: wrOrder !== 'before' };
}

function outgoingReduce(amount, wrOrder) {
  return { kind: 'outgoingReduce', amount: Number(amount), afterWR: wrOrder === 'after' };
}

function splitWindow(sentence) {
  for (const [re, window, rewrite] of WINDOW_PHRASES) {
    const m = re.exec(sentence);
    if (m) return { window, body: rewrite ? rewrite(m[1]) : m[1] };
  }
  return { window: null, body: sentence };
}

/** Whether a sentence's window satisfies its body's requirement (a window, a list, or any opponent-turn window). */
function windowFits(requiredWindow, window) {
  if (Array.isArray(requiredWindow)) return requiredWindow.includes(window);
  if (requiredWindow) return window === requiredWindow;
  // Bonuses need "during your next turn"; protections need one of the opponent-turn windows.
  return Boolean(window) && window !== 'yourNextTurn';
}

/**
 * A timed marker sentence as an `atkAddMarker` step, or null.
 * @param {string} sentence Normalized, gate-stripped sentence
 * @param {{ wrOrder?: 'before'|'after' }} [context]
 */
export function parseMarkerSentence(sentence, context = {}) {
  const { window, body } = splitWindow(sentence);
  for (const [re, target, requiredWindow, build] of MARKER_BODIES) {
    const m = re.exec(body);
    if (!m) continue;
    if (!windowFits(requiredWindow, window)) return null;
    const built = build(m, context);
    // One sentence can set two markers ("… cost {c} more, and its retreat cost is {c} more").
    const [marker, ...alsoMarkers] = Array.isArray(built) ? built : [built];
    if (!marker) return null;
    // "As long as this Pokémon remains in the Active Spot" (Bulk Up) follows the Pokémon through an
    // evolution; the "Benching or evolving ends this effect" markers do not.
    const presence = /^as long as this pokémon (?:remains|is) in (?:the|your) active spot,/.test(sentence);
    return { type: 'atkAddMarker', target, window, marker, ...(presence ? { presence: true } : {}), ...(alsoMarkers.length ? { alsoMarkers } : {}) };
  }
  return null;
}

// Same [regex, build] shape as rules/attack-steps.mjs TEMPLATES; last in that list.
export const MARKER_TEMPLATES = [
  // Giratina ex Shadow Force (customhb): both shields print no window; the attack's own "at the end
  // of your opponent's next turn" sets it, so they hold through that turn. Every attack the
  // opponent can use comes from their Active Pokémon, so the damage shield needs no attacker filter.
  [
    /^prevent all damage done to this pokémon by your opponent's active pokémon$/,
    () => ({ type: 'atkAddMarker', target: 'self', window: 'opponentNextTurn', marker: { kind: 'incomingPrevent', filter: null } }),
  ],
  // Giratina ex Shadow Force (SWSH259 print): one sentence carries both shields.
  [
    /^during your opponent's next turn, this pokémon takes no damage and isn't affected by any effects of trainer cards or abilities$/,
    () => [
      { type: 'atkAddMarker', target: 'self', window: 'opponentNextTurn', marker: { kind: 'incomingPrevent', filter: null } },
      { type: 'atkAddMarker', target: 'self', window: 'opponentNextTurn', marker: { kind: 'cardEffectImmunity' } },
    ],
  ],
  // Alolan Muk Solid Sludge (customhb-1357): prints no window; it shares the one of "takes 20 less damage"
  // (the attack's own "During your opponent's next turn"). applyRetaliation (reduce/attack-damage.mjs) poisons the attacker.
  [
    /^if this pokémon is hit by an attack from your opponent's active pokémon(?:, even if this pokémon is knocked out,|,) your opponent's active pokémon is now poisoned$/,
    () => ({
      type: 'atkAddMarker',
      target: 'self',
      window: 'opponentNextTurn',
      marker: { kind: 'retaliate', mode: 'status', condition: 'Poisoned' },
    }),
  ],
  // Dwebble Retreat (customhb-826): the sentence after "During your opponent's next turn, this
  // Pokémon takes 30 less damage" runs in the same window (reduce/attack-effect.mjs raiseAttackedSwitch).
  [
    /^if your opponent attacks this pokémon, switch this pokémon with 1 of your benched pokémon$/,
    () => ({ type: 'atkAddMarker', target: 'self', window: 'opponentNextTurn', marker: { kind: 'switchWhenAttacked' } }),
  ],
  // Nacli Bunker Down (customhb-1191): the Special Condition half is a statusImmunity marker
  // (markersBlockCondition), the Trainer / Ability half the cardEffectImmunity shield below.
  [
    /^(?:during your opponent's next turn, )?this pokémon can't be affected by special conditions, abilities or trainer cards(?: during your opponent's next turn)?$/,
    () => [
      { type: 'atkAddMarker', target: 'self', window: 'opponentNextTurn', marker: { kind: 'statusImmunity', conditions: null } },
      { type: 'atkAddMarker', target: 'self', window: 'opponentNextTurn', marker: { kind: 'cardEffectImmunity' } },
    ],
  ],
  // Read by effects/trainer-steps.mjs freezeShields, like Temporal Freeze's position shield.
  [
    /^this pokémon can't be affected by trainer cards or abilities$/,
    () => ({ type: 'atkAddMarker', target: 'self', window: 'opponentNextTurn', marker: { kind: 'cardEffectImmunity' } }),
  ],
  // customhb Salamence VMAX Max Wyrmwind (swsh3-144, set.json record customhb-1316): while the
  // Defending Pokémon stays Active, its attacks do less damage to this Pokémon (Snivel's shape).
  [
    /^as long as your opponent's active pokémon remains in the active spot, (?:it's|its|their) attacks do (\d+) less damage to your active pokémon$/,
    (m) => ({
      type: 'atkAddMarker',
      target: 'opponentActive',
      window: 'whileActive',
      presence: true,
      marker: { ...outgoingReduce(m[1], 'after'), whileSourceActive: true, toSource: true },
    }),
  ],
  [
    /^(?:during your|as long as this pokémon (?:remains|is) in (?:the|your) active spot, |at the end of your opponent's next turn|if an attack does damage to this pokémon during|if your opponent's active pokémon attacks this pokémon during your opponent's next turn, |if your opponent's active pokémon is knocked out during your next turn|until the end of your next turn, |.+ (?:during your opponent's|during their|until the end of your|until the end of your opponent's) next turn$)/,
    (m, rest, context) => parseMarkerSentence(rest, context),
  ],
  // Locks with no turn window. Ariados Spider Web / Piloswine Freeze print "(Benching or evolving
  // that Pokémon ends this effect.)": a marker clears on the Bench and tracks the top card.
  // Murkrow Mean Look adds "as long as Murkrow remains your Active Pokémon".
  [
    /^your opponent's active pokémon can't (attack|retreat)( as long as this pokémon remains your active pokémon)?$/,
    (m) => ({
      type: 'atkAddMarker',
      target: 'opponentActive',
      window: 'whileActive',
      marker: { kind: m[1] === 'attack' ? 'cantAttack' : 'cantRetreat', ...(m[2] ? { whileSourceActive: true } : {}) },
    }),
  ],
  // Mega Manectric ex Flash Ray (customhb-777, set.json record): the lock half of "…is now Paralyzed and
  // can't be moved out of the Active Spot", run after the cost by optional-cost-bonus.mjs (`then`).
  [
    /^your opponent's active pokémon can't be moved out of the active spot$/,
    () => ({
      type: 'atkAddMarker',
      target: 'opponentActive',
      window: 'whileActive',
      presence: true,
      marker: { kind: 'cantRetreat' },
      alsoMarkers: [{ kind: 'cantSwitchOut' }],
    }),
  ],
  // Darkrai GX Dead End GX (customhb-1046): "… can't retreat or recover from Special Conditions."
  // (set.json) / "… can't be moved from the Active Spot or recover from Special Conditions." (the
  // printing the game sends). The statusLock marker is read by special-conditions.mjs (every cure
  // and Checkup recovery); "moved" also stops switch effects (cantSwitchOut, trainer-steps
  // switchOutBlocked). A presence marker: the locks follow the Pokémon through an evolution (the
  // card's owner rules evolving does not cure it) and end when it leaves the Active Spot.
  [
    /^your opponent's active pokémon can't (retreat or |be moved from the active spot or )?recover from special conditions$/,
    (m) => ({
      type: 'atkAddMarker',
      target: 'opponentActive',
      window: 'whileActive',
      presence: true,
      marker: { kind: 'statusLock' },
      ...(m[1]
        ? { alsoMarkers: [{ kind: 'cantRetreat' }, ...(/moved/.test(m[1]) ? [{ kind: 'cantSwitchOut' }] : [])] }
        : {}),
    }),
  ],
];

const WINDOW_TURNS = {
  opponentNextTurn: [1, 1],
  yourNextTurn: [2, 2],
  throughYourNextTurn: [0, 2],
};

/**
 * @param {'opponentNextTurn'|'yourNextTurn'|'throughYourNextTurn'|'whileActive'} window
 * @param {number} turnNumber The attacking turn
 * @returns {number}
 */
export function markerUntilTurn(window, turnNumber) {
  // Game state round-trips through JSON, which turns Infinity into null.
  if (window === 'whileActive') return Number.MAX_SAFE_INTEGER;
  return turnNumber + (WINDOW_TURNS[window]?.[1] ?? 1);
}

/** First turn a marker counts; later-turn windows must not touch this attack's own damage. */
export function markerFromTurn(window, turnNumber) {
  return turnNumber + (WINDOW_TURNS[window]?.[0] ?? 0);
}
