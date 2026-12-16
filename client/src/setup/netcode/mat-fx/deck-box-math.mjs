// Design 073: pure math for the deck boxes beside the mat and the opening deal out of them.
//
// Box space (every box-relative number here): y up from the box's floor, +z toward the box's front,
// x to its right, in the deck-box mesh's own units (the box is 6.85 wide, 9.48 tall, 4.3 deep).
// The imported mesh is in mesh space (x mirrored, z down the box's height, y front-to-back); the
// mesh's slot quaternion in scene.json turns it into box space: box (x, y, z) = mesh (−x, −z, −y).
// Table numbers are the three.js board's flat table px (board-layout.mjs): x right, y up the table
// (away from the near player), z off the cloth.

export const BOX_HEIGHT = 9.48;
/** Mesh-space z of the groove that rings the box: the seam between the body and its cap. */
export const LID_CUT_Z = -6.25;
/** card.mesh.json: a sleeved card, sleeve on its +z face. */
export const CARD_SIZE = Object.freeze({ width: 6.4, height: 8.9 });
/** Box-space depth a full deck fills inside the box (60 sleeved cards stand against the back wall). */
export const STACK_DEPTH = 3.84;
/** The stack's back face rests on the inner back wall. */
export const STACK_BACK_Z = -2.0;
/** The stack stands on the inner floor. */
export const STACK_FLOOR_Y = 0.12;
/** At most this many cards fly; the rest of the deck is the stack shrinking to nothing. */
export const MAX_FLYING_CARDS = 24;
/** Box-space width and depth of the box (mesh x ±3.43, y −2.22 … 2.08). */
export const BOX_WIDTH = 6.86;
export const BOX_DEPTH = 4.3;
/** Clear table px a band keeps on each side of a resting box. */
export const BAND_MARGIN_PX = 10;
/** A resting box lies on its back, front art up, its top turned this far off straight up the table. */
export const REST_YAW_DEG = 10;
/** How far beside its deck, toward the mat's centre, the box hovers while it deals (deck widths). */
export const HOVER_OFFSET_DECKS = 1.45;
/** How high the hovering box's centre floats off the cloth at least (deck-card heights). */
export const HOVER_LIFT_CARDS = 0.4;
/** Box units every corner of the standing box, open lid included, keeps clear of the cloth. */
export const HOVER_CLEARANCE = 0.6;
/** The hovering box stands up off its back this far, its open top toward the camera, turned toward its deck. */
export const HOVER_PITCH_DEG = 48;
export const HOVER_YAW_DEG = 14;
/** How far the lid swings back off the standing box, and how far past that its spring overshoots. */
export const LID_OPEN_DEG = 118;
const LID_OVERSHOOT = 0.9;
/** Where a box with no band to rest in comes from: this many box widths past the table's edge. */
export const OFF_TABLE_WIDTHS = 1.2;

/** A flap vertex sits in front of the body's front wall (mesh y < −2.03) and clear of its bottom rim. */
const FLAP_FRONT_Y = -2.03;
const FLAP_FLOOR_Z = -0.3;
/**
 * The flap's own seam: an edge ring at mesh z −5.90 … −5.97 that no flap triangle crosses. Flap above
 * it flips with the cap; flap below it is the box's printed front and stays on the body.
 */
export const FLAP_CUT_Z = -5.88;
/** Box-space bounds (mesh x ±3.43, y −2.22 … 2.08; floor 0, cap 9.48): the body, and the cap with its flap. */
const BOX_BACK_Z = -2.08;
const BOX_FRONT_Z = 2.22;
const LID_BOTTOM_Y = -FLAP_CUT_Z;
/** Vertices this close to the cut outline the walls the cut leaves open. */
const RIM_BAND = 0.35;

/** Mesh-space point → box-space point. */
export const meshToBox = ([x, y, z]) => [-x, -z, -y];

const emptyBounds = () => ({ x0: Infinity, x1: -Infinity, z0: Infinity, z1: -Infinity });
const grow = (bounds, [x, , z]) => {
  bounds.x0 = Math.min(bounds.x0, x);
  bounds.x1 = Math.max(bounds.x1, x);
  bounds.z0 = Math.min(bounds.z0, z);
  bounds.z1 = Math.max(bounds.z1, z);
};

