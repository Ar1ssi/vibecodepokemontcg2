// customhb Yveltal Dark Aura (HB 532), Xerneas Fairy Aura (HB 533) and Zygarde Aura Break (HB 534),
// text from set.json, with Energy shaped as a loaded deck carries it (no `types`/`energyType`: the
// type only in the name), and the three together: Aura Break's "also count as" reaches the other two.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createGameState, createPlayerZones } from '../state.mjs';
import { createCard } from '../cards.mjs';
import { createRng } from '../rng.mjs';
import { applyCommand } from '../reduce.mjs';
import { computeEffectiveRetreatCost } from '../reduce/retreat.mjs';
import { actionVerdictsFor } from '../reduce/action-verdicts.mjs';
import { viewFor } from '../view.mjs';

const SET = JSON.parse(
  fs.readFileSync(new URL('../../../client/src/assets/custom-sets/customhb/set.json', import.meta.url), 'utf8')
);
function hb(localId, name) {
  const card = SET.cards.find((c) => c.localId === localId);
  const found = (card?.abilities || []).find((a) => a.name === name);
  assert.ok(found, `HB ${localId} has ${name}`);
  return { abilities: [{ type: 'Ability', name, text: found.effect }] };
}

let nextId = 1;
const mon = (name, extra = {}) =>
  createCard({
    instanceId: nextId++, name, type: 'Pokémon', supertype: '', stage: 'Basic', hp: 200, types: ['Colorless'],
    attacks: [{ name: 'Hit', cost: [], damage: '60', text: '' }], ...extra,
  });
// As the game sends it: `type: 'Energy'`, no types.
const energy = (type, host) =>
  createCard({ instanceId: nextId++, name: `Basic ${type} Energy`, type: 'Energy', supertype: '', subtypes: [], attachedTo: host?.instanceId ?? null });
const YVELTAL = () => mon('Yveltal', { types: ['Darkness'], ...hb('532', 'Dark Aura') });
const XERNEAS = () => mon('Xerneas', { types: ['Fairy'], ...hb('533', 'Fairy Aura') });
const ZYGARDE = () => mon('Zygarde', { types: ['Dragon'], ...hb('534', 'Aura Break') });

function game({ p1 = [], p2 = [], p1Bench = [], p2Bench = [] } = {}) {
  const state = createGameState({ gameId: 'auras', seed: 3, rulesEnabled: true });
  for (const id of ['p1', 'p2']) {
    state.players[id] = { playerId: id, username: id, zones: createPlayerZones(), flags: {} };
    for (let i = 0; i < 6; i++) state.players[id].zones.prizes.push(mon(`${id} prize ${i}`));
    for (let i = 0; i < 10; i++) state.players[id].zones.deck.push(mon(`${id} deck ${i}`));
  }
  state.players.p1.zones.active.push(...p1);
  state.players.p2.zones.active.push(...p2);
  state.players.p1.zones.bench.push(...p1Bench);
  state.players.p2.zones.bench.push(...p2Bench);
  state.turn = { player: 'p1', number: 5, phase: 'main' };
  return state;
}
const run = (state, type, playerId, payload) => applyCommand(state, { type, playerId, payload }, createRng(3));
const active = (state, pid) => state.players[pid].zones.active.find((c) => !c.attachedTo);
const retreatCost = (state, card) => computeEffectiveRetreatCost(state, card, 'p1', { zoneId: 'active' });
const C3 = ['Colorless', 'Colorless', 'Colorless'];
const poisoner = () =>
  mon('Atk', { attacks: [{ name: 'Tox', cost: [], damage: '10', text: "Your opponent's Active Pokémon is now Poisoned and Confused." }] });
const conditionsOf = (card) => [card.poisoned ? 'Poisoned' : null, card.specialCondition].filter(Boolean);

test('Dark Aura: game-shaped {D} Energy lowers the Retreat Cost, and the Retreat goes through', () => {
  const me = mon('Me', { retreatCost: C3 });
  const state = game({ p1: [me, energy('Darkness', me), energy('Darkness', me)], p2: [mon('Def')], p1Bench: [YVELTAL()] });
  assert.equal(retreatCost(state, me), 1);
  const benched = state.players.p1.zones.bench[0];
  const res = run(state, 'retreat', 'p1', { benchInstanceId: benched.instanceId, discardEnergyIds: [state.players.p1.zones.active[1].instanceId] });
  assert.equal(res.error ?? null, null);
});

test('Fairy Aura: game-shaped {Y} Energy makes the Pokémon immune', () => {
  const covered = mon('Covered');
  const state = game({ p1: [poisoner()], p2: [covered, energy('Fairy', covered)], p2Bench: [XERNEAS()] });
  const res = run(state, 'attack', 'p1', { attackIndex: 0 });
  assert.equal(res.error, null);
  assert.deepEqual(conditionsOf(active(res.state, 'p2')), []);
});

