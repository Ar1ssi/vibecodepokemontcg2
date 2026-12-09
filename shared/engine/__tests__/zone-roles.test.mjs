// Design 094 slice 2: the role frame, the role-swap recognizer and the boundary checks.
// Card texts: Distortion World, the user's scans of 2026-12-09 (unreleased Homebrew card, verbatim,
// design 094 header); the PR 355 wording as quoted in I310 / design 094 (not in the repo verbatim);
// Dragonite ex Not For You as quoted at rules/ability-combat.mjs stadiumEffectsPrevented.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cloneGameState, createGameState, createPlayerZones, hashState } from '../state.mjs';
import { createCard } from '../cards.mjs';
import { validateCommandShape } from '../commands.mjs';
import { viewFor } from '../view.mjs';
import {
  eventFrameReader, flipSide, frameState, hasSwappedSide, translateCommandZones, translateEventZones, unframeDraft,
  withZoneFrame,
} from '../zone-roles.mjs';
import { isRoleSwapStadium, rolesImpliedFor, settleZoneRoles } from '../rules/zone-roles.mjs';
import { focusPassApplies } from '../reduce/zone-focus.mjs';

const DW_SCAN_2 =
  "While this Stadium is in play, each player's Bench is treated as their Active Spot, and each player's Active Spot is treated as their Bench. Any of a player's Benched Pokémon can attack any of their opponent's Benched Pokémon. Apply Weakness and Resistance for Benched Pokémon.";
const DW_SCAN_1 =
  "As long as this Stadium is in play, each players Bench is treated as their Active Spot, and their Active Spot is treated as their Bench. Any of their Benched Pokémon can attack any of their opponent's Benched Pokémon. Apply Weakness and Resistance for Benched Pokémon.";
// I310 / design 094: the PR 355 wording opens with this sentence.
const DW_PR355 = 'Neither Active Pokémon can attack or be attacked, unless the attack targets any Pokémon or Benched Pokémon.';
const NOT_FOR_YOU =
  'As long as this Pokémon is in play, prevent all effects of Stadium cards done to your opponent and their cards in play.';

const stadium = (text, extra = {}) =>
  createCard({ instanceId: 900, name: 'Distortion World', supertype: 'Trainer', subtypes: ['Stadium'], type: 'Stadium', trainerType: 'Stadium', text, ownerId: 'p1', ...extra });
const mon = (instanceId, extra = {}) =>
  createCard({ instanceId, name: `Mon ${instanceId}`, supertype: 'Pokémon', stage: 'Basic', hp: 100, ...extra });

function board({ swapped = {}, rulesEnabled = true, stadiumCard = stadium(DW_SCAN_2) } = {}) {
  const state = createGameState({ gameId: 'zone-roles', seed: 1, rulesEnabled });
  for (const [id, base] of [['p1', 10], ['p2', 20]]) {
    state.players[id] = { playerId: id, username: id, zones: createPlayerZones(), flags: {} };
    state.players[id].zones.active.push(mon(base));
    state.players[id].zones.bench.push(mon(base + 1), mon(base + 2));
  }
  state.turn = { player: 'p1', number: 3, phase: 'main' };
  state.stadium = stadiumCard;
  state.zoneRoles = { ...swapped };
  return state;
}
const ids = (cards) => cards.map((c) => c.instanceId);

