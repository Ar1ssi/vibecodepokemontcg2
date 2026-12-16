// Slice 1 — stage vocabulary (design 075). VMAX, VSTAR, BREAK and LV.X are
// Evolution Pokémon with their own stage ranks, evolvable from the right base
// and never playable from hand as Basics.
// Rulings: https://compendium.pokegym.net/ruling/798/ (VMAX from V), 795,
// 1168 (BREAK), 773 (LV.X), 1798 (Unown V is not a Pokémon V).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGameState } from '../state.mjs';
import { createCard, isBasicPokemon } from '../cards.mjs';
import { applyCommand } from '../reduce.mjs';
import {
  normalizeStage,
  STAGE_RANK,
  evolutionStepBlockReason,
} from '../rules/evolution.mjs';
import { topPokemonCard } from '../pokemon-in-play.mjs';
import { matchesSearch } from '../rules/search-match.mjs';

function game() {
  const state = createGameState({
    players: { p1: { username: 'Ash' }, p2: { username: 'Gary' } },
    rulesEnabled: true,
  });
  state.turn = { player: 'p1', number: 3, phase: 'main' };
  state.players.p1.zones.deck.push(createCard({ instanceId: 900, name: 'Deck Card' }));
  state.players.p2.zones.deck.push(createCard({ instanceId: 901, name: 'Deck Card' }));
  return state;
}

function pokemon(props) {
  return createCard({ supertype: 'Pokémon', stage: 'Basic', ...props });
}

function evolve(state, evo, base) {
  return applyCommand(state, {
    type: 'attachCard',
    payload: { instanceId: evo, targetInstanceId: base },
    playerId: 'p1',
  });
}

test('normalizeStage: VMAX/VSTAR/LEVEL-UP collapse to their own stages (GP 798/795/773)', () => {
  assert.equal(normalizeStage('VMAX'), 'VMAX');
  assert.equal(normalizeStage('vmax'), 'VMAX');
  assert.equal(normalizeStage('VSTAR'), 'VSTAR');
  assert.equal(normalizeStage('LEVEL-UP'), 'LV.X');
  assert.equal(normalizeStage('Level Up'), 'LV.X');
  assert.equal(normalizeStage('LV.X'), 'LV.X');
  assert.equal(normalizeStage('lvx'), 'LV.X');
  assert.equal(normalizeStage('BREAK'), 'BREAK');
  assert.equal(normalizeStage('MEGA'), 'Stage 1');
  assert.equal(normalizeStage('Restored'), null);
  assert.equal(normalizeStage(''), null);
  assert.deepEqual(STAGE_RANK, {
    Basic: 0,
    'Stage 1': 1,
    VMAX: 1,
    VSTAR: 1,
    'Stage 2': 2,
    BREAK: 3,
    'LV.X': 3,
    // Homebrew tokens (stageRank's own entries on main): they rank with the top-layer stages.
    MEGAHB: 3,
    TERAHB: 3,
    VMAXHB: 3,
    VSTARHB: 3,
  });
});

// Charizard V → Charizard VMAX (TCGdex swsh3-20, Darkness Ablaze).
test('evolve: Charizard VMAX onto Charizard V is allowed and tops the stack (GP 798)', () => {
  const state = game();
  state.players.p1.zones.active.push(
    pokemon({ instanceId: 1, name: 'Charizard V', hp: 220, subtypes: ['V'] })
  );
  state.players.p1.zones.hand.push(
    pokemon({
      instanceId: 2,
      name: 'Charizard VMAX',
      stage: 'VMAX',
      hp: 330,
      evolvesFrom: 'Charizard V',
      subtypes: ['VMAX'],
    })
  );
  const res = evolve(state, 2, 1);
  assert.equal(res.error, null);
  const active = res.state.players.p1.zones.active;
  const top = topPokemonCard(active, active.find((c) => c.instanceId === 1));
  assert.equal(top.name, 'Charizard VMAX');
});

// Arceus V → Arceus VSTAR (TCGdex swsh9-123, Brilliant Stars).
test('evolve: Arceus VSTAR onto Arceus V is allowed (GP 795)', () => {
  const state = game();
  state.players.p1.zones.active.push(
    pokemon({ instanceId: 1, name: 'Arceus V', hp: 220, subtypes: ['V'] })
  );
  state.players.p1.zones.hand.push(
    pokemon({
      instanceId: 2,
      name: 'Arceus VSTAR',
      stage: 'VSTAR',
      hp: 280,
      evolvesFrom: 'Arceus V',
      subtypes: ['VSTAR'],
    })
  );
  const res = evolve(state, 2, 1);
  assert.equal(res.error, null);
});

// Greninja → Greninja BREAK (corpus row: pkmn-pokemon-cards.json BREAKpoint 41).
test('evolve: Greninja BREAK onto a Stage 2 Greninja is allowed (GP 1168)', () => {
  const base = pokemon({ instanceId: 1, name: 'Greninja', stage: 'Stage 2' });
  const evo = pokemon({ instanceId: 2, name: 'Greninja BREAK', stage: 'BREAK', evolvesFrom: 'Greninja' });
  assert.equal(evolutionStepBlockReason(base, evo), null);
  const state = game();
  state.players.p1.zones.active.push(base);
  state.players.p1.zones.hand.push(evo);
  const res = evolve(state, 2, 1);
  assert.equal(res.error, null);
});

