import { closePopups } from '../../actions/general/close-popups.js';
import { moveCardBundle } from '../../actions/move-card-bundle/move-card-bundle.js';
import { moveToDeckTop } from '../../actions/zones/deck-actions.js';
import {
  mouseClick,
  oppContainerDocument,
  selfContainerDocument,
  systemState,
} from '../../state.js';
import { getZone } from '../zones/get-zone.js';
import { fullViewHost } from '../deck-constructor/hydrate-holo.js';
import { identifyCard } from './click-events.js';
import { findZoneCardIndex } from './zone-card-lookup.js';
import { readCardInstanceId } from '../netcode/authoritative-dispatch.js';
import { appendMessage } from '../chatbox/append-message.js';
import { retreat, retreatWith } from '../../actions/chat-buttons/chat-buttons.js';
import { inPlayRootOf, isZoneSwapped, swappedReserveId } from '../netcode/apply-view.js';
import { swappedRetreatFor } from '../netcode/zone-roles-view.mjs';
import { manualDeckActionAllowed } from '/shared/engine/rules/rules-state.mjs';
import { boardRefuses, playsOntoBoard, zoneOf } from './drop-zone.mjs';
import { endDragAvatar, startDragAvatar } from './drag-avatar.js';
import { uiCue } from '../netcode/mat-fx/ui-cue.mjs';
import { isViewingBoard } from './view-board-toggle.mjs';

const popupContainers = [
  'lostZone',
  'discard',
  'deck',
  'attachedCards',
  'viewCards',
];

// Host-level presentation drop targets (currently the Lost Zone rail) live
// outside the playmat iframes, so `zoneOf`'s DOM lookup can't find a zone id
// for them. They name their destination explicitly instead.
const DROP_TARGET_CLASS = 'lost-zone-rail-drop';
const explicitDropZoneOf = (target) =>
  target?.closest?.('[data-drop-zone]') ?? null;
const clearExplicitDropHighlights = () => {
  document
    .querySelectorAll(`[data-drop-zone].${DROP_TARGET_CLASS}`)
    .forEach((el) => el.classList.remove(DROP_TARGET_CLASS));
};

// Design 046: an Item or Supporter picked up from the hand lights its owner's
// Trainer board until the drag ends, so the drop spot is visible before the
// pointer reaches it.
const BOARD_READY_CLASS = 'board-drop-ready';

export const clearBoardReady = () => {
  for (const doc of [selfContainerDocument, oppContainerDocument]) {
    doc?.getElementById('board')?.classList.remove(BOARD_READY_CLASS);
  }
};

// The card being dragged, found by its `.dragging` class across the page and both board mirrors.
const draggedImageOf = () =>
  document.querySelector('.dragging') ||
  selfContainerDocument?.querySelector('.dragging') ||
  oppContainerDocument?.querySelector('.dragging');

const heldCard = (image) =>
  image.card ?? getZone(mouseClick.cardUser, mouseClick.zoneId)?.array?.[mouseClick.cardIndex];

/** Lights the held card's Trainer board when it is an Item/Supporter from the hand (design 046). */
export const markBoardReady = (image) => {
  clearBoardReady();
  if (mouseClick.zoneId !== 'hand' || !playsOntoBoard(heldCard(image))) return;
  getZone(mouseClick.cardUser, 'board')?.element?.classList.add(BOARD_READY_CLASS);
};

/**
 * The rules layer's gate on a manual deck action (`manualDeckActionAllowed`): true when it
 * refuses, after the no-match cue and the chat line saying why.
 */
export const refuseManualDeckAction = (action) => {
  const check = manualDeckActionAllowed(action);
  if (check.allowed) return false;
  uiCue('card-no-match');
  appendMessage(systemState.initiator, '⛔ ' + check.reason, 'announcement', false);
  return true;
};

/** Whether the held card's <img> is a Pokémon or Energy, which the Trainer board turns away. */
export const heldCardBoardRefuses = (image) => boardRefuses(heldCard(image));

/** The Trainer board turning a Pokémon or Energy away: the no-match cue and the chat line why. */
export const refuseBoardDrop = () => {
  uiCue('card-no-match');
  appendMessage(
    systemState.initiator,
    "⛔ Pokémon and Energy cards can't be played onto the Trainer area.",
    'announcement',
    false
  );
};

