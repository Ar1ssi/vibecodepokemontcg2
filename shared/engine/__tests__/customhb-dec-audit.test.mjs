// Homebrew set customhb, audit of 2026-12-16: the Pokémon added or changed since 2026-11-23 whose attacks or
// Abilities scripts/custom-sets/engine-check.mjs flagged. Each card's text is its published text, read from
// fixtures/customhb-live-2026-12-16.json (the user's set as served by ptcg-sim.onrender.com), never retyped.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createGameState, createPlayerZones } from '../state.mjs';
import { createCard } from '../cards.mjs';
import { createRng } from '../rng.mjs';
import { applyCommand } from '../reduce.mjs';
import { inPlayView } from '../reduce/shared.mjs';
import { computeEffectiveRetreatCost } from '../reduce/retreat.mjs';
import { listConditions } from '../rules/special-conditions.mjs';

const FIXTURE = JSON.parse(fs.readFileSync(new URL('./fixtures/customhb-live-2026-12-16.json', import.meta.url), 'utf8'));
const CARDS = new Map(FIXTURE.cards.map((c) => [c.localId, c]));

let nextId = 1;
const STAGE = { Stage1: 'Stage 1', Stage2: 'Stage 2' };
/** A Pokémon built from the fixture card HB `localId`; attack costs are dropped unless `keepCost`. */
function hb(localId, extra = {}, { keepCost = false } = {}) {
  const c = CARDS.get(localId);
  assert.ok(c, `fixture has HB ${localId}`);
  return createCard({
    instanceId: nextId++,
    name: c.name,
    supertype: 'Pokémon',
    stage: STAGE[c.stage] || c.stage,
    evolvesFrom: c.evolveFrom,
    hp: c.hp,
    types: c.types,
    retreatCost: Array(c.retreat || 0).fill('Colorless'),
    weaknesses: c.weaknesses || [],
    resistances: c.resistances || [],
    abilities: (c.abilities || []).map((a) => ({ type: a.type || 'Ability', name: a.name, text: a.effect })),
    attacks: (c.attacks || []).map((a) => ({ name: a.name, cost: keepCost ? a.cost : [], damage: String(a.damage ?? ''), text: a.effect })),
    ...extra,
  });
}
const mon = (name, extra = {}) =>
  createCard({ instanceId: nextId++, name, supertype: 'Pokémon', stage: 'Basic', hp: 300, types: ['Colorless'], ...extra });
const trainer = (name, subtype, extra = {}) =>
  createCard({ instanceId: nextId++, name, supertype: 'Trainer', subtypes: [subtype], type: subtype, trainerType: subtype, ...extra });
const energy = (type, host = null, extra = {}) =>
  createCard({
    instanceId: nextId++,
    name: `Basic ${type} Energy`,
    supertype: 'Energy',
    subtypes: ['Basic'],
    energyType: type,
    attachedTo: host?.instanceId ?? null,
    ...extra,
  });
const special = (name, provides, host = null) =>
  createCard({
    instanceId: nextId++,
    name,
    supertype: 'Energy',
    subtypes: ['Special'],
    energyType: provides,
    text: `As long as this card is attached to a Pokémon, it provides {C} Energy.`,
    attachedTo: host?.instanceId ?? null,
  });

function game({ p1 = [], p2 = [], p1Bench = [], p2Bench = [], turn = 5 } = {}) {
  const state = createGameState({ gameId: 'customhb-dec', seed: 3, rulesEnabled: true });
  for (const id of ['p1', 'p2']) {
    state.players[id] = { playerId: id, username: id, zones: createPlayerZones(), flags: {} };
    for (let i = 0; i < 6; i++) state.players[id].zones.prizes.push(mon(`${id} prize ${i}`));
    for (let i = 0; i < 10; i++) state.players[id].zones.deck.push(trainer(`${id} deck ${i}`, 'Item'));
    for (let i = 0; i < 3; i++) state.players[id].zones.hand.push(trainer(`${id} hand ${i}`, 'Item'));
  }
  state.players.p1.zones.active.push(...p1);
  state.players.p2.zones.active.push(...(p2.length ? p2 : [mon('Defender', { hp: 400 })]));
  state.players.p1.zones.bench.push(...p1Bench);
  state.players.p2.zones.bench.push(...p2Bench);
  state.turn = { player: 'p1', number: turn, phase: 'main' };
  return state;
}

