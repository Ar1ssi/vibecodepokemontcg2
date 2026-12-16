// Design 094 slice 4: switching, retreat and "moved to the Active Spot" under Distortion World,
// played through the reducer (the design's switching-attack table, one test per row; edge rows 31–35,
// 45–47; rulings R6, R13, R15) and the tail reads that name "the Active Pokémon" with no chooser (R12).
// Source: Distortion World, the user's scan of 2026-12-09 (unreleased Homebrew card, verbatim, design
// 094 header). Attack and Ability texts are quoted from out/pkmn-pokemon-cards.json (Tapu Fini-GX
// from out/pkmn-gx-cards.json, Hatterene from client/src/assets/custom-sets/customhb/set.json);
// each test names its corpus row.
// Boards start swapped: a side's physical Bench row holds its fighters (role-Active), its Active Spot
// holds the reserve (role-Bench).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGameState, createPlayerZones } from '../state.mjs';
import { createCard } from '../cards.mjs';
import { createRng } from '../rng.mjs';
import { applyCommand } from '../reduce.mjs';
import { addCondition, listConditions } from '../rules/special-conditions.mjs';

const DW =
  "While this Stadium is in play, each player's Bench is treated as their Active Spot, and each player's Active Spot is treated as their Bench. Any of a player's Benched Pokémon can attack any of their opponent's Benched Pokémon. Apply Weakness and Resistance for Benched Pokémon.";

const atk = (name, damage, text) => ({ name, cost: [], damage, text });
// Mega Zeraora ex, Mega Evolution Promos 089.
const ZEPTO_TURN = atk('Zepto Turn', 150, 'Switch this Pokémon with 1 of your Benched Pokémon.');
// Magnezone V, Lost Origin 175.
const MAGNETIC_TENSION = atk(
  'Magnetic Tension',
  0,
  "Switch 1 of your opponent's Benched Pokémon with their Active Pokémon. This attack does 40 damage to the new Active Pokémon."
);
// Kyogre ex, Scarlet & Violet Promos 178.
const WINDING_WAVES = atk(
  'Winding Waves',
  80,
  "You may switch out your opponent's Active Pokémon to the Bench. (Your opponent chooses the new Active Pokémon.)"
);
// Hisuian Goodra V, Lost Origin 187.
const SLIP_N_TRIP = atk("Slip-'n'-Trip", 60, 'Your opponent switches their Active Pokémon with 1 of their Benched Pokémon.');
// Blastoise-EX, Evolutions 21.
const RAPID_SPIN = atk(
  'Rapid Spin',
  30,
  'Switch this Pokémon with 1 of your Benched Pokémon. Then, your opponent switches his or her Active Pokémon with 1 of his or her Benched Pokémon.'
);
// Meowth ex, Perfect Order 121.
const TUCK_TAIL = atk('Tuck Tail', 60, 'Put this Pokémon and all attached cards into your hand.');
// Tapu Fini-GX, Burning Shadows SV92.
const TAPU_STORM = atk(
  'Tapu Storm-GX',
  0,
  "Shuffle your opponent's Active Pokémon and all cards attached to it into their deck. If your opponent has no Benched Pokémon, this attack does nothing. (You can't use more than 1 GX attack in a game.)"
);
// Mega Lopunny ex, Phantasmal Flames 128.
const GALE_THRUST = atk('Gale Thrust', '60+', 'If this Pokémon moved from your Bench to the Active Spot this turn, this attack does 170 more damage.');
// Alakazam ex, Paldean Fates 215.
const DIMENSIONAL_HAND = atk('Dimensional Hand', 120, 'This attack can be used even if this Pokémon is on the Bench.');
// Krookodile ex, Chaos Rising 055.
const CORNER = atk('Corner', 80, "During your opponent's next turn, the Defending Pokémon can't retreat.");
// Gengar, Perfect Order 050.
const MIND_JACK = atk('Mind Jack', '10+', "This attack does 30 more damage for each of your opponent's Benched Pokémon.");
// Buzzwole-GX, 30th Celebration 57.
const JET_PUNCH = atk(
  'Jet Punch',
  30,
  "This attack does 30 damage to 1 of your opponent's Benched Pokémon. (Don't apply Weakness and Resistance for Benched Pokémon.)"
);
// A stub with no text, for boards that only need a Knock Out.
const BIG_HIT = atk('Big Hit', 300, '');
const DAZE = atk('Daze', 10, "Your opponent's Active Pokémon is now Confused.");

