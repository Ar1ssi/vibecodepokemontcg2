// Forest of Vitality (customhb-030, homebrew text from client/src/assets/custom-sets/customhb/set.json):
// "During either player's turn, if a player evolves a {G} Pokémon, that player may search their deck
// for a Basic {G} Energy card and attach it to that Pokémon. Then, that player must shuffle their deck."
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGameState, findCard } from '../state.mjs';
import { createCard } from '../cards.mjs';
import { applyCommand } from '../reduce.mjs';
import { createRng } from '../rng.mjs';
import { stadiumEvolveSearchEnergy, stadiumOnEvolveTriggers } from '../rules/stadium-triggers.mjs';
import { stadiumAllowsSameTurnEvolution } from '../rules/stadium-effects.mjs';

const TEXT =
  'During either player’s turn, if a player evolves a {G} Pokémon, that player may search their deck for a Basic {G} Energy card and attach it to that Pokémon. Then, that player must shuffle their deck.';

let nextId = 4000;
const card = (props) => createCard({ instanceId: nextId++, ...props });
const forest = () => card({ name: 'Forest of Vitality', type: 'Trainer', trainerType: 'Stadium', text: TEXT });
const mon = (name, props = {}) => card({ name, supertype: 'Pokémon', hp: 100, stage: 'Basic', ...props });
const basicEnergy = (name, type) =>
  card({ name, type: 'Energy', subtypes: ['Basic'], types: [type], energyType: type });

function setup({ types = ['Grass'], evolveTypes = types } = {}) {
  const state = createGameState({
    players: { p1: { username: 'Ash' }, p2: { username: 'Gary' } },
    rulesEnabled: true,
  });
  state.turn = { player: 'p1', number: 3, phase: 'main' };
  const { p1, p2 } = state.players;
  const base = mon('Bulbasaur', { types, enteredPlayTurn: 1 });
  p1.zones.active.push(base);
  p2.zones.active.push(mon('Riolu'));
  for (let i = 0; i < 6; i++) {
    p1.zones.prizes.push(card({ name: `p1p${i}` }));
    p2.zones.prizes.push(card({ name: `p2p${i}` }));
  }
  const grass = basicEnergy('Grass Energy', 'Grass');
  const fire = basicEnergy('Fire Energy', 'Fire');
  const special = card({ name: 'Jet Energy', type: 'Energy', subtypes: ['Special'], types: ['Colorless'] });
  p1.zones.deck.push(card({ name: 'filler a' }), fire, special, grass, card({ name: 'filler b' }));
  const evolution = mon('Ivysaur', { types: evolveTypes, stage: 'Stage 1', evolvesFrom: 'Bulbasaur' });
  p1.zones.hand.push(evolution);
  state.stadium = forest();
  return { state, base, evolution, grass, fire, special, rng: createRng(7) };
}

const evolve = ({ state, base, evolution, rng }) =>
  applyCommand(
    state,
    { type: 'attachCard', payload: { instanceId: evolution.instanceId, targetInstanceId: base.instanceId }, playerId: 'p1' },
    rng
  );
const choose = (res, selection, rng) =>
  applyCommand(
    res.state,
    { type: 'resolveChoice', playerId: res.state.pendingChoice.player, payload: { choiceId: res.state.pendingChoice.choiceId, selection } },
    rng
  );

test('stadiumEvolveSearchEnergy reads the Pokémon and Energy types from the printed text', () => {
  assert.equal(stadiumEvolveSearchEnergy(forest(), { evolvedFrom: mon('Bulbasaur', { types: ['Grass'] }) }), 'grass');
  assert.equal(stadiumEvolveSearchEnergy(forest(), { evolvedFrom: mon('Charmander', { types: ['Fire'] }) }), null);
  assert.equal(stadiumEvolveSearchEnergy(forest(), {}), null);
  assert.equal(stadiumEvolveSearchEnergy(card({ name: 'Other', text: 'Heal 10 damage.' }), { evolvedFrom: mon('X', { types: ['Grass'] }) }), null);
});

test('the homebrew text no longer relaxes the evolve gate and adds no evolve damage/heal trigger', () => {
  const s = forest();
  assert.equal(
    stadiumAllowsSameTurnEvolution(s, { playerId: 'p1', pokemon: mon('A', { types: ['Grass'] }), evolution: mon('B', { types: ['Grass'] }) }),
    false
  );
  assert.deepEqual(stadiumOnEvolveTriggers(s, { evolvedCard: mon('B'), hostTop: mon('A') }), []);
});

