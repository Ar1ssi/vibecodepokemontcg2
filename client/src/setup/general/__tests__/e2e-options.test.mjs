// Design 004 slice 2 acceptance: legal-move enumeration for the playtest bot.
//
// Every stub card carries hp + weakness + non-placeholder attack text so
// ensureCardData() (called inside canEvolve/canPlayPokemonFromHand) short-circuits
// and no test ever reaches the network.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { enumerateOptions } from '../e2e-options.mjs';
import { rulesState } from '../../../../../shared/engine/rules/rules-state.mjs';

function pokemon(name, extra = {}) {
  return {
    name,
    type: 'Pokémon',
    supertype: 'Pokémon',
    stage: 'Basic',
    hp: 60,
    weakness: null,
    attacks: [
      { name: 'Tackle', cost: ['Water', 'Colorless'], damage: '20', text: 'Deals damage.' },
    ],
    retreatCost: 1,
    ...extra,
  };
}

function energy(name = 'Water Energy', type = 'Water') {
  return {
    name,
    type: 'Energy',
    supertype: 'Energy',
    subtypes: ['Basic'],
    types: [type],
    hp: null,
    weakness: null,
  };
}

function resetRules({ turnNumber = 3 } = {}) {
  rulesState.enabled = true;
  rulesState.phase = 'main';
  rulesState.turnPlayer = 'self';
  rulesState.turnNumber = turnNumber;
  rulesState.stadium = null;
  rulesState.pendingEffects = { self: [], opp: [] };
  rulesState.playerTurnCount = { self: 2, opp: 2 };
  for (const player of ['self', 'opp']) {
    rulesState.flags[player] = {
      energyAttached: false,
      attackerAttacked: false,
      retreatedThisTurn: false,
      evolved: {},
      supporterPlayed: false,
      lastSupporterName: '',
      abilitiesUsed: {},
      turnAttackBonus: null,
    };
  }
}

const kinds = (options) => options.map((o) => o.kind);

test('e2e options: pass is always present outside setup, and absent during it', async () => {
  resetRules();
  const options = await enumerateOptions({ user: 'self', active: pokemon('Squirtle') });
  assert.ok(kinds(options).includes('pass'));

  rulesState.phase = 'setup';
  assert.deepEqual(await enumerateOptions({ user: 'self', active: pokemon('Squirtle') }), []);

  rulesState.phase = 'ended';
  assert.deepEqual(await enumerateOptions({ user: 'self', active: pokemon('Squirtle') }), []);

  rulesState.phase = 'main';
  rulesState.turnPlayer = 'opp';
  assert.deepEqual(await enumerateOptions({ user: 'self', active: pokemon('Squirtle') }), []);
});

test('e2e options: no attack option when the attached energy is short', async () => {
  resetRules();
  const active = pokemon('Squirtle');

  const short = await enumerateOptions({
    user: 'self',
    active,
    attachedCardsOf: () => [energy()],
  });
  assert.equal(
    short.filter((o) => o.kind === 'attack').length,
    0,
    'one Water pays only half of {Water}{Colorless}'
  );

  const paid = await enumerateOptions({
    user: 'self',
    active,
    attachedCardsOf: () => [energy(), energy('Fire Energy', 'Fire')],
  });
  assert.deepEqual(
    paid.filter((o) => o.kind === 'attack'),
    [{ kind: 'attack', attackIndex: 0 }]
  );
});

test('e2e options: no attack option after this turn already attacked', async () => {
  resetRules();
  rulesState.flags.self.attackerAttacked = true;
  const options = await enumerateOptions({
    user: 'self',
    active: pokemon('Squirtle'),
    attachedCardsOf: () => [energy(), energy()],
  });
  assert.equal(kinds(options).includes('attack'), false);
});

