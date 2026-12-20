import test from 'node:test';
import assert from 'node:assert/strict';

import { getMatLayout, listMatLayouts } from '../../sizing/mat-layouts.mjs';
import { flatLayout } from '../board-layout.mjs';
import { CARD_UNITS, cardScaleFor } from '../card-geometry.mjs';
import { pilePose, pileThicknessPx, prizeSlotPose, stadiumPose } from '../pile-poses.mjs';

// sim at 1920×1080 (board-layout.test.mjs): iframe 1449.6 × 540.
const layout = flatLayout(getMatLayout('sim'), { w: 1449.6, h: 540 });

const close = (actual, expected, message, tolerance = 1e-9) =>
  assert.ok(Math.abs(actual - expected) <= tolerance, `${message}: ${actual} vs ${expected}`);

test('deck, discard and Lost Zone sit at their zone rect centres on both sides', () => {
  for (const side of ['self', 'opp']) {
    for (const zone of ['deck', 'discard', 'lostZone']) {
      const rect = layout[side][zone];
      const pose = pilePose(side, zone, layout);
      close(pose.x, rect.x + rect.w / 2, `${side} ${zone} x`);
      close(pose.y, rect.y + rect.h / 2, `${side} ${zone} y`);
      close(pose.widthPx, layout[side].cardBox[zone].w, `${side} ${zone} width`);
      assert.equal(pose.yawDeg, side === 'opp' ? 180 : 0, `${side} ${zone} yaw`);
    }
  }
});

test('the far deck mirrors the near deck about the seam centre', () => {
  const self = pilePose('self', 'deck', layout);
  const opp = pilePose('opp', 'deck', layout);
  close(opp.x, -self.x, 'x');
  close(opp.y, 2 * layout.depth - self.y, 'y');
});

test('unknown zones and sides have no pile pose', () => {
  assert.equal(pilePose('self', 'prizes', layout), null);
  assert.equal(pilePose('self', 'hand', layout), null);
  assert.equal(pilePose('nobody', 'deck', layout), null);
  assert.equal(pilePose('self', 'deck', null), null);
});

test('thickness: 0 / 1 / 12 layers are that many card thicknesses', () => {
  const scale = cardScaleFor(layout.self.cardBox.deck.w);
  assert.equal(pileThicknessPx(0, scale), 0);
  close(pileThicknessPx(1, scale), CARD_UNITS.t * scale, '1 layer');
  close(pileThicknessPx(12, scale), 12 * CARD_UNITS.t * scale, '12 layers');
  assert.equal(pileThicknessPx(-3, scale), 0);
  assert.equal(pileThicknessPx(Number.NaN, scale), 0);
  assert.equal(pileThicknessPx(4, 0), 0);
});

test('stadium: the layout stadium rect centre, yaw by facing', () => {
  const rect = layout.stadium;
  const self = stadiumPose({ instanceId: 7, src: 's.png', name: 'S', facing: 'self' }, layout, 'you');
  close(self.x, rect.x + rect.w / 2, 'x');
  close(self.y, rect.y + rect.h / 2, 'y');
  close(self.widthPx, rect.w, 'width');
  assert.equal(self.z, 0);
  assert.equal(self.yawDeg, 0);
  const opp = stadiumPose({ instanceId: 7, src: 's.png', name: 'S', facing: 'opp' }, layout, 'you');
  assert.equal(opp.yawDeg, 180);
  close(opp.x, self.x, 'same spot whoever played it');
  assert.equal(stadiumPose(null, layout, 'you'), null);
  assert.equal(stadiumPose({ facing: 'self' }, { ...layout, stadium: null }, 'you'), null);
});

test('prize slots 0 and 5: slot centres, prize width, slot 5 drawn on top', () => {
  const width = layout.self.cardBox.prizes.w;
  const t = CARD_UNITS.t * cardScaleFor(width);
  const first = prizeSlotPose('self', 0, layout);
  const rect0 = layout.self.prizes[0];
  close(first.x, rect0.x + rect0.w / 2, 'slot 0 x');
  close(first.y, rect0.y + rect0.h / 2, 'slot 0 y');
  close(first.widthPx, width, 'slot 0 width');
  assert.equal(first.z, 0, 'slot 0 is the bottom of the paint order');
  assert.equal(first.yawDeg, 0);
  const last = prizeSlotPose('self', 5, layout);
  const rect5 = layout.self.prizes[5];
  close(last.x, rect5.x + rect5.w / 2, 'slot 5 x');
  close(last.y, rect5.y + rect5.h / 2, 'slot 5 y');
  close(last.z, 5 * t, 'slot 5 is the top of the paint order');
  const opp = prizeSlotPose('opp', 5, layout);
  const oppRect = layout.opp.prizes[5];
  close(opp.x, oppRect.x + oppRect.w / 2, 'opp slot 5 x');
  assert.equal(opp.yawDeg, 180);
  assert.equal(prizeSlotPose('self', 6, layout), null);
  assert.equal(prizeSlotPose('self', -1, layout), null);
});

