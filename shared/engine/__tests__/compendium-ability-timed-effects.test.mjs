// Slice 3 — activated Abilities' timed effects (design 075). Optional, timed
// Abilities ("you may prevent all damage … until the end of your opponent's
// next turn") are no standing passives: they only do something when used, and
// the used effect then survives Bench moves and later Ability locks.
// Rulings: 1507, 1506, 1651, 1801, 1569, 1913, 256, 1586.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGameState } from '../state.mjs';
import { createCard } from '../cards.mjs';
import { createRng } from '../rng.mjs';
import { applyCommand } from '../reduce.mjs';
import { parseTimedAbilityEffect } from '../rules/ability-effects.mjs';

const STANCE =
  "When you play this Pokémon from your hand to evolve 1 of your Pokémon during your turn, you may prevent all damage from and effects of attacks from your opponent's Pokémon done to this Pokémon until the end of your opponent's next turn.";
const DUMMY_DOLL =
  "When you play this Pokémon from your hand onto your Bench during your turn, you may prevent all damage done to this Mimikyu V by attacks from your opponent's Pokémon until the end of your opponent's next turn.";
const SHIELD_STAR =
  "During your turn, you may use this Ability. During your opponent's next turn, all of your Pokémon take 100 less damage from attacks from your opponent's Pokémon (after applying Weakness and Resistance). (This includes Pokémon that come into play during this turn or during your opponent's next turn.)";
const ENTHUSIASTIC_DANCE =
  "When you play this Pokémon from your hand to evolve 1 of your Pokémon during your turn, you may use this Ability. During this turn, your Basic Pokémon's attacks do 100 more damage to your opponent's Active Pokémon (before applying Weakness and Resistance).";

const mon = (props) => createCard({ supertype: 'Pokémon', stage: 'Basic', ...props });

function game() {
  const state = createGameState({
    players: { p1: { username: 'Ash' }, p2: { username: 'Gary' } },
    rulesEnabled: true,
  });
  state.turn = { player: 'p1', number: 4, phase: 'main' };
  for (const pid of ['p1', 'p2']) {
    for (let i = 0; i < 6; i++) {
      state.players[pid].zones.prizes.push(mon({ name: 'Prize' }));
      state.players[pid].zones.deck.push(mon({ name: 'Deck Card' }));
    }
  }
  return state;
}

const attackAs = (state, playerId, attackIndex = 0, rng) =>
  applyCommand(state, { type: 'attack', payload: { attackIndex }, playerId }, rng || createRng(5));
const passAs = (state, playerId, rng) =>
  applyCommand(state, { type: 'pass', playerId }, rng || createRng(5));

test('parseTimedAbilityEffect: the three printed wordings', () => {
  assert.deepEqual(parseTimedAbilityEffect(STANCE), {
    kind: 'preventDamageAndEffects',
    scope: 'pokemon',
  });
  assert.deepEqual(parseTimedAbilityEffect(DUMMY_DOLL), {
    kind: 'preventDamage',
    scope: 'pokemon',
  });
  assert.deepEqual(parseTimedAbilityEffect(SHIELD_STAR), {
    kind: 'reduceDamage',
    scope: 'side',
    amount: 100,
    afterWR: true,
  });
  assert.equal(parseTimedAbilityEffect('This Pokémon takes 30 less damage from attacks.'), null);
});

// Espathra Stance (corpus row: pkmn-pokemon-cards.json Paradox Rift 197).
test('Espathra Stance: unused takes 50; used prevents until the end of the next turn (1507/1506)', () => {
  const rng = createRng(5);
  const setup = () => {
    const state = game();
    state.players.p1.zones.active.push(mon({ instanceId: 1, name: 'Flittle', hp: 200 }));
    state.players.p1.zones.hand.push(
      mon({ instanceId: 2, name: 'Espathra', stage: 'Stage 1', hp: 200, evolvesFrom: 'Flittle', abilities: [{ name: 'Stance', text: STANCE }] })
    );
    state.players.p2.zones.active.push(
      mon({ instanceId: 3, name: 'Attacker', hp: 200, attacks: [{ name: 'Hit', cost: [], damage: '50', text: '' }] })
    );
    return state;
  };

  // Unused: the wording is not a passive — full 50 lands.
  let res = applyCommand(setup(), { type: 'attachCard', payload: { instanceId: 2, targetInstanceId: 1 }, playerId: 'p1' }, rng);
  assert.equal(res.error, null);
  res = passAs(res.state, 'p1', rng);
  res = attackAs(res.state, 'p2', 0, rng);
  assert.equal(res.error, null);
  assert.equal(res.state.players.p1.zones.active.find((c) => c.instanceId === 1).damage, 50);

  // Used: 0 during the opponent's next turn, then 50 again the turn after.
  res = applyCommand(setup(), { type: 'attachCard', payload: { instanceId: 2, targetInstanceId: 1 }, playerId: 'p1' }, rng);
  res = applyCommand(res.state, { type: 'useAbility', payload: { instanceId: 2, abilityIndex: 0 }, playerId: 'p1' }, rng);
  assert.equal(res.error, null);
  res = passAs(res.state, 'p1', rng);
  res = attackAs(res.state, 'p2', 0, rng);
  assert.equal(res.state.players.p1.zones.active.find((c) => c.instanceId === 1).damage, 0);
  // The attack ended p2's turn; p1 passes and p2's next attack lands again.
  res = passAs(res.state, 'p1', rng);
  res = attackAs(res.state, 'p2', 0, rng);
  assert.equal(res.error, null);
  assert.equal(res.state.players.p1.zones.active.find((c) => c.instanceId === 1).damage, 50);
});

