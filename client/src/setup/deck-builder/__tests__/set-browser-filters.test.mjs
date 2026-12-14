import test from 'node:test';
import assert from 'node:assert/strict';

import { createEmptyFilters, setCardText, setHpRange, toggleFilter } from '../core/card-filters.mjs';
import {
  filtersCoverEverySet,
  filtersNeedCardDetails,
  findSetFilterMatches,
  scopeFilterSets,
} from '../core/set-browser-filters.mjs';

// Listing cards (what /sets/{id} gives, via normalizeSetCard) and the full
// records behind them. Fields per TCGdex sv03.5-004/006 and sv03-125 (2026-09-28).
const LISTINGS = {
  'sv03.5': [
    { id: 'sv03.5-004', name: 'Charmander', supertype: 'Pokémon', set: { id: 'sv03.5' } },
    { id: 'sv03.5-006', name: 'Charizard ex', supertype: 'Pokémon', set: { id: 'sv03.5' } },
    { id: 'sv03.5-165', name: 'Rare Candy', supertype: 'Trainer', set: { id: 'sv03.5' } },
  ],
  sv03: [
    { id: 'sv03-125', name: 'Charizard ex', supertype: 'Pokémon', set: { id: 'sv03' } },
  ],
};
const DETAILS = {
  'sv03.5-004': { id: 'sv03.5-004', name: 'Charmander', supertype: 'Pokémon', types: ['Fire'], stage: 'Basic', hp: 70, abilities: [] },
  'sv03.5-006': { id: 'sv03.5-006', name: 'Charizard ex', supertype: 'Pokémon', types: ['Fire'], stage: 'Stage2', suffix: 'ex', hp: 330, abilities: [] },
  // textEntries as normalizeTcgdexCard builds them; text from out/pkmn-trainer-cards.json
  // Rare Candy SVI 191 and out/pkmn-pokemon-cards.json Charizard ex SVP 196.
  'sv03.5-165': {
    id: 'sv03.5-165',
    name: 'Rare Candy',
    supertype: 'Trainer',
    trainerType: 'Item',
    textEntries: [
      {
        name: '',
        effect:
          'Choose 1 of your Basic Pokémon in play. If you have a Stage 2 card in your hand that evolves from that Pokémon, put that card onto the Basic Pokémon to evolve it, skipping the Stage 1. You can’t use this card during your first turn or on a Basic Pokémon that was put into play this turn.',
      },
    ],
  },
  'sv03-125': {
    id: 'sv03-125',
    name: 'Charizard ex',
    supertype: 'Pokémon',
    types: ['Darkness'],
    stage: 'Stage2',
    suffix: 'ex',
    hp: 330,
    abilities: ['Infernal Reign'],
    textEntries: [
      {
        name: 'Burning Darkness',
        effect: 'This attack does 30 more damage for each Prize card your opponent has taken.',
      },
      {
        name: 'Infernal Reign',
        effect:
          'When you play this Pokémon from your hand to evolve 1 of your Pokémon during your turn, you may search your deck for up to 3 Basic {R} Energy cards and attach them to your Pokémon in any way you like. Then, shuffle your deck.',
      },
    ],
  },
};

function fakes({ summaryIds } = {}) {
  const calls = { summaries: [], details: [], sets: [] };
  return {
    calls,
    fetchSummaries: async (params) => {
      calls.summaries.push(params);
      const setId = params['set.id'].replace(/^eq:/, '');
      const ids = summaryIds?.[setId] ?? LISTINGS[setId].map((card) => card.id);
      return ids.map((id) => ({ id }));
    },
    loadSetCards: async (setId) => {
      calls.sets.push(setId);
      return LISTINGS[setId];
    },
    fetchDetail: async (cardId) => {
      calls.details.push(cardId);
      if (!DETAILS[cardId]) throw new Error('404');
      return DETAILS[cardId];
    },
  };
}

const ids = (matches, setId) => [...(matches.get(setId) || [])].sort();

test('card type and expansion filters need no full records', () => {
  let filters = toggleFilter(createEmptyFilters(), 'supertypes', 'Trainer');
  filters = toggleFilter(filters, 'sets', 'sv03');
  filters = toggleFilter(filters, 'inDeck');
  assert.equal(filtersNeedCardDetails(filters), false);
  assert.equal(filtersNeedCardDetails(toggleFilter(createEmptyFilters(), 'hasAbility')), true);
  assert.equal(filtersNeedCardDetails(setHpRange(createEmptyFilters(), 100, 200)), true);
});

