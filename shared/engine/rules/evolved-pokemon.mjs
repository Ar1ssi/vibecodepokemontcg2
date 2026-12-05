// The server models an evolution as the Evolution card attached under the Basic (reduce.mjs
// attachCard), so the root card keeps the Basic's printed stats. Rules that read what the
// Pokémon *is* (HP, attacks, Weakness, Retreat Cost, ex prizes) must read the top of the stack.
// Damage, Special Conditions and instanceId stay on the root. Pure and DOM-free.

import { isPokemon } from '../cards.mjs';
import { normalizeStage, pokemonNamesMatch, STAGE1_EVOLVES_FROM, cleanPokemonName } from './evolution.mjs';
import { formsAllowEvolution } from './pokemon-forms.mjs';

const STAGE_RANK = { Basic: 0, 'Stage 1': 1, 'Stage 2': 2, MEGAHB: 3, TERAHB: 3, VMAXHB: 3, BREAK: 3 };

const PRINTED_FIELDS = [
  'name',
  'hp',
  'attacks',
  'weakness',
  'resistance',
  'types',
  'retreatCost',
  'stage',
  'subtypes',
  'abilities',
  'rarity',
];

function stageRank(card) {
  return STAGE_RANK[normalizeStage(card?.stage) || 'Basic'] ?? 0;
}

// A root without an instanceId has no stack: `attachedTo === undefined` would match every
// unattached card in the zone.
function stackEvolutions(zoneCards, root) {
  if (root?.instanceId == null) return [];
  return (zoneCards || []).filter(
    (c) => c.attachedTo === root.instanceId && isPokemon(c)
  );
}

/**
 * The Pokémon cards a "use attacks from previous Evolutions" effect may draw from:
 * the Basic (root) plus every evolution card below the current top, in stage order.
 * Returns [] for an unevolved Pokémon.
 * @param {object[]} zoneCards Cards in the zone holding the root (active or bench)
 * @param {object} root The in-play Pokémon (a card with no attachedTo)
 * @returns {object[]}
 */
export function priorEvolutionCards(zoneCards, root) {
  const top = topPokemonCard(zoneCards, root);
  if (!top || top === root) return [];
  const attached = stackEvolutions(zoneCards, root);
  return [root, ...attached.filter((c) => c !== top)];
}

/**
 * @param {object[]} zoneCards Cards in the zone holding the root (active or bench)
 * @param {object} root The in-play Pokémon (a card with no attachedTo)
 * @returns {object} The highest-stage Pokémon card in the stack; the root when unevolved
 */
export function topPokemonCard(zoneCards, root) {
  if (!root) return root;
  return stackEvolutions(zoneCards, root).reduce(
    (top, card) => (stageRank(card) >= stageRank(top) ? card : top),
    root
  );
}

/**
 * The name a player knows a card by. A Pokémon in play is stored as its root card, so an evolved
 * one is named on the card on top of its stack; any other card is named on itself.
 * @param {object} state Game state holding the players' zones
 * @param {object|null} card
 * @returns {string} '' when there is no card or it has no name
 */
export function shownName(state, card) {
  if (!card) return '';
  if (card.attachedTo == null && isPokemon(card)) {
    for (const player of Object.values(state?.players || {})) {
      for (const zoneId of ['active', 'bench']) {
        const zone = player?.zones?.[zoneId] || [];
        if (zone.some((c) => c.instanceId === card.instanceId)) return topPokemonCard(zone, card).name || '';
      }
    }
  }
  return card.name || '';
}

/**
 * The card `card` evolved from: the highest-stage card of the stack ranked below it, or the
 * root when nothing is. Reads the stack after the evolution, so a Rare Candy jump names the Basic.
 * @param {object[]} zoneCards Cards in the zone holding the root (active or bench)
 * @param {object} root The in-play Pokémon (a card with no attachedTo)
 * @param {object} card An Evolution card in that stack
 * @returns {object}
 */
