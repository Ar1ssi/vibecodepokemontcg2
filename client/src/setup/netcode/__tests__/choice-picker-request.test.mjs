import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildChoicePickerRequest } from '../choice-picker-request.mjs';

const options = [
  { instanceId: 1, name: 'Pikachu', src: 'pika.png', type: 'Pokémon' },
  { instanceId: 2, name: 'Mew', src: 'mew.png', type: 'Pokémon' },
  { instanceId: 3, name: 'Eevee', src: 'eevee.png', type: 'Pokémon' },
];

test('single required pick reports the chosen instanceId', () => {
  const picks = [];
  const req = buildChoicePickerRequest({ prompt: 'Pick', options, min: 1, max: 1 }, (s) => picks.push(s));

  assert.equal(req.title, 'Pick');
  assert.equal(req.multiSelect, false);
  assert.equal(req.upTo, false);
  assert.equal(req.pickOnly, true);
  assert.deepEqual(req.candidates[1], { instanceId: 2, name: 'Mew', type: 'Pokémon', image: { src: 'mew.png' } });

  req.onPick(req.candidates[2]);
  assert.deepEqual(picks, [[3]]);
});

test('optional single pick can be declined with an empty selection', () => {
  const picks = [];
  const req = buildChoicePickerRequest({ options, min: 0, max: 1 }, (s) => picks.push(s));

  assert.equal(req.upTo, true);
  assert.equal(req.minCount, 0);
  req.onPick(undefined);
  assert.deepEqual(picks, [[]]);
});

test('multi pick clamps counts to the option list and maps every card', () => {
  const picks = [];
  const req = buildChoicePickerRequest({ options, min: 5, max: 9 }, (s) => picks.push(s));

  assert.equal(req.multiSelect, true);
  assert.equal(req.minCount, 3);
  assert.equal(req.maxCount, 3);
  req.onConfirm([req.candidates[0], req.candidates[2]]);
  assert.deepEqual(picks, [[1, 3]]);
});

test('missing or invalid counts default to one; no options means no request', () => {
  const req = buildChoicePickerRequest({ options, min: -1, max: 'x' }, () => {});
  assert.equal(req.minCount, 1);
  assert.equal(req.maxCount, 1);
  assert.equal(buildChoicePickerRequest({ options: [] }, () => {}), null);
  assert.equal(buildChoicePickerRequest(null, () => {}), null);
});

test('face-down options show the card back and no name', () => {
  const choice = { options: [{ instanceId: 7, faceDown: true }, options[0]], min: 0, max: 1 };
  const req = buildChoicePickerRequest(choice, () => {}, { cardBackSrc: 'back.png' });

  assert.deepEqual(req.candidates[0], { instanceId: 7, name: 'Face-down card', type: '', image: { src: 'back.png' } });
  assert.equal(req.candidates[1].name, 'Pikachu');
});

test('a choice carrying its whole pile gets the VALID / ALL tabs, sharing the pickable cards', () => {
  const choice = {
    prompt: 'Nest Ball',
    min: 0,
    max: 1,
    options: [{ instanceId: 20, name: 'Bulbasaur', src: 'b.png', type: 'Pokémon' }],
    zoneView: {
      zone: 'deck',
      cards: [
        { instanceId: 21, name: 'Iono', src: 'i.png', type: 'Supporter' },
        { instanceId: 20, name: 'Bulbasaur', src: 'b.png', type: 'Pokémon' },
      ],
    },
  };
  const request = buildChoicePickerRequest(choice, () => {});
  assert.deepEqual(request.allCandidates.map((c) => c.instanceId), [21, 20]);
  assert.equal(request.allCandidates[1], request.candidates[0]);
  assert.deepEqual(request.allCandidates[0].image, { src: 'i.png' });
});

test('no ALL tab without a pile, or when the pile is just the options', () => {
  const options = [{ instanceId: 20, name: 'Bulbasaur', src: 'b.png' }];
  assert.equal(buildChoicePickerRequest({ options }, () => {}).allCandidates, undefined);
  const zoneView = { zone: 'discard', cards: options };
  assert.equal(buildChoicePickerRequest({ options, zoneView }, () => {}).allCandidates, undefined);
});

test('a look-only choice (Nest Ball with no Basic in your Prizes) opens a browse view; closing it answers with no pick', () => {
  const picks = [];
  const prizes = options.map((opt) => ({ ...opt, type: 'Trainer' }));
  const req = buildChoicePickerRequest(
    { prompt: 'Nest Ball: None of your Prize cards is a match', options: prizes, min: 0, max: 0, lookOnly: true },
    (s) => picks.push(s)
  );

  assert.equal(req.mode, 'browse');
  assert.equal(req.title, 'Nest Ball: None of your Prize cards is a match');
  assert.deepEqual(req.candidates.map((card) => card.instanceId), [1, 2, 3], 'every Prize is shown');
  assert.equal(req.onPick, undefined, 'nothing can be picked');
  assert.equal(req.onConfirm, undefined);
  assert.deepEqual(picks, []);
  req.onClose();
  assert.deepEqual(picks, [[]]);
});

test('a Prize look with a Basic to take keeps the normal picker and its ALL tab', () => {
  const zoneView = {
    zone: 'prizes',
    cards: [
      { instanceId: 1, name: 'Pikachu', src: 'pika.png', type: 'Pokémon' },
      { instanceId: 8, name: 'Potion', src: 'potion.png', type: 'Trainer' },
      { instanceId: 9, name: 'Fire Energy', src: 'fire.png', type: 'Energy' },
    ],
  };
  const req = buildChoicePickerRequest({ options: [options[0]], min: 0, max: 1, zoneView }, () => {});

  assert.equal(req.mode, undefined);
  assert.equal(req.upTo, true);
  assert.deepEqual(req.allCandidates.map((card) => card.instanceId), [1, 8, 9]);
  assert.equal(req.allCandidates[0], req.candidates[0], 'a pickable card is the same object under both tabs');
});
