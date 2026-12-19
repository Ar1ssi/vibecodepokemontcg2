import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

// A phone: the layout query matches. jsdom has no matchMedia of its own.
const page = new JSDOM('<!doctype html><div id="pool"></div>', { url: 'http://localhost/build-and-battle' });
page.window.matchMedia = () => ({ matches: true });
for (const key of Object.getOwnPropertyNames(page.window)) {
  if (key in globalThis) continue;
  try {
    globalThis[key] = page.window[key];
  } catch {
    // a read-only global stays Node's own
  }
}
globalThis.io = () => ({ on() {}, off() {}, emit() {} });
globalThis.window = page.window;
globalThis.document = page.window.document;
after(() => page.window.close());

const { createPoolTab } = await import('../native-deck-builder-bb-shared.js');

const touch = (type, target, extra = {}) => {
  const event = new page.window.Event(type, { bubbles: true, cancelable: true });
  Object.assign(event, { pointerType: 'touch', button: 0, clientX: 10, clientY: 10, ...extra });
  target.dispatchEvent(event);
};
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const card = { id: 'pfl-1', name: 'Genesect', supertype: 'Pokémon', set: { name: 'Phantasmal Flames' }, images: {} };

const mount = () => {
  const poolPanelEl = document.querySelector('#pool');
  const added = [];
  const previewed = [];
  const pool = createPoolTab({
    poolPanelEl,
    energyCards: [],
    getPool: () => [{ card, count: 1 }],
    hasPool: () => true,
    emptyText: '',
    renderBanner: () => {},
    getDeck: () => [],
    addToDeck: (picked) => added.push(picked.id),
    onPreviewCard: (_url, picked) => previewed.push(picked.id),
  });
  pool.render();
  return { tile: poolPanelEl.querySelector('.bb-pool-card'), added, previewed };
};

test('Pool tab: a held finger previews the card and the click it ends with adds nothing', async () => {
  const { tile, added, previewed } = mount();
  touch('pointerdown', tile);
  await wait(520);
  touch('pointerup', tile);
  tile.click();
  assert.deepEqual(previewed, ['pfl-1']);
  assert.deepEqual(added, []);
});

test('Pool tab: a quick tap still adds the card', () => {
  const { tile, added, previewed } = mount();
  touch('pointerdown', tile);
  touch('pointerup', tile);
  tile.click();
  assert.deepEqual(added, ['pfl-1']);
  assert.deepEqual(previewed, []);
});
