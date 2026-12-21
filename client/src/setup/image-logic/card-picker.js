import { getZone } from '../zones/get-zone.js';
import {
  buildHoloCard,
  isTrainerCard,
  MAT_HOLO_OPTIONS,
  resolveFoilEffect,
  foilCardId,
  isReverseHoloCard,
  startHoloAnimation,
  stopHoloAnimation,
} from '../deck-builder/core/holo.mjs';
import { createViewBoardButton } from './view-board-toggle.mjs';
import { boardWidthFrac } from '../board3d/board-layout.mjs';
import { chooseCardHeight, chooseCardWidth, touchPeekCounts } from './card-picker-layout.mjs';
import { listFoilMounts, plainListSlides } from '../foil/foil-budget.mjs';
import { isTouchHud } from '../sizing/touch-hud.mjs';
import { closeCardPreview } from './full-view.js';
import {
  MAX_TAP_DURATION_MS,
  canCloseCardPicker,
  findDropSlotIndex,
  findSelectedSlotIndex,
  isTapGesture,
  resolveTargetSlotIndex,
  shouldSuppressClickAfterDrag,
} from './card-picker-hitbox.mjs';
import { confirmPicksOrEmpty, movePicksInOrder } from './card-picker-moves.mjs';
import { cardArtSrc } from './card-art-src.mjs';
import { upgradeSlideToHolo } from './slide-holo-upgrade.mjs';
import { isShowingCardBack } from '../deck-builder/core/card-compare.mjs';
import { cardBackSrcForUser } from '../deck-constructor/hydrate-holo.js';
import { ensureCardData } from '/shared/engine/rules/rules-state.mjs';
import { loadFoilManifest, foilManifestNow } from '../foil/tcgl-foil-store.js';
import { uiCue } from '../netcode/mat-fx/ui-cue.mjs';

/** @type {object | null} */
let pickerState = null;
// View Board over a pick: a pile opened from the board parks the pick (hidden, keys off) until
// that pile view closes; a forced close (the choice ended or was replaced) drops both.
let parkedPicker = null;

const parkPicker = (state) => {
  document.removeEventListener('keydown', state.onKeyDown);
  if (state.onResize) window.removeEventListener('resize', state.onResize);
  state.overlay.id = 'cardPickerOverlayParked';
  state.overlay.style.display = 'none';
  parkedPicker = state;
  pickerState = null;
};

const restoreParkedPicker = () => {
  const state = parkedPicker;
  parkedPicker = null;
  if (!state) return;
  state.overlay.id = 'cardPickerOverlay';
  state.overlay.style.display = '';
  document.addEventListener('keydown', state.onKeyDown);
  if (state.onResize) window.addEventListener('resize', state.onResize);
  pickerState = state;
};

const dropParkedPicker = () => {
  const state = parkedPicker;
  parkedPicker = null;
  if (state) teardownPicker(state);
};

const PEEK_PERCENT = 24;
const SWIPE_THRESHOLD = 18;
const SWIPE_LOCK_PX = 10;
const SCREEN_EDGE_MARGIN = 32;
const DRAG_CARD_SCALE = 1.65;
const DRAG_LERP = 0.12;
const Z_HANDOFF_START = 0.68;
const Z_HANDOFF_MAX = 6;

const smoothstep = (t) => {
  const x = Math.max(0, Math.min(1, t));
  return x * x * (3 - 2 * x);
};

export const isCardPickerOpen = () => pickerState != null;
export const getCardPickerMode = () => pickerState?.mode ?? null;

// Design 004 slice 4: plain-JSON snapshot of the open picker for the playtest bot's
// picker() bridge. Browse mode (discard-pile viewer) has no picks to make, so it
// reports closed — the bot should never try to resolve it.
export const getCardPickerSnapshot = () => {
  if (!pickerState || pickerState.mode === 'browse') return null;
  return {
    title: pickerState.title,
    min: pickerState.minCount,
    max: pickerState.maxCount,
    candidates: pickerState.cards.map((card, index) => ({
      index,
      name: card?.name || '',
      type: card?.type || card?.supertype || '',
    })),
  };
};

// Design 004 slice 4: resolves the open picker the same way a real click would —
// assign each requested candidate to a slot, then invoke Done. Returns false if no
// choosable picker is open or a requested index is out of range.
export const pickCardPickerIndices = (indices) => {
  if (!pickerState || pickerState.mode === 'browse') return false;
  for (const i of indices) {
    const card = pickerState.cards[i];
    if (!card || !isPickable(pickerState, card)) return false;
    assignCardToSlot(pickerState, card, pickerState.multiSelect ? -1 : 0);
  }
  confirmPicker(pickerState);
  return true;
};

const clampIndex = (index, max) => Math.max(0, Math.min(index, max));

const slideWrapper = (slide) =>
  slide.holoWrapper ?? slide.querySelector('.mat-holo');

const disableNativeDrag = (node) => {
  if (!node) return;
  if (node instanceof HTMLImageElement) node.draggable = false;
  node.querySelectorAll?.('img').forEach((img) => {
    img.draggable = false;
  });
};

// A face-down slide shows a sleeve: never look it up and foil it.
const isCardBackArt = (src) =>
  ['self', 'opp'].some((user) => isShowingCardBack(src, cardBackSrcForUser(user)));

const buildSlideHolo = (src, effect, card, manifest) => {
  const wrapper = buildHoloCard(src, effect, {
    trainer: isTrainerCard(card),
    cardId: foilCardId(card, manifest),
    reverse: isReverseHoloCard(card, manifest),
    manifest,
    // Phones: a live foil view per slide ran the tab out of memory (foil-budget.mjs); the big card keeps its foil.
    mountFoil: listFoilMounts({ touchHud: isTouchHud(document.body?.classList) }),
  });
  wrapper.classList.add('mat-holo', 'discard-pile-holo');
  disableNativeDrag(wrapper);
  return wrapper;
};

/** A slide's card as a plain image: no holo layers, no foil. */
const plainSlideImage = (card, src) => {
  const img = document.createElement('img');
  img.src = src;
  img.alt = card?.name ?? '';
  img.className = 'discard-pile-card';
  img.draggable = false;
  return img;
};

