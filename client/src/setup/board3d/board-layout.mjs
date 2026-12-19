// Line citations of self-containers.css, table-tilt.mjs and apply-table-tilt.js name the retired
// iframe board (deleted in design 074 G3) as the source of these constants; the numbers stay.
/**
 * Zone geometry for the three.js board (design 074 §D2), in FLAT TABLE px.
 *
 * Reproduces what `layoutToCssVars` (mat-layouts.mjs) plus the container
 * stylesheet place on screen today, before the tilt, so the 3D scene puts
 * every card where the iframe board does.
 *
 * Frame: origin at the `table-tilt.mjs` pivot, the centre of the near
 * PLAYFIELD's bottom edge; x to the right, y up the table. The playfield is
 * the iframe minus its cropped hand strip (`#playfield` height
 * `calc(100vh - var(--hand-crop-height))`, self-containers.css:413), so with
 * `half` the iframe box the seam sits at `depth = half.h * (1 - HAND_CROP_FRAC)`
 * (`battleMatBox().depth`) and the far edge at `2 * depth`. The hand strip
 * lies below the pivot (y < 0).
 *
 * Every zone is `position: fixed` inside `#playfield`, whose transform makes
 * it the containing block: `%` resolve against the playfield (W = half.w,
 * D = depth), `vw`/`vh` against the iframe (half.w / half.h). `#playfield`'s
 * `zoom: 2` is undone by the tilt's `scale(0.5)` (table-tilt.mjs OVERSAMPLE),
 * so flat px equal the specified CSS lengths.
 *
 * Pure and DOM-free so it runs under `node --test`.
 */

import { getMatLayout } from '../sizing/mat-layouts.mjs';
import { PORTRAIT_CLASS, TOUCH_HUD_CLASS } from '../sizing/touch-hud.mjs';

/** `--hand-crop-height: 16vh` (self-containers.css:43): the hand strip's share of the iframe. */
export const HAND_CROP_FRAC = 0.16;
/** Iframe box as a share of the viewport: `.self`/`.opp` are 75.5% × 50% (index.css:186-202). */
export const IFRAME_WIDTH_FRAC = 0.755;
export const IFRAME_HEIGHT_FRAC = 0.5;
/** `--card-aspect` default (holo/base.css:90): in-play cards, prizes and the Stadium. */
export const PLAY_CARD_ASPECT = 0.718;
/** `--deck-card-aspect` (self-containers.css:67): deck stack layers and pile covers. */
export const PILE_CARD_ASPECT = 0.716;
/** `#board { padding: 5px }` with the default content-box sizing (self-containers.css:815). */
const BOARD_PADDING_PX = 5;
/** `#prizes` columns `13.67% 72.66% 13.67%` (self-containers.css:616). */
const PRIZE_EDGE_TRACK = 0.1367;
/** `#prizes > :nth-child(2n+1) { transform: translateY(6.75%) }` (self-containers.css:647-651). */
const PRIZE_BACK_DROP = 0.0675;
const PRIZE_ROWS = 3;
const PRIZE_SLOTS = 6;
const BENCH_COLUMNS = 5;

/** Body classes that widen `.self`/`.opp` to the full viewport (index.css:43-50, 3776-3797); `touch-hud`: the
 * phone battle screen, whose menu is a drawer over the board (design 097 D1). */
export const FULL_WIDTH_CLASSES = ['side-menu-collapsed', 'sidebox-hidden', TOUCH_HUD_CLASS];

/**
 * Design 097 D6: TCG Live's flat landscape hand (FlatHandLayoutAsset), as shares of `half.h` (half the screen
 * height): card 22.7% of the height tall, 1.2% apart, 3.47% of the width kept clear, the card's centre 1% of the
 * height above the bottom edge.
 */
export const LANDSCAPE_HAND = Object.freeze({ cardH: 0.454, gap: 0.024, margin: 0.0694, centreRise: 0.02 });
/**
 * Design 097 D7: a portrait phone's hand, as shares of the screen width (TCG Live's portrait canvases match
 * width): six cards across before they overlap, 70% of each card showing above the bottom edge.
 */
