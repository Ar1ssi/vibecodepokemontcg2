// A card taken from the opponent's hand (Phantom Thief) was first drawn face down on their side.
// Its element has to follow it, or every drag and click still reads it as the opponent's.
import assert from 'node:assert/strict';

import { applyView, getCardRegistry } from '../apply-view.js';
import { resetRenderState, setupMockDom, testInBothBoardModes as test } from './apply-view-fixture.mjs';

test('a card that crosses to your hand takes your side and its type', () => {
  resetRenderState();
  const { doc, mockGetZone } = setupMockDom();
  const options = { document: doc, getZone: mockGetZone };
  const view = (stateVersion, mine, theirs) => ({
    stateVersion,
    you: { playerId: 'p1', zones: { hand: mine } },
    them: { playerId: 'p2', zones: { hand: theirs } },
  });

  applyView(view(1, [], [{ instanceId: 270 }]), [], options);
  assert.equal(getCardRegistry().get(270).element.user, 'opp');

  applyView(view(2, [{ instanceId: 270, ownerId: 'p2', name: "Colress's Tenacity", type: 'Trainer' }], []), [], options);
  const { element } = getCardRegistry().get(270);
  assert.equal(element.user, 'self');
  assert.equal(element.type, 'Trainer');
});
