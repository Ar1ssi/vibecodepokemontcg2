/**
 * @file Attack damage placement: bench damage and Thorns, attack target clauses and options, flat
 * and Active-target damage, retaliation, applyAttackTargets. Split out of reduce.mjs (design 073 B,
 * I250); reduce.mjs stays the public entry.
 */

import { findCard } from '../state.mjs';
import { computeAttackDamage } from '../rules/attack-engine.mjs';
import {
  attackTargetClause, ownTargetClause, opponentCounterClause, ownBenchDamage,
} from '../rules/damage-parser.mjs';
import { attachedTrainerDamageReduction } from '../rules/legacy-attached-trainer.mjs';
import { applyLegacyDamageModifiers } from '../rules/legacy-power-wording.mjs';
import { countUnit, normalizeUnit } from '../rules/scaling-count.mjs';
import { stadiumPreventsBenchEffectsFor, stadiumBlocksBenchCountersFor } from '../rules/stadium-effects.mjs';
import { prizesTakenBy } from '../formats.mjs';
import { buildServerAttackContext } from '../rules/attack-damage-context.mjs';
import { evaluateToolKoPrevention, isExCard, isTeraCard, attackerTypes, TYPE_LETTER } from '../rules/tool-combat.mjs';
import { cardAbilityText } from '../rules/ability-executors.mjs';
import { activeOf, isAttached, isRoot, topPokemonCard } from '../pokemon-in-play.mjs';
import {
  abilityDamageBonus, abilityDamageReductionScoped, abilityDamagePrevention, abilityLegacyDamageModifiers, isTeamWideDamageShield,
  abilityPreventsAttackEffects, sideContextFor, powersOffActive, abilityWeaknessOverride,
  abilityIgnoresDefenderEffects, abilityExtraTypes, isAbilitySuppressed,
  abilityIgnoresResistance, abilityIgnoresWeakness, abilityIgnoresDefenderAbilities, abilityIgnoresAttackerBoosts, abilityFlipPreventsAttackDamage, abilityDisguiseHolds,
  abilityEnergyAttackerShield, healBlockedByAbility, benchShieldTypeLetters, stadiumEffectsPrevented,
  abilityRetreatCostDamageBonus,
  abilityDamageMultiplier,
} from '../rules/ability-combat.mjs';
import { serverEnergyDescriptor } from '../rules/server-energy.mjs';
import {
  stadiumBlocksHealing, stadiumPreventsAttackDamage, stadiumAttackDamageReductionFor,
} from '../rules/stadium-effects.mjs';
import { isEnergy } from '../cards.mjs';
import { getEnergyValue } from '../rules/retreat.mjs';
import { computeEffectiveRetreatCost } from './retreat.mjs';
import { hasCondition, addConditionInPlay } from '../rules/special-conditions.mjs';
import { flipCoin } from '../rng.mjs';import { abilityEffectPrevention, abilityEffectReduction } from '../rules/ability-effects.mjs';
import { parseOnDamageAbilities } from '../rules/ability-triggers.mjs';
import {
  attackerMatchesFilter, liveAttackMarkers, markersPreventEffects, parseDamageImmunity,
} from '../rules/attack-markers.mjs';
import {
  hasSpecialEnergyEffectShield, blocksSpecialEnergyBenchDamage,
} from '../rules/special-energy-parse.mjs';
import { isGxCard, isRuleBoxPokemon, isUltraBeastCard, isVCard } from '../rules/card-classify.mjs';
import {
  discardCardFromPlayerZone, activeAttackMarkers, inPlayView, cardEffectiveHp, abilitySideContext, conditionsUpdatedEvent,
  teamDamageReductionMarkers,
  onlyPokemonInPlay,
} from './shared.mjs';
import { handleKnockout } from './knockout.mjs';