const run = (state, type, playerId, payload, seed = 3) => applyCommand(state, { type, playerId, payload }, createRng(seed));
const attack = (state, index = 0, seed = 3, player = 'p1') => run(state, 'attack', player, { attackIndex: index }, seed);
const use = (state, holder, player = 'p1') => run(state, 'useAbility', player, { instanceId: holder.instanceId, abilityIndex: 0 });
function resolveAll(res, pick = (pc) => pc.options.slice(0, Math.max(pc.min ?? 1, 1)).map((o) => o.instanceId)) {
  let n = 0;
  while (res && !res.error && res.state.pendingChoice && n++ < 30) {
    const pc = res.state.pendingChoice;
    res = run(res.state, 'resolveChoice', pc.player, { choiceId: pc.choiceId, selection: pick(pc) }, 4);
  }
  return res;
}
const all = (pc) => pc.options.slice(0, pc.max ?? pc.options.length).map((o) => o.instanceId);
const zone = (state, pid, z) => state.players[pid].zones[z];
const byId = (state, id) => {
  for (const pid of ['p1', 'p2']) for (const z of Object.keys(state.players[pid].zones)) {
    const card = state.players[pid].zones[z].find((c) => c.instanceId === id);
    if (card) return { card, zone: z, pid };
  }
  return null;
};
const attachedTo = (state, pid, host) =>
  [...zone(state, pid, 'active'), ...zone(state, pid, 'bench')].filter((c) => c.attachedTo === host.instanceId);
const names = (cards) => cards.map((c) => c.name);
const damageOf = (state, card) => byId(state, card.instanceId)?.card.damage || 0;
const endTurn = (state, player) => run(state, 'pass', player, {});

// ── Attacks ─────────────────────────────────────────────────────────────────────────────────────

test('HB 460 Tauros Stampede: +10 for each Pokémon with "Tauros" in its name in play', () => {
  const tauros = hb('460');
  const state = game({ p1: [tauros], p1Bench: [mon('Paldean Tauros')], p2Bench: [mon('Tauros')] });
  const res = resolveAll(attack(state));
  assert.equal(damageOf(res.state, state.players.p2.zones.active[0]), 70 + 30);
});

test('HB 1050 Hoopa GX Wormhole GX: all Energy on the opponent\'s Active go to the Lost Zone', () => {
  const def = mon('Defender', { hp: 400 });
  const state = game({ p1: [hb('1050')], p2: [def, energy('Fire', def), energy('Water', def)] });
  const res = resolveAll(attack(state, 2));
  assert.deepEqual(attachedTo(res.state, 'p2', def), []);
  assert.equal(zone(res.state, 'p2', 'lostZone').length, 2);
});

test('HB 1320 Archaludon Gathering Storm: top 8 discarded, Basic Energy among them attach to a Benched {N}', () => {
  const dragon = mon('Dragon Bench', { types: ['Dragon'] });
  const state = game({ p1: [hb('1320')], p1Bench: [mon('Plain Bench'), dragon] });
  state.players.p1.zones.deck.unshift(energy('Metal'), trainer('Junk', 'Item'), energy('Lightning'));
  const res = resolveAll(attack(state, 1));
  assert.deepEqual(names(attachedTo(res.state, 'p1', dragon)).sort(), ['Basic Lightning Energy', 'Basic Metal Energy']);
  assert.equal(zone(res.state, 'p1', 'deck').length, 13 - 8);
});

test('HB 1267 Aerodactyl GX Ancient Power GX: devolved Benched Pokémon top cards to the Lost Zone, 100 per devolve', () => {
  // The Basic is the root; its Evolution card is attached to it.
  const basic = mon('Rockling', { stage: 'Basic' });
  const evo = mon('Rockstar', { stage: 'Stage 1', evolvesFrom: 'Rockling', attachedTo: basic.instanceId });
  const target = mon('Target');
  const state = game({ p1: [hb('1267')], p1Bench: [basic, evo], p2Bench: [target] });
  const res = resolveAll(attack(state, 1), (pc) =>
    pc.options.some((o) => o.name === 'Target') ? [target.instanceId] : pc.options.map((o) => o.instanceId)
  );
  assert.deepEqual(names(zone(res.state, 'p1', 'lostZone')), ['Rockstar']);
  assert.equal(damageOf(res.state, target), 100);
  // Two devolves, both hits on the same Pokémon (the text never asks for different ones).
  const b1 = mon('Rock A');
  const e1 = mon('Rock A2', { stage: 'Stage 1', attachedTo: b1.instanceId });
  const b2 = mon('Rock B');
  const e2 = mon('Rock B2', { stage: 'Stage 1', attachedTo: b2.instanceId });
  const lone = mon('Lone', { hp: 400 });
  const twice = resolveAll(attack(game({ p1: [hb('1267')], p1Bench: [b1, e1, b2, e2], p2Bench: [lone] }), 1), (pc) =>
    pc.options.some((o) => o.name === 'Lone') ? [lone.instanceId] : pc.options.map((o) => o.instanceId)
  );
  assert.equal(damageOf(twice.state, lone), 200);
});

