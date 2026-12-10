import test from 'node:test';
import assert from 'node:assert/strict';

import {
  RIFT_AFTER_MS,
  RIFT_OPEN_MS,
  TEAR_HALF_LENGTH,
  burstMote,
  riftOpening,
  riftSeam,
  riftTimeline,
  sinkIntoRift,
  tearOutline,
} from '../lost-zone-rift.mjs';

test('the rift is open before the first card lands and shuts after the last', () => {
  const timeline = riftTimeline([620, 700, 780]);
  assert.ok(timeline.openAt + RIFT_OPEN_MS <= 620, 'fully open before the first landing');
  assert.ok(timeline.contact > 780, 'shuts after the last landing');
  assert.equal(timeline.ms, timeline.contact + RIFT_AFTER_MS, 'the hold covers the seam and its motes');
  for (const at of [620, 700, 780]) assert.ok(riftOpening(at, timeline).width > 0.9, `open at ${at}`);
  assert.equal(riftOpening(timeline.contact, timeline).width, 0, 'shut at contact');
  assert.equal(riftOpening(timeline.openAt - 1, timeline).width, 0, 'shut before it opens');
});

test('a rift with no card opens and shuts on its own', () => {
  const timeline = riftTimeline([]);
  assert.equal(timeline.openAt, 0);
  assert.ok(riftOpening(RIFT_OPEN_MS, timeline).width > 0.9);
  assert.ok(timeline.contact > RIFT_OPEN_MS);
  assert.ok(timeline.ms > timeline.contact);
});

test('the seam lights at contact and has faded by the end of the scene', () => {
  const timeline = riftTimeline([620]);
  assert.equal(riftSeam(timeline.contact - 1, timeline).seam, 0);
  assert.equal(riftSeam(timeline.contact, timeline).seam, 1);
  const end = riftSeam(timeline.ms, timeline);
  assert.ok(end.seam < 0.01 && end.scar === 0 && end.glow < 0.15);
  assert.equal(burstMote(timeline.ms, 0, 24, timeline, 7), null, 'the motes are gone');
});

test('the tear outline is closed round its centre, keeps its shape for a seed, and is empty while shut', () => {
  const open = { width: 1, length: 1 };
  const outline = tearOutline(open, 42);
  assert.deepEqual(outline, tearOutline(open, 42));
  assert.ok(outline.length > 10);
  for (const [x, y] of outline) {
    assert.ok(Math.abs(y) <= TEAR_HALF_LENGTH + 1e-9);
    assert.ok(Math.abs(x) < 0.5);
  }
  assert.deepEqual(tearOutline({ width: 0, length: 1 }, 42), []);
});

test('a card shrinks into the rift only over the end of its flight', () => {
  assert.equal(sinkIntoRift({ scale: 1.2 }, 0.5).scale, 1.2);
  assert.ok(sinkIntoRift({ scale: 1 }, 1).scale < 0.4);
  assert.equal(sinkIntoRift({ x: 3, scale: 1 }, 1).x, 3);
});
