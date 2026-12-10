// Design 094 slice 5: placement and capacity under Distortion World, played through the reducer
// (R5 as ruled by the user — "active spot. if the active spot is full, make the effect of that card
// fail" — R8 and R14; edge rows 43 and 44).
// Source: Distortion World, the user's scan of 2026-12-09 (unreleased Homebrew card, verbatim, design
// 094 header). Trainer texts are quoted from out/pkmn-trainer-cards.json, Pokémon texts from
// out/pkmn-pokemon-cards.json, Clefable from the Homebrew set.json; each test names its row.
// Boards start swapped: a side's physical Bench row holds its fighters (role-Active), its Active Spot
// holds the reserve (role-Bench), which is where a Pokémon put "onto your Bench" goes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGameState, createPlayerZones } from '../state.mjs';
import { createCard } from '../cards.mjs';
import { createRng } from '../rng.mjs';
import { applyCommand } from '../reduce.mjs';
import { viewFor } from '../view.mjs';
import { frameState } from '../zone-roles.mjs';
import { activeLimitOfSide, benchLimitFor, benchLimitOfSide, sideContextFor } from '../rules/ability-combat.mjs';

const DW =
  "While this Stadium is in play, each player's Bench is treated as their Active Spot, and each player's Active Spot is treated as their Bench. Any of a player's Benched Pokémon can attack any of their opponent's Benched Pokémon. Apply Weakness and Resistance for Benched Pokémon.";

// Nest Ball, Paldean Fates 084.
const NEST_BALL = 'Search your deck for a Basic Pokémon and put it onto your Bench. Then, shuffle your deck.';
// Buddy-Buddy Poffin, Temporal Forces 144.
const POFFIN = 'Search your deck for up to 2 Basic Pokémon with 70 HP or less and put them onto your Bench. Then, shuffle your deck.';
// Penny, Paldean Fates 239.
const PENNY = 'Put 1 of your Basic Pokémon and all attached cards into your hand.';
// Erika’s Invitation, 151 203.
const ERIKA =
  'Your opponent reveals their hand, and you put a Basic Pokémon you find there onto your opponent’s Bench. If you put a Pokémon onto their Bench in this way, switch in that Pokémon to the Active Spot.';
// Lt. Surge, Gym Heroes 101.
const LT_SURGE =
  'You can play this card only if you have at least 1 Basic Pokémon card in your hand. Put a Basic Pokémon card from your hand into play as your Active Pokémon. Put your old Active Pokémon onto your Bench. (You can’t play this card if your Bench is full.)';
// Sky Field, Roaring Skies 89.
const SKY_FIELD =
  'Each player can have 8 Pokémon on his or her Bench. (When this card leaves play, each player discards Benched Pokémon until he or she has 5 Pokémon on the Bench. The owner of this card discards first.)';
// Rillaboom V, Shining Fates SV105: "{G} → Forest Feast / Search your deck for up to 2 Basic {G}
// Pokémon and put them onto your Bench. Then, shuffle your deck." (cost left out: not under test)
const FOREST_FEAST = {
  name: 'Forest Feast',
  cost: [],
  damage: 0,
  text: 'Search your deck for up to 2 Basic {G} Pokémon and put them onto your Bench. Then, shuffle your deck.',
};
// Clefable (Homebrew set.json, Baton Pass): "Switch this Pokémon with 1 of your Benched Pokémon.
// Transfer all attached cards from this Pokémon to the new Active Pokémon." (cost left out)
const BATON_PASS = {
  name: 'Baton Pass',
  cost: [],
  damage: 0,
  text: 'Switch this Pokémon with 1 of your Benched Pokémon. Transfer all attached cards from this Pokémon to the new Active Pokémon.',
};
// Miraidon ex, Paldean Fates 243, Tandem Unit.
const TANDEM_UNIT =
  'Once during your turn, you may search your deck for up to 2 Basic {L} Pokémon and put them onto your Bench. Then, shuffle your deck.';
// Minior, Celestial Storm 83, Falling Star.
const FALLING_STAR =
  "Once during your turn (before your attack), if this Pokémon is in your hand and your Bench isn't full, you may move your Active Pokémon to your Bench and play this Pokémon as your new Active Pokémon.";
