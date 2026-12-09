// Design 094: defects the independent review of the engine found, each played through the reducer.
// Source: Distortion World, the user's scan of 2026-12-09 (unreleased Homebrew card, verbatim, design
// 094 header). Card texts are quoted from out/pkmn-trainer-cards.json (set and number in each comment).
// Swapped boards: a side's physical Bench row holds its fighters (role-Active), its Active Spot holds
// the reserve (role-Bench).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGameState, createPlayerZones } from '../state.mjs';
import { createCard } from '../cards.mjs';
import { createRng } from '../rng.mjs';
import { applyCommand } from '../reduce.mjs';
import { viewFor } from '../view.mjs';

const DW =
  "While this Stadium is in play, each player's Bench is treated as their Active Spot, and each player's Active Spot is treated as their Bench. Any of a player's Benched Pokémon can attack any of their opponent's Benched Pokémon. Apply Weakness and Resistance for Benched Pokémon. If this card is played and either player has only 1 Pokémon in play, that player moves that Pokémon to their Bench. When this card leaves play and a player's Active Spot is empty, that player moves 1 of their Pokémon to the Active Spot.";
// Spell Tag, Lost Thunder 190.
const SPELL_TAG =
  'When the {P} Pokémon this card is attached to is Knocked Out by damage from an opponent’s attack, put 4 damage counters on your opponent’s Pokémon in any way you like.';
// Pokémon Reversal, HeartGold & SoulSilver 99.
const REVERSAL = 'Flip a coin. If heads, choose 1 of your opponent’s Benched Pokémon, and switch it with your opponent’s Active Pokémon.';
// Switch, Scarlet & Violet 194.
const SWITCH = 'Switch your Active Pokémon with 1 of your Benched Pokémon.';

const mon = (instanceId, extra = {}) =>
  createCard({ instanceId, name: `Mon ${instanceId}`, supertype: 'Pokémon', stage: 'Basic', hp: 200, types: ['Colorless'], retreatCost: ['Colorless'], ...extra });
const item = (instanceId, name, text) => createCard({ instanceId, name, supertype: 'Trainer', type: 'Trainer', trainerType: 'Item', text });
const spellTag = (attachedTo) =>
  createCard({ instanceId: 77, name: 'Spell Tag', supertype: 'Trainer', type: 'Trainer', trainerType: 'Pokémon Tool', subtypes: ['Pokémon Tool'], text: SPELL_TAG, attachedTo });
const BIG_HIT = { name: 'Big Hit', cost: [], damage: 300 };

/** Physical zones per side; `swapped` puts Distortion World in play with both sides swapped. */
function board({ p1 = {}, p2 = {}, swapped = true, seed = 3 } = {}) {
  const state = createGameState({ gameId: 'distortion-world-review-fixes', seed });
  const sides = { p1, p2 };
  for (const id of ['p1', 'p2']) {
    const zones = createPlayerZones();
    for (let i = 0; i < 6; i++) zones.prizes.push(createCard({ instanceId: (id === 'p1' ? 600 : 700) + i, name: 'Prize', supertype: 'Trainer' }));
    for (let i = 0; i < 6; i++) zones.deck.push(createCard({ instanceId: (id === 'p1' ? 800 : 850) + i, name: 'Deck card', supertype: 'Trainer' }));
    zones.hand.push(...(sides[id].hand || []));
    zones.active.push(...(sides[id].active || []));
    zones.bench.push(...(sides[id].bench || []));
    state.players[id] = { playerId: id, username: id, zones, flags: {} };
  }
  if (swapped) {
    state.stadium = createCard({ instanceId: 900, name: 'Distortion World', supertype: 'Trainer', subtypes: ['Stadium'], type: 'Stadium', trainerType: 'Stadium', text: DW, ownerId: 'p1' });
    state.zoneRoles = { p1: true, p2: true };
  }
  state.turn = { player: 'p1', number: 4, phase: 'main' };
  return state;
}

const ok = (res) => {
  assert.equal(res.error, null, `${res.error}: ${res.reason || ''}`);
  return res;
};
const inPlay = (state, pid, instanceId) =>
  [...state.players[pid].zones.active, ...state.players[pid].zones.bench].find((c) => c.instanceId === instanceId);
const answer = (state, selection, seed = 3) => {
  const choice = state.pendingChoice;
  return applyCommand(state, { type: 'resolveChoice', playerId: choice.player, payload: { choiceId: choice.choiceId, selection } }, createRng(seed));
};
const isCounterChoice = (choice) => /damage counter/.test(choice?.prompt || '');

// Every Spell Tag counter goes onto the attacker; returns the prompts and the final state.
function placeSpellTagCounters(res, attackerId) {
  const prompts = [];
  let current = res;
  for (let n = 0; n < 12 && isCounterChoice(current.state.pendingChoice); n++) {
    prompts.push(current.state.pendingChoice.prompt);
    current = ok(answer(current.state, [attackerId]));
  }
  return { prompts, state: current.state };
}

