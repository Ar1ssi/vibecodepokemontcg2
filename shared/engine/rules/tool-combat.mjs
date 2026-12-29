// Pokémon Tool combat hooks — contextual application of parsed tool text during
// attacks, retreat, KO, and on-damage triggers. Pure + DOM-free where possible;
// execution callbacks are passed in from chat-buttons.js.

import {
  isPokemonToolCard,
  attachedTools,
  cardAbilityText,
  parseDamagePrevention,
  parseDamageReduction,
  parseDamageBonus,
  parseRetreatCostModifier,
  applyRetreatCostModifier,
  parsePrizeModify,
  parseKoPrevention,
  parseThorns,
  mergeDamagePrevention,
} from './ability-executors.mjs';
import {
  isExCard,
  isGxCard,
  isMegaCard,
  isVCard,
  isVmaxCard,
  isVstarCard,
  isTeraCard,
  isRuleBoxPokemon,
} from './card-classify.mjs';
import { stadiumBlocksToolEffects, isEvolutionCard } from './stadium-effects.mjs';
import { isSpecialEnergyCard } from './special-energy-parse.mjs';
import { prizesTakenFor } from '../formats.mjs';
import { SYMBOL_TO_TYPE } from './energy-symbols.mjs';
import { isAttachedToHost } from './energy-attachment.mjs';
import {
  holderView,
  parseToolCondition,
  toolConditionMet,
  toolHpBonusFor,
  toolRetreatDeltaFor,
} from './tool-conditions.mjs';
import { isAttached, isRoot } from '../pokemon-in-play.mjs';
import { hasCondition } from './special-conditions.mjs';

const lower = (v) =>
  String(v ?? '')
    .toLowerCase()
    .replace(/[‘’]/g, "'");

const toolText = (card) => cardAbilityText(card);

export const TYPE_LETTER = SYMBOL_TO_TYPE;

export {
  isExCard,
  isGxCard,
  isMegaCard,
  isVCard,
  isTeraCard,
  isPokemonToolCard,
  attachedTools,
  isEvolutionCard,
};

export function attackerTypes(attacker) {
  return (attacker?.types || []).map((t) => String(t).toLowerCase());
}

export function cardHasAbility(card = {}) {
  if (!card) return false;
  if (card.ability && (card.ability.name || card.ability.text)) return true;
  if (card.abilityName || card.abilityText) return true;
  if (Array.isArray(card.abilities) && card.abilities.length > 0) return true;
  return false;
}

export function isBasicCard(card = {}) {
  if (!card) return false;
  const stage = String(card.stage || '').toLowerCase();
  const subs = (card.subtypes || []).map((s) => String(s).toLowerCase());
  return stage === 'basic' || subs.includes('basic');
}

export function isStage1Card(card = {}) {
  if (!card) return false;
  const stage = String(card.stage || '').toLowerCase();
  const subs = (card.subtypes || []).map((s) => String(s).toLowerCase());
  return (
    stage === 'stage 1' || subs.includes('stage 1') || subs.includes('stage1')
  );
}

export function isStage2Card(card = {}) {
  if (!card) return false;
  const stage = String(card.stage || '').toLowerCase();
  const subs = (card.subtypes || []).map((s) => String(s).toLowerCase());
  return (
    stage === 'stage 2' || subs.includes('stage 2') || subs.includes('stage2')
  );
}

export function attachedCards(pokemon, zoneCards = []) {
  if (!pokemon) return [];
  return (zoneCards || []).filter((c) => isAttachedToHost(c, pokemon));
}

function toolBlocked(blockTools, stadium = null) {
  return Boolean(blockTools || stadiumBlocksToolEffects(stadium));
}

/**
 * Rule-box wording in the attacker clause. Only the "attacks (from|of) your
 * opponent's …" segment counts — a trailing reminder like "(Pokémon V,
 * Pokémon-GX, etc. have Rule Boxes.)" must not gate the effect (Pot Helmet).
 * Within the clause the listed subtypes are any-of: "Pokémon-GX and Pokémon-EX"
 * (Fairy Charm, audit S&M F3) and "Pokémon V or Pokémon-GX" (Pot Helmet) both
 * accept any listed class, while a lone "Pokémon-EX" narrows to EX.
 */
