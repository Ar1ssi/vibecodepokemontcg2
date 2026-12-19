// Design 097 D1: the phone-HUD mode resolver and the DOM module that applies its classes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  TOUCH_HUD_KEY,
  hudClasses,
  hudOverride,
  isTouchHud,
  orientationOf,
  resolveTouchHud,
} from '../touch-hud.mjs';

test('hudOverride: the query beats the stored value; auto clears it', () => {
  assert.equal(hudOverride({ search: '?hud=touch', stored: 'off' }), 'on');
  assert.equal(hudOverride({ search: '?hud=desktop', stored: 'on' }), 'off');
  assert.equal(hudOverride({ search: '?hud=auto', stored: 'on' }), null);
  assert.equal(hudOverride({ search: '', stored: 'on' }), 'on');
  assert.equal(hudOverride({ search: '?hud=bogus', stored: 'off' }), 'off');
});

test('hudOverride: junk input means no override', () => {
  assert.equal(hudOverride(), null);
  assert.equal(hudOverride({ search: '', stored: 'yes' }), null);
  assert.equal(hudOverride({ search: '?e2e=1', stored: null }), null);
});

test('resolveTouchHud: the override wins over the media query', () => {
  assert.equal(resolveTouchHud({ mediaMatches: true }), true);
  assert.equal(resolveTouchHud({ mediaMatches: false }), false);
  assert.equal(resolveTouchHud({ mediaMatches: true, override: 'off' }), false);
  assert.equal(resolveTouchHud({ mediaMatches: false, override: 'on' }), true);
  assert.equal(resolveTouchHud(), false);
});

test('orientationOf: TCG Live aspect rule, square counts as landscape', () => {
  assert.equal(orientationOf({ w: 844, h: 390 }), 'landscape');
  assert.equal(orientationOf({ w: 390, h: 844 }), 'portrait');
  assert.equal(orientationOf({ w: 600, h: 600 }), 'landscape');
  assert.equal(orientationOf({ w: 599, h: 600 }), 'portrait');
});

test('orientationOf: unknown or zero sizes fall back to landscape', () => {
  assert.equal(orientationOf({ w: 0, h: 844 }), 'landscape');
  assert.equal(orientationOf({ w: NaN, h: 390 }), 'landscape');
  assert.equal(orientationOf(), 'landscape');
});

test('isTouchHud: the touch-hud class; a missing classList is not the HUD', () => {
  const classes = (...names) => ({ contains: (name) => names.includes(name) });
  assert.equal(isTouchHud(classes('touch-hud', 'hud-portrait')), true);
  assert.equal(isTouchHud(classes('hud-portrait')), false);
  assert.equal(isTouchHud(undefined), false);
  assert.equal(isTouchHud({}), false);
});

test('hudClasses: nothing on desktop, the HUD class plus its orientation on touch', () => {
  assert.deepEqual(hudClasses({ touch: false, orientation: 'portrait' }), []);
  assert.deepEqual(hudClasses({ touch: true, orientation: 'landscape' }), ['touch-hud', 'hud-landscape']);
  assert.deepEqual(hudClasses({ touch: true, orientation: 'portrait' }), ['touch-hud', 'hud-portrait']);
});

// A minimal window/document pair: enough classList, events and storage for touch-hud.js.
function fakePage({ search = '', matches = false, w = 844, h = 390, stored = null } = {}) {
  const classSet = () => {
    const names = new Set();
    return { names, toggle: (name, on) => (on ? names.add(name) : names.delete(name)), contains: (name) => names.has(name) };
  };
  const listeners = {};
  const mediaListeners = [];
  const media = { matches, addEventListener: (type, fn) => mediaListeners.push(fn) };
  const storage = new Map(stored == null ? [] : [[TOUCH_HUD_KEY, stored]]);
  const events = [];
  const win = {
    location: { search },
    innerWidth: w,
    innerHeight: h,
    localStorage: {
      getItem: (key) => (storage.has(key) ? storage.get(key) : null),
      setItem: (key, value) => storage.set(key, value),
      removeItem: (key) => storage.delete(key),
    },
    matchMedia: () => media,
    addEventListener: (type, fn) => (listeners[type] ||= []).push(fn),
    CustomEvent: class {
      constructor(type, init) {
        this.type = type;
        this.detail = init?.detail;
      }
    },
  };
  const doc = {
    documentElement: { classList: classSet() },
    body: { classList: classSet() },
    dispatchEvent: (event) => events.push(event),
  };
  return { win, doc, storage, events, listeners, media, mediaListeners };
}