const ability = (name, text) => ({ abilities: [{ name, type: 'Ability', text }] });
// Venusaur ex, Stellar Crown 001.
const TRANQUIL_FLOWER = ability(
  'Tranquil Flower',
  'Once during your turn, if this Pokémon is in the Active Spot, you may heal 60 damage from 1 of your Pokémon.'
);
// Zoroark, 30th Celebration 096.
const NIGHTTIME_BYWAY = ability('Nighttime Byway', "As long as this Pokémon is on your Bench, your Active Pokémon's Retreat Cost is {C}{C} less.");
// Cobalion ex, Chaos Rising 103.
const METAL_ROAD = ability(
  'Metal Road',
  'Once during your turn, when this Pokémon moves from your Bench to the Active Spot, you may use this Ability. Move any amount of {M} Energy from your other Pokémon to this Pokémon.'
);
// Hatterene, customhb-131 (set.json).
const MAGIC_BOUNCE = ability(
  'Magic Bounce',
  "This Pokémon can't be affected by any Special Condition. If an effect would make this Pokémon Asleep, Burned, Confused, Paralyzed, or Poisoned, your opponent's Active Pokémon is affected by that Special Condition instead."
);
// Mega Gengar ex, Mega Evolution Promos 073.
const SHADOWY_CONCEALMENT = ability(
  'Shadowy Concealment',
  "If 1 of your {D} Pokémon is Knocked Out by damage from an attack from your opponent's Pokémon ex, that player takes 1 fewer Prize card. The effect of Shadowy Concealment doesn't stack."
);

const mon = (instanceId, extra = {}) =>
  createCard({ instanceId, name: `Mon ${instanceId}`, supertype: 'Pokémon', stage: 'Basic', hp: 200, types: ['Colorless'], retreatCost: ['Colorless'], attacks: [atk('Jab', 30, '')], ...extra });
const energy = (instanceId, attachedTo, energyType = 'Metal') =>
  createCard({ instanceId, name: `Basic ${energyType} Energy`, supertype: 'Energy', subtypes: ['Basic'], energyType, attachedTo });
const withCondition = (pokemon, condition) => {
  addCondition(pokemon, condition);
  return pokemon;
};
const distortionWorld = (instanceId = 900) =>
  createCard({ instanceId, name: 'Distortion World', supertype: 'Trainer', subtypes: ['Stadium'], type: 'Stadium', trainerType: 'Stadium', text: DW, ownerId: 'p1' });

/**
 * Physical zones per side: `{ active: [...] (the reserve), bench: [...] (the fighters), hand }`.
 * Distortion World is in play and both sides are swapped unless `swapped` is false.
 */
function board({ p1 = {}, p2 = {}, swapped = true, turnPlayer = 'p1' } = {}) {
  const state = createGameState({ gameId: 'distortion-world-switching', seed: 7 });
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
    state.stadium = distortionWorld();
    state.zoneRoles = { p1: true, p2: true };
  }
  state.turn = { player: turnPlayer, number: 4, phase: 'main' };
  return state;
}

const run = (state, command, rng = createRng(7)) => applyCommand(state, command, rng);
const attack = (state, payload, playerId = 'p1') => run(state, { type: 'attack', playerId, payload: { attackIndex: 0, ...payload } });
const retreat = (state, payload = {}, playerId = 'p1') => run(state, { type: 'retreat', playerId, payload });
const useAbility = (state, instanceId, playerId = 'p1') => run(state, { type: 'useAbility', playerId, payload: { instanceId, abilityIndex: 0 } });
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
const conditions = (state, pid, instanceId) => listConditions(card(state, pid, instanceId));
const eventTypes = (res) => res.events.map((e) => e.type);

