import { readFileSync } from 'node:fs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import {
  HOLD_CLICK_MS,
  HOLD_MS,
  HOLD_SLOP_PX,
  attachTileHold,
  createHoldGesture,
  isPhoneLayout,
  PHONE_LAYOUT_QUERY,
} from '../core/card-tap-gesture.mjs';
import { renderSearchResults } from '../../../initialization/document-event-listeners/sidebox/native-deck-builder-renderers.js';

test('isPhoneLayout is false without matchMedia', () => {
  assert.equal(isPhoneLayout({}), false);
  assert.equal(isPhoneLayout({ matchMedia: () => ({ matches: true }) }), true);
});

const PHONE_QUERY = '(max-width: 760px), (max-height: 500px) and (pointer: coarse)';

test('PHONE_LAYOUT_QUERY covers a sideways phone and matches the phone css media query', () => {
  assert.equal(PHONE_LAYOUT_QUERY, PHONE_QUERY);
  const css = readFileSync(new URL('../../../css/deck-builder-phone.css', import.meta.url), 'utf8');
  assert.ok(css.includes('@media ' + PHONE_QUERY + ' {'));
});

// Phone layout, as TCG Live's deck editor: a tap adds the card, a still hold previews it.
const fakeTimers = () => {
  const pending = new Map();
  let nextId = 1;
  let clock = 0;
  return {
    setTimer: (fn, ms) => (pending.set(nextId, { fn, ms }), nextId++),
    clearTimer: (id) => pending.delete(id),
    fire: () => [...pending.entries()].forEach(([id, { fn }]) => (pending.delete(id), fn())),
    now: () => clock,
    advance: (ms) => (clock += ms),
    pending,
  };
};

test('createHoldGesture: a still hold previews once; the click its lift sends is claimed once', () => {
  const timers = fakeTimers();
  const held = [];
  const gesture = createHoldGesture({ onHold: (tile) => held.push(tile), ...timers });
  gesture.down({ tile: 'a', x: 10, y: 10 });
  assert.equal([...timers.pending.values()][0].ms, HOLD_MS);
  assert.equal(gesture.ownsMenu(), true, 'a press owns the long-press menu');
  timers.fire();
  assert.deepEqual(held, ['a']);
  gesture.up();
  timers.advance(HOLD_CLICK_MS);
  assert.equal(gesture.consumeClick(), true);
  assert.equal(gesture.consumeClick(), false, 'claimed once');
});

test('createHoldGesture: a hold whose click never comes stops claiming after the window', () => {
  const timers = fakeTimers();
  const gesture = createHoldGesture({ onHold: () => {}, ...timers });
  gesture.down({ tile: 'a', x: 0, y: 0 });
  timers.fire();
  gesture.up();
  timers.advance(HOLD_CLICK_MS + 1);
  assert.equal(gesture.consumeClick(), false, 'a later keyboard click is not eaten');
});

test('createHoldGesture: lifting before the hold is a tap; any new press starts clean', () => {
  const timers = fakeTimers();
  const held = [];
  const gesture = createHoldGesture({ onHold: (tile) => held.push(tile), ...timers });
  gesture.down({ tile: 'a', x: 0, y: 0 });
  gesture.up();
  timers.fire();
  assert.deepEqual(held, []);
  assert.equal(gesture.consumeClick(), false, 'a tap adds');
  gesture.down({ tile: 'a', x: 0, y: 0 });
  timers.fire();
  gesture.up();
  gesture.down({ tile: null, x: 0, y: 0 });
  assert.equal(gesture.consumeClick(), false, 'a press elsewhere drops the claim');
  assert.equal(gesture.ownsMenu(), false);
});

test('createHoldGesture: a finger that travels past the slop is scrolling, not holding', () => {
  const timers = fakeTimers();
  const held = [];
  const gesture = createHoldGesture({ onHold: (tile) => held.push(tile), ...timers });
  gesture.down({ tile: 'a', x: 0, y: 0 });
  gesture.move({ x: HOLD_SLOP_PX, y: 0 });
  assert.equal(timers.pending.size, 1, 'within the slop the hold stands');
  gesture.move({ x: HOLD_SLOP_PX + 1, y: 0 });
  assert.equal(timers.pending.size, 0);
  gesture.cancel();
  timers.fire();
  assert.deepEqual(held, []);
});

