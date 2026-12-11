// Slice 7 — the resumable turn-end sequence (design 075). Prizes settle before
// promotions (next-turn player first), end-of-turn effects run before Pokémon
// Checkup, the turn advances only after the sequence finishes, and promotions
// during the sequence belong to the ending turn.
// Rulings: 817, 815, 818, 244, 2239, 343, 2265, 1944.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGameState } from '../state.mjs';
import { createCard } from '../cards.mjs';
import { createRng } from '../rng.mjs';
import { applyCommand } from '../reduce.mjs';

const mon = (props) => createCard({ supertype: 'Pokémon', stage: 'Basic', ...props });

function game() {
  const state = createGameState({
    players: { p1: { username: 'Ash' }, p2: { username: 'Gary' } },
    rulesEnabled: true,
  });
  state.turn = { player: 'p1', number: 4, phase: 'main' };
  let fid = 500;
  for (const pid of ['p1', 'p2']) {
    for (let i = 0; i < 6; i++) {
      state.players[pid].zones.prizes.push(mon({ instanceId: fid++, name: 'Prize' }));
      state.players[pid].zones.deck.push(mon({ instanceId: fid++, name: 'Deck Card' }));
    }
  }
  return state;
}

const rng = createRng(5);
const resolve = (res, selection) => {
  const choice = res.state.pendingChoice;
  assert.ok(choice, 'a choice pends');
  return applyCommand(
    res.state,
    {
      type: 'resolveChoice',
      payload: { choiceId: choice.choiceId, selection },
      playerId: choice.player,
    },
    rng
  );
};

test('a KO settles Prizes before promotion, and the turn waits (817, 244, 2239)', () => {
  const state = game();
  state.players.p1.zones.active.push(
    mon({ instanceId: 1, name: 'Attacker', hp: 200, attacks: [{ name: 'Hit', cost: [], damage: '200', text: '' }] })
  );
  state.players.p2.zones.active.push(mon({ instanceId: 2, name: 'Victim', hp: 100 }));
  state.players.p2.zones.bench.push(mon({ instanceId: 6, name: 'Bench A', hp: 100 }), mon({ instanceId: 7, name: 'Bench B', hp: 100 }));
  let res = applyCommand(state, { type: 'attack', payload: { attackIndex: 0 }, playerId: 'p1' }, rng);
  assert.equal(res.error, null);
  // Prizes first, for the attacker.
  assert.equal(res.state.pendingChoice?.player, 'p1');
  assert.ok(res.events.some((e) => e.type === 'prizeChoiceRequested' && e.playerId === 'p1'));
  assert.equal(res.state.turn.number, 4, 'the turn has not advanced while the choice pends');
  assert.equal(res.state.turnEnd?.step, 'kos');
  res = resolve(res, [res.state.pendingChoice.options[0].instanceId]);
  assert.equal(res.error, null);
  // Then the promotion choice, for the KO'd player.
  assert.equal(res.state.pendingChoice?.player, 'p2');
  assert.equal(res.state.pendingChoice.resumeToken.effectType, 'promote');
  assert.equal(res.state.turn.number, 4, 'still the ending turn');
  res = resolve(res, [6]);
  assert.equal(res.error, null);
  // The sequence finished: the turn advanced and the machine is gone.
  assert.equal(res.state.turn.player, 'p2');
  assert.equal(res.state.turn.number, 5);
  assert.equal(res.state.turnEnd, undefined);
});

