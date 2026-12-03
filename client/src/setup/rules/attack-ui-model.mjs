/**
 * @file TCG Live attack UI (design 074) — the pure half.
 *
 * Ports of the game's own decisions, each named after the decompiled method it follows
 * (E:/TCGLive_Extract/Code/TPCI.RainierClient): which energy icons a cost lights, what the damage tab
 * reads and how it is tinted, which effects the HUD's Buff / Debuff buttons list, and where a tap
 * on an in-play Pokémon goes. No DOM, no state: the renderers in card-inspector.mjs, card-focus.mjs,
 * stack-view.mjs and status-popup.mjs read these. Tap routing lives in card-focus-routing.mjs.
 */

import { normalizeEnergyType } from '../../actions/move-card-bundle/energy-token-assets.mjs';
import {
  computeAttackDamage,
  expandEnergyEntries,
} from '../../../../shared/engine/rules/attack-engine.mjs';
import { topPokemonCard } from '../../../../shared/engine/rules/evolved-pokemon.mjs';
import { liveAttackMarkers, parseDamageImmunity } from '../../../../shared/engine/rules/attack-markers.mjs';
import { listConditions } from '../../../../shared/engine/rules/special-conditions.mjs';
import { isPokemonToolCard } from '../../../../shared/engine/rules/ability-executors.mjs';

const TYPED = [
  'grass',
  'fire',
  'water',
  'lightning',
  'psychic',
  'fighting',
  'darkness',
  'metal',
  'fairy',
  'dragon',
];

const typeKey = (raw) => {
  const key = normalizeEnergyType(raw);
  if (key === 'steel') return 'metal';
  return key === 'colorless' || TYPED.includes(key) ? key : null;
};

/**
 * The two type keys of a hybrid cost symbol ("Fire|Water" → ['fire', 'water'], custom sets), or null
 * for a plain symbol or a malformed one (two of a type, a Colorless half, an unknown type).
 */
export const hybridKeys = (symbol) => {
  const raw = String(symbol ?? '');
  if (!raw.includes('|')) return null;
  const parts = raw.split('|').map(typeKey);
  const ok = parts.length === 2 && parts.every((key) => key && key !== 'colorless') && parts[0] !== parts[1];
  return ok ? parts : null;
};

/**
 * The attached Energy as TCG Live's `GetAttachedEnergyList` sees it: one list per Energy card unit,
 * holding every type that unit can pay. A Prism/Stellar wildcard can pay any type; a Holon Research
 * Tower dual unit ("A|B") either of two.
 *
 * @param {Array<string|{type,family,provides?}>} energyTypes the inspector context's attached entries
 * @returns {string[][]}
 */
export function attachedEnergyUnits(energyTypes = []) {
  return expandEnergyEntries(energyTypes)
    .map((token) => {
      if (token === 'Wildcard') return [...TYPED];
      return String(token)
        .split('|')
        .map(typeKey)
        .filter(Boolean);
    })
    .filter((unit) => unit.length > 0);
}

/**
 * EnergyFulfillmentHelper.CalculateSatisfiedEnergy_Greedy. The cost is grouped by type in order of
 * first appearance (ConvertCostStringToList builds a Dictionary), typed slots fill from single-type
 * units first, then from multi-type units, and whatever is left (surplus typed Energy, unmatched
 * types, unused multi-type units) pays Colorless. An empty cost is one filled `empty` icon
 * (EnergyCostDisplay.Setup). Where greedy leaves a typed slot empty that a reassignment fills, it
 * is filled as the engine's matching pays it (hybrid symbols, dual units).
 *
 * @param {string[]} cost printed cost symbols ('Fire', 'Colorless', …)
 * @param {string[][]} attached `attachedEnergyUnits` output
 * @returns {{ type: string, filled: boolean }[]}
 */
