// Evolution legality: a Pokémon can't evolve (1) on either player's first
// turn of the game, (2) the same turn it was played to the bench/active,
// (3) twice in one turn. Rare Candy skips stage 1.

import {
  rulesState,
  getStadium,
  ensureCardData,
  cardDataCache,
  fetchCardDetail,
  fetchTcgdexJson,
} from './rules-state.mjs';
import { tcgdexApiUrl } from '../../tcgdex/tcgdex-url.mjs';
import {
  getStadiumEvolutionSpeed,
  stadiumAllowsSameTurnMegaEvolution,
  stadiumAllowsSameTurnTeraEvolution,
  stadiumKeepsTurnOnMegaEvolve,
} from './stadium-effects.mjs';
import {
  isModernMegaCard,
  isLegacyMegaCard as isLegacyMegaOrPrimalCard,
  isHomebrewMegaCard,
} from './card-classify.mjs';
import { isBabyEvolution } from './baby-rule.mjs';
import { formMismatchReason, formsAllowEvolution } from './pokemon-forms.mjs';
import { isHomebrewMegaSignal } from './hybrid-trainer.mjs';
import { isHomebrewVCard, isHomebrewVmaxCard, isHomebrewVstarCard } from './card-classify.mjs';

export const STAGE1_EVOLVES_FROM = new Map([
  ['piloswine', 'swinub'],
  ['haunter', 'gastly'],
  ['charmeleon', 'charmander'],
  ['wartortle', 'squirtle'],
  ['ivysaur', 'bulbasaur'],
  ['metang', 'beldum'],
  ['dragonair', 'dratini'],
  ['pupitar', 'larvitar'],
  ['shelgon', 'bagon'],
  ['gabite', 'gible'],
  ['zweilous', 'deino'],
  ['machoke', 'machop'],
  ['graveler', 'geodude'],
  ['kadabra', 'abra'],
  ['kirlia', 'ralts'],
  ['drakloak', 'dreepy'],
  ['arctibax', 'frigibax'],
  ['floragato', 'sprigatito'],
  ['crocalor', 'fuecoco'],
  ['quaxwell', 'quaxly'],
  ['thwackey', 'grookey'],
  ['raboot', 'scorbunny'],
  ['drizzile', 'sobble'],
  ['dartrix', 'rowlet'],
  ['torracat', 'litten'],
  ['brionne', 'popplio'],
  ['luxio', 'shinx'],
  ['flaaffy', 'mareep'],
  ['marill', 'azurill'],
  ['chansey', 'happiny'],
  ['roselia', 'budew'],
  ['chimecho', 'chingling'],
  ['sudowoodo', 'bonsly'],
  ['mr. mime', 'mime jr.'],
  ['snorlax', 'munchlax'],
  ['lucario', 'riolu'],
  ['mantine', 'mantyke'],
  ['electabuzz', 'elekid'],
  ['magmar', 'magby'],
  ['pikachu', 'pichu'],
  ['clefairy', 'cleffa'],
  ['jigglypuff', 'igglybuff'],
  ['togetic', 'togepi'],
  ['wobbuffet', 'wynaut'],
  ['nidorino', 'nidoran♂'],
  ['nidorina', 'nidoran♀'],
  ['gloom', 'oddish'],
  ['poliwhirl', 'poliwag'],
  ['weepinbell', 'bellsprout'],
  ['magneton', 'magnemite'],
  ['rhydon', 'rhyhorn'],
  ['seadra', 'horsea'],
  ['porygon2', 'porygon'],
  ['bayleef', 'chikorita'],
  ['quilava', 'cyndaquil'],
  ['croconaw', 'totodile'],
  ['skiploom', 'hoppip'],
  ['vibrava', 'trapinch'],
  ['sealeo', 'spheal'],
  ['grotle', 'turtwig'],
  ['monferno', 'chimchar'],
  ['prinplup', 'piplup'],
  ['staravia', 'starly'],
  ['servine', 'snivy'],
  ['pignite', 'tepig'],
  ['dewott', 'oshawott'],
  ['quilladin', 'chespin'],
  ['braixen', 'fennekin'],
  ['frogadier', 'froakie'],
  ['doublade', 'honedge'],
  ['tinkatuff', 'tinkatink'],
  ['houndoom', 'houndour'],
  ['manectric', 'electrike'],
  ['lairon', 'aron'],
]);