test('self-switch: Mega Zeraora ex Zepto Turn (Mega Evolution Promos 089) — the attacker swaps with the reserve, is cleaned, and can no longer be targeted', () => {
  const zeraora = withCondition(mon(11, { attacks: [ZEPTO_TURN] }), 'Poisoned');
  const state = board({ p1: { active: [mon(10)], bench: [zeraora, mon(12)] }, p2: { active: [mon(20)], bench: [mon(21)] } });
  const res = ok(attack(state, { attackerInstanceId: 11 }));
  assert.equal(damage(res.state, 'p2', 21), 150);
  assert.deepEqual(ids(res.state, 'p1', 'active'), [11], 'the attacker is the Benched Pokémon now');
  assert.deepEqual(ids(res.state, 'p1', 'bench'), [12, 10]);
  assert.deepEqual(conditions(res.state, 'p1', 11), [], 'a Pokémon that becomes Benched is cleaned (R7)');
  assert.equal(res.state.turn.player, 'p2');
  const reply = attack(res.state, { attackerInstanceId: 21, targetInstanceId: 11 }, 'p2');
  assert.equal(reply.error, 'invalid_focus_target', 'the Pokémon in the Active Spot cannot be picked (R2)');
});

test('row 33: Zepto Turn (Mega Evolution Promos 089) with an empty Active Spot — the attack resolves and the switch is skipped', () => {
  const state = board({ p1: { active: [], bench: [mon(11, { attacks: [ZEPTO_TURN] }), mon(12)] }, p2: { active: [mon(20)], bench: [mon(21)] } });
  const res = ok(attack(state, { attackerInstanceId: 11 }));
  assert.equal(damage(res.state, 'p2', 21), 150);
  assert.ok(res.events.some((e) => e.type === 'effectStepSkipped'));
  assert.deepEqual(ids(res.state, 'p1', 'active'), []);
  assert.deepEqual(ids(res.state, 'p1', 'bench'), [11, 12]);
});

test('gust and row 35: Magnezone V Magnetic Tension (Lost Origin 175) — the Defending Pokémon swaps with the reserve; the 40 lands on the newcomer with Weakness', () => {
  const magnezone = mon(11, { types: ['Lightning'], attacks: [MAGNETIC_TENSION] });
  const reserve = mon(20, { weakness: { type: 'Lightning', value: 2 } });
  const state = board({ p1: { active: [mon(10)], bench: [magnezone] }, p2: { active: [reserve], bench: [mon(21), mon(22)] } });
  const res = ok(attack(state, { attackerInstanceId: 11, targetInstanceId: 22 }));
  assert.deepEqual(ids(res.state, 'p2', 'active'), [22], 'the Defending Pokémon went to the Active Spot');
  assert.deepEqual(ids(res.state, 'p2', 'bench'), [21, 20]);
  assert.equal(damage(res.state, 'p2', 20), 80, '"the new Active Pokémon" is the newcomer: 40 ×2');
  assert.equal(damage(res.state, 'p2', 22), 0);
  assert.equal(damage(res.state, 'p2', 21), 0);
});

test('row 34: Magnetic Tension (Lost Origin 175) when the opponent has no reserve — no switch; the 40 lands on the Defending Pokémon, as with an empty Bench on a normal board', () => {
  const magnezone = mon(11, { types: ['Lightning'], attacks: [MAGNETIC_TENSION] });
  const state = board({ p1: { active: [mon(10)], bench: [magnezone] }, p2: { active: [], bench: [mon(21), mon(22)] } });
  const res = ok(attack(state, { attackerInstanceId: 11, targetInstanceId: 22 }));
  assert.ok(res.events.some((e) => e.type === 'effectStepSkipped'));
  assert.deepEqual(ids(res.state, 'p2', 'bench'), [21, 22]);
  assert.equal(damage(res.state, 'p2', 22), 40);
  assert.equal(damage(res.state, 'p2', 21), 0);

  const normal = board({ swapped: false, p1: { active: [magnezone] }, p2: { active: [mon(22)] } });
  assert.equal(damage(ok(attack(normal, {})).state, 'p2', 22), 40, 'the same as a normal board with an empty Bench');
});