export const PORTRAIT_HAND = Object.freeze({ cardW: 1 / 6, gapOfCard: 0.074, margin: 0.035, crop: 0.3 });
/** Design 097 D7: the portrait table takes at most this share of the height (both fields and hand strips), leaving the rest to the hands and HUD. */
export const PORTRAIT_TABLE_MAX_SHARE = 0.6;

/** The board's share of the viewport width: all of it while the side menu is collapsed or hidden. */
export function boardWidthFrac(classList) {
  return FULL_WIDTH_CLASSES.some((name) => classList?.contains?.(name)) ? 1 : IFRAME_WIDTH_FRAC;
}

/** Design 097: which phone layout the body classes ask for — 'landscape', 'portrait', or null on desktop. */
export function hudLayoutFor(classList) {
  if (!classList?.contains?.(TOUCH_HUD_CLASS)) return null;
  return classList.contains(PORTRAIT_CLASS) ? 'portrait' : 'landscape';
}

/** `.self`/`.opp` iframe box for a viewport (index.css:186-202). */
export function halfFromViewport(viewport, widthFrac = IFRAME_WIDTH_FRAC) {
  return {
    w: viewport.w * widthFrac,
    h: viewport.h * IFRAME_HEIGHT_FRAC,
  };
}

/** Near playfield height: the seam's distance from the pivot. */
export function depthOf(half) {
  return half.h * (1 - HAND_CROP_FRAC);
}

/**
 * One CSS length in px. `units.pct` is px per 1%; `vw`/`vh` px per unit.
 * Unitless numbers are px.
 */
function lengthPx(value, units) {
  if (value === undefined || value === null) return 0;
  if (typeof value === 'number') return value;
  const text = String(value).trim();
  const num = Number.parseFloat(text);
  if (!Number.isFinite(num)) return 0;
  if (text.endsWith('%')) return num * units.pct;
  if (text.endsWith('vw')) return num * units.vw;
  if (text.endsWith('vh')) return num * units.vh;
  return num;
}

const isPercent = (value) => typeof value === 'string' && value.trim().endsWith('%');

/**
 * The mat box `layoutToCssVars` describes for an aspect-locked profile
 * (`--mat-height`, `--mat-width`, `--mat-offset-x/y`), or null when the
 * profile has no aspect and its zones use the raw percentages.
 */
function matBox(profile, { containerW, halfHeight, scale }) {
  const aspect = Number(profile.aspectRatio);
  if (!profile.aspectRatio || !Number.isFinite(aspect) || aspect <= 0) return null;
  const height = halfHeight * scale;
  const widthIn = (context) => Math.min(context, height * aspect);
  const width = widthIn(containerW);
  return {
    height,
    width,
    widthIn,
    offsetX: Math.max(0, (containerW - width) / 2),
    offsetY: Math.max(0, (halfHeight - height) / 2),
  };
}

/**
 * Resolves one zone of a profile into a playfield box `{ left, bottom, width,
 * height }` (px from the playfield's left and bottom edges), mirroring the
 * scaleLeft/scaleRight/scaleBottom/scaleH/scaleV helpers of `layoutToCssVars`.
 */
function zoneBox(zone, frame) {
  const { W, D, units, mat } = frame;
  const horizontal = { ...units, pct: W / 100 };
  const vertical = { ...units, pct: D / 100 };
  const across = (value, edge) =>
    mat && isPercent(value)
      ? (edge ? mat.offsetX : 0) + (mat.width * Number.parseFloat(value)) / 100
      : lengthPx(value, horizontal);
  const up = (value, edge) =>
    mat && isPercent(value)
      ? (edge ? mat.offsetY : 0) + (mat.height * Number.parseFloat(value)) / 100
      : lengthPx(value, vertical);
  const width = across(zone.width, false);
  const left = zone.left !== undefined ? across(zone.left, true) : W - across(zone.right, true) - width;
  return { left, bottom: up(zone.bottom, true), width, height: up(zone.height, false) };
}

/**
 * The Trainer board's left edge (flat px) that leaves even gaps between the Active card's right edge
 * and the deck's top card's left edge (both centred in their zones), or `fallbackX` when the board is
 * wider than the space between them.
 */
