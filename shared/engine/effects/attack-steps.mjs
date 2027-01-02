/**
 * @file Server-side handlers for the attack step kinds `rules/attack-steps.mjs` emits (design 030).
 * Same contract as trainer-steps.mjs: each handler mutates the draft, pushes events, and either
 * finishes (returns null) or asks for a choice (returns ctx.ask(...)); multi-choice progress lives
 * in `ctx.memo`. `ctx.sourceCard` is the attacking Pokémon — "this Pokémon".
 *
 * Knock Outs are never resolved here (handleKnockout lives in reduce.mjs, which imports this
 * module): damage placements push `damageCountersPlaced` and outright Knock Outs push
 * `knockOutMarked`; the attack phase sweeps both right after the steps run.
 * Pure and DOM-free: randomness only through ctx.activeRng (Invariant 6).
 */

import { prizesTakenBy } from '../formats.mjs';
import { findCard, discardCardToPlayerZone, moveStackBetweenZones } from '../state.mjs';
import { getRetreatCostCount, isBasicPokemon, isEnergy, isPokemon, isTrainer } from '../cards.mjs';
import { matchesSearch } from '../rules/search-match.mjs';
import { canLeaveDiscardTo } from '../rules/discard-recovery.mjs';
import { parseTrainerEffect } from '../rules/trainer-effects.mjs';
import { textRevealsPicks } from '../rules/reveal-picks.mjs';
import {
  addConditionInPlay,
  clearConditions,
  cureConditions,
  hasAnyCondition,
  hasCondition,
  listConditions,
  removeCondition,
} from '../rules/special-conditions.mjs';
import { effectiveHp, stadiumBlocksHealing, stadiumBlocksBenchCountersFor } from '../rules/stadium-effects.mjs';
import {
  isAceSpecCard,
  isExCard,
  isGxCard,
  isMegaCard,
  isRadiantCard,
  isRuleBoxPokemon,
  isTeraCard,
  isUltraBeastCard,
} from '../rules/card-classify.mjs';
import { shuffleInPlace } from '../rng.mjs';
import { parseGrantedAttacks, toolGrantsAttackTo } from '../rules/tool-attacks.mjs';
import {
  addAttackMarker,
  clearAttackMarkers,
  liveAttackMarkers,
  markerFromTurn,
  healLocked,
  markersBlockCondition,
  markersPreventEffects,
  markerUntilTurn,
  SELF_NAME,
} from '../rules/attack-markers.mjs';
import { eachFilterMatches } from '../rules/each-filter.mjs';
import { energyRemovalGuarded } from '../rules/legacy-attached-trainer.mjs';
import { hybridsPaidByType } from '../rules/hybrid-cost.mjs';
import { abilityPreventsAttackEffects, abilityGuardsActiveEnergy, healBlockedByAbility, sideContextFor, benchLimitOfSide, pokemonBarredFromPlay } from '../rules/ability-combat.mjs';
import { rareCandyOptions, ownedCards, resetOnEvolve } from '../rules/evolved-pokemon.mjs';
import {
  activeOf,
  benchRootsOf,
  evolvedView,
  isAttached,
  isRoot,
  rootsOf,
  shownName,
  topCardOf,
  watchStacks,
} from '../pokemon-in-play.mjs';
import { abilityEffectPrevention } from '../rules/ability-effects.mjs';

import { discardCurrentStadium } from './trainer.mjs';
import {
  BENCH_LIMIT,
  attachTo,
  attachedCards,
  damageCounterMoveLocked,
  discardCard,
  drawCards,
  isBasicEnergy,
  isSpecialEnergy,
  isToolCard,
  moveToolToOpponent,
  stealOppTool,
  swapToolsWithOpponent,
  pickById,
  pokemonHasType,
  removeFromZones,
  skip,
  sourceName,
  specialEnergyShielded,
  stageOf,
} from './trainer-steps.mjs';
import { queueStadiumEvolve } from './stadium-evolve-queue.mjs';

// Pseudo-option ids for a "You may …" confirmation (negative: never a card instanceId).
export const ATTACK_YES = -11;
export const ATTACK_NO = -12;

const yesNoOptions = () => [
  { instanceId: ATTACK_YES, name: 'Yes', type: 'option' },
  { instanceId: ATTACK_NO, name: 'No', type: 'option' },
];

// ── helpers ─────────────────────────────────────────────────────────────────

/**
 * Effect shields on one of the opponent's Pokémon: a shielding Special Energy, an
 * `effectPrevent` marker ("prevent all effects of attacks … done to this Pokémon"), or the
 * same shield printed as an Ability on that side.
 */
function attackEffectShielded(ctx, owner, root, kind = 'effect') {
  if (specialEnergyShielded(owner, root, kind, ctx.draft.stadium)) return true;
  if (kind !== 'effect' || owner !== ctx.opponent || !root) return false;
  const zone = [...(owner.zones?.active || []), ...(owner.zones?.bench || [])];
  const markers = liveAttackMarkers(root, { turnNumber: ctx.draft.turn?.number || 1, zoneCards: zone });
  const ref = attackerRef(ctx);
  const attacker = ref ? attackingView(ctx, ref.card) : ctx.sourceCard;
  return markersPreventEffects(markers, attacker) || abilityShieldsEffects(ctx, owner, root, attacker);
}

function abilityShieldsEffects(ctx, owner, root, attacker) {
  const zone = [...(owner.zones?.active || []), ...(owner.zones?.bench || [])];
  const sideCtx = sideContextFor(ctx.draft, owner.playerId);
  if (abilityPreventsAttackEffects(evolvedView(zone, root), attacker, sideCtx)) return true;
  // A used timed Ability's damage-AND-effects wording shields the Pokémon too
  // (design 075 slice 3).
  return abilityEffectPrevention(sideCtx.abilityEffects, root?.instanceId, sideCtx.turnNumber).preventEffects;
}

/** The attacking Pokémon as marker filters read it: its top card, with the stamped Energy count. */
function attackingView(ctx, root) {
  return { ...topCardOf(ctx.player, root), attackEnergyCount: root.attackEnergyCount };
}

/** The attacking Pokémon while it is still in play, with its owner and zone. */
/** The name a player sees on an in-play Pokémon: its top card's, not the Basic's under it. */
const shownPokemon = (ctx, root) => shownName(ctx.draft, root) || 'that Pokémon';

function attackerRef(ctx) {
  const id = ctx.sourceCard?.instanceId;
  if (id == null) return null;
  let ref = findCard(ctx.draft, id);
  // An Ability's source can be the evolution card on top; the Pokémon in play is its root.
  if (isAttached(ref?.card) && isPokemon(ref.card)) ref = findCard(ctx.draft, ref.card.attachedTo);
  if (!ref || (ref.zoneId !== 'active' && ref.zoneId !== 'bench') || isAttached(ref.card)) return null;
  return ref;
}

// Printed Energy letter → stored `energyType` word. {N}/{Y} are deliberately absent from the
// shared display map (`ENERGY_SYMBOL_TO_TYPE`), so a step that names them needs the word
// comparison below instead of matchesSearch.
const ENERGY_LETTER_WORDS = {
  G: 'grass',
  R: 'fire',
  W: 'water',
  L: 'lightning',
  P: 'psychic',
  F: 'fighting',
  D: 'darkness',
  M: 'metal',
  Y: 'fairy',
  N: 'dragon',
  C: 'colorless',
};

function energyTypeMatches(card, letter) {
  const wanted = ENERGY_LETTER_WORDS[String(letter || '').toUpperCase()];
  if (!wanted) return false;
  // TCGdex stores `energyType` as 'Normal'/'Special' and the element in `types`; the engine's
  // own fixtures use the element directly. Check the element sources, then the printed name
  // (custom-set Energy carries only its name, "Basic Water Energy").
  const candidates = [
    card?.energyType,
    ...(Array.isArray(card?.types) ? card.types : []),
    String(card?.name || '')
      .replace(/\s*Energy.*/i, '')
      .replace(/^basic\s+/i, ''),
  ];
  return candidates.some((value) => {
    const raw = String(value || '').toLowerCase();
    return (raw === 'dark' ? 'darkness' : raw) === wanted;
  });
}

function energyMatches(card, step) {
  if (!isEnergy(card)) return false;
  if (step.basic && !isBasicEnergy(card)) return false;
  if (step.special && !isSpecialEnergy(card)) return false;
  // Primal Kyogre ex Primordial Sea (customhb-1342): "a {F} or {R} Energy" — any one of the listed types.
  if (step.energyTypes) return step.energyTypes.some((t) => energyMatches(card, { ...step, energyTypes: undefined, energyType: t }));
  if (step.energyType) {
    // An attached Energy is read by what it provides (matchesSearch); off the board only a
    // Basic Energy has a type (design 075 slice 17, compendium 668, 1776).
    return (
      matchesSearch(card, `{${step.energyType}} Energy`) ||
      (isRoot(card) && isBasicEnergy(card) && energyTypeMatches(card, step.energyType))
    );
  }
  return true;
}

function energyLabel(step) {
  const type = step.energyTypes ? `${step.energyTypes.map((t) => `{${t}}`).join(' or ')} ` : step.energyType ? `{${step.energyType}} ` : '';
  return `${step.basic ? 'Basic ' : ''}${step.special ? 'Special ' : ''}${type}Energy`;
}

function attackName(ctx) {
  return ctx.step.attackName || sourceName(ctx, 'Attack');
}

// Attack cost symbols ("Darkness", "{D}", "D") as their printed type letter for the
// extra-Energy comparison below.
const COST_TYPE_LETTERS = {
  ...Object.fromEntries(Object.entries(ENERGY_LETTER_WORDS).map(([letter, word]) => [word, letter])),
  dark: 'D',
};
function costTypeLetter(symbol) {
  const s = String(symbol || '')
    .toLowerCase()
    .replace(/[{}]/g, '');
  if (!s) return '';
  return s.length === 1 ? s.toUpperCase() : COST_TYPE_LETTERS[s] || '';
}

/**
 * "If this Pokémon has at least N extra Energy attached to it (in addition to this attack's
 * cost)" (design 048): attached Energy of the printed type (all Energy when untyped) minus
 * that type's share of the attack's printed cost. Fail closed when the attacker left play.
 */
// Handlers that read `requiresExtraEnergy` themselves (a partial effect, or their own skip);
// every other attack step with the requirement is gated by the executor (effects/executor.mjs).
export const EXTRA_ENERGY_SELF_GATED = new Set([
  'atkBenchFromDiscard',
  'atkKnockOut',
  'atkTakePrize',
  'atkDiscardOppPokemon',
  'atkShuffleOppAllBench',
  'atkBothDrawUntil',
  'atkAddMarker',
]);

/** Whether an attack step's "at least N extra Energy" requirement holds (executor gate). */
export function stepExtraEnergySatisfied(ctx) {
  return extraEnergySatisfied(ctx, ctx.step.requiresExtraEnergy);
}

/** Whether the attacker has any Energy of the step's `requiresAttachedEnergy` type (executor gate). */
export function stepAttachedEnergySatisfied(ctx) {
  const letter = ctx.step.requiresAttachedEnergy;
  return !letter || attachedEnergyOfType(ctx, letter) > 0;
}

function extraEnergySatisfied(ctx, requirement) {
  if (!requirement) return true;
  const requirements = Array.isArray(requirement) ? requirement : [requirement];
  return requirements.every(extraEnergyRequirementSatisfied.bind(null, ctx));
}

function extraEnergyRequirementSatisfied(ctx, requirement) {
  const ref = attackerRef(ctx);
  if (!ref) return false;
  const top = topCardOf(ctx.player, ref.card) || ref.card;
  const attack = (top.attacks || []).find((a) => a?.name === ctx.step.attackName);
  const cost = Array.isArray(attack?.cost) ? attack.cost : [];
  const attached = attachedCards(ctx.player, ref.card.instanceId).filter(isEnergy);
  const type = requirement.energyType ? String(requirement.energyType).toUpperCase() : null;
  const pool = type ? attached.filter((card) => energyTypeMatches(card, type)) : attached;
  const spent = type ? cost.filter((symbol) => costTypeLetter(symbol) === type).length + hybridsSpentOn(type, attached, cost) : cost.length;
  return pool.length - spent >= (requirement.count || 1);
}

/** The cost's hybrid symbols ("Fire|Water") that must take an Energy of letter `type` (hybrid-cost.mjs). */
function hybridsSpentOn(type, attached, cost) {
  const letters = Object.keys(ENERGY_LETTER_WORDS).filter((letter) => letter !== 'C');
  const units = attached.map((card) => letters.filter((letter) => energyTypeMatches(card, letter)));
  const coloured = cost
    .map((symbol) => String(symbol || '').split('|').map(costTypeLetter))
    .filter((symbol) => symbol.every((letter) => letter && letter !== 'C'));
  return hybridsPaidByType(type, units, coloured);
}

/** Up to `count` distinct cards of `cards` drawn at random; with no RNG in the context it takes from the front. */
function pickRandom(ctx, cards, count) {
  const pool = [...cards];
  const picked = [];
  while (picked.length < count && pool.length > 0) {
    const at = Math.floor((ctx.activeRng ? ctx.activeRng.next() : 0) * pool.length);
    picked.push(...pool.splice(at, 1));
  }
  return picked;
}

function shuffleOwnDeck(player, ctx) {
  shuffleInPlace(ctx.activeRng, player.zones.deck);
  ctx.events.push({ type: 'deckShuffled', playerId: player.playerId });
}

/** Swaps a player's Active Pokémon (with attachments) for one of their Benched Pokémon. */
function swapActive(player, active, benchRoot, events, turnNumber = 1) {
  moveStackBetweenZones(player.zones.active, player.zones.bench, active.instanceId);
  moveStackBetweenZones(player.zones.bench, player.zones.active, benchRoot.instanceId);
  benchRoot.movedToActiveTurn = Math.max(1, Number(turnNumber) || 1);
  clearConditions(active);
  events.push({
    type: 'cardSwitched',
    playerId: player.playerId,
    activeId: active.instanceId,
    benchId: benchRoot.instanceId,
  });
}

function discardCards(player, cards, events, extra = {}) {
  if (cards.length === 0) return;
  for (const card of cards) {
    removeFromZones(player, card);
    card.attachedTo = null;
    discardCardToPlayerZone(player, card);
  }
  events.push({
    type: 'cardsDiscarded',
    playerId: player.playerId,
    cards: cards.map((c) => ({ instanceId: c.instanceId, name: c.name })),
    ...extra,
  });
}

// A hand card the attack paid: "If you do, …" steps run only after one (executor
// requiresHandCost), and `forDamage` marks a discard the damage counts.
const handCostTag = (step) => ({ handCost: true, ...(step.countsForDamage ? { forDamage: true } : {}) });

function moveToZone(player, card, zone, from, events, reason) {
  removeFromZones(player, card);
  card.attachedTo = null;
  player.zones[zone].push(card);
  events.push({
    type: 'cardMoved',
    instanceId: card.instanceId,
    from,
    to: zone,
    playerId: player.playerId,
    ...(reason ? { reason } : {}),
  });
}

/** A card of a stack leaving play for hand or deck: it sheds its damage, Conditions and attack markers. */
function leavePlay(player, card) {
  removeFromZones(player, card);
  card.attachedTo = null;
  card.damage = 0;
  clearConditions(card);
  clearAttackMarkers(card);
}

/**
 * "You may …": ask Yes/No first, then run the effect with the confirmation remembered in
 * the memo so its own choices resume normally.
 */
function optional(handler, question) {
  return (ctx) => {
    // The offer exists only while the condition holds (Technical Machine: Spite).
    if (ctx.step.requiresOppCondition && !ctx.memo?.confirmed && !ctx.memo?.confirming) {
      const defender = ctx.opponent ? activeOf(ctx.opponent) : null;
      if (!defender || !hasAnyCondition(defender)) return skip(ctx, 'no_special_condition');
    }
    if (!ctx.step.optional || ctx.memo?.confirmed) {
      const memo = ctx.memo ? { ...ctx.memo } : undefined;
      if (memo) delete memo.confirmed;
      const confirmed = Boolean(ctx.memo?.confirmed);
      return handler({
        ...ctx,
        memo: memo && Object.keys(memo).length > 0 ? memo : undefined,
        ask: confirmed ? (args) => ctx.ask({ ...args, memo: { ...(args.memo || {}), confirmed: true } }) : ctx.ask,
      });
    }
    if (ctx.memo?.confirming) {
      if (ctx.selection?.[0] !== ATTACK_YES) return skip(ctx, 'declined');
      return optional(handler, question)({ ...ctx, selection: null, memo: { confirmed: true } });
    }
    return ctx.ask({
      prompt: `${attackName(ctx)}: ${question(ctx.step)}?`,
      options: yesNoOptions(),
      min: 1,
      max: 1,
      memo: { confirming: true },
    });
  };
}

// "1 of your Benched {L} Pokémon" / "1 of your Benched Murkrow" (design 036 D).
function benchQualifierMatches(player, root, step) {
  const top = topCardOf(player, root) || root;
  if (step.benchType && !pokemonHasType(top, step.benchType)) return false;
  if (step.benchName && String(top.name || '').toLowerCase() !== step.benchName) return false;
  return true;
}

// ── switch / gust ───────────────────────────────────────────────────────────

function atkSwitchSelf(ctx) {
  const { player } = ctx;
  const ref = attackerRef(ctx);
  if (!ref || ref.zoneId !== 'active') return skip(ctx, 'attacker_not_active');
  const bench = benchRootsOf(player).filter((c) => benchQualifierMatches(player, c, ctx.step));
  const turn = ctx.draft?.turn?.number;
  if (ctx.selection) {
    const root = bench.find((c) => c.instanceId === ctx.selection[0]);
    if (root) swapActive(player, ref.card, root, ctx.events, turn);
    return null;
  }
  if (bench.length === 0) return skip(ctx, 'no_bench_pokemon');
  if (bench.length === 1) {
    swapActive(player, ref.card, bench[0], ctx.events, turn);
    return null;
  }
  return ctx.ask({
    prompt: `${attackName(ctx)}: Choose a Benched Pokémon to switch with ${shownPokemon(ctx, ref.card)}`,
    options: bench,
    min: 1,
    max: 1,
  });
}

function atkGust(ctx) {
  const { opponent } = ctx;
  const active = activeOf(opponent);
  // Scizor Snatch: "1 of your opponent's Benched Pokémon with no damage counters on it".
  const bench = benchRootsOf(opponent).filter((c) => ctx.step.filter !== 'undamaged' || !(c.damage > 0));
  const turn = ctx.draft?.turn?.number;
  if (ctx.selection) {
    const root = bench.find((c) => c.instanceId === ctx.selection[0]);
    if (active && root) swapActive(opponent, active, root, ctx.events, turn);
    return null;
  }
  if (!active || bench.length === 0) return skip(ctx, 'no_opponent_bench');
  if (bench.length === 1) {
    swapActive(opponent, active, bench[0], ctx.events, turn);
    return null;
  }
  const opponentChooses = ctx.step.chooser === 'opponent';
  return ctx.ask({
    player: opponentChooses ? opponent.playerId : ctx.playerId,
    prompt: opponentChooses
      ? `${attackName(ctx)}: Choose your new Active Pokémon`
      : `${attackName(ctx)}: Choose 1 of your opponent's Benched Pokémon to switch in`,
    options: bench,
    min: 1,
    max: 1,
  });
}

/**
 * Brock's Protection (gym2-101): "Energy cards attached to that Pokémon can't be removed by your
 * opponent's attacks" — drops the guarded Energy from what this attack may take off `owner`'s Pokémon.
 */
function removableEnergy(ctx, owner, cards) {
  if (owner !== ctx.opponent) return cards;
  const zone = [...(owner?.zones?.active || []), ...(owner?.zones?.bench || [])];
  const activeGuarded = abilityGuardsActiveEnergy(sideContextFor(ctx.draft, owner.playerId));
  const activeId = activeOf(owner)?.instanceId;
  return cards.filter((c) => !energyRemovalGuarded(zone, c) && !(activeGuarded && isAttached(c) && c.attachedTo === activeId));
}

// ── move Energy ─────────────────────────────────────────────────────────────

function moveEnergyEnds(ctx) {
  const { player, opponent, step } = ctx;
  const ref = attackerRef(ctx);
  const attacker = ref?.card || null;
  const matches = (c) => energyMatches(c, step);
  switch (step.from) {
    case 'self':
      return {
        owner: player,
        energies: attacker ? attachedCards(player, attacker.instanceId).filter(matches) : [],
        targets: benchRootsOf(player).filter((c) => c !== attacker),
      };
    // Mothim/Ninjask Quick Touch: "… switch this Pokémon with 1 of your Benched Pokémon. If you
    // do, move [Energy] attached to this Pokémon to the new Active Pokémon." Runs after
    // atkSwitchSelf, so the attacker is now the benched card and the new Active is its target.
    case 'selfToNewActive': {
      const target = activeOf(player);
      return {
        owner: player,
        energies: attacker && target && target !== attacker ? attachedCards(player, attacker.instanceId).filter(matches) : [],
        targets: target ? [target] : [],
      };
    }
    case 'bench': {
      const target = step.to === 'active' ? activeOf(player) : attacker;
      return {
        owner: player,
        energies: benchRootsOf(player)
          .filter((c) => c !== target)
          .flatMap((root) => attachedCards(player, root.instanceId))
          .filter(matches),
        targets: target ? [target] : [],
      };
    }
    case 'opponentActive': {
      const active = activeOf(opponent);
      const toSelf = step.to === 'self';
      const toOwn = toSelf || step.to === 'own' || step.to === 'ownBench';
      return {
        owner: opponent,
        // Harvesting Scythe: the Energy lands on one of the attacker's own Pokémon; Orthworm Earth
        // Eater: on the Pokémon using it.
        ...(toOwn ? { targetOwner: player } : {}),
        energies: active ? removableEnergy(ctx, opponent, attachedCards(opponent, active.instanceId).filter(matches)) : [],
        targets: toSelf
          ? [attacker].filter(Boolean)
          : !toOwn
            ? benchRootsOf(opponent)
            : step.to === 'ownBench'
              ? benchRootsOf(player)
              : rootsOf(player),
      };
    }
    // Zweilous Split the difference: heads takes an Energy from any of their Pokémon onto one of
    // yours, tails gives one of yours to any of theirs (the Energy changes owner: moveEnergyTo).
    case 'opponentToOwn':
      return {
        owner: opponent,
        targetOwner: player,
        energies: removableEnergy(
          ctx,
          opponent,
          rootsOf(opponent).flatMap((root) => attachedCards(opponent, root.instanceId)).filter(matches)
        ),
        targets: rootsOf(player),
      };
    case 'ownToOpponent':
      return {
        owner: player,
        targetOwner: opponent,
        energies: rootsOf(player).flatMap((root) => attachedCards(player, root.instanceId)).filter(matches),
        targets: rootsOf(opponent),
      };
    case 'opponentAny':
      return {
        owner: opponent,
        energies: removableEnergy(
          ctx,
          opponent,
          rootsOf(opponent).flatMap((root) => attachedCards(opponent, root.instanceId)).filter(matches)
        ),
        targets: rootsOf(opponent),
      };
    // Espurr Energy Teaser: an Energy on a Benched Pokémon to any other of their Pokémon.
    case 'opponentBenchAny':
      return {
        owner: opponent,
        energies: removableEnergy(
          ctx,
          opponent,
          benchRootsOf(opponent).flatMap((root) => attachedCards(opponent, root.instanceId)).filter(matches)
        ),
        targets: rootsOf(opponent),
      };
    case 'opponentBench': {
      const active = activeOf(opponent);
      return {
        owner: opponent,
        energies: removableEnergy(
          ctx,
          opponent,
          benchRootsOf(opponent)
            .flatMap((root) => attachedCards(opponent, root.instanceId))
            .filter(matches)
        ),
        targets: active ? [active] : [],
      };
    }
    default:
      return {
        owner: player,
        energies: rootsOf(player).flatMap((root) => attachedCards(player, root.instanceId)).filter(matches),
        targets: rootsOf(player),
      };
  }
}

// An Energy moved onto the other player's Pokémon (Harvesting Scythe) leaves its owner's zones.
function moveEnergyTo(owner, targetOwner, energy, target, events) {
  if (targetOwner && targetOwner !== owner) removeFromZones(owner, energy);
  attachTo(targetOwner || owner, energy, target, events);
}

function atkMoveEnergy(ctx) {
  const { step } = ctx;
  const { owner, targetOwner, energies, targets } = moveEnergyEnds(ctx);
  const byId = (id) => energies.find((c) => c.instanceId === id);

  // "in any way you like" between all of your Pokémon: one Energy, then its new host, repeated.
  if (step.from === 'any' || step.from === 'opponentAny' || step.from === 'opponentBenchAny') {
    if (ctx.memo?.energyId != null) {
      const energy = byId(ctx.memo.energyId);
      const target = targets.find((c) => c.instanceId === ctx.selection?.[0]);
      if (energy && target && target.instanceId !== energy.attachedTo) attachTo(owner, energy, target, ctx.events);
      return step.spread ? askNextEnergy(ctx, energies) : null;
    }
    if (ctx.selection) {
      const energy = byId(ctx.selection[0]);
      if (!energy) return null;
      return ctx.ask({
        prompt: `${attackName(ctx)}: Choose a Pokémon to move ${energy.name} to`,
        options: targets.filter((c) => c.instanceId !== energy.attachedTo),
        min: 1,
        max: 1,
        memo: { energyId: energy.instanceId },
      });
    }
    if (energies.length === 0 || targets.length < 2) return skip(ctx, 'no_energy_to_move');
    if (!step.spread) {
      return ctx.ask({
        prompt: `${attackName(ctx)}: Choose ${energyLabel(step)} to move`,
        options: energies,
        min: 1,
        max: 1,
      });
    }
    return askNextEnergy(ctx, energies);
  }

  // Resume: a target for the picked Energy (all at once, or one at a time when spread).
  if (ctx.memo?.energyIds) {
    const target = targets.find((c) => c.instanceId === ctx.selection?.[0]);
    const picked = ctx.memo.energyIds.map(byId).filter(Boolean);
    if (!target) return skip(ctx, 'target_not_found');
    const batch = step.spread ? picked.slice(0, 1) : picked;
    for (const energy of batch) moveEnergyTo(owner, targetOwner, energy, target, ctx.events);
    return moveToTargets(ctx, picked.slice(batch.length), targets, owner, targetOwner);
  }

  if (ctx.selection) return moveToTargets(ctx, pickById(energies, ctx.selection), targets, owner, targetOwner);
  if (energies.length === 0) return skip(ctx, 'no_energy_to_move');
  if (targets.length === 0) return skip(ctx, 'no_target');
  if (step.all) return moveToTargets(ctx, energies, targets, owner, targetOwner);
  if (step.anyNumber) {
    return ctx.ask({
      prompt: `${attackName(ctx)}: Choose any number of ${energyLabel(step)} to move`,
      options: energies,
      min: 0,
      max: energies.length,
    });
  }
  const count = step.count || 1;
  if (energies.length <= count) return moveToTargets(ctx, energies, targets, owner, targetOwner);
  return ctx.ask({
    prompt: `${attackName(ctx)}: Choose ${count} ${energyLabel(step)} to move`,
    options: energies,
    min: count,
    max: count,
  });
}

function askNextEnergy(ctx, energies) {
  return ctx.ask({
    prompt: `${attackName(ctx)}: Choose an Energy to move (choose none to finish)`,
    options: energies,
    min: 0,
    max: 1,
  });
}

// `targets` never holds the Pokémon the Energy comes from (moveEnergyEnds), so one target
// takes everything without a prompt.
function moveToTargets(ctx, picked, targets, owner, targetOwner) {
  if (picked.length === 0) return null;
  if (targets.length === 0) return skip(ctx, 'no_target');
  if (targets.length === 1) {
    for (const energy of picked) moveEnergyTo(owner, targetOwner, energy, targets[0], ctx.events);
    return null;
  }
  const what = ctx.step.spread || picked.length === 1 ? picked[0].name : `${picked.length} Energy`;
  return ctx.ask({
    prompt: `${attackName(ctx)}: Choose a Pokémon to move ${what} to`,
    options: targets,
    min: 1,
    max: 1,
    memo: { energyIds: picked.map((c) => c.instanceId) },
  });
}

// ── discard from this Pokémon ───────────────────────────────────────────────

// Coin-gated self discard (design 032): "If tails, discard 2 Energy attached to this Pokémon".
// Fewer matching Energy than the count discards what there is.
function atkDiscardSelfEnergy(ctx) {
  const { player, step } = ctx;
  const ref = attackerRef(ctx);
  if (step.energyPair) return discardEnergyPair(ctx, ref);
  const energies = ref ? attachedCards(player, ref.card.instanceId).filter((c) => energyMatches(c, step)) : [];
  return discardChosen(ctx, energies, { label: energyLabel(step) });
}

// One Energy of each printed type (Latias Mist Ball: "a {R} Energy and a {P} Energy"), a basic
// Energy of the type first; one card never pays for both.
function discardEnergyPair(ctx, ref) {
  const attached = ref ? attachedCards(ctx.player, ref.card.instanceId).filter(isEnergy) : [];
  const picked = [];
  for (const energyType of ctx.step.energyPair) {
    const matches = attached.filter((c) => !picked.includes(c) && energyMatches(c, { energyType }));
    const card = matches.find((c) => isBasicEnergy(c)) || matches[0];
    if (card) picked.push(card);
  }
  if (picked.length === 0) return skip(ctx, 'no_energy');
  for (const card of picked) discardCard(ctx.draft, card, ctx.events);
  return null;
}

// "You may discard any number of [{R}] Energy cards attached to this Pokémon when you use this
// attack. If you do, …": asks for the Energy, discards it, and hands `then` the count.
function discardAnySelfEnergyThen(ctx, then) {
  const { player, step } = ctx;
  const ref = attackerRef(ctx);
  const energies = ref ? attachedCards(player, ref.card.instanceId).filter((c) => energyMatches(c, step)) : [];
  if (!ctx.selection) {
    if (energies.length === 0) return skip(ctx, 'no_energy');
    return ctx.ask({
      prompt: `${attackName(ctx)}: Choose any number of ${energyLabel(step)} to discard`,
      options: energies,
      min: 0,
      max: energies.length,
    });
  }
  const picked = pickById(energies, ctx.selection);
  for (const card of picked) discardCard(ctx.draft, card, ctx.events);
  if (picked.length > 0) then(picked.length);
  return null;
}

// Mega Diancie ex Diamond Storm: up to N Energy discarded from the attacker; the Pokémon takes
// `perEnergy` less damage per card discarded during the opponent's next turn.
function atkDiscardSelfEnergyReduce(ctx) {
  const { player, step } = ctx;
  const ref = attackerRef(ctx);
  const energies = ref ? attachedCards(player, ref.card.instanceId).filter(isEnergy) : [];
  if (!ctx.selection) {
    if (energies.length === 0) return skip(ctx, 'no_energy');
    const max = Math.min(step.upTo, energies.length);
    return ctx.ask({
      prompt: `${attackName(ctx)}: Choose up to ${max} Energy cards to discard`,
      options: energies,
      min: 0,
      max,
    });
  }
  const picked = pickById(energies, ctx.selection).slice(0, step.upTo);
  if (picked.length === 0) return null;
  for (const card of picked) discardCard(ctx.draft, card, ctx.events);
  const marker = { kind: 'incomingReduce', amount: step.perEnergy * picked.length, afterWR: !step.beforeWR, filter: null };
  return markCard(ctx, { window: 'opponentNextTurn', marker }, player, ref.card);
}

// Mega Audino ex Premium Package: "Heal N damage from 1 of your Benched Pokémon, then switch that
// Pokémon with this Pokémon. During your opponent's next turn, that Pokémon takes M less damage."
function atkHealBenchSwitch(ctx) {
  const { player, step } = ctx;
  const ref = attackerRef(ctx);
  if (!ref || ref.zoneId !== 'active') return skip(ctx, 'attacker_not_active');
  const bench = benchRootsOf(player);
  if (bench.length === 0) return skip(ctx, 'no_bench_pokemon');
  const finish = (picked) => {
    if (!stadiumBlocksHealing(ctx.draft.stadium)) healPokemon(ctx, picked, healLimit(step));
    swapActive(player, ref.card, picked, ctx.events, ctx.draft?.turn?.number);
    if (!step.reduce) return null;
    const marker = { kind: 'incomingReduce', amount: step.reduce, afterWR: !step.beforeWR, filter: null };
    return markCard(ctx, { window: 'opponentNextTurn', marker }, player, picked);
  };
  if (ctx.selection) {
    const picked = bench.find((c) => c.instanceId === ctx.selection[0]);
    return picked ? finish(picked) : skip(ctx, 'target_not_found');
  }
  if (bench.length === 1) return finish(bench[0]);
  return ctx.ask({
    prompt: `${attackName(ctx)}: Choose 1 of your Benched Pokémon to heal and switch with ${shownPokemon(ctx, ref.card)}`,
    options: bench,
    min: 1,
    max: 1,
  });
}

// Moltres Wildfire: "… If you do, discard that many cards from the top of your opponent's deck."
function atkDiscardSelfEnergyMillOpp(ctx) {
  const { opponent } = ctx;
  return discardAnySelfEnergyThen(ctx, (count) => {
    if (opponent) discardCards(opponent, opponent.zones.deck.slice(0, count), ctx.events);
  });
}

// Magneton [Skyridge 19] Electric Blast: discard every matching Energy, then put that many damage
// counters on the opponent's Benched Pokémon, one pick per counter.
function atkDiscardAllSelfEnergyBenchCounters(ctx) {
  const { player, opponent, step } = ctx;
  let remaining = ctx.memo?.remaining;
  if (remaining == null) {
    const ref = attackerRef(ctx);
    const energies = ref ? attachedCards(player, ref.card.instanceId).filter((c) => energyMatches(c, step)) : [];
    if (energies.length === 0) return skip(ctx, 'no_energy');
    for (const card of energies) discardCard(ctx.draft, card, ctx.events);
    remaining = energies.length;
  }
  const pool = opponent ? benchRootsOf(opponent) : [];
  if (pool.length === 0) return skip(ctx, 'no_target');
  if (ctx.selection && ctx.memo?.remaining != null) {
    const [card] = pickById(pool, ctx.selection);
    if (card) {
      placeCounters(ctx, card, opponent.playerId, 10);
      remaining -= 1;
    }
  }
  if (remaining <= 0) return null;
  if (pool.length === 1) {
    placeCounters(ctx, pool[0], opponent.playerId, remaining * 10);
    return null;
  }
  return ctx.ask({
    prompt: `${attackName(ctx)}: Put a damage counter on 1 of your opponent's Benched Pokémon (${remaining} left)`,
    options: pool,
    min: 1,
    max: 1,
    memo: { remaining },
  });
}

// customhb Regigigas ex Creation: "… If you do, draw 2 cards for each card you discarded in this way."
function atkDiscardSelfEnergyDraw(ctx) {
  return discardAnySelfEnergyThen(ctx, (count) => drawCards(ctx.player, count * (ctx.step.drawEach || 1), ctx.events));
}

// Reshiram & Zekrom-GX Fabled Flarebolts: "Discard up to 3 in any combination of basic {R} and
// basic {L} Energy cards from your Benched Pokémon." The damage counts the discard (forDamage).
function atkDiscardBenchEnergy(ctx) {
  const { player, step } = ctx;
  const candidates = benchRootsOf(player)
    .flatMap((root) => attachedCards(player, root.instanceId))
    .filter((c) => isBasicEnergy(c) && step.energyTypes.some((t) => energyMatches(c, { energyType: t })));
  if (ctx.selection) {
    discardCards(player, pickById(candidates, ctx.selection).slice(0, step.count), ctx.events, { forDamage: true });
    return null;
  }
  if (candidates.length === 0) return skip(ctx, 'no_energy');
  return ctx.ask({
    prompt: `${attackName(ctx)}: Choose up to ${step.count} Energy on your Benched Pokémon to discard`,
    options: candidates,
    min: 0,
    max: Math.min(step.count, candidates.length),
  });
}

