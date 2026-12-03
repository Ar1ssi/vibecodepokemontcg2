import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSeenCards, noteEvent, noteView, resetSeenCards, seenDecklist } from '../opp-seen-cards.mjs';

const card = (instanceId, name, supertype, extra = {}) => ({ instanceId, name, supertype, src: `img/${instanceId}`, ...extra });
const hidden = (instanceId) => ({ instanceId });

const viewOf = (zones, extra = {}) => ({
  gameId: 'room-1',
  them: { playerId: 'p2', zones: { deck: { count: 40 }, ...zones } },
  you: { playerId: 'p1', zones: {} },
  ...extra,
});

test('face-up opponent cards count once each, hidden ones not at all', () => {
  const seen = createSeenCards();
  const changed = noteView(
    seen,
    viewOf({
      active: [card(1, 'Pikachu ex', 'Pokémon'), card(2, 'Lightning Energy', 'Energy', { attachedTo: 1 })],
      bench: [card(3, 'Pikachu ex', 'Pokémon')],
      discard: [card(4, 'Ultra Ball', 'Trainer'), card(5, 'Ultra Ball', 'Trainer')],
      hand: [hidden(6), hidden(7), card(8, 'Iono', 'Trainer')],
      prizes: [hidden(9), card(10, 'Raichu', 'Pokémon')],
    })
  );
  assert.equal(changed, true);
  assert.deepEqual(seenDecklist(seen), [
    {
      key: 'pokemon',
      title: 'Pokémon',
      total: 3,
      rows: [
        { name: 'Pikachu ex', count: 2, src: 'img/1' },
        { name: 'Raichu', count: 1, src: 'img/10' },
      ],
    },
    {
      key: 'trainer',
      title: 'Trainer',
      total: 3,
      rows: [
        { name: 'Ultra Ball', count: 2, src: 'img/4' },
        { name: 'Iono', count: 1, src: 'img/8' },
      ],
    },
    { key: 'energy', title: 'Energy', total: 1, rows: [{ name: 'Lightning Energy', count: 1, src: 'img/2' }] },
  ]);
});

test('a card that moves is still one card; the same view again changes nothing', () => {
  const seen = createSeenCards();
  noteView(seen, viewOf({ active: [card(1, 'Pikachu ex', 'Pokémon')] }));
  assert.equal(noteView(seen, viewOf({ discard: [card(1, 'Pikachu ex', 'Pokémon')] })), false);
  assert.equal(seen.byInstance.size, 1);
});

test("the opponent's own Stadium counts, yours does not", () => {
  const seen = createSeenCards();
  noteView(seen, viewOf({}, { stadium: card(20, 'Artazon', 'Trainer', { ownerId: 'p1' }) }));
  assert.equal(seen.byInstance.size, 0);
  noteView(seen, viewOf({}, { stadium: card(21, 'Area Zero Underdepths', 'Trainer', { ownerId: 'p2' }) }));
  assert.deepEqual([...seen.byInstance.keys()], [21]);
});

test('a view of another game starts the list again; reset forgets everything', () => {
  const seen = createSeenCards();
  noteView(seen, viewOf({ active: [card(1, 'Pikachu ex', 'Pokémon')] }));
  assert.equal(noteView(seen, viewOf({}, { gameId: 'room-2' })), true);
  assert.equal(seen.byInstance.size, 0);
  noteView(seen, viewOf({ active: [card(1, 'Charmander', 'Pokémon')] }, { gameId: 'room-2' }));
  assert.equal(resetSeenCards(seen), true);
  assert.equal(resetSeenCards(seen), false);
});

