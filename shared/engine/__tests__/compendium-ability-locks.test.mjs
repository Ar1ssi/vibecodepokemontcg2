// Design 075 slice 16 — ability-lock precedence, hand Abilities, Powers vs Ability locks.
// "Has no Abilities" sources take effect in the order they came into play: a lock an earlier
// lock covers is inert (compendium 1674, 1824, 1825, 30, 142); a Stadium is never stopped by an
// Ability; a hand Ability is outside an "in play" lock (1123); Poké-Powers are not Abilities (134).
// Card sources (out/pkmn-*-cards.json): Empoleon V (Battle Styles 040), Klefki (Scarlet &
// Violet 096), Path to the Peak (Astral Radiance 213), Boss's Orders (Ascended Heroes 256),
// Greninja-GX (Sun & Moon Promos SM197), Garbodor (BREAKpoint 57), Gardevoir ex (Celebrations 93).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGameState, createPlayerZones } from '../state.mjs';
import { createCard } from '../cards.mjs';
import { createRng } from '../rng.mjs';
import { applyCommand, validateLegality } from '../reduce.mjs';
import { isAbilitySuppressed, sideContextFor } from '../rules/ability-combat.mjs';

const TEXT = {
  emperorsEyes:
    "As long as this Pokémon is in the Active Spot, your opponent's Basic Pokémon in play have no Abilities, except for Pokémon with a Rule Box (Pokémon V, Pokémon-GX, etc. have Rule Boxes).",
  mischievousLock:
    "As long as this Pokémon is in the Active Spot, Basic Pokémon in play (both yours and your opponent's) have no Abilities, except for Mischievous Lock.",
  path: 'Pokémon with a Rule Box in play (both yours and your opponent’s) have no Abilities. (Pokémon V, Pokémon-GX, etc. have Rule Boxes.)',
  boss: 'Switch in 1 of your opponent’s Benched Pokémon to the Active Spot.',
  elusiveMaster:
    'Once during your turn (before your attack), if this Pokémon is the last card in your hand, you may play it onto your Bench. If you do, draw 3 cards.',
  garbotoxin:
    "If this Pokémon has a Pokémon Tool card attached to it, each Pokémon in play, in each player's hand, and in each player's discard pile has no Abilities (except for Garbotoxin).",
  imprison:
    "Once during your turn (before your attack), if Gardevoir ex is your Active Pokémon, you may put an Imprison marker on 1 of your opponent's Pokémon. Any Pokémon that has any Imprison markers on it can't use any Poké-Powers or Poké-Bodies.",
};

let nextId = 1;
const mon = (name, extra = {}) =>
  createCard({ instanceId: nextId++, name, supertype: 'Pokémon', stage: 'Basic', subtypes: ['Basic'], types: ['Colorless'], hp: 200, ...extra });
const withAbility = (name, abilityName, text, extra = {}, type = 'Ability') =>
  mon(name, { abilities: [{ name: abilityName, text, type }], ...extra });
const DRAW_ABILITY = 'Once during your turn, you may draw a card.';
const fire = () =>
  createCard({ instanceId: nextId++, name: 'Fire Energy', supertype: 'Energy', subtypes: ['Basic'], energyType: 'Fire', type: 'Energy' });
const trainer = (name, text, subtypes) => createCard({ instanceId: nextId++, name, supertype: 'Trainer', subtypes, type: subtypes[0], text });

function board(setup = () => {}) {
  nextId = 1;
  const state = createGameState({ gameId: 'ability-locks', seed: 5, rulesEnabled: true });
  for (const id of ['p1', 'p2']) {
    state.players[id] = { playerId: id, username: id, zones: createPlayerZones(), flags: {}, deckFormat: 'tcg' };
    for (let i = 0; i < 6; i++) state.players[id].zones.prizes.push(mon(`${id} prize ${i}`));
    for (let i = 0; i < 10; i++) state.players[id].zones.deck.push(mon(`${id} deck ${i}`));
  }
  state.turn = { player: 'p1', number: 3, phase: 'main' };
  const ctx = { state, p1: state.players.p1, p2: state.players.p2 };
  setup(ctx);
  return { ...ctx, rng: createRng(5) };
}

/** Attaches a hand Energy to p1's Active: any command runs the tail that stamps lock order. */
function tick(state, rng) {
  const p1 = state.players.p1;
  // A fresh attach each tick: the once-per-turn Energy attach is not under test.
  p1.flags.energyAttached = false;
  const energy = fire();
  p1.zones.hand.push(energy);
  const res = applyCommand(
    state,
    { type: 'attachCard', payload: { instanceId: energy.instanceId, targetInstanceId: p1.zones.active[0].instanceId }, playerId: 'p1' },
    rng
  );
  assert.ok(!res.error, res.error);
  return res.state;
}

/** p1 plays Boss's Orders on p2's only Benched Pokémon. */
function gust(state, rng) {
  const boss = trainer("Boss's Orders", TEXT.boss, ['Supporter']);
  state.players.p1.zones.hand.push(boss);
  let res = applyCommand(state, { type: 'playTrainer', payload: { instanceId: boss.instanceId }, playerId: 'p1' }, rng);
  assert.ok(!res.error, res.error);
  const choice = res.state.pendingChoice;
  if (choice) {
    res = applyCommand(
      res.state,
      { type: 'resolveChoice', payload: { choiceId: choice.choiceId, selection: [choice.options[0].instanceId] }, playerId: choice.player },
      rng
    );
    assert.ok(!res.error, res.error);
  }
  return res.state;
}

const suppressed = (state, pid, name) => {
  const card = [...state.players[pid].zones.active, ...state.players[pid].zones.bench].find((c) => c.name === name);
  return isAbilitySuppressed(card, sideContextFor(state, pid));
};