test('HB 1273 Coalossal VMAX Eruption Shot: up to 4 top cards to the Lost Zone, 30 each', () => {
  const state = game({ p1: [hb('1273')] });
  const most = (pc) => [(pc.options.find((o) => o.name === 'Put 4') || pc.options.find((o) => /yes/i.test(o.name)) || pc.options[0]).instanceId];
  const res = resolveAll(attack(state), most);
  assert.equal(zone(res.state, 'p1', 'lostZone').length, 4);
  assert.equal(damageOf(res.state, state.players.p2.zones.active[0]), 120);
});

test('HB 076 Drilbur Dig Up: the bottom card of the deck goes to hand', () => {
  const state = game({ p1: [hb('076')] });
  const bottom = state.players.p1.zones.deck.at(-1);
  const res = resolveAll(attack(state));
  assert.ok(zone(res.state, 'p1', 'hand').some((c) => c.instanceId === bottom.instanceId));
});

test('HB 826 Dwebble Retreat: next turn it takes 30 less, and being attacked switches it out', () => {
  const dwebble = hb('826');
  const state = game({ p1: [dwebble], p1Bench: [mon('Swap In')], p2: [mon('Hitter', { attacks: [{ name: 'Hit', cost: [], damage: '80', text: '' }] })] });
  let res = resolveAll(attack(state));
  res = resolveAll(endTurn(res.state, 'p1'));
  res = resolveAll(attack(res.state, 0, 3, 'p2'));
  assert.equal(damageOf(res.state, dwebble), 50);
  assert.equal(zone(res.state, 'p1', 'active').find((c) => !c.attachedTo)?.name, 'Swap In');
});

test('HB 1294 Hoopa ex Ring Around The Rosie: each player switches, the opponent first', () => {
  const state = game({ p1: [hb('1294')], p1Bench: [mon('Mine')], p2Bench: [mon('Theirs')] });
  const res = resolveAll(attack(state));
  assert.equal(zone(res.state, 'p1', 'active').find((c) => !c.attachedTo).name, 'Mine');
  assert.equal(zone(res.state, 'p2', 'active').find((c) => !c.attachedTo).name, 'Theirs');
});

test('HB 1242 Lycanroc GX Bite Marks GX: 1 counter on a Benched Pokémon per counter on the opponent\'s Pokémon', () => {
  const def = mon('Defender', { hp: 400, damage: 50 });
  const bench = mon('OppBench', { damage: 20 });
  const target = mon('Target');
  const state = game({ p1: [hb('1242')], p2: [def], p2Bench: [bench, target] });
  const res = resolveAll(attack(state, 1), (pc) => [pc.options.find((o) => o.name === 'Target')?.instanceId ?? pc.options[0].instanceId]);
  assert.equal(damageOf(res.state, target), 70);
  // "You may place": picking nothing stops the placement.
  const fresh = mon('Fresh');
  const declined = resolveAll(attack(game({ p1: [hb('1242')], p2: [mon('Defender', { hp: 400, damage: 50 })], p2Bench: [fresh] }), 1), (pc) => [
    pc.options.find((o) => o.name === 'Done').instanceId,
  ]);
  assert.equal(damageOf(declined.state, fresh), 0);
  assert.equal(declined.state.pendingChoice, null);
});

test('HB 1322 Hisuian Voltorb Cheerful Charge: going second, first turn, a Basic Energy to each of 2 Benched Pokémon', () => {
  const a = mon('A');
  const b = mon('B');
  const state = game({ p1: [hb('1322')], p1Bench: [a, b], turn: 2 });
  state.turn.player = 'p2';
  state.players.p2.zones.active = [hb('1322')];
  state.players.p2.zones.bench = [a, b];
  state.players.p1.zones.active = [mon('Defender', { hp: 400 })];
  state.players.p1.zones.bench = [];
  state.players.p2.zones.deck.push(energy('Grass'), energy('Lightning'));
  const res = resolveAll(attack(state, 0, 3, 'p2'), all);
  assert.equal(attachedTo(res.state, 'p2', a).length, 1);
  assert.equal(attachedTo(res.state, 'p2', b).length, 1);
  // A later turn: the attack cannot be used.
  const late = structuredClone(state);
  late.turn.number = 4;
  const lateRes = attack(late, 0, 3, 'p2');
  assert.ok(lateRes.error || lateRes.events.some((e) => e.type === 'attackConditionFailed'));
  assert.equal(attachedTo(resolveAll(lateRes).state ?? late, 'p2', a).length, 0);
});

test('HB 737 Regieleki V Rising Voltage: Paralyzed only with a Special Energy attached', () => {
  const eleki = hb('737');
  const with_ = game({ p1: [eleki, special('Electric Energy', 'Lightning', eleki)] });
  const res = resolveAll(attack(with_, 1));
  assert.ok(listConditions(zone(res.state, 'p2', 'active')[0]).includes('Paralyzed'));
  const plain = hb('737');
  const without = resolveAll(attack(game({ p1: [plain, energy('Lightning', plain)] }), 1));
  assert.ok(!listConditions(zone(without.state, 'p2', 'active')[0]).includes('Paralyzed'));
});

