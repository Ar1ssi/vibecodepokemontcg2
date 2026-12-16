// Design 094 slice 6: what the view tells each player about a board Distortion World swaps — the
// per-Pokémon action verdicts every Active of the viewer gets, the reserve's own verdict, the
// opponent's view, and edge rows 48 and 52. Source: Distortion World, the user's scan of 2026-12-09
// (unreleased Homebrew card, verbatim, design 094 header). Card texts are quoted from
// out/pkmn-pokemon-cards.json and each test names its row. Boards start swapped: a side's physical
// Bench row holds its fighters (role-Active), its Active Spot holds the reserve (role-Bench).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGameState, createPlayerZones } from '../state.mjs';
import { createCard } from '../cards.mjs';
import { createRng } from '../rng.mjs';
import { applyCommand } from '../reduce.mjs';
import { actionVerdictsFor } from '../reduce/action-verdicts.mjs';
import { viewFor, viewForSolo } from '../view.mjs';
import { VIEW_READERS } from '../../../server/game/room.mjs';

const DW =
  "While this Stadium is in play, each player's Bench is treated as their Active Spot, and each player's Active Spot is treated as their Bench. Any of a player's Benched Pokémon can attack any of their opponent's Benched Pokémon. Apply Weakness and Resistance for Benched Pokémon. If this card is played and either player has only 1 Pokémon in play, that player moves that Pokémon to their Bench. When this card leaves play and a player's Active Spot is empty, that player moves 1 of their Pokémon to the Active Spot.";

const JAB = { name: 'Jab', cost: [], damage: 30 };
// Sandaconda VMAX, Chilling Reign 090: "{F} → Sand Pulse : 60 / This attack also does 20 damage to
// each of your opponent's Benched Pokémon. (Don't apply Weakness and Resistance for Benched Pokémon.)"
const SAND_PULSE = {
  name: 'Sand Pulse',
  cost: ['Fighting'],
  damage: 60,
  text: "This attack also does 20 damage to each of your opponent's Benched Pokémon. (Don't apply Weakness and Resistance for Benched Pokémon.)",
};
// Alakazam ex, Paldean Fates 215: "Dimensional Hand: This attack can be used even if this Pokémon is on the Bench."
const DIMENSIONAL_HAND = { name: 'Dimensional Hand', cost: [], damage: 120, text: 'This attack can be used even if this Pokémon is on the Bench.' };

const mon = (instanceId, extra = {}) =>
  createCard({ instanceId, name: `Mon ${instanceId}`, supertype: 'Pokémon', stage: 'Basic', hp: 200, types: ['Colorless'], retreatCost: [], attacks: [JAB], ...extra });
const energy = (instanceId, attachedTo) =>
  createCard({ instanceId, name: 'Basic Fighting Energy', supertype: 'Energy', subtypes: ['Basic'], energyType: 'Fighting', attachedTo });
const distortionWorld = () =>
  createCard({ instanceId: 900, name: 'Distortion World', supertype: 'Trainer', subtypes: ['Stadium'], type: 'Stadium', trainerType: 'Stadium', text: DW, ownerId: 'p1' });

/** Physical zones per side; Distortion World in play with both sides swapped unless `swapped` is false. */
function board({ p1 = {}, p2 = {}, swapped = true, zoneRoles = { p1: true, p2: true } } = {}) {
  const state = createGameState({ gameId: 'distortion-world-view', seed: 7 });
  const sides = { p1, p2 };
  for (const id of ['p1', 'p2']) {
    const zones = createPlayerZones();
    for (let i = 0; i < 6; i++) zones.prizes.push(createCard({ instanceId: (id === 'p1' ? 600 : 700) + i, name: 'Prize', supertype: 'Trainer' }));
    for (let i = 0; i < 6; i++) zones.deck.push(createCard({ instanceId: (id === 'p1' ? 800 : 850) + i, name: 'Deck card', supertype: 'Trainer' }));
    zones.hand.push(createCard({ instanceId: (id === 'p1' ? 500 : 550), name: `Secret ${id}`, supertype: 'Trainer' }));
    zones.active.push(...(sides[id].active || []));
    zones.bench.push(...(sides[id].bench || []));
    state.players[id] = { playerId: id, username: id, zones, flags: {} };
  }
  if (swapped) {
    state.stadium = distortionWorld();
    state.zoneRoles = { ...zoneRoles };
  }
  state.turn = { player: 'p1', number: 4, phase: 'main' };
  return state;
}

