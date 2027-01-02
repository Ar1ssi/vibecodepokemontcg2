/**
 * @file The attachCard command (Energy/Tool attach and Evolution) with its Energy attach-plan
 * record and the Energy-attach and opponent-evolve triggers. Split out of reduce.mjs (design 073 B,
 * I250); reduce.mjs stays the public entry.
 */

import { findCard, attachmentHostId } from '../state.mjs';
import { isEnergy, isPokemon, isBasicPokemon } from '../cards.mjs';
import { isPokemonToolCard } from '../rules/tool-combat.mjs';
import {
  stadiumOnAttachTriggers, stadiumOnEvolveTriggers, stadiumEvolveSearchEnergy,
} from '../rules/stadium-triggers.mjs';
import { applyStadiumTriggerEffect } from '../effects/stadium-trigger-apply.mjs';
import {
  inPlayEntries, parseOnOpponentEvolveAbilities, parseOnEnergyAttachAbilities,
  parseAlphaGrowthAttach, parseAttachBenchSearch, parseAttachSelfCounters, parseAttachSelfDraw,
} from '../rules/ability-triggers.mjs';
import { createPendingChoice, attachToRoot } from '../effects/executor.mjs';
import { drawCards } from '../effects/trainer-steps.mjs';
import { isSpecialEnergyCard } from '../rules/special-energy-parse.mjs';
import { runSpecialEnergyTriggers } from '../effects/special-energy.mjs';
import { applyAutomaticEvolveAbility } from '../effects/ability.mjs';
import { isStadiumEnergyAttachHeal } from '../rules/stadium-effects.mjs';
import {
  abilityEnergyAttachCounters, healBlockedByAbility, abilityAttachMakesSelfAsleep, abilityDoubleHandAttach,
  abilityEnergyEvolution, abilityEvolveEnergySearch, abilityToolAttachCondition, benchLimitOfSide, stadiumFor,
} from '../rules/ability-combat.mjs';
import { evolvesOnto } from '../rules/evolution.mjs';
import { cardPrintedText } from '../rules/trainer-card-text.mjs';
import { isBasicEnergy } from '../rules/card-classify.mjs';
import { activeOf, cardItself, isAttached, rootsIn, topPokemonCard, watchStacks } from '../pokemon-in-play.mjs';
import { resetOnEvolve } from '../rules/evolved-pokemon.mjs';
import { stadiumBenchDamageApplies } from '../rules/stadium-effects.mjs';
import { requiresTurnEndOnEvolve } from '../rules/evolution.mjs';
import { shuffleInPlace } from '../rng.mjs';
import { addConditionInPlay, removeCondition, listConditions } from '../rules/special-conditions.mjs';
import { inPlayView, cardEffectiveHp, isGameConcluded, abilitySideContext, conditionsUpdatedEvent } from './shared.mjs';
import { handleKnockout } from './knockout.mjs';
import { beginTurnEnd } from './turn.mjs';
import { chaosGymBlocks, aceSpecLostByStadium } from './trainer.mjs';
import { validateLegality } from './legality.mjs';
import { useAbilityCommand } from './ability.mjs';
import { isPutIntoPlayAutoTrigger } from '../rules/ability-executors.mjs';

const energyOfType = (card, type) =>
  [card?.energyType, card?.name, ...(Array.isArray(card?.types) ? card.types : [])].some((value) =>
    String(value || '').toLowerCase().includes(type)
  );

/**
 * Blaine gym2-17's attachment plan (trainer-steps energyAttachPlan) as it applies to attaching
 * `energy` from hand to `targetInstanceId`: `{ plan, hostId }` when the Energy is a basic one of
 * the plan's type and the target is the player's Pokémon with the plan's name, else null.
 */
export function energyAttachPlanMatch(state, player, energy, targetInstanceId) {
  const plan = player?.flags?.energyAttachPlan;
  if (!plan || !isBasicEnergy(energy) || !energyOfType(energy, plan.energyType)) return null;
  const hostId = attachmentHostId(state, targetInstanceId);
  const hostRef = findCard(state, hostId);
  if (!hostRef || hostRef.playerId !== player.playerId || !['active', 'bench'].includes(hostRef.zoneId)) return null;
  const name = String(inPlayView(state, hostRef.card)?.name || '').toLowerCase();
  return name.includes(plan.nameTag) ? { plan, hostId } : null;
}

/**
 * "Instead of attaching your free Energy card, you may instead attach 2 Fire Energy cards to 1 of
 * your Pokémon with Blaine in its name": the turn's first attach, when it fits the plan, picks the
 * host; each later fitting attach to that host uses up the plan's remaining count.
 */
function recordEnergyAttachPlan(draft, player, energy, hostId) {
  const match = energyAttachPlanMatch(draft, player, energy, hostId);
  if (!match) return;
  if (!player.flags.energyAttached) {
    match.plan.hostId = match.hostId;
    match.plan.attached = 1;
  } else if (match.plan.hostId === match.hostId) {
    match.plan.attached += 1;
  }
}

/**
 * "Whenever your opponent plays a Pokémon from their hand to evolve 1 of their
 * Pokémon, put N damage counters on that Pokémon" (Team Rocket's Ampharos Darkest
 * Impulse). Fires after the evolve lands, before any turn-end check.
 */
