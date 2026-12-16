// Binding Mochi (pkmn corpus, Shrouded Fable 055 / Prismatic Evolutions 095; customhb-929 same text):
// "Attacks used by the Poisoned Pokémon this card is attached to do 40 more damage to your opponent's
// Active Pokémon (before applying Weakness and Resistance)." The holder is the one that must be Poisoned.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGameState, createPlayerZones } from '../state.mjs';
import { createCard } from '../cards.mjs';
import { createRng } from '../rng.mjs';
import { applyCommand } from '../reduce.mjs';

const MOCHI =
  "Attacks used by the Poisoned Pokémon this card is attached to do 40 more damage to your opponent's Active Pokémon (before applying Weakness and Resistance).";

let nextId = 1;
const card = (props) => createCard({ instanceId: nextId++, ...props });
const mon = (name, extra = {}) => card({ name, supertype: 'Pokémon', stage: 'Basic', hp: 300, types: ['Darkness'], ...extra });

function attack({ attackerPoisoned, defenderPoisoned = false, evolved = false }) {
  const state = createGameState({ gameId: 'binding-mochi', seed: 3, rulesEnabled: false });
  for (const id of ['p1', 'p2']) {
    state.players[id] = { playerId: id, username: id, zones: createPlayerZones(), flags: {} };
    for (let i = 0; i < 6; i++) state.players[id].zones.prizes.push(mon(`${id} prize ${i}`));
    for (let i = 0; i < 5; i++) state.players[id].zones.deck.push(mon(`${id} deck ${i}`));
  }
  state.turn = { player: 'p1', number: 5, phase: 'main' };
  const strike = { name: 'Strike', cost: [], damage: 30, text: '' };
  const base = mon(evolved ? 'Zorua' : 'Striker', evolved ? {} : { attacks: [strike] });
  const { p1, p2 } = state.players;
  p1.zones.active.push(base);
  if (evolved) {
    p1.zones.active.push(
      mon('Zoroark-GX', { stage: 'Stage 1', evolvesFrom: 'Zorua', attachedTo: base.instanceId, attacks: [strike] })
    );
  }
  p1.zones.active.push(card({ name: 'Binding Mochi', type: 'Trainer', trainerType: 'Tool', subtypes: ['Tool'], text: MOCHI, attachedTo: base.instanceId }));
  // As the engine stores it (special-conditions.mjs; the user's log, sv 156): a flag on the in-play root.
  if (attackerPoisoned) base.poisoned = true;
  const defender = mon('Defender', { types: ['Colorless'] });
  if (defenderPoisoned) defender.poisoned = true;
  p2.zones.active.push(defender);
  const res = applyCommand(state, { type: 'attack', playerId: 'p1', payload: { attackIndex: 0 } }, createRng(3));
  assert.equal(res.error, null, res.reason);
  // The attack's own damage: a Poisoned Defending Pokémon also takes Checkup damage afterwards.
  return res.events.find((e) => e.type === 'attackExecuted').damage;
}

test('a Poisoned holder does 40 more damage', () => {
  assert.equal(attack({ attackerPoisoned: true }), 70);
});

test('an evolved Poisoned holder (Zoroark-GX on Zorua) does 40 more damage', () => {
  assert.equal(attack({ attackerPoisoned: true, evolved: true }), 70);
});

test('a holder that is not Poisoned gets no bonus, even against a Poisoned Defending Pokémon', () => {
  assert.equal(attack({ attackerPoisoned: false, defenderPoisoned: true }), 30);
  assert.equal(attack({ attackerPoisoned: false }), 30);
});
