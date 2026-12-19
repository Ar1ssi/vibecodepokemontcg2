import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chooseCardHeight, chooseCardWidth, touchPeekCounts } from '../card-picker-layout.mjs';

test('phone landscape (390) reserves 150 px', () => {
  assert.equal(chooseCardHeight(390), 240);
});

test('500 is still the phone branch, 501 the desktop branch', () => {
  assert.equal(chooseCardHeight(500), 350);
  assert.equal(chooseCardHeight(501), 181);
});

test('desktop heights keep max(180, vh - 320)', () => {
  assert.equal(chooseCardHeight(900), 580);
  assert.equal(chooseCardHeight(1080), 760);
});

test('tiny viewports floor at 140', () => {
  assert.equal(chooseCardHeight(200), 140);
});

test('desktop keeps 28 % of the playmat, capped at 220', () => {
  assert.equal(chooseCardWidth({ playmatW: 412, cardWFromH: 400 }), 412 * 0.28);
  assert.equal(chooseCardWidth({ playmatW: 1600, cardWFromH: 400 }), 220);
});

test('an upright phone widens the card to what fits beside 3 peeks', () => {
  const w = chooseCardWidth({ playmatW: 412, cardWFromH: 524, touchHud: true });
  assert.equal(w, 220);
  assert.ok(w * (1 + 0.24 * 3) + 32 <= 412 + 0.01);
});

test('a Trigger card beside the carousel shares the width', () => {
  const alone = chooseCardWidth({ playmatW: 412, cardWFromH: 524, touchHud: true });
  const withTrigger = chooseCardWidth({ playmatW: 412, cardWFromH: 524, touchHud: true, hasTrigger: true });
  assert.ok(withTrigger < alone);
  assert.ok(withTrigger >= 412 * 0.28);
});

test('a sideways phone is still bound by the height-derived width', () => {
  assert.equal(chooseCardWidth({ playmatW: 839, cardWFromH: 100, touchHud: true }), 100);
});

test('touch peeks cap at 2 ahead and 1 behind', () => {
  assert.deepEqual(touchPeekCounts({ ahead: 7, behind: 5 }), { ahead: 2, behind: 1 });
  assert.deepEqual(touchPeekCounts({ ahead: 0, behind: 0 }), { ahead: 0, behind: 0 });
});