test('HB 521 Mega Zeraora ex Plasma Fists: the opponent\'s Active is {L} type during their next turn', () => {
  const def = mon('Defender', { hp: 400, types: ['Water'] });
  const state = game({ p1: [hb('521')], p2: [def] });
  let res = resolveAll(attack(state));
  res = resolveAll(endTurn(res.state, 'p1'));
  const view = inPlayView(res.state, byId(res.state, def.instanceId).card);
  assert.deepEqual(view.types, ['Lightning']);
});

test('HB 147 Aggron V Heavy Slam: +10 for each 10 more max HP than the opponent\'s Active', () => {
  // Aggron V 200 HP vs a 160 HP Active: 4 steps of 10, so 100 + 40.
  const target = mon('Target', { hp: 160 });
  const res = resolveAll(attack(game({ p1: [hb('147')], p2: [target] }), 1));
  assert.equal(damageOf(res.state, target), 140);
  const bigger = mon('Bigger', { hp: 250 });
  const none = resolveAll(attack(game({ p1: [hb('147')], p2: [bigger] }), 1));
  assert.equal(damageOf(none.state, bigger), 100);
});

test('HB 792 Archaludon Extended Arms: choosing no damage now adds 50 next turn', () => {
  const arch = hb('792');
  const def = mon('Defender', { hp: 900 });
  const state = game({ p1: [arch], p2: [def] });
  const answer = (word) => (pc) => [pc.options.find((o) => o.name.startsWith(word)).instanceId];
  let res = resolveAll(attack(state, 1), answer('Yes'));
  const first = damageOf(res.state, def);
  res = resolveAll(endTurn(res.state, 'p1'));
  res = resolveAll(endTurn(res.state, 'p2'));
  res = resolveAll(attack(res.state, 1), answer('No'));
  assert.deepEqual([first, damageOf(res.state, def) - first], [0, 180]);
});

test('HB 1280 Metagross X-Beam: before attacking, may discard a Special Energy from the opponent\'s Active', () => {
  const def = mon('Defender', { hp: 400 });
  const sp = special('Jet Energy', 'Colorless', def);
  const state = game({ p1: [hb('1280')], p2: [def, sp] });
  const res = resolveAll(attack(state, 1));
  assert.ok(zone(res.state, 'p2', 'discard').some((c) => c.instanceId === sp.instanceId));
});

test('HB 579 Normal Forme Deoxys Taunt: the opponent\'s Active cannot use attacks that do no damage next turn', () => {
  const def = mon('Defender', { hp: 400, attacks: [{ name: 'Growl', cost: [], damage: '', text: 'Draw a card.' }, { name: 'Hit', cost: [], damage: '10', text: '' }] });
  const state = game({ p1: [hb('579')], p2: [def] });
  let res = resolveAll(attack(state));
  res = resolveAll(endTurn(res.state, 'p1'));
  assert.ok(attack(res.state, 0, 3, 'p2').error, 'Growl blocked');
  assert.equal(attack(res.state, 1, 3, 'p2').error ?? null, null);
});

test('HB 581 Defense Forme Deoxys Adaptation: the opponent\'s top card becomes a Prize; nothing at 6 Prizes', () => {
  const state = game({ p1: [hb('581')] });
  state.players.p2.zones.prizes.pop();
  const top = state.players.p2.zones.deck[0];
  const res = resolveAll(attack(state, 2));
  assert.equal(zone(res.state, 'p2', 'prizes').length, 6);
  assert.ok(zone(res.state, 'p2', 'prizes').some((c) => c.instanceId === top.instanceId));
  const fullState = game({ p1: [hb('581')] });
  const fullTop = fullState.players.p2.zones.deck[0];
  const full = resolveAll(attack(fullState, 2));
  assert.ok(full.events.some((e) => e.type === 'attackConditionFailed'));
  assert.ok(!zone(full.state, 'p2', 'prizes').some((c) => c.instanceId === fullTop.instanceId));
});

test('HB 1309 Mimikyu GX Copycat GX: the cards on an opponent\'s Benched Pokémon move to 1 of your Benched Pokémon', () => {
  const theirs = mon('Theirs');
  const tool = trainer('Choice Band', 'Pokémon Tool', { attachedTo: theirs.instanceId });
  const e = energy('Fire', theirs);
  const mine = mon('Mine');
  const state = game({ p1: [hb('1309')], p1Bench: [mine], p2Bench: [theirs, tool, e] });
  const res = resolveAll(attack(state, 1));
  assert.deepEqual(names(attachedTo(res.state, 'p1', mine)).sort(), ['Basic Fire Energy', 'Choice Band']);
});

