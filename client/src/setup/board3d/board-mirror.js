// Design 074 D4 (O2-A): the board mirror. Two open shadow roots stand in for the two playmat
// iframe documents while the three.js board runs: they carry the same element ids, so
// apply-view.js keeps building every card <img> through getZone(...).element, and every
// consumer of `selfContainerDocument`/`oppContainerDocument` (getElementById, querySelector,
// event listeners) keeps working. The mirror is invisible (`opacity: 0`, no pointer events)
// except the zone list popups, which show and take clicks as HTML panels over the canvas;
// `sync` writes each card's projected screen rect onto its <img> so getBoundingClientRect on a
// mirror node is where the scene draws it, and `observe`/`uiState` read the UI state the DOM
// code paints onto those nodes (selection, glow, mat pick, FX hide) back for the scene.

import { IFRAME_HEIGHT_FRAC } from './board-layout.mjs';

const SIDES = ['self', 'opp'];
/** Zones sized to the union of their cards' rects (the cards the scene draws there). */
const CARD_RECT_ZONES = ['active', 'bench', 'hand', 'prizes', 'board'];
/** Piles sized to the scene's `pile:<side>:<zone>` footprint: zone, cover, and the deck's stack. */
const PILE_ELEMENTS = {
  deck: ['deckCover', 'deckStack'],
  discard: ['discardCover'],
  lostZone: ['lostZoneCover'],
};
/**
 * The zone list popups (deck/discard/Lost Zone viewers, looked-at and attached cards): visible
 * HTML panels laid out by `board3d-panels.css`, so `sync` never sizes them or the cards in them.
 */
const POPUP_ZONES = ['deck', 'discard', 'lostZone', 'attachedCards', 'viewCards'];
const POPUP_SELECTOR = POPUP_ZONES.map((id) => `#${id}`).join(', ');
const PANEL_STYLESHEET = 'src/css/board3d-panels.css';
const COIN_STYLESHEET = 'src/css/mat-coin.css';
const RECT_KEYS = ['left', 'top', 'width', 'height'];
const SELECTED_CLASSES = ['highlight', 'selectHighlight'];
// mat-picker.js OUTLINE_IDLE / OUTLINE_SELECTED, as written and as the browser normalizes them.
const PICKED_OUTLINES = ['#38d66b', 'rgb(56, 214, 107)'];
const IDLE_OUTLINES = ['#ffd23f', 'rgb(255, 210, 63)'];
// index.css `.has-glow`: `rgba(var(--glow-rgb, 120, 200, 255), 0.6)`.
export const DEFAULT_GLOW_RGB = '120, 200, 255';
const OBSERVED_ATTRIBUTES = ['class', 'style', 'data-mat-pick'];
const NEUTRAL_STATE = Object.freeze({ selected: false, glow: null, matPick: null, hidden: false, pending: false });
// cmd-emitter.js `addInFlightAffordance`: the card a sent command acts on, until the next view.
const PENDING_CLASS = 'cmd-pending';
// draw-flight.js `hideForFlight`: a hand card hidden while its draw / prize / reveal flight lands
// on it (self-/opp-containers.css give it `visibility: hidden`).
const FLIGHT_HIDDEN_CLASS = 'draw-flight-source';
/** Set on #handLabel / #handText once `sync` has a hand strip to pin them to. */
const HAND_LABEL_PLACED = 'hand-label-placed';
/** Gap between a hand's strip and its Sort box / count, in px. */
const HAND_LABEL_GAP_PX = 4;
/** How far in from the canvas's edges the strip's ends are kept (the iframe's `right: 2%`). */
const HAND_LABEL_INSET = 0.02;
// mat-coin.css's iframe rule: `width: calc(var(--active-height) * 0.12)` is a width, so its percent
// read against the half's width — 12% of the Active's share of the half's height, times the half's
// width — and it stood 0.6% of that width out from the Active.
const COIN_SIZE_OF_ACTIVE = 0.12;
const COIN_GAP_OF_WIDTH = 0.006;
const COIN_PLACED = 'mat-coin-placed';
const isHiddenNode = (node) =>
  node.style?.visibility === 'hidden' || Boolean(node.classList?.contains(FLIGHT_HIDDEN_CLASS));

