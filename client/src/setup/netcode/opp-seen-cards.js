// Keeps the opponent's known cards (opp-seen-cards.mjs) for the battle window's Opp Cards tab: fed
// by every applied view (`board-view-applied`) and by the advisory events socket-event-listeners.js
// hands to `noteOppSeenEvent`; forgotten when the game restarts or the room changes.
import { getLastAppliedView } from './apply-view.js';
import { createSeenCards, noteEvent, noteView, resetSeenCards } from './opp-seen-cards.mjs';

const seen = createSeenCards();
const listeners = new Set();
let installed = false;

const changed = () => {
  for (const listener of listeners) listener(seen);
};

/** The live list; read it inside a listener or after `onOppSeenCardsChanged` fired. */
export const oppSeenCards = () => seen;

/** @returns {() => void} unsubscribe */
export function onOppSeenCardsChanged(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** One advisory event, as `onAdvisoryEvent` receives it (not for spectators: they have no opponent). */
export function noteOppSeenEvent(event, selfPlayerId) {
  if (noteEvent(seen, event, selfPlayerId)) changed();
}

export function installOppSeenCards(doc = document) {
  if (installed) return;
  installed = true;
  doc.addEventListener('board-view-applied', () => {
    if (noteView(seen, getLastAppliedView())) changed();
  });
  for (const name of ['game-restarted', 'room-changed']) {
    doc.addEventListener(name, () => {
      if (resetSeenCards(seen)) changed();
    });
  }
}
