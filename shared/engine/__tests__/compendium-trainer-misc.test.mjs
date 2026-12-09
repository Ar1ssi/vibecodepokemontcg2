// Design 075 slice 22 — Trainer rules, remainder.
// Card text: out/pkmn-trainer-cards.json rows named in each test. Ruling ids are
// compendium.pokegym.net ids (map: .agent/designs/refs/075-compendium-ruling-ids.tsv).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGameState, createPlayerZones } from '../state.mjs';
import { createCard } from '../cards.mjs';
import { createRng } from '../rng.mjs';
import { applyCommand, validateLegality } from '../reduce.mjs';

const TEXT = {
  // Plasma Freeze 103
  superiorEnergyRetrieval:
    'Discard 2 cards from your hand. (If you can’t discard 2 cards, you can’t play this card.) Put 4 basic Energy cards from your discard pile into your hand. (You can’t choose a card you discarded with the effect of this card.)',
  // Triumphant 87
  junkArm:
    'Discard 2 cards from your hand. Search your discard pile for a Trainer card, show it to your opponent, and put it into your hand. You can’t choose Junk Arm with the effect of this card.',
  // Plasma Storm 128
  dowsingMachine:
    'Discard 2 cards from your hand. (If you can’t discard 2 cards, you can’t play this card.) Put a Trainer card from your discard pile into your hand.',
  // Hidden Fates 60
  ltSurgesStrategy:
    'You can play this card only if you have more Prize cards remaining than your opponent. During this turn, you can play 3 Supporter cards (including this card).',
  // Battle Styles 173
  cheryl: 'Heal all damage from each of your Evolution Pokémon. If you do, discard all Energy from the Pokémon that were healed in this way.',
  // Surging Sparks 176
  energySearchPro:
    'Search your deck for any number of Basic Energy cards of different types, reveal them, and put them into your hand. Then, shuffle your deck.',
  // Undaunted 74
  flowerShopLady: 'Search your discard pile for 3 Pokémon and 3 basic Energy cards. Show them to your opponent and shuffle them into your deck.',
  // Cosmic Eclipse 208
  will: 'The next time you flip any number of coins for the effect of an attack, Ability, or Trainer card this turn, choose heads or tails for the first coin flip.',
  // Obsidian Flames 192
  leagueHq: 'Attacks used by each Basic Pokémon in play (both yours and your opponent’s) cost {C} more.',
  // Cosmic Eclipse 187
  chaoticSwell:
    'Whenever either player plays a Stadium card from their hand, discard that Stadium card after discarding this one. (The new Stadium card has no effect.)',
  // Boundaries Crossed 137
  computerSearch:
    'Discard 2 cards from your hand. (If you can’t discard 2 cards, you can’t play this card.) Search your deck for a card and put it into your hand. Shuffle your deck afterward.',
};

let nextId = 1;
const card = (props) => createCard({ instanceId: nextId++, ...props });
const mon = (name, extra = {}) => card({ name, supertype: 'Pokémon', stage: 'Basic', subtypes: ['Basic'], types: ['Colorless'], hp: 200, ...extra });
const energy = (type = 'Water', extra = {}) =>
  card({ name: `${type} Energy`, supertype: 'Energy', subtypes: ['Basic'], energyType: type, types: [type], type: 'Energy', ...extra });
const item = (name, text = '') => card({ name, supertype: 'Trainer', type: 'Trainer', trainerType: 'Item', subtypes: ['Item'], text });
const supporter = (name, text) => card({ name, supertype: 'Trainer', type: 'Trainer', trainerType: 'Supporter', subtypes: ['Supporter'], text });
const stadium = (name, text) => card({ name, supertype: 'Trainer', type: 'Trainer', trainerType: 'Stadium', subtypes: ['Stadium'], text });

function board(setup = () => {}) {
  nextId = 1;
  const state = createGameState({ gameId: 'trainer-misc', seed: 5, rulesEnabled: true });
  for (const id of ['p1', 'p2']) {
    state.players[id] = { playerId: id, username: id, zones: createPlayerZones(), flags: {}, deckFormat: 'tcg' };
    for (let i = 0; i < 6; i++) state.players[id].zones.prizes.push(mon(`${id} prize ${i}`));
    for (let i = 0; i < 10; i++) state.players[id].zones.deck.push(item(`${id} deck ${i}`));
  }
  state.turn = { player: 'p1', number: 3, phase: 'main' };
  const ctx = { state, p1: state.players.p1, p2: state.players.p2 };
  ctx.p1.zones.active.push(mon('Own Active'));
  ctx.p2.zones.active.push(mon('Opp Active'));
  setup(ctx);
  return { ...ctx, rng: createRng(5) };
}

