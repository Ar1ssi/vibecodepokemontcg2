import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gunzipSync } from 'node:zlib';
import {
  canonicalTcgdexPath,
  createTcgdexProxy,
  tcgdexProxyHandler,
  ttlForTcgdexPath,
} from '../tcgdex-proxy.mjs';

function fakeFetch(responses) {
  const calls = [];
  const impl = async (url) => {
    calls.push(url);
    const next = typeof responses === 'function' ? responses(url) : responses.shift();
    if (next instanceof Error) throw next;
    return { status: next.status, text: async () => next.body ?? '' };
  };
  return { impl, calls };
}

test('canonicalTcgdexPath allows card/set/series reads and sorts the query', () => {
  assert.equal(canonicalTcgdexPath('/v2/en/cards/xy7-97', {}), '/v2/en/cards/xy7-97');
  assert.equal(canonicalTcgdexPath('/v2/en/sets/sv03.5', {}), '/v2/en/sets/sv03.5');
  assert.equal(
    canonicalTcgdexPath('/v2/en/cards', { stage: 'Basic', name: 'Groudon EX' }),
    '/v2/en/cards?name=Groudon+EX&stage=Basic'
  );
});

test('canonicalTcgdexPath rejects other paths, languages and non-string queries', () => {
  assert.equal(canonicalTcgdexPath('/v2/en/cards/a/b', {}), null);
  assert.equal(canonicalTcgdexPath('/v2/fr/cards/xy7-97', {}), null);
  assert.equal(canonicalTcgdexPath('/v2/en/../secret', {}), null);
  assert.equal(canonicalTcgdexPath('/v2/en/cards', { name: ['a', 'b'] }), null);
  assert.equal(canonicalTcgdexPath('/v2/en/cards', { name: 'x'.repeat(400) }), null);
});

test('ttlForTcgdexPath keeps single records longer than lists', () => {
  assert.ok(ttlForTcgdexPath('/v2/en/cards/xy7-97') > ttlForTcgdexPath('/v2/en/cards?name=N'));
});

test('a cached card is fetched upstream once across many requests', async () => {
  const { impl, calls } = fakeFetch(() => ({ status: 200, body: '{"id":"xy7-97"}' }));
  const proxy = createTcgdexProxy({ fetchImpl: impl });
  const results = await Promise.all(
    Array.from({ length: 5 }, () => proxy.get('/v2/en/cards/xy7-97'))
  );
  await proxy.get('/v2/en/cards/xy7-97');
  assert.equal(calls.length, 1);
  assert.equal(calls[0], 'https://api.tcgdex.net/v2/en/cards/xy7-97');
  for (const r of results) assert.deepEqual([r.status, r.body], [200, '{"id":"xy7-97"}']);
});

test('upstream concurrency is capped', async () => {
  let active = 0;
  let peak = 0;
  const impl = async () => {
    active += 1;
    peak = Math.max(peak, active);
    await new Promise((resolve) => setTimeout(resolve, 5));
    active -= 1;
    return { status: 200, text: async () => '{}' };
  };
  const proxy = createTcgdexProxy({ fetchImpl: impl, concurrency: 3 });
  await Promise.all(Array.from({ length: 12 }, (_, i) => proxy.get(`/v2/en/cards/c-${i}`)));
  assert.equal(peak, 3);
});

test('a block (403) starts a cooldown that stops upstream calls until it ends', async () => {
  let t = 0;
  const { impl, calls } = fakeFetch([
    { status: 403, body: 'blocked' },
    { status: 200, body: '{}' },
  ]);
  const proxy = createTcgdexProxy({ fetchImpl: impl, now: () => t });
  const first = await proxy.get('/v2/en/cards/a-1');
  assert.equal(first.status, 502);
  assert.equal(first.cacheControl, 'no-store');
  assert.equal((await proxy.get('/v2/en/cards/a-2')).status, 502);
  assert.equal(calls.length, 1);
  t += 31_000;
  assert.equal((await proxy.get('/v2/en/cards/a-2')).status, 200);
  assert.equal(calls.length, 2);
});

