import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildCardStatsPayload } from '../card-stats.js';

// Design 002 I26: loadDeck's rows carry identity only, so the server's cards have
// hp: null / attacks: [] and can never adjudicate a knockout. This payload is what
// closes that gap.
test('I26: builds stats from enriched client cards', () => {
  const { stats } = buildCardStatsPayload([
    {
      syncInstance: 0,
      hp: 60,
      attacks: [{ name: 'Tackle', damage: '10', text: '' }],
      types: ['Colorless'],
      weakness: { type: 'Fighting', value: 2 },
      resistance: null,
      retreatCost: ['Colorless'],
      stage: 'Basic',
    },
  ]);

  assert.equal(stats.length, 1);
  assert.equal(stats[0].syncInstance, 0);
  assert.equal(stats[0].hp, 60);
  assert.deepEqual(stats[0].attacks, [{ name: 'Tackle', damage: '10', text: '' }]);
  assert.deepEqual(stats[0].types, ['Colorless']);
  assert.deepEqual(stats[0].weakness, { type: 'Fighting', value: 2 });
  assert.deepEqual(stats[0].retreatCost, ['Colorless']);
  assert.equal(stats[0].stage, 'Basic');
  // resistance was null — omitted rather than sent, so it can't overwrite a real value
  assert.equal('resistance' in stats[0], false);
});

test('I26: hp is coerced from a printed string and rejected when not a positive number', () => {
  const { stats } = buildCardStatsPayload([
    { syncInstance: 0, hp: '130' },
    { syncInstance: 1, hp: 'N/A' },
    { syncInstance: 2, hp: 0 },
  ]);

  assert.equal(stats.length, 1);
  assert.deepEqual(stats[0], { syncInstance: 0, hp: 130 });
});

test('I26: unenriched and malformed cards are dropped, not sent as empty entries', () => {
  const { stats } = buildCardStatsPayload([
    { syncInstance: 0, hp: null, attacks: [] },
    { syncInstance: 1 },
    { hp: 60 },
    { syncInstance: -1, hp: 60 },
    null,
    { syncInstance: 2, hp: 60 },
  ]);

  assert.deepEqual(stats, [{ syncInstance: 2, hp: 60 }]);
});

test('I26: an entirely unenriched deck yields no entries, so no command is sent', () => {
  const { stats } = buildCardStatsPayload([
    { syncInstance: 0, name: 'Pikachu' },
    { syncInstance: 1, name: 'Bulbasaur' },
  ]);
  assert.deepEqual(stats, []);
});

test('trainer cards carry effect text, trainerType and subtypes for server-side playTrainer', () => {
  const { stats } = buildCardStatsPayload([
    { syncInstance: 0, type: 'Trainer', trainerType: 'Item', effect: 'Heal 30 damage.', subtypes: ['ACE SPEC'] },
    { syncInstance: 1, hp: 60, text: 'Flavor text.', subtypes: ['ex'] },
    { syncInstance: 2, type: 'Trainer' },
  ]);

  assert.deepEqual(stats, [
    { syncInstance: 0, text: 'Heal 30 damage.', trainerType: 'Item', subtypes: ['ACE SPEC'] },
    { syncInstance: 1, hp: 60 },
  ]);
});

test('Pokémon carry evolvesFrom and their Ability text for server-side Salvatore and useAbility', () => {
  const { stats } = buildCardStatsPayload([
    { syncInstance: 3, hp: 90, evolvesFrom: 'Ralts', ability: { name: 'Refinement', text: 'Discard a card, draw 2.' } },
  ]);

  assert.deepEqual(stats, [
    {
      syncInstance: 3,
      hp: 90,
      evolvesFrom: 'Ralts',
      abilities: [{ name: 'Refinement', text: 'Discard a card, draw 2.' }],
    },
  ]);
});