/**
 * Cuts the welded box shell into a body and a lid. The lid is everything above the groove plus the
 * front flap's top down to the flap's own seam (FLAP_CUT_Z); the rest of the flap is the box's printed
 * front and stays on the body, so the box keeps its face while the cap flips. Triangles keep their
 * submesh (0 exterior, 1 interior) so both halves draw with the box's two materials. The hinge is the
 * back edge of the cut; the rims are the wall outlines there, in box space, so a flat ring can close
 * the gap between the exterior and interior skins.
 *
 * @param {{ p: number[], i: number[], submeshes: Array<{ name: string, start: number, count: number }> }} mesh
 * @param {number} [cutZ]
 */
export function splitBoxMesh(mesh, cutZ = LID_CUT_Z) {
  const position = (v) => [mesh.p[v * 3], mesh.p[v * 3 + 1], mesh.p[v * 3 + 2]];
  const isFlapVertex = (v) => mesh.p[v * 3 + 1] < FLAP_FRONT_Y && mesh.p[v * 3 + 2] < FLAP_FLOOR_Z;
  const parts = { body: { index: [], submeshes: [] }, lid: { index: [], submeshes: [] } };
  const rim = { outer: emptyBounds(), inner: emptyBounds() };

  mesh.submeshes.forEach((submesh, submeshIndex) => {
    const starts = { body: parts.body.index.length, lid: parts.lid.index.length };
    for (let t = submesh.start; t < submesh.start + submesh.count; t += 3) {
      const triangle = [mesh.i[t], mesh.i[t + 1], mesh.i[t + 2]];
      const centroidZ = triangle.reduce((sum, v) => sum + mesh.p[v * 3 + 2], 0) / 3;
      const flap = triangle.every(isFlapVertex);
      const capFlap = flap && triangle.every((v) => mesh.p[v * 3 + 2] <= FLAP_CUT_Z);
      const part = (flap ? capFlap : centroidZ < cutZ) ? parts.lid : parts.body;
      part.index.push(...triangle);
      if (flap) continue;
      for (const v of triangle) {
        const point = position(v);
        if (Math.abs(point[2] - cutZ) <= RIM_BAND) grow(submeshIndex === 0 ? rim.outer : rim.inner, meshToBox(point));
      }
    }
    for (const key of ['body', 'lid']) {
      parts[key].submeshes.push({
        name: submesh.name,
        start: starts[key],
        count: parts[key].index.length - starts[key],
      });
    }
  });

  return {
    body: parts.body,
    lid: parts.lid,
    cutY: -cutZ,
    hinge: { y: -cutZ, z: rim.outer.z0 },
    rim,
  };
}

const clamp = (value, min, max) => Math.min(Math.max(value, min), Math.max(min, max));
const DEG = Math.PI / 180;

/** The lid's hinge in box space: the back edge of the groove cut. */
export const LID_HINGE = Object.freeze({ y: -LID_CUT_Z, z: BOX_BACK_Z });

/**
 * Height off the box's centre, in box units, of the lowest corner of a box pitched `pitchDeg` up off
 * its back with its lid `opening` (0 shut, 1 open, a little past 1 while it springs) and pushed `kick`
 * units down its own axis. Body and lid are their bounding boxes (the lid's reaches down to the flap seam).
 */
export function lowestCornerZ(pitchDeg, opening = 0, kick = 0) {
  const pitch = pitchDeg * DEG;
  const swing = -LID_OPEN_DEG * DEG * opening;
  const tableZ = ([y, z]) => (y - BOX_HEIGHT / 2 - kick) * Math.sin(pitch) + z * Math.cos(pitch);
  const hinged = ([y, z]) => {
    const dy = y - LID_HINGE.y;
    const dz = z - LID_HINGE.z;
    return [LID_HINGE.y + dy * Math.cos(swing) - dz * Math.sin(swing), LID_HINGE.z + dy * Math.sin(swing) + dz * Math.cos(swing)];
  };
  const corners = (y0, y1) => [y0, y1].flatMap((y) => [BOX_BACK_Z, BOX_FRONT_Z].map((z) => [y, z]));
  return Math.min(...corners(0, -LID_CUT_Z).map(tableZ), ...corners(LID_BOTTOM_Y, BOX_HEIGHT).map(hinged).map(tableZ));
}

/** easeOutBack's peak: how far past fully open the lid springs. */
const peakOf = (overshoot) => {
  const x = (-2 * overshoot) / (3 * (overshoot + 1));
  return 1 + (overshoot + 1) * x ** 3 + overshoot * x ** 2;
};

/** Most the box sinks down its own axis while it pops its lid and fires its cards (box units). */
export const KICK_MAX_UNITS = 0.55;

