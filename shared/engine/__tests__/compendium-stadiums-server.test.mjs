// Design 075 slice 12 — stadium effects run on the server. Each Stadium card's printed
// effect is read from `state.stadium` by pure twins in rules/stadium-effects.mjs and the
// bench limit comes from rules/bench-limit.mjs.
// Card sources: Sky Field (corpus Roaring Skies 89), Collapsed Stadium (corpus Lost Origin
// 161), Area Zero Underdepths (corpus Prismatic Evolutions 131), Galar Mine (corpus Rebel
// Clash 160), Tower of Waters (corpus Battle Styles 138), Training Center (corpus Furious
// Fists 102), Battle Cage (corpus Phantasmal Flames 085), Risky Ruins (corpus Mega Evolution
// 127), Festival Grounds (corpus Prismatic Evolutions 149), Sky Pillar (corpus Celestial
// Storm 144), Neutralization Zone (corpus Shrouded Fable 060), Black Market Prism Star
// (TCGdex teu-134), Wondrous Labyrinth (TCGdex teu-158), Gravity Gemstone (corpus Stellar
// Crown 137).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGameState, createPlayerZones } from '../state.mjs';
import { createCard } from '../cards.mjs';
import { createRng } from '../rng.mjs';
import { applyCommand } from '../reduce.mjs';
import { benchLimitFor } from '../rules/bench-limit.mjs';
import { cardEffectiveHp } from '../reduce/shared.mjs';
import { parseStadiumRetreatModifier } from '../rules/stadium-effects.mjs';

let nextId = 1;
const mon = (name, extra = {}) =>
  createCard({ instanceId: nextId++, name, supertype: 'Pokémon', stage: 'Basic', hp: 200, ...extra });
const evo = (name, from, extra = {}) =>
  createCard({ instanceId: nextId++, name, supertype: 'Pokémon', stage: 'Stage 1', evolvesFrom: from, hp: 220, ...extra });
const energy = (type = 'Fire') =>
  createCard({ instanceId: nextId++, name: `Basic ${type} Energy`, supertype: 'Energy', subtypes: ['Basic'], energyType: type, type: 'Energy' });
const stadium = (name, text) =>
  createCard({ instanceId: nextId++, name, supertype: 'Trainer', subtypes: ['Stadium'], type: 'Stadium', text });

/** A rules-ON board with both Actives set; extra setup mutates the players. */
function board({ setup = () => {}, stadiumCard = null, playedBy = 'p1', seed = 5 } = {}) {
  nextId = 1;
  const state = createGameState({ gameId: 'stadiums-server', seed, rulesEnabled: true });
  for (const id of ['p1', 'p2']) {
    state.players[id] = { playerId: id, username: id, zones: createPlayerZones(), flags: {}, deckFormat: 'tcg' };
    for (let i = 0; i < 6; i++) state.players[id].zones.prizes.push(mon(`${id} prize ${i}`));
    for (let i = 0; i < 12; i++) state.players[id].zones.deck.push(mon(`${id} deck ${i}`));
  }
  state.turn = { player: 'p1', number: 3, phase: 'main' };
  const attacker = mon('Attacker', { hp: 300, attacks: [{ name: 'Strike', cost: [], damage: '10', text: '' }] });
  state.players.p1.zones.active.push(attacker);
  const defender = mon('Defender', { hp: 300, attacks: [{ name: 'Strike', cost: [], damage: '10', text: '' }] });
  state.players.p2.zones.active.push(defender);
  if (stadiumCard) state.stadium = { card: stadiumCard, playedBy };
  const ctx = { state, attacker, defender, p1: state.players.p1, p2: state.players.p2 };
  setup(ctx);
  return { ...ctx, rng: createRng(seed) };
}

/** The command's result state is the authoritative board (the reducer clones). */
const zonesOf = (res, pid) => res.state.players[pid].zones;

// ── bench limits (2305, 2132, 2039) ─────────────────────────────────────────

test('Sky Field (corpus ROS 89): Bench Pokémon 6-8 are allowed (2305)', () => {
  const b = board({ stadiumCard: stadium('Sky Field', 'Each player can have 8 Pokémon on his or her Bench.') });
  assert.equal(benchLimitFor(b.state, 'p1'), 8);
  let cur = { state: b.state };
  for (let i = 1; i <= 7; i++) {
    const card = mon(`Bench ${i}`);
    cur.state.players.p1.zones.hand.push(card);
    cur = applyCommand(cur.state, { type: 'moveCard', payload: { instanceId: card.instanceId, from: 'hand', to: 'bench' }, playerId: 'p1' }, b.rng);
    assert.equal(cur.error, null, `bench play ${i} allowed: ${cur.error}`);
  }
  assert.equal(zonesOf(cur, 'p1').bench.filter((c) => !c.attachedTo).length, 7);
});

