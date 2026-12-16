// Design 094 slice 8: the cue that a role-swap Stadium (Distortion World) has exchanged a side's
// zones. The mat keeps its layout; the cue says what the zones now mean: a lit frame round the Bench
// row with "Active" beside it (the front line: every Pokémon there is an Active Pokémon) and a dim,
// dashed frame round the Active Spot with "Bench" beside it (the reserve). When roles flip, the world
// inverts: the lit frame leaves the Active Spot, turns over as it crosses to the Bench row and lands
// there while the dashed frame crosses the other way; when they flip back, the frames cross home and
// fade. Pure (no three.js, no DOM): board3d/zone-role-cue.js draws what these poses say.
import { CARD_UNITS } from './card-geometry.mjs';
import { benchSlotRect } from './board-layout.mjs';
import { environmentFootprints } from './stadium-environment-layout.mjs';
import { tableBounds } from './table-uv.mjs';

/** The world inverting: anticipation, the frames crossing, contact on the Bench row, the settle. */
export const SWAP_ON_MS = 1000;
/** The quicker release when roles flip back. */
export const SWAP_OFF_MS = 480;
/** Swap-on beats (ms): the frames gather, cross, land on the row; the labels turn up after it. */
export const SWAP_ON_BEATS = Object.freeze({ gather: 180, land: 620, labelsFrom: 640, labelsTo: 820 });
export const CUE_TEXT = Object.freeze({ row: 'Active', spot: 'Bench' });
/** Room between a frame and the cards it surrounds (flat px). */
export const FRAME_PAD_PX = 9;
/** Gap between a frame and its label's near edge (flat px). */
export const LABEL_GAP_PX = 7;
/** A label's font size as a share of a Bench card's width (15 px at the default 100 px card). */
export const LABEL_FONT_SHARE = 0.15;
/** The lit frame's glow at rest, and at the contact frame (its one bright moment). */
export const REST_GLOW = 0.45;
export const CONTACT_GLOW = 1;
/** The dashed reserve frame's opacity at rest. */
export const RESERVE_ALPHA = 0.6;

const CARD_ASPECT = CARD_UNITS.h / CARD_UNITS.w;
const clamp01 = (t) => Math.min(1, Math.max(0, t));
const span = (ms, from, to) => clamp01((ms - from) / (to - from));
const easeInOutCubic = (t) => (t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2);
const easeOutCubic = (t) => 1 - (1 - t) ** 3;
const easeInQuad = (t) => t * t;
/** A short overshoot past 1 that settles back (the labels' turn-up). */
const easeOutBack = (t) => 1 + 2.2 * (t - 1) ** 3 + 1.2 * (t - 1) ** 2;
/** A frame's height scale as it turns over along its crossing (0..1): 1, down to TURN_MIN mid-way, 1. */
export const TURN_MIN = 0.3;
const turnOver = (cross) => TURN_MIN + (1 - TURN_MIN) * Math.abs(Math.cos(Math.PI * cross));

const isRect = (rect) => rect && [rect.x, rect.y, rect.w, rect.h].every(Number.isFinite) && rect.w > 0 && rect.h > 0;

const padded = (rect, pad) => ({ x: rect.x - pad, y: rect.y - pad, w: rect.w + 2 * pad, h: rect.h + 2 * pad });

/** The card a slot draws (card-poses.mjs: centred in its slot, `w` wide, card-shaped). */
const cardIn = (slot, w) => {
  const h = w * CARD_ASPECT;
  return { x: slot.x + slot.w / 2 - w / 2, y: slot.y + slot.h / 2 - h / 2, w, h };
};

const unionOf = (rects) => {
  const x = Math.min(...rects.map((r) => r.x));
  const y = Math.min(...rects.map((r) => r.y));
  return { x, y, w: Math.max(...rects.map((r) => r.x + r.w)) - x, h: Math.max(...rects.map((r) => r.y + r.h)) - y };
};

/** A label's pill (zone-role-cue.js paintLabel): its width and height in table px for `text`. */
export const labelSize = (text, fontPx) => {
  const letters = String(text).length;
  return { w: fontPx * (0.74 * letters + 0.16 * Math.max(0, letters - 1) + 1.6), h: fontPx * 1.7 };
};

const boxAt = (centre, size) => ({ x: centre.x - size.w / 2, y: centre.y - size.h / 2, w: size.w, h: size.h });
const inside = (box, bounds) =>
  box.x >= bounds.x && box.y >= bounds.y && box.x + box.w <= bounds.x + bounds.w && box.y + box.h <= bounds.y + bounds.h;
