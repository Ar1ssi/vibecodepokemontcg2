// Slice 2 — damage counters placed on the Bench are not "damage" (design 075).
// Shields that prevent damage (Tera rule, Manaphy's Wave Veil, bench shields,
// damage-only markers) never stop an attack that PLACES damage counters.
// Rulings: 1816 (Dragapult ex Phantom Dive vs a benched Tera Pokémon ex),
// 320 (Wave Veil vs counters), 901.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGameState } from '../state.mjs';
import { createCard } from '../cards.mjs';
import { createRng } from '../rng.mjs';
import { applyCommand } from '../reduce.mjs';

const mon = (props) => createCard({ supertype: 'Pokémon', stage: 'Basic', ...props });

// Dragapult ex "Phantom Dive 200 — Put 6 damage counters on your opponent's
// Benched Pokémon in any way you like." (corpus row: pkmn-pokemon-cards.json,
// Ascended Heroes 160 / TWM 130 line).
function phantomDiveBoard({ benchProps = [], extraBench = [] } = {}) {
  const state = createGameState({
    players: { p1: { username: 'Ash' }, p2: { username: 'Gary' } },
    rulesEnabled: true,
  });
  state.turn = { player: 'p1', number: 3, phase: 'main' };
  for (const pid of ['p1', 'p2']) {
    for (let i = 0; i < 6; i++) {
      state.players[pid].zones.prizes.push(mon({ name: 'Prize' }));
      state.players[pid].zones.deck.push(mon({ name: 'Deck Card' }));
    }
  }
  state.players.p1.zones.active.push(
    mon({
      instanceId: 1,
      name: 'Dragapult ex',
      hp: 220,
      attacks: [
        {
          name: 'Phantom Dive',
          cost: [],
          damage: '200',
          text: "Put 6 damage counters on your opponent's Benched Pokémon in any way you like.",
        },
      ],
    })
  );
  state.players.p2.zones.active.push(mon({ instanceId: 2, name: 'Defender', hp: 400 }));
  state.players.p2.zones.bench.push(
    mon({ instanceId: 3, name: 'Tera Bench ex', hp: 200, subtypes: ['Tera', 'ex'], ...benchProps }),
    ...extraBench
  );
  return state;
}

const attack = (state) =>
  applyCommand(state, { type: 'attack', playerId: 'p1', payload: { attackIndex: 0 } }, createRng(5));

test('Phantom Dive counters land on a benched Tera Pokémon ex (ruling 1816)', () => {
  const res = attack(phantomDiveBoard());
  assert.equal(res.error, null);
  assert.equal(res.state.players.p2.zones.bench[0].damage, 60);
  assert.ok(!res.events.some((e) => e.type === 'damagePrevented' && e.reason === 'tera-bench'));
});

test('Phantom Dive counters land through Manaphy Wave Veil (ruling 320)', () => {
  // Manaphy BRS 041: "Prevent all damage done to your Benched Pokémon by
  // attacks from your opponent's Pokémon."
  const state = phantomDiveBoard({
    extraBench: [
      mon({
        instanceId: 4,
        name: 'Manaphy',
        hp: 70,
        abilities: [{ name: 'Wave Veil', text: "Prevent all damage done to your Benched Pokémon by attacks from your opponent's Pokémon." }],
      }),
    ],
  });
  let res = attack(state);
  assert.equal(res.error, null);
  // "in any way you like" asks per counter; stack all 6 on the Tera Pokémon.
  const rng = createRng(5);
  let guard = 0;
  while (res.state.pendingChoice?.prompt?.includes('damage counter') && guard++ < 10) {
    res = applyCommand(
      res.state,
      {
        type: 'resolveChoice',
        playerId: res.state.pendingChoice.player,
        payload: { choiceId: res.state.pendingChoice.choiceId, selection: [3] },
      },
      rng
    );
  }
  // The Tera Pokémon took its 6 counters even with Wave Veil on the Bench.
  assert.equal(res.state.players.p2.zones.bench.find((c) => c.instanceId === 3).damage, 60);
  assert.equal(res.state.players.p2.zones.bench.find((c) => c.instanceId === 4).damage, 0);
});

test('a 30-damage Bench snipe on the benched Tera is still prevented (audit A#164 stays)', () => {
  const state = createGameState({
    players: { p1: { username: 'Ash' }, p2: { username: 'Gary' } },
    rulesEnabled: true,
  });
  state.turn = { player: 'p1', number: 3, phase: 'main' };
  for (const pid of ['p1', 'p2']) {
    for (let i = 0; i < 6; i++) {
      state.players[pid].zones.prizes.push(mon({ name: 'Prize' }));
      state.players[pid].zones.deck.push(mon({ name: 'Deck Card' }));
    }
  }
  state.players.p1.zones.active.push(
    mon({
      instanceId: 1,
      name: 'Sniper',
      hp: 220,
      attacks: [
        { name: 'Snipe', cost: [], damage: '0', text: "This attack also does 30 damage to 1 of your opponent's Benched Pokémon." },
      ],
    })
  );
  state.players.p2.zones.active.push(mon({ instanceId: 2, name: 'Defender', hp: 400 }));
  state.players.p2.zones.bench.push(mon({ instanceId: 3, name: 'Tera Bench ex', hp: 200, subtypes: ['Tera', 'ex'] }));
  const res = attack(state);
  assert.equal(res.error, null);
  assert.equal(res.state.players.p2.zones.bench[0].damage, 0);
  assert.ok(res.events.some((e) => e.type === 'damagePrevented' && e.reason === 'tera-bench'));
});
