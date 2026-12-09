// Design 094 slice 2: Distortion World arriving and leaving, played through the reducer.
// Source: Distortion World, the user's scan of 2026-12-09 (unreleased Homebrew card, verbatim, design
// 094 header). Dragonite ex Not For You: the text quoted at rules/ability-combat.mjs
// stadiumEffectsPrevented (customhb set.json record of that ability). Mount Coronet: customhb-1216 text
// as quoted in customhb-pr355.test.mjs. Each test names the design's edge-case row it covers.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGameState, createPlayerZones, hashState } from '../state.mjs';
import { createCard } from '../cards.mjs';
import { createRng } from '../rng.mjs';
import { applyCommand } from '../reduce.mjs';

const DW =
  "While this Stadium is in play, each player's Bench is treated as their Active Spot, and each player's Active Spot is treated as their Bench. Any of a player's Benched Pokémon can attack any of their opponent's Benched Pokémon. Apply Weakness and Resistance for Benched Pokémon. If this card is played and either player has only 1 Pokémon in play, that player moves that Pokémon to their Bench. When this card leaves play and a player's Active Spot is empty, that player moves 1 of their Pokémon to the Active Spot.";
const NOT_FOR_YOU =
  'As long as this Pokémon is in play, prevent all effects of Stadium cards done to your opponent and their cards in play.';
const CORONET =
  "For as long as this Stadium is in play, each player turns all of their Prize cards face up. Once during each player's turn, that player may put 1 of their Prize cards into their hand, then put 1 card from their hand as a Prize card. When this Stadium is removed from play, each player shuffles all of their Prize cards into their deck. Then, each player puts that many cards from the top of their deck as Prize cards.";

const stadiumCard = (instanceId, name, text) =>
  createCard({ instanceId, name, supertype: 'Trainer', subtypes: ['Stadium'], type: 'Stadium', trainerType: 'Stadium', text, ownerId: 'p1' });
const mon = (instanceId, extra = {}) =>
  createCard({ instanceId, name: `Mon ${instanceId}`, supertype: 'Pokémon', stage: 'Basic', hp: 100, retreatCost: ['Colorless'], ...extra });
const energy = (instanceId, type, attachedTo) =>
  createCard({ instanceId, name: `Basic ${type} Energy`, supertype: 'Energy', subtypes: ['Basic'], energyType: type, attachedTo });
const notForYou = (instanceId) => mon(instanceId, { name: 'Dragonite ex', abilities: [{ name: 'Not For You', text: NOT_FOR_YOU }] });

/**
 * Physical zones per side: `{ active: [...cards], bench: [...cards], hand: [...] }`. p1 holds
 * Distortion World (id 900) and a plain Stadium (id 901) in hand unless `stadium` puts one in play.
 */
function board({ p1 = {}, p2 = {}, stadium = null, zoneRoles = {}, rulesEnabled = true } = {}) {
  const state = createGameState({ gameId: 'distortion-world', seed: 5, rulesEnabled });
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
  state.players.p1.zones.hand.push(stadiumCard(900, 'Distortion World', DW), stadiumCard(901, 'Plain Stadium', 'Each player draws nothing.'));
  if (stadium) {
    const card = state.players.p1.zones.hand.find((c) => c.instanceId === stadium);
    state.players.p1.zones.hand.splice(state.players.p1.zones.hand.indexOf(card), 1);
    state.stadium = card;
  }
  state.zoneRoles = { ...zoneRoles };
  state.turn = { player: 'p1', number: 4, phase: 'main' };
  return state;
}

const run = (state, command) => applyCommand(state, command, createRng(5));
const play = (state, instanceId) => run(state, { type: 'playTrainer', playerId: 'p1', payload: { instanceId } });
const choose = (res, selection) =>
  run(res.state, { type: 'resolveChoice', playerId: res.state.pendingChoice.player, payload: { choiceId: res.state.pendingChoice.choiceId, selection } });
const ids = (state, pid, zone) => state.players[pid].zones[zone].filter((c) => !c.attachedTo).map((c) => c.instanceId);
const card = (state, pid, instanceId) =>
  [...state.players[pid].zones.active, ...state.players[pid].zones.bench].find((c) => c.instanceId === instanceId);
