// A search for a rule-box kind finds only that kind. The parser dropped " ex" and " V" from the
// printed kind, so the search offered every Pokémon in the deck.
//
// Sources: client/src/assets/custom-sets/customhb/set.json customhb-1157 (Adventurer's Discovery,
// homebrew reprint of swsh8-224: "Search your deck for up to 2 Pokémon ex, reveal them, and put
// them into your hand. Then, shuffle your deck."); out/pkmn-trainer-cards.json Cyrano (Surging
// Sparks 230: "up to 3 Pokémon ex") and Adventurer's Discovery (Lost Origin TG23: "up to 3 Pokémon V").
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGameState, createPlayerZones } from '../state.mjs';
import { createCard } from '../cards.mjs';
import { createRng } from '../rng.mjs';
import { applyCommand } from '../reduce.mjs';
import { parseTrainerEffect } from '../rules/trainer-effects.mjs';

const TAIL = ', reveal them, and put them into your hand. Then, shuffle your deck.';
const HB_ADVENTURERS_DISCOVERY = `Search your deck for up to 2 Pokémon ex${TAIL}`;
const CYRANO = `Search your deck for up to 3 Pokémon ex${TAIL}`;
const LOR_ADVENTURERS_DISCOVERY = `Search your deck for up to 3 Pokémon V${TAIL}`;

let nextId = 1;
const mon = (name, extra = {}) =>
  createCard({ instanceId: nextId++, name, supertype: 'Pokémon', stage: 'Basic', hp: 100, types: ['Colorless'], ...extra });
const supporter = (name, text) =>
  createCard({ instanceId: nextId++, name, supertype: 'Trainer', subtypes: ['Supporter'], type: 'Supporter', trainerType: 'Supporter', text });

function game() {
  nextId = 1;
  const state = createGameState({ gameId: 'rule-box-searches', seed: 3, rulesEnabled: true });
  for (const id of ['p1', 'p2']) {
    state.players[id] = { playerId: id, username: id, zones: createPlayerZones(), flags: {} };
    for (let i = 0; i < 6; i++) state.players[id].zones.prizes.push(mon(`${id} prize ${i}`));
    state.players[id].zones.active.push(mon(`${id} active`));
  }
  state.turn = { player: 'p1', number: 5, phase: 'main' };
  return state;
}

function offered(text, deck) {
  const state = game();
  const cards = deck.map(([name, extra]) => mon(name, extra));
  state.players.p1.zones.deck.push(...cards);
  const card = supporter('Search Supporter', text);
  state.players.p1.zones.hand.push(card);
  const res = applyCommand(state, { type: 'playTrainer', playerId: 'p1', payload: { instanceId: card.instanceId } }, createRng(3));
  assert.equal(res.error ?? null, null, res.reason);
  const choice = res.state.pendingChoice;
  assert.ok(choice, 'the search asks which cards to take');
  return { names: choice.options.map((o) => o.name).sort(), max: choice.max };
}

test('the printed kind survives the parse', () => {
  assert.equal(parseTrainerEffect(HB_ADVENTURERS_DISCOVERY).steps[0].what, 'Pokémon ex');
  assert.equal(parseTrainerEffect(LOR_ADVENTURERS_DISCOVERY).steps[0].what, 'Pokémon V');
});

test('homebrew Adventurer\'s Discovery offers only Pokémon ex, up to 2', () => {
  const { names, max } = offered(HB_ADVENTURERS_DISCOVERY, [
    ['Mawile ex', { subtypes: ['Basic', 'ex'] }],
    ['Mega Lucario ex', { stage: 'Stage 1' }],
    ['Zorua'],
    ['Alolan Exeggutor'],
    ['Zacian V', { subtypes: ['Basic', 'V'] }],
  ]);
  assert.deepEqual(names, ['Mawile ex', 'Mega Lucario ex']);
  assert.equal(max, 2);
});

test('Cyrano offers only Pokémon ex, up to 3', () => {
  const { names, max } = offered(CYRANO, [
    ['Charizard ex', { stage: 'Stage 2' }],
    ['Pidgeot ex', { stage: 'Stage 2' }],
    ['Lugia ex'],
    ['Terapagos ex'],
    ['Charmander'],
    ['Pikachu'],
  ]);
  assert.deepEqual(names, ['Charizard ex', 'Lugia ex', 'Pidgeot ex', 'Terapagos ex']);
  assert.equal(max, 3);
});

test('Lost Origin Adventurer\'s Discovery offers the V family, not other Pokémon', () => {
  const { names } = offered(LOR_ADVENTURERS_DISCOVERY, [
    ['Zacian V', { subtypes: ['Basic', 'V'] }],
    ['Giratina VSTAR', { stage: 'VSTAR', subtypes: ['VSTAR'] }],
    ['Eternatus VMAX', { stage: 'VMAX', subtypes: ['VMAX'] }],
    ['Mawile ex', { subtypes: ['Basic', 'ex'] }],
    ['Vulpix'],
  ]);
  assert.deepEqual(names, ['Eternatus VMAX', 'Giratina VSTAR', 'Zacian V']);
});