test('recognizer: Distortion World second scan (user, 2026-12-09) swaps roles', () => {
  assert.equal(isRoleSwapStadium(stadium(DW_SCAN_2)), true);
  assert.equal(isRoleSwapStadium({ card: stadium(DW_SCAN_2) }), true, 'the Stadium slot wrapper');
  assert.equal(isRoleSwapStadium(stadium(DW_SCAN_2.replace(/'/g, '’'))), true, 'curly apostrophes');
});

test('recognizer: Distortion World first scan (user, 2026-12-09) swaps roles', () => {
  assert.equal(isRoleSwapStadium(stadium(DW_SCAN_1)), true);
});

test('recognizer: the PR 355 Distortion World wording (I310) is not recognised', () => {
  assert.equal(isRoleSwapStadium(stadium(DW_PR355)), false);
  assert.equal(isRoleSwapStadium(null), false);
  assert.equal(isRoleSwapStadium(stadium(DW_SCAN_2, { stadiumNegated: true })), false, 'Cloud Nine: no effects');
});

test('rolesImpliedFor: rules on and the Stadium reaching the side; Not For You shields the holder\'s opponent (R17, R18)', () => {
  const state = board();
  assert.equal(rolesImpliedFor(state, 'p1'), true);
  assert.equal(rolesImpliedFor(state, 'p2'), true);
  state.players.p1.zones.bench.push(mon(15, { name: 'Dragonite ex', abilities: [{ name: 'Not For You', text: NOT_FOR_YOU }] }));
  assert.equal(rolesImpliedFor(state, 'p1'), true, 'the holder\'s own side is not shielded');
  assert.equal(rolesImpliedFor(state, 'p2'), false, 'the holder\'s opponent is shielded');
  assert.equal(rolesImpliedFor(board({ rulesEnabled: false }), 'p1'), false);
  assert.equal(rolesImpliedFor(board({ stadiumCard: null }), 'p1'), false);
});

test('frame: hashState(unframe(frame(s))) === hashState(s), and framing mutates nothing stored', () => {
  const state = board({ swapped: { p1: true } });
  const before = hashState(state);
  const activeArray = state.players.p1.zones.active;
  const framed = frameState(state);
  assert.notEqual(framed, state);
  assert.equal(framed.players.p1.zones.active, state.players.p1.zones.bench, 'role-Active is the Bench row');
  assert.equal(framed.players.p1.zones.bench, activeArray, 'role-Bench is the Active Spot');
  assert.equal(framed.players.p2, state.players.p2, 'an unswapped side is shared');
  assert.deepEqual(framed.zoneFrame, { p1: true });
  assert.equal(state.players.p1.zones.active, activeArray);
  assert.equal(state.zoneFrame, undefined);
  unframeDraft(framed);
  assert.equal(hashState(framed), before);
  assert.equal(framed.zoneFrame, undefined);
  assert.deepEqual(ids(framed.players.p1.zones.active), [10]);
});

test('frame: with no swapped side frameState is the identity and withZoneFrame reads roles', () => {
  const state = board();
  assert.equal(hasSwappedSide(state), false);
  assert.equal(frameState(state), state);
  const swapped = board({ swapped: { p2: true } });
  assert.deepEqual(withZoneFrame(swapped, (s) => ids(s.players.p2.zones.active)), [21, 22]);
  assert.deepEqual(ids(swapped.players.p2.zones.active), [20], 'the stored state stays physical');
});

test('flipSide toggles one side and records where it flipped; unframeDraft drops focus when no choice is open', () => {
  const draft = board();
  draft.players.p1.activeFocus = { id: 11, among: [11, 12] };
  flipSide(draft, 'p1', { at: 3 });
  assert.deepEqual(draft.zoneFrame, { p1: true });
  assert.deepEqual(draft.zoneFrameFlips, [{ playerId: 'p1', at: 3 }]);
  assert.deepEqual(ids(draft.players.p1.zones.active), [11, 12]);
  unframeDraft(draft);
  assert.deepEqual(ids(draft.players.p1.zones.active), [10]);
  assert.equal(draft.zoneFrameFlips, undefined);
  assert.equal(draft.players.p1.activeFocus, undefined);
});

test('hash: a state without zoneRoles hashes as before; a swapped side joins the hash', () => {
  const state = board();
  const plain = hashState(state);
  delete state.zoneRoles;
  assert.equal(hashState(state), plain, 'absent and empty hash the same');
  assert.doesNotMatch(plain, /roles:/);
  state.zoneRoles = { p2: true, p1: true };
  assert.match(hashState(state), /\|roles:p1,p2$/);
  assert.equal(hashState(state, 'p1'), hashState(board(), 'p1'), 'the per-seat board hash (client boardHash) is unchanged');
});

test('cloneGameState copies zoneRoles and zoneFrame, independent of the source', () => {
  const state = { ...board({ swapped: { p1: true } }), zoneFrame: { p1: true } };
  const clone = cloneGameState(state);
  clone.zoneRoles.p2 = true;
  delete clone.zoneFrame.p1;
  assert.deepEqual(state.zoneRoles, { p1: true });
  assert.deepEqual(state.zoneFrame, { p1: true });
  const legacy = board();
  delete legacy.zoneRoles;
  assert.equal('zoneRoles' in cloneGameState(legacy), false, 'a state without the field clones without it');
});

test('translateCommandZones: a swapped side\'s payload zones map active <-> bench, and back', () => {
  const state = board({ swapped: { p1: true } });
  const cmd = { type: 'moveCard', playerId: 'p1', payload: { instanceId: 11, from: 'bench', to: 'discard' } };
  const framed = translateCommandZones(cmd, state);
  assert.deepEqual(framed.payload, { instanceId: 11, from: 'active', to: 'discard' });
  assert.deepEqual(translateCommandZones(framed, state), cmd, 'an involution');
  assert.deepEqual(cmd.payload.from, 'bench', 'the input is not mutated');
  const own = { type: 'moveCard', playerId: 'p2', payload: { instanceId: 21, from: 'bench', to: 'active' } };
  assert.equal(translateCommandZones(own, state), own, 'an unswapped side is untouched');
  const other = { type: 'moveCard', playerId: 'p2', payload: { instanceId: 10, zone: 'active', zoneId: 'bench' } };
  assert.deepEqual(translateCommandZones(other, state).payload, { instanceId: 10, zone: 'bench', zoneId: 'active' },
    'the side is the holder of instanceId');
  assert.equal(translateCommandZones({ type: 'pass', playerId: 'p1' }, state).payload, undefined);
});

test('translateEventZones: events map back by the frame they were pushed under (edge row 51)', () => {
  const state = board({ swapped: { p1: true } });
  const events = [
    { type: 'cardMoved', instanceId: 11, from: 'active', to: 'discard', playerId: 'p1' },
    { type: 'cardMoved', instanceId: 21, from: 'bench', to: 'hand', playerId: 'p2' },
    { type: 'zoneRolesChanged', playerId: 'p1', swapped: false },
    { type: 'cardMoved', instanceId: 12, from: 'bench', to: 'active', playerId: 'p1' },
  ];
  const reader = eventFrameReader({ p1: true }, [{ playerId: 'p1', at: 2 }], state);
  const out = translateEventZones(events, reader);
  assert.deepEqual(out[0], { ...events[0], from: 'bench' }, 'framed when pushed');
  assert.equal(out[1], events[1], 'unswapped side untouched');
  assert.deepEqual(out[3], events[3], 'after the flip the side is physical again');
  assert.equal(events[0].from, 'active', 'events are not mutated');
});

test('settleZoneRoles waits while a choice is open (R16)', () => {
  const draft = board();
  draft.pendingChoice = { player: 'p1', source: 'search' };
  const events = [];
  settleZoneRoles(draft, { events });
  assert.deepEqual(draft.zoneRoles, {});
  assert.deepEqual(events, []);
  draft.pendingChoice = null;
  settleZoneRoles(draft, { events });
  assert.deepEqual(draft.zoneRoles, { p1: true, p2: true });
  assert.deepEqual(draft.zoneFrame, { p1: true, p2: true });
});

test('commands: the focus fields are integers when present (edge row 2, shape half)', () => {
  const cmd = (type, payload) => validateCommandShape({ type, playerId: 'p1', payload });
  assert.equal(cmd('playTrainer', { instanceId: 1, ownActiveId: 'x' }).valid, false);
  assert.equal(cmd('playTrainer', { instanceId: 1, opponentActiveId: 1.5 }).valid, false);
  assert.equal(cmd('attack', { attackIndex: 0, attackerInstanceId: 'x' }).valid, false);
  assert.equal(cmd('attack', { attackIndex: 0, targetInstanceId: 'x' }).valid, false);
  assert.equal(cmd('attack', { attackIndex: 0, attackerInstanceId: 3, targetInstanceId: 4, ownActiveId: 3 }).valid, true);
  assert.equal(cmd('pass', {}).valid, true);
});

test('focusPassApplies: steps 1–2 of applyWithFocus', () => {
  const swapped = board({ swapped: { p1: true } });
  assert.equal(focusPassApplies(board(), { type: 'playTrainer', playerId: 'p1', payload: {} }), false, 'no swapped side');
  assert.equal(focusPassApplies(swapped, { type: 'undo', playerId: 'p1', payload: {} }), false);
  assert.equal(focusPassApplies(swapped, { type: 'pass', playerId: 'p1', payload: {} }), false);
  assert.equal(focusPassApplies(swapped, { type: 'playTrainer', playerId: 'p1', payload: {} }), true);
  swapped.pendingChoice = { player: 'p1', source: 'promote', resumeToken: { effectType: 'promote' } };
  assert.equal(focusPassApplies(swapped, { type: 'resolveChoice', playerId: 'p1', payload: {} }), false);
});

test('view: zoneRoles is sent, zones stay physical', () => {
  const view = viewFor(board({ swapped: { p1: true } }), 'p1');
  assert.deepEqual(view.zoneRoles, { p1: true });
  assert.deepEqual(ids(view.you.zones.active), [10]);
  assert.deepEqual(viewFor(board(), 'p2').zoneRoles, {});
});
