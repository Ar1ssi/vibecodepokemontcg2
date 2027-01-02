/**
 * @file Knockouts and Prizes: handleKnockout, Tool on-KO effects, KO win settles, promotions, KO
 * Energy moves, damage-counter KOs, Prize entitlement and Prize choices, and the
 * takePrizes/takePrizesByIndex/promote commands. Split out of reduce.mjs (design 073 B, I250);
 * reduce.mjs stays the public entry.
 */

import { findCard, discardCardToPlayerZone, moveStackBetweenZones } from '../state.mjs';
import { isEnergy, isPokemon, isAttachedAsEnergy, isAttachedAsTool } from '../cards.mjs';
import { shuffleInPlace, flipCoin } from '../rng.mjs';
import { prizeFilterMatches, prizeRuleBoxes } from '../rules/damage-parser.mjs';
import { prizesForKO } from '../rules/ko-flow.mjs';
import {
  toolPrizeCountAdjust, attachedToolOnKoEffects, attachedTools, isExCard, isTeraCard,
} from '../rules/tool-combat.mjs';
import { parsePrizeModify, cardAbilityText, isPokemonToolCard } from '../rules/ability-executors.mjs';
import { isAbilitySuppressed, sideContextFor, benchLimitOfSide, benchLimitFor, activeLimitOfSide } from '../rules/ability-combat.mjs';
import { parseToolCondition, toolConditionMet } from '../rules/tool-conditions.mjs';
import { classifyEnergyEffect } from '../rules/energy-effects.mjs';
import {
  abilityPrizeModify, abilityPrizeToBench, abilityPrizesToLostZone, abilityKnockoutsToLostZone, abilityKoDiscardsOpponentHand, abilityKoConfusesAttacker, abilityKoCountersOnOpponent,
  abilityKoCountersOnOpponentActive, abilityAllKnockoutsToLostZone,
  abilityKoDeniesPrizes, abilityPrizeOnOwnKo,
} from '../rules/ability-combat.mjs';
import { inPlayEntries, parseOnKoAbilities, parseVictimKoAbility, parseKoMoveAttached } from '../rules/ability-triggers.mjs';
import { createPendingChoice, attachToRoot } from '../effects/executor.mjs';
import { applyStadiumTriggerEffect } from '../effects/stadium-trigger-apply.mjs';
import { clearAttackMarkers } from '../rules/attack-markers.mjs';
import {
  isSpecialEnergyCard, hasOncePerGameSpecialEnergyEffect, parseSpecialEnergyEffects,
} from '../rules/special-energy-parse.mjs';
import {
  resolveSpecialEnergyDiscard, resolveSpecialEnergyKnockout,
} from '../effects/special-energy.mjs';
import { isStadiumLostCity, parseStadiumHpModifier } from '../rules/stadium-effects.mjs';
import { isBasicEnergy, isRuleBoxPokemon, isUltraBeastCard } from '../rules/card-classify.mjs';
import { activeOf, evolvedView, isAttached, isRoot, rootsIn, topPokemonCard } from '../pokemon-in-play.mjs';
import { addConditionInPlay, clearConditions, listConditions } from '../rules/special-conditions.mjs';
import {
  activeAttackMarkers, inPlayView, cardEffectiveHp, setGameEnded, isGameConcluded,
  abilitySideContext, tiebreakActive, shuffleDeckWithRng,
} from './shared.mjs';
import { trainerEffectText } from './trainer.mjs';
import { parseTrainerEffect } from '../rules/trainer-effects.mjs';
import { executeTrainer } from '../effects/trainer.mjs';
import { drawCards } from '../effects/trainer-steps.mjs';

// The command's rng, for Knock Outs resolved by callers that do not carry `activeRng` (Poison at
// Checkup, recoil, evolve-in-place): bound by reduce.mjs for the draft it clones, never stored on it.
const draftRngs = new WeakMap();
export const bindDraftRng = (draft, rng) => draftRngs.set(draft, rng);

/**
 * A Knock Out whose whole stack goes to the Lost Zone: the attack's own rider (Tyranitar GX Lost
 * Out) or Team Galactic Grunts' turn flag, which names every Pokémon on either side.
 */
function isLostZoneKnockout(draft, victimPlayerId) {
  return (
    draft.__attackLostZoneKnockouts === victimPlayerId ||
    Object.values(draft.players || {}).some((p) => p.flags?.koLostZoneTurn)
  );
}

const TOOL_KO_TARGET_KINDS ={ holder: 'holder', bench: 'bench', hand: 'hand' };

/**
 * A victim-side Tool Energy move with a real choice (Exp. Share, Wishful Baton): which Energy
 * when the pool holds different cards beyond the count, or which Benched Pokémon when there
 * are several. Queued as a koEnergy obligation (settleKoEnergyMoves asks once the victim's
 * cards are in the discard pile). Returns true when queued; false leaves the immediate move.
 */
function queueToolKoEnergyChoice(draft, { spec, eff, victim, victimPlayerId, pool, count }) {
  const targetKind = TOOL_KO_TARGET_KINDS[spec.to];
  if (spec.from !== 'victim' || !targetKind || count === 0) return false;
  // A Lost Zone Knock Out never puts the Energy in the discard pile to move it from.
  if (isLostZoneKnockout(draft, victimPlayerId)) return false;
  if (targetKind === 'holder' && (!eff.holder || eff.holder.instanceId === victim.instanceId)) return false;
  const energyChoice = pool.length > count && new Set(pool.map((c) => c.name)).size > 1;
  const player = draft.players[victimPlayerId];
  const benchTargets = (player?.zones?.bench || []).filter((c) => isRoot(c) && c.instanceId !== victim.instanceId);
  const benchChoice = targetKind === 'bench' && benchTargets.length > 1;
  if (!energyChoice && !benchChoice) return false;
  draft.__koEnergyMoves = [
    ...(draft.__koEnergyMoves || []),
    {
      playerId: victimPlayerId,
      holderInstanceId: targetKind === 'holder' ? eff.holder.instanceId : victim.instanceId,
      targetKind,
      energyIds: pool.map((c) => c.instanceId),
      upTo: count,
      exact: spec.count !== 'all' && !/up to/i.test(eff.tool?.text || ''),
      source: eff.tool?.name || 'Pokémon Tool',
    },
  ];
  return true;
}

// On-Knock-Out Tool effects (design 035 slice 9): return-to-hand, Prize denial,
// Energy moves, opponent mill, KO search and draw-to-N. Runs before the victim's
// discard sweep so Energy still attached can be moved.
function applyToolOnKoEffects(
  draft,
  { victimPlayerId, attackerPlayerId, victim, effects, activeRng, events }
) {
  const victimPlayer = draft.players[victimPlayerId];
  const attacker = draft.players[attackerPlayerId];
  const outcome = { returnToHand: false, discardPrizes: false };
  if (!victimPlayer || !Array.isArray(effects) || effects.length === 0) return outcome;

  const firstBench = (player) =>
    (player?.zones?.bench || []).find(isRoot) || null;
  const moveCard = (owner, card, fromZone, toZone, toLabel, newHostId = null) => {
    const idx = fromZone.indexOf(card);
    if (idx < 0) return;
    fromZone.splice(idx, 1);
    card.attachedTo = newHostId;
    toZone.push(card);
    events.push({
      type: 'cardMoved',
      instanceId: card.instanceId,
      from: 'inPlay',
      to: toLabel,
      playerId: owner.playerId,
    });
  };

  for (const eff of effects) {
    if (eff.returnSelfToHand) outcome.returnToHand = true;
    if (eff.discardPrizes) outcome.discardPrizes = true;
    // Spell Tag: the holder's owner places the counters once no other choice is pending.
    if (eff.countersOnOpponent > 0 && attacker && attackerPlayerId !== victimPlayerId) {
      draft.__koToolCounters = [
        ...(draft.__koToolCounters || []),
        {
          playerId: victimPlayerId,
          targetPlayerId: attackerPlayerId,
          remaining: eff.countersOnOpponent,
          source: eff.tool?.name || 'Pokémon Tool',
        },
      ];
    }

    if (eff.moveEnergyOnKo) {
      const spec = eff.moveEnergyOnKo;
      const sourceRoot = spec.from === 'attacker' ? activeOf(attacker) : victim;
      const srcRef = sourceRoot ? findCard(draft, sourceRoot.instanceId) : null;
      const sourceZone = srcRef?.player?.zones?.[srcRef.zoneId] || [];
      const pool = sourceZone.filter(
        (c) =>
          c.attachedTo === sourceRoot?.instanceId &&
          isEnergy(c) &&
          (!spec.basicOnly || classifyEnergyEffect(c) === 'basic')
      );
      const count = spec.count === 'all' ? pool.length : Math.min(spec.count, pool.length);
      const queued = queueToolKoEnergyChoice(draft, { spec, eff, victim, victimPlayerId, pool, count });
      for (const energy of queued ? [] : pool.slice(0, count)) {
        if (spec.to === 'hand') {
          moveCard(victimPlayer, energy, sourceZone, victimPlayer.zones.hand, 'hand');
        } else if (spec.to === 'holder') {
          // Exp. Share: the Tool's own Pokémon receives the Energy. A holder that is
          // the victim itself has nothing to move to.
          if (!eff.holder || eff.holder.instanceId === victim.instanceId) continue;
          const holderRef = findCard(draft, eff.holder.instanceId);
          const holderZone = holderRef?.player?.zones?.[holderRef.zoneId];
          if (!Array.isArray(holderZone)) continue;
          moveCard(victimPlayer, energy, sourceZone, holderZone, holderRef.zoneId, eff.holder.instanceId);
        } else if (spec.to === 'bench') {
          const bench = firstBench(victimPlayer);
          if (!bench || bench.instanceId === victim.instanceId) continue;
          const benchRef = findCard(draft, bench.instanceId);
          moveCard(victimPlayer, energy, sourceZone, benchRef.player.zones.bench, 'bench', bench.instanceId);
        } else if (spec.to === 'opponentHand') {
          if (!attacker) continue;
          moveCard(attacker, energy, sourceZone, attacker.zones.hand, 'hand');
        } else if (spec.to === 'opponentBench') {
          const bench = firstBench(attacker);
          if (!bench) continue;
          const benchRef = findCard(draft, bench.instanceId);
          moveCard(attacker, energy, sourceZone, benchRef.player.zones.bench, 'bench', bench.instanceId);
        }
      }
    }

    if (eff.millOpponent && attacker) {
      if (eff.millOpponent.deck > 0) {
        const milled = attacker.zones.deck.splice(
          0,
          Math.min(eff.millOpponent.deck, attacker.zones.deck.length)
        );
        for (const card of milled) discardCardToPlayerZone(attacker, card);
        if (milled.length) {
          events.push({
            type: 'cardsDiscarded',
            playerId: attacker.playerId,
            cards: milled.map((c) => ({ instanceId: c.instanceId, name: c.name })),
          });
        }
      }
      if (eff.millOpponent.handRandom > 0 && activeRng && attacker.zones.hand.length > 0) {
        const idx = Math.floor(activeRng.next() * attacker.zones.hand.length);
        const [card] = attacker.zones.hand.splice(idx, 1);
        discardCardToPlayerZone(attacker, card);
        events.push({
          type: 'cardsDiscarded',
          playerId: attacker.playerId,
          cards: [{ instanceId: card.instanceId, name: card.name }],
        });
      }
    }

    if (eff.searchDeckOnKo > 0) {
      const deck = victimPlayer.zones.deck || [];
      const taken = deck.splice(0, Math.min(eff.searchDeckOnKo, deck.length));
      victimPlayer.zones.hand.push(...taken);
      if (activeRng) shuffleInPlace(activeRng, deck);
      if (taken.length) {
        // A private search: the public event carries the count only (I141).
        events.push({ type: 'cardsLookedAt', playerId: victimPlayerId, count: taken.length, zone: 'deck' });
      }
    }

    if (eff.drawUntil > 0) {
      const hand = victimPlayer.zones.hand;
      const need = Math.max(0, eff.drawUntil - hand.length);
      const drawn = victimPlayer.zones.deck.splice(
        0,
        Math.min(need, victimPlayer.zones.deck.length)
      );
      hand.push(...drawn);
      if (drawn.length) {
        events.push({
          type: 'cardsDrawn',
          count: drawn.length,
          playerId: victimPlayerId,
          cards: drawn.map((c) => ({ instanceId: c.instanceId })),
        });
      }
    }
  }

  return outcome;
}

