# 096: Browse Sets filters every set of a tab from one record list per set
Status: shipped
Date: 2026-12-14 · Session: claude/vigilant-babbage-m68esw

## Problem
Browse Sets filters that need a card's full record (card text, Has Ability, HP, Stage, …) fetch one
`/cards/<id>` record per card, capped at 300 per pass (D164: bursts get TCGdex to block us). So
those filters only cover the opened set unless TCGdex can narrow them, and a big set is cut short.
The user asked for the filters to cover every set in a tab, and for filtering to be faster.

## Constraints
- D164: the browser reads TCGdex only through the same-origin `/api/tcgdex` proxy (server/tcgdex-proxy.mjs),
  whose LRU cache, upstream limiter (4) and 30 s block cooldown keep upstream traffic capped.
- Custom sets (D223/D227) are answered by `withCustomSets` from the server's store and change live;
  the client must never serve a stale custom record (tcgdex-cache revision gate, CUSTOM_TTL_MS 0).
- `applyCardFilters` over a normalized record (card-search.mjs `normalizeTcgdexCard`) stays the truth.
- Set listings carry synthetic ids: `<id>-reverse` Reverse Holo copies (tcgdex-url.mjs `tcgdexLookupId`),
  and synthetic `__…__` tab sets (Energy, Black Bolt / White Flare) whose cards come from other sets.

## Current state
- server/tcgdex-proxy.mjs — REST GET proxy; `canonicalTcgdexPath` allows `/v2/en/(cards|sets|series)(/<id>)?`.
- server/custom-sets.mjs — `withCustomSets(proxy, store)` answers custom `/cards/<id>`, `/sets/<id>`, merges lists.
- client/src/setup/deck-builder/core/set-browser-filters.mjs — `scopeFilterSets` (open set only for
  detail-only filters), `findSetFilterMatches` (TCGdex summaries narrow, then per-card `fetchDetail`, cap 300).
- sidebox/native-deck-builder-set-browser.js — `refreshFilterMatches` runs a pass; `scopeFollowsOpenSet`
  reruns it when the open set changes; `getCardsForSet` caches listings per set.
- card-filters.mjs — `matchesCardText` folds every entry's text on every pass.

## Options
1. How to get a set's full records in bulk.
   A. TCGdex GraphQL `cards(filters:{id:"<set>-"}, pagination)` with every field the filters read — one
      request per set (measured: sv03, 230 cards, 0.26 s, 64 KB). B. Keep per-card REST and raise
      concurrency — thousands of requests per tab, exactly what D164 forbids. C. Ship a pre-baked
      per-set JSON in the repo — stale on every new set, big repo churn. **Pick A.**
2. Where the bulk endpoint lives.
   A. A virtual resource `set-cards/<setId>` inside the existing proxy: reuses cache, limiter, cooldown,
      gzip, `withCustomSets`, the client's `tcgdexApiUrl`/`fetchJson`/IndexedDB cache. B. A separate
      Express route with its own cache — duplicates all of that. **Pick A.**
3. Scope of a pass. A. Every set of the active pill (picked Expansions narrow it), always.
   B. Keep the open-set rule for big pills — the user asked for every set. **Pick A**; progress is shown.
4. Cards a bulk list lacks (synthetic tab sets, a listing card missing from the list, a failed list).
   A. Fall back to per-card `fetchDetail`, under the old 300 cap (custom sets uncapped, a95a36b9).
   B. Drop them silently. **Pick A** — no card silently skipped; the cap is reported.

## Design
- **Server** `/v2/en/set-cards/<setId>` (canonical key; no query allowed). `ALLOWED_PATH`/`KEY_PATH` gain
  `set-cards`; `parseTcgdexKey` resource `'set-cards'`. `fetchUpstream(key)` for that resource POSTs
  `${TCGDEX_UPSTREAM}/v2/graphql` (`SET_CARDS_QUERY`, variables `{ id: "<setId>-", page }`, 250 per page,
  pages until a short page, at most 20), keeps cards whose `set.id === setId`, drops null fields, and
  answers `{ status: 200, body: JSON array }`. A GraphQL `errors` answer or non-200 → status 502 (counted
  as a failure; no cooldown unless 403/429/503). TTL: `LIST_TTL_MS` (new cards land in new sets).
- **Custom** `withCustomSets`: `set-cards/<customSetId>` → `json(200, store.setCards(id))`, where
  `setCards(setId)` = that set's cards as `cardRecordOf` full records (`[]` for an unknown set).
- **Client** card-search.mjs `fetchSetCardRecords(setId) → Promise<object[]>`: `fetchJson(tcgdexApiUrl(
  `/set-cards/${encodeURIComponent(setId)}`))`, each through `normalizeTcgdexCard`; a non-array answer → [].
  tcgdex-cache.mjs `CUSTOM_RECORD_PATH` also matches `set-cards/custom…` (always fresh).
- **Pass** set-browser-filters.mjs `findSetFilterMatches({ setIds, filters, loadSetCards, loadSetRecords,
  fetchDetail, detailLimit = 300, uncappedSet, onProgress, isStale })`:
  listing-only filters → unchanged. Otherwise, per scanned set (4 at a time): listing = `loadSetCards`;
  records = synthetic `__` set ? none : `loadSetRecords` (a throw → none); each listing card resolves to
  `records[tcgdexLookupId(id)]` (a `-reverse` copy → `{ ...record, id, rarity: 'Reverse Holo' }`, as
  `fetchCardDetail` does) or joins the fallback list. Fallback cards go through `fetchDetail` under the cap
  (uncapped sets exempt). `onProgress({ done, total })` after each set; `isStale()` true → stop early,
  answer `{ stale: true }`. Returns `{ matches, candidateCount, checkedCount, truncated, stale }`.
  `scopeFilterSets({ filters, setIds })` = picked tab sets, always; `filtersCoverEverySet` is deleted.
