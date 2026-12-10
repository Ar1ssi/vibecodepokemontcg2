/**
 * @file Retreat: effective retreat cost, the Energy payment choice, the Active/Bench swap, and the
 * `retreat` command. Split out of reduce.mjs (design 073 B, I250); reduce.mjs stays the public
 * entry.
 */

import { discardCardToPlayerZone, moveStackBetweenZones } from '../state.mjs';
import { isEnergy, getRetreatCostCount } from '../cards.mjs';
import { flipCoin } from '../rng.mjs';
import { expandEnergyEntries, canPayAttackCost } from '../rules/attack-engine.mjs';
import { combinedToolRetreatCost, toolRetreatEnergyToHand, hasNoRetreatCost } from '../rules/tool-combat.mjs';
import { teamNoRetreatCostForActive } from '../rules/ability-executors.mjs';
import { stadiumRetreatCoin } from '../rules/stadium-triggers.mjs';
import { applyStadiumSwitchTriggers } from '../effects/stadium-trigger-apply.mjs';
import { abilityNoRetreatCost, abilityRetreatCost, opponentRetreatConditions, stadiumFor } from '../rules/ability-combat.mjs';
import { createPendingChoice } from '../effects/executor.mjs';
import { clearMovementMarkers } from '../rules/attack-markers.mjs';
import {
  hasSpecialEnergyFreeRetreat, getSpecialEnergyRetreatReduction,
} from '../rules/special-energy-parse.mjs';
import { getStadiumRetreatCost, isStadiumToolNegation } from '../rules/stadium-effects.mjs';
import { serverEnergyDescriptor } from '../rules/server-energy.mjs';
import { resolveSpecialEnergyDiscard } from '../effects/special-energy.mjs';
import { addConditionInPlay, clearConditions } from '../rules/special-conditions.mjs';
import {
  activeAttackMarkers, inPlayView, energyProvisionContext, markerCount, abilitySideContext, conditionsUpdatedEvent,
} from './shared.mjs';
import { activeOf, isRoot } from '../pokemon-in-play.mjs';

