// Design 075 slice 13 — tool triggers that never fired. Between-turns cures (Lum Berry,
// compendium 738), end-of-turn heals (Leftovers, 2175), Bursting Balloon's counters and
// its discard timer (136), Sitrus Berry's printed gate (1170), a TM under Jamming Tower
// keeps its end-of-turn discard pending (2006), and Eviolite reduces the recoil its
// holder takes from its own attack (995).
// Card sources: Lum Berry (corpus Sword & Shield 84), Leftovers (corpus 151 99), Bursting
// Balloon (corpus BREAKpoint 97), Sitrus Berry (corpus Sword & Shield 91), Jamming Tower
// (corpus Ascended Heroes 153), Eviolite (corpus Plasma Storm 91).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGameState, createPlayerZones } from '../state.mjs';
import { createCard } from '../cards.mjs';
import { createRng } from '../rng.mjs';
import { applyCommand } from '../reduce.mjs';

let nextId = 1;
const mon = (name, extra = {}) =>
  createCard({ instanceId: nextId++, name, supertype: 'Pokémon', stage: 'Basic', hp: 200, ...extra });
const tool = (name, text) =>
  createCard({ instanceId: nextId++, name, supertype: 'Trainer', subtypes: ['Pokémon Tool'], type: 'Pokémon Tool', text });
const stadium = (name, text) =>
  createCard({ instanceId: nextId++, name, supertype: 'Trainer', subtypes: ['Stadium'], type: 'Stadium', text });

function board({ setup = () => {}, stadiumCard = null, seed = 5 } = {}) {
  nextId = 1;
  const state = createGameState({ gameId: 'tool-triggers', seed, rulesEnabled: true });
  for (const id of ['p1', 'p2']) {
    state.players[id] = { playerId: id, username: id, zones: createPlayerZones(), flags: {}, deckFormat: 'tcg' };
    for (let i = 0; i < 6; i++) state.players[id].zones.prizes.push(mon(`${id} prize ${i}`));
    for (let i = 0; i < 12; i++) state.players[id].zones.deck.push(mon(`${id} deck ${i}`));
  }
  state.turn = { player: 'p1', number: 3, phase: 'main' };
  const attacker = mon('Attacker', { hp: 300, attacks: [{ name: 'Strike', cost: [], damage: '10', text: '' }] });
  state.players.p1.zones.active.push(attacker);
  const defender = mon('Defender', { hp: 300, attacks: [{ name: 'Strike', cost: [], damage: '10', text: '' }] });
  state.players.p2.zones.active.push(defender);
  if (stadiumCard) state.stadium = { card: stadiumCard, playedBy: 'p1' };
  const ctx = { state, attacker, defender, p1: state.players.p1, p2: state.players.p2 };
  setup(ctx);
  return { ...ctx, rng: createRng(seed) };
}

const zoneOf = (res, pid, name) => res.state.players[pid].zones[name];
const activeOf = (res, pid) => zoneOf(res, pid, 'active').find((c) => !c.attachedTo);

/** Ends p1's turn and walks the resumable turn-end sequence to the new turn. */
function endTurn(b, playerId = 'p1') {
  let res = applyCommand(b.state, { type: 'pass', payload: {}, playerId }, b.rng);
  assert.equal(res.error, null);
  for (let i = 0; i < 10 && res.state?.turnEnd; i++) {
    const current = res.state.turnEnd?.endingPlayerId ?? playerId;
    res = applyCommand(res.state, { type: 'pass', payload: {}, playerId: current }, b.rng);
    if (res.error) break;
  }
  return res;
}

test('Lum Berry (corpus SW 84): the Poisoned holder is cured between turns, tool discarded (738)', () => {
  const berry = tool('Lum Berry', 'At the end of each turn, if the Pokémon this card is attached to is affected by any Special Conditions, it recovers from all of them, and discard this card.');
  const b = board({ setup: ({ p1 }) => {
    berry.attachedTo = p1.zones.active[0].instanceId;
    p1.zones.active.push(berry);
    p1.zones.active[0].poisoned = true;
    p1.zones.active[0].poisonCounters = 1;
  } });
  const res = endTurn(b);
  assert.equal(res.error, null);
  const active = activeOf(res, 'p1');
  assert.equal(active.poisoned ?? null, null, 'cured between turns');
  assert.equal(
    zoneOf(res, 'p1', 'discard').some((c) => c.instanceId === berry.instanceId),
    true,
    'the berry is discarded'
  );
});

test('Leftovers (corpus 151-99): 20 healed at the end of your turn (2175)', () => {
  const leftovers = tool('Leftovers', 'At the end of your turn, if the Pokémon this card is attached to is in the Active Spot, heal 20 damage from it.');
  const b = board({ setup: ({ p1 }) => {
    leftovers.attachedTo = p1.zones.active[0].instanceId;
    p1.zones.active.push(leftovers);
    p1.zones.active[0].damage = 60;
  } });
  const res = endTurn(b);
  assert.equal(res.error, null);
  assert.equal(activeOf(res, 'p1').damage, 40, '20 healed');
});