const roleEvents = (events) => events.filter((e) => e.type === 'zoneRolesChanged').map((e) => [e.playerId, e.swapped]);
const ok = (res) => {
  assert.equal(res.error, null, `${res.error}: ${res.reason || ''}`);
  return res;
};

test('row 1: a Stadium that is not a role swap leaves zoneRoles empty and the state physical', () => {
  const state = board({ p1: { active: [mon(10)], bench: [mon(11)] }, p2: { active: [mon(20)] } });
  const res = ok(play(state, 901));
  assert.deepEqual(res.state.zoneRoles, {});
  assert.deepEqual(roleEvents(res.events), []);
  assert.equal('zoneFrame' in res.state, false);
  assert.equal('zoneFrameFlips' in res.state, false);
  assert.doesNotMatch(hashState(res.state), /roles:/);
  assert.deepEqual(ids(res.state, 'p2', 'active'), [20]);
});

test('rows 3 and 4: Distortion World played — a lone Pokémon moves to the Bench row; Active + 1 Benched does not move', () => {
  const state = board({ p1: { active: [mon(10)], bench: [mon(11)] }, p2: { active: [mon(20)] } });
  const res = ok(play(state, 900));
  assert.deepEqual(res.state.zoneRoles, { p1: true, p2: true });
  assert.deepEqual(roleEvents(res.events), [['p1', true], ['p2', true]]);
  assert.equal(res.state.pendingChoice, null, 'no prompt');
  // Row 3: p2's only Pokémon is on the Bench row; its Active Spot is empty.
  assert.deepEqual(ids(res.state, 'p2', 'active'), []);
  assert.deepEqual(ids(res.state, 'p2', 'bench'), [20]);
  assert.ok(res.events.some((e) => e.type === 'pokemonPromoted' && e.instanceId === 20 && e.playerId === 'p2'));
  // Row 4: p1's Benched Pokémon is the only fighter, the old Active is the reserve.
  assert.deepEqual(ids(res.state, 'p1', 'active'), [10]);
  assert.deepEqual(ids(res.state, 'p1', 'bench'), [11]);
  assert.ok(!res.events.some((e) => e.type === 'pokemonPromoted' && e.playerId === 'p1'));
  // R13: paragraph 2 is a move to the Active role; roles flipping in place is not.
  assert.equal(card(res.state, 'p2', 20).movedToActiveTurn, 4);
  assert.equal(card(res.state, 'p1', 11).movedToActiveTurn, undefined);
  assert.equal('zoneFrame' in res.state, false, 'the returned state is physical');
  assert.match(hashState(res.state), /\|roles:p1,p2$/);
});

test('row 5: Active + 5 Benched — five fighters, one reserve, nothing discarded', () => {
  const bench = [11, 12, 13, 14, 15].map((id) => mon(id));
  const state = board({ p1: { active: [mon(10)], bench }, p2: { active: [mon(20)], bench: [mon(21)] } });
  const res = ok(play(state, 900));
  assert.deepEqual(ids(res.state, 'p1', 'active'), [10]);
  assert.deepEqual(ids(res.state, 'p1', 'bench'), [11, 12, 13, 14, 15]);
  assert.deepEqual(res.state.players.p1.zones.discard.map((c) => c.instanceId), [], 'only the Stadium would be discarded');
});

test('row 6: the old Active is cleaned when it becomes Benched (R7)', () => {
  const old = mon(10, { specialCondition: 'Confused', poisoned: true, poisonCounters: 1, cannotAttackUntilTurn: 5, cannotRetreatUntilTurn: 5 });
  const state = board({ p1: { active: [old], bench: [mon(11)] }, p2: { active: [mon(20)], bench: [mon(21)] } });
  const res = ok(play(state, 900));
  const reserve = card(res.state, 'p1', 10);
  assert.equal(reserve.specialCondition, null);
  assert.equal(reserve.poisoned, undefined);
  assert.equal(reserve.poisonCounters, undefined);
  assert.equal(reserve.cannotAttackUntilTurn, undefined);
  assert.equal(reserve.cannotRetreatUntilTurn, undefined);
});

