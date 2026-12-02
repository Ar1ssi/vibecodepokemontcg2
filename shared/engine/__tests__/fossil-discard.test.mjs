// A Fossil's "At any time during your turn, you may discard this card from play" (discardFossil).
// Card text source (directive 7): corpus out/pkmn-trainer-cards.json, Antique Plume Fossil
// White Flare 079.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGameState, createPlayerZones } from '../state.mjs';
import { createCard } from '../cards.mjs';
import { createRng } from '../rng.mjs';
import { applyCommand } from '../reduce.mjs';
import { becomeFossilPokemon } from '../rules/fossil.mjs';
import { validateCommandShape } from '../commands.mjs';

const PLUME_FOSSIL_TEXT =
  'Play this card as if it were a 60-HP Basic {C} Pokémon. This card can’t be affected by any Special Conditions and can’t retreat. At any time during your turn, you may discard this card from play. Ability ⇢ Plume Protection As long as this Pokémon is on your Bench, prevent all damage done to this Pokémon by attacks from your opponent’s Pokémon.';

let nextId = 1;
const mon = (name, extra = {}) =>
  createCard({ instanceId: nextId++, name, supertype: 'Pokémon', stage: 'Basic', hp: 100, types: ['Colorless'], attacks: [], ...extra });
const plumeFossil = () =>
  becomeFossilPokemon(
    createCard({
      instanceId: nextId++,
      name: 'Antique Plume Fossil',
      supertype: 'Trainer',
      type: 'Item',
      trainerType: 'Item',
      subtypes: ['Item'],
      text: PLUME_FOSSIL_TEXT,
    }),
    { turnNumber: 2 }
  );
const energy = (host) =>
  createCard({ instanceId: nextId++, name: 'Basic Grass Energy', supertype: 'Energy', subtypes: ['Basic'], energyType: 'Grass', attachedTo: host.instanceId });

function game({ active = [], bench = [], player = 'p1', phase = 'main' } = {}) {
  const state = createGameState({ gameId: 'fossil-discard', seed: 3, rulesEnabled: true });
  for (const id of ['p1', 'p2']) {
    state.players[id] = { playerId: id, username: id, zones: createPlayerZones(), flags: {} };
    for (let i = 0; i < 6; i++) state.players[id].zones.prizes.push(mon(`${id} prize ${i}`));
  }
  state.players.p1.zones.active.push(...active);
  state.players.p1.zones.bench.push(...bench);
  state.players.p2.zones.active.push(mon('Opponent Active'));
  state.turn = { player, number: 5, phase };
  return state;
}

const discard = (state, card, playerId = 'p1') =>
  applyCommand(state, { type: 'discardFossil', playerId, payload: { instanceId: card.instanceId } }, createRng(3));

const ids = (zone) => zone.map((c) => c.instanceId);

test('discardFossil: the payload names a card', () => {
  assert.equal(validateCommandShape({ type: 'discardFossil', payload: { instanceId: 4 } }).valid, true);
  assert.equal(validateCommandShape({ type: 'discardFossil', payload: {} }).valid, false);
});

test('a Benched Fossil and its attached cards go to the discard pile as the Item, no Prize taken', () => {
  const fossil = plumeFossil();
  const attached = energy(fossil);
  const state = game({ active: [mon('Lead')], bench: [fossil, attached] });
  const res = discard(state, fossil);
  assert.equal(res.error ?? null, null, res.reason);
  const p1 = res.state.players.p1;
  assert.deepEqual(ids(p1.zones.bench), []);
  assert.deepEqual(ids(p1.zones.discard).sort(), [fossil.instanceId, attached.instanceId].sort());
  const discarded = p1.zones.discard.find((c) => c.instanceId === fossil.instanceId);
  assert.equal(discarded.supertype, 'Trainer', 'it is the Item again off the board');
  assert.equal(discarded.attachedTo, null);
  assert.equal(res.state.players.p2.zones.prizes.length, 6);
  assert.ok(res.events.some((e) => e.type === 'fossilDiscarded' && e.instanceId === fossil.instanceId));
});

test('discarding the Active Fossil promotes from the Bench without calling it a Knock Out', () => {
  const fossil = plumeFossil();
  const a = mon('Bench A');
  const b = mon('Bench B');
  const res = discard(game({ active: [fossil], bench: [a, b] }), fossil);
  assert.equal(res.error ?? null, null, res.reason);
  const choice = res.state.pendingChoice;
  assert.equal(choice?.source, 'promote');
  assert.match(choice.prompt, /discarded/);
  assert.equal(res.state.players.p2.zones.prizes.length, 6);
});

test('refused on the opponent’s turn, after attacking, for a non-Fossil and for an evolved Fossil', () => {
  const fossil = plumeFossil();
  assert.match(discard(game({ active: [mon('Lead')], bench: [fossil], player: 'p2' }), fossil).error, /not your turn/);
  assert.match(discard(game({ active: [mon('Lead')], bench: [fossil], phase: 'attack' }), fossil).error, /already attacked/);

  const plain = mon('Plain');
  assert.match(discard(game({ active: [mon('Lead')], bench: [plain] }), plain).error, /Only a Fossil/);

  const base = plumeFossil();
  const evolution = mon('Archen', { stage: 'Stage 1', evolvesFrom: 'Antique Plume Fossil', attachedTo: base.instanceId });
  assert.match(discard(game({ active: [mon('Lead')], bench: [base, evolution] }), base).error, /evolved Fossil/);

  const opponentsFossil = plumeFossil();
  const state = game({ active: [mon('Lead')] });
  state.players.p2.zones.bench.push(opponentsFossil);
  assert.equal(discard(state, opponentsFossil).error, 'stale_view');
});
