// The distorted-twin probe (design 094 § Test plan): what the three boards are, that the
// isomorphism twin reads back to the lone board, what counts as a touched decoy, and that a focus
// question on the flank board is counted and answered with the original fighter.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { buildState, mon } from './oracle-harness.mjs';
import { createCard } from '../../shared/engine/cards.mjs';
import { isRoleSwapStadium } from '../../shared/engine/rules/zone-roles.mjs';
import {
  FLAG_ERROR,
  FLAG_FLANK,
  FLAG_OUTCOME,
  FLAG_UNPLAYED,
  PLURAL_REACH,
  addFlank,
  classifyDistortedTask,
  decoyTokens,
  distort,
  distortedFindings,
  distortedTasks,
  distortedTwin,
  flagsOf,
  isPluralText,
  rolePrint,
  roleZone,
  standIn,
} from './distorted-twin.mjs';

const build = () => Object.assign(buildState(() => mon('p1Active', { hp: 200 }), 'active'), { rulesEnabled: true });
const CARD_ID = 600000;
const withTrainer = (text, subtype = 'Item') => () => {
  const state = build();
  state.players.p1.zones.hand.push(createCard({ instanceId: CARD_ID, name: 'Probe Trainer', supertype: 'Trainer', subtypes: [subtype], type: subtype, text }));
  return state;
};
const play = () => ({ type: 'playTrainer', playerId: 'p1', payload: { instanceId: CARD_ID } });

test('the isomorphism twin exchanges each side, recognises Distortion World by its text and reads back to the lone board', () => {
  const lone = standIn(build());
  const twin = distort(build());
  assert.equal(isRoleSwapStadium(lone.stadium), false, 'the stand-in has no text');
  assert.equal(isRoleSwapStadium(twin.stadium), true);
  assert.deepEqual(twin.zoneRoles, { p1: true, p2: true });
  assert.equal(roleZone(twin, 'p1', 'active')[0].name, 'p1Active', 'the lone Active is the one fighter');
  assert.equal(roleZone(twin, 'p1', 'bench')[0].name, 'p1Bench0', 'the lone Bench is the reserve');
  assert.equal(rolePrint(twin), rolePrint(lone));
});

test('the flank twin adds two decoy fighters per side after the original', () => {
  const state = addFlank(distort(build()));
  for (const id of ['p1', 'p2']) {
    const names = roleZone(state, id, 'active').filter((c) => c.attachedTo == null).map((c) => c.name);
    assert.deepEqual(names, [`${id}Active`, 'Flank Decoy 1', 'Flank Decoy 2']);
  }
  assert.equal(decoyTokens(state).length, 4, 'one damage line per decoy');
  assert.equal(rolePrint(state), rolePrint(distort(build())), 'decoys are left out of the print');
});

test('plural texts: every Pokémon or every Active of a side; "Benched" and "Both Active Pokémon" are not (R10, R12)', () => {
  assert.equal(isPluralText("This attack does 10 damage to each of your opponent's Pokémon."), true);
  assert.equal(isPluralText('During Pokémon Checkup, put 1 damage counter on your opponent’s Active Pokémon.'), true);
  assert.equal(isPluralText("This attack also does 20 damage to each of your opponent's Benched Pokémon."), false);
  // Jirachi V, Sword & Shield Promos SWSH299, Hypnostrike (out/pkmn-pokemon-cards.json).
  assert.equal(isPluralText('Both Active Pokémon are now Asleep.'), false);
  assert.equal(isPluralText("Your opponent's Active Pokémon is now Poisoned."), false);
  assert.equal(isPluralText("Each player's Active Pokémon is now Confused."), false, 'one per side');
  assert.equal(isPluralText('Discard all Energy attached to this Pokémon.'), false);
  assert.equal(
    isPluralText("Your opponent's Active Pokémon is now Poisoned. During Pokémon Checkup, put 4 damage counters instead of 1 on that Pokémon."),
    false,
    'Checkup on "that Pokémon" is the one chosen'
  );
});

