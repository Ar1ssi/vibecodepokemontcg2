import test from 'node:test';
import assert from 'node:assert/strict';

import {
  SEAM_REROLL_MS,
  RIFT_AFTER_MS,
  RIFT_LIGHT,
  RIFT_OPEN_MS,
  TEAR_HALF_LENGTH,
  burstMote,
  innerHalfWidth,
  lipTongues,
  outlineS,
  outlineSide,
  seamPath,
  seamReach,
  spineX,
  voidStar,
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

test('design 095: the seam strikes in full as it seals, flickers while it holds, and is gone with it', () => {
  const timeline = riftTimeline([]);
  assert.equal(seamStrike(timeline.contact - 5, timeline, 3), 0);
  assert.equal(seamStrike(timeline.contact, timeline, 3), 1);
  const held = Array.from({ length: 6 }, (_, i) => seamStrike(timeline.contact + 1 + i * SEAM_REROLL_MS * 0.5, timeline, 3));
  assert.ok(held.every((a) => a > 0 && a <= 1));
  assert.equal(seamStrike(timeline.contact + RIFT_AFTER_MS, timeline, 3), 0);
});

test('outlineS and outlineSide follow tearOutline: down one side, back up the other', () => {
  const outline = tearOutline({ width: 1, length: 1 }, 4);
  assert.equal(outline.length, 38);
  assert.deepEqual([outlineS(0), outlineS(18), outlineS(19), outlineS(37)], [-1, 1, 1, -1]);
  for (const [i, [x, y]] of outline.entries()) {
    assert.ok(Math.abs(y - outlineS(i) * TEAR_HALF_LENGTH) < 1e-9, `point ${i} sits at its s`);
    // At the tips the lips meet (no width), so only points away from them have a side.
    if (Math.abs(outlineS(i)) < 0.9) assert.equal(Math.sign(x - spineX(outlineS(i), 4)), outlineSide(i), `point ${i} on its side`);
  }
});

test('far stars stay inside the lips, recede toward the spine, and are gone while the tear is shut', () => {
  const opening = { width: 1, length: 1 };
  for (let ms = 0; ms < 3000; ms += 37) {
    for (let i = 0; i < 16; i += 1) {
      const star = voidStar(ms, i, 16, opening, 9);
      const s = star.y / TEAR_HALF_LENGTH;
      assert.ok(Math.abs(star.x - spineX(s, 9)) <= innerHalfWidth(s, opening) + 1e-9, 'inside the lips');
      assert.ok(star.size > 0 && star.alpha >= 0 && star.alpha <= 1);
    }
  }
  assert.equal(voidStar(100, 0, 16, { width: 0, length: 0 }, 9), null);
  // A star falls toward the spine and shrinks over its fall.
  const early = voidStar(0, 3, 16, opening, 9);
  const later = voidStar(300, 3, 16, opening, 9);
  if (later.size < early.size) assert.ok(Math.abs(later.x - spineX(later.y / TEAR_HALF_LENGTH, 9)) <= Math.abs(early.x - spineX(early.y / TEAR_HALF_LENGTH, 9)) + 1e-9);
});

test('tongues lick out of each lip, away from the tips, and none while shut', () => {
  const tongues = lipTongues(400, { width: 1, length: 1 }, 2);
  assert.equal(tongues.filter((t) => t.out === -1).length, 5);
  assert.equal(tongues.filter((t) => t.out === 1).length, 5);
  for (const t of tongues) {
    assert.ok(Math.abs(t.y) <= 0.7 * TEAR_HALF_LENGTH + 1e-9, 'clear of the tips');
    assert.ok(Math.sign(t.x - spineX(t.y / TEAR_HALF_LENGTH, 2)) === t.out, 'on its lip');
    assert.ok(t.length > 0 && t.width > 0 && t.alpha > 0 && t.alpha <= 1);
  }
  assert.deepEqual(lipTongues(400, { width: 0, length: 0 }, 2), []);
  assert.notDeepEqual(lipTongues(400, { width: 1, length: 1 }, 2), lipTongues(480, { width: 1, length: 1 }, 2), 'they flicker');
});

test('the seam zips shut from its tips to its middle after the seal', () => {
  const timeline = riftTimeline([]);
  assert.equal(seamReach(timeline.contact - 1, timeline), 0);
  assert.equal(seamReach(timeline.contact, timeline), 1);
  const mid = seamReach(timeline.contact + 200, timeline);
  assert.ok(mid > 0 && mid < 1);
  assert.equal(seamReach(timeline.contact + RIFT_AFTER_MS, timeline), 0);
  const path = seamPath(5, 0.5);
  assert.ok(path.every(([, y]) => Math.abs(y) <= 0.5 * TEAR_HALF_LENGTH + 1e-9));
  assert.deepEqual(seamPath(5, 0), []);
});