// Exported for the card-focus view (design 067), which mounts the same holo card outside the carousel.
// `onHolo(wrapper)`: a card whose foil can't be known yet (its rarity or the foil manifest isn't
// loaded) starts as a plain scan; with this callback it is looked up and swapped for its holo card,
// and the callback runs once that wrapper is in the slide.
export const buildSlideContent = (card, { onHolo = null, plain = false } = {}) => {
  const src = cardArtSrc(card);
  const existingRarity = card?.wrapper?.dataset?.rarity;
  if (plain) return { node: plainSlideImage(card, src), holoWrapper: null };
  if (existingRarity && src) {
    const wrapper = buildSlideHolo(src, existingRarity, card, foilManifestNow());
    return { node: wrapper, holoWrapper: wrapper };
  }

  const effect = resolveFoilEffect(card);
  if (effect && src) {
    const wrapper = buildSlideHolo(src, effect, card, foilManifestNow());
    return { node: wrapper, holoWrapper: wrapper };
  }

  const img = plainSlideImage(card, src);
  if (onHolo && src && !isCardBackArt(src)) {
    upgradeSlideToHolo(card, img, {
      loadCardData: ensureCardData,
      loadManifest: loadFoilManifest,
      resolveEffect: resolveFoilEffect,
      build: (foilCard, foilEffect, manifest) => buildSlideHolo(src, foilEffect, foilCard, manifest),
    }).then((wrapper) => {
      if (wrapper) onHolo(wrapper);
    });
  }
  return { node: img, holoWrapper: null };
};

const computeVirtualIndex = (index, dragPx, peekPx, slideCount) => {
  const cardStepPx = peekPx * DRAG_CARD_SCALE;
  const progress = -dragPx / cardStepPx;
  return Math.max(0, Math.min(slideCount - 1, index + progress));
};

const resolveSwipeIndex = (state, dragPx) => {
  const stackWidth = state.stack?.clientWidth || 380;
  const peekPx = (getPeekPercent(state) / 100) * stackWidth;
  const virtual = computeVirtualIndex(
    state.index,
    dragPx,
    peekPx,
    state.slides.length
  );
  const progress = virtual - state.index;
  let next = Math.round(virtual);
  if (next === state.index && Math.abs(progress) >= 0.18) {
    next = state.index + Math.sign(progress);
  }
  if (next === state.index && Math.abs(dragPx) >= SWIPE_THRESHOLD) {
    next = state.index + (dragPx > 0 ? -1 : 1);
  }
  return clampIndex(next, state.slides.length - 1);
};

const computeSlideLayout = (slideIndex, virtualIndex) => {
  const peekOffset = virtualIndex - slideIndex;
  const absPeek = Math.abs(peekOffset);
  return {
    peekOffset,
    role: absPeek < 0.05 ? 'active' : peekOffset < 0 ? 'ahead' : 'behind',
  };
};

const computeSlideZIndex = (slideIndex, virtualIndex, index, dragPx) => {
  const dist = Math.abs(slideIndex - virtualIndex);
  let z = 300 - dist * 10;

  if (dragPx !== 0) {
    const progress = virtualIndex - index;
    const absProgress = Math.abs(progress);
    const incoming = dragPx > 0 ? index - 1 : index + 1;
    const handoffSpan = 1 - Z_HANDOFF_START;
    const t =
      handoffSpan > 0
        ? Math.max(0, Math.min(1, (absProgress - Z_HANDOFF_START) / handoffSpan))
        : 0;
    const handoff = smoothstep(t) * Z_HANDOFF_MAX;

    if (slideIndex === index) {
      z -= handoff;
      if (t < 0.05) z += 1;
    } else if (slideIndex === incoming) {
      z += handoff;
      if (t < 0.05) z -= 1;
    }
  }

  return Math.round(z);
};

const stopDragLoop = (state) => {
  if (state.animFrameId != null) {
    cancelAnimationFrame(state.animFrameId);
    state.animFrameId = null;
  }
};

const startDragLoop = (state) => {
  if (state.animFrameId != null) return;

  const tick = () => {
    if (!pickerState || pickerState !== state) {
      stopDragLoop(state);
      return;
    }

    const delta = state.targetDragPx - state.renderDragPx;
    if (!state.tracking && Math.abs(delta) < 0.2) {
      state.renderDragPx = state.targetDragPx;
      layoutStack(state);
      state.stack.classList.remove('is-dragging');
      state.stage.classList.remove('is-dragging');
      stopDragLoop(state);
      return;
    }

    state.renderDragPx += delta * DRAG_LERP;
    layoutStack(state);
    state.animFrameId = requestAnimationFrame(tick);
  };

  state.animFrameId = requestAnimationFrame(tick);
};

const isSlideOnScreen = (stackRect, stackWidth, peekOffset, peekPercent = PEEK_PERCENT) => {
  const peekPx = (peekPercent / 100) * stackWidth;
  const centerX = stackRect.left + stackRect.width / 2;
  const scale = 1 - Math.abs(peekOffset) * 0.035;
  const cardWidth = stackWidth * scale;
  const cardCenterX = centerX + peekOffset * peekPx;
  return (
    cardCenterX + cardWidth / 2 >= -SCREEN_EDGE_MARGIN &&
    cardCenterX - cardWidth / 2 <= window.innerWidth + SCREEN_EDGE_MARGIN
  );
};

const syncHoloAnimations = (state) => {
  state.slides.forEach((slide, i) => {
    const wrapper = slideWrapper(slide);
    if (!wrapper) return;

    const visible = !slide.classList.contains('is-hidden');
    if (!visible) {
      if (slide.holoRunning) {
        stopHoloAnimation(wrapper);
        slide.holoRunning = false;
      }
      return;
    }

    if (!slide.holoRunning) {
      // Carousel slides are enlarged cards (inspector, discard/pile viewers,
      // deck pickers) — run the same mat sweep as the board so their foil
      // flows instead of holding the light under the cursor.
      startHoloAnimation(wrapper, MAT_HOLO_OPTIONS);
      slide.holoRunning = true;
    }
  });
};

const CHOOSE_PEEK_PERCENT = PEEK_PERCENT;

const getPeekPercent = (state) =>
  state.mode === 'browse' ? PEEK_PERCENT : CHOOSE_PEEK_PERCENT;

const isCardSlotted = (state, card) =>
  state.mode !== 'browse' && state.slotAssignments?.includes(card);

const countAvailableAround = (state) => {
  const cards = state.cards ?? [];
  const index = clampIndex(state.index ?? 0, Math.max(0, cards.length - 1));
  let ahead = 0;
  let behind = 0;
  for (let i = index + 1; i < cards.length; i += 1) {
    if (!isCardSlotted(state, cards[i])) ahead += 1;
  }
  for (let i = index - 1; i >= 0; i -= 1) {
    if (!isCardSlotted(state, cards[i])) behind += 1;
  }
  return { ahead, behind, index };
};

const getChoosePeekCounts = (state) => {
  const around = countAvailableAround(state);
  const { ahead, behind } = isTouchHud(document.body.classList) ? touchPeekCounts(around) : around;
  const total = ahead + behind + 1;
  if (total <= CHOOSE_PEEK_MAX + 1) {
    return { ahead, behind };
  }
  return {
    ahead: Math.min(ahead, CHOOSE_PEEK_MAX),
    behind: Math.min(behind, 1),
  };
};

const chooseStartIndex = (candidates, requestedIndex) => {
  const last = Math.max(0, candidates.length - 1);
  if (requestedIndex !== 0) return clampIndex(requestedIndex, last);
  if (candidates.length > 1 && candidates.length <= CHOOSE_PEEK_MAX + 1) {
    return Math.floor(last / 2);
  }
  return 0;
};

