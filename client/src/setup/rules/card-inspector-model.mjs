/**
 * @file Card inspector model (design 013) — pure, DOM-free.
 *
 * Turns a board card plus the current game context into the descriptor the inspector
 * renderer draws: live HP, resolved attack damage, payability, weakness/resistance/retreat,
 * and where the rendered pieces sit over the printed card.
 *
 * Nothing here touches the DOM, so every decision is unit-testable. The renderer in
 * `card-inspector.mjs` only applies the result.
 *
 * Two rules this module owns:
 *
 * 1. Payability is never re-derived. It comes from `listAttacks()`, the same primitive the
 *    engine enforces, so the panel cannot advertise an attack the game would reject.
 * 2. Damage is the RESOLVED number, not the printed label. "30+" with two damage counters
 *    on this Pokémon reads 50, which is what TCG Live shows and what the player will deal.
 */

import {
  listAttacks,
  listAbilities,
  statusAttackBlock,
} from '../../../../shared/engine/rules/attack-window.mjs';
import {
  parseAttackDamage,
  isGxAttack,
  isVstarPowerAttack,
} from '../../../../shared/engine/rules/damage-parser.mjs';
import { parseTypeValue } from '../../../../shared/engine/rules/rules-state.mjs';
import {
  isStadiumCard,
  stadiumActivationStatus,
  mergeAttacks,
} from '../../../../shared/engine/rules/stadium-effects.mjs';
import { resolveTcgdexSetId } from '../../../../shared/engine/rules/legacy-set-ids.mjs';
import {
  isModernMegaCard,
  isLegacyMegaCard,
  isRuleBoxPokemon,
} from '../../../../shared/engine/rules/card-classify.mjs';
import { canRetreat } from '../../../../shared/engine/rules/retreat.mjs';
import { isActivatedAbility } from '../../../../shared/engine/rules/ability-executors.mjs';
import {
  attachedEnergyUnits,
  costFulfillment,
  damageOutcome,
  damageReadout,
} from './attack-ui-model.mjs';
import {
  DEFAULT_ATTACK_BAND,
  DEFAULT_STADIUM_BAND,
  attackWeights,
  attackZoneBounds,
  abilityZoneBounds,
  stadiumZoneBounds,
} from './attack-zone-geometry.js';

const POKEMON_SUPERTYPES = ['Pokémon', 'Pokemon', ''];
// RetreatOption.maxRetreatIconsDisplay.
const MAX_RETREAT_ICONS = 4;

/**
 * Frame-keyed band table. Band positions are FRAME-SPECIFIC — a Tera ex header is ~20% of
 * the card, a classic frame's is not — so one set of numbers cannot serve every card.
 * `default` is conservative; an unmapped frame may let print show through, which is a
 * visible data bug to report, never a crash (013 E16).
 */
// `sideInsetPct` keeps the panels inside the printed card border (TCG Live draws them inside it);
// it is the border plus the inner frame stripe, measured per frame.
// Measured off a Mega Dragonite ex scan: the label starts at ~66% and the cost ends at ~90%.
const MODERN_RETREAT_CORNER = { leftPct: 64, widthPct: 28, bottomPct: 8.5 };

// ME-era Mega ex print the Retreat label further left (from ~62%), measured off a Mega Charizard X ex scan.
// Kept apart from the older modern frames so neither has to compromise.
const MEGA_RETREAT_CORNER = { leftPct: 61, widthPct: 31, bottomPct: 8.5 };

