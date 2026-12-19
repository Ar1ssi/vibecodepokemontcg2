// Design 097 D2: the drawer rules (chat panel choice, close-after ids) and the DOM wiring (rows 6, 9, 23).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CLOSE_AFTER_IDS, CLOSE_SELECTOR, chatPanelFor } from '../hud-drawer.mjs';

test('chatPanelFor: the room chat in a two-player room, the Solo tab otherwise', () => {
  assert.deepEqual(chatPanelFor({ isTwoPlayer: true, solo: false }), { panelId: 'p2Box', buttonId: 'p2Button' });
  assert.deepEqual(chatPanelFor({ isTwoPlayer: true, solo: true }), { panelId: 'p1Box', buttonId: 'p1Button' });
  assert.deepEqual(chatPanelFor({ isTwoPlayer: false, solo: false }), { panelId: 'p1Box', buttonId: 'p1Button' });
  assert.deepEqual(chatPanelFor(), { panelId: 'p1Box', buttonId: 'p1Button' });
});

test('CLOSE_SELECTOR: setup/reset/restart/join buttons close it, the action pills do not', () => {
  const ids = CLOSE_SELECTOR.split(',');
  assert.deepEqual(ids, CLOSE_AFTER_IDS.map((id) => `#${id}`));
  assert.ok(ids.includes('#setupButton'));
  assert.ok(!ids.includes('#attackButton'));
});

function fakePage({ classes = [] } = {}) {
  const names = new Set(classes);
  const byId = new Map();
  const listeners = {};
  const element = () => ({
    listeners: {},
    attrs: {},
    addEventListener(type, fn) {
      this.listeners[type] = fn;
    },
    setAttribute(name, value) {
      this.attrs[name] = value;
    },
  });
  const doc = {
    byId,
    listeners,
    body: {
      classList: {
        contains: (name) => names.has(name),
        toggle: (name, on) => (on ? names.add(name) : names.delete(name)),
      },
      appendChild: (el) => byId.set(el.id, el),
    },
    getElementById: (id) => byId.get(id) ?? null,
    createElement: element,
    addEventListener: (type, fn, capture) => (listeners[type] ||= []).push({ fn, capture }),
  };
  for (const id of ['p1Box', 'p2Box', 'p1Button', 'p2Button']) byId.set(id, { id });
  byId.set('chatbox', { id: 'chatbox', scrollTop: 0, scrollHeight: 900 });
  byId.set('p2Chatbox', { id: 'p2Chatbox', scrollTop: 0, scrollHeight: 400 });
  return { doc, names };
}

let copy = 0;
const freshDrawer = async (hudState) => {
  const hud = await import(`../touch-hud.js?fresh=${copy++}`);
  const drawer = await import(`../hud-drawer.js?fresh=${copy++}`);
  return { drawer, hud, hudState };
};
const emit = (page, type, detail) => (page.doc.listeners[type] ?? []).forEach(({ fn }) => fn({ detail, key: detail?.key }));

test('initHudDrawer: injects the two buttons and the scrim, wired to the body class', async () => {
  const { drawer } = await freshDrawer();
  const page = fakePage({ classes: ['touch-hud'] });
  drawer.initHudDrawer({ doc: page.doc });
  for (const id of ['hudMenuButton', 'hudLogButton', 'hudDrawerScrim']) assert.ok(page.doc.byId.has(id), id);
  page.doc.byId.get('hudMenuButton').listeners.click();
  assert.ok(page.names.has('hud-drawer-open'));
  page.doc.byId.get('hudDrawerScrim').listeners.click();
  assert.ok(!page.names.has('hud-drawer-open'));
});

test('initHudDrawer: idempotent', async () => {
  const { drawer } = await freshDrawer();
  const page = fakePage({ classes: ['touch-hud'] });
  drawer.initHudDrawer({ doc: page.doc });
  drawer.initHudDrawer({ doc: page.doc });
  assert.equal(page.doc.listeners.keydown.length, 1);
});

test('initHudDrawer: row 23, the deck-builder window gets no buttons and no listeners', async () => {
  const { drawer } = await freshDrawer();
  const page = fakePage({ classes: ['touch-hud', 'deck-builder-window'] });
  drawer.initHudDrawer({ doc: page.doc });
  assert.ok(!page.doc.byId.has('hudMenuButton'));
  assert.equal(page.doc.listeners.keydown, undefined);
});