// Effective retreat cost including printed base stats, top evolution, attached Tools, Bench abilities, and Stadium modifiers.
// `zoneId` 'bench' prices a Benched Pokémon: its own zone's Tools/Energy, and none of the
// "your Active Pokémon's Retreat Cost" wordings (Bronzong Heavy Potential, I194).
export function computeEffectiveRetreatCost(state, card, playerId, { zoneId = 'active' } = {}) {
  if (!card) return 0;
  const isActive = zoneId === 'active';
  // Vespiquen Mach Wind (design 033): the Retreat Cost is 0 during the next turn.
  if (activeAttackMarkers(state, playerId, card).some((m) => m.kind === 'freeRetreat')) return 0;
  const player = state.players?.[playerId];
  // Latios GX Jetstream GX: "For the rest of this game, your Pokémon have no Retreat Cost."
  if (player?.restOfGame?.some((e) => e.kind === 'noRetreatCost')) return 0;
  const activeZone = player?.zones?.[zoneId] || [];
  const stadium = stadiumFor(state, playerId);
  const baseRetreat = getRetreatCostCount(inPlayView(state, card));

  // Team-wide "no Retreat Cost" ability on a Benched Pokémon (e.g. Latias ex
  // "Skyliner") zeroes the Active Spot's cost regardless of printed/Tool/Stadium.
  // Read the top evolution of each Pokémon: the root of an evolved card is its
  // Basic, whose stage/ability must not stand in for the card in play.
  const benchViews = (player?.zones?.bench || []).map((b) =>
    inPlayView(state, b)
  );
  if (
    isActive &&
    teamNoRetreatCostForActive(inPlayView(state, card), benchViews, activeZone, {
      lostZoneCount: (player?.zones?.lostZone || []).length,
    })
  ) {
    return 0;
  }
  // Magnetic Metal / Hiding Darkness / Holon WP Energy (audit SE6): "has no Retreat Cost".
  if (hasSpecialEnergyFreeRetreat(inPlayView(state, card), activeZone, state.stadium)) return 0;
  // Giratina Dimension Breach, Wimpod Punk Out (customhb).
  if (abilityNoRetreatCost(inPlayView(state, card), { ...abilitySideContext(state, playerId), zone: zoneId, isActive })) return 0;

  // 1. Tool retreat cost modifier + self ability modifier
  const blockTools = isStadiumToolNegation(stadium?.card || stadium);
  const opponentPlayer = state.players?.[
    Object.keys(state.players || {}).find((id) => id !== playerId)
  ];
  const sideCards = [...(player?.zones?.active || []), ...(player?.zones?.bench || [])];
  const opponentSideCards = [
    ...(opponentPlayer?.zones?.active || []),
    ...(opponentPlayer?.zones?.bench || []),
  ];
  const toolContext = {
    blockTools,
    stadium,
    benchCards: player?.zones?.bench || [],
    sideCards,
    opponentSideCards,
    turnNumber: state.turn?.number ?? null,
    isActive,
  };
  // A set "no Retreat Cost" is never raised by a later increase (design 075 slice 19).
  if (hasNoRetreatCost(card, activeZone, toolContext)) return 0;
  let cost = combinedToolRetreatCost(baseRetreat, card, activeZone, toolContext);

  // 2. In-play ability retreat modifiers: the own-bench "your Active's Retreat
  // Cost is N less" wording and the opponent-side increases (A10). The position
  // lists let "as long as this Pokémon is on your Bench / your Active Pokémon"
  // holders be read (Dodrio Retreat Aid, Dark Muk Sticky Goo).
  cost += abilityRetreatCost(inPlayView(state, card), {
    ...abilitySideContext(state, playerId),
    zone: zoneId,
    isActive,
  });

  // 3. Stadium retreat modifier (e.g. Beach Court)
  cost = getStadiumRetreatCost(cost, inPlayView(state, card), playerId, stadium, activeZone);

  // 4. "Its Retreat Cost is {C} more" attack markers (Mawile, Grimer).
  cost += markerCount(activeAttackMarkers(state, playerId, card), 'retreatDelta', 'amount');

  // 5. Mystery Energy: "Retreat Cost is {C}{C} less".
  cost -= getSpecialEnergyRetreatReduction(inPlayView(state, card), activeZone, state.stadium);

  return Math.max(0, cost);
}

// 2+ Benched Pokémon and no explicit target: suspend and let the player click the
// one to switch in (server mat picker, D19). Legality has already guaranteed at
// least one valid bench target.
export function continueRetreat(draft, { playerId, benchInstanceId, discardEnergyIds, events }) {
  const benchRoots = (draft.players[playerId]?.zones?.bench || []).filter(isRoot);
  if (benchInstanceId == null && benchRoots.length > 1) {
    draft.pendingChoice = createPendingChoice({
      player: playerId,
      prompt: 'Retreat: Choose a Benched Pokémon to switch in',
      source: 'retreat',
      options: benchRoots,
      min: 1,
      max: 1,
      stateVersion: draft.stateVersion,
      resumeToken: { effectType: 'retreat', initiatorPlayerId: playerId, discardEnergyIds },
    });
    return;
  }
  applyRetreatSwap(draft, { playerId, benchInstanceId, discardEnergyIds, events });
}

function retreatEnergyUnits(draft, playerId) {
  const player = draft.players[playerId];
  const active = activeOf(player);
  if (!active) return { active: null, costN: 0, units: [] };
  const context = {
    stadiumCard: draft.stadium?.card || draft.stadium || null,
    ...energyProvisionContext(draft, playerId, active),
  };
  const units = player.zones.active
    .filter((c) => c.attachedTo === active.instanceId && isEnergy(c))
    .map((card) => ({
      card,
      entries: expandEnergyEntries([serverEnergyDescriptor(card, context)]),
    }));
  return { active, costN: computeEffectiveRetreatCost(draft, active, playerId), units };
}

