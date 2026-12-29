// The homebrew VSTAR stage (VSTARHB), coded like VMAXHB: a customhb VSTAR (custom.layout "vstar") is an
// ex-sized Pokémon with 2 Prizes that goes onto any Pokémon of its species and is the stack's top card.
// Printed VSTARs (swsh9-018 Charizard VSTAR style, stage "VSTAR") keep the Pokémon V rule.
import test from 'node:test';
import assert from 'node:assert/strict';
import { validateLegality } from '../reduce.mjs';
import { createCard, isBasicPokemon } from '../cards.mjs';
import { topPokemonCard, evolvedView } from '../pokemon-in-play.mjs';
import { isExCard, isVstarCard, prizesForKO } from '../rules/card-classify.mjs';
import { VMAXHB, VSTARHB, canPlayPokemonFromHand, isNextStage, normalizeStage } from '../rules/evolution.mjs';
import { validateCustomSet } from '../../custom-sets/custom-set-schema.mjs';
import { sampleSet } from '../../custom-sets/__tests__/fixtures.mjs';
import { tierFor } from '../../../client/src/setup/netcode/mat-fx/moves/move-select.mjs';
import { orderAttachedForCarousel } from '../../../client/src/setup/image-logic/carousel-order.mjs';

const vstar = (extra = {}) => ({
  name: 'Arceus VSTAR',
  id: 'customhb-9100',
  stage: VSTARHB,
  evolvesFrom: 'Arceus V',
  category: 'Pokemon',
  hp: 280,
  ...extra,
});
const printedVstar = (extra = {}) => ({
  name: 'Arceus VSTAR',
  id: 'swsh9-123',
  stage: 'VSTAR',
  evolvesFrom: 'Arceus V',
  category: 'Pokemon',
  hp: 280,
  ...extra,
});

test('VSTARHB is its own stage, placed like VMAXHB', () => {
  assert.equal(normalizeStage('VSTARHB'), VSTARHB);
  for (const stage of ['Basic', 'Stage 1', 'Stage 2']) assert.equal(isNextStage(stage, VSTARHB), true, stage);
  assert.equal(isNextStage(VSTARHB, VSTARHB), false);
  assert.equal(isNextStage(VMAXHB, VSTARHB), false);
});

test('a VSTARHB is not a Basic: never played from hand', async () => {
  assert.equal(isBasicPokemon({ ...vstar(), supertype: 'Pokémon' }), false);
  assert.equal((await canPlayPokemonFromHand(vstar())).allowed, false);
});

test('a homebrew VSTAR is an ex that takes 2 Prizes; a printed VSTAR is no ex', () => {
  assert.equal(isVstarCard({ name: 'Arceus', stage: VSTARHB }), true);
  assert.equal(isExCard(vstar()), true);
  assert.equal(prizesForKO(vstar()), 2);
  assert.equal(isExCard(printedVstar()), false);
  assert.equal(prizesForKO(printedVstar()), 2);
});

function evolveState(base, evo) {
  const zones = () => ({ active: [], bench: [], hand: [], deck: [], discard: [], prizes: [], lostZone: [] });
  const state = {
    rulesEnabled: true,
    stateVersion: 1,
    turn: { number: 3, player: 'p1', phase: 'turn' },
    commandLog: [],
    stadium: null,
    players: {
      p1: { playerId: 'p1', zones: zones(), flags: { evolved: {} } },
      p2: { playerId: 'p2', zones: zones(), flags: {} },
    },
  };
  state.players.p1.zones.bench.push(createCard({ instanceId: 501, supertype: 'Pokémon', enteredPlayTurn: 1, ...base }));
  state.players.p1.zones.hand.push(createCard({ instanceId: 502, supertype: 'Pokémon', ...evo }));
  return validateLegality(state, { type: 'attachCard', payload: { instanceId: 502, targetInstanceId: 501 }, playerId: 'p1' });
}