export const INSPECTOR_BANDS = {
  // Content-sized: the stack starts at the band top and is only as tall as its text.
  default: {
    footH: 8.5,
    sideInsetPct: 6,
    band: DEFAULT_ATTACK_BAND,
    fillBand: false,
    stadiumBand: DEFAULT_STADIUM_BAND,
  },
  // Modern Mega ex: the printed effect box ends at ~75% of the card, so the stack is stretched to
  // the band bottom (its attack rows sharing the height by text weight) to cover all printed text.
  'mega-ex': {
    footH: 8.5,
    sideInsetPct: 6,
    band: { ...DEFAULT_ATTACK_BAND, bottomPct: 75 },
    fillBand: true,
    retreatCorner: MEGA_RETREAT_CORNER,
    retreatInline: true,
  },
  // SM, SwSh, SV and Mega print Retreat on the bottom row's right, label left of the cost.
  'pokemon-modern': {
    footH: 8.5,
    sideInsetPct: 6,
    band: DEFAULT_ATTACK_BAND,
    fillBand: false,
    stadiumBand: DEFAULT_STADIUM_BAND,
    retreatCorner: MODERN_RETREAT_CORNER,
    retreatInline: true,
  },
  // BW and XY print Retreat alone at the bottom-left on a second row under Weakness/Resistance, so
  // the strip covers only those two and Retreat gets its own corner button. Boxes measured off
  // TCGdex art (White Kyurem EX, bw11-101 and xy1 cards).
  'pokemon-bwxy': {
    footH: 8.5,
    sideInsetPct: 6,
    band: DEFAULT_ATTACK_BAND,
    fillBand: false,
    stadiumBand: DEFAULT_STADIUM_BAND,
    retreatCorner: { leftPct: 6, widthPct: 34, bottomPct: 1 },
  },
  // XY M-EX and Primal Reversion cards print a rules box mid-card, which pushes the attack text
  // down: it ends at ~85% and a lone attack starts at ~71%. The stack hangs from the band bottom
  // and grows upward over the print. It ends just above the printed divider line and is compact so
  // its top stays clear of the rules box.
  'pokemon-xy-mega': {
    footH: 8.5,
    sideInsetPct: 6,
    band: { ...DEFAULT_ATTACK_BAND, bottomPct: 85 },
    anchorBottom: true,
    compactStack: true,
    fillBand: false,
    stadiumBand: DEFAULT_STADIUM_BAND,
    retreatCorner: { leftPct: 6, widthPct: 34, bottomPct: 1 },
  },
  // Stadium frames, measured off TCGdex art (one card per era). Modern (BW → Mega) centres a short
  // effect at ~63–75%; the header strip sits just above it. Classic (Gym, EX, DP, Pt, HGSS) prints
  // a taller box, so the panel covers ~55–90%. e-Card has a much wider left border.
  'stadium-modern': {
    footH: 8.5,
    sideInsetPct: 8,
    band: DEFAULT_ATTACK_BAND,
    fillBand: false,
    stadiumBand: { topPct: 60, bottomPct: 78 },
  },
  'stadium-classic': {
    footH: 8.5,
    sideInsetPct: 8,
    band: DEFAULT_ATTACK_BAND,
    fillBand: false,
    stadiumBand: { topPct: 55, bottomPct: 90 },
  },
  'stadium-ecard': {
    footH: 8.5,
    sideInsetPct: 9,
    sideInsetLeftPct: 14,
    band: DEFAULT_ATTACK_BAND,
    fillBand: false,
    stadiumBand: { topPct: 55, bottomPct: 90 },
  },
};

export function bandsForFrame(frameKey = 'default') {
  return INSPECTOR_BANDS[frameKey] ?? INSPECTOR_BANDS.default;
}

// Stadium frames are sorted by era off the set (`card.set` is a TCGdex id like "xy5" or a printed
// code like "PRC"). No set, or an unrecognised one, gets `default`.
const MODERN_SET_ID = /^(bw|xy|g1$|dc1$|sm|swsh|sv|me)/i;
const CLASSIC_SET_ID = /^(gym|base|neo|ex\d|dp|pl|hgss|col|pop|np)/i;
const ECARD_SET_ID = /^ecard/i;
const MODERN_POKEMON_SET_ID = /^(sm|swsh|sv|me)/i;
const BW_XY_SET_ID = /^(bw|xy|g1$|dc1$)/i;
// Printed decklist codes for the BW and XY blocks; legacy-set-ids.mjs does not map them to TCGdex ids.
const BW_XY_PRINTED_CODES = new Set(
  ('BLW EPO NVI NXD DEX DRX DRV BCR PLS PLF PLB LTR BWP ' +
    'XY FLF FFI PHF PRC DCR ROS AOR BKT BKP GEN FCO STS EVO XYP').split(' ')
);

const isBwXyEraSet = (set) =>
  BW_XY_PRINTED_CODES.has(String(set ?? '').trim().toUpperCase()) ||
  BW_XY_SET_ID.test(resolveTcgdexSetId(set) ?? '');