// Mimikyu V Dummy Doll (corpus row: pkmn-pokemon-cards.json Brilliant Stars TG16).
test('Dummy Doll on the Bench survives a later Path to the Peak (1569, 256, 1913)', () => {
  const rng = createRng(5);
  const state = game();
  state.players.p1.zones.active.push(mon({ instanceId: 1, name: 'Active Helper', hp: 200 }));
  state.players.p1.zones.bench.push(
    mon({ instanceId: 4, name: 'Mimikyu V', hp: 200, subtypes: ['V'], abilities: [{ name: 'Dummy Doll', text: DUMMY_DOLL }] })
  );
  state.players.p2.zones.active.push(
    mon({
      instanceId: 3,
      name: 'Sniper',
      hp: 200,
      attacks: [{ name: 'Snipe', cost: [], damage: '0', text: "This attack also does 30 damage to 1 of your opponent's Benched Pokémon." }],
    })
  );
  // Play Mimikyu V from hand onto the Bench, then use Dummy Doll this turn.
  state.players.p1.zones.hand.push(
    mon({ instanceId: 4, name: 'Mimikyu V', hp: 200, subtypes: ['V'], abilities: [{ name: 'Dummy Doll', text: DUMMY_DOLL }] })
  );
  state.players.p1.zones.bench.length = 0;
  let res = applyCommand(state, { type: 'moveCard', payload: { instanceId: 4, from: 'hand', to: 'bench' }, playerId: 'p1' }, rng);
  assert.equal(res.error, null);
  res = applyCommand(res.state, { type: 'useAbility', payload: { instanceId: 4, abilityIndex: 0 }, playerId: 'p1' }, rng);
  assert.equal(res.error, null);
  assert.ok((res.state.players.p1.abilityEffects || []).some((e) => e.kind === 'preventDamage'));
  // Path to the Peak (corpus CRE 148) suppresses Pokémon V Abilities — the used
  // effect still holds (1569).
  res.state.stadium = { card: createCard({ instanceId: 50, name: 'Path to the Peak', supertype: 'Trainer', trainerType: 'Stadium', text: "Each player's Pokémon V and Pokémon-GX in play have no Abilities." }) };
  res = passAs(res.state, 'p1', rng);
  res = attackAs(res.state, 'p2', 0, rng);
  assert.equal(res.error, null);
  const mimikyuRoot = res.state.players.p1.zones.bench.find((c) => c.instanceId === 4);
  assert.equal(mimikyuRoot.damage || 0, 0, 'the used Dummy Doll still shields the Bench');
});