const touches = (a, b) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

/**
 * Where a frame's label may stand, best first: in the gap facing the other frame, on its far side,
 * then beside its left or right end. `toward` is +1 when the other frame lies up the table.
 */
const labelCandidates = (frame, toward, size) => {
  const cx = frame.x + frame.w / 2;
  const cy = frame.y + frame.h / 2;
  const reachY = LABEL_GAP_PX + size.h / 2;
  const reachX = LABEL_GAP_PX + size.w / 2;
  const nearEdge = toward > 0 ? frame.y + frame.h : frame.y;
  const farEdge = toward > 0 ? frame.y : frame.y + frame.h;
  return [
    { x: cx, y: nearEdge + toward * reachY },
    { x: cx, y: farEdge - toward * reachY },
    { x: frame.x - reachX, y: cy },
    { x: frame.x + frame.w + reachX, y: cy },
  ];
};

/** The first candidate whose pill stays on the table and touches nothing in `blocked`; else the first. */
const placeLabel = (candidates, size, blocked, bounds) =>
  candidates.find((centre) => {
    const box = boxAt(centre, size);
    return (!bounds || inside(box, bounds)) && blocked.every((rect) => !touches(box, rect));
  }) ?? candidates[0];

/**
 * Where one side's cue lies on the table (flat table px, board-layout.mjs): `row` the frame round
 * every Bench slot's card, `spot` the frame round the Active Spot's card, each padded by
 * FRAME_PAD_PX, and each label's centre: beside its own frame, in the gap between the two where it
 * fits, else where its pill touches no card footprint (`obstacles`), frame or other label. Null when
 * the side has no Active Spot or no Bench slot.
 * @param {ReturnType<typeof import('./board-layout.mjs').flatLayout>|null} layout
 * @param {'self'|'opp'} side
 * @param {{ obstacles?: Rect[], bounds?: Rect|null }} [room] every card footprint
 *   (stadium-environment-layout.mjs environmentFootprints) and the table's bounds
 * @returns {{ row: Rect, spot: Rect, rowLabel: { x: number, y: number }, spotLabel: { x: number, y: number },
 *   fontPx: number }|null}  `Rect = { x, y, w, h }`
 */
export function cueGeometry(layout, side, { obstacles = [], bounds = null } = {}) {
  const seat = layout?.[side];
  if (!seat || !isRect(seat.active) || !Array.isArray(seat.bench) || seat.bench.length === 0) return null;
  const benchW = seat.cardBox?.bench?.w;
  const activeW = seat.cardBox?.active?.w;
  if (!(benchW > 0 && activeW > 0)) return null;
  const slots = seat.bench.map((_, index) => benchSlotRect(layout, side, index)).filter(isRect);
  if (slots.length === 0) return null;
  const row = padded(unionOf(slots.map((slot) => cardIn(slot, benchW))), FRAME_PAD_PX);
  const spot = padded(cardIn(seat.active, activeW), FRAME_PAD_PX);
  const fontPx = benchW * LABEL_FONT_SHARE;
  const towardSpot = Math.sign(spot.y + spot.h / 2 - (row.y + row.h / 2)) || 1;
  const rowSize = labelSize(CUE_TEXT.row, fontPx);
  const spotSize = labelSize(CUE_TEXT.spot, fontPx);
  const blocked = [...obstacles.filter(isRect), row, spot];
  const rowLabel = placeLabel(labelCandidates(row, towardSpot, rowSize), rowSize, blocked, bounds);
  const spotLabel = placeLabel(labelCandidates(spot, -towardSpot, spotSize), spotSize, [...blocked, boxAt(rowLabel, rowSize)], bounds);
  return { row, spot, rowLabel, spotLabel, fontPx };
}

/**
 * Both sides' cues for a layout (cueGeometry), the near side's first: its labels are kept clear of
 * every card on the table, and the far side's of those labels too.
 * @param {ReturnType<typeof import('./board-layout.mjs').flatLayout>|null} layout
 * @returns {{ self: ReturnType<typeof cueGeometry>, opp: ReturnType<typeof cueGeometry> }}
 */
