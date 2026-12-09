// Design 094 slice 3: attacking under Distortion World, played through the reducer.
// Source: Distortion World, the user's scan of 2026-12-09 (unreleased Homebrew card, verbatim, design
// 094 header); the user's ruling of the same day "Attacks should let you pick the target" (the
// attacker always picks; no prompt with exactly one target). Card texts are quoted from
// out/pkmn-pokemon-cards.json and each test names its row. Each test names the design's edge-case row.
// Boards start swapped: a side's physical Bench row holds its fighters (role-Active), its Active Spot
// holds the reserve (role-Bench).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGameState, createPlayerZones, hashState } from '../state.mjs';
import { createCard } from '../cards.mjs';
import { createRng } from '../rng.mjs';
import { applyCommand } from '../reduce.mjs';
import { evolvedView } from '../pokemon-in-play.mjs';

const DW =
  "While this Stadium is in play, each player's Bench is treated as their Active Spot, and each player's Active Spot is treated as their Bench. Any of a player's Benched Pokémon can attack any of their opponent's Benched Pokémon. Apply Weakness and Resistance for Benched Pokémon. If this card is played and either player has only 1 Pokémon in play, that player moves that Pokémon to their Bench. When this card leaves play and a player's Active Spot is empty, that player moves 1 of their Pokémon to the Active Spot.";

// Sandaconda VMAX, Chilling Reign 090: "{F} → Sand Pulse : 60 / This attack also does 20 damage to
// each of your opponent's Benched Pokémon. (Don't apply Weakness and Resistance for Benched Pokémon.)"
const SAND_PULSE = {
  name: 'Sand Pulse',
  cost: [],
  damage: 60,
  text: "This attack also does 20 damage to each of your opponent's Benched Pokémon. (Don't apply Weakness and Resistance for Benched Pokémon.)",
};
// Great Tusk ex, Scarlet & Violet 123: "{F} → Bedrock Breaker : 40 / Discard a Stadium in play."
const BEDROCK_BREAKER = { name: 'Bedrock Breaker', cost: [], damage: 40, text: 'Discard a Stadium in play.' };
// Jirachi V, Sword & Shield Promos SWSH299: "{P}{C} → Hypnostrike : 60 / Both Active Pokémon are now Asleep."
const HYPNOSTRIKE = { name: 'Hypnostrike', cost: [], damage: 60, text: 'Both Active Pokémon are now Asleep.' };
// Meowth ex, Perfect Order 121: "{C}{C}{C} → Tuck Tail : 60 / Put this Pokémon and all attached cards into your hand."
const TUCK_TAIL = { name: 'Tuck Tail', cost: [], damage: 60, text: 'Put this Pokémon and all attached cards into your hand.' };
const JAB = { name: 'Jab', cost: [], damage: 30 };

const mon = (instanceId, extra = {}) =>
  createCard({ instanceId, name: `Mon ${instanceId}`, supertype: 'Pokémon', stage: 'Basic', hp: 200, types: ['Colorless'], attacks: [JAB], ...extra });
const energy = (instanceId, attachedTo) =>
  createCard({ instanceId, name: 'Basic Fighting Energy', supertype: 'Energy', subtypes: ['Basic'], energyType: 'Fighting', attachedTo });
const distortionWorld = () =>
  createCard({ instanceId: 900, name: 'Distortion World', supertype: 'Trainer', subtypes: ['Stadium'], type: 'Stadium', trainerType: 'Stadium', text: DW, ownerId: 'p1' });

/**
 * Physical zones per side: `{ active: [...] (the reserve), bench: [...] (the fighters) }`.
 * Distortion World is in play and both sides are swapped unless `zoneRoles` says otherwise.
 */