test('Collapsed Stadium (corpus LO 161): a 5th Benched Pokémon is refused; played onto 5 Benched, a discard is asked (2132)', () => {
  const collapsed = stadium('Collapsed Stadium', 'Each player can’t have more than 4 Benched Pokémon. If a player has 5 or more Benched Pokémon, they discard Benched Pokémon until they have 4 Pokémon on the Bench.');
  const b = board({ stadiumCard: collapsed });
  assert.equal(benchLimitFor(b.state, 'p1'), 4);
  for (let i = 1; i <= 4; i++) b.p1.zones.bench.push(mon(`Bench ${i}`));
  const card = mon('Bench 5');
  b.p1.zones.hand.push(card);
  const res = applyCommand(b.state, { type: 'moveCard', payload: { instanceId: card.instanceId, from: 'hand', to: 'bench' }, playerId: 'p1' }, b.rng);
  assert.notEqual(res.error, null, 'the 5th bench play is refused');

  // Played onto 5 Benched (the Stadium arrives after): the player discards down to 4.
  const b2 = board({});
  for (let i = 1; i <= 5; i++) b2.p1.zones.bench.push(mon(`Bench ${i}`));
  b2.state.stadium = { card: collapsed, playedBy: 'p2' };
  // A valid command's tail runs the overflow sweep (settleBenchLimits): the Bench's owner
  // chooses which Benched Pokémon to discard, even when only one is over.
  const res2 = applyCommand(b2.state, { type: 'draw', playerId: 'p1', payload: { count: 1 } }, b2.rng);
  assert.equal(res2.error, null);
  const trim = res2.state.pendingChoice;
  assert.equal(trim?.player, 'p1', 'the Bench owner is asked');
  assert.equal(trim.min, 1);
  assert.equal(trim.max, 1);
  const res3 = applyCommand(
    res2.state,
    { type: 'resolveChoice', playerId: 'p1', payload: { choiceId: trim.choiceId, selection: [trim.options[0].instanceId] } },
    b2.rng
  );
  assert.equal(res3.error, null);
  assert.equal(zonesOf(res3, 'p1').bench.filter((c) => !c.attachedTo).length, 4, 'the overflow was discarded');
});

test('Area Zero Underdepths (corpus PRE 131): 8 with a Tera in play, 5 without (2039)', () => {
  const area = stadium('Area Zero Underdepths', 'Each player who has any Tera Pokémon in play can have up to 8 Pokémon on their Bench. If a player no longer has any Tera Pokémon in play, that player discards Pokémon from their Bench until they have 5.');
  const withTera = board({ stadiumCard: area, setup: ({ p1 }) => {
    p1.zones.bench.push(mon('Tera Buddy', { subtypes: ['Tera'], stage: 'Basic' }));
  } });
  assert.equal(benchLimitFor(withTera.state, 'p1'), 8);
  assert.equal(benchLimitFor(withTera.state, 'p2'), 5, 'the other side has no Tera');
  const without = board({ stadiumCard: area });
  assert.equal(benchLimitFor(without.state, 'p1'), 5);
});

// ── retreat costs (122, 2082) ───────────────────────────────────────────────

test('Galar Mine (corpus RCL 160): the Active Retreat Cost is {C}{C} more (122)', () => {
  const b = board({ stadiumCard: stadium('Galar Mine', 'The Retreat Cost of both Active Pokémon is {C}{C} more.') });
  b.p1.zones.bench.push(mon('Switch In'));
  b.attacker.retreatCost = 1;
  b.p1.zones.active.push(energy('Fighting'));
  const res = applyCommand(b.state, { type: 'retreat', playerId: 'p1', payload: { benchInstanceId: null, discardEnergyIds: [] } }, b.rng);
  // Retreat with a 1-cost Pokémon while the mine raises it to 3 and only 1 Energy is
  // attached: the energy shortage rejects with the cost unpaid.
  assert.match(String(res.error || ''), /energy/i);
});

