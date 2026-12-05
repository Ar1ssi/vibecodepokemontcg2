// An Ability is used from the card that prints it. On an evolved Pokémon that card sits on top of
// a Basic, and "this Pokémon" is the whole stack: its damage, Energy and place in play are kept on
// the Basic. Each case is an evolved Pokémon using an Ability that names "this Pokémon".
// Card text: out/pkmn-pokemon-cards.json, row named beside each case.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGameState, createPlayerZones } from '../state.mjs';
import { createCard } from '../cards.mjs';
import { applyCommand } from '../reduce.mjs';
import { addCondition, listConditions } from '../rules/special-conditions.mjs';

const BASIC_ID = 1;
const TOP_ID = 2;

function setupGame() {
  const state = createGameState({ gameId: 'evolved-source', seed: 7, rulesEnabled: true });
  for (const playerId of ['p1', 'p2']) {
    state.players[playerId] = { playerId, username: playerId, zones: createPlayerZones(), flags: { abilitiesUsed: {} } };
  }
  state.turn = { number: 2, player: 'p1', phase: 'turn' };
  state.players.p2.zones.active.push(pokemon({ instanceId: 50, name: 'Defender', hp: 300 }));
  state.players.p2.zones.deck.push(createCard({ instanceId: 51, name: 'Card' }));
  return state;
}

const pokemon = (extra) => createCard({ supertype: 'Pokémon', stage: 'Basic', hp: 100, ...extra });

const energy = (instanceId, type, attachedTo = null) =>
  createCard({
    instanceId,
    name: `Basic ${type} Energy`,
    supertype: 'Energy',
    subtype: 'Basic',
    subtypes: ['Basic'],
    energyType: type,
    attachedTo,
  });

/** Puts `name` into `zoneId` as a Stage 1 on a Basic; its damage and attachments go on the Basic. */
function putEvolved(state, zoneId, name, { abilityName, text, damage = 0, attacks = [] }) {
  const basic = pokemon({ instanceId: BASIC_ID, name: `${name}'s Basic`, hp: 60, damage });
  const top = pokemon({
    instanceId: TOP_ID,
    name,
    stage: 'Stage 1',
    subtypes: ['Stage 1'],
    hp: 200,
    attachedTo: BASIC_ID,
    attacks,
    abilities: [{ name: abilityName, type: 'Ability', text }],
  });
  state.players.p1.zones[zoneId].push(basic, top);
}

const useAbility = (state) =>
  applyCommand(state, { type: 'useAbility', playerId: 'p1', payload: { instanceId: TOP_ID, abilityIndex: 0 } });

const choose = (state, selection) =>
  applyCommand(state, {
    type: 'resolveChoice',
    playerId: 'p1',
    payload: { choiceId: state.pendingChoice.choiceId, selection },
  });

/** Answers each open choice with `pick(choice)` until none is left. */
function playOut(result, pick) {
  let current = result;
  while (current.error == null && current.state.pendingChoice) {
    current = choose(current.state, pick(current.state.pendingChoice));
  }
  return current;
}

const firstOption = (choice) => [choice.options[0].instanceId];
const inZone = (state, zoneId, instanceId) => state.players.p1.zones[zoneId].find((c) => c.instanceId === instanceId);
const attachedTo = (state, zoneId, rootId) =>
  state.players.p1.zones[zoneId].filter((c) => c.attachedTo === rootId && c.supertype === 'Energy');

// Dodrio, Paldean Fates 200
test('Zooming Draw puts its damage counter on the evolved Pokémon', () => {
  const state = setupGame();
  putEvolved(state, 'bench', 'Dodrio', {
    abilityName: 'Zooming Draw',
    text: 'Once during your turn, you may put 1 damage counter on this Pokémon. If you do, draw a card.',
  });
  state.players.p1.zones.active.push(pokemon({ instanceId: 10, name: 'Lead' }));
  state.players.p1.zones.deck.push(createCard({ instanceId: 20, name: 'Card' }));

  const result = useAbility(state);

  assert.equal(result.error, null);
  assert.equal(inZone(result.state, 'bench', BASIC_ID).damage, 10);
  assert.equal(result.state.players.p1.zones.hand.length, 1);
});

