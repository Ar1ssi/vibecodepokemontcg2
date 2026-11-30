// Bench expansions and caps, through the reducer. Card text is the corpus row (out/pkmn-*-cards.json):
// Sky Field ROS 89, Area Zero Underdepths PRE 094, Collapsed Stadium LOR 215, Eternatus VMAX LOR TG22,
// Sudowoodo Roadblock (sm2-66, as in sm-lot-abilities.test), Nest Ball PAF 084.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGameState, createPlayerZones } from '../state.mjs';
import { createCard } from '../cards.mjs';
import { createRng } from '../rng.mjs';
import { applyCommand } from '../reduce.mjs';
import { benchLimitFor } from '../rules/ability-combat.mjs';

const SKY_FIELD =
  'Each player can have 8 Pokémon on his or her Bench. (When this card leaves play, each player discards Benched Pokémon until he or she has 5 Pokémon on the Bench. The owner of this card discards first.)';
const AREA_ZERO =
  'Each player who has any Tera Pokémon in play can have up to 8 Pokémon on their Bench. If a player no longer has any Tera Pokémon in play, that player discards Pokémon from their Bench until they have 5. When this card leaves play, both players discard Pokémon from their Bench until they have 5, and the player who played this card discards first.';
const COLLAPSED =
  'Each player can’t have more than 4 Benched Pokémon. If a player has 5 or more Benched Pokémon, they discard Benched Pokémon until they have 4 Pokémon on the Bench. The player who played this card discards first. If more than one effect changes the number of Benched Pokémon allowed, use the smaller number.';
const ETERNAL_ZONE =
  "If all of your Pokémon in play are {D} type, you can have up to 8 Pokémon on your Bench, and you can't put non-{D} Pokémon into play. (If this Ability stops working, discard Pokémon from your Bench until you have 5.)";
const ROADBLOCK =
  'Your opponent can’t have more than 4 Benched Pokémon. If they have 5 or more Benched Pokémon, they discard Benched Pokémon until they have 4 Pokémon on the Bench. If more than one effect changes the number of Benched Pokémon allowed, use the smaller number.';
const NEST_BALL = 'Search your deck for a Basic Pokémon and put it onto your Bench. Then, shuffle your deck.';

let nextId = 1;
const mon = (name, extra = {}) =>
  createCard({ instanceId: nextId++, name, supertype: 'Pokémon', stage: 'Basic', subtypes: ['Basic'], hp: 100, types: ['Colorless'], ...extra });
const dark = (name, extra = {}) => mon(name, { types: ['Darkness'], ...extra });
const stadium = (name, text) => createCard({ instanceId: nextId++, name, supertype: 'Trainer', subtypes: ['Stadium'], trainerType: 'Stadium', text });
const eternatus = () =>
  dark('Eternatus VMAX', { stage: 'VMAX', subtypes: ['VMAX'], abilities: [{ name: 'Eternal Zone', type: 'Ability', text: ETERNAL_ZONE }] });

function board() {
  nextId = 1;
  const state = createGameState({ gameId: 'bench-limit', seed: 3, rulesEnabled: true });
  for (const id of ['p1', 'p2']) {
    state.players[id] = { playerId: id, username: id, zones: createPlayerZones(), flags: {} };
    for (let i = 0; i < 6; i++) state.players[id].zones.prizes.push(mon(`${id} prize ${i}`));
    for (let i = 0; i < 8; i++) state.players[id].zones.deck.push(mon(`${id} deck ${i}`));
  }
  state.players.p2.zones.active.push(mon('Opponent'));
  state.turn = { player: 'p1', number: 5, phase: 'main' };
  return state;
}
const command = (state, playerId, type, payload) => applyCommand(state, { type, playerId, payload }, createRng(3));
const fillBench = (state, count, make = mon) => {
  for (let i = 0; i < count; i++) state.players.p1.zones.bench.push(make(`Bench ${i}`));
};
/** Plays `card` from p1's hand to the Bench; returns the reducer result. */
const benchFromHand = (state, card) => {
  state.players.p1.zones.hand.push(card);
  return command(state, 'p1', 'moveCard', { instanceId: card.instanceId, from: 'hand', to: 'bench' });
};