// touch-hud.js keeps module state; each scenario gets a fresh copy of the module.
let copy = 0;
const freshModule = () => import(`../touch-hud.js?fresh=${copy++}`);

test('initTouchHud: a touch phone held sideways gets the landscape HUD on html and body', async () => {
  const { initTouchHud, TOUCH_HUD_EVENT } = await freshModule();
  const page = fakePage({ matches: true, w: 844, h: 390 });
  const result = initTouchHud(page);
  assert.deepEqual(result, { touch: true, orientation: 'landscape' });
  for (const element of [page.doc.documentElement, page.doc.body]) {
    assert.ok(element.classList.contains('touch-hud'));
    assert.ok(element.classList.contains('hud-landscape'));
    assert.ok(!element.classList.contains('hud-portrait'));
  }
  assert.equal(page.events.length, 1);
  assert.equal(page.events[0].type, TOUCH_HUD_EVENT);
});

test('initTouchHud: rotating to portrait swaps the orientation class and announces once', async () => {
  const { initTouchHud } = await freshModule();
  const page = fakePage({ matches: true, w: 844, h: 390 });
  initTouchHud(page);
  page.win.innerWidth = 390;
  page.win.innerHeight = 844;
  page.listeners.resize.forEach((fn) => fn());
  assert.ok(page.doc.body.classList.contains('hud-portrait'));
  assert.ok(!page.doc.body.classList.contains('hud-landscape'));
  assert.equal(page.events.length, 2);
  assert.deepEqual(page.events[1].detail, { touch: true, orientation: 'portrait' });
  page.listeners.resize.forEach((fn) => fn());
  assert.equal(page.events.length, 2, 'an unchanged resize does not announce');
});

test('initTouchHud: a desktop gets no classes; ?hud=touch forces the HUD and remembers it', async () => {
  const desktop = fakePage({ matches: false });
  const first = await freshModule();
  assert.deepEqual(first.initTouchHud(desktop), { touch: false, orientation: 'landscape' });
  assert.equal(desktop.doc.body.classList.names.size, 0);

  const forced = fakePage({ matches: false, search: '?hud=touch' });
  const second = await freshModule();
  assert.equal(second.initTouchHud(forced).touch, true);
  assert.equal(forced.storage.get(TOUCH_HUD_KEY), 'on');
});

test('initTouchHud: ?hud=auto forgets a stored override; ?hud=desktop turns a phone off', async () => {
  const auto = fakePage({ matches: false, search: '?hud=auto', stored: 'on' });
  const first = await freshModule();
  assert.equal(first.initTouchHud(auto).touch, false);
  assert.equal(auto.storage.has(TOUCH_HUD_KEY), false);

  const off = fakePage({ matches: true, search: '?hud=desktop' });
  const second = await freshModule();
  assert.equal(second.initTouchHud(off).touch, false);
  assert.equal(off.storage.get(TOUCH_HUD_KEY), 'off');
});

test('initTouchHud: is idempotent and follows the media query changing', async () => {
  const { initTouchHud } = await freshModule();
  const page = fakePage({ matches: false });
  initTouchHud(page);
  initTouchHud(page);
  assert.equal(page.listeners.resize.length, 1, 'a second call wires nothing more');
  assert.equal(page.doc.body.classList.contains('touch-hud'), false);
  page.media.matches = true;
  page.mediaListeners.forEach((fn) => fn());
  assert.equal(page.doc.body.classList.contains('touch-hud'), true);
});

test('initTouchHud: storage that throws still applies the query for this load', async () => {
  const { initTouchHud } = await freshModule();
  const page = fakePage({ matches: false, search: '?hud=touch' });
  page.win.localStorage = {
    getItem: () => {
      throw new Error('denied');
    },
    setItem: () => {
      throw new Error('denied');
    },
    removeItem: () => {},
  };
  assert.equal(initTouchHud(page).touch, true);
});
