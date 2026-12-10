// Design 075 slice 21 — Abilities, remainder.
// Card text: out/pkmn-pokemon-cards.json rows named in each test. Ruling ids are
// compendium.pokegym.net ids (map: .agent/designs/refs/075-compendium-ruling-ids.tsv).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGameState, createPlayerZones } from '../state.mjs';
import { createCard } from '../cards.mjs';
import { createRng } from '../rng.mjs';
import { applyCommand, validateLegality } from '../reduce.mjs';

const TEXT = {
  alphaGrowth:
    'When you attach an Energy card from your hand to this Pokémon (except with an attack, Ability, or Trainer card), you may attach 2 Energy cards.',
  spitefulEvolution:
    "Once during your turn, you may use this Ability. Choose a card in your hand that evolves from this Pokémon and put it onto this Pokémon to evolve it. If you do, place 2 damage counters on the Pokémon you evolved in this way. You can't use this Ability during your first turn.",
  flamingFighter: "Put 6 damage counters instead of 2 on your opponent's Burned Pokémon between turns.",
  abnormalOutbreak:
    'You can use this Ability only if you go second. Once during your first turn (before your attack), you may search your deck for a Spewpa and a Vivillon, reveal them, and put them into your hand. Then, shuffle your deck.',
  overflow: "If your opponent's Pokémon is Knocked Out by damage from an attack of this Pokémon, take 1 more Prize card.",
  lostOut:
    "If your opponent's Pokémon is Knocked Out by damage from this Pokémon's attacks, put that Pokémon and all cards attached to it in the Lost Zone instead of the discard pile.",
  entrustedWishes:
    "If this Pokémon is in the Active Spot and is Knocked Out by damage from an attack from your opponent's Pokémon, search your deck for up to 3 cards and put them into your hand. Then, shuffle your deck.",
  persistentCells:
    "If this Pokémon is Knocked Out by damage from an attack from your opponent's Pokémon, put it into your hand instead of the discard pile. (Discard all attached cards.)",
};

let nextId = 1;
const mon = (name, extra = {}) =>
  createCard({ instanceId: nextId++, name, supertype: 'Pokémon', stage: 'Basic', subtypes: ['Basic'], types: ['Colorless'], hp: 200, ...extra });
const energy = (extra = {}) =>
  createCard({ instanceId: nextId++, name: 'Water Energy', supertype: 'Energy', subtypes: ['Basic'], energyType: 'Water', type: 'Energy', ...extra });
const ability = (name, text) => [{ name, type: 'Ability', text }];
const hit = (damage) => [{ name: 'Hit', cost: [], damage: String(damage), text: '' }];

