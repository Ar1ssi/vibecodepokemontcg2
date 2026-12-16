// The Lost Zone rift: a jagged tear opens in the Lost Zone pile, the cards that go there fly in and
// sink through it, and it snaps shut on a bright seam that fades to a scar while motes burst off it.
// Pure timing and shape: lost-zone-rift.js draws it in the board's FX layer. Lengths are in units
// of the pile card's height; times in ms from the scene's start.
import { seededRandom } from './flow-pose.mjs';
import { fractalBolt, strikeEnvelope } from './moves/move-poses.mjs';

export const RIFT_RGB = Object.freeze({
  deep: Object.freeze([28, 12, 64]),
  body: Object.freeze([130, 80, 230]),
  hot: Object.freeze([196, 150, 255]),
  filament: Object.freeze([238, 220, 255]),
});

/** How long the tear takes to open, and how long before a card arrives it starts. */
export const RIFT_OPEN_MS = 340;
const OPEN_LEAD_MS = 520;
/** The tear swells once (the inhale) as the last card goes through, then snaps shut. */
const INHALE_MS = 70;
const SNAP_MS = 50;
/** After it shuts: the seam holds, then fades; the scar and the motes last this long. */
const SEAM_HOLD_MS = 70;
const SEAM_TAU_MS = 70;
export const RIFT_AFTER_MS = 640;
/** A rift with no card to swallow stays open this long before it shuts. */
const EMPTY_OPEN_MS = 520;

/** Tear size at full open: half its length, and its widest half-width. */
export const TEAR_HALF_LENGTH = 0.6;
const TEAR_HALF_WIDTH = 0.25;
/** The tear leans this far off straight up the table (radians). */
export const TEAR_LEAN = -0.3;
const OUTLINE_STEPS = 18;

/** The flown card shrinks into the tear over the last part of its flight, to this share of its size. */
const SINK_FROM = 0.68;
const SINK_SCALE = 0.32;

const clamp01 = (t) => Math.max(0, Math.min(1, t));
const smooth = (t) => {
  const c = clamp01(t);
  return c * c * (3 - 2 * c);
};
const easeOutBack = (t) => {
  const c = clamp01(t) - 1;
  return 1 + 2.2 * c ** 3 + 1.2 * c ** 2;
};

/**
 * When the rift opens and shuts for cards that arrive at `arrivals` ms (each card's landing on
 * the pile); none means nothing flew and the rift only opens and shuts. `ms` is the scene's length
 * and the plan's hold.
 * @param {number[]} arrivals
 * @returns {{ openAt: number, lastArrival: number, contact: number, ms: number }}
 */
export function riftTimeline(arrivals = []) {
  const times = arrivals.filter(Number.isFinite);
  if (times.length === 0) {
    const contact = RIFT_OPEN_MS + EMPTY_OPEN_MS;
    return { openAt: 0, lastArrival: contact - SNAP_MS, contact, ms: contact + RIFT_AFTER_MS };
  }
  const openAt = Math.max(0, Math.min(...times) - OPEN_LEAD_MS);
  const lastArrival = Math.max(openAt + RIFT_OPEN_MS, ...times);
  const contact = lastArrival + SNAP_MS;
  return { openAt, lastArrival, contact, ms: contact + RIFT_AFTER_MS };
}

/**
 * How open the tear is at `elapsed`: `width` 0 shut … 1 open (past 1 while it springs open and
 * through the inhale), `length` 0 … 1 of its full length.
 */
export function riftOpening(elapsed, timeline) {
  const { openAt, lastArrival, contact } = timeline;
  if (!(elapsed >= openAt) || elapsed >= contact) return { width: 0, length: 0 };
  const since = elapsed - openAt;
  const length = smooth(since / (RIFT_OPEN_MS * 0.65));
  let width = since < 40 ? 0 : easeOutBack((since - 40) / (RIFT_OPEN_MS - 40));
  const inhaleFrom = lastArrival - INHALE_MS;
  if (elapsed >= inhaleFrom && elapsed < lastArrival) width *= 1 + 0.16 * Math.sin((Math.PI * (elapsed - inhaleFrom)) / INHALE_MS);
  if (elapsed >= contact - SNAP_MS) width *= 1 - smooth((elapsed - (contact - SNAP_MS)) / SNAP_MS);
  return { width: Math.max(0, width), length };
}