const focusNextAvailableCard = (state) => {
  if (state.mode === 'browse' || !state.slotAssignments?.length) return;
  if (!isCardSlotted(state, state.cards[state.index])) return;
  for (let step = 1; step < state.cards.length; step += 1) {
    const nextIdx = (state.index + step) % state.cards.length;
    if (!isCardSlotted(state, state.cards[nextIdx])) {
      state.index = nextIdx;
      state.targetDragPx = 0;
      state.renderDragPx = 0;
      return;
    }
  }
};

const updateSelectionUI = (state) => {
  if (state.multiSelect) {
    const { slides, slotAssignments } = state;
    state.selected.clear();
    slotAssignments.forEach((card) => {
      if (card) state.selected.add(card);
    });
    slides.forEach((slide, i) => {
      const card = state.cards[i];
      const badge = slide.querySelector('.card-picker-select-badge');
      const assignIdx = slotAssignments.indexOf(card);
      if (assignIdx >= 0) {
        slide.classList.add('is-selected');
        if (badge) {
          badge.hidden = false;
          badge.textContent = String(assignIdx + 1);
        }
      } else {
        slide.classList.remove('is-selected');
        if (badge) badge.hidden = true;
      }
    });
    if (state.doneBtn) {
      const count = slotAssignments.filter(Boolean).length;
      state.doneBtn.disabled = count < state.minCount || count > state.maxCount;
    }
  }
  renderSlotCards(state);
};

const CARD_ASPECT = 1.397;
const CHOOSE_TOP_GAP = 16;
const TRIGGER_NUDGE_PX = 10;
const CHOOSE_PEEK_MAX = 8;

const getPlaymatBounds = () => {
  if (boardWidthFrac(document.body.classList) === 1) {
    return { left: 0, right: window.innerWidth, width: window.innerWidth };
  }
  const sidebox = [...document.querySelectorAll('.sidebox')].find(
    (el) => getComputedStyle(el).display !== 'none'
  );
  const sideboxLeft = sidebox?.getBoundingClientRect().left;
  const right = Number.isFinite(sideboxLeft)
    ? sideboxLeft
    : window.innerWidth * 0.76;
  return { left: 0, right, width: Math.max(0, right) };
};

const syncChooseLayout = (state) => {
  if (state.mode === 'browse' || !state.overlay) return;

  const hasTrigger = Boolean(state.triggerSlot?.childElementCount);
  const playmat = getPlaymatBounds();
  const vh = window.innerHeight;

  const maxCardH = chooseCardHeight(vh);
  const cardWFromH = maxCardH / CARD_ASPECT;
  const cardW = chooseCardWidth({
    playmatW: playmat.width,
    cardWFromH,
    touchHud: isTouchHud(document.body.classList),
    hasTrigger,
  });
  const cardH = cardW * CARD_ASPECT;

  const peeks = getChoosePeekCounts(state);
  const leftPeek = cardW * (PEEK_PERCENT / 100) * peeks.ahead;
  const rightPeek = cardW * (PEEK_PERCENT / 100) * peeks.behind;
  const carouselW = cardW + leftPeek + rightPeek;
  const triggerNudge = hasTrigger ? TRIGGER_NUDGE_PX : 0;
  const topRowW =
    carouselW + (hasTrigger ? CHOOSE_TOP_GAP + triggerNudge + cardW : 0);

  const playmatPad = 16;
  let cardGroupLeft = playmatPad;
  if (hasTrigger) {
    const desiredTriggerRight =
      playmat.left + playmat.width * 0.72 + TRIGGER_NUDGE_PX;
    cardGroupLeft = desiredTriggerRight - topRowW;
    const minLeft = playmatPad;
    const maxLeft = playmat.width - playmatPad - topRowW;
    cardGroupLeft = Math.max(minLeft, Math.min(cardGroupLeft, maxLeft));
  } else {
    cardGroupLeft = Math.max(playmatPad, (playmat.width - topRowW) / 2);
  }

  state.overlay.style.setProperty('--card-picker-card-w', `${Math.round(cardW)}px`);
  state.overlay.style.setProperty('--card-picker-card-h', `${Math.round(cardH)}px`);
  state.overlay.style.setProperty('--card-picker-carousel-w', `${Math.round(carouselW)}px`);
  state.overlay.style.setProperty('--card-picker-peek-left', `${Math.round(leftPeek)}px`);
  state.overlay.style.setProperty('--card-picker-peek-right', `${Math.round(rightPeek)}px`);
  state.overlay.style.setProperty('--card-picker-top-gap', `${CHOOSE_TOP_GAP}px`);
  state.overlay.style.setProperty(
    '--card-picker-trigger-nudge',
    `${triggerNudge}px`
  );
  state.overlay.style.setProperty('--card-picker-playmat-w', `${Math.round(playmat.width)}px`);
  state.overlay.style.setProperty('--card-picker-playmat-right', `${Math.round(window.innerWidth - playmat.right)}px`);

  if (state.cardsZone) {
    state.cardsZone.style.width = `${Math.round(topRowW)}px`;
    state.cardsZone.style.marginLeft = `${Math.round(cardGroupLeft)}px`;
    state.cardsZone.style.marginRight = '0';
    state.cardsZone.style.transform = '';
    state.cardsZone.style.alignSelf = 'flex-start';
  }

  state.scene?.classList.toggle('has-trigger', hasTrigger);
  state.topRow?.classList.toggle('has-trigger', hasTrigger);
  state.cardsZone?.classList.toggle('has-trigger', hasTrigger);
  state.main?.classList.toggle('has-trigger', hasTrigger);
};

const syncDropSlotLayout = (state) => {
  if (!state.slotElements?.length || !state.stack) return;
  syncChooseLayout(state);
  const slotCount = state.slotElements.length;
  const gap = 6;
  const minSlotW = 52;
  const playmat = getPlaymatBounds();
  const maxRowW = Math.min(playmat.width * 0.88, 720);
  const preferredW = Math.max(
    minSlotW,
    Math.round((state.stack.clientWidth || 160) * 0.58)
  );
  let slotW = preferredW;
  const totalNeeded = slotCount * slotW + (slotCount - 1) * gap;
  if (totalNeeded > maxRowW) {
    slotW = Math.max(
      minSlotW,
      Math.floor((maxRowW - (slotCount - 1) * gap) / slotCount)
    );
  }
  const slotH = Math.round(slotW * 1.397);
  state.slotRow?.style.setProperty('--card-picker-slot-w', `${slotW}px`);
  state.slotRow?.style.setProperty('--card-picker-slot-h', `${slotH}px`);
  state.slotRow?.style.setProperty('--card-picker-slot-gap', `${gap}px`);
  for (const slot of state.slotElements) {
    slot.style.width = `${slotW}px`;
    slot.style.height = `${slotH}px`;
  }
};