function applyOnOpponentEvolve(draft, { evolvedCard, evolvingPlayerId, events }) {
  const entries = inPlayEntries(draft).filter(
    (entry) => entry.playerId !== evolvingPlayerId
  );
  const ctx = abilitySideContext(draft, evolvingPlayerId);
  const effects = parseOnOpponentEvolveAbilities(entries, ctx);
  if (effects.length === 0) return;
  for (const effect of effects) {
    const damage = effect.count * 10;
    evolvedCard.damage = (evolvedCard.damage || 0) + damage;
    events.push({
      type: 'damageUpdated',
      instanceId: evolvedCard.instanceId,
      damage: evolvedCard.damage,
      dealt: damage,
      reason: 'onOpponentEvolve',
      source: effect.source,
    });
  }
  const hp = cardEffectiveHp(draft, evolvedCard, evolvingPlayerId);
  if (hp > 0 && (evolvedCard.damage || 0) >= hp) {
    handleKnockout(draft, {
      victimPlayerId: evolvingPlayerId,
      attackerPlayerId: Object.keys(draft.players || {}).find(
        (id) => id !== evolvingPlayerId
      ),
      victim: evolvedCard,
      events,
    });
  }
}

export const GROWTH_ATTACH_EFFECT = 'alphaGrowth';
export const STADIUM_EVOLVE_SEARCH_EFFECT = 'stadiumEvolveSearch';

/**
 * Gengar ex Gnawing Curse: an Energy the opponent attaches from hand puts damage counters on the
 * receiving Pokémon (one counter is 10 damage). The Stadium's version is stadium-triggers
 * (Old Cemetery). A Knock Out from the counters resolves in the command tail
 * (resolveDamageCounterKnockouts).
 */
function applyGnawingCurseCounters(draft, { host, energy, playerId, events }) {
  for (const [ownerId, owner] of Object.entries(draft.players || {})) {
    if (ownerId === playerId) continue;
    const ctx = abilitySideContext(draft, ownerId);
    for (const holder of [...(owner.zones?.active || []), ...(owner.zones?.bench || [])]) {
      if (isAttached(holder)) continue;
      const holderView = inPlayView(draft, holder);
      const counters = abilityEnergyAttachCounters(holderView, ctx, energy);
      if (counters <= 0) continue;
      host.damage = (host.damage || 0) + counters * 10;
      events.push({
        type: 'damageUpdated',
        instanceId: host.instanceId,
        damage: host.damage,
        dealt: counters * 10,
        source: holderView?.name || holder.name,
      });
      // Lethal counters become a Knock Out via the reducer's post-command sweep.
      events.push({
        type: 'damageCountersPlaced',
        instanceId: host.instanceId,
        victimPlayerId: playerId,
        attackerPlayerId: null,
        damage: host.damage,
      });
    }
  }
}

/** Puts `counters` damage counters on `target`; a lethal total becomes a Knock Out in the reducer's post-command sweep. */
function placeAttachCounters(draft, { target, targetPlayerId, creditedPlayerId, counters, source, events }) {
  target.damage = (target.damage || 0) + counters * 10;
  events.push({ type: 'damageUpdated', instanceId: target.instanceId, damage: target.damage, dealt: counters * 10, source });
  events.push({
    type: 'damageCountersPlaced',
    instanceId: target.instanceId,
    victimPlayerId: targetPlayerId,
    attackerPlayerId: creditedPlayerId,
    damage: target.damage,
  });
}

/**
 * Damage counters an Energy attachment earns, read off the `cardAttached` events of the command so a
 * hand attach, an Ability, a Trainer and an attack all count:
 *  - Tapu Lele GX Psychic Charge (`parseAttachSelfCounters`): the Energy went to the holder, so the
 *    opponent's Active takes the counters. Alolan Graveler Rock and Roll (`parseAttachSelfDraw`): it draws.
 *  - Drednaw VMAX G-Max Stonesurge (`attachTraps`, effects/attack-steps.mjs atkOppAttachTrap): the
 *    trapped player attached an Energy, so the Pokémon it went to takes the counters.
 *  - Heatran VMAX Max Flare (a `status` trap): an Energy attached to their Active Pokémon leaves it with that condition.
 */
export function settleAttachCounters(draft, { events }) {
  const turnNumber = draft.turn?.number || 1;
  for (const attach of events.filter((e) => e.type === 'cardAttached')) {
    const energyRef = findCard(draft, attach.instanceId);
    const hostRef = findCard(draft, attachmentHostId(draft, attach.targetInstanceId));
    if (!energyRef || !hostRef || !isEnergy(energyRef.card)) continue;
    if (energyRef.card.attachedTo !== hostRef.card.instanceId) continue;
    const attacherId = attach.playerId;
    for (const trap of draft.players[attacherId]?.attachTraps || []) {
      if (trap.fromTurn > turnNumber || trap.untilTurn < turnNumber) continue;
      // Heatran VMAX Max Flare: an Energy attached to the trapped player's Active Pokémon burns it.
      if (trap.status) {
        if (hostRef.zoneId === 'active' && addConditionInPlay(draft, hostRef.card, trap.status)) {
          events.push(conditionsUpdatedEvent(hostRef.card, trap.status));
        }
        continue;
      }
      // Max Flare's Bench sentence: only Energy attached to a Benched Pokémon leaves counters.
      if (trap.zone && hostRef.zoneId !== trap.zone) continue;
      placeAttachCounters(draft, {
        target: hostRef.card,
        targetPlayerId: hostRef.playerId,
        creditedPlayerId: Object.keys(draft.players || {}).find((id) => id !== attacherId),
        counters: trap.count,
        source: trap.source,
        events,
      });
    }
    if (hostRef.playerId !== attacherId) continue;
    const holder = inPlayView(draft, hostRef.card);
    const side = abilitySideContext(draft, hostRef.playerId);
    const drawn = parseAttachSelfDraw(holder, energyRef.card, side);
    if (drawn) drawCards(draft.players[hostRef.playerId], drawn.count, events);
    const counters = parseAttachSelfCounters(holder, energyRef.card, side);
    if (!counters) continue;
    const opponentId = Object.keys(draft.players || {}).find((id) => id !== hostRef.playerId);
    const target = activeOf(draft.players[opponentId]);
    if (!target) continue;
    placeAttachCounters(draft, {
      target,
      targetPlayerId: opponentId,
      creditedPlayerId: hostRef.playerId,
      counters: counters.counters,
      source: counters.source,
      events,
    });
  }
}

