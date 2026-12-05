// pokemon-in-play.mjs (design 093): the one place that knows how a Pokémon in play is stored. State
// (damage, conditions, id) is read off the root; what the Pokémon is comes from the card on top.
// Card text: client/src/assets/custom-sets/customhb/set.json, id named beside each case.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGameState, createPlayerZones } from '../state.mjs';
import { createCard } from '../cards.mjs';
import { applyCommand } from '../reduce.mjs';
import {
  activeOf,
  activePokemon,
  benchPokemon,
  benchRootsOf,
  cardItself,
  evolvedFromCard,
  evolvedView,
  guardStacks,
  isAttached,
  isRoot,
  pokemonInPlay,
  pokemonOf,
  priorEvolutionCards,
  rootsIn,
  rootsOf,
  shownName,
  topCardOf,
  topPokemonCard,
  unattachedIn,
} from '../pokemon-in-play.mjs';
import { GUARD_THROW, setStackGuardMode } from '../stack-guard.mjs';

const pokemon = (extra) => createCard({ supertype: 'Pokémon', stage: 'Basic', hp: 60, ...extra });
const energy = (instanceId, attachedTo) =>
  createCard({ instanceId, name: 'Basic Fire Energy', supertype: 'Energy', subtypes: ['Basic'], energyType: 'Fire', attachedTo });

function game() {
  const state = createGameState({ gameId: 'in-play', seed: 3, rulesEnabled: true });
  for (const playerId of ['p1', 'p2']) {
    state.players[playerId] = { playerId, username: playerId, zones: createPlayerZones(), flags: {} };
    state.players[playerId].zones.deck.push(createCard({ instanceId: playerId === 'p1' ? 900 : 901, name: 'Card' }));
  }
  state.turn = { number: 3, player: 'p1', phase: 'turn' };
  return state;
}

/** p1: Charmeleon (2) on Charmander (1, 30 damage, one Energy) Active; Squirtle (4) and Wartortle (6) on Squirtle (5) Benched. */
function board() {
  const state = game();
  const zones = state.players.p1.zones;
  zones.active.push(
    pokemon({ instanceId: 1, name: 'Charmander', hp: 70, damage: 30 }),
    pokemon({ instanceId: 2, name: 'Charmeleon', stage: 'Stage 1', hp: 100, attachedTo: 1 }),
    energy(3, 1)
  );
  zones.bench.push(
    pokemon({ instanceId: 4, name: 'Squirtle' }),
    pokemon({ instanceId: 5, name: 'Squirtle' }),
    pokemon({ instanceId: 6, name: 'Wartortle', stage: 'Stage 1', hp: 90, attachedTo: 5 })
  );
  return state;
}

const ids = (cards) => cards.map((card) => card.instanceId);

/** Runs `run` with the stack guard throwing, then puts the mode back. */
function throwing(run) {
  const previous = setStackGuardMode(GUARD_THROW);
  try {
    return run();
  } finally {
    setStackGuardMode(previous);
  }
}

test('roots are the cards attached to nothing', () => {
  const player = board().players.p1;
  const [charmander, charmeleon, fire] = player.zones.active;

  assert.deepEqual([isRoot(charmander), isRoot(charmeleon), isRoot(fire)], [true, false, false]);
  assert.deepEqual([isAttached(charmander), isAttached(charmeleon), isAttached(fire)], [false, true, true]);
  assert.equal(activeOf(player), charmander);
  assert.deepEqual(ids(benchRootsOf(player)), [4, 5]);
  assert.deepEqual(ids(rootsOf(player)), [1, 4, 5], 'Active first');
  assert.deepEqual(ids(unattachedIn(player.zones.active)), [1]);
  // A Stadium stands unattached in its zone too: only the Pokémon are roots.
  const stadium = createCard({ instanceId: 30, name: 'Arena', supertype: 'Trainer', type: 'Stadium' });
  assert.deepEqual(ids(unattachedIn([stadium, charmander])), [30, 1]);
  assert.deepEqual(ids(rootsIn([stadium, charmander, charmeleon])), [1]);
});

test('an entry keeps the state and what the Pokémon is apart', () => {
  const state = board();
  const player = state.players.p1;

  const active = activePokemon(player);
  assert.equal(active.root, player.zones.active[0]);
  assert.equal(active.top, player.zones.active[1]);
  assert.equal(active.zoneId, 'active');
  assert.equal(active.zoneCards, player.zones.active);
  assert.deepEqual(
    { name: active.printed.name, hp: active.printed.hp, damage: active.printed.damage, id: active.printed.instanceId },
    { name: 'Charmeleon', hp: 100, damage: 30, id: 1 }
  );

  assert.deepEqual(
    pokemonInPlay(player).map((entry) => [entry.zoneId, entry.root.instanceId, entry.top.instanceId, entry.printed.name]),
    [
      ['active', 1, 2, 'Charmeleon'],
      ['bench', 4, 4, 'Squirtle'],
      ['bench', 5, 6, 'Wartortle'],
    ]
  );
  assert.deepEqual(benchPokemon(player).map((entry) => entry.printed.name), ['Squirtle', 'Wartortle']);
  const unevolved = benchPokemon(player)[0];
  assert.equal(unevolved.printed, unevolved.root, 'an unevolved Pokémon is its own view');
  assert.equal(topCardOf(player, player.zones.bench[1]).name, 'Wartortle');
});

