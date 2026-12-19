import test from 'node:test';
import assert from 'node:assert/strict';

import { getMatLayout } from '../../sizing/mat-layouts.mjs';
import {
  benchSlotRect,
  boardWidthFrac,
  boardXBetween,
  flatLayout,
  halfFromViewport,
  hudLayoutFor,
  portraitHalf,
  portraitLayout,
  zoneExtentX,
  slotIndexAt,
  withBenchCapacity,
  benchGridGeometry,
} from '../board-layout.mjs';
import { pilePose } from '../pile-poses.mjs';
import { restClearancePx, restLengthPx, restPose } from '../../netcode/mat-fx/deck-box-math.mjs';

const close = (actual, expected, message, tolerance = 0.5) =>
  assert.ok(Math.abs(actual - expected) <= tolerance, `${message}: ${actual} vs ${expected}`);

const closeRect = (actual, expected, message) => {
  for (const key of ['x', 'y', 'w', 'h']) close(actual[key], expected[key], `${message}.${key}`);
};

// sim at 1920×1080: iframe 75.5vw × 50vh = 1449.6 × 540 (index.css .self).
// Playfield W = 1449.6, D = 540 * (1 - 0.16) = 453.6; hand strip 0.16 * 540 = 86.4.
// Flat x = CSS left - W/2; flat y = CSS bottom (both from the playfield).
const VIEWPORT = { w: 1920, h: 1080 };
const HALF = { w: 1449.6, h: 540 };
const D = 453.6;

test('halfFromViewport is the 75.5% × 50% iframe box', () => {
  const half = halfFromViewport(VIEWPORT);
  close(half.w, 1449.6, 'w', 1e-9);
  close(half.h, 540, 'h', 1e-9);
});

test('boardWidthFrac widens the board to the full viewport while the side menu is collapsed or hidden', () => {
  const classes = (...names) => ({ contains: (name) => names.includes(name) });
  assert.equal(boardWidthFrac(classes()), 0.755);
  assert.equal(boardWidthFrac(classes('side-menu-collapsed')), 1);
  assert.equal(boardWidthFrac(classes('sidebox-hidden')), 1);
  // Design 097 D1: the phone battle screen's menu is a drawer over the board, so the table takes the full width.
  assert.equal(boardWidthFrac(classes('touch-hud')), 1);
  assert.equal(boardWidthFrac(undefined), 0.755);
  close(halfFromViewport(VIEWPORT, 1).w, 1920, 'full-width w', 1e-9);
});

test('sim zone rects equal the CSS vars in px', () => {
  const layout = flatLayout(getMatLayout('sim'), HALF);
  close(layout.depth, D, 'depth', 1e-9);
  const { self } = layout;
  // --active-*: left 32.5%W = 471.12, bottom 63%D, width 35%W, height 32%D.
  closeRect(self.active, { x: 471.12 - 724.8, y: 0.63 * D, w: 507.36, h: 0.32 * D }, 'active');
  // --deck-*: right 1%W = 14.496, width 9%W = 130.464 → left 1304.64; bottom 64%D, height 28%D.
  closeRect(self.deck, { x: 579.84, y: 290.304, w: 130.464, h: 127.008 }, 'deck');
  // --discard-*: right 1%W, width 9%W, bottom 35%D, height 26%D.
  closeRect(self.discard, { x: 579.84, y: 158.76, w: 130.464, h: 117.936 }, 'discard');
  // --lost-zone-*: left 1%W, bottom 84%D, width 7%W, height 15%D.
  closeRect(self.lostZone, { x: -710.304, y: 381.024, w: 101.472, h: 68.04 }, 'lostZone');
  // .self-board: bottom 61%D, 24%W × 30%D plus #board's 5px padding each side; x not the CSS
  // left (66%W) but centred between the Active card's right edge (52.110) and the deck card's left
  // edge (579.84 + (130.464 - 90.938) / 2 = 599.603): gaps of 94.795 each side.
  closeRect(self.board, { x: 146.905, y: 276.696, w: 357.904, h: 146.08 }, 'board');
  // #stadium (parent page): bottom 43.28vh = 467.424 - 86.4 strip; left 26% of 1920 = 499.2;
  // height 13.44vh = 145.152; width height * 0.718 (--card-aspect).
  closeRect(layout.stadium, { x: -225.6, y: 381.024, w: 104.219, h: 145.152 }, 'stadium');
  // Hand cards are two strips (2 * 86.4) tall, bottom one strip below the iframe edge.
  close(self.hand.baselineY, -172.8, 'hand baseline');
  close(self.hand.width, 1449.6, 'hand width');
  // Card boxes: active height * 0.718; deck min(130.464, 127.008 * 0.716).
  closeRect(
    { x: 0, y: 0, ...self.cardBox.active },
    { x: 0, y: 0, w: 145.152 * 0.718, h: 145.152 },
    'active card'
  );
  closeRect({ x: 0, y: 0, ...self.cardBox.pile }, { x: 0, y: 0, w: 90.938, h: 127.008 }, 'pile card');
});

