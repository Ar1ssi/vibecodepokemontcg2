/**
 * @file Card classification — the single source of truth for "what is this
 * card?" predicates shared by the server-authoritative reducer and the legacy
 * rules path (rulebook 30c, Phase 0).
 *
 * Every predicate takes a card-shaped object (TCGdex fields: `name`,
 * `supertype`, `subtypes`, `stage`, `rarity`, plus an optional
 * `ability`/`text` for Tera detection) and returns a boolean. Subtype matching
 * ignores case and punctuation, so "Prism Star" === "prism-star".
 *
 * `isRuleBoxPokemon` is the ONLY rule-box definition in the codebase. Do not
 * reintroduce a `prizesForKO(card) > 1` heuristic or a second subtype list —
 * the pre-30c duplicates disagreed (Radiant/V-UNION were missed).
 *
 * Pure (no DOM, no network). The one import is the printed-marker table (I220): TCGdex has no
 * Tera field, so `isTeraCard` also looks the printing up there.
 */

import { hasCardMarker } from './card-markers.mjs';
import { printingIds } from './paradox-tags.mjs';
import { isCustomCardId } from '../../custom-sets/custom-set-schema.mjs';

const lower = (value) => String(value ?? '').toLowerCase();

// Collapse to letters+digits so "Stage 1", "stage-1" and "Stage1" agree.
const collapse = (value) => lower(value).replace(/[^a-z0-9]/g, '');

const subtypeTokens = (card) =>
  Array.isArray(card?.subtypes) ? card.subtypes.map(collapse) : [];

const hasSubtype = (card, ...tokens) => {
  const present = subtypeTokens(card);
  return tokens.some((token) => present.includes(token));
};

const nameOf = (card) => String(card?.name ?? '').trim();

const textOf = (card) =>
  lower(
    card?.ability?.text ?? card?.abilityText ?? card?.text ?? card?.effect ?? ''
  );

// ── individual card-type predicates ────────────────────────────────────────

// TCGdex carries no "Ultra Beast" subtype, so membership is by name. Plain Necrozma is not an
// Ultra Beast; its Ultra, Dawn Wings and Dusk Mane forms are.
const ULTRA_BEAST_NAME =
  /(?<![a-z])(?:nihilego|buzzwole|pheromosa|xurkitree|celesteela|kartana|guzzlord|poipole|naganadel|stakataka|blacephalon|ultra necrozma|dawn wings necrozma|dusk mane necrozma)(?![a-z])/;

export function isUltraBeastCard(card = {}) {
  if (subtypeTokens(card).includes('ultrabeast')) return true;
  if (Array.isArray(card?.tags) && card.tags.some((t) => collapse(t) === 'ultrabeast')) return true;
  return ULTRA_BEAST_NAME.test(lower(card?.name));
}

// The printed suffix needs a separator ("Cetitan ex", "M Venusaur-EX") — a bare
// `endsWith('ex')` also matched plain names like "Toxapex", mis-classifying them
// as rule-box ex (App. 8). Same separator rule for GX for symmetry.
// A custom-set (homebrew) card is any whose printing id is a custom id ("customhb-470").
export const isHomebrewCard = (card) => printingIds(card).some(isCustomCardId);

// Homebrew rule (not printed Pokémon TCG): a VSTAR Power and a GX attack draw on one shared
// once-per-game allowance, so using either locks the player out of the other. `kind` is the
// `used` is the player's once-per-game flags (homebrew spends set both). Returns the refusal or null.
export function homebrewGameAllowanceBlock(card, used) {
  if (!isHomebrewCard(card) || !(used?.vstarUsed || used?.gxUsed)) return null;
  return 'A GX attack or VSTAR Power was already used this game (homebrew GX and VSTAR share one use).';
}

// Homebrew VMAX is built as an ex: it counts as ex and takes 2 Prizes, not VMAX's 3.
export function isHomebrewVmaxCard(card = {}) {
  return isVmaxCard(card) && isHomebrewCard(card);
}

// Homebrew VSTAR is built the same way: an ex-sized Pokémon with 2 Prizes (its VSTAR Power rules stay).
export function isHomebrewVstarCard(card = {}) {
  return isVstarCard(card) && isHomebrewCard(card);
}