test('narrowable filters scan every set; detail-only filters only the opened set', () => {
  const setIds = ['sv03.5', 'sv03'];
  const fire = toggleFilter(createEmptyFilters(), 'energyTypes', 'fire');
  assert.deepEqual(scopeFilterSets({ filters: fire, setIds }), setIds);
  const ability = toggleFilter(createEmptyFilters(), 'hasAbility');
  assert.deepEqual(scopeFilterSets({ filters: ability, setIds, expandedSetId: 'sv03' }), ['sv03']);
  assert.deepEqual(scopeFilterSets({ filters: ability, setIds }), []);
  assert.deepEqual(scopeFilterSets({ filters: ability, setIds, expandedSetId: 'xy1' }), []);
  const trainers = toggleFilter(createEmptyFilters(), 'supertypes', 'Trainer');
  assert.deepEqual(scopeFilterSets({ filters: trainers, setIds }), setIds);
  assert.equal(filtersCoverEverySet(fire), true);
  assert.equal(filtersCoverEverySet(ability), false);
});

test('TCGdex narrows each set exactly, then full records decide', async () => {
  const deps = fakes({ summaryIds: { 'sv03.5': ['sv03.5-004', 'sv03.5-006'], sv03: [] } });
  let filters = toggleFilter(createEmptyFilters(), 'energyTypes', 'fire');
  filters = toggleFilter(filters, 'stages', 'Stage2');
  const result = await findSetFilterMatches({ setIds: ['sv03.5', 'sv03'], filters, ...deps });
  assert.deepEqual(ids(result.matches, 'sv03.5'), ['sv03.5-006']);
  assert.deepEqual(ids(result.matches, 'sv03'), []);
  assert.deepEqual(deps.calls.summaries, [
    { types: 'Fire', stage: 'Stage2', 'set.id': 'eq:sv03.5' },
    { types: 'Fire', stage: 'Stage2', 'set.id': 'eq:sv03' },
  ]);
  assert.deepEqual(deps.calls.details.sort(), ['sv03.5-004', 'sv03.5-006']);
  assert.equal(result.truncated, false);
});

test('a detail-only filter checks the listing of the scanned set', async () => {
  const deps = fakes();
  const filters = toggleFilter(createEmptyFilters(), 'hasAbility');
  const result = await findSetFilterMatches({ setIds: ['sv03'], filters, ...deps });
  assert.deepEqual(ids(result.matches, 'sv03'), ['sv03-125']);
  assert.deepEqual(deps.calls.summaries, []);
});

test('listing-only filters never fetch full records', async () => {
  const deps = fakes();
  const filters = toggleFilter(createEmptyFilters(), 'supertypes', 'Trainer');
  const result = await findSetFilterMatches({ setIds: ['sv03.5', 'sv03'], filters, ...deps });
  assert.deepEqual(ids(result.matches, 'sv03.5'), ['sv03.5-165']);
  assert.deepEqual(ids(result.matches, 'sv03'), []);
  assert.deepEqual(deps.calls.details, []);
});

test('the detail cap is reported, and a failed record just does not match', async () => {
  const deps = fakes({ summaryIds: { 'sv03.5': ['sv03.5-004', 'missing-1', 'sv03.5-006'] } });
  const filters = toggleFilter(createEmptyFilters(), 'energyTypes', 'fire');
  const capped = await findSetFilterMatches({ setIds: ['sv03.5'], filters, ...deps, detailLimit: 2 });
  assert.equal(capped.truncated, true);
  assert.equal(capped.candidateCount, 3);
  assert.equal(capped.checkedCount, 2);
  assert.deepEqual(ids(capped.matches, 'sv03.5'), ['sv03.5-004']);
});

test('picked Expansions narrow the scan to those tab sets', async () => {
  const setIds = ['sv03.5', 'sv03'];
  let filters = toggleFilter(createEmptyFilters(), 'energyTypes', 'fire');
  filters = toggleFilter(filters, 'sets', 'sv03');
  assert.deepEqual(scopeFilterSets({ filters, setIds }), ['sv03']);
  assert.deepEqual(scopeFilterSets({ filters: toggleFilter(createEmptyFilters(), 'sets', 'xy1'), setIds }), []);
  let ability = toggleFilter(createEmptyFilters(), 'hasAbility');
  ability = toggleFilter(ability, 'sets', 'sv03');
  assert.deepEqual(scopeFilterSets({ filters: ability, setIds, expandedSetId: 'sv03.5' }), []);
  assert.deepEqual(scopeFilterSets({ filters: ability, setIds, expandedSetId: 'sv03' }), ['sv03']);

  // The detail cap is spent on the picked set only, never on sets it filters out.
  const deps = fakes();
  const result = await findSetFilterMatches({ setIds, filters, ...deps, detailLimit: 1 });
  assert.deepEqual(deps.calls.summaries, [{ types: 'Fire', 'set.id': 'eq:sv03' }]);
  assert.deepEqual(deps.calls.details, ['sv03-125']);
  assert.equal(result.truncated, false);
  assert.equal(result.matches.has('sv03.5'), false);
});

