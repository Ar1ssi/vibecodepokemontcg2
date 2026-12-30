// N with Mount Coronet in play, Iono's own gate, and Mega Lopunny ex Frustration. Card texts: N and Iono from
// out/pkmn-trainer-cards.json (Dark Explorers 96, Paldea Evolved 185); Mount Coronet (customhb-1216) and Mega Lopunny ex
// (customhb-699) from the published Homebrew set (ptcg-sim.onrender.com /api/tcgdex/v2/en/cards/customhb-<n>).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGameState, createPlayerZones } from '../state.mjs';
import { createCard } from '../cards.mjs';
import { createRng } from '../rng.mjs';
import { applyCommand } from '../reduce.mjs';

const N_TEXT =
  'Each player shuffles his or her hand into his or her deck. Then, each player draws a card for each of his or her remaining Prize cards.';
const IONO_TEXT =
  'Each player shuffles their hand and puts it on the bottom of their deck. If either player put any cards on the bottom of their deck in this way, each player draws a card for each of their remaining Prize cards.';
const CORONET_TEXT =
  "For as long as this Stadium is in play, each player turns all of their Prize cards face up. Once during each player's turn, that player may put 1 of their Prize cards into their hand, then put 1 card from their hand as a Prize card. When this Stadium is removed from play, each player shuffles all of their Prize cards into their deck. Then, each player puts that many cards from the top of their deck as Prize cards.";
const FRUSTRATION = {
  name: 'Frustration',
  cost: [],
  damage: '90+',
  text: 'This attack does 50 more damage if this Pokémon has any damage counters on it.',
};

let nextId = 1;
const mon = (name, extra = {}) =>
  createCard({ instanceId: nextId++, name, supertype: 'Pokémon', stage: 'Basic', hp: 100, types: ['Colorless'], ...extra });
const trainer = (name, subtype, extra = {}) =>
  createCard({ instanceId: nextId++, name, supertype: 'Trainer', subtypes: [subtype], type: subtype, trainerType: subtype, ...extra });

/** p1 to play; `hand` is p1's hand size besides the played card; p2 holds `oppHand` cards; p2 has 4 Prize cards. */
function game({ hand = 3, oppHand = 3, coronet = false } = {}) {
  const state = createGameState({ gameId: 'coronet-n', seed: 3, rulesEnabled: true });
  for (const id of ['p1', 'p2']) {
    state.players[id] = { playerId: id, username: id, zones: createPlayerZones(), flags: {} };
    for (let i = 0; i < 6; i++) state.players[id].zones.prizes.push(mon(`${id} prize ${i}`));
    for (let i = 0; i < 12; i++) state.players[id].zones.deck.push(trainer(`${id} deck ${i}`, 'Item'));
  }
  for (let i = 0; i < hand; i++) state.players.p1.zones.hand.push(trainer(`p1 hand ${i}`, 'Item'));
  for (let i = 0; i < oppHand; i++) state.players.p2.zones.hand.push(trainer(`p2 hand ${i}`, 'Item'));
  state.players.p2.zones.prizes.splice(0, 2);
  state.players.p1.zones.active.push(mon('Mine'));
  state.players.p2.zones.active.push(mon('Theirs', { hp: 400 }));
  state.turn = { player: 'p1', number: 5, phase: 'main' };
  if (coronet) state.stadium = { ...trainer('Mount Coronet', 'Stadium', { text: CORONET_TEXT, effect: CORONET_TEXT }), ownerId: 'p1' };
  return state;
}

const play = (state, name, text) => {
  const card = trainer(name, 'Supporter', { text, effect: text });
  state.players.p1.zones.hand.push(card);
  return applyCommand(state, { type: 'playTrainer', playerId: 'p1', payload: { instanceId: card.instanceId } }, createRng(3));
};
const handSizes = (res) => [res.state.players.p1.zones.hand.length, res.state.players.p2.zones.hand.length];

test('N draws a card per remaining Prize for each player, with Mount Coronet in play', () => {
  assert.deepEqual(handSizes(play(game({ coronet: true }), 'N', N_TEXT)), [6, 4]);
});

test('N played as the only card in hand still draws (Mount Coronet swapped the last card into the Prizes)', () => {
  assert.deepEqual(handSizes(play(game({ hand: 0, coronet: true }), 'N', N_TEXT)), [6, 4]);
  // Both hands empty: N prints no condition, so both players still draw.
  assert.deepEqual(handSizes(play(game({ hand: 0, oppHand: 0, coronet: true }), 'N', N_TEXT)), [6, 4]);
});

test('N shuffles the hands into the decks; Iono puts them on the bottom', () => {
  const n = play(game(), 'N', N_TEXT);
  assert.ok(n.events.some((e) => e.type === 'cardsShuffledIntoDeck'));
  assert.ok(!n.events.some((e) => e.type === 'cardsMovedToDeckBottom'));
  const iono = play(game(), 'Iono', IONO_TEXT);
  assert.ok(iono.events.some((e) => e.type === 'cardsMovedToDeckBottom'));
});

test("Iono keeps its gate: nobody draws if no one put cards on the bottom", () => {
  assert.deepEqual(handSizes(play(game({ hand: 0, oppHand: 0 }), 'Iono', IONO_TEXT)), [0, 0]);
});

test('Mega Lopunny ex Frustration adds 50 only while it has damage counters', () => {
  const hit = (damage) => {
    const state = game();
    state.players.p1.zones.active = [mon('Mega Lopunny ex', { hp: 170, damage, attacks: [FRUSTRATION] })];
    const res = applyCommand(state, { type: 'attack', playerId: 'p1', payload: { attackIndex: 0 } }, createRng(3));
    return res.state.players.p2.zones.active[0].damage;
  };
  assert.equal(hit(0), 90);
  assert.equal(hit(30), 140);
});
