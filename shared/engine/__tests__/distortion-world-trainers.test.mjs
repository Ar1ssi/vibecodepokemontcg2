// Design 094 slice 4: Trainers and Special Energy that name "the Active Pokémon" under Distortion
// World, played through the reducer (the design's Trainer table, one test per row, and edge rows
// 34, 37–42).
// Source: Distortion World, the user's scan of 2026-12-09 (unreleased Homebrew card, verbatim, design
// 094 header). Trainer texts are quoted from out/pkmn-trainer-cards.json, Special Energy texts from
// out/pkmn-special-energy-cards.json; each test names its corpus row.
// Boards start swapped: a side's physical Bench row holds its fighters (role-Active), its Active Spot
// holds the reserve (role-Bench).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGameState, createPlayerZones, hashState } from '../state.mjs';
import { createCard } from '../cards.mjs';
import { createRng } from '../rng.mjs';
import { applyCommand } from '../reduce.mjs';
import { applyWithFocus } from '../reduce/zone-focus.mjs';
import { addCondition, listConditions } from '../rules/special-conditions.mjs';

const DW =
  "While this Stadium is in play, each player's Bench is treated as their Active Spot, and each player's Active Spot is treated as their Bench. Any of a player's Benched Pokémon can attack any of their opponent's Benched Pokémon. Apply Weakness and Resistance for Benched Pokémon.";

// Switch, 30th Celebration 127.
const SWITCH = 'Switch your Active Pokémon with 1 of your Benched Pokémon.';
// Switch Cart, Astral Radiance 154.
const SWITCH_CART =
  'Switch your Active Basic Pokémon with 1 of your Benched Pokémon. If you do, heal 30 damage from the Pokémon you moved to your Bench.';
// Boss’s Orders, Ascended Heroes 256.
const BOSS = 'Switch in 1 of your opponent’s Benched Pokémon to the Active Spot.';
// Counter Catcher, Paradox Rift 264.
const COUNTER_CATCHER =
  'You can use this card only if you have more Prize cards remaining than your opponent. Switch in 1 of your opponent’s Benched Pokémon to the Active Spot.';
// Prime Catcher, Prismatic Evolutions 119.
const PRIME_CATCHER =
  'Switch in 1 of your opponent’s Benched Pokémon to the Active Spot. If you do, switch your Active Pokémon with 1 of your Benched Pokémon.';
// Repel, Mega Evolution 126.
const REPEL = 'Switch out your opponent’s Active Pokémon to the Bench. (Your opponent chooses the new Active Pokémon.)';
// Escape Rope, Battle Styles 125.
const ESCAPE_ROPE =
  'Each player switches their Active Pokémon with 1 of their Benched Pokémon. Your opponent switches first. (If a player does not have a Benched Pokémon, they don’t switch Pokémon.)';
// Full Heal, Champion's Path 051.
const FULL_HEAL = 'Your Active Pokémon recovers from all Special Conditions.';
// Hypnotoxic Laser, Plasma Storm 123.
const HYPNOTOXIC_LASER =
  'Your opponent’s Active Pokémon is now Poisoned. Flip a coin. If heads, your opponent’s Active Pokémon is also Asleep.';
// Team Yell Towel, Shining Fates 063.
const TEAM_YELL_TOWEL = 'Heal 50 damage from both Active Pokémon.';
// Nest Ball, Paldean Fates 084.
const NEST_BALL = 'Search your deck for a Basic Pokémon and put it onto your Bench. Then, shuffle your deck.';
// Float Stone, BREAKthrough 137.
const FLOAT_STONE = 'The Pokémon this card is attached to has no Retreat Cost.';
// Warp Energy, Crimson Invasion 123.
const WARP_ENERGY =
  'This card provides {C} Energy. When you attach this card from your hand to your Active Pokémon, switch that Pokémon with 1 of your Benched Pokémon.';
// Jet Energy, Surging Sparks 252.
const JET_ENERGY =
  'As long as this card is attached to a Pokémon, it provides {C} Energy. When you attach this card from your hand to 1 of your Benched Pokémon, switch that Pokémon with your Active Pokémon.';
// Cyclone Energy, Skyridge 143.
const CYCLONE_ENERGY =
  'This card provides {C} Energy. When you play this card from your hand and attach it to your Active Pokémon, your opponent switches his or her Active Pokémon with 1 of his or her Benched Pokémon.';

const OWN_PROMPT = 'Choose which of your Pokémon this applies to';
const OPPONENT_PROMPT = "Choose which of your opponent's Pokémon this applies to";

const mon = (instanceId, extra = {}) =>
  createCard({ instanceId, name: `Mon ${instanceId}`, supertype: 'Pokémon', stage: 'Basic', hp: 200, types: ['Colorless'], retreatCost: ['Colorless'], ...extra });