- **DOM** set-browser: `recordsBySet`/`pendingRecords` caches like `cardsBySet` (custom ones dropped on a
  custom-set change, all on `refresh`); passes report "Filtering… N of M set(s)"; `scopeFollowsOpenSet` and
  the "Open a set to apply these filters" message are deleted.
- **Speed** card-filters.mjs caches each record's folded entry texts in a `WeakMap` (records are reused
  across passes), so retyping re-folds nothing.

## Edge cases & failure modes
| # | Case | Expected behavior | Covered by |
|---|---|---|---|
| 1 | empty set / no listing cards | set gets an empty match set, pass continues | [x] covered: a set with no cards gets an empty match set and the pass goes on |
| 2 | set-cards path with a query string or bad id | 400 path_not_allowed | [x] covered: set-cards keys allow one plain set id and no query |
| 3 | set over 250 cards (pages) / id prefix matching another set | all pages joined; foreign `set.id` dropped | [x] covered: set-cards pages through GraphQL, keeps only the set, drops nulls, and caches; live: 6 dotted/dashed ids match REST counts |
| 4 | user types again mid-pass | older pass stops at the next set (`isStale`), its result ignored | [x] covered: a newer pass makes an older one stop and report itself stale |
| 5 | GraphQL down / errors / blocked | 502 (stale copy if cached); client falls back per card, capped, truncation reported | [x] covered: a GraphQL error, a bad body or a failed page answers 502 and is not cached; a failed bulk list falls back to one request per card, and the cap is reported |
| 6 | one set's list fails midway | that set's cards fall back per card; other sets unaffected | [x] covered: a failed bulk list falls back to one request per card… |
| 7 | Reverse Holo `-reverse` listing ids | matched from the base record, rarity "Reverse Holo" | [x] covered: a Reverse Holo copy matches from its base print, with no request of its own |
| 8 | synthetic `__…__` tab sets | resolved from loaded records, source sets of 10+ cards bulk-loaded, the rest per card (see Deviations) | [x] covered: a synthetic tab set has no bulk list…; resolves its cards from the records the tab's other sets loaded; bulk-loads a source set it draws 10+ cards from |
| 9 | custom set (live store) | answered from the store, never upstream; fresh after a set change | [x] covered: a custom set's full card list comes from the store…; custom records are always read from the server; set-browser `recordsGeneration` (live: Froakie shown) |
| 10 | listing card missing from the bulk list | fetched per card (fallback) | [x] covered: a listing card missing from its bulk list is fetched on its own |

## Test plan
Unit: server/__tests__/tcgdex-proxy.test.mjs (paths, GraphQL paging/filter/errors with a fake fetch),
custom-sets.test.mjs (`set-cards` for a custom set), set-browser-filters.test.mjs (rows 1, 3–8, 10),
card-search.test.mjs (`fetchSetCardRecords` shape is the normalize path). Manual/e2e: Browse Sets,
Standard pill, "draw a card" with no set open → matches across sets; Custom pill finds Froakie.

## Migration / rollout
n/a: no stored data changes. Revert = revert the commits; the old per-card path is the fallback anyway.

## Work plan
| Slice | Files | Signatures & data shapes | Test cases | Rulings | Green when |
|---|---|---|---|---|---|
| 1 | server/tcgdex-proxy.mjs, server/custom-sets.mjs, their tests | `set-cards` key; `store.setCards(setId) → object[]` | `/v2/en/set-cards/sv03` → POST graphql pages 1..2 joined, foreign set dropped, nulls dropped; errors → 502; `?x=1` → null key; custom → store cards | n/a | node --test both files |
| 2 | card-search.mjs, tcgdex-cache.mjs, card-filters.mjs | `fetchSetCardRecords(setId)`; folded-text WeakMap | normalize path; custom regex; text match unchanged | corpus rows in tests | node --test card-search, card-filters |
| 3 | set-browser-filters.mjs + test | `findSetFilterMatches` as Design; `scopeFilterSets({filters,setIds})` | rows 1,3–8,10 | Froakie customhb-080 | node --test set-browser-filters |
| 4 | native-deck-builder-set-browser.js | records cache, progress, stale | live check | n/a | Playwright run on localhost |

## Deviations (Builder appends here during build)
- Synthetic tab sets (row 8): per-card for all of them sent the Energy tab's 37 cards one by one and left
  the Other tab's "1 + 2 dex" set (874 cards, four source sets) at the 300 cap. They now run after the
  tab's real sets, resolve from every record the pass loaded, and bulk-load any source set they draw
  ≥10 cards from (`SOURCE_SET_BULK_MIN`); the rest stay per card. Live: Standard 37 → 14 single
  requests; Other tab checked in full in 1.5 s.
- Review (independent agent) fixes: a GraphQL page with `errors` beside its data keeps its other
  cards (ecard1/neo4/ex13 each have one card TCGdex cannot answer: it falls back per card); the set's
  REST record is read first, so an unknown id is a 404 with no GraphQL call and paging stops at the
  set's card count; each page is its own limiter task; a failed list is not asked for again for
  2 min (`FAILED_SET_CARDS_TTL_MS`); a failed listing or unchecked card is reported (`failedSets`,
  `uncheckedCount`), never dropped in silence.
- Verified live (Playwright, localhost): Standard pill, no set open, "draw a card" → 242 cards in 18 sets,
  1.9 s cold, 0.1 s once records are held; Generation 8, 20 sets, 1.1 s cold; Custom pill shows Froakie.
