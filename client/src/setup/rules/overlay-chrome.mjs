// Small DOM pieces the board overlays (inspector, card focus, stack view, status popup, attack
// options) all build from.

/** Events after which a board overlay must tear itself down: the turn it described is over. */
export const OVERLAY_CLOSE_EVENTS = ['rules-turn-began', 'rules-session-reset'];

/** An element with an optional class and text content. */
export const el = (tag, className, text) => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = String(text);
  return node;
};

/**
 * A tap on the 3D board opens an overlay from the synthetic click at pointer-up; the browser's own click
 * for that same touch then lands on whatever is under the finger, the new overlay's backdrop. On a phone
 * that click arrives within this long of the overlay opening and must not count as "tap outside to close".
 */
export const GHOST_CLICK_MS = 400;

export const isGhostClick = ({ openedAt, now, touchHud }) => Boolean(touchHud) && now - openedAt < GHOST_CLICK_MS;