export function costFulfillment(cost = [], attached = []) {
  const groups = [];
  for (const symbol of cost) {
    const parts = hybridKeys(symbol);
    const type = parts ? parts.join('|') : typeKey(symbol) ?? 'colorless';
    const group = groups.find((g) => g.type === type);
    if (group) group.needed += 1;
    else groups.push({ type, parts: parts ?? [type], needed: 1, filled: 0 });
  }
  if (groups.length === 0) return [{ type: 'empty', filled: true }];

  // One slot per typed symbol: plain typed slots first, then hybrid slots ("fire|water", not a TCG
  // Live cost: custom sets only), each paid by a unit of any of its types.
  const typed = groups.filter((g) => g.type !== 'colorless');
  const plainFirst = [...typed.filter((g) => g.parts.length === 1), ...typed.filter((g) => g.parts.length > 1)];
  const slots = plainFirst.flatMap((group) => Array.from({ length: group.needed }, () => group));
  const owner = new Array(attached.length).fill(-1); // unit index → the slot it pays
  const filledSlot = new Array(slots.length).fill(false);
  const pays = (unit, slot) => slots[slot].parts.some((part) => unit.includes(part));
  const take = (k, slot) => {
    owner[k] = slot;
    filledSlot[slot] = true;
  };

  // TCG Live's greedy fill: single-type units (a slot's types in order), then multi-type units.
  slots.forEach((group, slot) => {
    for (const part of group.parts) {
      const k = attached.findIndex((unit, i) => owner[i] < 0 && unit.length === 1 && unit[0] === part);
      if (k >= 0) return take(k, slot);
    }
  });
  slots.forEach((_, slot) => {
    if (filledSlot[slot]) return;
    const k = attached.findIndex((unit, i) => owner[i] < 0 && unit.length > 1 && pays(unit, slot));
    if (k >= 0) take(k, slot);
  });
  // Then the engine's full matching (canPayAttackCost): a slot greedy left empty is filled when
  // moving units between slots frees one for it (two hybrids sharing a type, dual units), so an
  // attack the engine accepts never shows an empty slot.
  const augment = (slot, seen) => {
    for (let k = 0; k < attached.length; k++) {
      if (seen[k] || !pays(attached[k], slot)) continue;
      seen[k] = true;
      if (owner[k] < 0 || augment(owner[k], seen)) {
        take(k, slot);
        return true;
      }
    }
    return false;
  };
  slots.forEach((_, slot) => {
    if (!filledSlot[slot]) augment(slot, new Array(attached.length).fill(false));
  });
  slots.forEach((group, slot) => {
    if (filledSlot[slot]) group.filled += 1;
  });
  const spare = owner.filter((slot) => slot < 0).length;

  const colorless = groups.find((g) => g.type === 'colorless');
  if (colorless && spare > 0) colorless.filled = Math.min(spare, colorless.needed);

  return groups.flatMap((group) =>
    Array.from({ length: group.needed }, (_, i) => ({ type: group.type, filled: i < group.filled }))
  );
}

/**
 * The game's per-attack outcome (`actionOutcomes`) built from the shared engine's
 * `computeAttackDamage` breakdown. A bonus or reduction is whatever moved the final number off
 * `base × Weakness + flat − Resistance`.
 *
 * @param {object} breakdown computeAttackDamage result
 * @param {{ unmodifiedBase: number }} options the attack's own damage (text scaling applied)
 */
export function damageOutcome(breakdown, { unmodifiedBase }) {
  if (!breakdown) return null;
  const multiplier = Number(breakdown.multiplier) || 1;
  const flat = Number(breakdown.flat) || 0;
  const resistance = Number(breakdown.resistance) || 0;
  const total = Math.max(0, Number(breakdown.total) || 0);
  const expected = Math.max(0, unmodifiedBase * multiplier + flat - resistance);
  const blocked = Boolean(breakdown.prevented);
  return {
    finalMin: total,
    finalMax: total,
    unmodifiedBase,
    hitWeakness: multiplier > 1 || flat > 0,
    weaknessAmount: multiplier,
    hitResistance: resistance > 0,
    resistanceAmount: resistance,
    reduced: !blocked && total < expected,
    reducedAmount: Math.max(0, expected - total),
    bonus: total > expected,
    boostedAmount: Math.max(0, total - expected),
    blocked,
    flipUntil: false,
  };
}