test('createHoldGesture: a press off any tile arms nothing', () => {
  const timers = fakeTimers();
  const gesture = createHoldGesture({ onHold: () => assert.fail('no hold'), ...timers });
  gesture.down({ tile: null, x: 0, y: 0 });
  assert.equal(timers.pending.size, 0);
  assert.equal(gesture.ownsMenu(), false);
});

const page = () => {
  const dom = new JSDOM('<div id="grid"><button data-result-index="0"><img></button></div><div id="overlay"></div>');
  const { document } = dom.window;
  const press = (target, type, init = {}) => {
    const event = new dom.window.MouseEvent(type, { bubbles: true, cancelable: true, clientX: 5, clientY: 5, ...init });
    Object.defineProperty(event, 'pointerType', { value: init.pointerType ?? 'touch' });
    target.dispatchEvent(event);
    return event;
  };
  return { dom, document, grid: document.getElementById('grid'), tile: document.querySelector('button'), overlay: document.getElementById('overlay'), press };
};

// The real page: the preview opens under the finger, so the lift's click lands on it and closed it at once.
test('attachTileHold: a touch hold previews; the click its lift sends is swallowed wherever it lands', () => {
  const { grid, tile, overlay, press } = page();
  const timers = fakeTimers();
  const held = [];
  attachTileHold(grid, { tileSelector: '[data-result-index]', onHold: (t) => held.push(t), isPhone: () => true, ...timers });
  const clicks = [];
  overlay.addEventListener('click', () => clicks.push('overlay'));
  tile.addEventListener('click', () => clicks.push('tile'));
  press(tile.firstChild, 'pointerdown');
  timers.fire();
  assert.deepEqual(held, [tile]);
  press(overlay, 'pointerup');
  const swallowed = press(overlay, 'click');
  assert.equal(swallowed.defaultPrevented, true);
  assert.deepEqual(clicks, [], 'the preview stays open');
  press(tile, 'pointerdown');
  press(tile, 'pointerup');
  press(tile, 'click');
  assert.deepEqual(clicks, ['tile'], 'the next tap adds');
});

test('attachTileHold: a mouse press or the desktop layout never arms a hold', () => {
  const { grid, tile, press } = page();
  const timers = fakeTimers();
  attachTileHold(grid, { tileSelector: '[data-result-index]', onHold: () => assert.fail('no hold'), isPhone: () => true, ...timers });
  press(tile, 'pointerdown', { pointerType: 'mouse' });
  assert.equal(timers.pending.size, 0);
  const desktop = page();
  attachTileHold(desktop.grid, { tileSelector: '[data-result-index]', onHold: () => assert.fail('no hold'), isPhone: () => false, ...timers });
  desktop.press(desktop.tile, 'pointerdown');
  assert.equal(timers.pending.size, 0);
});

test('attachTileHold: a press outside its grid arms nothing', () => {
  const { grid, overlay, press } = page();
  const timers = fakeTimers();
  attachTileHold(grid, { tileSelector: '[data-result-index]', onHold: () => assert.fail('no hold'), isPhone: () => true, ...timers });
  press(overlay, 'pointerdown');
  assert.equal(timers.pending.size, 0);
});

test("attachTileHold: the preview's own synthetic contextmenu passes during a hold", () => {
  const { grid, tile, press } = page();
  const timers = fakeTimers();
  attachTileHold(grid, { tileSelector: '[data-result-index]', isPhone: () => true, ...timers });
  const seen = [];
  grid.addEventListener('contextmenu', () => seen.push('preview'));
  press(tile, 'pointerdown');
  press(tile, 'contextmenu');
  assert.deepEqual(seen, ['preview'], 'untrusted (previewTile) menus are never swallowed');
});

// The bug: on a phone a tap only enlarged the card (tap previewed, a double tap added — which phones zoom on).
test('search grid on the phone layout: one tap adds the card', () => {
  const { document, press } = page();
  const grid = document.createElement('div');
  document.body.appendChild(grid);
  const added = [];
  const savedWindow = globalThis.window;
  globalThis.window = { matchMedia: () => ({ matches: true }) };
  try {
    renderSearchResults({ searchResultsEl: grid, results: [{ id: 'sv1-1', name: 'Sprigatito', images: {} }], onSelect: (card) => added.push(card.id) });
    const tile = grid.querySelector('[data-result-index="0"]');
    press(tile, 'pointerdown');
    press(tile, 'pointerup');
    tile.click();
    assert.deepEqual(added, ['sv1-1']);
  } finally {
    globalThis.window = savedWindow;
  }
});