export function boardXBetween(active, deck, boardW, fallbackX) {
  const activeRight = active.x + active.w / 2 + (active.h * PLAY_CARD_ASPECT) / 2;
  const deckCardW = containCard(deck, PILE_CARD_ASPECT).w;
  const deckLeft = deck.x + (deck.w - deckCardW) / 2;
  const gap = (deckLeft - activeRight - boardW) / 2;
  return gap >= 0 ? activeRight + gap : fallbackX;
}

/** Playfield box → flat rect (x from the pivot, y up from the pivot). */
const toFlat = (box, W) => ({ x: box.left - W / 2, y: box.bottom, w: box.width, h: box.height });

/** `object-fit: contain` / `min(100cqw, 100cqh * aspect)` card inside a box. */
const containCard = (box, aspect) => ({
  w: Math.min(box.w, box.h * aspect),
  h: Math.min(box.h, box.w / aspect),
});

/**
 * Bench slots: `grid-template-columns: repeat(5, 1fr)` with `gap: var(--bench-gap)`
 * (self-containers.css:575-588). A `%` gap resolves against the bench's own
 * width; an aspect profile's gap is `calc(var(--mat-width) * k)`, and that
 * `--mat-width`'s `100%` also resolves against the bench.
 */
function benchGeometry(zone, benchRect, frame) {
  const gapValue = zone.gap;
  let gap;
  if (frame.mat && isPercent(gapValue)) {
    gap = (frame.mat.widthIn(benchRect.w) * Number.parseFloat(gapValue)) / 100;
  } else {
    gap = lengthPx(gapValue, { ...frame.units, pct: benchRect.w / 100 });
  }
  const columnW = (benchRect.w - (BENCH_COLUMNS - 1) * gap) / BENCH_COLUMNS;
  return { gap, columnW, pitch: columnW + gap };
}

const benchSlotAt = (benchRect, geometry, index) => ({
  x: benchRect.x + index * geometry.pitch,
  y: benchRect.y,
  w: geometry.columnW,
  h: benchRect.h,
});

/**
 * Prize slots in DOM order (self-containers.css:607-672): three rows of two
 * overlapping cards. Odd children (slots 0, 2, 4) span the first two column
 * tracks and drop 6.75% of their height; even children (1, 3, 5) span the
 * last two and sit on top. Every profile has `columns: 2`, and the stylesheet
 * never reads `--prizes-columns`, so the grid is always two across.
 */
function prizeSlots(prizesRect) {
  const rowH = prizesRect.h / PRIZE_ROWS;
  const slotW = prizesRect.w * (1 - PRIZE_EDGE_TRACK);
  const slots = [];
  for (let index = 0; index < PRIZE_SLOTS; index++) {
    const row = Math.floor(index / 2);
    const isBack = index % 2 === 0;
    const top = prizesRect.y + prizesRect.h - row * rowH;
    slots.push({
      x: prizesRect.x + (isBack ? 0 : prizesRect.w * PRIZE_EDGE_TRACK),
      y: top - rowH - (isBack ? rowH * PRIZE_BACK_DROP : 0),
      w: slotW,
      h: rowH,
    });
  }
  return slots;
}

/**
 * The Stadium lives on the parent page (`#stadium`, index.css:384-401),
 * fixed to the viewport: `vh`/`%` resolve against the viewport, an aspect
 * profile's mat box against the parent's `--mat-half-height: 50vh` and
 * `--mat-container-width` (index.css:32-37), which is the iframe width.
 * `stadiumTilt` puts it in the mat's plane about the same pivot, so its flat
 * y is its `bottom` minus the near hand strip.
 */
function stadiumRect(zone, { half, viewport, scale, profile }) {
  if (!zone) return null;
  const halfHeight = viewport.h * IFRAME_HEIGHT_FRAC;
  const mat = matBox(profile, { containerW: half.w, halfHeight, scale });
  const units = { vw: viewport.w / 100, vh: viewport.h / 100 };
  const box = zoneBox(
    { bottom: zone.bottom, left: zone.left, height: zone.height, width: 0 },
    { W: viewport.w, D: viewport.h, units, mat }
  );
  const cropPx = half.h * HAND_CROP_FRAC;
  return {
    x: box.left - half.w / 2,
    y: box.bottom - cropPx,
    w: box.height * PLAY_CARD_ASPECT,
    h: box.height,
  };
}