function board(setup = () => {}) {
  nextId = 1;
  const state = createGameState({ gameId: 'ability-misc', seed: 5, rulesEnabled: true });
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

const attack = (b) => applyCommand(b.state, { type: 'attack', payload: { attackIndex: 0 }, playerId: 'p1' }, b.rng);
const canUse = (state, instanceId, playerId) => validateLegality(state, { type: 'useAbility', payload: { instanceId }, playerId });

test('Primal Kyogre-EX α Growth (corpus Primal Clash 55): 2 Energy in total, so 1 extra (19)', () => {
  let kyogre;
  let first;
  const b = board(({ p1, p2 }) => {
    kyogre = mon('Primal Kyogre-EX', { subtypes: ['Basic', 'EX'], types: ['Water'], abilities: [{ name: 'α Growth', type: 'Ancient Trait', text: TEXT.alphaGrowth }] });
    p1.zones.active.push(kyogre);
    first = energy();
    p1.zones.hand.push(first, energy(), energy());
    p2.zones.active.push(mon('Defender'));
  });
  const res = applyCommand(b.state, { type: 'attachCard', payload: { instanceId: first.instanceId, targetInstanceId: kyogre.instanceId }, playerId: 'p1' }, b.rng);
  assert.ok(!res.error, res.error);
  assert.equal(res.state.pendingChoice?.max, 1);
});

test('Phantump Spiteful Evolution (corpus Chaos Rising 038): refused on either player’s first turn (2349)', () => {
  let phantump;
  const b = board(({ p1, p2 }) => {
    phantump = mon('Phantump', { types: ['Psychic'], abilities: ability('Spiteful Evolution', TEXT.spitefulEvolution) });
    p1.zones.active.push(phantump);
    p1.zones.hand.push(mon('Trevenant', { stage: 'Stage 1', subtypes: ['Stage 1'], evolvesFrom: 'Phantump', types: ['Psychic'] }));
    p2.zones.active.push(mon('Defender'));
  });
  b.state.turn = { player: 'p1', number: 1, phase: 'main' };
  assert.equal(canUse(b.state, phantump.instanceId, 'p1').allowed, false, 'going first, turn 1');
  // The same board with p1 going second: turn 2 is p1's first turn.
  b.state.turn = { player: 'p1', number: 2, phase: 'main' };
  assert.equal(canUse(b.state, phantump.instanceId, 'p1').allowed, false, 'going second, turn 2');
  b.state.turn = { player: 'p1', number: 3, phase: 'main' };
  assert.equal(canUse(b.state, phantump.instanceId, 'p1').allowed, true, 'turn 3');
});

test('Scatterbug Abnormal Outbreak (corpus Forbidden Light 5): only the player going second (7)', () => {
  let scatterbug;
  const b = board(({ p1, p2 }) => {
    scatterbug = mon('Scatterbug', { types: ['Grass'], abilities: ability('Abnormal Outbreak', TEXT.abnormalOutbreak) });
    p1.zones.active.push(scatterbug);
    p1.zones.deck.push(mon('Spewpa', { stage: 'Stage 1', subtypes: ['Stage 1'], evolvesFrom: 'Scatterbug' }), mon('Vivillon', { stage: 'Stage 2', subtypes: ['Stage 2'], evolvesFrom: 'Spewpa' }));
    p2.zones.active.push(mon('Defender'));
  });
  b.state.turn = { player: 'p1', number: 1, phase: 'main' };
  assert.equal(canUse(b.state, scatterbug.instanceId, 'p1').allowed, false, 'going first');
  b.state.turn = { player: 'p1', number: 2, phase: 'main' };
  assert.equal(canUse(b.state, scatterbug.instanceId, 'p1').allowed, true, 'going second, first turn');
});

test('Infernape Flaming Fighter (corpus Ultra Prism 23) ×2: Burn places 6 counters, not 10 (126)', () => {
  const b = board(({ p1, p2 }) => {
    p1.zones.active.push(mon('Infernape', { types: ['Fire'], abilities: ability('Flaming Fighter', TEXT.flamingFighter) }));
    p1.zones.bench.push(mon('Infernape', { types: ['Fire'], abilities: ability('Flaming Fighter', TEXT.flamingFighter) }));
    p2.zones.active.push(mon('Defender', { hp: 300, specialCondition: 'Burned' }));
  });
  const res = applyCommand(b.state, { type: 'pass', payload: {}, playerId: 'p1' }, b.rng);
  assert.ok(!res.error, res.error);
  assert.equal(res.state.players.p2.zones.active.find((c) => !c.attachedTo).damage, 60);
});

test('Lugia-EX Overflow (corpus Plasma Storm 108): its attack’s KO takes 1 more Prize (Ab#233 → 1990)', () => {
  const b = board(({ p1, p2 }) => {
    p1.zones.active.push(mon('Lugia-EX', { subtypes: ['Basic', 'EX'], abilities: ability('Overflow', TEXT.overflow), attacks: hit(120) }));
    p2.zones.active.push(mon('Defender', { hp: 100 }));
    p2.zones.bench.push(mon('Benched'));
  });
  const res = attack(b);
  assert.ok(!res.error, res.error);
  assert.equal(res.state.pendingChoice?.source, 'Prize cards');
  assert.equal(res.state.pendingChoice?.min, 2);
});

test('Tyranitar-GX Lost Out (corpus Lost Thunder 223): the Knocked Out Pokémon and its cards go to the Lost Zone', () => {
  const b = board(({ p1, p2 }) => {
    p1.zones.active.push(mon('Tyranitar-GX', { subtypes: ['Stage 2', 'GX'], stage: 'Stage 2', abilities: ability('Lost Out', TEXT.lostOut), attacks: hit(120) }));
    const defender = mon('Defender', { hp: 100 });
    p2.zones.active.push(defender, energy({ attachedTo: defender.instanceId }));
    p2.zones.bench.push(mon('Benched'));
  });
  const res = attack(b);
  assert.ok(!res.error, res.error);
  const p2 = res.state.players.p2;
  assert.deepEqual(p2.zones.lostZone.map((c) => c.name).sort(), ['Defender', 'Water Energy']);
  assert.equal(p2.zones.discard.length, 0);
});

test('Radiant Jirachi Entrusted Wishes (corpus Silver Tempest 120): KO’d in the Active Spot → its owner searches up to 3 (Ab#233 → 1990)', () => {
  const b = board(({ p1, p2 }) => {
    p1.zones.active.push(mon('Attacker', { attacks: hit(120) }));
    p2.zones.active.push(mon('Radiant Jirachi', { hp: 90, types: ['Metal'], abilities: ability('Entrusted Wishes', TEXT.entrustedWishes) }));
    p2.zones.bench.push(mon('Benched'));
  });
  const res = attack(b);
  assert.ok(!res.error, res.error);
  assert.ok(res.events.some((e) => e.type === 'pokemonKnockedOut'));
  const search = res.state.pendingChoice;
  assert.equal(search?.player, 'p2', `p2 is offered the search; pending: ${search?.source}`);
  assert.equal(search.max, 3);
  const picks = search.options.slice(0, 3).map((o) => o.instanceId);
  const after = applyCommand(res.state, { type: 'resolveChoice', payload: { choiceId: search.choiceId, selection: picks }, playerId: 'p2' }, b.rng);
  assert.ok(!after.error, after.error);
  assert.deepEqual(after.state.players.p2.zones.hand.map((c) => c.instanceId).sort(), [...picks].sort());
  assert.equal(after.state.pendingChoice?.source, 'Prize cards', 'the attacker then takes Prizes');
});

test('Radiant Jirachi Entrusted Wishes KO’d on the Bench → no search (Active Spot only)', () => {
  const b = board(({ p1, p2 }) => {
    p1.zones.active.push(mon('Attacker', { attacks: [{ name: 'Snipe', cost: [], damage: '', text: "This attack does 120 damage to each of your opponent's Benched Pokémon. (Don't apply Weakness and Resistance for Benched Pokémon.)" }] }));
    p2.zones.active.push(mon('Defender'));
    p2.zones.bench.push(mon('Radiant Jirachi', { hp: 90, types: ['Metal'], abilities: ability('Entrusted Wishes', TEXT.entrustedWishes) }));
  });
  const res = attack(b);
  assert.ok(!res.error, res.error);
  assert.ok(res.state.players.p2.zones.discard.some((c) => c.name === 'Radiant Jirachi'));
  assert.notEqual(res.state.pendingChoice?.player, 'p2');
});

test('Reuniclus Persistent Cells (corpus Silver Tempest 078): KO’d by an attack → into its owner’s hand, attachments discarded (Ab#362 → 2308)', () => {
  const b = board(({ p1, p2 }) => {
    p1.zones.active.push(mon('Attacker', { attacks: hit(150) }));
    const reuniclus = mon('Reuniclus', { hp: 140, types: ['Psychic'], abilities: ability('Persistent Cells', TEXT.persistentCells) });
    p2.zones.active.push(reuniclus, energy({ attachedTo: reuniclus.instanceId }));
    p2.zones.bench.push(mon('Benched'));
  });
  const res = attack(b);
  assert.ok(!res.error, res.error);
  const p2 = res.state.players.p2;
  assert.ok(p2.zones.hand.some((c) => c.name === 'Reuniclus'));
  assert.ok(p2.zones.discard.some((c) => c.name === 'Water Energy'));
});