/**
 * Normalizes a Pokémon name for EVOLUTION matching (p.21 + App. 9/13):
 * - Level is not part of the name: `Gengar`, `Gengar LV.43` and `Gengar LV.X`
 *   are one species.
 * - `VMAX`/`VSTAR` collapse to `V`, never disappear: `Lapras VMAX` === `Lapras
 *   V` but !== `Lapras` (a VMAX can only evolve from a V).
 * - `ex`/`GX` are stripped — species identity ignores those suffixes.
 * - Owner/form words (`Alolan Meowth`, `Rocket's Meowth`) and `Team Plasma`
 *   are preserved (App. 2/14/27), accents folded.
 *
 * This is deliberately NOT the same as `deck-validation.mjs`'s
 * `officialCardName`: the 4-copy limit keeps `ex`/`V`/`GX`/form suffixes
 * because they ARE part of the name for that rule, while stripping the
 * `Team Plasma ` prefix. Level stripping is the shared part.
 */
export function cleanPokemonName(name) {
  if (!name) return '';
  return String(name)
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    // Level marker ("LV.43", "LV. X") is not part of the name.
    .replace(/\blv\.\s*(?:x|\d+)\b/gi, '')
    // VMAX/VSTAR are V for evolution matching — keep the V, don't erase it.
    .replace(/\b(?:vmax|vstar)\b/gi, 'v')
    // ex/GX are not species identity.
    .replace(/\b(?:ex|gx)\b/gi, '')
    .replace(/[^a-z0-9]/g, '');
}

/**
 * Checks whether two Pokémon names refer to the same base species
 * (e.g. "Charmeleon" matches "Charmeleon ex", "Litten" matches "Litten ex").
 */
export function pokemonNamesMatch(a, b) {
  const normA = cleanPokemonName(a);
  const normB = cleanPokemonName(b);
  if (!normA || !normB) return false;
  return normA === normB;
}

// A homebrew Pokémon V's "V" is its Rule Box, not part of its species: the custom set's V cards
// are Basics and Evolutions of the plain line (Gyarados V, customhb-616, evolves from Magikarp),
// and its Evolutions name the plain species (Gyarados ex, customhb-507, evolves from Gyarados;
// Mega Zeraora ex, customhb-521, from Zeraora, which the set prints only as Zeraora V). A printed
// Pokémon V keeps the V in its name (compendium 798).
const V_SUFFIX = /\s+v$/i;

/** The names an Evolution card's "Evolves from" may give for this Pokémon (its top card). */
export function evolutionNamesOf(card) {
  const name = String(card?.name ?? '').trim();
  if (!name) return [];
  if (!V_SUFFIX.test(name) || !isHomebrewVCard(card)) return [name];
  return [name, name.replace(V_SUFFIX, '')];
}

/**
 * Whether `evolution` evolves from `base` by name: its "Evolves from" names `base`, or it is a
 * homebrew VMAX of `base`'s species (isSameNameHomebrewEvolution). Stage order is the caller's.
 */
export function evolvesFromPokemon(evolution, base) {
  if (isSameNameHomebrewEvolution(evolution, base)) return true;
  const from = evolution?.evolvesFrom;
  if (!from) return false;
  return evolutionNamesOf(base).some((name) => pokemonNamesMatch(from, name));
}

/**
 * Whether `evolution` may go onto `base` (the top card) by name and stage, as the from-hand gate
 * reads it before its timing checks. For the effects that put an Evolution from the deck onto a
 * Pokémon: the name match alone folds VSTAR/VMAX to V and drops ex, so a Charizard VMAX would
 * read as evolving from a Charizard VSTAR.
 */
export function evolvesOnto(evolution, base) {
  if (isSameNameHomebrewEvolution(evolution, base)) return true;
  return evolvesFromPokemon(evolution, base) && !evolutionStepBlockReason(base, evolution);
}