test('boardXBetween: even gaps to the Active card and the deck card, else the fallback', () => {
  const active = { x: -50, y: 0, w: 100, h: 100 }; // card 71.8 wide, right edge 35.9
  const deck = { x: 200, y: 0, w: 71.6, h: 100 }; // card 71.6 wide, left edge 200
  close(boardXBetween(active, deck, 100, 999), 35.9 + (200 - 35.9 - 100) / 2, 'centred');
  assert.equal(boardXBetween(active, deck, 200, 999), 999, 'too wide to fit: the fallback');
});

test('no-mat board (edge-to-edge): the Trainer board has even space to the Active card and the deck', () => {
  for (const half of [HALF, { w: 1000, h: 700 }, { w: 1900, h: 500 }]) {
    const { self } = flatLayout(getMatLayout('edge-to-edge'), half);
    const activeRight = self.active.x + self.active.w / 2 + self.cardBox.active.w / 2;
    const deckLeft = self.deck.x + (self.deck.w - self.cardBox.deck.w) / 2;
    const left = self.board.x - activeRight;
    const right = deckLeft - (self.board.x + self.board.w);
    assert.ok(left > 0, `space left of the board at ${half.w}x${half.h}`);
    close(left, right, `even gaps at ${half.w}x${half.h}`, 1e-6);
  }
});

test('sim bench slots follow the 5-column grid at --bench-gap', () => {
  const { self } = flatLayout(getMatLayout('sim'), HALF);
  // --bench-*: left 20%W = 289.92, width 60%W = 869.76, bottom 34%D, height 28%D.
  // gap 0.35vw = 5.0736; column = (869.76 - 4 * 5.0736) / 5 = 169.89312; pitch 174.96672.
  assert.equal(self.bench.length, 5);
  closeRect(self.bench[0], { x: -434.88, y: 154.224, w: 169.89312, h: 127.008 }, 'bench 0');
  closeRect(self.bench[4], { x: -434.88 + 4 * 174.96672, y: 154.224, w: 169.89312, h: 127.008 }, 'bench 4');
  close(self.bench[4].x + self.bench[4].w, -434.88 + 869.76, 'bench right edge');
});

test('a sixth bench card continues the row at the same pitch', () => {
  const layout = flatLayout(getMatLayout('sim'), HALF);
  const sixth = benchSlotRect(layout, 'self', 5);
  close(sixth.x - layout.self.bench[4].x, 174.96672, 'pitch');
  closeRect(benchSlotRect(layout, 'opp', 5), {
    x: -(sixth.x + sixth.w),
    y: 2 * D - (sixth.y + sixth.h),
    w: sixth.w,
    h: sixth.h,
  }, 'opp sixth');
});

test('sim prize slots: three rows of two overlapping cards', () => {
  const { self } = flatLayout(getMatLayout('sim'), HALF);
  // --prizes-*: left 1%W → x -710.304, bottom 35%D = 158.76, 7%W = 101.472 × 46%D = 208.656.
  // Row height 69.552; back slots span 86.33% from the left and drop 6.75% of a row.
  const top = 158.76 + 208.656;
  closeRect(self.prizes[0], { x: -710.304, y: top - 69.552 * 1.0675, w: 87.6008, h: 69.552 }, 'prize 0');
  closeRect(self.prizes[1], { x: -710.304 + 13.8712, y: top - 69.552, w: 87.6008, h: 69.552 }, 'prize 1');
  closeRect(self.prizes[5], { x: -710.304 + 13.8712, y: 158.76, w: 87.6008, h: 69.552 }, 'prize 5');
});