/** Table px the standing box's centre floats so no corner, open lid and recoil included, dips under the cloth. */
const standingLiftPx = (scale) => {
  const reach = -lowestCornerZ(HOVER_PITCH_DEG, peakOf(LID_OVERSHOOT), KICK_MAX_UNITS);
  return Math.max(HOVER_LIFT_CARDS * CARD_SIZE.height, reach + HOVER_CLEARANCE) * scale;
};
const finite = (...values) => values.every(Number.isFinite);
const isPile = (deck) => Boolean(deck) && finite(deck.x, deck.y, deck.widthPx) && deck.widthPx > 0;
const isSpan = (span) => Boolean(span) && finite(span.x0, span.x1) && span.x1 > span.x0;

/** Table px per box-space unit: a box is drawn at its deck's card scale (card mesh 6.4 wide). */
export const boxScaleFor = (deckWidthPx) => deckWidthPx / CARD_SIZE.width;

/** Table px a box lying on its back covers across the table, turned REST_YAW_DEG. */
export const restFootprintPx = (scale) => {
  const yaw = (REST_YAW_DEG * Math.PI) / 180;
  return scale * (BOX_WIDTH * Math.cos(yaw) + BOX_HEIGHT * Math.sin(yaw));
};

/** Table px a box lying on its back covers up the table, turned REST_YAW_DEG. */
export const restLengthPx = (scale) => {
  const yaw = (REST_YAW_DEG * Math.PI) / 180;
  return scale * (BOX_HEIGHT * Math.cos(yaw) + BOX_WIDTH * Math.sin(yaw));
};

/** Table px a resting box keeps from a pile that shares its band (clearOf). */
export const restClearancePx = (scale) => BAND_MARGIN_PX + 0.6 * BOX_DEPTH * scale;

/**
 * The rest `y` that keeps a box at `x`, `y` clear of `clear` (a flat rect in its band, the Lost
 * Zone), moved up or down the band to the side of it the box was already on.
 */
function clearOf(clear, { x, y, scale }) {
  // The box stands off the cloth and the camera looks down the table, so its top face shows past
  // its footprint: the gap grows with its thickness.
  if (!clear || ![clear.x, clear.y, clear.w, clear.h].every(Number.isFinite)) return y;
  const halfW = restFootprintPx(scale) / 2;
  const halfL = restLengthPx(scale) / 2;
  const across = x + halfW > clear.x && x - halfW < clear.x + clear.w;
  const gap = restClearancePx(scale);
  const along = y + halfL > clear.y - gap && y - halfL < clear.y + clear.h + gap;
  if (!across || !along) return y;
  return y <= clear.y + clear.h / 2 ? clear.y - gap - halfL : clear.y + clear.h + gap + halfL;
}

/** Height of a box's centre off the cloth while it lies on its back. */
const lyingZ = (scale) => (BOX_DEPTH / 2) * scale;

/** +1 when the deck sits right of the table's centre, −1 left of it. */
const sideOf = (deck, table) => (deck.x >= (table.x0 + table.x1) / 2 ? 1 : -1);

/**
 * Where a box rests: lying on its back, front art up, in the blurred band on its deck's side of the
 * mat, level with the deck. Poses place the box's centre. The band runs from the mat art's edge (`art`, its
 * x-span on this half; null when the half shows no art: the deck's outer edge then) to the table's
 * edge. Null when the band cannot hold the box. `clear`, a flat rect that shares the band (the Lost
 * Zone pile), moves the box up or down the band off it.
 *
 * @param {{ deck: { x: number, y: number, widthPx: number }, art: { x0: number, x1: number } | null,
 *   table: { x0: number, x1: number }, clear?: { x: number, y: number, w: number, h: number } | null }} input
 * @returns {{ x: number, y: number, z: number, yawDeg: number, pitchDeg: number, scale: number, dir: 1|-1 } | null}
 */
export function restPose({ deck, art, table, clear = null }) {
  if (!isPile(deck) || !isSpan(table)) return null;
  const dir = sideOf(deck, table);
  const deckEdge = deck.x + (dir * deck.widthPx) / 2;
  const artEdge = isSpan(art) ? (dir > 0 ? art.x1 : art.x0) : deckEdge;
  const inner = dir > 0 ? Math.max(artEdge, deckEdge) : Math.min(artEdge, deckEdge);
  const outer = dir > 0 ? table.x1 : table.x0;
  const band = dir * (outer - inner);
  const scale = boxScaleFor(deck.widthPx);
  if (!(band >= restFootprintPx(scale) + 2 * BAND_MARGIN_PX)) return null;
  const x = inner + (dir * band) / 2;
  const y = clearOf(clear, { x, y: deck.y, scale });
  return { x, y, z: lyingZ(scale), yawDeg: -dir * REST_YAW_DEG, pitchDeg: 0, scale, dir };
}