test('pokemonOf finds the Pokémon a card belongs to', () => {
  const state = board();

  assert.equal(pokemonOf(state, 1).printed.name, 'Charmeleon');
  assert.equal(pokemonOf(state, 2).root.instanceId, 1, 'from the Evolution card');
  assert.equal(pokemonOf(state, state.players.p1.zones.active[2]).root.instanceId, 1, 'from an attached Energy');
  assert.equal(pokemonOf(state, 6).zoneId, 'bench');
  assert.equal(pokemonOf(state, 900), null, 'a card in the deck is not in play');
  assert.equal(pokemonOf(state, 77), null);
});

test('one card of a stack is read as itself', () => {
  const state = board();
  const zone = state.players.p1.zones.active;
  const [charmander, charmeleon] = zone;

  const seen = throwing(() =>
    guardStacks(state, () => ({
      under: cardItself(charmander).name,
      prior: priorEvolutionCards(zone, charmander).map((card) => card.name),
      from: cardItself(evolvedFromCard(zone, charmander, charmeleon)).name,
      shown: shownName(state, charmander),
      shownTop: shownName(state, charmeleon),
    }))
  );

  assert.deepEqual(seen, {
    under: 'Charmander',
    prior: ['Charmander'],
    from: 'Charmander',
    shown: 'Charmeleon',
    shownTop: 'Charmeleon',
  });
  assert.notEqual(cardItself(charmander), charmander, 'a copy: never a way to write to the stored card');
  assert.equal(cardItself(null), null);
});

test('empty and missing boards', () => {
  const emptyPlayer = { zones: createPlayerZones() };

  for (const player of [null, undefined, {}, { zones: {} }, emptyPlayer]) {
    assert.equal(activeOf(player), null);
    assert.deepEqual(benchRootsOf(player), []);
    assert.deepEqual(rootsOf(player), []);
    assert.deepEqual(pokemonInPlay(player), []);
    assert.equal(activePokemon(player), null);
    assert.deepEqual(benchPokemon(player), []);
    assert.equal(topCardOf(player, null), null);
  }
  assert.deepEqual(unattachedIn(undefined), []);
  assert.deepEqual(rootsIn(null), []);
  assert.equal(isRoot(null), false);
  assert.equal(isAttached(undefined), false);
  assert.equal(topPokemonCard([], null), null);
  assert.equal(evolvedView(undefined, null), null);
  assert.deepEqual(priorEvolutionCards(undefined, null), []);
  assert.equal(shownName(null, null), '');
  assert.equal(shownName({}, pokemon({ instanceId: 1, name: 'Pikachu' })), 'Pikachu', 'a card that is not in play names itself');
  for (const state of [null, {}, { players: {} }, { players: { p1: null } }]) {
    assert.equal(pokemonOf(state, 1), null);
    assert.equal(throwing(() => guardStacks(state, () => 7)), 7);
  }
  assert.equal(pokemonOf(board(), null), null);
});

test('a root without an id has no stack', () => {
  const state = game();
  const zone = state.players.p1.zones.active;
  const root = pokemon({ name: 'Charmander', hp: 70 });
  // Unattached, so its attachedTo is as empty as the root's instanceId: not the root's Evolution.
  const stray = pokemon({ instanceId: 2, name: 'Charmeleon', stage: 'Stage 1', hp: 100 });
  delete stray.attachedTo;
  zone.push(root, stray);

  assert.equal(root.instanceId, null);
  assert.equal(topPokemonCard(zone, root), root);
  assert.equal(evolvedView(zone, root), root);
  assert.deepEqual(priorEvolutionCards(zone, root), []);
  assert.equal(throwing(() => guardStacks(state, () => root.name)), 'Charmander');
});

// Electrode's Buzzap puts the Pokémon card onto another Pokémon as an Energy (`asEnergy`).
test('a Pokémon attached as an Energy is not on top', () => {
  const state = game();
  const zone = state.players.p1.zones.active;
  const host = pokemon({ instanceId: 1, name: 'Pikachu' });
  const electrode = pokemon({
    instanceId: 2,
    name: 'Electrode',
    stage: 'Stage 1',
    hp: 90,
    attachedTo: 1,
    asEnergy: { provides: ['Lightning', 'Lightning'] },
  });
  const unown = pokemon({ instanceId: 3, name: 'Unown Q', attachedTo: 1, asTool: { text: 'Retreat for less.' } });
  zone.push(host, electrode, unown);

  assert.equal(topPokemonCard(zone, host), host);
  assert.equal(activePokemon(state.players.p1).printed, host);
  assert.equal(throwing(() => guardStacks(state, () => host.name)), 'Pikachu', 'the host is unevolved: not guarded');
});