/** Clear table px the off-mat Lost Zone keeps from the mat, the table's edge and the seam. */
const LOST_ZONE_BAND_MARGIN_PX = 10;
/** Room each pile leaves at the seam for its count label (pile card heights): both labels sit there. */
const LOST_ZONE_LABEL_ROOM = 0.2;

/**
 * The Lost Zone off the mat, in the table band right of an aspect profile's mat box, against the
 * seam (where the Lost Zone panel sits): a pile the size of the discard's card, centred across the
 * band. The deck box resting in the same band moves down off it (deck-box-math restPose `clear`).
 * Null when the profile has no mat box or the band can't hold the pile with its margins.
 */
function offMatLostZone(mat, discard, W, depth) {
  if (!mat) return null;
  const card = containCard(discard, PILE_CARD_ASPECT);
  const inner = mat.offsetX + mat.width - W / 2;
  const band = W / 2 - inner;
  if (!(band >= card.w + 2 * LOST_ZONE_BAND_MARGIN_PX)) return null;
  const seamGap = LOST_ZONE_BAND_MARGIN_PX + LOST_ZONE_LABEL_ROOM * card.h;
  return { x: inner + (band - card.w) / 2, y: depth - seamGap - card.h, w: card.w, h: card.h };
}

/**
 * The opponent's off-mat Lost Zone: the same band on the viewer's right (the left band holds their
 * deck box), just across the seam.
 */
const oppOffMatLostZone = (rect, depth) => ({ ...rect, y: 2 * depth - (rect.y + rect.h) });

/** 180° rotation about the seam centre `(0, depth)`, kept as a positive-size rect. */
function mirrorRect(rect, depth) {
  return { x: -(rect.x + rect.w), y: 2 * depth - (rect.y + rect.h), w: rect.w, h: rect.h };
}

function mirrorSide(side, depth) {
  return {
    active: mirrorRect(side.active, depth),
    bench: side.bench.map((rect) => mirrorRect(rect, depth)),
    prizes: side.prizes.map((rect) => mirrorRect(rect, depth)),
    deck: mirrorRect(side.deck, depth),
    discard: mirrorRect(side.discard, depth),
    lostZone: mirrorRect(side.lostZone, depth),
    ...(side.lostZoneSlot ? { lostZoneSlot: mirrorRect(side.lostZoneSlot, depth) } : {}),
    board: mirrorRect(side.board, depth),
    hand: {
      ...side.hand,
      baselineY: 2 * depth - side.hand.baselineY,
      edgeY: 2 * depth - side.hand.edgeY,
    },
    cardBox: side.cardBox,
    benchPitch: side.benchPitch,
  };
}

/** The flat landscape hand strip (design 097 D6): the screen edge stays where the field's hand strip ends. */
function landscapeHand(half, cropPx, W) {
  const cardH = LANDSCAPE_HAND.cardH * half.h;
  const crop = 0.5 - (LANDSCAPE_HAND.centreRise * half.h) / cardH;
  const edgeY = -cropPx;
  return {
    cardH,
    strip: {
      baselineY: edgeY - crop * cardH,
      edgeY,
      width: W,
      style: 'flat',
      gap: LANDSCAPE_HAND.gap * half.h,
      margin: LANDSCAPE_HAND.margin * half.h,
    },
  };
}

/** A real screen size: both sides finite and positive. */
const isScreen = (viewport) =>
  Number.isFinite(viewport?.w) && Number.isFinite(viewport?.h) && viewport.w > 0 && viewport.h > 0;

