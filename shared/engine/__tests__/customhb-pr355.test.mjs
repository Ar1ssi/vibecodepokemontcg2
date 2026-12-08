// The customhb cards PR 355 (commit 14350b73) made the engine run, played through the reducer.
// Source: the card texts that PR quotes from the published HB set (cardback job dd60fde2b821),
// verbatim; Tapu Lele GX's also from the user's game log (build 8aed8fe8).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGameState, createPlayerZones } from '../state.mjs';
import { createCard } from '../cards.mjs';
import { createRng } from '../rng.mjs';
import { applyCommand } from '../reduce.mjs';
import { parseStadiumPrizeReveal, settlePrizeStadium } from '../rules/stadium-prizes.mjs';

let nextId = 1;
const mon = (name, extra = {}) =>
  createCard({ instanceId: nextId++, name, supertype: 'Pokémon', stage: 'Basic', hp: 400, types: ['Colorless'], ...extra });
const item = (name, extra = {}) => createCard({ instanceId: nextId++, name, supertype: 'Trainer', subtypes: ['Item'], type: 'Item', ...extra });
const energy = (type, attachedTo = null) =>
  createCard({ instanceId: nextId++, name: `Basic ${type} Energy`, supertype: 'Energy', subtypes: ['Basic'], energyType: type, attachedTo });
const special = (attachedTo = null) =>
  createCard({ instanceId: nextId++, name: 'Jet Energy', supertype: 'Energy', subtypes: ['Special'], type: 'Energy', attachedTo });

/**
 * p1's Active `attacker` against p2's `defender`; each side has two Benched Pokémon, a hand of four
 * Items and a deck of ten. `energy` lists the Energy types attached to the attacker.
 */
function board({ attacker = {}, defender = {}, energy: types = [], setup = () => {} } = {}) {
  nextId = 1;
  const state = createGameState({ gameId: 'customhb-pr355', seed: 3, rulesEnabled: true });
  for (const id of ['p1', 'p2']) {
    state.players[id] = { playerId: id, username: id, zones: createPlayerZones(), flags: {} };
    for (let i = 0; i < 6; i++) state.players[id].zones.prizes.push(item(`${id} prize ${i}`));
    for (let i = 0; i < 10; i++) state.players[id].zones.deck.push(item(`${id} deck ${i}`));
    for (let i = 0; i < 4; i++) state.players[id].zones.hand.push(item(`${id} hand ${i}`));
  }
  state.turn = { player: 'p1', number: 5, phase: 'main' };
  const a = mon(attacker.name || 'Attacker', attacker);
  const d = mon(defender.name || 'Defender', defender);
  state.players.p1.zones.active.push(a, ...types.map((t) => energy(t, a.instanceId)));
  state.players.p2.zones.active.push(d);
  for (let i = 0; i < 2; i++) state.players.p1.zones.bench.push(mon(`OwnBench${i}`));
  for (let i = 0; i < 2; i++) state.players.p2.zones.bench.push(mon(`OppBench${i}`));
  setup(state, { attacker: a, defender: d });
  return { state, attacker: a, defender: d };
}

const rng = () => createRng(3);
const run = (state, command) => applyCommand(state, command, rng());
const attack = (state, index = 0, player = 'p1') => run(state, { type: 'attack', playerId: player, payload: { attackIndex: index } });
const pass = (state, player) => run(state, { type: 'pass', playerId: player, payload: {} });
const choose = (res, selection) =>
  run(res.state, { type: 'resolveChoice', playerId: res.state.pendingChoice.player, payload: { choiceId: res.state.pendingChoice.choiceId, selection } });
/** Answers every choice with `pick` (default: the first `min` options, at least one). */
function resolveAll(res, pick = (pc) => pc.options.slice(0, Math.max(pc.min ?? 1, 1)).map((o) => o.instanceId)) {
  for (let n = 0; res && !res.error && res.state.pendingChoice && n < 30; n++) res = choose(res, pick(res.state.pendingChoice));
  return res;
}
const roots = (state, pid, zone) => state.players[pid].zones[zone].filter((c) => !c.attachedTo);
const active = (state, pid) => roots(state, pid, 'active')[0];
const attachedTo = (state, pid, host) =>
  [...state.players[pid].zones.active, ...state.players[pid].zones.bench].filter((c) => c.attachedTo === host.instanceId);
const atk = (name, cost, damage, text) => ({ name, cost, damage, text });
const ability = (name, text) => ({ name, text, type: 'Ability' });
/** The damage the attack itself dealt to the Defending Pokémon. */
const dealt = (res) => res.events.filter((e) => e.type === 'attackExecuted').at(-1)?.damage;

// ── Magnezone ex (customhb-261) ──────────────────────────────────────────────