const trainer = (name, text, trainerType = 'Item', instanceId = 50) =>
  createCard({ instanceId, name, supertype: 'Trainer', type: 'Trainer', trainerType, text });
const specialEnergy = (name, text) => createCard({ instanceId: 40, name, supertype: 'Energy', subtypes: ['Special Energy'], text });
const basicEnergy = (instanceId, attachedTo) =>
  createCard({ instanceId, name: 'Basic Psychic Energy', supertype: 'Energy', subtypes: ['Basic'], energyType: 'Psychic', attachedTo });

/**
 * Physical zones per side: `{ active: [...] (the reserve), bench: [...] (the fighters), hand }`.
 * Distortion World is in play and both sides are swapped unless `swapped` is false.
 */
function board({ p1 = {}, p2 = {}, swapped = true } = {}) {
  const state = createGameState({ gameId: 'distortion-world-trainers', seed: 7 });
  const sides = { p1, p2 };
  for (const id of ['p1', 'p2']) {
    const zones = createPlayerZones();
    for (let i = 0; i < 6; i++) zones.prizes.push(createCard({ instanceId: (id === 'p1' ? 600 : 700) + i, name: 'Prize', supertype: 'Trainer' }));
    for (let i = 0; i < 6; i++) zones.deck.push(createCard({ instanceId: (id === 'p1' ? 800 : 850) + i, name: 'Deck card', supertype: 'Trainer' }));
    zones.active.push(...(sides[id].active || []));
    zones.bench.push(...(sides[id].bench || []));
    zones.hand.push(...(sides[id].hand || []));
    state.players[id] = { playerId: id, username: id, zones, flags: {} };
  }
  if (swapped) {
    state.stadium = createCard({ instanceId: 900, name: 'Distortion World', supertype: 'Trainer', subtypes: ['Stadium'], type: 'Stadium', trainerType: 'Stadium', text: DW, ownerId: 'p1' });
    state.zoneRoles = { p1: true, p2: true };
  }
  state.turn = { player: 'p1', number: 4, phase: 'main' };
  return state;
}

const run = (state, command, rng = createRng(7)) => applyCommand(state, command, rng);
const play = (state, payload = {}, playerId = 'p1') => run(state, { type: 'playTrainer', playerId, payload: { instanceId: 50, ...payload } });
const attach = (state, targetInstanceId) => run(state, { type: 'attachCard', playerId: 'p1', payload: { instanceId: 40, targetInstanceId } });
const choose = (res, selection, rng) =>
  run(res.state, { type: 'resolveChoice', playerId: res.state.pendingChoice.player, payload: { choiceId: res.state.pendingChoice.choiceId, selection } }, rng);
const ok = (res) => {
  assert.equal(res.error, null, `${res.error}: ${res.reason || ''}`);
  return res;
};
const focusChoice = (res, { player = 'p1', prompt, options }) => {
  const choice = res.state.pendingChoice;
  assert.equal(choice?.source, 'zoneFocus', 'a focus prompt is open');
  assert.equal(choice.player, player);
  assert.equal(choice.prompt, prompt);
  assert.deepEqual(choice.options.map((o) => o.instanceId), options);
  return choice;
};
const ids = (state, pid, zone) => state.players[pid].zones[zone].filter((c) => !c.attachedTo).map((c) => c.instanceId);
const card = (state, pid, instanceId) =>
  [...state.players[pid].zones.active, ...state.players[pid].zones.bench].find((c) => c.instanceId === instanceId);
const damage = (state, pid, instanceId) => card(state, pid, instanceId)?.damage || 0;
const conditions = (state, pid, instanceId) => listConditions(card(state, pid, instanceId));
const poisoned = (instanceId) => {
  const pokemon = mon(instanceId);
  addCondition(pokemon, 'Poisoned');
  return pokemon;
};

test('Switch (30th Celebration 127): with 2 fighters the player picks which goes to the Active Spot; the reserve comes onto the Bench row (R9)', () => {
  const state = board({ p1: { active: [mon(10)], bench: [mon(11), mon(12)], hand: [trainer('Switch', SWITCH)] }, p2: { active: [mon(20)], bench: [mon(21)] } });
  const prompt = ok(play(state));
  focusChoice(prompt, { prompt: OWN_PROMPT, options: [11, 12] });
  assert.deepEqual(prompt.events, [], 'nothing has happened yet');
  const res = ok(choose(prompt, [12]));
  assert.equal(res.state.pendingChoice, null);
  assert.deepEqual(ids(res.state, 'p1', 'active'), [12], 'the chosen fighter is the Benched Pokémon now');
  assert.deepEqual(ids(res.state, 'p1', 'bench'), [11, 10], 'the reserve is an Active Pokémon now');
  assert.ok(res.events.some((e) => e.type === 'cardSwitched' && e.activeId === 12 && e.benchId === 10));
});

