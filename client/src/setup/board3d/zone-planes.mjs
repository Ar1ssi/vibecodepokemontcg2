// The droppable zones' flat footprints (design 074 D5), shared by the three.js scene's pick planes and the
// HTML board's hit test and drop lights (design 098). Pure: flat table px, as board-layout.mjs.

const SIDES = ['self', 'opp'];
export const PLANE_ZONES = ['active', 'bench', 'prizes', 'board', 'hand', 'deck', 'discard', 'lostZone'];

/** Bounding rect of flat rects `{ x, y, w, h }`, or null for none. */
export const unionRect = (rects) => {
  const list = (rects ?? []).filter((r) => r && Number.isFinite(r.x) && r.w > 0 && r.h > 0);
  if (list.length === 0) return null;
  const x = Math.min(...list.map((r) => r.x));
  const y = Math.min(...list.map((r) => r.y));
  return {
    x,
    y,
    w: Math.max(...list.map((r) => r.x + r.w)) - x,
    h: Math.max(...list.map((r) => r.y + r.h)) - y,
  };
};

/**
 * The flat footprint of each droppable zone (design 074 D5): the zone rect, the union of its
 * slots (bench, prizes), the hand strip's card band, and the shared Stadium slot (side null).
 */
export function zonePlaneRects(layout) {
  const out = [];
  if (!layout) return out;
  for (const side of SIDES) {
    const zones = layout[side];
    if (!zones) continue;
    for (const zone of PLANE_ZONES) {
      let rect = null;
      if (zone === 'hand') {
        const cardH = zones.cardBox?.hand?.h ?? 0;
        const width = zones.hand?.width ?? 0;
        const base = zones.hand?.baselineY;
        if (cardH > 0 && width > 0 && Number.isFinite(base)) {
          rect = { x: -width / 2, y: side === 'opp' ? base - cardH : base, w: width, h: cardH };
        }
      } else {
        rect = Array.isArray(zones[zone]) ? unionRect(zones[zone]) : unionRect([zones[zone]]);
      }
      if (rect) out.push({ side, zone, rect });
    }
  }
  const stadium = unionRect([layout.stadium]);
  if (stadium) out.push({ side: null, zone: 'stadium', rect: stadium });
  return out;
}