/**
 * The Ability triggers of an Energy attached from the hand (`parseOnEnergyAttachAbilities`):
 * the attacher's heals and recoveries. Every hand attach reaches this — the manual attach and,
 * via settleHandAttachTriggers, every Trainer/Ability/Prize attach from the hand (design 075
 * slice 15, rulings 92, 499, 177). The opponent's punisher is applyGnawingCurseCounters.
 */
function applyAttachAbilityEffects(draft, { host, energy, playerId, events }) {
  const effects = parseOnEnergyAttachAbilities(host, energy, abilitySideContext(draft, playerId));
  for (const { target, recover, heal, draw, source } of effects) {
    if (draw > 0) drawCards(draft.players[playerId], draw, events);
    if (recover) {
      for (const condition of listConditions(target)) {
        if (!removeCondition(target, condition)) continue;
        events.push({ type: 'statusCleared', condition, instanceId: target.instanceId, playerId, source });
      }
    }
    const before = target.damage || 0;
    if (heal > 0 && before > 0 && !healBlockedByAbility(draft, target)) {
      target.damage = Math.max(0, before - heal);
      events.push({
        type: 'damageUpdated',
        instanceId: target.instanceId,
        damage: target.damage,
        healed: before - target.damage,
        source,
      });
    }
  }
}

/** Stadium on-attach triggers (Old Cemetery, Frozen City, …) for an Energy from the hand. */
function applyAttachStadiumEffects(draft, { host, hostPlayerId, events }) {
  const stadium = draft.stadium?.card || draft.stadium;
  for (const effect of stadiumOnAttachTriggers(stadium, { hostTop: inPlayView(draft, host), fromZone: 'hand' })) {
    applyStadiumTriggerEffect(draft, effect, { host, hostPlayerId, events });
  }
}

/**
 * Design 075 slice 15: an Energy attached from the hand by an effect (Welder, a Prize
 * attach, …) triggers what a manual attach does — the Ability and Stadium hooks (rulings
 * 177, 57, 91, 1644). Each `cardAttached` event carries its source zone in `from`; the
 * manual attach runs its own hooks and marks `triggersApplied`. Called at the command tail.
 */
export function settleHandAttachTriggers(draft, events) {
  for (const event of events.filter((e) => e.type === 'cardAttached' && e.from === 'hand' && !e.triggersApplied)) {
    event.triggersApplied = true;
    const energyRef = findCard(draft, event.instanceId);
    if (!energyRef || !isEnergy(energyRef.card) || !isAttached(energyRef.card)) continue;
    const hostRef = findCard(draft, energyRef.card.attachedTo);
    if (!hostRef || !['active', 'bench'].includes(hostRef.zoneId)) continue;
    const scope = { host: hostRef.card, hostPlayerId: hostRef.playerId, events };
    if (hostRef.playerId === event.playerId) {
      applyAttachAbilityEffects(draft, { ...scope, energy: energyRef.card, playerId: event.playerId });
      applyGnawingCurseCounters(draft, { host: hostRef.card, energy: energyRef.card, playerId: event.playerId, events });
    }
    applyAttachStadiumEffects(draft, scope);
  }
}

/** The manual hand attach's Ability hooks: the shared effects, then α Growth. */
function applyEnergyAttachTriggers(draft, { host, hostTop, energy, playerId, events }) {
  applyAttachAbilityEffects(draft, { host, hostPlayerId: playerId, energy, playerId, events });

  const side = abilitySideContext(draft, playerId);
  const top = hostTop || host;
  const player = draft.players[playerId];
  if ((player?.zones?.active || []).includes(host) && abilityAttachMakesSelfAsleep(top, side)) {
    if (addConditionInPlay(draft, host, 'Asleep')) events.push(conditionsUpdatedEvent(host, 'Asleep'));
  }
  if (isBasicEnergy(energy) && abilityEnergyEvolution(top, side) && offerEnergyEvolution(draft, { host, top, energy, playerId })) return;
  if (offerAttachBenchSearch(draft, { top, energy, playerId, side })) return;

  // Ancient Trait α Growth (Primal Kyogre-EX, PRC 149): after the normal hand attach the
  // player may attach up to 2 more Energy cards from hand to this Pokémon. Primarina Harmonics
  // (sm8-67) allows 1 more to any of the player's Pokémon. Only the manual attach command
  // reaches this hook — Trainer/Ability/attack attaches never do — which is exactly the printed
  // "(except with an attack, Ability, or Trainer card)" clause.
  const growth = parseAlphaGrowthAttach(top);
  const harmonics = growth ? null : abilityDoubleHandAttach(side);
  if (!growth && !harmonics) return;
  const handEnergy = (player?.zones?.hand || []).filter((c) => isEnergy(c));
  if (handEnergy.length === 0) return;
  // "You may attach 2 Energy cards" counts the attach that triggered α Growth, so the offer is
  // 1 more (design 075 slice 15, compendium 19).
  if (growth && growth.count < 2) return;
  const count = Math.min(growth ? growth.count - 1 : 1, handEnergy.length);
  const name = harmonics || hostTop?.name || host?.name || 'α Growth';
  draft.pendingChoice = createPendingChoice({
    player: playerId,
    prompt: `${name}: attach up to ${count} Energy card${count > 1 ? 's' : ''} from your hand?`,
    source: name,
    options: handEnergy,
    min: 0,
    max: count,
    cancellable: true,
    stateVersion: draft.stateVersion,
    resumeToken: {
      effectType: GROWTH_ATTACH_EFFECT,
      initiatorPlayerId: playerId,
      hostInstanceId: host.instanceId,
    },
  });
}