function stadiumFrameKeyFor(set) {
  const printed = String(set ?? '').trim().toUpperCase();
  if (BW_XY_PRINTED_CODES.has(printed)) return 'stadium-modern';
  const id = resolveTcgdexSetId(set) ?? '';
  if (ECARD_SET_ID.test(id)) return 'stadium-ecard';
  if (CLASSIC_SET_ID.test(id)) return 'stadium-classic';
  if (MODERN_SET_ID.test(id)) return 'stadium-modern';
  return 'default';
}

/** Left/right inset of a frame; a frame gives one `sideInsetPct` and may override the left. */
const sideInsetsOf = (frame) => ({
  sideInsetLeftPct: frame.sideInsetLeftPct ?? frame.sideInsetPct,
  sideInsetRightPct: frame.sideInsetPct,
});

/** Which INSPECTOR_BANDS frame a card is printed in; `default` when no frame is known for it. */
export function frameKeyFor(card) {
  if (isStadiumCard(card ?? {})) {
    return stadiumFrameKeyFor(card?.set);
  }
  if (isModernMegaCard(card ?? {})) return 'mega-ex';
  if (!isBwXyEraSet(card?.set)) {
    return MODERN_POKEMON_SET_ID.test(resolveTcgdexSetId(card?.set) ?? '') ? 'pokemon-modern' : 'default';
  }
  return isLegacyMegaCard(card ?? {}) ? 'pokemon-xy-mega' : 'pokemon-bwxy';
}

const isFiniteNumber = (n) => typeof n === 'number' && Number.isFinite(n);

/**
 * Printed damage arrives as either shape depending on the path that resolved it: client
 * enrichment parses it to a number, while the server's `cardStats` contract passes the
 * printed string through unchanged ('30+', ''). Both must render, and the '+' matters —
 * it is the difference between a fixed and a scaling attack.
 */
export function splitDamageLabel(damage) {
  if (damage == null || damage === '') return { base: null, printed: null };
  const printed = String(damage).trim();
  if (!printed) return { base: null, printed: null };
  const n = Number(printed.replace(/[^0-9]/g, ''));
  return { base: Number.isFinite(n) ? n : null, printed };
}

/**
 * Retreat cost reaches the model in three shapes: a symbol array (the server contract —
 * `extractStats` expands an integer into Colorless pips, audit B-6), a bare count (client
 * enrichment, since `parseRetreatCost` discards the printed symbols), or absent.
 *
 * The Colorless fill is not a lie: the printed symbols are thrown away before the model
 * ever sees them, and Colorless is exactly what the engine will charge.
 */
export function normalizeRetreatSymbols(retreatCost) {
  if (Array.isArray(retreatCost)) {
    return retreatCost.filter(Boolean).map(String);
  }
  if (
    isFiniteNumber(retreatCost) ||
    (typeof retreatCost === 'string' && retreatCost.trim())
  ) {
    const n = Number(retreatCost);
    return Number.isFinite(n) && n > 0
      ? new Array(Math.floor(n)).fill('Colorless')
      : [];
  }
  return [];
}

/**
 * The dim rule, stated exactly (013 Design):
 *   ≥1 payable attack   → 'none'  (card stays lit; unpayable panels alone recede)
 *   0 payable, ≥1 attack → 'full'  (the whole card box dims)
 *   no attacks at all    → 'none'  (nothing to fail — see E5)
 */
export function dimLevelFor(attacks = []) {
  if (!attacks.length) return 'none';
  return attacks.some((a) => a.payable) ? 'none' : 'full';
}

/**
 * Whether the engine would accept a retreat right now (turn, already retreated / attacked, and
 * whether the attached Energy covers the cost). The engine reads a numeric `retreatCost`, so the
 * printed symbols are reduced to a count. A gate that throws must not blank the tile, and must not
 * advertise a retreat it could not verify, so the tile stays but greys out.
 */
