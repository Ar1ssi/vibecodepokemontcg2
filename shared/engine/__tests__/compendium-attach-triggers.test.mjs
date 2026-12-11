// Design 075 slice 15 — effect-driven attach triggers. An Energy attached from the hand by a
// Trainer (Welder) triggers the same Ability and Stadium hooks as a manual attach, and a
// Basic an effect puts onto the Bench from its owner's hand triggers the Bench Stadium hooks
// (compendium 92, 499, 177, 57, 91, 1644, 1919).
// Card sources (out/pkmn-*-cards.json): Miltank (Crimson Invasion 78), Welder (Unbroken
// Bonds 189), Gengar ex (Temporal Forces 104), Old Cemetery (Chilling Reign 147), Gapejaw Bog
// (Astral Radiance 142), Erika's Invitation (151 160).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGameState, createPlayerZones } from '../state.mjs';
import { createCard } from '../cards.mjs';
import { createRng } from '../rng.mjs';
import { applyCommand } from '../reduce.mjs';

const TEXT = {
  moomooMalt:
    'As long as this Pokémon is your Active Pokémon, whenever you attach an Energy card from your hand to 1 of your Pokémon, heal 90 damage from that Pokémon.',
  welder: 'Attach up to 2 {R} Energy cards from your hand to 1 of your Pokémon. If you do, draw 3 cards.',
  gnawingCurse:
    'Whenever your opponent attaches an Energy card from their hand to 1 of their Pokémon, put 2 damage counters on that Pokémon.',
  oldCemetery:
    'Whenever any player attaches an Energy card from their hand to 1 of their non-{P} Pokémon, put 2 damage counters on that Pokémon.',
  gapejawBog:
    'Whenever either player puts a Basic Pokémon from their hand onto their Bench, put 2 damage counters on that Pokémon.',
  erikasInvitation:
    'Your opponent reveals their hand, and you put a Basic Pokémon you find there onto your opponent’s Bench. If you put a Pokémon onto their Bench in this way, switch in that Pokémon to the Active Spot.',
};

let nextId = 1;
const mon = (name, extra = {}) =>
  createCard({ instanceId: nextId++, name, supertype: 'Pokémon', stage: 'Basic', subtypes: ['Basic'], types: ['Colorless'], hp: 300, ...extra });
const withAbility = (name, abilityName, text, extra = {}) =>
  mon(name, { abilities: [{ name: abilityName, text, type: 'Ability' }], ...extra });
const fire = () =>
  createCard({ instanceId: nextId++, name: 'Fire Energy', supertype: 'Energy', subtypes: ['Basic'], energyType: 'Fire', type: 'Energy' });
const trainer = (name, text, subtypes) => createCard({ instanceId: nextId++, name, supertype: 'Trainer', subtypes, type: subtypes[0], text });

function board(setup = () => {}) {
  nextId = 1;
  const state = createGameState({ gameId: 'attach-triggers', seed: 5, rulesEnabled: true });
  for (const id of ['p1', 'p2']) {
    state.players[id] = { playerId: id, username: id, zones: createPlayerZones(), flags: {}, deckFormat: 'tcg' };
    for (let i = 0; i < 6; i++) state.players[id].zones.prizes.push(mon(`${id} prize ${i}`));
    for (let i = 0; i < 10; i++) state.players[id].zones.deck.push(mon(`${id} deck ${i}`));
  }
  state.turn = { player: 'p1', number: 3, phase: 'main' };
  const ctx = { state, p1: state.players.p1, p2: state.players.p2 };
  setup(ctx);
  return { ...ctx, rng: createRng(5) };
}

const rootIn = (res, pid, zone, name) =>
  res.state.players[pid].zones[zone].find((c) => !c.attachedTo && c.name === name);

/** Plays a Trainer and answers every prompt with the first `max` options. */
function playThrough(b, card) {
  let res = applyCommand(b.state, { type: 'playTrainer', payload: { instanceId: card.instanceId }, playerId: 'p1' }, b.rng);
  for (let i = 0; i < 8 && !res.error && res.state.pendingChoice; i++) {
    const choice = res.state.pendingChoice;
    const selection = choice.options.slice(0, Math.max(1, choice.max ?? 1)).map((o) => o.instanceId ?? o.id ?? o.value);
    res = applyCommand(
      res.state,
      { type: 'resolveChoice', payload: { choiceId: choice.choiceId, selection }, playerId: choice.player },
      b.rng
    );
  }
  assert.ok(!res.error, res.error);
  assert.equal(res.state.pendingChoice, null, 'every prompt answered');
  return res;
}