test('distortedFindings: a different read-back is an outcome flag, a touched decoy a flank flag, a refusal an error', () => {
  const lone = { print: 'a\nb', exchange: { print: 'x' } };
  const flank = { decoysBefore: ['d 0'], decoys: ['d 0'], exchange: { decoys: ['d 0'] } };
  const iso = { print: 'a\nb', prompts: [], exchange: { print: 'x' } };
  assert.deepEqual(distortedFindings('Draw a card.', { lone, iso, flank }).findings, []);
  const outcome = distortedFindings('Draw a card.', { lone, iso: { ...iso, print: 'a\nc' }, flank }).findings;
  assert.deepEqual(outcome.map((f) => f.flag), [FLAG_OUTCOME]);
  const touched = { ...flank, decoys: ['d 30'], exchange: { decoys: ['d 30'] } };
  assert.deepEqual(distortedFindings('Draw a card.', { lone, iso, flank: touched }).findings.map((f) => f.flag), [FLAG_FLANK]);
  const plural = distortedFindings("Put 1 damage counter on each of your opponent's Pokémon.", { lone, iso, flank: touched });
  assert.deepEqual(plural.findings, []);
  assert.deepEqual(plural.expected, [PLURAL_REACH]);
  assert.deepEqual(distortedFindings('Draw a card.', { lone, iso: { error: 'illegal_action' }, flank }).findings.map((f) => f.flag), [FLAG_ERROR]);
  assert.deepEqual(distortedFindings('Draw a card.', { lone: { error: 'x' }, iso, flank }).findings, [], 'nothing to compare');
});

// Cook, Twilight Masquerade 147 (out/pkmn-trainer-cards.json): "Heal 70 damage from your Active
// Pokémon." The original fighter has 30 damage, the decoys none: the outcomes differ, so the flank
// board asks, and the answer is the original fighter.
test('Cook (Twilight Masquerade 147): the flank board asks once, the answer heals the original and no decoy', () => {
  const twin = distortedTwin('Heal 70 damage from your Active Pokémon.', { build: withTrainer('Heal 70 damage from your Active Pokémon.'), commands: [play] });
  assert.deepEqual(twin.findings, []);
  assert.equal(twin.prompts.iso, 0, 'one fighter: never asked');
  assert.deepEqual(twin.prompts.flank, { own: 1 }, 'no random number drawn: the second seed would replay the first');
  assert.equal(twin.unplayed, null);
});

// Hypnotoxic Laser, Plasma Storm 123 (out/pkmn-trainer-cards.json).
const LASER = 'Your opponent’s Active Pokémon is now Poisoned. Flip a coin. If heads, your opponent’s Active Pokémon is also Asleep.';

test('Hypnotoxic Laser (Plasma Storm 123): a coin flip plays every seed', () => {
  const twin = distortedTwin(LASER, { build: withTrainer(LASER), commands: [play] });
  assert.deepEqual(twin.findings, []);
  assert.deepEqual(twin.prompts.flank, { opponent: 2 }, 'asked once on each of the two seeds');
});

// Igglybuff Sleepy Voice, Cosmic Eclipse 168 (out/pkmn-pokemon-cards.json): "Once during your turn
// (before your attack), you may flip a coin. If heads, your opponent's Active Pokémon is now Asleep.
// If you use this Ability, your turn ends." Only the flank board asks; answered on another seed than
// the command's, its coin would put the original to sleep where the lone board's did not.
test('Igglybuff Sleepy Voice (Cosmic Eclipse 168): the focus answer runs on the command\'s seed, so the flank board flips as the lone board does', () => {
  const corpus = (name) => JSON.parse(fs.readFileSync(new URL(`../../out/${name}`, import.meta.url), 'utf8'));
  const task = distortedTasks(corpus('pkmn-pokemon-cards.json'), []).find((t) => t.key.startsWith('ability:Igglybuff|sleepy voice'));
  const row = classifyDistortedTask(task);
  assert.deepEqual(row.findings, []);
  assert.ok(row.prompts.flank.opponent > 0, 'the flank board asked which opposing Pokémon');
});

// Gladion’s Final Battle, Pitch Black 118 (out/pkmn-trainer-cards.json): "You can use this card only
// when it is the last card in your hand. …" The harness hand is never down to one card.
const GLADION =
  'You can use this card only when it is the last card in your hand. During this turn, attacks used by your Pokémon that don’t have a Rule Box do 80 more damage to your opponent’s Active Pokémon (before applying Weakness and Resistance). (Pokémon ex, Pokémon V, etc. have Rule Boxes.)';

test('a card the lone board refuses is unplayed, not compared', () => {
  const twin = distortedTwin(GLADION, { build: withTrainer(GLADION, 'Supporter'), commands: [play] });
  assert.ok(twin.unplayed, 'refused on every seed');
  assert.deepEqual(twin.findings, []);
  assert.deepEqual(flagsOf(twin), [FLAG_UNPLAYED]);
});
