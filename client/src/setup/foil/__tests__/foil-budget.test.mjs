// The phone HUD's foil budget: pickers and carousels of foil cards reloaded the tab on phones (memory).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { foilPixelRatio, listFoilMounts, plainListSlides } from '../foil-budget.mjs';

test('listFoilMounts: card lists mount live foil on desktop, never on the phone HUD', () => {
  assert.equal(listFoilMounts({ touchHud: false }), true);
  assert.equal(listFoilMounts({ touchHud: true }), false);
  assert.equal(listFoilMounts(), true);
});

test('foilPixelRatio: the device ratio on desktop; capped at 2 on the phone HUD', () => {
  assert.equal(foilPixelRatio({ devicePixelRatio: 3, touchHud: false }), 3);
  assert.equal(foilPixelRatio({ devicePixelRatio: 3, touchHud: true }), 2);
  assert.equal(foilPixelRatio({ devicePixelRatio: 1.5, touchHud: true }), 1.5);
  assert.equal(foilPixelRatio({ devicePixelRatio: 0, touchHud: true }), 1);
  assert.equal(foilPixelRatio({ devicePixelRatio: NaN }), 1);
  assert.equal(foilPixelRatio(), 1);
});

// card-picker.js and tcgl-foil-view.js need a browser to import; their wiring is checked in source.
import { readFileSync } from 'node:fs';
const source = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');

test('picker and carousel slides ask the budget before mounting foil; backings ask it for their pixel ratio', () => {
  const picker = source('../../image-logic/card-picker.js');
  const slideHolo = picker.slice(picker.indexOf('const buildSlideHolo'), picker.indexOf('export const buildSlideContent'));
  assert.match(slideHolo, /mountFoil: listFoilMounts\(\{ touchHud: isTouchHud\(document\.body\?\.classList\) \}\)/);
  assert.match(source('../tcgl-foil-view.js'), /foilPixelRatio\(\{ devicePixelRatio: win\.devicePixelRatio, touchHud: isTouchHud\(/);
});

// "It still refreshed on picker opening": a holo card per slide (3D layer + four blend layers at DPR 3) was the
// other half of the cost. Lists draw plain images on the phone HUD; the list call site asks the budget.
test('plainListSlides: holo cards in lists on desktop, plain images on the phone HUD', () => {
  assert.equal(plainListSlides({ touchHud: false }), false);
  assert.equal(plainListSlides({ touchHud: true }), true);
  assert.equal(plainListSlides(), false);
  const picker = source('../../image-logic/card-picker.js');
  assert.match(picker, /plain: plainListSlides\(\{ touchHud: isTouchHud\(document\.body\.classList\) \}\)/);
  assert.match(picker, /if \(plain\) return \{ node: plainSlideImage\(card, src\), holoWrapper: null \};/);
});

test('touch-hud.css drops the backdrop blur of the full-screen overlays over the board', () => {
  const css = source('../../../css/touch-hud.css');
  assert.match(css, /body\.touch-hud \.choice-modal-overlay,\s*body\.touch-hud \.game-end-modal-overlay \{[^}]*backdrop-filter: none;/);
});
