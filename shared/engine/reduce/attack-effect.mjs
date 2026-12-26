/**
 * @file The attack effect phase (resolveAttackEffectPhase) and its tail (finishAttackTail), with
 * the helpers only they use. Split out of reduce.mjs (design 073 B, I250); reduce.mjs stays the
 * public entry.
 */

import { discardCurrentStadium } from '../effects/trainer.mjs';
import { isDrawLocked } from '../rules/draw-lock.mjs';
import { findCard, discardCardToPlayerZone } from '../state.mjs';
import { isEnergy, isPokemon } from '../cards.mjs';
import { flipCoin } from '../rng.mjs';
import {
  drawCount, parseAttackDamage, allBenchDamage, benchSpreadPerDiscard, benchSpreadPerAttachedEnergy, eachPokemonDamage, ownBenchDamage,
  computedCounterClause, targetClauseGate, parseAttackSearchClause, parsePrizeOnKo,
  prizeFilterMatches, discardEnergyScaling, discardedCountType, deckMillScaling, deckRevealScaling,
  attachDiscardToBenchSpread, returnEnergyBonusClause, eachDamageReduction,
} from '../rules/damage-parser.mjs';
import { countUnit, normalizeUnit } from '../rules/scaling-count.mjs';
import { optionalCostBonusClause } from '../rules/optional-cost-bonus.mjs';
import { matchesSearch } from '../rules/search-match.mjs';
import {
  attachedTrainerDamageReduction, hasAttachedTrainerEffect,
} from '../rules/legacy-attached-trainer.mjs';
import { buildServerAttackContext } from '../rules/attack-damage-context.mjs';
import { evaluateToolKoPrevention, attachedToolOnDamageEffects , applyToolDamageReduction,} from '../rules/tool-combat.mjs';
import { stadiumAttackCoinModifier } from '../rules/stadium-triggers.mjs';
import { turnDamageBonusAfterWR } from '../rules/turn-damage-bonus.mjs';
import {
  abilityHandDiscardProtector,
  extraAttackAvailable,
  healBlockedByAbility,
  abilityMirrorCounter,
  abilityDamagedOwnBenchCounters,
  abilityDamagedReturnsAttackerEnergy,
  abilityLostZoneKnockouts,
  abilityAttackStatuses,
  abilityExtraTypes,
  sideContextFor,
  benchLimitOfSide,
} from '../rules/ability-combat.mjs';
import { isExCard, isGxCard } from '../rules/card-classify.mjs';
import { parseOnDamageAbilities, parseOnDamageStatus, parseOnAttackedSwitch, parseOnDamageDraw } from '../rules/ability-triggers.mjs';
import { drawCards } from '../effects/trainer-steps.mjs';
import { textRevealsPicks } from '../rules/reveal-picks.mjs';
import { createPendingChoice } from '../effects/executor.mjs';
import { eachFilterMatches } from '../rules/each-filter.mjs';
import { normalizeAttackText } from '../rules/attack-steps.mjs';
import {
  parseAttackCondition, parseAttackUseGate, attackConditionMet, parseConditionClause,
} from '../rules/attack-conditions.mjs';
import {
  markersBlockCondition, markersPreventEffects, parseDamageImmunity,
} from '../rules/attack-markers.mjs';
import { hasSpecialEnergyEffectShield, isSpecialEnergyCard } from '../rules/special-energy-parse.mjs';
import { resolveAttachedEnergyType } from '../rules/energy-effects.mjs';
import { runSpecialEnergyTriggers, resolveAttackEnergyDiscard } from '../effects/special-energy.mjs';
import { stadiumBlocksHealing, stadiumBlocksStatusApplicationFor } from '../rules/stadium-effects.mjs';
import { addConditionInPlay, hasCondition, setPoisonCounters, setBurnCounters } from '../rules/special-conditions.mjs';
import { parseNextTurnLock, parseAttackEnergyDiscard } from '../rules/attack-effects.mjs';
import { parseAttackStatusBranches, statusesFromBranches, poisonCheckupClause, burnCheckupCounters } from '../rules/attack-status.mjs';
import { stepExtraEnergySatisfied } from '../effects/attack-steps.mjs';
import {
  benchTargets, discardCardFromPlayerZone, activeAttackMarkers, inPlayView, cardEffectiveHp,
  conditionsUpdatedEvent, isGameConcluded, abilitySideContext, shuffleDeckWithRng,
  onlyPokemonInPlay, energyProvisionContext,
} from './shared.mjs';
import {
  endTurnAfterFailedAttack, spendGxAttack, spendVstarAttack, withSelfNamedAttack, ninjaTrickSwitch,
} from './attack.mjs';
import {
  damageBenchedPokemon, abilityEffectShield, resolveAttackTargetClause, attackTargetOptions, holderShieldPreventsDamage,
  energyAttackerShieldPrevents,
  computedCounterTarget, distributedPrompt, targetPlayerOf, legacyModifiedDamage,
  applyRetaliation, applyAttackTargets, defendingPokemonDamage, attackEnergyUnits,
  markDamagedOpponentActive,
  chosenTargetPerUnitCount, queueOrSettleKnockout, takeActiveEffectDealt,
} from './attack-damage.mjs';
import {
  buildAttackSearchChoice, discardScalingGroups, discardGroupToken,
  revealDeckTopForAttack, millFilterMatches, millDecksForAttack, raiseSpreadAttachChoice,
  attachMilledCards, attachedEnergyCardsFor, optionalCostOffer, returnAttackerToHand,
  HEAL_STEP_TYPES, planAttackSteps, runAttackSteps, afterYouAttackAbilitySteps, payDeferredAttackCosts,
  energyUnits,
} from './attack-steps.mjs';
import { handleKnockout, resolveDamageCounterKnockouts } from './knockout.mjs';
import { beginTurnEnd, advanceTurn } from './turn.mjs';
import { computeEffectiveRetreatCost } from './retreat.mjs';
import { activeOf, isRoot, rootsIn } from '../pokemon-in-play.mjs';

/**
 * Recoil through the attacker's own Weakness and Resistance (design 075 slice 18, compendium
 * 620, 324). Its types include the ones its Abilities add (Golurk Double Type). Modern Weakness
 * multiplies (×2); a WotC flat Weakness (+20/+30) adds.
 */
function selfWeaknessResistance(draft, playerId, self, amount) {
  if (!(amount > 0) || !self) return amount;
  const types = [...(self.types || []), ...abilityExtraTypes(self, abilitySideContext(draft, playerId))].map((t) =>
    String(t).toLowerCase()
  );
  const hits = (entry) => entry?.type && types.includes(String(entry.type).toLowerCase());
  let damage = amount;
  if (hits(self.weakness)) {
    const value = Number(self.weakness.value) || 2;
    damage = value <= 2 ? damage * Math.max(1, value) : damage + value;
  }
  if (hits(self.resistance)) damage -= Math.abs(Number(self.resistance.value) || 0);
  return Math.max(0, damage);
}

/**
 * Charity's choices for `damage`: no reduction, every multiple of 10 below it, and all of it
 * ("reduce that damage by any amount (rounded to the nearest 10)").
 */
function charityReductionAmounts(damage) {
  const amounts = [];
  for (let amount = 0; amount < damage; amount += 10) amounts.push(amount);
  amounts.push(damage);
  return amounts;
}

/** The defending player's flip for a surviveKnockOutCoin marker: true on heads. */
function survivesOnCoin(activeRng, playerId, events) {
  const coin = activeRng.next() < 0.5 ? 'heads' : 'tails';
  events.push({ type: 'attackMarkerCoinFlipped', kind: 'surviveKnockOutCoin', playerId, coin });
  return coin === 'heads';
}

// The bench zone of the player's first Benched Pokémon (Handheld Fan's destination).
function firstBenchRootZone(state, playerId) {
  const bench = state.players?.[playerId]?.zones?.bench || [];
  return bench.some(isRoot) ? bench : null;
}

// Giratina Broken-space Blow (pl1-27) is printed on TCGdex without the "it": "all cards attached to in".
const LOST_ZONE_KNOCKOUT =
  /knocked out by (?:damage from )?this (?:attack|damage), put (?:that pokémon|your opponent's active pokémon) and all cards attached to(?: it)? in the lost zone instead of (?:discarding it|the discard pile)/;

/** Per status branch: whether its printed board condition holds now (null for other branches). */
function statusConditionResults(draft, ctx, branches) {
  if (!branches.some((branch) => branch.when?.condition)) return [];
  const conditionCtx = statusConditionCtx(draft, ctx);
  return branches.map((branch) =>
    branch.when?.condition ? attackConditionMet(branch.when.condition, conditionCtx) : null
  );
}

// "If you discarded a Pokémon Tool card in this way, … is now Paralyzed" (Pachirisu Overshort,
// sm8-80) reads what this attack's before-damage step discarded, so it is read after that step.
const READ_AFTER_BEFORE_STEPS = new Set(['discardedCardIs']);

function statusConditionCtx(draft, ctx) {
  const { attacker, defender, attackerView, playerId, defenderPlayerId, coin, headsCount } = ctx;
  return buildServerAttackContext(draft, {
    attackerPlayerId: playerId,
    defenderPlayerId,
    attacker,
    defender,
    attackerView,
    attack: ctx.attack,
    defenderView: defender ? inPlayView(draft, defender) : null,
    coin,
    headsCount,
    optionalCostPaid: ctx.optionalCostPaid,
  });
}

const ENERGY_LETTER_TYPES = {
  G: 'grass', R: 'fire', W: 'water', L: 'lightning', P: 'psychic',
  F: 'fighting', D: 'darkness', M: 'metal', N: 'dragon', Y: 'fairy', C: 'colorless',
};

function energyCardIsOfType(card, wanted) {
  const names = [card.energyType, ...(card.types || []), String(card.name || '').replace(/\s*energy.*/i, '')];
  return names.some((n) => {
    const t = String(n || '').toLowerCase().replace(/^basic /, '');
    return (t === 'dark' ? 'darkness' : t) === wanted;
  });
}

// Energy attached to one Pokémon, of one printed type ('' counts every Energy card).
function attachedEnergyCount(draft, root, letter) {
  const ref = findCard(draft, root.instanceId);
  if (!ref) return 0;
  const wanted = letter ? ENERGY_LETTER_TYPES[letter] : null;
  return (ref.player.zones[ref.zoneId] || []).filter(
    (c) => c.attachedTo === root.instanceId && isEnergy(c) && (!wanted || energyCardIsOfType(c, wanted))
  ).length;
}

/** Energy cards of one printed type ("{M}") attached to an in-play Pokémon. */
function attachedEnergyOfType(draft, root, letter) {
  const ref = root ? findCard(draft, root.instanceId) : null;
  const wanted = ENERGY_LETTER_TYPES[letter];
  if (!ref || !wanted) return 0;
  return (ref.player.zones[ref.zoneId] || []).filter(
    (c) => c.attachedTo === root.instanceId && isEnergy(c) && energyCardIsOfType(c, wanted)
  ).length;
}

// Dusknoir Night Spin: "… done to Dusknoir by your opponent's Pokémon that has 2 or less Energy
// attached to it" — marker filters (attack-markers.mjs attackerMatchesFilter) read the attacker's
// attached Energy cards as the attack's effects resolve. Counts Energy *units* (a Double Colorless
// or other double-provider counts as 2), not Energy cards.
// Bronzong Heavy Potential reads each opponent Pokémon's Retreat Cost "after applying effects"
// (I194); the executor cannot import this reducer, so the cost is stamped on the root here.
function stampOpponentRetreatCosts(draft, oppId) {
  const opponent = draft.players?.[oppId];
  if (!opponent) return;
  for (const zoneId of ['active', 'bench']) {
    for (const root of (opponent.zones?.[zoneId] || []).filter(isRoot)) {
      root.effectiveRetreatCost = computeEffectiveRetreatCost(draft, root, oppId, { zoneId });
    }
  }
}

function stampAttackEnergyCount(draft, attacker, attackerView) {
  const count = attackEnergyUnits(draft, attacker);
  if (count == null) return;
  attacker.attackEnergyCount = count;
  if (attackerView && attackerView !== attacker) attackerView.attackEnergyCount = count;
}

// A typed special Energy ("Nitro {R} Energy") counts as the type it provides.
const energyOfType = (energyType) => (card) => {
  if (!energyType) return true;
  const provided = resolveAttachedEnergyType(card).toLowerCase();
  const wanted = energyType.toLowerCase();
  if (provided === wanted || (provided === 'darkness' && wanted === 'dark')) return true;
  const ty = card.energyType || card.name?.replace(/\s*Energy.*/i, '');
  if (ty && ty.toLowerCase().includes(wanted)) return true;
  // Rainbow Energy is a {P} Energy for "Discard all {P} Energy" (design 075 slice 17, compendium 1776, 687).
  return matchesSearch(card, `${energyType} Energy`);
};

const attachedEnergiesOf = (draft, playerId, attacker) =>
  (draft.players[playerId]?.zones?.active || []).filter((c) => c.attachedTo === attacker.instanceId && isEnergy(c));

const selfDiscardParts = (spec) => (spec.parts || [spec]);

/** Energy one part of a printed self-discard may take, leaving out cards earlier parts took. */
function selfDiscardPartCandidates(energies, part, taken) {
  return energies
    .filter((c) => !taken.has(c.instanceId))
    .filter(energyOfType(part.energyType))
    .filter((c) => !part.special || isSpecialEnergyCard(c));
}

// Interchangeable cards (three Basic {M} Energy) leave nothing to choose.
const energyIdentity = (card) => `${card.name}|${resolveAttachedEnergyType(card)}|${isSpecialEnergyCard(card)}`;

// A printed self-discard counts Energy, not cards: one Double Turbo is "2 Energy" (compendium 652).
function selfDiscardUnits(draft, playerId, attacker) {
  const context = {
    stadiumCard: draft.stadium?.card || draft.stadium || null,
    ...energyProvisionContext(draft, playerId, attacker),
  };
  return (card, part) => energyUnits(card, { energyType: part.energyType }, context);
}

const totalUnits = (cards, part, units) => cards.reduce((sum, card) => sum + units(card, part), 0);

/** The picked cards plus as few more as reach the part's Energy, single-Energy cards first. */
function fillSelfDiscard(chosen, candidates, part, units) {
  const out = chosen.slice(0, part.count);
  const rest = candidates.filter((c) => !out.includes(c)).sort((a, b) => units(a, part) - units(b, part));
  for (const card of rest) {
    if (totalUnits(out, part, units) >= part.count) break;
    out.push(card);
  }
  return out;
}

/** The fewest of these cards that reach the part's Energy. */
function fewestSelfDiscards(candidates, part, units) {
  const largestFirst = [...candidates].sort((a, b) => units(b, part) - units(a, part));
  let total = 0;
  let cards = 0;
  while (cards < largestFirst.length && total < part.count) total += units(largestFirst[cards++], part);
  return cards;
}

/**
 * "Discard 2 Energy from this Pokémon" (Kartana Paper Cut): which Energy goes is the attacking
 * player's choice. Asks, before damage, for the first part that has a real choice and no answer
 * yet; returns true while that prompt is open. Picks travel on resumeBase so later prompts keep
 * them; the Phase 3 discard reads them. A part with no choice is filled at discard time.
 */
function askSelfDiscardPicks(draft, { spec, playerId, attacker, attack, resumeBase, picks }) {
  if (!spec || spec.all || !attacker) return false;
  const energies = attachedEnergiesOf(draft, playerId, attacker);
  const parts = selfDiscardParts(spec);
  const units = selfDiscardUnits(draft, playerId, attacker);
  const taken = new Set();
  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index];
    const candidates = selfDiscardPartCandidates(energies, part, taken);
    if (Array.isArray(picks[index])) {
      for (const id of picks[index]) taken.add(id);
      continue;
    }
    const choice = totalUnits(candidates, part, units) > part.count &&
      new Set(candidates.map(energyIdentity)).size > 1;
    if (!choice) {
      for (const card of fillSelfDiscard([], candidates, part, units)) taken.add(card.instanceId);
      continue;
    }
    const max = Math.min(part.count, candidates.length);
    const typeLabel = part.special ? 'Special Energy' : `${part.energyType ? `${part.energyType} ` : ''}Energy`;
    draft.pendingChoice = createPendingChoice({
      player: playerId,
      source: 'attack',
      prompt: `${attack.name}: choose ${part.count} ${typeLabel} to discard from this Pokémon.`,
      options: candidates.map((c) => ({ instanceId: c.instanceId, name: c.name, src: c.src || '', type: c.type || 'Energy' })),
      min: fewestSelfDiscards(candidates, part, units),
      max,
      resumeToken: {
        ...resumeBase,
        effectType: 'attackSelfEnergyDiscard',
        selfDiscardPicks: picks,
        partIndex: index,
        count: max,
        allowedIds: candidates.map((c) => c.instanceId),
      },
    });
    return true;
  }
  return false;
}