// The host is the containing block of everything in its root (the transform makes it one for
// `position: fixed` too), so every rect `sync` writes is in px from the host's box. Card images
// are fixed so a zone, `.play-container` or `.mat-holo` between them and the host never offsets
// them, and untransformed so their box is the projected rect (the scene draws the rotation).
// Everything is invisible and click-through except the popups, which stay `display: none` until
// the legacy code shows them inline (their look: board3d-panels.css, linked before this sheet),
// and each hand's Sort box and "(N)" count, which `sync` pins to that hand's strip as the iframe
// sheets did (Sort at the strip's left end, the count at its right, on the cloth side of it).
const MIRROR_STYLE = `
:host { position: absolute; inset: 0; display: block; transform: translateZ(0);
  pointer-events: none; }
#playfield { position: absolute; inset: 0; }
#playfield > :not(${POPUP_SELECTOR}, #matCoinSlot), #hand {
  position: absolute; left: 0; top: 0; width: 0; height: 0; margin: 0;
  pointer-events: none; opacity: 0; }
#handLabel, #handText { position: absolute; display: none; margin: 0; white-space: nowrap;
  font-size: clamp(10px, 2.4vh, 18px); line-height: 1.6; pointer-events: none; }
#handLabel.${HAND_LABEL_PLACED} { display: flex; align-items: center; gap: 0.3em; }
#handText.${HAND_LABEL_PLACED} { display: block; }
#sortHandCheckbox { margin: 0; pointer-events: auto; cursor: pointer; }
.self-text { color: rgba(90, 110, 188, 0.864); }
.opp-text { color: rgba(188, 90, 113, 0.864); }
${POPUP_SELECTOR} { display: none; }
img.card-image:not(:is(${POPUP_SELECTOR}) *) {
  position: fixed !important; transform: none !important; margin: 0 !important; }
#deckCover > img, #discardCover > img, #lostZoneCover > img {
  position: absolute !important; inset: 0; width: 100% !important; height: 100% !important; }
`;

const zoneButtons = (buttons) =>
  buttons.map(([id, label]) => `<button id="${id}" class="zone-button">${label}</button>`).join('');

const popupZone = (id, buttons, view) => `
  <div id="${id}Text" class="${view}-text">(<span id="${id}Count">0</span>)</div>
  <div id="${id}" class="zone ${view}-view"><div class="zone-button-container">
    ${zoneButtons(buttons)}
    <input type="checkbox" id="sort${id[0].toUpperCase()}${id.slice(1)}Checkbox">
    <label for="sort${id[0].toUpperCase()}${id.slice(1)}Checkbox">Sort</label>
  </div></div>`;