test('Magnezone ex Magnetic Circuit attaches {L} Energy from the hand, as often as you like', () => {
  const { state, attacker } = board({
    attacker: {
      name: 'Magnezone ex',
      types: ['Lightning'],
      abilities: [ability('Magnetic Circuit', 'As often as you like during your turn (before your attack), you may attach a {L} Energy card from your hand to 1 of your Pokémon.')],
    },
    setup: (s) => s.players.p1.zones.hand.push(energy('Lightning'), energy('Lightning'), energy('Fire')),
  });
  const pickLightningThenActive = (pc) => {
    const l = pc.options.find((o) => /Lightning/.test(o.name));
    return [(l || pc.options.find((o) => o.instanceId === attacker.instanceId) || pc.options[0]).instanceId];
  };
  let res = resolveAll(run(state, { type: 'useAbility', playerId: 'p1', payload: { instanceId: attacker.instanceId, abilityIndex: 0 } }), pickLightningThenActive);
  assert.equal(res.error, null, res.reason);
  res = resolveAll(run(res.state, { type: 'useAbility', playerId: 'p1', payload: { instanceId: attacker.instanceId, abilityIndex: 0 } }), pickLightningThenActive);
  assert.equal(res.error, null, res.reason);
  const attached = attachedTo(res.state, 'p1', attacker).map((c) => c.name).sort();
  assert.deepEqual(attached, ['Basic Lightning Energy', 'Basic Lightning Energy']);
  assert.ok(res.state.players.p1.zones.hand.some((c) => c.name === 'Basic Fire Energy'), 'the {R} Energy stays in the hand');
});

test('Magnezone ex Energy Crush does 30 for each Energy on all of the opponent\'s Pokémon', () => {
  const { state } = board({
    attacker: { attacks: [atk('Energy Crush', ['Lightning'], '50×', "This attack does 30 damage for each Energy attached to all of your opponent's Pokémon.")] },
    energy: ['Lightning'],
    setup: (s, { defender }) => {
      s.players.p2.zones.active.push(energy('Water', defender.instanceId), energy('Water', defender.instanceId));
      const bench = roots(s, 'p2', 'bench')[0];
      s.players.p2.zones.bench.push(energy('Fire', bench.instanceId));
    },
  });
  const res = attack(state);
  assert.equal(res.error, null, res.reason);
  assert.equal(dealt(res), 90, '3 Energy × 30');
});

// ── Basics with plain attacks ────────────────────────────────────────────────

test('Mareep Call For Family benches a Basic Pokémon from the deck', () => {
  const { state } = board({
    attacker: { attacks: [atk('Call For Family', ['Colorless'], 0, 'Search your deck for a Basic Pokémon and put it onto your Bench. Then, shuffle your deck.')] },
    energy: ['Lightning'],
    setup: (s) => s.players.p1.zones.deck.push(mon('Pichu')),
  });
  const res = resolveAll(attack(state));
  assert.equal(res.error, null, res.reason);
  assert.ok(roots(res.state, 'p1', 'bench').some((c) => c.name === 'Pichu'));
});

test('Luxray ex Reckless Pounce, Alolan Golem GX and Incineroar ex Flare Blitz damage themselves', () => {
  for (const [name, damage, self, cost] of [
    ['Reckless Pounce', 180, 90, ['Lightning', 'Lightning', 'Lightning']],
    ['Super Electromagnetic Tackle', 200, 120, ['Lightning', 'Lightning', 'Colorless', 'Colorless']],
    ['Flare Blitz', 150, 40, ['Fire', 'Fire', 'Fire', 'Fire']],
  ]) {
    const { state, attacker } = board({
      attacker: { attacks: [atk(name, cost, damage, `This Pokémon does ${self} damage to itself.`)] },
      energy: cost.map((c) => (c === 'Colorless' ? 'Lightning' : c)),
    });
    const res = attack(state);
    assert.equal(res.error, null, res.reason);
    assert.equal(dealt(res), damage, name);
    assert.equal(roots(res.state, 'p1', 'active').find((c) => c.instanceId === attacker.instanceId).damage, self, name);
  }
});

test('Dreepy Passing Through switches it with a Benched Pokémon', () => {
  const { state, attacker } = board({
    attacker: { attacks: [atk('Passing Through', ['Colorless'], 0, 'Switch this Pokémon with one of your Benched Pokémon.')] },
    energy: ['Psychic'],
  });
  const res = resolveAll(attack(state));
  assert.equal(res.error, null, res.reason);
  assert.ok(roots(res.state, 'p1', 'bench').some((c) => c.instanceId === attacker.instanceId));
});

// ── Heatran GX (customhb-1077) ───────────────────────────────────────────────

