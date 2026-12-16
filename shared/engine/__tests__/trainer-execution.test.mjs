import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGameState, createPlayerZones } from '../state.mjs';
import { createCard } from '../cards.mjs';
import { createRng, withForcedCoin } from '../rng.mjs';
import { applyCommand } from '../reduce.mjs';
import { viewFor } from '../view.mjs';
import { hasCondition } from '../rules/special-conditions.mjs';
import { executeSteps } from '../effects/executor.mjs';

function setupGame() {
  const rng = createRng(12345);
  const state = createGameState({ gameId: 'trainer-test', seed: 12345, rulesEnabled: true });
  state.players.p1 = {
    playerId: 'p1',
    username: 'Alice',
    zones: createPlayerZones(),
    flags: { abilitiesUsed: {}, supporterPlayed: false },
  };
  state.players.p2 = {
    playerId: 'p2',
    username: 'Bob',
    zones: createPlayerZones(),
    flags: { abilitiesUsed: {}, supporterPlayed: false },
  };
  state.turn = { player: 'p1', number: 2, phase: 'main' };

  // Setup initial board
  const activeP1 = createCard({ instanceId: 1, name: 'Pikachu', hp: 70, types: ['Lightning'], supertype: 'Pokémon' });
  state.players.p1.zones.active.push(activeP1);

  const activeP2 = createCard({ instanceId: 2, name: 'Squirtle', hp: 60, types: ['Water'], supertype: 'Pokémon' });
  state.players.p2.zones.active.push(activeP2);

  return { state, rng };
}

test('Worked Example B: Ultra Ball end-to-end multi-step choice execution', () => {
  const { state, rng } = setupGame();

  // Give p1 Ultra Ball and hand fodder
  const ultraBall = createCard({
    instanceId: 7,
    name: 'Ultra Ball',
    supertype: 'Trainer',
    trainerType: 'Item',
    text: 'Discard 2 cards from your hand. If you do, search your deck for a Pokémon, reveal it, and put it into your hand. Then, shuffle your deck.',
  });
  const fodder1 = createCard({ instanceId: 15, name: 'Lightning Energy', type: 'Energy' });
  const fodder2 = createCard({ instanceId: 23, name: 'Potion', type: 'Trainer' });
  state.players.p1.zones.hand.push(ultraBall, fodder1, fodder2);

  // Deck has Pokemon to search for
  const targetPokemon = createCard({
    instanceId: 31,
    name: 'Raichu',
    hp: 120,
    types: ['Lightning'],
    supertype: 'Pokémon',
    stage: 'Stage 1',
  });
  const otherDeckCard = createCard({ instanceId: 40, name: 'Fire Energy', type: 'Energy' });
  state.players.p1.zones.deck.push(targetPokemon, otherDeckCard);

  // 1. Play Ultra Ball
  const step1 = applyCommand(state, {
    type: 'playTrainer',
    payload: { instanceId: 7 },
    playerId: 'p1',
  }, rng);

  assert.equal(step1.error, null);
  // Ultra Ball moved to board while resolving
  assert.equal(step1.state.players.p1.zones.hand.length, 2);
  assert.ok(step1.pendingChoice);
  assert.equal(step1.pendingChoice.player, 'p1');
  assert.equal(step1.pendingChoice.min, 2);
  assert.equal(step1.pendingChoice.max, 2);
  assert.equal(step1.pendingChoice.options.length, 2);
  assert.deepEqual(step1.pendingChoice.options.map((o) => o.instanceId).sort(), [15, 23]);

  // Worked Example B Step 3: B receives choice too but cannot execute commands
  const p2Attempt = applyCommand(step1.state, {
    type: 'pass',
    payload: {},
    playerId: 'p2',
  }, rng);
  assert.equal(p2Attempt.error, 'waiting_for_choice');

  // Worked Example B Step 4: A resolves discard choice [15, 23]
  const step2 = applyCommand(step1.state, {
    type: 'resolveChoice',
    payload: { choiceId: step1.pendingChoice.choiceId, selection: [15, 23] },
    playerId: 'p1',
  }, rng);

  assert.equal(step2.error, null);
  // 15 and 23 are now in discard
  const discardIds = step2.state.players.p1.zones.discard.map((c) => c.instanceId);
  assert.ok(discardIds.includes(15));
  assert.ok(discardIds.includes(23));

  // Worked Example B Step 5: Deck search choice point
  assert.ok(step2.pendingChoice);
  assert.equal(step2.pendingChoice.player, 'p1');
  // Options filtered to Pokemon only (card 31 Raichu, NOT card 40 Fire Energy)
  assert.equal(step2.pendingChoice.options.length, 1);
  assert.equal(step2.pendingChoice.options[0].instanceId, 31);
  assert.equal(step2.pendingChoice.options[0].name, 'Raichu');

  // Opponent view does NOT leak deck contents
  const oppView = viewFor(step2.state, 'p2');
  assert.equal(oppView.pendingChoice.options, undefined);
  assert.equal(oppView.pendingChoice.optionsCount, 1);

  // Worked Example B Step 6: A resolves deck search, picking card 31
  const step3 = applyCommand(step2.state, {
    type: 'resolveChoice',
    payload: { choiceId: step2.pendingChoice.choiceId, selection: [31] },
    playerId: 'p1',
  }, rng);

  assert.equal(step3.error, null);
  // Raichu is now in p1's hand
  const handIds = step3.state.players.p1.zones.hand.map((c) => c.instanceId);
  assert.ok(handIds.includes(31));

  // Events: cardsRevealed and deckShuffled
  const revealEvt = step3.events.find((e) => e.type === 'cardsRevealed');
  assert.ok(revealEvt);
  assert.equal(revealEvt.cards[0].instanceId, 31);

  const shuffleEvt = step3.events.find((e) => e.type === 'deckShuffled');
  assert.ok(shuffleEvt);

  // Worked Example B Step 8: pendingChoice cleared, Ultra Ball in discard
  assert.equal(step3.pendingChoice, null);
  const finalDiscardIds = step3.state.players.p1.zones.discard.map((c) => c.instanceId);
  assert.ok(finalDiscardIds.includes(7), 'Ultra Ball must be moved to discard on completion');
});

test('trainer: playing Ultra Ball with insufficient hand cards is rejected before playing', () => {
  const { state, rng } = setupGame();
  const ultraBall = createCard({
    instanceId: 7,
    name: 'Ultra Ball',
    supertype: 'Trainer',
    text: 'Discard 2 cards from your hand. If you do, search your deck for a Pokémon.',
  });
  // Only 1 other card in hand
  state.players.p1.zones.hand.push(ultraBall, createCard({ instanceId: 8, name: 'Fodder' }));

  const res = applyCommand(state, {
    type: 'playTrainer',
    payload: { instanceId: 7 },
    playerId: 'p1',
  }, rng);

  assert.equal(res.error, 'Not enough cards in hand to pay discard cost.');
  assert.equal(state.players.p1.zones.hand.length, 2);
});