// Mega Lopunny ex Gale Thrust (corpus row: pkmn-pokemon-cards.json Phantasmal
// Flames 128) — "If this Pokémon moved from your Bench to the Active Spot this
// turn, +170": a promotion during the opponent's turn-end is NOT this turn.
test('Gale Thrust after a KO promotion: 60, no bonus (343, 2265)', () => {
  const state = game();
  state.players.p1.zones.active.push(
    mon({ instanceId: 1, name: 'Attacker', hp: 200, attacks: [{ name: 'Hit', cost: [], damage: '200', text: '' }] })
  );
  state.players.p2.zones.active.push(mon({ instanceId: 2, name: 'Victim', hp: 100 }));
  // A single benched Mega Lopunny ex auto-promotes once the prizes settle.
  state.players.p2.zones.bench.push(
    mon({
      instanceId: 6,
      name: 'Mega Lopunny ex',
      hp: 260,
      attacks: [
        { name: 'Gale Thrust', cost: [], damage: '60+', text: 'If this Pokémon moved from your Bench to the Active Spot this turn, this attack does 170 more damage.' },
      ],
    })
  );
  state.players.p1.zones.bench.push(mon({ instanceId: 9, name: 'Sacrifice', hp: 30 }));
  let res = applyCommand(state, { type: 'attack', payload: { attackIndex: 0 }, playerId: 'p1' }, rng);
  res = resolve(res, [res.state.pendingChoice.options[0].instanceId]);
  assert.equal(res.error, null);
  // Auto-promoted with a single bench card; the turn advanced.
  assert.equal(res.state.players.p2.zones.active[0].instanceId, 6);
  assert.equal(res.state.turn.player, 'p2');
  // p2 attacks with Gale Thrust: the promotion happened on p1's turn — no bonus.
  res = applyCommand(res.state, { type: 'attack', payload: { attackIndex: 0 }, playerId: 'p2' }, rng);
  assert.equal(res.error, null);
  const lopunny = res.state.players.p2.zones.active.find((c) => c.instanceId === 6);
  assert.equal(lopunny.movedToActiveTurn, 4, 'stamped with the ending turn');
  const attacker = res.state.players.p1.zones.active.find((c) => c.instanceId === 1);
  assert.equal(attacker.damage, 60, 'no Gale Thrust bonus for a last-turn promotion');
});

test('recoil KOs both Actives: the next-turn player takes Prizes and promotes first (815, 818)', () => {
  const state = game();
  state.players.p1.zones.active.push(
    mon({
      instanceId: 1,
      name: 'Reckless',
      hp: 100,
      attacks: [{ name: 'Double Edge', cost: [], damage: '100', text: 'This Pokémon also does 100 damage to itself.' }],
    })
  );
  state.players.p1.zones.bench.push(mon({ instanceId: 8, name: 'P1 Backup', hp: 100 }));
  state.players.p2.zones.active.push(mon({ instanceId: 2, name: 'Victim', hp: 100 }));
  state.players.p2.zones.bench.push(mon({ instanceId: 6, name: 'P2 Backup A', hp: 100 }), mon({ instanceId: 7, name: 'P2 Backup B', hp: 100 }));
  let res = applyCommand(state, { type: 'attack', payload: { attackIndex: 0 }, playerId: 'p1' }, rng);
  assert.equal(res.error, null);
  // All Prizes settle first, next-turn player first: p2, then p1 (815/818).
  assert.equal(res.state.pendingChoice?.player, 'p2');
  res = resolve(res, [res.state.pendingChoice.options[0].instanceId]);
  assert.equal(res.error, null);
  assert.equal(res.state.pendingChoice?.player, 'p1');
  res = resolve(res, [res.state.pendingChoice.options[0].instanceId]);
  assert.equal(res.error, null);
  // Then promotions, next-turn player first: p2's promotion choice.
  assert.equal(res.state.pendingChoice?.player, 'p2');
  assert.equal(res.state.pendingChoice.resumeToken.effectType, 'promote');
  res = resolve(res, [6]);
  assert.equal(res.error, null);
  // p1's single bench auto-promotes and the turn advances.
  assert.equal(res.state.turn.player, 'p2');
});

