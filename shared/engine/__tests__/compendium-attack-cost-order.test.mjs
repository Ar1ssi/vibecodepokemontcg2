// Slice 5 — attack costs are paid after damage (design 075). The chosen cards
// stay attached while the attack's damage is computed, then move at once.
// Rulings: 2423 (Bellowing Thunder vs Ancient Bulwark), 2385 (Ninja Spinner),
// 2002 (Mirage Barrage + Double Turbo Energy).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGameState } from '../state.mjs';
import { createCard } from '../cards.mjs';
import { createRng } from '../rng.mjs';
import { applyCommand } from '../reduce.mjs';

const mon = (props) => createCard({ supertype: 'Pokémon', stage: 'Basic', ...props });

// Bastiodon (corpus row: pkmn-pokemon-cards.json Pitch Black 093).
const BULWARK =
  "As long as this Pokémon is on your Bench, prevent all damage done to each of your Pokémon by attacks from your opponent's Pokémon that have 2 or less Energy attached.";

function game({ bastiodon = true } = {}) {
  const state = createGameState({
    players: { p1: { username: 'Ash' }, p2: { username: 'Gary' } },
    rulesEnabled: true,
  });
  state.turn = { player: 'p1', number: 4, phase: 'main' };
  let fid = 500;
  for (const pid of ['p1', 'p2']) {
    for (let i = 0; i < 6; i++) {
      state.players[pid].zones.prizes.push(mon({ instanceId: fid++, name: 'Prize' }));
      state.players[pid].zones.deck.push(mon({ instanceId: fid++, name: 'Deck Card' }));
    }
  }
  if (bastiodon) {
    state.players.p2.zones.bench.push(
      mon({ instanceId: 5, name: 'Bastiodon', hp: 180, abilities: [{ name: 'Ancient Bulwark', text: BULWARK }] })
    );
  }
  state.players.p2.zones.active.push(mon({ instanceId: 2, name: 'Defender', hp: 400 }));
  return state;
}

const rng = createRng(5);

test('Bellowing Thunder: 3 Energy discarded still counts 3 attached at damage time (2423)', () => {
  const state = game();
  state.players.p1.zones.active.push(
    mon({
      instanceId: 1,
      name: 'Raging Bolt ex',
      hp: 240,
      attacks: [
        {
          name: 'Bellowing Thunder',
          cost: [],
          damage: '70×',
          text: 'You may discard any amount of Basic Energy from your Pokémon. This attack does 70 damage for each card you discarded in this way.',
        },
      ],
    })
  );
  for (const [id, type] of [[10, 'Lightning'], [11, 'Fighting'], [12, 'Lightning']]) {
    state.players.p1.zones.active.push(
      createCard({ instanceId: id, name: `${type} Energy`, supertype: 'Energy', type, attachedTo: 1 })
    );
  }
  let res = applyCommand(state, { type: 'attack', payload: { attackIndex: 0 }, playerId: 'p1' }, rng);
  assert.equal(res.error, null);
  const choice = res.state.pendingChoice;
  assert.ok(choice, 'the discard choice is offered');
  res = applyCommand(
    res.state,
    { type: 'resolveChoice', payload: { choiceId: choice.choiceId, selection: choice.options.map((o) => o.instanceId) }, playerId: 'p1' },
    rng
  );
  assert.equal(res.error, null);
  // 3 Energy still attached when damage was computed → Ancient Bulwark (2 or less) does not apply.
  assert.equal(res.state.players.p2.zones.active.find((c) => c.instanceId === 2).damage, 210);
  assert.equal(res.state.players.p1.zones.active.filter((c) => c.attachedTo === 1).length, 0, 'paid after damage');
  assert.equal(res.state.players.p1.zones.discard.filter((c) => c.supertype === 'Energy').length, 3);
});

test('Ninja Spinner: the returned {W} moves to hand only after damage (2385)', () => {
  const state = game();
  state.players.p1.zones.active.push(
    mon({
      instanceId: 1,
      name: 'Mega Greninja ex',
      hp: 220,
      attacks: [
        {
          name: 'Ninja Spinner',
          cost: [],
          damage: '120+',
          text: 'You may put a {W} Energy attached to this Pokémon into your hand and have this attack do 80 more damage.',
        },
      ],
    })
  );
  for (let id = 10; id < 13; id++) {
    state.players.p1.zones.active.push(
      createCard({ instanceId: id, name: 'Water Energy', supertype: 'Energy', type: 'Water', attachedTo: 1 })
    );
  }
  let res = applyCommand(state, { type: 'attack', payload: { attackIndex: 0 }, playerId: 'p1' }, rng);
  assert.equal(res.error, null);
  const choice = res.state.pendingChoice;
  assert.ok(choice);
  res = applyCommand(
    res.state,
    { type: 'resolveChoice', payload: { choiceId: choice.choiceId, selection: [1] }, playerId: 'p1' },
    rng
  );
  assert.equal(res.error, null);
  // 3 Energy attached at damage time → 200 lands through Ancient Bulwark; then one {W} returns.
  assert.equal(res.state.players.p2.zones.active.find((c) => c.instanceId === 2).damage, 200);
  assert.equal(res.state.players.p1.zones.active.filter((c) => c.attachedTo === 1).length, 2);
  assert.ok(res.state.players.p1.zones.hand.some((c) => c.type === 'Water'));
});