/**
 * Win condition checks (rulebook 30c 1.3a / p.21 "both players win at the same time").
 * Counts how many ways each player currently wins, then compares: the side with more ways
 * wins outright, and only an equal non-zero count is a genuine tie. A player's ways are
 * taking every remaining Prize and the opponent having no Pokémon in play. Called once per
 * Knock Out, or once per batch when several were marked together (`deferWin`).
 */
export function settleKnockOutWins(draft, { events }) {
  const playerIds = Object.keys(draft.players || {});
  if (playerIds.length !== 2) return;
  const [a, b] = playerIds;
  const stateOf = (pid) => {
    const player = draft.players[pid];
    const prizes = player?.zones?.prizes || [];
    const owed = player?.flags?.prizesOwed || 0;
    const inPlay = [...(player?.zones?.active || []), ...(player?.zones?.bench || [])].filter(
      (c) => isRoot(c)
    );
    return {
      // An entitlement must exist: a zero-prize board with nothing owed is not a win.
      byPrizes: owed > 0 && prizes.length <= owed,
      wiped: inPlay.length === 0,
    };
  };
  const stateA = stateOf(a);
  const stateB = stateOf(b);
  const ways = {
    [a]: [
      ...(stateA.byPrizes ? ['all prize cards taken'] : []),
      ...(stateB.wiped ? ['no Pokémon in play'] : []),
    ],
    [b]: [
      ...(stateB.byPrizes ? ['all prize cards taken'] : []),
      ...(stateA.wiped ? ['no Pokémon in play'] : []),
    ],
  };
  // Re-settling a game a direct Knock Out already ended this command (I165): keep an unchanged
  // result, but a later KO in the same command can turn a lone win into a tiebreak.
  if (isGameConcluded(draft)) {
    const winner = ways[a].length > ways[b].length ? a : ways[b].length > ways[a].length ? b : null;
    if (winner && draft.winner === winner) return;
    if (!winner && (ways[a].length === 0 || draft.tiebreak)) return;
  }
  if (ways[a].length > ways[b].length) {
    setGameEnded(draft, {
      winner: a,
      reason: stateA.byPrizes ? 'all prize cards taken' : 'no Pokémon in play',
      events,
    });
  } else if (ways[b].length > ways[a].length) {
    setGameEnded(draft, {
      winner: b,
      reason: stateB.byPrizes ? 'all prize cards taken' : 'no Pokémon in play',
      events,
    });
  } else if (ways[a].length > 0) {
    setGameEnded(draft, { simultaneous: [a, b], ways, events });
  }
}

/**
 * Handles Knockout resolution for a Pokemon:
 * - Grants the attacker a prize entitlement, settled by collectPrizeEntitlement
 *   when the command finishes (audit finding B-1: the grant, not a client-supplied
 *   count, is what authorises a prize card changing hands)
 * - Discards victim and its attached cards
 * - Auto-promotes first benched Pokemon to active (if any)
 * - Checks win conditions (deferred to the batch when `deferWin`)
 */