test('one-player prizes: aspect-locked mat box, two per row', () => {
  const { self } = flatLayout(getMatLayout('one-player'), HALF);
  // --mat-height = D; --mat-width = min(W, D * 1.9394) = 879.71184;
  // --mat-offset-x = (1449.6 - 879.71184) / 2 = 284.94408.
  // prizes left = 284.94408 + 2% * 879.71184 = 302.53832 → x -422.26168;
  // width 13.6% = 119.64081; bottom 4.5%D = 20.412; height 92.4%D = 419.1264.
  const x = -422.26168;
  const w = 119.64081;
  const rowH = 419.1264 / 3;
  closeRect(self.prizes[0], { x, y: 20.412 + 2 * rowH - rowH * 0.0675, w: w * 0.8633, h: rowH }, 'prize 0');
  closeRect(self.prizes[1], { x: x + w * 0.1367, y: 20.412 + 2 * rowH, w: w * 0.8633, h: rowH }, 'prize 1');
  closeRect(self.prizes[4], { x, y: 20.412 - rowH * 0.0675, w: w * 0.8633, h: rowH }, 'prize 4');
  // Bench gap 1.9% of min(bench width, D * aspect): bench width 65.7% * 879.71184 = 577.97068.
  const gap = 0.019 * 577.97068;
  close(self.bench[1].x - self.bench[0].x, (577.97068 - 4 * gap) / 5 + gap, 'bench pitch');
});

test('opp rects are the exact 180° images of self rects about the seam centre', () => {
  const layout = flatLayout(getMatLayout('sim'), HALF);
  const seam = layout.depth;
  const mirror = (r) => ({ x: -(r.x + r.w), y: 2 * seam - (r.y + r.h), w: r.w, h: r.h });
  for (const zone of ['active', 'deck', 'discard', 'lostZone', 'board']) {
    assert.deepEqual(layout.opp[zone], mirror(layout.self[zone]), zone);
  }
  layout.self.bench.forEach((r, i) => assert.deepEqual(layout.opp.bench[i], mirror(r), `bench ${i}`));
  layout.self.prizes.forEach((r, i) => assert.deepEqual(layout.opp.prizes[i], mirror(r), `prize ${i}`));
  assert.equal(layout.opp.hand.baselineY, 2 * seam - layout.self.hand.baselineY);
});

test('slotIndexAt hits bench slot 2 and misses outside', () => {
  const layout = flatLayout(getMatLayout('sim'), HALF);
  const slot = layout.self.bench[2];
  const centre = { x: slot.x + slot.w / 2, y: slot.y + slot.h / 2 };
  assert.equal(slotIndexAt(layout, 'self', 'bench', centre), 2);
  assert.equal(slotIndexAt(layout, 'self', 'bench', { x: centre.x, y: slot.y - 10 }), -1);
  const gapX = layout.self.bench[0].x + layout.self.bench[0].w + 2;
  assert.equal(slotIndexAt(layout, 'self', 'bench', { x: gapX, y: centre.y }), -1);
  const opp = layout.opp.bench[2];
  assert.equal(slotIndexAt(layout, 'opp', 'bench', { x: opp.x + 1, y: opp.y + 1 }), 2);
  assert.equal(slotIndexAt(layout, 'self', 'active', { x: 0, y: 300 }), 0);
  assert.equal(slotIndexAt(layout, 'self', 'nope', centre), -1);
  assert.equal(slotIndexAt(layout, 'self', 'bench', null), -1);
});

test('slotIndexAt gives overlapping prizes to the card drawn on top', () => {
  const layout = flatLayout(getMatLayout('sim'), HALF);
  const front = layout.self.prizes[1];
  assert.equal(slotIndexAt(layout, 'self', 'prizes', { x: front.x + 5, y: front.y + front.h / 2 }), 1);
  const back = layout.self.prizes[0];
  assert.equal(slotIndexAt(layout, 'self', 'prizes', { x: back.x + 2, y: back.y + back.h / 2 }), 0);
});