test('HB 1158 Decidueye Poltergeist: a Tool on the opponent\'s Active goes to the Lost Zone', () => {
  const def = mon('Defender', { hp: 400 });
  const tool = trainer('Choice Band', 'Pokémon Tool', { attachedTo: def.instanceId });
  const state = game({ p1: [hb('1158')], p2: [def, tool] });
  const res = resolveAll(attack(state));
  assert.ok(zone(res.state, 'p2', 'lostZone').some((c) => c.instanceId === tool.instanceId));
});

test('HB 177 Banette ex Poltergeist: 50 for each Trainer the opponent played last turn', () => {
  const state = game({ p1: [hb('177')] });
  state.turn = { player: 'p2', number: 4, phase: 'main' };
  state.players.p2.zones.active = [mon('Defender', { hp: 400 })];
  let s = state;
  for (const card of [...s.players.p2.zones.hand]) {
    const r = run(s, 'playTrainer', 'p2', { instanceId: card.instanceId });
    if (!r.error) s = resolveAll(r).state;
  }
  s = resolveAll(endTurn(s, 'p2')).state;
  const played = 3;
  const res = resolveAll(attack(s, 1));
  assert.equal(damageOf(res.state, s.players.p2.zones.active[0]), 50 * played);
});

test('HB 1306 Slowbro Open Book: +20 for each {P} Energy among the revealed Prizes', () => {
  const state = game({ p1: [hb('1306')] });
  state.players.p1.zones.prizes.splice(0, 2, energy('Psychic'), energy('Psychic'));
  const res = resolveAll(attack(state, 1));
  assert.equal(damageOf(res.state, state.players.p2.zones.active[0]), 70 + 40);
});

test('HB 1099 Wartortle Free Diving: up to 3 Basic {W} Energy from the discard pile to hand', () => {
  const state = game({ p1: [hb('1099')] });
  state.players.p1.zones.discard.push(energy('Water'), energy('Water'), energy('Fire'));
  const res = resolveAll(attack(state), all);
  assert.equal(zone(res.state, 'p1', 'hand').filter((c) => c.name === 'Basic Water Energy').length, 2);
});

test('HB 1288 Wailord ex Gulp: Energy and Tools of a Benched Pokémon move here, then that Pokémon is discarded', () => {
  const wailord = hb('1288');
  const bench = mon('Snack');
  const tool = trainer('Choice Band', 'Pokémon Tool', { attachedTo: bench.instanceId });
  const state = game({ p1: [wailord], p1Bench: [bench, energy('Water', bench), tool] });
  const res = resolveAll(attack(state));
  assert.deepEqual(names(attachedTo(res.state, 'p1', wailord)).sort(), ['Basic Water Energy', 'Choice Band']);
  assert.ok(zone(res.state, 'p1', 'discard').some((c) => c.instanceId === bench.instanceId));
  // Wailord already holds a Tool: the Benched Pokémon's Tool is discarded with it, not doubled up.
  const holder = hb('1288');
  const ownTool = trainer('Rocky Helmet', 'Pokémon Tool', { attachedTo: holder.instanceId });
  const snack = mon('Snack');
  const extra = trainer('Choice Band', 'Pokémon Tool', { attachedTo: snack.instanceId });
  const full = resolveAll(attack(game({ p1: [holder, ownTool], p1Bench: [snack, extra] })));
  assert.deepEqual(names(attachedTo(full.state, 'p1', holder)), ['Rocky Helmet']);
  assert.ok(zone(full.state, 'p1', 'discard').some((c) => c.instanceId === extra.instanceId));
});

// ── Abilities ───────────────────────────────────────────────────────────────────────────────────

test('HB 578 Arceus V Multitype: its type follows the most recently attached Energy', () => {
  const arceus = hb('578');
  const fire = energy('Fire');
  const state = game({ p1: [arceus] });
  state.players.p1.zones.hand.push(fire);
  const res = run(state, 'attachCard', 'p1', { instanceId: fire.instanceId, targetInstanceId: arceus.instanceId });
  assert.deepEqual(inPlayView(res.state, byId(res.state, arceus.instanceId).card).types, ['Fire']);
});

test('HB 460 Tauros Reckless: Confused attacks do 20 more', () => {
  const tauros = hb('460', { specialCondition: 'Confused' });
  const def = mon('Defender', { hp: 400 });
  for (let seed = 1; seed <= 12; seed++) {
    nextId = 1000;
    const state = game({ p1: [{ ...tauros }], p2: [{ ...def }] });
    const res = resolveAll(attack(state, 0, seed));
    const heads = (res.events || []).some((e) => /coin/i.test(e.type) && (e.face === 'heads' || e.result === 'heads' || e.heads === true));
    // Stampede 70, +10 for itself (a Pokémon with "Tauros" in its name), +20 Reckless.
    if (heads) {
      assert.equal(res.state.players.p2.zones.active[0].damage, 100);
      const calm = resolveAll(attack(game({ p1: [hb('460')], p2: [mon('Defender', { hp: 400 })] })));
      return assert.equal(calm.state.players.p2.zones.active[0].damage, 80);
    }
  }
  assert.fail('no heads in 12 seeds');
});

