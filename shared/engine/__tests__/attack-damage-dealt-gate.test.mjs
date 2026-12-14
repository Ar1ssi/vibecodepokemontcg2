// "If you did any damage with this attack, you may attach … from your discard pile to this Pokémon."
// Printed: Centiskorch VMAX G-Max Centiferno (DAA 34, pkmncards corpus), Blissey V Blissful Blast
// (SIT TG22, pkmncards corpus). Homebrew: Centiskorch VMAX (customhb-1095, set.json), which prints
// "Fire Energy" for {R}. The sentence did not parse, so the Energy never moved.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createGameState } from '../state.mjs';
import { createCard } from '../cards.mjs';
import { createRng } from '../rng.mjs';
import { applyCommand } from '../reduce.mjs';
import { parseAttackSteps } from '../rules/attack-steps.mjs';

const CENTIFERNO =
  'This attack does 40 more damage for each {R} Energy attached to this Pokémon. If you did any damage with this attack, you may attach a {R} Energy card from your discard pile to this Pokémon.';
const BLISSFUL_BLAST =
  'This attack does 30 more damage for each Energy attached to this Pokémon. If you did any damage with this attack, you may attach up to 3 Energy cards from your discard pile to this Pokémon.';
const SET = JSON.parse(
  fs.readFileSync(new URL('../../../client/src/assets/custom-sets/customhb/set.json', import.meta.url), 'utf8')
);
const HB_CENTIFERNO = SET.cards.find((c) => c.id === 'customhb-1095').attacks[0];

let nextId = 100;
const mon = (name, extra = {}) =>
  createCard({ instanceId: nextId++, name, supertype: 'Pokémon', type: 'Pokémon', stage: 'Basic', hp: 400, types: ['Colorless'], attacks: [], weakness: null, ...extra });
const energy = (type, host = null) =>
  createCard({ instanceId: nextId++, name: `Basic ${type} Energy`, type: 'Energy', supertype: 'Energy', subtypes: ['Basic'], energyType: type, attachedTo: host?.instanceId ?? null });

function board(attacker, attached, { defender = mon('Snorlax'), discard = [] } = {}) {
  const state = createGameState({ players: { p1: { username: 'a' }, p2: { username: 'b' } }, rulesEnabled: true });
  state.turn = { player: 'p1', number: 5, phase: 'main' };
  attacker.enteredPlayTurn = 1;
  defender.enteredPlayTurn = 1;
  state.players.p1.zones.active.push(attacker, ...attached);
  state.players.p2.zones.active.push(defender);
  state.players.p1.zones.discard.push(...discard);
  for (const p of ['p1', 'p2']) {
    for (let i = 0; i < 6; i++) state.players[p].zones.prizes.push(createCard({ instanceId: nextId++, name: 'prize' }));
    for (let i = 0; i < 4; i++) state.players[p].zones.deck.push(createCard({ instanceId: nextId++, name: 'deck' }));
  }
  return state;
}
const rng = createRng(34);
const attack = (state) => applyCommand(state, { type: 'attack', playerId: 'p1', payload: { attackIndex: 0 } }, rng);
const choose = (res, selection) =>
  applyCommand(res.state, { type: 'resolveChoice', playerId: res.pendingChoice.player, payload: { choiceId: res.pendingChoice.choiceId, selection } }, rng);
const yes = (res) => choose(res, [res.pendingChoice.options.find((o) => o.name === 'Yes').instanceId]);
const attachedTo = (state, card) => state.players.p1.zones.active.find((c) => c.instanceId === card.instanceId)?.attachedTo;

test('the sentence parses to an optional attach from the discard pile, gated on damage done', () => {
  for (const [text, extra] of [
    [CENTIFERNO, { count: 1, energyType: 'R' }],
    [HB_CENTIFERNO.effect, { count: 1, energyType: 'R' }],
    [BLISSFUL_BLAST, { count: 3, upTo: true }],
  ]) {
    const { after } = parseAttackSteps(text);
    assert.equal(after.length, 1, text);
    assert.deepEqual(after[0], { type: 'atkAttach', source: 'discard', target: 'self', requiresDamageDealt: true, optional: true, ...extra });
  }
});