// Homebrew GX is built as an ex too: it counts as ex (and stays GX, 2 Prizes).
export function isHomebrewGxCard(card = {}) {
  return isGxCard(card) && isHomebrewCard(card);
}

// Homebrew V is ex-sized too: effects that read "Pokémon ex" on a homebrew Trainer (AZ's Tranquility,
// Great Potion) reach it through this, since V stays a V for every other rule (2 Prizes, no ex).
export function isHomebrewVCard(card = {}) {
  return isVCard(card) && isHomebrewCard(card);
}

// The mirror, by the user's ruling (2026-12-17): a homebrew Pokémon ex is a "Pokémon V" to a Trainer that
// targets one (customhb Melony onto customhb Kyogre ex). It stays an ex for every other rule.
export function isHomebrewExCard(card = {}) {
  return isExCard(card) && isHomebrewCard(card);
}

export function isExCard(card = {}) {
  if (hasSubtype(card, 'ex')) return true;
  if (isHomebrewVmaxCard(card) || isHomebrewVstarCard(card) || isHomebrewGxCard(card)) return true;
  return /(?:^|[\s-])ex$/i.test(nameOf(card));
}

export function isGxCard(card = {}) {
  if (hasSubtype(card, 'gx')) return true;
  return /(?:^|[\s-])gx$/i.test(nameOf(card));
}

// TAG TEAM Pokémon carry a "TAG TEAM" subtype (sometimes absent before async
// enrichment) and their names are written "<A> & <B>-GX" (TCGdex: "<A> & <B> GX").
export function isTagTeamCard(card = {}) {
  if (hasSubtype(card, 'tagteam')) return true;
  const name = nameOf(card);
  return /[\s-]gx$/i.test(name) && name.includes('&');
}

// V-UNION pieces share one name and are always written "<Name> V-UNION".
export function isVUnionCard(card = {}) {
  if (hasSubtype(card, 'vunion')) return true;
  return /v-?union$/i.test(nameOf(card));
}

export function isVmaxCard(card = {}) {
  if (hasSubtype(card, 'vmax')) return true;
  // Homebrew VMAX (customhb "VMAXHB" stage, evolution.mjs).
  if (collapse(card?.stage) === 'vmaxhb') return true;
  return /(?:^|\s)vmax$/i.test(nameOf(card));
}

export function isVstarCard(card = {}) {
  if (hasSubtype(card, 'vstar')) return true;
  // Homebrew VSTAR (customhb "VSTARHB" stage, evolution.mjs).
  if (collapse(card?.stage) === 'vstarhb') return true;
  return /(?:^|\s)vstar$/i.test(nameOf(card));
}

// V, VMAX, VSTAR and V-UNION are all "Pokémon V" for rule purposes.
export function isVCard(card = {}) {
  if (hasSubtype(card, 'v')) return true;
  if (isVmaxCard(card) || isVstarCard(card) || isVUnionCard(card)) return true;
  const name = nameOf(card);
  return /(?:^|\s)v(?:star|max|-?union)?$/i.test(name) || /\bv\b/i.test(name);
}

export function isTeraCard(card = {}) {
  if (hasSubtype(card, 'tera')) return true;
  // Homebrew Tera (customhb "TERAHB" stage, evolution.mjs): no printed id in the marker table, and
  // the client's cardStats sends a Pokémon's stage but not its subtypes.
  if (collapse(card?.stage) === 'terahb') return true;
  if (hasCardMarker(card, 'Tera')) return true;
  const text = textOf(card);
  if (
    text.includes('tera: as long as this pokémon is on your bench') ||
    text.includes('tera rule')
  ) {
    return true;
  }
  return /\btera\b/i.test(nameOf(card));
}

// Legacy Mega Evolution / Primal Reversion is written "<M|Primal> <Name>-EX"
// (e.g. "M Lucario-EX", "Primal Kyogre-EX") in the XY Series.
const LEGACY_MEGA_NAME_RE = /^(?:m|primal)\s+\S/i;