/** Left and right edges of everything a seat draws on the table: zone rects, in-play cards, the Stadium. */
export function zoneExtentX(layout) {
  const side = layout?.self;
  if (!side) return { min: 0, max: 0 };
  const spans = [];
  const rect = (r) => r && spans.push([r.x, r.x + r.w]);
  const card = (r, w) => r && spans.push([r.x + r.w / 2 - w / 2, r.x + r.w / 2 + w / 2]);
  card(side.active, side.cardBox.active.w);
  for (const slot of side.bench) card(slot, side.cardBox.bench.w);
  for (const slot of side.prizes) rect(slot);
  [side.deck, side.discard, side.lostZone, side.board].forEach(rect);
  rect(layout.stadium);
  if (spans.length === 0) return { min: 0, max: 0 };
  return { min: Math.min(...spans.map(([a]) => a)), max: Math.max(...spans.map(([, b]) => b)) };
}

/**
 * Design 097 D7: the table a portrait phone lays out — a landscape board as wide as the screen, made as tall as
 * it can be while nothing runs past the screen's edges, no Bench card overlaps its neighbour, and the table
 * (`2 * half.h`) stays within `PORTRAIT_TABLE_MAX_SHARE` of the height. Zones sit by share of the width (or of an
 * aspect-locked mat) but cards size by the height, so the fit is searched, not computed. `viewport` is the real
 * (portrait) screen.
 * @returns {{ w: number, h: number }} the virtual half to pass to `flatLayout`
 */
export function portraitHalf(profile, viewport, { matScale = 1 } = {}) {
  if (!isScreen(viewport)) return { w: 0, h: 0 };
  const W = viewport.w;
  const fits = (h) => {
    const layout = flatLayout(profile, { w: W, h }, { viewport: { w: W, h: 2 * h }, matScale });
    const { min, max } = zoneExtentX(layout);
    return max - min <= W && layout.self.cardBox.bench.w <= layout.self.benchPitch;
  };
  let lo = 1;
  let hi = Math.max(lo, (PORTRAIT_TABLE_MAX_SHARE * viewport.h) / 2);
  if (fits(hi)) return { w: W, h: hi };
  for (let i = 0; i < 24; i += 1) {
    const mid = (lo + hi) / 2;
    if (fits(mid)) lo = mid;
    else hi = mid;
  }
  return { w: W, h: lo };
}

/**
 * Design 097 D7: the whole portrait layout. The table is `portraitHalf`'s landscape board; the camera
 * (`cameraPortrait`) images it 1:1 centred on the seam, so the screen's bottom edge is `depth - viewport.h / 2`
 * in table px. The near hand is TCG Live's flat row on that edge, sized by the width (`PORTRAIT_HAND`); the far
 * hand mirrors it onto the top edge.
 * @param {object} [profile] a mat-layouts profile (default `sim`)
 * @param {{ w: number, h: number }} viewport the portrait screen in CSS px
 * @param {{ matScale?: number }} [options]
 */
export function portraitLayout(profile, viewport, { matScale = 1 } = {}) {
  const screen = isScreen(viewport) ? viewport : { w: 0, h: 0 };
  const half = portraitHalf(profile, screen, { matScale });
  const base = flatLayout(profile, half, { viewport: { w: half.w, h: 2 * half.h }, matScale });
  const cardW = PORTRAIT_HAND.cardW * screen.w;
  const cardH = cardW / PLAY_CARD_ASPECT;
  const edgeY = base.depth - screen.h / 2;
  const hand = {
    baselineY: edgeY - PORTRAIT_HAND.crop * cardH,
    edgeY,
    width: screen.w,
    style: 'flat',
    gap: PORTRAIT_HAND.gapOfCard * cardW,
    margin: PORTRAIT_HAND.margin * screen.w,
  };
  const withHand = (side, sideHand) => ({ ...side, hand: sideHand, cardBox: { ...side.cardBox, hand: { w: cardW, h: cardH } } });
  return {
    ...base,
    self: withHand(base.self, hand),
    opp: withHand(base.opp, {
      ...hand,
      baselineY: 2 * base.depth - hand.baselineY,
      edgeY: 2 * base.depth - hand.edgeY,
    }),
  };
}

