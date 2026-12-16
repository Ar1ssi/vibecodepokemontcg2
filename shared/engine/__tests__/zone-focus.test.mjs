// Design 094 slice 3: the derived focus of `activeOf`, the unfocused-read ledger, the never-prompt
// guard, and the attack-target prompt's RNG and replay discipline.
// Source: Distortion World, the user's scan of 2026-12-09 (unreleased Homebrew card, verbatim, design
// 094 header). Attack stubs print no card text.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGameState, createPlayerZones, hashState } from '../state.mjs';
import { createCard } from '../cards.mjs';
import { createRng } from '../rng.mjs';
import { applyCommand } from '../reduce.mjs';
import { applyWithFocus } from '../reduce/zone-focus.mjs';
import { GUARD_OFF, GUARD_THROW, setFocusGuardMode } from '../stack-guard.mjs';
import {
  activeOf,
  armActiveLedger,
  clearActiveFocus,
  disarmActiveLedger,
  forEachActive,
  setActiveFocus,
} from '../pokemon-in-play.mjs';

const DW =
  "While this Stadium is in play, each player's Bench is treated as their Active Spot, and each player's Active Spot is treated as their Bench. Any of a player's Benched Pokémon can attack any of their opponent's Benched Pokémon. Apply Weakness and Resistance for Benched Pokémon.";

const mon = (instanceId, extra = {}) =>
  createCard({ instanceId, name: `Mon ${instanceId}`, supertype: 'Pokémon', stage: 'Basic', hp: 200, ...extra });
const energy = (instanceId, attachedTo) =>
  createCard({ instanceId, name: 'Basic Fighting Energy', supertype: 'Energy', subtypes: ['Basic'], energyType: 'Fighting', attachedTo });
const player = (active, id = 'p1') => ({ playerId: id, zones: { active, bench: [] } });

test('derived focus: present — the focused Active is "the Active Pokémon"', () => {
  const side = player([mon(1), energy(9, 1), mon(2), mon(3)]);
  assert.equal(activeOf(side).instanceId, 1, 'no focus: the first Active');
  setActiveFocus(side, 2);
  assert.deepEqual(side.activeFocus, { id: 2, among: [1, 2, 3] }, 'roots only; the attached Energy is not an Active');
  assert.equal(activeOf(side).instanceId, 2);
  clearActiveFocus(side);
  assert.equal('activeFocus' in side, false);
  assert.equal(activeOf(side).instanceId, 1);
});

test('derived focus: newcomer — the focus left and a Pokémon not among the Actives came in (Option 3C)', () => {
  const side = player([mon(1), mon(2)]);
  setActiveFocus(side, 1);
  side.zones.active.splice(0, 1);
  side.zones.active.push(mon(7));
  assert.equal(activeOf(side).instanceId, 7, '"the new Active Pokémon" is the newcomer, not the other Active');
});

test('derived focus: vacated — the focus left and nothing replaced it, so there is no Active (edge row 36)', () => {
  const side = player([mon(1), mon(2)]);
  setActiveFocus(side, 1);
  side.zones.active.splice(0, 1);
  assert.equal(activeOf(side), null, 'later "Active" steps are skipped, as with an empty Active Spot today');
});

test('forEachActive visits every Active with the focus on it and puts the focus back (R12)', () => {
  const side = player([mon(1), mon(2), mon(3)]);
  setActiveFocus(side, 2);
  const before = side.activeFocus;
  const seen = [];
  forEachActive(side, (root) => seen.push([root.instanceId, activeOf(side).instanceId]));
  assert.deepEqual(seen, [[1, 1], [2, 2], [3, 3]]);
  assert.equal(side.activeFocus, before);
  const unfocused = player([mon(1), mon(2)]);
  forEachActive(unfocused, () => {});
  assert.equal('activeFocus' in unfocused, false, 'a side with no focus is left with none');
  const single = [];
  forEachActive(player([mon(5)]), (root) => single.push(root.instanceId));
  forEachActive(player([]), (root) => single.push(root));
  assert.deepEqual(single, [5, null], 'one Active or none: one visit, as today');
});

test('ledger: an unfocused read of a side with 2+ Actives is noted; focused reads and single Actives are not', () => {
  const many = player([mon(1), mon(2)], 'p1');
  const one = player([mon(3)], 'p2');
  activeOf(many);
  const idle = armActiveLedger();
  assert.deepEqual(disarmActiveLedger(idle).misses, [], 'nothing is noted before a ledger opens');
  const ledger = armActiveLedger();
  activeOf(one);
  setActiveFocus(many, 2);
  activeOf(many);
  clearActiveFocus(many);
  assert.deepEqual(disarmActiveLedger(armActiveLedger()).misses, [], 'an inner ledger holds its own reads');
  activeOf(many);
  activeOf(many);
  const closed = disarmActiveLedger(ledger);
  assert.deepEqual(closed.misses, ['p1']);
  assert.match(closed.firstSite, /zone-focus\.test\.mjs/);
});

