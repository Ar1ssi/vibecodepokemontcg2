/**
 * @file Stadiums that turn Prize cards face up (Mount Coronet, customhb-1216): "For as long as this
 * Stadium is in play, each player turns all of their Prize cards face up. When this Stadium is
 * removed from play, each player shuffles their Prize cards into their deck, then replaces them
 * with the top cards from their deck."
 * The face-up part is a read (view.mjs shows the Prizes while the Stadium is in play); the removal
 * part runs from the command tail (`settlePrizeStadium`), whichever way the Stadium left play.
 * Leaf module: it imports only the RNG shuffle.
 */

import { shuffleInPlace } from '../rng.mjs';

const FACE_UP = /for as long as this stadium is in play, each player turns all of their prize cards face up/;
// Two printed wordings: "shuffles their Prize cards …, then replaces them with the top cards" and
// "shuffles all of their Prize cards …. Then, each player puts that many cards from the top of their deck as Prize cards".
const RESHUFFLE =
  /when this stadium is removed from play, each player shuffles (?:all of )?their prize cards into their deck(?:, then replaces them with the top cards from their deck|\.\s*then,? each player puts that many cards from the top of their deck as prize cards)/;

const textOf = (card) =>
  [card?.text, card?.effect, card?.cardText]
    .filter((part) => typeof part === 'string')
    .join(' ')
    .toLowerCase()
    .replace(/[‘’]/g, "'");

/** `{ reshuffleOnRemoval }` when the Stadium keeps both players' Prize cards face up, else null. */
export function parseStadiumPrizeReveal(card) {
  const text = textOf(card);
  return FACE_UP.test(text) ? { reshuffleOnRemoval: RESHUFFLE.test(text) } : null;
}

function reshufflePrizes(draft, rng, events) {
  for (const player of Object.values(draft.players || {})) {
    const zones = player?.zones;
    const prizes = zones?.prizes || [];
    if (prizes.length === 0 || !Array.isArray(zones.deck)) continue;
    const count = prizes.length;
    for (const card of prizes.splice(0, count)) {
      delete card.revealed;
      zones.deck.push(card);
    }
    shuffleInPlace(rng, zones.deck);
    prizes.push(...zones.deck.splice(0, count));
    for (const card of prizes) delete card.revealed;
    events.push({ type: 'deckShuffled', playerId: player.playerId });
  }
}

/**
 * Command-tail sweep: remembers which Prize-revealing Stadium is in play (`draft.prizeStadium`) and,
 * when it is gone or replaced, reshuffles both players' Prize cards as its text says.
 */
export function settlePrizeStadium(draft, { rng, events }) {
  const tracked = draft.prizeStadium || null;
  const reveal = draft.stadium ? parseStadiumPrizeReveal(draft.stadium) : null;
  if (tracked && reveal && tracked.instanceId === draft.stadium.instanceId) return;
  if (tracked) {
    if (tracked.reshuffleOnRemoval) reshufflePrizes(draft, rng, events);
    delete draft.prizeStadium;
  }
  if (reveal) draft.prizeStadium = { instanceId: draft.stadium.instanceId, reshuffleOnRemoval: reveal.reshuffleOnRemoval };
}