/**
 * The game reads each attack's outcome against the Defending Pokémon from the server; here the
 * shared engine's own `computeAttackDamage` runs against the opponent's Active (public board data)
 * once the attack's text maths has resolved (design 074 O2). Returns null when there is no
 * Defending Pokémon — the damage tab then shows the printed label, untinted.
 *
 * @param {object} board
 * @param {object} board.attacker the focused Pokémon
 * @param {object[]} [board.attackerZone] its Active Spot cards
 * @param {object[]} [board.defenderZone] the opponent's Active Spot cards
 * @param {object|null} [board.stadium]
 * @param {number|null} [board.turnNumber] gates the live attack markers on both sides
 * @returns {null | ((attack: object, resolvedBase: number) => object|null)}
 */
export function damagePreviewAgainst({
  attacker,
  attackerZone = [],
  defenderZone = [],
  stadium = null,
  turnNumber = null,
} = {}) {
  const defenderRoot = defenderZone.find((card) => card && !card.attachedTo) ?? null;
  if (!attacker || !defenderRoot) return null;
  const defender = topPokemonCard(defenderZone, defenderRoot);
  const markersOn = (card, zoneCards, sourceZoneCards) =>
    Number.isFinite(turnNumber) ? liveAttackMarkers(card, { turnNumber, zoneCards, sourceZoneCards }) : [];
  const defenderMarkers = markersOn(defenderRoot, defenderZone, attackerZone);
  const attackerMarkers = markersOn(attacker, attackerZone, defenderZone);
  return (attack, resolvedBase) => {
    try {
      return computeAttackDamage(attacker, defender, attack, {
        baseDamage: resolvedBase,
        attackerZoneCards: attackerZone,
        defenderZoneCards: defenderZone,
        stadium,
        defenderMarkers,
        attackerMarkers,
        ...parseDamageImmunity(attack?.text ?? attack?.effect),
      });
    } catch {
      // A card shape the engine cannot read: the tab falls back to the printed label.
      return null;
    }
  };
}

/**
 * AttackOption.SetAttackDamageValue. `outcome` null is the game's "not finished" path: the printed
 * label as is, untinted. An attack with no printed damage hides its damage tab.
 *
 * @param {string|number|null} printed the attack's printed damage ('30', '30+', '20×', '')
 * @param {object|null} outcome `damageOutcome` result
 * @returns {{ text: string, tone: 'weakness'|'resistance'|'plain', mod: 'buff'|'debuff'|null, showTab: boolean }}
 */
export function damageReadout(printed, outcome) {
  const label = printed == null ? '' : String(printed);
  if (!label) return { text: '', tone: 'plain', mod: null, showTab: false };
  const plain = { text: label, tone: 'plain', mod: null, showTab: true };
  if (!outcome) return plain;

  const leading = Number(/\d+/.exec(label)?.[0] ?? 0);
  const digits = Number(label.replace(/\D/g, '') || 0);
  const times = /[×x]/.test(label);
  const plus = label.includes('+');
  const minus = label.includes('-');
  const weakness = outcome.hitWeakness ? outcome.weaknessAmount || 1 : 1;
  const boosted = outcome.bonus ? outcome.boostedAmount : 0;
  const reducedBy = outcome.reduced ? outcome.reducedAmount : 0;
  const resisted = outcome.hitResistance ? outcome.resistanceAmount : 0;

  let text;
  if (outcome.flipUntil) {
    if (outcome.blocked) text = '0';
    else if (times) text = `${digits * weakness}×`;
    else if (plus) text = `${(digits + boosted) * weakness - reducedBy - resisted}+`;
    else if (minus) text = `${(digits + boosted) * weakness - reducedBy - resisted}-`;
    else text = String(outcome.finalMin);
  } else if (outcome.finalMin !== outcome.finalMax) {
    text = `${outcome.finalMin}-${outcome.finalMax}`;
  } else {
    text = String(outcome.finalMin);
  }

  const tone = outcome.hitWeakness ? 'weakness' : outcome.hitResistance ? 'resistance' : 'plain';
  let mod = null;
  if ((times && outcome.reduced) || (!times && (outcome.unmodifiedBase < leading || outcome.reduced))) {
    mod = 'debuff';
  } else if ((times && outcome.bonus) || (!times && (outcome.unmodifiedBase > leading || outcome.bonus))) {
    mod = 'buff';
  }
  return { text, tone, mod, showTab: true };
}

