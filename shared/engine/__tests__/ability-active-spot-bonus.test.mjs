// "If this Pokémon is in the Active Spot" gates an Ability only as its use condition; as a later
// sentence it is a bonus the effect reads. Text from out/pkmn-pokemon-cards.json (Gholdengo ex
// Paradox Rift / customhb-1023, Decidueye ex Obsidian Flames, Comfey Lost Origin).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGameState } from '../state.mjs';
import { createCard } from '../cards.mjs';
import { createRng } from '../rng.mjs';
import { applyCommand, validateLegality } from '../reduce.mjs';

const COIN_BONUS =
  'Once during your turn, you may draw a card. If this Pokémon is in the Active Spot, draw 1 more card.';
const DECIDUEYE =
  'Once during your turn, you may use this Ability. If this Pokémon is on the Bench, switch it with your Active Pokémon. Or, if this Pokémon is in the Active Spot, switch it with 1 of your Benched Pokémon.';
const FLOWER_SELECTING =
  'Once during your turn, if this Pokémon is in the Active Spot, you may look at the top 2 cards of your deck and put 1 of them into your hand. Put the other card in the Lost Zone.';

const mon = (instanceId, name, abilityText) =>
  createCard({
    instanceId,
    name,
    supertype: 'Pokémon',
    type: 'Pokémon',
    stage: 'Basic',
    subtypes: ['Basic'],
    hp: 200,
    ...(abilityText ? { abilities: [{ name: 'Test', type: 'Ability', text: abilityText }] } : {}),
  });

function board(name, text, zone) {
  const state = createGameState({ players: { p1: { username: 'A' }, p2: { username: 'B' } }, rulesEnabled: true });
  state.turn = { player: 'p1', number: 3, phase: 'main' };
  const holder = mon(70, name, text);
  const other = mon(71, 'Other');
  state.players.p1.zones.active.push(zone === 'active' ? holder : other);
  state.players.p1.zones.bench.push(zone === 'active' ? other : holder);
  state.players.p2.zones.active.push(mon(80, 'Foe'));
  for (let i = 0; i < 6; i += 1) state.players.p1.zones.deck.push(createCard({ instanceId: 100 + i, name: `Deck ${i}` }));
  return state;
}
const use = { type: 'useAbility', payload: { instanceId: 70, abilityIndex: 0 }, playerId: 'p1' };

test('Gholdengo ex Coin Bonus draws 1 from the Bench and 2 from the Active Spot', () => {
  for (const [zone, drawn] of [['bench', 1], ['active', 2]]) {
    const state = board('Gholdengo ex', COIN_BONUS, zone);
    assert.equal(validateLegality(state, use).allowed, true, `${zone}: usable`);
    const res = applyCommand(state, use, createRng(1));
    assert.ok(!res.error, res.error);
    assert.equal(res.state.players.p1.zones.hand.length, drawn, `${zone}: draws ${drawn}`);
  }
});

test('Decidueye ex switches itself in from the Bench', () => {
  const res = applyCommand(board('Decidueye ex', DECIDUEYE, 'bench'), use, createRng(1));
  assert.ok(!res.error, res.error);
  assert.equal(res.state.players.p1.zones.active.find((c) => !c.attachedTo)?.instanceId, 70);
});

test('a first-sentence Active Spot condition still gates the Ability (Comfey Flower Selecting)', () => {
  const verdict = validateLegality(board('Comfey', FLOWER_SELECTING, 'bench'), use);
  assert.equal(verdict.allowed, false);
  assert.match(verdict.reason, /Active Spot/);
});
