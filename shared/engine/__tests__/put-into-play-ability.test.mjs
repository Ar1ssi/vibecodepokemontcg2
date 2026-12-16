import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGameState, createPlayerZones } from '../state.mjs';
import { createCard } from '../cards.mjs';
import { createRng } from '../rng.mjs';
import { applyCommand } from '../reduce.mjs';

// customhb Larvesta (customhb-123) Carry The Flame, text as the user's log sent it in cardStats
// (the repo's set.json record predates the Ability): the Bench play itself runs the Ability.
const CARRY_THE_FLAME =
  'When this Pokémon is put into play, you may attach up to 2 {R} Energy cards from your discard pile to this Pokémon.';

function setup({ fireEnergy = 3 } = {}) {
  const rng = createRng(42);
  const state = createGameState({ gameId: 'put-into-play', seed: 42, rulesEnabled: true });
  for (const [playerId, username] of [['p1', 'Alice'], ['p2', 'Bob']]) {
    state.players[playerId] = { playerId, username, zones: createPlayerZones(), flags: { abilitiesUsed: {} } };
  }
  state.turn = { player: 'p1', number: 3, phase: 'main' };
  state.players.p1.zones.active.push(createCard({ instanceId: 50, name: 'Pikachu', hp: 60, supertype: 'Pokémon' }));
  state.players.p1.zones.hand.push(
    createCard({
      instanceId: 51,
      name: 'Larvesta',
      hp: 60,
      supertype: 'Pokémon',
      subtypes: ['Basic'],
      stage: 'Basic',
      abilityText: CARRY_THE_FLAME,
      abilities: [{ name: 'Carry The Flame', type: 'Ability', text: CARRY_THE_FLAME }],
    })
  );
  for (let i = 0; i < fireEnergy; i++) {
    state.players.p1.zones.discard.push(
      createCard({ instanceId: 60 + i, name: 'Basic Fire Energy', supertype: 'Energy', subtypes: ['Basic'] })
    );
  }
  state.players.p1.zones.discard.push(
    createCard({ instanceId: 70, name: 'Basic Water Energy', supertype: 'Energy', subtypes: ['Basic'] })
  );
  return { state, rng };
}

const move = (state, rng, to) =>
  applyCommand(state, { type: 'moveCard', payload: { instanceId: 51, from: 'hand', to }, playerId: 'p1' }, rng);

const resolve = (res, rng, selection) =>
  applyCommand(
    res.state,
    { type: 'resolveChoice', payload: { choiceId: res.pendingChoice.choiceId, selection }, playerId: 'p1' },
    rng
  );

const attachedTo51 = (state) =>
  [...state.players.p1.zones.bench, ...state.players.p1.zones.discard].filter((c) => c.attachedTo === 51);

test('put into play: Larvesta played onto the Bench offers its discard Fire Energy at once', () => {
  const { state, rng } = setup();
  const res = move(state, rng, 'bench');
  assert.equal(res.error, null);
  assert.ok(res.events.some((e) => e.type === 'abilityUsed' && e.instanceId === 51));
  assert.deepEqual(res.pendingChoice.options.map((o) => o.instanceId), [60, 61, 62]);
  assert.equal(res.pendingChoice.min, 0);
});

test('put into play: both picks attach to Larvesta and the Ability is spent', () => {
  const { state, rng } = setup();
  const first = resolve(move(state, rng, 'bench'), rng, [60]);
  assert.equal(first.error, null);
  const second = resolve(first, rng, [61]);
  assert.equal(second.error, null);
  assert.equal(second.pendingChoice, null);
  assert.deepEqual(attachedTo51(second.state).map((c) => c.instanceId).sort(), [60, 61]);
  const again = applyCommand(
    second.state,
    { type: 'useAbility', payload: { instanceId: 51, abilityIndex: 0 }, playerId: 'p1' },
    rng
  );
  assert.ok(again.error, 'the button cannot run it a second time');
});

test('put into play: "you may" lets the player attach nothing', () => {
  const { state, rng } = setup();
  const declined = resolve(move(state, rng, 'bench'), rng, []);
  assert.equal(declined.error, null);
  assert.equal(declined.pendingChoice, null);
  assert.deepEqual(attachedTo51(declined.state), []);
});

test('put into play: no Fire Energy in the discard pile means no prompt and the Ability stays unspent', () => {
  const { state, rng } = setup({ fireEnergy: 0 });
  const res = move(state, rng, 'bench');
  assert.equal(res.error, null);
  assert.equal(res.pendingChoice, null);
  assert.ok(!res.events.some((e) => e.type === 'abilityUsed'));
  assert.ok(!res.state.players.p1.zones.bench[0].abilityUsed);
});

test('put into play: only the Bench play triggers it', () => {
  const { state, rng } = setup();
  state.players.p1.zones.active.length = 0;
  const res = move(state, rng, 'active');
  assert.equal(res.error, null);
  assert.equal(res.pendingChoice, null);
  assert.ok(!res.events.some((e) => e.type === 'abilityUsed'));
});