const run = (state, command) => applyCommand(state, command, createRng(7));
const ok = (res) => {
  assert.equal(res.error, null, `${res.error}: ${res.reason || ''}`);
  return res;
};
const fighters = (count, from) => Array.from({ length: count }, (_, i) => mon(from + i));

test('normal board: the verdict payload is exactly what it was before design 094 (snapshot), framed or not', () => {
  const state = board({
    swapped: false,
    p1: { active: [mon(10, { types: ['Fighting'], retreatCost: ['Colorless'], attacks: [JAB, SAND_PULSE] }), energy(30, 10)], bench: [mon(11)] },
    p2: { active: [mon(20, { weakness: { type: 'Fighting', value: 2 } })], bench: [mon(21)] },
  });
  const expected = {
    activeId: 10,
    retreat: { allowed: true, cost: 1 },
    attacks: [
      { allowed: true, energy: true, damage: { resolved: true, base: 30, total: 60, multiplier: 2, flat: 0, resistance: 0, prevented: false } },
      { allowed: true, energy: true, damage: { resolved: true, base: 60, total: 120, multiplier: 2, flat: 0, resistance: 0, prevented: false } },
    ],
  };
  assert.deepEqual(actionVerdictsFor(state, 'p1'), expected);
  assert.deepEqual(VIEW_READERS.actionVerdictsFor(state, 'p1'), expected);
  assert.equal('pokemon' in expected, false);
  // The whole view is the same object graph with and without the frame wrappers.
  const plain = viewFor(state, 'p1', { ...VIEW_READERS, actionVerdictsFor, attackExtrasFor: undefined, costDiscountsFor: undefined });
  const framed = viewFor(state, 'p1', { ...VIEW_READERS, attackExtrasFor: undefined, costDiscountsFor: undefined });
  assert.deepEqual(framed, plain);
  assert.deepEqual(framed.zoneRoles, {});
});

test('R2: one verdict per fighter, keyed by instance id, for 1, 2 and 5 fighters', () => {
  for (const count of [1, 2, 5]) {
    const state = board({
      p1: { active: [mon(10)], bench: fighters(count, 11) },
      p2: { active: [mon(20)], bench: [mon(21), mon(22)] },
    });
    const verdicts = VIEW_READERS.actionVerdictsFor(state, 'p1');
    const ids = fighters(count, 11).map((card) => String(card.instanceId));
    assert.deepEqual(Object.keys(verdicts.pokemon), ids, `${count} fighters`);
    for (const id of ids) {
      const { attacks, retreat } = verdicts.pokemon[id];
      assert.equal(attacks.length, 1);
      assert.equal(attacks[0].allowed, true, `fighter ${id} may attack`);
      assert.equal(attacks[0].energy, true);
      // Two targets: the target is picked after the attack is declared, so no outcome is promised.
      assert.deepEqual(attacks[0].damage, { resolved: true, base: 30 });
      assert.deepEqual(retreat, { allowed: true, cost: 0 }, `fighter ${id} may retreat with the reserve`);
    }
  }
});

test('R2: each fighter is judged on its own Energy and condition; one target gives the full damage outcome', () => {
  const state = board({
    p1: {
      active: [],
      bench: [
        mon(11, { types: ['Fighting'], attacks: [SAND_PULSE] }),
        energy(31, 11),
        mon(12, { types: ['Fighting'], attacks: [SAND_PULSE] }),
        mon(13, { specialCondition: 'Paralyzed' }),
      ],
    },
    p2: { active: [], bench: [mon(20, { weakness: { type: 'Fighting', value: 2 } })] },
  });
  const { pokemon } = VIEW_READERS.actionVerdictsFor(state, 'p1');
  assert.equal(pokemon[11].attacks[0].allowed, true);
  assert.equal(pokemon[11].attacks[0].damage.total, 120, 'Weakness applies to the one fighter it can hit (R4)');
  assert.equal(pokemon[12].attacks[0].allowed, false);
  assert.equal(pokemon[12].attacks[0].energy, false, 'no Energy on this fighter');
  assert.equal(pokemon[13].attacks[0].allowed, false, 'Paralyzed stops only this fighter (row 29)');
  assert.equal(pokemon[13].retreat.allowed, false);
  assert.equal(pokemon[11].retreat.allowed, false, 'no reserve to swap with (row 32)');
});