test('Heatran GX Eruption GX does 10 less for each damage counter on it', () => {
  const { state } = board({
    attacker: { attacks: [atk('Eruption GX', ['Fire', 'Fire', 'Fire'], '220-', "This attack does 10 damage less for each damage counter on this Pokémon. (You can't use more than 1 GX attack in a game.)")], subtypes: ['Basic', 'GX'], damage: 50 },
    energy: ['Fire', 'Fire', 'Fire'],
  });
  const res = attack(state);
  assert.equal(res.error, null, res.reason);
  assert.equal(dealt(res), 170);
});

// ── Stakataka (customhb-1223, 1224) ──────────────────────────────────────────

test('Stakataka GX Assembly Line GX puts the 5 chosen cards on top of the deck', () => {
  const { state } = board({
    attacker: { attacks: [atk('Assembly Line GX', ['Metal'], 0, "Search your deck for 5 cards and put them on top of your deck in any way you like. Shuffle your deck afterwards. (You can't use more than 1 GX attack in a game.)")], subtypes: ['Basic', 'GX'] },
    energy: ['Metal'],
  });
  const wanted = state.players.p1.zones.deck.slice(5, 10).map((c) => c.instanceId);
  const res = resolveAll(attack(state), (pc) => (pc.max >= 5 ? wanted : pc.options.slice(0, Math.max(pc.min ?? 1, 1)).map((o) => o.instanceId)));
  assert.equal(res.error, null, res.reason);
  // The opponent's turn starts with p2's draw, so p1's deck top is as the attack left it.
  assert.deepEqual(new Set(res.state.players.p1.zones.deck.slice(0, 5).map((c) => c.instanceId)), new Set(wanted));
});

test('Stakataka Wall of Stone: 180 maximum HP while the opponent has 3 or fewer Prize cards left', () => {
  const wall = ability('Wall of Stone', "If your opponent has 3 or fewer Prize cards remaining, this Pokémon's maximum HP is 180.");
  for (const [prizesLeft, survives] of [[3, true], [4, false]]) {
    const { state } = board({
      attacker: { attacks: [atk('Hit', [], 150, '')] },
      defender: { name: 'Stakataka', hp: 140, abilities: [wall] },
      setup: (s) => s.players.p1.zones.prizes.splice(prizesLeft),
    });
    const res = attack(state);
    assert.equal(res.error, null, res.reason);
    assert.equal(res.events.some((e) => e.type === 'pokemonKnockedOut'), !survives, `${prizesLeft} Prize cards left`);
  }
});

// ── Poipole, Naganadel GX ────────────────────────────────────────────────────

test('Poipole Last Scene does 130 more when each player has exactly 1 Prize card left', () => {
  const lastScene = atk('Last Scene', ['Psychic', 'Colorless', 'Colorless'], '50+', 'If each player has exactly 1 Prize card remaining, this attack does 130 more damage.');
  for (const [left, damage] of [[1, 180], [2, 50]]) {
    const { state } = board({
      attacker: { attacks: [lastScene] },
      energy: ['Psychic', 'Psychic', 'Psychic'],
      setup: (s) => {
        s.players.p1.zones.prizes.splice(left);
        s.players.p2.zones.prizes.splice(1);
      },
    });
    const res = attack(state);
    assert.equal(res.error, null, res.reason);
    assert.equal(dealt(res), damage, `${left} Prize card(s) left on the attacker's side`);
  }
});

test('Naganadel GX Venom Shot discards 2 Energy and does 150 to a chosen Benched Pokémon', () => {
  const { state, attacker } = board({
    attacker: { attacks: [atk('Venom Shot', ['Psychic', 'Darkness', 'Colorless', 'Colorless'], 0, "Discard 2 Energy from this Pokémon. This attack does 150 damage to 1 of your opponent's Pokémon. (Don't apply Weakness and Resistance for Benched Pokémon.)")] },
    energy: ['Psychic', 'Darkness', 'Psychic', 'Psychic'],
  });
  const target = roots(state, 'p2', 'bench')[1];
  const res = resolveAll(attack(state), (pc) =>
    pc.options.some((o) => o.instanceId === target.instanceId) ? [target.instanceId] : pc.options.slice(0, Math.max(pc.min ?? 1, 1)).map((o) => o.instanceId)
  );
  assert.equal(res.error, null, res.reason);
  assert.equal(roots(res.state, 'p2', 'bench').find((c) => c.instanceId === target.instanceId).damage, 150);
  assert.equal(active(res.state, 'p2').damage || 0, 0);
  assert.equal(attachedTo(res.state, 'p1', attacker).length, 2);
});

test('Naganadel GX Stinger GX Knocks Out a Poisoned Active Pokémon, and only a Poisoned one', () => {
  const stinger = atk('Stinger GX', ['Colorless'], 0, "If your opponent's Active Pokémon is Poisoned, it is Knocked Out. (You can't use more than 1 GX attack in a game.)");
  for (const poisoned of [true, false]) {
    const { state } = board({ attacker: { attacks: [stinger], subtypes: ['Basic', 'GX'] }, defender: { poisoned }, energy: ['Psychic'] });
    const res = attack(state);
    assert.equal(res.error, null, res.reason);
    assert.equal(res.events.some((e) => e.type === 'pokemonKnockedOut'), poisoned, `poisoned: ${poisoned}`);
  }
});

