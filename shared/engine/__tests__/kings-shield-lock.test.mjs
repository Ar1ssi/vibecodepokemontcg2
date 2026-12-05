// Aegislash King's Shield (customhb set.json, customhb-688; out/pkmn-pokemon-cards.json): "Prevent all
// damage done to this Pokémon by attacks during your opponent's next turn. This Pokémon can't use
// King's Shield during your next turn." customhb carries the card with straight and with curly
// apostrophes; either way the attack is locked on the owner's next turn and free the turn after.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGameState, createPlayerZones } from '../state.mjs';
import { createCard } from '../cards.mjs';
import { createRng } from '../rng.mjs';
import { applyCommand } from '../reduce.mjs';

const PRINTS = {
  straight: {
    name: "King's Shield",
    text: "Prevent all damage done to this Pokémon by attacks during your opponent's next turn. This Pokémon can't use King's Shield during your next turn.",
  },
  curly: {
    name: 'King’s Shield',
    text: 'Prevent all damage done to this Pokémon by attacks during your opponent’s next turn. This Pokémon can’t use King’s Shield during your next turn.',
  },
};

let nextId = 1;
const mon = (name, extra = {}) =>
  createCard({ instanceId: nextId++, name, supertype: 'Pokémon', stage: 'Basic', hp: 200, ...extra });
const item = () => createCard({ instanceId: nextId++, name: 'Deck', supertype: 'Trainer', subtypes: ['Item'], type: 'Item' });

// An evolved Aegislash (Honedge → Doublade → Aegislash) against a Defender that only attacks.
function game(print) {
  nextId = 1;
  const state = createGameState({ gameId: 'kings-shield', seed: 1, rulesEnabled: true });
  for (const id of ['p1', 'p2']) {
    state.players[id] = { playerId: id, username: id, zones: createPlayerZones(), flags: {} };
    for (let i = 0; i < 6; i++) {
      state.players[id].zones.prizes.push(item());
      state.players[id].zones.deck.push(item());
    }
  }
  const honedge = mon('Honedge', { hp: 60 });
  const doublade = mon('Doublade', { stage: 'Stage1', evolvesFrom: 'Honedge', hp: 90, attachedTo: honedge.instanceId });
  const aegislash = mon('Aegislash', {
    stage: 'Stage2',
    evolvesFrom: 'Doublade',
    hp: 140,
    attachedTo: honedge.instanceId,
    attacks: [{ ...print, cost: [], damage: '50' }],
  });
  state.players.p1.zones.active.push(honedge, doublade, aegislash);
  state.players.p2.zones.active.push(mon('Defender', { attacks: [{ name: 'Hit', cost: [], damage: '10', text: '' }] }));
  state.turn = { player: 'p1', number: 3, phase: 'main' };
  return state;
}

const rng = createRng(1);
function act(state, playerId, type, payload = {}) {
  const res = applyCommand(state, { type, playerId, payload }, rng);
  return { state: res.error ? state : res.state, error: res.error };
}

for (const [label, print] of Object.entries(PRINTS)) {
  test(`King's Shield (${label} apostrophes): locked on the next turn, usable the turn after`, () => {
    let { state, error } = act(game(print), 'p1', 'attack', { attackIndex: 0 });
    assert.equal(error, null);
    ({ state } = act(state, 'p2', 'attack', { attackIndex: 0 }));
    assert.equal(state.turn.player, 'p1');

    const locked = act(state, 'p1', 'attack', { attackIndex: 0 });
    assert.equal(locked.error, `This Pokémon can't use ${print.name} during this turn.`);

    ({ state } = act(state, 'p1', 'pass'));
    assert.equal(state.turn.player, 'p2');
    ({ state } = act(state, 'p2', 'attack', { attackIndex: 0 }));
    assert.equal(state.turn.player, 'p1');
    assert.equal(act(state, 'p1', 'attack', { attackIndex: 0 }).error, null);
  });
}