test('trainer: Supporter once-per-turn limit strictly enforced', () => {
  const { state, rng } = setupGame();
  const nemona1 = createCard({
    instanceId: 50,
    name: 'Nemona',
    supertype: 'Trainer',
    subtypes: ['Supporter'],
    text: 'Draw 3 cards.',
  });
  const nemona2 = createCard({
    instanceId: 51,
    name: 'Nemona',
    supertype: 'Trainer',
    subtypes: ['Supporter'],
    text: 'Draw 3 cards.',
  });
  state.players.p1.zones.hand.push(nemona1, nemona2);
  state.players.p1.zones.deck.push(
    createCard({ instanceId: 60 }),
    createCard({ instanceId: 61 }),
    createCard({ instanceId: 62 })
  );

  const res1 = applyCommand(state, {
    type: 'playTrainer',
    payload: { instanceId: 50 },
    playerId: 'p1',
  }, rng);

  assert.equal(res1.error, null);
  assert.equal(res1.state.players.p1.flags.supporterPlayed, true);

  // Attempting second Supporter
  const res2 = applyCommand(res1.state, {
    type: 'playTrainer',
    payload: { instanceId: 51 },
    playerId: 'p1',
  }, rng);

  assert.equal(res2.error, 'Supporter already played this turn.');
});

test('trainer: Switch swaps Active and Benched Pokémon preserving attachments', () => {
  const { state, rng } = setupGame();
  const benched = createCard({ instanceId: 10, name: 'Raichu', hp: 120, supertype: 'Pokémon' });
  state.players.p1.zones.bench.push(benched);

  // Attach energy to active
  const energy = createCard({ instanceId: 11, name: 'Lightning Energy', type: 'Energy', attachedTo: 1 });
  state.players.p1.zones.active.push(energy);

  const switchCard = createCard({
    instanceId: 20,
    name: 'Switch',
    supertype: 'Trainer',
    text: 'Switch your Active Pokémon with 1 of your Benched Pokémon.',
  });
  state.players.p1.zones.hand.push(switchCard);

  const res = applyCommand(state, {
    type: 'playTrainer',
    payload: { instanceId: 20 },
    playerId: 'p1',
  }, rng);

  assert.equal(res.error, null);
  assert.equal(res.pendingChoice, null); // Only 1 benched Pokemon -> auto switched
  const newActive = res.state.players.p1.zones.active.find((c) => !c.attachedTo);
  const newBench = res.state.players.p1.zones.bench.find((c) => !c.attachedTo);
  assert.equal(newActive.instanceId, 10);
  assert.equal(newBench.instanceId, 1);

  // Energy still attached to Pikachu (now on bench)
  const benchAttached = res.state.players.p1.zones.bench.find((c) => c.attachedTo === 1);
  assert.ok(benchAttached);
  assert.equal(benchAttached.instanceId, 11);
});

test('trainer: Potion heals 30 damage from damaged Pokémon', () => {
  const { state, rng } = setupGame();
  state.players.p1.zones.active[0].damage = 50;

  const potion = createCard({
    instanceId: 30,
    name: 'Potion',
    supertype: 'Trainer',
    text: 'Heal 30 damage from 1 of your Pokémon.',
  });
  state.players.p1.zones.hand.push(potion);

  const res = applyCommand(state, {
    type: 'playTrainer',
    payload: { instanceId: 30 },
    playerId: 'p1',
  }, rng);

  assert.equal(res.error, null);
  assert.equal(res.state.players.p1.zones.active[0].damage, 20);
});

test('trainer: Iono puts hands on bottom of deck and draws cards equal to remaining prize cards for both players', () => {
  const { state, rng } = setupGame();

  // Setup prizes
  for (let i = 0; i < 4; i++) {
    state.players.p1.zones.prizes.push(createCard({ instanceId: 100 + i, name: `Prize P1 ${i}` }));
  }
  for (let i = 0; i < 3; i++) {
    state.players.p2.zones.prizes.push(createCard({ instanceId: 200 + i, name: `Prize P2 ${i}` }));
  }

  // Setup decks
  for (let i = 0; i < 10; i++) {
    state.players.p1.zones.deck.push(createCard({ instanceId: 300 + i, name: `Deck P1 ${i}` }));
    state.players.p2.zones.deck.push(createCard({ instanceId: 400 + i, name: `Deck P2 ${i}` }));
  }

  const iono = createCard({
    instanceId: 50,
    name: 'Iono',
    supertype: 'Trainer',
    trainerType: 'Supporter',
    text: 'Each player shuffles their hand and puts it on the bottom of their deck. If either player put any cards on the bottom of their deck in this way, each player draws a card for each of their remaining Prize cards.',
  });
  const fodderP1 = createCard({ instanceId: 51, name: 'Fodder P1' });
  state.players.p1.zones.hand.push(iono, fodderP1);

  const fodderP2_1 = createCard({ instanceId: 61, name: 'Fodder P2 1' });
  const fodderP2_2 = createCard({ instanceId: 62, name: 'Fodder P2 2' });
  state.players.p2.zones.hand.push(fodderP2_1, fodderP2_2);

  const res = applyCommand(state, {
    type: 'playTrainer',
    payload: { instanceId: 50 },
    playerId: 'p1',
  }, rng);

  assert.equal(res.error, null);
  // P1 had 4 prizes -> draws 4 cards
  assert.equal(res.state.players.p1.zones.hand.length, 4);
  // P2 had 3 prizes -> draws 3 cards
  assert.equal(res.state.players.p2.zones.hand.length, 3);
  // P1 hand card (fodderP1) was put at the bottom of P1's deck
  const p1Deck = res.state.players.p1.zones.deck;
  assert.equal(p1Deck[p1Deck.length - 1].instanceId, 51);
});

test('trainer: Iono played as the last card in hand does not draw for the player whose hand is empty', () => {
  const { state, rng } = setupGame();

  for (let i = 0; i < 4; i++) {
    state.players.p1.zones.prizes.push(createCard({ instanceId: 100 + i, name: `Prize P1 ${i}` }));
  }
  for (let i = 0; i < 3; i++) {
    state.players.p2.zones.prizes.push(createCard({ instanceId: 200 + i, name: `Prize P2 ${i}` }));
  }
  for (let i = 0; i < 10; i++) {
    state.players.p1.zones.deck.push(createCard({ instanceId: 300 + i, name: `Deck P1 ${i}` }));
    state.players.p2.zones.deck.push(createCard({ instanceId: 400 + i, name: `Deck P2 ${i}` }));
  }

  const iono = createCard({
    instanceId: 50,
    name: 'Iono',
    supertype: 'Trainer',
    trainerType: 'Supporter',
    text: 'Each player shuffles their hand and puts it on the bottom of their deck. If either player put any cards on the bottom of their deck in this way, each player draws a card for each of their remaining Prize cards.',
  });
  // P1 hand only contains Iono (Iono is the last card played)
  state.players.p1.zones.hand.push(iono);

  // P2 has cards in hand
  state.players.p2.zones.hand.push(createCard({ instanceId: 61, name: 'Fodder P2' }));

  const res = applyCommand(state, {
    type: 'playTrainer',
    payload: { instanceId: 50 },
    playerId: 'p1',
  }, rng);

  assert.equal(res.error, null);
  // P1 played Iono as last card and hand was empty -> does NOT draw for them
  assert.equal(res.state.players.p1.zones.hand.length, 0);
  // P2 put cards on bottom -> draws 3 cards (equal to P2's remaining prizes)
  assert.equal(res.state.players.p2.zones.hand.length, 3);
});