// Toxtricity ex Gaia Punk: "Discard 3 {L} Energy from your Pokémon." — from any of them.
function atkDiscardOwnEnergy(ctx) {
  const { player, step } = ctx;
  const energies = rootsOf(player)
    .flatMap((root) => attachedCards(player, root.instanceId))
    .filter((c) => energyMatches(c, step));
  return discardChosen(ctx, energies, { label: energyLabel(step) });
}

// Arcanine ex Flame Swirl: "Discard 2 {R} Energy or 1 React Energy card attached to Arcanine
// ex." — the player picks which, when both are possible.
function atkDiscardSelfEnergyEither(ctx) {
  const { player, step } = ctx;
  const ref = attackerRef(ctx);
  const attached = ref ? attachedCards(player, ref.card.instanceId) : [];
  const typed = attached.filter((c) => energyMatches(c, { energyType: step.energyType }));
  const named = attached.filter((c) => isEnergy(c) && String(c.name || '').toLowerCase().includes(step.name));
  const typedOk = typed.length >= step.count;
  const discard = (cards) => {
    for (const card of cards) discardCard(ctx.draft, card, ctx.events);
    return null;
  };
  // More typed Energy than the count, not all the same card: the player picks which go.
  const discardTyped = () => {
    if (typed.length <= step.count || new Set(typed.map((c) => c.name)).size === 1) {
      return discard(typed.slice(0, step.count));
    }
    return ctx.ask({
      prompt: `${attackName(ctx)}: Choose ${step.count} {${step.energyType}} Energy to discard`,
      options: typed,
      min: step.count,
      max: step.count,
      memo: { pickTyped: true },
    });
  };
  if (ctx.selection && ctx.memo?.pickTyped) return discard(pickById(typed, ctx.selection).slice(0, step.count));
  if (ctx.selection) return ctx.selection[0] === ATTACK_YES ? discardTyped() : discard(named.slice(0, 1));
  if (typedOk && named.length > 0) {
    return ctx.ask({
      prompt: `${attackName(ctx)}: Which Energy do you discard?`,
      options: [
        { instanceId: ATTACK_YES, name: `${step.count} {${step.energyType}} Energy`, type: 'option' },
        { instanceId: ATTACK_NO, name: `1 ${named[0].name}`, type: 'option' },
      ],
      min: 1,
      max: 1,
    });
  }
  if (typedOk) return discardTyped();
  if (named.length > 0) return discard(named.slice(0, 1));
  return discard(typed);
}

// Volcarona-GX Backfire: "Put 2 {R} Energy attached to this Pokémon into your hand."
function atkMoveSelfEnergyToHand(ctx) {
  const { player, step } = ctx;
  const ref = attackerRef(ctx);
  const energies = ref ? attachedCards(player, ref.card.instanceId).filter((c) => energyMatches(c, step)) : [];
  const move = (cards) => {
    for (const card of cards) moveToZone(player, card, 'hand', 'inPlay', ctx.events, 'attack-energy-return');
    return null;
  };
  const count = Math.min(step.count || 1, energies.length);
  if (ctx.selection) return move(pickById(energies, ctx.selection).slice(0, count));
  if (count === 0) return skip(ctx, 'no_energy');
  if (energies.length <= count) return move(energies);
  return ctx.ask({
    prompt: `${attackName(ctx)}: Choose ${count} ${energyLabel(step)} to put into your hand`,
    options: energies,
    min: count,
    max: count,
  });
}

// ── discard from the opponent ───────────────────────────────────────────────

function opponentRootsInScope(opponent, scope) {
  if (scope === 'active') return [activeOf(opponent)].filter(Boolean);
  return rootsOf(opponent);
}

// Discards the chosen cards, or with `toOwnerHand` returns them to their owner's hand
// (Samurott Aqua Wash: "put 2 Energy attached to your opponent's Active Pokémon into their hand"),
// or with `toOwnerDeck` shuffles them into their owner's deck (Smoochum Psykiss).
// `chooser` is the player who picks (the opponent for Blastoise ex Hyper Whirlpool).
function discardChosen(ctx, cards, options) {
  const { step } = ctx;
  const removeAll = (picked) => {
    // Hoopa GX Wormhole GX / Decidueye Poltergeist (customhb): the cards go to their owner's Lost Zone.
    if (options.toOwnerLostZone) {
      moveToLostZone(ctx, options.toOwnerLostZone, picked);
      return null;
    }
    for (const card of picked) {
      if (options.toOwnerHand) moveToZone(options.toOwnerHand, card, 'hand', 'inPlay', ctx.events);
      else if (options.toOwnerDeck) moveToZone(options.toOwnerDeck, card, 'deck', 'inPlay', ctx.events);
      else discardCard(ctx.draft, card, ctx.events);
    }
    if (options.toOwnerDeck && picked.length > 0) shuffleOwnDeck(options.toOwnerDeck, ctx);
    recordDiscardedForDamage(ctx, picked);
    return null;
  };
  if (ctx.selection) return removeAll(pickById(cards, ctx.selection));
  if (cards.length === 0) return skip(ctx, 'nothing_to_discard');
  if (step.all || (!step.upTo && cards.length <= (step.count || 1))) return removeAll(cards);
  const max = Math.min(step.count || 1, cards.length);
  const verb = options.toOwnerHand
    ? "return to your opponent's hand"
    : options.toOwnerDeck
      ? "shuffle into your opponent's deck"
      : options.toOwnerLostZone
        ? 'put in the Lost Zone'
        : 'discard';
  return ctx.ask({
    ...(options.chooser ? { player: options.chooser.playerId } : {}),
    prompt: `${attackName(ctx)}: Choose ${step.upTo ? 'up to ' : ''}${max} ${options.label} to ${verb}`,
    options: cards,
    min: step.upTo ? 0 : max,
    max,
  });
}

function atkDiscardOppEnergy(ctx) {
  const { opponent, step } = ctx;
  if (!opponent) return skip(ctx, 'no_opponent');
  const matches = (c) => energyMatches(c, step) && removableEnergy(ctx, opponent, [c]).length > 0;

  if (step.scope === 'each') {
    // One Energy from each Pokémon; the attacker picks where a Pokémon has a choice.
    const pending = ctx.memo?.rootIds
      ? ctx.memo.rootIds
      : rootsOf(opponent)
          .filter((root) => attachedCards(opponent, root.instanceId).some(matches))
          .map((root) => root.instanceId);
    let [current, ...rest] = pending;
    if (ctx.memo?.rootIds && ctx.selection) {
      const energy = attachedCards(opponent, current).filter(matches).find((c) => c.instanceId === ctx.selection[0]);
      if (energy) discardCard(ctx.draft, energy, ctx.events);
      [current, ...rest] = rest;
    }
    while (current != null) {
      const energies = attachedCards(opponent, current).filter(matches);
      if (energies.length > 1) {
        return ctx.ask({
          prompt: `${attackName(ctx)}: Choose an Energy to discard from ${shownPokemon(ctx, findCard(ctx.draft, current)?.card)}`,
          options: energies,
          min: 1,
          max: 1,
          memo: { rootIds: [current, ...rest] },
        });
      }
      if (energies.length === 1) discardCard(ctx.draft, energies[0], ctx.events);
      [current, ...rest] = rest;
    }
    return null;
  }

  const energies = opponentRootsInScope(opponent, step.scope)
    .flatMap((root) => attachedCards(opponent, root.instanceId))
    .filter(matches);
  return discardChosen(ctx, energies, {
    label: energyLabel(step),
    toOwnerHand: step.toHand ? opponent : null,
    toOwnerDeck: step.toDeck ? opponent : null,
    toOwnerLostZone: step.toLostZone ? opponent : null,
    chooser: step.chooser === 'opponent' ? opponent : null,
  });
}

// Tapu Bulu GX Guardian of Alola GX: "Discard all Energy from your opponent's Active Pokémon, then
// for each Energy card discarded, search your deck and attach a {G} Energy to this Pokémon." The
// search is mandatory and every card is identical in kind, so it takes up to one match per discard.
function atkDiscardOppEnergyAttachFromDeck(ctx) {
  const { player, opponent, step } = ctx;
  if (!opponent) return skip(ctx, 'no_opponent');
  const defender = activeOf(opponent);
  const discarded = defender
    ? removableEnergy(ctx, opponent, attachedCards(opponent, defender.instanceId).filter(isEnergy))
    : [];
  if (discarded.length === 0) return skip(ctx, 'nothing_to_discard');
  for (const card of discarded) discardCard(ctx.draft, card, ctx.events);
  const target = attackerRef(ctx)?.card;
  if (!target) return null;
  const matches = player.zones.deck.filter((c) => energyMatches(c, step)).slice(0, discarded.length);
  for (const card of matches) attachTo(player, card, target, ctx.events);
  shuffleOwnDeck(player, ctx);
  return null;
}

// Technical Machine: Fluorite — search the deck for the primary kind; when none is found (or
// none is taken), the Technical Machine that granted the attack is discarded and the fallback
// kinds are searched one by one. Stages resume through the memo.
const SEARCH_KIND_TESTS = {
  aceSpec: { label: 'an ACE SPEC card', test: isAceSpecCard },
  supporter: { label: 'a Supporter card', test: (card) => matchesSearch(card, 'supporter') },
  energy: { label: 'an Energy card', test: (card) => isEnergy(card) },
};

function grantingTool(ctx) {
  const ref = attackerRef(ctx);
  if (!ref) return null;
  const name = attackName(ctx);
  return (
    attachedCards(ctx.player, ref.card.instanceId).find(
      (c) => !isPokemon(c) && !isEnergy(c) && parseGrantedAttacks(c).some((a) => a.name === name)
    ) || null
  );
}

function atkSearchDeckFallback(ctx) {
  const { player, step } = ctx;
  const deck = player.zones.deck;
  const kinds = [step.primary, ...(step.fallback || [])];
  const take = (card) => moveToZone(player, card, 'hand', 'deck', ctx.events);
  const finish = () => {
    shuffleOwnDeck(player, ctx);
    return null;
  };
  const askKind = (index, memo) => {
    const kind = SEARCH_KIND_TESTS[kinds[index]];
    const options = deck.filter(kind.test);
    if (options.length === 0) return null;
    return ctx.ask({
      prompt: `${attackName(ctx)}: Search your deck for ${kind.label}`,
      options,
      min: 0,
      max: 1,
      memo: { ...memo, index },
    });
  };
  // Advances to the first later kind that has cards to offer; null when none is left.
  const askFrom = (index, memo) => {
    for (let i = index; i < kinds.length; i++) {
      const asked = askKind(i, memo);
      if (asked) return asked;
    }
    return finish();
  };
  const fallBack = () => {
    const tool = step.discardGrantingTool ? grantingTool(ctx) : null;
    if (tool) discardCard(ctx.draft, tool, ctx.events);
    return askFrom(1, { fellBack: true });
  };

  if (!ctx.memo) return askKind(0, {}) || fallBack();
  // A cancelled optional choice resumes with no selection: nothing was taken from that kind.
  const { index, fellBack } = ctx.memo;
  const picked = deck.find((c) => c.instanceId === ctx.selection?.[0] && SEARCH_KIND_TESTS[kinds[index]].test(c));
  if (picked) take(picked);
  if (!fellBack) return picked ? finish() : fallBack();
  return askFrom(index + 1, { fellBack: true });
}

// Articuno-GX Cold Crush-GX: every matching Energy leaves both Active Pokémon. An effect-shield
// special Energy on the opponent's Active (Wash/Rocky/Mist) protects only that side.
function atkDiscardBothActiveEnergy(ctx) {
  const { player, opponent, step } = ctx;
  const matches = (c) => energyMatches(c, step);
  if (!step.all && step.count) return discardCountFromBothActives(ctx, matches);
  let discarded = 0;
  const drain = (owner, root) => {
    if (!root) return;
    for (const card of removableEnergy(ctx, owner, attachedCards(owner, root.instanceId).filter(matches))) {
      discardCard(ctx.draft, card, ctx.events);
      discarded += 1;
    }
  };
  if (opponent) {
    const root = activeOf(opponent);
    if (root && !attackEffectShielded(ctx, opponent, root, 'effect')) drain(opponent, root);
  }
  drain(player, activeOf(player));
  return discarded === 0 ? skip(ctx, 'no_energy') : null;
}

// "Discard 1 Energy from both Active Pokémon": the attacker picks each side's Energy when it has
// a choice; the opponent's Active is skipped when an effect shield protects it.
function discardCountFromBothActives(ctx, matches) {
  const { player, opponent, step } = ctx;
  const sides = [];
  const oppRoot = opponent ? activeOf(opponent) : null;
  if (oppRoot && !attackEffectShielded(ctx, opponent, oppRoot, 'effect')) sides.push({ owner: opponent, root: oppRoot });
  const ownRoot = activeOf(player);
  if (ownRoot) sides.push({ owner: player, root: ownRoot });
  const energiesOf = ({ owner, root }) =>
    removableEnergy(ctx, owner, attachedCards(owner, root.instanceId).filter(matches));

  let index = ctx.memo?.index ?? 0;
  let discarded = ctx.memo?.discarded ?? 0;
  if (ctx.memo && ctx.selection) {
    const picked = pickById(energiesOf(sides[index]), ctx.selection);
    for (const card of picked) discardCard(ctx.draft, card, ctx.events);
    discarded += picked.length;
    index += 1;
  }
  for (; index < sides.length; index++) {
    const energies = energiesOf(sides[index]);
    if (energies.length === 0) continue;
    if (energies.length <= step.count) {
      for (const card of energies) discardCard(ctx.draft, card, ctx.events);
      discarded += energies.length;
      continue;
    }
    return ctx.ask({
      prompt: `${attackName(ctx)}: Choose ${step.count} Energy to discard from ${shownPokemon(ctx, sides[index].root)}`,
      options: energies,
      min: step.count,
      max: step.count,
      memo: { index, discarded },
    });
  }
  return discarded === 0 ? skip(ctx, 'no_energy') : null;
}

function atkDiscardOppTools(ctx) {
  const { opponent, step } = ctx;
  if (!opponent) return skip(ctx, 'no_opponent');
  const tools = opponentRootsInScope(opponent, step.scope)
    .flatMap((root) => attachedCards(opponent, root.instanceId))
    .filter(isToolCard);
  return discardChosen(ctx, tools, { label: 'Pokémon Tool', toOwnerLostZone: ctx.step.toLostZone ? ctx.opponent : null });
}

// Electivire LV.X Pulse Barrier: "Discard all of your opponent's Pokémon Tool cards and Stadium
// cards in play. If you do, …" — the chained marker follows any discard.
function atkDiscardOppToolsAndStadium(ctx) {
  const { opponent } = ctx;
  if (!opponent) return skip(ctx, 'no_opponent');
  const tools = rootsOf(opponent)
    .flatMap((root) => attachedCards(opponent, root.instanceId))
    .filter(isToolCard);
  discardCards(opponent, tools, ctx.events);
  const stadium = ctx.draft.stadium;
  const theirStadium = stadium && (stadium.ownerId || stadium.playerId) === opponent.playerId;
  if (theirStadium) discardCurrentStadium(ctx.draft, ctx.events, ctx.playerId);
  if (tools.length === 0 && !theirStadium) return skip(ctx, 'nothing_to_discard');
  return addChainedMarker(ctx);
}

// Alakazam Card Trick: the Energy of one printed type attached to the attacking Pokémon.
function attachedEnergyOfType(ctx, letter) {
  const ref = attackerRef(ctx);
  if (!ref) return 0;
  return attachedCards(ctx.player, ref.card.instanceId).filter((card) => energyMatches(card, { energyType: letter })).length;
}

function atkDiscardOppHand(ctx) {
  const { opponent, step } = ctx;
  if (!opponent) return skip(ctx, 'no_opponent');
  const hand = opponent.zones.hand || [];
  // Chomper's "If you do": the acting player's hand cost is paid once the opponent's card is gone.
  const discard = (cards) => {
    discardCards(opponent, cards, ctx.events);
    if (step.paysCost && cards.length > 0) {
      ctx.events.push({ type: 'opponentHandCardsDiscarded', playerId: ctx.player.playerId, count: cards.length, handCost: true });
    }
  };
  if (ctx.selection) {
    discard(pickById(hand, ctx.selection));
    return null;
  }
  if (hand.length === 0) return skip(ctx, 'empty_hand');
  // Ninjask Chip Off / Feraligatr Pull Away: "… until your opponent has N cards left".
  if (step.leaveCount != null && hand.length <= step.leaveCount) return skip(ctx, 'condition_unmet');
  // Mewtwo & Thanos-GX Decimation GX: half of the hand, rounded down.
  const wanted = step.half
    ? Math.floor(hand.length / 2)
    : step.perAttachedEnergyType
      ? attachedEnergyOfType(ctx, step.perAttachedEnergyType) * (step.count || 1)
      : step.count || 1;
  if (wanted === 0) return skip(ctx, 'nothing_to_discard');
  const count = step.leaveCount != null ? hand.length - step.leaveCount : Math.min(wanted, hand.length);
  if (step.random || hand.length <= count) {
    discard(pickRandom(ctx, hand, count));
    return null;
  }
  return ctx.ask({
    player: opponent.playerId,
    prompt: `${attackName(ctx)}: Choose ${count} card${count === 1 ? '' : 's'} to discard from your hand`,
    options: hand,
    min: count,
    max: count,
  });
}

// ── mill ────────────────────────────────────────────────────────────────────

/** Hand Energy cards an `atkDiscardHandEnergy` step may discard. */
export function handEnergyForDiscard(player, step) {
  return (player?.zones?.hand || []).filter((card) => energyMatches(card, step));
}

// Voltage Shoot: discard exactly `count` matching Energy cards from the hand before damage.
// The attack legality gate refuses the attack when the hand holds fewer.
function atkDiscardHandEnergy(ctx) {
  const { player, step } = ctx;
  const candidates = handEnergyForDiscard(player, step);
  const count = step.count || 1;
  if (ctx.selection) {
    const picked = pickById(candidates, ctx.selection).slice(0, count);
    if (picked.length < count) return skip(ctx, 'not_enough_energy');
    discardCards(player, picked, ctx.events, handCostTag(step));
    return null;
  }
  if (candidates.length < count) return skip(ctx, 'not_enough_energy');
  if (candidates.length === count) {
    discardCards(player, candidates, ctx.events, handCostTag(step));
    return null;
  }
  return ctx.ask({
    prompt: `${attackName(ctx)}: Choose ${count} ${energyLabel(step)} card${count === 1 ? '' : 's'} to discard from your hand`,
    options: candidates,
    min: count,
    max: count,
  });
}

// Design 036 A11: discard N cards, any number, the whole hand, or a kind-filtered subset
// ("Discard any number of Supporter cards"; Ditch and Splash / Chuck Away, design 048).
function atkDiscardOwnHand(ctx) {
  const { player, step } = ctx;
  const hand = player.zones.hand || [];
  const kinds = step.whatAny || (step.what ? [step.what] : []);
  const candidates = kinds.length ? hand.filter((card) => kinds.some((kind) => matchesSearch(card, kind))) : hand;
  const tag = handCostTag(step);
  if (ctx.selection) {
    const picked = pickById(candidates, ctx.selection);
    const required = !step.upTo && typeof step.count === 'number' ? step.count : 0;
    if (picked.length < required) return skip(ctx, 'not_enough_cards');
    discardCards(player, picked, ctx.events, tag);
    return null;
  }
  if (step.count === 'all') {
    discardCards(player, [...hand], ctx.events, tag);
    return null;
  }
  if (candidates.length === 0) return skip(ctx, 'empty_hand');
  if (step.count === 'any') {
    return ctx.ask({
      prompt: `${attackName(ctx)}: Choose any number of ${step.what ? `${step.what} ` : ''}cards to discard from your hand`,
      options: candidates,
      min: 0,
      max: candidates.length,
    });
  }
  const max = Math.min(step.count || 1, candidates.length);
  if (step.upTo) {
    return ctx.ask({
      prompt: `${attackName(ctx)}: Choose up to ${max} ${step.what ? `${step.what} ` : ''}card(s) to discard from your hand`,
      options: candidates,
      min: 0,
      max,
    });
  }
  const count = step.count || 1;
  if (candidates.length < count) return skip(ctx, 'not_enough_cards');
  if (candidates.length === count) {
    discardCards(player, [...candidates], ctx.events, tag);
    return null;
  }
  return ctx.ask({
    prompt: `${attackName(ctx)}: Choose ${count} card${count === 1 ? '' : 's'} to discard from your hand`,
    options: candidates,
    min: count,
    max: count,
  });
}

/**
 * Cards a before-damage discard moved for the damage to read ("If that card is a {R} Energy
 * card, …", attack-conditions.mjs discardedCardIs). The reducer clears the record when the next
 * attack starts and at turn end.
 */
function recordDiscardedForDamage(ctx, cards) {
  if (!ctx.step.countsForDamage || cards.length === 0) return;
  ctx.draft.attackDiscardedForDamage = [
    ...(ctx.draft.attackDiscardedForDamage || []),
    ...cards.map((card) => card.instanceId),
  ];
}

function atkMill(ctx) {
  const { player, opponent, step } = ctx;
  const sides = step.side === 'self' ? [player] : step.side === 'each' ? [player, opponent] : [opponent];
  // Dialga-EX Fast Forward: one card for each named Energy attached to this Pokémon.
  const ref = step.perAttachedEnergy || step.perAttachedEnergyOf ? attackerRef(ctx) : null;
  const attached = ref ? attachedCards(player, ref.card.instanceId) : [];
  const count = step.perAttachedEnergy
    ? attached.filter((c) => isEnergy(c) && String(c.name || '').toLowerCase().includes(step.perAttachedEnergy)).length
    : step.perAttachedEnergyOf
      ? attached.filter((c) => energyMatches(c, step.perAttachedEnergyOf)).length
      : step.perAttachedThisEffect
        ? ctx.attachedThisEffect || 0
        : step.perOpponentHandCards
          ? Math.floor((opponent?.zones?.hand || []).length / step.perOpponentHandCards)
          : step.count || 1;
  if (count === 0) return skip(ctx, 'nothing_to_mill');
  let milled = 0;
  for (const side of sides.filter(Boolean)) {
    // Mewtwo & Thanos-GX Decimation GX: half of that deck, rounded down.
    const cards = side.zones.deck.slice(0, step.half ? Math.floor(side.zones.deck.length / 2) : count);
    discardCards(side, cards, ctx.events);
    recordDiscardedForDamage(ctx, cards);
    milled += cards.length;
  }
  return milled === 0 && step.half ? skip(ctx, 'nothing_to_mill') : null;
}

// Mimikyu GX Copycat GX: pick 1 of the opponent's Benched Pokémon, then optionally move every
// Energy and Tool attached to it (not the Pokémon stacked on it) onto 1 of your Benched Pokémon.
// A moved card keeps its owner; a Tool the destination has no room for is discarded.
function atkMoveBenchAttached(ctx) {
  const { player, opponent } = ctx;
  const benched = benchRootsOf(opponent).filter((root) => !attackEffectShielded(ctx, opponent, root));
  let source;
  if (ctx.memo?.sourceId != null) source = benched.find((c) => c.instanceId === ctx.memo.sourceId);
  else if (benched.length === 1) source = benched[0];
  else if (ctx.selection) source = benched.find((c) => c.instanceId === ctx.selection[0]);
  else if (benched.length === 0) return skip(ctx, 'no_opponent_bench');
  else {
    return ctx.ask({
      prompt: `${attackName(ctx)}: Choose 1 of your opponent's Benched Pokémon`,
      options: benched,
      min: 1,
      max: 1,
    });
  }
  if (!source) return skip(ctx, 'target_not_found');
  const moving = attachedCards(opponent, source.instanceId).filter((c) => !isPokemon(c));
  if (moving.length === 0) return skip(ctx, 'nothing_attached');
  const mine = benchRootsOf(player);
  if (mine.length === 0) return skip(ctx, 'no_bench');
  if (ctx.memo?.sourceId != null) {
    const dest = mine.find((c) => c.instanceId === ctx.selection?.[0]);
    if (!dest) return null;
    for (const card of moving) {
      if (isToolCard(card) && attachedCards(player, dest.instanceId).some(isToolCard)) {
        discardCard(ctx.draft, card, ctx.events);
        continue;
      }
      removeFromZones(opponent, card);
      attachTo(player, card, dest, ctx.events);
    }
    return null;
  }
  return ctx.ask({
    prompt: `${attackName(ctx)}: Move all cards attached to ${source.name} to which of your Benched Pokémon? (choose none to leave them)`,
    options: mine,
    min: 0,
    max: 1,
    memo: { sourceId: source.instanceId },
  });
}

// Drilbur Dig Up: the bottom card of your own deck goes into your hand (not a draw, so no draw lock).
function atkBottomToHand(ctx) {
  const { player } = ctx;
  const card = player.zones.deck?.[player.zones.deck.length - 1];
  if (!card) return skip(ctx, 'empty_deck');
  player.zones.deck.pop();
  player.zones.hand.push(card);
  ctx.events.push({ type: 'cardMoved', instanceId: card.instanceId, from: 'deck', to: 'hand', playerId: player.playerId });
  return null;
}

// Tyranitar V Tyrant's Will: the top card of the opponent's deck goes into the acting player's
// hand (it keeps its ownerId, so it returns to its owner's piles).
function atkTakeOppDeckTop(ctx) {
  const { player, opponent } = ctx;
  const card = opponent?.zones?.deck?.[0];
  if (!card) return skip(ctx, 'opponent_deck_empty');
  opponent.zones.deck.shift();
  card.attachedTo = null;
  player.zones.hand.push(card);
  ctx.events.push({ type: 'cardMoved', instanceId: card.instanceId, from: 'deck', to: 'hand', playerId: player.playerId });
  return null;
}

// Golduck Mind Play: pick 1 card from the opponent's hand without looking and look at it. The
// card stays in their hand; the damage and atkDiscardRecordedIf read the record.
function atkPickOppHandCard(ctx) {
  const { opponent, player } = ctx;
  const hand = opponent?.zones?.hand || [];
  if (hand.length === 0) return skip(ctx, 'empty_hand');
  const [card] = pickRandom(ctx, hand, 1);
  ctx.events.push({ type: 'cardsRevealed', playerId: player.playerId, cards: [revealedCard(card)] });
  recordDiscardedForDamage(ctx, [card]);
  return null;
}

// Golduck Mind Play: "If that card is a Trainer card, …, and discard that card."
function atkDiscardRecordedIf(ctx) {
  const { opponent, step } = ctx;
  const ids = ctx.draft.attackDiscardedForDamage || [];
  const card = (opponent?.zones?.hand || []).find((c) => ids.includes(c.instanceId));
  if (!card) return skip(ctx, 'nothing_recorded');
  if (/^trainer card$/.test(step.phrase) && !isTrainer(card)) return skip(ctx, 'not_matching');
  discardCards(opponent, [card], ctx.events);
  return null;
}

// Coalossal VMAX Eruption Shot: "If that card is an Energy card, … and attach that card to this
// Pokémon" — the card the before-damage discard recorded, when it matches.
function atkAttachDiscardedForDamage(ctx) {
  const { player, step } = ctx;
  const ref = attackerRef(ctx);
  if (!ref) return skip(ctx, 'attacker_gone');
  const ids = ctx.draft.attackDiscardedForDamage || [];
  const card = (player.zones.discard || []).find((c) => ids.includes(c.instanceId));
  if (!card) return skip(ctx, 'nothing_discarded');
  const matches = /energy card$/.test(step.phrase) ? isEnergy(card) && !isTrainer(card) : true;
  if (!matches) return skip(ctx, 'not_matching');
  attachTo(player, card, ref.card, ctx.events);
  return null;
}

// Magcargo-GX Crushing Charge: discard the deck top, then attach it to 1 of your Pokémon when it
// is a Basic Energy card. Caterpie Feed (`target: 'self'`, `anyEnergy`): any Energy card goes onto
// the attacker, every other card heals it (`healOtherwise`).
function atkMillAttachIfEnergy(ctx) {
  const { player, step } = ctx;
  const deck = player.zones.deck || [];
  if (deck.length === 0) return skip(ctx, 'empty_deck');
  const [card] = deck.splice(0, 1);
  discardCards(player, [card], ctx.events);
  const attachable = step.energyType
    ? energyMatches(card, step)
    : step.anyEnergy
      ? isEnergy(card) && !isTrainer(card)
      : isBasicEnergy(card);
  if (!attachable) {
    if (!step.healOtherwise) return null;
    const self = attackerRef(ctx)?.card;
    if (!self) return skip(ctx, 'attacker_gone');
    if (stadiumBlocksHealing(ctx.draft.stadium)) return skip(ctx, 'healing_blocked');
    return healPokemon(ctx, self, step.healOtherwise) ? null : skip(ctx, 'nothing_to_heal');
  }
  const targets = step.target === 'self' ? [attackerRef(ctx)?.card].filter(Boolean) : rootsOf(player);
  if (targets.length === 0) return skip(ctx, 'no_target');
  const attach = (target) => {
    const milled = (player.zones.discard || []).find((c) => c.instanceId === card.instanceId);
    if (!milled) return skip(ctx, 'card_moved');
    attachTo(player, milled, target, ctx.events);
    return null;
  };
  if (targets.length === 1) return attach(targets[0]);
  if (ctx.selection) {
    const target = targets.find((c) => c.instanceId === ctx.selection[0]);
    return target ? attach(target) : skip(ctx, 'target_not_found');
  }
  return ctx.ask({
    prompt: `${attackName(ctx)}: Attach the discarded Basic Energy to which Pokémon?`,
    options: targets,
    min: 1,
    max: 1,
  });
}

// Hisuian Basculin Swim (customhb-1201): draw the top card; an Energy card drawn is attached to the attacker.
function atkDrawAttachIfEnergy(ctx) {
  const { player } = ctx;
  const top = (player.zones.deck || [])[0];
  if (!top) return skip(ctx, 'nothing_to_draw');
  drawCards(player, 1, ctx.events);
  if (!player.zones.hand.includes(top) || !isEnergy(top) || isTrainer(top)) return null;
  const self = attackerRef(ctx)?.card;
  if (!self) return skip(ctx, 'attacker_gone');
  attachTo(player, top, self, ctx.events);
  return null;
}

// Excadrill Excavation (customhb-1194): look at the bottom card of the deck; the printed Energy
// goes straight onto 1 of your Pokémon; anything else is discarded when printed (`discardOtherwise`),
// or stays on the bottom. The card stays at the bottom while the target is picked.
function atkDeckBottomAttachIfEnergy(ctx) {
  const { player, step } = ctx;
  const deck = player.zones.deck || [];
  const lookedAt = ctx.memo?.cardId != null ? deck.find((c) => c.instanceId === ctx.memo.cardId) : deck[deck.length - 1];
  if (!lookedAt) return skip(ctx, ctx.memo?.cardId != null ? 'card_moved' : 'empty_deck');
  if (ctx.memo?.cardId == null) {
    ctx.events.push({ type: 'cardsRevealed', playerId: player.playerId, revealedTo: player.playerId, cards: [revealedCard(lookedAt)] });
  }
  if (!energyMatches(lookedAt, step)) {
    if (!step.discardOtherwise) return null;
    deck.splice(deck.indexOf(lookedAt), 1);
    discardCards(player, [lookedAt], ctx.events);
    return null;
  }
  const targets = rootsOf(player);
  if (targets.length === 0) return skip(ctx, 'no_target');
  const target =
    targets.length === 1 ? targets[0] : ctx.selection ? targets.find((c) => c.instanceId === ctx.selection[0]) : null;
  if (target) {
    attachTo(player, lookedAt, target, ctx.events);
    return null;
  }
  if (ctx.selection) return skip(ctx, 'target_not_found');
  return ctx.ask({
    prompt: `${sourceName(ctx, 'Ability')}: Attach ${lookedAt.name} to which Pokémon?`,
    options: targets,
    min: 1,
    max: 1,
    memo: { cardId: lookedAt.instanceId },
    });
}

// Excadrill Excavation: look at the bottom card of the deck. A matching Energy is attached to one of
// your Pokémon; any other card goes to the hand.
function atkLookBottomAttachElseHand(ctx) {
  const { player, step } = ctx;
  const deck = player.zones.deck || [];
  const card = ctx.memo?.cardId != null ? deck.find((c) => c.instanceId === ctx.memo.cardId) : deck[deck.length - 1];
  if (!card) return skip(ctx, 'empty_deck');
  if (ctx.memo?.cardId == null) ctx.events.push({ type: 'cardsLookedAt', playerId: ctx.playerId, count: 1 });
  const targets = rootsOf(player);
  if (!energyMatches(card, step) || targets.length === 0) {
    removeFromZones(player, card);
    player.zones.hand.push(card);
    ctx.events.push({ type: 'cardMoved', instanceId: card.instanceId, from: 'deck', to: 'hand', playerId: player.playerId });
    return null;
  }
  if (targets.length === 1) {
    attachTo(player, card, targets[0], ctx.events);
    return null;
  }
  if (ctx.memo?.cardId != null && ctx.selection) {
    const target = targets.find((c) => c.instanceId === ctx.selection[0]);
    if (!target) return skip(ctx, 'target_not_found');
    attachTo(player, card, target, ctx.events);
    return null;
  }
  return ctx.ask({
    prompt: `${sourceName(ctx, 'Ability')}: Attach ${card.name} to which Pokémon?`,
    options: targets,
    min: 1,
    max: 1,
    memo: { cardId: card.instanceId },
  });
}

// Guzzlord-GX Eat Sloppily / Torkoal Flaming Honk: discard the top N cards, then attach the
// Energy cards (of the printed type) among them to this Pokémon, or to your Pokémon one by one.
// Customhb Gengar VMAX G-Max Swallow Up (`step.from: 'opponent'`): look at the top N of the
// opponent's deck instead; the Energy among them is attached to your Pokémon, the rest stay on
// top. An attached card keeps its owner, so it goes to their discard pile when it leaves play.
function atkMillAttachMatching(ctx) {
  const { player, opponent, step } = ctx;
  const fromOpponent = step.from === 'opponent';
  const holder = fromOpponent ? opponent : player;
  let pending = ctx.memo?.pending;
  if (!pending) {
    if (!holder) return skip(ctx, 'no_opponent');
    const deck = holder.zones.deck || [];
    if (deck.length === 0) return skip(ctx, 'empty_deck');
    const taken = deck.slice(0, Math.min(step.count || 1, deck.length));
    if (fromOpponent) ctx.events.push({ type: 'cardsLookedAt', playerId: ctx.playerId, count: taken.length });
    else {
      deck.splice(0, taken.length);
      discardCards(player, taken, ctx.events);
    }
    pending = taken
      .filter(
        (c) =>
          isEnergy(c) &&
          (!step.basic || isBasicEnergy(c)) &&
          (!step.energyType || energyMatches(c, { energyType: step.energyType }))
      )
      .map((c) => c.instanceId);
  }
  const heldAt = (id) => (holder.zones[fromOpponent ? 'deck' : 'discard'] || []).find((c) => c.instanceId === id);
  const attachPending = (card, root) => {
    if (fromOpponent) removeFromZones(holder, card);
    attachTo(player, card, root, ctx.events);
  };
  if (step.target === 'self') {
    const ref = attackerRef(ctx);
    if (!ref) return skip(ctx, 'attacker_left_play');
    for (const id of pending) {
      const card = heldAt(id);
      if (card) attachPending(card, ref.card);
    }
    return null;
  }
  if (step.target === 'oneBench') {
    if (pending.length === 0) return null;
    const benched = benchRootsOf(player).filter(
      (c) => !step.pokemonType || pokemonHasType(topCardOf(player, c) || c, step.pokemonType)
    );
    if (benched.length === 0) return skip(ctx, 'no_target');
    const picked = ctx.memo?.pending && ctx.selection ? benched.find((c) => c.instanceId === ctx.selection[0]) : null;
    const target = benched.length === 1 ? benched[0] : picked;
    if (target) {
      for (const id of pending) {
        const card = heldAt(id);
        if (card) attachPending(card, target);
      }
      return null;
    }
    if (ctx.memo?.pending && ctx.selection) return skip(ctx, 'target_not_found');
    return ctx.ask({
      prompt: `${attackName(ctx)}: Attach the discarded Basic Energy to which Benched Pokémon?`,
      options: benched,
      min: 1,
      max: 1,
      memo: { pending },
    });
  }
  const targets = rootsOf(player);
  let [current, ...rest] = pending;
  if (ctx.memo?.pending && ctx.selection) {
    const target = targets.find((c) => c.instanceId === ctx.selection[0]);
    const card = heldAt(current);
    if (target && card) attachPending(card, target);
    [current, ...rest] = rest;
  }
  for (; current != null; [current, ...rest] = rest) {
    const card = heldAt(current);
    if (!card || targets.length === 0) continue;
    if (targets.length === 1) {
      attachPending(card, targets[0]);
      continue;
    }
    return ctx.ask({
      prompt: `${attackName(ctx)}: Attach ${card.name} to which Pokémon?`,
      options: targets,
      min: 1,
      max: 1,
      memo: { pending: [current, ...rest] },
    });
  }
  return null;
}

