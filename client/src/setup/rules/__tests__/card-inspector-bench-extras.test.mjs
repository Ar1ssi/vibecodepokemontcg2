// A tap on a Benched Pokémon opens the AttackOverlay when it has something usable. An attack it
// only has as an extra counts: a Hisuian Zoroark with Memory Energy and its Zorua's Trick
// (customhb-749 and 626, the records the room served), which "can be used even if this Pokémon is
// on the Bench".
import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

// containers.js picks its board documents at module load, so the page is set before the imports.
const dom = new JSDOM(
  '<body><div id="board3dHost"><div id="boardMirror"><div id="selfBoard" class="self"></div>' +
    '<div id="oppBoard" class="opp"></div></div></div><div id="stadium"></div></body>',
  { url: 'http://localhost/' }
);
globalThis.document = dom.window.document;
globalThis.location = dom.window.location;

const { applyView } = await import('../../netcode/apply-view.js');
const { resetRenderState, setupMockDom } = await import('../../netcode/__tests__/apply-view-fixture.mjs');
const { benchHasUsableAction } = await import('../card-inspector.mjs');
const { rulesState } = await import('../../../../../shared/engine/rules/rules-state.mjs');

const TRICK = {
  name: 'Trick',
  cost: [],
  damage: 0,
  text: "Switch your opponent's Active Pokémon Tool card with this Pokémon's attached Pokémon Tool card. This attack can be used even if this Pokémon is on the Bench.",
  inherited: true,
};
const zoroark = {
  instanceId: 2,
  name: 'Hisuian Zoroark',
  type: 'Pokémon',
  hp: 120,
  attachedTo: 1,
  attacks: [{ name: 'Try Again', cost: ['Colorless'], damage: 0, text: '' }],
};

const serve = (trickAllowed) => {
  const { doc, mockGetZone } = setupMockDom();
  const refused = { allowed: false, reason: "A Benched Pokémon can't attack.", energy: true };
  applyView(
    {
      stateVersion: 1,
      you: {
        playerId: 'p1',
        zones: {
          active: [{ instanceId: 9, name: 'Galarian Articuno', type: 'Pokémon' }],
          bench: [{ instanceId: 1, name: 'Hisuian Zorua', type: 'Pokémon' }, { ...zoroark }],
          hand: [],
        },
        attackExtras: { 1: [TRICK] },
        actionVerdicts: {
          activeId: 9,
          attacks: [],
          bench: { 1: { attacks: [refused, trickAllowed ? { allowed: true, energy: true } : refused] } },
        },
      },
      them: { playerId: 'p2', zones: { hand: [] } },
    },
    [],
    { document: doc, getZone: mockGetZone }
  );
};

test('a Benched Pokémon whose only usable attack is inherited has something usable', (t) => {
  const wasEnabled = rulesState.enabled;
  rulesState.enabled = true;
  t.after(() => {
    rulesState.enabled = wasEnabled;
    resetRenderState();
  });

  serve(true);
  assert.equal(benchHasUsableAction(zoroark, 'bench'), true);
  resetRenderState();
  serve(false);
  assert.equal(benchHasUsableAction(zoroark, 'bench'), false);
});
