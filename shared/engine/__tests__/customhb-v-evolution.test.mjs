// Homebrew set customhb: a Pokémon V there is a Basic or an Evolution of the plain line (Gyarados V,
// HB 616, Stage 1 from Magikarp), and the set's Evolutions name the plain species. Its V is the Rule
// Box, not the name, so those Evolutions go onto the V. Cards come from
// client/src/assets/custom-sets/customhb/set.json. The game log ptcg-log_public_1_20261214-195454
// (game 4, n=53) refused Gyarados ex (HB 507) onto Gyarados V with "Gyarados ex evolves from Gyarados,
// not Gyarados V." A printed Pokémon V keeps the V in its name (compendium 798).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createGameState } from '../state.mjs';
import { createCard } from '../cards.mjs';
import { createRng } from '../rng.mjs';
import { applyCommand } from '../reduce.mjs';
import { validateCustomSet } from '../../custom-sets/custom-set-schema.mjs';
import { rulesState, startGame, beginTurn } from '../rules/rules-state.mjs';
import { canEvolve, evolutionNamesOf, evolvesFromPokemon } from '../rules/evolution.mjs';
import { stage2EvolvesFromBasic, stampCanEvolve } from '../rules/evolved-pokemon.mjs';

const SET = validateCustomSet(
  JSON.parse(fs.readFileSync(new URL('../../../client/src/assets/custom-sets/customhb/set.json', import.meta.url), 'utf8'))
).set;

let nextId = 9000;
// A card with HP, Weakness and attack text reads as enriched: canEvolve's ensureCardData fetches nothing.
const ATTACKS = [{ name: 'Tackle', cost: ['Colorless'], damage: '10', text: 'Flip a coin. If heads, draw a card.' }];
/** HB `localId` as a Pokémon card, its stage as the loaded set stamps it (MEGAHB, TERAHB…). */
function hbMon(localId, extra = {}) {
  const c = SET.cards.find((card) => card.localId === localId);
  assert.ok(c, `HB ${localId} exists`);
  return createCard({
    instanceId: nextId++,
    id: c.id,
    name: c.name,
    supertype: 'Pokémon',
    type: 'Pokémon',
    stage: c.stage,
    evolvesFrom: c.evolveFrom,
    hp: c.hp,
    types: c.types,
    weakness: null,
    attacks: ATTACKS,
    ownerId: 'p1',
    ...extra,
  });
}
// Printed cards (pkmncards corpus): Duraludon V EVS 122 (TCGdex swsh7-122), Archaludon SCR 107
// (sv07-107, "Evolves from Duraludon").
const printedDuraludonV = (extra = {}) =>
  createCard({ instanceId: nextId++, id: 'swsh7-122', name: 'Duraludon V', supertype: 'Pokémon', type: 'Pokémon', stage: 'Basic', hp: 220, weakness: null, attacks: ATTACKS, ownerId: 'p1', ...extra });
const printedArchaludon = () =>
  createCard({ instanceId: nextId++, id: 'sv07-107', name: 'Archaludon', supertype: 'Pokémon', type: 'Pokémon', stage: 'Stage 1', evolvesFrom: 'Duraludon', hp: 180, weakness: null, attacks: ATTACKS, ownerId: 'p1' });

// Area Zero Underdepths (HB 1142), as stadium-area-zero-underdepths-tera.test.mjs reads it.
const AREA_ZERO =
  'Each player can Terastilize their Pokémon on the same turn that Pokémon evolved. Whenever a player Terastilizes 1 of their Pokémon, each player draws a card.';
// Grand Tree SCR 136 (pkmncards corpus).
const GRAND_TREE =
  'Once during each player’s turn, that player may search their deck for a Stage 1 Pokémon that evolves from 1 of their Basic Pokémon and put it onto that Pokémon to evolve it. If that Pokémon was evolved in this way, that player may search their deck for a Stage 2 Pokémon that evolves from that Pokémon and put it onto that Pokémon to evolve it. Then, that player shuffles their deck.';
const stadium = (name, text) =>
  createCard({ instanceId: nextId++, name, type: 'Trainer', trainerType: 'Stadium', subtypes: ['Stadium'], text, ownerId: 'p1' });

/** Turn 10, p1 to play: `active` in the Active Spot since turn 1, `hand` in hand, decks of filler. */
function board({ active, hand = [], deck = [], stadiumCard = null }) {
  const state = createGameState({ players: { p1: { username: 'p1' }, p2: { username: 'p2' } }, rulesEnabled: true });
  state.turn = { player: 'p1', number: 10, phase: 'main' };
  const { p1, p2 } = state.players;
  active.enteredPlayTurn = 1;
  p1.zones.active.push(active);
  p1.zones.hand.push(...hand);
  p1.zones.deck.push(...deck, createCard({ instanceId: nextId++, name: 'Basic Water Energy', type: 'Energy', ownerId: 'p1' }));
  p2.zones.active.push(createCard({ instanceId: nextId++, name: 'Grookey', supertype: 'Pokémon', type: 'Pokémon', stage: 'Basic', hp: 60, enteredPlayTurn: 1, ownerId: 'p2' }));
  p2.zones.deck.push(createCard({ instanceId: nextId++, name: 'Basic Grass Energy', type: 'Energy', ownerId: 'p2' }));
  for (let i = 0; i < 6; i++) {
    p1.zones.prizes.push(createCard({ instanceId: nextId++, name: `p1 prize ${i}`, ownerId: 'p1' }));
    p2.zones.prizes.push(createCard({ instanceId: nextId++, name: `p2 prize ${i}`, ownerId: 'p2' }));
  }
  state.stadium = stadiumCard;
  return state;
}

