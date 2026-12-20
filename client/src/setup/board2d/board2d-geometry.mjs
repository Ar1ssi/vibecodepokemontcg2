// Design 098: the HTML board's geometry. The three.js board's flat table (board-layout.mjs, card-poses.mjs,
// pile-poses.mjs) seen from straight above, one flat px to one CSS px: the seam sits on the screen's centre
// line and the board column's centre is x = 0, so the near hand strip's edge lands on the screen's bottom edge
// (landscape: half.h is half the screen; portrait: portraitLayout is laid out for exactly this view).
// Pure and DOM-free so it runs under `node --test`.
import { CARD_UNITS } from '../board3d/card-geometry.mjs';
import { pilePose } from '../board3d/pile-poses.mjs';
import { halvesFromSpec, matBoxRect, tableBounds } from '../board3d/table-uv.mjs';
import { zonePlaneRects } from '../board3d/zone-planes.mjs';

export const CARD_HEIGHT_PER_WIDTH = CARD_UNITS.h / CARD_UNITS.w;
const DEG = Math.PI / 180;

const finite = (value) => Number.isFinite(value);
const positive = (value) => Number.isFinite(value) && value > 0;

/**
 * Where the flat table sits on screen: `(cx, cy)` is the client point of the seam's centre `(0, depth)`.
 * @param {{ layout: { depth: number }|null, viewport: { w: number, h: number },
 *   column?: { left: number, top?: number, width: number }|null }} input `column` = the board's share of the
 *   viewport (all of it on a phone); absent = the whole viewport
 * @returns {{ cx: number, cy: number, depth: number }|null} null without a layout or a real viewport
 */
export function screenFrame({ layout, viewport, column = null } = {}) {
  if (!layout || !positive(layout.depth) || !positive(viewport?.w) || !positive(viewport?.h)) return null;
  const left = finite(column?.left) ? column.left : 0;
  const width = positive(column?.width) ? column.width : viewport.w;
  const top = finite(column?.top) ? column.top : 0;
  return { cx: left + width / 2, cy: top + viewport.h / 2, depth: layout.depth };
}

/** The client point of flat table point `(x, y)` (y up the table). */
export function toScreen(frame, x, y) {
  return { x: frame.cx + x, y: frame.cy + frame.depth - y };
}

/** A flat rect `{ x, y, w, h }` (y = its near edge) as a client rect. */
export function flatRectToScreen(frame, rect) {
  const corner = toScreen(frame, rect.x, rect.y + rect.h);
  return { left: corner.x, top: corner.y, width: rect.w, height: rect.h };
}

/**
 * A card pose's box on screen: centre, unrotated size and clockwise turn.
 * @param {{ cx: number, cy: number, depth: number }} frame
 * @param {{ x: number, y: number, yawDeg?: number, widthPx: number }} pose card-poses.mjs CardPose
 * @returns {{ cx: number, cy: number, w: number, h: number, yawDeg: number }|null}
 */
export function cardBox(frame, pose) {
  if (!frame || !pose || !finite(pose.x) || !finite(pose.y) || !positive(pose.widthPx)) return null;
  const centre = toScreen(frame, pose.x, pose.y);
  return {
    cx: centre.x,
    cy: centre.y,
    w: pose.widthPx,
    h: pose.widthPx * CARD_HEIGHT_PER_WIDTH,
    yawDeg: finite(pose.yawDeg) ? pose.yawDeg : 0,
  };
}

/** The client rect a turned box covers (its axis-aligned bounds). */
export function boxBounds(box) {
  const rad = box.yawDeg * DEG;
  const cos = Math.abs(Math.cos(rad));
  const sin = Math.abs(Math.sin(rad));
  const halfW = (box.w * cos + box.h * sin) / 2;
  const halfH = (box.w * sin + box.h * cos) / 2;
  return { left: box.cx - halfW, top: box.cy - halfH, width: 2 * halfW, height: 2 * halfH };
}

/** True when client point `(x, y)` is on the turned box. */
export function pointInBox(box, x, y) {
  if (!box || !finite(x) || !finite(y)) return false;
  const rad = box.yawDeg * DEG;
  const dx = x - box.cx;
  const dy = y - box.cy;
  // Undo the clockwise turn (screen y points down).
  const localX = dx * Math.cos(rad) + dy * Math.sin(rad);
  const localY = -dx * Math.sin(rad) + dy * Math.cos(rad);
  return Math.abs(localX) <= box.w / 2 && Math.abs(localY) <= box.h / 2;
}

/**
 * The client point of a card-local point: `u` across the card (-0.5 left … 0.5 right), `v` up it (-0.5 … 0.5),
 * the card turned with its box.
 */
export function boxPoint(box, u, v) {
  const rad = box.yawDeg * DEG;
  const dx = u * box.w;
  const dy = -v * box.h;
  return {
    x: box.cx + dx * Math.cos(rad) - dy * Math.sin(rad),
    y: box.cy + dx * Math.sin(rad) + dy * Math.cos(rad),
  };
}

/** A deck / discard / Lost Zone pile's card footprint on screen (pile-poses.mjs pilePose), or null. */
export function pileBox(frame, side, zone, layout) {
  const pose = pilePose(side, zone, layout);
  return pose ? cardBox(frame, pose) : null;
}