test('Switch (30th Celebration 127): ownActiveId names the fighter, no prompt; unplayable with no reserve', () => {
  const state = board({ p1: { active: [mon(10)], bench: [mon(11), mon(12)], hand: [trainer('Switch', SWITCH)] }, p2: { active: [mon(20)], bench: [mon(21)] } });
  const res = ok(play(state, { ownActiveId: 11 }));
  assert.equal(res.state.pendingChoice, null);
  assert.deepEqual(ids(res.state, 'p1', 'active'), [11]);
  const noReserve = board({ p1: { active: [], bench: [mon(11), mon(12)], hand: [trainer('Switch', SWITCH)] }, p2: { active: [mon(20)], bench: [mon(21)] } });
  const blocked = play(noReserve);
  assert.equal(blocked.error, 'No Benched Pokémon to switch with.');
  assert.equal(blocked.state, noReserve);
});

test('focus fields name an Active of the right side: anything else is invalid_focus_target and the state is unchanged', () => {
  const state = board({ p1: { active: [mon(10)], bench: [mon(11), mon(12)], hand: [trainer('Switch', SWITCH)] }, p2: { active: [mon(20)], bench: [mon(21), mon(22)] } });
  for (const payload of [{ ownActiveId: 10 }, { ownActiveId: 21 }, { opponentActiveId: 20 }, { opponentActiveId: 11 }, { ownActiveId: 999 }]) {
    const res = play(state, payload);
    assert.equal(res.error, 'invalid_focus_target', JSON.stringify(payload));
    assert.equal(res.state, state);
  }
  // A focus field that is not a card id at all never reaches the role check.
  for (const payload of [{ ownActiveId: 'x' }, { ownActiveId: '11' }, { opponentActiveId: {} }, { opponentActiveId: [21] }]) {
    const res = play(state, payload);
    assert.equal(res.error, 'bad_command', JSON.stringify(payload));
    assert.equal(res.state, state);
  }
});

test('row 39: Switch Cart (Astral Radiance 154) with one Basic fighter is applied to it without a prompt and heals 30 from it', () => {
  const state = board({
    p1: { active: [mon(10)], bench: [mon(11, { stage: 'Stage 1', damage: 60 }), mon(12, { damage: 60 })], hand: [trainer('Switch Cart', SWITCH_CART)] },
    p2: { active: [mon(20)], bench: [mon(21)] },
  });
  const res = ok(play(state));
  assert.equal(res.state.pendingChoice, null, 'the Stage 1 fighter is not a legal candidate');
  assert.deepEqual(ids(res.state, 'p1', 'active'), [12]);
  assert.equal(damage(res.state, 'p1', 12), 30);
  assert.equal(damage(res.state, 'p1', 11), 60);
  const noBasic = board({ p1: { active: [mon(10)], bench: [mon(11, { stage: 'Stage 1' })], hand: [trainer('Switch Cart', SWITCH_CART)] }, p2: { active: [mon(20)], bench: [mon(21)] } });
  assert.equal(play(noBasic).error, 'Your Active Pokémon must be a Basic Pokémon.');
});

test('Switch Cart (Astral Radiance 154) on a normal board switches a Basic Active and heals 30 from it; a Stage 1 Active cannot use it', () => {
  const state = board({ swapped: false, p1: { active: [mon(10, { damage: 60 })], bench: [mon(11)], hand: [trainer('Switch Cart', SWITCH_CART)] }, p2: { active: [mon(20)] } });
  const res = ok(play(state));
  assert.deepEqual(ids(res.state, 'p1', 'active'), [11]);
  assert.deepEqual(ids(res.state, 'p1', 'bench'), [10]);
  assert.equal(damage(res.state, 'p1', 10), 30);
  const stage1 = board({ swapped: false, p1: { active: [mon(10, { stage: 'Stage 1' })], bench: [mon(11)], hand: [trainer('Switch Cart', SWITCH_CART)] }, p2: { active: [mon(20)] } });
  assert.equal(play(stage1).error, 'Your Active Pokémon must be a Basic Pokémon.');
});

test("Boss's Orders (Ascended Heroes 256): the acting player picks which opposing fighter goes to the Active Spot; the reserve comes in", () => {
  const state = board({ p1: { active: [mon(10)], bench: [mon(11)], hand: [trainer('Boss’s Orders', BOSS, 'Supporter')] }, p2: { active: [mon(20)], bench: [mon(21), mon(22)] } });
  const prompt = ok(play(state));
  focusChoice(prompt, { prompt: OPPONENT_PROMPT, options: [21, 22] });
  const res = ok(choose(prompt, [22]));
  assert.deepEqual(ids(res.state, 'p2', 'active'), [22]);
  assert.deepEqual(ids(res.state, 'p2', 'bench'), [21, 20]);
});

