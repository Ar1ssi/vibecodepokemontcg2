// Design 075 slice 20 — attack rules, remainder.
// Card sources: Terrakion (TCGdex swsh12-097), Medicham V (TCGdex swsh7-83).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGameState, createPlayerZones } from '../state.mjs';
import { createCard } from '../cards.mjs';
import { createRng } from '../rng.mjs';
import { applyCommand, validateLegality } from '../reduce.mjs';
import { parseAttackSteps } from '../rules/attack-steps.mjs';
import { markerFromTurn, markerUntilTurn } from '../rules/attack-markers.mjs';

const TEXT = {
  cavernTackle:
    "During your opponent's next turn, prevent all damage from attacks done to this Pokémon. If 1 of your Pokémon used Cavern Tackle during your last turn, this attack can't be used.",
  yogaLoop:
    "Put 2 damage counters on 1 of your opponent's Pokémon. If your opponent's Pokémon is Knocked Out by this attack, take another turn after this one. (Skip Pokémon Checkup.) If 1 of your Pokémon used Yoga Loop during your last turn, this attack can't be used.",
};

let nextId = 1;
const mon = (name, extra = {}) =>
  createCard({ instanceId: nextId++, name, supertype: 'Pokémon', stage: 'Basic', subtypes: ['Basic'], types: ['Colorless'], hp: 200, ...extra });

