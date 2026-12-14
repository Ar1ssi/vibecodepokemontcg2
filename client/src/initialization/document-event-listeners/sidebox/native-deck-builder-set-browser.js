import { shownPokemonForm } from '../../../../../shared/engine/rules/pokemon-forms.mjs';
import {
  createTapGesture,
  isPhoneLayout,
  previewTile,
} from '../../../setup/deck-builder/core/card-tap-gesture.mjs';
import {
      fetchLegalStandardSets,
      fetchGenerationSets,
      fetchHomebrewSets,
      fetchFormatSets,
      FORMAT_PILLS,
      FORMAT_PILL_IDS,
      fetchCustomSets,
      forgetCustomSetRecords,
      CUSTOM_CATEGORY,
      HOMEBREW_SETS_CATEGORY,
      fetchSetCards,
      filterCardsByName,
      filterCardsBySupertype,
      sortCardsWithinGroup,
      sortCustomSetCards,
      GENERATIONS,
      OTHER_151_SET_ID,
      BLACK_BOLT_WHITE_FLARE_SET_ID,
      GEN_1_2_SET_ID,
    } from '../../../setup/deck-builder/core/set-browser.mjs';
    import {
      CARD_TEXT_MAX_LENGTH,
      hasActiveFilters,
      setCardText,
    } from '../../../setup/deck-builder/core/card-filters.mjs';
    import {
      fetchCardDetail,
      fetchSetCardRecords,
    } from '../../../setup/deck-builder/core/card-search.mjs';
    import {
      findSetFilterMatches,
      scopeFilterSets,
    } from '../../../setup/deck-builder/core/set-browser-filters.mjs';
    import { ownedBadgeHtml } from './native-deck-builder-renderers.js';
    import { isCustomSetId, onCustomSetsChanged } from '../../../../../shared/tcgdex/custom-sets.mjs';
