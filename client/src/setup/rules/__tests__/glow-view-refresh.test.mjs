import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// The affordance glow reads the last applied view (zones, `zoneRoles`, `actionVerdicts`).
// 'rules-turn-view-applied' fires while a view is still being applied, before `lastAppliedView`
// holds it, so a refresh started there scores the previous view; without a refresh after the view
// lands, a view that changes what may be played (Distortion World swapping the roles, design 094)
// left the old glows lit: the reserve and a Basic in hand kept glowing beside the new fighters
// (scripts/e2e/distortion-world-test.mjs step 7). Neither module loads under node --test
// (browser-only imports), so the contract is checked in source, as glow-holo-refresh.test.mjs does.
const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const EVENT = 'board-view-applied';

test('apply-view announces a view only after lastAppliedView holds it', () => {
  const src = read('../../netcode/apply-view.js');
  const assigned = src.lastIndexOf('lastAppliedView = view;');
  const announced = src.indexOf(`new CustomEvent('${EVENT}')`);
  assert.ok(assigned > 0 && announced > assigned, `${EVENT} must follow the lastAppliedView assignment`);
});

test('rules-bridge glow refresh runs again once each view is applied', () => {
  const src = read('../rules-bridge.js');
  const hook = src.slice(src.indexOf('const hookActionAffordances'));
  const triggers = hook.slice(0, hook.indexOf('.forEach((name) => document.addEventListener'));
  assert.ok(triggers.includes(`'${EVENT}'`), 'glow refresh ignores the applied view');
});
