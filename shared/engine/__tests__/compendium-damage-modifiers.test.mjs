// Design 075 slice 18 — damage-modifier scope. A Weakness marker gives a Pokémon with no printed
// Weakness one at ×2 (2057); an effect on the attacking Pokémon survives "isn't affected by any
// effects on the Defending Pokémon" (2346, 2214); the attacker's own markers change its Bench
// damage (1822, 437); an after-W/R increase needs damage left after W/R (501); recoil goes
// through the attacker's own Resistance (620, 324).
// Card sources: Oranguru (TCGdex sv08-156), Spiritomb (TCGdex swsh9-089), Salamence (TCGdex
// dv1-8), Garbodor (corpus Chaos Rising 057), Pyroar (corpus Mega Evolution 024), Florges
// (corpus Scarlet & Violet 093), Dark Crobat (TCGdex ex7-3), Swanna (TCGdex bw1-37), Talonflame
// (TCGdex xy4-10), Golurk (corpus Ancient Origins 35; Weakness/Resistance TCGdex xy7-35).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGameState, createPlayerZones } from '../state.mjs';
import { createCard } from '../cards.mjs';
import { createRng } from '../rng.mjs';
import { applyCommand } from '../reduce.mjs';
import { computeAttackDamage } from '../rules/attack-engine.mjs';
import { parseAttackSteps } from '../rules/attack-steps.mjs';
import { markerFromTurn, markerUntilTurn } from '../rules/attack-markers.mjs';

const TEXT = {
  nowYoureInMyPower:
    "Until the end of your next turn, the Defending Pokémon's Weakness is now {C}. (The amount of Weakness doesn't change.)",
  tickingTerror:
    "Until the end of your next turn, the Defending Pokémon's Weakness is now Darkness. (The amount of Weakness doesn't change.)",
  shred: "This attack's damage isn't affected by any effects on the Defending Pokémon.",
  gloomyGarbage:
    "Attacks used by your opponent's Active Pokémon that has a Pokémon Tool attached do 20 less damage (before applying Weakness and Resistance).",
  intimidatingFang:
    "As long as this Pokémon is in the Active Spot, attacks used by your opponent's Active Pokémon do 30 less damage (before applying Weakness and Resistance).",
  moonblast:
    "During your opponent's next turn, the Defending Pokémon's attacks do 30 less damage (before applying Weakness and Resistance).",
  skillDive: "Does 30 damage to 1 of your opponent's Pokémon. (Don't apply Weakness and Resistance for Benched Pokémon.)",
  darkDrain:
    "Does 10 damage to each of your opponent's Pokémon. (Don't apply Weakness and Resistance for Benched Pokémon.) Remove from Dark Crobat a number of damage counters equal to the number of your opponent's Pokémon in play.",
  featherDance:
    "During your next turn, each of this Pokémon's attacks does 40 more damage(before applying Weakness and Resistance).",
  jetShoot:
    "During your opponent's next turn, any damage done to this Pokémon by attacks is increased by 40 (after applying Weakness and Resistance).",
  doubleType: 'As long as this Pokémon is in play, it is {P} and {F} type.',
  superpower: 'You may do 40 more damage. If you do, this Pokémon does 20 damage to itself.',
};

let nextId = 1;
const mon = (name, extra = {}) =>
  createCard({ instanceId: nextId++, name, supertype: 'Pokémon', stage: 'Basic', subtypes: ['Basic'], types: ['Colorless'], hp: 300, ...extra });
const ability = (name, text) => [{ name, text, type: 'Ability' }];

/** The stored marker an attack step leaves when used on `turn`. */
function markerFrom(text, turn) {
  const step = [...parseAttackSteps(text).before, ...parseAttackSteps(text).after].find((s) => s.type === 'atkAddMarker');
  assert.ok(step, `marker parsed from: ${text}`);
  return { ...step.marker, untilTurn: markerUntilTurn(step.window, turn), fromTurn: markerFromTurn(step.window, turn) };
}

