// The homebrew VMAX stage (VMAXHB): customhb VMAX cards (custom.layout "vmax", exported as Stage1) play as their own
// top stage, so a VMAX evolved onto a Stage 2 is the Pokémon in play, not the Stage 2 beneath it.
// Cards: customhb set.json — Charizard VMAX (customhb-989), Blastoise VMAX (customhb-1096), Venusaur VMAX
// (customhb-1093), each "evolves from <Name> V"; the Stage 2 lines are Charizard, Blastoise, Venusaur.
import test from 'node:test';
import assert from 'node:assert/strict';
import { validateLegality } from '../reduce.mjs';
import { createCard, isBasicPokemon } from '../cards.mjs';
import { topPokemonCard, evolvedView } from '../rules/evolved-pokemon.mjs';
import { isVmaxCard } from '../rules/card-classify.mjs';
import { MEGAHB, TERAHB, VMAXHB, canPlayPokemonFromHand, isNextStage, normalizeStage } from '../rules/evolution.mjs';
import { validateCustomSet } from '../../custom-sets/custom-set-schema.mjs';
import { sampleSet } from '../../custom-sets/__tests__/fixtures.mjs';
import { tierFor } from '../../../client/src/setup/netcode/mat-fx/moves/move-select.mjs';
import { signatureEntryKind } from '../../../client/src/setup/netcode/mat-fx/entry-kind.mjs';
import { orderAttachedForCarousel } from '../../../client/src/setup/image-logic/carousel-order.mjs';

const vmax = (extra = {}) => ({
  name: 'Charizard VMAX',
  id: 'customhb-989',
  stage: VMAXHB,
  evolvesFrom: 'Charizard V',
  category: 'Pokemon',
  hp: 330,
  ...extra,
});

test('VMAXHB is its own stage, placed like MEGAHB and TERAHB', () => {
  assert.equal(normalizeStage('VMAXHB'), VMAXHB);
  for (const stage of ['Basic', 'Stage 1', 'Stage 2']) assert.equal(isNextStage(stage, VMAXHB), true, stage);
  assert.equal(isNextStage(VMAXHB, VMAXHB), false);
  assert.equal(isNextStage(MEGAHB, VMAXHB), false);
  assert.equal(isNextStage(TERAHB, VMAXHB), false);
});

test('a VMAXHB is not a Basic: never played from hand', async () => {
  assert.equal(isBasicPokemon({ ...vmax(), supertype: 'Pokémon' }), false);
  assert.equal((await canPlayPokemonFromHand(vmax())).allowed, false);
});

test('a VMAXHB is a VMAX whatever its name', () => {
  assert.equal(isVmaxCard({ name: 'Charizard', stage: VMAXHB }), true);
  assert.equal(isVmaxCard({ name: 'Charizard', stage: 'Stage 2' }), false);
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

test('server legality: a VMAXHB evolves onto Basic, V, Stage 1 and Stage 2 of its name, not another name', () => {
  for (const [name, stage] of [['Charizard', 'Basic'], ['Charizard V', 'Basic'], ['Charizard', 'Stage 1'], ['Charizard', 'Stage 2']]) {
    assert.equal(evolveState({ name, stage, id: 'swsh3-020' }, vmax()).allowed, true, `${stage} ${name}`);
  }
  assert.equal(evolveState({ name: 'Blastoise', stage: 'Stage 2', id: 'base1-2' }, vmax()).allowed, false);
});

const stage2Stack = () => {
  const root = { instanceId: 1, name: 'Charmander', stage: 'Basic', supertype: 'Pokémon', hp: 70 };
  return {
    root,
    cards: [
      root,
      { instanceId: 2, name: 'Charmeleon', stage: 'Stage 1', supertype: 'Pokémon', attachedTo: 1, hp: 90 },
      { instanceId: 3, name: 'Charizard', stage: 'Stage 2', supertype: 'Pokémon', attachedTo: 1, hp: 150 },
      { instanceId: 4, ...vmax({ supertype: 'Pokémon', attachedTo: 1 }) },
    ],
  };
};

test('stack top: a VMAXHB on a Stage 2 is the Pokémon in play, and its stats are the ones read', () => {
  const { root, cards } = stage2Stack();
  assert.equal(topPokemonCard(cards, root).name, 'Charizard VMAX');
  const view = evolvedView(cards, root);
  assert.equal(view.name, 'Charizard VMAX');
  assert.equal(view.hp, 330);
});

test('stack top: the old Stage 1 coding lost to the Stage 2 (control)', () => {
  const { root, cards } = stage2Stack();
  cards[3] = { ...cards[3], stage: 'Stage1' };
  assert.equal(topPokemonCard(cards, root).name, 'Charizard');
});

test('move FX tier, entry kind and carousel order treat VMAXHB as the top stage', () => {
  assert.equal(tierFor({ name: 'Charizard', stage: 'VMAXHB' }), 3);
  assert.equal(signatureEntryKind({ name: 'Charizard', supertype: 'Pokémon', stage: 'VMAXHB' }), 'gmax');
  const order = orderAttachedForCarousel([
    { name: 'Charizard VMAX', stage: 'VMAXHB', supertype: 'Pokémon' },
    { name: 'Charizard', stage: 'Stage 2', supertype: 'Pokémon' },
  ]);
  assert.deepEqual(order.map((card) => card.name), ['Charizard', 'Charizard VMAX']);
});

test('custom sets: a "vmax" layout card loads as VMAXHB whatever the export wrote', () => {
  const set = sampleSet();
  set.cards[0] = {
    ...set.cards[0],
    name: 'Charizard VMAX',
    stage: 'Stage1',
    evolveFrom: 'Charizard V',
    custom: { layout: 'vmax' },
  };
  const result = validateCustomSet(set, { setDirName: 'customhbw' });
  assert.equal(result.ok, true, result.errors.join('; '));
  assert.equal(result.set.cards[0].stage, VMAXHB);
  assert.equal(result.set.cards[1].category, 'Trainer');
  assert.equal(set.cards[0].stage, 'Stage1');
  assert.equal(validateCustomSet(sampleSet({ cards: [{ ...set.cards[0], stage: 'VMAXHB' }] })).ok, true);
});
