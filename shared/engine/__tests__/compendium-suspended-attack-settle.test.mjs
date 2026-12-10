// Slice 9 follow-up (design 075, review of the merge onto main): an attack
// whose last effect suspends on a choice — a deck search or a chosen target —
// still settles its damage when the choice resolves. The defender's on-damage
// triggers run, then the queued Knock Outs (compendium 1925: "All effects of
// attacks must be completed before checking for KO's"). An attacker that moved
// to the Bench is still the Attacking Pokémon (compendium 534).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGameState } from '../state.mjs';
import { createCard } from '../cards.mjs';
import { createRng } from '../rng.mjs';
import { applyCommand } from '../reduce.mjs';

const mon = (props) => createCard({ supertype: 'Pokémon', stage: 'Basic', ...props });

// Rocky Helmet: pkmn-trainer-cards.json, Scarlet & Violet 193.
const ROCKY_HELMET =
  'If the Pokémon this card is attached to is in the Active Spot and is damaged by an attack from your opponent’s Pokémon (even if it is Knocked Out), put 2 damage counters on the Attacking Pokémon.';
// Rock Guard: pkmn-trainer-cards.json, Plasma Freeze 108.
const ROCK_GUARD =
  'If the Pokémon this card is attached to is your Active Pokémon and is damaged by an opponent’s attack (even if that Pokémon is Knocked Out), put 6 damage counters on the Attacking Pokémon.';
// Arceus VSTAR Trinity Nova: pkmn-pokemon-cards.json, 30th Celebration 123.
const TRINITY_NOVA = {
  name: 'Trinity Nova',
  cost: [],
  damage: '200',
  text: 'Search your deck for up to 3 basic Energy cards and attach them to your Pokémon V in any way you like. Then, shuffle your deck.',
};
// Mega Starmie ex Jetting Blow: pkmn-pokemon-cards.json, Perfect Order 118.
const JETTING_BLOW = {
  name: 'Jetting Blow',
  cost: [],
  damage: '120',
  text: "This attack also does 50 damage to 1 of your opponent's Benched Pokémon. (Don't apply Weakness and Resistance for Benched Pokémon.)",
};
// Ninjask Night Slash: pkmn-pokemon-cards.json, Dragons Exalted 11.
const NIGHT_SLASH = {
  name: 'Night Slash',
  cost: [],
  damage: '60',
  text: 'You may switch this Pokémon with 1 of your Benched Pokémon.',
};

const tool = (instanceId, name, text, attachedTo) =>
  createCard({ instanceId, name, type: 'Trainer', trainerType: 'Tool', subtypes: ['Pokémon Tool'], attachedTo, text });

function game({ attacker, victimHp, victimTool = null }) {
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
  const { p1, p2 } = state.players;
  p1.zones.active.push(mon({ instanceId: 1, hp: 280, ...attacker }));
  p1.zones.bench.push(mon({ instanceId: 9, name: 'Own Bench', hp: 100 }), mon({ instanceId: 10, name: 'Own Bench 2', hp: 100 }));
  p1.zones.deck.push(
    createCard({ instanceId: 40, name: 'Metal Energy', supertype: 'Energy', subtypes: ['Basic'], type: 'Metal', energyType: 'Metal' })
  );
  p2.zones.active.push(mon({ instanceId: 2, name: 'Victim', hp: victimHp }));
  if (victimTool) p2.zones.active.push(tool(20, victimTool.name, victimTool.text, 2));
  p2.zones.bench.push(mon({ instanceId: 6, name: 'B1', hp: 100 }), mon({ instanceId: 7, name: 'B2', hp: 100 }));
  return state;
}

const rng = createRng(5);
const attack = (state) => applyCommand(state, { type: 'attack', payload: { attackIndex: 0 }, playerId: 'p1' }, rng);
const resolve = (res, selection) => {
  const choice = res.state.pendingChoice;
  assert.ok(choice, 'a choice pends');
  return applyCommand(
    res.state,
    { type: 'resolveChoice', playerId: choice.player, payload: { choiceId: choice.choiceId, selection } },
    rng
  );
};
const inPlay = (res, pid) => [...res.state.players[pid].zones.active, ...res.state.players[pid].zones.bench];
const cardIn = (res, pid, instanceId) => inPlay(res, pid).find((c) => c.instanceId === instanceId);

