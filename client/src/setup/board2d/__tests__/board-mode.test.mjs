import test from 'node:test';
import assert from 'node:assert/strict';

import { BOARD_MODE_KEY, boardModeOverride, chooseBoardMode, resolveBoardMode, storedModeChange } from '../board-mode.mjs';

test('resolveBoardMode: the HTML board on a touch HUD, the three.js board elsewhere', () => {
  assert.equal(resolveBoardMode({ touchHud: true }), '2d');
  assert.equal(resolveBoardMode({ touchHud: false }), '3d');
  assert.equal(resolveBoardMode(), '3d');
});

test('resolveBoardMode: an override wins either way; a bad one is ignored', () => {
  assert.equal(resolveBoardMode({ touchHud: true, override: '3d' }), '3d');
  assert.equal(resolveBoardMode({ touchHud: false, override: '2d' }), '2d');
  assert.equal(resolveBoardMode({ touchHud: true, override: 'webgl' }), '2d');
});

test('boardModeOverride: the query beats the stored choice; auto clears both', () => {
  assert.equal(boardModeOverride({ search: '?board=3d', stored: '2d' }), '3d');
  assert.equal(boardModeOverride({ search: '?board=auto', stored: '2d' }), null);
  assert.equal(boardModeOverride({ search: '', stored: '2d' }), '2d');
  assert.equal(boardModeOverride({ search: '?board=nope', stored: 'nope' }), null);
  assert.equal(boardModeOverride(), null);
});

test('storedModeChange: 2d/3d stick, auto forgets, anything else leaves storage alone', () => {
  assert.deepEqual(storedModeChange('?board=2d'), { set: '2d' });
  assert.deepEqual(storedModeChange('?board=auto'), { remove: true });
  assert.equal(storedModeChange('?hud=touch'), null);
  assert.equal(storedModeChange(), null);
});

const memoryStorage = (initial = {}) => {
  const data = new Map(Object.entries(initial));
  return {
    data,
    getItem: (key) => (data.has(key) ? data.get(key) : null),
    setItem: (key, value) => data.set(key, String(value)),
    removeItem: (key) => data.delete(key),
  };
};

test('chooseBoardMode: a query sticks for later visits and auto forgets it', () => {
  const storage = memoryStorage();
  assert.equal(chooseBoardMode({ search: '?board=3d', storage, touchHud: true }), '3d');
  assert.equal(storage.data.get(BOARD_MODE_KEY), '3d');
  assert.equal(chooseBoardMode({ search: '', storage, touchHud: true }), '3d');
  assert.equal(chooseBoardMode({ search: '?board=auto', storage, touchHud: true }), '2d');
  assert.equal(storage.data.has(BOARD_MODE_KEY), false);
});

test('chooseBoardMode: storage that throws still lets the query and the device decide', () => {
  const broken = {
    getItem: () => {
      throw new Error('denied');
    },
    setItem: () => {
      throw new Error('denied');
    },
    removeItem: () => {},
  };
  assert.equal(chooseBoardMode({ search: '?board=2d', storage: broken }), '2d');
  assert.equal(chooseBoardMode({ storage: broken, touchHud: true }), '2d');
  assert.equal(chooseBoardMode({ storage: null }), '3d');
});
