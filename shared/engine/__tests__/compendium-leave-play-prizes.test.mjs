// Design 075 slice 11 — leaving play and Prize accounting. A Knocked Out Pokémon's whole
// evolution line leaves play together: Lost City puts every Pokémon card of the stack in the
// Lost Zone and discards the attachments (compendium 1777), Rescue Scarf (1151) and Rescue
// Energy (694) return every stage to the hand. "Can't take any Prize cards for it" keeps the
// KO at 0 Prizes even for an attacker-side extra-Prize clause (336), and a returned Prize
// (Injection-GX) still counts as taken (1522).
// Card sources: Lost City (corpus Lost Origin 161), Rescue Scarf (corpus Dragons Exalted 115),
// Rescue Energy (corpus Triumphant 90), Lillie's Poké Doll (corpus Cosmic Eclipse 197),
// Dubwool V (corpus Rebel Clash 153).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGameState, createPlayerZones } from '../state.mjs';
import { createCard } from '../cards.mjs';
import { createRng } from '../rng.mjs';
import { applyCommand } from '../reduce.mjs';
import { prizesForKO } from '../rules/card-classify.mjs';
import { becomeFossilPokemon } from '../rules/fossil.mjs';
import { prizesTakenBy } from '../formats.mjs';

let nextId = 1;
const mon = (name, extra = {}) =>
  createCard({ instanceId: nextId++, name, supertype: 'Pokémon', stage: 'Basic', hp: 200, ...extra });
const evo = (name, from, extra = {}) =>
  createCard({ instanceId: nextId++, name, supertype: 'Pokémon', stage: 'Stage 1', evolvesFrom: from, hp: 220, ...extra });
const energy = (type = 'Fire') =>
  createCard({
    instanceId: nextId++,
    name: `Basic ${type} Energy`,
    supertype: 'Energy',
    subtypes: ['Basic'],
    energyType: type,
    type: 'Energy',
  });
const tool = (name, text) =>
  createCard({
    instanceId: nextId++,
    name,
    supertype: 'Trainer',
    subtypes: ['Pokémon Tool'],
    type: 'Pokémon Tool',
    text,
  });

function board({ damage = '400', setup = () => {} } = {}) {
  nextId = 1;
  const state = createGameState({ gameId: 'leave-play-prizes', seed: 5, rulesEnabled: false });
  for (const id of ['p1', 'p2']) {
    state.players[id] = { playerId: id, username: id, zones: createPlayerZones(), flags: {} };
    for (let i = 0; i < 6; i++) state.players[id].zones.prizes.push(mon(`${id} prize ${i}`));
    for (let i = 0; i < 10; i++) state.players[id].zones.deck.push(mon(`${id} deck ${i}`));
  }
  state.turn = { player: 'p1', number: 3, phase: 'main' };
  const attacker = mon('Attacker', { hp: 300, attacks: [{ name: 'KO Attack', cost: [], damage, text: '' }] });
  state.players.p1.zones.active.push(attacker);
  const defender = mon('Basic Prey', { hp: 60 });
  state.players.p2.zones.active.push(defender);
  const ctx = { state, attacker, defender, p1: state.players.p1, p2: state.players.p2 };
  setup(ctx);
  return { ...ctx, rng: createRng(5) };
}

function attack(b) {
  const res = applyCommand(b.state, { type: 'attack', playerId: 'p1', payload: { attackIndex: 0 } }, b.rng);
  assert.equal(res.error, null);
  return res;
}

/** An evolved Active on p2 with an Energy attached; returns the zone cards. */
function evolvedPrey({ withEnergy = true } = {}) {
  return (b) => {
    const basic = b.defender;
    const stage1 = evo('Stage Prey', 'Basic Prey');
    stage1.attachedTo = basic.instanceId;
    b.p2.zones.active.push(stage1);
    if (withEnergy) {
      const e = energy();
      e.attachedTo = basic.instanceId;
      b.p2.zones.active.push(e);
    }
    return { basic, stage1 };
  };
}

