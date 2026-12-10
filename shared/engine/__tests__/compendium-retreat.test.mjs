// Design 075 slice 19 — Retreat. A Retreat pays exactly (837, 2127); a set "no Retreat Cost" is
// never raised by a later increase (122, 1971); an ignored attack cost is never raised (263).
// Card sources (out/pkmn-*-cards.json): Double Colorless Energy (Base Set 96), Rescue Board
// (Prismatic Evolutions 126), Gravity Gemstone (Stellar Crown 137), Cinderace V (Sword & Shield
// Promos SWSH015), Galar Mine (Rebel Clash 160), Nidoking (151 174), Flapple V (Battle Styles 143).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGameState, createPlayerZones } from '../state.mjs';
import { createCard } from '../cards.mjs';
import { validateLegality } from '../reduce.mjs';
import { computeEffectiveRetreatCost } from '../reduce/retreat.mjs';
import { parseAttackSteps } from '../rules/attack-steps.mjs';
import { markerFromTurn, markerUntilTurn } from '../rules/attack-markers.mjs';

/** The stored marker an attack step leaves when used on `turn`. */
function markerFrom(text, turn) {
  const parsed = parseAttackSteps(text);
  const step = [...parsed.before, ...parsed.after].find((s) => s.type === 'atkAddMarker');
  assert.ok(step, `marker parsed from: ${text}`);
  return { ...step.marker, untilTurn: markerUntilTurn(step.window, turn), fromTurn: markerFromTurn(step.window, turn) };
}

const TEXT = {
  dce: 'Provides {C}{C} energy. Doesn’t count as a basic Energy card.',
  rescueBoard:
    'The Retreat Cost of the Pokémon this card is attached to is {C} less. If that Pokémon’s remaining HP is 30 or less, it has no Retreat Cost.',
  gravityGemstone:
    'As long as the Pokémon this card is attached to is in the Active Spot, the Retreat Cost of both Active Pokémon is {C} more.',
  fieldRunner: 'If a Stadium is in play, this Pokémon has no Retreat Cost.',
  galarMine: 'The Retreat Cost of both Active Pokémon is {C}{C} more.',
  enthusiasticKing: 'If you have Nidoqueen in play, ignore all Energy in the costs of attacks used by this Pokémon.',
  sourSpit: "During your opponent's next turn, the Defending Pokémon's attacks cost {C}{C} more.",
};

let nextId = 1;
const mon = (name, extra = {}) =>
  createCard({ instanceId: nextId++, name, supertype: 'Pokémon', stage: 'Basic', subtypes: ['Basic'], types: ['Colorless'], hp: 200, ...extra });
const energy = (attachedTo) =>
  createCard({ instanceId: nextId++, name: 'Fire Energy', supertype: 'Energy', subtypes: ['Basic'], energyType: 'Fire', type: 'Energy', attachedTo });
const card = (name, subtypes, text, extra = {}) =>
  createCard({ instanceId: nextId++, name, supertype: subtypes[0] === 'Special' ? 'Energy' : 'Trainer', subtypes, type: subtypes[0] === 'Special' ? 'Energy' : subtypes[0], text, ...extra });

function board(setup = () => {}) {
  nextId = 1;
  const state = createGameState({ gameId: 'retreat', seed: 5, rulesEnabled: true });
  for (const id of ['p1', 'p2']) {
    state.players[id] = { playerId: id, username: id, zones: createPlayerZones(), flags: {}, deckFormat: 'tcg' };
  }
  state.turn = { player: 'p1', number: 3, phase: 'main' };
  const ctx = { state, p1: state.players.p1, p2: state.players.p2 };
  setup(ctx);
  return ctx;
}

const retreat = (b, discardEnergyIds) =>
  validateLegality(b.state, { type: 'retreat', payload: { discardEnergyIds }, playerId: 'p1' });