// Sudowoodo, Guardians Rising 66, Roadblock.
const ROADBLOCK =
  "Your opponent can't have more than 4 Benched Pokémon. If they have 5 or more Benched Pokémon, they discard Benched Pokémon until they have 4 Pokémon on the Bench. If more than one effect changes the number of Benched Pokémon allowed, use the smaller number.";

const OWN_PROMPT = 'Choose which of your Pokémon this applies to';

const mon = (instanceId, extra = {}) =>
  createCard({ instanceId, name: `Mon ${instanceId}`, supertype: 'Pokémon', stage: 'Basic', hp: 60, types: ['Colorless'], retreatCost: ['Colorless'], enteredPlayTurn: 1, ...extra });
const monsFrom = (first, count) => Array.from({ length: count }, (_, i) => mon(first + i));
const trainer = (name, text, trainerType = 'Item', instanceId = 50) =>
  createCard({ instanceId, name, supertype: 'Trainer', type: 'Trainer', trainerType, text });
const stadium = (instanceId, name, text, ownerId = 'p1') =>
  createCard({ instanceId, name, supertype: 'Trainer', subtypes: ['Stadium'], type: 'Stadium', trainerType: 'Stadium', text, ownerId });
const ability = (name, text) => ({ abilities: [{ name, type: 'Ability', text }] });

/**
 * Physical zones per side: `{ active: [...] (the reserve), bench: [...] (the fighters), hand, deck }`.
 * Distortion World is in play and both sides are swapped unless `swapped` is false.
 */
function board({ p1 = {}, p2 = {}, swapped = true } = {}) {
  const state = createGameState({ gameId: 'distortion-world-placement', seed: 7 });
  const sides = { p1, p2 };
  for (const id of ['p1', 'p2']) {
    const zones = createPlayerZones();
    for (let i = 0; i < 6; i++) zones.prizes.push(createCard({ instanceId: (id === 'p1' ? 600 : 700) + i, name: 'Prize', supertype: 'Trainer' }));
    for (let i = 0; i < 6; i++) zones.deck.push(createCard({ instanceId: (id === 'p1' ? 800 : 850) + i, name: 'Deck card', supertype: 'Trainer' }));
    zones.deck.push(...(sides[id].deck || []));
    zones.active.push(...(sides[id].active || []));
    zones.bench.push(...(sides[id].bench || []));
    zones.hand.push(...(sides[id].hand || []));
    state.players[id] = { playerId: id, username: id, zones, flags: {} };
  }
  if (swapped) {
    state.stadium = stadium(900, 'Distortion World', DW);
    state.zoneRoles = { p1: true, p2: true };
  }
  state.turn = { player: 'p1', number: 4, phase: 'main' };
  return state;
}

const run = (state, command, rng = createRng(7)) => applyCommand(state, command, rng);
const play = (state, playerId = 'p1') => run(state, { type: 'playTrainer', playerId, payload: { instanceId: 50 } });
const fromHand = (state, instanceId, to) => run(state, { type: 'moveCard', playerId: 'p1', payload: { instanceId, from: 'hand', to } });
const useAbility = (state, instanceId) => run(state, { type: 'useAbility', playerId: 'p1', payload: { instanceId, abilityIndex: 0 } });
const attack = (state, payload = {}) => run(state, { type: 'attack', playerId: 'p1', payload: { attackIndex: 0, ...payload } });
const choose = (res, selection) =>
  run(res.state, { type: 'resolveChoice', playerId: res.state.pendingChoice.player, payload: { choiceId: res.state.pendingChoice.choiceId, selection } });
const ok = (res) => {
  assert.equal(res.error, null, `${res.error}: ${res.reason || ''}`);
  return res;
};
const ids = (state, pid, zone) => state.players[pid].zones[zone].filter((c) => !c.attachedTo).map((c) => c.instanceId);
const optionIds = (res) => res.state.pendingChoice.options.map((o) => o.instanceId);
const deckIds = (state, pid) => state.players[pid].zones.deck.map((c) => c.instanceId);