test("row 34: Boss's Orders (Ascended Heroes 256) is unplayable when the opponent has no reserve", () => {
  const state = board({ p1: { active: [mon(10)], bench: [mon(11)], hand: [trainer('Boss’s Orders', BOSS, 'Supporter')] }, p2: { active: [], bench: [mon(21), mon(22)] } });
  const res = play(state);
  assert.equal(res.error, 'Opponent has no Benched Pokémon to switch.');
  assert.equal(res.state, state);
});

test('Counter Catcher (Paradox Rift 264): with more Prize cards remaining it gusts as Boss’s Orders; otherwise it is unplayable', () => {
  const state = board({ p1: { active: [mon(10)], bench: [mon(11)], hand: [trainer('Counter Catcher', COUNTER_CATCHER)] }, p2: { active: [mon(20)], bench: [mon(21), mon(22)] } });
  assert.equal(play(state).error, 'You must have more Prize cards remaining than your opponent.');
  state.players.p2.zones.prizes.pop();
  const prompt = ok(play(state));
  focusChoice(prompt, { prompt: OPPONENT_PROMPT, options: [21, 22] });
  const res = ok(choose(prompt, [21]));
  assert.deepEqual(ids(res.state, 'p2', 'active'), [21]);
});

test('Prime Catcher (Prismatic Evolutions 119): the player picks their own fighter first, then the opposing one', () => {
  const state = board({ p1: { active: [mon(10)], bench: [mon(11), mon(12)], hand: [trainer('Prime Catcher', PRIME_CATCHER)] }, p2: { active: [mon(20)], bench: [mon(21), mon(22)] } });
  const own = ok(play(state));
  focusChoice(own, { prompt: OWN_PROMPT, options: [11, 12] });
  const opponent = ok(choose(own, [12]));
  focusChoice(opponent, { prompt: OPPONENT_PROMPT, options: [21, 22] });
  const res = ok(choose(opponent, [21]));
  assert.equal(res.state.pendingChoice, null);
  assert.deepEqual(ids(res.state, 'p1', 'active'), [12]);
  assert.deepEqual(ids(res.state, 'p2', 'active'), [21]);
  assert.deepEqual(res.state.commandLog.map((c) => c.type), ['playTrainer', 'resolveChoice', 'resolveChoice']);
});

test('Repel (Mega Evolution 126): the acting player picks the outgoing opposing fighter; the reserve comes in', () => {
  const state = board({ p1: { active: [mon(10)], bench: [mon(11)], hand: [trainer('Repel', REPEL)] }, p2: { active: [mon(20)], bench: [mon(21), mon(22)] } });
  const prompt = ok(play(state));
  focusChoice(prompt, { prompt: OPPONENT_PROMPT, options: [21, 22] });
  const res = ok(choose(prompt, [22]));
  assert.deepEqual(ids(res.state, 'p2', 'active'), [22]);
  assert.deepEqual(ids(res.state, 'p2', 'bench'), [21, 20]);
});

test('R11: Escape Rope (Battle Styles 125) — each player picks their own outgoing fighter, the opponent first', () => {
  const state = board({ p1: { active: [mon(10)], bench: [mon(11), mon(12)], hand: [trainer('Escape Rope', ESCAPE_ROPE)] }, p2: { active: [mon(20)], bench: [mon(21), mon(22)] } });
  const opponentPick = ok(play(state));
  const choice = opponentPick.state.pendingChoice;
  assert.equal(choice.player, 'p2', 'the owner picks their own outgoing Active');
  assert.equal(choice.prompt, 'Escape Rope: Choose your Active Pokémon to switch out');
  assert.deepEqual(choice.options.map((o) => o.instanceId), [21, 22]);
  const ownPick = ok(choose(opponentPick, [22]));
  focusChoice(ownPick, { player: 'p1', prompt: OWN_PROMPT, options: [11, 12] });
  const res = ok(choose(ownPick, [11]));
  assert.deepEqual(ids(res.state, 'p2', 'active'), [22]);
  assert.deepEqual(ids(res.state, 'p2', 'bench'), [21, 20]);
  assert.deepEqual(ids(res.state, 'p1', 'active'), [11]);
  assert.deepEqual(ids(res.state, 'p1', 'bench'), [12, 10]);
});