/** The attacker's Energy a printed self-discard removes: the player's picks, else the first matches. */
function selfDiscardCards(draft, { spec, playerId, attacker, picks = [] }) {
  const energies = attachedEnergiesOf(draft, playerId, attacker);
  if (spec.all) return energies;
  const units = selfDiscardUnits(draft, playerId, attacker);
  const taken = new Set();
  const out = [];
  selfDiscardParts(spec).forEach((part, index) => {
    const candidates = selfDiscardPartCandidates(energies, part, taken);
    const chosen = Array.isArray(picks[index])
      ? candidates.filter((c) => picks[index].includes(c.instanceId))
      : [];
    const cards = fillSelfDiscard(chosen, candidates, part, units);
    for (const card of cards) taken.add(card.instanceId);
    out.push(...cards);
  });
  return out;
}

/**
 * Resolves the part of an attack that runs after its coins are flipped:
 * printed-text damage, recoil, status, bench/spread damage, searches, and the
 * terminal checkup/turn hand-off. Extracted so Glimwood Tangle can re-enter it
 * with a fresh (or kept) coin result without re-running the confusion check.
 *
 * @param {object} draft Cloned GameState
 * @param {object} ctx Derived attack context (see the call site)
 */
export function resolveAttackEffectPhase(draft, ctx) {
  ctx = withSelfNamedAttack(ctx);
  const {
    playerId,
    activeRng,
    events,
    attacker,
    defenderPlayerId,
    oppId,
    attack,
    attackerPlayer,
    attackerView,
    coin,
    headsCount,
    flips,
  } = ctx;

  let { defender } = ctx;
  stampAttackEnergyCount(draft, attacker, attackerView);
  stampOpponentRetreatCosts(draft, oppId);

  // A printed whole-attack condition ("If …, this attack does nothing", design 036 A1) gates the
  // damage and every effect step, so it resolves before any of them. It runs once per attack:
  // a resumed effect phase carries `conditionChecked` so a before-damage step cannot flip it.
  if (!ctx.conditionChecked) {
    const selfName = attackerView?.name || attacker?.name;
    // Smeargle Sketch copies "except for … anything else required": its use gate is waived.
    const condition =
      attack?.waivesUseGate && parseAttackUseGate(attack?.text, { selfName })
        ? null
        : parseAttackCondition(attack?.text, { selfName });
    const conditionCtx =
      condition &&
      buildServerAttackContext(draft, {
        attackerPlayerId: playerId,
        defenderPlayerId,
        attacker,
        defender,
        attackerView,
        attack,
        defenderView: defender ? inPlayView(draft, defender) : null,
        coin,
        headsCount,
      });
    if (condition && !attackConditionMet(condition, conditionCtx)) {
      events.push({
        type: 'attackConditionFailed',
        playerId,
        attackerId: attacker?.instanceId ?? null,
        attackName: attack.name,
        condition,
      });
      spendGxAttack(draft, { playerId, attacker, attack, events });
      spendVstarAttack(draft, { playerId, attacker, attack, events });
      endTurnAfterFailedAttack(draft, { playerId, oppId, activeRng, events });
      return;
    }
  }

  // Marks that an attack's effect phase is resolving so on-discard reattach
  // triggers (Boomerang/Burning) fire only for attack-driven discards. Cleared
  // in the applyCommand tail.
  draft.__attackEffectPhase = true;
  // "If … would be Knocked Out by damage from this attack, put that Pokémon and all cards attached
  // to it in the Lost Zone instead of discarding it" (design 036 A12): read by handleKnockout.
  if (
    LOST_ZONE_KNOCKOUT.test(normalizeAttackText(attack?.text, attackerView?.name || attacker?.name)) ||
    abilityLostZoneKnockouts(attackerView, abilitySideContext(draft, playerId))
  ) {
    draft.__attackLostZoneKnockouts = defenderPlayerId;
  }

  // Conditional status clauses (design 036 A10) read the board before the attack's damage
  // ("already has any damage counters on it"); a resumed effect phase keeps that reading.
  const statusBranches = parseAttackStatusBranches(attack?.text, {
    selfName: attackerView?.name || attacker?.name,
  });
  const statusConditionsMet =
    ctx.statusConditionsMet ?? statusConditionResults(draft, ctx, statusBranches);

  const resumeBase = {
    initiatorPlayerId: playerId,
    attackName: attack.name,
    attackerId: attacker?.instanceId ?? null,
    targetInstanceId: defender?.instanceId ?? null,
    coinResult: { coin, headsCount, flips },
    conditionChecked: true,
    statusConditionsMet,
    ...(ctx.copiedAttack ? { copiedAttack: ctx.copiedAttack } : {}),
    // A Stadium discard chosen as an optional cost is still owed after a later choice.
    ...(ctx.stadiumDiscardDeferred ? { stadiumDiscardDeferred: true } : {}),
  };

  // Deck mill: discard from the top of the deck(s) before damage, counting the
  // printed kind. "Up to N" / "you may" first ask how many (option id = count + 1).
  let milledMatches = ctx.milledMatches;
  let milledIds = [];
  const mill = deckMillScaling(attack?.text);
  if (mill?.lookAndChoose && milledMatches === undefined) {
    // Palossand-GX: pick the counted kind from the top N of the opponent's deck.
    const oppPlayer = draft.players[oppId];
    const looked = (oppPlayer?.zones?.deck || []).slice(0, mill.count);
    const options = looked.filter((c) => millFilterMatches(c, mill.filter));
    if (options.length > 0) {
      draft.pendingChoice = createPendingChoice({
        player: playerId,
        source: 'attack',
        prompt: `${attack.name}: discard any number of these cards from your opponent's deck (${mill.perUnit} damage each).`,
        options: options.map((c) => ({
          instanceId: c.instanceId,
          name: c.name,
          src: c.src || '',
          type: c.type || '',
        })),
        min: 0,
        max: options.length,
        resumeToken: {
          ...resumeBase,
          effectType: 'attackMillPick',
          allowedIds: options.map((c) => c.instanceId),
        },
      });
      return;
    }
    shuffleDeckWithRng(oppPlayer, activeRng);
    milledMatches = 0;
  } else if (mill && milledMatches === undefined) {
    const deckSize = draft.players[playerId]?.zones?.deck?.length || 0;
    let millCount = ctx.millCount ?? mill.count;
    if (ctx.millCount === undefined && (mill.upTo || mill.optional) && deckSize > 0) {
      const counts = mill.upTo
        ? Array.from({ length: Math.min(mill.count, deckSize) + 1 }, (_, k) => k)
        : [0, mill.count];
      draft.pendingChoice = createPendingChoice({
        player: playerId,
        source: 'attack',
        prompt: `${attack.name}: how many cards to discard from the top of the deck?`,
        options: counts.map((k) => ({
          instanceId: k + 1,
          name: k === 0 ? "Don't discard" : `Discard ${k}`,
          type: 'option',
        })),
        min: 1,
        max: 1,
        resumeToken: { ...resumeBase, effectType: 'attackMillCount' },
      });
      return;
    }
    milledIds = millDecksForAttack(draft, {
      playerId,
      oppId,
      mill,
      count: millCount,
      events,
    });
    milledMatches = milledIds.length;
  }

  // Deck reveal (Swampert-EX Mud Flood): reveal the top cards, count the printed kind,
  // shuffle them back. Resume tokens carry the count so a later prompt never re-reveals.
  let revealedMatches = ctx.revealedMatches;
  const deckReveal = deckRevealScaling(attack?.text);
  if (deckReveal && revealedMatches === undefined) {
    revealedMatches = revealDeckTopForAttack(draft, { playerId, reveal: deckReveal, activeRng, events });
  }
  if (revealedMatches !== undefined) resumeBase.revealedMatches = revealedMatches;

  // Discard-to-scale: the player picks which Energy to discard before damage —
  // the cards move only AFTER damage (design 075 slice 5, rulings 2423/2002).
  let energyDiscarded = ctx.energyDiscarded;
  let deferredCostMoves = ctx.deferredCostMoves || [];
  const discardScaling = discardEnergyScaling(attack?.text);

  // A printed self-discard ("Discard 2 Energy from this Pokémon"): the player picks before
  // damage; the discard itself still happens after damage (Phase 3).
  const selfDiscardSpec = discardScaling
    ? null
    : parseAttackEnergyDiscard({
        ...attack,
        // Older prints name themselves ("Discard an Energy card attached to Tyranitar").
        text: normalizeAttackText(attack?.text, attackerView?.name || attacker?.name),
      });
  const selfDiscardPicks = [...(ctx.selfDiscardPicks || [])];
  if (askSelfDiscardPicks(draft, { spec: selfDiscardSpec, playerId, attacker, attack, resumeBase, picks: selfDiscardPicks })) {
    return;
  }
  if (selfDiscardPicks.length > 0) resumeBase.selfDiscardPicks = selfDiscardPicks;
  if (discardScaling?.coinGate && energyDiscarded === undefined && coin !== discardScaling.coinGate) {
    energyDiscarded = 0;
  }
  if (discardScaling && energyDiscarded === undefined) {
    const groups = discardScalingGroups(draft, { playerId, attacker, scaling: discardScaling });
    const candidates = groups.flatMap((group) => group.cards);
    const max = Math.max(0, ...groups.map((group) => group.max));
    // "Discard all …" leaves nothing to choose once only one group has Energy to discard.
    if (groups.length === 0) {
      energyDiscarded = 0;
    } else if (groups.length === 1 && groups[0].all) {
      const ids = groups[0].cards.map((c) => c.instanceId);
      // Origin Pulse: "For each {W} Energy discarded in this way" counts only that type of the Energy taken.
      const countedType = discardedCountType(attack.text);
      energyDiscarded = countedType
        ? groups[0].cards.filter((c) => energyCardIsOfType(c, ENERGY_LETTER_TYPES[countedType])).length
        : ids.length;
      deferredCostMoves = [
        ...deferredCostMoves,
        {
          ids,
          destination: discardScaling.destination === 'deck' ? 'deck' : 'discard',
          reason: 'attack-energy-discard',
        },
      ];
    } else if (groups.every((group) => group.all)) {
      // Dragon Burst: the player picks which Energy type to discard in full.
      draft.pendingChoice = createPendingChoice({
        player: playerId,
        source: 'attack',
        prompt: `${attack.name}: choose which Energy to discard.`,
        // Numeric sentinels: the choice validator only accepts integer instanceIds.
        options: groups.map((group, index) => ({
          instanceId: index + 1,
          name: `Discard all ${group.cards.length} ${group.energyType || ''} Energy`.replace(/\s+/g, ' '),
          type: 'option',
        })),
        min: 1,
        max: 1,
        resumeToken: {
          ...resumeBase,
          effectType: 'attackDiscardScale',
          pickGroup: true,
          groups: groups.map(discardGroupToken),
          milledMatches,
        },
      });
      return;
    } else if (max > 0) {
      draft.pendingChoice = createPendingChoice({
        player: playerId,
        source: 'attack',
        prompt: discardScalePrompt(attack, discardScaling),
        options: candidates.map((c) => ({
          instanceId: c.instanceId,
          name: c.name,
          src: c.src || '',
          type: c.type || 'Energy',
        })),
        min: 0,
        max,
        resumeToken: {
          ...resumeBase,
          effectType: 'attackDiscardScale',
          allowedIds: candidates.map((c) => c.instanceId),
          ...(groups.length > 1 ? { groups: groups.map(discardGroupToken) } : {}),
          milledMatches,
          ...(discardScaling.destination ? { destination: discardScaling.destination } : {}),
        },
      });
      return;
    } else {
      energyDiscarded = 0;
    }
  }

  // Arcanine Fire Blow: "flip a number of coins equal to the number of {R} Energy cards you
  // discarded" — these flips follow the discard, so they happen here, not with the attack's coins.
  let { discardFlipHeads } = ctx;
  if (
    discardFlipHeads === undefined &&
    typeof energyDiscarded === 'number' &&
    // Electivire Discharge: "Flip a coin for each {L} Energy you discarded."
    /flip (?:a number of coins equal to the number of|a coin for each) [^.]*you discarded/i.test(attack?.text || '')
  ) {
    const discardFlips = Array.from({ length: Math.min(energyDiscarded, 20) }, () => flipCoin(activeRng));
    discardFlipHeads = discardFlips.filter((face) => face === 'heads').length;
    if (discardFlips.length > 0) {
      events.push({
        type: 'attackCoinFlipped',
        playerId,
        attackName: attack.name,
        coin: null,
        headsCount: discardFlipHeads,
        flips: discardFlips,
      });
    }
  }

  // Optional return-energy-for-damage (Mega Greninja ex — Ninja Spinner): ask
  // before damage so declining still deals the printed base. The Energy moves
  // to hand only when accepted; the +N bonus is resolved by parseAttackDamage
  // from ctx.energyReturned.
  let energyReturned = ctx.energyReturned;
  const returnBonus = returnEnergyBonusClause(attack?.text);
  if (returnBonus && energyReturned === undefined) {
    const candidates = attachedEnergyCardsFor(
      draft,
      playerId,
      attacker,
      returnBonus.energyType
    );
    if (candidates.length > 0) {
      const typeLabel = returnBonus.energyType
        ? `${returnBonus.energyType} Energy`
        : 'Energy';
      draft.pendingChoice = createPendingChoice({
        player: playerId,
        source: 'attack',
        prompt: `${attack.name}: return a ${typeLabel} to your hand for ${returnBonus.bonus} more damage?`,
        // Numeric sentinels: the choice validator only accepts integer instanceIds.
        options: [
          {
            instanceId: 1,
            name: `Yes — +${returnBonus.bonus} damage`,
            type: 'option',
          },
          { instanceId: 2, name: 'No', type: 'option' },
        ],
        min: 1,
        max: 1,
        resumeToken: {
          ...resumeBase,
          effectType: 'attackReturnEnergyBonus',
          energyType: returnBonus.energyType,
        },
      });
      return;
    }
    energyReturned = false;
  }

  // "You may <cost>. If you do, this attack does N more damage." (optional-cost-bonus.mjs):
  // offer the cost before damage; parseAttackDamage reads ctx.optionalCostPaid.
  let { optionalCostPaid, optionalCostCount } = ctx;
  const optionalBonus = optionalCostBonusClause(attack?.text, attackerView?.name || attacker?.name);
  if (optionalBonus && optionalCostPaid === undefined) {
    const offer = optionalCostOffer(draft, { playerId, attacker, attack, clause: optionalBonus });
    if (!offer) {
      // Nothing to pay: a "for each … in this way" count is 0, not the printed per-unit damage
      // (Golem ex Dynamic Roll with no {F} Pokémon on the Bench does 0).
      optionalCostPaid = false;
      optionalCostCount = 0;
    } else {
      draft.pendingChoice = createPendingChoice({
        player: playerId,
        source: 'attack',
        prompt: offer.prompt,
        options: offer.options,
        min: offer.min,
        max: offer.max,
        resumeToken: {
          ...resumeBase,
          effectType: 'attackOptionalCostBonus',
          cost: optionalBonus.cost,
          allowedIds: offer.allowedIds,
          milledMatches,
          energyDiscarded,
          energyReturned,
          discardFlipHeads,
          deferredCostMoves,
        },
      });
      return;
    }
  }

  // "Before doing damage, …" clauses (design 030). A gust there moves the damage to the
  // opponent's new Active Pokémon.
  const attackSteps = planAttackSteps(attack, attackerView || attacker, { coin, headsCount, flips });
  if (attackSteps.before.length > 0) {
    if (!ctx.preStepsDone) {
      // An attach the damage counts starts from 0, so "attached none" reads as paid nothing.
      if (attackSteps.before.some((step) => step.type === 'atkAttach' && step.countsForDamage)) {
        draft.attackAttachedForDamage = 0;
      }
      const done = runAttackSteps(draft, {
        steps: attackSteps.before,
        attackerId: attacker?.instanceId,
        playerId,
        oppId,
        activeRng,
        events,
        context: {
          attack: {
            phase: 'before',
            resume: resumeBase,
            values: { energyDiscarded, milledMatches, energyReturned, optionalCostPaid, optionalCostCount, discardFlipHeads, deferredCostMoves },
          },
        },
      });
      if (!done || isGameConcluded(draft)) return;
    }
    if (attackSteps.before.some((step) => step.type === 'atkGust')) {
      defender = activeOf(draft.players[defenderPlayerId]);
    }
  }
  // Cards a before-damage Lost Zone cost moved (Rotom V Scrap Short). The cost is those
  // attacks' only before-damage step, so it moves in the command that reaches damage.
  // A resumed effect phase (Charity, hand-discard protector) carries the counts in ctx; its own
  // events no longer hold the cost's events.
  const handDiscarded =
    ctx.handDiscarded ??
    (attackSteps.before.some(
      (step) =>
        step.countsForDamage &&
        ['atkDiscardOwnHand', 'atkDiscardHandEnergy', 'atkDiscardBenchEnergy'].includes(step.type)
    )
      ? events
          .filter((e) => e.type === 'cardsDiscarded' && e.forDamage)
          .reduce((total, e) => total + e.cards.length, 0)
      : // "Put any number of Basic Energy cards from your hand into the Lost Zone. This attack does 50
        // damage for each card you discarded in this way": the Lost Zone move is the counted discard.
        attackSteps.before.some((step) => step.countsForDamage && step.type === 'atkLostZoneFromHand')
        ? events
            .filter((e) => e.type === 'cardsLostZoned' && e.forDamage)
            .reduce((total, e) => total + e.count, 0)
        : undefined);
  const lostZoned =
    ctx.lostZoned ??
    (attackSteps.before.some((step) => step.countsForDamage)
      ? events
          .filter((e) => e.type === 'cardsLostZoned' && e.forDamage)
          .reduce((total, e) => total + e.count, 0)
      : undefined);

      const parsed = parseAttackDamage(
        attack,
        attackerView,
        defender ? inPlayView(draft, defender) : {},
        buildServerAttackContext(draft, {
          attackerPlayerId: playerId,
          defenderPlayerId,
          attacker,
          defender,
          attackerView,
          attack,
          defenderView: defender ? inPlayView(draft, defender) : null,
          coin,
          headsCount: discardFlipHeads ?? headsCount,
          energyDiscarded,
          milledMatches,
          energyReturned,
          optionalCostPaid,
          optionalCostCount,
          lostZoned,
          handDiscarded,
          revealedMatches,
        })
      );
      const effectiveAttack =
        parsed.total !== parsed.base
          ? { ...attack, damage: parsed.total }
          : attack;
      if (parsed.notes.length > 0) {
        events.push({
          type: 'attackDamageScaled',
          playerId,
          attackName: attack.name,
          base: parsed.base,
          total: parsed.total,
          notes: [...parsed.notes],
          resolved: parsed.resolved,
        });
      }

      let dmgDealt = 0;
      let weaknessApplied = false;
      let stadiumSelfDamage = 0;
      let defenderKnockedOut = false;
      if (attacker && defender) {
        const {
          result: dmgResult,
          abilityReads,
          attackerView,
          defenderView,
          attackerZoneCards,
          defenderZoneCards,
          defenderInPlayCards,
        } = defendingPokemonDamage(draft, { playerId, defenderPlayerId, attacker, defender, attack: effectiveAttack });
        dmgDealt = dmgResult.total;
        weaknessApplied = dmgResult.multiplier > 1 || dmgResult.flat > 0;
        // Dragapult Infiltrator: heads on the flip prevents this attack's damage to the holder.
        if (dmgDealt > 0 && !abilityReads.ignoresDefenderAbilities && holderShieldPreventsDamage(draft, defender, defenderPlayerId, activeRng, events)) {
          dmgDealt = 0;
          dmgResult.prevented = true;
        }

        // Palossand Water Compaction: an attacker with the printed Energy deals nothing; the holder heals.
        if (
          dmgDealt > 0 &&
          !abilityReads.ignoresDefenderAbilities &&
          energyAttackerShieldPrevents(draft, defender, defenderPlayerId, attacker, playerId, events)
        ) {
          dmgDealt = 0;
          dmgResult.prevented = true;
        }

        // Flygon ex Psychic Protector: before the damage lands the defending player may discard
        // up to N cards from their hand, each reducing it by M. The attack suspends on that
        // player's choice and re-enters here with `protectorDiscarded` settled.
        const protector =
          dmgDealt > 0 && !dmgResult.prevented
            ? abilityHandDiscardProtector(defenderView, {
                sideCards: defenderInPlayCards,
                opponentSideCards: [
                  ...attackerZoneCards,
                  ...(draft.players[playerId]?.zones?.bench || []),
                ],
                sideActive: defenderZoneCards,
                opponentActive: attackerZoneCards,
                turnNumber: draft.turn?.number,
              })
            : null;
        const defenderHand = draft.players[defenderPlayerId]?.zones?.hand || [];
        if (protector && ctx.protectorDiscarded === undefined && defenderHand.length > 0) {
          draft.pendingChoice = createPendingChoice({
            player: defenderPlayerId,
            source: 'ability',
            prompt: `${defenderView.name || 'Your Pokémon'} is being damaged by ${attack.name}: discard up to ${protector.max} cards from your hand to reduce the damage by ${protector.perCard} each?`,
            options: defenderHand.map((c) => ({
              instanceId: c.instanceId,
              name: c.name,
              src: c.src || '',
              type: c.type || '',
            })),
            min: 0,
            max: Math.min(protector.max, defenderHand.length),
            resumeToken: {
              ...resumeBase,
              effectType: 'attackHandDiscardProtector',
              targetInstanceId: defender.instanceId,
              values: {
                energyDiscarded,
                milledMatches,
                revealedMatches,
                energyReturned,
                optionalCostPaid,
                optionalCostCount,
                discardFlipHeads,
                handDiscarded,
                lostZoned,
                preStepsDone: true,
                deferredCostMoves,
              },
            },
          });
          return;
        }
        const protectorReduction = protector ? (ctx.protectorDiscarded || 0) * protector.perCard : 0;

        // Vermilion City Gym: Lt. Surge's Pokémon flip when attacking. Heads adds
        // 10 damage after Weakness/Resistance when the attack does damage; tails
        // deals 10 to the attacker in addition to the attack. The printed "may
        // flip" is auto-flipped (no optional-coin protocol exists). A Charity pause
        // re-enters with the face already flipped (`vermilionFace`).
        const vermilion = stadiumAttackCoinModifier(
          draft.stadium?.card || draft.stadium,
          { attacker: attackerView }
        );
        // Misty gym1-18: +20 after Weakness/Resistance to an attack by a Pokémon with Misty in its
        // name that does damage to the Defending Pokémon.
        const afterWrBonus = turnDamageBonusAfterWR(draft.players[playerId]?.flags?.turnDamageBonuses, attackerView);
        if (afterWrBonus > 0 && dmgDealt > 0 && !abilityReads.ignoresAttackerBoosts) dmgDealt += afterWrBonus;
        let vermilionFace = ctx.vermilionFace;
        if (vermilion) {
          if (vermilionFace === undefined) {
            vermilionFace = activeRng.next() < 0.5 ? 'heads' : 'tails';
            events.push({ type: 'coinFlipped', playerId, face: vermilionFace, source: vermilion.source });
          }
          if (vermilionFace === 'heads') {
            if (dmgDealt > 0) dmgDealt += vermilion.headsBonus;
          } else {
            stadiumSelfDamage = vermilion.tailsSelfDamage;
          }
        }

        // Charity (gym1-99): "If that Pokémon attacks and does damage to the Defending Pokémon,
        // you may reduce that damage by any amount (rounded to the nearest 10)." The attacker picks
        // before the damage lands, from the damage after every after-W/R bonus above; the attack
        // re-enters here with `charityReduction` settled.
        const charityMax = dmgResult.prevented ? 0 : Math.max(0, dmgDealt - protectorReduction);
        if (
          charityMax > 0 &&
          ctx.charityReduction === undefined &&
          hasAttachedTrainerEffect(attackerZoneCards, attacker, 'optionalDamageReduction')
        ) {
          draft.pendingChoice = createPendingChoice({
            player: playerId,
            source: 'trainer',
            prompt: `${attack.name}: Charity lets you reduce the ${charityMax} damage to ${defenderView.name || 'the Defending Pokémon'}. Reduce it by how much?`,
            options: charityReductionAmounts(charityMax).map((amount, index) => ({
              instanceId: index + 1,
              name: amount === 0 ? 'Do not reduce' : `Reduce by ${amount}`,
              type: 'option',
            })),
            min: 1,
            max: 1,
            resumeToken: {
              ...resumeBase,
              effectType: 'attackCharityReduction',
              charityAmounts: charityReductionAmounts(charityMax),
              targetInstanceId: defender.instanceId,
              values: {
                energyDiscarded,
                milledMatches,
                revealedMatches,
                energyReturned,
                optionalCostPaid,
                optionalCostCount,
                discardFlipHeads,
                handDiscarded,
                lostZoned,
                preStepsDone: true,
                deferredCostMoves,
                ...(ctx.protectorDiscarded !== undefined ? { protectorDiscarded: ctx.protectorDiscarded } : {}),
                ...(vermilionFace !== undefined ? { vermilionFace } : {}),
              },
            },
          });
          return;
        }

        if (protectorReduction > 0 && dmgDealt > 0) {
          dmgDealt = Math.max(0, dmgDealt - protectorReduction);
          events.push({
            type: 'damageReducedByDiscard',
            instanceId: defender.instanceId,
            playerId: defenderPlayerId,
            discarded: ctx.protectorDiscarded,
            reduction: protectorReduction,
          });
        }

        if (ctx.charityReduction > 0 && dmgDealt > 0) {
          const reduction = Math.min(dmgDealt, ctx.charityReduction);
          dmgDealt -= reduction;
          events.push({
            type: 'damageReducedByAttacker',
            instanceId: defender.instanceId,
            playerId,
            reduction,
            source: 'Charity',
          });
        }

        if (dmgResult.prevented) {
          events.push({
            type: 'damagePrevented',
            instanceId: defender.instanceId,
            attackerInstanceId: attacker.instanceId,
            attackName: effectiveAttack?.name,
          });
        }

        // Read before damage lands: a Knock Out takes the markers with the card.
        const defenderMarkers = activeAttackMarkers(draft, defenderPlayerId, defender);
        const surviveOnHeads = defenderMarkers.some((m) => m.kind === 'surviveKnockOutCoin');
        // Acme of Heroism-GX (design 048): no coin — survive at 10 HP for the turn window.
        const surviveAt10 = defenderMarkers.some((m) => m.kind === 'surviveKnockOutHp10');

        // Design 075 slice 9: the defender's on-damage triggers (reactive Tools,
        // Thorns, retaliation) resolve AFTER the attack's own effect steps, and
        // the Knockout itself is queued (runDefenderOnDamageTriggers +
        // resolvePendingAttackKos at finishAttackTail; rulings 1925, 2091, 587).
        if (dmgDealt > 0) {
          markDamagedOpponentActive(draft, attacker);
          // "If this Pokémon was damaged by an attack during your opponent's last turn, this
          // attack does that much more damage" (Conkeldurr V / Mega Heracross ex Counter).
          // Heatran GX Flash Fire reads the Energy types the attacker had when it hit.
          defender.attackDamageTaken = {
            turn: Number(draft.turn?.number) || 1,
            amount: dmgDealt,
            attackerEnergyTypes: attackerZoneCards
              .filter((c) => c.attachedTo === attacker.instanceId && isEnergy(c))
              .map((c) => resolveAttachedEnergyType(c).toLowerCase()),
          };
          // Special-energy reactions to being damaged (Spiky/Horror/Dangerous
          // Energy, Lucky Energy). Resolved before the KO sweep so an energy on
          // a Pokémon that is Knocked Out still fires ("even if Knocked Out").
          const defenderZoneRef = findCard(draft, defender.instanceId);
          runSpecialEnergyTriggers(draft, {
            trigger: 'damaged',
            host: defender,
            hostTop: inPlayView(draft, defender),
            hostPlayerId: defenderPlayerId,
            hostZoneId: defenderZoneRef?.zoneId || 'active',
            attacker,
            attackerPlayerId: playerId,
            events,
          });

          const koHp = cardEffectiveHp(draft, defender, defenderPlayerId);
          // Aegislash Ticking Knock Out: damaged by an attack while marked, it is Knocked Out.
          if (koHp > 0 && defenderMarkers.some((m) => m.kind === 'koIfDamaged')) {
            dmgDealt = Math.max(dmgDealt, koHp - (defender.damage || 0));
          }
          const wouldKo = koHp > 0 && (defender.damage || 0) + dmgDealt >= koHp;

          if (wouldKo) {
            const koEval = evaluateToolKoPrevention(
              defender,
              defenderZoneCards,
              {
                currentDamage: defender.damage || 0,
                incomingDamage: dmgDealt,
                baseHp: koHp,
                stadium: draft.stadium,
                inHp: true,
                onlyPokemonInPlay: onlyPokemonInPlay(draft, defenderPlayerId),
                // Focus Band: the flip is consumed only when a coin-flip candidate is
                // actually evaluated, so seeded RNG streams stay untouched otherwise.
                flipCoin: () => (activeRng.next() < 0.5 ? 'heads' : 'tails'),
              }
            );

            if (koEval.coinFace) {
              events.push({ type: 'coinFlipped', playerId: defenderPlayerId, face: koEval.coinFace });
            }
            if (koEval.prevented) {
              defender.damage = koEval.totalDamage;
              events.push({
                type: 'damageUpdated',
                instanceId: defender.instanceId,
                damage: defender.damage,
                dealt: dmgDealt,
                ...(weaknessApplied && { weakness: true }),
              });
              events.push({
                type: 'koPrevented',
                instanceId: defender.instanceId,
                tool: koEval.tool,
                surviveHp: koEval.surviveHp,
              });
              if (koEval.discardOnUse && koEval.toolCard) {
                discardCardFromPlayerZone(
                  draft,
                  koEval.toolCard.instanceId,
                  defenderPlayerId
                );
              }
            } else if (surviveOnHeads && survivesOnCoin(activeRng, defenderPlayerId, events)) {
              // Machamp LV.X Strong-Willed (design 032): heads leaves it at 10 HP.
              defender.damage = koHp - 10;
              events.push({
                type: 'damageUpdated',
                instanceId: defender.instanceId,
                damage: defender.damage,
                dealt: dmgDealt,
                ...(weaknessApplied && { weakness: true }),
              });
              events.push({ type: 'koPrevented', instanceId: defender.instanceId, surviveHp: 10, reason: 'attackMarker' });
            } else if (surviveAt10) {
              // Acme of Heroism-GX: not Knocked Out, remaining HP becomes 10.
              defender.damage = koHp - 10;
              events.push({
                type: 'damageUpdated',
                instanceId: defender.instanceId,
                damage: defender.damage,
                dealt: dmgDealt,
                ...(weaknessApplied && { weakness: true }),
              });
              events.push({ type: 'koPrevented', instanceId: defender.instanceId, surviveHp: 10, reason: 'attackMarker' });
            } else {
              defender.damage = (defender.damage || 0) + dmgDealt;
              events.push({
                type: 'damageUpdated',
                instanceId: defender.instanceId,
                damage: defender.damage,
                dealt: dmgDealt,
                ...(weaknessApplied && { weakness: true }),
              });
              defenderKnockedOut = true;
              queueOrSettleKnockout(draft, {
                victimPlayerId: defenderPlayerId,
                attackerPlayerId: playerId,
                victim: defender,
                events,
                byAttack: true,
                byDamage: true,
                activeRng,
              });
            }
          } else {
            defender.damage = (defender.damage || 0) + dmgDealt;
            events.push({
              type: 'damageUpdated',
              instanceId: defender.instanceId,
              damage: defender.damage,
              dealt: dmgDealt,
              ...(weaknessApplied && { weakness: true }),
            });
          }
        }

        // Koga gym2-19: "If an attack from a Pokémon with Koga in its name does damage to a
        // Defending Pokémon this turn, that Pokémon is then Poisoned."
        if (dmgDealt > 0 && !dmgResult.prevented && !defenderKnockedOut) {
          const attackerName = String(attackerView?.name || '').toLowerCase();
          for (const rider of draft.players[playerId]?.flags?.turnAttackRiders || []) {
            if (!attackerName.includes(rider.nameTag)) continue;
            if (addConditionInPlay(draft, defender, rider.condition)) events.push(conditionsUpdatedEvent(defender, rider.condition));
          }
        }
      }

      // The attack's chosen costs are paid now that damage has been placed
      // (design 075 slice 5, rulings 2423/2385/2002). Ids no longer attached
      // (the attacker was Knocked Out by a Tool's counters) are skipped.
      payDeferredAttackCosts(draft, { playerId, ctx: { ...ctx, deferredCostMoves }, activeRng, events });

      // Recoil: printed damage the attack deals to its own Pokémon (plus a
      // Vermilion City Gym tails). A recoil KO hands the prize entitlement to the
      // DEFENDING player.
      // Defender (base1-80) on the attacker: "Damage done to that Pokémon by attacks" includes its own.
      // Tapu Koko ex Supercell Slam: recoil only when the Defending Pokémon survived.
      const printedRecoil = parsed.selfDamage + (defenderKnockedOut ? 0 : parsed.selfDamageUnlessKo || 0);
      // Eviolite (design 075 slice 13, ruling 995): the holder's own Tool reduction
      // also applies to the recoil it takes from its own attack.
      // The attacker's own Weakness and Resistance apply to the damage it does to itself
      // (design 075 slice 18, compendium 620, 324): Golurk Superpower's 20 recoil vs its own
      // Fighting Resistance through Double Type.
      const selfHit = attacker ? selfWeaknessResistance(draft, playerId, attackerView || attacker, printedRecoil) : 0;
      const toolSelfReduction = attacker
        ? selfHit -
          applyToolDamageReduction(selfHit, attacker, attackerPlayer?.zones?.active || [], attackerView, {
            stadium: draft.stadium,
            abilities: false,
          })
        : 0;
      const recoil = attacker
        ? legacyModifiedDamage(draft, {
            victim: attacker,
            victimPlayerId: playerId,
            amount: Math.max(
              0,
              selfHit -
                attachedTrainerDamageReduction(attackerPlayer?.zones?.active || [], attacker) -
                toolSelfReduction
            ),
          })
        : printedRecoil;
      const selfDamage = recoil + stadiumSelfDamage;
      if (selfDamage > 0 && attacker) {
        attacker.damage = (attacker.damage || 0) + selfDamage;
        events.push({
          type: 'damageUpdated',
          instanceId: attacker.instanceId,
          damage: attacker.damage,
          dealt: selfDamage,
        });
        const selfKoHp = cardEffectiveHp(draft, attacker, playerId);
        if (selfKoHp > 0 && attacker.damage >= selfKoHp) {
          handleKnockout(draft, {
            victimPlayerId: playerId,
            attackerPlayerId: oppId,
            victim: attacker,
            events,
            byAttack: true,
            activeRng,
          });
        }
      }

      // Healing from attack effect (e.g. "Heal 30 damage from this Pokémon").
      // Dyna Tree Hill suppresses all healing while it is in play.
      // Heal sentences the step templates read (design 036 A6) are the steps' own.
      if (
        parsed.heal > 0 &&
        attacker &&
        !HEAL_STEP_TYPES.some((type) => attackSteps.printed.has(type)) &&
        !stadiumBlocksHealing(draft.stadium) &&
        !healBlockedByAbility(draft, attacker)
      ) {
        const atkRef = findCard(draft, attacker.instanceId);
        if (
          atkRef &&
          atkRef.zoneId === 'active' &&
          (attacker.damage || 0) > 0
        ) {
          const healAmount = Math.min(attacker.damage, parsed.heal);
          attacker.damage -= healAmount;
          events.push({
            type: 'damageUpdated',
            instanceId: attacker.instanceId,
            damage: attacker.damage,
            healed: healAmount,
          });
        }
      }

      // Attack Special Conditions (design 014/036): every printed status clause, with the
      // attack's own coin results applied per branch. A chosen condition (Delta Beam) is the
      // atkChooseCondition step's (design 032).
      const { defenderConditions, attackerConditions } = attackSteps.printed.has('atkChooseCondition')
        ? { defenderConditions: [], attackerConditions: [] }
        : statusesFromBranches(statusBranches, {
            coin,
            headsCount,
            flips,
            conditionMet: (condition) =>
              READ_AFTER_BEFORE_STEPS.has(condition?.kind)
                ? attackConditionMet(condition, statusConditionCtx(draft, ctx))
                : statusConditionsMet[statusBranches.findIndex((branch) => branch.when?.condition === condition)] === true,
          });

      // Hisuian Sneasel Tipped Claws / Fezandipiti Toxic Chain: the attacker's Ability adds a status.
      if (defender && attackerView) {
        for (const cond of abilityAttackStatuses(attackerView, abilitySideContext(draft, playerId))) {
          if (!defenderConditions.includes(cond)) defenderConditions.push(cond);
        }
      }

      if (defenderConditions.length > 0 && defender) {
        // Only apply condition if defender survived the attack (not KO'd)
        const defRef = findCard(draft, defender.instanceId);
        const defZone = defRef?.player?.zones?.active || [];
        const defMarkers = defRef ? activeAttackMarkers(draft, defRef.playerId, defRef.card) : [];
        const shielded =
          defRef &&
          (hasSpecialEnergyEffectShield(inPlayView(draft, defRef.card), defZone, draft.stadium) ||
            markersPreventEffects(defMarkers, attackerView) ||
            abilityEffectShield(draft, defRef, attackerView));
        if (defRef && defRef.zoneId === 'active' && !shielded) {
          for (const cond of defenderConditions) {
            if (markersBlockCondition(defMarkers, cond)) continue;
            // Festival Grounds (design 075 slice 12): an Energy-attached defender can't
            // be affected by Special Conditions.
            if (
              stadiumBlocksStatusApplicationFor(
                draft.stadium?.card || draft.stadium,
                defRef.card,
                draft.players[defRef.playerId]?.zones?.[defRef.zoneId] || []
              )
            ) {
              continue;
            }
            addConditionInPlay(draft, defRef.card, cond);
            if (cond === 'Poisoned') setPoisonCounters(defRef.card, attackPoisonCounters(draft, attackerPlayer, attacker, attack));
            if (cond === 'Burned') setBurnCounters(defRef.card, burnCheckupCounters(attack.text));
            events.push(conditionsUpdatedEvent(defRef.card, cond));
          }
        }
      }

      if (attackerConditions.length > 0 && attacker) {
        const atkRef = findCard(draft, attacker.instanceId);
        if (atkRef && atkRef.zoneId === 'active') {
          const atkMarkers = activeAttackMarkers(draft, atkRef.playerId, atkRef.card);
          for (const cond of attackerConditions) {
            if (markersBlockCondition(atkMarkers, cond)) continue;
            addConditionInPlay(draft, atkRef.card, cond);
            events.push(conditionsUpdatedEvent(atkRef.card, cond));
          }
        }
      }

      // Spread damage ("… to EACH of your opponent's Benched Pokémon") and single-target bench
      // damage ("… to 1 of your opponent's Benched Pokémon") are the same printed sentence to
      // `parsed.bench`'s looser regex, so a spread attack matches both. Spread wins: applying
      // both would double every benched Pokémon's damage.
      const spreadPrinted = allBenchDamage(attack.text);
      // Max Hailstorm: the Bench takes the printed amount for each Energy the cost discarded.
      const spread = benchSpreadPerDiscard(attack.text) ? spreadPrinted * (energyDiscarded || 0) : spreadPrinted;
      // Homebrew Blacephalon Mind Blown: "If you do, … to each of your opponent's Benched
      // Pokémon" — the spread only lands when the offered self-counter cost was paid.
      const spreadUnpaid = Boolean(optionalBonus?.benchSpread) && optionalCostPaid !== true;

      // A printed clause that lets the player choose which opponent Pokémon take
      // damage / counters. Resolved after the attack's other effects below so a
      // suspension never drops them (design 017 / D19).
      // Design 036 A9: "does N damage to each of your opponent's Pokémon [that …]" hits every
      // matching Pokémon below; the looser bench reading must not also ask for one target.
      const eachDamage = eachPokemonDamage(attack.text);
      // Mr. Mime ex Breakdown / Dusclops ex Shadow Beam: a counter count the board decides.
      const computedCounters = eachDamage ? null : computedCounterClause(attack.text);
      let attackTarget = eachDamage
        ? null
        : computedCounters
          ? computedCounterTarget(draft, computedCounters, {
              attackerPlayerId: playerId,
              defenderPlayerId,
              attacker,
              defender,
              attackerView,
              attack,
            })
          : resolveAttackTargetClause(attack.text, parsed, spreadPrinted);
      // Homebrew Burning Icicles: "If this Pokémon has any {R} Energy attached to it, this attack
      // does 20 damage to 2 of your opponent's Benched Pokémon." No such Energy, no snipe.
      const energyGate =
        /^if this pok[eé]mon has any \{([a-z])\} energy attached(?: to it)?, this attack (?:also )?does/i.exec(
          normalizeAttackText(attack.text, attackerView?.name)
        );
      const energyGateClosed =
        Boolean(energyGate) && attachedEnergyOfType(draft, attacker, energyGate[1].toUpperCase()) === 0;
      if (attackTarget && energyGateClosed) {
        attackTarget = null;
      }
      // Blacephalon Mind Blown: the self-counter answer picks the spread's total.
      if (attackTarget?.distributable && optionalBonus?.counterSwap) {
        const { paid, unpaid } = optionalBonus.counterSwap;
        attackTarget = { ...attackTarget, remaining: optionalCostPaid ? paid : unpaid };
      }
      // Bronzong BREAK Metal Rain: one 30-damage pick per Energy card the discard paid.
      if (attackTarget?.remainingFromDiscard) {
        attackTarget = energyDiscarded > 0 ? { ...attackTarget, remaining: energyDiscarded } : null;
      }
      // Homebrew Dragapult ex Phantom Dive: N damage counters per Energy card the discard paid.
      if (attackTarget?.remainingPerDiscard) {
        attackTarget =
          energyDiscarded > 0
            ? { ...attackTarget, remaining: attackTarget.remainingPerDiscard * energyDiscarded }
            : null;
      }
      // Alolan Exeggutor-GX Tropical Head: the snipe scales with the attacker's Energy cards.
      if (attackTarget?.amountPerEnergy) {
        const ref = attacker ? findCard(draft, attacker.instanceId) : null;
        const energyCards = attackTarget.amountPerEnergyType
          ? attachedEnergyOfType(draft, attacker, attackTarget.amountPerEnergyType)
          : ref
            ? (ref.player.zones[ref.zoneId] || []).filter((c) => c.attachedTo === attacker.instanceId && isEnergy(c)).length
            : 0;
        attackTarget = energyCards > 0 ? { ...attackTarget, amount: attackTarget.amount * energyCards } : null;
      }
      // Probopass Metal Bomber: as many picks as the attacker has Energy of the printed type.
      if (attackTarget?.countFromEnergy) {
        const picks = attachedEnergyOfType(draft, attacker, attackTarget.countFromEnergy);
        attackTarget = picks > 0 ? { ...attackTarget, count: picks } : null;
      }
      // Shedinja Extra Curse: "If the Defending Pokémon is Pokémon-ex, put 4 damage counters instead."
      // Espeon & Deoxys-GX Cross Division-GX: "If this Pokémon has at least 3 extra Energy …,
      // put 20 damage counters on them instead." — spread counters swap their total.
      const counterSwap = attackTarget?.kind === 'counters'
        ? /(?:^|\. )if ([^,]+), put (\d+) damage counters (?:on them )?instead\./.exec(normalizeAttackText(attack.text, attackerView?.name))
        : null;
      if (counterSwap) {
        const condition = parseConditionClause(counterSwap[1]);
        const holds =
          condition &&
          attackConditionMet(
            condition,
            buildServerAttackContext(draft, {
              attackerPlayerId: playerId,
              defenderPlayerId,
              attacker,
              defender,
              attackerView,
              attack,
              defenderView: defender ? inPlayView(draft, defender) : null,
            })
          );
        if (holds) {
          attackTarget = attackTarget.distributable
            ? { ...attackTarget, remaining: Number(counterSwap[2]) }
            : { ...attackTarget, amount: Number(counterSwap[2]) * 10 };
        }
      }
      // "If heads, put 3 damage counters on …" / "For each heads, put 1 damage counter …".
      const targetGate = attackTarget ? targetClauseGate(attack.text) : null;
      if (targetGate === 'heads' && !(coin === 'heads' || headsCount > 0)) {
        // Unown ! Hidden Power (Legends Awakened 42): "If heads, … on 1 of your opponent's Pokémon.
        // If tails, put 2 damage counters on 1 of your Pokémon." — the tails sentence's target.
        const tailsSentence = /(?:^|\.\s+)if tails, ([^.]*\.)/i.exec(attack.text || '')?.[1];
        attackTarget = coin === 'tails' && tailsSentence ? resolveAttackTargetClause(tailsSentence, null, 0) : null;
      }
      if (targetGate === 'tails' && coin !== 'tails') attackTarget = null;
      if (targetGate === 'perHeads') {
        attackTarget = headsCount > 0 ? { ...attackTarget, amount: attackTarget.amount * headsCount } : null;
      }
      // Wugtrio ex / Tricolor Pump: the snipe does its printed amount once per
      // Energy discarded, and nothing when none were.
      if (
        attackTarget?.kind === 'damage' &&
        discardScaling &&
        /damage to \d+ of your opponent's .*for each (?:energy )?card you discard/i.test(
          attack.text || ''
        )
      ) {
        const scaledAmount = attackTarget.amount * (energyDiscarded || 0);
        attackTarget = scaledAmount > 0 ? { ...attackTarget, amount: scaledAmount } : null;
      }
      // Swarming Sting (Beedrill V): the snipe does its printed amount once per counted Pokémon
      // ("for each of your Beedrill V in play"), and nothing when the count is 0.
      if (attackTarget?.kind === 'damage' && !discardScaling && !attackTarget.amountPerEnergy) {
        const perUnit = chosenTargetPerUnitCount(draft, attack.text, {
          attackerPlayerId: playerId,
          defenderPlayerId,
          attacker,
          defender,
          attackerView,
          attack,
        });
        if (perUnit) {
          const scaledAmount = attackTarget.amount * perUnit.count;
          attackTarget = scaledAmount > 0 ? { ...attackTarget, amount: scaledAmount } : null;
        }
      }
      let benchDealt = 0;

      // Ting-Lu Ground Crasher (customhb): "If a Stadium is in play, this attack also does 30
      // damage to each of your opponent's Benched Pokémon, and discard that Stadium."
      const stadiumGatedSpread = /if a stadium is in play, this attack also does \d+ damage to each of your opponent's benched pok[ée]mon, and discard that stadium/i.test(
        attack.text || ''
      );
      const spreadGateClosed = stadiumGatedSpread && !draft.stadium;

      // Spread damage: the same amount to EVERY benched Pokémon the defender has. The target
      // list is snapshotted first, because a KO inside the loop mutates the bench array.
      // Homebrew Fusion Bolt: the same {L}-Energy gate guards the each-Benched spread.
      if (spread > 0 && !spreadUnpaid && !spreadGateClosed && !energyGateClosed) {
        const perVictimEnergyType = benchSpreadPerAttachedEnergy(attack.text);
        const targets = benchTargets(draft.players[defenderPlayerId]);
        if (targets.length === 0) {
          events.push({
            type: 'attackBenchFizzled',
            playerId,
            attackName: attack.name,
            reason: 'no-benched-pokemon',
          });
        } else {
          for (const victim of targets) {
            // A previous KO in this same loop (or the active KO above) may already have
            // moved this card to the discard — never damage a card that has left the bench.
            const ref = findCard(draft, victim.instanceId);
            if (ref?.zoneId !== 'bench') continue;
            // Precipice Blades: the amount is per Energy of the counted type on that Pokémon.
            const victimSpread = perVictimEnergyType === null ? spread : spread * attachedEnergyCount(draft, victim, perVictimEnergyType);
            if (victimSpread <= 0) continue;
            benchDealt += victimSpread;
            damageBenchedPokemon(draft, {
              victim,
              victimPlayerId: defenderPlayerId,
              attackerPlayerId: playerId,
              attackName: attack.name,
              dealt: victimSpread,
              auto: false,
              activeRng,
              events,
            });
          }
        }
      }

      // The Active takes the damage-each clause through Weakness and Resistance unless the
      // text waives them; the Bench never does.
      // Chingling Uproar: "If heads, this attack does 10 damage to each of your opponent's Pokémon."
      // Garchomp ex Surf: "For each Energy you discard, this attack does 30 damage to each …".
      if (eachDamage?.perDiscard) eachDamage.amount *= energyDiscarded || 0;
      // Slice and Dice: "This attack does 10 less damage for each Pokémon on your opponent's Bench."
      const eachReduction = eachDamage ? eachDamageReduction(attack.text) : null;
      if (eachReduction) {
        const counted = countUnit(
          normalizeUnit(eachReduction.unit, attackerView?.name),
          statusConditionCtx(draft, { attacker, defender, attackerView, playerId, defenderPlayerId, coin, headsCount, attack })
        );
        eachDamage.amount = Math.max(0, eachDamage.amount - eachReduction.per * (counted?.count ?? 0));
      }
      if (eachDamage && eachDamage.amount > 0 && (!eachDamage.gate || coin === eachDamage.gate)) {
        const victimPlayer = draft.players[defenderPlayerId];
        const zones = victimPlayer?.zones || {};
        const roots = eachDamage.activeOnly
          ? rootsIn(zones.active)
          : [...rootsIn(zones.active), ...rootsIn(zones.bench)];
        const selection = roots
          .filter((root) => eachFilterMatches(victimPlayer, root, eachDamage.filter))
          .filter((root) => {
            if (!eachDamage.perTargetCoin) return true;
            const face = flipCoin(activeRng);
            events.push({ type: 'coinFlipped', playerId, face, instanceId: root.instanceId, source: attack.name });
            return face === 'heads';
          })
          .map((root) => root.instanceId);
        benchDealt += applyAttackTargets(draft, {
          selection,
          clause: { amount: eachDamage.amount, activeWR: true, immunity: parseDamageImmunity(attack.text) },
          defenderPlayerId,
          attackerPlayerId: playerId,
          attackName: attack.name,
          events,
        });
        // Manectric Power Wave "(both yours and your opponent's)": the attacker's own matching
        // Pokémon take it too, with no Weakness or Resistance; their Knock Outs pay the opponent.
        if (eachDamage.bothSides) {
          const own = draft.players[playerId];
          const ownSelection = [...rootsIn(own?.zones?.active), ...rootsIn(own?.zones?.bench)]
            .filter((root) => eachFilterMatches(own, root, eachDamage.filter))
            .map((root) => root.instanceId);
          applyAttackTargets(draft, {
            selection: ownSelection,
            clause: { amount: eachDamage.amount, side: 'own' },
            defenderPlayerId: playerId,
            attackerPlayerId: defenderPlayerId,
            attackName: attack.name,
            events,
          });
        }
      }

      // Self-recoil spread ("This attack also does 30 damage to each of your Benched
      // Pokémon"): the attacker's own Bench, and a KO there gives the opponent Prizes.
      if (stadiumGatedSpread && draft.stadium) discardCurrentStadium(draft, events, playerId);
      const ownSpread = ownBenchDamage(attack.text);
      if (ownSpread > 0) {
        for (const victim of benchTargets(draft.players[playerId])) {
          if (findCard(draft, victim.instanceId)?.zoneId !== 'bench') continue;
          damageBenchedPokemon(draft, {
            victim,
            victimPlayerId: playerId,
            attackerPlayerId: defenderPlayerId,
            attackName: attack.name,
            dealt: ownSpread,
            auto: false,
            ownAttack: true,
            activeRng,
            events,
          });
        }
      }

      // Attack effects: draw cards (e.g. Collect). "Discard your hand and draw N" is the
      // discardHandThenDraw step's (Raging Bolt ex Burst Roar); a printed draw sentence is the
      // atkDraw step's, which keeps its coin gate ("If heads, draw a card"); a draw paid for by a
      // discard is atkDiscardSelfEnergyDraw's (Creation).
      const stepDraws = ['discardHandThenDraw', 'atkDraw', 'atkDrawPerBench', 'atkDrawPerInPlay', 'atkDiscardSelfEnergyDraw'];
      const drawN = stepDraws.some((type) => attackSteps.printed.has(type)) ? 0 : drawCount(attack);
      if (drawN > 0 && !isDrawLocked(attackerPlayer)) {
        const deck = attackerPlayer?.zones?.deck || [];
        const hand = attackerPlayer?.zones?.hand || [];
        const actual = Math.min(drawN, deck.length);
        if (actual > 0) {
          const drawn = deck.splice(0, actual);
          hand.push(...drawn);
          events.push({
            type: 'cardsDrawn',
            playerId,
            count: actual,
            cards: drawn.map((c) => ({ instanceId: c.instanceId })),
          });
        }
      }

      // Attack effects: discard energy from attacker (Phase 3)
      // A discard-to-scale attack already discarded the player's picks before damage; a printed
      // self-discard takes the Energy the player picked before damage (askSelfDiscardPicks).
      if (selfDiscardSpec && attacker) {
        const toDiscard = selfDiscardCards(draft, { spec: selfDiscardSpec, playerId, attacker, picks: selfDiscardPicks });

        for (const card of toDiscard) {
          const idx = draft.players[playerId].zones.active.findIndex(
            (c) => c.instanceId === card.instanceId
          );
          if (idx >= 0) {
            // Nitro returns to hand, Boomerang / Burning stay attached (design: on-discard triggers).
            const resolution = resolveAttackEnergyDiscard(draft, card);
            if (resolution === 'reattach') continue;
            const [discarded] = draft.players[playerId].zones.active.splice(
              idx,
              1
            );
            discarded.attachedTo = null;
            let to = 'hand';
            if (resolution === 'hand') draft.players[playerId].zones.hand.push(discarded);
            else to = discardCardToPlayerZone(draft.players[playerId], discarded);
            events.push({
              type: 'cardMoved',
              instanceId: card.instanceId,
              from: 'active',
              to,
              playerId,
              reason: 'attack-energy-discard',
            });
            // "If you do, …" steps resumed from a later choice read it (executor.mjs).
            draft.attackEnergyDiscarded = true;
          }
        }
      }

      // Attack effects: next-turn locks (Phase 3)
      const locks = parseNextTurnLock(effectiveAttack, {
        coin,
        headsCount,
        flips,
        conditionHolds: (clause) => {
          const condition = parseConditionClause(normalizeAttackText(clause, attackerView?.name || attacker?.name));
          if (!condition) return false;
          return attackConditionMet(
            condition,
            buildServerAttackContext(draft, {
              attackerPlayerId: playerId,
              defenderPlayerId,
              attacker,
              defender,
              attackerView,
              attack: effectiveAttack,
              defenderView: defender ? inPlayView(draft, defender) : null,
              coin,
              headsCount,
              optionalCostPaid,
            })
          );
        },
      });
      const defenderRef = defender ? findCard(draft, defender.instanceId) : null;
      // Star Shield-GX / Agility: the Defending Pokémon's effect prevention stops the locks.
      const defenderShielded =
        defenderRef &&
        (markersPreventEffects(activeAttackMarkers(draft, defenderRef.playerId, defenderRef.card), attackerView) ||
          abilityEffectShield(draft, defenderRef, attackerView));
      if (locks && defenderShielded) {
        locks.oppCannotRetreat = false;
        locks.oppCannotAttack = false;
      }
      if (locks) {
        if (locks.selfCannotAttack && attacker) {
          attacker.cannotAttackUntilTurn = (draft.turn.number || 1) + 2;
        } else if (locks.selfCannotUseAttack && attacker) {
          attacker.cannotAttackUntilTurn = (draft.turn.number || 1) + 2;
          attacker.cannotAttackAttackName = locks.selfCannotUseAttack;
        }
        // The lock lasts until this Pokémon leaves the Active Spot: a later move there stamps a
        // new `movedToActiveTurn`.
        if (locks.selfCannotUseAttackWhileActive && attacker) {
          attacker.attackLockedWhileActive = {
            name: locks.selfCannotUseAttackWhileActive,
            activeSince: attacker.movedToActiveTurn ?? 0,
          };
        }
        if (locks.selfCannotRetreat && attacker) {
          attacker.cannotRetreatUntilTurn = (draft.turn.number || 1) + 2;
        }
        if (locks.oppCannotRetreat && defender) {
          const defRef = findCard(draft, defender.instanceId);
          if (defRef && defRef.zoneId === 'active') {
            defender.cannotRetreatUntilTurn = (draft.turn.number || 1) + 1;
          }
        }
        if (locks.oppCannotAttack && defender) {
          const defRef = findCard(draft, defender.instanceId);
          if (defRef && defRef.zoneId === 'active') {
            // The defender's next turn is the immediate next turn number; the
            // legality gate blocks while `cannotAttackUntilTurn >= turn.number`.
            defender.cannotAttackUntilTurn = (draft.turn.number || 1) + 1;
          }
        }
      }

      // Printed clauses beyond the helpers above (design 030): switch, move Energy, discard
      // from the opponent, attach, mill, Bench placement, … They run before the deck search
      // so a suspension resumes into finishAttackTail.
      const tail = {
        playerId,
        oppId,
        defenderPlayerId,
        defenderId: defender?.instanceId ?? null,
        attackerId: attacker?.instanceId ?? null,
        attack,
        effectiveAttack,
        dmgDealt,
        // Damage-each hits on the Defending Pokémon count for its on-damage triggers (Glaciate).
        activeEffectDealt: defender ? takeActiveEffectDealt(draft, defender.instanceId) : 0,
        benchDealt,
        attackTarget,
        milledIds,
        skipSearch: attackSteps.handlesSearch,
        resumeBase,
      };
      // Geotech System: "After you attack, …" Abilities run once the attack's own steps are done.
      const afterSteps = [...attackSteps.after, ...afterYouAttackAbilitySteps(draft, playerId, attacker?.instanceId)];
      if (afterSteps.length > 0) {
        const done = runAttackSteps(draft, {
          // Snorlax V Swallow heals the damage this attack just did.
          steps: afterSteps.map((step) =>
            step.type === 'atkMirrorHeal' ? { ...step, amount: dmgDealt } : step
          ),
          attackerId: attacker?.instanceId,
          playerId,
          oppId,
          activeRng,
          events,
          context: { attack: { phase: 'after', tail } },
        });
        if (!done) {
          // The attack pauses mid-steps: pay for the Knock Outs already caused, because the
          // resumed tail scans only the events of its own command (design 036 A3).
          grantPrizeOnKoBonus(draft, { playerId, attack: effectiveAttack, events });
          return;
        }
      }
      finishAttackTail(draft, { tail, activeRng, events });
}