test('an expired entry is served stale when upstream fails', async () => {
  let t = 0;
  const { impl } = fakeFetch([{ status: 200, body: '{"v":1}' }, new Error('network down')]);
  const proxy = createTcgdexProxy({ fetchImpl: impl, now: () => t });
  await proxy.get('/v2/en/cards?name=N');
  t += 7 * 60 * 60 * 1000;
  const stale = await proxy.get('/v2/en/cards?name=N');
  assert.deepEqual([stale.status, stale.body], [200, '{"v":1}']);
});

test('404s are cached briefly; network errors are not cached', async () => {
  const { impl, calls } = fakeFetch([
    { status: 404, body: '{"error":"not found"}' },
    new Error('reset'),
    { status: 200, body: '{}' },
  ]);
  const proxy = createTcgdexProxy({ fetchImpl: impl });
  assert.equal((await proxy.get('/v2/en/cards/missing')).status, 404);
  assert.equal((await proxy.get('/v2/en/cards/missing')).status, 404);
  assert.equal((await proxy.get('/v2/en/cards/flaky')).status, 502);
  assert.equal((await proxy.get('/v2/en/cards/flaky')).status, 200);
  assert.equal(calls.length, 3);
});

test('the cache is bounded (LRU)', async () => {
  const { impl } = fakeFetch(() => ({ status: 200, body: '{}' }));
  const proxy = createTcgdexProxy({ fetchImpl: impl, maxEntries: 2 });
  await proxy.get('/v2/en/cards/a');
  await proxy.get('/v2/en/cards/b');
  await proxy.get('/v2/en/cards/c');
  assert.equal(proxy.size(), 2);
});

const LARGE_BODY = JSON.stringify(
  Array.from({ length: 200 }, (_, i) => ({ id: `sv08-${i}`, name: 'Pikachu' }))
);

const fakeReq = (accepts, path = '/api/tcgdex/v2/en/cards', query = { name: 'pikachu' }) => ({
  path,
  query,
  acceptsEncodings: (encoding) => (accepts && encoding === 'gzip' ? 'gzip' : false),
});

function fakeRes() {
  return {
    headers: {},
    statusCode: 200,
    body: undefined,
    setHeader(name, value) {
      this.headers[name.toLowerCase()] = value;
    },
    type(value) {
      this.headers['content-type'] = value;
      return this;
    },
    status(code) {
      this.statusCode = code;
      return this;
    },
    send(body) {
      this.body = body;
      return this;
    },
    json(body) {
      this.body = JSON.stringify(body);
      return this;
    },
  };
}

test('a large JSON response is gzipped for a client that accepts gzip', async () => {
  const { impl } = fakeFetch(() => ({ status: 200, body: LARGE_BODY }));
  const handler = tcgdexProxyHandler(createTcgdexProxy({ fetchImpl: impl }));
  const res = fakeRes();
  await handler(fakeReq(true), res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers['content-encoding'], 'gzip');
  assert.equal(res.headers.vary, 'Accept-Encoding');
  assert.equal(res.headers['content-type'], 'application/json');
  assert.equal(gunzipSync(res.body).toString(), LARGE_BODY);
});

test('a large JSON response is sent plain to a client that does not accept gzip', async () => {
  const { impl } = fakeFetch(() => ({ status: 200, body: LARGE_BODY }));
  const handler = tcgdexProxyHandler(createTcgdexProxy({ fetchImpl: impl }));
  const res = fakeRes();
  await handler(fakeReq(false), res);
  assert.equal(res.headers['content-encoding'], undefined);
  assert.equal(res.body, LARGE_BODY);
});

test('a small JSON response is sent plain even to a client that accepts gzip', async () => {
  const { impl } = fakeFetch(() => ({ status: 200, body: '{"id":"small"}' }));
  const handler = tcgdexProxyHandler(createTcgdexProxy({ fetchImpl: impl }));
  const res = fakeRes();
  await handler(fakeReq(true), res);
  assert.equal(res.headers['content-encoding'], undefined);
  assert.equal(res.body, '{"id":"small"}');
});

