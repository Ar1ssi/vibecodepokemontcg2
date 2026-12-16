import { getZone } from '../zones/get-zone.js';
import {
  getAuthoritativeZoneArray,
  hasAuthoritativeView,
} from '../netcode/apply-view.js';
import {
  dispatchAuthoritativeUseAbility,
  isAuthoritativeDispatchActive,
} from '../netcode/authoritative-dispatch.js';
import {
  closeCardPicker,
  getCardPickerMode,
  openCarouselViewer,
} from './card-picker.js';
import { uiCue } from '../netcode/mat-fx/ui-cue.mjs';
import { hasDiscardAbility, resolveViewerIndex, toViewerCards } from './discard-pile-source.mjs';

export const closeDiscardPileViewer = (event) => {
  if (getCardPickerMode() === 'browse') {
    closeCardPicker(event);
  }
};

/** The face-up piles the carousel browses, and the title it shows over each. */
const PILE_TITLES = Object.freeze({ discard: 'Discard Pile', lostZone: 'Lost Zone' });

/**
 * I57: an open pile (the discard pile, the Lost Zone) of a server-drawn board lives in the
 * authoritative view, not in the legacy zone array (which stays empty there), so the viewer
 * reads whichever source is live.
 *
 * @param {string} user 'self' | 'opp'
 * @param {'discard'|'lostZone'} zoneId
 * @returns {object[]} cards the picker can render, bottom of the pile first
 */
const openPileCards = (user, zoneId) => {
  if (isAuthoritativeDispatchActive() && hasAuthoritativeView()) {
    return toViewerCards(
      getAuthoritativeZoneArray(user === 'self' ? 'you' : 'them', zoneId)
    );
  }
  return getZone(user, zoneId).array;
};

/**
 * Darkrai-GX Restoration: in your own discard pile, a Pokémon whose Ability works from there gets a
 * Use-Ability button on its slide. Pressing it closes the viewer and asks the server, which runs the
 * Ability (Bench room, once per turn, your turn) or refuses it with a reason in the chat.
 * Only under server authority: the legacy local path has no discard-pile Ability to run.
 *
 * @param {string} user 'self' | 'opp'
 * @returns {Function|null} the picker's slide decorator
 */
const discardAbilityDecorator = (user) => {
  if (user !== 'self' || !isAuthoritativeDispatchActive() || !hasAuthoritativeView()) return null;
  return (built, candidate) => {
    const card = getAuthoritativeZoneArray('you', 'discard').find(
      (c) => c.instanceId === candidate?.instanceId
    );
    if (!hasDiscardAbility(card)) return null;
    const wrap = document.createElement('div');
    wrap.className = 'discard-ability';
    wrap.appendChild(built.node);
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'discard-ability__use';
    const tag = document.createElement('span');
    tag.className = 'discard-ability__tag';
    tag.textContent = 'Ability';
    const name = document.createElement('span');
    name.className = 'discard-ability__name';
    name.textContent = `Use ${card.abilities?.[0]?.name || card.ability?.name || 'Ability'}`;
    button.append(tag, name);
    button.addEventListener('click', (event) => {
      event.stopPropagation();
      closeDiscardPileViewer();
      dispatchAuthoritativeUseAbility({
        user: 'self',
        emit: true,
        oInitiator: 'opp',
        zoneId: 'discard',
        index: 0,
        authoritativeId: card.instanceId,
        failClosed: true,
      });
    });
    wrap.appendChild(button);
    return wrap;
  };
};

/**
 * Browses a face-up pile in the carousel, opened on the clicked card (else the top card).
 * Nothing opens for an empty pile or a zone that is not one.
 *
 * @param {'discard'|'lostZone'} zoneId
 * @param {string} user 'self' | 'opp'
 * @param {number|null} [startIndex] zone index to open on
 * @param {number|null} [instanceId] server id of the clicked card, when there is one
 */
export const openPileViewer = async (
  zoneId,
  user,
  startIndex = null,
  instanceId = null
) => {
  if (!Object.hasOwn(PILE_TITLES, zoneId)) return;
  const cards = openPileCards(user, zoneId);
  const initialIndex = resolveViewerIndex(cards, { startIndex, instanceId });
  if (initialIndex < 0) return;

  uiCue('pile-search');
  await openCarouselViewer({
    title: PILE_TITLES[zoneId],
    candidates: cards,
    initialIndex,
    decorate: zoneId === 'discard' ? discardAbilityDecorator(user) : null,
  });
};

/** @see openPileViewer */
export const openDiscardPileViewer = (user, startIndex = null, instanceId = null) =>
  openPileViewer('discard', user, startIndex, instanceId);

/** @see openPileViewer */
export const openLostZoneViewer = (user, startIndex = null, instanceId = null) =>
  openPileViewer('lostZone', user, startIndex, instanceId);