test('Retreat Cost 1 with 3 Energy chosen is refused; one Double Colorless for a cost of 1 is allowed (837, 2127)', () => {
  let ids;
  const b = board(({ p1, p2 }) => {
    const active = mon('Retreater', { retreatCost: ['Colorless'] });
    p1.zones.active.push(active);
    const attached = [energy(active.instanceId), energy(active.instanceId), energy(active.instanceId)];
    p1.zones.active.push(...attached);
    ids = attached.map((c) => c.instanceId);
    p1.zones.bench.push(mon('Benched'));
    p2.zones.active.push(mon('Defender'));
  });
  assert.equal(retreat(b, ids).allowed, false);
  assert.equal(retreat(b, ids.slice(0, 1)).allowed, true);

  let dce;
  const withDce = board(({ p1, p2 }) => {
    const active = mon('Retreater', { retreatCost: ['Colorless'] });
    dce = card('Double Colorless Energy', ['Special'], TEXT.dce, { attachedTo: active.instanceId });
    p1.zones.active.push(active, dce);
    p1.zones.bench.push(mon('Benched'));
    p2.zones.active.push(mon('Defender'));
  });
  assert.equal(retreat(withDce, [dce.instanceId]).allowed, true, retreat(withDce, [dce.instanceId]).reason);
});

test('Rescue Board (PRE 126) holder at 30 HP or less stays at 0 under Gravity Gemstone (1971)', () => {
  const b = board(({ p1, p2 }) => {
    const holder = mon('Holder', { hp: 100, damage: 80, retreatCost: ['Colorless', 'Colorless'] });
    p1.zones.active.push(holder, card('Rescue Board', ['Pokémon Tool'], TEXT.rescueBoard, { attachedTo: holder.instanceId }));
    const opp = mon('Opponent');
    p2.zones.active.push(opp, card('Gravity Gemstone', ['Pokémon Tool'], TEXT.gravityGemstone, { attachedTo: opp.instanceId }));
  });
  assert.equal(computeEffectiveRetreatCost(b.state, b.p1.zones.active[0], 'p1'), 0);
});

test('Cinderace V (SWSH015) Field Runner keeps no Retreat Cost under Galar Mine (122)', () => {
  const b = board(({ state, p1, p2 }) => {
    state.stadium = { card: card('Galar Mine', ['Stadium'], TEXT.galarMine), playedBy: 'p2' };
    const cinderace = mon('Cinderace V', {
      subtypes: ['Basic', 'V'],
      types: ['Fire'],
      retreatCost: ['Colorless', 'Colorless'],
      abilities: [{ name: 'Field Runner', text: TEXT.fieldRunner, type: 'Ability' }],
    });
    p1.zones.active.push(cinderace, energy(cinderace.instanceId));
    p2.zones.active.push(mon('Defender'));
  });
  assert.equal(computeEffectiveRetreatCost(b.state, b.p1.zones.active[0], 'p1'), 0);
});

test('Nidoking (151 174) Enthusiastic King ignores all Energy; Flapple V Sour Spit (BST 143) cannot add {C}{C} back (263)', () => {
  const b = board(({ p1, p2 }) => {
    p1.zones.active.push(
      mon('Nidoking', {
        stage: 'Stage 2',
        subtypes: ['Stage 2'],
        evolvesFrom: 'Nidorino',
        types: ['Darkness'],
        abilities: [{ name: 'Enthusiastic King', text: TEXT.enthusiasticKing, type: 'Ability' }],
        attacks: [{ name: 'Venomous Impact', cost: ['Darkness', 'Darkness', 'Colorless', 'Colorless'], damage: '190', text: '' }],
        attackMarkers: [markerFrom(TEXT.sourSpit, 2)],
      })
    );
    p1.zones.bench.push(mon('Nidoqueen', { stage: 'Stage 2', subtypes: ['Stage 2'], evolvesFrom: 'Nidorina' }));
    p2.zones.active.push(mon('Flapple V'));
  });
  const check = validateLegality(b.state, { type: 'attack', payload: { attackIndex: 0 }, playerId: 'p1' });
  assert.equal(check.allowed, true, check.reason);
});
