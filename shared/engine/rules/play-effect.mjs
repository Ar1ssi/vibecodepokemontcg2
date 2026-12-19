// Design 075 slice 14: a play whose effect cannot change the game state is illegal
// (compendium 906, 922, 924, 925, 939, 1757, 1000, 1677, 1699, 170, 2109). Pure.
//
// `stepCanChangeState(step, facts)` answers for one parsed effect step (trainer-effects.mjs
// or the ability step plan). `cardHasEffect(steps, facts)` is the playability rule: (a) some
// non-cost step can change state, and (b) a first effect step that puts a card onto the
// Bench, or a step marked `requiresPrevious`, can itself change state.
//
// Facts are optional, field by field: an unknown fact (null/undefined) never refuses, so a
// caller that sees only part of the board (the playtest bot) stays permissive. Unknown step
// types answer true for the same reason.
//
// facts = {
//   deckCount, handCount,
//   discardKinds: { pokemon, basicPokemon, pokemonByType: {water: n}, trainer, energy },
//   benchSpace, damagedOwn, conditionedOwn, inPlayCount,
//   evolvableTargets (Pokémon a Trainer may evolve this turn),
//   evolvableIfJustPlayed (the same with the just-played gate lifted: Wally, Salvatore),
//   inPlayNameCopies: { lowercased in-play Pokémon name: public copies of that name },
//   canAttachFromDiscard(step): the executor's own Energy and target filters (the server sets it),
// }

import { isEnergy, isPokemon, isTrainer, isBasicPokemon } from '../cards.mjs';
import { hasAnyCondition } from './special-conditions.mjs';
import { benchSpaceFor } from './bench-limit.mjs';
import { cardItself, isRoot, topPokemonCard } from '../pokemon-in-play.mjs';
import {
  stadiumAllowsSameTurnEvolution,
  stadiumPrintsSameTurnMegaEvolution,
  stadiumPrintsSameTurnTeraEvolution,
} from './stadium-effects.mjs';

/** Steps that are paid before the effect; paying them is not an effect (compendium 906). */
const COST_STEP_TYPES = new Set(['discardCost', 'optionalDiscardCost', 'playCopies']);

/** Copies of one name a deck may hold. */
const MAX_COPIES = 4;

const BENCH_PLACEMENT_TYPES = new Set(['fossilItem', 'reviveFromDiscard']);

/** Unknown counts never refuse; a known count must be at least one. */
const hasAny = (count) => count == null || count > 0;

function putsOntoBench(step) {
  if (BENCH_PLACEMENT_TYPES.has(step.type) && step.side !== 'opponent') return true;
  return /^(searchDeck|searchAbility|search)$/.test(step.type) && /^bench$/i.test(String(step.destination || ''));
}

function deckSearchCanFind(step, facts) {
  if (putsOntoBench(step) && !hasAny(facts.benchSpace)) return false;
  if (step.sameNameInPlay && facts.inPlayNameCopies) {
    // Repeat Ball: every name it could look for has all its copies public (1677, 1699).
    const copies = Object.values(facts.inPlayNameCopies);
    if (!copies.some((count) => count < MAX_COPIES)) return false;
  }
  return hasAny(facts.deckCount);
}

function discardHolds(step, facts) {
  const kinds = facts.discardKinds;
  if (!kinds) return true;
  const what = String(step.what || '').toLowerCase();
  if (/pok[eé]mon/.test(what)) return kinds.pokemon > 0;
  if (/energy/.test(what)) return kinds.energy > 0;
  if (/trainer|item|supporter|tool|stadium/.test(what)) return kinds.trainer > 0;
  return kinds.pokemon + kinds.trainer + kinds.energy > 0;
}

function reviveCanFind(step, facts) {
  // The opponent-side gust Tools read the opponent's board; their facts are not gathered.
  if (step.side === 'opponent') return true;
  if (!hasAny(facts.benchSpace)) return false;
  const kinds = facts.discardKinds;
  if (!kinds) return true;
  if (step.pokemonType) {
    return (kinds.pokemonByType?.[step.pokemonType] ?? 0) > 0 && (step.anyStage || kinds.basicPokemon > 0);
  }
  return kinds.basicPokemon > 0;
}

function healCanChange(step, facts) {
  if (facts.damagedOwn == null) return true;
  return facts.damagedOwn || Boolean(step.cure && facts.conditionedOwn);
}

function branchCanChange(branch, facts) {
  const steps = Array.isArray(branch) ? branch : branch ? [branch] : [];
  return steps.some((step) => stepCanChangeState(step, facts));
}

/** A coin decides between branches; the flip alone changes nothing (Life Herb, 925). */
function coinFlipCanChange(step, facts) {
  const outcomes = (step.outcomes || []).map((outcome) => outcome.steps);
  return [step.heads, step.tails, ...outcomes].some((branch) => branchCanChange(branch, facts));
}

const deckHasCards = (step, facts) => hasAny(facts.deckCount);