// Slowbro, Paldean Fates 117
test('Strange Behavior moves a damage counter onto the evolved Pokémon', () => {
  const state = setupGame();
  putEvolved(state, 'bench', 'Slowbro', {
    abilityName: 'Strange Behavior',
    text: 'As often as you like during your turn, you may move 1 damage counter from 1 of your other Pokémon to this Pokémon.',
  });
  state.players.p1.zones.active.push(pokemon({ instanceId: 10, name: 'Lead', damage: 30 }));

  const result = playOut(useAbility(state), () => [10]);

  assert.equal(result.error, null);
  assert.equal(inZone(result.state, 'active', 10).damage, 20);
  assert.equal(inZone(result.state, 'bench', BASIC_ID).damage, 10);
});

// Azumarill ex, Ascended Heroes 084
test('Bubble Gathering moves the Energy onto the evolved Pokémon', () => {
  const state = setupGame();
  putEvolved(state, 'active', 'Azumarill ex', {
    abilityName: 'Bubble Gathering',
    text: 'As often as you like during your turn, you may use this Ability. Move an Energy from 1 of your other Pokémon to this Pokémon.',
  });
  state.players.p1.zones.bench.push(pokemon({ instanceId: 10, name: 'Holder' }), energy(11, 'Water', 10));

  const result = playOut(useAbility(state), firstOption);

  assert.equal(result.error, null);
  assert.deepEqual(attachedTo(result.state, 'active', BASIC_ID).map((c) => c.instanceId), [11]);
});

// Lucario, Sword & Shield Promos SWSH186
test('Roaring Resolve attaches the Energy to, and puts the counters on, the evolved Pokémon', () => {
  const state = setupGame();
  putEvolved(state, 'active', 'Lucario', {
    abilityName: 'Roaring Resolve',
    text: 'Once during your turn, you may put 2 damage counters on this Pokémon. If you do, search your deck for a {F} Energy card and attach it to this Pokémon. Then, shuffle your deck.',
  });
  state.players.p1.zones.bench.push(pokemon({ instanceId: 10, name: 'Other' }));
  state.players.p1.zones.deck.push(energy(20, 'Fighting'), createCard({ instanceId: 21, name: 'Card' }));

  const result = playOut(useAbility(state), (choice) =>
    choice.options.some((o) => o.instanceId === 20) ? [20] : firstOption(choice)
  );

  assert.equal(result.error, null);
  assert.deepEqual(attachedTo(result.state, 'active', BASIC_ID).map((c) => c.instanceId), [20]);
  assert.equal(inZone(result.state, 'active', BASIC_ID).damage, 20);
});

// Lopunny, Flashfire 85
test('Big Jump returns the evolved Pokémon and its cards to the hand', () => {
  const state = setupGame();
  putEvolved(state, 'active', 'Lopunny', {
    abilityName: 'Big Jump',
    text: 'Once during your turn (before your attack), you may return this Pokémon and all cards attached to it to your hand.',
    damage: 30,
  });
  addCondition(state.players.p1.zones.active[0], 'Poisoned');
  state.players.p1.zones.active.push(energy(11, 'Grass', BASIC_ID));
  state.players.p1.zones.bench.push(pokemon({ instanceId: 10, name: 'Next' }));

  const result = playOut(useAbility(state), firstOption);

  assert.equal(result.error, null);
  const hand = result.state.players.p1.zones.hand.map((c) => c.instanceId).sort((a, b) => a - b);
  assert.deepEqual(hand, [BASIC_ID, TOP_ID, 11]);
  const basic = result.state.players.p1.zones.hand.find((c) => c.instanceId === BASIC_ID);
  assert.equal(basic.damage, 0, 'a card in the hand has no damage counters');
  assert.deepEqual(listConditions(basic), [], 'nor Special Conditions');
  assert.equal(result.state.players.p1.zones.active[0].instanceId, 10);
});