// ── attach from the discard pile / hand ─────────────────────────────────────

// A printed group or mark on the Pokémon: 'rapid strike' (subtypes), 'team plasma' (the name),
// 'δ' (Delta Species) — the same places attack-damage-context.mjs ruleBoxKinds reads.
function rootHasTag(player, root, tag) {
  const top = topCardOf(player, root) || root;
  const label = `${top.name || ''} ${[top.subtypes || []].flat().join(' ')}`.toLowerCase();
  return tag === 'δ' ? /δ|delta species/.test(label) : label.includes(tag);
}

function attachTargets(ctx) {
  const { player, step } = ctx;
  if (step.target === 'self') {
    const ref = attackerRef(ctx);
    return ref ? [ref.card] : [];
  }
  const attacker = attackerRef(ctx)?.card;
  const tagged = (c) => !step.tag || rootHasTag(player, c, step.tag);
  if (step.target === 'bench') {
    return benchRootsOf(player).filter(
      (c) =>
        c !== attacker &&
        tagged(c) &&
        (!step.targetEx || /-EX$/.test(String(topCardOf(player, c)?.name || '')))
    );
  }
  return rootsOf(player).filter(
    (c) => tagged(c) && (!step.pokemonType || pokemonHasType(topCardOf(player, c) || c, step.pokemonType))
  );
}

/** Shaymin LV.X Seed Flare: "… for each {G} Energy attached in this way" counts these attaches. */
function recordAttachedForDamage(ctx, cards) {
  if (!ctx.step.countsForDamage || cards.length === 0) return;
  ctx.draft.attackAttachedForDamage = (ctx.draft.attackAttachedForDamage || 0) + cards.length;
}

// An Energy taken from the opponent's discard pile leaves their zones before joining yours.
function attachFromSource(ctx, card, target) {
  if (ctx.step.source === 'oppDiscard' && ctx.opponent) removeFromZones(ctx.opponent, card);
  attachTo(ctx.player, card, target, ctx.events);
}

function attachPicked(ctx, picked, targets) {
  const { player, step } = ctx;
  if (picked.length === 0) return null;
  if (targets.length === 1) {
    for (const card of picked) attachFromSource(ctx, card, targets[0]);
    recordAttachedForDamage(ctx, picked);
    return null;
  }
  const what = step.spread || picked.length === 1 ? picked[0].name : `${picked.length} Energy`;
  return ctx.ask({
    prompt: `${attackName(ctx)}: Choose a Pokémon to attach ${what} to`,
    options: targets,
    min: 1,
    max: 1,
    memo: { cardIds: picked.map((c) => c.instanceId) },
  });
}

// `source: 'deckTop'` (Ampharos-EX Thunder Rod, Dragonite VSTAR Draconic Star, Lapras ex Larimar
// Rain, Hatterene V Horoscope): Energy found in the top `look` cards; `rest: 'shuffle'` shuffles
// the deck once the attaching is done.
function atkAttach(ctx) {
  const { player, step } = ctx;
  if (step.source === 'deckTop' && !ctx.selection && !ctx.memo?.cardIds) {
    ctx.events.push({ type: 'cardsLookedAt', playerId: player.playerId, count: Math.min(step.look, player.zones.deck.length) });
    // Hydreigon Tri Howl discards the looked-at cards it did not attach: remember which they were
    // across the attach choices.
    if (step.rest === 'discard') player.lookedAtTopIds = player.zones.deck.slice(0, step.look).map((c) => c.instanceId);
  }
  const pending = attachFromZone(ctx);
  if (!pending && step.source === 'deckTop' && step.rest === 'shuffle') shuffleOwnDeck(player, ctx);
  // The looked-at cards not attached are the top `look` minus what this effect attached.
  if (!pending && step.source === 'deckTop' && step.rest === 'discard') {
    const looked = new Set(player.lookedAtTopIds || []);
    delete player.lookedAtTopIds;
    discardCards(player, player.zones.deck.filter((c) => looked.has(c.instanceId)), ctx.events, { from: 'deck' });
  }
  return pending;
}

function attachFromZone(ctx) {
  const { player, step } = ctx;
  const zone =
    step.source === 'hand'
      ? player.zones.hand
      : step.source === 'deckTop'
        ? player.zones.deck.slice(0, step.look)
        : step.source === 'oppDiscard'
          ? ctx.opponent?.zones?.discard
          : player.zones.discard;
  // Garbodor Garbage Collection: the opponent's discard pile is looked at before anything is picked.
  if (step.lookAtOppDiscard && !ctx.selection && !ctx.memo?.cardIds) {
    ctx.events.push({
      type: 'cardsRevealed',
      playerId: player.playerId,
      cards: (zone || []).map(revealedCard),
    });
  }
  // Dragonite VSTAR: "{W} or {L} Energy cards".
  const typed = (c) => !step.energyTypes || step.energyTypes.some((t) => energyMatches(c, { energyType: t }));
  const candidates = (zone || []).filter((c) => energyMatches(c, step) && typed(c));
  const targets = attachTargets(ctx);

  if (ctx.memo?.cardIds) {
    const target = targets.find((c) => c.instanceId === ctx.selection?.[0]);
    const picked = ctx.memo.cardIds.map((id) => candidates.find((c) => c.instanceId === id)).filter(Boolean);
    if (!target) return skip(ctx, 'target_not_found');
    const batch = step.spread ? picked.slice(0, 1) : picked;
    for (const card of batch) attachFromSource(ctx, card, target);
    recordAttachedForDamage(ctx, batch);
    return attachPicked(ctx, picked.slice(batch.length), targets);
  }
  if (ctx.selection) return attachPicked(ctx, pickById(candidates, ctx.selection), targets);
  if (candidates.length === 0) return skip(ctx, 'no_energy');
  if (targets.length === 0) return skip(ctx, 'no_target');

  // Solgaleo / Lunala Prism Star: one Energy for each of the opponent's Pokémon in play.
  // Alolan Marowak Dance of Flames: one per Energy attached to the opponent's Pokémon.
  const opponentEnergy = () =>
    rootsOf(ctx.opponent).reduce((sum, root) => sum + attachedCards(ctx.opponent, root.instanceId).filter(isEnergy).length, 0);
  const count =
    step.countFrom === 'opponentInPlay'
      ? rootsOf(ctx.opponent).length
      : step.countFrom === 'opponentEnergy'
        ? opponentEnergy()
        : step.count || 1;
  const max = step.anyNumber ? candidates.length : Math.min(count, candidates.length);
  const min = step.anyNumber || step.upTo ? 0 : max;
  if (min === max && max === candidates.length) return attachPicked(ctx, candidates, targets);
  return ctx.ask({
    prompt: `${attackName(ctx)}: Choose ${min === max ? max : `up to ${max}`} ${energyLabel(step)} to attach`,
    options: candidates,
    min,
    max,
  });
}

// Tropius Fresh Harvest (customhb): "Look at the top N cards of your deck. For each {G} Energy you
// find, heal 20 damage from your Active Pokémon. Shuffle your deck afterwards."
function atkLookTopHealPerEnergy(ctx) {
  const { player, step } = ctx;
  const looked = player.zones.deck.slice(0, step.look);
  ctx.events.push({ type: 'cardsLookedAt', playerId: player.playerId, count: looked.length });
  const found = looked.filter((c) => energyMatches(c, { energyType: step.energyType })).length;
  shuffleOwnDeck(player, ctx);
  const active = activeOf(player);
  if (found === 0 || !active) return null;
  if (stadiumBlocksHealing(ctx.draft.stadium)) return skip(ctx, 'healing_blocked');
  healPokemon(ctx, active, found * step.amount);
  return null;
}

// Zygarde-GX Cell Connector (customhb): "Attach a {F} Energy card and a Pokémon Tool from your
// discard pile to this Pokémon." The Energy half is an `atkAttach`; this is the Tool half. A
// Pokémon holds one Tool, so a host that already has one takes none.
function atkAttachToolFromDiscard(ctx) {
  const { player } = ctx;
  const host = attackerRef(ctx)?.card;
  if (!host) return skip(ctx, 'no_target');
  if (attachedCards(player, host.instanceId).some(isToolCard)) return skip(ctx, 'target_has_tool');
  const tools = (player.zones.discard || []).filter(isToolCard);
  if (tools.length === 0) return skip(ctx, 'no_tool');
  const chosen = ctx.selection ? tools.find((c) => c.instanceId === ctx.selection[0]) : tools.length === 1 ? tools[0] : null;
  if (chosen) {
    attachTo(player, chosen, host, ctx.events);
    return null;
  }
  return ctx.ask({
    prompt: `${attackName(ctx)}: Choose a Pokémon Tool from your discard pile to attach to this Pokémon`,
    options: tools,
    min: 1,
    max: 1,
  });
}

// ── Bench placement / recovery ──────────────────────────────────────────────

// Room on a Bench: benchLimitOfSide when the board is known, else the printed 5.
function benchSpace(player, draft = null) {
  const limit = draft ? benchLimitOfSide(sideContextFor(draft, player.playerId)) : BENCH_LIMIT;
  return Math.max(0, limit - benchRootsOf(player).length);
}

function putOnBench(player, cards, from, events) {
  for (const card of cards) moveToZone(player, card, 'bench', from, events);
}

function atkBenchFromDeckTop(ctx) {
  const { player, step } = ctx;
  const deck = player.zones.deck;
  const viewed = deck.slice(0, Math.min(step.look || 1, deck.length));
  if (ctx.selection) {
    const picked = pickById(viewed, ctx.selection)
      .filter((c) => !pokemonBarredFromPlay(ctx.draft, player.playerId, c))
      .slice(0, benchSpace(player, ctx.draft));
    putOnBench(player, picked, 'deck', ctx.events);
    shuffleOwnDeck(player, ctx);
    return null;
  }
  if (viewed.length === 0) return skip(ctx, 'empty_deck');
  const basics = viewed.filter(
    (c) => isPokemon(c) && stageOf(c) === 'Basic' && !pokemonBarredFromPlay(ctx.draft, player.playerId, c)
  );
  const space = benchSpace(player, ctx.draft);
  ctx.events.push({ type: 'cardsLookedAt', playerId: player.playerId, count: viewed.length });
  if (basics.length === 0 || space === 0) {
    shuffleOwnDeck(player, ctx);
    return null;
  }
  return ctx.ask({
    prompt: `${attackName(ctx)}: Put any number of these Basic Pokémon onto your Bench`,
    options: basics,
    min: 0,
    max: Math.min(space, basics.length),
  });
}

// Any stage unless the text says "Basic" (step.basic). Design 048 adds the typed GX/EX combination
// (Eternal Flame-GX, Dark Union-GX) and the Fossil-evolution filter (Stone Age-GX) plus the extra-Energy attach.
function benchDiscardCandidates(player, step) {
  return (player.zones.discard || []).filter((c) => {
    if (!isPokemon(c)) return false;
    if (step.evolvesFrom) {
      const from = String(c.evolvesFrom || c.evolvesFromName || '').toLowerCase();
      if (from !== String(step.evolvesFrom).toLowerCase()) return false;
    } else if (step.basic && stageOf(c) !== 'Basic') {
      return false;
    }
    if (step.pokemonType && !pokemonHasType(c, step.pokemonType)) return false;
    // Ninjask Molting: "a Shedinja".
    if (step.name && String(c.name || '').trim().toLowerCase() !== step.name) return false;
    if (step.maxHp && (Number(c.hp) || 0) > step.maxHp) return false;
    if (step.ruleBoxes && !step.ruleBoxes.some((kind) => RULE_BOX_MATCHES[kind]?.(c))) return false;
    return true;
  });
}

/** Dark Union-GX: attach N Energy from the discard pile to every Pokémon placed this way. */
function attachPlacedBenchEnergy(ctx, placed) {
  const { player, step } = ctx;
  const per = step.thenAttachPerPlaced;
  if (!per || placed.length === 0 || !extraEnergySatisfied(ctx, step.requiresExtraEnergy)) return;
  for (const root of placed) {
    for (let i = 0; i < per; i++) {
      const energy = (player.zones.discard || []).find(isEnergy);
      if (!energy) return;
      attachTo(player, energy, root, ctx.events);
    }
  }
}

function atkBenchFromDiscard(ctx) {
  const { player, step } = ctx;
  const candidates = benchDiscardCandidates(player, step);
  const what = step.evolvesFrom
    ? `Pokémon that evolve from ${step.evolvesFrom}`
    : step.ruleBoxes
      ? `{${String(step.pokemonType || '').toUpperCase()}} Pokémon-GX/-EX`
      : step.pokemonType
        ? `${step.basic ? 'Basic ' : ''}{${step.pokemonType.toUpperCase()}} Pokémon`
        : step.basic
          ? 'Basic Pokémon'
          : 'Pokémon';
  const space = benchSpace(player, ctx.draft);
  const place = (picked) => {
    putOnBench(player, picked, 'discard', ctx.events);
    attachPlacedBenchEnergy(ctx, picked);
    return null;
  };
  if (ctx.selection) return place(pickById(candidates, ctx.selection).slice(0, space));
  if (candidates.length === 0) return skip(ctx, 'no_pokemon_in_discard');
  if (space === 0) return skip(ctx, 'bench_full');
  const cap = step.anyNumber ? candidates.length : step.count || 1;
  const max = Math.min(cap, candidates.length, space);
  const min = step.upTo || step.anyNumber ? 0 : max;
  if (min === max && max === candidates.length) return place(candidates);
  return ctx.ask({
    prompt: `${attackName(ctx)}: Choose ${min === max ? max : `up to ${max}`} ${what} to put onto your Bench`,
    options: candidates,
    min,
    max,
  });
}

// Alomomola Borne Ashore: a Basic Pokémon from either player's discard pile onto its owner's
// Bench; Marshadow Shadowy Echoes (`each`): one from each player's. The attacker chooses.
function atkBenchFromAnyDiscard(ctx) {
  const { player, opponent, step } = ctx;
  // Banette Red Eyes (`side: 'opponent'`): the opponent's discard pile only.
  const sides = (step.side === 'opponent' ? [opponent] : [player, opponent]).filter(Boolean);
  const basicsOf = (side) =>
    benchSpace(side, ctx.draft) > 0 ? (side.zones.discard || []).filter((c) => isPokemon(c) && stageOf(c) === 'Basic') : [];
  const place = (picked) => {
    for (const card of picked) {
      const owner = sides.find((side) => (side.zones.discard || []).includes(card));
      if (owner) putOnBench(owner, [card], 'discard', ctx.events);
    }
  };
  const ask = (pool, memo) =>
    ctx.ask({
      prompt: `${attackName(ctx)}: Choose a Basic Pokémon to put onto its owner's Bench`,
      options: pool,
      min: 1,
      max: 1,
      memo,
    });
  if (!step.each) {
    const pool = sides.flatMap(basicsOf);
    if (pool.length === 0 && !ctx.selection) return skip(ctx, 'no_pokemon_in_discard');
    if (!ctx.selection && pool.length > 1) return ask(pool);
    place(ctx.selection ? pickById(pool, ctx.selection).slice(0, 1) : pool);
    return null;
  }
  let index = ctx.memo?.side ?? 0;
  if (ctx.selection) {
    place(pickById(basicsOf(sides[index]), ctx.selection).slice(0, 1));
    index += 1;
  }
  for (; index < sides.length; index++) {
    const pool = basicsOf(sides[index]);
    if (pool.length > 1) return ask(pool, { side: index });
    place(pool);
  }
  return null;
}

// `what: null` takes any card; `to: 'deckTop'` puts it on top of the deck (Xatu Warp Hole).
function atkRecover(ctx) {
  const { player, step } = ctx;
  const toDeckTop = step.to === 'deckTop';
  // Oranguru Resource Management: `to: 'deckBottom'` puts the cards under the deck.
  const toDeck = toDeckTop || step.to === 'deckBottom';
  const candidates = (player.zones.discard || []).filter(
    (c) => canLeaveDiscardTo(c, toDeck ? 'deck' : 'hand') && (!step.what || matchesSearch(c, step.what))
  );
  const recover = (cards) => {
    for (const card of cards) {
      if (!toDeck) {
        moveToZone(player, card, 'hand', 'discard', ctx.events);
        continue;
      }
      removeFromZones(player, card);
      if (toDeckTop) player.zones.deck.unshift(card);
      else player.zones.deck.push(card);
      ctx.events.push({ type: 'cardMoved', instanceId: card.instanceId, from: 'discard', to: 'deck', playerId: player.playerId });
    }
    return null;
  };
  if (ctx.selection) return recover(pickById(candidates, ctx.selection));
  if (candidates.length === 0) return skip(ctx, 'nothing_to_recover');
  // "Put all Electropower cards from your discard pile into your hand": everything matching.
  if (step.all) return recover(candidates);
  const max = Math.min(step.count || 1, candidates.length);
  const min = step.upTo ? 0 : max;
  if (min === max && max === candidates.length) return recover(candidates);
  const kind = step.what ? `${step.what} ` : '';
  const where = toDeckTop ? 'on top of your deck' : toDeck ? 'on the bottom of your deck' : 'into your hand';
  return ctx.ask({
    prompt: `${attackName(ctx)}: Choose ${min === max ? max : `up to ${max}`} ${kind}card${max === 1 ? '' : 's'} to put ${where}`,
    options: candidates,
    min,
    max,
  });
}

// ── self care ───────────────────────────────────────────────────────────────

// False when a statusLock (Dead End GX) keeps the conditions on the card.
function clearConditionsWithEvent(ctx, card) {
  if (!cureConditions(card)) return false;
  ctx.events.push({ type: 'specialConditionUpdated', instanceId: card.instanceId, condition: null, conditions: [] });
  return true;
}

function atkCureSelf(ctx) {
  const ref = attackerRef(ctx);
  if (!ref || !hasAnyCondition(ref.card)) return skip(ctx, 'no_special_condition');
  if (!clearConditionsWithEvent(ctx, ref.card)) return skip(ctx, 'status_locked');
  return null;
}

// Dark Wigglytuff Slap Awake: "Then, the Defending Pokémon is no longer Asleep or Confused."
function atkCureOppConditions(ctx) {
  const { opponent, step } = ctx;
  const defender = activeOf(opponent);
  if (!defender) return skip(ctx, 'no_opponent_active');
  const present = step.conditions.filter((condition) => hasCondition(defender, condition));
  if (present.length === 0) return skip(ctx, 'no_special_condition');
  const removed = present.filter((condition) => removeCondition(defender, condition));
  if (removed.length === 0) return skip(ctx, 'status_locked');
  ctx.events.push({
    type: 'specialConditionUpdated',
    instanceId: defender.instanceId,
    condition: defender.specialCondition || null,
    conditions: listConditions(defender),
  });
  return null;
}

// Snorlax V Swallow: the reducer sets `amount` to the damage this attack just did.
function atkMirrorHeal(ctx) {
  const ref = attackerRef(ctx);
  if (!ref || !(ctx.step.amount > 0) || !(ref.card.damage > 0)) return skip(ctx, 'nothing_to_heal');
  if (stadiumBlocksHealing(ctx.draft.stadium)) return skip(ctx, 'healing_blocked');
  // Mega Drain: half the damage done, rounded up to the nearest 10.
  const amount = ctx.step.half ? Math.ceil(ctx.step.amount / 20) * 10 : ctx.step.amount;
  const healed = Math.min(ref.card.damage, amount);
  ref.card.damage -= healed;
  ctx.events.push({ type: 'damageUpdated', instanceId: ref.card.instanceId, damage: ref.card.damage, healed });
  return null;
}

// ── look at the top of the deck ─────────────────────────────────────────────

// Slowbro Open Book (customhb-1306): "Reveal all of your remaining Prize cards." Both players see them; they stay Prizes.
function atkRevealOwnPrizes(ctx) {
  const prizes = ctx.player.zones.prizes;
  if (prizes.length === 0) return skip(ctx, 'no_prizes');
  ctx.events.push({ type: 'cardsRevealed', playerId: ctx.player.playerId, cards: prizes.map(revealedCard) });
  return null;
}

// Defense Forme Deoxys Adaptation (customhb-581): "Put the top card of your opponent's deck face down as a Prize card."
function atkOppDeckTopToPrize(ctx) {
  const { opponent } = ctx;
  if (!opponent) return skip(ctx, 'no_opponent');
  const top = opponent.zones.deck[0];
  if (!top) return skip(ctx, 'empty_deck');
  removeFromZones(opponent, top);
  top.attachedTo = null;
  opponent.zones.prizes.push(top);
  ctx.events.push({ type: 'cardMoved', instanceId: top.instanceId, from: 'deck', to: 'prizes', playerId: opponent.playerId });
  return null;
}

// Wailord ex Gulp (customhb-1288): "Move all attached Energy and Pokémon Tools from 1 of your Benched Pokémon to this
// Pokémon. Then, discard that Pokémon." Its other attached cards (the Pokémon it evolved from) go with it.
function atkGulpBench(ctx) {
  const { player } = ctx;
  const attacker = attackerRef(ctx)?.card;
  if (!attacker) return skip(ctx, 'attacker_left_play');
  const bench = benchRootsOf(player);
  if (bench.length === 0) return skip(ctx, 'no_bench');
  const chosen = ctx.selection ? bench.find((c) => c.instanceId === ctx.selection[0]) : bench.length === 1 ? bench[0] : null;
  if (!chosen) {
    return ctx.ask({ prompt: `${attackName(ctx)}: Choose a Benched Pokémon`, options: bench, min: 1, max: 1 });
  }
  const attached = attachedCards(player, chosen.instanceId);
  // A Pokémon holds 1 Tool: with one already on this Pokémon, the moved Tool stays and is discarded with its Pokémon.
  let hasTool = attachedCards(player, attacker.instanceId).some(isToolCard);
  for (const card of attached.filter((c) => isEnergy(c) || isToolCard(c))) {
    if (isToolCard(card)) {
      if (hasTool) continue;
      hasTool = true;
    }
    attachTo(player, card, attacker, ctx.events);
  }
  discardCards(player, [chosen, ...attachedCards(player, chosen.instanceId)], ctx.events);
  return null;
}



// The cards an `atkLookTopTake` looks at: the top `look`, or the top and bottom cards
// (`look: 'topAndBottom'`; one card when the deck holds one).
function lookedAtCards(deck, look) {
  if (look === 'topAndBottom') return deck.length > 1 ? [deck[0], deck[deck.length - 1]] : deck.slice(0, 1);
  return deck.slice(0, look || 1);
}

// Giratina V Abyss Seeking / Pichu Baby Steps: keep `take` of the top `look` cards; the rest
// go to the Lost Zone or are shuffled back. Dialga ex Time Twister: top and bottom, the other
// is discarded (`rest: 'discard'`).
function atkLookTopTake(ctx) {
  const { player, step } = ctx;
  const viewed = lookedAtCards(player.zones.deck, step.look);
  const finish = (kept) => {
    for (const card of kept) moveToZone(player, card, 'hand', 'deck', ctx.events);
    const rest = viewed.filter((c) => !kept.includes(c));
    if (step.rest === 'lostZone') moveToLostZone(ctx, player, rest);
    else if (step.rest === 'discard') discardCards(player, rest, ctx.events, { from: 'deck' });
    else if (step.rest === 'bottom') {
      for (const card of rest) {
        removeFromZones(player, card);
        player.zones.deck.push(card);
      }
      if (rest.length > 0) ctx.events.push({ type: 'cardsToDeckBottom', playerId: player.playerId, count: rest.length });
    } else shuffleOwnDeck(player, ctx);
    return null;
  };
  if (ctx.selection) return finish(pickById(viewed, ctx.selection).slice(0, step.take || 1));
  if (viewed.length === 0) return skip(ctx, 'empty_deck');
  const take = Math.min(step.take || 1, viewed.length);
  if (take === viewed.length) return finish(viewed);
  return ctx.ask({
    prompt: `${attackName(ctx)}: Choose ${take} card${take === 1 ? '' : 's'} to put into your hand`,
    options: viewed,
    min: take,
    max: take,
  });
}

// ── opponent's cards back into their deck ───────────────────────────────────

function atkShuffleOppBench(ctx) {
  const { opponent, step } = ctx;
  if (!opponent) return skip(ctx, 'no_opponent');
  // `scope: 'any'` (Den of Iniquity-GX) reaches the Active as well as the Bench.
  // Milotic TLC: `damagedOnly` takes a Benched Pokémon with damage counters on it.
  const pool = (step.scope === 'any' ? rootsOf(opponent) : benchRootsOf(opponent)).filter(
    (root) => !step.damagedOnly || (root.damage || 0) > 0
  );
  const shuffleIn = (roots) => {
    for (const root of roots) {
      const ref = findCard(ctx.draft, root.instanceId);
      shuffleStackIntoDeck(ctx, opponent, root, ref?.zoneId === 'active' ? 'active' : 'bench');
    }
    return null;
  };
  if (ctx.selection) return shuffleIn(pickById(pool, ctx.selection).slice(0, step.count || 1));
  if (pool.length === 0) {
    return skip(ctx, step.scope === 'any' ? 'no_opponent_pokemon' : 'no_opponent_bench');
  }
  if (pool.length <= (step.count || 1)) return shuffleIn(pool);
  return ctx.ask({
    prompt: `${attackName(ctx)}: Choose ${step.count} of your opponent's Pokémon`,
    options: pool,
    min: step.count,
    max: step.count,
  });
}

function atkOppHandRandomToDeck(ctx) {
  const { opponent } = ctx;
  const hand = opponent?.zones?.hand || [];
  if (hand.length === 0) return skip(ctx, 'empty_hand');
  const picked = pickRandom(ctx, hand, ctx.step.count || 1);
  ctx.events.push({ type: 'cardsRevealed', playerId: opponent.playerId, cards: picked.map(revealedCard) });
  for (const card of picked) moveToZone(opponent, card, 'deck', 'hand', ctx.events);
  shuffleOwnDeck(opponent, ctx);
  return null;
}

const revealedCard = (card) => ({ instanceId: card.instanceId, name: card.name });

// Slowking Memory Melt (sm8-55): `lostZone`.
const REVEAL_ACTION_ZONE = { deckBottom: 'deck', deckShuffle: 'deck', prize: 'prizes', bench: 'bench', lostZone: 'lostZone' };

function applyRevealAction(ctx, cards) {
  const { opponent, step } = ctx;
  const zone = REVEAL_ACTION_ZONE[step.then.action];
  if (!zone) {
    discardCards(opponent, cards, ctx.events);
    return null;
  }
  // Deck index 0 is the top, so a push puts the card on the bottom.
  for (const card of cards) moveToZone(opponent, card, zone, 'hand', ctx.events);
  if (step.then.action === 'deckShuffle' && cards.length > 0) shuffleOwnDeck(opponent, ctx);
  if (step.then.action === 'bench' && step.then.counters) {
    for (const card of cards) {
      card.damage = (card.damage || 0) + step.then.counters * 10;
      ctx.events.push({ type: 'damageUpdated', instanceId: card.instanceId, damage: card.damage });
    }
  }
  return null;
}

// How many revealed cards the follow-up takes: "any number" is the player's call (none
// included), and a Bench placement is capped by the room on the opponent's Bench.
function revealPickRange(ctx, matching) {
  const { opponent, step } = ctx;
  const room = step.then.action === 'bench' ? benchSpace(opponent, ctx.draft) : Infinity;
  if (step.then.count === 'any') return { min: 0, max: Math.min(matching.length, room) };
  // Stinger GX: one card for each Prize card the opponent has taken.
  if (step.then.count === 'prizesTaken') {
    const n = Math.min(prizesTakenBy(opponent), matching.length, room);
    return { min: n, max: n };
  }
  if (step.then.count === 'all') return { min: Math.min(matching.length, room), max: Math.min(matching.length, room) };
  const n = Math.min(step.then.count, matching.length, room);
  return { min: n, max: n };
}

// "Your opponent reveals their hand." plus an optional follow-up on the revealed cards
// (discard / bottom of deck / shuffle into deck / face-down Prize / onto their Bench). Damage
// that counts the revealed cards is the damage parser's, read from the same hand.
function atkRevealOppHand(ctx) {
  const { opponent, step } = ctx;
  const hand = opponent?.zones?.hand;
  if (!hand) return skip(ctx, 'no_opponent');
  if (step.random) {
    if (hand.length === 0) return skip(ctx, 'empty_hand');
    const [picked] = pickRandom(ctx, hand, 1);
    ctx.events.push({ type: 'cardsRevealed', playerId: opponent.playerId, cards: [revealedCard(picked)] });
    return null;
  }
  const matching = step.then?.filter ? hand.filter((c) => matchesSearch(c, step.then.filter)) : [...hand];
  if (ctx.selection && step.then) {
    const { max } = revealPickRange(ctx, matching);
    return applyRevealAction(ctx, pickById(matching, ctx.selection).slice(0, max));
  }
  ctx.events.push({ type: 'cardsRevealed', playerId: opponent.playerId, cards: hand.map(revealedCard) });
  if (!step.then) return null;
  if (matching.length === 0) return skip(ctx, 'no_matching_card');
  const { min, max } = revealPickRange(ctx, matching);
  if (max === 0) return skip(ctx, step.then.count === 'prizesTaken' ? 'opponent_has_taken_no_prizes' : 'bench_full');
  if (min === max && max === matching.length) return applyRevealAction(ctx, matching);
  const kind = step.then.filter ? `${step.then.filter[0].toUpperCase()}${step.then.filter.slice(1)} ` : '';
  const amount = step.then.count === 'any' ? 'any number of' : String(max);
  return ctx.ask({
    prompt: `${attackName(ctx)}: Choose ${amount} ${kind}card(s) from your opponent's hand`,
    options: matching,
    min,
    max,
  });
}

// Banette Cursed Words: "Your opponent chooses 3 cards from their hand and shuffles those cards
// into their deck." A hand of `count` or fewer cards is shuffled in whole.
// Weavile Ransack (`chooser: 'attacker'`, `bottom`): the attacking player picks the revealed
// cards and they go to the bottom of the opponent's deck (index 0 is the top, so a push).
function atkOppHandToDeck(ctx) {
  const { opponent, step } = ctx;
  if (!opponent) return skip(ctx, 'no_opponent');
  const hand = opponent.zones.hand;
  const chooser = step.chooser === 'attacker' ? ctx.player.playerId : opponent.playerId;
  const moveIn = (cards) => {
    for (const card of cards) moveToZone(opponent, card, 'deck', 'hand', ctx.events);
    if (!step.bottom) shuffleOwnDeck(opponent, ctx);
    return null;
  };
  if (ctx.selection) return moveIn(pickById(hand, ctx.selection).slice(0, step.count));
  if (hand.length === 0) return skip(ctx, 'empty_hand');
  const count = Math.min(step.count || 1, hand.length);
  if (hand.length <= count) return moveIn([...hand]);
  return ctx.ask({
    player: chooser,
    prompt: step.bottom
      ? `${attackName(ctx)}: Choose ${count} card${count === 1 ? '' : 's'} from your opponent's hand to put on the bottom of their deck`
      : `${attackName(ctx)}: Choose ${count} card${count === 1 ? '' : 's'} from your hand to shuffle into your deck`,
    options: hand,
    min: count,
    max: count,
  });
}

// Sprigatito Cat's Eye (customhb-702): "Your opponent reveals an Item card from their hand. You may
// put that card into your hand." The opponent picks the Item, the attacker answers the offer.
function atkRevealItemTake(ctx) {
  const { opponent, player, memo } = ctx;
  if (!opponent) return skip(ctx, 'no_opponent');
  const hand = opponent.zones.hand;
  if (memo?.stage === 'take') {
    const card = hand.find((c) => c.instanceId === memo.cardId);
    if (!card || ctx.selection?.[0] !== ATTACK_YES) return null;
    removeFromZones(opponent, card);
    player.zones.hand.push(card);
    ctx.events.push({ type: 'cardMoved', instanceId: card.instanceId, from: 'hand', to: 'hand', playerId: player.playerId });
    return null;
  }
  const items = hand.filter((c) => matchesSearch(c, 'item'));
  if (items.length === 0) return skip(ctx, 'no_item_in_hand');
  const reveal = (card) => {
    ctx.events.push({ type: 'cardsRevealed', playerId: opponent.playerId, cards: [revealedCard(card)] });
    return ctx.ask({
      prompt: `${attackName(ctx)}: Put the revealed ${card.name} into your hand?`,
      options: yesNoOptions(),
      min: 1,
      max: 1,
      memo: { stage: 'take', cardId: card.instanceId },
    });
  };
  if (items.length === 1) return reveal(items[0]);
  if (!ctx.selection) {
    return ctx.ask({
      player: opponent.playerId,
      prompt: `${attackName(ctx)}: Choose an Item card from your hand to reveal`,
      options: items,
      min: 1,
      max: 1,
    });
  }
  const chosen = pickById(items, ctx.selection)[0];
  return chosen ? reveal(chosen) : skip(ctx, 'no_item_chosen');
}

// Houndstone ex Ghosting: the extra card comes with the draw at the start of this player's next
// turn (advanceTurn). The count lives on the player because the turn flags are rebuilt then.
function atkDrawNextTurn(ctx) {
  const { player, step } = ctx;
  player.nextTurnDraws = (player.nextTurnDraws || 0) + (step.count || 1);
  ctx.events.push({ type: 'turnStartDrawGranted', playerId: player.playerId, count: player.nextTurnDraws });
  return null;
}

// Celesteela GX Desperation GX: "For the rest of the game, draw 1 additional card at the start of
// your turn." The count stays on the player (advanceTurn rebuilds the turn flags, not this).
function atkDrawEveryTurn(ctx) {
  const { player, step } = ctx;
  player.extraTurnStartDraws = (player.extraTurnStartDraws || 0) + (step.count || 1);
  ctx.events.push({ type: 'turnStartDrawGranted', playerId: player.playerId, count: player.extraTurnStartDraws });
  return null;
}

function atkShuffleHandIntoDeck(ctx) {
  const { player } = ctx;
  const hand = player.zones.hand.splice(0);
  player.zones.deck.push(...hand);
  for (const card of hand) {
    ctx.events.push({ type: 'cardMoved', instanceId: card.instanceId, from: 'hand', to: 'deck', playerId: player.playerId });
  }
  shuffleOwnDeck(player, ctx);
  return null;
}