const renderSlotCards = (state) => {
  if (!state.slotElements?.length) return;
  syncDropSlotLayout(state);
  const selectedSlotIndex = findSelectedSlotIndex(state.slotAssignments);
  state.slotElements.forEach((slotEl, i) => {
    slotEl.replaceChildren();
    const card = state.slotAssignments[i];
    slotEl.classList.toggle('has-card', Boolean(card));
    slotEl.classList.toggle('is-empty', !card);
    slotEl.classList.toggle('is-selected-slot', i === selectedSlotIndex);
    if (card) {
      const inner = document.createElement('div');
      inner.className = 'card-picker-slot-card-inner';
      const img = document.createElement('img');
      img.src = cardArtSrc(card);
      img.alt = card?.name ?? '';
      img.draggable = false;
      inner.appendChild(img);
      slotEl.appendChild(inner);
    }
  });
};

export const findDropSlotAt = (state, x, y) => {
  if (!state.slotElements?.length) return -1;
  const slotRects = state.slotElements.map((el) => el.getBoundingClientRect());
  const topRowRect = state.topRow?.getBoundingClientRect();
  const bottomBar =
    state.bottomBar ?? state.overlay?.querySelector('.card-picker-bottom-bar');
  const bottomBarRect = bottomBar?.getBoundingClientRect();
  const playmat = getPlaymatBounds();

  return findDropSlotIndex(
    slotRects,
    { x, y },
    {
      topLimit: topRowRect ? topRowRect.bottom + 6 : null,
      bottomLimit: bottomBarRect ? bottomBarRect.top - 6 : null,
      leftLimit: playmat?.left != null ? playmat.left + 4 : null,
      rightLimit: playmat?.right != null ? playmat.right - 4 : null,
    }
  );
};

// Under the ALL tab the rest of the pile is shown, but only a VALID card can be picked.
const isPickable = (state, card) => !state.validCandidates || state.validCandidates.has(card);

export const assignCardToSlot = (state, card, slotIndex = -1) => {
  if (!card || !state.slotAssignments?.length || !isPickable(state, card)) return;
  for (let i = 0; i < state.slotAssignments.length; i += 1) {
    if (state.slotAssignments[i] === card) state.slotAssignments[i] = null;
  }
  const target = resolveTargetSlotIndex({
    slotAssignments: state.slotAssignments,
    multiSelect: state.multiSelect,
    maxCount: state.maxCount,
    requestedSlotIndex: slotIndex,
  });
  if (target < 0 || target >= state.slotAssignments.length) return;
  state.slotAssignments[target] = card;
  uiCue('card-slot-drop');
  if (!state.multiSelect) state.slotCard = card;
  updateSelectionUI(state);
  focusNextAvailableCard(state);
  layoutStack(state);
};

const addFocusedCardToSlot = (state, slotIndex = -1) => {
  const card = state.cards[state.index];
  if (!card) return;
  const existingIdx = state.slotAssignments.indexOf(card);
  if (existingIdx >= 0 && (slotIndex < 0 || slotIndex === existingIdx)) {
    state.slotAssignments[existingIdx] = null;
    if (!state.multiSelect) state.slotCard = null;
    updateSelectionUI(state);
    layoutStack(state);
    return;
  }
  assignCardToSlot(state, card, slotIndex);
};

const layoutStack = (state) => {
  const { slides, stack, index, renderDragPx, multiSelect } = state;
  const stackWidth = stack.clientWidth || 380;
  const stackRect = stack.getBoundingClientRect();
  const peekPercent = getPeekPercent(state);
  const peekPx = (peekPercent / 100) * stackWidth;
  const virtualIndex = computeVirtualIndex(
    index,
    renderDragPx,
    peekPx,
    slides.length
  );

  slides.forEach((slide, i) => {
    const layout = computeSlideLayout(i, virtualIndex);
    const absPeek = Math.abs(layout.peekOffset);
    const card = state.cards[i];

    slide.classList.remove(
      'is-active',
      'is-ahead',
      'is-behind',
      'is-hidden',
      'is-focused',
      'is-in-slot',
      'is-dragging-to-slot'
    );

    if (
      state.mode !== 'browse' &&
      (isCardSlotted(state, card) || state.draggingToSlotIndex === i)
    ) {
      slide.classList.add('is-in-slot', 'is-hidden');
      if (state.draggingToSlotIndex === i) {
        slide.classList.add('is-dragging-to-slot');
      }
      return;
    }

    slide.classList.add(`is-${layout.role}`);
    if (layout.role === 'active') slide.classList.add('is-focused');
    if (multiSelect && state.slotAssignments.includes(card)) {
      slide.classList.add('is-selected');
    }

    slide.style.zIndex = String(
      computeSlideZIndex(i, virtualIndex, index, renderDragPx)
    );

    const scale = 1 - absPeek * 0.035;
    slide.style.transform = `translate3d(${layout.peekOffset * peekPercent}%, 0, 0) scale(${scale})`;
    slide.style.opacity = '1';

    if (!isSlideOnScreen(stackRect, stackWidth, layout.peekOffset, peekPercent)) {
      slide.classList.add('is-hidden');
    }
  });

  syncHoloAnimations(state);
  updateFooter(state);
};

const updateFooter = (state) => {
  const card = state.cards[state.index];
  if (state.countEl) {
    state.countEl.textContent = `${state.index + 1} / ${state.cards.length}`;
  }
  if (state.nameEl) {
    state.nameEl.textContent = card?.name ?? '';
  }
  if (state.mode !== 'browse' && state.instructionEl) {
    state.instructionEl.textContent = state.title;
  }
};

const goToIndex = (state, nextIndex) => {
  const len = state.slides.length;
  if (!len) return;
  let idx = clampIndex(nextIndex, len - 1);
  if (state.mode !== 'browse' && state.slotAssignments?.length) {
    const dir = nextIndex >= state.index ? 1 : -1;
    for (let step = 0; step < len; step += 1) {
      if (!isCardSlotted(state, state.cards[idx])) break;
      idx = clampIndex(idx + dir, len - 1);
    }
  }
  state.index = idx;
  state.targetDragPx = 0;
  state.renderDragPx = 0;
  stopDragLoop(state);
  if (state.mode !== 'browse') syncChooseLayout(state);
  layoutStack(state);
};

const teardownPicker = (state) => {
  document.removeEventListener('keydown', state.onKeyDown);
  if (state.onResize) {
    window.removeEventListener('resize', state.onResize);
  }
  stopDragLoop(state);
  state.slides.forEach((slide) => {
    const wrapper = slideWrapper(slide);
    if (wrapper) stopHoloAnimation(wrapper);
  });
  const triggerWrapper = state.triggerHoloWrapper;
  if (triggerWrapper) stopHoloAnimation(triggerWrapper);
  state.overlay.remove();
  pickerState = null;
};

