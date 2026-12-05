// The reads the stack guard found (design 093, slice 2): each place below used to ask the Basic
// under an evolved Pokémon what the Pokémon is. One case per behaviour that changed.
// Card text: out/pkmn-pokemon-cards.json and out/pkmn-trainer-cards.json, the row named beside each
// case. HP, Retreat Costs and attack costs are set for the test, not looked up.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGameState, createPlayerZones } from '../state.mjs';
import { createCard } from '../cards.mjs';
import { createRng } from '../rng.mjs';
import { applyCommand, validateLegality } from '../reduce.mjs';
import { computeEffectiveRetreatCost } from '../reduce/retreat.mjs';
import { stadiumExtraAttacks } from '../rules/stadium-effects.mjs';
import { hasCondition } from '../rules/special-conditions.mjs';
import { guardStacks } from '../pokemon-in-play.mjs';

let nextId = 1;
const card = (extra) => createCard({ instanceId: nextId++, ...extra });
const pokemon = (name, extra = {}) => card({ name, supertype: 'Pokémon', stage: 'Basic', hp: 100, ...extra });
const ability = (name, text, type = 'Ability') => ({ name, type, text });
const attackOf = (name, text = '', damage = '') => ({ name, cost: [], damage, text });
const stadium = (name, text) => card({ name, supertype: 'Trainer', subtypes: ['Stadium'], text });

/** Puts a Pokémon into `zone`: the Basic, then each Evolution attached to it. Returns the root. */
function stack(zone, basic, ...evolutions) {
  zone.push(basic);
  for (const evolution of evolutions) {
    evolution.attachedTo = basic.instanceId;
    zone.push(evolution);
  }
  return basic;
}

function game({ turn = 3 } = {}) {
  nextId = 1;
  const state = createGameState({ gameId: 'stack-reads', seed: 11, rulesEnabled: true });
  for (const id of ['p1', 'p2']) {
    state.players[id] = { playerId: id, username: id, zones: createPlayerZones(), flags: { abilitiesUsed: {} } };
    for (let i = 0; i < 6; i++) state.players[id].zones.prizes.push(card({ name: `${id} prize ${i}` }));
    for (let i = 0; i < 8; i++) state.players[id].zones.deck.push(card({ name: `${id} deck ${i}` }));
  }
  state.turn = { player: 'p1', number: turn, phase: 'main' };
  return { state, p1: state.players.p1.zones, p2: state.players.p2.zones, rng: createRng(11) };
}

function attack(g, attackIndex = 0) {
  const res = applyCommand(g.state, { type: 'attack', playerId: 'p1', payload: { attackIndex } }, g.rng);
  assert.equal(res.error, null);
  return res;
}

const zoneOf = (res, playerId, zoneId) => res.state.players[playerId].zones[zoneId];
const rootOf = (res, playerId, zoneId = 'active') => zoneOf(res, playerId, zoneId).find((c) => !c.attachedTo);
/** A read made the way a command makes it: with the guard armed on `state`. */
const guarded = (state, read) => guardStacks(state, read);

// Garganacl ex (Stellar Crown 089).
const garganaclEx = (extra = {}) =>
  pokemon('Garganacl ex', {
    stage: 'Stage 2',
    hp: 340,
    subtypes: ['Stage 2', 'ex'],
    abilities: [ability('Salty Body', "This Pokémon can't be affected by any Special Conditions.")],
    attacks: [attackOf('Block Hammer', '', 170)],
    ...extra,
  });
const garganaclExStack = (zone) =>
  stack(zone, pokemon('Nacli', { hp: 70 }), pokemon('Naclstack', { stage: 'Stage 1', hp: 100 }), garganaclEx());

// Qwilfish (Flashfire 21).
const qwilfish = () =>
  pokemon('Qwilfish', { attacks: [attackOf('Poison Sting', "Your opponent's Active Pokémon is now Poisoned.", 20)] });

test('a Special Condition asks the card on top whether the Pokémon can be affected', () => {
  const immuneOnTop = game();
  immuneOnTop.p1.active.push(qwilfish());
  garganaclExStack(immuneOnTop.p2.active);
  assert.equal(hasCondition(rootOf(attack(immuneOnTop), 'p2'), 'Poisoned'), false, 'Salty Body is the Pokémon’s Ability');

  // Roselia (Dragon 9): its Poké-Body stops being the Pokémon's once Roserade is on top.
  const immuneUnderneath = game();
  immuneUnderneath.p1.active.push(qwilfish());
  stack(
    immuneUnderneath.p2.active,
    pokemon('Roselia', { abilities: [ability('Thick Skin', "Roselia can't be affected by any Special Conditions.", 'Poké-Body')] }),
    pokemon('Roserade', { stage: 'Stage 1', hp: 110 })
  );
  assert.equal(hasCondition(rootOf(attack(immuneUnderneath), 'p2'), 'Poisoned'), true);
});