function board({ p1 = {}, p2 = {}, zoneRoles = { p1: true, p2: true } } = {}) {
  const state = createGameState({ gameId: 'distortion-world-attack', seed: 7 });
  const sides = { p1, p2 };
  for (const id of ['p1', 'p2']) {
    const zones = createPlayerZones();
    for (let i = 0; i < 6; i++) zones.prizes.push(createCard({ instanceId: (id === 'p1' ? 600 : 700) + i, name: 'Prize', supertype: 'Trainer' }));
    for (let i = 0; i < 6; i++) zones.deck.push(createCard({ instanceId: (id === 'p1' ? 800 : 850) + i, name: 'Deck card', supertype: 'Trainer' }));
    zones.active.push(...(sides[id].active || []));
    zones.bench.push(...(sides[id].bench || []));
    state.players[id] = { playerId: id, username: id, zones, flags: {} };
  }
  state.stadium = distortionWorld();
  state.zoneRoles = { ...zoneRoles };
  state.turn = { player: 'p1', number: 4, phase: 'main' };
  return state;
}

const run = (state, command, rng = createRng(7)) => applyCommand(state, command, rng);
const attack = (state, payload, playerId = 'p1') => run(state, { type: 'attack', playerId, payload: { attackIndex: 0, ...payload } });
const choose = (res, selection) =>
  run(res.state, { type: 'resolveChoice', playerId: res.state.pendingChoice.player, payload: { choiceId: res.state.pendingChoice.choiceId, selection } });
const takePrizes = (res) => {
  const choice = res.state.pendingChoice;
  assert.equal(choice?.resumeToken?.effectType, 'prizes', 'a Prize pick follows the Knock Out');
  return ok(choose(res, choice.options.slice(0, choice.min).map((o) => o.instanceId)));
};
const ok = (res) => {
  assert.equal(res.error, null, `${res.error}: ${res.reason || ''}`);
  return res;
};
const ids = (state, pid, zone) => state.players[pid].zones[zone].filter((c) => !c.attachedTo).map((c) => c.instanceId);
const card = (state, pid, instanceId) =>
  [...state.players[pid].zones.active, ...state.players[pid].zones.bench].find((c) => c.instanceId === instanceId);
const damage = (state, pid, instanceId) => card(state, pid, instanceId)?.damage || 0;

test('row 2: malformed focus fields are rejected and the state is unchanged', () => {
  const state = board({
    p1: { active: [mon(10)], bench: [mon(11), mon(12)] },
    p2: { active: [mon(20)], bench: [mon(21), energy(29, 21), mon(22)] },
  });
  const cases = [
    [{ attackerInstanceId: 11, targetInstanceId: 'x' }, 'bad_command'],
    [{ attackerInstanceId: 11, targetInstanceId: 12 }, 'invalid_focus_target'], // own Pokémon
    [{ attackerInstanceId: 11, targetInstanceId: 20 }, 'invalid_focus_target'], // the opponent's reserve
    [{ attackerInstanceId: 11, targetInstanceId: 29 }, 'invalid_focus_target'], // an Energy, not a root
    [{ attackerInstanceId: 21, targetInstanceId: 22 }, 'invalid_focus_target'], // the opponent's Pokémon
    [{ targetInstanceId: 21 }, 'attacker_required'], // two fighters, none named
  ];
  for (const [payload, error] of cases) {
    const res = attack(state, payload);
    assert.equal(res.error, error, JSON.stringify(payload));
    assert.equal(res.state, state);
  }
});

