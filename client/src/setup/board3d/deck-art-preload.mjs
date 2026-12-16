// Every card image of both decks held in the board's texture cache for the whole game. Without
// it a card's art is fetched only when the card first shows (a draw, a flip, the opponent's play)
// and released 15 s after it leaves the board, so its face stood blank until the image came back.
import { textureUrlFor } from '../gl/card-art-hosts.mjs';

/** Loads in flight at once: the opening deal and the proxy are not flooded by a whole deck list. */
export const PRELOAD_CONCURRENCY = 4;

const TEXTURE_OPTIONS = { colorSpace: 'srgb' };

const isSrc = (src) => typeof src === 'string' && src.length > 0;

/**
 * The image URL of each deck-list row, once each: rows are `[quantity, name, type, imageURL, …]`
 * (build-deck.js) or `{ imageURL }` (the server's loadDeck accepts both). Anything else is skipped.
 * @param {unknown} deckData
 * @returns {string[]}
 */
export function deckImageSources(deckData) {
  if (!Array.isArray(deckData)) return [];
  const sources = new Set();
  for (const row of deckData) {
    const src = Array.isArray(row) ? row[3] : row?.imageURL;
    if (isSrc(src)) sources.add(src);
  }
  return [...sources];
}

/**
 * The two deck lists on this board, as determine-deckdata.js picks them: your own, and the far
 * seat's — a room opponent's in a two-player room, the solo "alt" deck otherwise (design 074 D7).
 * @param {object|null|undefined} state systemState
 * @returns {unknown[]}
 */
export function boardDeckLists(state) {
  if (!state) return [];
  const far = !state.isTwoPlayer || state.solo ? state.p1OppDeckData : state.p2OppDeckData;
  return [state.selfDeckData, far];
}

/**
 * Holds a reference in `textures` (texture-cache.mjs) to each wanted card image until it is no
 * longer wanted. `sync(deckSrcs, seenSrcs)` sets what is wanted: every deck image, plus every
 * image a view has shown since the decks last changed (a spectator's board, art no deck list names).
 * A failed image is not retried until the decks change: the card mesh retries its own art.
 * @param {{ textures: { acquire: (url: string, options: object) => Promise<unknown>,
 *                       release: (url: string, options: object) => void },
 *           urlFor?: (src: string) => string, concurrency?: number }} deps
 */
export function createDeckArtPreload({ textures, urlFor = textureUrlFor, concurrency = PRELOAD_CONCURRENCY }) {
  if (typeof textures?.acquire !== 'function' || typeof textures.release !== 'function') {
    throw new TypeError('createDeckArtPreload needs a texture cache');
  }
  const held = new Map();
  const queue = [];
  const failed = new Set();
  const seen = new Set();
  let deckKey = null;
  let inFlight = 0;
  let disposed = false;

  const start = (src) => {
    const entry = { url: urlFor(src) };
    held.set(src, entry);
    inFlight += 1;
    let loading;
    try {
      loading = Promise.resolve(textures.acquire(entry.url, TEXTURE_OPTIONS));
    } catch (error) {
      loading = Promise.reject(error);
    }
    loading
      .then(
        () => {},
        () => {
          // A failed load leaves nothing in the cache to release.
          if (held.get(src) !== entry) return;
          held.delete(src);
          failed.add(src);
        }
      )
      .finally(() => {
        inFlight -= 1;
        pump();
      });
  };

  const pump = () => {
    while (!disposed && inFlight < concurrency && queue.length > 0) start(queue.shift());
  };

  const drop = (src) => {
    const entry = held.get(src);
    if (!entry) return;
    held.delete(src);
    textures.release(entry.url, TEXTURE_OPTIONS);
  };

  function sync(deckSrcs = [], seenSrcs = []) {
    if (disposed) return;
    const decks = [...new Set([...deckSrcs].filter(isSrc))];
    const key = [...decks].sort().join('\n');
    if (key !== deckKey) {
      deckKey = key;
      seen.clear();
      failed.clear();
    }
    for (const src of seenSrcs) if (isSrc(src)) seen.add(src);
    const wanted = new Set([...decks, ...seen]);

    for (const src of [...held.keys()]) if (!wanted.has(src)) drop(src);
    for (let i = queue.length - 1; i >= 0; i -= 1) if (!wanted.has(queue[i])) queue.splice(i, 1);
    const queued = new Set(queue);
    for (const src of wanted) {
      if (!held.has(src) && !queued.has(src) && !failed.has(src)) queue.push(src);
    }
    pump();
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    queue.length = 0;
    for (const src of [...held.keys()]) drop(src);
  }

  return { sync, dispose, heldCount: () => held.size, queuedCount: () => queue.length };
}