test('Mirage Barrage: Double Turbo Energy + 1 Basic discard → 100 and 100 (2002)', () => {
  const state = game({ bastiodon: false });
  state.players.p1.zones.active.push(
    mon({
      instanceId: 1,
      name: 'Greninja ex',
      hp: 330,
      attacks: [
        {
          name: 'Mirage Barrage',
          cost: [],
          damage: '',
          text: 'Discard up to 2 Energy from this Pokémon. This attack does 100 damage to 2 of your opponent\'s Pokémon for each Energy you discarded. (Don\'t apply Weakness and Resistance for Benched Pokémon.)',
        },
      ],
    })
  );
  // Double Turbo Energy (corpus row: pkmn-special-energy-cards.json Brilliant Stars 151).
  state.players.p1.zones.active.push(
    createCard({ instanceId: 10, name: 'Double Turbo Energy', supertype: 'Energy', type: 'Special', attachedTo: 1 })
  );
  state.players.p1.zones.active.push(
    createCard({ instanceId: 11, name: 'Water Energy', supertype: 'Energy', type: 'Water', attachedTo: 1 })
  );
  state.players.p2.zones.bench.push(mon({ instanceId: 6, name: 'Bench Target', hp: 300 }));
  let res = applyCommand(state, { type: 'attack', payload: { attackIndex: 0 }, playerId: 'p1' }, rng);
  assert.equal(res.error, null);
  let choice = res.state.pendingChoice;
  assert.ok(choice, 'the discard choice is offered');
  res = applyCommand(
    res.state,
    { type: 'resolveChoice', payload: { choiceId: choice.choiceId, selection: choice.options.map((o) => o.instanceId) }, playerId: 'p1' },
    rng
  );
  // The target prompt takes both targets (Active + Bench) in one selection.
  if (res.state.pendingChoice) {
    choice = res.state.pendingChoice;
    const wanted = new Set([2, 6]);
    const picks = choice.options.filter((o) => wanted.has(o.instanceId)).map((o) => o.instanceId);
    res = applyCommand(
      res.state,
      { type: 'resolveChoice', payload: { choiceId: choice.choiceId, selection: picks }, playerId: 'p1' },
      rng
    );
  }
  assert.equal(res.error, null);
  const active = res.state.players.p2.zones.active.find((c) => c.instanceId === 2);
  const bench = res.state.players.p2.zones.bench.find((c) => c.instanceId === 6);
  assert.equal(active.damage || 0, 100);
  assert.equal(bench.damage || 0, 100);
  assert.equal(res.state.players.p1.zones.active.filter((c) => c.attachedTo === 1).length, 0, 'paid after damage');
});

test('an attacker Knocked Out by Rocky Helmet before payment: no throw, cards discard with it', () => {
  const state = game({ bastiodon: false });
  state.players.p1.zones.active.push(
    mon({
      instanceId: 1,
      name: 'Raging Bolt ex',
      hp: 20,
      attacks: [
        {
          name: 'Bellowing Thunder',
          cost: [],
          damage: '70×',
          text: 'You may discard any amount of Basic Energy from your Pokémon. This attack does 70 damage for each card you discarded in this way.',
        },
      ],
    })
  );
  state.players.p1.zones.active.push(
    createCard({ instanceId: 10, name: 'Lightning Energy', supertype: 'Energy', type: 'Lightning', attachedTo: 1 })
  );
  // Rocky Helmet counters (the engine's wording: damage counters on the
  // Attacking Pokémon) Knock Out the 30-HP attacker before payment.
  state.players.p2.zones.active.length = 0;
  state.players.p2.zones.active.push(
    mon({ instanceId: 2, name: 'Defender', hp: 400 }),
    createCard({
      instanceId: 20,
      name: 'Rocky Helmet',
      type: 'Trainer',
      trainerType: 'Tool',
      subtypes: ['Pokémon Tool'],
      attachedTo: 2,
      text: "If the Pokémon this card is attached to is in the Active Spot and is damaged by an attack from your opponent's Pokémon (even if this Pokémon is Knocked Out), put 2 damage counters on the Attacking Pokémon.",
    })
  );
  let res = applyCommand(state, { type: 'attack', payload: { attackIndex: 0 }, playerId: 'p1' }, rng);
  assert.equal(res.error, null);
  const choice = res.state.pendingChoice;
  assert.ok(choice);
  res = applyCommand(
    res.state,
    { type: 'resolveChoice', payload: { choiceId: choice.choiceId, selection: choice.options.map((o) => o.instanceId) }, playerId: 'p1' },
    rng
  );
  assert.equal(res.error, null, 'payment of a KO\'d attacker\'s ids never throws');
  assert.ok(!res.state.players.p1.zones.active.some((c) => c.instanceId === 1), 'the attacker was Knocked Out');
  assert.ok(res.state.players.p1.zones.discard.some((c) => c.name === 'Lightning Energy'), 'its Energy went to the discard with it');
});
