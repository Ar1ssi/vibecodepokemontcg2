// Special-energy effect engine (taxonomy Section F, Gap #4).
//
// Classifies an energy card into an effect family and reads the *type* it counts as for
// attack and retreat costs (`classifyEnergyEffect`, `resolveAttachedEnergyType`,
// `rewriteEnergyDescriptor`; server-energy.mjs feeds them to the cost check). The
// printed effects themselves (damage, HP, status, trigger clauses) are parsed and applied by
// special-energy-parse.mjs and its callers.
//
// This module is pure + DOM-free (node:test friendly):
//   - `classifyEnergyEffect` buckets a card into an effect family (from
//     TCGdex `subtypes` + `name`, with a name fallback so it works before
//     async card data loads).
//   - `describeEnergyEffect` builds a human-readable announcement line.
//   - `applyEnergyEffect` mutates no game state. It reports the effective type for an
//     'attach-type' energy (executed: true); every other family is announced only
//     (executed: false) because those effects run through the readers named above.

import { describeTypedSpecialEnergy } from './special-energy-effects.mjs';
import { specialEnergyProvision } from './special-energy-parse.mjs';
import { parseEnergyTypeConversion } from './ability-executors.mjs';
import { SYMBOL_TO_TYPE, titleTypeForSymbol } from './energy-symbols.mjs';
import { isAttached } from '../pokemon-in-play.mjs';

const lower = (v) => String(v ?? '').toLowerCase();

const subtypesOf = (card) =>
  (Array.isArray(card?.subtypes) ? card.subtypes : []).map(lower);

// Single-word basic names TCGdex sometimes omits subtypes for.
const BASIC_ENERGY_NAME = /^(?:basic\s+)?(colorless|grass|fire|water|lightning|psychic|fighting|metal|darkness|dragon|fairy) energy$/i;

const isBasicNamedEnergy = (name) => BASIC_ENERGY_NAME.test(lower(name).trim());

// "Rocky Fighting Energy", "Growing Grass Energy", …
const TYPED_ENERGY_NAME =
  /\b(colorless|grass|fire|water|lightning|psychic|fighting|metal|darkness|dragon|fairy)\s+energy\b/i;

const normalizeEnergyType = (raw) => {
  const t = String(raw ?? '').trim();
  if (!t) return null;
  const key = t.toLowerCase();
  if (key === 'dark') return 'Dark';
  if (key === 'darkness') return 'Darkness';
  return t.charAt(0).toUpperCase() + t.slice(1).toLowerCase();
};

const typeHintFromEnergyName = (name) => {
  const m = TYPED_ENERGY_NAME.exec(String(name ?? ''));
  return m ? normalizeEnergyType(m[1]) : null;
};

const typeHintFromEffect = (card) => {
  const text = String(card?.effect ?? card?.text ?? '');
  const sym = text.match(/\{([a-z])\}/i);
  if (!sym) return null;
  return titleTypeForSymbol(sym[1]);
};

const providesTypedEnergy = (card) => {
  const name = lower(card?.name);
  const text = lower(card?.effect ?? card?.text ?? '');
  return typeHintFromEnergyName(name) != null
    || /\bprovides?\b/.test(text)
    || /\{[a-z]\}\s+energy/.test(text);
};

const isEnergyCard = (card) => {
  if (!card) return false;
  if (card.asEnergy && isAttached(card)) return true;
  // Trainers named "…Energy…" (Booster Energy Capsules, Energy Retrieval) are never Energy.
  if (card.trainerType || /^(?:trainer|item|supporter|stadium|tool|pokémon tool)$/.test(lower(card.supertype || card.type))) {
    return false;
  }
  // A Basic Pokémon carries the 'Basic' subtype too; it is never an Energy card.
  if (/^pok[eé]mon$/.test(lower(card.supertype || card.type))) return false;
  const subs = subtypesOf(card);
  if (
    subs.includes('basic') ||
    subs.includes('special') ||
    subs.includes('double') ||
    subs.includes('double colorless')
  ) {
    return true;
  }
  const type = lower(card.type);
  const name = lower(card.name);
  return type.includes('energy') || name.includes('energy');
};