// Munkidori, Ascended Heroes 099
test('Adrena-Brain reads the {D} Energy attached to the evolved Pokémon', () => {
  const state = setupGame();
  putEvolved(state, 'active', 'Munkidori', {
    abilityName: 'Adrena-Brain',
    text: "Once during your turn, if this Pokémon has any {D} Energy attached, you may move up to 3 damage counters from 1 of your Pokémon to 1 of your opponent's Pokémon.",
    damage: 30,
  });
  state.players.p1.zones.active.push(energy(11, 'Darkness', BASIC_ID));

  const result = playOut(useAbility(state), firstOption);

  assert.equal(result.error, null);
  assert.equal(inZone(result.state, 'active', BASIC_ID).damage, 0);
  assert.equal(result.state.players.p2.zones.active[0].damage, 30);
});

// Feraligatr, Scarlet & Violet Promos 089
test("Torrential Heart: the evolved Pokémon takes the counters and its attack does 120 more", () => {
  const state = setupGame();
  putEvolved(state, 'active', 'Feraligatr', {
    abilityName: 'Torrential Heart',
    text: "Once during your turn, you may put 5 damage counters on this Pokémon. If you do, during this turn, attacks used by this Pokémon do 120 more damage to your opponent's Active Pokémon (before applying Weakness and Resistance).",
    attacks: [{ name: 'Giant Wave', cost: [], damage: 160 }],
  });

  const used = useAbility(state);
  assert.equal(used.error, null);
  assert.equal(inZone(used.state, 'active', BASIC_ID).damage, 50);

  const attacked = applyCommand(used.state, { type: 'attack', playerId: 'p1', payload: { attackIndex: 0 } });
  assert.equal(attacked.error, null);
  assert.equal(attacked.state.players.p2.zones.active[0].damage, 280);
});

// Zapdos, 30th Celebration 133
test('Flash-Pop Flapping attaches the hand Energy to the evolved Pokémon', () => {
  const state = setupGame();
  putEvolved(state, 'active', 'Zapdos', {
    abilityName: 'Flash-Pop Flapping',
    text: 'Once during your turn, if you have Moltres and Articuno in play, you may use this Ability. Attach a Basic {L} Energy card from your hand to this Pokémon.',
  });
  state.players.p1.zones.bench.push(pokemon({ instanceId: 10, name: 'Moltres' }), pokemon({ instanceId: 12, name: 'Articuno' }));
  state.players.p1.zones.hand.push(energy(11, 'Lightning'));

  const result = playOut(useAbility(state), firstOption);

  assert.equal(result.error, null);
  assert.deepEqual(attachedTo(result.state, 'active', BASIC_ID).map((c) => c.instanceId), [11]);
});

// Meowscarada, Journey Together 018
test('Showtime switches the evolved Pokémon on the Bench with the Active', () => {
  const state = setupGame();
  putEvolved(state, 'bench', 'Meowscarada', {
    abilityName: 'Showtime',
    text: 'Once during your turn, if this Pokémon is on your Bench, you may switch it with your Active Pokémon.',
  });
  state.players.p1.zones.active.push(pokemon({ instanceId: 10, name: 'Lead' }));
  state.players.p1.zones.bench.push(pokemon({ instanceId: 12, name: 'Other' }));

  const result = useAbility(state);

  assert.equal(result.error, null);
  assert.equal(result.state.pendingChoice, null, 'the Ability names which Pokémon moves up');
  assert.deepEqual(result.state.players.p1.zones.active.map((c) => c.instanceId).sort(), [BASIC_ID, TOP_ID]);
});

