// An evolved Pokémon's damage, Special Conditions and rotation sit on the root of its stack (D40),
// while the card a player taps and the client addresses is its top Evolution. From the game log
// 854d7223-ptcg-log_public_1_20261214-204232: Charmeleon on a damaged Charmander could not use Heat Up.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGameState, createPlayerZones } from '../state.mjs';
import { createCard } from '../cards.mjs';
import { applyCommand, validateLegality } from '../reduce.mjs';
import { hasCondition } from '../rules/special-conditions.mjs';
import { listAbilities } from '../rules/attack-window.mjs';
import {
  collectUsableAbilityCandidates,
  filterUsableAbilities,
  holderGateContext,
} from '../rules/collect-usable-abilities.mjs';

// customhb-074 Charmeleon as the user's published set prints it (the log's game state, verbatim).
const HEAT_UP = {
  name: 'Heat Up',
  type: 'Ability',
  text: "You can use this Ability only if this Pokémon has any damage counters on it. Your opponent's Active Pokémon is now Burned.",
};

// Yanmega ex, Destined Rivals 228 (out/pkmn-pokemon-cards.json).
const BUZZING_BOOST = {
  name: 'Buzzing Boost',
  type: 'Ability',
  text: 'Once during your turn, when this Pokémon moves from your Bench to the Active Spot, you may search your deck for up to 3 Basic {G} Energy cards and attach them to this Pokémon. Then, shuffle your deck.',
};

const pokemon = (extra) => createCard({ supertype: 'Pokémon', stage: 'Basic', hp: 100, ...extra });

function setupGame() {
  const state = createGameState({ gameId: 'evolved-holder-state', seed: 7, rulesEnabled: true });
  for (const playerId of ['p1', 'p2']) {
    state.players[playerId] = { playerId, username: playerId, zones: createPlayerZones(), flags: { abilitiesUsed: {} } };
  }
  state.turn = { number: 4, player: 'p1', phase: 'main' };
  state.players.p2.zones.active.push(pokemon({ instanceId: 50, name: 'Bidoof' }));
  return state;
}

function charmeleonOnCharmander(state, { damage }) {
  state.players.p1.zones.active.push(
    pokemon({ instanceId: 1, name: 'Charmander', hp: 60, damage, enteredPlayTurn: 1, movedToActiveTurn: 1 }),
    pokemon({
      instanceId: 2,
      name: 'Charmeleon',
      stage: 'Stage 1',
      evolvesFrom: 'Charmander',
      hp: 90,
      attachedTo: 1,
      enteredPlayTurn: 4,
      abilities: [HEAT_UP],
    })
  );
}

const useHeatUp = { type: 'useAbility', playerId: 'p1', payload: { instanceId: 2, abilityIndex: 0 } };
const stackOf = (state) => Object.fromEntries(state.players.p1.zones.active.map((card) => [card.name, card]));

test('Heat Up: the damage on the Basic underneath is the Pokémon\'s damage', () => {
  const state = setupGame();
  charmeleonOnCharmander(state, { damage: 20 });
  assert.deepEqual(validateLegality(state, useHeatUp), { allowed: true });
  const result = applyCommand(state, useHeatUp);
  assert.equal(result.error ?? null, null);
  assert.equal(hasCondition(result.state.players.p2.zones.active[0], 'Burned'), true);
});

test('Heat Up: refused while the Pokémon has no damage counters', () => {
  const state = setupGame();
  charmeleonOnCharmander(state, { damage: 0 });
  assert.deepEqual(validateLegality(state, useHeatUp), {
    allowed: false,
    reason: 'This Pokémon has no damage counters on it.',
  });
});

test('ability list: the holder-state gates grey Heat Up without damage and light it with', () => {
  const charmeleon = { name: 'Charmeleon', abilities: [HEAT_UP] };
  const undamaged = listAbilities(charmeleon, { holderDamage: 0 })[0];
  assert.equal(undamaged.usable, false);
  assert.equal(undamaged.reason, 'This Pokémon has no damage counters on it.');
  assert.equal(listAbilities(charmeleon, { holderDamage: 20 })[0].usable, true);
  // A caller that cannot tell the damage leaves the gate open; the server still decides.
  assert.equal(listAbilities(charmeleon)[0].usable, true);
});

test('ability picker: reads the damage off the server card it was handed', () => {
  const visible = (damage) => pokemon({ instanceId: 2, name: 'Charmeleon', type: 'Pokémon', stage: 'Stage 1', damage, abilities: [HEAT_UP] });
  const usableWith = (damage) =>
    filterUsableAbilities(collectUsableAbilityCandidates(visible(damage))).map((entry) => entry.abilityName);
  assert.deepEqual(usableWith(0), []);
  assert.deepEqual(usableWith(20), ['Heat Up']);
  // Not a server card (no instanceId): its damage was never tracked, so the gate stays open.
  assert.deepEqual(holderGateContext({ name: 'Charmeleon', damage: 0 }), { holderDamage: null, holderConditions: null });
});

