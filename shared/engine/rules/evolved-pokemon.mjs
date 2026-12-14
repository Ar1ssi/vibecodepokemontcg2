// Evolution rules that need the cards a player owns or the stack a Pokémon stands on: Rare Candy
// targets, which Basics can evolve, what a Trainer may target. How a stack is stored and read
// (roots, the top card, the view) is pokemon-in-play.mjs. Pure and DOM-free.

import { isPokemon } from '../cards.mjs';
import { isRoot, topPokemonCard, unattachedIn } from '../pokemon-in-play.mjs';
import {
  normalizeStage,
  pokemonNamesMatch,
  STAGE1_EVOLVES_FROM,
  cleanPokemonName,
  evolutionNamesOf,
  persistsConditionsOnEvolve,
} from './evolution.mjs';
import { formsAllowEvolution } from './pokemon-forms.mjs';
import { clearConditionsOnEvolve } from './special-conditions.mjs';

function isToolKind(card) {
  const subtypes = Array.isArray(card?.subtypes) ? card.subtypes.join(' ') : card?.subtypes || '';
  return `${card?.type || ''} ${card?.trainerType || ''} ${subtypes}`.toLowerCase().includes('tool');
}

/**
 * Whether Rare Candy may put this Stage 2 onto this Basic. A Stage 2 names only its Stage 1
 * (evolvesFrom), so the Basic comes from, in order: a known Stage 1 card of that name (the
 * player's own cards, so a homebrew line wins), the `evolvesFromBase` the client resolved at deck
 * load (from the printed card of that name), the static Stage 1 table. Only when none of them can
 * trace the line (no evolvesFrom data) is it allowed.
 * @param {object} stage2
 * @param {object} basic
 * @param {object[]} knownCards Cards whose evolvesFrom can name the Stage 1's Basic
 */
export function stage2EvolvesFromBasic(stage2, basic, knownCards = []) {
  if (!formsAllowEvolution(stage2, basic, { rareCandy: true })) return false;
  const stage1Name = stage2?.evolvesFrom;
  if (!stage1Name) return true;
  const basicNames = evolutionNamesOf(basic);
  const namesBasic = (from) => basicNames.some((name) => pokemonNamesMatch(from, name));
  const stage1s = knownCards.filter((c) => c?.name === stage1Name && c.evolvesFrom);
  if (stage1s.length > 0) return stage1s.some((stage1) => basicNames.includes(stage1.evolvesFrom));
  if (stage2.evolvesFromBase) return namesBasic(stage2.evolvesFromBase);
  const tabled = STAGE1_EVOLVES_FROM.get(String(stage1Name).toLowerCase()) ||
    STAGE1_EVOLVES_FROM.get(cleanPokemonName(stage1Name));
  return tabled ? namesBasic(tabled) : true;
}

/**
 * The unevolved Basic Pokémon in play that a Stage 2 may skip onto (Rare Candy, Cynthia's Ambition):
 * not one put into play this turn (`turnNumber` null skips that gate).
 * @param {object} player Server-state player
 * @param {number|null} [turnNumber]
 * @returns {object[]}
 */
export function evolvableBasics(player, turnNumber = null) {
  const inPlay = [...(player?.zones?.active || []), ...(player?.zones?.bench || [])];
  return inPlay.filter(
    (c) =>
      isRoot(c) &&
      topPokemonCard(inPlay, c) === c &&
      (normalizeStage(c.stage) || 'Basic') === 'Basic' &&
      (turnNumber == null || c.enteredPlayTurn == null || c.enteredPlayTurn !== turnNumber)
  );
}

/**
 * Rare Candy options: each Stage 2 in hand with the unevolved Basics in play it can evolve.
 * @param {object} player Server-state player
 * @param {object[]} knownCards See stage2EvolvesFromBasic
 * @returns {{stage2: object, basics: object[]}[]} Only entries with at least one Basic
 */
export function rareCandyOptions(player, knownCards = [], turnNumber = null) {
  const basics = evolvableBasics(player, turnNumber);
  return (player?.zones?.hand || [])
    .filter((c) => isPokemon(c) && normalizeStage(c.stage) === 'Stage 2')
    .map((stage2) => ({
      stage2,
      basics: basics.filter((basic) => stage2EvolvesFromBasic(stage2, basic, knownCards)),
    }))
    .filter((option) => option.basics.length > 0);
}

/**
 * Every card the player owns, for tracing evolution lines. Own cards only: the playtest bot
 * knows its own deck list and nothing of the opponent's, and must reach the same answer.
 */
export function ownedCards(player) {
  return Object.values(player?.zones || {}).filter(Array.isArray).flat();
}

/**
 * Marks each Basic Pokémon of the player that can evolve (Bravery Charm: "… and can evolve"): a card
 * of theirs names it in evolvesFrom / evolvesFromBase, or the static Stage 1 table does. The cards the
 * game knows of are the only evidence there is: a Basic whose Evolutions are all outside the deck
 * and the table reads as unable to evolve. Rerun when card stats land (cardStatsCommand).
 * @param {object} player Server-state player
 */
export function stampCanEvolve(player) {
  const pokemon = ownedCards(player).filter(isPokemon);
  const tabled = [...STAGE1_EVOLVES_FROM.values()];
  for (const card of pokemon) {
    if ((normalizeStage(card.stage) || 'Basic') !== 'Basic') continue;
    const names = evolutionNamesOf(card);
    const namesCard = (from) => Boolean(from) && names.some((name) => pokemonNamesMatch(from, name));
    const evolves =
      tabled.some(namesCard) ||
      pokemon.some((other) => other !== card && [other.evolvesFromBase, other.evolvesFrom].some(namesCard));
    if (evolves) card.canEvolve = true;
    else delete card.canEvolve;
  }
}

/**
 * Counts that decide whether a targeted Trainer has anything to act on
 * (trainer-play-conditions.mjs), from a server-state player.
 */
export function trainerTargetCounts(player, knownCards = [], turnNumber = null) {
  const inPlay = [...(player?.zones?.active || []), ...(player?.zones?.bench || [])];
  const roots = unattachedIn(inPlay);
  return {
    rareCandyOptionCount: rareCandyOptions(player, knownCards, turnNumber).length,
    toolTargetCount: roots.filter(
      (root) => !inPlay.some((c) => c.attachedTo === root.instanceId && isToolKind(c))
    ).length,
  };
}

/**
 * Evolving resets the Pokémon (design 075 slice 10; compendium 317): Special Conditions are
 * removed — except under Sea of Nothingness, whose stadium keeps them — and the attack and
 * retreat locks end, exactly as moving the card between Active and Bench would
 * ("can't attack during your next turn" / "can't retreat" are effects on the Pokémon, ended
 * normally by evolving). Called from the hand-evolution attach path and from searchEvolve.
 * @param {object} host The in-play Pokémon root the new Evolution landed on
 * @param {{ stadium?: object }} opts The Stadium card (or {card}) in play, if any
 */
export function resetOnEvolve(host, { stadium } = {}) {
  if (!host) return;
  // A statusLock Pokémon (Dead End GX) keeps its conditions through the evolution.
  if (!persistsConditionsOnEvolve(stadium?.card || stadium)) clearConditionsOnEvolve(host);
  delete host.cannotAttackUntilTurn;
  delete host.cannotAttackAttackName;
  delete host.cannotRetreatUntilTurn;
}