/** The seam the shut tear leaves: bright while it holds, then fading; the scar under it fades slower. */
export function riftSeam(elapsed, timeline) {
  const since = elapsed - timeline.contact;
  if (!(since >= 0) || since > RIFT_AFTER_MS) return { seam: 0, scar: 0, glow: 0 };
  const seam = since < SEAM_HOLD_MS ? 1 : Math.exp(-(since - SEAM_HOLD_MS) / SEAM_TAU_MS);
  return { seam, scar: 1 - smooth(since / 360), glow: Math.exp(-since / 280) };
}

/** The phase of a rift's spine: the first draw of its seed, as tearOutline makes it. */
const phaseOf = (seed) => seededRandom(seed)() * Math.PI * 2;

/** The tear's spine: how far its axis wanders across at `s` (−1 … 1 along its length). */
const spineAt = (s, phase) => 0.045 * Math.sin(2.1 * s + phase) + 0.02 * Math.sin(5.3 * s + 2 * phase);

/**
 * The tear's outline (unrotated: its length along y, centred), down one side and back up the
 * other, for an opening `{ width, length }`. Each step's jag comes from `seed`, so a rift keeps
 * its shape as it opens. Empty while shut.
 * @returns {Array<[number, number]>}
 */
export function tearOutline({ width, length }, seed = 1) {
  if (!(width > 0) || !(length > 0)) return [];
  const rand = seededRandom(seed);
  const phase = rand() * Math.PI * 2;
  const halfLength = TEAR_HALF_LENGTH * length;
  const left = [];
  const right = [];
  for (let step = 0; step <= OUTLINE_STEPS; step += 1) {
    const s = -1 + (2 * step) / OUTLINE_STEPS;
    const jagLeft = 0.78 + 0.44 * rand();
    const jagRight = 0.78 + 0.44 * rand();
    const kink = (rand() - 0.5) * 0.03;
    const bulge = (1 - s * s) ** 0.75;
    const axis = spineAt(s, phase) + kink;
    const y = s * halfLength;
    left.push([axis - TEAR_HALF_WIDTH * width * bulge * jagLeft, y]);
    right.push([axis + TEAR_HALF_WIDTH * width * bulge * jagRight, y]);
  }
  return [...left, ...right.reverse()];
}

/** The tear's smooth spine, which the seam is drawn along. */
export function tearSpine(seed = 1, steps = 12) {
  const phase = phaseOf(seed);
  return Array.from({ length: steps + 1 }, (_, step) => {
    const s = -1 + (2 * step) / steps;
    return [spineAt(s, phase), s * TEAR_HALF_LENGTH];
  });
}

/**
 * Mote `index` of `count` drawn into the open tear: it spirals in from round the pile and fades
 * as it reaches the tear. Null when not shown.
 */
export function inflowMote(elapsed, index, count, timeline, seed = 1) {
  const rand = seededRandom(seed * 131 + index * 977);
  const life = 420 + rand() * 260;
  const start = timeline.openAt + 60 + (index / count) * Math.max(1, timeline.contact - timeline.openAt - life * 0.6);
  const u = (elapsed - start) / life;
  if (!(u >= 0) || u >= 1 || elapsed >= timeline.contact) return null;
  const angle = rand() * Math.PI * 2 + u * 1.6;
  const radius = (0.95 + rand() * 0.5) * (1 - smooth(u));
  return {
    x: Math.cos(angle) * radius * 0.8,
    y: Math.sin(angle) * radius,
    size: 0.08 + rand() * 0.06,
    alpha: Math.sin(Math.PI * u) * 0.9,
    frame: index % 4,
  };
}