test('forced out: Kyogre ex Winding Waves (Scarlet & Violet Promos 178) — the Defending Pokémon goes to the Active Spot; the reserve comes in', () => {
  const state = board({ p1: { active: [mon(10)], bench: [mon(11, { attacks: [WINDING_WAVES] })] }, p2: { active: [mon(20)], bench: [mon(21), mon(22)] } });
  const prompt = ok(attack(state, { attackerInstanceId: 11, targetInstanceId: 22 }));
  assert.equal(prompt.state.pendingChoice.prompt, "Winding Waves: Switch out your opponent's Active Pokémon?");
  const res = ok(choose(prompt, [prompt.state.pendingChoice.options[0].instanceId]));
  assert.equal(damage(res.state, 'p2', 22), 80);
  assert.deepEqual(ids(res.state, 'p2', 'active'), [22]);
  assert.deepEqual(ids(res.state, 'p2', 'bench'), [21, 20]);
});

test("forced out: Hisuian Goodra V Slip-'n'-Trip (Lost Origin 187) — the Defending Pokémon swaps with the reserve", () => {
  const state = board({ p1: { active: [mon(10)], bench: [mon(11, { attacks: [SLIP_N_TRIP] })] }, p2: { active: [mon(20)], bench: [mon(21), mon(22)] } });
  const res = ok(attack(state, { attackerInstanceId: 11, targetInstanceId: 22 }));
  assert.equal(damage(res.state, 'p2', 22), 60);
  assert.deepEqual(ids(res.state, 'p2', 'active'), [22]);
  assert.deepEqual(ids(res.state, 'p2', 'bench'), [21, 20]);
});

test('forced out: Blastoise-EX Rapid Spin (Evolutions 21) — attacker ↔ own reserve, then Defending ↔ opposing reserve', () => {
  const state = board({ p1: { active: [mon(10)], bench: [mon(11, { attacks: [RAPID_SPIN] }), mon(12)] }, p2: { active: [mon(20)], bench: [mon(21), mon(22)] } });
  const res = ok(attack(state, { attackerInstanceId: 11, targetInstanceId: 22 }));
  assert.equal(damage(res.state, 'p2', 22), 30);
  assert.deepEqual(ids(res.state, 'p1', 'active'), [11]);
  assert.deepEqual(ids(res.state, 'p1', 'bench'), [12, 10]);
  assert.deepEqual(ids(res.state, 'p2', 'active'), [22]);
  assert.deepEqual(ids(res.state, 'p2', 'bench'), [21, 20]);
  assert.equal(eventTypes(res).filter((t) => t === 'cardSwitched').length, 2);
});

test('attacker leaves play: Meowth ex Tuck Tail (Perfect Order 121) by the last fighter — the reserve is promoted; with no reserve the player loses', () => {
  const state = board({ p1: { active: [mon(10)], bench: [mon(11, { attacks: [TUCK_TAIL] })] }, p2: { active: [mon(20)], bench: [mon(21)] } });
  const res = ok(attack(state, { attackerInstanceId: 11 }));
  assert.ok(res.state.players.p1.zones.hand.some((c) => c.instanceId === 11));
  assert.deepEqual(ids(res.state, 'p1', 'bench'), [10], 'the reserve fights now');
  assert.deepEqual(ids(res.state, 'p1', 'active'), []);
  assert.equal(res.state.winner ?? null, null);

  const alone = board({ p1: { active: [], bench: [mon(11, { attacks: [TUCK_TAIL] })] }, p2: { active: [mon(20)], bench: [mon(21)] } });
  const lost = ok(attack(alone, { attackerInstanceId: 11 }));
  assert.equal(lost.state.winner, 'p2', 'no Pokémon in play');
});