export async function resolveStage1EvolvesFrom(stage1Name) {
  if (!stage1Name) return null;
  const key = stage1Name.toLowerCase();
  if (STAGE1_EVOLVES_FROM.has(key)) return STAGE1_EVOLVES_FROM.get(key);
  const cleanKey = cleanPokemonName(stage1Name);
  if (cleanKey && STAGE1_EVOLVES_FROM.has(cleanKey)) return STAGE1_EVOLVES_FROM.get(cleanKey);

  if (cardDataCache) {
    for (const [, data] of cardDataCache) {
      if (data?.name && (data.name.toLowerCase() === key || pokemonNamesMatch(data.name, stage1Name)) && data.evolvesFrom) {
        const base = data.evolvesFrom.toLowerCase();
        STAGE1_EVOLVES_FROM.set(key, base);
        if (cleanKey) STAGE1_EVOLVES_FROM.set(cleanKey, base);
        return base;
      }
    }
  }

  if (typeof fetch === 'function' && typeof fetchCardDetail === 'function') {
    try {
      // The printed name first: the search matches "Dark Dragonair" but not "darkdragonair".
      // The cleaned name second, for printings whose TCGdex name differs in punctuation or case.
      for (const searchName of new Set([key.trim(), cleanKey].filter(Boolean))) {
        const list = await fetchTcgdexJson(tcgdexApiUrl(`/cards?name=${encodeURIComponent(searchName)}`));
        // The search is a substring match: "corvisquire" lists "Hop's Corvisquire" (evolves from
        // Hop's Rookidee) first. Only a card named like the Stage 1 may answer for it.
        const sameName = Array.isArray(list)
          ? list.find((entry) => entry?.id && pokemonNamesMatch(entry.name, stage1Name))
          : null;
        if (!sameName) continue;
        const detail = await fetchCardDetail(sameName.id);
        const from = detail?.evolveFrom || detail?.evolvesFrom;
        if (from) {
          const base = String(from).toLowerCase();
          STAGE1_EVOLVES_FROM.set(key, base);
          if (cleanKey) STAGE1_EVOLVES_FROM.set(cleanKey, base);
          return base;
        }
        break;
      }
    } catch {
      // Offline or TCGdex miss: the caller treats null as "cannot resolve".
    }
  }
  return null;
}

/**
 * Stamps `evolvesFromBase` (the Basic) on an enriched Stage 2 card. A Stage 2 only names its
 * Stage 1, so the Basic needs the Stage 1's own lookup. Leaves the card alone when unresolved.
 */
export async function stampEvolvesFromBase(card) {
  if (!card || card.evolvesFromBase || !card.evolvesFrom) return card;
  if (normalizeStage(card.stage) !== 'Stage 2') return card;
  const base = await resolveStage1EvolvesFrom(String(card.evolvesFrom));
  if (base) card.evolvesFromBase = base;
  return card;
}

export function getCardInstanceId(card) {
  if (!card || typeof card !== 'object') return null;
  if (card.cardId) return String(card.cardId);
  if (card.uuid) return String(card.uuid);
  if (card.syncInstance != null) return `sync:${card.ownerId ? `${card.ownerId}:` : ''}${card.syncInstance}`;
  if (card.image?.dataset?.cardId) return String(card.image.dataset.cardId);
  return null;
}

