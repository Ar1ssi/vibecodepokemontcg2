// How large the 3D board keeps a texture. A phone draws a card 40-90 px wide yet held every card image at full
// size with mipmaps (up to 734x1024, ~4 MB each) and preloads both decks; with the mat, foil and FX that ran
// iOS out of GPU memory, which drops the WebGL context (the cards vanished) or reloads the tab.

/** Phone HUD: portrait art (cards, sleeves, tokens) keeps at most this many px on its long side. */
export const PHONE_PORTRAIT_TEXTURE_PX = 512;
/** Phone HUD: landscape art (playmats, boards) keeps at most this many px on its long side. */
export const PHONE_LANDSCAPE_TEXTURE_PX = 2048;

/**
 * The size to downscale a texture image to, or null to keep it as decoded.
 * @param {{ width: number, height: number, touchHud?: boolean }} image
 * @returns {{ width: number, height: number } | null}
 */
export function cappedTextureSize({ width, height, touchHud = false } = {}) {
  if (!touchHud || !(width > 0 && height > 0)) return null;
  const cap = height > width ? PHONE_PORTRAIT_TEXTURE_PX : PHONE_LANDSCAPE_TEXTURE_PX;
  const longSide = Math.max(width, height);
  if (longSide <= cap) return null;
  const scale = cap / longSide;
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}