// Zamazenta VSTAR Shield Star (corpus row: pkmn-pokemon-cards.json Crown Zenith 099).
test('Shield Star: unused takes 150; used reduces to 50 and survives its holder leaving play (1801)', () => {
  const rng = createRng(5);
  const setup = () => {
    const state = game();
    state.players.p1.zones.active.push(
      mon({ instanceId: 1, name: 'Zamazenta VSTAR', hp: 280, subtypes: ['VSTAR'], abilities: [{ name: 'Shield Star', text: SHIELD_STAR }] })
    );
    state.players.p1.zones.bench.push(mon({ instanceId: 6, name: 'Promoted', hp: 300 }));
    state.players.p2.zones.active.push(
      mon({ instanceId: 3, name: 'Attacker', hp: 200, attacks: [{ name: 'Hit', cost: [], damage: '150', text: '' }] })
    );
    return state;
  };

  // Unused: full 150.
  let res = passAs(setup(), 'p1', rng);
  res = attackAs(res.state, 'p2', 0, rng);
  assert.equal(res.error, null);
  assert.equal(res.state.players.p1.zones.active.find((c) => c.instanceId === 1).damage, 150);

  // Used, then the holder leaves play before the opponent's turn: the side-wide
  // effect still guards every remaining Pokémon (1801).
  const state = setup();
  res = applyCommand(state, { type: 'useAbility', payload: { instanceId: 1, abilityIndex: 0 }, playerId: 'p1' }, rng);
  assert.equal(res.error, null);
  assert.ok((res.state.players.p1.abilityEffects || []).some((e) => e.scope === 'side'));
  // Zamazenta VSTAR leaves play (a "return to hand" effect); the bench promotes.
  const after = res.state;
  const zama = after.players.p1.zones.active.splice(
    after.players.p1.zones.active.findIndex((c) => c.instanceId === 1),
    1
  );
  after.players.p1.zones.hand.push(...zama);
  const promoted = after.players.p1.zones.bench.splice(0, 1);
  after.players.p1.zones.active.push(...promoted);
  res = passAs(after, 'p1', rng);
  res = attackAs(res.state, 'p2', 0, rng);
  assert.equal(res.error, null);
  assert.equal(res.state.players.p1.zones.active.find((c) => c.instanceId === 6).damage, 50);
});

// Ludicolo Enthusiastic Dance (corpus row: pkmn-pokemon-cards.json Evolving Skies 034).
test('Enthusiastic Dance: unused 30; used 130 this turn (1586)', () => {
  const rng = createRng(5);
  const setup = () => {
    const state = game();
    state.players.p1.zones.active.push(
      mon({ instanceId: 5, name: 'Basic Attacker', hp: 120, attacks: [{ name: 'Jab', cost: [], damage: '30', text: '' }] })
    );
    state.players.p1.zones.bench.push(mon({ instanceId: 10, name: 'Lotad', hp: 60 }));
    state.players.p2.zones.active.push(mon({ instanceId: 3, name: 'Defender', hp: 400 }));
    state.players.p1.zones.hand.push(
      mon({ instanceId: 2, name: 'Ludicolo', stage: 'Stage 1', hp: 140, evolvesFrom: 'Lotad', abilities: [{ name: 'Enthusiastic Dance', text: ENTHUSIASTIC_DANCE }] })
    );
    return state;
  };
  let res = applyCommand(setup(), { type: 'attachCard', payload: { instanceId: 2, targetInstanceId: 10 }, playerId: 'p1' }, rng);
  res = attackAs(res.state, 'p1', 0, rng);
  assert.equal(res.state.players.p2.zones.active.find((c) => c.instanceId === 3).damage, 30);

  res = applyCommand(setup(), { type: 'attachCard', payload: { instanceId: 2, targetInstanceId: 10 }, playerId: 'p1' }, rng);
  res = applyCommand(res.state, { type: 'useAbility', payload: { instanceId: 2, abilityIndex: 0 }, playerId: 'p1' }, rng);
  assert.equal(res.error, null);
  res = attackAs(res.state, 'p1', 0, rng);
  assert.equal(res.state.players.p2.zones.active.find((c) => c.instanceId === 3).damage, 130);
});

// Garchomp Sonic Slip (corpus row: pkmn-pokemon-cards.json Brilliant Stars 109).
test('Sonic Slip unused: Garchomp takes the damage', () => {
  const rng = createRng(5);
  const state = game();
  state.players.p1.zones.active.push(mon({ instanceId: 1, name: 'Gabite', hp: 200 }));
  state.players.p1.zones.hand.push(
    mon({ instanceId: 2, name: 'Garchomp', stage: 'Stage 1', hp: 200, evolvesFrom: 'Gabite', abilities: [{ name: 'Sonic Slip', text: STANCE.replace(/from your hand to evolve 1 of your Pokémon/, 'from your hand to evolve 1 of your Pokémon') }] })
  );
  state.players.p2.zones.active.push(
    mon({ instanceId: 3, name: 'Attacker', hp: 200, attacks: [{ name: 'Hit', cost: [], damage: '60', text: '' }] })
  );
  let res = applyCommand(state, { type: 'attachCard', payload: { instanceId: 2, targetInstanceId: 1 }, playerId: 'p1' }, rng);
  assert.equal(res.error, null);
  res = passAs(res.state, 'p1', rng);
  res = attackAs(res.state, 'p2', 0, rng);
  assert.equal(res.error, null);
  assert.equal(res.state.players.p1.zones.active.find((c) => c.instanceId === 1).damage, 60);
});