export async function canEvolve(
  player,
  baseCardInPlay,
  evolutionCardInHand,
  wasPlayedThisTurn,
  options = {}
) {
  if (!rulesState.enabled) return { allowed: true };

  const isFirstTurnForPlayer =
    rulesState.turnNumber <= 1 ||
    (rulesState.playerTurnCount &&
      (rulesState.playerTurnCount[player] < 1 ||
        (rulesState.turnPlayer === player && rulesState.playerTurnCount[player] <= 1)));

  if (isFirstTurnForPlayer) {
    return { allowed: false, reason: "Can't evolve on the first turn." };
  }

  // Stadium evolution-speed modifier ("as if it had been in play for 1
  // more turn") relaxes the just-played gate; "costs N less Energy" is
  // surfaced as `costReduce` for the cost layer (no live charge site yet).
  // `bypassJustEvolvedGate` is Grand Tree's own printed exception: "If that
  // Pokémon was evolved in this way, [you] may search... evolve it [again]"
  // — the card explicitly allows chaining a Stage 2 evolve onto a Pokémon
  // that evolved into Stage 1 earlier THIS SAME activation, skipping both
  // the just-played and already-evolved-this-turn gates for that one
  // chained step (the Stage 1 placed a moment ago counts as just played). The
  // first step's Basic is still gated: the client calls without the bypass there.
  const evoSpeed = getStadiumEvolutionSpeed(player, baseCardInPlay);
  const bypassJustEvolvedGate = Boolean(options.bypassJustEvolvedGate);
  // Evolution-speed Stadiums (Forest of Vitality) also allow a second evolution this turn
  // (Basic → Stage 1 → Stage 2); a type filter must hold for the evolution card too.
  const evolutionTypes = (evolutionCardInHand.types || []).map((t) => String(t).toLowerCase());
  // Ange Floette: a Pokémon that evolved this turn (its top card came in this turn, so it is not a
  // Basic) may Mega Evolve on that turn too.
  const evolvedBefore = Boolean(wasPlayedThisTurn) && (normalizeStage(baseCardInPlay?.stage) || 'Basic') !== 'Basic';
  const megaRelaxes =
    stadiumAllowsSameTurnMegaEvolution(getStadium()?.card, { evolution: evolutionCardInHand, evolvedThisTurn: evolvedBefore }) ||
    // Area Zero Underdepths: the same permission for a Tera card.
    stadiumAllowsSameTurnTeraEvolution(getStadium()?.card, { evolution: evolutionCardInHand, evolvedThisTurn: evolvedBefore });
  const stadiumRelaxes =
    megaRelaxes ||
    (evoSpeed.relaxTurnGate &&
      (!evoSpeed.typeFilter || !evolutionTypes.length || evolutionTypes.includes(evoSpeed.typeFilter)));
  await ensureCardData(baseCardInPlay);
  await ensureCardData(evolutionCardInHand);

  if (wasPlayedThisTurn && !stadiumRelaxes && !bypassJustEvolvedGate) {
    return { allowed: false, reason: "That Pokémon was just played this turn — it can't evolve yet." };
  }

  // stage chain check: evolution must be exactly the next stage (or a
  // legal Rare Candy jump from Basic to Stage 2)
  const evoStage = normalizeStage(evolutionCardInHand.stage);
  const sameNameVmax = isSameNameHomebrewEvolution(evolutionCardInHand, baseCardInPlay);
  // A card in hand that has no valid stage (e.g. a misclassified Energy
  // card) is not a Pokémon evolution — reject it instead of silently
  // defaulting to 'Stage 1' and mis-evaluating the stage chain.
  if (!evoStage && !sameNameVmax) {
    return {
      allowed: false,
      reason: `${evolutionCardInHand.name} is not a Pokémon evolution card (no valid stage).`,
    };
  }

  const evolvesFrom = String(evolutionCardInHand.evolvesFrom || '').toLowerCase();
  const baseName = String(baseCardInPlay.name || '').toLowerCase();
  const rareCandyJump = isRareCandyJump(baseCardInPlay, evolutionCardInHand);
  const isRareCandy = Boolean(options.isRareCandy);
  // A Basic played onto the Baby it "Evolves into" is an Evolution card (baby-rule.mjs).
  const babyEvolution = evoStage === 'Basic' && isBabyEvolution(baseCardInPlay, evolutionCardInHand);

  if (sameNameVmax && !isRareCandy) {
    // Stage and evolvesFrom checks do not apply; the gates below do.
  } else if (isRareCandy) {
    if (!rareCandyJump) {
      return {
        allowed: false,
        reason: "Rare Candy can only evolve a Basic Pokémon into a Stage 2 Pokémon.",
      };
    }
    // Evolution line verification for Rare Candy
    const evolvesFromBase = String(evolutionCardInHand.evolvesFromBase || '').toLowerCase();
    const stage1Base = evolvesFrom ? await resolveStage1EvolvesFrom(evolvesFrom) : null;
    const baseNames = evolutionNamesOf(baseCardInPlay);
    const namesBase = (from) => Boolean(from) && baseNames.some((name) => pokemonNamesMatch(from, name));
    const matchesLine =
      !evolvesFrom ||
      namesBase(evolvesFrom) ||
      namesBase(evolvesFromBase) ||
      namesBase(stage1Base) ||
      stage1Base === null; // graceful fallback if stage 1 cannot be resolved offline

    if (!matchesLine) {
      const parentLine = stage1Base ? ` (which evolves from ${stage1Base})` : '';
      return {
        allowed: false,
        reason: `${evolutionCardInHand.name} evolves from ${evolutionCardInHand.evolvesFrom}${parentLine}, not ${baseCardInPlay.name}.`,
      };
    }
    if (!formsAllowEvolution(evolutionCardInHand, baseCardInPlay, { rareCandy: true })) {
      return { allowed: false, reason: formMismatchReason(evolutionCardInHand, baseCardInPlay) };
    }
  } else if (!babyEvolution) {
    // Normal evolution without Rare Candy
    if (evolvesFrom && baseName && !evolvesFromPokemon(evolutionCardInHand, baseCardInPlay)) {
      return {
        allowed: false,
        reason: `${evolutionCardInHand.name} evolves from ${evolutionCardInHand.evolvesFrom}, not ${baseCardInPlay.name}.`,
      };
    }
    if (!formsAllowEvolution(evolutionCardInHand, baseCardInPlay)) {
      return { allowed: false, reason: formMismatchReason(evolutionCardInHand, baseCardInPlay) };
    }

    if (!rareCandyJump) {
      const stepReason = evolutionStepBlockReason(baseCardInPlay, evolutionCardInHand);
      if (stepReason) {
        return { allowed: false, reason: stepReason };
      }
    }
  }

  // once per turn per card instance — Grand Tree's chained Stage 2 step is
  // the one printed exception (see bypassJustEvolvedGate above).
  if (!bypassJustEvolvedGate && !stadiumRelaxes) {
    const instanceId = getCardInstanceId(baseCardInPlay);
    if (instanceId && rulesState.flags[player]?.evolved?.[instanceId]) {
      return { allowed: false, reason: 'Already evolved that Pokémon this turn.' };
    }
    const cleanBase = cleanPokemonName(baseName);
    if (
      !instanceId &&
      (rulesState.flags[player]?.evolved?.[baseName] ||
        (cleanBase && rulesState.flags[player]?.evolved?.[cleanBase]))
    ) {
      return { allowed: false, reason: 'Already evolved that Pokémon this turn.' };
    }
    if (Array.isArray(baseCardInPlay.attachedCards)) {
      for (const sub of baseCardInPlay.attachedCards) {
        const subId = getCardInstanceId(sub);
        if (subId && rulesState.flags[player]?.evolved?.[subId]) {
          return { allowed: false, reason: 'Already evolved that Pokémon this turn.' };
        }
      }
    }
  }

  return { allowed: true, costReduce: evoSpeed.costReduce };
}