// The player picks which Energy pays the Retreat Cost (rules: the retreating player
// chooses). Asked only when the pick matters: the attached Energy is not all the same
// card and there is more than the cost needs.
function offerRetreatEnergyChoice(draft, playerId, payload) {
  const { costN, units } = retreatEnergyUnits(draft, playerId);
  if (costN <= 0) return false;
  const total = units.reduce((sum, u) => sum + u.entries.length, 0);
  const names = new Set(units.map((u) => u.card.name));
  if (total <= costN || names.size < 2) return false;
  const allSingle = units.every((u) => u.entries.length === 1);
  draft.pendingChoice = createPendingChoice({
    player: playerId,
    prompt: `Retreat: Choose Energy to discard (cost ${costN})`,
    source: 'retreat',
    options: units.map((u) => u.card),
    min: allSingle ? costN : 1,
    max: Math.min(costN, units.length),
    stateVersion: draft.stateVersion,
    resumeToken: {
      effectType: 'retreatEnergy',
      initiatorPlayerId: playerId,
      benchInstanceId: payload?.benchInstanceId ?? null,
    },
  });
  return true;
}

// The picked Energy covers the cost, and dropping any one of them would not.
export function isExactRetreatPayment(draft, playerId, pickedIds) {
  if (pickedIds.length === 0 || new Set(pickedIds).size !== pickedIds.length) return false;
  const { costN, units } = retreatEnergyUnits(draft, playerId);
  const picked = pickedIds.map((id) => units.find((u) => u.card.instanceId === id));
  if (picked.some((u) => !u)) return false;
  const cost = new Array(costN).fill('Colorless');
  const pays = (list) => canPayAttackCost(list.flatMap((u) => u.entries), cost);
  if (!pays(picked)) return false;
  return picked.every((_, i) => !pays(picked.filter((__, j) => j !== i)));
}

/**
 * What a Pokémon loses on becoming Benched: Special Conditions, "can't attack / can't retreat"
 * effects and movement markers. Retreat, and a role-swap Stadium flipping roles (design 094 R7).
 * @param {object} card the Pokémon's root
 */
export function benchCleanup(card) {
  if (!card) return;
  clearConditions(card);
  delete card.cannotAttackUntilTurn;
  delete card.cannotAttackAttackName;
  delete card.cannotRetreatUntilTurn;
  clearMovementMarkers(card);
}

/**
 * Applies an already-legal retreat: pays the Energy cost and swaps the Active with the
 * chosen Benched Pokémon. Pure; legality (turn, conditions, cost, bench non-empty) is
 * validated by the command gate before this runs. Shared by the direct `retreat` command
 * and the `retreat` PendingChoice resume path, so a player with 2+ Benched Pokémon can
 * click the one to switch in (design 017 / D19).
 */
/**
 * Design 075 slice 19: a Retreat pays exactly — a selection that covers the cost with a card
 * to spare is refused (compendium 837, 2127); one Double Colorless may pay a cost of 1.
 * @param {number} cost The effective Retreat Cost
 * @param {number[]} unitsPerCard How many Energy each selected card provides
 * @returns {string|null}
 */
export function retreatPaymentBlockReason(cost, unitsPerCard = []) {
  if (unitsPerCard.length === 0) return null;
  const total = unitsPerCard.reduce((sum, units) => sum + units, 0);
  if (total <= cost) return null;
  const spare = unitsPerCard.some((units) => total - units >= cost);
  return spare ? `Discard only what the Retreat Cost needs (costs ${cost}).` : null;
}

/**
 * Discards one Energy paid for Retreat. A Special Energy's own discard rule still applies
 * (Recycle Energy goes to the hand, design 075 slice 17, compendium 690).
 */
function discardRetreatEnergy(draft, { player, playerId, active, card, toHand, events }) {
  const redirect = toHand ? 'hand' : resolveSpecialEnergyDiscard(draft, {
    energy: card,
    host: active,
    hostTop: inPlayView(draft, active),
    hostPlayerId: playerId,
    hostZoneId: 'active',
  });
  const zone = player.zones.active;
  zone.splice(zone.indexOf(card), 1);
  card.attachedTo = null;
  let to = 'hand';
  if (redirect === 'hand') player.zones.hand.push(card);
  else to = discardCardToPlayerZone(player, card);
  events.push({ type: 'cardMoved', instanceId: card.instanceId, from: 'active', to, playerId });
}

