// Homebrew rule: a VSTAR Power and a GX attack share one once-per-game allowance, so using either
// locks a homebrew card out of the other. Printed (non-customhb) cards keep the two independent
// allowances (App. 9/19; vstar-attack.test.mjs, once-per-game.test.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGameState, createPlayerZones } from '../state.mjs';
import { createCard } from '../cards.mjs';
import { createRng } from '../rng.mjs';
import { applyCommand } from '../reduce.mjs';
import { listAttacks } from '../rules/attack-window.mjs';

const GX_ATTACK = { name: 'Jetstream GX', cost: [], damage: '10', text: "(You can't use more than 1 GX attack in a game.)" };
const VSTAR_ATTACK = { name: 'Star Strike', cost: [], damage: '10', text: "(You can't use more than 1 VSTAR Power in a game.)" };
const GX_INDEX = 0;
const VSTAR_INDEX = 1;

let nextId = 1;
const mon = (name, extra = {}) =>
  createCard({ instanceId: nextId++, name, supertype: 'Pokémon', stage: 'Basic', hp: 300, types: ['Colorless'], ...extra });

function board({ homebrew }) {
  nextId = 1;
  const state = createGameState({ gameId: 'hb-lockout', seed: 3, rulesEnabled: true });
  for (const id of ['p1', 'p2']) {
    state.players[id] = { playerId: id, username: id, zones: createPlayerZones(), flags: {} };
    for (let i = 0; i < 6; i++) state.players[id].zones.prizes.push(mon(`${id} prize ${i}`));
    for (let i = 0; i < 12; i++) state.players[id].zones.deck.push(mon(`${id} deck ${i}`));
  }
  state.turn = { player: 'p1', number: 5, phase: 'main' };
  state.players.p1.zones.active.push(
    mon('Attacker', { id: homebrew ? 'customhb-9001' : 'sm3-1', attacks: [GX_ATTACK, VSTAR_ATTACK] })
  );
  state.players.p2.zones.active.push(mon('Defender', { hp: 900 }));
  return state;
}

const attack = (state, attackIndex) =>
  applyCommand(state, { type: 'attack', playerId: 'p1', payload: { attackIndex } }, createRng(3));

// Back to p1's main phase as if a full round had passed, so only the once-per-game flags gate.
function nextRound(state) {
  state.turn = { player: 'p1', number: state.turn.number + 2, phase: 'main' };
  for (const player of Object.values(state.players)) {
    delete player.flags.attackerAttacked;
    delete player.flags.attackedThisTurn;
  }
  return state;
}

test('a homebrew GX attack locks the same player out of a homebrew VSTAR Power', () => {
  const first = attack(board({ homebrew: true }), GX_INDEX);
  assert.equal(first.error, null);
  const second = attack(nextRound(first.state), VSTAR_INDEX);
  assert.match(second.error ?? '', /already used this game/);
});

test('a homebrew VSTAR Power locks the same player out of a homebrew GX attack', () => {
  const first = attack(board({ homebrew: true }), VSTAR_INDEX);
  assert.equal(first.error, null);
  const second = attack(nextRound(first.state), GX_INDEX);
  assert.match(second.error ?? '', /already used this game/);
});

test('control: printed GX and VSTAR stay independent', () => {
  const first = attack(board({ homebrew: false }), GX_INDEX);
  assert.equal(first.error, null);
  const second = attack(nextRound(first.state), VSTAR_INDEX);
  assert.equal(second.error, null);
});

test('a homebrew GX attack is refused once a printed VSTAR Power was used', () => {
  const state = board({ homebrew: true });
  state.players.p1.oncePerGame = { vstarUsed: true, gxUsed: false };
  assert.match(attack(state, GX_INDEX).error ?? '', /already used this game/);
});

test('the VSTAR/GX command path shares the allowance for a homebrew card only', () => {
  const homebrew = board({ homebrew: true });
  const source = homebrew.players.p1.zones.active[0];
  const used = applyCommand(
    homebrew,
    { type: 'useVStarGX', playerId: 'p1', payload: { instanceId: source.instanceId, kind: 'vstar' } },
    createRng(3)
  );
  assert.equal(used.error, null);
  assert.deepEqual(
    { vstar: used.state.players.p1.oncePerGame.vstarUsed, gx: used.state.players.p1.oncePerGame.gxUsed },
    { vstar: true, gx: true }
  );
  const blocked = applyCommand(
    used.state,
    { type: 'useVStarGX', playerId: 'p1', payload: { instanceId: source.instanceId, kind: 'gx' } },
    createRng(3)
  );
  assert.ok(blocked.error);

  const printed = board({ homebrew: false });
  const printedUsed = applyCommand(
    printed,
    { type: 'useVStarGX', playerId: 'p1', payload: { instanceId: printed.players.p1.zones.active[0].instanceId, kind: 'vstar' } },
    createRng(3)
  );
  assert.deepEqual(
    { vstar: printedUsed.state.players.p1.oncePerGame.vstarUsed, gx: printedUsed.state.players.p1.oncePerGame.gxUsed },
    { vstar: true, gx: false }
  );
});

test('the attack panel greys the other attack with the same reason', () => {
  const card = (id) => mon('Panel', { id, attacks: [GX_ATTACK, VSTAR_ATTACK] });
  const reasons = (id, oncePerGame) =>
    listAttacks(card(id), { oncePerGame, rulesEnabled: true }).map((entry) => entry.reason);
  assert.match(reasons('customhb-9001', { gxUsed: true, vstarUsed: false })[VSTAR_INDEX], /already used this game/);
  assert.match(reasons('customhb-9001', { gxUsed: false, vstarUsed: true })[GX_INDEX], /already used this game/);
  assert.equal(reasons('sm3-1', { gxUsed: true, vstarUsed: false })[VSTAR_INDEX], '');
});
