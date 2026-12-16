// Lost Zone attacks and Knock Out replacements that ran wrong or not at all. Attack text is
// TCGdex's, verbatim (card ids in each test name).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGameState } from '../state.mjs';
import { createCard } from '../cards.mjs';
import { createRng } from '../rng.mjs';
import { applyCommand } from '../reduce.mjs';
import { parseAttackSteps } from '../rules/attack-steps.mjs';

const pokemon = (props) =>
  createCard({ supertype: 'Pokémon', type: 'Pokémon', stage: 'Basic', subtypes: ['Basic'], ...props });
const energy = (instanceId, attachedTo = null, energyType = 'Lightning') =>
  createCard({
    instanceId,
    name: `Basic ${energyType} Energy`,
    supertype: 'Energy',
    subtypes: ['Basic'],
    energyType,
    attachedTo,
  });
const tool = (instanceId) =>
  createCard({ instanceId, name: 'Tool', supertype: 'Trainer', subtypes: ['Pokémon Tool'], type: 'Pokémon Tool' });

function board({ name = 'Attacker', text, damage = '', defenderHp = 200, oppBench = [], attached = [] }) {
  const state = createGameState({ players: { p1: { username: 'Ash' }, p2: { username: 'Gary' } }, rulesEnabled: true });
  state.turn = { player: 'p1', number: 3, phase: 'main' };
  state.players.p1.zones.active.push(pokemon({ instanceId: 1, name, hp: 300, attacks: [{ name: 'Hit', cost: [], damage, text }] }));
  state.players.p1.zones.bench.push(pokemon({ instanceId: 2, name: 'Backup', hp: 60 }));
  for (const card of attached) state.players.p1.zones.active.push(card);
  state.players.p2.zones.active.push(pokemon({ instanceId: 20, name: 'Defender', hp: defenderHp }));
  for (const props of oppBench) state.players.p2.zones.bench.push(pokemon(props));
  for (const playerId of ['p1', 'p2']) {
    const offset = playerId === 'p1' ? 0 : 50;
    for (let i = 0; i < 6; i += 1) {
      state.players[playerId].zones.prizes.push(createCard({ instanceId: 1000 + offset + i, name: 'Prize' }));
      state.players[playerId].zones.deck.push(createCard({ instanceId: 2000 + offset + i, name: 'Deck Card' }));
    }
  }
  return state;
}

const run = (state, seed = 5) => {
  let res = applyCommand(state, { type: 'attack', payload: { attackIndex: 0 }, playerId: 'p1' }, createRng(seed));
  assert.ok(!res.error, res.error);
  return res;
};
const choose = (res, selection) => {
  const pc = res.state.pendingChoice;
  const next = applyCommand(
    res.state,
    { type: 'resolveChoice', payload: { choiceId: pc.choiceId, selection }, playerId: pc.player },
    createRng(5)
  );
  assert.ok(!next.error, next.error);
  return next;
};
const ids = (cards = []) => cards.map((c) => c.instanceId).sort((a, b) => a - b);
const lastDamage = (res) => res.events.filter((e) => e.type === 'attackExecuted').pop()?.damage;

test('Lost March (Cottonee sm12-147): the ◇ wording counts your Pokémon in the Lost Zone', () => {
  const state = board({
    text: 'This attack does 20 damage for each of your Pokémon, except ◇ (Prism Star) Pokémon, in the Lost Zone.',
    damage: '20×',
  });
  state.players.p1.zones.lostZone = [30, 31, 32, 33].map((id) => pokemon({ instanceId: id, name: 'Lost Mon' }));
  assert.equal(run(state).state.players.p2.zones.active[0].damage, 80);
});

test("Garbage Attack (Porygon2 swsh11-141) counts Tools in both players' Lost Zones once", () => {
  const state = board({
    text: "This attack does 20 damage for each Pokémon Tool card in the Lost Zone (both yours and your opponent's).",
    damage: '20×',
  });
  state.players.p1.zones.lostZone = [tool(30), tool(31), energy(32)];
  state.players.p2.zones.lostZone = [tool(33)];
  assert.equal(run(state).state.players.p2.zones.active[0].damage, 60);
});

test('Lost Burn (Magnezone hgss4-96) counts the Energy put in the Lost Zone, not the Energy attached', () => {
  const state = board({
    name: 'Magnezone',
    text: 'Put as many Energy cards attached to your Pokémon as you like in the Lost Zone. This attack does 50 damage times the number of Energy cards put in the Lost Zone in this way.',
    damage: '50×',
    attached: [40, 41, 42, 43].map((id) => energy(id, 1)),
  });
  const asked = run(state);
  assert.ok(asked.state.pendingChoice, 'the player chooses how many Energy');
  const done = choose(asked, [40, 41]);
  assert.deepEqual(ids(done.state.players.p1.zones.lostZone), [40, 41]);
  assert.equal(done.state.players.p2.zones.active[0].damage, 100);
});

test('See Off (Mew hgss4-97) puts the searched Pokémon in the Lost Zone, not the hand', () => {
  const state = board({
    name: 'Mew',
    text: 'Search your deck for 1 Pokémon and put it in the Lost Zone. Shuffle your deck afterward.',
  });
  state.players.p1.zones.deck.push(pokemon({ instanceId: 60, name: 'Deck Mon' }));
  const asked = run(state);
  assert.match(asked.state.pendingChoice.prompt, /Lost Zone/);
  const done = choose(asked, [60]);
  assert.deepEqual(ids(done.state.players.p1.zones.lostZone), [60]);
  assert.ok(!ids(done.state.players.p1.zones.hand).includes(60));
});

