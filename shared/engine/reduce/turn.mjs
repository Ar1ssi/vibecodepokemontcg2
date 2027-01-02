/**
 * @file Turn flow: between-turns Stadium damage, deferred KOs, end-of-turn Tools and attached
 * Trainers, Checkup and end-of-turn Abilities, resolveCheckup, advanceTurn, and the
 * setup/pass/takeTurn/loadDeck/cardStats commands. Split out of reduce.mjs (design 073 B, I250);
 * reduce.mjs stays the public entry.
 */

import { discardCardToPlayerZone, findCard, moveStackBetweenZones } from '../state.mjs';
import { createCard, mintInstanceId, isEnergy } from '../cards.mjs';
import { cardAbilityText } from '../rules/ability-executors.mjs';
import { DECK_FORMAT_TCG, isDeckFormat } from '../formats.mjs';
import { deckFormatMismatch, setupGame } from '../setup.mjs';
import { legacyTrainerType } from '../rules/legacy-trainer-type.mjs';
import { applyErrata } from '../rules/errata.mjs';
import { cardPrintedText } from '../rules/trainer-card-text.mjs';
import {
  legacyAttachedTrainer, attachedTrainerTurnEnd,
} from '../rules/legacy-attached-trainer.mjs';
import {
  toolDiscardsAtEndOfTurn, toolDiscardsAtEndOfOpponentTurn, toolEndOfTurnActiveHeal, toolCheckupEffect, toolCheckupCountersAfterDamaging,
  toolDiscardsOnEvolution,
} from '../rules/tool-attacks.mjs';
import { stadiumCheckupCoinModifiers } from '../rules/stadium-triggers.mjs';
import {
  inPlayEntries, parseCheckupAbilities, parseBetweenTurnsAbilities, resolveBetweenTurnsTargets, listEndOfTurnAbilityHolders,
  parseEndOfTurnAbilities, parseEndOfTurnHealAbilities, parseSleepRecoveryLocks, sleepRecoveryBlocked,
  parseOpponentTurnStartDraws, parseOwnTurnStartDraws, parseConditionTurnStartDraws, parseAttackedLastTurnBurns, parseOpponentTurnStartBarriers, parseEndOfOpponentTurnShuffles,
  turnStartDrawSkipped,
} from '../rules/ability-triggers.mjs';
import { flipCoin, shuffleInPlace } from '../rng.mjs';
import { isDrawLocked, expirePlayLocks } from '../rules/draw-lock.mjs';
import { addAttackMarker, markerFromTurn, markerUntilTurn } from '../rules/attack-markers.mjs';
import { isEvolutionCard } from '../rules/tool-combat.mjs';
import { normalizeStage } from '../rules/evolution.mjs';
import { stampCanEvolve } from '../rules/evolved-pokemon.mjs';
import { activeOf, forEachActive, isAttached, isRoot, rootsIn, topPokemonCard } from '../pokemon-in-play.mjs';
import { cardEffectShielded, pokemonHasType, drawCards } from '../effects/trainer-steps.mjs';
import {
  runEndOfTurnSpecialEnergies, applySpecialEnergyStatusImmunity, discardEndOfTurnSpecialEnergies,
} from '../effects/special-energy.mjs';
import { toolBetweenTurnsEffects } from '../rules/tool-combat.mjs';
import { createPendingChoice } from '../effects/executor.mjs';
import { pruneAbilityEffects } from '../rules/ability-effects.mjs';
import {
  stadiumBetweenTurnsDamageFor, stadiumBlocksHealing, stadiumEnergyStatusImmunity, stadiumTypeStatusImmunity,
  stadiumBlocksStatusApplicationFor,
  stadiumCheckupPoisonBonusFor, stadiumBlocksToolEffects,
} from '../rules/stadium-effects.mjs';
import {
  healBlockedByAbility, abilitySleepLock, abilityTeamStatusImmunity, abilityFreezesActives, isAbilitySuppressed, sideContextFor, abilityPoisonHeal,
  stadiumEffectsPrevented, stadiumFor, syncStadiumNegation,
} from '../rules/ability-combat.mjs';
import {
  removeCondition, hasCondition, hasAnyCondition, addConditionInPlay, listConditions, poisonCheckupDamage, burnCheckupDamage,
  clearConditions,
} from '../rules/special-conditions.mjs';
import {
  activeAttackMarkers, cardEffectiveHp, setGameEnded, isGameConcluded, abilitySideContext, inPlayView,
} from './shared.mjs';
import {
  settleKnockOutWins, handleKnockout, settleKoEnergyMoves, settleKoSearches, settlePrizeEntitlements,
  settlePromotionChoices, settleToolEnergyBenchMoves, settleAttackerEnergyToHand, settleKoHandDiscards,
  settleKoToolCounters,
} from './knockout.mjs';
import { settleZoneRoles } from '../rules/zone-roles.mjs';
import { recordPrizesTakenFromEvents } from '../rules/prize-history.mjs';

/**
 * Cresselia Lunar Healing: while its Ability is in play, a side's Active Pokémon can't be Asleep,
 * and an Asleep Active recovers at once. Conditions land through addCondition, which cannot see the
 * board, so this sweep settles them after every command and before Pokémon Checkup.
 */
export function applyAbilitySleepLocks(draft, { events }) {
  for (const playerId of Object.keys(draft.players || {})) {
    forEachActive(draft.players[playerId], (active) => {
      if (!active || !hasCondition(active, 'Asleep')) return;
      if (!abilitySleepLock(sideContextFor(draft, playerId))) return;
      removeCondition(active, 'Asleep', { force: true });
      events.push({ type: 'statusCleared', condition: 'Asleep', instanceId: active.instanceId, playerId, reason: 'ability' });
    });
  }
}

/**
 * Xerneas Fairy Aura (customhb): a side's Pokémon with {Y} Energy attached are immune to Special
 * Conditions; Hatterene Magic Bounce: a condition its holder refused lands on the opponent's
 * Active Pokémon (each of them under a role swap). addCondition cannot see the board, so this
 * sweep runs after every command.
 */
export function applyAbilityStatusImmunity(draft, { events }) {
  for (const playerId of Object.keys(draft.players || {})) {
    const zones = draft.players[playerId]?.zones || {};
    const ctx = sideContextFor(draft, playerId);
    for (const zoneId of ['active', 'bench']) {
      for (const root of zones[zoneId] || []) {
        if (isAttached(root)) continue;
        if (Array.isArray(root.bouncedConditions)) {
          const bounced = root.bouncedConditions;
          delete root.bouncedConditions;
          const oppId = Object.keys(draft.players).find((id) => id !== playerId);
          // No one chooses where the condition lands: under a role swap, every opposing Active (R12).
          forEachActive(draft.players[oppId], (target) => {
            for (const condition of target ? bounced : []) {
              if (addConditionInPlay(draft, target, condition)) {
                events.push({ type: 'specialConditionUpdated', instanceId: target.instanceId, condition, reason: 'magicBounce' });
              }
            }
          });
        }
        if (!hasAnyCondition(root)) continue;
        // Samurott Honor (customhb): neither Active Pokémon can be affected by Special Conditions.
        const frozen = zoneId === 'active' && abilityFreezesActives(ctx);
        if (!frozen && !abilityTeamStatusImmunity(inPlayView(draft, root), ctx)) continue;
        for (const condition of listConditions(root)) {
          removeCondition(root, condition, { force: true });
          events.push({ type: 'statusCleared', condition, instanceId: root.instanceId, playerId, reason: 'ability' });
        }
      }
    }
  }
}

export const TRACE_COPY_EFFECT = 'traceCopy';

const TRACE_TEXT =
  /as long as this pok[eé]mon is in the active spot, it has the same ability as your opponent's active pok[eé]mon\. when this pok[eé]mon is on the bench, choose 1 of your opponent's benched pok[eé]mon and copy its ability/;

const abilityTextOf = (ability) => String(ability?.text ?? ability?.effect ?? '').toLowerCase().replace(/[‘’]/g, "'");

/** Whether an Ability text is Trace (the sweep below reads it; the passive probe asks through this). */
export const readsTrace = (text) => TRACE_TEXT.test(abilityTextOf({ text }));

/** The Abilities a Pokémon in play can be copied for: its own, not ones it copied itself, nor a Trace. */
function copiableAbilities(draft, root) {
  const view = inPlayView(draft, root);
  return (Array.isArray(view?.abilities) ? view.abilities : []).filter(
    (ability) => ability && typeof ability === 'object' && !ability.traced && !TRACE_TEXT.test(abilityTextOf(ability))
  );
}

/**
 * customhb Mega Gardevoir ex Trace: "As long as this Pokémon is in the Active Spot, it has the same
 * Ability as your opponent's Active Pokémon. When this Pokémon is on the Bench, choose 1 of your
 * opponent's Benched Pokémon and copy its Ability." The copy rides on the holder's root as a granted
 * Ability (pokemon-in-play.mjs evolvedView shows it to every reader) and is re-read after every
 * command. A Bench holder with several copiable targets asks its owner once (`traceTargetId`).
 */
export function applyTracedAbilities(draft) {
  for (const [playerId, player] of Object.entries(draft.players || {})) {
    const oppId = Object.keys(draft.players).find((id) => id !== playerId);
    const opponent = draft.players[oppId];
    for (const zoneId of ['active', 'bench']) {
      for (const root of rootsIn(player.zones?.[zoneId] || [])) {
        if (isAttached(root)) continue;
        const holds = copiableTraceHolder(draft, root);
        const kept = (root.grantedAbilities || []).filter((ability) => !ability.traced);
        let copied = [];
        if (holds && opponent) {
          if (zoneId === 'active') {
            delete root.traceTargetId;
            const target = activeOf(opponent);
            copied = target ? copiableAbilities(draft, target) : [];
          } else {
            const candidates = rootsIn(opponent.zones?.bench || []).filter((c) => copiableAbilities(draft, c).length > 0);
            let target = candidates.find((c) => c.instanceId === root.traceTargetId);
            if (!target) {
              delete root.traceTargetId;
              if (candidates.length === 1) target = candidates[0];
              else if (candidates.length > 1 && !draft.pendingChoice && !draft.turnEnd) {
                draft.pendingChoice = createPendingChoice({
                  player: playerId,
                  prompt: `${inPlayView(draft, root)?.name || 'Trace'}: Choose 1 of your opponent's Benched Pokémon to copy its Ability`,
                  source: 'Trace',
                  options: candidates,
                  min: 1,
                  max: 1,
                  cancellable: false,
                  stateVersion: draft.stateVersion,
                  resumeToken: { effectType: TRACE_COPY_EFFECT, initiatorPlayerId: playerId, holderInstanceId: root.instanceId },
                });
              }
            }
            if (target) {
              root.traceTargetId = target.instanceId;
              copied = copiableAbilities(draft, target);
            }
          }
        } else {
          delete root.traceTargetId;
        }
        const next = [...kept, ...copied.map((ability) => ({ ...ability, traced: true }))];
        if (next.length > 0) root.grantedAbilities = next;
        else delete root.grantedAbilities;
      }
    }
  }
}