test('e2e options: no attach option once the turn energy is used', async () => {
  resetRules();
  const board = { user: 'self', active: pokemon('Squirtle'), hand: [energy()] };

  const before = await enumerateOptions(board);
  assert.deepEqual(
    before.filter((o) => o.kind === 'attach'),
    [
      {
        kind: 'attach',
        handIndex: 0,
        targetZone: 'active',
        targetIndex: 0,
        instanceId: null,
        targetInstanceId: null,
      },
    ]
  );

  rulesState.flags.self.energyAttached = true;
  const after = await enumerateOptions(board);
  assert.equal(kinds(after).includes('attach'), false);
});

test('e2e options: no evolve onto a Pokémon played this turn', async () => {
  resetRules();
  const wartortle = pokemon('Wartortle', { stage: 'Stage 1', evolvesFrom: 'Squirtle' });

  const settled = pokemon('Squirtle', { enteredPlayTurn: rulesState.turnNumber - 1 });
  const canEvolveNow = await enumerateOptions({
    user: 'self',
    active: settled,
    hand: [wartortle],
  });
  assert.deepEqual(
    canEvolveNow.filter((o) => o.kind === 'evolve'),
    [
      {
        kind: 'evolve',
        handIndex: 0,
        targetZone: 'active',
        targetIndex: 0,
        instanceId: null,
        targetInstanceId: null,
      },
    ]
  );

  const justPlayed = pokemon('Squirtle', { enteredPlayTurn: rulesState.turnNumber });
  const blocked = await enumerateOptions({
    user: 'self',
    active: justPlayed,
    hand: [wartortle],
  });
  assert.equal(kinds(blocked).includes('evolve'), false);
});

test('e2e options: no evolve on the first turn, and none off the evolution line', async () => {
  resetRules({ turnNumber: 1 });
  rulesState.playerTurnCount = { self: 1, opp: 0 };
  const firstTurn = await enumerateOptions({
    user: 'self',
    active: pokemon('Squirtle'),
    hand: [pokemon('Wartortle', { stage: 'Stage 1', evolvesFrom: 'Squirtle' })],
  });
  assert.equal(kinds(firstTurn).includes('evolve'), false);

  resetRules();
  const wrongLine = await enumerateOptions({
    user: 'self',
    active: pokemon('Squirtle', { enteredPlayTurn: 1 }),
    hand: [pokemon('Ivysaur', { stage: 'Stage 1', evolvesFrom: 'Bulbasaur' })],
  });
  assert.equal(kinds(wrongLine).includes('evolve'), false);
});

test('e2e options: a Basic goes Active when the Active slot is empty, else to the bench', async () => {
  resetRules();
  const hand = [pokemon('Squirtle')];

  const empty = await enumerateOptions({ user: 'self', active: null, hand });
  assert.deepEqual(
    empty.filter((o) => o.kind === 'playBasic'),
    [{ kind: 'playBasic', handIndex: 0, targetZone: 'active', instanceId: null }]
  );

  const benched = await enumerateOptions({ user: 'self', active: pokemon('Psyduck'), hand });
  assert.deepEqual(
    benched.filter((o) => o.kind === 'playBasic'),
    [{ kind: 'playBasic', handIndex: 0, targetZone: 'bench', instanceId: null }]
  );

  const full = await enumerateOptions({
    user: 'self',
    active: pokemon('Psyduck'),
    bench: Array.from({ length: 5 }, (_, i) => pokemon(`Bench${i}`)),
    hand,
  });
  assert.equal(kinds(full).includes('playBasic'), false);
});

test('e2e options: Stage 1 cards are never offered as a bench play', async () => {
  resetRules();
  const options = await enumerateOptions({
    user: 'self',
    active: pokemon('Psyduck'),
    hand: [pokemon('Wartortle', { stage: 'Stage 1', evolvesFrom: 'Squirtle' })],
  });
  assert.equal(kinds(options).includes('playBasic'), false);
});