/**
 * Whether the attack's deck search runs for this coin result: "If heads, search your deck …"
 * (Manaphy Chase Up) searches only on heads (design 032). An ungated search always runs.
 */
function searchCoinGateOpen(attack, coinResult) {
  const sentence = String(attack?.text || '')
    .toLowerCase()
    .split(/(?<=\.)\s+/)
    .find((s) => s.includes('search your deck for'));
  const gate = /^if (heads|tails),/.exec(sentence || '')?.[1];
  return !gate || coinResult?.coin === gate;
}

// "If you have a full Bench, search your deck …" (Archaludon Bridge to Heaven): the search runs only
// when the attacker's Bench is at its limit; the attack's damage is unaffected.
function searchBenchGateOpen(attack, draft, playerId) {
  const sentence = String(attack?.text || '')
    .toLowerCase()
    .split(/(?<=\.)\s+/)
    .find((s) => s.includes('search your deck for'));
  if (!/^if you have a full bench,/.test(sentence || '')) return true;
  const player = draft.players[playerId];
  return rootsIn(player?.zones?.bench || []).length >= benchLimitOfSide(sideContextFor(draft, playerId));
}

// The discard-to-scale prompt names what each card is worth as printed: "N (more) damage for each"
// (Genesect-EX Rapid Blaster +20), "do N damage to it" (Bronzong BREAK Metal Rain), else the
// printed damage. A per-card clause aimed elsewhere ("10 damage to your opponent's Benched Pokémon for
// each Energy discarded", Kyurem VMAX Max Hailstorm customhb-1312) names that target.
function discardScalePrompt(attack, discardScaling) {
  const text = String(attack?.text || '');
  const verb = discardScaling.destination === 'deck' ? 'shuffle into your deck' : 'discard';
  const aimed = /(\d+) (?:more )?damage to ([^.]*?) for each/i.exec(text);
  if (aimed) return `${attack.name}: choose Energy to ${verb} (${aimed[1]} damage each to ${aimed[2]}).`;
  const per =
    /(\d+) (?:more )?damage (?:for each|times)/i.exec(text)?.[1] ||
    /do (\d+) damage to it/i.exec(text)?.[1] ||
    // Garchomp ex Surf: "For each Energy you discard, this attack does 30 damage to each …".
    /for each energy[^,.]* discard(?:ed)?[^,.]*, this attack does (\d+) damage/i.exec(text)?.[1] ||
    parseInt(attack?.damage, 10) ||
    0;
  return `${attack.name}: choose Energy to ${verb} (${per} damage each).`;
}

