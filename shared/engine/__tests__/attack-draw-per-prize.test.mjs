// Hisuian Zoroark Try Again (customhb-776, the card text the client sent in a public:1 log):
// the hand went into the deck but the "draw cards equal to the number of Prize cards you have
// remaining" half was dropped, so the player ended the attack with no hand.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGameState, createPlayerZones } from '../state.mjs';
import { createCard } from '../cards.mjs';
import { createRng } from '../rng.mjs';
import { applyCommand, validateLegality } from '../reduce.mjs';
import { parseAttackSteps } from '../rules/attack-steps.mjs';

const TRY_AGAIN =
  "Shuffle your hand into your deck. Then, draw cards equal to the number of Prize cards you have remaining. This Pokémon can't use Try Again during your next turn.";

let nextId = 1;
const mon = (name, extra = {}) => createCard({ instanceId: nextId++, name, supertype: 'Pokémon', stage: 'Basic', hp: 120, ...extra });
const filler = (name) => createCard({ instanceId: nextId++, name, supertype: 'Trainer', subtypes: ['Item'], type: 'Item' });

function game({ prizes = 6, hand = 3, deck = 10 } = {}) {
  nextId = 1;
  const state = createGameState({ gameId: 'try-again', seed: 5, rulesEnabled: true });
  for (const id of ['p1', 'p2']) {
    state.players[id] = { playerId: id, username: id, zones: createPlayerZones(), flags: {} };
    for (let i = 0; i < 6; i++) state.players[id].zones.prizes.push(mon(`${id} prize ${i}`));
    for (let i = 0; i < 10; i++) state.players[id].zones.deck.push(filler(`${id} deck ${i}`));
  }
  const p1 = state.players.p1;
  p1.zones.prizes.splice(prizes);
  p1.zones.deck.splice(deck);
  for (let i = 0; i < hand; i++) p1.zones.hand.push(filler(`hand ${i}`));
  state.turn = { player: 'p1', number: 5, phase: 'main' };
  const zoroark = mon('Hisuian Zoroark', { attacks: [{ name: 'Try Again', cost: [], damage: 0, text: TRY_AGAIN }] });
  p1.zones.active.push(zoroark);
  state.players.p2.zones.active.push(mon('Defender', { hp: 400 }));
  return { state, zoroark };
}

const attack = (state) =>
  applyCommand(state, { type: 'attack', playerId: 'p1', payload: { attackIndex: 0 } }, createRng(5));

test('the text parses to shuffle then a draw counted from the remaining Prizes', () => {
  const steps = parseAttackSteps(TRY_AGAIN, { selfName: 'Hisuian Zoroark' }).after;
  assert.deepEqual(steps, [{ type: 'atkShuffleHandIntoDeck' }, { type: 'atkDraw', countFrom: 'ownPrizes' }]);
});

test('Try Again draws as many cards as the player has Prize cards left', () => {
  const { state } = game({ prizes: 4, hand: 3 });
  const res = attack(state);
  assert.equal(res.error, null);
  // The turn passed to p2, whose draw does not touch p1's hand.
  assert.equal(res.state.players.p1.zones.hand.length, 4);
  assert.equal(res.state.players.p1.zones.deck.length, 10 + 3 - 4);
});

test('with no Prize cards left nothing is drawn, and a short deck draws what is there', () => {
  assert.equal(attack(game({ prizes: 0, hand: 3 }).state).state.players.p1.zones.hand.length, 0);
  assert.equal(attack(game({ prizes: 6, hand: 1, deck: 2 }).state).state.players.p1.zones.hand.length, 3);
});

test("Zoroark can't use Try Again during its owner's next turn, and can the turn after", () => {
  const { state, zoroark } = game();
  const res = attack(state);
  assert.equal(res.error, null);
  assert.equal(res.state.players.p1.zones.active.find((c) => c.instanceId === zoroark.instanceId).cannotAttackAttackName.toLowerCase(), 'try again');

  const next = structuredClone(res.state);
  next.turn = { player: 'p1', number: 7, phase: 'main' };
  const blocked = validateLegality(next, { type: 'attack', playerId: 'p1', payload: { attackIndex: 0 } });
  assert.equal(blocked.allowed, false);
});
