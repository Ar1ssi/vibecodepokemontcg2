// The board after a lost WebGL context: rebuild (later, retrying) unless losses come too fast.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LOSS_WINDOW_MS, rebuildDelayMs, recordContextLoss } from '../context-loss.mjs';

test('recordContextLoss: two losses keep rebuilding; a third within a minute gives up', () => {
  let state = recordContextLoss([], 1000);
  assert.equal(state.giveUp, false);
  state = recordContextLoss(state.losses, 2000);
  assert.equal(state.giveUp, false, 'the second loss no longer gives up');
  state = recordContextLoss(state.losses, 3000);
  assert.equal(state.giveUp, true);
});

test('recordContextLoss: losses spread over minutes (backgrounding, memory spikes) never give up', () => {
  let state = { losses: [] };
  for (let i = 0; i < 10; i += 1) {
    state = recordContextLoss(state.losses, i * LOSS_WINDOW_MS);
    assert.equal(state.giveUp, false, `loss ${i}`);
  }
  assert.deepEqual(state.losses, [9 * LOSS_WINDOW_MS], 'only losses inside the window are kept');
});

test('recordContextLoss: junk history and clocks are survivable', () => {
  assert.deepEqual(recordContextLoss(null, 5), { losses: [5], giveUp: false });
  assert.deepEqual(recordContextLoss([NaN, 'x'], 5), { losses: [5], giveUp: false });
  assert.equal(recordContextLoss([], NaN).giveUp, false);
});

test('rebuildDelayMs: a short wait, then longer ones, then none', () => {
  assert.equal(rebuildDelayMs(0), 300);
  assert.equal(rebuildDelayMs(1), 1000);
  assert.equal(rebuildDelayMs(2), 3000);
  assert.equal(rebuildDelayMs(3), null);
  assert.equal(rebuildDelayMs(-1), null);
});
