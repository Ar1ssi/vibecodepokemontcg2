// Homebrew set customhb: Latios GX (customhb-1085: Power Bind, Recon Return, Jetstream GX) and
// Latias ex (customhb-1086: Skyliner, Calm Mind). Texts are the set.json effects, verbatim.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGameState, createPlayerZones } from '../state.mjs';
import { createCard } from '../cards.mjs';
import { createRng } from '../rng.mjs';
import { applyCommand } from '../reduce.mjs';

let nextId = 1;
const mon = (name, extra = {}) =>
  createCard({ instanceId: nextId++, name, supertype: 'Pokémon', stage: 'Basic', hp: 300, types: ['Colorless'], ...extra });
const ability = (name, text) => [{ name, type: 'Ability', text }];
const energy = (name, extra = {}) =>
  createCard({ instanceId: nextId++, name, supertype: 'Energy', subtypes: ['Basic'], energyType: 'Psychic', ...extra });

const POWER_BIND =
  'As long as this Pokémon is in play, whenever your opponent attaches a Special Energy card from their hand to 1 of their Pokémon, put 2 damage counters on that Pokémon.';
const RECON_RETURN = 'Draw a card. Switch this Pokémon with one of your Benched Pokémon.';
const JETSTREAM_GX =
  "For the rest of this game, your Pokémon have no Retreat Cost. (You can't use more than 1 GX attack in a game.)";
const SKYLINER = 'As long as this Pokémon is in play, you may retreat twice per turn.';
const CALM_MIND =
  'Search your deck for a Basic Energy card and attach it to one of your Pokémon. Switch this Pokémon with one of your Benched Pokémon.';

function board(attacks = [], attackerExtra = {}) {
  nextId = 1;
  const state = createGameState({ gameId: 'latios-latias', seed: 3, rulesEnabled: true });
  for (const id of ['p1', 'p2']) {
    state.players[id] = { playerId: id, username: id, zones: createPlayerZones(), flags: {} };
    for (let i = 0; i < 6; i++) state.players[id].zones.prizes.push(mon(`${id} prize ${i}`));
    for (let i = 0; i < 10; i++) state.players[id].zones.deck.push(mon(`${id} deck ${i}`));
  }
  state.turn = { player: 'p1', number: 5, phase: 'main' };
  const attacker = mon('Attacker', { attacks, ...attackerExtra });
  state.players.p1.zones.active.push(attacker);
  state.players.p2.zones.active.push(mon('Defender', { hp: 400 }));
  return { state, attacker };
}

const run = (state, command, seed = 3) => applyCommand(state, command, createRng(seed));
const activeOf = (state, pid) => state.players[pid].zones.active.find((c) => !c.attachedTo);

// ── Power Bind ───────────────────────────────────────────────────────────────────────────────

function p2Attach(card, { latios }) {
  const { state } = board();
  if (latios) {
    state.players.p1.zones.bench.push(mon('Latios GX', { abilities: ability('Power Bind', POWER_BIND) }));
  }
  state.players.p2.zones.hand.push(card);
  state.turn = { player: 'p2', number: 6, phase: 'main' };
  const res = run(state, {
    type: 'attachCard',
    playerId: 'p2',
    payload: { instanceId: card.instanceId, targetInstanceId: activeOf(state, 'p2').instanceId },
  });
  assert.equal(res.error, null);
  return activeOf(res.state, 'p2').damage ?? 0;
}

test('Latios GX Power Bind: a Special Energy from hand puts 2 damage counters; Basic Energy and no Latios do not', () => {
  const special = () =>
    createCard({
      instanceId: 900, name: 'Double Turbo Energy', supertype: 'Energy', subtypes: ['Special'],
      text: 'This card provides {C}{C} Energy.',
    });
  assert.equal(p2Attach(special(), { latios: true }), 20);
  assert.equal(p2Attach(special(), { latios: false }), 0, 'control: no Latios in play');
  assert.equal(p2Attach(energy('Basic Fire Energy', { instanceId: 900, energyType: 'Fire' }), { latios: true }), 0, 'Basic Energy');
});

// ── Recon Return ─────────────────────────────────────────────────────────────────────────────

test('Latios GX Recon Return: draws a card, switches with the Benched Pokémon, and deals 40', () => {
  const { state, attacker } = board([{ name: 'Recon Return', cost: [], damage: '40', text: RECON_RETURN }]);
  const bench = mon('Bench');
  state.players.p1.zones.bench.push(bench);
  const handBefore = state.players.p1.zones.hand.length;
  const res = run(state, { type: 'attack', playerId: 'p1', payload: { attackIndex: 0 } });
  assert.equal(res.error, null);
  assert.equal(res.state.players.p1.zones.hand.length, handBefore + 1);
  assert.equal(activeOf(res.state, 'p1').instanceId, bench.instanceId);
  assert.ok(res.state.players.p1.zones.bench.some((c) => c.instanceId === attacker.instanceId));
  assert.equal(activeOf(res.state, 'p2').damage, 40);
});

