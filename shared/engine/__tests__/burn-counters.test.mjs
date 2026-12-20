// A Burn that puts more than 2 damage counters at each Checkup, in every printed wording. Sources:
// customhb set.json via the 2026-12-20 room log — Coalossal VMAX G-Max Volcalith (customhb-1273);
// Centiskorch V Skorchin Time and Charizard VMAX G-Max Wildfire (wording already read before this).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGameState, createPlayerZones } from '../state.mjs';
import { createCard } from '../cards.mjs';
import { createRng } from '../rng.mjs';
import { applyCommand } from '../reduce.mjs';
import { burnCheckupCounters } from '../rules/attack-status.mjs';

const VOLCALITH =
  "Your opponent's Active Pokémon is now Burned. Put 4 damage counters on that Pokémon instead of 2 during Pokémon Checkup.";

test('burnCheckupCounters reads every printed wording', () => {
  const rows = [
    [VOLCALITH, 4],
    ["Your opponent’s Active Pokémon is now Burned. Put 6 damage counters on that Pokémon instead of 2 during Pokémon Checkup.", 6],
    ["Your opponent's Active Pokémon is now Burned. During Pokémon Checkup, put 4 damage counters on that Pokémon.", 4],
    ["Your opponent's Active Pokémon is now Burned. During Pokémon Checkup, put 4 damage counters on that Pokémon instead of 2.", 4],
    ["Your opponent's Active Pokémon is now Burned. During Pokémon Checkup, put 2 additional damage counters on them.", 4],
    ["Your opponent's Active Pokémon is now Burned.", null],
    // Poison's wording must not read as a Burn.
    ["Your opponent's Active Pokémon is now Poisoned. Put 4 damage counters on that Pokémon instead of 1 during Pokémon Checkup.", null],
  ];
  for (const [text, counters] of rows) assert.equal(burnCheckupCounters(text), counters, text);
});

let nextId = 1;
const mon = (name, extra = {}) =>
  createCard({ instanceId: nextId++, name, supertype: 'Pokémon', stage: 'Basic', hp: 300, ...extra });

function checkupBurn(text) {
  nextId = 1;
  const state = createGameState({ gameId: 'burn-counters', seed: 5, rulesEnabled: false });
  for (const id of ['p1', 'p2']) {
    state.players[id] = { playerId: id, username: id, zones: createPlayerZones(), flags: {} };
    for (let i = 0; i < 6; i++) {
      state.players[id].zones.prizes.push(createCard({ instanceId: nextId++, name: 'Prize', supertype: 'Trainer', type: 'Item' }));
      state.players[id].zones.deck.push(createCard({ instanceId: nextId++, name: 'Deck', supertype: 'Trainer', type: 'Item' }));
    }
  }
  state.turn = { player: 'p1', number: 3, phase: 'main' };
  state.players.p1.zones.active.push(mon('Attacker', { attacks: [{ name: 'G-Max Volcalith', cost: [], damage: '140', text }] }));
  state.players.p2.zones.active.push(mon('Defender'));
  state.players.p2.zones.bench.push(mon('Bench'));
  const res = applyCommand(state, { type: 'attack', playerId: 'p1', payload: { attackIndex: 0 } }, createRng(5));
  assert.equal(res.error, null);
  return res.events.find((e) => e.type === 'checkupDamage' && e.condition === 'Burned')?.damage;
}

test('Coalossal VMAX G-Max Volcalith: 40 Burn damage at Checkup, not the ordinary 20', () => {
  assert.equal(checkupBurn(VOLCALITH), 40);
});

test('an ordinary Burn still deals 20 at Checkup', () => {
  assert.equal(checkupBurn("Your opponent's Active Pokémon is now Burned."), 20);
});
