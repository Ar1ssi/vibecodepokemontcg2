import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GHOST_CLICK_MS, isGhostClick } from '../overlay-chrome.mjs';

test('on the touch HUD a click right after the overlay opened is the tap\'s own ghost click', () => {
  assert.equal(isGhostClick({ openedAt: 1000, now: 1050, touchHud: true }), true);
  assert.equal(isGhostClick({ openedAt: 1000, now: 1000 + GHOST_CLICK_MS, touchHud: true }), false);
});

test('a later click is a real tap outside', () => {
  assert.equal(isGhostClick({ openedAt: 1000, now: 3000, touchHud: true }), false);
});

test('the desktop never ignores a click', () => {
  assert.equal(isGhostClick({ openedAt: 1000, now: 1010, touchHud: false }), false);
});