test('defending leaves play: Tapu Fini-GX Tapu Storm-GX (Burning Shadows SV92) — "no Benched Pokémon" reads the reserve', () => {
  const tapu = () => mon(11, { name: 'Tapu Fini-GX', subtypes: ['Basic', 'GX'], attacks: [TAPU_STORM] });
  const noReserve = board({ p1: { active: [mon(10)], bench: [tapu()] }, p2: { active: [], bench: [mon(21), mon(22), mon(23)] } });
  const nothing = ok(attack(noReserve, { attackerInstanceId: 11, targetInstanceId: 22 }));
  assert.ok(nothing.events.some((e) => e.type === 'attackConditionFailed'), 'four fighters, an empty Active Spot: the attack does nothing');
  assert.deepEqual(ids(nothing.state, 'p2', 'bench'), [21, 22, 23]);

  const withReserve = board({ p1: { active: [mon(10)], bench: [tapu()] }, p2: { active: [mon(20)], bench: [mon(21), mon(22), mon(23)] } });
  const res = ok(attack(withReserve, { attackerInstanceId: 11, targetInstanceId: 22 }));
  assert.deepEqual(ids(res.state, 'p2', 'bench'), [21, 23], 'the Defending Pokémon went into the deck');
  assert.ok(res.state.players.p2.zones.deck.some((c) => c.instanceId === 22));
  assert.deepEqual(ids(res.state, 'p2', 'active'), [20]);
});

test('row 47 and R13: Mega Lopunny ex Gale Thrust (Phantasmal Flames 128) — 230 after coming from the Active Spot this turn; 60 when roles flipped in place', () => {
  const lopunny = () => mon(10, { name: 'Mega Lopunny ex', attacks: [GALE_THRUST] });
  const switchCard = createCard({ instanceId: 50, name: 'Switch', supertype: 'Trainer', type: 'Trainer', trainerType: 'Item', text: 'Switch your Active Pokémon with 1 of your Benched Pokémon.' });
  const moved = board({ p1: { active: [lopunny()], bench: [mon(11)], hand: [switchCard] }, p2: { active: [mon(20)], bench: [mon(21, { hp: 300 })] } });
  const switched = ok(run(moved, { type: 'playTrainer', playerId: 'p1', payload: { instanceId: 50 } }));
  assert.deepEqual(ids(switched.state, 'p1', 'bench'), [10], 'Lopunny moved from the Active Spot to the Bench row');
  assert.equal(damage(ok(attack(switched.state, { attackerInstanceId: 10 })).state, 'p2', 21), 230);

  const lopunnyOnBench = mon(11, { name: 'Mega Lopunny ex', attacks: [GALE_THRUST] });
  const stadium = distortionWorld(51);
  const flipped = board({ swapped: false, p1: { active: [mon(10)], bench: [lopunnyOnBench], hand: [stadium] }, p2: { active: [mon(20)], bench: [mon(21, { hp: 300 })] } });
  const played = ok(run(flipped, { type: 'playTrainer', playerId: 'p1', payload: { instanceId: 51 } }));
  assert.deepEqual(played.state.zoneRoles, { p1: true, p2: true });
  assert.equal(damage(ok(attack(played.state, { attackerInstanceId: 11 })).state, 'p2', 21), 60, 'roles flipping in place is not a move');
});

test('R15: Alakazam ex Dimensional Hand (Paldean Fates 215) is usable from the Active Spot and, as an ordinary attack, from the Bench row', () => {
  const alakazam = (instanceId) => mon(instanceId, { name: 'Alakazam ex', attacks: [DIMENSIONAL_HAND] });
  const fromSpot = board({ p1: { active: [alakazam(10)], bench: [mon(11)] }, p2: { active: [mon(20)], bench: [mon(21)] } });
  assert.equal(damage(ok(attack(fromSpot, { attackerInstanceId: 10 })).state, 'p2', 21), 120);
  const fromRow = board({ p1: { active: [mon(10)], bench: [alakazam(11)] }, p2: { active: [mon(20)], bench: [mon(21)] } });
  assert.equal(damage(ok(attack(fromRow, { attackerInstanceId: 11 })).state, 'p2', 21), 120);
});