import { escapeHtml } from './native-deck-builder-shared-logic.js';

    const KEEP_FETCH_ORDER_SET_IDS = new Set([OTHER_151_SET_ID, BLACK_BOLT_WHITE_FLARE_SET_ID, GEN_1_2_SET_ID]);

    const GENERATION_CATEGORY_PREFIX = 'gen';
    const generationCategoryId = (gen) => `${GENERATION_CATEGORY_PREFIX}${gen}`;

    /**
     * "Browse Sets" panel for the native deck builder. Pills switch between the
     * current Standard-legal sets, an "other" bucket, a "homebrew" pill (every
     * Black & White and XY set), and one pill per Pokémon
     * generation (9 down to 1) that loads every set from that TCG era via
     * TCGdex's series grouping. Cards are fetched lazily the first time a set is
     * expanded, then cached. Clicking a card adds it to the currently edited deck.
     *
     * @param {object} options
     * @param {HTMLElement} options.panelEl - container for this panel
     * @param {function} options.onAddCard - called with the clicked card
     * @param {function} options.onPreviewCard - called with the card image url
     * @param {function} [options.getQuantities] - card id -> copies in the deck
     * @param {function} [options.getOwned] - card id -> copies the ETB collection holds (design 057)
     * @returns {object|null} controller, or null when the panel is missing
     */
    export const initializeNativeDeckBuilderSetBrowser = ({
      panelEl,
      onAddCard,
      onPreviewCard,
      getQuantities,
      getOwned,
    }) => {
      if (!panelEl) return null;

      // ── internal state ──────────────────────────────────────────────────
      // categoryState: categoryId -> { sets: Card[], loaded: bool, loading: bool }
      // 'standard' and 'other' both read from the one fetchLegalStandardSets()
      // payload (split client-side by category, as before); each 'gen<N>' entry
      // is its own independent fetch/cache.
      const categoryState = new Map();
      const getOrCreateState = (categoryId) => {
        if (!categoryState.has(categoryId)) {
          categoryState.set(categoryId, { sets: [], loaded: false, loading: false });
        }
        return categoryState.get(categoryId);
      };

      let filterTerm = '';
      // Driven externally by the deck builder's Pokémon/Trainers/Energy
      // summary-bar buttons (setSupertypeFilter) — null/'pokemon'/'trainer'/'energy'.
      let supertypeFilter = null;
      let expandedSetId = null;
      let activeCategory = 'standard';
      let customSetSort = 'set';
      const cardsBySet = new Map(); // setId -> Card[] (loaded lazily)
      const pendingBySet = new Map(); // setId -> Promise<Card[]>
      // setId -> its full normalized records (design 096), for filter passes; kept so
      // every later pass, each keystroke in the text bar included, runs without a request.
      const recordsBySet = new Map();
      const pendingRecordsBySet = new Map(); // setId -> Promise<object[]>
      // A load begun before a refresh (every set) or a custom-set change (custom sets) keeps nothing.
      let recordsGeneration = 0;
      let customRecordsGeneration = 0;
      // The deck builder's shared TCG Live filters (design 050). filterMatches
      // is null while no filter is active; otherwise setId -> Set of card ids
      // that pass (a set without an entry was not scanned and shows nothing).
      let cardFilters = null;
      // The card-text bar under the name filter: attack, Ability, Trainer and
      // Energy text. Folded into the drawer's filters for each pass, so it
      // needs full records and covers what they cover (see scopeFilterSets).
      let cardText = '';
      const activeFilters = () => setCardText(cardFilters || {}, cardText);
      let filterMatches = null;
      let filterPassId = 0;

      // ── DOM scaffold (injected once) ────────────────────────────────────
      const formatPillsHtml = FORMAT_PILLS.map(
        (format) =>
          `<button class="native-deck-builder-set-browser-series-tag" data-category="${format.id}" type="button" title="${escapeHtml(format.title)}">${escapeHtml(format.label)}</button>`
      ).join('');
      const generationPillsHtml = GENERATIONS.map(
        (gen) =>
          `<button class="native-deck-builder-set-browser-series-tag native-deck-builder-set-browser-series-tag--generation" data-category="${generationCategoryId(gen)}" type="button">Generation ${gen}</button>`
      ).join('');

      panelEl.innerHTML = [
        '<div class="native-deck-builder-section-title-row">',
        '  <div class="native-deck-builder-section-title-wrap">',
        '    <div class="native-deck-builder-section-title">Browse Sets</div>',
        '    <button class="native-deck-builder-set-browser-series-tag active" data-category="standard" type="button">Standard 2026-27</button>',
        '    <button class="native-deck-builder-set-browser-series-tag native-deck-builder-set-browser-series-tag--other" data-category="other" type="button">other</button>',
        '    <button class="native-deck-builder-set-browser-series-tag" data-category="homebrew" type="button">Homebrew</button>',
        `    <button class="native-deck-builder-set-browser-series-tag" data-category="${CUSTOM_CATEGORY}" type="button" title="Sets made in the card editor and stored in this repo">Custom</button>`,
        `    <button class="native-deck-builder-set-browser-series-tag" data-category="${HOMEBREW_SETS_CATEGORY}" type="button" title="Homebrew cards made in the card editor and stored in this repo">Homebrew sets</button>`,
        formatPillsHtml,
        generationPillsHtml,
        '  </div>',
        '  <div class="native-deck-builder-set-browser-controls">',
        '    <div class="native-deck-builder-set-browser-inputs">',
        '      <input class="native-deck-builder-set-browser-filter" type="text"',
        '        placeholder="Filter by card name..." aria-label="Filter cards by name" />',
        '      <input class="native-deck-builder-set-browser-filter native-deck-builder-set-browser-text-filter" type="search"',
        `        maxlength="${CARD_TEXT_MAX_LENGTH}" placeholder="Filter by card text..." spellcheck="false" autocomplete="off"`,
        '        title="Words from an attack, Ability, Trainer or Energy text, in any order"',
        '        aria-label="Filter cards by attack, Ability, Trainer or Energy text" />',
        '    </div>',
        '    <select class="native-deck-builder-search-select native-deck-builder-set-browser-sort" aria-label="Sort custom set cards" title="Card number stands in for date added" hidden>',
        '      <option value="set">Set order</option>',
        '      <option value="newest">Newest added</option>',
        '      <option value="oldest">Oldest added</option>',
        '    </select>',
        '    <button id="nativeDeckBuilderBrowseFiltersButton" class="native-deck-builder-filters-button" type="button" aria-controls="nativeDeckBuilderFilterDrawer" aria-expanded="false">Filters <span class="native-deck-builder-filters-count" data-filters-count hidden>0</span></button>',
        '  </div>',
        '</div>',
        '<div id="nativeDeckBuilderBrowseFilterChips" class="native-deck-builder-fchips" aria-label="Active filters" hidden></div>',
        '<div class="native-deck-builder-set-browser-status" aria-live="polite"></div>',
        '<div class="native-deck-builder-set-browser-tabs"></div>',
        '<div class="native-deck-builder-set-browser-results"></div>',
      ].join('');

      const statusEl = panelEl.querySelector('.native-deck-builder-set-browser-status');
      const tabsEl = panelEl.querySelector('.native-deck-builder-set-browser-tabs');
      const resultsEl = panelEl.querySelector('.native-deck-builder-set-browser-results');
      const filterInput = panelEl.querySelector('.native-deck-builder-set-browser-filter');
      const textFilterInput = panelEl.querySelector('.native-deck-builder-set-browser-text-filter');
      const customSortSelect = panelEl.querySelector('.native-deck-builder-set-browser-sort');

      const showStatus = (message) => {
        statusEl.textContent = message;
      };

      const getCardsForSet = (setId) => {
        if (cardsBySet.has(setId)) return Promise.resolve(cardsBySet.get(setId));
        if (pendingBySet.has(setId)) return pendingBySet.get(setId);

        const promise = fetchSetCards(setId)
          .then((cards) => {
            cardsBySet.set(setId, cards);
            pendingBySet.delete(setId);
            return cards;
          })
          .catch((error) => {
            pendingBySet.delete(setId);
            throw error;
          });
        pendingBySet.set(setId, promise);
        return promise;
      };

      // A failed load is not kept: the next pass asks again.
      const getRecordsForSet = (setId) => {
        if (recordsBySet.has(setId)) return Promise.resolve(recordsBySet.get(setId));
        if (pendingRecordsBySet.has(setId)) return pendingRecordsBySet.get(setId);
        const generation = recordsGeneration;
        const customGeneration = customRecordsGeneration;
        const promise = fetchSetCardRecords(setId)
          .then((records) => {
            const current =
              generation === recordsGeneration &&
              (!isCustomSetId(setId) || customGeneration === customRecordsGeneration);
            if (current) recordsBySet.set(setId, records);
            return records;
          })
          .finally(() => {
            if (pendingRecordsBySet.get(setId) === promise) pendingRecordsBySet.delete(setId);
          });
        pendingRecordsBySet.set(setId, promise);
        return promise;
      };

      const renderCardsGrid = (cards, quantities = {}, owned = {}) => {
        return cards
          .map((card) => {
            const thumb = card.images?.small || card.image || '';
            const preview = card.images?.large || card.image || '';
            // Zygarde's forms share a printed name; the tile names the form (pokemon-forms.mjs).
            const form = shownPokemonForm(card);
            const safeName = escapeHtml(`${card.name}${form ? ` (${form.label})` : ''}`);
            const safeThumb = escapeHtml(thumb);
            const safePreview = escapeHtml(preview);
            const displayTitle = card.rarity === 'Reverse Holo'
              ? `${safeName} (Reverse Holo)`
              : safeName;
            const inDeck = quantities[card.id] || 0;
            // Same tile shape as the search grid (see renderSearchResults):
            // the frame is what scales and clips on hover.
            return [
              `<button class="native-deck-builder-result" data-card-id="${escapeHtml(card.id)}"${inDeck > 0 ? ` data-in-deck="${inDeck}"` : ''}${preview ? ` data-preview-image="${safePreview}"` : ''} title="${displayTitle}">`,
              '  <span class="native-deck-builder-result-frame">',
              `    <img src="${safeThumb}" alt="${safeName}" class="native-deck-builder-result-image" loading="lazy" />`,
              inDeck > 0 ? `    <span class="native-deck-builder-result-qty" aria-label="${inDeck} in deck">${inDeck}</span>` : '',
              ownedBadgeHtml(owned[card.id]),
              '    <span class="native-deck-builder-result-text">',
              `      <strong>${safeName}</strong>`,
              `      <span>#${escapeHtml(card.localId)}</span>`,
              '    </span>',
              '  </span>',
              '</button>',
            ].join('');
          })
          .join('');
      };

      const renderSetTab = (set, { expanded }) => {
        const safeSetName = escapeHtml(set.name);
        return [
          `<button class="native-deck-builder-set-browser-tab${expanded ? ' expanded' : ''}" data-toggle-set="${escapeHtml(set.setId)}" aria-expanded="${expanded ? 'true' : 'false'}" title="${safeSetName}">`,
          set.logo ? `<img class="native-deck-builder-set-browser-tab-logo" src="${escapeHtml(set.logo)}" alt="" loading="lazy" />` : `<span class="native-deck-builder-set-browser-tab-name">${safeSetName}</span>`,
          `  <span class="native-deck-builder-set-browser-tab-count">${set.cardCount}</span>`,
          '</button>',
        ].join('');
      };

      const renderDropdownSection = (set, { cardsHtml = '', loadingCards = false, showLabel = false }) => {
        const safeSetName = escapeHtml(set.name);
        const label = showLabel ? `<div class="native-deck-builder-set-browser-dropdown-label">${safeSetName}</div>` : '';
        const body = loadingCards
          ? '<div class="native-deck-builder-set-browser-empty">Loading cards...</div>'
          : `<div class="native-deck-builder-set-browser-group-cards">${cardsHtml}</div>`;
        return `<div class="native-deck-builder-set-browser-dropdown-section" data-set-id="${escapeHtml(set.setId)}">${label}${body}</div>`;
      };

      // The sets the active pill shows: 'standard' and 'other' split one payload.
      const activeGroup = () => {
        const state = categoryState.get(activeCategory);
        if (!state?.loaded) return { label: '', sets: [] };
        if (activeCategory === 'standard' || activeCategory === 'other') {
          const isOther = activeCategory === 'other';
          return {
            label: isOther ? 'other' : 'Standard 2026-27',
            sets: state.sets.filter((set) => ((set.category || 'standard') === 'other') === isOther),
          };
        }
        if (activeCategory === 'homebrew') {
          return { label: 'Black & White + XY', sets: state.sets };
        }
        if (activeCategory === CUSTOM_CATEGORY) {
          return { label: 'Custom sets', sets: state.sets };
        }
        const format = FORMAT_PILLS.find((pill) => pill.id === activeCategory);
        if (format) return { label: format.title, sets: state.sets };
        // Generation pills and Homebrew sets show their sets with no group label.
        return { label: '', sets: state.sets };
      };

      const showCategoryStatus = () => {
        const state = categoryState.get(activeCategory);
        if (!state?.loaded) return;
        if ((activeCategory === CUSTOM_CATEGORY || activeCategory === HOMEBREW_SETS_CATEGORY) && state.sets.length === 0) {
          showStatus(
            'No custom sets installed. Send a set from the card editor, or drop its folder into client/src/assets/custom-sets/.'
          );
          return;
        }
        const total = state.sets.reduce((sum, s) => sum + s.cardCount, 0);
        showStatus(`${state.sets.length} sets, ${total} cards. Click a set to expand it.`);
      };

      // One filter pass over every set of the active pill (designs 050, 096). A newer
      // pass (filters or pill changed) makes an older one moot, and it stops early.
      const refreshFilterMatches = async () => {
        const passId = ++filterPassId;
        const filters = activeFilters();
        if (!hasActiveFilters(filters)) {
          filterMatches = null;
          showCategoryStatus();
          render();
          return;
        }
        const state = categoryState.get(activeCategory);
        if (!state?.loaded) return;

        const setIds = activeGroup().sets.map((set) => set.setId);
        const scope = scopeFilterSets({ filters, setIds });
        if (!scope.length) {
          filterMatches = new Map();
          showStatus(
            setIds.length ? 'None of the picked expansions are in this tab.' : 'This tab has no sets.'
          );
          render();
          return;
        }

        const isStale = () => passId !== filterPassId;
        showStatus(`Filtering ${scope.length} set(s)...`);
        try {
          const result = await findSetFilterMatches({
            setIds: scope,
            filters,
            loadSetCards: getCardsForSet,
            loadSetRecords: getRecordsForSet,
            fetchDetail: fetchCardDetail,
            uncappedSet: isCustomSetId,
            isStale,
            onProgress: ({ done, total }) => showStatus(`Filtering… ${done} of ${total} set(s)`),
          });
          if (result.stale || isStale()) return;
          // Tiles need each matching set's own listing cards.
          const matchedSets = [...result.matches].filter(([, ids]) => ids.size > 0);
          await Promise.all(matchedSets.map(([setId]) => getCardsForSet(setId)));
          if (passId !== filterPassId) return;

          filterMatches = result.matches;
          const matchCount = matchedSets.reduce((sum, [, ids]) => sum + ids.size, 0);
          const where = `in ${matchedSets.length} set(s)`;
          const notes = [];
          if (result.failedSets.length) notes.push(`${result.failedSets.length} set(s) could not load`);
          if (result.uncheckedCount) notes.push(`${result.uncheckedCount} card(s) could not be checked`);
          const capNote = notes.length ? ` ${notes.join('; ')}: filter again to retry them.` : '';
          showStatus(`${matchCount} card(s) ${where} match your filters.${capNote}`);
        } catch (error) {
          if (passId !== filterPassId) return;
          filterMatches = new Map();
          showStatus(`Filtering failed: ${error.message}`);
        }
        render();
      };

      const render = () => {
        const state = categoryState.get(activeCategory);
        if (!state?.loaded) {
          tabsEl.innerHTML = '';
          resultsEl.innerHTML = '';
          return;
        }

        const hasNameFilter = String(filterTerm || '').trim() !== '';
        const isFiltering = hasNameFilter || Boolean(supertypeFilter) || filterMatches !== null;
        const quantities = getQuantities ? getQuantities() : {};
        const owned = getOwned ? getOwned() : {};
        const passesCardFilters = (setId, card) => {
          if (filterMatches === null) return true;
          if (!filterMatches.get(setId)?.has(card.id)) return false;
          return !cardFilters?.inDeck || quantities[card.id] > 0;
        };
        const dropdownSections = [];

        const buildTabsFor = (groupSets) => {
          const tabsHtml = [];
          for (const set of groupSets) {
            let expanded = set.setId === expandedSetId;

            if (expanded || isFiltering) {
              const cards = cardsBySet.get(set.setId);
              if (cards) {
                const filtered = filterCardsBySupertype(
                  filterCardsByName(cards, filterTerm),
                  supertypeFilter
                ).filter((card) => passesCardFilters(set.setId, card));
                if (isFiltering) {
                  expanded = filtered.length > 0;
                }
                if (expanded) {
                  const cardsHtml = filtered.length
                    ? renderCardsGrid(
                        // These Other-tab sets arrive in their own order; number order would undo it. A custom set
                        // keeps its set.json order (the editor's) unless the sort picker asks for newest/oldest added.
                        isCustomSetId(set.setId)
                          ? sortCustomSetCards(filtered, customSetSort)
                          : KEEP_FETCH_ORDER_SET_IDS.has(set.setId)
                            ? filtered
                            : sortCardsWithinGroup(filtered, { sortBy: 'number', sortDirection: 'asc' }),
                        quantities,
                        owned
                      )
                    : '<div class="native-deck-builder-set-browser-empty">No cards match your filter.</div>';
                  dropdownSections.push(renderDropdownSection(set, { cardsHtml, showLabel: isFiltering }));
                }
              } else if (expanded && !isFiltering) {
                // clicked but not loaded yet — show a loading placeholder
                dropdownSections.push(renderDropdownSection(set, { loadingCards: true }));
              } else if (isFiltering) {
                expanded = false;
              }
            }

            tabsHtml.push(renderSetTab(set, { expanded }));
          }
          return tabsHtml;
        };

        const renderGroup = (label, groupSets) => {
          if (groupSets.length === 0) return '';
          const tabsHtml = buildTabsFor(groupSets);
          const key = label.toLowerCase().replace(/[^a-z0-9]+/g, '-') || 'generation';
          return [
            `<div class="native-deck-builder-set-browser-group" data-category="${escapeHtml(key)}">`,
            label ? `  <div class="native-deck-builder-set-browser-group-label">${escapeHtml(label)}</div>` : '',
            `  <div class="native-deck-builder-set-browser-group-tabs">${tabsHtml.join('')}</div>`,
            '</div>',
          ].join('');
        };

        const { label: groupLabel, sets: groupSets } = activeGroup();

        if (groupSets.length === 0) {
          tabsEl.innerHTML = '';
          resultsEl.innerHTML = '<div class="native-deck-builder-set-browser-empty">No sets available.</div>';
          return;
        }

        tabsEl.innerHTML = renderGroup(groupLabel, groupSets);
        resultsEl.innerHTML = dropdownSections.length
          ? dropdownSections.join('')
          : '<div class="native-deck-builder-set-browser-dropdown-empty">Select a set above to browse its cards.</div>';
        wireEvents();
      };

      const wireEvents = () => {
        tabsEl.querySelectorAll('[data-toggle-set]').forEach((button) => {
          button.addEventListener('click', async () => {
            const setId = button.dataset.toggleSet;
            if (expandedSetId === setId) {
              expandedSetId = null;
              render();
              return;
            }
            expandedSetId = setId;
            // render collapsed skeleton first, then fetch cards if needed
            if (!cardsBySet.has(setId)) {
              render();
              try {
                await getCardsForSet(setId);
              } catch (error) {
                showStatus(`Could not load cards for this set: ${error.message}`);
              }
            }
            render();
          });
        });

        const addTile = (button) => {
          for (const cards of cardsBySet.values()) {
            const card = cards.find((c) => c.id === button.dataset.cardId);
            if (card) {
              onAddCard?.(card);
              return;
            }
          }
        };
        // Phone layout: tap previews, double tap adds.
        const tapTile = createTapGesture({ onSingle: previewTile, onDouble: addTile });
        resultsEl.querySelectorAll('[data-card-id]').forEach((button) => {
          button.addEventListener('click', () => {
            if (isPhoneLayout()) tapTile(button);
            else addTile(button);
          });
        });
      };

      // ── data loading ────────────────────────────────────────────────────
      const loadCategory = async (categoryId) => {
        const state = getOrCreateState(categoryId);
        if (state.loaded || state.loading) {
          if (categoryId === activeCategory) render();
          return;
        }
        state.loading = true;
        if (categoryId === activeCategory) {
          showStatus(
            categoryId === 'standard' || categoryId === 'other'
              ? 'Loading Standard-format sets from TCGdex...'
              : 'Loading sets from TCGdex...'
          );
        }

        try {
          if (categoryId === 'standard' || categoryId === 'other') {
            const sets = await fetchLegalStandardSets();
            // Both pills share one payload — seed the other's cache too so
            // switching between them never refetches.
            const standardState = getOrCreateState('standard');
            const otherState = getOrCreateState('other');
            standardState.sets = sets;
            standardState.loaded = true;
            standardState.loading = false;
            otherState.sets = sets;
            otherState.loaded = true;
            otherState.loading = false;
          } else if (categoryId === 'homebrew') {
            state.sets = await fetchHomebrewSets();
            state.loaded = true;
            state.loading = false;
          } else if (FORMAT_PILL_IDS.includes(categoryId)) {
            state.sets = await fetchFormatSets(categoryId);
            state.loaded = true;
            state.loading = false;
          } else if (categoryId === CUSTOM_CATEGORY || categoryId === HOMEBREW_SETS_CATEGORY) {
            state.sets = await fetchCustomSets(null, categoryId);
            state.loaded = true;
            state.loading = false;
          } else {
            const generation = Number(categoryId.slice(GENERATION_CATEGORY_PREFIX.length));
            const sets = await fetchGenerationSets(generation);
            state.sets = sets;
            state.loaded = true;
            state.loading = false;
          }

          if (categoryId === activeCategory) {
            // Also shows the plain set/card count when no filter is active.
            refreshFilterMatches();
          }
        } catch (error) {
          state.loading = false;
          if (categoryId === activeCategory) {
            showStatus(`Could not load sets: ${error.message}`);
            tabsEl.innerHTML = '';
            resultsEl.innerHTML = '';
          }
        }
      };

      // Default entry point: eagerly loads the Standard pill (today's behavior).
      const load = () => loadCategory('standard');

      // ── events ──────────────────────────────────────────────────────────
      filterInput.addEventListener('input', () => {
        filterTerm = filterInput.value;
        render();
      });
      // Each pass may fetch card records, so typing settles before one starts; Enter starts it now.
      let textFilterTimer = null;
      const applyTextFilter = () => {
        clearTimeout(textFilterTimer);
        const next = setCardText({}, textFilterInput.value).cardText;
        if (next === cardText) return;
        cardText = next;
        refreshFilterMatches();
      };
      textFilterInput.addEventListener('input', () => {
        clearTimeout(textFilterTimer);
        textFilterTimer = setTimeout(applyTextFilter, 350);
      });
      textFilterInput.addEventListener('keydown', (event) => {
        if (event.key !== 'Enter') return;
        event.preventDefault();
        applyTextFilter();
      });
      customSortSelect.addEventListener('change', () => {
        customSetSort = customSortSelect.value;
        render();
      });

      const categoryPills = panelEl.querySelectorAll('.native-deck-builder-set-browser-series-tag[data-category]');
      const setCategory = (category) => {
        activeCategory = category;
        expandedSetId = null;
        customSortSelect.hidden = category !== CUSTOM_CATEGORY && category !== HOMEBREW_SETS_CATEGORY;
        categoryPills.forEach((pill) => {
          pill.classList.toggle('active', pill.dataset.category === category);
        });
        // An already-loaded pill filters now; a new one filters once loaded.
        if (categoryState.get(category)?.loaded) refreshFilterMatches();
        loadCategory(category);
        render();
      };
      categoryPills.forEach((pill) => {
        pill.addEventListener('click', () => {
          if (pill.dataset.category !== activeCategory) setCategory(pill.dataset.category);
        });
      });

      const findCardById = (cardId) => {
        for (const cards of cardsBySet.values()) {
          const card = cards.find((c) => c.id === cardId);
          if (card) return card;
        }
        return null;
      };

      resultsEl.addEventListener('contextmenu', (event) => {
        const target = event.target.closest('[data-preview-image]');
        if (!target) return;
        event.preventDefault();
        event.stopPropagation();
        const cardId = target.closest('[data-card-id]')?.dataset.cardId;
        const card = cardId ? findCardById(cardId) : null;
        onPreviewCard?.(target.dataset.previewImage, card, target);
      });

      // The card editor pushed a set and the server reloaded it: drop what this panel holds of custom
      // sets, then redraw the custom pill (and its open set) on screen with the new cards.
      const isCustomPill = (category) => category === CUSTOM_CATEGORY || category === HOMEBREW_SETS_CATEGORY;
      const refreshCustomSets = async () => {
        forgetCustomSetRecords();
        categoryState.delete(CUSTOM_CATEGORY);
        categoryState.delete(HOMEBREW_SETS_CATEGORY);
        for (const setId of [...cardsBySet.keys()]) if (isCustomSetId(setId)) cardsBySet.delete(setId);
        for (const setId of [...pendingBySet.keys()]) if (isCustomSetId(setId)) pendingBySet.delete(setId);
        customRecordsGeneration += 1;
        for (const setId of [...recordsBySet.keys()]) if (isCustomSetId(setId)) recordsBySet.delete(setId);
        for (const setId of [...pendingRecordsBySet.keys()]) if (isCustomSetId(setId)) pendingRecordsBySet.delete(setId);
        if (!isCustomPill(activeCategory)) return;
        const category = activeCategory;
        await loadCategory(category);
        const openSetId = expandedSetId;
        if (activeCategory !== category || !openSetId || !isCustomSetId(openSetId)) return;
        try {
          await getCardsForSet(openSetId);
        } catch (error) {
          showStatus(`Could not load cards for this set: ${error.message}`);
          return;
        }
        if (expandedSetId === openSetId) render();
      };
      // One refresh at a time: a second notice during one reruns it after, so an older fetch never lands last.
      let refreshing = false;
      let refreshAgain = false;
      const runCustomRefresh = async () => {
        if (refreshing) {
          refreshAgain = true;
          return;
        }
        refreshing = true;
        try {
          do {
            refreshAgain = false;
            await refreshCustomSets().catch((error) => showStatus(`Could not reload custom sets: ${error.message}`));
          } while (refreshAgain);
        } finally {
          refreshing = false;
        }
      };
      onCustomSetsChanged(runCustomRefresh);

      // Opens one set of the Standard pill, as a click on its tab would (the Elite Trainer Box
      // guide, design 057). A set the pill does not list stays closed.
      const openSet = async (setId) => {
        if (activeCategory !== 'standard') setCategory('standard');
        expandedSetId = setId;
        await loadCategory('standard');
        if (expandedSetId !== setId) return;
        render();
        try {
          await getCardsForSet(setId);
        } catch (error) {
          showStatus(`Could not load cards for this set: ${error.message}`);
          return;
        }
        if (expandedSetId === setId) render();
      };

      return {
        load,
        render,
        openSet,
        refresh: () => {
          categoryState.clear();
          cardsBySet.clear();
          recordsGeneration += 1;
          recordsBySet.clear();
          pendingRecordsBySet.clear();
          load();
        },
        // Called by the deck builder when a summary-bar segment is
        // clicked/toggled — null clears the filter.
        setSupertypeFilter: (supertype) => {
          if (supertypeFilter === supertype) return;
          supertypeFilter = supertype;
          render();
        },
        // The active pill's sets, as the filter drawer's Expansion options.
        getSetOptions: () =>
          activeGroup().sets.map((set) => ({ value: set.setId, label: set.name })),
        // The deck builder's applied TCG Live filters (design 050).
        setCardFilters: (filters) => {
          cardFilters = filters;
          refreshFilterMatches();
        },
      };
    };
