// The sidebox Attack button's card (designs 074 A3, 094): under server views the zone arrays hold
// plain data, so the focus card is the top of the stack paired with its registry <img>.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { activeFocusCard, fighterFocusCard, focusCardOf } from '../in-play-focus-card.mjs';

const pokemon = (instanceId, extra = {}) => ({ instanceId, name: `Pokémon ${instanceId}`, type: 'Pokémon', supertype: 'Pokémon', stage: 'Basic', ...extra });
const energy = (instanceId, attachedTo) => ({ instanceId, name: 'Basic Fire Energy', type: 'Energy', supertype: 'Energy', attachedTo });

// The renderer's registry: each rendered card's <img> carries the card data and its side.
function registryOf(cards, user = 'self') {
  const registry = new Map();
  for (const card of cards) registry.set(card.instanceId, { element: { card, user, closest: () => null } });
  return registry;
}

test('Active Spot under a server view: the focus card is the view card paired with its image', () => {
  const active = [pokemon(10), energy(11, 10)];
  const registry = registryOf(active);
  const card = activeFocusCard(active, registry);
  assert.equal(card.instanceId, 10);
  assert.equal(card.image, registry.get(10).element);
  assert.equal(card.user, 'self');
});

test('an evolved Active Pokémon opens with its Evolution, the card the server reads attackIndex against', () => {
  const active = [pokemon(10), pokemon(12, { stage: 'Stage 1', attachedTo: 10 }), energy(11, 10)];
  const card = activeFocusCard(active, registryOf(active));
  assert.equal(card.instanceId, 12);
});

test('an empty Active Spot, or a Pokémon with no rendered image yet, has no focus card', () => {
  assert.equal(activeFocusCard([], new Map()), null);
  assert.equal(activeFocusCard(undefined, new Map()), null);
  assert.equal(activeFocusCard([pokemon(10)], new Map()), null);
  assert.equal(focusCardOf([pokemon(10)], null, registryOf([pokemon(10)])), null);
});

test('swapped side: the Attack button opens a fighter the server lets attack before the others', () => {
  const bench = [pokemon(20), energy(21, 20), pokemon(22), pokemon(24)];
  const card = fighterFocusCard(bench, [24, 22], registryOf(bench));
  assert.equal(card.instanceId, 22, 'the first ready fighter in row order');
  assert.equal(fighterFocusCard(bench, [], registryOf(bench)).instanceId, 20, 'none ready: the first fighter');
});

test('swapped side: an evolved fighter opens with its Evolution, and attached cards are never fighters', () => {
  const bench = [pokemon(20), pokemon(23, { stage: 'Stage 1', attachedTo: 20 }), energy(21, 20)];
  const card = fighterFocusCard(bench, [20], registryOf(bench));
  assert.equal(card.instanceId, 23);
});

test('swapped side: a fighter with no rendered image is passed over; an empty row has no focus card', () => {
  const bench = [pokemon(20), pokemon(22)];
  const registry = registryOf([bench[1]]);
  assert.equal(fighterFocusCard(bench, [20], registry).instanceId, 22);
  assert.equal(fighterFocusCard([], [20], registry), null);
  assert.equal(fighterFocusCard(undefined, undefined, undefined), null);
});