test('Beach Court (Scarlet & Violet 167) lowers the Retreat Cost of Basic Pokémon, not of what evolved from one', () => {
  const g = game();
  g.state.stadium = stadium(
    'Beach Court',
    'The Retreat Cost of each Basic Pokémon in play (both yours and your opponent’s) is {C} less.'
  );
  const evolved = stack(
    g.p1.active,
    pokemon('Charmander', { retreatCost: 1 }),
    pokemon('Charmeleon', { stage: 'Stage 1', retreatCost: 2 })
  );
  const basic = pokemon('Squirtle', { retreatCost: 1 });
  g.p1.bench.push(basic);

  assert.equal(guarded(g.state, () => computeEffectiveRetreatCost(g.state, evolved, 'p1')), 2);
  assert.equal(guarded(g.state, () => computeEffectiveRetreatCost(g.state, basic, 'p1', { zoneId: 'bench' })), 0);
});

test('Holon Lake (Holon Phantoms 87) gives Delta Call to a Pokémon whose top card has δ on it', () => {
  const g = game();
  const holonLake = stadium(
    'Holon Lake',
    'Each player’s Pokémon that has δ on its card can use attacks on this card instead of its own. {C} → Delta Call Search your deck for a Pokémon that has δ on its card, show it to your opponent, and put it into your hand. Shuffle your deck afterward.'
  );
  const deltaOnTop = stack(g.p1.active, pokemon('Dratini'), pokemon('Dragonair δ', { stage: 'Stage 1' }));
  const deltaUnderneath = stack(g.p1.bench, pokemon('Dratini δ'), pokemon('Dragonair', { stage: 'Stage 1' }));
  const grantedTo = (zoneCards, root) =>
    guarded(g.state, () => stadiumExtraAttacks(holonLake, { zoneCards, root, isActive: true })).map((a) => a.name);

  assert.deepEqual(grantedTo(g.p1.active, deltaOnTop), ['Delta Call']);
  assert.deepEqual(grantedTo(g.p1.bench, deltaUnderneath), []);
});

test('Mew VMAX (30th Celebration 114) Cross Fusion Strike copies from a Bench whose top card is a Fusion Strike Pokémon', () => {
  const g = game();
  g.p1.active.push(
    pokemon('Mew VMAX', {
      stage: 'VMAX',
      attacks: [attackOf('Cross Fusion Strike', "Choose 1 of your Benched Fusion Strike Pokémon's attacks and use it as this attack.")],
    })
  );
  g.p2.active.push(pokemon('Defender', { hp: 300 }));
  // Constructed Bench: the Fusion Strike mark is printed on one card of each stack only.
  stack(
    g.p1.bench,
    pokemon('Plain Basic', { attacks: [attackOf('Under Move', '', 10)] }),
    pokemon('Fusion Evolution', { stage: 'Stage 1', subtypes: ['Stage 1', 'Fusion Strike'], attacks: [attackOf('Top Move', '', 40)] })
  );
  stack(
    g.p1.bench,
    pokemon('Fusion Basic', { subtypes: ['Basic', 'Fusion Strike'], attacks: [attackOf('Covered Move', '', 10)] }),
    pokemon('Plain Evolution', { stage: 'Stage 1', attacks: [attackOf('Plain Move', '', 40)] })
  );

  assert.deepEqual(
    attack(g).state.pendingChoice.options.map((o) => o.name),
    ['Fusion Evolution: Top Move']
  );
});

test('Ampharos δ (Dragon Frontiers 1) Delta Circle counts the Pokémon whose top card has δ on it', () => {
  const g = game();
  g.p1.active.push(
    pokemon('Ampharos δ', {
      stage: 'Stage 2',
      subtypes: ['Stage 2', 'Delta Species'],
      attacks: [
        attackOf('Delta Circle', 'Does 20 damage plus 10 more damage for each Pokémon you have in play that has δ on its card.', '20+'),
      ],
    })
  );
  g.p2.active.push(pokemon('Defender', { hp: 300 }));
  stack(g.p1.bench, pokemon('Dratini'), pokemon('Dragonair δ', { stage: 'Stage 1', subtypes: ['Stage 1', 'Delta Species'] }));
  stack(g.p1.bench, pokemon('Dratini δ', { subtypes: ['Basic', 'Delta Species'] }), pokemon('Dragonair', { stage: 'Stage 1' }));

  assert.equal(rootOf(attack(g), 'p2').damage, 40, 'Ampharos δ and Dragonair δ');
});

