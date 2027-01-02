// Rules engine state — a TCG Live-style enforcement layer over the sim.
    // Tracks whose turn it is, what phase they're in, and what actions are
    // currently legal. All gating flows through canPerformAction().
    
    import { printedRarity } from './card-classify.mjs';
    import { withParadoxSubtype } from './paradox-tags.mjs';
    import { pokemonFormKey } from './pokemon-forms.mjs';
    import { legacyTrainerType } from './legacy-trainer-type.mjs';
    import { createCachedFetchJson } from '../../tcgdex/tcgdex-cache.mjs';
    import { isCustomSetId } from '../../custom-sets/custom-set-schema.mjs';
    import { isReverseHoloId, tcgdexApiUrl, tcgdexLookupId } from '../../tcgdex/tcgdex-url.mjs';
    import {
      buildSetCardIdCandidates,
      extractTcgdexIdFromImageUrl,
      resolveTcgdexSetId,
    } from './legacy-set-ids.mjs';
    import {
      activatePendingEffectsForTurn,
      expirePendingEffectsForTurnEnd,
      pendingCantAttack,
      pendingCantRetreat,
      pendingCantPlayItem,
      pendingCantPlaySupporter,
      pendingCantEvolveFromHand,
      pendingCantAttachEnergyFromHand,
    } from './attack-pending-effects.mjs';
    
    export const RULES_STORAGE_KEY = 'ptcg-sim.rules-enforced.v1';
    
    export const rulesState = {
      enabled: true,           // master switch (Settings toggle) — default on; loadRulesEnabled() may override from storage
      turnPlayer: 'self',      // whose turn: 'self' | 'opp'
      turnNumber: 0,
      phase: 'setup',          // setup | draw | main | attack | ended
      startingActiveDone: false,
      // Stadium currently on the field (both players share it): { user, card } | null
      stadium: null,
      mulligansResolved: false, // guard: mulligan execution runs at most once per game
      attackExecuting: false, // true while an attack's damage/effects are resolving (Nitro recycle)
      // Pending attack effects (next-turn locks, damage windows) keyed by affected player.
      pendingEffects: { self: [], opp: [] },
      // per-player per-turn facts
      flags: {
        self: { energyAttached: false, attackerAttacked: false, retreatedThisTurn: false, evolved: {}, supporterPlayed: false, lastSupporterName: '', abilitiesUsed: {}, turnAttackBonus: null },
        opp: { energyAttached: false, attackerAttacked: false, retreatedThisTurn: false, evolved: {}, supporterPlayed: false, lastSupporterName: '', abilitiesUsed: {}, turnAttackBonus: null },
      },
      // Survives resetTurnFlags: a second endTurn on the same turn used to
      // clear drewThisTurn and let hookTurnStartDraw deal another card.
      lastAutoDrawTurn: { self: 0, opp: 0 },
      // Count of turns each player has taken in the current match.
      playerTurnCount: { self: 0, opp: 0 },
      // "When you play this Pokémon onto your Bench" trigger windows — NOT
      // reset per turn (unlike `flags.*.abilitiesUsed`). A card gets a window
      // the instant it's played from hand to Bench; the window is only valid
      // during that same turn and only until consumed. It's deleted outright
      // if the card ever returns to hand, so replaying it opens a fresh one.
      whenPlayedWindows: { self: {}, opp: {} },
    };
    
    // ── card data enrichment: type chart data from TCGdex card details ──
    // Weakness/resistance: TCGdex exposes { type, value } on card details.
    export const cardDataCache = new Map();
    
    // ── name → id resolution for zone cards (built without a TCGdex id) ──
    // Zone `Card` objects carry only name/type/user/image. We resolve a TCGdex
    // id by name so the detail fetch below can enrich attacks/weakness/etc.
    export function normalizeCardName(name) {
      return String(name || '')
        .toLowerCase()
        .replace(/\s+/g, ' ')
        .trim();
    }
    
    // Pure, testable picker: choose the best TCGdex id for a card name. No network.
    //
    // IMPORTANT: a huge number of Pokémon cards reprint the exact same name
    // across many different sets/eras (e.g. "Piloswine" appears, unchanged,
    // in Neo Genesis, Skyridge, EX Team Rocket Returns, Legends Awakened,
    // Phantasmal Flames, and half a dozen others). Every one of those is an
    // "exact normalized-name match" and would previously score identically
    // (100), so the tie was broken purely by whatever arbitrary order the
    // TCGdex `/cards?name=` search happened to return — i.e. effectively
    // random with respect to which physical printing is actually in play.
    // That let a modern non-EX reprint resolve to a decades-old EX-series
    // printing with completely different attacks (see incident notes).
    //
    // `number` is the printed collector number from the decklist (e.g.
    // "32"), which is cheap to carry through from import and — unlike the
    // set code — needs no legacy/short-code mapping table: it's compared
    // directly against TCGdex's own `localId` for each candidate. When it
    // is available and matches exactly one candidate, that candidate wins
    // regardless of result order.
    export function resolveCardId(summaries, name, type = '', number = null, setCode = null) {
      if (!Array.isArray(summaries) || summaries.length === 0) return null;
      const target = normalizeCardName(name);
      if (!target) return null;
      const t = String(type || '').toLowerCase();
      const wantsPokemon = t.includes('pok');
      const wantsTrainer = t.includes('trainer');
      // Normalize away leading zeros / stray whitespace so "032" == "32".
      const wantNumber = number != null ? String(number).trim().replace(/^0+(?=\d)/, '') : null;
      const wantSetId = resolveTcgdexSetId(setCode);
    
      const scored = summaries
        .filter((s) => s && s.id)
        .map((s) => {
          const sn = normalizeCardName(s.name);
          let score = 0;
          if (sn === target) score += 100;
          else if (sn.includes(target) || target.includes(sn)) score += 20;
          if (wantsPokemon && s.category === 'pokemon') score += 10;
          if (wantsTrainer && s.category === 'trainer') score += 10;
          if (wantsPokemon && s.category === 'trainer') score -= 50;
          if (wantsTrainer && s.category === 'pokemon') score -= 50;
          // Printed set code → TCGdex set-id prefix. Collector numbers repeat
          // across sets (PFL #24 vs Skyridge #24), so set+number together are
          // required for a decisive match on modern decks.
          if (score >= 100 && wantSetId && String(s.id).startsWith(`${wantSetId}-`)) {
            score += 10000;
          }
          // The collector number breaks ties *between otherwise acceptable
          // candidates in the same set* — it never promotes one that would have
          // been rejected on its own. Gating on `score >= 100` (exact name, no
          // category conflict) stops a coincidental number match on "Piloswine ex"
          // (partial name, 20) or on a same-named Trainer (50) from beating
          // the real exact-name Pokémon.
          if (score >= 100 && wantNumber != null && s.localId != null) {
            const sNumber = String(s.localId).trim().replace(/^0+(?=\d)/, '');
            if (sNumber === wantNumber) score += 1000; // decisive disambiguator
          }
          return { s, score };
        });
      if (scored.length === 0) return null;
      scored.sort((a, b) => b.score - a.score);
      // Only exact normalized-name matches (score >= 100) may resolve an id —
      // partial matches risk resolving to the wrong card (e.g. "Pikachu EX").
      if (scored[0].score < 100) return null;
      return scored[0].s.id;
    }
    
    // TCGdex's search endpoint returns occasional transient 503s ("no available server")
    // under ordinary load, unrelated to our own request volume — a couple of short retries
    // turns a one-off blip into a normal 200 instead of permanently unenriched card data.
    async function fetchWithRetry(url, attempts = 3, delayMs = 250) {
      for (let attempt = 1; attempt <= attempts; attempt += 1) {
        try {
          const res = await fetch(url);
          if (res.ok) return res;
          if (attempt === attempts) return res;
        } catch (err) {
          if (attempt === attempts) throw err;
        }
        await new Promise((resolve) => setTimeout(resolve, delayMs * attempt));
      }
      return null;
    }

    // Every TCGdex read goes through the IndexedDB cache (D102), so a deck's cards
    // resolve locally on every later load, and a TCGdex outage or block still serves the
    // last good copy. In the browser the URL is the server's same-origin proxy (D164).
    // Rejects on a failed or non-OK response; callers treat that as "no data".
    export const fetchTcgdexJson = createCachedFetchJson({
      fetchNetwork: async (url) => {
        const res = await fetchWithRetry(url);
        if (!res || !res.ok) throw new Error(`TCGdex request failed (${res?.status}) for ${url}`);
        return res.json();
      },
    });

    // Network: fetch TCGdex summary objects for a name (with EX/GX variant forms).
    // A deck holds many duplicate-named cards (e.g. 4x N) whose enrichment all
    // starts in the same tick (build-deck.js's bulk Promise.all warm) — without
    // sharing one in-flight request per name, each duplicate fires its own
    // parallel fetch, and a big enough burst gets bot-detection-blocked by
    // TCGdex/Cloudflare (surfaces as a CORS failure, not a rate-limit response).
    const summariesInFlight = new Map();
    async function fetchSummariesByName(name) {
      if (summariesInFlight.has(name)) return summariesInFlight.get(name);
      const promise = (async () => {
        const queries = [name];
        if (/-EX$/i.test(name)) queries.push(name.replace(/-EX$/i, ' EX'));
        else if (/ EX$/i.test(name)) queries.push(name.replace(/ EX$/i, '-EX'));
        if (/-GX$/i.test(name)) queries.push(name.replace(/-GX$/i, ' GX'));
        else if (/ GX$/i.test(name)) queries.push(name.replace(/ GX$/i, '-GX'));
        const seen = new Set();
        const out = [];
        for (const q of queries) {
          try {
            const arr = await fetchTcgdexJson(tcgdexApiUrl(`/cards?name=${encodeURIComponent(q)}`));
            if (Array.isArray(arr)) {
              for (const s of arr) {
                if (s && s.id && !seen.has(s.id)) {
                  seen.add(s.id);
                  out.push(s);
                }
              }
            }
          } catch {
            /* ignore a failed variant query; others may still resolve */
          }
        }
        return out;
      })();
      summariesInFlight.set(name, promise);
      try {
        return await promise;
      } finally {
        summariesInFlight.delete(name);
      }
    }
    
    // Pure mapper: TCGdex v2 card detail → rules-engine ability shape.
    // v2 exposes abilities[] ({ type, name, effect }); legacy detail.ability is kept for compat.
    // Ancient Traits (type "Ancient Trait") ride the same slot: the engine identifies them by
    // their α/Ω/Δ/θ marker (abilities.mjs isAncientTraitAbility), and dropping them here left
    // every trait invisible to the reducer (α Growth never fired on an attached Energy).
    // Older printings are typed "Pokemon Power" (WotC), "Poke-POWER" and "Poke-BODY" (e-Card
    // through HGSS; TCGdex also types Base Set 2 reprints "Poke-POWER"). The printed type is
    // kept on the result: Toxic Gas, Goop Gas and Seal Off tell Powers from Bodies by it alone.
    const LEGACY_POWER_TYPE = /^pok[eé](?:mon)?[- ](?:power|body)$/i;
    // Base Set 2 prints "Pokémon Power" (corpus: Blastoise [Base Set 2 2]) but TCGdex types its
    // 9 Powers "Poke-POWER"; Toxic Gas reads the printed type, so restore it.
    const POKEMON_POWER_SETS = new Set(['base4']);
    function printedPowerType(detail, type) {
      const setId = detail?.set?.id || String(detail?.id || '').split('-')[0];
      return POKEMON_POWER_SETS.has(setId) && /^pok[eé][- ]power$/i.test(type) ? 'Pokemon Power' : type;
    }

    export function tcgAbilityFromDetail(detail) {
      if (detail?.ability?.text || detail?.ability?.name) return detail.ability;
      // TCGdex carries some typed entries with no name or effect (neo2-49, ex15-10): skip them.
      const entries = (detail?.abilities || []).filter((a) => a && (a.name || a.effect || a.text));
      const typeOf = (a) => String(a?.type || '').trim();
      // First match wins (TCGdex order is stable). A real Ability outranks everything (the eras
      // never share a card); a Power/Body is the card's actual ability, so it outranks an Ancient
      // Trait, which the engine treats as a separate, non-Ability mechanic (D72).
      const entry =
        entries.find((a) => typeOf(a).toLowerCase() === 'ability') ||
        entries.find((a) => LEGACY_POWER_TYPE.test(typeOf(a))) ||
        entries.find((a) => typeOf(a).toLowerCase() === 'ancient trait');
      if (!entry) return null;
      return { name: entry.name || '', text: entry.effect || entry.text || '', type: printedPowerType(detail, typeOf(entry)) };
    }

    // Network: fetch (and memoize) one raw TCGdex card detail by id. Shared by
    // the legacy-id validation below and the enrichment fetch, so validating a
    // candidate id doesn't cost a second round trip. `null` = fetch failed or
    // the id doesn't exist; failures are not memoized so a later call retries.
    const cardDetailCache = new Map();
    // Same duplicate-name burst problem as fetchSummariesByName above: many card
    // instances share one id (e.g. 4x N all resolve to the same TCGdex id), so
    // dedupe concurrent detail fetches for that id via an in-flight promise —
    // the completed-result cache above only helps calls that start after the
    // first one has already resolved.
    const detailInFlight = new Map();
    export async function fetchCardDetail(id) {
      if (cardDetailCache.has(id)) return cardDetailCache.get(id);
      if (detailInFlight.has(id)) return detailInFlight.get(id);
      const promise = (async () => {
        try {
          const detail = await fetchTcgdexJson(tcgdexApiUrl(`/cards/${tcgdexLookupId(id)}`));
          if (!detail) return null;
          cardDetailCache.set(id, detail);
          return detail;
        } catch {
          return null;
        }
      })();
      detailInFlight.set(id, promise);
      try {
        return await promise;
      } finally {
        detailInFlight.delete(id);
      }
    }

    /**
     * Forgets this page's copies of the cards of custom sets the server reloaded (design 075 live sets), so the
     * card details and the next game read the new text. Cards already on a board keep what they were given.
     * @param {string[]} setIds the changed custom set ids
     * @returns {number} how many cached cards were forgotten
     */
    export function forgetCustomCardData(setIds) {
      const changed = new Set((Array.isArray(setIds) ? setIds : []).filter(isCustomSetId));
      if (!changed.size) return 0;
      const inChangedSet = (id) => changed.has(String(id).split('-')[0]);
      let forgotten = 0;
      for (const cache of [cardDetailCache, cardDataCache]) {
        for (const id of [...cache.keys()]) {
          if (!inChangedSet(id)) continue;
          cache.delete(id);
          forgotten += 1;
        }
      }
      return forgotten;
    }

    // Deterministic id resolution for the legacy sets we have a code→set-id
    // table for: "TRR 32" is unambiguously ex7-32, no name search and no
    // tiebreaking required. The table was hand-built for limitlesstcg's URL
    // scheme and has never been verified card-by-card against TCGdex, so the
    // id it produces is only a *candidate* — the fetched card's name has to
    // match the board card's before we trust it. Returns the id, or null to
    // tell the caller to fall back to the by-name search.
    async function resolveSetCardId(card) {
      for (const candidate of buildSetCardIdCandidates(card.set, card.number)) {
        const detail = await fetchCardDetail(candidate);
        if (!detail) continue;
        if (normalizeCardName(detail.name) !== normalizeCardName(card.name)) continue;
        return candidate;
      }
      return null;
    }

    function mapDetailAttacks(detailAttacks) {
      return (detailAttacks || []).map((a) => ({
        name: a.name,
        cost: a.cost || [],
        damage: parseDamage(a.damage),
        text: a.effect || a.text || '',
      }));
    }

    // Damage-only labels ("0", "30+") are not effect text — treat as missing so
    // TCGdex enrichment is not skipped (Call for Family and other text effects).
    function isPlaceholderAttackText(text, damage) {
      if (text == null || text === '') return true;
      const t = String(text).trim();
      if (!t) return true;
      if (/^\d+\+?$/.test(t)) return true;
      if (/^\d+\s*[×x]\s*$/i.test(t)) return true;
      if (/^[—–-]+$/.test(t)) return true;
      if (damage != null && String(damage) === t) return true;
      return false;
    }

    // Merge TCGdex attack data onto board cards. Stub arrays (name/cost/damage
    // only) must not block effect text from loading — that silences search,
    // heal, status, and other text-driven attack effects (Call for Family).
    function mergeAttacks(existing, incoming) {
      if (!Array.isArray(incoming) || incoming.length === 0) return existing;
      if (!Array.isArray(existing) || existing.length === 0) {
        return incoming.map((a) => ({ ...a }));
      }
      const merged = existing.map((e) => ({ ...e }));
      for (const inc of incoming) {
        const idx = merged.findIndex((e) => e.name === inc.name);
        if (idx >= 0) {
          const ex = merged[idx];
          const exText = ex.text || ex.effect || '';
          const incText = inc.text || inc.effect || '';
          const text = !isPlaceholderAttackText(exText, ex.damage)
            ? exText
            : incText || exText || '';
          merged[idx] = {
            ...ex,
            cost: inc.cost?.length ? inc.cost : ex.cost,
            damage: inc.damage ?? ex.damage,
            text,
          };
        } else {
          merged.push({ ...inc });
        }
      }
      return merged;
    }

    function attacksNeedText(card) {
      if (!Array.isArray(card?.attacks) || card.attacks.length === 0) return true;
      return card.attacks.some((a) =>
        a?.name && isPlaceholderAttackText(a.text || a.effect || '', a.damage)
      );
    }

    // TCGdex omits `stage` on every Pokémon-GX detail (sm1-12 Decidueye GX, sm5-100
    // Dialga GX) — without a stage the card defaulted to Basic, so evolution GX went
    // straight to the Bench and were refused as evolutions. Rebuild it from the chain:
    // no evolveFrom → Basic; otherwise one step past the pre-evolution's stage.
    const STAGE_AFTER = { basic: 'Stage1', stage1: 'Stage2' };
    const collapseStageName = (stage) => String(stage || '').toLowerCase().replace(/[^a-z0-9]/g, '');

    export async function inferMissingStage(detail) {
      if (detail?.stage) return detail.stage;
      if (String(detail?.category || '').toLowerCase() !== 'pokemon') return null;
      if (!detail.evolveFrom) return 'Basic';
      let summaries = [];
      try {
        summaries = await fetchSummariesByName(detail.evolveFrom);
      } catch {
        /* fall through to the name-only guess below */
      }
      for (const summary of summaries.slice(0, 3)) {
        const pre = await fetchCardDetail(summary.id);
        if (!pre) continue;
        const next = STAGE_AFTER[collapseStageName(pre.stage)];
        if (next) return next;
        if (!pre.stage) return pre.evolveFrom ? 'Stage2' : 'Stage1';
      }
      // Lookup failed: it is still an Evolution; Stage 1 is the common case.
      return 'Stage1';
    }

    // TCGdex lists these printings as Basic with no evolveFrom, but the cards are printed
    // Stage 2 (live API 2026-10-11: 30th-109 and 30th-156 Salamence ex; sv09-114 is correct).
    // TCGdex also leaves these Trainers' effect blank (live API 2026-11-21), so in play they did
    // nothing; the text is the same card's at TCGdex sm1-132 (Switch) and sm4-91 (Counter Catcher).
    const PRINTED_STAGE_FIXES = {
      '30th-109': { stage: 'Stage2', evolveFrom: 'Shelgon' },
      '30th-156': { stage: 'Stage2', evolveFrom: 'Shelgon' },
      'sm3.5-67': { effect: 'Switch your Active Pokémon with 1 of your Benched Pokémon.' },
      'sm4-120': {
        effect:
          'You can play this card only if you have more Prize cards remaining than your opponent.\n\nSwitch 1 of your opponent’s Benched Pokémon with their Active Pokémon.',
      },
      // Cyrus ◇: TCGdex prints the condition as "if you don't have any Water or Metal Pokémon in
      // play"; the card (pkmncards Ultra Prism 120) reads "only if your Active Pokémon is a {W} or {M}".
      'sm5-120': {
        wrongEffect: 'You can’t play this card if you don’t have any Water or Metal Pokémon in play.',
        effect:
          'You can play this card only if your Active Pokémon is a Water or Metal Pokémon.\n\nYour opponent chooses 2 Benched Pokémon and shuffles the others, and all cards attached to them, into their deck.',
      },
    };

    export function withPrintedStageFix(detail) {
      const fix = PRINTED_STAGE_FIXES[detail?.id];
      if (!fix) return detail;
      // A blank-text fix only fills a blank: a later TCGdex correction wins.
      const { wrongEffect, ...fields } = fix;
      const merged = { ...detail, ...fields };
      // A wrong-text fix replaces only the known-wrong wording.
      const current = String(detail.effect || '').trim();
      const keep = wrongEffect ? !current.startsWith(wrongEffect) : Boolean(current);
      if (fix.effect && keep) merged.effect = detail.effect;
      return merged;
    }

    // TCGdex carries the rule-box marker in `suffix` ("GX", "TAG TEAM-GX", "EX") and has
    // no `subtypes`; card-classify predicates read subtypes first.
    export function subtypesFromSuffix(suffix) {
      const s = String(suffix || '').trim();
      if (!s) return [];
      if (/^tag team-?gx$/i.test(s)) return ['TAG TEAM', 'GX'];
      return [s];
    }

    function applyEnrichedData(card, data) {
      for (const [k, v] of Object.entries(data)) {
        if (k === 'attacks') {
          card.attacks = mergeAttacks(card.attacks, v);
        } else if (card[k] == null || card[k] === '') {
          card[k] = v;
        }
      }
      normalizeTrainerEnrichment(card);
      addParadoxSubtype(card);
    }

    // TCGdex has no Ancient/Future field and a merge never replaces a present `subtypes`
    // array, so the printing's tag is appended here (design 058).
    function addParadoxSubtype(card) {
      if (card.subtypes != null && !Array.isArray(card.subtypes)) return;
      const subtypes = withParadoxSubtype(card.subtypes, card);
      if (subtypes.length !== (card.subtypes?.length ?? 0)) card.subtypes = subtypes;
    }

    /** TCGdex stores Trainer/Stadium/Tool text in `effect`; parsers read `text`. */
    function normalizeTrainerEnrichment(card) {
      const tt = String(card?.trainerType || '').trim();
      if (!tt && !card?.effect) return;
      if (!card.text && card.effect) {
        card.text = card.effect;
      }
      if (tt && (!Array.isArray(card.subtypes) || card.subtypes.length === 0)) {
        card.subtypes = [tt];
      }
    }

    
    export async function ensureCardData(card) {
      if (!card) return card;
      // NOTE: enrichment below sets `card.weakness` (singular) — matching on
      // it here, not the never-set `weaknesses`, so an already-enriched card
      // is actually recognized and doesn't re-run resolution/fetch on every call.
      if (card.hp && card.weakness !== undefined && !attacksNeedText(card)) return card;
      if (!card.id && card.image?.src) {
        const fromUrl = extractTcgdexIdFromImageUrl(card.image.src);
        if (fromUrl) card.id = fromUrl;
      }
      if (!card.id && card.name) {
        // Zone cards arrive without an id. Prefer the deterministic
        // (set code, collector number) → id mapping; only guess by name if
        // that isn't available or doesn't check out.
        try {
          const setId = await resolveSetCardId(card);
          if (setId != null) card.id = setId;
        } catch {
          /* fall through to the by-name search */
        }
      }
      if (!card.id && card.name) {
        try {
          const summaries = await fetchSummariesByName(card.name);
          const id = resolveCardId(
            summaries,
            card.name,
            card.type,
            card.number,
            card.set
          );
          if (id != null) card.id = id;
        } catch {
          /* fall through: card.id stays unset and we return unenriched */
        }
      }
      if (!card?.id) return card;
      if (card.id.startsWith('e2e-') || card.set === 'e2e') {
        const data = {
          hp: card.hp || 60,
          types: card.types || ['Colorless'],
          weakness: card.weakness ?? null,
          resistance: card.resistance ?? null,
          retreatCost: card.retreatCost ?? 1,
          attacks: Array.isArray(card.attacks) && card.attacks.length > 0
            ? card.attacks
            : [{ name: 'Tackle', damage: '10', text: '' }],
          stage: card.stage || 'Basic',
          evolvesFrom: null,
          ability: null,
          subtypes: card.subtypes || [],
          trainerType: null,
          rarity: '',
          effect: null,
          text: null,
        };
        cardDataCache.set(card.id, data);
        applyEnrichedData(card, data);
        return card;
      }
      if (cardDataCache.has(card.id)) {
        applyEnrichedData(card, cardDataCache.get(card.id));
        return card;
      }
      try {
        const fetched = await fetchCardDetail(card.id);
        if (!fetched) throw new Error(`no detail for ${card.id}`);
        const detail = withPrintedStageFix(fetched);
        const form = pokemonFormKey(detail);
        const data = {
          hp: detail.hp ? Number(detail.hp) : null,
          types: detail.types || [],
          weakness: parseTypeValue(detail.weaknesses?.[0]),
          resistance: parseTypeValue(detail.resistances?.[0]),
          retreatCost: parseRetreatCost(detail),
          attacks: mapDetailAttacks(detail.attacks),
          stage: (await inferMissingStage(detail)) || null,
          evolvesFrom: detail.evolvesFrom || detail.evolveFrom || null,
          // Zygarde's forms play as different Pokémon (pokemon-forms.mjs); read off the Pokédex entry.
          ...(form ? { form } : {}),
          ability: tcgAbilityFromDetail(detail),
          subtypes: detail.subtypes || subtypesFromSuffix(detail.suffix),
          trainerType: detail.trainerType || legacyTrainerType(detail) || null,
          // A Reverse Holo copy fetches its base print's detail; keep its own rarity.
          rarity: isReverseHoloId(card.id) ? 'Reverse Holo' : printedRarity(detail) || card.rarity || '',
          effect: detail.effect || null,
          text: detail.text || detail.effect || null,
        };
        cardDataCache.set(card.id, data);
        applyEnrichedData(card, data);
      } catch {
        // Do NOT cache an empty object on failure — leave it out so a later
        // call can retry the fetch (avoids permanently poisoned cache entries).
      }
      return card;
    }
    
    export const parseRetreatCost = (detail) => {
      if (!detail) return 0;
      if (typeof detail.retreat === 'number') return detail.retreat;
      if (Array.isArray(detail.retreat)) return detail.retreat.length;
      if (typeof detail.convertedRetreatCost === 'number') return detail.convertedRetreatCost;
      if (Array.isArray(detail.retreatCost)) return detail.retreatCost.length;
      if (typeof detail.retreatCost === 'number') return detail.retreatCost;
      const n = Number(detail.retreat);
      return Number.isFinite(n) && n >= 0 ? n : 0;
    };

    // Exported for design 013: the card inspector renders weakness/resistance and
    // needs the same { type, value } normalisation the enrichment path uses, so it
    // reads this rather than a third copy.
    export const parseTypeValue = (wr) => {
      if (!wr) return null;
      return { type: wr.type, value: Number(String(wr.value).replace(/[^0-9-]/g, '')) || 0 };
    };
    
    const parseDamage = (dmg) => {
      if (dmg == null) return null;
      const n = Number(String(dmg).replace(/[^0-9]/g, ''));
      return Number.isFinite(n) ? n : null;
    };
    
    // ── turn/phase management ────────────────────────────────────────────
    // Return rules state to pre-game setup so the next Set Up run can coin
    // flip and evaluate mulligans again. Used by reset/restart in rules-bridge.
    export function resetRulesSessionState() {
      rulesState.phase = 'setup';
      rulesState.turnNumber = 0;
      rulesState.turnPlayer = 'self';
      rulesState.startingActiveDone = false;
      rulesState.stadium = null;
      rulesState.mulligansResolved = false;
      rulesState.attackExecuting = false;
      rulesState.pendingEffects = { self: [], opp: [] };
      rulesState.lastAutoDrawTurn = { self: 0, opp: 0 };
      rulesState.playerTurnCount = { self: 0, opp: 0 };
      resetTurnFlags('self');
      resetTurnFlags('opp');
      rulesState.whenPlayedWindows = { self: {}, opp: {} };
    }

    // firstPlayer: who goes first ('self' | 'opp'). Defaults to 'self' so
    // existing callers/tests that invoke startGame() with no args keep
    // their prior behavior; rules-bridge passes the coin-flip winner.
    export function startGame(firstPlayer = 'self') {
      rulesState.turnNumber = 0;
      rulesState.turnPlayer = firstPlayer === 'opp' ? 'opp' : 'self';
      rulesState.phase = 'draw';
      rulesState.startingActiveDone = false;
      rulesState.stadium = null; // new game: nothing on the stadium field
      rulesState.mulligansResolved = false;
      rulesState.pendingEffects = { self: [], opp: [] };
      rulesState.lastAutoDrawTurn = { self: 0, opp: 0 };
      rulesState.playerTurnCount = { self: 0, opp: 0 };
      resetTurnFlags('self');
      resetTurnFlags('opp');
      rulesState.whenPlayedWindows = { self: {}, opp: {} };
    }

    export function beginTurn(player) {
      rulesState.startingActiveDone = true;
      rulesState.turnPlayer = player;
      rulesState.turnNumber += 1;
      if (!rulesState.playerTurnCount) {
        rulesState.playerTurnCount = { self: 0, opp: 0 };
      }
      rulesState.playerTurnCount[player] = (rulesState.playerTurnCount[player] || 0) + 1;
      rulesState.phase = 'main';
      resetTurnFlags(player);
      activatePendingEffectsForTurn(rulesState, player);
    }
    
    export function endTurn(player) {
      // Pass + capture-phase +Turn both used to call this for the same
      // player. A second call after the turn already flipped reset the next
      // player's flags (including drewThisTurn) and hooked another draw.
      if (rulesState.turnPlayer !== player) {
        return rulesState.turnPlayer;
      }
      expirePendingEffectsForTurnEnd(rulesState, player);
      const next = player === 'self' ? 'opp' : 'self';
      rulesState.turnPlayer = next;
      rulesState.turnNumber += 1;
      if (!rulesState.playerTurnCount) {
        rulesState.playerTurnCount = { self: 0, opp: 0 };
      }
      rulesState.playerTurnCount[next] = (rulesState.playerTurnCount[next] || 0) + 1;
      rulesState.phase = 'main';
      resetTurnFlags(next);
      activatePendingEffectsForTurn(rulesState, next);
      return next;
    }
    
    function resetTurnFlags(player) {
      rulesState.flags[player] = { energyAttached: false, attackerAttacked: false, retreatedThisTurn: false, evolved: {}, supporterPlayed: false, lastSupporterName: '', abilitiesUsed: {}, turnAttackBonus: null, stadiumUsed: false, stadiumPlayed: false, drewThisTurn: false };
    }

    // Mark that the start-of-turn draw already happened for this player this
    // turn, so a duplicate rules-turn-began dispatch (two live hook sites, or a
    // re-render) cannot double-draw.
    export function markTurnDrawn(player) {
      if (rulesState.flags[player]) rulesState.flags[player].drewThisTurn = true;
      if (rulesState.lastAutoDrawTurn) {
        rulesState.lastAutoDrawTurn[player] = rulesState.turnNumber;
      }
    }

    // Mulligan execution gate: ensures the auto-reshuffle/redraw + bonus draw
    // runs at most once per game. Set true after the mulligan block executes.
    export function markMulligansResolved() {
      rulesState.mulligansResolved = true;
    }
    
    export function markEnergyAttached(player) {
      if (rulesState.flags[player]) rulesState.flags[player].energyAttached = true;
    }
    export function markSupporterPlayed(player, cardName = '') {
      if (rulesState.flags[player]) {
        rulesState.flags[player].supporterPlayed = true;
        if (cardName) rulesState.flags[player].lastSupporterName = cardName;
      }
    }
    
    // ── start-of-turn draw (taxonomy B: "Draw 1 at start of turn") ──────
    // Pure, DOM-free gate: should the turn-start player auto-draw exactly one
    // card? True only when rules are enabled, the draw hasn't happened yet this
    // turn, and there is at least one card left in the deck. The UI layer
    // (rules-bridge.js) calls the real draw() when this returns true.
    // Every turn draws, including turn 1 for the player going first (bonus
    // mulligan draws are handled separately).
    export function shouldAutoDrawAtTurnStart({
      enabled = true,
      drewThisTurn = false,
      deckCount = 0,
      turnNumber = 0,
      lastDrawnTurn = 0,
    } = {}) {
      if (turnNumber < 1) return false;
      if (lastDrawnTurn && Number(lastDrawnTurn) === Number(turnNumber)) return false;
      return Boolean(enabled) && !drewThisTurn && Number(deckCount) > 0;
    }

    // ── one Supporter per turn (taxonomy A2) ──────────────────────────
    // Pure, DOM-free gate: playing a Supporter is limited to one per turn.
    // Items are unlimited; Stadiums, Tools, and Special Supporters bypass
    // the limit entirely (Special Supporters may be played as many times as
    // their text allows).
    // cardType: supertype string ('Supporter', 'Item', 'Special Supporter', ...)
    // trainerType: optional TCGdex `trainerType` ('Supporter'), which some card
    //   shapes carry instead of subtypes.
    // subtypes: optional TCGdex subtypes array as fallback discriminator.
    export function supporterPlayGate({ cardType, trainerType = '', subtypes = [], supporterPlayed = false }) {
      const t = String(cardType || '').toLowerCase();
      const tr = String(trainerType || '').toLowerCase();
      const subs = (subtypes || []).map((s) => String(s).toLowerCase());
      const isSupporter =
        (t.includes('supporter') && !t.includes('special')) ||
        (tr.includes('supporter') && !tr.includes('special')) ||
        (subs.includes('supporter') && !subs.includes('special supporter'));
      if (!isSupporter) return { allowed: true };
      if (supporterPlayed) {
        return { allowed: false, reason: 'You already played a Supporter this turn (one per turn).' };
      }
      return { allowed: true };
    }
    // ── Stadium on the field (taxonomy E) ──────────────────────────
    // Both players share a single Stadium; playing a new one discards the
    // old one (the DOM/UI side already does that in update-stadium-card.js —
    // this is the *state* record so gates/effects can query it).
    // Pure, DOM-free. markStadiumPlayed stores { user, card } and returns
    // the previously-on-field object (or null) so the caller can announce
    // the replacement. Call it BEFORE updateStadiumCard discards the old card.
    export function markStadiumPlayed(user, card) {
      const previous = rulesState.stadium;
      rulesState.stadium = { user, card };
      // One Stadium per turn: recorded here (reset in resetTurnFlags) so the client's
      // legal-move enum and glow can honour the same gate the server enforces.
      const f = rulesState.flags[user];
      if (f) f.stadiumPlayed = true;
      return previous;
    }

    export function getStadium() {
      return rulesState.stadium;
    }

    // ── per-ability used-tracking (taxonomy C) ────────────────────
    // Pure, DOM-free replacement for the old img.__rulesAbilityUsed flag.
    // Abilities that may only be used once per turn record themselves here;
    // resetTurnFlags() clears the whole map each turn (startGame/beginTurn/
    // endTurn all call it), so no separate DOM-flag reset is required.
    // Keyed by a stable card identity so the same card on bench vs active, or
    // across client mirrors, maps to one slot.
    export function abilityKey(card) {
      if (!card) return 'unknown';
      if (card.cardId != null && card.cardId !== '') return `cardId:${card.cardId}`;
      // Each deck numbers its syncInstances from 0, so a card taken from the opponent needs its owner too.
      const owner = card.ownerId ? `${card.ownerId}:` : '';
      if (card.syncInstance != null) return `sync:${owner}${card.user ?? ''}_${card.syncInstance}`;
      if (card.id != null && card.id !== '') return `id:${card.id}`;
      const setNumber = card.number ?? card.set?.number ?? '';
      return `name:${card.name ?? 'unknown'}#${setNumber}`;
    }
    export function markAbilityUsed(player, card) {
      const f = rulesState.flags[player];
      if (f) f.abilitiesUsed[abilityKey(card)] = true;
    }
    export function abilityUsed(player, card) {
      return !!rulesState.flags[player]?.abilitiesUsed?.[abilityKey(card)];
    }

    // ── "When you play this Pokémon onto your Bench" trigger windows ──────
    // Distinct from abilitiesUsed: NOT cleared by resetTurnFlags, so it stays
    // consumed across future turns instead of re-arming every turn. Opening a
    // fresh window (played from hand again) and clearing on return-to-hand
    // are the only ways to reset it.
    export function openPlayedToBenchWindow(player, card) {
      const key = abilityKey(card);
      rulesState.whenPlayedWindows[player][key] = { turn: rulesState.turnNumber, used: false };
    }
    export function clearPlayedToBenchWindow(player, card) {
      delete rulesState.whenPlayedWindows[player]?.[abilityKey(card)];
    }
    export function canUsePlayedToBenchTrigger(player, card) {
      if (card?.abilityUsed === true) return false;
      const entry = rulesState.whenPlayedWindows[player]?.[abilityKey(card)];
      if (entry && !entry.used && entry.turn === rulesState.turnNumber) return true;
      // Under server authority the window is stamped on the card by the reducer
      // (`playedToBenchTurn`) because the legacy move body that opens the map
      // never runs; without this a just-benched Meowth ex read as already spent.
      return (
        card?.playedToBenchTurn != null &&
        card.playedToBenchTurn === rulesState.turnNumber
      );
    }
    export function consumePlayedToBenchTrigger(player, card) {
      const entry = rulesState.whenPlayedWindows[player]?.[abilityKey(card)];
      if (entry) entry.used = true;
    }

    /** Turn-scoped attack bonus from a once-per-turn ability (Torrential Heart, …). */
    export function setTurnAttackBonus(player, card, amount, { activeOnly = true } = {}) {
      const f = rulesState.flags[player];
      if (!f || !amount) return;
      f.turnAttackBonus = {
        sourceKey: abilityKey(card),
        amount,
        activeOnly,
      };
    }

    export function getTurnAttackBonus(player, attacker) {
      const bonus = rulesState.flags[player]?.turnAttackBonus;
      if (!bonus?.amount) return 0;
      if (bonus.activeOnly && abilityKey(attacker) !== bonus.sourceKey) return 0;
      return bonus.amount;
    }

    // ── per-stadium used-tracking (taxonomy E, once-per-turn) ─────────
    // A stadium's once-per-turn effect can only be used once per turn by
    // each player. Reset in resetTurnFlags (startGame/beginTurn/endTurn).
    export function markStadiumUsed(player) {
      const f = rulesState.flags[player];
      if (f) f.stadiumUsed = true;
    }
    export function stadiumUsed(player) {
      return !!rulesState.flags[player]?.stadiumUsed;
    }

    export function markAttacked(player) {
      if (rulesState.flags[player]) rulesState.flags[player].attackerAttacked = true;
      rulesState.phase = 'attack'; // attacking ends the turn (auto)
    }
    export function markEvolved(player, cardName) {
      const f = rulesState.flags[player];
      if (f) f.evolved[cardName] = true;
    }
    
    // ── action gating ────────────────────────────────────────────────────
    // Every free-form sim action flows through here when rules are enabled.
    export function canPerformAction({ user, action, zoneId, targetZoneId, initiator }) {
      if (!rulesState.enabled) return { allowed: true };
    
      const S = rulesState;
      const isYourTurn = user === S.turnPlayer;
    
      // during setup nobody acts except via the setup flow (e.g. setting starting active)
      if (S.phase === 'setup' || S.turnNumber === 0 || (!S.startingActiveDone && S.turnNumber < 1)) {
        if (action === 'moveCard' && targetZoneId === 'active') {
          return { allowed: true };
        }
        return { allowed: false, reason: 'Choose your Starting Active Pokémon before starting turn 1.' };
      }
      if (S.phase === 'ended') {
        return { allowed: false, reason: 'Game is over.' };
      }
    
      // spectating opponent's board: viewing is fine, moving is not
      const actingOnOwnBoard = user === initiator;
    
      switch (action) {
        case 'viewDeck':
          if (!isYourTurn && actingOnOwnBoard) {
            return { allowed: false, reason: "You can't look at your deck unless a card effect lets you." };
          }
          return { allowed: false, reason: "Deck is private — only card effects may search it." };
    
        case 'moveCard': {
          if (
            !isYourTurn &&
            !(
              targetZoneId === 'active' &&
              (S.phase === 'setup' || S.turnNumber === 0 || (!S.startingActiveDone && S.turnNumber < 1))
            )
          ) {
            return { allowed: false, reason: "It's not your turn." };
          }
          if (S.phase === 'attack') {
            return { allowed: false, reason: 'You already attacked — end your turn.' };
          }
          // energy attach once per turn is checked at attach time by canAttachEnergy
          return { allowed: true };
        }
    
        case 'attachEnergy':
          if (!isYourTurn) return { allowed: false, reason: "It's not your turn." };
          if (S.flags[user]?.energyAttached) {
            return { allowed: false, reason: 'Energy already attached this turn.' };
          }
          // The lock is defender-Active scoped ("Energy cards can't be attached
          // from your opponent's hand to the Defending Pokémon"), so a Bench
          // target stays legal. Callers without a target keep the safe block.
          if (
            pendingCantAttachEnergyFromHand(S, user) &&
            targetZoneId !== 'bench'
          ) {
            return { allowed: false, reason: "Energy can't be attached from hand to the Defending Pokémon (attack effect)." };
          }
          return { allowed: true };
    
        case 'playSupporter':
          if (!isYourTurn) return { allowed: false, reason: "It's not your turn." };
          if (S.flags[user]?.supporterPlayed) {
            return { allowed: false, reason: 'You already played a Supporter this turn (one per turn).' };
          }
          if (pendingCantPlaySupporter(S, user)) {
            return { allowed: false, reason: "You can't play Supporter cards during this turn (attack effect)." };
          }
          return { allowed: true };

        case 'playItem':
          if (!isYourTurn) return { allowed: false, reason: "It's not your turn." };
          if (pendingCantPlayItem(S, user)) {
            return { allowed: false, reason: "You can't play Item cards during this turn (attack effect)." };
          }
          return { allowed: true };
    
        case 'evolve':
          if (!isYourTurn) return { allowed: false, reason: "It's not your turn." };
          if (S.turnNumber <= 1 || (S.playerTurnCount && S.playerTurnCount[user] <= 1)) {
            return { allowed: false, reason: "Can't evolve on the first turn." };
          }
          if (pendingCantEvolveFromHand(S, user)) {
            return { allowed: false, reason: "You can't play Pokémon from your hand to evolve (attack effect)." };
          }
          return { allowed: true };
    
        case 'attack':
          if (!isYourTurn) return { allowed: false, reason: "It's not your turn." };
          if (S.turnNumber === 1) {
            return { allowed: false, reason: "The player going first can't attack on turn 1." };
          }
          if (S.flags[user]?.attackerAttacked) {
            return { allowed: false, reason: 'Already attacked this turn.' };
          }
          if (pendingCantAttack(S, user)) {
            return { allowed: false, reason: "This Pokémon can't attack during this turn (attack effect)." };
          }
          return { allowed: true };
    
        case 'retreat':
          if (!isYourTurn) return { allowed: false, reason: "It's not your turn." };
          if (S.flags[user]?.retreatedThisTurn) {
            return { allowed: false, reason: 'Already retreated this turn.' };
          }
          if (S.flags[user]?.attackerAttacked) {
            return { allowed: false, reason: "Can't retreat after attacking." };
          }
          if (pendingCantRetreat(S, user)) {
            return { allowed: false, reason: "The Active Pokémon can't retreat during this turn (attack effect)." };
          }
          return { allowed: true };
    
        default:
          return { allowed: true };
      }
    }
    
    // Gate for MANUAL (button/keybind/drag) deck & hand<->deck actions.
    // Parsed card-effect flows (setup draws, Iono, stadium effects, etc.) call
    // the shared action functions directly and never pass through here.
    // Returns { allowed } or { allowed: false, reason }.
    export function manualDeckActionAllowed(action) {
      if (!rulesState.enabled) return { allowed: true };
      switch (action) {
        case 'viewDeck':
          return canPerformAction({ user: null, action: 'viewDeck' });
        case 'draw':
          return { allowed: false, reason: 'Drawing is locked — only card effects may draw for you.' };
        case 'shuffleDeck':
          return { allowed: false, reason: 'The deck is locked — only card effects may shuffle it.' };
        case 'moveToDeck':
          return { allowed: false, reason: 'The deck is locked — only card effects may place cards into it.' };
        case 'switchWithDeck':
          return { allowed: false, reason: 'The deck is locked — only card effects may swap cards with it.' };
        case 'discardAndDraw':
          return { allowed: false, reason: 'The deck is locked — discarding to draw is only via card effects.' };
        case 'shuffleAndDraw':
          return { allowed: false, reason: 'The deck is locked — shuffling your hand in is only via card effects.' };
        case 'shuffleBottomAndDraw':
          return { allowed: false, reason: 'The deck is locked — shuffling your hand in is only via card effects.' };
        case 'deckToBench':
          return { allowed: false, reason: 'The deck is locked — only card effects may put a card onto your Bench.' };
        case 'benchToHand':
          return { allowed: false, reason: 'Bench Pokémon can only return to hand through a card effect.' };
        default:
          return { allowed: true };
      }
    }
    
    export function isRulesEnabled() {
      return rulesState.enabled;
    }
    
    // persistence for the toggle
    export function persistRulesEnabled() {
      try {
        if (typeof localStorage !== 'undefined') {
          localStorage.setItem(RULES_STORAGE_KEY, rulesState.enabled ? '1' : '0');
        }
      } catch {
        // Storage can be blocked (private window): the toggle then lasts for this page only.
      }
    }
    export function loadRulesEnabled() {
      try {
        if (typeof localStorage !== 'undefined') {
          const stored = localStorage.getItem(RULES_STORAGE_KEY);
          // Rules mode is ON by default; only an explicitly stored '0' keeps it off.
          rulesState.enabled = stored === null ? true : stored === '1';
        }
      } catch {
        // Storage can be blocked (private window): the current value stands.
      }
      return rulesState.enabled;
    }
    