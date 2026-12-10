// Slice 8 — end-of-turn optional Abilities (design 075). "Once at the end of
// your turn (after your attack), you may use this Ability" is offered by the
// turn-end sequence, never from the ability button mid-turn.
// Rulings: 2135 (the offer comes without an attack too), 1869 (a KO's Prize is
// taken before the offer), 1738 (Sunny Bloom behaves the same way).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGameState } from '../state.mjs';
import { createCard } from '../cards.mjs';
import { createRng } from '../rng.mjs';
import { applyCommand } from '../reduce.mjs';

// Togekiss (corpus row: pkmn-pokemon-cards.json Obsidian Flames 085).
const PRECIOUS_GIFT =
  'Once at the end of your turn (after your attack), you may use this Ability. Draw cards until you have 8 cards in your hand.';
// Radiant Venusaur (corpus row: pkmn-pokemon-cards.json Pokémon GO 004).
const SUNNY_BLOOM =
  'Once at the end of your turn (after your attack), you may use this Ability. Draw cards until you have 4 cards in your hand.';

const mon = (props) => createCard({ supertype: 'Pokémon', stage: 'Basic', ...props });

function game() {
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
  return state;
}

const rng = createRng(5);

test('Precious Gift is refused in the main phase and offered at the end of the turn (2135)', () => {
  const state = game();
  for (let i = 0; i < 6; i++) state.players.p1.zones.deck.push(mon({ instanceId: 540 + i, name: `Extra ${i}` }));
  state.players.p1.zones.active.push(
    mon({ instanceId: 1, name: 'Togekiss', hp: 150, abilities: [{ name: 'Precious Gift', text: PRECIOUS_GIFT }] })
  );
  state.players.p2.zones.active.push(mon({ instanceId: 2, name: 'Defender', hp: 200 }));
  const refused = applyCommand(state, { type: 'useAbility', payload: { instanceId: 1, abilityIndex: 0 }, playerId: 'p1' }, rng);
  assert.match(refused.error || '', /end of your turn/);

  const res = applyCommand(state, { type: 'pass', payload: {}, playerId: 'p1' }, rng);
  assert.equal(res.error, null);
  assert.equal(res.state.pendingChoice?.source, 'End of turn');
  assert.equal(res.state.pendingChoice.player, 'p1');
  const togekiss = res.state.pendingChoice.options[0].instanceId;
  assert.equal(togekiss, 1);
  const used = applyCommand(
    res.state,
    { type: 'resolveChoice', payload: { choiceId: res.state.pendingChoice.choiceId, selection: [1] }, playerId: 'p1' },
    rng
  );
  assert.equal(used.error, null);
  assert.equal(used.state.players.p1.zones.hand.length, 8, 'drew up to 8 (3 in hand + 5 from deck)');
  assert.equal(used.state.turn.player, 'p2', 'the turn advanced after the window closed');
});

test('declining the offer closes the window and ends the turn', () => {
  const state = game();
  state.players.p1.zones.active.push(
    mon({ instanceId: 1, name: 'Togekiss', hp: 150, abilities: [{ name: 'Precious Gift', text: PRECIOUS_GIFT }] })
  );
  state.players.p2.zones.active.push(mon({ instanceId: 2, name: 'Defender', hp: 200 }));
  const res = applyCommand(state, { type: 'pass', payload: {}, playerId: 'p1' }, rng);
  const declined = applyCommand(
    res.state,
    { type: 'resolveChoice', payload: { choiceId: res.state.pendingChoice.choiceId, selection: [] }, playerId: 'p1' },
    rng
  );
  assert.equal(declined.error, null);
  assert.equal(declined.state.pendingChoice, null);
  assert.equal(declined.state.turn.player, 'p2');
  assert.equal(declined.state.players.p1.zones.hand.length, 0);
});

