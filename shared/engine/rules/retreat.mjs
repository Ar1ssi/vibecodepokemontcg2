// Retreat: switch your active Pokémon to the bench by paying its retreat
// cost in energy. Once per turn; not allowed after attacking.

import { rulesState, getStadium } from './rules-state.mjs';
import { canPayAttackCost } from './attack-engine.mjs';
import { pendingCantRetreat } from './attack-pending-effects.mjs';
import {
  parseRetreatCostModifier,
  applyRetreatCostModifier,
  teamNoRetreatCostForActive,
} from './ability-executors.mjs';
import { combinedToolRetreatCost } from './tool-combat.mjs';
import { abilityRetreatCost, abilityRetreatsPerTurn } from './ability-combat.mjs';
import { getStadiumRetreatCost, stadiumBlocksToolEffects } from './stadium-effects.mjs';
import { pendingRetreatCostDelta } from './attack-pending-effects.mjs';
import { classifyEnergyEffect, pokemonHasRedirectEnergy } from './energy-effects.mjs';
import { getRetreatCostCount } from '../cards.mjs';

/**
 * Effective retreat cost for an active Pokémon taking into account:
 * - Switching Energy (free switch)
 * - Stadium modifiers
 * - Tool & Ability modifiers
 * - Pending turn deltas (from attack effects)
 */
export function getEffectiveRetreatCost(
  activeCard,
  player,
  zoneCards = [],
  benchCards = []
) {
  if (!rulesState.enabled) return getRetreatCostCount(activeCard);
  const cards = Array.isArray(zoneCards) ? zoneCards : (zoneCards?.array || []);
  // Switching Energy (taxonomy §F, family 3): free switch
  if (pokemonHasRedirectEnergy(activeCard, cards)) return 0;
  // Team-wide "no Retreat Cost" ability on a Benched Pokémon (Latias ex "Skyliner").
  if (teamNoRetreatCostForActive(activeCard, benchCards, cards)) return 0;
  // Same order as the server (reduce/retreat.mjs computeEffectiveRetreatCost): Tools and
  // Abilities first, then the Stadium. The Stadium clamps at 0, so applying it first lost
  // Altar of the Moone's -2 against Iron Burden's +2 on a Pokémon whose printed cost is 0-1.
  let cost = getRetreatCostCount(activeCard);
  cost = combinedToolRetreatCost(cost, activeCard, cards, {
    blockTools: stadiumBlocksToolEffects(),
    stadium: getStadium(),
    benchCards,
    sideCards: [...cards, ...(Array.isArray(benchCards) ? benchCards : [])],
  });
  // In-play Ability wordings aimed at the Active ("As long as this Pokémon is on your Bench,
  // your Active Pokémon's Retreat Cost is {C}{C} less", Hisuian Sneasler); the server reads
  // the same function in reduce/retreat.mjs.
  const bench = Array.isArray(benchCards) ? benchCards : [];
  const activeIds = new Set(cards.map((c) => c?.instanceId));
  cost += abilityRetreatCost(activeCard, {
    sideCards: [...cards, ...bench],
    sideActive: cards.length ? cards : [activeCard],
    sideBench: bench.filter((c) => !activeIds.has(c?.instanceId)),
    zone: 'active',
    isActive: true,
  });
  cost = getStadiumRetreatCost(cost, activeCard, player, null, cards);
  cost += pendingRetreatCostDelta(rulesState, player);
  return Math.max(0, cost);
}

/**
 * How many energy units a card or energy descriptor provides toward retreat cost.
 */
export function getEnergyValue(entry) {
  if (!entry) return 0;
  if (typeof entry === 'string') return 1;
  const family = entry.family || classifyEnergyEffect(entry);
  if (family === 'double' || family === 'double-colorless') return 2;
  return 1;
}

export function canRetreat(
  player,
  activeCard,
  attachedEnergies = [],
  zoneCards = [],
  benchCards = []
) {
  if (!rulesState.enabled) return { allowed: true, retreatCost: 0 };
  if (rulesState.turnPlayer !== player) {
    return { allowed: false, reason: "It's not your turn." };
  }
  if (rulesState.flags[player]?.attackerAttacked) {
    return { allowed: false, reason: "You can't retreat after attacking." };
  }
  if (rulesState.flags[player]?.retreatedThisTurn) {
    const bench = Array.isArray(benchCards) ? benchCards : [];
    const limit = abilityRetreatsPerTurn({
      sideCards: [...(Array.isArray(zoneCards) ? zoneCards : zoneCards?.array || []), ...bench],
    });
    if ((rulesState.flags[player].retreatsThisTurn || 1) >= limit) {
      return { allowed: false, reason: 'You already retreated this turn.' };
    }
  }
  if (pendingCantRetreat(rulesState, player)) {
    return { allowed: false, reason: "The Active Pokémon can't retreat during this turn (attack effect)." };
  }
  const cards = Array.isArray(zoneCards) ? zoneCards : (zoneCards?.array || []);
  const costN = getEffectiveRetreatCost(activeCard, player, cards, benchCards);
  if (costN === 0) return { allowed: true, retreatCost: 0 };
  const cost = new Array(costN).fill('Colorless');
  if (!canPayAttackCost(attachedEnergies, cost)) {
    return { allowed: false, reason: `Not enough energy to retreat (costs ${costN}).`, retreatCost: costN };
  }
  return { allowed: true, retreatCost: costN };
}

export function markRetreated(player) {
  if (!rulesState.flags[player]) return;
  rulesState.flags[player].retreatedThisTurn = true;
  rulesState.flags[player].retreatsThisTurn = (rulesState.flags[player].retreatsThisTurn || 0) + 1;
}

// which energies to discard for the retreat (prefer leaving typed energy)
export function energiesToDiscardForRetreat(attachedEnergies = [], retreatCost = 0) {
  if (retreatCost <= 0) return [];
  // Sort so 1-energy cards are considered before multi-energy cards
  // (preserves double/special energies if smaller energies can pay the cost)
  const sorted = [...attachedEnergies].sort((a, b) => getEnergyValue(a) - getEnergyValue(b));
  const toDiscard = [];
  let paid = 0;
  for (const energy of sorted) {
    if (paid >= retreatCost) break;
    toDiscard.push(energy);
    paid += getEnergyValue(energy);
  }
  return toDiscard;
}
    