function attackerMatchesPrintedRuleBox(t, attacker) {
  // "attacks from/of your opponent's …", "by your opponent's …" (Keldeo-GX
  // Pure Heart) and "by attacks from …" even without the possessive (Altaria-GX)
  // are the attacker-clause wordings in the corpus.
  const clauses = [
    ...t.matchAll(
      /(?:attacks? (?:from|of)|by(?: an? attack from)?)\s+your opponent'?s ([^.]*)/gi
    ),
    ...t.matchAll(/by attacks? from ([^.]*)/gi),
  ]
    .map((m) => m[1])
    .join(' ');
  if (!clauses) {
    // Legacy fallback for wordings without the attacker clause.
    const mentionsEx = /pok[eé]mon[-\s]?ex\b|pokemon[-\s]?ex\b/i.test(t);
    const mentionsGx = /pok[eé]mon[-\s]?gx\b|pokemon[-\s]?gx\b/i.test(t);
    if (mentionsEx && !mentionsGx && !isExCard(attacker)) return false;
    if (mentionsGx && !mentionsEx && !isGxCard(attacker)) return false;
    return true;
  }
  const tokens = new Set(
    [...clauses.matchAll(/\b(gx|ex|vmax|vstar|v)\b/gi)].map((m) => m[1].toLowerCase())
  );
  // "Rule Box Pokémon" (Choice Helmet, Crustle Mysterious Rock Inn, Bastiodon Primal Fortress): any rule box.
  if (tokens.size === 0) return /\brule box\b/i.test(clauses) ? isRuleBoxPokemon(attacker) : true;
  return [...tokens].some((token) => {
    if (token === 'gx') return isGxCard(attacker);
    if (token === 'ex') return isExCard(attacker);
    if (token === 'v') return isVCard(attacker);
    if (token === 'vmax') return isVmaxCard(attacker);
    if (token === 'vstar') return isVstarCard(attacker);
    return false;
  });
}

export function preventionForCard(card, attacker, ctx = {}) {
  if (!card) return { preventAll: false, reduce: 0, reduceHp: 0 };
  const t = cardAbilityText(card);
  const base = parseDamagePrevention(card);
  if (!base.preventAll && !base.reduce && !base.reduceHp) return base;
  if (!toolConditionMet(parseToolCondition(card), { ...ctx, attacker })) {
    return { preventAll: false, reduce: 0, reduceHp: 0 };
  }

  // The attacker conditions gate every prevention/reduction wording, not just
  // "prevent all damage" (a conditional "damage is reduced by N" must not
  // apply to an unlisted attacker). Legacy printings spell "Pokémon-EX" with a
  // hyphen, so the space-only pattern never matched them.
  if (!attackerMatchesPrintedRuleBox(t, attacker)) {
    return { preventAll: false, reduce: 0, reduceHp: 0 };
  }
  if (/have an ability|has an ability|that have an ability/i.test(t)) {
    if (!cardHasAbility(attacker))
      return { preventAll: false, reduce: 0, reduceHp: 0 };
  }
  // Klefki Wonder Lock (STS 80): "… by attacks from your opponent's Mega Evolution Pokémon."
  if (/mega evolution pok[eé]mon/i.test(t)) {
    if (!isMegaCard(attacker)) return { preventAll: false, reduce: 0, reduceHp: 0 };
  } else if (/evolution pokémon|evolution pokemon/i.test(t)) {
    if (!isEvolutionCard(attacker))
      return { preventAll: false, reduce: 0, reduceHp: 0 };
  }
  if (/basic pokémon|basic pokemon/i.test(t)) {
    if (!isBasicCard(attacker))
      return { preventAll: false, reduce: 0, reduceHp: 0 };
  }
  // customhb Necrozma GX Light's End: "… by attacks from Colorless Pokémon" stops only that type.
  const needs = attackerTypeRequirement(t);
  if (needs.length && !needs.some((need) => attackerTypes(attacker).includes(need))) {
    return { preventAll: false, reduce: 0, reduceHp: 0 };
  }
  return base;
}

const TYPE_WORDS = new Set(Object.values(TYPE_LETTER));

// "by attacks from (your opponent's) {C} / Colorless / Fire or Water Pokémon" → ['colorless'] …
function attackerTypeRequirement(text) {
  const typed = /by attacks from (?:your opponent's )?((?:(?:\{[a-z]\}|[a-z]+)(?:,?\s+(?:or|and)\s+|,\s*|\s+))+?)pok[eé]mon/i.exec(
    String(text || '')
  );
  if (!typed) return [];
  const words = [...typed[1].matchAll(/\{([a-z])\}|([a-z]+)/gi)].map(([, letter, word]) =>
    letter ? TYPE_LETTER[letter.toLowerCase()] : word.toLowerCase()
  );
  // Fairy Charm: "from your opponent's {P} Rule Box Pokémon" — "Rule Box" qualifies, the type still gates.
  const plain = words.filter((word, i) => !(word === 'box' && words[i - 1] === 'rule') && word !== 'rule');
  const types = plain.filter((word) => TYPE_WORDS.has(word));
  // Every word before "Pokémon" must be a type or a joiner, so "from Basic Pokémon" stays untyped.
  return types.length && plain.every((word) => TYPE_WORDS.has(word) || word === 'or' || word === 'and') ? types : [];
}

