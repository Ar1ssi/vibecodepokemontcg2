// Design 095 § D7: tube and rod — a lit round volume swept along a polyline, the pure half. Each
// segment is one instance: a capsule from a to b whose radius runs from `radius` to `radiusEnd`.
// The shader rebuilds the tube's round normal across it and lights it, so a ring is a torus, a
// beam a column, a vine a stem, a chain link a link: volumes, not strokes.
//
// Row (TUBE_FLOATS), five vec4: a x y z radius · b x y z radiusEnd · body rgb alpha · hot rgb seed ·
// along flow glow grain.
import { finite, positive, rgb, stagePoint, unit } from './element-params.mjs';

export const TUBE_FLOATS = 20;
export const TUBE_ATTRIBUTES = Object.freeze(['iA', 'iB', 'iC', 'iD', 'iE']);
const DEFAULT_BODY = Object.freeze([0.6, 0.6, 0.7]);

/**
 * One segment. @param {{ a: object, b: object, radius: number, radiusEnd?: number, body?: number[],
 *   hot?: number[], alpha?: number, seed?: number, along?: number, flow?: number, glow?: number,
 *   grain?: number }} params `radius` stage px at a, `radiusEnd` at b (default `radius`); `body` the
 *   lit colour, `hot` the core and rim (default body brightened); `along` px of the path before a
 *   (keeps the grain continuous); `flow` how fast the grain runs toward b (radii a second); `glow`
 *   the halo outside the tube in radii (energy only); `grain` 0 smooth … 1 strongly grained.
 * @returns {object|null}
 */
export function normalizeTubeSegment(params) {
  if (!params) return null;
  const a = stagePoint(params.a);
  const b = stagePoint(params.b);
  const radius = positive(params.radius);
  if (!a || !b || !radius) return null;
  if (a.x === b.x && a.y === b.y && a.z === b.z) return null;
  const alpha = unit(params.alpha, 1);
  if (!(alpha > 0)) return null;
  const body = rgb(params.body, DEFAULT_BODY);
  return {
    a,
    b,
    radius,
    radiusEnd: finite(params.radiusEnd) && params.radiusEnd >= 0 ? params.radiusEnd : radius,
    body,
    hot: rgb(params.hot, body.map((v) => Math.min(1.6, v * 1.5 + 0.15))),
    alpha,
    seed: finite(params.seed) ? params.seed : 0,
    along: finite(params.along) ? params.along : 0,
    flow: finite(params.flow) ? params.flow : 0,
    glow: finite(params.glow) ? Math.min(4, Math.max(0, params.glow)) : 1.2,
    grain: unit(params.grain, 0.5),
  };
}

export function packTubeSegment(row, out, index) {
  const o = index * TUBE_FLOATS;
  out.set(
    [
      row.a.x, row.a.y, row.a.z, row.radius,
      row.b.x, row.b.y, row.b.z, row.radiusEnd,
      ...row.body, row.alpha,
      ...row.hot, row.seed,
      row.along, row.flow, row.glow, row.grain,
    ],
    o
  );
}

/**
 * A polyline (`points` stage points) as tube segment params: `along` accumulated, the radius run
 * from `radius` at the start to `radiusEnd` at the end (each segment takes its two ends'), `closed`
 * joins the last point to the first. Points that are not finite are skipped.
 */
export function tubeSegments(points, { radius, radiusEnd = radius, closed = false, ...rest }) {
  const clean = (points ?? []).map(stagePoint).filter(Boolean);
  if (closed && clean.length > 2) clean.push(clean[0]);
  const steps = [];
  let total = 0;
  for (let i = 1; i < clean.length; i += 1) {
    const a = clean[i - 1];
    const b = clean[i];
    const length = Math.hypot(b.x - a.x, b.y - a.y, b.z - a.z);
    if (!(length > 0)) continue;
    steps.push({ a, b, length, along: total });
    total += length;
  }
  const radiusAt = (at) => radius + (radiusEnd - radius) * (total > 0 ? at / total : 0);
  return steps.map(({ a, b, length, along }) => ({ ...rest, a, b, along, radius: radiusAt(along), radiusEnd: radiusAt(along + length) }));
}

/** A closed ring of `count` points round `centre` (stage px), `rx` × `ry`, turned `turn` radians, at height `z`. */
export function ringPoints({ x, y, z = 0 }, rx, ry, { count = 32, turn = 0, tilt = 0 } = {}) {
  const points = [];
  for (let i = 0; i < count; i += 1) {
    const t = (i / count) * Math.PI * 2;
    const px = Math.cos(t) * rx;
    const py = Math.sin(t) * ry;
    points.push({
      x: x + px * Math.cos(turn) - py * Math.sin(turn),
      y: y + px * Math.sin(turn) + py * Math.cos(turn),
      // A tilted ring rises on its far side: a hoop seen from above and a little in front.
      z: z - Math.sin(t) * tilt,
    });
  }
  return points;
}

/** Emits for scripts/fx/check-element-shaders.mjs: a bent tube and a ring. */
export const tubeSamples = () => [
  ...tubeSegments(
    [
      { x: -160, y: 40, z: 40 },
      { x: -60, y: -30, z: 60 },
      { x: 60, y: 10, z: 60 },
      { x: 150, y: -50, z: 40 },
    ],
    { radius: 14, radiusEnd: 6, body: [0.9, 0.55, 0.2], seed: 2, flow: 1.5 }
  ),
  ...tubeSegments(ringPoints({ x: 0, y: 90, z: 30 }, 70, 30, { count: 24, tilt: 12 }), { radius: 6, body: [0.3, 0.7, 1], closed: true }),
];
export const rodSamples = () =>
  tubeSegments(
    [
      { x: -140, y: -60, z: 30 },
      { x: -20, y: 0, z: 50 },
      { x: 130, y: 40, z: 30 },
    ],
    { radius: 16, radiusEnd: 8, body: [0.35, 0.55, 0.18], seed: 4, grain: 0.8 }
  );
