// The view's attack damage preview (reduce/attack-damage-preview.mjs) reads what the attack phase
// reads, so the damage tab shows the number the hit then deals. Ability text: Serperior ex Regal Cheer
// (out/pkmn-pokemon-cards.json, Black Bolt 003); Kingambit Supreme Overlord (Ascended Heroes 148);
// Dragapult Infiltrator (Shining Fates SV062). Palossand Water Compaction: the customhb text
// customhb-abilities3.test.mjs runs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGameState, createPlayerZones } from '../state.mjs';
import { createCard } from '../cards.mjs';
import { createRng } from '../rng.mjs';
import { applyCommand } from '../reduce.mjs';
import { actionVerdictsFor } from '../reduce/action-verdicts.mjs';
import { attackDamagePreview } from '../reduce/attack-damage-preview.mjs';

const REGAL_CHEER =
  "Attacks used by your Pokémon do 20 more damage to your opponent's Active Pokémon (before applying Weakness and Resistance).";
const SUPREME_OVERLORD =
  "Attacks used by this Pokémon do 30 more damage to your opponent's Active Pokémon for each Prize card your opponent has taken (before applying Weakness and Resistance).";

const INFILTRATOR = 'If any damage is done to this Pokémon by attacks, flip a coin. If heads, prevent that damage.';
const COMPACTION =
  'If this Pokémon is attacked by a Pokémon that has {W} Energy attached, prevent all damage done to this Pokémon by that attack and heal 20 damage from this Pokémon.';

let nextId = 1;
const mon = (name, extra = {}) =>
  createCard({
    instanceId: nextId++, name, type: 'Pokémon', supertype: '', stage: 'Basic', hp: 300, types: ['Colorless'],
    attacks: [{ name: 'Hit', cost: [], damage: '60', text: '' }], ...extra,
  });

const energy = (type, host) =>
  createCard({
    instanceId: nextId++, name: `Basic ${type} Energy`, supertype: 'Energy', subtypes: ['Basic'], energyType: type,
    attachedTo: host.instanceId,
  });

function game({ p1 = [], p2 = [], p1Bench = [], p2Prizes = 6 } = {}) {
  const state = createGameState({ gameId: 'preview', seed: 3, rulesEnabled: true });
  for (const id of ['p1', 'p2']) {
    state.players[id] = { playerId: id, username: id, zones: createPlayerZones(), flags: {} };
    const prizes = id === 'p2' ? p2Prizes : 6;
    for (let i = 0; i < prizes; i++) state.players[id].zones.prizes.push(mon(`${id} prize ${i}`));
    for (let i = 0; i < 10; i++) state.players[id].zones.deck.push(mon(`${id} deck ${i}`));
  }
  state.players.p1.zones.active.push(...p1);
  state.players.p2.zones.active.push(...p2);
  state.players.p1.zones.bench.push(...p1Bench);
  state.turn = { player: 'p1', number: 5, phase: 'main' };
  return state;
}

const dealt = (state, attackIndex = 0) => {
  const defender = state.players.p2.zones.active[0];
  const { state: next } = applyCommand(state, { type: 'attack', playerId: 'p1', payload: { attackIndex } }, createRng(3));
  return next.players.p2.zones.active.find((c) => c.instanceId === defender.instanceId)?.damage || 0;
};

test('a Benched Ability bonus reaches the preview, and the hit matches it', () => {
  const serperior = mon('Serperior ex', { abilities: [{ type: 'Ability', name: 'Regal Cheer', text: REGAL_CHEER }] });
  const state = game({ p1: [mon('Attacker')], p2: [mon('Defender')], p1Bench: [serperior] });
  const preview = attackDamagePreview(state, 'p1', 0);
  assert.equal(preview.resolved, true);
  assert.equal(preview.total, 80);
  assert.equal(dealt(state), preview.total);
});

test("an Ability scaled by the opponent's Prize cards taken reads the server's prize count", () => {
  const kingambit = mon('Kingambit', {
    abilities: [{ type: 'Ability', name: 'Supreme Overlord', text: SUPREME_OVERLORD }],
  });
  // p2 has taken 2 Prize cards (4 of 6 left): the public board the client read had no such count.
  const state = game({ p1: [kingambit], p2: [mon('Defender')], p2Prizes: 4 });
  const preview = attackDamagePreview(state, 'p1', 0);
  assert.equal(preview.total, dealt(state));
  assert.ok(preview.total > 60, `bonus applied (${preview.total})`);
});