/** Where a box with no room to rest flies in from and back to: just past the table's edge on its deck's side. */
export function offTablePose({ deck, table }) {
  if (!isPile(deck) || !isSpan(table)) return null;
  const dir = sideOf(deck, table);
  const scale = boxScaleFor(deck.widthPx);
  const x = (dir > 0 ? table.x1 : table.x0) + dir * OFF_TABLE_WIDTHS * BOX_WIDTH * scale;
  return { x, y: deck.y, z: lyingZ(scale), yawDeg: -dir * REST_YAW_DEG, pitchDeg: 0, scale, dir };
}

/**
 * Where a box hovers while it deals: over its owner's half beside the deck, toward the mat's centre,
 * lifted off the cloth and stood up off its back so its open top faces the camera, turned toward the deck.
 */
export function hoverPose({ deck, table }) {
  if (!isPile(deck) || !isSpan(table)) return null;
  const dir = sideOf(deck, table);
  const scale = boxScaleFor(deck.widthPx);
  return {
    x: deck.x - dir * deck.widthPx * HOVER_OFFSET_DECKS,
    y: deck.y,
    z: standingLiftPx(scale),
    yawDeg: -dir * HOVER_YAW_DEG,
    pitchDeg: HOVER_PITCH_DEG,
    scale,
    dir,
  };
}

/**
 * Where flying card k of `cards` comes to rest on the deck spot: flat, sleeve up, turned with its
 * seat, the pile growing from the cloth to the real deck's top (`topZ`).
 */
export function landPose({ deck, k, cards, topZ, yawDeg = 0 }) {
  const step = cards > 0 && topZ > 0 ? topZ / cards : 0;
  return { x: deck.x, y: deck.y, z: (clamp(k, 0, Math.max(0, cards - 1)) + 1) * step, yawDeg };
}

/** How many cards fly out of the box for a deck of `deckCount`. */
export const flyingCardCount = (deckCount) => {
  const n = Math.floor(Number(deckCount));
  return Number.isFinite(n) ? clamp(n, 0, MAX_FLYING_CARDS) : 0;
};

/** Box-space depth of the stack still in the box after `flown` of `total` flying cards left. */
export const stackDepthAfter = (flown, total) => {
  if (!(total > 0)) return 0;
  return STACK_DEPTH * clamp(1 - flown / total, 0, 1);
};

export const DEAL_MS = Object.freeze({
  windup: 220,
  lift: 650,
  open: 350,
  cardLead: 300,
  stagger: 45,
  rise: 180,
  travel: 420,
  reveal: 220,
  returnLead: 150,
  return: 760,
});

/**
 * The deal's schedule for `deckCount` cards. The resting box hops and shivers (`windupMs`), is
 * tossed onto the mat spinning (`liftMs`), pops its lid (`openMs`); card k leaves at
 * `firstCardMs + k·staggerMs`, rises out of the box for `riseMs`, then travels to the deck spot for
 * `travelMs`. The deck spot shows the real deck once the last card lands; the box starts home
 * `returnLeadMs` before that reveal ends.
 */
export function dealTimeline(deckCount) {
  const cards = flyingCardCount(deckCount);
  const flightMs = DEAL_MS.rise + DEAL_MS.travel;
  const openStartMs = DEAL_MS.windup + DEAL_MS.lift;
  const firstCardMs = openStartMs + DEAL_MS.cardLead;
  const lastLandMs = cards > 0 ? firstCardMs + (cards - 1) * DEAL_MS.stagger + flightMs : openStartMs + DEAL_MS.open;
  const returnStartMs = lastLandMs + DEAL_MS.reveal - DEAL_MS.returnLead;
  return {
    cards,
    windupMs: DEAL_MS.windup,
    liftMs: DEAL_MS.lift,
    openStartMs,
    openMs: DEAL_MS.open,
    firstCardMs,
    staggerMs: DEAL_MS.stagger,
    riseMs: DEAL_MS.rise,
    travelMs: DEAL_MS.travel,
    flightMs,
    lastLandMs,
    revealMs: DEAL_MS.reveal,
    returnStartMs,
    returnMs: DEAL_MS.return,
    totalMs: returnStartMs + DEAL_MS.return,
  };
}