// The Poison's printed counters per Checkup, once any "at least N extra Energy" gate on them
// holds (Nasty Goo Mix-GX); null leaves the ordinary 1.
function attackPoisonCounters(draft, attackerPlayer, attacker, attack) {
  const clause = poisonCheckupClause(attack?.text);
  if (!clause) return null;
  if (!clause.requiresExtraEnergy) return clause.counters;
  const step = { attackName: attack.name, requiresExtraEnergy: clause.requiresExtraEnergy };
  return stepExtraEnergySatisfied({ draft, player: attackerPlayer, sourceCard: attacker, step }) ? clause.counters : null;
}

// Beast Game-GX's "… take 3 more Prize cards instead" condition, read against the attacker.
function prizeInsteadHolds(draft, playerId, attack, instead) {
  const condition = parseConditionClause(instead.condition);
  const attacker = activeOf(draft.players[playerId]);
  if (!condition || !attacker) return false;
  const defenderPlayerId = Object.keys(draft.players).find((id) => id !== playerId);
  return (
    attackConditionMet(
      condition,
      buildServerAttackContext(draft, {
        attackerPlayerId: playerId,
        defenderPlayerId,
        attacker,
        defender: activeOf(draft.players[defenderPlayerId]),
        attackerView: inPlayView(draft, attacker),
        attack,
      })
    ) === true
  );
}

