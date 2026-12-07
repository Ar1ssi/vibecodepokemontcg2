// Mewtwo & Thanos-GX (TAG TEAM, custom card; not in the corpora or TCGdex). Source: the user's scan,
// verbatim; energy symbols read from its icons (Titan Crush's is {D}; Decimation GX's are {W} {R} {F} {L}).
//   {P}{P}        Soul Gem: "Move an opponent's Benched Pokémon and all cards attached to it, to the Lost
//                 Zone. Your opponent takes 1 Prize Card."
//   {P}{P}{C} 100+ Titan Crush: "Draw 1 card. If it is a {D} Energy, this attack does 100 more damage."
//   {P}+      Decimation GX: "Discard half the Energy, (rounded down) from each Pokémon. If this Pokémon has
//                 a {W}, {R}, {F}, and {L} Energy attached to it (in addition to this attack's cost), Discard
//                 (rounded down): Half of your opponent's Deck, cards in hand, and Bench, then take half of
//                 your remaining Prize Cards. (You can't use more than 1 GX attack in a game.)"
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGameState, createPlayerZones } from '../state.mjs';
import { createCard } from '../cards.mjs';
import { createRng } from '../rng.mjs';
import { applyCommand } from '../reduce.mjs';
import { parseAttackSteps } from '../rules/attack-steps.mjs';
import { parseAttackDamage } from '../rules/damage-parser.mjs';

const SOUL_GEM =
  "Move an opponent's Benched Pokémon and all cards attached to it, to the Lost Zone. Your opponent takes 1 Prize Card.";
const TITAN_CRUSH = 'Draw 1 card. If it is a {D} Energy, this attack does 100 more damage.';
const DECIMATION =
  "Discard half the Energy, (rounded down) from each Pokémon. If this Pokémon has a {W}, {R}, {F}, and {L} Energy attached to it (in addition to this attack's cost), Discard (rounded down): Half of your opponent's Deck, cards in hand, and Bench, then take half of your remaining Prize Cards. (You can't use more than 1 GX attack in a game.)";

let nextId = 1;
const mon = (name, extra = {}) =>
  createCard({ instanceId: nextId++, name, supertype: 'Pokémon', stage: 'Basic', hp: 300, ...extra });
const energy = (type, attachedTo = null) =>
  createCard({
    instanceId: nextId++,
    name: `Basic ${type} Energy`,
    supertype: 'Energy',
    subtypes: ['Basic'],
    energyType: type,
    attachedTo,
  });
const thanos = () =>
  mon('Mewtwo & Thanos-GX', {
    hp: 270,
    subtypes: ['Basic', 'TAG TEAM', 'GX'],
    types: ['Psychic'],
    attacks: [
      { name: 'Soul Gem', cost: ['Psychic', 'Psychic'], damage: 0, text: SOUL_GEM },
      { name: 'Titan Crush', cost: ['Psychic', 'Psychic', 'Colorless'], damage: '100+', text: TITAN_CRUSH },
      { name: 'Decimation GX', cost: ['Psychic'], damage: 0, text: DECIMATION },
    ],
  });

function game(setup) {
  const state = createGameState({ gameId: 'mewtwo-thanos-gx', seed: 7, rulesEnabled: false });
  for (const id of ['p1', 'p2']) {
    state.players[id] = { playerId: id, username: id, zones: createPlayerZones(), flags: {} };
    for (let i = 0; i < 6; i++) state.players[id].zones.prizes.push(mon(`${id} prize ${i}`));
    for (let i = 0; i < 15; i++) state.players[id].zones.deck.push(mon(`${id} deck ${i}`));
  }
  state.turn = { player: 'p1', number: 5, phase: 'main' };
  setup(state.players.p1, state.players.p2);
  return state;
}

function runAttack(state, attackIndex, pick = (pc) => pc.options.slice(0, Math.max(pc.min || 0, 1)).map((o) => o.instanceId)) {
  let res = applyCommand(state, { type: 'attack', playerId: 'p1', payload: { attackIndex } }, createRng(7));
  assert.equal(res.error, null, res.reason);
  const events = [...(res.events || [])];
  const choices = [];
  for (let guard = 1; res.state.pendingChoice && guard < 20; guard++) {
    const pc = res.state.pendingChoice;
    choices.push(pc);
    res = applyCommand(
      res.state,
      { type: 'resolveChoice', playerId: pc.player, payload: { choiceId: pc.choiceId, selection: pick(pc) } },
      createRng(7 + guard)
    );
    assert.equal(res.error, null, res.reason);
    events.push(...(res.events || []));
  }
  return { ...res, events, choices };
}

const root = (zone) => zone.find((c) => !c.attachedTo);
const attachedTo = (player, card) =>
  [...player.zones.active, ...player.zones.bench].filter((c) => c.attachedTo === card.instanceId);