test('trainer: Iono played when both players have empty hands draws 0 cards for both', () => {
  const { state, rng } = setupGame();

  for (let i = 0; i < 6; i++) {
    state.players.p1.zones.prizes.push(createCard({ instanceId: 100 + i, name: `Prize P1 ${i}` }));
    state.players.p2.zones.prizes.push(createCard({ instanceId: 200 + i, name: `Prize P2 ${i}` }));
  }
  for (let i = 0; i < 10; i++) {
    state.players.p1.zones.deck.push(createCard({ instanceId: 300 + i, name: `Deck P1 ${i}` }));
    state.players.p2.zones.deck.push(createCard({ instanceId: 400 + i, name: `Deck P2 ${i}` }));
  }

  const iono = createCard({
    instanceId: 50,
    name: 'Iono',
    supertype: 'Trainer',
    trainerType: 'Supporter',
    text: 'Each player shuffles their hand and puts it on the bottom of their deck. If either player put any cards on the bottom of their deck in this way, each player draws a card for each of their remaining Prize cards.',
  });
  state.players.p1.zones.hand.push(iono);
  // P2 has 0 cards in hand

  const res = applyCommand(state, {
    type: 'playTrainer',
    payload: { instanceId: 50 },
    playerId: 'p1',
  }, rng);

  assert.equal(res.error, null);
  // Neither player had cards to put on bottom -> 0 cards drawn
  assert.equal(res.state.players.p1.zones.hand.length, 0);
  assert.equal(res.state.players.p2.zones.hand.length, 0);
});

// The live client plays an Item/Supporter as a hand -> 'board' moveCard, never as
// playTrainer. These cover applyCommand promoting that move so the effect actually runs.
function moveToBoard(state, instanceId, rng, playerId = 'p1') {
  return applyCommand(state, {
    type: 'moveCard',
    payload: { instanceId, from: 'hand', to: 'board' },
    playerId,
  }, rng);
}

test('trainer drop: hand -> board moveCard runs Potion effect and discards it', () => {
  const { state, rng } = setupGame();
  state.players.p1.zones.active[0].damage = 50;
  state.players.p1.zones.hand.push(createCard({
    instanceId: 30, name: 'Potion', type: 'Trainer', text: 'Heal 30 damage from 1 of your Pokémon.',
  }));

  const res = moveToBoard(state, 30, rng);

  assert.equal(res.error, null);
  assert.equal(res.state.players.p1.zones.active[0].damage, 20);
  assert.equal(res.state.players.p1.zones.board.length, 0);
  assert.deepEqual(res.state.players.p1.zones.discard.map((c) => c.instanceId), [30]);
});

test('trainer drop: Ultra Ball via moveCard opens a choice and resumes through resolveChoice', () => {
  const { state, rng } = setupGame();
  state.players.p1.zones.hand.push(
    createCard({
      instanceId: 7, name: 'Ultra Ball', type: 'Trainer',
      text: 'Discard 2 cards from your hand. If you do, search your deck for a Pokémon, reveal it, and put it into your hand. Then, shuffle your deck.',
    }),
    createCard({ instanceId: 15, name: 'Lightning Energy', type: 'Energy' }),
    createCard({ instanceId: 23, name: 'Potion', type: 'Trainer' }),
  );
  state.players.p1.zones.deck.push(
    createCard({ instanceId: 31, name: 'Raichu', hp: 120, supertype: 'Pokémon' }),
    createCard({ instanceId: 40, name: 'Fire Energy', type: 'Energy' }),
  );

  const played = moveToBoard(state, 7, rng);
  assert.equal(played.error, null);
  assert.ok(played.pendingChoice, 'dropping Ultra Ball must ask for the discard cost');
  assert.deepEqual(played.pendingChoice.options.map((o) => o.instanceId).sort(), [15, 23]);
  assert.equal(viewFor(played.state, 'p1').pendingChoice.options.length, 2);

  const discarded = applyCommand(played.state, {
    type: 'resolveChoice',
    payload: { choiceId: played.pendingChoice.choiceId, selection: [15, 23] },
    playerId: 'p1',
  }, rng);
  assert.equal(discarded.error, null);
  assert.deepEqual(discarded.pendingChoice.options.map((o) => o.instanceId), [31]);
  assert.equal(viewFor(discarded.state, 'p2').pendingChoice.options, undefined);

  const searched = applyCommand(discarded.state, {
    type: 'resolveChoice',
    payload: { choiceId: discarded.pendingChoice.choiceId, selection: [31] },
    playerId: 'p1',
  }, rng);
  assert.equal(searched.error, null);
  assert.equal(searched.pendingChoice, null);
  assert.deepEqual(searched.state.players.p1.zones.hand.map((c) => c.instanceId), [31]);
  assert.ok(searched.state.players.p1.zones.discard.some((c) => c.instanceId === 7));
});

test('trainer drop: second Supporter via moveCard is rejected by the Supporter rule', () => {
  const { state, rng } = setupGame();
  state.players.p1.flags.supporterPlayed = true;
  state.players.p1.zones.hand.push(createCard({
    instanceId: 50, name: 'Hop', type: 'Trainer', trainerType: 'Supporter', text: 'Draw 3 cards.',
  }));

  const res = moveToBoard(state, 50, rng);

  assert.equal(res.error, 'Supporter already played this turn.');
  assert.deepEqual(res.state.players.p1.zones.hand.map((c) => c.instanceId), [50]);
});

test('trainer drop: a Trainer without synced effect text is rejected, not played blind', () => {
  const { state, rng } = setupGame();
  state.players.p1.zones.hand.push(createCard({ instanceId: 60, name: 'Potion', type: 'Trainer' }));

  const res = moveToBoard(state, 60, rng);

  assert.equal(res.error, 'card_data_pending');
  assert.deepEqual(res.state.players.p1.zones.hand.map((c) => c.instanceId), [60]);
  assert.equal(res.state.players.p1.zones.board.length, 0);
});

test('trainer drop: stays a plain move when promotion does not apply', () => {
  const cases = [
    ['rules mode off', { name: 'Potion', type: 'Trainer', text: 'Heal 30 damage from 1 of your Pokémon.' }, false],
    ['Pokémon', { name: 'Pichu', supertype: 'Pokémon', text: 'Draw 3 cards.' }, true],
  ];
  for (const [label, props, rulesEnabled] of cases) {
    const { state, rng } = setupGame();
    state.rulesEnabled = rulesEnabled;
    state.players.p1.zones.hand.push(createCard({ instanceId: 60, ...props }));

    const res = moveToBoard(state, 60, rng);

    assert.equal(res.error, null, label);
    assert.deepEqual(res.state.players.p1.zones.board.map((c) => c.instanceId), [60], label);
    assert.equal(res.state.players.p1.zones.discard.length, 0, label);
  }
});

test('trainer drop: cardStats supplies effect text so a loaded deck card runs its effect', () => {
  const { state, rng } = setupGame();
  state.players.p1.zones.active[0].damage = 50;
  state.players.p1.zones.hand.push(createCard({ instanceId: 30, syncInstance: 4, name: 'Potion', type: 'Trainer' }));

  const synced = applyCommand(state, {
    type: 'cardStats',
    payload: { stats: [{ syncInstance: 4, text: 'Heal 30 damage from 1 of your Pokémon.', trainerType: 'Item', subtypes: [] }] },
    playerId: 'p1',
  }, rng);
  assert.equal(synced.error, null);
  assert.equal(synced.state.players.p1.zones.hand[0].trainerType, 'Item');

  const res = moveToBoard(synced.state, 30, rng);

  assert.equal(res.state.players.p1.zones.active[0].damage, 20);
});