test('rows 7 and 11: replaced by another Stadium — fighters cleaned, no prompt, then the new Stadium applies', () => {
  const poisoned = mon(11, { poisoned: true, cannotAttackUntilTurn: 5 });
  const state = board({
    p1: { active: [mon(10)], bench: [poisoned, mon(12)] },
    p2: { active: [mon(20)], bench: [mon(21)] },
    stadium: 900,
    zoneRoles: { p1: true, p2: true },
  });
  state.players.p1.zones.hand.push(stadiumCard(902, 'Mount Coronet', CORONET));
  const res = ok(play(state, 902));
  assert.deepEqual(res.state.zoneRoles, {});
  assert.deepEqual(roleEvents(res.events), [['p1', false], ['p2', false]]);
  assert.equal(res.state.pendingChoice, null);
  assert.deepEqual(ids(res.state, 'p1', 'active'), [10], 'the reserve is the Active Pokémon again');
  assert.deepEqual(ids(res.state, 'p1', 'bench'), [11, 12]);
  assert.equal(card(res.state, 'p1', 11).poisoned, undefined);
  assert.equal(card(res.state, 'p1', 11).cannotAttackUntilTurn, undefined);
  assert.ok(!res.events.some((e) => e.type === 'pokemonPromoted'));
  assert.equal(res.state.prizeStadium?.instanceId, 902, 'Mount Coronet\'s own effect is in force');
  assert.doesNotMatch(hashState(res.state), /roles:/);
});

test('row 8: Distortion World leaves, Active Spot empty, 1 on the Bench — it moves to the Active Spot', () => {
  const state = board({
    p1: { active: [mon(10)], bench: [mon(11)] },
    p2: { active: [], bench: [mon(20)] },
    stadium: 900,
    zoneRoles: { p1: true, p2: true },
  });
  const res = ok(play(state, 901));
  assert.equal(res.state.pendingChoice, null);
  assert.deepEqual(ids(res.state, 'p2', 'active'), [20]);
  assert.deepEqual(ids(res.state, 'p2', 'bench'), []);
  assert.ok(res.events.some((e) => e.type === 'pokemonPromoted' && e.instanceId === 20));
});

test('row 9: Distortion World leaves, Active Spot empty, 2+ on the Bench — the owner gets the promote choice', () => {
  const state = board({
    p1: { active: [mon(10)], bench: [mon(11)] },
    p2: { active: [], bench: [mon(20), mon(21)] },
    stadium: 900,
    zoneRoles: { p1: true, p2: true },
  });
  const res = ok(play(state, 901));
  const choice = res.state.pendingChoice;
  assert.equal(choice?.source, 'promote');
  assert.equal(choice.player, 'p2');
  assert.deepEqual(choice.options.map((o) => o.instanceId), [20, 21]);
  assert.match(choice.prompt, /Active Spot is empty/);
  assert.notEqual(run(res.state, { type: 'draw', playerId: 'p1', payload: { count: 1 } }).error, null, 'the game waits on it');
  const done = ok(choose(res, [21]));
  assert.deepEqual(ids(done.state, 'p2', 'active'), [21]);
  assert.deepEqual(ids(done.state, 'p2', 'bench'), [20]);
});

test('row 10: Distortion World leaves and both players must pick — two promote choices in player order', () => {
  const state = board({
    p1: { active: [], bench: [mon(10), mon(11)] },
    p2: { active: [], bench: [mon(20), mon(21)] },
    stadium: 900,
    zoneRoles: { p1: true, p2: true },
  });
  const first = ok(play(state, 901));
  assert.equal(first.state.pendingChoice?.player, 'p1');
  const second = ok(choose(first, [11]));
  assert.equal(second.state.pendingChoice?.player, 'p2');
  assert.equal(second.state.pendingChoice.source, 'promote');
  const done = ok(choose(second, [20]));
  assert.equal(done.state.pendingChoice, null);
  assert.deepEqual(ids(done.state, 'p1', 'active'), [11]);
  assert.deepEqual(ids(done.state, 'p2', 'active'), [20]);
});

