// Attack execution: computes damage with weakness/resistance, applies
    // damage counters automatically, handles KOs and prize-taking, and ends
    // the turn after attacking (TCG Live behavior).
    
    import { rulesState, markAttacked } from './rules-state.mjs';
import {
  effectiveHp,
  stadiumNullifiesWeakness,
  stadiumPreventsActiveDamageFor,
  isStadiumWeaknessTimesTwo,
  stadiumIgnoresResistance,
  getStadiumTypeDamageReduction,
  stadiumAttackDamageReductionFor,
  stadiumAttackDamageBonusFor,
  stadiumPreventsAttackDamage,
} from './stadium-effects.mjs';
import {
  stadiumWeaknessOverrides,
  stadiumResistanceOverrides,
} from './stadium-triggers.mjs';
import {
  combinedToolAttackBonus,
  applyToolDamageReduction,
  combinedToolDamagePrevention,
} from './tool-combat.mjs';
import {
  getSpecialEnergyAttackBonus,
  getSpecialEnergyAttackPenalty,
  getSpecialEnergyDamageReduction,
  hasSpecialEnergyNoWeakness,
  hasSpecialEnergyIgnoresResistance,
} from './special-energy-parse.mjs';
import { prizesTakenFor } from '../formats.mjs';
import { turnDamageBonusTotal } from './turn-damage-bonus.mjs';
import { attackerMatchesFilter, hasMarker } from './attack-markers.mjs';
import { mergeDamagePrevention } from './ability-executors.mjs';
import { applyLegacyDamageModifiers } from './legacy-power-wording.mjs';

/**
 * "During your next turn, this Pokémon's X attack's base damage is N / is doubled" (design
 * 036 A8b). Only the printed base changes: "30+" extras stay on top, a "10×" attack scales
 * per unit, and an attack whose effect already zeroed its damage stays at 0.
 */
function overrideBaseDamage(rawBase, printedBase, attack, attackerMarkers, attackNameLower) {
  const marker = attackerMarkers.findLast(
    (m) =>
      m.kind === 'nextTurnBaseDamage' &&
      (m.attackName === attackNameLower || `${m.attackName} attack` === attackNameLower)
  );
  // Serperior Solar Coiling (customhb) prints no damage: "On your next turn, this attack does 160
  // damage." The marker's value is then the whole base.
  if (marker && printedBase <= 0 && rawBase <= 0 && !marker.doubled && !String(attack?.damage ?? '').trim()) {
    return marker.value;
  }
  if (rawBase <= 0 || printedBase <= 0) return rawBase;
  if (!marker) return rawBase;
  const newBase = marker.doubled ? printedBase * 2 : marker.value;
  if (/[×x]\s*$/i.test(String(attack?.damage || ''))) return Math.round((rawBase / printedBase) * newBase);
  return rawBase - printedBase + newBase;
}

