// Hisuian Zorua Trick (customhb-749): swap this Pokémon's Tool with the opponent's Active
// Pokémon's, from the Active Spot or the Bench. Card text: the user's rewording of 2026-12-25,
// verbatim, including that it works when the opponent's Active Pokémon has no Tool.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGameState, createPlayerZones } from '../state.mjs';
import { createCard } from '../cards.mjs';
import { createRng } from '../rng.mjs';
import { applyCommand } from '../reduce.mjs';
import { parseAttackSteps } from '../rules/attack-steps.mjs';

const BENCH_TEXT = 'This attack can be used even if this Pokémon is on the Bench.';
const TRICK = `Switch your opponent's Active Pokémon Tool card with this Pokémon's attached Pokémon Tool card. ${BENCH_TEXT}`;

const mon = (instanceId, name, extra = {}) =>
  createCard({ instanceId, name, hp: 100, supertype: 'Pokémon', stage: 'Basic', ...extra });
const tool = (instanceId, name, attachedTo) =>
  createCard({ instanceId, name, supertype: 'Trainer', subtypes: ['Pokémon Tool'], attachedTo });

// p1's Zorua (70) sits on the Bench; p2's Active is 71.
function board({ mine = [tool(80, 'Iron Burden', 70)], theirs = [] } = {}) {
  const rng = createRng(7);
  const state = createGameState({ gameId: 'trick', seed: 7, rulesEnabled: true });
  for (const playerId of ['p1', 'p2']) {
    state.players[playerId] = { playerId, username: playerId, zones: createPlayerZones(), flags: {} };
    for (let i = 0; i < 6; i++) state.players[playerId].zones.prizes.push(mon(100 + i + (playerId === 'p2' ? 20 : 0), 'Prize'));
    for (let i = 0; i < 5; i++) state.players[playerId].zones.deck.push(mon(140 + i + (playerId === 'p2' ? 20 : 0), 'Deck'));
  }
  state.turn = { player: 'p1', number: 3, phase: 'main' };
  const zorua = mon(70, 'Hisuian Zorua', { attacks: [{ name: 'Trick', cost: [], damage: 0, text: TRICK }] });
  state.players.p1.zones.active.push(mon(72, 'Pikachu'));
  state.players.p1.zones.bench.push(zorua, ...mine);
  state.players.p2.zones.active.push(mon(71, 'Galarian Articuno'), ...theirs);
  return { state, rng };
}

const trick = ({ state, rng }) =>
  applyCommand(state, { type: 'attack', payload: { attackIndex: 0, attackerInstanceId: 70 }, playerId: 'p1' }, rng);

const find = (state, instanceId) => {
  for (const player of Object.values(state.players)) {
    for (const [zoneId, cards] of Object.entries(player.zones)) {
      const card = cards.find((c) => c.instanceId === instanceId);
      if (card) return { card, zoneId, playerId: player.playerId };
    }
  }
  return null;
};

const typesOf = (text) => {
  const { before, after } = parseAttackSteps(text);
  return [...before, ...after].map((s) => s.type);
};

test('parses the new wording and the earlier one', () => {
  const earlier = "Switch your opponent's Pokémon Tool card with this Pokémon's attached Pokémon Tool card.";
  assert.deepEqual(typesOf(TRICK), ['atkSwapTools']);
  assert.deepEqual(typesOf(earlier), ['atkSwapTools']);
});

test("moves this Pokémon's Tool to an opponent's Active Pokémon that has none", () => {
  const res = trick(board());
  assert.equal(res.error, null);
  const moved = find(res.state, 80);
  assert.equal(moved.playerId, 'p2');
  assert.equal(moved.zoneId, 'active');
  assert.equal(moved.card.attachedTo, 71);
  assert.equal(moved.card.ownerId, 'p1');
});

test('swaps the two Tools when the opponent Active Pokémon has one', () => {
  const res = trick(board({ theirs: [tool(81, 'Head Ringer', 71)] }));
  assert.equal(res.error, null);
  assert.equal(find(res.state, 80).card.attachedTo, 71);
  assert.equal(find(res.state, 81).card.attachedTo, 70);
  assert.equal(find(res.state, 81).playerId, 'p1');
});

test('takes nothing when this Pokémon has no Tool', () => {
  const res = trick(board({ mine: [], theirs: [tool(81, 'Head Ringer', 71)] }));
  assert.equal(res.error, null);
  assert.equal(find(res.state, 81).card.attachedTo, 71);
});

test('two Tools on both sides (θ Double): each is picked once', () => {
  const b = board({
    mine: [tool(80, 'Iron Burden', 70), tool(82, 'Rocky Helmet', 70)],
    theirs: [tool(81, 'Head Ringer', 71), tool(83, 'Float Stone', 71)],
  });
  let res = trick(b);
  for (const selection of [[82], [83]]) {
    const { choiceId, player } = res.state.pendingChoice;
    res = applyCommand(res.state, { type: 'resolveChoice', playerId: player, payload: { choiceId, selection } }, b.rng);
    assert.equal(res.error, null);
  }
  assert.equal(res.state.pendingChoice, null);
  assert.equal(find(res.state, 82).card.attachedTo, 71);
  assert.equal(find(res.state, 83).card.attachedTo, 70);
});
