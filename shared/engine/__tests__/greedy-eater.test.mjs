// Hydreigon ex Greedy Eater (customhb set.json, customhb-255): "If your opponent's Basic Pokémon is
// Knocked Out by damage from an attack used by this Pokémon, take 1 more Prize card."
// The bonus is the holder's owner's, and only for its own attack's Knock Out of a Basic: a Knock
// Out of the holder (or anything on its side) pays the opponent the ordinary Prizes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGameState, createPlayerZones } from '../state.mjs';
import { createCard } from '../cards.mjs';
import { createRng } from '../rng.mjs';
import { applyCommand } from '../reduce.mjs';
import { abilityPrizeModify, abilityPrizeOnOwnKo } from '../rules/ability-combat.mjs';

const GREEDY_EATER =
  "If your opponent's Basic Pokémon is Knocked Out by damage from an attack used by this Pokémon, take 1 more Prize card.";

let nextId = 1;
const mon = (name, extra = {}) =>
  createCard({ instanceId: nextId++, name, supertype: 'Pokémon', stage: 'Basic', hp: 100, ...extra });

const hydreigon = (extra = {}) =>
  mon('Hydreigon ex', {
    stage: 'Stage2',
    subtypes: ['Stage 2', 'ex'],
    suffix: 'ex',
    evolvesFrom: 'Zweilous',
    hp: 180,
    abilities: [{ type: 'Ability', name: 'Greedy Eater', text: GREEDY_EATER }],
    attacks: [{ name: 'Dark Pulse', cost: [], damage: '110', text: '' }],
    ...extra,
  });

function board({ p1Active, p2Active, turnPlayer = 'p1' }) {
  const state = createGameState({ gameId: 'greedy-eater', seed: 5, rulesEnabled: false });
  for (const id of ['p1', 'p2']) {
    state.players[id] = { playerId: id, username: id, zones: createPlayerZones(), flags: {} };
    for (let i = 0; i < 6; i++) {
      state.players[id].zones.prizes.push(createCard({ instanceId: nextId++, name: 'Prize', supertype: 'Trainer', type: 'Item' }));
      state.players[id].zones.deck.push(createCard({ instanceId: nextId++, name: 'Deck', supertype: 'Trainer', type: 'Item' }));
    }
    state.players[id].zones.bench.push(mon(`${id} Bench`));
  }
  state.turn = { player: turnPlayer, number: 3, phase: 'main' };
  state.players.p1.zones.active.push(p1Active);
  state.players.p2.zones.active.push(p2Active);
  return state;
}

function knockoutPrizes(state, playerId) {
  const res = applyCommand(state, { type: 'attack', playerId, payload: { attackIndex: 0 } }, createRng(5));
  assert.equal(res.error, null);
  const ko = res.events.find((e) => e.type === 'pokemonKnockedOut');
  assert.ok(ko, 'the attack Knocks Out the Defending Pokémon');
  return ko.prizeCount;
}

test("Greedy Eater: Hydreigon ex's attack Knocking Out a Basic takes 1 more Prize card", () => {
  nextId = 1;
  assert.equal(knockoutPrizes(board({ p1Active: hydreigon(), p2Active: mon('Basic Defender') }), 'p1'), 2);
});

test('Greedy Eater: no extra Prize for an Evolution Pokémon', () => {
  nextId = 1;
  const stage1 = mon('Stage 1 Defender', { stage: 'Stage1', subtypes: ['Stage 1'], evolvesFrom: 'X' });
  assert.equal(knockoutPrizes(board({ p1Active: hydreigon(), p2Active: stage1 }), 'p1'), 1);
});

test('Greedy Eater: the opponent Knocking Out Hydreigon ex takes 2 Prize cards, not 3', () => {
  nextId = 1;
  const attacker = mon('Attacker', { attacks: [{ name: 'Hit', cost: [], damage: '200', text: '' }] });
  assert.equal(knockoutPrizes(board({ p1Active: hydreigon(), p2Active: attacker, turnPlayer: 'p2' }), 'p2'), 2);
});

test("Greedy Eater: the victim side's prize modifier ignores it; the attacker side reads it", () => {
  nextId = 1;
  const holder = hydreigon();
  const basic = mon('Basic');
  assert.equal(abilityPrizeModify(holder, { sideCards: [holder] }), 0);
  assert.equal(abilityPrizeModify(basic, { sideCards: [basic, holder] }), 0);
  assert.deepEqual(abilityPrizeOnOwnKo(holder), { count: 1, ruleBox: 'basic', byDamage: true });
  assert.equal(abilityPrizeOnOwnKo(mon('Plain')), null);
});

// Lugia-EX Overflow (out/pkmn-pokemon-cards.json, Plasma Storm 108): "If your opponent's Pokémon is Knocked
// Out by damage from an attack of this Pokémon, take 1 more Prize card."
test('Overflow ("an attack of this Pokémon") pays its owner 1 more Prize card, any victim', () => {
  nextId = 1;
  const overflow = mon('Overflow Holder', {
    abilities: [{ type: 'Ability', name: 'Overflow', text: "If your opponent's Pokémon is Knocked Out by damage from an attack of this Pokémon, take 1 more Prize card." }],
    attacks: [{ name: 'Hit', cost: [], damage: '200', text: '' }],
  });
  const stage1 = mon('Stage 1 Defender', { stage: 'Stage1', subtypes: ['Stage 1'], evolvesFrom: 'X' });
  assert.equal(knockoutPrizes(board({ p1Active: overflow, p2Active: stage1 }), 'p1'), 2);
});