// Excadrill, customhb-1026 (client/src/assets/custom-sets/customhb/set.json): a Stage 1 from Drilbur
test('Excavation asks about the evolved Pokémon by its own name', () => {
  const state = setupGame();
  putEvolved(state, 'active', 'Excadrill', {
    abilityName: 'Excavation',
    text: 'Once during your turn, you may attach a Pokémon Tool from your discard pile to this Pokémon.',
  });
  state.players.p1.zones.discard.push(
    createCard({ instanceId: 11, name: 'Choice Band', supertype: 'Trainer', trainerType: 'Tool', subtypes: ['Pokémon Tool'] })
  );

  const result = useAbility(state);

  assert.equal(result.error, null);
  assert.match(result.state.pendingChoice?.prompt || '', /to Excadrill$/);
});

// The return-to-hand step with a printed target other than the Ability's own Pokémon.

// Unown U, Neo Discovery 51
test('[Undo] returns the Active Pokémon, evolved or not, and leaves Unown U on the Bench', () => {
  const state = setupGame();
  state.players.p1.zones.active.push(
    pokemon({ instanceId: 10, name: 'Lead Basic', damage: 40 }),
    pokemon({ instanceId: 11, name: 'Lead', stage: 'Stage 1', subtypes: ['Stage 1'], attachedTo: 10 }),
    energy(12, 'Grass', 10)
  );
  state.players.p1.zones.bench.push(
    pokemon({
      instanceId: TOP_ID,
      name: 'Unown U',
      abilities: [
        {
          name: '[Undo]',
          type: 'Poké-Power',
          text: 'Once during your turn (before your attack), if you have Unown U, Unown N, Unown D, and Unown O on your Bench, you may return your Active Pokémon and all cards attached to it to your hand.',
        },
      ],
    }),
    ...['Unown N', 'Unown D', 'Unown O'].map((name, i) => pokemon({ instanceId: 30 + i, name }))
  );

  const result = playOut(useAbility(state), () => [30]);

  assert.equal(result.error, null);
  const hand = result.state.players.p1.zones.hand.map((c) => c.instanceId).sort((a, b) => a - b);
  assert.deepEqual(hand, [10, 11, 12]);
  assert.equal(result.state.players.p1.zones.hand.find((c) => c.instanceId === 10).damage, 0);
  assert.ok(inZone(result.state, 'bench', TOP_ID), 'Unown U stays in play');
  assert.equal(result.state.players.p1.zones.active[0].instanceId, 30);
});

// Shiftry, Legend Maker 12
test('Evolutionary Fan returns a chosen Evolved Pokémon that is not a Shiftry', () => {
  const state = setupGame();
  putEvolved(state, 'active', 'Shiftry', {
    abilityName: 'Evolutionary Fan',
    text: 'Once during your turn, when you play Shiftry from your hand to evolve 1 of your Pokémon, you may choose 1 of your Evolved Pokémon in play (excluding any Shiftry). Return that Pokémon and all cards attached to it to your hand.',
  });
  inZone(state, 'active', TOP_ID).enteredPlayTurn = state.turn.number;
  state.players.p1.zones.bench.push(
    pokemon({ instanceId: 10, name: 'Plain' }),
    pokemon({ instanceId: 20, name: 'Seedot' }),
    pokemon({ instanceId: 21, name: 'Nuzleaf', stage: 'Stage 1', subtypes: ['Stage 1'], attachedTo: 20 }),
    energy(22, 'Grass', 20)
  );

  const asked = useAbility(state);

  assert.equal(asked.error, null);
  assert.deepEqual(
    asked.state.pendingChoice.options.map((o) => o.instanceId),
    [20],
    'only the evolved Pokémon that is not a Shiftry'
  );
  const result = playOut(asked, firstOption);
  assert.equal(result.error, null);
  const hand = result.state.players.p1.zones.hand.map((c) => c.instanceId).sort((a, b) => a - b);
  assert.deepEqual(hand, [20, 21, 22]);
  assert.ok(inZone(result.state, 'active', BASIC_ID), 'Shiftry stays in play');
});