export { isEnergyCard };

// Bucket a card into an energy-effect family. Non-energy / unrecognizable
// cards return 'unknown'. Precedence: the most specific family wins
// (double-colorless > double > named specials > basic > generic special).
export function classifyEnergyEffect(card) {
  if (!isEnergyCard(card)) return 'unknown';

  const subs = subtypesOf(card);
  const name = lower(card.name);
  const isSpecial = subs.includes('special');
  const isBasic = subs.includes('basic');

  // Double families (check "double colorless" before "double" — the former
  // name also contains the latter).
  if (subs.includes('double colorless') || name.includes('double colorless')) {
    return 'double-colorless';
  }
  if (subs.includes('double') || name.includes('double')) {
    return 'double';
  }

  // Named specials with a dedicated, well-known effect.
  if ((name.includes('lock') && isSpecial) || name.includes('lock energy')) {
    return 'lock';
  }
  if (name.includes('switching')) {
    return 'redirect';
  }
  if (name.includes('buddy-buddy')) {
    return 'protect';
  }

  if (isBasic || isBasicNamedEnergy(card?.name)) return 'basic';

  // A special energy we don't have a named rule for is treated as an
  // "attach-type" modifier (letter / named specials that change the type).
  if (isSpecial) return 'attach-type';

  // TCGdex often omits subtypes on modern special energies (e.g. Rocky
  // Fighting Energy). Infer attach-type from the name/effect when it is not
  // a basic- or double-named card.
  if (
    !name.includes('double') &&
    !isBasicNamedEnergy(card?.name) &&
    (providesTypedEnergy(card) || (name.includes(' energy') && name !== 'energy'))
  ) {
    return 'attach-type';
  }

  return 'unknown';
}

// Human-readable, guidance-only description of the effect (for announcements).
export function describeEnergyEffect(card) {
  const family = classifyEnergyEffect(card);
  const name = card?.name || 'This Energy';

  switch (family) {
    case 'double':
      return `${name}: provides 2 energy of the printed type (counts as 2 toward a cost).`;
    case 'double-colorless':
      return `${name}: provides 2 Colorless energy (satisfies any 2 energy symbols).`;
    case 'lock':
      return `${name}: Lock Energy — attached energy cannot be removed by card effects while attached.`;
    case 'redirect':
      return `${name}: Switching Energy — may be used to switch your Active Pokémon.`;
    case 'protect':
      return `${name}: Buddy-Buddy Energy — shields this Pokémon from certain opponent effects.`;
    case 'attach-type': {
      const typed = describeTypedSpecialEnergy(card);
      if (typed) return typed;
      return `${name}: Special Energy — attached as a modified energy type (see the card text for the exact type).`;
    }
    case 'basic':
      return `${name}: Basic Energy — provides 1 energy of its printed type.`;
    case 'unknown':
    default:
      return `${name}: Energy card (no special effect recognized).`;
  }
}

// ── attach-type execution (taxonomy §F Gap #4b, first family) ────────────
// Some special energies are letter / named cards that attach as a *specific
// modified type* (U Energy → Fighting, Griseous → Metal, Prism → any type,
// …). Derive the effective attached type: TCGdex `types` first (when the
// card is already classified 'attach-type'), else a name-based map so it
// works before async card data loads. Returns null when no override applies
// (callers keep their own type derivation for basic / unknown energies).
const VALID_TYPES = new Set([
  'colorless', 'grass', 'fire', 'water', 'lightning',
  'psychic', 'fighting', 'metal', 'dark', 'dragon', 'fairy',
]);

// Letter energies (Evolutions set): single-letter name → provided type.
const LETTER_ENERGY_TYPES = { u: 'Fighting', v: 'Metal', w: 'Metal', z: 'Dragon' };

// Named special energies → the most general type they provide. Multi-type
// cards (Stellar: Colorless or Dragon; Terra: Grass or Fighting; Ancient /
// Obsidian: Dark or Dragon) use their most general option; Prism (any type)
// maps to Colorless, the sim's wildcard.
const NAMED_ATTACH_TYPES = [
  [/(^|\b)griseous energy/, 'Metal'],
  [/(^|\b)prism energy/, 'Colorless'],
  [/(^|\b)stellar energy/, 'Colorless'],
  [/(^|\b)terra energy/, 'Grass'],
  [/(^|\b)ancient energy/, 'Dark'],
  [/(^|\b)obsidian energy/, 'Dark'],
];

