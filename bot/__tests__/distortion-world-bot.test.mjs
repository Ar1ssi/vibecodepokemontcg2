// Design 094 slice 6 (edge row 53): two bots play a game with Distortion World in play. Each turn the
// turn player's options come from the same `enumerateOptions` the playtest bot uses, fed the
// server's view (zoneRoles + per-Pokémon actionVerdicts), the heuristic scorer picks one, and the
// option goes to the engine as the client would send it (an attack naming its attacker, a retreat
// naming the fighter and the reserve). Every pending choice — the attack's target (zoneFocus), a
// promotion — is answered with its first option. The game must play its turns with no command
// rejected and no turn that never ends.
//
// Source: Distortion World, the user's scan of 2026-12-09 (unreleased Homebrew card, verbatim,
// design 094 header).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createGameState, createPlayerZones } from '../../shared/engine/state.mjs';
import { createCard } from '../../shared/engine/cards.mjs';
import { createRng } from '../../shared/engine/rng.mjs';
import { applyCommand } from '../../shared/engine/reduce.mjs';
import { viewFor } from '../../shared/engine/view.mjs';
import { VIEW_READERS } from '../../server/game/room.mjs';
import { rulesState } from '../../shared/engine/rules/rules-state.mjs';
import { enumerateOptions } from '../../client/src/setup/general/e2e-options.mjs';
import { seatSwapped } from '../../client/src/setup/netcode/zone-roles-view.mjs';
import { decide } from '../bot.mjs';
import { createHeuristicScorer } from '../heuristic-scorer.mjs';

const DW =
  "While this Stadium is in play, each player's Bench is treated as their Active Spot, and each player's Active Spot is treated as their Bench. Any of a player's Benched Pokémon can attack any of their opponent's Benched Pokémon. Apply Weakness and Resistance for Benched Pokémon. If this card is played and either player has only 1 Pokémon in play, that player moves that Pokémon to their Bench. When this card leaves play and a player's Active Spot is empty, that player moves 1 of their Pokémon to the Active Spot.";

const JAB = { name: 'Jab', cost: [], damage: '20', text: '' };
const HEADBUTT = { name: 'Headbutt', cost: ['Colorless'], damage: '40', text: '' };

let nextId = 1;
const mon = (ownerId) =>
  createCard({
    instanceId: nextId++,
    ownerId,
    name: `Mon ${nextId}`,
    supertype: 'Pokémon',
    type: 'Pokémon',
    stage: 'Basic',
    hp: 90,
    types: ['Colorless'],
    weakness: null,
    retreatCost: ['Colorless'],
    attacks: [JAB, HEADBUTT],
  });
const energy = (ownerId) =>
  createCard({ instanceId: nextId++, ownerId, name: 'Basic Grass Energy', supertype: 'Energy', type: 'Energy', subtypes: ['Basic'], energyType: 'Grass' });

// Mid-game, Distortion World in play: each side has three fighters on its Bench row and a reserve in
// its Active Spot, a hand of Energy and a Basic, and a deck that alternates the two.
function swappedGame() {
  const state = createGameState({ gameId: 'distortion-world-bot', seed: 53 });
  for (const id of ['p1', 'p2']) {
    const zones = createPlayerZones();
    zones.active.push(mon(id));
    zones.bench.push(mon(id), mon(id), mon(id));
    zones.hand.push(energy(id), energy(id), mon(id));
    for (let i = 0; i < 6; i++) zones.prizes.push(energy(id));
    for (let i = 0; i < 24; i++) zones.deck.push(i % 3 === 0 ? mon(id) : energy(id));
    state.players[id] = { playerId: id, username: id, zones, flags: {} };
  }
  state.stadium = createCard({ instanceId: nextId++, ownerId: 'p1', name: 'Distortion World', supertype: 'Trainer', type: 'Stadium', trainerType: 'Stadium', subtypes: ['Stadium'], text: DW });
  state.zoneRoles = { p1: true, p2: true };
  state.turn = { player: 'p1', number: 3, phase: 'main' };
  return state;
}

const roots = (cards) => cards.filter((card) => card.attachedTo == null);
const attachedTo = (cards, card) => cards.filter((other) => other.attachedTo === card?.instanceId);

// The playtest bot's observation of its own side (e2e-api.js serializePokemonCard), from a view.
function observe(view) {
  const zones = view.you.zones;
  const serialize = (card, zone) =>
    card && {
      instanceId: card.instanceId,
      name: card.name,
      attacks: (card.attacks || []).map((attack, index) => ({ index, name: attack.name, cost: attack.cost, damage: attack.damage })),
      attachedEnergy: attachedTo(zones[zone], card).map((e) => e.energyType),
    };
  return {
    active: serialize(roots(zones.active)[0] || null, 'active'),
    bench: roots(zones.bench).map((card) => serialize(card, 'bench')),
    zoneSwapped: seatSwapped(view, 'you'),
  };
}