test('server legality: a VSTARHB evolves onto Basic, V, Stage 1 and Stage 2 of its name, not another name', () => {
  for (const [name, stage] of [['Arceus', 'Basic'], ['Arceus V', 'Basic'], ['Arceus', 'Stage 1'], ['Arceus', 'Stage 2']]) {
    assert.equal(evolveState({ name, stage, id: 'swsh9-122' }, vstar()).allowed, true, `${stage} ${name}`);
  }
  assert.equal(evolveState({ name: 'Dialga', stage: 'Stage 2', id: 'swsh9-100' }, vstar()).allowed, false);
});

// Hyphenated printed names, from out/pkmn-*-cards.json: "Aerodactyl-EX", "Aerodactyl-GX".
test('server legality: a VSTARHB evolves onto the -EX and -GX cards of its name only', () => {
  const evo = vstar({ name: 'Aerodactyl VSTAR', evolvesFrom: 'Aerodactyl V' });
  for (const name of ['Aerodactyl-EX', 'Aerodactyl-GX']) {
    assert.equal(evolveState({ name, stage: 'Basic', id: 'xy1-1' }, evo).allowed, true, name);
  }
  for (const name of ['Dialga-EX', 'Dialga-GX']) {
    assert.equal(evolveState({ name, stage: 'Basic', id: 'xy1-2' }, evo).allowed, false, name);
  }
});

test('server legality: a printed VSTAR still needs a Basic Pokémon V (control)', () => {
  assert.equal(evolveState({ name: 'Arceus V', stage: 'Basic', id: 'swsh9-122', subtypes: ['Basic', 'V'] }, printedVstar()).allowed, true);
  assert.equal(evolveState({ name: 'Arceus', stage: 'Stage 2', id: 'swsh9-100' }, printedVstar()).allowed, false);
});

test('stack top: a VSTARHB on a Stage 2 is the Pokémon in play', () => {
  const root = { instanceId: 1, name: 'Charmander', stage: 'Basic', supertype: 'Pokémon', hp: 70 };
  const cards = [
    root,
    { instanceId: 2, name: 'Charmeleon', stage: 'Stage 1', supertype: 'Pokémon', attachedTo: 1, hp: 90 },
    { instanceId: 3, name: 'Charizard', stage: 'Stage 2', supertype: 'Pokémon', attachedTo: 1, hp: 150 },
    { instanceId: 4, ...vstar({ name: 'Charizard VSTAR', supertype: 'Pokémon', attachedTo: 1, hp: 330 }) },
  ];
  assert.equal(topPokemonCard(cards, root).name, 'Charizard VSTAR');
  assert.equal(evolvedView(cards, root).hp, 330);
  assert.equal(tierFor({ name: 'Charizard', stage: 'VSTARHB' }), 3);
  const order = orderAttachedForCarousel([
    { name: 'Charizard VSTAR', stage: 'VSTARHB', supertype: 'Pokémon' },
    { name: 'Charizard', stage: 'Stage 2', supertype: 'Pokémon' },
  ]);
  assert.deepEqual(order.map((card) => card.name), ['Charizard', 'Charizard VSTAR']);
});

test('custom sets: a "vstar" layout card loads as VSTARHB whatever the export wrote', () => {
  const set = sampleSet();
  set.cards[0] = {
    ...set.cards[0],
    name: 'Arceus VSTAR',
    stage: 'Stage1',
    evolveFrom: 'Arceus V',
    custom: { layout: 'vstar' },
  };
  const result = validateCustomSet(set, { setDirName: 'customhbw' });
  assert.equal(result.ok, true, result.errors.join('; '));
  assert.equal(result.set.cards[0].stage, VSTARHB);
  assert.equal(set.cards[0].stage, 'Stage1');
  assert.equal(validateCustomSet(sampleSet({ cards: [{ ...set.cards[0], stage: 'VSTARHB' }] })).ok, true);
});