test('R14: under the role frame the Bench (the Active Spot) holds one and the Active row keeps the Bench limit; outside it, today', () => {
  const state = board({ p1: { active: [mon(10)], bench: [mon(11)] }, p2: { active: [mon(20)], bench: [mon(21)] } });
  const framed = frameState(state);
  assert.equal(benchLimitOfSide(sideContextFor(framed, 'p1')), 1, 'the reserve slot');
  assert.equal(activeLimitOfSide(sideContextFor(framed, 'p1')), 5, 'the Bench row');
  assert.equal(benchLimitFor(framed, 'p2'), 1);
  assert.equal(benchLimitFor(state, 'p1'), 5, 'the stored, physical state is not framed');
  assert.equal(activeLimitOfSide(sideContextFor(state, 'p1')), 1);
  const normal = board({ p1: { active: [mon(10)] }, p2: { active: [mon(20)] }, swapped: false });
  assert.equal(benchLimitOfSide(sideContextFor(normal, 'p1')), 5);
  assert.equal(activeLimitOfSide(sideContextFor(normal, 'p1')), 1);
});

test('R14: Sudowoodo Roadblock (Guardians Rising 66) still lowers the Bench row to 4 under the swap', () => {
  const state = board({
    p1: { active: [mon(10)], bench: monsFrom(11, 4), hand: [mon(30)] },
    p2: { active: [mon(20)], bench: [mon(21, { name: 'Sudowoodo', ...ability('Roadblock', ROADBLOCK) })] },
  });
  assert.equal(activeLimitOfSide(sideContextFor(frameState(state), 'p1')), 4);
});

test('row 43: a Basic played from hand to the Active Spot (the Bench under the swap) — placed when it is empty, bench_full when the reserve is there', () => {
  const empty = board({ p1: { active: [], bench: monsFrom(11, 2), hand: [mon(30)] }, p2: { active: [mon(20)], bench: [mon(21)] } });
  const placed = ok(fromHand(empty, 30, 'active'));
  assert.deepEqual(ids(placed.state, 'p1', 'active'), [30]);
  assert.deepEqual(ids(placed.state, 'p1', 'bench'), [11, 12]);
  const moved = placed.events.find((e) => e.type === 'cardMoved' && e.instanceId === 30);
  assert.equal(moved.to, 'active', 'events name the physical zone');
  assert.equal(placed.state.commandLog.at(-1).payload.to, 'active', 'the logged command names the physical zone');

  const occupied = board({ p1: { active: [mon(10)], bench: monsFrom(11, 2), hand: [mon(30)] }, p2: { active: [mon(20)], bench: [mon(21)] } });
  const full = fromHand(occupied, 30, 'active');
  assert.equal(full.error, 'bench_full');
  assert.equal(full.state, occupied, 'state unchanged');
});

test('R5: a Pokémon cannot be put straight onto the Bench row (the Active Pokémon under the swap) while a fighter is there', () => {
  const two = board({ p1: { active: [mon(10)], bench: monsFrom(11, 2), hand: [mon(30)] }, p2: { active: [mon(20)], bench: [mon(21)] } });
  const fromTheHand = fromHand(two, 30, 'bench');
  assert.equal(fromTheHand.error, 'active_occupied', 'a Basic from hand goes to the Active Spot, never to the row');
  assert.equal(fromTheHand.state, two, 'state unchanged');
  const reserveToRow = run(two, { type: 'moveCard', playerId: 'p1', payload: { instanceId: 10, from: 'active', to: 'bench' } });
  assert.equal(reserveToRow.error, 'active_occupied', 'the reserve joins the row only by retreat, switch or promotion');
  assert.equal(reserveToRow.state, two);
});