/**
 * Where card k is in its flight at `ms` into the deal: waiting in the box, rising out of it,
 * travelling to the deck spot, or landed. `u` runs 0→1 within the phase.
 *
 * @returns {{ phase: 'waiting'|'rising'|'travelling'|'landed', u: number }}
 */
export function cardPhase(timeline, k, ms) {
  const start = timeline.firstCardMs + k * timeline.staggerMs;
  const t = ms - start;
  if (t < 0) return { phase: 'waiting', u: 0 };
  if (t < timeline.riseMs) return { phase: 'rising', u: t / timeline.riseMs };
  if (t < timeline.flightMs) return { phase: 'travelling', u: (t - timeline.riseMs) / timeline.travelMs };
  return { phase: 'landed', u: 1 };
}

/** How many cards have left the box (begun rising) at `ms`. */
export const cardsLaunched = (timeline, ms) =>
  ms < timeline.firstCardMs ? 0 : Math.min(timeline.cards, Math.floor((ms - timeline.firstCardMs) / timeline.staggerMs) + 1);

/** The lid's opening, 0 shut → 1 open, at `ms` (its spring overshoot not included). */
export const lidProgress = (timeline, ms) => clamp((ms - timeline.openStartMs) / timeline.openMs, 0, 1);

/** The box's travel: the hop at rest, 0 at rest → 1 hovering, and back to 0 on the way home. */
export function boxTravel(timeline, ms) {
  const windupMs = timeline.windupMs ?? 0;
  if (ms < windupMs) return { leg: 'windup', u: clamp(ms / windupMs, 0, 1) };
  if (ms < windupMs + timeline.liftMs) return { leg: 'out', u: clamp((ms - windupMs) / timeline.liftMs, 0, 1) };
  if (ms < timeline.returnStartMs) return { leg: 'hover', u: 1 };
  return { leg: 'home', u: clamp((ms - timeline.returnStartMs) / timeline.returnMs, 0, 1) };
}

/** Turns the box makes on its way out (and again on its way home), about the table's up axis. */
export const SPIN_TURNS = 1;
/** The resting box's hop before the toss (box units) and its shiver (degrees). */
const WINDUP_HOP_UNITS = 0.9;
const WINDUP_SHIVER_DEG = 7;
/** A box's flight arcs this many of its own heights above the straight line (in table z). */
const BOX_ARC_HEIGHTS = 0.55;
/** The lid's pop knocks the box down its axis; each card fired nudges it again. */
const POP_KICK_UNITS = 0.8;
const POP_KICK_MS = 320;
const CARD_KICK_UNITS = 0.14;
const CARD_KICK_MS = 70;
/** The box home: its trip takes this share of the leg, then it bounces once on the cloth. */
const HOME_TRAVEL_SHARE = 0.84;
const HOME_BOUNCE_UNITS = 0.7;
/** The lid snaps shut over this share of the trip home. */
const HOME_LID_SHARE = 0.32;

/** A damped kick: 0 at t = 0, peaks early, gone by t = 1 (fraction of its length). */
const kickCurve = (t) => (t <= 0 || t >= 1 ? 0 : Math.sin(Math.PI * Math.min(1, t * 2.2)) * Math.exp(-3 * t));

/** The lid's opening at `ms`, its spring overshoot included: shut, popping, open, snapping shut on the way home. */
export function lidOpeningAt(timeline, ms) {
  if (ms >= timeline.returnStartMs) {
    const u = clamp((ms - timeline.returnStartMs) / (timeline.returnMs * HOME_LID_SHARE), 0, 1);
    return 1 - easeInOutCubic(u);
  }
  const progress = lidProgress(timeline, ms);
  return progress <= 0 ? 0 : easeOutBack(progress, LID_OVERSHOOT);
}

/** How far the box is pushed down its own axis at `ms` (box units): the lid's pop, then each card's recoil. */
export function boxKickAt(timeline, ms) {
  let kick = POP_KICK_UNITS * kickCurve((ms - timeline.openStartMs) / POP_KICK_MS);
  for (let k = 0; k < timeline.cards; k += 1) {
    const t = (ms - (timeline.firstCardMs + k * timeline.staggerMs)) / CARD_KICK_MS;
    if (t > 0 && t < 1) kick += CARD_KICK_UNITS * kickCurve(t);
  }
  return Math.min(kick, KICK_MAX_UNITS);
}