test('trainer drop: a TCGdex Supporter (trainerType only) sets supporterPlayed', () => {
  const { state, rng } = setupGame();
  state.players.p1.zones.deck.push(createCard({ instanceId: 70, name: 'Grass Energy', type: 'Energy' }));
  state.players.p1.zones.hand.push(createCard({
    instanceId: 51, name: 'Hop', type: 'Trainer', trainerType: 'Supporter', text: 'Draw 1 card.',
  }));

  const res = moveToBoard(state, 51, rng);

  assert.equal(res.error, null);
  assert.equal(res.state.players.p1.flags.supporterPlayed, true);
  assert.equal(
    res.state.players.p1.flags.lastSupporterName,
    'Hop',
    'the server records the Supporter name the client Stadium condition reads'
  );
});

test('trainer cost: Ultra Ball with fewer than 2 cards in hand is rejected, not soft-locked', () => {
  const { state, rng } = setupGame();
  const ultraBall = createCard({
    instanceId: 7,
    name: 'Ultra Ball',
    supertype: 'Trainer',
    trainerType: 'Item',
    text: 'Discard 2 cards from your hand. If you do, search your deck for a Pokémon, reveal it, and put it into your hand. Then, shuffle your deck.',
  });
  const only = createCard({ instanceId: 15, name: 'Lightning Energy', type: 'Energy' });
  state.players.p1.zones.hand.push(ultraBall, only);
  state.players.p1.zones.deck.push(
    createCard({ instanceId: 31, name: 'Raichu', hp: 120, supertype: 'Pokémon', stage: 'Stage 1' })
  );

  const res = applyCommand(state, {
    type: 'playTrainer',
    payload: { instanceId: 7 },
    playerId: 'p1',
  }, rng);

  assert.equal(res.error, 'Not enough cards in hand to pay discard cost.');
  assert.equal(res.pendingChoice, null);
  assert.ok(res.state.players.p1.zones.hand.some((c) => c.instanceId === 7), 'Ultra Ball stays in hand');

  // The match is not wedged: the next command is processed normally.
  const pass = applyCommand(res.state, { type: 'pass', payload: {}, playerId: 'p1' }, rng);
  assert.notEqual(pass.error, 'waiting_for_choice');
});

test('executor: an unpayable exact-count discardCost aborts instead of opening an unsatisfiable choice', () => {
  const { state, rng } = setupGame();
  state.players.p1.zones.hand.push(createCard({ instanceId: 15, name: 'Only Card', type: 'Trainer' }));
  state.players.p1.zones.deck.push(createCard({ instanceId: 31, name: 'Deck Card', type: 'Trainer' }));

  const result = executeSteps(state, {
    steps: [{ type: 'discardCost', count: 2 }, { type: 'draw', count: 2 }],
    effectType: 'trainer',
    sourceCard: createCard({ instanceId: 99, name: 'Source', supertype: 'Trainer' }),
    playerId: 'p1',
    activeRng: rng,
    events: [],
  });

  assert.equal(result.pendingChoice, null, 'must not open a min=2 choice over 1 card');
  assert.equal(result.completed, true);
  assert.equal(state.players.p1.zones.hand.length, 1, 'no card discarded');
  assert.equal(state.players.p1.zones.deck.length, 1, 'the follow-up draw did not resolve');
});

test('trainer effect: Dark Bell confuses both Active non-{D} Pokémon', () => {
  const { state, rng } = setupGame();
  state.players.p1.zones.hand.push(createCard({
    instanceId: 80,
    name: 'Dark Bell',
    supertype: 'Trainer',
    trainerType: 'Item',
    text: 'Both Active non-{D} Pokémon are now Confused.',
  }));

  const res = applyCommand(state, {
    type: 'playTrainer',
    payload: { instanceId: 80 },
    playerId: 'p1',
  }, rng);

  assert.equal(res.error, null);
  assert.ok(hasCondition(res.state.players.p1.zones.active[0], 'Confused'), 'own Active confused');
  assert.ok(hasCondition(res.state.players.p2.zones.active[0], 'Confused'), "opponent's Active confused");
});

test('trainer effect: Dark Bell skips a {D} Active', () => {
  const { state, rng } = setupGame();
  state.players.p2.zones.active[0].types = ['Darkness'];
  state.players.p1.zones.hand.push(createCard({
    instanceId: 81,
    name: 'Dark Bell',
    supertype: 'Trainer',
    trainerType: 'Item',
    text: 'Both Active non-{D} Pokémon are now Confused.',
  }));

  const res = applyCommand(state, {
    type: 'playTrainer',
    payload: { instanceId: 81 },
    playerId: 'p1',
  }, rng);

  assert.equal(res.error, null);
  assert.ok(hasCondition(res.state.players.p1.zones.active[0], 'Confused'), 'own Active confused');
  assert.ok(!hasCondition(res.state.players.p2.zones.active[0], 'Confused'), '{D} Active skipped');
});

// An evolved Pokémon is its Basic (the root) with the Evolution attached on top; type and name
// checks read the top card, so a {D} Greninja ex over a {W} Froakie is a {D} Pokémon.
function playDarkBellOverEvolution({ basicTypes, evolutionTypes }) {
  const { state, rng } = setupGame();
  const basic = state.players.p2.zones.active[0];
  basic.name = 'Froakie';
  basic.types = basicTypes;
  state.players.p2.zones.active.push(createCard({
    instanceId: 3,
    name: 'Greninja ex',
    hp: 250,
    stage: 'Stage 1',
    evolvesFrom: 'Froakie',
    supertype: 'Pokémon',
    type: 'Pokémon',
    types: evolutionTypes,
    attachedTo: basic.instanceId,
  }));
  state.players.p1.zones.hand.push(createCard({
    instanceId: 82,
    name: 'Dark Bell',
    supertype: 'Trainer',
    trainerType: 'Item',
    text: 'Both Active non-{D} Pokémon are now Confused.',
  }));

  const res = applyCommand(state, {
    type: 'playTrainer',
    payload: { instanceId: 82 },
    playerId: 'p1',
  }, rng);

  assert.equal(res.error, null);
  return res.state.players.p2.zones.active.find((c) => c.instanceId === basic.instanceId);
}

test('trainer effect: Dark Bell skips an Active whose top Evolution is {D} over a non-{D} Basic', () => {
  const stack = playDarkBellOverEvolution({ basicTypes: ['Water'], evolutionTypes: ['Darkness'] });
  assert.ok(!hasCondition(stack, 'Confused'), 'the {D} Evolution is the Active Pokémon');
});

test('trainer effect: Dark Bell confuses an Active whose top Evolution is non-{D} over a {D} Basic', () => {
  const stack = playDarkBellOverEvolution({ basicTypes: ['Darkness'], evolutionTypes: ['Water'] });
  assert.ok(hasCondition(stack, 'Confused'), 'the non-{D} Evolution is the Active Pokémon');
});

// Fuchsia City Gym: "1 of your Pokémon in play with Koga in its name" — the name a Pokémon has
// in play is its top Evolution's.
function shuffleKogaPokemon({ basicName, evolutionName }) {
  const { state, rng } = setupGame();
  const basic = state.players.p1.zones.active[0];
  basic.name = basicName;
  state.players.p1.zones.active.push(createCard({
    instanceId: 4,
    name: evolutionName,
    hp: 100,
    stage: 'Stage 1',
    evolvesFrom: basicName,
    supertype: 'Pokémon',
    type: 'Pokémon',
    attachedTo: basic.instanceId,
  }));
  const events = [];
  executeSteps(state, {
    steps: [{ type: 'shuffleOwnPokemon', nameFilter: 'koga' }],
    effectType: 'stadium',
    sourceCard: createCard({ instanceId: 99, name: 'Fuchsia City Gym', supertype: 'Trainer' }),
    playerId: 'p1',
    activeRng: rng,
    events,
  });
  return { zones: state.players.p1.zones, events };
}

