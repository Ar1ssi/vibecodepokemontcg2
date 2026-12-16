// Card-printed restrictions on playing a Trainer that the server enforces (reduce.mjs
// validateLegality) and the playtest bot must respect when listing moves (e2e-options.mjs).
// One implementation so the two cannot drift. Pure and DOM-free.

import { parseTrainerEffect } from './trainer-effects.mjs';
import { cardHasEffect } from './play-effect.mjs';
import { hasCondition } from './special-conditions.mjs';
import { normalizeStage } from './evolution.mjs';
import { cardPrintedText } from './trainer-card-text.mjs';
import { hybridItemText } from './hybrid-trainer.mjs';

function kindText(card) {
  const subtypes = Array.isArray(card?.subtypes) ? card.subtypes.join(' ') : card?.subtypes || '';
  return `${card?.type || ''} ${card?.trainerType || ''} ${subtypes}`.toLowerCase();
}

export function isToolTrainer(card) {
  return kindText(card).includes('tool');
}

// Pokémon Tools and Technical Machines (older TMs are printed as Items but attach like Tools).
// A lock on "Item cards" (Budew Itchy Pollen) never stops them; only a Tool or Trainer lock does.
export function isToolOrMachineTrainer(card) {
  return isToolTrainer(card) || /technical machine/i.test(String(card?.name || ''));
}

export function isSupporterTrainer(card) {
  return kindText(card).includes('supporter');
}

/**
 * @param {object} params
 * @param {object} params.card The Trainer being played
 * @param {number} params.turnNumber Game turn number (1 = the first player's first turn)
 * @param {number} params.myPrizes Prize cards the playing player has left
 * @param {number} params.opponentPrizes Prize cards the opponent has left
 * @param {string|null} [params.stadiumName] Name of the Stadium in play, if any
 * @param {number} [params.handCount] Cards in hand, including the Trainer being played
 * @param {string[]|null} [params.handNames] Names of every card in hand, including the Trainer
 *   being played; null when unknown
 * @param {number} [params.benchCount] Benched Pokémon
 * @param {number} [params.benchLimit] How many Pokémon this player may bench (benchLimitFor)
 * @param {number|null} [params.rareCandyOptionCount] Stage 2 cards in hand with a Basic in play they
 *   can evolve (evolved-pokemon.mjs rareCandyOptions); null when unknown
 * @param {number|null} [params.toolTargetCount] Pokémon in play with no Tool attached; null when unknown
 * @param {number|null} [params.lostZoneCount] Cards in the player's Lost Zone; null when unknown
 * @param {object|null} [params.opponentActive] The opponent's Active Pokémon (top card, with its
 *   Special Conditions); undefined when unknown, null when the spot is empty
 * @param {object|null} [params.ownActive] The playing player's Active Pokémon (top card);
 *   undefined when unknown, null when the spot is empty
 * @param {boolean|null} [params.koedLastOppTurn] Whether any of the player's Pokémon were Knocked
 *   Out during the opponent's last turn; null when unknown
 * @param {{name: string, types: string[]}[]|null} [params.koedLastOppTurnVictims] Those Pokémon
 * @param {number|null} [params.ownAttachedEnergyCount] Energy cards attached to the player's
 *   Pokémon; null when unknown
 * @param {number|null} [params.handEnergyCount] Energy cards in the player's hand; null when unknown
 * @param {number|null} [params.handPokemonCount] Pokémon cards in the player's hand; null when unknown
 * @param {number|null} [params.discardKnockedOutCount] Pokémon in the player's discard pile that were
 *   Knocked Out (Max Revive); null when unknown
 * @param {boolean} [params.evolutionCardsLocked] An in-play Power stops Evolution cards being played
 *   (ability-combat.mjs abilityEvolutionCardLock)
 * @param {object|null} [params.boardFacts] What the play could act on (play-effect.mjs
 *   buildBoardFacts); null skips the no-effect check
 * @returns {string|null} Why the card cannot be played, or null when it can
 */