// Stage strings vary by source: local card data uses 'Stage 1' while
// Homebrew VMAX and VSTAR (card-classify.mjs) evolve from any Pokémon in play that shares their name
// once the V/VMAX/VSTAR/ex/GX (or hyphenated -EX/-GX) suffix is dropped: Single Strike Urshifu VMAX goes onto any Single Strike
// Urshifu (plain, V, ex or VMAX). It skips the stage chain; the turn gates still apply.
//
// Deoxys's four formes are separate Basic cards (plain "Deoxys", "Speed Forme Deoxys"…) that all
// count as Deoxys for its V line: ptcg-log_public_1_20261217-223138 (game 14, n=95/96) refused
// Deoxys VMAX (customhb-1286) onto Speed Forme Deoxys (customhb-582).
const DEOXYS_FORME = /^(?:(?:normal|attack|defense|speed)\s+forme\s+)?deoxys(?:\s+\(?(?:normal|attack|defense|speed)\s+forme\)?)?$/;

const speciesKey = (card) => {
  const species = String(card?.name ?? '')
    .trim()
    .toLowerCase()
    .replace(/(?:\s+(?:vmax|vstar|v|ex|gx)|-(?:ex|gx))$/, '');
  return DEOXYS_FORME.test(species) ? 'deoxys' : species;
};

export function isSameNameHomebrewEvolution(evolutionCard, baseCard) {
  if (!isHomebrewVmaxCard(evolutionCard) && !isHomebrewVstarCard(evolutionCard)) return false;
  const species = speciesKey(evolutionCard);
  return species !== '' && species === speciesKey(baseCard);
}

