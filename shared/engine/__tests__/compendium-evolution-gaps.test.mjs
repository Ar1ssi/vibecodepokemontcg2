// Design 075 slice 10 — evolution gaps. Every attack that searches the deck for an Evolution
// puts it onto the Pokémon it evolves from (never into the hand), the attack-borne evolution
// bypasses the first-turn and just-played bans (compendium 342, 2054), Super Growth's printed
// chain reaches Stage 2 without skipping a stage (compendium 1212), and evolving ends the
// "can't attack during your next turn" lock (compendium 317).
// Card sources: TCGdex ids in the test titles (sv10-011 Dwebble, sm11-1 Rowlet & Alolan
// Exeggutor-GX, …); wordings are the printed attack text.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGameState, createPlayerZones } from '../state.mjs';
import { createCard } from '../cards.mjs';
import { createRng } from '../rng.mjs';
import { applyCommand } from '../reduce.mjs';

let nextId = 1;
const mon = (name, extra = {}) =>
  createCard({ instanceId: nextId++, name, supertype: 'Pokémon', stage: 'Basic', hp: 200, ...extra });
const energy = (type = 'Fire') =>
  createCard({
    instanceId: nextId++,
    name: `Basic ${type} Energy`,
    supertype: 'Energy',
    subtypes: ['Basic'],
    energyType: type,
    type: 'Energy',
  });

function board(text, { name = 'Attacker', setup = () => {}, seed = 5 } = {}) {
  nextId = 1;
  const state = createGameState({ gameId: 'evolution-gaps', seed, rulesEnabled: false });
  for (const id of ['p1', 'p2']) {
    state.players[id] = { playerId: id, username: id, zones: createPlayerZones(), flags: {} };
    for (let i = 0; i < 6; i++) state.players[id].zones.prizes.push(mon(`${id} prize ${i}`));
    for (let i = 0; i < 10; i++) state.players[id].zones.deck.push(mon(`${id} filler ${i}`));
  }
  state.turn = { player: 'p1', number: 3, phase: 'main' };
  const attacker = mon(name, { hp: 300, attacks: [{ name: 'Evolve Attack', cost: [], damage: '0', text }] });
  state.players.p1.zones.active.push(attacker);
  state.players.p2.zones.active.push(mon('Defender', { hp: 400 }));
  const ctx = { state, attacker, p1: state.players.p1, p2: state.players.p2 };
  setup(ctx);
  return { ...ctx, rng: createRng(seed) };
}

function attack(b) {
  const res = applyCommand(b.state, { type: 'attack', playerId: 'p1', payload: { attackIndex: 0 } }, b.rng);
  assert.equal(res.error, null);
  return res;
}

function choose(res, selection, rng, playerId = res.state.pendingChoice.player) {
  const next = applyCommand(
    res.state,
    { type: 'resolveChoice', playerId, payload: { choiceId: res.state.pendingChoice.choiceId, selection } },
    rng
  );
  assert.equal(next.error, null);
  return next;
}

/** Resolves every pending choice by taking the first option. */
function resolveAll(res, rng, max = 24) {
  let cur = res;
  for (let i = 0; cur.state?.pendingChoice && i < max; i++) {
    const option = cur.state.pendingChoice.options[0];
    cur = choose(cur, [option.instanceId ?? option], rng);
  }
  assert.equal(cur.state?.pendingChoice ?? null, null, 'all attack choices resolved');
  return cur;
}

const zone = (res, pid, name) => res.state.players[pid].zones[name];
const stackTopOf = (res, pid, rootId, zoneName = 'active') => {
  const zoneCards = zone(res, pid, zoneName);
  const root = zoneCards.find((c) => c.instanceId === rootId);
  const evolutions = zoneCards.filter((c) => c.attachedTo === rootId);
  return evolutions[evolutions.length - 1] || root;
};

