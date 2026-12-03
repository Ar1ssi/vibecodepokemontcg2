import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deckLoadLocked } from '../deck-load-lock.mjs';

const live = { serverAuthoritative: true, roomFormat: { dealt: false } };
const rules = (over = {}) => ({ enabled: true, startingActiveDone: false, turnNumber: 0, ...over });

test('deck load is open before the deal', () => {
  assert.equal(deckLoadLocked(live, rules()), false);
});

test('deck load is locked once the cards are dealt, before Starting Actives are set', () => {
  assert.equal(deckLoadLocked({ ...live, roomFormat: { dealt: true } }, rules()), true);
});

test('deck load is locked once Starting Actives are set or a turn has begun', () => {
  assert.equal(deckLoadLocked(live, rules({ startingActiveDone: true })), true);
  assert.equal(deckLoadLocked(live, rules({ turnNumber: 3 })), true);
});

test('free play (rules off) and a local non-server game are never locked', () => {
  assert.equal(deckLoadLocked(live, rules({ enabled: false, turnNumber: 3 })), false);
  assert.equal(deckLoadLocked({ serverAuthoritative: false }, rules({ turnNumber: 3 })), false);
  assert.equal(deckLoadLocked(undefined, undefined), false);
});