test('HB 113 Galarian Moltres Berserk: under 40 HP, search up to 3 {D} Energy and attach them to it', () => {
  const moltres = hb('113', { damage: 90 });
  const state = game({ p1: [moltres] });
  state.players.p1.zones.deck.push(energy('Darkness'), energy('Darkness'), energy('Darkness'));
  const res = resolveAll(use(state, moltres), all);
  assert.equal(attachedTo(res.state, 'p1', moltres).length, 3);
  const healthy = hb('113', { damage: 80 });
  assert.match(use(game({ p1: [healthy] }), healthy).error || '', /less than 40 HP/);
});

test('HB 445 Mega Gengar ex Shadowy Concealment: a {D} Pokémon KO\'d by a Pokémon ex gives 1 fewer Prize', () => {
  const victim = mon('Victim', { hp: 50, types: ['Darkness'] });
  const exAttacker = mon('Big ex', { name: 'Big ex', attacks: [{ name: 'Hit', cost: [], damage: '100', text: '' }] });
  const state = game({ p1: [exAttacker], p2: [victim], p2Bench: [hb('445')] });
  state.players.p1.zones.active[0].name = 'Bigmon ex';
  const res = resolveAll(attack(state));
  assert.equal(zone(res.state, 'p2', 'prizes').length, 6);
  assert.equal(zone(res.state, 'p1', 'prizes').length, 6);
});

test('HB 554 Giratina V Lost Luster: with 8 cards in the Lost Zone, your Pokémon have no Retreat Cost', () => {
  const giratina = hb('554');
  const state = game({ p1: [giratina] });
  for (let i = 0; i < 8; i++) state.players.p1.zones.lostZone.push(trainer(`lost ${i}`, 'Item'));
  assert.equal(computeEffectiveRetreatCost(state, giratina, 'p1'), 0);
});

test('HB 074 Charmeleon Heat Up: attaching a {R} Energy from hand draws a card', () => {
  const charmeleon = hb('074');
  const fire = energy('Fire');
  const state = game({ p1: [charmeleon] });
  state.players.p1.zones.hand.push(fire);
  const res = resolveAll(run(state, 'attachCard', 'p1', { instanceId: fire.instanceId, targetInstanceId: charmeleon.instanceId }));
  assert.equal(zone(res.state, 'p1', 'hand').length, 4);
  const other = hb('074');
  const water = energy('Water');
  const plain = game({ p1: [other] });
  plain.players.p1.zones.hand.push(water);
  const none = resolveAll(run(plain, 'attachCard', 'p1', { instanceId: water.instanceId, targetInstanceId: other.instanceId }));
  assert.equal(zone(none.state, 'p1', 'hand').length, 3);
});

test('HB 1172 Lampent Lost And Found: a Tool from hand to the Lost Zone, then draw 2', () => {
  const lampent = hb('1172');
  const state = game({ p1: [lampent] });
  state.players.p1.zones.hand.push(trainer('Choice Band', 'Pokémon Tool'));
  const res = resolveAll(use(state, lampent));
  assert.deepEqual(names(zone(res.state, 'p1', 'lostZone')), ['Choice Band']);
  assert.equal(zone(res.state, 'p1', 'hand').length, 5);
  // No Tool in hand: an Item cannot pay, so nothing is drawn.
  const bare = hb('1172');
  const none = resolveAll(use(game({ p1: [bare] }), bare));
  assert.equal(zone(none.state, 'p1', 'hand').length, 3);
});

test('HB 1284 Lileep Storm Draw: damaged by a {W} Pokémon, draw a card', () => {
  const lileep = hb('1284');
  const state = game({ p1: [mon('Mine')], p2: [lileep] });
  state.players.p1.zones.active = [mon('Splasher', { types: ['Water'], attacks: [{ name: 'Splash', cost: [], damage: '10', text: '' }] })];
  const res = resolveAll(attack(state));
  assert.equal(zone(res.state, 'p2', 'hand').length, 4);
});

test('HB 1093 Venusaur VMAX Gigantamax Growth: +10 HP for each Basic {G} Energy attached', () => {
  // Venusaur VMAX (230 HP) with 2 Basic {G} Energy is 250 HP: a 240-damage hit does not Knock It Out.
  const venu = hb('1093');
  const hitter = mon('Hitter', { attacks: [{ name: 'Hit', cost: [], damage: '240', text: '' }] });
  const state = game({ p1: [hitter], p2: [venu, energy('Grass', venu), energy('Grass', venu)], p2Bench: [mon('Next')] });
  const res = resolveAll(attack(state));
  assert.equal(byId(res.state, venu.instanceId).zone, 'active');
  assert.equal(damageOf(res.state, venu), 240);
  // With one Energy (240 HP) the same hit Knocks It Out.
  const thin = hb('1093');
  const ko = resolveAll(attack(game({ p1: [hitter], p2: [thin, energy('Grass', thin)], p2Bench: [mon('Next')] })));
  assert.equal(byId(ko.state, thin.instanceId).zone, 'discard');
});

