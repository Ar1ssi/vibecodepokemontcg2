import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MAX_GAIN, clampGain } from '../fx-audio.mjs';

test('fx-audio: clampGain bounds the bus and rejects junk', () => {
  assert.equal(clampGain(0.3), 0.3);
  assert.equal(clampGain(5), MAX_GAIN);
  assert.equal(clampGain(-1), 0);
  assert.equal(clampGain(NaN), 0);
  assert.equal(clampGain('loud'), 0);
  assert.equal(clampGain(undefined), 0);
});