test('stadium vh resolve against an explicit viewport', () => {
  const layout = flatLayout(getMatLayout('sim'), HALF, { viewport: { w: 1920, h: 1200 } });
  // 43.28vh of 1200 = 519.36, minus the 86.4 hand strip; height 13.44vh = 161.28.
  close(layout.stadium.y, 432.96, 'stadium y');
  close(layout.stadium.h, 161.28, 'stadium h');
});

// Eternal Zone / Sky Field: more than five Benched Pokémon lay out as 2 rows of 4 in the same area.
test('withBenchCapacity (sim, no free room): a side above five gets a 4x2 grid inside its Bench area', () => {
  const base = flatLayout(getMatLayout('sim'), HALF);
  const grid = withBenchCapacity(base, { self: 8, opp: 5 });
  assert.equal(grid.opp, base.opp, 'a five-slot side is untouched');
  assert.equal(grid.self.bench.length, 8);
  const area = (rects) => ({
    x0: Math.min(...rects.map((r) => r.x)),
    x1: Math.max(...rects.map((r) => r.x + r.w)),
    y0: Math.min(...rects.map((r) => r.y)),
    y1: Math.max(...rects.map((r) => r.y + r.h)),
  });
  const before = area(base.self.bench);
  const after = area(grid.self.bench);
  for (const key of ['x0', 'x1', 'y0', 'y1']) assert.ok(Math.abs(before[key] - after[key]) < 1e-6, key);
  // Two rows of four, the row nearer the Active Spot first.
  const rows = [...new Set(grid.self.bench.map((r) => r.y))];
  assert.equal(rows.length, 2);
  const activeCentre = base.self.active.y + base.self.active.h / 2;
  const [first, second] = [grid.self.bench[0].y, grid.self.bench[4].y];
  assert.ok(Math.abs(first - activeCentre) < Math.abs(second - activeCentre), 'first row is nearer the Active');
  // Cards shrink to a cell; slot 9+ still continues the last row.
  assert.ok(grid.self.cardBox.bench.h <= grid.self.bench[0].h + 1e-6);
  assert.ok(grid.self.cardBox.bench.w <= grid.self.bench[0].w + 1e-6);
  assert.ok(grid.self.cardBox.bench.h < base.self.cardBox.bench.h);
  assert.equal(grid.self.cardBox.active, base.self.cardBox.active);
});

test('withBenchCapacity: no capacities, or five, leaves the layout as it is', () => {
  const base = flatLayout(getMatLayout('sim'), HALF);
  assert.equal(withBenchCapacity(base), base);
  assert.equal(withBenchCapacity(base, { self: 5, opp: null }), base);
  assert.equal(withBenchCapacity(null), null);
});

// The no-mat board (edge-to-edge): free room toward the Active Spot, up to the Trainer board.
test('benchGridGeometry grows the Bench toward the Active Spot, short of the zones in its columns', () => {
  const base = flatLayout(getMatLayout('edge-to-edge'), HALF);
  const seat = base.self;
  const grid = benchGridGeometry(seat);
  const bench = {
    y0: Math.min(...seat.bench.map((r) => r.y)),
    y1: Math.max(...seat.bench.map((r) => r.y + r.h)),
  };
  const nearActive = grid.nearFirst ? grid.area.y : grid.area.y + grid.area.h;
  assert.ok(grid.area.h > bench.y1 - bench.y0, 'the grid grew');
  assert.ok(grid.area.h <= 2 * (bench.y1 - bench.y0) + 1e-6, 'at most doubled');
  for (const id of ['active', 'board']) {
    const r = seat[id];
    const overlaps = r.x < grid.area.x + grid.area.w && r.x + r.w > grid.area.x;
    if (!overlaps) continue;
    const clear = grid.nearFirst ? nearActive >= r.y + r.h : nearActive <= r.y;
    assert.ok(clear, `${id} stays clear of the grid`);
  }
  // Bigger cards than splitting the five-slot area in two.
  assert.ok(grid.card.h > ((bench.y1 - bench.y0) / 2) * 1.2);
  const flipped = withBenchCapacity(base, { self: 8, opp: 8 });
  assert.equal(flipped.opp.bench.length, 8);
});