function retreatGateFor({ card, cost, energyTypes, user, zoneCards, benchCards }) {
  try {
    const verdict = canRetreat(user, { ...card, retreatCost: cost }, energyTypes, zoneCards, benchCards);
    return { allowed: Boolean(verdict.allowed), reason: verdict.reason ?? null };
  } catch {
    return { allowed: false, reason: 'Retreat could not be checked.' };
  }
}

const supertypeOf = (card) => String(card?.supertype ?? '').trim();

/**
 * A card the inspector can lay out as a Pokémon. Energy and Trainers are deliberately
 * excluded: they have no HP row, no attack box and no weakness strip, so the chrome would
 * have nothing to cover (E19).
 */
export function isInspectablePokemon(card) {
  if (!card) return false;
  if (card.hp == null || card.hp === '') return false;
  if (!Number.isFinite(Number(card.hp))) return false;
  const supertype = supertypeOf(card);
  if (supertype && !POKEMON_SUPERTYPES.includes(supertype)) return false;
  if (/energy|trainer|item|supporter|stadium/i.test(String(card.type ?? '')))
    return false;
  return (
    Array.isArray(card.attacks) ||
    Array.isArray(card.weaknesses) ||
    card.weakness != null
  );
}

const typesOf = (card) => {
  if (Array.isArray(card?.types) && card.types.length)
    return card.types.map(String);
  if (
    card?.type &&
    !/energy|trainer|item|supporter|stadium/i.test(String(card.type))
  ) {
    return [String(card.type)];
  }
  return [];
};

// Server hydration sets `weakness`/`resistance` (singular) while createCard normalizes
// `weaknesses`/`resistances` (plural, empty unless the card came from a source that filled
// it), so both spellings have to be read or a hydrated card shows an empty tile. Named
// explicitly: the plurals are not `${key}s` ("weakness" pluralises to "weaknesses").
const TYPE_VALUE_PROPS = {
  weakness: ['weakness', 'weaknesses'],
  resistance: ['resistance', 'resistances'],
};

const typeValueOf = (card, key) => {
  for (const prop of TYPE_VALUE_PROPS[key] ?? [key]) {
    const value = card?.[prop];
    if (Array.isArray(value)) {
      if (value.length) return parseTypeValue(value[0]);
    } else if (value && typeof value === 'object') {
      return parseTypeValue(value);
    }
  }
  return null;
};

/**
 * The card's real ability, if it has one. Read from either spelling for the same reason as
 * weakness/resistance: client enrichment sets singular `card.ability`, while server hydration
 * (`reduce.mjs` cardStats) writes a plural `card.abilities` array.
 *
 * TCGdex carries rule-box text — Tera ex, Stellar, "Pokémon Tool" — in that same array, so an
 * entry is only an ability when it is untyped (already narrowed by the hydration filter) or
 * explicitly typed `Ability`. A rule box is printed on the card and is not the player's to use,
 * so it gets no panel.
 */
export function rawAbilityOf(card) {
  const singular = card?.ability;
  if (singular && typeof singular === 'object' && singular.text)
    return singular;
  if (Array.isArray(card?.abilities)) {
    const found = card.abilities.find(
      (a) => a?.text && (!a.type || String(a.type).toLowerCase() === 'ability')
    );
    if (found) return found;
  }
  return null;
}

/**
 * @param {object} card the preview card — a server stamp (`img.card`) or a legacy zone card
 * @param {object} [ctx]
 * @param {Array<string|{type,family}>} [ctx.energyTypes] attached energy
 * @param {object} [ctx.attacker] passed to parseAttackDamage (type/energy-scaled damage)
 * @param {object} [ctx.defender] passed to parseAttackDamage (weakness/resistance on target)
 * @param {object} [ctx.damageCtx] extra parseAttackDamage context (attackerDamage counters, …)
 * @param {boolean} [ctx.rulesEnabled] rules mode off ⇒ no zones, no actions (E18)
 * @param {boolean} [ctx.readOnly] opponent's Pokémon ⇒ inspect only, never dim (E7)
 * @param {Array} [ctx.attackWindow] injectable listAttacks() result, for tests
 * @param {string} [ctx.frameKey] band table key
 */
/**
 * Printed finish tier, which picks the panels' flowing animation: `plain` (common/uncommon),
 * `holo`, `ultra` (rule-box Pokémon and the ultra/double rares) or `secret` (gold-tier rarities).
 * Unknown or missing rarity is `plain`.
 */
