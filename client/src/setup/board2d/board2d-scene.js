// Design 098: the HTML board's scene. Every card, pile, mat half and drop light is plain DOM in one layer, laid
// out from the model, layout and poses the three.js scene uses (card-poses.mjs, seen from above through
// board2d-geometry.mjs). It answers the part of board-scene.js's interface that board-input.js and board2d.js
// call (applyModel, setLayout, setMat, setUiState, setHover, rects, zoneRects, hitTest, liftCard / moveLifted /
// dropCard, setZoneHighlight, setCardHighlight, dispose), so the touch gestures, drops and mirror sync run as
// they do on the 3D board. Nothing here needs WebGL; cards slide between poses on a CSS transition.
import { handGroupsOf, posesFor } from '../board3d/card-poses.mjs';
import { countLabelPlan, counterPlan, energyRowPlan, markerPlan } from '../board3d/overlay-plan.mjs';
import { PILE_ZONES } from '../board3d/pile-poses.mjs';
import { pileVisualCount } from '../board3d/pile-stack.mjs';
import {
  boxBounds,
  boxPoint,
  cardBox,
  energyTokensOf,
  flatRectToScreen,
  matHalves,
  paintOrder,
  pileBox,
  pointInBox,
  screenFrame,
  smallCardSrc,
  zonePlanesOnScreen,
} from './board2d-geometry.mjs';

const SIDES = ['self', 'opp'];
const ASSETS = '/src/assets';
const COUNTER_ART = `${ASSETS}/damage-counter/counter-flat.webp`;
const BADGE_ART = {
  poison: `${ASSETS}/status-markers/poison-badge.webp`,
  burn: `${ASSETS}/status-markers/burn-badge.webp`,
};
/** overlay-meshes.js CONDITION_MARKER: the rotation condition's code and colours. */
const CONDITION_MARKER = {
  Asleep: { code: 'A', background: '#3b8dad', color: '#fff' },
  Paralyzed: { code: 'PA', background: '#f4d03f', color: '#111' },
  Confused: { code: 'C', background: '#8e44ad', color: '#fff' },
};
/** board-scene.js DROP_GLOW_RGB: the card a held card would land on. */
const DROP_GLOW_RGB = '120, 200, 255';
/** How much a held card grows while it follows the finger. */
const HELD_SCALE = 1.08;
const STACK_BADGE_MIN = 2;

const px = (value) => `${Math.round(value * 100) / 100}px`;
const cssUrl = (src) => `url(${JSON.stringify(String(src))})`;

/**
 * @param {{ host: HTMLElement, doc?: Document, before?: Element|null,
 *   setTimer?: (fn: Function, ms: number) => unknown, clearTimer?: (id: unknown) => void,
 *   nextFrame?: (fn: Function) => unknown }} deps `before` = the host child the layer goes under (the mirror,
 *   whose popups and hand labels draw over the board)
 */