// The Lost Zone leaves the mat for the table band on the viewer's right, against the seam (where
// the Lost Zone panel sits), when an aspect profile leaves room: both seats, clear of the mat and the
// table edge; the deck box resting in the same band moves off it (deck-box-math restPose `clear`).
test('flatLayout puts the Lost Zone off the mat in the right band at the seam, clear of the deck box', () => {
  for (const viewport of [VIEWPORT, { w: 1280, h: 720 }, { w: 1366, h: 768 }]) {
    for (const id of ['one-player', 'two-player', 'edge-to-edge']) {
      const profile = getMatLayout(id);
      const half = halfFromViewport(viewport);
      const layout = flatLayout(profile, half);
      const W = half.w;
      const matW = Math.min(W, layout.depth * profile.aspectRatio);
      const lz = layout.self.lostZone;
      const at = `${id} @ ${viewport.w}`;
      assert.ok(lz.x >= matW / 2 + 10, `${at}: right of the mat`);
      assert.ok(lz.x + lz.w <= W / 2 - 10, `${at}: on the table`);
      // Against the seam, with room there for its count label and the opponent's.
      close(lz.y + lz.h, layout.depth - 10 - 0.2 * lz.h, `${at}: against the seam`);
      const { cardBox } = layout.self;
      close(cardBox.lostZone.w, cardBox.discard.w, `${at}: discard-sized w`);
      close(cardBox.lostZone.h, cardBox.discard.h, `${at}: discard-sized h`);
      // The opponent's stays on the viewer's right too, level with theirs across the seam.
      closeRect(layout.opp.lostZone, { ...lz, y: 2 * layout.depth - (lz.y + lz.h) }, `${at}: opponent`);
      assert.equal(slotIndexAt(layout, 'self', 'lostZone', { x: lz.x + lz.w / 2, y: lz.y + lz.h / 2 }), 0);

      const rest = restPose({
        deck: pilePose('self', 'deck', layout),
        art: { x0: -matW / 2, x1: matW / 2 },
        table: { x0: -W / 2, x1: W / 2 },
        clear: lz,
      });
      assert.ok(rest, `${at}: the deck box rests in the band`);
      const boxHalfY = restLengthPx(rest.scale) / 2;
      assert.ok(rest.y + boxHalfY <= lz.y - restClearancePx(rest.scale) + 1e-6, `${at}: the deck box rests below it`);
      assert.ok(rest.y - boxHalfY >= 0, `${at}: the deck box stays on its half`);
    }
  }
});

test('flatLayout keeps the Lost Zone on the mat when the profile leaves no band', () => {
  for (const id of ['sim', 'edge-to-edge-two-player']) {
    const layout = flatLayout(getMatLayout(id), HALF);
    const lz = layout.self.lostZone;
    assert.ok(lz.x < 0, `${id}: the profile's top-left zone`);
    closeRect(layout.opp.lostZone, { x: -(lz.x + lz.w), y: 2 * layout.depth - (lz.y + lz.h), w: lz.w, h: lz.h }, `${id}: mirrored`);
  }
  // A one-player mat filling the whole width leaves no band either.
  const narrow = { w: 600, h: 540 };
  const layout = flatLayout(getMatLayout('one-player'), narrow);
  assert.ok(layout.self.lostZone.x < 0, 'on the mat');
});

// Design 097: the phone HUD's layouts.
test('hudLayoutFor: null on desktop, landscape or portrait on the phone HUD', () => {
  const classes = (...names) => ({ contains: (name) => names.includes(name) });
  assert.equal(hudLayoutFor(classes()), null);
  assert.equal(hudLayoutFor(classes('hud-portrait')), null, 'the orientation class alone is not the HUD');
  assert.equal(hudLayoutFor(classes('touch-hud', 'hud-landscape')), 'landscape');
  assert.equal(hudLayoutFor(classes('touch-hud', 'hud-portrait')), 'portrait');
  assert.equal(hudLayoutFor(undefined), null);
});