export function handleKnockout(
  draft,
  { victimPlayerId, attackerPlayerId, victim, events, byAttack = false, byDamage = true, activeRng = null, deferWin = false, prizeDelta = 0 }
) {
  // Discard victim and attached cards from its zone (active or bench)
  const victimActive = draft.players[victimPlayerId]?.zones?.active || [];
  const victimBench = draft.players[victimPlayerId]?.zones?.bench || [];
  const victimPlayer = draft.players[victimPlayerId];
  const wasActive = victimActive.some(
    (c) => c.instanceId === victim.instanceId
  );
  const wasBench = victimBench.some((c) => c.instanceId === victim.instanceId);

  const victimZoneCards = wasActive
    ? victimActive
    : wasBench
      ? victimBench
      : [victim];

  if (victimPlayer && draft.turn?.player !== victimPlayerId) {
    // Typed "only if 1 of your {P} Pokémon was Knocked Out during your opponent's last
    // turn" Trainers (Morty, Diantha, Team Rocket's Archer) need who was Knocked Out.
    const top = topPokemonCard(victimZoneCards, victim) || victim;
    const koVictim = {
      name: top.name || '',
      types: [...(top.types || [])],
      // "Knocked Out by damage from an attack" (Revenge, Orichalcum Fang) excludes Poison/ability KOs.
      byAttackDamage: Boolean(byAttack && byDamage),
      // Mega Golisopod ex First Impression: "your Active Pokémon was Knocked Out by damage".
      wasActive,
    };
    victimPlayer.flags = {
      ...victimPlayer.flags,
      koedOnOppTurn: true,
      koedOnOppTurnVictims: [...(victimPlayer.flags?.koedOnOppTurnVictims || []), koVictim],
    };
  }

  const attacker = draft.players[attackerPlayerId];
  // The attacking Pokémon exists only for a Knock Out by an attack (a Checkup or Ability Knock Out
  // has none, and under a role swap "the opponent's Active" would name no one, design 094 R12).
  const attackerActive = byAttack ? activeOf(attacker) : null;
  // On-KO Tool effects run before the discard sweep so Energy still attached to the
  // victim can be moved (Exp. Share, Energy Pouch, Rescue Scarf's return to hand).
  const koToolEffects = byAttack
    ? attachedToolOnKoEffects(victimPlayer, victim, {
        stadium: draft.stadium,
        isActive: wasActive,
        attacker: attackerActive ? inPlayView(draft, attackerActive) : null,
      })
    : [];
  const koToolOutcome = applyToolOnKoEffects(draft, {
    victimPlayerId,
    attackerPlayerId,
    victim,
    effects: koToolEffects,
    activeRng,
    events,
  });

  const victimView = inPlayView(draft, victim);
  const basePrizeCount = prizesForKO(victimView);
  // Legacy Energy: the once-per-game reduction may already be spent.
  const legacyEnergyAttached = victimZoneCards.some(
    (c) =>
      c.attachedTo === victim.instanceId &&
      isSpecialEnergyCard(c) &&
      hasOncePerGameSpecialEnergyEffect(c)
  );
  const legacyUsed = !!victimPlayer?.flags?.legacyPrizeReductionUsed;
  // Gift / Legacy / Splash read "Knocked Out by damage from an attack from your opponent's
  // Pokémon"; Rescue reads "by damage from an attack" (own recoil counts). Poison, Burn,
  // Ability counters and counters an attack places are not attack damage (audit SE12).
  const koByAttackDamage = byAttack && byDamage;
  const koByOpponentAttack = koByAttackDamage && draft.turn?.player !== victimPlayerId;
  applyKnockoutHolderAbilities(draft, {
    victim,
    victimPlayerId,
    wasActive,
    koByOpponentAttack,
    attackerActive,
    events,
  });
  let prizeCount = toolPrizeCountAdjust(
    victim,
    victimZoneCards,
    basePrizeCount,
    {
      stadium: draft.stadium,
      skipSpecialEnergy: legacyUsed || !koByOpponentAttack,
      koByOpponentAttack,
      holder: inPlayView(draft, victim),
      flags: {
        prizesRemaining: (victimPlayer?.zones?.prizes || []).length,
        trailingPrizes:
          (victimPlayer?.zones?.prizes || []).length >
          (draft.players[attackerPlayerId]?.zones?.prizes || []).length,
      },
    }
  );
  // Ability prize modifiers on the victim's side (Mega Gengar ex "that player
  // takes 1 fewer Prize card"), read from the whole side so a Benched holder
  // covers an Active victim.
  // The attacker as the card on top of its stack: a Pokémon ex is one because its top card says so.
  // Only damage from an attack has an attacker ("Knocked Out by damage from an attack from your
  // opponent's Pokémon ex"); Poison, Burn and placed damage counters do not.
  const attackerCard = koByAttackDamage ? inPlayView(draft, attackerActive) : null;
  prizeCount = Math.max(
    0,
    prizeCount +
      abilityPrizeModify(inPlayView(draft, victim), {
        sideCards: [...victimActive, ...victimBench],
        attackerIsEx: isExCard(attackerCard),
        attackerIsRuleBox: isRuleBoxPokemon(attackerCard),
      })
  );
  // The attack that Knocked it Out reduced the Prize cards its user takes (Light That Burns The Sky).
  if (prizeDelta) prizeCount = Math.max(0, prizeCount + prizeDelta);
  if (legacyEnergyAttached && !legacyUsed && koByOpponentAttack) {
    if (!victimPlayer.flags) victimPlayer.flags = {};
    victimPlayer.flags.legacyPrizeReductionUsed = true;
  }

  // Billowing Smoke: the attacker discards the Prizes instead of taking them.
  if (koToolOutcome.discardPrizes) prizeCount = 0;
  // Attacker-side extra-Prize clauses cannot exceed the base count (ruling 336: a
  // "can't take any Prize cards for it" victim stays at 0 even for +1 clauses).
  const basePrizes = prizeCount;

  // Black Market Prism Star (TEU 134, design 075 slice 12): "Whenever any player's
  // Darkness Pokémon Knock Out an opponent's Active Pokémon, that player takes 1
  // fewer Prize card."
  if (wasActive && koByOpponentAttack && basePrizes > 0 && attackerActive) {
    const bm = draft.stadium?.card || draft.stadium;
    if (/black market/.test(String(bm?.name || '').toLowerCase())) {
      const atkView = inPlayView(draft, attackerActive);
      const types = (atkView?.types || []).map((t) => String(t).toLowerCase());
      if (types.includes('darkness')) prizeCount = Math.max(0, prizeCount - 1);
    }
  }

  // Attacker-side on-KO Prize clause (Beast Bringer): the Tool sits on the attacker,
  // so the victim-side scan above never sees it. The printed clause needs the
  // opponent's Active to be Knocked Out by the holder's own attack (I138).
  const koByHolderAttack =
    byAttack && wasActive && draft.turn?.player === attackerPlayerId;
  if (attackerActive && koByHolderAttack) {
    // Kartana Beast Boost reads the turn its holder last Knocked Out the opponent's Active.
    attackerActive.koedOpponentActiveTurn = Number(draft.turn?.number) || 1;
  }
  if (attackerActive && koByHolderAttack && basePrizes > 0) {
    const attackerZone = attacker.zones.active || [];
    const attackerCtx = {
      holder: inPlayView(draft, attackerActive),
      defender: inPlayView(draft, victim),
      zoneCards: attackerZone,
      flags: { prizesRemaining: (attacker.zones.prizes || []).length },
    };
    for (const tool of attachedTools(attackerActive, attackerZone)) {
      const { delta, side } = parsePrizeModify(tool);
      if (side !== 'attacker') continue;
      // Sky Seal Stone's clause belongs to its Star Order VSTAR Power (I137).
      if (/vstar power/i.test(trainerEffectText(tool))) continue;
      if (!toolConditionMet(parseToolCondition(tool), attackerCtx)) continue;
      prizeCount = Math.max(0, prizeCount + delta);
    }
  }

  // Hydreigon ex Greedy Eater: the attacker's own Ability pays more Prize cards for a Knock Out its
  // attack caused (any victim, Benched included), so it reads the attacker's Active, not the victim.
  if (basePrizes > 0 && attackerActive && byAttack && draft.turn?.player === attackerPlayerId) {
    const greedy = abilityPrizeOnOwnKo(inPlayView(draft, attackerActive), abilitySideContext(draft, attackerPlayerId));
    const ruleBox = greedy?.ruleBox ? { ruleBox: greedy.ruleBox } : null;
    if (greedy && (byDamage || !greedy.byDamage) && prizeFilterMatches(ruleBox, prizeRuleBoxes(victimView))) {
      prizeCount += greedy.count;
    }
  }

  // Briar (Prismatic Evolutions 100, pkmncards): the opponent's Active, not only an ex, Knocked Out by
  // damage from an attack used by the player's Tera Pokémon.
  if (basePrizes > 0 && attacker?.flags?.briarActive && koByOpponentAttack && wasActive && attackerActive && isTeraCard(attackerActive)) {
    prizeCount += 1;
  }

  // Ribombee Plentiful Pollen: a `prizeBonus` marker on the victim pays its printed count
  // when the Knock Out happens inside the marker's next-turn window (design 036 A3). Like
  // every other marker read, only while the victim is still in its owner's Active Spot.
  const markerBonus = activeAttackMarkers(draft, victimPlayerId, victim)
    .filter((marker) => marker.kind === 'prizeBonus')
    .filter((marker) => prizeFilterMatches(marker.filter, prizeRuleBoxes(victimView)))
    .reduce((sum, marker) => sum + (marker.count || 0), 0);
  if (basePrizes > 0) prizeCount += markerBonus;
  // Poipole Knockout Reviver: "your opponent can't take any Prize cards for it".
  if (activeAttackMarkers(draft, victimPlayerId, victim).some((marker) => marker.kind === 'noPrizesOnKo')) prizeCount = 0;
  // Glimmora Shattering Crystal: the victim's owner flips; heads pays no Prize cards for it.
  const prizeDenial =
    prizeCount > 0
      ? abilityKoDeniesPrizes(victimView, {
          ...abilitySideContext(draft, victimPlayerId),
          koByOpponentExAttack: koByOpponentAttack && isExCard(attackerCard),
          koByOpponentRuleBoxAttack: koByOpponentAttack && isRuleBoxPokemon(attackerCard),
        })
      : null;
  if (prizeDenial) {
    let denied = true;
    if (prizeDenial === 'coin') {
      const face = flipCoin(activeRng || draftRngs.get(draft) || null);
      events.push({ type: 'coinFlipped', playerId: victimPlayerId, face, source: victimView.name });
      denied = face === 'heads';
    }
    if (denied) prizeCount = 0;
  }

  // On-KO Abilities of the Knocked Out Pokémon itself (design 075 slice 21: Persistent Cells,
  // Entrusted Wishes, Fainting Spell). The attacker's (Greedy Eater, Lost Out) are read above.
  const victimKo = koByOpponentAttack ? parseVictimKoAbility(victimView, abilitySideContext(draft, victimPlayerId)) : null;
  if (victimKo?.search && (wasActive || !victimKo.search.activeOnly)) {
    draft.__koSearches = [
      ...(draft.__koSearches || []),
      { playerId: victimPlayerId, upTo: victimKo.search.upTo, source: victimKo.source },
    ];
  }

  if (attacker) {
    if (!attacker.flags) attacker.flags = {};
    attacker.flags.prizesOwed = (attacker.flags.prizesOwed || 0) + prizeCount;
  }

  let targetZone = null;
  if (wasActive) {
    targetZone = victimActive;
  } else if (wasBench) {
    targetZone = victimBench;
  } else {
    const ref = findCard(draft, victim.instanceId);
    if (
      ref?.playerId === victimPlayerId &&
      draft.players[victimPlayerId]?.zones?.[ref.zoneId]
    ) {
      targetZone = draft.players[victimPlayerId].zones[ref.zoneId];
    }
  }

  // Lost City / Gengar Catastrophe: the Knocked Out Pokémon is put in the Lost Zone instead of
  // the discard pile — its whole evolution line, per the TPCi ruling of 2022-10-13 — while the
  // attached cards are still discarded (card text).
  const lostCity =
    isStadiumLostCity(draft.stadium?.card || draft.stadium) || opponentActiveLostZonesKnockouts(draft, victimPlayerId);
  const lostCityCard = (c) =>
    c.instanceId === victim.instanceId || (isPokemon(c) && !isAttachedAsEnergy(c) && !isAttachedAsTool(c));
  // Decidueye Ghostly Gambit: the Pokémon and its attached cards all go to the Lost Zone.
  const attackLostZone = isLostZoneKnockout(draft, victimPlayerId) || activeSendsAllKnockoutsToLostZone(draft);

  // Ability energy-move-on-KO: record the victim's Energy an Ability may move
  // before the stack below is discarded (target chosen/executed at the tail).
  captureOnKoEnergyMoves(draft, { victimPlayerId, victim, events });

  // Special-energy on-knockout triggers (Splash/Rescue return the Pokémon to
  // hand; Gift draws until 7). Attached cards still go to the discard pile.
  const koZoneRef = findCard(draft, victim.instanceId);
  const koSpecial = resolveSpecialEnergyKnockout(draft, {
    byAttackDamage: koByAttackDamage,
    byOpponentAttack: koByOpponentAttack,
    host: victim,
    hostTop: inPlayView(draft, victim),
    hostPlayerId: victimPlayerId,
    hostZoneId: koZoneRef?.zoneId || (wasActive ? 'active' : 'bench'),
  });

  // Ho-Oh Rebirth (customhb): "The first time this Pokémon is Knocked Out, move it and all cards
  // attached to it into your hand." The Prize cards are still taken; the card remembers the use.
  const victimTop = inPlayView(draft, victim);
  const rebirth =
    !victim.rebirthUsed &&
    /the first time this pok[eé]mon is knocked out, move it and all cards attached to it into your hand/.test(
      cardAbilityText(victimTop)
    ) &&
    !isAbilitySuppressed(victimTop, sideContextFor(draft, victimPlayerId));
  if (rebirth) victim.rebirthUsed = true;

  if (targetZone) {
    for (let i = targetZone.length - 1; i >= 0; i--) {
      const c = targetZone[i];
      // The Pokémon stack (compendium 1777/1151): the victim plus every Evolution card
      // on it. Tools and Energy are attachments, not stack members.
      const isStackMember =
        c.instanceId === victim.instanceId ||
        (isPokemon(c) && c.attachedTo === victim.instanceId);
      if (
        c.instanceId === victim.instanceId ||
        c.attachedTo === victim.instanceId
      ) {
        targetZone.splice(i, 1);
        c.damage = 0;
        clearConditions(c);
        clearAttackMarkers(c);
        c.attachedTo = null;
        if (rebirth) {
          victimPlayer.zones.hand.push(c);
          events.push({
            type: 'cardMoved',
            instanceId: c.instanceId,
            from: koZoneRef?.zoneId || 'active',
            to: 'hand',
            playerId: victimPlayerId,
            reason: 'ability-rebirth',
          });
        } else if (attackLostZone) {
          if (!Array.isArray(victimPlayer.zones.lostZone)) victimPlayer.zones.lostZone = [];
          victimPlayer.zones.lostZone.push(c);
        } else if (lostCity && lostCityCard(c)) {
          if (!Array.isArray(victimPlayer.zones.lostZone)) {
            victimPlayer.zones.lostZone = [];
          }
          victimPlayer.zones.lostZone.push(c);
        } else if (
          (koSpecial.returnToHand || koToolOutcome.returnToHand || victimKo?.toHand) &&
          isStackMember
        ) {
          victimPlayer.zones.hand.push(c);
          events.push({
            type: 'cardMoved',
            instanceId: c.instanceId,
            from: koZoneRef?.zoneId || 'active',
            to: 'hand',
            playerId: victimPlayerId,
          });
        } else if (
          c.instanceId !== victim.instanceId &&
          isSpecialEnergyCard(c) &&
          resolveSpecialEnergyDiscard(draft, {
            energy: c,
            host: victim,
            hostTop: inPlayView(draft, victim),
            hostPlayerId: victimPlayerId,
            hostZoneId: koZoneRef?.zoneId || 'active',
            events,
          }) === 'hand'
        ) {
          // Recycle Energy attached to a KO'd Pokémon still returns to hand.
          victimPlayer.zones.hand.push(c);
          events.push({
            type: 'cardMoved',
            instanceId: c.instanceId,
            from: koZoneRef?.zoneId || 'active',
            to: 'hand',
            playerId: victimPlayerId,
          });
        } else {
          // Prism Star cards go to the Lost Zone instead of discard (App. 17).
          discardCardToPlayerZone(victimPlayer, c);
          if (c.instanceId === victim.instanceId) c.knockedOut = true;
        }
      }
    }
  }

  if (koSpecial.drawUntil > 0) {
    const hand = victimPlayer.zones.hand;
    const need = Math.max(0, koSpecial.drawUntil - hand.length);
    if (need > 0) {
      const drawn = victimPlayer.zones.deck.splice(0, Math.min(need, victimPlayer.zones.deck.length));
      hand.push(...drawn);
      if (drawn.length) {
        events.push({
          type: 'cardsDrawn',
          count: drawn.length,
          playerId: victimPlayerId,
          cards: drawn.map((c) => c.instanceId),
        });
      }
    }
  }

  events.push({
    type: 'pokemonKnockedOut',
    instanceId: victim.instanceId,
    playerId: victimPlayerId,
    attackerPlayerId,
    prizeCount,
    ruleBoxes: prizeRuleBoxes(victimView),
  });

  if (victimKo?.flipKoAttacker && (wasActive || !victimKo.flipKoAttacker.activeOnly)) {
    faintingSpell(draft, { victimPlayerId, attackerPlayerId, attacker: attackerActive, source: victimKo.source, activeRng, events });
  }

  // Promotion of a new Active is NOT done here. `settlePromotionChoices` runs at the
  // end of every command: a single Benched Pokémon is promoted automatically, while 2+
  // raise a `PendingChoice` so the KO'd player clicks which one promotes (server
  // authority parity with the legacy mat picker, design 017 / PR #178). Deferring it to
  // the command tail keeps the promotion from being overwritten by the attack's own
  // search/snipe choice, which also uses `state.pendingChoice`.

  // A batch of Knock Outs (the sweep below) defers the win check so one evaluation
  // sees every KO of the batch; a lone Knock Out settles here.
  if (!deferWin) settleKnockOutWins(draft, { events });

  // A Knockout of the Active leaves the Active Spot empty; `settlePromotionChoices`
  // promotes at the command tail (auto for one Benched Pokémon, mat-pick choice for 2+).
  // Marked here rather than inferred from an empty Active later, so unrelated commands
  // that merely see an empty Active never trigger a promotion.
  if (wasActive && !isGameConcluded(draft) && victimPlayer) {
    const benchRoots = victimBench.filter(
      (c) => isRoot(c) && isPokemon(c)
    );
    if (benchRoots.length > 0) victimPlayer.promotionPending = true;
  }
}

// Fainting Spell family (ruling 725): the Knocked Out holder's owner flips; heads Knocks Out the
// Attacking Pokémon — an Ability's Knock Out, not attack damage, so it never chains another
// Fainting Spell. The win check is the holder's own (or its batch's), which sees both KOs.
function faintingSpell(draft, { victimPlayerId, attackerPlayerId, attacker, source, activeRng, events }) {
  const face = flipCoin(activeRng);
  events.push({ type: 'coinFlipped', playerId: victimPlayerId, face, source });
  if (face !== 'heads' || !attacker) return;
  const stillActive = rootsIn(draft.players[attackerPlayerId]?.zones?.active).some((c) => c.instanceId === attacker.instanceId);
  if (!stillActive) return;
  handleKnockout(draft, {
    victimPlayerId: attackerPlayerId,
    attackerPlayerId: victimPlayerId,
    victim: attacker,
    events,
    byAttack: false,
    activeRng,
    deferWin: true,
  });
}

/**
 * Moves one Benched Pokémon (and every card attached to it) into the empty Active Spot
 * and emits `pokemonPromoted`. Shared by the direct `promote` command, the promotion
 * PendingChoice resume, and the automatic single-bench promotion below. Returns false
 * (emitting nothing) when the id is not a face-up Benched Pokémon root.
 */