export const dragStart = (event) => {
  // View Board only looks; moving a card waits for Back.
  if (isViewingBoard()) {
    event.preventDefault();
    return;
  }
  event.target.classList.add('high-zIndex');
  if (event.target.attached) {
    event.target.style.opacity = '0';
  } else {
    event.target.style.opacity = '0.6';
  }
  if (!event.target.attached) {
    event.target.parentElement.querySelectorAll('img').forEach((image) => {
      if (image.attached) {
        image.style.opacity = '0.2';
      }
    });
  }

  closePopups(event);
  identifyCard(event);

  event.target.classList.add('dragging');
  markBoardReady(event.target);

  if (popupContainers.includes(mouseClick.zoneId)) {
    getZone(mouseClick.cardUser, mouseClick.zoneId).element.style.opacity = '0';
  }
  const dragHost = fullViewHost(event.target);
  if (dragHost?.classList.contains('full-view')) {
    mouseClick.playContainer = dragHost;
    mouseClick.playContainerParent = dragHost.parentElement;
    mouseClick.playContainer.style.opacity = '0';
  }
  uiCue('card-from-hand');
  startDragAvatar(event);
};

export const dragOver = (event) => {
  event.preventDefault();
  const explicitDrop = explicitDropZoneOf(event.target);
  if (explicitDrop) {
    // Only light up the side that owns the dragged card — the drop handler
    // refuses the other side, so highlighting it would be a lie.
    if (explicitDrop.dataset.dropUser === mouseClick.cardUser) {
      explicitDrop.classList.add(DROP_TARGET_CLASS);
    }
    return;
  }
  const blockedClasses = ['self-circle', 'opp-circle', 'self-tab', 'opp-tab']; //need to turn off pointerevents for these to allow the drop to be triggered from card images
  if (
    blockedClasses.some((className) =>
      event.target.classList.contains(className)
    )
  ) {
    event.target.style.pointerEvents = 'none';
  }
  if (popupContainers.includes(mouseClick.zoneId)) {
    getZone(mouseClick.cardUser, mouseClick.zoneId).element.style.zIndex = '-2';
  }
  if (event.target.classList.contains('full-view')) {
    mouseClick.playContainer.style.zIndex = '-1';
    mouseClick.playContainerParent.style.zIndex = '-1';
  }
  const draggedImage = draggedImageOf();
  // A drag that is not a card drag (a file, selected text) or whose card left the DOM mid-drag.
  if (!draggedImage) return;

  if (
    zoneOf(event.target)?.id === 'board' &&
    mouseClick.zoneId !== 'board' &&
    boardRefuses(heldCard(draggedImage))
  ) {
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'none';
    return;
  }

  const targetIsNotOwnContainer = event.target !== zoneOf(draggedImage);
  const targetIsContainer = event.target.tagName === 'DIV';
  const cardIsAttached = draggedImage.attached;
  const targetIsActiveOrBench = ['active', 'bench'].includes(event.target.id);
  const targetParentIsActiveOrBench = ['active', 'bench'].includes(
    zoneOf(event.target)?.id
  );
  const targetNotItself = event.target !== draggedImage;
  const targetIsAttached = event.target.attached;
  const cardIsFromActiveOrBench = ['active', 'bench'].includes(
    zoneOf(draggedImage)?.id
  );
  const targetParentParentIsNotOwnContainer =
    zoneOf(event.target) !== zoneOf(draggedImage);

  const movingValidCardToContainer =
    targetIsContainer &&
    targetIsNotOwnContainer &&
    (!cardIsAttached || !targetIsActiveOrBench);
  const attachingValidCard =
    targetParentIsActiveOrBench &&
    targetNotItself &&
    !targetIsAttached &&
    (targetParentParentIsNotOwnContainer || cardIsAttached);
  const targetIsNotPlayContainer =
    !event.target.classList.contains('full-view') &&
    !event.target.classList.contains('play-container');

  if (
    targetIsNotPlayContainer &&
    (movingValidCardToContainer || attachingValidCard)
  ) {
    if (event.target.id === 'board') {
      event.target.classList.add('highlightBox');
    } else {
      event.target.classList.add('highlight');
    }
  }

  const targetParentIsNotOwnContainer =
    zoneOf(event.target) !== zoneOf(draggedImage);
  const targetParentIsContainer = zoneOf(event.target) !== null;

  if (
    targetIsNotPlayContainer &&
    targetParentIsContainer &&
    (!targetParentIsActiveOrBench ||
      (cardIsFromActiveOrBench && !cardIsAttached))
  ) {
    if (
      targetParentIsActiveOrBench &&
      cardIsFromActiveOrBench &&
      targetParentParentIsNotOwnContainer
    ) {
      zoneOf(event.target)?.classList.add('highlightBox');
    } else if (!targetParentIsActiveOrBench && targetParentIsNotOwnContainer) {
      const zone = zoneOf(event.target);
      if (zone?.id === 'board') {
        zone.classList.add('highlightBox');
      } else if (zone) {
        zone.classList.add('highlight');
      }
    }
  }
};