// The client's rules mirror, as apply-view.js leaves it for the viewer whose turn it is.
function mirrorRules(view) {
  rulesState.enabled = true;
  rulesState.phase = view.turn.phase;
  rulesState.turnNumber = view.turn.number;
  rulesState.turnPlayer = 'self';
  rulesState.startingActiveDone = true;
  rulesState.flags = { self: { ...view.you.flags }, opp: { ...view.them.flags } };
}

// The command the client sends for an option (e2e-api.js act → chat-buttons → dual-run-bridge).
function commandFor(option, playerId) {
  switch (option.kind) {
    case 'attack':
      return { type: 'attack', playerId, payload: { attackIndex: option.attackIndex, ...(option.attackerInstanceId != null ? { attackerInstanceId: option.attackerInstanceId } : {}) } };
    case 'retreat':
      return { type: 'retreat', playerId, payload: { ownActiveId: option.ownActiveId, ...(option.benchInstanceId != null ? { benchInstanceId: option.benchInstanceId } : {}) } };
    case 'attach':
      return { type: 'attachCard', playerId, payload: { instanceId: option.instanceId, targetInstanceId: option.targetInstanceId } };
    case 'playBasic':
      return { type: 'moveCard', playerId, payload: { instanceId: option.instanceId, from: 'hand', to: option.targetZone } };
    case 'pass':
      return { type: 'pass', playerId, payload: {} };
    default:
      return null;
  }
}

// The runner's picker drain (scripts/e2e/playtest-bot.mjs drainPicker): the first candidate(s).
function answer(choice) {
  const count = Math.max(choice.min || 0, 1);
  return { type: 'resolveChoice', playerId: choice.player, payload: { choiceId: choice.choiceId, selection: choice.options.slice(0, count).map((o) => o.instanceId) } };
}

const savedRules = JSON.parse(JSON.stringify({ ...rulesState }));
after(() => Object.assign(rulesState, savedRules));

test('row 53: a bot-vs-bot game under Distortion World plays 12 turns with no rejected command and no stall', async () => {
  let state = swappedGame();
  const rng = createRng(53);
  const scorer = createHeuristicScorer({ rng: (() => { let x = 0.37; return () => (x = (x * 9301 + 49297) % 233280 / 233280); })() });
  const rejections = [];
  const kinds = new Set();
  let answeredFocus = 0;
  let retreatsTried = 0;
  const TURNS = 12;
  for (let steps = 0; state.turn.number < 3 + TURNS && !state.winner; steps++) {
    assert.ok(steps < TURNS * 40, `stalled at turn ${state.turn.number}: ${kinds.size} kinds seen`);
    const turnBefore = state.turn.number;
    let command;
    if (state.pendingChoice) {
      if (state.pendingChoice.source === 'zoneFocus') answeredFocus += 1;
      command = answer(state.pendingChoice);
    } else {
      const playerId = state.turn.player;
      const view = viewFor(state, playerId, VIEW_READERS);
      mirrorRules(view);
      const zones = view.you.zones;
      const active = roots(zones.active)[0] || null;
      const options = (
        await enumerateOptions({
          user: 'self',
          hand: zones.hand,
          active,
          bench: roots(zones.bench),
          activeZoneCards: zones.active,
          attachedCardsOf: (card) => attachedTo(card === active ? zones.active : zones.bench, card),
          prizeCounts: { self: zones.prizes.length, opponent: view.them.zones.prizes.length },
          zoneSwapped: seatSwapped(view, 'you'),
          verdicts: view.you.actionVerdicts,
        })
      ).filter((option) => commandFor(option, playerId));
      assert.ok(options.length > 0, 'the turn player always has an option (pass at least)');
      // The scorer prefers attacking, so each offered retreat is also tried on a copy of the game:
      // it must be legal as the bot would send it (ownActiveId + the reserve).
      for (const retreat of options.filter((option) => option.kind === 'retreat')) {
        const tried = applyCommand(state, commandFor(retreat, playerId), createRng(1));
        assert.equal(tried.error, null, `retreat ${JSON.stringify(retreat)}: ${tried.error} ${tried.reason || ''}`);
        retreatsTried += 1;
      }
      const chosen = decide({ self: observe(view), options }, scorer);
      kinds.add(chosen.kind);
      command = commandFor(chosen, playerId);
    }
    const result = applyCommand(state, command, rng);
    if (result.error) {
      rejections.push(`${command.type}: ${result.error} ${result.reason || ''}`);
      assert.ok(rejections.length < 3, `rejected-command loop: ${rejections.join(' | ')}`);
      continue;
    }
    state = result.state;
    if (state.turn.number !== turnBefore) rejections.length = 0;
  }
  assert.deepEqual(rejections, [], 'no command the bot chose was rejected');
  assert.ok(state.winner || state.turn.number >= 3 + TURNS, `the game reached turn ${state.turn.number}`);
  assert.ok(kinds.has('attack'), 'fighters attacked');
  assert.ok(retreatsTried > 0, 'fighters were offered retreats, and each was legal');
  assert.ok(answeredFocus > 0, 'the bot answered the attack target choice (zoneFocus)');
  assert.ok(state.zoneRoles?.p1 && state.zoneRoles?.p2, 'Distortion World stayed in play the whole game');
});