test('R11: Escape Rope (Battle Styles 125) — a player with no reserve does not switch; the other still does', () => {
  const opponentEmpty = board({ p1: { active: [mon(10)], bench: [mon(11)], hand: [trainer('Escape Rope', ESCAPE_ROPE)] }, p2: { active: [], bench: [mon(21), mon(22)] } });
  const res = ok(play(opponentEmpty));
  assert.deepEqual(ids(res.state, 'p1', 'active'), [11]);
  assert.deepEqual(ids(res.state, 'p2', 'bench'), [21, 22], 'no reserve: no switch');
  const ownEmpty = board({ p1: { active: [], bench: [mon(11)], hand: [trainer('Escape Rope', ESCAPE_ROPE)] }, p2: { active: [mon(20)], bench: [mon(21)] } });
  const res2 = ok(play(ownEmpty));
  assert.deepEqual(ids(res2.state, 'p2', 'active'), [21]);
  assert.deepEqual(ids(res2.state, 'p1', 'bench'), [11]);
  const neither = board({ p1: { active: [], bench: [mon(11)], hand: [trainer('Escape Rope', ESCAPE_ROPE)] }, p2: { active: [], bench: [mon(21)] } });
  assert.equal(play(neither).error, 'No Benched Pokémon to switch with.');
});

test('R11: Escape Rope (Battle Styles 125) on a normal board is playable when only one player has a Benched Pokémon', () => {
  const opponentEmpty = board({ swapped: false, p1: { active: [mon(10)], bench: [mon(11)], hand: [trainer('Escape Rope', ESCAPE_ROPE)] }, p2: { active: [mon(20)] } });
  const res = ok(play(opponentEmpty));
  assert.deepEqual(ids(res.state, 'p1', 'active'), [11]);
  assert.deepEqual(ids(res.state, 'p2', 'active'), [20]);
  const ownEmpty = board({ swapped: false, p1: { active: [mon(10)], hand: [trainer('Escape Rope', ESCAPE_ROPE)] }, p2: { active: [mon(20)], bench: [mon(21)] } });
  const res2 = ok(play(ownEmpty));
  assert.deepEqual(ids(res2.state, 'p2', 'active'), [21]);
  assert.deepEqual(ids(res2.state, 'p1', 'active'), [10]);
});

test("row 40: Escape Rope (Battle Styles 125) — the opponent's answer resumes into \"switch your Active\": it is deferred behind a focus prompt, and cancelling restores the opponent's pick", () => {
  const state = board({ p1: { active: [mon(10)], bench: [mon(11), mon(12)], hand: [trainer('Escape Rope', ESCAPE_ROPE)] }, p2: { active: [mon(20)], bench: [mon(21), mon(22)] } });
  const opponentPick = ok(play(state));
  const original = opponentPick.state.pendingChoice;
  const deferred = ok(choose(opponentPick, [22]));
  focusChoice(deferred, { player: 'p1', prompt: OWN_PROMPT, options: [11, 12] });
  assert.deepEqual(deferred.events, [], "the opponent's answer has not run yet");
  assert.deepEqual(ids(deferred.state, 'p2', 'bench'), [21, 22]);
  const cancelled = ok(choose(deferred, []));
  assert.deepEqual(cancelled.events, []);
  assert.deepEqual(cancelled.state.pendingChoice, original, "the opponent's pick is open again");
  assert.deepEqual(ids(cancelled.state, 'p2', 'bench'), [21, 22]);
  assert.deepEqual(ids(cancelled.state, 'p1', 'bench'), [11, 12]);
});

test('row 37: Full Heal (Champion\'s Path 051) with 3 fighters and no Special Conditions — identical outcomes, no prompt', () => {
  const state = board({ p1: { active: [mon(10)], bench: [mon(11), mon(12), mon(13)], hand: [trainer('Full Heal', FULL_HEAL)] }, p2: { active: [mon(20)], bench: [mon(21)] } });
  const res = ok(play(state));
  assert.equal(res.state.pendingChoice, null);
  assert.ok(res.events.some((e) => e.type === 'trainerPlayed'));
});

test("row 38: Full Heal (Champion's Path 051) with 1 of 3 fighters Poisoned — outcomes differ, the prompt offers all 3", () => {
  const state = board({
    p1: { active: [mon(10)], bench: [mon(11), poisoned(12), mon(13)], hand: [trainer('Full Heal', FULL_HEAL)] },
    p2: { active: [mon(20)], bench: [mon(21)] },
  });
  const prompt = ok(play(state));
  focusChoice(prompt, { prompt: OWN_PROMPT, options: [11, 12, 13] });
  const cured = ok(choose(prompt, [12]));
  assert.deepEqual(conditions(cured.state, 'p1', 12), []);
  const wasted = ok(choose(prompt, [13]));
  assert.deepEqual(conditions(wasted.state, 'p1', 12), ['Poisoned'], 'a clean fighter is a legal, if useless, pick');
});