// "Draw up to 5 cards" asks how many (one button per count, 1 to the most the deck allows);
// "a number of cards equal to the number of cards in your opponent's hand" reads that hand
// when the step runs.
function atkDraw(ctx) {
  const { step } = ctx;
  // Comfey Sweet Kiss: "Your opponent draws a card"; Light Togetic: "Your opponent may draw a
  // card" — the opponent answers.
  if (step.side === 'opponent') {
    const opponent = ctx.opponent;
    if (!opponent || opponent.zones.deck.length === 0) return skip(ctx, 'nothing_to_draw');
    if (step.opponentMay && !ctx.selection) {
      return ctx.ask({
        prompt: `${attackName(ctx)}: Draw a card?`,
        options: yesNoOptions(),
        min: 1,
        max: 1,
        player: opponent.playerId,
      });
    }
    if (step.opponentMay && ctx.selection[0] !== ATTACK_YES) return skip(ctx, 'declined');
    drawCards(opponent, step.count || 1, ctx.events);
    return null;
  }
  if (step.side === 'each') {
    for (const drawer of [ctx.player, ctx.opponent]) {
      if (!drawer) continue;
      drawCards(drawer, step.count || 0, ctx.events);
    }
    return null;
  }
  const { player } = ctx;
  const deck = player.zones.deck;
  if (step.upTo && !ctx.selection) {
    const most = Math.min(step.count || 0, deck.length);
    if (most === 0) return skip(ctx, 'nothing_to_draw');
    return ctx.ask({
      prompt: `${attackName(ctx)}: How many cards do you want to draw?`,
      options: Array.from({ length: most }, (_, i) => ({ instanceId: i + 1, name: `Draw ${i + 1}`, type: 'option' })),
      min: 1,
      max: 1,
    });
  }
  const count = step.upTo
    ? Math.min(Number(ctx.selection[0]) || 0, step.count || 0)
    : step.countFrom === 'opponentHand'
      ? ctx.opponent?.zones?.hand?.length || 0
      : step.countFrom === 'opponentConditions'
        ? listConditions(activeOf(ctx.opponent) || {}).length
      : step.countFrom === 'ownPrizes'
        ? player.zones.prizes.length
        : step.countFrom === 'handDiscarded'
          ? // Umbreon-EX Veil of Darkness: "Then, draw that many cards."
            ctx.events
              .filter((e) => e.type === 'cardsDiscarded' && e.handCost && e.playerId === player.playerId)
              .reduce((sum, e) => sum + e.cards.length, 0)
          : step.count || 0;
  if (!(count > 0) || deck.length === 0) return skip(ctx, 'nothing_to_draw');
  const top = deck.slice(0, count);
  drawCards(player, count, ctx.events);
  // Titan Crush: "If it is a {D} Energy, …" — the drawn card is shown and the damage reads it.
  if (step.countsForDamage) {
    const drawn = top.filter((card) => player.zones.hand.includes(card));
    if (drawn.length > 0) ctx.events.push({ type: 'cardsRevealed', playerId: player.playerId, cards: drawn.map(revealedCard) });
    recordDiscardedForDamage(ctx, drawn);
  }
  return null;
}

// Shiinotic Dream's Touch: the opponent's Active sheds all its Energy into their deck when
// it has the printed Special Condition.
function atkShuffleOppActiveEnergy(ctx) {
  const { opponent, step } = ctx;
  const target = activeOf(opponent);
  if (!target) return skip(ctx, 'no_opponent_active');
  if (!hasCondition(target, step.condition)) return skip(ctx, 'condition_unmet');
  const energy = removableEnergy(ctx, opponent, attachedCards(opponent, target.instanceId).filter(isEnergy));
  if (energy.length === 0) return skip(ctx, 'no_energy');
  for (const card of energy) moveToZone(opponent, card, 'deck', 'active', ctx.events);
  shuffleOwnDeck(opponent, ctx);
  return null;
}

// After this attack switched a side's Active: the cards attached to the Pokémon that left the
// Active Spot go to the new Active Pokémon (Clefable Baton Pass, Palkia Spacial Rend).
function atkMoveAttachedToNewActive(ctx) {
  const side = ctx.step.side === 'self' ? ctx.player : ctx.opponent;
  if (!side) return skip(ctx, 'no_player');
  const swap = ctx.events.findLast((e) => e.type === 'cardSwitched' && e.playerId === side.playerId);
  if (!swap) return skip(ctx, 'no_switch');
  const newActive = activeOf(side);
  if (!newActive || newActive.instanceId !== swap.benchId) return skip(ctx, 'no_switch');
  const moved = attachedCards(side, swap.activeId);
  if (moved.length === 0) return skip(ctx, 'nothing_attached');
  for (const card of moved) {
    removeFromZones(side, card);
    card.attachedTo = newActive.instanceId;
    side.zones.active.push(card);
    ctx.events.push({
      type: 'cardMoved',
      instanceId: card.instanceId,
      from: 'bench',
      to: 'active',
      playerId: side.playerId,
      targetInstanceId: newActive.instanceId,
      reason: 'attack-move-attached',
    });
  }
  return null;
}

// Origin Forme Palkia ex Disruption (customhb): "Each player shuffles 2 cards from their hand
// into their deck." The attacking player picks first, then the opponent picks from their own hand.
function atkEachShuffleHandCards(ctx) {
  const { step } = ctx;
  const order = [ctx.player, ctx.opponent].filter(Boolean);
  const count = step.count || 1;
  const shuffleIn = (side, cards) => {
    for (const card of cards) moveToZone(side, card, 'deck', 'hand', ctx.events);
    shuffleOwnDeck(side, ctx);
  };
  let index = ctx.memo?.index ?? 0;
  if (ctx.selection && ctx.memo) {
    const side = order[index];
    shuffleIn(side, pickById(side.zones.hand || [], ctx.selection).slice(0, count));
    index += 1;
  }
  for (; index < order.length; index++) {
    const side = order[index];
    const hand = side.zones.hand || [];
    if (hand.length === 0) continue;
    if (hand.length <= count) {
      shuffleIn(side, [...hand]);
      continue;
    }
    return ctx.ask({
      player: side.playerId,
      prompt: `${attackName(ctx)}: Choose ${count} cards from your hand to shuffle into your deck`,
      options: hand,
      min: count,
      max: count,
      memo: { index },
    });
  }
  return null;
}

// Magearna Change Clothes / Genesect ex Drive Change (customhb): "put a Pokémon Tool card attached
// to 1 of your Pokémon / this Pokémon into your hand".
function atkToolToHand(ctx) {
  const { player, step } = ctx;
  const ref = attackerRef(ctx);
  const hosts = step.from === 'self' ? (ref ? [ref.card] : []) : rootsOf(player);
  const tools = hosts.flatMap((host) => attachedCards(player, host.instanceId).filter(isToolCard));
  const take = (card) => {
    moveToZone(player, card, 'hand', findCard(ctx.draft, card.instanceId)?.zoneId || 'active', ctx.events);
    return null;
  };
  if (ctx.selection) {
    const card = pickById(tools, ctx.selection)[0];
    return card ? take(card) : skip(ctx, 'tool_not_found');
  }
  if (tools.length === 0) return skip(ctx, 'no_tool');
  if (tools.length === 1) return take(tools[0]);
  return ctx.ask({ prompt: `${attackName(ctx)}: Choose a Pokémon Tool to put into your hand`, options: tools, min: 1, max: 1 });
}

// Lucario Precognitive Aura (customhb): "have your opponent reveal a Trainer card in their hand" —
// the opponent chooses which one; with none, they show nothing.
function atkOppRevealsKind(ctx) {
  const { opponent, player } = ctx;
  if (!opponent) return skip(ctx, 'no_opponent');
  const matching = (opponent.zones.hand || []).filter((c) => isTrainer(c));
  const reveal = (card) => {
    ctx.events.push({ type: 'cardsRevealed', playerId: opponent.playerId, toPlayerId: player.playerId, cards: [revealedCard(card)] });
    return null;
  };
  if (ctx.selection) {
    const card = pickById(matching, ctx.selection)[0];
    return card ? reveal(card) : skip(ctx, 'card_not_found');
  }
  if (matching.length === 0) return skip(ctx, 'no_matching_card');
  if (matching.length === 1) return reveal(matching[0]);
  return ctx.ask({
    player: opponent.playerId,
    prompt: `${attackName(ctx)}: Choose a Trainer card in your hand to reveal`,
    options: matching,
    min: 1,
    max: 1,
  });
}

// Jellicent Deep Sea Draw (customhb): "If you do, you may put a card from your hand on the bottom
// of your deck." Picking none declines.
function atkHandToDeckBottom(ctx) {
  const { player, step } = ctx;
  const hand = player.zones.hand || [];
  if (ctx.selection) {
    const picked = pickById(hand, ctx.selection).slice(0, step.count || 1);
    for (const card of picked) {
      removeFromZones(player, card);
      player.zones.deck.push(card);
    }
    if (picked.length > 0) ctx.events.push({ type: 'cardsToDeckBottom', playerId: player.playerId, count: picked.length });
    return null;
  }
  if (hand.length === 0) return skip(ctx, 'empty_hand');
  return ctx.ask({
    prompt: `${attackName(ctx)}: You may put a card from your hand on the bottom of your deck`,
    options: hand,
    min: step.optional ? 0 : 1,
    max: step.count || 1,
  });
}

// Braixen Magic Trick (customhb): "shuffle a card from your hand into your deck. If you do, …" —
// the hand cost is paid (event `handCost`) once a card went in, then the deck is shuffled.
function atkHandToDeck(ctx) {
  const { player, step } = ctx;
  const hand = player.zones.hand || [];
  if (ctx.selection) {
    const picked = pickById(hand, ctx.selection).slice(0, step.count || 1);
    if (picked.length === 0) return skip(ctx, 'nothing_chosen');
    for (const card of picked) moveToZone(player, card, 'deck', 'hand', ctx.events);
    shuffleOwnDeck(player, ctx);
    ctx.events.push({ type: 'cardsShuffledIntoDeck', playerId: player.playerId, count: picked.length, handCost: true });
    return null;
  }
  if (hand.length < (step.count || 1)) return skip(ctx, 'not_enough_cards');
  const count = step.count || 1;
  return ctx.ask({
    prompt: `${attackName(ctx)}: Choose ${count === 1 ? 'a card' : `${count} cards`} from your hand to shuffle into your deck`,
    options: hand,
    min: count,
    max: count,
  });
}

// Mega Skarmory ex Sonic Ripper (customhb): "Shuffle all Energy attached to this Pokémon into
// your deck."
function atkShuffleSelfEnergy(ctx) {
  const { player } = ctx;
  const ref = attackerRef(ctx);
  if (!ref) return skip(ctx, 'no_attacker');
  const energy = attachedCards(player, ref.card.instanceId).filter(isEnergy);
  if (energy.length === 0) return skip(ctx, 'no_energy');
  for (const card of energy) moveToZone(player, card, 'deck', ref.zoneId, ctx.events);
  shuffleOwnDeck(player, ctx);
  return null;
}

// Palkia-GX Zero Vanish-GX: every opponent Pokémon sheds its Energy into their deck. A
// shielding special Energy protects only the Pokémon it is attached to.
function atkShuffleOppEnergy(ctx) {
  const { opponent } = ctx;
  if (!opponent) return skip(ctx, 'no_opponent');
  const energy = removableEnergy(
    ctx,
    opponent,
    rootsOf(opponent)
      .filter((root) => !attackEffectShielded(ctx, opponent, root, 'effect'))
      .flatMap((root) => attachedCards(opponent, root.instanceId).filter(isEnergy))
  );
  if (energy.length === 0) return skip(ctx, 'no_energy');
  for (const card of energy) moveToZone(opponent, card, 'deck', 'inPlay', ctx.events);
  shuffleOwnDeck(opponent, ctx);
  return null;
}

function atkShuffleOppDeck(ctx) {
  if (!ctx.opponent) return skip(ctx, 'no_opponent');
  shuffleOwnDeck(ctx.opponent, ctx);
  return null;
}

// Brock's Mankey Fidget: "Shuffle your deck."
function atkShuffleOwnDeck(ctx) {
  shuffleOwnDeck(ctx.player, ctx);
  return null;
}

// ── Lost Zone ───────────────────────────────────────────────────────────────

// `forDamage` marks a cost the attack's damage counts ("for each card put in the Lost Zone
// in this way"); the reducer sums those events.
function moveToLostZone(ctx, owner, cards) {
  if (cards.length === 0) return;
  if (!owner.zones.lostZone) owner.zones.lostZone = [];
  for (const card of cards) {
    removeFromZones(owner, card);
    card.attachedTo = null;
    owner.zones.lostZone.push(card);
  }
  ctx.events.push({
    type: 'cardsLostZoned',
    playerId: owner.playerId,
    count: cards.length,
    cards: cards.map((c) => ({ instanceId: c.instanceId, name: c.name })),
    ...(ctx.step.countsForDamage ? { forDamage: true } : {}),
    ...(ctx.step.type === 'atkLostZoneFromHand' ? { handCost: true } : {}),
  });
}

// Claude's Dimension Valley (customhb-195): the player may move 1 of their Pokémon and every card
// attached to it to the Lost Zone, then draws as many cards as went there. A lone Pokémon stays; a
// vacated Active Spot is filled from the Bench (`promotionPending`, as settleVacatedActive does).
function atkMoveOwnPokemonToLostZoneDraw(ctx) {
  const { player } = ctx;
  const roots = rootsOf(player);
  if (roots.length < 2) return skip(ctx, 'no_pokemon_to_move');
  if (!ctx.selection) {
    return ctx.ask({
      prompt: `${attackName(ctx)}: Choose 1 of your Pokémon to put in the Lost Zone with all cards attached to it`,
      options: roots,
      min: 0,
      max: 1,
    });
  }
  const [chosen] = pickById(roots, ctx.selection);
  if (!chosen) return skip(ctx, 'declined');
  const cards = [chosen, ...attachedCards(player, chosen.instanceId)];
  moveToLostZone(ctx, player, cards);
  if (!(player.zones.active || []).some(isRoot)) player.promotionPending = true;
  drawCards(player, cards.length, ctx.events);
  return null;
}

function atkLostZoneDeckTop(ctx) {
  const { step } = ctx;
  const owners = (step.side === 'each' ? [ctx.player, ctx.opponent] : [step.side === 'opponent' ? ctx.opponent : ctx.player]).filter(Boolean);
  if (owners.length === 0) return skip(ctx, 'no_opponent');
  const moved = owners.filter((owner) => owner.zones.deck.length > 0);
  if (moved.length === 0) return skip(ctx, 'empty_deck');
  let count = step.count || 1;
  if (step.upTo) {
    // "You may put up to N cards from the top of your deck": the player names how many, 0 included.
    const most = Math.min(count, moved[0].zones.deck.length);
    if (!ctx.selection) {
      return ctx.ask({
        prompt: `${attackName(ctx)}: How many cards from the top of your deck do you want to put in the Lost Zone?`,
        options: [
          { instanceId: ATTACK_NO, name: 'None', type: 'option' },
          ...Array.from({ length: most }, (_, i) => ({ instanceId: i + 1, name: `Put ${i + 1}`, type: 'option' })),
        ],
        min: 1,
        max: 1,
      });
    }
    count = Math.min(Math.max(Number(ctx.selection[0]) || 0, 0), most);
    if (count === 0) return skip(ctx, 'declined');
  }
  for (const owner of moved) moveToLostZone(ctx, owner, owner.zones.deck.slice(0, count));
  return null;
}

/** Picks cards for a Lost Zone move: all when the count takes them all, else a choice. */
function lostZoneChoice(ctx, owner, candidates, label) {
  const { step } = ctx;
  if (ctx.selection) {
    moveToLostZone(ctx, owner, pickById(candidates, ctx.selection));
    return null;
  }
  if (candidates.length === 0) return skip(ctx, 'nothing_to_lost_zone');
  if (step.all || (!step.anyNumber && !step.upTo && candidates.length <= (step.count || 1))) {
    moveToLostZone(ctx, owner, candidates);
    return null;
  }
  const max = step.anyNumber ? candidates.length : Math.min(step.count || 1, candidates.length);
  const rangeFree = step.anyNumber || step.upTo;
  return ctx.ask({
    prompt: `${attackName(ctx)}: Choose ${step.anyNumber ? 'any number of' : step.upTo ? `up to ${max}` : max} ${label} to put in the Lost Zone`,
    options: candidates,
    min: rangeFree ? 0 : max,
    max,
  });
}

function atkLostZoneEnergy(ctx) {
  const { player, opponent, step } = ctx;
  const matches = (c) => energyMatches(c, step);
  const onRoots = (owner, roots) =>
    removableEnergy(ctx, owner, roots.flatMap((root) => attachedCards(owner, root.instanceId)).filter(matches));
  const ref = attackerRef(ctx);
  switch (step.from) {
    case 'self':
      return lostZoneChoice(ctx, player, ref ? onRoots(player, [ref.card]) : [], energyLabel(step));
    case 'yours':
      return lostZoneChoice(ctx, player, onRoots(player, rootsOf(player)), energyLabel(step));
    case 'opponentActive':
      return lostZoneChoice(ctx, opponent, onRoots(opponent, [activeOf(opponent)].filter(Boolean)), energyLabel(step));
    default:
      return lostZoneChoice(ctx, opponent, onRoots(opponent, rootsOf(opponent)), energyLabel(step));
  }
}

function atkLostZoneFromDiscard(ctx) {
  const { player, step } = ctx;
  const candidates = (player.zones.discard || []).filter((c) => matchesSearch(c, step.what));
  return lostZoneChoice(ctx, player, candidates, `${step.what} cards`);
}

/** Hand cards an `atkLostZoneFromHand` step may take (Absol Vicious Claw: Pokémon only). */
export function handCardsForLostZone(player, step) {
  const hand = player?.zones?.hand || [];
  if (step.what === 'energy') return hand.filter((card) => energyMatches(card, step));
  if (step.what === 'pokemon') return hand.filter(isPokemon);
  // Whimsicott Silly Bargain: "a Pokémon or Supporter".
  return step.what ? hand.filter((card) => matchesSearch(card, step.what)) : hand;
}

function atkLostZoneFromHand(ctx) {
  const { player, step } = ctx;
  const label =
    step.what === 'pokemon'
      ? 'Pokémon'
      : step.what === 'energy'
        ? `${energyLabel(step)} cards`
        : step.what
          ? `${step.what} cards`
          : 'cards';
  return lostZoneChoice(ctx, player, handCardsForLostZone(player, step), label);
}

function atkLostZoneOppHandRandom(ctx) {
  const { opponent, step } = ctx;
  if (!opponent) return skip(ctx, 'no_opponent');
  const hand = opponent.zones.hand || [];
  if (hand.length === 0) return skip(ctx, 'empty_hand');
  moveToLostZone(ctx, opponent, pickRandom(ctx, hand, step.count || 1));
  return null;
}

function atkLostZoneOppDiscard(ctx) {
  const { opponent } = ctx;
  if (!opponent) return skip(ctx, 'no_opponent');
  return lostZoneChoice(ctx, opponent, [...(opponent.zones.discard || [])], 'cards');
}

/** A Pokémon and every card attached to it, off the board and into its owner's Lost Zone. */
function lostZoneStack(ctx, owner, root) {
  const stack = [root, ...attachedCards(owner, root.instanceId)];
  for (const card of stack) {
    card.damage = 0;
    clearConditions(card);
    clearAttackMarkers(card);
  }
  moveToLostZone(ctx, owner, stack);
}

function atkLostZoneSelf(ctx) {
  const { player } = ctx;
  const ref = attackerRef(ctx);
  if (!ref || ref.playerId !== player.playerId) return skip(ctx, 'attacker_not_in_play');
  lostZoneStack(ctx, player, ref.card);
  return null;
}

function atkLostZoneOppActive(ctx) {
  const { opponent } = ctx;
  const active = opponent ? activeOf(opponent) : null;
  if (!active) return skip(ctx, 'no_opponent_active');
  lostZoneStack(ctx, opponent, active);
  return null;
}

// Mewtwo & Thanos-GX Soul Gem: the attacker picks 1 of the opponent's Benched Pokémon; it and every
// card attached to it go to the Lost Zone (not a Knock Out). A Pokémon shielded from attack effects stays.
function atkLostZoneOppBench(ctx) {
  const { opponent, step } = ctx;
  if (!opponent) return skip(ctx, 'no_opponent');
  const pool = benchRootsOf(opponent).filter((root) => !attackEffectShielded(ctx, opponent, root));
  const count = step.count || 1;
  const send = (roots) => {
    for (const root of roots) lostZoneStack(ctx, opponent, root);
    return null;
  };
  if (ctx.selection) return send(pickById(pool, ctx.selection).slice(0, count));
  if (pool.length === 0) return skip(ctx, 'no_opponent_bench');
  if (pool.length <= count) return send(pool);
  return ctx.ask({
    prompt: `${attackName(ctx)}: Choose ${count} of your opponent's Benched Pokémon to put in the Lost Zone`,
    options: pool,
    min: count,
    max: count,
  });
}

// Mewtwo & Thanos-GX Decimation GX: "Discard half the Energy (rounded down) from each Pokémon" — both
// sides, this Pokémon included. The attacker picks the Energy wherever a Pokémon has a choice; guarded
// Energy and Pokémon shielded from attack effects keep theirs.
function atkDiscardHalfEnergyEach(ctx) {
  const sides = [ctx.player, ctx.opponent].filter(Boolean);
  const sideOf = (playerId) => sides.find((side) => side.playerId === playerId);
  const removable = ({ playerId, rootId }) => {
    const side = sideOf(playerId);
    const root = side && rootsOf(side).find((r) => r.instanceId === rootId);
    if (!root || (side === ctx.opponent && attackEffectShielded(ctx, side, root))) return { energies: [], count: 0 };
    const attached = attachedCards(side, rootId).filter(isEnergy);
    const energies = removableEnergy(ctx, side, attached);
    return { root, energies, count: Math.min(Math.floor(attached.length / 2), energies.length) };
  };
  let queue = ctx.memo?.queue || sides.flatMap((side) => rootsOf(side).map((root) => ({ playerId: side.playerId, rootId: root.instanceId })));
  if (ctx.memo?.queue && ctx.selection) {
    const { energies, count } = removable(queue[0]);
    for (const card of pickById(energies, ctx.selection).slice(0, count)) discardCard(ctx.draft, card, ctx.events);
    queue = queue.slice(1);
  }
  for (; queue.length > 0; queue = queue.slice(1)) {
    const { root, energies, count } = removable(queue[0]);
    if (count === 0) continue;
    if (count < energies.length) {
      return ctx.ask({
        prompt: `${attackName(ctx)}: Choose ${count} Energy to discard from ${shownPokemon(ctx, root)}`,
        options: energies,
        min: count,
        max: count,
        memo: { queue },
      });
    }
    for (const card of energies) discardCard(ctx.draft, card, ctx.events);
  }
  return null;
}

// ── leave play ──────────────────────────────────────────────────────────────

function atkShuffleSelf(ctx) {
  const { player } = ctx;
  const ref = attackerRef(ctx);
  if (!ref || ref.playerId !== player.playerId) return skip(ctx, 'attacker_not_in_play');
  shuffleStackIntoDeck(ctx, player, ref.card, ref.zoneId, 'attack-shuffle-self');
  return null;
}

/**
 * The attacker leaves play by its own attack: Shaymin-EX Sky Return (all to hand), Team Rocket's
 * Crobat ex Assassin's Return (it to hand, attached cards discarded), Revavroom ex Shattering
 * Speed (all discarded — not a Knock Out, so no Prize cards), Uxie Psychic Restore (bottom of
 * the deck). `step.to` places the Pokémon cards, `step.attached` everything else.
 */
function atkPutSelf(ctx) {
  const { player, step } = ctx;
  const ref = attackerRef(ctx);
  if (!ref || ref.playerId !== player.playerId) return skip(ctx, 'attacker_not_in_play');
  const place = (card, where) => {
    if (where === 'discard') player.zones.discard.push(card);
    else if (where === 'deckBottom' || where === 'deck') player.zones.deck.push(card);
    else player.zones.hand.push(card);
  };
  for (const card of [ref.card, ...attachedCards(player, ref.card.instanceId)]) {
    leavePlay(player, card);
    place(card, isPokemon(card) ? step.to : step.attached || step.to);
  }
  ctx.events.push({
    type: 'cardMoved',
    instanceId: ref.card.instanceId,
    from: ref.zoneId,
    to: step.to === 'deckBottom' ? 'deck' : step.to,
    playerId: player.playerId,
    reason: 'attack-put-self',
  });
  if (step.to === 'deck') shuffleOwnDeck(player, ctx);
  return null;
}

// Klefki Return Keys: the attacker's Energy and Pokémon Tools move to 1 Benched Pokémon, then the
// attacker is discarded with whatever stayed on it (not a Knock Out, so no Prize cards). A Pokémon
// holds one Tool, so a Tool the target already has stays and is discarded with the attacker.
function atkMoveAttachedToBench(ctx) {
  const { player } = ctx;
  const ref = attackerRef(ctx);
  if (!ref || ref.playerId !== player.playerId) return skip(ctx, 'attacker_not_in_play');
  const benched = benchRootsOf(player);
  if (benched.length === 0) return skip(ctx, 'no_target');
  if (ctx.selection) {
    const target = benched.find((c) => c.instanceId === ctx.selection[0]);
    if (!target) return skip(ctx, 'target_not_found');
    return moveAttachedThenDiscard(ctx, ref.card, target);
  }
  if (benched.length === 1) return moveAttachedThenDiscard(ctx, ref.card, benched[0]);
  return ctx.ask({
    prompt: `${attackName(ctx)}: Choose a Benched Pokémon to move the attached Energy and Tools to`,
    options: benched,
    min: 1,
    max: 1,
  });
}

function moveAttachedThenDiscard(ctx, attacker, target) {
  const { player } = ctx;
  const targetHasTool = attachedCards(player, target.instanceId).some(isToolCard);
  for (const card of attachedCards(player, attacker.instanceId)) {
    if (!isEnergy(card) && !isToolCard(card)) continue;
    if (isToolCard(card) && targetHasTool) continue;
    attachTo(player, card, target, ctx.events);
  }
  attacker.damage = 0;
  clearConditions(attacker);
  discardCards(player, [attacker, ...attachedCards(player, attacker.instanceId)], ctx.events);
  return null;
}

// Dragapult Dragon Launcher: discard up to as many Benched `name` Pokémon as the opponent has in
// play, then `amount` damage to a different opposing Pokémon for each one discarded. Every pick is
// made first; the last one queues an `attackDamageRequest` event per target that runAttackSteps
// (reduce/attack-steps.mjs) applies as attack damage, so a Knock Out lands after all the choices, not
// between them. Weakness and Resistance are skipped as printed, every prevention and Knock Out hook
// still runs. Memo `picksLeft`/`hit` carries the picks between choices.
function atkBenchDiscardDamageEach(ctx) {
  const { player, opponent, step } = ctx;
  if (!opponent) return skip(ctx, 'no_opponent');
  if (ctx.memo?.picksLeft != null) return damageOnePick(ctx, ctx.memo);
  // A Benched Drakloak's root card is still named Dreepy: match the Pokémon on top of the stack.
  const candidates = benchRootsOf(player).filter(
    (c) => String(topCardOf(player, c)?.name || c.name || '').toLowerCase() === step.name
  );
  if (ctx.selection) return discardChosenBench(ctx, candidates);
  const cap = Math.min(candidates.length, rootsOf(opponent).length);
  if (cap === 0) return skip(ctx, 'no_target');
  return ctx.ask({
    prompt: `${attackName(ctx)}: Choose up to ${cap} of your Benched Pokémon to discard`,
    options: candidates,
    min: 0,
    max: cap,
  });
}

// Aerodactyl GX Ancient Power GX (customhb-1267): "You may devolve any number of your Benched Pokémon by putting their top
// card into the Lost Zone. For each Pokémon you devolved in this way, this attack does 100 damage to 1 of your opponent's
// Pokémon." Each picked Pokémon loses one Stage; then one damage pick per devolve, applied as attack damage.
function atkDevolveBenchDamage(ctx) {
  const { player, opponent, step } = ctx;
  if (!opponent) return skip(ctx, 'no_opponent');
  // The text never asks for different Pokémon, so a Pokémon may take several of the hits.
  const askHit = (picksLeft, hits) =>
    ctx.ask({
      prompt: `${attackName(ctx)}: Choose 1 of your opponent's Pokémon to do ${step.amount} damage to (${picksLeft} left)`,
      options: rootsOf(opponent),
      min: 1,
      max: 1,
      memo: { picksLeft, hits },
    });
  if (ctx.memo?.picksLeft != null) {
    const target = rootsOf(opponent).find((c) => c.instanceId === ctx.selection?.[0]);
    const hits = target ? [...ctx.memo.hits, target.instanceId] : ctx.memo.hits;
    if (ctx.memo.picksLeft > 1) return askHit(ctx.memo.picksLeft - 1, hits);
    for (const instanceId of hits) {
      ctx.events.push({ type: 'attackDamageRequest', instanceId, victimPlayerId: opponent.playerId, amount: step.amount, immunity: null, attackName: attackName(ctx) });
    }
    return null;
  }
  const evolved = benchRootsOf(player).filter((root) => topCardOf(player, root) !== root);
  if (!ctx.selection) {
    if (evolved.length === 0) return skip(ctx, 'no_evolved_pokemon');
    return ctx.ask({
      prompt: `${attackName(ctx)}: Choose any number of your Benched Pokémon to devolve (their top card goes to the Lost Zone)`,
      options: evolved,
      min: 0,
      max: evolved.length,
    });
  }
  const picked = pickById(evolved, ctx.selection);
  let devolved = 0;
  for (const root of picked) if (devolveRoot(ctx, player, root, step.to || 'lostZone')) devolved++;
  return devolved > 0 && rootsOf(opponent).length > 0 ? askHit(devolved, []) : null;
}

function discardChosenBench(ctx, candidates) {
  const { player } = ctx;
  const picked = pickById(candidates, ctx.selection);
  for (const root of picked) discardCards(player, [root, ...attachedCards(player, root.instanceId)], ctx.events);
  if (picked.length === 0) return null;
  return askOpposingDamageTarget(ctx, picked.length, []);
}

function askOpposingDamageTarget(ctx, picksLeft, hit) {
  return ctx.ask({
    prompt: `${attackName(ctx)}: Choose one of your opponent's Pokémon to do ${ctx.step.amount} damage to (${picksLeft} left)`,
    options: rootsOf(ctx.opponent).filter((c) => !hit.includes(c.instanceId)),
    min: 1,
    max: 1,
    memo: { picksLeft, hit },
  });
}

function damageOnePick(ctx, memo) {
  const { opponent, step } = ctx;
  const target = rootsOf(opponent).find((c) => c.instanceId === ctx.selection?.[0] && !memo.hit.includes(c.instanceId));
  const hit = target ? [...memo.hit, target.instanceId] : memo.hit;
  if (target && memo.picksLeft > 1 && rootsOf(opponent).some((c) => !hit.includes(c.instanceId))) {
    return askOpposingDamageTarget(ctx, memo.picksLeft - 1, hit);
  }
  for (const instanceId of hit) {
    ctx.events.push({
      type: 'attackDamageRequest',
      instanceId,
      victimPlayerId: opponent.playerId,
      amount: step.amount,
      immunity: step.immunity || null,
      attackName: attackName(ctx),
    });
  }
  return target ? null : skip(ctx, 'target_not_found');
}

// Giratina ex Alpha Rage (customhb): "Choose 1 of your opponent's Pokémon. That Pokémon attacks 1 of
// your opponent's other Pokémon." Picks: the opponent's Pokémon, one of its attacks that does
// damage, and the other Pokémon it hits. The hit is queued as an `attackDamageRequest` carrying
// `controlled`; reduce/controlled-attack.mjs resolves it with the chosen Pokémon as the attacker.
function atkOpponentAttacksOwn(ctx) {
  const { opponent } = ctx;
  if (!opponent) return skip(ctx, 'no_opponent');
  const memo = ctx.memo || {};
  const viewOf = (root) => topCardOf(opponent, root) || root;
  const printedDamage = (attack) => parseInt(String(attack?.damage ?? ''), 10) || 0;
  // Its printed attacks and those its attached Tools grant it (Technical Machines, Core Memory).
  const toolAttacks = (root) =>
    (opponent.zones?.[findCard(ctx.draft, root.instanceId)?.zoneId] || [])
      .filter((c) => c.attachedTo === root.instanceId && !isPokemon(c) && !isEnergy(c) && toolGrantsAttackTo(c, viewOf(root)))
      .flatMap((tool) => parseGrantedAttacks(tool));
  const damaging = (root) => [...(viewOf(root).attacks || []), ...toolAttacks(root)].filter((a) => printedDamage(a) > 0);
  if (memo.stage === 'target') {
    const user = rootsOf(opponent).find((c) => c.instanceId === memo.userId);
    const target = rootsOf(opponent).find((c) => c.instanceId === ctx.selection?.[0] && c.instanceId !== memo.userId);
    if (!user || !target) return skip(ctx, 'target_not_found');
    const attack = damaging(user)[memo.attackIndex];
    if (!attack) return skip(ctx, 'attack_not_found');
    ctx.events.push({
      type: 'attackDamageRequest',
      instanceId: target.instanceId,
      victimPlayerId: opponent.playerId,
      amount: printedDamage(attack),
      attackName: attackName(ctx),
      controlled: {
        userId: user.instanceId,
        attack: { name: attack.name, cost: attack.cost || [], damage: String(attack.damage ?? ''), text: attack.text || attack.effect || '' },
      },
    });
    return null;
  }
  const others = (root) => rootsOf(opponent).filter((c) => c.instanceId !== root.instanceId);
  const askTarget = (user, attackIndex) =>
    ctx.ask({
      prompt: `${attackName(ctx)}: Choose the Pokémon ${shownPokemon(ctx, user)} attacks`,
      options: others(user),
      min: 1,
      max: 1,
      memo: { stage: 'target', userId: user.instanceId, attackIndex },
    });
  if (memo.stage === 'attack') {
    const user = rootsOf(opponent).find((c) => c.instanceId === memo.userId);
    const index = Number(ctx.selection?.[0]) - 1;
    if (!user || !damaging(user)[index]) return skip(ctx, 'attack_not_found');
    return askTarget(user, index);
  }
  const users = rootsOf(opponent).filter((root) => damaging(root).length > 0 && others(root).length > 0);
  if (!ctx.selection) {
    if (users.length === 0) return skip(ctx, 'no_target');
    return ctx.ask({
      prompt: `${attackName(ctx)}: Choose 1 of your opponent's Pokémon to attack another of their Pokémon`,
      options: users,
      min: 1,
      max: 1,
    });
  }
  const user = pickById(users, ctx.selection)[0];
  if (!user) return skip(ctx, 'target_not_found');
  const attacks = damaging(user);
  if (attacks.length === 1) return askTarget(user, 0);
  return ctx.ask({
    prompt: `${attackName(ctx)}: Choose the attack ${shownPokemon(ctx, user)} uses`,
    options: attacks.map((a, i) => ({ instanceId: i + 1, name: `${a.name} (${a.damage})`, type: 'option' })),
    min: 1,
    max: 1,
    memo: { stage: 'attack', userId: user.instanceId },
  });
}