export function cueLayout(layout) {
  if (!layout?.self || !layout?.opp) return { self: null, opp: null };
  const { slabs, flats } = environmentFootprints(layout);
  const table = tableBounds(layout);
  const bounds = table.w > 0 && table.h > 0 ? table : null;
  const self = cueGeometry(layout, 'self', { obstacles: [...slabs, ...flats], bounds });
  const placed = self
    ? [boxAt(self.rowLabel, labelSize(CUE_TEXT.row, self.fontPx)), boxAt(self.spotLabel, labelSize(CUE_TEXT.spot, self.fontPx))]
    : [];
  const opp = cueGeometry(layout, 'opp', { obstacles: [...slabs, ...flats, ...placed], bounds });
  return { self, opp };
}

/**
 * A frame's rect at `at` along its crossing: 0 the Active Spot's frame, 1 the Bench row's.
 * @param {{ row: Rect, spot: Rect }} geometry
 * @param {number} at
 */
export function frameRectAt({ row, spot }, at) {
  const t = clamp01(at);
  const mix = (key) => spot[key] + (row[key] - spot[key]) * t;
  return { x: mix('x'), y: mix('y'), w: mix('w'), h: mix('h') };
}

/**
 * @typedef {{ at: number, flip: number, alpha: number, glow: number, sweep: number|null }} FramePose
 *   `at` 0 on the Active Spot, 1 on the Bench row; `flip` the frame's height scale (-1..1: it turns
 *   over about its long axis as it crosses); `alpha` its opacity; `glow` its light (lit frame only);
 *   `sweep` where a band of light running along it is (0..1 from its left end), or null.
 * @typedef {{ alpha: number, flip: number }} LabelPose
 * @typedef {{ front: FramePose, reserve: FramePose, rowLabel: LabelPose, spotLabel: LabelPose }} CuePose
 *   `front` is the lit frame that ends on the Bench row, `reserve` the dashed one that ends on the
 *   Active Spot.
 */

const HIDDEN_FRAME = Object.freeze({ at: 0, flip: 1, alpha: 0, glow: 0, sweep: null });
const HIDDEN_LABEL = Object.freeze({ alpha: 0, flip: 1 });

/**
 * The cue at rest: shown in full on a swapped side, nothing on any other.
 * @param {boolean} swapped
 * @returns {CuePose}
 */
export function restingCue(swapped) {
  if (!swapped) return { front: HIDDEN_FRAME, reserve: HIDDEN_FRAME, rowLabel: HIDDEN_LABEL, spotLabel: HIDDEN_LABEL };
  return {
    front: { at: 1, flip: 1, alpha: 1, glow: REST_GLOW, sweep: null },
    reserve: { at: 0, flip: 1, alpha: RESERVE_ALPHA, glow: 0, sweep: null },
    rowLabel: { alpha: 1, flip: 1 },
    spotLabel: { alpha: 1, flip: 1 },
  };
}

/**
 * Swap-on at `ms`: the lit frame gathers on the Active Spot (a slight inward pull, its light
 * rising), crosses to the Bench row turning over as it goes while the dashed frame crosses the other
 * way, lands on the row at SWAP_ON_BEATS.land with its brightest light and a band running along it,
 * and settles to rest as the labels turn up.
 * @param {number} ms since the scene started
 * @returns {CuePose}
 */
export function swapOnCue(ms) {
  if (!(ms < SWAP_ON_MS)) return restingCue(true);
  const { gather, land, labelsFrom, labelsTo } = SWAP_ON_BEATS;
  const t = Math.max(0, ms);
  const appear = easeOutCubic(span(t, 0, gather));
  const cross = easeInOutCubic(span(t, gather, land));
  const after = span(t, land, SWAP_ON_MS);
  // Before it leaves, the frame pulls in a little (anticipation), then tips over as it crosses (never
  // edge-on: it stays a readable shape in flight).
  const pull = t < gather ? 1 - 0.06 * Math.sin(Math.PI * span(t, 0, gather)) : 1;
  const flip = t < gather ? pull : turnOver(cross);
  const glow =
    t < gather
      ? 0.3 + 0.4 * appear
      : t < land
        ? 0.7 + 0.15 * easeInQuad(cross)
        : REST_GLOW + (CONTACT_GLOW - REST_GLOW) * Math.exp(-5 * after);
  const label = (from, to) => {
    const p = span(t, from, to);
    return { alpha: easeOutCubic(p), flip: p > 0 ? Math.min(1.08, easeOutBack(p)) : 0 };
  };
  return {
    front: { at: cross, flip, alpha: appear, glow, sweep: t >= land ? easeOutCubic(after) : null },
    reserve: { at: 1 - cross, flip: t < gather ? 1 : turnOver(cross), alpha: RESERVE_ALPHA * appear, glow: 0, sweep: null },
    rowLabel: label(labelsFrom, labelsTo),
    spotLabel: label(labelsFrom + 60, labelsTo + 60),
  };
}