test('a picked synthetic tab set keeps its cards from other set ids', async () => {
  // The Energy tab (ENERGY_SET_ID) lists TCGdex sve-001 Grass Energy under its real set.
  const listing = [{ id: 'sve-001', name: 'Grass Energy', supertype: 'Energy', set: { id: 'sve' } }];
  const deps = {
    fetchSummaries: async () => assert.fail('listing-only filters need no summaries'),
    loadSetCards: async (setId) => (setId === '__energy__' ? listing : assert.fail(setId)),
    fetchDetail: async () => assert.fail('listing-only filters need no records'),
  };
  let filters = toggleFilter(createEmptyFilters(), 'supertypes', 'Energy');
  filters = toggleFilter(filters, 'sets', '__energy__');
  const result = await findSetFilterMatches({ setIds: ['__energy__', 'sv03'], filters, ...deps });
  assert.deepEqual(ids(result.matches, '__energy__'), ['sve-001']);
});

test('the card-text bar needs full records and, alone, filters only the opened set', async () => {
  const setIds = ['sv03.5', 'sv03'];
  const prize = setCardText(createEmptyFilters(), 'prize card');
  assert.equal(filtersNeedCardDetails(prize), true);
  assert.deepEqual(scopeFilterSets({ filters: prize, setIds }), []);
  assert.deepEqual(scopeFilterSets({ filters: prize, setIds, expandedSetId: 'sv03' }), ['sv03']);

  const deps = fakes();
  const result = await findSetFilterMatches({ setIds: ['sv03'], filters: prize, ...deps });
  assert.deepEqual(ids(result.matches, 'sv03'), ['sv03-125']);
  const ability = setCardText(createEmptyFilters(), 'basic energy shuffle');
  const byAbility = await findSetFilterMatches({ setIds: ['sv03'], filters: ability, ...deps });
  assert.deepEqual(ids(byAbility.matches, 'sv03'), ['sv03-125']);
});

test('with Card type Trainer, TCGdex narrows the card text in every set', async () => {
  const setIds = ['sv03.5', 'sv03'];
  const filters = setCardText(
    toggleFilter(createEmptyFilters(), 'supertypes', 'Trainer'),
    'stage 2 evolve'
  );
  assert.deepEqual(scopeFilterSets({ filters, setIds }), setIds);
  const deps = fakes({ summaryIds: { 'sv03.5': ['sv03.5-165'], sv03: [] } });
  const result = await findSetFilterMatches({ setIds, filters, ...deps });
  assert.deepEqual(ids(result.matches, 'sv03.5'), ['sv03.5-165']);
  assert.deepEqual(deps.calls.summaries[0], {
    category: 'Trainer',
    effect: 'like:evolve',
    'set.id': 'eq:sv03.5',
  });
});

// customhb (client/src/assets/custom-sets/customhb/set.json) has 1156 cards; its Froakie
// customhb-080 ("Collect: Draw a card.") fell past the 300-record cap and never matched.
test('a custom set over the detail cap is checked in full; TCGdex sets keep the cap', async () => {
  const listing = Array.from({ length: 5 }, (_, index) => ({ id: `customhb-00${index}` }));
  const froakie = {
    id: 'customhb-004',
    name: 'Froakie',
    supertype: 'Pokémon',
    textEntries: [
      { name: 'Collect', effect: 'Draw a card.' },
      { name: 'Water Gun', effect: '' },
    ],
  };
  const deps = {
    fetchSummaries: async () => [],
    loadSetCards: async () => listing,
    fetchDetail: async (cardId) =>
      cardId === froakie.id ? froakie : { id: cardId, name: 'Filler', supertype: 'Pokémon' },
  };
  const filters = setCardText(createEmptyFilters(), 'draw a card');

  const capped = await findSetFilterMatches({ setIds: ['customhb'], filters, ...deps, detailLimit: 2 });
  assert.deepEqual(ids(capped.matches, 'customhb'), []);
  assert.equal(capped.truncated, true);

  const custom = await findSetFilterMatches({
    setIds: ['customhb'],
    filters,
    ...deps,
    detailLimit: 2,
    uncappedSet: (setId) => setId === 'customhb',
  });
  assert.deepEqual(ids(custom.matches, 'customhb'), ['customhb-004']);
  assert.equal(custom.truncated, false);
  assert.equal(custom.checkedCount, 5);
});
