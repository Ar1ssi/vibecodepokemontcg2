// Dialga Timewinder (customhb-550, as published to the custom-sets remote on 2026-12-05; the repo's
// set.json copy still has no text): "60. If your opponent's Active Pokémon is an Evolved Pokémon,
// devolve it by putting the highest Stage Evolution card on it into your opponent's hand."
// Order per the PokeGym compendium (Mega Drain, Aug 31 2000 WotC chat): "All other effects from
// attacks are done AFTER damage is assigned." So the damage hits the Evolved Pokémon (its HP and
// Weakness), and a devolved Pokémon whose damage now meets its HP is Knocked Out (Ditto ruling:
// Knocked Out immediately). Lethal damage does not skip the devolve: "All effects of attacks must
// be completed before checking for KO's", so the Evolution card goes to the hand before the Knock
// Out (compendium 1925, Golurk V Rewind Beam; design 075 slice 9). Devolving cures Special Conditions.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGameState, createPlayerZones } from '../state.mjs';
import { createCard } from '../cards.mjs';
import { createRng } from '../rng.mjs';
import { applyCommand } from '../reduce.mjs';
import { addCondition, hasAnyCondition } from '../rules/special-conditions.mjs';

const TIMEWINDER = {
  name: 'Timewinder',
  cost: [],
  damage: '60',
  text: "If your opponent’s Active Pokémon is an Evolved Pokémon, devolve it by putting the highest Stage Evolution card on it into your opponent’s hand.",
};

let nextId = 1;
const mon = (name, extra = {}) =>
  createCard({ instanceId: nextId++, name, supertype: 'Pokémon', stage: 'Basic', hp: 100, types: ['Water'], ...extra });
const item = () => createCard({ instanceId: nextId++, name: 'Deck', supertype: 'Trainer', subtypes: ['Item'], type: 'Item' });

function timewinder({ basicHp, stage1Hp, stage1Extra = {}, conditions = [] }) {
  nextId = 1;
  const state = createGameState({ gameId: 'timewinder', seed: 1, rulesEnabled: true });
  for (const id of ['p1', 'p2']) {
    state.players[id] = { playerId: id, username: id, zones: createPlayerZones(), flags: {} };
    for (let i = 0; i < 6; i++) {
      state.players[id].zones.prizes.push(item());
      state.players[id].zones.deck.push(item());
    }
  }
  state.players.p1.zones.active.push(mon('Dialga', { types: ['Metal'], attacks: [TIMEWINDER] }));
  const basic = mon('Basic', { hp: basicHp });
  const stage1 = mon('Stage 1', { stage: 'Stage1', evolvesFrom: 'Basic', hp: stage1Hp, attachedTo: basic.instanceId, ...stage1Extra });
  for (const condition of conditions) addCondition(basic, condition);
  state.players.p2.zones.active.push(basic, stage1);
  state.players.p2.zones.bench.push(mon('Benched'));
  state.turn = { player: 'p1', number: 3, phase: 'main' };
  const res = applyCommand(state, { type: 'attack', playerId: 'p1', payload: { attackIndex: 0 } }, createRng(1));
  assert.equal(res.error, null);
  const types = res.events.map((e) => e.type);
  return { res, types, basic, stage1, p2: res.state.players.p2 };
}

test('Timewinder: damage first, then devolve; the devolved Basic with lethal damage is Knocked Out', () => {
  const { res, types, basic, stage1, p2 } = timewinder({ basicHp: 50, stage1Hp: 100 });
  assert.ok(types.indexOf('damageUpdated') < types.indexOf('pokemonDevolved'));
  assert.ok(types.indexOf('pokemonDevolved') < types.indexOf('pokemonKnockedOut'));
  assert.ok(p2.zones.hand.some((c) => c.instanceId === stage1.instanceId), 'the Stage 1 goes to the hand');
  assert.ok(p2.zones.discard.some((c) => c.instanceId === basic.instanceId), 'the Basic is Knocked Out');
  assert.equal(res.events.find((e) => e.type === 'pokemonKnockedOut').prizeCount, 1);
});

test('Timewinder: lethal damage still devolves first — the Evolution card is returned, then the Knock Out (compendium 1925)', () => {
  const { types, basic, stage1, p2 } = timewinder({ basicHp: 50, stage1Hp: 60 });
  assert.ok(types.includes('pokemonDevolved'));
  assert.ok(types.indexOf('pokemonDevolved') < types.indexOf('pokemonKnockedOut'));
  assert.ok(p2.zones.hand.some((c) => c.instanceId === stage1.instanceId), 'the Stage 1 goes to the hand, not the discard');
  assert.ok(p2.zones.discard.some((c) => c.instanceId === basic.instanceId), 'the Basic is Knocked Out');
});

test("Timewinder: Weakness is the Evolved Pokémon's, and the damage stays on the devolved Basic", () => {
  const { p2, basic } = timewinder({
    basicHp: 150,
    stage1Hp: 130,
    stage1Extra: { weakness: { type: 'Metal', value: 2 }, weaknesses: [{ type: 'Metal', value: '×2' }] },
  });
  assert.equal(p2.zones.active.find((c) => c.instanceId === basic.instanceId).damage, 120);
});

test('Timewinder: devolving cures Special Conditions', () => {
  const { p2, basic } = timewinder({ basicHp: 150, stage1Hp: 150, conditions: ['Poisoned', 'Confused'] });
  assert.equal(hasAnyCondition(p2.zones.active.find((c) => c.instanceId === basic.instanceId)), false);
});