test('an attack KO settles its Prize before the end-of-turn offer (1869)', () => {
  const state = game();
  state.players.p1.zones.active.push(
    mon({
      instanceId: 1,
      name: 'Togekiss',
      hp: 150,
      attacks: [{ name: 'Power Cyclone', cost: [], damage: '200', text: '' }],
      abilities: [{ name: 'Precious Gift', text: PRECIOUS_GIFT }],
    })
  );
  state.players.p2.zones.active.push(mon({ instanceId: 2, name: 'Victim', hp: 100 }));
  state.players.p2.zones.bench.push(mon({ instanceId: 6, name: 'Only Bench', hp: 100 }));
  let res = applyCommand(state, { type: 'attack', payload: { attackIndex: 0 }, playerId: 'p1' }, rng);
  // The KO's Prize choice comes first.
  assert.equal(res.state.pendingChoice?.source, 'Prize cards');
  res = applyCommand(
    res.state,
    {
      type: 'resolveChoice',
      payload: { choiceId: res.state.pendingChoice.choiceId, selection: [res.state.pendingChoice.options[0].instanceId] },
      playerId: 'p1',
    },
    rng
  );
  // Then the end-of-turn offer.
  assert.equal(res.state.pendingChoice?.source, 'End of turn');
});

test('Sunny Bloom draws to 4 the same way (1738)', () => {
  const state = game();
  state.players.p1.zones.hand.push(mon({ instanceId: 30, name: 'Already Held' }));
  state.players.p1.zones.active.push(
    mon({ instanceId: 1, name: 'Radiant Venusaur', hp: 160, abilities: [{ name: 'Sunny Bloom', text: SUNNY_BLOOM }] })
  );
  state.players.p2.zones.active.push(mon({ instanceId: 2, name: 'Defender', hp: 200 }));
  const res = applyCommand(state, { type: 'pass', payload: {}, playerId: 'p1' }, rng);
  const used = applyCommand(
    res.state,
    { type: 'resolveChoice', payload: { choiceId: res.state.pendingChoice.choiceId, selection: [1] }, playerId: 'p1' },
    rng
  );
  assert.equal(used.error, null);
  assert.equal(used.state.players.p1.zones.hand.length, 4, '1 held + 3 drawn');
});

// Two holders on one side: using one leaves the other on offer; the turn ends
// only once the window is closed (each Ability is its own "you may").
test('two end-of-turn Abilities: the second is offered after the first is used', () => {
  const state = game();
  for (let i = 0; i < 8; i++) state.players.p1.zones.deck.push(mon({ instanceId: 540 + i, name: `Extra ${i}` }));
  state.players.p1.zones.active.push(
    mon({ instanceId: 1, name: 'Radiant Venusaur', hp: 160, abilities: [{ name: 'Sunny Bloom', text: SUNNY_BLOOM }] })
  );
  state.players.p1.zones.bench.push(
    mon({ instanceId: 3, name: 'Togekiss', hp: 150, abilities: [{ name: 'Precious Gift', text: PRECIOUS_GIFT }] })
  );
  state.players.p2.zones.active.push(mon({ instanceId: 2, name: 'Defender', hp: 200 }));
  const pick = (res, selection) =>
    applyCommand(
      res.state,
      { type: 'resolveChoice', payload: { choiceId: res.state.pendingChoice.choiceId, selection }, playerId: 'p1' },
      rng
    );
  const offered = applyCommand(state, { type: 'pass', payload: {}, playerId: 'p1' }, rng);
  assert.deepEqual(offered.state.pendingChoice.options.map((o) => o.instanceId), [1, 3]);

  const bloomed = pick(offered, [1]);
  assert.equal(bloomed.error, null);
  assert.equal(bloomed.state.players.p1.zones.hand.length, 4);
  assert.equal(bloomed.state.pendingChoice?.source, 'End of turn', 'the window stays open');
  assert.deepEqual(bloomed.state.pendingChoice.options.map((o) => o.instanceId), [3]);
  assert.equal(bloomed.state.turn.player, 'p1');

  const gifted = pick(bloomed, [3]);
  assert.equal(gifted.state.players.p1.zones.hand.length, 8);
  assert.equal(gifted.state.turn.player, 'p2', 'no holder is left: the turn ends');

  // Declining with two holders closes the window for both.
  const declined = pick(offered, []);
  assert.equal(declined.state.pendingChoice, null);
  assert.equal(declined.state.turn.player, 'p2');
});
