// Design 097 D1: puts the phone-HUD classes on <html> and <body> and keeps them current as the device,
// orientation or override changes. CSS and the board read the classes; listeners get TOUCH_HUD_EVENT.
import {
  LANDSCAPE_CLASS,
  PORTRAIT_CLASS,
  TOUCH_HUD_CLASS,
  TOUCH_HUD_KEY,
  TOUCH_MEDIA,
  hudClasses,
  hudOverride,
  orientationOf,
  resolveTouchHud,
} from './touch-hud.mjs';

export const TOUCH_HUD_EVENT = 'ptcg:touch-hud';
const ALL_CLASSES = [TOUCH_HUD_CLASS, LANDSCAPE_CLASS, PORTRAIT_CLASS];

let state = { touch: false, orientation: 'landscape' };
let initialized = false;

/** The last applied `{ touch, orientation }`. */
export const touchHudState = () => ({ ...state });

const readStored = (win) => {
  try {
    return win.localStorage?.getItem(TOUCH_HUD_KEY) ?? null;
  } catch {
    return null;
  }
};

// `?hud=touch|desktop` sticks for later visits; `?hud=auto` forgets it.
const persistQueryOverride = (win) => {
  let query = null;
  try {
    query = new URLSearchParams(win.location?.search ?? '').get('hud');
  } catch {
    return;
  }
  try {
    if (query === 'touch') win.localStorage?.setItem(TOUCH_HUD_KEY, 'on');
    else if (query === 'desktop') win.localStorage?.setItem(TOUCH_HUD_KEY, 'off');
    else if (query === 'auto') win.localStorage?.removeItem(TOUCH_HUD_KEY);
  } catch {
    // storage unavailable: the query still applies to this page load
  }
};

const mediaMatches = (media) => Boolean(media?.matches);

function apply(win, doc, media) {
  const override = hudOverride({ search: win.location?.search ?? '', stored: readStored(win) });
  const touch = resolveTouchHud({ mediaMatches: mediaMatches(media), override });
  const orientation = orientationOf({ w: win.innerWidth, h: win.innerHeight });
  const wanted = hudClasses({ touch, orientation });
  for (const element of [doc.documentElement, doc.body]) {
    if (!element) continue;
    for (const name of ALL_CLASSES) element.classList.toggle(name, wanted.includes(name));
  }
  if (touch === state.touch && orientation === state.orientation) return;
  state = { touch, orientation };
  doc.dispatchEvent(new win.CustomEvent(TOUCH_HUD_EVENT, { detail: touchHudState() }));
}

/** Applies the classes now and on every device/orientation change. Idempotent. */
export function initTouchHud({ win = window, doc = document } = {}) {
  if (initialized) return touchHudState();
  initialized = true;
  persistQueryOverride(win);
  let media = null;
  try {
    media = win.matchMedia?.(TOUCH_MEDIA) ?? null;
  } catch {
    media = null;
  }
  const refresh = () => apply(win, doc, media);
  media?.addEventListener?.('change', refresh);
  win.addEventListener('resize', refresh);
  win.addEventListener('orientationchange', refresh);
  // The first pass always announces, so listeners that start later can read touchHudState() instead.
  state = { touch: null, orientation: null };
  refresh();
  return touchHudState();
}