function copiableTraceHolder(draft, root) {
  const view = inPlayView(draft, root);
  return (Array.isArray(view?.abilities) ? view.abilities : []).some(
    (ability) => ability && !ability.traced && TRACE_TEXT.test(abilityTextOf(ability))
  );
}

/** Resumes the Trace offer: the chosen Benched Pokémon is the one the holder copies. */
export function resumeTraceCopy(draft, { selection, resumeToken }) {
  draft.pendingChoice = null;
  const holder = findCard(draft, resumeToken?.holderInstanceId)?.card;
  const chosen = (selection || [])[0];
  if (holder && chosen != null) holder.traceTargetId = chosen;
}

/**
 * Fairy Garden-style Stadium: Pokémon holding the named Energy type are immune to Special
 * Conditions, for both players; Steel Shelter does the same by type ("Each {M} Pokémon …"). Conditions land through addCondition, which cannot see the board,
 * so this sweep strips them after every command and before Pokémon Checkup.
 */
export function applyStadiumStatusImmunity(draft, { events }) {
  const stadium = draft.stadium?.card || draft.stadium;
  if (!stadium || typeof stadium !== 'object') return;
  // Festival Grounds: "Each Pokémon that has any Energy attached … recovers from all Special
  // Conditions" (design 075 slice 12).
  const anyEnergyGate = /energy attached/.test(cardPrintedText(stadium).toLowerCase());
  for (const playerId of Object.keys(draft.players || {})) {
    if (stadiumEffectsPrevented(draft, playerId)) continue;
    const zones = draft.players[playerId]?.zones || {};
    for (const zoneId of ['active', 'bench']) {
      const zone = zones[zoneId] || [];
      for (const root of zone) {
        if (isAttached(root) || !hasAnyCondition(root)) continue;
        if (
          !stadiumEnergyStatusImmunity(stadium, root, zone) &&
          !stadiumTypeStatusImmunity(stadium, inPlayView(draft, root)) &&
          !(anyEnergyGate && stadiumBlocksStatusApplicationFor(stadium, root, zone))
        ) continue;
        for (const condition of listConditions(root)) {
          removeCondition(root, condition, { force: true });
          events.push({ type: 'statusCleared', condition, instanceId: root.instanceId, playerId, reason: 'stadium' });
        }
      }
    }
  }
}

/**
 * Resolves Pokémon Checkup between turns, applying every condition the Active holds
 * in this order, then checking for a Knockout once:
 * - Poison: 10 damage
 * - Burn: 20 damage + 50% cure flip
 * - Asleep: 50% cure flip
 * - Paralyzed: cured at the end of the paralyzed player's turn
 */
/**
 * "Between turns" Stadium damage (Shrine of Punishment, Cursed Stone, Desert
 * Ruins). Applies to every in-play Pokémon that matches the card's filter,
 * on both sides, then resolves any Knockouts (prizes go to the non-victim).
 */
function applyBetweenTurnsStadiumDamage(draft, { events }) {
  const card = draft.stadium?.card || draft.stadium;
  if (!card || isGameConcluded(draft)) return;
  const playerIds = Object.keys(draft.players || {});
  for (const pid of playerIds) {
    const player = draft.players[pid];
    const sideCards = [...(player.zones?.active || []), ...(player.zones?.bench || [])];
    for (const zone of [player.zones?.active, player.zones?.bench]) {
      if (!Array.isArray(zone)) continue;
      for (const mon of [...zone]) {
        if (isAttached(mon)) continue;
        // An ex/GX Evolution stacked on a plain Basic is still an ex/GX: judge the top card.
        const dmg = stadiumBetweenTurnsDamageFor(topPokemonCard(sideCards, mon) || mon, card, {
          affected: hasAnyCondition(mon),
        });
        if (dmg <= 0) continue;
        // Lunatone New Moon (I219): "prevent all effects of any Stadium done to your Pokémon in play".
        if (cardEffectShielded(draft, { owner: player, root: mon, source: 'Stadium' })) continue;
        mon.damage = (mon.damage || 0) + dmg;
        events.push({
          type: 'stadiumBetweenTurnsDamage',
          instanceId: mon.instanceId,
          playerId: pid,
          damage: dmg,
        });
      }
    }
  }
  // Every lethal Pokémon is Knocked Out first and the win is judged once (I78): a double KO
  // is a tiebreak, not a win for whichever side the loop reached first.
  let knockedOut = false;
  for (const pid of playerIds) {
    const player = draft.players[pid];
    const oppId = playerIds.find((id) => id !== pid);
    for (const zone of [player.zones?.active, player.zones?.bench]) {
      if (!Array.isArray(zone)) continue;
      for (const mon of [...zone]) {
        if (isAttached(mon)) continue;
        const hp = cardEffectiveHp(draft, mon, pid);
        if (hp && (mon.damage || 0) >= hp) {
          handleKnockout(draft, {
            victimPlayerId: pid,
            attackerPlayerId: oppId,
            victim: mon,
            events,
            deferWin: true,
          });
          knockedOut = true;
        }
      }
    }
  }
  if (knockedOut) settleKnockOutWins(draft, { events });
}

// "At the end of your opponent's next turn, the Defending Pokémon will be Knocked Out."
// The marker is live only on that turn, and only while the Pokémon is still Active and
// unevolved, so a switched-out or evolved target is spared.
function resolveDeferredKnockouts(draft, { events }) {
  // Unown I Hidden Power: "Put that card face up at the end of your opponent's next turn."
  for (const pid of Object.keys(draft.players || {})) {
    for (const zoneId of Object.keys(draft.players[pid].zones || {})) {
      for (const card of draft.players[pid].zones?.[zoneId] || []) {
        if (card.faceDownUntilTurn == null || card.faceDownUntilTurn > (draft.turn?.number || 0)) continue;
        delete card.asEnergy;
        delete card.faceDownUntilTurn;
        delete card.faceDownHostId;
        events.push({ type: 'energyFaceUp', instanceId: card.instanceId, playerId: pid });
      }
    }
  }
  for (const pid of Object.keys(draft.players || {})) {
    if (applyDeferredActiveDamage(draft, pid, { events })) continue;
    // The markers sit on the Pokémon they name: each Active is checked (design 094 R12).
    forEachActive(draft.players[pid], (active) => resolveDeferredMarkers(draft, pid, active, { events }));
  }
}

function resolveDeferredMarkers(draft, pid, active, { events }) {
  // Wobbuffet Shadow Tag: "Put 7 damage counters on the Defending Pokémon at the end of your
  // opponent's next turn."
  const counters = activeAttackMarkers(draft, pid, active).find(
    (m) => m.kind === 'deferredCounters' && m.untilTurn === draft.turn?.number
  );
  if (counters) {
    active.damage = (active.damage || 0) + counters.count * 10;
    events.push({ type: 'damageUpdated', instanceId: active.instanceId, damage: active.damage });
    const hp = cardEffectiveHp(draft, active, pid);
    if (hp > 0 && active.damage >= hp) {
      handleKnockout(draft, {
        victimPlayerId: pid,
        attackerPlayerId: Object.keys(draft.players).find((id) => id !== pid),
        victim: active,
        events,
      });
      return;
    }
  }
  const marker = activeAttackMarkers(draft, pid, active).find((m) => m.kind === 'deferredKnockOut');
  if (!marker || marker.untilTurn !== draft.turn?.number) return;
  events.push({ type: 'deferredKnockOut', instanceId: active.instanceId, playerId: pid, sourceAttack: marker.sourceAttack });
  handleKnockout(draft, {
    victimPlayerId: pid,
    attackerPlayerId: Object.keys(draft.players).find((id) => id !== pid),
    victim: active,
    events,
  });
}

// Giratina ex Shadow Force (customhb): "At the end of your opponent's next turn, their Active Pokémon
// takes 150 damage" — the Pokémon Active now, whichever it is. True when it was Knocked Out.
function applyDeferredActiveDamage(draft, pid, { events }) {
  const player = draft.players[pid];
  const pending = player.deferredActiveDamage;
  if (!Array.isArray(pending) || pending.length === 0) return false;
  const turn = draft.turn?.number || 0;
  const due = pending.filter((entry) => entry.atTurn === turn);
  const later = pending.filter((entry) => entry.atTurn > turn);
  if (later.length > 0) player.deferredActiveDamage = later;
  else delete player.deferredActiveDamage;
  if (due.length === 0) return false;
  // "Their Active Pokémon" with nobody to choose: every Active (design 094 R12).
  let knockedOut = false;
  forEachActive(player, (active) => {
    if (active && takeDeferredActiveDamage(draft, pid, active, due, { events })) knockedOut = true;
  });
  return knockedOut;
}

// True when it was Knocked Out.
function takeDeferredActiveDamage(draft, pid, active, due, { events }) {
  const doomed = due.find((entry) => entry.knockOut);
  if (doomed) {
    events.push({ type: 'deferredKnockOut', instanceId: active.instanceId, playerId: pid, sourceAttack: doomed.sourceAttack });
    handleKnockout(draft, {
      victimPlayerId: pid,
      attackerPlayerId: doomed.sourcePlayerId ?? Object.keys(draft.players).find((id) => id !== pid),
      victim: active,
      events,
    });
    return true;
  }
  const amount = due.reduce((sum, entry) => sum + (entry.amount || 0), 0);
  active.damage = (active.damage || 0) + amount;
  events.push({ type: 'damageUpdated', instanceId: active.instanceId, damage: active.damage, source: due[0].sourceAttack });
  const hp = cardEffectiveHp(draft, active, pid);
  if (!(hp > 0 && active.damage >= hp)) return false;
  handleKnockout(draft, {
    victimPlayerId: pid,
    attackerPlayerId: due[0].sourcePlayerId ?? Object.keys(draft.players).find((id) => id !== pid),
    victim: active,
    events,
  });
  return true;
}