export function effectiveEnergyType(card) {
  if (!isEnergyCard(card)) return null;
  if (classifyEnergyEffect(card) === 'attach-type') {
    const fromData = String(card?.types?.[0] ?? '').trim();
    if (VALID_TYPES.has(fromData.toLowerCase())) return normalizeEnergyType(fromData);

    const fromEffect = typeHintFromEffect(card);
    if (fromEffect) return fromEffect;

    const fromName = typeHintFromEnergyName(card?.name);
    if (fromName) return fromName;
  }
  const name = lower(card?.name);
  const letter = name.match(/^([a-z]) energy/);
  if (letter && LETTER_ENERGY_TYPES[letter[1]]) return LETTER_ENERGY_TYPES[letter[1]];
  for (const [re, type] of NAMED_ATTACH_TYPES) {
    if (re.test(name)) return type;
  }
  return null;
}

// Printed {R}/{W}/… symbols → TCG type names (trainer search filters).
// Exported for design 013: the card inspector renders these glyphs as energy orbs
// in attack text, so it resolves them through this map rather than a copy of it.
// Covers every printed energy symbol, Dragon and Fairy included — a missing
// entry made "Basic {Y} Energy" / "Basic {N} Energy" searches match nothing
// (audit S&M F1, energyMatchesSearchWhat early-returns on an unmatched symbol).
// Search filters spell Darkness 'dark'.
export const ENERGY_SYMBOL_TO_TYPE = { ...SYMBOL_TO_TYPE, d: 'dark' };

function primaryEnergyTypeName(card) {
  const fromEffective = effectiveEnergyType(card);
  if (fromEffective) return lower(fromEffective);
  const fromData = lower(card?.types?.[0] ?? '');
  if (fromData && VALID_TYPES.has(fromData)) return fromData;
  const name = lower(card?.name ?? '');
  for (const type of VALID_TYPES) {
    if (name.includes(type) && name.includes('energy')) return type;
  }
  return '';
}

const normalTypeName = (type) => {
  const value = lower(type);
  return value === 'darkness' ? 'dark' : value;
};

/** Whether an attached Energy provides `expected` (a lowercase type name) — its printed provision. */
export function attachedEnergyProvides(card, expected) {
  const descriptor = rewriteEnergyDescriptor(
    { type: resolveAttachedEnergyType(card), family: classifyEnergyEffect(card) },
    { card }
  );
  const tokens = descriptor.provides || [descriptor.type, descriptor.dualType].filter(Boolean);
  return tokens.some(
    (token) => token === 'Wildcard' || token === 'Any' || normalTypeName(token) === normalTypeName(expected)
  );
}

/** Match deck-search / discard-shuffle filters like "Basic {R} Energy". */
/**
 * Design 075 slice 17: a typed Energy filter reads an attached Energy by what it provides
 * (Rainbow counts as {P}, compendium 1776, 685, 687) and an off-board one by its printed
 * card type: only a Basic Energy is a "{L} Energy card" in the deck, hand or discard pile
 * (Speed Lightning Energy TCGdex swsh2-173, compendium 668, 464, 1195).
 * `inPlay` defaults to whether the card is attached.
 */
export function energyMatchesSearchWhat(card, what = '', { inPlay = isAttached(card) } = {}) {
  if (!isEnergyCard(card)) return false;
  const w = lower(what);
  if (/\bspecial\b/.test(w)) return classifyEnergyEffect(card) !== 'basic';
  const sym = w.match(/\{([a-z])\}/);
  // Word-form type qualifier ("a Lightning Energy card", "a Water Energy").
  // The printed type word stands in for the {L}/{W} glyph; without this every
  // energy card would match (the branch below only checks "basic").
  const word = sym
    ? null
    : w.match(/\b(grass|fire|water|lightning|psychic|fighting|darkness|dark|metal|dragon|fairy|colorless)\b/);
  if (sym || word) {
    const expected = sym ? ENERGY_SYMBOL_TO_TYPE[sym[1]] : word[1] === 'darkness' ? 'dark' : word[1];
    if (!expected) return false;
    const basic = classifyEnergyEffect(card) === 'basic';
    if (w.includes('basic') && !basic) return false;
    if (inPlay) return attachedEnergyProvides(card, expected);
    if (!basic) return false;
    if (primaryEnergyTypeName(card) === expected) return true;
    const name = lower(card.name);
    return name.includes(expected) && name.includes('energy');
  }
  if (w.includes('basic')) {
    return classifyEnergyEffect(card) === 'basic' || lower(card.name).includes('basic');
  }
  return true;
}