const playCmd = (trainer) => ({ type: 'moveCard', payload: { instanceId: trainer.instanceId, from: 'hand', to: 'board' }, playerId: 'p1' });
const play = (b, trainer, state = b.state) => applyCommand(state, playCmd(trainer), b.rng);
const resolve = (b, res, selection) =>
  applyCommand(res.state, { type: 'resolveChoice', payload: { choiceId: res.state.pendingChoice.choiceId, selection }, playerId: res.state.pendingChoice.player }, b.rng);
const ids = (cards) => cards.map((c) => c.instanceId);

for (const [name, text, discarded, kept] of [
  ['Superior Energy Retrieval (corpus Plasma Freeze 103)', 'superiorEnergyRetrieval', () => [energy('Fire'), energy('Fire')], () => energy('Water')],
  ['Junk Arm (corpus Triumphant 87)', 'junkArm', () => [item('Switch'), item('Potion')], () => item('Rare Candy')],
  ['Dowsing Machine (corpus Plasma Storm 128)', 'dowsingMachine', () => [item('Switch'), item('Potion')], () => item('Rare Candy')],
]) {
  test(`${name} never offers the cards discarded to play it (1179, 1056, 981)`, () => {
    let trainer;
    let costCards;
    let inDiscard;
    const b = board(({ p1 }) => {
      trainer = item(name.split(' (')[0], TEXT[text]);
      costCards = discarded();
      inDiscard = kept();
      p1.zones.hand.push(trainer, ...costCards);
      p1.zones.discard.push(inDiscard);
    });
    const first = play(b, trainer);
    assert.ok(!first.error, first.error);
    const paid = resolve(b, first, ids(costCards));
    assert.ok(!paid.error, paid.error);
    const offered = ids(paid.state.pendingChoice?.options || []);
    assert.deepEqual(offered, [inDiscard.instanceId]);
  });
}

test('Lt. Surge’s Strategy (corpus Hidden Fates 60): 3 Supporters this turn, not 4 (1071)', () => {
  let strategy;
  const draws = [];
  const b = board(({ p1, p2 }) => {
    p2.zones.prizes.pop(); // p1 has more Prize cards remaining (6 vs 5)
    strategy = supporter('Lt. Surge’s Strategy', TEXT.ltSurgesStrategy);
    for (let i = 0; i < 3; i++) draws.push(supporter(`Draw ${i}`, 'Draw a card.'));
    p1.zones.hand.push(strategy, ...draws);
  });
  let res = play(b, strategy);
  assert.ok(!res.error, res.error);
  for (const next of draws.slice(0, 2)) {
    res = play(b, next, res.state);
    assert.ok(!res.error, `${next.name}: ${res.reason}`);
  }
  const fourth = play(b, draws[2], res.state);
  assert.ok(fourth.error, 'a 4th Supporter is refused');
});

test('without Lt. Surge’s Strategy a second Supporter is refused', () => {
  const draws = [supporter('Draw A', 'Draw a card.'), supporter('Draw B', 'Draw a card.')];
  const b = board(({ p1 }) => p1.zones.hand.push(...draws));
  const first = play(b, draws[0]);
  assert.ok(!first.error, first.reason);
  assert.ok(play(b, draws[1], first.state).error);
});

test('Cheryl (corpus Battle Styles 173) heals every damaged Evolution Pokémon and discards their Energy (1518)', () => {
  let cheryl;
  let stage1;
  let stage2;
  let basic;
  const b = board(({ p1 }) => {
    p1.zones.active.length = 0;
    stage1 = mon('Ivysaur', { stage: 'Stage 1', subtypes: ['Stage 1'], damage: 50 });
    stage2 = mon('Venusaur', { stage: 'Stage 2', subtypes: ['Stage 2'], damage: 80 });
    basic = mon('Bulbasaur', { damage: 30 });
    p1.zones.active.push(stage1, energy('Grass', { attachedTo: stage1.instanceId }));
    p1.zones.bench.push(stage2, energy('Grass', { attachedTo: stage2.instanceId }), basic);
    cheryl = supporter('Cheryl', TEXT.cheryl);
    p1.zones.hand.push(cheryl);
  });
  let res = play(b, cheryl);
  for (let i = 0; i < 3 && res.state.pendingChoice && !res.error; i++) res = resolve(b, res, ids(res.state.pendingChoice.options).slice(0, res.state.pendingChoice.max));
  assert.ok(!res.error, res.error);
  const p1 = res.state.players.p1;
  const find = (c) => [...p1.zones.active, ...p1.zones.bench].find((x) => x.instanceId === c.instanceId);
  assert.equal(find(stage1).damage, 0);
  assert.equal(find(stage2).damage, 0);
  assert.equal(find(basic).damage, 30, 'a Basic Pokémon is not healed');
  assert.equal(p1.zones.discard.filter((c) => c.supertype === 'Energy').length, 2);
});

