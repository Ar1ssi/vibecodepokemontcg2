import { test } from 'node:test';
import assert from 'node:assert/strict';
import { peerSetupDealtByServer, setupDealPlan } from '../setup-deal.mjs';

test('peerSetupDealtByServer: the opponent\'s relayed setup in a server-dealt 2P room only names the deal', () => {
  const room = { isTwoPlayer: true, serverAuthoritative: true, solo: false };
  assert.equal(peerSetupDealtByServer({ ...room, user: 'opp', emit: false }), true);
  // Your own setup, and one you send for the opponent, still run.
  assert.equal(peerSetupDealtByServer({ ...room, user: 'self', emit: false }), false);
  assert.equal(peerSetupDealtByServer({ ...room, user: 'opp', emit: true }), false);
  // Without a server deal there is no view of it to keep: the relay deals the far side as before.
  assert.equal(peerSetupDealtByServer({ ...room, serverAuthoritative: false, user: 'opp', emit: false }), false);
  assert.equal(peerSetupDealtByServer({ ...room, isTwoPlayer: false, user: 'opp', emit: false }), false);
  assert.equal(peerSetupDealtByServer({ ...room, solo: true, user: 'opp', emit: false }), false);
  assert.equal(peerSetupDealtByServer(), false);
});

test('setupDealPlan: a Build & Battle deck of 40 deals 7 to hand and 4 Prizes', () => {
  assert.deepEqual(setupDealPlan(40, { format: 'build-battle' }), { hand: 7, prizes: 4 });
});

test('setupDealPlan: Standard, a missing format and an unknown one deal 6 Prizes', () => {
  assert.deepEqual(setupDealPlan(60, { format: 'tcg' }), { hand: 7, prizes: 6 });
  assert.deepEqual(setupDealPlan(60), { hand: 7, prizes: 6 });
  assert.deepEqual(setupDealPlan(60, { format: 'pocket' }), { hand: 7, prizes: 6 });
});

test('setupDealPlan: a short Build & Battle deck deals only what is left after the hand', () => {
  assert.deepEqual(setupDealPlan(10, { format: 'build-battle' }), { hand: 7, prizes: 3 });
  assert.deepEqual(setupDealPlan(3, { format: 'build-battle' }), { hand: 3, prizes: 0 });
});
