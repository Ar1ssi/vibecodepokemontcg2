// Design 097 D2: the toast queue (rows 10, 11) and the DOM gate that keeps toasts off the drawer-open and desktop pages.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createToastQueue } from '../hud-toast.mjs';

test('queue: a repeat of the last line is skipped', () => {
  const queue = createToastQueue();
  assert.equal(queue.push('a'), true);
  assert.equal(queue.push('a'), false);
  assert.equal(queue.size(), 1);
});

test('queue: blank and non-string lines are refused', () => {
  const queue = createToastQueue();
  assert.equal(queue.push(''), false);
  assert.equal(queue.push('   '), false);
  assert.equal(queue.push(undefined), false);
  assert.equal(queue.size(), 0);
  assert.equal(queue.current(), null);
});

// The current line is on screen: a burst drops the oldest line still waiting, never the one showing.
test('queue: past max the oldest waiting line is dropped, the current stays; advance is first in, first out', () => {
  const queue = createToastQueue({ max: 3 });
  for (const line of ['a', 'b', 'c', 'd']) queue.push(line);
  assert.equal(queue.size(), 3);
  assert.equal(queue.current(), 'a');
  assert.equal(queue.advance(), 'c');
  assert.equal(queue.advance(), 'd');
  assert.equal(queue.advance(), null);
  const single = createToastQueue({ max: 1 });
  single.push('x');
  single.push('y');
  assert.equal(single.current(), 'x', 'a backlog of one keeps the line on screen');
});

test('queue: carries its duration, 3.5 s by default', () => {
  assert.equal(createToastQueue().durationMs, 3500);
  assert.equal(createToastQueue({ durationMs: 10 }).durationMs, 10);
});

function fakeDoc(classes) {
  const names = new Set(classes);
  const byId = new Map();
  return {
    byId,
    body: {
      classList: { contains: (name) => names.has(name), add: (name) => names.add(name), remove: (name) => names.delete(name) },
      appendChild: (el) => byId.set(el.id, el),
    },
    getElementById: (id) => byId.get(id) ?? null,
    createElement: () => ({ listeners: {}, addEventListener(type, fn) { this.listeners[type] = fn; }, setAttribute() {} }),
  };
}

let copy = 0;
const freshToast = () => import(`../hud-toast.js?fresh=${copy++}`);

test('showHudToast: shows on the phone HUD with the drawer shut, then advances on the timer', async () => {
  const { showHudToast } = await freshToast();
  const doc = fakeDoc(['touch-hud']);
  const timers = [];
  const opts = { doc, setTimer: (fn, ms) => timers.push({ fn, ms }) - 1, clearTimer: () => {} };
  assert.equal(showHudToast('Cannot attack', opts), true);
  const toast = doc.getElementById('hudToast');
  assert.equal(toast.textContent, 'Cannot attack');
  assert.equal(toast.hidden, false);
  assert.equal(timers[0].ms, 3500);
  timers[0].fn();
  assert.equal(toast.hidden, true);
});

test('showHudToast: a tap dismisses and shows the next queued line', async () => {
  const { showHudToast } = await freshToast();
  const doc = fakeDoc(['touch-hud']);
  const opts = { doc, setTimer: () => 0, clearTimer: () => {} };
  showHudToast('one', opts);
  showHudToast('two', opts);
  const toast = doc.getElementById('hudToast');
  toast.listeners.click();
  assert.equal(toast.textContent, 'two');
});

test('showHudToast: no toast while the drawer is open (row 10) or off the phone HUD', async () => {
  const { showHudToast } = await freshToast();
  const opts = (doc) => ({ doc, setTimer: () => 0, clearTimer: () => {} });
  const open = fakeDoc(['touch-hud', 'hud-drawer-open']);
  assert.equal(showHudToast('x', opts(open)), false);
  assert.equal(open.getElementById('hudToast'), null);
  const desktop = fakeDoc([]);
  assert.equal(showHudToast('x', opts(desktop)), false);
  assert.equal(desktop.getElementById('hudToast'), null);
});

// Review of design 097: a burst of four notices shows the first in full, then the newest two; the screen never
// shows a line the queue has already dropped.
test('showHudToast: a burst keeps the line on screen and drops the oldest waiting one', async () => {
  const { showHudToast } = await freshToast();
  const doc = fakeDoc(['touch-hud']);
  const timers = [];
  const opts = { doc, setTimer: (fn, ms) => timers.push({ fn, ms }) - 1, clearTimer: () => {} };
  for (const line of ['A', 'B', 'C', 'D']) showHudToast(line, opts);
  const toast = doc.getElementById('hudToast');
  const seen = [toast.textContent];
  while (!toast.hidden) {
    timers[timers.length - 1].fn();
    if (!toast.hidden) seen.push(toast.textContent);
  }
  assert.deepEqual(seen, ['A', 'C', 'D']);
});