/**
 * Mote `index` of `count` thrown off the seam as the tear shuts: from a point along the spine,
 * out across it, slowing and fading. Null before the seal or once it has faded.
 */
export function burstMote(elapsed, index, count, timeline, seed = 1) {
  const rand = seededRandom(seed * 313 + index * 619);
  const since = elapsed - timeline.contact;
  const life = 380 + rand() * (RIFT_AFTER_MS - 420);
  const u = since / life;
  if (!(u >= 0) || u >= 1) return null;
  const s = -0.9 + 1.8 * rand();
  const side = rand() < 0.5 ? -1 : 1;
  const reach = (0.18 + rand() * 0.42) * (1 - (1 - u) ** 3);
  return {
    x: spineAt(s, phaseOf(seed)) + side * reach,
    y: s * TEAR_HALF_LENGTH + (rand() - 0.5) * 0.12 * u,
    size: 0.05 + rand() * 0.07,
    alpha: (1 - u) ** 1.5,
    frame: index % 4,
  };
}

/**
 * A card flown into the Lost Zone: its flight pose `pose` at `u`, shrinking into the tear over
 * the last part of the flight.
 */
export function sinkIntoRift(pose, u) {
  const k = smooth((u - SINK_FROM) / (1 - SINK_FROM));
  return { ...pose, scale: (pose?.scale ?? 1) * (1 - (1 - SINK_SCALE) * k) };
}

/**
 * Design 095 § D5: the rift's light on the board (a multiplier of its body colour): it grows as the
 * tear opens and flashes when it seals, the flash decaying over RIFT_LIGHT.flashTau.
 */
export const RIFT_LIGHT = Object.freeze({ open: 1.4, flash: 2.4, flashTau: 90, rise: 0.4, radius: 2.0 });

export function riftLightGain(elapsed, timeline) {
  const open = Math.min(1, riftOpening(elapsed, timeline).width) * RIFT_LIGHT.open;
  const since = elapsed - timeline.contact;
  const flash = since >= 0 && since <= RIFT_AFTER_MS ? RIFT_LIGHT.flash * Math.exp(-since / RIFT_LIGHT.flashTau) : 0;
  return open + flash;
}

/** How often the rift's crackle re-rolls (ms), as a bolt's does. */
export const CRACKLE_REROLL_MS = 45;

/**
 * Design 095 § D5: a path made to crackle: each of its edges is split into a short fractal run
 * (macro kink + one octave, up to `jag` off the edge), re-rolled every CRACKLE_REROLL_MS from
 * `seed`. `closed` joins the last point back to the first. The original points stay on the path.
 * @returns {Array<[number, number]>}
 */
export function crackle(points, { jag, seed, elapsed, closed = false }) {
  if (!Array.isArray(points) || points.length < 2) return [];
  const step = Math.floor(Math.max(0, Number(elapsed) || 0) / CRACKLE_REROLL_MS);
  const rand = seededRandom(Math.floor(seed * 7 + step * 7919));
  const ring = closed ? [...points, points[0]] : points;
  const out = [ring[0]];
  for (let i = 1; i < ring.length; i += 1) {
    const run = fractalBolt(ring[i - 1], ring[i], { kinks: 2, jag, rand, octaves: 1 });
    out.push(...run.slice(1));
  }
  return out;
}

/**
 * Design 095 § D5: how bright the sealed seam's bolt is: struck in full on the seal, re-striking
 * (strikeEnvelope's pattern) while the seam holds, fading with it.
 */
export function seamStrike(elapsed, timeline, seed) {
  const { seam } = riftSeam(elapsed, timeline);
  if (!(seam > 0.01)) return 0;
  const step = Math.floor(Math.max(0, elapsed - timeline.contact) / CRACKLE_REROLL_MS);
  return seam * strikeEnvelope(0, step, seed).alpha;
}