const rng = createRng(53);
const evolve = (state, card, target) =>
  applyCommand(state, { type: 'attachCard', playerId: 'p1', payload: { instanceId: card.instanceId, targetInstanceId: target.instanceId } }, rng);
const evolvedInto = (res, card) => res.events.some((e) => e.type === 'pokemonEvolved' && e.instanceId === card.instanceId);

test('a homebrew V answers to its species name too; a printed V only to its own', () => {
  assert.deepEqual(evolutionNamesOf(hbMon('616')), ['Gyarados V', 'Gyarados']);
  assert.deepEqual(evolutionNamesOf(printedDuraludonV()), ['Duraludon V']);
  // VMAX keeps its own rule (isSameNameHomebrewEvolution); the V suffix strip is for a plain V only.
  assert.deepEqual(evolutionNamesOf(hbMon('986')), ['Rillaboom VMAX']);
  assert.equal(evolvesFromPokemon(hbMon('507'), hbMon('616')), true);
  assert.equal(evolvesFromPokemon(printedArchaludon(), printedDuraludonV()), false);
});

test('Gyarados ex goes onto a Gyarados V that evolved this turn (the game log case)', () => {
  const magikarp = hbMon('505');
  const gyaradosV = hbMon('616');
  const gyaradosEx = hbMon('507');
  assert.equal(gyaradosEx.stage, 'TERAHB');
  const state = board({ active: magikarp, hand: [gyaradosV, gyaradosEx], stadiumCard: stadium('Area Zero Underdepths', AREA_ZERO) });

  const first = evolve(state, gyaradosV, magikarp);
  assert.equal(first.error, null);
  const second = evolve(first.state, gyaradosEx, gyaradosV);
  assert.equal(second.error, null);
  assert.ok(evolvedInto(second, gyaradosEx));
  const stack = second.state.players.p1.zones.active.map((c) => c.name);
  assert.deepEqual(stack, ['Magikarp', 'Gyarados V', 'Gyarados ex']);
});

test('Mega Zeraora ex goes onto Zeraora V, the set’s only Zeraora', () => {
  const zeraoraV = hbMon('520');
  const megaZeraora = hbMon('521');
  assert.equal(zeraoraV.stage, 'Basic');
  assert.equal(megaZeraora.stage, 'MEGAHB');
  const res = evolve(board({ active: zeraoraV, hand: [megaZeraora] }), megaZeraora, zeraoraV);
  assert.equal(res.error, null);
  assert.ok(evolvedInto(res, megaZeraora));
});

test('a printed Pokémon V keeps the V: Archaludon does not go onto Duraludon V', () => {
  const duraludonV = printedDuraludonV();
  const archaludon = printedArchaludon();
  const res = evolve(board({ active: duraludonV, hand: [archaludon] }), archaludon, duraludonV);
  assert.equal(res.error, 'Archaludon evolves from Duraludon, not Duraludon V.');
});

test('the client rules gate (canEvolve) agrees', async () => {
  startGame();
  for (let i = 0; i < 10; i++) beginTurn(i % 2 ? 'opp' : 'self');
  rulesState.enabled = true;
  const onV = await canEvolve('self', hbMon('616'), hbMon('507'), false);
  assert.deepEqual(onV, { allowed: true, costReduce: onV.costReduce });
  const printed = await canEvolve('self', printedDuraludonV(), printedArchaludon(), false);
  assert.equal(printed.allowed, false);
  assert.equal(printed.reason, 'Archaludon evolves from Duraludon, not Duraludon V.');
});

test('Grand Tree finds Archaludon for a homebrew Duraludon V in play, and only its "Stage 1"', () => {
  const duraludonV = hbMon('790');
  const archaludon = hbMon('792');
  // Duraludon VMAX (HB 984) also evolves from Duraludon V, but it is no Stage 1.
  const duraludonVmax = hbMon('984');
  assert.equal(archaludon.evolvesFrom, 'Duraludon');
  assert.equal(duraludonVmax.stage, 'VMAXHB');
  const state = board({ active: duraludonV, deck: [archaludon, duraludonVmax], stadiumCard: stadium('Grand Tree', GRAND_TREE) });
  const ask = applyCommand(state, { type: 'stadium-effect', payload: {}, playerId: 'p1' }, rng);
  assert.equal(ask.error, null);
  assert.deepEqual(ask.pendingChoice.options.map((c) => c.instanceId), [archaludon.instanceId]);
  const done = applyCommand(
    ask.state,
    { type: 'resolveChoice', playerId: 'p1', payload: { choiceId: ask.pendingChoice.choiceId, selection: [archaludon.instanceId] } },
    rng
  );
  assert.equal(done.error, null);
  assert.equal(done.state.players.p1.zones.active.find((c) => c.instanceId === archaludon.instanceId)?.attachedTo, duraludonV.instanceId);
});