test('evolving a {G} Pokémon offers only Basic {G} Energy; the pick is attached and the deck shuffled', () => {
  const b = setup();
  const res = evolve(b);
  assert.equal(res.error, null);
  const choice = res.state.pendingChoice;
  assert.equal(choice.player, 'p1');
  assert.deepEqual(choice.options.map((o) => o.instanceId), [b.grass.instanceId]);
  assert.equal(choice.min, 0);

  const done = choose(res, [b.grass.instanceId], b.rng);
  assert.equal(done.error, null);
  assert.equal(findCard(done.state, b.grass.instanceId).card.attachedTo, b.base.instanceId);
  assert.ok(done.events.some((e) => e.type === 'deckShuffled' && e.playerId === 'p1'));
  assert.equal(done.state.pendingChoice, null);
});

test('declining the search attaches nothing and does not shuffle', () => {
  const b = setup();
  const res = evolve(b);
  const done = choose(res, [], b.rng);
  assert.equal(done.error, null);
  assert.equal(findCard(done.state, b.grass.instanceId).zoneId, 'deck');
  assert.ok(!done.events.some((e) => e.type === 'deckShuffled'));
});

test('a non-{G} evolution gets no offer', () => {
  const b = setup({ types: ['Fire'] });
  const res = evolve(b);
  assert.equal(res.error, null);
  assert.equal(res.state.pendingChoice ?? null, null);
});

// "if a player evolves a {G} Pokémon": the Pokémon's type before it evolves decides, not the Evolution's.
test('a {G} Pokémon evolving into a non-{G} Pokémon still gets the offer', () => {
  const b = setup({ types: ['Grass'], evolveTypes: ['Fire'] });
  const res = evolve(b);
  assert.equal(res.error, null);
  assert.deepEqual(res.state.pendingChoice?.options.map((o) => o.instanceId), [b.grass.instanceId]);
});

test('a non-{G} Pokémon evolving into a {G} Pokémon gets no offer', () => {
  const b = setup({ types: ['Fire'], evolveTypes: ['Grass'] });
  const res = evolve(b);
  assert.equal(res.error, null);
  assert.equal(res.state.pendingChoice ?? null, null);
});

test('no Basic {G} Energy in the deck: no offer', () => {
  const b = setup();
  b.state.players.p1.zones.deck = b.state.players.p1.zones.deck.filter((c) => c !== b.grass);
  const res = evolve(b);
  assert.equal(res.error, null);
  assert.equal(res.state.pendingChoice ?? null, null);
});

// Rare Candy (pkmn corpus, Mega Evolution 175) and Salvatore (Temporal Forces 160) evolve inside a
// Trainer effect; the Stadium's evolve hooks run once that effect has resolved.
const RARE_CANDY =
  "Choose 1 of your Basic Pokémon in play. If you have a Stage 2 card in your hand that evolves from that Pokémon, put that card onto the Basic Pokémon to evolve it, skipping the Stage 1. You can’t use this card during your first turn or on a Basic Pokémon that was put into play this turn.";
const SALVATORE =
  'Search your deck for a card that has no Abilities and evolves from 1 of your Pokémon, and put it onto that Pokémon to evolve it. Then, shuffle your deck. You can use this card on a Pokémon you put down when you were setting up to play or on a Pokémon that was put into play this turn.';
// Po Town (pkmn corpus, Burning Shadows 121).
const PO_TOWN =
  'Whenever any player plays a Pokémon from their hand to evolve 1 of their Pokémon, put 3 damage counters on that Pokémon.';