test('row 44: evolving and attaching Energy or a Tool work on any Pokémon in play, with a reserve present and a full row', () => {
  const stage1 = (instanceId, from) => createCard({ instanceId, name: `Evo ${from}`, supertype: 'Pokémon', stage: 'Stage 1', evolvesFrom: `Mon ${from}`, hp: 120 });
  const energy = (instanceId) => createCard({ instanceId, name: 'Basic Psychic Energy', supertype: 'Energy', subtypes: ['Basic'], energyType: 'Psychic' });
  const tool = createCard({ instanceId: 43, name: 'Tool', supertype: 'Trainer', subtypes: ['Pokémon Tool'], isTool: true, trainerType: 'Pokémon Tool', text: 'The Pokémon this card is attached to gets +10 HP.' });
  const state = board({
    p1: { active: [mon(10)], bench: monsFrom(11, 5), hand: [stage1(40, 10), stage1(41, 11), energy(42), tool] },
    p2: { active: [mon(20)], bench: [mon(21)] },
  });
  const attach = (instanceId, targetInstanceId) => ok(run(state, { type: 'attachCard', playerId: 'p1', payload: { instanceId, targetInstanceId } }));
  const sitsOn = (res, zone, instanceId, host) => {
    const card = res.state.players.p1.zones[zone].find((c) => c.instanceId === instanceId);
    assert.equal(card?.attachedTo, host, `${instanceId} on ${host} in the physical ${zone}`);
  };
  sitsOn(attach(40, 10), 'active', 40, 10);
  sitsOn(attach(41, 11), 'bench', 41, 11);
  sitsOn(attach(42, 10), 'active', 42, 10);
  sitsOn(attach(42, 15), 'bench', 42, 15);
  sitsOn(attach(43, 10), 'active', 43, 10);
  const evolved = attach(41, 11);
  assert.deepEqual(ids(evolved.state, 'p1', 'bench'), [11, 12, 13, 14, 15], 'still five fighters');
  assert.deepEqual(ids(evolved.state, 'p1', 'active'), [10]);
});

test('R5: Nest Ball (Paldean Fates 084) with the reserve present fails through the existing bench_full rejection; nothing moves', () => {
  const state = board({
    p1: { active: [mon(10)], bench: monsFrom(11, 2), hand: [trainer('Nest Ball', NEST_BALL)], deck: [mon(30)] },
    p2: { active: [mon(20)], bench: [mon(21)] },
  });
  const res = play(state);
  assert.equal(res.error, 'bench_full');
  assert.equal(res.state, state, 'the card stays in hand, the deck is untouched');
  const normal = board({
    p1: { active: [mon(10)], bench: monsFrom(11, 5), hand: [trainer('Nest Ball', NEST_BALL)], deck: [mon(30)] },
    p2: { active: [mon(20)] },
    swapped: false,
  });
  assert.equal(play(normal).error, 'bench_full', 'the same path as a full Bench on a normal board');
});

test('R5: Nest Ball (Paldean Fates 084) with an empty Active Spot puts the Basic in the Active Spot', () => {
  const state = board({
    p1: { active: [], bench: monsFrom(11, 5), hand: [trainer('Nest Ball', NEST_BALL)], deck: [mon(30)] },
    p2: { active: [mon(20)], bench: [mon(21)] },
  });
  const search = ok(play(state));
  assert.equal(search.state.pendingChoice?.source, 'Nest Ball');
  const res = ok(choose(search, [30]));
  assert.deepEqual(ids(res.state, 'p1', 'active'), [30]);
  assert.deepEqual(ids(res.state, 'p1', 'bench'), [11, 12, 13, 14, 15]);
});

test('R5: Buddy-Buddy Poffin (Temporal Forces 144), "up to 2", places at most 1 — in the empty Active Spot — and fails with the reserve there', () => {
  const empty = board({
    p1: { active: [], bench: [mon(11)], hand: [trainer('Buddy-Buddy Poffin', POFFIN)], deck: [mon(30), mon(31)] },
    p2: { active: [mon(20)], bench: [mon(21)] },
  });
  const search = ok(play(empty));
  assert.equal(search.state.pendingChoice.max, 1, 'room for one');
  assert.equal(choose(search, [30, 31]).error, 'invalid_selection');
  const res = ok(choose(search, [30]));
  assert.deepEqual(ids(res.state, 'p1', 'active'), [30]);
  assert.ok(deckIds(res.state, 'p1').includes(31));
  const occupied = board({
    p1: { active: [mon(10)], bench: [mon(11)], hand: [trainer('Buddy-Buddy Poffin', POFFIN)], deck: [mon(30), mon(31)] },
    p2: { active: [mon(20)], bench: [mon(21)] },
  });
  assert.equal(play(occupied).error, 'bench_full');
});

