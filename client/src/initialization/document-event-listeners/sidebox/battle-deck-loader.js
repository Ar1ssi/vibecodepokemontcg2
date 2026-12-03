// The battle window's deck loader (#p1DeckLoader in Solo, #p2DeckLoader in a room): pick a saved
// deck and load it onto a playmat, sleeve, coin, mat and box included, without the builder tab.
// The list is read from the saved library whenever it is written (here, or in the builder tab) and
// each time the pointer or focus comes to the loader, so a deck saved a moment ago is already there.
import {
  DECK_LIBRARY_SAVED_EVENT,
  LIBRARY_STORAGE_KEY,
  loadLibraryFromStorage,
} from '../../../setup/deck-builder/core/deck-library.mjs';
import { loadLastSession } from '../../../setup/deck-builder/core/last-session.mjs';
import {
  deckLoaderOptions,
  deckLoaderTargets,
  pickedDeckId,
} from '../../../setup/deck-builder/core/battle-deck-loader.mjs';
import { systemState } from '../../../state.js';
import { loadSavedDeckToPlaymat } from './native-deck-builder.js';

const STATUS_MS = 2600;
const EMPTY_LABEL = 'No saved decks yet: build one in the Deck tab';

const inRoom = () => Boolean(systemState.isTwoPlayer && !systemState.solo);

function mountLoader(root) {
  const deckSelect = root.querySelector('.battle-deck-loader__deck');
  const targetSelect = root.querySelector('.battle-deck-loader__target');
  const button = root.querySelector('.battle-deck-loader__load');
  const status = root.querySelector('.battle-deck-loader__status');
  if (!deckSelect || !button) return;
  let shownSignature = null;
  let statusTimer = null;

  const say = (message, failed = false) => {
    if (!status) return;
    clearTimeout(statusTimer);
    status.textContent = message;
    status.classList.toggle('battle-deck-loader__status--failed', failed);
    statusTimer = setTimeout(() => {
      status.textContent = '';
    }, STATUS_MS);
  };

  const refreshDecks = () => {
    const options = deckLoaderOptions(loadLibraryFromStorage(window.localStorage));
    const picked = pickedDeckId(options, {
      current: deckSelect.value || null,
      lastPlayed: loadLastSession(window.localStorage)?.deckId ?? null,
    });
    const signature = JSON.stringify([options, picked]);
    // Rebuilding an unchanged list would only drop the browser's open dropdown state.
    if (signature === shownSignature) return;
    shownSignature = signature;
    if (options.length === 0) {
      deckSelect.replaceChildren(new Option(EMPTY_LABEL, '', true, true));
    } else {
      deckSelect.replaceChildren(...options.map(({ id, label }) => new Option(label, id, id === picked, id === picked)));
    }
    deckSelect.disabled = options.length === 0;
    button.disabled = options.length === 0;
  };

  const refreshTargets = () => {
    if (!targetSelect) return;
    const allowed = deckLoaderTargets({ inRoom: inRoom() });
    for (const option of targetSelect.options) option.disabled = !allowed.includes(option.value);
    if (!allowed.includes(targetSelect.value)) targetSelect.value = allowed[0];
    targetSelect.hidden = allowed.length < 2;
  };

  const refresh = () => {
    refreshDecks();
    refreshTargets();
  };

  button.addEventListener('click', () => {
    refreshTargets();
    const deckId = deckSelect.value;
    if (!deckId) return;
    const target = targetSelect?.value ?? 'self';
    const name = deckSelect.selectedOptions[0]?.textContent ?? 'the deck';
    if (loadSavedDeckToPlaymat(target, deckId)) {
      say(target === 'opp' ? `Loaded ${name} for the opponent.` : `Loaded ${name}.`);
      return;
    }
    say('That deck could not be loaded. Open it in the Deck tab.', true);
    refresh();
  });
  root.addEventListener('pointerenter', refresh);
  root.addEventListener('focusin', (event) => {
    if (!root.contains(event.relatedTarget)) refresh();
  });
  window.addEventListener('storage', (event) => {
    if (event.key === null || event.key === LIBRARY_STORAGE_KEY) refreshDecks();
  });
  document.addEventListener(DECK_LIBRARY_SAVED_EVENT, refreshDecks);
  document.addEventListener('room-changed', refreshTargets);
  refresh();
}

/** Mounts the battle window's deck loaders. Game window only: the builder tab has its own library. */
export function initializeBattleDeckLoader() {
  for (const root of document.querySelectorAll('.battle-deck-loader')) mountLoader(root);
}
