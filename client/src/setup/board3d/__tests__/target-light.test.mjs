import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  BREATH_MS,
  PICKED_RGB,
  SPARK_LAP_MS,
  TARGET_RGB,
  breath,
  cornerCaps,
  cornerGapPx,
  sparkTurnDeg,
  targetRgbFor,
  zoneLevelOf,
  zoneLightOpacity,
} from '../target-light.mjs';

test('target light: your side is blue, the far side red, the shared Stadium slot reads as yours (D43)', () => {
  assert.equal(targetRgbFor('self'), TARGET_RGB.self);
  assert.equal(targetRgbFor('opp'), TARGET_RGB.opp);
  assert.equal(targetRgbFor(null), TARGET_RGB.self);
  assert.notEqual(PICKED_RGB.light, TARGET_RGB.self.light);
});

test('breath: 0 at the start of a period, 1 at its middle, held lit without a clock', () => {
  assert.equal(breath(0), 0);
  assert.equal(breath(BREATH_MS / 2), 1);
  assert.equal(breath(BREATH_MS), 0);
  assert.ok(breath(BREATH_MS / 4) > 0 && breath(BREATH_MS / 4) < 1);
  assert.equal(breath(Number.NaN), 1);
  assert.equal(breath(-BREATH_MS / 2), 1, 'negative time wraps');
});

test('zone light: the hover well stays bright, the ready board breathes deeper; anything else is a hover', () => {
  assert.equal(zoneLevelOf('ready'), 'ready');
  assert.equal(zoneLevelOf(undefined), 'hover');
  assert.equal(zoneLightOpacity('hover', 0), 0.82);
  assert.equal(zoneLightOpacity('hover', BREATH_MS / 2), 1);
  assert.equal(zoneLightOpacity('ready', 0), 0.45);
  assert.equal(zoneLightOpacity('ready', BREATH_MS / 2), 0.9);
  assert.equal(zoneLightOpacity('hover', Number.NaN), 1, 'reduced motion holds it at full');
});

test('spark: one lap per SPARK_LAP_MS, from the top', () => {
  assert.equal(sparkTurnDeg(0), 0);
  assert.equal(sparkTurnDeg(SPARK_LAP_MS / 4), 90);
  assert.equal(sparkTurnDeg(SPARK_LAP_MS * 3), 0);
  assert.equal(sparkTurnDeg(Number.NaN), 0);
});

test('corner caps: breathe out while waiting, close in once picked', () => {
  assert.equal(cornerGapPx('idle', 0), 3);
  assert.equal(cornerGapPx('idle', BREATH_MS / 2), 7);
  assert.equal(cornerGapPx('picked', BREATH_MS / 2), 3);
});

test('cornerCaps: each cap runs along one edge, round its rounded corner, and on along the next', () => {
  const caps = cornerCaps(10, 20, 100, 140, { rx: 5, ry: 8, arm: 0.2 });
  assert.equal(caps.length, 4);
  // reach 20: 15 more along the top past rx 5, 12 more down the side past ry 8.
  assert.deepEqual(caps[0].from, [10, 40]);
  assert.deepEqual([caps[0].cx, caps[0].cy, caps[0].rx, caps[0].ry], [15, 28, 5, 8]);
  assert.equal(caps[0].startRad, Math.PI);
  assert.equal(caps[0].endRad, Math.PI * 1.5);
  assert.deepEqual(caps[0].to, [30, 20]);
  assert.deepEqual(caps[2].from, [110, 140]);
  assert.deepEqual(caps[2].to, [90, 160]);
  assert.ok(caps[0].to[0] < caps[1].from[0], 'the edges between caps stay clear');
});

test('cornerCaps: radii clamp to the box, a reach inside the corner is just the arc, an empty box draws nothing', () => {
  const caps = cornerCaps(0, 0, 20, 20, { rx: 30, ry: 30, arm: 0.2 });
  assert.equal(caps[0].rx, 10);
  assert.deepEqual(caps[0].from, [0, 10]);
  assert.deepEqual(caps[0].to, [10, 0]);
  assert.deepEqual(cornerCaps(0, 0, 0, 10), []);
});