// ── Tapu Lele GX (customhb-1232) ─────────────────────────────────────────────

const PSYCHIC_CHARGE = ability('Psychic Charge', "Whenever you attach a {P} Energy to this Pokémon, put a damage counter on your opponent's Active Pokémon.");
const TAPUS_WRATH = atk(
  "Tapu's Wrath GX",
  ['Psychic', 'Psychic', 'Psychic', 'Psychic', 'Psychic'],
  200,
  "If your opponent's Active Pokémon has 4 or more Energy attached, this attack costs 3 {P} less. This attack's damage bypasses all forms of damage reduction and immunity. (You can't use more than 1 GX attack in a game.)"
);

test('Tapu Lele GX Psychic Charge: attaching a {P} Energy puts a damage counter on the opponent\'s Active', () => {
  const { state, attacker } = board({
    attacker: { name: 'Tapu Lele GX', abilities: [PSYCHIC_CHARGE], types: ['Psychic'] },
    setup: (s) => s.players.p1.zones.hand.push(energy('Psychic'), energy('Fire')),
  });
  const psychic = state.players.p1.zones.hand.find((c) => c.name === 'Basic Psychic Energy');
  const res = run(state, { type: 'attachCard', playerId: 'p1', payload: { instanceId: psychic.instanceId, targetInstanceId: attacker.instanceId } });
  assert.equal(res.error, null, res.reason);
  assert.equal(active(res.state, 'p2').damage, 10);
});

test('Tapu Lele GX Psychic Charge ignores other Energy types', () => {
  const { state, attacker } = board({
    attacker: { name: 'Tapu Lele GX', abilities: [PSYCHIC_CHARGE], types: ['Psychic'] },
    setup: (s) => s.players.p1.zones.hand.push(energy('Fire')),
  });
  const fire = state.players.p1.zones.hand.find((c) => c.name === 'Basic Fire Energy');
  const res = run(state, { type: 'attachCard', playerId: 'p1', payload: { instanceId: fire.instanceId, targetInstanceId: attacker.instanceId } });
  assert.equal(res.error, null, res.reason);
  assert.equal(active(res.state, 'p2').damage || 0, 0);
});

test("Tapu Lele GX Tapu's Wrath GX costs 3 {P} less against an Active with 4 or more Energy", () => {
  const four = (s, { defender }) => s.players.p2.zones.active.push(...[0, 1, 2, 3].map(() => energy('Water', defender.instanceId)));
  const cheap = board({ attacker: { attacks: [TAPUS_WRATH], subtypes: ['Basic', 'GX'] }, energy: ['Psychic', 'Psychic'], setup: four });
  const res = attack(cheap.state);
  assert.equal(res.error, null, res.reason);
  assert.equal(dealt(res), 200);
  const full = board({ attacker: { attacks: [TAPUS_WRATH], subtypes: ['Basic', 'GX'] }, energy: ['Psychic', 'Psychic'] });
  assert.notEqual(attack(full.state).error, null, 'no discount against an Active with fewer Energy');
});

test("Tapu Lele GX Tapu's Wrath GX bypasses the Defending Pokémon's damage reduction", () => {
  const { state } = board({
    attacker: { attacks: [TAPUS_WRATH], subtypes: ['Basic', 'GX'] },
    defender: { abilities: [ability('Tough Skin', 'This Pokémon takes 60 less damage from attacks (after applying Weakness and Resistance).')] },
    energy: ['Psychic', 'Psychic', 'Psychic', 'Psychic', 'Psychic'],
  });
  const res = attack(state);
  assert.equal(res.error, null, res.reason);
  assert.equal(dealt(res), 200);
});

// ── Drednaw V / VMAX (customhb-1236, 1237) ───────────────────────────────────

test('Drednaw V Strong Jaw: 10 more damage for each {C} in the Defending Pokémon\'s Retreat Cost, after W/R', () => {
  const { state } = board({
    attacker: {
      abilities: [ability('Strong Jaw', "This Pokémon's attacks do 10 more damage for each {C} in your opponent's Active Pokémon's Retreat Cost. (after applying Weakness and Resistance).")],
      attacks: [atk('Bite', [], 50, '')],
      types: ['Water'],
    },
    defender: { retreatCost: ['Colorless', 'Colorless', 'Colorless'], weakness: { type: 'Water', value: 2 } },
  });
  const res = attack(state);
  assert.equal(res.error, null, res.reason);
  assert.equal(dealt(res), 130, '50 × 2 for Weakness, then +30');
});