export const closeCardPicker = (event, force = false) => {
  if (!pickerState) {
    if (force) dropParkedPicker();
    return;
  }
  if (!canCloseCardPicker({ mode: pickerState.mode, force })) return;
  if (event?.target) {
    const { overlay } = pickerState;
    if (overlay.contains(event.target) && event.target !== overlay) return;
  }
  teardownPicker(pickerState);
  if (force) dropParkedPicker();
  else restoreParkedPicker();
};

// The player closing a browse view; `onClose` runs only if it was open, so a second close is idle.
const closeBrowse = (state) => {
  const { onClose } = state;
  const wasOpen = pickerState === state;
  closeCardPicker();
  if (wasOpen && pickerState !== state) onClose?.();
};

const toggleSelection = (state) => {
  if (!state.multiSelect) return;
  const card = state.cards[state.index];
  const existingIdx = state.slotAssignments.indexOf(card);
  if (existingIdx < 0 && !isPickable(state, card)) return;
  if (existingIdx >= 0) {
    state.slotAssignments[existingIdx] = null;
  } else {
    const emptyIdx = state.slotAssignments.findIndex((entry) => entry == null);
    if (emptyIdx >= 0) state.slotAssignments[emptyIdx] = card;
  }
  updateSelectionUI(state);
  layoutStack(state);
};

const confirmPicker = async (state) => {
  const {
    mode,
    multiSelect,
    cards,
    index,
    pickOnly,
    zoneFrom,
    destination,
    user,
    onPick,
    onConfirm,
  } = state;

  if (mode === 'browse') {
    closeCardPicker();
    return;
  }

  let picks;
  if (multiSelect) {
    picks = state.slotAssignments.filter(Boolean);
    if (picks.length < state.minCount || picks.length > state.maxCount) return;
  } else {
    // minCount 0 (upTo) pickers allow declining: confirm with no explicit
    // selection passes `undefined` through instead of silently adopting the
    // currently-focused card. Required pickers keep the focus fallback.
    const explicit = state.slotAssignments[0] ?? state.slotCard ?? null;
    // Under the ALL tab the focused card may be one that can't be picked: never adopt it.
    const focused = isPickable(state, cards[index]) ? cards[index] : null;
    if (explicit == null && state.minCount > 0 && !focused) return;
    picks = [explicit != null || state.minCount > 0 ? explicit ?? focused : undefined];
  }

  if (!confirmPicksOrEmpty(picks, (message) => window.confirm(message))) return;

  // The moves below are awaited, so a second confirm click could land while
  // they run and move the same picks twice.
  if (state.confirming) return;
  state.confirming = true;
  if (destination === 'hand' && picks.some((pick) => pick != null)) uiCue('search-to-hand');

  try {
    if (!pickOnly && zoneFrom && destination) {
      const { moveCardBundle } = await import(
        '../../actions/move-card-bundle/move-card-bundle.js'
      );
      await movePicksInOrder(picks, (cand) => {
        let idx = getZone(user, zoneFrom)?.array?.indexOf(cand) ?? -1;
        const rawInstanceId =
          cand?.instanceId ??
          cand?.dataset?.instanceId ??
          cand?.closest?.('[data-instance-id]')?.dataset?.instanceId ??
          null;
        const instanceId =
          rawInstanceId != null && Number.isInteger(Number(rawInstanceId))
            ? Number(rawInstanceId)
            : null;

        if (idx < 0) {
          const zoneArr = getZone(user, zoneFrom)?.array || [];
          if (instanceId != null) {
            idx = zoneArr.findIndex(
              (c) =>
                c?.instanceId === instanceId ||
                Number(c?.dataset?.instanceId) === instanceId
            );
          }
          if (idx < 0 && cand?.name) {
            idx = zoneArr.findIndex((c) => c?.name === cand.name);
          }
          if (idx < 0 && instanceId != null) {
            idx = 0;
          }
        }

        if (idx < 0 && instanceId == null) return undefined;

        const authIds = instanceId != null ? { moving: instanceId } : undefined;
        return moveCardBundle(
          user,
          user,
          zoneFrom,
          destination,
          Math.max(0, idx),
          false,
          'move',
          true,
          null,
          authIds
        );
      });
    }

    // Handlers are often async (they move cards, shuffle, mark usage).
    // Awaiting them keeps the picker open until the game state settles, and
    // teardown in `finally` guarantees the overlay is removed even if the
    // move path or a handler throws (previously the picker stayed stuck and
    // the caller's promise never resolved).
    if (multiSelect) await onConfirm?.(picks);
    else await onPick?.(picks[0]);
  } catch (err) {
    // Surface the failure to the console; the caller's promise (if any)
    // remains the contract for higher-level error handling.
    console.error('[card-picker] confirm failed:', err);
  } finally {
    teardownPicker(state);
  }
};


// `keepPicks`: switching VALID / ALL changes what is shown, not what was picked.
const setCandidateList = (state, candidates, { keepPicks = false } = {}) => {
  state.cards = candidates;
  state.index = clampIndex(state.index, Math.max(0, candidates.length - 1));
  state.stack.innerHTML = '';
  state.slides = [];
  if (!keepPicks) {
    state.selected.clear();
    state.slotAssignments.fill(null);
  }

  if (!candidates.length) return;

  candidates.forEach((card, i) => {
    const slide = document.createElement('div');
    slide.className = 'discard-pile-slide card-picker-slide';
    slide.dataset.index = String(i);
    if (!isPickable(state, card)) slide.classList.add('is-unpickable');

    const badge = document.createElement('span');
    badge.className = 'card-picker-select-badge';
    badge.hidden = true;
    slide.appendChild(badge);

    const built = buildSlideContent(card, {
      // Phones: plain images, not a holo card per slide (foil-budget.mjs plainListSlides).
      plain: plainListSlides({ touchHud: isTouchHud(document.body.classList) }),
      onHolo: (wrapper) => {
        slide.holoWrapper = wrapper;
        slide.holoRunning = false;
        if (state.slides.includes(slide)) syncHoloAnimations(state);
      },
    });
    // The decorator may return a replacement node (design 013 wraps the card in a
    // positioned container holding the inspector chrome); holoWrapper is read off the
    // build result, not the replacement, so the sync keeps pointing at the real card.
    const decorated = state.decorate ? state.decorate(built, card, i) : null;
    slide.appendChild(decorated ?? built.node);
    if (built.holoWrapper) slide.holoWrapper = built.holoWrapper;

    slide.addEventListener('click', (event) => {
      event.stopPropagation();
      if (shouldSuppressClickAfterDrag(state.lastDragEndTime)) return;
      if (state.mode === 'browse') return;
      if (
        state.lastPointerDownTime &&
        Date.now() - state.lastPointerDownTime > MAX_TAP_DURATION_MS
      ) {
        return;
      }
      if (!isCardSlotted(state, card)) {
        assignCardToSlot(state, card);
      }
    });

    state.stack.appendChild(slide);
    state.slides.push(slide);
  });

  goToIndex(state, clampIndex(state.index, candidates.length - 1));
  if (keepPicks) updateSelectionUI(state);
  if (state.slotElements?.length) renderSlotCards(state);
};