test('defending can\'t retreat: Krookodile ex Corner (Chaos Rising 055) — the marker blocks only that fighter; another fighter retreats without a prompt', () => {
  const free = { retreatCost: [] };
  const state = board({ p1: { active: [mon(10)], bench: [mon(11, { attacks: [CORNER] })] }, p2: { active: [mon(20)], bench: [mon(21, free), mon(22, free)] } });
  const cornered = ok(attack(state, { attackerInstanceId: 11, targetInstanceId: 22 }));
  assert.equal(cornered.state.turn.player, 'p2');
  const blocked = retreat(cornered.state, { ownActiveId: 22 }, 'p2');
  assert.equal(blocked.error, "The Defending Pokémon can't retreat.");
  const res = ok(retreat(cornered.state, {}, 'p2'));
  assert.equal(res.state.pendingChoice, null, 'only one fighter can retreat: no prompt');
  assert.deepEqual(ids(res.state, 'p2', 'active'), [21]);
  assert.deepEqual(ids(res.state, 'p2', 'bench'), [22, 20]);
});

test('"for each Benched Pokémon": Gengar Mind Jack (Perfect Order 050) counts the reserve — 0 or 1', () => {
  const gengar = () => mon(11, { attacks: [MIND_JACK] });
  const withReserve = board({ p1: { active: [mon(10)], bench: [gengar()] }, p2: { active: [mon(20)], bench: [mon(21), mon(22), mon(23)] } });
  assert.equal(damage(ok(attack(withReserve, { attackerInstanceId: 11, targetInstanceId: 22 })).state, 'p2', 22), 40);
  const noReserve = board({ p1: { active: [mon(10)], bench: [gengar()] }, p2: { active: [], bench: [mon(21), mon(22), mon(23)] } });
  assert.equal(damage(ok(attack(noReserve, { attackerInstanceId: 11, targetInstanceId: 22 })).state, 'p2', 22), 10);
});

test('bench damage: Buzzwole-GX Jet Punch (30th Celebration 57) — only the reserve is eligible for the Bench damage', () => {
  const state = board({ p1: { active: [mon(10)], bench: [mon(11, { attacks: [JET_PUNCH] })] }, p2: { active: [mon(20)], bench: [mon(21), mon(22)] } });
  const res = ok(attack(state, { attackerInstanceId: 11, targetInstanceId: 22 }));
  assert.equal(res.state.pendingChoice, null, 'one Benched Pokémon: no pick');
  assert.deepEqual([damage(res.state, 'p2', 22), damage(res.state, 'p2', 20), damage(res.state, 'p2', 21)], [30, 30, 0]);
});

test('R6 and row 31: retreat with 2 fighters — the named or chosen fighter pays its own cost and swaps with the reserve; once per turn', () => {
  const state = board({ p1: { active: [mon(10)], bench: [mon(11), energy(31, 11), mon(12), energy(32, 12)] }, p2: { active: [mon(20)], bench: [mon(21)] } });
  const prompt = ok(retreat(state));
  assert.equal(prompt.state.pendingChoice?.source, 'zoneFocus');
  assert.equal(prompt.state.pendingChoice.prompt, 'Choose which of your Pokémon this applies to');
  assert.deepEqual(prompt.state.pendingChoice.options.map((o) => o.instanceId), [11, 12]);
  const chosen = ok(choose(prompt, [12]));
  assert.deepEqual(ids(chosen.state, 'p1', 'active'), [12]);
  assert.deepEqual(ids(chosen.state, 'p1', 'bench'), [11, 10]);
  assert.deepEqual(chosen.state.players.p1.zones.discard.map((c) => c.instanceId), [32], "the retreating fighter's own Energy paid");
  assert.equal(retreat(chosen.state, { ownActiveId: 11 }).error, 'Already retreated this turn.');

  const named = ok(retreat(state, { ownActiveId: 11 }));
  assert.equal(named.state.pendingChoice, null);
  assert.deepEqual(ids(named.state, 'p1', 'active'), [11]);
  assert.deepEqual(named.state.players.p1.zones.discard.map((c) => c.instanceId), [31]);
});