function trainerEvolve({ trainer, stage2Types = ['Grass'], stadium = forest(), stage2InDeck = false }) {
  const b = setup();
  const p1 = b.state.players.p1;
  p1.zones.hand = p1.zones.hand.filter((c) => c !== b.evolution);
  const stage2 = mon('Venusaur', { types: stage2Types, stage: 'Stage 2', evolvesFrom: 'Ivysaur', evolvesFromBase: 'bulbasaur', hp: 180 });
  const stage1 = mon('Ivysaur', { types: ['Grass'], stage: 'Stage 1', evolvesFrom: 'Bulbasaur' });
  if (stage2InDeck) p1.zones.deck.push(stage1);
  else p1.zones.hand.push(stage2);
  const played = card({ name: trainer.name, type: 'Trainer', trainerType: trainer.kind, subtypes: [trainer.kind], text: trainer.text });
  p1.zones.hand.push(played);
  b.state.stadium = stadium;
  let res = applyCommand(b.state, { type: 'moveCard', playerId: 'p1', payload: { instanceId: played.instanceId, from: 'hand', to: 'board' } }, b.rng);
  for (let i = 0; i < 4 && res.state.pendingChoice && !/Forest of Vitality/.test(res.state.pendingChoice.prompt); i++) {
    const options = res.state.pendingChoice.options || [];
    const pick = options.find((o) => o.instanceId === stage2.instanceId || o.instanceId === stage1.instanceId) || options.find((o) => o.instanceId === b.base.instanceId) || options[0];
    res = choose(res, pick ? [pick.instanceId] : [], b.rng);
  }
  return { ...b, res, stage2, stage1 };
}

test('Rare Candy onto a {G} Basic gets the Forest offer once the Trainer has resolved', () => {
  const { res, stage2, base, grass, rng } = trainerEvolve({ trainer: { name: 'Rare Candy', kind: 'Item', text: RARE_CANDY } });
  assert.equal(res.error, null);
  assert.ok(res.state.players.p1.zones.active.some((c) => c.instanceId === stage2.instanceId), 'Venusaur is on Bulbasaur');
  const offer = res.state.pendingChoice;
  assert.match(offer?.prompt || '', /Forest of Vitality/);
  assert.deepEqual(offer.options.map((o) => o.instanceId), [grass.instanceId]);
  const done = choose(res, [grass.instanceId], rng);
  assert.equal(done.error, null);
  assert.equal(done.state.players.p1.zones.active.find((c) => c.instanceId === grass.instanceId)?.attachedTo, base.instanceId);
  assert.equal(done.state.queuedStadiumEvolves, undefined);
});

test('Salvatore putting a {G} Evolution in from the deck gets the Forest offer too', () => {
  const { res, stage1 } = trainerEvolve({ trainer: { name: 'Salvatore', kind: 'Supporter', text: SALVATORE }, stage2InDeck: true });
  assert.equal(res.error, null);
  assert.ok(res.state.players.p1.zones.active.some((c) => c.instanceId === stage1.instanceId), 'Ivysaur is on Bulbasaur');
  assert.match(res.state.pendingChoice?.prompt || '', /Forest of Vitality/);
});

test('Rare Candy from a {G} Basic onto a non-{G} Stage 2 still gets the Forest offer', () => {
  const { res, grass } = trainerEvolve({ trainer: { name: 'Rare Candy', kind: 'Item', text: RARE_CANDY }, stage2Types: ['Fire'] });
  assert.equal(res.error, null);
  assert.match(res.state.pendingChoice?.prompt || '', /Forest of Vitality/);
  assert.deepEqual(res.state.pendingChoice.options.map((o) => o.instanceId), [grass.instanceId]);
});

test('Po Town counts Rare Candy (played from the hand) but not Salvatore (from the deck)', () => {
  const poTown = () => card({ name: 'Po Town', type: 'Trainer', trainerType: 'Stadium', subtypes: ['Stadium'], text: PO_TOWN });
  const candy = trainerEvolve({ trainer: { name: 'Rare Candy', kind: 'Item', text: RARE_CANDY }, stadium: poTown() });
  assert.equal(candy.res.error, null);
  assert.equal(candy.res.state.players.p1.zones.active.find((c) => c.instanceId === candy.base.instanceId).damage, 30);
  const salvatore = trainerEvolve({ trainer: { name: 'Salvatore', kind: 'Supporter', text: SALVATORE }, stadium: poTown(), stage2InDeck: true });
  assert.equal(salvatore.res.error, null);
  assert.ok(salvatore.res.state.players.p1.zones.active.some((c) => c.instanceId === salvatore.stage1.instanceId));
  assert.equal(salvatore.res.state.players.p1.zones.active.find((c) => c.instanceId === salvatore.base.instanceId).damage || 0, 0);
});