/**
 * The modifier text on a Weakness or Resistance tile. Modern cards print Weakness as "×2" and older
 * ones as "+20"; Resistance is always a subtraction. `parseTypeValue` keeps only the digits (and an
 * ASCII minus), so the sign is rebuilt here. Empty when the card has none.
 *
 * @param {'weakness'|'resistance'} kind
 * @param {{ value: number }|null} typeValue the model's `weakness` / `resistance`
 */
export function formatWeakResist(kind, typeValue) {
  const amount = Math.abs(Number(typeValue?.value));
  if (!Number.isFinite(amount) || amount === 0) return '';
  if (kind === 'resistance') return `−${amount}`;
  return amount >= 10 ? `+${amount}` : `×${amount}`;
}

export function finishFor(card) {
  const rarity = String(card?.rarity ?? '').toLowerCase();
  if (/secret|hyper|illustration|special|rainbow|gold|shiny ultra|black white/.test(rarity)) return 'secret';
  if (/ultra|double rare|mega|ex\b|gx|vmax|vstar|amazing|radiant/.test(rarity)) return 'ultra';
  if (card && isRuleBoxPokemon(card)) return 'ultra';
  if (/holo|rare/.test(rarity)) return 'holo';
  return 'plain';
}

export function buildInspectorModel(card, ctx = {}) {
  const {
    energyTypes = [],
    attacker = null,
    defender = null,
    damageCtx = {},
    rulesEnabled = true,
    readOnly = false,
    abilityUsed = false,
    zone = 'active',
    // Design 094: the zone the Pokémon plays as. Under Distortion World a Pokémon on the Bench row
    // is an Active Pokémon and the one in the Active Spot a Benched Pokémon; elsewhere it is `zone`.
    roleZone = zone,
    attackWindow,
    frameKey = frameKeyFor(card),
    // The server's own verdict on this Active Pokémon's Retreat and attacks (apply-view.js
    // getAuthoritativeActionVerdicts): it has every cost reduction the client cannot see.
    serverVerdicts = null,
    // The Pokémon's own damage and Special Conditions, for the Abilities gated on them (Charmeleon
    // Heat Up). null when the caller cannot tell: those gates then stay open.
    holderDamage = null,
    holderConditions = null,
    // The server's HP read when this Pokémon's HP is not its printed HP (apply-view.js
    // getAuthoritativeHpModifiers): `{ total, parts }`.
    hpModifiers = null,
  } = ctx;

  const name = String(card?.name ?? '');
  const hp = Number.isFinite(Number(card?.hp)) ? Number(card.hp) : null;

  // A Stadium is not a Pokémon, but it earns the same module: an effect panel over the printed
  // text with a Use affordance when the effect is activatable. The decision is the pure
  // stadiumActivationStatus() the sidebox path's gates mirror, so the panel cannot advertise a
  // use the game would reject.
  if (isStadiumCard(card)) {
    const stadiumBounds = stadiumZoneBounds({
      band: bandsForFrame(frameKey).stadiumBand,
    });
    const status = stadiumActivationStatus(card, {
      rulesEnabled,
      yourTurn: ctx.yourTurn ?? true,
      usedThisTurn: Boolean(ctx.stadiumUsed),
      flags: ctx.flags || {},
    });
    return {
      kind: 'stadium',
      finish: finishFor(card),
      name,
      hp,
      text: String(card?.text ?? card?.effect ?? ''),
      actionable: status.actionable,
      usable: status.usable,
      reason: status.reason,
      recede: status.actionable && !status.usable,
      blockTopPct: stadiumBounds.topPct,
      blockHeightPct: stadiumBounds.heightPct,
      ...sideInsetsOf(bandsForFrame(frameKey)),
      dimLevel: 'none',
      interactive: status.usable,
    };
  }

  if (!isInspectablePokemon(card)) {
    return {
      kind: 'plain',
      name,
      hp,
      ability: null,
      attacks: [],
      blockTopPct: null,
      dimLevel: 'none',
      interactive: false,
    };
  }

  const statusBlockReason = statusAttackBlock(card);
  const window =
    attackWindow ??
    listAttacks(card, {
      energyTypes,
      rulesEnabled,
      abilityUsed: Boolean(abilityUsed),
      stadiumCostModifier: Number(ctx.stadiumCostModifier) || 0,
      stadiumCostSymbol: ctx.stadiumCostSymbol ?? null,
      extraAttacks: ctx.extraAttacks || [],
      passiveDiscounts: ctx.passiveDiscounts ?? null,
      blockedReason: statusBlockReason,
      oncePerGame: ctx.oncePerGame ?? null,
    });

  // Stadium-granted / inherited attacks render alongside the printed ones; the
  // window indexes line up because both use the same merge order.
  const renderedAttacks = mergeAttacks(
    card.attacks || [],
    ctx.extraAttacks || []
  );

  const byName = new Map(window.map((w) => [w.name, w]));
  const energyUnits = attachedEnergyUnits(energyTypes);
  const interactive = rulesEnabled && !readOnly;
  // A benched Pokémon cannot attack, so its panels are inert — but they are NOT receded and the
  // card does NOT dim. Greying them or dimming the card would report an energy problem that does
  // not exist; the reason is positional, and it says so.
  const attackable = interactive && roleZone === 'active';

  const attacks = renderedAttacks.map((raw, i) => {
    const { base, printed } = splitDamageLabel(raw?.damage);
    const entry = window[i] ?? byName.get(raw?.name) ?? null;
    // A benched Pokémon's verdict counts only where the server allows an attack that "can be used
    // even if this Pokémon is on the Bench" (R15): on a Bench the server judged for it (`fromBench`),
    // or the reserve of a side Distortion World swaps (its role differs from its spot).
    const judged = serverVerdicts?.attacks?.[i] ?? null;
    const judgedOnBench = (serverVerdicts?.fromBench || roleZone !== zone) && judged?.allowed;
    const server = roleZone === 'active' || judgedOnBench ? judged : null;
    const usableHere = attackable || Boolean(interactive && server);
    const payable = server ? Boolean(server.energy) : entry ? Boolean(entry.payable) : true;
    const onceUsed = entry ? Boolean(entry.onceUsed) : false;

    // Resolved through the real parser; falls back to the printed label whenever the
    // engine reports the value unresolved, so a text-driven attack never shows blank.
    const parsed = parseAttackDamage(
      { ...(raw || {}), damage: base },
      attacker || {},
      defender || {},
      damageCtx
    );
    // The server's own read (action-verdicts.mjs attackDamagePreview) wins: it has the Abilities,
    // prize counts and turn bonuses the public board lacks. The client parse is the fallback for a
    // view that sent none.
    const serverDamage = server?.damage ?? null;
    const clientResolved =
      parsed?.resolved && isFiniteNumber(parsed.total) ? parsed.total : null;
    const resolved = serverDamage
      ? serverDamage.resolved && isFiniteNumber(serverDamage.base) ? serverDamage.base : null
      : clientResolved;
    const damageLabel = resolved != null ? resolved : (base ?? printed);
    // TCG Live's damage tab (design 074): the outcome against the opponent's Active once the attack's
    // own maths has resolved, else the printed label (the game's "not finished" path).
    const breakdown =
      resolved == null
        ? null
        : serverDamage
          ? isFiniteNumber(serverDamage.total) ? serverDamage : null
          : typeof ctx.damagePreview === 'function'
            ? ctx.damagePreview(raw, resolved)
            : null;
    const readout = damageReadout(
      raw?.damage ?? '',
      breakdown ? damageOutcome(breakdown, { unmodifiedBase: resolved }) : null
    );

    const cost = Array.isArray(entry?.cost)
      ? entry.cost
      : Array.isArray(raw?.cost)
        ? raw.cost
        : [];
    return {
      index: i,
      name: String(raw?.name ?? entry?.name ?? `Attack ${i + 1}`),
      // The Pokémon or card an unprinted attack comes from (Memory Helix, Memory Capsule;
      // design 049), shown under the name; null for a printed attack.
      from: raw?.copiedFrom || raw?.grantedBy || null,
      cost: cost.map(String),
      text: String(raw?.text ?? raw?.effect ?? ''),
      // TCG Live gives GX attacks their own titlebar.
      gx: isGxAttack(raw),
      // ...and VSTAR Power attacks theirs, under a "VSTAR Power" strip.
      vstar: isVstarPowerAttack(raw),
      damageLabel: damageLabel == null ? null : damageLabel,
      printedLabel: printed,
      readout,
      costIcons: costFulfillment(cost.map(String), energyUnits),
      payable,
      onceUsed,
      reason:
        // `||` not `??`: listAttacks returns '' when there is nothing to explain, and an empty
        // tooltip is worse than no tooltip.
        (server && !server.allowed ? server.reason : '') ||
        entry?.reason ||
        statusBlockReason ||
        (roleZone === 'bench' ? 'A benched Pokémon cannot attack.' : null),
      // The renderer wires clicks off `usable` alone, so every gate lives here rather than being
      // re-derived in the DOM layer.
      usable: usableHere && payable && !onceUsed && !statusBlockReason && (server ? server.allowed : true),
      recede: usableHere && (onceUsed || !payable || (server ? !server.allowed : false)),
    };
  });

  // Usability comes from the shipping primitive, so the once-per-turn wording the engine enforces
  // — and the spot the card occupies — are what the panel shows. Fed a normalised singular so both
  // spellings work.
  const rawAbility = rawAbilityOf(card);
  const abilityInfo = rawAbility
    ? (listAbilities(
        { ability: rawAbility },
        { abilityUsed, rulesEnabled, zone: roleZone, holderDamage, holderConditions }
      )[0] ?? null)
    : null;
  // Only an ability the player can activate is ever greyed or clickable; a passive one is printed
  // text with nothing to use, so it stays lit and inert. The engine's own reading decides which
  // (the server refuses on it), so the menu never draws inert an Ability the server would run.
  const activated = Boolean(rawAbility) && isActivatedAbility({ abilities: [rawAbility] });
  const ability = abilityInfo
    ? {
        name: abilityInfo.name,
        text: String(rawAbility.text ?? ''),
        passive: !activated,
        vstar: isVstarPowerAttack(rawAbility),
        usable: activated && Boolean(abilityInfo.usable) && interactive,
        reason: abilityInfo.reason ?? null,
        recede: activated && interactive && !abilityInfo.usable,
      }
    : null;

  const printedRetreat = normalizeRetreatSymbols(card?.retreatCost);
  const serverRetreat = roleZone === 'active' ? serverVerdicts?.retreat ?? null : null;
  // The cost after every reduction the server applied (Dark Aura, Float Stone, Abilities…).
  const retreatSymbols = Number.isInteger(serverRetreat?.cost)
    ? Array.from({ length: Math.max(0, serverRetreat.cost) }, () => 'Colorless')
    : printedRetreat;
  const retreatable = interactive && roleZone === 'active';
  const retreatGate = !retreatable
    ? { allowed: true, reason: null }
    : serverRetreat
      ? { allowed: Boolean(serverRetreat.allowed), reason: serverRetreat.reason || null }
      : retreatGateFor({
        card,
        cost: retreatSymbols.length,
        energyTypes,
        user: ctx.user ?? 'self',
        // Benched team abilities (Latias ex Skyliner) free the Active's retreat.
        zoneCards: ctx.zoneCards ?? [],
        benchCards: ctx.benchCards ?? [],
      });

  // A Fossil played as a Pokémon: "At any time during your turn, you may discard this card from
  // play." Only the unevolved Fossil carries `fossilOrigin` (an evolution on it is the card shown).
  const fossilDiscardable = interactive && Boolean(card?.fossilOrigin) && (zone === 'active' || zone === 'bench');
  const fossilYourTurn = ctx.yourTurn ?? true;
  const fossilDiscard = fossilDiscardable
    ? {
        name: 'Discard from play',
        text: 'At any time during your turn, you may discard this card from play.',
        usable: fossilYourTurn,
        recede: !fossilYourTurn,
        reason: fossilYourTurn ? null : "It's not your turn.",
      }
    : null;

  const abilityCount = ability ? 1 : 0;
  // attackZoneBounds returns null for a card with no attacks (E1/E5), so the band has to
  // be defaulted rather than read off the result.
  const frame = bandsForFrame(frameKey);
  const weights = attackWeights(attacks);
  const bounds = attackZoneBounds({
    attackCount: attacks.length,
    index: 0,
    abilityCount,
    band: frame.band,
    weights,
  });
  const abilityBounds = abilityZoneBounds({ abilityCount, band: frame.band });
  const blockTopPct = abilityBounds?.topPct ?? bounds?.topPct ?? null;
  // Only a frame that declares `fillBand` stretches its stack; the rest stay content-sized (013).
  const blockHeightPct =
    frame.fillBand && blockTopPct != null
      ? frame.band.bottomPct +
        abilityCount * frame.band.abilityShiftPct -
        blockTopPct
      : null;

  const hpModified = hp != null && Number.isFinite(hpModifiers?.total) && hpModifiers.total !== hp;
  return {
    kind: 'pokemon',
    finish: finishFor(card),
    name,
    // What the Pokémon is judged by in play; `hpPrinted` and `hpParts` say how it differs.
    hp: hpModified ? hpModifiers.total : hp,
    hpPrinted: hp,
    hpParts: hpModified && Array.isArray(hpModifiers.parts) ? hpModifiers.parts : [],
    types: typesOf(card),
    type: typesOf(card)[0] ?? null,
    damage: Number.isFinite(Number(card?.damage)) ? Number(card.damage) : 0,
    evolvesFrom:
      typeof card?.evolvesFrom === 'string' ? card.evolvesFrom : null,
    stage: card?.stage != null ? String(card.stage) : null,
    ability,
    fossilDiscard,
    attacks,
    weakness: typeValueOf(card, 'weakness'),
    resistance: typeValueOf(card, 'resistance'),
    retreat: retreatSymbols,
    // RetreatOption: up to four Colorless icons filled by the attached Energy, or past four the
    // ShortRetreatCostDisplay "attached/needed" count.
    retreatIcons:
      retreatSymbols.length > MAX_RETREAT_ICONS
        ? null
        : costFulfillment(retreatSymbols.map(() => 'Colorless'), energyUnits).filter(
            (icon) => icon.type !== 'empty'
          ),
    retreatCount: { attached: energyUnits.length, needed: retreatSymbols.length },
    // Where the rendered stack starts: the ability band when there is an ability, since that
    // text prints above the attacks, otherwise the attack band. `bandTopPct` stays the attack
    // band alone for anything laying out attacks specifically.
    blockTopPct,
    blockBottomPct:
      frame.anchorBottom && blockTopPct != null
        ? 100 - frame.band.bottomPct
        : null,
    blockHeightPct,
    attackWeights: weights,
    bandTopPct: bounds?.topPct ?? null,
    bandHeightPct: bounds?.heightPct ?? null,
    footH: frame.footH,
    ...sideInsetsOf(frame),
    // AttackOverlay.HideAttacksForBenchedPokemon: a Benched Pokémon's overlay lists no attacks —
    // unless the server lets it attack from there (R15).
    bench: roleZone === 'bench' && !attacks.some((attack) => attack.usable),
    dimLevel: readOnly || roleZone === 'bench' ? 'none' : dimLevelFor(attacks),
    interactive,
    attackable,
    // Retreat is a positional action: only the Active Spot can retreat, and only when there is
    // something to retreat to. The model sees one card, so the bench-count and energy gates stay
    // in `retreat()` (the same gate the sidebox Retreat button passes through), which reports the
    // reason through the chat line. What lives here is the one fact this model owns: a benched or
    // read-only Pokémon is not the one that retreats.
    retreatable,
    // `retreatable` is positional; `retreatUsable` adds the cost / turn gates the greyed tile and
    // the click both follow, so the tile never advertises a retreat the engine would refuse.
    retreatUsable: retreatable && retreatGate.allowed,
    retreatRecede: retreatable && !retreatGate.allowed,
    retreatReason:
      roleZone === 'bench'
        ? 'A benched Pokémon cannot retreat.'
        : (retreatGate.reason ?? null),
    retreatCorner: frame.retreatCorner ?? null,
    retreatInline: Boolean(frame.retreatInline),
    compactStack: Boolean(frame.compactStack),
    zone,
    roleZone,
    readOnly,
  };
}
