// attack-window.mjs — pure, DOM-free logic that computes which attacks and
// abilities are currently usable for the active Pokémon. Used by the
// "attack window" UI (rules-bridge.js) and unit-tested in
// rules-extended.test.mjs.

import { canPayAttackCost, expandEnergyEntries } from './attack-engine.mjs';
import { oncePerTurnClause, isGxAttack, isVstarPowerAttack } from './damage-parser.mjs';
import {
  passiveCostDiscount,
  applyCostDiscount,
  parseAttackInheritance,
  requiresActiveSpot,
  cardAbilityText,
  damagedHolderBlockReason,
  powerConditionBlockReason,
} from './ability-executors.mjs';
import { parseStadiumCostModifier, mergeAttacks } from './stadium-effects.mjs';
import { homebrewGameAllowanceBlock } from './card-classify.mjs';

/**
 * Merge prior-evolution attacks when the active has attack-inheritance.
 */
export function mergeInheritedAttacks(card, priorAttacks = []) {
  const base = [...(card?.attacks || [])];
  if (!parseAttackInheritance(card)) return base;
  const seen = new Set(base.map((a) => a.name));
  for (const atk of priorAttacks) {
    if (!atk?.name || seen.has(atk.name)) continue;
    base.push({ ...atk, inherited: true });
    seen.add(atk.name);
  }
  return base;
}

/**
 * Special Conditions that outright prevent attacking. Confused is deliberately
 * NOT a lock: the attack is legal and only risks the coin flip, so blocking it
 * would hide a legal action.
 *
 * @param {object} card
 * @returns {string} the reason to show, or '' when attacking is allowed
 */
export function statusAttackBlock(card) {
  const condition = String(card?.specialCondition || '');
  if (condition === 'Asleep' || card?.asleep === true) {
    return "Asleep — this Pokémon can't attack or retreat.";
  }
  if (condition === 'Paralyzed' || card?.paralyzed === true) {
    return "Paralyzed — this Pokémon can't attack or retreat.";
  }
  return '';
}

/**
 * Build the list of usable attacks for a card.
 *
 * @param {object} card   - the active Pokémon card (must have `.attacks`,
 *                          `.types`, `.name`)
 * @param {object} opts   - {
 *   energyTypes:  [{ type, family }]   attached energy entries
 *   stadiumCostModifier: number        from parseStadiumCostModifier
 *   stadiumCostSymbol:  string|null    from parseStadiumCostSymbol ('Colorless' = "{C} less")
 *   abilityUsed:  boolean              once-per-turn already used?
 *   rulesEnabled: boolean
 *   blockedReason: string              Asleep/Paralyzed text from statusAttackBlock
 *   oncePerGame:  { vstarUsed, gxUsed, gxReuseTypes? } the player's spent once-per-game
 *                 allowances; `gxReuseTypes` (Misty & Lorelei) re-opens GX attacks this turn
 * }
 * @returns {Array<{name, cost, payable, onceUsed, reason}>}
 */
function gxReuseGranted(card, oncePerGame) {
  const granted = oncePerGame?.gxReuseTypes;
  if (!Array.isArray(granted) || granted.length === 0) return false;
  return (card?.types || []).some((t) => granted.includes(String(t).toLowerCase()));
}

// App. 9/19: the server rejects a GX or VSTAR Power attack once that allowance is spent
// (design 049), so the panel greys it with the same reason.
function gameAllowanceReason(card, atk, oncePerGame) {
  if ((isGxAttack(atk) || isVstarPowerAttack(atk)) && !gxReuseGranted(card, oncePerGame)) {
    const shared = homebrewGameAllowanceBlock(card, oncePerGame);
    if (shared) return shared;
  }
  if (isGxAttack(atk) && oncePerGame?.gxUsed && !gxReuseGranted(card, oncePerGame)) {
    return 'Only one GX attack can be used per game.';
  }
  if (isVstarPowerAttack(atk) && oncePerGame?.vstarUsed) return 'VSTAR Power already used this game.';
  return '';
}