test('manual board tools aimed at the visible Evolution act on the Pokémon', () => {
  const state = setupGame();
  charmeleonOnCharmander(state, { damage: 20 });
  const run = (from, type, payload) => applyCommand(from, { type, playerId: 'p1', payload: { instanceId: 2, ...payload } });

  const added = run(state, 'addDamageCounter', { amount: 30 });
  assert.equal(stackOf(added.state).Charmander.damage, 50);
  assert.equal(stackOf(added.state).Charmeleon.damage || 0, 0, 'no stray damage on the Evolution card');
  assert.deepEqual(added.events.find((e) => e.type === 'damageUpdated'), { type: 'damageUpdated', instanceId: 1, damage: 50 });

  assert.equal(stackOf(run(state, 'updateDamageCounter', { amount: 10 }).state).Charmander.damage, 10);
  assert.equal(stackOf(run(state, 'removeDamageCounter', { amount: 20 }).state).Charmander.damage, 0);

  const poisoned = run(state, 'addSpecialCondition', { condition: 'Poisoned' });
  assert.equal(hasCondition(stackOf(poisoned.state).Charmander, 'Poisoned'), true);
  assert.equal(hasCondition(stackOf(poisoned.state).Charmeleon, 'Poisoned'), false);
  const cured = run(poisoned.state, 'removeSpecialCondition', {});
  assert.equal(hasCondition(stackOf(cured.state).Charmander, 'Poisoned'), false);

  const turned = run(state, 'rotateCard', { rotation: 90 });
  assert.equal(stackOf(turned.state).Charmander.rotation, 90);
  assert.equal(stackOf(turned.state).Charmeleon.rotation ?? 0, 0);
});

test('manual board tools aimed at a lower Stage peeking out of the stack act on the Pokémon too', () => {
  const state = setupGame();
  charmeleonOnCharmander(state, { damage: 20 });
  state.players.p1.zones.active.push(
    pokemon({ instanceId: 4, name: 'Charizard', stage: 'Stage 2', evolvesFrom: 'Charmeleon', hp: 170, attachedTo: 1 })
  );
  for (const instanceId of [2, 4]) {
    const added = applyCommand(state, { type: 'addDamageCounter', playerId: 'p1', payload: { instanceId, amount: 30 } });
    const cards = stackOf(added.state);
    assert.deepEqual([cards.Charmander.damage, cards.Charmeleon.damage || 0, cards.Charizard.damage || 0], [50, 0, 0]);
  }
});

test('manual board tools aimed at an Energy still act on that card', () => {
  const state = setupGame();
  charmeleonOnCharmander(state, { damage: 20 });
  state.players.p1.zones.active.push(createCard({ instanceId: 3, name: 'Basic Fire Energy', supertype: 'Energy', attachedTo: 1 }));
  const turned = applyCommand(state, { type: 'rotateCard', playerId: 'p1', payload: { instanceId: 3, rotation: 90 } });
  const energy = turned.state.players.p1.zones.active.find((card) => card.instanceId === 3);
  assert.equal(energy.rotation, 90);
  assert.equal(stackOf(turned.state).Charmander.rotation ?? 0, 0);
});

function yanmegaInHand(state) {
  state.players.p1.zones.hand.push(
    pokemon({ instanceId: 12, name: 'Yanmega ex', stage: 'Stage 1', evolvesFrom: 'Yanma', hp: 280, abilities: [BUZZING_BOOST] })
  );
  state.players.p1.zones.deck.push(createCard({ instanceId: 13, name: 'Basic Grass Energy', supertype: 'Energy', subtypes: ['Basic'] }));
}

const evolveYanma = { type: 'attachCard', playerId: 'p1', payload: { instanceId: 12, targetInstanceId: 11 } };
const useBuzzingBoost = { type: 'useAbility', playerId: 'p1', payload: { instanceId: 12, abilityIndex: 0 } };

test('Buzzing Boost: evolving the Active Pokémon is not a move to the Active Spot', () => {
  const state = setupGame();
  state.players.p1.zones.active.push(pokemon({ instanceId: 11, name: 'Yanma', enteredPlayTurn: 1, movedToActiveTurn: 1 }));
  yanmegaInHand(state);
  const evolved = applyCommand(state, evolveYanma);
  assert.equal(evolved.error ?? null, null);
  assert.deepEqual(validateLegality(evolved.state, useBuzzingBoost), {
    allowed: false,
    reason: 'This ability can only be used the turn this Pokémon moved to the Active Spot.',
  });
});

test('Buzzing Boost: an Active Pokémon that has stood there since setup opens no window by evolving', () => {
  const state = setupGame();
  state.players.p1.zones.active.push(pokemon({ instanceId: 11, name: 'Yanma', enteredPlayTurn: 1 }));
  yanmegaInHand(state);
  const evolved = applyCommand(state, evolveYanma);
  assert.equal(validateLegality(evolved.state, useBuzzingBoost).allowed, false);
});

test('Buzzing Boost: the whole stack moving up from the Bench opens the window', () => {
  const state = setupGame();
  state.players.p1.zones.active.push(pokemon({ instanceId: 20, name: 'Pidgey', enteredPlayTurn: 1, movedToActiveTurn: 1 }));
  state.players.p1.zones.bench.push(
    pokemon({ instanceId: 11, name: 'Yanma', enteredPlayTurn: 1 }),
    pokemon({ instanceId: 12, name: 'Yanmega ex', stage: 'Stage 1', evolvesFrom: 'Yanma', hp: 280, attachedTo: 11, enteredPlayTurn: 2, abilities: [BUZZING_BOOST] })
  );
  state.players.p1.zones.deck.push(createCard({ instanceId: 13, name: 'Basic Grass Energy', supertype: 'Energy', subtypes: ['Basic'] }));
  const retreated = applyCommand(state, { type: 'retreat', playerId: 'p1', payload: { benchInstanceId: 11 } });
  assert.equal(retreated.error ?? null, null, JSON.stringify(retreated.reason ?? null));
  assert.equal(validateLegality(retreated.state, useBuzzingBoost).allowed, true);
});