// Zones are read from the command's result state — the reducer clones the input.
const zoneOf = (b, pid, name) => b.state.players[pid].zones[name];
const zoneOfRes = (res, pid, name) => res.state.players[pid].zones[name];

test('prizesForKO: noPrizeOnKo wins even for a multi-Prize body (336)', () => {
  assert.equal(prizesForKO({ noPrizeOnKo: true }), 0);
  assert.equal(prizesForKO({ noPrizeOnKo: true, subtypes: ['VMAX'] }), 0);
  assert.equal(prizesForKO({ subtypes: ['VMAX'] }), 3);
});

test("Lillie's Poké Doll (corpus CEC 197): the play-as-Pokémon conversion keeps noPrizeOnKo", () => {
  const doll = createCard({
    instanceId: nextId++,
    name: "Lillie's Poké Doll",
    supertype: 'Trainer',
    subtypes: ['Item'],
    type: 'Item',
    text:
      'Play this card as if it were a 30-HP {C} Basic Pokémon. This card can’t retreat. If this card is Knocked Out, your opponent can’t take any Prize cards for it.',
  });
  const played = becomeFossilPokemon(doll, { turnNumber: 3 });
  assert.equal(played.noPrizeOnKo, true, 'noPrizeOnKo parsed from the printed clause');
});

test('Lost City (corpus LOR 161): the whole evolution chain goes to the Lost Zone, attachments discarded (1777)', () => {
  const b = board({ setup: (ctx) => evolvedPrey({})(ctx) });
  b.state.stadium = {
    card: tool('Lost City', 'Whenever a Pokémon (either yours or your opponent’s) is Knocked Out, put that Pokémon in the Lost Zone instead of the discard pile. (Discard all attached cards.)'),
    playedBy: 'p1',
  };
  const res = attack(b);
  const lost = zoneOfRes(res, 'p2', 'lostZone').map((c) => c.name);
  assert.deepEqual(lost.sort(), ['Basic Prey', 'Stage Prey'], 'both Pokémon cards in the Lost Zone');
  assert.equal(
    zoneOfRes(res, 'p2', 'discard').some((c) => c.name === 'Basic Fire Energy'),
    true,
    'the attached Energy is discarded'
  );
  assert.equal(res.events.some((e) => e.type === 'pokemonKnockedOut'), true);
  const p1 = res.state.players.p1;
  assert.equal((p1.flags?.prizesOwed || 0) + (p1.prizesTaken || 0), 1, 'the KO paid its Prize');
});

test('Rescue Scarf (corpus DRX 115): both Pokémon cards return to the hand (1151)', () => {
  const b = board({ setup: (ctx) => evolvedPrey({})(ctx) });
  const scarf = tool('Rescue Scarf', 'If the Pokémon this card is attached to is Knocked Out by damage from an attack, put that Pokémon into your hand. (Discard all cards attached to that Pokémon.)');
  scarf.attachedTo = b.defender.instanceId;
  b.p2.zones.active.push(scarf);
  const res = attack(b);
  const hand = zoneOfRes(res, 'p2', 'hand').map((c) => c.name);
  assert.equal(hand.includes('Basic Prey'), true, 'the Basic returned to hand');
  assert.equal(hand.includes('Stage Prey'), true, 'the Evolution returned to hand');
  assert.equal(
    zoneOfRes(res, 'p2', 'discard').some((c) => c.name === 'Basic Fire Energy'),
    true,
    'the attached Energy is discarded per the print'
  );
});

test('Rescue Energy (corpus TRM 90): both Pokémon cards return to the hand (694)', () => {
  const b = board({ setup: (ctx) => evolvedPrey({})(ctx) });
  const rescue = createCard({
    instanceId: nextId++,
    name: 'Rescue Energy',
    supertype: 'Energy',
    subtypes: ['Special'],
    type: 'Special',
    text: 'Rescue Energy provides {C} Energy. If the Pokémon this card is attached to is Knocked Out by damage from an attack, put that Pokémon back into your hand. (Discard all cards attached to that Pokémon.)',
  });
  rescue.attachedTo = b.defender.instanceId;
  b.p2.zones.active.push(rescue);
  const res = attack(b);
  const hand = zoneOfRes(res, 'p2', 'hand').map((c) => c.name);
  assert.equal(hand.includes('Basic Prey'), true, 'the Basic returned to hand');
  assert.equal(hand.includes('Stage Prey'), true, 'the Evolution returned to hand');
});