test("Drednaw V Powerful Bite: the Defending Pokémon can't retreat during the opponent's next turn", () => {
  const { state } = board({
    attacker: { attacks: [atk('Powerful Bite', ['Water', 'Water', 'Colorless'], 110, "During your opponent's next turn, the Defending Pokémon can't retreat.")] },
    energy: ['Water', 'Water', 'Water'],
    setup: (s, { defender }) => s.players.p2.zones.active.push(energy('Water', defender.instanceId), energy('Water', defender.instanceId)),
  });
  const res = attack(state);
  assert.equal(res.error, null, res.reason);
  assert.equal(res.state.turn.player, 'p2');
  const bench = roots(res.state, 'p2', 'bench')[0];
  const retreat = run(res.state, { type: 'retreat', playerId: 'p2', payload: { benchInstanceId: bench.instanceId, targetInstanceId: bench.instanceId } });
  assert.notEqual(retreat.error, null);
});

test('Drednaw VMAX G-Max Stonesurge: each Energy the opponent attaches next turn puts 4 counters there', () => {
  const { state } = board({
    attacker: { attacks: [atk('G-Max Stonesurge', ['Water', 'Water', 'Colorless'], 140, "During your opponent's next turn, whenever your opponent attaches an Energy card to a Pokémon, put 4 damage counters on that Pokémon.")] },
    energy: ['Water', 'Water', 'Water'],
    setup: (s) => s.players.p2.zones.hand.push(energy('Grass')),
  });
  const res = attack(state);
  assert.equal(res.error, null, res.reason);
  const target = roots(res.state, 'p2', 'bench')[0];
  const grass = res.state.players.p2.zones.hand.find((c) => c.name === 'Basic Grass Energy');
  const attached = run(res.state, { type: 'attachCard', playerId: 'p2', payload: { instanceId: grass.instanceId, targetInstanceId: target.instanceId } });
  assert.equal(attached.error, null, attached.reason);
  assert.equal(roots(attached.state, 'p2', 'bench').find((c) => c.instanceId === target.instanceId).damage, 40);
});

// ── Tapu Fini GX (customhb-1238) ─────────────────────────────────────────────

test('Tapu Fini GX Soak: on heads the Defending Pokémon is weak to {W} (×2)', () => {
  let found = false;
  for (let seed = 1; seed < 12 && !found; seed++) {
    const { state } = board({
      attacker: {
        types: ['Water'],
        attacks: [atk('Soak', ['Water'], 0, "Flip a coin. If heads, your opponent's Active Pokémon is now weak to {W}."), atk('Splash', [], 50, '')],
      },
      energy: ['Water'],
    });
    const soaked = applyCommand(state, { type: 'attack', playerId: 'p1', payload: { attackIndex: 0 } }, createRng(seed));
    assert.equal(soaked.error, null, soaked.reason);
    if (soaked.events.find((e) => e.type === 'attackCoinFlipped')?.coin !== 'heads') continue;
    found = true;
    const hit = attack(pass(soaked.state, 'p2').state, 1);
    assert.equal(hit.error, null, hit.reason);
    assert.equal(dealt(hit), 100);
  }
  assert.ok(found, 'a seed flipped heads');
});

test('Tapu Fini GX Hydro Shot discards 2 {W} Energy and does 100 to a chosen Pokémon', () => {
  const { state, attacker } = board({
    attacker: { attacks: [atk('Hydro Shot', ['Water', 'Water', 'Colorless'], 0, "Discard 2 Water Energy from this Pokémon. This attack does 100 damage to 1 of your opponent's Pokémon. (Don't apply Weakness and Resistance for Benched Pokémon.)")] },
    energy: ['Water', 'Water', 'Fire'],
  });
  const target = roots(state, 'p2', 'bench')[0];
  const res = resolveAll(attack(state), (pc) =>
    pc.options.some((o) => o.instanceId === target.instanceId) ? [target.instanceId] : pc.options.slice(0, Math.max(pc.min ?? 1, 1)).map((o) => o.instanceId)
  );
  assert.equal(res.error, null, res.reason);
  assert.equal(roots(res.state, 'p2', 'bench').find((c) => c.instanceId === target.instanceId).damage, 100);
  assert.deepEqual(attachedTo(res.state, 'p1', attacker).map((c) => c.name), ['Basic Fire Energy']);
});

// ── Ampharos GX (customhb-1240) ──────────────────────────────────────────────

test('Ampharos GX Power Recharge puts every Electropower from the discard pile into the hand', () => {
  const { state } = board({
    attacker: { attacks: [atk('Power Recharge', ['Lightning'], 30, 'Put all Electropower cards from your discard pile into your hand.')] },
    energy: ['Lightning'],
    setup: (s) => s.players.p1.zones.discard.push(item('Electropower'), item('Electropower'), item('Potion')),
  });
  const res = resolveAll(attack(state));
  assert.equal(res.error, null, res.reason);
  assert.equal(res.state.players.p1.zones.hand.filter((c) => c.name === 'Electropower').length, 2);
  assert.ok(res.state.players.p1.zones.discard.some((c) => c.name === 'Potion'));
});