export function evolvedFromCard(zoneCards, root, card) {
  const rank = stageRank(card);
  return stackEvolutions(zoneCards, root)
    .filter((c) => c !== card && stageRank(c) < rank)
    .reduce((best, c) => (stageRank(c) >= stageRank(best) ? c : best), root);
}

// The highest-stage card below the top, i.e. the Pokémon a BREAK card
// evolved from (root when the stack has no other evolution).
function previousTopPokemonCard(zoneCards, root, top) {
  return stackEvolutions(zoneCards, root)
    .filter((card) => card !== top)
    .reduce((best, card) => (stageRank(card) >= stageRank(best) ? card : best), root);
}

// Union of two printed entry lists (attacks / abilities), with the top card's
// own entry replacing the base's on a name collision.
function mergeNamedEntries(baseEntries, topEntries) {
  const merged = Array.isArray(baseEntries) ? [...baseEntries] : [];
  for (const entry of Array.isArray(topEntries) ? topEntries : []) {
    const name = String(entry?.name ?? '').toLowerCase();
    const idx = merged.findIndex(
      (existing) => String(existing?.name ?? '').toLowerCase() === name
    );
    if (idx >= 0) merged[idx] = entry;
    else merged.push(entry);
  }
  return merged;
}

const isEmptyField = (value) =>
  value === undefined ||
  value === null ||
  (Array.isArray(value) && value.length === 0);

/**
 * Read-only view of an in-play Pokémon: the root's state with the top card's printed stats.
 * A BREAK Evolution keeps the previous Evolution's attacks, Ability, Weakness,
 * Resistance and Retreat Cost (its own entries win on collision).
 * Never write through it; write damage and conditions to the root.
 */
export function evolvedView(zoneCards, root) {
  const top = topPokemonCard(zoneCards, root);
  if (!top || top === root) return root;
  const view = { ...root };
  for (const field of PRINTED_FIELDS) {
    if (top[field] !== undefined && top[field] !== null) view[field] = top[field];
  }
  // A loaded Evolution card with no Ability prints none: the Basic's Ability (Necrozma GX Light's
  // End under Ultra Necrozma GX) does not show through. Unloaded stats (no HP yet) keep the root's.
  if (top.hp != null && isEmptyField(top.abilities)) view.abilities = [];
  if (normalizeStage(top.stage) === 'BREAK') {
    const base = previousTopPokemonCard(zoneCards, root, top);
    view.attacks = mergeNamedEntries(base?.attacks, top.attacks);
    view.abilities = mergeNamedEntries(base?.abilities, top.abilities);
    for (const field of ['weakness', 'resistance', 'retreatCost']) {
      if (isEmptyField(top[field])) view[field] = base?.[field];
    }
  }
  return view;
}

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
  const stage1s = knownCards.filter((c) => c?.name === stage1Name && c.evolvesFrom);
  if (stage1s.length > 0) return stage1s.some((stage1) => stage1.evolvesFrom === basic?.name);
  if (stage2.evolvesFromBase) return pokemonNamesMatch(stage2.evolvesFromBase, basic?.name);
  const tabled = STAGE1_EVOLVES_FROM.get(String(stage1Name).toLowerCase()) ||
    STAGE1_EVOLVES_FROM.get(cleanPokemonName(stage1Name));
  return tabled ? pokemonNamesMatch(tabled, basic?.name) : true;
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
      !c.attachedTo &&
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
    const evolves =
      tabled.some((base) => pokemonNamesMatch(base, card.name)) ||
      pokemon.some(
        (other) =>
          other !== card &&
          [other.evolvesFromBase, other.evolvesFrom].some((from) => from && pokemonNamesMatch(from, card.name))
      );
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
  const roots = inPlay.filter((c) => !c.attachedTo);
  return {
    rareCandyOptionCount: rareCandyOptions(player, knownCards, turnNumber).length,
    toolTargetCount: roots.filter(
      (root) => !inPlay.some((c) => c.attachedTo === root.instanceId && isToolKind(c))
    ).length,
  };
}