test('Centiskorch VMAX attaches a {R} Energy from the discard pile after doing damage', () => {
  const centiskorch = mon('Centiskorch VMAX', { types: ['Fire'], attacks: [{ name: 'G-Max Centiferno', cost: ['Colorless', 'Colorless'], damage: '40+', text: CENTIFERNO }] });
  const fire = energy('Fire');
  const water = energy('Water');
  const state = board(centiskorch, [energy('Fire', centiskorch), energy('Fire', centiskorch)], { discard: [water, fire] });
  const ask = attack(state);
  assert.equal(ask.error, null);
  assert.equal(ask.state.players.p2.zones.active[0].damage, 120);
  // "Yes" takes the only {R} Energy there; the Water stays.
  const done = yes(ask);
  assert.equal(done.error, null);
  assert.equal(done.pendingChoice, null);
  assert.equal(attachedTo(done.state, fire), centiskorch.instanceId);
  assert.ok(done.state.players.p1.zones.discard.some((c) => c.instanceId === water.instanceId));
});

test('the homebrew Centiskorch VMAX does the same with its "Fire Energy" wording', () => {
  const centiskorch = mon('Centiskorch VMAX', {
    id: 'customhb-1095',
    types: ['Fire'],
    attacks: [{ name: HB_CENTIFERNO.name, cost: HB_CENTIFERNO.cost, damage: HB_CENTIFERNO.damage, text: HB_CENTIFERNO.effect }],
  });
  const fire = energy('Fire');
  const ask = attack(board(centiskorch, [energy('Fire', centiskorch), energy('Fire', centiskorch)], { discard: [fire] }));
  assert.equal(ask.error, null);
  assert.equal(ask.state.players.p2.zones.active[0].damage, 100);
  const done = yes(ask);
  assert.equal(done.error, null);
  assert.equal(attachedTo(done.state, fire), centiskorch.instanceId);
});

test('no damage done: nothing is offered', () => {
  const centiskorch = mon('Centiskorch VMAX', { types: ['Fire'], attacks: [{ name: 'G-Max Centiferno', cost: ['Colorless', 'Colorless'], damage: '40+', text: CENTIFERNO }] });
  const wall = mon('Mimikyu', {
    abilities: [{ type: 'Ability', name: 'Wall', text: "Prevent all damage done to this Pokémon by attacks from your opponent's Pokémon V." }],
  });
  const fire = energy('Fire');
  const res = attack(board(centiskorch, [energy('Fire', centiskorch), energy('Fire', centiskorch)], { defender: wall, discard: [fire] }));
  assert.equal(res.error, null);
  assert.equal(res.state.players.p2.zones.active[0].damage || 0, 0);
  assert.equal(res.pendingChoice, null);
  assert.ok(res.state.players.p1.zones.discard.some((c) => c.instanceId === fire.instanceId));
  assert.ok(res.events.some((e) => e.type === 'effectStepSkipped' && e.reason === 'no_damage_dealt'));
});

test('Blissey V attaches up to 3 Energy cards from the discard pile', () => {
  const blissey = mon('Blissey V', { attacks: [{ name: 'Blissful Blast', cost: ['Colorless'], damage: '10+', text: BLISSFUL_BLAST }] });
  const cards = [energy('Fire'), energy('Water'), energy('Grass'), energy('Psychic')];
  const ask = attack(board(blissey, [energy('Water', blissey)], { discard: cards }));
  assert.equal(ask.error, null);
  assert.equal(ask.state.players.p2.zones.active[0].damage, 40);
  const pick = yes(ask);
  assert.equal(pick.error, null);
  assert.equal(pick.pendingChoice.max, 3);
  const done = choose(pick, cards.slice(0, 3).map((c) => c.instanceId));
  assert.equal(done.error, null);
  for (const card of cards.slice(0, 3)) assert.equal(attachedTo(done.state, card), blissey.instanceId);
  assert.equal(done.state.players.p1.zones.discard.length, 1);
});