test('Weakness and Resistance are in the total; the base stays the attack text', () => {
  const attacker = mon('Attacker', { types: ['Fire'] });
  const defender = mon('Defender', { weakness: { type: 'Fire', value: 2 }, weaknesses: [{ type: 'Fire', value: '×2' }] });
  const state = game({ p1: [attacker], p2: [defender] });
  const preview = attackDamagePreview(state, 'p1', 0);
  assert.equal(preview.base, 60);
  assert.equal(preview.multiplier, 2);
  assert.equal(preview.total, 120);
  assert.equal(dealt(state), 120);
});

test('a coin-dependent attack stays unresolved, so the tab keeps the printed label', () => {
  const attacker = mon('Attacker', {
    attacks: [{ name: 'Flip Hit', cost: [], damage: '30+', text: 'Flip a coin. If heads, this attack does 30 more damage.' }],
  });
  const state = game({ p1: [attacker], p2: [mon('Defender')] });
  assert.equal(attackDamagePreview(state, 'p1', 0).resolved, false);
});

test('action verdicts carry the preview per attack; no Defending Pokémon leaves only the base', () => {
  const state = game({ p1: [mon('Attacker')], p2: [mon('Defender')] });
  assert.equal(actionVerdictsFor(state, 'p1').attacks[0].damage.total, 60);
  state.players.p2.zones.active.length = 0;
  assert.deepEqual(actionVerdictsFor(state, 'p1').attacks[0].damage, { resolved: true, base: 60 });
});

test('the preview writes nothing to the state, Abilities, markers and Energy in play', () => {
  const attacker = mon('Attacker');
  const kingambit = mon('Kingambit', { abilities: [{ type: 'Ability', name: 'Supreme Overlord', text: SUPREME_OVERLORD }] });
  const serperior = mon('Serperior ex', { abilities: [{ type: 'Ability', name: 'Regal Cheer', text: REGAL_CHEER }] });
  const defender = mon('Defender', { attackMarkers: [{ kind: 'incomingReduce', amount: 20, fromTurn: 4, untilTurn: 6 }] });
  const state = game({ p1: [attacker, energy('Fire', attacker)], p2: [defender], p1Bench: [kingambit, serperior], p2Prizes: 3 });
  const before = JSON.stringify(state);
  attackDamagePreview(state, 'p1', 0);
  actionVerdictsFor(state, 'p1');
  assert.equal(JSON.stringify(state), before);
});

test("an 'N or fewer Energy' prevention reads the attacker's Energy, as the hit does", () => {
  // Night Spin's marker: prevent damage from attacks by a Pokémon with 2 or less Energy attached.
  const marker = { kind: 'incomingPrevent', filter: { maxEnergy: 2 }, fromTurn: 4, untilTurn: 6 };
  const bare = game({ p1: [mon('Attacker')], p2: [mon('Defender', { attackMarkers: [marker] })] });
  assert.equal(attackDamagePreview(bare, 'p1', 0).total, 0);
  assert.equal(dealt(bare), 0);

  const charged = mon('Attacker');
  const loaded = game({
    p1: [charged, energy('Fire', charged), energy('Fire', charged), energy('Fire', charged)],
    p2: [mon('Defender', { attackMarkers: [marker] })],
  });
  assert.equal(attackDamagePreview(loaded, 'p1', 0).total, 60);
  assert.equal(dealt(loaded), 60);
});

test("Water Compaction's prevention shows as 0; Infiltrator's coin leaves the tab unresolved", () => {
  const attacker = mon('Attacker');
  const palossand = mon('Palossand', { abilities: [{ type: 'Ability', name: 'Water Compaction', text: COMPACTION }] });
  const wet = game({ p1: [attacker, energy('Water', attacker)], p2: [palossand] });
  const preview = attackDamagePreview(wet, 'p1', 0);
  assert.equal(preview.total, 0);
  assert.equal(preview.prevented, true);
  assert.equal(dealt(wet), 0);

  const dragapult = mon('Dragapult', { abilities: [{ type: 'Ability', name: 'Infiltrator', text: INFILTRATOR }] });
  const flip = game({ p1: [mon('Attacker')], p2: [dragapult] });
  assert.deepEqual(attackDamagePreview(flip, 'p1', 0), { resolved: false, base: 60 });
});