test('rows 13 and 51: roles stay frozen while a choice is open; events name physical zones (R16)', () => {
  // The Stadium is already gone; the retreat opens an Energy choice, so the leave transition waits.
  const fighter = mon(11);
  const state = board({
    p1: { active: [mon(10)], bench: [fighter, energy(30, 'Fire', 11), energy(31, 'Water', 11)] },
    p2: { active: [mon(20)], bench: [mon(21)] },
    zoneRoles: { p1: true },
  });
  const asked = ok(run(state, { type: 'retreat', playerId: 'p1', payload: {} }));
  assert.equal(asked.state.pendingChoice?.source, 'retreat');
  assert.deepEqual(asked.state.zoneRoles, { p1: true }, 'deferred while the choice is open');
  assert.deepEqual(roleEvents(asked.events), []);
  const done = ok(choose(asked, [30]));
  assert.deepEqual(done.state.zoneRoles, {});
  assert.deepEqual(roleEvents(done.events), [['p1', false]]);
  const paid = done.events.find((e) => e.type === 'cardMoved' && e.instanceId === 30);
  assert.equal(paid.from, 'bench', 'the Energy left the physical Bench row');
  // The fighter retreated into the Active Spot and the reserve came onto the Bench row.
  assert.deepEqual(ids(done.state, 'p1', 'active'), [11]);
  assert.deepEqual(ids(done.state, 'p1', 'bench'), [10]);
});

test('row 14: a Not For You holder in play — its opponent keeps normal roles, its own side is swapped (R17)', () => {
  const state = board({ p1: { active: [mon(10)], bench: [notForYou(15)] }, p2: { active: [mon(20)], bench: [mon(21)] } });
  const res = ok(play(state, 900));
  assert.deepEqual(res.state.zoneRoles, { p1: true });
  assert.deepEqual(roleEvents(res.events), [['p1', true]]);
  assert.deepEqual(ids(res.state, 'p2', 'active'), [20]);
});

test('row 15: the Not For You holder leaves play — the shielded side enters roles in the same tail', () => {
  const lone = mon(20, { poisoned: true });
  const state = board({
    p1: { active: [mon(10)], bench: [mon(11), notForYou(15)] },
    p2: { active: [lone] },
    stadium: 900,
    zoneRoles: { p1: true },
  });
  // The holder sits on p1's physical Bench row; the client names the physical zone.
  const res = ok(run(state, { type: 'moveCard', playerId: 'p1', payload: { instanceId: 15, from: 'bench', to: 'discard' } }));
  assert.ok(res.state.players.p1.zones.discard.some((c) => c.instanceId === 15), 'the holder left play');
  assert.equal(res.events.find((e) => e.type === 'cardMoved' && e.instanceId === 15)?.from, 'bench', 'row 51');
  assert.deepEqual(res.state.zoneRoles, { p1: true, p2: true });
  assert.deepEqual(roleEvents(res.events), [['p2', true]]);
  // Rows 3 and 6 apply: p2's lone Pokémon is cleaned and moves to the Bench row.
  assert.deepEqual(ids(res.state, 'p2', 'active'), []);
  assert.deepEqual(ids(res.state, 'p2', 'bench'), [20]);
  assert.equal(card(res.state, 'p2', 20).poisoned, undefined);
});

test('rows 16 and 51: a Not For You holder arrives — the newly shielded side leaves roles; events and log stay physical', () => {
  const fighter = mon(21, { poisoned: true });
  const state = board({
    p1: { active: [], bench: [mon(10)], hand: [notForYou(15)] },
    p2: { active: [mon(20)], bench: [fighter] },
    stadium: 900,
    zoneRoles: { p1: true, p2: true },
  });
  const res = ok(run(state, { type: 'moveCard', playerId: 'p1', payload: { instanceId: 15, from: 'hand', to: 'active' } }));
  assert.deepEqual(ids(res.state, 'p1', 'active'), [15], 'placed in the physical Active Spot (role-Bench)');
  assert.deepEqual(res.state.zoneRoles, { p1: true });
  assert.deepEqual(roleEvents(res.events), [['p2', false]]);
  assert.equal(res.state.pendingChoice, null, 'p2\'s Active Spot is occupied: no prompt');
  assert.equal(card(res.state, 'p2', 21).poisoned, undefined, 'row 7 applies: fighters are cleaned');
  const moved = res.events.find((e) => e.type === 'cardMoved' && e.instanceId === 15);
  assert.equal(moved.to, 'active', 'the event names the physical zone');
  const logged = res.state.commandLog.at(-1);
  assert.equal(logged.payload.to, 'active', 'the logged command names the physical zone');
});