export const dragLeave = (event) => {
  explicitDropZoneOf(event.target)?.classList.remove(DROP_TARGET_CLASS);
  event.target.classList.remove('highlight', 'highlightBox');
  zoneOf(event.target)?.classList.remove('highlight', 'highlightBox');
  event.target.parentElement?.classList.remove('highlight', 'highlightBox');
};

export const dragEnd = (event) => {
  endDragAvatar(event);
  // The containers are the 3D board mirror's shadow roots, which have no getElementsByClassName.
  const enablePointerEvents = (containerDocument, classNames) => {
    const selector = classNames.map((name) => `.${name}`).join(', ');
    for (const counter of containerDocument?.querySelectorAll?.(selector) ?? []) {
      counter.style.pointerEvents = 'auto';
    }
  };

  const classList = ['self-circle', 'opp-circle', 'self-tab', 'opp-tab'];
  enablePointerEvents(selfContainerDocument, classList);
  enablePointerEvents(oppContainerDocument, classList);
  clearExplicitDropHighlights();
  clearBoardReady();

  event.target.classList.remove('dragging');
  zoneOf(event.target)?.classList.remove('highlight', 'highlightBox');
  event.target.parentElement?.classList.remove('highlight', 'highlightBox');

  event.target.classList.remove('high-zIndex');
  event.target.style.opacity = '1';
  if (event.target.parentElement) {
    event.target.parentElement.querySelectorAll('img').forEach((image) => {
      if (image.attached) {
        image.style.opacity = '1';
      }
    });
  }

  if (popupContainers.includes(mouseClick.zoneId)) {
    getZone(mouseClick.cardUser, mouseClick.zoneId).element.style.opacity = '1';
    getZone(mouseClick.cardUser, mouseClick.zoneId).element.style.zIndex =
      '9999';
  }
  if (mouseClick.playContainer) {
    mouseClick.playContainer.style.opacity = '1';
    mouseClick.playContainer.style.zIndex = '2';
    mouseClick.playContainerParent.style.zIndex = mouseClick.playContainer
      .parentElement
      ? '2'
      : '0';
    document.getElementById('stadium').style.zIndex = mouseClick.playContainer
      .parentElement
      ? '-1'
      : '3'; //crucial line to bring stadium z-index back to 3 if the pokemon is completely put out of play
    mouseClick.playContainer = false;
    mouseClick.playContainerParent = false;
  }
};

