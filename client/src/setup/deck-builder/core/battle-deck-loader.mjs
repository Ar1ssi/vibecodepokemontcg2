// The battle window's deck loader: a picker of saved decks beside Set Up, so a deck can be loaded
// without opening the builder tab. Pure: the library comes in, picker options and targets go out.
import { DECK_FORMAT_BUILD_BATTLE } from '../../../../../shared/engine/formats.mjs';
import { listDecks } from './deck-library.mjs';

/** @returns {number} the cards in a saved deck: every printing's count, summed. */
export function deckCardCount(cards = {}) {
  let total = 0;
  for (const group of Object.values(cards ?? {})) {
    for (const variant of group?.cards ?? []) {
      const count = Number(variant?.count);
      if (Number.isFinite(count) && count > 0) total += count;
    }
  }
  return total;
}

/**
 * The picker's options, in library order. An empty deck is left out: there is nothing to load.
 * @returns {{ id: string, label: string }[]}
 */
export function deckLoaderOptions(library) {
  return listDecks(library)
    .map((deck) => ({ deck, count: deckCardCount(deck.cards) }))
    .filter(({ count }) => count > 0)
    .map(({ deck, count }) => {
      const name = String(deck.name ?? '').trim() || 'Untitled deck';
      const format = deck.format === DECK_FORMAT_BUILD_BATTLE ? ' · B&B' : '';
      return { id: deck.id, label: `${name} (${count})${format}` };
    });
}

/**
 * The deck to show picked: the one picked before if it is still there, else the last one played,
 * else the first.
 * @returns {string|null}
 */
export function pickedDeckId(options, { current = null, lastPlayed = null } = {}) {
  const ids = new Set(options.map((option) => option.id));
  if (current && ids.has(current)) return current;
  if (lastPlayed && ids.has(lastPlayed)) return lastPlayed;
  return options[0]?.id ?? null;
}

/** @returns {('self'|'opp')[]} whose playmat the loader may fill: in a room only your own. */
export function deckLoaderTargets({ inRoom }) {
  return inRoom ? ['self'] : ['self', 'opp'];
}