test('HB 1324 Hisuian Electrode V Aftermath: Knocked Out → 4 damage counters on the attacker', () => {
  const electrode = hb('1324', { hp: 140, damage: 130 });
  const hitter = mon('Hitter', { attacks: [{ name: 'Hit', cost: [], damage: '20', text: '' }] });
  const state = game({ p1: [hitter], p2: [electrode], p2Bench: [mon('Next')] });
  const res = resolveAll(attack(state));
  assert.equal(damageOf(res.state, hitter), 40);
});

for (const id of ['144', '145']) {
  test(`HB ${id} Armored Draw: damaged in the Active Spot by an opponent's attack, draw a card`, () => {
    const holder = hb(id, { hp: 300 });
    const state = game({ p1: [mon('Hitter', { attacks: [{ name: 'Hit', cost: [], damage: '10', text: '' }] })], p2: [holder] });
    const res = resolveAll(attack(state));
    // 3 in hand, +1 Armored Draw, +1 for the start of the opponent's turn.
    assert.equal(zone(res.state, 'p2', 'hand').length, 5);
  });
}

test('HB 1190 Mega Heatran ex Burning Bargain: an Energy from hand to the Lost Zone Burns the opponent\'s Active', () => {
  const heatran = hb('1190');
  const state = game({ p1: [heatran] });
  state.players.p1.zones.hand.push(energy('Fire'));
  const res = resolveAll(use(state, heatran));
  assert.deepEqual(names(zone(res.state, 'p1', 'lostZone')), ['Basic Fire Energy']);
  assert.ok(listConditions(zone(res.state, 'p2', 'active')[0]).includes('Burned'));
});

test('HB 756 Mega Lucario Z ex Nimble: with any Energy attached it has no Retreat Cost', () => {
  const lucario = hb('756');
  const state = game({ p1: [lucario, energy('Metal', lucario)] });
  assert.equal(computeEffectiveRetreatCost(state, lucario, 'p1'), 0);
  const bare = hb('756');
  assert.equal(computeEffectiveRetreatCost(game({ p1: [bare] }), bare, 'p1'), 2);
});

test('HB 757 Mega Absol Z ex Mercy Killing: Knocks Out an opponent\'s Active with 30 HP or less', () => {
  const absol = hb('757');
  const def = mon('Weak', { hp: 100, damage: 70 });
  const state = game({ p1: [absol], p2: [def], p2Bench: [mon('Next')] });
  const res = resolveAll(use(state, absol));
  assert.ok(zone(res.state, 'p2', 'discard').some((c) => c.instanceId === def.instanceId));
  const again = hb('757');
  assert.match(use(game({ p1: [again], p2: [mon('Strong', { hp: 100, damage: 60 })] }), again).error || '', /30 HP or less/);
});

test('HB 1158 Decidueye Ghostly Gambit: in the Active Spot, Knocked Out Pokémon go to the Lost Zone', () => {
  const dec = hb('1158', { attacks: [{ name: 'Hit', cost: [], damage: '200', text: '' }] });
  const def = mon('Defender', { hp: 100 });
  const e = energy('Fire', def);
  const state = game({ p1: [dec], p2: [def, e], p2Bench: [mon('Next')] });
  const res = resolveAll(attack(state));
  assert.deepEqual(names(zone(res.state, 'p2', 'lostZone')).sort(), ['Basic Fire Energy', 'Defender']);
  // On the Bench it does nothing: the Knocked Out Pokémon is discarded as usual.
  const hitter = mon('Hitter', { attacks: [{ name: 'Hit', cost: [], damage: '200', text: '' }] });
  const other = mon('Other', { hp: 100 });
  const benched = resolveAll(attack(game({ p1: [hitter], p1Bench: [hb('1158')], p2: [other], p2Bench: [mon('Next')] })));
  assert.equal(byId(benched.state, other.instanceId).zone, 'discard');
});

test('HB 1312 Kyurem VMAX Glaciated World: discard the top card; a {W} Energy attaches to 1 of your Pokémon', () => {
  const kyurem = hb('1312');
  const state = game({ p1: [kyurem] });
  state.players.p1.zones.deck.unshift(energy('Water'));
  const res = resolveAll(use(state, kyurem));
  assert.equal(attachedTo(res.state, 'p1', kyurem).length, 1);
  const miss = hb('1312');
  const missState = game({ p1: [miss] });
  missState.players.p1.zones.deck.unshift(energy('Fire'));
  const missed = resolveAll(use(missState, miss));
  assert.equal(attachedTo(missed.state, 'p1', miss).length, 0);
  assert.deepEqual(names(zone(missed.state, 'p1', 'discard')), ['Basic Fire Energy']);
});