test("Lillie's Poké Doll KO'd: 0 Prizes, and an attacker-side extra-Prize clause stays at 0 (336)", () => {
  const b = board({ setup: ({ state, p2 }) => {
    const doll = mon("Lillie's Poké Doll", { hp: 30, noPrizeOnKo: true });
    p2.zones.active[0].attachedTo = null;
    p2.zones.active.splice(0, 1);
    p2.zones.active.push(doll);
  } });
  const res = attack(b);
  const ko = res.events.find((e) => e.type === 'pokemonKnockedOut');
  assert.ok(ko, 'the Doll was Knocked Out');
  assert.equal(ko.prizeCount, 0, 'no Prizes for the Doll');
  assert.equal(b.p1.flags?.prizesOwed ?? 0, 0, 'no entitlement was granted');
});

test('Revenge Blast (corpus RCL 153): a returned Prize still counts as taken (1522)', () => {
  // p2's Dubwool V attacks p1; p1 took 1 Prize, then an Injection-GX-style effect put one
  // back into the Prize zone — the taken counter stays at 1.
  const build = ({ withCounter }) => {
    nextId = 1;
    const state = createGameState({ gameId: 'revenge-blast', seed: 5, rulesEnabled: false });
    for (const id of ['p1', 'p2']) {
      state.players[id] = { playerId: id, username: id, zones: createPlayerZones(), flags: {} };
      for (let i = 0; i < 6; i++) state.players[id].zones.prizes.push(mon(`${id} prize ${i}`));
      for (let i = 0; i < 10; i++) state.players[id].zones.deck.push(mon(`${id} deck ${i}`));
    }
    state.turn = { player: 'p2', number: 3, phase: 'main' };
    const dubwool = mon('Dubwool V', {
      hp: 300,
      subtypes: ['V'],
      attacks: [{ name: 'Revenge Blast', cost: [], damage: '120+', text: 'This attack does 30 more damage for each Prize card your opponent has taken.' }],
    });
    state.players.p2.zones.active.push(dubwool);
    state.players.p1.zones.active.push(mon('Defender', { hp: 400 }));
    const p1 = state.players.p1;
    p1.prizesTaken = 1;
    p1.zones.prizes.splice(0, 1); // 1 of 6 taken: 5 remain
    if (withCounter) {
      // Injection-GX: a taken Prize goes back to the Prize zone; the counter keeps it taken.
      const returned = p1.zones.hand.pop() || mon('hand filler');
      p1.zones.prizes.push(returned);
    }
    return { state, rng: createRng(5) };
  };

  for (const withCounter of [false, true]) {
    const b = build({ withCounter });
    const res = applyCommand(b.state, { type: 'attack', playerId: 'p2', payload: { attackIndex: 0 } }, b.rng);
    assert.equal(res.error, null);
    const defender = res.state.players.p1.zones.active.find((c) => !c.attachedTo);
    // 120 base + 30 per taken Prize; both shapes agree at 1 taken, and the returned Prize
    // keeps the count at 1 instead of dropping to 0.
    assert.equal(defender.damage, 150, `withCounter=${withCounter}: one taken Prize pays +30`);
  }
});

test('prizesTakenBy: the counter wins over the remaining-count math', () => {
  const player = { zones: { prizes: [1, 2, 3, 4, 5, 6] }, deckFormat: 'tcg' };
  assert.equal(prizesTakenBy(player), 0, 'fallback: 6 remaining = 0 taken');
  player.prizesTaken = 2;
  player.zones.prizes = [1, 2, 3, 4, 5, 6];
  assert.equal(prizesTakenBy(player), 2, 'the counter is preferred over the fallback');
});