test('Spell Tag (Lost Thunder 190) under Distortion World places all 4 counters: the focus probe does not use up the queued ones', () => {
  const state = board({
    p1: { active: [mon(10)], bench: [mon(11, { attacks: [BIG_HIT] })] },
    p2: { active: [mon(20)], bench: [mon(21, { hp: 100, types: ['Psychic'] }), spellTag(21), mon(22)] },
  });
  const attacked = ok(
    applyCommand(state, { type: 'attack', playerId: 'p1', payload: { attackIndex: 0, attackerInstanceId: 11, targetInstanceId: 21 } }, createRng(3))
  );
  const { prompts, state: after } = placeSpellTagCounters(attacked, 11);
  assert.equal(prompts.length, 4, JSON.stringify(prompts));
  assert.equal(inPlay(after, 'p1', 11).damage, 40);
});

test('Spell Tag (Lost Thunder 190) on a normal board: answering a counter choice does not write into the state it was given', () => {
  const state = board({
    p1: { active: [mon(11, { attacks: [BIG_HIT] })], bench: [mon(10)] },
    p2: { active: [mon(21, { hp: 100, types: ['Psychic'] }), spellTag(21)], bench: [mon(20)] },
    swapped: false,
  });
  let res = ok(applyCommand(state, { type: 'attack', playerId: 'p1', payload: { attackIndex: 0 } }, createRng(3)));
  for (let n = 0; n < 4 && !isCounterChoice(res.state.pendingChoice); n++) {
    res = ok(answer(res.state, res.state.pendingChoice.options.slice(0, 1).map((o) => o.instanceId)));
  }
  assert.equal(isCounterChoice(res.state.pendingChoice), true, 'the Spell Tag counter choice is open');
  const given = JSON.stringify(res.state);
  const first = ok(answer(res.state, [11]));
  assert.equal(JSON.stringify(res.state), given, 'the state the command was given is unchanged');
  const again = ok(answer(res.state, [11]));
  assert.equal(again.state.pendingChoice.prompt, first.state.pendingChoice.prompt, 'the same answer to the same state gives the same result');
});

// Pokémon Reversal on a board where "your opponent's Active Pokémon" is one of two fighters.
const reversalBoard = (seed) =>
  board({
    p1: { active: [mon(10)], bench: [mon(11)], hand: [item(50, 'Pokémon Reversal', REVERSAL)] },
    p2: { active: [mon(20)], bench: [mon(21), mon(22)] },
    seed,
  });
const playReversal = (seed) => applyCommand(reversalBoard(seed), { type: 'playTrainer', playerId: 'p1', payload: { instanceId: 50 } }, createRng(seed));
const faceOf = (res) => res.events.find((e) => e.type === 'coinFlipped')?.face ?? null;

test('Pokémon Reversal (HeartGold & SoulSilver 99) under Distortion World: a question asked after a coin was read cannot be cancelled', () => {
  const asked = [];
  const flipped = [];
  for (let seed = 1; seed <= 12; seed++) {
    const res = ok(playReversal(seed));
    if (res.state.pendingChoice?.source === 'zoneFocus') asked.push({ seed, res });
    else flipped.push(faceOf(res));
  }
  assert.equal(asked.length > 0 && flipped.length > 0, true, 'some seeds ask and some do not');
  assert.equal(flipped.every((face) => face === 'tails'), true, 'no question: the coin was tails and the card resolved');
  for (const { seed, res } of asked) {
    const choice = res.state.pendingChoice;
    assert.equal(choice.min, 1, `seed ${seed}: the question must be answered`);
    assert.equal(choice.cancellable, false);
    const cancelled = answer(res.state, [], seed);
    assert.notEqual(cancelled.error, null, `seed ${seed}: an empty answer is refused`);
    assert.equal(cancelled.state, res.state);
    const answered = ok(answer(res.state, [21], seed));
    assert.equal(faceOf(answered), 'heads', `seed ${seed}: the answer plays the card on the same coin`);
    assert.equal(answered.state.players.p2.zones.active.some((c) => c.instanceId === 21), true, 'the chosen fighter went to the Active Spot');
    assert.equal(answered.state.players.p1.zones.hand.some((c) => c.instanceId === 50), false);
  }
});

test('Switch (Scarlet & Violet 194) under Distortion World: a question that read nothing hidden can still be cancelled', () => {
  const state = board({
    p1: { active: [mon(10)], bench: [mon(11), mon(12)], hand: [item(51, 'Switch', SWITCH)] },
    p2: { active: [mon(20)], bench: [mon(21)] },
  });
  const res = ok(applyCommand(state, { type: 'playTrainer', playerId: 'p1', payload: { instanceId: 51 } }, createRng(3)));
  const choice = res.state.pendingChoice;
  assert.equal(choice.source, 'zoneFocus');
  assert.equal(choice.min, 0);
  assert.equal(choice.cancellable, true);
  const cancelled = ok(answer(res.state, []));
  assert.equal(cancelled.state.pendingChoice, null);
  assert.equal(cancelled.state.players.p1.zones.hand.some((c) => c.instanceId === 51), true, 'Switch is still in hand');
});

