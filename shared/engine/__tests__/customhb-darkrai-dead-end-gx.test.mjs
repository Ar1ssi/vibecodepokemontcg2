// customhb Darkrai GX Dead End GX (customhb-1046). The game sends "can't be moved from the Active Spot
// or recover from Special Conditions" (public:2 log, 2026-12-01); set.json prints "can't retreat or
// recover". In that game an Alcremie ex evolving into Alcremie VMAX lost all three conditions, and
// the card's owner rules the lock follows the Pokémon through an evolution.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGameState, createPlayerZones } from '../state.mjs';
import { createCard } from '../cards.mjs';
import { createRng } from '../rng.mjs';
import { applyCommand } from '../reduce.mjs';
import { parseAttackSteps } from '../rules/attack-steps.mjs';
import { hasCondition } from '../rules/special-conditions.mjs';

const DEAD_END_GAME =
  "Your opponent's Active Pokémon is now Burned, Poisoned, and Asleep. Your opponent's Active Pokémon can't be moved from the Active Spot or recover from Special Conditions.";
const DEAD_END_SET =
  "Your opponent's Active Pokémon is now Burned, Poisoned, and Asleep. Your opponent's Active Pokémon can't retreat or recover from Special Conditions.";
const SWITCH = 'Switch your Active Pokémon with 1 of your Benched Pokémon.';
const rng = createRng(5);

let nextId = 1;
const mon = (owner, name, extra = {}) =>
  createCard({ instanceId: nextId++, name, type: 'Pokémon', supertype: '', stage: 'Basic', hp: 300, types: ['Fairy'], ownerId: owner, ...extra });

// p2 Darkrai GX hits p1's Alcremie ex (on Milcery); p1 holds Alcremie VMAX and a Switch.
function board(text) {
  nextId = 1;
  const state = createGameState({ gameId: 'dead-end', seed: 5, rulesEnabled: true });
  for (const p of ['p1', 'p2']) {
    state.players[p] = { playerId: p, username: p, zones: createPlayerZones(), flags: { abilitiesUsed: {} } };
    for (let i = 0; i < 6; i++) state.players[p].zones.prizes.push(mon(p, `${p} prize ${i}`));
    for (let i = 0; i < 6; i++) state.players[p].zones.deck.push(mon(p, `${p} deck ${i}`));
  }
  const milcery = mon('p1', 'Milcery');
  const ex = mon('p1', 'Alcremie ex', { stage: 'Stage 1', evolvesFrom: 'Milcery', attachedTo: milcery.instanceId });
  state.players.p1.zones.active.push(milcery, ex);
  state.players.p1.zones.bench.push(mon('p1', 'Benched Milcery'));
  const vmax = mon('p1', 'Alcremie VMAX', { stage: 'VMAXHB', evolvesFrom: 'Alcremie ex' });
  const sw = createCard({ instanceId: nextId++, name: 'Switch', type: 'Trainer', supertype: '', subtypes: ['Item'], trainerType: 'Item', text: SWITCH, ownerId: 'p1' });
  state.players.p1.zones.hand.push(vmax, sw);
  state.players.p2.zones.active.push(
    mon('p2', 'Darkrai GX', { types: ['Darkness'], attacks: [{ name: 'Dead End GX', damage: 0, text, cost: [] }] })
  );
  state.turn = { player: 'p2', number: 5, phase: 'main' };
  return { state, milcery, ex, vmax, sw };
}

const command = (state, playerId, type, payload) => applyCommand(state, { type, playerId, payload }, rng);
const conditionsOf = (card) => ['Burned', 'Poisoned', 'Asleep'].filter((c) => hasCondition(card, c));
const active = (state) => state.players.p1.zones.active.find((c) => !c.attachedTo);

test('both printings parse to the recovery lock; the game one also stops switching', () => {
  const kinds = (text) => {
    const step = parseAttackSteps(text).after.find((s) => s.type === 'atkAddMarker');
    return [step.marker.kind, ...(step.alsoMarkers || []).map((m) => m.kind)];
  };
  assert.deepEqual(kinds(DEAD_END_GAME), ['statusLock', 'cantRetreat', 'cantSwitchOut']);
  assert.deepEqual(kinds(DEAD_END_SET), ['statusLock', 'cantRetreat']);
});

test('evolving the locked Pokémon keeps Burned, Poisoned and Asleep, and the locks', () => {
  const { state, milcery, ex, vmax, sw } = board(DEAD_END_GAME);
  let res = command(state, 'p2', 'attack', { attackIndex: 0 });
  assert.equal(res.error, null);
  assert.equal(res.state.turn.player, 'p1');
  assert.deepEqual(conditionsOf(active(res.state)), ['Burned', 'Poisoned', 'Asleep']);

  res = command(res.state, 'p1', 'attachCard', { instanceId: vmax.instanceId, targetInstanceId: ex.instanceId });
  assert.equal(res.error, null);
  assert.ok(res.state.players.p1.zones.active.some((c) => c.instanceId === vmax.instanceId), 'evolved');
  assert.deepEqual(conditionsOf(active(res.state)), ['Burned', 'Poisoned', 'Asleep']);

  // "can't be moved from the Active Spot": a Switch does not move it.
  const switched = command(res.state, 'p1', 'moveCard', { instanceId: sw.instanceId, from: 'hand', to: 'board' });
  const after = switched.pendingChoice
    ? command(switched.state, 'p1', 'resolveChoice', {
        choiceId: switched.pendingChoice.choiceId,
        selection: switched.pendingChoice.options.slice(0, 1).map((o) => o.instanceId),
      })
    : switched;
  assert.equal(active(after.state).instanceId, milcery.instanceId, 'still Active');
  assert.deepEqual(conditionsOf(active(after.state)), ['Burned', 'Poisoned', 'Asleep']);
});