// Groups: 1 "by attacks" (opponent's attacks only unless group 2 follows), 2 "(both yours and your
// opponent's)". Iron Armor (custom set) prints neither: "prevent all damage done to it" stops the
// Pokémon's own side's attacks too.
const SELF_BENCH_SHIELD =
  /as long as this pok[eé]mon is on your bench, prevent all damage done to (?:this pok[eé]mon|it)( by attacks)?(\s*\(both yours and your opponent's\.?\))?/;

const ENERGY_CONDITION_SHIELD =
  /if your opponent's active pok[eé]mon has any \{[a-z]\} energy attached, prevent all damage done to this pok[eé]mon/;

function benchSelfShieldStops(text, ownAttack) {
  const match = SELF_BENCH_SHIELD.exec(text);
  return Boolean(match) && (!ownAttack || !match[1] || Boolean(match[2]));
}

/**
 * Bench damage after the attacking Pokémon's own markers: next-turn bonuses for this attack
 * and "this Pokémon's attacks do N less damage" (a reduction aimed at one Pokémon only counts
 * against that one).
 */
function benchDamageAfterAttackerMarkers(draft, { attackerPlayerId, attackName, victim, dealt }) {
  const attacker = activeOf(draft.players[attackerPlayerId]);
  if (!attacker) return dealt;
  const markers = activeAttackMarkers(draft, attackerPlayerId, attacker);
  const name = String(attackName || '').toLowerCase();
  const sum = (pick) => markers.reduce((total, m) => total + (pick(m) ? m.amount || 0 : 0), 0);
  const bonus = sum((m) => m.kind === 'nextTurnBonus' && (m.attackName == null || m.attackName === name));
  const reduction = sum((m) => m.kind === 'outgoingReduce' && (!m.toSource || m.sourceId === victim.instanceId));
  return Math.max(0, dealt + bonus - reduction);
}

/**
 * Applies damage to one benched Pokémon: counters, event, and KO through handleKnockout
 * (so the prize entitlement stays server-granted, D43).
 */
export function damageBenchedPokemon(
  draft,
  {
    victim,
    victimPlayerId,
    attackerPlayerId,
    attackName,
    dealt,
    auto,
    ownAttack = false,
    countersPlaced = false,
    ignoreDefenderEffects = false,
    // The caller already read the defending side's Abilities into `dealt` (Alpha Rage's
    // controlled attack, with the controlled Pokémon as the attacker).
    abilityShieldsApplied = false,
    activeRng = null,
    events,
  }
) {
  if (dealt <= 0) return;

  // Sky Pillar (design 075 slice 12): no attack effect — damage included — lands on
  // Benched Pokémon. Battle Cage lets attack damage through (only counters are blocked).
  // A side under Dragonite ex Not For You reads no Stadium.
  const benchStadium = stadiumEffectsPrevented(draft, victimPlayerId) ? null : draft.stadium?.card || draft.stadium || null;
  if (!ownAttack && stadiumPreventsBenchEffectsFor(benchStadium)) return;
  if (countersPlaced && stadiumBlocksBenchCountersFor(benchStadium)) return;

  // Effects on the attacking Pokémon change all of its attack's damage, Bench included
  // (design 075 slice 18): Feather Dance's +40 (compendium 437), Moonblast's −30 (1822).
  if (!countersPlaced && !ownAttack) {
    dealt = benchDamageAfterAttackerMarkers(draft, { attackerPlayerId, attackName, victim, dealt });
    if (dealt <= 0) {
      events.push({ type: 'damagePrevented', instanceId: victim.instanceId, attackName, reason: 'attacker-reduction' });
      return;
    }
  }

  // Transparent Walls gym2-125: "prevent all damage from attacks done to your Benched Pokémon"
  // until the end of the opponent's next turn (counters an attack places are not damage).
  const wallsUntil = draft.players[victimPlayerId]?.benchAttackShieldUntilTurn || 0;
  if (!countersPlaced && wallsUntil >= (draft.turn?.number || 1)) {
    events.push({ type: 'damagePrevented', instanceId: victim.instanceId, attackName, reason: 'trainer-bench-shield' });
    return;
  }

  // Mountain Ring / Sky Pillar / Neutralization Zone: a Stadium that prevents attack damage to
  // Benched Pokémon; "take N less damage" Stadiums (Full Metal Lab) reduce it. Counters are not damage.
  if (benchStadium && !countersPlaced) {
    const benchView = inPlayView(draft, victim) || victim;
    const striker = activeOf(draft.players[attackerPlayerId]);
    if (
      stadiumPreventsAttackDamage(benchStadium, {
        defender: benchView,
        attacker: striker ? inPlayView(draft, striker) : null,
        zoneId: 'bench',
        ownAttack,
      })
    ) {
      events.push({ type: 'damagePrevented', instanceId: victim.instanceId, attackName, reason: 'stadium' });
      return;
    }
    const strikerZone = (draft.players[attackerPlayerId]?.zones?.active || []);
    const stadiumCut = ownAttack
      ? 0
      : stadiumAttackDamageReductionFor(benchStadium, benchView, {
          attacker: striker,
          attackerZoneCards: strikerZone,
          defenderZoneCards: draft.players[victimPlayerId]?.zones?.bench || [],
        });
    if (stadiumCut > 0) {
      dealt = Math.max(0, dealt - stadiumCut);
      if (dealt === 0) {
        events.push({ type: 'damagePrevented', instanceId: victim.instanceId, attackName, reason: 'stadium' });
        return;
      }
    }
  }

  // Fantina / Jasmine's Gaze: "all of your Pokémon take N less damage" reaches the Bench too.
  if (!ownAttack && !countersPlaced) {
    const striker = activeOf(draft.players[attackerPlayerId]);
    const strikerView = striker ? inPlayView(draft, striker) : null;
    const teamCut = teamDamageReductionMarkers(draft, victimPlayerId, victim)
      .filter((marker) => attackerMatchesFilter(marker.filter, strikerView))
      .reduce((sum, marker) => sum + marker.amount, 0);
    if (teamCut > 0) {
      dealt = Math.max(0, dealt - teamCut);
      if (dealt === 0) {
        events.push({ type: 'damagePrevented', instanceId: victim.instanceId, attackName, reason: 'trainer-team-reduction' });
        return;
      }
    }
  }
  // A used timed Ability effect (Dummy Doll / Stance / Shield Star) follows the
  // Pokémon and the whole side (design 075 slice 3; rulings 256, 1913): damage
  // is prevented by either wording; counters are an effect, so only the
  // damage-AND-effects wording stops them.
  const victimEffects = draft.players[victimPlayerId]?.abilityEffects || [];
  const timedShield = abilityEffectPrevention(victimEffects, victim.instanceId, draft.turn?.number);
  if (!countersPlaced && timedShield.preventAll) {
    events.push({ type: 'damagePrevented', instanceId: victim.instanceId, attackName, reason: 'ability-effect' });
    return;
  }
  if (countersPlaced && timedShield.preventEffects) {
    events.push({ type: 'damagePrevented', instanceId: victim.instanceId, attackName, reason: 'ability-effect' });
    return;
  }
  const timedReduction = countersPlaced
    ? { beforeWR: 0, afterWR: 0 }
    : abilityEffectReduction(victimEffects, draft.turn?.number);
  if (timedReduction.beforeWR || timedReduction.afterWR) {
    dealt = Math.max(0, dealt - timedReduction.beforeWR - timedReduction.afterWR);
    if (dealt <= 0) {
      events.push({ type: 'damagePrevented', instanceId: victim.instanceId, attackName, reason: 'ability-effect' });
      return;
    }
  }

  // Damage COUNTERS are not damage (compendium 1816, 320, 901): every shield below
  // prevents damage only, so none of them stops an attack that places counters.
  // Only counterEffectShielded (effects) can still apply.

  // Check Tera bench damage immunity ("Tera: As long as this Pokémon is on your Bench, prevent all damage done to this Pokémon by attacks")
  // The Tera rule is printed on the top card: an evolved Tera Pokémon ex's Basic is not Tera.
  if (!countersPlaced && isTeraCard(inPlayView(draft, victim) || victim)) {
    events.push({
      type: 'damagePrevented',
      instanceId: victim.instanceId,
      attackName,
      reason: 'tera-bench',
    });
    return;
  }

  // The same clause printed as the victim's own Ability (Antique Plume Fossil WHT 079
  // Plume Protection).
  const victimView = inPlayView(draft, victim);
  if (
    !countersPlaced &&
    benchSelfShieldStops(cardAbilityText(victimView), ownAttack) &&
    !isAbilitySuppressed(victimView, abilitySideContext(draft, victimPlayerId))
  ) {
    events.push({ type: 'damagePrevented', instanceId: victim.instanceId, attackName, reason: 'bench-self-shield' });
    return;
  }

  // Orthworm Earth Eater (custom set): the shield that holds while the attacker has {F} Energy
  // attached covers the holder on the Bench too.
  const striker = activeOf(draft.players[attackerPlayerId]);
  if (
    !ownAttack &&
    striker &&
    ENERGY_CONDITION_SHIELD.test(cardAbilityText(victimView)) &&
    abilityDamagePrevention(victimView, inPlayView(draft, striker) || striker, {
      ...abilitySideContext(draft, victimPlayerId),
      zone: 'bench',
      isActive: false,
      attackerIsActive: true,
    }).preventAll
  ) {
    events.push({ type: 'damagePrevented', instanceId: victim.instanceId, attackName, reason: 'ability' });
    return;
  }

  // Check team bench protection abilities (e.g. Manaphy Wave Veil)
  const victimBench = draft.players[victimPlayerId]?.zones?.bench || [];
  const victimActive = draft.players[victimPlayerId]?.zones?.active || [];
  // Shadowy Darkness Energy (audit SE5): its benched {D} host takes no attack damage.
  if (
    !countersPlaced &&
    !ownAttack &&
    blocksSpecialEnergyBenchDamage(inPlayView(draft, victim), 'bench', victimBench, draft.stadium)
  ) {
    events.push({
      type: 'damagePrevented',
      instanceId: victim.instanceId,
      attackName,
      reason: 'special-energy-bench',
    });
    return;
  }
  if (countersPlaced && !ownAttack && counterEffectShielded(draft, victim, victimBench)) {
    events.push({ type: 'damagePrevented', instanceId: victim.instanceId, attackName, reason: 'special-energy-effect' });
    return;
  }
  // Bench shields stop the opponent's attacks, not the attacker's own recoil.
  // "…done to your Benched {D} Pokémon" (Umbreon Dark Shield) covers only Benched Pokémon of that type.
  const victimTypes = attackerTypes(inPlayView(draft, victim) || victim);
  // Each stack is read through its top card: the Ability lives on the Evolution, which is attached to the Basic.
  const benchProtected = !countersPlaced && !ownAttack && [victimActive, victimBench].some((zone) => zone.some((root) => {
    if (isAttached(root)) return false;
    const c = topPokemonCard(zone, root);
    const letters = benchShieldTypeLetters(
      cardAbilityText(c) || String(c?.ability?.text ?? c?.abilityText ?? c?.text ?? c?.effect ?? '')
    );
    if (!letters) return false;
    // A locked holder (Path to the Peak, Garbotoxin) grants no shield.
    if (isAbilitySuppressed(inPlayView(draft, root) || c, abilitySideContext(draft, victimPlayerId))) return false;
    const wanted = letters.map((letter) => TYPE_LETTER[letter]).filter(Boolean);
    return wanted.length === 0 || wanted.some((ty) => victimTypes.includes(ty));
  }));
  if (benchProtected) {
    events.push({
      type: 'damagePrevented',
      instanceId: victim.instanceId,
      attackName,
      reason: 'bench-shield',
    });
    return;
  }
  if (
    !countersPlaced &&
    !ownAttack &&
    (sideMarkerPrevents(draft, victimPlayerId, attackerPlayerId) ||
      benchMarkerPrevents(draft, victim, victimBench, attackerPlayerId))
  ) {
    events.push({
      type: 'damagePrevented',
      instanceId: victim.instanceId,
      attackName,
      reason: 'attack-marker',
    });
    return;
  }

  if (!ownAttack && !countersPlaced && !ignoreDefenderEffects && !abilityShieldsApplied) {
    dealt = benchAbilityShieldedDamage(draft, { victim, victimPlayerId, attackerPlayerId, dealt });
    if (dealt <= 0) {
      events.push({ type: 'damagePrevented', instanceId: victim.instanceId, attackName, reason: 'ability' });
      return;
    }
  }

  // Defender (base1-80) on a Benched Pokémon: "Damage done to that Pokémon by attacks is reduced
  // by 20". Counters placed are not damage. Damage "isn't affected by … Pokémon Powers, or any
  // other effects on the Defending Pokémon" (Feint Attack) skips Defender and the WotC Powers.
  const legacyApplies = !countersPlaced && !ignoreDefenderEffects;
  const attachedReduction = legacyApplies ? attachedTrainerDamageReduction(victimBench, victim) : 0;
  if (attachedReduction > 0) {
    dealt = Math.max(0, dealt - attachedReduction);
    if (dealt === 0) {
      events.push({ type: 'damagePrevented', instanceId: victim.instanceId, attackName, reason: 'attached-trainer' });
      return;
    }
  }
  if (legacyApplies) {
    dealt = legacyModifiedDamage(draft, { victim, victimPlayerId, amount: dealt });
    if (dealt <= 0) {
      events.push({ type: 'damagePrevented', instanceId: victim.instanceId, attackName, reason: 'ability' });
      return;
    }
  }

  if (!countersPlaced && holderShieldPreventsDamage(draft, victim, victimPlayerId, activeRng, events)) {
    events.push({ type: 'damagePrevented', instanceId: victim.instanceId, attackName, reason: 'infiltrator' });
    return;
  }

  // Mega Zeraora ex Volt Absorb: a Benched holder heals instead of taking the attack's damage.
  if (!ownAttack && !countersPlaced) {
    const striker = activeOf(draft.players[attackerPlayerId]);
    if (striker && energyAttackerShieldPrevents(draft, victim, victimPlayerId, striker, attackerPlayerId, events, true)) {
      events.push({ type: 'damagePrevented', instanceId: victim.instanceId, attackName, reason: 'ability' });
      return;
    }
  }

  // Read before the damage lands: the holder may be Knocked Out by it.
  const strikesBack =
    !ownAttack && !countersPlaced ? benchedThornsCounters(draft, victimView, victimPlayerId) : 0;
  const prevDamage = victim.damage || 0;
  const koHp = cardEffectiveHp(draft, victim, victimPlayerId);
  const wouldKo = koHp > 0 && prevDamage + dealt >= koHp;

  if (wouldKo) {
    const koEval = evaluateToolKoPrevention(victim, victimBench, {
      currentDamage: prevDamage,
      incomingDamage: dealt,
      baseHp: koHp,
      stadium: draft.stadium,
      inHp: true,
      onlyPokemonInPlay: onlyPokemonInPlay(draft, victimPlayerId),
      // Without an RNG (non-attack callers) Focus Band cannot flip, so it never prevents.
      ...(activeRng && { flipCoin: () => (activeRng.next() < 0.5 ? 'heads' : 'tails') }),
    });
    if (koEval.coinFace) {
      events.push({ type: 'coinFlipped', playerId: victimPlayerId, face: koEval.coinFace });
    }
    if (koEval.prevented) {
      victim.damage = koEval.totalDamage;
      events.push({
        type: 'damageUpdated',
        instanceId: victim.instanceId,
        damage: victim.damage,
        dealt,
      });
      events.push({
        type: 'koPrevented',
        instanceId: victim.instanceId,
        tool: koEval.tool,
        surviveHp: koEval.surviveHp,
      });
      if (koEval.discardOnUse && koEval.toolCard) {
        discardCardFromPlayerZone(
          draft,
          koEval.toolCard.instanceId,
          victimPlayerId
        );
      }
      thornsOnBenchDamage(draft, { counters: strikesBack, victimPlayerId, attackerPlayerId, activeRng, events });
      return;
    }
  }

  victim.damage = prevDamage + dealt;
  // Counter ("damaged by an attack during your opponent's last turn … that much more damage")
  // counts damage taken on the Bench too (design 075 slice 20, compendium 384).
  if (!countersPlaced && !ownAttack) victim.attackDamageTaken = { turn: Number(draft.turn?.number) || 1, amount: dealt };
  events.push({
    type: 'damageUpdated',
    instanceId: victim.instanceId,
    damage: victim.damage,
    dealt,
  });
  events.push({
    type: 'benchDamaged',
    instanceId: victim.instanceId,
    playerId: victimPlayerId,
    attackerPlayerId,
    attackName,
    dealt,
    auto: Boolean(auto),
  });

  if (koHp > 0 && victim.damage >= koHp) {
    queueOrSettleKnockout(draft, {
      victimPlayerId,
      attackerPlayerId,
      victim,
      events,
      byAttack: true,
      byDamage: !countersPlaced,
    });
  }
  thornsOnBenchDamage(draft, { counters: strikesBack, victimPlayerId, attackerPlayerId, activeRng, events });
}

/**
 * Palossand Water Compaction: an attacker carrying the printed Energy deals no damage and the holder
 * heals. Returns true when the attack's damage to `victim` is prevented.
 */
export function energyAttackerShieldPrevents(draft, victim, victimPlayerId, attacker, attackerPlayerId, events, benched = false) {
  const victimView = inPlayView(draft, victim);
  const heal = energyAttackerShieldHeal(draft, victim, victimPlayerId, attacker, attackerPlayerId, benched);
  if (heal == null) return false;
  const before = victim.damage || 0;
  if (before > 0 && !stadiumBlocksHealing(draft.stadium) && !healBlockedByAbility(draft, victim)) {
    victim.damage = Math.max(0, before - heal);
    events.push({ type: 'damageUpdated', instanceId: victim.instanceId, damage: victim.damage, healed: before - victim.damage, source: victimView.name });
  }
  return true;
}

// Palossand Water Compaction's read, without the heal: the amount it heals when the attacker's
// Energy trips it (it then prevents the damage), else null.
export function energyAttackerShieldHeal(draft, victim, victimPlayerId, attacker, attackerPlayerId, benched = false) {
  const attackerZones = draft.players[attackerPlayerId]?.zones || {};
  const types = [...(attackerZones.active || []), ...(attackerZones.bench || [])]
    .filter((c) => c.attachedTo === attacker?.instanceId && isEnergy(c))
    .map((c) => String(serverEnergyDescriptor(c).type || ''));
  // Volt Absorb reads the attacker's types as they stand (Plasma Fists makes the Active a {L} Pokémon).
  const attackerTypeWords = attacker ? attackerTypes(inPlayView(draft, attacker) || attacker) : [];
  return abilityEnergyAttackerShield(
    inPlayView(draft, victim),
    types,
    { ...abilitySideContext(draft, victimPlayerId), benched },
    attackerTypeWords
  );
}

/**
 * The holder-Ability prevention holderShieldPreventsDamage would apply, read without flipping or
 * marking anything: 'prevented' (Disguise holds), 'coin' (Infiltrator flips) or null.
 */
export function holderShieldRead(draft, victim, victimPlayerId) {
  const victimView = inPlayView(draft, victim);
  const side = abilitySideContext(draft, victimPlayerId);
  if (abilityDisguiseHolds(victimView, side)) return 'prevented';
  return abilityFlipPreventsAttackDamage(victimView, side) ? 'coin' : null;
}

// The Energy units attached to `attacker` (a Double Colorless counts 2): the count the attack phase
// stamps as `attackEnergyCount` for the "attacker with N or fewer Energy" filters.
export function attackEnergyUnits(draft, attacker) {
  const ref = attacker ? findCard(draft, attacker.instanceId) : null;
  if (!ref) return null;
  return (ref.player.zones[ref.zoneId] || [])
    .filter((c) => c.attachedTo === attacker.instanceId && isEnergy(c))
    .reduce((sum, c) => sum + getEnergyValue(c), 0);
}

/**
 * A holder's own Ability stopping attack damage to it: Mimikyu ex Disguise (the first hit since it
 * came into play) or Dragapult Infiltrator (heads on the flip). Returns true when the damage is
 * prevented. Without an RNG nothing flips, so Infiltrator prevents nothing.
 */
export function holderShieldPreventsDamage(draft, victim, victimPlayerId, activeRng, events) {
  const victimView = inPlayView(draft, victim);
  if (abilityDisguiseHolds(victimView, abilitySideContext(draft, victimPlayerId))) {
    victim.disguiseUsed = true;
    return true;
  }
  if (!activeRng) return false;
  if (!abilityFlipPreventsAttackDamage(victimView, abilitySideContext(draft, victimPlayerId))) return false;
  const face = flipCoin(activeRng);
  events.push({ type: 'coinFlipped', playerId: victimPlayerId, face, source: 'Infiltrator' });
  return face === 'heads';
}

// Machamp Strikes Back [Base Set 8], read as "If this Pokémon is damaged by an attack from your
// opponent's Pokémon (even if this Pokémon is Knocked Out), put N damage counters on the Attacking
// Pokémon." (legacy-power-wording.mjs): no position clause, so a Benched holder hit by an attack
// strikes back too. Only that exact sentence: other thorns wordings name the Active Spot.
const UNPOSITIONED_THORNS =
  /^if this pokémon is damaged by an attack from your opponent's pokémon \(even if this pokémon is knocked out\), put (\d+) damage counters? on the attacking pokémon\.(?: |$)/;

function benchedThornsCounters(draft, victimView, victimPlayerId) {
  if (!UNPOSITIONED_THORNS.test(cardAbilityText(victimView))) return 0;
  const thorns = parseOnDamageAbilities(victimView, { ...abilitySideContext(draft, victimPlayerId), isActive: false });
  return thorns?.count > 0 ? thorns.count : 0;
}

function thornsOnBenchDamage(draft, { counters, victimPlayerId, attackerPlayerId, activeRng, events }) {
  if (!(counters > 0)) return;
  const attacker = activeOf(draft.players[attackerPlayerId]);
  if (!attacker) return;
  attacker.damage = (attacker.damage || 0) + counters * 10;
  events.push({
    type: 'damageUpdated',
    instanceId: attacker.instanceId,
    damage: attacker.damage,
    dealt: counters * 10,
    reason: 'thorns',
  });
  const koHp = cardEffectiveHp(draft, attacker, attackerPlayerId);
  if (koHp > 0 && attacker.damage >= koHp) {
    handleKnockout(draft, {
      victimPlayerId: attackerPlayerId,
      attackerPlayerId: victimPlayerId,
      victim: attacker,
      events,
      byAttack: true,
      activeRng,
    });
  }
}

// Mist / Rocky / Wash / Wonder Energy: damage counters an opponent's attack places are an
// effect of that attack, not damage, so the effect shield stops them (review of audit SE5).
// An `effectPrevent` marker (Jirachi-GX Star Shield-GX) stops them too.
function counterEffectShielded(draft, victim, zoneCards) {
  if (hasSpecialEnergyEffectShield(inPlayView(draft, victim), zoneCards, draft.stadium)) return true;
  const ref = findCard(draft, victim.instanceId);
  const attacker = activeOf(draft.players[draft.turn?.player]);
  const attackerView = attacker ? inPlayView(draft, attacker) : null;
  const markers = ref ? activeAttackMarkers(draft, ref.playerId, victim) : [];
  return markersPreventEffects(markers, attackerView) || abilityEffectShield(draft, ref, attackerView);
}

// An Ability on the defending side ("prevent all effects of attacks used by your opponent's
// Pokémon done to this Pokémon") shielding the Pokémon at `ref`, including a used timed
// Ability's damage-AND-effects wording (design 075 slice 3).
export function abilityEffectShield(draft, ref, attackerView) {
  if (!ref) return false;
  if (abilityPreventsAttackEffects(inPlayView(draft, ref.card), attackerView, sideContextFor(draft, ref.playerId))) {
    return true;
  }
  const ctx = sideContextFor(draft, ref.playerId);
  return abilityEffectPrevention(ctx.abilityEffects, ref.card?.instanceId, ctx.turnNumber).preventEffects;
}

// Chosen-target damage/counters for attacks that let the player pick one or more
// of the opponent's Pokémon (design 017 / D19). Returns a clause, or null.
//   { kind: 'damage'|'counters', amount, count, scope: 'bench'|'any'|'active' }
// 'active' scope is a fixed Active target and is applied without a choice.
export function resolveAttackTargetClause(text, parsed, spread) {
  if (spread > 0) return null;
  const t = String(text || '');
  const counters = opponentCounterClause(t);
  if (counters) {
    if (counters.mode === 'active') {
      return { kind: 'counters', amount: counters.count * 10, count: 1, scope: 'active' };
    }
    // Primal Kyogre ex Origin Pulse (customhb-1342): "For each {W} Energy discarded in this way, you may put 2
    // damage counters on 1 of your opponent's Benched Pokémon." One pick of N counters per counted Energy,
    // each pick on 1 Pokémon and each one declinable (attack-effect.mjs sets the pick count).
    if (/for each \{[a-z]\} energy discarded in this way, you may (?:place|put) \d+ damage counters? on 1 of your opponent's benched pok[ée]mon/i.test(t)) {
      return {
        kind: 'counters',
        amount: counters.count * 10,
        count: 1,
        scope: 'bench',
        distributable: true,
        remaining: 1,
        remainingPerDiscard: 1,
        optionalPicks: true,
      };
    }
    // "put N damage counters on your opponent's Pokémon in any way you like":
    // place them one click at a time, each counter 10 damage, all N must land.
    if (/in any way/i.test(t)) {
      // Homebrew Dragapult ex Phantom Dive: "For each Energy discarded in this way, place 2
      // damage counters …" — the total is N per discarded card (attack-effect.mjs).
      const perDiscard = /for each (?:\{[a-z]\} )?(?:basic )?energy (?:cards? )?discarded in this way, (?:place|put) \d+ damage counters?/i.test(t);
      return {
        kind: 'counters',
        amount: 10,
        count: 1,
        scope: counters.scope || 'any',
        distributable: true,
        remaining: counters.count,
        ...(perDiscard ? { remainingPerDiscard: counters.count } : {}),
      };
    }
    return {
      kind: 'counters',
      amount: counters.count * 10,
      count: counters.mode === 'multi' ? counters.targets : 1,
      scope: counters.scope || 'any',
    };
  }
  const damage = attackTargetClause(t);
  if (damage) {
    // Raichu ex Power Short: "If that Pokémon has Poké-Powers, this attack does 30 damage plus
    // 20 more damage" — a bonus read on each chosen target.
    const targetBonus =
      /if that pok[ée]mon has (poké-powers|poké-bodies|an ability), this attack does \d+ damage plus (\d+) more damage/i.exec(
        t.replace(/[‘’]/g, "'")
      );
    return {
      kind: 'damage',
      amount: damage.amount,
      ...(targetBonus
        ? {
            targetBonus: {
              abilityKind: /power/i.test(targetBonus[1]) ? 'power' : /bod/i.test(targetBonus[1]) ? 'body' : 'ability',
              amount: Number(targetBonus[2]),
            },
          }
        : {}),
      count: damage.count,
      scope: damage.scope,
      ...(damage.filter ? { filter: damage.filter } : {}),
      ...(damage.distributable ? { distributable: true, remaining: damage.remaining } : {}),
      ...(damage.countFromEnergy ? { countFromEnergy: damage.countFromEnergy } : {}),
      ...(damage.upTo ? { upTo: true } : {}),
      ...(damage.chooser ? { chooser: damage.chooser } : {}),
      ...(damage.amountPerEnergy ? { amountPerEnergy: true } : {}),
      ...(damage.amountPerEnergyType ? { amountPerEnergyType: damage.amountPerEnergyType } : {}),
      ...(damage.remainingFromDiscard ? { remainingFromDiscard: true } : {}),
      // Attack damage to the Active applies Weakness/Resistance unless the text
      // waives it for every target ("... for Benched Pokémon" waives only those;
      // Arboliva ex: "This damage isn't affected by Weakness or Resistance").
      activeWR:
        !/don't apply weakness and resistance(?! for benched)/i.test(t) &&
        !/this damage isn't affected by weakness or resistance/i.test(t.replace(/[‘’]/g, "'")),
      immunity: parseDamageImmunity(t),
    };
  }
  // Damage to each of your own Benched Pokémon (Aggron Seismic Rift) is no opponent snipe.
  if (parsed?.bench > 0 && ownBenchDamage(t) !== parsed.bench) {
    return { kind: 'damage', amount: parsed.bench, count: 1, scope: 'bench' };
  }
  return ownTargetClause(t);
}

// Candidate filters a printed target description names (damage-parser.mjs attackTargetClause).
const TARGET_FILTERS = {
  damaged: (view) => (view?.damage || 0) > 0,
  gxOrEx: (view) => isGxCard(view) || /-EX$/.test(String(view?.name || '')),
  lvx: (view) => /\bLV\.X\b/i.test(String(view?.name || '')),
  v: isVCard,
  ruleBox: isRuleBoxPokemon,
};

/** In-play roots a chosen-target clause may pick: the opponent's, or the attacker's own. */
export function attackTargetOptions(draft, defenderPlayerId, scope, filter = null) {
  const player = draft.players[defenderPlayerId];
  const active = (player?.zones?.active || []).filter(isRoot);
  const bench = (player?.zones?.bench || []).filter(isRoot);
  const roots = scope === 'bench' ? bench : scope === 'active' ? active : [...active, ...bench];
  const keep = TARGET_FILTERS[filter];
  return keep ? roots.filter((root) => keep(inPlayView(draft, root))) : roots;
}

// Printed units of a chosen-target damage clause: "does 50 damage to 1 of your opponent's Pokémon
// for each of your Beedrill V in play" and "does 40 damage times the number of Beedrill you have in
// play to 1 of your opponent's Pokémon".
const CHOSEN_TARGET_PER_UNIT = [
  /damage to \d+ of your opponent's [^.(]*? for each ([^.(]+)/i,
  /damage times the (?:amount|number) of ([^.(]+?) to \d+ of your opponent's/i,
];

/**
 * The board count a chosen-target damage clause multiplies by. Null when the printed clause has no
 * per-unit count or the unit is unread.
 */
export function chosenTargetPerUnitCount(draft, text, { attackerPlayerId, defenderPlayerId, attacker, defender, attackerView, attack }) {
  const normalized = String(text || '').replace(/[‘’]/g, "'");
  const unit = CHOSEN_TARGET_PER_UNIT.map((re) => re.exec(normalized)?.[1]).find(Boolean);
  if (!unit) return null;
  const ctx = buildServerAttackContext(draft, {
    attackerPlayerId,
    defenderPlayerId,
    attacker,
    defender,
    attackerView,
    attack,
    defenderView: defender ? inPlayView(draft, defender) : null,
  });
  return countUnit(normalizeUnit(unit, attackerView?.name || attacker?.name), ctx);
}

/**
 * A computed counter clause (damage-parser.mjs computedCounterClause) as a counters target:
 * the count read from the board, capped, on the Defending Pokémon or 1 chosen Pokémon.
 * Null when the unit cannot be read or the count is 0.
 */
export function computedCounterTarget(draft, clause, { attackerPlayerId, defenderPlayerId, attacker, defender, attackerView, attack }) {
  const ctx = buildServerAttackContext(draft, {
    attackerPlayerId,
    defenderPlayerId,
    attacker,
    defender,
    attackerView,
    attack,
    defenderView: defender ? inPlayView(draft, defender) : null,
  });
  const counted = countUnit(normalizeUnit(clause.unit, attackerView?.name || attacker?.name), ctx);
  if (!counted) return null;
  let counters = clause.base + clause.per * counted.count;
  if (clause.cap != null) counters = Math.min(counters, clause.cap);
  if (counters <= 0) return null;
  return { kind: 'counters', amount: counters * 10, count: 1, scope: clause.target === 'active' ? 'active' : 'any' };
}

/** Prompt for one pick of a split clause: a damage counter, or one hit of a repeated choice. */
export function distributedPrompt(attackName, clause, left) {
  if (clause.optionalPicks) {
    return `${attackName}: You may put ${clause.amount / 10} damage counters on 1 of your opponent's Benched Pokémon (${left} left)`;
  }
  return clause.kind === 'counters'
    ? `${attackName}: Place a damage counter (${left} left)`
    : `${attackName}: Choose a Pokémon to take ${clause.amount} damage (${left} left)`;
}


/**
 * Knockouts an attack's damage causes are QUEUED while the attack's effect
 * phase runs (design 075 slice 9, ruling 1925): the attack's own effects
 * finish first, then resolvePendingAttackKos re-checks each victim. Outside
 * the effect phase the knockout settles immediately.
 */
export function queueOrSettleKnockout(draft, ko) {
  if (draft.__attackEffectPhase) {
    if (!Array.isArray(draft.__pendingAttackKos)) draft.__pendingAttackKos = [];
    draft.__pendingAttackKos.push({
      victimPlayerId: ko.victimPlayerId,
      attackerPlayerId: ko.attackerPlayerId,
      victimId: ko.victim.instanceId,
      byDamage: ko.byDamage !== false,
    });
    return;
  }
  handleKnockout(draft, ko);
}

/** Whose Pokémon a chosen-target clause hits: the opponent's, or (`side: 'own'`) the attacker's. */
export const targetPlayerOf = (clause, attackerPlayerId, defenderPlayerId) =>
  clause?.side === 'own' ? attackerPlayerId : defenderPlayerId;

// Flat damage to an Active target: no W/R for counter placement, and the printed
// snipe clause is treated as unmodified. Bench targets go through
// damageBenchedPokemon (Tera/bench-shield guards + KO).
// Attack damage that skips computeAttackDamage (fixed-damage targets, Bench damage, recoil) still
// meets the WotC Powers that change damage after Weakness and Resistance (Invisible Wall, Kabuto
// Armor, Relaxing Scent, Unown D, …). The Attacking Pokémon is the turn player's Active.
export function legacyModifiedDamage(draft, { victim, victimPlayerId, amount }) {
  if (!(amount > 0)) return amount;
  const attacker = activeOf(draft.players[draft.turn?.player]);
  const specs = abilityLegacyDamageModifiers(
    inPlayView(draft, victim),
    attacker ? inPlayView(draft, attacker) : null,
    abilitySideContext(draft, victimPlayerId)
  );
  return applyLegacyDamageModifiers(amount, specs);
}

// Life Orb: "If you did any damage to your opponent's Active Pokémon with this Pokémon, …" is read
// at this turn's Pokémon Checkup, so the stamp is the turn number and never needs clearing.
export function markDamagedOpponentActive(draft, pokemon) {
  if (pokemon) pokemon.damagedOpponentActiveTurn = Number(draft.turn?.number) || 1;
}

// `legacyApplied`: the amount already went through computeAttackDamage, which applies the same
// Powers (or skips them for damage that ignores effects on the Defending Pokémon).
export function applyFlatDamageToTarget(
  draft,
  { ref, amount, attackerPlayerId, countersPlaced = false, legacyApplied = false, events }
) {
  const victim = ref.card;
  if (!victim || amount <= 0) return 0;
  const victimZone = ref.player?.zones?.[ref.zoneId] || [];
  if (countersPlaced && ref.playerId !== attackerPlayerId && counterEffectShielded(draft, victim, victimZone)) {
    events.push({ type: 'damagePrevented', instanceId: victim.instanceId, reason: 'special-energy-effect' });
    return 0;
  }
  if (!countersPlaced && !legacyApplied) {
    amount = legacyModifiedDamage(draft, { victim, victimPlayerId: ref.playerId, amount });
    if (amount <= 0) {
      events.push({ type: 'damagePrevented', instanceId: victim.instanceId, reason: 'ability' });
      return 0;
    }
  }
  victim.damage = (victim.damage || 0) + amount;
  events.push({
    type: 'damageUpdated',
    instanceId: victim.instanceId,
    damage: victim.damage,
    dealt: amount,
  });
  if (!countersPlaced && ref.zoneId === 'active' && ref.playerId !== attackerPlayerId) {
    const tally = (draft.__attackActiveDealt ||= {});
    tally[victim.instanceId] = (tally[victim.instanceId] || 0) + amount;
  }
  const koHp = cardEffectiveHp(draft, victim, ref.playerId);
  if (koHp > 0 && victim.damage >= koHp) {
    queueOrSettleKnockout(draft, {
      victimPlayerId: ref.playerId,
      attackerPlayerId,
      victim,
      events,
      byAttack: true,
      byDamage: !countersPlaced,
    });
  }
  return amount;
}

/**
 * Damage an attack's effect clauses (damage-each, chosen target) did to a Defending Pokémon
 * since the last read, and clears it. "Damaged by an attack" triggers (Rocky Helmet, Spiky
 * Energy) count it with the printed damage (compendium ruling 2371). Damage counters placed
 * by an effect are not damage and are never tallied.
 */
export function takeActiveEffectDealt(draft, instanceId) {
  const tally = draft.__attackActiveDealt;
  const dealt = tally?.[instanceId] || 0;
  if (tally && instanceId in tally) delete tally[instanceId];
  return dealt;
}

// Prize-count inputs computeAttackDamage reads, from the attacking player's side.
export function prizeFlags(draft, attackerPlayerId, defenderPlayerId) {
  const attacker = draft.players[attackerPlayerId];
  const defender = draft.players[defenderPlayerId];
  const attackerPrizesRemaining = (attacker?.zones?.prizes || []).length;
  const defenderPrizesRemaining = (defender?.zones?.prizes || []).length;
  return {
    attackerTrailingPrizes: attackerPrizesRemaining > defenderPrizesRemaining,
    defenderTrailingPrizes: defenderPrizesRemaining > attackerPrizesRemaining,
    attackerPrizesRemaining,
    defenderPrizesRemaining,
    attackerPrizesTaken: prizesTakenBy(draft.players[attackerPlayerId]),
    defenderPrizesTaken: prizesTakenBy(draft.players[defenderPlayerId]),
    attackerDeckFormat: draft.players[attackerPlayerId]?.deckFormat,
    defenderDeckFormat: draft.players[defenderPlayerId]?.deckFormat,
    // Dragonite ex Not For You: a shielded side reads no Stadium in the damage calculation.
    stadiumAttackerShielded: stadiumEffectsPrevented(draft, attackerPlayerId),
    stadiumDefenderShielded: stadiumEffectsPrevented(draft, defenderPlayerId),
  };
}

// Ultra Forest Kartenvoy: for the rest of the turn the player's Ultra Beast
// attacks ignore effects on the opponent's Active Pokémon.
export function trainerIgnoresDefenderEffects(draft, playerId, attacker) {
  const flag = draft.players?.[playerId]?.flags?.ignoreDefenderEffectsTurn;
  if (!flag) return false;
  return !flag.ultraBeast || isUltraBeastCard(attacker);
}

/**
 * An attack's damage to the Defending Pokémon after Weakness, Resistance and every modifier
 * computeAttackDamage applies, with the Ability, Trainer, prize and marker reads the attack
 * reducer feeds it. Pure: the attack phase and the view's damage preview both call it, so the
 * preview cannot drift from the hit.
 *
 * @param {object} draft GameState
 * @param {object} args
 * @param {string} args.playerId the attacking player
 * @param {string} args.defenderPlayerId
 * @param {object} args.attacker the attacking root card
 * @param {object} args.defender the defending root card
 * @param {object} args.attack the attack, its `damage` already scaled by parseAttackDamage
 * @param {number} [args.attackEnergyCount] overrides the attacker's stamped Energy-unit count
 */
export function defendingPokemonDamage(draft, { playerId, defenderPlayerId, attacker, defender, attack, attackEnergyCount }) {
  const defenderView = inPlayView(draft, defender);
  // The preview passes the count the attack phase would stamp, on a copy, so the state stays as is.
  const attackerView =
    attackEnergyCount == null ? inPlayView(draft, attacker) : { ...inPlayView(draft, attacker), attackEnergyCount };
  const attackerZoneCards = draft.players[playerId]?.zones?.active || [];
  const defenderZoneCards = draft.players[defenderPlayerId]?.zones?.active || [];
  const defenderInPlayCards = [
    ...(draft.players[defenderPlayerId]?.zones?.active || []),
    ...(draft.players[defenderPlayerId]?.zones?.bench || []),
  ];
  const immunity = parseDamageImmunity(attack?.text) || {};
  const abilityReads = attackAbilityReads(draft, {
    attacker: attackerView,
    defender: defenderView,
    playerId,
    defenderPlayerId,
  });
  const result = computeAttackDamage(abilityReads.attacker, defenderView, attack, {
    attackerZoneCards,
    defenderZoneCards,
    defenderInPlayCards,
    stadium: draft.stadium,
    defenderIsActive: true,
    ...prizeFlags(draft, playerId, defenderPlayerId),
    defenderPoisoned: hasCondition(defender, 'Poisoned'),
    baseDamage: parseInt(attack?.damage, 10) || 0,
    turnDamageBonuses: draft.players[playerId]?.flags?.turnDamageBonuses || [],
    ...immunity,
    ignoreDefenderEffects:
      immunity.ignoreDefenderEffects ||
      abilityReads.ignoreDefenderEffects ||
      trainerIgnoresDefenderEffects(draft, playerId, abilityReads.attacker),
    // The attack's own "isn't affected by Resistance" (Mist Slash) must survive the Ability read.
    ignoreResistance: Boolean(immunity.ignoreResistance) || abilityReads.ignoreResistance,
    ignoreAttackerBoosts: abilityReads.ignoresAttackerBoosts,
    // Gyarados Dragon DNA: a borrowed Basic attack does 30 more to the Defending Pokémon
    // (design 049). computeAttackDamage drops every bonus when the attack does no damage.
    abilityBonusBeforeWR: abilityReads.abilityBonusBeforeWR + (Number(attack?.bonusBeforeWR) || 0),
    abilityDamageMultiplier: abilityReads.abilityDamageMultiplier,
    abilityBonusAfterWR: abilityReads.abilityBonusAfterWR,
    abilityReductionBeforeWR: abilityReads.abilityReductionBeforeWR,
    abilityReductionAfterWR: abilityReads.abilityReductionAfterWR,
    abilityAttackerReductionBeforeWR: abilityReads.abilityAttackerReductionBeforeWR,
    abilityAttackerReductionAfterWR: abilityReads.abilityAttackerReductionAfterWR,
    abilityPrevention: abilityReads.abilityPrevention,
    weaknessOverride: abilityReads.weaknessOverride,
    defenderMarkers: activeAttackMarkers(draft, defenderPlayerId, defender),
    attackerMarkers: activeAttackMarkers(draft, playerId, attacker),
  });
  return { result, abilityReads, attackerView, defenderView, attackerZoneCards, defenderZoneCards, defenderInPlayCards };
}

// A chosen-target clause's damage to the opponent's Active after Weakness,
// Resistance and the other attack modifiers computeAttackDamage applies.
function activeTargetDamage(draft, { ref, clause, attackerPlayerId, attackName }) {
  const attacker = activeOf(draft.players[attackerPlayerId]);
  // No Attacking Pokémon to compute from: the flat amount, still through the WotC Powers.
  if (!attacker) {
    return clause.immunity?.ignoreDefenderEffects
      ? clause.amount
      : legacyModifiedDamage(draft, { victim: ref.card, victimPlayerId: ref.playerId, amount: clause.amount });
  }
  const defenderPlayer = draft.players[ref.playerId];
  const defenderView = inPlayView(draft, ref.card);
  const abilityReads = attackAbilityReads(draft, {
    attacker: inPlayView(draft, attacker),
    defender: defenderView,
    playerId: attackerPlayerId,
    defenderPlayerId: ref.playerId,
  });
  const result = computeAttackDamage(
    abilityReads.attacker,
    defenderView,
    { name: attackName, damage: clause.amount },
    {
      attackerZoneCards: draft.players[attackerPlayerId]?.zones?.active || [],
      defenderZoneCards: defenderPlayer?.zones?.active || [],
      defenderInPlayCards: [
        ...(defenderPlayer?.zones?.active || []),
        ...(defenderPlayer?.zones?.bench || []),
      ],
      stadium: draft.stadium,
      defenderIsActive: true,
      baseDamage: clause.amount,
      ...prizeFlags(draft, attackerPlayerId, ref.playerId),
      turnDamageBonuses: draft.players[attackerPlayerId]?.flags?.turnDamageBonuses || [],
      ...clause.immunity,
      ignoreDefenderEffects:
        clause.immunity?.ignoreDefenderEffects ||
        abilityReads.ignoreDefenderEffects ||
        trainerIgnoresDefenderEffects(draft, attackerPlayerId, abilityReads.attacker),
      // The clause's own "isn't affected by Resistance" (Dragon Launcher) must survive the Ability read.
      ignoreResistance: Boolean(clause.immunity?.ignoreResistance) || abilityReads.ignoreResistance,
      ignoreAttackerBoosts: abilityReads.ignoresAttackerBoosts,
      abilityBonusBeforeWR: abilityReads.abilityBonusBeforeWR,
      abilityDamageMultiplier: abilityReads.abilityDamageMultiplier,
      abilityBonusAfterWR: abilityReads.abilityBonusAfterWR,
      abilityReductionBeforeWR: abilityReads.abilityReductionBeforeWR,
      abilityReductionAfterWR: abilityReads.abilityReductionAfterWR,
      abilityAttackerReductionBeforeWR: abilityReads.abilityAttackerReductionBeforeWR,
      abilityAttackerReductionAfterWR: abilityReads.abilityAttackerReductionAfterWR,
      abilityPrevention: abilityReads.abilityPrevention,
      weaknessOverride: abilityReads.weaknessOverride,
      defenderMarkers: activeAttackMarkers(draft, ref.playerId, ref.card),
      attackerMarkers: activeAttackMarkers(draft, attackerPlayerId, attacker),
    }
  );
  return result.total;
}

/**
 * Ability-side combat reads for one attack (design 034 slice 2): the
 * attacker's bonus and extra types plus the defender's reduction, prevention
 * and Weakness override, in the option shape computeAttackDamage consumes.
 * `attacker`/`defender` are in-play views.
 */
export function attackAbilityReads(
  draft,
  { attacker, defender, playerId, defenderPlayerId, defenderIsActive = true, holderFilter = null }
) {
  const attackerZones = draft.players[playerId]?.zones || {};
  const defenderZones = draft.players[defenderPlayerId]?.zones || {};
  const attackerSide = [
    ...(attackerZones.active || []),
    ...(attackerZones.bench || []),
  ];
  const defenderSide = [
    ...(defenderZones.active || []),
    ...(defenderZones.bench || []),
  ];
  const attackerCtx = {
    sideCards: attackerSide,
    opponentSideCards: defenderSide,
    sideActive: attackerZones.active || [],
    sideBench: attackerZones.bench || [],
    zone: 'active',
    isActive: true,
    attackerIsActive: true,
    turnNumber: draft.turn?.number,
    opponentHandCount: (defenderZones.hand || []).length,
    ownHandCount: (attackerZones.hand || []).length,
    ownPrizesLeft: (attackerZones.prizes || []).length,
    opponentPrizesLeft: (defenderZones.prizes || []).length,
    opponentDeckFormat: draft.players[defenderPlayerId]?.deckFormat,
    ownDeckFormat: draft.players[playerId]?.deckFormat,
    opponentPrizesTaken: prizesTakenBy(draft.players[defenderPlayerId]),
    ownPrizesTaken: prizesTakenBy(draft.players[playerId]),
    powersOff: powersOffActive(draft),
  };
  const defenderCtx = {
    sideCards: defenderSide,
    opponentSideCards: attackerSide,
    sideActive: defenderZones.active || [],
    sideBench: defenderZones.bench || [],
    opponentActive: attackerZones.active || [],
    opponentBench: attackerZones.bench || [],
    zone: 'active',
    isActive: defenderIsActive,
    ...(holderFilter ? { holderFilter } : {}),
    attackerIsActive: true,
    attackerIsEx: isExCard(attacker),
    turnNumber: draft.turn?.number,
    powersOff: powersOffActive(draft),
    // The defender's timed activated-Ability effects (design 075 slice 3).
    abilityEffects: draft.players[defenderPlayerId]?.abilityEffects || [],
  };
  const extraTypes = abilityExtraTypes(attacker, attackerCtx);
  const attackerView = extraTypes.length
    ? { ...attacker, types: [...(attacker.types || []), ...extraTypes] }
    : attacker;
  // Greninja ex Pain Points: the defending side's Abilities and Resistance do not touch this attack.
  const ignoresDefenderAbilities = abilityIgnoresDefenderAbilities(attackerView, attackerCtx);
  const reduction = ignoresDefenderAbilities
    ? { beforeWR: 0, afterWR: 0, attackerScoped: { beforeWR: 0, afterWR: 0 } }
    : abilityDamageReductionScoped(defender, attackerView, defenderCtx);
  // Quagsire Unaware: the defender ignores the attacker's Ability damage increases.
  const ignoresAttackerBoosts = abilityIgnoresAttackerBoosts(defender, defenderCtx);
  // Drednaw V Strong Jaw: a bonus per {C} in the Defending Pokémon's Retreat Cost.
  const retreatBonus =
    ignoresAttackerBoosts || !defenderIsActive || !/retreat cost/i.test(cardAbilityText(attackerView))
      ? { beforeWR: 0, afterWR: 0 }
      : abilityRetreatCostDamageBonus(attackerView, {
          ...attackerCtx,
          defenderRetreatCost: computeEffectiveRetreatCost(draft, defender, defenderPlayerId),
        });
  return {
    attacker: attackerView,
    abilityBonusBeforeWR:
      (ignoresAttackerBoosts ? 0 : abilityDamageBonus(attackerView, defender, attackerCtx)) + retreatBonus.beforeWR,
    abilityBonusAfterWR: retreatBonus.afterWR,
    // Hisuian Overqwil Merciless: doubles the pre-Weakness damage against a Poisoned Active.
    abilityDamageMultiplier: ignoresAttackerBoosts ? 1 : abilityDamageMultiplier(attackerView, defender, { ...attackerCtx, defenderIsActive }),
    abilityReductionBeforeWR: reduction.beforeWR,
    abilityReductionAfterWR: reduction.afterWR,
    abilityAttackerReductionBeforeWR: reduction.attackerScoped.beforeWR,
    abilityAttackerReductionAfterWR: reduction.attackerScoped.afterWR,
    abilityPrevention: ignoresDefenderAbilities
      ? { preventAll: false, reduceHp: 0, legacyModifiers: [] }
      : {
          ...abilityDamagePrevention(defender, attackerView, defenderCtx),
          legacyModifiers: abilityLegacyDamageModifiers(defender, attackerView, defenderCtx),
        },
    weaknessOverride: abilityIgnoresWeakness(attackerView, attackerCtx)
      ? { none: true }
      : ignoresDefenderAbilities
        ? null
        : abilityWeaknessOverride(defender, defenderCtx),
    ignoreDefenderEffects: abilityIgnoresDefenderEffects(attackerView),
    ignoreResistance: ignoresDefenderAbilities || abilityIgnoresResistance(attackerView, attackerCtx),
    ignoresDefenderAbilities,
    ignoresAttackerBoosts,
  };
}

// The victim side's team-wide Ability shields read for a Benched victim (Bastiodon Ancient Bulwark
// "prevent all damage done to each of your Pokémon by attacks …", customhb-874; Primal Fortress
// "Your Pokémon take 30 less damage from attacks …", customhb-875). Only the unqualified "your
// Pokémon" wordings (isTeamWideDamageShield): the kind-, type- and self-scoped readers are not yet
// exact enough to reach the Bench. Bench damage has no Weakness or Resistance, so a before- and an
// after-W/R reduction both come off.
function benchAbilityShieldedDamage(draft, { victim, victimPlayerId, attackerPlayerId, dealt }) {
  const striker = activeOf(draft.players[attackerPlayerId]);
  if (!striker) return dealt;
  const reads = attackAbilityReads(draft, {
    attacker: inPlayView(draft, striker),
    defender: inPlayView(draft, victim),
    playerId: attackerPlayerId,
    defenderPlayerId: victimPlayerId,
    defenderIsActive: false,
    holderFilter: isTeamWideDamageShield,
  });
  if (reads.abilityPrevention.preventAll) return 0;
  const reduction = reads.abilityReductionBeforeWR + reads.abilityReductionAfterWR + (reads.abilityPrevention.reduceHp || 0);
  return Math.max(0, dealt - reduction);
}

// A side-wide marker on the victim's Active (M Diancie-EX Diamond Force) guards the Bench too.
// Entei Protective Flame: a damage-prevention marker on the Benched Pokémon itself.
function benchMarkerPrevents(draft, victim, victimBench, attackerPlayerId) {
  const markers = liveAttackMarkers(victim, { turnNumber: draft.turn?.number || 1, zoneCards: victimBench });
  if (!markers.some((m) => m.kind === 'incomingPrevent')) return false;
  const attacker = activeOf(draft.players[attackerPlayerId]);
  const attackerView = attacker ? inPlayView(draft, attacker) : null;
  return markers.some((m) => m.kind === 'incomingPrevent' && attackerMatchesFilter(m.filter, attackerView));
}

function sideMarkerPrevents(draft, victimPlayerId, attackerPlayerId) {
  const guard = activeOf(draft.players[victimPlayerId]);
  const attacker = activeOf(draft.players[attackerPlayerId]);
  if (!guard || !attacker) return false;
  const attackerView = inPlayView(draft, attacker);
  return activeAttackMarkers(draft, victimPlayerId, guard).some(
    (m) => m.kind === 'incomingPrevent' && m.scope === 'side' && attackerMatchesFilter(m.filter, attackerView)
  );
}

// Wobbuffet BREAK Right Back at You / Rocket's Moltres Fire Wall (design 031): the damaged
// Pokémon strikes back, even when this attack knocked it out. `strikerView` is its top card
// as it was before the damage landed.
export function applyRetaliation(
  draft,
  { markers, dealt, striker, strikerView, strikerPlayerId, attacker, attackerPlayerId, events }
) {
  for (const marker of markers) {
    // Alolan Muk Solid Sludge (customhb-1357): the attacker's Active Pokémon takes a Special Condition.
    if (marker.mode === 'status') {
      const activeAttacker = activeOf(draft.players[attackerPlayerId]);
      if (!activeAttacker || activeAttacker.instanceId !== attacker?.instanceId) continue;
      if (addConditionInPlay(draft, activeAttacker, marker.condition)) {
        events.push(conditionsUpdatedEvent(activeAttacker, marker.condition));
      }
      continue;
    }
    const onAttacker = marker.mode === 'counters' || marker.mode === 'fixedCounters';
    const target = onAttacker
      ? attacker
      : activeOf(draft.players[attackerPlayerId]);
    const ref = target && findCard(draft, target.instanceId);
    if (!ref || (ref.zoneId !== 'active' && ref.zoneId !== 'bench')) continue;
    // Dracozolt VMAX Spark Trap: a printed number of counters, whatever the damage was.
    const amount =
      marker.mode === 'counters'
        ? dealt
        : marker.mode === 'fixedCounters'
          ? (marker.count || 0) * 10
          : retaliationAttackDamage(draft, { marker, striker, strikerView, strikerPlayerId, target, attackerPlayerId });
    if (amount <= 0) continue;
    if (!onAttacker) markDamagedOpponentActive(draft, striker);
    target.damage = (target.damage || 0) + amount;
    events.push({
      type: 'damageUpdated',
      instanceId: target.instanceId,
      damage: target.damage,
      dealt: amount,
      reason: 'retaliate',
    });
    const koHp = cardEffectiveHp(draft, target, attackerPlayerId);
    if (koHp > 0 && target.damage >= koHp) {
      handleKnockout(draft, {
        victimPlayerId: attackerPlayerId,
        attackerPlayerId: strikerPlayerId,
        victim: target,
        events,
      });
    }
  }
}

// "… attacks your opponent's Active Pokémon for 10 damage. (Apply Weakness and Resistance.)"
function retaliationAttackDamage(draft, { marker, striker, strikerView, strikerPlayerId, target, attackerPlayerId }) {
  const strikerZone = draft.players[strikerPlayerId]?.zones?.active || [];
  const targetPlayer = draft.players[attackerPlayerId];
  const targetView = inPlayView(draft, target);
  const abilityReads = attackAbilityReads(draft, {
    attacker: strikerView,
    defender: targetView,
    playerId: strikerPlayerId,
    defenderPlayerId: attackerPlayerId,
  });
  const result = computeAttackDamage(
    abilityReads.attacker,
    targetView,
    { name: marker.sourceAttack, damage: marker.amount },
    {
      attackerZoneCards: strikerZone.some((c) => c.instanceId === striker.instanceId) ? strikerZone : [],
      defenderZoneCards: targetPlayer?.zones?.active || [],
      defenderInPlayCards: [...(targetPlayer?.zones?.active || []), ...(targetPlayer?.zones?.bench || [])],
      stadium: draft.stadium,
      defenderIsActive: true,
      baseDamage: marker.amount,
      ...prizeFlags(draft, strikerPlayerId, attackerPlayerId),
      ignoreDefenderEffects: abilityReads.ignoreDefenderEffects,
      ignoreResistance: abilityReads.ignoreResistance,
      abilityBonusBeforeWR: abilityReads.abilityBonusBeforeWR,
      abilityDamageMultiplier: abilityReads.abilityDamageMultiplier,
      abilityBonusAfterWR: abilityReads.abilityBonusAfterWR,
      abilityReductionBeforeWR: abilityReads.abilityReductionBeforeWR,
      abilityReductionAfterWR: abilityReads.abilityReductionAfterWR,
      abilityAttackerReductionBeforeWR: abilityReads.abilityAttackerReductionBeforeWR,
      abilityAttackerReductionAfterWR: abilityReads.abilityAttackerReductionAfterWR,
      abilityPrevention: abilityReads.abilityPrevention,
      weaknessOverride: abilityReads.weaknessOverride,
      defenderMarkers: activeAttackMarkers(draft, attackerPlayerId, target),
    }
  );
  return result.total;
}

/** The clause for one chosen target, with a Power Short ability bonus added when it applies. */
function targetClauseFor(draft, clause, card) {
  const bonus = clause.targetBonus;
  if (!bonus) return clause;
  const abilities = inPlayView(draft, card)?.abilities || [];
  const has = abilities.some((ability) => {
    const type = String(ability?.type || '').toLowerCase();
    const kind = /power/.test(type) ? 'power' : /body/.test(type) ? 'body' : 'ability';
    return kind === bonus.abilityKind;
  });
  return has ? { ...clause, amount: clause.amount + bonus.amount } : clause;
}

// Applies a chosen-target clause to the selected instanceIds. Returns damage dealt.
export function applyAttackTargets(
  draft,
  { selection, clause, defenderPlayerId, attackerPlayerId, attackName, activeRng = null, events }
) {
  let dealt = 0;
  const baseClause = clause;
  for (const id of selection || []) {
    const ref = findCard(draft, id);
    if (!ref || ref.playerId !== defenderPlayerId) continue;
    const clause = targetClauseFor(draft, baseClause, ref.card);
    const ignoreDefenderEffects = Boolean(clause.immunity?.ignoreDefenderEffects);
    if (ref.zoneId === 'bench') {
      dealt += clause.amount;
      damageBenchedPokemon(draft, {
        victim: ref.card,
        victimPlayerId: defenderPlayerId,
        attackerPlayerId,
        attackName,
        dealt: clause.amount,
        auto: false,
        activeRng,
        countersPlaced: clause.kind === 'counters',
        ownAttack: clause.side === 'own',
        ignoreDefenderEffects,
        events,
      });
    } else if (ref.zoneId === 'active') {
      // Damage to the opposing Active takes attack modifiers (Life Orb, Choice Belt) even when
      // the text waives Weakness and Resistance.
      const modified = clause.activeWR || (clause.kind === 'damage' && clause.side !== 'own');
      const computedClause = clause.activeWR
        ? clause
        : { ...clause, immunity: { ...clause.immunity, ignoreWeakness: true, ignoreResistance: true } };
      const applied = applyFlatDamageToTarget(draft, {
        ref,
        amount: modified
          ? activeTargetDamage(draft, { ref, clause: computedClause, attackerPlayerId, attackName })
          : clause.amount,
        attackerPlayerId,
        countersPlaced: clause.kind === 'counters',
        legacyApplied: Boolean(modified) || ignoreDefenderEffects,
        events,
      });
      dealt += applied;
      if (applied > 0 && clause.kind !== 'counters' && defenderPlayerId !== attackerPlayerId) {
        markDamagedOpponentActive(draft, activeOf(draft.players[attackerPlayerId]));
      }
    }
  }
  return dealt;
}