test('row 17: with rules disabled the Stadium swaps nothing; turning rules off runs the leave transition (R18)', () => {
  const off = board({ p1: { active: [mon(10)] }, p2: { active: [mon(20)] }, rulesEnabled: false });
  const res = ok(run(off, { type: 'moveCard', playerId: 'p1', payload: { instanceId: 900, from: 'hand', to: 'stadium' } }));
  assert.equal(res.state.stadium?.instanceId, 900);
  assert.deepEqual(res.state.zoneRoles, {});
  assert.deepEqual(roleEvents(res.events), []);

  const swapped = board({
    p1: { active: [mon(10)], bench: [mon(11)] },
    p2: { active: [], bench: [mon(20)] },
    stadium: 900,
    zoneRoles: { p1: true, p2: true },
  });
  swapped.rulesEnabled = false;
  const left = ok(run(swapped, { type: 'draw', playerId: 'p1', payload: { count: 1 } }));
  assert.deepEqual(left.state.zoneRoles, {});
  assert.deepEqual(roleEvents(left.events), [['p1', false], ['p2', false]]);
  assert.deepEqual(ids(left.state, 'p2', 'active'), [20], 'row 8 applies');
});

test('undo after playing Distortion World replays to the pre-play state hash', () => {
  let state = createGameState({ gameId: 'dw-undo', seed: 7, rulesEnabled: true, players: { p1: { username: 'a' }, p2: { username: 'b' } } });
  const rng = createRng(7);
  const step = (command) => {
    const res = ok(applyCommand(state, command, rng));
    state = res.state;
    return res;
  };
  for (const playerId of ['p1', 'p2']) {
    step({ type: 'loadDeck', playerId, payload: { deckData: [[20, 'Mon', 'Pokemon', '', '1', 't', 't-1'], [20, 'Distortion World', 'Trainer', '', '2', 't', 't-2']] } });
    const stats = state.players[playerId].zones.deck.map((c) =>
      c.name === 'Mon'
        ? { syncInstance: c.syncInstance, hp: 100, stage: 'Basic', types: ['Lightning'] }
        : { syncInstance: c.syncInstance, text: DW, trainerType: 'Stadium', subtypes: ['Stadium'] }
    );
    step({ type: 'cardStats', playerId, payload: { stats } });
  }
  step({ type: 'setup', playerId: 'p1', payload: { firstPlayerId: 'p1' } });
  const inHand = (playerId, name) => state.players[playerId].zones.hand.find((c) => c.name === name).instanceId;
  step({ type: 'moveCard', playerId: 'p1', payload: { instanceId: inHand('p1', 'Mon'), from: 'hand', to: 'active' } });
  step({ type: 'moveCard', playerId: 'p2', payload: { instanceId: inHand('p2', 'Mon'), from: 'hand', to: 'active' } });
  step({ type: 'moveCard', playerId: 'p1', payload: { instanceId: inHand('p1', 'Mon'), from: 'hand', to: 'bench' } });
  const before = hashState(state);
  step({ type: 'playTrainer', playerId: 'p1', payload: { instanceId: inHand('p1', 'Distortion World') } });
  assert.deepEqual(state.zoneRoles, { p1: true, p2: true });
  const undone = step({ type: 'undo', playerId: 'p1', payload: {} });
  assert.equal(undone.events[0].type, 'undo');
  assert.equal(hashState(state), before);
  assert.deepEqual(state.zoneRoles, {});
});