test('Hypnotoxic Laser (Plasma Storm 123): the acting player picks the opposing fighter; the prompt leaves the caller\'s RNG untouched', () => {
  const state = board({ p1: { active: [mon(10)], bench: [mon(11)], hand: [trainer('Hypnotoxic Laser', HYPNOTOXIC_LASER)] }, p2: { active: [mon(20)], bench: [mon(21), mon(22)] } });
  const rng = createRng(7, 2);
  const prompt = ok(play(state));
  focusChoice(prompt, { prompt: OPPONENT_PROMPT, options: [21, 22] });
  const viaCaller = applyCommand(state, { type: 'playTrainer', playerId: 'p1', payload: { instanceId: 50 } }, rng);
  assert.equal(viaCaller.state.pendingChoice?.source, 'zoneFocus');
  assert.equal(rng.cursor, 2, "the dry-runs' coin flips came from clones");
  assert.equal(viaCaller.state.rngCursor, state.rngCursor);
  const res = ok(choose(prompt, [22]));
  assert.ok(conditions(res.state, 'p2', 22).includes('Poisoned'));
  assert.deepEqual(conditions(res.state, 'p2', 21), []);
});

test('row 41: a coin flip across dry-runs (Hypnotoxic Laser, Plasma Storm 123) — the committed run uses the caller\'s RNG once; replaying the log reproduces flips and hash', () => {
  const initial = board({ p1: { active: [mon(10)], bench: [mon(11)], hand: [trainer('Hypnotoxic Laser', HYPNOTOXIC_LASER)] }, p2: { active: [mon(20)], bench: [mon(21), mon(22)] } });
  const rng = createRng(7);
  const prompt = ok(applyCommand(initial, { type: 'playTrainer', playerId: 'p1', payload: { instanceId: 50 } }, rng));
  assert.equal(rng.cursor, 0);
  const choice = prompt.state.pendingChoice;
  const answered = ok(applyCommand(prompt.state, { type: 'resolveChoice', playerId: 'p1', payload: { choiceId: choice.choiceId, selection: [21] } }, rng));
  const flips = answered.events.filter((e) => e.type === 'coinFlipped');
  assert.equal(flips.length, 1, 'one flip, from the committed run');
  assert.equal(rng.cursor, 1);
  assert.equal(answered.state.rngCursor, 1);
  assert.deepEqual(answered.state.commandLog.map((c) => c.type), ['playTrainer', 'resolveChoice']);

  const replayRng = createRng(7);
  let replay = initial;
  const replayEvents = [];
  for (const logged of answered.state.commandLog) {
    const step = ok(applyCommand(replay, logged, replayRng));
    replayEvents.push(...step.events);
    replay = step.state;
  }
  assert.equal(hashState(replay), hashState(answered.state));
  assert.deepEqual(replayEvents.filter((e) => e.type === 'coinFlipped'), flips);
});

test('R10: Team Yell Towel (Shining Fates 063) heals one chosen Active per side — own side first, then the opponent’s', () => {
  const state = board({
    p1: { active: [mon(10)], bench: [mon(11, { damage: 60 }), mon(12, { damage: 60 })], hand: [trainer('Team Yell Towel', TEAM_YELL_TOWEL)] },
    p2: { active: [mon(20)], bench: [mon(21, { damage: 60 }), mon(22, { damage: 20 })] },
  });
  const own = ok(play(state));
  focusChoice(own, { prompt: OWN_PROMPT, options: [11, 12] });
  const opponent = ok(choose(own, [11]));
  focusChoice(opponent, { prompt: OPPONENT_PROMPT, options: [21, 22] });
  const res = ok(choose(opponent, [21]));
  assert.deepEqual(
    [damage(res.state, 'p1', 11), damage(res.state, 'p1', 12), damage(res.state, 'p2', 21), damage(res.state, 'p2', 22)],
    [10, 60, 10, 20]
  );
});

test('Team Yell Towel (Shining Fates 063) on a normal board heals both Active Pokémon', () => {
  const state = board({
    swapped: false,
    p1: { active: [mon(10, { damage: 60 })], bench: [mon(11, { damage: 60 })], hand: [trainer('Team Yell Towel', TEAM_YELL_TOWEL)] },
    p2: { active: [mon(20, { damage: 60 })] },
  });
  const res = ok(play(state));
  assert.deepEqual([damage(res.state, 'p1', 10), damage(res.state, 'p2', 20), damage(res.state, 'p1', 11)], [10, 10, 60]);
});