// Nihilego-GX Symbiont-GX and Xurkitree-GX Lighting-GX add Prize cards (up to 8): the 7th and 8th
// cards need slots too, inside the printed grid's box so no mat profile's table edge is crossed.
test('prize slots with 7 or 8 Prize cards: every card has a slot, rows close up inside the printed box', () => {
  const t = CARD_UNITS.t * cardScaleFor(layout.self.cardBox.prizes.w);
  for (const count of [7, 8]) {
    const poses = Array.from({ length: count }, (_, index) => prizeSlotPose('self', index, layout, count));
    assert.ok(poses.every(Boolean), `${count} Prizes: no card is left without a slot`);
    assert.equal(new Set(poses.map((pose) => `${pose.x}|${pose.y}`)).size, count, `${count} Prizes: no two cards share a spot`);
    const [row0, row1, row2, row3] = [0, 2, 4, 6].map((index) => poses[index].y);
    close(row0 - row1, row1 - row2, 'rows are evenly spaced', 1e-6);
    close(row1 - row2, row2 - row3, 'rows are evenly spaced', 1e-6);
    const printed = layout.self.prizes;
    close(row0, printed[0].y + printed[0].h / 2, 'first row stays on the printed first row', 1e-6);
    close(row3, printed[4].y + printed[4].h / 2, 'last row ends on the printed last row', 1e-6);
    for (let index = 0; index < count - 2; index += 2) {
      assert.ok(poses[index + 2].z > poses[index].z, 'a later row is drawn over the one before');
    }
    const back = poses.filter((_, index) => index % 2 === 0).map((pose) => pose.z);
    const front = poses.filter((_, index) => index % 2 === 1).map((pose) => pose.z);
    assert.ok(Math.min(...front) > Math.max(...back), 'every front-column card is drawn over every back-column card');
    close(poses[2].z - poses[0].z, t, 'each row sits one card thickness over the one before', 1e-6);
    close(poses[1].z - poses[0].z, 4 * t, 'the front column starts after the 4 back-column rows', 1e-6);
  }
});

test('prize slots: the printed six keep their slots, and a count of six or less changes nothing', () => {
  for (let index = 0; index < 6; index++) {
    const printed = prizeSlotPose('self', index, layout);
    assert.deepEqual(prizeSlotPose('self', index, layout, 6), printed);
    assert.deepEqual(prizeSlotPose('self', index, layout, 3), printed);
    const rect = layout.self.prizes[index];
    close(printed.y, rect.y + rect.h / 2, `slot ${index} y`);
  }
  assert.equal(prizeSlotPose('self', 6, layout, 6), null, 'a slot past the grid');
  assert.equal(prizeSlotPose('self', 8, layout, 8), null, '8 Prizes fill slots 0-7');
  assert.deepEqual(prizeSlotPose('self', 0, layout, Number.NaN), prizeSlotPose('self', 0, layout));
});

test('prize slots with 8 Prize cards on the far seat mirror the near seat, upside down', () => {
  const near = Array.from({ length: 8 }, (_, index) => prizeSlotPose('self', index, layout, 8));
  const far = Array.from({ length: 8 }, (_, index) => prizeSlotPose('opp', index, layout, 8));
  assert.ok(far.every(Boolean));
  for (let index = 0; index < 8; index++) {
    assert.equal(far[index].yawDeg, 180);
    close(far[index].y, layout.depth * 2 - near[index].y, `slot ${index} mirrored about the seam`, 1e-6);
    assert.equal(far[index].z, near[index].z);
  }
});

test('prize slots with 8 Prize cards stay inside the printed grid on every mat profile', () => {
  for (const { id } of listMatLayouts()) {
    const profileLayout = flatLayout(getMatLayout(id), { w: 1449.6, h: 540 });
    const box = profileLayout.self.prizes;
    const top = Math.max(...box.map((rect) => rect.y + rect.h));
    const bottom = Math.min(...box.map((rect) => rect.y));
    for (let index = 0; index < 8; index++) {
      const pose = prizeSlotPose('self', index, profileLayout, 8);
      assert.ok(pose, `${id}: slot ${index}`);
      assert.ok(pose.y >= bottom && pose.y <= top, `${id}: slot ${index} centre inside the printed Prize box`);
    }
  }
});