/** The id skeleton the retired `self-containers.html` / `opp-containers.html` had (same ids both sides). */
const mirrorMarkup = (view) => `<link rel="stylesheet" href="${PANEL_STYLESHEET}">
<link rel="stylesheet" href="${COIN_STYLESHEET}"><style>${MIRROR_STYLE}</style>
<div id="playfield">
  <div id="boardCenterDesign"><div id="boardCircle"></div><div id="innerCircle"></div></div>
  ${popupZone('deck', [['shuffleDeckButton', 'Shuffle'], ['closeDeckButton', 'Close']], view)}
  ${popupZone('discard', [['shuffleDiscardButton', 'Shuffle all to Deck'], ['closeDiscardButton', 'Close']], view)}
  ${popupZone('lostZone', [['closeLostZoneButton', 'Close']], view)}
  <div id="discardCover" class="outline"></div>
  <div id="deckStack" aria-hidden="true"></div>
  <div id="deckCover" class="outline"></div>
  <div id="lostZoneCover" class="outline"></div>
  <div id="bench" class="outline"></div>
  <div id="active" class="outline"></div>
  <div id="matCoinSlot" class="mat-coin-slot"></div>
  <div id="prizes" class="outline"></div>
  <div id="board" class="${view}-board"></div>
</div>
<div id="handLabel"><input type="checkbox" id="sortHandCheckbox" class="${view}-text">
  <div id="sortHandText" class="${view}-text">Sort</div></div>
<div id="handText" class="${view}-text">(<span id="handCount">0</span>)</div>
<div id="hand"></div>
<div id="attachedCards" class="${view}-view">
  <div id="attachedCardsHeader" class="header ${view}-header">${view === 'self' ? 'Move attached cards' : 'Opponent moving cards...'}</div>
  <div id="attachedCardsButtonContainer" class="${view}-zone-button-container">
    ${zoneButtons([
      ['discardAttachedCardsButton', 'Discard all'],
      ['shuffleAttachedCardsButton', 'Shuffle all'],
      ['lostZoneAttachedCardsButton', 'Lost Zone all'],
      ['handAttachedCardsButton', 'To Hand'],
      ['leaveAttachedCardsButton', 'Leave in play'],
    ])}
  </div>
</div>
<div id="viewCards" class="${view}-view">
  <div id="viewCardsHeader" class="header ${view}-header">Looking at cards...</div>
  <div id="viewCardsButtonContainer" class="${view}-zone-button-container">
    ${zoneButtons([
      ['discardViewCardsButton', 'Discard all'],
      ['shuffleViewCardsButton', 'Shuffle all'],
      ['shuffleBottomViewCardsButton', 'Shuffle to bottom'],
      ['lostZoneViewCardsButton', 'Lost Zone all'],
      ['handViewCardsButton', 'To Hand'],
    ])}
  </div>
</div>`;

const instanceIdOf = (node) => {
  const raw = node?.dataset?.instanceId;
  if (raw === undefined || raw === '') return null;
  const id = Number(raw);
  return Number.isFinite(id) ? id : null;
};

/** The page's Stadium slot (D93): the Stadium's <img> and its usable glow live there, not in a root. */
const STADIUM_ID = 'stadium';

/** The card instance a mutated node paints for: its own stamp, or the card <img> it wraps. */
const instanceOfNode = (node) => {
  if (!node || node.nodeType !== 1) return null;
  const own = instanceIdOf(node);
  if (own !== null) return own;
  if (!node.classList?.contains('mat-holo') && node.id !== STADIUM_ID) return null;
  return instanceIdOf(node.querySelector?.('img[data-instance-id]'));
};

const unionOf = (rects) => {
  if (rects.length === 0) return null;
  const left = Math.min(...rects.map((r) => r.left));
  const top = Math.min(...rects.map((r) => r.top));
  const right = Math.max(...rects.map((r) => r.left + r.width));
  const bottom = Math.max(...rects.map((r) => r.top + r.height));
  return { left, top, width: right - left, height: bottom - top };
};

const isRect = (rect) =>
  Boolean(rect) && RECT_KEYS.every((key) => Number.isFinite(rect[key]));

/** Writes a rect (px from `origin`) as inline left/top/width/height, touching only what changed. */
const writeRect = (el, rect, origin) => {
  if (!el?.style || !isRect(rect)) return;
  const values = {
    left: `${rect.left - origin.left}px`,
    top: `${rect.top - origin.top}px`,
    width: `${rect.width}px`,
    height: `${rect.height}px`,
  };
  for (const key of RECT_KEYS) {
    if (el.style[key] !== values[key]) el.style[key] = values[key];
  }
};

/** Puts an element's anchor corner at a point (px from `origin`); `shift` is its CSS translate. */
const writeAnchor = (el, x, y, shift, origin) => {
  if (!el?.style) return;
  const values = { left: `${x - origin.left}px`, top: `${y - origin.top}px`, transform: shift };
  for (const [key, value] of Object.entries(values)) {
    if (el.style[key] !== value) el.style[key] = value;
  }
  el.classList.add(HAND_LABEL_PLACED);
};

/**
 * Pins a side's Sort box and "(N)" count to its hand strip's screen rect: above the near strip,
 * below the far one (the far half's iframe was the near one turned 180°), Sort at the strip's
 * left end for the near seat and its right end for the far seat, the count at the other end.
 * The ends are clamped into `bounds` (the canvas): a fanned strip can run past its edges.
 */