/**
 * Zone rects for both seats in flat table px. Rects are `{ x, y, w, h }` with
 * `(x, y)` the corner nearest the origin's (-x, -y) side: left edge and the
 * edge nearest the near table edge.
 *
 * The Lost Zone leaves the mat for the table band on the viewer's right, both seats' piles against
 * the seam, when an aspect profile's mat box leaves room there (offMatLostZone); otherwise it keeps
 * its profile zone. Off the mat, each seat also carries `lostZoneSlot` (and `cardBox.lostZoneSlot`):
 * the mat's own slot, now empty, which the Stadium scenery still keeps clear.
 *
 * Card boxes (the card image inside each zone):
 * - active: `#active div { height: 100% }` + `.play-container img { height: 100%;
 *   width: auto }` (self-containers.css:592-606, :861-870): zone height, width by
 *   aspect, centred, bottom-aligned.
 * - bench: the same rule inside a grid cell (`#bench div { height: 100% }`, :589).
 * - prizes: `object-fit: contain` in the slot (:620-629).
 * - deck/discard/lostZone: `min(100cqw, 100cqh * aspect)` (#deckStack layers,
 *   :754-755) and `max-width/max-height: 100%` covers (:695-701, :722-729,
 *   :794-801), top-aligned and centred. `pile` is the deck's.
 * - hand: `#hand` sits `--hand-crop-height` below the iframe bottom and is three
 *   strips tall; cards are two strips tall on its bottom (:427-445, :467-472), so
 *   their bottom edge (`baselineY`) is two strips below the pivot and the
 *   iframe's bottom edge (`edgeY`, the screen edge that crops them) one strip.
 *
 * @param {object} [profile] a mat-layouts profile (default `sim`)
 * @param {{ w: number, h: number }} half one player's iframe box in CSS px
 * @param {{ viewport?: { w: number, h: number }, matScale?: number, hud?: 'landscape'|null }} [options]
 *   `viewport` resolves the Stadium's viewport units (default: the viewport
 *   the iframe box implies); `matScale` is `--mat-scale` (default 1); `hud: 'landscape'` (design 097 D6) lays
 *   the near hand out as TCG Live's flat row (`hand.style: 'flat'`), bigger, over the field's near edge.
 */
export function flatLayout(profile, half, { viewport, matScale = 1, hud = null } = {}) {
  const resolved = profile && profile.zones ? profile : getMatLayout(profile);
  const zones = resolved.zones;
  const W = half.w;
  const D = depthOf(half);
  const view = viewport || { w: half.w / IFRAME_WIDTH_FRAC, h: half.h / IFRAME_HEIGHT_FRAC };
  const frame = {
    W,
    D,
    units: { vw: half.w / 100, vh: half.h / 100 },
    mat: matBox(resolved, { containerW: W, halfHeight: D, scale: matScale }),
  };
  const rectOf = (zone) => toFlat(zoneBox(zone, frame), W);

  const active = rectOf(zones.active);
  const benchRect = rectOf(zones.bench);
  const geometry = benchGeometry(zones.bench, benchRect, frame);
  const prizesRect = rectOf(zones.prizes);
  const prizes = prizeSlots(prizesRect);
  const deck = rectOf(zones.deck);
  const discard = rectOf(zones.discard);
  const offMat = offMatLostZone(frame.mat, discard, W, D);
  const lostZoneSlot = rectOf(zones.lostZone);
  const lostZone = offMat ?? lostZoneSlot;
  const boardBox = rectOf(zones.board);
  const boardW = boardBox.w + 2 * BOARD_PADDING_PX;
  const board = {
    x: zones.board.centerBetweenActiveAndDeck ? boardXBetween(active, deck, boardW, boardBox.x) : boardBox.x,
    y: boardBox.y,
    w: boardW,
    h: boardBox.h + 2 * BOARD_PADDING_PX,
  };
  const cropPx = half.h * HAND_CROP_FRAC;
  const flatHand = hud === 'landscape' ? landscapeHand(half, cropPx, W) : null;
  const handCardH = flatHand ? flatHand.cardH : 2 * cropPx;

  const self = {
    active,
    bench: Array.from({ length: BENCH_COLUMNS }, (_, i) => benchSlotAt(benchRect, geometry, i)),
    prizes,
    deck,
    discard,
    lostZone,
    // The mat's own Lost Zone slot, left empty while the pile sits off the mat.
    ...(offMat ? { lostZoneSlot } : {}),
    board,
    hand: flatHand ? flatHand.strip : { baselineY: -2 * cropPx, edgeY: -cropPx, width: W },
    cardBox: {
      active: { w: active.h * PLAY_CARD_ASPECT, h: active.h },
      bench: { w: benchRect.h * PLAY_CARD_ASPECT, h: benchRect.h },
      prizes: containCard(prizes[0], PLAY_CARD_ASPECT),
      pile: containCard(deck, PILE_CARD_ASPECT),
      deck: containCard(deck, PILE_CARD_ASPECT),
      discard: containCard(discard, PILE_CARD_ASPECT),
      lostZone: containCard(lostZone, PILE_CARD_ASPECT),
      ...(offMat ? { lostZoneSlot: containCard(lostZoneSlot, PILE_CARD_ASPECT) } : {}),
      hand: { w: handCardH * PLAY_CARD_ASPECT, h: handCardH },
    },
    benchPitch: geometry.pitch,
  };

  const opp = mirrorSide(self, D);
  return {
    half: { w: half.w, h: half.h },
    depth: D,
    self,
    opp: { ...opp, lostZone: offMat ? oppOffMatLostZone(lostZone, D) : opp.lostZone },
    stadium: stadiumRect(zones.stadium, { half, viewport: view, scale: matScale, profile: resolved }),
  };
}