/** The attack puts the evolution onto the target it evolves from — never into the hand. */
function evolvesOntoTarget(tc) {
  test(`${tc.id} ${tc.title || ''}— evolution lands on the target (design 075 slice 10)`.trim(), () => {
    const b = board(tc.text, { name: tc.attackerName, setup: tc.setup });
    const res = resolveAll(attack(b), b.rng);
    for (const expect of tc.expect) {
      const top = stackTopOf(res, 'p1', expect.rootId(b, res), expect.zone || 'active');
      assert.equal(top.name, expect.evolution, `${expect.evolution} is the stack top`);
      assert.equal(
        zone(res, 'p1', 'hand').some((c) => c.name === expect.evolution),
        false,
        `${expect.evolution} did not go to the hand`
      );
    }
  });
}

// ── the 18 TCGdex attacks (design 075 slice 10 list) ─────────────────────────

const evo = (name, from, stage, extra = {}) => mon(name, { stage, evolvesFrom: from, hp: 300, ...extra });

// sm11-1 Rowlet & Alolan Exeggutor-GX — Super Growth (typed target + chain to Stage 2)
test('sm11-1 Super Growth: typed target, then the printed chain to Stage 2 (1212)', () => {
  const b = board(
    'Search your deck for a card that evolves from 1 of your Grass Pokémon and put it onto that Pokémon to evolve it. If that Pokémon is now a Stage 1 Pokémon, search your deck for a Stage 2 Pokémon that evolves from that Pokémon and put it onto that Pokémon to evolve it. Then, shuffle your deck.',
    {
      name: 'Rowlet & Alolan Exeggutor-GX',
      setup: ({ p1 }) => {
        const basic = mon('Oddish', { types: ['Grass'] });
        p1.zones.bench.push(basic);
        p1.zones.deck.push(evo('Gloom', 'Oddish', 'Stage 1', { types: ['Grass'] }));
        p1.zones.deck.push(evo('Vileplume', 'Gloom', 'Stage 2', { types: ['Grass'] }));
        p1.__basicId = basic.instanceId;
      },
    }
  );
  const res = resolveAll(attack(b), b.rng);
  const top = stackTopOf(res, 'p1', b.p1.__basicId, 'bench');
  assert.equal(top.name, 'Vileplume', 'the chain put the Stage 2 on top');
  assert.equal(zone(res, 'p1', 'hand').length, 0, 'nothing went to the hand');
});

// sv08-001 Exeggcute — Precocious Evolution (first-turn wording; attack bypasses the bans, 342)
test('sv08-001 Precocious Evolution: self-evolution works even on the first turn (342)', () => {
  const b = board(
    'If you go first, you can use this attack during your first turn. Search your deck for a card that evolves from this Pokémon and put it onto this Pokémon to evolve it. Then, shuffle your deck.',
    {
      name: 'Exeggcute',
      setup: ({ p1 }) => p1.zones.deck.push(evo('Exeggutor', 'Exeggcute', 'Stage 1')),
    }
  );
  b.state.turn = { player: 'p1', number: 1, phase: 'main' };
  const res = resolveAll(attack(b), b.rng);
  assert.equal(stackTopOf(res, 'p1', b.attacker.instanceId).name, 'Exeggutor');
});

// sv08-007 Vivillon — Evo-Powder (each Benched Pokémon; just-played ban bypassed, 2054)
test('sv08-007 Evo-Powder: each Benched Pokémon evolves, even one played this turn (2054)', () => {
  const b = board('For each of your Benched Pokémon, search your deck for a card that evolves from that Pokémon and put it onto that Pokémon to evolve it. Then, shuffle your deck.', {
    name: 'Vivillon',
    setup: ({ p1 }) => {
      const a = mon('Caterpie');
      const c = mon('Weedle');
      p1.zones.bench.push(a, c);
      a.enteredPlayTurn = 3;
      c.enteredPlayTurn = 3;
      p1.zones.deck.push(evo('Metapod', 'Caterpie', 'Stage 1'), evo('Kakuna', 'Weedle', 'Stage 1'));
      p1.__bench = [a.instanceId, c.instanceId];
    },
  });
  const res = resolveAll(attack(b), b.rng);
  assert.equal(stackTopOf(res, 'p1', b.p1.__bench[0], 'bench').name, 'Metapod');
  assert.equal(stackTopOf(res, 'p1', b.p1.__bench[1], 'bench').name, 'Kakuna');
});