test('Sky Field: up to 8 Benched Pokémon, a 9th is refused, and nothing is trimmed', () => {
  const state = board();
  state.players.p1.zones.active.push(mon('Active'));
  fillBench(state, 5);
  state.stadium = stadium('Sky Field', SKY_FIELD);
  let res = benchFromHand(state, mon('Sixth'));
  assert.ok(!res.error, 'a 6th Benched Pokémon is legal under Sky Field');
  assert.equal(res.state.players.p1.zones.bench.length, 6);
  assert.equal(res.state.pendingChoice, null, 'no trim prompt at 6');
  fillBench(res.state, 2);
  assert.equal(benchLimitFor(res.state, 'p1'), 8);
  assert.ok(benchFromHand(res.state, mon('Ninth')).error, 'a 9th is refused');
});

test('Sky Field leaving play: the 8-Pokémon Bench is trimmed to 5 by its owner', () => {
  const state = board();
  state.players.p1.zones.active.push(mon('Active'));
  fillBench(state, 8);
  state.stadium = stadium('Sky Field', SKY_FIELD);
  state.stadium.ownerId = 'p1';
  const next = stadium('Plain Stadium', 'Once during each player’s turn, that player may draw a card.');
  state.players.p1.zones.hand.push(next);
  let res = command(state, 'p1', 'moveCard', { instanceId: next.instanceId, from: 'hand', to: 'stadium' });
  assert.ok(!res.error);
  const pc = res.state.pendingChoice;
  assert.equal(pc?.player, 'p1');
  assert.equal(pc.min, 3);
  res = applyCommand(res.state, { type: 'resolveChoice', playerId: 'p1', payload: { choiceId: pc.choiceId, selection: pc.options.slice(0, 3).map((c) => c.instanceId) } }, createRng(4));
  assert.equal(res.state.players.p1.zones.bench.length, 5);
});

test('Area Zero Underdepths raises the limit to 8 only for a player with a Tera Pokémon in play', () => {
  const state = board();
  state.players.p1.zones.active.push(mon('Active'));
  fillBench(state, 5);
  state.stadium = stadium('Area Zero Underdepths', AREA_ZERO);
  assert.equal(benchLimitFor(state, 'p1'), 5);
  assert.ok(benchFromHand(state, mon('Sixth')).error, 'no Tera Pokémon: still 5');
  state.players.p1.zones.active[0] = mon('Tera Active', { subtypes: ['Basic', 'Tera'] });
  assert.equal(benchLimitFor(state, 'p1'), 8);
  assert.equal(benchLimitFor(state, 'p2'), 5, 'the other player has no Tera Pokémon');
  assert.ok(!benchFromHand(state, mon('Sixth')).error);
});

test('Collapsed Stadium (curly apostrophe) caps the Bench at 4, below Sky Field and Eternal Zone', () => {
  const state = board();
  state.players.p1.zones.active.push(eternatus());
  fillBench(state, 4, dark);
  state.stadium = stadium('Collapsed Stadium', COLLAPSED);
  assert.equal(benchLimitFor(state, 'p1'), 4, 'the smaller number wins');
  assert.ok(benchFromHand(state, dark('Fifth')).error);
});

test('Sky Field with an opposing Sudowoodo Roadblock: the smaller number (4) wins', () => {
  const state = board();
  state.players.p1.zones.active.push(mon('Active'));
  state.players.p2.zones.active[0] = mon('Sudowoodo', { abilities: [{ name: 'Roadblock', type: 'Ability', text: ROADBLOCK }] });
  state.stadium = stadium('Sky Field', SKY_FIELD);
  assert.equal(benchLimitFor(state, 'p1'), 4);
  assert.equal(benchLimitFor(state, 'p2'), 8);
});

