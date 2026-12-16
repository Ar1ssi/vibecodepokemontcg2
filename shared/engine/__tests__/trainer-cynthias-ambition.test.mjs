// Cynthia's Ambition (customhb-1102, set.json effect verbatim; printed Brilliant Stars 138 is a different
// card): choose a Basic in play, search the deck for a Stage 2 that evolves from it, put it on skipping
// Stage 1. Not on turn 1, not on a Basic put into play this turn. Your turn ends.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGameState, createPlayerZones } from '../state.mjs';
import { createCard } from '../cards.mjs';
import { createRng } from '../rng.mjs';
import { applyCommand } from '../reduce.mjs';
import { parseTrainerEffect, trainerEndsTurn } from '../rules/trainer-effects.mjs';

const TEXT =
  'Choose 1 of your Basic Pokémon in play. Search your deck for a Stage 2 card that evolves from that Pokémon, put that card onto the Basic Pokémon to evolve it, skipping the Stage 1. You can’t use this card during your first turn or on a Basic Pokémon that was put into play this turn. Your turn ends.';

let nextId = 100;
const card = (props) => createCard({ instanceId: nextId++, ...props });
const pokemon = (name, props = {}) => card({ name, supertype: 'Pokémon', hp: 100, stage: 'Basic', ...props });

function setup({ turn = 5 } = {}) {
  const state = createGameState({ gameId: 'cynthia', seed: 7, rulesEnabled: true });
  for (const id of ['p1', 'p2']) {
    state.players[id] = { playerId: id, username: id, zones: createPlayerZones(), flags: { abilitiesUsed: {}, supporterPlayed: false } };
    for (let i = 0; i < 6; i++) state.players[id].zones.prizes.push(card({ name: `${id} prize ${i}` }));
    for (let i = 0; i < 4; i++) state.players[id].zones.deck.push(card({ name: `${id} filler ${i}`, supertype: 'Pokémon', stage: 'Basic' }));
  }
  state.turn = { player: 'p1', number: turn, phase: 'main' };
  const ralts = pokemon('Ralts', { enteredPlayTurn: 1 });
  state.players.p1.zones.active.push(ralts);
  state.players.p2.zones.active.push(pokemon('Riolu'));
  const kirlia = pokemon('Kirlia', { stage: 'Stage 1', evolvesFrom: 'Ralts' });
  const gardevoir = pokemon('Gardevoir', { stage: 'Stage 2', evolvesFrom: 'Kirlia' });
  const lucario = pokemon('Mega Lucario', { stage: 'Stage 2', evolvesFrom: 'Lucario', evolvesFromBase: 'Riolu' });
  state.players.p1.zones.discard.push(kirlia);
  state.players.p1.zones.deck.push(gardevoir, lucario);
  return { state, rng: createRng(7), ralts, gardevoir, lucario };
}

function playAmbition(game) {
  const trainer = card({ name: "Cynthia's Ambition", type: 'Trainer', trainerType: 'Supporter', text: TEXT });
  game.state.players.p1.zones.hand.push(trainer);
  return applyCommand(
    game.state,
    { type: 'moveCard', payload: { instanceId: trainer.instanceId, from: 'hand', to: 'board' }, playerId: 'p1' },
    game.rng
  );
}

function resolve(game, res, selection) {
  assert.ok(res.pendingChoice, 'expected a pending choice');
  return applyCommand(
    res.state,
    { type: 'resolveChoice', payload: { choiceId: res.pendingChoice.choiceId, selection }, playerId: res.pendingChoice.player },
    game.rng
  );
}

const ids = (cards) => cards.map((c) => c.instanceId);

test('parse: a deck-search Stage 2 evolve, a first-turn ban and a closing turn end — not Rare Candy', () => {
  const parsed = parseTrainerEffect(TEXT);
  assert.deepEqual(parsed.steps.map((s) => s.type), ['searchStage2Evolve']);
  assert.equal(parsed.playCondition, 'notFirstTurn');
  assert.equal(trainerEndsTurn({ text: TEXT }), true);
});

test("Cynthia's Ambition: puts the deck's Stage 2 onto the chosen Basic, shuffles, and ends the turn", () => {
  const game = setup();
  const res = playAmbition(game);
  assert.equal(res.error, null);
  assert.deepEqual(ids(res.pendingChoice.options), [game.ralts.instanceId]);

  const found = resolve(game, res, [game.ralts.instanceId]);
  assert.deepEqual(ids(found.pendingChoice.options), [game.gardevoir.instanceId], 'only the Stage 2 on Ralts\'s line');

  const done = resolve(game, found, [game.gardevoir.instanceId]);
  const p1 = done.state.players.p1.zones;
  assert.equal(p1.active.find((c) => c.instanceId === game.gardevoir.instanceId).attachedTo, game.ralts.instanceId);
  assert.equal(p1.deck.some((c) => c.instanceId === game.gardevoir.instanceId), false);
  assert.ok(done.events.some((e) => e.type === 'deckShuffled' && e.playerId === 'p1'));
  assert.equal(done.state.turn.player, 'p2', 'Your turn ends');
});

test("Cynthia's Ambition: declining the found Stage 2 still shuffles and ends the turn", () => {
  const game = setup();
  const found = resolve(game, playAmbition(game), [game.ralts.instanceId]);
  const done = resolve(game, found, []);
  assert.equal(done.state.players.p1.zones.active.length, 1);
  assert.ok(done.events.some((e) => e.type === 'deckShuffled'));
  assert.equal(done.state.turn.player, 'p2');
});

test("Cynthia's Ambition: no Stage 2 for that Basic in the deck — nothing evolves, the turn still ends", () => {
  const game = setup();
  game.state.players.p1.zones.deck = game.state.players.p1.zones.deck.filter((c) => c.instanceId !== game.gardevoir.instanceId);
  const done = resolve(game, playAmbition(game), [game.ralts.instanceId]);
  assert.equal(done.pendingChoice, null);
  assert.equal(done.state.players.p1.zones.active.length, 1);
  assert.equal(done.state.turn.player, 'p2');
});

test("Cynthia's Ambition: a Basic put into play this turn is not offered; it is once it has been there a turn", () => {
  const game = setup();
  game.ralts.enteredPlayTurn = 5;
  const res = playAmbition(game);
  assert.equal(res.pendingChoice, null);
  assert.equal(res.state.players.p1.zones.active.length, 1);

  const control = setup();
  assert.deepEqual(ids(playAmbition(control).pendingChoice.options), [control.ralts.instanceId]);
});

test("Cynthia's Ambition: can't be used during the first turns", () => {
  for (const turn of [1, 2]) {
    const res = playAmbition(setup({ turn }));
    assert.match(res.error, /first turn|turn 1/i, `turn ${turn}`);
  }
});
