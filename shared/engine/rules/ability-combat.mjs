// Pure ability-side combat readers (design 034). Each reader answers one
// passive family from the cards' printed text plus the board context the
// caller passes in; none of them mutate state or touch the RNG.
//
// `ctx` contract (all optional, absent fields behave as "no effect"):
//   sideCards          all cards on the target's side (active + bench + attached)
//   opponentSideCards  all cards on the other side
//   inPlayCards        alias of sideCards for callers that only have that
//   sideActive         the target side's Active Spot cards (holder position)
//   sideBench          the target side's Bench cards (holder position)
//   opponentActive     the other side's Active Spot cards (holder position)
//   opponentBench      the other side's Bench cards (holder position)
//   stadium            stadium card, when a condition names one
//   zone               where the target Pokémon sits: 'active' | 'bench'
//   isActive           target sits in the Active Spot
//   attackerIsActive   the attacker sits in the Active Spot (default true)
//   attackerIsEx       the attacker is a Pokémon ex (KO conditions)
//   attackerIsRuleBox  the attacker has a Rule Box (KO conditions)
//   opponentActiveIsEx the other side's Active is a Pokémon ex (evolve permission)
//   turnNumber         current turn number
//   ownPrizesLeft / opponentPrizesLeft / ownHandCount / opponentHandCount
//                      counts a damage-bonus condition reads (absent = condition unmet)
//   abilityIndex       ability slot for `abilityActivationBlockReason`
//   used               ability already spent this turn (activation gate)
//   koedLastOppTurn    a Pokémon was KO'd during the opponent's last turn
//   enteredPlayTurn    turn the target was played/evolved (evolve-trigger window)
//   playedToBenchTurn  turn the target was played from hand to the Bench
//
// Returns are plain numbers/structs in HP units. Text is read through
// `cardAbilityText` so the plural `abilities[]` server shape and singular
// fixtures behave the same (I128).

import { matchesSearch } from './search-match.mjs';
import {
  cardAbilityText,
  parseDamageBonus,
  parseDamageReduction,
  parseDamagePrevention,
  parseHandDiscardProtector,
  parseHpBonus,
  parsePrizeModify,
  parseEnergyMultiplier,
  attachedTools,
  isActivatedAbility,
  requiresActiveSpot,
  requiresBenchSpot,
  powerConditionBlockReason,
  isHandActivatedAbility,
  isDiscardActivatedAbility,
  requiresFirstTurn,
  requiresWentSecondFirstTurn,
  damagedHolderBlockReason,
  holderEnergyBlockReason,
  forbidsFirstTurn,
  requiresGoingSecond,
  requiresKoOnOpponentTurn,
  isEvolvePlayedTrigger,
  isBenchPlayedTrigger,
  isPokemonToolCard,
} from './ability-executors.mjs';
import {
  reductionForCard,
  preventionForCard,
  isEvolutionCard,
  TYPE_LETTER,
  attackerTypes,
} from './tool-combat.mjs';
import {
  isRuleBoxPokemon,
  isExCard,
  isGxCard,
  isMegaCard,
  isVCard,
  isVmaxCard,
  isUltraBeastCard,
  isBasicEnergy,
  isTeraCard,
} from './card-classify.mjs';
import { isAttachedAsEnergy, isAttachedAsTool, isBasicPokemon, isEnergy, isPokemon } from '../cards.mjs';
import { stadiumBlocksToolEffects, parseStadiumBenchLimit, stadiumAbilityBlockedFor, isStadiumAbilityNegation } from './stadium-effects.mjs';
import { typeForSymbol } from './energy-symbols.mjs';
import { cardPrintedText } from './trainer-card-text.mjs';
import { isSpecialEnergyCard } from './special-energy-parse.mjs';
import { parseAbility, isAncientTraitAbility, automaticEvolveSteps, PLAY_LOCK_CLAUSE, EACH_PLAYER_LOCK } from './abilities.mjs';
import { isAbilityCard, parseTimedAbilityEffect, abilityEffectPrevention, abilityEffectReduction } from './ability-effects.mjs';
import { activeOf, evolvedView, isAttached, isRoot, topPokemonCard, unattachedIn } from '../pokemon-in-play.mjs';
import { isAncientCard, isFutureCard } from './paradox-tags.mjs';
import { legacyPowerStopCondition, parseLegacyDamageModifier } from './legacy-power-wording.mjs';
import { normalizeStage } from './evolution.mjs';
import { findCard } from '../state.mjs';
import { symbolizeTypeWords } from './attack-text.mjs';
import { prizesTakenOf } from '../formats.mjs';

const lower = (v) => String(v ?? '').toLowerCase();

const standingIn = (cards) => unattachedIn(cards).filter((c) => !c.attached);

/** Unique cards, deduped by instanceId when present, else by identity. */
function dedupe(cards) {
  const out = [];
  for (const card of cards || []) {
    if (!card) continue;
    const seen = out.some((c) => sameCard(c, card));
    if (!seen) out.push(card);
  }
  return out;
}

/**
 * Cards whose text says "doesn't stack" contribute once per printed effect,
 * however many copies sit in play (keyed by normalised text).
 */