test('e2e options: one Supporter per turn; Items stay available', async () => {
  resetRules();
  const supporter = { name: 'Professor', type: 'Supporter', supertype: 'Trainer' };
  const item = { name: 'Poké Ball', type: 'Item', supertype: 'Trainer' };
  const board = { user: 'self', active: pokemon('Squirtle'), hand: [supporter, item] };

  const before = await enumerateOptions(board);
  assert.deepEqual(
    before.filter((o) => o.kind === 'playTrainer'),
    [
      { kind: 'playTrainer', handIndex: 0, instanceId: null },
      { kind: 'playTrainer', handIndex: 1, instanceId: null },
    ]
  );

  rulesState.flags.self.supporterPlayed = true;
  const after = await enumerateOptions(board);
  assert.deepEqual(
    after.filter((o) => o.kind === 'playTrainer'),
    [{ kind: 'playTrainer', handIndex: 1, instanceId: null }]
  );
});

test('e2e options: retreat needs a bench and enough energy, and is blocked after attacking', async () => {
  resetRules();
  const active = pokemon('Squirtle'); // retreatCost 1
  const bench = [pokemon('Psyduck')];

  const noBench = await enumerateOptions({
    user: 'self',
    active,
    attachedCardsOf: () => [energy()],
  });
  assert.equal(kinds(noBench).includes('retreat'), false);

  const noEnergy = await enumerateOptions({ user: 'self', active, bench });
  assert.equal(kinds(noEnergy).includes('retreat'), false);

  const ok = await enumerateOptions({
    user: 'self',
    active,
    bench,
    attachedCardsOf: () => [energy()],
  });
  assert.deepEqual(
    ok.filter((o) => o.kind === 'retreat'),
    [{ kind: 'retreat', benchIndex: 0 }]
  );

  rulesState.flags.self.attackerAttacked = true;
  const afterAttack = await enumerateOptions({
    user: 'self',
    active,
    bench,
    attachedCardsOf: () => [energy()],
  });
  assert.equal(kinds(afterAttack).includes('retreat'), false);
});

test('e2e options: every option is plain JSON, as the page boundary requires', async () => {
  resetRules();
  const options = await enumerateOptions({
    user: 'self',
    active: pokemon('Squirtle', { enteredPlayTurn: 1 }),
    bench: [pokemon('Psyduck')],
    hand: [energy(), pokemon('Magikarp'), pokemon('Wartortle', { stage: 'Stage 1', evolvesFrom: 'Squirtle' })],
    attachedCardsOf: () => [energy(), energy()],
  });
  assert.deepEqual(JSON.parse(JSON.stringify(options)), options);
  assert.ok(options.length > 1);
});

// Under server authority the option's index addresses the SERVER view array, while
// moveCardBundle's legacy fallback indexes the local DOM zone array — so an index alone
// cannot address a card. Options therefore carry the server's instanceId when the cards
// they were built from have one, which act() forwards as the authoritative dispatch's
// { moving, target } bundle.
test('e2e options: carry the server instanceId when the cards have one', async () => {
  rulesState.enabled = true;
  rulesState.turnPlayer = 'self';
  rulesState.turnNumber = 3;
  rulesState.flags = { self: {}, opp: {} };

  const basic = { ...pokemon('Charmander'), instanceId: 77 };
  const activeCard = { ...pokemon('Squirtle'), instanceId: 12 };
  const energy = { name: 'Water Energy', type: 'Energy', supertype: 'Energy', instanceId: 99 };

  const benchPlay = (
    await enumerateOptions({ user: 'self', hand: [basic], active: activeCard, bench: [] })
  ).find((o) => o.kind === 'playBasic');
  assert.equal(benchPlay.instanceId, 77);

  const attach = (
    await enumerateOptions({ user: 'self', hand: [energy], active: activeCard, bench: [] })
  ).find((o) => o.kind === 'attach');
  assert.equal(attach.instanceId, 99);
  assert.equal(attach.targetInstanceId, 12);
});