// swsh4-9 Celebi — Amazing Bloom (same eachBenched family)
evolvesOntoTarget({
  id: 'swsh4-9',
  title: 'Amazing Bloom: each Benched Pokémon evolves',
  text: 'For each of your Benched Pokémon, search your deck for a card that evolves from that Pokémon and put it onto that Pokémon to evolve it. Then, shuffle your deck.',
  attackerName: 'Celebi',
  setup: ({ p1 }) => {
    const b = mon('Sunkern');
    p1.zones.bench.push(b);
    p1.zones.deck.push(evo('Sunflora', 'Sunkern', 'Stage 1'));
    p1.__basicId = b.instanceId;
  },
  expect: [{ evolution: 'Sunflora', rootId: (b) => b.p1.__basicId, zone: 'bench' }],
});

// sv10-011 Dwebble / sv10-095 Team Rocket's Pupitar / sm4-17 Magikarp / swsh7-40 Glaceon V /
// swsh3-87 Pupitar — "evolves from this Pokémon" (self)
for (const [id, attacker, base, target] of [
  ['sv10-011', 'Dwebble', 'Crustle', 'Stage 1'],
  ['sv10-095', "Team Rocket's Pupitar", "Team Rocket's Tyranitar", 'Stage 1'],
  ['sm4-17', 'Magikarp', 'Gyarados', 'Stage 1'],
  ['swsh7-40', 'Glaceon V', 'Glaceon VMAX', 'VMAX'],
  ['swsh3-87', 'Pupitar', 'Tyranitar', 'Stage 1'],
]) {
  test(`${id} ${attacker}: search your deck for a card that evolves from this Pokémon`, () => {
    const b = board(
      'Search your deck for a card that evolves from this Pokémon and put it onto this Pokémon to evolve it. Then, shuffle your deck.',
      {
        name: attacker,
        setup: ({ p1 }) => p1.zones.deck.push(evo(target, attacker, target === 'VMAX' ? 'VMAX' : 'Stage 1')),
      }
    );
    const res = resolveAll(attack(b), b.rng);
    assert.equal(stackTopOf(res, 'p1', b.attacker.instanceId).name, target);
    assert.equal(zone(res, 'p1', 'hand').length, 0);
  });
}

// sm3-94 Diancie / sv10.5b-038 Duosion / dp5-12 Phione — "1 of your Pokémon" (chooseOne)
for (const [id, attackerName, from, to, stage] of [
  ['sm3-94', 'Diancie', 'Alcremie', 'Stage 1'],
  ['sv10.5b-038', 'Duosion', 'Reuniclus', 'Stage 1'],
  ['dp5-12', 'Phione', 'Phione Alt', 'Stage 1'],
]) {
  const evoName = from === 'Phione Alt' ? 'Phione Evolver' : to;
  test(`${id} ${attackerName}: search your deck for a card that evolves from 1 of your Pokémon`, () => {
    const b = board(
      'Search your deck for a card that evolves from 1 of your Pokémon and put it onto that Pokémon to evolve it. Then, shuffle your deck.',
      {
        name: attackerName,
        setup: ({ p1 }) => {
          const benched = mon(from);
          p1.zones.bench.push(benched);
          p1.zones.deck.push(evo(evoName, from, stage));
          p1.__basicId = benched.instanceId;
        },
      }
    );
    const res = resolveAll(attack(b), b.rng);
    assert.equal(stackTopOf(res, 'p1', b.p1.__basicId, 'bench').name, evoName);
  });
}

