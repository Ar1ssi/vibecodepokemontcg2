// Ribombee Survival of the Cutest (customhb set.json, customhb-617): "If this Pokémon were to be
// Knocked Out by an attack, flip a coin. If heads, this Pokémon has 10HP remaining instead."
// Ribombee is a Stage 1: in play it sits on its Cutiefly (the root, which carries the damage), so
// the Ability must be read from the evolved top card.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCard } from '../cards.mjs';
import { evaluateToolKoPrevention } from '../rules/tool-combat.mjs';

const SURVIVAL =
  'If this Pokémon were to be Knocked Out by an attack, flip a coin. If heads, this Pokémon has 10HP remaining instead.';

function evolvedRibombee() {
  const cutiefly = createCard({ instanceId: 4, name: 'Cutiefly', supertype: 'Pokémon', stage: 'Basic', hp: 40, damage: 20 });
  const ribombee = createCard({
    instanceId: 3,
    name: 'Ribombee',
    supertype: 'Pokémon',
    stage: 'Stage1',
    evolvesFrom: 'Cutiefly',
    hp: 70,
    attachedTo: 4,
    abilities: [{ type: 'Ability', name: 'Survival of the Cutest', text: SURVIVAL }],
  });
  return { root: cutiefly, zone: [cutiefly, ribombee] };
}

const evaluate = (face) => {
  const { root, zone } = evolvedRibombee();
  return evaluateToolKoPrevention(root, zone, {
    currentDamage: 20,
    incomingDamage: 60,
    baseHp: 70,
    inHp: true,
    flipCoin: () => face,
  });
};

test('Survival of the Cutest on an evolved Ribombee: heads leaves it with 10 HP', () => {
  const res = evaluate('heads');
  assert.equal(res.prevented, true);
  assert.equal(res.damageHp, 60);
  assert.equal(res.tool, 'Ribombee');
  assert.equal(res.coinFace, 'heads');
});

test('Survival of the Cutest on an evolved Ribombee: tails is still flipped, and it is Knocked Out', () => {
  const res = evaluate('tails');
  assert.equal(res.prevented, false);
  assert.equal(res.damageHp, 80);
  assert.equal(res.coinFace, 'tails');
});