test('row 12: Great Tusk ex Bedrock Breaker (Scarlet & Violet 123) discards Distortion World — the attack finishes under swapped roles, the transition runs in the tail (R16)', () => {
  const tusk = mon(11, { name: 'Great Tusk ex', types: ['Fighting'], attacks: [BEDROCK_BREAKER] });
  const weak = mon(21, { weakness: { type: 'Fighting', value: 2 } });
  const state = board({
    p1: { active: [mon(10)], bench: [tusk] },
    p2: { active: [mon(20)], bench: [weak] },
  });
  const res = ok(attack(state, { attackerInstanceId: 11 }));
  assert.equal(res.state.pendingChoice, null, 'one target: no prompt');
  assert.equal(damage(res.state, 'p2', 21), 80, 'Weakness applied to the fighter: the attack resolved under swapped roles');
  assert.equal(damage(res.state, 'p2', 20), 0);
  assert.equal(res.state.stadium, null);
  assert.deepEqual(res.state.zoneRoles, {});
  const order = res.events.map((e) => e.type);
  assert.ok(order.indexOf('zoneRolesChanged') > order.lastIndexOf('damageUpdated'), 'roles flip after the attack resolved');
  assert.ok(order.indexOf('zoneRolesChanged') > order.indexOf('turnStarted'), 'the turn ended under swapped roles; the tail ran after');
  assert.deepEqual(ids(res.state, 'p2', 'active'), [20], 'the reserve is the Active Pokémon again');
});

test('row 18: 1 fighter against 1 fighter — no prompt, a normal attack', () => {
  const state = board({ p1: { active: [mon(10)], bench: [mon(11)] }, p2: { active: [mon(20)], bench: [mon(21)] } });
  const res = ok(attack(state, {}));
  assert.equal(res.state.pendingChoice, null);
  assert.equal(damage(res.state, 'p2', 21), 30);
  assert.equal(damage(res.state, 'p2', 20), 0, 'the reserve is not the Defending Pokémon');
  assert.equal(res.state.turn.player, 'p2');
});

test('rows 19 and 20: no target against 3 fighters opens a cancellable choice; cancelling leaves the player free to attack', () => {
  const state = board({ p1: { active: [mon(10)], bench: [mon(11)] }, p2: { active: [mon(20)], bench: [mon(21), mon(22), mon(23)] } });
  const prompt = ok(attack(state, { attackerInstanceId: 11 }));
  const choice = prompt.state.pendingChoice;
  assert.equal(choice.player, 'p1', 'the attacker picks');
  assert.equal(choice.source, 'zoneFocus');
  assert.equal(choice.prompt, 'Choose the Pokémon to attack');
  assert.deepEqual(choice.options.map((o) => o.instanceId), [21, 22, 23]);
  assert.equal(choice.cancellable, true);
  assert.equal(choice.min, 0, 'an empty answer cancels, as every optional in-play pick');
  assert.deepEqual(Object.keys(choice.options[0]).sort(), ['instanceId', 'name', 'src', 'type'], 'options name Pokémon by id, no zone');
  assert.deepEqual(prompt.events, [], 'nothing has happened yet');
  assert.equal(prompt.state.turn.player, 'p1');
  assert.deepEqual([21, 22, 23].map((id) => damage(prompt.state, 'p2', id)), [0, 0, 0]);
  assert.equal(prompt.state.players.p1.flags.attackerAttacked, undefined);

  const cancelled = ok(choose(prompt, []));
  assert.equal(cancelled.state.pendingChoice, null);
  assert.deepEqual(cancelled.events, []);
  assert.equal(cancelled.state.turn.player, 'p1');
  assert.equal('activeFocus' in cancelled.state.players.p1, false);

  const again = ok(attack(cancelled.state, { attackerInstanceId: 11, targetInstanceId: 22 }));
  assert.equal(damage(again.state, 'p2', 22), 30);
  assert.equal(again.state.turn.player, 'p2');
});

test('row 19: the answer attacks the chosen fighter and the focus is gone once the attack closes', () => {
  const state = board({ p1: { active: [mon(10)], bench: [mon(11)] }, p2: { active: [mon(20)], bench: [mon(21), mon(22), mon(23)] } });
  const prompt = ok(attack(state, { attackerInstanceId: 11 }));
  const res = ok(choose(prompt, [23]));
  assert.deepEqual([21, 22, 23].map((id) => damage(res.state, 'p2', id)), [0, 0, 30]);
  assert.equal(res.state.pendingChoice, null);
  assert.equal('activeFocus' in res.state.players.p1, false);
  assert.equal('activeFocus' in res.state.players.p2, false);
  assert.ok(res.events.some((e) => e.type === 'attackExecuted' || e.type === 'damageUpdated'));
});