// sv10-115 Team Rocket's Nidorina — Dark Awakening (up to 2 {D} Pokémon)
test("sv10-115 Dark Awakening: up to 2 of your {D} Pokémon evolve", () => {
  const b = board(
    'Choose up to 2 of your {D} Pokémon. For each of those Pokémon, search your deck for a card that evolves from that Pokémon and put it onto that Pokémon to evolve it. Then, shuffle your deck.',
    {
      name: "Team Rocket's Nidorina",
      setup: ({ p1 }) => {
        const a = mon("Team Rocket's Nidoran M", { types: ['Darkness'] });
        const c = mon("Team Rocket's Zubat", { types: ['Darkness'] });
        p1.zones.bench.push(a, c);
        p1.zones.deck.push(evo("Team Rocket's Nidorino", "Team Rocket's Nidoran M", 'Stage 1'), evo("Team Rocket's Golbat", "Team Rocket's Zubat", 'Stage 1'));
        p1.__bench = [a.instanceId, c.instanceId];
      },
    }
  );
  let res = attack(b);
  // The target pick takes both Darkness Pokémon; the per-target card picks take the first option.
  const targetPick = res.state.pendingChoice;
  res = choose(
    res,
    targetPick.options.map((c) => c.instanceId),
    b.rng
  );
  res = resolveAll(res, b.rng);
  assert.equal(stackTopOf(res, 'p1', b.p1.__bench[0], 'bench').name, "Team Rocket's Nidorino");
  assert.equal(stackTopOf(res, 'p1', b.p1.__bench[1], 'bench').name, "Team Rocket's Golbat");
});

// swsh9-054 Clefable — Moonlit Miracle (up to the number of heads)
test('swsh9-054 Moonlit Miracle: up to the number of heads', () => {
  const b = board(
    'Flip 3 coins. Choose a number of your Pokémon in play up to the number of heads. For each of those Pokémon, search your deck for a card that evolves from that Pokémon and put it onto that Pokémon to evolve it. Then, shuffle your deck.',
    {
      name: 'Clefable',
      setup: ({ p1 }) => {
        const c = mon('Clefairy');
        p1.zones.bench.push(c);
        p1.zones.deck.push(evo('Clefable Alt', 'Clefairy', 'Stage 1'));
        p1.__basicId = c.instanceId;
      },
    }
  );
  const res = attack(b);
  // Either heads came up (target choice pending) or not (nothing to choose).
  const final = resolveAll(res, b.rng);
  const flips = res.events.filter((e) => e.type === 'coinFlipped');
  assert.equal(flips.length, 3, '3 coins flipped');
  const heads = flips.filter((e) => e.face === 'heads').length;
  if (heads > 0) {
    assert.equal(stackTopOf(final, 'p1', b.p1.__basicId, 'bench').name, 'Clefable Alt');
  } else {
    assert.equal(zone(final, 'p1', 'bench').length, 1, 'no heads — nothing evolved');
  }
});

// bw2-7 Leavanny — Nurturing (target chosen first, then the search reads it)
test('bw2-7 Nurturing: choose 1 of your Pokémon, then evolve it', () => {
  const b = board(
    'Choose 1 of your Pokémon. Search your deck for a card that evolves from that Pokémon and put it onto that Pokémon. Shuffle your deck afterward.',
    {
      name: 'Leavanny',
      setup: ({ p1 }) => {
        const c = mon('Sewaddle');
        p1.zones.bench.push(c);
        p1.zones.deck.push(evo('Swadloon', 'Sewaddle', 'Stage 1'));
        p1.__basicId = c.instanceId;
      },
    }
  );
  const res = resolveAll(attack(b), b.rng);
  assert.equal(stackTopOf(res, 'p1', b.p1.__basicId, 'bench').name, 'Swadloon');
});

// hgss2-32 Kakuna — Speed Evolution (legacy by-name wording)
test('hgss2-32 Speed Evolution: evolves from Kakuna onto Kakuna', () => {
  const b = board(
    'Search your deck for a card that evolves from Kakuna and put it onto Kakuna. Shuffle your deck afterward.',
    {
      name: 'Kakuna',
      setup: ({ p1, attacker }) => {
        attacker.stage = 'Stage 1';
        p1.zones.deck.push(evo('Beedrill', 'Kakuna', 'Stage 2'));
        // Another Kakuna on the Bench must not be offered: only the attacker evolves.
        p1.zones.bench.push(mon('Kakuna', { stage: 'Stage 1' }));
      },
    }
  );
  const res = resolveAll(attack(b), b.rng);
  assert.equal(stackTopOf(res, 'p1', b.attacker.instanceId).name, 'Beedrill');
  const benchKakuna = zone(res, 'p1', 'bench')[0];
  assert.equal(zone(res, 'p1', 'bench').filter((c) => !c.attachedTo && c.name === 'Kakuna').length, 1, 'the Bench Kakuna stayed unevolved');
  assert.equal(benchKakuna.attachedTo ?? null, null);
});