// Leftovers: "At the end of your turn, if the Pokémon this card is attached to is in the Active
// Spot, heal 20 damage from it." Resolves as the turn ends, before Pokémon Checkup.
function applyEndOfTurnToolHeals(draft, { endingPlayerId, events }) {
  const player = draft.players?.[endingPlayerId];
  forEachActive(player, (active) => healWithEndOfTurnTools(draft, { endingPlayerId, player, active, events }));
}

function healWithEndOfTurnTools(draft, { endingPlayerId, player, active, events }) {
  const zone = player?.zones?.active || [];
  if (!active || !(active.damage > 0)) return;
  const shown = stadiumFor(draft, endingPlayerId);
  const stadium = shown?.card || shown || null;
  if (stadiumBlocksToolEffects(stadium) || stadiumBlocksHealing(stadium) || healBlockedByAbility(draft, active)) return;
  for (const tool of zone.filter((c) => c.attachedTo === active.instanceId)) {
    const amount = toolEndOfTurnActiveHeal(tool);
    if (!amount || !(active.damage > 0)) continue;
    const before = active.damage;
    active.damage = Math.max(0, before - amount);
    events.push({
      type: 'damageUpdated',
      instanceId: active.instanceId,
      damage: active.damage,
      healed: before - active.damage,
      source: tool.name,
    });
  }
}

// Jirachi Wishing Star (custom set): "As long as this Pokémon is in play, heal 20 damage from your
// Active Pokémon at the end of your turn." Resolves as the turn ends, before Pokémon Checkup.
function applyEndOfTurnAbilityHeals(draft, { endingPlayerId, ctx, events }) {
  if (!endingPlayerId) return;
  const entries = inPlayEntries(draft).filter((entry) => entry.playerId === endingPlayerId);
  for (const heal of parseEndOfTurnHealAbilities(entries, ctx)) {
    forEachActive(draft.players?.[endingPlayerId], (active) => {
      if (!active || !(active.damage > 0) || !(heal.amount > 0)) return;
      if (stadiumBlocksHealing(draft.stadium?.card || draft.stadium || null) || healBlockedByAbility(draft, active)) return;
      const before = active.damage;
      active.damage = Math.max(0, before - heal.amount);
      events.push({
        type: 'damageUpdated',
        instanceId: active.instanceId,
        damage: active.damage,
        healed: before - active.damage,
        source: heal.source,
      });
    });
  }
}

// Jirachi Wish (custom set): "At the end of your next turn, heal 100 damage from your Active
// Pokémon" — the Pokémon Active when that turn ends, before Pokémon Checkup.
function applyDeferredActiveHeal(draft, { endingPlayerId, events }) {
  const player = draft.players?.[endingPlayerId];
  const pending = player?.deferredActiveHeal;
  if (!Array.isArray(pending) || pending.length === 0) return;
  const turn = draft.turn?.number || 0;
  const due = pending.filter((entry) => entry.atTurn === turn);
  const later = pending.filter((entry) => entry.atTurn > turn);
  if (later.length > 0) player.deferredActiveHeal = later;
  else delete player.deferredActiveHeal;
  if (due.length === 0) return;
  forEachActive(player, (active) => {
    if (!active || !(active.damage > 0)) return;
    if (stadiumBlocksHealing(draft.stadium?.card || draft.stadium || null) || healBlockedByAbility(draft, active)) return;
    const before = active.damage;
    active.damage = Math.max(0, before - due.reduce((sum, entry) => sum + (entry.amount || 0), 0));
    events.push({
      type: 'damageUpdated',
      instanceId: active.instanceId,
      damage: active.damage,
      healed: before - active.damage,
      source: due[0].sourceAttack,
    });
  });
}

// Garchomp Outrage (customhb-041): "At the end of your next turn, this Pokémon is now Confused." Lands
// on the Pokémon that used the attack, only if it has stayed Active (leaving the Active Spot ends the effect).
function applyDeferredSelfConditions(draft, { endingPlayerId, events }) {
  const turn = draft.turn?.number || 0;
  const roots = (draft.players?.[endingPlayerId]?.zones?.active || []).filter(isRoot);
  const benched = (draft.players?.[endingPlayerId]?.zones?.bench || []).filter(isRoot);
  for (const card of [...roots, ...benched]) {
    if (!Array.isArray(card.deferredConditions)) continue;
    const due = card.deferredConditions.filter((entry) => entry.atTurn === turn);
    const later = card.deferredConditions.filter((entry) => entry.atTurn > turn);
    if (later.length > 0) card.deferredConditions = later;
    else delete card.deferredConditions;
    if (!roots.includes(card)) continue;
    for (const entry of due) {
      if ((card.movedToActiveTurn ?? 0) !== entry.activeSince) continue;
      if (!addConditionInPlay(draft, card, entry.condition)) continue;
      events.push({
        type: 'specialConditionUpdated',
        instanceId: card.instanceId,
        condition: entry.condition,
        conditions: listConditions(card),
        source: entry.sourceAttack,
      });
    }
  }
}

// TM/Cube Items (design 035 slice 7): "At the end of your turn, discard <tool>." SV TMs
// attach as ordinary Tools, so the printed clause is read here, not only the attach-time flag.
// The sweep runs for the player whose turn is ending, after Pokémon Checkup. Metal Core Barrier
// ("discard it at the end of your opponent's turn") leaves the other side's Pokémon here too.
function discardEndOfTurnTools(draft, { endingPlayerId, events }) {
  if (!draft.players?.[endingPlayerId]) return;
  for (const player of Object.values(draft.players)) {
    // A negated Tool has no effect, so its printed end-of-turn discard does not run
    // either (design 075 slice 13, compendium 2006: a TM under Jamming Tower stays).
    const shown = stadiumFor(draft, player.playerId);
    const toolsNegated = stadiumBlocksToolEffects(shown?.card || shown);
    discardSideEndOfTurnTools(player, { ownTurn: player.playerId === endingPlayerId, toolsNegated, events });
  }
}

function discardSideEndOfTurnTools(player, { ownTurn, toolsNegated, events }) {
  for (const zoneId of ['active', 'bench']) {
    const zone = player.zones?.[zoneId] || [];
    for (const card of [...zone]) {
      if (isRoot(card)) continue;
      if (toolsNegated && !isEnergy(card)) continue;
      const expires = ownTurn
        ? card.discardAtEndOfTurn || toolDiscardsAtEndOfTurn(card)
        : toolDiscardsAtEndOfOpponentTurn(card);
      if (!expires) continue;
      zone.splice(zone.indexOf(card), 1);
      card.attachedTo = null;
      delete card.discardAtEndOfTurn;
      const to = discardCardToPlayerZone(player, card);
      events.push({
        type: 'cardMoved',
        instanceId: card.instanceId,
        from: zoneId,
        to,
        playerId: player.playerId,
      });
    }
  }

}

/** Takes an attached attach-Trainer off its Pokémon to its owner's discard pile or hand. */
function detachLegacyTrainer(player, zoneId, card, outcome, events) {
  const zone = player.zones[zoneId];
  zone.splice(zone.indexOf(card), 1);
  card.attachedTo = null;
  delete card.attachedTurn;
  delete card.reflipUsed;
  let to = 'hand';
  if (outcome === 'return') player.zones.hand.push(card);
  else to = discardCardToPlayerZone(player, card);
  events.push({ type: 'cardMoved', instanceId: card.instanceId, from: zoneId, to, playerId: player.playerId });
}

/**
 * I224: the printed timers of WotC attach-Trainers at the end of a turn — PlusPower, Magnifier
 * and Sabrina's ESP at the end of their owner's turn, Defender at the end of the opponent's next
 * turn, Charity back to the hand (a Knock Out has already discarded it with its Pokémon).
 */
function settleAttachedTrainersAtTurnEnd(draft, { events }) {
  const turnNumber = draft.turn?.number || 1;
  for (const player of Object.values(draft.players || {})) {
    for (const zoneId of ['active', 'bench']) {
      for (const card of [...(player.zones?.[zoneId] || [])]) {
        if (isRoot(card)) continue;
        const outcome = attachedTrainerTurnEnd(card, turnNumber);
        if (outcome) detachLegacyTrainer(player, zoneId, card, outcome, events);
      }
    }
  }
}

/**
 * Klefki Wonder Lock (STS 80): "If this card is attached to a Pokémon, discard this card at the
 * end of your opponent's turn." The attach stamps the turn it lasts until (asTool.discardAtEndOfTurn).
 */
function discardExpiredSelfTools(draft, { events }) {
  const turnNumber = draft.turn?.number || 1;
  for (const player of Object.values(draft.players || {})) {
    for (const zoneId of ['active', 'bench']) {
      const zone = player.zones?.[zoneId] || [];
      for (const card of [...zone]) {
        const until = isAttached(card) ? card.asTool?.discardAtEndOfTurn : null;
        if (until == null || until > turnNumber) continue;
        zone.splice(zone.indexOf(card), 1);
        card.attachedTo = null;
        delete card.asTool;
        const to = discardCardToPlayerZone(player, card);
        events.push({ type: 'cardMoved', instanceId: card.instanceId, from: zoneId, to, playerId: player.playerId });
      }
    }
  }
}

/** Koga's Ninja Trick (gym2-115): "If this Pokémon goes to your Bench, discard this card." */
export function discardBenchedAttachedTrainers(draft, { events }) {
  for (const player of Object.values(draft.players || {})) {
    for (const card of [...(player.zones?.bench || [])]) {
      if (isRoot(card) || legacyAttachedTrainer(card)?.discard !== 'whenBenched') continue;
      detachLegacyTrainer(player, 'bench', card, 'discard', events);
    }
  }
}

/** Bravery Charm: "If this card is attached to an Evolution Pokémon, discard this card." Read after every command. */
export function discardEvolutionHeldTools(draft, { events }) {
  for (const player of Object.values(draft.players || {})) {
    const shown = stadiumFor(draft, player.playerId);
    if (stadiumBlocksToolEffects(shown?.card || shown)) continue;
    for (const zoneId of ['active', 'bench']) {
      const zone = player.zones?.[zoneId] || [];
      for (const root of zone.filter(isRoot)) {
        if (!isEvolutionCard(topPokemonCard(zone, root) || root)) continue;
        for (const tool of zone.filter((c) => c.attachedTo === root.instanceId && toolDiscardsOnEvolution(c))) {
          zone.splice(zone.indexOf(tool), 1);
          tool.attachedTo = null;
          const to = discardCardToPlayerZone(player, tool);
          events.push({ type: 'cardMoved', instanceId: tool.instanceId, from: zoneId, to, playerId: player.playerId });
        }
      }
    }
  }
}