export function listAttacks(card, opts = {}) {
  const {
    energyTypes = [],
    stadiumCostModifier = 0,
    stadiumCostSymbol = null,
    abilityUsed = false,
    rulesEnabled = true,
    priorAttacks = [],
    extraAttacks = [],
    blockedReason = '',
    oncePerGame = null,
    // The server's own passive cost-discount reads for this Pokémon (`view.you.costDiscounts`):
    // board-conditional ones (Kartana Beast Boost, Zapdos ex Fighting Instinct) need facts the
    // client does not hold. Absent (legacy mode, tests), the card's text is read on its own.
    passiveDiscounts = null,
  } = opts;

  // `priorAttacks` are merged only when the card's own text grants inheritance
  // (`parseAttackInheritance`); `extraAttacks` (Stadium inheritance / grants)
  // apply unconditionally.
  const attacks = mergeAttacks(mergeInheritedAttacks(card, priorAttacks), extraAttacks);
  let passiveReads = [];
  if (rulesEnabled) {
    passiveReads = Array.isArray(passiveDiscounts)
      ? passiveDiscounts
      : [{ count: passiveCostDiscount(card), symbol: null }];
  }
  const stadiumDiscount = rulesEnabled ? stadiumCostModifier : 0;

  return attacks.map((atk, i) => {
    // A read tagged with an attack name (Metagross V Bullet Punch's free cost) prices only that attack.
    const reads = passiveReads.filter(
      (read) => !read?.attackName || String(read.attackName).toLowerCase() === String(atk.name || '').toLowerCase()
    );
    const passiveDiscount = reads.reduce((sum, read) => sum + (read?.count || 0), 0);
    const discounts = [...reads, { count: stadiumDiscount, symbol: stadiumCostSymbol }];
    const rawCost = atk.cost || [];
    let effectiveCost =
      passiveDiscount + stadiumDiscount > 0 && rawCost.length > 0
        ? applyCostDiscount(rawCost, discounts, (rest) => canPayAttackCost(energyTypes, rest))
        : rawCost;
    // An ability that ignores Energy in the attack cost (Cramorant Lost Provisions): the server
    // applies it after the discounts, and so does the panel.
    if (reads.some((read) => read?.ignore === 'all')) effectiveCost = [];
    else if (reads.some((read) => read?.ignore === 'colorless')) {
      effectiveCost = effectiveCost.filter((symbol) => symbol !== 'Colorless');
    }

    const payable = canPayAttackCost(energyTypes, effectiveCost);
    const gameUsedReason = rulesEnabled ? gameAllowanceReason(card, atk, oncePerGame) : '';
    const onceUsed = (rulesEnabled && oncePerTurnClause(atk.text) && abilityUsed) || !!gameUsedReason;
    const blocked = rulesEnabled && !!blockedReason;

    let reason = '';
    if (blocked) {
      reason = blockedReason;
    } else if (gameUsedReason) {
      reason = gameUsedReason;
    } else if (onceUsed) {
      reason = 'Already used this turn (once per turn).';
    } else if (!payable) {
      const costStr = rawCost.map((s) => symbolLabel(s)).join(' ');
      reason = `Not enough energy (needs: ${costStr}).`;
    }

    return {
      index: i,
      name: atk.name || `Attack ${i + 1}`,
      cost: rawCost,
      effectiveCost,
      damage: atk.damage ?? null,
      payable,
      onceUsed,
      reason,
      usable: payable && !onceUsed && !blocked,
    };
  });
}

/**
 * Build the list of usable abilities for a card.
 *
 * `zone` is what makes this position-aware: an ability printed as a conditional on this Pokémon's
 * position ("if this Pokémon is in the Active Spot") cannot be activated from the Bench. It
 * defaults to 'active' so every caller with no zone to offer keeps today's behavior.
 *
 * Reads the ability through `cardAbilityText` so server-hydrated cards (plural `abilities[]`
 * only) report the same as singular-shape fixtures.
 *
 * `holderDamage` / `holderConditions` are the Pokémon's own damage and Special Conditions (the
 * state on the root of its stack), for the Abilities gated on them (Charmeleon Heat Up, legacy
 * Powers). A caller that has neither leaves them out and those gates stay open.
 *
 * @param {object} card   - the Pokémon card with an `.ability` or `abilities[0]`
 * @param {object} opts   - { abilityUsed, rulesEnabled, zone, holderDamage, holderConditions }
 * @returns {Array<{name, text, usable, reason}>}
 */
export function listAbilities(card, opts = {}) {
  const {
    abilityUsed = false,
    rulesEnabled = true,
    zone = 'active',
    holderDamage = null,
    holderConditions = null,
  } = opts;
  const ability =
    card?.ability ??
    (Array.isArray(card?.abilities) && card.abilities.length > 0
      ? card.abilities[0]
      : null);
  if (!ability) return [];

  const oncePerTurn = /once during your turn/i.test(cardAbilityText(card));
  const used = rulesEnabled && oncePerTurn && abilityUsed;
  const offSpot = rulesEnabled && zone !== 'active' && requiresActiveSpot(card);
  // `used` wins the slot: it is the more specific state, and a card that has already spent a
  // once-per-turn ability reads the same from either spot.
  const holderBlock = rulesEnabled
    ? damagedHolderBlockReason(card, holderDamage) || powerConditionBlockReason(card, holderConditions)
    : '';
  let reason = '';
  if (used) reason = 'Already used this turn (once per turn).';
  else if (offSpot) reason = 'This ability can only be used from the Active Spot.';
  else if (holderBlock) reason = holderBlock;

  return [
    {
      name:
        (typeof ability === 'object' ? ability.name : null) ||
        card.ability?.name ||
        'Ability',
      text: (typeof ability === 'string' ? ability : ability.text) || '',
      oncePerTurn,
      used,
      usable: !used && !offSpot && !holderBlock,
      reason,
    },
  ];
}

/**
 * Combine attacks + abilities into a single action list for the UI.
 *
 * @param {object} card   - the active Pokémon card
 * @param {object} opts   - same as listAttacks/listAbilities
 * @returns {{ attacks: Array, abilities: Array }}
 */
export function listUsableActions(card, opts = {}) {
  return {
    attacks: listAttacks(card, opts),
    abilities: listAbilities(card, opts),
  };
}

const SYMBOL_LABELS = {
  Colorless: '⚪',
  Fire: '🔥',
  Water: '💧',
  Grass: '🌿',
  Lightning: '⚡',
  Psychic: '🔮',
  Fighting: '🥊',
  Metal: '⚙️',
  Dark: '🌑',
  Dragon: '🐉',
};

function symbolLabel(sym) {
  if (typeof sym !== 'string') return '?';
  // A hybrid symbol ("Fire|Water"): either type, written "🔥/💧".
  if (sym.includes('|')) return sym.split('|').map(symbolLabel).join('/');
  return SYMBOL_LABELS[sym] || sym;
}