export function applyRetreatSwap(
  draft,
  { playerId, benchInstanceId = null, discardEnergyIds = [], events }
) {
  const player = draft.players[playerId];
  const active = activeOf(player);
  if (!player || !active) return;
  const costN = computeEffectiveRetreatCost(draft, active, playerId);
  const shownStadium = stadiumFor(draft, playerId);
  const stadiumCard = shownStadium?.card || shownStadium || null;
  const toHand = toolRetreatEnergyToHand(active, player.zones.active, {
    blockTools: isStadiumToolNegation(stadiumCard),
    stadium: stadiumCard,
  });
  // Discard energy cost
  if (Array.isArray(discardEnergyIds) && discardEnergyIds.length > 0) {
    for (const id of discardEnergyIds) {
      const card = player.zones.active.find((c) => c.instanceId === id);
      if (card) discardRetreatEnergy(draft, { player, playerId, active, card, toHand, events });
    }
  } else if (costN > 0) {
    const attachedEnergy = player.zones.active.filter((c) => c.attachedTo === active.instanceId && isEnergy(c));
    for (const card of attachedEnergy.reverse().slice(0, costN)) {
      discardRetreatEnergy(draft, { player, playerId, active, card, toHand, events });
    }
  }

  // Bench swap
  let benchPokemon = null;
  if (benchInstanceId != null) {
    benchPokemon = player.zones.bench.find(
      (c) => c.instanceId === benchInstanceId
    );
  } else {
    benchPokemon = player.zones.bench.find(isRoot);
  }

  if (active && benchPokemon) {
    // Move active + attachments to bench
    moveStackBetweenZones(player.zones.active, player.zones.bench, active.instanceId);
    // Move benchPokemon + attachments to active
    moveStackBetweenZones(player.zones.bench, player.zones.active, benchPokemon.instanceId);

    // Stadium on-switch triggers (Spikemuth: damage the Pokémon moving to the
    // Bench) run before the outgoing Pokémon's conditions are cleared.
    applyStadiumSwitchTriggers(draft, {
      switchedOut: active,
      switchedIn: benchPokemon,
      switchedOutPlayerId: playerId,
      switchedInPlayerId: playerId,
      viaTrainer: false,
      duringOwnersTurn: true,
      events,
    });

    benchCleanup(active);
    benchPokemon.movedToActiveTurn = Math.max(1, Number(draft.turn?.number) || 1);

    if (!player.flags) player.flags = {};
    player.flags.retreatedThisTurn = true;
    player.flags.retreatsThisTurn = (player.flags.retreatsThisTurn || 0) + 1;

    events.push({
      type: 'cardRetreated',
      activeId: active.instanceId,
      promotedId: benchPokemon.instanceId,
      playerId,
    });
    for (const { condition } of opponentRetreatConditions(abilitySideContext(draft, playerId))) {
      if (addConditionInPlay(draft, benchPokemon, condition)) events.push(conditionsUpdatedEvent(benchPokemon, condition));
    }
  }
}

export function retreatCommand({ draft, playerId, payload, events, activeRng }) {
  const player = draft.players[playerId];

  // Mirage Stadium: the retreat costs a coin flip. Tails leaves the Active
  // unable to retreat this turn and no Energy is discarded.
  const mirage = stadiumRetreatCoin(draft.stadium?.card || draft.stadium);
  if (mirage) {
    const activeMon = activeOf(player);
    const face = flipCoin(activeRng);
    events.push({ type: 'coinFlipped', playerId, face, source: mirage.source });
    if (face === 'tails') {
      if (activeMon) activeMon.cannotRetreatUntilTurn = draft.turn.number;
      events.push({
        type: 'retreatBlocked',
        playerId,
        instanceId: activeMon?.instanceId ?? null,
        source: mirage.source,
      });
      return;
    }
  }

  const chosenEnergyIds = Array.isArray(payload?.discardEnergyIds)
    ? payload.discardEnergyIds
    : [];
  if (chosenEnergyIds.length === 0 && offerRetreatEnergyChoice(draft, playerId, payload)) return;
  continueRetreat(draft, {
    playerId,
    benchInstanceId: payload?.benchInstanceId ?? null,
    discardEnergyIds: chosenEnergyIds,
    events,
  });
}