test('the attack focus lasts across the choice chain the attack opens and is gone when it closes — Salazzle ex Nasty Plot (Perfect Order 101)', () => {
  // "Search your deck for up to 2 cards and put them into your hand. Then, shuffle your deck."
  const nastyPlot = { name: 'Nasty Plot', cost: [], damage: 0, text: 'Search your deck for up to 2 cards and put them into your hand. Then, shuffle your deck.' };
  const state = board({
    p1: { active: [mon(10)], bench: [mon(11, { name: 'Salazzle ex', attacks: [nastyPlot] }), mon(12)] },
    p2: { active: [mon(20)], bench: [mon(21), mon(22)] },
  });
  const searching = ok(attack(state, { attackerInstanceId: 11, targetInstanceId: 22 }));
  assert.ok(searching.state.pendingChoice, 'the search is a choice');
  assert.equal(searching.state.players.p1.activeFocus?.id, 11, 'stored while the chain is open');
  assert.equal(searching.state.players.p2.activeFocus?.id, 22);
  const done = ok(choose(searching, searching.state.pendingChoice.options.slice(0, 1).map((o) => o.instanceId)));
  assert.equal(done.state.pendingChoice, null);
  assert.equal('activeFocus' in done.state.players.p1, false);
  assert.equal('activeFocus' in done.state.players.p2, false);
});

test('row 21: a second fighter cannot attack in a turn its player already attacked (R3)', () => {
  const state = board({ p1: { active: [mon(10)], bench: [mon(11), mon(12)] }, p2: { active: [mon(20)], bench: [mon(21)] } });
  state.players.p1.flags.attackerAttacked = true;
  const res = attack(state, { attackerInstanceId: 12, targetInstanceId: 21 });
  assert.equal(res.error, 'Already attacked this turn.');
  assert.equal(res.state, state);
});

test('row 22: the Pokémon in the Active Spot (the reserve) cannot attack without the from-the-Bench clause (R15)', () => {
  const state = board({ p1: { active: [mon(10)], bench: [mon(11)] }, p2: { active: [mon(20)], bench: [mon(21)] } });
  const res = attack(state, { attackerInstanceId: 10, targetInstanceId: 21 });
  assert.equal(res.error, 'invalid_focus_target');
  // Alakazam ex, Paldean Fates 215, Dimensional Hand: "This attack can be used even if this Pokémon is on the Bench."
  const hand = { name: 'Dimensional Hand', cost: [], damage: 120, text: 'This attack can be used even if this Pokémon is on the Bench.' };
  const withClause = board({ p1: { active: [mon(10, { name: 'Alakazam ex', attacks: [hand] })], bench: [mon(11)] }, p2: { active: [mon(20)], bench: [mon(21)] } });
  const used = ok(attack(withClause, { attackerInstanceId: 10, targetInstanceId: 21 }));
  assert.equal(damage(used.state, 'p2', 21), 120);
});

test('row 23: Weakness and Resistance apply to the target — Sand Pulse (Sandaconda VMAX, Chilling Reign 090) 60 → 120 / 30', () => {
  const attacker = () => mon(11, { name: 'Sandaconda VMAX', types: ['Fighting'], attacks: [SAND_PULSE] });
  const weak = board({
    p1: { active: [mon(10)], bench: [attacker()] },
    p2: { active: [mon(20)], bench: [mon(21, { weakness: { type: 'Fighting', value: 2 } }), mon(22)] },
  });
  assert.equal(damage(ok(attack(weak, { attackerInstanceId: 11, targetInstanceId: 21 })).state, 'p2', 21), 120);
  const resistant = board({
    p1: { active: [mon(10)], bench: [attacker()] },
    p2: { active: [mon(20)], bench: [mon(21, { resistance: { type: 'Fighting', value: -30 } }), mon(22)] },
  });
  assert.equal(damage(ok(attack(resistant, { attackerInstanceId: 11, targetInstanceId: 21 })).state, 'p2', 21), 30);
});