const isSwipeBlockedTarget = (target) =>
  target.closest(
    // `.ptcg-chrome` is the design-013 card inspector overlay. It is not a swipe
    // surface: a pointerdown here must NOT set pointer capture, because the
    // browser then dispatches the follow-up `click` to the capturing stage
    // instead of the attack/ability panel, and the inspector's delegated
    // listener (a stage descendant) never fires — a silent dead click.
    '.discard-pile-nav, .card-picker-done, .card-picker-cancel, .card-picker-filter, .card-picker-drop-slot, .card-picker-slot-row, .card-picker-bottom-bar, .ptcg-chrome, button, a'
  );

const attachSwipe = (state) => {
  const { stage, stack } = state;
  let startX = 0;
  let startY = 0;
  let tracking = false;
  let dragging = false;
  let gesture = 'pending';
  let ghost = null;
  let activePointerId = null;
  let downSlideIndex = null;
  let downTime = 0;

  const blockNativeDrag = (event) => event.preventDefault();

  const cleanupGhost = () => {
    ghost?.remove();
    ghost = null;
  };

  const clearSlotHighlights = () => {
    state.slotElements?.forEach((slot) => slot.classList.remove('is-drop-target'));
  };

  const unbindCardDrag = () => {
    document.removeEventListener('pointermove', onDocPointerMove, true);
    document.removeEventListener('pointerup', onDocPointerEnd, true);
    document.removeEventListener('pointercancel', onDocPointerEnd, true);
    clearSlotHighlights();
  };

  const onDocPointerMove = (event) => {
    if (activePointerId !== event.pointerId) return;
    event.preventDefault();
    if (ghost) {
      ghost.style.left = `${event.clientX}px`;
      ghost.style.top = `${event.clientY}px`;
    }
    clearSlotHighlights();
    const slotIdx = findDropSlotAt(state, event.clientX, event.clientY);
    if (slotIdx >= 0) state.slotElements[slotIdx]?.classList.add('is-drop-target');
  };

  const onDocPointerEnd = (event) => {
    if (activePointerId !== event.pointerId) return;
    state.lastDragEndTime = Date.now();
    const slotIdx = findDropSlotAt(state, event.clientX, event.clientY);
    state.draggingToSlotIndex = null;
    if (slotIdx >= 0) addFocusedCardToSlot(state, slotIdx);
    else layoutStack(state);
    cleanupGhost();
    unbindCardDrag();
    tracking = false;
    state.tracking = false;
    activePointerId = null;
    gesture = 'pending';
    event.preventDefault();
    event.stopPropagation();
  };

  const beginCardDrag = (event, cardNode) => {
    gesture = 'cardDrag';
    dragging = false;
    activePointerId = event.pointerId;
    tracking = false;
    state.tracking = false;
    state.pointerId = null;
    state.draggingToSlotIndex = state.index;
    stopDragLoop(state);
    state.targetDragPx = 0;
    state.renderDragPx = 0;
    layoutStack(state);
    stage.classList.remove('is-dragging');
    stack.classList.remove('is-dragging');
    const rect = cardNode.getBoundingClientRect();
    ghost = cardNode.cloneNode(true);
    ghost.classList.add('card-picker-drag-ghost');
    ghost.style.width = `${rect.width}px`;
    ghost.style.height = `${rect.height}px`;
    ghost.style.left = `${event.clientX}px`;
    ghost.style.top = `${event.clientY}px`;
    document.body.appendChild(ghost);
    try {
      stage.releasePointerCapture(event.pointerId);
    } catch {
      // already released
    }
    document.addEventListener('pointermove', onDocPointerMove, true);
    document.addEventListener('pointerup', onDocPointerEnd, true);
    document.addEventListener('pointercancel', onDocPointerEnd, true);
  };

  const onPointerDown = (event) => {
    if (event.button !== 0) return;
    if (isSwipeBlockedTarget(event.target)) return;
    if (activePointerId != null) return;
    stopDragLoop(state);
    tracking = true;
    state.tracking = true;
    dragging = false;
    gesture = 'pending';
    startX = event.clientX;
    startY = event.clientY;
    downTime = Date.now();
    state.lastPointerDownTime = downTime;
    state.pointerId = event.pointerId;
    const slideEl = event.target?.closest?.('.card-picker-slide');
    downSlideIndex = slideEl ? parseInt(slideEl.dataset.index, 10) : null;
    stage.setPointerCapture(event.pointerId);
  };

  const onPointerMove = (event) => {
    if (!tracking || state.pointerId !== event.pointerId || gesture === 'cardDrag') {
      return;
    }
    const dx = event.clientX - startX;
    const dy = event.clientY - startY;

    if (gesture === 'pending' && Math.hypot(dx, dy) >= SWIPE_LOCK_PX) {
      if (
        state.mode !== 'browse' &&
        state.slotElements?.length &&
        Math.abs(dy) >= 16 &&
        Math.abs(dy) > Math.abs(dx) * 1.1
      ) {
        const slide = state.slides[state.index];
        const cardNode =
          slide?.querySelector('.discard-pile-card, .mat-holo') ?? slide;
        if (cardNode && isPickable(state, state.cards[state.index])) beginCardDrag(event, cardNode);
        return;
      }
      if (Math.abs(dx) > Math.abs(dy) * 1.15) {
        gesture = 'swipe';
      }
    }

    if (
      gesture !== 'cardDrag' &&
      !dragging &&
      Math.abs(dx) >= SWIPE_LOCK_PX &&
      Math.abs(dx) > Math.abs(dy) * 1.15
    ) {
      gesture = 'swipe';
      dragging = true;
      stage.classList.add('is-dragging');
      stack.classList.add('is-dragging');
    }

    if (dragging) {
      event.preventDefault();
      state.targetDragPx = dx;
      startDragLoop(state);
    }
  };

  const endSwipe = (event) => {
    if (!tracking || state.pointerId !== event.pointerId || gesture === 'cardDrag') {
      return;
    }
    const wasDragging = dragging;
    const isCancelled = event.type === 'pointercancel';
    const upTime = Date.now();
    const isTap =
      !isCancelled &&
      !wasDragging &&
      isTapGesture({
        downTime,
        upTime,
        startX,
        startY,
        endX: event.clientX,
        endY: event.clientY,
      });

    tracking = false;
    state.tracking = false;
    dragging = false;
    gesture = 'pending';
    stage.classList.remove('is-dragging');
    stack.classList.remove('is-dragging');

    const dx = event.clientX - startX;
    if (!isCancelled && wasDragging && Math.abs(dx) >= SWIPE_LOCK_PX) {
      goToIndex(state, resolveSwipeIndex(state, dx));
    } else if (isTap && state.mode !== 'browse') {
      const slotIdx = findDropSlotAt(state, event.clientX, event.clientY);
      if (slotIdx >= 0) {
        addFocusedCardToSlot(state, slotIdx);
      } else {
        const cardIndex =
          downSlideIndex != null && !Number.isNaN(downSlideIndex)
            ? downSlideIndex
            : state.index;
        const card = state.cards[cardIndex];
        if (card && !isCardSlotted(state, card)) {
          assignCardToSlot(state, card);
        }
      }
    } else if (wasDragging && !isCancelled) {
      state.targetDragPx = 0;
      stack.classList.add('is-dragging');
      stage.classList.add('is-dragging');
      startDragLoop(state);
    }

    if (wasDragging || !isTap) {
      state.lastDragEndTime = Date.now();
    }
    state.pointerId = null;
    downSlideIndex = null;
    downTime = 0;
    if (wasDragging) event.preventDefault();
    event.stopPropagation();
    try {
      stage.releasePointerCapture(event.pointerId);
    } catch {
      // already released
    }
  };

  stage.addEventListener('pointerdown', onPointerDown);
  stage.addEventListener('pointermove', onPointerMove);
  stage.addEventListener('pointerup', endSwipe);
  stage.addEventListener('pointercancel', endSwipe);
  stage.addEventListener('dragstart', blockNativeDrag, true);
  stack.addEventListener('dragstart', blockNativeDrag, true);
};