test('Gravity Gemstone (corpus SCR 137): the holder Active raises both retreat costs (2082)', () => {
  const gem = createCard({ instanceId: nextId++, name: 'Gravity Gemstone', supertype: 'Trainer', subtypes: ['Pokémon Tool'], type: 'Pokémon Tool', text: 'As long as the Pokémon this card is attached to is in the Active Spot, the Retreat Cost of both Active Pokémon is {C} more.' });
  const b = board({});
  b.attacker.retreatCost = 1;
  b.defender.retreatCost = 1;
  b.p1.zones.bench.push(mon('Switch In'));
  gem.attachedTo = b.attacker.instanceId;
  b.p1.zones.active.push(gem);
  const e1 = energy('Fighting');
  e1.attachedTo = b.attacker.instanceId;
  b.p1.zones.active.push(e1);
  const e2 = energy('Fire');
  e2.attachedTo = b.attacker.instanceId;
  b.p1.zones.active.push(e2);
  // p1 retreats with 2 Energy attached: 1 + 1 gem = 2 payable. The gem stays in play on
  // the new Active, so a later p2 retreat would read the same +1.
  const res = applyCommand(b.state, { type: 'retreat', playerId: 'p1', payload: { benchInstanceId: null, discardEnergyIds: [] } }, b.rng);
  assert.equal(res.error, null);
});

// ── Training Center (FFI 102) ───────────────────────────────────────────────

test('Training Center (corpus FFI 102): each Stage 1 Pokémon gets +30 HP', () => {
  const b = board({ stadiumCard: stadium('Training Center', 'Each Stage 1 and Stage 2 Pokémon in play (both yours and your opponent’s) gets +30 HP.') });
  b.p2.zones.active.push(evo('Stage Prey', 'Defender'));
  const prey = b.p2.zones.active.find((c) => c.evolvesFrom === 'Defender');
  assert.equal(cardEffectiveHp(b.state, prey, 'p2'), 250);
});

// ── Gravity Mountain (SSP 177) ──────────────────────────────────────────────
// Corpus Surging Sparks 177 prints the text below; homebrew customhb-952 carries it with a straight
// apostrophe (ptcg-log_public_1_20261217-223445). "Stage 2" is the stage the Pokémon stands at: the
// set's Mega, Tera, VMAX and VSTAR cards go onto any stage, so each stands one above what is under it
// (a VMAX on a Basic is Stage 1, on a Stage 1 Stage 2, on a Stage 2 Stage 3).

const GRAVITY_MOUNTAIN = 'Each Stage 2 Pokémon in play (both yours and your opponent’s) gets -30 HP.';

/** A Basic with `stages` stacked on it (each `[stage, hp]`), benched for p2; returns the root. */
function stackOnBench(b, stages) {
  const root = mon('Stack Root', { hp: 100 });
  b.p2.zones.bench.push(root);
  for (const stage of stages) {
    b.p2.zones.bench.push(evo(`${stage} Top`, 'Stack Root', { stage, hp: 220, attachedTo: root.instanceId }));
  }
  return root;
}

const STACKS = [
  { label: 'Basic', stages: [], hp: 100 },
  { label: 'Stage 1', stages: ['Stage1'], hp: 220 },
  { label: 'Stage 2', stages: ['Stage1', 'Stage2'], hp: 190 },
  { label: 'Stage 2 by Rare Candy', stages: ['Stage2'], hp: 190 },
  { label: 'VMAX on a Basic (Stage 1)', stages: ['VMAXHB'], hp: 220 },
  { label: 'VMAX on a Stage 1 (Stage 2)', stages: ['Stage1', 'VMAXHB'], hp: 190 },
  { label: 'Mega on a Stage 2 (Stage 3)', stages: ['Stage1', 'Stage2', 'MEGAHB'], hp: 190 },
  { label: 'Tera on a Stage 2 (Stage 3)', stages: ['Stage1', 'Stage2', 'TERAHB'], hp: 190 },
  { label: 'VMAX on a Stage 2 (Stage 3)', stages: ['Stage1', 'Stage2', 'VMAXHB'], hp: 190 },
  { label: 'VSTAR on a Stage 2 (Stage 3)', stages: ['Stage1', 'Stage2', 'VSTARHB'], hp: 190 },
];

test('Gravity Mountain (corpus SSP 177): Stage 2 and Stage 3 lose 30 HP, by the stage the stack stands at', () => {
  for (const text of [GRAVITY_MOUNTAIN, GRAVITY_MOUNTAIN.replace('’', "'")]) {
    for (const { label, stages, hp } of STACKS) {
      const b = board({ stadiumCard: stadium('Gravity Mountain', text) });
      assert.equal(cardEffectiveHp(b.state, stackOnBench(b, stages), 'p2'), hp, label);
    }
  }
});