test('Eternatus VMAX Eternal Zone: 8 while every Pokémon is {D}; non-{D} Pokémon cannot come into play', () => {
  const state = board();
  state.players.p1.zones.active.push(eternatus());
  fillBench(state, 5, dark);
  assert.equal(benchLimitFor(state, 'p1'), 8);
  let res = benchFromHand(state, dark('Sixth'));
  assert.ok(!res.error, 'a 6th {D} Pokémon fits');
  assert.equal(res.state.pendingChoice, null);
  const colorless = mon('Colorless Basic');
  res.state.players.p1.zones.hand.push(colorless);
  const refused = command(res.state, 'p1', 'moveCard', { instanceId: colorless.instanceId, from: 'hand', to: 'bench' });
  assert.match(String(refused.error), /non-Darkness/);
  // Evolving into a non-{D} Pokémon is putting it into play too.
  const stage1 = mon('Colorless Stage 1', { stage: 'Stage 1', subtypes: ['Stage 1'], evolvesFrom: 'Bench 0' });
  res.state.players.p1.zones.hand.push(stage1);
  const target = res.state.players.p1.zones.bench[0];
  const evolve = command(res.state, 'p1', 'attachCard', { instanceId: stage1.instanceId, targetInstanceId: target.instanceId });
  assert.match(String(evolve.error), /non-Darkness/);
});

test('Eternal Zone switches off with a non-{D} Pokémon in play, and the Bench is trimmed to 5', () => {
  const state = board();
  state.players.p1.zones.active.push(eternatus());
  fillBench(state, 6, dark);
  state.players.p1.zones.bench.push(mon('Colorless'));
  assert.equal(benchLimitFor(state, 'p1'), 5);
  const energy = createCard({ instanceId: nextId++, name: 'Basic Darkness Energy', supertype: 'Energy', subtypes: ['Basic'], energyType: 'Darkness' });
  state.players.p1.zones.hand.push(energy);
  const res = command(state, 'p1', 'attachCard', { instanceId: energy.instanceId, targetInstanceId: state.players.p1.zones.active[0].instanceId });
  assert.ok(!res.error, res.error);
  assert.equal(res.state.pendingChoice?.player, 'p1');
  assert.equal(res.state.pendingChoice.min, 2);
  // With the Ability off, its non-{D} lock is off too.
  assert.equal(benchLimitFor(res.state, 'p1'), 5);
});

test('Nest Ball under Sky Field: playable with 5 Benched Pokémon and puts a 6th onto the Bench', () => {
  const state = board();
  state.players.p1.zones.active.push(mon('Active'));
  fillBench(state, 5);
  state.stadium = stadium('Sky Field', SKY_FIELD);
  const ball = createCard({ instanceId: nextId++, name: 'Nest Ball', supertype: 'Trainer', subtypes: ['Item'], trainerType: 'Item', text: NEST_BALL });
  state.players.p1.zones.hand.push(ball);
  let res = command(state, 'p1', 'playTrainer', { instanceId: ball.instanceId });
  assert.ok(!res.error, 'not refused as bench_full');
  const pc = res.state.pendingChoice;
  assert.ok(pc, 'asks which Basic to bench');
  res = applyCommand(res.state, { type: 'resolveChoice', playerId: 'p1', payload: { choiceId: pc.choiceId, selection: [pc.options[0].instanceId] } }, createRng(4));
  assert.equal(res.state.players.p1.zones.bench.filter((c) => !c.attachedTo).length, 6);
});

test('Eternal Zone with a non-{D} Pokémon already in play locks nothing out', () => {
  const state = board();
  state.players.p1.zones.active.push(eternatus());
  state.players.p1.zones.bench.push(mon('Colorless'));
  assert.ok(!benchFromHand(state, mon('Another Colorless')).error);
});
