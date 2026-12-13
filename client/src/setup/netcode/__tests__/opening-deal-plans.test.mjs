// The opening deal plays the same on both sides of the mat: each seat plans the engine's own setup
// batch (shared/engine/setup.mjs setupGame) as advisory-animations.js does, and every step of it,
// the opponent's included, runs through the FX queue with its full hold.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  advisoryAnimationPlan,
  deckShuffles,
  isOpeningDealBatch,
  supersededDeals,
} from '../advisory-animations.mjs';
import { createFxQueue } from '../mat-fx/fx-queue.mjs';
import { createGameState } from '../../../../../shared/engine/state.mjs';
import { createCard } from '../../../../../shared/engine/cards.mjs';
import { createRng } from '../../../../../shared/engine/rng.mjs';
import { setupGame } from '../../../../../shared/engine/setup.mjs';

const deck = (idBase) =>
  Array.from({ length: 60 }, (_, i) =>
    i < 12
      ? createCard({ instanceId: idBase + i + 1, name: 'Pikachu', supertype: 'Pokémon', stage: 'Basic' })
      : createCard({ instanceId: idBase + i + 1, name: 'Lightning Energy', supertype: 'Energy', type: 'Energy' })
  );

const openingDealEvents = (seed = 7) => {
  const state = createGameState({
    players: { p1: { username: 'A', zones: { deck: deck(0) } }, p2: { username: 'B', zones: { deck: deck(100) } } },
    seed,
  });
  const { events, error } = setupGame(state, { rng: createRng(seed), firstPlayerId: 'p1' });
  assert.equal(error, undefined);
  return events;
};

// advisory-animations.js queueEvent, for one seat: superseded deals skipped, shuffle sounds and the
// batch's opening-deal flag passed.
const planBatch = (events, seat) => {
  const skipped = supersededDeals(events);
  const sounds = deckShuffles(events);
  const openingDeal = isOpeningDealBatch(events);
  return events
    .filter((event) => !skipped.has(event))
    .flatMap((event) => [advisoryAnimationPlan(event, seat, undefined, { shuffleSound: sounds.get(event), openingDeal })].flat())
    .filter(Boolean);
};

const stepOf = (plan) => (plan.kind === 'fx' ? plan.effect : plan.kind);

test('opening deal: each seat plans the other side the same steps as its own', () => {
  const events = openingDealEvents();
  assert.ok(isOpeningDealBatch(events));
  for (const seat of ['p1', 'p2']) {
    const plans = planBatch(events, seat);
    const own = plans.filter((plan) => plan.user === 'self').map(stepOf);
    const theirs = plans.filter((plan) => plan.user === 'opp').map(stepOf);
    assert.deepEqual(own, ['shuffle', 'draw', 'prizes-set'], seat);
    assert.deepEqual(theirs, own, `${seat}: the opponent's deal mirrors your own`);
    for (const plan of plans) {
      assert.equal(plan.opening, true, `${seat} ${plan.user} ${stepOf(plan)}`);
      assert.equal(plan.blocking, true, `${seat} ${plan.user} ${stepOf(plan)}`);
    }
  }
});

test('opening deal: every step of both sides plays its full hold, the last Prize deal included', () => {
  // The holds advisory-animations.js runPlan returns: a shuffle flight, your draw scene, the
  // opponent's opening hand until it lands, a Prize deal of 6.
  const holdOf = (plan) => {
    if (plan.kind === 'shuffle') return 1500;
    if (plan.kind === 'draw') return plan.user === 'self' ? 1590 : plan.opening ? 1120 : 0;
    if (plan.effect === 'prizes-set') return 751;
    return 0;
  };
  for (const seat of ['p1', 'p2']) {
    const timers = [];
    const started = [];
    const queue = createFxQueue({
      run: holdOf,
      schedule: (fn, ms) => timers.push({ fn, ms }) - 1,
      onEvent: (event) => event.type === 'start' && started.push(event),
    });
    for (const plan of planBatch(openingDealEvents(), seat)) queue.push(plan);
    while (timers.length > 0) timers.shift().fn();
    assert.equal(started.length, 6, seat);
    for (const { plan, hold } of started) {
      assert.equal(hold, holdOf(plan), `${seat}: ${plan.user} ${stepOf(plan)} keeps its hold`);
    }
  }
});

test('opening deal: a deck shuffle or a draw outside it is not tagged', () => {
  const events = [
    { type: 'deckShuffled', playerId: 'p2' },
    { type: 'cardsDrawn', playerId: 'p2', cards: [{ instanceId: 9 }] },
  ];
  assert.equal(isOpeningDealBatch(events), false);
  for (const plan of planBatch(events, 'p1')) {
    assert.equal(plan.opening, undefined);
    assert.equal(plan.blocking, undefined);
  }
  assert.equal(isOpeningDealBatch(null), false);
});
