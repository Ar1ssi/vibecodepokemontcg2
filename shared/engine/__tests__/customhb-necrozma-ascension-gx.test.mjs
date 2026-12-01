// customhb Necrozma GX Ascension GX, text as the game sent it (public:1, 2026-12-01). The deck's
// Ultra Necrozma GX (customhb-1078, set.json) evolves from "Necrozma", not "Necrozma GX": the
// attack names the card, so it goes onto this Pokémon anyway.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGameState, createPlayerZones } from '../state.mjs';
import { createCard } from '../cards.mjs';
import { createRng } from '../rng.mjs';
import { applyCommand } from '../reduce.mjs';
import { parseAttackSteps } from '../rules/attack-steps.mjs';

const ASCENSION =
  "Search your deck for an Ultra Necrozma-GX and 2 Energy cards. Put the Ultra Necrozma-GX onto this Pokémon to evolve it, and attach the Energy cards to this Pokémon. (You can't use more than 1 GX attack in a game.)";
const rng = createRng(4);

// Energy shaped as a loaded deck carries it: no `types`.
const energy = (instanceId, name, extra = {}) =>
  createCard({ instanceId, name, supertype: '', subtypes: [], type: 'Energy', ownerId: 'p1', ...extra });

// Necrozma GX (10) Active with 2 Energy; deck: Ultra Necrozma GX 20, Necrozma GX 21, Energy 22–24.
function board() {
  const state = createGameState({ gameId: 'ascension', seed: 4, rulesEnabled: true });
  for (const p of ['p1', 'p2']) {
    state.players[p] = { playerId: p, username: p, zones: createPlayerZones(), flags: { abilitiesUsed: {} } };
  }
  state.turn = { player: 'p1', number: 3, phase: 'main' };
  const z = state.players.p1.zones;
  z.active.push(
    createCard({
      instanceId: 10, name: 'Necrozma GX', hp: 140, supertype: 'Pokémon', stage: 'Basic', types: ['Psychic'], ownerId: 'p1',
      attacks: [{ name: 'Ascension GX', damage: 120, text: ASCENSION, cost: ['Colorless', 'Colorless'] }],
    }),
    energy(11, 'Basic Psychic Energy', { attachedTo: 10 }),
    energy(12, 'Basic Psychic Energy', { attachedTo: 10 })
  );
  z.deck.push(
    createCard({ instanceId: 20, name: 'Ultra Necrozma GX', hp: 160, supertype: 'Pokémon', stage: 'Stage1', evolvesFrom: 'Necrozma', types: ['Dragon'], ownerId: 'p1' }),
    createCard({ instanceId: 21, name: 'Necrozma GX', hp: 140, supertype: 'Pokémon', stage: 'Basic', types: ['Psychic'], ownerId: 'p1' }),
    energy(22, 'Basic Psychic Energy'),
    energy(23, 'Basic Metal Energy'),
    energy(24, 'Basic Psychic Energy')
  );
  state.players.p2.zones.active.push(
    createCard({ instanceId: 30, name: 'Opp', hp: 300, supertype: 'Pokémon', stage: 'Basic', types: ['Water'], ownerId: 'p2' })
  );
  return state;
}

const ids = (cards) => cards.map((c) => c.instanceId).sort((a, b) => a - b);
const attack = (state) => applyCommand(state, { type: 'attack', playerId: 'p1', payload: { attackIndex: 0 } }, rng);
const pick = (res, selection) =>
  applyCommand(
    res.state,
    { type: 'resolveChoice', playerId: res.pendingChoice.player, payload: { choiceId: res.pendingChoice.choiceId, selection } },
    rng
  );

test('parses to the named evolve, then a 2-Energy search onto this Pokémon', () => {
  const { after } = parseAttackSteps(ASCENSION);
  assert.deepEqual(after.map((s) => s.type), ['searchEvolve', 'searchAbility']);
  assert.equal(after[0].ontoSource, true);
  assert.equal(after[1].count, 2);
  assert.equal(after[1].destination, 'attach');
  assert.equal(after[1].attachTarget, 'this pokémon');
});

test('evolves into Ultra Necrozma GX from the deck and attaches 2 Energy to it', () => {
  const evolveAsk = attack(board());
  assert.equal(evolveAsk.error, null);
  // Only the named card: the other Necrozma GX is not offered.
  assert.deepEqual(ids(evolveAsk.pendingChoice.options), [20]);
  const energyAsk = pick(evolveAsk, [20]);
  assert.equal(energyAsk.error, null);
  assert.deepEqual(ids(energyAsk.pendingChoice.options), [22, 23, 24]);
  assert.equal(energyAsk.pendingChoice.max, 2);
  const done = pick(energyAsk, [22, 23]);
  assert.equal(done.error, null);
  const p1 = done.state.players.p1.zones;
  assert.equal(p1.hand.length, 0);
  const onActive = (id) => p1.active.find((c) => c.instanceId === id)?.attachedTo;
  assert.equal(onActive(20), 10);
  assert.equal(onActive(22), 10);
  assert.equal(onActive(23), 10);
  assert.deepEqual(ids(p1.deck), [21, 24]);
  assert.equal(done.state.players.p2.zones.active[0].damage, 120);
});
