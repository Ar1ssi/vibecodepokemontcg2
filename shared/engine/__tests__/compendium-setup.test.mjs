// Design 075 slice 23 — Setup: mulligan until a Basic, Prizes after the mulligans, and a deck
// with no Basic Pokémon is refused. Rulings 821, 869 (compendium.pokegym.net).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGameState } from '../state.mjs';
import { createCard, isBasicPokemon } from '../cards.mjs';
import { createRng } from '../rng.mjs';
import { setupGame } from '../setup.mjs';
import { applyCommand } from '../reduce.mjs';

const ONLY_BASIC_ID = 1;

function deck({ basics = 1, size = 60, idBase = 0 } = {}) {
  const cards = [];
  for (let i = 0; i < size; i++) {
    const instanceId = idBase + i + 1;
    cards.push(
      i < basics
        ? createCard({ instanceId, name: 'Pikachu', supertype: 'Pokémon', stage: 'Basic' })
        : createCard({ instanceId, name: 'Lightning Energy', supertype: 'Energy', type: 'Energy' })
    );
  }
  return cards;
}

const game = (p1Deck, p2Deck, seed) =>
  createGameState({ players: { p1: { username: 'A', zones: { deck: p1Deck } }, p2: { username: 'B', zones: { deck: p2Deck } } }, seed });

test('one Basic in 60 cards over 300 seeds: the hand always has it and the Prizes never do (821)', () => {
  for (let seed = 1; seed <= 300; seed++) {
    const state = game(deck(), deck({ basics: 10, idBase: 100 }), seed);
    const result = setupGame(state, { rng: createRng(seed) });
    assert.equal(result.error, undefined);
    const p1 = state.players.p1.zones;
    assert.ok(p1.hand.some(isBasicPokemon), `seed ${seed}: p1 opens with a Basic`);
    assert.ok(!p1.prizes.some((c) => c.instanceId === ONLY_BASIC_ID), `seed ${seed}: the only Basic is not a Prize`);
    assert.equal(p1.prizes.length, 6);
    assert.equal(p1.hand.length + p1.deck.length + p1.prizes.length, 60);
  }
});

test('the Prize cards are dealt after the last mulligan', () => {
  const state = game(deck(), deck({ basics: 10, idBase: 100 }), 12345);
  const { events, mulligans } = setupGame(state, { rng: createRng(12345) });
  assert.ok(mulligans.p1 > 0);
  const lastMulligan = events.map((e) => e.type).lastIndexOf('mulliganTaken');
  const prizes = events.findIndex((e) => e.type === 'prizesSet');
  assert.ok(prizes > lastMulligan, 'prizesSet follows every mulliganTaken');
});

test('a deck with no Basic Pokémon is refused before anything is dealt (869)', () => {
  const state = game(deck({ basics: 0 }), deck({ basics: 10, idBase: 100 }), 7);
  const result = setupGame(state, { rng: createRng(7) });
  assert.equal(result.error, 'no_basic_pokemon');
  assert.equal(result.playerId, 'p1');
  assert.equal(state.players.p1.zones.hand.length, 0);
  assert.equal(state.players.p1.zones.deck.length, 60);

  const command = applyCommand(game(deck({ basics: 0 }), deck({ basics: 10, idBase: 100 }), 7), { type: 'setup', payload: {}, playerId: 'p1' }, createRng(7));
  assert.equal(command.error, 'no_basic_pokemon');
});

test('bonus draws still equal the net mulligan difference', () => {
  const state = game(deck(), deck({ basics: 10, idBase: 100 }), 12345);
  const { events, mulligans } = setupGame(state, { rng: createRng(12345), firstPlayerId: 'p1' });
  const bonus = events.filter((e) => e.type === 'bonusDrawAwarded' && e.playerId === 'p2').length;
  assert.equal(bonus, mulligans.p1 - mulligans.p2);
  assert.equal(state.players.p2.zones.hand.length, 7 + bonus);
});
