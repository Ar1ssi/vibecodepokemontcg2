// Design 075 slice 24 — Errata. Printed texts are TCGdex (ids in each test, fetched 2026-12-09);
// the errata wording is each compendium ruling's (.agent/designs/refs/075-ruling-texts.md).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGameState, createPlayerZones } from '../state.mjs';
import { createCard } from '../cards.mjs';
import { createRng } from '../rng.mjs';
import { applyCommand } from '../reduce.mjs';
import { applyErrata } from '../rules/errata.mjs';

const PRINTED = {
  brickSmash:
    "This attack's damage isn't affected by Weakness, Resistance, Poké-Powers, Poké-Bodies, or any other effects on the Defending Pokémon.",
  ghostHead:
    "Put as many damage counters as you like on Banette. (You can't put more than Banette's remaining HP.) Put that many damage counters on the Defending Pokémon.",
  faintingSpell:
    'Once during your opponent\'s turn, if Gengar would be Knocked Out by damage from an attack, you may flip a coin. If heads, the Defending Pokémon is Knocked Out.',
  plusPower:
    "Attach PlusPower to your Active Pokémon. At the end of your turn, discard PlusPower. If this Pokémon's attack does damage to the Defending Pokémon (after applying Weakness and Resistance), the attack does 10 more damage to the Defending Pokémon.",
  ascension:
    'Search your deck for a card that evolves from Feebas and put it on Feebas. (This counts as evolving Feebas.) Shuffle your deck afterward.',
};

let nextId = 1;
const card = (props) => createCard({ instanceId: nextId++, ...props });
const mon = (name, extra = {}) => card({ name, supertype: 'Pokémon', stage: 'Basic', subtypes: ['Basic'], types: ['Colorless'], hp: 100, ...extra });

