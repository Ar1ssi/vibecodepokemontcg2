// Design 097 D1: when the page wears the phone battle screen (TCG Live's HUD) and which orientation it lays out.
// Phones and tablets only (user pick P2): a touch-first device, or the `?hud=` / stored override.

export const TOUCH_MEDIA = '(hover: none) and (pointer: coarse)';
export const TOUCH_HUD_KEY = 'ptcg-touch-hud';
export const TOUCH_HUD_CLASS = 'touch-hud';
export const LANDSCAPE_CLASS = 'hud-landscape';
export const PORTRAIT_CLASS = 'hud-portrait';
export const DRAWER_OPEN_CLASS = 'hud-drawer-open';

const QUERY_TO_OVERRIDE = { touch: 'on', desktop: 'off' };

/**
 * The forced mode: `?hud=touch|desktop` beats the stored value; `?hud=auto` (or nothing usable) means none.
 * @returns {'on' | 'off' | null}
 */
export function hudOverride({ search = '', stored = null } = {}) {
  let query = null;
  try {
    query = new URLSearchParams(search).get('hud');
  } catch {
    query = null;
  }
  if (query === 'auto') return null;
  if (query && QUERY_TO_OVERRIDE[query]) return QUERY_TO_OVERRIDE[query];
  return stored === 'on' || stored === 'off' ? stored : null;
}

/** On for a touch-first device, unless an override says otherwise. */
export function resolveTouchHud({ mediaMatches = false, override = null } = {}) {
  if (override === 'on') return true;
  if (override === 'off') return false;
  return Boolean(mediaMatches);
}

/** TCG Live's rule (GameManager.GetGameOrientation): width/height >= 1 is landscape. Unknown sizes count as landscape. */
export function orientationOf({ w, h } = {}) {
  if (!(Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0)) return 'landscape';
  return w / h >= 1 ? 'landscape' : 'portrait';
}

/** Whether a classList (the body's) wears the phone HUD; false for a missing one. */
export const isTouchHud = (classList) => Boolean(classList?.contains?.(TOUCH_HUD_CLASS));

/** The classes the page wears: none on desktop, else the HUD class plus its orientation. */
export function hudClasses({ touch, orientation }) {
  if (!touch) return [];
  return [TOUCH_HUD_CLASS, orientation === 'portrait' ? PORTRAIT_CLASS : LANDSCAPE_CLASS];
}