test('Empoleon V Active first, then Klefki gusted in: Klefki is inert, Empoleon works (1824)', () => {
  const b = board(({ p1, p2 }) => {
    p1.zones.active.push(withAbility('Empoleon V', "Emperor's Eyes", TEXT.emperorsEyes, { subtypes: ['Basic', 'V'] }));
    p2.zones.active.push(mon('Placeholder'));
    p2.zones.bench.push(withAbility('Klefki', 'Mischievous Lock', TEXT.mischievousLock));
  });
  let state = tick(b.state, b.rng);
  state = gust(state, b.rng);
  assert.equal(state.players.p2.zones.active[0].name, 'Klefki');
  assert.equal(suppressed(state, 'p2', 'Klefki'), true, "Klefki has no Abilities under Emperor's Eyes");
  assert.equal(suppressed(state, 'p1', 'Empoleon V'), false, "Klefki's lock never took effect");
});

test('Klefki Active first, then Empoleon V gusted in: Empoleon is inert, Klefki works (1824)', () => {
  const b = board(({ p1, p2 }) => {
    p1.zones.active.push(withAbility('Klefki', 'Mischievous Lock', TEXT.mischievousLock));
    p2.zones.active.push(mon('Placeholder'));
    p2.zones.bench.push(withAbility('Empoleon V', "Emperor's Eyes", TEXT.emperorsEyes, { subtypes: ['Basic', 'V'] }));
  });
  let state = tick(b.state, b.rng);
  state = gust(state, b.rng);
  assert.equal(suppressed(state, 'p2', 'Empoleon V'), true);
  assert.equal(suppressed(state, 'p1', 'Klefki'), false);
});

test("Path to the Peak in play, then Empoleon V: Empoleon has no Ability, so the opponent's Basics keep theirs", () => {
  const b = board(({ state, p1, p2 }) => {
    state.stadium = { card: trainer('Path to the Peak', TEXT.path, ['Stadium']), playedBy: 'p2' };
    p1.zones.active.push(withAbility('Drawer', 'Draw', DRAW_ABILITY));
    p2.zones.active.push(mon('Placeholder'));
    p2.zones.bench.push(withAbility('Empoleon V', "Emperor's Eyes", TEXT.emperorsEyes, { subtypes: ['Basic', 'V'] }));
  });
  let state = tick(b.state, b.rng);
  state = gust(state, b.rng);
  assert.equal(suppressed(state, 'p2', 'Empoleon V'), true, 'Path covers the Rule Box Pokémon');
  assert.equal(suppressed(state, 'p1', 'Drawer'), false);
});

test('Path to the Peak played after Empoleon V still silences it: an Ability cannot stop a Stadium (1825)', () => {
  const b = board(({ p1, p2 }) => {
    p1.zones.active.push(withAbility('Drawer', 'Draw', DRAW_ABILITY));
    p2.zones.active.push(withAbility('Empoleon V', "Emperor's Eyes", TEXT.emperorsEyes, { subtypes: ['Basic', 'V'] }));
  });
  let state = tick(b.state, b.rng);
  assert.equal(suppressed(state, 'p1', 'Drawer'), true, "Emperor's Eyes is live before Path");
  state.stadium = { card: trainer('Path to the Peak', TEXT.path, ['Stadium']), playedBy: 'p1' };
  state = tick(state, b.rng);
  assert.equal(suppressed(state, 'p1', 'Drawer'), false);
});

test('Greninja-GX (SM197) Elusive Master from the hand is usable under Path to the Peak (1123)', () => {
  let greninja;
  const b = board(({ state, p1, p2 }) => {
    state.stadium = { card: trainer('Path to the Peak', TEXT.path, ['Stadium']), playedBy: 'p2' };
    p1.zones.active.push(mon('Active'));
    p2.zones.active.push(mon('Defender'));
    greninja = withAbility('Greninja-GX', 'Elusive Master', TEXT.elusiveMaster, {
      stage: 'Stage 2', subtypes: ['Stage 2', 'GX'], evolvesFrom: 'Frogadier',
    });
    p1.zones.hand.push(greninja);
  });
  const check = validateLegality(b.state, { type: 'useAbility', payload: { instanceId: greninja.instanceId, abilityIndex: 0 }, playerId: 'p1' });
  assert.equal(check.allowed, true, check.reason);
});

test('Garbotoxin (BKP 57) does not stop a Poké-Power (134), stops an Ability, and needs its Tool', () => {
  const tool = createCard({ instanceId: 900, name: 'Float Stone', supertype: 'Trainer', subtypes: ['Pokémon Tool'], type: 'Pokémon Tool', text: '' });
  const b = board(({ p1, p2 }) => {
    p1.zones.active.push(withAbility('Gardevoir ex', 'Imprison', TEXT.imprison, {}, 'Poké-POWER'));
    p1.zones.bench.push(withAbility('Drawer', 'Draw', DRAW_ABILITY));
    const garbodor = withAbility('Garbodor', 'Garbotoxin', TEXT.garbotoxin, { stage: 'Stage 1', subtypes: ['Stage 1'] });
    p2.zones.active.push(garbodor);
  });
  assert.equal(suppressed(b.state, 'p1', 'Drawer'), false, 'no Tool: Garbotoxin is off');
  const garbodor = b.p2.zones.active[0];
  b.p2.zones.active.push({ ...tool, attachedTo: garbodor.instanceId });
  assert.equal(suppressed(b.state, 'p1', 'Drawer'), true);
  assert.equal(suppressed(b.state, 'p1', 'Gardevoir ex'), false, 'a Poké-Power is not an Ability');
});
