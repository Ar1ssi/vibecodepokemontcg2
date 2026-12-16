// Ange Floette (customhb-1186; text from the published cardback set, as the Stadium card read in
// the exported game log ptcg-log_public_1_20261206-185400, state 36):
// "Each player can Mega Evolve their Pokémon on the same turn that Pokémon evolved. If a player
// Mega Evolves their Pokémon while this Stadium is in play, that player's turn does not end.
// Once during either player's turn, that player may search their deck for an Energy card and
// attach it to 1 of their Mega Evolution Pokémon ex in play. If they do, they may switch that
// Pokémon to the Active Spot. Then, that player shuffles their deck."
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGameState } from '../state.mjs';
import { createCard } from '../cards.mjs';
import { applyCommand } from '../reduce.mjs';
import { createRng } from '../rng.mjs';
import { rulesState, startGame, beginTurn } from '../rules/rules-state.mjs';
import { canEvolve } from '../rules/evolution.mjs';
import {
  parseStadiumOncePerTurn,
  stadiumAllowsSameTurnMegaEvolution,
  stadiumKeepsTurnOnMegaEvolve,
} from '../rules/stadium-effects.mjs';

const TEXT =
  "Each player can Mega Evolve their Pokémon on the same turn that Pokémon evolved. If a player Mega Evolves their Pokémon while this Stadium is in play, that player's turn does not end.\n\nOnce during either player's turn, that player may search their deck for an Energy card and attach it to 1 of their Mega Evolution Pokémon ex in play. If they do, they may switch that Pokémon to the Active Spot. Then, that player shuffles their deck.";

let nextId = 6000;
const card = (props) => createCard({ instanceId: nextId++, ...props });
const angeFloette = () =>
  card({ name: 'Ange Floette', type: 'Trainer', trainerType: 'Stadium', subtypes: ['Stadium'], text: TEXT, ownerId: 'p1' });
const mon = (name, props = {}) => card({ name, supertype: 'Pokémon', type: 'Pokémon', hp: 100, stage: 'Basic', ...props });
// The log's line: Skrelp → Dragalge (customhb-584) → Mega Dragalge ex (customhb-583, homebrew "MEGAHB").
const dragalge = () => mon('Dragalge', { stage: 'Stage1', evolvesFrom: 'Skrelp', hp: 120, types: ['Dragon'] });
const megaDragalge = () =>
  mon('Mega Dragalge ex', { stage: 'MEGAHB', evolvesFrom: 'Dragalge', hp: 170, types: ['Dragon', 'Darkness'] });
const energy = (name = 'Basic Darkness Energy') =>
  card({ name, supertype: 'Energy', type: 'Energy', subtypes: ['Basic'], types: ['Darkness'], energyType: 'Darkness' });

function setup({ stadium = angeFloette() } = {}) {
  const state = createGameState({ players: { p1: { username: 'Ash' }, p2: { username: 'Gary' } }, rulesEnabled: true });
  state.turn = { player: 'p1', number: 3, phase: 'main' };
  const { p1, p2 } = state.players;
  const skrelp = mon('Skrelp', { types: ['Darkness'], enteredPlayTurn: 1 });
  p1.zones.active.push(skrelp);
  p2.zones.active.push(mon('Riolu', { enteredPlayTurn: 1 }));
  for (let i = 0; i < 6; i++) {
    p1.zones.prizes.push(card({ name: `p1p${i}` }));
    p2.zones.prizes.push(card({ name: `p2p${i}` }));
  }
  p1.zones.deck.push(card({ name: 'filler a' }), card({ name: 'filler b' }));
  const stage1 = dragalge();
  const mega = megaDragalge();
  p1.zones.hand.push(stage1, mega);
  state.stadium = stadium;
  return { state, skrelp, stage1, mega, rng: createRng(11) };
}

const play = (state, playerId, type, payload, rng) => applyCommand(state, { type, playerId, payload }, rng);
const evolve = (state, instanceId, targetInstanceId, rng) =>
  play(state, 'p1', 'attachCard', { instanceId, targetInstanceId }, rng);