// Single entry point for attack-cost / retreat-cost energy typing.
export function resolveAttachedEnergyType(card) {
  if (!isEnergyCard(card)) return 'Colorless';
  return (
    effectiveEnergyType(card)
    || normalizeEnergyType(card?.types?.[0])
    || typeHintFromEnergyName(card?.name)
    || typeHintFromEffect(card)
    || 'Colorless'
  );
}

// ── Stadium-driven Energy rewrites (taxonomy §E) ─────────────────────────
// Three Stadiums change what attached Energy *provides* while in play. The
// rewrite is applied to the descriptor just before cost payment, so every
// payment path (server attack/retreat, client, bot) sees the same pool.

/** Delta Species Pokémon (name "… δ" / "Delta Species" subtype). */
export function isDeltaSpecies(card) {
  if (!card) return false;
  const name = String(card.name ?? '');
  if (name.includes('\u03b4')) return true; // δ
  if (/delta species/i.test(name)) return true;
  return subtypesOf(card).includes('delta species');
}

// Prism / Stellar have no parsed provision without text but genuinely provide any type.
const ANY_TYPE_NAME = /(^|\b)(prism|stellar) energy/;

/**
 * Rewrite an attached-Energy descriptor for its host and the Stadium in play.
 * - Special Energy: gains a `provides` token list read from its printed provisions
 *   (see specialEnergyProvision) — counts, "any combination" pairs and every
 *   condition. A {C}-only special without parsed text provides a plain Colorless,
 *   never the any-type Wildcard (audit SE2).
 * - Temple of Sinnoh: all Special Energy provides 1 {C} and nothing else.
 * - Crystal Beach: Special Energy that provided ≥2 now provides 1 {C}.
 * - Holon Research Tower: Basic Energy on a Delta Species Pokémon also
 *   provides {M} but stays a single Energy (dualType).
 *
 * @param {{type:string, family:string}} descriptor
 * @param {{card?:object, stadiumCard?:object|null, hostPokemon?:object|null,
 *          attachedCards?:object[], board?:object}} args
 *   `attachedCards`: every card attached to the host; `board`: `{ownPrizes,
 *   opponentPrizes, ownStage2InPlay}` for prize- and board-conditional provisions.
 * @returns {{type:string, family:string, dualType?:string, provides?:string[]}}
 */
export function rewriteEnergyDescriptor(descriptor, args = {}) {
  const rewritten = rewriteForStadium(descriptor, args);
  const retyped = retypeForHost(rewritten, args?.hostPokemon);
  return allEnergyAs(megaSignalDualType(alsoCountsAs(retyped, args?.board?.energyAlsoCounts), args), args?.board?.allEnergyType);
}

// Typhlosion Blazing Energy: "All Energy attached to your Pokémon are {R} Energy instead of their
// usual type" — every unit the card provides becomes that type; how many it provides is kept.
function allEnergyAs(descriptor, type) {
  if (!descriptor || !type) return descriptor;
  const { dualType, ...rest } = descriptor;
  if (Array.isArray(rest.provides)) return { ...rest, type, provides: rest.provides.map(() => type) };
  if (rest.family === 'double-colorless') return { ...rest, type, family: 'double', provides: [type, type] };
  return { ...rest, type };
}

// Mega Signal (customhb Tool): "If a Basic Energy attached to the Mega Evolution Pokémon ex this card
// is attached to is 1 of that Pokémon's types, it provides both of that Pokémon's types of Energy,
// but provides only 1 Energy at a time."
const MEGA_SIGNAL_BOTH_TYPES = /basic energy attached to the mega evolution pok[eé]mon ex this card is attached to is 1 of that pok[eé]mon's types, it provides both/;