test('e2e options: card-printed play conditions the server enforces are not offered', async () => {
  resetRules();
  rulesState.turnNumber = 2;
  const rareCandy = {
    name: 'Rare Candy',
    type: 'Trainer',
    trainerType: 'Item',
    effect: "Choose 1 of your Basic Pokémon in play. You can't use this card during your first turn.",
  };
  const stadium = { name: 'Battle Cage', type: 'Trainer', trainerType: 'Stadium' };
  const board = {
    user: 'self',
    active: pokemon('Squirtle'),
    hand: [rareCandy, stadium],
    prizeCounts: { self: 6, opponent: 6 },
    stadiumName: 'Battle Cage',
  };

  assert.equal(kinds(await enumerateOptions(board)).includes('playTrainer'), false);

  rulesState.turnNumber = 3;
  const later = await enumerateOptions({ ...board, stadiumName: null });
  assert.equal(later.filter((o) => o.kind === 'playTrainer').length, 2);
});

test('e2e options: a no-effect Trainer is not offered (design 075 slice 14; Professor Juniper corpus BLW 101, compendium 924)', async () => {
  resetRules();
  rulesState.turnNumber = 3;
  const juniper = {
    name: 'Professor Juniper',
    type: 'Trainer',
    trainerType: 'Supporter',
    effect: 'Discard your hand and draw 7 cards.',
  };
  const board = {
    user: 'self',
    active: pokemon('Squirtle'),
    hand: [juniper],
    prizeCounts: { self: 6, opponent: 6 },
    discard: [],
  };
  assert.equal(kinds(await enumerateOptions({ ...board, deckCount: 0 })).includes('playTrainer'), false);
  assert.equal(kinds(await enumerateOptions({ ...board, deckCount: 20 })).includes('playTrainer'), true);
  // An unknown deck count never refuses.
  assert.equal(kinds(await enumerateOptions(board)).includes('playTrainer'), true);
});

test('e2e options: a second Stadium is not offered once one was played this turn', async () => {
  resetRules();
  rulesState.turnNumber = 3;
  const stadium = { name: 'Battle Cage', type: 'Trainer', trainerType: 'Stadium' };
  const board = {
    user: 'self',
    active: pokemon('Squirtle'),
    hand: [stadium],
    prizeCounts: { self: 6, opponent: 6 },
    stadiumName: null,
  };
  assert.equal(kinds(await enumerateOptions(board)).includes('playTrainer'), true);

  rulesState.flags.self.stadiumPlayed = true;
  assert.equal(kinds(await enumerateOptions(board)).includes('playTrainer'), false);

  // Authoritative netcode: the server's flag name is `stadiumPlayedThisTurn`
  // (apply-view.js merges view.you.flags), not the client's `stadiumPlayed`.
  resetRules();
  rulesState.turnNumber = 3;
  rulesState.flags.self.stadiumPlayedThisTurn = true;
  assert.equal(kinds(await enumerateOptions(board)).includes('playTrainer'), false);
});

test('e2e options: Rare Candy is offered only when a Stage 2 in hand evolves from a Basic in play', async () => {
  resetRules();
  rulesState.turnNumber = 3;
  const rareCandy = {
    name: 'Rare Candy',
    type: 'Trainer',
    trainerType: 'Item',
    effect: 'Choose 1 of your Basic Pokémon in play. If you have a Stage 2 card in your hand that evolves from that Pokémon, put that card onto the Basic Pokémon to evolve it, skipping the Stage 1.',
  };
  const gengar = { ...pokemon('Mega Gengar ex'), stage: 'Stage 2', evolvesFrom: 'Haunter' };
  const haunter = { ...pokemon('Haunter'), stage: 'Stage 1', evolvesFrom: 'Gastly' };
  const board = {
    user: 'self',
    active: pokemon('Darkrai'),
    hand: [rareCandy, gengar],
    prizeCounts: { self: 6, opponent: 6 },
    deckList: [haunter],
  };
  const offered = (options) => options.some((o) => o.kind === 'playTrainer');

  assert.equal(offered(await enumerateOptions(board)), false);
  assert.equal(offered(await enumerateOptions({ ...board, active: pokemon('Gastly') })), true);
});

