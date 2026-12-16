import test from 'node:test';
import assert from 'node:assert/strict';

import { normalizeTubeSegment, packTubeSegment, ringPoints, rodSamples, TUBE_FLOATS, tubeSamples, tubeSegments } from '../tube.mjs';
import { ELEMENT_KINDS, ELEMENT_SAMPLES } from '../index.js';

test('normalizeTubeSegment rejects what cannot draw and fills its defaults', () => {
  assert.equal(normalizeTubeSegment(null), null);
  assert.equal(normalizeTubeSegment({ a: { x: 0, y: 0 }, b: { x: 0, y: 0 }, radius: 3 }), null, 'no length');
  assert.equal(normalizeTubeSegment({ a: { x: 0, y: 0 }, b: { x: 1, y: 0 }, radius: 0 }), null);
  assert.equal(normalizeTubeSegment({ a: { x: 0, y: 0 }, b: { x: 1, y: 0 }, radius: 2, alpha: 0 }), null);
  const row = normalizeTubeSegment({ a: { x: 0, y: 0 }, b: { x: 10, y: 0, z: 4 }, radius: 2, body: [0.2, 0.4, 0.6] });
  assert.equal(row.radiusEnd, 2);
  assert.equal(row.glow, 1.2);
  assert.ok(row.hot.every((v, i) => v > row.body[i]), 'the hot colour defaults brighter than the body');
  const out = new Float32Array(TUBE_FLOATS * 2);
  packTubeSegment(row, out, 1);
  assert.equal(out[TUBE_FLOATS + 6], 4, 'b.z packed');
  assert.equal(out[TUBE_FLOATS + 3], 2, 'radius packed');
});

test('tubeSegments: along accumulates, the radius runs start to end, closed joins back, bad points skipped', () => {
  const segments = tubeSegments([{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: NaN, y: 0 }, { x: 10, y: 10 }], { radius: 4, radiusEnd: 0 });
  assert.equal(segments.length, 2);
  assert.equal(segments[1].along, 10);
  assert.equal(segments[0].radius, 4);
  assert.equal(segments[1].radiusEnd, 0);
  assert.equal(segments[0].radiusEnd, segments[1].radius, 'continuous across the joint');
  const ring = tubeSegments(ringPoints({ x: 0, y: 0 }, 10, 5, { count: 8 }), { radius: 1, closed: true });
  assert.equal(ring.length, 8);
  assert.deepEqual([ring.at(-1).b.x, ring.at(-1).b.y], [ring[0].a.x, ring[0].a.y]);
  assert.deepEqual(tubeSegments([], { radius: 1 }), []);
});

test('ringPoints tilts the far side up (stage y is down the screen)', () => {
  const points = ringPoints({ x: 0, y: 0, z: 5 }, 10, 10, { count: 4, tilt: 3 });
  const far = points.find((p) => p.y < -9);
  const near = points.find((p) => p.y > 9);
  assert.ok(far.z > near.z);
});

test('tube and rod are element kinds with samples', () => {
  for (const name of ['tube', 'rod']) {
    assert.equal(typeof ELEMENT_KINDS[name], 'function');
    assert.ok(ELEMENT_SAMPLES[name]().length > 0);
  }
  assert.ok(tubeSamples().every((s) => normalizeTubeSegment(s)));
  assert.ok(rodSamples().every((s) => normalizeTubeSegment(s)));
});