// Gardevoir Telekinesis (customhb): "This attack does 50 damage to 1 of your opponent's Pokémon.
// Move an Energy from that Pokémon to another of their Pokémon." Picks: the target, then (when it
// will survive the hit and has Energy) the Energy and its new host. The damage is queued as an
// `attackDamageRequest` so prevention and Knock Out hooks run (reduce/attack-steps.mjs).
function atkSnipeMoveEnergy(ctx) {
  const { opponent, step } = ctx;
  if (!opponent) return skip(ctx, 'no_opponent');
  const queueDamage = (instanceId) => {
    ctx.events.push({
      type: 'attackDamageRequest',
      instanceId,
      victimPlayerId: opponent.playerId,
      amount: step.amount,
      immunity: step.immunity || null,
      attackName: attackName(ctx),
    });
    return null;
  };
  const memo = ctx.memo || {};
  if (memo.stage === 'host') {
    const host = rootsOf(opponent).find((c) => c.instanceId === ctx.selection?.[0] && c.instanceId !== memo.targetId);
    const energy = attachedCards(opponent, memo.targetId).find((c) => c.instanceId === memo.energyId);
    if (host && energy) {
      const zone = findCard(ctx.draft, host.instanceId)?.zoneId || 'bench';
      removeFromZones(opponent, energy);
      energy.attachedTo = host.instanceId;
      opponent.zones[zone].push(energy);
      ctx.events.push({
        type: 'cardMoved',
        instanceId: energy.instanceId,
        to: zone,
        playerId: opponent.playerId,
        targetInstanceId: host.instanceId,
        reason: 'attack-move-energy',
      });
    }
    return queueDamage(memo.targetId);
  }
  if (memo.stage === 'energy') {
    const energy = attachedCards(opponent, memo.targetId).find((c) => isEnergy(c) && c.instanceId === ctx.selection?.[0]);
    const hosts = rootsOf(opponent).filter((c) => c.instanceId !== memo.targetId);
    if (!energy || hosts.length === 0) return queueDamage(memo.targetId);
    return ctx.ask({
      prompt: `${attackName(ctx)}: Choose a Pokémon to move ${energy.name} to`,
      options: hosts,
      min: 1,
      max: 1,
      memo: { stage: 'host', targetId: memo.targetId, energyId: energy.instanceId },
    });
  }
  const targets = rootsOf(opponent);
  if (!ctx.selection) {
    if (targets.length === 0) return skip(ctx, 'no_target');
    return ctx.ask({
      prompt: `${attackName(ctx)}: Choose 1 of your opponent's Pokémon to take ${step.amount} damage`,
      options: targets,
      min: 1,
      max: 1,
    });
  }
  const target = pickById(targets, ctx.selection)[0];
  if (!target) return skip(ctx, 'target_not_found');
  const energy = attachedCards(opponent, target.instanceId).filter(isEnergy);
  const hosts = targets.filter((c) => c.instanceId !== target.instanceId);
  // A Pokémon this hit Knocks Out has no Energy left to move: it goes to the discard pile with it.
  const survives = !maxHp(ctx, opponent, target) || remainingHp(ctx, opponent, target) > step.amount;
  if (energy.length === 0 || hosts.length === 0 || !survives) return queueDamage(target.instanceId);
  return ctx.ask({
    prompt: `${attackName(ctx)}: Choose an Energy to move from ${shownPokemon(ctx, target)}`,
    options: energy,
    min: 1,
    max: 1,
    memo: { stage: 'energy', targetId: target.instanceId },
  });
}

/** Ability form (Dudunsparce, Run Away Draw): "If you drew any cards in this way" gates the shuffle. */
function returnSelfToDeckAbility(ctx) {
  const { step, playerId, events } = ctx;
  if (!step.shuffleSelf) return skip(ctx, 'unsupported_step');
  if (step.requiresDraw) {
    const drew = events.some((e) => e.type === 'cardsDrawn' && e.playerId === playerId && e.count > 0);
    if (!drew) return skip(ctx, 'drew_no_cards');
  }
  return atkShuffleSelf(ctx);
}

// ── damage counters / Knock Out ─────────────────────────────────────────────

function placeCounters(ctx, card, victimPlayerId, amount, { effectShield = true } = {}) {  // Battle Cage (design 075 slice 12): effect-placed counters on Benched Pokémon are
  // prevented (damage from attacks is still taken).
  if (
    victimPlayerId === ctx.opponent?.playerId &&
    (ctx.opponent?.zones?.bench || []).some((c) => c.instanceId === card.instanceId) &&
    stadiumBlocksBenchCountersFor(ctx.draft?.stadium?.card || ctx.draft?.stadium)
  ) {
    ctx.events.push({
      type: 'damagePrevented',
      instanceId: card.instanceId,
      attackName: attackName(ctx),
      reason: 'stadium-bench-counters',
    });
    return false;
  }
  // Mist/Rocky/Wash/Wonder Energy: counters an opponent's attack places are an effect
  // of that attack, not damage, so the effect shield stops them per target. An attack's own
  // damage (Dragapult Dragon Launcher) is not an effect and skips the check.
  if (effectShield && victimPlayerId === ctx.opponent?.playerId && attackEffectShielded(ctx, ctx.opponent, card)) {
    ctx.events.push({
      type: 'damagePrevented',
      instanceId: card.instanceId,
      attackName: attackName(ctx),
      reason: 'special-energy-effect',
    });
    return false;
  }
  // `dealt` keeps the client from reading a bare cumulative total as a heal (a stale baseline).
  card.damage = (card.damage || 0) + amount;
  ctx.events.push({ type: 'damageUpdated', instanceId: card.instanceId, damage: card.damage, dealt: amount });
  ctx.events.push({
    type: 'damageCountersPlaced',
    instanceId: card.instanceId,
    victimPlayerId,
    // Counters on the attacker's own Pokémon (Dusclops Night Roam) give the opponent the Prize.
    attackerPlayerId: victimPlayerId === ctx.playerId ? ctx.opponent?.playerId : ctx.playerId,
    damage: card.damage,
  });
  return true;
}

// Mr. Mime-GX Breakdown (Team Up 67) puts its counters "on their Active Pokémon": the one Active
// (under Distortion World the Defending Pokémon, design 094 R4), never the whole side.
function countersEachTargets(opponent, scope) {
  if (scope === 'bench') return benchRootsOf(opponent);
  if (scope === 'active') return [activeOf(opponent)].filter(Boolean);
  return rootsOf(opponent);
}

function atkCountersEach(ctx) {
  const { opponent, step } = ctx;
  if (!opponent) return skip(ctx, 'no_opponent');
  const targets = countersEachTargets(opponent, step.scope);
  if (targets.length === 0) return skip(ctx, 'no_target');
  // Breakdown: one counter per card in the opponent's hand instead of a printed count.
  const amount = step.perOpponentHand
    ? (opponent.zones.hand || []).length * (step.count || 1)
    : step.count || 1;
  if (amount <= 0) return skip(ctx, 'no_counters');
  for (const card of targets) placeCounters(ctx, card, opponent.playerId, amount * 10);
  return null;
}

// Giratina Distortion Door: the player picks N of the opponent's (Benched) Pokémon, M counters each.
function atkCountersOnChosen(ctx) {
  const { opponent, step } = ctx;
  if (!opponent) return skip(ctx, 'no_opponent');
  const pool = step.scope === 'bench' ? benchRootsOf(opponent) : rootsOf(opponent);
  const place = (cards) => {
    for (const card of cards) placeCounters(ctx, card, opponent.playerId, (step.count || 1) * 10);
    return null;
  };
  const n = Math.min(step.targets || 1, pool.length);
  if (ctx.selection) return place(pickById(pool, ctx.selection).slice(0, n));
  if (pool.length === 0) return skip(ctx, 'no_target');
  if (pool.length <= n) return place(pool);
  return ctx.ask({
    prompt: `${attackName(ctx)}: Choose ${n} of your opponent's ${step.scope === 'bench' ? 'Benched ' : ''}Pokémon`,
    options: pool,
    min: n,
    max: n,
  });
}

// customhb Primarina Sparkling Aria: the chosen Benched Pokémon takes the counters; if they landed, the
// Defending Pokémon recovers from all Special Conditions ("If you do so").
function atkCountersThenCureOpp(ctx) {
  const { opponent, step } = ctx;
  if (!opponent) return skip(ctx, 'no_opponent');
  const pool = benchRootsOf(opponent);
  const place = (card) => {
    if (!placeCounters(ctx, card, opponent.playerId, (step.count || 1) * 10)) return null;
    const defender = activeOf(opponent);
    if (defender && hasAnyCondition(defender)) clearConditionsWithEvent(ctx, defender);
    return null;
  };
  if (ctx.selection) {
    const [card] = pickById(pool, ctx.selection);
    return card ? place(card) : skip(ctx, 'target_not_found');
  }
  if (pool.length === 0) return skip(ctx, 'no_target');
  if (pool.length === 1) return place(pool[0]);
  return ctx.ask({
    prompt: `${attackName(ctx)}: Choose 1 of your opponent's Benched Pokémon`,
    options: pool,
    min: 1,
    max: 1,
  });
}

// customhb Lycanroc GX Bite Marks GX: "For each damage counter on your opponent's Pokémon, you may
// place 1 damage counter on any of your opponent's Benched Pokémon." The count is read once, before
// any counter lands; the player places them one at a time (the same Pokémon may take several)
// and may stop with Done.
function atkCountersPerCounter(ctx) {
  const { opponent, step } = ctx;
  if (!opponent) return skip(ctx, 'no_opponent');
  const pool = benchRootsOf(opponent);
  let remaining = ctx.memo?.remaining;
  if (remaining == null) {
    remaining = rootsOf(opponent).reduce((sum, c) => sum + Math.floor((c.damage || 0) / 10), 0);
    if (remaining <= 0) return skip(ctx, 'no_damage_counters');
    if (pool.length === 0) return skip(ctx, 'no_target');
  } else {
    const chosen = ctx.selection?.[0];
    if (chosen === ATTACK_NO) return null;
    const target = pool.find((c) => c.instanceId === chosen);
    if (!target) return null;
    placeCounters(ctx, target, opponent.playerId, (step.count || 1) * 10);
    remaining -= 1;
  }
  if (remaining <= 0 || pool.length === 0) return null;
  return ctx.ask({
    prompt: `${attackName(ctx)}: Place a damage counter on which Benched Pokémon? (${remaining} left)`,
    options: [...pool, { instanceId: ATTACK_NO, name: 'Done', type: 'option' }],
    min: 1,
    max: 1,
    memo: { remaining },
  });
}

// Design 036 A9: filtered and both-sides counter spread. Targets are picked before any
// counter lands, so a "has damage counters" filter reads the board as the attack began.
function atkCountersEachFiltered(ctx) {
  const { player, opponent, step } = ctx;
  const owners = (step.side === 'both' ? [opponent, player] : [opponent]).filter(Boolean);
  const targets = [];
  for (const owner of owners) {
    const roots =
      step.scope === 'active'
        ? [activeOf(owner)].filter(Boolean)
        : step.scope === 'bench'
          ? benchRootsOf(owner)
          : rootsOf(owner);
    for (const root of roots) {
      if (eachFilterMatches(owner, root, step.filter)) targets.push({ owner, root });
    }
  }
  if (targets.length === 0) return skip(ctx, 'no_target');
  let placed = false;
  for (const { owner, root } of targets) {
    const multiplier = step.perEnergyOnTarget ? attachedCards(owner, root.instanceId).filter(isEnergy).length : 1;
    if (multiplier === 0) continue;
    placeCounters(ctx, root, owner.playerId, (step.count || 1) * multiplier * 10);
    placed = true;
  }
  return placed ? null : skip(ctx, 'no_target');
}

function atkDoubleCountersEach(ctx) {
  const { opponent } = ctx;
  if (!opponent) return skip(ctx, 'no_opponent');
  const damaged = rootsOf(opponent).filter((root) => (root.damage || 0) > 0);
  if (damaged.length === 0) return skip(ctx, 'no_target');
  for (const root of damaged) placeCounters(ctx, root, opponent.playerId, root.damage);
  return null;
}

// Yveltal ex Soul Destroyer: every opponent's Pokémon at or below the remaining-HP line.
function atkKnockOutAll(ctx) {
  const { opponent, step } = ctx;
  if (!opponent) return skip(ctx, 'no_opponent');
  const doomed = rootsOf(opponent).filter((root) => {
    const left = remainingHp(ctx, opponent, root);
    return left > 0 && left <= step.maxRemainingHp && !attackEffectShielded(ctx, opponent, root);
  });
  if (doomed.length === 0) return skip(ctx, 'condition_unmet');
  for (const root of doomed) markKnockOut(ctx, opponent, root);
  return null;
}

// Tsareena ex Icicle Sole / Medicham ex Chi-Atsu: counters until remaining HP is step.hp.
function atkHpCap(ctx) {
  const { opponent, step } = ctx;
  if (!opponent) return skip(ctx, 'no_opponent');
  const countersToCap = (root) => countersUntilHp(ctx, opponent, root, step.hp);
  const place = (root) => {
    const amount = countersToCap(root);
    if (amount === 0) return skip(ctx, 'already_at_cap');
    placeCounters(ctx, root, opponent.playerId, amount);
    return null;
  };
  if (step.target === 'opponentActive') {
    const active = activeOf(opponent);
    return active ? place(active) : skip(ctx, 'no_opponent_active');
  }
  // Palossand ex Barite Jail: every Benched Pokémon, each down to the printed HP.
  if (step.target === 'opponentBenchEach') {
    const bench = benchRootsOf(opponent).filter((root) => countersToCap(root) > 0);
    if (bench.length === 0) return skip(ctx, 'already_at_cap');
    for (const root of bench) placeCounters(ctx, root, opponent.playerId, countersToCap(root));
    return null;
  }
  const all = rootsOf(opponent).filter((root) => countersToCap(root) > 0);
  const candidates = all.filter((root) => !attackEffectShielded(ctx, opponent, root));
  if (ctx.selection) {
    const root = candidates.find((c) => c.instanceId === ctx.selection[0]);
    return root ? place(root) : skip(ctx, 'target_not_found');
  }
  if (candidates.length === 0) return skip(ctx, all.length > 0 ? 'effect_shield' : 'already_at_cap');
  if (candidates.length === 1) return place(candidates[0]);
  return ctx.ask({
    prompt: `${attackName(ctx)}: Choose 1 of your opponent's Pokémon to put damage counters on`,
    options: candidates,
    min: 1,
    max: 1,
  });
}

function atkMoveAllCounters(ctx) {
  const { player, opponent } = ctx;
  if (damageCounterMoveLocked(ctx)) return skip(ctx, 'damage_counter_move_locked');
  const target = activeOf(opponent);
  const sources = benchRootsOf(player).filter((c) => (c.damage || 0) > 0);
  const move = (from) => {
    const amount = from.damage || 0;
    from.damage = 0;
    // Moving counters off is not healing — stampHealedPokemon must not read this as one.
    from.__counterMoveOnly = true;
    ctx.events.push({ type: 'damageUpdated', instanceId: from.instanceId, damage: 0 });
    placeCounters(ctx, target, opponent.playerId, amount);
    return null;
  };
  if (!target) return skip(ctx, 'no_opponent_active');
  if (ctx.selection) {
    const from = sources.find((c) => c.instanceId === ctx.selection[0]);
    return from ? move(from) : skip(ctx, 'target_not_found');
  }
  if (sources.length === 0) return skip(ctx, 'no_damage_to_move');
  if (sources.length === 1) return move(sources[0]);
  return ctx.ask({
    prompt: `${attackName(ctx)}: Choose a Benched Pokémon to move all damage counters from`,
    options: sources,
    min: 1,
    max: 1,
  });
}

// "Move 1 damage counter from 1 of your Pokémon to another of your Pokémon" (Reuniclus).
function atkMoveCounterBetween(ctx) {
  const { player, step } = ctx;
  if (damageCounterMoveLocked(ctx)) return skip(ctx, 'damage_counter_move_locked');
  const roots = rootsOf(player);
  // "from 1 of your Team Rocket's Pokémon": the source's name starts with the printed qualifier.
  const fromName = String(step.fromName || '').toLowerCase();
  const sources = roots.filter(
    (c) =>
      (c.damage || 0) > 0 &&
      (!fromName || String(topCardOf(player, c)?.name || '').toLowerCase().startsWith(fromName))
  );
  if (ctx.memo?.fromId != null) {
    const from = sources.find((c) => c.instanceId === ctx.memo.fromId);
    const to = roots.find((c) => c.instanceId === ctx.selection?.[0] && c.instanceId !== ctx.memo.fromId);
    if (!from || !to) return skip(ctx, 'target_not_found');
    const moved = Math.min(from.damage || 0, (step.count || 1) * 10);
    from.damage -= moved;
    ctx.events.push({ type: 'damageUpdated', instanceId: from.instanceId, damage: from.damage });
    placeCounters(ctx, to, player.playerId, moved);
    return null;
  }
  if (ctx.selection) {
    const from = sources.find((c) => c.instanceId === ctx.selection[0]);
    if (!from) return skip(ctx, 'target_not_found');
    return ctx.ask({
      prompt: `${attackName(ctx)}: Choose a Pokémon to move the damage counter to`,
      options: roots.filter((c) => c !== from),
      min: 1,
      max: 1,
      memo: { fromId: from.instanceId },
    });
  }
  if (sources.length === 0 || roots.length < 2) return skip(ctx, 'no_damage_to_move');
  return ctx.ask({
    prompt: `${attackName(ctx)}: Choose a Pokémon to move a damage counter from`,
    options: sources,
    min: 1,
    max: 1,
  });
}

// Gumshoos Evidence Gathering: a hand card and the deck's top card trade places.
function atkHandDeckTopSwap(ctx) {
  const { player } = ctx;
  const hand = player.zones.hand || [];
  const deck = player.zones.deck || [];
  if (ctx.selection) {
    const card = hand.find((c) => c.instanceId === ctx.selection[0]);
    if (!card || deck.length === 0) return skip(ctx, 'target_not_found');
    const top = deck.shift();
    hand.splice(hand.indexOf(card), 1, top);
    deck.unshift(card);
    ctx.events.push({ type: 'cardMoved', instanceId: card.instanceId, from: 'hand', to: 'deck', playerId: player.playerId });
    ctx.events.push({ type: 'cardMoved', instanceId: top.instanceId, from: 'deck', to: 'hand', playerId: player.playerId });
    return null;
  }
  if (hand.length === 0 || deck.length === 0) return skip(ctx, 'nothing_to_swap');
  return ctx.ask({
    prompt: `${attackName(ctx)}: Choose a card from your hand to put on top of your deck`,
    options: hand,
    min: 1,
    max: 1,
  });
}

// Galarian Mr. Rime Shuffle Dance: a face-down Prize trades places with the deck's top card.
// `step.own` (Mr. Mime Pantomime, Rattata Trickery) swaps the user's own Prize instead.
function atkOpponentPrizeDeckSwap(ctx) {
  const owner = ctx.step.own ? ctx.player : ctx.opponent;
  const prizes = owner?.zones?.prizes || [];
  const deck = owner?.zones?.deck || [];
  if (ctx.selection) {
    const at = prizes.findIndex((c) => c.instanceId === ctx.selection[0]);
    if (at < 0 || deck.length === 0) return skip(ctx, 'target_not_found');
    const [prize] = prizes.splice(at, 1, deck.shift());
    deck.unshift(prize);
    ctx.events.push({ type: 'prizeSwapped', playerId: owner.playerId });
    return null;
  }
  if (prizes.length === 0 || deck.length === 0) return skip(ctx, 'nothing_to_swap');
  return ctx.ask({
    prompt: `${attackName(ctx)}: Choose 1 of ${ctx.step.own ? 'your' : "your opponent's"} face-down Prize cards`,
    // Identity only: Prize cards stay face down.
    options: prizes.map((c) => ({ instanceId: c.instanceId })),
    min: 1,
    max: 1,
  });
}

// The `ruleBox` filter on the Knock Out steps (design 036 A4), matching the
// `defenderRuleBox` vocabulary of attack-conditions.
const RULE_BOX_MATCHES = {
  basic: (card) => isBasicPokemon(card),
  ex: (card) => isExCard(card),
  gx: (card) => isGxCard(card),
  tera: (card) => isTeraCard(card),
  radiant: (card) => isRadiantCard(card),
  mega: (card) => isMegaCard(card),
  rulebox: (card) => isRuleBoxPokemon(card),
};

/** Remaining HP of an in-play Pokémon, counting Tools, Special Energy and Stadium bonuses. */
function maxHp(ctx, owner, root) {
  const base = Number(topCardOf(owner, root)?.hp) || 0;
  if (!base) return 0;
  const ref = findCard(ctx.draft, root.instanceId);
  const zoneCards = ref?.player?.zones?.[ref.zoneId] || [];
  // The Stadium and Ability HP bonuses read the Pokémon in play (Darkest Day: Pokémon VMAX).
  const opponentId = Object.keys(ctx.draft.players || {}).find((id) => id !== owner.playerId);
  const sideCards = [...(owner.zones?.active || []), ...(owner.zones?.bench || [])];
  return effectiveHp(base, owner.playerId, evolvedView(zoneCards, root), zoneCards, ctx.draft.stadium, sideCards, {
    holderZone: ref?.zoneId,
    ownPrizesLeft: owner.zones?.prizes?.length,
    opponentPrizesLeft: ctx.draft.players?.[opponentId]?.zones?.prizes?.length,
  });
}

function remainingHp(ctx, owner, root) {
  return Math.max(0, maxHp(ctx, owner, root) - (root.damage || 0));
}

/** Damage to put on `root` so its remaining HP is `hp`; counters land in 10s, so it rounds down. */
function countersUntilHp(ctx, owner, root, hp) {
  return Math.floor(Math.max(0, remainingHp(ctx, owner, root) - hp) / 10) * 10;
}

function knockOutConditionMet(ctx, owner, card, step) {
  switch (step.condition) {
    case null:
    case undefined:
      return true;
    case 'basic':
      return RULE_BOX_MATCHES.basic(topCardOf(owner, card));
    case 'specialCondition':
      return hasAnyCondition(card);
    case 'specialEnergy':
      return attachedCards(owner, card.instanceId).some(isSpecialEnergy);
    case 'maxRemainingHp': {
      const left = remainingHp(ctx, owner, card);
      return left > 0 && left <= step.maxRemainingHp;
    }
    case 'exactCounters':
      return (card.damage || 0) === step.counters * 10;
    case 'ultraBeast':
      return isUltraBeastCard(topCardOf(owner, card));
    default:
      return hasCondition(card, step.condition);
  }
}

/** Marks a Knock Out for the reducer's sweep; a self-Knock Out credits the opponent. */
function markKnockOut(ctx, owner, card, prizeDelta = 0) {
  ctx.events.push({
    type: 'knockOutMarked',
    instanceId: card.instanceId,
    victimPlayerId: owner.playerId,
    attackerPlayerId: owner.playerId === ctx.playerId ? ctx.opponent.playerId : ctx.playerId,
    ...(prizeDelta ? { prizeDelta } : {}),
  });
}

function atkKnockOut(ctx) {
  const { opponent, step } = ctx;
  const target = activeOf(opponent);
  // Mist/Rocky/Wash/Wonder Energy: an automatic Knock Out from an attack effect is
  // prevented on the shielded Pokémon (Bring Down ruling), damage-only KOs are not.
  const shielded = Boolean(target) && attackEffectShielded(ctx, opponent, target);
  // Regieleki Overclocked Explosion: the attacker goes after its damage; nothing on the board shields it.
  if (step.scope === 'self') {
    const self = activeOf(ctx.player);
    if (!self) return skip(ctx, 'no_active');
    markKnockOut(ctx, ctx.player, self);
    return null;
  }
  if (step.scope === 'both') {
    // Annihilape Destined Fight / Forretress Double KO: both Active Pokémon go at once.
    const self = activeOf(ctx.player);
    if (!target || !self) return skip(ctx, 'no_active');
    if (!shielded) markKnockOut(ctx, opponent, target);
    markKnockOut(ctx, ctx.player, self);
    return null;
  }
  if (!target) return skip(ctx, 'no_opponent_active');
  if (shielded) return skip(ctx, 'effect_shield');
  if (!extraEnergySatisfied(ctx, step.requiresExtraEnergy)) return skip(ctx, 'extra_energy_unmet');
  if (!knockOutConditionMet(ctx, opponent, target, step)) return skip(ctx, 'condition_unmet');
  markKnockOut(ctx, opponent, target);
  return null;
}

// Glaceon ex Euclase / Lycanroc VMAX Hunting Claw: Knock Out 1 matching opponent's Pokémon.
// Alolan Exeggutor ex Swinging Sphene: 1 Benched Basic Pokémon (`scope: 'bench', basicOnly`).
// Inteleon/Greninja/Gardevoir LV.X Bring Down (`leastHp`): the lowest remaining HP among
// every Pokémon in play except the attacker. Noivern Radiant Hunt (`ruleBox: 'radiant'`).
function atkKnockOutChoose(ctx) {
  const { opponent, step } = ctx;
  const self = attackerRef(ctx)?.card || null;
  const candidates = [];
  for (const owner of step.leastHp ? [ctx.player, opponent] : [opponent]) {
    const roots = step.scope === 'bench' && !step.leastHp ? benchRootsOf(owner) : rootsOf(owner);
    for (const root of roots) {
      if (step.leastHp && self && root.instanceId === self.instanceId) continue;
      if (owner === opponent && attackEffectShielded(ctx, owner, root)) continue;
      if (step.ruleBox && !RULE_BOX_MATCHES[step.ruleBox]?.(topCardOf(owner, root))) continue;
      if (step.notGx && RULE_BOX_MATCHES.gx(topCardOf(owner, root))) continue;
      if (step.noRuleBox && RULE_BOX_MATCHES.rulebox(topCardOf(owner, root))) continue;
      if (step.basicOnly && !RULE_BOX_MATCHES.basic(topCardOf(owner, root))) continue;
      if (step.exactCounters != null && (root.damage || 0) !== step.exactCounters * 10) continue;
      if (step.maxRemainingHp != null) {
        const left = remainingHp(ctx, owner, root);
        if (left === 0 || left > step.maxRemainingHp) continue;
      }
      candidates.push({ owner, root });
    }
  }
  if (candidates.length === 0) return skip(ctx, 'condition_unmet');

  let pool = candidates;
  if (step.leastHp) {
    const remaining = (entry) => remainingHp(ctx, entry.owner, entry.root);
    const living = candidates.filter((entry) => remaining(entry) > 0);
    if (living.length === 0) return skip(ctx, 'no_target');
    const least = Math.min(...living.map(remaining));
    pool = living.filter((entry) => remaining(entry) === least);
  }

  // Ultra Necrozma GX Light That Burns The Sky: "You take 1 fewer Prize card."
  const prizeDelta = -(Number(step.prizeReduce) || 0);
  const knockOut = ({ owner, root }) => {
    markKnockOut(ctx, owner, root, prizeDelta);
    // Assassination GX: "If you do, draw 3 cards."
    if (step.drawOnKo > 0) drawCards(ctx.player, step.drawOnKo, ctx.events);
    return null;
  };
  if (ctx.selection) {
    const picked = pool.find((entry) => entry.root.instanceId === ctx.selection[0]);
    return picked ? knockOut(picked) : skip(ctx, 'target_not_found');
  }
  if (pool.length === 1) return knockOut(pool[0]);
  return ctx.ask({
    prompt: step.leastHp
      ? `${attackName(ctx)}: Choose the Pokémon with the least remaining HP to Knock Out`
      : `${attackName(ctx)}: Choose 1 of your opponent's Pokémon to Knock Out`,
    options: pool.map((entry) => entry.root),
    min: 1,
    max: 1,
  });
}

/** A Special Condition from an attack onto the opponent's Active, unless a marker makes it immune. */
function applyConditionToActive(ctx, target, condition) {
  const markers = liveAttackMarkers(target, {
    turnNumber: ctx.draft.turn?.number || 1,
    zoneCards: ctx.opponent.zones?.active || [],
  });
  if (markersBlockCondition(markers, condition)) return skip(ctx, 'status_immune');
  addConditionInPlay(ctx.draft, target, condition);
  ctx.events.push({
    type: 'specialConditionUpdated',
    instanceId: target.instanceId,
    condition,
    conditions: listConditions(target),
  });
  return null;
}

// Glaceon Ice Bind: "If your opponent doesn't discard a card from his or her hand, the
// Defending Pokémon is now Paralyzed." The opponent picks a hand card, or declines.
function atkOppDiscardOrCondition(ctx) {
  const { opponent, step } = ctx;
  const target = activeOf(opponent);
  if (!target) return skip(ctx, 'no_opponent_active');
  const hand = opponent.zones.hand || [];
  const discarded = ctx.selection && hand.find((c) => c.instanceId === ctx.selection[0]);
  if (discarded) {
    discardCards(opponent, [discarded], ctx.events);
    return null;
  }
  if (!ctx.selection && hand.length > 0) {
    return ctx.ask({
      player: opponent.playerId,
      prompt: `${attackName(ctx)}: Discard a card from your hand, or your Active Pokémon is now ${step.condition}`,
      options: [...hand, { instanceId: ATTACK_NO, name: `Don't discard (${step.condition})`, type: 'option' }],
      min: 1,
      max: 1,
    });
  }
  return applyConditionToActive(ctx, target, step.condition);
}

// A Special Condition on the opponent's Active that no status branch reads: Crobat BREAK Silent
// Bite ("You may leave your opponent's Active Pokémon Paralyzed"), M Ampharos-EX Exavolt's
// accepted offer.
function atkApplyCondition(ctx) {
  const { opponent, step } = ctx;
  const target = activeOf(opponent);
  if (!target) return skip(ctx, 'no_opponent_active');
  // "The new Active Pokémon is now …": only a Pokémon this attack switched in (compendium 366).
  const switched = ctx.events.some((e) => e.type === 'cardSwitched' && e.playerId === opponent.playerId && e.benchId === target.instanceId);
  if (step.requiresSwitch && !switched) return skip(ctx, 'no_new_active');
  return applyConditionToActive(ctx, target, step.condition);
}

// Gengar Hurl into Darkness: look at the opponent's hand and put up to as many Pokémon found
// there as this Pokémon has `energyType` Energy attached in the Lost Zone.
function atkLostZoneOppHandPokemon(ctx) {
  const { player, opponent, step } = ctx;
  if (!opponent) return skip(ctx, 'no_opponent');
  const hand = opponent.zones.hand || [];
  const pokemon = hand.filter(isPokemon);
  if (ctx.selection) {
    moveToLostZone(ctx, opponent, pickById(pokemon, ctx.selection));
    return null;
  }
  ctx.events.push({ type: 'cardsRevealed', playerId: opponent.playerId, revealedTo: player.playerId, cards: hand.map(revealedCard) });
  const ref = attackerRef(ctx);
  const cap = ref
    ? attachedCards(player, ref.card.instanceId).filter((c) => energyMatches(c, { energyType: step.energyType })).length
    : 0;
  const max = Math.min(cap, pokemon.length);
  if (max === 0) return skip(ctx, 'nothing_to_lost_zone');
  return ctx.ask({
    prompt: `${attackName(ctx)}: Choose up to ${max} Pokémon from your opponent's hand to put in the Lost Zone`,
    options: pokemon,
    min: 0,
    max,
  });
}

// Miracle Powder / Delta Beam: the attacker picks 1 of the printed Special Conditions and it
// lands on the opponent's Active. Option ids are 1-based indexes into `step.options`.
function atkChooseCondition(ctx) {
  const { opponent, step } = ctx;
  const target = activeOf(opponent);
  if (!target) return skip(ctx, 'no_opponent_active');
  const conditions = step.options || [];
  if (ctx.selection) {
    const condition = conditions[Number(ctx.selection[0]) - 1];
    if (!condition) return skip(ctx, 'invalid_condition');
    return applyConditionToActive(ctx, target, condition);
  }
  if (conditions.length === 0) return skip(ctx, 'no_condition');
  return ctx.ask({
    prompt: `${attackName(ctx)}: Choose a Special Condition for your opponent's Active Pokémon`,
    options: conditions.map((name, i) => ({ instanceId: i + 1, name, type: 'option' })),
    min: 1,
    max: 1,
  });
}

// Soul Gem (`side: 'opponent'`): the opponent takes the Prize and picks it when the command ends.
// Decimation GX (`half`): half of the taker's remaining Prize cards, rounded down.
function atkTakePrize(ctx) {
  const { step } = ctx;
  if (!extraEnergySatisfied(ctx, step.requiresExtraEnergy)) return skip(ctx, 'extra_energy_unmet');
  const taker = step.side === 'opponent' ? ctx.opponent : ctx.player;
  if (!taker) return skip(ctx, 'no_opponent');
  const remaining = (taker.zones.prizes || []).length;
  if (remaining === 0) return skip(ctx, 'no_prizes');
  const count = step.half ? Math.floor(remaining / 2) : step.count || 1;
  if (count === 0) return skip(ctx, 'no_prizes');
  if (!taker.flags) taker.flags = {};
  taker.flags.prizesOwed = (taker.flags.prizesOwed || 0) + count;
  ctx.events.push({ type: 'prizeEntitlementGranted', playerId: taker.playerId, count });
  return null;
}

// Garchomp & Giratina-GX GG End-GX / Bewear-GX Big Throw-GX: discarding an opponent's Pokémon
// is not a Knock Out — no `pokemonKnockedOut`, no Prizes; any vacated Active is promoted at the
// command tail and the reducer's win sweep sees a wiped side.
function atkDiscardOppPokemon(ctx) {
  const { opponent, step } = ctx;
  if (!opponent) return skip(ctx, 'no_opponent');
  const extraMet = extraEnergySatisfied(ctx, step.requiresExtraEnergy);
  // Mewtwo & Thanos-GX Decimation GX: half of the Bench (rounded down), only with the extra Energy.
  if (step.half && !extraMet) return skip(ctx, 'extra_energy_unmet');
  const pool =
    step.scope === 'active' ? [activeOf(opponent)].filter(Boolean) : step.scope === 'bench' ? benchRootsOf(opponent) : rootsOf(opponent);
  const count = step.half ? Math.floor(pool.length / 2) : extraMet ? step.alternateCount || step.count || 1 : step.count || 1;
  if (count === 0) return skip(ctx, 'no_opponent_bench');
  const discard = (roots) => {
    for (const root of roots) {
      const ref = findCard(ctx.draft, root.instanceId);
      if (ref?.playerId !== opponent.playerId) continue;
      const wasActive = ref.zoneId === 'active';
      discardCards(opponent, [root, ...attachedCards(opponent, root.instanceId)], ctx.events, {
        reason: 'attack-discard',
      });
      if (wasActive) opponent.promotionPending = true;
    }
    return null;
  };
  if (ctx.selection) return discard(pickById(pool, ctx.selection).slice(0, count));
  if (pool.length === 0) return skip(ctx, 'no_opponent_pokemon');
  if (pool.length <= count) return discard(pool);
  return ctx.ask({
    prompt: `${attackName(ctx)}: Choose ${count} of your opponent's Pokémon to discard`,
    options: pool,
    min: count,
    max: count,
  });
}

// Nihilego-GX Symbiont-GX: top cards of the opponent's deck become their Prizes.
function atkOppDeckToPrizes(ctx) {
  const { opponent, step } = ctx;
  if (!opponent) return skip(ctx, 'no_opponent');
  const deck = opponent.zones.deck || [];
  const count = Math.min(step.count || 1, deck.length);
  if (count === 0) return skip(ctx, 'empty_deck');
  for (const card of deck.splice(0, count)) {
    opponent.zones.prizes.push(card);
    ctx.events.push({
      type: 'cardMoved',
      instanceId: card.instanceId,
      from: 'deck',
      to: 'prizes',
      playerId: opponent.playerId,
    });
  }
  return null;
}

// Naganadel-GX Injection-GX: a chosen card of the opponent's discard becomes one of their
// Prizes, face down.
function atkOppDiscardToPrizes(ctx) {
  const { opponent, step } = ctx;
  if (!opponent) return skip(ctx, 'no_opponent');
  const discard = [...(opponent.zones.discard || [])];
  const move = (cards) => {
    for (const card of cards) {
      removeFromZones(opponent, card);
      card.attachedTo = null;
      opponent.zones.prizes.push(card);
      ctx.events.push({
        type: 'cardMoved',
        instanceId: card.instanceId,
        from: 'discard',
        to: 'prizes',
        playerId: opponent.playerId,
      });
    }
    return null;
  };
  const count = step.count || 1;
  if (ctx.selection) return move(pickById(discard, ctx.selection).slice(0, count));
  if (discard.length === 0) return skip(ctx, 'empty_discard');
  if (discard.length <= count) return move(discard.slice(0, count));
  return ctx.ask({
    prompt: `${attackName(ctx)}: Choose a card from your opponent's discard pile to add to their Prizes`,
    options: discard,
    min: count,
    max: count,
  });
}