export const drop = (event) => {
  event.preventDefault();

  const blockedClasses = ['self-circle', 'opp-circle', 'self-tab', 'opp-tab'];
  if (
    blockedClasses.some((className) =>
      event.target.classList.contains(className)
    )
  ) {
    event.target.style.pointerEvents = 'none';
  }

  event.target.classList.remove('highlight', 'highlightBox');
  zoneOf(event.target)?.classList.remove('highlight', 'highlightBox');
  event.target.parentElement?.classList.remove('highlight', 'highlightBox');
  clearExplicitDropHighlights();
  clearBoardReady();

  const draggedImage = draggedImageOf();
  if (!draggedImage) return;
  //reset opacity of attached cards
  draggedImage.parentElement.querySelectorAll('img').forEach((image) => {
    if (image.attached) {
      image.style.opacity = '1';
    }
  });

  const targetIsNotPlayContainer =
    !event.target.classList.contains('full-view') &&
    !event.target.classList.contains('play-container');
  const notSpectator = !(
    document.getElementById('spectatorModeCheckbox').checked &&
    systemState.isTwoPlayer
  );

  //make sure only card images can trigger drop (that's why we check for a unique property called layer);
  if (
    notSpectator &&
    targetIsNotPlayContainer &&
    draggedImage.layer !== undefined &&
    (!event.target.attached || event.target.tagName === 'DIV')
  ) {
    let dZoneId;
    let targetIndex;
    let targetInstanceId = null;
    const explicitDrop = explicitDropZoneOf(event.target);
    if (explicitDrop) {
      // A host-level presentation target (the Lost Zone rail). It names its
      // destination directly, and only accepts a card owned by the side it
      // belongs to — you can't manually fling the opponent's card into your
      // Lost Zone.
      if (explicitDrop.dataset.dropUser !== mouseClick.cardUser) {
        uiCue('card-no-match');
        event.stopPropagation();
        return;
      }
      dZoneId = explicitDrop.dataset.dropZone;
    } else if (
      // if target image exists and it isn't itself
      event.target.tagName === 'IMG' &&
      event.target !== draggedImage &&
      ['active', 'bench'].includes(zoneOf(event.target)?.id)
    ) {
      dZoneId = zoneOf(event.target)?.id;
      targetIndex = findZoneCardIndex(
        getZone(event.target.user, dZoneId),
        event.target
      );
      // Design 003 slice 1: the authoritative gate addresses the evolve/attach target
      // by server identity, not by `targetIndex` (which resolves against the legacy
      // zone array and is empty once rendering comes from server views).
      targetInstanceId = readCardInstanceId(event.target);
    } else if (event.target.tagName === 'IMG') {
      dZoneId = zoneOf(event.target)?.id;
    } else {
      // Fall back to the closest zone ancestor, not the raw event.target id —
      // an empty bench slot's target is a child placeholder div with no id of
      // its own, so reading event.target.id directly left dZoneId wrong and
      // silently skipped the retreat branch below (drag-to-retreat onto an
      // empty bench slot never paid the retreat cost).
      dZoneId = zoneOf(event.target)?.id ?? event.target.id;
    }

    if (
      dZoneId === 'board' &&
      mouseClick.zoneId !== 'board' &&
      boardRefuses(heldCard(draggedImage))
    ) {
      refuseBoardDrop();
      event.stopPropagation();
      return;
    }

    // Design 094: on a side Distortion World swaps, a fighter dropped on the Active Spot, or the
    // reserve dropped on the Bench row, is the retreat that exchanges them.
    if (isZoneSwapped(mouseClick.cardUser)) {
      const droppedOnCard = event.target.tagName === 'IMG' ? event.target : null;
      const rootOf = (id) => (id == null ? null : (inPlayRootOf(id).rootId ?? id));
      const focus = swappedRetreatFor({
        fromZone: mouseClick.zoneId,
        toZone: dZoneId,
        draggedId: rootOf(mouseClick.cardInstanceId),
        targetId: droppedOnCard ? rootOf(readCardInstanceId(droppedOnCard)) : null,
        reserveId: swappedReserveId(mouseClick.cardUser),
        attached: Boolean(draggedImage.attached),
      });
      if (focus) {
        retreatWith(mouseClick.cardUser, focus);
        event.stopPropagation();
        return;
      }
    }

    // Dragging the active Pokémon onto the bench is a retreat, not a plain move:
    // it must pay the retreat cost (discard energy) and swap with the dropped-on
    // bench Pokémon, the same as clicking the Retreat button.
    if (
      mouseClick.zoneId === 'active' &&
      dZoneId === 'bench' &&
      !draggedImage.attached
    ) {
      // Drop directly on a (bare <img>) Bench Pokémon to switch with it. Any other
      // drop on the Bench — an empty slot, the zone background, or a holo-wrapped
      // card whose hit target is an overlay layer rather than the <img> — passes no
      // target, so retreat() lets the player click the card on the mat (design 017,
      // D19) instead of silently promoting the first Bench Pokémon.
      const droppedOnCard = event.target.tagName === 'IMG' ? event.target : null;
      retreat(mouseClick.cardUser, true, droppedOnCard);
      event.stopPropagation();
      return;
    }

    if (
      (mouseClick.zoneId !== dZoneId || draggedImage.attached) &&
      (!draggedImage.attached ||
        !['active', 'bench'].includes(dZoneId) ||
        targetIndex !== undefined)
    ) {
      if (dZoneId === 'deckCover') {
        // Gate the manual deck drop through the rules layer.
        if (!refuseManualDeckAction('moveToDeck')) {
        uiCue('card-place');
        moveToDeckTop(
          mouseClick.cardUser,
          systemState.initiator,
          mouseClick.zoneId,
          mouseClick.cardIndex
        );
        }
      } else {
        const fromZone = mouseClick.zoneId;
        const fromDeck = fromZone === 'deck' || fromZone === 'viewCards';
        const gate =
          dZoneId === 'hand' && fromDeck
            ? 'draw'
            : dZoneId === 'bench' && fromDeck
              ? 'deckToBench'
              : dZoneId === 'hand' && fromZone === 'bench'
                ? 'benchToHand'
                : null;
        if (gate && refuseManualDeckAction(gate)) {
          event.stopPropagation();
          return;
        }
        uiCue('card-place');
        moveCardBundle(
          mouseClick.cardUser,
          systemState.initiator,
          mouseClick.zoneId,
          dZoneId,
          mouseClick.cardIndex,
          targetIndex,
          'move',
          true,
          null,
          {
            moving: readCardInstanceId(draggedImage) ?? mouseClick.cardInstanceId,
            target: targetInstanceId,
          }
        );
      }
    }
  }
  event.stopPropagation();
};
