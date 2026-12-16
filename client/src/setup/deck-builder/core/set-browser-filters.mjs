/**
 * The TCG Live filter drawer applied to the Browse Sets tab (designs 050, 096).
 *
 * A set listing only knows each card's id, name, number, image and class, so
 * most filters need the card's full record. Each set's full records come in one
 * request (the proxy's `set-cards` resource, built from TCGdex GraphQL), so a
 * pass covers every set of the tab and applyCardFilters, the truth, runs over
 * them locally. A card no bulk list holds (a synthetic tab set's, a failed
 * list's) is fetched on its own, under BROWSE_DETAIL_LIMIT.
 *
 * Pure: the fetches are injected.
 */

import { applyCardFilters, createEmptyFilters, hasActiveFilters } from './card-filters.mjs';
import { isReverseHoloId, tcgdexLookupId } from '../../../../../shared/tcgdex/tcgdex-url.mjs';

/**
 * Most single TCGdex card records one filter pass fetches (the fallback path), so
 * a pass never bursts TCGdex (D164). Sets that `uncappedSet` names are served by
 * this app's own server (custom sets), so their records do not count.
 */
export const BROWSE_DETAIL_LIMIT = 300;
const DETAIL_CONCURRENCY = 8;
// Sets whose bulk lists load at once; the proxy itself allows 4 upstream requests.
const SET_CONCURRENCY = 4;
// A synthetic tab set bulk-loads a source set it draws at least this many cards from;
// fewer (a few Energy from an old set) cost less as single records.
const SOURCE_SET_BULK_MIN = 10;

// The groups a set listing card can answer by itself. "In current deck"
// depends on the deck, which changes without refiltering, so the browser
// applies it at render time instead of here.
const LISTING_GROUPS = ['supertypes', 'sets'];

const withoutInDeck = (filters) => ({ ...createEmptyFilters(), ...filters, inDeck: false });

/** True when some active filter needs the full card record, not the listing. */
export function filtersNeedCardDetails(filters = {}) {
  const rest = withoutInDeck(filters);
  for (const group of LISTING_GROUPS) rest[group] = [];
  return hasActiveFilters(rest);
}

// Here a picked Expansion is one of the tab's sets, and some of those are
// synthetic (the Energy tab, Black Bolt / White Flare) with cards from other
// set ids. So picked sets choose which sets are scanned; a card's own set.id
// is never compared with them.
function pickedTabSets(filters, setIds) {
  const picked = Array.isArray(filters?.sets) ? filters.sets : [];
  return picked.length ? setIds.filter((setId) => picked.includes(setId)) : [...setIds];
}

/** The sets one filter pass covers: every set of the tab, narrowed to the picked Expansions. */
export function scopeFilterSets({ filters = {}, setIds = [] } = {}) {
  return pickedTabSets(filters, setIds);
}

// Synthetic tab sets (`__...__` ids) have no TCGdex set of their own to list: their
// cards are resolved from the records the tab's other sets loaded, plus the source
// sets they draw many cards from.
const isSyntheticSet = (setId) => String(setId).startsWith('__');