test('Lost Crush (Banette hgss4-14) on heads puts an opponent Energy in the Lost Zone', () => {
  const text =
    "Flip a coin. If heads, choose 1 Energy card attached to 1 of your opponent's Pokémon and put it in the Lost Zone.";
  const steps = parseAttackSteps(text, { selfName: 'Banette' }).after.map(({ attackName, ...step }) => step);
  assert.deepEqual(steps, [{ type: 'atkLostZoneEnergy', from: 'opponentAny', count: 1, gate: 'heads' }]);
  const state = board({ name: 'Banette', text });
  state.players.p2.zones.active.push(energy(70, 20, 'Water'));
  // Seed 7 flips heads (attackCoinFlipped below).
  const res = run(state, 7);
  assert.equal(res.events.find((e) => e.type === 'attackCoinFlipped')?.coin, 'heads');
  assert.deepEqual(ids(res.state.players.p2.zones.lostZone), [70]);
});

test('Lost Crisis (Darkrai & Cresselia LEGEND hgss4-100) puts 2 of its own Energy in the Lost Zone', () => {
  const name = 'Darkrai & Cresselia LEGEND';
  const state = board({
    name,
    text: `Choose 2 Energy attached to ${name} and put them in the Lost Zone. If any of your opponent's Pokémon would be Knocked Out by damage from this attack, put that Pokémon and all cards attached to it in the Lost Zone instead of discarding it.`,
    damage: '100',
    attached: [40, 41, 42].map((id) => energy(id, 1)),
  });
  const asked = run(state);
  const done = asked.state.pendingChoice ? choose(asked, [40, 42]) : asked;
  assert.deepEqual(ids(done.state.players.p1.zones.lostZone), [40, 42]);
  assert.equal(done.state.players.p2.zones.active[0].damage, 100);
});

test("Broken-space Blow (Giratina pl1-27): TCGdex's 'attached to in' wording still sends the KO to the Lost Zone", () => {
  const state = board({
    name: 'Giratina',
    text: 'If the Defending Pokémon is Knocked Out by this attack, put the Defending Pokémon and all cards attached to in the Lost Zone instead of the discard pile.',
    damage: '50',
    defenderHp: 50,
    oppBench: [{ instanceId: 21, name: 'Bench', hp: 60 }],
  });
  state.players.p2.zones.active.push(energy(70, 20, 'Water'));
  const res = run(state);
  assert.deepEqual(ids(res.state.players.p2.zones.lostZone), [20, 70]);
  assert.ok(!ids(res.state.players.p2.zones.discard).includes(20));
});

test('Lost Boomerang-GX (Alolan Marowak-GX smp-SM187): chosen targets it Knocks Out go to the Lost Zone', () => {
  const state = board({
    name: 'Alolan Marowak-GX',
    text: 'This attack does 50 damage to 2 of your opponent’s Pokémon. This damage isn’t affected by Weakness or Resistance. If a Pokémon is Knocked Out by this damage, put that Pokémon and all cards attached to it in the Lost Zone instead of the discard pile. (You can’t use more than 1 GX attack in a game.)',
    defenderHp: 200,
    oppBench: [
      { instanceId: 21, name: 'Frail A', hp: 50 },
      { instanceId: 22, name: 'Frail B', hp: 50 },
    ],
  });
  const asked = run(state);
  assert.ok(asked.state.pendingChoice, 'the attack asks for its 2 targets');
  const done = choose(asked, [21, 22]);
  assert.deepEqual(ids(done.state.players.p2.zones.lostZone), [21, 22]);
  assert.ok(!ids(done.state.players.p2.zones.discard).some((id) => id === 21 || id === 22));
});

test('Gengar Catastrophe (hgss4-94): while Gengar is Active, its opponent\'s Knocked Out Pokémon go to the Lost Zone', () => {
  const state = board({ name: 'Gengar', text: '', damage: '60', defenderHp: 60, oppBench: [{ instanceId: 21, name: 'Bench', hp: 60 }] });
  state.players.p1.zones.active[0].abilities = [
    {
      name: 'Catastrophe',
      type: 'Poké-Body',
      text: "As long as Gengar is your Active Pokémon, if any of your opponent's Pokémon would be Knocked Out, put that Pokémon in the Lost Zone instead of discarding. (Discard all cards attached to that Pokémon.)",
    },
  ];
  state.players.p2.zones.active.push(energy(70, 20, 'Water'));
  const res = run(state);
  assert.deepEqual(ids(res.state.players.p2.zones.lostZone), [20]);
  assert.ok(ids(res.state.players.p2.zones.discard).includes(70), 'attached cards are discarded');
});

test('Lost City puts the whole evolution line in the Lost Zone and discards the rest (TPCi ruling 2022-10-13)', () => {
  const state = board({ text: '', damage: '100', defenderHp: 100, oppBench: [{ instanceId: 21, name: 'Bench', hp: 60 }] });
  state.stadium = {
    card: createCard({
      instanceId: 93,
      name: 'Lost City',
      supertype: 'Trainer',
      subtypes: ['Stadium'],
      text: "Whenever a Pokémon (either yours or your opponent's) is Knocked Out, put that Pokémon in the Lost Zone instead of the discard pile. (Discard all attached cards.)",
    }),
    playedBy: 'p1',
  };
  state.players.p2.zones.active.push(
    pokemon({ instanceId: 23, name: 'Evolved', stage: 'Stage 1', subtypes: ['Stage 1'], hp: 100, attachedTo: 20 }),
    energy(70, 20, 'Water')
  );
  const res = run(state);
  assert.deepEqual(ids(res.state.players.p2.zones.lostZone), [20, 23]);
  assert.ok(ids(res.state.players.p2.zones.discard).includes(70));
});
