// customhb Registeel Unified Defense (as the game log carries it): "This Pokémon take 10 less damage
// from your opponent's attacks for each Pokémon with the Ability Unified Defense in play." The
// misprinted "take" still scopes the reduction to the holder: a benched Registeel does not shield
// the Active Pokémon.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCard } from '../cards.mjs';
import { abilityDamageReduction } from '../rules/ability-combat.mjs';

const UNIFIED_DEFENSE =
  "This Pokémon take 10 less damage from your opponent's attacks for each Pokémon with the Ability Unified Defense in play.";

let nextId = 1;
const mon = (name, extra = {}) =>
  createCard({ instanceId: nextId++, name, supertype: 'Pokémon', stage: 'Basic', hp: 100, ...extra });
const registeel = () =>
  mon('Registeel', { types: ['Metal'], abilities: [{ type: 'Ability', name: 'Unified Defense', text: UNIFIED_DEFENSE }] });

test('Unified Defense ("This Pokémon take"): a benched Registeel does not reduce damage to the Active', () => {
  const honedge = mon('Honedge', { types: ['Metal'] });
  const attacker = mon('Galarian Zapdos', { types: ['Fighting'] });
  const side = [honedge, registeel(), registeel()];
  assert.deepEqual(abilityDamageReduction(honedge, attacker, { sideCards: side }), { beforeWR: 0, afterWR: 0 });
});

test('Unified Defense ("This Pokémon take"): Registeel itself takes 10 less', () => {
  const holder = registeel();
  const attacker = mon('Galarian Zapdos', { types: ['Fighting'] });
  const reduction = abilityDamageReduction(holder, attacker, { sideCards: [holder, registeel()] });
  assert.equal(reduction.beforeWR + reduction.afterWR, 10);
});