test('R5: Nest Ball (Paldean Fates 084) with an empty Active Spot puts the Basic there', () => {
  const state = board({ p1: { active: [], bench: [mon(11), mon(12)], hand: [trainer('Nest Ball', NEST_BALL)] }, p2: { active: [mon(20)], bench: [mon(21)] } });
  state.players.p1.zones.deck.push(mon(30));
  const search = ok(play(state));
  assert.equal(search.state.pendingChoice?.source, 'Nest Ball', 'no focus prompt: nothing names the Active');
  const res = ok(choose(search, [30]));
  assert.deepEqual(ids(res.state, 'p1', 'active'), [30], 'the Active Spot is this side’s Bench');
  assert.deepEqual(ids(res.state, 'p1', 'bench'), [11, 12]);
});

test('R6: Float Stone (BREAKthrough 137) — the fighter holding it retreats for free; another fighter pays its own cost', () => {
  const floatStone = createCard({ instanceId: 41, name: 'Float Stone', supertype: 'Trainer', subtypes: ['Pokémon Tool'], isTool: true, attachedTo: 12, text: FLOAT_STONE });
  const state = board({
    p1: {
      active: [mon(10)],
      bench: [mon(11, { retreatCost: ['Colorless', 'Colorless'] }), basicEnergy(31, 11), basicEnergy(32, 11), mon(12, { retreatCost: ['Colorless', 'Colorless'] }), floatStone, basicEnergy(33, 12)],
    },
    p2: { active: [mon(20)], bench: [mon(21)] },
  });
  const retreat = (payload) => run(state, { type: 'retreat', playerId: 'p1', payload });
  focusChoice(ok(retreat({})), { prompt: OWN_PROMPT, options: [11, 12] });
  const free = ok(retreat({ ownActiveId: 12 }));
  assert.deepEqual(ids(free.state, 'p1', 'active'), [12]);
  assert.deepEqual(free.state.players.p1.zones.discard, [], 'no Retreat Cost');
  assert.deepEqual(free.state.players.p1.zones.active.map((c) => c.instanceId).sort(), [12, 33, 41], 'its attachments came along');
  const paid = ok(retreat({ ownActiveId: 11 }));
  assert.deepEqual(ids(paid.state, 'p1', 'active'), [11]);
  assert.deepEqual(paid.state.players.p1.zones.discard.map((c) => c.instanceId).sort(), [31, 32]);
});

test('Warp Energy (Crimson Invasion 123): "switch that Pokémon" is the fighter it was attached to — no prompt', () => {
  const state = board({ p1: { active: [mon(10)], bench: [mon(11), mon(12)], hand: [specialEnergy('Warp Energy', WARP_ENERGY)] }, p2: { active: [mon(20)], bench: [mon(21)] } });
  const res = ok(attach(state, 12));
  assert.equal(res.state.pendingChoice, null);
  assert.deepEqual(ids(res.state, 'p1', 'active'), [12]);
  assert.deepEqual(ids(res.state, 'p1', 'bench'), [11, 10]);
  assert.equal(card(res.state, 'p1', 40).attachedTo, 12);
});

test('Jet Energy (Surging Sparks 252) on the reserve: the player picks which fighter it switches with (R9)', () => {
  const state = board({ p1: { active: [mon(10)], bench: [mon(11), mon(12)], hand: [specialEnergy('Jet Energy', JET_ENERGY)] }, p2: { active: [mon(20)], bench: [mon(21)] } });
  const prompt = ok(attach(state, 10));
  focusChoice(prompt, { prompt: OWN_PROMPT, options: [11, 12] });
  const res = ok(choose(prompt, [12]));
  assert.deepEqual(ids(res.state, 'p1', 'active'), [12]);
  assert.deepEqual(ids(res.state, 'p1', 'bench'), [11, 10]);
  assert.equal(card(res.state, 'p1', 40).attachedTo, 10);
});

test('R9: Cyclone Energy (Skyridge 143) on a fighter — the acting player picks which opposing fighter goes out; the reserve comes in', () => {
  const state = board({ p1: { active: [mon(10)], bench: [mon(11), mon(12)], hand: [specialEnergy('Cyclone Energy', CYCLONE_ENERGY)] }, p2: { active: [mon(20)], bench: [mon(21), mon(22)] } });
  const prompt = ok(attach(state, 11));
  focusChoice(prompt, { prompt: OPPONENT_PROMPT, options: [21, 22] });
  const res = ok(choose(prompt, [22]));
  assert.deepEqual(ids(res.state, 'p2', 'active'), [22]);
  assert.deepEqual(ids(res.state, 'p2', 'bench'), [21, 20]);
  const onReserve = ok(attach(state, 10));
  assert.equal(onReserve.state.pendingChoice, null, 'attached to the Benched Pokémon: no switch');
  assert.deepEqual(ids(onReserve.state, 'p2', 'active'), [20]);
});