test('Mega Gengar ex (Mega Evolution Promos 073) Shadowy Concealment sees an evolved Pokémon ex attacking', () => {
  const g = game();
  garganaclExStack(g.p1.active);
  g.p2.active.push(pokemon('Zorua', { hp: 70, types: ['Darkness'] }));
  g.p2.bench.push(
    pokemon('Mega Gengar ex', {
      stage: 'Stage 2',
      types: ['Darkness'],
      subtypes: ['Stage 2', 'ex', 'Mega'],
      abilities: [
        ability(
          'Shadowy Concealment',
          "If 1 of your {D} Pokémon is Knocked Out by damage from an attack from your opponent's Pokémon ex, that player takes 1 fewer Prize card. The effect of Shadowy Concealment doesn't stack."
        ),
      ],
    })
  );

  const res = attack(g);
  assert.equal(zoneOf(res, 'p2', 'discard').some((c) => c.name === 'Zorua'), true, 'Zorua is Knocked Out');
  assert.equal(zoneOf(res, 'p1', 'prizes').length, 6, 'one Prize fewer than the one Zorua gives');
  assert.equal(res.state.pendingChoice?.kind === 'prize', false);
});

test('Genesect (Unbroken Bonds 127) Fast-Flight Configuration sees an evolved Pokémon-GX', () => {
  const g = game();
  const genesect = pokemon('Genesect', {
    retreatCost: 2,
    abilities: [
      ability(
        'Fast-Flight Configuration',
        'If your opponent has any Pokémon-GX or Pokémon-EX in play, this Pokémon has no Retreat Cost.'
      ),
    ],
  });
  g.p1.active.push(genesect);
  g.p2.active.push(pokemon('Defender'));
  assert.equal(guarded(g.state, () => computeEffectiveRetreatCost(g.state, genesect, 'p1')), 2);

  // Decidueye-GX (Sun & Moon 12) on Dartrix on Rowlet.
  stack(
    g.p2.bench,
    pokemon('Rowlet'),
    pokemon('Dartrix', { stage: 'Stage 1' }),
    pokemon('Decidueye-GX', { stage: 'Stage 2', subtypes: ['Stage 2', 'GX'] })
  );
  assert.equal(guarded(g.state, () => computeEffectiveRetreatCost(g.state, genesect, 'p1')), 0);
});

test('Beldum (Celestial Storm 92) Conductive Body counts the Beldum on the Bench, not what evolved from one', () => {
  const g = game();
  const conductiveBody = ability(
    'Conductive Body',
    'As long as this Pokémon is your Active Pokémon, its Retreat Cost is {C} less for each Beldum on your Bench.'
  );
  const beldum = () => pokemon('Beldum', { retreatCost: 3, abilities: [conductiveBody] });
  const active = beldum();
  g.p1.active.push(active);
  const benched = beldum();
  g.p1.bench.push(benched);
  stack(g.p1.bench, beldum(), pokemon('Metang', { stage: 'Stage 1', retreatCost: 2 }));

  assert.equal(guarded(g.state, () => computeEffectiveRetreatCost(g.state, active, 'p1')), 2);
  // "As long as this Pokémon is your Active Pokémon": a Beldum on the Bench keeps its printed cost.
  assert.equal(guarded(g.state, () => computeEffectiveRetreatCost(g.state, benched, 'p1', { zoneId: 'bench' })), 3);
});

// Luxio (Perfect Order 027) on Shinx, evolved into this turn.
function luxioBoard({ opponentIsEx }) {
  const g = game({ turn: 5 });
  const shinx = stack(
    g.p1.active,
    pokemon('Shinx', { hp: 60, enteredPlayTurn: 3 }),
    pokemon('Luxio', {
      stage: 'Stage 1',
      evolvesFrom: 'Shinx',
      enteredPlayTurn: 5,
      abilities: [
        ability(
          'Fighting Roar',
          "If your opponent's Active Pokémon is a Pokémon ex, this Pokémon can evolve during your first turn or the turn you play it."
        ),
      ],
    })
  );
  g.state.players.p1.flags.evolved = { [shinx.instanceId]: true };
  const luxray = pokemon('Luxray', { stage: 'Stage 2', evolvesFrom: 'Luxio' });
  g.p1.hand.push(luxray);
  if (opponentIsEx) garganaclExStack(g.p2.active);
  else g.p2.active.push(pokemon('Defender'));
  return validateLegality(g.state, {
    type: 'attachCard',
    playerId: 'p1',
    payload: { instanceId: luxray.instanceId, targetInstanceId: shinx.instanceId },
  });
}