const lerp = (a, b, u) => a + (b - a) * u;
const between = (from, to, u, arcPx) => ({
  x: lerp(from.x, to.x, u),
  y: lerp(from.y, to.y, u),
  z: lerp(from.z, to.z, u) + arcPx * 4 * u * (1 - u),
  yawDeg: lerp(from.yawDeg || 0, to.yawDeg || 0, u),
  pitchDeg: lerp(from.pitchDeg || 0, to.pitchDeg || 0, u),
  scale: lerp(from.scale, to.scale, u),
});

/**
 * The box's table pose at `ms` into the deal, flying between `start` (its rest, or just off the table)
 * and `hover`: `{ x, y, z, yawDeg, pitchDeg, scale, lid, kick }`. It hops and shivers where it lies,
 * is tossed onto the mat turning SPIN_TURNS times, pops its lid (recoiling down its axis, and again
 * as each card fires), snaps the lid shut and spins home, where it bounces once and settles.
 */
export function boxPoseAt(timeline, { start, hover }, ms) {
  const travel = boxTravel(timeline, ms);
  const spinDeg = 360 * SPIN_TURNS * (hover.dir > 0 ? 1 : -1);
  const arcPx = BOX_ARC_HEIGHTS * BOX_HEIGHT * hover.scale;
  const lid = lidOpeningAt(timeline, ms);
  const kick = boxKickAt(timeline, ms);
  if (travel.leg === 'windup') {
    const fade = 1 - travel.u;
    return {
      ...between(start, start, 0, 0),
      z: start.z + WINDUP_HOP_UNITS * start.scale * Math.sin(Math.PI * travel.u) ** 2,
      yawDeg: (start.yawDeg || 0) + WINDUP_SHIVER_DEG * Math.sin(4 * Math.PI * travel.u) * fade,
      lid,
      kick: 0,
    };
  }
  if (travel.leg === 'out') {
    const u = easeInOutCubic(travel.u);
    const pose = between(start, hover, u, arcPx);
    return { ...pose, yawDeg: pose.yawDeg + spinDeg * u, lid, kick };
  }
  if (travel.leg === 'hover') return { ...between(hover, hover, 0, 0), lid, kick };
  const tripU = clamp(travel.u / HOME_TRAVEL_SHARE, 0, 1);
  const u = easeInOutCubic(tripU);
  const pose = between(hover, start, u, arcPx);
  const bounceU = clamp((travel.u - HOME_TRAVEL_SHARE) / (1 - HOME_TRAVEL_SHARE), 0, 1);
  const bounce = HOME_BOUNCE_UNITS * start.scale * Math.sin(Math.PI * bounceU) * (1 - bounceU * 0.35);
  return { ...pose, z: pose.z + bounce, yawDeg: pose.yawDeg + spinDeg * u, lid, kick: 0 };
}

/** Table z of the lowest corner of the box at a pose from `boxPoseAt` (0 is the cloth). */
export const poseLowestZ = (pose) => pose.z + lowestCornerZ(pose.pitchDeg || 0, pose.lid || 0, pose.kick || 0) * pose.scale;

/**
 * How card k of `cards` flies: a sideways fan (card widths, alternating sides and growing), a spin
 * about its own face (turns), and a bank toward the fan side at mid-flight (degrees).
 */
export function cardFlightStyle(k, cards) {
  const side = k % 2 === 0 ? 1 : -1;
  const spread = cards > 1 ? ((k * 7) % cards) / (cards - 1) : 0;
  return { fan: side * (0.2 + 0.55 * spread), spinTurns: k % 3 === 2 ? -1 : 1, bankDeg: side * 22 };
}

export const easeInOutCubic = (t) => (t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2);
export const easeOutCubic = (t) => 1 - (1 - t) ** 3;
export const easeInCubic = (t) => t * t * t;
/** Overshoots past 1 and settles: the lid swinging open. */
export const easeOutBack = (t, overshoot = 1.4) => 1 + (overshoot + 1) * (t - 1) ** 3 + overshoot * (t - 1) ** 2;

/** Quadratic Bézier between points given as equal-length arrays. */
export const bezier2 = (p0, p1, p2, u) => p0.map((a, i) => (1 - u) ** 2 * a + 2 * (1 - u) * u * p1[i] + u ** 2 * p2[i]);