// Blacephalon Blazer: one still-face-down Prize of the user's choice turns face up.
function atkOnePrizeFaceUp(ctx, prizes) {
  const { player } = ctx;
  const turnUp = (card) => {
    card.revealed = true;
    ctx.events.push({ type: 'prizesRevealed', playerId: player.playerId, count: 1 });
    return null;
  };
  if (ctx.selection) {
    const card = prizes.find((c) => c.instanceId === ctx.selection[0] && !c.revealed);
    return card ? turnUp(card) : skip(ctx, 'target_not_found');
  }
  const faceDown = prizes.filter((c) => !c.revealed);
  if (faceDown.length === 0) return skip(ctx, 'no_face_down_prizes');
  if (faceDown.length === 1) return turnUp(faceDown[0]);
  return ctx.ask({
    prompt: `${attackName(ctx)}: Choose 1 of your face-down Prize cards to turn face up`,
    // Identity only: Prize cards stay face down.
    options: faceDown.map((c) => ({ instanceId: c.instanceId })),
    min: 1,
    max: 1,
  });
}

// Celesteela-GX Blaster-GX: every Prize card is turned face up for the rest of the game. The
// per-card `revealed` flag is what `view.mjs` exposes, and it survives the flags rebuild.
function atkPrizesFaceUp(ctx) {
  const { player } = ctx;
  const prizes = player.zones.prizes || [];
  if (ctx.step.count === 1) return atkOnePrizeFaceUp(ctx, prizes);
  if (prizes.length === 0) return skip(ctx, 'no_prizes');
  for (const card of prizes) card.revealed = true;
  ctx.events.push({ type: 'prizesRevealed', playerId: player.playerId, count: prizes.length });
  return null;
}

// Celesteela-GX Discovery-GX: count your Prizes, take them, then replace them from the deck.
// "If you don't have that many cards in your deck, this attack does nothing."
function atkPrizeDiscovery(ctx) {
  const { player } = ctx;
  const prizes = player.zones.prizes || [];
  const deck = player.zones.deck || [];
  if (prizes.length === 0 || deck.length < prizes.length) return skip(ctx, 'not_enough_deck');
  const count = prizes.length;
  const taken = [];
  for (const card of prizes.splice(0, prizes.length)) {
    card.attachedTo = null;
    // Face-up Prizes lose that state once they leave the Prize zone (view redaction).
    delete card.revealed;
    player.zones.hand.push(card);
    taken.push({ instanceId: card.instanceId });
    ctx.events.push({
      type: 'cardMoved',
      instanceId: card.instanceId,
      from: 'prizes',
      to: 'hand',
      playerId: player.playerId,
    });
  }
  ctx.events.push({ type: 'prizesTaken', playerId: player.playerId, count, cards: taken });
  player.prizesTaken = (player.prizesTaken || 0) + count;
  for (const card of deck.splice(0, count)) {
    delete card.revealed;
    player.zones.prizes.push(card);
    ctx.events.push({
      type: 'cardMoved',
      instanceId: card.instanceId,
      from: 'deck',
      to: 'prizes',
      playerId: player.playerId,
    });
  }
  return null;
}

// Stakataka GX Assembly Line GX: every Prize card turns face up, the player puts any of them into
// the hand, and the deck's top cards (one per card put) become new face-down Prize cards.
function atkPrizeExchange(ctx) {
  const { player } = ctx;
  const prizes = player.zones.prizes || [];
  const deck = player.zones.deck || [];
  if (!ctx.memo?.picked) {
    if (prizes.length === 0) return skip(ctx, 'no_prizes');
    for (const card of prizes) card.revealed = true;
    ctx.events.push({ type: 'prizesRevealed', playerId: player.playerId, count: prizes.length });
    return ctx.ask({
      prompt: `${attackName(ctx)}: Choose any number of your Prize cards to put into your hand`,
      // Identity only: the cards are face up, so the view shows them.
      options: prizes.map((c) => ({ instanceId: c.instanceId })),
      min: 0,
      max: prizes.length,
      memo: { picked: true },
    });
  }
  const chosen = pickById(prizes, ctx.selection || []);
  for (const card of chosen) {
    prizes.splice(prizes.indexOf(card), 1);
    delete card.revealed;
    player.zones.hand.push(card);
    ctx.events.push({ type: 'cardMoved', instanceId: card.instanceId, from: 'prizes', to: 'hand', playerId: player.playerId });
  }
  for (const card of deck.splice(0, chosen.length)) {
    delete card.revealed;
    prizes.push(card);
    ctx.events.push({ type: 'cardMoved', instanceId: card.instanceId, from: 'deck', to: 'prizes', playerId: player.playerId });
  }
  return null;
}

// Naganadel-GX Stinger-GX: both players shuffle their Prizes into their decks, then take the
// top N of each deck face down as fresh Prizes.
function atkShufflePrizesAndRedraw(ctx) {
  const { player, opponent, step } = ctx;
  const count = step.count || 3;
  for (const owner of [player, opponent].filter(Boolean)) {
    const prizes = owner.zones.prizes || [];
    for (const card of prizes) delete card.revealed;
    owner.zones.deck.push(...prizes.splice(0, prizes.length));
    shuffleOwnDeck(owner, ctx);
    const taken = owner.zones.deck.splice(0, Math.min(count, owner.zones.deck.length));
    for (const card of taken) delete card.revealed;
    owner.zones.prizes.push(...taken);
    ctx.events.push({ type: 'prizesRedrawn', playerId: owner.playerId, count: taken.length });
  }
  return null;
}

// Blacephalon-GX Burst-GX: discard one of your Prizes; an Energy card may be attached instead.
function atkDiscardPrize(ctx) {
  const { player, step } = ctx;
  const prizes = player.zones.prizes || [];
  const targets = rootsOf(player);
  if (ctx.memo?.cardId != null) {
    const card = prizes.find((c) => c.instanceId === ctx.memo.cardId);
    if (!card) return skip(ctx, 'target_not_found');
    const target = targets.find((c) => c.instanceId === ctx.selection?.[0]);
    removeFromZones(player, card);
    delete card.revealed;
    if (target) attachTo(player, card, target, ctx.events);
    else discardCardToPlayerZone(player, card);
    return null;
  }
  const finish = (card) => {
    const attachable = step.attachIfEnergy && isEnergy(card);
    if (attachable && targets.length > 1) {
      // Ask before removing: the card stays in the Prizes until the choice resolves.
      return ctx.ask({
        prompt: `${attackName(ctx)}: Attach the Prize card to which Pokémon?`,
        options: targets,
        min: 1,
        max: 1,
        memo: { cardId: card.instanceId },
      });
    }
    removeFromZones(player, card);
    delete card.revealed;
    if (attachable && targets.length === 1) attachTo(player, card, targets[0], ctx.events);
    else discardCardToPlayerZone(player, card);
    return null;
  };
  if (ctx.selection) {
    const card = prizes.find((c) => c.instanceId === ctx.selection[0]);
    return card ? finish(card) : skip(ctx, 'target_not_found');
  }
  if (prizes.length === 0) return skip(ctx, 'no_prizes');
  return ctx.ask({
    prompt: `${attackName(ctx)}: Choose 1 of your Prize cards to discard`,
    // Identity only: Prize cards stay face down.
    options: prizes.map((c) => ({ instanceId: c.instanceId })),
    min: 1,
    max: 1,
  });
}

// ── devolve / heal ──────────────────────────────────────────────────────────

/** Moves the top evolution card of `root` to its owner's hand or deck. False when not evolved. */
function devolveRoot(ctx, owner, root, to) {
  const top = topCardOf(owner, root);
  if (!top || top === root) return false;
  removeFromZones(owner, top);
  top.attachedTo = null;
  if (to === 'lostZone') {
    if (!owner.zones.lostZone) owner.zones.lostZone = [];
    owner.zones.lostZone.push(top);
  } else (to === 'deck' ? owner.zones.deck : owner.zones.hand).push(top);
  clearConditions(root);
  ctx.events.push({
    type: 'pokemonDevolved',
    playerId: owner.playerId,
    instanceId: top.instanceId,
    targetInstanceId: root.instanceId,
  });
  // Damage stays on the devolved Pokémon; the sweep knocks it out if that is now lethal.
  ctx.events.push({
    type: 'damageCountersPlaced',
    instanceId: root.instanceId,
    victimPlayerId: owner.playerId,
    attackerPlayerId: ctx.playerId,
    damage: root.damage || 0,
  });
  return true;
}

const isLvX = (card) => /lv\.?\s*x$/i.test(String(card?.name || ''));

// Unown Hidden Power: 1 evolved Pokémon of either player, its top card to its owner's hand.
// Technical Machine TS-2 Devoluter: 1 of the opponent's, excluding Pokémon LV.X.
function devolveChosen(ctx, sides = [ctx.player, ctx.opponent]) {
  const candidates = sides.filter(Boolean).flatMap((owner) =>
    rootsOf(owner)
      .filter((root) => {
        const top = topCardOf(owner, root);
        return top !== root && !(ctx.step.excludeLvX && isLvX(top));
      })
      .map((root) => ({ owner, root }))
  );
  const devolve = ({ owner, root }) => {
    devolveRoot(ctx, owner, root, 'hand');
    return null;
  };
  if (ctx.selection) {
    const picked = candidates.find(({ root }) => root.instanceId === ctx.selection[0]);
    return picked ? devolve(picked) : skip(ctx, 'target_not_found');
  }
  if (candidates.length === 0) return skip(ctx, 'no_evolved_pokemon');
  if (candidates.length === 1) return devolve(candidates[0]);
  return ctx.ask({
    prompt: `${attackName(ctx)}: Choose an evolved Pokémon to devolve`,
    options: candidates.map(({ root }) => root),
    min: 1,
    max: 1,
  });
}

// Celebi Prism Star Time Distortion / Porygon-Z Digital Reboot: "Devolve any number of your
// Benched Pokémon as many times as you like. Put each Evolution card removed this way into your
// hand." The player picks Evolution cards; each stack sheds its picked cards from the top down.
function atkDevolveOwnBench(ctx) {
  const { player } = ctx;
  const stacks = benchRootsOf(player).map((root) => ({
    root,
    evolutions: attachedCards(player, root.instanceId).filter((c) => isPokemon(c)),
  }));
  const options = stacks.flatMap((stack) => stack.evolutions);
  if (!ctx.selection) {
    if (options.length === 0) return skip(ctx, 'no_evolved_pokemon');
    return ctx.ask({
      prompt: `${attackName(ctx)}: Choose the Evolution cards to remove from your Benched Pokémon`,
      options,
      min: 0,
      max: options.length,
    });
  }
  const picked = new Set(ctx.selection);
  for (const { root } of stacks) {
    for (let top = topCardOf(player, root); top && top !== root && picked.has(top.instanceId); ) {
      devolveRoot(ctx, player, root, 'hand');
      top = topCardOf(player, root);
    }
  }
  return null;
}

function atkDevolve(ctx) {
  const { opponent, step } = ctx;
  if (!opponent) return skip(ctx, 'no_opponent');
  if (step.scope === 'chooseAny') return devolveChosen(ctx);
  if (step.scope === 'chooseOpponent') return devolveChosen(ctx, [opponent]);
  const roots = step.scope === 'active' ? [activeOf(opponent)].filter(Boolean) : rootsOf(opponent);
  let devolved = 0;
  for (const root of roots) {
    if (devolveRoot(ctx, opponent, root, step.to)) devolved++;
    // Stellar Reign (`toBasic`): keep removing the highest Stage until the Basic is left.
    while (step.toBasic && devolveRoot(ctx, opponent, root, step.to)) devolved++;
  }
  if (devolved === 0) return skip(ctx, 'no_evolved_pokemon');
  if (step.to === 'deck') shuffleOwnDeck(opponent, ctx);
  return null;
}

// Fan Rotom Spin Storm / Unown Hidden Power: the opponent's Active and everything attached go
// to their hand; they promote at the command tail. Without a Benched Pokémon nothing happens
// (Hidden Power prints it; Spin Storm is read the same so the effect never ends the game).
function atkBounceOppActive(ctx) {
  const { opponent } = ctx;
  const active = activeOf(opponent);
  if (!active) return skip(ctx, 'no_opponent_active');
  if (benchRootsOf(opponent).length === 0) return skip(ctx, 'no_opponent_bench');
  for (const card of [active, ...attachedCards(opponent, active.instanceId)]) {
    leavePlay(opponent, card);
    opponent.zones.hand.push(card);
  }
  ctx.events.push({
    type: 'cardMoved',
    instanceId: active.instanceId,
    from: 'active',
    to: 'hand',
    playerId: opponent.playerId,
    reason: 'attack-bounce',
  });
  opponent.promotionPending = true;
  return null;
}

/** Each root and everything attached to it back to its owner's hand, one `cardMoved` per card. */
function bounceRootsToHand(ctx, owner, roots) {
  for (const root of roots) {
    for (const card of [root, ...attachedCards(owner, root.instanceId)]) {
      leavePlay(owner, card);
      owner.zones.hand.push(card);
      ctx.events.push({
        type: 'cardMoved',
        instanceId: card.instanceId,
        from: 'inPlay',
        to: 'hand',
        playerId: owner.playerId,
        reason: 'attack-bounce',
      });
    }
  }
  return null;
}

// Sylveon-GX Plea-GX / Greninja-GX Dark Mist-GX: chosen Benched Pokémon and everything
// attached go back to the opponent's hand.
function atkBounceOppBench(ctx) {
  const { opponent, step } = ctx;
  if (!opponent) return skip(ctx, 'no_opponent');
  const bench = benchRootsOf(opponent);
  const bounce = (roots) => bounceRootsToHand(ctx, opponent, roots);
  if (ctx.selection) return bounce(pickById(bench, ctx.selection).slice(0, step.count || 1));
  if (bench.length === 0) return skip(ctx, 'no_opponent_bench');
  const count = Math.min(step.count || 1, bench.length);
  if (bench.length <= count) return bounce(bench);
  return ctx.ask({
    prompt: `${attackName(ctx)}: Choose ${count} of your opponent's Benched Pokémon`,
    options: bench,
    min: count,
    max: count,
  });
}

// Virizion-GX Breeze Away-GX: any number of your in-play Pokémon back to your hand. A vacated
// Active is settled by the attack phase's `settleVacatedActive`.
function atkBounceOwnInPlay(ctx) {
  const { player, step } = ctx;
  // Pelipper Courier: `scope: 'bench'` takes a Benched Pokémon only.
  const roots = step.scope === 'bench' ? benchRootsOf(player) : rootsOf(player);
  const bounce = (picked) => bounceRootsToHand(ctx, player, picked);
  if (ctx.selection) return bounce(pickById(roots, ctx.selection));
  if (roots.length === 0) return skip(ctx, 'no_pokemon_in_play');
  if (step.count && roots.length <= step.count) return bounce(roots);
  const max = Math.min(step.count || roots.length, roots.length);
  return ctx.ask({
    prompt: step.scope === 'bench'
      ? `${attackName(ctx)}: Choose ${max} of your Benched Pokémon to put into your hand`
      : `${attackName(ctx)}: Choose any number of your Pokémon to return to your hand`,
    options: roots,
    min: step.upTo || step.anyNumber ? 0 : 1,
    max,
  });
}

// Noivern-GX Distort/Sonic Volume, Alolan Golem-GX Heavy Rock-GX, Gengar & Mimikyu-GX Horror
// House-GX, Umbreon & Darkrai-GX Dark Moon-GX: during their next turn the opponent can't play
// the printed kinds from hand. Stored on the player (flags are rebuilt every turn); the array
// is replaced, never mutated, so `cloneGameState` snapshots stay independent.
function atkOppPlayLock(ctx) {
  const { opponent, step } = ctx;
  if (!opponent) return skip(ctx, 'no_opponent');
  const turn = ctx.draft.turn?.number || 1;
  const untilTurn = turn + 1;
  const kinds = step.kinds || ['any'];
  // Replace the array (clone-safe) and drop entries that already expired.
  const live = (opponent.playLocks || []).filter((lock) => (lock.untilTurn || 0) >= turn);
  opponent.playLocks = [...live, { untilTurn, kinds }];
  ctx.events.push({ type: 'playLockApplied', playerId: opponent.playerId, kinds, untilTurn });
  return null;
}

// Glance / Searching Light / Code Check / Eye Opener: show the attacker the card(s) and wait for OK.
// A face-down Prize is picked by position, so the options never name the hidden cards.
function atkLookAt(ctx) {
  const { player, opponent, step } = ctx;
  if (ctx.memo?.seen) return null;
  const side = step.source === 'ownPrize' ? player : opponent;
  if (!side) return skip(ctx, 'no_opponent');
  const show = (cards) => {
    ctx.events.push({ type: 'cardsLookedAt', playerId: ctx.playerId, count: cards.length });
    // The prompt reaches the opponent (view.mjs redacts only the options), so the names ride on
    // the option.
    return ctx.ask({
      prompt: `${attackName(ctx)}: The card${cards.length === 1 ? '' : 's'} you looked at`,
      options: [{ instanceId: ATTACK_YES, name: cards.map((c) => c.name).join(', '), type: 'option' }],
      min: 1,
      max: 1,
      memo: { seen: true },
    });
  };
  if (step.source === 'oppDeckTop') {
    const top = (side.zones.deck || []).slice(0, step.count || 1);
    return top.length > 0 ? show(top) : skip(ctx, 'empty_deck');
  }
  const prizes = side.zones.prizes || [];
  if (prizes.length === 0) return skip(ctx, 'no_prizes');
  if (step.all) return show(prizes);
  if (ctx.memo?.picking) {
    const card = prizes[Number(ctx.selection?.[0]) - 1];
    return card ? show([card]) : null;
  }
  if (prizes.length === 1) return show(prizes);
  return ctx.ask({
    prompt: `${attackName(ctx)}: Choose a face-down Prize card to look at`,
    options: prizes.map((_, i) => ({ instanceId: i + 1, name: `Prize card ${i + 1}`, type: 'option' })),
    min: 1,
    max: 1,
    memo: { picking: true },
  });
}

// Watchog Scrutinize: look at the opponent's top N cards and discard some; the rest stay on top.
function atkOppDeckTopDiscard(ctx) {
  const { opponent, step } = ctx;
  const deck = opponent?.zones?.deck || [];
  const look = step.look || 1;
  // Mega Excadrill ex Undermine: "Look at the bottom 5 cards" (the deck's top is index 0).
  const viewed = step.bottom ? deck.slice(Math.max(0, deck.length - look)) : deck.slice(0, look);
  const discard = Math.min(step.discard || 1, viewed.length);
  if (ctx.selection) {
    discardCards(opponent, pickById(viewed, ctx.selection).slice(0, discard), ctx.events);
    return null;
  }
  if (viewed.length === 0) return skip(ctx, 'empty_deck');
  if (viewed.length <= discard) {
    discardCards(opponent, viewed, ctx.events);
    return null;
  }
  return ctx.ask({
    prompt: `${attackName(ctx)}: Choose ${discard} of your opponent's ${step.bottom ? 'bottom' : 'top'} ${viewed.length} cards to discard`,
    options: viewed,
    min: discard,
    max: discard,
  });
}

// Rockruff Dig It Up: the attacker looks at their own top card and may discard it.
function atkLookTopMayDiscard(ctx) {
  const { player } = ctx;
  const top = player.zones.deck?.[0];
  if (ctx.memo?.offered) {
    if (ctx.selection?.[0] === ATTACK_YES && top && top.instanceId === ctx.memo.cardId) {
      discardCards(player, [top], ctx.events);
    }
    return null;
  }
  if (!top) return skip(ctx, 'empty_deck');
  ctx.events.push({ type: 'cardsLookedAt', playerId: ctx.playerId, count: 1 });
  return ctx.ask({
    prompt: `${attackName(ctx)}: Discard the top card of your deck?`,
    options: [
      { instanceId: ATTACK_YES, name: `Yes (${top.name})`, type: 'option' },
      { instanceId: ATTACK_NO, name: `No (${top.name})`, type: 'option' },
    ],
    min: 1,
    max: 1,
    memo: { offered: true, cardId: top.instanceId },
  });
}

// Tapu Lele Magical Swap: one damage counter at a time from one of the opponent's Pokémon to
// another of theirs, until the player picks Done.
function atkMoveOppCountersAnyWay(ctx) {
  const { opponent } = ctx;
  if (!opponent) return skip(ctx, 'no_opponent');
  const roots = rootsOf(opponent);
  if (ctx.memo?.fromId != null) {
    const from = roots.find((c) => c.instanceId === ctx.memo.fromId);
    const to = roots.find((c) => c.instanceId === ctx.selection?.[0] && c.instanceId !== ctx.memo.fromId);
    if (from && to && (from.damage || 0) >= 10) {
      from.damage -= 10;
      to.damage = (to.damage || 0) + 10;
      ctx.events.push({ type: 'damageUpdated', instanceId: from.instanceId, damage: from.damage });
      ctx.events.push({ type: 'damageUpdated', instanceId: to.instanceId, damage: to.damage });
    }
    return askCounterSource({ ...ctx, selection: null, memo: { moving: true } }, roots);
  }
  if (ctx.memo?.moving && ctx.selection) {
    if (ctx.selection[0] === ATTACK_NO) return null;
    const from = roots.find((c) => c.instanceId === ctx.selection[0]);
    if (!from) return null;
    return ctx.ask({
      prompt: `${attackName(ctx)}: Move a damage counter from ${shownPokemon(ctx, from)} to which Pokémon?`,
      options: roots.filter((c) => c !== from),
      min: 1,
      max: 1,
      memo: { fromId: from.instanceId },
    });
  }
  if (roots.length < 2 || !roots.some((c) => (c.damage || 0) >= 10)) return skip(ctx, 'no_damage_counters');
  return askCounterSource(ctx, roots);
}

function askCounterSource(ctx, roots) {
  const sources = roots.filter((c) => (c.damage || 0) >= 10);
  if (sources.length === 0 || roots.length < 2) return null;
  return ctx.ask({
    prompt: `${attackName(ctx)}: Choose a Pokémon to move a damage counter from, or Done`,
    options: [...sources, { instanceId: ATTACK_NO, name: 'Done', type: 'option' }],
    min: 1,
    max: 1,
    memo: { moving: true },
  });
}

// Cinccino Amazing Plea: the attacker picks the cards, then the opponent answers. "Yes" puts them
// into the hand; "No" is recorded for the damage parser ("If no, this attack does 80 damage").
function atkPleaRecover(ctx) {
  const { player, opponent, step } = ctx;
  const discard = (player.zones.discard || []).filter((c) => canLeaveDiscardTo(c, 'hand'));
  if (ctx.memo?.cardIds) {
    const yes = ctx.selection?.[0] === ATTACK_YES;
    ctx.draft.attackPleaRefused = !yes;
    if (yes) {
      for (const id of ctx.memo.cardIds) {
        const card = discard.find((c) => c.instanceId === id);
        if (card) moveToZone(player, card, 'hand', 'discard', ctx.events);
      }
    }
    ctx.events.push({ type: 'attackPleaAnswered', playerId: opponent?.playerId, accepted: yes });
    return null;
  }
  const count = Math.min(step.count || 1, discard.length);
  const ask = (cardIds) =>
    ctx.ask({
      player: opponent?.playerId,
      prompt: `${attackName(ctx)}: May your opponent put ${cardIds.map((id) => discard.find((c) => c.instanceId === id)?.name).join(' and ')} into their hand? (No: the attack does its damage)`,
      options: [
        { instanceId: ATTACK_YES, name: 'Yes', type: 'option' },
        { instanceId: ATTACK_NO, name: 'No', type: 'option' },
      ],
      min: 1,
      max: 1,
      memo: { cardIds },
    });
  if (ctx.selection) return ask(pickById(discard, ctx.selection).slice(0, count).map((c) => c.instanceId));
  if (count === 0 || !opponent) {
    ctx.draft.attackPleaRefused = true;
    return null;
  }
  return ctx.ask({
    prompt: `${attackName(ctx)}: Choose ${count} card${count === 1 ? '' : 's'} from your discard pile`,
    options: discard,
    min: count,
    max: count,
  });
}

// Skarmory Metallic Sound: every Special Energy attached to any Pokémon, both players'.
function atkDiscardAllSpecialEnergy(ctx) {
  let discarded = 0;
  for (const side of [ctx.player, ctx.opponent].filter(Boolean)) {
    const special = rootsOf(side)
      .flatMap((root) => attachedCards(side, root.instanceId))
      .filter((c) => energyMatches(c, { special: true }));
    const removable = side === ctx.opponent ? removableEnergy(ctx, side, special) : special;
    discardCards(side, removable, ctx.events);
    discarded += removable.length;
  }
  return discarded > 0 ? null : skip(ctx, 'nothing_to_discard');
}

// Darkrai-GX Restoration / Giratina Distortion Door: the Ability's card goes from the discard
// pile onto the Bench.
function atkSourceFromDiscardToBench(ctx) {
  const { player } = ctx;
  const card = (player.zones.discard || []).find((c) => c.instanceId === ctx.sourceCard?.instanceId);
  if (!card) return skip(ctx, 'source_not_in_discard');
  if (benchSpace(player, ctx.draft) === 0) return skip(ctx, 'bench_full');
  putOnBench(player, [card], 'discard', ctx.events);
  card.enteredPlayTurn = ctx.draft.turn?.number ?? null;
  return null;
}

// Trumbeak Mountain Pass: the attacker sees the opponent's top card; this card goes to the Lost
// Zone, and so may that card when it is a Supporter.
function atkLostZoneSourceAndOppTopSupporter(ctx) {
  const { player, opponent } = ctx;
  const top = opponent?.zones?.deck?.[0] || null;
  if (ctx.memo?.offered) {
    if (ctx.selection?.[0] === ATTACK_YES && top && opponent.zones.deck[0] === top) {
      moveToZone(opponent, top, 'lostZone', 'deck', ctx.events);
    }
    return null;
  }
  const self = (player.zones.hand || []).find((c) => c.instanceId === ctx.sourceCard?.instanceId);
  if (self) moveToZone(player, self, 'lostZone', 'hand', ctx.events);
  if (!top) return skip(ctx, 'empty_deck');
  ctx.events.push({ type: 'cardsLookedAt', playerId: ctx.playerId, count: 1 });
  const supporter = matchesSearch(top, 'Supporter');
  return ctx.ask({
    prompt: `${attackName(ctx)}: Put the top card of your opponent's deck in the Lost Zone?`,
    options: supporter
      ? [
          { instanceId: ATTACK_YES, name: `Yes (${top.name})`, type: 'option' },
          { instanceId: ATTACK_NO, name: `No (${top.name})`, type: 'option' },
        ]
      : [{ instanceId: ATTACK_NO, name: `${top.name} (not a Supporter)`, type: 'option' }],
    min: 1,
    max: 1,
    memo: { offered: true },
  });
}

// Wishiwashi Cowardice: discard everything attached to this Pokémon and return it to the hand.
function atkReturnSelfToHand(ctx) {
  const { player } = ctx;
  const ref = attackerRef(ctx);
  if (!ref) return skip(ctx, 'source_not_in_play');
  const root = ref.card;
  const attached = attachedCards(player, root.instanceId);
  discardCards(player, attached.filter((c) => !isPokemon(c)), ctx.events);
  for (const card of [...attached.filter(isPokemon), root]) {
    removeFromZones(player, card);
    card.attachedTo = null;
    card.damage = 0;
    clearConditions(card);
    clearAttackMarkers(card);
    player.zones.hand.push(card);
    ctx.events.push({ type: 'cardMoved', instanceId: card.instanceId, from: ref.zoneId, to: 'hand', playerId: player.playerId });
  }
  if (ref.zoneId === 'active') player.promotionPending = true;
  return null;
}

/** Puts `card` (from the hand) onto `root` as its evolution. */
function evolveFromHand(ctx, card, root) {
  const { player } = ctx;
  attachTo(player, card, root, ctx.events);
  watchStacks(ctx.draft);
  const turnNumber = ctx.draft?.turn?.number;
  if (turnNumber != null) {
    card.enteredPlayTurn = turnNumber;
    root.lastEvolvedTurn = turnNumber;
  }
  resetOnEvolve(root, { stadium: ctx.draft?.stadium?.card || ctx.draft?.stadium });
  player.flags = player.flags || {};
  player.flags.evolved = { ...(player.flags.evolved || {}), [root.instanceId]: true };
  ctx.events.push({ type: 'pokemonEvolved', playerId: player.playerId, instanceId: card.instanceId, targetInstanceId: root.instanceId });
  // Forest of Vitality, Po Town and other Stadium evolve hooks run once the attack has resolved.
  queueStadiumEvolve(ctx.draft, { hostInstanceId: root.instanceId, playerId: player.playerId, evolvingInstanceId: card.instanceId, fromHand: true });
}

// Ditto Prism Star Almighty Evolution: any Stage 1 card from the hand onto this Pokémon.
function evolveSelfFromHand(ctx) {
  const { player, step } = ctx;
  const ref = attackerRef(ctx);
  if (!ref) return skip(ctx, 'source_not_in_play');
  const wanted = String(step.stage || 'Stage 1').toLowerCase().replace(/\s+/g, '');
  const cards = (player.zones.hand || []).filter(
    (c) => isPokemon(c) && String(c.stage || '').toLowerCase().replace(/\s+/g, '') === wanted
  );
  if (ctx.selection) {
    const card = cards.find((c) => c.instanceId === ctx.selection[0]);
    if (card) evolveFromHand(ctx, card, ref.card);
    return null;
  }
  if (cards.length === 0) return skip(ctx, 'no_evolution_in_hand');
  return ctx.ask({ prompt: `${attackName(ctx)}: Choose a ${step.stage} card to evolve this Pokémon into`, options: cards, min: 1, max: 1 });
}

// Meganium Quick-Ripening Herb: a Stage 2 from the hand onto 1 of your Basic Pokémon it evolves
// from (Rare Candy's line check); usable on the first turn and on a Pokémon put into play this turn.
function abilityStage2OntoBasic(ctx) {
  const { player } = ctx;
  const options = rareCandyOptions(player, ownedCards(player), null);
  const basics = [...new Map(options.flatMap((o) => o.basics).map((b) => [b.instanceId, b])).values()];
  if (ctx.memo?.basicId != null) {
    const basic = basics.find((b) => b.instanceId === ctx.memo.basicId);
    const card = options.find((o) => o.stage2.instanceId === ctx.selection?.[0] && o.basics.includes(basic))?.stage2;
    if (basic && card) evolveFromHand(ctx, card, basic);
    return null;
  }
  if (ctx.selection) {
    const basic = basics.find((b) => b.instanceId === ctx.selection[0]);
    if (!basic) return null;
    const stage2s = options.filter((o) => o.basics.includes(basic)).map((o) => o.stage2);
    if (stage2s.length === 1) {
      evolveFromHand(ctx, stage2s[0], basic);
      return null;
    }
    return ctx.ask({ prompt: `${attackName(ctx)}: Choose the Stage 2 card`, options: stage2s, min: 1, max: 1, memo: { basicId: basic.instanceId } });
  }
  if (basics.length === 0) return skip(ctx, 'no_stage2_for_basic');
  return ctx.ask({ prompt: `${attackName(ctx)}: Choose 1 of your Basic Pokémon to evolve`, options: basics, min: 1, max: 1 });
}

// Typhlosion Blazing Energy: every Energy attached to this player's Pokémon provides the printed
// type until the turn ends (reduce/shared.mjs energyProvisionContext reads the flag).
function abilityEnergyTypeThisTurn(ctx) {
  const { player, step } = ctx;
  const word = ENERGY_LETTER_WORDS[step.energyType];
  const allEnergyType = word ? word[0].toUpperCase() + word.slice(1) : null;
  player.flags = { ...(player.flags || {}), allEnergyType, allEnergyTypeTurn: ctx.draft.turn?.number ?? null };
  ctx.events.push({ type: 'energyTypeOverride', playerId: player.playerId, energyType: player.flags.allEnergyType });
  return null;
}

// Plusle Draw for Everybody: a card for each Benched Pokémon, both players' (`sides: 'both'`).
function atkDrawPerBench(ctx) {
  const sides = ctx.step.sides === 'both' ? [ctx.player, ctx.opponent] : [ctx.player];
  const count = sides.filter(Boolean).reduce((sum, side) => sum + benchRootsOf(side).length, 0);
  if (count === 0) return skip(ctx, 'no_bench_pokemon');
  drawCards(ctx.player, count, ctx.events);
  return null;
}

// Mega Dragonite ex Dragon Rush: one card per Pokémon of the printed type among your Active and Benched.
function atkDrawPerInPlay(ctx) {
  const { player, step } = ctx;
  const zones = [...(player.zones.active || []), ...(player.zones.bench || [])];
  const count = zones
    .filter((card) => isRoot(card) && isPokemon(card))
    .map((root) => evolvedView(zones, root))
    .filter((view) => !step.energyType || energyTypeMatches(view, step.energyType)).length;
  // "for every 2 {N} Pokémon" (customhb Mega Dragonite ex Dragon Rush): whole groups only.
  const cards = Math.floor(count / (step.per || 1));
  if (cards === 0) return skip(ctx, 'no_matching_pokemon');
  drawCards(player, cards, ctx.events);
  return null;
}

// Dragonair Dragon's Wish: any number of Energy from the hand during this player's next turn.
function atkUnlimitedAttachNextTurn(ctx) {
  const turn = ctx.draft.turn?.number || 1;
  ctx.player.handAttachUnlimitedTurn = turn + 2;
  ctx.events.push({ type: 'attachLimitLifted', playerId: ctx.player.playerId, turn: turn + 2 });
  return null;
}

// Cobalion-GX Iron Rule-GX: "their Pokémon can't attack" on their next turn, including
// Pokémon that come into play then, so the lock lives on the player.
function atkOppAttackLock(ctx) {
  const { opponent } = ctx;
  if (!opponent) return skip(ctx, 'no_opponent');
  const untilTurn = (ctx.draft.turn?.number || 1) + 1;
  opponent.attackLockUntilTurn = untilTurn;
  ctx.events.push({ type: 'attackLockApplied', playerId: opponent.playerId, untilTurn });
  return null;
}

// Origin Forme Dialga ex Temporal Freeze: "Neither player can attack or retreat during their next
// turn. Trainer cards and Abilities can't affect either Active Pokémon." The opponent's next turn
// is N+1 and the attacker's is N+2; the Trainer/Ability shield holds through both (effectFreezeUntilTurn,
// read by trainer-steps.mjs freezeShields).
function atkFreezeBoth(ctx) {
  const { player, opponent } = ctx;
  if (!opponent) return skip(ctx, 'no_opponent');
  const turn = ctx.draft.turn?.number || 1;
  const stamp = (side, lockUntil) => {
    side.attackLockUntilTurn = Math.max(side.attackLockUntilTurn || 0, lockUntil);
    side.retreatLockUntilTurn = Math.max(side.retreatLockUntilTurn || 0, lockUntil);
    side.effectFreezeUntilTurn = Math.max(side.effectFreezeUntilTurn || 0, turn + 2);
  };
  stamp(opponent, turn + 1);
  stamp(player, turn + 2);
  ctx.events.push({ type: 'freezeApplied', playerId: player.playerId, untilTurn: turn + 2 });
  return null;
}

// Giratina ex Shadow Force (customhb): "At the end of your opponent's next turn, their Active
// Pokémon takes 150 damage." Lives on the opponent, not a card: whichever Pokémon is Active then
// takes it (turn.mjs applyDeferredActiveDamage). Yveltal-GX Doom Count GX: the same, a Knock Out two turns on.
function atkDeferredActiveDamage(ctx) {
  const { opponent, player } = ctx;
  if (!opponent) return skip(ctx, 'no_opponent');
  const atTurn = (ctx.draft.turn?.number || 1) + (ctx.step.turns || 1);
  const knockOut = ctx.step.knockOut === true;
  opponent.deferredActiveDamage = [
    ...(opponent.deferredActiveDamage || []),
    { atTurn, amount: ctx.step.amount || 0, sourceAttack: attackName(ctx), sourcePlayerId: player.playerId, ...(knockOut ? { knockOut } : {}) },
  ];
  ctx.events.push({ type: 'deferredDamageScheduled', playerId: opponent.playerId, atTurn, amount: ctx.step.amount || 0, ...(knockOut ? { knockOut } : {}) });
  return null;
}