test('HB 1292 Mega Slowbro ex Slow Start: evolving into it draws 2 per Prize the opponent has taken', () => {
  const slowpoke = mon('Slowpoke', { hp: 70 });
  const slowbro = hb('1292');
  const state = game({ p1: [slowpoke] });
  state.players.p2.zones.prizes.splice(0, 2);
  state.players.p1.zones.hand.push(slowbro);
  state.players.p1.zones.active[0].turnPlayed = 1;
  const res = resolveAll(run(state, 'attachCard', 'p1', { instanceId: slowbro.instanceId, targetInstanceId: slowpoke.instanceId }));
  assert.equal(res.error ?? null, null);
  assert.equal(zone(res.state, 'p1', 'hand').length, 3 + 4);
  // Under an Ability lock (Galarian Weezing Neutralizing Gas, HB 406 text) nothing is drawn.
  const gas = mon('Galarian Weezing', {
    abilities: [{ type: 'Ability', name: 'Neutralizing Gas', text: "As long as this Pokémon is in your Active slot, your opponent's Pokémon have no Abilities." }],
  });
  const lockedBase = mon('Slowpoke', { hp: 70 });
  const lockedEvo = hb('1292');
  const locked = game({ p1: [lockedBase], p2: [gas] });
  locked.players.p2.zones.prizes.splice(0, 2);
  locked.players.p1.zones.hand.push(lockedEvo);
  const quiet = resolveAll(run(locked, 'attachCard', 'p1', { instanceId: lockedEvo.instanceId, targetInstanceId: lockedBase.instanceId }));
  assert.equal(zone(quiet.state, 'p1', 'hand').length, 3);
});

test('HB 1289 Slowbro Suspicious Tail: heads count as tails and tails as heads', () => {
  const slowbro = hb('1289');
  const flipper = mon('Flipper', { attacks: [{ name: 'Coin', cost: [], damage: '', text: 'Flip a coin. If heads, draw 3 cards.' }] });
  for (let seed = 1; seed <= 12; seed++) {
    const state = game({ p1: [flipper], p1Bench: [slowbro] });
    const res = resolveAll(attack(state, 0, seed));
    const face = res.events.find((e) => e.type === 'coinFlipped' || e.type === 'attackCoinFlipped');
    if (!face) continue;
    const drew = zone(res.state, 'p1', 'hand').length > 3;
    const raw = face.face ?? face.results?.[0];
    return assert.equal(drew, raw === 'tails', `raw flip ${raw}`);
  }
  assert.fail('no coin flip seen');
});

test('HB 1154 Drizzile Secret Strategy: with less Energy than the opponent\'s Active, its attacks do 30 more', () => {
  const drizzile = hb('1154');
  const def = mon('Defender', { hp: 400 });
  const state = game({ p1: [drizzile], p2: [def, energy('Fire', def), energy('Fire', def)] });
  const res = resolveAll(attack(state, 1));
  assert.equal(damageOf(res.state, def), 60);
  // Equal Energy: no bonus.
  const even = hb('1154');
  const evenDef = mon('Defender', { hp: 400 });
  const flat = resolveAll(attack(game({ p1: [even, energy('Water', even)], p2: [evenDef, energy('Fire', evenDef)] }), 1));
  assert.equal(damageOf(flat.state, evenDef), 30);
});

// ── Trainers ────────────────────────────────────────────────────────────────────────────────────

test('HB 1185 Tool Scrapper: discards up to 1 Pokémon Tool, either side', () => {
  const printed = FIXTURE.trainers.find((t) => t.localId === '1185');
  const scrapper = trainer(printed.name, 'Item', { text: printed.effect, effect: printed.effect });
  const def = mon('Defender', { hp: 400 });
  const theirs = trainer('Choice Band', 'Pokémon Tool', { attachedTo: def.instanceId });
  const own = mon('Mine');
  const mine = trainer('Rocky Helmet', 'Pokémon Tool', { attachedTo: own.instanceId });
  const state = game({ p1: [own, mine], p2: [def, theirs] });
  state.players.p1.zones.hand.push(scrapper);
  let res = run(state, 'playTrainer', 'p1', { instanceId: scrapper.instanceId });
  assert.equal(res.state.pendingChoice.max, 1);
  res = resolveAll(res, () => [theirs.instanceId]);
  assert.ok(zone(res.state, 'p2', 'discard').some((c) => c.instanceId === theirs.instanceId));
  assert.ok(attachedTo(res.state, 'p1', own).some((c) => c.instanceId === mine.instanceId));
});
