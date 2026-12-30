/**
 * @file Resumable step executor for server-authoritative netcode (Slice 6).
 * Handles trainer, ability, and stadium step execution with suspension at choice points (PendingChoice).
 * Enforces Invariants 6 (no Math.random) and 8 (DOM-free, pure).
 * Covers Edge Cases:
 * - 6: Disconnect mid-choice (choice remains pending in state)
 * - 10: Target re-resolution each step from live state
 * - 11: Choice resolved by wrong player
 * - 12: Choice selection validation (min/max and option set)
 * - 15: Step budget (MAX_STEPS = 200) prevents infinite recursion
 */

import { findCard, discardCardToPlayerZone, moveStackBetweenZones } from '../state.mjs';
import { shuffleInPlace, flipCoin } from '../rng.mjs';
import { isEnergy, isPokemon } from '../cards.mjs';
import { prizesTakenBy } from '../formats.mjs';
import { createPendingChoice } from './pending-choice.mjs';
import { BENCH_LIMIT } from './bench-limit.mjs';
import { normalizeStage } from '../rules/evolution.mjs';
import { activeOf, activesOf, isAttached, isRoot, rootsOf, shownName, topCardOf, topPokemonCard } from '../pokemon-in-play.mjs';
import { becomeFossilPokemon, isFossilItem } from '../rules/fossil.mjs';
import { addConditionInPlay, clearConditions, cureConditions, hasAnyCondition, setPoisonCounters } from '../rules/special-conditions.mjs';
import { poisonCheckupCounters } from '../rules/attack-status.mjs';
import { matchesKind, matchesSearch } from '../rules/search-match.mjs';
import { canLeaveDiscardTo } from '../rules/discard-recovery.mjs';
import { isExCard, isGxCard, isHomebrewVCard, isRuleBoxPokemon, isVCard } from '../rules/card-classify.mjs';
import { cardEffectiveHp, inPlayView } from '../reduce/shared.mjs';
import { parseConditionClause, attackConditionMet } from '../rules/attack-conditions.mjs';
import { buildServerAttackContext } from '../rules/attack-damage-context.mjs';
import { effectTextFor, stepRevealsPicks } from '../rules/reveal-picks.mjs';
import {
  healLocked, addAttackMarker, markerFromTurn, markerUntilTurn,
} from '../rules/attack-markers.mjs';
import { healBlockedByAbility, benchLimitOfSide, sideContextFor, pokemonBarredFromPlay } from '../rules/ability-combat.mjs';
import { attachedEnergyProvides, classifyEnergyEffect, energyMatchesSearchWhat, resolveAttachedEnergyType } from '../rules/energy-effects.mjs';
import {
  isSingleStrikeCard,
  isEvolutionCard,
  stadiumBlocksHealing,
  stadiumBlocksStatusApplicationFor,
} from '../rules/stadium-effects.mjs';
import {
  EXTRA_STEP_HANDLERS,
  rootMatchesTarget,
  specialEnergyShielded,
  attachedCards,
  removeFromZones,
  effectShieldBlocks,
  switchOutBlocked,
  cardEffectShielded,
  playerShieldBlocks,
  pokemonHasType,
} from './trainer-steps.mjs';
import {
  ATTACK_STEP_HANDLERS,
  EXTRA_ENERGY_SELF_GATED,
  stepAttachedEnergySatisfied,
  stepExtraEnergySatisfied,
} from './attack-steps.mjs';
import { applyStadiumSwitchTriggers } from './stadium-trigger-apply.mjs';
import { isDrawLocked } from '../rules/draw-lock.mjs';
import { applyBenchPlayStadium } from '../reduce/attach.mjs';

export { createPendingChoice };
export const MAX_EFFECT_STEPS = 200;

// Step kinds with a case in executeSteps' switch (kept in sync by executor-step-types.test).
export const EXECUTOR_STEP_TYPES = new Set([
  'evolvePreventAbility', 'discardCost', 'discardCostAbility','searchDeck', 'searchAbility', 'search', 'draw',
  'drawAbility', 'drawUntil', 'millItems', 'discardHand', 'handToLostZone', 'discardHandThenDraw', 'shuffleHandThenDraw',
  'ionoShuffle', 'switchOwn', 'switchAbility', 'switch', 'switchOpponent', 'switchOpponentOut',
  'recursion', 'recursionFromDiscardAbility', 'shuffleFromDiscard', 'heal', 'healAmount',
  'healAbility', 'coinFlip', 'coinDraw', 'returnTool', 'shuffleOwnPokemon', 'revealHand',
  'drawIfNoSupporter', 'putHandToDeck', 'peekReturn', 'peekDiscard', 'benchRestored',
  'fossilBench', 'applyStatus', 'statusAbility', 'recoverEnergy', 'recoverFromDiscard',
  'attachAbility', 'attachFromDiscard', 'turnEnds',
]);

// Attack steps whose only target is the opponent's Active Pokémon (or, with the listed
// scope/target, can be): what an effect-shield special Energy prevents.
const OPPONENT_ACTIVE_STEPS = new Set([
  'atkLostZoneOppActive',
  'atkShuffleOppActive',
  'atkShuffleOppActiveEnergy',
  'atkBounceOppActive',
  'atkChooseCondition',
  'atkGust',
  'atkMoveAllCounters',
  'atkCureOppConditions',
  'atkDoubleDefenderCounters',
]);
const OPPONENT_ACTIVE_SCOPED_STEPS = new Set(['atkDiscardOppEnergy', 'atkDiscardOppTools', 'atkDevolve']);
const OPPONENT_ACTIVE_TARGETED_STEPS = new Set(['atkAddMarker', 'atkHpCap', 'atkChangeType']);
const OPPONENT_ACTIVE_MOVE_FROM_STEPS = new Set(['atkMoveEnergy', 'atkLostZoneEnergy']);

function targetsOpponentActiveOnly(step) {
  if (OPPONENT_ACTIVE_STEPS.has(step.type)) return true;
  if (OPPONENT_ACTIVE_SCOPED_STEPS.has(step.type)) return step.scope === 'active';
  if (OPPONENT_ACTIVE_TARGETED_STEPS.has(step.type)) return step.target === 'opponentActive';
  if (OPPONENT_ACTIVE_MOVE_FROM_STEPS.has(step.type)) return step.from === 'opponentActive';
  return false;
}

// Ability step kinds whose only target is the opponent's Active Pokémon: what Fusion
// Strike Energy's "prevent all effects of your opponent's Pokémon's Abilities" stops.
function targetsOpponentActiveAbilityOnly(step) {
  if (step.type === 'statusAbility') return step.target === 'opponent' || step.target === 'opponentActive';
  if (step.type === 'applyStatus') return step.target === 'opponentActive';
  if (step.type === 'switchAbility' || step.type === 'switchOwn' || step.type === 'switch') {
    return step.target === 'opponent';
  }
  return false;
}

// Rocky Fighting / Mist / Wash Water / Wonder Energy (audit SE5): "Prevent all effects of
// attacks used by your opponent's Pokémon done to the Pokémon this card is attached to."
function opponentActiveEffectShielded(draft, opponent) {
  const active = activeOf(opponent);
  return Boolean(active) && specialEnergyShielded(opponent, active, 'effect', draft.stadium);
}

// Fusion Strike Energy: same shape, for the opponent's Abilities; also an Ability shield on that
// side ("Prevent all effects of your opponent's Pokémon's Abilities done to this Pokémon", I219).
function opponentActiveAbilityShielded(draft, opponent) {
  const active = activeOf(opponent);
  if (!active) return false;
  return (
    specialEnergyShielded(opponent, active, 'ability', draft.stadium) ||
    cardEffectShielded(draft, { owner: opponent, root: active, source: 'Ability' })
  );
}

/**
 * The printed limits a healAmount step carries (trainer-effects healTargetConditions): a
 * Pokémon-GX, a Rule Box Pokémon, at least N Energy attached, any Energy of a type attached, or N HP or less left.
 */
function healTargetAllowed(draft, player, root, step) {
  const sideCards = [...(player.zones.active || []), ...(player.zones.bench || [])];
  const top = topPokemonCard(sideCards, root) || root;
  if (step.subtypes?.includes('gx') && !isGxCard(top)) return false;
  if (step.subtypes?.includes('ex') && !isExCard(top) && !isHomebrewVCard(top)) return false;
  if (step.ruleBox && !isRuleBoxPokemon(top)) return false;
  const energies = (step.minEnergy || step.energyType)
    ? sideCards.filter((c) => c.attachedTo === root.instanceId && isEnergy(c))
    : [];
  if (step.minEnergy && energies.length < step.minEnergy) return false;
  // By what the Energy provides, not its one resolved type: Legacy Energy provides every type.
  if (step.energyType && !energies.some((e) => attachedEnergyProvides(e, step.energyType))) {
    return false;
  }
  if (step.maxRemainingHp != null) {
    const remaining = cardEffectiveHp(draft, root, player.playerId) - (root.damage || 0);
    if (remaining > step.maxRemainingHp) return false;
  }
  return true;
}

/** A player's Bench limit (benchLimitOfSide: Stadiums, Eternal Zone, Roadblock). */
function benchLimitOf(draft, player) {
  return player?.playerId ? benchLimitOfSide(sideContextFor(draft, player.playerId)) : 5;
}

/** Whether executeSteps has a handler for a step kind (switch case or handler table). */
export function isExecutableStepType(type) {
  return (
    EXECUTOR_STEP_TYPES.has(type) ||
    Object.hasOwn(EXTRA_STEP_HANDLERS, type) ||
    Object.hasOwn(ATTACK_STEP_HANDLERS, type)
  );
}

/**
 * Whether a card can satisfy a discard-cost Energy-type filter. Basic Energy
 * cards carry their type in the printed name ("Fire Energy"); some printings
 * also set `types`. A null/empty filter matches any card.
 *
 * @param {object} card
 * @param {string[]|null|undefined} energyTypes lowercase type names
 * @returns {boolean}
 */
export function matchesEnergyTypeFilter(card, energyTypes) {
  if (!Array.isArray(energyTypes) || energyTypes.length === 0) return true;
  const name = String(card?.name || '').toLowerCase();
  const types = (Array.isArray(card?.types) ? card.types : []).map((t) =>
    String(t).toLowerCase()
  );
  return energyTypes.some((type) => {
    const t = String(type).toLowerCase();
    return types.includes(t) || name.includes(t);
  });
}

// "except Pokémon-GX or Pokémon-EX" (Electrode-GX Extra Energy Bomb): the printed suffix is
// case-sensitive — "EX" is the XY-era rule box, "ex" the Scarlet & Violet / EX-era one.
const RULE_BOX_SUFFIX = { GX: /[- ]GX$/, EX: /[- ]EX$/, ex: /[- ]ex$/ };

function hasRuleBoxKind(player, root, kind) {
  const zone = [...(player.zones.active || []), ...(player.zones.bench || [])];
  const name = String((topPokemonCard(zone, root) || root).name || '');
  return Boolean(RULE_BOX_SUFFIX[kind]?.test(name));
}

// An attachFromDiscard step's printed Energy ("a {W} Energy card") and the Pokémon it may go onto
// ("1 of your Pokémon V"), before an Ability's own self/other limits and a repeated attach's progress.
const discardEnergyFits = (card, step) =>
  String(card.name || '').toLowerCase().includes('energy') &&
  matchesSearch(card, step.energy || 'Basic Energy') &&
  matchesEnergyTypeFilter(card, step.energyTypes?.length ? step.energyTypes : step.energyType ? [step.energyType] : null);

// Coalossal Tar Engine ("a {R} Energy card, a {F} Energy card, or 1 of each"): the printed type an
// Energy fills that no earlier attach of the same activation used, or null when none is left.
const freeEnergyTypeSlot = (card, step, usedTypes = []) =>
  (step.energyTypes || []).find((type) => !usedTypes.includes(type) && matchesEnergyTypeFilter(card, [type])) ?? null;

const attachFromDiscardTargets = (player, step) =>
  rootsOf(player).filter(
    (root) =>
      rootMatchesTarget(player, root, step.target) &&
      !(step.excludeKinds || []).some((kind) => hasRuleBoxKind(player, root, kind))
  );

/** Whether an attachFromDiscard step has an Energy to attach and a Pokémon to take it (Melony). */
export function canAttachFromDiscard(player, step) {
  if (!player || !step) return true;
  return (
    (player.zones?.discard || []).some((card) => discardEnergyFits(card, step)) &&
    attachFromDiscardTargets(player, step).length > 0
  );
}

const ORDINALS = ['1st', '2nd', '3rd', '4th', '5th'];

// "up to 2 Basic Pokémon or 1 Evolution Pokémon": keep only the picks that fit the branch the
// first pick chose, up to that branch's count.
function pickAlternativeBranch(deck, selection, alternatives) {
  const cardOf = (id) => deck.find((c) => c.instanceId === id);
  const firstCard = cardOf(selection[0]);
  const branch = firstCard && alternatives.find((alt) => matchesKind(firstCard, alt));
  if (!branch) return [];
  return selection
    .filter((id) => {
      const card = cardOf(id);
      return card && matchesKind(card, branch);
    })
    .slice(0, branch.count);
}

// X-Boot "a Basic {P} Energy card, a Basic {M} Energy card, or 1 of each": the listed type a
// Basic Energy card counts as, or null. A deck-loaded Energy card often has no `types`, only
// its name ("Basic Metal Energy"), so the type is matched the way deck searches match it.
function oneEachTypeOf(card, types) {
  if (!matchesSearch(card, 'Basic Energy')) return null;
  return types.find((type) => energyMatchesSearchWhat(card, `Basic ${type} Energy`)) ?? null;
}

// Keeps the first pick of each listed type.
function keepOnePerType(deck, selection, types) {
  const seen = new Set();
  return selection.filter((id) => {
    const type = oneEachTypeOf(deck.find((c) => c.instanceId === id), types);
    if (type == null || seen.has(type)) return false;
    seen.add(type);
    return true;
  });
}

// "up to 3 different Item cards" (Ball Guy): keep the first pick of each name.
function keepDistinctNames(deck, selection) {
  const seen = new Set();
  return selection.filter((id) => {
    const name = String(deck.find((c) => c.instanceId === id)?.name || '').toLowerCase();
    if (seen.has(name)) return false;
    seen.add(name);
    return true;
  });
}

