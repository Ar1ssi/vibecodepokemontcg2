// The view's `actionVerdicts.bench`: a Benched Pokémon of a normal board with an attack that prints
// the Bench clause gets that attack judged, as a command naming it would be (I196, I263). Card text:
// Hisuian Zorua Trick, customhb-749 (the set.json record the room served); Alakazam ex Dimensional
// Hand as in attack-from-bench.test.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGameState, createPlayerZones } from '../state.mjs';
import { createCard } from '../cards.mjs';
import { actionVerdictsFor } from '../reduce/action-verdicts.mjs';

const BENCH_TEXT = 'This attack can be used even if this Pokémon is on the Bench.';
const TRICK_TEXT = `Switch your opponent's Pokémon Tool card with this Pokémon's attached Pokémon Tool card. ${BENCH_TEXT}`;

let nextId = 1;
const mon = (name, extra = {}) =>
  createCard({ instanceId: nextId++, name, supertype: 'Pokémon', stage: 'Basic', hp: 60, ...extra });
const psychic = (attachedTo) =>
  createCard({
    instanceId: nextId++,
    name: 'Basic Psychic Energy',
    supertype: 'Energy',
    subtypes: ['Basic'],
    energyType: 'Psychic',
    type: 'Energy',
    attachedTo,
  });

function board({ turnPlayer = 'p1', alakazamEnergy = 2 } = {}) {
  nextId = 1;
  const state = createGameState({ gameId: 'bench-verdicts', seed: 3, rulesEnabled: true });
  for (const id of ['p1', 'p2']) {
    state.players[id] = { playerId: id, username: id, zones: createPlayerZones(), flags: {} };
    for (let i = 0; i < 6; i++) state.players[id].zones.prizes.push(mon(`${id} prize ${i}`));
    for (let i = 0; i < 10; i++) state.players[id].zones.deck.push(mon(`${id} deck ${i}`));
  }
  state.turn = { player: turnPlayer, number: 3, phase: 'main' };
  const bench = state.players.p1.zones.bench;
  state.players.p1.zones.active.push(mon('Pikachu', { attacks: [{ name: 'Gnaw', cost: [], damage: '10', text: '' }] }));
  const zorua = mon('Hisuian Zorua', { attacks: [{ name: 'Trick', cost: [], damage: 0, text: TRICK_TEXT }] });
  const alakazam = mon('Alakazam ex', {
    hp: 310,
    attacks: [
      { name: 'Mind Jack', cost: ['Colorless'], damage: '90', text: '' },
      { name: 'Dimensional Hand', cost: ['Psychic', 'Psychic'], damage: '120', text: BENCH_TEXT },
    ],
  });
  const plain = mon('Squirtle', { attacks: [{ name: 'Tackle', cost: [], damage: '10', text: '' }] });
  bench.push(zorua, alakazam, plain);
  for (let i = 0; i < alakazamEnergy; i++) bench.push(psychic(alakazam.instanceId));
  state.players.p2.zones.active.push(mon('Defender', { hp: 400 }));
  return { state, zorua, alakazam, plain };
}

test('a Benched Pokémon with a Bench-clause attack gets its verdicts; one without gets none', () => {
  const b = board();
  const { bench } = actionVerdictsFor(b.state, 'p1');
  assert.deepEqual(Object.keys(bench).map(Number).sort(), [b.zorua.instanceId, b.alakazam.instanceId].sort());
  assert.equal(bench[b.plain.instanceId], undefined);
});

test('Trick (no cost) from the Bench is allowed on your turn', () => {
  const b = board();
  const trick = actionVerdictsFor(b.state, 'p1').bench[b.zorua.instanceId].attacks[0];
  assert.equal(trick.allowed, true);
  assert.equal(trick.energy, true);
});

test('only the clause attack is allowed: Mind Jack from the Bench is refused, Dimensional Hand is paid', () => {
  const b = board();
  const [mindJack, hand] = actionVerdictsFor(b.state, 'p1').bench[b.alakazam.instanceId].attacks;
  assert.equal(mindJack.allowed, false);
  assert.match(mindJack.reason, /Benched Pokémon can't attack/);
  assert.equal(hand.allowed, true);
});

test('an unpaid Bench attack is refused with energy false', () => {
  const b = board({ alakazamEnergy: 1 });
  const hand = actionVerdictsFor(b.state, 'p1').bench[b.alakazam.instanceId].attacks[1];
  assert.equal(hand.allowed, false);
  assert.equal(hand.energy, false);
});

test("on the opponent's turn the Bench attack is refused", () => {
  const b = board({ turnPlayer: 'p2' });
  const trick = actionVerdictsFor(b.state, 'p1').bench[b.zorua.instanceId].attacks[0];
  assert.equal(trick.allowed, false);
});

test('a board with no Bench-clause attack adds no `bench` key', () => {
  const b = board();
  b.state.players.p1.zones.bench.splice(0, b.state.players.p1.zones.bench.length, b.plain);
  assert.equal('bench' in actionVerdictsFor(b.state, 'p1'), false);
});
