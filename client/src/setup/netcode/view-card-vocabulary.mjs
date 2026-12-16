/**
 * @file The facts about a view that the renderer (apply-view.js), the sync check and the
 * manual board tools (manual-card-commands.mjs) must read the same way. DOM-free, so all load it.
 */

// Zones whose cards are in play: the Active Pokémon and the Bench.
export const PLAY_ZONES = ['active', 'bench'];

/**
 * A view card's damage in HP, 0 when it carries none.
 *
 * @param {{ damage?: number }} card
 * @returns {number}
 */
export function damageOf(card) {
  return typeof card?.damage === 'number' && card.damage > 0 ? card.damage : 0;
}

// The state of a Pokémon in play: the server keeps it on the root of the stack (the Basic, D40),
// while the card a player sees and taps is the top Evolution.
export const HOLDER_STATE_FIELDS = Object.freeze([
  'damage',
  'specialCondition',
  'poisoned',
  'burned',
  'poisonCounters',
  'burnCounters',
  'asleepFlips',
  'attackMarkers',
  'attackDamageTaken',
  'rotation',
  'lastEvolvedTurn',
]);

/**
 * Gives an Evolution card of an evolved Pokémon its Pokémon's state, so everything that reads the
 * card a player tapped (the card menu, the glow, the manual board tools) reads the damage and
 * conditions that are really on it. A field the root lacks is removed, not left stale.
 *
 * @param {object} evolutionCard the renderer's copy of an Evolution's view card (written to)
 * @param {object} rootCard the view card of the stack's root
 * @returns {object} `evolutionCard`
 */
export function stampHolderState(evolutionCard, rootCard) {
  if (!evolutionCard || !rootCard || evolutionCard === rootCard) return evolutionCard;
  for (const field of HOLDER_STATE_FIELDS) {
    if (rootCard[field] === undefined) delete evolutionCard[field];
    else evolutionCard[field] = rootCard[field];
  }
  return evolutionCard;
}

/**
 * The legacy `user` ('self' | 'opp') of a view side ('you' | 'them').
 *
 * @param {'you'|'them'} side
 * @returns {'self'|'opp'}
 */
export function userOfSide(side) {
  return side === 'you' ? 'self' : 'opp';
}

/**
 * The view side ('you' | 'them') of a legacy `user` ('self' | 'opp').
 *
 * @param {'self'|'opp'} user
 * @returns {'you'|'them'}
 */
export function sideOfUser(user) {
  return user === 'self' ? 'you' : 'them';
}