const choose = (res, selection, rng) =>
  play(res.state, res.state.pendingChoice.player, 'resolveChoice', { choiceId: res.state.pendingChoice.choiceId, selection }, rng);

test('the printed text reads as a same-turn Mega permission and a kept turn', () => {
  const stadium = angeFloette();
  assert.equal(stadiumAllowsSameTurnMegaEvolution(stadium, { evolution: megaDragalge(), evolvedThisTurn: true }), true);
  // Only onto a Pokémon that evolved this turn, and only a Mega Evolution card.
  assert.equal(stadiumAllowsSameTurnMegaEvolution(stadium, { evolution: megaDragalge(), evolvedThisTurn: false }), false);
  assert.equal(stadiumAllowsSameTurnMegaEvolution(stadium, { evolution: dragalge(), evolvedThisTurn: true }), false);
  assert.equal(stadiumKeepsTurnOnMegaEvolve(stadium), true);
  assert.equal(stadiumKeepsTurnOnMegaEvolve(card({ name: 'Other Stadium', text: 'Heal 10 damage.' })), false);
});

test('a Pokémon that evolved this turn Mega Evolves, and the turn does not end (the game log case)', () => {
  const { state, skrelp, stage1, mega, rng } = setup();
  const first = evolve(state, stage1.instanceId, skrelp.instanceId, rng);
  assert.equal(first.error, null);
  // The log targeted the Dragalge card itself (state 36, command 37).
  const second = evolve(first.state, mega.instanceId, stage1.instanceId, rng);
  assert.equal(second.error, null);
  assert.ok(second.events.some((e) => e.type === 'pokemonEvolved' && e.instanceId === mega.instanceId));
  assert.ok(!second.events.some((e) => e.type === 'turnEndedByMegaEvolve'));
  assert.deepEqual(second.state.turn, { player: 'p1', number: 3, phase: 'main' });
});

test('without the Stadium the same Mega Evolution is refused', () => {
  const { state, skrelp, stage1, mega, rng } = setup({ stadium: null });
  const first = evolve(state, stage1.instanceId, skrelp.instanceId, rng);
  const second = evolve(first.state, mega.instanceId, stage1.instanceId, rng);
  assert.match(second.error, /just played this turn/);
});

test('a Pokémon that did not evolve this turn Mega Evolves with the Stadium and keeps the turn', () => {
  const { state, rng } = setup();
  const p1 = state.players.p1;
  const root = p1.zones.active[0];
  const stage1 = p1.zones.hand.find((c) => c.name === 'Dragalge');
  p1.zones.hand.splice(p1.zones.hand.indexOf(stage1), 1);
  Object.assign(stage1, { attachedTo: root.instanceId, enteredPlayTurn: 2 });
  p1.zones.active.push(stage1);
  root.lastEvolvedTurn = 2;
  const mega = p1.zones.hand.find((c) => c.name === 'Mega Dragalge ex');
  const res = evolve(state, mega.instanceId, root.instanceId, rng);
  assert.equal(res.error, null);
  assert.ok(!res.events.some((e) => e.type === 'turnEndedByMegaEvolve'));
  assert.equal(res.state.turn.player, 'p1');
});

test('without the Stadium a homebrew Mega Evolution still ends the turn', () => {
  const { state, rng } = setup({ stadium: null });
  const p1 = state.players.p1;
  const root = p1.zones.active[0];
  const stage1 = p1.zones.hand.find((c) => c.name === 'Dragalge');
  p1.zones.hand.splice(p1.zones.hand.indexOf(stage1), 1);
  Object.assign(stage1, { attachedTo: root.instanceId, enteredPlayTurn: 2 });
  p1.zones.active.push(stage1);
  const mega = p1.zones.hand.find((c) => c.name === 'Mega Dragalge ex');
  const res = evolve(state, mega.instanceId, root.instanceId, rng);
  assert.equal(res.error, null);
  assert.ok(res.events.some((e) => e.type === 'turnEndedByMegaEvolve'));
});