/**
 * Tool Checkup text: a matching-type holder is healed, any other holder takes damage (Poison Barb),
 * and a holder that damaged the opposing Active this turn takes counters (Life Orb). Damage lands
 * now (and the holder joins `affected` for the Knock Out sweep); the heals are returned so they
 * run with the other between-turns heals. Blocked by a Stadium that stops Tool effects.
 */
function applyToolCheckupEffects(draft, { events, affected }) {
  const heals = [];
  for (const [playerId, player] of Object.entries(draft.players || {})) {
    const shown = stadiumFor(draft, playerId);
    if (stadiumBlocksToolEffects(shown?.card || shown)) continue;
    const sideCards = [...(player.zones?.active || []), ...(player.zones?.bench || [])];
    for (const root of sideCards) {
      if (isAttached(root)) continue;
      const top = topPokemonCard(sideCards, root) || root;
      const takeDamage = (tool, damage) => {
        root.damage = (root.damage || 0) + damage;
        events.push({ type: 'checkupAbilityDamage', source: tool.name, instanceId: root.instanceId, playerId, damage });
        affected.push({ card: root, playerId });
      };
      const damagedOpponent = root.damagedOpponentActiveTurn === (Number(draft.turn?.number) || 1);
      for (const tool of sideCards.filter((c) => c.attachedTo === root.instanceId)) {
        const counters = damagedOpponent ? toolCheckupCountersAfterDamaging(tool) : 0;
        if (counters > 0) takeDamage(tool, counters * 10);
        const effect = toolCheckupEffect(tool);
        if (!effect) continue;
        if (pokemonHasType(top, effect.symbol.toLowerCase())) {
          heals.push(() => {
            const before = root.damage || 0;
            if (before <= 0 || stadiumBlocksHealing(draft.stadium) || healBlockedByAbility(draft, root)) return;
            root.damage = Math.max(0, before - effect.heal);
            events.push({ type: 'damageUpdated', instanceId: root.instanceId, damage: root.damage, healed: before - root.damage, source: tool.name });
          });
          continue;
        }
        takeDamage(tool, effect.damage);
      }
    }
  }
  return heals;
}

/**
 * "Put 6 damage counters instead of 2" replaces the condition's own counters, so two
 * replacements of the same counters don't add up: only the largest one applies to each
 * Pokémon (two Infernape Flaming Fighter, ruling 126). Maps target card → that effect.
 */
function largestReplacementPerTarget(effects) {
  const best = new Map();
  for (const effect of effects) {
    if (effect.insteadOf == null) continue;
    for (const { card } of effect.targets) {
      if (!best.has(card) || effect.count > best.get(card).count) best.set(card, effect);
    }
  }
  return best;
}

/**
 * Pokémon Checkup damage from abilities (design 034 slice 4): Froslass, Magmortar,
 * Pecharunt, Team Rocket's Tyranitar, Trevenant. Applied after the per-condition
 * Checkup damage and before between-turns Stadium damage, with a Knockout sweep.
 */
function applyCheckupAbilities(draft, { events, ctx, betweenEffects = [], checkupEffects }) {
  const entries = inPlayEntries(draft);
  // Read before the condition flips: a Burn the flip cures still got its Heatran counter.
  const effects = (checkupEffects ?? parseCheckupAbilities(entries, ctx)).map((effect) => ({ ...effect, fromAbility: true }));
  for (const effect of betweenEffects) {
    if (effect.kind !== 'damage') continue;
    const targets = resolveBetweenTurnsTargets(effect, entries, effect.playerId);
    if (targets.length > 0) effects.push({ ...effect, targets });
  }
  const replacement = largestReplacementPerTarget(effects);
  const affected = [];
  // Tools with their own Checkup text (Poison Barb): every Pokémon holding one, on both sides.
  const toolHeals = applyToolCheckupEffects(draft, { events, affected });
  for (const effect of effects) {
    for (const target of effect.targets) {
      if (effect.insteadOf != null && replacement.get(target.card) !== effect) continue;
      // I219: "Prevent all effects of your opponent's Pokémon's Abilities done to this Pokémon."
      if (
        effect.fromAbility &&
        target.playerId !== effect.playerId &&
        cardEffectShielded(draft, { owner: draft.players[target.playerId], root: target.card, source: 'Ability' })
      ) {
        continue;
      }
      const zones = draft.players[target.playerId]?.zones;
      if (![...(zones?.active || []), ...(zones?.bench || [])].includes(target.card)) continue;
      const damage = effect.count * 10;
      target.card.damage = (target.card.damage || 0) + damage;
      events.push({
        type: 'checkupAbilityDamage',
        source: effect.source,
        instanceId: target.card.instanceId,
        playerId: target.playerId,
        damage,
      });
      affected.push(target);
    }
  }
  // Between-turns heals resolve before the Knock Out sweep, so a heal and the
  // damage it offsets in the same phase cancel instead of Knocking Out (I163).
  for (const heal of toolHeals) heal();
  for (const effect of betweenEffects) {
    if (effect.kind !== 'heal') continue;
    if (stadiumBlocksHealing(draft.stadium)) continue;
    const targets = resolveBetweenTurnsTargets(effect, entries, effect.playerId);
    for (const { card } of targets) {
      const before = card.damage || 0;
      if (before <= 0 || healBlockedByAbility(draft, card)) continue;
      card.damage = Math.max(0, before - effect.amount);
      events.push({
        type: 'damageUpdated',
        instanceId: card.instanceId,
        damage: card.damage,
        healed: before - card.damage,
        source: effect.source,
      });
    }
  }
  for (const { card, playerId } of affected) {
    if (isGameConcluded(draft)) break;
    const hp = cardEffectiveHp(draft, card, playerId);
    if (hp > 0 && (card.damage || 0) >= hp) {
      handleKnockout(draft, {
        victimPlayerId: playerId,
        attackerPlayerId: Object.keys(draft.players || {}).find(
          (id) => id !== playerId
        ),
        victim: card,
        events,
      });
    }
  }
}

/**
 * Origin Forme Dialga ex Time Sickness: each Checkup puts 1 damage counter on a Basic Active
 * Pokémon and 2 on an Evolution one while the marker holds. Two copies of the marker do not stack.
 */
function applyCheckupCounterMarkers(draft, { events }) {
  for (const pid of Object.keys(draft.players || {})) {
    if (isGameConcluded(draft)) return;
    forEachActive(draft.players[pid], (active) => {
      if (!isGameConcluded(draft)) applyCheckupCounterMarker(draft, pid, active, { events });
    });
  }
}

function applyCheckupCounterMarker(draft, pid, active, { events }) {
  const marker = activeAttackMarkers(draft, pid, active).find((m) => m.kind === 'checkupCounters');
  if (!marker) return;
  const view = inPlayView(draft, active);
  const stage = normalizeStage(view.stage);
  const evolved = (stage && stage !== 'Basic') || isEvolutionCard(view);
  const counters = evolved ? marker.evolution : marker.basic;
  if (!(counters > 0)) return;
  active.damage = (active.damage || 0) + counters * 10;
  events.push({ type: 'checkupDamage', instanceId: active.instanceId, condition: marker.sourceAttack, damage: counters * 10, playerId: pid });
  const hp = cardEffectiveHp(draft, active, pid);
  if (hp > 0 && active.damage >= hp) {
    handleKnockout(draft, {
      victimPlayerId: pid,
      attackerPlayerId: Object.keys(draft.players).find((id) => id !== pid),
      victim: active,
      events,
    });
  }
}

/**
 * Mandatory end-of-turn ability effects (Great Tusk ex Quaking Demolition:
 * discard the top 5 cards of your deck while it is in the Active Spot). Optional
 * end-of-turn abilities are activated through useAbility instead.
 */
function applyEndOfTurnAbilities(draft, { events, ctx, endingPlayerId }) {
  if (!endingPlayerId) return;
  const entries = inPlayEntries(draft).filter(
    (entry) => entry.playerId === endingPlayerId
  );
  const effects = parseEndOfTurnAbilities(entries, ctx);
  for (const effect of effects) {
    if (effect.kind !== 'discardTop' || !(effect.n > 0)) continue;
    const player = draft.players[effect.playerId];
    const deck = player?.zones?.deck || [];
    const count = Math.min(effect.n, deck.length);
    const discarded = deck.splice(0, count);
    for (const card of discarded) discardCardToPlayerZone(player, card);
    events.push({
      type: 'cardsDiscarded',
      playerId: effect.playerId,
      count,
      source: effect.source,
      cards: discarded.map((c) => c.instanceId),
    });
  }
}

/**
 * Wishiwashi Scatter: at the end of the opponent's turn the holder's owner flips a coin for each damaged
 * holder; on tails the Pokémon and every card attached to it are shuffled into their deck. A vacated Active
 * Spot is promoted by the Knock Out settle that follows the end-of-turn effects.
 */
function applyEndOfOpponentTurnShuffles(draft, { rng, events, endingPlayerId }) {
  if (!endingPlayerId) return;
  for (const ownerId of Object.keys(draft.players || {})) {
    if (ownerId === endingPlayerId) continue;
    const owner = draft.players[ownerId];
    const entries = inPlayEntries(draft).filter((entry) => entry.playerId === ownerId);
    for (const hit of parseEndOfOpponentTurnShuffles(entries, abilitySideContext(draft, ownerId))) {
      const face = flipCoin(rng);
      events.push({ type: 'coinFlipped', playerId: ownerId, face, source: hit.source, instanceId: hit.holder.instanceId });
      if (face !== 'tails') continue;
      const zoneId = ['active', 'bench'].find((id) => (owner.zones?.[id] || []).includes(hit.holder));
      if (!zoneId) continue;
      const stack = moveStackBetweenZones(owner.zones[zoneId], owner.zones.deck, hit.holder.instanceId);
      for (const card of stack) {
        card.attachedTo = null;
        card.damage = 0;
        clearConditions(card);
      }
      shuffleInPlace(rng, owner.zones.deck);
      events.push({ type: 'cardMoved', instanceId: hit.holder.instanceId, from: zoneId, to: 'deck', playerId: ownerId, reason: 'ability-shuffle-self' });
      events.push({ type: 'deckShuffled', playerId: ownerId });
      if (zoneId === 'active' && !(owner.zones.active || []).some(isRoot)) owner.promotionPending = true;
    }
  }
}

