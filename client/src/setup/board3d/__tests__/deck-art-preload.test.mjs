import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { boardDeckLists, createDeckArtPreload, deckImageSources } from '../deck-art-preload.mjs';

/** A texture cache whose loads settle when the test says, recording every acquire and release. */
const fakeTextures = () => {
  const calls = { acquired: [], released: [] };
  const pending = new Map();
  return {
    calls,
    pending,
    acquire: (url, options) => {
      assert.deepEqual(options, { colorSpace: 'srgb' }, 'card meshes key their art as srgb');
      calls.acquired.push(url);
      return new Promise((resolve, reject) => pending.set(url, { resolve, reject }));
    },
    release: (url) => calls.released.push(url),
    settle: (url, ok = true) => {
      const load = pending.get(url);
      pending.delete(url);
      if (ok) load.resolve({});
      else load.reject(new Error('404'));
    },
  };
};

const flush = () => new Promise((resolve) => setImmediate(resolve));
const identity = (src) => src;

describe('deckImageSources', () => {
  it('reads the image column of array rows and imageURL of object rows, once each', () => {
    const rows = [
      ['4', 'Pikachu', 'Pokémon', 'https://a/pika.png', '25', 'sv1', 'sv1-25'],
      ['2', 'Pikachu', 'Pokémon', 'https://a/pika.png', '25', 'sv1', 'sv1-25'],
      { quantity: 1, name: 'Boss', imageURL: 'https://a/boss.png' },
      ['1', 'No art', 'Trainer', ''],
      null,
      'junk',
    ];
    assert.deepEqual(deckImageSources(rows), ['https://a/pika.png', 'https://a/boss.png']);
  });

  it('no deck loaded yet ("" in systemState) is no images', () => {
    assert.deepEqual(deckImageSources(''), []);
    assert.deepEqual(deckImageSources(undefined), []);
  });
});

describe('boardDeckLists', () => {
  const state = { selfDeckData: 'mine', p1OppDeckData: 'alt', p2OppDeckData: 'rival' };

  it('a two-player room pairs your deck with the room opponent', () => {
    assert.deepEqual(boardDeckLists({ ...state, isTwoPlayer: true }), ['mine', 'rival']);
  });

  it('one-player mode and a solo room pair it with the alt deck', () => {
    assert.deepEqual(boardDeckLists({ ...state, isTwoPlayer: false }), ['mine', 'alt']);
    assert.deepEqual(boardDeckLists({ ...state, isTwoPlayer: true, solo: true }), ['mine', 'alt']);
  });

  it('no state is no decks', () => assert.deepEqual(boardDeckLists(null), []));
});

describe('createDeckArtPreload', () => {
  it('loads every deck image through the texture URL, a few at a time, and keeps each held', async () => {
    const textures = fakeTextures();
    const preload = createDeckArtPreload({ textures, urlFor: (src) => `proxy:${src}`, concurrency: 2 });
    preload.sync(['a', 'b', 'c', 'a', '', null]);
    assert.deepEqual(textures.calls.acquired, ['proxy:a', 'proxy:b'], 'two in flight, duplicates and blanks skipped');
    assert.equal(preload.queuedCount(), 1);

    textures.settle('proxy:a');
    await flush();
    assert.deepEqual(textures.calls.acquired, ['proxy:a', 'proxy:b', 'proxy:c']);

    textures.settle('proxy:b');
    textures.settle('proxy:c');
    await flush();
    assert.equal(preload.heldCount(), 3);
    assert.deepEqual(textures.calls.released, [], 'loaded art stays held for the game');

    preload.sync(['a', 'b', 'c']);
    assert.equal(textures.calls.acquired.length, 3, 'a repeated view loads nothing again');
  });

  it('art a view showed stays held after it leaves the view, until the decks change', async () => {
    const textures = fakeTextures();
    const preload = createDeckArtPreload({ textures, urlFor: identity });
    preload.sync(['deck'], ['shown']);
    textures.settle('deck');
    textures.settle('shown');
    await flush();

    preload.sync(['deck'], []);
    assert.deepEqual(textures.calls.released, [], 'the seen card keeps its texture');

    preload.sync(['new-deck'], []);
    assert.deepEqual(textures.calls.released.sort(), ['deck', 'shown'], 'a new deck lets the old game go');
    assert.deepEqual(textures.calls.acquired.at(-1), 'new-deck');
  });

  it('an image no longer wanted is dropped from the queue, or released if it was taken', async () => {
    const textures = fakeTextures();
    const preload = createDeckArtPreload({ textures, urlFor: identity, concurrency: 1 });
    preload.sync(['a', 'b']);
    preload.sync(['c']);
    assert.deepEqual(textures.calls.released, ['a'], 'the in-flight load is released at once');
    textures.settle('a');
    await flush();
    assert.deepEqual(textures.calls.acquired, ['a', 'c'], 'b never loads');
  });

  it('a failed image is not retried until the decks change', async () => {
    const textures = fakeTextures();
    const preload = createDeckArtPreload({ textures, urlFor: identity });
    preload.sync(['broken']);
    textures.settle('broken', false);
    await flush();
    assert.equal(preload.heldCount(), 0);
    assert.deepEqual(textures.calls.released, [], 'a failed load holds nothing to release');

    preload.sync(['broken']);
    assert.deepEqual(textures.calls.acquired, ['broken']);

    preload.sync(['broken', 'other']);
    assert.deepEqual(textures.calls.acquired, ['broken', 'broken', 'other'], 'new decks: tried again, in deck order');
  });

  it('an acquire that throws counts as a failed load and the queue goes on', async () => {
    const textures = fakeTextures();
    const acquire = textures.acquire;
    textures.acquire = (url, options) => {
      if (url === 'bad') throw new TypeError('bad url');
      return acquire(url, options);
    };
    const preload = createDeckArtPreload({ textures, urlFor: identity, concurrency: 1 });
    preload.sync(['bad', 'good']);
    await flush();
    assert.deepEqual(textures.calls.acquired, ['good']);
  });

  it('dispose releases everything held and loads nothing more', async () => {
    const textures = fakeTextures();
    const preload = createDeckArtPreload({ textures, urlFor: identity, concurrency: 1 });
    preload.sync(['a', 'b']);
    preload.dispose();
    assert.deepEqual(textures.calls.released, ['a']);
    textures.settle('a');
    await flush();
    preload.sync(['c']);
    assert.deepEqual(textures.calls.acquired, ['a']);
  });

  it('needs a texture cache', () => {
    assert.throws(() => createDeckArtPreload({ textures: null }), TypeError);
  });
});