// Modern (2025+) Mega Evolution spells the full word "Mega"; the legacy
// abbreviation "M Venusaur-EX" must not match here. The printed name wins over
// subtype/rarity fallbacks: TCGdex reports `stage: "MEGA"` for legacy cards
// (an importer can surface that as a "MEGA" subtype token), which would
// otherwise mis-flag every legacy Mega as modern.
export function isModernMegaCard(card = {}) {
  if (LEGACY_MEGA_NAME_RE.test(nameOf(card))) return false;
  if (lower(card?.rarity).includes('mega')) return true;
  if (subtypeTokens(card).some((token) => token.includes('mega'))) return true;
  return /\bmega\b/i.test(nameOf(card));
}

// Legacy Mega Evolution / Primal Reversion: "<M|Primal> <Name>-EX".
export function isLegacyMegaCard(card = {}) {
  if (!LEGACY_MEGA_NAME_RE.test(nameOf(card))) return false;
  return !isModernMegaCard(card);
}

// Homebrew Mega (customhb "MEGAHB" stage, evolution.mjs): plays by the Gen 6 turn-end rule and
// takes 2 Prizes, though its "Mega <Name> ex" name reads as a modern Mega.
export function isHomebrewMegaCard(card = {}) {
  return collapse(card?.stage) === 'megahb';
}

export function isMegaCard(card = {}) {
  return isModernMegaCard(card) || isLegacyMegaCard(card);
}

export function isPrismStarCard(card = {}) {
  if (hasSubtype(card, 'prismstar')) return true;
  return /\u25c7/.test(nameOf(card));
}

export function isAceSpecCard(card = {}) {
  if (hasSubtype(card, 'acespec')) return true;
  // TCGdex prints no `subtypes`; ACE SPEC cards carry the "ACE SPEC Rare" rarity.
  return lower(card?.rarity).includes('ace spec');
}

export function isRadiantCard(card = {}) {
  if (hasSubtype(card, 'radiant')) return true;
  if (/^radiant\s/i.test(nameOf(card))) return true;
  // TCGdex rarity for Radiant Pokémon (name prefix is the primary signal).
  return lower(card?.rarity).includes('radiant');
}

export function isLegendCard(card = {}) {
  if (hasSubtype(card, 'legend')) return true;
  return /\blegend\b/i.test(nameOf(card));
}

// App. 24: a Team Flare Hyper Gear is a Pokémon Tool that attaches to one of
// your OPPONENT's Pokémon-EX. TCGdex prints the marker in the card NAME
// ("Head Ringer Team Flare Hyper Gear"); imported rows may instead carry it as
// a subtype.
//
// The App. 24 "Pokémon-EX" target is resolved through isExCard, which
// deliberately unifies modern "ex" and legacy "EX" engine-wide (prize counts,
// Briar-style effects). In Unlimited both families coexist, so a modern Pokémon
// ex is accepted as a valid TFHG target — an accepted convention, not a bug
// (D74); do not narrow this gate without also un-unifying isExCard.
export function isTeamFlareHyperGearCard(card = {}) {
  if (hasSubtype(card, 'teamflarehypergear')) return true;
  const name = lower(nameOf(card)).replace(/\s+/g, ' ');
  return name.includes('team flare hyper gear');
}

// Official Basic Energy names: "<Type> Energy", "Basic <Type> Energy" and the
// symbol form "Basic {W} Energy". Imported deck rows carry only name+supertype,
// so this is the last-resort fallback when no subtype/energyType is present.
const BASIC_ENERGY_NAME_RE =
  /^(?:basic\s+)?(?:\{\w+\}|grass|fire|water|lightning|psychic|fighting|darkness|dark|metal|fairy|colorless|dragon)\s+energy$/i;

// Basic Energy: supertype/type Energy, never Special. Prefers explicit subtype
// then TCGdex `energyType` ("Special"), then the printed name. TCGdex marks the
// Mega Evolution typed specials (Telepathic Psychic Energy, …) `energyType: "Normal"`,
// so "Normal" alone never makes a card Basic: the name has to be a basic one too.
export function isBasicEnergy(card = {}) {
  const supertype = lower(card?.supertype || card?.type);
  if (supertype !== 'energy') return false;
  if (hasSubtype(card, 'special')) return false;
  if (lower(card?.energyType) === 'special') return false;
  if (hasSubtype(card, 'basic')) return true;
  return BASIC_ENERGY_NAME_RE.test(nameOf(card));
}

