// customhb Eternatus VMAX (customhb-1135) Eternal Zone, text from set.json: "(If this Ability stops
// working, discard Pokémon from your Bench until you have 5.)" — checked here for Eternatus VMAX
// itself leaving play: Knocked Out in the Active Spot, and discarded from the Bench.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGameState, createPlayerZones } from '../state.mjs';
import { createCard } from '../cards.mjs';
import { createRng } from '../rng.mjs';
import { applyCommand } from '../reduce.mjs';
import { benchLimitFor } from '../rules/ability-combat.mjs';

const ETERNAL_ZONE =
  'If all of your Pokémon in play are Darkness type, you can have up to 8 Pokémon on your Bench, and you can’t put non-Darkness Pokémon into play. (If this Ability stops working, discard Pokémon from your Bench until you have 5.)';

let nextId = 1;
const dark = (name, extra = {}) =>
  createCard({ instanceId: nextId++, name, type: 'Pokémon', supertype: '', stage: 'Basic', hp: 100, types: ['Darkness'], ownerId: 'p1', ...extra });

// p1: Eternatus V with Eternatus VMAX on it, in `spot`; Benched {D} Pokémon up to 8 on the Bench.
function board(spot) {
  nextId = 1;
  const state = createGameState({ gameId: 'eternatus', seed: 3, rulesEnabled: true });
  for (const id of ['p1', 'p2']) {
    state.players[id] = { playerId: id, username: id, zones: createPlayerZones(), flags: { abilitiesUsed: {} } };
    for (let i = 0; i < 6; i++) state.players[id].zones.prizes.push(dark(`${id} prize ${i}`, { ownerId: id }));
    for (let i = 0; i < 5; i++) state.players[id].zones.deck.push(dark(`${id} deck ${i}`, { ownerId: id }));
  }
  const p1 = state.players.p1.zones;
  const v = dark('Eternatus V', { hp: 220 });
  const vmax = dark('Eternatus VMAX', {
    stage: 'VMAX', evolvesFrom: 'Eternatus V', hp: 340, attachedTo: v.instanceId,
    abilities: [{ name: 'Eternal Zone', type: 'Ability', text: ETERNAL_ZONE }],
  });
  if (spot === 'active') p1.active.push(v, vmax);
  else p1.active.push(dark('Active Darkrai'));
  if (spot === 'bench') p1.bench.push(v, vmax);
  while (p1.bench.filter((c) => !c.attachedTo).length < 8) p1.bench.push(dark(`Bench ${p1.bench.length}`));
  state.players.p2.zones.active.push(
    createCard({
      instanceId: nextId++, name: 'Striker', type: 'Pokémon', stage: 'Basic', hp: 300, types: ['Fighting'], ownerId: 'p2',
      attacks: [{ name: 'Smash', damage: 400, text: '', cost: [] }],
    })
  );
  state.turn = { player: spot === 'active' ? 'p2' : 'p1', number: 6, phase: 'main' };
  return { state, v, vmax };
}

const command = (state, playerId, type, payload) => applyCommand(state, { type, playerId, payload }, createRng(3));
const pick = (res, selection) =>
  command(res.state, res.state.pendingChoice.player, 'resolveChoice', { choiceId: res.state.pendingChoice.choiceId, selection });
const benchRoots = (state) => state.players.p1.zones.bench.filter((c) => !c.attachedTo);

test('the custom wording raises the Bench to 8 while every Pokémon is Darkness', () => {
  const { state } = board('active');
  assert.equal(benchLimitFor(state, 'p1'), 8);
});

test('Eternatus VMAX Knocked Out in the Active Spot: promote, then discard down to 5 Benched Pokémon', () => {
  const { state } = board('active');
  let res = command(state, 'p2', 'attack', { attackIndex: 0 });
  assert.equal(res.error, null);
  // Prize and promotion choices come first; the trim waits for them.
  while (res.state.pendingChoice && res.state.pendingChoice.source !== 'Bench limit') {
    const choice = res.state.pendingChoice;
    const take = Math.max(choice.min ?? 1, 1);
    res = pick(res, choice.options.slice(0, take).map((o) => o.instanceId));
    assert.equal(res.error, null);
  }
  assert.equal(res.state.players.p1.zones.active.filter((c) => !c.attachedTo).length, 1, 'a new Active was promoted');
  assert.equal(benchRoots(res.state).length, 7);
  assert.equal(benchLimitFor(res.state, 'p1'), 5);
  const trim = res.state.pendingChoice;
  assert.equal(trim?.player, 'p1');
  assert.equal(trim.min, 2);
  assert.equal(trim.max, 2);
  const done = pick(res, trim.options.slice(0, 2).map((o) => o.instanceId));
  assert.equal(done.error, null);
  assert.equal(benchRoots(done.state).length, 5);
  assert.equal(done.state.pendingChoice, null);
});

// A manual board move takes one card: moving the VMAX alone leaves Eternatus V (no Ability) and
// 8 Benched Pokémon; either way the Ability is gone and the Bench is trimmed to 5.
test('Eternatus VMAX moved from the Bench to the discard pile: discard down to 5 Benched Pokémon', () => {
  const { state, vmax } = board('bench');
  assert.equal(benchRoots(state).length, 8);
  const res = command(state, 'p1', 'moveCard', { instanceId: vmax.instanceId, from: 'bench', to: 'discard' });
  assert.equal(res.error, null);
  assert.ok(res.state.players.p1.zones.discard.some((c) => c.name === 'Eternatus VMAX'));
  assert.equal(benchLimitFor(res.state, 'p1'), 5);
  const trim = res.state.pendingChoice;
  assert.equal(trim?.source, 'Bench limit');
  assert.equal(trim.min, 3);
  const done = pick(res, trim.options.slice(0, 3).map((o) => o.instanceId));
  assert.equal(done.error, null);
  assert.equal(benchRoots(done.state).length, 5);
  assert.equal(done.state.pendingChoice, null);
});
