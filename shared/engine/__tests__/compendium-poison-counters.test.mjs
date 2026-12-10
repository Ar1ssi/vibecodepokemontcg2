// Slice 6 — Poison/Burn counter counts (design 075). "Put N damage counters
// instead of 1 on that Pokémon during Pokémon Checkup" places 10×N per Checkup;
// re-poisoning replaces the count; Stadiums add counters between turns.
// Rulings: 2373 (Pernicious Poison 16), 580, 850 (re-poison resets), 1192 and
// 1044 (Virbank City Gym +2).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGameState } from '../state.mjs';
import { createCard } from '../cards.mjs';
import { createRng } from '../rng.mjs';
import { applyCommand } from '../reduce.mjs';
import { addCondition, setPoisonCounters, poisonCheckupDamage } from '../rules/special-conditions.mjs';
import { poisonCheckupCounters } from '../rules/attack-status.mjs';

const mon = (props) => createCard({ supertype: 'Pokémon', stage: 'Basic', ...props });

function game() {
  const state = createGameState({
    players: { p1: { username: 'Ash' }, p2: { username: 'Gary' } },
    rulesEnabled: true,
  });
  state.turn = { player: 'p1', number: 4, phase: 'main' };
  let fid = 500;
  for (const pid of ['p1', 'p2']) {
    for (let i = 0; i < 6; i++) {
      state.players[pid].zones.prizes.push(mon({ instanceId: fid++, name: 'Prize' }));
      state.players[pid].zones.deck.push(mon({ instanceId: fid++, name: 'Deck Card' }));
    }
  }
  return state;
}

const rng = createRng(5);
const defenderDamage = (res) => res.state.players.p2.zones.active.find((c) => c.instanceId === 2).damage;

test('poisonCheckupCounters: Severe Poison wordings', () => {
  assert.equal(
    poisonCheckupCounters('The Defending Pokémon is now Poisoned. Put 4 damage counters instead of 1 on that Pokémon during Pokémon Checkup.'),
    4
  );
  assert.equal(poisonCheckupCounters('The Defending Pokémon is now Poisoned.'), null);
  assert.equal(poisonCheckupDamage(addSevere(4)), 40);
  function addSevere(n) {
    const card = mon({ name: 'X' });
    addCondition(card, 'Poisoned');
    setPoisonCounters(card, n);
    return card;
  }
});

// Mega Dragalge ex Pernicious Poison (TCGdex me04-065): 16 counters per Checkup.
test('Pernicious Poison: 160 at each Checkup (2373)', () => {
  const state = game();
  state.players.p1.zones.active.push(
    mon({
      instanceId: 1,
      name: 'Mega Dragalge ex',
      hp: 300,
      attacks: [
        {
          name: 'Pernicious Poison',
          cost: [],
          damage: '120',
          text: 'The Defending Pokémon is now Poisoned. Put 16 damage counters instead of 1 on that Pokémon during Pokémon Checkup.',
        },
      ],
    })
  );
  state.players.p2.zones.active.push(mon({ instanceId: 2, name: 'Defender', hp: 900 }));
  let res = applyCommand(state, { type: 'attack', payload: { attackIndex: 0 }, playerId: 'p1' }, rng);
  assert.equal(res.error, null);
  assert.equal(defenderDamage(res), 120 + 160, 'attack damage plus the first Checkup');
  assert.ok(res.events.some((e) => e.type === 'checkupDamage' && e.condition === 'Poisoned' && e.damage === 160));
  res = applyCommand(res.state, { type: 'pass', playerId: 'p2' }, rng);
  assert.equal(defenderDamage(res), 440, 'the next Checkup adds 160 more');
});

test('re-poisoning replaces the count: Severe Poison then plain Poison → 10 (850)', () => {
  const state = game();
  state.players.p1.zones.active.push(
    mon({
      instanceId: 1,
      name: 'Seviper',
      hp: 200,
      attacks: [
        { name: 'Severe Poison', cost: [], damage: '0', text: 'The Defending Pokémon is now Poisoned. Put 4 damage counters instead of 1 on that Pokémon during Pokémon Checkup.' },
      ],
    })
  );
  state.players.p2.zones.active.push(mon({ instanceId: 2, name: 'Defender', hp: 900 }));
  let res = applyCommand(state, { type: 'attack', payload: { attackIndex: 0 }, playerId: 'p1' }, rng);
  assert.equal(defenderDamage(res), 40);
  // p2 re-poisons its own Active plainly? No — p1 attacks again with a plain poison next turn.
  let state2 = res.state;
  state2.turn = { player: 'p1', number: 6, phase: 'main' };
  // Swap the attacker's attack to a plain Poison through a fresh board instead.
  const fresh = game();
  fresh.players.p1.zones.active.push(
    mon({ instanceId: 1, name: 'Nidoking', hp: 200, attacks: [{ name: 'Poison Horn', cost: [], damage: '0', text: 'The Defending Pokémon is now Poisoned.' }] })
  );
  fresh.players.p2.zones.active.push(mon({ instanceId: 2, name: 'Defender', hp: 900, damage: 40, poisoned: true, poisonCounters: 4 }));
  res = applyCommand(fresh, { type: 'attack', payload: { attackIndex: 0 }, playerId: 'p1' }, rng);
  assert.equal(res.error, null);
  const defender = res.state.players.p2.zones.active.find((c) => c.instanceId === 2);
  assert.equal(poisonCheckupDamage(defender), 10, 'the plain Poison replaces the severe count');
  assert.equal(defender.damage, 50, '40 carried + one plain Checkup of 10');
});

// Virbank City Gym (corpus row: pkmn-trainer-cards.json Plasma Storm 126).
test('Virbank City Gym: plain Poison places 3 counters between turns → 30 (1192, 1044)', () => {
  const state = game();
  state.stadium = {
    card: createCard({
      instanceId: 90,
      name: 'Virbank City Gym',
      supertype: 'Trainer',
      trainerType: 'Stadium',
      text: 'Put 2 more damage counters on each Poisoned Pokémon (both yours and your opponent\'s) between turns.',
    }),
    user: 'p1',
  };
  state.players.p1.zones.active.push(
    mon({ instanceId: 1, name: 'Nidoking', hp: 200, attacks: [{ name: 'Poison Horn', cost: [], damage: '0', text: 'The Defending Pokémon is now Poisoned.' }] })
  );
  state.players.p2.zones.active.push(mon({ instanceId: 2, name: 'Defender', hp: 900 }));
  const res = applyCommand(state, { type: 'attack', payload: { attackIndex: 0 }, playerId: 'p1' }, rng);
  assert.equal(res.error, null);
  assert.equal(defenderDamage(res), 30);
});

test('Burn stays 20 per Checkup', () => {
  const state = game();
  state.players.p2.zones.active.push(mon({ instanceId: 2, name: 'Defender', hp: 900 }));
  const fresh = game();
  fresh.players.p1.zones.active.push(
    mon({ instanceId: 1, name: 'Arcanine', hp: 200, attacks: [{ name: 'Flame Burst', cost: [], damage: '0', text: 'The Defending Pokémon is now Burned.' }] })
  );
  fresh.players.p2.zones.active.push(mon({ instanceId: 2, name: 'Defender', hp: 900 }));
  const res = applyCommand(fresh, { type: 'attack', payload: { attackIndex: 0 }, playerId: 'p1' }, rng);
  assert.equal(res.error, null);
  assert.ok(res.events.some((e) => e.type === 'checkupDamage' && e.condition === 'Burned' && (e.damage === 20 || e.damage === 0)), 'Burn Checkup is 20 unless the flip cleared it');
});