/**
 * Swap-off at `ms`: the labels turn away at once, the frames cross home (the lit one back to the
 * Active Spot, the dashed one to the Bench row) and fade before they arrive.
 * @param {number} ms since the scene started
 * @returns {CuePose}
 */
export function swapOffCue(ms) {
  if (!(ms < SWAP_OFF_MS)) return restingCue(false);
  const t = Math.max(0, ms);
  const cross = easeInOutCubic(span(t, 0, SWAP_OFF_MS));
  const fade = 1 - easeInQuad(span(t, SWAP_OFF_MS * 0.35, SWAP_OFF_MS));
  const turn = 1 - span(t, 0, 140);
  return {
    front: { at: 1 - cross, flip: turnOver(cross), alpha: fade, glow: REST_GLOW * fade, sweep: null },
    reserve: { at: cross, flip: turnOver(cross), alpha: RESERVE_ALPHA * fade, glow: 0, sweep: null },
    rowLabel: { alpha: turn, flip: turn },
    spotLabel: { alpha: turn, flip: turn },
  };
}

/** How long a side's change of roles plays: swap-on, swap-off, or 0 for no change. */
export const transitionMs = (from, to) => (from === to ? 0 : to ? SWAP_ON_MS : SWAP_OFF_MS);

/**
 * The cue a side shows at `now`: a running transition's pose, else rest for `shown`.
 * @param {{ shown: boolean, transition: { to: boolean, startedAt: number }|null }} state
 * @param {number} now
 * @returns {{ pose: CuePose, running: boolean }}
 */
export function cueAt({ shown, transition }, now) {
  if (!transition) return { pose: restingCue(shown), running: false };
  const elapsed = now - transition.startedAt;
  const length = transition.to ? SWAP_ON_MS : SWAP_OFF_MS;
  if (!(elapsed < length)) return { pose: restingCue(shown), running: false };
  return { pose: transition.to ? swapOnCue(elapsed) : swapOffCue(elapsed), running: true };
}

export const CUE_SIDES = Object.freeze(['self', 'opp']);

/**
 * Which roles each side's cue shows, against what the view wants. The view sets the target at once
 * (`setTarget`, every model); a side whose flip has a scene queued is `hold`-ed at what it showed
 * until the scene plays (`play`, the FX queue's turn: it crosses to the target) or is dropped
 * (`settle`: it snaps there). A side nobody holds follows the view at once (a join, a reconnect, a
 * catch-up batch), so the cue always ends on the view alone.
 * @returns {{ setTarget: (roles: { self?: boolean, opp?: boolean }|null) => void,
 *   hold: (sides: string[]) => void, play: (now: number) => number, settle: () => void,
 *   frame: (now: number) => { self: { pose: CuePose, running: boolean }, opp: { pose: CuePose, running: boolean } },
 *   current: () => object }}
 *   `play` starts every held side that changes and returns the longest of their lengths (0: none).
 */
export function createZoneRoleState() {
  const sides = Object.fromEntries(CUE_SIDES.map((side) => [side, { target: false, shown: false, held: false, transition: null }]));

  const setTarget = (roles) => {
    for (const side of CUE_SIDES) {
      const state = sides[side];
      state.target = Boolean(roles?.[side]);
      if (state.held) continue;
      if (state.transition && state.transition.to !== state.target) state.transition = null;
      state.shown = state.target;
    }
  };

  const hold = (list) => {
    for (const side of Array.isArray(list) ? list : []) if (sides[side]) sides[side].held = true;
  };

  const play = (now) => {
    let longest = 0;
    for (const side of CUE_SIDES) {
      const state = sides[side];
      if (!state.held) continue;
      state.held = false;
      const length = transitionMs(state.shown, state.target);
      if (length === 0) continue;
      state.transition = { to: state.target, startedAt: now };
      state.shown = state.target;
      longest = Math.max(longest, length);
    }
    return longest;
  };

  const settle = () => {
    for (const side of CUE_SIDES) Object.assign(sides[side], { held: false, transition: null, shown: sides[side].target });
  };

  const frame = (now) =>
    Object.fromEntries(
      CUE_SIDES.map((side) => {
        const state = sides[side];
        const at = cueAt(state, now);
        if (!at.running) state.transition = null;
        return [side, at];
      })
    );

  const current = () => Object.fromEntries(CUE_SIDES.map((side) => [side, { ...sides[side] }]));

  return { setTarget, hold, play, settle, frame, current };
}