export const ATTACH_BENCH_SEARCH_EFFECT = 'attachBenchSearch';

/**
 * Goomy Water Down: after the matching Energy attach, the player may search their deck for the
 * named Basic Pokémon and put it onto their Bench. Nothing is offered with no copy in the deck
 * or a full Bench (the "may" has nothing to do).
 */
function offerAttachBenchSearch(draft, { top, energy, playerId, side }) {
  const offer = parseAttachBenchSearch(top, energy, side);
  if (!offer) return false;
  const player = draft.players[playerId];
  if (rootsIn(player.zones.bench).length >= benchLimitOfSide(side)) return false;
  const wanted = offer.name.toLowerCase();
  const options = (player.zones.deck || []).filter(
    (c) => isPokemon(c) && isBasicPokemon(c) && String(c.name || '').toLowerCase() === wanted
  );
  if (options.length === 0) return false;
  draft.pendingChoice = createPendingChoice({
    player: playerId,
    prompt: `${offer.source}: search your deck for ${offer.name} and put it onto your Bench?`,
    source: offer.source,
    options,
    min: 0,
    max: 1,
    cancellable: true,
    stateVersion: draft.stateVersion,
    resumeToken: { effectType: ATTACH_BENCH_SEARCH_EFFECT, initiatorPlayerId: playerId },
  });
  return true;
}

/** Resumes Water Down: the picked Pokémon goes onto the Bench, then the deck is shuffled. */
export function resumeAttachBenchSearch(draft, { selection, resumeToken, activeRng: rng, events }) {
  draft.pendingChoice = null;
  const token = resumeToken || {};
  const player = draft.players[token.initiatorPlayerId];
  if (!player) return;
  const deck = player.zones.deck || [];
  const picked = deck.find((c) => (selection || []).includes(c.instanceId) && isPokemon(c));
  if (picked && rootsIn(player.zones.bench).length < benchLimitOfSide(abilitySideContext(draft, token.initiatorPlayerId))) {
    deck.splice(deck.indexOf(picked), 1);
    picked.enteredPlayTurn = draft.turn?.number ?? null;
    player.zones.bench.push(picked);
    events.push({ type: 'cardMoved', instanceId: picked.instanceId, from: 'deck', to: 'bench', playerId: player.playerId });
  }
  if (rng) shuffleInPlace(rng, deck);
  events.push({ type: 'deckShuffled', playerId: token.initiatorPlayerId });
}

export const ENERGY_EVOLUTION_EFFECT = 'energyEvolution';

/** The deck cards that evolve from `top` and share `energy`'s type (Eevee Energy Evolution). */
function energyEvolutionOptions(player, top, energy) {
  const type = String(energy?.energyType || '').toLowerCase();
  if (!type) return [];
  return (player?.zones?.deck || []).filter(
    (c) =>
      isPokemon(c) &&
      evolvesOnto(c, top) &&
      (c.types || []).some((t) => String(t).toLowerCase() === type)
  );
}

function offerEnergyEvolution(draft, { host, top, energy, playerId }) {
  const options = energyEvolutionOptions(draft.players[playerId], top, energy);
  if (options.length === 0) return false;
  draft.pendingChoice = createPendingChoice({
    player: playerId,
    prompt: `${top.name}: search your deck for a card that evolves from it to put onto it?`,
    source: top.name,
    options,
    min: 0,
    max: 1,
    cancellable: true,
    stateVersion: draft.stateVersion,
    resumeToken: { effectType: ENERGY_EVOLUTION_EFFECT, initiatorPlayerId: playerId, hostInstanceId: host.instanceId },
  });
  return true;
}

/** Resumes Energy Evolution: the picked card evolves the host (it counts as evolving), then the deck is shuffled. */
export function resumeEnergyEvolution(draft, { selection, resumeToken, activeRng: rng, events }) {
  draft.pendingChoice = null;
  const token = resumeToken || {};
  const player = draft.players[token.initiatorPlayerId];
  const host = token.hostInstanceId != null ? findCard(draft, token.hostInstanceId)?.card : null;
  if (!player || !host) return;
  const deck = player.zones.deck || [];
  const picked = deck.find((c) => (selection || []).includes(c.instanceId) && isPokemon(c));
  let endsTurn = false;
  if (picked) {
    endsTurn = requiresTurnEndOnEvolve(
      picked,
      { attachedCards: [...(player.zones.active || []), ...(player.zones.bench || [])].filter((c) => c.attachedTo === host.instanceId) },
      stadiumFor(draft, token.initiatorPlayerId)
    );
    attachToRoot(player, picked, host, events);
    watchStacks(draft);
    const turn = draft.turn?.number;
    picked.enteredPlayTurn = turn;
    host.lastEvolvedTurn = turn;
    resetOnEvolve(host, { stadium: draft.stadium?.card || draft.stadium });
    player.flags = { ...(player.flags || {}), evolved: { ...(player.flags?.evolved || {}), [host.instanceId]: true } };
    events.push({ type: 'pokemonEvolved', playerId: token.initiatorPlayerId, instanceId: picked.instanceId, targetInstanceId: host.instanceId });
  }
  if (rng) shuffleInPlace(rng, deck);
  events.push({ type: 'deckShuffled', playerId: token.initiatorPlayerId });
  // A Mega Evolution found this way ends the turn like any other (after the shuffle).
  if (endsTurn && draft.turn?.player === token.initiatorPlayerId) {
    endTurnAfterMegaEvolve(draft, { playerId: token.initiatorPlayerId, instanceId: picked.instanceId, activeRng: rng, events });
  }
}