function board(setup = () => {}) {
  nextId = 1;
  const state = createGameState({ gameId: 'errata', seed: 5, rulesEnabled: true });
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

const attack = (b, rng = b.rng) => applyCommand(b.state, { type: 'attack', payload: { attackIndex: 0 }, playerId: 'p1' }, rng);

test('applyErrata is pure, keyed by TCGdex id, and leaves other rows alone', () => {
  const printed = {
    id: 'ex5-9',
    name: 'Machamp',
    attacks: [
      { name: 'Brick Smash', text: PRINTED.brickSmash, effect: PRINTED.brickSmash },
      { name: 'Cross Chop', text: 'Flip a coin. If heads, this attack does 60 damage plus 30 more damage.' },
    ],
  };
  const fixed = applyErrata(printed);
  assert.notEqual(fixed, printed);
  assert.equal(printed.attacks[0].text, PRINTED.brickSmash, 'the input is not mutated');
  assert.doesNotMatch(fixed.attacks[0].text, /Weakness/);
  assert.equal(fixed.attacks[0].effect, fixed.attacks[0].text);
  assert.equal(fixed.attacks[1], printed.attacks[1]);
  const other = { id: 'ex5-10', attacks: [{ name: 'Brick Smash', text: PRINTED.brickSmash }] };
  assert.equal(applyErrata(other), other);
});

test('Machamp Brick Smash (TCGdex ex5-9): Weakness applies, Resistance still does not (708)', () => {
  const b = board(({ p1, p2 }) => {
    p1.zones.active.push(card({ id: 'ex5-9', name: 'Machamp', supertype: 'Pokémon', stage: 'Stage 2', subtypes: ['Stage 2'], types: ['Fighting'], hp: 150, attacks: [{ name: 'Brick Smash', cost: [], damage: '40', effect: PRINTED.brickSmash }] }));
    p2.zones.active.push(mon('Defender', { hp: 200, weakness: { type: 'Fighting', value: 2 } }));
  });
  const res = attack(b);
  assert.ok(!res.error, res.error);
  assert.equal(res.state.players.p2.zones.active[0].damage, 80);
});

test('Banette Ghost Head (TCGdex dp3-23) can’t Knock Out Banette (727)', () => {
  const b = board(({ p1, p2 }) => {
    p1.zones.active.push(card({ id: 'dp3-23', name: 'Banette', supertype: 'Pokémon', stage: 'Stage 1', subtypes: ['Stage 1'], types: ['Psychic'], hp: 80, damage: 20, attacks: [{ name: 'Ghost Head', cost: [], damage: '', effect: PRINTED.ghostHead }] }));
    p2.zones.active.push(mon('Defender', { hp: 200 }));
  });
  const res = attack(b);
  assert.ok(!res.error, res.error);
  const choice = res.state.pendingChoice;
  assert.ok(choice, 'the attacker picks a number of counters');
  const counts = choice.options.map((o) => Number(o.value ?? o.count ?? o.name));
  assert.equal(Math.max(...counts), 5, '80 HP with 20 damage: at most 5 counters, leaving 10 HP');
  const five = choice.options.find((o) => o.name === '5');
  const done = applyCommand(res.state, { type: 'resolveChoice', payload: { choiceId: choice.choiceId, selection: [five.instanceId] }, playerId: 'p1' }, b.rng);
  assert.ok(!done.error, done.error);
  assert.equal(done.state.players.p1.zones.active[0].damage, 70, 'Banette survives at 10 HP');
  assert.equal(done.state.players.p2.zones.active[0].damage, 50);
});

test('Banette Ghost Head without the errata id keeps the printed cap: its remaining HP', () => {
  const b = board(({ p1, p2 }) => {
    p1.zones.active.push(card({ id: 'test-banette', name: 'Banette', supertype: 'Pokémon', stage: 'Stage 1', subtypes: ['Stage 1'], types: ['Psychic'], hp: 80, damage: 20, attacks: [{ name: 'Ghost Head', cost: [], damage: '', effect: PRINTED.ghostHead }] }));
    p2.zones.active.push(mon('Defender', { hp: 200 }));
  });
  const choice = attack(b).state.pendingChoice;
  assert.equal(Math.max(...choice.options.map((o) => Number(o.name))), 6);
});

test('Gengar Fainting Spell (TCGdex dp7-18): heads Knocks Out the Attacking Pokémon (725)', () => {
  for (let seed = 1; seed < 40; seed++) {
    const b = board(({ p1, p2 }) => {
      p1.zones.active.push(mon('Attacker', { hp: 100, attacks: [{ name: 'Hit', cost: [], damage: '120', text: '' }] }));
      p1.zones.bench.push(mon('Benched'));
      p2.zones.active.push(card({ id: 'dp7-18', name: 'Gengar', supertype: 'Pokémon', stage: 'Stage 2', subtypes: ['Stage 2'], types: ['Psychic'], hp: 110, abilities: [{ name: 'Fainting Spell', type: 'Poké-POWER', text: PRINTED.faintingSpell }] }));
      p2.zones.bench.push(mon('Opp Benched'));
    });
    let res = attack(b, createRng(seed));
    assert.ok(!res.error, res.error);
    const events = [...res.events];
    for (let i = 0; i < 6 && res.state.pendingChoice && !res.error; i++) {
      const choice = res.state.pendingChoice;
      // Accept "you may" offers; otherwise take the first option.
      const yes = choice.options.find((o) => /yes|use|flip/i.test(String(o.name || o.label || '')));
      const pick = yes ? [yes.instanceId] : choice.options.slice(0, Math.max(1, choice.min)).map((o) => o.instanceId);
      res = applyCommand(res.state, { type: 'resolveChoice', payload: { choiceId: choice.choiceId, selection: pick }, playerId: choice.player }, createRng(seed));
      events.push(...res.events);
    }
    const flip = events.find((e) => e.type === 'coinFlipped' && e.source === 'Gengar');
    assert.ok(flip, `seed ${seed}: Fainting Spell flips`);
    if (flip.face !== 'heads') continue;
    assert.ok(res.state.players.p1.zones.discard.some((c) => c.name === 'Attacker'), 'the Attacking Pokémon is Knocked Out');
    return;
  }
  assert.fail('no seed flipped heads');
});

test('PlusPower (TCGdex base1-84): 10 more before Weakness and Resistance, never attached (1104)', () => {
  let plusPower;
  const b = board(({ p1, p2 }) => {
    p1.zones.active.push(mon('Attacker', { types: ['Fighting'], attacks: [{ name: 'Hit', cost: [], damage: '20', text: '' }] }));
    p2.zones.active.push(mon('Defender', { hp: 200, weakness: { type: 'Fighting', value: 2 } }));
    plusPower = card({ id: 'base1-84', name: 'PlusPower', supertype: 'Trainer', type: 'Trainer', text: PRINTED.plusPower });
    p1.zones.hand.push(plusPower);
  });
  assert.equal(plusPower.trainerType, 'Item');
  let res = applyCommand(b.state, { type: 'moveCard', payload: { instanceId: plusPower.instanceId, from: 'hand', to: 'board' }, playerId: 'p1' }, b.rng);
  assert.ok(!res.error, res.error);
  assert.ok(!res.state.players.p1.zones.active.some((c) => c.name === 'PlusPower'), 'PlusPower is not attached');
  res = applyCommand(res.state, { type: 'attack', payload: { attackIndex: 0 }, playerId: 'p1' }, b.rng);
  assert.ok(!res.error, res.error);
  assert.equal(res.state.players.p2.zones.active[0].damage, 60, '(20 + 10) × 2');
});

test('Feebas Ascension (TCGdex ex5-61) flips a coin before it searches (705)', () => {
  const b = board(({ p1, p2 }) => {
    p1.zones.active.push(card({ id: 'ex5-61', name: 'Feebas', supertype: 'Pokémon', stage: 'Basic', subtypes: ['Basic'], types: ['Water'], hp: 40, attacks: [{ name: 'Ascension', cost: [], damage: '', effect: PRINTED.ascension }] }));
    p1.zones.deck.push(card({ name: 'Milotic', supertype: 'Pokémon', stage: 'Stage 1', subtypes: ['Stage 1'], evolvesFrom: 'Feebas', types: ['Water'], hp: 90 }));
    p2.zones.active.push(mon('Defender'));
  });
  const res = attack(b);
  assert.ok(!res.error, res.error);
  assert.ok(res.events.some((e) => e.type === 'attackCoinFlipped'), 'Ascension flips a coin');
});

test('Fainting Spell family parses, with the Active-only clause (Weezing 151 110)', async () => {
  const { parseVictimKoAbility } = await import('../rules/ability-triggers.mjs');
  const view = (name, text) => ({ name, supertype: 'Pokémon', abilities: [{ name: 'x', type: 'Ability', text }] });
  // Chandelure (Phantom Forces 43) and Weezing Let's Have a Blast (151 110), corpus rows.
  const chandelure = parseVictimKoAbility(view('Chandelure', "If this Pokémon is Knocked Out by damage from an opponent's attack, flip a coin. If heads, the Attacking Pokémon is Knocked Out."), {});
  const weezing = parseVictimKoAbility(view('Weezing', "If this Pokémon is in the Active Spot and is Knocked Out by damage from an attack from your opponent's Pokémon, flip a coin. If heads, the Attacking Pokémon is Knocked Out."), {});
  assert.deepEqual(chandelure.flipKoAttacker, { activeOnly: false });
  assert.deepEqual(weezing.flipKoAttacker, { activeOnly: true });
});