test('R6: once a fighter retreated, every fighter shows Retreat spent', () => {
  const state = board({ p1: { active: [mon(10)], bench: [mon(11), mon(12)] }, p2: { active: [mon(20)], bench: [mon(21)] } });
  const retreated = ok(run(state, { type: 'retreat', playerId: 'p1', payload: { ownActiveId: 11 } }));
  const { pokemon, activeId } = VIEW_READERS.actionVerdictsFor(retreated.state, 'p1');
  assert.equal(activeId, 11, 'the fighter that retreated is the reserve now');
  assert.deepEqual(Object.keys(pokemon), ['10', '12']);
  for (const id of ['10', '12']) assert.equal(pokemon[id].retreat.allowed, false, `fighter ${id}`);
});

test("R15: the reserve's verdict is the top-level one; it attacks only with the Bench clause and never retreats", () => {
  const plain = board({ p1: { active: [mon(10)], bench: [mon(11), mon(12)] }, p2: { active: [mon(20)], bench: [mon(21)] } });
  const verdicts = VIEW_READERS.actionVerdictsFor(plain, 'p1');
  assert.equal(verdicts.activeId, 10);
  assert.deepEqual(verdicts.attacks, [{ allowed: false, reason: "A Benched Pokémon can't attack.", energy: true }]);
  assert.deepEqual(verdicts.retreat, { allowed: false, reason: "A Benched Pokémon can't retreat.", cost: 0 });
  assert.equal('10' in verdicts.pokemon, false, 'the reserve is not an Active Pokémon');

  const alakazam = board({
    p1: { active: [mon(10, { name: 'Alakazam ex', attacks: [DIMENSIONAL_HAND] })], bench: [mon(11)] },
    p2: { active: [mon(20)], bench: [mon(21)] },
  });
  assert.deepEqual(VIEW_READERS.actionVerdictsFor(alakazam, 'p1').attacks, [{ allowed: true, energy: true }]);

  const noReserve = board({ p1: { active: [], bench: [mon(11)] }, p2: { active: [mon(20)], bench: [mon(21)] } });
  const bare = VIEW_READERS.actionVerdictsFor(noReserve, 'p1');
  assert.deepEqual(Object.keys(bare), ['pokemon'], 'no Active Spot Pokémon: no top-level verdict an old client could misread');
});

test('a physical state handed straight to actionVerdictsFor is framed once, never twice', () => {
  const state = board({ p1: { active: [mon(10)], bench: [mon(11), mon(12)] }, p2: { active: [mon(20)], bench: [mon(21)] } });
  assert.deepEqual(actionVerdictsFor(state, 'p1'), VIEW_READERS.actionVerdictsFor(state, 'p1'));
});

test("R17: a shielded viewer (not swapped) keeps today's verdict while only the opponent is swapped", () => {
  const state = board({
    zoneRoles: { p2: true },
    p1: { active: [mon(10)], bench: [mon(11)] },
    p2: { active: [mon(20)], bench: [mon(21), mon(22)] },
  });
  const verdicts = VIEW_READERS.actionVerdictsFor(state, 'p1');
  assert.equal(verdicts.activeId, 10);
  assert.equal('pokemon' in verdicts, false);
  assert.equal(verdicts.attacks[0].allowed, true);
});

test("the opponent's view: hidden information unchanged, physical zones, no verdicts for the other side", () => {
  const swapped = board({ p1: { active: [mon(10)], bench: [mon(11), mon(12)] }, p2: { active: [mon(20)], bench: [mon(21), mon(22)] } });
  const view = viewFor(swapped, 'p2', VIEW_READERS);
  assert.deepEqual(view.zoneRoles, { p1: true, p2: true });
  assert.equal(view.them.actionVerdicts, undefined, "the viewer never gets the opponent's verdicts");
  assert.deepEqual(view.them.zones.hand, [{ instanceId: 500 }], "the opponent's hand stays a stub");
  assert.deepEqual(view.them.zones.active.map((c) => c.instanceId), [10], 'zones stay physical: the reserve is in the Active Spot');
  assert.deepEqual(view.them.zones.bench.map((c) => c.instanceId), [11, 12]);
  assert.equal(view.them.benchLimit, 5);
  assert.equal(view.you.benchLimit, 5, 'the view states the Bench row, not the role-Bench of 1');
  assert.deepEqual(Object.keys(view.you.actionVerdicts.pokemon), ['21', '22']);
  // Only the zone meaning differs from the same board without the Stadium: what is hidden stays hidden.
  const plain = viewFor({ ...swapped, stadium: null, zoneRoles: {} }, 'p2', VIEW_READERS);
  assert.deepEqual(view.them.zones, plain.them.zones);
  assert.deepEqual(view.you.zones.hand, plain.you.zones.hand);
  // Solo: the far seat's own verdicts are framed too.
  const solo = viewForSolo(swapped, 'p1', VIEW_READERS);
  assert.deepEqual(Object.keys(solo.you.actionVerdicts.pokemon), ['11', '12']);
  assert.deepEqual(Object.keys(solo.them.actionVerdicts.pokemon), ['21', '22']);
});

