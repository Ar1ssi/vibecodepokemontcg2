// The evolved-twin probe: what the twin board is, what counts as the same outcome, and that a
// read of the card under an evolved Pokémon is reported.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildState, mon } from './oracle-harness.mjs';
import {
  DECOY_NAME,
  FLAG_ERROR,
  FLAG_OUTCOME,
  FLAG_SHOWN,
  FLAG_UNPLAYED,
  flagsOf,
  outcomePrint,
  readsTheStack,
  runScenario,
  scenarioTwin,
  shownDecoys,
  stackOnDecoys,
  twinFindings,
  unplayedFindings,
} from './evolved-twin.mjs';
import { addCondition } from '../../shared/engine/rules/special-conditions.mjs';
import { addAttackMarker } from '../../shared/engine/rules/attack-markers.mjs';

const DRAW_TWO = { name: 'Refinement', type: 'Ability', text: 'Once during your turn, you may draw 2 cards.' };
const holder = () => mon('Holder', { hp: 200, abilities: [DRAW_TWO] });
const build = () => Object.assign(buildState(holder, 'active'), { rulesEnabled: true });
const activeOf = (state) => state.players.p1.zones.active;
const useAbilityOn = (pick) => (state) => ({
  type: 'useAbility',
  playerId: 'p1',
  payload: { instanceId: pick(activeOf(state)).instanceId, abilityIndex: 0 },
});
const printedCard = (zone) => zone.find((c) => c.abilities?.length);
const bottomCard = (zone) => zone.find((c) => c.attachedTo == null);

test('stackOnDecoys keeps a root its id and state and moves its print to a card on top', () => {
  const lone = build();
  const before = bottomCard(activeOf(lone));
  const twin = stackOnDecoys(build());
  const root = bottomCard(activeOf(twin));
  const top = activeOf(twin).find((c) => c.attachedTo === root.instanceId && c.name === 'Holder');
  assert.equal(root.instanceId, before.instanceId);
  assert.equal(root.damage, before.damage);
  assert.equal(root.name, DECOY_NAME);
  assert.deepEqual(root.abilities, []);
  assert.deepEqual(top.abilities, [DRAW_TWO]);
  assert.equal(top.damage, 0);
  const energy = activeOf(twin).filter((c) => c.supertype === 'Energy');
  assert.ok(energy.length > 0 && energy.every((c) => c.attachedTo === root.instanceId), 'attachments stay on the root');
});

// Muk & Alolan Muk-GX Poison Absorption (pkmn corpus, Unbroken Bonds 220) reads a Poisoned
// Defending Pokémon the board set before twinning: the twin's root must stay Poisoned.
test('stackOnDecoys keeps Poisoned and Burned on the root, not on the card on top', () => {
  const poisonedBurned = () => {
    const state = build();
    const root = bottomCard(activeOf(state));
    addCondition(root, 'Poisoned');
    addCondition(root, 'Burned');
    root.poisonCounters = 3;
    return state;
  };
  const twin = stackOnDecoys(poisonedBurned());
  const root = bottomCard(activeOf(twin));
  const top = activeOf(twin).find((c) => c.attachedTo === root.instanceId && c.name === 'Holder');
  assert.equal(root.poisoned, true);
  assert.equal(root.burned, true);
  assert.equal(root.poisonCounters, 3);
  assert.equal(top.poisoned, undefined);
  assert.equal(top.poisonCounters, undefined);
  assert.equal(outcomePrint(twin), outcomePrint(poisonedBurned()));
});

test('outcomePrint is the same for a board and its untouched twin', () => {
  assert.equal(outcomePrint(stackOnDecoys(build())), outcomePrint(build()));
  assert.ok(!outcomePrint(stackOnDecoys(build())).includes(DECOY_NAME));
});

test('an effect that reads the top card ends the same on both boards', () => {
  const { findings, unplayed } = scenarioTwin(DRAW_TWO.text, { build, commands: [useAbilityOn(printedCard)] });
  assert.deepEqual(findings, []);
  assert.equal(unplayed, null);
});

test('a read of the card under an evolved Pokémon is reported', () => {
  // The command names the bottom card: on the lone board that is the holder, on the twin the decoy.
  const { findings } = scenarioTwin(DRAW_TWO.text, { build, commands: [useAbilityOn(bottomCard)] });
  assert.deepEqual(flagsOf(findings), [FLAG_ERROR]);
});

test('an effect the lone board refuses is unplayed, not a finding', () => {
  const refused = () => ({ type: 'useAbility', playerId: 'p1', payload: { instanceId: 999999, abilityIndex: 0 } });
  const { findings, unplayed } = scenarioTwin(DRAW_TWO.text, { build, commands: [refused] });
  assert.deepEqual(findings, []);
  assert.equal(typeof unplayed, 'string');
});

test('runScenario plays its commands in order and then the probe attacks', () => {
  const run = runScenario({ build, commands: [useAbilityOn(printedCard)], seed: 1 });
  const hand = (print) => print.split('\n').filter((line) => line.startsWith('p1 hand: ')).length;
  assert.equal(hand(run.print), hand(outcomePrint(build())) + 2);
  assert.match(run.exchange.print, /p2 active p2Active: 60 damage/);
});