test('Ampharos GX Impact Bolt discards all {L} Energy from it', () => {
  const { state, attacker } = board({
    attacker: { attacks: [atk('Impact Bolt', ['Lightning', 'Lightning'], 130, 'Discard all Lightning Energy from this Pokémon.')] },
    energy: ['Lightning', 'Lightning', 'Fire'],
  });
  const res = attack(state);
  assert.equal(res.error, null, res.reason);
  assert.equal(dealt(res), 130);
  assert.deepEqual(attachedTo(res.state, 'p1', attacker).map((c) => c.name), ['Basic Fire Energy']);
});

test('Ampharos GX Electrical Engineering Degree GX puts up to 4 Energy from the deck into the hand', () => {
  const { state } = board({
    attacker: { attacks: [atk('Electrical Engineering Degree GX', ['Lightning'], 0, "Search your deck for up to 4 Energy cards, reveal them, and put them into your hand. Then, shuffle your deck. (You can't use more than 1 GX attack in a game.)")], subtypes: ['Basic', 'GX'] },
    energy: ['Lightning'],
    setup: (s) => s.players.p1.zones.deck.push(...['Lightning', 'Lightning', 'Fire', 'Water', 'Grass'].map((t) => energy(t))),
  });
  const res = resolveAll(attack(state), (pc) => pc.options.slice(0, pc.max ?? 1).map((o) => o.instanceId));
  assert.equal(res.error, null, res.reason);
  assert.equal(res.state.players.p1.zones.hand.filter((c) => /Energy/.test(c.name)).length, 4);
});

// ── Lycanroc GX, Incineroar GX / ex ──────────────────────────────────────────

test('Lycanroc GX Splintered Shards GX does 50 to each of the opponent\'s Pokémon', () => {
  const { state } = board({
    attacker: { attacks: [atk('Splintered Shards GX', ['Fighting'], 0, "This attack does 50 damage to each of your opponent's Pokémon. (Do not apply Weakness and Resistance for Benched Pokémon). (You can't use more than 1 GX attack in a game.)")], subtypes: ['Basic', 'GX'] },
    energy: ['Fighting'],
  });
  const res = attack(state);
  assert.equal(res.error, null, res.reason);
  assert.equal(active(res.state, 'p2').damage, 50);
  assert.deepEqual(roots(res.state, 'p2', 'bench').map((c) => c.damage), [50, 50]);
});

test('Incineroar GX Suplex: the opponent picks the Benched Pokémon that becomes Active', () => {
  const { state, defender } = board({
    attacker: { attacks: [atk('Suplex', ['Fire'], 30, "Switch out your opponent's Pokémon (Your opponent chooses the new Active Pokémon.)")] },
    energy: ['Fire'],
  });
  let res = attack(state);
  assert.equal(res.error, null, res.reason);
  assert.equal(res.state.pendingChoice?.player, 'p2', 'the opponent chooses');
  res = resolveAll(res);
  assert.equal(res.error, null, res.reason);
  assert.ok(roots(res.state, 'p2', 'bench').some((c) => c.instanceId === defender.instanceId));
  assert.equal(roots(res.state, 'p2', 'bench').find((c) => c.instanceId === defender.instanceId).damage, 30);
});

test("Incineroar GX Darkest Lariat ignores effects on the Defending Pokémon", () => {
  const { state } = board({
    attacker: { attacks: [atk('Darkest Lariat', ['Fire', 'Fire'], 80, "This attack's damage isn't affected by any effects on your opponent's Active Pokémon.")] },
    defender: { abilities: [ability('Tough Skin', 'This Pokémon takes 60 less damage from attacks (after applying Weakness and Resistance).')] },
    energy: ['Fire', 'Fire'],
  });
  const res = attack(state);
  assert.equal(res.error, null, res.reason);
  assert.equal(dealt(res), 80);
});

test('Incineroar GX Burning Slam GX Burns the Defending Pokémon', () => {
  const { state } = board({
    attacker: { attacks: [atk('Burning Slam GX', ['Fire', 'Fire'], 140, "Your opponent's Active Pokémon is now Burned. (You can't use more than 1 GX attack in a game.)")], subtypes: ['Basic', 'GX'] },
    energy: ['Fire', 'Fire'],
  });
  const res = attack(state);
  assert.equal(res.error, null, res.reason);
  assert.equal(dealt(res), 140);
  assert.ok(res.events.some((e) => e.type === 'specialConditionUpdated' && /Burn/.test(JSON.stringify(e))) || active(res.state, 'p2').burned);
});