// Weakness in the modern era (Scarlet & Violet onward) is +2x, older is +2x
// or +20/+30 flat; TCGdex gives us { type, value } where value is the
// multiplier (2) or flat bonus (20/30).
export function computeAttackDamage(attacker, defender, attack, options = {}) {
  const {
    attackerZoneCards = [],
    defenderZoneCards = [],
    defenderInPlayCards = [],
    stadium = null,
    stadiumAttackerShielded = false,
    stadiumDefenderShielded = false,
    defenderIsActive = true,
    attackerTrailingPrizes = false,
    defenderTrailingPrizes = false,
    attackerPrizesRemaining,
    defenderPrizesRemaining,
    attackerDeckFormat,
    defenderDeckFormat,
    attackerPrizesTaken = prizesTakenFor(attackerPrizesRemaining, attackerDeckFormat),
    defenderPrizesTaken = prizesTakenFor(defenderPrizesRemaining, defenderDeckFormat),
    defenderPoisoned = false,
    baseDamage = null,
    blockTools = false,
    turnDamageBonuses = [],
    // Attack immunity wording (attack-markers.mjs parseDamageImmunity). Ignoring "effects on
    // the Defending Pokémon" skips its attack markers, Tools, Abilities and Special Energy
    // reductions; Stadiums still apply.
    ignoreWeakness = false,
    ignoreResistance = false,
    ignoreDefenderEffects = false,
    // Necrozma-GX Photon Geyser: "This attack ignores all Abilities in play": no Ability adds to,
    // cuts, shields against or re-types the Weakness of this attack.
    ignoreAbilities = false,
    // G-Max Drum Solo: "ignores … Pokémon Tools attached to your opponent's Active Pokémon": the Defending Pokémon's Tools reduce and prevent nothing.
    ignoreDefenderTools = false,
    // The same wording on the Defending Pokémon only: its Abilities cut, shield and re-type nothing.
    ignoreDefenderAbilities = false,
    // Tyranitar-GX Beatdown GX: "bypasses all forms of immunity and damage reduction" reaches the
    // Stadium too, which ignoreDefenderEffects leaves in force.
    ignoreStadiumProtection = false,
    // Quagsire Unaware: the defender ignores every effect that increases the attacker's damage
    // (Tools, Abilities, Special Energy, Trainer boosts, next-turn bonuses).
    ignoreAttackerBoosts = false,
    // Live attack markers on the defender (attack-markers.mjs liveAttackMarkers).
    defenderMarkers = [],
    // Live attack markers on the attacker (next-turn bonuses, "attacks do N less damage").
    attackerMarkers = [],
    // Ability-side combat modifiers (ability-combat.mjs), built by the reduce
    // callers. Passing the reduction/prevention options means the caller has
    // already read abilities, so the internal ability reads are skipped to
    // avoid double-counting; Tools and Special Energy still apply.
    abilityBonusBeforeWR: readBonusBeforeWR = 0,
    // Strong Jaw: an Ability bonus printed "after applying Weakness and Resistance".
    abilityBonusAfterWR: readBonusAfterWR = 0,
    // Merciless: the attacker's Ability doubles its damage before Weakness and Resistance.
    abilityDamageMultiplier: readDamageMultiplier = 1,
    abilityReductionBeforeWR: readReductionBeforeWR,
    abilityReductionAfterWR: readReductionAfterWR,
    // The part of the two reductions above that is an effect on the attacking Pokémon
    // (Gloomy Garbage, Intimidating Fang): it still applies when the attack ignores effects
    // on the Defending Pokémon (Salamence Shred, design 075 slice 18, compendium 2346, 2214).
    abilityAttackerReductionBeforeWR: readAttackerReductionBeforeWR = 0,
    abilityAttackerReductionAfterWR: readAttackerReductionAfterWR = 0,
    abilityPrevention: readPrevention,
    weaknessOverride: readWeaknessOverride = null,
  } = options;
  // Dragonite ex Not For You: the side it shields sees no Stadium (its attacker bonuses, its defender effects).
  const attackerStadium = stadiumAttackerShielded ? null : stadium;
  const defenderStadium = stadiumDefenderShielded ? null : stadium;
  const abilityReadsExternal =
    readReductionBeforeWR !== undefined ||
    readReductionAfterWR !== undefined ||
    readPrevention !== undefined ||
    ignoreAbilities ||
    ignoreDefenderAbilities;
  const abilityBonusBeforeWR = ignoreAbilities ? 0 : readBonusBeforeWR;
  const abilityBonusAfterWR = ignoreAbilities ? 0 : readBonusAfterWR;
  const abilityReductionBeforeWR = ignoreAbilities || ignoreDefenderAbilities ? 0 : readReductionBeforeWR;
  const abilityReductionAfterWR = ignoreAbilities || ignoreDefenderAbilities ? 0 : readReductionAfterWR;
  const abilityAttackerReductionBeforeWR = ignoreAbilities ? 0 : readAttackerReductionBeforeWR;
  const abilityAttackerReductionAfterWR = ignoreAbilities ? 0 : readAttackerReductionAfterWR;
  const abilityPrevention = ignoreAbilities || ignoreDefenderAbilities ? undefined : readPrevention;
  const weaknessOverride = ignoreAbilities || ignoreDefenderAbilities ? null : readWeaknessOverride;
  const defenderEffects = ignoreDefenderEffects ? [] : defenderMarkers;
  const markerSum = (markers, pick) =>
    markers.reduce((sum, marker) => sum + (pick(marker) ? marker.amount || 0 : 0), 0);
  const attackNameLower = String(attack?.name || '').toLowerCase();
  const incomingApplies = (marker) => attackerMatchesFilter(marker.filter, attacker);
  // Chikorita Growl: "any damage done to Chikorita" — not to another Pokémon the attack hits.
  const outgoingApplies = (marker) => !marker.toSource || marker.sourceId === defender?.instanceId;

  // Printed damage arrives as a string ('30', '30+', '20×'); arithmetic on the raw
  // string yields NaN, which makes the defender un-KO-able (audit A-4).
  const printedBase = parseInt(attack?.damage, 10) || 0;
  const rawBase = baseDamage != null ? baseDamage : printedBase;
  const base = overrideBaseDamage(rawBase, printedBase, attack, attackerMarkers, attackNameLower);
  // An attack that does no damage gets no modifiers: Tool/turn bonuses and Weakness only change
  // damage that exists (I152 — Defiance Band must not turn a 0-damage attack into a 30 hit).
  if (!(base > 0)) {
    return {
      total: 0, base: 0, attackerBonus: 0, specialEnergyBonus: 0, specialEnergyPenalty: 0,
      abilityBonus: 0, abilityReduction: 0, multiplier: 1,
      flat: 0, resistance: 0, stadiumReduction: 0, specialEnergyReduction: 0, reduced: 0, prevented: false,
    };
  }

  // Step 2: Attacker tool and ability damage bonuses (e.g. Choice Belt, Maximum Belt, Defiance Band)
  // Applied BEFORE Weakness and Resistance.
  const attackerBonus = ignoreAttackerBoosts
    ? 0
    : combinedToolAttackBonus(attacker, attackerZoneCards, defender, {
        blockTools,
        defenderIsActive,
        defenderPoisoned,
        attackerTrailingPrizes,
        attackerPrizesRemaining,
        attackerPrizesTaken,
        attackerDeckFormat,
        stadium: attackerStadium,
      });

  // Step 2b: Attacker special-energy damage bonuses / penalties (taxonomy §F,
  // Gap #4c). Applied BEFORE Weakness and Resistance, like tool bonuses.
  const specialEnergyBonus = ignoreAttackerBoosts
    ? 0
    : getSpecialEnergyAttackBonus(attacker, attackerZoneCards, { defenderIsActive }, attackerStadium);
  const specialEnergyPenalty = getSpecialEnergyAttackPenalty(attacker, attackerZoneCards, {}, attackerStadium);

  // Step 2c: Trainer turn boosts (Premium Power Pro), also BEFORE Weakness/Resistance.
  const turnBonus = ignoreAttackerBoosts
    ? 0
    : turnDamageBonusTotal(turnDamageBonuses, attacker, defender, {
        defenderIsActive,
        defenderPrizesRemaining,
        defenderPrizesTaken,
        defenderDeckFormat,
      });

  // Step 2c': continuous Stadium bonus before W/R (Fighting Stadium, Postwick, Practice Studio).
  const stadiumForBonus = attackerStadium?.card || attackerStadium || null;
  const stadiumBonus =
    stadiumForBonus && !ignoreAttackerBoosts
      ? stadiumAttackDamageBonusFor(stadiumForBonus, attacker, defender, {
          defenderIsActive,
          attackerZoneCards,
          attackerTrailingPrizes,
        })
      : 0;

  // Step 2d: Attack markers placed on earlier turns. A next-turn bonus needs damage to add to.
  const markerBonus =
    base > 0 && defenderIsActive && !ignoreAttackerBoosts
      ? markerSum(
          attackerMarkers,
          (m) => m.kind === 'nextTurnBonus' && (m.attackName == null || m.attackName === attackNameLower)
        )
      : 0;
  const markerReductionBeforeWR =
    markerSum(attackerMarkers, (m) => m.kind === 'outgoingReduce' && !m.afterWR && outgoingApplies(m)) +
    markerSum(defenderEffects, (m) => m.kind === 'incomingReduce' && !m.afterWR && incomingApplies(m));
  const markerReductionAfterWR =
    markerSum(attackerMarkers, (m) => m.kind === 'outgoingReduce' && m.afterWR && outgoingApplies(m)) +
    markerSum(defenderEffects, (m) => m.kind === 'incomingReduce' && m.afterWR && incomingApplies(m));

  // "This Pokémon takes N more damage from attacks": only when the attack does damage.
  const incomingBonusBeforeWR =
    base > 0 ? markerSum(defenderEffects, (m) => m.kind === 'incomingBonus' && !m.afterWR) : 0;

  // Step 2e: Defender special-energy reduction applied BEFORE W/R (Shield Energy, Holon GL).
  const specialEnergyReductionBeforeWR = ignoreDefenderEffects
    ? 0
    : getSpecialEnergyDamageReduction(defender, defenderZoneCards, { attacker, afterWR: false }, defenderStadium);

  const abilityMultiplier = ignoreAbilities || ignoreAttackerBoosts ? 1 : readDamageMultiplier || 1;
  const damageBeforeMultiplier = Math.max(
    0,
    base + attackerBonus + specialEnergyBonus + turnBonus + stadiumBonus + markerBonus + incomingBonusBeforeWR +
      (ignoreAttackerBoosts ? 0 : abilityBonusBeforeWR) - specialEnergyPenalty - markerReductionBeforeWR -
      specialEnergyReductionBeforeWR -
      (ignoreDefenderEffects ? abilityAttackerReductionBeforeWR : abilityReductionBeforeWR || 0)
  );
  const damageBeforeWR = damageBeforeMultiplier * abilityMultiplier;

  // Continuous Stadium modifiers to Weakness/Resistance (taxonomy §E): some
  // Stadiums nullify Weakness for a filtered set of Pokémon, force Weakness to
  // ×2, ignore Resistance, or reduce damage to a type after W/R.
  const stadiumCard = defenderStadium?.card || defenderStadium || null;
  const stadiumWeakness = stadiumCard
    ? stadiumWeaknessOverrides(stadiumCard, { attacker, defender })
    : null;
  const weaknessNullified =
    !!stadiumWeakness?.ignore ||
    (!!stadiumCard &&
      stadiumNullifiesWeakness(stadiumCard, defender, { defenderZoneCards }));

  let multiplier = 1;
  let flat = 0;
  // Tapu Fini GX Soak: "is now weak to {W}" gives the Defending Pokémon a x2 Weakness of that type.
  const weaknessSetType = defenderEffects.findLast((m) => m.kind === 'weaknessSet')?.type;
  // A weaknessOverride marker (Oranguru, Spiritomb) swaps the type and keeps the amount; on a
  // Pokémon with no printed Weakness it gives one at ×2 (design 075 slice 18, compendium 2057).
  const markerType = weaknessSetType || defenderEffects.findLast((m) => m.kind === 'weaknessOverride')?.type;
  const weaknessType = weaknessSetType || weaknessOverride?.type || defender?.weakness?.type || markerType;
  const weaknessValue =
    weaknessOverride?.multiplier ?? defender?.weakness?.value ?? (markerType ? 2 : undefined);
  const weaknessApplies =
    !ignoreWeakness &&
    !weaknessNullified &&
    !weaknessOverride?.none &&
    !hasMarker(defenderEffects, 'noWeakness') &&
    // Coating Metal / Weakness Guard / Flash / Holon FF Energy (audit SE7).
    !(!ignoreDefenderEffects && hasSpecialEnergyNoWeakness(defender, defenderZoneCards, defenderStadium));
  // An ability can give a Weakness the card does not print (Klefki Fairy Lock).
  if (attacker?.types?.length && (defender?.weakness || weaknessOverride?.type || markerType) && weaknessType && weaknessApplies) {
    // Any of a dual-typed attacker's types triggers Weakness (audit A-5).
    const hasWeakness = markerType
      ? attacker.types.some((t) => String(t).toLowerCase() === markerType)
      : attacker.types.includes(weaknessType);
    if (hasWeakness) {
      const v = defender?.weakness && !weaknessSetType ? weaknessValue : 2; // a Weakness only an ability or Soak gives is ×2
      if (weaknessOverride?.multiplier != null) {
        multiplier = Math.max(1, weaknessOverride.multiplier);
      } else if (stadiumCard && isStadiumWeaknessTimesTwo(stadiumCard)) {
        multiplier = 2;                   // Lake Boundary: Weakness is always ×2
      } else if (v <= 2) {
        multiplier = Math.max(1, v);      // modern weakness: ×2 (or ×1)
      } else {
        flat += v;                        // legacy weakness: flat +20/+30
      }
    }
  }

  const resistanceOverride = stadiumCard
    ? stadiumResistanceOverrides(stadiumCard, { attacker, defender })
    : null;
  let resistance = 0;
  if (
    !ignoreResistance &&
    // Magnifier (neo4-101): "don't apply Resistance for that attack".
    !hasMarker(attackerMarkers, 'ignoreResistance') &&
    !resistanceOverride?.ignore &&
    // Holon FF Energy with a basic {F} Energy beside it (audit SE7).
    !hasSpecialEnergyIgnoresResistance(attacker, attackerZoneCards, attackerStadium) &&
    attacker?.types?.length &&
    defender?.resistance &&
    !(attackerStadium && stadiumIgnoresResistance(attackerStadium?.card || attackerStadium, attacker))
  ) {
    // Porygon Conversion 2: a resistanceOverride marker swaps the type and keeps the amount.
    const resistanceType = defenderEffects.findLast((m) => m.kind === 'resistanceOverride')?.type;
    const resisted = resistanceType
      ? attacker.types.some((t) => String(t).toLowerCase() === resistanceType)
      : attacker.types.includes(defender.resistance.type);
    if (resisted) {
      // Necrozma-GX Prism Armor: "+10 Resistance" adds to the printed Resistance.
      resistance = Math.abs(defender.resistance.value || 0) + (weaknessOverride?.resistanceBonus || 0);
    }
  }
  if (resistanceOverride?.reduce) {
    resistance = Math.max(0, resistance - resistanceOverride.reduce);
  }

  // "Reduced by N" (Drake's Stadium) and "take N less damage" (Full Metal Lab) are separate wordings.
  const stadiumReduction = stadiumCard && !ignoreStadiumProtection
    ? getStadiumTypeDamageReduction(stadiumCard, defender, { defenderIsActive }) +
      stadiumAttackDamageReductionFor(stadiumCard, defender, { attacker, attackerZoneCards, defenderZoneCards })
    : 0;

  let damageAfterWR = damageBeforeWR * multiplier + flat - resistance - stadiumReduction;
  if (damageAfterWR < 0) damageAfterWR = 0;

  // Step 4b: Defender special-energy damage reduction applied after W/R
  // (Metal Energy, Stone, V Guard, …).
  const specialEnergyReduction = ignoreDefenderEffects
    ? 0
    : getSpecialEnergyDamageReduction(defender, defenderZoneCards, {
        attacker,
        afterWR: true,
      }, defenderStadium);
  // Talonflame Jet Shoot "increased by 40 (after applying Weakness and Resistance)": only damage
  // that is still there after W/R is increased (design 075 slice 18, compendium 501).
  const incomingBonusAfterWR =
    damageAfterWR > 0 ? markerSum(defenderEffects, (m) => m.kind === 'incomingBonus' && m.afterWR) : 0;
  const specialEnergyPenaltyAfterWR = getSpecialEnergyAttackPenalty(attacker, attackerZoneCards, { afterWR: true }, attackerStadium);
  // Darkness Energy AQ/EX: "+10 after applying Weakness and Resistance" only when it damages.
  const specialEnergyBonusAfterWR =
    damageAfterWR > 0 && !ignoreAttackerBoosts
      ? getSpecialEnergyAttackBonus(attacker, attackerZoneCards, { defenderIsActive, afterWR: true }, attackerStadium)
      : 0;
  // PlusPower (base1-84): "If this Pokémon's attack does damage to the Defending Pokémon (after
  // applying Weakness and Resistance), the attack does 10 more damage to the Defending Pokémon."
  const outgoingBonusAfterWR =
    damageAfterWR > 0 && defenderIsActive && !ignoreAttackerBoosts
      ? markerSum(attackerMarkers, (m) => m.kind === 'outgoingBonus' && m.afterWR)
      : 0;
  const abilityBonusAfterWRApplied =
    damageAfterWR > 0 && defenderIsActive && !ignoreAttackerBoosts ? abilityBonusAfterWR || 0 : 0;
  damageAfterWR = Math.max(
    0,
    damageAfterWR + incomingBonusAfterWR + specialEnergyBonusAfterWR + outgoingBonusAfterWR + abilityBonusAfterWRApplied -
      specialEnergyReduction - markerReductionAfterWR - specialEnergyPenaltyAfterWR
  );

  // Step 5: Defender damage reduction (tools + abilities, applied AFTER Weakness and Resistance).
  // When the caller passes ability reductions, the ability half has already been read from
  // ability-combat.mjs and only Tools apply here.
  let reduced = 0;
  let damageAfterReduction = damageAfterWR;
  const defenderFlags = {
    trailingPrizes: defenderTrailingPrizes,
    prizesRemaining: defenderPrizesRemaining,
    prizesTaken: defenderPrizesTaken,
  };
  if (damageAfterWR > 0 && !ignoreDefenderEffects) {
    damageAfterReduction = applyToolDamageReduction(
      damageAfterWR,
      defender,
      defenderZoneCards,
      attacker,
      {
        blockTools: blockTools || ignoreDefenderTools,
        stadium: defenderStadium,
        inPlayCards: defenderInPlayCards,
        flags: defenderFlags,
        abilities: !abilityReadsExternal,
      }
    );
    damageAfterReduction = Math.max(
      0,
      damageAfterReduction - (abilityReductionAfterWR || 0)
    );
    reduced = damageAfterWR - damageAfterReduction;
  } else if (damageAfterWR > 0 && abilityAttackerReductionAfterWR > 0) {
    damageAfterReduction = Math.max(0, damageAfterWR - abilityAttackerReductionAfterWR);
    reduced = damageAfterWR - damageAfterReduction;
  }

  // Step 6: Damage prevention (tools + abilities)
  const toolPrevention = ignoreDefenderEffects
    ? null
    : combinedToolDamagePrevention(defender, defenderZoneCards, attacker, {
        blockTools: blockTools || ignoreDefenderTools,
        stadium: defenderStadium,
        flags: defenderFlags,
        abilities: !abilityReadsExternal,
      });
  const prevention = mergeDamagePrevention(
    toolPrevention,
    ignoreDefenderEffects ? null : abilityPrevention
  );

  let prevented = false;
  let finalDamage = damageAfterReduction;
  const stadiumPrevents =
    !!stadiumCard &&
    !ignoreStadiumProtection &&
    stadiumPreventsAttackDamage(stadiumCard, {
      defender,
      attacker,
      zoneId: defenderIsActive ? 'active' : 'bench',
    });
  if (prevention?.preventAll || stadiumPrevents) {
    prevented = true;
    finalDamage = 0;
  } else if (prevention?.reduce > 0 || prevention?.reduceHp > 0) {
    // `reduceHp` is already in HP units (the printed "damage is reduced by N",
    // I130); the legacy `reduce` path is counters.
    finalDamage = Math.max(
      0,
      finalDamage - (prevention.reduce || 0) * 10 - (prevention.reduceHp || 0)
    );
  }
  // Design 075 slice 12: a stadium that prevents the damage outright
  // (Neutralization Zone: non-Rule-Box defender vs an opponent's ex/V attacker).
  if (
    !prevented &&
    finalDamage > 0 &&
    defenderIsActive &&
    stadiumPreventsActiveDamageFor(stadiumCard, { attacker, defender })
  ) {
    prevented = true;
    finalDamage = 0;
  }
  // Deflector: the damage the Pokémon takes, halved and rounded down to the nearest 10.
  if (defenderEffects.some((m) => m.kind === 'incomingHalve')) finalDamage = Math.floor(finalDamage / 20) * 10;
  // WotC Powers that change the damage after Weakness and Resistance (Invisible Wall, Kabuto
  // Armor, Relaxing Scent, …): read by the caller (ability-combat.mjs abilityLegacyDamageModifiers).
  if (!prevented && !ignoreDefenderEffects && abilityPrevention?.legacyModifiers?.length) {
    const before = finalDamage;
    finalDamage = applyLegacyDamageModifiers(finalDamage, abilityPrevention.legacyModifiers);
    if (before > 0 && finalDamage === 0) prevented = true;
  }
  const markerPrevents = defenderEffects.some(
    (m) =>
      m.kind === 'incomingPrevent' &&
      incomingApplies(m) &&
      (m.maxDamage == null || finalDamage <= m.maxDamage) &&
      (m.minDamage == null || finalDamage >= m.minDamage)
  );
  if (!prevented && markerPrevents) {
    prevented = true;
    finalDamage = 0;
  }

  return {
    total: finalDamage,
    base,
    attackerBonus: attackerBonus + stadiumBonus + outgoingBonusAfterWR,
    specialEnergyBonus: specialEnergyBonus + specialEnergyBonusAfterWR,
    specialEnergyPenalty: specialEnergyPenalty + specialEnergyPenaltyAfterWR,
    abilityBonus: ignoreAttackerBoosts ? 0 : (abilityBonusBeforeWR || 0) + abilityBonusAfterWRApplied,
    abilityReduction:
      (abilityReductionBeforeWR || 0) + (abilityReductionAfterWR || 0),
    multiplier,
    flat,
    resistance,
    stadiumReduction,
    specialEnergyReduction: specialEnergyReduction + specialEnergyReductionBeforeWR,
    reduced,
    prevented,
  };
}
    
    // Expand attached-energy entries into a flat pool of provided types.
    // Entries may be plain type strings (legacy) or `{ type, family }`
    // objects (taxonomy §F): a `double` family energy provides 2 of its
    // printed type; `double-colorless` provides 2 Colorless (any 2 symbols).
    //
    // 'Wildcard' is a distinct pool token from 'Colorless': it marks a genuine
    // any-type special energy (Prism/Stellar Energy — real cards whose ruling is
    // "provides any type of Energy"), which energy-effects.mjs's effectiveEnergyType
    // represents as `{ type: 'Colorless', family: 'attach-type' }` since it has no
    // fixed type of its own. That representation is otherwise indistinguishable
    // from a plain Colorless Energy card, which — unlike Prism/Stellar — can only
    // ever pay a Colorless cost symbol. Re-tag it here so canPayAttackCost can
    // still tell the two apart.
    export function expandEnergyEntries(attachedEnergies = []) {
      const pool = [];
      for (const entry of attachedEnergies) {
        const type = typeof entry === 'string' ? entry : entry?.type;
        const family = typeof entry === 'string' ? 'basic' : entry?.family || 'basic';
        if (!type) continue;
        if (Array.isArray(entry?.provides)) {
          // Parsed special-Energy provision (energy-effects rewriteEnergyDescriptor);
          // empty when its condition fails (Shield Energy off a {M} Pokémon).
          pool.push(...entry.provides);
        } else if (family === 'double-colorless') {
          pool.push('Colorless', 'Colorless');
        } else if (family === 'double') {
          pool.push(type, type);
        } else if (family === 'attach-type' && type === 'Colorless') {
          pool.push('Wildcard');
        } else if (entry?.dualType) {
          // Holon Research Tower: one Energy that may satisfy either of two
          // types (encoded as "A|B", consumed by `canPayAttackCost`).
          pool.push(`${type}|${entry.dualType}`);
        } else {
          pool.push(type);
        }
      }
      return pool;
    }

    // Energy check: does the attacker have enough attached energy for the cost?
    // `attachedEnergies` entries may be plain type strings or `{ type, family }`
    // objects (see `expandEnergyEntries`). The wildcard direction is one-way, per
    // the real TCG rules: a Colorless cost symbol can be paid by any attached
    // energy, but Colorless-*type* energy itself pays only Colorless cost symbols
    // — it cannot cover a colored (e.g. Fire, Psychic) requirement. A 'Wildcard'
    // pool entry (Prism/Stellar Energy) is the one genuine exception and pays any
    // symbol, colored or Colorless.
    // Pool tokens are plain type strings; a Holon Research Tower unit is "A|B"
    // (satisfies either type, still one Energy). 'Wildcard' pays any symbol.
    const dualMatches = (token, symbol) =>
      typeof token === 'string' &&
      token.includes('|') &&
      token.split('|').includes(symbol);

    // The Darkness type is spelled 'Dark' by some Energy sources (a name guess, Ancient and
    // Obsidian Energy) and 'Darkness' by attack costs and the rest: one type when a cost is paid.
    const costType = (type) => (type === 'Dark' ? 'Darkness' : type);
    const costToken = (token) =>
      typeof token === 'string' ? token.split('|').map(costType).join('|') : token;

    /**
     * The two types of a hybrid cost symbol (custom sets: "Fire|Water", printed as one circle cut
     * on the diagonal), or null for a plain symbol. One Energy of either type pays it. Two
     * different types, neither Colorless (the custom-set schema's HYBRID_COST_SEPARATOR rule).
     */
    export function hybridCostTypes(symbol) {
      if (typeof symbol !== 'string' || !symbol.includes('|')) return null;
      const parts = symbol.split('|').map((part) => costType(part.trim()));
      if (parts.length !== 2 || !parts[0] || !parts[1] || parts[0] === parts[1]) return null;
      return parts.includes('Colorless') ? null : parts;
    }

    export function canPayAttackCost(attachedEnergies = [], cost = []) {
      const pool = expandEnergyEntries(attachedEnergies).map(costToken);
      // Colored symbols are paid first whatever the cost's listed order; any Energy left over
      // (including Wildcard/dual) pays a Colorless symbol. Each colored symbol lists the types that
      // pay it: one, or two for a hybrid symbol.
      let colorless = 0;
      const colored = [];
      for (const printedSymbol of cost) {
        const hybrid = hybridCostTypes(printedSymbol);
        const symbol = hybrid ? null : costType(printedSymbol);
        if (symbol === 'Colorless') colorless += 1;
        else colored.push(hybrid || [symbol]);
      }
      if (pool.length < colored.length + colorless) return false;
      // Hybrid symbols and dual/Wildcard units can pair up several ways, so a first-fit choice can
      // spend the one Energy a later symbol needed (cost Fire|Water + Fire, Fire and Water attached).
      // Match symbols to units as a bipartite matching instead (augmenting paths); every unit left
      // over pays Colorless, so a full matching plus the count above is the whole check.
      const pays = (token, types) =>
        token === 'Wildcard' || types.some((type) => token === type || dualMatches(token, type));
      const owner = new Array(pool.length).fill(-1);
      const assign = (i, seen) => {
        for (let k = 0; k < pool.length; k++) {
          if (seen[k] || !pays(pool[k], colored[i])) continue;
          seen[k] = true;
          if (owner[k] === -1 || assign(owner[k], seen)) {
            owner[k] = i;
            return true;
          }
        }
        return false;
      };
      return colored.every((_, i) => assign(i, new Array(pool.length).fill(false)));
    }
    
    // Full attack flow. Returns a result object for the UI to announce.
    export async function executeAttack({ attacker, defender, attack, attackIndex, damageApplier, prizeTaker }) {
      // 1. cost check
      const energies = attacker.attachedEnergies || [];
      if (!canPayAttackCost(energies, attack.cost)) {
        return { ok: false, reason: 'Not enough energy attached.' };
      }
    
      // 2. compute damage with weakness/resistance
      const dmg = computeAttackDamage(attacker, defender, attack);
    
      // 3. apply
      const newTotal = (defender.currentDamage || 0) + dmg.total;
      damageApplier?.(newTotal);
    
      markAttacked(rulesState.turnPlayer);
    
      // KO threshold uses effective HP (stadium + tool HP modifiers apply).
      const koHp =
        defender.hp != null
          ? effectiveHp(defender.hp, defender?.user, defender, defender.zoneCards)
          : 0;
      const ko = koHp > 0 && newTotal >= koHp;
      return {
        ok: true,
        damage: dmg.total,
        breakdown: dmg,
        ko,
        koHp,
      };
    }
    