test('the once-per-turn effect reads as Energy onto a Mega Evolution Pokémon ex, not an evolve', () => {
  assert.deepEqual(parseStadiumOncePerTurn(angeFloette()), { n: 1, kind: 'energy-to-mega', switchIn: true });
});

// A Benched Mega Dragalge ex and a non-Mega Active: the Energy may only go onto the Mega.
function megaOnBench() {
  const { state, rng } = setup();
  const p1 = state.players.p1;
  p1.zones.hand = [];
  const benchRoot = mon('Skrelp', { enteredPlayTurn: 1 });
  const benchStage1 = dragalge();
  const benchMega = megaDragalge();
  Object.assign(benchStage1, { attachedTo: benchRoot.instanceId, enteredPlayTurn: 2 });
  Object.assign(benchMega, { attachedTo: benchRoot.instanceId, enteredPlayTurn: 2 });
  p1.zones.bench.push(benchRoot, benchStage1, benchMega);
  const dark = energy();
  p1.zones.deck.push(dark);
  return { state, rng, benchRoot, dark, active: p1.zones.active[0] };
}

test('the activation attaches a searched Energy to the Mega Evolution Pokémon ex, then may switch it in', () => {
  const { state, rng, benchRoot, dark, active } = megaOnBench();
  const opened = play(state, 'p1', 'stadium-effect', {}, rng);
  assert.equal(opened.error, null);
  assert.ok(opened.pendingChoice.options.some((o) => o.instanceId === dark.instanceId));
  // The only Mega Evolution Pokémon ex receives it without a prompt; the switch is offered next.
  const attached = choose(opened, [dark.instanceId], rng);
  assert.equal(attached.error, null);
  const onMega = attached.state.players.p1.zones.bench.find((c) => c.instanceId === dark.instanceId);
  assert.equal(onMega?.attachedTo, benchRoot.instanceId);
  const offer = attached.state.pendingChoice;
  assert.deepEqual(offer.options.map((o) => o.instanceId), [benchRoot.instanceId]);
  assert.equal(offer.min, 0);
  const switched = choose(attached, [benchRoot.instanceId], rng);
  assert.equal(switched.error, null);
  const p1 = switched.state.players.p1;
  assert.equal(p1.zones.active.find((c) => c.attachedTo == null)?.instanceId, benchRoot.instanceId);
  assert.ok(p1.zones.bench.some((c) => c.instanceId === active.instanceId));
  assert.equal(switched.state.turn.player, 'p1');
});

test('the switch is optional: picking nothing keeps the Active', () => {
  const { state, rng, benchRoot, dark, active } = megaOnBench();
  const opened = play(state, 'p1', 'stadium-effect', {}, rng);
  const attached = choose(opened, [dark.instanceId], rng);
  const kept = choose(attached, [], rng);
  assert.equal(kept.error, null);
  const p1 = kept.state.players.p1;
  assert.equal(p1.zones.active.find((c) => c.attachedTo == null)?.instanceId, active.instanceId);
  assert.ok(p1.zones.bench.some((c) => c.instanceId === benchRoot.instanceId));
});

test('a Pokémon put back into play this turn keeps no stale evolved mark: its Mega Evolution is refused', () => {
  // Evolved, scooped up and replayed this turn: the root still carries lastEvolvedTurn, nothing on it.
  const { state, mega, rng } = setup();
  const p1 = state.players.p1;
  p1.zones.hand = p1.zones.hand.filter((c) => c !== mega);
  const replayed = mon('Dragalge', { stage: 'Stage1', evolvesFrom: 'Skrelp', enteredPlayTurn: 3, lastEvolvedTurn: 3 });
  p1.zones.bench.push(replayed);
  p1.zones.hand.push(mega);
  const res = evolve(state, mega.instanceId, replayed.instanceId, rng);
  assert.match(res.error, /just played this turn/);
});

// Salvatore (pkmn corpus, Temporal Forces 160): lifts only the just-played gate by its own print.
const SALVATORE =
  'Search your deck for a card that has no Abilities and evolves from 1 of your Pokémon, and put it onto that Pokémon to evolve it. Then, shuffle your deck. You can use this card on a Pokémon you put down when you were setting up to play or on a Pokémon that was put into play this turn.';

