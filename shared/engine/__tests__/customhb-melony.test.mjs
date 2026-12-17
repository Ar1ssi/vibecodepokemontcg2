// customhb Melony (HB 1103, set.json): "Attach a {W} Energy card from your discard pile to 1 of your
// Pokémon V. If you do, draw 3 cards." The game log ptcg-log_public_1_20261217-224627 (game 3, n=65)
// played it with Kyogre ex (HB 744) on the Bench and two Basic Water Energy in the discard pile: it
// attached nothing and drew 3. The user's ruling (2026-12-17): a homebrew Pokémon ex is a Pokémon V
// to it, so Melony attaches to Kyogre ex. A printed Pokémon ex is not (Kyogre ex SVP 178, pkmncards
// corpus), and with no Pokémon V the card would have no effect, so it can't be played.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createGameState } from '../state.mjs';
import { createCard } from '../cards.mjs';
import { createRng } from '../rng.mjs';
import { applyCommand } from '../reduce.mjs';
import { executeSteps } from '../effects/executor.mjs';
import { parseTrainerEffect } from '../rules/trainer-effects.mjs';

const SET = JSON.parse(
  fs.readFileSync(new URL('../../../client/src/assets/custom-sets/customhb/set.json', import.meta.url), 'utf8')
);
const hb = (localId) => {
  const card = SET.cards.find((c) => c.localId === localId);
  assert.ok(card, `HB ${localId} exists`);
  return card;
};
const MELONY = hb('1103').effect;

let nextId = 500;
const mon = (name, extra = {}) =>
  createCard({ instanceId: nextId++, name, supertype: 'Pokémon', type: 'Pokémon', stage: 'Basic', hp: 140, types: ['Water'], attacks: [], ...extra });
const water = () =>
  createCard({ instanceId: nextId++, name: 'Basic Water Energy', type: 'Energy', supertype: 'Energy', subtypes: ['Basic'], energyType: 'Water' });
const homebrewKyogreEx = () => mon(hb('744').name, { id: 'customhb-744' });

/** p1 to play: Oshawott Active, `bench` on the Bench, two Water Energy in the discard, Melony in hand. */
function board(bench, { discard = [water(), water()] } = {}) {
  const state = createGameState({ players: { p1: { username: 'a' }, p2: { username: 'b' } }, rulesEnabled: true });
  state.turn = { player: 'p1', number: 7, phase: 'main' };
  const { p1, p2 } = state.players;
  p1.zones.active.push(mon('Oshawott', { id: 'customhb-133', hp: 60, enteredPlayTurn: 1 }));
  p1.zones.bench.push(...bench.map((c) => Object.assign(c, { enteredPlayTurn: 1 })));
  p1.zones.discard.push(...discard);
  p2.zones.active.push(mon('Charmander', { types: ['Fire'], enteredPlayTurn: 1 }));
  for (const p of [p1, p2]) {
    for (let i = 0; i < 6; i++) p.zones.prizes.push(createCard({ instanceId: nextId++, name: 'prize' }));
    for (let i = 0; i < 8; i++) p.zones.deck.push(createCard({ instanceId: nextId++, name: 'deck card' }));
  }
  const melony = createCard({ instanceId: nextId++, id: 'customhb-1103', name: 'Melony', type: 'Trainer', trainerType: 'Supporter', subtypes: ['Supporter'], text: MELONY });
  p1.zones.hand.push(melony);
  return { state, melony };
}
const rng = createRng(65);
const play = (state, card) =>
  applyCommand(state, { type: 'moveCard', playerId: 'p1', payload: { instanceId: card.instanceId, from: 'hand', to: 'board' } }, rng);
const choose = (res, selection) =>
  applyCommand(res.state, { type: 'resolveChoice', playerId: 'p1', payload: { choiceId: res.pendingChoice.choiceId, selection } }, rng);

test('Melony attaches a {W} Energy to a homebrew Kyogre ex, then draws 3 (the game log case)', () => {
  const kyogre = homebrewKyogreEx();
  const { state, melony } = board([kyogre]);
  const handBefore = state.players.p1.zones.hand.length;
  const ask = play(state, melony);
  assert.equal(ask.error, null);
  const energy = ask.pendingChoice.options[0];
  const done = choose(ask, [energy.instanceId]);
  assert.equal(done.error, null);
  assert.equal(done.pendingChoice, null);
  const p1 = done.state.players.p1.zones;
  assert.equal(p1.bench.find((c) => c.instanceId === energy.instanceId)?.attachedTo, kyogre.instanceId);
  // Melony left the hand, 3 cards came in.
  assert.equal(p1.hand.length, handBefore - 1 + 3);
});

test('a printed Pokémon ex is no Pokémon V: Melony would have no effect, so it is refused', () => {
  const { state, melony } = board([mon('Kyogre ex', { id: 'svp-178' })]);
  const res = play(state, melony);
  assert.equal(res.error, 'This card would have no effect.');
});

test('no {W} Energy in the discard pile: refused even with a Kyogre ex in play', () => {
  const { state, melony } = board([homebrewKyogreEx()], { discard: [] });
  assert.equal(play(state, melony).error, 'This card would have no effect.');
});

test('"If you do, draw 3 cards" draws nothing when the attach could not happen', () => {
  const { state } = board([mon('Oshawott', { id: 'customhb-133', hp: 60 })]);
  const { steps } = parseTrainerEffect(MELONY);
  assert.deepEqual(steps.map((s) => [s.type, Boolean(s.requiresPrevious)]), [['attachFromDiscard', false], ['draw', true]]);
  const events = [];
  const handBefore = state.players.p1.zones.hand.length;
  const result = executeSteps(state, { steps, effectType: 'trainer', playerId: 'p1', activeRng: rng, events });
  assert.equal(result.completed, true);
  assert.equal(state.players.p1.zones.hand.length, handBefore);
  assert.deepEqual(
    events.filter((e) => e.type === 'effectStepSkipped').map((e) => e.reason),
    ['no_energy_or_target', 'previous_step_skipped']
  );
});