test('Fuchsia City Gym: shuffles a Koga Evolution in play together with its Basic', () => {
  const { zones } = shuffleKogaPokemon({ basicName: 'Weedle', evolutionName: "Koga's Beedrill" });
  assert.equal(zones.active.length, 0);
  assert.equal(zones.deck.length, 2, 'Basic and Evolution both went back to the deck');
});

test('Fuchsia City Gym: skips a Koga Basic whose top Evolution has no Koga in its name', () => {
  const { zones, events } = shuffleKogaPokemon({ basicName: "Koga's Koffing", evolutionName: 'Weezing' });
  assert.equal(zones.active.length, 2);
  assert.ok(events.some((e) => e.type === 'effectStepSkipped' && e.reason === 'no_matching_pokemon'));
});

// ── coin-conditional turn ends (I155) ───────────────────────────────────

const TICKLING_MACHINE =
  'Flip a coin. If heads, your opponent sets aside all the cards in his or her hand face down. Nobody may look at those cards. At the end of your opponent\u2019s next turn, your opponent puts those cards back into his or her hand. If tails, your turn ends immediately (you can\u2019t attack this turn).';
const MINION =
  'Flip 2 coins. If both of them are heads, choose 1 of your opponent\u2019s Benched Pok\u00e9mon and return it and all cards attached to it to his or her hand. If 1 or both of them are tails, your turn ends immediately (you can\u2019t attack this turn).';

test('I155: Tickling Machine tails ends the turn', () => {
  const { state, rng } = setupGame();
  state.players.p1.zones.hand.push(createCard({
    instanceId: 80,
    name: 'Tickling Machine',
    supertype: 'Trainer',
    trainerType: 'Item',
    text: TICKLING_MACHINE,
  }));
  state.players.p2.zones.deck.push(createCard({ instanceId: 90, name: 'Draw' }));

  const res = applyCommand(
    state,
    { type: 'playTrainer', payload: { instanceId: 80 }, playerId: 'p1' },
    withForcedCoin(rng, 'tails')
  );
  assert.equal(res.error, null);
  assert.equal(res.state.turn.player, 'p2', 'tails ends the turn');
});

test('I155: Minion of Team Rocket returns a Benched Pokémon on both heads, turn continues', () => {
  const { state, rng } = setupGame();
  state.players.p1.zones.hand.push(createCard({
    instanceId: 80,
    name: 'Minion of Team Rocket',
    supertype: 'Trainer',
    trainerType: 'Item',
    text: MINION,
  }));
  const benched = createCard({ instanceId: 91, name: 'Zubat', hp: 50, supertype: 'Pokémon' });
  const energy = createCard({ instanceId: 92, name: 'Psychic Energy', type: 'Energy', attachedTo: 91 });
  state.players.p2.zones.bench.push(benched, energy);

  const res = applyCommand(
    state,
    { type: 'playTrainer', payload: { instanceId: 80 }, playerId: 'p1' },
    withForcedCoin(rng, 'heads')
  );
  assert.equal(res.error, null);
  assert.equal(res.state.turn.player, 'p1', 'both heads keeps the turn');
  assert.equal(res.state.players.p2.zones.bench.length, 0);
  const handIds = res.state.players.p2.zones.hand.map((c) => c.instanceId);
  assert.ok(handIds.includes(91) && handIds.includes(92), 'Pokémon and attached card return to hand');
});

test('I155: Minion of Team Rocket tails ends the turn and leaves the Bench alone', () => {
  const { state, rng } = setupGame();
  state.players.p1.zones.hand.push(createCard({
    instanceId: 80,
    name: 'Minion of Team Rocket',
    supertype: 'Trainer',
    trainerType: 'Item',
    text: MINION,
  }));
  state.players.p2.zones.bench.push(createCard({ instanceId: 91, name: 'Zubat', hp: 50, supertype: 'Pokémon' }));
  state.players.p2.zones.deck.push(createCard({ instanceId: 90, name: 'Draw' }));

  const res = applyCommand(
    state,
    { type: 'playTrainer', payload: { instanceId: 80 }, playerId: 'p1' },
    withForcedCoin(rng, 'tails')
  );
  assert.equal(res.error, null);
  assert.equal(res.state.turn.player, 'p2', 'tails ends the turn');
  assert.equal(res.state.players.p2.zones.bench.length, 1, 'no return on tails');
});

// ── Audit S&M compound clauses (S6) ─────────────────────────────────────────

test('Max Potion: heals all damage and discards the healed Pokémon Energy', () => {
  const { state, rng } = setupGame();
  const active = state.players.p1.zones.active[0];
  active.damage = 60;
  const e1 = createCard({ instanceId: 40, name: 'Fire Energy', type: 'Energy', attachedTo: active.instanceId });
  const e2 = createCard({ instanceId: 41, name: 'Water Energy', type: 'Energy', attachedTo: active.instanceId });
  state.players.p1.zones.active.push(e1, e2);
  const potion = createCard({
    instanceId: 50,
    name: 'Max Potion',
    supertype: 'Trainer',
    trainerType: 'Item',
    text: 'Heal all damage from 1 of your Pokémon. If you do, discard all Energy from that Pokémon.',
  });
  state.players.p1.zones.hand.push(potion);

  const res = applyCommand(
    state,
    { type: 'playTrainer', payload: { instanceId: 50 }, playerId: 'p1' },
    rng
  );

  assert.equal(res.error, null);
  assert.equal(res.state.players.p1.zones.active.find((c) => c.instanceId === 1).damage, 0);
  const discardIds = res.state.players.p1.zones.discard.map((c) => c.instanceId);
  assert.ok(discardIds.includes(40) && discardIds.includes(41), 'both Energy discarded');
});

test('Faba: a Tool/Special Energy goes to the Lost Zone, not the discard pile', () => {
  const { state, rng } = setupGame();
  const defender = state.players.p2.zones.active[0];
  const tool = createCard({
    instanceId: 60,
    name: 'Choice Band',
    supertype: 'Trainer',
    trainerType: 'Tool',
    attachedTo: defender.instanceId,
  });
  const special = createCard({
    instanceId: 61,
    name: 'Double Turbo Energy',
    supertype: 'Energy',
    subtypes: ['Special'],
    attachedTo: defender.instanceId,
  });
  state.players.p2.zones.active.push(tool, special);
  const faba = createCard({
    instanceId: 62,
    name: 'Faba',
    supertype: 'Trainer',
    trainerType: 'Supporter',
    text: "Choose a Pokémon Tool or Special Energy card attached to 1 of your opponent's Pokémon, or any Stadium card in play, and put it in the Lost Zone.",
  });
  state.players.p1.zones.hand.push(faba);

  const res1 = applyCommand(
    state,
    { type: 'playTrainer', payload: { instanceId: 62 }, playerId: 'p1' },
    rng
  );
  assert.equal(res1.error, null);
  assert.ok(res1.pendingChoice, 'Faba asks what to send');
  // The opponent's Pokémon is picked on the mat (its Energy is a small token), then the card on it.
  assert.deepEqual(res1.pendingChoice.options.map((o) => o.instanceId), [defender.instanceId]);
  const pick = (res, selection) =>
    applyCommand(
      res.state,
      { type: 'resolveChoice', payload: { choiceId: res.pendingChoice.choiceId, selection }, playerId: 'p1' },
      rng
    );
  const res2 = pick(res1, [defender.instanceId]);
  assert.equal(res2.error, null);
  assert.deepEqual(res2.pendingChoice.options.map((o) => o.instanceId).sort(), [60, 61]);
  const res3 = pick(res2, [61]);
  assert.equal(res3.error, null);
  assert.ok(res3.state.players.p2.zones.lostZone.some((c) => c.instanceId === 61));
  assert.ok(!res3.state.players.p2.zones.discard.some((c) => c.instanceId === 61));
  assert.ok(res3.state.players.p2.zones.active.some((c) => c.instanceId === 60), 'the Tool stays');
});