/**
 * Volcarona Flame Body, read at its owner's Checkup: the holder's own flip (heads Burns the
 * opponent's Active). Immunity is `addCondition`'s to refuse.
 */
function applyAttackedLastTurnBurns(draft, { rng, events, endingPlayerId, ctx }) {
  if (!endingPlayerId) return;
  const entries = inPlayEntries(draft).filter((entry) => entry.playerId === endingPlayerId);
  for (const burn of parseAttackedLastTurnBurns(entries, ctx)) {
    const opponentId = Object.keys(draft.players || {}).find((id) => id !== burn.playerId);
    const face = flipCoin(rng);
    events.push({
      type: 'coinFlipped',
      playerId: burn.playerId,
      face,
      source: burn.source,
      instanceId: burn.holder.instanceId,
    });
    if (face !== 'heads') continue;
    // "The opponent's Active Pokémon" with nobody to choose: every Active (design 094 R12).
    forEachActive(draft.players[opponentId], (target) => {
      if (!target || !addConditionInPlay(draft, target, 'Burned')) return;
      events.push({
        type: 'specialConditionUpdated',
        instanceId: target.instanceId,
        condition: 'Burned',
        conditions: listConditions(target),
      });
    });
  }
}

function checkupActivePokemon(draft, pid, active, { rng, events, endingPlayerId, sleepLocks, abilityAsleepFlips }) {
  if (!active || !hasAnyCondition(active)) return;

  // Every condition resolves, in rules order, and the Knockout check runs once after
  // all Checkup damage (audit A-1: this used to be an else-if chain over one string).
  // Checkup flips are reported like any other, so the client's coin ceremony shows them.
  const flip = (condition) => {
    const face = (rng ? rng.next() : 0.5) < 0.5 ? 'heads' : 'tails';
    events.push({ type: 'coinFlipped', playerId: pid, face, source: condition, instanceId: active.instanceId });
    return face;
  };
  // A statusLock Pokémon (Dead End GX) recovers from nothing: the flip happens, the condition stays.
  const cleared = (condition) => {
    if (!removeCondition(active, condition)) return;
    events.push({
      type: 'statusCleared',
      condition,
      instanceId: active.instanceId,
      playerId: pid,
    });
  };
  const checkupDamage = (condition, damage) => {
    active.damage = (active.damage || 0) + damage;
    events.push({
      type: 'checkupDamage',
      instanceId: active.instanceId,
      condition,
      damage,
      playerId: pid,
    });
  };

  const checkupShown = stadiumFor(draft, pid);
  const checkupStadium = checkupShown?.card || checkupShown;
  if (hasCondition(active, 'Poisoned')) {
    const poisonHeal = abilityPoisonHeal(inPlayView(draft, active), sideContextFor(draft, pid));
    if (!poisonHeal) {
      // Perilous Jungle / Virbank City Gym: more counters on each Poisoned Pokémon at Checkup.
      const stadiumExtra = checkupStadium
        ? stadiumCheckupPoisonBonusFor(checkupStadium, inPlayView(draft, active))
        : 0;
      checkupDamage('Poisoned', poisonCheckupDamage(active) + stadiumExtra);
    } else if (poisonHeal.heal > 0 && (active.damage || 0) > 0 && !healBlockedByAbility(draft, active)) {
      const before = active.damage;
      active.damage = Math.max(0, before - poisonHeal.heal);
      events.push({
        type: 'damageUpdated',
        instanceId: active.instanceId,
        damage: active.damage,
        healed: before - active.damage,
        source: 'Poison Heal',
      });
    }
  }
  if (hasCondition(active, 'Burned')) {
    checkupDamage('Burned', burnCheckupDamage(active));
    // Wela Volcano Park: the Burned flip happens but can't remove the condition.
    const burnedMods = stadiumCheckupCoinModifiers(checkupStadium, { condition: 'Burned' });
    if (flip('Burned') === 'heads' && !burnedMods?.burnedPersists) cleared('Burned');
  }
  if (hasCondition(active, 'Asleep') && !sleepRecoveryBlocked(active, sleepLocks)) {
    // Slumbering Forest: 2 coins instead of 1; either tails keeps it Asleep.
    // Stir and Snooze (Snorlax / Slaking) grants the same from the holder (I163).
    const asleepMods = stadiumCheckupCoinModifiers(checkupStadium, { condition: 'Asleep' });
    // Snorlax Thumping Snore (corpus Lost Origin 143): this Asleep flips 2 coins (compendium 1756).
    const asleepFlips = Math.max(
      asleepMods?.asleepFlips ?? (abilityAsleepFlips(active) || 1),
      active.asleepFlips || 0
    );
    let asleepHeads = 0;
    for (let i = 0; i < asleepFlips; i++) {
      if (flip('Asleep') === 'heads') asleepHeads++;
    }
    if (asleepHeads === asleepFlips) cleared('Asleep');
  }
  // Under official Pokémon TCG rules, Paralysis is only cured at the end of that player's turn.
  if (
    hasCondition(active, 'Paralyzed') &&
    (!endingPlayerId || pid === endingPlayerId)
  ) {
    cleared('Paralyzed');
  }

  const activeHp = cardEffectiveHp(draft, active, pid);
  if (activeHp && active.damage >= activeHp) {
    const oppId = Object.keys(draft.players).find((id) => id !== pid);
    handleKnockout(draft, {
      victimPlayerId: pid,
      attackerPlayerId: oppId,
      victim: active,
      events,
    });
  }
}

/**
 * Between-turns Tool effects (design 075 slice 13): Lum Berry cures all Special Conditions and
 * is discarded (compendium 738); Sitrus Berry heals 30 once its holder has 3+ damage counters,
 * then is discarded (1170). Both sides' Tools are read; a negated Tool does nothing.
 */
function applyBetweenTurnsTools(draft, { events }) {
  for (const [playerId, player] of Object.entries(draft.players || {})) {
    const shown = stadiumFor(draft, playerId);
    if (stadiumBlocksToolEffects(shown?.card || shown)) continue;
    for (const zoneId of ['active', 'bench']) {
      const zone = player.zones?.[zoneId] || [];
      for (const root of zone.filter(isRoot)) {
        for (const effect of toolBetweenTurnsEffects(root, zone)) {
          if (!applyBetweenTurnsTool(draft, { player, root, effect, events })) continue;
          discardSpentTool(player, zoneId, effect.tool, events);
        }
      }
    }
  }
}

/** Applies one between-turns Tool effect; false when its condition isn't met (the Tool stays). */
function applyBetweenTurnsTool(draft, { player, root, effect, events }) {
  if (effect.kind === 'cureAll') {
    if (!hasAnyCondition(root)) return false;
    clearConditions(root);
    events.push({ type: 'conditionsCleared', instanceId: root.instanceId, playerId: player.playerId, reason: 'lum-berry' });
    return true;
  }
  if (effect.kind !== 'heal') return false;
  if (Math.floor((root.damage || 0) / 10) < (effect.minCounters || 0)) return false;
  if (stadiumBlocksHealing(draft.stadium?.card || draft.stadium || null) || healBlockedByAbility(draft, root)) return false;
  const heal = Math.min(root.damage || 0, effect.amount || 0);
  root.damage = (root.damage || 0) - heal;
  events.push({ type: 'damageUpdated', instanceId: root.instanceId, damage: root.damage, healed: heal, source: effect.tool.name });
  return true;
}

function discardSpentTool(player, zoneId, tool, events) {
  const zone = player.zones[zoneId];
  const index = zone.indexOf(tool);
  if (index < 0) return;
  zone.splice(index, 1);
  tool.attachedTo = null;
  const to = discardCardToPlayerZone(player, tool);
  events.push({ type: 'cardMoved', instanceId: tool.instanceId, from: zoneId, to, playerId: player.playerId });
}

/**
 * The turn-end sequence (design 075 slice 7): end-of-turn effects run BEFORE
 * Pokemon Checkup ("at the end of your turn" happens before the between-turns
 * step), and each Knockout wave settles Prizes first, promotions second, with
 * the next-turn player first (rulings 815, 817, 818). `draft.turnEnd` holds the
 * resumable step machine; every command tail's `continueTurnEnd` advances it
 * until a pendingChoice suspends or the turn advanced.
 */
export function turnOrderFrom(draft) {
  const ids = Object.keys(draft.players || {});
  if (ids.length < 2) return ids;
  const current = draft.turnEnd?.endingPlayerId || draft.turn?.player;
  const next = ids.find((id) => id !== current) || ids[0];
  return [next, current];
}

function knockoutsUnsettled(draft) {
  const queued = ['__koSearches', '__koEnergyMoves', '__koHandDiscards', '__koToolCounters', '__toolEnergyBench', '__attackerEnergyToHand'];
  if (queued.some((key) => draft[key]?.length > 0)) return true;
  return Object.keys(draft.players || {}).some(
    (pid) =>
      (draft.players[pid].flags?.prizesOwed || 0) > 0 ||
      draft.players[pid].promotionPending
  );
}

/**
 * Settles the Knockouts a command left behind, once. Knock Out effects (Energy moves, searches,
 * hand discards, counters) resolve first; then Prizes are taken before any replacement is
 * promoted, the player whose turn is next going first during a turn end (design 075 slice 7;
 * compendium 817, 815, 818). Each step yields to a pendingChoice.
 */
export function settleKnockouts(draft, { events }) {
  settleKoEnergyMoves(draft, { events });
  settleToolEnergyBenchMoves(draft);
  settleAttackerEnergyToHand(draft, { events });
  // Design 094: a role-swap Stadium arriving or leaving flips roles; the promotion below then moves
  // the lone Pokémon to the Bench row (entry) or fills an empty Active Spot (leaving).
  // Cloud Nine is read first: a Stadium it prevents never flips the roles (R19).
  syncStadiumNegation(draft);
  settleZoneRoles(draft, { events });
  settleKoSearches(draft, { events });
  settleKoHandDiscards(draft, { events });
  settleKoToolCounters(draft, { events });
  const order = draft.turnEnd ? turnOrderFrom(draft) : undefined;
  settlePrizeEntitlements(draft, { events, order });
  settlePromotionChoices(draft, { events, order });
}