test('Incineroar GX Crushing Punch discards a Special Energy from the Defending Pokémon', () => {
  const { state } = board({
    attacker: { attacks: [atk('Crushing Punch', ['Colorless', 'Colorless', 'Colorless'], 130, "Discard a Special Energy from your opponent's Active Pokémon.")] },
    energy: ['Fire', 'Fire', 'Fire'],
    setup: (s, { defender }) => s.players.p2.zones.active.push(special(defender.instanceId), energy('Water', defender.instanceId)),
  });
  const res = resolveAll(attack(state));
  assert.equal(res.error, null, res.reason);
  assert.deepEqual(attachedTo(res.state, 'p2', active(res.state, 'p2')).map((c) => c.name), ['Basic Water Energy']);
});

test("Incineroar ex Intimidate: the opponent's Active does 20 less while Incineroar ex is Active", () => {
  const { state } = board({
    attacker: { attacks: [atk('Hit', [], 100, '')] },
    defender: { abilities: [ability('Intimidate', "As long as this Pokémon is in your Active Spot, your opponent's Active Pokémon's attacks do 20 less damage (before applying Weakness and Resistance).")] },
  });
  const res = attack(state);
  assert.equal(res.error, null, res.reason);
  assert.equal(dealt(res), 80);
});

test('Incineroar ex Parting Shot switches it out, and the new Defending Pokémon does 40 less next turn', () => {
  const { state, attacker } = board({
    attacker: { attacks: [atk('Parting Shot', ['Fire', 'Colorless'], 0, "Switch this Pokémon with 1 of your Benched Pokémon. During your opponent's next turn, your opponent's Active Pokémon's attacks do 40 less damage. (Before applying Weakness and Resistance.)")] },
    defender: { attacks: [atk('Hit', [], 100, '')] },
    energy: ['Fire', 'Fire'],
  });
  const res = resolveAll(attack(state));
  assert.equal(res.error, null, res.reason);
  assert.ok(roots(res.state, 'p1', 'bench').some((c) => c.instanceId === attacker.instanceId));
  const back = attack(res.state, 0, 'p2');
  assert.equal(back.error, null, back.reason);
  assert.equal(dealt(back), 60);
});

// ── Ursaluna (customhb-1252, 1255, 1256) ─────────────────────────────────────

test('Ursaluna V Peat Shoulder does 10 less for each damage counter on it', () => {
  const { state } = board({
    attacker: { attacks: [atk('Peat Shoulder', ['Fighting', 'Fighting', 'Fighting'], '160-', 'This attack does 10 less damage for each damage counter on this Pokémon.')], damage: 40 },
    energy: ['Fighting', 'Fighting', 'Fighting'],
  });
  const res = attack(state);
  assert.equal(res.error, null, res.reason);
  assert.equal(dealt(res), 120);
});

const BLOOD_MOON = atk('Blood Moon', ['Fighting', 'Fighting', 'Fighting', 'Fighting', 'Fighting'], 180, "During your next turn, this Pokémon can't attack.");

test('Bloodmoon Ursaluna ex Seasoned Skill: Blood Moon costs {F} less for each Prize the opponent took', () => {
  for (const [symbol, attachType] of [['{F}', 'Fighting'], ['{C}', 'Water']]) {
    const { state } = board({
      attacker: { abilities: [ability('Seasoned Skill', `Blood Moon used by this Pokémon costs ${symbol} less for each Prize card your opponent has taken.`)], attacks: [BLOOD_MOON] },
      energy: [attachType === 'Water' ? 'Fighting' : 'Fighting', 'Fighting'],
      setup: (s) => s.players.p2.zones.prizes.splice(3),
    });
    const res = attack(state);
    assert.equal(res.error, null, `${symbol}: ${res.reason}`);
    assert.equal(dealt(res), 180);
  }
});

test("Bloodmoon Ursaluna ex Blood Moon: it can't attack during its next turn", () => {
  const { state } = board({ attacker: { attacks: [BLOOD_MOON] }, energy: ['Fighting', 'Fighting', 'Fighting', 'Fighting', 'Fighting'] });
  const res = attack(state);
  assert.equal(res.error, null, res.reason);
  const back = pass(res.state, 'p2');
  assert.equal(back.error, null, back.reason);
  assert.notEqual(attack(back.state).error, null);
});

// ── Whimsicott GX, Aerodactyl GX ─────────────────────────────────────────────

test('Whimsicott GX Toy Box GX puts up to 3 cards from the deck into the hand', () => {
  const { state } = board({
    attacker: { attacks: [atk('Toy Box GX', ['Fairy', 'Fairy'], 0, "Search your deck for up to 3 cards and put them into your hand. Then, shuffle your deck. (You can't use more than 1 GX attack in a game.)")], subtypes: ['Basic', 'GX'] },
    energy: ['Fairy', 'Fairy'],
  });
  const before = state.players.p1.zones.hand.length;
  const res = resolveAll(attack(state), (pc) => pc.options.slice(0, pc.max ?? 1).map((o) => o.instanceId));
  assert.equal(res.error, null, res.reason);
  assert.equal(res.state.players.p1.zones.hand.length, before + 3);
});