test('a cached entry is compressed once and every reader gets the same buffer', async () => {
  const { impl, calls } = fakeFetch(() => ({ status: 200, body: LARGE_BODY }));
  const proxy = createTcgdexProxy({ fetchImpl: impl });
  const first = await proxy.get('/v2/en/cards?name=pikachu');
  const second = await proxy.get('/v2/en/cards?name=pikachu');
  assert.equal(calls.length, 1);
  assert.equal(await first.gzip(), await second.gzip());
});

test('404 and upstream-failure results are never gzipped', async () => {
  const { impl } = fakeFetch([{ status: 404, body: '{"error":"not found"}' }, new Error('reset')]);
  const proxy = createTcgdexProxy({ fetchImpl: impl });
  assert.equal((await proxy.get('/v2/en/cards/missing')).gzip, null);
  assert.equal((await proxy.get('/v2/en/cards/flaky')).gzip, null);
});

// Design 096: one set's full card records, built from TCGdex's GraphQL API after the set's REST record.
function setCardsFake({ setRecords = {}, pages = [] } = {}) {
  const calls = [];
  const impl = async (url, init = {}) => {
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ url, method: init.method || 'GET', variables: body?.variables, query: body?.query });
    if (!init.method) {
      const setId = url.split('/').pop();
      const record = setRecords[setId];
      return record
        ? { status: 200, text: async () => JSON.stringify(record) }
        : { status: 404, text: async () => '{"error":"not found"}' };
    }
    const next = typeof pages === 'function' ? pages(body.variables) : pages.shift();
    if (next instanceof Error) throw next;
    return { status: next.status ?? 200, text: async () => next.body ?? '' };
  };
  const posts = () => calls.filter((call) => call.method === 'POST');
  return { impl, calls, posts };
}

const gqlPage = (cards, errors) => ({ body: JSON.stringify({ data: { cards }, ...(errors ? { errors } : {}) }) });
const card = (id, setId, extra = {}) => ({ id, set: { id: setId, name: setId }, ...extra });
const setRecord = (count) => ({ id: 'sv03', cards: Array.from({ length: count }, (_, index) => ({ id: `sv03-${index}` })) });

test('set-cards keys allow one plain set id and no query', () => {
  assert.equal(canonicalTcgdexPath('/v2/en/set-cards/sv03.5', {}), '/v2/en/set-cards/sv03.5');
  assert.equal(canonicalTcgdexPath('/v2/en/set-cards/sv03', { x: '1' }), null);
  assert.equal(canonicalTcgdexPath('/v2/en/set-cards', {}), null);
  assert.equal(canonicalTcgdexPath('/v2/en/set-cards/a/b', {}), null);
  assert.equal(canonicalTcgdexPath('/v2/en/set-cards/a%20b', {}), null);
  assert.ok(ttlForTcgdexPath('/v2/en/set-cards/sv03') < ttlForTcgdexPath('/v2/en/cards/xy7-97'));
});

test('set-cards reads the set record, then pages GraphQL, keeps only the set, drops nulls, and caches', async () => {
  const fullPage = Array.from({ length: 250 }, (_, index) => card(`sv03-${index}`, 'sv03', { effect: null }));
  const { impl, calls } = setCardsFake({
    setRecords: { sv03: setRecord(251) },
    pages: [
      gqlPage(fullPage),
      gqlPage([card('sv03-250', 'sv03', { hp: 330, attacks: [{ name: 'Burning Darkness', effect: null }] }), card('xsv03-1', 'xsv03')]),
    ],
  });
  const proxy = createTcgdexProxy({ fetchImpl: impl });
  const answer = await proxy.get('/v2/en/set-cards/sv03');
  assert.equal(answer.status, 200);
  const cards = JSON.parse(answer.body);
  assert.equal(cards.length, 251);
  assert.equal(cards.some((entry) => entry.id === 'xsv03-1'), false);
  assert.equal('effect' in cards[0], false);
  assert.deepEqual(cards[250].attacks, [{ name: 'Burning Darkness' }]);
  assert.deepEqual(calls.map((call) => [call.url, call.method, call.variables]), [
    ['https://api.tcgdex.net/v2/en/sets/sv03', 'GET', undefined],
    ['https://api.tcgdex.net/v2/graphql', 'POST', { id: 'sv03-', page: 1 }],
    ['https://api.tcgdex.net/v2/graphql', 'POST', { id: 'sv03-', page: 2 }],
  ]);
  assert.match(calls[1].query, /attacks \{ name effect \}/);
  await proxy.get('/v2/en/set-cards/sv03');
  assert.equal(calls.length, 3);
});

