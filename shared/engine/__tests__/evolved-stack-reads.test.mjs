// An evolved Pokémon is stored under its Basic (the root); its top card is the Pokémon in play.
// Reads that took the root's stage or name for the Pokémon's, through the reducer. Card text is the
// corpus row (out/pkmn-*-cards.json).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGameState, createPlayerZones } from '../state.mjs';
import { createCard } from '../cards.mjs';
import { createRng } from '../rng.mjs';
import { applyCommand } from '../reduce.mjs';

// Perfect Order 105 Yveltal ex.
const SOUL_DESTROYER = "Knock Out each of your opponent's Pokémon that has 50 HP or less remaining.";
// Furious Fists Training Center / Surging Sparks Lively Stadium.
const TRAINING_CENTER = 'Each Stage 1 and Stage 2 Pokémon in play (both yours and your opponent’s) gets +30 HP.';
const LIVELY_STADIUM = 'Each Basic Pokémon in play (both yours and your opponent’s) gets +30 HP.';
// Stellar Crown 101 Klinklang.
const EMERGENCY_ROTATION =
  'Once during your turn, if this Pokémon is in your hand and your opponent has any Stage 2 Pokémon in play, you may put this Pokémon onto your Bench.';
// Ancient Origins Dangerous Energy.
const DANGEROUS_ENERGY =
  'This card can only be attached to {D} Pokémon. This card provides {D} Energy only while this card is attached to a {D} Pokémon. Whenever the {D} Pokémon this card is attached to is your Active Pokémon and is damaged by an attack from your opponent’s Pokémon-EX (even if that Pokémon is Knocked Out), put 2 damage counters on the attacking Pokémon.';

let nextId = 1;
const mon = (owner, name, extra = {}) =>
  createCard({
    instanceId: nextId++, name, ownerId: owner, supertype: 'Pokémon', type: 'Pokémon', stage: 'Basic', hp: 70, types: ['Colorless'],
    attacks: [{ name: 'Hit', cost: [], damage: '10', text: '' }], ...extra,
  });
/** A Basic with a Stage 1 and a Stage 2 on it (150 HP), `damage` on the root. */
const stage2Stack = (owner, damage = 0) => {
  const basic = mon(owner, 'Charmander', { damage });
  const s1 = mon(owner, 'Charmeleon', { stage: 'Stage 1', evolvesFrom: 'Charmander', hp: 100, attachedTo: basic.instanceId });
  const s2 = mon(owner, 'Charizard', { stage: 'Stage 2', evolvesFrom: 'Charmeleon', hp: 150, attachedTo: basic.instanceId });
  return [basic, s1, s2];
};
const stadium = (name, text) =>
  createCard({ instanceId: nextId++, name, supertype: 'Trainer', type: 'Trainer', subtypes: ['Stadium'], trainerType: 'Stadium', text, ownerId: 'p1' });

function game() {
  nextId = 1;
  const state = createGameState({ gameId: 'evolved-reads', seed: 3, rulesEnabled: true });
  for (const id of ['p1', 'p2']) {
    state.players[id] = { playerId: id, username: id, zones: createPlayerZones(), flags: { abilitiesUsed: {} } };
    for (let i = 0; i < 6; i++) state.players[id].zones.prizes.push(mon(id, `${id} prize ${i}`));
    for (let i = 0; i < 8; i++) state.players[id].zones.deck.push(mon(id, `${id} deck ${i}`));
  }
  state.turn = { player: 'p1', number: 5, phase: 'main' };
  return state;
}
const run = (state, type, playerId, payload) => applyCommand(state, { type, playerId, payload }, createRng(3));

