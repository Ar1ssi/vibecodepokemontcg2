/**
 * @file "This card can't be put into your hand or deck from the discard pile." (Poké Vital A,
 * homebrew customhb-370): a printed bar on the card itself. Every effect that returns a card
 * from the discard pile to the hand or the deck (recover, shuffle in, Pal Pad-style picks) offers
 * only the cards this lets through.
 *
 * Pure: no DOM, no network.
 */

const BAR_RE =
  /\bcan(?:['’]t|not) be (?:put|returned|shuffled|moved) into (?:your )?(hand|deck)(?: or (?:into )?(?:your )?(hand|deck))? from (?:the|your) discard pile/;

const cardTextOf = (card) => String(card?.text || card?.effect || card?.cardText || '').toLowerCase();

/** Destinations ('hand' / 'deck') this card may not reach from the discard pile; empty when none. */
export function discardRecoveryBars(card) {
  const match = cardTextOf(card).match(BAR_RE);
  return match ? [match[1], match[2]].filter(Boolean) : [];
}

/** Whether `card` may be put from the discard pile into `destination` ('hand' | 'deck'). */
export function canLeaveDiscardTo(card, destination) {
  return !discardRecoveryBars(card).includes(destination);
}