/** Resumes the α Growth offer: attach the chosen hand Energy cards to the host. */
export function resumeGrowthAttach(draft, { selection, resumeToken, events }) {
  draft.pendingChoice = null;
  const token = resumeToken || {};
  const player = draft.players[token.initiatorPlayerId];
  const host = token.hostInstanceId != null ? findCard(draft, token.hostInstanceId)?.card : null;
  if (!player || !host) return;
  const wanted = new Set(selection || []);
  const chosen = (player.zones.hand || []).filter(
    (c) => wanted.has(c.instanceId) && isEnergy(c)
  );
  for (const card of chosen) attachToRoot(player, card, host, events);
}

/**
 * "When this Pokémon is put into play, you may …" on an Evolution (Primal Kyogre ex Primordial Sea, customhb-1342):
 * evolving into it runs the Ability through the Ability button's gate and executor. `endsTurn` is the evolve's own
 * turn end (Primal Reversion, Mega): it waits for the Ability, so the Ability is not locked out by the turn change.
 * @returns {boolean} true when the Ability ran (and settles the turn end itself when `endsTurn`)
 */
function runPutIntoPlayOnEvolve(draft, { instanceId, playerId, endsTurn, activeRng, events }) {
  if (!draft.rulesEnabled || draft.pendingChoice) return false;
  const ref = findCard(draft, instanceId);
  if (!ref || !isPutIntoPlayAutoTrigger(ref.card)) return false;
  const payload = { instanceId, abilityIndex: 0 };
  if (!validateLegality(draft, { type: 'useAbility', payload, playerId }).allowed) return false;
  useAbilityCommand({ draft, payload, playerId, activeRng, events, endsTurn });
  return true;
}

/** Gen 6 Mega Evolution / Primal Reversion: ends the evolving player's turn with a full checkup. */
function endTurnAfterMegaEvolve(draft, { playerId, instanceId, activeRng, events }) {
  const oppId = Object.keys(draft.players || {}).find((id) => id !== playerId);
  events.push({ type: 'turnEndedByMegaEvolve', playerId, instanceId });
  // Ending the turn runs the full between-turns sequence, as every other turn-ending path does.
  // Skipping Pokémon Checkup left Poison/Burn damage, status recovery and end-of-turn effects unapplied.
  if (isGameConcluded(draft)) return;
  beginTurnEnd(draft, { endingPlayerId: playerId, nextPlayerId: oppId, rng: activeRng, events });
}

/**
 * Forest of Vitality: the evolving player may search their deck for a matching Basic Energy and
 * attach it to the Pokémon that evolved. Shuffles only when a search happened. A Mega Evolution's
 * turn end waits for the answer (`endTurnInstanceId` in the token).
 */
function offerStadiumEvolveSearch(draft, { stadium, hostRef, playerId, evolvingInstanceId, endTurnInstanceId, events }) {
  // "If a player evolves a {G} Pokémon": the type is the Pokémon's before it evolved, so a {G}
  // Basic evolving into a non-{G} Evolution still gets the offer.
  const zone = draft.players[hostRef.playerId]?.zones?.[hostRef.zoneId] || [];
  const evolvedFrom = cardItself(topPokemonCard(zone.filter((c) => c.instanceId !== evolvingInstanceId), hostRef.card));
  const energyType = stadiumEvolveSearchEnergy(stadium, { evolvedFrom });
  if (!energyType) return false;
  const options = (draft.players[hostRef.playerId]?.zones?.deck || []).filter(
    (c) => isBasicEnergy(c) && energyOfType(c, energyType)
  );
  if (options.length === 0) return false;
  const name = stadium?.name || 'Stadium';
  draft.pendingChoice = createPendingChoice({
    player: hostRef.playerId,
    prompt: `${name}: search your deck for a Basic ${energyType[0].toUpperCase()}${energyType.slice(1)} Energy card to attach to ${inPlayView(draft, hostRef.card)?.name || 'that Pokémon'}?`,
    source: name,
    options,
    min: 0,
    max: 1,
    cancellable: true,
    stateVersion: draft.stateVersion,
    resumeToken: {
      effectType: STADIUM_EVOLVE_SEARCH_EFFECT,
      initiatorPlayerId: hostRef.playerId,
      hostInstanceId: hostRef.card.instanceId,
      energyType,
      evolvingInstanceId,
      endTurnInstanceId: endTurnInstanceId ?? null,
    },
  });
  return true;
}

/**
 * Mega Charizard X ex Draconic Evolution: the evolving player may search their deck for any Energy
 * card and attach it to the Pokémon that evolved. Resumes through the Forest of Vitality choice.
 */
function offerAbilityEvolveSearch(draft, { hostRef, evolvingInstanceId, endTurnInstanceId, events }) {
  const zone = draft.players[hostRef.playerId]?.zones?.[hostRef.zoneId] || [];
  const evolvedFrom = cardItself(topPokemonCard(zone.filter((c) => c.instanceId !== evolvingInstanceId), hostRef.card));
  const evolvedInto = findCard(draft, evolvingInstanceId)?.card;
  if (!abilityEvolveEnergySearch(abilitySideContext(draft, hostRef.playerId), { evolvedFrom, evolvedInto })) return false;
  const options = (draft.players[hostRef.playerId]?.zones?.deck || []).filter(isEnergy);
  if (options.length === 0) return false;
  draft.pendingChoice = createPendingChoice({
    player: hostRef.playerId,
    prompt: `Draconic Evolution: search your deck for an Energy card to attach to ${inPlayView(draft, hostRef.card)?.name || 'that Pokémon'}?`,
    source: 'Draconic Evolution',
    options,
    min: 0,
    max: 1,
    cancellable: true,
    stateVersion: draft.stateVersion,
    resumeToken: {
      effectType: STADIUM_EVOLVE_SEARCH_EFFECT,
      initiatorPlayerId: hostRef.playerId,
      hostInstanceId: hostRef.card.instanceId,
      anyEnergy: true,
      evolvingInstanceId,
      endTurnInstanceId: endTurnInstanceId ?? null,
    },
  });
  return true;
}