test("Aerodactyl GX Primal Winds: the opponent's Basic Pokémon's attacks cost {C} more", () => {
  const winds = ability('Primal Winds', "As long as this Pokémon is your Active Pokémon, your opponent's Basic Pokémon's attacks cost Colorless more.");
  const basic = board({ attacker: { attacks: [atk('Hit', ['Fire'], 30, '')] }, defender: { abilities: [winds] }, energy: ['Fire'] });
  assert.notEqual(attack(basic.state).error, null, 'a Basic pays {C} more');
  const paid = board({ attacker: { attacks: [atk('Hit', ['Fire'], 30, '')] }, defender: { abilities: [winds] }, energy: ['Fire', 'Fire'] });
  assert.equal(attack(paid.state).error, null);
  const stage1 = board({ attacker: { attacks: [atk('Hit', ['Fire'], 30, '')], stage: 'Stage 1' }, defender: { abilities: [winds] }, energy: ['Fire'] });
  assert.equal(attack(stage1.state).error, null, 'an Evolution is not taxed');
});

// ── Mount Coronet (customhb-1216) ────────────────────────────────────────────

const CORONET =
  'For as long as this Stadium is in play, each player turns all of their Prize cards face up. Once during each player\'s turn, that player may put 1 of their Prize cards into their hand, then put 1 card from their hand as a Prize card. When this Stadium is removed from play, each player shuffles all of their Prize cards into their deck. Then, each player puts that many cards from the top of their deck as Prize cards.';

test('Mount Coronet swaps 1 Prize card for 1 card from the hand, once a turn', () => {
  const { state } = board({
    setup: (s) => {
      s.stadium = createCard({ instanceId: 900, name: 'Mount Coronet', supertype: 'Trainer', subtypes: ['Stadium'], type: 'Stadium', trainerType: 'Stadium', text: CORONET, ownerId: 'p1' });
    },
  });
  const prize = state.players.p1.zones.prizes[2];
  const handCard = state.players.p1.zones.hand[0];
  let res = run(state, { type: 'stadium-effect', playerId: 'p1', payload: {} });
  assert.equal(res.error, null, res.reason);
  res = resolveAll(res, (pc) => [/Prize card to put into your hand/.test(pc.prompt) ? prize.instanceId : handCard.instanceId]);
  assert.equal(res.error, null, res.reason);
  const p1 = res.state.players.p1.zones;
  assert.equal(p1.prizes.length, 6);
  assert.ok(p1.hand.some((c) => c.instanceId === prize.instanceId));
  assert.ok(p1.prizes.some((c) => c.instanceId === handCard.instanceId));
  assert.notEqual(run(res.state, { type: 'stadium-effect', playerId: 'p1', payload: {} }).error, null, 'once a turn');
});

test('Mount Coronet: leaving play shuffles each player\'s Prize cards into the deck and lays that many again', () => {
  const coronet = createCard({ instanceId: 900, name: 'Mount Coronet', supertype: 'Trainer', subtypes: ['Stadium'], type: 'Stadium', trainerType: 'Stadium', text: CORONET });
  assert.deepEqual(parseStadiumPrizeReveal(coronet), { reshuffleOnRemoval: true });
  const { state } = board({ setup: (s) => s.players.p2.zones.prizes.splice(4) });
  state.stadium = coronet;
  settlePrizeStadium(state, { rng: rng(), events: [] });
  state.stadium = null;
  const events = [];
  settlePrizeStadium(state, { rng: rng(), events });
  assert.equal(events.filter((e) => e.type === 'deckShuffled').length, 2);
  assert.equal(state.players.p1.zones.prizes.length, 6);
  assert.equal(state.players.p2.zones.prizes.length, 4, 'that many cards: the opponent had 4 left');
  assert.equal(state.players.p1.zones.deck.length + state.players.p1.zones.prizes.length, 16);
});

// Heatran GX Flash Fire (customhb-1077) is not run yet (its duration is the user's call); until it is,
// it must not turn into an always-on +40.
test('Heatran GX Flash Fire adds nothing to an attack when nothing has damaged Heatran', () => {
  const { state } = board({
    attacker: {
      abilities: [ability('Flash Fire', "If your opponent's Active Pokémon has any {R} Energy attached and damages this Pokémon, this Pokémon's attacks do 40 more damage. (Before applying Weakness and Resistance).")],
      attacks: [atk('Hit', [], 100, '')],
    },
    setup: (s, { defender }) => s.players.p2.zones.active.push(energy('Fire', defender.instanceId)),
  });
  const res = attack(state);
  assert.equal(res.error, null, res.reason);
  assert.equal(dealt(res), 100);
});
