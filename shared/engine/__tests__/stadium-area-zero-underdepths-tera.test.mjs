// Area Zero Underdepths (customhb-1142; text from the published cardback set's record, as the Stadium
// read in the exported game log ptcg-log_public_1_20261213-180028, game 6 state, p2's Slowpoke line):
// "Each player can Terastilize their Pokémon on the same turn that Pokémon evolved. Whenever a player
// Terastilizes 1 of their Pokémon, each player draws a card."
// The log's rejected command: Slowpoke → Slowking this turn, then Slowking ex (customhb-1293, homebrew
// "TERAHB" stage) onto it, refused with "That Pokémon was just played this turn".
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGameState } from '../state.mjs';
import { createCard } from '../cards.mjs';
import { applyCommand } from '../reduce.mjs';
import { createRng } from '../rng.mjs';
import { stadiumAllowsSameTurnTeraEvolution, stadiumPrintsSameTurnTeraEvolution } from '../rules/stadium-effects.mjs';
import { stadiumOnEvolveTriggers } from '../rules/stadium-triggers.mjs';

const TEXT =
  'Each player can Terastilize their Pokémon on the same turn that Pokémon evolved. Whenever a player Terastilizes 1 of their Pokémon, each player draws a card.';

let nextId = 7000;
const card = (props) => createCard({ instanceId: nextId++, ...props });
const areaZero = () =>
  card({ name: 'Area Zero Underdepths', type: 'Trainer', trainerType: 'Stadium', subtypes: ['Stadium'], text: TEXT, ownerId: 'p1' });
const mon = (name, props = {}) => card({ name, supertype: 'Pokémon', type: 'Pokémon', hp: 100, stage: 'Basic', ...props });
const slowking = () => mon('Slowking', { stage: 'Stage1', evolvesFrom: 'Slowpoke', hp: 120, types: ['Psychic'] });
const slowkingEx = () =>
  mon('Slowking ex', { stage: 'TERAHB', evolvesFrom: 'Slowking', hp: 150, types: ['Psychic'], subtypes: ['ex', 'Tera'] });
const stage2 = () => mon('Slowking Prime', { stage: 'Stage2', evolvesFrom: 'Slowking', hp: 150, types: ['Psychic'] });

function setup({ stadium = areaZero() } = {}) {
  const state = createGameState({ players: { p1: { username: 'Ash' }, p2: { username: 'Gary' } }, rulesEnabled: true });
  state.turn = { player: 'p1', number: 3, phase: 'main' };
  const { p1, p2 } = state.players;
  const slowpoke = mon('Slowpoke', { types: ['Water'], enteredPlayTurn: 1 });
  p1.zones.active.push(slowpoke);
  p2.zones.active.push(mon('Riolu', { enteredPlayTurn: 1 }));
  for (let i = 0; i < 6; i++) {
    p1.zones.prizes.push(card({ name: `p1p${i}` }));
    p2.zones.prizes.push(card({ name: `p2p${i}` }));
  }
  p1.zones.deck.push(card({ name: 'p1 a' }), card({ name: 'p1 b' }));
  p2.zones.deck.push(card({ name: 'p2 a' }), card({ name: 'p2 b' }));
  const king = slowking();
  const ex = slowkingEx();
  p1.zones.hand.push(king, ex);
  state.stadium = stadium;
  return { state, slowpoke, king, ex, rng: createRng(11) };
}

const evolve = (state, instanceId, targetInstanceId, rng) =>
  applyCommand(state, { type: 'attachCard', playerId: 'p1', payload: { instanceId, targetInstanceId } }, rng);
const handSize = (state, id) => state.players[id].zones.hand.length;

test('the printed text reads as a same-turn Terastilize permission, only for a Tera card on a Pokémon that evolved', () => {
  const stadium = areaZero();
  assert.equal(stadiumPrintsSameTurnTeraEvolution(stadium), true);
  assert.equal(stadiumAllowsSameTurnTeraEvolution(stadium, { evolution: slowkingEx(), evolvedThisTurn: true }), true);
  assert.equal(stadiumAllowsSameTurnTeraEvolution(stadium, { evolution: slowkingEx(), evolvedThisTurn: false }), false);
  assert.equal(stadiumAllowsSameTurnTeraEvolution(stadium, { evolution: stage2(), evolvedThisTurn: true }), false);
  const other = card({ name: 'Other Stadium', text: 'Heal 10 damage.' });
  assert.equal(stadiumPrintsSameTurnTeraEvolution(other), false);
  assert.equal(stadiumAllowsSameTurnTeraEvolution(other, { evolution: slowkingEx(), evolvedThisTurn: true }), false);
});

