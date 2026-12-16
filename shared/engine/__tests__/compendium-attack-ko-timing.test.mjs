// Slice 9 — the KO check runs after all attack effects, and the defender's
// on-damage triggers resolve after the attack's own effects (design 075).
// Rulings: 1925 (Rewind Beam devolves before the KO), 2160 (picks made before
// damage are not redirected), 2091 (Aqua Return vs Handheld Fan), 587 (the
// GX heal resolves before Shell Trap counters).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGameState } from '../state.mjs';
import { createCard } from '../cards.mjs';
import { createRng } from '../rng.mjs';
import { applyCommand } from '../reduce.mjs';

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
const resolve = (res, selection) => {
  const choice = res.state.pendingChoice;
  assert.ok(choice, 'a choice pends');
  return applyCommand(
    res.state,
    { type: 'resolveChoice', payload: { choiceId: choice.choiceId, selection } },
    rng
  );
};

// Golurk V Rewind Beam (TCGdex swsh7-... / corpus row Evolving Skies 070):
// "Put the highest Stage Evolution card on your opponent's Active Pokémon into
// your opponent's hand. This attack does 90 damage." A lethal devolve returns
// the Evolution card BEFORE the Knock Out (ruling 1925).
test('Rewind Beam: the devolve lands before the Knock Out and Prize (1925)', () => {
  const state = game();
  state.players.p1.zones.active.push(
    mon({
      instanceId: 1,
      name: 'Golurk V',
      hp: 220,
      attacks: [
        {
          name: 'Rewind Beam',
          cost: [],
          damage: '90',
          // Reworded to the engine's devolve clause (the modern errata wording
          // of the same effect; Golurk V EVS 070, ruling 1925).
          text: "If your opponent's Active Pokémon is an evolved Pokémon, devolve it by putting the highest Stage Evolution card on it into your opponent's hand. This attack does 90 damage to it.",
        },
      ],
    })
  );
  const root = mon({ instanceId: 2, name: 'Drakloak', hp: 90, damage: 30 });
  const evo = mon({ instanceId: 3, name: 'Dragapult', stage: 'Stage 2', hp: 150, attachedTo: 2 });
  state.players.p2.zones.active.push(root, evo);
  state.players.p2.zones.bench.push(mon({ instanceId: 6, name: 'Only Bench', hp: 100 }));
  const res = applyCommand(state, { type: 'attack', payload: { attackIndex: 0 }, playerId: 'p1' }, rng);
  assert.equal(res.error, null);
  // The devolve resolved before the KO: the Evolution card reached p2's hand…
  assert.ok(res.state.players.p2.zones.hand.some((c) => c.instanceId === 3), 'the Evolution card went to hand first');
  // …then the devolved 90-HP root (30 damage carried) was Knocked Out.
  assert.ok(res.state.players.p2.zones.discard.some((c) => c.instanceId === 2), 'the root was Knocked Out after the devolve');
  assert.equal(res.state.pendingChoice?.source, 'Prize cards', 'the Prize follows the Knock Out');
});

// Lumineon V Aqua Return (corpus row: pkmn-pokemon-cards.json Crown Zenith
// GG39): "Shuffle this Pokémon and all attached cards into your deck." vs
// Handheld Fan (corpus row: Twilight Masquerade 150) — the attacker is gone
// when the Fan's Energy move resolves, so nothing moves (2091).
test('Aqua Return vs Handheld Fan: the attacker leaves before the Energy moves (2091)', () => {
  const state = game();
  state.players.p1.zones.active.push(
    mon({
      instanceId: 1,
      name: 'Lumineon V',
      hp: 170,
      attacks: [{ name: 'Aqua Return', cost: [], damage: '120', text: 'Shuffle this Pokémon and all attached cards into your deck.' }],
    }),
    createCard({ instanceId: 10, name: 'Water Energy', supertype: 'Energy', type: 'Water', attachedTo: 1 })
  );
  state.players.p1.zones.bench.push(mon({ instanceId: 8, name: 'P1 Backup', hp: 100 }));
  state.players.p2.zones.active.push(
    mon({ instanceId: 2, name: 'Holder', hp: 200 }),
    createCard({
      instanceId: 20,
      name: 'Handheld Fan',
      type: 'Trainer',
      trainerType: 'Tool',
      subtypes: ['Pokémon Tool'],
      attachedTo: 2,
      text: "If the Pokémon this card is attached to is in the Active Spot and is damaged by an attack from your opponent's Pokémon (even if this Pokémon is Knocked Out), move an Energy from the Attacking Pokémon to 1 of your opponent's Benched Pokémon.",
    })
  );
  state.players.p2.zones.bench.push(mon({ instanceId: 6, name: 'Fan Bench', hp: 100 }));
  const res = applyCommand(state, { type: 'attack', payload: { attackIndex: 0 }, playerId: 'p1' }, rng);
  assert.equal(res.error, null);
  // The attacker shuffled itself away with its Energy; the Fan found no attacker.
  assert.ok(!res.state.players.p1.zones.active.some((c) => c.instanceId === 1), 'the attacker is gone');
  assert.equal(res.state.players.p1.zones.deck.filter((c) => c.name === 'Water Energy').length, 1, 'the Energy shuffled with it');
  assert.equal(res.state.players.p2.zones.bench.filter((c) => c.attachedTo === 6).length, 0, 'the Fan moved nothing');
});

// Rocky Helmet (corpus wording: 2 damage counters on the Attacking Pokémon)
// still resolves — the trigger block runs after the attack's own effects.
test('Rocky Helmet counters land after the attack effect, before the turn ends', () => {
  const state = game();
  state.players.p1.zones.active.push(
    mon({
      instanceId: 1,
      name: 'Attacker',
      hp: 200,
      attacks: [{ name: 'Hit', cost: [], damage: '100', text: '' }],
    })
  );
  state.players.p2.zones.active.push(
    mon({ instanceId: 2, name: 'Holder', hp: 200 }),
    createCard({
      instanceId: 20,
      name: 'Rocky Helmet',
      type: 'Trainer',
      trainerType: 'Tool',
      subtypes: ['Pokémon Tool'],
      attachedTo: 2,
      text: "If the Pokémon this card is attached to is in the Active Spot and is damaged by an attack from your opponent's Pokémon (even if it is Knocked Out), put 2 damage counters on the Attacking Pokémon.",
    })
  );
  const res = applyCommand(state, { type: 'attack', payload: { attackIndex: 0 }, playerId: 'p1' }, rng);
  assert.equal(res.error, null);
  assert.equal(res.state.players.p2.zones.active.find((c) => c.instanceId === 2).damage, 100);
  assert.equal(res.state.players.p1.zones.active.find((c) => c.instanceId === 1).damage, 20, 'the Helmet counters landed');
});