/** Settles the Knockout queue to a fixpoint or a pendingChoice (the turn-end sequence's KO steps). */
export function settleKnockoutQueue(draft, { events }) {
  for (let pass = 0; pass < 8; pass++) {
    if (isGameConcluded(draft) || draft.pendingChoice) return;
    if (!knockoutsUnsettled(draft)) return;
    settleKnockouts(draft, { events });
  }
}

/** Begins the resumable turn-end sequence for `endingPlayerId`. */
export function beginTurnEnd(draft, { endingPlayerId, nextPlayerId, events, rng = null, wasTiebreak = false }) {
  // A tiebreak is not a conclusion: the sudden-death pass still runs the sequence.
  if (draft.turn?.phase === 'ended') return;
  const ids = Object.keys(draft.players || {});
  const next = nextPlayerId || ids.find((id) => id !== endingPlayerId) || ids[0];
  if (!next) return;
  draft.turnEnd = { endingPlayerId, nextPlayerId: next, step: 'kos', wasTiebreak };
  continueTurnEnd(draft, { rng, events });
}

/**
 * Advances the turn-end step machine: [kos] -> end-of-turn effects ->
 * [endOfTurnKos] -> Pokemon Checkup -> [checkupKos] -> advance. Returns on a
 * pendingChoice (the answering command's tail resumes here), on game end, or
 * after the turn advanced.
 */
export function continueTurnEnd(draft, { rng, events }) {
  const turnEnd = draft.turnEnd;
  if (!turnEnd) return;
  for (let guard = 0; guard < 16; guard++) {
    // A tiebreak is not a conclusion for the sequence: the sudden-death pass
    // still hands the turn over (1.2).
    if (draft.turn?.phase === 'ended') {
      delete draft.turnEnd;
      return;
    }
    if (draft.pendingChoice) return;
    switch (turnEnd.step) {
      case 'kos':
        // Knockouts the ending play caused (the attack): Prizes and promotion
        // settle here first (rulings 817, 815, 818).
        settleKnockoutQueue(draft, { events });
        if (draft.pendingChoice) return;
        turnEnd.step = 'endOfTurn';
        break;
      case 'endOfTurn': {
        // Optional "at the end of your turn" Abilities are offered before the
        // mandatory end-of-turn effects (design 075 slice 8, rulings 2135,
        // 1869, 1738). The choice resume (choice.mjs) records the holder that
        // was used in `eotOffered`, so the rest are offered again; an empty
        // selection sets `eotClosed`.
        const holders = listEndOfTurnAbilityHolders(inPlayEntries(draft), {
          ...abilitySideContext(draft, turnEnd.endingPlayerId),
          endOfTurnWindow: true,
        });
        const used = draft.players[turnEnd.endingPlayerId]?.flags?.abilitiesUsed || {};
        const eligible = turnEnd.eotClosed
          ? []
          : holders.filter(
              (h) =>
                !(turnEnd.eotOffered || []).includes(h.holder.instanceId) &&
                !h.holder.abilityUsed &&
                !used[h.holder.instanceId]
            );
        if (eligible.length > 0) {
          draft.pendingChoice = createPendingChoice({
            player: turnEnd.endingPlayerId,
            source: 'End of turn',
            prompt: 'End of turn: use an Ability?',
            options: eligible.map((h) => ({ instanceId: h.holder.instanceId, name: h.label, type: 'option' })),
            min: 0,
            max: 1,
            resumeToken: {
              effectType: 'endOfTurnAbility',
              initiatorPlayerId: turnEnd.endingPlayerId,
            },
          });
          return;
        }
        runEndOfTurnEffects(draft, { events, endingPlayerId: turnEnd.endingPlayerId, rng });
        turnEnd.step = 'endOfTurnKos';
        break;
      }
      case 'endOfTurnKos':
        settleKnockoutQueue(draft, { events });
        if (draft.pendingChoice) return;
        turnEnd.step = 'checkup';
        break;
      case 'checkup':
        // "Take another turn after this one. (Skip Pokémon Checkup.)" (Yoga Loop, Timeless-GX).
        if (!draft.players[turnEnd.endingPlayerId]?.flags?.extraTurn) {
          runPokemonCheckup(draft, { rng, events, endingPlayerId: turnEnd.endingPlayerId });
        }
        turnEnd.step = 'checkupKos';
        break;
      case 'checkupKos':
        settleKnockoutQueue(draft, { events });
        if (draft.pendingChoice) return;
        turnEnd.step = 'advance';
        break;
      case 'advance': {
        const { wasTiebreak, endingPlayerId } = turnEnd;
        let { nextPlayerId } = turnEnd;
        // An extra turn granted by the attack (design 075 slice 20) — even when its Knock Out
        // suspended the turn end on a Prize or promotion choice — goes to the same player.
        const endingFlags = draft.players[endingPlayerId]?.flags;
        if (endingFlags?.extraTurn) {
          delete endingFlags.extraTurn;
          nextPlayerId = endingPlayerId;
        }
        delete draft.turnEnd;
        // A tiebreak pass hands the turn over even when the Checkup created a
        // tie (sudden death 1.2): the opponent must be able to contest.
        if (wasTiebreak || !isGameConcluded(draft)) {
          advanceTurn(draft, { nextPlayerId, events });
        }
        return;
      }
      default:
        delete draft.turnEnd;
        return;
    }
  }
}

/**
 * End-of-turn effects: "at the end of your turn" cards (design 075 slice 7). Leftovers-type
 * heals and end-of-turn Ability heals first, then the timers that expire with the turn.
 */
export function runEndOfTurnEffects(draft, { events, endingPlayerId = draft.turn?.player, rng = null }) {
  const triggerCtx = abilitySideContext(draft, endingPlayerId);
  applyEndOfTurnToolHeals(draft, { endingPlayerId, events });
  applyDeferredActiveHeal(draft, { endingPlayerId, events });
  applyDeferredSelfConditions(draft, { endingPlayerId, events });
  applyEndOfTurnAbilityHeals(draft, { endingPlayerId, ctx: triggerCtx, events });
  runEndOfTurnSpecialEnergies(draft, { events });
  discardEndOfTurnSpecialEnergies(draft, { endingPlayerId, events });
  discardEndOfTurnTools(draft, { endingPlayerId, events });
  discardExpiredSelfTools(draft, { events });
  settleAttachedTrainersAtTurnEnd(draft, { events });
  applyEndOfTurnAbilities(draft, { events, ctx: triggerCtx, endingPlayerId });
  applyEndOfOpponentTurnShuffles(draft, { rng, events, endingPlayerId });
}

/** Pokemon Checkup: conditions, Checkup abilities, between-turns Stadium damage. */
export function runPokemonCheckup(
  draft,
  { rng, events, endingPlayerId = draft.turn?.player }
) {
  resolveDeferredKnockouts(draft, { events });
  applyBetweenTurnsTools(draft, { events });
  // A condition landed this command (the attack that ended the turn) on a Pokémon whose
  // special Energy makes it immune never reaches Checkup.
  applySpecialEnergyStatusImmunity(draft, { events });
  applyAbilitySleepLocks(draft, { events });
  applyStadiumStatusImmunity(draft, { events });
  const triggerCtx = abilitySideContext(draft, endingPlayerId);
  // "Between turns" abilities (I163): the pre-Checkup wording family.
  const betweenEffects = parseBetweenTurnsAbilities(inPlayEntries(draft), triggerCtx);
  const checkupEffects = parseCheckupAbilities(inPlayEntries(draft), triggerCtx);
  // Whimsicott Prankster: a sleeping Active the lock names keeps its Sleep and flips no coin.
  const sleepLocks = parseSleepRecoveryLocks(inPlayEntries(draft), triggerCtx);
  const abilityAsleepFlips = (card) => {
    let flips = 0;
    for (const effect of betweenEffects) {
      if (effect.kind === 'sleepFlips' && effect.holder === card) {
        flips = Math.max(flips, effect.flips);
      }
    }
    return flips;
  };

  // Each Active Pokémon has its own Checkup; under a role swap, every one in Bench-row order (design 094 R7, R12).
  for (const pid of Object.keys(draft.players || {})) {
    forEachActive(draft.players[pid], (active) =>
      checkupActivePokemon(draft, pid, active, { rng, events, endingPlayerId, sleepLocks, abilityAsleepFlips })
    );
  }

  // Volcarona Flame Body burns after this Checkup's own conditions, so the Burn's damage starts
  // at the next Checkup, as a condition placed by an ability does.
  applyAttackedLastTurnBurns(draft, { rng, events, endingPlayerId, ctx: triggerCtx });

  // Pokémon Checkup abilities resolve after the conditions and before the
  // between-turns Stadium damage (design 034 slice 4).
  applyCheckupAbilities(draft, { events, ctx: triggerCtx, betweenEffects, checkupEffects });
  applyCheckupCounterMarkers(draft, { events });

  applyOpponentTurnStartBarriers(draft, { rng, events, ctx: triggerCtx, endingPlayerId });

  // Between-turns Stadium damage resolves after Pokémon Checkup.
  applyBetweenTurnsStadiumDamage(draft, { events });
}

/**
 * Compatibility wrapper (the oracle harness and older callers): the full
 * between-turns sequence in one shot - end-of-turn effects first, then Checkup
 * (design 075 slice 7 order).
 */
export function resolveCheckup(draft, { rng, events, endingPlayerId = draft.turn?.player }) {
  runEndOfTurnEffects(draft, { events, endingPlayerId, rng });
  runPokemonCheckup(draft, { rng, events, endingPlayerId });
}

/**
 * Gardevoir Magic Barrier: at the start of the opponent's turn the holder's side flips a coin, and
 * on heads its Active Pokémon takes no effects of the opponent's attacks that turn (damage still
 * lands). That turn starts right after the ending player's Checkup, so the flip is taken here, for
 * the ending player's holders, and the marker covers the turn that follows.
 */