test('flatLayout hud landscape: TCG Live flat hand, 22.7% of the screen tall, centre 1% above the bottom edge', () => {
  const half = { w: 844, h: 195 };
  const phone = flatLayout(getMatLayout('sim'), half, { viewport: { w: 844, h: 390 }, hud: 'landscape' });
  const plain = flatLayout(getMatLayout('sim'), half, { viewport: { w: 844, h: 390 } });
  const hand = phone.self.hand;
  close(phone.self.cardBox.hand.h, 0.227 * 390, 'card height', 0.01);
  close(phone.self.cardBox.hand.w, 0.227 * 390 * 0.718, 'card width', 0.01);
  assert.equal(hand.style, 'flat');
  close(hand.gap, 0.012 * 390, 'gap', 0.01);
  close(hand.margin, 0.0347 * 390, 'margin', 0.01);
  close(hand.edgeY, plain.self.hand.edgeY, 'the screen edge does not move');
  const centre = hand.baselineY + phone.self.cardBox.hand.h / 2;
  close(centre - hand.edgeY, 0.01 * 390, 'card centre 1% of the height above the edge', 0.01);
  assert.deepEqual(phone.self.active, plain.self.active, 'the field is unchanged');
  assert.equal(phone.opp.hand.style, 'flat', 'the mirrored seat keeps the style');
  close(phone.opp.hand.edgeY, 2 * phone.depth - hand.edgeY, 'opp edge mirrored');
});

test('flatLayout without hud keeps the fanned DOM-strip hand', () => {
  const plain = flatLayout(getMatLayout('sim'), { w: 844, h: 195 }, { viewport: { w: 844, h: 390 } });
  assert.equal(plain.self.hand.style, undefined);
  close(plain.self.cardBox.hand.h, 2 * 0.16 * 195, 'two strips tall', 0.01);
});

for (const profileId of ['sim', 'one-player', 'two-player', 'edge-to-edge']) {
  test(`portraitHalf (${profileId}): nothing past a 390 px width, no Bench overlap, table within 60% of the height`, () => {
    const profile = getMatLayout(profileId);
    const viewport = { w: 390, h: 844 };
    const fitsAt = (h) => {
      const layout = flatLayout(profile, { w: 390, h }, { viewport: { w: 390, h: 2 * h } });
      const { min, max } = zoneExtentX(layout);
      return max - min <= 390 + 1e-6 && layout.self.cardBox.bench.w <= layout.self.benchPitch + 1e-6;
    };
    const half = portraitHalf(profile, viewport);
    assert.equal(half.w, 390);
    assert.ok(2 * half.h <= 0.6 * 844 + 1e-6, `table ${2 * half.h} tall`);
    assert.ok(half.h > 60, `a usable table, not a collapsed one (${half.h})`);
    assert.ok(fitsAt(half.h), 'the chosen table fits');
    const capped = 2 * half.h >= 0.6 * 844 - 1e-6;
    assert.ok(capped || !fitsAt(half.h * 1.02), 'the search found the tallest fit');
  });
}

test('portraitLayout: flat hands sized by the width on the screen edges of a 1:1 centred camera', () => {
  const viewport = { w: 390, h: 844 };
  const layout = portraitLayout(getMatLayout('sim'), viewport);
  const box = layout.self.cardBox.hand;
  close(box.w, 390 / 6, 'six cards across', 0.01);
  close(box.h, 390 / 6 / 0.718, 'card height by aspect', 0.01);
  close(layout.self.hand.edgeY, layout.depth - 844 / 2, 'near hand on the bottom edge');
  close(layout.opp.hand.edgeY, layout.depth + 844 / 2, 'far hand on the top edge');
  close((layout.self.hand.edgeY - layout.self.hand.baselineY) / box.h, 0.3, '30% of each card below the edge', 1e-9);
  assert.equal(layout.self.hand.style, 'flat');
  close(layout.self.hand.width, 390, 'row width');
  assert.deepEqual(layout.opp.cardBox.hand, box);
});

test('portraitHalf/portraitLayout: zero or NaN screens give an empty table, never NaN', () => {
  for (const viewport of [{ w: 0, h: 0 }, { w: NaN, h: 844 }, { w: 390, h: -1 }, undefined]) {
    assert.deepEqual(portraitHalf(getMatLayout('sim'), viewport), { w: 0, h: 0 });
    const layout = portraitLayout(getMatLayout('sim'), viewport);
    assert.ok(Number.isFinite(layout.self.hand.edgeY) && Number.isFinite(layout.self.cardBox.hand.w));
  }
});

test('zoneExtentX: empty layout has no extent', () => {
  assert.deepEqual(zoneExtentX(null), { min: 0, max: 0 });
});