// Design 094 (Distortion World): on a swapped side `active` is the reserve (its one Benched Pokémon)
// and `bench` holds the fighters (its Active Pokémon). Attacks and retreats come from the server's
// per-Pokémon verdicts, each naming its Pokémon; a Basic only goes to an empty Active Spot.
const SWAPPED_VERDICTS = {
  activeId: 10,
  attacks: [{ allowed: false, reason: "A Benched Pokémon can't attack." }],
  retreat: { allowed: false, reason: "A Benched Pokémon can't retreat.", cost: 1 },
  pokemon: {
    11: { attacks: [{ allowed: true, energy: true }], retreat: { allowed: true, cost: 0 } },
    12: { attacks: [{ allowed: false, reason: 'Not enough energy attached.', energy: false }], retreat: { allowed: false, reason: 'Not enough energy to retreat (costs 1)', cost: 1 } },
  },
};
const swappedBoard = () => ({
  user: 'self',
  active: pokemon('Reserve', { instanceId: 10 }),
  bench: [pokemon('Fighter A', { instanceId: 11 }), pokemon('Fighter B', { instanceId: 12 })],
  hand: [pokemon('Squirtle', { instanceId: 40 })],
  zoneSwapped: true,
  verdicts: SWAPPED_VERDICTS,
});

test('e2e options (094): a swapped side attacks and retreats per fighter, naming it', async () => {
  resetRules();
  const options = await enumerateOptions(swappedBoard());
  assert.deepEqual(
    options.filter((o) => o.kind === 'attack'),
    [{ kind: 'attack', attackIndex: 0, attackerInstanceId: 11 }]
  );
  assert.deepEqual(
    options.filter((o) => o.kind === 'retreat'),
    [{ kind: 'retreat', ownActiveId: 11, benchInstanceId: 10 }]
  );
  assert.equal(kinds(options).at(-1), 'pass');
});

test('e2e options (094): the reserve attacks only with an attack the server allows from the Bench (R15)', async () => {
  resetRules();
  const verdicts = { ...SWAPPED_VERDICTS, attacks: [{ allowed: false }, { allowed: true, energy: true }] };
  const options = await enumerateOptions({ ...swappedBoard(), verdicts });
  assert.deepEqual(
    options.filter((o) => o.kind === 'attack').map((o) => [o.attackerInstanceId, o.attackIndex]),
    [[11, 0], [10, 1]]
  );
});

test('e2e options (094): a Basic goes only to an empty Active Spot, never onto the fighters’ row', async () => {
  resetRules();
  const withReserve = await enumerateOptions(swappedBoard());
  assert.equal(kinds(withReserve).includes('playBasic'), false);
  const emptySpot = await enumerateOptions({ ...swappedBoard(), active: null, verdicts: { pokemon: SWAPPED_VERDICTS.pokemon } });
  assert.deepEqual(
    emptySpot.filter((o) => o.kind === 'playBasic'),
    [{ kind: 'playBasic', handIndex: 0, targetZone: 'active', instanceId: 40 }]
  );
  assert.deepEqual(
    emptySpot.filter((o) => o.kind === 'retreat'),
    [{ kind: 'retreat', ownActiveId: 11 }],
    'no reserve: the retreat names only the fighter'
  );
});

test('e2e options (094): with no server verdicts a swapped side offers no attack or retreat, and never attacks unnamed', async () => {
  resetRules();
  const options = await enumerateOptions({ ...swappedBoard(), verdicts: null });
  assert.equal(kinds(options).includes('attack'), false);
  assert.equal(kinds(options).includes('retreat'), false);
  assert.ok(kinds(options).includes('pass'));
});
