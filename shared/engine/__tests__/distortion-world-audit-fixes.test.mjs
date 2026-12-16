// Design 094 slice 7: engine bugs the distorted-twin corpus audit (`pnpm audit:distorted`,
// scripts/lib/distorted-twin.mjs) found, each played through the reducer. Each test names the corpus
// row the audit flagged and fails without its fix.
// Source: Distortion World, the user's scan of 2026-12-09 (unreleased Homebrew card, verbatim, design
// 094 header). Card texts are quoted from out/pkmn-pokemon-cards.json and out/pkmn-trainer-cards.json.
// Swapped boards: a side's physical Bench row holds its fighters (role-Active), its Active Spot holds
// the reserve (role-Bench).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cloneGameState, createGameState, createPlayerZones } from '../state.mjs';
import { createCard } from '../cards.mjs';
import { createRng } from '../rng.mjs';
import { applyCommand } from '../reduce.mjs';

const DW =
  "While this Stadium is in play, each player's Bench is treated as their Active Spot, and each player's Active Spot is treated as their Bench. Any of a player's Benched Pokémon can attack any of their opponent's Benched Pokémon. Apply Weakness and Resistance for Benched Pokémon. If this card is played and either player has only 1 Pokémon in play, that player moves that Pokémon to their Bench. When this card leaves play and a player's Active Spot is empty, that player moves 1 of their Pokémon to the Active Spot.";

// Zacian V, 30th Celebration 138: "Ability ⇢ Intrepid Sword / Once during your turn, you may look at
// the top 3 cards of your deck and attach any number of {M} Energy cards you find there to this
// Pokémon. Put the other cards into your hand. If you use this Ability, your turn ends."
const INTREPID_SWORD = {
  name: 'Intrepid Sword',
  type: 'Ability',
  text: 'Once during your turn, you may look at the top 3 cards of your deck and attach any number of {M} Energy cards you find there to this Pokémon. Put the other cards into your hand. If you use this Ability, your turn ends.',
};
// Mr. Mime-GX, Team Up 67: "{P}{C} → Breakdown / For each card in your opponent's hand, put 1 damage
// counter on their Active Pokémon."
const BREAKDOWN = { name: 'Breakdown', cost: [], damage: '', text: "For each card in your opponent's hand, put 1 damage counter on their Active Pokémon." };

const mon = (instanceId, extra = {}) =>
  createCard({ instanceId, name: `Mon ${instanceId}`, supertype: 'Pokémon', stage: 'Basic', hp: 200, types: ['Colorless'], ...extra });
const metal = (instanceId) =>
  createCard({ instanceId, name: 'Basic Metal Energy', supertype: 'Energy', subtypes: ['Basic'], energyType: 'Metal' });
const distortionWorld = () =>
  createCard({ instanceId: 900, name: 'Distortion World', supertype: 'Trainer', subtypes: ['Stadium'], type: 'Stadium', trainerType: 'Stadium', text: DW, ownerId: 'p1' });

/** Physical zones per side; `swapped` puts Distortion World in play with both sides swapped. */
function board({ p1 = {}, p2 = {}, swapped = true } = {}) {
  const state = createGameState({ gameId: 'distortion-world-audit-fixes', seed: 7, rulesEnabled: true });
  const sides = { p1, p2 };
  for (const id of ['p1', 'p2']) {
    const zones = createPlayerZones();
    for (let i = 0; i < 6; i++) zones.prizes.push(createCard({ instanceId: (id === 'p1' ? 600 : 700) + i, name: 'Prize', supertype: 'Trainer' }));
    zones.deck.push(...(sides[id].deck || []));
    for (let i = 0; i < 6; i++) zones.deck.push(createCard({ instanceId: (id === 'p1' ? 800 : 850) + i, name: 'Deck card', supertype: 'Trainer' }));
    zones.hand.push(...(sides[id].hand || []));
    zones.active.push(...(sides[id].active || []));
    zones.bench.push(...(sides[id].bench || []));
    state.players[id] = { playerId: id, username: id, zones, flags: { abilitiesUsed: {} } };
  }
  if (swapped) {
    state.stadium = distortionWorld();
    state.zoneRoles = { p1: true, p2: true };
  }
  state.turn = { player: 'p1', number: 4, phase: 'main' };
  return state;
}