function megaSignalDualType(descriptor, { hostPokemon = null, attachedCards = [] } = {}) {
  if (!descriptor || descriptor.family !== 'basic' || descriptor.dualType || !hostPokemon) return descriptor;
  const isMegaEx = /^mega .+ ex$/i.test(String(hostPokemon.name || '').trim());
  const types = Array.isArray(hostPokemon.types) ? hostPokemon.types : [];
  if (!isMegaEx || types.length < 2 || !types.includes(descriptor.type)) return descriptor;
  const hasSignal = (attachedCards || []).some((c) =>
    MEGA_SIGNAL_BOTH_TYPES.test(lower(c?.text ?? c?.effect ?? '').replace(/[\u2018\u2019]/g, "'"))
  );
  if (!hasSignal) return descriptor;
  return { ...descriptor, dualType: types.find((t) => t !== descriptor.type) };
}

// Zygarde Aura Break (customhb): a basic Energy of one type also counts as another, one unit.
function alsoCountsAs(descriptor, pairs) {
  if (!descriptor || !Array.isArray(pairs) || pairs.length === 0) return descriptor;
  if (descriptor.family !== 'basic' || descriptor.dualType) return descriptor;
  const pair = pairs.find(([from]) => from === descriptor.type);
  return pair ? { ...descriptor, dualType: pair[1] } : descriptor;
}

// Gale Wings: the host's own Ability re-types the {C} its attached Energy provides.
// A `double-colorless` pair becomes a `double` of the new type; a Wildcard stays any-type.
function retypeForHost(descriptor, hostPokemon) {
  const conversion = descriptor && hostPokemon ? parseEnergyTypeConversion(hostPokemon) : null;
  if (!conversion) return descriptor;
  const { from, to } = conversion;
  if (Array.isArray(descriptor.provides)) {
    return { ...descriptor, provides: descriptor.provides.map((t) => (t === from ? to : t)) };
  }
  if (descriptor.family === 'double-colorless' && from === 'Colorless') {
    return { type: to, family: 'double' };
  }
  if (descriptor.family === 'basic' && descriptor.type === from) {
    return { ...descriptor, type: to };
  }
  return descriptor;
}

function rewriteForStadium(
  descriptor,
  { card = null, stadiumCard = null, hostPokemon = null, attachedCards = [], board = {} } = {}
) {
  if (!descriptor) return descriptor;
  if (card && descriptor.family !== 'basic' && !descriptor.provides) {
    const tokens = specialEnergyProvision(card, { host: hostPokemon, attached: attachedCards, board });
    if (tokens) {
      descriptor = { ...descriptor, provides: tokens };
    } else if (
      descriptor.family === 'attach-type' &&
      descriptor.type === 'Colorless' &&
      !ANY_TYPE_NAME.test(lower(card.name))
    ) {
      descriptor = { ...descriptor, provides: ['Colorless'] };
    }
  }
  if (!stadiumCard) return descriptor;
  const t = lower(stadiumCard?.text ?? stadiumCard?.effect ?? '');
  if (!t) return descriptor;
  const family = descriptor.family;
  const isSpecial = family !== 'basic';

  // Temple of Sinnoh — every Special Energy becomes a plain Colorless unit.
  if (
    /all special energy/.test(t) &&
    /provide \{c\}/.test(t) &&
    /no other effect/.test(t)
  ) {
    return isSpecial ? { type: 'Colorless', family: 'basic' } : descriptor;
  }

  // Crystal Beach — Special Energy worth ≥2 now provides only 1 {C}.
  if (/special energy/.test(t) && /provid(?:es?|ing) only 1 \{c\}/.test(t)) {
    if (family === 'double' || family === 'double-colorless' || descriptor.provides?.length >= 2) {
      return { type: 'Colorless', family: 'basic' };
    }
    return descriptor;
  }

  // Holon Research Tower — Basic Energy on a Delta Species also counts {M}.
  if (/basic energy/.test(t) && /\{m\}/.test(t) && /delta species/.test(t)) {
    if (family === 'basic' && isDeltaSpecies(hostPokemon)) {
      return { ...descriptor, dualType: 'Metal' };
    }
  }

  return descriptor;
}