test('row 24: Sand Pulse (Sandaconda VMAX, Chilling Reign 090) — 60 to the target, 20 flat to the reserve only, 0 to the other fighters (R4)', () => {
  const state = board({
    p1: { active: [mon(10)], bench: [mon(11, { name: 'Sandaconda VMAX', types: ['Fighting'], attacks: [SAND_PULSE] })] },
    p2: {
      active: [mon(20, { weakness: { type: 'Fighting', value: 2 } })],
      bench: [mon(21), mon(22), mon(23)],
    },
  });
  const res = ok(attack(state, { attackerInstanceId: 11, targetInstanceId: 22 }));
  assert.equal(damage(res.state, 'p2', 22), 60);
  assert.equal(damage(res.state, 'p2', 20), 20, 'the reserve takes 20 with no Weakness');
  assert.equal(damage(res.state, 'p2', 21), 0);
  assert.equal(damage(res.state, 'p2', 23), 0);
});

test('rows 25 and 26: the last fighter Knocked Out with a reserve — the reserve moves to the Bench row automatically; the next turn starts with a fighter', () => {
  const state = board({
    p1: { active: [mon(10)], bench: [mon(11, { attacks: [{ name: 'Big Hit', cost: [], damage: 300 }] })] },
    p2: { active: [mon(20)], bench: [mon(21, { hp: 100 })] },
  });
  const res = takePrizes(ok(attack(state, { attackerInstanceId: 11 })));
  assert.equal(res.state.players.p1.zones.prizes.length, 5, 'the Prize was taken');
  assert.deepEqual(ids(res.state, 'p2', 'bench'), [20], 'the reserve is now the fighter');
  assert.deepEqual(ids(res.state, 'p2', 'active'), []);
  assert.equal(res.state.pendingChoice, null, 'no prompt');
  assert.equal(res.state.winner, null);
  assert.equal(res.state.turn.player, 'p2');
});

test('row 27: the last fighter Knocked Out with no reserve — that player loses', () => {
  const state = board({
    p1: { active: [mon(10)], bench: [mon(11, { attacks: [{ name: 'Big Hit', cost: [], damage: 300 }] })] },
    p2: { active: [], bench: [mon(21, { hp: 100 })] },
  });
  const res = ok(attack(state, { attackerInstanceId: 11 }));
  assert.equal(res.state.winner, 'p1');
  assert.equal(res.state.winReason, 'no Pokémon in play');
});

test('row 28: one of several fighters Knocked Out — no promotion, no prompt (R8)', () => {
  const state = board({
    p1: { active: [mon(10)], bench: [mon(11, { attacks: [{ name: 'Big Hit', cost: [], damage: 300 }] })] },
    p2: { active: [mon(20)], bench: [mon(21, { hp: 100 }), mon(22)] },
  });
  const res = takePrizes(ok(attack(state, { attackerInstanceId: 11, targetInstanceId: 21 })));
  assert.deepEqual(ids(res.state, 'p2', 'bench'), [22]);
  assert.deepEqual(ids(res.state, 'p2', 'active'), [20], 'the reserve stays');
  assert.ok(!res.events.some((e) => e.type === 'pokemonPromoted' || e.type === 'promotionChoiceRequested'));
  assert.equal(res.state.pendingChoice, null);
});

test('row 28: Meowth ex Tuck Tail (Perfect Order 121) with another fighter and no reserve — no promotion, no loss', () => {
  const meowth = mon(11, { name: 'Meowth ex', attacks: [TUCK_TAIL] });
  const state = board({
    p1: { active: [], bench: [meowth, mon(12)] },
    p2: { active: [mon(20)], bench: [mon(21)] },
  });
  const res = ok(attack(state, { attackerInstanceId: 11 }));
  assert.equal(damage(res.state, 'p2', 21), 60);
  assert.ok(res.state.players.p1.zones.hand.some((c) => c.instanceId === 11), 'Meowth ex went to the hand');
  assert.deepEqual(ids(res.state, 'p1', 'bench'), [12]);
  assert.equal(res.state.winner, null, 'p1 still has a Pokémon in play');
  assert.equal(res.state.pendingChoice, null);
});