test('Bursting Balloon (corpus BKP 97): 6 counters on the attacker, discarded at the end of the opponent’s turn (136)', () => {
  const balloon = tool('Bursting Balloon', 'If this card is attached to 1 of your Pokémon, discard it at the end of your opponent’s turn. If the Pokémon this card is attached to is your Active Pokémon and is damaged by an opponent’s attack (even if that Pokémon is Knocked Out), put 6 damage counters on the Attacking Pokémon.');
  const b = board({ setup: ({ p2 }) => {
    balloon.attachedTo = p2.zones.active[0].instanceId;
    p2.zones.active.push(balloon);
  } });
  b.attacker.attacks = [{ name: 'Hit', cost: [], damage: '30', text: '' }];
  const res = applyCommand(b.state, { type: 'attack', playerId: 'p1', payload: { attackIndex: 0 } }, b.rng);
  assert.equal(res.error, null);
  assert.equal(activeOf(res, 'p1').damage, 60, '6 counters went on the Attacking Pokémon');
  // The balloon is discarded at the end of p1's (the opponent's) turn. The attack
  // command's tail already ran that sequence when nothing suspended it.
  const res2 = res.state.turn?.player === 'p2'
    ? res
    : endTurn({ ...b, state: res.state, rng: b.rng });
  assert.equal(
    zoneOf(res2, 'p2', 'discard').some((c) => c.instanceId === balloon.instanceId),
    true,
    'the balloon timer discarded it'
  );
});

test('Sitrus Berry (corpus SW 91): heals 30 only at 3+ damage counters, then discards (1170)', () => {
  const berry = tool('Sitrus Berry', 'At the end of each turn, if the Pokémon this card is attached to has 3 or more damage counters on it, heal 30 damage from it and discard this card.');
  // 2 counters: nothing happens, the berry stays.
  const b = board({ setup: ({ p1 }) => {
    berry.attachedTo = p1.zones.active[0].instanceId;
    p1.zones.active.push(berry);
    p1.zones.active[0].damage = 20;
  } });
  const res = endTurn(b);
  assert.equal(activeOf(res, 'p1').damage, 20, 'under 3 counters: no heal');
  assert.equal(
    zoneOf(res, 'p1', 'discard').some((c) => c.instanceId === berry.instanceId),
    false,
    'the berry stays'
  );

  // 4 counters: 30 healed and the berry goes.
  const berry2 = tool('Sitrus Berry', berry.text);
  const b2 = board({ setup: ({ p1 }) => {
    berry2.attachedTo = p1.zones.active[0].instanceId;
    p1.zones.active.push(berry2);
    p1.zones.active[0].damage = 40;
  } });
  const res2 = endTurn(b2);
  assert.equal(activeOf(res2, 'p1').damage, 10, '30 healed');
  assert.equal(
    zoneOf(res2, 'p1', 'discard').some((c) => c.instanceId === berry2.instanceId),
    true,
    'the berry is discarded'
  );
});

test('A TM under Jamming Tower (corpus AH 153) is not discarded at the end of turn (2006)', () => {
  const tm = tool('Technical Machine Turbo', 'At the end of your turn, discard this card.');
  tm.discardAtEndOfTurn = true;
  const b = board({ setup: ({ p1 }) => {
    tm.attachedTo = p1.zones.active[0].instanceId;
    p1.zones.active.push(tm);
  }, stadiumCard: stadium('Jamming Tower', 'Pokémon Tools attached to each Pokémon (both yours and your opponent’s) have no effect.') });
  const res = endTurn(b);
  assert.equal(res.error, null);
  assert.equal(
    zoneOf(res, 'p1', 'discard').some((c) => c.instanceId === tm.instanceId),
    false,
    'the negated tool keeps its discard pending'
  );
  assert.equal(zoneOf(res, 'p1', 'active').some((c) => c.instanceId === tm.instanceId), true);
});

test('Eviolite (corpus PLS 91): the recoil its holder takes is reduced by 20 (995)', () => {
  const eviolite = tool('Eviolite', 'If the Pokémon this card is attached to is a Basic Pokémon, any damage done to this Pokémon by attacks is reduced by 20 (after applying Weakness and Resistance).');
  const b = board({ setup: ({ p1 }) => {
    eviolite.attachedTo = p1.zones.active[0].instanceId;
    p1.zones.active.push(eviolite);
  } });
  // "This attack does 60 damage to itself" — the holder takes the recoil with Eviolite on.
  b.attacker.attacks = [{ name: 'Selfharm', cost: [], damage: '60', text: 'This Pokémon does 60 damage to itself.' }];
  const res = applyCommand(b.state, { type: 'attack', playerId: 'p1', payload: { attackIndex: 0 } }, b.rng);
  assert.equal(res.error, null);
  assert.equal(activeOf(res, 'p1').damage, 40, '60 recoil reduced by 20');
});

test('endTurn helper sanity: the test harness walks the sequence', () => {
  const b = board({});
  const res = endTurn(b);
  assert.equal(res.error, null);
  assert.equal(res.state.turn?.player ?? res.state.turnEnd?.player, 'p2');
});
