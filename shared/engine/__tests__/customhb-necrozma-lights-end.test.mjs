// customhb Necrozma GX Light's End, text as the game sent it (public:1, 2026-12-01): a Water
// Volcanion's Powerful Steam was prevented, and still was once Necrozma GX had evolved into
// Ultra Necrozma GX (customhb-1078, no Ability).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGameState, createPlayerZones } from '../state.mjs';
import { createCard } from '../cards.mjs';
import { createRng } from '../rng.mjs';
import { applyCommand } from '../reduce.mjs';
import { evolvedView } from '../rules/evolved-pokemon.mjs';

const LIGHTS_END = 'Prevent all damage done to this Pokémon by attacks from Colorless Pokémon.';
const rng = createRng(4);

// p1 attacker (1) of the given type hits p2's Necrozma GX (10), Ultra Necrozma GX (11) on it if evolved.
function board(attackerType, { evolved = false } = {}) {
  const state = createGameState({ gameId: 'lights-end', seed: 4, rulesEnabled: true });
  for (const p of ['p1', 'p2']) {
    state.players[p] = { playerId: p, username: p, zones: createPlayerZones(), flags: { abilitiesUsed: {} } };
  }
  state.turn = { player: 'p1', number: 3, phase: 'main' };
  state.players.p1.zones.active.push(
    createCard({
      instanceId: 1, name: 'Striker', hp: 200, supertype: 'Pokémon', stage: 'Basic', types: [attackerType], ownerId: 'p1',
      attacks: [{ name: 'Hit', damage: 50, text: '', cost: [] }],
    })
  );
  const p2 = state.players.p2.zones.active;
  p2.push(
    createCard({
      instanceId: 10, name: 'Necrozma GX', hp: 140, supertype: 'Pokémon', stage: 'Basic', types: ['Psychic'], ownerId: 'p2',
      abilities: [{ name: "Light's End", text: LIGHTS_END, type: 'Ability' }],
    })
  );
  if (evolved) {
    p2.push(
      createCard({
        instanceId: 11, name: 'Ultra Necrozma GX', hp: 160, supertype: 'Pokémon', stage: 'Stage1', evolvesFrom: 'Necrozma',
        types: ['Dragon'], ownerId: 'p2', attachedTo: 10, abilities: null,
      })
    );
  }
  return state;
}

const hit = (state) => {
  const res = applyCommand(state, { type: 'attack', playerId: 'p1', payload: { attackIndex: 0 } }, rng);
  assert.equal(res.error, null);
  return res.state.players.p2.zones.active.find((c) => c.instanceId === 10).damage;
};

test("Light's End prevents damage from a Colorless attacker", () => {
  assert.equal(hit(board('Colorless')), 0);
});

test("Light's End lets a Water attacker's damage through", () => {
  assert.equal(hit(board('Water')), 50);
});

test("evolved into Ultra Necrozma GX, Light's End is gone: a Colorless attacker's damage lands", () => {
  assert.equal(hit(board('Colorless', { evolved: true })), 50);
});

test('evolvedView: a loaded Evolution with no Ability hides the Basic one; unloaded stats keep it', () => {
  const zone = board('Water', { evolved: true }).players.p2.zones.active;
  assert.deepEqual(evolvedView(zone, zone[0]).abilities, []);
  const unloaded = zone.map((c) => (c.instanceId === 11 ? { ...c, hp: null } : c));
  assert.equal(evolvedView(unloaded, unloaded[0]).abilities[0].name, "Light's End");
});