test('end-of-turn effects resolve before the deferred end-of-turn KO (1944)', () => {
  const state = game();
  // Wobbuffet Shadow Tag: deferred counters land at the end of the opponent's
  // next turn — the engine's timed-attack-effect stand-in for Hisuian Zoroark's
  // Doom Curse (TCGdex swsh11-076). Ruling 1944: "All end-of-turn effects
  // process first, then you check for any KO's afterward."
  state.players.p1.zones.active.push(
    mon({
      instanceId: 1,
      name: 'Wobbuffet',
      hp: 130,
      attacks: [{ name: 'Shadow Tag', cost: [], damage: '0', text: "Put 7 damage counters on the Defending Pokémon at the end of your opponent's next turn." }],
    })
  );
  // Great Tusk ex Quaking Demolition (corpus row: Scarlet & Violet Promos 072).
  state.players.p2.zones.active.push(
    mon({
      instanceId: 2,
      name: 'Great Tusk ex',
      hp: 60,
      abilities: [{ name: 'Quaking Demolition', text: 'Once at the end of your turn (after your attack), if this Pokémon is in the Active Spot, you must discard the top 5 cards of your deck.' }],
    })
  );
  for (let i = 0; i < 8; i++) state.players.p2.zones.deck.push(mon({ instanceId: 60 + i, name: `Deck ${i}` }));
  state.players.p2.zones.bench.push(mon({ instanceId: 7, name: 'P2 Backup', hp: 100 }));
  let res = applyCommand(state, { type: 'attack', payload: { attackIndex: 0 }, playerId: 'p1' }, rng);
  assert.equal(res.error, null);
  // p2's turn: pass. Quaking Demolition's discard must precede the deferred KO.
  res = applyCommand(res.state, { type: 'pass', payload: {}, playerId: 'p2' }, rng);
  assert.equal(res.error, null);
  const discardIdx = res.events.findIndex((e) => e.type === 'cardsDiscarded' && e.playerId === 'p2');
  const koIdx = res.events.findIndex((e) => e.type === 'pokemonKnockedOut' && e.instanceId === 2);
  assert.ok(discardIdx >= 0, 'Quaking Demolition discarded');
  assert.ok(koIdx >= 0, 'the deferred counters knocked Great Tusk ex out');
  assert.ok(discardIdx < koIdx, 'the end-of-turn discard precedes the KO (1944)');
});

test('a Poison KO at Checkup: Prizes and promotion settle before the next player draws', () => {
  const state = game();
  state.players.p1.zones.active.push(
    mon({ instanceId: 1, name: 'Doomed', hp: 10, poisoned: true, poisonCounters: 1 })
  );
  state.players.p1.zones.bench.push(mon({ instanceId: 8, name: 'P1 Backup', hp: 100 }));
  state.players.p2.zones.active.push(mon({ instanceId: 2, name: 'Watcher', hp: 200 }));
  const res = applyCommand(state, { type: 'pass', payload: {}, playerId: 'p1' }, rng);
  assert.equal(res.error, null);
  const drawIdx = res.events.findIndex((e) => e.type === 'cardsDrawn' && e.playerId === 'p2');
  const prizeIdx = res.events.findIndex((e) => e.type === 'prizeChoiceRequested' || e.type === 'prizesTaken');
  // The Checkup KO opened the Prize choice and suspended the sequence: no draw yet.
  assert.ok(prizeIdx >= 0, 'the Checkup KO granted Prizes');
  assert.equal(res.state.pendingChoice?.player, 'p2', 'Prize choice pends before the draw');
  assert.equal(drawIdx, -1, 'p2 has not drawn yet');
  const settled = resolve(res, [res.state.pendingChoice.options[0].instanceId]);
  assert.equal(settled.error, null);
  // The single bench auto-promoted and the turn advanced with the draw.
  assert.equal(settled.state.turn.player, 'p2');
  assert.ok(settled.events.some((e) => e.type === 'cardsDrawn' && e.playerId === 'p2'), 'the draw follows the settling');
});