// Which side of the Buff / Debuff split a timed attack effect (design 031 attack marker) sits on,
// from the point of view of the Pokémon carrying it.
const POSITIVE_MARKERS = new Set([
  'noWeakness',
  'incomingPrevent',
  'effectPrevent',
  'incomingHalve',
  'incomingReduce',
  'nextTurnBonus',
  'nextTurnBaseDamage',
  'outgoingBonus',
  'damageBonus',
  'freeRetreat',
  'statusImmunity',
  'prizeBonus',
  'retaliate',
  'surviveKnockOutCoin',
  'reflipAttackCoins',
  'resistanceOverride',
]);

const sourceArtOf = (card) => card?.src ?? card?.image?.src ?? null;

const amountText = (marker) => (marker.amount != null ? String(marker.amount) : '');

const MARKER_TEXT = {
  noWeakness: () => 'This Pokémon has no Weakness.',
  incomingPrevent: () => 'Prevent all damage done to this Pokémon by attacks.',
  effectPrevent: () => 'Prevent all effects of attacks done to this Pokémon.',
  incomingHalve: () => 'This Pokémon takes half damage from attacks.',
  incomingReduce: (m) => `This Pokémon takes ${amountText(m)} less damage from attacks.`,
  incomingBonus: (m) => `This Pokémon takes ${amountText(m)} more damage from attacks.`,
  nextTurnBonus: (m) =>
    `${m.attackName ? `${titleCase(m.attackName)} does` : 'Attacks do'} ${amountText(m)} more damage.`,
  nextTurnBaseDamage: (m) =>
    `${m.attackName ? titleCase(m.attackName) : 'Its attack'}'s base damage is ${
      m.doubled ? 'doubled' : amountText(m)
    }.`,
  outgoingBonus: (m) => `This Pokémon's attacks do ${amountText(m)} more damage.`,
  outgoingReduce: (m) => `This Pokémon's attacks do ${amountText(m)} less damage.`,
  freeRetreat: () => 'This Pokémon has no Retreat Cost.',
  retreatDelta: (m) => `This Pokémon's Retreat Cost is changed by ${m.amount ?? m.count ?? ''}.`,
  statusImmunity: () => "This Pokémon can't be affected by Special Conditions.",
  cardEffectImmunity: () => "This Pokémon can't be affected by Trainer cards or Abilities.",
  healLock: () => "This Pokémon can't be healed.",
  abilityLock: () => 'This Pokémon has no Abilities.',
  attackLock: (m) => (m.attackName ? `This Pokémon can't use ${m.attackName}.` : "This Pokémon can't attack."),
  cantAttack: () => "This Pokémon can't attack.",
  cantRetreat: () => "This Pokémon can't retreat.",
  attachLock: () => "Energy can't be attached to this Pokémon.",
  evolveLock: () => "This Pokémon can't evolve.",
  attackCostIncrease: (m) => `This Pokémon's attacks cost ${m.count ?? 1} more Energy.`,
  attackFlipOrFail: () => 'Flip a coin before attacking. If tails, the attack does nothing.',
  weaknessOverride: (m) => `This Pokémon's Weakness is ${titleCase(m.type ?? '')}.`,
  deferredCounters: (m) => `Put ${m.count ?? ''} damage counters on this Pokémon at the end of the turn.`,
  deferredKnockOut: () => 'This Pokémon is Knocked Out at the end of the turn.',
  surviveKnockOutCoin: () => 'If this Pokémon would be Knocked Out, flip a coin. If heads, it is not.',
  prizeBonus: (m) => `Take ${m.count ?? 1} more Prize card${m.count === 1 ? '' : 's'}.`,
  retaliate: () => 'Damage counters go back on the attacking Pokémon.',
};