test('R5: Rillaboom V Forest Feast (Shining Fates SV105) benches at most 1, into the empty Active Spot; with the reserve there it finds no room', () => {
  const rillaboom = () => mon(11, { name: 'Rillaboom V', attacks: [FOREST_FEAST] });
  const deck = () => [mon(30, { types: ['Grass'] }), mon(31, { types: ['Grass'] })];
  const empty = board({ p1: { active: [], bench: [rillaboom()], deck: deck() }, p2: { active: [mon(20)], bench: [mon(21)] } });
  const search = ok(attack(empty));
  assert.equal(search.state.pendingChoice.max, 1);
  const res = ok(choose(search, [30]));
  assert.deepEqual(ids(res.state, 'p1', 'active'), [30]);
  assert.deepEqual(ids(res.state, 'p1', 'bench'), [11]);

  const occupied = board({ p1: { active: [mon(10)], bench: [rillaboom()], deck: deck() }, p2: { active: [mon(20)], bench: [mon(21)] } });
  const none = ok(attack(occupied));
  assert.equal(none.state.pendingChoice, null, 'no search: no room');
  assert.deepEqual(ids(none.state, 'p1', 'active'), [10]);
  assert.deepEqual(ids(none.state, 'p1', 'bench'), [11]);
  assert.ok(deckIds(none.state, 'p1').includes(30) && deckIds(none.state, 'p1').includes(31), 'no card lost');
});

test('R5: Miraidon ex Tandem Unit (Paldean Fates 243) benches at most 1, into the empty Active Spot; with the reserve there it is refused', () => {
  const miraidon = () => mon(11, { name: 'Miraidon ex', ...ability('Tandem Unit', TANDEM_UNIT) });
  const deck = () => [mon(30, { types: ['Lightning'] }), mon(31, { types: ['Lightning'] })];
  const empty = board({ p1: { active: [], bench: [miraidon()], deck: deck() }, p2: { active: [mon(20)], bench: [mon(21)] } });
  const search = ok(useAbility(empty, 11));
  assert.equal(search.state.pendingChoice.max, 1);
  const res = ok(choose(search, [30]));
  assert.deepEqual(ids(res.state, 'p1', 'active'), [30]);

  const occupied = board({ p1: { active: [mon(10)], bench: [miraidon()], deck: deck() }, p2: { active: [mon(20)], bench: [mon(21)] } });
  // Design 075 slice 14 (no-effect plays): an Ability whose only effect puts a Pokémon onto the
  // Bench cannot be used with no room for it, like a to-Bench Trainer (compendium 1757).
  const refused = useAbility(occupied, 11);
  assert.equal(refused.error, 'This Ability would have no effect.');
  assert.deepEqual(ids(refused.state, 'p1', 'active'), [10]);
  assert.deepEqual(ids(refused.state, 'p1', 'bench'), [11]);
  assert.ok(deckIds(refused.state, 'p1').includes(30) && deckIds(refused.state, 'p1').includes(31));
});

test('R5: Minior Falling Star (Celestial Storm 83) — "your Bench isn\'t full" reads the reserve: refused with it there; with it empty one fighter goes to the Active Spot and the row stays at 5', () => {
  const minior = () => mon(30, { name: 'Minior', ...ability('Falling Star', FALLING_STAR) });
  const occupied = board({ p1: { active: [mon(9)], bench: monsFrom(11, 5), hand: [minior()] }, p2: { active: [mon(20)], bench: [mon(21)] } });
  assert.equal(useAbility(occupied, 30).error, 'Your Bench is full.');
  const empty = board({ p1: { active: [], bench: monsFrom(11, 5), hand: [minior()] }, p2: { active: [mon(20)], bench: [mon(21)] } });
  const ask = ok(useAbility(empty, 30));
  assert.equal(ask.state.pendingChoice.prompt, OWN_PROMPT);
  const res = ok(choose(ask, [12]));
  // Active push site trainer-steps selfBenchPlacementAbility (swapActive): one fighter leaves the row
  // as Minior joins it, and only with the reserve slot empty, so the row cannot grow.
  assert.deepEqual(ids(res.state, 'p1', 'active'), [12]);
  assert.deepEqual(ids(res.state, 'p1', 'bench'), [11, 13, 14, 15, 30]);
});