test('Luxio (Perfect Order 027) Fighting Roar: the Ability on top lets it evolve the turn it was played', () => {
  assert.equal(luxioBoard({ opponentIsEx: true }).allowed, true, 'facing an evolved Pokémon ex');
  const blocked = luxioBoard({ opponentIsEx: false });
  assert.equal(blocked.allowed, false);
  assert.match(blocked.reason, /Already evolved/);
});

test('an Ability on a card under an Evolution cannot be used', () => {
  const g = game();
  // Shinx (Paldea Evolved 068).
  const shinx = stack(
    g.p1.active,
    pokemon('Shinx', {
      abilities: [
        ability(
          'Big Roar',
          "Once during your turn, if this Pokémon is in the Active Spot, you may switch out your opponent's Active Pokémon to the Bench. (Your opponent chooses the new Active Pokémon.)"
        ),
      ],
    }),
    pokemon('Luxio', { stage: 'Stage 1' })
  );
  g.p2.active.push(pokemon('Defender'));
  g.p2.bench.push(pokemon('Benched'));

  const res = applyCommand(
    g.state,
    { type: 'useAbility', playerId: 'p1', payload: { instanceId: shinx.instanceId, abilityIndex: 0 } },
    g.rng
  );
  assert.equal(res.error, 'stale_view');
  assert.equal(rootOf(res, 'p2').name, 'Defender');
});

test('Regirock (Journey Together 082) Rock Armor: an Ancient Booster Energy Capsule (Temporal Forces 140) is not an Energy', () => {
  const damageTaken = (attachment) => {
    const g = game();
    g.p1.active.push(pokemon('Attacker', { attacks: [attackOf('Strike', '', 50)] }));
    const regirock = pokemon('Regirock', {
      hp: 130,
      abilities: [
        ability(
          'Rock Armor',
          'If this Pokémon has any Energy attached, it takes 30 less damage from attacks (after applying Weakness and Resistance).'
        ),
      ],
    });
    g.p2.active.push(regirock, card({ ...attachment, attachedTo: regirock.instanceId }));
    return rootOf(attack(g), 'p2').damage;
  };

  const capsule = {
    name: 'Ancient Booster Energy Capsule',
    supertype: 'Trainer',
    subtypes: ['Pokémon Tool'],
    text: 'The Ancient Pokémon this card is attached to gets +60 HP, recovers from all Special Conditions, and can’t be affected by any Special Conditions.',
  };
  const fighting = { name: 'Basic Fighting Energy', supertype: 'Energy', subtypes: ['Basic'], energyType: 'Fighting' };
  assert.equal(damageTaken(capsule), 50);
  assert.equal(damageTaken(fighting), 20);
});

test('Tsareena V (Fusion Strike 021) Queen’s Orders offers each Benched Pokémon under the name on top', () => {
  const g = game();
  g.p1.active.push(
    pokemon('Tsareena V', {
      attacks: [
        attackOf(
          "Queen's Orders",
          'You may discard any number of your Benched Pokémon. This attack does 40 more damage for each Benched Pokémon you discarded in this way.',
          '20+'
        ),
      ],
    })
  );
  g.p2.active.push(pokemon('Defender', { hp: 300 }));
  stack(g.p1.bench, pokemon('Bounsweet'), pokemon('Steenee', { stage: 'Stage 1' }));

  const res = attack(g);
  assert.deepEqual(res.state.pendingChoice.options.map((o) => o.name), ['Steenee']);
});

test('Lisia’s Appeal (Surging Sparks 246) switches in a Benched Basic Pokémon, not what evolved from one', () => {
  const g = game();
  g.state.players.p1.flags.supporterPlayed = false;
  g.p1.active.push(pokemon('Attacker'));
  g.p2.active.push(pokemon('Defender'));
  stack(g.p2.bench, pokemon('Charmander'), pokemon('Charmeleon', { stage: 'Stage 1' }));
  const lisia = card({
    name: 'Lisia’s Appeal',
    type: 'Trainer',
    trainerType: 'Supporter',
    text: 'Switch in 1 of your opponent’s Benched Basic Pokémon to the Active Spot. If you do, the new Active Pokémon is now Confused.',
  });
  g.p1.hand.push(lisia);

  const res = applyCommand(
    g.state,
    { type: 'moveCard', playerId: 'p1', payload: { instanceId: lisia.instanceId, from: 'hand', to: 'board' } },
    g.rng
  );
  assert.equal(rootOf(res, 'p2').name, 'Defender', 'the evolved Pokémon is not a Basic Pokémon');
  assert.equal(res.state.pendingChoice, null);
});