test('the chooser of a zoneFocus question is sent its kind and side, not the deferred command or a suspended choice', () => {
  const state = board({
    p1: { active: [mon(10)], bench: [mon(11), mon(12)], hand: [item(51, 'Switch', SWITCH)] },
    p2: { active: [mon(20)], bench: [mon(21)] },
  });
  const res = ok(applyCommand(state, { type: 'playTrainer', playerId: 'p1', payload: { instanceId: 51 } }, createRng(3)));
  assert.equal(res.state.pendingChoice.resumeToken.command.type, 'playTrainer', 'the stored token keeps the command');
  assert.deepEqual(viewFor(res.state, 'p1').pendingChoice.resumeToken, { effectType: 'zoneFocus', side: 'own' });
});

// Altaria GX Cloud Nine (Homebrew), as quoted in shared/engine/rules/ability-combat.mjs (STADIUM_NEGATION).
const CLOUD_NINE = { name: 'Cloud Nine', type: 'Ability', text: 'As long as this Pokémon is in the Active Spot, prevent all effects of Stadium cards.' };
const altaria = () => mon(11, { name: 'Altaria GX', abilities: [CLOUD_NINE], retreatCost: [] });
const distortionWorldCard = () =>
  createCard({ instanceId: 900, name: 'Distortion World', supertype: 'Trainer', subtypes: ['Stadium'], type: 'Stadium', trainerType: 'Stadium', text: DW });
const filler = (instanceId) => createCard({ instanceId, name: 'Filler', supertype: 'Trainer', type: 'Trainer', trainerType: 'Item', text: '' });
const playStadium = (state) => applyCommand(state, { type: 'moveCard', playerId: 'p1', payload: { instanceId: 900, from: 'hand', to: 'stadium' } }, createRng(3));
const discardFromHand = (state, instanceId) =>
  applyCommand(state, { type: 'moveCard', playerId: 'p1', payload: { instanceId, from: 'hand', to: 'discard' } }, createRng(3));
const flips = (res) => res.events.filter((e) => e.type === 'zoneRolesChanged').length;
const rootIds = (state, pid, zone) => state.players[pid].zones[zone].filter((c) => c.attachedTo == null).map((c) => c.instanceId);

test('R19: Cloud Nine on the Bench row does not prevent Distortion World, and the roles stay as they are command after command', () => {
  const state = board({
    p1: { active: [mon(10)], bench: [altaria(), mon(12)], hand: [distortionWorldCard(), filler(40), filler(41)] },
    p2: { active: [mon(20)], bench: [mon(21)] },
    swapped: false,
  });
  state.rulesEnabled = true;
  let res = ok(playStadium(state));
  assert.deepEqual(res.state.zoneRoles, { p1: true, p2: true });
  for (const id of [40, 41]) {
    res = ok(discardFromHand(res.state, id));
    assert.equal(flips(res), 0, 'a later command does not flip the roles again');
    assert.deepEqual(res.state.zoneRoles, { p1: true, p2: true });
  }
});

test('R19: Cloud Nine in the Active Spot prevents Distortion World until its holder leaves the Active Spot', () => {
  const state = board({
    p1: { active: [altaria()], bench: [mon(10), mon(12)], hand: [distortionWorldCard(), filler(40), item(51, 'Switch', SWITCH)] },
    p2: { active: [mon(20)], bench: [mon(21)] },
    swapped: false,
  });
  state.rulesEnabled = true;
  let res = ok(playStadium(state));
  assert.equal(flips(res), 0, 'the Stadium arrives prevented: no flip');
  assert.deepEqual(res.state.zoneRoles, {});
  res = ok(discardFromHand(res.state, 40));
  assert.deepEqual(res.state.zoneRoles, {}, 'still prevented on the next command');
  // Switch (Scarlet & Violet 194) takes Altaria GX out of the Active Spot: the Stadium works.
  res = ok(applyCommand(res.state, { type: 'playTrainer', playerId: 'p1', payload: { instanceId: 51 } }, createRng(3)));
  if (res.state.pendingChoice) res = ok(answer(res.state, [10]));
  assert.deepEqual(rootIds(res.state, 'p1', 'active'), [10]);
  assert.deepEqual(res.state.zoneRoles, { p1: true, p2: true });
  assert.equal(rootIds(res.state, 'p1', 'bench').includes(11), true, 'Altaria GX is a fighter on the Bench row');
});