// ── lock execution (taxonomy §F, family 2) ──────────────────────────────
// Lock Energy: the energy attached to a Pokémon that has a Lock Energy
// attached cannot be removed by card effects. Pure helpers for the
// `moveCard` removal gate (UI wiring in actions/move-card-bundle).
// `pokemonHasLockedEnergy` scans a flat list of card objects (e.g. a zone
// array) for an attached Lock Energy whose `image.relative` points at the
// Pokémon; detached energy (relative reset, e.g. after a KO) is not
// protected — matching the real rule that KO discard is not a card effect.
export function isLockEnergy(card) {
  return classifyEnergyEffect(card) === 'lock';
}

export function pokemonHasLockedEnergy(pokemonCard, energyCards = []) {
  const target = pokemonCard?.image;
  if (!target) return false;
  return (energyCards || []).some(
    (e) => e && e.image?.relative === target && isLockEnergy(e)
  );
}

// ── redirect execution (taxonomy §F, family 3: Switching Energy) ────────
// Switching Energy: "You may use this Energy to switch your Active Pokémon." We
// model it as the minimal, testable slice — a free switch: when a Pokémon with
// a Switching Energy attached retires (retreat), the retreat-cost energy-discard
// step is skipped. Pure helpers for the `retreat()` gate (UI wiring in
// actions/chat-buttons). `pokemonHasRedirectEnergy` mirrors the lock helpers:
// it scans a flat list of card objects for an attached Switching Energy whose
// `image.relative` points at the Pokémon.
export function isRedirectEnergy(card) {
  return classifyEnergyEffect(card) === 'redirect';
}

export function pokemonHasRedirectEnergy(pokemonCard, energyCards = []) {
  const target = pokemonCard?.image;
  if (!target) return false;
  return (energyCards || []).some(
    (e) => e && e.image?.relative === target && isRedirectEnergy(e)
  );
}

// ── protect execution (taxonomy §F, family 4: Buddy-Buddy Energy) ──────
// Buddy-Buddy Energy: "If this Pokémon would be dealt damage by an opponent's
// attack, instead do 1 damage to it." We model the minimal, testable slice — a
// damage cap: when the defending Pokémon has a Buddy-Buddy Energy attached, any
// damage an opponent's attack would deal is capped at 1. `pokemonHasProtectEnergy`
// mirrors the lock/redirect helpers: it scans a flat list of card objects for an
// attached Buddy-Buddy Energy whose `image.relative` points at the Pokémon.
export function isProtectEnergy(card) {
  return classifyEnergyEffect(card) === 'protect';
}

export function pokemonHasProtectEnergy(pokemonCard, energyCards = []) {
  const target = pokemonCard?.image;
  if (!target) return false;
  return (energyCards || []).some(
    (e) => e && e.image?.relative === target && isProtectEnergy(e)
  );
}

// Buddy-Buddy damage cap: if the defender carries a Buddy-Buddy Energy and the
// attack would deal more than 1 damage, the damage dealt is reduced to 1.
// Damage of 0 stays 0 (nothing to cap). No-op when `hasProtect` is false.
export function applyProtectCap(damage, hasProtect) {
  const d = Math.max(0, damage ?? 0);
  if (!hasProtect) return d;
  return d > 1 ? 1 : d;
}

// Per-family execution entry point. Typed specials + attach-type report their
// effective energy type; passive continuous effects are enforced elsewhere.
export function applyEnergyEffect(card) {
  const family = classifyEnergyEffect(card);
  const description = describeEnergyEffect(card);
  if (family === 'attach-type') {
    const effectiveType = effectiveEnergyType(card);
    return {
      family,
      executed: true,
      effectiveType,
      message: `⚡ ${description}${effectiveType ? ` Effective type: ${effectiveType}.` : ''}`,
    };
  }
  return {
    family,
    executed: false,
    message: `⚡ ${description} (announce-only — effect execution not yet implemented)`,
  };
}