// Electivire → Electivire LV.X (DP era, stage "LEVEL-UP").
test('evolve: Electivire LV.X onto Stage 1 Electivire is allowed (GP 773)', () => {
  const base = pokemon({ instanceId: 1, name: 'Electivire', stage: 'Stage 1' });
  const evo = pokemon({ instanceId: 2, name: 'Electivire LV.X', stage: 'LEVEL-UP', evolvesFrom: 'Electivire' });
  assert.equal(evolutionStepBlockReason(base, evo), null);
  const state = game();
  state.players.p1.zones.active.push(base);
  state.players.p1.zones.hand.push(evo);
  const res = evolve(state, 2, 1);
  assert.equal(res.error, null);
  // LV.X never counts as a Basic Pokémon and can't be played from hand.
  assert.equal(isBasicPokemon(evo), false);
  const benchState = game();
  benchState.players.p1.zones.hand.push(evo);
  const play = applyCommand(benchState, {
    type: 'moveCard',
    payload: { instanceId: 2, from: 'hand', to: 'bench' },
    playerId: 'p1',
  });
  assert.match(play.error || '', /Only Basic Pokémon/);
});

// A VMAX is not a Basic for search either ("basic pokémon").
test('matchesSearch: a Charizard VMAX is not a Basic Pokémon', () => {
  const vmax = pokemon({
    name: 'Charizard VMAX',
    stage: 'VMAX',
    subtypes: ['VMAX'],
    evolvesFrom: 'Charizard V',
  });
  assert.equal(matchesSearch(vmax, 'basic pokémon'), false);
  assert.equal(matchesSearch(vmax, 'pokémon'), true);
});

// Unown V (corpus row: pkmn-wotc-cards.json Neo Destiny 89) — a letter, not a
// Pokémon V: no VSTAR may evolve from it.
test('evolve: Unown VSTAR on the WotC Unown V is refused (GP 1798)', () => {
  const base = pokemon({ instanceId: 1, name: 'Unown V', subtypes: [] });
  const evo = pokemon({
    instanceId: 2,
    name: 'Unown VSTAR',
    stage: 'VSTAR',
    evolvesFrom: 'Unown V',
    subtypes: ['VSTAR'],
  });
  const reason = evolutionStepBlockReason(base, evo);
  assert.match(reason, /evolves only from a Pokémon V/);
  const state = game();
  state.players.p1.zones.active.push(base);
  state.players.p1.zones.hand.push(evo);
  const res = evolve(state, 2, 1);
  assert.match(res.error || '', /Pokémon V/);
});

// Regression: the classic ladder still works.
test('evolve: Charmander → Charmeleon stays allowed', () => {
  const state = game();
  state.players.p1.zones.active.push(pokemon({ instanceId: 1, name: 'Charmander' }));
  state.players.p1.zones.hand.push(
    pokemon({ instanceId: 2, name: 'Charmeleon', stage: 'Stage 1', evolvesFrom: 'Charmander' })
  );
  const res = evolve(state, 2, 1);
  assert.equal(res.error, null);
});

// Regression (edge case 5): a stage-less TCGdex Pokémon-GX keeps the inferred
// one-step-up path; the evolvesFrom name check still gates it.
test('evolve: a stage-less Evolution card is gated by evolvesFrom only', () => {
  const base = pokemon({ instanceId: 1, name: 'Charmander' });
  const gx = pokemon({ instanceId: 2, name: 'Charizard-GX', evolvesFrom: 'Charmeleon' });
  delete gx.stage;
  const reason = evolutionStepBlockReason(base, gx);
  assert.equal(reason, null, 'stage-less card: the name check rejects it downstream');
  const wrongBase = pokemon({ instanceId: 3, name: 'Pikachu' });
  // Unknown stage strings are refused with a reason (edge case 2).
  assert.match(
    evolutionStepBlockReason(pokemon({ name: 'Pikachu' }), { name: 'Aerodactyl', stage: 'Restored' }),
    /not an Evolution/
  );
  assert.match(
    evolutionStepBlockReason(wrongBase, { name: 'X', stage: undefined, evolvesFrom: undefined }),
    /not an Evolution/
  );
});

test('evolutionStepBlockReason: VMAX needs a Basic Pokémon V base', () => {
  const v = pokemon({ name: 'Lapras V', subtypes: ['V'] });
  const vmax = pokemon({ name: 'Lapras VMAX', stage: 'VMAX', evolvesFrom: 'Lapras V' });
  assert.equal(evolutionStepBlockReason(v, vmax), null);
  // Stage 1 base (a VMAX never sits on a Stage 1).
  assert.match(
    evolutionStepBlockReason(pokemon({ name: 'Lapras', stage: 'Stage 1' }), vmax),
    /only from a Pokémon V/
  );
  // A plain Basic (not a Pokémon V).
  assert.match(
    evolutionStepBlockReason(pokemon({ name: 'Lapras' }), vmax),
    /only from a Pokémon V/
  );
});
