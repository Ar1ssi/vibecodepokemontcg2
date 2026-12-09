// Special Conditions on a server card (design 011, audit A-1).
//
// Poisoned and Burned are markers: they coexist with each other and with the one
// "rotation" condition (Asleep, Confused or Paralyzed). A card stores the rotation
// condition in `specialCondition` and each marker as its own key (`poisoned: true`,
// `burned: true`). Marker keys exist only while set, so a card with no markers
// serializes exactly as it did before markers existed (views and zone hashes carry
// cards verbatim).
//
// Older state can still hold 'Poisoned'/'Burned' in `specialCondition`; readers
// treat that as the marker and every write here moves it into the marker key.

import { abilityStatusImmune } from './ability-combat.mjs';

export const MARKER_KEYS = { Poisoned: 'poisoned', Burned: 'burned' };
// Checkup counter-count fields (design 075 slice 6): poisonCounters / burnCounters.
const COUNTER_KEYS = { Poisoned: 'poisonCounters', Burned: 'burnCounters' };
export const ROTATION_CONDITIONS = ['Asleep', 'Confused', 'Paralyzed'];

function isMarker(condition) {
  return Object.hasOwn(MARKER_KEYS, condition);
}

function normalizeLegacyMarker(card) {
  const legacy = card.specialCondition;
  if (!isMarker(legacy)) return;
  card[MARKER_KEYS[legacy]] = true;
  card.specialCondition = null;
}

export function hasCondition(card, condition) {
  if (!card) return false;
  if (isMarker(condition)) {
    return card[MARKER_KEYS[condition]] === true || card.specialCondition === condition;
  }
  return ROTATION_CONDITIONS.includes(condition) && card.specialCondition === condition;
}

/** Conditions on the card in Pokémon Checkup order: Poisoned, Burned, then the rotation condition. */
export function listConditions(card) {
  if (!card) return [];
  const conditions = Object.keys(MARKER_KEYS).filter((c) => hasCondition(card, c));
  if (ROTATION_CONDITIONS.includes(card.specialCondition)) conditions.push(card.specialCondition);
  return conditions;
}

export function hasAnyCondition(card) {
  return listConditions(card).length > 0;
}

/** Adds a condition. A rotation condition replaces the previous one; markers are kept.
 * `opts.counters` (design 075 slice 6) records how many damage counters Pokémon
 * Checkup places for it ("Severe Poison": 2 counters instead of 1, rulings 580,
 * 2373, 850); re-applying the marker replaces the count. */
export function addCondition(card, condition, opts = {}) {
  if (!card) return false;
  // "This Pokémon can't be affected by any Special Conditions" (Garganacl ex,
  // Hoothoot, Pachirisu, Slowpoke, Dachsbun) refuses the write here, the one
  // place every effect path goes through (design 034 slice 3).
  if (abilityStatusImmune(card, condition)) return false;
  // Rare / Antique Fossils: "This card can't be affected by any Special Conditions."
  if (card.fossilNoConditions) return false;
  if (isMarker(condition)) {
    normalizeLegacyMarker(card);
    card[MARKER_KEYS[condition]] = true;
    // Re-poisoning replaces the previous counter count (GP 850): an explicit
    // count is written, a plain application falls back to the Checkup default
    // (conditionCounters: 1 poison counter, 2 burn counters).
    if (opts.counters != null) {
      card[COUNTER_KEYS[condition]] = Math.max(1, Number(opts.counters) || 1);
    } else {
      delete card[COUNTER_KEYS[condition]];
    }
    return true;
  }
  if (!ROTATION_CONDITIONS.includes(condition)) return false;
  normalizeLegacyMarker(card);
  card.specialCondition = condition;
  // A new rotation condition starts plain: Thumping Snore's extra Asleep coin (asleepFlips,
  // design 075 slice 20) belongs to the Asleep it came with.
  delete card.asleepFlips;
  return true;
}

/** How many damage counters Pokémon Checkup places for the condition (default 1; Burn 2). */
export function conditionCounters(card, condition) {
  if (!card || !isMarker(condition)) return 0;
  const counters = card[COUNTER_KEYS[condition]];
  if (Number.isFinite(counters) && counters >= 1) return counters;
  return condition === 'Burned' ? 2 : 1;
}

/**
 * "… is now Poisoned. Put 4 damage counters instead of 1 on that Pokémon
 * during Pokémon Checkup." (Severe Poison wordings; Mega Dragalge ex
 * Pernicious Poison, ruling 2373) → `{ condition, counters }`, or null.
 */
export function parseConditionCounters(text) {
  const m = String(text || '')
    .replace(/[\u2018\u2019]/g, "'")
    .match(
      /is now (poisoned|burned)[^.]*\.\s*(?:\([^)]*\)\s*)?put (\d+) damage counters? instead of 1 on (?:that|this) pok[eé]mon during pok[eé]mon checkup/i
    );
  if (!m) return null;
  const condition = m[1].toLowerCase() === 'poisoned' ? 'Poisoned' : 'Burned';
  return { condition, counters: Math.max(1, parseInt(m[2], 10) || 1) };
}

/** Removes one condition, leaving every other condition in place. */
export function removeCondition(card, condition) {
  if (!card) return false;
  normalizeLegacyMarker(card);
  if (isMarker(condition)) {
    delete card[MARKER_KEYS[condition]];
    delete card[COUNTER_KEYS[condition]];
    return true;
  }
  if (!ROTATION_CONDITIONS.includes(condition)) return false;
  if (card.specialCondition === condition) card.specialCondition = null;
  if (condition === 'Asleep') delete card.asleepFlips;
  return true;
}

/** Removes every condition and marker (Bench, Knockout, evolution, full cure). */
export function clearConditions(card) {
  if (!card) return;
  card.specialCondition = null;
  delete card.asleepFlips;
  for (const key of Object.values(MARKER_KEYS)) delete card[key];
  for (const key of Object.values(COUNTER_KEYS)) delete card[key];
}

/** Makes `to` carry exactly the conditions `from` has. */
export function copyConditions(from, to) {
  if (!to) return;
  clearConditions(to);
  for (const condition of listConditions(from)) addCondition(to, condition);
}