function board(setup = () => {}) {
  nextId = 1;
  const state = createGameState({ gameId: 'attack-misc', seed: 5, rulesEnabled: true });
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

const canAttack = (state, attackIndex = 0) =>
  validateLegality(state, { type: 'attack', payload: { attackIndex }, playerId: 'p1' });

test('Terrakion Cavern Tackle (swsh12-097) used by any of your Pokémon last turn cannot be used (1115, 2094, 1610)', () => {
  const b = board(({ p1, p2 }) => {
    p1.zones.active.push(mon('Terrakion', { types: ['Fighting'], attacks: [{ name: 'Cavern Tackle', cost: [], damage: '120', text: TEXT.cavernTackle }] }));
    p2.zones.active.push(mon('Defender'));
  });
  assert.equal(canAttack(b.state).allowed, true);
  // A different Terrakion used it during p1's last turn (turn 1).
  b.p1.lastAttack = { attack: { name: 'Cavern Tackle' }, attackerInstanceId: 999, turnNumber: 1 };
  const check = canAttack(b.state);
  assert.equal(check.allowed, false);
  assert.match(check.reason, /Cavern Tackle/);
  // Two turns back is no longer "your last turn".
  b.state.turn.number = 5;
  assert.equal(canAttack(b.state).allowed, true);
});

test('Medicham V Yoga Loop (swsh7-83) KO → the same player takes another turn', () => {
  const b = board(({ p1, p2 }) => {
    p1.zones.active.push(mon('Medicham V', { subtypes: ['Basic', 'V'], types: ['Fighting'], attacks: [{ name: 'Yoga Loop', cost: [], damage: '', text: TEXT.yogaLoop }] }));
    p2.zones.active.push(mon('Defender', { hp: 200, damage: 180 }));
    p2.zones.bench.push(mon('Benched'));
  });
  let res = applyCommand(b.state, { type: 'attack', payload: { attackIndex: 0 }, playerId: 'p1' }, b.rng);
  for (let i = 0; i < 8 && !res.error && res.state.pendingChoice; i++) {
    const choice = res.state.pendingChoice;
    const pick = choice.player === 'p1' && choice.options.some((o) => o.name === 'Defender')
      ? [choice.options.find((o) => o.name === 'Defender').instanceId]
      : [choice.options[0].instanceId ?? choice.options[0].id];
    res = applyCommand(res.state, { type: 'resolveChoice', payload: { choiceId: choice.choiceId, selection: pick }, playerId: choice.player }, b.rng);
  }
  assert.ok(!res.error, res.error);
  assert.ok(res.state.players.p2.zones.discard.some((c) => c.name === 'Defender'), 'Defender was Knocked Out');
  assert.equal(res.state.turn.player, 'p1', 'p1 takes another turn');
  assert.equal(res.state.turn.number, 4);
});

test('Snorlax Thumping Snore (corpus LOR 143): the Checkup flips 2 coins for this Asleep (1756)', () => {
  const b = board(({ p1, p2 }) => {
    p1.zones.active.push(
      mon('Snorlax', {
        hp: 300,
        attacks: [{ name: 'Thumping Snore', cost: [], damage: '180', text: 'This Pokémon is now Asleep. During Pokémon Checkup, flip 2 coins instead of 1. If either of them is tails, this Pokémon is still Asleep.' }],
      })
    );
    p2.zones.active.push(mon('Defender', { hp: 300 }));
  });
  const res = applyCommand(b.state, { type: 'attack', payload: { attackIndex: 0 }, playerId: 'p1' }, b.rng);
  assert.ok(!res.error, res.error);
  const sleepFlips = res.events.filter((e) => e.type === 'coinFlipped' && /asleep/i.test(String(e.source || e.reason || '')));
  assert.equal(sleepFlips.length, 2);
});

test('Cinderace VMAX Counter (corpus RCL 036) adds the damage it took while Benched (384)', () => {
  const COUNTER = "If this Pokémon was damaged by an attack during your opponent's last turn, this attack does that much more damage.";
  // Dark Crobat Skill Dive (TCGdex ex7-3) is the opponent's Bench snipe.
  const SKILL_DIVE = "Does 30 damage to 1 of your opponent's Pokémon. (Don't apply Weakness and Resistance for Benched Pokémon.)";
  const b = board(({ state, p1, p2 }) => {
    state.turn = { player: 'p2', number: 2, phase: 'main' };
    p1.zones.active.push(mon('Starter', { retreatCost: [] }));
    p1.zones.bench.push(mon('Cinderace VMAX', { hp: 320, attacks: [{ name: 'Counter', cost: [], damage: '30+', text: COUNTER }] }));
    p2.zones.active.push(mon('Dark Crobat', { attacks: [{ name: 'Skill Dive', cost: [], damage: '', text: SKILL_DIVE }] }));
  });
  let res = applyCommand(b.state, { type: 'attack', payload: { attackIndex: 0 }, playerId: 'p2' }, b.rng);
  const snipe = res.state.pendingChoice;
  res = applyCommand(res.state, { type: 'resolveChoice', payload: { choiceId: snipe.choiceId, selection: [snipe.options.find((o) => o.name === 'Cinderace VMAX').instanceId] }, playerId: 'p2' }, b.rng);
  assert.ok(!res.error, res.error);
  assert.equal(res.state.turn.player, 'p1');
  const cinderace = res.state.players.p1.zones.bench.find((c) => c.name === 'Cinderace VMAX');
  res = applyCommand(res.state, { type: 'retreat', payload: { benchInstanceId: cinderace.instanceId, discardEnergyIds: [] }, playerId: 'p1' }, b.rng);
  assert.ok(!res.error, res.error);
  res = applyCommand(res.state, { type: 'attack', payload: { attackIndex: 0 }, playerId: 'p1' }, b.rng);
  assert.ok(!res.error, res.error);
  assert.equal(res.state.players.p2.zones.active.find((c) => !c.attachedTo).damage, 60, '30 + the 30 it took on the Bench');
});

test('Confused attacker under Horsea Smokescreen (swsh5-31): the Smokescreen flip comes before the Confusion flip (2317, 2326)', () => {
  const SMOKESCREEN =
    "During your opponent's next turn, if the Defending Pokémon tries to attack, your opponent flips a coin. If tails, that attack doesn't happen.";
  const parsed = parseAttackSteps(SMOKESCREEN);
  const step = [...parsed.before, ...parsed.after].find((s) => s.type === 'atkAddMarker');
  assert.equal(step?.marker?.kind, 'attackFlipOrFail');
  // A seed whose first coin is heads, so both flips happen.
  for (let seed = 1; seed < 40; seed++) {
    const b = board(({ p1, p2 }) => {
      p1.zones.active.push(
        mon('Attacker', {
          specialCondition: 'Confused',
          attacks: [{ name: 'Hit', cost: [], damage: '10', text: '' }],
          attackMarkers: [{ ...step.marker, untilTurn: markerUntilTurn(step.window, 2), fromTurn: markerFromTurn(step.window, 2) }],
        })
      );
      p2.zones.active.push(mon('Horsea'));
    });
    const res = applyCommand(b.state, { type: 'attack', payload: { attackIndex: 0 }, playerId: 'p1' }, createRng(seed));
    const smoke = res.events.findIndex((e) => e.type === 'attackMarkerCoinFlipped');
    const confusion = res.events.findIndex((e) => e.type === 'coinFlipped' && e.source === 'Confused');
    assert.ok(smoke >= 0, 'the Smokescreen coin is flipped');
    if (res.events[smoke].coin !== 'heads') {
      assert.equal(confusion, -1, 'tails: the attack never reaches the Confusion flip');
      continue;
    }
    assert.ok(confusion > smoke, 'heads: Confusion flips after Smokescreen');
    return;
  }
  assert.fail('no seed gave a heads Smokescreen flip');
});

test('Bunnelby Ω Barrage (corpus PRC 121): no Energy attach between the two attacks', () => {
  let energyInHand;
  const b = board(({ p1, p2 }) => {
    const bunnelby = mon('Bunnelby', {
      abilities: [{ name: 'Ω Barrage', type: 'Ancient Trait', text: "This Pokémon may attack twice a turn. (If the first attack Knocks Out your opponent's Active Pokémon, you may attack again after your opponent chooses a new Active Pokémon.)" }],
      attacks: [
        { name: 'Burrow', cost: ['Colorless'], damage: '', text: "Discard the top card of your opponent's deck." },
        { name: 'Rototiller', cost: ['Colorless'], damage: '', text: 'Shuffle a card from your discard pile into your deck.' },
      ],
    });
    p1.zones.active.push(bunnelby);
    p1.zones.active.push(createCard({ instanceId: nextId++, name: 'Grass Energy', supertype: 'Energy', subtypes: ['Basic'], energyType: 'Grass', type: 'Energy', attachedTo: bunnelby.instanceId }));
    energyInHand = createCard({ instanceId: nextId++, name: 'Grass Energy', supertype: 'Energy', subtypes: ['Basic'], energyType: 'Grass', type: 'Energy' });
    p1.zones.hand.push(energyInHand);
    p2.zones.active.push(mon('Defender'));
  });
  const res = applyCommand(b.state, { type: 'attack', payload: { attackIndex: 0 }, playerId: 'p1' }, b.rng);
  assert.ok(!res.error, res.error);
  assert.equal(res.state.turn.player, 'p1', 'the second attack is still available');
  const bunnelby = res.state.players.p1.zones.active.find((c) => !c.attachedTo);
  const attach = validateLegality(res.state, { type: 'attachCard', payload: { instanceId: energyInHand.instanceId, targetInstanceId: bunnelby.instanceId }, playerId: 'p1' });
  assert.equal(attach.allowed, false);
  assert.equal(canAttack(res.state, 1).allowed, true);
});

// Deferred rows, pinned once the ruling texts were fetched (.agent/designs/refs/075-ruling-texts.md).
const attackWith = (name, text) => [{ name, cost: [], damage: '', text }];
const attackNow = (b) => applyCommand(b.state, { type: 'attack', payload: { attackIndex: 0 }, playerId: 'p1' }, b.rng);
const CAPTIVATING_TAIL =
  "Switch 1 of your opponent's Benched Pokémon with their Active Pokémon. The new Active Pokémon is now Confused.";
const INVITING_POISON =
  'Switch 1 of your opponent’s Benched Pokémon with their Active Pokémon. The new Active Pokémon is now Poisoned.';

test('Delcatty Captivating Tail (swsh3-142): no Bench, no switch → nothing is Confused (366)', () => {
  const b = board(({ p1, p2 }) => {
    p1.zones.active.push(mon('Delcatty', { attacks: attackWith('Captivating Tail', CAPTIVATING_TAIL) }));
    p2.zones.active.push(mon('Defender'));
  });
  const res = attackNow(b);
  assert.ok(!res.error, res.error);
  assert.equal(res.state.players.p2.zones.active[0].specialCondition ?? null, null);
  assert.ok(!res.events.some((e) => e.type === 'specialConditionUpdated'));
});

test('Delcatty Captivating Tail (swsh3-142): the switched-in Pokémon is Confused, not the old Active', () => {
  const b = board(({ p1, p2 }) => {
    p1.zones.active.push(mon('Delcatty', { attacks: attackWith('Captivating Tail', CAPTIVATING_TAIL) }));
    p2.zones.active.push(mon('Defender'));
    p2.zones.bench.push(mon('Benched'));
  });
  const res = attackNow(b);
  assert.ok(!res.error, res.error);
  const [active] = res.state.players.p2.zones.active;
  assert.equal(active.name, 'Benched');
  assert.equal(active.specialCondition, 'Confused');
  assert.equal(res.state.players.p2.zones.bench.find((c) => c.name === 'Defender').specialCondition ?? null, null);
});

test('Roserade Inviting Poison (sm5-5): no Bench → the Active is not Poisoned (498)', () => {
  const b = board(({ p1, p2 }) => {
    p1.zones.active.push(mon('Roserade', { attacks: attackWith('Inviting Poison', INVITING_POISON) }));
    p2.zones.active.push(mon('Defender'));
  });
  const res = attackNow(b);
  assert.ok(!res.error, res.error);
  assert.ok(!res.events.some((e) => e.type === 'specialConditionUpdated'));
});

test('Virizion Bail Out (xy7-12) "Put 2 Pokémon": must take 2 when 3 are there (1632)', () => {
  const b = board(({ p1, p2 }) => {
    p1.zones.active.push(mon('Virizion', { attacks: attackWith('Bail Out', 'Put 2 Pokémon from your discard pile into your hand.') }));
    p1.zones.discard.push(mon('D1'), mon('D2'), mon('D3'));
    p2.zones.active.push(mon('Defender'));
  });
  const choice = attackNow(b).state.pendingChoice;
  assert.equal(choice.min, 2);
  assert.equal(choice.max, 2);
});

test('Virizion Bail Out (swsh8-15) "Put up to 2 Pokémon": an attack may take 0 (2301)', () => {
  const b = board(({ p1, p2 }) => {
    p1.zones.active.push(mon('Virizion', { attacks: attackWith('Bail Out', 'Put up to 2 Pokémon from your discard pile into your hand.') }));
    p1.zones.discard.push(mon('D1'), mon('D2'), mon('D3'));
    p2.zones.active.push(mon('Defender'));
  });
  const choice = attackNow(b).state.pendingChoice;
  assert.equal(choice.min, 0);
  assert.equal(choice.max, 2);
});

test('an attack searching the deck for any card must take one; "up to" may take 0 (2301)', () => {
  const pick = (text) => {
    const b = board(({ p1, p2 }) => {
      p1.zones.active.push(mon('Searcher', { attacks: attackWith('Search', text) }));
      p2.zones.active.push(mon('Defender'));
    });
    return attackNow(b).state.pendingChoice;
  };
  assert.equal(pick('Search your deck for a card and put it into your hand. Then, shuffle your deck.').min, 1);
  assert.equal(pick('Search your deck for up to 2 cards and put them into your hand. Then, shuffle your deck.').min, 0);
});

// Copy attacks: Sudowoodo Watch and Learn (TCGdex xy9-67), Zoroark BREAK Foul Play (corpus
// BREAKthrough 92), Mime Jr. Mimed Games (TCGdex sv04.5-031), Pincurchin (TCGdex sv02-073).
const WATCH_AND_LEARN = "If your opponent's Pokémon used an attack during his or her last turn, use it as this attack.";
const FOUL_PLAY = "Choose 1 of your opponent's Active Pokémon's attacks and use it as this attack.";
const MIMED_GAMES = 'Your opponent chooses an attack from 1 of their Pokémon in play. Use the chosen attack as this attack.';
const STUN_NEEDLE = "Flip a coin. If heads, your opponent's Active Pokémon is now Paralyzed.";
const FOLLOW_UP_KERZAP = 'You can use this attack only if this Pokémon used Stun Needle during your last turn.';

test('Watch and Learn copying the opponent’s Watch and Learn does nothing (657)', () => {
  const b = board(({ p1, p2 }) => {
    p1.zones.active.push(mon('Sudowoodo', { attacks: [...attackWith('Watch and Learn', WATCH_AND_LEARN), { name: 'Rock Throw', cost: [], damage: '60', text: '' }] }));
    p2.zones.active.push(mon('Sudowoodo', { attacks: attackWith('Watch and Learn', WATCH_AND_LEARN) }));
    p1.lastAttack = { attack: { name: 'Rock Throw', damage: '60', text: '' }, attackerInstanceId: p1.zones.active[0].instanceId, attackerName: 'Sudowoodo', turnNumber: 1 };
  });
  // Turn 2: the opponent's Watch and Learn copies Rock Throw — and records Watch and Learn.
  b.state.turn = { player: 'p2', number: 2, phase: 'main' };
  let res = applyCommand(b.state, { type: 'attack', payload: { attackIndex: 0 }, playerId: 'p2' }, b.rng);
  assert.ok(!res.error, res.error);
  assert.equal(res.state.players.p1.zones.active[0].damage, 60);
  assert.equal(res.state.players.p2.lastAttack.attack.name, 'Watch and Learn');
  // Turn 3: copying that Watch and Learn does nothing.
  const next = structuredClone(res.state);
  next.pendingChoice = null;
  next.turn = { player: 'p1', number: 3, phase: 'main' };
  next.players.p1.flags = {};
  res = applyCommand(next, { type: 'attack', payload: { attackIndex: 0 }, playerId: 'p1' }, b.rng);
  assert.ok(!res.error, res.error);
  assert.ok(res.events.some((e) => e.type === 'attackCopyNothing'));
  assert.equal(res.state.players.p2.zones.active[0].damage || 0, 0);
});

test('Watch and Learn copying Foul Play copies an attack of the current Defending Pokémon (656)', () => {
  const b = board(({ p1, p2 }) => {
    p1.zones.active.push(mon('Sudowoodo', { attacks: attackWith('Watch and Learn', WATCH_AND_LEARN) }));
    p2.zones.active.push(mon('Gusted In', { attacks: [{ name: 'Big Hit', cost: [], damage: '50', text: '' }] }));
    p2.zones.bench.push(mon('Zoroark BREAK', { attacks: attackWith('Foul Play', FOUL_PLAY) }));
    p2.lastAttack = { attack: { name: 'Foul Play', text: FOUL_PLAY }, attackerInstanceId: p2.zones.bench[0].instanceId, attackerName: 'Zoroark BREAK', turnNumber: 2 };
  });
  let res = attackNow(b);
  assert.ok(!res.error, res.error);
  const choice = res.state.pendingChoice;
  assert.ok(choice, 'Foul Play asks which of the Defending Pokémon’s attacks to use');
  const bigHit = choice.options.find((o) => /Big Hit/.test(o.name));
  assert.ok(bigHit);
  res = applyCommand(res.state, { type: 'resolveChoice', payload: { choiceId: choice.choiceId, selection: [bigHit.instanceId] }, playerId: 'p1' }, b.rng);
  assert.ok(!res.error, res.error);
  assert.equal(res.state.players.p2.zones.active[0].damage, 50);
  assert.equal(res.state.players.p1.lastAttack.attack.name, 'Watch and Learn', 'the copier records its own attack');
});

test('Mime Jr. that copied Stun Needle used Mimed Games: Follow-Up Kerzap can’t be chosen next turn (1942)', () => {
  const b = board(({ p1, p2 }) => {
    p1.zones.active.push(mon('Mime Jr.', { attacks: attackWith('Mimed Games', MIMED_GAMES) }));
    p2.zones.active.push(mon('Pincurchin', { attacks: [{ name: 'Stun Needle', cost: [], damage: '20', text: STUN_NEEDLE }, { name: 'Follow-Up Kerzap', cost: [], damage: '100', text: FOLLOW_UP_KERZAP }] }));
  });
  let res = attackNow(b);
  let choice = res.state.pendingChoice;
  assert.equal(choice.player, 'p2', 'the opponent chooses');
  assert.ok(!choice.options.some((o) => /Kerzap/.test(o.name)));
  const stun = choice.options.find((o) => /Stun Needle/.test(o.name));
  res = applyCommand(res.state, { type: 'resolveChoice', payload: { choiceId: choice.choiceId, selection: [stun.instanceId] }, playerId: 'p2' }, b.rng);
  assert.ok(!res.error, res.error);
  assert.equal(res.state.players.p1.lastAttack.attack.name, 'Mimed Games');
  // p1's next turn: the gate reads "this Pokémon used Stun Needle" — it used Mimed Games.
  const next = structuredClone(res.state);
  next.pendingChoice = null;
  next.turn = { player: 'p1', number: next.players.p1.lastAttack.turnNumber + 2, phase: 'main' };
  next.players.p1.flags = {};
  res = applyCommand(next, { type: 'attack', payload: { attackIndex: 0 }, playerId: 'p1' }, b.rng);
  assert.ok(!res.error, res.error);
  choice = res.state.pendingChoice;
  assert.ok(choice);
  assert.ok(!choice.options.some((o) => /Kerzap/.test(o.name)), 'Follow-Up Kerzap is not offered');
});

// Liepard Assist (TCGdex bw7-91), Victini Victory Star (bw3-14), Raikou-EX Thunder Fang (bw5-38).
const ASSIST = "Flip a coin. If heads, choose 1 of your Benched Pokémon's attacks and use it as this attack.";
const VICTORY_STAR =
  'Once during your turn, after you flip any coins for an attack, you may ignore all effects of those coin flips and begin flipping those coins again. You can’t use more than 1 Victory Star Ability each turn.';
const THUNDER_FANG = 'Flip a coin. If heads, the Defending Pokémon is now Paralyzed.';

test('Victory Star on an Assist-copied attack rewinds to Assist’s coin; the copy is chosen again (299)', () => {
  let checked = false;
  for (let seed = 1; seed < 60 && !checked; seed++) {
    const b = board(({ p1, p2 }) => {
      p1.zones.active.push(mon('Liepard', { attacks: attackWith('Assist', ASSIST) }));
      p1.zones.bench.push(mon('Raikou-EX', { attacks: [{ name: 'Thunder Fang', cost: [], damage: '30', text: THUNDER_FANG }, { name: 'Thunderbolt', cost: [], damage: '100', text: '' }] }));
      p1.zones.bench.push(mon('Victini', { abilities: [{ name: 'Victory Star', type: 'Ability', text: VICTORY_STAR }] }));
      p2.zones.active.push(mon('Defender'));
    });
    const rng = createRng(seed);
    const step = (res, pick) =>
      applyCommand(res.state, { type: 'resolveChoice', payload: { choiceId: res.state.pendingChoice.choiceId, selection: [pick(res.state.pendingChoice)] }, playerId: 'p1' }, rng);
    let res = applyCommand(b.state, { type: 'attack', payload: { attackIndex: 0 }, playerId: 'p1' }, rng);
    assert.ok(!res.error, res.error);
    // Assist's own coin gets the Victory Star offer; keep it.
    assert.match(res.state.pendingChoice.prompt, /Victory Star/);
    const gate = res.events.find((e) => e.type === 'attackCoinFlipped' && e.attackName === 'Assist');
    if (gate.coin !== 'heads') continue;
    res = step(res, () => 1);
    const fang = res.state.pendingChoice.options.find((o) => /Thunder Fang/.test(o.name));
    res = step(res, () => fang.instanceId);
    assert.match(res.state.pendingChoice.prompt, /Victory Star/, 'Thunder Fang’s coin gets the offer');
    // Re-flip: every coin of the attack is flipped again, starting with Assist's.
    res = step(res, () => 2);
    assert.ok(!res.error, res.error);
    const reflip = res.events.find((e) => e.type === 'attackCoinFlipped' && e.attackName === 'Assist' && e.reflip);
    assert.ok(reflip, 'Assist’s coin is flipped again');
    if (reflip.coin === 'heads') {
      const names = res.state.pendingChoice.options.map((o) => o.name).join(' | ');
      assert.match(names, /Thunderbolt/, 'a different Benched attack may be chosen');
    } else {
      assert.equal(res.state.pendingChoice, null);
      assert.equal(res.state.players.p2.zones.active[0].damage || 0, 0, 'tails: Assist does nothing');
    }
    checked = true;
  }
  assert.ok(checked, 'no seed reached the Thunder Fang re-flip');
});