test('the draw trigger fires for a Tera card only', () => {
  const stadium = areaZero();
  const hostTop = slowking();
  assert.deepEqual(stadiumOnEvolveTriggers(stadium, { evolvedCard: slowkingEx(), hostTop }), [
    { kind: 'draw', count: 1, eachPlayer: true, source: 'Area Zero Underdepths' },
  ]);
  assert.deepEqual(stadiumOnEvolveTriggers(stadium, { evolvedCard: stage2(), hostTop }), []);
});

test('a Pokémon that evolved this turn Terastilizes, and each player draws a card (the game log case)', () => {
  const { state, slowpoke, king, ex, rng } = setup();
  const first = evolve(state, king.instanceId, slowpoke.instanceId, rng);
  assert.equal(first.error, null);
  const before = { p1: handSize(first.state, 'p1'), p2: handSize(first.state, 'p2') };
  const second = evolve(first.state, ex.instanceId, king.instanceId, rng);
  assert.equal(second.error, null);
  assert.ok(second.events.some((e) => e.type === 'pokemonEvolved' && e.instanceId === ex.instanceId));
  // The played Tera card leaves p1's hand (-1) and each player draws one.
  assert.equal(handSize(second.state, 'p1'), before.p1 - 1 + 1);
  assert.equal(handSize(second.state, 'p2'), before.p2 + 1);
  assert.deepEqual(
    second.events.filter((e) => e.type === 'cardsDrawn').map((e) => e.playerId),
    ['p1', 'p2']
  );
});

test('without the Stadium the same Terastilize is refused and nobody draws', () => {
  const { state, slowpoke, king, ex, rng } = setup({ stadium: null });
  const first = evolve(state, king.instanceId, slowpoke.instanceId, rng);
  const second = evolve(first.state, ex.instanceId, king.instanceId, rng);
  assert.match(second.error, /just played this turn/);
});

test('the Stadium does not let a non-Tera Evolution chain onto a Pokémon that evolved this turn', () => {
  const { state, slowpoke, king, rng } = setup();
  const prime = stage2();
  state.players.p1.zones.hand.push(prime);
  const first = evolve(state, king.instanceId, slowpoke.instanceId, rng);
  const second = evolve(first.state, prime.instanceId, king.instanceId, rng);
  assert.match(second.error, /just played this turn/);
});

test('a Tera card that evolves a Pokémon from an earlier turn still draws for each player', () => {
  const { state, rng } = setup();
  const p1 = state.players.p1;
  const root = p1.zones.active[0];
  const king = p1.zones.hand.find((c) => c.name === 'Slowking');
  p1.zones.hand.splice(p1.zones.hand.indexOf(king), 1);
  Object.assign(king, { attachedTo: root.instanceId, enteredPlayTurn: 2 });
  p1.zones.active.push(king);
  root.lastEvolvedTurn = 2;
  const ex = p1.zones.hand.find((c) => c.name === 'Slowking ex');
  const p1Before = handSize(state, 'p1');
  const p2Before = handSize(state, 'p2');
  const res = evolve(state, ex.instanceId, root.instanceId, rng);
  assert.equal(res.error, null);
  assert.equal(handSize(res.state, 'p1'), p1Before);
  assert.equal(handSize(res.state, 'p2'), p2Before + 1);
});

test('an empty deck draws nothing and the Terastilize still resolves', () => {
  const { state, slowpoke, king, ex, rng } = setup();
  state.players.p2.zones.deck.length = 0;
  const first = evolve(state, king.instanceId, slowpoke.instanceId, rng);
  const p2Before = handSize(first.state, 'p2');
  const second = evolve(first.state, ex.instanceId, king.instanceId, rng);
  assert.equal(second.error, null);
  assert.equal(handSize(second.state, 'p2'), p2Before);
});