test('Miltank Moomoo Malt (CIN 78) + Welder (UNB 189) attaching 2 {R}: healed twice (177)', () => {
  let welder;
  const b = board(({ p1, p2 }) => {
    p1.zones.active.push(withAbility('Miltank', 'Moomoo Malt', TEXT.moomooMalt, { damage: 190 }));
    p2.zones.active.push(mon('Defender'));
    welder = trainer('Welder', TEXT.welder, ['Supporter']);
    p1.zones.hand.push(welder, fire(), fire());
  });
  const res = playThrough(b, welder);
  const miltank = rootIn(res, 'p1', 'active', 'Miltank');
  assert.equal(res.state.players.p1.zones.active.filter((c) => c.attachedTo === miltank.instanceId).length, 2);
  assert.equal(miltank.damage, 10, '190 - 90 - 90');
});

test("Gengar ex Gnawing Curse (TEF 104): the opponent's Welder attaches cost 2 counters per Energy (57, 91)", () => {
  let welder;
  const b = board(({ p1, p2 }) => {
    p1.zones.active.push(mon('Charizard'));
    p2.zones.active.push(withAbility('Gengar ex', 'Gnawing Curse', TEXT.gnawingCurse));
    welder = trainer('Welder', TEXT.welder, ['Supporter']);
    p1.zones.hand.push(welder, fire(), fire());
  });
  const res = playThrough(b, welder);
  assert.equal(rootIn(res, 'p1', 'active', 'Charizard').damage, 40);
});

test('Gengar ex Gnawing Curse also punishes the manual attach, and not its own side', () => {
  let energy;
  const b = board(({ p1, p2 }) => {
    p1.zones.active.push(mon('Charizard'));
    p2.zones.active.push(withAbility('Gengar ex', 'Gnawing Curse', TEXT.gnawingCurse));
    energy = fire();
    p1.zones.hand.push(energy);
  });
  const target = b.p1.zones.active[0];
  const res = applyCommand(
    b.state,
    { type: 'attachCard', payload: { instanceId: energy.instanceId, targetInstanceId: target.instanceId }, playerId: 'p1' },
    b.rng
  );
  assert.ok(!res.error, res.error);
  assert.equal(rootIn(res, 'p1', 'active', 'Charizard').damage, 20);
  assert.equal(rootIn(res, 'p2', 'active', 'Gengar ex').damage || 0, 0);
});

test('Old Cemetery (CRE 147) + Welder: 2 counters for each Energy (1644); a manual attach still counts once', () => {
  let welder;
  const stadiumCard = trainer('Old Cemetery', TEXT.oldCemetery, ['Stadium']);
  const b = board(({ state, p1, p2 }) => {
    state.stadium = { card: stadiumCard, playedBy: 'p2' };
    p1.zones.active.push(mon('Charizard'));
    p2.zones.active.push(mon('Defender'));
    welder = trainer('Welder', TEXT.welder, ['Supporter']);
    p1.zones.hand.push(welder, fire(), fire());
  });
  assert.equal(rootIn(playThrough(b, welder), 'p1', 'active', 'Charizard').damage, 40);

  let energy;
  const manual = board(({ state, p1, p2 }) => {
    state.stadium = { card: stadiumCard, playedBy: 'p2' };
    p1.zones.active.push(mon('Charizard'));
    p2.zones.active.push(mon('Defender'));
    energy = fire();
    p1.zones.hand.push(energy);
  });
  const res = applyCommand(
    manual.state,
    { type: 'attachCard', payload: { instanceId: energy.instanceId, targetInstanceId: manual.p1.zones.active[0].instanceId }, playerId: 'p1' },
    manual.rng
  );
  assert.ok(!res.error, res.error);
  assert.equal(rootIn(res, 'p1', 'active', 'Charizard').damage, 20, 'not doubled by the tail sweep');
});

test("Gapejaw Bog (ASR 142) + Erika's Invitation (151 160): the benched Basic takes 2 counters (1919)", () => {
  let invitation;
  const b = board(({ state, p1, p2 }) => {
    state.stadium = { card: trainer('Gapejaw Bog', TEXT.gapejawBog, ['Stadium']), playedBy: 'p1' };
    p1.zones.active.push(mon('Attacker'));
    p2.zones.active.push(mon('Defender'));
    p2.zones.hand.push(mon('Pikachu'));
    invitation = trainer("Erika's Invitation", TEXT.erikasInvitation, ['Supporter']);
    p1.zones.hand.push(invitation);
  });
  const res = playThrough(b, invitation);
  const pikachu = [...res.state.players.p2.zones.active, ...res.state.players.p2.zones.bench].find((c) => c.name === 'Pikachu');
  assert.ok(pikachu, 'Pikachu left the hand');
  assert.equal(pikachu.damage, 20);
});