// "up to 3 Pokémon of different types" (Sabrina & Brycen): keep each pick that can still be given
// a type no other kept pick uses (a dual-type Pokémon may count as either of its types).
function keepDistinctTypes(deck, selection) {
  const kept = [];
  for (const id of selection) {
    const typesOf = (cardId) => {
      const card = deck.find((c) => c.instanceId === cardId);
      // A Basic Energy card's type is the Energy it provides (Crispin); its `types` is often empty.
      // 'Colorless' is the resolver's "unknown" answer: no Basic Energy provides it.
      const types = isEnergy(card) ? [resolveAttachedEnergyType(card)].filter((t) => t !== 'Colorless') : card?.types || [];
      return types.map((t) => String(t).toLowerCase());
    };
    // A card whose types have not loaded cannot be checked; it is kept (matchesHpCap's rule).
    const types = [...kept, id].map(typesOf).filter((list) => list.length > 0);
    if (canAssignDistinctTypes(types)) kept.push(id);
  }
  return kept;
}

function canAssignDistinctTypes(typeLists, used = new Set()) {
  if (typeLists.length === 0) return true;
  const [first, ...rest] = typeLists;
  return first.some((type) => !used.has(type) && canAssignDistinctTypes(rest, new Set([...used, type])));
}

function opponentBenchIsEvolved(player, root) {
  const top = topCardOf(player, root);
  if (top !== root) return true;
  const stage = normalizeStage(top.stage);
  return Boolean(stage) && stage !== 'Basic';
}

// "Mega Evolution Pokémon ex": printed as "Mega <name> ex" (rootMatchesTarget reads the same name).
function isMegaExName(card) {
  return /^mega .* ex$/i.test(String(card?.name || '').trim());
}

// A drawUntil target descriptor (design 035 slice 8), a numeric back-compat read,
// or the 5-card default.
function drawUntilTargetFor(target, opponent) {
  if (target && typeof target === 'object') {
    if (target.kind === 'opponentHand') return (opponent?.zones?.hand || []).length;
    if (target.kind === 'opponentHandPlus') {
      return (opponent?.zones?.hand || []).length + (target.n || 1);
    }
    if (target.kind === 'fixed') return target.n ?? 5;
    return 5;
  }
  return typeof target === 'number' ? target : 5;
}