/** Each droppable zone's footprint on screen, keyed `<side>:<zone>` (`shared:stadium`), as zoneRects reports them. */
export function zonePlanesOnScreen(frame, layout) {
  if (!frame) return [];
  return zonePlaneRects(layout).map(({ side, zone, rect }) => ({
    key: `${side ?? 'shared'}:${zone}`,
    side,
    zone,
    rect: flatRectToScreen(frame, rect),
  }));
}

/**
 * Paint order of the drawn cards, bottom first: the field (in-play cards, prizes, pile tops, the Stadium) under
 * both hands, each by height off the cloth (a stack's cards and the overlapping prize slots are poses' `z`
 * apart), ties in model order.
 * @param {{ id: number, zone: string, z: number }[]} entries
 * @returns {number[]} ids, bottom first
 */
export function paintOrder(entries) {
  const layer = (zone) => (zone === 'hand' ? 1 : 0);
  return (Array.isArray(entries) ? entries : [])
    .map((entry, order) => ({ ...entry, order }))
    .sort((a, b) => layer(a.zone) - layer(b.zone) || (a.z || 0) - (b.z || 0) || a.order - b.order)
    .map((entry) => entry.id);
}

/**
 * Each mat half as the HTML board draws it (table-mesh.js fitHalf, without the WebGL): the half's flat plane,
 * its turn (the far half and a flipped full-size mat face the other way), and the mat box inside it in plane
 * fractions from the bottom-left; the art fills the box with the profile's fit (a CSS background-size), the
 * zone overlay fills the box.
 * @param {object|null} layout a flatLayout / portraitLayout result
 * @param {object|null} spec apply-mat-layout.js currentMatSpec()
 * @returns {{ key: 'self'|'opp', plane: { x: number, y: number, w: number, h: number }, rotateDeg: 0|180,
 *   box: { x0: number, y0: number, x1: number, y1: number }, src: string|null, fit: string,
 *   overlaySrc: string|null }[]}
 */
export function matHalves(layout, spec) {
  const bounds = tableBounds(layout);
  if (!(bounds.w > 0 && bounds.h > 0)) return [];
  const mat = halvesFromSpec(spec);
  const twoPlayer = mat.mode === 'two-player';
  const depth = bounds.h / 2;
  const planes = twoPlayer
    ? [{ key: 'self', plane: bounds, rotateDeg: mat.flip ? 180 : 0 }]
    : [
        { key: 'self', plane: { x: bounds.x, y: 0, w: bounds.w, h: depth }, rotateDeg: 0 },
        { key: 'opp', plane: { x: bounds.x, y: depth, w: bounds.w, h: depth }, rotateDeg: 180 },
      ];
  return planes.map(({ key, plane, rotateDeg }) => {
    const desc = mat[key];
    const imageAspect = positive(desc.imageAspect) ? desc.imageAspect : null;
    // A one-player contain mat's box follows its art (mat-layouts.mjs withImageAspect).
    const followsArt = !twoPlayer && desc.fit === 'contain' && imageAspect !== null;
    const box = matBoxRect({
      boxAspect: followsArt ? imageAspect : desc.boxAspect,
      planeAspect: plane.w / plane.h,
      scale: mat.scale,
    });
    return { key, plane, rotateDeg, box, src: desc.src, fit: desc.fit, overlaySrc: desc.overlaySrc };
  });
}

/** board-scene.js FOIL_ROLES: the stack cards that can be its visible card. */
const TOKEN_HOST_ROLES = new Set(['root', 'stage']);

/**
 * The Energy tokens a card shows (board-scene.js tokensOf): those attached to its stack, on the stack's visible
 * card only (a root or Stage with no offset), in apply-view's paint order.
 * @param {object|null} model a BoardModel
 * @param {object|null|undefined} card a Placement
 * @returns {{ src: string, double: boolean, zIndex: number }[]}
 */
export function energyTokensOf(model, card) {
  if (!card || !TOKEN_HOST_ROLES.has(card.role)) return [];
  const [right, up] = card.stackOffset ?? [0, 0];
  if (right !== 0 || up !== 0) return [];
  const rootId = card.host ?? card.instanceId;
  return (model?.placements ?? [])
    .filter((p) => p.role === 'energy' && p.energyToken?.src && p.host === rootId && p.side === card.side)
    .map((p) => p.energyToken)
    .sort((a, b) => (a.zIndex ?? 0) - (b.zIndex ?? 0));
}

const POKEMONTCG_HIRES = /^(https:\/\/images\.pokemontcg\.io\/.+)_hires\.png$/;
const HIGH_FILE = /\/high\.(webp|png|jpg)$/;

/**
 * The small print of a card image where its host has one (pokemontcg.io `N.png`, TCGdex and the custom sets'
 * `low.*`): a phone board card is 40–90 CSS px wide, and every full-size image decodes to megabytes of memory.
 * Any other source is returned as is; the caller falls back to the original when the small one fails.
 * @param {string|null|undefined} src
 * @returns {string|null}
 */
export function smallCardSrc(src) {
  if (typeof src !== 'string' || src === '') return null;
  const hires = POKEMONTCG_HIRES.exec(src);
  if (hires) return `${hires[1]}.png`;
  if (HIGH_FILE.test(src)) return src.replace(HIGH_FILE, '/low.$1');
  return src;
}