export function trainerPlayBlockReason({
  card,
  turnNumber,
  myPrizes,
  opponentPrizes,
  stadiumName = null,
  stadiumPlayedThisTurn = false,
  handCount = Infinity,
  handNames = null,
  benchCount = 0,
  benchLimit = 5,
  opponentBenchCount = null,
  rareCandyOptionCount = null,
  toolTargetCount = null,
  lostZoneCount = null,
  opponentActive = undefined,
  ownActive = undefined,
  koedLastOppTurn = null,
  koedLastOppTurnVictims = null,
  ownAttachedEnergyCount = null,
  handEnergyCount = null,
  handPokemonCount = null,
  discardKnockedOutCount = null,
  evolutionCardsLocked = false,
  boardFacts = null,
}) {
  if (!card) return null;
  const parsed = parseTrainerEffect(cardPrintedText(card));
  if (isSupporterTrainer(card) && turnNumber === 1 && !parsed.turnOnePermission) {
    return "The player going first can't play a Supporter on turn 1.";
  }
  const kind = kindText(card);
  if (kind.includes('stadium')) {
    if (stadiumPlayedThisTurn) {
      return 'You can only play 1 Stadium card per turn.';
    }
    if (stadiumName) {
      const same = String(stadiumName).trim().toLowerCase() === String(card.name || '').trim().toLowerCase();
      if (same) return 'A Stadium card with the same name is already in play.';
    }
  }
  const condition = parsed.playCondition;
  const cost = parsed.steps?.[0]?.type === 'discardCost' ? parsed.steps[0].count || 1 : 0;
  if (cost > 0 && handCount - 1 < cost) return 'Not enough cards in hand to pay discard cost.';
  // Max Revive gym2-117: "Discard 2 Energy cards from your hand in order to …".
  if (cost > 0 && parsed.steps[0].energyOnly && handEnergyCount != null && handEnergyCount < cost) {
    return 'Not enough Energy cards in hand to pay discard cost.';
  }
  // WotC "Discard 1 Energy card attached to … your Pokémon in order to …" (Super Potion base1-90).
  if (parsed.steps?.[0]?.type === 'discardOwnAttachedEnergy' && parsed.steps[0].cost && ownAttachedEnergyCount === 0) {
    return 'No Energy attached to your Pokémon to pay the cost.';
  }
  // Pokémon Communication / Pokémon Trader base1-77: a Pokémon from the hand goes into the deck first.
  if (parsed.steps?.[0]?.type === 'handCardToDeck' && parsed.steps[0].what === 'Pokémon' && handPokemonCount === 0) {
    return 'You need a Pokémon in your hand to play this card.';
  }
  const effectSteps = (parsed.steps || []).filter((step) => step.type !== 'discardCost');
  if (effectSteps.some((step) => step.knockedOut) && discardKnockedOutCount === 0) {
    return 'No Pokémon that was Knocked Out is in your discard pile.';
  }
  if (
    effectSteps.length > 0 &&
    (effectSteps.every((step) => step.destination === 'bench') || effectSteps.some((step) => step.type === 'fossilItem')) &&
    benchCount >= benchLimit
  ) {
    return 'bench_full';
  }
  // Escape Rope: "If a player does not have a Benched Pokémon, they don't switch Pokémon" — the
  // card needs only one player able to switch (design 094 R11).
  const eachPlayerSwitches = effectSteps.some((step) => step.ownerPicksOutgoing);
  if (eachPlayerSwitches && benchCount === 0 && opponentBenchCount === 0) return 'No Benched Pokémon to switch with.';
  // Prime Catcher / Guzma: "If you do, switch your Active …" only follows the opponent's switch,
  // so an empty Bench of your own doesn't stop the card (the executor skips that half).
  if (
    !eachPlayerSwitches &&
    effectSteps.some((step) => step.type === 'switchOwn' && !step.afterOpponentSwitch) &&
    benchCount === 0
  ) {
    return 'No Benched Pokémon to switch with.';
  }
  if (
    !eachPlayerSwitches &&
    effectSteps.some((step) => step.type === 'switchOpponent' || step.type === 'switchOpponentOut') &&
    opponentBenchCount === 0
  ) {
    return 'Opponent has no Benched Pokémon to switch.';
  }
  // A hybrid Tool can still be played as its Item (hybrid-trainer.mjs).
  if (isToolTrainer(card) && toolTargetCount === 0 && !hybridItemText(card)) {
    return 'No Pokémon to attach this Tool to.';
  }
  const evolvesStage2 = effectSteps.some((step) => step.type === 'evolveStage2');
  if (evolvesStage2 && turnNumber <= 2) {
    return "You can't use this card during your first turn.";
  }
  if (evolvesStage2 && evolutionCardsLocked) {
    return 'A Pokémon Power stops Evolution cards being played.';
  }
  if (evolvesStage2 && rareCandyOptionCount === 0) {
    return 'You need a Stage 2 Pokémon in hand that evolves from a Basic Pokémon you have in play.';
  }
  const maxOpponentPrizes = condition?.match(/^opponentPrizes<=(\d+)$/);
  if (maxOpponentPrizes && opponentPrizes > Number(maxOpponentPrizes[1])) {
    return `Your opponent must have ${maxOpponentPrizes[1]} or fewer Prize cards remaining.`;
  }
  if (condition === 'morePrizesThanOpponent' && myPrizes <= opponentPrizes) {
    return 'You must have more Prize cards remaining than your opponent.';
  }
  if (condition === 'notFirstTurn' && turnNumber <= 2) {
    return "You can't use this card during your first turn.";
  }
  const printedConditionReason = playConditionBlockReason(condition, {
    turnNumber,
    opponentPrizes,
    stadiumName,
    handCount,
    handNames,
    cardName: card.name,
    lostZoneCount,
    opponentActive,
    ownActive,
    koedLastOppTurn,
    koedLastOppTurnVictims,
  });
  if (printedConditionReason) return printedConditionReason;
  return boardFacts ? noEffectPlayReason(card, boardFacts) : null;
}

