// Design 075 slice 14 — no-effect plays are illegal (compendium 906, 922, 924, 925, 939,
// 1757, 1000, 1677, 1699, 170). A Trainer whose printed effect cannot change the game state
// is refused with "This card would have no effect."; an Ability with "This Ability would
// have no effect.". Card texts are the corpus rows named in each test
// (out/pkmn-trainer-cards.json, out/pkmn-pokemon-cards.json).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGameState, createPlayerZones } from '../state.mjs';
import { createCard } from '../cards.mjs';
import { createRng } from '../rng.mjs';
import { applyCommand, validateLegality } from '../reduce.mjs';
import { cardHasEffect, stepCanChangeState } from '../rules/play-effect.mjs';
import { parseTrainerEffect } from '../rules/trainer-effects.mjs';

const TEXT = {
  // corpus Battle Styles 134
  mustard:
    'You can play this card only when it is the last card in your hand. Search your deck for a Single Strike Pokémon and put it onto your Bench. Then, shuffle your deck. If you searched your deck in this way, draw 5 cards.',
  // corpus Primal Clash 157
  archie:
    'You can play this card only when it is the last card in your hand. Put a {W} Pokémon from your discard pile onto your Bench. Then, draw 5 cards.',
  // corpus Black & White 101
  juniper: 'Discard your hand and draw 7 cards.',
  // corpus Hidden Legends 90
  lifeHerb:
    'Flip a coin. If heads, choose 1 of your Pokémon (excluding Pokémon-ex). Remove all Special Conditions and 6 damage counters from that Pokémon (all if there are less than 6).',
  // corpus Dark Explorers 102
  ultraBall:
    'Discard 2 cards from your hand. (If you can’t discard 2 cards, you can’t play this card.) Search your deck for a Pokémon, reveal it, and put it into your hand. Shuffle your deck afterward.',
  // corpus Shining Legends 68a
  ultraBallIfYouDo:
    'Discard 2 cards from your hand. If you do, search your deck for a Pokémon, reveal it, and put it into your hand. Then, shuffle your deck.',
  // corpus XY 116
  evosoda:
    'Search your deck for a card that evolves from 1 of your Pokémon and put it onto that Pokémon. (This counts as evolving that Pokémon.) Shuffle your deck afterward. You can’t use this card during your first turn or on a Pokémon that was put into play this turn.',
  // corpus Primal Clash 136
  repeatBall:
    'Search your deck for a Pokémon with the same name as 1 of your Pokémon in play, reveal it, and put it into your hand. Shuffle your deck afterward.',
  // corpus Obsidian Flames 164 (Pidgeot ex)
  quickSearch:
    "Once during your turn, you may search your deck for a card and put it into your hand. Then, shuffle your deck. You can't use more than 1 Quick Search Ability each turn.",
  // corpus Shining Legends 53 (Zoroark-GX)
  trade: 'Once during your turn (before your attack), you may discard a card from your hand. If you do, draw 2 cards.',
};

let nextId = 1;
const mon = (name, extra = {}) =>
  createCard({ instanceId: nextId++, name, supertype: 'Pokémon', stage: 'Basic', subtypes: ['Basic'], hp: 200, ...extra });
const trainer = (name, text, subtypes = ['Item']) =>
  createCard({ instanceId: nextId++, name, supertype: 'Trainer', subtypes, type: subtypes[0], text });

function board(setup = () => {}) {
  nextId = 1;
  const state = createGameState({ gameId: 'no-effect-plays', seed: 5, rulesEnabled: true });
  for (const id of ['p1', 'p2']) {
    state.players[id] = { playerId: id, username: id, zones: createPlayerZones(), flags: {}, deckFormat: 'tcg' };
    for (let i = 0; i < 6; i++) state.players[id].zones.prizes.push(mon(`${id} prize ${i}`));
  }
  state.turn = { player: 'p1', number: 3, phase: 'main' };
  state.players.p1.zones.active.push(mon('Active'));
  state.players.p2.zones.active.push(mon('Defender'));
  const p1 = state.players.p1;
  const out = { state, p1, rng: createRng(5) };
  out.card = setup(p1, state);
  return out;
}

const fillDeck = (p1, n = 3) => {
  for (let i = 0; i < n; i++) p1.zones.deck.push(mon(`Deck ${i}`));
};

function legality(b, type = 'playTrainer', instanceId = b.card.instanceId) {
  return validateLegality(b.state, { type, payload: { instanceId, abilityIndex: 0 }, playerId: 'p1' });
}

function assertRefused(b, reason = 'This card would have no effect.', type = 'playTrainer') {
  const check = legality(b, type);
  assert.equal(check.allowed, false, `${b.card.name} should be refused`);
  assert.equal(check.reason, reason);
}