export function createBoard2dScene({
  host,
  doc = host?.ownerDocument ?? globalThis.document,
  before = null,
  setTimer = (fn, ms) => setTimeout(fn, ms),
  clearTimer = (id) => clearTimeout(id),
  nextFrame = (fn) => (globalThis.requestAnimationFrame ?? ((cb) => setTimeout(cb, 16)))(fn),
}) {
  if (!host || !doc) throw new Error('board2d scene needs a host');
  const make = (tag, className, parent) => {
    const el = doc.createElement(tag);
    if (className) el.className = className;
    parent?.appendChild(el);
    return el;
  };

  const layer = make('div', 'board2d');
  layer.id = 'board2dLayer';
  const matLayer = make('div', 'b2d-mats', layer);
  const zoneLayer = make('div', 'b2d-zones', layer);
  const pileLayer = make('div', 'b2d-piles', layer);
  const cardLayer = make('div', 'b2d-cards', layer);
  const labelLayer = make('div', 'b2d-labels', layer);
  if (before && before.parentNode === host) host.insertBefore(layer, before);
  else host.appendChild(layer);

  let model = null;
  let layout = null;
  let frame = null;
  let matSpec = null;
  let hover = null;
  let litCard = null;
  /** `<side>:<zone>` → 'hover' | 'ready'. */
  const litZones = new Map();
  /** Selection / glow / mat pick / hidden / pending per card, from the mirror (§D4), over the model's. */
  const uiState = new Map();
  /** Card id → its resting box on screen (what rects() reports and the hit test reads). */
  let boxes = new Map();
  /** Ids bottom first. */
  let order = [];
  let byId = new Map();
  /** Card id → { el, face, dress, dressKey, src }. */
  const cards = new Map();
  /** The card following the finger: id and the grab point's offset from its centre. */
  let held = null;
  /** A dropped card waiting where it fell for the view of its move: id, client centre, timer. */
  let dropped = null;
  let disposed = false;

  const stadiumId = () => model?.stadium?.instanceId ?? null;

  const stateOf = (id) => {
    const placement = byId.get(id);
    return { ...(placement ?? {}), ...(uiState.get(id) ?? {}) };
  };

  // ── mats ────────────────────────────────────────────────────────────────

  function renderMats() {
    matLayer.replaceChildren();
    if (!frame || !layout) return;
    for (const half of matHalves(layout, matSpec)) {
      const rect = flatRectToScreen(frame, half.plane);
      const plane = make('div', `b2d-half b2d-half-${half.key}`, matLayer);
      Object.assign(plane.style, {
        left: px(rect.left),
        top: px(rect.top),
        width: px(rect.width),
        height: px(rect.height),
        transform: half.rotateDeg ? `rotate(${half.rotateDeg}deg)` : '',
      });
      const box = make('div', 'b2d-mat-box', plane);
      Object.assign(box.style, {
        left: `${half.box.x0 * 100}%`,
        width: `${(half.box.x1 - half.box.x0) * 100}%`,
        bottom: `${half.box.y0 * 100}%`,
        height: `${(half.box.y1 - half.box.y0) * 100}%`,
      });
      if (half.src) {
        box.style.backgroundImage = cssUrl(half.src);
        box.style.backgroundSize = half.fit || '100% 100%';
      }
      if (half.overlaySrc) make('div', 'b2d-mat-overlay', box).style.backgroundImage = cssUrl(half.overlaySrc);
    }
  }

  // ── drop lights ─────────────────────────────────────────────────────────

  function renderZones() {
    zoneLayer.replaceChildren();
    if (!frame || litZones.size === 0) return;
    for (const plane of zonePlanesOnScreen(frame, layout)) {
      const level = litZones.get(plane.key);
      if (!level) continue;
      const el = make('div', `b2d-zone b2d-zone-${level}`, zoneLayer);
      Object.assign(el.style, {
        left: px(plane.rect.left),
        top: px(plane.rect.top),
        width: px(plane.rect.width),
        height: px(plane.rect.height),
      });
    }
  }

  // ── piles ───────────────────────────────────────────────────────────────

  const placeBox = (el, box, extra = '') => {
    Object.assign(el.style, {
      width: px(box.w),
      height: px(box.h),
      transform: `translate(${px(box.cx - box.w / 2)}, ${px(box.cy - box.h / 2)}) rotate(${box.yawDeg}deg)${extra}`,
    });
  };

  const countLabel = (box, zone, count) => {
    const plan = countLabelPlan(zone, count);
    if (!plan) return;
    const point = boxPoint(box, plan.anchor[0], plan.anchor[1]);
    const label = make('div', 'b2d-count', labelLayer);
    label.textContent = plan.text;
    label.style.transform = `translate(${px(point.x)}, ${px(point.y)}) translate(-50%, -50%)`;
  };

  function renderPiles() {
    pileLayer.replaceChildren();
    labelLayer.replaceChildren();
    if (!frame || !model) return;
    for (const side of SIDES) {
      const piles = model.piles?.[side];
      for (const zone of PILE_ZONES) {
        const box = pileBox(frame, side, zone, layout);
        if (!box) continue;
        const count = zone === 'deck' ? piles?.deck?.count ?? 0 : piles?.[zone]?.count ?? 0;
        if (count > 0) {
          // The plain layers under the top: the whole deck, or the discard / Lost Zone below its face-up card.
          const layers = zone === 'deck' ? pileVisualCount(count) : Math.max(0, pileVisualCount(count) - 1);
          if (layers > 0) {
            const stack = make('div', `b2d-pile b2d-pile-${zone}`, pileLayer);
            stack.style.setProperty('--b2d-layers', String(layers));
            placeBox(stack, box);
            const back = zone === 'deck' ? piles?.deck?.sleeve : '';
            if (back) stack.style.backgroundImage = cssUrl(back);
          }
        }
        countLabel(box, zone, count);
      }
    }
  }

  // ── cards ───────────────────────────────────────────────────────────────

  const faceSrcOf = (card) => (card.face === 'back' ? card.backSrc || '' : card.src || '');

  const setFace = (entry, card) => {
    const full = faceSrcOf(card);
    if (entry.src === full) return;
    entry.src = full;
    const small = card.face === 'back' ? full : smallCardSrc(full) || full;
    entry.face.dataset.fullSrc = full;
    if (!full) {
      entry.face.removeAttribute('src');
      return;
    }
    entry.face.src = small;
  };

  const onFaceError = (event) => {
    const img = event.currentTarget;
    const full = img.dataset.fullSrc;
    // The small print is missing on this host: fall back to the image the card names.
    if (full && img.getAttribute('src') !== full) img.src = full;
  };

  const createCard = (id) => {
    const el = make('div', 'b2d-card b2d-new', cardLayer);
    el.dataset.instanceId = String(id);
    const face = make('img', 'b2d-face', el);
    face.alt = '';
    face.draggable = false;
    face.decoding = 'async';
    face.addEventListener('error', onFaceError);
    const dress = make('div', 'b2d-dress', el);
    const entry = { el, face, dress, dressKey: null, src: null };
    cards.set(id, entry);
    // Placed without a slide the first time; later poses slide.
    nextFrame(() => el.classList.remove('b2d-new'));
    return entry;
  };

  const square = (parent, className, anchor, sizeW, box) => {
    const size = sizeW * box.w;
    const el = make('div', className, parent);
    Object.assign(el.style, {
      width: px(size),
      height: px(size),
      left: px((0.5 + anchor[0]) * box.w - size / 2),
      top: px((0.5 - anchor[1]) * box.h - size / 2),
    });
    return el;
  };

  /** Damage counter, condition markers, ability tab, Energy tokens and the hand stack's "×N" (overlay-plan.mjs). */
  const buildDress = (entry, card, tokens, box, stackCount) => {
    const dress = entry.dress;
    dress.replaceChildren();
    if (card.face !== 'back') {
      const aspect = box.h / box.w;
      const counter = counterPlan(card, { aspect });
      if (counter) {
        const el = square(dress, 'b2d-counter', counter.anchor, counter.size, box);
        el.style.backgroundImage = cssUrl(COUNTER_ART);
        el.style.fontSize = px(counter.size * box.w * 0.42);
        el.textContent = counter.digits;
      }
      const markers = markerPlan(card, { aspect });
      for (const key of ['poison', 'burn']) {
        if (!markers[key]) continue;
        square(dress, `b2d-marker b2d-marker-${key}`, markers[key], markers.markerSize, box).style.backgroundImage =
          cssUrl(BADGE_ART[key]);
      }
      if (markers.conditionLabel) {
        const look = CONDITION_MARKER[markers.conditionLabel.text] ?? { code: markers.conditionLabel.text, background: '#fff', color: '#111' };
        const el = square(dress, 'b2d-marker b2d-condition', markers.conditionLabel.anchor, markers.markerSize, box);
        Object.assign(el.style, { background: look.background, color: look.color, fontSize: px(markers.markerSize * box.w * 0.45) });
        el.textContent = look.code;
      }
      if (markers.abilityTab) {
        const [tw, th] = markers.abilityTabSize;
        const el = make('div', `b2d-ability b2d-ability-${card.side === 'opp' ? 'opp' : 'self'}`, dress);
        Object.assign(el.style, {
          width: px(tw * box.w),
          height: px(th * box.w),
          left: px((0.5 + markers.abilityTab[0]) * box.w - (tw * box.w) / 2),
          top: px((0.5 - markers.abilityTab[1]) * box.h - (th * box.w) / 2),
        });
      }
      if (tokens.length > 0) {
        const row = energyRowPlan(
          tokens.map((token) => token.src),
          1,
          { aspect }
        );
        row.tokens.forEach((plan, i) => {
          const token = tokens[i];
          const el = square(dress, `b2d-token${token.double ? ' b2d-token-double' : ''}`, plan.anchor, row.tokenSize, box);
          el.style.backgroundImage = cssUrl(token.src);
          el.style.zIndex = String(plan.zIndex ?? i);
        });
        for (const badge of row.badges) {
          const el = make('div', 'b2d-token-count', dress);
          el.textContent = badge.label;
          Object.assign(el.style, {
            left: px((0.5 + badge.anchor[0]) * box.w),
            bottom: px((0.5 + badge.anchor[1]) * box.h),
            fontSize: px(badge.fontSize * box.w),
          });
        }
      }
    }
    if (stackCount >= STACK_BADGE_MIN) {
      const badge = make('div', 'b2d-stack-badge', dress);
      badge.textContent = `×${stackCount}`;
      badge.style.fontSize = px(Math.max(9, box.w * 0.22));
    }
  };

  const dressKeyOf = (card, tokens, box, stackCount) =>
    JSON.stringify([
      card.face,
      card.side,
      card.damage ?? 0,
      card.conditions ?? [],
      Boolean(card.abilityUsed),
      tokens.map((token) => [token.src, token.double, token.zIndex]),
      Math.round(box.w * 10),
      stackCount,
    ]);

  const applyStateClasses = (entry, id, card) => {
    const { classList, style } = entry.el;
    classList.toggle('is-hidden', Boolean(card.hidden));
    classList.toggle('is-pending', Boolean(card.pending));
    classList.toggle('is-selected', Boolean(card.selected));
    classList.toggle('mat-pick-idle', card.matPick === 'idle');
    classList.toggle('mat-pick-picked', card.matPick === 'picked');
    const glow = id === litCard ? DROP_GLOW_RGB : card.glow;
    classList.toggle('has-glow', Boolean(glow));
    if (glow) style.setProperty('--b2d-glow', glow);
    else style.removeProperty('--b2d-glow');
  };

  const heldTransform = (box, clientX, clientY) =>
    `translate(${px(clientX - held.dx - box.w / 2)}, ${px(clientY - held.dy - box.h / 2)}) rotate(${box.yawDeg}deg) scale(${HELD_SCALE})`;

  /** Stack sizes of the hands' front cards (design 014's "×N"). */
  const stackCounts = () => {
    const counts = new Map();
    for (const side of SIDES) {
      for (const ids of model ? handGroupsOf(model, side) : []) counts.set(ids[0], ids.length);
    }
    return counts;
  };

  function renderCards() {
    if (!frame || !model) {
      for (const entry of cards.values()) entry.el.remove();
      cards.clear();
      boxes = new Map();
      order = [];
      return;
    }
    const poses = posesFor(model, layout, { hover: hover === null ? null : { instanceId: hover } });
    const nextBoxes = new Map();
    const entries = [];
    for (const [id, pose] of poses) {
      const box = cardBox(frame, pose);
      if (!box) continue;
      nextBoxes.set(id, box);
      const zone = id === stadiumId() ? 'stadium' : byId.get(id)?.zone ?? 'board';
      entries.push({ id, zone, z: pose.z });
    }
    boxes = nextBoxes;
    order = paintOrder(entries);
    const counts = stackCounts();
    const stadium = model.stadium;
    order.forEach((id, rank) => {
      const box = boxes.get(id);
      const card =
        stadium && id === stadium.instanceId
          ? { face: 'front', src: stadium.src, side: stadium.facing === 'opp' ? 'opp' : 'self', ...(uiState.get(id) ?? {}) }
          : stateOf(id);
      const entry = cards.get(id) ?? createCard(id);
      setFace(entry, card);
      const tokens = energyTokensOf(model, byId.get(id));
      const stackCount = counts.get(id) ?? 1;
      const key = dressKeyOf(card, tokens, box, stackCount);
      if (key !== entry.dressKey) {
        entry.dressKey = key;
        buildDress(entry, card, tokens, box, stackCount);
      }
      applyStateClasses(entry, id, card);
      entry.el.style.zIndex = String(10 + rank);
      if (held?.id === id) return;
      if (dropped?.id === id) {
        entry.el.style.width = px(box.w);
        entry.el.style.height = px(box.h);
        return;
      }
      entry.el.classList.remove('b2d-held');
      placeBox(entry.el, box);
    });
    for (const [id, entry] of cards) {
      if (boxes.has(id)) continue;
      entry.el.remove();
      cards.delete(id);
    }
  }

  function renderAll() {
    renderMats();
    renderZones();
    renderPiles();
    renderCards();
  }

  // ── interface ───────────────────────────────────────────────────────────

  const applyModel = (next) => {
    if (disposed) return;
    model = next && Array.isArray(next.placements) ? next : null;
    byId = new Map((model?.placements ?? []).map((placement) => [placement.instanceId, placement]));
    // The view of a dropped card's move has come: it goes to its new slot.
    if (dropped) {
      clearTimer(dropped.timer);
      dropped = null;
    }
    renderPiles();
    renderCards();
  };

  /**
   * @param {object|null} nextLayout flatLayout / portraitLayout (+ withBenchCapacity)
   * @param {{ viewport: { w: number, h: number }, column?: object|null }} view
   */
  const setLayout = (nextLayout, { viewport, column = null } = {}) => {
    if (disposed) return;
    layout = nextLayout ?? null;
    frame = screenFrame({ layout, viewport, column });
    renderAll();
  };

  const setMat = (spec) => {
    if (disposed) return;
    matSpec = spec ?? null;
    renderMats();
  };

  const setUiState = (id, patch) => {
    if (disposed || id === undefined || id === null || !patch || typeof patch !== 'object') return;
    uiState.set(id, { ...(uiState.get(id) ?? {}), ...patch });
    const entry = cards.get(id);
    if (entry) applyStateClasses(entry, id, id === stadiumId() ? { ...(uiState.get(id) ?? {}) } : stateOf(id));
  };

  const setHover = (instanceId) => {
    const next = Number.isFinite(instanceId) ? instanceId : null;
    if (disposed || next === hover) return;
    hover = next;
    renderCards();
  };

  const isHidden = (id) => {
    const own = uiState.get(id)?.hidden;
    return typeof own === 'boolean' ? own : Boolean(byId.get(id)?.hidden);
  };

  const rects = () => {
    const out = {};
    if (disposed || !frame) return out;
    for (const [id, box] of boxes) out[id] = boxBounds(box);
    if (!layout) return out;
    for (const side of SIDES) {
      for (const zone of PILE_ZONES) {
        const box = pileBox(frame, side, zone, layout);
        if (box) out[`pile:${side}:${zone}`] = boxBounds(box);
      }
    }
    if (layout.stadium) {
      const { x, y, w, h } = layout.stadium;
      const box = cardBox(frame, { x: x + w / 2, y: y + h / 2, widthPx: w, yawDeg: 0 });
      if (box) out.stadium = boxBounds(box);
    }
    return out;
  };

  const zoneRects = () => {
    const out = {};
    if (disposed || !frame) return out;
    for (const plane of zonePlanesOnScreen(frame, layout)) out[plane.key] = plane.rect;
    return out;
  };

  /** What is under a client point, as board-scene.js hitTest names it: a card, a pile, a zone's footprint, or null. */
  const hitTest = (clientX, clientY, { ignore = null } = {}) => {
    if (disposed || !frame || !model || !Number.isFinite(clientX) || !Number.isFinite(clientY)) return null;
    for (let i = order.length - 1; i >= 0; i -= 1) {
      const id = order[i];
      if (id === ignore || isHidden(id) || !pointInBox(boxes.get(id), clientX, clientY)) continue;
      if (id === stadiumId()) return { zone: 'stadium', side: null, instanceId: id };
      const placement = byId.get(id);
      if (placement) return { instanceId: id, side: placement.side, zone: placement.zone, index: placement.index };
    }
    for (const side of SIDES) {
      for (const zone of PILE_ZONES) {
        const count = zone === 'deck' ? model.piles?.[side]?.deck?.count : model.piles?.[side]?.[zone]?.count;
        if (!(count > 0)) continue;
        if (pointInBox(pileBox(frame, side, zone, layout), clientX, clientY)) return { zone, side, instanceId: null, pile: true };
      }
    }
    for (const plane of zonePlanesOnScreen(frame, layout)) {
      const { left, top, width, height } = plane.rect;
      if (clientX >= left && clientX <= left + width && clientY >= top && clientY <= top + height) {
        return { zone: plane.zone, side: plane.side, instanceId: null, plane: true };
      }
    }
    return null;
  };

  const liftCard = (id, { clientX, clientY } = {}) => {
    const entry = cards.get(id);
    const box = boxes.get(id);
    if (disposed || !entry || !box || !Number.isFinite(clientX) || !Number.isFinite(clientY)) return false;
    if (dropped?.id === id) {
      clearTimer(dropped.timer);
      dropped = null;
    }
    held = { id, dx: clientX - box.cx, dy: clientY - box.cy, x: clientX, y: clientY };
    entry.el.classList.add('b2d-held');
    entry.el.style.transform = heldTransform(box, clientX, clientY);
    return true;
  };

  const moveLifted = (clientX, clientY) => {
    if (!held || !Number.isFinite(clientX) || !Number.isFinite(clientY)) return;
    const entry = cards.get(held.id);
    const box = boxes.get(held.id);
    if (!entry || !box) return;
    held.x = clientX;
    held.y = clientY;
    entry.el.style.transform = heldTransform(box, clientX, clientY);
  };

  const dropCard = (id, { holdMs = 0 } = {}) => {
    if (held?.id !== id) return;
    const { x, y, dx, dy } = held;
    held = null;
    const entry = cards.get(id);
    const box = boxes.get(id);
    if (!entry || !box) return;
    entry.el.classList.remove('b2d-held');
    if (holdMs > 0) {
      // It waits where it fell (no slide back) until its move's view lands, or the hold runs out.
      entry.el.style.transform = `translate(${px(x - dx - box.w / 2)}, ${px(y - dy - box.h / 2)}) rotate(${box.yawDeg}deg)`;
      const timer = setTimer(() => {
        if (dropped?.id !== id) return;
        dropped = null;
        renderCards();
      }, holdMs);
      dropped = { id, timer };
      return;
    }
    placeBox(entry.el, box);
  };

  const setZoneHighlight = (side, zone, on, level = 'hover') => {
    if (disposed) return;
    const key = `${side ?? 'shared'}:${zone}`;
    if (on) litZones.set(key, level === 'ready' ? 'ready' : 'hover');
    else litZones.delete(key);
    renderZones();
  };

  const setCardHighlight = (id) => {
    const next = Number.isFinite(id) ? id : null;
    if (disposed || next === litCard) return;
    const previous = litCard;
    litCard = next;
    for (const changed of [previous, next]) {
      const entry = changed === null ? null : cards.get(changed);
      if (entry) applyStateClasses(entry, changed, stateOf(changed));
    }
  };

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    if (dropped) clearTimer(dropped.timer);
    dropped = null;
    held = null;
    cards.clear();
    layer.remove();
  };

  return {
    layer,
    applyModel,
    setLayout,
    setMat,
    setUiState,
    setHover,
    setPointerTilt: () => {},
    rects,
    zoneRects,
    hitTest,
    liftCard,
    moveLifted,
    dropCard,
    setZoneHighlight,
    setCardHighlight,
    /** For tests and the e2e hook: what is drawn where. */
    inspect: () => ({ model, layout, frame, boxes: new Map(boxes), order: [...order] }),
    dispose,
  };
}