test('row 29: an Asleep or Paralyzed fighter cannot attack; another fighter can; a Confused one flips for itself', () => {
  const state = board({
    p1: { active: [mon(10)], bench: [mon(11, { specialCondition: 'Asleep' }), mon(12, { specialCondition: 'Paralyzed' }), mon(13)] },
    p2: { active: [mon(20)], bench: [mon(21)] },
  });
  assert.match(attack(state, { attackerInstanceId: 11 }).error, /^Asleep/);
  assert.match(attack(state, { attackerInstanceId: 12 }).error, /^Paralyzed/);
  const res = ok(attack(state, { attackerInstanceId: 13 }));
  assert.equal(damage(res.state, 'p2', 21), 30);

  const confused = board({
    p1: { active: [mon(10)], bench: [mon(11), mon(12, { specialCondition: 'Confused' })] },
    p2: { active: [mon(20)], bench: [mon(21)] },
  });
  const flipped = ok(attack(confused, { attackerInstanceId: 12 }));
  const flip = flipped.events.find((e) => e.type === 'coinFlipped' && e.source === 'Confused');
  assert.equal(flip.instanceId, 12, 'only the attacker flips');
});

test('row 30: Checkup resolves every Poisoned and Burned fighter in Bench-row order; the reserve is untouched (R7, R12)', () => {
  const state = board({
    p1: {
      active: [mon(10, { damage: 10 })],
      bench: [mon(11, { poisoned: true }), mon(12, { burned: true }), mon(13, { poisoned: true })],
    },
    p2: { active: [mon(20)], bench: [mon(21, { poisoned: true }), mon(22)] },
  });
  const res = ok(run(state, { type: 'pass', playerId: 'p1', payload: {} }));
  const checkup = res.events.filter((e) => e.type === 'checkupDamage').map((e) => [e.instanceId, e.condition, e.damage]);
  assert.deepEqual(checkup, [[11, 'Poisoned', 10], [12, 'Burned', 20], [13, 'Poisoned', 10], [21, 'Poisoned', 10]]);
  assert.equal(damage(res.state, 'p1', 10), 10, 'the reserve takes no Checkup damage');
  assert.ok(!res.events.some((e) => e.instanceId === 10));
  assert.equal('activeFocus' in res.state.players.p1, false);
});

test('R10: Jirachi V Hypnostrike (Sword & Shield Promos SWSH299) — "both Active Pokémon" are the attacker and the Defending Pokémon', () => {
  const state = board({
    p1: { active: [mon(10)], bench: [mon(11, { name: 'Jirachi V', attacks: [HYPNOSTRIKE] }), mon(12)] },
    p2: { active: [mon(20)], bench: [mon(21), mon(22)] },
  });
  const res = ok(attack(state, { attackerInstanceId: 11, targetInstanceId: 22 }));
  assert.equal(damage(res.state, 'p2', 22), 60);
  // The turn's Checkup may wake them again; the attack put exactly these two to sleep.
  const slept = res.events.filter((e) => e.type === 'specialConditionUpdated' && e.condition === 'Asleep').map((e) => e.instanceId);
  assert.deepEqual(slept.sort(), [11, 22]);
});

