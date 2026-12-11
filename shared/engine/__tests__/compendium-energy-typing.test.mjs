// Design 075 slice 17 — Energy typing and Energy rewrites. Off the board only a Basic Energy
// has a type (668, 464, 1195); attached Energy is read by what it provides (1776, 685, 687);
// a cost counts Energy, not cards (652); Spectral Breach and Dark Aura rewrite attached Energy;
// a Retreat discard keeps a Special Energy's own discard rule (690); errata timing for Double
// Rainbow (718) and Shield Energy (696).
// Card sources: Speed Lightning Energy (TCGdex swsh2-173); Rainbow Energy (corpus Team Rocket
// 17); Galarian Articuno (corpus Sword & Shield Promos SWSH123); Magmortar (corpus Ultra Prism
// 19); Double Colorless Energy (corpus Base Set 96); Dusknoir (corpus Vivid Voltage 071);
// Aurora Energy (corpus Sword & Shield 186); Hydreigon (corpus Noble Victories 79); Recycle
// Energy (corpus Unified Minds 257); Double Turbo Energy (corpus Brilliant Stars 151); Double
// Rainbow Energy (corpus Team Magma vs Team Aqua 88); Shield Energy (corpus Primal Clash 143).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGameState, createPlayerZones } from '../state.mjs';
import { createCard } from '../cards.mjs';
import { createRng } from '../rng.mjs';
import { applyCommand, validateLegality } from '../reduce.mjs';
import { matchesSearch } from '../rules/search-match.mjs';

const TEXT = {
  speedLightning:
    'As long as this card is attached to a Pokémon, it provides Lightning Energy.\n\nWhen you attach this card from your hand to a Lightning Pokémon, draw 2 cards.',
  rainbow:
    "Attach Rainbow Energy to 1 of your Pokémon. While in play, Rainbow Energy counts as every type of basic Energy but only provides 1 Energy at a time. (Doesn't count as a basic Energy card when not in play.) When you attach this card from your hand to 1 of your Pokémon, put 1 damage counter on that Pokémon.",
  dce: 'Provides {C}{C} energy. Doesn’t count as a basic Energy card.',
  aurora:
    'You can attach this card to 1 of your Pokémon only if you discard another card from your hand. As long as this card is attached to a Pokémon, it provides every type of Energy but provides only 1 Energy at a time.',
  recycle: 'This card provides {C} Energy. If this card is discarded from play, put it into your hand instead of the discard pile.',
  doubleTurbo:
    'As long as this card is attached to a Pokémon, it provides {C}{C} Energy. The attacks of the Pokémon this card is attached to do 20 less damage to your opponent’s Pokémon (before applying Weakness and Resistance).',
  doubleRainbow:
    'Double Rainbow Energy can be attached only to an Evolved Pokémon (excluding Pokémon-ex). While in play, Double Rainbow Energy provides every type of Energy but provides 2 Energy at a time. (Has no effect other than providing Energy.) Damage done to your opponent’s Pokémon by the Pokémon Double Rainbow Energy is attached to is reduced by 10 (after applying Weakness and Resistance). When the Pokémon Double Rainbow Energy is attached to is no longer an Evolved Pokémon, discard Double Rainbow Energy.',
  shield:
    'This card can only be attached to {M} Pokémon. This card provides {M} Energy only while this card is attached to a {M} Pokémon. The attacks of your opponent’s Pokémon do 10 less damage to the {M} Pokémon this card is attached to (before applying Weakness and Resistance). (If this card is attached to anything other than a {M} Pokémon, discard this card.)',
  spectralBreach:
    "All Special Energy attached to Pokémon (both yours and your opponent's) provide {C} Energy and have no other effect.",
  darkAura: 'All Energy attached to this Pokémon are {D} Energy instead of their usual type.',
  psylaser:
    "Discard all {P} Energy from this Pokémon. This attack does 120 damage to 1 of your opponent's Pokémon. (Don't apply Weakness and Resistance for Benched Pokémon.)",
  fireBlaster: 'You may discard 2 Energy from this Pokémon. If you do, this attack does 80 more damage.',
};

let nextId = 1;
const mon = (name, extra = {}) =>
  createCard({ instanceId: nextId++, name, supertype: 'Pokémon', stage: 'Basic', subtypes: ['Basic'], types: ['Colorless'], hp: 300, ...extra });
const basic = (type) =>
  createCard({ instanceId: nextId++, name: `${type} Energy`, supertype: 'Energy', subtypes: ['Basic'], energyType: type, type: 'Energy' });
const special = (name, text) =>
  createCard({ instanceId: nextId++, name, supertype: 'Energy', subtypes: ['Special'], type: 'Energy', text });