test('Active push sites: Lt. Surge (Gym Heroes 101) — the Basic replaces one fighter, which takes the empty Active Spot; with the reserve there it is skipped bench_full', () => {
  const empty = board({ p1: { active: [], bench: monsFrom(11, 5), hand: [trainer('Lt. Surge', LT_SURGE, 'Supporter'), mon(30)] }, p2: { active: [mon(20)], bench: [mon(21)] } });
  const ask = ok(play(empty));
  assert.equal(ask.state.pendingChoice.prompt, OWN_PROMPT);
  const res = ok(choose(ask, [11]));
  // trainer-steps putHandBasicAsActive: a swap, gated on the reserve slot being empty.
  assert.deepEqual(ids(res.state, 'p1', 'active'), [11]);
  assert.deepEqual(ids(res.state, 'p1', 'bench'), [12, 13, 14, 15, 30]);
  const occupied = board({ p1: { active: [mon(9)], bench: monsFrom(11, 5), hand: [trainer('Lt. Surge', LT_SURGE, 'Supporter'), mon(30)] }, p2: { active: [mon(20)], bench: [mon(21)] } });
  const skipped = ok(play(occupied));
  assert.ok(skipped.events.some((e) => e.type === 'effectStepSkipped' && e.reason === 'bench_full'));
  assert.deepEqual(ids(skipped.state, 'p1', 'bench'), [11, 12, 13, 14, 15]);
  assert.ok(skipped.state.players.p1.zones.hand.some((c) => c.instanceId === 30), 'the Basic stays in hand');
});

test("Active push sites: Erika's Invitation (151 203) — the Basic lands in the opponent's empty Active Spot, then swaps with a fighter: the row stays at 5; with the reserve there nothing is placed", () => {
  const empty = board({
    p1: { active: [mon(10)], bench: [mon(11)], hand: [trainer('Erika’s Invitation', ERIKA, 'Supporter')] },
    p2: { active: [], bench: monsFrom(21, 5), hand: [mon(30)] },
  });
  const pick = ok(play(empty));
  assert.deepEqual(optionIds(pick), [30]);
  const which = ok(choose(pick, [30]));
  assert.deepEqual(optionIds(which), [21, 22, 23, 24, 25], 'the acting player picks the outgoing fighter');
  const res = ok(choose(which, [21]));
  // trainer-steps switchBenchToActive: the newcomer enters the row as one fighter leaves it.
  assert.deepEqual(ids(res.state, 'p2', 'active'), [21]);
  assert.deepEqual(ids(res.state, 'p2', 'bench'), [22, 23, 24, 25, 30]);
  const occupied = board({
    p1: { active: [mon(10)], bench: [mon(11)], hand: [trainer('Erika’s Invitation', ERIKA, 'Supporter')] },
    p2: { active: [mon(29)], bench: monsFrom(21, 5), hand: [mon(30)] },
  });
  const none = ok(play(occupied));
  assert.equal(none.state.pendingChoice, null);
  assert.deepEqual(ids(none.state, 'p2', 'active'), [29]);
  assert.ok(none.state.players.p2.zones.hand.some((c) => c.instanceId === 30));
});

test('Active push sites: Clefable Baton Pass (Homebrew set.json) — attacker and reserve swap, the attachments follow; the row stays at 5', () => {
  const energy = createCard({ instanceId: 40, name: 'Basic Fairy Energy', supertype: 'Energy', subtypes: ['Basic'], energyType: 'Fairy', attachedTo: 11 });
  const state = board({
    p1: { active: [mon(9)], bench: [mon(11, { name: 'Clefable', attacks: [BATON_PASS] }), energy, ...monsFrom(12, 4)] },
    p2: { active: [mon(20)], bench: [mon(21)] },
  });
  const res = ok(attack(state, { attackerInstanceId: 11, targetInstanceId: 21 }));
  // attack-steps atkMoveAttachedToNewActive pushes attached cards only, never a Pokémon.
  assert.deepEqual(ids(res.state, 'p1', 'active'), [11]);
  assert.deepEqual(ids(res.state, 'p1', 'bench'), [12, 13, 14, 15, 9]);
  assert.equal(res.state.players.p1.zones.bench.find((c) => c.instanceId === 40)?.attachedTo, 9);
});