function assertAllowed(b, type = 'playTrainer') {
  const check = legality(b, type);
  assert.equal(check.allowed, true, `${b.card.name} should be allowed: ${check.reason}`);
}

test('stepCanChangeState: unknown step types and unknown facts answer true', () => {
  assert.equal(stepCanChangeState({ type: 'someFutureStep' }, {}), true);
  assert.equal(stepCanChangeState({ type: 'draw', count: 2 }, {}), true);
  assert.equal(cardHasEffect([{ type: 'discardCost', count: 2 }], { deckCount: 0 }), true, 'cost only: nothing to judge');
});

test('a requiresPrevious step counts only while the step before it can change state', () => {
  const heal = { type: 'healAmount', amount: 30, target: '1 of your pokémon' };
  const facts = { deckCount: 5, damagedOwn: false };
  assert.equal(cardHasEffect([heal, { type: 'draw', count: 2 }], facts), true, 'an independent draw');
  assert.equal(cardHasEffect([heal, { type: 'draw', count: 2, requiresPrevious: true }], facts), false, 'a dependent draw');
  assert.equal(
    cardHasEffect([heal, { type: 'draw', count: 2, requiresPrevious: true }], { ...facts, damagedOwn: true }),
    true
  );
});

test('Single Strike Style Mustard (corpus BST 134) with a full Bench is refused (1757)', () => {
  const full = board((p1) => {
    fillDeck(p1);
    for (let i = 1; i <= 5; i++) p1.zones.bench.push(mon(`Bench ${i}`));
    const card = trainer('Single Strike Style Mustard', TEXT.mustard, ['Supporter']);
    p1.zones.hand.push(card);
    return card;
  });
  assertRefused(full);

  const open = board((p1) => {
    fillDeck(p1);
    const card = trainer('Single Strike Style Mustard', TEXT.mustard, ['Supporter']);
    p1.zones.hand.push(card);
    return card;
  });
  assertAllowed(open);
});

test('the draw after "If you searched your deck in this way" depends on the search (parser marks requiresPrevious)', () => {
  const steps = parseTrainerEffect(TEXT.mustard).steps;
  assert.deepEqual(steps.map((s) => [s.type, Boolean(s.requiresPrevious)]), [
    ['searchDeck', false],
    ['draw', true],
  ]);
  const ultra = parseTrainerEffect(TEXT.ultraBallIfYouDo).steps;
  assert.deepEqual(ultra.map((s) => [s.type, Boolean(s.requiresPrevious)]), [
    ['discardCost', false],
    ['searchDeck', true],
  ]);
  // Archie's "Then, draw 5 cards." does not depend on the Bench step.
  assert.equal(parseTrainerEffect(TEXT.archie).steps.some((s) => s.requiresPrevious), false);
});

test("Archie's Ace in the Hole (corpus PRC 157) with no {W} Pokémon in the discard is refused (939)", () => {
  const b = board((p1) => {
    fillDeck(p1, 6);
    p1.zones.discard.push(mon('Charmander', { types: ['Fire'] }), trainer('Old Item', ''));
    const card = trainer("Archie's Ace in the Hole", TEXT.archie, ['Supporter']);
    p1.zones.hand.push(card);
    return card;
  });
  assertRefused(b);
});

test("Archie's Ace in the Hole benches a {W} Pokémon of any Stage, then draws 5", () => {
  const b = board((p1) => {
    fillDeck(p1, 6);
    p1.zones.discard.push(
      mon('Charmander', { types: ['Fire'] }),
      mon('Wartortle', { types: ['Water'], stage: 'Stage 1', subtypes: ['Stage 1'], evolvesFrom: 'Squirtle' })
    );
    const card = trainer("Archie's Ace in the Hole", TEXT.archie, ['Supporter']);
    p1.zones.hand.push(card);
    return card;
  });
  assertAllowed(b);
  let out = applyCommand(b.state, { type: 'playTrainer', payload: { instanceId: b.card.instanceId }, playerId: 'p1' }, b.rng);
  assert.ok(!out.error, out.error);
  const choice = out.state.pendingChoice;
  assert.ok(choice, 'asks which Pokémon to bench');
  const optionNames = choice.options.map((o) => o.name ?? o.card?.name);
  assert.deepEqual(optionNames, ['Wartortle'], 'only the Water Pokémon, any Stage');
  const wartortle = choice.options[0];
  out = applyCommand(
    out.state,
    { type: 'resolveChoice', payload: { choiceId: choice.choiceId, selection: [wartortle.instanceId ?? wartortle.card?.instanceId] }, playerId: 'p1' },
    b.rng
  );
  assert.ok(!out.error, out.error);
  assert.ok(out.state.players.p1.zones.bench.some((c) => c.name === 'Wartortle'));
  assert.equal(out.state.players.p1.zones.hand.length, 5, 'then draws 5');
});