test('row 32: retreat with an empty Active Spot is rejected by the no-Benched-Pokémon gate', () => {
  const state = board({ p1: { active: [], bench: [mon(11), energy(31, 11), mon(12), energy(32, 12)] }, p2: { active: [mon(20)], bench: [mon(21)] } });
  for (const payload of [{}, { ownActiveId: 11 }]) {
    const res = retreat(state, payload);
    assert.equal(res.error, 'No bench Pokémon to retreat to.', JSON.stringify(payload));
    assert.equal(res.state, state);
  }
});

test('row 45 and R15: Venusaur ex Tranquil Flower (Stellar Crown 001) works on a fighter, not on the reserve; Zoroark Nighttime Byway (30th Celebration 096) works on the reserve, not on a fighter', () => {
  const venusaur = (instanceId, extra = {}) => mon(instanceId, { name: 'Venusaur ex', ...TRANQUIL_FLOWER, ...extra });
  const state = board({ p1: { active: [venusaur(10, { damage: 50 })], bench: [venusaur(11), mon(12, { damage: 60 })] }, p2: { active: [mon(20)], bench: [mon(21)] } });
  const heal = ok(useAbility(state, 11));
  const healed = ok(choose(heal, [12]));
  assert.equal(damage(healed.state, 'p1', 12), 0);
  assert.equal(useAbility(state, 10).error, 'This ability can only be used from the Active Spot.');

  const twoCost = { retreatCost: ['Colorless', 'Colorless'] };
  const zoroark = (instanceId) => mon(instanceId, { name: 'Zoroark', ...NIGHTTIME_BYWAY });
  const onReserve = board({ p1: { active: [zoroark(10)], bench: [mon(11, twoCost), energy(31, 11), mon(12, twoCost)] }, p2: { active: [mon(20)], bench: [mon(21)] } });
  const free = ok(retreat(onReserve, { ownActiveId: 11 }));
  assert.deepEqual(free.state.players.p1.zones.discard, [], 'the fighter retreats for {C}{C} less');
  const onFighter = board({ p1: { active: [mon(10)], bench: [mon(11, twoCost), energy(31, 11), energy(32, 11), zoroark(12)] }, p2: { active: [mon(20)], bench: [mon(21)] } });
  const paid = ok(retreat(onFighter, { ownActiveId: 11 }));
  assert.deepEqual(paid.state.players.p1.zones.discard.map((c) => c.instanceId).sort(), [31, 32]);
});

test('row 46: Cobalion ex Metal Road (Chaos Rising 103) on the reserve promoted after its last fighter is Knocked Out — the move belongs to the Knock Out turn (compendium 343, 2265)', () => {
  const state = board({
    p1: { active: [mon(10)], bench: [mon(11, { attacks: [BIG_HIT] })] },
    p2: { active: [mon(20, { name: 'Cobalion ex', ...METAL_ROAD })], bench: [mon(21, { hp: 100 })] },
  });
  const knockedOut = takePrizes(ok(attack(state, { attackerInstanceId: 11 })));
  assert.equal(knockedOut.state.turn.player, 'p2');
  assert.deepEqual(ids(knockedOut.state, 'p2', 'bench'), [20], 'the reserve was promoted (row 26)');
  // Design 075 slice 7 (compendium 817, 343, 2265): the promotion settles before the turn passes,
  // so the move is stamped on the turn of the Knock Out and is not a move "during your turn".
  const notThisTurn = 'This ability can only be used the turn this Pokémon moved to the Active Spot.';
  assert.equal(card(knockedOut.state, 'p2', 20).movedToActiveTurn, knockedOut.state.turn.number - 1, 'the move is stamped on the Knock Out turn');
  assert.equal(useAbility(knockedOut.state, 20, 'p2').error, notThisTurn);
  const moved = structuredClone(knockedOut.state);
  card(moved, 'p2', 20).movedToActiveTurn = knockedOut.state.turn.number;
  assert.equal(useAbility(moved, 20, 'p2').error, null, 'a move on its owner\'s turn keeps the trigger live');
});