// Stage strings vary by source: local card data uses 'Stage 1' while
// TCGdex can return 'Stage1' (no space, and case can differ). Canonicalize to the
// 'Basic' | 'Stage 1' | 'Stage 2' | 'BREAK' | 'VMAX' | 'VSTAR' | 'LV.X' forms
// used by the stage-order check (compendium ids 798, 795, 1168, 773), plus the
// homebrew MEGAHB / TERAHB / VMAXHB / VSTARHB tokens.
export function normalizeStage(stage) {
  const s = String(stage || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  if (s === 'basic' || s.startsWith('basic')) return 'Basic';
  if (s === 'stage1' || s.startsWith('stage1')) return 'Stage 1';
  if (s === 'stage2' || s.startsWith('stage2')) return 'Stage 2';
  if (s === MEGAHB.toLowerCase()) return MEGAHB;
  if (s === TERAHB.toLowerCase()) return TERAHB;
  if (s === VMAXHB.toLowerCase()) return VMAXHB;
  if (s === VSTARHB.toLowerCase()) return VSTARHB;
  if (s === 'mega' || s.startsWith('mega')) return 'Stage 1';
  // BREAK Evolution is an Evolution (not Basic); it keeps the previous
  // Evolution's stats and attacks (see pokemon-in-play.mjs).
  if (s === 'break' || s.startsWith('break')) return 'BREAK';
  // VMAX/VSTAR evolve from the Basic Pokémon V; LV.X ("LEVEL-UP") levels up
  // the same-named Pokémon (DP-era). All three are Evolution Pokémon, never
  // Basics, so they can't be played from hand onto an empty Bench spot.
  if (s === 'vmax' || s.startsWith('vmax')) return 'VMAX';
  if (s === 'vstar' || s.startsWith('vstar')) return 'VSTAR';
  if (s === 'levelup' || s === 'lvx' || s.startsWith('levelup')) return 'LV.X';
  return null;
}

// The homebrew set's MEGA stage (cardback stage 3; custom-set-schema.mjs
// stamps it on load): a Stage 3 that evolves from its named Pokémon whatever
// that one's stage. Its own token so TCGdex's legacy "MEGA" ("M <Name>-EX",
// read as Stage 1 above) keeps its behaviour.
export const MEGAHB = 'MEGAHB';

// The homebrew set's Tera stage (cardback stage 4; stamped the same way): a
// MEGAHB's placement, with the ordinary evolution timing gates.
export const TERAHB = 'TERAHB';

// The homebrew set's VMAX stage (stamped from the "vmax" layout by custom-set-schema.mjs): placed like
// MEGAHB/TERAHB, so a VMAX on a Stage 2 outranks it as the stack's top card instead of reading as Stage 1.
export const VMAXHB = 'VMAXHB';

// The homebrew set's VSTAR stage (stamped from the "vstar" layout): placed exactly like VMAXHB.
export const VSTARHB = 'VSTARHB';

const NUMBERED_STAGES = ['Basic', 'Stage 1', 'Stage 2'];

// Whether `evoStage` is one evolution step onto a Pokémon of `baseStage`
// (both normalized). The evolvesFrom name check is the caller's.
export function isNextStage(baseStage, evoStage) {
  const baseIdx = NUMBERED_STAGES.indexOf(baseStage);
  if (evoStage === MEGAHB || evoStage === TERAHB || evoStage === VMAXHB || evoStage === VSTARHB) return baseIdx >= 0;
  const evoIdx = NUMBERED_STAGES.indexOf(evoStage);
  return evoIdx >= 0 && evoIdx === baseIdx + 1;
}

// Rank of each stage for stack ordering (which card is the "top" evolution).
// VMAX/VSTAR sit directly on a Basic (rank 1 like Stage 1); BREAK and LV.X
// sit on top of a completed Stage 1/Stage 2 line (rank 3), and so do the
// homebrew MEGAHB/TERAHB/VMAXHB/VSTARHB stages, which go onto any numbered stage.
export const STAGE_RANK = {
  Basic: 0,
  'Stage 1': 1,
  VMAX: 1,
  VSTAR: 1,
  'Stage 2': 2,
  BREAK: 3,
  'LV.X': 3,
  [MEGAHB]: 3,
  [TERAHB]: 3,
  [VMAXHB]: 3,
  [VSTARHB]: 3,
};

// Sea of Nothingness: "Special Conditions are not removed when the Pokémon evolves
// or devolves." Pure predicate over the Stadium's printed text (design 075 slice 10);
// stadium-effects' isStadiumStatusPersistsOnEvolve delegates here.
export function persistsConditionsOnEvolve(stadium) {
  const text = String(stadium?.text ?? stadium?.effect ?? stadium?.cardText ?? '').toLowerCase();
  return /special conditions are not removed/.test(text) && /evolve|devolve/.test(text);
}

// Ruling 1798: the WotC-era "Unown V" (Neo Destiny) is an Unown *letter*, not
// a Pokémon V — a bare name suffix never qualifies a base for VMAX/VSTAR.
// Subtype data (TCGdex 'V'/'VMAX'/'VSTAR'/'V-UNION') is authoritative.
function isPokemonVBase(card) {
  const subs = (card?.subtypes || [])
    .map((s) => String(s).toLowerCase().replace(/[^a-z0-9]/g, ''));
  if (subs.includes('v') || subs.includes('vmax') || subs.includes('vstar') || subs.includes('vunion')) {
    return true;
  }
  const name = String(card?.name || '').trim();
  if (/^unown\b/i.test(name)) return false;
  return /(?:^|\s)v(?:star|max|-?union)?$/i.test(name);
}

/**
 * One-stage evolution check shared by canEvolve and the reducer's evolve
 * legality (compendium ids 798, 795, 1168, 773, 1798). Returns a block
 * reason string or null when `evo` may evolve `base` by stage alone
 * (the evolvesFrom name check is the caller's job).
 *  - Stage 1 needs a Basic base; Stage 2 needs a Stage 1 base.
 *  - VMAX/VSTAR need a Basic base that is a Pokémon V.
 *  - BREAK needs a Basic/Stage 1/Stage 2 base.
 *  - LV.X needs a non-LV.X base with the same species name.
 *  - Homebrew MEGAHB/TERAHB/VMAXHB/VSTARHB need a Basic/Stage 1/Stage 2 base (isNextStage).
 *  - A stage-less card with an evolvesFrom (TCGdex Pokémon-GX) is treated as
 *    one step past the base it lands on (the name check still gates it).
 */
export function evolutionStepBlockReason(base, evo) {
  const baseStage = normalizeStage(base?.stage) || 'Basic';
  let evoStage = normalizeStage(evo?.stage);
  if (!evoStage) {
    if (!evo?.evolvesFrom) {
      return `${evo?.name || 'That card'} is not an Evolution Pokémon.`;
    }
    const inferred = { Basic: 'Stage 1', 'Stage 1': 'Stage 2' }[baseStage] || null;
    if (!inferred) {
      return `${evo.name} can't evolve from ${baseStage}.`;
    }
    evoStage = inferred;
  }
  const mismatch = (need) =>
    `${evo.name} evolves only from ${need}, not from a ${baseStage} Pokémon.`;
  if (evoStage === 'Basic') {
    return `${evo.name} is not an Evolution Pokémon.`;
  }
  switch (evoStage) {
    case MEGAHB:
    case TERAHB:
    case VMAXHB:
    case VSTARHB:
      return isNextStage(baseStage, evoStage) ? null : mismatch('a Basic, Stage 1 or Stage 2 Pokémon');
    case 'Stage 1':
      return baseStage === 'Basic' ? null : mismatch('a Basic Pokémon');
    case 'Stage 2':
      return baseStage === 'Stage 1' ? null : mismatch('a Stage 1 Pokémon');
    case 'VMAX':
    case 'VSTAR':
      if (baseStage !== 'Basic' || !isPokemonVBase(base)) {
        return `${evo.name} evolves only from a Pokémon V.`;
      }
      return null;
    case 'BREAK':
      return ['Basic', 'Stage 1', 'Stage 2'].includes(baseStage)
        ? null
        : mismatch('a Basic, Stage 1 or Stage 2 Pokémon');
    case 'LV.X': {
      if (baseStage === 'LV.X') return `${evo.name} can't level up a LV.X Pokémon.`;
      const baseName = cleanPokemonName(base?.name || '');
      const evoName = cleanPokemonName(evo?.name || '');
      if (!baseName || !evoName || baseName !== evoName) {
        return `${evo.name} can only level up ${String(evo?.name || '').replace(/\s*lv\.?\s*x\b/i, '').trim()}.`;
      }
      return null;
    }
    default:
      return null;
  }
}

// Rare Candy: Basic -> Stage 2 directly (item, so it also needs the item
// to be playable — the item rules are handled by trainer guidance)
export function isRareCandyJump(baseCardInPlay, evolutionCardInHand) {
  const baseStage = normalizeStage(baseCardInPlay.stage) || 'Basic';
  return baseStage === 'Basic' && normalizeStage(evolutionCardInHand.stage) === 'Stage 2';
}

export function markEvolvedThisTurn(player, targetCardOrName) {
  const f = rulesState.flags[player];
  if (!f) return;
  const instanceId = getCardInstanceId(targetCardOrName);
  if (instanceId) {
    f.evolved[instanceId] = true;
  } else if (typeof targetCardOrName === 'string') {
    f.evolved[targetCardOrName.toLowerCase()] = true;
    const clean = cleanPokemonName(targetCardOrName);
    if (clean) f.evolved[clean] = true;
  } else if (targetCardOrName?.name) {
    f.evolved[targetCardOrName.name.toLowerCase()] = true;
    const clean = cleanPokemonName(targetCardOrName.name);
    if (clean) f.evolved[clean] = true;
  }
  if (
    targetCardOrName &&
    typeof targetCardOrName === 'object' &&
    Array.isArray(targetCardOrName.attachedCards)
  ) {
    for (const sub of targetCardOrName.attachedCards) {
      const subId = getCardInstanceId(sub);
      if (subId) f.evolved[subId] = true;
    }
  }
}

// Generation 6 (XY, 2015) Mega Evolution / Primal Reversion turn-end rule:
// playing an "M <Name>-EX" or "Primal <Name>-EX" card from hand to evolve a
// Pokémon-EX in play ends the turn immediately, UNLESS the matching
// "<Name> Spirit Link" Trainer card is already attached to that Pokémon.
// Legacy naming only ("M "/"Primal " prefix) — the modern (2025+) "Mega
// <Name> ex" line uses a different, unrelated mechanic and must NOT trigger
// this turn-end. The two predicates live in card-classify.mjs now (rulebook
// 30c Phase 0) and are re-exported for existing importers.
export { isModernMegaCard, isLegacyMegaOrPrimalCard };

// Spirit Link cards are named "<Species> Spirit Link" and attach to the
// Basic/EX Pokémon they cover. Match on the evolving card's base species
// name (its "M "/"Primal "/"Mega " prefix and EX suffix stripped) against every
// attached card's name. The homebrew "Mega Signal" Tool is a universal link: it covers any Mega.
export function hasMatchingSpiritLink(baseCardInPlay, evolvingCardName) {
  const attached = Array.isArray(baseCardInPlay?.attachedCards)
    ? baseCardInPlay.attachedCards
    : [];
  if (attached.some(isHomebrewMegaSignal)) return true;
  const baseSpecies = cleanPokemonName(
    String(evolvingCardName || '').replace(/^(?:m|primal|mega)\s+/i, '')
  );
  if (!baseSpecies) return false;
  return attached.some((c) => {
    const n = String(c?.name || '').toLowerCase().trim();
    if (!n.endsWith('spirit link')) return false;
    return cleanPokemonName(n.replace(/\s*spirit link\s*$/i, '')) === baseSpecies;
  });
}

// True when evolving `evolvingCard` onto `baseCardInPlay` must end the
// turn immediately per the Gen 6 Mega Evolution / Primal Reversion rule
// (legacy "M <Name>-EX" / "Primal" cards and homebrew Megas).
export function requiresTurnEndOnEvolve(evolvingCard, baseCardInPlay, stadiumCard = null) {
  if (!isLegacyMegaOrPrimalCard(evolvingCard) && !isHomebrewMegaCard(evolvingCard)) return false;
  if (hasMatchingSpiritLink(baseCardInPlay, evolvingCard?.name)) return false;
  // Ange Floette: "If a player Mega Evolves their Pokémon while this Stadium is in play, that
  // player's turn does not end."
  if (stadiumKeepsTurnOnMegaEvolve(stadiumCard)) return false;
  return true;
}

// Playing a Pokémon from hand onto Active/Bench (not evolving onto one
    // already in play) is limited to Basic stage. Restored Pokémon (Fossil
    // items only), BREAK Evolution cards and V-UNION pieces are never played
    // from hand, so reject their stage markers too.
    export async function canPlayPokemonFromHand(pokemonCard) {
      if (!rulesState.enabled) return { allowed: true };

      await ensureCardData(pokemonCard);
      const stage = normalizeStage(pokemonCard.stage);
      const collapsed = String(pokemonCard.stage || '')
        .toLowerCase()
        .replace(/[^a-z0-9]/g, '');
      const notPlayableFromHand =
        stage === 'Stage 1' ||
        stage === 'Stage 2' ||
        stage === MEGAHB ||
        stage === TERAHB ||
        stage === VMAXHB ||
        stage === VSTARHB ||
        stage === 'BREAK' ||
        stage === 'VMAX' ||
        stage === 'VSTAR' ||
        stage === 'LV.X' ||
        collapsed === 'restored' ||
        collapsed === 'vunion';
      if (notPlayableFromHand) {
        const label = stage || String(pokemonCard.stage || '').trim();
        return {
          allowed: false,
          reason: `${pokemonCard.name} is a ${label} Pokémon — only Basic Pokémon can be played from your hand.`,
        };
      }
      return { allowed: true };
    }
    