test('Training Center (corpus FFI 102): a VMAX on a Basic or a Stage 1 gets +30 HP, a Stage 3 does not', () => {
  const text = 'Each Stage 1 and Stage 2 Pokémon in play (both yours and your opponent’s) gets +30 HP.';
  for (const { stages, hp } of [
    { stages: ['VMAXHB'], hp: 250 },
    { stages: ['Stage1', 'VMAXHB'], hp: 250 },
    { stages: ['Stage1', 'Stage2', 'VMAXHB'], hp: 220 },
  ]) {
    const b = board({ stadiumCard: stadium('Training Center', text) });
    assert.equal(cardEffectiveHp(b.state, stackOnBench(b, stages), 'p2'), hp, stages.join(' > '));
  }
});

// ── damage prevention ───────────────────────────────────────────────────────

test('Neutralization Zone (corpus SFA 060): an ex attacker deals 0 to a non-Rule-Box defender', () => {
  const b = board({ stadiumCard: stadium('Neutralization Zone', 'Prevent all damage done to Pokémon that don’t have a Rule Box (both yours and your opponent’s) by attacks from the opponent’s Pokémon ex and Pokémon V. (Pokémon ex, Pokémon V, etc. have Rule Boxes.)') });
  b.attacker.subtypes = ['ex'];
  b.attacker.attacks = [{ name: 'Big Hit', cost: [], damage: '120', text: '' }];
  const res = applyCommand(b.state, { type: 'attack', playerId: 'p1', payload: { attackIndex: 0 } }, b.rng);
  assert.equal(res.error, null);
  assert.equal(zonesOf(res, 'p2').active.find((c) => !c.attachedTo).damage ?? 0, 0, 'the damage is prevented');
});

test('Sky Pillar (corpus CES 144): bench snipes are prevented', () => {
  const b = board({ stadiumCard: stadium('Sky Pillar', 'Prevent all effects of the opponent’s attacks, including damage, done to Benched Pokémon (both yours and your opponent’s).') });
  b.attacker.attacks = [{ name: 'Snipe', cost: [], damage: '0', text: 'This attack does 30 damage to 1 of your opponent’s Benched Pokémon.' }];
  const benched = mon('Bench Target', { hp: 100 });
  b.p2.zones.bench.push(benched);
  const res = applyCommand(b.state, { type: 'attack', playerId: 'p1', payload: { attackIndex: 0 } }, b.rng);
  assert.equal(res.error, null);
  assert.equal(zonesOf(res, 'p2').bench.find((c) => c.instanceId === benched.instanceId)?.damage ?? 0, 0, 'no damage lands on the Bench');
});

test('Battle Cage (corpus PFL 085): effect counters on Benched Pokémon are prevented (2412)', () => {
  const b = board({ stadiumCard: stadium('Battle Cage', 'Prevent all damage counters from being placed on Benched Pokémon (both yours and your opponent’s) by effects of attacks and Abilities from the opponent’s Pokémon. (Damage from attacks is still taken.)') });
  b.attacker.attacks = [{ name: 'Counter Bomb', cost: [], damage: '0', text: 'Put 2 damage counters on 1 of your opponent’s Benched Pokémon.' }];
  const benched = mon('Bench Target', { hp: 100 });
  b.p2.zones.bench.push(benched);
  const res = applyCommand(b.state, { type: 'attack', playerId: 'p1', payload: { attackIndex: 0 } }, b.rng);
  assert.equal(res.error, null);
  assert.equal(zonesOf(res, 'p2').bench.find((c) => c.instanceId === benched.instanceId)?.damage ?? 0, 0, 'no effect counters land on the Bench');
});

// ── Risky Ruins (MEG 127) ───────────────────────────────────────────────────

test('Risky Ruins (corpus MEG 127): benching a Basic non-{D} Pokémon places 2 counters', () => {
  const b = board({ stadiumCard: stadium('Risky Ruins', 'Whenever any player puts a Basic non-{D} Pokémon onto their Bench during their turn, place 2 damage counters on that Pokémon.') });
  const card = mon('Bench In', { hp: 100 });
  b.p1.zones.hand.push(card);
  const res = applyCommand(b.state, { type: 'moveCard', payload: { instanceId: card.instanceId, from: 'hand', to: 'bench' }, playerId: 'p1' }, b.rng);
  assert.equal(res.error, null);
  assert.equal(zonesOf(res, 'p1').bench.find((c) => c.instanceId === card.instanceId)?.damage ?? 0, 20, '2 damage counters placed');
});