const CONDITION_TEXT = {
  Asleep: "Asleep: this Pokémon can't attack or retreat. Flip a coin between turns; heads, it wakes up.",
  Burned: 'Burned: put 2 damage counters on it between turns, then flip a coin; heads, it recovers.',
  Confused: 'Confused: flip a coin to attack; tails, the attack fails and it takes 3 damage counters.',
  Paralyzed: "Paralyzed: this Pokémon can't attack or retreat during its owner's next turn.",
  Poisoned: 'Poisoned: put a damage counter on it between turns.',
};

function titleCase(text) {
  return String(text).replace(/\b\w/g, (c) => c.toUpperCase());
}

const humanize = (kind) =>
  String(kind)
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/^./, (c) => c.toUpperCase());

const markerEntry = (marker) => ({
  // EffectDescriptionGenerator titles an entry with the source card / attack name; the marker only
  // knows the attack, which is what the game shows for an attack-applied effect.
  title: marker.sourceAttack ? titleCase(marker.sourceAttack) : humanize(marker.kind),
  text: (MARKER_TEXT[marker.kind] ?? (() => `${humanize(marker.kind)}.`))(marker),
  kind: marker.kind,
});

/**
 * The card's `posStatusEffects` / `negsStatusEffects`. Timed attack effects count only while the
 * Pokémon is Active (attack-markers.mjs), so a benched card passes no turn window and gets none.
 * Special Conditions are negative; an attached Pokémon Tool is positive and carries its own text.
 * Entries that share a source attack are merged into one, as GetEntriesForEffects does.
 *
 * @param {object} card the root in-play card (`attackMarkers`, `attachedCards`, conditions)
 * @param {{ turnNumber?: number|null, zoneCards?: object[], sourceZoneCards?: object[], active?: boolean }} ctx
 * @returns {{ positive: {title,text,kind}[], negative: {title,text,kind}[] }}
 */
export function statusEffectsFor(card, ctx = {}) {
  const positive = [];
  const negative = [];
  if (!card) return { positive, negative };
  const { turnNumber = null, zoneCards = [], sourceZoneCards = [], active = true } = ctx;

  const markers =
    active && Number.isFinite(turnNumber)
      ? liveAttackMarkers(card, { turnNumber, zoneCards, sourceZoneCards })
      : [];
  for (const marker of markers) {
    const target = POSITIVE_MARKERS.has(marker.kind) ? positive : negative;
    const entry = markerEntry(marker);
    const same = target.find((e) => e.title === entry.title && e.kind !== 'condition');
    if (same && marker.sourceAttack) same.text += `\n${entry.text}`;
    else target.push(entry);
  }

  for (const condition of listConditions(card)) {
    negative.push({ title: condition, text: CONDITION_TEXT[condition] ?? `${condition}.`, kind: 'condition' });
  }

  for (const attached of card.attachedCards || []) {
    if (!isPokemonToolCard(attached)) continue;
    positive.push({
      title: String(attached.name ?? 'Pokémon Tool'),
      text: String(attached.text ?? attached.effect ?? attached.rules?.[0] ?? ''),
      kind: 'tool',
      // The entry shows the source card's art (CardDescriptionModalOption): a server stamp carries
      // `src`, a legacy zone card its board <img>.
      ...(sourceArtOf(attached) ? { src: sourceArtOf(attached) } : {}),
    });
  }
  return { positive, negative };
}