/**
 * Unified PTCG Live-style card picker / carousel viewer.
 */
export const openCardPicker = async ({
  title = 'Choose a card',
  candidates = [],
  allCandidates = null,
  triggerCard = null,
  mode = 'single',
  multiSelect = false,
  minCount = 1,
  maxCount = 1,
  requiredCount = 1,
  upTo = false,
  initialIndex = 0,
  pickOnly = false,
  zoneFrom = null,
  destination = null,
  user = 'self',
  onPick,
  onConfirm,
  onCancel,
  // A browse view the player closed (Close, Escape, a click off the cards), as opposed to one
  // the game took away: a look-only choice answers with it.
  onClose,
  // Optional per-slide decoration (design 013). Lets a caller overlay its own chrome on
  // a slide without this shared picker knowing anything about what the chrome means — it
  // also serves the discard pile, deck, prizes and trainer pickers. The decorator receives
  // the buildSlideContent() result and must keep `holoWrapper` inside the node it returns,
  // or slideWrapper() and the holo hover sync break.
  decorate = null,
  // A browse view stacked over a parked pick (openCarouselViewer from View Board).
  nested = false,
}) => {
  closeCardPreview(null, true);
  if (!nested) {
    closeCardPicker(null, true);
    document.getElementById('rulesChoicePicker')?.remove();
  }

  if (!candidates.length) {
    onCancel?.();
    return;
  }

  const isBrowse = mode === 'browse';
  const isMulti = multiSelect || mode === 'multi';
  const minSel = upTo ? 0 : (minCount ?? (isMulti ? requiredCount : 1));
  const maxSel = Math.min(maxCount ?? requiredCount, candidates.length);

  if (isMulti && !upTo && minSel > candidates.length) {
    onCancel?.();
    return;
  }

  // Also covers deck-peek and every search pile: they all open through this picker.
  uiCue('pile-search');

  const overlay = document.createElement('div');
  overlay.className = 'card-picker-overlay discard-pile-overlay';
  overlay.id = 'cardPickerOverlay';
  if (isBrowse) overlay.classList.add('card-picker-browse');
  else overlay.classList.add('card-picker-choose');

  const filters = document.createElement('div');
  filters.className = 'card-picker-filters';
  if (allCandidates && allCandidates.length > candidates.length) {
    const validBtn = document.createElement('button');
    validBtn.type = 'button';
    validBtn.className = 'card-picker-filter is-active';
    validBtn.textContent = `VALID ${candidates.length}`;
    const allBtn = document.createElement('button');
    allBtn.type = 'button';
    allBtn.className = 'card-picker-filter';
    allBtn.textContent = `ALL ${allCandidates.length}`;
    filters.append(validBtn, allBtn);
  }

  const stage = document.createElement('div');
  stage.className = 'discard-pile-stage card-picker-stage';

  const stack = document.createElement('div');
  stack.className = 'discard-pile-stack card-picker-stack';

  let prevBtn = null;
  let nextBtn = null;
  if (isBrowse) {
    prevBtn = document.createElement('button');
    prevBtn.type = 'button';
    prevBtn.className = 'discard-pile-nav discard-pile-nav--prev';
    prevBtn.setAttribute('aria-label', 'Previous card');
    prevBtn.textContent = '‹';

    nextBtn = document.createElement('button');
    nextBtn.type = 'button';
    nextBtn.className = 'discard-pile-nav discard-pile-nav--next';
    nextBtn.setAttribute('aria-label', 'Next card');
    nextBtn.textContent = '›';

    stage.append(stack, nextBtn);
    if (candidates.length > 1) stage.appendChild(prevBtn);
  } else {
    stage.appendChild(stack);
  }

  const instructionEl = document.createElement('div');
  instructionEl.className = 'card-picker-instruction';
  instructionEl.textContent = title;

  const doneBtn = document.createElement('button');
  doneBtn.type = 'button';
  doneBtn.className = 'card-picker-done';
  doneBtn.textContent = isBrowse ? 'Close' : 'Done';

  const countEl = document.createElement('span');
  countEl.className = 'discard-pile-count';
  const nameEl = document.createElement('span');
  nameEl.className = 'discard-pile-name';

  let main = null;
  let scene = null;
  let carouselWrap = null;
  let triggerSlot = null;
  let slotRow = null;
  let slotElements = [];
  let bottomBar = null;
  let actionBar = null;
  let meta = null;
  let topRow = null;
  let cardsZone = null;

  if (isBrowse) {
    main = document.createElement('div');
    main.className = 'card-picker-main card-picker-main--browse';
    main.appendChild(stage);

    meta = document.createElement('div');
    meta.className = 'discard-pile-footer card-picker-meta';
    meta.append(countEl, nameEl);

    actionBar = document.createElement('div');
    actionBar.className = 'card-picker-action-bar';
    actionBar.append(instructionEl, doneBtn);

    overlay.append(filters, main, meta, actionBar);
  } else {
    main = document.createElement('div');
    main.className = 'card-picker-workspace';

    scene = document.createElement('div');
    scene.className = 'card-picker-scene';

    topRow = document.createElement('div');
    topRow.className = 'card-picker-top-row';

    carouselWrap = document.createElement('div');
    carouselWrap.className = 'card-picker-carousel-wrap';
    carouselWrap.appendChild(stage);

    triggerSlot = document.createElement('div');
    triggerSlot.className = 'card-picker-trigger-slot';

    topRow.append(carouselWrap, triggerSlot);

    meta = document.createElement('div');
    meta.className = 'card-picker-meta card-picker-meta--choose';
    meta.append(countEl, nameEl);

    cardsZone = document.createElement('div');
    cardsZone.className = 'card-picker-cards-zone';
    cardsZone.append(topRow, meta);
    scene.appendChild(cardsZone);

    slotRow = document.createElement('div');
    slotRow.className = 'card-picker-slot-row';
    slotElements = [];
    for (let i = 0; i < maxSel; i += 1) {
      const slot = document.createElement('div');
      slot.className = 'card-picker-drop-slot is-empty';
      slot.dataset.slotIndex = String(i);
      slot.addEventListener('click', (event) => {
        event.stopPropagation();
        if (shouldSuppressClickAfterDrag(state.lastDragEndTime)) return;
        if (state.slotAssignments[i]) {
          state.slotAssignments[i] = null;
          if (!state.multiSelect) state.slotCard = null;
          updateSelectionUI(state);
          layoutStack(state);
        } else {
          addFocusedCardToSlot(state, i);
        }
      });
      slotRow.appendChild(slot);
      slotElements.push(slot);
    }
    scene.appendChild(slotRow);

    main.appendChild(scene);

    bottomBar = document.createElement('div');
    bottomBar.className = 'card-picker-bottom-bar';
    bottomBar.append(createViewBoardButton(document, overlay), instructionEl, doneBtn);

    overlay.append(filters, main, bottomBar);
  }

  document.body.appendChild(overlay);

  const state = {
    overlay,
    stage,
    stack,
    slides: [],
    cards: candidates,
    index: isBrowse
      ? clampIndex(initialIndex, candidates.length - 1)
      : chooseStartIndex(candidates, initialIndex),
    targetDragPx: 0,
    renderDragPx: 0,
    animFrameId: null,
    tracking: false,
    pointerId: null,
    countEl,
    nameEl,
    instructionEl,
    doneBtn,
    title,
    mode,
    multiSelect: isMulti,
    selected: new Set(),
    slotAssignments: Array(maxSel).fill(null),
    minCount: minSel,
    maxCount: maxSel,
    decorate,
    pickOnly,
    zoneFrom,
    destination,
    user,
    onPick,
    onConfirm,
    onCancel,
    onClose,
    triggerHoloWrapper: null,
    scene,
    carouselWrap,
    triggerSlot,
    cardsZone,
    slotRow,
    slotElements,
    slotCard: null,
    draggingToSlotIndex: null,
    topRow: topRow,
    bottomBar,
    main,
    onResize: null,
    onKeyDown: null,
    allCandidates,
    filteredCandidates: candidates,
    validCandidates: allCandidates ? new Set(candidates) : null,
    filterValidBtn: filters.querySelector('.card-picker-filter.is-active'),
    filterAllBtn: filters.querySelector('.card-picker-filter:not(.is-active)'),
  };

  pickerState = state;

  if (!isBrowse) {
    syncChooseLayout(state);
    state.onResize = () => syncChooseLayout(state);
    window.addEventListener('resize', state.onResize);
  }

  state.onKeyDown = (event) => {
    if (!pickerState) return;
    if (event.key === 'Escape') {
      if (isBrowse) {
        closeBrowse(state);
      } else {
        event.preventDefault();
        event.stopPropagation();
      }
    } else if (event.key === ' ' && isMulti) {
      event.preventDefault();
      toggleSelection(state);
    } else if (event.key === 'ArrowLeft') {
      goToIndex(state, state.index - 1);
    } else if (event.key === 'ArrowRight') {
      goToIndex(state, state.index + 1);
    }
  };

  doneBtn.addEventListener('click', (event) => {
    event.stopPropagation();
    if (isBrowse) closeBrowse(state);
    else confirmPicker(state);
  });

  if (state.filterValidBtn && state.filterAllBtn) {
    state.filterValidBtn.addEventListener('click', () => {
      state.filterValidBtn.classList.add('is-active');
      state.filterAllBtn.classList.remove('is-active');
      setCandidateList(state, state.filteredCandidates, { keepPicks: true });
    });
    state.filterAllBtn.addEventListener('click', () => {
      state.filterAllBtn.classList.add('is-active');
      state.filterValidBtn.classList.remove('is-active');
      setCandidateList(state, state.allCandidates, { keepPicks: true });
    });
  }

  if (prevBtn && nextBtn) {
    prevBtn.addEventListener('click', (event) => {
      event.stopPropagation();
      goToIndex(state, state.index - 1);
    });
    nextBtn.addEventListener('click', (event) => {
      event.stopPropagation();
      goToIndex(state, state.index + 1);
    });
  }

  overlay.addEventListener('click', (event) => {
    event.stopPropagation();
    if (shouldSuppressClickAfterDrag(state.lastDragEndTime)) return;
    if (event.target === overlay) {
      if (isBrowse) closeBrowse(state);
    }
  });

  overlay.addEventListener('contextmenu', (event) => {
    event.stopPropagation();
  });

  document.addEventListener('keydown', state.onKeyDown);
  attachSwipe(state);

  if (isMulti && upTo) doneBtn.disabled = false;

  setCandidateList(state, candidates);
  if (!isBrowse) renderSlotCards(state);

  if (triggerCard) {
    const showTriggerHolo = (holoWrapper) => {
      holoWrapper.classList.add('card-picker-trigger-card', 'card-picker-trigger-holo');
      state.triggerHoloWrapper = holoWrapper;
      startHoloAnimation(holoWrapper, MAT_HOLO_OPTIONS);
      if (!isBrowse) syncChooseLayout(state);
    };
    const { node, holoWrapper } = buildSlideContent(triggerCard, {
      onHolo: (wrapper) => {
        if (pickerState === state) showTriggerHolo(wrapper);
      },
    });
    node.classList.add('card-picker-trigger-card');
    triggerSlot.appendChild(node);
    if (holoWrapper) showTriggerHolo(holoWrapper);
  }
};

/** Browse-only wrapper (discard pile viewer). */
export const openCarouselViewer = async ({
  title = 'Discard Pile',
  candidates,
  initialIndex = 0,
  decorate = null,
}) => {
  const nested = parkForBoardView(candidates);
  await openCardPicker({
    title,
    candidates,
    mode: 'browse',
    initialIndex,
    minCount: 0,
    maxCount: 0,
    decorate,
    nested,
  });
};

// A pile opened through View Board while a pick waits: park the pick (or swap the pile view
// already over it) so the pile does not replace it. Returns whether the new view is nested.
const parkForBoardView = (candidates) => {
  if (!candidates?.length) return false;
  if (parkedPicker && pickerState?.mode === 'browse') {
    teardownPicker(pickerState);
    return true;
  }
  if (pickerState && pickerState.mode !== 'browse' && pickerState.overlay.classList.contains('is-viewing-board')) {
    parkPicker(pickerState);
    return true;
  }
  return false;
};
