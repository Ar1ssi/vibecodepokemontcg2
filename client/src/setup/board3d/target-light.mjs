// Looks of the board's target lights (pure, no DOM): the drop well a held card lights on a zone
// (design 046's `.highlightBox` / `board-drop-ready`, rebuilt for the three.js board) and the
// mat-pick ring round a card you may choose. Palette follows D43: your side blue, the far side red,
// gold only for "attack payable"; a picked card is green, as `.selectHighlight`.

/** Light / deep tints of each side's target light (`r, g, b`). The shared Stadium slot reads as yours. */
export const TARGET_RGB = Object.freeze({
  self: Object.freeze({ light: '120, 200, 255', deep: '36, 112, 214' }),
  opp: Object.freeze({ light: '255, 138, 118', deep: '204, 52, 40' }),
});

/** A picked card: `.selectHighlight`'s green, a brighter rim. */
export const PICKED_RGB = Object.freeze({ light: '120, 236, 150', deep: '30, 168, 82' });

/** The breathing period (ms) of a lit zone and of a card waiting to be picked. */
export const BREATH_MS = 2400;
/** One lap of the spark that runs round a card waiting to be picked (ms). */
export const SPARK_LAP_MS = 2600;

/** Zone light levels: `ready` = the Trainer board while an Item/Supporter is held; `hover` = the drop target. */
export const ZONE_LEVELS = Object.freeze(['ready', 'hover']);

export const targetRgbFor = (side) => (side === 'opp' ? TARGET_RGB.opp : TARGET_RGB.self);

export const zoneLevelOf = (level) => (level === 'ready' ? 'ready' : 'hover');

/** 0..1..0 over `periodMs`, smoothstepped so it lingers at both ends. Non-finite time → 1 (held lit). */
export function breath(nowMs, periodMs = BREATH_MS) {
  if (!Number.isFinite(nowMs) || !(periodMs > 0)) return 1;
  const phase = (((nowMs % periodMs) + periodMs) % periodMs) / periodMs;
  const k = phase < 0.5 ? phase * 2 : (1 - phase) * 2;
  return k * k * (3 - 2 * k);
}

/** A lit zone's opacity: a hover well swells gently (0.82–1), the ready board breathes deeper (0.45–0.9). */
export function zoneLightOpacity(level, nowMs) {
  const k = breath(nowMs);
  return zoneLevelOf(level) === 'ready' ? 0.45 + 0.45 * k : 0.82 + 0.18 * k;
}

/** The spark's heading round the card (degrees, clockwise from the top), one lap per SPARK_LAP_MS. */
export function sparkTurnDeg(nowMs, lapMs = SPARK_LAP_MS) {
  if (!Number.isFinite(nowMs) || !(lapMs > 0)) return 0;
  return ((((nowMs % lapMs) + lapMs) % lapMs) / lapMs) * 360;
}

/**
 * How far the pick ring's corner caps stand off the card (px): they breathe out from `min` to `max`
 * while the card waits to be picked and close in to `min` once it is picked.
 */
export function cornerGapPx(state, nowMs, { min = 3, max = 7 } = {}) {
  if (state === 'picked') return min;
  return min + (max - min) * breath(nowMs);
}

/**
 * The four corner caps of a `w` × `h` box with elliptical corners `rx` × `ry` (top-left, top-right,
 * bottom-right, bottom-left), clockwise: each runs `from` a point on one edge, round its corner's
 * quarter ellipse (`cx`, `cy`, `startRad` → `endRad`, canvas angles) and on `to` a point on the
 * next edge, reaching `arm` of the shorter side from the corner along both edges.
 */
export function cornerCaps(x, y, w, h, { rx = 0, ry = 0, arm = 0.2 } = {}) {
  if (!(w > 0) || !(h > 0)) return [];
  const rX = Math.min(Math.max(0, rx), w / 2);
  const rY = Math.min(Math.max(0, ry), h / 2);
  const reach = Math.min(w, h) * arm;
  const along = Math.max(0, reach - rX);
  const down = Math.max(0, reach - rY);
  const right = x + w;
  const bottom = y + h;
  const q = Math.PI / 2;
  return [
    { from: [x, y + rY + down], cx: x + rX, cy: y + rY, startRad: 2 * q, endRad: 3 * q, to: [x + rX + along, y] },
    { from: [right - rX - along, y], cx: right - rX, cy: y + rY, startRad: 3 * q, endRad: 4 * q, to: [right, y + rY + down] },
    { from: [right, bottom - rY - down], cx: right - rX, cy: bottom - rY, startRad: 0, endRad: q, to: [right - rX - along, bottom] },
    { from: [x + rX + along, bottom], cx: x + rX, cy: bottom - rY, startRad: q, endRad: 2 * q, to: [x, bottom - rY - down] },
  ].map((cap) => ({ ...cap, rx: rX, ry: rY }));
}
