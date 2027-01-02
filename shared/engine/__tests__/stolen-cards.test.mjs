// A card taken from the opponent (Hisuian Zoroark VSTAR Phantom Thief, customhb-1344) is played by
// the taker and still belongs to its owner.
import test from 'node:test';
import assert from 'node:assert/strict';

import { createCard } from '../cards.mjs';
import {
  createGameState, createPlayerZones, returnOffBoardCardsToOwners, stadiumControllerOf,
} from '../state.mjs';
import { applyCommand } from '../reduce.mjs';

function game(p1Zones = {}, p2Zones = {}) {
  const state = createGameState({ gameId: 'stolen', seed: 1, rulesEnabled: true });
  for (const [playerId, zones] of [['p1', p1Zones], ['p2', p2Zones]]) {
    state.players[playerId] = { playerId, zones: { ...createPlayerZones(), ...zones }, flags: {} };
  }
  state.turn = { player: 'p1', number: 3, phase: 'main' };
  return state;
}

const owned = (instanceId, ownerId, props = {}) => createCard({ instanceId, ownerId, name: `Card ${instanceId}`, ...props });
const ids = (cards) => cards.map((c) => c.instanceId);

test('a Stadium taken from the opponent is controlled by who plays it and stays its owner\'s card', () => {
  const stadium = owned(10, 'p2', { name: 'Gym', supertype: 'Trainer', subtypes: ['Stadium'], trainerType: 'Stadium' });
  const res = applyCommand(game({ hand: [stadium] }), {
    type: 'moveCard', playerId: 'p1', payload: { instanceId: 10, from: 'hand', to: 'stadium' },
  });
  assert.equal(res.error, null);
  assert.equal(res.state.stadium.ownerId, 'p2');
  assert.equal(stadiumControllerOf(res.state.stadium), 'p1');
});

test('cardStats reaches the owner\'s card in the other player\'s hand and leaves their own card of that number', () => {
  const stolen = owned(10, 'p2', { syncInstance: 29 });
  const ownCard = owned(20, 'p1', { syncInstance: 29 });
  const state = game({ hand: [stolen, ownCard] });
  const res = applyCommand(state, {
    type: 'cardStats', playerId: 'p2', payload: { stats: [{ syncInstance: 29, hp: 90 }] },
  });
  const [after, untouched] = res.state.players.p1.zones.hand;
  assert.equal(after.hp, 90);
  assert.equal(untouched.hp, ownCard.hp);
});

test('a taken card stays in its taker\'s deck and hand, and is discarded to its owner', () => {
  const state = game(
    { hand: [owned(12, 'p2')], deck: [owned(10, 'p2'), owned(20, 'p1')], discard: [owned(11, 'p2')] },
    { deck: [owned(30, 'p2')] }
  );
  returnOffBoardCardsToOwners(state);
  assert.deepEqual(ids(state.players.p1.zones.deck), [10, 20]);
  assert.deepEqual(ids(state.players.p1.zones.hand), [12]);
  assert.deepEqual(ids(state.players.p2.zones.deck), [30]);
  assert.deepEqual(ids(state.players.p2.zones.discard), [11]);
});