// Faba, Lost Thunder 208 (out/pkmn-trainer-cards.json)
test('Faba: the card prompt names the evolved Pokémon, not the Basic under it', () => {
  const { state, rng } = setupGame();
  const defender = state.players.p2.zones.active[0];
  state.players.p2.zones.active.push(
    createCard({ instanceId: 59, name: 'Evolved Defender', supertype: 'Pokémon', stage: 'Stage 1', hp: 120, attachedTo: defender.instanceId }),
    createCard({ instanceId: 60, name: 'Choice Band', supertype: 'Trainer', trainerType: 'Tool', attachedTo: defender.instanceId }),
    createCard({ instanceId: 61, name: 'Double Turbo Energy', supertype: 'Energy', subtypes: ['Special'], attachedTo: defender.instanceId })
  );
  state.players.p1.zones.hand.push(
    createCard({
      instanceId: 62,
      name: 'Faba',
      supertype: 'Trainer',
      trainerType: 'Supporter',
      text: "Choose a Pokémon Tool or Special Energy card attached to 1 of your opponent's Pokémon, or any Stadium card in play, and put it in the Lost Zone.",
    })
  );

  const played = applyCommand(state, { type: 'playTrainer', payload: { instanceId: 62 }, playerId: 'p1' }, rng);
  const picked = applyCommand(
    played.state,
    { type: 'resolveChoice', payload: { choiceId: played.pendingChoice.choiceId, selection: [defender.instanceId] }, playerId: 'p1' },
    rng
  );

  assert.equal(picked.error, null);
  assert.match(picked.pendingChoice.prompt, / on Evolved Defender /);
});

test('Faba: a Pokémon with one Special Energy sends it without a second pick', () => {
  const { state, rng } = setupGame();
  const defender = state.players.p2.zones.active[0];
  state.players.p2.zones.active.push(
    createCard({ instanceId: 63, name: 'Double Turbo Energy', supertype: 'Energy', subtypes: ['Special'], attachedTo: defender.instanceId })
  );
  state.players.p1.zones.hand.push(
    createCard({
      instanceId: 64,
      name: 'Faba',
      supertype: 'Trainer',
      trainerType: 'Supporter',
      text: "Choose a Pokémon Tool or Special Energy card attached to 1 of your opponent's Pokémon, or any Stadium card in play, and put it in the Lost Zone.",
    })
  );
  const res1 = applyCommand(state, { type: 'playTrainer', payload: { instanceId: 64 }, playerId: 'p1' }, rng);
  const res2 = applyCommand(
    res1.state,
    { type: 'resolveChoice', payload: { choiceId: res1.pendingChoice.choiceId, selection: [defender.instanceId] }, playerId: 'p1' },
    rng
  );
  assert.equal(res2.error, null);
  assert.equal(res2.pendingChoice, null);
  assert.ok(res2.state.players.p2.zones.lostZone.some((c) => c.instanceId === 63));
});

test('Peeking Red Card: whole hand shuffled then draw that many', () => {
  const { state, rng } = setupGame();
  const h1 = createCard({ instanceId: 70, name: 'Potion', type: 'Trainer' });
  const h2 = createCard({ instanceId: 71, name: 'Fire Energy', type: 'Energy' });
  const h3 = createCard({ instanceId: 72, name: 'Water Energy', type: 'Energy' });
  state.players.p2.zones.hand.push(h1, h2, h3);
  state.players.p2.zones.deck.push(
    createCard({ instanceId: 80, name: 'Deck A' }),
    createCard({ instanceId: 81, name: 'Deck B' })
  );
  const peeking = createCard({
    instanceId: 73,
    name: 'Peeking Red Card',
    supertype: 'Trainer',
    trainerType: 'Item',
    text: 'Your opponent reveals their hand. You may have your opponent count the cards in their hand, shuffle those cards into their deck, then draw that many cards.',
  });
  state.players.p1.zones.hand.push(peeking);

  const res = applyCommand(
    state,
    { type: 'playTrainer', payload: { instanceId: 73 }, playerId: 'p1' },
    rng
  );
  assert.equal(res.error, null);
  assert.equal(res.pendingChoice, null, 'no picker for a whole-hand shuffle');
  assert.equal(res.state.players.p2.zones.hand.length, 3, 'drew that many');
  assert.equal(res.state.players.p2.zones.deck.length, 2, '3 shuffled in, 3 drawn out');
  assert.ok(res.state.players.p2.zones.hand.every((c) => [70, 71, 72, 80, 81].includes(c.instanceId)));
});

test('Sophocles: discard-2 cost is charged before the draw', () => {
  const { state, rng } = setupGame();
  const f1 = createCard({ instanceId: 90, name: 'Fodder A', type: 'Trainer' });
  const f2 = createCard({ instanceId: 91, name: 'Fodder B', type: 'Trainer' });
  const f3 = createCard({ instanceId: 92, name: 'Fodder C', type: 'Trainer' });
  const sophocles = createCard({
    instanceId: 93,
    name: 'Sophocles',
    supertype: 'Trainer',
    trainerType: 'Supporter',
    text: 'Discard 2 cards from your hand. If you do, draw 4 cards.',
  });
  state.players.p1.zones.hand.push(f1, f2, f3, sophocles);
  for (let i = 0; i < 4; i++) {
    state.players.p1.zones.deck.push(createCard({ instanceId: 100 + i, name: `Deck ${i}` }));
  }

  const step1 = applyCommand(
    state,
    { type: 'playTrainer', payload: { instanceId: 93 }, playerId: 'p1' },
    rng
  );
  assert.equal(step1.error, null);
  assert.ok(step1.pendingChoice);
  assert.equal(step1.pendingChoice.min, 2);
  assert.deepEqual(
    step1.pendingChoice.options.map((o) => o.instanceId).sort(),
    [90, 91, 92]
  );
  const step2 = applyCommand(
    step1.state,
    {
      type: 'resolveChoice',
      payload: { choiceId: step1.pendingChoice.choiceId, selection: [90, 91] },
      playerId: 'p1',
    },
    rng
  );
  assert.equal(step2.error, null);
  // The two fodder plus the resolved Sophocles itself land in the discard.
  assert.deepEqual(
    step2.state.players.p1.zones.discard.map((c) => c.instanceId).sort((a, b) => a - b),
    [90, 91, 93]
  );
  assert.equal(step2.state.players.p1.zones.hand.length, 5, '1 kept + 4 drawn');
});