test('a board with no swapped side runs the reducer once, with the same result', () => {
  const state = board({ swapped: false, p1: { active: [mon(10)], bench: [mon(11), mon(12)], hand: [trainer('Switch', SWITCH)] }, p2: { active: [mon(20)] } });
  const command = { type: 'playTrainer', playerId: 'p1', payload: { instanceId: 50 } };
  let calls = 0;
  const counted = applyWithFocus(state, command, createRng(7), (s, c, r) => {
    calls += 1;
    return applyCommand(s, c, r);
  });
  assert.equal(calls, 1);
  const direct = applyCommand(state, command, createRng(7));
  assert.equal(hashState(counted.state), hashState(direct.state));
  assert.deepEqual(counted.events, direct.events);
  assert.deepEqual(counted.state.pendingChoice, direct.state.pendingChoice);
});

const DECK_ROWS = [
  [30, 'Mon', 'Pokemon', '', '1', 't', 't-1'],
  [5, 'Distortion World', 'Trainer', '', '2', 't', 't-2'],
  [5, 'Switch', 'Trainer', '', '3', 't', 't-3'],
];

test('row 42: undo after a focus prompt and its answer replays to the same states; undo itself never frames', () => {
  let state = createGameState({ gameId: 'dw-focus-undo', seed: 7, rulesEnabled: true, players: { p1: { username: 'a' }, p2: { username: 'b' } } });
  const rng = createRng(7);
  const step = (command) => {
    const res = ok(applyCommand(state, command, rng));
    state = res.state;
    return res;
  };
  for (const playerId of ['p1', 'p2']) {
    step({ type: 'loadDeck', playerId, payload: { deckData: DECK_ROWS } });
    const stats = state.players[playerId].zones.deck.map((c) => {
      if (c.name === 'Mon') return { syncInstance: c.syncInstance, hp: 100, stage: 'Basic', types: ['Lightning'] };
      if (c.name === 'Switch') return { syncInstance: c.syncInstance, text: SWITCH, trainerType: 'Item' };
      return { syncInstance: c.syncInstance, text: DW, trainerType: 'Stadium', subtypes: ['Stadium'] };
    });
    step({ type: 'cardStats', playerId, payload: { stats } });
  }
  step({ type: 'setup', playerId: 'p1', payload: { firstPlayerId: 'p1' } });
  const inHand = (playerId, name) => state.players[playerId].zones.hand.find((c) => c.name === name).instanceId;
  step({ type: 'moveCard', playerId: 'p1', payload: { instanceId: inHand('p1', 'Mon'), from: 'hand', to: 'active' } });
  step({ type: 'moveCard', playerId: 'p2', payload: { instanceId: inHand('p2', 'Mon'), from: 'hand', to: 'active' } });
  step({ type: 'moveCard', playerId: 'p1', payload: { instanceId: inHand('p1', 'Mon'), from: 'hand', to: 'bench' } });
  step({ type: 'moveCard', playerId: 'p1', payload: { instanceId: inHand('p1', 'Mon'), from: 'hand', to: 'bench' } });
  step({ type: 'playTrainer', playerId: 'p1', payload: { instanceId: inHand('p1', 'Distortion World') } });
  assert.deepEqual(state.zoneRoles, { p1: true, p2: true });
  const fighters = state.players.p1.zones.bench.map((c) => c.instanceId);
  const beforeRetreat = hashState(state);

  const prompt = step({ type: 'retreat', playerId: 'p1', payload: {} });
  focusChoice(prompt, { prompt: OWN_PROMPT, options: fighters });
  const prompted = hashState(state);
  step({ type: 'resolveChoice', playerId: 'p1', payload: { choiceId: state.pendingChoice.choiceId, selection: [fighters[1]] } });
  assert.deepEqual(state.players.p1.zones.active.map((c) => c.instanceId), [fighters[1]]);
  const answered = state;

  const undoOne = ok(applyCommand(answered, { type: 'undo', playerId: 'p1', payload: {} }, createRng(7)));
  assert.equal(hashState(undoOne.state), prompted, 'one step back: the focus prompt is open again');
  assert.equal(undoOne.state.pendingChoice?.source, 'zoneFocus');
  const undoBoth = ok(applyCommand(answered, { type: 'undo', playerId: 'p1', payload: { count: 2 } }, createRng(7)));
  assert.equal(hashState(undoBoth.state), beforeRetreat, 'two steps back: before the retreat');
  assert.deepEqual(undoBoth.events.map((e) => e.type), ['undo']);
});
