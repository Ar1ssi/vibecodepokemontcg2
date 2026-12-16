import { test } from 'node:test';
import assert from 'node:assert/strict';
import { benchSlotRect, flatLayout, withBenchCapacity } from '../board-layout.mjs';
import { environmentFootprints } from '../stadium-environment-layout.mjs';
import { tableBounds } from '../table-uv.mjs';
import { getMatLayout } from '../../sizing/mat-layouts.mjs';
import { NO_MAT_LAYOUT_ID } from '../../sizing/mat-spec.mjs';
import {
  CONTACT_GLOW,
  CUE_TEXT,
  REST_GLOW,
  SWAP_OFF_MS,
  SWAP_ON_BEATS,
  SWAP_ON_MS,
  TURN_MIN,
  createZoneRoleState,
  cueAt,
  cueGeometry,
  cueLayout,
  frameRectAt,
  labelSize,
  restingCue,
  swapOffCue,
  swapOnCue,
  transitionMs,
} from '../zone-role-cue.mjs';

const PROFILES = [NO_MAT_LAYOUT_ID, 'sim', 'one-player', 'two-player', 'edge-to-edge-two-player'];
const layouts = PROFILES.map((profile) => flatLayout(getMatLayout(profile), { w: 1449.6, h: 540 }));
const overlaps = (a, b) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

test('cueLayout: frames round the Bench cards and the Active card; labels touch no card, frame or other label', () => {
  for (const layout of layouts) {
    const { slabs, flats } = environmentFootprints(layout);
    const table = tableBounds(layout);
    const cues = cueLayout(layout);
    const pills = [];
    for (const side of ['self', 'opp']) {
      const geometry = cues[side];
      assert.ok(geometry, side);
      const { row, spot, rowLabel, spotLabel, fontPx } = geometry;
      assert.ok(fontPx > 8 && fontPx < 30, `font ${fontPx}`);
      for (const [index] of layout[side].bench.entries()) {
        const slot = benchSlotRect(layout, side, index);
        assert.ok(slot.x + slot.w / 2 > row.x && slot.x + slot.w / 2 < row.x + row.w, `${side} slot ${index} inside the row frame`);
      }
      const active = layout[side].active;
      assert.ok(active.x + active.w / 2 > spot.x && active.x + active.w / 2 < spot.x + spot.w);
      for (const [label, text] of [[rowLabel, CUE_TEXT.row], [spotLabel, CUE_TEXT.spot]]) {
        const size = labelSize(text, fontPx);
        const box = { x: label.x - size.w / 2, y: label.y - size.h / 2, w: size.w, h: size.h };
        const where = `${layout.profile ?? ''} ${side} ${text} at (${label.x | 0}, ${label.y | 0})`;
        for (const rect of [...slabs, ...flats, row, spot]) assert.ok(!overlaps(box, rect), `${where} touches ${JSON.stringify(rect)}`);
        for (const other of pills) assert.ok(!overlaps(box, other), `${where} touches another label`);
        assert.ok(box.x >= table.x && box.x + box.w <= table.x + table.w && box.y >= table.y && box.y + box.h <= table.y + table.h, `${where} off the table`);
        pills.push(box);
      }
    }
  }
});

test('cueLayout: with room, each label lies in the gap between the two frames, beside its own', () => {
  const { self, opp } = cueLayout(layouts[0]);
  for (const { row, spot, rowLabel, spotLabel } of [self, opp]) {
    const rowCentre = row.y + row.h / 2;
    const spotCentre = spot.y + spot.h / 2;
    const lo = Math.min(rowCentre, spotCentre);
    const hi = Math.max(rowCentre, spotCentre);
    for (const label of [rowLabel, spotLabel]) assert.ok(label.y > lo && label.y < hi);
    assert.ok(Math.abs(rowLabel.y - rowCentre) < Math.abs(spotLabel.y - rowCentre));
    assert.equal(rowLabel.x, row.x + row.w / 2);
  }
});

test('cueGeometry: the row frame spans a widened Bench (Sky Field, 8 slots)', () => {
  const layout = withBenchCapacity(layouts[0], { self: 8, opp: null });
  const wide = cueGeometry(layout, 'self');
  const normal = cueGeometry(layouts[0], 'self');
  assert.ok(wide.row.w * wide.row.h > normal.row.w * normal.row.h * 0.99);
});

test('cueGeometry is null without a layout or a side', () => {
  assert.equal(cueGeometry(null, 'self'), null);
  assert.equal(cueGeometry({ self: { active: null, bench: [] } }, 'self'), null);
});

test('frameRectAt runs from the spot frame (0) to the row frame (1), clamped', () => {
  const geometry = cueGeometry(layouts[0], 'self');
  const near = (a, b) => ['x', 'y', 'w', 'h'].every((key) => Math.abs(a[key] - b[key]) < 1e-9);
  assert.ok(near(frameRectAt(geometry, 0), geometry.spot));
  assert.ok(near(frameRectAt(geometry, 1), geometry.row));
  assert.ok(near(frameRectAt(geometry, 2), geometry.row));
  const mid = frameRectAt(geometry, 0.5);
  assert.ok(mid.w > geometry.spot.w && mid.w < geometry.row.w);
});

