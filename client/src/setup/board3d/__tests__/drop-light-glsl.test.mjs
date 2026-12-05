import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DROP_LIGHT_FRAGMENT, DROP_LIGHT_VERTEX, DROP_MOTION_STRENGTH } from '../drop-light-glsl.mjs';

test('drop light shaders: one main each, no GLSL reserved word as a name', () => {
  // `half` (a reserved word) as a parameter name failed the fragment's compile in Chromium.
  const reserved = /\b(?:float|vec[234]|int|bool)\s+(?:flat|half|smooth|noperspective|sample|patch|input|output|filter|active|common|fixed|long|short|out|in|inout|round)\b/;
  for (const shader of [DROP_LIGHT_VERTEX, DROP_LIGHT_FRAGMENT]) {
    assert.doesNotMatch(shader, reserved);
    assert.equal(shader.match(/\bvoid main\(\)/g)?.length, 1);
  }
});

test('drop light shaders: every uniform the fragment reads is one drop-light.js sets', () => {
  const declared = [...DROP_LIGHT_FRAGMENT.matchAll(/uniform\s+\w+\s+(\w+);/g)].map((m) => m[1]).sort();
  assert.deepEqual(declared, ['uHalf', 'uLapS', 'uLight', 'uPlane', 'uRadius', 'uStrength', 'uSweepS', 'uTime']);
});

test('drop light motion: the ready board moves more quietly than a hover well', () => {
  assert.ok(DROP_MOTION_STRENGTH.ready < DROP_MOTION_STRENGTH.hover);
});