export function promoteBenchToActive(draft, { playerId, instanceId, events }) {
  const player = draft.players?.[playerId];
  const bench = player?.zones?.bench;
  const active = player?.zones?.active;
  if (!Array.isArray(bench) || !Array.isArray(active)) return false;
  const benchedAsRoot = bench.some((c) => c.instanceId === instanceId && isRoot(c));
  if (!benchedAsRoot) return false;

  moveStackBetweenZones(bench, active, instanceId);
  const promoted = active.find((c) => c.instanceId === instanceId);
  if (promoted) promoted.movedToActiveTurn = Math.max(1, Number(draft.turn?.number) || 1);
  events.push({ type: 'pokemonPromoted', instanceId, playerId });
  // Kleavor V Stone Axe: the Knock Out's replacement takes the attack's damage on arrival.
  if (player.promotionDamage && promoted) {
    applyStadiumTriggerEffect(draft, { kind: 'damage', ...player.promotionDamage }, { host: promoted, hostPlayerId: playerId, events });
  }
  delete player.promotionDamage;
  return true;
}

/**
 * Fills an Active Spot left empty by a Knockout at the end of a command. A single
 * Benched Pokémon promotes automatically; 2+ raise a PendingChoice so the KO'd player
 * chooses (the mat picker renders it, design 017 / D19). `handleKnockout` marks the
 * KO'd player with `promotionPending`, so this never fires for the many test/edge states
 * that merely have an empty Active with a populated Bench. Deferred to the command tail
 * so it never fights an attack's search/snipe choice for `state.pendingChoice`, and so
 * the turn has already advanced before the choice blocks all further commands.
 */
const PROMOTION_PROMPTS = {
  knockout: 'Your Active Pokémon was Knocked Out — choose a Benched Pokémon to promote',
  discarded: 'Your Active Pokémon was discarded — choose a Benched Pokémon to promote',
  distortion: 'Your Active Spot is empty — choose a Benched Pokémon to move to the Active Spot',
};

export function settlePromotionChoices(draft, { events, order } = {}) {
  if (isGameConcluded(draft)) return;
  if (draft.pendingChoice) return;

  const playerOrder = Array.isArray(order) && order.length > 0
    ? order
    : Object.keys(draft.players || {});
  for (const playerId of playerOrder) {
    const player = draft.players[playerId];
    if (!player?.promotionPending) continue;
    // `'discarded'`: the Active left play without a Knock Out (a Fossil discarded from play).
    // `'distortion'`: a role-swap Stadium arrived or left with nobody in the Active Spot (design 094).
    const reason = player.promotionPending;

    const active = (player.zones?.active || []).filter(isRoot);
    const bench = (player.zones?.bench || []).filter(
      (c) => isRoot(c) && isPokemon(c)
    );
    delete player.promotionPending;

    // A promotion is only ever expected with an empty Active and a legal candidate;
    // if either no longer holds (the game moved the card itself), drop the marker.
    if (active.length > 0 || bench.length === 0) {
      delete player.promotionDamage;
      continue;
    }

    if (bench.length === 1) {
      promoteBenchToActive(draft, {
        playerId,
        instanceId: bench[0].instanceId,
        events,
      });
      continue;
    }

    draft.pendingChoice = createPendingChoice({
      player: playerId,
      source: 'promote',
      prompt: PROMOTION_PROMPTS[reason] || PROMOTION_PROMPTS.knockout,
      options: bench,
      min: 1,
      max: 1,
      cancellable: false,
      resumeToken: { effectType: 'promote', initiatorPlayerId: playerId },
    });
    events.push({ type: 'promotionChoiceRequested', playerId });
    return;
  }
}

// customhb Ivysaur Blooming Flower (set.json record customhb-089, from cardback).
const HEAL_DRAW_CLAUSE = /whenever you heal damage from this pok[eé]mon, draw a card/;

/**
 * "Whenever you heal damage from this Pokémon, draw a card": one draw for each Pokémon of the
 * holder's side whose damage went down during this command. Runs before `stampHealedPokemon`,
 * which clears the `__counterMoveOnly` flag that keeps a counter move from reading as a heal.
 */
export function settleHealDraws(prev, draft, { events }) {
  for (const [playerId, player] of Object.entries(draft.players || {})) {
    const zones = player?.zones || {};
    for (const card of [...(zones.active || []), ...(zones.bench || [])]) {
      if (isAttached(card) || !isPokemon(card) || card.__counterMoveOnly) continue;
      const before = findCard(prev, card.instanceId)?.card;
      if (!before || (card.damage || 0) >= (before.damage || 0)) continue;
      const view = inPlayView(draft, card);
      if (!HEAL_DRAW_CLAUSE.test(cardAbilityText(view))) continue;
      if (isAbilitySuppressed(view, abilitySideContext(draft, playerId))) continue;
      drawCards(player, 1, events);
    }
  }
}

// customhb Naganadel GX Ultra Acceleration (set.json record customhb-1228, from cardback).
const ULTRA_BEAST_ENTRY_DRAW = /whenever you put an ultra beast into play, draw a card/;

/**
 * "Whenever you put an Ultra Beast into play, draw a card": each holder on the side draws once for
 * every Ultra Beast that came onto its Active Spot or Bench this command from a zone outside play
 * (hand, deck, discard pile …). Moves between Active and Bench and Evolutions put nothing into
 * play; the setup placements are not "during the game".
 */
export function settleUltraBeastEntryDraws(prev, draft, { events }) {
  if (draft.turn?.phase === 'setup' || !(Number(draft.turn?.number) >= 1)) return;
  for (const [playerId, player] of Object.entries(draft.players || {})) {
    const zones = player?.zones || {};
    const roots = [...(zones.active || []), ...(zones.bench || [])].filter((c) => !isAttached(c) && isPokemon(c));
    const entered = roots.filter((card) => {
      const before = findCard(prev, card.instanceId);
      return (
        (!before || !['active', 'bench'].includes(before.zoneId)) && isUltraBeastCard(inPlayView(draft, card))
      );
    });
    if (entered.length === 0) continue;
    const side = abilitySideContext(draft, playerId);
    const holders = roots.filter((card) => {
      const view = inPlayView(draft, card);
      return ULTRA_BEAST_ENTRY_DRAW.test(cardAbilityText(view).toLowerCase()) && !isAbilitySuppressed(view, side);
    });
    if (holders.length > 0) drawCards(player, entered.length * holders.length, events);
  }
}

