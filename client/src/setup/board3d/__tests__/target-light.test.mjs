import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  BREATH_MS,
  PICKED_RGB,
  SPARK_LAP_MS,
  TARGET_RGB,
  bracketGapPx,
  breath,
  cornerBrackets,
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

test('brackets: breathe out while waiting, close in once picked', () => {
  assert.equal(bracketGapPx('idle', 0), 3);
  assert.equal(bracketGapPx('idle', BREATH_MS / 2), 7);
  assert.equal(bracketGapPx('picked', BREATH_MS / 2), 3);
});

test('cornerBrackets: four L arms on the grown box, each a share of the shorter side', () => {
  const arms = cornerBrackets(10, 20, 100, 140, 5, 0.2);
  assert.equal(arms.length, 4);
  assert.deepEqual(arms[0], [[5, 35], [5, 15], [25, 15]]);
  assert.deepEqual(arms[2], [[115, 145], [115, 165], [95, 165]]);
  assert.deepEqual(cornerBrackets(0, 0, 0, 10, 2), [], 'an empty box draws nothing');
});