const placeHandLabels = (label, count, strip, near, origin, bounds) => {
  if (!isRect(strip)) {
    label?.classList.remove(HAND_LABEL_PLACED);
    count?.classList.remove(HAND_LABEL_PLACED);
    return;
  }
  let left = strip.left;
  let right = strip.left + strip.width;
  if (isRect(bounds)) {
    const inset = Math.max(HAND_LABEL_GAP_PX, bounds.width * HAND_LABEL_INSET);
    left = Math.max(left, bounds.left + inset);
    right = Math.min(right, bounds.left + bounds.width - inset);
  }
  if (near) {
    const y = strip.top - HAND_LABEL_GAP_PX;
    writeAnchor(label, left, y, 'translateY(-100%)', origin);
    writeAnchor(count, right, y, 'translate(-100%, -100%)', origin);
  } else {
    const y = strip.top + strip.height + HAND_LABEL_GAP_PX;
    writeAnchor(label, right, y, 'translateX(-100%)', origin);
    writeAnchor(count, left, y, 'none', origin);
  }
};

/**
 * Puts a side's coin token beside its Active zone's screen rect, centred on it: past the Active's
 * right edge for the near seat, its left edge for the far seat (the player's right on the far
 * half, which the iframe board turned 180°).
 */
const placeCoinSlot = (slot, active, near, origin, bounds) => {
  if (!slot?.style) return;
  if (!isRect(active)) {
    slot.classList.remove(COIN_PLACED);
    return;
  }
  // The half is the board column's width by half the viewport's height (board-layout.mjs).
  const halfAspect = isRect(bounds) && bounds.height > 0 ? bounds.width / (bounds.height * IFRAME_HEIGHT_FRAC) : 1;
  const size = active.height * COIN_SIZE_OF_ACTIVE * halfAspect;
  const gap = (isRect(bounds) ? bounds.width : active.width) * COIN_GAP_OF_WIDTH;
  const left = near ? active.left + active.width + gap : active.left - gap - size;
  writeRect(slot, { left, top: active.top + active.height / 2 - size / 2, width: size, height: size }, origin);
  slot.classList.add(COIN_PLACED);
};

const outlineState = (node) => {
  const outline = String(node.style?.outline ?? '').toLowerCase();
  if (PICKED_OUTLINES.some((colour) => outline.includes(colour))) return 'picked';
  if (IDLE_OUTLINES.some((colour) => outline.includes(colour))) return 'idle';
  return node.dataset?.matPick === '1' ? 'idle' : null;
};

/**
 * @param {{ hostSelf: HTMLElement, hostOpp: HTMLElement, doc?: Document }} options
 * @returns {{ roots: { self: ShadowRoot, opp: ShadowRoot }, hosts: { self: HTMLElement, opp: HTMLElement },
 *   zoneElement: (side: 'self'|'opp', zoneId: string) => HTMLElement|null,
 *   sync: (model: object|null, rects: Record<string, {left:number,top:number,width:number,height:number}>,
 *     zones?: Record<string, {left:number,top:number,width:number,height:number}>,
 *     bounds?: {left:number,top:number,width:number,height:number}|null) => void,
 *   observe: (onUiState: (instanceId: number, patch: object) => void) => () => void,
 *   uiState: () => import('./board-model.mjs').UiState, dispose: () => void }}
 */
