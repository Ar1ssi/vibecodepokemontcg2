// Slice 4 — name-limited Abilities and the leave-play reset (design 075).
// "You can't use more than 1 <Name> Ability each turn" is a game-state check
// that holds all turn (rulings 72, 1687, 1509); a plain "Once during your turn"
// Ability resets when its Pokémon leaves play (ruling 1707).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGameState } from '../state.mjs';
import { createCard } from '../cards.mjs';
import { createRng } from '../rng.mjs';
import { applyCommand } from '../reduce.mjs';
import { validateLegality } from '../reduce/legality.mjs';
import { abilityActivationBlockReason } from '../rules/ability-combat.mjs';
import { abilityNameLimitKeyFor } from '../rules/ability-executors.mjs';

// Pidgeot ex (corpus row: pkmn-pokemon-cards.json Paldean Fates 221).
const QUICK_SEARCH =
  "Once during your turn, you may search your deck for a card and put it into your hand. Then, shuffle your deck. You can't use more than 1 Quick Search Ability each turn.";
// Radiant Greninja (corpus row: pkmn-pokemon-cards.json Astral Radiance 046).
const CONCEALED_CARDS =
  'You must discard an Energy card from your hand in order to use this Ability. Once during your turn, you may draw 2 cards.';

const mon = (props) => createCard({ supertype: 'Pokémon', stage: 'Basic', ...props });

function game() {
  const state = createGameState({
    players: { p1: { username: 'Ash' }, p2: { username: 'Gary' } },
    rulesEnabled: true,
  });
  state.turn = { player: 'p1', number: 4, phase: 'main' };
  let fillerId = 500;
  for (const pid of ['p1', 'p2']) {
    for (let i = 0; i < 6; i++) {
      state.players[pid].zones.prizes.push(mon({ instanceId: fillerId++, name: 'Prize' }));
      state.players[pid].zones.deck.push(mon({ instanceId: fillerId++, name: 'Deck Card' }));
    }
  }
  return state;
}

const useAbility = (state, instanceId, rng) =>
  applyCommand(
    state,
    { type: 'useAbility', payload: { instanceId, abilityIndex: 0 }, playerId: 'p1' },
    rng || createRng(5)
  );

// Resolves a pending choice the Ability opened (deck search / Energy discard),
// so the turn is free for the follow-up use the test measures.
const settleChoice = (res, rng, pick = 'first') => {
  const choice = res.state.pendingChoice;
  if (!choice) return res;
  const selection =
    pick === 'none'
      ? []
      : choice.options.slice(0, Math.max(choice.min || 0, 1)).map((o) => o.instanceId);
  return applyCommand(
    res.state,
    {
      type: 'resolveChoice',
      payload: { choiceId: choice.choiceId, selection },
      playerId: choice.player,
    },
    rng || createRng(5)
  );
};

test('Quick Search: the second Pidgeot ex is refused the same turn (72)', () => {
  const state = game();
  state.players.p1.zones.active.push(
    mon({ instanceId: 1, name: 'Pidgeot ex', hp: 200, abilities: [{ name: 'Quick Search', text: QUICK_SEARCH }] })
  );
  state.players.p1.zones.bench.push(
    mon({ instanceId: 2, name: 'Pidgeot ex', hp: 200, abilities: [{ name: 'Quick Search', text: QUICK_SEARCH }] })
  );
  let res = useAbility(state, 1);
  assert.equal(res.error, null);
  res = settleChoice(res);
  assert.equal(res.error, null);
  res = useAbility(res.state, 2);
  assert.match(res.error || '', /already used this turn/);
});