// Whether a drawUntil step's bonus target applies (Lillie, Grusha, Cynthia's
// Ambition, Team Rocket's Ariana).
function drawUntilBonusApplies(when, draft, player) {
  switch (when) {
    case 'firstTurn':
      return (draft.turn?.number ?? 99) <= 2;
    case 'noEnergyAttached':
      return rootsOf(player).every(
        (root) =>
          ![...(player.zones.active || []), ...(player.zones.bench || [])].some(
            (c) => c.attachedTo === root.instanceId && isEnergy(c)
          )
      );
    case 'koedLastTurn':
      return Boolean(player.flags?.koedLastOppTurn);
    case 'teamRocketInPlay':
      return rootsOf(player).every((root) => {
        const zone = [...(player.zones.active || []), ...(player.zones.bench || [])];
        const top = topPokemonCard(zone, root);
        return /team rocket[’']s/i.test(String(top?.name || ''));
      });
    default:
      return false;
  }
}

// Friend Ball: "a Pokémon with the same type as 1 of your opponent's Pokémon in play" — the types
// of each in-play Pokémon as it is now (its top card).
function inPlayTypes(player) {
  const zone = [...(player?.zones?.active || []), ...(player?.zones?.bench || [])];
  const types = new Set();
  for (const root of zone.filter(isRoot)) {
    for (const t of (topPokemonCard(zone, root) || root).types || []) types.add(String(t).toLowerCase());
  }
  return types;
}

/** Lowercase names of a player's Pokémon in play, by top card (Love Ball, Repeat Ball). */
function inPlayNames(player) {
  const zone = [...(player?.zones?.active || []), ...(player?.zones?.bench || [])];
  return new Set(
    zone.filter(isRoot).map((root) => String((topPokemonCard(zone, root) || root).name || '').toLowerCase())
  );
}

export function attachToRoot(player, card, root, events) {
  // `from` lets the command tail run the hand-attach triggers (design 075 slice 15).
  let from = null;
  for (const zoneId of ['deck', 'discard', 'hand']) {
    const zone = player.zones[zoneId] || [];
    const i = zone.indexOf(card);
    if (i < 0) continue;
    zone.splice(i, 1);
    from = zoneId;
  }
  card.attachedTo = root.instanceId;
  const rootZone = (player.zones.active || []).includes(root) ? player.zones.active : player.zones.bench;
  rootZone.push(card);
  events.push({
    type: 'cardAttached',
    instanceId: card.instanceId,
    targetInstanceId: root.instanceId,
    playerId: player.playerId,
    ...(from ? { from } : {}),
  });
}

/**
 * Normalizes coin branch steps into an array.
 */
const ABILITY_STATUS_CONDITIONS = {
  asleep: 'Asleep',
  burned: 'Burned',
  confused: 'Confused',
  paralyzed: 'Paralyzed',
  poisoned: 'Poisoned',
};

// Maps a parseAbility statusAbility step onto the executor's vocabulary, the way the
// legacy client reads it (chat-buttons statusAbility): 'opponent' is the opponent's
// Active, anything else the user's own Active. Returns null when no condition parsed.
function normalizeStatusAbilityStep(step) {
  const condition = ABILITY_STATUS_CONDITIONS[String(step.status || '').toLowerCase()];
  if (!condition) return null;
  const listed = Array.isArray(step.statuses) ? step.statuses.map((word) => ABILITY_STATUS_CONDITIONS[String(word).toLowerCase()]).filter(Boolean) : [];
  return {
    target:
      step.target === 'bothActiveAll'
        ? 'bothActiveAll'
        : step.target === 'opponent' || step.target === 'opponentActive'
          ? 'opponentActive'
          : 'self',
    condition,
    conditions: listed.length > 0 ? listed : [condition],
    coinFlip: Boolean(step.coinFlip),
  };
}

/** A printed "If <board condition>, …" gate on an attack step, read as the attack reads it. */
function attackBoardConditionHolds(draft, { playerId, oppId, sourceCard, clause }) {
  const condition = parseConditionClause(clause);
  if (!condition) return false;
  const attacker = (sourceCard && findCard(draft, sourceCard.instanceId)?.card) || sourceCard || null;
  const defender = activeOf(draft.players[oppId]);
  return attackConditionMet(
    condition,
    buildServerAttackContext(draft, {
      attackerPlayerId: playerId,
      defenderPlayerId: oppId,
      attacker,
      defender,
      attackerView: attacker ? inPlayView(draft, attacker) : null,
      defenderView: defender ? inPlayView(draft, defender) : null,
    })
  );
}

function normalizeSteps(branch) {
  if (!branch) return [];
  if (Array.isArray(branch)) return branch;
  if (typeof branch === 'object' && branch.type) return [branch];
  return [];
}

/**
 * Executes or resumes a sequence of effect steps.
 *
 * @param {object} draft Cloned GameState
 * @param {object} params
 * @param {Array} params.steps Effect step descriptors
 * @param {number} [params.fromStepIndex=0] Starting step index
 * @param {string} params.effectType 'trainer' | 'ability' | 'stadium'
 * @param {object} params.sourceCard Card initiating effect
 * @param {string} params.playerId Absolute player ID of actor
 * @param {object} params.activeRng PRNG instance
 * @param {Array} [params.events=[]] Array to collect emitted events
 * @param {Array<number>|null} [params.selection=null] Resolved instanceIds if resuming
 * @param {object} [params.context={}] Additional context across steps
 * @param {object} [params.budget={ count: 0 }] Step counter for loop detection
 * @returns {{ pendingChoice: object|null, completed: boolean }}
 */
export function executeSteps(draft, {
  steps = [],
  fromStepIndex = 0,
  effectType,
  sourceCard,
  playerId,
  activeRng,
  events = [],
  selection = null,
  context = {},
  budget = { count: 0 },
}) {
  const player = draft.players[playerId];
  if (!player) return { pendingChoice: null, completed: true };

  const oppId = Object.keys(draft.players || {}).find((id) => id !== playerId);
  const opponent = oppId ? draft.players[oppId] : null;
  // What prompts call the source: an attacking Pokémon by the name on top of its stack.
  const sourceTitle = shownName(draft, sourceCard);
  // "This Pokémon": an Ability is used from the card that prints it, which sits on the Pokémon.
  const selfRootId = sourceCard?.attachedTo ?? sourceCard?.instanceId;

  // "Your turn ends": the caller ends the turn once the whole effect has resolved. Kept on the
  // context so it survives a choice resume (Mega Evolution through Grand Tree, then a Stage 2 pick).
  const requestTurnEnd = () => {
    if (context.turnEnds) return;
    context.turnEnds = true;
    events.push({ type: 'turnEndRequested', playerId, instanceId: sourceCard?.instanceId });
  };

  let currentSelection = selection;
  // A `cost` step ("… you may discard X. If you do, …") that skipped stops the rest of the effect.
  let costEventsFrom = null;
  // Where the step before this one began in `events`: a `requiresPrevious` step ("If you do, draw
  // 3 cards", Melony) runs only when that step did not skip. Kept on the context, so a step that
  // resumes after a choice keeps the answer it had when it first ran.
  let stepEventsFrom = null;

  for (let idx = fromStepIndex; idx < steps.length; idx++) {
    if (costEventsFrom != null && events.slice(costEventsFrom).some((e) => e.type === 'effectStepSkipped')) {
      return { pendingChoice: null, completed: true };
    }
    costEventsFrom = steps[idx]?.cost ? events.length : null;
    if (stepEventsFrom != null) {
      context.previousStepSkipped = events.slice(stepEventsFrom).some((e) => e.type === 'effectStepSkipped');
    }
    stepEventsFrom = events.length;
    if (steps[idx]?.requiresPrevious && context.previousStepSkipped) {
      events.push({ type: 'effectStepSkipped', reason: 'previous_step_skipped', step: steps[idx].type });
      continue;
    }
    budget.count++;
    // Edge Case 15: Step budget check to prevent infinite loops
    if (budget.count > MAX_EFFECT_STEPS) {
      events.push({
        type: 'effectLoopAborted',
        reason: 'step_budget_exceeded',
        stepCount: budget.count,
        source: sourceTitle,
      });
      return { pendingChoice: null, completed: true };
    }

    const step = steps[idx];
    if (!step) continue;

    // "If you attached Energy … in this way" bonuses (I93): remember the attach across resumes.
    const lastAttach = events.findLast((e) => e.type === 'cardAttached');
    // Joltik Jolting Charge: "For each Energy card attached, …" counts every attach of the effect.
    const attachedIds = events.filter((e) => e.type === 'cardAttached' && e.playerId === playerId).map((e) => e.instanceId);
    if (attachedIds.length > 0) context.attachedIds = [...new Set([...(context.attachedIds || []), ...attachedIds])];
    if (lastAttach) {
      context.attachedEnergy = true;
      context.attachedTargetId = lastAttach.targetInstanceId;
    }
    // "remove … damage counters from that Pokémon" (Super Potion): the paid cost's host.
    const lastCostHost = events.findLast((e) => e.type === 'ownEnergyCostPaid' && e.playerId === playerId);
    if (lastCostHost) context.costHostId = lastCostHost.hostInstanceId;
    // "the Pokémon you evolved in this way" (Red & Blue): remember the evolve across resumes.
    const lastEvolve = events.findLast((e) => e.type === 'pokemonEvolved' && e.playerId === playerId);
    if (lastEvolve) context.evolvedRootId = lastEvolve.targetInstanceId;
    // Mega Dimension: "That player's turn then ends" follows only when a Pokémon evolved.
    if (step.requiresEvolve && !context.evolvedRootId) {
      events.push({ type: 'effectStepSkipped', reason: 'nothing_evolved', step: step.type });
      continue;
    }
    if (step.requiresAttach && !context.attachedEnergy) {
      events.push({ type: 'effectStepSkipped', reason: 'nothing_attached', step: step.type });
      continue;
    }
    // Dunsparce Strike and Run: only after this attack's own search put a Pokémon on the Bench.
    if (step.requiresBenchedThisAttack && !draft.attackBenchedFromDeck) {
      events.push({ type: 'effectStepSkipped', reason: 'nothing_benched', step: step.type });
      continue;
    }
    // "Discard an Energy from this Pokémon. If you do, …" (Swing and Skedaddle): the printed
    // discard must have moved an Energy this attack.
    if (
      step.requiresEnergyDiscard &&
      !draft.attackEnergyDiscarded &&
      !events.some((e) => e.type === 'cardMoved' && e.reason === 'attack-energy-discard' && e.playerId === playerId)
    ) {
      events.push({ type: 'effectStepSkipped', reason: 'nothing_discarded', step: step.type });
      continue;
    }
    // GX "If this Pokémon has at least N extra Energy attached to it, …" (Tropical Hour-GX).
    if (
      effectType === 'attackSteps' &&
      step.requiresExtraEnergy &&
      !EXTRA_ENERGY_SELF_GATED.has(step.type) &&
      !stepExtraEnergySatisfied({ draft, player, sourceCard, step })
    ) {
      events.push({ type: 'effectStepSkipped', reason: 'extra_energy_unmet', step: step.type });
      continue;
    }
    // Jet Headbutt: "If this Pokémon has any {F} Energy attached, …".
    if (
      effectType === 'attackSteps' &&
      step.requiresAttachedEnergy &&
      !stepAttachedEnergySatisfied({ draft, player, sourceCard, step })
    ) {
      events.push({ type: 'effectStepSkipped', reason: 'attached_energy_unmet', step: step.type });
      continue;
    }
    // Hypno Spiral Aura: "If the Defending Pokémon isn't Knocked Out by the damage from this
    // attack"; Scizor Accelerate: "If the Defending Pokémon is Knocked Out by this attack".
    // The Defending Pokémon itself, not a Bench Knock Out from the same attack's spread.
    const defenderId = context.attack?.tail?.defenderId;
    // Design 075 slice 9: the Knockout may still be queued (the attack's own
    // effects run first, ruling 1925) — pending lethality counts as Knocked Out.
    const queuedDefenderKo =
      Array.isArray(draft.__pendingAttackKos) &&
      draft.__pendingAttackKos.some((entry) => entry.victimId === defenderId);
    if (
      queuedDefenderKo ||
      events.some((e) => e.type === 'pokemonKnockedOut' && e.playerId === oppId && (defenderId == null || e.instanceId === defenderId))
    ) {
      context.defenderKnockedOut = true;
    }
    if (step.requiresDefenderSurvived && context.defenderKnockedOut) {
      events.push({ type: 'effectStepSkipped', reason: 'defender_knocked_out', step: step.type });
      continue;
    }
    if (step.requiresDefenderKnockedOut && !context.defenderKnockedOut) {
      events.push({ type: 'effectStepSkipped', reason: 'defender_not_knocked_out', step: step.type });
      continue;
    }
    // "If you did any damage with this attack, …" (Centiskorch VMAX G-Max Centiferno): damage to the
    // Defending Pokémon or the Bench.
    if (step.requiresDamageDealt && !(context.attack?.tail?.dmgDealt > 0 || context.attack?.tail?.benchDealt > 0)) {
      events.push({ type: 'effectStepSkipped', reason: 'no_damage_dealt', step: step.type });
      continue;
    }
    // "… put it onto that Pokémon. If you do, put 1 damage counter on this Pokémon."
    // (Spiritomb Darkness Grace): the follow-up runs only when the search-evolve evolved.
    if (step.requiresEvolved && !events.some((e) => e.type === 'pokemonEvolved' && e.playerId === playerId)) {
      events.push({ type: 'effectStepSkipped', reason: 'nothing_evolved', step: step.type });
      continue;
    }
    if (
      effectType === 'attackSteps' &&
      step.boardCondition &&
      !attackBoardConditionHolds(draft, { playerId, oppId, sourceCard, clause: step.boardCondition })
    ) {
      events.push({ type: 'effectStepSkipped', reason: 'condition_unmet', step: step.type });
      continue;
    }
    if (
      effectType === 'attackSteps' &&
      targetsOpponentActiveOnly(step) &&
      opponentActiveEffectShielded(draft, opponent)
    ) {
      events.push({ type: 'effectStepSkipped', reason: 'effect_shield', step: step.type });
      continue;
    }
    // Fusion Strike Energy: an opponent's Ability may not affect its host (status,
    // switch-in, and the counter steps' own handlers).
    if (
      effectType === 'ability' &&
      targetsOpponentActiveAbilityOnly(step) &&
      opponentActiveAbilityShielded(draft, opponent)
    ) {
      events.push({ type: 'effectStepSkipped', reason: 'ability_shield', step: step.type });
      continue;
    }
    // "Discard a card from your hand. If you do, …" (design 036 A11): the hand cost was paid.
    if (events.some((e) => e.handCost && e.playerId === playerId)) context.handCostPaid = true;
    if (step.requiresHandCost && !context.handCostPaid) {
      events.push({ type: 'effectStepSkipped', reason: 'hand_cost_unpaid', step: step.type });
      continue;
    }
    // "Discard any Stadium card in play. If you do, …" (Haxorus Grind Up).
    if (events.some((e) => e.type === 'abilityStadiumDiscarded')) context.stadiumDiscarded = true;
    if (step.requiresStadiumDiscard && !context.stadiumDiscarded) {
      events.push({ type: 'effectStepSkipped', reason: 'no_stadium_discarded', step: step.type });
      continue;
    }

    // I219: an Ability shield on the other side stops this Item/Supporter/Ability/Stadium effect.
    const shieldedTarget = (side, root) =>
      effectShieldBlocks({ draft, player, effectType, sourceCard, events }, side, root);
    // Iron Burden: the side's Active Pokémon holds a Tool that forbids Ability/Trainer switch-outs.
    const switchLocked = (side, root) => switchOutBlocked({ draft, effectType, sourceCard }, side, root);
    // An option that is a frozen side's Active Pokémon or a card attached to it.
    const frozenPick = (opt) =>
      Object.values(draft.players || {}).some((side) => {
        const host = (side.zones?.active || []).find(
          (c) => c.instanceId === opt.instanceId || (isAttached(opt) && c.instanceId === opt.attachedTo)
        );
        return Boolean(host) && isRoot(host) && shieldedTarget(side, host);
      });

    // Handle choice resumption for the current step
    const stepSelection = currentSelection;
    currentSelection = null; // Consume selection for the resumed step

    // A hand-attach ability (Quaquaval Energy Carnival) runs the attachFromHand handler; the
    // other attachAbility forms stay on the switch below.
    const handlerType =
      step.type === 'attachAbility' && step.fromHand && !step.triggeredByAttach ? 'attachFromHand' : step.type;
    const extraHandler = EXTRA_STEP_HANDLERS[handlerType] || ATTACK_STEP_HANDLERS[handlerType];
    if (extraHandler) {
      const memoKey = `${idx}:${step.type}`;
      const choice = extraHandler({
        draft,
        step,
        player,
        opponent,
        playerId,
        sourceCard,
        // I219: which card-effect shields apply (an Item/Supporter played, an Ability, a Stadium).
        effectType,
        activeRng,
        events,
        // Design 059: whether the cards this step takes into the hand may be named in events.
        revealsPicks: stepRevealsPicks(step, effectTextFor({ effectType, sourceCard: inPlayView(draft, sourceCard), context })),
        selection: stepSelection,
        memo: context[memoKey],
        // Joltik Jolting Charge: how many cards this effect attached (across resumes).
        attachedThisEffect: (context.attachedIds || []).length,
        // An effect that ends the turn once it resolves (Mega Evolution put onto a Pokémon).
        requestTurnEnd,
        // Runs `more` right after this step (a Supporter's effect used as an attack's, design
        // 036 E). The widened list rides on later resume tokens.
        insertSteps: (more) => {
          steps = [...steps.slice(0, idx + 1), ...more, ...steps.slice(idx + 1)];
        },
        // Mega Darkrai ex Transmission: "If you do, switch that Pokémon to the Active Spot" reads the Pokémon attached to.
        setAttachedRoot: (instanceId) => {
          context.searchAttachedRootId = instanceId;
        },
        // Sabrina's Suggestion: the copied Supporter's own text decides what its picks reveal.
        setEffectText: (text) => {
          context.effectText = text;
        },
        ask: ({ player: chooser = playerId, prompt, options, min, max, memo = {}, lookOnly = false }) => {
          // Temporal Freeze: a frozen Active Pokémon (and what is attached to it) is not offered.
          const allowed = options.filter((opt) => !frozenPick(opt));
          if (allowed.length < options.length) {
            events.push({ type: 'effectStepSkipped', reason: 'effect_shield', step: step.type });
            if (allowed.length === 0) return null;
            options = allowed;
            if (min > allowed.length) min = allowed.length;
            if (max > allowed.length) max = allowed.length;
          }
          context[memoKey] = memo;
          return createPendingChoice({
            player: chooser,
            prompt,
            source: sourceTitle,
            options,
            min,
            max,
            cancellable: min === 0,
            lookOnly,
            stateVersion: draft.stateVersion,
            stepIndex: idx,
            resumeToken: {
              effectType,
              sourceInstanceId: sourceCard?.instanceId,
              initiatorPlayerId: playerId,
              stepIndex: idx,
              steps,
              context,
              budgetCount: budget.count,
            },
          });
        },
      });
      if (choice) return { pendingChoice: choice, completed: false };
      delete context[memoKey];
      continue;
    }

    switch (step.type) {
      case 'evolvePreventAbility': {
        // Mist Concealment: the holder takes no attack damage or effects during the opponent's next turn.
        const holder = findCard(draft, sourceCard?.instanceId)?.card;
        if (!holder) break;
        // Attack markers are read from the in-play base card; topId ties them to the evolved holder.
        let base = holder;
        while (isAttached(base) && findCard(draft, base.attachedTo)?.card) {
          base = findCard(draft, base.attachedTo).card;
        }
        const turn = draft.turn?.number || 1;
        const markerWindow = {
          fromTurn: markerFromTurn('opponentNextTurn', turn),
          untilTurn: markerUntilTurn('opponentNextTurn', turn),
          topId: holder.instanceId,
        };
        addAttackMarker(base, { kind: 'incomingPrevent', filter: null, ...markerWindow });
        addAttackMarker(base, { kind: 'effectPrevent', filter: null, ...markerWindow });
        break;
      }

      case 'discardCost':
      case 'discardCostAbility': {
        if (stepSelection) {
          // Resume: discard the selected cards
          const hand = player.zones.hand || [];
          const discarded = [];
          for (const sId of stepSelection) {
            const hIdx = hand.findIndex((c) => c.instanceId === sId);
            if (hIdx >= 0) {
              const [c] = hand.splice(hIdx, 1);
              discardCardToPlayerZone(player, c);
              discarded.push(c);
            }
          }
          events.push({
            type: 'cardsDiscarded',
            playerId,
            cards: discarded.map((c) => ({ instanceId: c.instanceId, name: c.name })),
          });
          // The same card's recovery never takes back what paid for it (rulings 1179, 1056, 981).
          context.costPaidIds = [...(context.costPaidIds || []), ...discarded.map((c) => c.instanceId)];
          break;
        }

        // Needs input: prompt player to discard N cards. An Energy-discard cost
        // (`energyOnly`) must not offer a non-Energy card just because the cost
        // names a type loosely ("discard an Energy card").
        const candidates = (player.zones.hand || []).filter(
          (c) =>
            c.instanceId !== sourceCard?.instanceId &&
            matchesEnergyTypeFilter(c, step.energyTypes) &&
            (!step.energyOnly || isEnergy(c)) &&
            (!step.basicOnly || classifyEnergyEffect(c) === 'basic') &&
            (!step.what || matchesSearch(c, step.what)) &&
            matchesEnergyTypeFilter(c, step.pokemonTypes) &&
            (step.tagFilter !== 'single-strike' || isSingleStrikeCard(c))
        );
        const count = step.count || 1;
        // "Discard up to 3 cards … (You must discard at least 1 card.)" (Serena): `min` < `count`.
        const minCount = Math.min(step.min ?? count, count);
        // A discard cost the hand cannot pay must never open a min/max choice over
        // fewer options: `resolveChoice` rejects any selection below `min`, so the
        // choice could never be resolved and every later command would answer
        // `waiting_for_choice` (Prism Tower with one card in hand soft-locked the match).
        if (candidates.length < minCount) {
          events.push({
            type: 'effectStepSkipped',
            reason: 'not_enough_cards_to_discard',
            required: minCount,
            available: candidates.length,
          });
          // Abort the rest of the effect: the cost is unpayable, and "if you do"
          // effects must not resolve what follows the unpaid cost.
          return { pendingChoice: null, completed: true };
        }
        const choice = createPendingChoice({
          player: playerId,
          prompt: `${sourceTitle || 'Trainer'}: Discard ${minCount < count ? `up to ${count}` : count} card${count > 1 ? 's' : ''} from your hand`,
          source: sourceTitle,
          options: candidates,
          min: minCount,
          max: Math.min(count, candidates.length),
          cancellable: false,
          stateVersion: draft.stateVersion,
          stepIndex: idx,
          resumeToken: {
            effectType,
            sourceInstanceId: sourceCard?.instanceId,
            initiatorPlayerId: playerId,
            stepIndex: idx,
            steps,
            context,
            budgetCount: budget.count,
          },
        });
        return { pendingChoice: choice, completed: false };
      }

      case 'searchDeck':
      case 'searchAbility':
      case 'search': {
        const what = step.what || step.searchTarget || 'card';
        // Ability parser emits 'Bench' (legacy client contract); trainers emit 'bench'.
        const dest = String(step.destination || 'hand').toLowerCase();
        // "If you go second and it's your first turn, search for N … instead of 1" (Jasmine).
        const goingSecondCount = step.countIf?.goingSecondFirstTurn;
        const maxCount = step.countFromOppHandEnergy
          ? (opponent?.zones?.hand || []).filter(isEnergy).length
          : step.countFromOppPrizesTaken
            ? prizesTakenBy(opponent)
            : goingSecondCount && draft.turn?.number === 2 ? goingSecondCount : step.count || 1;
        if (step.countFromOppHandEnergy && maxCount === 0) {
          events.push({ type: 'effectStepSkipped', reason: 'no_energy_in_opponent_hand' });
          break;
        }
        if (step.countFromOppPrizesTaken && maxCount === 0) {
          events.push({ type: 'effectStepSkipped', reason: 'opponent_has_taken_no_prizes' });
          break;
        }
        const nameFilter = step.nameFilter
          ? String(step.nameFilter).toLowerCase()
          : null;
        const evolvesFrom = step.evolvesFrom ? String(step.evolvesFrom).toLowerCase() : null;
        const opponentTypes = step.sameTypeAsOpponent ? inPlayTypes(opponent) : null;
        const opponentNames = step.sameNameAsOpponent ? inPlayNames(opponent) : null;
        const oneEachOf = step.oneEachOf || null;
        const ownNames = step.sameNameInPlay ? inPlayNames(player) : null;
        const cardMatches = (c) =>
          (oneEachOf ? oneEachTypeOf(c, oneEachOf) != null : matchesKind(c, { what, exclude: step.exclude })) &&
          (!opponentNames || opponentNames.has(String(c?.name || '').toLowerCase())) &&
          (!nameFilter || String(c?.name || '').toLowerCase().includes(nameFilter)) &&
          (!ownNames || ownNames.has(String(c?.name || '').toLowerCase())) &&
          (!evolvesFrom || String(c?.evolvesFrom || '').toLowerCase() === evolvesFrom) &&
          (!opponentTypes || (c?.types || []).some((t) => opponentTypes.has(String(t).toLowerCase()))) &&
          !(dest === 'bench' && pokemonBarredFromPlay(draft, playerId, c));

        const attachKey = `${idx}:searchAttach`;
        const attachRoots = () =>
          rootsOf(player).filter((c) => {
            if (!step.attachTarget) return true;
            if (step.attachTarget === 'evolved') return c.instanceId === context.evolvedRootId;
            if (step.attachTarget === 'this pokémon') return c.instanceId === selfRootId;
            return rootMatchesTarget(player, c, step.attachTarget);
          });
        // "attach them to your Pokémon in any way you like" (attachEach) picks a Pokémon per
        // card; otherwise every searched card goes onto the one chosen Pokémon.
        const askAttachTarget = (pendingIds) => {
          context[attachKey] = pendingIds;
          const next = (player.zones.deck || []).find((c) => c.instanceId === pendingIds[0]);
          const what = step.attachEach && next ? next.name : 'the Energy';
          return createPendingChoice({
            player: playerId,
            prompt: `${sourceTitle || 'Search'}: Choose a Pokémon to attach ${what} to`,
            source: sourceTitle,
            options: attachRoots(),
            min: 1,
            max: 1,
            stateVersion: draft.stateVersion,
            stepIndex: idx,
            resumeToken: {
              effectType,
              sourceInstanceId: sourceCard?.instanceId,
              initiatorPlayerId: playerId,
              stepIndex: idx,
              steps,
              context,
              budgetCount: budget.count,
            },
          });
        };
        const finishSearch = () => {
          delete context[attachKey];
          if (activeRng) shuffleInPlace(activeRng, player.zones.deck || []);
          events.push({ type: 'deckShuffled', playerId });
        };
        // Mallow / Ciphermaniac's Codebreaking: the picks are already back on top of the deck (see
        // the deckTop branch below); the player now chooses their order, one position per prompt.
        const orderKey = `${idx}:searchOrder`;
        const askDeckTopOrder = (state) => {
          const deck = player.zones.deck || [];
          const remaining = state.ids.filter((id) => !state.order.includes(id));
          return createPendingChoice({
            player: playerId,
            prompt: `${sourceTitle || 'Search'}: Choose the card to put ${ORDINALS[state.order.length] || `${state.order.length + 1}th`} from the top of your deck`,
            source: sourceTitle,
            options: deck.filter((c) => remaining.includes(c.instanceId)),
            min: 1,
            max: 1,
            stateVersion: draft.stateVersion,
            stepIndex: idx,
            resumeToken: {
              effectType,
              sourceInstanceId: sourceCard?.instanceId,
              initiatorPlayerId: playerId,
              stepIndex: idx,
              steps,
              context: { ...context, [orderKey]: state },
              budgetCount: budget.count,
            },
          });
        };
        if (stepSelection && context[orderKey]) {
          const deck = player.zones.deck || [];
          const { ids } = context[orderKey];
          const order = [...context[orderKey].order];
          if (ids.includes(stepSelection[0]) && !order.includes(stepSelection[0])) order.push(stepSelection[0]);
          const remaining = ids.filter((id) => !order.includes(id));
          if (remaining.length > 1) {
            return { pendingChoice: askDeckTopOrder({ ids, order }), completed: false };
          }
          const ordered = [...order, ...remaining]
            .map((id) => deck.find((c) => c.instanceId === id))
            .filter(Boolean);
          for (const card of ordered) deck.splice(deck.indexOf(card), 1);
          deck.unshift(...ordered);
          events.push({ type: 'deckReordered', playerId, count: ordered.length });
          delete context[orderKey];
          break;
        }
        if (stepSelection && dest === 'decktop') {
          // The picks leave the deck, the rest is shuffled, then the picks return on top.
          const deck = player.zones.deck || [];
          const pickedIds = [...new Set(stepSelection)]
            .filter((id) => deck.some((c) => c.instanceId === id && cardMatches(c)))
            .slice(0, maxCount);
          const picked = pickedIds.map((id) => deck.find((c) => c.instanceId === id));
          for (const card of picked) deck.splice(deck.indexOf(card), 1);
          if (activeRng) shuffleInPlace(activeRng, deck);
          deck.unshift(...picked);
          events.push({ type: 'deckShuffled', playerId });
          if (picked.length > 1) {
            return { pendingChoice: askDeckTopOrder({ ids: pickedIds, order: [] }), completed: false };
          }
          break;
        }
        // Crispin: "put 1 of them into your hand. Attach the other to 1 of your Pokémon."
        // With 2 picks the player names the hand card; a single pick goes to the hand.
        const splitKey = `${idx}:searchSplit`;
        if (stepSelection && context[splitKey]) {
          const deck = player.zones.deck || [];
          const splitCards = context[splitKey].map((id) => deck.find((c) => c.instanceId === id)).filter(Boolean);
          delete context[splitKey];
          const handCard = splitCards.find((c) => c.instanceId === stepSelection[0]) || splitCards[0];
          const rest = splitCards.filter((c) => c !== handCard);
          if (handCard) {
            deck.splice(deck.indexOf(handCard), 1);
            player.zones.hand.push(handCard);
            events.push({ type: 'cardMoved', instanceId: handCard.instanceId, from: 'deck', to: 'hand', playerId });
            events.push({
              type: 'cardsRevealed',
              playerId,
              cards: splitCards.map((c) => ({ instanceId: c.instanceId, name: c.name })),
            });
          }
          const roots = attachRoots();
          if (rest.length > 0 && roots.length > 1) {
            return { pendingChoice: askAttachTarget(rest.map((c) => c.instanceId)), completed: false };
          }
          if (roots.length === 1) {
            for (const card of rest) attachToRoot(player, card, roots[0], events);
          }
          finishSearch();
          break;
        }
        if (stepSelection && step.attachRest && !context[attachKey]) {
          const deck = player.zones.deck || [];
          const validIds = [...new Set(stepSelection)].filter((id) => deck.some((c) => c.instanceId === id && cardMatches(c)));
          const splitIds = keepDistinctTypes(deck, validIds).slice(0, maxCount);
          if (splitIds.length > 1 && attachRoots().length > 0) {
            context[splitKey] = splitIds;
            return {
              pendingChoice: createPendingChoice({
                player: playerId,
                prompt: `${sourceTitle || 'Search'}: Choose the Energy to put into your hand (the other is attached to 1 of your Pokémon)`,
                source: sourceTitle,
                options: deck.filter((c) => splitIds.includes(c.instanceId)),
                min: 1,
                max: 1,
                stateVersion: draft.stateVersion,
                stepIndex: idx,
                resumeToken: {
                  effectType,
                  sourceInstanceId: sourceCard?.instanceId,
                  initiatorPlayerId: playerId,
                  stepIndex: idx,
                  steps,
                  context,
                  budgetCount: budget.count,
                },
              }),
              completed: false,
            };
          }
        }
        if (stepSelection && context[attachKey]) {
          // Resume: the chosen Pokémon receives the searched Energy (or the next one, attachEach)
          const deck = player.zones.deck || [];
          const pendingIds = context[attachKey];
          const root = attachRoots().find((c) => c.instanceId === stepSelection[0]);
          const batch = step.attachEach ? pendingIds.slice(0, 1) : pendingIds;
          const searched = root ? deck.filter((c) => batch.includes(c.instanceId)) : [];
          for (const card of searched) {
            attachToRoot(player, card, root, events);
          }
          // Ange Floette: "If they do, they may switch that Pokémon to the Active Spot."
          if (searched.length > 0) context.searchAttachedRootId = root.instanceId;
          // Sinister Surge: "If you attached Energy … in this way, place N damage counters on that Pokémon."
          if (searched.length > 0 && step.attachDamage > 0) {
            root.damage = (root.damage || 0) + step.attachDamage * 10;
            events.push({ type: 'damageUpdated', instanceId: root.instanceId, damage: root.damage });
            events.push({ type: 'damageCountersPlaced', instanceId: root.instanceId, damage: root.damage });
          }
          const remaining = step.attachEach
            ? pendingIds.slice(1).filter((id) => deck.some((c) => c.instanceId === id))
            : [];
          if (root && remaining.length > 0) {
            return { pendingChoice: askAttachTarget(remaining), completed: false };
          }
          finishSearch();
          break;
        }

        if (dest === 'attach' && !stepSelection && attachRoots().length === 0) {
          events.push({ type: 'effectStepSkipped', reason: 'no_attach_target' });
          break;
        }

        if (stepSelection && dest === 'attach') {
          const valid = [...new Set(stepSelection)].filter((id) =>
            (player.zones.deck || []).some((c) => c.instanceId === id && cardMatches(c))
          );
          const picked = (oneEachOf ? keepOnePerType(player.zones.deck || [], valid, oneEachOf) : valid).slice(
            0,
            maxCount
          );
          const roots = attachRoots();
          if (picked.length === 0 || roots.length === 0) {
            finishSearch();
            break;
          }
          // One possible Pokémon ("attach it to this Pokémon"): no prompt.
          if (roots.length === 1) {
            const deck = player.zones.deck || [];
            for (const card of deck.filter((c) => picked.includes(c.instanceId))) {
              attachToRoot(player, card, roots[0], events);
            }
            context.searchAttachedRootId = roots[0].instanceId;
            if (step.attachDamage > 0) {
              roots[0].damage = (roots[0].damage || 0) + step.attachDamage * 10;
              events.push({ type: 'damageUpdated', instanceId: roots[0].instanceId, damage: roots[0].damage });
              events.push({ type: 'damageCountersPlaced', instanceId: roots[0].instanceId, damage: roots[0].damage });
            }
            finishSearch();
            break;
          }
          return { pendingChoice: askAttachTarget(picked), completed: false };
        }

        if (stepSelection) {
          // Resume: move chosen cards to destination
          const deck = player.zones.deck || [];
          const pickedCards = [];
          const branchIds = step.alternatives
            ? pickAlternativeBranch(deck, stepSelection, step.alternatives)
            : stepSelection;
          const allowedIds = step.distinctNames
            ? keepDistinctNames(deck, branchIds)
            : step.distinctTypes
            ? keepDistinctTypes(deck, branchIds)
            : branchIds;
          // Crispin with nothing to attach to: only the hand card leaves the deck.
          const movedIds = step.attachRest ? allowedIds.slice(0, 1) : allowedIds;
          for (const sId of movedIds) {
            if (dest === 'bench') {
              const currentBench = player.zones.bench || [];
              const benchCount = currentBench.filter(isRoot).length;
              if (benchCount >= benchLimitOf(draft, player)) {
                // Hard limit: bench is full, do not overfill bench
                continue;
              }
            }
            const dIdx = deck.findIndex((c) => c.instanceId === sId);
            if (dIdx >= 0) {
              const [c] = deck.splice(dIdx, 1);
              if (dest === 'bench') {
                // Fossil Quarry / Cara Liss bench Fossil Items: they arrive as Basic Pokémon.
                if (isFossilItem(c)) becomeFossilPokemon(c);
                c.enteredPlayTurn = draft.turn?.number ?? null;
                player.zones.bench.push(c);
                // Dunsparce Strike and Run: "If you put any Pokémon onto your Bench in this way".
                draft.attackBenchedFromDeck = true;
                applyBenchPlayStadium(draft, { card: c, playerId, events });
              } else if (dest === 'discard') {
                player.zones.discard.push(c);
              } else {
                player.zones.hand.push(c);
              }
              pickedCards.push(c);
              events.push({
                type: 'cardMoved',
                instanceId: c.instanceId,
                from: 'deck',
                to: dest,
                playerId,
              });
            }
          }

          // Design 059: a card searched into the hand is named only when the text reveals it
          // (Quick Search and Computer Search keep it hidden); a benched card is public anyway.
          // A search that discards its picks (Brilliant Blender) shows them in the discard pile.
          const revealsPicks = stepRevealsPicks(step, effectTextFor({ effectType, sourceCard: inPlayView(draft, sourceCard), context }));
          const shown = dest !== 'discard' && (dest !== 'hand' || revealsPicks) ? pickedCards : [];
          if (shown.length > 0) {
            events.push({
              type: 'cardsRevealed',
              playerId,
              cards: shown.map((c) => ({ instanceId: c.instanceId, name: c.name })),
            });
          }

          // Worked Example B Step 7: Shuffle deck after search
          if (activeRng) {
            shuffleInPlace(activeRng, deck);
          }
          events.push({ type: 'deckShuffled', playerId });
          break;
        }

        // Bench limit check for deck-to-bench search (Edge Case 9)
        if (dest === 'bench') {
          const bench = player.zones.bench || [];
          const benchCount = bench.filter(isRoot).length;
          const availableBenchSlots = Math.max(0, benchLimitOf(draft, player) - benchCount);
          if (availableBenchSlots <= 0) {
            events.push({
              type: 'effectStepSkipped',
              reason: 'bench_full',
              playerId,
            });
            break;
          }
        }

        // Needs input: filter deck candidates
        const deck = player.zones.deck || [];
        const matches = deck.filter(cardMatches);

        if (matches.length === 0) {
          // Fail to find in private zone: shuffle deck and continue
          if (activeRng) {
            shuffleInPlace(activeRng, deck);
          }
          events.push({ type: 'deckShuffled', playerId });
          break;
        }

        let effectiveMaxCount = maxCount;
        if (dest === 'bench') {
          const bench = player.zones.bench || [];
          const benchCount = bench.filter(isRoot).length;
          const availableBenchSlots = Math.max(0, benchLimitOf(draft, player) - benchCount);
          effectiveMaxCount = Math.min(maxCount, availableBenchSlots);
        }

        // A private-zone search can fail to find a kind of card, but never "a card": any card
        // qualifies, so one must be taken unless the text says "up to" (ruling 347).
        const anyCard = what === 'card' && !step.exclude && !nameFilter && !evolvesFrom && !opponentTypes && !ownNames;
        const minPick = anyCard && !step.upTo ? 1 : 0;
        const choice = createPendingChoice({
          player: playerId,
          prompt: `${sourceTitle || 'Search'}: Select up to ${effectiveMaxCount} ${step.distinctNames ? 'different ' : ''}${step.distinctTypes ? 'different-type ' : ''}card${effectiveMaxCount > 1 ? 's' : ''} (${what}) from your deck`,
          source: sourceTitle,
          options: matches,
          min: minPick,
          max: Math.min(effectiveMaxCount, matches.length),
          cancellable: minPick === 0,
          stateVersion: draft.stateVersion,
          stepIndex: idx,
          resumeToken: {
            effectType,
            sourceInstanceId: sourceCard?.instanceId,
            initiatorPlayerId: playerId,
            stepIndex: idx,
            steps,
            context,
            budgetCount: budget.count,
          },
        });
        return { pendingChoice: choice, completed: false };
      }

      case 'draw':
      case 'drawAbility': {
        if (step.opponentActiveRuleBox) {
          const oppActive = opponent && activeOf(opponent);
          const oppSide = [...(opponent?.zones.active || []), ...(opponent?.zones.bench || [])];
          if (!oppActive || !isRuleBoxPokemon(topPokemonCard(oppSide, oppActive) || oppActive)) break;
        }
        if (step.until) {
          if (isDrawLocked(player)) break;
          const target = step.count || 5;
          const hand = player.zones.hand || [];
          const deck = player.zones.deck || [];
          const needed = Math.max(0, target - hand.length);
          const actual = Math.min(needed, deck.length);
          if (actual > 0) {
            const drawn = deck.splice(0, actual);
            hand.push(...drawn);
            events.push({
              type: 'cardsDrawn',
              count: actual,
              playerId,
              cards: drawn.map((c) => ({ instanceId: c.instanceId })),
            });
          }
          break;
        }
        const sideCards = [...(player.zones.active || []), ...(player.zones.bench || [])];
        const typedInPlay = step.perOwnType
          ? sideCards.filter((c) => isRoot(c) && isPokemon(c) && pokemonHasType(topPokemonCard(sideCards, c) || c, step.perOwnType)).length
          : 1;
        // Psychic's Third Eye: one card per card in this player's Lost Zone.
        const lostZoned = step.perLostZone ? (player.zones.lostZone || []).length : 1;
        const count = (step.count || 1) * typedInPlay * lostZoned;
        // "Each player draws N cards" (Togetic Shared Peace): the user first, then the opponent.
        for (const drawer of step.eachPlayer ? [player, opponent] : [player]) {
          if (!drawer || isDrawLocked(drawer)) continue;
          const deck = drawer.zones.deck || [];
          const hand = drawer.zones.hand || [];
          const actualCount = Math.min(count, deck.length);
          const drawn = deck.splice(0, actualCount);
          hand.push(...drawn);
          events.push({
            type: 'cardsDrawn',
            count: actualCount,
            playerId: drawer.playerId,
            cards: drawn.map((c) => ({ instanceId: c.instanceId })),
          });
        }
        break;
      }

      case 'drawUntil': {
        if (isDrawLocked(player)) break;
        // Design 035 slice 8: `target` may be a descriptor ({kind:'fixed'|
        // 'opponentHand'|'opponentHandPlus'}), a numeric back-compat read, or
        // overridden by `targetType` (Mystery Garden) / the bonus clause.
        let target = drawUntilTargetFor(step.target, opponent);
        // Mystery Garden: target hand size is the live count of the player's
        // in-play Pokémon of a given type ("as many … as they have {P} Pokémon
        // in play"), not a printed number.
        if (step.targetType) {
          const want = String(step.targetType).toLowerCase();
          target = rootsOf(player).filter((root) => {
            const { types } = topCardOf(player, root);
            return (Array.isArray(types) ? types : [])
              .map((v) => String(v).toLowerCase())
              .includes(want);
          }).length;
        } else if (step.bonusTarget && drawUntilBonusApplies(step.bonusWhen, draft, player)) {
          target = drawUntilTargetFor(step.bonusTarget, opponent);
        }
        const hand = player.zones.hand || [];
        const deck = player.zones.deck || [];
        const needed = Math.max(0, target - hand.length);
        const actual = Math.min(needed, deck.length);
        if (actual > 0) {
          const drawn = deck.splice(0, actual);
          hand.push(...drawn);
          events.push({
            type: 'cardsDrawn',
            count: actual,
            playerId,
            cards: drawn.map((c) => ({ instanceId: c.instanceId })),
          });
        }
        break;
      }

      case 'millItems': {
        // PokéStop: mill the top N deck cards; Item cards go to hand, the rest
        // to the discard pile. Public-zone move, so no choice is required.
        const count = step.count || 3;
        const deck = player.zones.deck || [];
        const milled = deck.splice(0, Math.min(count, deck.length));
        for (const c of milled) {
          if (matchesSearch(c, 'item')) {
            player.zones.hand.push(c);
            events.push({
              type: 'cardMoved',
              instanceId: c.instanceId,
              from: 'deck',
              to: 'hand',
              playerId,
            });
          } else {
            discardCardToPlayerZone(player, c);
            events.push({
              type: 'cardsDiscarded',
              playerId,
              cards: [{ instanceId: c.instanceId, name: c.name }],
            });
          }
        }
        break;
      }

      case 'discardHand': {
        const hand = player.zones.hand || [];
        for (const c of hand.splice(0, hand.length)) {
          discardCardToPlayerZone(player, c);
          events.push({ type: 'cardMoved', instanceId: c.instanceId, from: 'hand', to: 'discard', playerId });
        }
        break;
      }

      // Darkrai VSTAR Star Abyss: "Each player puts all cards in their hand into the Lost Zone."
      case 'handToLostZone': {
        for (const owner of step.eachPlayer ? [player, opponent] : [player]) {
          if (!owner) continue;
          const hand = owner.zones.hand || [];
          if (!owner.zones.lostZone) owner.zones.lostZone = [];
          for (const c of hand.splice(0, hand.length)) {
            owner.zones.lostZone.push(c);
            events.push({ type: 'cardMoved', instanceId: c.instanceId, from: 'hand', to: 'lostZone', playerId: owner.playerId });
          }
        }
        break;
      }

      case 'discardHandThenDraw': {
        const hand = player.zones.hand || [];
        const deck = player.zones.deck || [];
        const discarded = hand.splice(0, hand.length);
        for (const c of discarded) discardCardToPlayerZone(player, c);
        events.push({
          type: 'cardsDiscarded',
          playerId,
          cards: discarded.map((c) => ({ instanceId: c.instanceId, name: c.name })),
        });
        const count = step.count || 1;
        const actual = isDrawLocked(player) ? 0 : Math.min(count, deck.length);
        const drawn = step.fromBottom ? deck.splice(deck.length - actual, actual) : deck.splice(0, actual);
        hand.push(...drawn);
        events.push({
          type: 'cardsDrawn',
          count: actual,
          playerId,
          cards: drawn.map((c) => ({ instanceId: c.instanceId })),
        });
        break;
      }

      case 'shuffleHandThenDraw': {
        const hand = player.zones.hand || [];
        const deck = player.zones.deck || [];
        deck.push(...hand.splice(0, hand.length));
        if (activeRng) shuffleInPlace(activeRng, deck);
        events.push({ type: 'deckShuffled', playerId });
        const bonusApplies =
          step.bonusCount && step.bonusWhen === 'prizesRemaining==6' && (player.zones.prizes || []).length === 6;
        const count = bonusApplies ? step.bonusCount : step.count || 1;
        const actual = isDrawLocked(player) ? 0 : Math.min(count, deck.length);
        const drawn = deck.splice(0, actual);
        hand.push(...drawn);
        events.push({
          type: 'cardsDrawn',
          count: actual,
          playerId,
          cards: drawn.map((c) => ({ instanceId: c.instanceId })),
        });
        break;
      }

      case 'ionoShuffle': {
        const actors = [player];
        // Milotic Dew Guard (I219): a Supporter's effect does not reach a shielded opponent's hand.
        if (opponent && !playerShieldBlocks({ draft, player, effectType, sourceCard }, opponent)) actors.push(opponent);

        // Judge-style: each player shuffles their hand into their deck and draws a fixed count.
        if (step.drawCount) {
          for (const p of actors) {
            const hand = p.zones.hand || [];
            const returned = hand.splice(0, hand.length);
            (p.zones.deck || []).push(...returned);
            if (activeRng) shuffleInPlace(activeRng, p.zones.deck);
            events.push({ type: 'cardsShuffledIntoDeck', count: returned.length, playerId: p.playerId, from: 'hand' });
            const drawn = isDrawLocked(p) ? [] : p.zones.deck.splice(0, Math.min(step.drawCount, p.zones.deck.length));
            hand.push(...drawn);
            events.push({
              type: 'cardsDrawn',
              count: drawn.length,
              playerId: p.playerId,
              cards: drawn.map((c) => ({ instanceId: c.instanceId })),
            });
          }
          break;
        }

        const initialHandCounts = new Map();
        for (const p of actors) {
          const hand = (p.zones.hand || []).filter((c) => c.instanceId !== sourceCard?.instanceId);
          initialHandCounts.set(p.playerId, hand.length);
        }

        const hasTrailingDraw = steps.some((s) => s.type === 'draw' || s.type === 'opponentDraw');
        const isPrizeDraw = step.drawPrizes !== false && (!hasTrailingDraw || /iono/i.test(sourceCard?.name || ''));
        // Only a card that says "bottom of their deck" (Iono) puts the hands there; N shuffles them in.
        const isIono = /iono/i.test(sourceCard?.name || '');
        const isBottom = step.bottom || isIono;

        for (const p of actors) {
          const hand = p.zones.hand || [];
          const count = hand.length;
          if (count > 0) {
            const returned = hand.splice(0, count);
            if (activeRng) shuffleInPlace(activeRng, returned);
            if (isBottom) {
              (p.zones.deck || []).push(...returned);
              events.push({
                type: 'cardsMovedToDeckBottom',
                count,
                playerId: p.playerId,
                from: 'hand',
              });
            } else {
              (p.zones.deck || []).push(...returned);
              if (activeRng) shuffleInPlace(activeRng, p.zones.deck);
              events.push({
                type: 'cardsShuffledIntoDeck',
                count,
                playerId: p.playerId,
                from: 'hand',
              });
            }
          }
        }

        if (isPrizeDraw) {
          const initiatorHandCount = initialHandCounts.get(playerId) || 0;
          const oppHandCount = opponent ? (initialHandCounts.get(opponent.playerId) || 0) : 0;
          const anyPut = initiatorHandCount > 0 || oppHandCount > 0;
          // Iono's printed gate ("if either player put any cards …"); the player who played it as the last card in
          // hand does not draw (trainer-execution.test). N prints no condition: both players always draw.
          const gated = step.ifAnyPut || (isIono && step.ifAnyPut !== false);

          if (!gated || anyPut) {
            for (const p of actors) {
              if (gated && p.playerId === playerId && initiatorHandCount === 0) {
                continue;
              }
              const prizeCount = (p.zones.prizes || []).length;
              const deck = p.zones.deck || [];
              const drawCount = isDrawLocked(p) ? 0 : Math.min(prizeCount, deck.length);
              if (drawCount > 0) {
                const drawn = deck.splice(0, drawCount);
                (p.zones.hand || []).push(...drawn);
                events.push({
                  type: 'cardsDrawn',
                  count: drawCount,
                  playerId: p.playerId,
                  cards: drawn.map((c) => ({ instanceId: c.instanceId })),
                });
              }
            }
          }
        }
        break;
      }

      case 'switchOwn':
      case 'switchAbility':
      case 'switch': {
        if (step.target === 'opponent') {
          if (!opponent) break;
          const oppBench = (opponent.zones.bench || []).filter(
            (c) =>
              isRoot(c) &&
              (step.filter !== 'Basic' || !opponentBenchIsEvolved(opponent, c)) &&
              !shieldedTarget(opponent, c)
          );
          const oppActive = activeOf(opponent);
          if (!oppActive || oppBench.length === 0) {
            events.push({ type: 'effectStepSkipped', reason: 'no_opponent_bench', step: step.type });
            break;
          }
          if (switchLocked(opponent, oppActive)) {
            context.opponentSwitchSkipped = true;
            events.push({ type: 'effectStepSkipped', reason: 'switch_locked', step: step.type, instanceId: oppActive.instanceId });
            break;
          }
          let chosenBenchId = null;
          if (stepSelection && stepSelection.length > 0) {
            chosenBenchId = stepSelection[0];
          } else if (oppBench.length === 1) {
            chosenBenchId = oppBench[0].instanceId;
          } else {
            const choice = createPendingChoice({
              player: playerId,
              prompt: `${sourceTitle || 'Gust'}: Select opponent's Benched Pokémon to switch to Active`,
              source: sourceTitle,
              options: oppBench,
              min: 1,
              max: 1,
              cancellable: false,
              stateVersion: draft.stateVersion,
              stepIndex: idx,
              resumeToken: {
                effectType,
                sourceInstanceId: sourceCard?.instanceId,
                initiatorPlayerId: playerId,
                stepIndex: idx,
                steps,
                context,
                budgetCount: budget.count,
              },
            });
            return { pendingChoice: choice, completed: false };
          }
          const benchCard = oppBench.find((c) => c.instanceId === chosenBenchId);
          if (benchCard) {
            benchCard.movedToActiveTurn = Math.max(1, Number(draft.turn?.number) || 1);
            moveStackBetweenZones(opponent.zones.active, opponent.zones.bench, oppActive.instanceId);
            moveStackBetweenZones(opponent.zones.bench, opponent.zones.active, benchCard.instanceId);
            // Stadium on-switch triggers run before the outgoing conditions clear.
            applyStadiumSwitchTriggers(draft, {
              switchedOut: oppActive,
              switchedIn: benchCard,
              switchedOutPlayerId: opponent.playerId,
              switchedInPlayerId: opponent.playerId,
              viaTrainer: effectType === 'trainer',
              duringOwnersTurn: false,
              events,
            });
            clearConditions(oppActive);
            events.push({
              type: 'cardSwitched',
              playerId: opponent.playerId,
              activeId: oppActive.instanceId,
              benchId: benchCard.instanceId,
            });
          }
          break;
        }

        if (step.afterOpponentSwitch && context.opponentSwitchSkipped) {
          events.push({ type: 'effectStepSkipped', reason: 'no_opponent_switch', step: step.type });
          break;
        }
        // Pecharunt ex Subjugating Chains: "1 of your Benched {D} Pokémon, except any Pecharunt ex".
        const benchAllowed = (c) => {
          const top = topPokemonCard(player.zones.bench || [], c) || c;
          if (step.pokemonType && !matchesEnergyTypeFilter({ types: top.types }, [step.pokemonType])) return false;
          return !(step.exceptName && String(top.name || '').toLowerCase() === step.exceptName);
        };
        // `switchInAttached`: only the Pokémon an earlier search attached to may come in (Ange Floette).
        const benchCandidate = (c) =>
          step.switchInAttached ? c.instanceId === context.searchAttachedRootId : step.selfSwap || benchAllowed(c);
        const bench = (player.zones.bench || []).filter((c) => isRoot(c) && benchCandidate(c));
        const active = activeOf(player);
        // Dragonite ex Dragon Transport (customhb): "Switch your Active {N} Pokémon with …" — only
        // an Active of that type switches.
        const activeTop = active ? topPokemonCard(player.zones.active || [], active) || active : null;
        if (step.activePokemonType && !(activeTop && matchesEnergyTypeFilter({ types: activeTop.types }, [step.activePokemonType]))) {
          context.ownSwitchSkipped = true;
          events.push({ type: 'effectStepSkipped', reason: 'active_type_mismatch', step: step.type });
          break;
        }
        // Temporal Freeze: a Trainer or Ability can't switch the frozen Active Pokémon out.
        if (active && shieldedTarget(player, active)) {
          context.ownSwitchSkipped = true;
          events.push({ type: 'effectStepSkipped', reason: 'effect_shield', step: step.type, instanceId: active.instanceId });
          break;
        }
        if (active && switchLocked(player, active)) {
          context.ownSwitchSkipped = true;
          events.push({ type: 'effectStepSkipped', reason: 'switch_locked', step: step.type, instanceId: active.instanceId });
          break;
        }
        if (!active || bench.length === 0) {
          context.ownSwitchSkipped = true;
          events.push({ type: 'effectStepSkipped', reason: 'no_bench_pokemon', step: step.type });
          break;
        }

        // A "may switch" the player declined (picked nothing).
        if (step.optional && stepSelection && stepSelection.length === 0) {
          events.push({ type: 'effectStepSkipped', reason: 'declined', step: step.type });
          break;
        }
        let chosenBenchId = null;
        const selfOnBench = step.selfSwap && bench.some((c) => c.instanceId === selfRootId);
        if (selfOnBench) {
          chosenBenchId = selfRootId;
        } else if (stepSelection && stepSelection.length > 0) {
          chosenBenchId = stepSelection[0];
        } else if (bench.length === 1 && !step.optional) {
          // Auto-switch when exactly one bench Pokémon exists
          chosenBenchId = bench[0].instanceId;
        } else {
          // Multi-bench choice
          const choice = createPendingChoice({
            player: playerId,
            prompt: step.optional
              ? `${sourceTitle || 'Switch'}: You may switch a Benched Pokémon with your Active (pick none to keep your Active)`
              : `${sourceTitle || 'Switch'}: Select a Benched Pokémon to switch with your Active`,
            source: sourceTitle,
            options: bench,
            min: step.optional ? 0 : 1,
            max: 1,
            cancellable: false,
            stateVersion: draft.stateVersion,
            stepIndex: idx,
            resumeToken: {
              effectType,
              sourceInstanceId: sourceCard?.instanceId,
              initiatorPlayerId: playerId,
              stepIndex: idx,
              steps,
              context,
              budgetCount: budget.count,
            },
          });
          return { pendingChoice: choice, completed: false };
        }

        // Perform active-bench switch preserving attachments
        const benchCard = bench.find((c) => c.instanceId === chosenBenchId);
        if (benchCard) {
          benchCard.movedToActiveTurn = Math.max(1, Number(draft.turn?.number) || 1);
          moveStackBetweenZones(player.zones.active, player.zones.bench, active.instanceId);
          moveStackBetweenZones(player.zones.bench, player.zones.active, benchCard.instanceId);
          // Stadium on-switch triggers run before the outgoing conditions clear.
          applyStadiumSwitchTriggers(draft, {
            switchedOut: active,
            switchedIn: benchCard,
            switchedOutPlayerId: playerId,
            switchedInPlayerId: playerId,
            viaTrainer: effectType === 'trainer',
            duringOwnersTurn: true,
            events,
          });
          clearConditions(active);
          // Mallow & Lana: "heal 120 damage from the Pokémon you moved to your Bench".
          context.switchedOutId = active.instanceId;
          events.push({
            type: 'cardSwitched',
            playerId,
            activeId: active.instanceId,
            benchId: benchCard.instanceId,
          });
          // Pecharunt ex: "If you do, the new Active Pokémon is now Poisoned."
          if (step.poisonNewActive) {
            if (
              !stadiumBlocksStatusApplicationFor(
                draft.stadium?.card || draft.stadium,
                benchCard,
                draft.players[playerId]?.zones?.bench || []
              )
            ) {
              addConditionInPlay(draft, benchCard, 'Poisoned');
            }
            events.push({ type: 'specialConditionUpdated', instanceId: benchCard.instanceId, condition: 'Poisoned' });
          }
        }
        break;
      }

      case 'switchOpponent':
      case 'switchOpponentOut': {
        if (!opponent) break;
        // "If you do, …" after the player's own switch (Vanilluxe Slippery Soles, Samurott).
        // The own switch records its skip in the resumable context (a bench pick resumes with a
        // fresh events list).
        if (step.afterOwnSwitch && context.ownSwitchSkipped) {
          events.push({ type: 'effectStepSkipped', reason: 'no_own_switch', step: step.type });
          break;
        }
        const oppBench = (opponent.zones.bench || []).filter(
          (c) =>
            isRoot(c) &&
            (step.filter !== 'Basic' || !opponentBenchIsEvolved(opponent, c)) &&
            (step.filter !== 'V' || isVCard(topCardOf(opponent, c))) &&
            (step.filter !== 'MegaEx' || isMegaExName(topCardOf(opponent, c))) &&
            !shieldedTarget(opponent, c)
        );
        // Escape Rope (R11): with several Active Pokémon, their owner picks the one that goes out.
        const outgoingKey = `${idx}:outgoing`;
        let benchSelection = stepSelection;
        if (step.ownerPicksOutgoing && context[outgoingKey] == null && oppBench.length > 0 && activesOf(opponent).length >= 2) {
          const switchable = activesOf(opponent).filter((root) => !switchLocked(opponent, root));
          if (switchable.length === 0) {
            context.opponentSwitchSkipped = true;
            events.push({ type: 'effectStepSkipped', reason: 'switch_locked', step: step.type });
            break;
          }
          if (switchable.length === 1) {
            context[outgoingKey] = switchable[0].instanceId;
          } else if (stepSelection && stepSelection.length > 0) {
            context[outgoingKey] = stepSelection[0];
            benchSelection = null;
          } else {
            const choice = createPendingChoice({
              player: opponent.playerId,
              prompt: `${sourceTitle || 'Switch'}: Choose your Active Pokémon to switch out`,
              source: sourceTitle,
              options: switchable,
              min: 1,
              max: 1,
              cancellable: false,
              stateVersion: draft.stateVersion,
              stepIndex: idx,
              resumeToken: {
                effectType,
                sourceInstanceId: sourceCard?.instanceId,
                initiatorPlayerId: playerId,
                stepIndex: idx,
                steps,
                context,
                budgetCount: budget.count,
              },
            });
            return { pendingChoice: choice, completed: false };
          }
        }
        const oppActive =
          context[outgoingKey] != null
            ? activesOf(opponent).find((root) => root.instanceId === context[outgoingKey]) || null
            : activeOf(opponent);
        if (!oppActive || oppBench.length === 0) {
          // Guzma, Cross Switcher: "If you do, switch your Active Pokémon …" reads this.
          context.opponentSwitchSkipped = true;
          events.push({ type: 'effectStepSkipped', reason: 'no_opponent_bench', step: step.type });
          break;
        }
        if (switchLocked(opponent, oppActive)) {
          context.opponentSwitchSkipped = true;
          events.push({ type: 'effectStepSkipped', reason: 'switch_locked', step: step.type, instanceId: oppActive.instanceId });
          break;
        }

        // switchOpponent: acting player chooses opponent's bench (e.g. Boss's Orders)
        // switchOpponentOut: opponent chooses their own bench (e.g. Repel)
        const choicePlayer = step.type === 'switchOpponentOut' ? opponent.playerId : playerId;

        let chosenBenchId = null;
        if (benchSelection && benchSelection.length > 0) {
          chosenBenchId = benchSelection[0];
        } else if (oppBench.length === 1) {
          chosenBenchId = oppBench[0].instanceId;
        } else {
          const choice = createPendingChoice({
            player: choicePlayer,
            prompt:
              choicePlayer === playerId
                ? `${sourceTitle || 'Gust'}: Select opponent's Benched Pokémon to switch to Active`
                : `${sourceTitle || 'Gust'}: Choose your new Active Pokémon`,
            source: sourceTitle,
            options: oppBench,
            min: 1,
            max: 1,
            cancellable: false,
            stateVersion: draft.stateVersion,
            stepIndex: idx,
            resumeToken: {
              effectType,
              sourceInstanceId: sourceCard?.instanceId,
              initiatorPlayerId: playerId,
              stepIndex: idx,
              steps,
              context,
              budgetCount: budget.count,
            },
          });
          return { pendingChoice: choice, completed: false };
        }

        const oppBenchCard = oppBench.find((c) => c.instanceId === chosenBenchId);
        if (oppBenchCard) {
          oppBenchCard.movedToActiveTurn = Math.max(1, Number(draft.turn?.number) || 1);
          moveStackBetweenZones(opponent.zones.active, opponent.zones.bench, oppActive.instanceId);
          moveStackBetweenZones(opponent.zones.bench, opponent.zones.active, oppBenchCard.instanceId);
          // Stadium on-switch triggers run before the outgoing conditions clear.
          applyStadiumSwitchTriggers(draft, {
            switchedOut: oppActive,
            switchedIn: oppBenchCard,
            switchedOutPlayerId: opponent.playerId,
            switchedInPlayerId: opponent.playerId,
            viaTrainer: effectType === 'trainer',
            duringOwnersTurn: false,
            events,
          });
          clearConditions(oppActive);
          events.push({
            type: 'cardSwitched',
            playerId: opponent.playerId,
            activeId: oppActive.instanceId,
            benchId: oppBenchCard.instanceId,
          });
          if (step.thenCondition) {
            if (
              !stadiumBlocksStatusApplicationFor(
                draft.stadium?.card || draft.stadium,
                oppBenchCard,
                opponent?.zones?.bench || []
              )
            ) {
              addConditionInPlay(draft, oppBenchCard, step.thenCondition);
            }
            events.push({
              type: 'statusApplied',
              playerId: opponent.playerId,
              instanceId: oppBenchCard.instanceId,
              condition: step.thenCondition,
            });
          }
        }
        break;
      }

      case 'recursion':
      case 'recursionFromDiscardAbility':
      case 'shuffleFromDiscard': {
        const discard = player.zones.discard || [];
        const isShuffle = step.type === 'shuffleFromDiscard';
        // "Flip 3 coins. For each heads, put a basic Energy card …" (Energy Restore): the
        // coins set the count. Memoized so resuming the pick doesn't re-flip.
        let coinCount = null;
        if (step.coins) {
          const coinKey = `${idx}:recursionCoins`;
          if (context[coinKey] === undefined) {
            let heads = 0;
            for (let i = 0; i < Number(step.coins); i++) {
              const face = flipCoin(activeRng);
              if (face === 'heads') heads++;
              events.push({ type: 'coinFlipped', playerId, face });
            }
            context[coinKey] = heads;
          }
          coinCount = context[coinKey] * (Number(step.perHeads) || 1);
          if (coinCount === 0) {
            events.push({ type: 'effectStepSkipped', reason: 'no_heads', step: step.type });
            break;
          }
        }
        const categories = step.choices?.length
          ? step.choices
          : [{ what: step.what || 'card', count: coinCount ?? (step.count || 1) }];
        const what = categories.map((c) => c.what).join(' or ');
        const count = categories.reduce((sum, c) => sum + (c.count || 1), 0);
        // "Pokémon that have “Hisuian” in their names" (Professor Laventon).
        const nameFilter = step.nameFilter ? String(step.nameFilter).toLowerCase() : '';
        const destination = isShuffle ? 'deck' : 'hand';
        const costPaid = new Set(context.costPaidIds || []);
        const nameMatches = (c) =>
          canLeaveDiscardTo(c, destination) &&
          !costPaid.has(c?.instanceId) &&
          (!nameFilter || String(c?.name || '').toLowerCase().includes(nameFilter));


        if (stepSelection) {
          const destZone = isShuffle ? player.zones.deck : player.zones.hand;
          const recovered = [];
          const takenPerCategory = categories.map(() => 0);
          for (const sId of stepSelection) {
            const picked = discard.find((c) => c.instanceId === sId);
            const category = categories.findIndex(
              (cat, i) =>
                picked &&
                nameMatches(picked) &&
                matchesSearch(picked, cat.what) &&
                takenPerCategory[i] < (cat.count || 1)
            );
            if (category < 0) continue;
            takenPerCategory[category] += 1;
            const dIdx = discard.findIndex((c) => c.instanceId === sId);
            if (dIdx >= 0) {
              const [c] = discard.splice(dIdx, 1);
              destZone.push(c);
              recovered.push(c);
            }
          }
          if (isShuffle && activeRng) {
            shuffleInPlace(activeRng, player.zones.deck);
            events.push({ type: 'deckShuffled', playerId });
          }
          events.push({
            type: isShuffle ? 'cardsShuffledIntoDeck' : 'cardsRecovered',
            playerId,
            cards: recovered.map((c) => ({ instanceId: c.instanceId, name: c.name })),
          });
          break;
        }

        const candidates = discard.filter((c) => nameMatches(c) && matchesSearch(c, what));
        if (candidates.length === 0) {
          // Reported, so an "If you do," half (Banette Puppet Offering) does not follow.
          events.push({ type: 'effectStepSkipped', reason: 'no_matching_cards', step: step.type });
          break;
        }

        const choice = createPendingChoice({
          player: playerId,
          prompt: `${sourceTitle || 'Recover'}: Select ${step.exact ? '' : 'up to '}${count} card${count > 1 ? 's' : ''} from discard`,
          source: sourceTitle,

          options: candidates,
          // The discard pile is public: a wording without "up to" takes what it can (ruling 1011);
          // a Trainer's or Ability's "up to" takes at least 1 (ruling 2301). Never declinable.
          min: step.upTo && !step.exact ? 1 : Math.min(count, candidates.length),
          max: Math.min(count, candidates.length),
          cancellable: false,
          stateVersion: draft.stateVersion,
          stepIndex: idx,
          resumeToken: {
            effectType,
            sourceInstanceId: sourceCard?.instanceId,
            initiatorPlayerId: playerId,
            stepIndex: idx,
            steps,
            context,
            budgetCount: budget.count,
          },
        });
        return { pendingChoice: choice, completed: false };
      }

      case 'heal':
      case 'healAmount':
      case 'healAbility': {
        // Dyna Tree Hill: all healing is suppressed while it is in play.
        if (stadiumBlocksHealing(draft.stadium)) {
          events.push({ type: 'effectStepSkipped', reason: 'healing_blocked' });
          break;
        }
        // 'heal' with no amount is "heal all damage" (Wally's Compassion).
        // A heal ability flagged `all` ("Heal all damage from 1 of your Pokémon",
        // Primarina Enriching Melody) also heals to full, not a flat 30.
        const healAmt = step.amount ?? (step.type === 'heal' || step.all ? Infinity : 30);
        // Edge Case 10: re-resolve damaged in-play Pokemon dynamically
        const typeFilter = Array.isArray(step.types) && step.types.length
          ? step.types.map((ty) => String(ty).toLowerCase())
          : null;
        // Team Yell Towel "both Active Pokémon": the second step heals the opponent's (R10).
        const healSide = step.side === 'opponent' ? opponent : player;
        if (!healSide) break;
        // "your Active Pokémon" is one Pokémon: the focused one under a role swap (design 094 R9).
        const onlyActive = /^Active\b/.test(step.target || '') ? activeOf(healSide) : undefined;
        const inPlay = [
          ...(healSide.zones.active || []),
          ...(healSide.zones.bench || []),
        ].filter(
          (c) =>
            isRoot(c) &&
            (onlyActive === undefined || c === onlyActive) &&
            ((c.damage || 0) > 0 || (step.cure && hasAnyCondition(c))) &&
            (!typeFilter ||
              // An evolved Pokémon has the type of its top card (Colorless Basic → Metal Stage 1).
              ((topPokemonCard([...(healSide.zones.active || []), ...(healSide.zones.bench || [])], c) || c).types || []).some(
                (ty) => typeFilter.includes(String(ty).toLowerCase())
              )) &&
            healTargetAllowed(draft, healSide, c, step) &&
            !shieldedTarget(healSide, c) &&
            (step.target === 'attached Pokémon'
              ? c.instanceId === context.attachedTargetId
              : step.target === 'costHost'
              ? c.instanceId === context.costHostId
              : step.target === 'switchedOut'
              ? c.instanceId === context.switchedOutId
              : rootMatchesTarget(healSide, c, step.target === 'Pokémon' ? '' : step.target))
        );

        const healOne = (card) => {
          const oldDamage = card.damage || 0;
          // Lunala-GX Moongeist Beam: a heal-locked Pokémon keeps its damage.
          if (!healLocked(card, draft.turn?.number || 1) && !healBlockedByAbility(draft, card)) {
            card.damage = Math.max(0, oldDamage - healAmt);
          }
          events.push({
            type: 'damageUpdated',
            instanceId: card.instanceId,
            damage: card.damage,
            healed: oldDamage - card.damage,
          });
          if (step.cure && hasAnyCondition(card) && cureConditions(card)) {
            events.push({ type: 'specialConditionUpdated', instanceId: card.instanceId, condition: null, conditions: [] });
          }
          return oldDamage - card.damage;
        };

        if (/each of your/i.test(step.target || '')) {
          for (const card of inPlay) {
            const healed = healOne(card);
            if (step.discardEnergyOfHealed && healed > 0) {
              for (const energy of attachedCards(player, card.instanceId).filter(isEnergy)) {
                removeFromZones(player, energy);
                energy.attachedTo = null;
                const to = discardCardToPlayerZone(player, energy);
                events.push({ type: 'cardMoved', instanceId: energy.instanceId, from: 'inPlay', to, playerId });
              }
            }
          }
          break;
        }

        if (inPlay.length === 0) {
          events.push({ type: 'effectStepSkipped', reason: 'no_damaged_pokemon' });
          break;
        }

        // "Choose up to 2 of your {C} Pokémon and heal each of them" (Moomoo Milk).
        if (step.count > 1) {
          if (stepSelection) {
            const picked = new Set(stepSelection);
            inPlay.filter((c) => picked.has(c.instanceId)).slice(0, step.count).forEach(healOne);
            break;
          }
          const choice = createPendingChoice({
            player: playerId,
            prompt: `${sourceTitle || 'Heal'}: Choose up to ${step.count} Pokémon to heal (${healAmt} HP each)`,
            source: sourceTitle,
            options: inPlay,
            min: 0,
            max: Math.min(step.count, inPlay.length),
            cancellable: false,
            stateVersion: draft.stateVersion,
            stepIndex: idx,
            resumeToken: {
              effectType,
              sourceInstanceId: sourceCard?.instanceId,
              initiatorPlayerId: playerId,
              stepIndex: idx,
              steps,
              context,
              budgetCount: budget.count,
            },
          });
          return { pendingChoice: choice, completed: false };
        }

        let targetId = null;
        if (stepSelection && stepSelection.length > 0) {
          targetId = stepSelection[0];
        } else if (inPlay.length === 1 || step.target === 'Active Pokémon') {
          targetId = inPlay[0].instanceId;
        } else {
          const choice = createPendingChoice({
            player: playerId,
            prompt: `${sourceTitle || 'Heal'}: Select a Pokémon to heal${Number.isFinite(healAmt) ? ` (${healAmt} HP)` : ''}`,
            source: sourceTitle,
            options: inPlay,
            min: 1,
            max: 1,
            cancellable: false,
            stateVersion: draft.stateVersion,
            stepIndex: idx,
            resumeToken: {
              effectType,
              sourceInstanceId: sourceCard?.instanceId,
              initiatorPlayerId: playerId,
              stepIndex: idx,
              steps,
              context,
              budgetCount: budget.count,
            },
          });
          return { pendingChoice: choice, completed: false };
        }

        const targetRef = findCard(draft, targetId);
        // Edge Case 10: verify target still exists
        if (targetRef && targetRef.card) {
          const healed = healOne(targetRef.card);
          // Wally's Compassion: "If you healed any damage in this way, put all
          // Energy attached to that Pokémon into your hand." No heal → no move.
          if (step.returnEnergy && healed > 0) {
            const energies = attachedCards(player, targetRef.card.instanceId).filter(isEnergy);
            for (const energy of energies) {
              removeFromZones(player, energy);
              energy.attachedTo = null;
              player.zones.hand.push(energy);
              events.push({
                type: 'cardMoved',
                instanceId: energy.instanceId,
                from: 'inPlay',
                to: 'hand',
                playerId,
              });
            }
          }
        } else {
          events.push({ type: 'effectStepSkipped', reason: 'target_not_found', targetInstanceId: targetId });
        }
        break;
      }

      case 'coinFlip': {
        // Memoize the result so resuming a suspended branch choice doesn't re-flip.
        // "Flip 2 coins. If both of them are heads" needs count + headsAtLeast (Minion
        // of Team Rocket); everything else flips once.
        const coinKey = `${idx}:coinFlip`;
        let flip = context[coinKey];
        if (!flip) {
          const count = Math.max(1, Number(step.count) || 1);
          let headsCount = 0;
          for (let i = 0; i < count; i++) {
            const face = flipCoin(activeRng);
            if (face === 'heads') headsCount++;
            events.push({ type: 'coinFlipped', playerId, face });
          }
          flip = { face: headsCount >= (Number(step.headsAtLeast) || 1) ? 'heads' : 'tails', headsCount };
          context[coinKey] = flip;
        }
        // "If both are heads … If both are tails …" (Old Rod): each outcome names an exact
        // head count; any other result (one head) does nothing.
        const branchSteps = Array.isArray(step.outcomes)
          ? step.outcomes.find((o) => o.headsExactly === flip.headsCount)?.steps
          : flip.face === 'heads'
            ? step.heads
            : step.tails;
        // The branch runs inline, so a pick inside it resumes with the steps after the flip
        // still in the token.
        const branch = normalizeSteps(branchSteps);
        if (branch.length > 0) {
          steps = [...steps.slice(0, idx + 1), ...branch, ...steps.slice(idx + 1)];
        }
        break;
      }

      case 'turnEnds': {
        // "If tails, your turn ends immediately" (Tickling Machine, Minion of Team
        // Rocket): the caller ends the turn once the whole effect has resolved.
        requestTurnEnd();
        break;
      }

      case 'coinDraw': {
        // Speed Stadium: flip until tails, draw per heads.
        const perHeads = step.perHeads || 1;
        let heads = 0;
        while (activeRng && flipCoin(activeRng) === 'heads') {
          heads++;
          if (heads > MAX_EFFECT_STEPS) break;
        }
        events.push({ type: 'coinFlipped', playerId, face: 'tails', heads });
        if (heads > 0) {
          const deck = player.zones.deck || [];
          const hand = player.zones.hand || [];
          const actual = isDrawLocked(player) ? 0 : Math.min(heads * perHeads, deck.length);
          const drawn = deck.splice(0, actual);
          hand.push(...drawn);
          events.push({
            type: 'cardsDrawn',
            count: actual,
            playerId,
            cards: drawn.map((c) => ({ instanceId: c.instanceId })),
          });
        }
        break;
      }

      case 'returnTool': {
        // Shopping Center: return an attached Pokémon Tool to hand.
        const isTool = (c) =>
          /tool/i.test(
            String(c?.trainerType || '') +
              ',' +
              (Array.isArray(c?.subtypes) ? c.subtypes.join(',') : '')
          );
        let moved = null;
        for (const zone of [player.zones.active || [], player.zones.bench || []]) {
          const idx = zone.findIndex((c) => isAttached(c) && isTool(c));
          if (idx >= 0) {
            moved = zone.splice(idx, 1)[0];
            break;
          }
        }
        if (moved) {
          moved.attachedTo = null;
          player.zones.hand.push(moved);
          events.push({
            type: 'cardMoved',
            instanceId: moved.instanceId,
            from: 'attached',
            to: 'hand',
            playerId,
          });
        } else {
          events.push({ type: 'effectStepSkipped', reason: 'no_tool_in_play' });
        }
        break;
      }

      case 'shuffleOwnPokemon': {
        // Fuchsia City Gym: shuffle a named Pokémon in play and everything
        // attached to it back into the deck.
        const filter = step.nameFilter
          ? String(step.nameFilter).toLowerCase()
          : null;
        const target = rootsOf(player).find(
          (c) => !filter || String(topCardOf(player, c).name || '').toLowerCase().includes(filter)
        );
        if (!target) {
          events.push({ type: 'effectStepSkipped', reason: 'no_matching_pokemon' });
          break;
        }
        const zones = [player.zones.active || [], player.zones.bench || []];
        const attached = zones
          .flatMap((z) => z)
          .filter((c) => c.attachedTo === target.instanceId);
        for (const card of [target, ...attached]) {
          for (const zone of zones) {
            const i = zone.indexOf(card);
            if (i >= 0) zone.splice(i, 1);
          }
          card.attachedTo = null;
          player.zones.deck.push(card);
        }
        if (activeRng) shuffleInPlace(activeRng, player.zones.deck);
        events.push({ type: 'deckShuffled', playerId });
        events.push({
          type: 'cardMoved',
          instanceId: target.instanceId,
          from: 'play',
          to: 'deck',
          playerId,
        });
        break;
      }

      case 'revealHand': {
        // Lavender Town reveals the opponent's hand; Ancient Ruins reveals your
        // own (target: 'self').
        const revealed = step.target === 'self' ? player : opponent;
        if (revealed) {
          events.push({
            type: 'cardsRevealed',
            playerId: revealed.playerId,
            hand: true,
            cards: (revealed.zones.hand || []).map((c) => ({
              instanceId: c.instanceId,
              name: c.name,
            })),
          });
        }
        break;
      }

      case 'drawIfNoSupporter': {
        // Ancient Ruins: after revealing, draw 1 only when the hand has no
        // Supporter in it.
        const hand = player.zones.hand || [];
        const hasSupporter = hand.some((c) => {
          const subs = Array.isArray(c?.subtypes)
            ? c.subtypes.map((s) => String(s).toLowerCase())
            : [];
          return (
            /supporter/i.test(String(c?.type || '')) ||
            /supporter/i.test(String(c?.trainerType || '')) ||
            subs.some((s) => s.includes('supporter'))
          );
        });
        if (hasSupporter) {
          events.push({ type: 'effectStepSkipped', reason: 'supporter_in_hand' });
          break;
        }
        const deck = player.zones.deck || [];
        if (deck.length === 0) {
          events.push({ type: 'effectStepSkipped', reason: 'deck_empty' });
          break;
        }
        if (isDrawLocked(player)) break;
        const [drawn] = deck.splice(0, 1);
        hand.push(drawn);
        events.push({
          type: 'cardsDrawn',
          count: 1,
          playerId,
          cards: [{ instanceId: drawn.instanceId }],
        });
        break;
      }

      case 'putHandToDeck': {
        // Mystery Zone: move a chosen (Evolution) card from hand into the deck,
        // then shuffle.
        const hand = player.zones.hand || [];
        const count = step.count || 1;
        if (stepSelection) {
          const moved = [];
          for (const sId of stepSelection) {
            const i = hand.findIndex((c) => c.instanceId === sId);
            if (i >= 0) {
              const [c] = hand.splice(i, 1);
              player.zones.deck.push(c);
              moved.push(c);
            }
          }
          if (activeRng) shuffleInPlace(activeRng, player.zones.deck);
          events.push({ type: 'deckShuffled', playerId });
          events.push({
            type: 'cardsPutInDeck',
            playerId,
            cards: moved.map((c) => ({ instanceId: c.instanceId, name: c.name })),
          });
          break;
        }
        const candidates = hand.filter(
          (c) =>
            c.instanceId !== sourceCard?.instanceId &&
            (!step.evolutionOnly || isEvolutionCard(c))
        );
        if (candidates.length === 0) {
          events.push({
            type: 'effectStepSkipped',
            reason: 'no_eligible_hand_card',
            step: step.type,
          });
          break;
        }
        const choice = createPendingChoice({
          player: playerId,
          prompt: `${sourceTitle || 'Effect'}: Choose ${count} card${
            count > 1 ? 's' : ''
          } from your hand to put into your deck`,
          source: sourceTitle,
          options: candidates,
          min: count,
          max: count,
          cancellable: false,
          stateVersion: draft.stateVersion,
          stepIndex: idx,
          resumeToken: {
            effectType,
            sourceInstanceId: sourceCard?.instanceId,
            initiatorPlayerId: playerId,
            stepIndex: idx,
            steps,
            context,
            budgetCount: budget.count,
          },
        });
        return { pendingChoice: choice, completed: false };
      }

      case 'peekReturn': {
        // Radio Tower: look at the top N and put them back unchanged.
        const n = step.count || 2;
        const top = (player.zones.deck || []).slice(0, n);
        if (top.length > 0) {
          events.push({
            type: 'cardsRevealed',
            playerId,
            peek: true,
            cards: top.map((c) => ({ instanceId: c.instanceId, name: c.name })),
          });
        }
        break;
      }

      case 'peekDiscard': {
        // Primordial Altar: look at the top card and optionally discard it.
        const deck = player.zones.deck || [];
        if (deck.length === 0) break;
        const top = deck[0];
        if (stepSelection) {
          if (stepSelection.includes(top.instanceId)) {
            deck.splice(0, 1);
            discardCardToPlayerZone(player, top);
            events.push({
              type: 'cardsDiscarded',
              playerId,
              cards: [{ instanceId: top.instanceId, name: top.name }],
            });
          }
          break;
        }
        events.push({
          type: 'cardsRevealed',
          playerId,
          peek: true,
          cards: [{ instanceId: top.instanceId, name: top.name }],
        });
        return {
          pendingChoice: createPendingChoice({
            player: playerId,
            prompt: `${sourceTitle || 'Stadium'}: Discard the top card of your deck?`,
            source: sourceTitle,
            options: [top],
            min: 0,
            max: 1,
            cancellable: true,
            stateVersion: draft.stateVersion,
            stepIndex: idx,
            resumeToken: {
              effectType,
              sourceInstanceId: sourceCard?.instanceId,
              initiatorPlayerId: playerId,
              stepIndex: idx,
              steps,
              context,
              budgetCount: budget.count,
            },
          }),
          completed: false,
        };
      }

      case 'benchRestored': {
        // Twist Mountain: Restored Pokémon from hand to Bench.
        const hand = player.zones.hand || [];
        const bench = player.zones.bench || [];
        if (bench.filter(isRoot).length >= benchLimitOf(draft, player)) {
          events.push({ type: 'effectStepSkipped', reason: 'bench_full' });
          break;
        }
        const idx = hand.findIndex((c) =>
          /restored/i.test(
            String(c?.stage || '') +
              ',' +
              (Array.isArray(c?.subtypes) ? c.subtypes.join(',') : '')
          )
        );
        if (idx < 0) {
          events.push({ type: 'effectStepSkipped', reason: 'no_restored_pokemon' });
          break;
        }
        const [card] = hand.splice(idx, 1);
        bench.push(card);
        events.push({ type: 'cardMoved', instanceId: card.instanceId, from: 'hand', to: 'bench', playerId });
        break;
      }

      case 'fossilBench': {
        // Strange Cave / Underground Lake: named fossil Pokémon to the Bench.
        const FOSSIL = /^(omanyte|kabuto|aerodactyl|lileep|anorith)\b/i;
        const zoneKey = step.source === 'discard' ? 'discard' : 'hand';
        const zone = player.zones[zoneKey] || [];
        const bench = player.zones.bench || [];
        if (bench.filter(isRoot).length >= benchLimitOf(draft, player)) {
          events.push({ type: 'effectStepSkipped', reason: 'bench_full' });
          break;
        }
        const idx = zone.findIndex((c) => FOSSIL.test(String(c?.name || '')));
        if (idx < 0) {
          events.push({ type: 'effectStepSkipped', reason: 'no_fossil' });
          break;
        }
        const [card] = zone.splice(idx, 1);
        card.stage = 'Basic';
        card.playedAsPokemon = true;
        bench.push(card);
        events.push({ type: 'cardMoved', instanceId: card.instanceId, from: zoneKey, to: 'bench', playerId });
        break;
      }

      case 'applyStatus':
      case 'statusAbility': {
        // parseAbility emits { target: 'opponent'|'attacker', status: 'confused', coinFlip };
        // trainers emit { target: 'opponentActive'|…, conditions: ['Confused'] }.
        const abilityStatus = step.type === 'statusAbility' ? normalizeStatusAbilityStep(step) : null;
        if (step.type === 'statusAbility' && !abilityStatus) {
          events.push({ type: 'effectStepSkipped', reason: 'unparsed_status', playerId });
          break;
        }
        if (abilityStatus?.coinFlip) {
          const coinKey = `${idx}:statusCoin`;
          if (!context[coinKey]) {
            context[coinKey] = flipCoin(activeRng);
            events.push({ type: 'coinFlipped', playerId, face: context[coinKey] });
          }
          if (context[coinKey] !== 'heads') break;
        }
        const statusTarget = abilityStatus?.target ?? step.target;
        // "Both Active Pokémon are now …" / "Both Active non-{D} Pokémon are now …"
        // must hit both sides; the non-{D} variant skips a Darkness Active.
        // Collapsing these to a single side applied Dark Bell's Confusion to one
        // Pokémon only.
        const sides =
          statusTarget === 'bothActiveNonDark' || statusTarget === 'bothActiveAll'
            ? [player, opponent].filter(Boolean)
            : [statusTarget === 'opponentActive' ? opponent : player].filter(Boolean);
        const isDark = (card) => {
          const types = [
            ...(Array.isArray(card?.types) ? card.types : []),
            card?.type,
          ]
            .filter(Boolean)
            .map((t) => String(t).toLowerCase());
          return types.includes('darkness') || types.includes('dark');
        };
        // Every listed condition lands: markers stack with a rotation condition (design 011).
        const conditions = abilityStatus
          ? abilityStatus.conditions
          : step.conditions?.length
            ? step.conditions
            : [step.condition || 'Poisoned'];
        for (const side of sides) {
          const targetActive = activeOf(side);
          if (!targetActive) continue;
          if (statusTarget === 'bothActiveNonDark' && isDark(topCardOf(side, targetActive))) continue;
          if (shieldedTarget(side, targetActive)) {
            events.push({ type: 'effectStepSkipped', reason: 'effect_shield', step: step.type, instanceId: targetActive.instanceId });
            continue;
          }
          for (const condition of conditions) {
            if (
              stadiumBlocksStatusApplicationFor(
                draft.stadium?.card || draft.stadium,
                targetActive,
                [...(player?.zones?.active || []), ...(player?.zones?.bench || [])]
              )
            ) {
              events.push({ type: 'effectStepSkipped', reason: 'stadium_status_immune', step: step.type });
              continue;
            }
            if (!addConditionInPlay(draft, targetActive, condition)) continue;
            // Hazard Star / Tri-Poison: "put 3 damage counters on that Pokémon instead of 1".
            if (condition === 'Poisoned') {
              setPoisonCounters(targetActive, poisonCheckupCounters(effectTextFor({ effectType, sourceCard: inPlayView(draft, sourceCard), context })));
            }
            events.push({
              type: 'statusApplied',
              playerId: side.playerId,
              instanceId: targetActive.instanceId,
              condition,
            });
          }
        }
        break;
      }

      case 'recoverEnergy':
      case 'recoverFromDiscard': {
        const discard = player.zones.discard || [];
        const maxCount = step.count || 1;
        const energyTypes =
          step.energyTypes || (step.typeFilter ? [step.typeFilter] : null);
        const candidates = discard.filter(
          (c) =>
            isEnergy(c) &&
            matchesEnergyTypeFilter(c, energyTypes) &&
            (!step.basicOnly || classifyEnergyEffect(c) === 'basic')
        );

        if (stepSelection) {
          // Resume: move the chosen discard-pile Energy into the hand.
          for (const sId of stepSelection) {
            const dIdx = discard.findIndex((c) => c.instanceId === sId);
            if (dIdx >= 0) {
              const [c] = discard.splice(dIdx, 1);
              (player.zones.hand || []).push(c);
              events.push({
                type: 'cardMoved',
                instanceId: c.instanceId,
                from: 'discard',
                to: 'hand',
                playerId,
              });
            }
          }
          break;
        }

        if (candidates.length === 0) {
          events.push({
            type: 'effectStepSkipped',
            reason: 'no_matching_energy_in_discard',
            step: step.type,
          });
          break;
        }

        const max = Math.min(maxCount, candidates.length);
        const choice = createPendingChoice({
          player: playerId,
          prompt: `${sourceTitle || 'Recover'}: Select up to ${max} Energy card${max > 1 ? 's' : ''} from your discard pile`,
          source: sourceTitle,
          options: candidates,
          min: 0,
          max,
          cancellable: true,
          stateVersion: draft.stateVersion,
          stepIndex: idx,
          resumeToken: {
            effectType,
            sourceInstanceId: sourceCard?.instanceId,
            initiatorPlayerId: playerId,
            stepIndex: idx,
            steps,
            context,
            budgetCount: budget.count,
          },
        });
        return { pendingChoice: choice, completed: false };
      }

      case 'attachAbility':
        // Only the discard-attach form (Dynamotor) resolves here; other attach
        // abilities stay guidance-only.
        if (!step.fromDiscard || step.triggeredByAttach) break;
      // falls through
      case 'attachFromDiscard': {
        const discard = player.zones.discard || [];
        const memoKey = `${idx}:attachFromDiscard`;
        // Repeated attaches (parse-hole sweep D4): `count` Energy in all, onto one Pokémon
        // (`sameTarget`, Milotic Energy Grace), one each onto different Pokémon
        // (`distinctTargets`, Tapu Koko Prism Star), or in any way (Electrode-GX).
        const progress = context[memoKey] || {};
        const targets = attachFromDiscardTargets(player, step).filter(
          (c) =>
            // `excludeSelf`: the Ability's Pokémon is Knocked Out by the same Ability (Milotic).
            !(step.selfOnly && c.instanceId !== selfRootId) &&
            !(step.excludeSelf && c.instanceId === selfRootId) &&
            !(progress.lockedTargetId != null && c.instanceId !== progress.lockedTargetId) &&
            !(progress.usedTargetIds || []).includes(c.instanceId)
        );
        // `each` (Reboot Pod, design 058): one Energy per matching Pokémon, counted on the first call.
        const total = progress.total ?? (step.each ? targets.length : step.count || 1);
        // Another attach of a repeated step; returns a pending choice, or null when done.
        const continueAttaching = (target, attachedEnergy = null) => {
          const done = (progress.done || 0) + 1;
          if (done >= total) return null;
          const slot = step.distinctEnergyTypes && attachedEnergy ? freeEnergyTypeSlot(attachedEnergy, step, progress.usedTypes) : null;
          const next = {
            done,
            total,
            lockedTargetId: step.sameTarget ? target.instanceId : null,
            usedTargetIds: step.distinctTargets ? [...(progress.usedTargetIds || []), target.instanceId] : [],
            ...(step.distinctEnergyTypes ? { usedTypes: slot ? [...(progress.usedTypes || []), slot] : progress.usedTypes || [] } : {}),
          };
          const moreEnergy = (player.zones.discard || []).some((c) => attachableEnergy(c, next.usedTypes));
          const moreTargets = rootsOf(player).some(
            (c) =>
              targets.includes(c) &&
              (next.lockedTargetId == null || c.instanceId === next.lockedTargetId) &&
              !next.usedTargetIds.includes(c.instanceId)
          );
          if (!moreEnergy || !moreTargets) return null;
          return ask(
            `${sourceTitle || 'Attach'}: Select an Energy card from discard to attach (${done + 1} of ${total})`,
            (player.zones.discard || []).filter((c) => attachableEnergy(c, next.usedTypes)),
            next,
            step.upTo
          );
        };
        // Magma Basin: attaching in this way puts damage counters on the target.
        const applyAttachmentDamage = (target) => {
          if (!step.damage || !target) return;
          target.damage = (target.damage || 0) + step.damage * 10;
          events.push({
            type: 'damageUpdated',
            instanceId: target.instanceId,
            damage: target.damage,
          });
          events.push({
            type: 'damageCountersPlaced',
            instanceId: target.instanceId,
            damage: target.damage,
          });
        };
        const attachableEnergy = (c, usedTypes = progress.usedTypes) =>
          discardEnergyFits(c, step) && (!step.distinctEnergyTypes || freeEnergyTypeSlot(c, step, usedTypes) !== null);
        const energyCandidates = discard.filter((c) => attachableEnergy(c));
        // Recorded here, not only from the events array: a resume carries fresh events, so an
        // "if you attached any Energy" draw after a declined second pick would miss the first attach.
        const attachTo = (energyCard, target) => {
          attachToRoot(player, energyCard, target, events);
          applyAttachmentDamage(target);
          context.attachedEnergy = true;
          context.attachedTargetId = target.instanceId;
        };
        const ask = (prompt, options, memo, optional = false, max = 1) => {
          context[memoKey] = memo;
          return createPendingChoice({
            player: playerId,
            prompt,
            source: sourceTitle,
            options,
            min: optional ? 0 : 1,
            max,
            cancellable: false,
            stateVersion: draft.stateVersion,
            stepIndex: idx,
            resumeToken: {
              effectType,
              sourceInstanceId: sourceCard?.instanceId,
              initiatorPlayerId: playerId,
              stepIndex: idx,
              steps,
              context,
              budgetCount: budget.count,
            },
          });
        };

        // "Choose up to N of your Ancient Pokémon … to each of them" (Professor Sada's Vitality):
        // the Pokémon are picked first, on the mat, then one required Energy pick each. Optional
        // Energy picks read a Done on an untapped carousel card as a decline and lost an attach.
        if (step.upTo && step.distinctTargets) {
          const memo = context[memoKey];
          const liveTarget = (id) => targets.find((c) => c.instanceId === id);
          // Attaches to the queued Pokémon in order; a discard of identical Energy needs no pick.
          const attachToQueue = (queue) => {
            while (queue.length > 0) {
              const target = liveTarget(queue[0]);
              const energies = (player.zones.discard || []).filter((c) => attachableEnergy(c));
              if (energies.length === 0) break;
              if (!target) {
                queue.shift();
                continue;
              }
              if (new Set(energies.map((c) => c.name)).size > 1) {
                return ask(
                  `${sourceTitle || 'Attach'}: Choose a Basic Energy to attach to ${topCardOf(player, target).name}`,
                  energies,
                  { phase: 'energy', queue }
                );
              }
              attachTo(energies[0], target);
              queue.shift();
            }
            delete context[memoKey];
            return null;
          };

          if (memo?.phase === 'energy' && stepSelection) {
            const queue = [...memo.queue];
            const energyCard = energyCandidates.find((c) => c.instanceId === stepSelection[0]);
            const target = liveTarget(queue[0]);
            if (energyCard && target) attachTo(energyCard, target);
            else events.push({ type: 'effectStepSkipped', reason: 'target_not_found' });
            queue.shift();
            const pending = attachToQueue(queue);
            if (pending) return { pendingChoice: pending, completed: false };
            break;
          }

          if (memo?.phase === 'targets' && stepSelection) {
            const chosen = [...new Set(stepSelection)].filter((id) => liveTarget(id)).slice(0, memo.max);
            const pending = attachToQueue(chosen);
            if (pending) return { pendingChoice: pending, completed: false };
            break;
          }

          if (energyCandidates.length === 0 || targets.length === 0) {
            events.push({ type: 'effectStepSkipped', reason: 'no_energy_or_target' });
            break;
          }
          const max = Math.min(step.count || 1, targets.length, energyCandidates.length);
          const choice = ask(
            `${sourceTitle || 'Attach'}: Choose ${step.target || 'your Pokémon'}`,
            targets,
            { phase: 'targets', max },
            true,
            max
          );
          return { pendingChoice: choice, completed: false };
        }

        if (stepSelection && context[memoKey]?.energyId != null) {
          // Edge Case 10: both the Energy and the target are re-resolved from live state
          const energyCard = energyCandidates.find((c) => c.instanceId === context[memoKey].energyId);
          const targetCard = targets.find((c) => c.instanceId === stepSelection[0]);
          delete context[memoKey];
          if (energyCard && targetCard) {
            attachTo(energyCard, targetCard);
            const more = continueAttaching(targetCard, energyCard);
            if (more) return { pendingChoice: more, completed: false };
          } else {
            events.push({ type: 'effectStepSkipped', reason: 'target_not_found' });
          }
          break;
        }

        // An "up to" attach (Dino Cry, Electrode-GX) may stop with an empty Energy pick.
        if (step.upTo && Array.isArray(stepSelection) && stepSelection.length === 0) {
          delete context[memoKey];
          break;
        }

        const chosenEnergy = stepSelection
          ? energyCandidates.find((c) => c.instanceId === stepSelection[0])
          : null;
        if (stepSelection && (!chosenEnergy || targets.length === 0)) {
          delete context[memoKey];
          events.push({ type: 'effectStepSkipped', reason: 'target_not_found' });
          break;
        }
        if (chosenEnergy) {
          if (targets.length === 1) {
            attachTo(chosenEnergy, targets[0]);
            delete context[memoKey];
            const more = continueAttaching(targets[0], chosenEnergy);
            if (more) return { pendingChoice: more, completed: false };
            break;
          }
          const choice = ask(
            `${sourceTitle || 'Attach'}: Choose ${step.target || 'a Pokémon'} to attach ${chosenEnergy.name} to`,
            targets,
            { ...progress, total, energyId: chosenEnergy.instanceId }
          );
          return { pendingChoice: choice, completed: false };
        }

        if (energyCandidates.length === 0 || targets.length === 0) {
          events.push({ type: 'effectStepSkipped', reason: 'no_energy_or_target' });
          break;
        }

        const choice = ask(
          `${sourceTitle || 'Attach'}: Select an Energy card from discard to attach`,
          energyCandidates,
          { total },
          step.upTo
        );
        return { pendingChoice: choice, completed: false };
      }

      default:
        // No handler: report it, so a caller never counts this as the effect happening
        // (an ability is not spent on it, I89).
        events.push({ type: 'effectStepSkipped', reason: 'unsupported_step', step: step.type });
        break;
    }
  }

  // A request made before a resume left its event in an earlier command: say it again here.
  if (context.turnEnds && !events.some((e) => e.type === 'turnEndRequested' && e.playerId === playerId)) {
    events.push({ type: 'turnEndRequested', playerId, instanceId: sourceCard?.instanceId });
  }
  return { pendingChoice: null, completed: true, turnEnds: Boolean(context.turnEnds) };
}