/** Bench columns and rows once a side may bench more than five (Eternal Zone, Sky Field…). */
export const BENCH_GRID_COLUMNS = 4;
export const BENCH_GRID_ROWS = 2;
/** Row gap, and the clearance kept from the zone the grid grows toward, as shares of the Bench's height. */
const BENCH_GRID_ROW_GAP = 0.06;
const BENCH_GRID_CLEARANCE = 0.04;
/** The zones a growing Bench must stay clear of. */
const BENCH_GRID_OBSTACLES = ['active', 'board', 'deck', 'discard', 'lostZone'];

const unionOf = (rects) => {
  const x = Math.min(...rects.map((r) => r.x));
  const y = Math.min(...rects.map((r) => r.y));
  return { x, y, w: Math.max(...rects.map((r) => r.x + r.w)) - x, h: Math.max(...rects.map((r) => r.y + r.h)) - y };
};

/**
 * The 4×2 Bench grid of one side (design: Eternal Zone Bench). The five-slot Bench area grows toward
 * the Active Spot into the free space there, stopping short of the nearest zone in its columns
 * (the Active Spot, the Trainer board) and at most doubling, so two rows of cards stay legible.
 * Pure: the zones are flat rects `{ x, y, w, h }` in any one frame (flatLayout px, or the zones
 * overlay svg's units — scripts/gen-bench8-overlay.mjs draws the mat from this same function).
 *
 * @param {{ bench: object[], active: object, [zone: string]: object }} zones one side's zones;
 *   `bench` is its five slots, `prizes` may be an array (it is ignored: it never sits over a Bench)
 * @returns {{ area: object, slots: object[], card: { w: number, h: number }, gap: number, nearFirst: boolean }}
 *   `slots` in fill order, the row nearer the Active Spot first; `card` the card box in a slot
 */