// Jirachi Wish (custom set): "At the end of your next turn, heal 100 damage from your Active
// Pokémon." Lives on the attacker, not a card: whichever Pokémon is Active then is healed
// (turn.mjs applyDeferredActiveHeal).
function atkDeferredActiveHeal(ctx) {
  const { player } = ctx;
  const atTurn = (ctx.draft.turn?.number || 1) + 2;
  player.deferredActiveHeal = [
    ...(player.deferredActiveHeal || []),
    { atTurn, amount: ctx.step.amount, sourceAttack: attackName(ctx) },
  ];
  ctx.events.push({ type: 'deferredHealScheduled', playerId: player.playerId, atTurn, amount: ctx.step.amount });
  return null;
}

// Garchomp Outrage (customhb-041): "During your next turn, … you must use Outrage before you end your
// turn." The mark sits on this Pokémon while it stays Active (legality.mjs mustUseAttackBlockReason).
function atkMustUseNextTurn(ctx) {
  const ref = attackerRef(ctx);
  if (!ref) return skip(ctx, 'no_attacker');
  const name = String(ctx.step.attackName || attackName(ctx)).trim().toLowerCase();
  ref.card.mustUseAttack = {
    name,
    untilTurn: (ctx.draft.turn?.number || 1) + 2,
    activeSince: ref.card.movedToActiveTurn ?? 0,
  };
  ctx.events.push({ type: 'mustUseAttackScheduled', playerId: ctx.player.playerId, instanceId: ref.card.instanceId, attackName: name });
  return null;
}

// Garchomp Outrage: "At the end of your next turn, this Pokémon is now Confused." Lives on this Pokémon
// and lands only if it is still Active then (turn.mjs applyDeferredSelfConditions).
function atkDeferredSelfCondition(ctx) {
  const { player, step } = ctx;
  const ref = attackerRef(ctx);
  if (!ref) return skip(ctx, 'no_attacker');
  const atTurn = (ctx.draft.turn?.number || 1) + 2;
  ref.card.deferredConditions = [
    ...(ref.card.deferredConditions || []),
    { atTurn, condition: step.condition, activeSince: ref.card.movedToActiveTurn ?? 0, sourceAttack: attackName(ctx) },
  ];
  ctx.events.push({
    type: 'deferredConditionScheduled',
    playerId: player.playerId,
    instanceId: ref.card.instanceId,
    atTurn,
    condition: step.condition,
  });
  return null;
}

// Dialga-GX Timeless-GX / Togepi & Cleffa & Igglybuff-GX Supreme Puff-GX: the attack tail
// consumes `flags.extraTurn` and advances the turn to the same player without a checkup.
function atkTakeAnotherTurn(ctx) {
  if (!ctx.player.flags) ctx.player.flags = {};
  ctx.player.flags.extraTurn = true;
  ctx.events.push({ type: 'extraTurnGranted', playerId: ctx.player.playerId });
  return null;
}

// Supreme Puff-GX's extra-Energy clause: the opponent's whole Bench returns to their deck.
function atkShuffleOppAllBench(ctx) {
  const { opponent, step } = ctx;
  if (!opponent) return skip(ctx, 'no_opponent');
  if (!extraEnergySatisfied(ctx, step.requiresExtraEnergy)) return skip(ctx, 'extra_energy_unmet');
  const bench = benchRootsOf(opponent);
  if (bench.length === 0) return skip(ctx, 'no_opponent_bench');
  for (const root of bench) shuffleStackIntoDeck(ctx, opponent, root, 'bench');
  return null;
}

function drawPlayerTo(player, target, ctx) {
  const need = Math.max(0, target - (player.zones.hand || []).length);
  if (need === 0) return;
  if ((player.zones.deck || []).length === 0) return;
  drawCards(player, need, ctx.events);
}

// Horror House-GX: each player draws up to the printed hand size.
function atkBothDrawUntil(ctx) {
  const { player, opponent, step } = ctx;
  if (!extraEnergySatisfied(ctx, step.requiresExtraEnergy)) return skip(ctx, 'extra_energy_unmet');
  const target = step.count || 7;
  drawPlayerTo(player, target, ctx);
  if (opponent) drawPlayerTo(opponent, target, ctx);
  return null;
}

// Damage a heal step removes: `all`, `amount` (damage, older steps) or `count` counters.
function healLimit(step) {
  if (step.all) return Infinity;
  if (step.amount != null) return step.amount;
  return (step.count || 0) * 10;
}

/** Heals one Pokémon (and cures it for `cure`); returns whether anything changed. */
function healPokemon(ctx, card, limit, { cure = false } = {}) {
  let changed = false;
  const damage = card.damage || 0;
  // Lunala-GX Moongeist Beam: a heal-locked Pokémon keeps its damage (a cure still happens).
  const locked = healLocked(card, ctx.draft.turn?.number || 1) || healBlockedByAbility(ctx.draft, card);
  const healed = locked ? 0 : Math.min(damage, limit);
  if (healed > 0) {
    card.damage = damage - healed;
    ctx.events.push({ type: 'damageUpdated', instanceId: card.instanceId, damage: card.damage, healed });
    changed = true;
  }
  if (cure && hasAnyCondition(card) && clearConditionsWithEvent(ctx, card)) changed = true;
  return changed;
}

// The printed filter on "each of your … Pokémon" / "1 of your … Pokémon".
function healFilterMatches(owner, root, step) {
  const top = topCardOf(owner, root) || root;
  if (step.basicOnly && !isBasicPokemon(top)) return false;
  if (step.pokemonType && !pokemonHasType(top, step.pokemonType)) return false;
  if (step.hasEnergy) {
    const types = step.energyTypes || [step.energyType];
    const energy = attachedCards(owner, root.instanceId).filter((c) =>
      types.some((energyType) => energyMatches(c, { energyType }))
    );
    if (energy.length === 0) return false;
  }
  return true;
}

function atkHealEach(ctx) {
  const { player, step } = ctx;
  if (stadiumBlocksHealing(ctx.draft.stadium)) return skip(ctx, 'healing_blocked');
  const owners = step.side === 'both' ? [player, ctx.opponent] : [player];
  let healedAny = false;
  for (const owner of owners) {
    const roots = step.scope === 'bench' ? benchRootsOf(owner) : rootsOf(owner);
    for (const card of roots) {
      if (!healFilterMatches(owner, card, step)) continue;
      if (healPokemon(ctx, card, healLimit(step))) healedAny = true;
    }
  }
  return healedAny ? null : skip(ctx, 'nothing_to_heal');
}

// "Remove N damage counters from this Pokémon / 1 of your Pokémon / your opponent's Active
// Pokémon" and the heads-counted forms (design 036 A6). A chosen target is offered only
// among damaged Pokémon; `distribute` heals one counter per pick until the count is spent.
function atkHealCounted(ctx) {
  const { player, opponent, step } = ctx;
  if (step.cureSelfInstead) {
    const self = attackerRef(ctx)?.card;
    if (self && hasAnyCondition(self)) return atkCureSelf(ctx);
  }
  if (stadiumBlocksHealing(ctx.draft.stadium)) return skip(ctx, 'healing_blocked');
  // Ludicolo Healing Steps: "If you do, remove that many damage counters from Ludicolo."
  const limit =
    step.countFrom === 'handDiscarded'
      ? ctx.events
          .filter((e) => e.type === 'cardsDiscarded' && e.handCost && e.playerId === player.playerId)
          .reduce((sum, e) => sum + e.cards.length, 0) * 10
      : healLimit(step);

  if (step.target === 'self' || step.target === 'opponentActive' || step.target === 'bothActive') {
    const targets = {
      self: [attackerRef(ctx)?.card],
      opponentActive: [activeOf(opponent)],
      bothActive: [activeOf(player), activeOf(opponent)],
    }[step.target].filter(Boolean);
    if (targets.length === 0) return skip(ctx, 'no_target');
    let changed = false;
    for (const card of targets) {
      if (healPokemon(ctx, card, limit, { cure: step.cure })) changed = true;
    }
    return changed ? null : skip(ctx, 'nothing_to_heal');
  }

  // `distribute` repeats one-counter picks; `targets` (default 1) picks distinct Pokémon.
  const distribute = step.target === 'distribute';
  const healedIds = ctx.memo?.healedIds || [];
  const damaged = (step.scope === 'bench' ? benchRootsOf(player) : rootsOf(player)).filter(
    (root) =>
      (root.damage || 0) > 0 &&
      healFilterMatches(player, root, step) &&
      (distribute || !healedIds.includes(root.instanceId))
  );
  const left = ctx.memo?.left ?? (distribute ? step.count || 0 : step.targets || 1);
  const perPick = distribute ? 10 : limit;
  const started = ctx.memo?.left != null;

  if (ctx.selection) {
    const picked = damaged.find((root) => root.instanceId === ctx.selection[0]);
    if (!picked) return skip(ctx, 'target_not_found');
    healPokemon(ctx, picked, perPick);
    if (left - 1 <= 0) return null;
    return atkHealCounted({
      ...ctx,
      selection: null,
      memo: { left: left - 1, healedIds: [...healedIds, picked.instanceId] },
    });
  }
  if (left <= 0 || damaged.length === 0) return started ? null : skip(ctx, 'nothing_to_heal');
  // No choice left: every remaining damaged Pokémon gets healed.
  if (!distribute && damaged.length <= left) {
    for (const root of damaged) healPokemon(ctx, root, perPick);
    return null;
  }
  return ctx.ask({
    prompt: distribute
      ? `${attackName(ctx)}: Choose a Pokémon to remove 1 damage counter from (${left} left)`
      : `${attackName(ctx)}: Choose 1 of your Pokémon to heal`,
    options: damaged,
    min: 1,
    max: 1,
    memo: { left, healedIds },
  });
}

const whatOf = (step) => energyLabel(step);

// Paldean Tauros Upthrusting Horns: "You may put 2 Energy … into their hand" is no discard.
// An optional discard is only offered while the opponent has a matching Energy to lose (Primordial Sea).
function askOnlyWithOppEnergy(handler) {
  return (ctx) => {
    const { opponent, step } = ctx;
    if (!step.optional || ctx.memo || ctx.selection || !opponent) return handler(ctx);
    const available = opponentRootsInScope(opponent, step.scope)
      .flatMap((root) => attachedCards(opponent, root.instanceId))
      .some((c) => energyMatches(c, step) && removableEnergy(ctx, opponent, [c]).length > 0);
    return available ? handler(ctx) : skip(ctx, 'nothing_to_discard');
  };
}

function oppEnergyOffer(step) {
  if (!step.toHand) return `Discard ${whatOf(step)} from your opponent's ${step.scope === 'active' ? 'Active ' : ''}Pokémon`;
  const count = Number.isInteger(step.count) && step.count > 1 ? `${step.count} ` : '';
  const where = step.scope === 'active' ? 'Active Pokémon' : 'Pokémon';
  return `Put ${count}${whatOf(step)} attached to your opponent's ${where} into their hand`;
}

// "except any Simisage" arrives as SELF_NAME; the name is the attacker's at attack time.
function resolveSelfName(marker, ctx) {
  if (marker.filter?.exceptName !== SELF_NAME) return marker;
  const root = attackerRef(ctx)?.card;
  const name = String((root && topCardOf(ctx.player, root))?.name || '').toLowerCase();
  return { ...marker, filter: { ...marker.filter, exceptName: name } };
}

// Timed effect for a later turn (design 031): marks the attacker or the opponent's Active.
// Alcremie ex Bakery Bunker: reduce/attack-damage.mjs damageBenchedPokemon reads the window
// (the Transparent Walls shield: no attack damage to the owner's Benched Pokémon until this turn).
function atkBenchShield(ctx) {
  const untilTurn = (ctx.draft.turn?.number || 1) + 1;
  ctx.player.benchAttackShieldUntilTurn = Math.max(ctx.player.benchAttackShieldUntilTurn || 0, untilTurn);
  ctx.events.push({ type: 'benchAttackShield', playerId: ctx.player.playerId, untilTurn });
  return null;
}

// Aerodactyl VSTAR Ancient Star: "Until this Pokémon leaves play, it gains an Ability that has the
// effect '…'". The root keeps the grant (pokemon-in-play.mjs evolvedView shows it; state.mjs clears
// it once the Pokémon is out of play); the quoted text names the Pokémon as "this Pokémon".
function atkGrantAbility(ctx) {
  const root = attackerRef(ctx)?.card;
  if (!root) return skip(ctx, 'no_attacker');
  const name = attackName(ctx);
  const own = shownPokemon(ctx, root).toLowerCase();
  const lowered = String(ctx.step.text).replace(/\bthis pokémon\b/g, own);
  const text = lowered.charAt(0).toUpperCase() + lowered.slice(1);
  const kept = (root.grantedAbilities || []).filter((a) => a.name !== name);
  root.grantedAbilities = [...kept, { type: 'Ability', name, text, effect: text }];
  ctx.events.push({ type: 'abilityGranted', playerId: ctx.player.playerId, instanceId: root.instanceId, name });
  return null;
}

function atkAddMarker(ctx) {
  const { step } = ctx;
  if (!extraEnergySatisfied(ctx, step.requiresExtraEnergy)) return skip(ctx, 'extra_energy_unmet');
  const owner = step.target === 'opponentActive' ? ctx.opponent : ctx.player;
  // Entei Protective Flame: every one of the attacker's Benched Pokémon.
  if (step.target === 'ownBench') {
    const bench = benchRootsOf(ctx.player);
    if (bench.length === 0) return skip(ctx, 'no_marker_target');
    for (const root of bench) markCard(ctx, step, owner, root);
    return null;
  }
  const card =
    step.target === 'opponentActive' ? activeOf(ctx.opponent) : attackerRef(ctx)?.card;
  if (!card) return skip(ctx, 'no_marker_target');
  if (step.defenderMaxHpAtMost != null && maxHp(ctx, owner, card) > step.defenderMaxHpAtMost) {
    return skip(ctx, 'condition_unmet');
  }
  markCard(ctx, step, owner, card);
  return null;
}

// A presence-scoped marker remembers the attacker (and its top card) that set it.
function stampSource(marker, ctx) {
  if (!marker.whileSourceActive) return marker;
  const { whileSourceActive, ...rest } = marker;
  const root = attackerRef(ctx)?.card;
  if (!root) return rest;
  return { ...rest, sourceId: root.instanceId, sourceTopId: topCardOf(ctx.player, root)?.instanceId ?? root.instanceId };
}

// "As long as this Pokémon remains in the Active Spot … This effect doesn't stack": the same
// attack's presence marker is set once, however often the attack is used.
const hasPresenceMarker = (card, kind, sourceAttack, untilTurn) =>
  (card.attackMarkers || []).some(
    (m) => m.whileActive && m.kind === kind && m.sourceAttack === sourceAttack && m.untilTurn === untilTurn
  );

function markCard(ctx, step, owner, card) {
  const turn = ctx.draft.turn?.number || 1;
  const presence = step.window === 'whileActive' && step.presence === true;
  for (const marker of [step.marker, ...(step.alsoMarkers || [])]) {
    const untilTurn = markerUntilTurn(step.window, turn);
    if (presence && hasPresenceMarker(card, marker.kind, attackName(ctx), untilTurn)) continue;
    addAttackMarker(card, {
      ...stampSource(resolveSelfName(marker, ctx), ctx),
      untilTurn,
      fromTurn: markerFromTurn(step.window, turn),
      // A presence marker follows the Pokémon through an evolution in place (it stays Active).
      ...(presence ? { whileActive: true } : { topId: topCardOf(owner, card)?.instanceId ?? card.instanceId }),
      sourceAttack: attackName(ctx),
    });
    ctx.events.push({
      type: 'attackMarkerAdded',
      kind: marker.kind,
      instanceId: card.instanceId,
      playerId: owner.playerId,
    });
  }
  return null;
}

// The marker a chained discard earns ("If you do, during your opponent's next turn, …").
function addChainedMarker(ctx) {
  if (!ctx.step.then) return null;
  return atkAddMarker({ ...ctx, step: { ...ctx.step.then, attackName: ctx.step.attackName } });
}

// Iron Treads ex Iron-Clad Roll: "you may discard all Future Booster Energy Capsules from
// this Pokémon. If you do, …". No matching Tool, or a declined discard, earns no marker.
function atkDiscardSelfTool(ctx) {
  const { player, step } = ctx;
  const ref = attackerRef(ctx);
  const wanted = String(step.toolName || '').toLowerCase();
  const tools = ref
    ? attachedCards(player, ref.card.instanceId).filter(
        (c) => isToolCard(c) && [wanted, `${wanted}s`].includes(String(c.name || '').toLowerCase())
      )
    : [];
  if (tools.length === 0) return skip(ctx, 'no_matching_tool');
  if (step.optional && !ctx.selection) {
    return ctx.ask({
      prompt: `${attackName(ctx)}: Discard ${tools.map((c) => c.name).join(', ')} from ${shownPokemon(ctx, ref.card)}?`,
      options: yesNoOptions(),
      min: 1,
      max: 1,
    });
  }
  if (step.optional && ctx.selection[0] !== ATTACK_YES) return skip(ctx, 'declined');
  discardCards(player, tools, ctx.events);
  return addChainedMarker(ctx);
}

// customhb Dondozo ex Swallow Whole: "discard all Energy and Pokémon Tool cards attached to this Pokémon".
function atkDiscardSelfAttached(ctx) {
  const ref = attackerRef(ctx);
  const cards = ref ? attachedCards(ctx.player, ref.card.instanceId).filter((c) => isEnergy(c) || isToolCard(c)) : [];
  if (cards.length === 0) return skip(ctx, 'nothing_to_discard');
  discardCards(ctx.player, cards, ctx.events);
  return null;
}

// Flygon Desert Geyser: discard the opponent's Stadium; the marker needs that discard.
function atkDiscardStadium(ctx) {
  const stadium = ctx.draft.stadium;
  if (!stadium) return skip(ctx, 'no_stadium');
  const ownerId = stadium.ownerId || stadium.playerId || null;
  if (ctx.step.owner === 'opponent' && ownerId !== ctx.opponent?.playerId) return skip(ctx, 'not_opponent_stadium');
  // Lugia VSTAR Tempest Dive / Dubwool Knock Over: "You may discard a Stadium in play."
  if (ctx.step.optional && !ctx.selection) {
    return ctx.ask({
      prompt: `${attackName(ctx)}: Discard ${stadium.name}?`,
      options: yesNoOptions(),
      min: 1,
      max: 1,
    });
  }
  if (ctx.step.optional && ctx.selection[0] !== ATTACK_YES) return skip(ctx, 'declined');
  recordDiscardedForDamage(ctx, [stadium]);
  discardCurrentStadium(ctx.draft, ctx.events, ctx.playerId);
  return addChainedMarker(ctx);
}

// Encore / Amnesia: the opponent's Active can use only (or can't use) the attack picked here
// during their next turn. One printed attack needs no question.
function atkLockAttack(ctx) {
  const { opponent, step } = ctx;
  const defender = activeOf(opponent);
  if (!defender) return skip(ctx, 'no_opponent_active');
  if (step.basicOnly && !isBasicPokemon(topCardOf(opponent, defender))) return skip(ctx, 'condition_unmet');
  const attacks = (topCardOf(opponent, defender)?.attacks || []).filter((a) => a?.name);
  const lock = (attack) =>
    atkAddMarker({
      ...ctx,
      step: {
        attackName: step.attackName,
        target: 'opponentActive',
        window: 'opponentNextTurn',
        marker: { kind: 'attackLock', mode: step.mode, attackName: attack.name },
      },
    });
  if (ctx.selection) {
    const attack = attacks[Number(ctx.selection[0]) - 1];
    return attack ? lock(attack) : skip(ctx, 'target_not_found');
  }
  if (attacks.length === 0) return skip(ctx, 'no_attacks');
  if (attacks.length === 1) return lock(attacks[0]);
  return ctx.ask({
    prompt: `${attackName(ctx)}: Choose 1 of ${shownPokemon(ctx, defender)}'s attacks`,
    options: attacks.map((a, i) => ({ instanceId: i + 1, name: a.name, type: 'option' })),
    min: 1,
    max: 1,
  });
}

function shuffleHandCardIntoDeck(ctx, owner, card) {
  moveToZone(owner, card, 'deck', 'hand', ctx.events);
  shuffleOwnDeck(owner, ctx);
}

// Unown T Hidden Power: the attacker picks 1 card from the opponent's hand for their deck,
// then the opponent picks 1 card from the attacker's hand for the attacker's deck. An empty
// hand skips only its own half.
function atkHandCardsToDecks(ctx) {
  const { player, opponent } = ctx;
  if (!opponent) return skip(ctx, 'no_opponent');
  const askOwnHand = () => {
    const hand = player.zones.hand || [];
    if (hand.length === 0) return skip(ctx, 'empty_hand');
    ctx.events.push({ type: 'cardsRevealed', playerId: player.playerId, cards: hand.map(revealedCard) });
    return ctx.ask({
      player: opponent.playerId,
      prompt: `${attackName(ctx)}: Choose 1 card from your opponent's hand to shuffle into their deck`,
      options: hand,
      min: 1,
      max: 1,
      memo: { ownHand: true },
    });
  };
  if (ctx.selection && ctx.memo?.ownHand) {
    const card = (player.zones.hand || []).find((c) => c.instanceId === ctx.selection[0]);
    if (card) shuffleHandCardIntoDeck(ctx, player, card);
    return null;
  }
  if (ctx.selection) {
    const card = (opponent.zones.hand || []).find((c) => c.instanceId === ctx.selection[0]);
    if (card) shuffleHandCardIntoDeck(ctx, opponent, card);
    return askOwnHand();
  }
  const oppHand = opponent.zones.hand || [];
  if (oppHand.length === 0) return askOwnHand();
  return ctx.ask({
    prompt: `${attackName(ctx)}: Choose 1 card from your opponent's hand to shuffle into their deck`,
    options: oppHand,
    min: 1,
    max: 1,
  });
}

const ORDINALS = ['1st', '2nd', '3rd', '4th', '5th'];

// Inkay: look at the opponent's top card and may have them shuffle. Gothorita: put the top
// N back in any order, one pick per position from the top; the last card needs no pick.
function atkLookOppDeck(ctx) {
  const { opponent, step } = ctx;
  const deck = opponent?.zones?.deck || [];
  const viewed = deck.slice(0, step.count || 1);
  if (viewed.length === 0) return skip(ctx, 'empty_deck');
  if (step.offerShuffle) {
    if (ctx.selection) {
      if (ctx.selection[0] === ATTACK_YES) shuffleOwnDeck(opponent, ctx);
      return null;
    }
    ctx.events.push({ type: 'cardsLookedAt', playerId: ctx.playerId, count: viewed.length });
    // Names ride on the options: the prompt reaches the opponent too (view.mjs).
    const seen = viewed.map((c) => c.name).join(', ');
    return ctx.ask({
      prompt: `${attackName(ctx)}: Have your opponent shuffle their deck?`,
      options: [
        { instanceId: ATTACK_YES, name: `Yes (top card: ${seen})`, type: 'option' },
        { instanceId: ATTACK_NO, name: `No (top card: ${seen})`, type: 'option' },
      ],
      min: 1,
      max: 1,
    });
  }
  const order = [...(ctx.memo?.order || []), ...(ctx.selection || []).slice(0, 1)].filter((id) =>
    viewed.some((c) => c.instanceId === id)
  );
  const remaining = viewed.filter((c) => !order.includes(c.instanceId));
  if (!ctx.selection) ctx.events.push({ type: 'cardsLookedAt', playerId: ctx.playerId, count: viewed.length });
  if (remaining.length > 1) {
    return ctx.ask({
      prompt: `${attackName(ctx)}: Choose the card to put ${ORDINALS[order.length] || `${order.length + 1}th`} from the top of your opponent's deck`,
      options: remaining,
      min: 1,
      max: 1,
      memo: { order },
    });
  }
  const ordered = [...order.map((id) => viewed.find((c) => c.instanceId === id)), ...remaining];
  if (step.fromBottom) {
    // Spelunk: the bottom cards leave the bottom and go on top in the chosen order.
    deck.splice(deck.length - viewed.length, viewed.length);
    deck.unshift(...ordered);
  } else deck.splice(0, viewed.length, ...ordered);
  ctx.events.push({ type: 'deckReordered', playerId: opponent.playerId, count: ordered.length });
  return null;
}

// ── design 036 D executors ──────────────────────────────────────────────────

// "Move all damage counters from each of your Pokémon to your opponent's Active Pokémon":
// the source (when one is chosen) first, then the target (when more than one can take them).
function atkMoveCounterToOpponent(ctx) {
  const { player, opponent, step } = ctx;
  if (!opponent) return skip(ctx, 'no_opponent');
  const attacker = attackerRef(ctx)?.card;
  const pool =
    step.from === 'self' ? [attacker].filter(Boolean) : step.from === 'bench' ? benchRootsOf(player) : rootsOf(player);
  const sources = pool.filter((c) => (c.damage || 0) > 0);
  const targetPool =
    step.to === 'active'
      ? [activeOf(opponent)].filter(Boolean)
      : step.to === 'bench'
        ? benchRootsOf(opponent)
        : rootsOf(opponent);
  const targets = targetPool.filter((c) => !attackEffectShielded(ctx, opponent, c));
  const chooseSource = step.from === 'one' || step.from === 'bench';

  let fromIds = ctx.memo?.fromIds;
  if (!fromIds && ctx.memo?.stage === 'from') fromIds = (ctx.selection || []).slice(0, 1);
  if (!fromIds) {
    if (sources.length === 0) return skip(ctx, 'no_damage_to_move');
    if (targets.length === 0) return skip(ctx, 'no_opponent_pokemon');
    if (chooseSource && sources.length > 1) {
      return ctx.ask({
        prompt: `${attackName(ctx)}: Choose a Pokémon to move damage counters from`,
        options: sources,
        min: 1,
        max: 1,
        memo: { stage: 'from' },
      });
    }
    fromIds = (chooseSource ? sources.slice(0, 1) : sources).map((c) => c.instanceId);
  }
  let target = targets.length === 1 ? targets[0] : null;
  if (!target && ctx.memo?.stage === 'to') target = targets.find((c) => c.instanceId === ctx.selection?.[0]);
  if (!target) {
    return ctx.ask({
      prompt: `${attackName(ctx)}: Choose 1 of your opponent's Pokémon to move the damage counters to`,
      options: targets,
      min: 1,
      max: 1,
      memo: { stage: 'to', fromIds },
    });
  }
  // Dusknoir Reaper Pulse: "Move UP TO N damage counters …" — the player picks how many (0..N),
  // not a fixed amount.
  const maxAvailable = sources
    .filter((c) => fromIds.includes(c.instanceId))
    .reduce((sum, c) => sum + (c.damage || 0), 0);
  const cap = Math.min(step.count || 1, Math.floor(maxAvailable / 10));
  let chosenCount = ctx.memo?.count;
  if (step.upTo && chosenCount === undefined) {
    if (cap <= 0) {
      chosenCount = 0;
    } else if (ctx.memo?.stage === 'amount') {
      chosenCount = Number(ctx.selection?.[0]);
    } else {
      return ctx.ask({
        prompt: `${attackName(ctx)}: Choose how many damage counters to move (0-${cap})`,
        options: Array.from({ length: cap + 1 }, (_, n) => ({ instanceId: n, name: String(n), type: 'option' })),
        min: 1,
        max: 1,
        memo: { stage: 'amount', fromIds, count: undefined },
      });
    }
  }
  const count = step.upTo ? chosenCount ?? cap : step.count;
  let moved = 0;
  for (const from of sources.filter((c) => fromIds.includes(c.instanceId))) {
    const amount = count === 'all' ? from.damage || 0 : Math.min(from.damage || 0, (count || 0) * 10);
    from.damage -= amount;
    // Moving counters off is not healing — stampHealedPokemon must not read this as one.
    if (amount > 0) from.__counterMoveOnly = true;
    moved += amount;
    ctx.events.push({ type: 'damageUpdated', instanceId: from.instanceId, damage: from.damage });
  }
  if (moved > 0) placeCounters(ctx, target, opponent.playerId, moved);
  return null;
}

// Wobbuffet V Gritty Comeback / Unown J Hidden Power: "Switch all damage counters on this
// Pokémon with those on your opponent's Active Pokémon."
function atkSwapCounters(ctx) {
  const { opponent } = ctx;
  const attacker = attackerRef(ctx)?.card;
  const defender = activeOf(opponent);
  if (!attacker || !defender) return skip(ctx, 'no_target');
  if (attackEffectShielded(ctx, opponent, defender)) return skip(ctx, 'effect_prevented');
  const mine = attacker.damage || 0;
  const theirs = defender.damage || 0;
  attacker.damage = theirs;
  defender.damage = mine;
  // Swapping counters is not healing either side — stampHealedPokemon must not read a drop as one.
  if (attacker.damage < mine) attacker.__counterMoveOnly = true;
  if (defender.damage < theirs) defender.__counterMoveOnly = true;
  ctx.events.push({ type: 'damageUpdated', instanceId: attacker.instanceId, damage: attacker.damage });
  ctx.events.push({ type: 'damageUpdated', instanceId: defender.instanceId, damage: defender.damage });
  return null;
}

// Bronzong Heavy Potential: a counter for each {C} in each opponent Pokémon's Retreat Cost,
// "after applying effects to the Retreat Cost" — i.e. the effective, not printed, cost (Tools,
// Stadiums, and in-play abilities that raise/lower it).
function atkCountersByRetreat(ctx) {
  const { opponent } = ctx;
  if (!opponent) return skip(ctx, 'no_opponent');
  let placed = 0;
  for (const root of rootsOf(opponent)) {
    // Stamped by reduce.mjs stampOpponentRetreatCosts; the printed cost is the fallback.
    const cost = root.effectiveRetreatCost ?? getRetreatCostCount(topCardOf(opponent, root) || root);
    if (cost > 0 && !attackEffectShielded(ctx, opponent, root)) {
      placeCounters(ctx, root, opponent.playerId, cost * 10);
      placed += 1;
    }
  }
  return placed > 0 ? null : skip(ctx, 'no_retreat_cost');
}

const TYPE_CHOICES = ['Grass', 'Fire', 'Water', 'Lightning', 'Psychic', 'Fighting', 'Darkness', 'Metal', 'Colorless'];
const TYPE_SYMBOL = Object.fromEntries(TYPE_CHOICES.map((name) => [name, COST_TYPE_LETTERS[name.toLowerCase()]]));

// "a type of your choice other than Colorless".
const NON_COLORLESS_TYPES = ['Grass', 'Fire', 'Water', 'Lightning', 'Psychic', 'Fighting', 'Darkness', 'Metal', 'Fairy', 'Dragon'];

// Porygon Conversion 1 (the Defending Pokémon's Weakness, optional) / Conversion 2 (this
// Pokémon's Resistance): the chosen type replaces the printed one until it is Benched or evolves.
function atkChangeType(ctx) {
  const { step } = ctx;
  const onOpponent = step.target === 'opponentActive';
  const owner = onOpponent ? ctx.opponent : ctx.player;
  const card = onOpponent ? activeOf(ctx.opponent) : attackerRef(ctx)?.card;
  if (!card) return skip(ctx, 'no_marker_target');
  if (!(topCardOf(owner, card) || card)?.[step.what]?.type) return skip(ctx, `no_${step.what}`);
  if (!ctx.selection) {
    return ctx.ask({
      prompt: `${attackName(ctx)}: Choose the new ${step.what === 'weakness' ? 'Weakness' : 'Resistance'} type`,
      options: [
        ...NON_COLORLESS_TYPES.map((name, i) => ({ instanceId: i + 1, name, type: 'option' })),
        ...(step.mayDecline ? [{ instanceId: ATTACK_NO, name: "Don't change it", type: 'option' }] : []),
      ],
      min: 1,
      max: 1,
    });
  }
  const chosen = NON_COLORLESS_TYPES[Number(ctx.selection[0]) - 1];
  if (!chosen) return skip(ctx, 'declined');
  const kind = step.what === 'weakness' ? 'weaknessOverride' : 'resistanceOverride';
  markCard(ctx, { window: 'whileActive', marker: { kind, type: chosen.toLowerCase() } }, owner, card);
  return null;
}

// Spiritomb Color Tag: the player names a type; each opponent Pokémon of that type takes counters.
function atkCountersEachChosenType(ctx) {
  const { opponent, step } = ctx;
  if (!opponent) return skip(ctx, 'no_opponent');
  if (!ctx.selection) {
    return ctx.ask({
      prompt: `${attackName(ctx)}: Choose a type`,
      options: TYPE_CHOICES.map((name, i) => ({ instanceId: i + 1, name, type: 'option' })),
      min: 1,
      max: 1,
    });
  }
  const chosen = TYPE_CHOICES[Number(ctx.selection[0]) - 1];
  if (!chosen) return skip(ctx, 'invalid_type');
  const symbol = TYPE_SYMBOL[chosen];
  const victims = rootsOf(opponent).filter((root) => {
    const top = topCardOf(opponent, root) || root;
    return symbol === 'C'
      ? (top.types || []).some((t) => String(t).toLowerCase() === 'colorless')
      : pokemonHasType(top, symbol.toLowerCase());
  });
  for (const root of victims) {
    if (!attackEffectShielded(ctx, opponent, root)) placeCounters(ctx, root, opponent.playerId, (step.count || 1) * 10);
  }
  return null;
}

// Torterra Land Shake: "During your opponent's next turn, when your opponent puts a Basic Pokémon
// from their hand onto their Bench, put 2 damage counters on that Pokémon." reduce.mjs reads the
// trap where a hand card is benched.
function atkOppBenchTrap(ctx) {
  const { opponent, step } = ctx;
  if (!opponent) return skip(ctx, 'no_opponent');
  const turn = (ctx.draft.turn?.number || 1) + 1;
  opponent.benchTraps = [
    ...(opponent.benchTraps || []).filter((trap) => trap.untilTurn >= turn - 1),
    { count: step.count, fromTurn: turn, untilTurn: turn, source: attackName(ctx) },
  ];
  ctx.events.push({ type: 'benchTrapSet', playerId: opponent.playerId, count: step.count });
  return null;
}

// Drednaw VMAX G-Max Stonesurge: "During your opponent's next turn, whenever your opponent attaches an
// Energy card to a Pokémon, put 4 damage counters on that Pokémon." reduce/attach.mjs
// settleAttachCounters reads the trap off the `cardAttached` events.
function atkOppAttachTrap(ctx) {
  const { opponent, step } = ctx;
  if (!opponent) return skip(ctx, 'no_opponent');
  const turn = (ctx.draft.turn?.number || 1) + 1;
  opponent.attachTraps = [
    ...(opponent.attachTraps || []).filter((trap) => trap.untilTurn >= turn - 1),
    {
      ...(step.status ? { status: step.status } : { count: step.count }),
      ...(step.zone ? { zone: step.zone } : {}),
      fromTurn: turn,
      untilTurn: turn,
      source: attackName(ctx),
    },
  ];
  ctx.events.push({ type: 'attachTrapSet', playerId: opponent.playerId, count: step.count, status: step.status });
  return null;
}

const GUESS_KINDS = ['Pokémon', 'Trainer', 'Energy'];

// Unown Hidden Power (Unseen Forces): "Choose a card from your hand and put it face down. Your
// opponent guesses if the card is a Pokémon, Trainer, or Energy card. Reveal the card. If your
// opponent guessed wrong, draw 2 cards. Put the card back into your hand."
function atkGuessHandCard(ctx) {
  const { player, opponent, step } = ctx;
  const hand = player.zones.hand || [];
  // The face-down card lives in a server-only draft field: the guess prompt goes to the
  // opponent, and view.mjs hands the recipient the whole pending choice (memo included).
  if (ctx.memo?.guessing) {
    const card = hand.find((c) => c.instanceId === ctx.draft.faceDownGuessCardId);
    delete ctx.draft.faceDownGuessCardId;
    if (!card) return skip(ctx, 'card_not_found');
    const guess = GUESS_KINDS[Number(ctx.selection?.[0]) - 1];
    const actual = isPokemon(card) ? 'Pokémon' : isEnergy(card) ? 'Energy' : 'Trainer';
    ctx.events.push({ type: 'cardsRevealed', playerId: player.playerId, cards: [revealedCard(card)], guess });
    if (guess === actual) return null;
    drawCards(player, step.draw || 2, ctx.events);
    return null;
  }
  if (ctx.selection) {
    const card = hand.find((c) => c.instanceId === ctx.selection[0]);
    if (!card || !opponent) return skip(ctx, 'card_not_found');
    ctx.draft.faceDownGuessCardId = card.instanceId;
    return ctx.ask({
      player: opponent.playerId,
      prompt: `${attackName(ctx)}: Guess the face-down card: Pokémon, Trainer, or Energy?`,
      options: GUESS_KINDS.map((name, i) => ({ instanceId: i + 1, name, type: 'option' })),
      min: 1,
      max: 1,
      memo: { guessing: true },
    });
  }
  if (hand.length === 0) return skip(ctx, 'empty_hand');
  return ctx.ask({
    prompt: `${attackName(ctx)}: Choose a card from your hand to put face down`,
    options: hand,
    min: 1,
    max: 1,
  });
}