test('a Basic homebrew V with an Evolution in the deck reads as able to evolve (Bravery Charm)', () => {
  const zeraoraV = hbMon('520');
  const player = { zones: { active: [zeraoraV], bench: [], hand: [hbMon('521')], deck: [], discard: [] } };
  stampCanEvolve(player);
  assert.equal(zeraoraV.canEvolve, true);
  const duraludonV = printedDuraludonV();
  const printed = { zones: { active: [duraludonV], bench: [], hand: [printedArchaludon()], deck: [], discard: [] } };
  stampCanEvolve(printed);
  assert.equal(duraludonV.canEvolve, undefined);
});

// Salvatore TEF 212 (pkmncards corpus). A deck search that evolves checks the stage step too: the
// name match alone reads Charizard VMAX (swsh261) as evolving from Charizard VSTAR (CRZ 19).
const SALVATORE =
  'Search your deck for a card that has no Abilities and evolves from 1 of your Pokémon, and put it onto that Pokémon to evolve it. Then, shuffle your deck. You can use this card on a Pokémon you put down when you were setting up to play or on a Pokémon that was put into play this turn.';
const printed = (name, id, extra = {}) =>
  createCard({ instanceId: nextId++, id, name, supertype: 'Pokémon', type: 'Pokémon', stage: 'Basic', hp: 200, weakness: null, attacks: ATTACKS, ownerId: 'p1', ...extra });

function salvatore(active, evolved, deck) {
  const state = board({ active, deck });
  evolved.attachedTo = active.instanceId;
  state.players.p1.zones.active.push(evolved);
  const card = createCard({ instanceId: nextId++, name: 'Salvatore', type: 'Trainer', trainerType: 'Supporter', subtypes: ['Supporter'], text: SALVATORE, ownerId: 'p1' });
  state.players.p1.zones.hand.push(card);
  return applyCommand(state, { type: 'moveCard', playerId: 'p1', payload: { instanceId: card.instanceId, from: 'hand', to: 'board' } }, rng);
}

test('Salvatore puts no VMAX or second VSTAR onto a Charizard VSTAR', () => {
  const res = salvatore(
    printed('Charizard V', 'swsh12.5-018'),
    printed('Charizard VSTAR', 'swsh12.5-019', { stage: 'VSTAR', evolvesFrom: 'Charizard V' }),
    [
      printed('Charizard VSTAR', 'swsh12.5-019', { stage: 'VSTAR', evolvesFrom: 'Charizard V' }),
      printed('Charizard VMAX', 'swshp-SWSH261', { stage: 'VMAX', evolvesFrom: 'Charizard V' }),
    ]
  );
  assert.equal(res.error, null);
  assert.deepEqual(res.pendingChoice?.options ?? [], []);
});

test('Salvatore puts a homebrew VMAX onto its V, but no second VMAX onto it', () => {
  const rillaboomV = hbMon('021', { stage: 'Stage2' });
  const vmax = hbMon('986');
  const first = salvatore(hbMon('019'), rillaboomV, [vmax]);
  assert.equal(first.error, null);
  assert.deepEqual(first.pendingChoice.options.map((c) => c.instanceId), [vmax.instanceId]);
  const second = salvatore(printed('Lapras V', 'swsh6-031'), printed('Lapras VMAX', 'swsh6-032', { stage: 'VMAX', evolvesFrom: 'Lapras V' }), [
    printed('Lapras VMAX', 'swsh6-032', { stage: 'VMAX', evolvesFrom: 'Lapras V' }),
  ]);
  assert.equal(second.error, null);
  assert.deepEqual(second.pendingChoice?.options ?? [], []);
});

// No customhb Stage 2 traces back to a Basic printed only as a V yet; a hypothetical line pins
// that Rare Candy's line trace reads the homebrew V's species too.
test('Rare Candy traces a Stage 2 line back to a Basic homebrew V', () => {
  const zeraoraV = hbMon('520');
  const stage1 = hbMon('520', { name: 'Zerazap', stage: 'Stage1', evolvesFrom: 'Zeraora' });
  const stage2 = hbMon('520', { name: 'Zerastorm', stage: 'Stage2', evolvesFrom: 'Zerazap' });
  assert.equal(stage2EvolvesFromBasic(stage2, zeraoraV, [stage1]), true);
  assert.equal(stage2EvolvesFromBasic({ ...stage2, evolvesFromBase: 'zeraora' }, zeraoraV), true);
  assert.equal(stage2EvolvesFromBasic(stage2, printedDuraludonV(), [stage1]), false);
});