test('Energy Search Pro (corpus Surging Sparks 176): one Basic Energy of each type, any number (2063)', () => {
  let pro;
  const b = board(({ p1 }) => {
    pro = item('Energy Search Pro', TEXT.energySearchPro);
    p1.zones.hand.push(pro);
    p1.zones.deck.push(energy('Fire'), energy('Fire'), energy('Water'), energy('Grass'));
  });
  const res = play(b, pro);
  assert.ok(!res.error, res.error);
  const choice = res.state.pendingChoice;
  assert.ok(choice.max >= 3, `max ${choice.max}`);
  const [fireA, fireB] = choice.options.filter((o) => /Fire/.test(o.name));
  const water = choice.options.find((o) => /Water/.test(o.name));
  const grass = choice.options.find((o) => /Grass/.test(o.name));
  const done = resolve(b, res, [fireA.instanceId, fireB.instanceId, water.instanceId, grass.instanceId]);
  const fireInHand = done.state.players.p1.zones.hand.filter((c) => /Fire/.test(c.name));
  assert.ok(fireInHand.length <= 1, 'two Fire Energy are never both taken');
  assert.ok(done.state.players.p1.zones.hand.some((c) => /Water/.test(c.name)));
  assert.ok(done.state.players.p1.zones.hand.some((c) => /Grass/.test(c.name)));
});

test('Flower Shop Lady (corpus Undaunted 74): 3 Pokémon and 3 basic Energy back into the deck (1011)', () => {
  let lady;
  const b = board(({ p1 }) => {
    lady = supporter('Flower Shop Lady', TEXT.flowerShopLady);
    p1.zones.hand.push(lady);
    for (let i = 0; i < 4; i++) p1.zones.discard.push(mon(`Discarded ${i}`));
    for (let i = 0; i < 4; i++) p1.zones.discard.push(energy('Fire'));
  });
  let res = play(b, lady);
  assert.ok(!res.error, res.error);
  const picks = [];
  for (let i = 0; i < 4 && res.state.pendingChoice && !res.error; i++) {
    const choice = res.state.pendingChoice;
    assert.ok(choice.min >= 3, `each kind must take what is available (min ${choice.min})`);
    const pick = ids(choice.options).slice(0, choice.max);
    picks.push(...pick);
    res = resolve(b, res, pick);
  }
  assert.ok(!res.error, res.error);
  const deck = res.state.players.p1.zones.deck;
  assert.equal(deck.filter((c) => /^Discarded/.test(c.name)).length, 3);
  assert.equal(deck.filter((c) => /Fire Energy/.test(c.name)).length, 3);
});

test('Will (corpus Cosmic Eclipse 208) does not choose the Confusion flip (1202)', () => {
  let will;
  const b = board(({ p1 }) => {
    p1.zones.active[0].specialCondition = 'Confused';
    p1.zones.active[0].attacks = [{ name: 'Hit', cost: [], damage: '10', text: '' }];
    will = supporter('Will', TEXT.will);
    p1.zones.hand.push(will);
  });
  // A seed whose raw Confusion flip is tails: Will's heads must not turn it.
  for (let seed = 1; seed < 60; seed++) {
    let res = applyCommand(b.state, playCmd(will), createRng(seed));
    res = applyCommand(res.state, { type: 'resolveChoice', payload: { choiceId: res.state.pendingChoice.choiceId, selection: [-3] }, playerId: 'p1' }, createRng(seed));
    assert.equal(res.state.players.p1.flags.willFirstCoin, 'heads');
    const raw = createRng(seed);
    const attacked = applyCommand(res.state, { type: 'attack', payload: { attackIndex: 0 }, playerId: 'p1' }, raw);
    const flip = attacked.events.find((e) => e.type === 'coinFlipped' && e.source === 'Confused');
    if (!flip || flip.face === 'heads') continue;
    assert.equal(flip.face, 'tails');
    assert.equal(attacked.state.players.p1.flags.willFirstCoin ?? 'heads', 'heads', 'Will is still unspent');
    return;
  }
  assert.fail('no seed gave a tails Confusion flip');
});

test('Pokémon League Headquarters (corpus Obsidian Flames 192): a free Basic attack needs {C} (2001)', () => {
  const b = board(({ state, p1 }) => {
    p1.zones.active[0].attacks = [{ name: 'Free Hit', cost: [], damage: '10', text: '' }];
    state.stadium = stadium('Pokémon League Headquarters', TEXT.leagueHq);
    state.stadium.ownerId = 'p2';
  });
  const check = validateLegality(b.state, { type: 'attack', payload: { attackIndex: 0 }, playerId: 'p1' });
  assert.equal(check.allowed, false);
  b.p1.zones.active.push(energy('Water', { attachedTo: b.p1.zones.active[0].instanceId }));
  assert.equal(validateLegality(b.state, { type: 'attack', payload: { attackIndex: 0 }, playerId: 'p1' }).allowed, true);
});