export function reductionForCard(card, defender, attacker, ctx = {}) {
  if (!card) return 0;
  const t = cardAbilityText(card);
  let red = parseDamageReduction(card).reduce;
  if (!red) {
    // Eviolite (design 075 slice 13, ruling 995): a Tool's "damage ... is reduced
    // by N" is printed in HP and read by the prevention parser. Only Tools — an
    // Ability with the same wording is read once by abilityDamagePrevention.
    const isTool = /tool/i.test(`${card?.type || ''} ${(card?.subtypes || []).join(' ')}`);
    if (isTool) red = parseDamagePrevention(card).reduceHp || 0;
  }
  if (!red) return 0;
  if (!toolConditionMet(parseToolCondition(card), { ...ctx, defender, attacker })) {
    return 0;
  }

  // Attacker requirements: "your opponent's {G}, {R}, {W}, or {L} Pokémon" is any-of (Thick Scale).
  const symList = t.match(/opponent's ((?:\{[a-z]\}(?:,?\s+(?:or|and)\s+|,\s*)?)+)/i);
  if (symList) {
    const needs = [...symList[1].matchAll(/\{([a-z])\}/gi)]
      .map((m) => TYPE_LETTER[m[1].toLowerCase()])
      .filter(Boolean);
    if (needs.length && !needs.some((need) => attackerTypes(attacker).includes(need))) return 0;
  }
  if (/non-\{d\}/i.test(t)) {
    if (attackerTypes(attacker).includes('darkness')) return 0;
  }
  if (/have an ability|has an ability/i.test(t) && !cardHasAbility(attacker)) {
    return 0;
  }
  // The clause-scoped rule-box check owns V/GX/EX (a whole-text "Pokémon V"
  // scan made Pot Helmet's "V or Pokémon-GX" fail on GX attackers).
  if (!attackerMatchesPrintedRuleBox(t, attacker)) {
    return 0;
  }
  // Defender requirements (e.g. "The Fighting Pokémon this card is attached to takes 30 less damage")
  if (/the fighting pokémon|the \{f\} pokémon/i.test(t)) {
    if (!attackerTypes(defender).includes('fighting')) return 0;
  }
  if (/the metal pokémon|the \{m\} pokémon/i.test(t)) {
    if (!attackerTypes(defender).includes('metal')) return 0;
  }
  if (/the grass pokémon|the \{g\} pokémon/i.test(t)) {
    if (!attackerTypes(defender).includes('grass')) return 0;
  }
  if (/the stage 1 pokémon|the stage 1 pokemon/i.test(t)) {
    if (!isStage1Card(defender)) return 0;
  }
  if (/the stage 2 pokémon|the stage 2 pokemon/i.test(t)) {
    if (!isStage2Card(defender)) return 0;
  }

  return red;
}

function bonusForTool(
  tool,
  {
    defender,
    defenderIsActive = true,
    attacker,
    defenderPoisoned = false,
    attackerTrailingPrizes = false,
    ctx = null,
  }
) {
  const t = cardAbilityText(tool);
  const parsedBonus = parseDamageBonus(tool);
  let bonus = parsedBonus.bonus;
  if (!bonus) return 0;
  if (ctx && !toolConditionMet(parseToolCondition(tool), ctx)) return 0;
  if (/active (?:\{[a-z]\}\s*)?pok[eé]mon/i.test(t) && !defenderIsActive) {
    return 0;
  }
  if (/active pokémon ex|active pokemon ex/i.test(t) && !isExCard(defender))
    return 0;
  if (/active pokémon v\b|active pokemon v\b/i.test(t) && !isVCard(defender))
    return 0;
  // Maximum Belt / Brave Bangle / Light Ball: "… more damage to your opponent's Active Rule Box Pokémon".
  if (/active rule box pok[eé]mon/i.test(t) && !(defenderIsActive && isRuleBoxPokemon(defender))) return 0;
  if (
    /more prize cards remaining than your opponent/i.test(t) &&
    !attackerTrailingPrizes
  )
    return 0;
  if (
    /doesn'?t have a rule box|do not have a rule box/i.test(t) &&
    isRuleBoxPokemon(attacker)
  )
    return 0;
  // Game state stores Poison as `poisoned: true` (special-conditions.mjs), not a `conditions` list.
  const attackerPoisoned = hasCondition(attacker, 'Poisoned') || (attacker?.conditions || []).includes('Poisoned');
  // Binding Mochi: "Attacks used by the Poisoned Pokémon this card is attached to" — the holder.
  const holderMustBePoisoned =
    /this pokémon is poisoned|pokémon this card is attached to is poisoned|poisoned pok[eé]mon this card is attached to/i.test(t);
  if (holderMustBePoisoned && !attackerPoisoned) return 0;
  if (
    /poisoned pokémon|poisoned pokemon/i.test(t) &&
    !holderMustBePoisoned &&
    !defenderPoisoned
  ) {
    return 0;
  }
  // Hop's Choice Band: "Attacks used by the Hop's Pokémon this card is
  // attached to" — the name check belongs on the holder, not the defender (A3).
  if (
    /hop's pokémon|hop's pokemon/i.test(t) &&
    !/hop's/i.test(lower(attacker?.name))
  )
    return 0;
  if (/pikachu ex/i.test(t) && !/pikachu ex/i.test(lower(attacker?.name)))
    return 0;
  if (/tera pokémon|tera pokemon/i.test(t) && !isTeraCard(attacker)) return 0;
  // "…for each Prize card you have taken" (Beastite): × taken Prizes, from the
  // attacker's remaining Prizes; unknown remaining fails to 0 (audit S&M F5).
  if (parsedBonus.perPrizeTaken) {
    // A returned Prize (Injection-GX) still counts as taken (ruling 1522).
    const taken = Number.isFinite(ctx?.flags?.prizesTaken)
      ? ctx.flags.prizesTaken
      : Number.isFinite(ctx?.flags?.prizesRemaining)
        ? prizesTakenFor(ctx.flags.prizesRemaining, ctx?.flags?.deckFormat)
        : 0;
    bonus *= taken;
  }
  return bonus;
}

// ── Tool triggers that never fired (design 075 slice 13) ──────────────────

/**
 * "Between turns" Tool effects, run at Pokémon Checkup: Lum Berry cures all Special
 * Conditions then discards (compendium 738); Sitrus Berry heals 30 once the holder has
 * 3+ damage counters, then discards (1170).
 * @returns {Array<{kind:'cureAll'|'heal', amount?:number, minCounters?:number, tool:object}>}
 */
export function toolBetweenTurnsEffects(holder, zoneCards) {
  const out = [];
  for (const tool of attachedTools(holder, zoneCards)) {
    const t = lower(toolText(tool));
    if (/recovers? from all (?:of them|special conditions)/.test(t) && /discard this card/.test(t)) {
      out.push({ kind: 'cureAll', tool });
      continue;
    }
    const m = /has (?:3|three) or more damage counters on it, heal (\d+) damage from it and discard this card/.exec(t);
    if (m) out.push({ kind: 'heal', amount: parseInt(m[1], 10) || 0, minCounters: 3, tool });
  }
  return out;
}

/** Defender-side prevention from Pokémon + attached Tools. */
export function combinedToolDamagePrevention(
  defender,
  zoneCards,
  attacker,
  { blockTools = false, stadium = null, flags = {}, abilities = true } = {}
) {
  const ctx = {
    holder: holderView(defender, zoneCards),
    attacker,
    defender,
    zoneCards,
    flags,
  };
  let out = abilities
    ? preventionForCard(defender, attacker, ctx)
    : { preventAll: false, reduce: 0, reduceHp: 0 };
  if (toolBlocked(blockTools, stadium)) return out;
  for (const tool of attachedTools(defender, zoneCards)) {
    out = mergeDamagePrevention(out, preventionForCard(tool, attacker, ctx));
  }
  return out;
}

/** Apply typed/tool damage reduction after prevention. */
export function applyToolDamageReduction(
  incoming,
  defender,
  zoneCards,
  attacker,
  { blockTools = false, stadium = null, inPlayCards = [], flags = {}, abilities = true } = {}
) {
  let total = incoming;
  if (total <= 0) return 0;
  const ctx = {
    holder: holderView(defender, zoneCards),
    attacker,
    defender,
    zoneCards,
    flags,
  };

  if (abilities) {
    // 1. Defender's own ability reduction
    const selfRed = reductionForCard(defender, defender, attacker, ctx);
    if (selfRed > 0) total = Math.max(0, total - selfRed);

    // 2. Team-wide bench/in-play passive ability reductions (e.g. Radiant Gardevoir)
    for (const card of inPlayCards) {
      if (card === defender || isAttached(card)) continue;
      const t = cardAbilityText(card);
      if (/your pokémon take|your pokemon take/i.test(t)) {
        const red = reductionForCard(card, defender, attacker, {
          ...ctx,
          holder: card,
        });
        if (red > 0) total = Math.max(0, total - red);
      }
    }
  }

  // 3. Attached tools reduction
  if (!toolBlocked(blockTools, stadium)) {
    for (const tool of attachedTools(defender, zoneCards)) {
      const red = reductionForCard(tool, defender, attacker, ctx);
      if (red > 0) total = Math.max(0, total - red);
    }
  }

  return total;
}

// Head Ringer / Jamming Net (PHF 97/98): a penalty on the holder's own attacks. Read wherever the
// Tool sits, so a Tool moved by Trickster taxes its new holder.
const TOOL_ATTACK_COST_MORE = /the attacks of the pok[eé]mon this card is attached to cost ((?:\{[a-z]\})+) more/;
const TOOL_ATTACK_DO_LESS =
  /the attacks of the pok[eé]mon this card is attached to do (\d+) less damage to (?:all )?defending pok[eé]mon(?: \(before applying weakness and resistance\))?/;

/**
 * The attack markers (attack-markers.mjs shapes) of the Tools attached to `root`: an
 * `attackCostIncrease` and/or an `outgoingReduce` before Weakness and Resistance.
 * The caller decides Tool negation (Jamming Tower).
 */
export function attachedToolMarkers(zoneCards, root) {
  if (!root) return [];
  return attachedTools(root, zoneCards || []).flatMap((tool) => {
    const t = cardAbilityText(tool);
    const source = tool.name || '';
    const markers = [];
    const cost = t.match(TOOL_ATTACK_COST_MORE);
    if (cost) markers.push({ kind: 'attackCostIncrease', count: (cost[1].match(/\{[a-z]\}/g) || []).length, source });
    const less = t.match(TOOL_ATTACK_DO_LESS);
    if (less) markers.push({ kind: 'outgoingReduce', amount: Number(less[1]), afterWR: false, source });
    // Weakness Policy (sm3-126) "… has no Weakness"; Metal Frying Pan (sm6-112) only for a {M} holder.
    const noWeakness = t.match(/the (?:\{([a-z])\} )?pok[eé]mon this card is attached to [^.]*?has no weakness/);
    if (noWeakness && (!noWeakness[1] || attackerTypes(holderView(root, zoneCards)).includes(TYPE_LETTER[noWeakness[1]]))) {
      markers.push({ kind: 'noWeakness', source });
    }
    return markers;
  });
}

/** Attacker-side damage bonus from attached Tools. */
export function combinedToolAttackBonus(
  attacker,
  zoneCards,
  defender,
  {
    blockTools = false,
    defenderIsActive = true,
    defenderPoisoned = false,
    attackerTrailingPrizes = false,
    attackerPrizesRemaining,
    attackerPrizesTaken,
    attackerDeckFormat,
    stadium = null,
  } = {}
) {
  let bonus = 0;
  if (toolBlocked(blockTools, stadium)) return bonus;
  const ctx = {
    holder: holderView(attacker, zoneCards),
    attacker,
    defender,
    zoneCards,
    flags: {
      defenderIsActive,
      defenderPoisoned,
      trailingPrizes: attackerTrailingPrizes,
      prizesRemaining: attackerPrizesRemaining,
      prizesTaken: attackerPrizesTaken,
      deckFormat: attackerDeckFormat,
    },
  };
  for (const tool of attachedTools(attacker, zoneCards)) {
    bonus += bonusForTool(tool, {
      defender,
      defenderIsActive,
      attacker,
      defenderPoisoned,
      attackerTrailingPrizes,
      ctx,
    });
  }
  return bonus;
}

/** HP bonus from attached Tools (stadium bonus applied separately). */
export function combinedToolHpBonus(
  pokemon,
  zoneCards,
  { blockTools = false, stadium = null } = {}
) {
  let bonus = 0;
  if (toolBlocked(blockTools, stadium)) return bonus;
  const holder = holderView(pokemon, zoneCards);
  for (const tool of attachedTools(pokemon, zoneCards)) {
    bonus += toolHpBonusFor(tool, { holder, zoneCards });
  }
  return bonus;
}

// Iron Burden: "The Pokémon this card is attached to can't be switched out by an Ability or a
// Trainer card." Attacks and retreating are not Abilities or Trainer cards, so they stay free.
const SWITCH_OUT_LOCK = /can't be switched out by an ability or a trainer card/;

/** Whether an attached Tool stops Abilities and Trainer cards from switching `holder` out. */
export function holderSwitchOutLocked(holder, zoneCards, { blockTools = false, stadium = null } = {}) {
  if (toolBlocked(blockTools, stadium)) return false;
  return attachedTools(holder, zoneCards).some((tool) => SWITCH_OUT_LOCK.test(lower(cardAbilityText(tool))));
}

/** Retreat cost delta from Pokémon + attached Tools. */
export function combinedToolRetreatCost(
  baseRetreat,
  pokemon,
  zoneCards,
  {
    blockTools = false,
    stadium = null,
    benchCards = null,
    sideCards = null,
    opponentSideCards = null,
    turnNumber = null,
    isActive = true,
  } = {}
) {
  let cost = baseRetreat || 0;
  const holder = holderView(pokemon, zoneCards);
  const mod = parseRetreatCostModifier(holder, {
    zoneCards,
    stadium,
    benchCards,
    sideCards,
    opponentSideCards,
    // Wimpod Wimp Out (sm3-16): "During your first turn, this Pokémon has no Retreat Cost."
    turnNumber,
    // "As long as this Pokémon is in the Active Spot" (Magnemite Sparkling Induction).
    isActive,
  });
  cost = applyRetreatCostModifier(cost, mod?.delta || 0);
  if (toolBlocked(blockTools, stadium)) return cost;
  for (const tool of attachedTools(pokemon, zoneCards)) {
    cost = applyRetreatCostModifier(
      cost,
      toolRetreatDeltaFor(tool, { holder, zoneCards })
    );
    const t = cardAbilityText(tool);
    if (/remaining hp is 30 or less/i.test(t)) {
      const dmg =
        typeof pokemon?.damage === 'number'
          ? pokemon.damage
          : (parseInt(pokemon?.image?.damageCounter?.textContent || '0', 10) ||
              0) * 10;
      const hp = holder?.hp || 0;
      if (hp > 0 && hp - dmg <= 30) cost = 0;
    }
  }
  return cost;
}

/**
 * Silvally-GX Memories (sm4-94 Fighting Memory, sm5-121 Electric Memory, …): "The Silvally-GX this
 * card is attached to is a {F} Pokémon." The type word the holder becomes (lowercase), or null.
 */
export function toolTypeOverride(holder, zoneCards, { blockTools = false, stadium = null } = {}) {
  if (!holder || toolBlocked(blockTools, stadium)) return null;
  const squash = (v) => lower(v).replace(/[^a-z0-9]/g, '');
  for (const tool of attachedTools(holder, zoneCards)) {
    const match = cardAbilityText(tool).match(/(?:^|\.\s)the ([^.]+?) this card is attached to is an? \{([a-z])\} pok[eé]mon\.?(?:$|\s)/);
    if (!match || squash(match[1]) !== squash(holder.name)) continue;
    const type = TYPE_LETTER[match[2]];
    if (type) return type;
  }
  return null;
}

/**
 * Escape Board (sm5-122): "… and it can retreat even if it's Asleep or Paralyzed." The conditions
 * an attached, live Tool lets `pokemon` retreat through (lowercase), or an empty list.
 */
export function toolRetreatIgnoresConditions(pokemon, zoneCards, { blockTools = false, stadium = null } = {}) {
  if (toolBlocked(blockTools, stadium)) return [];
  for (const tool of attachedTools(pokemon, zoneCards)) {
    const match = cardAbilityText(tool)
      .replace(/[\u2018\u2019]/g, "'")
      .match(/can retreat even if it's (asleep|paralyzed)(?: or (asleep|paralyzed))?/);
    if (match) return [match[1], match[2]].filter(Boolean);
  }
  return [];
}

/**
 * Dashing Pouch (sm4-92): "If the Pokémon this card is attached to discards Energy for its Retreat
 * Cost, put that Energy into your hand instead of the discard pile."
 */
export function toolRetreatEnergyToHand(pokemon, zoneCards, { blockTools = false, stadium = null } = {}) {
  if (toolBlocked(blockTools, stadium)) return false;
  return attachedTools(pokemon, zoneCards).some((tool) =>
    /discards energy for its retreat cost, put that energy into your hand instead of the discard pile/.test(cardAbilityText(tool))
  );
}

/**
 * Design 075 slice 19: the Pokémon's own text or a Tool says it "has no Retreat Cost" (Field
 * Runner with a Stadium in play, Rescue Board at 30 HP or less). That is a set cost: no
 * later increase — a Stadium, Gravity Gemstone, a marker — raises it (compendium 122, 1971).
 */
export function hasNoRetreatCost(
  pokemon,
  zoneCards,
  { blockTools = false, stadium = null, benchCards = null, sideCards = null, opponentSideCards = null } = {}
) {
  const holder = holderView(pokemon, zoneCards);
  const own = parseRetreatCostModifier(holder, { zoneCards, stadium, benchCards, sideCards, opponentSideCards });
  if (own?.delta === -Infinity) return true;
  if (toolBlocked(blockTools, stadium)) return false;
  return attachedTools(pokemon, zoneCards).some((tool) => {
    if (toolRetreatDeltaFor(tool, { holder, zoneCards }) === -Infinity) return true;
    if (!/remaining hp is 30 or less/i.test(cardAbilityText(tool))) return false;
    const hp = holder?.hp || 0;
    return hp > 0 && hp - (pokemon?.damage || 0) <= 30;
  });
}

/**
 * If a Tool or Ability prevents this KO, return adjusted total damage.
 * Supports both counter units (legacy tests) and HP units (inHp: true).
 */
export function evaluateToolKoPrevention(
  defender,
  zoneCards,
  {
    currentDamage = 0,
    incomingDamage = 0,
    baseHp = 0,
    blockTools = false,
    stadium = null,
    inHp = false,
    // Focus Band flips a coin; called only for a coin-flip candidate.
    flipCoin = null,
    // Togepi Egg Shell reads whether the defender is its player's only Pokémon in play.
    onlyPokemonInPlay = false,
  } = {}
) {
  const isBlocked = toolBlocked(blockTools, stadium);
  const totalAfter = currentDamage + incomingDamage;

  if (!defender) {
    return {
      prevented: false,
      totalDamage: inHp ? totalAfter : Math.ceil(totalAfter / 10),
      damageHp: totalAfter,
    };
  }

  const candidates = [];
  // A survive effect prints the HP the Pokémon is left with ("its remaining HP becomes 10").
  // The Ability is the evolved top card's (Ribombee on Cutiefly), not the root's.
  const holder = holderView(defender, zoneCards);
  const selfKo = parseKoPrevention(holder);
  if (selfKo.surviveHp != null) {
    candidates.push({ source: holder, ko: selfKo, isTool: false });
  }

  if (!isBlocked) {
    for (const tool of attachedTools(defender, zoneCards)) {
      const ko = parseKoPrevention(tool);
      if (ko.surviveHp != null) {
        candidates.push({ source: tool, ko, isTool: true });
      }
    }
  }

  const hpThreshold = inHp ? baseHp || 0 : Math.ceil((baseHp || 0) / 10);
  const dmgCurrent = currentDamage;
  const dmgTotal = totalAfter;

  // A tails flip still happened, so it is reported even when nothing prevented the KO.
  let lastCoinFace = null;
  for (const { source, ko, isTool } of candidates) {
    if (ko.fullHpOnly && dmgCurrent > 0) continue;
    if (ko.onlyPokemonInPlay && !onlyPokemonInPlay) continue;
    if (dmgTotal < hpThreshold) continue;
    let coinFace = null;
    if (ko.coinFlip) {
      coinFace = typeof flipCoin === 'function' ? flipCoin() : null;
      if (coinFace) lastCoinFace = coinFace;
      if (coinFace !== 'heads') continue;
    }

    const { surviveHp } = ko;
    const hp = baseHp || 0;
    const maxDamageHp = Math.max(0, hp - surviveHp);
    const maxDamageCounters = Math.max(
      0,
      Math.ceil(hp / 10) - Math.ceil(surviveHp / 10)
    );
    const discardOnUse = /discard this card|then, discard [a-z]/i.test(cardAbilityText(source));

    return {
      prevented: true,
      totalDamage: inHp ? maxDamageHp : maxDamageCounters,
      damageHp: maxDamageHp,
      tool: source.name,
      toolCard: isTool ? source : null,
      surviveHp,
      discardOnUse,
      coinFace,
    };
  }

  return {
    prevented: false,
    totalDamage: inHp ? totalAfter : Math.ceil(totalAfter / 10),
    damageHp: totalAfter,
    ...(lastCoinFace && { coinFace: lastCoinFace }),
  };
}

/** Adjust prize count when defender is KO'd (e.g. Lillie's Pearl, Legacy Energy). */
export function toolPrizeCountAdjust(
  defender,
  zoneCards,
  baseCount,
  {
    blockTools = false,
    stadium = null,
    skipSpecialEnergy = false,
    holder = null,
    flags = {},
    koByOpponentAttack = true,
  } = {}
) {
  let count = baseCount;
  if (!defender) return count;
  const toolsBlocked = toolBlocked(blockTools, stadium);
  const ctx = {
    holder: holder || holderView(defender, zoneCards),
    defender,
    zoneCards,
    flags,
  };
  for (const card of attachedCards(defender, zoneCards)) {
    if (isPokemonToolCard(card) && toolsBlocked) continue;
    // Legacy Energy's once-per-game reduction can be spent; when it is, its
    // (generic) prize-modify text must be ignored.
    if (skipSpecialEnergy && isSpecialEnergyCard(card)) continue;
    if (!toolConditionMet(parseToolCondition(card), ctx)) continue;
    // Attacker-side clauses (Beast Bringer) change the holder owner's own Knock Outs.
    const { delta, side, requiresOpponentAttackKo } = parsePrizeModify(card);
    if (side !== 'victim') continue;
    if (requiresOpponentAttackKo && !koByOpponentAttack) continue;
    count = Math.max(0, count + delta);
  }
  return count;
}

/**
 * Parse reactive tool effects when the host is damaged by an attack or Knocked Out.
 * `phase` is the governing trigger (I139, I140): 'damage' for "is damaged by an
 * attack (even if … Knocked Out)", which resolves on every damaging hit; 'ko' for
 * "is Knocked Out by damage", which resolves only on the Knock Out.
 */
export function parseToolOnDamageEffect(tool) {
  const t = cardAbilityText(tool);
  if (
    !/damaged by an? (?:opponent'?s? )?attack/.test(t) &&
    !t.includes('knocked out by damage') &&
    !/damage from an attack from your opponent/.test(t)
  ) {
    return null;
  }
  const out = {
    phase: t.includes('knocked out by damage') ? 'ko' : 'damage',
    draw: 0,
    drawUntil: 0,
    damageAttacker: 0,
    searchDeckOnKo: 0,
    moveDamage: 0,
    discardTool: false,
    // Poison Barb: "is your Active Pokémon and is damaged by an opponent's attack".
    requiresActive: /active spot|is your active pok[eé]mon and is damaged/.test(t),
    // "the Pokémon this card is attached to is Knocked Out" vs "your Active Pokémon
    // is Knocked Out" (Exp. Share / Wishful Baton sit on a Benched Pokémon).
    trigger: /your active pok[eé]mon is knocked out/.test(t) ? 'activeKo' : 'selfKo',
    moveEnergyOnKo: null,
    discardPrizes: false,
    statusAttacker: null,
    millOpponent: null,
    returnSelfToHand: false,
    // Spell Tag: "put 4 damage counters on your opponent's Pokémon in any way you like".
    countersOnOpponent: 0,
  };
  const dm = t.match(/draw (\d+) cards?/);
  if (dm) out.draw = parseInt(dm[1], 10) || 2;
  const drawUntil = t.match(/draw cards until you have (\d+) cards?/);
  if (drawUntil) out.drawUntil = parseInt(drawUntil[1], 10) || 7;
  const atk = t.match(/(?:put|place) (\d+) damage counters on the attacking pokémon/);
  if (atk) {
    out.damageAttacker = parseInt(atk[1], 10) || 0;
    out.discardTool = /discard this card/.test(t);
  }
  const mv = t.match(/move (\d+) damage counters?/);
  if (mv) out.moveDamage = parseInt(mv[1], 10) || 1;
  const search = t.match(/search your deck for (?:up to (\d+) cards?|a card)/);
  if (search && t.includes('knocked out'))
    out.searchDeckOnKo = search[1] ? parseInt(search[1], 10) : 1;

  // Move/return Energy on Knock Out (Exp. Share, Wishful Baton, Heavy Baton,
  // Energy Pouch, Time Shard, Handheld Fan, Rugged Helmet).
  if (/energy/.test(t) && /(move|put|return)/.test(t)) {
    const countM = t.match(/(?:move|return) (?:up to )?(\d+)/);
    const all = /put all basic energy/.test(t);
    const from =
      /(?:from|attached to) the attacking pokémon/.test(t) ? 'attacker' : 'victim';
    let to = null;
    if (/into your opponent'?s? hand/.test(t)) to = 'opponentHand';
    else if (/to 1 of your opponent'?s? benched pokémon/.test(t)) to = 'opponentBench';
    else if (/to 1 of your benched pokémon|to your benched pokémon/.test(t)) to = 'bench';
    else if (/to the pokémon this card is attached to/.test(t)) to = 'holder';
    else if (/into your hand|to your hand/.test(t)) to = 'hand';
    if (to) {
      out.moveEnergyOnKo = {
        count: all ? 'all' : countM ? parseInt(countM[1], 10) : 1,
        from,
        to,
        basicOnly: /basic energy/.test(t),
      };
    }
  }
  if (/discards any prize cards? they would take/.test(t)) out.discardPrizes = true;
  const attackerStatus = t.match(/attacking pok[eé]mon is now (asleep|poisoned|burned|confused|paralyzed)/)?.[1];
  if (attackerStatus) out.statusAttacker = attackerStatus[0].toUpperCase() + attackerStatus.slice(1);
  if (/discard the top (\d+) cards? of your opponent'?s? deck/.test(t)) {
    const m = t.match(/discard the top (\d+) cards?/);
    out.millOpponent = { deck: parseInt(m[1], 10) || 1, handRandom: 0 };
  }
  if (/discard a random card from your opponent'?s? hand/.test(t)) {
    out.millOpponent = { deck: 0, handRandom: 1 };
  }
  if (/put that pokémon into your hand/.test(t)) out.returnSelfToHand = true;
  const spread = t.match(/put (\d+) damage counters on your opponent'?s pok[eé]mon in any way you like/);
  if (spread) out.countersOnOpponent = parseInt(spread[1], 10) || 0;

  const th = parseThorns(tool);
  if (th.count && !out.damageAttacker) out.damageAttacker = th.count;
  if (hasToolOnDamageEffect(out)) return out;
  return null;
}

function hasToolOnDamageEffect(out) {
  return Boolean(
    out.draw ||
      out.drawUntil ||
      out.damageAttacker ||
      out.searchDeckOnKo ||
      out.moveDamage ||
      out.moveEnergyOnKo ||
      out.discardPrizes ||
      out.statusAttacker ||
      out.millOpponent ||
      out.returnSelfToHand ||
      out.countersOnOpponent
  );
}

// Whether an effect only resolves when the holder is Knocked Out (the on-KO hook
// applies these; the on-damage consumer applies the 'damage' phase).
function isOnKoEffect(parsed) {
  return parsed.phase === 'ko';
}

/**
 * On-Knock-Out tool effects for the victim's side: Tools attached to the Knocked Out
 * Pokémon, plus Tools on the player's other Pokémon whose trigger is "your Active
 * Pokémon is Knocked Out" (Exp. Share / Wishful Baton sit on a Benched Pokémon).
 */
export function attachedToolOnKoEffects(
  victimPlayer,
  victim,
  { blockTools = false, stadium = null, isActive = true, attacker = null } = {}
) {
  if (!victimPlayer || !victim || toolBlocked(blockTools, stadium)) return [];
  const zone = [
    ...(victimPlayer.zones?.active || []),
    ...(victimPlayer.zones?.bench || []),
  ];
  const effects = [];
  for (const holder of zone.filter(isRoot)) {
    const isVictim = holder.instanceId === victim.instanceId;
    for (const tool of attachedTools(holder, zone)) {
      const parsed = parseToolOnDamageEffect(tool);
      if (!parsed || !isOnKoEffect(parsed)) continue;
      if (parsed.requiresActive && !isActive) continue;
      if (parsed.trigger === 'selfKo' && !isVictim) continue;
      if (parsed.trigger === 'activeKo' && !isActive) continue;
      if (!reactiveToolConditionMet(tool, holder, zone, attacker)) continue;
      effects.push({ tool, holder, isVictim, ...parsed });
    }
  }
  return effects;
}

// The Tool's printed holder/attacker condition (I151): Punk Helmet {D}, Box of Disaster full-HP V,
// Heavy Baton Retreat 4, Farewell Bell VMAX, Adversity Policy Weakness.
function reactiveToolConditionMet(tool, holder, zoneCards, attacker, damage) {
  const zone = zoneCards || [];
  const ctx = { holder: holderView(holder, zone), attacker, zoneCards: zone, damage };
  const cond = parseToolCondition(tool);
  if (!attacker && cond && (cond.attackerTypes || cond.attackerSubtypes || cond.holderWeakToAttacker)) return true;
  return toolConditionMet(cond, ctx);
}

/** Reactive Tools on `defender` for one trigger phase ('damage' by default, or 'ko'). */
export function attachedToolOnDamageEffects(
  defender,
  zoneCards,
  { blockTools = false, stadium = null, isActive = true, phase = 'damage', attacker = null, damage = 0 } = {}
) {
  if (toolBlocked(blockTools, stadium) || !defender) return [];
  const effects = [];
  for (const tool of attachedTools(defender, zoneCards)) {
    const parsed = parseToolOnDamageEffect(tool);
    if (!parsed || parsed.phase !== phase) continue;
    if (parsed.requiresActive && !isActive) continue;
    if (!reactiveToolConditionMet(tool, defender, zoneCards, attacker, damage)) continue;
    effects.push({ tool, ...parsed });
  }
  return effects;
}