// p1 and p2 swapped: physical Bench = fighters, Active Spot = reserve.
function swappedBoard({ p1Bench, p2Bench, p1Active = [mon(10)], p2Active = [mon(20)] }) {
  const state = createGameState({ gameId: 'zone-focus', seed: 11 });
  for (const [id, active, bench] of [['p1', p1Active, p1Bench], ['p2', p2Active, p2Bench]]) {
    const zones = createPlayerZones();
    for (let i = 0; i < 6; i++) zones.prizes.push(createCard({ instanceId: (id === 'p1' ? 600 : 700) + i, name: 'Prize', supertype: 'Trainer' }));
    for (let i = 0; i < 6; i++) zones.deck.push(createCard({ instanceId: (id === 'p1' ? 800 : 850) + i, name: 'Deck card', supertype: 'Trainer' }));
    zones.active.push(...active);
    zones.bench.push(...bench);
    state.players[id] = { playerId: id, username: id, zones, flags: {} };
  }
  state.stadium = createCard({ instanceId: 900, name: 'Distortion World', supertype: 'Trainer', subtypes: ['Stadium'], trainerType: 'Stadium', text: DW, ownerId: 'p1' });
  state.zoneRoles = { p1: true, p2: true };
  state.turn = { player: 'p1', number: 4, phase: 'main' };
  return state;
}

const jab = { name: 'Jab', cost: [], damage: 30 };

test('step 2: a never-prompt command that reads a multi-Active side unfocused throws in test runs, never in production (edge row 55)', () => {
  const state = swappedBoard({ p1Bench: [mon(11), mon(12)], p2Bench: [mon(21)] });
  const sloppy = (framedState) => {
    activeOf(framedState.players.p1);
    return { state: framedState, events: [], pendingChoice: null, error: null };
  };
  const reads = (state) => sloppy({ ...state, players: { ...state.players, p1: { ...state.players.p1, zones: { active: state.players.p1.zones.bench } } } });
  const previous = setFocusGuardMode(GUARD_THROW);
  try {
    assert.throws(() => applyWithFocus(state, { type: 'pass', playerId: 'p1', payload: {} }, null, reads), /read "the Active Pokémon" of p1 with no focus/);
    setFocusGuardMode(GUARD_OFF);
    assert.doesNotThrow(() => applyWithFocus(state, { type: 'pass', playerId: 'p1', payload: {} }, null, reads));
  } finally {
    setFocusGuardMode(previous);
  }
  // The real `pass` on this board visits every Active and does not throw.
  const passed = applyCommand(state, { type: 'pass', playerId: 'p1', payload: {} }, createRng(11));
  assert.equal(passed.error, null);
});

test('step 3: dry-runs never advance the caller\'s RNG; the prompt leaves its cursor where it was', () => {
  const confused = mon(11, { attacks: [jab], specialCondition: 'Confused' });
  const state = swappedBoard({ p1Bench: [confused], p2Bench: [mon(21), mon(22)] });
  const rng = createRng(11, 3);
  const res = applyCommand(state, { type: 'attack', playerId: 'p1', payload: { attackIndex: 0, attackerInstanceId: 11 } }, rng);
  assert.equal(res.error, null);
  assert.equal(res.state.pendingChoice?.source, 'zoneFocus');
  assert.equal(rng.cursor, 3, 'the Confusion flips of the dry-runs came from clones');
  assert.equal(res.state.rngCursor, state.rngCursor);
});

test('replaying the command log after a target prompt and its answer reproduces the same hash', () => {
  const confused = mon(11, { attacks: [jab], specialCondition: 'Confused' });
  const initial = swappedBoard({ p1Bench: [confused, mon(12)], p2Bench: [mon(21), mon(22), mon(23)] });
  const rng = createRng(11);
  const prompt = applyCommand(initial, { type: 'attack', playerId: 'p1', payload: { attackIndex: 0, attackerInstanceId: 11 } }, rng);
  const choice = prompt.state.pendingChoice;
  const answered = applyCommand(prompt.state, { type: 'resolveChoice', playerId: 'p1', payload: { choiceId: choice.choiceId, selection: [22] } }, rng);
  assert.equal(answered.error, null);
  assert.ok(answered.events.some((e) => e.type === 'coinFlipped' && e.source === 'Confused'), 'the committed run flipped');
  assert.deepEqual(answered.state.commandLog.map((c) => c.type), ['attack', 'resolveChoice'], 'the answer is logged, not the deferred attack');
  assert.equal(answered.state.stateVersion, 2);

  const replayRng = createRng(11);
  let replay = initial;
  for (const logged of answered.state.commandLog) {
    const step = applyCommand(replay, logged, replayRng);
    assert.equal(step.error, null, `${logged.type}: ${step.reason || ''}`);
    replay = step.state;
  }
  assert.equal(hashState(replay), hashState(answered.state));
  assert.equal(replay.rngCursor, answered.state.rngCursor);
});