test('Chaotic Swell (corpus Cosmic Eclipse 187): the new Stadium is discarded after it (965)', () => {
  let newStadium;
  const b = board(({ state, p1 }) => {
    state.stadium = stadium('Chaotic Swell', TEXT.chaoticSwell);
    state.stadium.ownerId = 'p2';
    newStadium = stadium('Path to the Peak', "Pokémon with a Rule Box in play (both yours and your opponent's) have no Abilities.");
    p1.zones.hand.push(newStadium);
  });
  const res = play(b, newStadium);
  assert.ok(!res.error, res.error);
  assert.equal(res.state.stadium, null);
  assert.ok(res.state.players.p2.zones.discard.some((c) => c.name === 'Chaotic Swell'));
  assert.ok(res.state.players.p1.zones.discard.some((c) => c.name === 'Path to the Peak'));
});

test('Computer Search (corpus Boundaries Crossed 137): "a card" from the deck must be taken (347)', () => {
  let search;
  const b = board(({ p1 }) => {
    search = item('Computer Search', TEXT.computerSearch);
    p1.zones.hand.push(search, item('A'), item('B'));
  });
  const first = play(b, search);
  const paid = resolve(b, first, ids(first.state.pendingChoice.options).slice(0, 2));
  assert.ok(!paid.error, paid.error);
  assert.equal(paid.state.pendingChoice?.min, 1);
});

// Ruling 2301: a Trainer's "up to X" picks 1..X; a wording without "up to" takes what it can (1011).
test('Energy Retrieval (corpus Crown Zenith 127) "up to 2": at least 1, never declinable (2301)', () => {
  let trainer;
  const b = board(({ p1 }) => {
    trainer = item('Energy Retrieval', 'Put up to 2 basic Energy cards from your discard pile into your hand.');
    p1.zones.hand.push(trainer);
    p1.zones.discard.push(energy('Fire'), energy('Water'), energy('Grass'));
  });
  const res = play(b, trainer);
  assert.ok(!res.error, res.error);
  const choice = res.state.pendingChoice;
  assert.equal(choice.min, 1);
  assert.equal(choice.max, 2);
  assert.equal(choice.cancellable, false);
});

test('Tulip (corpus Paradox Rift 259) "up to 4 in any combination": at least 1, not all 4 (2301)', () => {
  let trainer;
  const b = board(({ p1 }) => {
    trainer = supporter('Tulip', 'Put up to 4 in any combination of {P} Pokémon and Basic {P} Energy cards from your discard pile into your hand.');
    p1.zones.hand.push(trainer);
    p1.zones.discard.push(mon('Psy A', { types: ['Psychic'] }), mon('Psy B', { types: ['Psychic'] }), energy('Psychic'), energy('Psychic'), energy('Psychic'));
  });
  const res = play(b, trainer);
  assert.ok(!res.error, res.error);
  assert.equal(res.state.pendingChoice.min, 1);
  assert.equal(res.state.pendingChoice.max, 4);
});

test('a "Put a Supporter card" wording without "up to" is a mandatory pick (1011)', () => {
  let trainer;
  const b = board(({ p1 }) => {
    trainer = item('Recycler', 'Put a Supporter card from your discard pile into your hand.');
    p1.zones.hand.push(trainer);
    p1.zones.discard.push(supporter('Old A', ''), supporter('Old B', ''));
  });
  const res = play(b, trainer);
  assert.ok(!res.error, res.error);
  assert.equal(res.state.pendingChoice.min, 1);
});

// Compendium 1508: no Rule Box before Black & White (Hitmonchan ex, TCGdex ex1-98); BREAK has one.
test('Lana’s Aid (corpus Twilight Masquerade 219) can take an EX-era ex but not a BREAK (1508)', () => {
  let trainer;
  const b = board(({ p1 }) => {
    trainer = supporter(
      'Lana’s Aid',
      'Put up to 3 in any combination of Pokémon that don’t have a Rule Box and Basic Energy cards from your discard pile into your hand. (Pokémon ex, Pokémon V, etc. have Rule Boxes.)'
    );
    p1.zones.hand.push(trainer);
    p1.zones.discard.push(
      mon('Hitmonchan ex', { id: 'ex1-98' }),
      mon('Greninja BREAK', { stage: 'BREAK', subtypes: ['BREAK'] }),
      mon('Charizard ex', { id: 'sv03-125', subtypes: ['Stage 2', 'ex'] })
    );
  });
  const res = play(b, trainer);
  assert.ok(!res.error, res.error);
  const names = res.state.pendingChoice.options.map((o) => o.name);
  assert.deepEqual(names, ['Hitmonchan ex']);
});
