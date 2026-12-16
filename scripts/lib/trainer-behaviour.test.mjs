import test from 'node:test';
import assert from 'node:assert/strict';
import {
  trainerKey,
  classifyTrainer,
  classifyCorpus,
  baselineOf,
  checkTrainerGate,
} from './trainer-behaviour.mjs';

const DRAW = { name: 'Draw Thing', subtype: 'Item', text: 'Draw 2 cards.' };
const NONSENSE = { name: 'Mystery', subtype: 'Item', text: 'Zorp the blorp.' };
const MIRAGE = {
  name: 'Mirage Gate',
  subtype: 'Item',
  text: 'You can use this card only if you have 7 or more cards in the Lost Zone. Search your deck for up to 2 basic Energy cards of different types and attach them to your Pokémon in any way you like. Then, shuffle your deck.',
};

test('trainerKey: reprints share a key, different text does not', () => {
  assert.equal(trainerKey(DRAW), trainerKey({ ...DRAW, subtype: 'Supporter' }));
  assert.notEqual(trainerKey(DRAW), trainerKey({ ...DRAW, text: 'Draw 3 cards.' }));
  assert.equal(trainerKey({}), trainerKey({ name: '(unnamed)', text: '' }));
});

test('classifyTrainer: executable card has no gaps; unknown wording is a gap', () => {
  assert.deepEqual(classifyTrainer(DRAW).gaps, []);
  assert.ok(classifyTrainer(NONSENSE).gaps.length > 0);
  assert.equal(classifyTrainer(MIRAGE).playCondition, 'lostZone>=7');
  assert.deepEqual(classifyTrainer(null).gaps.length > 0, true);
});

// I224: TCGdex base1-84 PlusPower runs as an attachLegacyTrainer step, not passive-only.
const PLUSPOWER = {
  name: 'PlusPower',
  subtype: 'Trainer',
  text: "Attach PlusPower to your Active Pokémon. At the end of your turn, discard PlusPower. If this Pokémon's attack does damage to the Defending Pokémon (after applying Weakness and Resistance), the attack does 10 more damage to the Defending Pokémon.",
};

test('classifyTrainer: a WotC attach-Trainer is executed; its old passive step counts as upgraded', () => {
  const classified = classifyTrainer(PLUSPOWER);
  assert.deepEqual(classified.gaps, []);
  assert.deepEqual(classified.steps, ['attachLegacyTrainer']);
  const baseline = { entries: { [classified.key]: { gaps: ['passive-only'], steps: ['passive'] } } };
  const { failures, improvements } = checkTrainerGate([classified], baseline);
  assert.deepEqual(failures, []);
  assert.ok(improvements.some((line) => /step passive upgraded/.test(line)));
});

test('checkTrainerGate: new gaps and lost play conditions fail; closures and new cards do not', () => {
  const corpus = classifyCorpus([DRAW, DRAW, MIRAGE]);
  assert.equal(corpus.length, 2);
  const baseline = baselineOf(corpus);
  assert.deepEqual(checkTrainerGate(corpus, baseline), { failures: [], improvements: [], added: [], removed: [] });

  const regressed = corpus.map((c) =>
    c.name === 'Draw Thing' ? { ...c, gaps: ['server-missing:draw'] } : { ...c, playCondition: null }
  );
  const result = checkTrainerGate(regressed, baseline);
  assert.equal(result.failures.length, 2);

  const improvedBaseline = { entries: { ...baseline.entries, [trainerKey(DRAW)]: { gaps: ['empty'] } } };
  const improved = checkTrainerGate(corpus, improvedBaseline);
  assert.deepEqual(improved.failures, []);
  assert.equal(improved.improvements.length, 1);

  const withNew = checkTrainerGate(classifyCorpus([DRAW, MIRAGE, NONSENSE]), baseline);
  assert.deepEqual(withNew.failures, []);
  assert.deepEqual(withNew.added, [trainerKey(NONSENSE)]);
});

// Design 038 row 18 (I150): lost steps and vanished baseline keys fail the gate.
test('checkTrainerGate: a lost step or a baseline key missing from the corpus fails', () => {
  const corpus = classifyCorpus([DRAW, MIRAGE]);
  const baseline = baselineOf(corpus);
  assert.deepEqual(baseline.entries[trainerKey(DRAW)].steps, ['draw']);

  const lost = corpus.map((c) => (c.name === 'Draw Thing' ? { ...c, steps: [] } : c));
  assert.deepEqual(checkTrainerGate(lost, baseline).failures, [`${trainerKey(DRAW)}: lost step draw`]);

  const edited = classifyCorpus([{ ...DRAW, text: 'Draw 3 cards.' }, MIRAGE]);
  const result = checkTrainerGate(edited, baseline);
  assert.deepEqual(result.removed, [trainerKey(DRAW)]);
  assert.equal(result.failures.length, 1);
  assert.deepEqual(result.added, [trainerKey({ ...DRAW, text: 'Draw 3 cards.' })]);

  const oldFormat = { entries: { [trainerKey(DRAW)]: {}, [trainerKey(MIRAGE)]: { playCondition: 'lostZone>=7' } } };
  assert.deepEqual(checkTrainerGate(lost, oldFormat).failures, []);
});

test('classifyCorpus with play: a card the board cannot play carries the gap twin:unplayed', () => {
  const [draw, mirage] = classifyCorpus([DRAW, MIRAGE], { play: true });
  assert.equal(draw.unplayed, null);
  assert.ok(!draw.gaps.includes('twin:unplayed'));
  assert.ok(mirage.unplayed, 'no cards in the Lost Zone on the oracle board');
  assert.ok(mirage.gaps.includes('twin:unplayed'));
});