test('Cyrus Prism Star: the opponent keeps 2 Benched Pokémon', () => {
  const { state, rng } = setupGame();
  state.players.p1.zones.active.length = 0;
  state.players.p1.zones.active.push(
    createCard({ instanceId: 1, name: 'Wailord', hp: 200, types: ['Water'], supertype: 'Pokémon' })
  );
  state.players.p2.zones.bench.push(
    ...[60, 61, 62, 63].map((id) =>
      createCard({ instanceId: id, name: `Benched ${id}`, hp: 60, supertype: 'Pokémon' })
    )
  );
  state.players.p2.zones.bench.push(
    createCard({ instanceId: 64, name: 'Water Energy', type: 'Energy', attachedTo: 60 })
  );
  const cyrus = createCard({
    instanceId: 65,
    name: 'Cyrus Prism Star',
    supertype: 'Trainer',
    trainerType: 'Supporter',
    subtypes: ['Prism Star'],
    text: 'You can play this card only if your Active Pokémon is a {W} or {M} Pokémon. Your opponent chooses 2 Benched Pokémon and shuffles the others, and all cards attached to them, into their deck.',
  });
  state.players.p1.zones.hand.push(cyrus);

  const played = applyCommand(
    state,
    { type: 'playTrainer', payload: { instanceId: 65 }, playerId: 'p1' },
    rng
  );
  assert.equal(played.error, null);
  assert.equal(played.pendingChoice?.player, 'p2', 'the opponent chooses what to keep');
  assert.equal(played.pendingChoice.min, 2);

  const keep = [60, 61];
  const done = applyCommand(
    played.state,
    {
      type: 'resolveChoice',
      payload: { choiceId: played.pendingChoice.choiceId, selection: keep },
      playerId: 'p2',
    },
    rng
  );
  assert.equal(done.error, null);
  const benchIds = done.state.players.p2.zones.bench.map((c) => c.instanceId).sort((a, b) => a - b);
  assert.deepEqual(benchIds, [60, 61, 64], 'kept roots plus the Energy on 60');
  const deckIds = done.state.players.p2.zones.deck.map((c) => c.instanceId);
  assert.ok(deckIds.includes(62) && deckIds.includes(63), 'the others shuffled in');
});

test("Gardenia's Vigor: the attach only resolves when the draw drew", () => {
  const text =
    'Draw 2 cards. If you drew any cards in this way, attach up to 2 {G} Energy cards from your hand to 1 of your Benched Pokémon.';
  // Empty deck: the draw draws nothing and the attach is skipped.
  const dry = setupGame();
  dry.state.players.p1.zones.bench.push(
    createCard({ instanceId: 150, name: 'Bench Mon', hp: 60, supertype: 'Pokémon' })
  );
  dry.state.players.p1.zones.hand.push(
    createCard({
      instanceId: 151,
      name: "Gardenia's Vigor",
      supertype: 'Trainer',
      trainerType: 'Supporter',
      text,
    }),
    createCard({ instanceId: 152, name: 'Grass Energy', type: 'Energy', energyType: 'Grass' })
  );
  const dryRes = applyCommand(
    dry.state,
    { type: 'playTrainer', payload: { instanceId: 151 }, playerId: 'p1' },
    dry.rng
  );
  assert.equal(dryRes.error, null);
  assert.equal(
    dryRes.state.players.p1.zones.bench.filter((c) => c.attachedTo === 150).length,
    0,
    'no draw, no attach'
  );

  // With cards: the draw resolves and the attach is offered.
  const wet = setupGame();
  wet.state.players.p1.zones.bench.push(
    createCard({ instanceId: 160, name: 'Bench Mon', hp: 60, supertype: 'Pokémon' })
  );
  wet.state.players.p1.zones.hand.push(
    createCard({
      instanceId: 161,
      name: "Gardenia's Vigor",
      supertype: 'Trainer',
      trainerType: 'Supporter',
      text,
    }),
    createCard({ instanceId: 162, name: 'Grass Energy', type: 'Energy', energyType: 'Grass' })
  );
  for (let i = 0; i < 2; i++) {
    wet.state.players.p1.zones.deck.push(createCard({ instanceId: 170 + i, name: `D${i}` }));
  }
  const wetRes = applyCommand(
    wet.state,
    { type: 'playTrainer', payload: { instanceId: 161 }, playerId: 'p1' },
    wet.rng
  );
  assert.equal(wetRes.error, null);
  assert.ok(wetRes.pendingChoice, 'asks which Energy to attach');
  const attached = applyCommand(
    wetRes.state,
    {
      type: 'resolveChoice',
      payload: { choiceId: wetRes.pendingChoice.choiceId, selection: [162] },
      playerId: 'p1',
    },
    wet.rng
  );
  assert.equal(attached.error, null);
  assert.equal(
    attached.state.players.p1.zones.bench.filter((c) => c.attachedTo === 160).length,
    1
  );
});

test('Ultra Forest Kartenvoy: Ultra Beast attacks ignore defender effects this turn', () => {
  const { state, rng } = setupGame();
  state.players.p2.zones.active.length = 0;
  const defender = createCard({ instanceId: 200, name: 'Wall', hp: 300, supertype: 'Pokémon' });
  const tool = createCard({
    instanceId: 201,
    name: 'Hard Charm',
    supertype: 'Trainer',
    trainerType: 'Tool',
    text: "The Pokémon this card is attached to takes 20 less damage from your opponent's attacks (after applying Weakness and Resistance).",
    attachedTo: 200,
  });
  state.players.p2.zones.active.push(defender, tool);
  const ub = createCard({
    instanceId: 202,
    name: 'Naganadel',
    hp: 130,
    supertype: 'Pokémon',
    subtypes: ['Basic', 'Ultra Beast'],
    attacks: [{ name: 'Beast Raid', cost: [], damage: 100 }],
  });
  state.players.p1.zones.active.length = 0;
  state.players.p1.zones.active.push(ub);
  const kartenvoy = createCard({
    instanceId: 203,
    name: 'Ultra Forest Kartenvoy',
    supertype: 'Trainer',
    trainerType: 'Supporter',
    text: 'During this turn, damage from your Ultra Beasts’ attacks isn’t affected by any effects on your opponent’s Active Pokémon.',
  });
  state.players.p1.zones.hand.push(kartenvoy);

  const played = applyCommand(
    state,
    { type: 'playTrainer', payload: { instanceId: 203 }, playerId: 'p1' },
    rng
  );
  assert.equal(played.error, null);
  const hit = applyCommand(
    played.state,
    { type: 'attack', payload: { attackIndex: 0 }, playerId: 'p1' },
    rng
  );
  assert.equal(hit.error, null);
  assert.equal(hit.state.players.p2.zones.active[0].damage, 100, 'the 20-less Tool is ignored');
});