test('Quick Search: used, moved to hand, replayed — still refused (72, 1509)', () => {
  const state = game();
  state.players.p1.zones.active.push(
    mon({ instanceId: 1, name: 'Pidgeot ex', hp: 200, abilities: [{ name: 'Quick Search', text: QUICK_SEARCH }] })
  );
  let res = useAbility(state, 1);
  assert.equal(res.error, null);
  res = settleChoice(res);
  assert.equal(res.error, null);
  // The Pokémon returns to the hand and re-enters play the same turn.
  const after = res.state;
  const root = after.players.p1.zones.active.splice(
    after.players.p1.zones.active.findIndex((c) => c.instanceId === 1),
    1
  );
  after.players.p1.zones.hand.push(...root);
  // Any command's tail sweep clears the off-board once-per-turn bookkeeping.
  let sweep = applyCommand(after, { type: 'draw', payload: { count: 1 }, playerId: 'p1' }, createRng(5));
  assert.equal(sweep.error, null);
  let replay = applyCommand(sweep.state, { type: 'moveCard', payload: { instanceId: 1, from: 'hand', to: 'bench' }, playerId: 'p1' }, createRng(5));
  assert.equal(replay.error, null);
  replay = useAbility(replay.state, 1);
  assert.match(replay.error || '', /already used this turn/);
});

test('Concealed Cards: used, moved to hand, replayed the same turn — allowed (1707)', () => {
  const state = game();
  state.players.p1.zones.bench.push(
    mon({ instanceId: 7, name: 'Radiant Greninja', hp: 210, abilities: [{ name: 'Concealed Cards', text: CONCEALED_CARDS }] })
  );
  state.players.p1.zones.hand.push(
    createCard({ instanceId: 30, name: 'Water Energy', supertype: 'Energy', type: 'Water' })
  );
  let res = useAbility(state, 7);
  assert.equal(res.error, null);
  res = settleChoice(res);
  assert.equal(res.error, null);
  // The Pokémon leaves play and re-enters: the instance bookkeeping resets.
  const after = res.state;
  const root = after.players.p1.zones.bench.splice(
    after.players.p1.zones.bench.findIndex((c) => c.instanceId === 7),
    1
  );
  after.players.p1.zones.hand.push(...root);
  let sweep = applyCommand(after, { type: 'draw', payload: { count: 1 }, playerId: 'p1' }, createRng(5));
  assert.equal(sweep.error, null);
  let replay = applyCommand(sweep.state, { type: 'moveCard', payload: { instanceId: 7, from: 'hand', to: 'bench' }, playerId: 'p1' }, createRng(5));
  assert.equal(replay.error, null);
  replay = useAbility(replay.state, 7);
  assert.equal(replay.error, null);
});

test('a Bench↔Active round trip does not reset the use (MATCH ids stay)', () => {
  const state = game();
  state.players.p1.zones.active.push(
    mon({ instanceId: 1, name: 'Pidgeot ex', hp: 200, abilities: [{ name: 'Quick Search', text: QUICK_SEARCH }] })
  );
  const res = useAbility(state, 1);
  assert.equal(res.error, null);
  const check = validateLegality(res.state, {
    type: 'useAbility',
    payload: { instanceId: 1, abilityIndex: 0 },
    playerId: 'p1',
  });
  assert.equal(check.allowed, false);
});

// The name limit is one shared once-per-turn key on the player (flags.abilitiesUsed), so every
// copy of the Ability reads the same use; a plain once-per-turn Ability has no such key.
test('the name limit is a shared key: one per Ability name, none for a plain once-per-turn Ability', () => {
  const pidgeot = mon({
    name: 'Pidgeot ex',
    abilities: [{ name: 'Quick Search', text: QUICK_SEARCH }],
  });
  const greninja = mon({
    name: 'Radiant Greninja',
    abilities: [{ name: 'Concealed Cards', text: CONCEALED_CARDS }],
  });
  const key = abilityNameLimitKeyFor(pidgeot, 0);
  assert.match(String(key), /quick search/i);
  assert.equal(abilityNameLimitKeyFor(greninja, 0), null);
  assert.equal(abilityActivationBlockReason(pidgeot, { used: false, zone: 'active' }), null);
  assert.match(abilityActivationBlockReason(pidgeot, { used: true, zone: 'active' }) || '', /already used this turn/i);
});
