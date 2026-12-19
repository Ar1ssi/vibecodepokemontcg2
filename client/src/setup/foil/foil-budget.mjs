// How much live TCG Live foil a page may run. Each live view loads its own foil textures and keeps a 2-D canvas
// at the device pixel ratio, and the first one opens a second WebGL context beside the board's. A phone (iOS
// above all) reloads the tab once it runs past its memory budget, which a picker or carousel of foil cards did
// on every choice. On the phone HUD: card lists keep the foil record but mount no view (the one big card a
// player opens still gets its foil), and backing canvases stop at 2x.

const PHONE_MAX_PIXEL_RATIO = 2;

/**
 * Whether a list of cards (picker, carousel slides) draws each card as a plain image instead of a holo card. A
 * holo card is a 3D-transformed layer with four blend-mode effect layers over high-resolution art, each backed at
 * the device pixel ratio; a deck search's dozens of them on a phone ran the tab out of memory on opening. The one
 * card a player opens (trigger, stack view, card focus, preview) keeps its holo.
 */
export const plainListSlides = ({ touchHud = false } = {}) => Boolean(touchHud);

/** Whether a list of cards (picker, carousel slides) mounts a live foil view per card. */
export const listFoilMounts = ({ touchHud = false } = {}) => !touchHud;

/** The pixel ratio a foil backing canvas renders at: the device's, capped at 2 on the phone HUD. */
export function foilPixelRatio({ devicePixelRatio, touchHud = false } = {}) {
  const ratio = Number.isFinite(devicePixelRatio) && devicePixelRatio > 0 ? devicePixelRatio : 1;
  return touchHud ? Math.min(ratio, PHONE_MAX_PIXEL_RATIO) : ratio;
}