// customhb Alolan Geodude Geodude Growth (set.json record customhb-266, from cardback).
const HAND_TO_BENCH_DRAW = /whenever you put an? ([a-z0-9é' -]+?) from your hand (?:on)?to your bench, draw (a|an|\d+) cards?/;
const ABILITY_ACTIVE_LIMIT = /you can't have more than 1 ([^.]+?) ability active at a time/;

/**
 * "Whenever you put an Alolan Geodude from your hand onto your Bench, draw a card. You can't have
 * more than 1 Geodude Growth Ability Active at a time.": each holder on the side draws once for every
 * named Pokémon that came from the hand onto the Bench this command. The limit counts the
 * Ability once, however many holders are in play. The setup placements are not "during the game".
 */
export function settleHandToBenchDraws(prev, draft, { events }) {
  if (draft.turn?.phase === 'setup' || !(Number(draft.turn?.number) >= 1)) return;
  for (const [playerId, player] of Object.entries(draft.players || {})) {
    const zones = player?.zones || {};
    const roots = (zones.bench || []).filter((c) => !isAttached(c) && isPokemon(c));
    const enteredNames = roots
      .filter((card) => findCard(prev, card.instanceId)?.zoneId === 'hand')
      .map((card) => String(inPlayView(draft, card).name || '').toLowerCase());
    if (enteredNames.length === 0) continue;
    const side = abilitySideContext(draft, playerId);
    const holders = [...(zones.active || []), ...roots].filter((card) => {
      const view = inPlayView(draft, card);
      return (
        !isAttached(card) &&
        isPokemon(card) &&
        HAND_TO_BENCH_DRAW.test(cardAbilityText(view).toLowerCase().replace(/[‘’]/g, "'")) &&
        !isAbilitySuppressed(view, side)
      );
    });
    let drawn = 0;
    const limited = new Set();
    for (const card of holders) {
      const text = cardAbilityText(inPlayView(draft, card)).toLowerCase().replace(/[‘’]/g, "'");
      const [, named, count] = HAND_TO_BENCH_DRAW.exec(text);
      const limit = ABILITY_ACTIVE_LIMIT.exec(text)?.[1];
      if (limit) {
        if (limited.has(limit)) continue;
        limited.add(limit);
      }
      const perEntry = /^\d+$/.test(count) ? Number(count) : 1;
      drawn += enteredNames.filter((name) => name === named).length * perEntry;
    }
    if (drawn > 0) drawCards(player, drawn, events);
  }
}

/**
 * Stamps `healedTurn` on every in-play Pokémon whose damage went down during this command, for
 * "If this Pokémon was healed during this turn" (Altaria-EX Powerful Gain). Diffing the damage
 * covers every heal source (Potion, abilities, attacks, Stadiums) without hooking each one.
 */
export function stampHealedPokemon(prev, next) {
  const turnNumber = prev.turn?.number;
  if (turnNumber == null) return;
  for (const playerId of Object.keys(next.players || {})) {
    const zones = next.players[playerId]?.zones || {};
    for (const card of [...(zones.active || []), ...(zones.bench || [])]) {
      if (isAttached(card) || !isPokemon(card)) continue;
      // Attack effects that move damage counters off a Pokémon (Reaper Pulse, Fury Strikes swap,
      // "move all damage counters …") flag themselves so the drop is never read as a heal.
      const counterMoveOnly = card.__counterMoveOnly;
      delete card.__counterMoveOnly;
      if (counterMoveOnly) continue;
      const before = findCard(prev, card.instanceId)?.card;
      if (before && (card.damage || 0) < (before.damage || 0)) {
        // Gardevoir ex Swelling Pulse reads a heal on the owner's previous turn; keep the last
        // heal turn before this one too.
        if (card.healedTurn != null && card.healedTurn !== turnNumber) card.healedPreviousTurn = card.healedTurn;
        card.healedTurn = turnNumber;
      }
    }
  }
}

/**
 * Stamps `movedToActiveTurn` on every card that entered a player's Active Spot
 * during this command, and clears it from every card that left (design 034
 * slice 4b on-promotion window). Diffing the pre/post Active zones here covers
 * every bench→active site — manual move, KO promotion, Switch/Boss's Orders
 * attack and trainer steps — without threading a stamp through each effect
 * module. The whole stack (root plus attached Evolutions/Tools) is stamped so
 * the activation gate reads the stamp off whichever card the client addresses.
 * A card that joins a Pokémon already in the Active Spot (an Evolution, an Energy)
 * did not move there: it takes that Pokémon's stamp, so evolving the Active
 * Pokémon opens no promotion window (Yanmega ex Buzzing Boost).
 */
// Before every turn of the game, so it matches no turn's promotion window.
const NEVER_MOVED_TURN = 0;

export function stampActivePromotions(prev, next) {
  // Design 075 slice 7 (ruling 2265): a promotion during the turn-end sequence
  // belongs to the turn that is ENDING (prev), not the one advanceTurn opens.
  const turnNumber = prev?.turn?.number ?? next.turn?.number;
  if (turnNumber == null) return;
  for (const playerId of Object.keys(next.players || {})) {
    // Design 094 R13: roles flipping in place (a role-swap Stadium arriving or leaving) is not a move.
    if (Boolean(prev.zoneRoles?.[playerId]) !== Boolean(next.zoneRoles?.[playerId])) continue;
    const prevActive = prev.players?.[playerId]?.zones?.active || [];
    const nextActive = next.players?.[playerId]?.zones?.active || [];
    const prevIds = new Set(prevActive.map((c) => c.instanceId));
    const nextIds = new Set(nextActive.map((c) => c.instanceId));
    for (const card of nextActive) {
      if (prevIds.has(card.instanceId)) continue;
      if (isRoot(card) || !prevIds.has(card.attachedTo)) {
        card.movedToActiveTurn = turnNumber;
        continue;
      }
      const host = nextActive.find((other) => other.instanceId === card.attachedTo);
      // A host with no stamp has stood there since the opening setup: never this turn.
      card.movedToActiveTurn = host?.movedToActiveTurn ?? NEVER_MOVED_TURN;
    }
    for (const card of prevActive) {
      if (nextIds.has(card.instanceId)) continue;
      const moved = findCard(next, card.instanceId)?.card;
      if (!moved) continue;
      delete moved.movedToActiveTurn;
      // "As long as this Pokémon remains in the Active Spot" effects end when it leaves.
      if (moved.attackMarkers) moved.attackMarkers = moved.attackMarkers.filter((m) => !m.whileActive && m.kind !== 'statusLock');
    }
    // A statusLock (Dead End GX) also ends when the Pokémon evolves: its top card is no longer the one it marked.
    for (const root of nextActive) {
      if (isAttached(root) || !root.attackMarkers?.some((m) => m.kind === 'statusLock')) continue;
      const topId = topPokemonCard(nextActive, root)?.instanceId ?? root.instanceId;
      root.attackMarkers = root.attackMarkers.filter((m) => m.kind !== 'statusLock' || m.topId == null || m.topId === topId);
    }
  }
}

/**
 * Energy-move-on-KO abilities (Miraidon Photon Cord, Raichu Electrical Grounding,
 * Veluza Fillet Memento; design 034 slice 4b). The victim's Energy is discarded
 * with the rest of its stack, so this records which cards an Ability may pull
 * back out of the discard once a target is known; `settleKoEnergyMoves` runs at
 * the command tail. Obligations live on the draft (not player flags) so
 * `advanceTurn`'s wholesale flag rebuild cannot drop them, and they ride the
 * `pendingChoice` resume token when a target must be chosen.
 */
function captureOnKoEnergyMoves(draft, { victimPlayerId, victim, events }) {
  const player = draft.players?.[victimPlayerId];
  if (!player) return;
  const entries = inPlayEntries(draft).filter(
    (e) => e.playerId === victimPlayerId
  );
  const abilities = parseOnKoAbilities(
    entries,
    abilitySideContext(draft, victimPlayerId)
  );
  const zoneCards = [
    ...(player.zones?.active || []),
    ...(player.zones?.bench || []),
  ];
  const obligations = [];
  for (const ab of abilities) {
    // "If this Pokémon … is Knocked Out" only fires for the victim itself;
    // "move … to this Pokémon" can't target a holder that just left play.
    if (ab.selfSource) {
      if (ab.holder !== victim) continue;
    } else if (ab.holder === victim) {
      continue;
    }
    let energy = zoneCards.filter(
      (c) => c.attachedTo === victim.instanceId && isEnergy(c)
    );
    if (ab.basic) energy = energy.filter((c) => isBasicEnergy(c));
    if (ab.energyType) {
      energy = energy.filter((c) => energyMatchesType(c, ab.energyType));
    }
    if (energy.length === 0) continue;
    obligations.push({
      playerId: victimPlayerId,
      holderInstanceId: ab.holder.instanceId,
      targetKind: ab.targetKind,
      energyIds: energy.map((c) => c.instanceId),
      upTo: ab.upTo || 1,
      source: ab.source,
    });
    events.push({
      type: 'koEnergyMoveRequested',
      playerId: victimPlayerId,
      source: ab.source,
      holderInstanceId: ab.holder.instanceId,
    });
  }
  // Tatsugiri Commander: the victim's own Energy and Tools move to one of its Benched Pokémon.
  const commander = parseKoMoveAttached(inPlayView(draft, victim), abilitySideContext(draft, victimPlayerId));
  if (commander) {
    const attached = zoneCards.filter((c) => c.attachedTo === victim.instanceId && (isEnergy(c) || isPokemonToolCard(c)));
    if (attached.length > 0) {
      obligations.push({
        playerId: victimPlayerId,
        holderInstanceId: victim.instanceId,
        targetKind: 'bench',
        energyIds: attached.map((c) => c.instanceId),
        upTo: attached.length,
        benchType: commander.energyType,
        what: 'the attached cards',
        source: commander.source,
      });
      events.push({
        type: 'koEnergyMoveRequested',
        playerId: victimPlayerId,
        source: commander.source,
        holderInstanceId: victim.instanceId,
      });
    }
  }
  if (obligations.length > 0) {
    draft.__koEnergyMoves = [...(draft.__koEnergyMoves || []), ...obligations];
  }
}

function energyMatchesType(card, typeName) {
  const want = String(typeName || '').toLowerCase();
  const types = [card.energyType, ...(Array.isArray(card.types) ? card.types : [])]
    .filter(Boolean)
    .map((t) => String(t).toLowerCase());
  if (types.some((t) => t === want || (want === 'darkness' && t === 'dark'))) {
    return true;
  }
  // Basic Energy rows sometimes carry no `types`; the printed name is then the
  // only signal ("Water Energy").
  return (
    typeof card.name === 'string' &&
    new RegExp(`\\b${want}\\b`, 'i').test(card.name)
  );
}

export function koEnergyTargets(player, obligation) {
  const bench = (player.zones?.bench || []).filter(
    (c) => isRoot(c) && isPokemon(c)
  );
  if (obligation.targetKind === 'holder') {
    const holder = [
      ...(player.zones?.active || []),
      ...bench,
    ].find(
      (c) => isRoot(c) && c.instanceId === obligation.holderInstanceId
    );
    return holder ? [holder] : [];
  }
  return bench.filter(
    (c) =>
      c.instanceId !== obligation.holderInstanceId &&
      (!obligation.benchType ||
        (evolvedView(player.zones.bench, c).types || []).some((t) => energyTypeName(t) === obligation.benchType))
  );
}

const energyTypeName = (type) => {
  const t = String(type || '').toLowerCase();
  return t === 'dark' ? 'darkness' : t;
};

export function moveKoEnergy(player, target, obligation, events) {
  const discard = player.zones?.discard || [];
  let moved = 0;
  for (const id of obligation.energyIds) {
    if (moved >= obligation.upTo) break;
    const card = discard.find((c) => c.instanceId === id);
    if (!card) continue;
    // A Pokémon holds one Tool: a second one stays in the discard pile.
    if (isPokemonToolCard(card) && (player.zones.active.concat(player.zones.bench)).some((c) => c.attachedTo === target.instanceId && isPokemonToolCard(c))) continue;
    attachToRoot(player, card, target, events);
    moved += 1;
  }
  return moved;
}

export const TOOL_ENERGY_BENCH_EFFECT = 'toolEnergyBench';

/** The Benched Pokémon `ownerId` holds, which the Tool holder's owner may move an Energy to. */
function toolEnergyBenchTargets(draft, ownerId) {
  return (draft.players?.[ownerId]?.zones?.bench || []).filter((c) => isRoot(c) && isPokemon(c));
}

/** The Energy `energyId` still on `ownerId`'s Active Pokémon, or null once it has left. */
function toolEnergyOnActive(draft, ownerId, energyId) {
  const energy = (draft.players?.[ownerId]?.zones?.active || []).find((c) => c.instanceId === energyId);
  return isAttached(energy) ? energy : null;
}

/** Moves the Attacking Pokémon's Energy onto one of its owner's Benched Pokémon (Handheld Fan). */
export function moveToolEnergyToBench(draft, { ownerId, energyId, benchId, events }) {
  const owner = draft.players?.[ownerId];
  const energy = toolEnergyOnActive(draft, ownerId, energyId);
  const bench = toolEnergyBenchTargets(draft, ownerId).find((c) => c.instanceId === benchId);
  if (!owner || !energy || !bench) return false;
  owner.zones.active.splice(owner.zones.active.indexOf(energy), 1);
  energy.attachedTo = bench.instanceId;
  owner.zones.bench.push(energy);
  events.push({ type: 'cardMoved', instanceId: energy.instanceId, from: 'inPlay', to: 'bench', playerId: ownerId });
  return true;
}

/**
 * Handheld Fan with several Benched Pokémon to choose from: the Fan holder's owner picks which one
 * receives the Energy. Queued by the attack (the Knock Out of the holder must settle first) and
 * asked here at the command tail, once no other choice is pending.
 */
export function settleToolEnergyBenchMoves(draft) {
  if (draft.pendingChoice) return;
  const pending = draft.__toolEnergyBench;
  delete draft.__toolEnergyBench;
  if (isGameConcluded(draft) || !Array.isArray(pending)) return;
  const remaining = [...pending];
  while (remaining.length > 0) {
    const move = remaining.shift();
    const targets = toolEnergyBenchTargets(draft, move.ownerId);
    if (!toolEnergyOnActive(draft, move.ownerId, move.energyId) || targets.length === 0) continue;
    draft.pendingChoice = createPendingChoice({
      player: move.chooserId,
      source: move.source,
      prompt: `${move.source}: choose 1 of your opponent's Benched Pokémon to move the Energy to`,
      options: targets,
      min: 1,
      max: 1,
      cancellable: false,
      stateVersion: draft.stateVersion,
      resumeToken: { effectType: TOOL_ENERGY_BENCH_EFFECT, initiatorPlayerId: move.chooserId, move, remaining },
    });
    return;
  }
}

export const ATTACKER_ENERGY_HAND_EFFECT = 'attackerEnergyToHand';

/** The Energy cards still attached to the Attacking Pokémon `attackerId` (in play), or []. */
function attackerEnergyCards(draft, { ownerId, attackerId }) {
  const ref = findCard(draft, attackerId);
  if (!ref || ref.playerId !== ownerId || (ref.zoneId !== 'active' && ref.zoneId !== 'bench')) return [];
  return (ref.player.zones[ref.zoneId] || []).filter((c) => c.attachedTo === attackerId && isEnergy(c));
}

/** Puts `energyId`, if still on the Attacking Pokémon, into its owner's hand. */
export function returnAttackerEnergyToHand(draft, { move, energyId, events }) {
  const energy = attackerEnergyCards(draft, move).find((c) => c.instanceId === energyId);
  if (!energy) return false;
  const ref = findCard(draft, energy.instanceId);
  const zone = ref.player.zones[ref.zoneId];
  zone.splice(zone.indexOf(energy), 1);
  energy.attachedTo = null;
  draft.players[move.ownerId].zones.hand.push(energy);
  events.push({ type: 'cardMoved', instanceId: energy.instanceId, from: 'inPlay', to: 'hand', playerId: move.ownerId, source: move.source });
  return true;
}

/**
 * Lugia ex Silver Sparkle (customhb-872): "choose an Energy card attached to the Attacking Pokémon
 * and return it to your opponent's hand". Queued by the attack on heads, asked at the command tail
 * (after the Knock Out of the holder settles); a single Energy card needs no choice.
 */
export function settleAttackerEnergyToHand(draft, { events }) {
  if (draft.pendingChoice) return;
  const pending = draft.__attackerEnergyToHand;
  delete draft.__attackerEnergyToHand;
  if (isGameConcluded(draft) || !Array.isArray(pending)) return;
  const remaining = [...pending];
  while (remaining.length > 0) {
    const move = remaining.shift();
    const options = attackerEnergyCards(draft, move);
    if (options.length === 0) continue;
    if (options.length === 1) {
      returnAttackerEnergyToHand(draft, { move, energyId: options[0].instanceId, events });
      continue;
    }
    draft.pendingChoice = createPendingChoice({
      player: move.chooserId,
      source: move.source,
      prompt: `${move.source}: choose an Energy card attached to the Attacking Pokémon to return to your opponent's hand`,
      options,
      min: 1,
      max: 1,
      cancellable: false,
      stateVersion: draft.stateVersion,
      resumeToken: { effectType: ATTACKER_ENERGY_HAND_EFFECT, initiatorPlayerId: move.chooserId, move, remaining },
    });
    return;
  }
}

export function settleKoEnergyMoves(draft, { events }) {
  if (draft.pendingChoice) return;
  // A finished game resolves nothing more (the last Pokémon's Knock Out ended it).
  if (isGameConcluded(draft)) {
    delete draft.__koEnergyMoves;
    return;
  }
  const pending = draft.__koEnergyMoves;
  if (!Array.isArray(pending) || pending.length === 0) {
    delete draft.__koEnergyMoves;
    return;
  }
  const remaining = [...pending];
  while (remaining.length > 0) {
    const obligation = remaining[0];
    const player = draft.players?.[obligation.playerId];
    const energyLeft = (player?.zones?.discard || []).some((c) =>
      obligation.energyIds.includes(c.instanceId)
    );
    if (!player || !energyLeft) {
      remaining.shift();
      continue;
    }
    // Which Energy moves is the player's pick when the cards differ and not all of them go;
    // only worth asking once something can receive them.
    const available = (player.zones?.discard || []).filter((c) => obligation.energyIds.includes(c.instanceId));
    if (obligation.targetKind !== 'hand' && koEnergyTargets(player, obligation).length === 0) {
      remaining.shift();
      continue;
    }
    if (!obligation.energyPicked && available.length > obligation.upTo && new Set(available.map((c) => c.name)).size > 1) {
      delete draft.__koEnergyMoves;
      draft.pendingChoice = createPendingChoice({
        player: obligation.playerId,
        source: obligation.source,
        prompt: `${obligation.source}: choose ${obligation.exact ? '' : 'up to '}${obligation.upTo} Energy to move`,
        options: available,
        min: obligation.exact ? obligation.upTo : 1,
        max: obligation.upTo,
        cancellable: false,
        stateVersion: draft.stateVersion,
        resumeToken: {
          effectType: 'koEnergy',
          stage: 'energy',
          initiatorPlayerId: obligation.playerId,
          obligations: remaining,
        },
      });
      return;
    }
    if (obligation.targetKind === 'hand') {
      for (const card of available.slice(0, obligation.upTo)) {
        player.zones.discard.splice(player.zones.discard.indexOf(card), 1);
        player.zones.hand.push(card);
        events.push({ type: 'cardMoved', instanceId: card.instanceId, from: 'discard', to: 'hand', playerId: obligation.playerId });
      }
      remaining.shift();
      continue;
    }
    const targets = koEnergyTargets(player, obligation);
    if (targets.length === 0) {
      remaining.shift();
      continue;
    }
    if (targets.length > 1) {
      delete draft.__koEnergyMoves;
      draft.pendingChoice = createPendingChoice({
        player: obligation.playerId,
        source: obligation.source,
        prompt: `${obligation.source}: choose a Benched Pokémon to move ${obligation.what || 'the Energy'} to`,
        options: targets,
        min: 1,
        max: 1,
        cancellable: false,
        stateVersion: draft.stateVersion,
        resumeToken: {
          effectType: 'koEnergy',
          initiatorPlayerId: obligation.playerId,
          obligations: remaining,
        },
      });
      return;
    }
    moveKoEnergy(player, targets[0], obligation, events);
    remaining.shift();
  }
  delete draft.__koEnergyMoves;
}

export const KO_SEARCH_EFFECT = 'koSearch';

/**
 * On-KO deck searches from the Knocked Out Pokémon's Ability (Radiant Jirachi Entrusted
 * Wishes, Gengar Last Gift; design 075 slice 21). `handleKnockout` queues one obligation per
 * Ability on `draft.__koSearches`; this offers the first as its owner's deck pick at the
 * command tail, next to the KO Energy moves, and the rest ride the resume token.
 */
export function settleKoSearches(draft, { events }) {
  if (draft.pendingChoice) return;
  const pending = Array.isArray(draft.__koSearches) ? [...draft.__koSearches] : [];
  delete draft.__koSearches;
  while (pending.length > 0) {
    const obligation = pending.shift();
    const deck = draft.players?.[obligation.playerId]?.zones?.deck || [];
    if (deck.length === 0) continue;
    const max = Math.min(obligation.upTo, deck.length);
    draft.pendingChoice = createPendingChoice({
      player: obligation.playerId,
      source: obligation.source,
      prompt: `${obligation.source}: search your deck for up to ${max} card${max > 1 ? 's' : ''}`,
      options: deck,
      min: 0,
      max,
      cancellable: false,
      stateVersion: draft.stateVersion,
      resumeToken: {
        effectType: KO_SEARCH_EFFECT,
        initiatorPlayerId: obligation.playerId,
        max,
        obligations: pending,
      },
    });
    events.push({ type: 'koSearchRequested', playerId: obligation.playerId, source: obligation.source });
    return;
  }
}

/** Resumes an on-KO search: the picks go to the hand, then the deck is shuffled. */
export function resumeKoSearch(draft, { token, selection, activeRng, events }) {
  draft.pendingChoice = null;
  const player = draft.players?.[token.initiatorPlayerId];
  if (player) {
    const wanted = new Set(selection || []);
    const picked = player.zones.deck.filter((c) => wanted.has(c.instanceId)).slice(0, token.max || 0);
    for (const card of picked) {
      player.zones.deck.splice(player.zones.deck.indexOf(card), 1);
      player.zones.hand.push(card);
      events.push({ type: 'cardMoved', instanceId: card.instanceId, from: 'deck', to: 'hand', playerId: token.initiatorPlayerId });
    }
    shuffleDeckWithRng(player, activeRng);
    events.push({ type: 'deckShuffled', playerId: token.initiatorPlayerId });
  }
  if (Array.isArray(token.obligations) && token.obligations.length > 0) draft.__koSearches = [...token.obligations];
}

/** Decidueye Ghostly Gambit: either player's Active Pokémon sends every Knocked Out Pokémon and its cards to the Lost Zone. */
function activeSendsAllKnockoutsToLostZone(draft) {
  return Object.values(draft.players || {}).some((side) => {
    const ctx = abilitySideContext(draft, side.playerId);
    return rootsIn(side.zones?.active || []).some((root) => abilityAllKnockoutsToLostZone(inPlayView(draft, root), ctx));
  });
}

/**
 * Gengar Catastrophe: the victim's opponent has an Active Pokémon whose Poké-Body puts its
 * opponent's Knocked Out Pokémon in the Lost Zone.
 */
function opponentActiveLostZonesKnockouts(draft, victimPlayerId) {
  const holder = Object.values(draft.players || {}).find((p) => p.playerId !== victimPlayerId);
  if (!holder) return false;
  const ctx = abilitySideContext(draft, holder.playerId);
  return rootsIn(holder.zones.active).some((root) => abilityKnockoutsToLostZone(inPlayView(draft, root), ctx));
}

/**
 * Where the Prize cards `playerId` takes land: their hand, or their Lost Zone while an Ability
 * on the opponent's side says so (Barbaracle Lost Block).
 */
function prizeLandingZone(draft, playerId) {
  const player = draft.players[playerId];
  const holder = Object.values(draft.players).find((p) => p.playerId !== playerId);
  if (!holder) return { zone: player.zones.hand, lost: false };
  const ctx = abilitySideContext(draft, holder.playerId);
  const locked = [...rootsIn(holder.zones.active), ...rootsIn(holder.zones.bench)].some((root) =>
    abilityPrizesToLostZone(inPlayView(draft, root), ctx)
  );
  if (!locked) return { zone: player.zones.hand, lost: false };
  if (!Array.isArray(player.zones.lostZone)) player.zones.lostZone = [];
  return { zone: player.zones.lostZone, lost: true };
}

/**
 * Collects a player's outstanding prize entitlement (flags.prizesOwed, granted by
 * handleKnockout) into their hand, so a Knockout can never leave prizes stranded.
 * takePrizes is the only other consumer of the entitlement, and it can only redeem
 * what handleKnockout granted — never prizes the game did not award. Win conditions
 * are not evaluated here; handleKnockout owns that check.
 */
function collectPrizeEntitlement(draft, { playerId, events }) {
  const player = draft.players?.[playerId];
  const owed = player?.flags?.prizesOwed || 0;
  if (owed <= 0) return;

  const prizes = player.zones.prizes;
  const actualCount = Math.min(owed, prizes.length);
  const taken = prizes.splice(0, actualCount);
  // A face-up Prize (Blaster-GX) stops being face up once it leaves the Prize zone.
  for (const card of taken) delete card.revealed;
  const landing = prizeLandingZone(draft, playerId);
  landing.zone.push(...taken);
  player.prizesTaken = (player.prizesTaken || 0) + actualCount;
  // Drop the key rather than leaving a zeroed one behind, so a fully settled state
  // is byte-identical to one that never saw a Knockout (views and the state hash
  // both carry player.flags verbatim).
  if (owed - actualCount > 0) {
    player.flags.prizesOwed = owed - actualCount;
  } else {
    delete player.flags.prizesOwed;
  }

  events.push({
    type: 'prizesTaken',
    playerId,
    count: actualCount,
    cards: taken.map((c) => ({ instanceId: c.instanceId })),
    ...(landing.lost ? { toLostZone: true } : {}),
  });
  if (prizes.length > 0) {
    offerPrizeToBench(draft, { playerId, taken });
    offerPrizeAttach(draft, { playerId, taken });
    offerPrizeTrainer(draft, { playerId, taken });
  }
}

function consumePrizeEntitlement(player, count) {
  if (!player.flags?.prizesOwed) return;
  const remainingOwed = Math.max(0, player.flags.prizesOwed - count);
  if (remainingOwed > 0) player.flags.prizesOwed = remainingOwed;
  else delete player.flags.prizesOwed;
}

export const PRIZE_CHOICE_EFFECT = 'prizes';

/**
 * Settles prize entitlements once a command has finished. While the game is still
 * running, the first player owed prizes gets a pendingChoice over their face-down prize
 * cards (the whole game waits on it, like TCG Live); a second owed player gets theirs
 * after the first resolves. Once the game has ended nobody is left to wait for, so
 * everything owed is collected directly.
 */
export function settlePrizeEntitlements(draft, { events, order } = {}) {
  const playerOrder = Array.isArray(order) && order.length > 0
    ? order
    : Object.keys(draft.players || {});
  const owedPlayerIds = playerOrder.filter(
    (pid) => (draft.players[pid].flags?.prizesOwed || 0) > 0
  );
  if (owedPlayerIds.length === 0) return;

  // The tiebreaker is a fresh race; the original match's entitlements are void.
  if (draft.turn?.phase === 'tiebreak') return;

  if (draft.turn?.phase === 'ended') {
    for (const pid of owedPlayerIds)
      collectPrizeEntitlement(draft, { playerId: pid, events });
    return;
  }
  if (draft.pendingChoice) return;

  const playerId = owedPlayerIds[0];
  const player = draft.players[playerId];
  const prizes = player.zones.prizes || [];
  const count = Math.min(player.flags.prizesOwed, prizes.length);
  if (count === prizes.length) {
    // Every remaining prize is owed: there is nothing to choose between.
    collectPrizeEntitlement(draft, { playerId, events });
    // A grant can exceed the Prize cards left (extra-Prize clauses, "take N Prize cards");
    // the surplus has nothing left to redeem, and keeping it would spin the recursion on an
    // emptied zone. Collecting every remaining prize also ends the game, like the picker.
    if (player.flags?.prizesOwed) delete player.flags.prizesOwed;
    if (player.zones.prizes.length === 0) {
      setGameEnded(draft, {
        winner: playerId,
        reason: 'all prize cards taken',
        events,
      });
    }
    settlePrizeEntitlements(draft, { events });
    return;
  }

  draft.pendingChoice = createPendingChoice({
    choiceId: `choice_${playerId}_prizes_${(draft.stateVersion || 0) + 1}`,
    player: playerId,
    prompt: count === 1 ? 'Choose a Prize card' : `Choose ${count} Prize cards`,
    source: 'Prize cards',
    // Identity only: prizes are face down, so the chooser never sees names or art.
    options: prizes.map((card) => ({ instanceId: card.instanceId })),
    min: count,
    max: count,
    stateVersion: draft.stateVersion || 0,
    resumeToken: {
      effectType: PRIZE_CHOICE_EFFECT,
      initiatorPlayerId: playerId,
    },
  });
  events.push({ type: 'prizeChoiceRequested', playerId, count });
}

/**
 * A Stadium that takes HP away (Gravity Mountain: "Each Stage 2 Pokémon in play gets -30 HP") can leave a
 * damaged Pokémon with as many counters as its new HP: queue every damaged Pokémon in play for the
 * HP check resolveDamageCounterKnockouts runs next.
 */
export function markStadiumHpLossKnockouts(draft, { events }) {
  const stadium = draft.stadium?.card || draft.stadium || null;
  if (!stadium || parseStadiumHpModifier(stadium) >= 0) return;
  for (const player of Object.values(draft.players || {})) {
    for (const zone of [player.zones?.active || [], player.zones?.bench || []]) {
      for (const root of zone) {
        if (isAttached(root) || !(root.damage > 0)) continue;
        events.push({ type: 'damageCountersPlaced', instanceId: root.instanceId });
      }
    }
  }
}

/**
 * Resolves lethal damage placed by `damageCounters` (trainer steps and abilities
 * such as Mega Greninja ex's Mortal Shuriken). The counter handler in
 * effects/trainer-steps.mjs can't call handleKnockout (reduce.mjs imports it —
 * importing back would be circular), so it emits `damageCountersPlaced` and the
 * reducer sweeps them here. Mirrors the counter KO check in
 * applyFlatDamageToTarget, and runs after the whole effect so multi-step
 * placement has settled.
 */
export function resolveDamageCounterKnockouts(draft, { events }) {
  const placed = events.filter(
    (e) => e.type === 'damageCountersPlaced' || e.type === 'knockOutMarked'
  );
  if (placed.length === 0) return;

  const koed = new Set();
  let knockedOut = false;
  for (const e of placed) {
    if (koed.has(e.instanceId)) continue;
    const ref = findCard(draft, e.instanceId);
    if (!ref || (ref.zoneId !== 'active' && ref.zoneId !== 'bench')) continue;
    const victim = ref.card;
    const koHp = cardEffectiveHp(draft, victim, ref.playerId);
    // "… is Knocked Out." (attack-steps atkKnockOut) knocks out regardless of HP.
    if (e.type === 'knockOutMarked' || (koHp > 0 && (victim.damage || 0) >= koHp)) {
      koed.add(e.instanceId);
      knockedOut = true;
      handleKnockout(draft, {
        victimPlayerId: ref.playerId,
        // A marker without an explicit beneficiary (self-inflicted damage)
        // awards the KO to the victim's opponent, so prizes are never skipped.
        attackerPlayerId:
          e.attackerPlayerId ||
          Object.keys(draft.players || {}).find((id) => id !== ref.playerId),
        victim,
        events,
        prizeDelta: e.prizeDelta || 0,
        // Both Active Pokémon can be Knocked Out at once (Destined Fight): the win check
        // runs once for the whole batch so a two-KO tiebreak is not overwritten by the
        // second KO's lone comparison.
        deferWin: true,
      });
    }
  }
  if (knockedOut) settleKnockOutWins(draft, { events });

  // Internal marker events are not part of the client-facing stream.
  for (let i = events.length - 1; i >= 0; i--) {
    if (events[i].type === 'damageCountersPlaced' || events[i].type === 'knockOutMarked') {
      events.splice(i, 1);
    }
  }
}

export function resolvePrizeChoice(draft, { playerId, selection, events }) {
  const player = draft.players[playerId];
  const prizes = player.zones.prizes;
  const chosenIds = new Set(selection);
  const taken = prizes.filter((card) => chosenIds.has(card.instanceId));
  player.zones.prizes = prizes.filter(
    (card) => !chosenIds.has(card.instanceId)
  );
  for (const card of taken) delete card.revealed;
  const landing = prizeLandingZone(draft, playerId);
  landing.zone.push(...taken);
  consumePrizeEntitlement(player, taken.length);
  player.prizesTaken = (player.prizesTaken || 0) + taken.length;
  draft.pendingChoice = null;

  events.push({
    type: 'prizesTaken',
    playerId,
    count: taken.length,
    cards: taken.map((c) => ({ instanceId: c.instanceId })),
    ...(landing.lost ? { toLostZone: true } : {}),
  });

  if (player.zones.prizes.length === 0) {
    setGameEnded(draft, {
      winner: playerId,
      reason: 'all prize cards taken',
      events,
    });
    return;
  }
  offerPrizeToBench(draft, { playerId, taken });
  offerPrizeAttach(draft, { playerId, taken });
  offerPrizeTrainer(draft, { playerId, taken });
}

export const PRIZE_TRAINER_EFFECT = 'prizeTrainer';

// Greedy Dice (Steam Siege): "You can play this card only if you took it as a face-down Prize
// card, before you put it into your hand." The taker is asked once, for the first such card.
function offerPrizeTrainer(draft, { playerId, taken }) {
  if (draft.pendingChoice || isGameConcluded(draft)) return;
  const player = draft.players[playerId];
  const card = taken.find(
    (c) =>
      player.zones.hand.includes(c) &&
      !isPokemon(c) &&
      parseTrainerEffect(trainerEffectText(c)).playCondition === 'fromPrizeOnly'
  );
  if (!card) return;
  draft.pendingChoice = createPendingChoice({
    player: playerId,
    source: card.name || 'Trainer',
    prompt: `${card.name}: play it now? (you took it as a Prize card)`,
    options: [
      { instanceId: 1, name: `Play ${card.name}`, type: 'option' },
      { instanceId: 2, name: 'Keep it in your hand', type: 'option' },
    ],
    min: 1,
    max: 1,
    resumeToken: { effectType: PRIZE_TRAINER_EFFECT, initiatorPlayerId: playerId, cardId: card.instanceId },
  });
}

export function resumePrizeTrainer(draft, { token, selection, activeRng, events }) {
  draft.pendingChoice = null;
  if (Number((selection || [])[0]) !== 1) return;
  const player = draft.players[token.initiatorPlayerId];
  const card = player?.zones?.hand?.find((c) => c.instanceId === token.cardId);
  if (!card) return;
  executeTrainer(draft, { card, playerId: token.initiatorPlayerId, activeRng, events });
}

export const PRIZE_BENCH_EFFECT = 'prizeBench';

/**
 * Jirachi Prism Star / Chansey Lucky Bonus (design 034 slice 6): a Prize just taken during
 * its owner's turn may go onto the Bench instead of the hand. Raises a yes/no choice for the
 * first such card; `resumePrizeToBench` applies it.
 */
function offerPrizeToBench(draft, { playerId, taken }) {
  if (draft.pendingChoice || draft.turn?.player !== playerId || isGameConcluded(draft)) return;
  const player = draft.players[playerId];
  if (rootsIn(player.zones.bench).length >= benchLimitFor(draft, playerId)) return;
  const card = taken.find(
    (c) => player.zones.hand.includes(c) && isPokemon(c) && abilityPrizeToBench(c)
  );
  if (!card) return;
  draft.pendingChoice = createPendingChoice({
    player: playerId,
    source: card.name || 'Ability',
    prompt: `${card.name}: put it onto your Bench instead of into your hand?`,
    options: [
      { instanceId: 1, name: 'Put it onto your Bench', type: 'option' },
      { instanceId: 2, name: 'Keep it in your hand', type: 'option' },
    ],
    min: 1,
    max: 1,
    resumeToken: { effectType: PRIZE_BENCH_EFFECT, initiatorPlayerId: playerId, cardId: card.instanceId },
  });
}

export const PRIZE_ATTACH_EFFECT = 'prizeAttach';

// Treasure Energy (I172): "If you took this card as a face-down Prize card during your turn,
// before you put it into your hand, you may attach this card to 1 of your Pokémon."
function offerPrizeAttach(draft, { playerId, taken }) {
  if (draft.pendingChoice || draft.turn?.player !== playerId || isGameConcluded(draft)) return;
  const player = draft.players[playerId];
  const card = taken.find(
    (c) =>
      player.zones.hand.includes(c) &&
      parseSpecialEnergyEffects(c)?.steps.some((step) => step.type === 'attachFromPrize')
  );
  const hosts = [...rootsIn(player.zones.active), ...rootsIn(player.zones.bench)];
  if (!card || hosts.length === 0) return;
  draft.pendingChoice = createPendingChoice({
    player: playerId,
    source: card.name || 'Energy',
    prompt: `${card.name}: attach it to 1 of your Pokémon? (choose none to keep it in your hand)`,
    options: hosts,
    min: 0,
    max: 1,
    resumeToken: { effectType: PRIZE_ATTACH_EFFECT, initiatorPlayerId: playerId, cardId: card.instanceId },
  });
}

export function resumePrizeAttach(draft, { token, selection, events }) {
  draft.pendingChoice = null;
  const player = draft.players[token.initiatorPlayerId];
  const card = player?.zones?.hand?.find((c) => c.instanceId === token.cardId);
  const target = findCard(draft, Number((selection || [])[0]));
  if (!card || !target || target.playerId !== token.initiatorPlayerId) return;
  if (!['active', 'bench'].includes(target.zoneId) || isAttached(target.card)) return;
  player.zones.hand.splice(player.zones.hand.indexOf(card), 1);
  card.attachedTo = target.card.instanceId;
  player.zones[target.zoneId].push(card);
  events.push({
    type: 'cardAttached',
    instanceId: card.instanceId,
    targetInstanceId: target.card.instanceId,
    playerId: token.initiatorPlayerId,
    // A Prize attach comes from the hand: its attach triggers run at the tail (design 075 slice 15).
    from: 'hand',
  });
}

export function resumePrizeToBench(draft, { token, selection, activeRng, events }) {
  draft.pendingChoice = null;
  if (Number((selection || [])[0]) !== 1) return;
  const player = draft.players[token.initiatorPlayerId];
  const card = player?.zones?.hand?.find((c) => c.instanceId === token.cardId);
  if (!card || rootsIn(player.zones.bench).length >= benchLimitFor(draft, token.initiatorPlayerId)) return;
  player.zones.hand.splice(player.zones.hand.indexOf(card), 1);
  card.enteredPlayTurn = draft.turn?.number ?? null;
  player.zones.bench.push(card);
  events.push({ type: 'cardMoved', instanceId: card.instanceId, from: 'hand', to: 'bench', playerId: player.playerId });
  const { extraPrize } = abilityPrizeToBench(card) || {};
  let extra = extraPrize === 'always';
  if (extraPrize === 'coin') {
    const coin = flipCoin(activeRng);
    events.push({ type: 'coinFlipped', playerId: player.playerId, face: coin });
    extra = coin === 'heads';
  }
  if (extra && player.zones.prizes.length > 0) {
    if (!player.flags) player.flags = {};
    player.flags.prizesOwed = (player.flags.prizesOwed || 0) + 1;
  }
}

export function takePrizesCommand({ payload, draft, playerId, events }) {
  const count = payload?.count ?? 1;
  const player = draft.players[playerId];
  const prizes = player.zones.prizes;
  const landing = prizeLandingZone(draft, playerId);
  const actualCount = Math.min(count, prizes.length);
  const drawnPrizes = prizes.splice(0, actualCount);
  landing.zone.push(...drawnPrizes);
  consumePrizeEntitlement(player, actualCount);
  player.prizesTaken = (player.prizesTaken || 0) + actualCount;

  events.push({
    type: 'prizesTaken',
    playerId,
    count: actualCount,
    cards: drawnPrizes.map((c) => ({ instanceId: c.instanceId })),
    ...(landing.lost ? { toLostZone: true } : {}),
  });

  settleManualPrizeWin(draft, { playerId, takenCount: actualCount, events });
}

/** A hand-taken Prize ends the game in a tiebreak game, or when it was the last one. */
function settleManualPrizeWin(draft, { playerId, takenCount, events }) {
  if (tiebreakActive(draft) && takenCount > 0) {
    setGameEnded(draft, { winner: playerId, reason: 'tiebreak: first Prize card taken', events });
  } else if (draft.players[playerId].zones.prizes.length === 0) {
    setGameEnded(draft, { winner: playerId, reason: 'all prize cards taken', events });
  }
}

export function takePrizesByIndexCommand({ payload, draft, playerId, events }) {
  const indices = [...payload.indices].sort((a, b) => b - a);
  const prizes = draft.players[playerId].zones.prizes;
  const landing = prizeLandingZone(draft, playerId);
  const taken = [];

  for (const idx of indices) {
    if (idx < prizes.length) {
      const [card] = prizes.splice(idx, 1);
      taken.push(card);
      landing.zone.push(card);
    }
  }
  consumePrizeEntitlement(draft.players[playerId], taken.length);
  draft.players[playerId].prizesTaken =
    (draft.players[playerId].prizesTaken || 0) + taken.length;

  events.push({
    type: 'prizesTaken',
    playerId,
    count: taken.length,
    cards: taken.map((c) => ({ instanceId: c.instanceId })),
  });

  settleManualPrizeWin(draft, { playerId, takenCount: taken.length, events });
}

export function promoteCommand({ draft, playerId, payload, events }) {
  promoteBenchToActive(draft, {
    playerId,
    instanceId: payload.instanceId,
    events,
  });
}

export const KO_HAND_DISCARD_EFFECT = 'koHandDiscard';

/**
 * On-KO abilities of the Knocked Out holder: Amoonguss Disarming Spore queues a hand discard for
 * the opponent; Jellicent Spiteful Spirit confuses and poisons the Attacking Pokémon. Runs while
 * the holder is still in play so the wording reads the live board.
 */
function applyKnockoutHolderAbilities(draft, { victim, victimPlayerId, wasActive, koByOpponentAttack, attackerActive, events }) {
  const holder = inPlayView(draft, victim);
  const ctx = abilitySideContext(draft, victimPlayerId);

  const discardCount = abilityKoDiscardsOpponentHand(holder, ctx);
  if (discardCount > 0 && draft.turn?.player !== victimPlayerId) {
    const opponentId = Object.keys(draft.players).find((id) => id !== victimPlayerId);
    draft.__koHandDiscards = [
      ...(draft.__koHandDiscards || []),
      { playerId: opponentId, count: discardCount, source: holder.name },
    ];
  }

  // Final Hour: all the counters go on the one Pokémon the holder's owner picks.
  const koCounters = wasActive && koByOpponentAttack ? abilityKoCountersOnOpponent(holder, ctx) : 0;
  if (koCounters > 0) {
    const opponentId = Object.keys(draft.players).find((id) => id !== victimPlayerId);
    draft.__koToolCounters = [
      ...(draft.__koToolCounters || []),
      { playerId: victimPlayerId, targetPlayerId: opponentId, remaining: koCounters, perPick: koCounters, source: holder.name },
    ];
  }

  // Aftermath: any Knock Out of the holder; settleKoToolCounters puts the counters on the Active.
  const aftermathCounters = abilityKoCountersOnOpponentActive(holder, ctx);
  if (aftermathCounters > 0) {
    const opponentId = Object.keys(draft.players).find((id) => id !== victimPlayerId);
    draft.__koToolCounters = [
      ...(draft.__koToolCounters || []),
      { playerId: victimPlayerId, targetPlayerId: opponentId, remaining: aftermathCounters, activeOnly: true, source: holder.name },
    ];
  }

  // The printed wording says "if this Pokémon is your Active Pokémon", so the Active check is here.
  if (wasActive && koByOpponentAttack && attackerActive && abilityKoConfusesAttacker(holder, ctx)) {
    for (const condition of ['Confused', 'Poisoned']) {
      if (!addConditionInPlay(draft, attackerActive, condition)) continue;
      events.push({
        type: 'specialConditionUpdated',
        instanceId: attackerActive.instanceId,
        condition,
        conditions: listConditions(attackerActive),
      });
    }
  }
}

/**
 * Runs the queued Knock Out hand discards (Amoonguss) once no other choice is pending. The
 * opponent picks the cards, as the printed wording reads "discard from your opponent's hand".
 */
export function settleKoHandDiscards(draft, { events }) {
  if (isGameConcluded(draft)) {
    delete draft.__koHandDiscards;
    return;
  }
  if (draft.pendingChoice) return;
  const queue = [...(draft.__koHandDiscards || [])];
  while (queue.length > 0) {
    const entry = queue.shift();
    const hand = draft.players?.[entry.playerId]?.zones?.hand || [];
    const count = Math.min(entry.count, hand.length);
    if (count === 0) continue;
    draft.pendingChoice = createPendingChoice({
      player: entry.playerId,
      source: entry.source,
      prompt: `${entry.source}: discard ${count} card${count > 1 ? 's' : ''} from your hand`,
      options: hand,
      min: count,
      max: count,
      stateVersion: draft.stateVersion || 0,
      resumeToken: {
        effectType: KO_HAND_DISCARD_EFFECT,
        initiatorPlayerId: entry.playerId,
        count,
      },
    });
    break;
  }
  if (queue.length > 0) draft.__koHandDiscards = queue;
  else delete draft.__koHandDiscards;
}

export const BENCH_LIMIT_EFFECT = 'benchLimitTrim';

/**
 * A Bench over its limit is trimmed (Sudowoodo Roadblock: "they discard Benched Pokémon until they
 * have 4"; Sky Field / Area Zero Underdepths leaving play or Eternal Zone switching off: down to 5).
 * The over-limit player picks which go, after any other pending choice. The Stadium's owner goes
 * first ("The player who played this card discards first"), whether it arrived or just left play.
 */
export function settleBenchLimits(draft) {
  if (draft.pendingChoice) return;
  const first = draft.__benchTrimFirst || draft.stadium?.playedBy || draft.stadium?.ownerId || null;
  const ids = Object.keys(draft.players || {}).sort((a, b) => (b === first) - (a === first));
  for (const playerId of ids) {
    const overflow = benchOverflow(draft, playerId);
    if (!overflow) continue;
    const { zoneId, roots, excess } = overflow;
    draft.pendingChoice = createPendingChoice({
      player: playerId,
      source: 'Bench limit',
      prompt: `Your Bench holds too many Pokémon: discard ${excess} Benched Pokémon`,
      options: roots,
      min: excess,
      max: excess,
      stateVersion: draft.stateVersion || 0,
      resumeToken: { effectType: BENCH_LIMIT_EFFECT, initiatorPlayerId: playerId, count: excess, ...(zoneId === 'bench' ? {} : { zoneId }) },
    });
    return;
  }
  delete draft.__benchTrimFirst;
}

// The zone of `playerId` holding more Pokémon than its limit, or null. Under the role frame the
// Bench row is `zones.active` and keeps the Bench limit (design 094 R14); the reserve holds one.
function benchOverflow(draft, playerId) {
  const zones = draft.players[playerId]?.zones || {};
  const ctx = sideContextFor(draft, playerId);
  const limits = [['bench', benchLimitOfSide(ctx)]];
  if (ctx.zoneFramed) limits.push(['active', activeLimitOfSide(ctx)]);
  for (const [zoneId, limit] of limits) {
    const roots = (zones[zoneId] || []).filter(isRoot);
    if (roots.length > limit) return { zoneId, roots, excess: roots.length - limit };
  }
  return null;
}

/**
 * Discards the chosen Benched Pokémon and everything attached to them. `zoneId` is the zone the
 * trim was asked for: the Bench, or the Bench row under the role frame (`active`).
 */
export function resolveBenchLimitTrim(draft, { playerId, selection, count, zoneId = 'bench', events }) {
  const player = draft.players?.[playerId];
  if (!player) return;
  const bench = player.zones[zoneId] || [];
  for (const id of [...new Set(selection || [])].slice(0, count)) {
    const root = bench.find((c) => c.instanceId === id && isRoot(c));
    if (!root) continue;
    const stack = [root, ...bench.filter((c) => c.attachedTo === id)];
    for (const card of stack) {
      bench.splice(bench.indexOf(card), 1);
      card.attachedTo = null;
      discardCardToPlayerZone(player, card);
    }
    root.damage = 0;
    clearConditions(root);
    events.push({ type: 'cardsDiscarded', playerId, reason: 'bench-limit', cards: stack.map((c) => ({ instanceId: c.instanceId, name: c.name })) });
  }
}

export const KO_TOOL_COUNTERS_EFFECT = 'koToolCounters';

/**
 * Runs the queued on-Knock-Out counter placements (Spell Tag: "put 4 damage counters on your
 * opponent's Pokémon in any way you like") once no other choice is pending: one counter per
 * pick, so the owner splits them freely across the opponent's Pokémon in play.
 */
export function settleKoToolCounters(draft, { events } = {}) {
  if (isGameConcluded(draft)) {
    delete draft.__koToolCounters;
    return;
  }
  if (draft.pendingChoice) return;
  const queue = [...(draft.__koToolCounters || [])];
  const activePlacements = [];
  while (queue.length > 0) {
    const entry = queue[0];
    // Aftermath names the Active Pokémon, so nothing is chosen: place it after the queue is saved.
    if (entry.activeOnly) {
      activePlacements.push(queue.shift());
      continue;
    }
    const target = draft.players?.[entry.targetPlayerId];
    const options = rootsIn([...(target?.zones?.active || []), ...(target?.zones?.bench || [])]);
    if (!draft.players?.[entry.playerId] || options.length === 0 || !(entry.remaining > 0)) {
      queue.shift();
      continue;
    }
    draft.pendingChoice = createPendingChoice({
      player: entry.playerId,
      source: entry.source,
      prompt: entry.perPick
        ? `${entry.source}: put ${entry.perPick} damage counters on 1 of your opponent's Pokémon`
        : `${entry.source}: put a damage counter on 1 of your opponent's Pokémon (${entry.remaining} left)`,
      options,
      min: 1,
      max: 1,
      stateVersion: draft.stateVersion || 0,
      resumeToken: {
        effectType: KO_TOOL_COUNTERS_EFFECT,
        initiatorPlayerId: entry.playerId,
        targetPlayerId: entry.targetPlayerId,
      },
    });
    break;
  }
  if (queue.length > 0) draft.__koToolCounters = queue;
  else delete draft.__koToolCounters;
  for (const entry of activePlacements) placeCountersOnActive(draft, entry, events || []);
}

/** Aftermath: the counters go on the target's Active Pokémon; lethal counters Knock it Out here. */
function placeCountersOnActive(draft, entry, events) {
  const target = draft.players?.[entry.targetPlayerId];
  const active = activeOf(target);
  if (!active || !(entry.remaining > 0)) return;
  active.damage = (active.damage || 0) + entry.remaining * 10;
  const koHp = cardEffectiveHp(draft, active, entry.targetPlayerId);
  if (!(koHp > 0 && active.damage >= koHp)) return;
  handleKnockout(draft, { victimPlayerId: entry.targetPlayerId, attackerPlayerId: entry.playerId, victim: active, events });
}

/** Places one queued counter on the picked Pokémon; the Knock Out sweep reads the event. */
export function resolveKoToolCounter(draft, { playerId, targetPlayerId, selection, events }) {
  const queue = draft.__koToolCounters || [];
  const entry = queue[0];
  if (!entry) return;
  const ref = findCard(draft, (selection || [])[0]);
  if (ref && ref.playerId === targetPlayerId && (ref.zoneId === 'active' || ref.zoneId === 'bench') && isRoot(ref.card)) {
    const placed = Math.min(entry.perPick || 1, entry.remaining);
    ref.card.damage = (ref.card.damage || 0) + placed * 10;
    events.push({
      type: 'damageCountersPlaced',
      instanceId: ref.card.instanceId,
      victimPlayerId: targetPlayerId,
      attackerPlayerId: playerId,
      damage: ref.card.damage,
      source: entry.source,
    });
    entry.remaining -= placed;
  }
  if (!(entry.remaining > 0)) queue.shift();
  if (queue.length > 0) draft.__koToolCounters = queue;
  else delete draft.__koToolCounters;
}

/** Discards the chosen cards from the chooser's hand (the Amoonguss Disarming Spore choice). */
export function resolveKoHandDiscard(draft, { playerId, selection, events }) {
  const player = draft.players?.[playerId];
  if (!player) return;
  for (const instanceId of selection || []) {
    const hand = player.zones.hand || [];
    const index = hand.findIndex((c) => c.instanceId === instanceId);
    if (index < 0) continue;
    const [card] = hand.splice(index, 1);
    discardCardToPlayerZone(player, card);
    events.push({ type: 'cardMoved', instanceId: card.instanceId, from: 'hand', to: 'discard', playerId });
  }
}
