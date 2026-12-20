// Where the deck, discard and Lost Zone piles, the prize slots and the Stadium sit on the flat
// table (design 074 §D3 "Piles", "Stadium"). Pure: pile-mesh.js and card-mesh.js draw them, in
// the same flat table px as card-poses.mjs (x right, y up the table, z off the cloth).
import { CARD_UNITS, cardScaleFor } from './card-geometry.mjs';

export const PILE_ZONES = ['deck', 'discard', 'lostZone'];

/** The printed Prize grid (board-layout.mjs `prizeSlots`): three rows of two slots. */
const PRIZE_PRINTED_ROWS = 3;
const PRIZE_PRINTED_SLOTS = PRIZE_PRINTED_ROWS * 2;

const centreOf = (rect) => ({ x: rect.x + rect.w / 2, y: rect.y + rect.h / 2 });

const seatYaw = (side) => (side === 'opp' ? 180 : 0);

/**
 * Centre and card width of a pile on `side` (the zone rect's centre; the far seat turned 180°
 * like its cards).
 * @param {'self'|'opp'} side
 * @param {'deck'|'discard'|'lostZone'} zone
 * @param {ReturnType<typeof import('./board-layout.mjs').flatLayout>|null} layout
 * @returns {{ x:number, y:number, yawDeg:number, widthPx:number }|null} null for an unknown side or zone
 */
export function pilePose(side, zone, layout) {
  if (!PILE_ZONES.includes(zone)) return null;
  const seat = layout?.[side];
  const rect = seat?.[zone];
  if (!rect) return null;
  return { ...centreOf(rect), yawDeg: seatYaw(side), widthPx: seat.cardBox[zone].w };
}

/**
 * Height of `layers` stacked cards drawn at `scale` (card-geometry.mjs `cardScaleFor`).
 * @param {number} layers
 * @param {number} scale flat px per card unit
 * @returns {number} 0 for no layers or an invalid input
 */
export function pileThicknessPx(layers, scale) {
  if (!Number.isFinite(layers) || layers <= 0) return 0;
  if (!Number.isFinite(scale) || scale <= 0) return 0;
  return Math.floor(layers) * CARD_UNITS.t * scale;
}

/**
 * The rect of Prize slot `index` in a grid of `rows` rows. Up to the printed three rows it is the
 * printed slot. More rows (a side holding past six Prizes) share the printed grid's box: the rows
 * are spaced evenly from the first printed row to the last, each overlapping the one before.
 */
function prizeSlotRect(slots, index, rows) {
  if (rows <= PRIZE_PRINTED_ROWS) return slots[index];
  const column = index % 2;
  const first = slots[column];
  const last = slots[column + 2 * (PRIZE_PRINTED_ROWS - 1)];
  const along = Math.floor(index / 2) / (rows - 1);
  return { ...first, y: first.y + (last.y - first.y) * along };
}

/**
 * Prize slot `index` (DOM order, two to a row) of `side`: the slot rect's centre (`object-fit:
 * contain` centres the card), the prize card width, and a height that stacks the overlapping
 * slots in the stylesheet's paint order one card thickness apart: the back column (slots 0, 2,
 * 4, z-index 1) under the front column (1, 3, 5, z-index 2), and within a column the DOM-later
 * row on top. The reverse of board-layout's PRIZE_HIT_ORDER.
 *
 * `count` is how many Prize cards the side holds. Past the printed six (Nihilego-GX Symbiont-GX,
 * Xurkitree-GX Lighting-GX add Prize cards, up to 8) the grid gains a row per two cards and its
 * rows close up inside the same box, so no profile's table edge is crossed.
 * @param {number} [count] Prize cards on the side; the printed six when omitted
 * @returns {{ x:number, y:number, z:number, yawDeg:number, widthPx:number }|null} null for a slot past `count`'s grid
 */
export function prizeSlotPose(side, index, layout, count = PRIZE_PRINTED_SLOTS) {
  const seat = layout?.[side];
  if (!Number.isInteger(index) || index < 0 || !seat?.prizes?.length) return null;
  const rows = Math.max(PRIZE_PRINTED_ROWS, Math.ceil(Number(count) / 2) || 0);
  const row = Math.floor(index / 2);
  const rect = row < rows ? prizeSlotRect(seat.prizes, index, rows) : null;
  if (!rect) return null;
  const widthPx = seat.cardBox.prizes.w;
  const drawRank = (index % 2) * rows + row;
  return {
    ...centreOf(rect),
    z: pileThicknessPx(drawRank, cardScaleFor(widthPx)),
    yawDeg: seatYaw(side),
    widthPx,
  };
}

/**
 * The Stadium card at the layout's stadium rect, upright for whoever played it
 * (stadium-facing.mjs): yaw 0 when `facing === 'self'`, 180 when `'opp'`. `stadium.facing` is already
 * relative to the near player (board-model.mjs `stadiumOf`), so the pose needs no seat of its own.
 * @param {import('./board-model.mjs').StadiumPlacement|null} stadium
 * @param {ReturnType<typeof import('./board-layout.mjs').flatLayout>|null} layout
 * @returns {{ x:number, y:number, z:number, yawDeg:number, widthPx:number }|null}
 */
export function stadiumPose(stadium, layout) {
  const rect = layout?.stadium;
  if (!stadium || !rect) return null;
  return {
    ...centreOf(rect),
    z: 0,
    yawDeg: stadium.facing === 'opp' ? 180 : 0,
    widthPx: rect.w,
  };
}