test('the turn-end sequence is replay-deterministic across a Prize choice', () => {
  const build = () => {
    const state = game();
    state.gameId = 'fixed-game';
    state.players.p1.zones.active.push(
      mon({ instanceId: 1, name: 'Attacker', hp: 200, attacks: [{ name: 'Hit', cost: [], damage: '200', text: '' }] })
    );
    state.players.p2.zones.active.push(mon({ instanceId: 2, name: 'Victim', hp: 100 }));
    state.players.p2.zones.bench.push(mon({ instanceId: 6, name: 'Only Bench', hp: 100 }));
    return state;
  };
  const run = () => {
    const rngRun = createRng(5);
    let res = applyCommand(build(), { type: 'attack', payload: { attackIndex: 0 }, playerId: 'p1' }, rngRun);
    const prizeChoice = res.state.pendingChoice;
    res = applyCommand(
      res.state,
      { type: 'resolveChoice', payload: { choiceId: prizeChoice.choiceId, selection: [prizeChoice.options[0].instanceId] }, playerId: 'p1' },
      rngRun
    );
    return res;
  };
  const first = run();
  const second = run();
  assert.equal(first.error, null);
  assert.equal(first.state.turn.player, 'p2');
  assert.equal(first.state.turnEnd, undefined, 'the sequence completed');
  assert.equal(JSON.stringify(first.state), JSON.stringify(second.state));
});

// Koraidon ex Dino Cry (pkmn-pokemon-cards.json, Paldean Fates 245): "… If you use this
// Ability, your turn ends." A turn an effect ends runs the same Pokémon Checkup as a
// passed turn, with the game's coin: an Asleep Active wakes on heads.
test('a turn ended by an Ability flips the real Checkup coin for Asleep', () => {
  const DINO_CRY =
    'Once during your turn, you may attach up to 2 Basic {F} Energy cards from your discard pile to your Basic {F} Pokémon in any way you like. If you use this Ability, your turn ends.';
  const outcomes = new Set();
  for (let seed = 1; seed <= 12; seed++) {
    const seeded = createRng(seed);
    const state = game();
    state.players.p1.zones.active.push(mon({ instanceId: 1, name: 'Sleeper', hp: 100, specialCondition: 'Asleep' }));
    state.players.p1.zones.bench.push(
      mon({ instanceId: 3, name: 'Koraidon ex', hp: 230, types: ['Fighting'], abilities: [{ name: 'Dino Cry', type: 'Ability', text: DINO_CRY }] })
    );
    state.players.p2.zones.active.push(mon({ instanceId: 2, name: 'Defender', hp: 100 }));
    state.players.p1.zones.discard.push(
      createCard({ instanceId: 30, name: 'Fighting Energy', supertype: 'Energy', subtypes: ['Basic'], type: 'Fighting', energyType: 'Fighting' })
    );
    let res = applyCommand(state, { type: 'useAbility', playerId: 'p1', payload: { instanceId: 3, abilityIndex: 0 } }, seeded);
    assert.equal(res.error, null);
    for (let guard = 0; res.state.pendingChoice && guard < 5; guard++) {
      const choice = res.state.pendingChoice;
      const selection = choice.options.slice(0, choice.min).map((o) => o.instanceId);
      res = applyCommand(
        res.state,
        { type: 'resolveChoice', playerId: choice.player, payload: { choiceId: choice.choiceId, selection } },
        seeded
      );
    }
    assert.equal(res.state.turn.player, 'p2', 'Dino Cry ended the turn');
    assert.ok(res.events.some((e) => e.type === 'coinFlipped'), 'the Asleep coin was flipped');
    outcomes.add(res.state.players.p1.zones.active[0].specialCondition === 'Asleep' ? 'asleep' : 'awake');
  }
  assert.deepEqual([...outcomes].sort(), ['asleep', 'awake'], 'both coin faces come up across seeds');
});