function board(setup = () => {}) {
  nextId = 1;
  const state = createGameState({ gameId: 'energy-typing', seed: 5, rulesEnabled: true });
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

const attach = (zone, host, ...cards) => {
  for (const card of cards) zone.push(Object.assign(card, { attachedTo: host.instanceId }));
};

/** Attacks with p1's Active (attack 0) and answers each prompt with `pick(choice)`. */
function attack(b, pick = (choice) => [choice.options[0].instanceId]) {
  let res = applyCommand(b.state, { type: 'attack', payload: { attackIndex: 0 }, playerId: 'p1' }, b.rng);
  for (let i = 0; i < 6 && !res.error && res.state.pendingChoice && res.state.pendingChoice.player === 'p1'; i++) {
    const choice = res.state.pendingChoice;
    res = applyCommand(res.state, { type: 'resolveChoice', payload: { choiceId: choice.choiceId, selection: pick(choice) }, playerId: 'p1' }, b.rng);
  }
  assert.ok(!res.error, res.error);
  return res;
}

test('Speed Lightning Energy (swsh2-173) in the deck is not a "{L} Energy card"; attached, it is (668, 464, 1195)', () => {
  const speed = special('Speed Lightning Energy', TEXT.speedLightning);
  assert.equal(matchesSearch(speed, '{L} Energy card'), false);
  assert.equal(matchesSearch(basic('Lightning'), '{L} Energy card'), true);
  assert.equal(matchesSearch({ ...speed, attachedTo: 99 }, '{L} Energy'), true);
});

test('Rainbow Energy (TR 17) is a {P} Energy while attached, not in the discard pile (1776, 685)', () => {
  const rainbow = special('Rainbow Energy', TEXT.rainbow);
  assert.equal(matchesSearch(rainbow, '{P} Energy'), false);
  assert.equal(matchesSearch({ ...rainbow, attachedTo: 99 }, '{P} Energy'), true);
});

test('Galarian Articuno Psylaser (SWSH123) "Discard all {P} Energy" also discards an attached Rainbow Energy (687)', () => {
  let rainbow;
  const b = board(({ p1, p2 }) => {
    const articuno = mon('Galarian Articuno', {
      types: ['Psychic'],
      attacks: [{ name: 'Psylaser', cost: ['Psychic', 'Psychic', 'Colorless'], damage: '', text: TEXT.psylaser }],
    });
    p1.zones.active.push(articuno);
    rainbow = special('Rainbow Energy', TEXT.rainbow);
    attach(p1.zones.active, articuno, basic('Psychic'), basic('Psychic'), rainbow);
    p2.zones.active.push(mon('Defender'));
  });
  const res = attack(b);
  const discard = res.state.players.p1.zones.discard.map((c) => c.name);
  assert.ok(discard.includes('Rainbow Energy'), `discarded: ${discard.join(', ')}`);
  assert.equal(res.state.players.p1.zones.active.filter((c) => c.attachedTo != null).length, 0);
});

test('Magmortar Fire Blaster (UPR 19): one Double Colorless Energy pays "discard 2 Energy" (652)', () => {
  let dce;
  const b = board(({ p1, p2 }) => {
    const magmortar = mon('Magmortar', {
      types: ['Fire'],
      attacks: [{ name: 'Fire Blaster', cost: ['Fire', 'Fire', 'Colorless'], damage: '80+', text: TEXT.fireBlaster }],
    });
    p1.zones.active.push(magmortar);
    dce = special('Double Colorless Energy', TEXT.dce);
    attach(p1.zones.active, magmortar, basic('Fire'), basic('Fire'), dce);
    p2.zones.active.push(mon('Defender'));
  });
  const res = attack(b, (choice) => (choice.options.some((o) => o.instanceId === dce.instanceId) ? [dce.instanceId] : [choice.options[0].instanceId]));
  assert.ok(res.state.players.p1.zones.discard.some((c) => c.instanceId === dce.instanceId), 'the DCE was discarded');
  const defender = res.state.players.p2.zones.active.find((c) => !c.attachedTo);
  assert.equal(defender.damage, 160, '80 + 80');
});

test('Dusknoir Spectral Breach (VIV 071): a DCE provides one {C} and Aurora Energy provides {C}', () => {
  const setup = (withDusknoir, energy, cost) =>
    board(({ p1, p2 }) => {
      const attacker = mon('Attacker', { attacks: [{ name: 'Hit', cost, damage: '10', text: '' }] });
      p1.zones.active.push(attacker);
      attach(p1.zones.active, attacker, energy());
      p2.zones.active.push(
        withDusknoir
          ? mon('Dusknoir', { stage: 'Stage 2', subtypes: ['Stage 2'], abilities: [{ name: 'Spectral Breach', text: TEXT.spectralBreach, type: 'Ability' }] })
          : mon('Defender')
      );
    });
  const canAttack = (b) => validateLegality(b.state, { type: 'attack', payload: { attackIndex: 0 }, playerId: 'p1' }).allowed;
  const dce = () => special('Double Colorless Energy', TEXT.dce);
  const aurora = () => special('Aurora Energy', TEXT.aurora);
  assert.equal(canAttack(setup(false, dce, ['Colorless', 'Colorless'])), true);
  assert.equal(canAttack(setup(true, dce, ['Colorless', 'Colorless'])), false);
  assert.equal(canAttack(setup(false, aurora, ['Psychic'])), true);
  assert.equal(canAttack(setup(true, aurora, ['Psychic'])), false);
  assert.equal(canAttack(setup(true, aurora, ['Colorless'])), true);
});

test('Hydreigon Dark Aura (NVI 79): a {G} Energy attached to it pays a {D} cost; not on another Pokémon', () => {
  const setup = (withAura) =>
    board(({ p1, p2 }) => {
      const holder = mon(withAura ? 'Hydreigon' : 'Other', {
        attacks: [{ name: 'Dark Hit', cost: ['Darkness'], damage: '10', text: '' }],
        ...(withAura ? { abilities: [{ name: 'Dark Aura', text: TEXT.darkAura, type: 'Ability' }] } : {}),
      });
      p1.zones.active.push(holder);
      attach(p1.zones.active, holder, basic('Grass'));
      p2.zones.active.push(mon('Defender'));
    });
  const canAttack = (b) => validateLegality(b.state, { type: 'attack', payload: { attackIndex: 0 }, playerId: 'p1' }).allowed;
  assert.equal(canAttack(setup(true)), true);
  assert.equal(canAttack(setup(false)), false);
});

test('Recycle Energy (UNM 257) paid for Retreat goes to the hand (690)', () => {
  let recycle;
  const b = board(({ p1, p2 }) => {
    const active = mon('Retreater', { retreatCost: ['Colorless'] });
    p1.zones.active.push(active);
    recycle = special('Recycle Energy', TEXT.recycle);
    attach(p1.zones.active, active, recycle);
    p1.zones.bench.push(mon('Benched'));
    p2.zones.active.push(mon('Defender'));
  });
  const res = applyCommand(b.state, { type: 'retreat', payload: {}, playerId: 'p1' }, b.rng);
  let state = res.state;
  assert.ok(!res.error, res.error);
  for (let i = 0; i < 3 && state.pendingChoice; i++) {
    const choice = state.pendingChoice;
    const next = applyCommand(state, { type: 'resolveChoice', payload: { choiceId: choice.choiceId, selection: [choice.options[0].instanceId] }, playerId: 'p1' }, b.rng);
    assert.ok(!next.error, next.error);
    state = next.state;
  }
  assert.ok(state.players.p1.zones.hand.some((c) => c.instanceId === recycle.instanceId), 'Recycle Energy is in the hand');
  assert.equal(state.players.p1.zones.discard.some((c) => c.instanceId === recycle.instanceId), false);
});

function weaknessHit(energy, { defenderTypes = ['Colorless'], defenderEnergy = null } = {}) {
  const b = board(({ p1, p2 }) => {
    const attacker = mon('Attacker', {
      types: ['Lightning'],
      stage: 'Stage 1',
      subtypes: ['Stage 1'],
      evolvesFrom: 'Base',
      attacks: [{ name: 'Hit', cost: [], damage: '100', text: '' }],
    });
    p1.zones.active.push(attacker);
    if (energy) attach(p1.zones.active, attacker, energy);
    const defender = mon('Defender', { types: defenderTypes, weakness: { type: 'Lightning', value: 2 } });
    p2.zones.active.push(defender);
    if (defenderEnergy) attach(p2.zones.active, defender, defenderEnergy);
  });
  const res = attack(b);
  return res.state.players.p2.zones.active.find((c) => !c.attachedTo).damage;
}

test('Double Turbo Energy (BRS 151): -20 before Weakness (control)', () => {
  assert.equal(weaknessHit(special('Double Turbo Energy', TEXT.doubleTurbo)), 160);
});

test('Double Rainbow Energy (MA 88): the errata reduces before Weakness, despite the "after" print (718)', () => {
  assert.equal(weaknessHit(special('Double Rainbow Energy', TEXT.doubleRainbow)), 180);
});

test('Shield Energy (PRC 143): the errata reduces after Weakness, despite the "before" print (696)', () => {
  const shield = special('Shield Energy', TEXT.shield);
  assert.equal(weaknessHit(null, { defenderTypes: ['Metal'], defenderEnergy: shield }), 190);
});