test('Aura Break: game-shaped {Y} Energy pays a {D} cost, and {D} pays a {Y} cost', () => {
  const dark = mon('Atk', { attacks: [{ name: 'Dark', cost: ['Darkness'], damage: '70', text: '' }] });
  const res = run(game({ p1: [dark, energy('Fairy', dark)], p2: [mon('Def')], p1Bench: [ZYGARDE()] }), 'attack', 'p1', { attackIndex: 0 });
  assert.equal(res.error, null);
  assert.equal(active(res.state, 'p2').damage, 70);
  const fairy = mon('Atk', { attacks: [{ name: 'Fae', cost: ['Fairy'], damage: '70', text: '' }] });
  const res2 = run(game({ p1: [fairy, energy('Darkness', fairy)], p2: [mon('Def')], p1Bench: [ZYGARDE()] }), 'attack', 'p1', { attackIndex: 0 });
  assert.equal(res2.error, null);
});

test('Aura Break + Dark Aura: {Y} Energy counts as {D} for the Retreat Cost', () => {
  const me = mon('Me', { retreatCost: C3 });
  const state = game({ p1: [me, energy('Fairy', me), energy('Fairy', me)], p2: [mon('Def')], p1Bench: [YVELTAL(), ZYGARDE()] });
  assert.equal(retreatCost(state, me), 1);
  const alone = mon('Me', { retreatCost: C3 });
  const noBreak = game({ p1: [alone, energy('Fairy', alone)], p2: [mon('Def')], p1Bench: [YVELTAL()] });
  assert.equal(retreatCost(noBreak, alone), 3, 'without Aura Break {Y} is not {D}');
});

test('Aura Break + Fairy Aura: {D} Energy counts as {Y}, so the Pokémon is immune', () => {
  const covered = mon('Covered');
  const state = game({ p1: [poisoner()], p2: [covered, energy('Darkness', covered)], p2Bench: [XERNEAS(), ZYGARDE()] });
  const res = run(state, 'attack', 'p1', { attackIndex: 0 });
  assert.deepEqual(conditionsOf(active(res.state, 'p2')), []);
  const bare = mon('Bare');
  const noBreak = run(game({ p1: [poisoner()], p2: [bare, energy('Darkness', bare)], p2Bench: [XERNEAS()] }), 'attack', 'p1', { attackIndex: 0 });
  assert.notDeepEqual(conditionsOf(active(noBreak.state, 'p2')), [], 'without Aura Break {D} is not {Y}');
});

test("Aura Break is the owner's: the opponent's {Y} Energy does not count as {D} for them", () => {
  const me = mon('Me', { retreatCost: C3 });
  const state = game({ p1: [me, energy('Fairy', me)], p2: [mon('Def')], p1Bench: [YVELTAL()], p2Bench: [ZYGARDE()] });
  assert.equal(retreatCost(state, me), 3);
});

// The view's Retreat / attack verdicts (reduce/action-verdicts.mjs) carry what the client cannot
// see: Dark Aura's reduced cost and Aura Break's Energy.

test('action verdicts: Dark Aura lowers the Retreat cost the client is told; Aura Break pays a {D} attack', () => {
  const me = mon('Me', {
    retreatCost: C3,
    attacks: [
      { name: 'Dark', cost: ['Darkness', 'Darkness'], damage: '70', text: '' },
      { name: 'Big', cost: ['Darkness', 'Darkness', 'Darkness'], damage: '200', text: '' },
    ],
  });
  const state = game({ p1: [me, energy('Fairy', me), energy('Darkness', me)], p2: [mon('Def')], p1Bench: [YVELTAL(), ZYGARDE()] });
  const verdicts = actionVerdictsFor(state, 'p1');
  assert.equal(verdicts.activeId, me.instanceId);
  assert.deepEqual(verdicts.retreat, { allowed: true, cost: 1 });
  assert.equal(verdicts.attacks[0].allowed, true);
  assert.equal(verdicts.attacks[1].allowed, false);
  assert.equal(verdicts.attacks[1].energy, false);
});

test('action verdicts ride on the owner\'s view only', () => {
  const me = mon('Me', { retreatCost: C3 });
  const state = game({ p1: [me], p2: [mon('Def')], p1Bench: [mon('B')] });
  const view = viewFor(state, 'p1', { actionVerdictsFor });
  assert.equal(view.you.actionVerdicts.activeId, me.instanceId);
  assert.equal(view.them.actionVerdicts, undefined);
  assert.equal(viewFor(state, 'p1').you.actionVerdicts, undefined, 'no reader, no verdicts');
});
