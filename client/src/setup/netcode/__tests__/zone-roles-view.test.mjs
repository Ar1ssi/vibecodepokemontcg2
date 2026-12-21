// Design 094 slice 6: what a view's zoneRoles and per-Pokémon actionVerdicts mean for one seat.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  seatSwapped,
  roleZoneOf,
  verdictsForPokemon,
  fightersThatCanAttack,
  swappedRetreatFor,
} from '../zone-roles-view.mjs';

const view = (zoneRoles) => ({ you: { playerId: 'p1' }, them: { playerId: 'p2' }, zoneRoles });

test('seatSwapped reads zoneRoles by the side’s playerId; a normal board or no view is unswapped', () => {
  assert.equal(seatSwapped(view({ p1: true, p2: true }), 'you'), true);
  assert.equal(seatSwapped(view({ p2: true }), 'you'), false);
  assert.equal(seatSwapped(view({ p2: true }), 'them'), true);
  assert.equal(seatSwapped(view(undefined), 'you'), false);
  assert.equal(seatSwapped(null, 'you'), false);
});

test('roleZoneOf exchanges the Active Spot and the Bench row only on a swapped side', () => {
  assert.equal(roleZoneOf('bench', true), 'active');
  assert.equal(roleZoneOf('active', true), 'bench');
  assert.equal(roleZoneOf('hand', true), 'hand');
  assert.equal(roleZoneOf('bench', false), 'bench');
  assert.equal(roleZoneOf('active', false), 'active');
});

const swappedVerdicts = {
  activeId: 10,
  attacks: [{ allowed: false, reason: "A Benched Pokémon can't attack." }],
  retreat: { allowed: false, reason: "A Benched Pokémon can't retreat.", cost: 0 },
  pokemon: {
    11: { attacks: [{ allowed: true }], retreat: { allowed: true, cost: 0 } },
    12: { attacks: [{ allowed: false, reason: 'Not enough Energy.' }], retreat: { allowed: true, cost: 1 } },
  },
};

test('verdictsForPokemon: a fighter’s entry carries its own id; the reserve reads the top level', () => {
  assert.deepEqual(verdictsForPokemon(swappedVerdicts, 11), { ...swappedVerdicts.pokemon[11], activeId: 11 });
  assert.equal(verdictsForPokemon(swappedVerdicts, 10), swappedVerdicts);
  assert.equal(verdictsForPokemon(swappedVerdicts, 99), null);
  assert.equal(verdictsForPokemon(null, 11), null);
});

test('verdictsForPokemon on a normal board is the Active’s verdict only (unchanged behaviour)', () => {
  const normal = { activeId: 5, attacks: [{ allowed: true }], retreat: { allowed: true, cost: 1 } };
  assert.equal(verdictsForPokemon(normal, 5), normal);
  assert.equal(verdictsForPokemon(normal, 6), null, 'a Benched Pokémon has no verdict');
});

test('verdictsForPokemon: a Benched Pokémon with a Bench-clause attack reads its `bench` entry', () => {
  const normal = {
    activeId: 5,
    attacks: [{ allowed: true }],
    retreat: { allowed: true, cost: 1 },
    bench: { 6: { attacks: [{ allowed: true, energy: true }] } },
  };
  assert.deepEqual(verdictsForPokemon(normal, 6), { attacks: [{ allowed: true, energy: true }], activeId: 6 });
  assert.equal(verdictsForPokemon(normal, 5), normal, 'the Active keeps the top level');
  assert.equal(verdictsForPokemon(normal, 7), null);
  assert.deepEqual(fightersThatCanAttack(normal), [], 'a bench entry is not a swapped-side fighter');
});

test('fightersThatCanAttack lists the fighters with an allowed attack; none on a normal board', () => {
  assert.deepEqual(fightersThatCanAttack(swappedVerdicts), [11]);
  assert.deepEqual(fightersThatCanAttack({ activeId: 5, attacks: [{ allowed: true }] }), []);
  assert.deepEqual(fightersThatCanAttack(null), []);
});

test('swappedRetreatFor: fighter → Active Spot and reserve → Bench row name both ends (R6)', () => {
  assert.deepEqual(swappedRetreatFor({ fromZone: 'bench', toZone: 'active', draggedId: 11, reserveId: 10 }), {
    ownActiveId: 11,
    benchInstanceId: 10,
  });
  assert.deepEqual(swappedRetreatFor({ fromZone: 'bench', toZone: 'active', draggedId: 11 }), { ownActiveId: 11 });
  assert.deepEqual(swappedRetreatFor({ fromZone: 'active', toZone: 'bench', draggedId: 10, targetId: 12 }), {
    benchInstanceId: 10,
    ownActiveId: 12,
  });
  assert.deepEqual(swappedRetreatFor({ fromZone: 'active', toZone: 'bench', draggedId: 10 }), { benchInstanceId: 10 });
});

test('swappedRetreatFor: an attached card, a hand card or a Bench reorder is no retreat', () => {
  assert.equal(swappedRetreatFor({ fromZone: 'bench', toZone: 'active', draggedId: 30, attached: true }), null);
  assert.equal(swappedRetreatFor({ fromZone: 'hand', toZone: 'active', draggedId: 40 }), null);
  assert.equal(swappedRetreatFor({ fromZone: 'bench', toZone: 'bench', draggedId: 11 }), null);
  assert.equal(swappedRetreatFor({ fromZone: 'bench', toZone: 'active', draggedId: null }), null);
});