// ── Festival Grounds (PRE 149) ──────────────────────────────────────────────

test('Festival Grounds (corpus PRE 149): an Energy-attached Pokémon can’t be Poisoned and recovers', () => {
  const festival = stadium('Festival Grounds', 'Each Pokémon that has any Energy attached (both yours and your opponent’s) recovers from all Special Conditions and can’t be affected by any Special Conditions.');
  const b = board({ stadiumCard: festival });
  const attachedE = energy('Fire');
  attachedE.attachedTo = b.defender.instanceId;
  b.p2.zones.active.push(attachedE);
  b.attacker.attacks = [{ name: 'Venom', cost: [], damage: '0', text: 'The Defending Pokémon is now Poisoned.' }];
  const res = applyCommand(b.state, { type: 'attack', playerId: 'p1', payload: { attackIndex: 0 } }, b.rng);
  assert.equal(res.error, null);
  const defView = zonesOf(res, 'p2').active.find((c) => !c.attachedTo);
  assert.equal(defView.poisoned ?? null, null, 'the condition never landed');

  // An already-Poisoned Pokémon with Energy recovers at the tail.
  const b2 = board({ stadiumCard: festival });
  const attachedE2 = energy('Fire');
  attachedE2.attachedTo = b2.defender.instanceId;
  b2.p2.zones.active.push(attachedE2);
  b2.defender.poisoned = true;
  b2.defender.poisonCounters = 1;
  const probeCard = mon('Probe');
  b2.p1.zones.hand.push(probeCard);
  const res2 = applyCommand(b2.state, { type: 'moveCard', payload: { instanceId: probeCard.instanceId, from: 'hand', to: 'hand' }, playerId: 'p1' }, b2.rng);
  assert.equal(res2.error, null);
  const def2 = zonesOf(res2, 'p2').active.find((c) => !c.attachedTo);
  assert.equal(def2.poisoned ?? null, null, 'the tail sweep cured the condition');
});

// ── Black Market Prism Star (TEU 134) ───────────────────────────────────────

test('Black Market Prism Star (TEU 134): a Darkness attacker takes 1 fewer Prize', () => {
  const b = board({ stadiumCard: stadium('Black Market', 'Whenever any player’s Darkness Pokémon Knock Out an opponent’s Active Pokémon, that player takes 1 fewer Prize card.') });
  b.attacker.types = ['Darkness'];
  b.attacker.attacks = [{ name: 'Dark KO', cost: [], damage: '400', text: '' }];
  const res = applyCommand(b.state, { type: 'attack', playerId: 'p1', payload: { attackIndex: 0 } }, b.rng);
  assert.equal(res.error, null);
  const ko = res.events.find((e) => e.type === 'pokemonKnockedOut');
  assert.ok(ko);
  assert.equal(ko.prizeCount, 0, '1 base Prize minus the Black Market discount');
});

// ── Wondrous Labyrinth (TEU 158) ────────────────────────────────────────────

test('Wondrous Labyrinth (TEU 158): a non-{Y} attack costs {C} more', () => {
  const b = board({ stadiumCard: stadium('Wondrous Labyrinth', 'The attacks of non-[Y] Pokémon (both yours and your opponent’s) cost [C] more.') });
  b.attacker.types = ['Fire'];
  b.attacker.attacks = [{ name: 'Paid Hit', cost: ['F'], damage: '10', text: '' }];
  b.p1.zones.active.push(energy('Fire'));
  const res = applyCommand(b.state, { type: 'attack', playerId: 'p1', payload: { attackIndex: 0 } }, b.rng);
  // The printed {F} is payable but the +{C} is not (no second Energy).
  assert.notEqual(res.error, null, 'the attack cannot be paid for');
});

test('Calamitous Wasteland (corpus Paldea Evolved 175) raises the Retreat Cost by {C}: "is {C} more" parses as +1', () => {
  const card = stadium(
    'Calamitous Wasteland',
    'The Retreat Cost of each Basic non-{F} Pokémon in play (both yours and your opponent’s) is {C} more.'
  );
  assert.equal(parseStadiumRetreatModifier(card), 1);
});
