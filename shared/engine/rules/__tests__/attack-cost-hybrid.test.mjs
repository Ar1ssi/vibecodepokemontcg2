// Hybrid cost symbols (custom sets, cardback's editor): "Fire|Water" is ONE cost symbol, printed as a
// circle cut on the 45° diagonal, paid by one Energy of either type (custom-set-schema.mjs
// HYBRID_COST_SEPARATOR).
import test from 'node:test';
import assert from 'node:assert/strict';
import { canPayAttackCost, hybridCostTypes } from '../attack-engine.mjs';
import { applyCostDiscount } from '../ability-executors.mjs';
import { hybridsPaidByType } from '../hybrid-cost.mjs';
import { attackConditionMet } from '../attack-conditions.mjs';
import { countUnit } from '../scaling-count.mjs';
import { stepExtraEnergySatisfied } from '../../effects/attack-steps.mjs';

test('hybridCostTypes reads a two-type symbol and nothing else', () => {
  assert.deepEqual(hybridCostTypes('Fire|Water'), ['Fire', 'Water']);
  assert.deepEqual(hybridCostTypes('Dark|Metal'), ['Darkness', 'Metal']);
  assert.equal(hybridCostTypes('Fire'), null);
  assert.equal(hybridCostTypes('Fire|Fire'), null);
  assert.equal(hybridCostTypes('Fire|Colorless'), null);
  assert.equal(hybridCostTypes('Fire|Water|Grass'), null);
  assert.equal(hybridCostTypes(null), null);
});

test('one Energy of either type pays a hybrid symbol, one symbol each', () => {
  assert.equal(canPayAttackCost(['Fire'], ['Fire|Water']), true);
  assert.equal(canPayAttackCost(['Water'], ['Fire|Water']), true);
  assert.equal(canPayAttackCost(['Grass'], ['Fire|Water']), false);
  assert.equal(canPayAttackCost(['Colorless'], ['Fire|Water']), false, 'a Colorless Energy pays only {C}');
  assert.equal(canPayAttackCost([], ['Fire|Water']), false);
  assert.equal(canPayAttackCost(['Fire'], ['Fire|Water', 'Fire|Water']), false, 'two symbols need two Energy');
  assert.equal(canPayAttackCost(['Fire', 'Water'], ['Fire|Water', 'Fire|Water']), true);
  assert.equal(canPayAttackCost(['Water', 'Water', 'Grass'], ['Fire|Water', 'Water', 'Colorless']), true);
  assert.equal(canPayAttackCost(['Water', 'Water'], ['Fire|Water', 'Water', 'Colorless']), false);
});

test('first-fit is not enough: the hybrid must not spend the Energy a plain symbol needs', () => {
  // Printed order puts the hybrid first; paying it with Fire would leave Water for the Fire symbol.
  assert.equal(canPayAttackCost(['Fire', 'Water'], ['Fire|Water', 'Fire']), true);
  assert.equal(canPayAttackCost(['Water', 'Fire'], ['Fire|Water', 'Fire']), true);
  assert.equal(canPayAttackCost(['Fire', 'Grass'], ['Fire|Water', 'Grass|Fire']), true);
  assert.equal(canPayAttackCost(['Fire', 'Water'], ['Fire|Grass', 'Fire|Lightning']), false);
  // Two hybrids sharing one type, and the same with dual Energy units.
  assert.equal(canPayAttackCost(['Water', 'Fire'], ['Fire|Water', 'Water|Grass']), true);
  assert.equal(
    canPayAttackCost([{ type: 'Fire', dualType: 'Grass' }, { type: 'Water', dualType: 'Fire' }], ['Fire', 'Grass']),
    true,
    'a plain cost two dual units can pay only one way round'
  );
});

test('Wildcard and dual Energy units pay hybrid symbols', () => {
  assert.equal(canPayAttackCost([{ type: 'Colorless', family: 'attach-type' }], ['Fire|Water']), true);
  assert.equal(canPayAttackCost([{ type: 'Grass', dualType: 'Water' }], ['Fire|Water']), true);
  assert.equal(canPayAttackCost([{ type: 'Grass', dualType: 'Lightning' }], ['Fire|Water']), false);
  assert.equal(canPayAttackCost([{ type: 'Fire', family: 'double' }], ['Fire|Water', 'Fire|Water']), true);
  assert.equal(canPayAttackCost([{ type: 'Colorless', family: 'double-colorless' }], ['Fire|Water']), false);
});

test('Dark and Darkness are one type in a hybrid symbol and in the Energy paying it', () => {
  assert.equal(canPayAttackCost(['Dark'], ['Darkness|Metal']), true);
  assert.equal(canPayAttackCost(['Darkness'], ['Dark|Metal']), true);
  assert.equal(canPayAttackCost([{ type: 'Dark', family: 'basic' }], ['Metal|Darkness']), true);
});

test('plain costs pay as before', () => {
  assert.equal(canPayAttackCost(['Fire', 'Fire', 'Water'], ['Fire', 'Fire', 'Colorless']), true);
  assert.equal(canPayAttackCost(['Fire', 'Water'], ['Fire', 'Fire']), false);
  assert.equal(canPayAttackCost(['Fire'], ['Fire', 'Colorless']), false);
  assert.equal(canPayAttackCost([], []), true);
});

