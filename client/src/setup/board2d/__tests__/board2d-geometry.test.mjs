import test from 'node:test';
import assert from 'node:assert/strict';

import {
  CARD_HEIGHT_PER_WIDTH,
  boxBounds,
  boxPoint,
  cardBox,
  flatRectToScreen,
  matHalves,
  paintOrder,
  pileBox,
  pointInBox,
  screenFrame,
  smallCardSrc,
  toScreen,
  zonePlanesOnScreen,
} from '../board2d-geometry.mjs';
import { flatLayout, halfFromViewport, portraitLayout } from '../../board3d/board-layout.mjs';

const near = (actual, expected, label) => assert.ok(Math.abs(actual - expected) < 1e-6, `${label}: ${actual} ≠ ${expected}`);

const landscapeView = { w: 844, h: 390 };
const portraitView = { w: 390, h: 844 };
const landscape = () => flatLayout(null, halfFromViewport(landscapeView, 1), { viewport: landscapeView, hud: 'landscape' });

test('screenFrame: null without a layout or a real viewport', () => {
  assert.equal(screenFrame({ layout: null, viewport: landscapeView }), null);
  assert.equal(screenFrame({ layout: landscape(), viewport: { w: 0, h: 390 } }), null);
  assert.equal(screenFrame({ layout: landscape(), viewport: { w: Number.NaN, h: 390 } }), null);
});

test('landscape phone: the near hand edge is the screen bottom, the far one the top, the seam the centre line', () => {
  const layout = landscape();
  const frame = screenFrame({ layout, viewport: landscapeView });
  near(toScreen(frame, 0, layout.depth).y, landscapeView.h / 2, 'seam');
  near(toScreen(frame, 0, 0).x, landscapeView.w / 2, 'column centre');
  near(toScreen(frame, 0, layout.self.hand.edgeY).y, landscapeView.h, 'near hand edge');
  near(toScreen(frame, 0, layout.opp.hand.edgeY).y, 0, 'far hand edge');
});

test('portrait phone: the near hand row rides the screen bottom, the far one the top', () => {
  const layout = portraitLayout(null, portraitView);
  const frame = screenFrame({ layout, viewport: portraitView });
  near(toScreen(frame, 0, layout.self.hand.edgeY).y, portraitView.h, 'near hand edge');
  near(toScreen(frame, 0, layout.opp.hand.edgeY).y, 0, 'far hand edge');
});

test('every zone of both seats is on screen, landscape and portrait', () => {
  for (const [layout, viewport] of [
    [landscape(), landscapeView],
    [portraitLayout(null, portraitView), portraitView],
  ]) {
    const frame = screenFrame({ layout, viewport });
    const planes = zonePlanesOnScreen(frame, layout).filter((plane) => plane.zone !== 'hand');
    assert.ok(planes.length >= 15, `zones: ${planes.length}`);
    for (const { key, rect } of planes) {
      assert.ok(rect.left >= -0.5 && rect.top >= -0.5, `${key} starts on screen (${rect.left}, ${rect.top})`);
      assert.ok(rect.left + rect.width <= viewport.w + 0.5, `${key} ends inside the width`);
      assert.ok(rect.top + rect.height <= viewport.h + 0.5, `${key} ends inside the height`);
    }
  }
});

test('the board column: a side menu narrows it and shifts its centre', () => {
  const layout = landscape();
  const frame = screenFrame({ layout, viewport: { w: 1000, h: 600 }, column: { left: 0, width: 755 } });
  assert.equal(frame.cx, 377.5);
  assert.equal(frame.cy, 300);
});

test('flatRectToScreen: a flat rect y up becomes a client rect y down', () => {
  const frame = { cx: 100, cy: 200, depth: 50 };
  assert.deepEqual(flatRectToScreen(frame, { x: -10, y: 0, w: 20, h: 30 }), { left: 90, top: 220, width: 20, height: 30 });
});

test('cardBox: centre on screen, card height from its width; null for a bad pose', () => {
  const frame = { cx: 100, cy: 200, depth: 50 };
  const box = cardBox(frame, { x: 10, y: 50, yawDeg: 90, widthPx: 40 });
  assert.deepEqual({ cx: box.cx, cy: box.cy, w: box.w, yawDeg: box.yawDeg }, { cx: 110, cy: 200, w: 40, yawDeg: 90 });
  near(box.h, 40 * CARD_HEIGHT_PER_WIDTH, 'height');
  assert.equal(cardBox(frame, { x: 0, y: 0, widthPx: 0 }), null);
  assert.equal(cardBox(frame, null), null);
  assert.equal(cardBox(null, { x: 0, y: 0, widthPx: 10 }), null);
});