function applyOpponentTurnStartBarriers(draft, { rng, events, ctx, endingPlayerId }) {
  if (isGameConcluded(draft) || !endingPlayerId) return;
  const entries = inPlayEntries(draft).filter((entry) => entry.playerId === endingPlayerId);
  const player = draft.players[endingPlayerId];
  const zone = player?.zones?.active || [];
  // "Its Active Pokémon" with nobody to choose: every Active (design 094 R12).
  const roots = [];
  forEachActive(player, (root) => root && roots.push(root));
  for (const { playerId, source } of parseOpponentTurnStartBarriers(entries, ctx)) {
    const face = (rng ? rng.next() : 0.5) < 0.5 ? 'heads' : 'tails';
    events.push({ type: 'coinFlipped', playerId, face, source, instanceId: roots[0]?.instanceId });
    if (face !== 'heads') continue;
    const turn = draft.turn?.number || 1;
    for (const root of roots) {
      addAttackMarker(root, {
        kind: 'effectPrevent',
        filter: null,
        fromTurn: markerFromTurn('opponentNextTurn', turn),
        untilTurn: markerUntilTurn('opponentNextTurn', turn),
        topId: topPokemonCard(zone, root).instanceId,
      });
    }
  }
}

/**
 * Tickling Machine gym1-119: "At the end of your opponent's next turn, your opponent puts those
 * cards back into his or her hand." The set-aside hand lives off the zones (trainer-steps
 * opponentHandSetAside) and comes back when the turn it names ends.
 */
function returnSetAsideHands(draft, { endingTurn, events }) {
  for (const player of Object.values(draft.players || {})) {
    const setAside = player?.setAsideHand;
    if (!setAside || (setAside.returnTurn || 0) > endingTurn) continue;
    player.zones.hand.push(...(setAside.cards || []));
    delete player.setAsideHand;
    events.push({ type: 'setAsideHandReturned', playerId: player.playerId, count: (setAside.cards || []).length });
  }
}

/**
 * Electivire ex Generator: "draw a second card at the start of your turn." One extra card, right
 * after the turn's own draw, however many holders are in play; an empty deck draws nothing.
 */
function applyOwnTurnStartDraws(draft, { nextPlayerId, events }) {
  if (isGameConcluded(draft)) return;
  const entries = inPlayEntries(draft).filter((entry) => entry.playerId === nextPlayerId);
  if (parseOwnTurnStartDraws(entries, abilitySideContext(draft, nextPlayerId), nextPlayerId).length === 0) return;
  const deck = draft.players[nextPlayerId].zones.deck;
  if (deck.length === 0) return;
  const [card] = deck.splice(0, 1);
  draft.players[nextPlayerId].zones.hand.push(card);
  events.push({ type: 'cardsDrawn', playerId: nextPlayerId, count: 1, cards: [{ instanceId: card.instanceId }] });
}

/**
 * Haunter Haunt: "If your opponent's Active Pokémon is affected by a Special Condition, draw a
 * card at the start of your turn." One draw per live holder, after the turn's own draw.
 */
function applyConditionTurnStartDraws(draft, { nextPlayerId, events }) {
  if (isGameConcluded(draft)) return;
  const draws = parseConditionTurnStartDraws(inPlayEntries(draft), abilitySideContext(draft, nextPlayerId), nextPlayerId);
  for (const { count } of draws) drawCards(draft.players[nextPlayerId], count, events);
}

/**
 * Landorus Abundance: a holder on the side that is not starting its turn may draw at the start of
 * that turn. The engine takes the optional draw whenever the deck has a card (no prompt exists for
 * it), and never draws from an empty deck.
 */
function applyOpponentTurnStartDraws(draft, { nextPlayerId, events }) {
  if (isGameConcluded(draft)) return;
  const entries = inPlayEntries(draft).filter((entry) => entry.playerId !== nextPlayerId);
  const draws = parseOpponentTurnStartDraws(entries, abilitySideContext(draft, nextPlayerId));
  for (const { playerId } of draws) {
    const deck = draft.players[playerId].zones.deck;
    // "You may draw": the draw is declined when it would leave no card for the holder's own turn.
    if (deck.length <= 1) continue;
    const [card] = deck.splice(0, 1);
    draft.players[playerId].zones.hand.push(card);
    events.push({
      type: 'cardsDrawn',
      playerId,
      count: 1,
      cards: [{ instanceId: card.instanceId }],
    });
  }
}

/**
 * Advances the turn to the next player, reset flags, and performs start-of-turn draw.
 */
export function advanceTurn(draft, { nextPlayerId, events }) {
  delete draft.attackDiscardedForDamage;
  delete draft.attackAttachedForDamage;
  delete draft.attackEnergyDiscarded;
  delete draft.attackBenchedFromDeck;
  delete draft.attackPleaRefused;
  returnSetAsideHands(draft, { endingTurn: draft.turn.number || 1, events });
  // The flags object is replaced wholesale below; a Checkup Knockout may have just
  // entitled the incoming player, and that entitlement must survive the reset so the
  // prize choice raised at the end of the command can be settled.
  const prizesOwed = draft.players[nextPlayerId].flags?.prizesOwed;
  const koedLastOppTurn = !!draft.players[nextPlayerId].flags?.koedOnOppTurn;
  const koedLastOppTurnVictims = draft.players[nextPlayerId].flags?.koedOnOppTurnVictims || [];
  // Game-scoped once-per-game markers live in `flags` too, so the wholesale
  // rebuild below must carry them across or they are silently forgotten — the
  // Legacy Energy prize reduction was spent again on a later KO.
  const legacyPrizeReductionUsed = !!draft.players[nextPlayerId].flags?.legacyPrizeReductionUsed;

  // Prizes taken earlier in this command belong to the turn that is ending.
  recordPrizesTakenFromEvents(draft, events);
  draft.turn.player = nextPlayerId;
  draft.turn.number = (draft.turn.number || 1) + 1;
  draft.turn.phase = 'main';
  expirePlayLocks(draft, draft.turn.number);

  if (!draft.players[nextPlayerId].flags) {
    draft.players[nextPlayerId].flags = {};
  }
  draft.players[nextPlayerId].flags = {
    energyAttached: false,
    attackerAttacked: false,
    attacksThisTurn: 0,
    retreatedThisTurn: false,
    supporterPlayed: false,
    stadiumPlayedThisTurn: false,
    stadiumUsedThisTurn: false,
    abilitiesUsed: {},
    evolved: {},
    briarActive: false,
    koedLastOppTurn,
    koedLastOppTurnVictims,
    ...(prizesOwed ? { prizesOwed } : {}),
    ...(legacyPrizeReductionUsed ? { legacyPrizeReductionUsed } : {}),
  };
  for (const p of Object.values(draft.players || {})) {
    if (p.playerId !== nextPlayerId && p.flags) {
      p.flags.briarActive = false;
      delete p.flags.koLostZoneTurn;
      delete p.flags.turnDamageBonuses;
      delete p.flags.gxReuseTypes;
      delete p.flags.ignoreDefenderEffectsTurn;
      delete p.flags.evolutionAttacksTurn;
      delete p.flags.willFirstCoin;
      delete p.flags.turnAttackRiders;
      delete p.flags.freeEvolveRoots;
      delete p.flags.energyAttachPlan;
    }
    // Timed activated-Ability effects whose window closed (design 075 slice 3).
    pruneAbilityEffects(p, draft.turn.number);
  }

  // Reset once-per-turn ability markers on in-play Pokemon
  const inPlay = [
    ...(draft.players[nextPlayerId].zones?.active || []),
    ...(draft.players[nextPlayerId].zones?.bench || []),
  ];
  for (const card of inPlay) {
    card.abilityUsed = false;
  }

  // Design 044: the turn starts, then its player draws (the rulebook's order),
  // so the client shows the turn banner before the drawn card.
  events.push({
    type: 'turnStarted',
    player: nextPlayerId,
    number: draft.turn.number,
  });

  const deck = draft.players[nextPlayerId].zones.deck;
  const hand = draft.players[nextPlayerId].zones.hand;
  // Goo Trap: a locked player takes no turn-start draw (and cannot deck out by not drawing).
  if (isDrawLocked(draft.players[nextPlayerId])) {
    applyOpponentTurnStartDraws(draft, { nextPlayerId, events });
    return;
  }
  // Litwick Waxy: the turn's own draw is skipped (so a skipped draw cannot deck the player out);
  // the extra turn-start draws below are separate effects and still run.
  const drawSkipped = turnStartDrawSkipped(
    inPlayEntries(draft),
    abilitySideContext(draft, nextPlayerId),
    nextPlayerId
  );
  if (!drawSkipped && deck.length === 0) {
    const oppId = Object.keys(draft.players).find((id) => id !== nextPlayerId);
    setGameEnded(draft, { winner: oppId, reason: 'deck-out', events });
  } else if (!drawSkipped) {
    const [card] = deck.splice(0, 1);
    hand.push(card);
    events.push({
      type: 'cardsDrawn',
      playerId: nextPlayerId,
      count: 1,
      cards: [{ instanceId: card.instanceId }],
    });
  }
  applyNextTurnDraws(draft, { nextPlayerId, events });
  applyOwnTurnStartDraws(draft, { nextPlayerId, events });
  applyConditionTurnStartDraws(draft, { nextPlayerId, events });
  applyOpponentTurnStartDraws(draft, { nextPlayerId, events });
  applyEnergyDiscardedDraws(draft, { nextPlayerId, events });
}

/**
 * Houndstone ex Ghosting: "At the start of your next turn, draw an additional card." The count the
 * attack left on the player is drawn right after the turn's own draw, then spent (Desperation GX's
 * per-turn count is not spent).
 */
function applyNextTurnDraws(draft, { nextPlayerId, events }) {
  const player = draft.players[nextPlayerId];
  // Celesteela GX Desperation GX: extraTurnStartDraws is owed at every turn start for the rest of the game.
  const owed = (player?.nextTurnDraws || 0) + (player?.extraTurnStartDraws || 0);
  if (owed === 0) return;
  delete player.nextTurnDraws;
  if (isGameConcluded(draft)) return;
  const drawn = player.zones.deck.splice(0, owed);
  if (drawn.length === 0) return;
  player.zones.hand.push(...drawn);
  events.push({
    type: 'cardsDrawn',
    playerId: nextPlayerId,
    count: drawn.length,
    cards: drawn.map((card) => ({ instanceId: card.instanceId })),
  });
}

const DRAGONS_AMBITION = /if this pok[eé]mon discarded energy last turn, draw a card/;

/**
 * Mega Charizard X ex Dragon's Ambition (customhb): "If this Pokémon discarded Energy last turn,
 * draw a card." At the start of its player's turn, a holder that lost Energy to the discard pile
 * during that player's previous turn draws 1 card (trackEnergyDiscards stamps the turn).
 */
