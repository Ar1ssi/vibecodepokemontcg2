// Underground Expedition (customhb set.json, customhb-1114; sm7-150): "Look at the bottom 4 cards
// of your deck and put 2 of them into your hand. Put the other cards back on the bottom of your
// deck in any order." Exactly 2 are taken; the other 2 stay on the bottom in the player's order and
// the deck is not shuffled.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGameState, createPlayerZones } from '../state.mjs';
import { createCard } from '../cards.mjs';
import { createRng } from '../rng.mjs';
import { applyCommand } from '../reduce.mjs';
import { parseTrainerEffect } from '../rules/trainer-effects.mjs';

const EFFECT =
  'Look at the bottom 4 cards of your deck and put 2 of them into your hand. Put the other cards back on the bottom of your deck in any order.';

let nextId = 1;
const item = (name) =>
  createCard({ instanceId: nextId++, name, supertype: 'Trainer', subtypes: ['Item'], trainerType: 'Item', text: 'x' });
const mon = (name) => createCard({ instanceId: nextId++, name, supertype: 'Pokémon', stage: 'Basic', hp: 100 });

function game() {
  nextId = 1;
  const state = createGameState({ gameId: 'underground-expedition', seed: 3, rulesEnabled: true });
  for (const id of ['p1', 'p2']) {
    state.players[id] = { playerId: id, username: id, zones: createPlayerZones(), flags: {} };
    for (let i = 0; i < 6; i++) state.players[id].zones.prizes.push(item(`${id} prize ${i}`));
    state.players[id].zones.active.push(mon(`${id} active`));
  }
  const top = ['Top 1', 'Top 2', 'Top 3'].map(item);
  const bottom = ['Bottom A', 'Bottom B', 'Bottom C', 'Bottom D'].map(item);
  state.players.p1.zones.deck.push(...top, ...bottom);
  const expedition = createCard({
    instanceId: nextId++,
    name: 'Underground Expedition',
    supertype: 'Trainer',
    subtypes: ['Supporter'],
    type: 'Supporter',
    trainerType: 'Supporter',
    text: EFFECT,
  });
  state.players.p1.zones.hand.push(expedition);
  state.turn = { player: 'p1', number: 5, phase: 'main' };
  return { state, top, bottom, expedition };
}

const run = (state, type, payload) => applyCommand(state, { type, playerId: 'p1', payload }, createRng(3));
const resolve = (state, selection) =>
  run(state, 'resolveChoice', { choiceId: state.pendingChoice.choiceId, selection });

test('Underground Expedition parses as an exact take of 2 with the rest ordered onto the bottom', () => {
  const [step] = parseTrainerEffect(EFFECT).steps;
  assert.equal(step.type, 'lookAtBottom');
  assert.equal(step.count, 4);
  assert.equal(step.takeUpTo, 2);
  assert.equal(step.takeExact, true);
  assert.equal(step.restTo, 'bottomOrdered');
});

test('Underground Expedition: take 2 of the bottom 4, then order the other 2 on the bottom, no shuffle', () => {
  const { state, top, bottom, expedition } = game();
  const played = run(state, 'moveCard', { instanceId: expedition.instanceId, from: 'hand', to: 'board' });
  assert.equal(played.error, null);
  const take = played.state.pendingChoice;
  assert.deepEqual(take.options.map((o) => o.instanceId), bottom.map((c) => c.instanceId));
  assert.equal(take.min, 2);
  assert.equal(take.max, 2);

  const [a, b, c, d] = bottom;
  const taken = resolve(played.state, [b.instanceId, d.instanceId]);
  assert.equal(taken.error, null);
  const order = taken.state.pendingChoice;
  assert.deepEqual(order.options.map((o) => o.instanceId).sort(), [a.instanceId, c.instanceId].sort());
  assert.equal(order.min, 2);

  // The last card picked is the bottom card.
  const done = resolve(taken.state, [c.instanceId, a.instanceId]);
  assert.equal(done.error, null);
  const p1 = done.state.players.p1;
  assert.deepEqual(
    p1.zones.hand.map((card) => card.instanceId).sort(),
    [b.instanceId, d.instanceId].sort()
  );
  assert.deepEqual(
    p1.zones.deck.map((card) => card.instanceId),
    [...top.map((card) => card.instanceId), c.instanceId, a.instanceId]
  );
  const events = [...played.events, ...taken.events, ...done.events];
  assert.ok(!events.some((e) => e.type === 'deckShuffled'), 'the deck is not shuffled');
});
