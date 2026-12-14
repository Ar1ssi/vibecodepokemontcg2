// Rocky Helmet (and every other "damaged by an attack" trigger) fires on damage an attack's
// effect clause does to the Defending Pokémon — a damage-each or chosen-target hit — not only
// on the attack's printed damage (I299).
//
// Sources: Rocky Helmet text = out/pkmn-trainer-cards.json (Scarlet & Violet 193, "put 2 damage
// counters on the Attacking Pokémon"). Glaciate text = the user's log
// (ptcg-log_public_1_20261214, Kyurem customhb-693 cardStats). Rulings (compendium.pokegym.net):
// 2371 — "the 60 damage from Exciting Dance was done to the Active Defending Pokémon", so
// Spiky Energy still triggers; 2172 — the damaged-by-an-attack step comes after the attack's
// other effects; 1161 — no damage dealt, no Rocky Helmet.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGameState } from '../state.mjs';
import { createCard } from '../cards.mjs';
import { createRng } from '../rng.mjs';
import { applyCommand } from '../reduce.mjs';

const mon = (props) => createCard({ supertype: 'Pokémon', stage: 'Basic', ...props });

const GLACIATE =
  "This attack does 30 damage to each of your opponent's Pokémon. (Don't apply Weakness and Resistance for Benched Pokémon.)";
const CHOSEN =
  "This attack does 30 damage to 1 of your opponent's Pokémon. (Don't apply Weakness and Resistance for Benched Pokémon.)";
const COUNTERS = "Put 3 damage counters on 1 of your opponent's Pokémon.";

const helmet = (attachedTo, instanceId) =>
  createCard({
    instanceId,
    name: 'Rocky Helmet',
    type: 'Trainer',
    trainerType: 'Tool',
    subtypes: ['Pokémon Tool'],
    attachedTo,
    text: "If the Pokémon this card is attached to is in the Active Spot and is damaged by an attack from your opponent's Pokémon (even if it is Knocked Out), put 2 damage counters on the Attacking Pokémon.",
  });

function game(attackText, { activeHelmet = true, benchHelmet = false } = {}) {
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
  state.players.p1.zones.active.push(
    mon({
      instanceId: 1,
      name: 'Kyurem',
      hp: 200,
      attacks: [{ name: 'Glaciate', cost: [], damage: '0', text: attackText }],
    })
  );
  state.players.p2.zones.active.push(mon({ instanceId: 2, name: 'Klefki', hp: 200 }));
  state.players.p2.zones.bench.push(mon({ instanceId: 3, name: 'Grookey', hp: 200 }));
  if (activeHelmet) state.players.p2.zones.active.push(helmet(2, 20));
  if (benchHelmet) state.players.p2.zones.bench.push(helmet(3, 21));
  return state;
}

const rng = createRng(5);
const attack = (state) =>
  applyCommand(state, { type: 'attack', payload: { attackIndex: 0 }, playerId: 'p1' }, rng);
const damageOf = (res, pid, zone, id) =>
  res.state.players[pid].zones[zone].find((c) => c.instanceId === id).damage || 0;

test('Glaciate: 30 to the Active with Rocky Helmet puts 2 counters on the attacker (2371)', () => {
  const res = attack(game(GLACIATE));
  assert.equal(res.error, null);
  assert.equal(damageOf(res, 'p2', 'active', 2), 30);
  assert.equal(damageOf(res, 'p2', 'bench', 3), 30);
  assert.equal(damageOf(res, 'p1', 'active', 1), 20, 'Rocky Helmet fired');
});

test('Glaciate: Rocky Helmet on a Benched Pokémon does not fire (Active Spot only)', () => {
  const res = attack(game(GLACIATE, { activeHelmet: false, benchHelmet: true }));
  assert.equal(res.error, null);
  assert.equal(damageOf(res, 'p2', 'bench', 3), 30);
  assert.equal(damageOf(res, 'p1', 'active', 1), 0);
});

test('Glaciate: the Active takes 0 (no damage dealt), so Rocky Helmet stays quiet (1161)', () => {
  const state = game(GLACIATE);
  state.players.p2.zones.active.find((c) => c.instanceId === 2).resistance = null;
  state.players.p2.zones.active.push(
    createCard({
      instanceId: 22,
      name: 'Prevent All Damage',
      type: 'Trainer',
      trainerType: 'Tool',
      subtypes: ['Pokémon Tool'],
      attachedTo: 2,
      text: 'Prevent all damage done to the Pokémon this card is attached to by attacks.',
    })
  );
  const res = attack(state);
  assert.equal(res.error, null);
  assert.equal(damageOf(res, 'p2', 'active', 2), 0);
  assert.equal(damageOf(res, 'p1', 'active', 1), 0);
});

test('chosen-target damage to the Active fires Rocky Helmet', () => {
  const res = attack(game(CHOSEN));
  assert.equal(res.error, null);
  const choice = res.state.pendingChoice;
  assert.ok(choice, 'the attacker picks a target');
  const done = applyCommand(
    res.state,
    { type: 'resolveChoice', payload: { choiceId: choice.choiceId, selection: [2] }, playerId: 'p1' },
    rng
  );
  assert.equal(done.error, null);
  assert.equal(damageOf(done, 'p2', 'active', 2), 30);
  assert.equal(damageOf(done, 'p1', 'active', 1), 20, 'Rocky Helmet fired');
});

test('chosen-target damage to a Benched Pokémon leaves the Active holder alone', () => {
  const res = attack(game(CHOSEN));
  const choice = res.state.pendingChoice;
  const done = applyCommand(
    res.state,
    { type: 'resolveChoice', payload: { choiceId: choice.choiceId, selection: [3] }, playerId: 'p1' },
    rng
  );
  assert.equal(done.error, null);
  assert.equal(damageOf(done, 'p2', 'bench', 3), 30);
  assert.equal(damageOf(done, 'p1', 'active', 1), 0);
});

test('damage counters placed on the Active are not damage: Rocky Helmet stays quiet', () => {
  const res = attack(game(COUNTERS));
  assert.equal(res.error, null);
  const choice = res.state.pendingChoice;
  const done = choice
    ? applyCommand(
        res.state,
        { type: 'resolveChoice', payload: { choiceId: choice.choiceId, selection: [2] }, playerId: 'p1' },
        rng
      )
    : res;
  assert.equal(done.error, null);
  assert.equal(damageOf(done, 'p2', 'active', 2), 30);
  assert.equal(damageOf(done, 'p1', 'active', 1), 0);
});