/**
 * A3 (design 036): "If your opponent's Pokémon is Knocked Out by damage from this attack,
 * take N more Prize card(s)." The printed clause is not a step — it pays for each of this
 * command's Knock Out events whose victim the clause's filter accepts. Callers run it
 * before `resolveCheckup` (so a checkup Knock Out never pays); the count is floored at the
 * attacker's remaining Prize cards (edge case 10). `paid` carries the victim ids a previous
 * call in the same command already paid, so a tail that grants before and after the
 * chosen-target damage never pays one Knock Out twice.
 */
export function grantPrizeOnKoBonus(draft, { playerId, attack, events, paid }) {
  const bonus = parsePrizeOnKo(attack?.text);
  if (!bonus) return;
  const player = draft.players[playerId];
  const prizes = player?.zones?.prizes || [];
  if (!player || prizes.length === 0) return;
  const seen = paid || new Set();
  const victims = events.filter(
    (event) =>
      event.type === 'pokemonKnockedOut' &&
      event.attackerPlayerId === playerId &&
      !seen.has(event.instanceId) &&
      prizeFilterMatches(bonus.filter, event.ruleBoxes)
  );
  if (victims.length === 0) return;
  for (const victim of victims) seen.add(victim.instanceId);
  const perKo = bonus.instead && prizeInsteadHolds(draft, playerId, attack, bonus.instead) ? bonus.instead.count : bonus.count;
  const count = Math.min(perKo * victims.length, prizes.length);
  if (count <= 0) return;
  if (!player.flags) player.flags = {};
  player.flags.prizesOwed = (player.flags.prizesOwed || 0) + count;
  events.push({ type: 'prizeEntitlementGranted', playerId, count });
}