// sv03-060 Finizen — Valiant Evolution (switch first, then the self-evolution)
test('sv03-060 Valiant Evolution: switches, then evolves the (now Benched) attacker', () => {
  const b = board(
    'Switch this Pokémon with 1 of your Benched Pokémon. If you do, search your deck for a card that evolves from this Pokémon and put it onto this Pokémon to evolve it. Then, shuffle your deck.',
    {
      name: 'Finizen',
      setup: ({ p1 }) => {
        const palafin = mon('Palafin Preflip');
        p1.zones.bench.push(palafin);
        p1.zones.deck.push(evo('Palafin', 'Finizen', 'Stage 1'));
        p1.__benchedId = palafin.instanceId;
      },
    }
  );
  const res = resolveAll(attack(b), b.rng);
  assert.equal(zone(res, 'p1', 'active')[0].instanceId, b.p1.__benchedId, 'the Benched Pokémon moved up');
  const finizenZone = zone(res, 'p1', 'bench').some((c) => c.instanceId === b.attacker.instanceId) ? 'bench' : 'active';
  const rootId = finizenZone === 'bench' ? b.attacker.instanceId : b.attacker.instanceId;
  assert.equal(stackTopOf(res, 'p1', rootId, finizenZone).name, 'Palafin');
});

// sm5-13 Leafeon-GX — Grand Bloom-GX (Benched Basic only)
test('sm5-13 Grand Bloom-GX: each Benched Basic evolves; an evolved Bench Pokémon does not', () => {
  const b = board(
    'For each of your Benched Basic Pokémon, search your deck for a card that evolves from that Pokémon and put it onto that Pokémon to evolve it. Then, shuffle your deck.',
    {
      name: 'Leafeon-GX',
      setup: ({ p1 }) => {
        const basic = mon('Eevee');
        const evolved = mon('Eevee Two', { stage: 'Stage 1', evolvesFrom: 'Eevee' });
        p1.zones.bench.push(basic, evolved);
        p1.zones.deck.push(evo('Leafeon', 'Eevee', 'Stage 1'));
        p1.__basicId = basic.instanceId;
        p1.__evolvedId = evolved.instanceId;
      },
    }
  );
  const res = resolveAll(attack(b), b.rng);
  assert.equal(stackTopOf(res, 'p1', b.p1.__basicId, 'bench').name, 'Leafeon');
  assert.equal(stackTopOf(res, 'p1', b.p1.__evolvedId, 'bench').name, 'Eevee Two', 'the already-evolved Bench Pokémon was not a target');
});

// ── Ability-borne search-evolve (compendium Emerge/Pupate category) ──────────

test("Metapod Emerge: the Ability's search-evolve works on the first turn (compendium Emerge)", () => {
  const b = board('', {
    name: 'Kakuna',
    setup: ({ p1, state }) => {
      p1.zones.active[0].stage = 'Stage 1';
      p1.zones.active[0].abilities = [
        {
          name: 'Emerge',
          text: 'Once during your turn (before your attack), you may flip a coin. If heads, search your deck for a card that evolves from this Pokémon and put it onto this Pokémon to evolve it. Then, shuffle your deck.',
        },
      ];
      p1.zones.deck.push(evo('Beedrill', 'Kakuna', 'Stage 2'));
    },
  });
  b.state.turn = { player: 'p1', number: 1, phase: 'main' };
  // Find a seed whose gate coin is heads.
  for (let seed = 1; seed <= 40; seed++) {
    const b2 = board('', {
      name: 'Kakuna',
      seed,
      setup: ({ p1 }) => {
        p1.zones.active[0].stage = 'Stage 1';
        p1.zones.active[0].abilities = [
          {
            name: 'Emerge',
            text: 'Once during your turn (before your attack), you may flip a coin. If heads, search your deck for a card that evolves from this Pokémon and put it onto this Pokémon to evolve it. Then, shuffle your deck.',
          },
        ];
        p1.zones.deck.push(evo('Beedrill', 'Kakuna', 'Stage 2'));
      },
    });
    b2.state.turn = { player: 'p1', number: 1, phase: 'main' };
    let res = applyCommand(
      b2.state,
      { type: 'useAbility', playerId: 'p1', payload: { instanceId: b2.attacker.instanceId, abilityIndex: 0 } },
      b2.rng
    );
    assert.equal(res.error, null);
    if (!res.state.pendingChoice) continue; // tails — try the next seed
    const beedrill = res.state.pendingChoice.options.find((c) => c.name === 'Beedrill');
    assert.ok(beedrill, 'the evolution card is offered');
    const done = resolveAll(res, b2.rng);
    assert.equal(stackTopOf(done, 'p1', b2.attacker.instanceId).name, 'Beedrill');
    assert.equal(zone(done, 'p1', 'hand').length, 0, 'the evolution did not go to the hand');
    return;
  }
  assert.fail('no seed flipped heads');
});