test('row 52: an old client gets a physical board, a choice it can answer, and no Bench-row attack button', () => {
  const state = board({ p1: { active: [mon(10)], bench: [mon(11), mon(12)] }, p2: { active: [mon(20)], bench: [mon(21), mon(22)] } });
  const view = viewFor(state, 'p1', VIEW_READERS);
  // The keys an old client reads describe the Pokémon in the Active Spot, which cannot attack.
  assert.equal(view.you.actionVerdicts.activeId, 10);
  assert.equal(view.you.actionVerdicts.attacks.every((attack) => !attack.allowed), true);
  // An old client's attack names no attacker: rejected with a reason, state unchanged, no loop.
  const blind = run(state, { type: 'attack', playerId: 'p1', payload: { attackIndex: 0 } });
  assert.equal(blind.error, 'attacker_required');
  assert.equal(blind.state, state);
  // A target prompt is an ordinary in-play pick: instance ids, min 0 / max 1, so Cancel is offered.
  const asked = ok(run(state, { type: 'attack', playerId: 'p1', payload: { attackIndex: 0, attackerInstanceId: 11 } }));
  const choice = viewFor(asked.state, 'p1', VIEW_READERS).pendingChoice;
  assert.equal(choice.source, 'zoneFocus');
  assert.equal(choice.prompt, 'Choose the Pokémon to attack');
  assert.deepEqual(choice.options.map((o) => o.instanceId), [21, 22]);
  assert.equal(choice.min, 0);
  assert.equal(choice.max, 1);
  const answered = ok(run(asked.state, { type: 'resolveChoice', playerId: 'p1', payload: { choiceId: choice.choiceId, selection: [22] } }));
  assert.equal(answered.state.players.p2.zones.bench.find((c) => c.instanceId === 22).damage, 30);
});

test('row 48: an unanswered zoneFocus or promote choice waits like any open choice; the clock still ends the game', () => {
  const state = board({ p1: { active: [mon(10)], bench: [mon(11)] }, p2: { active: [mon(20)], bench: [mon(21), mon(22)] } });
  const asked = ok(run(state, { type: 'attack', playerId: 'p1', payload: { attackIndex: 0, attackerInstanceId: 11 } }));
  const waiting = viewFor(asked.state, 'p2', VIEW_READERS).pendingChoice;
  // The other seat sees the same redacted waiting choice any choice gives it: who chooses, no options.
  assert.equal(waiting.player, 'p1');
  assert.equal(waiting.options, undefined);
  // Nobody else can move while it is open, and nothing new is waited on.
  const passed = run(asked.state, { type: 'pass', playerId: 'p2', payload: {} });
  assert.notEqual(passed.error, null);
  assert.equal(passed.state, asked.state);
  // Never answered: the room's clock times the chooser out, exactly as for any other choice (design 090).
  const timedOut = ok(run(asked.state, { type: 'timeOut', playerId: 'p1', payload: {} }));
  assert.equal(timedOut.state.winner, 'p2');

  // A promote choice after Distortion World leaves play (row 9) waits the same way.
  const leaving = board({ p1: { active: [mon(10)], bench: [mon(11)] }, p2: { active: [], bench: [mon(21), mon(22)] } });
  leaving.players.p1.zones.hand.push(createCard({ instanceId: 901, name: 'Other Stadium', supertype: 'Trainer', subtypes: ['Stadium'], type: 'Stadium', trainerType: 'Stadium', text: 'A Stadium with no effect.' }));
  const replaced = ok(run(leaving, { type: 'moveCard', playerId: 'p1', payload: { instanceId: 901, from: 'hand', to: 'stadium' } }));
  assert.equal(replaced.state.pendingChoice?.player, 'p2');
  const promoteTimeOut = ok(run(replaced.state, { type: 'timeOut', playerId: 'p2', payload: {} }));
  assert.equal(promoteTimeOut.state.winner, 'p1');
});