test('a Stage 2 carries the Basic it descends from for the server-side Rare Candy check', () => {
  const { stats } = buildCardStatsPayload([
    { syncInstance: 4, stage: 'Stage 2', evolvesFrom: 'Zweilous', evolvesFromBase: 'deino' },
  ]);

  assert.deepEqual(stats, [
    { syncInstance: 4, stage: 'Stage 2', evolvesFrom: 'Zweilous', evolvesFromBase: 'deino' },
  ]);
});

// Toxic Gas / Goop Gas / Seal Off tell a Pokémon Power from a Poké-Body by the printed type alone;
// dropping it here made every Power look like an Ability on the server.
test('abilities carry their printed type (Pokemon Power, Poke-BODY) to the server', () => {
  const { stats } = buildCardStatsPayload([
    { syncInstance: 0, ability: { name: 'Rain Dance', text: 'Attach a {W}.', type: 'Pokemon Power' } },
    { syncInstance: 1, abilities: [{ name: 'Jamming', text: 'Put 1 damage counter.', type: 'Poke-BODY' }, 'Bare text'] },
  ]);

  assert.deepEqual(stats[0].abilities, [{ name: 'Rain Dance', text: 'Attach a {W}.', type: 'Pokemon Power' }]);
  assert.deepEqual(stats[1].abilities, [
    { name: 'Jamming', text: 'Put 1 damage counter.', type: 'Poke-BODY' },
    { name: '', text: 'Bare text' },
  ]);
});

// Audit B-6: board cards carry retreatCost as the parsed Colorless count, and the payload used to
// forward arrays only — so the server never learned any Retreat Cost and every retreat was free.
test('B-6: a numeric retreatCost is sent as that many Colorless symbols', () => {
  const { stats } = buildCardStatsPayload([{ syncInstance: 0, hp: 100, retreatCost: 2 }]);
  assert.deepEqual(stats[0].retreatCost, ['Colorless', 'Colorless']);
});

test('SE1: special Energy sends its effect text and subtypes; basic-shaped Energy sends none', () => {
  const { stats } = buildCardStatsPayload([
    {
      syncInstance: 0,
      name: 'Telepathic Psychic Energy',
      type: 'Energy',
      subtypes: ['Special'],
      effect: 'As long as this card is attached to a Pokémon, it provides {P} Energy.',
    },
    { syncInstance: 1, name: 'Psychic Energy', type: 'Energy' },
  ]);

  assert.deepEqual(stats, [
    {
      syncInstance: 0,
      name: 'Telepathic Psychic Energy',
      text: 'As long as this card is attached to a Pokémon, it provides {P} Energy.',
      subtypes: ['Special'],
    },
  ]);
});

// TCGdex-native attacks print their rules text as `effect` (Mega Gardevoir ex Overflowing Wishes);
// the server's parsers read `text`, so the payload must carry it across.
test('attack rules text sent from `effect` when `text` is absent', () => {
  const { stats } = buildCardStatsPayload([
    { syncInstance: 0, hp: 190, attacks: [{ name: 'Overflowing Wishes', effect: 'Search your deck.' }] },
  ]);
  assert.equal(stats[0].attacks[0].text, 'Search your deck.');
});

// Design 058: the Ancient/Future tag rides the Pokémon subtypes carve-out (enrichment appends it).
test('Ancient/Future Pokémon forward their subtypes; other Pokémon still do not', () => {
  const { stats } = buildCardStatsPayload([
    { syncInstance: 0, hp: 230, stage: 'Basic', type: 'Pokémon', subtypes: ['ex', 'Future'] },
    { syncInstance: 1, hp: 230, stage: 'Basic', type: 'Pokémon', subtypes: ['ex', 'Ancient'] },
    { syncInstance: 2, hp: 230, stage: 'Basic', type: 'Pokémon', subtypes: ['ex'] },
    { syncInstance: 3, hp: 90, stage: 'Basic', type: 'Pokémon', subtypes: ['Ancient Trait'] },
  ]);
  assert.deepEqual(stats[0].subtypes, ['ex', 'Future']);
  assert.deepEqual(stats[1].subtypes, ['ex', 'Ancient']);
  assert.equal(stats[2].subtypes, undefined);
  assert.equal(stats[3].subtypes, undefined);
});
