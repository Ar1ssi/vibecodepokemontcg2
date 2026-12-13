import {
  DECK_FORMAT_TCG,
  OPENING_HAND_SIZE,
  prizeCountForFormat,
} from '../../../../shared/engine/formats.mjs';

/** How many cards setup should deal from a deck of `deckCount` under the deck's format. */
export function setupDealPlan(deckCount, { format = DECK_FORMAT_TCG } = {}) {
  const n = Math.max(0, Number(deckCount) || 0);
  const hand = Math.min(OPENING_HAND_SIZE, n);
  const prizes = Math.min(prizeCountForFormat(format), n - hand);
  return { hand, prizes };
}

/**
 * Whether setupPrizes plays its own deck-shuffle flight. Under server authority
 * the server deals only after the opening coin call, and its `deckShuffled`
 * events already animate through the FX queue behind the coin ceremony; the
 * local shuffle resumes on the same `dealOrder` message, so its flight would
 * play under the ceremony (or, on the 5-second fallback, under the call picker).
 */
export function setupShuffleAnimates({ isTwoPlayer = false, serverAuthoritative = false } = {}) {
  return !(isTwoPlayer && serverAuthoritative);
}

/**
 * Whether a setup arriving here is the opponent's own, relayed from their client, in a 2P room the
 * server deals: the server's view already put their hand and Prizes on this board, held hidden
 * until their deal flies them in. Replaying its legacy body would reset their zones and take those
 * cards off the board before their flights, so they popped in at once; only its chat line is kept.
 */
export function peerSetupDealtByServer({ user, emit = true, isTwoPlayer = false, serverAuthoritative = false, solo = false } = {}) {
  return user === 'opp' && !emit && isTwoPlayer && serverAuthoritative && !solo;
}