function nonStackingOnce(cards) {
  const seen = new Set();
  return cards.filter((card) => {
    const t = cardAbilityText(card);
    // "You can't apply more than 1 Armor of the Sunne Ability at a time" (Solgaleo) is the same clause.
    // Unified Defense scales by "each Pokémon with the Ability X in play", so one copy already
    // carries the whole count (abilityHolderCount); it is keyed by Ability name across wordings.
    const counted = /for each pok[eé]mon with the ability ([a-z0-9 '’-]+?) in play/.exec(t.toLowerCase())?.[1];
    if (!counted && !/doesn't stack|does not stack|can't (?:apply|have) more than 1 [^.]*? (?:ability|in effect) at a time/.test(t)) return true;
    const key = counted ? `counted:${counted}` : t.replace(/\s+/g, ' ').trim();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * The same in-play Pokémon: identical objects, or the same instanceId. An evolved Pokémon's
 * view (evolvedView) is a copy of its root, so position lists holding roots match by id.
 */
function sameCard(a, b) {
  if (!a || !b) return false;
  return a === b || (a.instanceId != null && a.instanceId === b.instanceId);
}

const containsCard = (cards, card) => (cards || []).some((c) => sameCard(c, card));

// Each in-play Pokémon as its evolved view: an evolution's printed Ability sits on the top
// card, not on the root Basic (pokemon-in-play.mjs).
function inPlayViews(zoneCards) {
  const cards = zoneCards || [];
  return standingIn(cards)
    .filter(isPokemon)
    .map((root) => evolvedView(cards, root));
}

function sideInPlay(ctx = {}) {
  return inPlayViews(ctx.sideCards || ctx.inPlayCards);
}

function opponentInPlay(ctx = {}) {
  return inPlayViews(ctx.opponentSideCards);
}

function holderZone(card, ctx = {}) {
  if (containsCard(ctx.sideActive, card)) return 'active';
  if (containsCard(ctx.sideBench, card)) return 'bench';
  return null;
}

/** Energy cards attached to `pokemon` in a zone list (instanceId or image link). */
// Zygarde Aura Break (customhb): "{Y} Energy attached to your Pokémon also count as {D} Energy, and
// {D} Energy attached to your Pokémon also count as {Y} Energy." (energy-effects.mjs alsoCountsAs
// pays costs with it; these readers count typed Energy with it.)
const ALSO_COUNTS_AS =
  /\{([a-z])\} energy attached to your pok[eé]mon also counts? as \{([a-z])\} energy(?:, and \{([a-z])\} energy attached to your pok[eé]mon also counts? as \{([a-z])\} energy)?/;

/** `[from, to]` lower-case type pairs the live Aura Break holders on the side in `ctx` add. */
function energyAlsoCountsOnSide(ctx = {}) {
  const pairs = [];
  for (const holder of dedupe(sideInPlay(ctx))) {
    const m = ALSO_COUNTS_AS.exec(cardAbilityText(holder));
    if (!m || isAbilitySuppressed(holder, ctx)) continue;
    pairs.push([lower(TYPE_LETTER[m[1]]), lower(TYPE_LETTER[m[2]])]);
    if (m[3]) pairs.push([lower(TYPE_LETTER[m[3]]), lower(TYPE_LETTER[m[4]])]);
  }
  return pairs;
}

/** Whether attached Energy `energy` counts as `want` (a lower-case type), Aura Break's pairs included. */
function energyCountsAs(energy, want, pairs = []) {
  const own = [energy?.energyType, ...(Array.isArray(energy?.types) ? energy.types : []), energy?.name].map(lower).join(' ');
  if (own.includes(want)) return true;
  return pairs.some(([from, to]) => to === want && own.includes(from));
}

function attachedEnergy(pokemon, cards = []) {
  if (!pokemon) return [];
  return (cards || []).filter((c) => {
    if (!c || c === pokemon) return false;
    const attached =
      (pokemon.instanceId != null && c.attachedTo === pokemon.instanceId) ||
      Boolean(pokemon.image && c.image?.relative === pokemon.image);
    // A Tool with "Energy" in its name (Ancient Booster Energy Capsule) is not an Energy card.
    return attached && isEnergy(c);
  });
}

function energyTypeOf(card) {
  if (!card) return '';
  return lower(card.energyType || (Array.isArray(card.types) ? card.types[0] : ''));
}

function hasEnergyOfType(pokemon, cards, typeName) {
  const want = lower(typeName);
  return attachedEnergy(pokemon, cards).some((e) => {
    const type = energyTypeOf(e);
    if (type === want) return true;
    if (want === 'darkness' && type === 'dark') return true;
    return lower(e.name).includes(want);
  });
}

/** {X} symbols in a text mapped to type names, in order of appearance. */
function typeSymbols(text) {
  return [...String(text).matchAll(/\{([a-z])\}/g)]
    .map((m) => TYPE_LETTER[m[1]])
    .filter(Boolean);
}

/** Canonical (capitalised) type name for a symbol letter. */
function typeName(letter) {
  const lower = TYPE_LETTER[letter];
  return lower ? lower[0].toUpperCase() + lower.slice(1) : null;
}

/**
 * The printed "from your opponent's {R} and {W} Pokémon" requirement, checked
 * here so `reductionForCard`'s generic symbol scan can be skipped: that scan
 * also fires on defender conditions like "that have any {W} Energy attached".
 */
function attackerTypeRequirementMet(text, attacker) {
  // customhb Mega Venusaur ex Thick Fat: "from attacks from {R} or {W} Pokémon" names no owner.
  const m =
    text.match(/opponent's ((?:\{[a-z]\}\s*(?:and|or)?\s*)+)pok[eé]mon/) ||
    text.match(/attacks from ((?:\{[a-z]\}\s*(?:and|or)?\s*)+)pok[eé]mon/);
  if (!m) return true;
  const need = typeSymbols(m[1]);
  return need.some((ty) => attackerTypes(attacker).includes(lower(ty)));
}

/**
 * The printed "If you have … in play" / "If this Pokémon has … attached"
 * conditions that gate a passive reader. Unverifiable conditions fail closed.
 */
function inPlayConditionMet(text, target, ctx) {
  const anyEnergy = text.match(
    /if (?:this pok[eé]mon|it) has any \{([a-z])\} energy attached/
  );
  if (anyEnergy) {
    const type = TYPE_LETTER[anyEnergy[1]];
    if (!hasEnergyOfType(target, ctx.sideCards || ctx.inPlayCards, type)) return false;
  }
  const teamEnergy = text.match(
    /that (?:has|have) any \{([a-z])\} energy attached/
  );
  if (teamEnergy) {
    const type = TYPE_LETTER[teamEnergy[1]];
    if (!hasEnergyOfType(target, ctx.sideCards || ctx.inPlayCards, type)) return false;
  }
  if (/if (?:this pok[eé]mon|it) has any (?:special )?energy attached/.test(text)) {
    const attached = attachedEnergy(target, ctx.sideCards || ctx.inPlayCards);
    // Tyrantrum Tyrannically Gutsy (customcheck-010): "any Special Energy" is not met by a Basic Energy.
    const wanted = /if (?:this pok[eé]mon|it) has any special energy attached/.test(text)
      ? attached.filter((e) => !isBasicEnergy(e))
      : attached;
    if (wanted.length === 0) return false;
  }
  // Shelgon Energy Guard (sm7.5-43): "If this Pokémon has any basic Energy attached to it".
  const anyBasic = /if (?:this pok[eé]mon|it) has any basic energy attached/.test(text);
  if (anyBasic && !attachedEnergy(target, ctx.sideCards || ctx.inPlayCards).some((e) => isBasicEnergy(e))) {
    return false;
  }
  const energyCount = text.match(
    /if (?:this pok[eé]mon|it) has (\d+) or more \{([a-z])\} energy attached/
  );
  if (energyCount) {
    const type = lower(TYPE_LETTER[energyCount[2]]);
    const n = attachedEnergy(target, ctx.sideCards || ctx.inPlayCards).filter(
      (e) => energyTypeOf(e) === type
    ).length;
    if (n < Number(energyCount[1])) return false;
  }
  if (/if (?:this pok[eé]mon|it) has full hp/.test(text)) {
    if ((target?.damage || 0) > 0) return false;
  }
  // Cramorant Lost Provisions: a Lost Zone count the caller supplies; no count fails closed.
  const lostZoneNeed = text.match(/if you have (\d+) or more cards in the lost zone/);
  if (lostZoneNeed && !(Number(ctx.ownLostZoneCount) >= Number(lostZoneNeed[1]))) return false;
  // Heat Rotom Roto Motor (customhb): "If you have 9 or more Pokémon Tool cards in your discard
  // pile" counts the caller's own discard pile; no pile supplied fails closed.
  const discardNeed = text.match(/if you have (\d+) or more (.+?) cards? in your discard pile/);
  if (discardNeed) {
    const matching = (ctx.ownDiscard || []).filter((card) => matchesSearch(card, discardNeed[2]));
    if (matching.length < Number(discardNeed[1])) return false;
  }
  const energyCondition =
    anyEnergy ||
    teamEnergy ||
    energyCount ||
    anyBasic ||
    /if (?:this pok[eé]mon|it) has any (?:special )?energy attached/.test(text);
  // Kecleon Unit Color: "As long as this Pokémon has Unit Energy {G}{R}{W} attached to it" names
  // an Energy card, compared in symbols.
  const namedEnergy = energyCondition ? null : text.match(/has ([a-z .'’-]*energy ?(?:\{[a-z]\})+) attached/);
  if (namedEnergy) {
    const wanted = namedEnergy[1].trim();
    const attached = attachedEnergy(target, ctx.sideCards || ctx.inPlayCards);
    if (!attached.some((c) => lower(symbolizeTypeWords(c.name || '')) === wanted)) return false;
  }
  // customhb Mega Absol Z ex Sharpness: "If this Pokémon has a Pokémon Tool attached" needs a Tool on it.
  if (/if (?:this pok[eé]mon|it) has an? pok[eé]mon tool attached/.test(text)) {
    if (attachedTools(target, ctx.sideCards || ctx.inPlayCards).length === 0) return false;
  }
  // "has less Energy attached … than" (Drizzile Secret Strategy) compares counts; BONUS_CONDITIONS reads it.
  const namedTool = energyCondition || namedEnergy || /has (?:less|fewer|more) energy attached/.test(text)
    ? null
    : text.match(/has (?:a )?([a-z0-9 .'’-]+?) attached/);
  if (namedTool && !/pok[eé]mon tool/.test(namedTool[1])) {
    const tool = lower(namedTool[1]).trim();
    const attached = attachedTools(target, ctx.sideCards || ctx.inPlayCards);
    if (!attached.some((c) => lower(c.name).includes(tool))) return false;
  }
  const oppHand = text.match(
    /if your opponent has exactly (\d+) cards? in their hand/
  );
  if (oppHand && ctx.opponentHandCount != null) {
    if (Number(ctx.opponentHandCount) !== Number(oppHand[1])) return false;
  }
  const named = text.match(/if you have (.+?) in play/);
  if (named) {
    const family = named[1].trim();
    if (family.includes('{')) {
      const symbols = typeSymbols(family);
      const wantsMega = /mega evolution/.test(family);
      const wantsEx = /pok[eé]mon ex/.test(family);
      const has = sideInPlay(ctx).some((c) => {
        if (symbols.length && !symbols.some((ty) => attackerTypes(c).includes(lower(ty))))
          return false;
        if (wantsMega && !isMegaCard(c)) return false;
        if (wantsEx && !isExCard(c)) return false;
        return true;
      });
      if (!has) return false;
    } else {
      const has = sideInPlay(ctx).some((c) => lower(c.name).includes(family));
      if (!has) return false;
    }
  }
  return true;
}

/**
 * Attacker qualifiers for damage-bonus text: printed type filter, name
 * exclusions, "this Pokémon" scope, defender position and in-play conditions.
 */
function attackerQualifies(text, attacker, holder, ctx) {
  if (!attacker) return false;
  const scope = bonusScope(text);
  if (!scope) return false;
  if (scope.kind === 'self' && !sameCard(holder, attacker)) return false;
  if (scope.kind === 'team') {
    const except = text.match(/\((?:excluding|except) [^)]*\)|, except any [^,]+,/)?.[0] || '';
    if (!attackerInCategory(`${scope.category} ${except}`, attacker, holder)) return false;
  }
  if (/to your opponent's active pok[eé]mon|to the active pok[eé]mon/.test(text)) {
    if (ctx.isActive === false) return false;
  }
  return true;
}

/**
 * Conditions on the holder/source side for reduction and prevention: target
 * zone, Rule Box filter, attacker energy/tool requirements, holder position
 * and in-play conditions. Unverifiable holder position fails closed.
 */
function sourceConditionMet(text, holder, target, attacker, ctx) {
  // "…done to your Benched {D} Pokémon" (Umbreon Dark Shield): Benched only, and only that type.
  const benchTarget = text.match(/(?:to|of) your benched ((?:\{[a-z]\}\s*)*)pok[eé]mon/);
  if (benchTarget) {
    if (ctx.zone !== 'bench' && ctx.isActive !== false) return false;
    const symbols = typeSymbols(benchTarget[1]);
    if (symbols.length && !symbols.some((ty) => attackerTypes(target).includes(lower(ty)))) return false;
  }
  if (/don't have a rule box/.test(text) && isRuleBoxPokemon(target)) return false;
  // Orthworm Earth Eater (custom set): the shield holds only while the attacker has that Energy.
  const oppEnergyShield = text.match(
    /if your opponent's active pok[eé]mon has any \{([a-z])\} energy attached, prevent all damage/
  );
  if (oppEnergyShield && !hasEnergyOfType(attacker, ctx.opponentSideCards, TYPE_LETTER[oppEnergyShield[1]])) {
    return false;
  }
  const attackerEnergy = text.match(
    /from your opponent's pok[eé]mon that have (\d+) or less energy attached/
  );
  if (attackerEnergy) {
    const count = attachedEnergy(attacker, ctx.opponentSideCards).length;
    if (count > Number(attackerEnergy[1])) return false;
  }
  if (/your opponent's active pok[eé]mon/.test(text) && ctx.attackerIsActive === false) {
    return false;
  }
  // customhb Skrelp Camouflage: "If your opponent's Active Pokémon is a Pokémon ex, GX, or VMAX, prevent ...".
  const attackerKinds = /if your opponent's active pok[eé]mon is a pok[eé]mon ((?:ex|gx|vmax|v)(?:(?:,|,? or|,? and) (?:ex|gx|vmax|v))*),/.exec(text);
  if (attackerKinds) {
    const kindChecks = { ex: isExCard, gx: isGxCard, vmax: isVmaxCard, v: isVCard };
    const kinds = attackerKinds[1].match(/vmax|gx|ex|v/g) || [];
    if (!kinds.some((kind) => kindChecks[kind](attacker))) return false;
  }
  // customhb Skrelp Camouflage (me04-058 edit): "If your opponent's Active Pokémon has a Rule Box, prevent …".
  if (/if your opponent's active pok[eé]mon has a rule box/.test(text) && !isRuleBoxPokemon(attacker)) return false;
  if (/that has a pok[eé]mon tool attached/.test(text)) {
    if (attachedTools(attacker, ctx.opponentSideCards).length === 0) return false;
  }
  if (/active evolution pok[eé]mon/.test(text) && !isEvolutionCard(target)) {
    return false;
  }
  if (/as long as this pok[eé]mon is on your bench/.test(text)) {
    if (holderZone(holder, ctx) !== 'bench') return false;
  }
  if (/as long as this pok[eé]mon is (?:in the active spot|your active pok[eé]mon)/.test(text)) {
    if (holderZone(holder, ctx) !== 'active') return false;
  }
  return inPlayConditionMet(text, target, ctx);
}

// "your Solgaleo and Lunala take 50 less damage": the printed names a team reduction covers, or
// null when the wording names a category ("your Pokémon", "your {W} Pokémon") instead.
function namedReductionTargets(text) {
  const plain = "(?:(?!pok[eé]mon)[a-z0-9 .'’-])+?";
  const m = text.match(new RegExp(`\\byour (${plain}(?: and ${plain})*) take \\d+ less damage`));
  // Stakataka-GX Ultra Wall (sm7-102): "your Ultra Beasts" is a kind, not a printed name.
  if (m && /^ultra beasts?$/.test(m[1].trim())) return null;
  return m ? m[1].split(' and ').map((n) => n.trim()) : null;
}

/** "your Ultra Beasts take … less damage": the reduction covers Ultra Beasts only. */
function reductionKindMet(text, target) {
  if (/\byour ultra beasts? take \d+ less damage/.test(text)) return isUltraBeastCard(target);
  return true;
}

/** True when the holder itself is the only legal target ("this Pokémon"). */
// "take" too: customhb Registeel Unified Defense prints "This Pokémon take 10 less damage".
function isSelfScoped(text) {
  return /this pok[eé]mon takes?\b|this pokemon takes?\b|attacks used by your opponent's active pok[eé]mon do|this pok[eé]mon's attacks do|attacks used by this pok[eé]mon do/.test(
    text
  );
}

// --- damage bonus --------------------------------------------------------

// A holder's text with its own printed name read as "this pokémon": older cards say "Scizor ex
// does 40 more damage" / "each of Ursaring's attacks" where newer ones say "this Pokémon" (I158).
export function selfNamedText(holder) {
  const t = cardAbilityText(holder);
  const name = lower(holder?.name).trim();
  if (!name) return t;
  const short = name.replace(/ (?:lv\.x|gl|fb|g|c|gx|ex)$/, '').trim();
  let out = t;
  for (const printed of new Set([name, short])) {
    if (printed.length < 3) continue;
    const escaped = printed.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    // "your Passimian's attacks" (Passimian Power Huddle, sm5-70) names every copy, not the holder.
    out = out.replace(new RegExp(`(?<![\\w'])(?<!\\byour )${escaped}(?![\\w-])`, 'g'), 'this pokémon');
  }
  return out;
}

// Who a damage-bonus Ability boosts: `self` (the holder's own attacks) or `team` with the printed
// attacker category ("your Basic {L} Pokémon's attacks", "attacks used by your Cynthia's
// Pokémon", "your Nidoqueen's attacks"). Null when the wording names no attacker.
function bonusScope(text) {
  if (
    /(?:attacks used by|attacks made by|attacks of|each of) this pok[eé]mon|this pok[eé]mon(?:'s)? attacks?|this pok[eé]mon does|its attacks|it['’]s attacks|the attacks it uses/.test(
      text
    )
  ) {
    return { kind: 'self' };
  }
  const team =
    text.match(/(?:attacks used by|the attacks of|attacks by) (?:each of )?your ([^.]*?pok[eé]mon(?:-gx|-ex| ex| v| vmax)?)/) ||
    text.match(/(?:each of )?your ([^.]*?pok[eé]mon(?:-gx|-ex| ex| v| vmax)?)(?:'s| that)[^.]*? do(?:es)? \d+ more damage/) ||
    text.match(/each of your ([^.]*?pok[eé]mon(?:-gx|-ex| ex| v| vmax)?) does \d+ more damage/) ||
    text.match(/your ([a-z0-9 .’'-]+?)'s (?:and [a-z0-9 .’'-]+?'s )?attacks/);
  if (team) return { kind: 'team', category: team[0] };
  return null;
}

// The printed attacker category a team bonus is limited to.
function attackerInCategory(category, attacker, holder) {
  const c = lower(category);
  const types = attackerTypes(attacker);
  const symbols = typeSymbols(c);
  if (symbols.length && !symbols.some((ty) => types.includes(lower(ty)))) return false;
  if (/\bbasic\b/.test(c) && !isBasicPokemon(attacker)) return false;
  if (/evolution|evolved/.test(c) && !isEvolutionCard(attacker)) return false;
  if (/stage 2/.test(c) && lower(attacker?.stage) !== 'stage 2') return false;
  if (/pok[eé]mon-gx|pok[eé]mon gx/.test(c) && !isGxCard(attacker)) return false;
  if (/pok[eé]mon-ex|pok[eé]mon ex/.test(c) && !isExCard(attacker)) return false;
  const subtypes = (attacker?.subtypes || []).map(lower);
  for (const style of ['rapid strike', 'single strike', 'fusion strike']) {
    if (c.includes(style) && !subtypes.includes(style)) return false;
  }
  if (/\bancient\b/.test(c) && !isAncientCard(attacker)) return false;
  if (/\bfuture\b/.test(c) && !isFutureCard(attacker)) return false;
  if (/team plasma/.test(c) && !/plasma/.test(`${lower(attacker?.name)} ${subtypes.join(' ')}`)) {
    return false;
  }
  if (/that evolve from ([a-z]+)/.test(c) && lower(attacker?.evolvesFrom) !== c.match(/that evolve from ([a-z]+)/)[1]) {
    return false;
  }
  if (/δ|delta/.test(c)) return false;
  // A trainer's or a named Pokémon's possessive: "your Hop's Pokémon", "your Registeel's attacks".
  const owners = [...c.matchAll(/(?:your |and )([a-z0-9 .’'-]+?)'s\b/g)]
    .map((m) => m[1].trim())
    .filter((n) => !/pok[eé]mon/.test(n));
  if (owners.length && !owners.some((n) => lower(attacker?.name).includes(n))) return false;
  const except = c.match(/(?:excluding|except any) ([a-z0-9 .’'é-]+?)(?:\)|,|$)/)?.[1].trim();
  // "except any Iron Crown ex" reads "except any this pokémon" once the holder's name is folded.
  if (except === 'this pokémon' && lower(attacker?.name) === lower(holder?.name)) return false;
  if (except && except !== 'this pokémon' && lower(attacker?.name).includes(except.replace(/-ex\b/, '').trim())) {
    return false;
  }
  return true;
}

// Leading conditions a damage bonus is printed behind. Each returns true/false when it can be
// checked from the holder and ctx, or undefined when the wording is not this condition. An
// unrecognised condition fails closed: a bonus that should not apply is worse than a missed one.
const BONUS_CONDITIONS = [
  (c, holder) => {
    const m = c.match(/this pok[eé]mon's remaining hp is (\d+) or less/);
    if (!m) return undefined;
    return (holder?.hp || 0) - (holder?.damage || 0) <= Number(m[1]);
  },
  (c, holder) => {
    const m = c.match(/this pok[eé]mon has (?:any|(\d+) or more) damage counters? on it/);
    if (!m) return undefined;
    return (holder?.damage || 0) >= (m[1] ? Number(m[1]) * 10 : 10);
  },
  // customhb Zweilous Hostility: "If your opponent's Active Pokémon has a Special Condition".
  (c, _holder, _ctx, defender) => {
    if (!/^your opponent's active pok[eé]mon has a special condition$/.test(c)) return undefined;
    return Boolean(defender?.specialCondition) || defender?.poisoned === true || defender?.burned === true;
  },
  (c, holder) => {
    if (!/this pok[eé]mon is affected by a special condition/.test(c)) return undefined;
    return Boolean(holder?.specialCondition) || holder?.poisoned === true || holder?.burned === true;
  },
  (c, holder, ctx) => {
    const m = c.match(/this pok[eé]mon is (on your bench|your active pok[eé]mon|in the active spot)/);
    if (!m) return undefined;
    const zone = holderZone(holder, ctx);
    return /bench/.test(m[1]) ? zone === 'bench' : zone === 'active';
  },
  (c, holder) => {
    if (!/this pok[eé]mon is an evolved pok[eé]mon/.test(c)) return undefined;
    return isEvolutionCard(holder);
  },
  (c, _holder, ctx) => {
    const m = c.match(/your opponent has (\d+) or (?:less|fewer) prize cards? (?:left|remaining)/);
    if (!m) return undefined;
    if (ctx.opponentPrizesLeft == null) return false;
    return ctx.opponentPrizesLeft <= Number(m[1]);
  },
  (c, _holder, ctx) => {
    if (!/you have more prize cards (?:left|remaining) than your opponent/.test(c)) return undefined;
    if (ctx.ownPrizesLeft == null || ctx.opponentPrizesLeft == null) return false;
    return ctx.ownPrizesLeft > ctx.opponentPrizesLeft;
  },
  (c, _holder, ctx) => {
    if (!/you have the same number of cards in your hand as your opponent/.test(c)) return undefined;
    if (ctx.ownHandCount == null || ctx.opponentHandCount == null) return false;
    return ctx.ownHandCount === ctx.opponentHandCount;
  },
  // customhb Heatran GX Flash Fire: "If your opponent's Active Pokémon has any {R} Energy attached and
  // damages this Pokémon": the attack that last damaged the holder came from an Active with that Energy.
  (c, holder, ctx) => {
    const m = c.match(/your opponent's active pok[eé]mon has any \{([a-z])\} energy attached and damages this pok[eé]mon/);
    if (!m) return undefined;
    const hit = holder?.attackDamageTaken;
    if (!hit || ctx.turnNumber == null || Number(hit.turn) !== Number(ctx.turnNumber) - 1) return false;
    return (hit.attackerEnergyTypes || []).includes(lower(TYPE_LETTER[m[1]]));
  },
  // Drizzile Secret Strategy (customhb-1154): "If this Pokémon has less Energy attached to it than your opponent's Active
  // Pokémon, …" — Energy cards on each.
  (c, holder, ctx, defender) => {
    if (!/this pok[eé]mon has (?:less|fewer) energy attached(?: to it)? than your opponent's active pok[eé]mon/.test(c)) return undefined;
    const target = defender || opponentInPlay(ctx).find(isRoot);
    if (!holder || !target) return false;
    return attachedEnergy(holder, ctx.sideCards || []).length < attachedEnergy(target, ctx.opponentSideCards || []).length;
  },
  // customhb Mega Glimmora ex Adaptability: "this Pokémon has both a {D} Energy and a {F} Energy attached to it".
  (c, holder, ctx) => {
    const m = c.match(/this pok[eé]mon has both an? \{([a-z])\} energy and an? \{([a-z])\} energy attached to it/);
    if (!m) return undefined;
    return [m[1], m[2]].every((letter) => hasEnergyOfType(holder, ctx.sideCards || ctx.inPlayCards, TYPE_LETTER[letter]));
  },
  // Energy / Tool / full-HP / "if you have X in play" clauses: inPlayConditionMet reads them.
  (c) =>
    /this pok[eé]mon has (?:any|full|\d+ or more)|(?:has|have) any \{[a-z]\} energy|you have [^,]+ in play|has (?:a )?[a-z0-9 .'’-]+ attached/.test(
      c
    )
      ? true
      : undefined,
];

function bonusConditionMet(text, holder, attacker, ctx, defender) {
  // Tauros Reckless (customhb-460): "Attacks made by this Pokémon while Confused do 20 more damage."
  if (/this pok[eé]mon while confused do \d+ more damage/.test(text) && holder?.specialCondition !== 'Confused') return false;
  const clause = text.match(/^(?:if|as long as) ([^,]+),/)?.[1];
  if (clause) {
    const verdicts = BONUS_CONDITIONS.map((check) => check(clause, holder, ctx, defender));
    if (verdicts.every((v) => v === undefined)) return false;
    if (verdicts.some((v) => v === false)) return false;
  }
  return inPlayConditionMet(text, attacker, ctx) && anyInPlayMet(text, holder, ctx);
}

// "… for any Beedrill in play (both yours and your opponent's)": a Pokémon with that name on
// either side. The holder's own name reads as "this pokémon" once folded (selfNamedText).
function anyInPlayMet(text, holder, ctx) {
  const wanted = text.match(/for any (.+?) in play/)?.[1];
  if (!wanted) return true;
  const name = wanted === 'this pokémon' ? lower(holder?.name) : lower(wanted);
  return [...sideInPlay(ctx), ...opponentInPlay(ctx)].some((c) => lower(c.name).includes(name));
}

// The defender a bonus names ("to your opponent's Active Evolution Pokémon", "to {D} Pokémon",
// "… Pokémon VMAX", "… that has an Ability"). Bench-only targets never apply to Active damage.
function defenderQualifies(text, defender) {
  const target = text.match(/more damage to ([^(.]+?)(?:\s*\(|\.|,|$)/)?.[1];
  if (!target) return true;
  const t = lower(target);
  if (/benched/.test(t)) return false;
  if (/that pok[eé]mon/.test(t)) return false;
  if (!defender) return true;
  const symbols = typeSymbols(t);
  if (symbols.length && !symbols.some((ty) => attackerTypes(defender).includes(lower(ty)))) {
    return false;
  }
  if (/evolution pok[eé]mon/.test(t) && !isEvolutionCard(defender)) return false;
  if (/vmax/.test(t) && !isVmaxCard(defender)) return false;
  if (/pok[eé]mon v\b/.test(t) && !isVCard(defender)) return false;
  if (/that has an ability/.test(t) && !cardAbilityText(defender)) return false;
  return true;
}

/**
 * Flat damage the attacker's (and its team's) abilities add before Weakness
 * and Resistance. Scaling wordings ("for each …") are skipped: they need live
 * counts and would otherwise be added as a flat number. The holder's printed
 * attacker scope, leading condition and defender filter must all hold (I158).
 */
export function abilityDamageBonus(attacker, defender, ctx = {}) {
  if (!attacker) return 0;
  let total = 0;
  // "for any X in play" bonuses are one effect however many copies of the text are in play.
  const onceTexts = new Set();
  for (const holder of nonStackingOnce(dedupe([attacker, ...sideInPlay(ctx)]))) {
    const t = selfNamedText(holder);
    if (!t || !parseDamageBonus(holder).bonus) continue;
    if (isAbilitySuppressed(holder, ctx)) continue;
    // "for each Prize card your opponent has taken" (Kingambit) scales the bonus; any other
    // "for each" is not read.
    const perOpponentPrize = /for each prize card your opponent has taken/.test(t);
    // Gyarados Moxie (customhb): "for each Prize card you have taken".
    const perOwnPrize = /for each prize card you have taken/.test(t);
    // Huge Power: each differently named Energy card (a special Energy counts apart
    // from the basic of its type) attached to the attacker adds the printed bonus.
    const perUniqueEnergy = /for each unique type of energy attached to it/.test(t);
    // customhb Zacian ex Intrepid Sword: "for each Energy attached to it" counts every attached Energy card.
    const perAttachedEnergy = /for each energy attached to (?:it|this pok[eé]mon)/.test(t);
    // customhb Mega Tatsugiri ex Special Order: "for each Special Energy attached to this Pokémon".
    const perSpecialEnergy = /for each special energy attached to (?:it|this pok[eé]mon)/.test(t);
    // Beedrill Hivemind (customhb): "for each Beedrill in play (both yours and your opponent's)".
    // The printed name, before selfNamedText folds the holder's own name into "this pokémon".
    const perNamed = /for each ([a-z][a-z' -]*?) in play \(both yours and your opponent's\)/.exec(
      lower(cardAbilityText(holder))
    )?.[1];
    // Charizard Resolute Flame (sm7.5-3): "for each of their Pokémon-GX and Pokémon-EX in play".
    const perOpponentGxEx = /for each of (?:their|your opponent's) pok[eé]mon-gx and pok[eé]mon-ex in play/.test(t);
    // Kleavor V Berserker (customhb-1214): "For each damage counter on this Pokémon, it's attacks do
    // 10 more damage."
    const perDamageCounter = /for each damage counter on this pok[eé]mon/.test(t);
    const scalesKnownWay =
      perOpponentPrize || perOwnPrize || perUniqueEnergy || perAttachedEnergy || perSpecialEnergy || perNamed || perOpponentGxEx || perDamageCounter;
    if (/for each/.test(t) && !scalesKnownWay) continue;
    // An activated power's "during your next turn … more damage" is its effect, not a passive.
    // A when-played trigger's boost (Ludicolo Enthusiastic Dance, ruling 1586) is a
    // turnDamageBonusAbility step on use, never a standing passive.
    if (
      /^(?:once during your turn|as often as you like|when you play this pok[eé]mon)/.test(t)
    ) {
      continue;
    }
    // A timed effect's own wording (design 075 slice 3) only describes what using
    // the Ability does; the used effect lives on player.abilityEffects / the turn
    // bonuses, never as a passive.
    if (parseTimedAbilityEffect(t)) continue;
    if (!attackerQualifies(t, attacker, holder, ctx)) continue;
    if (!bonusConditionMet(t, holder, attacker, ctx, defender)) continue;
    if (!defenderQualifies(t, defender)) continue;
    if (/for any .+ in play/.test(t)) {
      if (onceTexts.has(t)) continue;
      onceTexts.add(t);
    }
    const bonus = parseDamageBonus(holder).bonus;
    if (perUniqueEnergy) {
      const unique = new Set(attachedEnergy(attacker, ctx.sideCards).map(energyIdentity));
      unique.delete('');
      total += bonus * unique.size;
      continue;
    }
    if (perAttachedEnergy) {
      total += bonus * attachedEnergy(attacker, ctx.sideCards).length;
      continue;
    }
    if (perSpecialEnergy) {
      total += bonus * attachedEnergy(attacker, ctx.sideCards).filter((e) => !isBasicEnergy(e)).length;
      continue;
    }
    if (perDamageCounter) {
      total += bonus * Math.floor((Number(attacker.damage) || 0) / 10);
      continue;
    }
    if (perNamed) {
      const named = sideTops([...(ctx.sideCards || []), ...(ctx.opponentSideCards || [])]).filter(
        (top) => lower(top.name) === perNamed
      );
      total += bonus * named.length;
      continue;
    }
    if (perOpponentGxEx) {
      total += bonus * sideTops(ctx.opponentSideCards || []).filter((top) => isGxCard(top) || isExCard(top)).length;
      continue;
    }
    if (perOwnPrize) {
      if (ctx.ownPrizesLeft != null) total += bonus * prizesTakenOf(ctx.ownPrizesTaken, ctx.ownPrizesLeft, ctx.ownDeckFormat);
      continue;
    }
    if (!perOpponentPrize) {
      total += bonus;
      continue;
    }
    // Unknown remaining Prizes fail closed.
    if (ctx.opponentPrizesLeft == null) continue;
    total += bonus * prizesTakenOf(ctx.opponentPrizesTaken, ctx.opponentPrizesLeft, ctx.opponentDeckFormat);
  }
  return total + inPlayEnergyBonus(attacker, ctx) - toolGatedAttackPenalty(attacker, ctx);
}

// customhb Hisuian Overqwil Merciless: "If your opponent's Active Pokémon is Poisoned, this Pokémon's
// attacks do double damage to it (Before applying Weakness and Resistance.)"
const DOUBLE_DAMAGE_VS_POISONED =
  /if your opponent's active pok[eé]mon is poisoned, this pok[eé]mon's attacks do double damage to it/;

/**
 * The factor the attacker's own Ability multiplies its pre-Weakness damage by (1 when none applies):
 * 2 for Merciless against a Poisoned Active Pokémon. `ctx.defenderIsActive` is false for Bench hits.
 */
export function abilityDamageMultiplier(attacker, defender, ctx = {}) {
  if (!attacker || !defender || ctx.defenderIsActive === false) return 1;
  if (!DOUBLE_DAMAGE_VS_POISONED.test(selfNamedText(attacker).replace(/[’‘]/g, "'"))) return 1;
  if (isAbilitySuppressed(attacker, ctx)) return 1;
  return defender.poisoned === true || defender.specialCondition === 'Poisoned' ? 2 : 1;
}

/**
 * Drednaw V Strong Jaw (customhb): "This Pokémon's attacks do 10 more damage for each {C} in your
 * opponent's Active Pokémon's Retreat Cost. (after applying Weakness and Resistance)." `ctx.
 * defenderRetreatCost` is the Defending Pokémon's current Retreat Cost. `{ beforeWR, afterWR }`.
 */
export function abilityRetreatCostDamageBonus(attacker, ctx = {}) {
  const out = { beforeWR: 0, afterWR: 0 };
  if (!attacker || !(Number(ctx.defenderRetreatCost) > 0)) return out;
  const t = selfNamedText(attacker);
  const m = t.match(
    /this pok[eé]mon's attacks do (\d+) more damage for each \{c\} in your opponent's active pok[eé]mon's retreat cost\.?(?: \((before|after) applying weakness and resistance\))?/
  );
  if (!m || isAbilitySuppressed(attacker, ctx)) return out;
  out[m[2] === 'after' ? 'afterWR' : 'beforeWR'] = Number(m[1]) * Number(ctx.defenderRetreatCost);
  return out;
}

// Aegislash Stance Change (customhb): "As long as this Pokémon has a Pokémon Tool attached, … its
// attacks do 50 less damage."
function toolGatedAttackPenalty(attacker, ctx) {
  const t = selfNamedText(attacker);
  const m = /as long as this pok[eé]mon has a pok[eé]mon tool attached, [^.]*?its attacks do (\d+) less damage/.exec(t || '');
  if (!m || isAbilitySuppressed(attacker, ctx)) return 0;
  const hasTool = (ctx.sideCards || []).some((c) => c.attachedTo === attacker.instanceId && isPokemonToolCard(c));
  return hasTool ? Number(m[1]) : 0;
}

// The Ability ctx of a holder on the attacker's opposing side, seen from that holder's own side.
function opponentHolderCtx(ctx) {
  return {
    ...ctx,
    sideCards: ctx.opponentSideCards,
    opponentSideCards: ctx.sideCards,
    sideActive: ctx.opponentActive,
    sideBench: ctx.opponentBench,
    opponentActive: ctx.sideActive,
    opponentBench: ctx.sideBench,
  };
}

const IN_PLAY_ENERGY_BONUS =
  /(?:^|, )pok[eé]mon that have ((?:\{[a-z]\}(?:,? (?:or )?)?)+) energy attached(?: to them)? do (\d+) more damage/;

/**
 * Kyogre ex Drizzle (customhb 546): "As long as this Pokémon is in play, Pokémon that have {W} or
 * {L} Energy attached to them do 20 more damage with their attacks." Unscoped "Pokémon" boosts
 * attackers on both sides, so holders are read from either side, each with its own suppression.
 */
function inPlayEnergyBonus(attacker, ctx) {
  const holders = [
    ...sideInPlay(ctx).map((holder) => ({ holder, holderCtx: ctx })),
    ...opponentInPlay(ctx).map((holder) => ({ holder, holderCtx: opponentHolderCtx(ctx) })),
  ];
  let total = 0;
  for (const { holder, holderCtx } of holders) {
    const m = cardAbilityText(holder).match(IN_PLAY_ENERGY_BONUS);
    if (!m) continue;
    if (isAbilitySuppressed(holder, holderCtx)) continue;
    const types = typeSymbols(m[1]);
    if (!types.some((type) => hasEnergyOfType(attacker, ctx.sideCards || ctx.inPlayCards, type))) continue;
    total += Number(m[2]);
  }
  return total;
}

// --- damage reduction ----------------------------------------------------

/**
 * Ability damage reduction for the defender, split by the printed placement:
 * `{ beforeWR, afterWR }`. Reuses tool-combat's conditional filters for the
 * attacker/defender requirements.
 */
// "Attacks used by your opponent's (Active) Pokémon do N less damage" is an effect on the
// attacking Pokémon, not on the Defending Pokémon (compendium 2346, 2214).
const ATTACKER_SCOPED_REDUCTION = /attacks used by your opponent's (?:active )?pok[eé]mon[^.]*? do \d+ less damage/;

export function abilityDamageReduction(defender, attacker, ctx = {}) {
  const { beforeWR, afterWR } = abilityDamageReductionScoped(defender, attacker, ctx);
  return { beforeWR, afterWR };
}

/**
 * abilityDamageReduction plus `attackerScoped: { beforeWR, afterWR }` — the share that is an
 * effect on the attacking Pokémon and survives "isn't affected by any effects on the Defending
 * Pokémon" (design 075 slice 18).
 */
export function abilityDamageReductionScoped(defender, attacker, ctx = {}) {
  const out = { beforeWR: 0, afterWR: 0, attackerScoped: { beforeWR: 0, afterWR: 0 } };
  if (!defender) return out;
  for (const holder of nonStackingOnce(dedupe([defender, ...sideInPlay(ctx)]))) {
    // Older prints name the holder ("by attacks to Misty's Cloyster"): read as "this pokémon"
    // so a self-only reduction is not lent to the team.
    if (ctx.holderFilter && !ctx.holderFilter(holder)) continue;
    const t = selfNamedText(holder);
    if (!t || !parseDamageReduction(holder).reduce) continue;
    if (isAbilitySuppressed(holder, ctx)) continue;
    // A timed activated wording ("all of your Pokémon take 100 less …") is its
    // effect on use (player.abilityEffects), not a passive (design 075 slice 3).
    if (parseTimedAbilityEffect(t)) continue;
    if (isSelfScoped(t) && !sameCard(holder, defender)) continue;
    // The printed text, not `t`: `t` reads the holder's own name as "this pokémon".
    const named = namedReductionTargets(lower(cardAbilityText(holder)));
    if (named && !named.some((n) => lower(defender?.name).includes(n))) continue;
    if (!reductionKindMet(t, defender)) continue;
    if (!sourceConditionMet(t, holder, defender, attacker, ctx)) continue;
    if (!attackerTypeRequirementMet(t, attacker)) continue;
    const red = reductionForCard(holder, defender, attacker);
    if (!red) continue;
    const scaled = red * abilityHolderCount(t, ctx, holder);
    const timing = /before applying weakness (?:and|or) resistance/.test(t) ? 'beforeWR' : 'afterWR';
    out[timing] += scaled;
    if (ATTACKER_SCOPED_REDUCTION.test(t)) out.attackerScoped[timing] += scaled;
  }
  // A used timed effect (Shield Star) survives Ability locks and the holder
  // leaving play (rulings 1569, 1801), so it is read with no suppression check.
  const timed = abilityEffectReduction(ctx.abilityEffects, ctx.turnNumber);
  out.beforeWR += timed.beforeWR;
  out.afterWR += timed.afterWR;
  return out;
}

// Regirock / Regice Unified Defense: "take 10 less damage for each Pokémon with the Ability Unified
// Defense in play". In play spans both sides; same-named Abilities do not stack (nonStackingOnce),
// so each holder's own text carries the whole count. Holders count once per name (user ruling:
// two Regice are 10 less, Regice + Regieleki 20 less). 1 when the text has no such scaling.
function abilityHolderCount(text, ctx, holder) {
  // customhb Zamazenta ex Dauntless Shield: "takes 10 less damage for each Energy attached to it".
  if (/for each energy attached to (?:it|this pok[eé]mon)/.test(text)) return attachedEnergy(holder, ctx.sideCards).length;
  // customhb Shelgon Energy Guard: "10 less damage ... for each Basic Energy attached to it".
  if (/for each basic energy attached to (?:it|this pok[eé]mon)/.test(text)) {
    return attachedEnergy(holder, ctx.sideCards).filter((c) => isBasicEnergy(c)).length;
  }
  // Nacli Share Salt (customhb-1191): "for each Nacli you have in play" counts your side's copies. Read
  // off the printed text: `text` folds the holder's own name into "this pokémon".
  const sameName = /for each ([a-z0-9 '’.-]+?) you have in play/.exec(lower(cardAbilityText(holder)))?.[1];
  if (sameName) return sideTops(ctx.sideCards || []).filter((top) => lower(top.name) === sameName).length;
  const named = /for each pok[eé]mon with the ability ([a-z0-9 '’-]+?) in play/.exec(text)?.[1];
  if (!named) return 1;
  const holders = [...sideInPlay(ctx), ...opponentInPlay(ctx)].filter(
    (card) => !isAbilitySuppressed(card, ctx) && (card.abilities || []).some((a) => lower(a?.name) === named)
  );
  return new Set(holders.map((card) => lower(card.name))).size;
}

/**
 * The defender's own "discard up to N cards from your hand; damage reduced by M for each"
 * Poké-Body (Flygon ex Psychic Protector) as `{ max, perCard }`, or null when it has none or
 * the ability is suppressed.
 */
export function abilityHandDiscardProtector(defender, ctx = {}) {
  if (!defender) return null;
  const protector = parseHandDiscardProtector(defender);
  if (!protector || isAbilitySuppressed(defender, ctx)) return null;
  return protector;
}

// --- damage prevention ---------------------------------------------------

const ENERGY_ATTACKER_SHIELD =
  /^if this pok[eé]mon is attacked by a pok[eé]mon that has \{([a-z])\} energy attached, prevent all damage done to this pok[eé]mon by that attack and heal (\d+) damage from this pok[eé]mon\.?$/;

// Mega Zeraora ex Volt Absorb (customhb): the holder heals instead of taking the damage of an
// attack by a Pokémon of the printed type, on the Bench too.
const TYPE_ATTACKER_HEAL =
  /^whenever your opponent attacks, if their active pok[eé]mon is an? \{([a-z])\} (?:type|pok[eé]mon), heal (\d+) damage from this pok[eé]mon instead of taking damage\.?$/;

/**
 * Palossand Water Compaction: an attacker with a `{W}` Energy attached deals this Pokémon no damage
 * and the holder heals. Returns the HP to heal when it applies to `defender` hit by an attacker
 * carrying `attackerEnergyTypes` (lowercase Energy type words), else null. `ctx` is the defender's
 * side context; `ctx.benched` marks a Benched victim. Volt Absorb reads the attacker's own types
 * (`attackerTypeWords`) instead of its Energy.
 */
export function abilityEnergyAttackerShield(defender, attackerEnergyTypes = [], ctx = {}, attackerTypeWords = []) {
  if (!isPokemon(defender)) return null;
  const text = selfNamedText(defender);
  const m = text.match(ENERGY_ATTACKER_SHIELD);
  if (m) {
    if (isAbilitySuppressed(defender, ctx) || ctx.benched) return null;
    const type = lower(TYPE_LETTER[m[1]]);
    return attackerEnergyTypes.some((t) => lower(t) === type) ? Number(m[2]) : null;
  }
  const typed = text.match(TYPE_ATTACKER_HEAL);
  if (!typed || isAbilitySuppressed(defender, ctx)) return null;
  const type = lower(TYPE_LETTER[typed[1]]);
  return attackerTypeWords.some((t) => lower(t) === type) ? Number(typed[2]) : null;
}

const TEAM_WIDE_DAMAGE_SHIELD =
  /(?:^|[.,] )(?:each of |all of )?your pok[eé]mon take \d+ less damage from attacks|prevent all damage done to (?:each of |all of )?your pok[eé]mon by attacks/;

/**
 * A holder whose Ability shields every one of its side's Pokémon by an unqualified "your Pokémon"
 * wording (Bastiodon Ancient Bulwark / Primal Fortress, customhb-874/875) — the readers the
 * Bench damage path consults (attack-damage.mjs benchAbilityShieldedDamage).
 */
export function isTeamWideDamageShield(holder) {
  return TEAM_WIDE_DAMAGE_SHIELD.test(selfNamedText(holder).replace(/[‘’]/g, "'"));
}

/**
 * Ability damage prevention for the defender as `{ preventAll, reduceHp }`,
 * covering the holder and its team (bench/team wordings).
 */
export function abilityDamagePrevention(defender, attacker, ctx = {}) {
  const out = { preventAll: false, reduceHp: 0 };
  if (!defender) return out;
  for (const holder of nonStackingOnce(dedupe([defender, ...sideInPlay(ctx)]))) {
    if (ctx.holderFilter && !ctx.holderFilter(holder)) continue;
    const t = selfNamedText(holder);
    if (!t) continue;
    const parsed = parseDamagePrevention(holder);
    if (!parsed.preventAll && !parsed.reduceHp) continue;
    if (isAbilitySuppressed(holder, ctx)) continue;
    // A timed activated wording ("prevent all damage … until the end of your
    // opponent's next turn") is its effect on use, not a passive.
    if (parseTimedAbilityEffect(t)) continue;
    if (isSelfScoped(t) && !sameCard(holder, defender)) continue;
    if (/to this pok[eé]mon/.test(t) && !sameCard(holder, defender)) continue;
    if (!sourceConditionMet(t, holder, defender, attacker, ctx)) continue;
    const applied = preventionForCard(holder, attacker);
    if (applied.preventAll) out.preventAll = true;
    else out.reduceHp += applied.reduceHp;
  }
  // The used timed effect (Dummy Doll, Stance) survives locks and Bench moves
  // (rulings 1569, 1913, 256): no suppression check here.
  const timed = abilityEffectPrevention(ctx.abilityEffects, defender?.instanceId, ctx.turnNumber);
  if (timed.preventAll) out.preventAll = true;
  return out;
}

const printedName = (card) => lower(card?.name).replace(/[‘’]/g, "'").trim();

/** Whether a parsed WotC damage modifier on `holder` reaches `defender` hit by `attacker`. */
function legacyModifierApplies(spec, holder, defender, attacker, ctx) {
  if (spec.subject !== printedName(holder)) return false;
  if (spec.scope === 'self' && !sameCard(holder, defender)) return false;
  if (spec.holderActive && !holderPositionMet(selfNamedText(holder), holder, ctx)) return false;
  if (spec.scope === 'team') {
    if (sideOf(holder, ctx) !== sideOf(defender, ctx)) return false;
    const holderSide = sideOf(holder, ctx) === 'opponent' ? opponentInPlay(ctx) : sideInPlay(ctx);
    if (spec.unique && holderSide.filter((card) => printedName(card) === spec.subject).length > 1) return false;
  }
  if (spec.attackerBasic && !isBasicPokemon(attacker)) return false;
  if (spec.attackerType && !attackerTypes(attacker).includes(lower(TYPE_LETTER[spec.attackerType]))) return false;
  return true;
}

// Multiscale: "If this Pokémon has full HP, damage done to it by attacks is halved." Full HP is the
// holder condition sourceConditionMet already reads, so the halve shares that check.
const MULTISCALE_HALVE = /if this pok[eé]mon has full hp, damage done to (?:it|this pok[eé]mon) by attacks is halved/;

/** `{ kind: 'halve', round: 'down' }` when the defending holder's Multiscale condition is met, else null. */
function multiscaleHalveSpec(defender, attacker, ctx) {
  const text = cardAbilityText(defender);
  if (!MULTISCALE_HALVE.test(text) || isAbilitySuppressed(defender, ctx)) return null;
  if (!sourceConditionMet(text, defender, defender, attacker, ctx)) return null;
  return { kind: 'halve', round: 'down' };
}

/**
 * WotC Powers that change an attack's damage after Weakness and Resistance (Invisible Wall,
 * Kabuto Armor, Hard Shell, Strange Barrier, Relaxing Scent, Unown D/M/N): the parsed modifiers
 * (legacy-power-wording.mjs) that reach `defender`, in board order. `ctx` is the defender's side
 * context. Apply them with legacy-power-wording.mjs `applyLegacyDamageModifiers`.
 */
export function abilityLegacyDamageModifiers(defender, attacker, ctx = {}) {
  if (!defender) return [];
  const out = [];
  const multiscale = multiscaleHalveSpec(defender, attacker, ctx);
  if (multiscale) out.push(multiscale);
  for (const holder of dedupe([defender, ...sideInPlay(ctx), ...opponentInPlay(ctx)])) {
    const spec = parseLegacyDamageModifier(cardAbilityText(holder));
    if (!spec || isAbilitySuppressed(holder, ctx)) continue;
    if (legacyModifierApplies(spec, holder, defender, attacker, ctx)) out.push(spec);
  }
  return out;
}

/**
 * Ability-combat context for `playerId`: their in-play cards on `side*` and the other player's on
 * `opponent*`, so the readers scope suppression and locks to the right side.
 */
export function sideContextFor(state, playerId) {
  const base = baseSideContext(state, playerId);
  // Dragonite ex Not For You: the side it shields reads no Stadium.
  const shown = stadiumFor(state, playerId);
  return { ...base, toolEffectsBlocked: Boolean(shown) && stadiumBlocksToolEffects(shown), stadium: shown };
}

// The context without Stadium shielding: stadiumEffectsPrevented reads Ability suppression through
// it, and shielding is decided from the same holders.
function baseSideContext(state, playerId) {
  const player = state.players?.[playerId];
  // Players are keyed by id; an unknown caller has no side, so nobody is its opponent either.
  const opponent = player
    ? Object.entries(state.players).find(([id]) => id !== playerId)?.[1]
    : undefined;
  const own = player?.zones || {};
  const other = opponent?.zones || {};
  return {
    sideCards: [...(own.active || []), ...(own.bench || [])],
    opponentSideCards: [...(other.active || []), ...(other.bench || [])],
    sideActive: own.active || [],
    sideBench: own.bench || [],
    opponentActive: other.active || [],
    opponentBench: other.bench || [],
    opponentDeckCount: Array.isArray(other.deck) ? other.deck.length : null,
    // Shiftry Seal Off's abilityLock marker is live only inside its window (isAbilitySuppressed).
    turnNumber: state.turn?.number,
    powersOff: powersOffActive(state),
    toolEffectsBlocked: Boolean(state.stadium) && stadiumBlocksToolEffects(state.stadium),
    stadium: state.stadium || null,
    // Design 094: this side's arrays are exchanged right now, so `zones.bench` is its Active Spot
    // (benchLimitOfSide, activeLimitOfSide). A physical state outside a command (the view) has none.
    zoneFramed: Boolean(state.zoneFrame?.[playerId]),
    // The side's timed activated-Ability effects (design 075 slice 3).
    abilityEffects: player?.abilityEffects || [],
  };
}

/**
 * Goop Gas Attack base5-78 ("All Pokémon Powers stop working until the end of your opponent's
 * next turn"): a live `powersOff` play lock on either player (trainer-steps powersOff).
 */
export function powersOffActive(state) {
  const turn = Number(state?.turn?.number) || 1;
  return Object.values(state?.players || {}).some((player) =>
    (player?.playLocks || []).some((lock) => lock.powersOff && (lock.untilTurn || 0) >= turn)
  );
}

// --- attack effect prevention ----------------------------------------------

// "Prevent all effects of attacks used by your opponent's Pokémon done to this Pokémon. (Damage is
// not an effect.)" and its older wordings ("your opponent's attacks, except damage", "all effects,
// excluding damage"). Groups: holder condition, attack clause, damage exclusion, target.
// Damage-inclusive or attacker-filtered shields ("including damage … by your opponent's
// Pokémon-EX") stay with abilityDamagePrevention; Item/Supporter/Ability shields are other mechanics.
const ATTACK_EFFECT_SHIELD =
  /^(?:as long as this pok[eé]mon ((?:is|has) [^,]+), )?prevent all effects( of (?:your opponent's (?:pok[eé]mon's )?attacks(?: and abilities)?|(?:your )?opponent's attacks|attacks (?:used by|from) your opponent's pok[eé]mon|attacks))?(, (?:except|excluding|other than) damage,)?(?: by an opponent's attack)? done to ([^.(,]+)/;

// The holder's own "As long as this Pokémon …" clause; an unread clause fails closed.
function effectShieldHolderMet(clause, holder, ctx) {
  if (!clause) return true;
  const zone = clause.match(/^is (your active pok[eé]mon|in the active spot|on your bench)$/);
  if (zone) return holderZone(holder, ctx) === (/bench/.test(zone[1]) ? 'bench' : 'active');
  if (/^is an evolved pok[eé]mon$/.test(clause)) return isEvolutionCard(holder);
  if (/^has any .*energy(?: cards)? attached(?: to it)?$/.test(clause)) {
    const zoneCards = ctx.sideCards || ctx.inPlayCards;
    const symbols = typeSymbols(clause);
    if (!symbols.length) return attachedEnergy(holder, zoneCards).length > 0;
    return symbols.every((type) => hasEnergyOfType(holder, zoneCards, type));
  }
  return false;
}

// The printed target of a team shield ("your Basic Team Rocket's Pokémon", "each of your Pokémon
// that has any {M} Energy attached to it", "your {N} Pokémon"). An unread qualifier fails closed.
function effectShieldCovers(target, holder, defender, ctx) {
  let t = target.trim().replace(/ by the attacking pok[eé]mon$/, '');
  if (/^this pok[eé]mon$/.test(t)) return sameCard(holder, defender);
  const team = t.match(/^(?:each of |all of )?your (.+)$/);
  if (!team) return false;
  t = team[1];
  const zoneCards = ctx.sideCards || ctx.inPlayCards;
  const energy = t.match(/ that (?:has|have) (?:any )?(?:\{([a-z])\} )?energy attached(?: to (?:it|them))?$/);
  if (energy) {
    t = t.slice(0, energy.index);
    const ok = energy[1]
      ? hasEnergyOfType(defender, zoneCards, TYPE_LETTER[energy[1]])
      : attachedEnergy(defender, zoneCards).length > 0;
    if (!ok) return false;
  }
  const symbols = typeSymbols(t);
  if (symbols.length && !symbols.some((ty) => attackerTypes(defender).includes(lower(ty)))) return false;
  t = t.replace(/\{[a-z]\}\s*/g, '');
  if (/^basic /.test(t)) {
    if (!isBasicPokemon(defender)) return false;
    t = t.slice(6);
  }
  const owner = t.match(/^(.+?)'s pok[eé]mon$/);
  if (owner) return lower(defender?.name).includes(lower(owner[1]));
  return /^pok[eé]mon$/.test(t);
}

// Alolan Ninetales Luminous Barrier: "Prevent all effects of attacks, including damage, done to this
// Pokémon by your opponent's Pokémon-EX." (customhb-197 prints "Rule Box Pokémon"; the damage half
// lives in abilityDamagePrevention).
const ATTACKER_KIND_SHIELD =
  /^prevent all effects of attacks, including damage, done to this pok[eé]mon by your opponent's (pok[eé]mon-ex|pok[eé]mon-gx|rule box pok[eé]mon)\.?$/;

function attackerKindShields(holder, defender, attacker, ctx) {
  if (!sameCard(holder, defender)) return false;
  const kind = selfNamedText(holder).match(ATTACKER_KIND_SHIELD)?.[1];
  if (!kind || isAbilitySuppressed(holder, ctx)) return false;
  if (/^rule box/.test(kind)) return isRuleBoxPokemon(attacker);
  return /-gx$/.test(kind) ? isGxCard(attacker) : isExCard(attacker);
}

/**
 * Does an Ability on the defender (or its side) prevent the effects of `attacker`'s attack done to
 * `defender`? `defender` is the in-play view (the printed Ability sits on the top card); `ctx` is the
 * defending player's side context (`sideCards`, `sideActive`, `sideBench`, `turnNumber`).
 */
export function abilityPreventsAttackEffects(defender, attacker, ctx = {}) {
  if (!defender) return false;
  // Pain Points: an attack that is not affected by Abilities gets past every Ability shield.
  if (abilityIgnoresDefenderAbilities(attacker)) return toolPreventsAttackEffects(defender, ctx);
  if (sideInPlay(ctx).concat(defender).some((holder) => attackerKindShields(holder, defender, attacker, ctx))) return true;
  for (const holder of dedupe([defender, ...sideInPlay(ctx)])) {
    const shield = selfNamedText(holder).match(ATTACK_EFFECT_SHIELD);
    // "Prevent all effects done to …" with neither an attack clause nor a damage exclusion is unread.
    if (!shield || (!shield[2] && !shield[3])) continue;
    if (isAbilitySuppressed(holder, ctx)) continue;
    if (!effectShieldHolderMet(shield[1], holder, ctx)) continue;
    if (effectShieldCovers(shield[4], holder, defender, ctx)) return true;
  }
  return toolPreventsAttackEffects(defender, ctx);
}

// A Tool on the defender with the same shield wording, aimed at "the Pokémon this card is attached
// to" (Unown G GUARD, GE 57, attached as a Tool). A Tool-negating Stadium turns it off.
function toolPreventsAttackEffects(defender, ctx) {
  if (ctx.toolEffectsBlocked) return false;
  return attachedTools(defender, ctx.sideCards || ctx.inPlayCards).some((tool) => {
    const shield = cardAbilityText(tool).match(ATTACK_EFFECT_SHIELD);
    return Boolean(shield?.[3]) && /^the pok[eé]mon this card is attached to$/.test(shield[4].trim());
  });
}

// --- card-effect shields (I219) ---------------------------------------------

// Shields against the effects of a card kind rather than an attack:
//   "Prevent all effects of your opponent's Pokémon's Abilities done to this Pokémon." (Lustrous Body, θ Stop)
//   "Whenever your opponent plays an Item or Supporter card from their hand, prevent all effects of
//    that card done to this Pokémon." (Unnerve; Item only: Ninja Body; Supporter only: Vibrava)
//   "… a Trainer card (excluding Pokémon Tools and Stadium cards) …" (Ω Barrier)
//   "If you have Solrock in play, prevent all effects of any Stadium done to your Pokémon in play." (Lunatone)
// Groups: holder condition, played kind, other source, target.
const CARD_EFFECT_SHIELD =
  /^(?:(as long as this pok[eé]mon [^,]+|if [^,]+), )?(?:whenever your opponent plays (an item or supporter card|an item card|a supporter card|a trainer card \(excluding pok[eé]mon tools and stadium cards\))(?: from (?:their|his or her) hand)?, prevent all effects of that card|prevent all effects of (your opponent's pok[eé]mon's abilities|any stadium|your opponent's (?:trainer cards|stadium cards|abilities)(?:(?:,| and|, and) (?:trainer cards|stadium cards|abilities))*)) done to ([^.]+)/;

// customhb Melmetal VMAX Max Coat, Hisuian Avalugg Massive Ice: "your opponent's Trainer cards, Stadium cards, and Abilities".
const SHIELD_LIST_SOURCES = { 'trainer cards': ['Item', 'Supporter'], 'stadium cards': ['Stadium'], abilities: ['Ability'] };

function shieldSourcesFor(kind) {
  const key = kind.replace('pokemon', 'pokémon');
  if (SHIELD_SOURCES[key]) return SHIELD_SOURCES[key];
  const list = key.match(/^your opponent's (.+)$/);
  if (!list) return [];
  return list[1].split(/,\s*(?:and\s+)?|\s+and\s+/).flatMap((word) => SHIELD_LIST_SOURCES[word] || []);
}

const SHIELD_SOURCES = {
  'an item or supporter card': ['Item', 'Supporter'],
  'an item card': ['Item'],
  'a supporter card': ['Supporter'],
  'a trainer card (excluding pokémon tools and stadium cards)': ['Item', 'Supporter'],
  "your opponent's pokémon's abilities": ['Ability'],
  'any stadium': ['Stadium'],
};

function abilityTextsOf(card) {
  const list = Array.isArray(card?.abilities) ? card.abilities : [];
  const texts = list
    .map((a) => lower(typeof a === 'string' ? a : a?.text ?? a?.effect ?? ''))
    .filter(Boolean);
  return texts.length > 0 ? texts : [cardAbilityText(card)];
}

// customhb Kommo-o GX Bulletproof: "This Pokémon can't be affected by your opponent's Trainer cards
// or Abilities." Stadium cards belong to neither player, so they are not read as "your opponent's".
const AFFECTED_BY_SHIELD =
  /^(?:(as long as this pok[eé]mon [^,]+|if [^,]+), )?this pok[eé]mon can't be affected by your opponent's (trainer cards or abilities|abilities or trainer cards|trainer cards|abilities)\.?$/;

const AFFECTED_BY_SOURCES = {
  'trainer cards or abilities': ['Item', 'Supporter', 'Ability'],
  'abilities or trainer cards': ['Item', 'Supporter', 'Ability'],
  'trainer cards': ['Item', 'Supporter'],
  abilities: ['Ability'],
};

function cardEffectShields(holder) {
  const shields = [];
  for (const text of abilityTextsOf(holder)) {
    for (const sentence of text.replace(/[’‘]/g, "'").split(/(?<=\.)\s+/)) {
      const m = sentence.trim().match(CARD_EFFECT_SHIELD);
      if (m) {
        shields.push({ condition: m[1], sources: shieldSourcesFor(m[2] || m[3]), target: m[4] });
        continue;
      }
      const affected = sentence.trim().match(AFFECTED_BY_SHIELD);
      if (affected) shields.push({ condition: affected[1], sources: AFFECTED_BY_SOURCES[affected[2]], target: 'this pokémon' });
    }
  }
  return shields;
}

// "As long as this Pokémon is in the Active Spot", "If your opponent has 2 or fewer Prize cards
// remaining" (Thievul; `ctx.opponentPrizesLeft`), "If you have Solrock in play" (Lunatone).
function cardShieldConditionMet(condition, holder, ctx) {
  if (!condition) return true;
  const self = condition.match(/^as long as this pok[eé]mon (.+)$/);
  if (self) return effectShieldHolderMet(self[1], holder, ctx);
  const prizes = condition.match(/^if your opponent has (\d+) or fewer prize cards remaining$/);
  if (prizes) return Number.isFinite(ctx.opponentPrizesLeft) && ctx.opponentPrizesLeft <= Number(prizes[1]);
  const partner = condition.match(/^if you have (.+) in play$/);
  if (partner) return sideInPlay(ctx).some((c) => lower(c.name) === partner[1]);
  return false;
}

// The target wordings effectShieldCovers does not read: "in play", "your Benched …", "… Pokémon V",
// ", except any Enamorus V". An unread qualifier still fails closed there.
const TYPE_WORD_LETTER = {
  grass: 'g', fire: 'r', water: 'w', lightning: 'l', psychic: 'p', fighting: 'f',
  darkness: 'd', metal: 'm', fairy: 'y', dragon: 'n', colorless: 'c',
};

function cardShieldCovers(target, holder, defender, ctx) {
  // Ribombee Fairy Dust (customhb) names the type in words: "your Fairy Pokémon in play".
  let t = target
    .trim()
    .replace(/\b(grass|fire|water|lightning|psychic|fighting|darkness|metal|fairy|dragon|colorless) (?=pok[eé]mon\b)/g, (_, w) => `{${TYPE_WORD_LETTER[w]}} `);
  const except = t.match(/, except any (.+)$/);
  if (except) {
    if (lower(defender?.name) === except[1]) return false;
    t = t.slice(0, except.index);
  }
  t = t.replace(/ in play$/, '');
  const benched = t.match(/^your benched (.+)$/);
  if (benched) {
    if (holderZone(defender, ctx) !== 'bench') return false;
    t = `your ${benched[1]}`;
  }
  const v = t.match(/^your (.*)pok[eé]mon v$/);
  if (v) {
    if (!isVCard(defender)) return false;
    t = `your ${v[1]}pokémon`;
  }
  return effectShieldCovers(t, holder, defender, ctx);
}

/**
 * Does an Ability on the defender (or its side) prevent the effects of `source` — 'Item',
 * 'Supporter' (a card the opponent played from hand), 'Ability' (an opponent's Pokémon's
 * Ability) or 'Stadium' — done to `defender`? Same arguments as abilityPreventsAttackEffects;
 * `ctx.opponentPrizesLeft` feeds Thievul's condition.
 */
export function abilityPreventsCardEffects(defender, source, ctx = {}) {
  if (!defender || !source) return false;
  for (const holder of dedupe([defender, ...sideInPlay(ctx)])) {
    for (const shield of cardEffectShields(holder)) {
      if (!shield.sources.includes(source)) continue;
      if (isAbilitySuppressed(holder, ctx)) continue;
      if (!cardShieldConditionMet(shield.condition, holder, ctx)) continue;
      if (cardShieldCovers(shield.target, holder, defender, ctx)) return true;
    }
  }
  return toolPreventsCardEffects(defender, source, ctx);
}

// customhb-1123 Leafy Camo Poncho: a Tool on the defender whose "Whenever your opponent plays a Supporter
// card from their hand, prevent all effects of that card done to the Rule Box Pokémon this card is
// attached to." A Tool-negating Stadium turns it off.
function toolPreventsCardEffects(defender, source, ctx) {
  if (ctx.toolEffectsBlocked) return false;
  return attachedTools(defender, ctx.sideCards || ctx.inPlayCards).some((tool) =>
    cardEffectShields(tool).some((shield) => {
      if (!shield.sources.includes(source) || shield.condition) return false;
      const target = shield.target.trim().match(/^the (rule box )?pok[eé]mon this card is attached to$/);
      return Boolean(target) && (!target[1] || isRuleBoxPokemon(defender));
    })
  );
}

/**
 * Milotic Dew Guard: "Whenever your opponent plays a Supporter card from their hand, prevent all
 * effects of that card done to you or your hand." Whether an Ability on the side in `ctx` shields
 * that player (and their hand) from `source`.
 */
export function abilityPreventsCardEffectsOnPlayer(source, ctx = {}) {
  if (!source) return false;
  for (const holder of sideInPlay(ctx)) {
    for (const shield of cardEffectShields(holder)) {
      if (!shield.sources.includes(source) || !/^you(?: or your hand)?$/.test(shield.target.trim())) continue;
      if (isAbilitySuppressed(holder, ctx)) continue;
      if (cardShieldConditionMet(shield.condition, holder, ctx)) return true;
    }
  }
  return false;
}

// --- weakness override ---------------------------------------------------

/**
 * Weakness modification for the defender: `{ none: true }` (no Weakness),
 * `{ multiplier: n }` (Weakness value override), or `{ type }` (Weakness type
 * replacement). Reads both sides: the defender's side can remove its own
 * Weakness, while the attacker's side can rewrite the defender's Weakness.
 * Returns null when nothing modifies it.
 */
export function abilityWeaknessOverride(defender, ctx = {}) {
  if (!defender) return null;
  const groups = [
    {
      cards: dedupe([defender, ...sideInPlay(ctx)]),
      holderSide: 'defender',
      holderCtx: ctx,
    },
    {
      cards: opponentInPlay(ctx),
      holderSide: 'attacker',
      holderCtx: {
        ...ctx,
        sideCards: ctx.opponentSideCards,
        opponentSideCards: ctx.sideCards,
        sideActive: ctx.opponentActive,
        sideBench: ctx.opponentBench,
      },
    },
  ];
  for (const { cards, holderSide, holderCtx } of groups) {
    for (const holder of nonStackingOnce(cards)) {
      const t = cardAbilityText(holder);
      if (!t) continue;
      if (isAbilitySuppressed(holder, holderCtx)) continue;

      // Kyogre ex Drizzle (customhb 546): "Pokémon that have a {R} Weakness have no Weakness."
      // Unscoped, so it reads from either side.
      const typedNone = t.match(/(?:^|\. )pok[eé]mon that have an? \{([a-z])\} weakness have no weakness/);
      if (typedNone) {
        const weak = lower(defender.weakness?.type || defender.weaknesses?.[0]?.type);
        if (weak && weak === lower(TYPE_LETTER[typedNone[1]])) return { none: true };
      }

      // Jirachi GX Psychic Zone (customhb-1070): "Don't apply Psychic Weakness when Pokémon (both
      // yours and your opponent's) take damage from attacks." Unscoped, so it reads from either side.
      const typedSkip = t.match(
        /don't apply (?:\{([a-z])\}|([a-z]+)) weakness when pok[eé]mon \(both yours and your opponent's\) take damage from attacks/
      );
      if (typedSkip) {
        const skipped = lower(typedSkip[1] ? TYPE_LETTER[typedSkip[1]] : typedSkip[2]);
        const weak = lower(defender.weakness?.type || defender.weaknesses?.[0]?.type);
        if (weak && weak === skipped) return { none: true };
      }

      if (
        holderSide === 'defender' &&
        /your pok[eé]mon in play have no weakness/.test(t)
      ) {
        return { none: true };
      }
      // Cherrim Weather Guard (sm5-11): "Your {G} Pokémon have no Weakness."
      const typedTeam = holderSide === 'defender' && t.match(/your \{([a-z])\} pok[eé]mon have no weakness/);
      if (typedTeam && attackerTypes(defender).includes(lower(TYPE_LETTER[typedTeam[1]]))) return { none: true };
      // Solgaleo Full Metal Body (sm7-99): "If this Pokémon has any {M} Energy attached to it, it has no Weakness."
      if (
        holderSide === 'defender' &&
        sameCard(holder, defender) &&
        /(?:\bit|this pok[eé]mon) has no weakness/.test(t) &&
        inPlayConditionMet(t, holder, holderCtx)
      ) {
        // Necrozma-GX Prism Armor (customhb): "This Pokémon has no Weakness and +10 Resistance."
        const extraResistance = /has no weakness and \+(\d+) resistance/.exec(t);
        return extraResistance ? { none: true, resistanceBonus: Number(extraResistance[1]) } : { none: true };
      }

      const both = t.match(
        /apply weakness for both active pok[eé]mon as [x×](\d)/
      );
      if (both) {
        if (!inPlayConditionMet(t, holder, holderCtx)) continue;
        return { multiplier: Number(both[1]) };
      }

      if (holderSide !== 'attacker') continue;

      // customhb Galvantula ex Stellar Power: the attacker's own Ability gives the Active Tera Pokémon a
      // x2 Weakness to the attacker's type, whatever it prints.
      if (
        /this pok[eé]mon's attacks always hit your opponent's active tera pok[eé]mon for weakness/.test(t) &&
        holderZone(holder, holderCtx) === 'active' &&
        isTeraCard(defender) &&
        holder.types?.[0]
      ) {
        return { type: holder.types[0], multiplier: 2 };
      }

      const opponentActive = t.match(
        /apply weakness for your opponent's active pok[eé]mon as [x×](\d)/
      );
      if (opponentActive) return { multiplier: Number(opponentActive[1]) };

      const replace = t.match(
        /weakness of each of your opponent's \{([a-z])\} pok[eé]mon in play is now \{([a-z])\}/
      );
      if (replace) {
        const from = lower(TYPE_LETTER[replace[1]]);
        if (attackerTypes(defender).includes(from)) {
          // Klefki Fairy Lock: the printed "(Apply Weakness as x2)" sets the multiplier.
          const amount = Number(t.match(/apply weakness as [x×](\d)/)?.[1]);
          return { type: typeName(replace[2]), ...(amount > 0 && amount !== 2 ? { multiplier: amount } : {}) };
        }
      }
    }
  }
  return null;
}

// --- HP bonus ------------------------------------------------------------

/** Flat HP the card and its team grant it (scaling wordings are skipped). */
export function abilityHpBonus(pokemon, ctx = {}) {
  return abilityHpParts(pokemon, ctx).reduce((sum, part) => sum + part.amount, 0);
}

/** The same HP, one `{ name, amount }` per Ability holder that grants it. */
export function abilityHpParts(pokemon, ctx = {}) {
  if (!isPokemon(pokemon)) return [];
  const parts = [];
  const grant = (holder, amount) => {
    if (amount) parts.push({ name: String(holder?.name ?? ''), amount });
  };
  for (const holder of nonStackingOnce(dedupe([pokemon, ...sideInPlay(ctx)]))) {
    const t = cardAbilityText(holder);
    // Solrock Sunbeam (sm7-62): "The maximum HP of each of your Lunatone in play is 130." —
    // read as the difference from the printed HP.
    const setHp = t.match(/the maximum hp of each of your (.+?) in play is (\d+)/);
    if (setHp && !isAbilitySuppressed(holder, ctx) && lower(pokemon.name).includes(setHp[1].trim())) {
      grant(holder, Math.max(0, Number(setHp[2]) - (Number(pokemon.hp) || 0)));
      continue;
    }
    // customhb Stakataka Wall of Stone: "If your opponent has 3 or fewer Prize cards remaining, this
    // Pokémon's maximum HP is 180." Only the holder's own maximum, read as the difference from its printed HP.
    const ownMax = sameCard(holder, pokemon) && t.match(/(?:^|\.\s)(?:if ([^,]+), )?this pok[eé]mon's maximum hp is (\d+)/);
    if (ownMax && !isAbilitySuppressed(holder, ctx)) {
      const verdicts = ownMax[1] ? BONUS_CONDITIONS.map((check) => check(ownMax[1], holder, ctx)) : [true];
      if (verdicts.some((v) => v === true) && !verdicts.some((v) => v === false)) {
        grant(holder, Number(ownMax[2]) - (Number(pokemon.hp) || 0));
      }
      continue;
    }
    // customhb Venusaur VMAX Gigantamax Growth: "Each of your Pokémon gets +10 HP for each Basic {G}
    // Energy attached to it." The per-Energy count comes from the Pokémon being read.
    const perEnergy = t.match(/(?:^|\.\s)each of your pok[eé]mon gets \+(\d+) hp for each basic \{([a-z])\} energy attached to it\./);
    if (perEnergy) {
      if (isAbilitySuppressed(holder, ctx)) continue;
      const type = lower(TYPE_LETTER[perEnergy[2]]);
      const basics = attachedEnergy(pokemon, ctx.sideCards || ctx.inPlayCards).filter(
        (e) => isBasicEnergy(e) && (energyTypeOf(e) === type || lower(e.name).includes(type))
      );
      grant(holder, Number(perEnergy[1]) * basics.length);
      continue;
    }
    // customhb Wishiwashi ex Schooling (set.json record customhb-1365): "If this Pokémon is in the Active
    // Spot, it gains +50 HP for each Wishiwashi you have in play." The Active Spot is the caller's `holderZone`.
    const perNamed = sameCard(holder, pokemon) && t.match(
      /(?:^|\.\s)if this pok[eé]mon is in the active spot, it (?:gets|gains) \+(\d+) hp for each ([a-z0-9 .'-]+?) you have in play(?:\.|$)/
    );
    if (perNamed) {
      if (isAbilitySuppressed(holder, ctx) || ctx.holderZone !== 'active') continue;
      const wanted = perNamed[2].trim();
      const count = wanted === 'pokémon' || wanted === 'pokemon'
        ? sideInPlay(ctx).length
        : sideInPlay(ctx).filter((c) => lower(c.name).includes(wanted)).length;
      grant(holder, Number(perNamed[1]) * count);
      continue;
    }
    // customhb Wishiwashi ex Schooling (set.json record customhb-1365, later text): "As long as this Pokémon
    // is in the Active Spot, it gets +20 HP for each Wishiwashi on your Bench."
    const perBenched = sameCard(holder, pokemon) && t.match(
      /(?:^|\.\s)as long as this pok[eé]mon is in the active spot, it (?:gets|gains) \+(\d+) hp for each ([a-z0-9 .'-]+?) on your bench(?:\.|$)/
    );
    if (perBenched) {
      if (isAbilitySuppressed(holder, ctx) || ctx.holderZone !== 'active') continue;
      const wanted = perBenched[2].trim();
      const benched = inPlayViews(ctx.sideBench).filter(
        (c) => wanted === 'pokémon' || wanted === 'pokemon' || lower(c.name).includes(wanted)
      );
      grant(holder, Number(perBenched[1]) * benched.length);
      continue;
    }
    if (!t || !parseHpBonus(holder).bonus) continue;
    if (isAbilitySuppressed(holder, ctx)) continue;
    if (/for each/.test(t)) continue;
    if (/this pok[eé]mon|this pokemon/.test(t) && !sameCard(holder, pokemon)) continue;
    if (!inPlayConditionMet(t, pokemon, ctx)) continue;
    grant(holder, parseHpBonus(holder).bonus);
  }
  return parts;
}

// --- prize modify --------------------------------------------------------

/**
 * Prize delta the victim's side's abilities apply to this Knock Out
 * ("takes 1 fewer Prize card"). Non-stacking wording contributes once.
 */
export function abilityPrizeModify(victim, ctx = {}) {
  if (!victim) return 0;
  let total = 0;
  for (const holder of nonStackingOnce(dedupe([victim, ...sideInPlay(ctx)]))) {
    const t = cardAbilityText(holder);
    if (!t) continue;
    if (isAbilitySuppressed(holder, ctx)) continue;
    // Only the printed "takes N fewer/more Prize cards" for THIS Knock Out
    // counts; "when your opponent's Active Pokémon is Knocked Out, take 1 more
    // Prize card" is an attacker-side trigger (slice 4), and damage bonuses
    // that merely mention Prize cards (Kingambit) are not prize modifiers.
    const takeClause = t.match(
      /take[s]? (\d+) (fewer|more|less|extra) prize cards?/
    );
    if (!takeClause) continue;
    if (/when your opponent's active pok[eé]mon is knocked out/.test(t)) continue;
    // An attacker-side "take N more" (Greedy Eater) pays its holder's owner, never the
    // player Knocking Out the holder's side: abilityPrizeOnOwnKo reads it.
    const { delta, side } = parsePrizeModify(holder);
    if (!delta || side === 'attacker') continue;

    // Mega Gengar ex Shadowy Concealment (customhb-445): "1 of your {D} or {P} Pokémon" Knocked Out by
    // "your opponent's Pokémon ex" (earlier print) / "Rule Box Pokémon".
    const typedKo = t.match(
      /if 1 of your \{([a-z])\}(?: or \{([a-z])\})? pok[eé]mon is knocked out by damage from an attack from your opponent's (pok[eé]mon ex|rule box pok[eé]mon)/
    );
    if (typedKo) {
      const types = [typedKo[1], typedKo[2]].filter(Boolean).map((letter) => lower(TYPE_LETTER[letter]));
      if (!attackerTypes(victim).some((type) => types.includes(type))) continue;
      if (!(/rule box/.test(typedKo[3]) ? ctx.attackerIsRuleBox : ctx.attackerIsEx)) continue;
    }
    total += delta;
  }
  return total;
}

// --- retreat cost --------------------------------------------------------

/**
 * Retreat-cost delta from other in-play abilities. The holder's own printed
 * modifier stays with `combinedToolRetreatCost`; this reader covers the
 * opponent-target increases (A10: "Your opponent's Active Pokémon's Retreat
 * Cost is {C} more" on the opposing bench) and the own-bench "your Active's
 * Retreat Cost is N less" wording.
 */
export function abilityRetreatCost(target, ctx = {}) {
  if (!target) return 0;
  // "{C}{C} less" / "2 less": the number, or how many Energy symbols are printed.
  const amount = (digits, symbols) =>
    digits ? Number(digits) : ((symbols || '').match(/\{c\}/g) || []).length;
  const hasTypedEnergy = (letter) => {
    const want = lower(TYPE_LETTER[letter]);
    return attachedEnergy(target, ctx.sideCards || []).some((e) =>
      [e.energyType, ...(Array.isArray(e.types) ? e.types : []), e.name]
        .map(lower)
        .join(' ')
        .includes(want)
    );
  };
  let delta = 0;
  const seenTeamTexts = new Set();
  for (const card of dedupe(sideInPlay(ctx))) {
    const t = selfNamedText(card);
    if (isAbilitySuppressed(card, ctx)) continue;
    if (!holderPositionMet(t, card, ctx)) continue;
    // Magnemite Sparkling Induction: "As long as this Pokémon is your Active Pokémon, its Retreat Cost
    // is {C} less for each Magnemite on your Bench." The holder's own cost: combinedToolRetreatCost
    // prices it (parseRetreatCostModifier), so it is not counted again here.
    if (/as long as this pok[eé]mon is your active pok[eé]mon, its retreat cost is (?:\d+|(?:\{c\})+) less for each .+? on your bench/.test(cardAbilityText(card))) {
      continue;
    }
    // Yveltal Dark Aura (customhb): "your Pokémon have their Retreat Cost reduced by {C} for each
    // {D} Energy attached to them."
    const perTyped = t.match(
      /your pok[eé]mon have their retreat cost reduced by (?:(\d+)|((?:\{c\})+)) for each \{([a-z])\} energy attached to them/
    );
    if (perTyped) {
      const want = lower(TYPE_LETTER[perTyped[3]]);
      const pairs = energyAlsoCountsOnSide(ctx);
      const typed = attachedEnergy(target, ctx.sideCards || []).filter((e) => energyCountsAs(e, want, pairs)).length;
      delta -= (amount(perTyped[1], perTyped[2]) || 1) * typed;
      continue;
    }
    // "The Retreat Cost of each of your Pokémon that has any {R} Energy attached is
    // {C}{C} less." (Ninetales Byway of the Nine-Tailed Fox, I161)
    const teamLess = t.match(
      /the retreat cost of each of your pok[eé]mon that has any \{([a-z])\} energy attached is (?:(\d+)|((?:\{c\})+)) less/
    );
    if (teamLess) {
      if (hasTypedEnergy(teamLess[1])) delta -= amount(teamLess[2], teamLess[3]) || 2;
      continue;
    }
    const less =
      t.match(/your active pok[eé]mon's retreat cost is (?:(\d+)|((?:\{c\})+)) less/) ||
      t.match(/you pay (?:(\d+)|((?:\{c\})+)) less to retreat your active pok[eé]mon/);
    if (!less || ctx.isActive === false) continue;
    if (/excluding pok[eé]mon-ex/.test(t) && isExCard(target)) continue;
    delta -= amount(less[1], less[2]) || 1;
  }
  for (const card of dedupe(opponentInPlay(ctx))) {
    const t = selfNamedText(card);
    if (isAbilitySuppressed(card, ctx)) continue;
    if (!holderPositionMet(t, card, ctx)) continue;
    const more =
      t.match(/your opponent's active (?:evolution )?pok[eé]mon's retreat cost is (?:(\d+)|((?:\{c\})+)) more/) ||
      t.match(/your opponent pays (?:(\d+)|((?:\{c\})+)) more to retreat (?:his or her|their) active pok[eé]mon/);
    if (!more || ctx.zone === 'bench') continue;
    if (/active evolution pok[eé]mon/.test(t) && !isEvolutionCard(target)) continue;
    // A condition other than the holder's own position is not read here.
    if (/^(?:if|as long as) /.test(t) && !/^as long as this pok[eé]mon is (?:in the active spot|your active pok[eé]mon|on your bench)/.test(t)) continue;
    delta += amount(more[1], more[2]) || 1;
  }
  // Both-player / all-in-play increases (I161): Ariados Gluey Slime & Sticky, Team
  // Aqua's Muk Sludge Festival, Jellicent Stickiness. The printed "can't make a
  // player pay more than an additional {C}" cap means one contribution per text.
  for (const card of dedupe([...sideInPlay(ctx), ...opponentInPlay(ctx)])) {
    const t = selfNamedText(card);
    if (isAbilitySuppressed(card, ctx)) continue;
    if (!holderPositionMet(t, card, ctx)) continue;
    const teamMore =
      t.match(
        /the retreat cost for each player's pok[eé]mon(?: \(excluding ([^)]+)\))? is (?:(\d+)|((?:\{c\})+)) more/
      ) ||
      t.match(
        /the retreat cost of each pok[eé]mon in play(?: \(except for ([^)]+)\))? is (?:(\d+)|((?:\{c\})+)) more/
      ) ||
      t.match(/each player must pay an additional (?:(\d+)|((?:\{c\})+)) to retreat/) ||
      t.match(
        /the retreat cost of each of your opponent's pok[eé]mon in play is (?:(\d+)|((?:\{c\})+)) more/
      );
    if (!teamMore) continue;
    const except = teamMore[1] ? lower(teamMore[1]).trim() : null;
    if (except) {
      if (except.includes('this pokémon') && sameCard(card, target)) continue;
      if (lower(target?.name || '').includes(except)) continue;
      if (except.includes('team aqua') && lower(target?.name || '').includes('team aqua')) continue;
    }
    if (seenTeamTexts.has(t)) continue;
    seenTeamTexts.add(t);
    delta += amount(teamMore[2], teamMore[3]) || 1;
  }
  return delta;
}

/**
 * Abilities that leave a Pokémon with no Retreat Cost at all: Giratina Dimension Breach ("As long as
 * this Pokémon is in play, all Pokémon have no Retreat Cost.") from either side, and Wimpod Punk Out /
 * Genesect Fast-Flight Configuration ("If your opponent has any Rule Box Pokémon in play, this Pokémon has
 * no Retreat Cost.") on the Pokémon itself (customhb).
 */
export function abilityNoRetreatCost(target, ctx = {}) {
  if (!target) return false;
  for (const card of dedupe([...sideInPlay(ctx), ...opponentInPlay(ctx)])) {
    if (isAbilitySuppressed(card, ctx)) continue;
    if (/as long as this pok[eé]mon is in play, all pok[eé]mon have no retreat cost/.test(cardAbilityText(card))) return true;
  }
  // customhb-602 Wimpod Punk Out prints "any Rule Box Pokémon" where the earlier customhb text said "Pokémon ex".
  const own = /if your opponent has any (pok[eé]mon ex|rule box pok[eé]mon) in play, this pok[eé]mon has no retreat cost/.exec(
    cardAbilityText(target)
  );
  if (own && !isAbilitySuppressed(target, ctx)) {
    const matches = /rule box/.test(own[1]) ? isRuleBoxPokemon : isExCard;
    return sideTops(ctx.opponentSideCards || []).some((top) => matches(top));
  }
  return false;
}

/**
 * How many times the side may retreat each turn: 2 while a live holder of "As long as this Pokémon
 * is in play, you may retreat twice per turn." (Latias, customhb-1086) is in play, else 1.
 */
export function abilityRetreatsPerTurn(ctx = {}) {
  const granted = sideInPlay(ctx).some(
    (card) =>
      isPokemon(card) &&
      !isAbilitySuppressed(card, ctx) &&
      /as long as this pok[eé]mon is in play, you may retreat twice per turn/.test(cardAbilityText(card))
  );
  return granted ? 2 : 1;
}

// --- attack cost ---------------------------------------------------------

/**
 * Attack-cost modification the attacker's abilities grant:
 * `{ ignoreAll, ignoreColorless }`. `ignoreAll` means every Energy symbol in
 * the cost is ignored; `ignoreColorless` means only Colorless symbols are.
 */
export function abilityAttackCostDiscount(attacker, ctx = {}) {
  const out = { ignoreAll: false, ignoreColorless: false };
  if (!attacker) return out;
  for (const holder of nonStackingOnce(dedupe([attacker, ...sideInPlay(ctx)]))) {
    const t = cardAbilityText(holder);
    if (!t) continue;
    if (isAbilitySuppressed(holder, ctx)) continue;
    const all = t.match(
      // Heat Rotom Roto Motor (customhb): "… in the attack cost of each of this Pokémon's attacks".
      /ignore all energy in (?:the costs? of attacks used by this pok[eé]mon|this pok[eé]mon's attack costs?|the attack cost of each of this pok[eé]mon's attacks)/
    );
    const colorless = t.match(
      /ignore all \{c\} energy in the costs? of attacks used by this pok[eé]mon/
    );
    if (!all && !colorless) continue;
    if (/this pok[eé]mon/.test(t) && !sameCard(holder, attacker)) continue;
    if (!inPlayConditionMet(t, attacker, ctx)) continue;
    if (all) out.ignoreAll = true;
    else out.ignoreColorless = true;
  }
  return out;
}

// --- ignore defender effects --------------------------------------------

/** "Damage … isn't affected by any effects on your opponent's Active Pokémon." */
export function abilityIgnoresDefenderEffects(attacker) {
  if (!isPokemon(attacker)) return false;
  const t = cardAbilityText(attacker);
  if (!t) return false;
  return (
    /isn't affected by any effects on your opponent's active pok[eé]mon/.test(t) ||
    /ignore (?:any |all )?effects on the defending pok[eé]mon/.test(t) ||
    // Homebrew Lycanroc ex No Guard: "This Pokémon's attacks ignore all effects on your opponent's Active Pokémon."
    /attacks ignore (?:any |all )?effects on your opponent's active pok[eé]mon/.test(t) ||
    /ignore (?:any )?effects of (?:the )?defending pok[eé]mon/.test(t) ||
    BYPASS_IMMUNITY_AND_REDUCTION.test(t)
  );
}

// Homebrew Unseen Fist: "Attacks used by this Pokémon bypass all forms of immunity and damage reduction."
const BYPASS_IMMUNITY_AND_REDUCTION =
  /attacks used by this pok[eé]mon bypass all forms of immunity and damage reduction/;

/**
 * Greninja ex Pain Points: "This Pokémon's attacks are not affected by Abilities or Resistance."
 * The attack ignores the defending side's Ability reductions, preventions and Weakness changes,
 * and the defender's Resistance (attackAbilityReads reads the Resistance flag).
 */
export function abilityIgnoresDefenderAbilities(attacker, ctx = {}) {
  if (!isPokemon(attacker)) return false;
  return (
    (/attacks are not affected by abilities or resistance/.test(cardAbilityText(attacker)) ||
      BYPASS_IMMUNITY_AND_REDUCTION.test(cardAbilityText(attacker))) &&
    !isAbilitySuppressed(attacker, ctx)
  );
}

/**
 * Dragapult Infiltrator (customhb): "This Pokémon's attacks ignore Resistance."; Zygarde Earthen
 * Aura (sm6-71) also ignores Weakness. Mesprit Silent Waves (sm6-42), on any of the attacker's
 * Pokémon: "If you have Azelf in play, your opponent's Pokémon in play have no Resistance."
 */
export function abilityIgnoresResistance(attacker, ctx = {}) {
  if (!isPokemon(attacker)) return false;
  const own = cardAbilityText(attacker);
  if ((/this pok[eé]mon's attacks ignore resistance/.test(own) || IGNORES_W_AND_R.test(own)) && !isAbilitySuppressed(attacker, ctx)) {
    return true;
  }
  return dedupe(sideInPlay(ctx)).some((holder) => {
    const t = cardAbilityText(holder);
    return (
      /your opponent's pok[eé]mon in play have no resistance/.test(t) &&
      !isAbilitySuppressed(holder, ctx) &&
      inPlayConditionMet(t, holder, ctx)
    );
  });
}

const IGNORES_W_AND_R = /damage from this pok[eé]mon's attacks isn't affected by weakness or resistance/;

/** Zygarde Earthen Aura (sm6-71): this Pokémon's attack damage ignores Weakness. */
export function abilityIgnoresWeakness(attacker, ctx = {}) {
  if (!isPokemon(attacker)) return false;
  return IGNORES_W_AND_R.test(cardAbilityText(attacker)) && !isAbilitySuppressed(attacker, ctx);
}

/**
 * Quagsire Unaware: "This Pokémon ignores all effects that increase damage from your opponent's
 * Active Pokémon." `ctx` is the defender's side context.
 */
export function abilityIgnoresAttackerBoosts(defender, ctx = {}) {
  if (!isPokemon(defender)) return false;
  return (
    /ignores all effects that increase damage from your opponent's active pok[eé]mon/.test(cardAbilityText(defender)) &&
    !isAbilitySuppressed(defender, ctx)
  );
}

/**
 * Dragapult Infiltrator: "If any damage is done to this Pokémon by attacks, flip a coin. If
 * heads, prevent that damage." True when the holder carries that wording and is not suppressed.
 * The caller flips the coin, so the RNG is only consumed when this reader applies.
 */
export function abilityFlipPreventsAttackDamage(card, ctx = {}) {
  if (!isPokemon(card)) return false;
  const text = cardAbilityText(card);
  const gated = text.match(ENERGY_GATED_FLIP_PREVENT);
  const flips =
    /if any damage is done to this pok[eé]mon by attacks, flip a coin\. if heads, prevent that damage/.test(text) ||
    (gated && TYPE_LETTER[gated[1]] && hasEnergyOfType(card, ctx.sideCards || [], TYPE_LETTER[gated[1]]));
  return Boolean(flips) && !isAbilitySuppressed(card, ctx);
}

// customhb Mimikyu ex Disguise: "When this Pokémon is damaged by an attack after coming into play,
// prevent that damage." Read as the first attack damage since it came into play: the reduce hook
// (attack-damage.mjs holderShieldPreventsDamage) marks `disguiseUsed`, which leaving play clears.
const DISGUISE_SHIELD = /when this pok[eé]mon is damaged by an attack after coming into play, prevent that damage/;

/** Does an unspent Disguise on `card` (an in-play view) prevent the next attack damage to it? */
export function abilityDisguiseHolds(card, ctx = {}) {
  if (!isPokemon(card) || card.disguiseUsed) return false;
  return DISGUISE_SHIELD.test(selfNamedText(card)) && !isAbilitySuppressed(card, ctx);
}

// customhb Altaria GX Cloud Nine: "As long as this Pokémon is in the Active Spot, prevent all effects
// of Stadium cards."
const STADIUM_NEGATION =
  /^(?:as long as this pok[eé]mon is (?:in the active spot|your active pok[eé]mon), )?prevent all effects of stadium cards\.?$/;

/**
 * Does a Pokémon in either side's Active Spot hold a live Cloud Nine, switching every Stadium off?
 * The Active Spot is read physically (design 094 R19): under a role-swap Stadium the Bench row is
 * the Active Spot only by the effect Cloud Nine would prevent, and a holder there would switch the
 * Stadium off, stop being Active, and switch it on again, command after command.
 */
export function stadiumEffectsNegated(state) {
  for (const [playerId, player] of Object.entries(state?.players || {})) {
    const zone = (state.zoneFrame?.[playerId] ? player?.zones?.bench : player?.zones?.active) || [];
    const ctx = sideContextFor(state, playerId);
    for (const root of zone) {
      if (isAttached(root)) continue;
      const view = evolvedView(zone, root);
      const printed = selfNamedText(view).replace(/[’‘]/g, "'");
      const negates = printed.split(/(?<=\.)\s+/).some((sentence) => STADIUM_NEGATION.test(sentence.trim()));
      if (negates && !isAbilitySuppressed(view, { ...ctx, stadium: null })) return true;
    }
  }
  return false;
}

/**
 * Marks the Stadium in play `stadiumNegated` while Cloud Nine holds, which blanks its printed text
 * for every reader (trainer-card-text.mjs cardPrintedText). reduce.mjs runs it after each command;
 * a Stadium that leaves play loses the mark (state.mjs clearDetachedCardMarkers).
 */
export function syncStadiumNegation(state) {
  const card = state?.stadium?.card || state?.stadium;
  if (!card || typeof card !== 'object') return;
  if (stadiumEffectsNegated(state)) card.stadiumNegated = true;
  else delete card.stadiumNegated;
}

// Fezandipiti Adrena-Pheromone: the same flip, gated on a {X} Energy attached to the holder.
const ENERGY_GATED_FLIP_PREVENT =
  /if this pok[eé]mon has any \{([a-z])\} energy attached and is damaged by an attack, flip a coin\. if heads, prevent that damage/;

/**
 * Amoonguss Disarming Spore: cards the opponent discards from hand when this Pokémon is Knocked
 * Out during their turn. 0 when the holder has no such wording or is suppressed. The caller
 * checks whose turn it was.
 */
export function abilityKoDiscardsOpponentHand(card, ctx = {}) {
  if (!isPokemon(card)) return 0;
  const match = cardAbilityText(card).match(
    /if this pok[eé]mon is knocked out during your opponent's turn, discard (\d+) cards? from your opponent's hand/
  );
  if (!match || isAbilitySuppressed(card, ctx)) return 0;
  return Number(match[1]);
}

/**
 * Jellicent Spiteful Spirit: the Attacking Pokémon becomes Confused and Poisoned when this
 * Active Pokémon is Knocked Out by an opponent's attack. True when the holder carries that
 * wording and is not suppressed; the caller checks the Active and attack conditions.
 */
export function abilityKoConfusesAttacker(card, ctx = {}) {
  if (!isPokemon(card)) return false;
  return (
    /if this pok[eé]mon is your active pok[eé]mon and is knocked out by damage from an opponent's attack, the attacking pok[eé]mon is now confused and poisoned/.test(
      cardAbilityText(card)
    ) && !isAbilitySuppressed(card, ctx)
  );
}

const BENCH_SHIELD =
  /prevent all damage done to your benched ((?:\{[a-z]\}\s*)*)pok[eé]mon|your benched ((?:\{[a-z]\}\s*)*)pok[eé]mon (?:take no damage|(?:do not|don't|does not|doesn't) take (?:any )?damage)/;

/**
 * Bench shield wording → the type letters it names (`[]` = every Benched Pokémon), or null when the
 * text has none. Aggron Iron Armor (customhb-146): "As long as this Pokémon is in play, your
 * Benched Pokémon take no damage."; Umbreon Dark Shield: "…done to your Benched {D} Pokémon".
 */
export function benchShieldTypeLetters(text) {
  const m = String(text ?? '').toLowerCase().replace(/[‘’]/g, "'").match(BENCH_SHIELD);
  return m ? [...(m[1] ?? m[2] ?? '').matchAll(/\{([a-z])\}/g)].map((x) => x[1]) : null;
}

/** The bench shield a live holder's Ability prints (see `benchShieldTypeLetters`), else null. */
export function abilityBenchShield(card, ctx = {}) {
  if (!isPokemon(card)) return null;
  const letters = benchShieldTypeLetters(cardAbilityText(card));
  return letters && !isAbilitySuppressed(card, ctx) ? letters : null;
}

/**
 * Glimmora Shattering Crystal: "When this Pokémon is Knocked Out, flip a coin. If heads, your
 * opponent can't take any Prize cards for it." 'coin' when the victim's owner flips for it,
 * 'always' for the unflipped wording, null when not printed or suppressed. Any zone counts.
 */
export function abilityKoDeniesPrizes(card, ctx = {}) {
  if (!isPokemon(card)) return null;
  const text = cardAbilityText(card).replace(/[‘’]/g, "'");
  const m = text.match(
    /when this pok[eé]mon is knocked out, (flip a coin\. if heads, )?your opponent can'?t take any prize cards? for it/
  );
  // Shedinja Wonder Guard (customhb-773, set.json record): "If this Pokémon is Knocked Out by damage
  // from an attack from your opponent's Rule Box Pokémon (earlier print: Pokémon ex), your opponent
  // can't take any Prize cards for it."
  const byKind = !m && text.match(
    /if this pok[eé]mon is knocked out by damage from an attack from your opponent's (pok[eé]mon ex|rule box pok[eé]mon), your opponent can'?t take any prize cards? for it/
  );
  const byEx = Boolean(byKind) && (/rule box/.test(byKind[1]) ? ctx.koByOpponentRuleBoxAttack : ctx.koByOpponentExAttack) === true;
  if ((!m && !byEx) || isAbilitySuppressed(card, ctx)) return null;
  return m?.[1] ? 'coin' : 'always';
}

/**
 * Honedge Final Hour (sm6-46): "If this Pokémon is your Active Pokémon and is Knocked Out by damage
 * from an opponent's attack, put 3 damage counters on 1 of your opponent's Pokémon." The count, or
 * 0; the caller checks the Active Spot and the attack.
 */
export function abilityKoCountersOnOpponent(card, ctx = {}) {
  if (!isPokemon(card)) return 0;
  const match = cardAbilityText(card).match(
    /if this pok[eé]mon is your active pok[eé]mon and is knocked out by damage from an opponent's attack, put (\d+) damage counters? on 1 of your opponent's pok[eé]mon/
  );
  if (!match || isAbilitySuppressed(card, ctx)) return 0;
  return Number(match[1]);
}

/**
 * Hisuian Electrode V Aftermath (customhb-1324, set.json record from cardback): "When this Pokémon
 * is Knocked Out, put 4 damage counters on your opponent's Active Pokémon." Any Knock Out, in any
 * position; the counters go on the one Active Pokémon, so nothing is chosen. The count, or 0.
 */
export function abilityKoCountersOnOpponentActive(card, ctx = {}) {
  if (!isPokemon(card)) return 0;
  const text = cardAbilityText(card).replace(/[‘’]/g, "'");
  const match = text.match(
    /when this pok[eé]mon is knocked out, put (\d+) damage counters? on your opponent's active pok[eé]mon/
  );
  if (!match || isAbilitySuppressed(card, ctx)) return 0;
  return Number(match[1]);
}

/**
 * Sigilyph-GX Mirror Counter (sm8-98): "If this Pokémon is your Active Pokémon and is damaged by an
 * attack from your opponent's Pokémon-GX or Pokémon-EX (even if this Pokémon is Knocked Out), put
 * damage counters on the Attacking Pokémon equal to the damage done to this Pokémon."
 * `{ gxOrEx }` when the holder has that wording and is live, else null.
 */
export function abilityMirrorCounter(card, ctx = {}) {
  if (!isPokemon(card)) return null;
  const match = cardAbilityText(card).match(
    /if this pok[eé]mon is your active pok[eé]mon and is damaged by an attack from your opponent's (pok[eé]mon-gx or pok[eé]mon-ex|pok[eé]mon)(?: \(even if this pok[eé]mon is knocked out\))?, put damage counters on the attacking pok[eé]mon equal to the damage done to this pok[eé]mon/
  );
  if (!match || isAbilitySuppressed(card, ctx)) return null;
  return { gxOrEx: /gx/.test(match[1]) };
}

/**
 * Gyarados Commotion (sm7.5-20): "If this Pokémon is your Active Pokémon and is damaged by an
 * opponent's attack (even if this Pokémon is Knocked Out), put 2 damage counters on each of your
 * Benched Pokémon." The count, or 0.
 */
export function abilityDamagedOwnBenchCounters(card, ctx = {}) {
  if (!isPokemon(card)) return 0;
  const match = cardAbilityText(card).match(
    /if this pok[eé]mon is your active pok[eé]mon and is damaged by an opponent's attack(?: \(even if this pok[eé]mon is knocked out\))?, put (\d+) damage counters? on each of your benched pok[eé]mon/
  );
  if (!match || isAbilitySuppressed(card, ctx)) return 0;
  return Number(match[1]);
}

/**
 * Alolan Marowak GX Cursed Body (customhb-1358): "If this Pokémon is your Active Pokémon and is damaged
 * by an opponent's attack (even if this Pokémon is Knocked Out), your opponent discards the top card of
 * their deck." How many cards the attacker's owner discards, or 0.
 */
export function abilityDamagedDiscardsAttackerDeck(card, ctx = {}) {
  if (!isPokemon(card)) return 0;
  const match = cardAbilityText(card)
    .replace(/[‘’]/g, "'")
    .match(
      /if this pok[eé]mon is your active pok[eé]mon and is damaged by an opponent's attack(?: \(even if this pok[eé]mon is knocked out\))?, your opponent discards the top (card|\d+ cards) of their deck/
    );
  if (!match || isAbilitySuppressed(card, ctx)) return 0;
  return match[1] === 'card' ? 1 : parseInt(match[1], 10);
}

const DAMAGED_RETURN_ATTACKER_ENERGY =
  /if this pok[eé]mon is your active pok[eé]mon and is damaged by (?:an opponent's attack|an attack from your opponent's pok[eé]mon)(?: \(even if this pok[eé]mon is knocked out\))?, flip a coin\. if heads, choose an energy card attached to the attacking pok[eé]mon and return it to your opponent's hand/;

/**
 * Lugia ex Silver Sparkle (customhb-872): "If Lugia ex is your Active Pokémon and is damaged by an
 * opponent's attack (even if Lugia ex is Knocked Out), flip a coin. If heads, choose an Energy card
 * attached to the Attacking Pokémon and return it to your opponent's hand." True for a live holder.
 */
export function abilityDamagedReturnsAttackerEnergy(card, ctx = {}) {
  if (!isPokemon(card)) return false;
  const text = selfNamedText(card).replace(/[‘’]/g, "'");
  return DAMAGED_RETURN_ATTACKER_ENERGY.test(text) && !isAbilitySuppressed(card, ctx);
}

/**
 * Gengar ex Gnawing Curse: damage counters put on a Pokémon when the opponent attaches an Energy
 * from their hand to it. 0 when the holder has no such wording or is suppressed. The caller
 * passes the holder's owner context and checks that the attacher is the other player.
 */
export function abilityEnergyAttachCounters(card, ctx = {}, attachedEnergy = null) {
  if (!isPokemon(card)) return 0;
  const match = cardAbilityText(card).match(
    /whenever your opponent attaches (an|a special) energy card from their hand to 1 of their pok[eé]mon, put (\d+) damage counters? on that pok[eé]mon/
  );
  if (!match || isAbilitySuppressed(card, ctx)) return 0;
  // Latios GX Power Bind (customhb-1085): only a Special Energy card triggers it.
  if (match[1] === 'a special' && !(attachedEnergy && isSpecialEnergyCard(attachedEnergy))) return 0;
  return Number(match[2]);
}

// --- extra types ---------------------------------------------------------

/** Extra types the card counts as ("it is {F} and {P} type"). */
export function abilityExtraTypes(card, ctx = {}) {
  if (!isPokemon(card)) return [];
  const t = cardAbilityText(card);
  if (!t) return [];
  if (isAbilitySuppressed(card, ctx)) return [];
  // Kecleon Unit Color (sm7-122): "… it is a {L}, {P}, and {M} Pokémon."
  if (!/it is .*type|is both .* type|it is an? \{[a-z]\}[^.]* pok[eé]mon/.test(t)) return [];
  if (!inPlayConditionMet(t, card, ctx)) return [];
  const printed = attackerTypes(card);
  return typeSymbols(t)
    .filter((ty) => !printed.includes(lower(ty)))
    .map((ty) => ty[0].toUpperCase() + ty.slice(1));
}

// --- energy multiplier ---------------------------------------------------

/**
 * "Each Basic {X} Energy attached to all of your Pokémon provides {X}{X}."
 * Returns `{ multiplier, energyType }` or null. Non-stacking wording applies
 * once (the first holder wins).
 */
export function abilityEnergyMultiplier(cards = [], ctx = {}) {
  // In-play views: an evolved holder's Special Conditions sit on its root (Meganium Wild Growth
  // "stops working while Meganium is Asleep, Confused, or Paralyzed").
  for (const card of nonStackingOnce(dedupe(inPlayViews(cards)))) {
    const parsed = parseEnergyMultiplier(card);
    if (!(parsed.multiplier > 0 && parsed.energyType)) continue;
    if (isAbilitySuppressed(card, ctx)) continue;
    return parsed;
  }
  return null;
}

/**
 * Expand descriptor-like energy entries for the multiplier: a basic Energy of
 * the printed type provides one extra unit. Entries may be strings or
 * `{ type, family }` objects; unknown shapes pass through untouched.
 */
export function applyEnergyMultiplier(entries = [], holders = [], ctx = {}) {
  const mult = abilityEnergyMultiplier(holders, ctx);
  if (!mult) return entries;
  const want = lower(mult.energyType);
  return entries.flatMap((entry) => {
    const type = typeof entry === 'string' ? entry : entry?.type;
    const family = typeof entry === 'string' ? 'basic' : entry?.family || 'basic';
    if (family === 'basic' && type && lower(type) === want) return [entry, entry];
    return [entry];
  });
}

// --- ability suppression -------------------------------------------------

// customhb Zygarde Keeper of Order prints the singular "has no Ability"; a leading "if" is a
// condition on the target ("If your opponent's Active Pokémon has no Ability, …"), not a suppression.
const SUPPRESSION_CLAUSE =
  /has no abilities|have no abilities|lose any ability|(?:^|, )your opponent's active pok[eé]mon has no ability(?!,)/;
const SELF_KO_ABILITY =
  /knock out (?:this pok[eé]mon|itself)|this pok[eé]mon is knocked out/;

/** Which side of the passed context a card belongs to: 'side', 'opponent', or null. */
function sideOf(card, ctx = {}) {
  if (!card) return null;
  const inSide =
    containsCard(ctx.sideCards, card) ||
    containsCard(ctx.sideActive, card) ||
    containsCard(ctx.sideBench, card);
  if (inSide) return 'side';
  const inOpponent =
    containsCard(ctx.opponentSideCards, card) ||
    containsCard(ctx.opponentActive, card) ||
    containsCard(ctx.opponentBench, card);
  if (inOpponent) return 'opponent';
  return null;
}

/**
 * The holder's own position requirement ("As long as this Pokémon is your
 * Active Pokémon" / "on your Bench"). Fails closed when the context cannot
 * say where the holder sits.
 */
function holderPositionMet(text, holder, ctx) {
  const activeClause =
    /as long as this pok[eé]mon is (?:your active pok[eé]mon|in the active spot)/.test(
      text
    );
  const benchClause = /as long as this pok[eé]mon is on your bench/.test(text);
  if (!activeClause && !benchClause) return true;
  const side = sideOf(holder, ctx);
  if (!side) return false;
  const active = side === 'side' ? ctx.sideActive : ctx.opponentActive;
  const bench = side === 'side' ? ctx.sideBench : ctx.opponentBench;
  if (activeClause) return containsCard(active, holder);
  return containsCard(bench, holder);
}

/** "except for <AbilityName>" exempts the holder itself; other exceptions filter targets. */
function selfExemptFromSuppression(text, holder, card) {
  const m = text.match(/except for ([^.]+)/);
  if (!m) return false;
  const clause = m[1].trim();
  if (/[{\u007b]/.test(clause) || /pok[eé]mon/.test(clause) || /rule box/.test(clause)) {
    return false;
  }
  return sameCard(holder, card);
}

/** The Abilities `card` carries: the plural server shape (I128) or the singular `ability` slot. */
function abilityEntriesOf(card) {
  return Array.isArray(card?.abilities) ? card.abilities : card?.ability ? [card.ability] : [];
}

/** Lowercased printed names of the Abilities `card` has. */
function abilityNamesOf(card) {
  return abilityEntriesOf(card).map((entry) => lower(typeof entry === 'string' ? entry : entry?.name)).filter(Boolean);
}

/** True when the suppression text's target filter matches `card`. */
function suppressionTargets(text, holder, card, ctx) {
  const holderSide = sideOf(holder, ctx);
  const targetSide = sideOf(card, ctx);
  const bothSides = /\(both yours and your opponent's\)/.test(text);
  if (!bothSides && /your opponent's/.test(text)) {
    if (!holderSide || !targetSide || targetSide === holderSide) return false;
  }
  // Rayquaza Air Lock: "Pokémon with the Drizzle or Drought Ability have no Abilities" reaches
  // only Pokémon that have an Ability of one of those names.
  const named = /pok[eé]mon with the (.+?) abilit(?:y|ies) have no abilities/.exec(text);
  if (named) {
    const wanted = named[1].split(/\s*(?:,|\bor\b|\band\b)\s*/).filter(Boolean);
    const own = abilityNamesOf(card);
    if (!wanted.some((name) => own.includes(name))) return false;
  }
  if (/pok[eé]mon-gx and pok[eé]mon-ex/.test(text) && !isExCard(card) && !isGxCard(card)) {
    return false;
  }
  if (/\bbasic pok[eé]mon\b/.test(text) && !isBasicPokemon(card)) return false;
  // Aerodactyl VSTAR Ancient Star: "Your opponent's Pokémon V in play, except any Aerodactyl VSTAR,
  // have no Abilities."
  if (/pok[eé]mon v in play/.test(text) && !isVCard(card)) return false;
  // customhb-1325 prints "Your opponent's Rule Box Pokémon in play, except any Aerodactyl VSTAR, …".
  if (/\brule box pok[eé]mon in play/.test(text) && !isRuleBoxPokemon(card)) return false;
  const namedExcept = /except any ([^,.]+?),? have no abilities/.exec(text);
  if (namedExcept && lower(card?.name) === namedExcept[1].trim()) return false;
  if (/pok[eé]mon break/.test(text) && lower(card?.stage) !== 'break') return false;
  if (/rapid strike/.test(text) && !(card?.subtypes || []).includes('Rapid Strike')) {
    return false;
  }
  if (/benched stage 2 pok[eé]mon/.test(text)) {
    if (ctx.zone !== 'bench' && ctx.isActive !== false) return false;
    if (!/stage 2/i.test(String(card?.stage || ''))) return false;
  }
  if (/your opponent's active pok[eé]mon/.test(text)) {
    const targetActive = holderSide === 'side' ? ctx.opponentActive : ctx.sideActive;
    if (!containsCard(targetActive, card)) return false;
  }
  const ruleBoxExcept = /except for pok[eé]mon with a rule box/.test(text);
  if (ruleBoxExcept) {
    if (isRuleBoxPokemon(card)) return false;
  } else if (/pok[eé]mon with a rule box/.test(text) && !isRuleBoxPokemon(card)) {
    return false;
  }
  const typeExcept = text.match(/except for \{([a-z])\} pok[eé]mon/);
  if (typeExcept) {
    const type = lower(TYPE_LETTER[typeExcept[1]]);
    if (attackerTypes(card).includes(type)) return false;
  }
  if (/except for future pok[eé]mon/.test(text) && isFutureCard(card)) return false;
  return true;
}

/**
 * Shiftry Seal Off ("The Defending Pokémon can't use any Poké-Powers or Poké-Bodies during your
 * opponent's next turn"): a live `abilityLock` marker covering this card's ability kind also
 * silences its passive Poké-Body. Without a turn number the window cannot be read: no lock.
 */
function attackLockedAbility(card, turnNumber) {
  if (typeof turnNumber !== 'number') return false;
  const kinds = abilityEntriesOf(card).map((a) => {
    const type = String(a?.type || '').toLowerCase();
    return /body/.test(type) ? 'body' : /power/.test(type) ? 'power' : 'ability';
  });
  return (card.attackMarkers || []).some(
    (m) =>
      m.kind === 'abilityLock' &&
      (m.fromTurn ?? 0) <= turnNumber &&
      turnNumber <= (m.untilTurn ?? 0) &&
      (m.abilityKinds || []).some((kind) => kinds.includes(kind))
  );
}

const ROTATION_CONDITIONS = ['Asleep', 'Confused', 'Paralyzed'];

/**
 * A WotC Power's own off-switch: "This power stops working while <it> is Asleep, Confused, or
 * Paralyzed" / "… affected by a Special Condition" (legacy-power-wording.mjs). `card` is the
 * in-play view, which carries the root's Special Conditions.
 */
export function legacyPowerStopped(card) {
  const stop = legacyPowerStopCondition(cardAbilityText(card));
  if (!stop) return false;
  const rotation = ROTATION_CONDITIONS.includes(card.specialCondition);
  if (stop === 'rotation') return rotation;
  return Boolean(card.specialCondition) || card.poisoned === true || card.burned === true;
}

const TOXIC_GAS = /ignore all pok[eé]mon powers other than toxic gases/;

/** The printed kind is the only mark of a Pokémon Power: the WotC texts carry none. */
function hasPokemonPower(card) {
  return abilityEntriesOf(card).some((entry) => /pok[eé]mon power/i.test(String(entry?.type || '')));
}

/**
 * Muk Toxic Gas [Fossil 13]: "Ignore all Pokémon Powers other than Toxic Gases." True when a
 * working Toxic Gas is in play on either side and `card`'s Power is not itself a Toxic Gas.
 */
function toxicGasIgnores(card, ctx) {
  if (!hasPokemonPower(card) || TOXIC_GAS.test(cardAbilityText(card))) return false;
  const holders = dedupe([
    ...inPlayViews(ctx.sideCards),
    ...inPlayViews(ctx.opponentSideCards),
    ...inPlayViews(ctx.inPlayCards),
  ]);
  return holders.some((holder) => TOXIC_GAS.test(cardAbilityText(holder)) && !legacyPowerStopped(holder));
}

/**
 * "Each Pokémon … has no Abilities" (design 034 slice 3): true when an in-play
 * source suppresses `card`'s Abilities. Sources on either side are scanned;
 * holder-position conditions fail closed, Ancient Traits are exempt (D72), and
 * Psyduck MEP's narrow "requires the user to Knock Out itself" filter only
 * suppresses self-KO abilities.
 */
export function isAbilitySuppressed(card, ctx = {}) {
  if (!card || !isPokemon(card)) return false;
  if (isAncientTraitAbility(card)) return false;
  // Goop Gas Attack: every Pokémon Power stops working (sideContextFor's powersOff).
  if (ctx.powersOff && abilityEntriesOf(card).some((a) => /power/i.test(String(a?.type || '')))) return true;
  // An activated Power's printed condition is its activation gate (abilityActivationBlockReason).
  if (legacyPowerStopped(card) && !isActivatedAbility(card)) return true;
  if (toxicGasIgnores(card, ctx)) return true;
  // The marker binds the Defending Pokémon: it lapses once the card leaves the Active Spot.
  const actives = [...(ctx.sideActive || []), ...(ctx.opponentActive || [])];
  const stillActive = actives.some((c) => c.instanceId === card.instanceId || c.instanceId === card.attachedTo);
  if (stillActive && attackLockedAbility(card, ctx.turnNumber)) return true;
  return activeAbilityLocks(ctx).some((lock) => lockApplies(lock, card, ctx));
}

/**
 * Every "has no Abilities" source in play whose own condition holds, in effect order
 * (design 075 slice 16): Stadiums first — an Ability cannot stop a Stadium — then Pokémon
 * by `lockSince` (stamped by reduce/ability.mjs settleLockOrder). Each entry is
 * `{ kind: 'stadium', stadium, lockSince }` or `{ kind: 'pokemon', root, holder, text, side, lockSince }`.
 */
export function abilityLockSources(ctx = {}) {
  const sources = [];
  const stadium = ctx.stadium?.card || ctx.stadium;
  if (stadium && isStadiumAbilityNegation(stadium)) {
    sources.push({ kind: 'stadium', stadium, lockSince: stadium.lockSince ?? null });
  }
  const sides = [
    ['side', ctx.sideCards || ctx.inPlayCards],
    ['opponent', ctx.opponentSideCards],
  ];
  const seen = [];
  for (const [side, cards] of sides) {
    for (const root of unattachedIn(cards || []).filter(isPokemon)) {
      if (containsCard(seen, root)) continue;
      seen.push(root);
      const holder = evolvedView(cards, root);
      const text = cardAbilityText(holder);
      if (!text || !SUPPRESSION_CLAUSE.test(text) || isAncientTraitAbility(holder)) continue;
      if (!lockConditionMet(text, holder, cards, ctx)) continue;
      sources.push({ kind: 'pokemon', root, holder, text, side, lockSince: root.lockSince ?? null });
    }
  }
  const order = (source) => (source.kind === 'stadium' ? -Infinity : (source.lockSince ?? Infinity));
  return sources.sort((a, b) => order(a) - order(b));
}

/**
 * The sources that are in effect: a source an earlier lock already covers is inert
 * ("whichever comes into effect first", compendium 1674, 1824, 1825). Unstamped Pokémon
 * sources (no command tail has run yet) cannot outrank each other, so both stay live.
 */
function activeAbilityLocks(ctx) {
  const active = [];
  for (const source of abilityLockSources(ctx)) {
    const covered =
      source.kind === 'pokemon' &&
      active.some(
        (lock) =>
          (lock.kind === 'stadium' || (lock.lockSince != null && source.lockSince != null)) &&
          lockApplies(lock, source.holder, ctx)
      );
    if (!covered) active.push(source);
  }
  return active;
}

/** "If this Pokémon has a Pokémon Tool card attached to it" (Garbotoxin) beside the position clauses. */
function lockConditionMet(text, holder, zoneCards, ctx) {
  if (!holderPositionMet(text, holder, ctx)) return false;
  if (/if this pok[eé]mon has a pok[eé]mon tool(?: card)? attached to it/.test(text)) {
    return attachedTools(holder, zoneCards).length > 0;
  }
  return true;
}

/** Poké-Powers, Poké-Bodies and Pokémon Powers are not Abilities (compendium 134). */
function hasOnlyLegacyPowers(card) {
  const entries = Array.isArray(card?.abilities) ? card.abilities : card?.ability ? [card.ability] : [];
  return (
    entries.length > 0 &&
    entries.every((entry) => /pok[eé]-power|pok[eé]-body|pok[eé]mon power/i.test(String(entry?.type || '')))
  );
}

function lockApplies(lock, card, ctx) {
  if (!card || hasOnlyLegacyPowers(card)) return false;
  // A card in the hand is not "in play": only a lock that names the hand reaches it
  // (Greninja-GX Elusive Master under Path to the Peak, compendium 1123; Garbotoxin does).
  const inHand = ctx.zone === 'hand';
  const t = lock.kind === 'stadium' ? lower(lock.stadium.text ?? lock.stadium.effect ?? '') : lock.text;
  if (inHand && !/in each player's hand/.test(t)) return false;
  if (lock.kind === 'stadium') return stadiumAbilityBlockedFor(card, lock.stadium);
  if (!suppressionTargets(t, lock.holder, card, ctx)) return false;
  if (selfExemptFromSuppression(t, lock.holder, card)) return false;
  if (/requires the pok[eé]mon using it to knock out itself/.test(t) && !SELF_KO_ABILITY.test(cardAbilityText(card))) {
    return false;
  }
  return true;
}

/**
 * Why a card's Ability cannot be activated right now, or null when it can.
 * The single gate shared by the server (`reduce.mjs` validateLegality) and the
 * picker (`collect-usable-abilities.mjs`) so a greyed button and a rejected
 * command carry the same reason. `rulesEnabled: false` skips the once-per-turn
 * and window gates (presence-only callers).
 */
export function abilityActivationBlockReason(card, ctx = {}) {
  if (!card) return 'Unknown card.';
  const {
    rulesEnabled = true,
    used = false,
    abilityIndex = 0,
    zone = 'active',
    turnNumber = 0,
    koedLastOppTurn = true,
    enteredPlayTurn,
    playedToBenchTurn,
    movedToActiveTurn = card.movedToActiveTurn,
  } = ctx;
  // A Pokémon attached as a Tool or Energy (Shedinja, Charjabug) is not a Pokémon in play.
  if (isAttachedAsTool(card) || isAttachedAsEnergy(card)) {
    return 'This card is attached to a Pokémon; its Ability is not in play.';
  }
  if (rulesEnabled && used) return 'Ability already used this turn.';
  // Hydreigon Tri Howl: "You can't use Tri Howl during your next turn." (stamped when it was used).
  if (rulesEnabled && card.abilityLockedTurn != null && Number(card.abilityLockedTurn) === Number(turnNumber)) {
    return "You can't use this Ability during your next turn after using it.";
  }
  if (automaticEvolveSteps(cardAbilityText(card)).length > 0) {
    return 'This Ability happens automatically when you evolve this Pokémon.';
  }
  if (!isActivatedAbility(card, abilityIndex)) {
    return "This Ability can't be activated; it works on its own.";
  }
  // "You can't use more than 1 <Name> Ability each turn" is a game-state check:
  // it holds for the whole turn, even after the holder leaves play or a second
  // copy enters, and it outranks the per-instance once-per-turn flag (rulings
  // 72, 1687, 1509).
  // "Once at the end of your turn (after your attack), you may use this
  // Ability" (Togekiss Precious Gift): offered by the turn-end sequence's
  // endOfTurn window, never from the ability button mid-turn (design 075
  // slice 8, rulings 2135, 1869, 1738).
  const endOfTurnOwn = () => {
    const ability = Array.isArray(card.abilities) ? card.abilities[abilityIndex] : null;
    const ownText = String(
      (typeof ability === 'string' ? ability : ability?.text) ?? cardAbilityText(card) ?? ''
    ).toLowerCase();
    return /^once at the end of your turn/.test(ownText) || /^at the end of your turn \(after your attack\), you may/.test(ownText);
  };
  if (rulesEnabled && endOfTurnOwn() && !ctx.endOfTurnWindow) {
    return 'This Ability is used at the end of your turn.';
  }
  if (isAbilitySuppressed(card, ctx)) {
    const byStadium = activeAbilityLocks(ctx).some((lock) => lock.kind === 'stadium' && lockApplies(lock, card, ctx));
    return byStadium ? "This Pokémon's Ability is blocked by the Stadium in play." : "This Pokémon's Ability is suppressed.";
  }
  if (requiresKoOnOpponentTurn(card) && !koedLastOppTurn) {
    return "None of your Pokémon were Knocked Out during your opponent's last turn.";
  }
  if (rulesEnabled && zone !== 'active' && requiresActiveSpot(card)) {
    return 'This ability can only be used from the Active Spot.';
  }
  // Darkrai-GX Restoration: used from the discard pile, with room on the Bench.
  if (rulesEnabled && isDiscardActivatedAbility(card) !== (zone === 'discard')) {
    return zone === 'discard'
      ? "This Pokémon's Ability can't be used from the discard pile."
      : 'This ability can only be used while this Pokémon is in your discard pile.';
  }
  if (rulesEnabled && zone === 'discard' && Array.isArray(ctx.sideBench) && sideTops(ctx.sideBench).length >= benchLimitOfSide(ctx)) {
    return 'Your Bench is full.';
  }
  if (rulesEnabled && zone !== 'discard' && isHandActivatedAbility(card) !== (zone === 'hand')) {
    return zone === 'hand'
      ? 'This ability can only be used while the Pokémon is in play.'
      : 'This ability can only be used from your hand.';
  }
  // Minior Falling Star (sm7-83): "if this Pokémon is in your hand and your Bench isn't full".
  const handText = zone === 'hand' ? lower(cardAbilityText(card)) : '';
  if (
    rulesEnabled &&
    /your bench isn't full/.test(handText) &&
    Array.isArray(ctx.sideBench) &&
    sideTops(ctx.sideBench).length >= benchLimitOfSide(ctx)
  ) {
    return 'Your Bench is full.';
  }
  // Trumbeak Mountain Pass (sm8-165): "If your opponent has no cards in their deck, you can't use this Ability."
  if (
    rulesEnabled &&
    /if your opponent has no cards in their deck, you can't use this ability/.test(lower(cardAbilityText(card))) &&
    ctx.opponentDeckCount === 0
  ) {
    return 'Your opponent has no cards in their deck.';
  }
  if (rulesEnabled && zone !== 'bench' && requiresBenchSpot(card)) {
    return 'This ability can only be used from the Bench.';
  }
  // Turn 1 is the first player's first turn and turn 2 the second player's (reduce.mjs).
  if (rulesEnabled && requiresFirstTurn(card) && turnNumber > 2) {
    return 'This ability can only be used during your first turn.';
  }
  if (rulesEnabled && requiresWentSecondFirstTurn(card) && turnNumber > 0 && turnNumber !== 2) {
    return 'This ability can only be used during your first turn, and only if you went second.';
  }
  // Charmeleon Heat Up: callers without `holderDamage` (presence-only pickers) fail open.
  const undamaged = rulesEnabled ? damagedHolderBlockReason(card, ctx.holderDamage) : '';
  if (undamaged) return undamaged;
  // Xurkitree GX Livewire: callers without `holderEnergyUnits` fail open.
  const tooFewEnergy = rulesEnabled ? holderEnergyBlockReason(card, ctx.holderEnergyUnits) : '';
  if (tooFewEnergy) return tooFewEnergy;
  // Mega Absol Z ex Mercy Killing (customhb-757): "You can use this Ability only if your opponent's Active Pokémon has 30 HP
  // or less." Read from the printed HP of the card on top less the counters; the Knock Out step re-checks it.
  const oppHpAtMost = /you can use this ability only if your opponent's active pok[eé]mon has (\d+) hp or less/.exec(lower(cardAbilityText(card)));
  if (rulesEnabled && oppHpAtMost && Array.isArray(ctx.opponentActive) && ctx.opponentActive.length) {
    const root = activeOf({ zones: { active: ctx.opponentActive } });
    const top = (root && topPokemonCard(ctx.opponentActive, root)) || root;
    const left = (Number(top?.hp) || 0) - (Number(root?.damage) || 0);
    if (left > Number(oppHpAtMost[1])) {
      return `Your opponent's Active Pokémon needs ${oppHpAtMost[1]} HP or less left to use this Ability.`;
    }
  }
  // Galarian Moltres Berserk (customhb-113): "If this Pokémon's HP is less than 40, you may …" — its remaining HP.
  const hpBelow = /^if this pok[eé]mon's (?:remaining )?hp is less than (\d+), you may/.exec(lower(cardAbilityText(card)));
  if (rulesEnabled && hpBelow && typeof ctx.holderDamage === 'number') {
    const remaining = (Number(card.hp) || 0) - ctx.holderDamage;
    if (remaining >= Number(hpBelow[1])) return `This Pokémon needs less than ${hpBelow[1]} HP left to use this Ability.`;
  }
  // Wishiwashi Cowardice (sm1-44), Ditto Prism Star Almighty Evolution (sm8-154): "You can't use
  // this Ability during your first turn or [on] the turn this Pokémon was put into play."
  const notFirstOrPlayed = /you can't use this ability during your first turn or (?:on )?the turn this pok[eé]mon was put into play/.test(
    lower(cardAbilityText(card))
  );
  if (rulesEnabled && notFirstOrPlayed && turnNumber > 0) {
    if (turnNumber <= 2) return "You can't use this Ability during your first turn.";
    if (enteredPlayTurn != null && Number(enteredPlayTurn) === Number(turnNumber)) {
      return "You can't use this Ability on the turn this Pokémon was put into play.";
    }
  }
  if (rulesEnabled && forbidsFirstTurn(card) && turnNumber >= 1 && turnNumber <= 2) {
    return "This Ability can't be used during your first turn.";
  }
  // Turn 1 belongs to the player who went first (ruling 7).
  if (rulesEnabled && requiresGoingSecond(card) && turnNumber === 1) {
    return 'This Ability can be used only if you go second.';
  }
  // "If you have any {R} Mega Evolution Pokémon ex in play, you may use this Ability"
  // (Oricorio ex, I164). Callers without `sideCards` fail open.
  const needed = requiredInPlayDescriptor(card);
  const sideTopCards = needed && Array.isArray(ctx.sideCards) ? sideTops(ctx.sideCards) : [];
  const neededInPlay = needed?.names
    ? needed.names.every((name) => sideTopCards.some((top) => lower(top.name).includes(name)))
    : sideTopCards.some((top) => matchesInPlayDescriptor(top, needed));
  if (rulesEnabled && needed && Array.isArray(ctx.sideCards) && !neededInPlay) {
    return `You need ${needed.label} in play to use this Ability.`;
  }
  // Miltank Milk Drink (customhb): "Once per turn, if this Pokémon was healed during this turn, …".
  if (
    rulesEnabled &&
    /if this pok[eé]mon was healed during this turn/.test(lower(cardAbilityText(card))) &&
    Number(card.healedTurn) !== Number(turnNumber)
  ) {
    return 'This Pokémon has not been healed this turn.';
  }
  // Homebrew Dodrio Three of a Kind: "if you have exactly 3 Pokémon with the same name in play".
  const sameNameCount = exactSameNameCount(card);
  if (rulesEnabled && sameNameCount && Array.isArray(ctx.sideCards)) {
    const byName = new Map();
    for (const top of sideTops(ctx.sideCards)) byName.set(lower(top.name), (byName.get(lower(top.name)) || 0) + 1);
    if (![...byName.values()].includes(sameNameCount)) {
      return `You need exactly ${sameNameCount} Pokémon with the same name in play to use this Ability.`;
    }
  }
  // customhb Doublade Dual Wield (me03-057, set.json record customhb-099): "You must have at least 2
  // Honedge in play in order to use this Ability." Callers without `sideCards` fail open.
  const musthave = lower(cardAbilityText(card)).match(
    /you must have at least (\d+|an?) ([a-z0-9 .'’-]+?) in play in order to use this ability/
  );
  if (rulesEnabled && musthave && Array.isArray(ctx.sideCards)) {
    const required = /^\d+$/.test(musthave[1]) ? Number(musthave[1]) : 1;
    const named = musthave[2].trim();
    const present = sideTops(ctx.sideCards).filter((top) => lower(top.name) === named).length;
    if (present < required) return `You need at least ${required} ${musthave[2].trim()} in play to use this Ability.`;
  }
  // customhb Heatran VMAX Magma Gain (set.json record customhb-1313): "Once during your turn, if you have a
  // Stadium in play, you may heal 30 damage from this Pokémon." Callers whose context omits `stadium` fail open.
  if (
    rulesEnabled &&
    'stadium' in ctx &&
    /^once during your turn(?: \(before your attack\))?, if you have a stadium in play, /.test(lower(cardAbilityText(card))) &&
    !(ctx.stadium?.card || ctx.stadium)
  ) {
    return 'You need a Stadium in play to use this Ability.';
  }
  // customhb Deino Find a Friend: "You can use this Ability only if this Pokémon is your only Pokémon in play."
  if (
    rulesEnabled &&
    Array.isArray(ctx.sideCards) &&
    /you can use this ability only if this pok[eé]mon is your only pok[eé]mon in play/.test(lower(cardAbilityText(card))) &&
    sideTops(ctx.sideCards).length > 1
  ) {
    return 'This Pokémon must be your only Pokémon in play to use this Ability.';
  }
  // Legacy powers are off while the holder has the printed Special Conditions. Callers
  // without `holderConditions` (presence-only pickers) fail open.
  const conditionLocked = rulesEnabled ? powerConditionBlockReason(card, ctx.holderConditions) : '';
  if (conditionLocked) return conditionLocked;
  // The window checks only fire when the caller supplies the stamps: a caller
  // without the board history (presence-only pickers) must not turn "unknown"
  // into "blocked".
  if (
    rulesEnabled &&
    isEvolvePlayedTrigger(card) &&
    enteredPlayTurn !== undefined &&
    enteredPlayTurn !== turnNumber
  ) {
    return 'This ability can only be used the turn it evolved.';
  }
  if (rulesEnabled && isBenchPlayedTrigger(card)) {
    if (zone !== 'bench') {
      return "This ability only works the turn it's played from hand to the Bench.";
    }
    if (
      playedToBenchTurn !== undefined &&
      playedToBenchTurn !== turnNumber
    ) {
      return "This ability only works the turn it's played from hand to the Bench.";
    }
  }
  // Bench→Active promotion trigger: legal only on the turn the stamp records
  // (design 034 slice 4b). A caller without the stamp (presence-only pickers,
  // oracle rows that place cards directly in the Active) fails OPEN — only a
  // *stale* stamp is rejected.
  if (rulesEnabled && isOnPromotionTrigger(card)) {
    // Weavile Assaulting Hunt (customhb): only the Pokémon that moved into the Active Spot.
    if (zone !== 'active') return 'This ability can only be used the turn this Pokémon moved to the Active Spot.';
    if (
      movedToActiveTurn !== undefined &&
      movedToActiveTurn !== null &&
      movedToActiveTurn !== turnNumber
    ) {
      return 'This ability can only be used the turn this Pokémon moved to the Active Spot.';
    }
  }
  return null;
}

const REQUIRED_IN_PLAY = /if you have (?:any|an?) ([^,.]+?) in play, you may use this ability/;

// "if you have Solgaleo in play, you may search…" (Lunala), "if you have Moltres and Articuno in
// play, you may…" (Zapdos): a partner named by printed name; every name must be in play.
const NAMED_IN_PLAY = /if you have (?!any |an? )([a-z0-9 .'’-]+?) in play, you may/;

function requiredInPlayDescriptor(card) {
  const text = lower(cardAbilityText(card));
  const match = text.match(REQUIRED_IN_PLAY);
  if (!match) {
    const named = text.match(NAMED_IN_PLAY)?.[1];
    if (!named) return null;
    return { label: named, names: named.split(' and ').map((n) => n.trim()) };
  }
  const what = match[1];
  return {
    label: what,
    type: TYPE_LETTER[what.match(/\{([a-z])\}/)?.[1]] || null,
    mega: /\bmega\b/.test(what),
    ex: /\bex\b/.test(what),
  };
}

const EXACT_SAME_NAME = /if you have exactly (\d+) pok[eé]mon with the same name in play, you may/;

function exactSameNameCount(card) {
  const count = lower(cardAbilityText(card)).match(EXACT_SAME_NAME)?.[1];
  return count ? Number(count) : 0;
}

function matchesInPlayDescriptor(card, needed) {
  if (!isPokemon(card)) return false;
  if (needed.type && !attackerTypes(card).includes(needed.type)) return false;
  if (needed.mega && !isMegaCard(card)) return false;
  return !needed.ex || isExCard(card);
}

// "Once during your turn, when this Pokémon moves from your Bench to the Active
// Spot, …" — the parse step that marks a Bench→Active trigger.
function isOnPromotionTrigger(card) {
  const text = cardAbilityText(card);
  if (!text) return false;
  return parseAbility(text).some((s) => s.type === 'onPromotionAbility');
}

// --- play / evolve / retreat / counter locks -----------------------------

/** Trainer/Pokémon categories a play lock can name, read off the played card. */
function playableCategories(card) {
  if (!card) return [];
  const kind = lower(
    `${card.type || ''} ${card.supertype || ''} ${card.trainerType || ''} ` +
      `${Array.isArray(card.subtypes) ? card.subtypes.join(' ') : card.subtypes || ''}`
  );
  const out = [];
  if (isPokemon(card)) out.push('Pokémon');
  if (/stadium/.test(kind)) out.push('Stadium');
  else if (/supporter/.test(kind)) out.push('Supporter');
  else if (/tool/.test(kind)) out.push('Pokémon Tool');
  else if (/item/.test(kind) || /trainer/.test(kind)) out.push('Item');
  if (/ace spec/.test(kind)) out.push('ACE SPEC');
  return out;
}

// A lock on "Trainer cards" (Dark Vileplume Hay Fever) covers every Trainer kind.
const TRAINER_CATEGORIES = ['Item', 'Supporter', 'Stadium', 'Pokémon Tool', 'ACE SPEC'];

/**
 * Ability play locks ("your opponent can't play any Item cards from their
 * hand"): null, or `{ cards, source, reason }` when an in-play Ability stops
 * `card` from being played by the player whose side is `ctx.sideCards`.
 * Supports the Active-Spot, fewer-Pokémon-than-opponent, holder-has-a-Tool and
 * "except for Team Rocket's Pokémon" clauses.
 */
export function abilityPlayLocks(card, ctx = {}) {
  const categories = playableCategories(card);
  if (categories.length === 0) return null;
  const groups = [
    { cards: opponentInPlay(ctx), own: false },
    { cards: sideInPlay(ctx), own: true },
  ];
  for (const { cards, own } of groups) {
    for (const holder of dedupe(cards)) {
      const t = cardAbilityText(holder);
      if (!t || !PLAY_LOCK_CLAUSE.test(t)) continue;
      if (isAbilitySuppressed(holder, ctx)) continue;
      const eachPlayer = EACH_PLAYER_LOCK.test(t);
      if (own && !eachPlayer) continue;
      if (!holderPositionMet(t, holder, ctx)) continue;
      if (/as long as you have fewer pok[eé]mon in play than your opponent/.test(t)) {
        // "you" is the lock holder's controller; the acting player is their opponent.
        if (opponentInPlay(ctx).length >= sideInPlay(ctx).length) continue;
      }
      if (/if this pok[eé]mon has a pok[eé]mon tool attached/.test(t)) {
        const holderCards = own ? ctx.sideCards : ctx.opponentSideCards;
        if (attachedTools(holder, holderCards).length === 0) continue;
      }
      if (
        /except for team rocket's pok[eé]mon/.test(t) &&
        /team rocket's/.test(lower(card.name))
      ) {
        continue;
      }
      const locked = parseAbility(t)
        .filter((s) => s.type === 'playLockAbility')
        .flatMap((s) => s.cards || []);
      const matched = categories.filter(
        (cat) => locked.includes(cat) || (locked.includes('Trainer') && TRAINER_CATEGORIES.includes(cat))
      );
      if (matched.length === 0) continue;
      if (
        locked.includes('Pokémon') &&
        /pok[eé]mon that has an ability/.test(t) &&
        (!isAbilityCard(card) || isAncientTraitAbility(card))
      ) {
        continue;
      }
      return {
        cards: matched,
        source: holder.name || 'An Ability',
        reason: `${holder.name || 'An in-play Ability'} prevents playing ${matched.join('/')} cards from hand.`,
      };
    }
  }
  return null;
}

const EVOLVE_LOCK_CLAUSE =
  /can'?t play [^.]*from (?:his or her|their) hand to evolve|neither player can play/;

const EVOLUTION_CARD_LOCK = /(?:^|\. )no more evolution cards can be played\./;

/**
 * Aerodactyl Prehistoric Power [Fossil 1]: "No more Evolution cards can be played." True while a
 * working holder is in play on either side: it stops every play of an Evolution card from the
 * hand, by evolving or through a Trainer (Pokémon Breeder, Rare Candy).
 */
export function abilityEvolutionCardLock(ctx = {}) {
  return dedupe([...sideInPlay(ctx), ...opponentInPlay(ctx)]).some(
    (holder) => EVOLUTION_CARD_LOCK.test(cardAbilityText(holder)) && !isAbilitySuppressed(holder, ctx)
  );
}

/**
 * Evolve locks ("your opponent can't play any Pokémon from their hand to
 * evolve their Pokémon", Primal Law): true when the acting player's evolution
 * play is blocked. `card` is the evolution card being played.
 */
export function abilityEvolveLock(card, ctx = {}) {
  if (isEvolutionCard(card) && abilityEvolutionCardLock(ctx)) return true;
  const groups = [
    { cards: opponentInPlay(ctx), own: false },
    { cards: sideInPlay(ctx), own: true },
  ];
  for (const { cards, own } of groups) {
    for (const holder of dedupe(cards)) {
      const t = cardAbilityText(holder);
      if (!t || !EVOLVE_LOCK_CLAUSE.test(t)) continue;
      if (!/to evolve/.test(t)) continue;
      if (isAbilitySuppressed(holder, ctx)) continue;
      const eachPlayer = EACH_PLAYER_LOCK.test(t) || /neither player can play/.test(t);
      if (own && !eachPlayer) continue;
      if (!holderPositionMet(t, holder, ctx)) continue;
      if (/to evolve benched|evolve benched pok[eé]mon/.test(t) && ctx.zone !== 'bench') {
        continue;
      }
      return true;
    }
  }
  return false;
}

const STADIUM_EFFECT_SHIELD = /prevent all effects of stadium cards done to your opponent(?: and their cards in play)?/;

/**
 * Dragonite ex Not For You (customhb-500, set.json record): "As long as this Pokémon is in play,
 * prevent all effects of Stadium cards done to your opponent and their cards in play." True when a
 * live holder on the other side shields `playerId` (the holder's opponent) from the Stadium in play.
 */
export function stadiumEffectsPrevented(state, playerId) {
  const stadium = state?.stadium?.card || state?.stadium;
  if (!stadium || !playerId) return false;
  return Object.entries(state.players || {}).some(([id, player]) => {
    if (id === playerId) return false;
    const holderCtx = baseSideContext(state, id);
    const holders = inPlayViews([...(player?.zones?.active || []), ...(player?.zones?.bench || [])]);
    return holders.some(
      (holder) =>
        STADIUM_EFFECT_SHIELD.test(cardAbilityText(holder).replace(/[‘’]/g, "'")) &&
        !isAbilitySuppressed(holder, holderCtx) &&
        !stadiumAbilityBlockedFor(holder, stadium)
    );
  });
}

/** The Stadium as `playerId`'s Pokémon and side see it: none while Not For You shields them. */
export function stadiumFor(state, playerId) {
  return state?.stadium && !stadiumEffectsPrevented(state, playerId) ? state.stadium : null;
}

const ACTIVE_RETREAT_LOCK = /neither active (pok[eé]mon ex|rule box pok[eé]mon) can(?:'?t|not)? retreat/;

/** Does a matched `ACTIVE_RETREAT_LOCK` wording name `target`'s kind of Pokémon? */
function lockCovers(match, target) {
  if (!match) return false;
  return match[1].endsWith('ex') ? isExCard(target) : isRuleBoxPokemon(target);
}

/**
 * Mega Gallade ex Duelist (customhb-437, set.json record): "Once this Pokémon moves into the Active
 * Spot, neither Active Rule Box Pokémon can retreat." (earlier print: "Pokémon ex"). Either player's
 * matching Active Pokémon is locked while a live holder of that wording sits in either Active Spot.
 */
function activeRetreatLocked(active, ctx) {
  const view = inPlayViews(ctx.sideActive).find((v) => sameCard(v, active));
  const target = view || active;
  const holders = [
    ...inPlayViews(ctx.sideActive).map((holder) => ({ holder, holderCtx: ctx })),
    ...inPlayViews(ctx.opponentActive).map((holder) => ({ holder, holderCtx: opponentHolderCtx(ctx) })),
  ];
  return holders.some(
    ({ holder, holderCtx }) =>
      lockCovers(ACTIVE_RETREAT_LOCK.exec(cardAbilityText(holder)), target) && !isAbilitySuppressed(holder, holderCtx)
  );
}

/**
 * Retreat lock ("your opponent's Active Pokémon can't retreat", Omastar 151):
 * true when `active` cannot retreat. The Snorlax wording stops working while
 * its holder is affected by a Special Condition.
 */
export function abilityRetreatLock(active, ctx = {}) {
  if (!active) return false;
  if (activeRetreatLocked(active, ctx)) return true;
  for (const holder of dedupe(opponentInPlay(ctx))) {
    const t = cardAbilityText(holder);
    // Magnezone Magnetic Pull: "If your opponents Active Pokémon is a {M} type, it can no longer retreat."
    const typed = t.match(/if your opponents? active pok[eé]mon is an? \{([a-z])\} type, it can no longer retreat/);
    if (typed) {
      if (!isAbilitySuppressed(holder, ctx) && attackerTypes(active).includes(lower(TYPE_LETTER[typed[1]]))) {
        return true;
      }
      continue;
    }
    if (!t || !/(?:opponent's|defending)[^.]*can'?t retreat/.test(t)) continue;
    if (isAbilitySuppressed(holder, ctx)) continue;
    if (
      /as long as this pok[eé]mon is (?:your active pok[eé]mon|in the active spot)/.test(
        t
      ) &&
      !containsCard(ctx.opponentActive, holder)
    ) {
      continue;
    }
    if (/special condition/.test(t)) {
      const conditioned =
        Boolean(holder.specialCondition) ||
        holder.poisoned === true ||
        holder.burned === true;
      if (conditioned) continue;
    }
    return true;
  }
  return false;
}

/**
 * Heal lock from an opponent's Ability (Yveltal Life-Locked: "If this Pokémon is in play, your
 * opponent's Active Pokémon can't be healed."). `active` is the healed Pokémon and `ctx` its
 * owner's side context, so the locking Ability is read from the opponent's side.
 */
export function abilityHealLocked(active, ctx = {}) {
  if (!active) return false;
  if (
    (containsCard(ctx.sideActive, active) || containsCard(ctx.opponentActive, active)) &&
    abilityFreezesActives(ctx)
  ) {
    return true;
  }
  // Lunatone Heal Block (sm3-68): "If you have Solrock in play, Pokémon (both yours and your
  // opponent's) can't be healed." Every Pokémon, from either side's holder.
  const everyoneLocked = (holder, holderCtx) => {
    const t = cardAbilityText(holder);
    return (
      /pok[eé]mon \(both yours and your opponent's\) can'?t be healed/.test(t) &&
      !isAbilitySuppressed(holder, holderCtx) &&
      inPlayConditionMet(t, holder, holderCtx)
    );
  };
  if (dedupe(sideInPlay(ctx)).some((holder) => everyoneLocked(holder, ctx))) return true;
  if (dedupe(opponentInPlay(ctx)).some((holder) => everyoneLocked(holder, opponentHolderCtx(ctx)))) return true;
  // Mega Audino ex Claim Denied (customhb): "As long as this Pokémon is on your Bench, damage can't
  // be healed from any of your opponent's Pokémon." Every Pokémon of the side the holder opposes.
  const holderCtx = opponentHolderCtx(ctx);
  const benchHealLock = dedupe(opponentInPlay(ctx)).some((holder) => {
    const t = cardAbilityText(holder);
    return (
      /as long as this pok[eé]mon is on your bench, damage can['’]?t be healed from any of your opponent['’]s pok[eé]mon/.test(t) &&
      !isAbilitySuppressed(holder, holderCtx) &&
      holderPositionMet(t, holder, holderCtx)
    );
  });
  if (benchHealLock) return true;
  if (!containsCard(ctx.sideActive, active)) return false;
  return dedupe(opponentInPlay(ctx)).some(
    (holder) =>
      /if this pok[eé]mon is in play, your opponent's active pok[eé]mon can'?t be healed/.test(cardAbilityText(holder)) &&
      !isAbilitySuppressed(holder, ctx)
  );
}

const ACTIVES_FROZEN = /neither active pok[eé]mon can be affected by special conditions or healed/;

const EVOLVE_ENERGY_SEARCH =
  /whenever you evolve 1 of your \{([a-z])\} pok[eé]mon, you may search your deck for an energy card and attach it to that pok[eé]mon/;
const EVOLVE_INTO_ALSO = /this ability also works when 1 of your pok[eé]mon evolves into an? \{([a-z])\} pok[eé]mon/;

/**
 * customhb Mega Charizard X ex Draconic Evolution: "Whenever you evolve 1 of your {N} Pokémon, you
 * may search your deck for an Energy card and attach it to that Pokémon. … This Ability also works
 * when 1 of your Pokémon evolves into a {N} Pokémon, including this Pokémon." True when a live
 * holder on `ctx`'s side offers the search for an evolve from `evolvedFrom` into `evolvedInto`.
 */
export function abilityEvolveEnergySearch(ctx = {}, { evolvedFrom, evolvedInto } = {}) {
  return dedupe(sideInPlay(ctx)).some((holder) => {
    const text = cardAbilityText(holder);
    const base = EVOLVE_ENERGY_SEARCH.exec(text);
    if (!base || isAbilitySuppressed(holder, ctx)) return false;
    if (evolvedFrom && attackerTypes(evolvedFrom).includes(lower(TYPE_LETTER[base[1]]))) return true;
    const also = EVOLVE_INTO_ALSO.exec(text);
    return Boolean(also && evolvedInto && attackerTypes(evolvedInto).includes(lower(TYPE_LETTER[also[1]])));
  });
}

/**
 * customhb Samurott Honor: "When this Pokémon enters the Active Spot, neither Active Pokémon can be
 * affected by Special Conditions or healed." Read as holding while the holder stays in the Active
 * Spot, on either side; `ctx` is any one side's context. True when such a holder is live.
 */
export function abilityFreezesActives(ctx = {}) {
  const live = (holder, holderCtx) =>
    ACTIVES_FROZEN.test(cardAbilityText(holder)) &&
    holderZone(holder, holderCtx) === 'active' &&
    !isAbilitySuppressed(holder, holderCtx);
  return (
    sideInPlay(ctx).some((holder) => live(holder, ctx)) ||
    opponentInPlay(ctx).some((holder) => live(holder, opponentHolderCtx(ctx)))
  );
}

/**
 * Sleep lock on the side in `ctx` (Cresselia Lunar Healing: "While this Pokémon is in play, your
 * Active Pokémon can't become Asleep."). True when an unsuppressed Ability on that side says so.
 */
export function abilitySleepLock(ctx = {}) {
  return sideInPlay(ctx).some(
    (holder) =>
      /while this pok[eé]mon is in play, your active pok[eé]mon can'?t become asleep/.test(cardAbilityText(holder)) &&
      !isAbilitySuppressed(holder, ctx)
  );
}

/**
 * How many Benched Pokémon the side in `ctx` may have: 5, or fewer while an opposing Ability
 * caps it (Sudowoodo Roadblock, sm2-66: "Your opponent can't have more than 4 Benched Pokémon";
 * Glimmora ex Dust Field: the same cap "as long as this Pokémon is in the Active Spot").
 */
/**
 * The most Pokémon a side may have on its Bench (`ctx` from sideContextFor, which carries the
 * Stadium in play). Raised by Sky Field, Area Zero Underdepths (with a Tera Pokémon in play) or an
 * own Ability such as Eternatus VMAX Eternal Zone; lowered by Collapsed Stadium, Giant Stump,
 * Narrow Gym or an opposing Sudowoodo Roadblock / Glimmora ex. When effects disagree the smaller
 * number wins ("If more than one effect changes the number of Benched Pokémon allowed, use the
 * smaller number", Roadblock sm2-66), so a "can't" always beats a "can".
 */
export function benchLimitOfSide(ctx = {}) {
  // Design 094 R5/R14: under the role frame the side's Bench is its Active Spot, which holds one.
  if (ctx.zoneFramed && !reserveLimitLifted) return RESERVE_LIMIT;
  return benchRowLimit(ctx);
}

// Design 094 § Capacity: the corpus audit (`pnpm audit:distorted`, scripts/lib/distorted-twin.mjs)
// compares a swapped board with the same board unswapped, so its reserve holds what the unswapped
// Bench holds. Audit-only: nothing in play or in the server sets it.
let reserveLimitLifted = false;

/**
 * Lifts (true) or restores (false) the role-swap reserve limit: lifted, a swapped side's Benched
 * Pokémon (its Active Spot) may number what its Bench row may. Returns the previous setting.
 * @param {boolean} lifted
 * @returns {boolean}
 */
export function liftReserveLimit(lifted) {
  const previous = reserveLimitLifted;
  reserveLimitLifted = Boolean(lifted);
  return previous;
}

/**
 * The most Pokémon a side's Active zone holds: 1, or under the role frame (design 094 R14) the
 * Bench row's own limit, since its Active Pokémon are the Pokémon on its Bench row.
 */
export function activeLimitOfSide(ctx = {}) {
  return ctx.zoneFramed ? benchRowLimit(ctx) : 1;
}

const RESERVE_LIMIT = 1;

// The physical Bench row's limit: Stadiums and Abilities move it off 5.
function benchRowLimit(ctx) {
  const stadium = stadiumBenchLimitForSide(ctx);
  const raised = Math.max(BASE_BENCH_LIMIT, abilityBenchExpansion(ctx), stadium ?? 0);
  const lowered = Math.min(abilityBenchRestriction(ctx), stadium ?? Infinity);
  return Math.min(raised, lowered);
}

/** benchLimitOfSide for `playerId` in `state`. */
export function benchLimitFor(state, playerId) {
  return state && playerId ? benchLimitOfSide(sideContextFor(state, playerId)) : BASE_BENCH_LIMIT;
}

const BASE_BENCH_LIMIT = 5;

// Area Zero Underdepths (sv7-131): "Each player who has any Tera Pokémon in play can have up to 8
// Pokémon on their Bench." Sky Field raises it for everyone; Collapsed Stadium lowers it.
function stadiumBenchLimitForSide(ctx) {
  const stadium = ctx.stadium?.card || ctx.stadium;
  const limit = stadium ? parseStadiumBenchLimit(stadium) : null;
  if (!limit) return null;
  const text = lower(cardPrintedText(stadium));
  // Parallel City caps only the player it faces, and the engine does not track its facing (I302).
  if (/which way this card faces/.test(text)) return null;
  const needsTera = limit > BASE_BENCH_LIMIT && /tera pok[eé]mon/.test(text);
  if (needsTera && !sideInPlay(ctx).some(isTeraCard)) return null;
  return limit;
}

// Eternatus VMAX Eternal Zone (swsh3-117): "If all of your Pokémon in play are {D} type, you can
// have up to 8 Pokémon on your Bench".
function abilityBenchExpansion(ctx) {
  let limit = BASE_BENCH_LIMIT;
  const mine = dedupe(sideInPlay(ctx));
  for (const holder of mine) {
    const text = cardAbilityText(holder);
    const m = text.match(/you can have up to (\d+) pok[eé]mon on your bench/);
    if (!m || abilityOff(holder, ctx)) continue;
    const typeGate = /if all of your pok[eé]mon in play are \{([a-z])\} type/.exec(text);
    if (typeGate && !mine.every((c) => pokemonHasType(c, typeForSymbol(typeGate[1])))) continue;
    limit = Math.max(limit, Number(m[1]));
  }
  return limit;
}

// Suppressed by a Pokémon (Garbodor, Klefki) or by the Stadium (Path to the Peak on a Rule Box holder).
const abilityOff = (holder, ctx) =>
  isAbilitySuppressed(holder, ctx) || stadiumAbilityBlockedFor(holder, ctx.stadium?.card || ctx.stadium);

/** abilityPutIntoPlayTypeLock for `playerId` in `state`: true when `card` may not enter play there. */
export function pokemonBarredFromPlay(state, playerId, card) {
  return Boolean(state && playerId && abilityPutIntoPlayTypeLock(card, sideContextFor(state, playerId)));
}

const pokemonHasType = (card, type) =>
  Boolean(type) && (card.types || []).some((t) => lower(t) === type);

/**
 * Eternatus VMAX Eternal Zone: "... and you can't put non-{D} Pokémon into play." The reason a
 * Pokémon `card` (played from the hand or evolving) can't come into play on this side, or null.
 */
export function abilityPutIntoPlayTypeLock(card, ctx = {}) {
  if (!isPokemon(card)) return null;
  const mine = dedupe(sideInPlay(ctx));
  for (const holder of mine) {
    const text = cardAbilityText(holder);
    const m = /you can't put non-\{([a-z])\} pok[eé]mon into play/.exec(text);
    if (!m || abilityOff(holder, ctx)) continue;
    const type = typeForSymbol(m[1]);
    // Both clauses hang on "If all of your Pokémon in play are {D} type".
    if (!mine.every((c) => pokemonHasType(c, type))) continue;
    if (!pokemonHasType(card, type)) {
      return `${holder.name}: you can't put non-${type[0].toUpperCase()}${type.slice(1)} Pokémon into play.`;
    }
  }
  return null;
}

/** The lowest Bench cap an opposing Ability puts on this side (Infinity when none does). */
function abilityBenchRestriction(ctx = {}) {
  let limit = Infinity;
  const holderCtx = opponentHolderCtx(ctx);
  for (const holder of dedupe(opponentInPlay(ctx))) {
    const text = cardAbilityText(holder);
    const m = text.match(/your opponent can't have more than (\d+) benched pok[eé]mon/);
    if (!m) continue;
    const activeOnly = /as long as this pok[eé]mon is (?:in the active spot|your active pok[eé]mon)/.test(text);
    if (activeOnly && holderZone(holder, holderCtx) !== 'active') continue;
    if (!isAbilitySuppressed(holder, holderCtx)) limit = Math.min(limit, Number(m[1]));
  }
  return limit;
}

/** abilityHealLocked for a Pokémon in `state`: the owner's side context is built from the state. */
export function healBlockedByAbility(state, card) {
  const owner = findCard(state, card?.instanceId)?.playerId;
  return owner ? abilityHealLocked(card, sideContextFor(state, owner)) : false;
}

const ACTIVE_ENERGY_GUARD =
  /as long as this pok[eé]mon is in play, your opponent[’']s pok[eé]mon and trainer cards can['’]?t discard or move energy attached to your active pok[eé]mon/;

/**
 * Blissey Happiness Protector: true when an unsuppressed Pokémon in play on the side in `ctx` says
 * its opponent's Pokémon (attacks, Abilities) and Trainer cards can't discard or move Energy
 * attached to that side's Active Pokémon. The caller checks the Energy sits on the Active.
 */
export function abilityGuardsActiveEnergy(ctx = {}) {
  return sideInPlay(ctx).some(
    (holder) => ACTIVE_ENERGY_GUARD.test(cardAbilityText(holder)) && !isAbilitySuppressed(holder, ctx)
  );
}

/** Patrat CR: damage counters on any in-play Pokémon can't be moved. */
export function abilityCounterMoveLock(ctx = {}) {
  const cards = dedupe([
    ...inPlayViews(ctx.sideCards),
    ...inPlayViews(ctx.opponentSideCards),
    ...inPlayViews(ctx.inPlayCards),
  ]).filter(isPokemon);
  return cards.some(
    (c) =>
      !isAbilitySuppressed(c, ctx) &&
      /damage counters?[^.]*can'?t be moved/.test(cardAbilityText(c))
  );
}

// --- turn-structure permissions (design 034 slice 6) ---------------------

/** The top card of each of the player's in-play stacks (the card whose Ability is printed). */
function sideTops(cards) {
  return standingIn(cards).filter(isPokemon).map((root) => topPokemonCard(cards, root));
}

/**
 * Toxapex Toxic Spikes (sm1-63): "Whenever your opponent's Active Pokémon retreats, their new
 * Active Pokémon is Poisoned." The conditions the live holders on `ctx.opponentSideCards` give the
 * retreating player's new Active, with the holder's name as `source`.
 */
export function opponentRetreatConditions(ctx = {}) {
  const out = [];
  const holderCtx = { ...ctx, sideCards: ctx.opponentSideCards, opponentSideCards: ctx.sideCards };
  for (const top of sideTops(ctx.opponentSideCards || [])) {
    const match = cardAbilityText(top).match(
      /whenever your opponent's active pok[eé]mon retreats, their new active pok[eé]mon is (asleep|burned|confused|paralyzed|poisoned)/
    );
    if (!match || isAbilitySuppressed(top, holderCtx)) continue;
    out.push({ condition: match[1][0].toUpperCase() + match[1].slice(1), source: top.name });
  }
  return out;
}

const liveText = (card, ctx, re) => (isPokemon(card) && !isAbilitySuppressed(card, ctx) ? cardAbilityText(card).match(re) : null);

/** Komala Comatose (sm2-114): an Energy attached from the hand to this Active Pokémon makes it Asleep. */
export function abilityAttachMakesSelfAsleep(card, ctx = {}) {
  return Boolean(
    liveText(card, ctx, /as long as this pok[eé]mon is your active pok[eé]mon, whenever you attach an energy from your hand to it, it is now asleep/)
  );
}

/**
 * Primarina Harmonics (sm8-67): "Whenever you attach an Energy card from your hand to 1 of your
 * Pokémon, except with an attack, Ability, or Trainer card, attach up to 2 Energy cards to that
 * Pokémon instead of 1." The holder's name when any live holder is on `ctx.sideCards`, else null.
 */
export function abilityDoubleHandAttach(ctx = {}) {
  const holder = sideTops(ctx.sideCards || []).find((top) =>
    liveText(top, ctx, /whenever you attach an energy card from your hand to 1 of your pok[eé]mon, except with an attack, ability, or trainer card, attach up to 2 energy cards to that pok[eé]mon instead of 1/)
  );
  return holder ? holder.name : null;
}

/**
 * Eevee Energy Evolution (sm1-101): "When you attach a basic Energy card from your hand to this
 * Pokémon, you may search your deck for a card that evolves from this Pokémon that is the same type
 * as that Energy card and put it onto this Pokémon."
 */
export function abilityEnergyEvolution(card, ctx = {}) {
  return Boolean(
    liveText(card, ctx, /when you attach a basic energy card from your hand to this pok[eé]mon, you may search your deck for a card that evolves from this pok[eé]mon that is the same type as that energy card and put it onto this pok[eé]mon/)
  );
}

/**
 * Tapu Lele Charmed Charm (sm8-150): "Whenever you attach a Pokémon Tool card that has "Fairy
 * Charm" in its name from your hand to this Pokémon during your turn, you may leave your
 * opponent's Active Pokémon Confused." The named Tool text and the condition, or null.
 */
export function abilityToolAttachCondition(card, ctx = {}) {
  const match = liveText(
    card,
    ctx,
    /whenever you attach a pok[eé]mon tool card that has ["“]([^"”]+)["”] in its name from your hand to this pok[eé]mon during your turn, you may leave your opponent's active pok[eé]mon (asleep|burned|confused|paralyzed|poisoned)/
  );
  return match ? { toolName: match[1], condition: match[2][0].toUpperCase() + match[2].slice(1) } : null;
}

/**
 * Tyranitar-GX Lost Out (sm8-121): "If your opponent's Pokémon is Knocked Out by damage from this
 * Pokémon's attacks, put that Pokémon and all cards attached to it in the Lost Zone instead of the
 * discard pile."
 */
export function abilityLostZoneKnockouts(card, ctx = {}) {
  return Boolean(
    liveText(card, ctx, /if your opponent's pok[eé]mon is knocked out by damage from this pok[eé]mon's attacks, put that pok[eé]mon and all cards attached to it in the lost zone instead of the discard pile/)
  );
}

/**
 * Hisuian Sneasel Tipped Claws ("When this Pokémon attacks, your opponent's Active Pokémon is now
 * Poisoned.") and Fezandipiti Toxic Chain ("Each attack this Pokémon uses also makes your opponent's
 * Active Pokémon Poisoned.") (customhb-836, customhb-997): the Special Conditions the attacker's own
 * Ability adds to every attack it uses, e.g. `['Poisoned']`.
 */
export function abilityAttackStatuses(card, ctx = {}) {
  const match = liveText(
    card,
    ctx,
    /(?:when this pok[eé]mon attacks, |each attack this pok[eé]mon uses also makes )your opponent[’']s active pok[eé]mon (?:is now )?(poisoned|burned|asleep|confused|paralyzed)(?:,? and (poisoned|burned|asleep|confused|paralyzed))?\b/
  );
  const own = match ? [match[1], match[2]].filter(Boolean).map((word) => word[0].toUpperCase() + word.slice(1)) : [];
  return [...own, ...perfectPreparationClauses(card, ctx).statuses];
}

const MORE_ENERGY_CLAUSE =
  /if this pok[eé]mon has more \{([a-z])\} energy attached, its attacks also ([^.]+)\./g;

/**
 * customhb Mega Greninja ex Perfect Preparation: "If this Pokémon has more {D} Energy attached, its
 * attacks also make your opponent's Active Pokémon Poisoned. If this Pokémon has more {W} Energy
 * attached, its attacks also put 1 Energy attached to your opponent's Active Pokémon into the Lost
 * Zone." "More" is read against the other Energy type the Ability names. The attacker's own Ability;
 * `{ statuses: ['Poisoned'], lostZoneEnergy: 1 }` for the clauses that hold now.
 */
export function perfectPreparationClauses(card, ctx = {}) {
  const out = { statuses: [], lostZoneEnergy: 0 };
  if (!isPokemon(card) || isAbilitySuppressed(card, ctx)) return out;
  const text = cardAbilityText(card);
  const named = new Set([...text.matchAll(/\{([a-z])\}/g)].map((m) => lower(TYPE_LETTER[m[1]])).filter(Boolean));
  const count = (type) =>
    attachedEnergy(card, ctx.sideCards || ctx.inPlayCards).filter((e) => {
      const kind = energyTypeOf(e);
      return kind === type || (type === 'darkness' && kind === 'dark') || lower(e.name).includes(type);
    }).length;
  for (const m of text.matchAll(MORE_ENERGY_CLAUSE)) {
    const type = lower(TYPE_LETTER[m[1]]);
    if (!type || [...named].some((other) => other !== type && count(other) >= count(type))) continue;
    const poison = /^make your opponent[’']s active pok[eé]mon (poisoned|burned|asleep|confused|paralyzed)$/.exec(m[2]);
    if (poison) out.statuses.push(poison[1][0].toUpperCase() + poison[1].slice(1));
    const lost = /^put (\d+) energy attached to your opponent[’']s active pok[eé]mon (?:in|into) the lost zone$/.exec(m[2]);
    if (lost) out.lostZoneEnergy += Number(lost[1]);
  }
  return out;
}

/**
 * Hydreigon ex Greedy Eater (WHT 067 / customhb-255): "If your opponent's Basic Pokémon is Knocked Out
 * by [damage from an attack used by] this Pokémon, take 1 more Prize card." Also Overflow ("…of this
 * Pokémon") and Space Virus ("…of Rayquaza & Deoxys LEGEND", the holder itself). The attacker's own
 * Ability; `{ count, ruleBox?, byDamage }` (ruleBox 'basic' when the victim must be Basic), or null.
 */
export function abilityPrizeOnOwnKo(card, ctx = {}) {
  const match = liveText(
    card,
    ctx,
    /if (?:1 of )?your opponent[’']s (basic )?pok[eé]mon is knocked out by (damage from an attack (?:used by|of) (?:this pok[eé]mon|rayquaza & deoxys legend)|damage from this pok[eé]mon[’']s attacks|this pok[eé]mon), take (an?|\d+) more prize cards?/
  );
  if (!match) return null;
  return {
    count: Number(match[3]) || 1,
    ...(match[1] ? { ruleBox: 'basic' } : {}),
    byDamage: match[2] !== 'this pokémon' && match[2] !== 'this pokemon',
  };
}

/**
 * Gengar Catastrophe (hgss4-94, a Poké-Body): "As long as Gengar is your Active Pokémon, if any of
 * your opponent's Pokémon would be Knocked Out, put that Pokémon in the Lost Zone instead of
 * discarding. (Discard all cards attached to that Pokémon.)" The caller passes only Active holders.
 */
export function abilityKnockoutsToLostZone(card, ctx = {}) {
  if (!isPokemon(card)) return false;
  return (
    /as long as [^,.]+ is your active pok[eé]mon, if any of your opponent's pok[eé]mon would be knocked out, put that pok[eé]mon in the lost zone instead of discarding/.test(
      cardAbilityText(card)
    ) && !isAbilitySuppressed(card, ctx)
  );
}

/**
 * Decidueye Ghostly Gambit (customhb-1158): "If this Pokémon is in the Active Spot, all Knocked Out Pokémon and attached
 * cards are put into the Lost Zone." Both players' Knock Outs, attached cards included. The caller passes Active holders.
 */
export function abilityAllKnockoutsToLostZone(card, ctx = {}) {
  if (!isPokemon(card)) return false;
  return (
    /if this pok[eé]mon is in the active spot, all knocked out pok[eé]mon and (?:all )?attached cards are put (?:in|into) the lost zone/.test(
      cardAbilityText(card)
    ) && !isAbilitySuppressed(card, ctx)
  );
}

/**
 * Tyranitar-GX Lost Out (customhb): "If this Pokémon is in the Active Spot, all Trainers played are
 * put into the Lost Zone instead of the discard pile." The caller passes only Active holders; it
 * covers both players' Trainers.
 */
export function abilityTrainersToLostZone(card, ctx = {}) {
  if (!isPokemon(card)) return false;
  return (
    /if this pok[eé]mon is in the active spot, all trainers played are put (?:in|into) the lost zone instead of the discard pile/.test(
      cardAbilityText(card)
    ) && !isAbilitySuppressed(card, ctx)
  );
}

/** Magnezone Dual Brains:"During your turn, you may play 2 Supporter cards." → 2, else 1. */
export function abilitySupporterLimit(ctx = {}) {
  const dualBrains = sideTops(ctx.sideCards).some(
    (top) =>
      !isAbilitySuppressed(top, ctx) &&
      /you may play 2 supporter cards/.test(cardAbilityText(top))
  );
  return dualBrains ? 2 : 1;
}

/**
 * Alcremie Additional Order: "As long as this Pokémon is in the Active Spot, your turn does
 * not end when you use Café Master." True when `trainer` is the named card and the holder
 * meets its position clause.
 */
export function abilityTurnNotEnd(trainer, ctx = {}) {
  const name = lower(trainer?.name).replace(/[\u2018\u2019]/g, "'");
  if (!name) return false;
  const activeIds = new Set(standingIn(ctx.sideActive).map((c) => c.instanceId));
  return standingIn(ctx.sideCards)
    .filter(isPokemon)
    .some((root) => {
      const top = topPokemonCard(ctx.sideCards, root);
      const text = cardAbilityText(top).replace(/[\u2018\u2019]/g, "'");
      // Metagross Extend (sm7-95) reads "when you play Steven's Resolve".
      const named = text.match(/your turn does not end when you (?:use|play) ([^.]+?)\./)?.[1];
      if (!named || named.trim() !== name) return false;
      if (/as long as this pok[eé]mon is (?:in the active spot|your active pok[eé]mon)/.test(text) && !activeIds.has(root.instanceId)) {
        return false;
      }
      return !isAbilitySuppressed(top, ctx);
    });
}

/** The top card of the player's Active Pokémon, from their in-play zone cards. */
function activeTop(ctx) {
  const root = standingIn(ctx.sideActive).find(isPokemon);
  return root ? topPokemonCard(ctx.sideActive, root) : null;
}

/**
 * Malamar Contrary / Shiftry Unlucky Wind: while the holder is its owner's Active Pokémon,
 * "whenever your opponent flips a coin during his or her turn, treat it as tails". `ctx` is
 * the HOLDER's side.
 */
export function abilityForcesOpponentTails(ctx = {}) {
  const top = activeTop(ctx);
  if (!top || isAbilitySuppressed(top, ctx)) return false;
  return /whenever your opponent flips a coin during (?:his or her|their) turn, treat it as tails/.test(
    cardAbilityText(top)
  );
}

/**
 * Spinda Pattern Distraction: "As long as this is your Active Pokémon, whenever your
 * opponent's Basic Pokémon tries to attack, your opponent flips a coin. If tails, that attack
 * does nothing." `ctx` is the DEFENDING side; `attacker` is the attacking Pokémon's top card.
 */
export function abilityAttackFlipGate(attacker, ctx = {}) {
  if (!attacker || (normalizeStage(attacker.stage) || 'Basic') !== 'Basic') return false;
  const top = activeTop(ctx);
  if (!top || isAbilitySuppressed(top, ctx)) return false;
  return /opponent's basic pok[eé]mon tries to attack, your opponent flips a coin\. if tails, that attack does nothing/.test(
    cardAbilityText(top)
  );
}

const COIN_REROLL_TEXT =
  /after you flip any coins for an attack, you may ignore all (?:results|effects) of those coin flips and begin flipping those coins again/;

/**
 * Victini Victory Star / customhb Jirachi ex Serene Grace: "after you flip any coins for an attack,
 * you may ignore all results of those coin flips and begin flipping those coins again." The first
 * live holder on the attacker's side that is not yet spent: Serene Grace also needs "this Pokémon
 * has any {M} Energy attached", and "You can't use more than 1 <name> Ability each turn" is per
 * ability name (`usedNames`, lowercase). Returns `{ name }` (lowercase limit name) or null.
 */
export function coinRerollAbility(ctx = {}, usedNames = []) {
  for (const root of standingIn(ctx.sideCards).filter(isPokemon)) {
    const top = topPokemonCard(ctx.sideCards, root);
    if (isAbilitySuppressed(top, ctx)) continue;
    const text = cardAbilityText(top);
    if (!COIN_REROLL_TEXT.test(text)) continue;
    const energyLetter = text.match(/if this pok[eé]mon has any \{([a-z])\} energy attached/)?.[1];
    if (energyLetter && !hasEnergyOfType(root, ctx.sideCards, TYPE_LETTER[energyLetter])) continue;
    const name =
      text.match(/can't use more than (?:1|one) ([^.]+?) ability each turn/)?.[1] || abilityNamesOf(top)[0] || 'coin re-flip';
    if (!usedNames.includes(name)) return { name };
  }
  return null;
}

/** True when `coinRerollAbility` finds a usable holder. */
export function abilityVictoryStar(ctx = {}) {
  return Boolean(coinRerollAbility(ctx));
}

// --- setup / Prize placement (design 034 slice 6) ------------------------

/**
 * Cinderace / Luxray Explosiveness, Manectric Electric Start: "If this Pokémon is in your hand
 * when you are setting up to play, you may put it face down in the Active Spot" — a non-Basic
 * may be the opening Active. `goingSecond` gates the "If you go second" printing.
 */
export function abilitySetupActive(card, { goingSecond = false } = {}) {
  const t = cardAbilityText(card);
  if (
    !/if this pok[eé]mon is in your hand when you are setting up to play, you may put it face down (?:in the active spot|as your active pok[eé]mon)/.test(
      t
    )
  ) {
    return false;
  }
  return !/if you go second/.test(t) || goingSecond;
}

/**
 * Jirachi Prism Star Wish Upon a Star / Chansey Lucky Bonus: "If you took this Pokémon as a
 * face-down Prize card during your turn and your Bench isn't full, before you put it into your
 * hand, you may put it onto your Bench" — `extraPrize` 'always' ("and take 1 more Prize card")
 * or 'coin' ("flip a coin. If heads, take 1 more Prize card"); null when not printed.
 */
export function abilityPrizeToBench(card) {
  const t = cardAbilityText(card);
  if (!/if you took this pok[eé]mon as a face-down prize card during your turn[^.]*you may put it onto your bench/.test(t)) {
    return null;
  }
  if (/flip a coin\. if heads, take 1 more prize card/.test(t)) return { extraPrize: 'coin' };
  if (/and take 1 more prize card/.test(t)) return { extraPrize: 'always' };
  return { extraPrize: null };
}

/**
 * Barbaracle Lost Block: "Your opponent puts any Prize cards they would take in the Lost Zone
 * instead of into their hand." True when the holder carries that wording and is not suppressed;
 * the caller passes the holder's side context and applies it to the opponent's Prize takes.
 */
export function abilityPrizesToLostZone(card, ctx = {}) {
  if (!isPokemon(card)) return false;
  return (
    /your opponent puts any prize cards they would take in the lost zone instead of into their hand/.test(
      cardAbilityText(card)
    ) && !isAbilitySuppressed(card, ctx)
  );
}

// --- status / evolve / summon / attack permissions -----------------------

const CONDITION_WORD = {
  Asleep: 'asleep',
  Burned: 'burned',
  Confused: 'confused',
  Paralyzed: 'paralyzed',
  Poisoned: 'poisoned',
};

/** True when the card's own Ability refuses `condition` (Garganacl/Hoothoot). */
export function abilityStatusImmune(card, condition) {
  if (!card) return false;
  const t = cardAbilityText(card);
  if (!t) return false;
  if (/(?:can't|cannot|can not) be affected by (?:any )?special conditions?/.test(t)) {
    return true;
  }
  // Flaaffy Protective Fluff: "This Pokémon is immune to all Special Conditions".
  if (/is immune to (?:all )?special conditions/.test(t)) {
    return true;
  }
  // customhb Mega Diancie ex Magic Bounce: "If a Special Condition would affect this Pokémon, …" is the
  // refusal itself (no separate "can't be affected" sentence), so it holds for every condition.
  if (BOUNCE_ANY_CONDITION.test(t)) return true;
  const word = CONDITION_WORD[condition] || lower(condition);
  if (!word) return false;
  return new RegExp(
    `(?:can't|cannot|can not) be (?:affected by (?:any )?)?${word}\\b`
  ).test(t);
}

const BOUNCE_ANY_CONDITION =
  /if an? special conditions? would affect this pok[eé]mon, your opponent's active pok[eé]mon is affected by that special condition instead/;

/** Hatterene / Mega Diancie ex Magic Bounce (customhb): the refused Special Condition goes to the opponent's Active. */
export function abilityBouncesConditions(card) {
  const text = cardAbilityText(card);
  return (
    BOUNCE_ANY_CONDITION.test(text) ||
    /if an effect would make this pok[eé]mon [^.]*?, your opponent's active pok[eé]mon is affected by that special condition instead/.test(
      text
    )
  );
}

/**
 * Xerneas Fairy Aura (customhb): "As long as this Pokémon is in play, your Pokémon that have {Y}
 * Energy attached are immune to Special Conditions." True when a live holder on `pokemon`'s side
 * covers it (`ctx` is that side's context).
 */
export function abilityTeamStatusImmunity(pokemon, ctx = {}) {
  if (!pokemon) return false;
  for (const holder of dedupe(sideInPlay(ctx))) {
    const m = cardAbilityText(holder).match(
      /as long as this pok[eé]mon is in play, your pok[eé]mon that have \{([a-z])\} energy attached are immune to special conditions/
    );
    if (!m || isAbilitySuppressed(holder, ctx)) continue;
    const want = lower(TYPE_LETTER[m[1]]);
    const pairs = energyAlsoCountsOnSide(ctx);
    const has = attachedEnergy(pokemon, ctx.sideCards || []).some((e) => energyCountsAs(e, want, pairs));
    if (has) return true;
  }
  return false;
}

// Basic Energy reads the same with or without "Basic" in its printed name.
const energyIdentity = (card) => lower(card?.name).replace(/^basic /, '').trim();

/**
 * Gliscor Poison Heal: "This Pokémon takes no damage from being Poisoned. During Pokémon Checkup,
 * if this Pokémon is Poisoned, remove 1 damage counter from it." Returns `{ heal }` (damage to
 * remove each Checkup, 0 when the wording only waives the damage), or null when not printed/live.
 */
export function abilityPoisonHeal(card, ctx = {}) {
  if (!card) return null;
  const t = cardAbilityText(card);
  if (!/takes no damage from being poisoned/.test(t)) return null;
  if (isAbilitySuppressed(card, ctx)) return null;
  const heal = t.match(/remove (\d+) damage counters? from it/);
  return { heal: heal ? Number(heal[1]) * 10 : 0 };
}

/**
 * "This Pokémon can evolve during your first turn or the turn you play it"
 * (Scatterbug/Eevee/Luxio/Shelmet/Karrablast) and Spearow 151's "If you go
 * second … during your first turn". True when the turn-1 / just-played gates
 * must be relaxed for this card.
 */
export function abilityEvolvePermission(card, ctx = {}) {
  if (!card) return false;
  const t = cardAbilityText(card);
  if (!t) return false;
  if (isAbilitySuppressed(card, ctx)) return false;
  const firstTurnOrPlayed = /evolve during your first turn or the turn you play/.test(t);
  const firstTurnOnly =
    /evolve during your first turn\b/.test(t) && /if you go second/.test(t);
  if (!firstTurnOrPlayed && !firstTurnOnly) return false;
  if (
    /as long as this pok[eé]mon is in the active spot/.test(t) &&
    ctx.isActive === false
  ) {
    return false;
  }
  if (/if you go second/.test(t) && ctx.turnNumber != null && Number(ctx.turnNumber) !== 2) {
    return false;
  }
  if (
    /if your opponent's active pok[eé]mon is a pok[eé]mon ex/.test(t) &&
    !ctx.opponentActiveIsEx
  ) {
    return false;
  }
  const named = t.match(/if you have ([a-z0-9 .'’-]+?) in play/);
  if (named) {
    const family = named[1].trim();
    if (!sideInPlay(ctx).some((c) => lower(c.name).includes(family))) return false;
  }
  return true;
}

/** Palafin ex: "Put this Pokémon into play only with the effect of …". */
export function abilitySummonRestricted(card) {
  const t = cardAbilityText(card);
  return /put this pok[eé]mon into play only with the effect/.test(t);
}

/** Meloetta ex: "If you go first, this Pokémon can use attacks during your first turn." */
export function abilityFirstTurnAttack(card, ctx = {}) {
  const t = cardAbilityText(card);
  if (!t) return false;
  if (isAbilitySuppressed(card, ctx)) return false;
  if (!/if you go first/.test(t)) return false;
  if (!/use attacks? during your first turn/.test(t)) return false;
  if (ctx.turnNumber != null && Number(ctx.turnNumber) !== 1) return false;
  return true;
}

/** Mega Golurk ex Restricted Activation (customhb): the hand size the holder needs to attack, or 0. */
export function abilityAttackHandMinimum(card, ctx = {}) {
  const m = cardAbilityText(card).match(/this pok[eé]mon can't use attacks unless you have (\d+) or more cards in your hand/);
  if (!m || isAbilitySuppressed(card, ctx)) return 0;
  return Number(m[1]);
}

/**
 * Why `attacker` can't attack because of an Ability, or null. Vileplume Disgusting Pollen
 * (sm3-6), on the other side: "As long as this Pokémon is your Active Pokémon, your opponent's
 * Basic Pokémon can't attack." Regigigas Seal of Antiquity (sm4-84), on itself: "This Pokémon
 * can't attack unless Regirock, Regice, and Registeel are on your Bench." `ctx` is the attacking
 * side's context.
 */
export function abilityAttackLockReason(attacker, ctx = {}) {
  if (!attacker) return null;
  const own = cardAbilityText(attacker);
  const unless = own.match(/this pok[eé]mon can't attack unless (.+?) (?:is|are) on your bench/);
  if (unless && !isAbilitySuppressed(attacker, ctx)) {
    const names = unless[1].split(/,\s*(?:and\s+)?|\s+and\s+/).map((n) => n.trim()).filter(Boolean);
    const benched = sideTops(ctx.sideBench || []).map((c) => lower(c.name));
    const missing = names.filter((n) => !benched.some((b) => b.includes(n)));
    if (missing.length) return `This Pokémon can't attack unless ${names.join(', ')} are on your Bench.`;
  }
  for (const holder of dedupe(opponentInPlay(ctx))) {
    const t = cardAbilityText(holder);
    const basics = /your opponent's basic pok[eé]mon can't attack/.test(t);
    if (!basics || isAbilitySuppressed(holder, opponentHolderCtx(ctx))) continue;
    if (!holderPositionMet(t, holder, ctx)) continue;
    if (isBasicPokemon(attacker)) return `${holder.name}'s Ability stops Basic Pokémon attacking.`;
  }
  return null;
}

/**
 * Lugia ex Pressure (customhb): "As long as this Pokémon is in the Active Spot, your opponent's
 * attacks cost {C} more." `ctx` is the attacking side's context; holders sit on the other side.
 */
export function abilityOpponentAttackCostIncrease(ctx = {}) {
  let total = 0;
  for (const holder of dedupe(opponentInPlay(ctx))) {
    const t = cardAbilityText(holder);
    // Goomy Sticky Membrane (sm6-91): "your opponent's Pokémon's attacks cost {C} more".
    // customhb Aerodactyl GX Primal Winds: "your opponent's Basic Pokémon's attacks cost Colorless more"
    // taxes only a Basic attacker, and "Colorless" in words is one symbol.
    const m = t.match(/your opponent's (?:(basic) )?(?:pok[eé]mon's )?attacks cost ((?:\{c\})+|colorless) more/);
    if (!m || isAbilitySuppressed(holder, opponentHolderCtx(ctx))) continue;
    if (m[1] && !(ctx.attacker && isBasicPokemon(ctx.attacker))) continue;
    if (!holderPositionMet(t, holder, ctx)) continue;
    total += m[2] === 'colorless' ? 1 : (m[2].match(/\{c\}/g) || []).length;
  }
  return total;
}

/**
 * Extra-attack reader (Dipplin TWM Festival Lead / Ω Barrage). Slice 3 ships
 * the read only: the second attack needs the KO → promotion → attack-again
 * turn flow from slice 4's on-KO hooks, so the attack gate is not relaxed.
 */
export function abilityExtraAttack(card) {
  const t = cardAbilityText(card);
  if (!t) return null;
  if (/may attack twice/.test(t)) return { twice: true, stadium: null, onKo: false };
  if (/may use an attack it has twice/.test(t)) {
    const named = t.match(/if ([a-z0-9 .'’-]+) is in play/);
    return {
      twice: true,
      stadium: named ? named[1].trim() : null,
      onKo: /knocks out your opponent's active/.test(t),
    };
  }
  return null;
}

/**
 * Whether the Active may make an additional attack this turn (Dipplin Festival
 * Lead / Ω Barrage). `ctx`: `{ stadium, attacksThisTurn }`. The second attack is
 * free while the printed Stadium condition holds; the reader caps at two attacks
 * per turn. Returns `{ allowed, reason }`.
 */
export function extraAttackAvailable(card, ctx = {}) {
  const read = abilityExtraAttack(card);
  if (!read) return { allowed: false, reason: null };
  const { stadium = null, attacksThisTurn = 0 } = ctx;
  if (attacksThisTurn >= 2) {
    return { allowed: false, reason: 'Already attacked twice this turn.' };
  }
  if (read.stadium) {
    const stadiumName = lower(stadium?.name || stadium?.card?.name || '');
    if (!stadiumName.includes(read.stadium)) {
      return {
        allowed: false,
        reason: `${read.stadium.replace(/\b\w/g, (c) => c.toUpperCase())} is not in play.`,
      };
    }
  }
  return { allowed: true, reason: null };
}
