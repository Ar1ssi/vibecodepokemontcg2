import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  deckCardCount,
  deckLoaderOptions,
  deckLoaderTargets,
  pickedDeckId,
} from '../battle-deck-loader.mjs';

const group = (...counts) => ({ cards: counts.map((count) => ({ count, data: {} })) });

const library = {
  order: ['b', 'a', 'empty', 'bb'],
  decks: {
    a: { id: 'a', name: 'Charizard ex', cards: { Charizard: group(3), 'Fire Energy': group(10, 2) } },
    b: { id: 'b', name: '  ', cards: { Pikachu: group(4) } },
    empty: { id: 'empty', name: 'Nothing yet', cards: {} },
    bb: { id: 'bb', name: 'Prerelease', cards: { Eevee: group(40) }, format: 'build-battle' },
  },
};

test('a deck counts every printing of every card', () => {
  assert.equal(deckCardCount(library.decks.a.cards), 15);
  assert.equal(deckCardCount({}), 0);
  assert.equal(deckCardCount(null), 0);
  assert.equal(deckCardCount({ Odd: { cards: [{ count: 'x' }, { count: -2 }, null] } }), 0);
});

test('options follow library order, skip empty decks and name the format', () => {
  assert.deepEqual(deckLoaderOptions(library), [
    { id: 'b', label: 'Untitled deck (4)' },
    { id: 'a', label: 'Charizard ex (15)' },
    { id: 'bb', label: 'Prerelease (40) · B&B' },
  ]);
  assert.deepEqual(deckLoaderOptions({}), []);
  assert.deepEqual(deckLoaderOptions(undefined), []);
});

test('the pick stays put, else falls back to the last deck played, else the first', () => {
  const options = deckLoaderOptions(library);
  assert.equal(pickedDeckId(options, { current: 'bb', lastPlayed: 'a' }), 'bb');
  assert.equal(pickedDeckId(options, { current: 'gone', lastPlayed: 'a' }), 'a');
  assert.equal(pickedDeckId(options, { current: 'gone', lastPlayed: 'empty' }), 'b');
  assert.equal(pickedDeckId([], { current: 'a' }), null);
});

test('in a room only your own playmat can be loaded', () => {
  assert.deepEqual(deckLoaderTargets({ inRoom: true }), ['self']);
  assert.deepEqual(deckLoaderTargets({ inRoom: false }), ['self', 'opp']);
});
