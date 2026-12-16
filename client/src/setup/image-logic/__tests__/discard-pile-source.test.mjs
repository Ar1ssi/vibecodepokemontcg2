import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hasDiscardAbility, resolveViewerIndex, toViewerCards } from '../discard-pile-source.mjs';

const viewCards = [
  { instanceId: 11, name: 'Potion', src: '/potion.png', type: 'Trainer' },
  { instanceId: 12, name: 'Pikachu', src: '/pikachu.png', type: 'Pokémon', rarity: 'Rare Holo' },
];

test('view cards become picker candidates the carousel can render', () => {
  const cards = toViewerCards(viewCards);
  assert.deepEqual(cards[0], {
    instanceId: 11,
    name: 'Potion',
    type: 'Trainer',
    rarity: undefined,
    image: { src: '/potion.png' },
  });
  assert.equal(cards[1].rarity, 'Rare Holo');
  assert.deepEqual(toViewerCards(undefined), []);
  // A card with no art still gets a usable shape rather than throwing.
  assert.deepEqual(toViewerCards([{ instanceId: 3 }])[0].image, { src: '' });
});

// I57: the discard pile of a server-drawn board is empty in the legacy zone array, so the
// viewer used to bail out; the clicked card now has to be found by instanceId.
test('the clicked card is located by instanceId, whatever the legacy index says', () => {
  const cards = toViewerCards(viewCards);
  assert.equal(resolveViewerIndex(cards, { startIndex: -1, instanceId: 11 }), 0);
  assert.equal(resolveViewerIndex(cards, { startIndex: 0, instanceId: 12 }), 1);
});

test('without an instanceId the viewer falls back to the index, then to the top of the pile', () => {
  const cards = toViewerCards(viewCards);
  assert.equal(resolveViewerIndex(cards, { startIndex: 0 }), 0);
  assert.equal(resolveViewerIndex(cards, {}), 1);
  assert.equal(resolveViewerIndex(cards, { startIndex: null, instanceId: 999 }), 1);
  assert.equal(resolveViewerIndex(cards, { startIndex: 9 }), 1);
  assert.equal(resolveViewerIndex(cards, { startIndex: -4 }), 0);
});

test('an empty pile reports nothing to show', () => {
  assert.equal(resolveViewerIndex([], { startIndex: 0 }), -1);
  assert.equal(resolveViewerIndex(undefined, {}), -1);
});

// Darkrai-GX Restoration (customhb-1046 set.json text): the viewer gives only these the Ability panel.
test('a Pokémon whose Ability works from the discard pile is recognised; others are not', () => {
  const restoration =
    'Once during your turn (before your attack), if this Pokémon is in your discard pile, you may put it onto your Bench. Then, attach a Darkness Energy card from your discard pile to this Pokémon.';
  assert.equal(hasDiscardAbility({ abilities: [{ name: 'Restoration', text: restoration }] }), true);
  assert.equal(hasDiscardAbility({ ability: { text: restoration } }), true);
  // Roto Motor reads the discard pile but is used from play.
  assert.equal(
    hasDiscardAbility({ abilities: [{ text: 'If you have 9 or more Pokémon Tool cards in your discard pile, ignore all Energy in the attack cost of each of this Pokémon’s attacks.' }] }),
    false
  );
  assert.equal(hasDiscardAbility({ name: 'Potion', type: 'Trainer' }), false);
  assert.equal(hasDiscardAbility(null), false);
});