async function mapWithLimit(items, limit, task) {
  const results = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      results[index] = await task(items[index]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

// The record a listing card stands for: its own, or for a `-reverse` copy its base
// print's under the copy's id, as card-search.mjs fetchCardDetail answers it.
function recordForListingCard(card, recordsById) {
  const record = recordsById.get(tcgdexLookupId(card.id));
  if (!record) return null;
  return isReverseHoloId(card.id) ? { ...record, id: card.id, rarity: 'Reverse Holo' } : record;
}

/**
 * Finds the cards of `setIds` that pass `filters` (except "In current deck").
 * Picked Expansions narrow `setIds` (see pickedTabSets); unpicked sets get no entry.
 *
 * @param {object} options
 * @param {string[]} options.setIds
 * @param {object} options.filters - card-filters.mjs state
 * @param {(setId: string) => Promise<object[]>} options.loadSetCards - listing cards
 * @param {(setId: string) => Promise<object[]>} options.loadSetRecords - a set's normalized records
 * @param {(cardId: string) => Promise<object>} options.fetchDetail - one normalized record
 * @param {number} [options.detailLimit]
 * @param {(setId: string) => boolean} [options.uncappedSet] - sets whose single records the cap skips
 * @param {(progress: {done: number, total: number}) => void} [options.onProgress] - after each set
 * @param {() => boolean} [options.isStale] - true once a newer pass makes this one moot
 * @returns {Promise<{matches: Map<string, Set<string>>, candidateCount: number,
 *   checkedCount: number, truncated: boolean, uncheckedCount: number, failedSets: string[],
 *   stale: boolean}>} `uncheckedCount` = listed cards no record was found for (past the cap,
 *   or their request failed); `failedSets` = sets whose listing did not load. Neither is silent.
 */
export async function findSetFilterMatches({
  setIds = [],
  filters = {},
  loadSetCards,
  loadSetRecords,
  fetchDetail,
  detailLimit = BROWSE_DETAIL_LIMIT,
  uncappedSet = () => false,
  onProgress = () => {},
  isStale = () => false,
}) {
  const scanned = pickedTabSets(filters, setIds);
  const active = { ...withoutInDeck(filters), sets: [] };
  const matches = new Map();
  const staleResult = () => ({
    matches,
    candidateCount: 0,
    checkedCount: 0,
    truncated: false,
    uncheckedCount: 0,
    failedSets: [],
    stale: true,
  });

  if (!filtersNeedCardDetails(active)) {
    const lists = await Promise.all(scanned.map((setId) => loadSetCards(setId)));
    let count = 0;
    scanned.forEach((setId, index) => {
      const kept = applyCardFilters(lists[index] || [], active).map((card) => card.id);
      count += kept.length;
      matches.set(setId, new Set(kept));
    });
    return {
      matches,
      candidateCount: count,
      checkedCount: count,
      truncated: false,
      uncheckedCount: 0,
      failedSets: [],
      stale: false,
    };
  }

  let candidateCount = 0;
  let checkedCount = 0;
  let done = 0;
  const fallback = [];
  const failedSets = [];
  // Every record this pass loaded: a synthetic set's cards are other sets' cards,
  // so those sets go first and the synthetic ones resolve from what they loaded.
  const recordsById = new Map();
  const scanSet = async (setId) => {
    if (isStale()) return;
    let listing;
    try {
      listing = (await loadSetCards(setId)) || [];
    } catch {
      failedSets.push(setId);
      listing = [];
    }
    const loadInto = async (recordSetId) => {
      const records = (await loadSetRecords(recordSetId).catch(() => [])) || [];
      for (const record of records) if (record?.id) recordsById.set(record.id, record);
    };
    if (!isSyntheticSet(setId)) {
      await loadInto(setId);
    } else {
      // Source sets this synthetic set draws many cards from and no tab set has loaded.
      const unresolvedBySource = new Map();
      for (const card of listing) {
        const source = card?.set?.id;
        if (!card?.id || !source || isSyntheticSet(source) || recordForListingCard(card, recordsById)) continue;
        unresolvedBySource.set(source, (unresolvedBySource.get(source) || 0) + 1);
      }
      const sources = [...unresolvedBySource]
        .filter(([, count]) => count >= SOURCE_SET_BULK_MIN)
        .map(([source]) => source);
      await mapWithLimit(sources, SET_CONCURRENCY, loadInto);
    }

    const resolved = [];
    for (const card of listing) {
      if (!card?.id) continue;
      const record = recordForListingCard(card, recordsById);
      if (record) resolved.push(record);
      else fallback.push({ setId, cardId: card.id });
    }
    candidateCount += listing.length;
    checkedCount += resolved.length;
    matches.set(setId, new Set(applyCardFilters(resolved, active).map((card) => card.id)));
    done += 1;
    if (!isStale()) onProgress({ done, total: scanned.length });
  };
  await mapWithLimit(scanned.filter((setId) => !isSyntheticSet(setId)), SET_CONCURRENCY, scanSet);
  await mapWithLimit(scanned.filter(isSyntheticSet), 1, scanSet);
  if (isStale()) return staleResult();

  // Cards no bulk list held: one request each, the TCGdex share capped.
  const local = fallback.filter(({ setId }) => uncappedSet(setId));
  const remote = fallback.filter(({ setId }) => !uncappedSet(setId));
  const toFetch = [...local, ...remote.slice(0, detailLimit)];
  const details = await mapWithLimit(toFetch, DETAIL_CONCURRENCY, async ({ cardId }) => {
    if (isStale()) return null;
    try {
      return await fetchDetail(cardId);
    } catch {
      return null;
    }
  });
  if (isStale()) return staleResult();

  let fetched = 0;
  toFetch.forEach(({ setId, cardId }, index) => {
    const detail = details[index];
    if (!detail) return;
    fetched += 1;
    if (applyCardFilters([detail], active).length) matches.get(setId)?.add(cardId);
  });
  checkedCount += fetched;

  return {
    matches,
    candidateCount,
    checkedCount,
    truncated: fallback.length > toFetch.length,
    uncheckedCount: fallback.length - fetched,
    failedSets,
    stale: false,
  };
}
