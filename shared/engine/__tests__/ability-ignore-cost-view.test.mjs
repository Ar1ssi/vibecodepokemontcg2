// Cramorant Lost Provisions (customhb-1012, from swsh11-050): "If you have 4 or more cards in the
// Lost Zone, ignore all Energy in this Pokémon's attack costs." The server's view must carry the
// ignore so the client's attack panel prices Spit Innocently the way attackCostPayable does.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGameState, createPlayerZones } from '../state.mjs';
import { createCard } from '../cards.mjs';
import { viewFor } from '../view.mjs';
import { attackExtrasFor, costDiscountsFor } from '../reduce.mjs';
import { attackCostPayable } from '../reduce/legality.mjs';
import { listAttacks } from '../rules/attack-window.mjs';

let nextId = 500;
const card = (props) => createCard({ instanceId: nextId++, ...props });

const ATTACK = { name: 'Spit Innocently', damage: 110, text: '', cost: ['Water', 'Water', 'Colorless'] };

function cramorantGame(lostZoneCount) {
  const state = createGameState({ gameId: 'ignore-cost', seed: 3, rulesEnabled: true });
  for (const id of ['p1', 'p2']) {
    state.players[id] = {
      playerId: id,
      username: id,
      zones: createPlayerZones(),
      flags: { abilitiesUsed: {}, supporterPlayed: false },
    };
  }
  state.turn = { player: 'p1', number: 3, phase: 'main' };
  const cramorant = card({
    name: 'Cramorant',
    supertype: 'Pokémon',
    hp: 110,
    stage: 'Basic',
    types: ['Water'],
    attacks: [ATTACK],
    abilities: [
      {
        name: 'Lost Provisions',
        text: "If you have 4 or more cards in the Lost Zone, ignore all Energy in this Pokémon's attack costs.",
        type: 'Ability',
      },
    ],
  });
  state.players.p1.zones.active.push(cramorant);
  state.players.p2.zones.active.push(card({ name: 'Riolu', supertype: 'Pokémon', hp: 70, stage: 'Basic' }));
  for (let i = 0; i < lostZoneCount; i++) state.players.p1.zones.lostZone.push(card({ name: `Lost ${i}` }));
  return { state, cramorant };
}

const panelAttack = (state, cramorant) => {
  const view = viewFor(state, 'p1', { attackExtrasFor, costDiscountsFor });
  const reads = view.you.costDiscounts?.[cramorant.instanceId] ?? [];
  return listAttacks(cramorant, { energyTypes: [], passiveDiscounts: reads })[0];
};

test('Cramorant with 4 cards in the Lost Zone: the server and the attack panel both call a bare attack payable', () => {
  const { state, cramorant } = cramorantGame(4);
  assert.equal(attackCostPayable(state, 'p1', cramorant, ATTACK), true);
  const attack = panelAttack(state, cramorant);
  assert.deepEqual(attack.effectiveCost, []);
  assert.equal(attack.payable, true);
  assert.equal(attack.usable, true);
});

test('Cramorant with 3 cards in the Lost Zone: neither side ignores the cost', () => {
  const { state, cramorant } = cramorantGame(3);
  assert.equal(attackCostPayable(state, 'p1', cramorant, ATTACK), false);
  const attack = panelAttack(state, cramorant);
  assert.deepEqual(attack.effectiveCost, ATTACK.cost);
  assert.equal(attack.payable, false);
});

test('an ignore-Colorless read drops only the Colorless symbols from the panel cost', () => {
  const [attack] = listAttacks(
    { name: 'Decidueye', attacks: [ATTACK] },
    { energyTypes: ['Water', 'Water'], passiveDiscounts: [{ count: 0, symbol: null, ignore: 'colorless' }] }
  );
  assert.deepEqual(attack.effectiveCost, ['Water', 'Water']);
  assert.equal(attack.payable, true);
});