test('a typed discount takes a plain symbol first, then a hybrid symbol of that type', () => {
  assert.deepEqual(applyCostDiscount(['Fire|Water', 'Fire', 'Colorless'], [{ count: 1, symbol: 'Fire' }]), ['Fire|Water', 'Colorless']);
  assert.deepEqual(applyCostDiscount(['Fire|Water', 'Colorless'], [{ count: 1, symbol: 'Water' }]), ['Colorless']);
  assert.deepEqual(applyCostDiscount(['Fire|Water', 'Colorless'], [{ count: 1, symbol: 'Grass' }]), ['Fire|Water', 'Colorless']);
  assert.deepEqual(applyCostDiscount(['Fire|Water', 'Colorless'], 1), ['Fire|Water']);
});

test('a typed discount takes the hybrid whose removal leaves the cost payable', () => {
  const discount = [{ count: 1, symbol: 'Fire' }];
  const withGrass = (rest) => canPayAttackCost(['Grass'], rest);
  assert.deepEqual(applyCostDiscount(['Fire|Water', 'Fire|Grass'], discount, withGrass), ['Fire|Grass']);
  assert.deepEqual(applyCostDiscount(['Fire|Water', 'Fire|Grass'], discount, (rest) => canPayAttackCost(['Water'], rest)), ['Fire|Water']);
  assert.deepEqual(applyCostDiscount(['Fire|Water', 'Fire|Grass'], discount), ['Fire|Water'], 'no Energy given: the last one');
  assert.deepEqual(applyCostDiscount(['Fire|Water', 'Fire|Grass'], discount, () => false), ['Fire|Water'], 'none stays payable: the last one');
});

test('hybridsPaidByType: the fewest hybrids that must take an Energy of the type', () => {
  assert.equal(hybridsPaidByType('water', [['water']], [['water', 'fire']]), 1, 'only the Water can pay it');
  assert.equal(hybridsPaidByType('water', [['water'], ['fire']], [['water', 'fire']]), 0, 'the Fire pays it');
  assert.equal(hybridsPaidByType('water', [['water'], ['fire']], [['fire'], ['water', 'fire']]), 1, 'the Fire is the plain {R}');
  assert.equal(hybridsPaidByType('water', ['*', ['water']], [['water', 'fire']]), 0, 'a Wildcard pays it');
  assert.equal(hybridsPaidByType('water', [['water', 'fire']], [['water', 'fire']]), 1, 'a dual unit that provides Water');
  assert.equal(hybridsPaidByType('water', [['water']], [['water']]), 0, 'no hybrid symbol');
  assert.equal(hybridsPaidByType('water', [], [['water', 'fire'], ['water', 'grass']]), 2, 'unpayable: every hybrid counts');
});

test('"extra {W} Energy" does not count the Water a hybrid symbol needs', () => {
  const extraWater = { kind: 'attackerExtraEnergy', n: 1, type: 'Water' };
  const cost = ['Water|Fire'];
  assert.equal(attackConditionMet(extraWater, { attackerEnergyUnits: ['Water'], attackCost: cost }), false);
  assert.equal(attackConditionMet(extraWater, { attackerEnergyUnits: ['Water', 'Fire'], attackCost: cost }), true);
  assert.equal(attackConditionMet(extraWater, { attackerEnergyUnits: ['Water', 'Water'], attackCost: cost }), true);
  assert.equal(attackConditionMet(extraWater, { attackerEnergyUnits: ['Water', 'Water'], attackCost: ['Water'] }), true, 'plain cost as before');

  const unit = 'extra {w} energy attached to this pokémon';
  assert.equal(countUnit(unit, { attackerAttachedCards: [], attackerEnergyUnits: ['Water'], attackCost: cost }).count, 0);
  assert.equal(countUnit(unit, { attackerAttachedCards: [], attackerEnergyUnits: ['Water', 'Fire'], attackCost: cost }).count, 1);
  assert.equal(countUnit(unit, { attackerAttachedCards: [], attackerEnergyUnits: ['Water', 'Water'], attackCost: ['Water', 'Colorless'] }).count, 1, 'plain cost as before');
});

test('an attack step "at least 1 extra {W} Energy" does not count the Water a hybrid symbol needs', () => {
  const mon = {
    instanceId: 1,
    name: 'Hybrid Test Mon',
    supertype: 'Pokémon',
    category: 'Pokemon',
    subtypes: ['Basic'],
    hp: 100,
    attacks: [{ name: 'Splash', cost: ['Water|Fire'], damage: '30', text: '' }],
  };
  const energy = (instanceId, type) => ({
    instanceId,
    name: `Basic ${type} Energy`,
    supertype: 'Energy',
    category: 'Energy',
    energyType: type,
    attachedTo: 1,
  });
  const gate = (attached) => {
    const player = { zones: { active: [mon, ...attached], bench: [] } };
    const step = { attackName: 'Splash', requiresExtraEnergy: { energyType: 'W', count: 1 } };
    return stepExtraEnergySatisfied({ draft: { players: { p1: player } }, player, sourceCard: mon, step });
  };
  assert.equal(gate([energy(2, 'Water')]), false);
  assert.equal(gate([energy(2, 'Water'), energy(3, 'Fire')]), true);
});
