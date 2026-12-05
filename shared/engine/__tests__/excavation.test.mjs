// Excadrill Excavation (customhb set.json, customhb-1194, as the game log carries it): "Once during
// your turn, you may look at the bottom card of your deck. If it's a {F} Energy, attach it to one
// of your Pokémon. Otherwise, discard that card." The cardback also carries the print without the
// last sentence (PR 338) and with "Otherwise, put that card in your hand." (PR 336).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGameState, createPlayerZones } from '../state.mjs';
import { createCard } from '../cards.mjs';
import { createRng } from '../rng.mjs';
import { applyCommand } from '../reduce.mjs';

const EXCAVATION =
  "Once during your turn, you may look at the bottom card of your deck. If it's a {F} Energy, attach it to one of your Pokémon. Otherwise, discard that card.";

let nextId = 1;
const mon = (name, extra = {}) =>
  createCard({ instanceId: nextId++, name, supertype: 'Pokémon', stage: 'Basic', hp: 100, ...extra });
const energy = (type) =>
  createCard({ instanceId: nextId++, name: `Basic ${type} Energy`, supertype: 'Energy', subtypes: ['Basic'], energyType: type });
const item = (name) => createCard({ instanceId: nextId++, name, supertype: 'Trainer', subtypes: ['Item'], type: 'Item' });

function board(bottom, { bench = 0, text = EXCAVATION } = {}) {
  nextId = 1;
  const state = createGameState({ gameId: 'excavation', seed: 5, rulesEnabled: true });
  for (const id of ['p1', 'p2']) {
    state.players[id] = { playerId: id, username: id, zones: createPlayerZones(), flags: {} };
    for (let i = 0; i < 6; i++) state.players[id].zones.prizes.push(item('Prize'));
    for (let i = 0; i < 5; i++) state.players[id].zones.deck.push(item('Deck'));
  }
  state.players.p1.zones.deck.push(bottom);
  state.turn = { player: 'p1', number: 3, phase: 'main' };
  const excadrill = mon('Excadrill', {
    stage: 'Stage1',
    evolvesFrom: 'Drilbur',
    types: ['Fighting'],
    abilities: [{ type: 'Ability', name: 'Excavation', text }],
  });
  state.players.p1.zones.active.push(excadrill);
  for (let i = 0; i < bench; i++) state.players.p1.zones.bench.push(mon(`Bench ${i}`));
  state.players.p2.zones.active.push(mon('Defender'));
  return { state, excadrill };
}

const use = (state, excadrill) =>
  applyCommand(state, { type: 'useAbility', playerId: 'p1', payload: { instanceId: excadrill.instanceId, abilityIndex: 0 } }, createRng(5));

test('Excavation: a {F} Energy at the bottom goes onto your only Pokémon, not the discard pile', () => {
  const fighting = energy('Fighting');
  const { state, excadrill } = board(fighting);
  const res = use(state, excadrill);
  assert.equal(res.error, null);
  const p1 = res.state.players.p1;
  assert.equal(p1.zones.active.find((c) => c.instanceId === fighting.instanceId)?.attachedTo, excadrill.instanceId);
  assert.equal(p1.zones.deck.length, 5);
  assert.equal(p1.zones.discard.length, 0);
  assert.ok(res.events.some((e) => e.type === 'cardsRevealed' && e.cards[0].instanceId === fighting.instanceId));
});

test('Excavation: with a Bench, the player picks the Pokémon', () => {
  const fighting = energy('Fighting');
  const { state, excadrill } = board(fighting, { bench: 1 });
  const asked = use(state, excadrill);
  assert.equal(asked.error, null);
  const choice = asked.state.pendingChoice;
  assert.ok(choice, 'a target choice is pending');
  const benched = asked.state.players.p1.zones.bench[0];
  const res = applyCommand(
    asked.state,
    { type: 'resolveChoice', playerId: 'p1', payload: { choiceId: choice.choiceId, selection: [benched.instanceId] } },
    createRng(5)
  );
  assert.equal(res.error, null);
  const p1 = res.state.players.p1;
  assert.equal(p1.zones.bench.find((c) => c.instanceId === fighting.instanceId)?.attachedTo, benched.instanceId);
  assert.equal(p1.zones.deck.length, 5);
});

test('Excavation: anything else at the bottom is discarded', () => {
  for (const bottom of [energy('Water'), item('Bottom Item')]) {
    const { state, excadrill } = board(bottom);
    const res = use(state, excadrill);
    assert.equal(res.error, null);
    const p1 = res.state.players.p1;
    assert.deepEqual(p1.zones.discard.map((c) => c.instanceId), [bottom.instanceId]);
    assert.equal(p1.zones.deck.length, 5);
  }
});

test('Excavation without "Otherwise": anything else stays on the bottom of the deck', () => {
  const text = EXCAVATION.replace(' Otherwise, discard that card.', '');
  const bottom = item('Bottom Item');
  const { state, excadrill } = board(bottom, { text });
  const res = use(state, excadrill);
  assert.equal(res.error, null);
  const p1 = res.state.players.p1;
  assert.equal(p1.zones.discard.length, 0);
  assert.equal(p1.zones.deck.at(-1).instanceId, bottom.instanceId);
});

test('Excavation "Otherwise, put that card in your hand": anything else goes to the hand', () => {
  const text = EXCAVATION.replace('discard that card', 'put that card in your hand');
  const bottom = item('Bottom Item');
  const { state, excadrill } = board(bottom, { text });
  const res = use(state, excadrill);
  assert.equal(res.error, null);
  const p1 = res.state.players.p1;
  assert.ok(p1.zones.hand.some((c) => c.instanceId === bottom.instanceId));
  assert.equal(p1.zones.deck.length, 5);
});