export function createBoardMirror({ hostSelf, hostOpp, doc = globalThis.document } = {}) {
  if (!hostSelf || !hostOpp || !doc) throw new Error('board mirror needs both hosts and a document');
  const hosts = { self: hostSelf, opp: hostOpp };
  const roots = {};
  for (const side of SIDES) {
    const root = hosts[side].shadowRoot ?? hosts[side].attachShadow({ mode: 'open' });
    root.innerHTML = mirrorMarkup(side);
    // Legacy counters and hand stacks build their nodes with `<container document>.createElement`;
    // a shadow root has no factory of its own, so it lends the page's.
    if (typeof root.createElement !== 'function') {
      Object.defineProperty(root, 'createElement', {
        configurable: true,
        value: (tagName, options) => doc.createElement(tagName, options),
      });
    }
    roots[side] = root;
  }

  const observers = new Set();
  const listeners = new Set();
  // The state last handed to the scene per card, by a report or a `uiState()` snapshot (which
  // feeds the model): a mutation that leaves a card's state as the scene has it (sync's own rect
  // writes, an unrelated class) reports nothing, so the scene never re-dresses in a loop.
  const known = new Map();
  let disposed = false;

  const zoneElement = (side, zoneId) => roots[side]?.getElementById(zoneId) ?? null;

  const stadiumElement = () => doc.getElementById?.(STADIUM_ID) ?? null;

  const cardImage = (id) => {
    for (const side of SIDES) {
      const img = roots[side].querySelector(`img[data-instance-id="${id}"]`);
      if (img) return img;
    }
    return stadiumElement()?.querySelector?.(`img[data-instance-id="${id}"]`) ?? null;
  };

  /**
   * Every node that carries this card's UI state: the <img>, its holo wrapper, its slot — for
   * the Stadium, the page's #stadium, where rules-bridge.js puts the usable glow.
   */
  const nodesOf = (img, id) => {
    const nodes = [img];
    const wrapper = img.parentElement?.closest?.('.mat-holo');
    if (wrapper) nodes.push(wrapper);
    const slot = img.closest?.('.play-container');
    if (slot && instanceIdOf(slot) === id) nodes.push(slot);
    const stadium = img.closest?.(`#${STADIUM_ID}`);
    if (stadium) nodes.push(stadium);
    return nodes;
  };

  /** The full UI state of one card instance, read off its mirror nodes. */
  const stateOf = (id) => {
    const img = cardImage(id);
    if (!img) return { ...NEUTRAL_STATE };
    const nodes = nodesOf(img, id);
    const glowNode = nodes.find((node) => node.classList?.contains('has-glow'));
    const picks = nodes.map(outlineState);
    return {
      selected: nodes.some((node) => SELECTED_CLASSES.some((name) => node.classList?.contains(name))),
      glow: glowNode
        ? glowNode.style?.getPropertyValue('--glow-rgb')?.trim() || DEFAULT_GLOW_RGB
        : null,
      matPick: picks.includes('picked') ? 'picked' : picks.includes('idle') ? 'idle' : null,
      // FX hideDuring, card focus and hand flights hide the <img> or its `.mat-holo` wrapper.
      hidden: nodes.slice(0, 2).some(isHiddenNode),
      pending: nodes.some((node) => node.classList?.contains(PENDING_CLASS)),
    };
  };

  const sameState = (a, b) =>
    a.selected === b.selected &&
    a.glow === b.glow &&
    a.matPick === b.matPick &&
    a.hidden === b.hidden &&
    a.pending === b.pending;

  /** Every card <img> whose state the scene draws: both roots' and the page Stadium's. */
  const cardImages = () => [
    ...SIDES.flatMap((side) => [...roots[side].querySelectorAll('img[data-instance-id]')]),
    ...(stadiumElement()?.querySelectorAll?.('img[data-instance-id]') ?? []),
  ];

  const uiState = () => {
    const state = { selected: new Set(), glows: new Map(), matPick: new Map(), hidden: new Set() };
    const shown = new Set();
    for (const img of cardImages()) {
      const id = instanceIdOf(img);
      if (id === null) continue;
      shown.add(id);
      const card = stateOf(id);
      const before = known.get(id);
      // `pending` does not ride on the model, so the scene learns it from the report below. It is
      // read off the DOM like the rest: a view that replaced the <img> wearing `.cmd-pending` lets
      // no mutation say the class went, and the card would stay see-through.
      const next = card;
      known.set(id, next);
      // The scene keeps what it was last told per card and that outranks the model, so a card it
      // was told about must hear the change too: else a card drawn, put back and drawn again keeps
      // its old "shown" and stands in the hand before its flight.
      if (before && !sameState(before, next)) for (const listener of listeners) listener(id, next);
      if (card.selected) state.selected.add(id);
      if (card.glow !== null) state.glows.set(id, card.glow);
      if (card.matPick !== null) state.matPick.set(id, card.matPick);
      if (card.hidden) state.hidden.add(id);
    }
    // A card that left the mirror while its command was in flight (into a pile) is no longer pending.
    for (const [id, before] of known) {
      if (shown.has(id) || !before.pending) continue;
      const next = { ...before, pending: false };
      known.set(id, next);
      for (const listener of listeners) listener(id, next);
    }
    return state;
  };

  const observe = (onUiState) => {
    if (disposed || typeof onUiState !== 'function') return () => {};
    const Observer = doc.defaultView?.MutationObserver ?? globalThis.MutationObserver;
    if (typeof Observer !== 'function') return () => {};
    const onRecords = (records) => {
      const ids = new Set();
      for (const record of records) {
        const id = instanceOfNode(record.target);
        if (id !== null) ids.add(id);
      }
      for (const id of ids) {
        const next = stateOf(id);
        if (sameState(known.get(id) ?? NEUTRAL_STATE, next)) continue;
        known.set(id, next);
        onUiState(id, next);
      }
    };
    const stadium = stadiumElement();
    const perRoot = [...SIDES.map((side) => roots[side]), ...(stadium ? [stadium] : [])].map((target) => {
      const observer = new Observer(onRecords);
      observer.observe(target, { subtree: true, attributes: true, attributeFilter: OBSERVED_ATTRIBUTES });
      return observer;
    });
    const entry = { disconnect: () => perRoot.forEach((observer) => observer.disconnect()) };
    observers.add(entry);
    listeners.add(onUiState);
    return () => {
      if (!observers.delete(entry)) return;
      listeners.delete(onUiState);
      entry.disconnect();
    };
  };

  const hostBox = (side) => {
    const box = hosts[side].getBoundingClientRect?.();
    return box ? { left: box.left, top: box.top, width: box.width, height: box.height } : null;
  };

  // `zones` is board-scene.js `zoneRects()` (`<side>:<zone>` footprints); its hand strips place
  // each side's Sort box and count, kept inside `bounds` (the board column's client rect), and
  // its Active footprints each side's coin token.
  const sync = (model, rects, zones = {}, bounds = null) => {
    if (disposed || !rects || typeof rects !== 'object') return;
    const placements = Array.isArray(model?.placements) ? model.placements : [];
    for (const side of SIDES) {
      const origin = hostBox(side) ?? { left: 0, top: 0, width: 0, height: 0 };
      for (const img of roots[side].querySelectorAll('img[data-instance-id]')) {
        // A popup lays its cards out itself (board3d-panels.css outranks a rect this <img> still
        // carries from the board), so they show where the panel puts them.
        if (img.closest(POPUP_SELECTOR)) continue;
        const id = instanceIdOf(img);
        if (id !== null) writeRect(img, rects[id], origin);
      }
      for (const zoneId of CARD_RECT_ZONES) {
        const cardRects = placements
          .filter((placement) => placement.side === side && placement.zone === zoneId)
          .map((placement) => rects[placement.instanceId])
          .filter(isRect);
        writeRect(zoneElement(side, zoneId), unionOf(cardRects) ?? origin, origin);
      }
      for (const [pile, ids] of Object.entries(PILE_ELEMENTS)) {
        const rect = rects[`pile:${side}:${pile}`];
        for (const id of ids) writeRect(zoneElement(side, id), isRect(rect) ? rect : origin, origin);
      }
      placeHandLabels(
        zoneElement(side, 'handLabel'),
        zoneElement(side, 'handText'),
        zones?.[`${side}:hand`],
        side === 'self',
        origin,
        bounds
      );
      placeCoinSlot(zoneElement(side, 'matCoinSlot'), zones?.[`${side}:active`], side === 'self', origin, bounds);
    }
  };

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    for (const entry of observers) entry.disconnect();
    observers.clear();
    listeners.clear();
    known.clear();
  };

  return { roots, hosts, zoneElement, sync, observe, uiState, dispose };
}
