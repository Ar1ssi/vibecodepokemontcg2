import test from 'node:test';
import assert from 'node:assert/strict';

import { createEmptyFilters, setCardText, setHpRange, toggleFilter } from '../core/card-filters.mjs';
import {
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

// The browser's loaders: listings per set, one bulk record list per set (design 096), and
// single records for what no bulk list holds.
function fakes({ failRecords = [], records = DETAILS } = {}) {
  const calls = { records: [], details: [], sets: [] };
  return {
    calls,
    loadSetCards: async (setId) => {
      calls.sets.push(setId);
      return LISTINGS[setId] || [];
    },
    loadSetRecords: async (setId) => {
      calls.records.push(setId);
      if (failRecords.includes(setId)) throw new Error('502');
      return Object.values(records).filter((record) => record.id.startsWith(`${setId}-`));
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
  assert.equal(filtersNeedCardDetails(setCardText(createEmptyFilters(), 'prize')), true);
});

test('every set of the tab is scanned, whatever the filter; picked Expansions narrow it', () => {
  const setIds = ['sv03.5', 'sv03'];
  for (const filters of [
    toggleFilter(createEmptyFilters(), 'energyTypes', 'fire'),
    toggleFilter(createEmptyFilters(), 'hasAbility'),
    setCardText(createEmptyFilters(), 'prize card'),
  ]) {
    assert.deepEqual(scopeFilterSets({ filters, setIds }), setIds);
  }
  const picked = toggleFilter(toggleFilter(createEmptyFilters(), 'hasAbility'), 'sets', 'sv03');
  assert.deepEqual(scopeFilterSets({ filters: picked, setIds }), ['sv03']);
  assert.deepEqual(scopeFilterSets({ filters: toggleFilter(createEmptyFilters(), 'sets', 'xy1'), setIds }), []);
});

test('one bulk list per set decides; no card is fetched on its own', async () => {
  const deps = fakes();
  let filters = toggleFilter(createEmptyFilters(), 'energyTypes', 'fire');
  filters = toggleFilter(filters, 'stages', 'Stage2');
  const progress = [];
  const result = await findSetFilterMatches({
    setIds: ['sv03.5', 'sv03'],
    filters,
    ...deps,
    onProgress: (step) => progress.push(step),
  });
  assert.deepEqual(ids(result.matches, 'sv03.5'), ['sv03.5-006']);
  assert.deepEqual(ids(result.matches, 'sv03'), []);
  assert.deepEqual(deps.calls.records.sort(), ['sv03', 'sv03.5']);
  assert.deepEqual(deps.calls.details, []);
  assert.deepEqual(progress.map((step) => [step.done, step.total]), [[1, 2], [2, 2]]);
  assert.deepEqual(
    [result.candidateCount, result.checkedCount, result.truncated, result.uncheckedCount, result.failedSets, result.stale],
    [4, 4, false, 0, [], false]
  );
});

test('a detail-only filter covers every set without one being opened', async () => {
  const deps = fakes();
  const result = await findSetFilterMatches({
    setIds: ['sv03.5', 'sv03'],
    filters: toggleFilter(createEmptyFilters(), 'hasAbility'),
    ...deps,
  });
  assert.deepEqual(ids(result.matches, 'sv03'), ['sv03-125']);
  assert.deepEqual(ids(result.matches, 'sv03.5'), []);
});

test('listing-only filters never fetch full records', async () => {
  const deps = fakes();
  const filters = toggleFilter(createEmptyFilters(), 'supertypes', 'Trainer');
  const result = await findSetFilterMatches({ setIds: ['sv03.5', 'sv03'], filters, ...deps });
  assert.deepEqual(ids(result.matches, 'sv03.5'), ['sv03.5-165']);
  assert.deepEqual(ids(result.matches, 'sv03'), []);
  assert.deepEqual(deps.calls.records, []);
  assert.deepEqual(deps.calls.details, []);
});

test('a set with no cards gets an empty match set and the pass goes on', async () => {
  const deps = fakes();
  const result = await findSetFilterMatches({
    setIds: ['empty1', 'sv03'],
    filters: toggleFilter(createEmptyFilters(), 'hasAbility'),
    ...deps,
  });
  assert.deepEqual(ids(result.matches, 'empty1'), []);
  assert.equal(result.matches.has('empty1'), true);
  assert.deepEqual(ids(result.matches, 'sv03'), ['sv03-125']);
});

test('a Reverse Holo copy matches from its base print, with no request of its own', async () => {
  const listings = { 'sv03.5': [...LISTINGS['sv03.5'], { id: 'sv03.5-006-reverse', name: 'Charizard ex', supertype: 'Pokémon' }] };
  const deps = fakes();
  deps.loadSetCards = async (setId) => listings[setId] || [];
  const filters = toggleFilter(createEmptyFilters(), 'stages', 'Stage2');
  const result = await findSetFilterMatches({ setIds: ['sv03.5'], filters, ...deps });
  assert.deepEqual(ids(result.matches, 'sv03.5'), ['sv03.5-006', 'sv03.5-006-reverse']);
  assert.deepEqual(deps.calls.details, []);
});

test('a failed bulk list falls back to one request per card, and the cap is reported', async () => {
  const filters = toggleFilter(createEmptyFilters(), 'hasAbility');
  const deps = fakes({ failRecords: ['sv03'] });
  const result = await findSetFilterMatches({ setIds: ['sv03.5', 'sv03'], filters, ...deps });
  assert.deepEqual(ids(result.matches, 'sv03'), ['sv03-125']);
  assert.deepEqual(deps.calls.details, ['sv03-125']);
  assert.equal(result.truncated, false);

  const capped = fakes({ failRecords: ['sv03'] });
  const cut = await findSetFilterMatches({ setIds: ['sv03'], filters, ...capped, detailLimit: 0 });
  assert.deepEqual(ids(cut.matches, 'sv03'), []);
  assert.equal(cut.truncated, true);
  assert.deepEqual([cut.candidateCount, cut.checkedCount, cut.uncheckedCount], [1, 0, 1]);
});

// Review finding: a set whose listing failed vanished from the results with no word.
test('a set whose listing fails is reported, not dropped in silence; so is a card whose request fails', async () => {
  const deps = fakes({ failRecords: ['sv03'] });
  const loadSetCards = deps.loadSetCards;
  deps.loadSetCards = async (setId) => (setId === 'sv03.5' ? Promise.reject(new Error('502')) : loadSetCards(setId));
  deps.fetchDetail = async () => {
    throw new Error('404');
  };
  const result = await findSetFilterMatches({
    setIds: ['sv03.5', 'sv03'],
    filters: toggleFilter(createEmptyFilters(), 'hasAbility'),
    ...deps,
  });
  assert.deepEqual(result.failedSets, ['sv03.5']);
  assert.equal(result.matches.has('sv03.5'), true);
  assert.equal(result.uncheckedCount, 1);
  assert.equal(result.truncated, false);
  assert.deepEqual(ids(result.matches, 'sv03'), []);
});

test('a listing card missing from its bulk list is fetched on its own', async () => {
  const records = { ...DETAILS };
  delete records['sv03-125'];
  const deps = fakes({ records });
  const result = await findSetFilterMatches({
    setIds: ['sv03'],
    filters: toggleFilter(createEmptyFilters(), 'hasAbility'),
    ...deps,
  });
  assert.deepEqual(ids(result.matches, 'sv03'), ['sv03-125']);
  assert.deepEqual(deps.calls.details, ['sv03-125']);
});

test('a synthetic tab set has no bulk list: its cards are fetched one by one', async () => {
  // The Energy tab (ENERGY_SET_ID) lists TCGdex sve-001 Grass Energy under its real set.
  const listing = [{ id: 'sve-001', name: 'Grass Energy', supertype: 'Energy', set: { id: 'sve' } }];
  const record = { ...listing[0], energyType: 'Normal' };
  const calls = [];
  const result = await findSetFilterMatches({
    setIds: ['__energy__'],
    filters: toggleFilter(createEmptyFilters(), 'energyKinds', 'Basic'),
    loadSetCards: async () => listing,
    loadSetRecords: async () => assert.fail('a synthetic set has no set-cards list'),
    fetchDetail: async (cardId) => {
      calls.push(cardId);
      return record;
    },
  });
  assert.deepEqual(ids(result.matches, '__energy__'), ['sve-001']);
  assert.deepEqual(calls, ['sve-001']);
});

test('a synthetic tab set resolves its cards from the records the tab\'s other sets loaded', async () => {
  // A synthetic tab listing a card of another tab set (sv03) and one of a set outside the tab.
  const listings = { __energy__: [{ id: 'sv03-125', name: 'Charizard ex' }, { id: 'sve-001', name: 'Grass Energy' }] };
  const deps = fakes();
  const loadSetCards = deps.loadSetCards;
  deps.loadSetCards = async (setId) => listings[setId] || loadSetCards(setId);
  const result = await findSetFilterMatches({
    setIds: ['__energy__', 'sv03'],
    filters: toggleFilter(createEmptyFilters(), 'hasAbility'),
    ...deps,
  });
  assert.deepEqual(ids(result.matches, '__energy__'), ['sv03-125']);
  assert.deepEqual(deps.calls.records, ['sv03']);
  assert.deepEqual(deps.calls.details, ['sve-001']);
});

test('a synthetic tab set bulk-loads a source set it draws 10+ cards from; a few strays go one by one', async () => {
  // Like the Other tab's "1 + 2 dex" set (__other_gen12__): many base1 cards, one stray.
  // Placeholder cards and text: this checks which lists load, not any card's ruling.
  const base1 = Array.from({ length: 12 }, (_, index) => ({
    id: `base1-${index + 1}`,
    name: index === 3 ? 'Sample Target' : 'Sample Filler',
    supertype: 'Pokémon',
    set: { id: 'base1' },
  }));
  const stray = { id: 'lc-100', name: 'Sample Stray', supertype: 'Energy', set: { id: 'lc' } };
  const calls = { records: [], details: [] };
  const result = await findSetFilterMatches({
    setIds: ['__other_gen12__'],
    filters: setCardText(createEmptyFilters(), 'sample marker'),
    loadSetCards: async () => [...base1, stray],
    loadSetRecords: async (setId) => {
      calls.records.push(setId);
      return base1.map((card) =>
        card.name === 'Sample Target'
          ? { ...card, textEntries: [{ name: 'Sample', effect: 'Sample marker text.' }] }
          : { ...card, textEntries: [] }
      );
    },
    fetchDetail: async (cardId) => {
      calls.details.push(cardId);
      return { ...stray, textEntries: [] };
    },
  });
  assert.deepEqual(ids(result.matches, '__other_gen12__'), ['base1-4']);
  assert.deepEqual(calls, { records: ['base1'], details: ['lc-100'] });
});

test('a picked synthetic tab set keeps its cards from other set ids', async () => {
  const listing = [{ id: 'sve-001', name: 'Grass Energy', supertype: 'Energy', set: { id: 'sve' } }];
  const deps = {
    loadSetCards: async (setId) => (setId === '__energy__' ? listing : assert.fail(setId)),
    loadSetRecords: async () => assert.fail('listing-only filters need no records'),
    fetchDetail: async () => assert.fail('listing-only filters need no records'),
  };
  let filters = toggleFilter(createEmptyFilters(), 'supertypes', 'Energy');
  filters = toggleFilter(filters, 'sets', '__energy__');
  const result = await findSetFilterMatches({ setIds: ['__energy__', 'sv03'], filters, ...deps });
  assert.deepEqual(ids(result.matches, '__energy__'), ['sve-001']);
});

test('card text matches attacks, Abilities and Trainers in every set of the tab', async () => {
  const deps = fakes();
  const run = async (text) =>
    findSetFilterMatches({ setIds: ['sv03.5', 'sv03'], filters: setCardText(createEmptyFilters(), text), ...deps });
  const prize = await run('prize card');
  assert.deepEqual([ids(prize.matches, 'sv03.5'), ids(prize.matches, 'sv03')], [[], ['sv03-125']]);
  const ability = await run('basic energy shuffle');
  assert.deepEqual(ids(ability.matches, 'sv03'), ['sv03-125']);
  const trainer = await run('stage 2 evolve');
  assert.deepEqual(ids(trainer.matches, 'sv03.5'), ['sv03.5-165']);
  assert.deepEqual(deps.calls.details, []);
});

test('a newer pass makes an older one stop and report itself stale', async () => {
  let stale = false;
  const deps = fakes();
  const loadSetRecords = deps.loadSetRecords;
  deps.loadSetRecords = async (setId) => {
    stale = true;
    return loadSetRecords(setId);
  };
  const progress = [];
  const result = await findSetFilterMatches({
    setIds: ['sv03.5', 'sv03', 'empty1', 'empty2', 'empty3'],
    filters: toggleFilter(createEmptyFilters(), 'hasAbility'),
    ...deps,
    isStale: () => stale,
    onProgress: (step) => progress.push(step),
  });
  assert.equal(result.stale, true);
  assert.deepEqual(progress, []);
  assert.ok(deps.calls.records.length <= 4, 'sets after the stale point never load');
});

// customhb (client/src/assets/custom-sets/customhb/set.json) has 1156 cards; its Froakie
// customhb-080 ("Collect: Draw a card.") fell past the old 300-record cap and never matched.
const FROAKIE = {
  id: 'customhb-080',
  name: 'Froakie',
  supertype: 'Pokémon',
  textEntries: [
    { name: 'Collect', effect: 'Draw a card.' },
    { name: 'Water Gun', effect: '' },
  ],
};

test('a custom set comes from its one bulk list: Froakie matches "draw a card"', async () => {
  const listing = Array.from({ length: 400 }, (_, index) => ({ id: `customhb-${index + 1}`, name: 'Filler' }));
  listing[79] = { id: 'customhb-080', name: 'Froakie' };
  const records = listing.map((card) => (card.id === FROAKIE.id ? FROAKIE : { ...card, supertype: 'Pokémon' }));
  const result = await findSetFilterMatches({
    setIds: ['customhb'],
    filters: setCardText(createEmptyFilters(), 'draw a card'),
    loadSetCards: async () => listing,
    loadSetRecords: async () => records,
    fetchDetail: async () => assert.fail('the bulk list holds every card'),
  });
  assert.deepEqual(ids(result.matches, 'customhb'), ['customhb-080']);
  assert.equal(result.checkedCount, 400);
});

test('when a custom set\'s bulk list fails, its cards are fetched past the cap; TCGdex sets keep it', async () => {
  const listing = Array.from({ length: 5 }, (_, index) => ({ id: `customhb-00${index}` }));
  const froakie = { ...FROAKIE, id: 'customhb-004' };
  const deps = {
    loadSetCards: async () => listing,
    loadSetRecords: async () => {
      throw new Error('502');
    },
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