// ── Jetstream GX ─────────────────────────────────────────────────────────────────────────────

test('Latios GX Jetstream GX: for the rest of the game your Pokémon have no Retreat Cost (once per game)', () => {
  const { state } = board([{ name: 'Jetstream GX', cost: [], damage: '', text: JETSTREAM_GX }], {
    name: 'Latios GX',
    retreatCost: 1,
  });
  const res = run(state, { type: 'attack', playerId: 'p1', payload: { attackIndex: 0 } });
  assert.equal(res.error, null);
  assert.equal(res.state.players.p1.oncePerGame.gxUsed, true);

  // Later turn: a 3-Retreat Pokémon with no Energy retreats for free; the opponent's does not.
  const later = structuredClone(res.state);
  later.turn = { player: 'p1', number: 7, phase: 'main' };
  later.players.p1.flags = {};
  const heavy = mon('Snorlax', { retreatCost: 3 });
  const spare = mon('Spare');
  later.players.p1.zones.active = [heavy];
  later.players.p1.zones.bench = [spare];
  const retreat = run(later, { type: 'retreat', playerId: 'p1', payload: { benchInstanceId: spare.instanceId } });
  assert.equal(retreat.error, null);
  assert.equal(activeOf(retreat.state, 'p1').instanceId, spare.instanceId);

  const control = board();
  const heavyControl = mon('Snorlax', { retreatCost: 3 });
  const spareControl = mon('Spare');
  control.state.players.p1.zones.active = [heavyControl];
  control.state.players.p1.zones.bench = [spareControl];
  const blocked = run(control.state, { type: 'retreat', playerId: 'p1', payload: { benchInstanceId: spareControl.instanceId } });
  assert.match(blocked.error, /Not enough energy/);
});

// ── Skyliner ─────────────────────────────────────────────────────────────────────────────────

function retreatTwice({ latias }) {
  const { state } = board();
  const a = mon('A');
  const b = mon('B');
  const c = mon('C');
  state.players.p1.zones.active = [a];
  state.players.p1.zones.bench = [b, c];
  if (latias) state.players.p1.zones.bench.push(mon('Latias', { abilities: ability('Skyliner', SKYLINER) }));
  const first = run(state, { type: 'retreat', playerId: 'p1', payload: { benchInstanceId: b.instanceId } });
  assert.equal(first.error, null);
  const second = run(first.state, { type: 'retreat', playerId: 'p1', payload: { benchInstanceId: c.instanceId } });
  const third = second.error ? null : run(second.state, { type: 'retreat', playerId: 'p1', payload: { benchInstanceId: a.instanceId } });
  return { second, third };
}

test('Latias ex Skyliner: two retreats per turn with the holder in play, never three; one without', () => {
  const withLatias = retreatTwice({ latias: true });
  assert.equal(withLatias.second.error, null);
  assert.match(withLatias.third.error, /retreated/i);

  const control = retreatTwice({ latias: false });
  assert.match(control.second.error, /retreated/i);
});

// ── Calm Mind ────────────────────────────────────────────────────────────────────────────────

test('Latias ex Calm Mind: attaches a Basic Energy from the deck to your Pokémon, then switches this Pokémon out', () => {
  const { state, attacker } = board([{ name: 'Calm Mind', cost: [], damage: '', text: CALM_MIND }]);
  const bench = mon('Bench');
  state.players.p1.zones.bench.push(bench);
  const basic = energy('Basic Psychic Energy');
  state.players.p1.zones.deck.push(basic);
  let res = run(state, { type: 'attack', playerId: 'p1', payload: { attackIndex: 0 } });
  assert.equal(res.error, null);
  // Search / attach target prompts resolve with the first offered option until the effect is done.
  for (let guard = 0; res.state.pendingChoice && guard < 6; guard++) {
    const pending = res.state.pendingChoice;
    const wanted = pending.options.find((o) => o.instanceId === basic.instanceId)
      || pending.options.find((o) => o.instanceId === attacker.instanceId)
      || pending.options.find((o) => o.instanceId === bench.instanceId)
      || pending.options[0];
    res = run(res.state, {
      type: 'resolveChoice',
      playerId: pending.player,
      payload: { choiceId: pending.choiceId, selection: [wanted.instanceId] },
    });
    assert.equal(res.error, null);
  }
  const p1 = res.state.players.p1.zones;
  const attached = [...p1.active, ...p1.bench].find((c) => c.instanceId === basic.instanceId);
  assert.ok(attached?.attachedTo, 'Basic Energy attached from the deck');
  assert.equal(activeOf(res.state, 'p1').instanceId, bench.instanceId, 'Latias switched to the Bench');
});