const ok = (res) => {
  assert.equal(res.error, null, `${res.error}: ${res.reason || ''}`);
  return res;
};
const damage = (state, pid, instanceId) =>
  [...state.players[pid].zones.active, ...state.players[pid].zones.bench].find((c) => c.instanceId === instanceId)?.damage || 0;
const useAbility = (state, instanceId) =>
  applyCommand(state, { type: 'useAbility', playerId: 'p1', payload: { instanceId, abilityIndex: 0 } }, createRng(1));

test('Zacian V Intrepid Sword (30th Celebration 138) on a swapped board: the probe run does not mark the Ability used before the real run', () => {
  const zacian = mon(11, { name: 'Zacian V', abilities: [INTREPID_SWORD] });
  const state = board({
    p1: { active: [mon(10)], bench: [zacian], deck: [metal(30), metal(31)] },
    p2: { active: [mon(20)], bench: [mon(21)] },
  });
  const res = ok(useAbility(state, 11));
  assert.equal(res.events.some((e) => e.type === 'abilityUsed'), true);
  assert.deepEqual(state.players.p1.flags.abilitiesUsed, {}, 'the state the command was given is untouched');
});

test('Zacian V Intrepid Sword (30th Celebration 138) on a normal board: a command never writes into the state it was given', () => {
  const state = board({
    p1: { active: [mon(11, { name: 'Zacian V', abilities: [INTREPID_SWORD] })], deck: [metal(30)] },
    p2: { active: [mon(20)] },
    swapped: false,
  });
  ok(useAbility(state, 11));
  assert.deepEqual(state.players.p1.flags.abilitiesUsed, {});
  const again = ok(useAbility(state, 11));
  assert.equal(again.events.some((e) => e.type === 'abilityUsed'), true, 'the same state still allows the Ability');
});

test('cloneGameState copies every object or list flag, so a write into the clone stays in the clone', () => {
  const state = board({ swapped: false });
  state.players.p1.flags = { abilitiesUsed: { 5: true }, evolved: {}, turnDamageBonuses: [10], energyAttachPlan: { hostId: null, attached: 0 } };
  const clone = cloneGameState(state);
  clone.players.p1.flags.abilitiesUsed[6] = true;
  clone.players.p1.flags.evolved[7] = true;
  clone.players.p1.flags.turnDamageBonuses.push(20);
  clone.players.p1.flags.energyAttachPlan.attached += 1;
  assert.deepEqual(state.players.p1.flags, { abilitiesUsed: { 5: true }, evolved: {}, turnDamageBonuses: [10], energyAttachPlan: { hostId: null, attached: 0 } });
});

test("Mr. Mime-GX Breakdown (Team Up 67) on a normal board: the counters land on the opponent's Active Pokémon only, not on the Bench", () => {
  const state = board({
    p1: { active: [mon(11, { name: 'Mr. Mime-GX', attacks: [BREAKDOWN] })] },
    p2: { active: [mon(20)], bench: [mon(21), mon(22)], hand: [mon(40), mon(41), mon(42)] },
    swapped: false,
  });
  const res = ok(applyCommand(state, { type: 'attack', playerId: 'p1', payload: { attackIndex: 0 } }, createRng(7)));
  assert.equal(damage(res.state, 'p2', 20), 30, 'one counter per card in the opponent hand');
  assert.equal(damage(res.state, 'p2', 21), 0);
  assert.equal(damage(res.state, 'p2', 22), 0);
});

test('Mr. Mime-GX Breakdown (Team Up 67) under Distortion World: the counters land on the target only, not on the other fighters or the reserve (R4)', () => {
  const state = board({
    p1: { active: [mon(10)], bench: [mon(11, { name: 'Mr. Mime-GX', attacks: [BREAKDOWN] })] },
    p2: { active: [mon(20)], bench: [mon(21), mon(22), mon(23)], hand: [mon(40), mon(41)] },
  });
  const res = ok(
    applyCommand(state, { type: 'attack', playerId: 'p1', payload: { attackIndex: 0, attackerInstanceId: 11, targetInstanceId: 22 } }, createRng(7))
  );
  assert.equal(damage(res.state, 'p2', 22), 20);
  for (const other of [20, 21, 23]) assert.equal(damage(res.state, 'p2', other), 0, `Pokémon ${other} untouched`);
});