test('restingCue: everything shown on a swapped side, nothing on another', () => {
  const on = restingCue(true);
  assert.equal(on.front.at, 1);
  assert.equal(on.reserve.at, 0);
  assert.equal(on.front.glow, REST_GLOW);
  assert.equal(on.rowLabel.alpha, 1);
  const off = restingCue(false);
  for (const part of [off.front, off.reserve, off.rowLabel, off.spotLabel]) assert.equal(part.alpha, 0);
});

test('swapOnCue: gathers on the spot, crosses turning over, lands brightest, settles to rest', () => {
  const start = swapOnCue(0);
  assert.equal(start.front.at, 0);
  assert.equal(start.front.alpha, 0);
  const gathered = swapOnCue(SWAP_ON_BEATS.gather);
  assert.equal(gathered.front.at, 0);
  assert.ok(gathered.front.alpha > 0.99);
  const mid = swapOnCue((SWAP_ON_BEATS.gather + SWAP_ON_BEATS.land) / 2);
  assert.ok(Math.abs(mid.front.flip - TURN_MIN) < 0.05, `turned over, never edge-on, mid-crossing: ${mid.front.flip}`);
  assert.ok(mid.front.at > 0.4 && mid.front.at < 0.6);
  assert.ok(Math.abs(mid.front.at + mid.reserve.at - 1) < 1e-9, 'the frames cross each other');
  const contact = swapOnCue(SWAP_ON_BEATS.land);
  assert.equal(contact.front.at, 1);
  assert.ok(Math.abs(contact.front.glow - CONTACT_GLOW) < 1e-9);
  assert.equal(contact.rowLabel.alpha, 0, 'labels come after the contact');
  // The contact is the brightest frame of the scene.
  for (let ms = 0; ms <= SWAP_ON_MS; ms += 10) assert.ok(swapOnCue(ms).front.glow <= CONTACT_GLOW + 1e-9);
  assert.ok(swapOnCue(SWAP_ON_BEATS.labelsTo + 100).rowLabel.alpha > 0.99);
  assert.deepEqual(swapOnCue(SWAP_ON_MS), restingCue(true));
  assert.ok(Math.abs(swapOnCue(SWAP_ON_MS - 1).front.glow - REST_GLOW) < 0.05, 'the light has settled by the end');
});

test('swapOffCue: labels turn away first, the frames cross home and fade before they arrive', () => {
  assert.ok(swapOffCue(0).front.alpha > 0.99);
  assert.ok(swapOffCue(160).rowLabel.alpha < 0.01);
  const late = swapOffCue(SWAP_OFF_MS - 10);
  assert.ok(late.front.alpha < 0.1);
  assert.ok(late.front.at < 0.05);
  assert.deepEqual(swapOffCue(SWAP_OFF_MS), restingCue(false));
});

test('transitionMs and cueAt', () => {
  assert.equal(transitionMs(false, true), SWAP_ON_MS);
  assert.equal(transitionMs(true, false), SWAP_OFF_MS);
  assert.equal(transitionMs(true, true), 0);
  assert.deepEqual(cueAt({ shown: true, transition: null }, 5), { pose: restingCue(true), running: false });
  const running = cueAt({ shown: true, transition: { to: true, startedAt: 100 } }, 400);
  assert.equal(running.running, true);
  assert.deepEqual(running.pose, swapOnCue(300));
  assert.equal(cueAt({ shown: true, transition: { to: true, startedAt: 100 } }, 100 + SWAP_ON_MS).running, false);
});

test('createZoneRoleState: an unheld side follows the view at once (a join, a reconnect)', () => {
  const state = createZoneRoleState();
  state.setTarget({ self: true, opp: false });
  assert.equal(state.current().self.shown, true);
  assert.equal(state.frame(0).self.running, false);
  assert.deepEqual(state.frame(0).self.pose, restingCue(true));
  state.setTarget({ self: false, opp: false });
  assert.deepEqual(state.frame(0).self.pose, restingCue(false));
});

test('createZoneRoleState: a held side keeps what it showed until its scene plays, then crosses', () => {
  const state = createZoneRoleState();
  state.hold(['self', 'opp']);
  state.setTarget({ self: true, opp: true });
  assert.deepEqual(state.frame(0).self.pose, restingCue(false), 'held: no jump ahead of the scene');
  assert.equal(state.play(1000), SWAP_ON_MS);
  assert.equal(state.frame(1300).self.running, true);
  assert.equal(state.frame(1300).opp.running, true);
  assert.deepEqual(state.frame(1000 + SWAP_ON_MS).self.pose, restingCue(true));
  assert.equal(state.play(5000), 0, 'nothing held: nothing plays');
  state.hold(['self']);
  state.setTarget({ self: false, opp: true });
  assert.equal(state.play(6000), SWAP_OFF_MS);
});

test('createZoneRoleState: settle (a dropped scene) snaps every side to the view', () => {
  const state = createZoneRoleState();
  state.hold(['opp']);
  state.setTarget({ self: false, opp: true });
  state.settle();
  assert.deepEqual(state.frame(0).opp.pose, restingCue(true));
  assert.equal(state.play(10), 0);
  state.hold(['bogus', 'self']);
  assert.equal(state.current().self.held, true);
});
