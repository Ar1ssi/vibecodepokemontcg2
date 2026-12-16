// customhb Bill's Analysis (customhb-1111), text from set.json and the public:2 game log
// (2026-12-01): it offered every one of the 7 cards and let only 1 be taken.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGameState, createPlayerZones } from '../state.mjs';
import { createCard } from '../cards.mjs';
import { createRng } from '../rng.mjs';
import { applyCommand } from '../reduce.mjs';
import { parseTrainerEffect } from '../rules/trainer-effects.mjs';

const BILLS_ANALYSIS =
  'Look at the top 7 cards of your deck. You may reveal up to 2 Trainer cards you find there and put them into your hand. Shuffle the other cards back into your deck.';
const rng = createRng(7);

// Cards shaped as a loaded deck carries them (supertype '', kind in `type`).
const trainer = (instanceId, name, subtype) =>
  createCard({ instanceId, name, type: 'Trainer', supertype: '', subtypes: [subtype], trainerType: subtype, ownerId: 'p1' });
const mon = (instanceId, name) =>
  createCard({ instanceId, name, type: 'Pokémon', supertype: '', hp: 70, stage: 'Basic', ownerId: 'p1' });
const energy = (instanceId) => createCard({ instanceId, name: 'Basic Water Energy', type: 'Energy', supertype: '', subtypes: [], ownerId: 'p1' });

// Deck of 9: Trainers 21 (Item), 22 (Supporter), 23 (Tool) among 7 others; Bill's Analysis 30 in hand.
function board() {
  const state = createGameState({ gameId: 'bills-analysis', seed: 7, rulesEnabled: true });
  for (const p of ['p1', 'p2']) {
    state.players[p] = { playerId: p, username: p, zones: createPlayerZones(), flags: { abilitiesUsed: {}, supporterPlayed: false } };
  }
  state.turn = { player: 'p1', number: 3, phase: 'main' };
  state.players.p1.zones.active.push(mon(1, 'Wash Rotom'));
  state.players.p2.zones.active.push(createCard({ instanceId: 2, name: 'Opp', type: 'Pokémon', hp: 70, stage: 'Basic', ownerId: 'p2' }));
  state.players.p1.zones.deck.push(
    trainer(21, 'Quick Ball', 'Item'),
    mon(11, 'Squirtle'),
    trainer(22, "Professor's Research", 'Supporter'),
    energy(12),
    trainer(23, 'Choice Belt', 'Tool'),
    mon(13, 'Wartortle'),
    energy(14),
    energy(15),
    mon(16, 'Blastoise')
  );
  state.players.p1.zones.hand.push(
    createCard({ instanceId: 30, name: "Bill's Analysis", type: 'Trainer', supertype: '', subtypes: ['Supporter'], trainerType: 'Supporter', text: BILLS_ANALYSIS, ownerId: 'p1' })
  );
  return state;
}

const ids = (cards) => cards.map((c) => c.instanceId).sort((a, b) => a - b);
const play = (state) =>
  applyCommand(state, { type: 'moveCard', payload: { instanceId: 30, from: 'hand', to: 'board' }, playerId: 'p1' }, rng);
const pick = (res, selection) =>
  applyCommand(
    res.state,
    { type: 'resolveChoice', payload: { choiceId: res.pendingChoice.choiceId, selection }, playerId: res.pendingChoice.player },
    rng
  );

test('parses to a look at the top 7 that takes up to 2 Trainer cards', () => {
  const { steps } = parseTrainerEffect(BILLS_ANALYSIS);
  assert.equal(steps.length, 1);
  assert.equal(steps[0].type, 'lookAtTop');
  assert.equal(steps[0].count, 7);
  assert.equal(steps[0].pick, 'Trainer');
  assert.equal(steps[0].takeUpTo, 2);
});

test('offers only the Trainer cards among the top 7, and 2 of them go to the hand', () => {
  const asked = play(board());
  assert.equal(asked.error, null);
  const offered = asked.pendingChoice.options.filter((o) => !o.disabled && o.selectable !== false);
  assert.deepEqual(ids(offered), [21, 22, 23]);
  assert.equal(asked.pendingChoice.max, 2);
  const done = pick(asked, [21, 22]);
  assert.equal(done.error, null);
  const p1 = done.state.players.p1.zones;
  assert.deepEqual(ids(p1.hand), [21, 22]);
  assert.equal(p1.deck.length, 7);
});
