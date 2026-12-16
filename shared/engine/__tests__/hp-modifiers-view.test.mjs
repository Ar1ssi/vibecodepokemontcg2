// The view carries the server's HP read of each in-play Pokémon whose HP is not its printed HP
// (reduce/hp-modifiers.mjs), so the card-focus overlay shows what a Knock Out is judged by.
// Tool texts are verbatim from the trainer corpus (Bravery Charm, Hero's Medal).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGameState, createPlayerZones } from '../state.mjs';
import { createCard } from '../cards.mjs';
import { viewFor } from '../view.mjs';
import { hpModifiersFor } from '../reduce.mjs';
import { cardEffectiveHp } from '../reduce/shared.mjs';
import { VIEW_READERS } from '../../../server/game/room.mjs';

let nextId = 900;
const card = (props) => createCard({ instanceId: nextId++, ...props });

const BRAVERY_CHARM = 'The Basic Pokémon this card is attached to gets +50 HP.';
const HERO_MEDAL =
  'The Pokémon VMAX this card is attached to gets -100 HP, and if it is Knocked Out by damage from an attack from your opponent’s Pokémon, that player takes 1 fewer Prize card. You can’t attach this card to a Pokémon VMAX that has 100 HP or less remaining.';

const basic = (name, hp) => card({ name, supertype: 'Pokémon', type: 'Pokémon', stage: 'Basic', subtypes: ['Basic'], hp });
const tool = (name, text, holder) =>
  card({ name, supertype: 'Trainer', type: 'Trainer', trainerType: 'Tool', subtypes: ['Pokémon Tool'], text, attachedTo: holder.instanceId });

function game() {
  const state = createGameState({ gameId: 'hp-mods', seed: 5, rulesEnabled: true });
  for (const id of ['p1', 'p2']) {
    state.players[id] = { playerId: id, username: id, zones: createPlayerZones(), flags: { abilitiesUsed: {} } };
  }
  state.turn = { player: 'p1', number: 3, phase: 'main' };
  return state;
}

test('a Tool that adds HP lists its source on both seats, and the total is the Knock Out HP', () => {
  const state = game();
  const mine = basic('Mine', 150);
  const theirs = basic('Theirs', 100);
  state.players.p1.zones.active.push(mine, tool('Bravery Charm', BRAVERY_CHARM, mine));
  state.players.p2.zones.active.push(theirs, tool('Bravery Charm', BRAVERY_CHARM, theirs));

  const expected = (base) => ({ base, total: base + 50, parts: [{ kind: 'tool', name: 'Bravery Charm', amount: 50 }] });
  const view = viewFor(state, 'p1', VIEW_READERS);
  assert.deepEqual(view.you.hpModifiers, { [mine.instanceId]: expected(150) });
  assert.deepEqual(view.them.hpModifiers, { [theirs.instanceId]: expected(100) });
  assert.equal(view.you.hpModifiers[mine.instanceId].total, cardEffectiveHp(state, mine, 'p1'));
});

test('a −HP Tool lists its loss', () => {
  const state = game();
  const vmax = card({ name: 'Eternatus VMAX', supertype: 'Pokémon', type: 'Pokémon', stage: 'VMAX', subtypes: ['VMAX'], hp: 340 });
  state.players.p1.zones.active.push(vmax, tool('Hero’s Medal', HERO_MEDAL, vmax));
  assert.deepEqual(hpModifiersFor(state, 'p1')[vmax.instanceId], {
    base: 340,
    total: 240,
    parts: [{ kind: 'tool', name: 'Hero’s Medal', amount: -100 }],
  });
});

test('only a Pokémon whose HP differs is listed; with none, the side carries no hpModifiers', () => {
  const state = game();
  const bare = basic('Bare', 90);
  const benched = basic('Benched', 60);
  state.players.p1.zones.active.push(bare);
  state.players.p1.zones.bench.push(benched, tool('Bravery Charm', BRAVERY_CHARM, benched));
  assert.deepEqual(Object.keys(hpModifiersFor(state, 'p1')), [String(benched.instanceId)]);
  assert.equal(viewFor(state, 'p2', VIEW_READERS).them.hpModifiers[benched.instanceId].total, 110);

  state.players.p1.zones.bench.length = 0;
  assert.deepEqual(hpModifiersFor(state, 'p1'), {});
  assert.equal('hpModifiers' in viewFor(state, 'p1', VIEW_READERS).you, false);
});

test('a view built without the reader carries no hpModifiers', () => {
  const state = game();
  const mine = basic('Mine', 150);
  state.players.p1.zones.active.push(mine, tool('Bravery Charm', BRAVERY_CHARM, mine));
  assert.equal('hpModifiers' in viewFor(state, 'p1').you, false);
});
