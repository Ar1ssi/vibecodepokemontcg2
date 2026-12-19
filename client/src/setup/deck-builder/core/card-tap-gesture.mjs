/** Same breakpoint as css/deck-builder-phone.css. */
export const PHONE_LAYOUT_QUERY = '(max-width: 760px), (max-height: 500px) and (pointer: coarse)';

export const isPhoneLayout = (win = globalThis.window) =>
  Boolean(win?.matchMedia?.(PHONE_LAYOUT_QUERY).matches);

/** A still hold this long on a card tile previews it (phone layout; TCG Live's deck editor: tap adds, hold inspects). */
export const HOLD_MS = 450;
/** Finger travel past which a press is a scroll, not a hold. */
export const HOLD_SLOP_PX = 10;
/** How long after the finger lifts a hold still claims the click the browser sends for it. */
export const HOLD_CLICK_MS = 600;

/**
 * Tap adds, hold previews (phone layout). Fed a tile's press, it calls `onHold(tile)` once the finger has stayed
 * still for `delayMs`; moving past `slopPx`, lifting or a cancel (the browser took the touch for a scroll) ends it.
 * The click the browser sends when a held finger lifts must not add a card or close the preview that just opened:
 * `consumeClick()` claims it, once, until `clickMs` after the lift; any new press starts clean. `ownsMenu()` is true
 * while a press is down or has just held, so the browser's own long-press contextmenu (Android) is not a second
 * preview.
 */
export const createHoldGesture = ({
  onHold,
  delayMs = HOLD_MS,
  slopPx = HOLD_SLOP_PX,
  clickMs = HOLD_CLICK_MS,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  now = () => Date.now(),
}) => {
  let press = null;
  let held = false;
  let claimUntil = Infinity;

  const cancel = () => {
    if (!press) return;
    clearTimer(press.timer);
    press = null;
  };

  return {
    down({ tile, x, y }) {
      cancel();
      held = false;
      if (!tile) return;
      const timer = setTimer(() => {
        press = null;
        held = true;
        claimUntil = Infinity;
        onHold(tile);
      }, delayMs);
      press = { x, y, timer };
    },
    move({ x, y }) {
      if (press && Math.hypot(x - press.x, y - press.y) > slopPx) cancel();
    },
    up() {
      cancel();
      if (held) claimUntil = now() + clickMs;
    },
    cancel,
    consumeClick() {
      const claims = held && now() <= claimUntil;
      held = false;
      return claims;
    },
    ownsMenu: () => press !== null || held,
  };
};

/**
 * Wires `createHoldGesture` to a grid of card tiles: a touch or pen press on a `tileSelector` tile inside
 * `container` arms it on the phone layout; a mouse never does (its right-click previews). The listeners sit on the
 * document in the capture phase: the click that ends a hold lands on the preview now under the finger, not the
 * tile, and every press anywhere must reset the gesture. Returns the gesture (tests drive it).
 */
export const attachTileHold = (
  container,
  { tileSelector, onHold = previewTile, isPhone = isPhoneLayout, ...timing } = {}
) => {
  const gesture = createHoldGesture({ onHold, ...timing });
  const doc = container?.ownerDocument;
  if (!doc) return gesture;
  const capture = (type, listener) => doc.addEventListener(type, listener, true);
  capture('pointerdown', (event) => {
    const armed = event.pointerType !== 'mouse' && event.button === 0 && isPhone();
    const tile = armed ? event.target?.closest?.(tileSelector) : null;
    gesture.down({ tile: tile && container.contains(tile) ? tile : null, x: event.clientX, y: event.clientY });
  });
  capture('pointermove', (event) => gesture.move({ x: event.clientX, y: event.clientY }));
  capture('pointerup', () => gesture.up());
  capture('pointercancel', () => gesture.cancel());
  capture('click', (event) => {
    if (!gesture.consumeClick()) return;
    event.preventDefault();
    event.stopPropagation();
  });
  // The browser's own long-press menu would preview a second time; previewTile's synthetic one is not trusted.
  capture('contextmenu', (event) => {
    if (!event.isTrusted || !gesture.ownsMenu()) return;
    event.preventDefault();
    event.stopPropagation();
  });
  return gesture;
};

/** Opens the card preview the way a right-click does: the grids listen for `contextmenu`. */
export const previewTile = (tile) => {
  if (!tile?.isConnected) return;
  tile.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
};