test('an unloaded top card keeps the root’s stats', () => {
  const basic = pokemon({
    instanceId: 1,
    name: 'Inkay',
    weakness: { type: 'Psychic', value: 2 },
    resistance: { type: 'Fighting', value: -30 },
    retreatCost: ['Colorless'],
    abilities: [{ name: 'Basic Ability', text: '' }],
  });
  // Evolved before its stats arrived from the client: only a name and a stage so far.
  const top = pokemon({ instanceId: 2, name: 'Malamar', stage: 'Stage 1', hp: null, attachedTo: 1 });
  delete top.retreatCost;
  const view = evolvedView([basic, top], basic);

  assert.equal(view.name, 'Malamar');
  assert.equal(view.hp, 60);
  assert.deepEqual(view.weakness, { type: 'Psychic', value: 2 });
  assert.deepEqual(view.resistance, { type: 'Fighting', value: -30 });
  assert.deepEqual(view.retreatCost, ['Colorless']);
  assert.deepEqual(view.abilities, [{ name: 'Basic Ability', text: '' }]);
});

test('a loaded top card decides every printed field: what it does not print, the Pokémon does not have', () => {
  const basic = pokemon({
    instanceId: 1,
    name: 'Inkay',
    weakness: { type: 'Psychic', value: 2 },
    resistance: { type: 'Fighting', value: -30 },
    retreatCost: ['Colorless'],
    abilities: [{ name: 'Basic Ability', text: '' }],
    ability: { name: 'Basic Ability', text: '' },
    evolvesFrom: 'Nothing',
    damage: 20,
  });
  const top = pokemon({
    instanceId: 2,
    name: 'Malamar',
    stage: 'Stage 1',
    hp: 110,
    attachedTo: 1,
    weakness: { type: 'Grass', value: 2 },
    evolvesFrom: 'Inkay',
  });
  const view = evolvedView([basic, top], basic);

  assert.deepEqual(view.weakness, { type: 'Grass', value: 2 });
  assert.equal(view.resistance, undefined, 'Malamar prints no Resistance');
  assert.deepEqual(view.abilities, [], 'nor an Ability');
  assert.equal(view.ability, undefined);
  assert.deepEqual(view.retreatCost, [], 'nor a Retreat Cost');
  assert.equal(view.evolvesFrom, 'Inkay');
  assert.equal(view.damage, 20, 'state is the root’s');
  assert.equal(basic.resistance.type, 'Fighting', 'the stored card is untouched');
});

function attackInto(defenderCards, attacker) {
  const state = game();
  state.players.p1.zones.active.push(pokemon({ instanceId: 10, hp: 200, ...attacker }));
  state.players.p2.zones.active.push(...defenderCards);
  const result = applyCommand(state, { type: 'attack', playerId: 'p1', payload: { attackIndex: 0 } });
  assert.equal(result.error, null);
  return result.state.players.p2.zones.active.find((card) => card.instanceId === 20).damage;
}

// Duraludon VMAX (customhb-984) prints no Weakness; Duraludon V (customhb-790) under it prints Fire ×2.
test('an Evolution that prints no Weakness does not take the Basic’s', () => {
  const duraludonV = pokemon({ instanceId: 20, name: 'Duraludon V', hp: 140, types: ['Metal'], weakness: { type: 'Fire', value: 2 }, resistance: { type: 'Grass', value: -30 } });
  const duraludonVmax = pokemon({ instanceId: 21, name: 'Duraludon VMAX', stage: 'Stage 1', hp: 200, types: ['Dragon'], attachedTo: 20 });
  const fireAttacker = { name: 'Fire Attacker', types: ['Fire'], attacks: [{ name: 'Flame', cost: [], damage: 100 }] };

  assert.equal(attackInto([duraludonV, duraludonVmax], fireAttacker), 100);
  assert.equal(attackInto([pokemon({ ...duraludonV, hp: 300 })], fireAttacker), 200, 'the Basic by itself is weak to Fire');
});

// Malamar (customhb-655) prints no Resistance; Inkay (customhb-654) under it prints Fighting -30.
test('an Evolution that prints no Resistance does not take the Basic’s', () => {
  const inkay = pokemon({ instanceId: 20, name: 'Inkay', hp: 60, types: ['Darkness'], weakness: { type: 'Psychic', value: 2 }, resistance: { type: 'Fighting', value: -30 } });
  const malamar = pokemon({ instanceId: 21, name: 'Malamar', stage: 'Stage 1', hp: 110, types: ['Darkness'], attachedTo: 20, weakness: { type: 'Grass', value: 2 } });
  const fightingAttacker = { name: 'Fighting Attacker', types: ['Fighting'], attacks: [{ name: 'Chop', cost: [], damage: 100 }] };

  assert.equal(attackInto([inkay, malamar], fightingAttacker), 100);
  assert.equal(attackInto([pokemon({ ...inkay, hp: 300 })], fightingAttacker), 70, 'the Basic by itself resists Fighting');
});