// ── resetOnEvolve: evolving ends the locks (compendium 317) ──────────────────

test("evolving ends the attacker's can't-attack and can't-retreat locks (317)", () => {
  const b = board(
    'Search your deck for a card that evolves from this Pokémon and put it onto this Pokémon to evolve it. Then, shuffle your deck.',
    {
      name: 'Dwebble',
      setup: ({ p1 }) => {
        p1.zones.deck.push(evo('Crustle', 'Dwebble', 'Stage 1'));
      },
    }
  );
  b.attacker.cannotAttackUntilTurn = 5;
  b.attacker.cannotAttackAttackName = 'Rock Wrecker';
  b.attacker.cannotRetreatUntilTurn = 5;
  const res = resolveAll(attack(b), b.rng);
  const root = zone(res, 'p1', 'active').find((c) => c.instanceId === b.attacker.instanceId);
  assert.equal(stackTopOf(res, 'p1', b.attacker.instanceId).name, 'Crustle');
  assert.equal(root.cannotAttackUntilTurn ?? null, null, 'cannotAttackUntilTurn cleared');
  assert.equal(root.cannotAttackAttackName ?? null, null, 'cannotAttackAttackName cleared');
  assert.equal(root.cannotRetreatUntilTurn ?? null, null, 'cannotRetreatUntilTurn cleared');
});

// Special Conditions are removed by evolving — unless Sea of Nothingness keeps them.
test('evolving removes Special Conditions; Sea of Nothingness keeps them', () => {
  const text = 'Search your deck for a card that evolves from this Pokémon and put it onto this Pokémon to evolve it. Then, shuffle your deck.';
  const seaOfNothingness = createCard({
    instanceId: nextId++,
    name: 'Sea of Nothingness',
    supertype: 'Trainer',
    type: 'Stadium',
    text: 'Special Conditions are not removed when the Pokémon evolves or devolves.',
  });

  const withStadium = board(text, {
    name: 'Dwebble',
    setup: ({ state, p1 }) => {
      state.stadium = { card: seaOfNothingness, playedBy: 'p1' };
      p1.zones.active[0].specialCondition = 'Poisoned';
      p1.zones.active[0].poisoned = true;
      p1.zones.active[0].poisonCounters = 2;
      p1.zones.deck.push(evo('Crustle', 'Dwebble', 'Stage 1'));
    },
  });
  const kept = resolveAll(attack(withStadium), withStadium.rng);
  const keptRoot = zone(kept, 'p1', 'active').find((c) => c.instanceId === withStadium.attacker.instanceId);
  assert.equal(keptRoot.poisoned, true, 'Sea of Nothingness keeps the Poison marker');

  const without = board(text, {
    name: 'Dwebble',
    setup: ({ p1 }) => {
      p1.zones.active[0].specialCondition = 'Poisoned';
      p1.zones.active[0].poisoned = true;
      p1.zones.active[0].poisonCounters = 2;
      p1.zones.deck.push(evo('Crustle', 'Dwebble', 'Stage 1'));
    },
  });
  const cleared = resolveAll(attack(without), without.rng);
  const clearedRoot = zone(cleared, 'p1', 'active').find((c) => c.instanceId === without.attacker.instanceId);
  assert.equal(clearedRoot.poisoned ?? null, null, 'Poison removed by evolving');
  assert.equal(clearedRoot.poisonCounters ?? null, null, 'poison counters removed by evolving');
});