/**
 * Design 075 slice 14: a play that cannot change the game state is illegal (compendium 906,
 * 922, 924, 925, 939, 1757, 1000, 1677, 1699). The server reads it after the play locks, so a
 * lock keeps its own reason; the bot reads it through trainerPlayBlockReason's `boardFacts`.
 * @param {object} card The Trainer being played
 * @param {object} boardFacts play-effect.mjs buildBoardFacts (fields may be unknown)
 * @returns {string|null}
 */
export function noEffectPlayReason(card, boardFacts) {
  if (!card || !boardFacts) return null;
  const text = card.text || card.effect || card.cardText || '';
  const { steps } = parseTrainerEffect(Array.isArray(text) ? text.join(' ') : text);
  return cardHasEffect(steps, boardFacts) ? null : 'This card would have no effect.';
}

/**
 * Which Active Pokémon a Trainer's play condition reads. The legality gate reads only those, so a
 * card whose condition names no Active never asks which of several Actives is meant (design 094).
 * @param {object|null} card
 * @returns {{ own: boolean, opponent: boolean }}
 */
export function playConditionActiveReads(card) {
  const condition = (card && parseTrainerEffect(cardPrintedText(card)).playCondition) || '';
  return { own: /^active(?:Type|Stage)=/.test(condition), opponent: /^opponentActive/.test(condition) };
}

function normalizeName(name) {
  return String(name || '')
    .replace(/[\u2018\u2019]/g, "'")
    .trim()
    .toLowerCase();
}

const TYPE_SYMBOL_WORDS = {
  g: 'grass',
  r: 'fire',
  w: 'water',
  l: 'lightning',
  p: 'psychic',
  f: 'fighting',
  d: 'darkness',
  m: 'metal',
  n: 'dragon',
  y: 'fairy',
  c: 'colorless',
};

function stageName(card) {
  const subtypes = Array.isArray(card?.subtypes) ? card.subtypes : [];
  return normalizeStage(card?.stage) || subtypes.map(normalizeStage).find(Boolean) || 'Basic';
}

function victimMatches(victim, qualifier) {
  const [kind, value] = qualifier.split('=');
  if (kind === 'type') {
    const word = TYPE_SYMBOL_WORDS[value];
    return (victim?.types || []).some((t) => {
      const type = String(t).toLowerCase();
      return type === word || (word === 'darkness' && type === 'dark');
    });
  }
  if (kind === 'name') {
    return String(victim?.name || '')
      .replace(/[\u2018\u2019]/g, "'")
      .toLowerCase()
      .startsWith(value);
  }
  return false;
}