function applyEnergyDiscardedDraws(draft, { nextPlayerId, events }) {
  if (isGameConcluded(draft)) return;
  const player = draft.players[nextPlayerId];
  const ctx = sideContextFor(draft, nextPlayerId);
  for (const zoneId of ['active', 'bench']) {
    for (const root of player.zones[zoneId] || []) {
      if (isAttached(root) || root.energyDiscardedTurn !== draft.turn.number - 2) continue;
      const view = inPlayView(draft, root);
      if (!DRAGONS_AMBITION.test(cardAbilityText(view)) || isAbilitySuppressed(view, ctx)) continue;
      if (player.zones.deck.length === 0) continue;
      const [card] = player.zones.deck.splice(0, 1);
      player.zones.hand.push(card);
      events.push({ type: 'cardsDrawn', playerId: nextPlayerId, count: 1, cards: [{ instanceId: card.instanceId }], source: view.name });
    }
  }
}

/**
 * Stamps `energyDiscardedTurn` on Dragon's Ambition holders whose attached Energy went to the
 * discard pile since the last command, with the turn of the holder's player it happened in.
 * Runs after every command; other Pokémon carry no snapshot.
 */
export function trackEnergyDiscards(draft) {
  for (const playerId of Object.keys(draft.players || {})) {
    const player = draft.players[playerId];
    const discardIds = new Set((player.zones.discard || []).map((c) => c.instanceId));
    for (const zoneId of ['active', 'bench']) {
      const zone = player.zones[zoneId] || [];
      for (const root of zone) {
        if (isAttached(root) || !DRAGONS_AMBITION.test(cardAbilityText(inPlayView(draft, root)))) continue;
        const now = zone.filter((c) => c.attachedTo === root.instanceId && isEnergy(c)).map((c) => c.instanceId);
        if ((root.energyIdsSeen || []).some((id) => discardIds.has(id))) {
          const turn = Number(draft.turn?.number) || 1;
          root.energyDiscardedTurn = draft.turn?.player === playerId ? turn : turn - 1;
        }
        root.energyIdsSeen = now;
      }
    }
  }
}

/**
 * Ends the acting player's turn from inside a card effect (Lumiose City: "If a
 * player searches their deck in this way, their turn ends."). Mirrors the `pass`
 * path — Checkup first, then advance only while the game is still live.
 */
export function endTurnFromEffect(draft, { playerId, activeRng, events }) {
  if (isGameConcluded(draft)) return;
  const oppId = Object.keys(draft.players || {}).find((id) => id !== playerId);
  if (!oppId) return;
  beginTurnEnd(draft, { endingPlayerId: playerId, nextPlayerId: oppId, rng: activeRng, events });
}

export function setupCommand({ state, draft, payload, activeRng, events }) {
  // Design 051 / I202: both decks are dealt under one format's Prize count.
  const mismatch = deckFormatMismatch(state);
  if (mismatch) {
    return {
      state,
      events: [],
      pendingChoice: state.pendingChoice,
      error: 'format_mismatch',
      reason: `Deck formats differ: ${mismatch.map((p) => `${p.playerId} ${p.format}`).join(', ')}`,
    };
  }
  const setupResult = setupGame(draft, {
    firstPlayerId: payload?.firstPlayerId,
    rng: activeRng,
  });
  if (setupResult.error) {
    return {
      state,
      events: [],
      pendingChoice: state.pendingChoice,
      error: setupResult.error,
      reason: `${setupResult.playerId}'s deck has no Basic Pokémon`,
    };
  }
  events.push(...setupResult.events);
}

export function takeTurnCommand({ draft, activeRng, events, playerId }) {
  const oppId = Object.keys(draft.players || {}).find(
    (id) => id !== playerId
  );
  // A pass issued during the sudden-death tiebreak hands the turn over so
  // the opponent can contest the first Prize (1.2). A Checkup that *creates*
  // a tie in this same command must not advance, or the tie would never be
  // resolvable — hence the entry-phase snapshot.
  const wasTiebreak = draft.turn?.phase === 'tiebreak';
  beginTurnEnd(draft, { endingPlayerId: playerId, nextPlayerId: oppId, rng: activeRng, events, wasTiebreak });
}

// Deck bootstrap (design 002 slice 3.4e / I16). Mints instanceId through the same
// draft.nextInstanceId counter every other card-creating command uses, and — critically —
// runs through applyCommand so it lands in commandLog. Undo's replay depends on this: before
// this command existed, deck loading was a direct mutation on gameRoom.state outside the
// log, so replaying commandLog from a fresh seeded state reconstructed empty decks.
export function loadDeckCommand({ draft, playerId, payload, events }) {
  const player = draft.players[playerId];
  const deckData = Array.isArray(payload.deckData) ? payload.deckData : [];
  // Any format loads: the one-format rule is checked when the cards are dealt ('setup'),
  // so a deck restored on room join can still be replaced by a matching one (I202).
  player.deckFormat = isDeckFormat(payload.format) ? payload.format : DECK_FORMAT_TCG;
  player.zones.deck = [];
  let syncInstance = 0;
  for (const item of deckData) {
    const [quantity, cardName, cardType, imageURL, number, set, tcgId] =
      Array.isArray(item)
        ? item
        : [
            item.quantity,
            item.name,
            item.type,
            item.imageURL,
            item.number,
            item.set,
            item.tcgId,
          ];
    // Real decklists send quantity as a string ("4"); build-deck.js's loop
    // coerces it, so the server must count the same cards the client does.
    const parsedQuantity = Number(quantity);
    const cardCount =
      Number.isInteger(parsedQuantity) && parsedQuantity > 0
        ? parsedQuantity
        : 1;
    for (let i = 0; i < cardCount; i++) {
      const card = createCard({
        instanceId: mintInstanceId(draft),
        syncInstance,
        ownerId: playerId,
        name: cardName || '',
        type: cardType || '',
        src: imageURL || '',
        number: number != null ? String(number) : '',
        set: set || '',
        id: tcgId || '',
      });
      syncInstance++;
      player.zones.deck.push(card);
    }
  }
  if (deckData.length > 0) {
    player.deckList = [...deckData];
  }
  events.push({
    type: 'deckLoaded',
    playerId,
    count: player.zones.deck.length,
    format: player.deckFormat,
  });
}

// A batch resolved for a deck the player has since replaced still addresses syncInstances 0..n,
// so without this check it stamps the old deck's data (an Energy filed as a Supporter) onto the
// new one. Entries from clients that send no identity apply as before.
function statsMatchCard(entry, card) {
  const differs = (sent, held) => typeof sent === 'string' && sent && held && sent !== held;
  return !differs(entry.name, card.name) && !differs(entry.id, card.id);
}

// Design 002 I26: applies printed card data the deck rows never carried. Addresses by
// syncInstance across every zone (cards have usually been dealt into hand/prizes by the
// time TCGdex enrichment resolves) and updates in place — it must never rebuild a zone,
// since it can legally arrive mid-game.
export function cardStatsCommand({ draft, playerId, payload, events }) {
  const stats = Array.isArray(payload?.stats) ? payload.stats : [];
  // syncInstances number each deck from 0, so a card is found by its owner: one taken from the
  // opponent sits in their rival's zones under a number the rival's own card shares.
  const bySyncInstance = new Map();
  const ownedBySender = (card, holderId) => (card?.ownerId ?? holderId) === playerId;
  for (const [holderId, holder] of Object.entries(draft.players)) {
    for (const zone of Object.values(holder?.zones || {})) {
      if (!Array.isArray(zone)) continue;
      for (const card of zone) {
        if (card?.syncInstance != null && ownedBySender(card, holderId))
          bySyncInstance.set(card.syncInstance, card);
      }
    }
  }
  if (draft.stadium?.syncInstance != null && draft.stadium.ownerId === playerId) {
    bySyncInstance.set(draft.stadium.syncInstance, draft.stadium);
  }

  let updated = 0;
  for (const entry of stats) {
    const card = bySyncInstance.get(entry.syncInstance);
    if (!card || !statsMatchCard(entry, card)) continue;
    // A non-numeric hp would store NaN, which cardEffectiveHp reads as 0: the card could never be
    // Knocked Out. Keep the HP the card already has instead.
    if (entry.hp != null && Number.isFinite(Number(entry.hp)) && Number(entry.hp) >= 0) {
      card.hp = Number(entry.hp);
    }
    if (Array.isArray(entry.attacks))
      card.attacks = entry.attacks.map((a) => ({ ...a }));
    if (Array.isArray(entry.types)) card.types = [...entry.types];
    if (entry.weakness !== undefined) card.weakness = entry.weakness;
    if (entry.resistance !== undefined) card.resistance = entry.resistance;
    if (Array.isArray(entry.retreatCost))
      card.retreatCost = [...entry.retreatCost];
    if (entry.stage != null) card.stage = entry.stage;
    if (typeof entry.evolvesFrom === 'string')
      card.evolvesFrom = entry.evolvesFrom;
    if (typeof entry.evolvesFromBase === 'string')
      card.evolvesFromBase = entry.evolvesFromBase;
    if (typeof entry.form === 'string') card.form = entry.form;
    if (Array.isArray(entry.abilities)) {
      // The printed kind tells a Pokémon Power from a Poké-Body (Toxic Gas, Goop Gas).
      const printedKind = (t) =>
        typeof t === 'string' && t.trim() && t.length <= 32 ? { type: t.trim() } : {};
      card.abilities = entry.abilities
        .filter((a) => a && typeof a.text === 'string')
        .map((a) => ({ name: String(a.name || ''), text: a.text, ...printedKind(a.type) }));
    }
    if (typeof entry.text === 'string') card.text = entry.text;
    if (typeof entry.trainerType === 'string')
      card.trainerType = entry.trainerType;
    if (Array.isArray(entry.subtypes))
      card.subtypes = entry.subtypes.map(String);
    // Errata outrank the printed wording, and its Trainer typing (ruling 1104).
    Object.assign(card, applyErrata(card));
    if (!card.trainerType) {
      const derived = legacyTrainerType(card);
      if (derived) card.trainerType = derived;
    }
    updated += 1;
  }
  Object.values(draft.players).forEach(stampCanEvolve);

  events.push({ type: 'cardStatsApplied', playerId, count: updated });
}