// Unown Z Hidden Power: "Remove as many damage counters as you like from each Unown you have in
// play. Put that many damage counters on the Defending Pokémon." One count per damaged Unown.
function atkMoveCountersFromNamed(ctx) {
  const { player, opponent, step } = ctx;
  const named = rootsOf(player).filter(
    (root) =>
      (root.damage || 0) > 0 &&
      String(topCardOf(player, root)?.name || '').toLowerCase().startsWith(step.name)
  );
  const doneIds = [...(ctx.memo?.doneIds || [])];
  let moved = ctx.memo?.moved || 0;
  const current = ctx.selection && named.find((root) => root.instanceId === ctx.memo?.currentId);
  if (current) {
    const take = Math.min(Number(ctx.selection[0]) - 1, Math.floor(current.damage / 10));
    if (take > 0) {
      current.damage -= take * 10;
      ctx.events.push({ type: 'damageUpdated', instanceId: current.instanceId, damage: current.damage });
      moved += take;
    }
    doneIds.push(current.instanceId);
  }
  const next = named.find((root) => !doneIds.includes(root.instanceId) && (root.damage || 0) > 0);
  if (next) {
    const counters = Math.floor(next.damage / 10);
    return ctx.ask({
      prompt: `${attackName(ctx)}: Remove how many damage counters from ${topCardOf(player, next)?.name || 'this Unown'}?`,
      options: Array.from({ length: counters + 1 }, (_, k) => ({ instanceId: k + 1, name: String(k), type: 'option' })),
      min: 1,
      max: 1,
      memo: { doneIds, moved, currentId: next.instanceId },
    });
  }
  const defender = activeOf(opponent);
  if (moved === 0 || !defender) return moved === 0 ? skip(ctx, 'nothing_moved') : skip(ctx, 'no_opponent_active');
  placeCounters(ctx, defender, opponent.playerId, moved * 10);
  return null;
}

// Banette Ghost Head: the attacker picks a count, places it on itself, then on the Defending
// Pokémon. `keepAlive` (ruling 727) caps the count so Banette keeps at least 10 HP.
function atkSelfCountersToDefender(ctx) {
  const { player, opponent, step } = ctx;
  const self = activeOf(player);
  const defender = activeOf(opponent);
  if (!self) return skip(ctx, 'attacker_left_play');
  if (!ctx.selection) {
    const left = Math.ceil(remainingHp(ctx, player, self) / 10);
    const max = Math.max(0, step.keepAlive ? left - 1 : left);
    return ctx.ask({
      prompt: `${attackName(ctx)}: Put how many damage counters on ${topCardOf(player, self)?.name || 'this Pokémon'}?`,
      options: Array.from({ length: max + 1 }, (_, k) => ({ instanceId: k + 1, name: String(k), type: 'option' })),
      min: 1,
      max: 1,
    });
  }
  const count = Math.max(0, Number(ctx.selection[0]) - 1);
  if (count === 0) return skip(ctx, 'nothing_moved');
  placeCounters(ctx, self, player.playerId, count * 10);
  if (!defender) return skip(ctx, 'no_opponent_active');
  placeCounters(ctx, defender, opponent.playerId, count * 10);
  return null;
}

// Unown I Hidden Power: an Energy on the Defending Pokémon goes face down and provides only {C}
// until the end of the opponent's next turn (reduce.mjs turns it face up; serverEnergyDescriptor
// reads `asEnergy`).
function atkFaceDownOppEnergy(ctx) {
  const { opponent } = ctx;
  const defender = activeOf(opponent);
  if (!defender) return skip(ctx, 'no_opponent_active');
  const energies = attachedCards(opponent, defender.instanceId).filter(isEnergy);
  const flip = (card) => {
    card.asEnergy = { provides: ['Colorless'] };
    card.faceDownUntilTurn = (ctx.draft.turn?.number || 1) + 1;
    // Only while it stays on this Pokémon (rules/server-energy.mjs checks the host).
    card.faceDownHostId = defender.instanceId;
    ctx.events.push({ type: 'energyFaceDown', instanceId: card.instanceId, playerId: opponent.playerId });
    return null;
  };
  if (ctx.selection) {
    const card = energies.find((c) => c.instanceId === ctx.selection[0]);
    return card ? flip(card) : skip(ctx, 'target_not_found');
  }
  if (energies.length === 0) return skip(ctx, 'no_energy');
  if (energies.length === 1) return flip(energies[0]);
  return ctx.ask({
    prompt: `${attackName(ctx)}: Choose an Energy card on your opponent's Active Pokémon to put face down`,
    options: energies,
    min: 1,
    max: 1,
  });
}

// Cofagrigus Slap of Misfortune / Unown E Hidden Power: the opponent's coin flips next turn are
// tails (reduce.mjs wraps that turn's RNG).
function atkOppCoinsTails(ctx) {
  const { opponent } = ctx;
  if (!opponent) return skip(ctx, 'no_opponent');
  opponent.coinsTailsTurn = (ctx.draft.turn?.number || 1) + 1;
  ctx.events.push({ type: 'coinsForcedTails', playerId: opponent.playerId, turn: opponent.coinsTailsTurn });
  return null;
}

// Unown L Hidden Power: "put damage counters on the Defending Pokémon until it is 10 HP away
// from being Knocked Out".
function atkCountersUntilHp(ctx) {
  const { opponent, step } = ctx;
  const defender = activeOf(opponent);
  if (!defender) return skip(ctx, 'no_opponent_active');
  const amount = countersUntilHp(ctx, opponent, defender, step.hp);
  if (amount <= 0) return skip(ctx, 'already_at_hp');
  placeCounters(ctx, defender, opponent.playerId, amount);
  return null;
}

// customhb Mega Absol ex Terminal Cut: "Double the number of damage counters on your opponent's
// Active Pokémon. This attack can't leave it with less than 10 HP remaining." Counters land in
// 10s, so the headroom above the floor rounds down.
function atkDoubleDefenderCounters(ctx) {
  const { opponent, step } = ctx;
  const defender = activeOf(opponent);
  if (!defender) return skip(ctx, 'no_opponent_active');
  const headroom = Math.floor((remainingHp(ctx, opponent, defender) - (step.minHp || 0)) / 10) * 10;
  const amount = Math.min(defender.damage || 0, headroom);
  if (amount <= 0) return skip(ctx, 'no_counters');
  placeCounters(ctx, defender, opponent.playerId, amount);
  return null;
}

// "Look at the top N cards of your / either player's deck and put them back in any order."
function atkLookDeckReorder(ctx) {
  const { player, opponent, step } = ctx;
  let side = ctx.memo?.side || (step.side === 'either' ? null : step.side);
  let selection = ctx.selection;
  if (!side) {
    if (!ctx.memo?.pickingSide) {
      return ctx.ask({
        prompt: `${attackName(ctx)}: Look at the top of which deck?`,
        options: [
          { instanceId: ATTACK_YES, name: 'Your deck', type: 'option' },
          { instanceId: ATTACK_NO, name: "Your opponent's deck", type: 'option' },
        ],
        min: 1,
        max: 1,
        memo: { pickingSide: true },
      });
    }
    side = selection?.[0] === ATTACK_YES ? 'self' : 'opponent';
    selection = null;
  }
  const owner = side === 'self' ? player : opponent;
  const deck = owner?.zones?.deck || [];
  // Hypno Prophecy: "Look at up to 3 cards from the top of …": the player picks how many.
  let count = ctx.memo?.count ?? (step.upTo ? null : step.count || 1);
  if (count == null && ctx.memo?.pickingCount) {
    count = Number(selection?.[0]) || 0;
    selection = null;
  }
  if (count == null) {
    const most = Math.min(step.count || 1, deck.length);
    if (most === 0) return skip(ctx, 'empty_deck');
    return ctx.ask({
      prompt: `${attackName(ctx)}: How many cards from the top do you want to look at?`,
      options: Array.from({ length: most + 1 }, (_, n) => ({ instanceId: n, name: String(n), type: 'option' })),
      min: 1,
      max: 1,
      memo: { pickingCount: true, side },
    });
  }
  if (count === 0) return null;
  const viewed = step.fromBottom ? deck.slice(Math.max(0, deck.length - count)) : deck.slice(0, count);
  if (viewed.length === 0) return skip(ctx, 'empty_deck');
  const order = [...(ctx.memo?.order || []), ...(selection || []).slice(0, 1)].filter((id) =>
    viewed.some((c) => c.instanceId === id)
  );
  const remaining = viewed.filter((c) => !order.includes(c.instanceId));
  if (order.length === 0) ctx.events.push({ type: 'cardsLookedAt', playerId: ctx.playerId, count: viewed.length });
  if (remaining.length > 1) {
    return ctx.ask({
      prompt: `${attackName(ctx)}: Choose the card to put ${ORDINALS[order.length] || `${order.length + 1}th`} from the top of the deck`,
      options: remaining,
      min: 1,
      max: 1,
      memo: { order, side, count },
    });
  }
  const ordered = [...order.map((id) => viewed.find((c) => c.instanceId === id)), ...remaining];
  deck.splice(0, viewed.length, ...ordered);
  ctx.events.push({ type: 'deckReordered', playerId: owner.playerId, count: ordered.length });
  return null;
}

// "For each of your Benched Pokémon, search your deck for a {P} Energy card and attach it to
// that Pokémon" / "attach a Basic {F} Energy card from your discard pile to each of your Benched
// Pokémon". Energy of one type is interchangeable, so each Pokémon takes the next match.
function atkAttachEachBench(ctx) {
  const { player, step } = ctx;
  if (ctx.memo?.toolTargets) return attachEachBenchTools(ctx, ctx.memo.toolTargets);
  // Blaziken VMAX (Rapid Strike), Latias Prism Star (Basic {N}); Pachirisu Snuggly Generator
  // (`withAttack`: "that has the Nuzzle attack"), Delibird Happy Delivery (`noTool`).
  const bench = benchRootsOf(player).filter((c) => {
    const top = topCardOf(player, c) || c;
    if (step.tag && !rootHasTag(player, c, step.tag)) return false;
    if (step.basicOnly && stageOf(top) !== 'Basic') return false;
    if (step.withAttack && !(top.attacks || []).some((a) => String(a?.name || '').toLowerCase() === step.withAttack)) return false;
    if (step.noTool && attachedCards(player, c.instanceId).some(isToolCard)) return false;
    return !step.pokemonType || pokemonHasType(top, step.pokemonType);
  });
  if (bench.length === 0) return skip(ctx, 'no_bench_pokemon');
  // Second prompt (fewer Energy than Pokémon) resumes with the first prompt's targets in memo.
  const shortageStage = Boolean(ctx.memo?.shortage);
  let chosen = bench;
  let selection = ctx.selection;
  if (shortageStage) {
    chosen = bench.filter((c) => ctx.memo.targetIds.includes(c.instanceId));
  } else if (step.anyNumber) {
    // Happy Delivery: "Choose any number of your Benched Pokémon …".
    if (!ctx.memo?.picked) {
      return ctx.ask({
        prompt: `${attackName(ctx)}: Choose any number of your Benched Pokémon`,
        options: bench,
        min: 0,
        max: bench.length,
        memo: { picked: true },
      });
    }
    chosen = pickById(bench, selection || []);
    selection = null;
    if (step.what === 'tool') return attachEachBenchTools({ ...ctx, selection: null }, chosen.map((c) => c.instanceId));
  } else if (step.max && (bench.length > step.max || step.upTo)) {
    if (!selection && !ctx.memo?.picked) {
      return ctx.ask({
        prompt: `${attackName(ctx)}: Choose ${step.exact ? '' : 'up to '}${step.max} of your Benched Pokémon`,
        options: bench,
        min: step.exact ? step.max : 0,
        max: step.max,
        memo: { picked: true },
      });
    }
    chosen = pickById(bench, selection || []).slice(0, step.max);
    selection = null;
  }
  const zone = step.source === 'deck' ? player.zones.deck : player.zones.discard;
  const pool = (zone || []).filter((c) => energyMatches(c, step));
  // Not enough Energy for every target: the player decides which Pokémon get one.
  if (pool.length > 0 && pool.length < chosen.length) {
    if (!shortageStage || !selection) {
      return ctx.ask({
        prompt: `${attackName(ctx)}: Choose ${pool.length} Benched Pokémon to attach an Energy to (${pool.length} Energy found)`,
        options: chosen,
        min: pool.length,
        max: pool.length,
        memo: { shortage: true, targetIds: chosen.map((c) => c.instanceId) },
      });
    }
    chosen = pickById(chosen, selection).slice(0, pool.length);
  }
  for (const root of chosen) {
    const energy = pool.shift();
    if (!energy) break;
    attachTo(player, energy, root, ctx.events);
  }
  if (step.source === 'deck') shuffleOwnDeck(player, ctx);
  return null;
}

// Mawile Mining: search for an Item card (Pokémon Tools are Items) and put it into the hand; a Tool
// may instead be attached to 1 of your Pokémon that has no Tool.
function atkSearchItemToolOption(ctx) {
  const { player } = ctx;
  const deck = player.zones.deck || [];
  const memo = ctx.memo || {};
  const toolHosts = () => rootsOf(player).filter((c) => !attachedCards(player, c.instanceId).some(isToolCard));
  const finish = (card) => {
    if (card) moveToZone(player, card, 'hand', 'deck', ctx.events);
    shuffleOwnDeck(player, ctx);
    return null;
  };
  if (memo.attachTo) {
    const card = deck.find((c) => c.instanceId === memo.cardId);
    const host = toolHosts().find((c) => c.instanceId === ctx.selection?.[0]);
    if (!card || !host) return finish(card);
    attachTo(player, card, host, ctx.events);
    return finish(null);
  }
  if (memo.offer) {
    const card = deck.find((c) => c.instanceId === memo.cardId);
    if (ctx.selection?.[0] !== ATTACK_YES) return finish(card);
    return ctx.ask({
      prompt: `${attackName(ctx)}: Attach ${card?.name || 'the Pokémon Tool'} to which Pokémon?`,
      options: toolHosts(),
      min: 1,
      max: 1,
      memo: { attachTo: true, cardId: memo.cardId },
    });
  }
  const items = deck.filter((c) => matchesSearch(c, 'Item') || isToolCard(c));
  if (!memo.searched) {
    if (items.length === 0) return finish(null);
    return ctx.ask({ prompt: `${attackName(ctx)}: Choose an Item card`, options: items, min: 0, max: 1, memo: { searched: true } });
  }
  const card = items.find((c) => c.instanceId === ctx.selection?.[0]);
  if (!card) return finish(null);
  ctx.events.push({ type: 'cardsRevealed', playerId: player.playerId, cards: [revealedCard(card)] });
  if (!isToolCard(card) || toolHosts().length === 0) return finish(card);
  return ctx.ask({
    prompt: `${attackName(ctx)}: Attach ${card.name} to 1 of your Pokémon instead of putting it into your hand?`,
    options: [
      { instanceId: ATTACK_YES, name: 'Yes', type: 'option' },
      { instanceId: ATTACK_NO, name: 'No', type: 'option' },
    ],
    min: 1,
    max: 1,
    memo: { offer: true, cardId: card.instanceId },
  });
}

// Happy Delivery: for each chosen Pokémon in turn, the player picks a Pokémon Tool from the deck.
function attachEachBenchTools(ctx, targetIds) {
  const { player } = ctx;
  const [current, ...rest] = targetIds;
  const tools = () => (player.zones.deck || []).filter(isToolCard);
  if (current != null && ctx.selection) {
    const tool = tools().find((c) => c.instanceId === ctx.selection[0]);
    const host = benchRootsOf(player).find((c) => c.instanceId === current);
    if (tool && host) attachTo(player, tool, host, ctx.events);
    return attachEachBenchTools({ ...ctx, selection: null }, rest);
  }
  if (current == null || tools().length === 0) {
    shuffleOwnDeck(player, ctx);
    return null;
  }
  const host = benchRootsOf(player).find((c) => c.instanceId === current);
  return ctx.ask({
    prompt: `${attackName(ctx)}: Choose a Pokémon Tool to attach to ${host?.name || 'that Pokémon'}`,
    options: tools(),
    min: 1,
    max: 1,
    memo: { toolTargets: targetIds },
  });
}

function atkShuffleFromDiscard(ctx) {
  const { player, step } = ctx;
  const candidates = (player.zones.discard || []).filter(
    (c) =>
      canLeaveDiscardTo(c, 'deck') &&
      (step.what === 'energy' ? energyMatches(c, step) : !step.what || matchesSearch(c, step.what))
  );
  const toDeck = (cards) => {
    for (const card of cards) moveToZone(player, card, 'deck', 'discard', ctx.events);
    shuffleOwnDeck(player, ctx);
    return null;
  };
  if (ctx.selection) return toDeck(pickById(candidates, ctx.selection).slice(0, step.count || 1));
  if (candidates.length === 0) return skip(ctx, 'nothing_to_shuffle');
  const max = Math.min(step.count || 1, candidates.length);
  if (!step.upTo && candidates.length <= max) return toDeck(candidates);
  return ctx.ask({
    prompt: `${attackName(ctx)}: Choose ${step.upTo ? 'up to ' : ''}${max} card(s) to shuffle into your deck`,
    options: candidates,
    min: step.upTo ? 0 : max,
    max,
  });
}

/** A Pokémon and every card attached to it, shuffled into its owner's deck. */
function shuffleStackIntoDeck(ctx, owner, root, from, reason) {
  for (const card of [root, ...attachedCards(owner, root.instanceId)]) {
    leavePlay(owner, card);
    owner.zones.deck.push(card);
  }
  ctx.events.push({
    type: 'cardMoved',
    instanceId: root.instanceId,
    from,
    to: 'deck',
    playerId: owner.playerId,
    ...(reason ? { reason } : {}),
  });
  shuffleOwnDeck(owner, ctx);
}

function atkShuffleOppActive(ctx) {
  const { opponent } = ctx;
  const active = opponent ? activeOf(opponent) : null;
  if (!active) return skip(ctx, 'no_opponent_active');
  shuffleStackIntoDeck(ctx, opponent, active, 'active');
  return null;
}

function atkShuffleOwnBench(ctx) {
  const { player } = ctx;
  const bench = benchRootsOf(player);
  if (ctx.selection) {
    const root = bench.find((c) => c.instanceId === ctx.selection[0]);
    if (root) shuffleStackIntoDeck(ctx, player, root, 'bench');
    return null;
  }
  if (bench.length === 0) return skip(ctx, 'no_bench_pokemon');
  if (bench.length === 1) {
    shuffleStackIntoDeck(ctx, player, bench[0], 'bench');
    return null;
  }
  return ctx.ask({
    prompt: `${attackName(ctx)}: Choose a Benched Pokémon to shuffle into your deck`,
    options: bench,
    min: 1,
    max: 1,
  });
}

function atkOppShuffleHandDraw(ctx) {
  const { opponent, step } = ctx;
  if (!opponent) return skip(ctx, 'no_opponent');
  const hand = opponent.zones.hand;
  opponent.zones.deck.push(...hand.splice(0, hand.length));
  shuffleOwnDeck(opponent, ctx);
  drawCards(opponent, step.count || 0, ctx.events);
  return null;
}

// ── design 036 E ────────────────────────────────────────────────────────────

const isSupporterCard = (card) => matchesSearch(card, 'supporter');

// Where an atkUseSupporter step looks, and whose zone the card is in.
function supporterSource(ctx) {
  const { player, opponent, step } = ctx;
  switch (step.source) {
    case 'hand':
      return { owner: player, zone: 'hand' };
    // Jirachi / Magby Detour ('played'): "a Supporter card in play" is the one played this
    // turn, now in the discard pile.
    case 'discard':
    case 'played':
      return { owner: player, zone: 'discard' };
    case 'deck':
    case 'deckTop':
      return { owner: player, zone: 'deck' };
    case 'oppHand':
      return { owner: opponent, zone: 'hand' };
    default:
      return { owner: opponent, zone: 'discard' };
  }
}

/** Runs the chosen Supporter's printed effect as this attack's next steps. */
function useSupporterEffect(ctx, owner, card) {
  if (ctx.step.discard && ctx.step.source !== 'discard' && ctx.step.source !== 'oppDiscard') {
    discardCards(owner, [card], ctx.events);
  }
  if (ctx.step.source === 'deck') shuffleOwnDeck(owner, ctx);
  const text = card.text || card.effect || card.cardText || '';
  // Design 059: the steps run as the attacking Pokémon's, whose card says nothing about
  // revealing, so each carries the Supporter's own answer.
  const reveals = textRevealsPicks(text);
  const steps = (parseTrainerEffect(text)?.steps || []).map((step) =>
    typeof step.reveal === 'boolean' ? step : { ...step, reveal: reveals }
  );
  ctx.events.push({
    type: 'supporterEffectUsed',
    playerId: ctx.playerId,
    instanceId: card.instanceId,
    name: card.name,
    stepCount: steps.length,
  });
  if (steps.length > 0) ctx.insertSteps(steps);
  return null;
}

// "Use the effect of that Supporter card as the effect of this attack" (Mimikyu Impersonation,
// Oranguru Primate Acting, Ninetales Supernatural Shapeshifter, Mr. Mime Look-Alike Show).
function atkUseSupporter(ctx) {
  const { step } = ctx;
  const { owner, zone } = supporterSource(ctx);
  if (!owner) return skip(ctx, 'no_opponent');
  const cards = owner.zones[zone] || [];
  if (step.source === 'deckTop') {
    const top = cards[0];
    if (!top) return skip(ctx, 'empty_deck');
    if (!isSupporterCard(top)) {
      discardCards(owner, [top], ctx.events);
      return null;
    }
    return useSupporterEffect(ctx, owner, top);
  }
  const playedNames = ctx.player.flags?.supporterNamesThisTurn || [];
  // Mega Gardevoir ex Mind Read: any Item or Supporter has effects to use (`anyTrainer`).
  const usable = step.anyTrainer ? (c) => isSupporterCard(c) || matchesSearch(c, 'item') : isSupporterCard;
  const candidates = cards.filter(
    (c) => usable(c) && (step.source !== 'played' || playedNames.includes(c.name || ''))
  );
  if (step.source === 'played' && candidates.length === 1 && !ctx.selection) {
    return useSupporterEffect(ctx, owner, candidates[0]);
  }
  if (ctx.selection) {
    const chosen = candidates.find((c) => c.instanceId === ctx.selection[0]);
    if (!chosen) {
      if (step.source === 'deck') shuffleOwnDeck(owner, ctx);
      return null;
    }
    return useSupporterEffect(ctx, owner, chosen);
  }
  if (step.source === 'oppHand') {
    ctx.events.push({ type: 'cardsLookedAt', playerId: ctx.playerId, count: cards.length });
  }
  if (candidates.length === 0) {
    if (step.source === 'deck') shuffleOwnDeck(owner, ctx);
    return skip(ctx, 'no_supporter');
  }
  return ctx.ask({
    prompt: `${attackName(ctx)}: Choose a ${step.anyTrainer ? 'card' : 'Supporter card'} whose effect this attack uses`,
    options: candidates,
    min: step.optional ? 0 : 1,
    max: 1,
  });
}

// "For the rest of this game, …": kept on the attacking player (read by reduce).
function atkRestOfGame(ctx) {
  const { player, step } = ctx;
  player.restOfGame = [...(player.restOfGame || []), step.effect];
  ctx.events.push({ type: 'restOfGameEffect', playerId: player.playerId, effect: step.effect });
  return null;
}

// Imakuni?'s Doduo Harmonize: "you must begin to sing a song" is joke text (I197) — a recognized,
// harmless no-op so the printed damage is the whole effect and the step is never "unparsed".
function atkJokeNoOp() {
  return null;
}

// Kleavor V Stone Axe (customhb-1214): "If your opponent's Active Pokémon is Knocked Out, their new
// Active Pokémon takes 20 damage when moving to the Active Spot." The Knock Out already left the
// Active Spot empty (`promotionPending`); the damage lands when reduce/knockout.mjs promotes.
function atkPromotionDamage(ctx) {
  const { opponent, step } = ctx;
  if (!opponent?.promotionPending) return skip(ctx, 'no_knock_out');
  opponent.promotionDamage = { amount: step.amount, source: attackName(ctx) };
  return null;
}

export const ATTACK_STEP_HANDLERS = {
  atkPromotionDamage,
  atkRevealItemTake,
  atkJokeNoOp,
  atkLookTopHealPerEnergy,
  atkMoveOwnPokemonToLostZoneDraw,
  atkAttachToolFromDiscard: optional(atkAttachToolFromDiscard, () => 'Attach a Pokémon Tool from your discard pile to this Pokémon'),
  atkSearchDeckFallback,
  atkSwitchSelf: optional(atkSwitchSelf, () => 'Switch this Pokémon with 1 of your Benched Pokémon'),
  atkGust: optional(atkGust, () => "Switch out your opponent's Active Pokémon"),
  atkMoveEnergy: optional(atkMoveEnergy, (step) => `Move ${whatOf(step)}`),
  atkDiscardSelfEnergy: optional(atkDiscardSelfEnergy, () => 'Discard an Energy from this Pokémon'),
  atkMoveSelfEnergyToHand: optional(atkMoveSelfEnergyToHand, () => 'Return an Energy attached to this Pokémon to your hand'),
  atkDiscardOppEnergy: askOnlyWithOppEnergy(optional(atkDiscardOppEnergy, oppEnergyOffer)),
  atkDiscardOppEnergyAttachFromDeck,
  atkDiscardBothActiveEnergy: optional(
    atkDiscardBothActiveEnergy,
    () => 'Discard all Energy from both Active Pokémon'
  ),
  atkDiscardOppTools: optional(atkDiscardOppTools, () => "Discard Pokémon Tools from your opponent's Pokémon"),
  atkDiscardOppHand: optional(atkDiscardOppHand, () => "Discard from your opponent's hand"),
  atkDiscardOwnHand: optional(atkDiscardOwnHand, (step) =>
    step.count === 'all' ? 'Discard your hand' : `Discard ${step.count === 'any' ? 'cards' : `${step.count} card(s)`} from your hand`
  ),
  atkLostZoneFromHand: optional(atkLostZoneFromHand, () => 'Put a card from your hand in the Lost Zone'),
  atkLostZoneOppHandRandom,
  atkLostZoneOppBench,
  atkDiscardHalfEnergyEach,
  atkMoveCounterToOpponent,
  atkLookDeckReorder,
  atkLookTopMayDiscard,
  atkAttachEachBench,
  atkGrantAbility,
  atkBenchShield,
  atkShuffleFromDiscard: optional(atkShuffleFromDiscard, () => 'Shuffle cards from your discard pile into your deck'),
  atkShuffleOppActive,
  atkShuffleOwnBench,
  atkOppShuffleHandDraw,
  atkOppHandToDeck,
  atkUseSupporter,
  atkRestOfGame,
  atkLostZoneOppDiscard,
  atkLostZoneSelf,
  atkLostZoneOppActive,
  atkDiscardHandEnergy: optional(atkDiscardHandEnergy, (step) => `Discard ${energyLabel(step)} from your hand`),
  atkMill: optional(atkMill, (step) => `Discard the top ${step.count || 1} card(s) of the deck`),
  atkLookBottomAttachElseHand,
  atkMillAttachIfEnergy: optional(atkMillAttachIfEnergy, () => 'Discard the top card of your deck'),
  atkDeckBottomAttachIfEnergy,
  atkDrawAttachIfEnergy,
  atkMillAttachMatching,
  atkTakeOppDeckTop,
  atkBottomToHand,
  atkMoveBenchAttached,
  atkSearchItemToolOption,
  atkAttachDiscardedForDamage,
  atkPickOppHandCard,
  atkDiscardRecordedIf,
  atkAttach: optional(atkAttach, (step) => `Attach ${whatOf(step)} from ${step.source === 'oppDiscard' ? "your opponent's" : 'your'} ${step.source === 'hand' ? 'hand' : 'discard pile'}`),
  atkBenchFromDeckTop: atkBenchFromDeckTop,
  atkBenchFromDiscard: optional(atkBenchFromDiscard, () => 'Put Pokémon from your discard pile onto your Bench'),
  atkBenchFromAnyDiscard,
  atkUnlimitedAttachNextTurn,
  atkDrawPerBench,
  atkReturnSelfToHand,
  atkSourceFromDiscardToBench,
  atkLostZoneSourceAndOppTopSupporter,
  atkCountersOnChosen,
  atkCountersThenCureOpp: optional(atkCountersThenCureOpp, (step) => `Place ${step.count} damage counters on 1 of your opponent's Benched Pokémon`),
  atkCountersPerCounter,
  evolveSelfFromHand,
  abilityStage2OntoBasic,
  abilityEnergyTypeThisTurn,
  atkDiscardAllSpecialEnergy,
  atkOppDeckTopDiscard,
  atkLookAt,
  atkMoveOppCountersAnyWay,
  atkPleaRecover,
  atkRecover: optional(atkRecover, (step) => `Put ${step.what || 'a card'} from your discard pile into your hand`),
  atkShuffleSelf: optional(atkShuffleSelf, () => 'Shuffle this Pokémon and all attached cards into your deck'),
  atkMoveAttachedToBench: optional(atkMoveAttachedToBench, () => 'Move attached Energy and Tools to your Bench, then discard this Pokémon'),
  atkBenchDiscardDamageEach,
  atkPutSelf: optional(atkPutSelf, (step) =>
    step.to === 'hand'
      ? 'Put this Pokémon into your hand'
      : step.to === 'deck'
        ? 'Shuffle this Pokémon into your deck'
        : 'Put this Pokémon on the bottom of your deck'
  ),
  returnSelfToDeckAbility,
  atkLostZoneDeckTop,
  atkLostZoneEnergy,
  atkLostZoneFromDiscard,
  atkCureSelf,
  atkMirrorHeal,
  atkLookTopTake,
  atkDevolveBenchDamage,
  atkGulpBench,
  atkOppDeckTopToPrize,
  atkRevealOwnPrizes,
  atkShuffleOppBench,
  atkOppHandRandomToDeck,
  atkRevealOppHand,
  atkShuffleHandIntoDeck,
  atkDrawNextTurn,
  atkDrawEveryTurn,
  atkDrawPerInPlay,
  atkDraw,
  atkShuffleOppActiveEnergy,
  atkShuffleSelfEnergy,
  atkToolToHand,
  atkOppRevealsKind,
  atkHandToDeckBottom,
  atkHandToDeck,
  atkOpponentAttacksOwn,
  atkSnipeMoveEnergy,
  atkEachShuffleHandCards,
  atkMoveAttachedToNewActive,
  atkShuffleOppEnergy: optional(
    atkShuffleOppEnergy,
    () => "Shuffle all Energy from your opponent's Pokémon into their deck"
  ),
  atkShuffleOppDeck: optional(atkShuffleOppDeck, () => "Have your opponent shuffle their deck"),
  atkShuffleOwnDeck,
  atkChangeType,
  atkDiscardSelfEnergyMillOpp,
  atkDiscardAllSelfEnergyBenchCounters: optional(atkDiscardAllSelfEnergyBenchCounters, (step) => `Discard all ${energyLabel(step)} attached to this Pokémon`),
  atkDiscardSelfEnergyDraw,
  atkDiscardSelfEnergyReduce,
  atkHealBenchSwitch,
  atkCureOppConditions,
  atkKnockOutChoose,
  atkCountersEach,
  atkCountersEachFiltered,
  atkDoubleCountersEach,
  atkHpCap,
  atkMoveAllCounters: optional(atkMoveAllCounters, () => 'Move damage counters'),
  atkMoveCounterBetween,
  atkHandDeckTopSwap,
  atkOpponentPrizeDeckSwap,
  atkKnockOut,
  atkKnockOutAll,
  atkTakePrize,
  atkDiscardOppPokemon,
  atkOppDeckToPrizes,
  atkOppDiscardToPrizes,
  atkPrizesFaceUp,
  atkPrizeDiscovery,
  atkPrizeExchange,
  atkShufflePrizesAndRedraw,
  atkDiscardPrize,
  atkChooseCondition,
  atkOppDiscardOrCondition,
  atkLostZoneOppHandPokemon,
  atkSwapCounters,
  atkCountersUntilHp,
  atkDoubleDefenderCounters,
  atkDiscardOppToolsAndStadium,
  atkCountersByRetreat,
  atkCountersEachChosenType,
  atkDiscardOwnEnergy,
  atkDiscardSelfEnergyEither,
  atkOppBenchTrap,
  atkOppAttachTrap,
  atkOppCoinsTails,
  atkDevolveOwnBench,
  atkMoveToolToOpponent: moveToolToOpponent,
  atkSwapTools: swapToolsWithOpponent,
  atkStealOppTool: stealOppTool,
  atkFaceDownOppEnergy,
  atkMoveCountersFromNamed,
  atkSelfCountersToDefender,
  atkGuessHandCard,
  atkDiscardBenchEnergy,
  atkApplyCondition: optional(atkApplyCondition, (step) => `Leave your opponent's Active Pokémon ${step.condition}`),
  atkDevolve,
  atkBounceOppActive,
  atkBounceOppBench: optional(atkBounceOppBench, () => 'Return your opponent\'s Benched Pokémon to their hand'),
  atkBounceOwnInPlay,
  atkOppPlayLock,
  atkOppAttackLock,
  atkFreezeBoth,
  atkDeferredActiveDamage,
  atkDeferredActiveHeal,
  atkMustUseNextTurn,
  atkDeferredSelfCondition,
  atkTakeAnotherTurn,
  atkShuffleOppAllBench,
  atkBothDrawUntil,
  atkHealEach,
  atkHealCounted,
  atkAddMarker,
  atkDiscardSelfTool,
  atkDiscardSelfAttached,
  atkDiscardStadium,
  atkLockAttack,
  atkHandCardsToDecks,
  atkLookOppDeck,
};

// "Prevent all effects of attacks … done to this Pokémon" (an `effectPrevent` marker on the
// opponent's Active, attack-markers.mjs): the steps that act on that Active do nothing.
const OPP_ACTIVE_EFFECTS = {
  atkGust: () => true,
  atkDiscardOppEnergy: (step) => step.scope === 'active',
  atkDiscardOppEnergyAttachFromDeck: () => true,
  atkDiscardOppTools: (step) => step.scope === 'active',
  atkStealOppTool: () => true,
  atkShuffleOppActive: () => true,
  atkLostZoneOppActive: () => true,
  atkBounceOppActive: () => true,
  atkShuffleOppActiveEnergy: () => true,
  atkAddMarker: (step) => step.target === 'opponentActive',
  atkLockAttack: () => true,
  atkOppDiscardOrCondition: () => true,
  atkApplyCondition: () => true,
  atkFaceDownOppEnergy: () => true,
};

for (const [type, targetsActive] of Object.entries(OPP_ACTIVE_EFFECTS)) {
  const handler = ATTACK_STEP_HANDLERS[type];
  ATTACK_STEP_HANDLERS[type] = (ctx) => {
    const defender = activeOf(ctx.opponent);
    const shielded = Boolean(defender) && targetsActive(ctx.step) && attackEffectShielded(ctx, ctx.opponent, defender);
    return shielded ? skip(ctx, 'effect_prevented') : handler(ctx);
  };
}