/**
 * "During your opponent's turn, if this Pokémon is attacked, switch this Pokémon with 1 of your
 * Benched Pokémon" (Golisopod ex Emergency Exit; Dwebble Retreat's marker). Applies at once with one Benched Pokémon;
 * with several, asks the defender and returns true (the attack's end waits for the answer).
 * A Knocked Out holder is no longer in the Active Spot, so nothing happens.
 */
function raiseAttackedSwitch(draft, { defenderId, defenderPlayerId, playerId, oppId, extraRemains, events }) {
  const ref = defenderId != null ? findCard(draft, defenderId) : null;
  if (!ref || ref.playerId !== defenderPlayerId || ref.zoneId !== 'active') return false;
  const side = draft.players[defenderPlayerId];
  const holderView = inPlayView(draft, ref.card);
  // Dwebble Retreat (customhb-826): the attack's own "If your opponent attacks this Pokémon, switch …" marker.
  const markedSwitch = activeAttackMarkers(draft, defenderPlayerId, ref.card).some((m) => m.kind === 'switchWhenAttacked');
  if (!markedSwitch && !parseOnAttackedSwitch(holderView, { ...abilitySideContext(draft, defenderPlayerId), isActive: true })) {
    return false;
  }
  const bench = benchTargets(side);
  if (bench.length === 0) return false;
  if (bench.length === 1) {
    ninjaTrickSwitch(draft, side, bench[0], events);
    return false;
  }
  draft.pendingChoice = createPendingChoice({
    player: defenderPlayerId,
    source: 'ability',
    prompt: `${holderView?.name || 'Your Pokémon'}: ${markedSwitch ? 'attacked' : 'Emergency Exit'} — switch it with 1 of your Benched Pokémon.`,
    options: bench,
    min: 1,
    max: 1,
    resumeToken: { effectType: 'attackedSwitch', initiatorPlayerId: playerId, oppId, extraRemains: Boolean(extraRemains) },
  });
  return true;
}

