// A Poison that puts more than 1 damage counter at each Checkup, in every printed wording. Sources:
// customhb set.json — Dragalge Severe Poison (customhb-584), Mega Dragalge ex Pernicious Poison
// (customhb-583); out/pkmn-pokemon-cards.json — Toxic ("…on the Defending Pokémon between turns"),
// Triple Poison (WotC, "puts 3 damage counters on it instead of 1"), Nidoking Toxic (WotC, "takes 20
// Poison damage instead of 10"), "During each Pokémon Checkup"; out/pkmn-gx-cards.json — Nasty Goo
// Mix-GX (the counters gated on 4 extra Energy).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGameState, createPlayerZones } from '../state.mjs';
import { createCard } from '../cards.mjs';
import { createRng } from '../rng.mjs';
import { applyCommand } from '../reduce.mjs';
import { poisonCheckupClause, poisonCheckupCounters } from '../rules/attack-status.mjs';

const SEVERE_POISON =
  "Your opponent's Active Pokémon is now Poisoned. Put 4 damage counters instead of 1 on that Pokémon between turns.";
const PERNICIOUS_POISON =
  "Your opponent’s Active Pokémon is now Poisoned. During Pokémon Checkup, place 9 damage counters on that Pokémon instead of 1.";
const NASTY_GOO_MIX =
  "Your opponent's Active Pokémon is now Paralyzed and Poisoned. If this Pokémon has at least 4 extra Energy attached to it (in addition to this attack's cost), put 15 damage counters instead of 1 on that Pokémon between turns. (You can't use more than 1 GX attack in a game.)";

test('poisonCheckupCounters reads every printed wording', () => {
  const rows = [
    [SEVERE_POISON, 4],
    [PERNICIOUS_POISON, 9],
    ['The Defending Pokémon is now Poisoned. Put 2 damage counters instead of 1 on the Defending Pokémon between turns.', 2],
    ["Your opponent's Active Pokémon is now Poisoned. Put 4 damage counters instead of 1 on that Pokémon during Pokémon Checkup.", 4],
    ["Your opponent's Active Pokémon is now Poisoned. During each Pokémon Checkup, put 2 damage counters on that Pokémon instead of 1.", 2],
    ["Your opponent's Active Pokémon is now Poisoned. During Pokémon Checkup, put 6 damage counters on that Pokémon instead of 1.", 6],
    [
      "Flip a coin. If heads, the Defending Pokémon is now Poisoned. Your opponent now puts 3 damage counters on it instead of 1 after each player's turn (even if it was already Poisoned).",
      3,
    ],
    [
      "The Defending Pokémon is now Poisoned. It now takes 20 Poison damage instead of 10 after each player's turn (even if it was already Poisoned).",
      2,
    ],
    ["Your opponent's Active Pokémon is now Poisoned.", null],
    ['Put 4 damage counters instead of 2 on each Burned Pokémon between turns.', null],
  ];
  for (const [text, counters] of rows) assert.equal(poisonCheckupCounters(text), counters, text);
  assert.deepEqual(poisonCheckupClause(NASTY_GOO_MIX), { counters: 15, requiresExtraEnergy: { count: 4, energyType: null } });
  assert.equal(poisonCheckupClause(SEVERE_POISON).requiresExtraEnergy, null);
});

let nextId = 1;
const mon = (name, extra = {}) =>
  createCard({ instanceId: nextId++, name, supertype: 'Pokémon', stage: 'Basic', hp: 300, ...extra });
const energy = (attachedTo) =>
  createCard({
    instanceId: nextId++,
    name: 'Basic Darkness Energy',
    supertype: 'Energy',
    subtypes: ['Basic'],
    energyType: 'Darkness',
    attachedTo,
  });