test('row 46: Cobalion ex Metal Road (Chaos Rising 103) moved from the Active Spot to the Bench row in its owner\'s turn moves {M} Energy to it', () => {
  const switchCard = createCard({ instanceId: 50, name: 'Switch', supertype: 'Trainer', type: 'Trainer', trainerType: 'Item', text: 'Switch your Active Pokémon with 1 of your Benched Pokémon.' });
  const state = board({ p1: { active: [mon(10, { name: 'Cobalion ex', ...METAL_ROAD })], bench: [mon(11), energy(31, 11), mon(12)], hand: [switchCard] }, p2: { active: [mon(20)], bench: [mon(21)] } });
  const switched = ok(run(state, { type: 'playTrainer', playerId: 'p1', payload: { instanceId: 50, ownActiveId: 12 } }));
  const res = ok(useAbility(switched.state, 10));
  assert.ok(res.events.some((e) => e.type === 'abilityUsed'));
  assert.equal(res.state.players.p1.zones.bench.find((c) => c.instanceId === 31).attachedTo, 10);
});

test('R12: Hatterene Magic Bounce (customhb-131) sends the Special Condition to every opposing Active', () => {
  const state = board({
    p1: { active: [mon(10)], bench: [mon(11, { attacks: [DAZE] }), mon(12)] },
    p2: { active: [mon(20)], bench: [mon(21, { name: 'Hatterene', ...MAGIC_BOUNCE })] },
  });
  const res = ok(attack(state, { attackerInstanceId: 11 }));
  assert.deepEqual(conditions(res.state, 'p2', 21), []);
  assert.deepEqual(conditions(res.state, 'p1', 11), ['Confused']);
  assert.deepEqual(conditions(res.state, 'p1', 12), ['Confused'], 'no one chooses where it lands: each Active');
  assert.deepEqual(conditions(res.state, 'p1', 10), [], 'the reserve is a Benched Pokémon');
});

test('R12: a Checkup Knock Out on a swapped board reads no attacker — the never-prompt guard stays quiet and the Prize pick follows', () => {
  const state = board({
    p1: { active: [mon(10)], bench: [mon(11), mon(12)] },
    p2: { active: [mon(20)], bench: [withCondition(mon(21, { damage: 190 }), 'Poisoned'), mon(22)] },
  });
  const res = ok(run(state, { type: 'pass', playerId: 'p1', payload: {} }));
  assert.ok(res.state.players.p2.zones.discard.some((c) => c.instanceId === 21), 'Poison Knocked Out the fighter');
  assert.equal(res.state.pendingChoice?.resumeToken?.effectType, 'prizes');
  assert.equal(res.state.pendingChoice.player, 'p1');
});

test('Mega Gengar ex Shadowy Concealment (Mega Evolution Promos 073) does not apply to a Poison Knock Out: Poison is not damage from an attack', () => {
  const state = board({
    swapped: false,
    p1: { active: [mon(10, { name: 'Mew ex', subtypes: ['Basic', 'ex'] })] },
    p2: {
      active: [withCondition(mon(20, { hp: 100, damage: 90, types: ['Darkness'] }), 'Poisoned')],
      bench: [mon(21, { name: 'Mega Gengar ex', stage: 'Stage 2', subtypes: ['Stage 2', 'ex', 'Mega'], types: ['Darkness'], ...SHADOWY_CONCEALMENT })],
    },
  });
  const res = ok(run(state, { type: 'pass', playerId: 'p1', payload: {} }));
  assert.ok(res.state.players.p2.zones.discard.some((c) => c.instanceId === 20));
  assert.equal(res.state.pendingChoice?.resumeToken?.effectType, 'prizes', 'the full Prize card is taken');
  assert.equal(res.state.pendingChoice.min, 1);
});