/**
 * The end of an attack: deck search, chosen-target damage, the attackExecuted event, the
 * GX flag, attach-afterwards effects, and the checkup / turn hand-off. Split out so an
 * `attackSteps` suspension can resume into it (design 030). `tail` is plain JSON.
 */

/**
 * The defender's on-damage triggers — reactive Tools (Rocky Helmet, Handheld
 * Fan), Thorns and retaliation markers — resolve AFTER the attack's own effect
 * steps (design 075 slice 9, rulings 2091, 2160, 587): an effect that moved or
 * healed either Pokémon first changes what the triggers see.
 */
export function runDefenderOnDamageTriggers(
  draft,
  { attacker, defender, defenderPlayerId, attackerPlayerId, dmgDealt, activeRng, events }
) {
  if (!(dmgDealt > 0) || !attacker || !defender) return;
  // An attacker the attack's own effect shuffled away is gone: triggers that
  // name the Attacking Pokémon find nothing (Aqua Return vs Handheld Fan, 2091).
  // One that only moved to the Bench is still the Attacking Pokémon (Night Slash
  // vs Rock Guard, 534); the defender was in the Active Spot when it was damaged.
  const inPlay = (ref) => ref && (ref.zoneId === 'active' || ref.zoneId === 'bench');
  const atkRef = findCard(draft, attacker.instanceId);
  if (!inPlay(atkRef)) return;
  const defRef = findCard(draft, defender.instanceId);
  if (!inPlay(defRef)) return;
  const attackerIsActive = atkRef.zoneId === 'active';
  const defenderZoneCards = draft.players[defenderPlayerId]?.zones?.[defRef.zoneId] || [];
  const defenderView = inPlayView(draft, defender);
  const attackerView = inPlayView(draft, attacker);
  const koHp = cardEffectiveHp(draft, defender, defenderPlayerId);
  // The Knockout queue confirms the KO right after this pass (slice 9), so a
  // lethality read here stands in for "was Knocked Out" (heals included, 587).
  const defenderKnockedOut = koHp > 0 && (defender.damage || 0) >= koHp;

  let thornsDamage = 0;
  const reactiveTools = (phase) =>
    attachedToolOnDamageEffects(defender, defenderZoneCards, {
      stadium: draft.stadium,
      isActive: true,
      phase,
      attacker: attackerView,
      damage: dmgDealt,
    });
  const reactiveToolEffects = reactiveTools('damage');
  const koCounterToolEffects = reactiveTools('ko').filter((eff) => eff.damageAttacker > 0);
  const toolEffects = defenderKnockedOut
    ? [...reactiveToolEffects, ...koCounterToolEffects]
    : reactiveToolEffects;
  for (const eff of toolEffects) {
    if (eff.damageAttacker > 0) {
      thornsDamage += eff.damageAttacker * 10;
    }
    if (eff.draw > 0) {
      const defPlayer = draft.players[defenderPlayerId];
      if (defPlayer?.zones?.deck && defPlayer?.zones?.hand) {
        for (let d = 0; d < eff.draw && defPlayer.zones.deck.length > 0; d++) {
          defPlayer.zones.hand.push(defPlayer.zones.deck.pop());
        }
        events.push({
          type: 'cardsDrawn',
          playerId: defenderPlayerId,
          count: eff.draw,
          source: eff.tool?.name || 'Tool',
        });
      }
    }
    if (eff.drawUntil > 0) {
      const defPlayer = draft.players[defenderPlayerId];
      const hand = defPlayer?.zones?.hand || [];
      const need = Math.max(0, eff.drawUntil - hand.length);
      const drawn = (defPlayer?.zones?.deck || []).splice(
        0,
        Math.min(need, defPlayer?.zones?.deck?.length || 0)
      );
      hand.push(...drawn);
      if (drawn.length) {
        events.push({
          type: 'cardsDrawn',
          playerId: defenderPlayerId,
          count: drawn.length,
          source: eff.tool?.name || 'Tool',
        });
      }
    }
    // Team Rocket's Hypnotizer: the Attacking Pokémon is now Asleep (not on the Bench).
    if (eff.statusAttacker && attackerIsActive) {
      addConditionInPlay(draft, attacker, eff.statusAttacker);
      events.push({
        type: 'statusApplied',
        playerId: attackerPlayerId,
        instanceId: attacker.instanceId,
        condition: eff.statusAttacker,
      });
    }
    // Handheld Fan / Rugged Helmet move an Energy off the Attacking Pokémon.
    if (eff.moveEnergyOnKo?.from === 'attacker' && attacker) {
      const attackerZone = draft.players[attackerPlayerId]?.zones?.[atkRef.zoneId] || [];
      const energy = attackerZone.find(
        (c) => c.attachedTo === attacker.instanceId && isEnergy(c)
      );
      const benchZone = firstBenchRootZone(draft, attackerPlayerId);
      const benchRoots = (benchZone || []).filter((c) => isRoot(c) && c.instanceId !== attacker.instanceId);
      const benchRoot = benchRoots[0] || null;
      const toHand = eff.moveEnergyOnKo.to === 'opponentHand';
      const dest = toHand ? draft.players[attackerPlayerId]?.zones?.hand : benchRoot ? benchZone : null;
      if (energy && !toHand && benchRoots.length > 1) {
        // The Fan holder's owner picks the Benched Pokémon (settleToolEnergyBenchMoves).
        draft.__toolEnergyBench = [
          ...(draft.__toolEnergyBench || []),
          {
            chooserId: defenderPlayerId,
            ownerId: attackerPlayerId,
            energyId: energy.instanceId,
            source: eff.tool?.name || 'Pokémon Tool',
          },
        ];
      } else if (energy && dest) {
        attackerZone.splice(attackerZone.indexOf(energy), 1);
        energy.attachedTo = toHand ? null : benchRoot?.instanceId ?? null;
        dest.push(energy);
        events.push({
          type: 'cardMoved',
          instanceId: energy.instanceId,
          from: 'inPlay',
          to: toHand ? 'hand' : 'bench',
          playerId: attackerPlayerId,
        });
      }
    }
    if (eff.discardTool && eff.tool) {
      discardCardFromPlayerZone(draft, eff.tool.instanceId, defenderPlayerId);
    }
  }

  // Thorns via the trigger reader: a suppressed holder contributes nothing, and
  // an Active-Spot-only wording is inert off the Active.
  const defenderSide = abilitySideContext(draft, defenderPlayerId);
  const thorns = parseOnDamageAbilities(defenderView, { ...defenderSide, isActive: true });
  if (thorns?.count > 0 && (!thorns.koOnly || defenderKnockedOut)) {
    thornsDamage += thorns.count * 10;
  }
  const mirror = abilityMirrorCounter(defenderView, defenderSide);
  if (mirror && (!mirror.gxOrEx || isGxCard(attackerView) || isExCard(attackerView))) {
    thornsDamage += dmgDealt;
  }
  const benchCounters = abilityDamagedOwnBenchCounters(defenderView, defenderSide);
  for (const benched of benchCounters > 0 ? rootsIn(draft.players[defenderPlayerId]?.zones?.bench || []) : []) {
    benched.damage = (benched.damage || 0) + benchCounters * 10;
    events.push({
      type: 'damageCountersPlaced',
      instanceId: benched.instanceId,
      victimPlayerId: defenderPlayerId,
      attackerPlayerId: defenderPlayerId,
      damage: benched.damage,
      source: defenderView.name,
    });
  }

  if (thornsDamage > 0) {
    attacker.damage = (attacker.damage || 0) + thornsDamage;
    events.push({
      type: 'damageUpdated',
      instanceId: attacker.instanceId,
      damage: attacker.damage,
      dealt: thornsDamage,
      reason: 'thorns',
    });
    const atkKoHp = cardEffectiveHp(draft, attacker, attackerPlayerId);
    if (atkKoHp > 0 && attacker.damage >= atkKoHp) {
      handleKnockout(draft, {
        victimPlayerId: attackerPlayerId,
        attackerPlayerId: defenderPlayerId,
        victim: attacker,
        events,
        byAttack: true,
        activeRng,
      });
    }
  }

  // "… the Attacking Pokémon is now Poisoned" (Qwilfish, Numel, …): after thorns, so
  // an Attacker the thorns Knocked Out is no longer in the Active Spot to receive it.
  const onDamageStatus = parseOnDamageStatus(defenderView, { ...defenderSide, isActive: true });
  const statusRef = onDamageStatus ? findCard(draft, attacker.instanceId) : null;
  if (statusRef?.zoneId === 'active') {
    let lands = true;
    if (onDamageStatus.coin) {
      const face = flipCoin(activeRng);
      const flipper = onDamageStatus.flipper === 'opponent' ? attackerPlayerId : defenderPlayerId;
      events.push({ type: 'coinFlipped', playerId: flipper, face, source: onDamageStatus.source });
      lands = face === (onDamageStatus.landsOn || 'heads');
    }
    for (const cond of lands ? onDamageStatus.conditions : []) {
      if (addConditionInPlay(draft, statusRef.card, cond)) events.push(conditionsUpdatedEvent(statusRef.card, cond));
    }
  }

  // Aron Armored Draw: the Active holder draws even when the damage Knocked it Out.
  const onDamageDraw = defRef.zoneId === 'active' ? parseOnDamageDraw(defenderView, { ...defenderSide, isActive: true }) : 0;
  if (onDamageDraw > 0) drawCards(draft.players[defenderPlayerId], onDamageDraw, events);

  // Lugia ex Silver Sparkle: on heads, the holder's owner returns an Energy card from the
  // Attacking Pokémon to its owner's hand — picked at the command tail (settleAttackerEnergyToHand).
  if (abilityDamagedReturnsAttackerEnergy(defenderView, defenderSide)) {
    const face = flipCoin(activeRng);
    events.push({ type: 'coinFlipped', playerId: defenderPlayerId, face, source: defenderView.name });
    if (face === 'heads') {
      draft.__attackerEnergyToHand = [
        ...(draft.__attackerEnergyToHand || []),
        { chooserId: defenderPlayerId, ownerId: attackerPlayerId, attackerId: attacker.instanceId, source: defenderView.name },
      ];
    }
  }

  applyRetaliation(draft, {
    markers: activeAttackMarkers(draft, defenderPlayerId, defender).filter((m) => m.kind === 'retaliate'),
    dealt: dmgDealt,
    striker: defender,
    strikerView: defenderView,
    strikerPlayerId: defenderPlayerId,
    attacker,
    attackerPlayerId: attackerPlayerId,
    events,
  });
}

/**
 * Resolves the Knockouts the attack's damage queued (design 075 slice 9): the
 * attack's own effects finish first — an effect can devolve the victim to hand
 * (Golurk V Rewind Beam, 1925) or heal it below lethal — then each queued
 * victim is re-checked before it is actually Knocked Out.
 */
export function resolvePendingAttackKos(draft, { activeRng = null, events }) {
  const queue = draft.__pendingAttackKos;
  if (!Array.isArray(queue) || queue.length === 0) return;
  draft.__pendingAttackKos = [];
  for (const entry of queue) {
    if (isGameConcluded(draft)) return;
    const ref = findCard(draft, entry.victimId);
    if (!ref || (ref.zoneId !== 'active' && ref.zoneId !== 'bench')) continue;
    const koHp = cardEffectiveHp(draft, ref.card, entry.victimPlayerId);
    if (!(koHp > 0 && (ref.card.damage || 0) >= koHp)) continue;
    handleKnockout(draft, {
      victimPlayerId: entry.victimPlayerId,
      attackerPlayerId: entry.attackerPlayerId,
      victim: ref.card,
      events,
      byAttack: true,
      byDamage: entry.byDamage !== false,
      activeRng,
    });
  }
}

/**
 * A suspended attack's damage settles when its last choice resolves: the
 * defender's on-damage triggers, then the queued Knockouts (slice 9). The
 * resume token carries `damageContext` once; a later choice of the same
 * attack must not run the triggers again.
 */
export function settleSuspendedAttackDamage(draft, { damageContext, attackerPlayerId, activeRng, events }) {
  if (isGameConcluded(draft)) return;
  const attacker = damageContext?.attackerId != null ? findCard(draft, damageContext.attackerId)?.card : null;
  const defender = damageContext?.defenderId != null ? findCard(draft, damageContext.defenderId)?.card : null;
  if (attacker && defender) {
    runDefenderOnDamageTriggers(draft, {
      attacker,
      defender,
      defenderPlayerId: damageContext.defenderPlayerId,
      attackerPlayerId,
      dmgDealt: damageContext.dmgDealt,
      activeRng,
      events,
    });
  }
  if (!isGameConcluded(draft)) resolvePendingAttackKos(draft, { activeRng, events });
}