test('Professor Juniper (corpus BLW 101) with an empty deck is refused (924); an empty hand with a deck is allowed', () => {
  const emptyDeck = board((p1) => {
    const card = trainer('Professor Juniper', TEXT.juniper, ['Supporter']);
    p1.zones.hand.push(card, mon('Spare'));
    return card;
  });
  assertRefused(emptyDeck);

  const lastCard = board((p1) => {
    fillDeck(p1, 7);
    const card = trainer('Professor Juniper', TEXT.juniper, ['Supporter']);
    p1.zones.hand.push(card);
    return card;
  });
  assertAllowed(lastCard);
});

test('Life Herb (corpus HL 90) with nothing to heal is refused (925); a damaged Pokémon allows it', () => {
  const healthy = board((p1) => {
    const card = trainer('Life Herb', TEXT.lifeHerb);
    p1.zones.hand.push(card);
    return card;
  });
  assertRefused(healthy);

  const damaged = board((p1) => {
    p1.zones.active[0].damage = 30;
    const card = trainer('Life Herb', TEXT.lifeHerb);
    p1.zones.hand.push(card);
    return card;
  });
  assertAllowed(damaged);
});

test('Ultra Ball (corpus DEX 102) with an empty deck is refused — the discard is a cost, not an effect', () => {
  const b = board((p1) => {
    const card = trainer('Ultra Ball', TEXT.ultraBall);
    p1.zones.hand.push(card, mon('Fodder 1'), mon('Fodder 2'));
    return card;
  });
  assertRefused(b);
  b.p1.zones.deck.push(mon('Deck Mon'));
  assertAllowed(b);
});

test('Evosoda (corpus XY 116) with no Pokémon that can evolve is refused (1000)', () => {
  const b = board((p1, state) => {
    fillDeck(p1);
    p1.zones.active[0].enteredPlayTurn = state.turn.number;
    const card = trainer('Evosoda', TEXT.evosoda);
    p1.zones.hand.push(card);
    return card;
  });
  assertRefused(b);
  b.p1.zones.active[0].enteredPlayTurn = 1;
  assertAllowed(b);
});

test('Repeat Ball (corpus PRC 136) when every copy of each in-play name is public is refused (1677, 1699)', () => {
  const b = board((p1) => {
    fillDeck(p1);
    p1.zones.active.length = 0;
    p1.zones.active.push(mon('Joltik'));
    p1.zones.bench.push(mon('Joltik'));
    p1.zones.discard.push(mon('Joltik'));
    const card = trainer('Repeat Ball', TEXT.repeatBall);
    p1.zones.hand.push(card);
    return card;
  });
  assertAllowed(b);
  b.p1.zones.discard.push(mon('Joltik'));
  assertRefused(b);
});

test('Repeat Ball offers only Pokémon sharing a name with one of yours in play', () => {
  const b = board((p1) => {
    p1.zones.active.length = 0;
    p1.zones.active.push(mon('Joltik'));
    p1.zones.deck.push(mon('Joltik'), mon('Pikachu'));
    const card = trainer('Repeat Ball', TEXT.repeatBall);
    p1.zones.hand.push(card);
    return card;
  });
  const out = applyCommand(b.state, { type: 'playTrainer', payload: { instanceId: b.card.instanceId }, playerId: 'p1' }, b.rng);
  assert.ok(!out.error, out.error);
  const names = (out.state.pendingChoice?.options || []).map((o) => o.name ?? o.card?.name);
  assert.deepEqual(names, ['Joltik']);
});

function abilityBoard(text, abilityName, deckCards) {
  return board((p1) => {
    p1.zones.active.length = 0;
    const holder = mon(abilityName === 'Quick Search' ? 'Pidgeot ex' : 'Zoroark-GX', {
      abilities: [{ name: abilityName, text, type: 'Ability' }],
    });
    p1.zones.active.push(holder);
    for (let i = 0; i < deckCards; i++) p1.zones.deck.push(mon(`Deck ${i}`));
    p1.zones.hand.push(mon('Hand Card'));
    return holder;
  });
}

test('Pidgeot ex Quick Search (corpus OBF 164) with an empty deck is refused (170)', () => {
  const empty = abilityBoard(TEXT.quickSearch, 'Quick Search', 0);
  assertRefused(empty, 'This Ability would have no effect.', 'useAbility');
  const stocked = abilityBoard(TEXT.quickSearch, 'Quick Search', 2);
  assertAllowed(stocked, 'useAbility');
});

test('Zoroark-GX Trade (corpus SLG 53) with an empty deck stays usable — its discard is the effect', () => {
  const b = abilityBoard(TEXT.trade, 'Trade', 0);
  assertAllowed(b, 'useAbility');
});