test('row 50: a repeated attack and a repeated focus answer are both rejected', () => {
  const state = board({ p1: { active: [mon(10)], bench: [mon(11)] }, p2: { active: [mon(20)], bench: [mon(21), mon(22)] } });
  const prompt = ok(attack(state, { attackerInstanceId: 11 }));
  const command = { type: 'resolveChoice', playerId: 'p1', payload: { choiceId: prompt.state.pendingChoice.choiceId, selection: [21] } };
  const answered = ok(run(prompt.state, command));
  assert.equal(run(answered.state, command).error, 'no_pending_choice');
  const repeat = attack(answered.state, { attackerInstanceId: 11, targetInstanceId: 21 });
  assert.notEqual(repeat.error, null, 'the turn is over and p1 has attacked');
  assert.equal(repeat.state, answered.state);
});

test('row 54: evolved fighters and an evolved reserve — no stack-guard report; the attack reads the top cards', () => {
  const evolution = (instanceId, attachedTo, extra) =>
    createCard({ instanceId, supertype: 'Pokémon', stage: 'Stage 1', attachedTo, ...extra });
  const state = board({
    p1: {
      active: [mon(10), evolution(15, 10, { name: 'Reserve Evo', hp: 250 })],
      bench: [mon(11, { attacks: [] }), evolution(16, 11, { name: 'Sandaconda VMAX', hp: 320, types: ['Fighting'], attacks: [SAND_PULSE] })],
    },
    p2: {
      active: [mon(20), evolution(25, 20, { name: 'Their Reserve Evo', hp: 250 })],
      bench: [mon(21, { types: ['Colorless'] }), evolution(26, 21, { name: 'Weak Evo', hp: 300, weakness: { type: 'Fighting', value: 2 } }), mon(22, { poisoned: true })],
    },
  });
  const res = ok(attack(state, { attackerInstanceId: 11, targetInstanceId: 21 }));
  assert.equal(damage(res.state, 'p2', 21), 120, 'Weakness from the top card');
  assert.equal(damage(res.state, 'p2', 20), 20);
  assert.equal(evolvedView(res.state.players.p2.zones.bench, card(res.state, 'p2', 21)).name, 'Weak Evo');
  const passed = ok(run(res.state, { type: 'pass', playerId: 'p2', payload: {} }));
  assert.ok(passed.events.some((e) => e.type === 'checkupDamage' && e.instanceId === 22));
});

test('R17: a shielded side keeps one Active; a swapped attacker targets it, and the shielded attacker picks among swapped fighters', () => {
  const state = board({
    p1: { active: [mon(10)], bench: [mon(11), mon(12)] },
    p2: { active: [mon(20)], bench: [mon(21)] },
    zoneRoles: { p1: true },
  });
  const res = ok(attack(state, { attackerInstanceId: 12 }));
  assert.equal(damage(res.state, 'p2', 20), 30, 'p2 is not swapped: its Active Spot Pokémon is the Defending Pokémon');
  assert.equal(attack(state, { attackerInstanceId: 12, targetInstanceId: 21 }).error, 'invalid_focus_target');

  const back = board({
    p1: { active: [mon(10)], bench: [mon(11), mon(12)] },
    p2: { active: [mon(20)], bench: [mon(21)] },
    zoneRoles: { p1: true },
  });
  back.turn = { player: 'p2', number: 5, phase: 'main' };
  const prompt = ok(attack(back, {}, 'p2'));
  assert.deepEqual(prompt.state.pendingChoice.options.map((o) => o.instanceId), [11, 12]);
  const hit = ok(choose(prompt, [11]));
  assert.equal(damage(hit.state, 'p1', 11), 30);
  assert.equal(damage(hit.state, 'p1', 10), 0);
});

test('row 1 guard: with no swapped side an attack is today\'s attack, with no focus left behind', () => {
  const state = board({ p1: { active: [mon(10)], bench: [mon(11)] }, p2: { active: [mon(20)], bench: [mon(21)] }, zoneRoles: {} });
  state.stadium = null;
  const res = ok(attack(state, {}));
  assert.equal(damage(res.state, 'p2', 20), 30);
  assert.equal('activeFocus' in res.state.players.p1, false);
  assert.doesNotMatch(hashState(res.state), /roles:/);
});