test('an unknown set id is a 404 with no GraphQL call; paging stops once the set is complete', async () => {
  // Review finding: "set-cards/1" matched every id containing "1-" and paged 11 times.
  const unknown = setCardsFake({ pages: () => assert.fail('no GraphQL for an unknown set') });
  const proxy = createTcgdexProxy({ fetchImpl: unknown.impl });
  assert.equal((await proxy.get('/v2/en/set-cards/1')).status, 404);
  assert.equal((await proxy.get('/v2/en/set-cards/1')).status, 404);
  assert.equal(unknown.calls.length, 1);

  const full = Array.from({ length: 250 }, (_, index) => card(`sv03-${index}`, 'sv03'));
  const exact = setCardsFake({ setRecords: { sv03: setRecord(250) }, pages: [gqlPage(full)] });
  const answer = await createTcgdexProxy({ fetchImpl: exact.impl }).get('/v2/en/set-cards/sv03');
  assert.equal(JSON.parse(answer.body).length, 250);
  assert.equal(exact.posts().length, 1);

  const empty = setCardsFake({ setRecords: { sv03: setRecord(0) }, pages: () => assert.fail('nothing to page') });
  assert.equal((await createTcgdexProxy({ fetchImpl: empty.impl }).get('/v2/en/set-cards/sv03')).body, '[]');
});

test('a page with GraphQL errors keeps its other cards and paging goes on', async () => {
  // TCGdex ecard1-112's attack has no name: GraphQL reports it in `errors` beside the data.
  const page1 = Array.from({ length: 250 }, (_, index) => card(`sv03-${index}`, 'sv03'));
  page1[112] = null;
  const errors = [{ message: 'Cannot return null for non-nullable field Attack.name.', path: ['cards', 112, 'attacks', 0, 'name'] }];
  const { impl, posts } = setCardsFake({
    setRecords: { sv03: setRecord(252) },
    pages: [gqlPage(page1, errors), gqlPage([card('sv03-250', 'sv03'), card('sv03-251', 'sv03')])],
  });
  const answer = await createTcgdexProxy({ fetchImpl: impl }).get('/v2/en/set-cards/sv03');
  const ids = JSON.parse(answer.body).map((entry) => entry.id);
  assert.equal(answer.status, 200);
  assert.equal(ids.length, 251);
  assert.equal(ids.includes('sv03-112'), false);
  assert.ok(ids.includes('sv03-251'));
  assert.equal(posts().length, 2);
});

test('a failed list answers 502 and is not asked for again for two minutes', async () => {
  for (const failure of [
    { body: JSON.stringify({ errors: [{ message: 'boom' }], data: null }) },
    { body: 'not json' },
    { status: 500, body: '' },
    new Error('socket hang up'),
  ]) {
    let clock = 0;
    const { impl, posts } = setCardsFake({
      setRecords: { sv03: setRecord(1) },
      pages: [failure, gqlPage([card('sv03-0', 'sv03')])],
    });
    const proxy = createTcgdexProxy({ fetchImpl: impl, now: () => clock });
    assert.equal((await proxy.get('/v2/en/set-cards/sv03')).status, 502);
    assert.equal((await proxy.get('/v2/en/set-cards/sv03')).status, 502);
    assert.equal(posts().length, 1);
    clock = 2 * 60 * 1000 + 1;
    const retry = await proxy.get('/v2/en/set-cards/sv03');
    assert.equal(retry.status, 200);
    assert.equal(posts().length, 2);
  }
});

test('a block on a GraphQL page starts the cooldown', async () => {
  const { impl, calls } = setCardsFake({ setRecords: { sv03: setRecord(1) }, pages: [{ status: 429 }] });
  const proxy = createTcgdexProxy({ fetchImpl: impl, now: () => 0 });
  assert.equal((await proxy.get('/v2/en/set-cards/sv03')).status, 502);
  assert.equal((await proxy.get('/v2/en/cards/xy7-97')).status, 502);
  assert.equal(calls.length, 2);
});