test('reveals shown to this player count; peeks, reveals to others and own cards do not', () => {
  const seen = createSeenCards();
  const reveal = (cards, extra = {}) => ({ type: 'cardsRevealed', playerId: 'p2', cards, ...extra });
  assert.equal(noteEvent(seen, reveal([{ instanceId: 30, name: 'Rare Candy' }]), 'p1'), true);
  assert.equal(noteEvent(seen, reveal([{ instanceId: 31, name: 'Boss’s Orders' }], { revealedTo: 'p1' }), 'p1'), true);
  assert.equal(noteEvent(seen, reveal([{ instanceId: 32, name: 'Nest Ball' }], { toPlayerId: 'p1' }), 'p1'), true);
  assert.equal(noteEvent(seen, reveal([{ instanceId: 33, name: 'Secret' }], { peek: true }), 'p1'), false);
  assert.equal(noteEvent(seen, reveal([{ instanceId: 34, name: 'Secret' }], { revealedTo: 'p2' }), 'p1'), false);
  assert.equal(noteEvent(seen, { type: 'cardsRevealed', playerId: 'p1', cards: [{ instanceId: 35, name: 'Mine' }] }, 'p1'), false);
  assert.equal(noteEvent(seen, { type: 'cardsDrawn', playerId: 'p2', count: 2 }, 'p1'), false);
  assert.equal(noteEvent(seen, null, 'p1'), false);
  assert.deepEqual([...seen.byInstance.keys()], [30, 31, 32]);
  // Known only by name until the board shows the card: it waits under Other, then moves.
  assert.deepEqual(seenDecklist(seen).map((section) => section.key), ['other']);
  noteView(seen, viewOf({ discard: [card(30, 'Rare Candy', 'Trainer')] }));
  assert.deepEqual(
    seenDecklist(seen).map((section) => [section.key, section.total]),
    [['trainer', 1], ['other', 2]]
  );
});

test('a Trainer the opponent played is a Trainer at once', () => {
  const seen = createSeenCards();
  noteEvent(seen, { type: 'trainerPlayed', playerId: 'p2', instanceId: 40, name: 'Professor’s Research' }, 'p1');
  noteEvent(seen, { type: 'trainerPlayed', playerId: 'p1', instanceId: 41, name: 'Iono' }, 'p1');
  assert.deepEqual(seenDecklist(seen), [
    { key: 'trainer', title: 'Trainer', total: 1, rows: [{ name: 'Professor’s Research', count: 1, src: '' }] },
  ]);
});

test('a reused instance id with another name is the new card', () => {
  const seen = createSeenCards();
  noteView(seen, viewOf({ active: [card(1, 'Pikachu ex', 'Pokémon')] }));
  noteView(seen, viewOf({ active: [card(1, 'Charmander', 'Pokémon')] }));
  assert.deepEqual(seenDecklist(seen)[0].rows.map((row) => row.name), ['Charmander']);
});

test('engine cards carry their kind in `type`; one known by name alone waits under Other', () => {
  // shared/engine/reduce/turn.mjs loadDeckCommand: a deck row's kind is the card's `type`.
  const seen = createSeenCards();
  noteView(
    seen,
    viewOf({
      active: [{ instanceId: 1, name: 'Pikachu ex', type: 'Pokémon', supertype: '' }],
      bench: [{ instanceId: 2, name: 'Electrode', type: 'Pokémon', attachedTo: 1, asEnergy: { provides: ['Lightning'] } }],
      discard: [
        { instanceId: 3, name: 'Energy Retrieval', type: 'Trainer' },
        { instanceId: 4, name: 'Basic Lightning Energy', type: 'Energy' },
      ],
    })
  );
  noteEvent(seen, { type: 'cardsRevealed', playerId: 'p2', cards: [{ instanceId: 5, name: 'Energy Search' }] }, 'p1');
  assert.deepEqual(
    seenDecklist(seen).map((section) => [section.key, section.rows.map((row) => row.name)]),
    [
      ['pokemon', ['Electrode', 'Pikachu ex']],
      ['trainer', ['Energy Retrieval']],
      ['energy', ['Basic Lightning Energy']],
      ['other', ['Energy Search']],
    ]
  );
});