test('a Trainer that puts the Mega in from the deck may Mega Evolve a Pokémon that evolved this turn', () => {
  for (const withStadium of [true, false]) {
    const { state, skrelp, stage1, mega, rng } = setup(withStadium ? {} : { stadium: null });
    const p1 = state.players.p1;
    p1.zones.hand = p1.zones.hand.filter((c) => c !== mega);
    p1.zones.deck.push(mega);
    const salvatore = card({ name: 'Salvatore', type: 'Trainer', trainerType: 'Supporter', subtypes: ['Supporter'], text: SALVATORE });
    p1.zones.hand.push(salvatore);
    const evolved = evolve(state, stage1.instanceId, skrelp.instanceId, rng);
    const playSalvatore = (from) =>
      play(from, 'p1', 'moveCard', { instanceId: salvatore.instanceId, from: 'hand', to: 'board' }, rng);
    if (!withStadium) {
      // Design 075 slice 14 (no-effect plays): a Pokémon that evolved this turn is no target
      // (compendium 1000), so with no other Pokémon the card is not played.
      assert.equal(playSalvatore(evolved.state).error, 'This card would have no effect.');
      // A second Pokémon makes the play legal; the just-evolved one stays gated below.
      evolved.state.players.p1.zones.bench.push(mon('Skrelp', { types: ['Darkness'], enteredPlayTurn: 1 }));
    }
    const played = playSalvatore(evolved.state);
    assert.equal(played.error, null);
    const offered = (played.state.pendingChoice?.options || []).some((o) => o.instanceId === mega.instanceId);
    assert.equal(offered, withStadium, withStadium ? 'Ange Floette offers the Mega' : 'no Stadium, no same-turn Mega');
  }
});

test('the client mirror lets a Pokémon that evolved this turn Mega Evolve only with the Stadium', async () => {
  startGame();
  for (let i = 0; i < 4; i++) beginTurn(i % 2 ? 'opp' : 'self');
  rulesState.enabled = true;
  const evolvedNow = { name: 'Dragalge', stage: 'Stage 1', evolvesFrom: 'Skrelp', category: 'Pokemon' };
  const mega = { name: 'Mega Dragalge ex', stage: 'MEGAHB', evolvesFrom: 'Dragalge', category: 'Pokemon' };
  try {
    rulesState.stadium = null;
    assert.equal((await canEvolve('self', evolvedNow, mega, true)).allowed, false);
    rulesState.stadium = { user: 'self', card: angeFloette() };
    assert.equal((await canEvolve('self', evolvedNow, mega, true)).allowed, true);
    // A Basic played this turn has not evolved.
    const skrelp = { name: 'Dragalge', stage: 'Basic', category: 'Pokemon' };
    assert.equal((await canEvolve('self', skrelp, mega, true)).allowed, false);
  } finally {
    rulesState.stadium = null;
    rulesState.enabled = false;
  }
});

test('the switch is skipped when the Mega Evolution Pokémon ex is already Active', () => {
  const { state, rng } = setup();
  const p1 = state.players.p1;
  p1.zones.hand = [];
  const root = p1.zones.active[0];
  const stage1 = dragalge();
  const mega = megaDragalge();
  Object.assign(stage1, { attachedTo: root.instanceId, enteredPlayTurn: 2 });
  Object.assign(mega, { attachedTo: root.instanceId, enteredPlayTurn: 2 });
  p1.zones.active.push(stage1, mega);
  p1.zones.bench.push(mon('Pikachu', { enteredPlayTurn: 1 }));
  const dark = energy();
  p1.zones.deck.push(dark);
  const opened = play(state, 'p1', 'stadium-effect', {}, rng);
  const done = choose(opened, [dark.instanceId], rng);
  assert.equal(done.error, null);
  assert.equal(done.state.pendingChoice, null);
  assert.equal(done.state.players.p1.zones.active.find((c) => c.instanceId === dark.instanceId)?.attachedTo, root.instanceId);
  assert.equal(done.state.players.p1.zones.active.find((c) => c.attachedTo == null)?.instanceId, root.instanceId);
});