test('a lethal attack with a deck search: the Knock Out settles after the search (1925)', () => {
  const state = game({ attacker: { name: 'Arceus VSTAR', attacks: [TRINITY_NOVA] }, victimHp: 20 });
  const searching = attack(state);
  assert.equal(searching.error, null);
  assert.equal(searching.state.pendingChoice.resumeToken.effectType, 'attack', 'the deck search pends');
  assert.ok(cardIn(searching, 'p2', 2), 'the Knock Out waits for the search');

  const searched = resolve(searching, []);
  assert.equal(searched.error, null);
  assert.equal(cardIn(searched, 'p2', 2), undefined, 'the damaged Pokémon left play');
  assert.ok(searched.state.players.p2.zones.discard.some((c) => c.instanceId === 2), 'it was Knocked Out');
  assert.equal(searched.state.pendingChoice?.source, 'Prize cards', 'the attacker takes a Prize');
  assert.equal(searched.state.turn.player, 'p1', 'the turn waits for the Prize and the promotion');

  const prized = resolve(searched, [searched.state.pendingChoice.options[0].instanceId]);
  assert.equal(prized.state.players.p1.zones.prizes.length, 5);
  const promoted = resolve(prized, [6]);
  assert.equal(promoted.state.players.p2.zones.active[0].instanceId, 6);
  assert.equal(promoted.state.turn.player, 'p2');
});

test('a deck search after damage: Rocky Helmet still puts its counters on the attacker', () => {
  const state = game({
    attacker: { name: 'Arceus VSTAR', attacks: [TRINITY_NOVA] },
    victimHp: 300,
    victimTool: { name: 'Rocky Helmet', text: ROCKY_HELMET },
  });
  const searched = resolve(attack(state), []);
  assert.equal(searched.error, null);
  assert.equal(cardIn(searched, 'p1', 1).damage, 20);
  assert.equal(searched.state.turn.player, 'p2');
});

test('a chosen Bench target after damage: Rocky Helmet triggers once the target is picked', () => {
  const state = game({
    attacker: { name: 'Mega Starmie ex', attacks: [JETTING_BLOW] },
    victimHp: 300,
    victimTool: { name: 'Rocky Helmet', text: ROCKY_HELMET },
  });
  const choosing = attack(state);
  assert.equal(choosing.state.pendingChoice.resumeToken.effectType, 'attack', 'the Bench target pends');
  assert.equal(cardIn(choosing, 'p1', 1).damage || 0, 0, 'the trigger waits for the attack to finish');

  const done = resolve(choosing, [6]);
  assert.equal(done.error, null);
  assert.equal(cardIn(done, 'p2', 6).damage, 50);
  assert.equal(cardIn(done, 'p1', 1).damage, 20);
  assert.equal(done.state.turn.player, 'p2');
});

test('a chosen Bench target after lethal damage: Helmet counters, then the Knock Out and Prize', () => {
  const state = game({
    attacker: { name: 'Mega Starmie ex', attacks: [JETTING_BLOW] },
    victimHp: 100,
    victimTool: { name: 'Rocky Helmet', text: ROCKY_HELMET },
  });
  const done = resolve(attack(state), [6]);
  assert.equal(done.error, null);
  assert.equal(cardIn(done, 'p1', 1).damage, 20, '"even if it is Knocked Out"');
  assert.equal(cardIn(done, 'p2', 2), undefined);
  assert.equal(done.state.pendingChoice?.source, 'Prize cards');
});

test('Night Slash vs Rock Guard: the attacker takes the counters on the Bench (534)', () => {
  const state = game({
    attacker: { name: 'Ninjask', stage: 'Stage 1', hp: 70, attacks: [NIGHT_SLASH] },
    victimHp: 300,
    victimTool: { name: 'Rock Guard', text: ROCK_GUARD },
  });
  const asked = attack(state);
  const yes = asked.state.pendingChoice.options[0];
  const picking = resolve(asked, [yes.instanceId ?? yes.id]);
  const done = resolve(picking, [9]);
  assert.equal(done.error, null);
  assert.equal(done.state.players.p1.zones.active[0].instanceId, 9, 'Ninjask switched out');
  const ninjask = done.state.players.p1.zones.bench.find((c) => c.instanceId === 1);
  assert.equal(ninjask.damage, 60, 'Rock Guard: 6 damage counters on the Attacking Pokémon');
});
