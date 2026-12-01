// customhb Heat Rotom (customhb-977) Roto Motor, text as the game sent it (public:2, 2026-12-01):
// with 9 Pokémon Tool cards in the discard pile, Heat Blast was refused for "Not enough energy".
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGameState, createPlayerZones } from '../state.mjs';
import { createCard } from '../cards.mjs';
import { createRng } from '../rng.mjs';
import { applyCommand } from '../reduce.mjs';
import { costDiscountsFor } from '../reduce/legality.mjs';

const ROTO_MOTOR =
  "If you have 9 or more Pokémon Tool cards in your discard pile, ignore all Energy in the attack cost of each of this Pokémon's attacks.";
const rng = createRng(4);

// Cards shaped as a loaded deck carries them (supertype '', kind in `type`).
const trainer = (instanceId, name, subtype) =>
  createCard({ instanceId, name, type: 'Trainer', supertype: '', subtypes: [subtype], trainerType: subtype, ownerId: 'p1' });

// Heat Rotom (1) Active with no Energy; the discard holds `tools` Tools and 3 Items.
function board(tools) {
  const state = createGameState({ gameId: 'roto-motor', seed: 4, rulesEnabled: true });
  for (const p of ['p1', 'p2']) {
    state.players[p] = { playerId: p, username: p, zones: createPlayerZones(), flags: { abilitiesUsed: {} } };
  }
  state.turn = { player: 'p1', number: 6, phase: 'main' };
  state.players.p1.zones.active.push(
    createCard({
      instanceId: 1, name: 'Heat Rotom', hp: 90, type: 'Pokémon', supertype: '', stage: 'Basic', types: ['Fire'], ownerId: 'p1',
      abilities: [{ name: 'Roto Motor', text: ROTO_MOTOR, type: 'Ability' }],
      attacks: [{ name: 'Heat Blast', damage: 80, text: '', cost: ['Fire', 'Colorless', 'Colorless'] }],
    })
  );
  for (let i = 0; i < tools; i++) state.players.p1.zones.discard.push(trainer(10 + i, 'Technical Machine: Draw', 'Tool'));
  for (let i = 0; i < 3; i++) state.players.p1.zones.discard.push(trainer(30 + i, 'Quick Ball', 'Item'));
  state.players.p2.zones.active.push(
    createCard({ instanceId: 2, name: 'Opp', hp: 200, type: 'Pokémon', stage: 'Basic', types: ['Water'], ownerId: 'p2' })
  );
  return state;
}

const attack = (state) => applyCommand(state, { type: 'attack', playerId: 'p1', payload: { attackIndex: 0 } }, rng);

test('9 Pokémon Tool cards in the discard pile: Heat Blast needs no Energy', () => {
  const res = attack(board(9));
  assert.equal(res.error, null);
  assert.equal(res.state.players.p2.zones.active[0].damage, 80);
});

test('8 Pokémon Tool cards (Items do not count): Heat Blast still needs its Energy', () => {
  const res = attack(board(8));
  assert.equal(res.error, 'Not enough energy attached.');
});

test('the attack panel prices Heat Blast the same way', () => {
  const nine = board(9);
  assert.deepEqual(costDiscountsFor(nine, nine.players.p1.zones.active[0]), [{ count: 0, symbol: null, ignore: 'all' }]);
  const eight = board(8);
  assert.deepEqual(costDiscountsFor(eight, eight.players.p1.zones.active[0]), []);
});