test('Titan Crush: a drawn {D} Energy adds 100 damage and is shown', () => {
  const state = game((p1, p2) => {
    const attacker = thanos();
    p1.zones.active.push(attacker);
    p1.zones.deck.unshift(createCard({ ...energy('Darkness'), instanceId: 9001 }));
    p2.zones.active.push(mon('Defender'));
  });
  const res = runAttack(state, 1);
  assert.equal(root(res.state.players.p2.zones.active).damage, 200);
  assert.ok(res.state.players.p1.zones.hand.some((c) => c.instanceId === 9001));
  assert.ok(res.events.some((e) => e.type === 'cardsRevealed' && e.cards.some((c) => c.instanceId === 9001)));
});

test('Titan Crush: any other drawn card leaves the base 100', () => {
  const state = game((p1, p2) => {
    p1.zones.active.push(thanos());
    p1.zones.deck.unshift(energy('Fire'));
    p2.zones.active.push(mon('Defender'));
  });
  const res = runAttack(state, 1);
  assert.equal(root(res.state.players.p2.zones.active).damage, 100);
});

test('Soul Gem: the chosen Benched Pokémon and its cards go to the Lost Zone; the opponent takes 1 Prize', () => {
  let target;
  const state = game((p1, p2) => {
    p1.zones.active.push(thanos());
    p2.zones.active.push(mon('Defender'));
    target = mon('Bench A');
    p2.zones.bench.push(target, energy('Water', target.instanceId), mon('Bench B'));
  });
  const handBefore = state.players.p2.zones.hand.length;
  const res = runAttack(state, 0, (pc) =>
    pc.options.some((o) => o.instanceId === target.instanceId) ? [target.instanceId] : pc.options.slice(0, pc.min || 1).map((o) => o.instanceId)
  );
  const p2 = res.state.players.p2;
  assert.deepEqual(p2.zones.lostZone.map((c) => c.name).sort(), ['Basic Water Energy', 'Bench A']);
  assert.deepEqual(p2.zones.bench.map((c) => c.name), ['Bench B']);
  assert.equal(p2.zones.prizes.length, 5, 'the opponent took 1 Prize');
  assert.equal(p2.zones.hand.length, handBefore + 2, 'the Prize plus the turn-start draw');
  assert.equal(res.state.players.p1.zones.prizes.length, 6, 'the attacker takes none');
  assert.ok(!res.events.some((e) => e.type === 'pokemonKnockedOut'), 'the Lost Zone move is not a Knock Out');
});

test('Soul Gem: the opponent taking their last Prize wins them the game', () => {
  const state = game((p1, p2) => {
    p1.zones.active.push(thanos());
    p2.zones.active.push(mon('Defender'));
    p2.zones.bench.push(mon('Bench A'));
    p2.zones.prizes.splice(1);
  });
  const res = runAttack(state, 0);
  assert.equal(res.state.turn.phase, 'ended');
  assert.equal(res.state.winner, 'p2');
});

// Custom-set Energy (the user's game log, customhb-383 "Basic Water Energy"): a name and `type: 'Energy'`,
// no energyType, types or supertype.
const namedEnergy = (type, attachedTo = null) =>
  createCard({ instanceId: nextId++, name: `Basic ${type} Energy`, type: 'Energy', supertype: '', subtypes: [], attachedTo });

function decimationBoard({ stones, nameOnly = false }) {
  const stone = nameOnly ? namedEnergy : energy;
  return game((p1, p2) => {
    const attacker = thanos();
    p1.zones.active.push(attacker, stone('Psychic', attacker.instanceId));
    if (stones) for (const type of ['Water', 'Fire', 'Fighting', 'Lightning']) p1.zones.active.push(stone(type, attacker.instanceId));
    const benched = mon('Own Bench');
    p1.zones.bench.push(benched, energy('Psychic', benched.instanceId), energy('Psychic', benched.instanceId));
    const defender = mon('Defender');
    p2.zones.active.push(defender, energy('Grass', defender.instanceId), energy('Grass', defender.instanceId), energy('Grass', defender.instanceId));
    p2.zones.bench.push(mon('Bench A'), mon('Bench B'), mon('Bench C'), mon('Bench D'), mon('Bench E'));
    for (let i = 0; i < 7; i++) p2.zones.hand.push(mon(`p2 hand ${i}`));
  });
}