test('Will: the chosen first coin face is forced once', () => {
  const { state } = setupGame();
  const will = createCard({
    instanceId: 210,
    name: 'Will',
    supertype: 'Trainer',
    trainerType: 'Supporter',
    text: 'The next time you flip any number of coins for the effect of an attack, Ability, or Trainer card this turn, choose heads or tails for the first coin flip.',
  });
  state.players.p1.zones.hand.push(will);
  const played = applyCommand(
    state,
    { type: 'playTrainer', payload: { instanceId: 210 }, playerId: 'p1' },
    createRng(7)
  );
  assert.equal(played.error, null);
  assert.ok(played.pendingChoice, 'Will asks heads or tails');
  assert.deepEqual(
    played.pendingChoice.options.map((o) => o.instanceId),
    [-3, -4]
  );
  const chosen = applyCommand(
    played.state,
    {
      type: 'resolveChoice',
      payload: { choiceId: played.pendingChoice.choiceId, selection: [-3] },
      playerId: 'p1',
    },
    createRng(7)
  );
  assert.equal(chosen.error, null);
  assert.equal(chosen.state.players.p1.flags.willFirstCoin, 'heads');

  const item = createCard({
    instanceId: 211,
    name: 'Coin Item',
    supertype: 'Trainer',
    trainerType: 'Item',
    text: 'Flip a coin. If heads, draw 2 cards.',
  });
  chosen.state.players.p1.zones.hand.push(item);
  for (let i = 0; i < 2; i++) {
    chosen.state.players.p1.zones.deck.push(createCard({ instanceId: 220 + i, name: `D${i}` }));
  }
  // An RNG that would flip tails every time.
  const tailsRng = { next: () => 0.99, cursor: 0 };
  const flipped = applyCommand(
    chosen.state,
    { type: 'playTrainer', payload: { instanceId: 211 }, playerId: 'p1' },
    tailsRng
  );
  assert.equal(flipped.error, null);
  assert.equal(flipped.state.players.p1.zones.hand.length, 2, 'heads was forced');
  assert.equal(flipped.state.players.p1.flags.willFirstCoin, undefined, 'one-shot consumed');
});

test('Mars: a non-Supporter random card is still discarded', () => {
  const { state, rng } = setupGame();
  const randomCard = createCard({ instanceId: 110, name: 'Fire Energy', type: 'Energy' });
  state.players.p2.zones.hand.push(randomCard);
  for (let i = 0; i < 2; i++) {
    state.players.p1.zones.deck.push(createCard({ instanceId: 120 + i, name: `Deck ${i}` }));
  }
  const mars = createCard({
    instanceId: 130,
    name: 'Mars',
    supertype: 'Trainer',
    trainerType: 'Supporter',
    text: "Draw 2 cards. If you do, discard a random card from your opponent's hand.",
  });
  state.players.p1.zones.hand.push(mars);

  const res = applyCommand(
    state,
    { type: 'playTrainer', payload: { instanceId: 130 }, playerId: 'p1' },
    rng
  );

  assert.equal(res.error, null);
  assert.equal(res.state.players.p1.zones.hand.length, 2, 'drew 2');
  assert.equal(res.state.players.p2.zones.hand.length, 0);
  assert.ok(res.state.players.p2.zones.discard.some((c) => c.instanceId === 110));

  // "If you do": with an empty deck the draw clause draws nothing and the
  // discard does not resolve (review finding 6).
  const dry = setupGame();
  dry.state.players.p2.zones.hand.push(
    createCard({ instanceId: 140, name: 'Water Energy', type: 'Energy' })
  );
  dry.state.players.p1.zones.hand.push(
    createCard({ ...mars, instanceId: 141 })
  );
  const noDraw = applyCommand(
    dry.state,
    { type: 'playTrainer', payload: { instanceId: 141 }, playerId: 'p1' },
    dry.rng
  );
  assert.equal(noDraw.error, null);
  assert.equal(noDraw.state.players.p2.zones.hand.length, 1, 'no draw, no discard');
});

// Text source (directive 7): the Unidentified Fossil (customhb-982) cardStats record in the user's
// 2026-11-25 log. A drag onto the Bench reaches the server as a plain hand→bench moveCard.
const UNIDENTIFIED_FOSSIL_TEXT =
  "Play this card as if it were a 60-HP Basic {C} Pokémon. At any time during your turn, you may discard this card from play.\n\nThis card can't retreat.";

test('a Fossil Item dropped on the Bench is played as a Basic Pokémon; other Trainers stay refused', () => {
  const { state, rng } = setupGame();
  const fossil = createCard({
    instanceId: 41, name: 'Unidentified Fossil', supertype: 'Trainer', trainerType: 'Item', text: UNIDENTIFIED_FOSSIL_TEXT,
  });
  const potion = createCard({
    instanceId: 42, name: 'Potion', supertype: 'Trainer', trainerType: 'Item', text: 'Heal 30 damage from 1 of your Pokémon.',
  });
  state.players.p1.zones.hand.push(fossil, potion);

  const played = applyCommand(state, { type: 'moveCard', playerId: 'p1', payload: { instanceId: 41, from: 'hand', to: 'bench' } }, rng);
  assert.equal(played.error ?? null, null);
  const benched = played.state.players.p1.zones.bench.find((c) => c.instanceId === 41);
  assert.ok(benched, 'the Fossil is on the Bench');
  assert.equal(benched.hp, 60);
  assert.equal(played.state.players.p1.zones.hand.some((c) => c.instanceId === 41), false);

  const refused = applyCommand(state, { type: 'moveCard', playerId: 'p1', payload: { instanceId: 42, from: 'hand', to: 'bench' } }, rng);
  assert.ok(refused.error, 'a non-Fossil Trainer is still refused on the Bench');
});

// customhb-1168 (set.json record, from cardback): "Draw a card for each card you put in the Lost Zone."
const THIRD_EYE_TEXT = 'Draw a card for each card you put in the Lost Zone.';

test("Psychic's Third Eye: draws one card per card in the player's whole Lost Zone", () => {
  const { state, rng } = setupGame();
  state.players.p1.flags.lostZoneAtTurnStart = 7; // the old this-turn-only count would draw 0 here
  for (let i = 0; i < 7; i++) state.players.p1.zones.lostZone.push(createCard({ instanceId: 200 + i, name: 'Lost A', type: 'Trainer' }));
  for (let i = 0; i < 10; i++) state.players.p1.zones.deck.push(createCard({ instanceId: 300 + i, name: 'Deck Card', type: 'Trainer' }));
  state.players.p1.zones.hand.push(createCard({
    instanceId: 80, name: "Psychic's Third Eye", supertype: 'Trainer', trainerType: 'Supporter', text: THIRD_EYE_TEXT,
  }));

  const res = applyCommand(state, { type: 'playTrainer', payload: { instanceId: 80 }, playerId: 'p1' }, rng);

  assert.equal(res.error, null);
  assert.equal(res.state.players.p1.zones.hand.length, 7, 'drew 7: the Lost Zone size, none put there this turn');
  assert.equal(res.state.players.p1.zones.deck.length, 3);
  assert.equal(res.state.players.p2.zones.hand.length, 0, "opponent's Lost Zone and hand are untouched");
});

test("Psychic's Third Eye: an empty Lost Zone draws nothing", () => {
  const { state, rng } = setupGame();
  state.players.p1.zones.deck.push(createCard({ instanceId: 300, name: 'Deck Card', type: 'Trainer' }));
  state.players.p1.zones.hand.push(createCard({
    instanceId: 80, name: "Psychic's Third Eye", supertype: 'Trainer', trainerType: 'Supporter', text: THIRD_EYE_TEXT,
  }));

  const res = applyCommand(state, { type: 'playTrainer', payload: { instanceId: 80 }, playerId: 'p1' }, rng);

  assert.equal(res.error, null);
  assert.equal(res.state.players.p1.zones.hand.length, 0);
  assert.equal(res.state.players.p1.zones.deck.length, 1);
});
