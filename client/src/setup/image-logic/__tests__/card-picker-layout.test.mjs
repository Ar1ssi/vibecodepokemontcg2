import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chooseCardHeight } from '../card-picker-layout.mjs';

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