// ── rule box (single definition) ───────────────────────────────────────────
// App. 8 and compendium 1508: "the term Rule Box does not apply to anything prior to Black &
// White" — so not EX-era Pokémon-ex and not HGSS LEGEND — while Pokémon BREAK has one.
// Covered: ex / EX / GX / V / VMAX / VSTAR / Tera / Mega / Radiant / Prism Star / ACE SPEC /
// TAG TEAM / V-UNION / BREAK, and any later rule card.

// TCGdex set ids of the pre-Black & White series (WotC, e-Card, EX, POP, DP, Platinum, HGSS,
// their promos and trainer kits).
const PRE_BW_SET_ID =
  /^(?:base\d*|basep|gym\d|neo\d|si\d|lc|ecard\d|ex\d+|pop\d|np|dp\d*|dpp|pl\d|hgss\d|hgssp|col\d|ru\d|bp|wp|tk-ex-[a-z]+|tk-dp-[a-z]+|tk-hs-[a-z]+)-/i;
// The same printings by set name, for cards that carry no TCGdex id (corpus rows).
const EX_ERA_SET_NAME =
  /^(?:ex )?(?:ruby & sapphire|sandstorm|dragon|team magma vs team aqua|hidden legends|firered & leafgreen|team rocket returns|deoxys|emerald|unseen forces|delta species|legend maker|holon phantoms|crystal guardians|dragon frontiers|power keepers|pop series \d)$/i;

/** True when the card is a printing from before Black & White (compendium 1508). */
export function isPreBlackWhitePrinting(card = {}) {
  if (PRE_BW_SET_ID.test(String(card?.id ?? ''))) return true;
  return EX_ERA_SET_NAME.test(String(card?.set?.name ?? card?.set ?? '').trim());
}

export function isBreakCard(card = {}) {
  if (hasSubtype(card, 'break') || collapse(card?.stage) === 'break') return true;
  return /\sbreak$/i.test(nameOf(card));
}

export function isRuleBoxPokemon(card = {}) {
  if (!card) return false;
  return (
    (isExCard(card) && !isPreBlackWhitePrinting(card)) ||
    isBreakCard(card) ||
    isGxCard(card) ||
    isVCard(card) ||
    isVmaxCard(card) ||
    isVstarCard(card) ||
    isTeraCard(card) ||
    isMegaCard(card) ||
    isRadiantCard(card) ||
    isPrismStarCard(card) ||
    isAceSpecCard(card) ||
    isTagTeamCard(card) ||
    isVUnionCard(card)
  );
}

// ── prizes ─────────────────────────────────────────────────────────────────
// 3: VMAX (not homebrew VMAX: that is an ex) / TAG TEAM / V-UNION / modern Mega Evolution Pokémon ex.  2: ex /
// GX / V / VSTAR / legacy Mega (Gen 6 "M …-EX") / homebrew Mega / LEGEND / Double Rare.
// 1: everything else. (App. 1, 10, 14, 16, 19, 26.)
export function prizesForKO(card = {}) {
  // "the opponent can't take any Prize cards for it" (Lillie's Poké Doll): the KO is
  // worth nothing, and an attacker-side extra-Prize clause cannot exceed that (336).
  if (card?.noPrizeOnKo) return 0;
  if (
    (isVmaxCard(card) && !isHomebrewVmaxCard(card)) ||
    isTagTeamCard(card) ||
    isVUnionCard(card) ||
    (isModernMegaCard(card) && !isHomebrewMegaCard(card))
  ) {
    return 3;
  }
  if (
    isExCard(card) ||
    isGxCard(card) ||
    isVCard(card) ||
    isVstarCard(card) ||
    isLegacyMegaCard(card) ||
    isHomebrewMegaCard(card) ||
    isLegendCard(card) ||
    lower(card?.rarity).includes('double rare')
  ) {
    return 2;
  }
  return 1;
}

// TCGdex lists WotC-era holos (Base Set Alakazam) as plain "Rare"; only the
// `variants.holo` flag marks the foil print. A card with both holo and non-holo
// prints is shown as the holo (user decision).
export function printedRarity(detail = {}) {
  const rarity = String(detail?.rarity ?? '').trim();
  if (rarity === 'Rare' && detail?.variants?.holo === true) return 'Holo Rare';
  return rarity;
}