export function benchGridGeometry(zones) {
  const bench = unionOf(zones.bench);
  const colGap = zones.bench.length > 1 ? Math.max(0, zones.bench[1].x - (zones.bench[0].x + zones.bench[0].w)) : 0;
  const activeMid = zones.active.y + zones.active.h / 2;
  const nearFirst = activeMid < bench.y + bench.h / 2;
  const overlapsColumns = (r) => r && r.x < bench.x + bench.w && r.x + r.w > bench.x;
  const clearance = bench.h * BENCH_GRID_CLEARANCE;
  let grow = bench.h;
  for (const id of BENCH_GRID_OBSTACLES) {
    const r = zones[id];
    if (!overlapsColumns(r)) continue;
    const room = nearFirst ? bench.y - (r.y + r.h) : r.y - (bench.y + bench.h);
    if (room >= 0) grow = Math.min(grow, Math.max(0, room - clearance));
  }
  const area = nearFirst
    ? { x: bench.x, y: bench.y - grow, w: bench.w, h: bench.h + grow }
    : { x: bench.x, y: bench.y, w: bench.w, h: bench.h + grow };
  const rowGap = bench.h * BENCH_GRID_ROW_GAP;
  const cellW = (area.w - (BENCH_GRID_COLUMNS - 1) * colGap) / BENCH_GRID_COLUMNS;
  const cellH = (area.h - (BENCH_GRID_ROWS - 1) * rowGap) / BENCH_GRID_ROWS;
  const slots = [];
  for (let row = 0; row < BENCH_GRID_ROWS; row += 1) {
    const r = nearFirst ? row : BENCH_GRID_ROWS - 1 - row;
    for (let col = 0; col < BENCH_GRID_COLUMNS; col += 1) {
      slots.push({ x: area.x + col * (cellW + colGap), y: area.y + r * (cellH + rowGap), w: cellW, h: cellH });
    }
  }
  const cardH = Math.min(cellH, cellW / PLAY_CARD_ASPECT);
  return { area, slots, card: { w: cardH * PLAY_CARD_ASPECT, h: cardH }, gap: colGap, nearFirst };
}

/**
 * `layout` with the Bench of each side whose `capacities[side]` is above five laid out as the 4×2
 * grid of benchGridGeometry, that side's Bench cards scaled to a grid slot. Empty slots are Bench
 * plane, so a card dropped on one goes onto the Bench (drop-router.mjs). Sides at five or fewer,
 * or with no capacity, are untouched.
 *
 * @param {object} layout a flatLayout result
 * @param {{ self?: number|null, opp?: number|null }} [capacities] Benched Pokémon each side may have
 * @returns {object} the same layout, or a copy with the grid
 */
export function withBenchCapacity(layout, capacities = {}) {
  if (!layout) return layout;
  let out = layout;
  for (const side of ['self', 'opp']) {
    const capacity = Number(capacities[side]);
    const seat = layout[side];
    if (!(capacity > BENCH_COLUMNS) || !seat?.bench?.length) continue;
    const grid = benchGridGeometry(seat);
    out = {
      ...out,
      [side]: { ...seat, bench: grid.slots, benchPitch: grid.slots[1].x - grid.slots[0].x, cardBox: { ...seat.cardBox, bench: grid.card } },
    };
  }
  return out;
}

/**
 * Bench slot `index` for `side`. Slots past the fifth (legacy decks) continue
 * the row at the same pitch (design 074 edge case 6).
 */
export function benchSlotRect(layout, side, index) {
  const slots = layout[side].bench;
  if (index < slots.length) return slots[index];
  const self = layout.self.bench;
  const last = self[self.length - 1];
  const rect = { ...last, x: last.x + (index - (self.length - 1)) * layout.self.benchPitch };
  return side === 'opp' ? mirrorRect(rect, layout.depth) : rect;
}

const contains = (rect, point) =>
  point.x >= rect.x && point.x <= rect.x + rect.w && point.y >= rect.y && point.y <= rect.y + rect.h;

/** Prize slots front to back: z-index 2 (DOM-later first), then z-index 1. */
const PRIZE_HIT_ORDER = [5, 3, 1, 4, 2, 0];

/**
 * Index of the slot of `zone` on `side` whose rect contains the flat point,
 * or -1. Single-rect zones (active, deck, discard, lostZone, board) answer 0.
 * Overlapping prize slots resolve to the one drawn on top.
 */
export function slotIndexAt(layout, side, zone, point) {
  const target = layout?.[side]?.[zone];
  if (!target || !point || !Number.isFinite(point.x) || !Number.isFinite(point.y)) return -1;
  if (!Array.isArray(target)) return contains(target, point) ? 0 : -1;
  const order = zone === 'prizes' ? PRIZE_HIT_ORDER : target.map((_, i) => i);
  for (const index of order) {
    if (target[index] && contains(target[index], point)) return index;
  }
  return -1;
}
