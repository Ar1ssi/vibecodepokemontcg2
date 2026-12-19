// Sordward & Shielbert (out/pkmn-trainer-cards.json: Battle Styles 135, Silver Tempest TG28; the
// customhb-1104 copy is the same text): the player picks a Trainer in their discard pile, the
// opponent answers "may they put it into their hand?", and a no draws 3 cards instead.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGameState, createPlayerZones } from '../state.mjs';
import { createCard } from '../cards.mjs';
import { createRng } from '../rng.mjs';
import { applyCommand } from '../reduce.mjs';
import { viewFor } from '../view.mjs';
import { parseTrainerEffect } from '../rules/trainer-effects.mjs';
import { cardHasEffect, buildBoardFacts } from '../rules/play-effect.mjs';
import { BARGAIN_NO, BARGAIN_YES } from '../effects/trainer-steps.mjs';

const TEXT =
  'Choose a Trainer card from your discard pile. Then, ask your opponent if you may put it into your hand. If yes, put that card into your hand. If no, draw 3 cards.';

let nextId = 500;
const card = (props) => createCard({ instanceId: nextId++, ...props });
const item = (name) => card({ name, type: 'Trainer', trainerType: 'Item', text: 'Draw a card.' });
const tool = (name) => card({ name, type: 'Trainer', trainerType: 'Tool' });
const energy = (name = 'Basic Water Energy') => card({ name, type: 'Energy', subtypes: ['Basic'], types: ['Water'] });
const pokemon = (name) => card({ name, supertype: 'Pokémon', hp: 100, stage: 'Basic' });

function setup() {
  const state = createGameState({ gameId: 'sordward', seed: 11, rulesEnabled: true });
  for (const id of ['p1', 'p2']) {
    state.players[id] = {
      playerId: id,
      username: id,
      zones: createPlayerZones(),
      flags: { abilitiesUsed: {}, supporterPlayed: false },
    };
  }
  state.turn = { player: 'p1', number: 3, phase: 'main' };
  state.players.p1.zones.active.push(pokemon('Froakie'));
  state.players.p2.zones.active.push(pokemon('Riolu'));
  for (let i = 0; i < 5; i++) state.players.p1.zones.deck.push(card({ name: `deck ${i}` }));
  return { state, rng: createRng(11), p1: state.players.p1, p2: state.players.p2 };
}

function play(game) {
  const sordward = card({ name: 'Sordward & Shielbert', type: 'Trainer', trainerType: 'Supporter', text: TEXT });
  game.p1.zones.hand.push(sordward);
  const res = applyCommand(
    game.state,
    { type: 'moveCard', payload: { instanceId: sordward.instanceId, from: 'hand', to: 'board' }, playerId: 'p1' },
    game.rng
  );
  return { res, sordward };
}

function resolve(game, res, selection) {
  assert.ok(res.pendingChoice, 'expected a pending choice');
  return applyCommand(
    res.state,
    { type: 'resolveChoice', payload: { choiceId: res.pendingChoice.choiceId, selection }, playerId: res.pendingChoice.player },
    game.rng
  );
}

const zone = (res, player, zoneId) => res.state.players[player].zones[zoneId];
const ids = (cards) => cards.map((c) => c.instanceId);

test('the text parses to one bargain step with its own draw count', () => {
  assert.deepEqual(parseTrainerEffect(TEXT).steps, [{ type: 'discardTrainerBargain', drawCount: 3 }]);
  assert.deepEqual(parseTrainerEffect(TEXT.replace('3 cards', '1 card')).steps, [{ type: 'discardTrainerBargain', drawCount: 1 }]);
});

test('only Trainer cards in the discard pile can be chosen; the answer comes from the opponent', () => {
  const game = setup();
  const ball = item('Dive Ball');
  const hat = tool('Hat');
  game.p1.zones.discard.push(ball, energy(), pokemon('Frillish'), hat);

  const { res } = play(game);
  assert.equal(res.error, null);
  assert.equal(res.pendingChoice.player, 'p1');
  assert.deepEqual(ids(res.pendingChoice.options), [ball.instanceId, hat.instanceId]);
  assert.equal(res.pendingChoice.min, 1);

  const asked = resolve(game, res, [ball.instanceId]);
  assert.equal(asked.error, null);
  assert.equal(asked.pendingChoice.player, 'p2');
  assert.match(asked.pendingChoice.prompt, /Dive Ball/);
  assert.deepEqual(asked.pendingChoice.options.map((o) => o.instanceId), [BARGAIN_YES, BARGAIN_NO]);
  // The picker sees nothing to answer while the opponent decides.
  assert.equal(viewFor(asked.state, 'p1').pendingChoice.options, undefined);
});

test('yes puts the chosen Trainer into the hand and draws nothing', () => {
  const game = setup();
  const ball = item('Dive Ball');
  game.p1.zones.discard.push(ball, item('Switch'));
  const asked = resolve(game, play(game).res, [ball.instanceId]);
  const done = resolve(game, asked, [BARGAIN_YES]);

  assert.equal(done.pendingChoice, null);
  assert.deepEqual(ids(zone(done, 'p1', 'hand')), [ball.instanceId]);
  assert.equal(zone(done, 'p1', 'deck').length, 5);
  assert.ok(zone(done, 'p1', 'discard').some((c) => c.name === 'Switch'));
  assert.ok(zone(done, 'p1', 'discard').some((c) => c.name === 'Sordward & Shielbert'), 'the Supporter is discarded after');
});

test('no leaves the Trainer in the discard pile and draws 3 cards', () => {
  const game = setup();
  const ball = item('Dive Ball');
  game.p1.zones.discard.push(ball);
  const asked = resolve(game, play(game).res, [ball.instanceId]);
  const done = resolve(game, asked, [BARGAIN_NO]);

  assert.equal(done.pendingChoice, null);
  assert.equal(zone(done, 'p1', 'hand').length, 3);
  assert.equal(zone(done, 'p1', 'deck').length, 2);
  assert.ok(zone(done, 'p1', 'discard').some((c) => c.instanceId === ball.instanceId));
  assert.ok(!zone(done, 'p1', 'hand').some((c) => c.instanceId === ball.instanceId));
});

test('no with a short deck draws what is there', () => {
  const game = setup();
  game.p1.zones.deck.splice(2);
  const ball = item('Dive Ball');
  game.p1.zones.discard.push(ball);
  const done = resolve(game, resolve(game, play(game).res, [ball.instanceId]), [BARGAIN_NO]);
  assert.equal(zone(done, 'p1', 'hand').length, 2);
});

test('with no Trainer in the discard pile the play is illegal (it would have no effect)', () => {
  const game = setup();
  game.p1.zones.discard.push(energy(), pokemon('Frillish'));
  const steps = parseTrainerEffect(TEXT).steps;
  assert.equal(cardHasEffect(steps, buildBoardFacts(game.state, 'p1')), false);

  const { res } = play(game);
  assert.ok(res.error, 'the server refuses the play');
  assert.equal(zone(res, 'p1', 'hand').some((c) => c.name === 'Sordward & Shielbert'), true);

  game.p1.zones.discard.push(item('Dive Ball'));
  assert.equal(cardHasEffect(steps, buildBoardFacts(game.state, 'p1')), true);
});