// Conditions whose state the caller may not know (the playtest bot) are skipped when their
// input is null/undefined: the server always supplies them and stays the authority.
function playConditionBlockReason(condition, ctx) {
  if (!condition) return null;
  const exactPrizes = condition.match(/^opponentPrizes==([\d|]+)$/);
  if (exactPrizes) {
    const allowed = exactPrizes[1].split('|').map(Number);
    if (!allowed.includes(ctx.opponentPrizes)) {
      return `Your opponent must have exactly ${allowed.join(' or ')} Prize cards remaining.`;
    }
    return null;
  }
  const lostZone = condition.match(/^lostZone>=(\d+)$/);
  if (lostZone) {
    if (ctx.lostZoneCount != null && ctx.lostZoneCount < Number(lostZone[1])) {
      return `You need ${lostZone[1]} or more cards in your Lost Zone.`;
    }
    return null;
  }
  if (condition === 'stadiumInPlay') {
    return ctx.stadiumName ? null : 'There must be a Stadium card in play.';
  }
  const oppStage = condition.match(/^opponentActiveStage=(.+)$/);
  if (oppStage) {
    if (ctx.opponentActive === undefined) return null;
    if (stageName(ctx.opponentActive) !== oppStage[1]) {
      return `Your opponent's Active Pokémon must be a ${oppStage[1]} Pokémon.`;
    }
    return null;
  }
  // Switch Cart (Astral Radiance 154): "Switch your Active Basic Pokémon with 1 of your Benched Pokémon."
  const activeStage = condition.match(/^activeStage=(.+)$/);
  if (activeStage) {
    if (ctx.ownActive === undefined) return null;
    if (!ctx.ownActive || stageName(ctx.ownActive) !== activeStage[1]) {
      return `Your Active Pokémon must be a ${activeStage[1]} Pokémon.`;
    }
    return null;
  }
  const activeType = condition.match(/^activeType=([A-Z|]+)$/);
  if (activeType) {
    if (ctx.ownActive === undefined) return null;
    const symbols = activeType[1].split('|');
    const words = symbols.map((s) => TYPE_SYMBOL_WORDS[s.toLowerCase()]);
    const types = (ctx.ownActive?.types || []).map((t) => String(t).toLowerCase());
    const ok = types.some(
      (t) => words.includes(t) || (words.includes('darkness') && t === 'dark')
    );
    return ok ? null : `Your Active Pokémon must be a ${symbols.map((s) => `{${s}}`).join(' or ')} Pokémon.`;
  }
  if (condition === 'opponentActivePoisoned') {
    if (ctx.opponentActive === undefined) return null;
    if (!hasCondition(ctx.opponentActive, 'Poisoned')) {
      return "Your opponent's Active Pokémon must be Poisoned.";
    }
    return null;
  }
  const koed = condition.match(/^koedLastTurn(?::(.+))?$/);
  if (koed) {
    if (ctx.koedLastOppTurn == null) return null;
    const qualifier = koed[1];
    const met = qualifier
      ? Array.isArray(ctx.koedLastOppTurnVictims) &&
        ctx.koedLastOppTurnVictims.some((victim) => victimMatches(victim, qualifier))
      : ctx.koedLastOppTurn;
    return met ? null : "None of the required Pokémon were Knocked Out during your opponent's last turn.";
  }
  if (condition === 'lastCardInHand') {
    return ctx.handCount > 1 ? 'This must be the last card in your hand.' : null;
  }
  // Cross Switcher: "You must play 2 Cross Switcher cards at once."
  const copies = condition.match(/^copiesInHand>=(\d+)$/);
  if (copies) {
    if (!Array.isArray(ctx.handNames)) return null;
    const own = normalizeName(ctx.cardName);
    const held = ctx.handNames.filter((name) => normalizeName(name) === own).length;
    return held < Number(copies[1]) ? `You must play ${copies[1]} ${ctx.cardName} cards at once.` : null;
  }
  if (condition === 'onlyCopiesInHand') {
    if (!Array.isArray(ctx.handNames)) return null;
    const own = normalizeName(ctx.cardName);
    return ctx.handNames.some((name) => normalizeName(name) !== own)
      ? `You can't have any cards in your hand other than ${ctx.cardName}.`
      : null;
  }
  const handMax = condition.match(/^handCount<=(\d+)$/);
  if (handMax) {
    return ctx.handCount > Number(handMax[1]) ? 'You have too many cards in your hand to play this card.' : null;
  }
  const handMin = condition.match(/^handCount>=(\d+)$/);
  if (handMin) {
    return ctx.handCount < Number(handMin[1]) ? 'You need other cards in your hand to play this card.' : null;
  }
  if (condition === 'firstTurnOnly') {
    return ctx.turnNumber > 2 ? 'You can use this card only during your first turn.' : null;
  }
  if (condition === 'secondPlayerFirstTurn') {
    return ctx.turnNumber !== 2 ? 'You can use this card only if you go second, during your first turn.' : null;
  }
  // Greedy Dice (Steam Siege): played only from the Prize-taking prompt (knockout.mjs offerPrizeTrainer).
  if (condition === 'fromPrizeOnly') {
    return 'You can play this card only when you take it as a face-down Prize card.';
  }
  return null;
}