const PLAYED_FROM_HAND = /from (?:their|his or her|your) hand to evolve/;

/**
 * Settles evolves a Trainer or attack effect queued (effects/stadium-evolve-queue.mjs). `phase:
 * 'triggers'` runs the Stadium's on-evolve effects (Po Town, Galactic HQ) before Knock Outs are
 * checked; `phase: 'offers'` opens Forest of Vitality's search once no other choice is open, one
 * at a time: resolving it runs this again for the next.
 */
export function settleQueuedStadiumEvolves(draft, { phase, events }) {
  const queue = draft.queuedStadiumEvolves;
  if (!Array.isArray(queue) || queue.length === 0) {
    delete draft.queuedStadiumEvolves;
    return;
  }
  if (phase === 'triggers') {
    for (const entry of queue.filter((e) => !e.triggered)) {
      entry.triggered = true;
      const hostRef = findCard(draft, entry.hostInstanceId);
      const evolved = findCard(draft, entry.evolvingInstanceId)?.card;
      if (!hostRef?.card || !evolved) continue;
      const stadium = stadiumFor(draft, entry.playerId);
      // Po Town and the like trigger when a player "plays a Pokémon from their hand to evolve".
      if (!entry.fromHand && PLAYED_FROM_HAND.test(cardPrintedText(stadium?.card || stadium).toLowerCase())) continue;
      for (const effect of stadiumOnEvolveTriggers(stadium?.card || stadium, {
        evolvedCard: evolved,
        hostTop: inPlayView(draft, hostRef.card),
      })) {
        applyStadiumTriggerEffect(draft, effect, { host: hostRef.card, hostPlayerId: hostRef.playerId, events });
      }
    }
    return;
  }
  while (!draft.pendingChoice && queue.length > 0) {
    const entry = queue.shift();
    const hostRef = findCard(draft, entry.hostInstanceId);
    // The Pokémon must still be in play, still carrying the card that evolved it.
    const stillEvolved = findCard(draft, entry.evolvingInstanceId)?.card?.attachedTo === entry.hostInstanceId;
    if (!hostRef?.card || !['active', 'bench'].includes(hostRef.zoneId) || !stillEvolved) continue;
    const stadium = stadiumFor(draft, entry.playerId);
    offerStadiumEvolveSearch(draft, {
      stadium: stadium?.card || stadium,
      hostRef,
      playerId: entry.playerId,
      evolvingInstanceId: entry.evolvingInstanceId,
      endTurnInstanceId: null,
      events,
    }) ||
      offerAbilityEvolveSearch(draft, { hostRef, evolvingInstanceId: entry.evolvingInstanceId, endTurnInstanceId: null, events });
  }
  if (queue.length === 0) delete draft.queuedStadiumEvolves;
}

/** Resumes the Forest of Vitality offer: attach the chosen Energy, shuffle, then end a Mega Evolution's turn. */
export function resumeStadiumEvolveSearch(draft, { selection, resumeToken, activeRng: rng, events }) {
  draft.pendingChoice = null;
  const token = resumeToken || {};
  const player = draft.players[token.initiatorPlayerId];
  const host = token.hostInstanceId != null ? findCard(draft, token.hostInstanceId)?.card : null;
  if (player && host) {
    const deck = player.zones.deck || [];
    const picked = deck.find(
      (c) =>
        (selection || []).includes(c.instanceId) &&
        (token.anyEnergy ? isEnergy(c) : isBasicEnergy(c) && energyOfType(c, token.energyType))
    );
    if (picked) {
      attachToRoot(player, picked, host, events);
      if (rng) shuffleInPlace(rng, deck);
      events.push({ type: 'deckShuffled', playerId: token.initiatorPlayerId });
    }
  }
  // The Stadium's search is done; a Draconic Evolution holder may offer its own before the Mega turn ends.
  const hostRef = !token.anyEnergy && host ? findCard(draft, host.instanceId) : null;
  if (
    hostRef &&
    ['active', 'bench'].includes(hostRef.zoneId) &&
    offerAbilityEvolveSearch(draft, {
      hostRef,
      evolvingInstanceId: token.evolvingInstanceId,
      endTurnInstanceId: token.endTurnInstanceId,
      events,
    })
  ) {
    return;
  }
  if (token.endTurnInstanceId != null) {
    endTurnAfterMegaEvolve(draft, {
      playerId: token.initiatorPlayerId,
      instanceId: token.endTurnInstanceId,
      activeRng: rng,
      events,
    });
  }
}

/**
 * Risky Ruins (design 075 slice 12): "Whenever any player puts a Basic non-{D} Pokémon
 * onto their Bench during their turn, place 2 damage counters on that Pokémon." Every
 * bench-play path calls this once the card is on the Bench.
 */
export function applyBenchPlayStadium(draft, { card, playerId, events }) {
  if (!card || !isPokemon(card) || isAttached(card)) return;
  const stadium = draft.stadium?.card || draft.stadium;
  const amount = stadiumBenchDamageApplies(card, stadium);
  if (!amount) return;
  card.damage = (card.damage || 0) + amount * 10;
  events.push({ type: 'damageCountersPlaced', instanceId: card.instanceId, count: amount, playerId, reason: 'stadium-bench-play' });
  events.push({ type: 'damageUpdated', instanceId: card.instanceId, damage: card.damage });
  const victimPlayerId = playerId;
  events.push({ type: 'damageCountersPlaced', instanceId: card.instanceId, victimPlayerId, attackerPlayerId: playerId, damage: card.damage });
}