const STEP_CAN_CHANGE = {
  // Drawing from an empty deck changes nothing (Professor Juniper, 924).
  draw: deckHasCards,
  drawAbility: deckHasCards,
  drawUntil: deckHasCards,
  discardHandThenDraw: deckHasCards,
  // Searches: an empty deck, a full Bench for a Bench search (Mustard, 1757), or a
  // same-name search with every copy public (Repeat Ball) find nothing; Quick Search (170).
  searchDeck: deckSearchCanFind,
  searchAbility: deckSearchCanFind,
  search: deckSearchCanFind,
  // Evosoda needs a Pokémon it can evolve (1000); Wally's printed timing lifts the
  // just-played ban, so only a Pokémon that evolved this turn is still out.
  searchEvolve: (step, facts) =>
    hasAny(facts.deckCount) &&
    hasAny(step.printedEvolveTiming ? (facts.evolvableIfJustPlayed ?? facts.inPlayCount) : facts.evolvableTargets),
  healAmount: healCanChange,
  coinFlip: coinFlipCanChange,
  recursion: discardHolds,
  // Sordward & Shielbert: no Trainer card in the discard pile means nothing to choose or ask about.
  discardTrainerBargain: (step, facts) => !facts.discardKinds || facts.discardKinds.trainer > 0,
  // Archie's Ace in the Hole with no {W} Pokémon in the discard (939).
  reviveFromDiscard: reviveCanFind,
  // An Ability's "you may discard … If you do, draw" discards as its effect, not as a
  // cost: usable with an empty deck while the hand has a card (the design's MATCH row).
  discardCostAbility: (step, facts) => hasAny(facts.handCount),
  // Melony with no Pokémon V, or no {W} Energy in the discard pile: nothing to attach.
  attachFromDiscard: (step, facts) =>
    typeof facts.canAttachFromDiscard === 'function' ? facts.canAttachFromDiscard(step) : true,
};

/**
 * Whether one effect step can change the game state on this board.
 * Unknown step types answer true.
 */
export function stepCanChangeState(step, facts = {}) {
  if (!step || typeof step !== 'object') return true;
  const canChange = STEP_CAN_CHANGE[step.type];
  return canChange ? Boolean(canChange(step, facts || {})) : true;
}

/**
 * Whether playing a card (or using an Ability) with these steps would change anything.
 * Playable iff (a) some non-cost step can change state, and (b) a first effect step that
 * puts a card onto the Bench can itself change state. A step marked `requiresPrevious`
 * ("If you do" / "in this way") counts only while the effect step before it can change
 * state: Mustard's draw dies with its search (1757).
 */
export function cardHasEffect(steps = [], facts = {}) {
  const effectSteps = (Array.isArray(steps) ? steps : []).filter((step) => !COST_STEP_TYPES.has(step?.type));
  if (effectSteps.length === 0) return true;
  if (putsOntoBench(effectSteps[0]) && !stepCanChangeState(effectSteps[0], facts)) return false;
  let previousLive = true;
  let anyLive = false;
  for (const step of effectSteps) {
    const live = stepCanChangeState(step, facts) && (!step.requiresPrevious || previousLive);
    anyLive ||= live;
    previousLive = live;
  }
  return anyLive;
}

/** Kind counts of a discard pile, for the discard-reading steps. */
export function summarizeDiscard(cards = []) {
  const kinds = { pokemon: 0, basicPokemon: 0, pokemonByType: {}, trainer: 0, energy: 0 };
  for (const card of cards) {
    if (isPokemon(card)) {
      kinds.pokemon += 1;
      if (isBasicPokemon(card)) kinds.basicPokemon += 1;
      for (const type of card.types || []) {
        const key = String(type).toLowerCase();
        kinds.pokemonByType[key] = (kinds.pokemonByType[key] || 0) + 1;
      }
    } else if (isEnergy(card)) kinds.energy += 1;
    else if (isTrainer(card)) kinds.trainer += 1;
  }
  return kinds;
}

function inPlayNameCopies(player, roots) {
  const zones = player.zones || {};
  const inPlay = [...(zones.active || []), ...(zones.bench || [])];
  const publicCards = [...inPlay, ...(zones.discard || []), ...(zones.lostZone || [])];
  const copies = {};
  for (const root of roots) {
    const name = String((topPokemonCard(inPlay, root) || root).name || '').toLowerCase();
    if (!name || name in copies) continue;
    // A copy is a card: the Basic under an Evolution counts by its own name.
    copies[name] = publicCards.filter((card) => String(cardItself(card)?.name || '').toLowerCase() === name).length;
  }
  return copies;
}

/** The facts `cardHasEffect` reads, from the server state, for `playerId`. */
export function buildBoardFacts(state, playerId) {
  const player = state?.players?.[playerId];
  if (!player) return {};
  const zones = player.zones || {};
  const roots = [...(zones.active || []), ...(zones.bench || [])].filter((card) => isRoot(card) && isPokemon(card));
  const turnNumber = state.turn?.number;
  // A Stadium that lifts a same-turn gate (Forest of Vitality, Ange Floette) may open any
  // Pokémon: which one depends on the Evolution card, so every Pokémon counts.
  const stadium = state.stadium?.card || state.stadium;
  const inPlay = [...(zones.active || []), ...(zones.bench || [])];
  const stadiumOpens = (card) =>
    stadiumPrintsSameTurnMegaEvolution(stadium) ||
    stadiumPrintsSameTurnTeraEvolution(stadium) ||
    stadiumAllowsSameTurnEvolution(stadium, { playerId, pokemon: topPokemonCard(inPlay, card) || card });
  const evolvedThisTurn = (card) => Boolean(player.flags?.evolved?.[card.instanceId]);
  return {
    deckCount: (zones.deck || []).length,
    handCount: (zones.hand || []).length,
    discardKinds: summarizeDiscard(zones.discard || []),
    benchSpace: benchSpaceFor(state, playerId),
    damagedOwn: roots.some((card) => (card.damage || 0) > 0),
    conditionedOwn: roots.some((card) => hasAnyCondition(card)),
    inPlayCount: roots.length,
    evolvableTargets: roots.filter(
      (card) => (card.enteredPlayTurn !== turnNumber && !evolvedThisTurn(card)) || stadiumOpens(card)
    ).length,
    evolvableIfJustPlayed: roots.filter((card) => !evolvedThisTurn(card) || stadiumOpens(card)).length,
    inPlayNameCopies: inPlayNameCopies(player, roots),
  };
}
