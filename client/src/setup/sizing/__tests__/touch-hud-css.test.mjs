// Design 097 D2: contract checks on the HUD sheet and the files it touches (rows 8, 9, 12, 24).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
const sheet = read('../../../css/touch-hud.css');
const MARKER = '/* === overlays (slice 4) === */';
const HUD_MARKER = '/* === HUD: drawer, floating buttons, toasts (slice 2) === */';
const hudPart = sheet.slice(sheet.indexOf(HUD_MARKER) + HUD_MARKER.length, sheet.indexOf(MARKER));

// Top-level selectors of a stylesheet slice (no @media / nesting in this sheet).
const selectorsOf = (css) =>
  [...css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]+)\{[^}]*\}/g)].flatMap((match) =>
    match[1].split(',').map((selector) => selector.trim())
  );

test('touch-hud.css: every slice-2 selector is scoped under body.touch-hud or html.touch-hud', () => {
  const selectors = selectorsOf(hudPart);
  assert.ok(selectors.length > 40);
  // `:where(body.touch-hud)` is the same scope at zero specificity (the iOS button-colour guard).
  for (const selector of selectors) assert.match(selector, /^(:where\()?(body|html)\.touch-hud\b/, selector);
});

test('touch-hud.css: the drawer is open or shut by body.hud-drawer-open alone (row 9)', () => {
  const selectors = selectorsOf(hudPart);
  assert.ok(selectors.includes('body.touch-hud.hud-drawer-open .sidebox'));
  assert.ok(selectors.includes('body.touch-hud:not(.hud-drawer-open) .sidebox'));
  assert.ok(selectors.every((selector) => !selector.includes('side-menu-collapsed')));
  // A stored desktop collapse styles #deckImport by id (index.css), which beats `.sidebox`: the drawer names it too.
  assert.match(read('../../../css/index.css'), /body\.side-menu-collapsed #deckImport/);
  assert.ok(selectors.includes('body.touch-hud.hud-drawer-open #deckImport'));
  assert.ok(selectors.includes('body.touch-hud:not(.hud-drawer-open) #deckImport'));
});

test('touch-hud.css: the button bar beats the saved drag position with !important (row 8)', () => {
  const rule = hudPart.match(/body\.touch-hud #boardButtonContainer \{[^}]*\}/)?.[0] ?? '';
  for (const property of ['left', 'top', 'right', 'transform']) {
    assert.match(rule, new RegExp(`${property}:[^;]*!important`), property);
  }
  // Two ids: a single-id rule loses to `body.touch-hud #boardButtonContainer .tooltip { display: inline-block }`.
  assert.match(hudPart, /body\.touch-hud #boardButtonContainer #fullscreenPlaymatButton \{\s*display: none;/);
});

test('touch-hud.css: spectating hide rules are untouched (row 24)', () => {
  assert.doesNotMatch(sheet, /spectating|passBoardButton|flipBoardButton/);
});

test('touch-hud.css: the log button is a hexagon and the sheet keeps both section markers', () => {
  assert.match(hudPart, /clip-path: polygon\(25% 4%, 75% 4%, 100% 50%, 75% 96%, 25% 96%, 0 50%\)/);
  assert.ok(sheet.includes('/* === HUD: drawer, floating buttons, toasts (slice 2) === */'));
  assert.ok(sheet.includes(MARKER));
});

test('index.css: touch-hud.css is the last @import; the board column var drives the popups', () => {
  const index = read('../../../css/index.css');
  const imports = [...index.matchAll(/@import url\('([^']+)'\);/g)].map((match) => match[1]);
  assert.equal(imports.at(-1), './touch-hud.css');
  assert.match(index, /:root \{[^}]*--board-col-center: 37\.75%;/);
  assert.match(index, /body\.touch-hud \{\s*--board-col-center: 50%;/);
  assert.match(index, /\.custom-popup \{[^}]*left: var\(--board-col-center\);/);
  assert.equal((index.match(/:not\(\.sidebox-hidden\):not\(\.touch-hud\)/g) ?? []).length, 4);
  assert.match(read('../../../css/board3d-panels.css'), /left: var\(--board-col-center, 37\.75%\);/);
});

test('board-buttons.js starts no bar drag on the phone HUD (row 8)', () => {
  const source = read('../../../initialization/document-event-listeners/table/board-buttons.js');
  const handler = source.slice(source.indexOf("addEventListener('pointerdown'"), source.indexOf("addEventListener('pointermove'"));
  assert.match(handler, /classList\.contains\(TOUCH_HUD_CLASS\)\) return;/);
  assert.ok(handler.indexOf('TOUCH_HUD_CLASS') < handler.indexOf('setPointerCapture'));
});

test('append-message.js toasts announcements inside the replay guard (row 12)', () => {
  const source = read('../../chatbox/append-message.js');
  const guard = source.indexOf('!systemState.syncReplaying && !systemState.isCatchingUp');
  const toast = source.indexOf("if (type === 'announcement') showHudToast(message);");
  assert.ok(guard >= 0 && toast > guard);
  assert.ok(toast < source.indexOf('if (roomChat && emit)'));
});

test('front-end.js calls initHudDrawer right after initTouchHud', () => {
  const source = read('../../../front-end.js');
  assert.ok(source.indexOf('initHudDrawer({') > source.indexOf('initTouchHud();'));
  assert.ok(source.indexOf('initHudDrawer({') < source.indexOf('applyFxSettings();'));
});