export function attachCardCommand({ draft, payload, playerId, activeRng, events }) {
  const cardRef = findCard(draft, payload.instanceId);
  const targetRef = findCard(draft, payload.targetInstanceId);
  // Attachment and evolve both land on the stack ROOT (D40): the client addresses the
  // card the player sees, which for a stacked Pokémon is the top Evolution, while every
  // `attachedTo === <root>` lookup and `topPokemonCard` read the Basic. Evolution
  // turn metadata and Special Conditions are per-Pokémon, and conditions live on the
  // root, so they follow the host too. Events keep the payload id the client sent.
  const hostRef =
    findCard(draft, attachmentHostId(draft, payload.targetInstanceId)) ||
    targetRef;

  if (
    cardRef &&
    targetRef &&
    cardRef.playerId === playerId &&
    cardRef.zoneId === 'hand' &&
    (isPokemonToolCard(cardRef.card) || isEnergy(cardRef.card)) &&
    aceSpecLostByStadium(draft, { card: cardRef.card, playerId, events })
  ) {
    return;
  }
  if (
    cardRef &&
    targetRef &&
    cardRef.playerId === playerId &&
    cardRef.zoneId === 'hand' &&
    isPokemonToolCard(cardRef.card) &&
    chaosGymBlocks(draft, { card: cardRef.card, playerId, activeRng, events })
  ) {
    return;
  }
  if (cardRef && targetRef) {
    // Splice card out of its origin zone
    const srcZone = draft.players[playerId].zones[cardRef.zoneId];
    const idx = srcZone.findIndex(
      (c) => c.instanceId === payload.instanceId
    );
    if (idx >= 0) {
      srcZone.splice(idx, 1);
    }

    // A Shedinja once attached as a Tool (asTool) that came back to the hand evolves as itself.
    delete cardRef.card.asTool;
    // Set attachment pointer
    cardRef.card.attachedTo = hostRef.card.instanceId;

    // Add to the HOST's zone, not the actor's: a Team Flare Hyper Gear is
    // played by you but attaches to the opponent's Pokémon-EX (App. 24).
    const destZone = draft.players[hostRef.playerId].zones[hostRef.zoneId];
    destZone.push(cardRef.card);

    // Update turn energy attachment flag if energy
    if (isEnergy(cardRef.card)) {
      if (!draft.players[playerId].flags) {
        draft.players[playerId].flags = {};
      }
      if (cardRef.zoneId === 'hand') {
        recordEnergyAttachPlan(draft, draft.players[playerId], cardRef.card, hostRef.card.instanceId);
      }
      draft.players[playerId].flags.energyAttached = true;
      // "If you attach a {F} Energy card from your hand to this Pokémon during this turn"
      // (Flygon Sand Sonic): the turn-scoped record the attack condition reads.
      if (cardRef.zoneId === 'hand') {
        draft.players[playerId].flags.handEnergyAttachedThisTurn = [
          ...(draft.players[playerId].flags.handEnergyAttachedThisTurn || []),
          { hostId: hostRef.card.instanceId, energyId: cardRef.card.instanceId },
        ];
      }

      // Pokémon Park: attaching an Energy from hand to a Benched Pokémon
      // removes 1 damage counter (once per player per turn).
      const parkStadium = draft.stadium?.card || draft.stadium;
      const attachedToBench =
        hostRef.zoneId === 'bench' ||
        (draft.players[hostRef.playerId]?.zones?.bench || []).includes(
          hostRef.card
        );
      if (
        cardRef.zoneId === 'hand' &&
        attachedToBench &&
        isStadiumEnergyAttachHeal(parkStadium) &&
        !draft.players[playerId].flags.pokemonParkHealedThisTurn
      ) {
        draft.players[playerId].flags.pokemonParkHealedThisTurn = true;
        const before = hostRef.card.damage || 0;
        if (before > 0 && !healBlockedByAbility(draft, hostRef.card)) {
          hostRef.card.damage = Math.max(0, before - 10);
          events.push({
            type: 'damageUpdated',
            instanceId: hostRef.card.instanceId,
            damage: hostRef.card.damage,
            healed: before - hostRef.card.damage,
          });
        }
        events.push({
          type: 'stadiumTriggered',
          name: 'Pokémon Park',
          instanceId: parkStadium?.instanceId,
          playerId,
        });
      }

      // Energy-attach Ability triggers (Blissey V, Vaporeon, Magearna, …; design 034 I162).
      if (cardRef.zoneId === 'hand' && hostRef.playerId === playerId) {
        applyEnergyAttachTriggers(draft, {
          host: hostRef.card,
          hostTop: inPlayView(draft, hostRef.card),
          energy: cardRef.card,
          playerId,
          events,
        });
        applyGnawingCurseCounters(draft, { host: hostRef.card, energy: cardRef.card, playerId, events });
      }
    } else if (isPokemon(cardRef.card)) {
      if (!draft.players[playerId].flags) {
        draft.players[playerId].flags = {};
      }
      if (!draft.players[playerId].flags.evolved) {
        draft.players[playerId].flags.evolved = {};
      }
      draft.players[playerId].flags.evolved[payload.targetInstanceId] =
        true;
      cardRef.card.enteredPlayTurn = draft.turn.number;
      hostRef.card.lastEvolvedTurn = draft.turn.number;
      // A host that entered play during this command is guarded from here on (stack-guard.mjs).
      watchStacks(draft);
      // Sea of Nothingness keeps Special Conditions; evolving also ends the attack and
      // retreat locks (design 075 slice 10, compendium 317).
      resetOnEvolve(hostRef.card, { stadium: draft.stadium?.card || draft.stadium });
      events.push({
        type: 'pokemonEvolved',
        playerId,
        instanceId: payload.instanceId,
        targetInstanceId: payload.targetInstanceId,
      });

      // Special-energy on-evolve triggers (e.g. Regenerative Energy heal). The
      // planner gates on the Pokémon as it was before this card (audit SE11b).
      const evolveZone = draft.players[hostRef.playerId]?.zones?.[hostRef.zoneId] || [];
      runSpecialEnergyTriggers(draft, {
        trigger: 'evolve',
        host: hostRef.card,
        // "evolve the Pokémon V this card is attached to": the one card that was on top.
        evolvedFrom: cardItself(
          topPokemonCard(
            evolveZone.filter((c) => c !== cardRef.card),
            hostRef.card
          )
        ),
        hostPlayerId: hostRef.playerId,
        hostZoneId: hostRef.zoneId,
        events,
      });

      // Evolve-played Ability with no "you may" (e.g. a turn damage boost) runs as the evolve lands.
      applyAutomaticEvolveAbility(draft, { evolvedCard: cardRef.card, playerId, events });

      // Stadium on-evolve triggers (Po Town, Galactic HQ, Wyndon, Battle Tower).
      const evolveStadium = draft.stadium?.card || draft.stadium;
      for (const effect of stadiumOnEvolveTriggers(evolveStadium, {
        evolvedCard: cardRef.card,
        hostTop: inPlayView(draft, hostRef.card),
      })) {
        applyStadiumTriggerEffect(draft, effect, {
          host: hostRef.card,
          hostPlayerId: hostRef.playerId,
          events,
        });
      }

      // Forest of Vitality: search-and-attach offer. Set before the Mega turn end so it resolves first.
      const forestOffered =
        offerStadiumEvolveSearch(draft, {
          stadium: evolveStadium,
          hostRef,
          playerId,
          evolvingInstanceId: payload.instanceId,
          endTurnInstanceId: null,
          events,
        }) ||
        offerAbilityEvolveSearch(draft, { hostRef, evolvingInstanceId: payload.instanceId, endTurnInstanceId: null, events });

      // Opponent-evolves ability trigger (design 034 slice 4).
      applyOnOpponentEvolve(draft, {
        evolvedCard: hostRef.card,
        evolvingPlayerId: hostRef.playerId,
        events,
      });

      // Gen 6 Mega Evolution / Primal Reversion: the evolve ends the turn
      // immediately unless the matching Spirit Link is already attached
      // (rulebook 30c 1.4). The reducer is the authority; the client only
      // mirrored this before.
      const attachedCards = destZone.filter(
        (c) => c.attachedTo === hostRef.card.instanceId
      );
      const endsTurnOnEvolve = requiresTurnEndOnEvolve(cardRef.card, { attachedCards }, stadiumFor(draft, playerId));
      // The Evolution's own "When this Pokémon is put into play" Ability runs before the turn can end.
      const putIntoPlayRan = runPutIntoPlayOnEvolve(draft, {
        instanceId: payload.instanceId,
        playerId,
        endsTurn: endsTurnOnEvolve,
        activeRng,
        events,
      });
      if (endsTurnOnEvolve && !putIntoPlayRan) {
        if (forestOffered && draft.pendingChoice?.resumeToken?.effectType === STADIUM_EVOLVE_SEARCH_EFFECT) {
          draft.pendingChoice.resumeToken.endTurnInstanceId = payload.instanceId;
        } else {
          endTurnAfterMegaEvolve(draft, {
            playerId,
            instanceId: payload.instanceId,
            activeRng,
            events,
          });
        }
      }
    }

    // Tapu Lele Charmed Charm (sm8-150): a matching Tool from the hand Confuses the opponent's
    // Active. The "you may" is always to the player's benefit, so it applies without a prompt.
    if (cardRef.zoneId === 'hand' && isPokemonToolCard(cardRef.card) && hostRef.playerId === playerId && draft.turn?.player === playerId) {
      const charm = abilityToolAttachCondition(inPlayView(draft, hostRef.card), abilitySideContext(draft, playerId));
      const opponentActive = charm && String(cardRef.card.name || '').toLowerCase().includes(charm.toolName)
        ? activeOf(Object.values(draft.players).find((p) => p.playerId !== playerId))
        : null;
      if (opponentActive && addConditionInPlay(draft, opponentActive, charm.condition)) {
        events.push(conditionsUpdatedEvent(opponentActive, charm.condition));
      }
    }

    // A Pokémon attach is an evolution and is announced by `pokemonEvolved`;
    // emitting `cardAttached` too would double-narrate it (design 021).
    if (!isPokemon(cardRef.card)) {
      events.push({
        type: 'cardAttached',
        instanceId: payload.instanceId,
        targetInstanceId: payload.targetInstanceId,
        playerId,
        from: cardRef.zoneId,
        // The hand-attach hooks here run inline; settleHandAttachTriggers skips this event.
        triggersApplied: true,
      });
    }

    // Special-energy on-attach triggers (draw/search/heal/damage/switch/
    // devolve/return-basic-energy). A search or switch may suspend the
    // command on a PendingChoice, resumed via resolveChoice.
    if (isEnergy(cardRef.card) && isSpecialEnergyCard(cardRef.card)) {
      runSpecialEnergyTriggers(draft, {
        rng: activeRng,
        trigger: 'attach',
        host: hostRef.card,
        hostTop: inPlayView(draft, hostRef.card),
        hostPlayerId: hostRef.playerId,
        hostZoneId: hostRef.zoneId,
        energy: cardRef.card,
        fromZone: cardRef.zoneId,
        events,
      });
    }

    // Stadium on-attach triggers (Calamitous Snowy Mountain, Frozen City,
    // Old Cemetery, Dawn Stadium, Island Cave) — any Energy from hand.
    if (isEnergy(cardRef.card) && cardRef.zoneId === 'hand') {
      applyAttachStadiumEffects(draft, { host: hostRef.card, hostPlayerId: hostRef.playerId, events });
    }
  }
}