const KO_EXTRA_TURN =
  /if your opponent['’]s (?:active )?pok[eé]mon is knocked out by (?:damage from )?this attack, take another turn after this one/i;

/**
 * Medicham V Yoga Loop (TCGdex swsh7-83): "If your opponent's Pokémon is Knocked Out by this
 * attack, take another turn after this one." (design 075 slice 20). Its counters' Knock Out is
 * settled first — it would otherwise wait for the command tail — so the extra turn is decided on
 * it; resolveDamageCounterKnockouts skips a victim already out of play, so the tail's pass is a
 * no-op. The turn-end sequence's advance step hands the next turn back (reduce/turn.mjs).
 */
export function grantKoExtraTurn(draft, { attack, playerId, oppId, events }) {
  if (!KO_EXTRA_TURN.test(attack?.text || '')) return;
  resolveDamageCounterKnockouts(draft, { events });
  if (isGameConcluded(draft)) return;
  const koed = events.some((e) => e.type === 'pokemonKnockedOut' && e.playerId === oppId && e.attackerPlayerId === playerId);
  if (!koed) return;
  const flags = (draft.players[playerId].flags ||= {});
  flags.extraTurn = true;
  events.push({ type: 'extraTurnGranted', playerId });
}

export function finishAttackTail(draft, { tail, activeRng, events }) {
      const {
        playerId,
        oppId,
        defenderPlayerId,
        attack,
        effectiveAttack,
        dmgDealt,
        attackTarget,
        milledIds,
        resumeBase,
      } = tail;
      let { benchDealt } = tail;
      // What the Defending Pokémon's "damaged by an attack" triggers see: the printed damage plus
      // every effect clause that hit it (compendium ruling 2371), kept current as clauses land.
      let triggerDamage = dmgDealt + (tail.activeEffectDealt || 0);
      const attackerPlayer = draft.players[playerId];
      const attackerRef = tail.attackerId != null ? findCard(draft, tail.attackerId) : null;
      const attacker = attackerRef?.card || null;
      const defender = tail.defenderId != null ? { instanceId: tail.defenderId } : null;
      const mill = deckMillScaling(attack?.text);
      if (isGameConcluded(draft)) return;
      // What a choice that suspends this tail needs to settle the damage when it resumes.
      const damageContext = {
        attackerId: attacker?.instanceId ?? null,
        defenderId: tail.defenderId ?? null,
        defenderPlayerId,
        dmgDealt: triggerDamage,
      };
      const noteTargetHits = () => {
        if (tail.defenderId == null) return;
        triggerDamage += takeActiveEffectDealt(draft, tail.defenderId);
        damageContext.dmgDealt = triggerDamage;
      };
      noteTargetHits(); // damage a step before the tail did to the Defending Pokémon

      // Attack effects: deck search (Phase 3, e.g. Call for Family)
      const searchClause =
        tail.skipSearch ||
        !searchCoinGateOpen(effectiveAttack, resumeBase?.coinResult) ||
        !searchBenchGateOpen(effectiveAttack, draft, playerId)
          ? null
          : parseAttackSearchClause(effectiveAttack);
      let searchTriggered = false;
      if (searchClause && attackerPlayer?.zones?.deck?.length > 0) {
        // A staged clause (searchDeckSequence) is walked one stage per choice so
        // each stage keeps its own filter; treating it as a single clause left
        // `what` undefined and offered the entire deck.
        const stages =
          searchClause.type === 'searchDeckSequence' &&
          Array.isArray(searchClause.stages)
            ? searchClause.stages
            : [searchClause];
        const choice = buildAttackSearchChoice(draft, {
          playerId,
          oppId,
          attackerId: attacker?.instanceId,
          stages,
          reveal: textRevealsPicks(
            effectiveAttack?.text || effectiveAttack?.effect || effectiveAttack?.description || ''
          ),
          damageContext,
        });
        if (choice) {
          draft.pendingChoice = choice;
          searchTriggered = true;
        }
      }

      // A3: the printed clause pays for this attack's Knock Outs. This first call covers the
      // printed damage and the before/after steps — including when the chosen-target damage
      // below suspends the attack; the second call covers a target Knock Out applied without
      // a suspension, and `paidKos` keeps the two from paying one Knock Out twice.
      const paidKos = new Set();
      grantPrizeOnKoBonus(draft, { playerId, attack: effectiveAttack, events, paid: paidKos });

      // Chosen-target damage/counters, resolved now (after every other attack
      // effect) so a click-to-select suspension never drops them. The player
      // clicks the target(s) on the mat (design 017 / D19).
      if (attackTarget) {
        // Drapion V Dynamic Tail / Giratina Shadow Impact hit the attacker's own Pokémon; a
        // Knock Out there gives the opponent the Prize cards.
        const ownSide = attackTarget.side === 'own';
        const targetOwnerId = targetPlayerOf(attackTarget, playerId, defenderPlayerId);
        const creditedId = ownSide ? oppId : playerId;
        const candidates = attackTargetOptions(draft, targetOwnerId, attackTarget.scope, attackTarget.filter);
        if (candidates.length === 0) {
          events.push({
            type: 'attackBenchFizzled',
            playerId,
            attackName: attack.name,
            reason: 'no-target',
          });
        } else {
          const distributable = Boolean(attackTarget.distributable);
          const required = distributable
            ? attackTarget.remaining || 0
            : attackTarget.count;
          const picksFor = (cards) =>
            distributable
              ? new Array(required).fill(cards[0].instanceId)
              : cards.slice(0, attackTarget.count).map((c) => c.instanceId);
          // Probopass Metal Bomber: "Choose a number … UP TO N" always lets the player pick,
          // including fewer than the candidates on the board — never auto-applied to all of them.
          if (
            !attackTarget.upTo &&
            !attackTarget.optionalPicks &&
            (attackTarget.scope === 'active' ||
              candidates.length <= (distributable ? 1 : attackTarget.count))
          ) {
            benchDealt += applyAttackTargets(draft, {
              selection: picksFor(candidates),
              clause: attackTarget,
              defenderPlayerId: targetOwnerId,
              attackerPlayerId: creditedId,
              attackName: attack.name,
              activeRng,
              events,
            });
            noteTargetHits();
          } else if (!searchTriggered) {
            draft.pendingChoice = createPendingChoice({
              // Dark Ivysaur Fury Strikes: the opponent places the markers.
              player: attackTarget.chooser === 'opponent' ? targetOwnerId : playerId,
              source: 'attack',
              prompt: distributable
                ? distributedPrompt(attack.name, attackTarget, required)
                : attackTarget.upTo
                  ? `${attack.name}: Choose up to ${attackTarget.count} of ${ownSide ? 'your' : "your opponent's"} ${attackTarget.scope === 'bench' ? 'Benched ' : ''}Pokémon to take damage`
                  : `${attack.name}: Choose ${attackTarget.count} of ${ownSide ? 'your' : "your opponent's"} ${attackTarget.scope === 'bench' ? 'Benched ' : ''}Pokémon to take damage`,
              options: candidates,
              min: distributable && !attackTarget.optionalPicks ? 1 : attackTarget.upTo ? 0 : distributable ? 0 : attackTarget.count,
              max: distributable ? 1 : attackTarget.count,
              resumeToken: {
                effectType: 'attack',
                initiatorPlayerId: playerId,
                oppId,
                targetOwnerId,
                creditedId,
                attackTarget,
                effectiveAttack,
                damage: dmgDealt,
                damageContext,
                // Lost Boomerang-GX: the chosen targets' Knock Outs still go to the Lost Zone.
                ...(draft.__attackLostZoneKnockouts != null
                  ? { lostZoneKnockouts: draft.__attackLostZoneKnockouts }
                  : {}),
              },
            });
            return;
          } else {
            // A deck-search clause already suspended this attack; apply the target
            // to the first eligible Pokémon rather than overwriting its choice.
            benchDealt += applyAttackTargets(draft, {
              selection: picksFor(candidates),
              clause: attackTarget,
              defenderPlayerId: targetOwnerId,
              attackerPlayerId: creditedId,
              attackName: attack.name,
              activeRng,
              events,
            });
            noteTargetHits();
          }
        }
      }

      // Design 075 slice 9: the defender's on-damage triggers resolve after the
      // attack's own effect steps, then the queued Knockouts settle (rulings
      // 1925, 2091, 587, 2160) — before the turn ends.
      const defenderCard =
        tail.defenderId != null ? findCard(draft, tail.defenderId)?.card : null;
      if (defenderCard && triggerDamage > 0 && !isGameConcluded(draft) && !draft.pendingChoice) {
        runDefenderOnDamageTriggers(draft, {
          attacker,
          defender: defenderCard,
          defenderPlayerId,
          attackerPlayerId: playerId,
          dmgDealt: triggerDamage,
          activeRng,
          events,
        });
      }
      if (!isGameConcluded(draft) && !draft.pendingChoice) {
        resolvePendingAttackKos(draft, { activeRng, events });
      }

      // A3: a chosen-target Knock Out applied above pays here (the resume path pays its own).
      grantPrizeOnKoBonus(draft, { playerId, attack: effectiveAttack, events, paid: paidKos });

      events.push({
        type: 'attackExecuted',
        attackerId: attacker?.instanceId,
        defenderId: defender?.instanceId,
        attackName: attack.name,
        damage: dmgDealt,
        benchDealt,
        playerId,
      });

      // App. 19: using a GX attack spends the player's single GX attack for the game. Set on the
      // resolving path and on a condition-failed attack; a Confused fizzle never reaches either.
      // A VSTAR Power attack spends the VSTAR Power the same way (App. 9).
      spendGxAttack(draft, { playerId, attacker, attack, events });
      spendVstarAttack(draft, { playerId, attacker, attack, events });

      // Raikou: "Then, attach those {L} Energy cards to 1 of your Pokémon."
      if (mill?.attachMatched && milledIds.length > 0 && !draft.pendingChoice) {
        const ownRoots = [
          ...(attackerPlayer.zones.active || []),
          ...(attackerPlayer.zones.bench || []),
        ].filter((c) => isRoot(c) && isPokemon(c));
        if (ownRoots.length === 1) {
          attachMilledCards(attackerPlayer, milledIds, ownRoots[0], events);
        } else if (ownRoots.length > 1) {
          draft.pendingChoice = createPendingChoice({
            player: playerId,
            source: 'attack',
            prompt: `${attack.name}: choose 1 of your Pokémon to attach the discarded Energy to`,
            options: ownRoots,
            min: 1,
            max: 1,
            resumeToken: {
              ...resumeBase,
              effectType: 'attackAttachMilled',
              oppId,
              cardIds: milledIds,
            },
          });
          searchTriggered = true;
        }
      }

      // Aura Jab: "Attach up to 3 Basic {F} Energy cards from your discard pile to your
      // Benched Pokémon in any way you like." One Energy per pick so the split is free.
      const benchSpread = attachDiscardToBenchSpread(attack?.text);
      if (benchSpread && !draft.pendingChoice) {
        const resumed = raiseSpreadAttachChoice(draft, {
          playerId,
          attackName: attack.name,
          spread: benchSpread,
          remaining: benchSpread.count,
          token: { ...resumeBase, effectType: 'attackAttachSpread', oppId },
        });
        if (resumed) searchTriggered = true;
      }

      if (/put this pok[ée]mon and all attached cards into your hand/i.test(attack?.text || '')) {
        returnAttackerToHand(draft, { playerId, attacker, oppId, events });
      }

      if (!attackerPlayer.flags) attackerPlayer.flags = {};
      attackerPlayer.flags.attackerAttacked = true;
      attackerPlayer.flags.attacksThisTurn =
        (attackerPlayer.flags.attacksThisTurn || 0) + 1;
      grantKoExtraTurn(draft, { attack, playerId, oppId, events });
      // Thumping Snore: "This Pokémon is now Asleep. During Pokémon Checkup, flip 2 coins
      // instead of 1." The extra coin rides on this Asleep (design 075 slice 20).
      const snoreFlips = (attack?.text || '').match(/during pok[eé]mon checkup, flip (\d+) coins instead of 1/i);
      if (snoreFlips && attacker && hasCondition(attacker, 'Asleep')) attacker.asleepFlips = Number(snoreFlips[1]);

      // Extra-attack Ability (Dipplin Festival Lead, Ω Barrage): while a second
      // attack is still legal the turn does not end, so the opponent promotes a
      // new Active and the same Pokémon attacks again.
      const extraRemains =
        attacker &&
        attackerPlayer.flags.attacksThisTurn < 2 &&
        extraAttackAvailable(inPlayView(draft, attacker), {
          stadium: draft.stadium,
          attacksThisTurn: attackerPlayer.flags.attacksThisTurn,
        }).allowed;

      // Golisopod ex Emergency Exit: the attacked Pokémon switches out once the attack is done.
      if (!searchTriggered && !draft.pendingChoice && !isGameConcluded(draft)) {
        if (raiseAttackedSwitch(draft, { defenderId: defender?.instanceId, defenderPlayerId, playerId, oppId, extraRemains, events })) {
          return;
        }
      }

      // Auto-end turn after attacking (unless paused by pendingChoice)
      if (!searchTriggered && !extraRemains && !isGameConcluded(draft)) {
        // "Take another turn after this one. (Skip the between-turns step.)" (Timeless-GX,
        // Supreme Puff-GX; design 048): no checkup, then the same player starts turn N+1.
        if (attackerPlayer.flags?.extraTurn) {
          delete attackerPlayer.flags.extraTurn;
          advanceTurn(draft, { nextPlayerId: playerId, events });
        } else {
          beginTurnEnd(draft, { endingPlayerId: playerId, nextPlayerId: oppId, rng: activeRng, events });
        }
      }
}
