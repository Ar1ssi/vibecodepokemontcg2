import test from 'node:test';
import assert from 'node:assert/strict';

import {
  CRACKLE_REROLL_MS,
  RIFT_AFTER_MS,
  RIFT_LIGHT,
  RIFT_OPEN_MS,
  TEAR_HALF_LENGTH,
  burstMote,
  crackle,
  riftLightGain,
  riftOpening,
  riftSeam,
  riftTimeline,
  seamStrike,
  sinkIntoRift,
  tearOutline,
  tearSpine,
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

test('design 095: the rift lights the board as it opens and flashes as it seals (edge 13)', () => {
  const timeline = riftTimeline([]);
  assert.equal(riftLightGain(-10, timeline), 0, 'nothing before it opens');
  const open = riftLightGain(timeline.openAt + RIFT_OPEN_MS + 50, timeline);
  assert.ok(Math.abs(open - RIFT_LIGHT.open) < 0.05, `open: ${open}`);
  const seal = riftLightGain(timeline.contact, timeline);
  assert.ok(seal >= RIFT_LIGHT.flash && seal > open, 'the seal is the brightest moment');
  assert.ok(riftLightGain(timeline.contact + 300, timeline) < 0.2 * seal, 'the flash decays');
  assert.equal(riftLightGain(timeline.ms + 1, timeline), 0, 'dark once the scene ends');
});

test('design 095: crackle keeps the path, wanders off it within its jag, and re-rolls on its clock', () => {
  const spine = tearSpine(5);
  const path = crackle(spine, { jag: 0.03, seed: 5, elapsed: 10 });
  assert.deepEqual(path[0], spine[0]);
  assert.deepEqual(path.at(-1), spine.at(-1));
  for (const point of spine) assert.ok(path.some((p) => p[0] === point[0] && p[1] === point[1]), 'each joint stays on the path');
  assert.ok(path.length > spine.length * 3);
  assert.deepEqual(crackle(spine, { jag: 0.03, seed: 5, elapsed: CRACKLE_REROLL_MS - 1 }), path, 'same re-roll, same path');
  assert.notDeepEqual(crackle(spine, { jag: 0.03, seed: 5, elapsed: CRACKLE_REROLL_MS }), path);
  const ring = crackle([[0, 0], [1, 0], [1, 1]], { jag: 0.01, seed: 1, elapsed: 0, closed: true });
  assert.deepEqual(ring.at(-1), [0, 0], 'closed: back to the start');
  assert.deepEqual(crackle([[0, 0]], { jag: 0.1, seed: 1, elapsed: 0 }), []);
});

test('design 095: the seam strikes in full as it seals, flickers while it holds, and is gone with it', () => {
  const timeline = riftTimeline([]);
  assert.equal(seamStrike(timeline.contact - 5, timeline, 3), 0);
  assert.equal(seamStrike(timeline.contact, timeline, 3), 1);
  const held = Array.from({ length: 6 }, (_, i) => seamStrike(timeline.contact + 1 + i * CRACKLE_REROLL_MS * 0.5, timeline, 3));
  assert.ok(held.every((a) => a > 0 && a <= 1));
  assert.equal(seamStrike(timeline.contact + RIFT_AFTER_MS, timeline, 3), 0);
});
