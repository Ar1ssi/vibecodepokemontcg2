// Phone texture caps: card-shaped art small, mats sharp; desktop untouched.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cappedTextureSize } from '../texture-budget.mjs';

test('cappedTextureSize: desktop keeps every texture as decoded', () => {
  assert.equal(cappedTextureSize({ width: 734, height: 1024 }), null);
  assert.equal(cappedTextureSize({ width: 4096, height: 2048, touchHud: false }), null);
});

test('cappedTextureSize: on the phone HUD card art stops at 512 px tall, mats at 2048 px wide', () => {
  assert.deepEqual(cappedTextureSize({ width: 734, height: 1024, touchHud: true }), { width: 367, height: 512 });
  assert.deepEqual(cappedTextureSize({ width: 600, height: 825, touchHud: true }), { width: 372, height: 512 });
  assert.deepEqual(cappedTextureSize({ width: 4096, height: 2048, touchHud: true }), { width: 2048, height: 1024 });
});

test('cappedTextureSize: art already within the cap, square art and junk sizes are kept', () => {
  assert.equal(cappedTextureSize({ width: 245, height: 342, touchHud: true }), null);
  assert.equal(cappedTextureSize({ width: 1600, height: 900, touchHud: true }), null);
  assert.deepEqual(cappedTextureSize({ width: 3000, height: 3000, touchHud: true }), { width: 2048, height: 2048 });
  assert.equal(cappedTextureSize({ width: 0, height: 100, touchHud: true }), null);
  assert.equal(cappedTextureSize({ touchHud: true }), null);
});