test('R8: Penny (Paldean Fates 239) takes one of several fighters — no replacement while another stays; the reserve is promoted only when the last one leaves', () => {
  const withReserve = board({ p1: { active: [mon(10)], bench: [mon(11), mon(12)], hand: [trainer('Penny', PENNY, 'Supporter')] }, p2: { active: [mon(20)], bench: [mon(21)] } });
  const res = ok(choose(ok(play(withReserve)), [11]));
  assert.deepEqual(ids(res.state, 'p1', 'bench'), [12], 'no promotion');
  assert.deepEqual(ids(res.state, 'p1', 'active'), [10], 'the reserve stays');

  const last = board({ p1: { active: [mon(10)], bench: [mon(11)], hand: [trainer('Penny', PENNY, 'Supporter')] }, p2: { active: [mon(20)], bench: [mon(21)] } });
  // trainer-steps promoteToActive: only into an empty row.
  const promoted = ok(choose(ok(play(last)), [11]));
  assert.deepEqual(ids(promoted.state, 'p1', 'bench'), [10]);
  assert.deepEqual(ids(promoted.state, 'p1', 'active'), []);
});

test('R8: Penny (Paldean Fates 239) with no reserve may take a fighter while another stays; a lone fighter with no reserve cannot be taken', () => {
  const two = board({ p1: { active: [], bench: [mon(11), mon(12)], hand: [trainer('Penny', PENNY, 'Supporter')] }, p2: { active: [mon(20)], bench: [mon(21)] } });
  const ask = ok(play(two));
  assert.deepEqual(optionIds(ask), [11, 12]);
  const res = ok(choose(ask, [11]));
  assert.deepEqual(ids(res.state, 'p1', 'bench'), [12]);
  const lone = board({ p1: { active: [], bench: [mon(11)], hand: [trainer('Penny', PENNY, 'Supporter')] }, p2: { active: [mon(20)], bench: [mon(21)] } });
  const skipped = ok(play(lone));
  assert.ok(skipped.events.some((e) => e.type === 'effectStepSkipped' && e.reason === 'no_pokemon'));
  const normal = board({ p1: { active: [mon(10)], hand: [trainer('Penny', PENNY, 'Supporter')] }, p2: { active: [mon(20)] }, swapped: false });
  assert.ok(ok(play(normal)).events.some((e) => e.reason === 'no_pokemon'), 'normal board: the lone Active cannot be taken, as before');
});

test('R14: Sky Field (Roaring Skies 89) replaced by Distortion World — the Bench row is trimmed to 5, the reserve is untouched', () => {
  const state = board({
    p1: { active: [mon(10)], bench: monsFrom(11, 7), hand: [stadium(50, 'Distortion World', DW)] },
    p2: { active: [mon(20)], bench: [mon(21)] },
    swapped: false,
  });
  state.stadium = stadium(901, 'Sky Field', SKY_FIELD, 'p2');
  const trim = ok(play(state));
  assert.deepEqual(trim.state.zoneRoles, { p1: true, p2: true });
  assert.equal(trim.state.pendingChoice?.source, 'Bench limit');
  assert.equal(trim.state.pendingChoice.min, 2);
  assert.deepEqual(optionIds(trim), [11, 12, 13, 14, 15, 16, 17], 'the fighters, not the reserve');
  const res = ok(choose(trim, [11, 12]));
  assert.deepEqual(ids(res.state, 'p1', 'bench'), [13, 14, 15, 16, 17]);
  assert.deepEqual(ids(res.state, 'p1', 'active'), [10]);
  assert.ok(res.state.players.p1.zones.discard.some((c) => c.instanceId === 11));
});

test('view: benchLimit stays physical (5) for a swapped side', () => {
  const state = board({ p1: { active: [mon(10)], bench: [mon(11)] }, p2: { active: [mon(20)], bench: [mon(21)] } });
  const view = viewFor(state, 'p1', { benchLimitFor });
  assert.equal(view.you.benchLimit, 5);
  assert.equal(view.them.benchLimit, 5);
});

test('a normal board is unchanged: Bench limit 5, a 6th Basic is bench_full, the Active Spot takes one', () => {
  const state = board({ p1: { active: [mon(10)], bench: monsFrom(11, 4), hand: [mon(30), mon(31)] }, p2: { active: [mon(20)] }, swapped: false });
  assert.equal(benchLimitFor(state, 'p1'), 5);
  const fifth = ok(fromHand(state, 30, 'bench'));
  assert.deepEqual(ids(fifth.state, 'p1', 'bench'), [11, 12, 13, 14, 30]);
  assert.equal(fromHand(fifth.state, 31, 'bench').error, 'bench_full');
  assert.equal(fromHand(state, 30, 'active').error, 'active_occupied');
});