function board(setup = () => {}) {
  nextId = 1;
  const state = createGameState({ gameId: 'damage-modifiers', seed: 5, rulesEnabled: true });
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

/** p1 attacks with attack 0; every p1 prompt takes `pick(choice)`. */
function attack(b, pick = (choice) => [choice.options[0].instanceId]) {
  let res = applyCommand(b.state, { type: 'attack', payload: { attackIndex: 0 }, playerId: 'p1' }, b.rng);
  for (let i = 0; i < 6 && !res.error && res.state.pendingChoice?.player === 'p1'; i++) {
    const choice = res.state.pendingChoice;
    res = applyCommand(res.state, { type: 'resolveChoice', payload: { choiceId: choice.choiceId, selection: pick(choice) }, playerId: 'p1' }, b.rng);
  }
  assert.ok(!res.error, res.error);
  return res;
}

const damageOn = (res, pid, name) =>
  [...res.state.players[pid].zones.active, ...res.state.players[pid].zones.bench].find((c) => c.name === name)?.damage || 0;

test('Oranguru Now You\'re in My Power (sv08-156) on a Pokémon with no printed Weakness: a 50 {C} attack does 100 (2057)', () => {
  const marker = markerFrom(TEXT.nowYoureInMyPower, 2);
  const attacker = mon('Attacker', { types: ['Colorless'] });
  const defender = mon('No Weakness', { types: ['Psychic'] });
  const result = computeAttackDamage(attacker, defender, { name: 'Hit', damage: 50 }, { defenderMarkers: [marker] });
  assert.equal(result.total, 100);
});

test('Spiritomb Ticking Terror (swsh9-089) parses as a {D} Weakness marker', () => {
  assert.deepEqual(markerFrom(TEXT.tickingTerror, 2).type, 'darkness');
});

function shredInto(defenderSetup) {
  const b = board(({ p1, p2 }) => {
    const salamence = mon('Salamence', { types: ['Dragon'], attacks: [{ name: 'Shred', cost: [], damage: '90', text: TEXT.shred }] });
    p1.zones.active.push(salamence);
    p1.zones.active.push(
      createCard({ instanceId: nextId++, name: 'Float Stone', supertype: 'Trainer', subtypes: ['Pokémon Tool'], type: 'Pokémon Tool', text: '', attachedTo: salamence.instanceId })
    );
    defenderSetup(p2);
  });
  return damageOn(attack(b), 'p2', b.p2.zones.active[0].name);
}

test('Salamence Shred (dv1-8) vs Garbodor Gloomy Garbage (CRE 057): the attacker-side −20 still applies → 70 (2346)', () => {
  assert.equal(shredInto((p2) => p2.zones.active.push(mon('Garbodor', { abilities: ability('Gloomy Garbage', TEXT.gloomyGarbage) }))), 70);
});

test('Salamence Shred vs Pyroar Intimidating Fang (MEG 024): −30 still applies → 60 (2214)', () => {
  assert.equal(shredInto((p2) => p2.zones.active.push(mon('Pyroar', { abilities: ability('Intimidating Fang', TEXT.intimidatingFang) }))), 60);
});

test("After Florges Moonblast (SVI 093), Dark Crobat's 30 Skill Dive (ex7-3) to the Bench does 0 (1822)", () => {
  const b = board(({ p1, p2 }) => {
    const crobat = mon('Dark Crobat', {
      types: ['Grass', 'Darkness'],
      attacks: [{ name: 'Skill Dive', cost: [], damage: '', text: TEXT.skillDive }],
      attackMarkers: [markerFrom(TEXT.moonblast, 2)],
    });
    p1.zones.active.push(crobat);
    p2.zones.active.push(mon('Florges'));
    p2.zones.bench.push(mon('Benched Target'));
  });
  const res = attack(b, (choice) => [choice.options.find((o) => o.name === 'Benched Target').instanceId]);
  assert.equal(damageOn(res, 'p2', 'Benched Target'), 0);
});

test("Swanna Feather Dance (bw1-37): next turn's spread attack does +40 to each Benched Pokémon (437)", () => {
  // The spread wording is Dark Crobat Dark Drain (ex7-3), staged on the marked attacker.
  const b = board(({ p1, p2 }) => {
    p1.zones.active.push(
      mon('Swanna', {
        types: ['Water'],
        attacks: [{ name: 'Dark Drain', cost: [], damage: '', text: TEXT.darkDrain }],
        attackMarkers: [markerFrom(TEXT.featherDance, 1)],
      })
    );
    p2.zones.active.push(mon('Defender'));
    p2.zones.bench.push(mon('Benched Target'));
  });
  const res = attack(b);
  assert.equal(damageOn(res, 'p2', 'Benched Target'), 50, '10 + 40');
});

function jetShootHit(damage) {
  const b = board(({ p1, p2 }) => {
    p1.zones.active.push(mon('Fighter', { types: ['Fighting'], attacks: [{ name: 'Punch', cost: [], damage: String(damage), text: '' }] }));
    p2.zones.active.push(
      mon('Talonflame', {
        types: ['Fire'],
        resistance: { type: 'Fighting', value: -20 },
        attackMarkers: [markerFrom(TEXT.jetShoot, 2)],
      })
    );
  });
  return damageOn(attack(b), 'p2', 'Talonflame');
}

test('Talonflame Jet Shoot (xy4-10): a Fighting 10 into Resistance −20 stays 0 — no +40 (501)', () => {
  assert.equal(jetShootHit(10), 0);
  assert.equal(jetShootHit(30), 50, 'control: 30 − 20 + 40');
});

test("Golurk Superpower (AOR 35) recoil goes through Golurk's own Fighting Resistance (620, 324)", () => {
  const b = board(({ p1, p2 }) => {
    p1.zones.active.push(
      mon('Golurk', {
        types: ['Psychic'],
        stage: 'Stage 1',
        subtypes: ['Stage 1'],
        evolvesFrom: 'Golett',
        weakness: { type: 'Darkness', value: 2 },
        resistance: { type: 'Fighting', value: -20 },
        abilities: ability('Double Type', TEXT.doubleType),
        attacks: [{ name: 'Superpower', cost: [], damage: '80+', text: TEXT.superpower }],
      })
    );
    p2.zones.active.push(mon('Defender'));
  });
  // Accept the optional "do 40 more damage" offer.
  const res = attack(b, (choice) => [choice.options[0].instanceId]);
  assert.equal(damageOn(res, 'p2', 'Defender'), 120, 'the offer was accepted');
  assert.equal(damageOn(res, 'p1', 'Golurk'), 0, '20 recoil − 20 Resistance');
});