test('boxBounds: a quarter turn swaps width and height; a half turn keeps them', () => {
  const box = { cx: 50, cy: 50, w: 20, h: 40, yawDeg: 90 };
  const turned = boxBounds(box);
  near(turned.width, 40, 'width');
  near(turned.height, 20, 'height');
  near(turned.left, 30, 'left');
  const flipped = boxBounds({ ...box, yawDeg: 180 });
  near(flipped.width, 20, 'flipped width');
  near(flipped.height, 40, 'flipped height');
});

test('pointInBox: follows the turn; rejects bad points', () => {
  const upright = { cx: 0, cy: 0, w: 20, h: 40, yawDeg: 0 };
  assert.equal(pointInBox(upright, 0, 19), true);
  assert.equal(pointInBox(upright, 15, 0), false);
  const sideways = { ...upright, yawDeg: 90 };
  assert.equal(pointInBox(sideways, 15, 0), true);
  assert.equal(pointInBox(sideways, 0, 15), false);
  assert.equal(pointInBox(upright, Number.NaN, 0), false);
});

test('boxPoint: the card top is up the screen for the near seat and down it for the far seat', () => {
  const box = { cx: 0, cy: 0, w: 20, h: 40, yawDeg: 0 };
  const top = boxPoint(box, 0, 0.5);
  near(top.y, -20, 'near top');
  const far = boxPoint({ ...box, yawDeg: 180 }, 0, 0.5);
  near(far.y, 20, 'far top');
  const right = boxPoint({ ...box, yawDeg: 90 }, 0.5, 0);
  near(right.y, 10, 'a quarter turn sends the right edge down');
});

test('pileBox: the far deck sits mirrored across the seam', () => {
  const layout = landscape();
  const frame = screenFrame({ layout, viewport: landscapeView });
  const mine = pileBox(frame, 'self', 'deck', layout);
  const theirs = pileBox(frame, 'opp', 'deck', layout);
  near(mine.cx + theirs.cx, landscapeView.w, 'mirrored across');
  near(mine.cy + theirs.cy, landscapeView.h, 'mirrored down');
  assert.equal(theirs.yawDeg, 180);
  assert.equal(pileBox(frame, 'self', 'hand', layout), null);
});

test('paintOrder: hands over the field, then by height, ties in model order', () => {
  const order = paintOrder([
    { id: 1, zone: 'hand', z: 0 },
    { id: 2, zone: 'active', z: 3 },
    { id: 3, zone: 'active', z: 1 },
    { id: 4, zone: 'bench', z: 1 },
  ]);
  assert.deepEqual(order, [3, 4, 2, 1]);
  assert.deepEqual(paintOrder(null), []);
});

test('matHalves: two halves, the far one turned; a full-size mat is one plane, turned when flipped', () => {
  const layout = landscape();
  const halves = matHalves(layout, { src: 'near.png', farSrc: 'far.png', fit: 'cover' });
  assert.deepEqual(halves.map((half) => [half.key, half.rotateDeg, half.src]), [
    ['self', 0, 'near.png'],
    ['opp', 180, 'far.png'],
  ]);
  near(halves[1].plane.y, layout.depth, 'far half starts at the seam');
  const full = matHalves(layout, { src: 'table.png', mode: 'two-player', flip: true });
  assert.equal(full.length, 1);
  assert.equal(full[0].rotateDeg, 180);
  near(full[0].plane.h, 2 * layout.depth, 'both playfields');
  assert.deepEqual(matHalves(null, {}), []);
});

test('matHalves: a contain mat box follows its art; an aspect box is centred', () => {
  const layout = landscape();
  const [half] = matHalves(layout, { src: 'a.png', fit: 'contain', imageAspect: 1 });
  const planeAspect = half.plane.w / half.plane.h;
  near((half.box.x1 - half.box.x0) * planeAspect, 1, 'box as wide as tall');
  near(half.box.x0 + half.box.x1, 1, 'centred');
});

test('smallCardSrc: small prints for the hosts that have them; others unchanged', () => {
  assert.equal(smallCardSrc('https://images.pokemontcg.io/sv1/12_hires.png'), 'https://images.pokemontcg.io/sv1/12.png');
  assert.equal(smallCardSrc('https://assets.tcgdex.net/en/sv/sv01/012/high.webp'), 'https://assets.tcgdex.net/en/sv/sv01/012/low.webp');
  assert.equal(smallCardSrc('/src/assets/custom-sets/customhb/001/high.webp'), '/src/assets/custom-sets/customhb/001/low.webp');
  assert.equal(smallCardSrc('/api/card-image?url=x%2Fhigh.webp'), '/api/card-image?url=x%2Fhigh.webp');
  assert.equal(smallCardSrc('https://example.com/card.png'), 'https://example.com/card.png');
  assert.equal(smallCardSrc(''), null);
  assert.equal(smallCardSrc(null), null);
});