function checkupPoison(name, text, { extraEnergy = 0 } = {}) {
  nextId = 1;
  const state = createGameState({ gameId: 'poison-counters', seed: 5, rulesEnabled: false });
  for (const id of ['p1', 'p2']) {
    state.players[id] = { playerId: id, username: id, zones: createPlayerZones(), flags: {} };
    for (let i = 0; i < 6; i++) {
      state.players[id].zones.prizes.push(createCard({ instanceId: nextId++, name: 'Prize', supertype: 'Trainer', type: 'Item' }));
      state.players[id].zones.deck.push(createCard({ instanceId: nextId++, name: 'Deck', supertype: 'Trainer', type: 'Item' }));
    }
  }
  state.turn = { player: 'p1', number: 3, phase: 'main' };
  const attacker = mon('Attacker', { attacks: [{ name, cost: [], damage: '', text }] });
  state.players.p1.zones.active.push(attacker);
  for (let i = 0; i < extraEnergy; i++) state.players.p1.zones.active.push(energy(attacker.instanceId));
  state.players.p2.zones.active.push(mon('Defender'));
  state.players.p2.zones.bench.push(mon('Bench'));
  const res = applyCommand(state, { type: 'attack', playerId: 'p1', payload: { attackIndex: 0 } }, createRng(5));
  assert.equal(res.error, null);
  return res.events.find((e) => e.type === 'checkupDamage' && e.condition === 'Poisoned')?.damage;
}

test('Dragalge Severe Poison: 40 Poison damage at Checkup', () => {
  assert.equal(checkupPoison('Severe Poison', SEVERE_POISON), 40);
});

test('Mega Dragalge ex Pernicious Poison: 90 Poison damage at Checkup', () => {
  assert.equal(checkupPoison('Pernicious Poison', PERNICIOUS_POISON), 90);
});

test('Nasty Goo Mix-GX: 150 with 4 extra Energy, the ordinary 10 without', () => {
  assert.equal(checkupPoison('Nasty Goo Mix-GX', NASTY_GOO_MIX, { extraEnergy: 4 }), 150);
  assert.equal(checkupPoison('Nasty Goo Mix-GX', NASTY_GOO_MIX, { extraEnergy: 3 }), 10);
});

// Hazard Star (out/pkmn-pokemon-cards.json, a VSTAR Power Ability): the Ability path poisons too.
const HAZARD_STAR =
  "During your turn, you may make your opponent's Active Pokémon Paralyzed and Poisoned. During Pokémon Checkup, put 3 damage counters on that Pokémon instead of 1. (You can't use more than 1 VSTAR Power in a game.)";

test('Hazard Star: an Ability that Poisons uses its printed counters too', () => {
  nextId = 1;
  const state = createGameState({ gameId: 'poison-counters', seed: 5, rulesEnabled: true });
  for (const id of ['p1', 'p2']) {
    state.players[id] = { playerId: id, username: id, zones: createPlayerZones(), flags: {} };
    for (let i = 0; i < 6; i++) {
      state.players[id].zones.prizes.push(createCard({ instanceId: nextId++, name: 'Prize', supertype: 'Trainer', type: 'Item' }));
      state.players[id].zones.deck.push(createCard({ instanceId: nextId++, name: 'Deck', supertype: 'Trainer', type: 'Item' }));
    }
    state.players[id].zones.bench.push(mon(`${id} Bench`));
  }
  state.turn = { player: 'p1', number: 3, phase: 'main' };
  const holder = mon('Holder VSTAR', {
    subtypes: ['Basic', 'VSTAR'],
    abilities: [{ type: 'VSTAR Power', name: 'Hazard Star', text: HAZARD_STAR }],
  });
  state.players.p1.zones.active.push(holder);
  state.players.p2.zones.active.push(mon('Defender'));
  const used = applyCommand(state, { type: 'useAbility', playerId: 'p1', payload: { instanceId: holder.instanceId, abilityIndex: 0 } }, createRng(5));
  assert.equal(used.error, null);
  const passed = applyCommand(used.state, { type: 'pass', playerId: 'p1', payload: {} }, createRng(5));
  assert.equal(passed.error, null);
  const checkup = passed.events.find((e) => e.type === 'checkupDamage' && e.condition === 'Poisoned');
  assert.equal(checkup?.damage, 30);
});