test('initHudDrawer: Escape closes; a setup click closes after it runs, an attack click does not', async () => {
  const { drawer } = await freshDrawer();
  const page = fakePage({ classes: ['touch-hud', 'hud-drawer-open'] });
  const deferred = [];
  drawer.initHudDrawer({ doc: page.doc, defer: (fn) => deferred.push(fn) });
  const click = (id) =>
    page.doc.listeners.click.forEach(({ fn, capture }) => {
      assert.equal(capture, true);
      fn({ target: { closest: (selector) => (selector.split(',').includes(`#${id}`) ? { id } : null) } });
    });
  page.names.add('hud-drawer-open');
  click('attackButton');
  assert.equal(deferred.length, 0);
  click('setupButton');
  assert.ok(page.names.has('hud-drawer-open'), 'closes only after the click has run');
  deferred[0]();
  assert.ok(!page.names.has('hud-drawer-open'));
  page.names.add('hud-drawer-open');
  emit(page, 'keydown', { key: 'Escape' });
  assert.ok(!page.names.has('hud-drawer-open'));
});

test('initHudDrawer: the log button shows the chat panel, opens the drawer and scrolls to the end', async () => {
  const { drawer } = await freshDrawer();
  const page = fakePage({ classes: ['touch-hud'] });
  const shown = [];
  drawer.initHudDrawer({
    doc: page.doc,
    readRoom: () => ({ isTwoPlayer: true, solo: false }),
    showPanel: (panelId, button) => shown.push([panelId, button.id]),
  });
  page.doc.byId.get('hudLogButton').listeners.click();
  assert.deepEqual(shown, [['p2Box', 'p2Button']]);
  assert.equal(page.doc.byId.get('p2Chatbox').scrollTop, 400);
  assert.ok(page.names.has('hud-drawer-open'));
});

test('initHudDrawer: row 6, rotating keeps the drawer as it is; the HUD going off closes it', async () => {
  const { drawer, hud } = await freshDrawer();
  const page = fakePage({ classes: ['touch-hud'] });
  drawer.initHudDrawer({ doc: page.doc });
  page.names.add('hud-drawer-open');
  emit(page, hud.TOUCH_HUD_EVENT, { touch: true, orientation: 'portrait' });
  assert.ok(page.names.has('hud-drawer-open'));
  emit(page, hud.TOUCH_HUD_EVENT, { touch: false, orientation: 'portrait' });
  assert.ok(!page.names.has('hud-drawer-open'));
  assert.equal(page.doc.byId.get('hudMenuButton').hidden, true);
});

test('hud-drawer.js: never calls the side-menu toggle (row 9)', async () => {
  const { readFileSync } = await import('node:fs');
  const source = readFileSync(new URL('../hud-drawer.js', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /side-menu|sideMenu/);
});

// Review of design 097: with the HUD on at boot the drawer starts open (the Solo tab is where a deck gets loaded)
// and the injected controls are visible; with it off they stay hidden and the drawer shut.
test('initHudDrawer: the HUD on at boot starts the drawer open with its controls shown', async () => {
  const { drawer } = await freshDrawer();
  const page = fakePage({ classes: ['touch-hud'] });
  drawer.initHudDrawer({ doc: page.doc, readHud: () => ({ touch: true, orientation: 'portrait' }) });
  assert.ok(page.names.has('hud-drawer-open'));
  for (const id of ['hudMenuButton', 'hudLogButton', 'hudDrawerScrim']) assert.equal(page.doc.byId.get(id).hidden, false, id);
  page.doc.byId.get('hudMenuButton').listeners.click();
  assert.ok(!page.names.has('hud-drawer-open'), 'the gear closes it');
});

test('initHudDrawer: the HUD off at boot hides the controls and leaves the drawer shut', async () => {
  const { drawer } = await freshDrawer();
  const page = fakePage();
  drawer.initHudDrawer({ doc: page.doc, readHud: () => ({ touch: false, orientation: 'landscape' }) });
  assert.ok(!page.names.has('hud-drawer-open'));
  for (const id of ['hudMenuButton', 'hudLogButton', 'hudDrawerScrim']) assert.equal(page.doc.byId.get(id).hidden, true, id);
});