/** Yveltal ex uses Soul Destroyer on an Active evolved Stage 2 (150 HP, 110 damage) under `stadiumCard`. */
function soulDestroyer(stadiumCard) {
  const state = game();
  state.players.p1.zones.active.push(mon('p1', 'Yveltal ex', { attacks: [{ name: 'Soul Destroyer', cost: [], damage: '', text: SOUL_DESTROYER }] }));
  state.players.p2.zones.active.push(...stage2Stack('p2', 110));
  state.players.p2.zones.bench.push(mon('p2', 'Benched'));
  if (stadiumCard) state.stadium = stadiumCard;
  const res = run(state, 'attack', 'p1', { attackIndex: 0 });
  assert.equal(res.error, null);
  return res.state.players.p2.zones.discard.some((c) => c.name === 'Charizard');
}

test('Training Center: an evolved Stage 2 gets +30 HP (70 left), so Soul Destroyer leaves it', () => {
  assert.equal(soulDestroyer(stadium('Training Center', TRAINING_CENTER)), false);
});

test('Lively Stadium: an evolved Stage 2 is not a Basic (40 left), so Soul Destroyer Knocks it Out', () => {
  assert.equal(soulDestroyer(stadium('Lively Stadium', LIVELY_STADIUM)), true);
});

test('Klinklang Emergency Rotation: an evolved Stage 2 counts as "any Stage 2 Pokémon in play"', () => {
  const state = game();
  state.players.p1.zones.active.push(mon('p1', 'Active'));
  const klinklang = mon('p1', 'Klinklang', { stage: 'Stage 2', evolvesFrom: 'Klang', abilities: [{ name: 'Emergency Rotation', type: 'Ability', text: EMERGENCY_ROTATION }] });
  state.players.p1.zones.hand.push(klinklang);
  state.players.p2.zones.active.push(...stage2Stack('p2'));
  const res = run(state, 'useAbility', 'p1', { instanceId: klinklang.instanceId, abilityIndex: 0 });
  assert.equal(res.error ?? null, null, res.reason);
  assert.ok(res.state.players.p1.zones.bench.some((c) => c.instanceId === klinklang.instanceId), 'Klinklang is on the Bench');
});

test('Dangerous Energy: an evolved Pokémon-ex (EX era, on its Basic) is the attacking Pokémon-EX', () => {
  const state = game();
  const [basic, s1, top] = stage2Stack('p1');
  top.name = 'Charizard ex';
  top.attacks = [{ name: 'Burn', cost: [], damage: '30', text: '' }];
  state.players.p1.zones.active.push(basic, s1, top);
  const defender = mon('p2', 'Darkrai', { types: ['Darkness'], hp: 200 });
  const energy = createCard({
    instanceId: nextId++, name: 'Dangerous Energy', supertype: 'Energy', type: 'Energy', subtypes: ['Special'], text: DANGEROUS_ENERGY,
    ownerId: 'p2', attachedTo: defender.instanceId,
  });
  state.players.p2.zones.active.push(defender, energy);
  const res = run(state, 'attack', 'p1', { attackIndex: 0 });
  assert.equal(res.error, null);
  assert.equal(res.state.players.p1.zones.active.find((c) => !c.attachedTo).damage, 20);
});

// Unified Minds 172 Bibarel Amnesia: the pick names the Pokémon in play, not the Basic under it.
const AMNESIA = "Choose 1 of your opponent's Active Pokémon's attacks. That Pokémon can't use that attack during your opponent's next turn.";
test("Amnesia's prompt names the evolved Pokémon, and offers its attacks", () => {
  const state = game();
  state.players.p1.zones.active.push(mon('p1', 'Bibarel', { attacks: [{ name: 'Amnesia', cost: [], damage: '60', text: AMNESIA }] }));
  const [basic, s1, top] = stage2Stack('p2');
  top.attacks = [{ name: 'Flare', cost: [], damage: '50', text: '' }, { name: 'Blast', cost: [], damage: '150', text: '' }];
  state.players.p2.zones.active.push(basic, s1, top);
  const res = run(state, 'attack', 'p1', { attackIndex: 0 });
  assert.equal(res.error, null);
  assert.match(res.state.pendingChoice.prompt, /Charizard's attacks/);
  assert.deepEqual(res.state.pendingChoice.options.map((o) => o.name), ['Flare', 'Blast']);
});