test('twinFindings: a different outcome is a finding unless the text reads the stack', () => {
  const lone = { print: 'p1 active Holder: 0 damage' };
  const twin = { print: 'p1 active Holder: 30 damage', shown: [] };
  assert.deepEqual(flagsOf(twinFindings('Heal 30 damage from this Pokémon.', lone, twin)), [FLAG_OUTCOME]);
  assert.deepEqual(twinFindings('Heal 30 damage from each of your Evolution Pokémon.', lone, twin), []);
  assert.deepEqual(twinFindings('Heal 30 damage.', { error: 'refused' }, twin), []);
  assert.deepEqual(flagsOf(twinFindings('Heal 30 damage.', lone, { error: 'threw' })), [FLAG_ERROR]);
});

test('twinFindings: the probe attacks are compared only when the effect ended the same', () => {
  const same = { print: 'a', exchange: { print: 'x', shown: [] } };
  assert.deepEqual(flagsOf(twinFindings('Text.', same, { print: 'a', shown: [], exchange: { print: 'y', shown: [] } })), [FLAG_OUTCOME]);
  const findings = twinFindings('Text.', same, { print: 'b', shown: [], exchange: { print: 'y', shown: [] } });
  assert.equal(findings.length, 1);
  assert.deepEqual(flagsOf(twinFindings('Text.', same, { print: 'a', shown: [], exchange: { error: 'threw' } })), [FLAG_ERROR]);
});

test('twinFindings: a stack shuffled into the deck compares hand and deck as one pile', () => {
  const lone = { print: ['p1 deck: A', 'p1 hand: B'].join('\n') };
  const twin = { print: ['!decoy in deck of p1', 'p1 deck: B', 'p1 hand: A'].join('\n'), shown: [] };
  assert.deepEqual(twinFindings('Shuffle this Pokémon into your deck.', lone, twin), []);
});

test('shownDecoys reports a prompt or an in-play option that names the decoy', () => {
  const state = stackOnDecoys(build());
  const root = bottomCard(activeOf(state));
  state.pendingChoice = { prompt: `${root.name}: choose a card`, options: [] };
  assert.deepEqual(flagsOf(shownDecoys(state).map(() => ({ flag: FLAG_SHOWN }))), [FLAG_SHOWN]);
  // The view names an in-play option by its top card, so the option itself is not a leak.
  state.pendingChoice = { prompt: 'Choose a Pokémon', options: [{ ...root }] };
  assert.deepEqual(shownDecoys(state), []);
});

test('readsTheStack: evolution and stage wordings, not Basic Energy', () => {
  assert.equal(readsTheStack('Search your deck for a card that evolves from this Pokémon.'), true);
  assert.equal(readsTheStack("Switch 1 of your opponent's Benched Basic Pokémon with their Active."), true);
  assert.equal(readsTheStack('Attach a Basic Energy card from your hand to this Pokémon.'), false);
  // Zapdos Flash-Pop Flapping (30th Celebration 133) and Magnezone Magnetic Draw-era wordings.
  assert.equal(readsTheStack('Attach a Basic {L} Energy card from your hand to this Pokémon.'), false);
  assert.equal(readsTheStack('Search your deck for up to 2 basic Fire Energy cards.'), false);
  assert.equal(readsTheStack('Attach a Basic {W} Energy card to 1 of your Basic {W} Pokémon.'), true);
  assert.equal(readsTheStack('If this Pokémon has any basic {R} attached to it, you may heal 50 damage from it.'), false);
  // Only the trigger names evolution (Kirlia-style on-evolve Abilities); the effect does not.
  assert.equal(
    readsTheStack('When you play this Pokémon from your hand to evolve 1 of your Pokémon during your turn, you may draw 2 cards.'),
    false
  );
  assert.equal(
    readsTheStack('When you play this Pokémon from your hand to evolve 1 of your Pokémon, you may devolve 1 of your opponent\'s evolved Pokémon.'),
    true
  );
});

test('outcomePrint tells a Poisoned or Burned Pokémon, and one under a timed attack effect, apart', () => {
  const plain = outcomePrint(build());
  for (const mark of [
    (root) => addCondition(root, 'Poisoned'),
    (root) => addCondition(root, 'Burned'),
    (root) => addAttackMarker(root, { kind: 'noWeakness', untilTurn: 3 }),
  ]) {
    const state = build();
    mark(bottomCard(activeOf(state)));
    assert.notEqual(outcomePrint(state), plain);
  }
});

test('a scenario the lone board refuses on every seed is unplayed, and that is a named finding', () => {
  const refused = scenarioTwin(DRAW_TWO.text, {
    build,
    commands: [() => ({ type: 'useAbility', playerId: 'p1', payload: { instanceId: -1, abilityIndex: 0 } })],
  });
  assert.deepEqual(refused.findings, []);
  assert.ok(refused.unplayed);
  assert.deepEqual(flagsOf(unplayedFindings(refused.unplayed)), [FLAG_UNPLAYED]);
  assert.deepEqual(unplayedFindings(null), []);
});