test('Decimation GX with {W}{R}{F}{L} beyond its cost: halves deck, hand, Bench and takes half the Prizes', () => {
  const state = decimationBoard({ stones: true });
  const res = runAttack(state, 2);
  const { p1, p2 } = res.state.players;
  // The attack ends the turn, so the opponent has drawn 1 card since.
  assert.equal(p2.zones.deck.length, 7, '15 → 8 (7 discarded), then the turn-start draw');
  assert.equal(p2.zones.hand.length, 5, '7 → 4 (3 discarded at random), then the turn-start draw');
  assert.equal(p2.zones.bench.filter((c) => !c.attachedTo).length, 3, '5 → 3 (2 discarded)');
  assert.equal(p1.zones.prizes.length, 3, '6 → 3');
  // Then half the Energy from each Pokémon: 5 → 3 on the attacker, 2 → 1 on its Bench, 3 → 2 on the Defender.
  assert.equal(attachedTo(p1, root(p1.zones.active)).length, 3);
  assert.equal(attachedTo(p1, root(p1.zones.bench)).length, 1);
  assert.equal(attachedTo(p2, root(p2.zones.active)).length, 2);
  assert.ok(!res.events.some((e) => e.type === 'pokemonKnockedOut'));
});

test('Decimation GX reads the four Energy from custom-set cards that carry only their name', () => {
  const res = runAttack(decimationBoard({ stones: true, nameOnly: true }), 2);
  const { p1, p2 } = res.state.players;
  assert.ok(!res.events.some((e) => e.type === 'effectStepSkipped' && e.reason === 'extra_energy_unmet'));
  assert.equal(p2.zones.deck.length, 7, '15 → 8, then the turn-start draw');
  assert.equal(p2.zones.bench.filter((c) => !c.attachedTo).length, 3, '5 → 3');
  assert.equal(p1.zones.prizes.length, 3, '6 → 3');
});

test('Decimation GX without the four Energy only halves the Energy on each Pokémon', () => {
  const state = decimationBoard({ stones: false });
  const res = runAttack(state, 2);
  const { p1, p2 } = res.state.players;
  assert.equal(p2.zones.deck.length, 14, 'only the turn-start draw');
  assert.equal(p2.zones.hand.length, 8);
  assert.equal(p2.zones.bench.filter((c) => !c.attachedTo).length, 5);
  assert.equal(p1.zones.prizes.length, 6);
  assert.equal(attachedTo(p1, root(p1.zones.active)).length, 1, '1 Energy: half rounds down to 0');
  assert.equal(attachedTo(p1, root(p1.zones.bench)).length, 1);
  assert.equal(attachedTo(p2, root(p2.zones.active)).length, 2);
});

test('Decimation GX: the attacker picks which Energy each Pokémon discards', () => {
  const state = decimationBoard({ stones: true });
  const keep = new Set();
  const res = runAttack(state, 2, (pc) => {
    if (!/Energy to discard/.test(pc.prompt)) return pc.options.slice(0, Math.max(pc.min || 0, 1)).map((o) => o.instanceId);
    const picks = pc.options.filter((o) => !/Psychic/.test(o.name) || pc.options.every((x) => /Psychic/.test(x.name))).slice(0, pc.min);
    for (const o of pc.options) if (!picks.includes(o)) keep.add(o.instanceId);
    return picks.map((o) => o.instanceId);
  });
  const { p1 } = res.state.players;
  const left = attachedTo(p1, root(p1.zones.active)).map((c) => c.name);
  assert.ok(left.includes('Basic Psychic Energy'), 'the chosen Energy stays');
  assert.equal(left.length, 3);
});

test('parse: the three attacks read as their steps, and the Prize clauses are not per-Prize damage', () => {
  const soul = parseAttackSteps(SOUL_GEM, { selfName: 'Mewtwo & Thanos-GX' });
  assert.deepEqual(soul.after.map((s) => s.type), ['atkLostZoneOppBench', 'atkTakePrize']);
  assert.equal(soul.after[1].side, 'opponent');
  const titan = parseAttackSteps(TITAN_CRUSH);
  assert.deepEqual(titan.before, [{ type: 'atkDraw', count: 1, countsForDamage: true }]);
  const gx = parseAttackSteps(DECIMATION);
  assert.deepEqual(gx.after.map((s) => s.type), ['atkMill', 'atkDiscardOppHand', 'atkDiscardOppPokemon', 'atkTakePrize', 'atkDiscardHalfEnergyEach']);
  for (const text of [SOUL_GEM, DECIMATION]) {
    assert.ok(!parseAttackDamage({ damage: 0, text }, {}, {}, { opponentPrizes: 6 }).components.includes('per-prize'));
  }
});

test('no steal: the attacker-side Prize take and the Torkoal-style mill keep their steps', () => {
  assert.equal(parseAttackSteps('Take 2 Prize cards.').after[0].side, undefined);
  const torkoal = parseAttackSteps('Discard the top card of your deck. If that card is a {R} Energy card, this attack does 90 more damage.');
  assert.equal(torkoal.before[0].type, 'atkMill');
  assert.equal(parseAttackSteps('Draw a card.').after[0].type, 'atkDraw');
});
