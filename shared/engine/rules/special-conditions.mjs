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

import { abilityStatusImmune, abilityBouncesConditions } from './ability-combat.mjs';
import { pokemonOf } from '../pokemon-in-play.mjs';

export const MARKER_KEYS = { Poisoned: 'poisoned', Burned: 'burned' };
// How many damage counters the marker places at Checkup, when a card says other than 1 / 2.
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

/**
 * Adds a condition. A rotation condition replaces the previous one; markers are kept.
 * @param {object} card the stored card the condition is written to (an evolved Pokémon's root)
 * @param {string} condition
 * @param {object} [pokemon] what the Pokémon is (its view): its Ability can refuse the condition.
 *   Only an unevolved Pokémon is its own card; in play, use `addConditionInPlay`.
 * @returns {boolean} whether the condition was added
 */
export function addCondition(card, condition, pokemon = card) {
  if (!card) return false;
  // "This Pokémon can't be affected by any Special Conditions" (Garganacl ex,
  // Hoothoot, Pachirisu, Slowpoke, Dachsbun) refuses the write here, the one
  // place every effect path goes through (design 034 slice 3).
  if (abilityStatusImmune(pokemon, condition)) {
    // Hatterene Magic Bounce (customhb): "If an effect would make this Pokémon <condition>, your
    // opponent's Active Pokémon is affected by that Special Condition instead." addCondition has
    // no board; the post-command sweep (reduce/turn.mjs applyAbilityStatusImmunity) moves it across.
    if (abilityBouncesConditions(pokemon)) card.bouncedConditions = [...(card.bouncedConditions || []), condition];
    return false;
  }
  // Rare / Antique Fossils: "This card can't be affected by any Special Conditions."
  if (card.fossilNoConditions) return false;
  if (isMarker(condition)) {
    normalizeLegacyMarker(card);
    card[MARKER_KEYS[condition]] = true;
    // Re-applying the marker replaces the previous counter count (design 075 slice 6, compendium
    // 850): the new application starts at the Checkup default, and a "put N instead" wording then
    // writes its own count (setPoisonCounters / setBurnCounters).
    delete card[COUNTER_KEYS[condition]];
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

/**
 * Darkrai GX Dead End GX: "can't … recover from Special Conditions" is a `statusLock` attack marker
 * (attack-markers.mjs) on the root card. It ends when the Pokémon leaves the Active Spot or evolves
 * (reduce/knockout.mjs stampActivePromotions drops it).
 */
export function hasStatusLock(card) {
  return Boolean(card) && (card.attackMarkers || []).some((marker) => marker.kind === 'statusLock');
}

/**
 * Evolving cures Special Conditions, except under a `statusLock` (customhb Darkrai GX Dead End GX:
 * "can't … recover from Special Conditions"), which follows the Pokémon through the evolution.
 */
export function clearConditionsOnEvolve(card) {
  if (hasStatusLock(card)) return;
  clearConditions(card);
}

/**
 * Removes one condition, leaving every other condition in place. A `statusLock` Pokémon recovers
 * from nothing (Checkup flips, Trainers, Abilities, attacks) unless `force` — the sweeps for
 * immunity and the manual board edit, which are not recoveries.
 */
export function removeCondition(card, condition, { force = false } = {}) {
  if (!card) return false;
  if (!force && hasStatusLock(card)) return false;
  normalizeLegacyMarker(card);
  if (isMarker(condition)) {
    delete card[MARKER_KEYS[condition]];
    if (condition === 'Poisoned') delete card.poisonCounters;
    if (condition === 'Burned') delete card.burnCounters;
    return true;
  }
  if (!ROTATION_CONDITIONS.includes(condition)) return false;
  if (card.specialCondition === condition) card.specialCondition = null;
  if (condition === 'Asleep') delete card.asleepFlips;
  return true;
}

/** Toxic Sting: the Poison deals `counters` damage counters each Checkup instead of 1. */
export function setPoisonCounters(card, counters) {
  if (!card || !hasCondition(card, 'Poisoned') || !(counters > 1)) return false;
  card.poisonCounters = counters;
  return true;
}

/** Damage the card's Poison deals at Pokémon Checkup. */
export function poisonCheckupDamage(card) {
  return (card?.poisonCounters > 1 ? card.poisonCounters : 1) * 10;
}

/** customhb Centiskorch V Skorchin Time: the Burn deals `counters` damage counters each Checkup instead of 2. */
export function setBurnCounters(card, counters) {
  if (!card || !hasCondition(card, 'Burned') || !(counters > 2)) return false;
  card.burnCounters = counters;
  return true;
}

/** Damage the card's Burn deals at Pokémon Checkup. */
export function burnCheckupDamage(card) {
  return (card?.burnCounters > 2 ? card.burnCounters : 2) * 10;
}

/** Removes every condition and marker (Bench, Knockout, evolution, full cure). */
export function clearConditions(card) {
  if (!card) return;
  card.specialCondition = null;
  delete card.asleepFlips;
  for (const key of Object.values(MARKER_KEYS)) delete card[key];
  delete card.poisonCounters;
  delete card.burnCounters;
}

/**
 * Cures every condition: a Trainer, Ability, attack or Special Energy that removes Special
 * Conditions. Unlike `clearConditions` (the Bench, a Knockout, an evolution), a `statusLock`
 * Pokémon keeps them. Returns whether the conditions were removed.
 */
export function cureConditions(card) {
  if (!card || hasStatusLock(card)) return false;
  clearConditions(card);
  return true;
}

/**
 * `addCondition` for a Pokémon in play of `state`: the Ability that can refuse the condition is the
 * one on the card on top of its stack.
 */
export function addConditionInPlay(state, card, condition) {
  return addCondition(card, condition, pokemonOf(state, card)?.printed ?? card);
}

/** Makes `to` carry exactly the conditions `from` has. `to` is a card just put into play, read as itself. */
export function copyConditions(from, to) {
  if (!to) return;
  clearConditions(to);
  for (const condition of listConditions(from)) addCondition(to, condition);
  setPoisonCounters(to, from.poisonCounters);
  setBurnCounters(to, from.burnCounters);
}
