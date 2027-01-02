/**
 * @file Server-side handlers for the trainer-effect step kinds that executor.mjs's core switch
 * does not cover (I35). Each handler mutates the draft, pushes events, and either finishes
 * (returns null) or asks for a choice (returns ctx.ask(...)). Multi-choice steps keep their
 * progress in `ctx.memo`, which the executor persists in the PendingChoice resume token.
 * Pure and DOM-free: randomness only through ctx.activeRng (Invariant 6).
 */

import { findCard, discardCardToPlayerZone, moveStackBetweenZones, setStadiumController, stadiumControllerOf } from '../state.mjs';
import { shuffleInPlace, flipCoin } from '../rng.mjs';
import { isDrawLocked } from '../rules/draw-lock.mjs';
import { formsAllowEvolution } from '../rules/pokemon-forms.mjs';
import { isAttachedAsTool, isEnergy, isPokemon, isTrainer } from '../cards.mjs';
import { matchesKind, matchesSearch } from '../rules/search-match.mjs';
import { canLeaveDiscardTo } from '../rules/discard-recovery.mjs';
import { isAceSpecCard, isGxCard, isHomebrewExCard, isUltraBeastCard, isRuleBoxPokemon, isVCard, isVmaxCard } from '../rules/card-classify.mjs';
import { isAncientCard, isFutureCard } from '../rules/paradox-tags.mjs';
import { becomeFossilPokemon } from '../rules/fossil.mjs';
import { classifyEnergyEffect } from '../rules/energy-effects.mjs';
import { evolvesOnto, normalizeStage, requiresTurnEndOnEvolve } from '../rules/evolution.mjs';
import {
  addConditionInPlay,
  clearConditions,
  cureConditions,
  copyConditions,
  hasAnyCondition,
} from '../rules/special-conditions.mjs';
import { stadiumBlocksBenchCountersFor } from '../rules/stadium-effects.mjs';

import {
  addAttackMarker,
  clearAttackMarkers,
  healLocked,
  liveAttackMarkers,
  markerFromTurn,
  markerUntilTurn,
} from '../rules/attack-markers.mjs';
import { queueStadiumEvolve } from './stadium-evolve-queue.mjs';
import {
  classifyStadiumEffect,
  evolvedThisTurn,
  stadiumAllowsSameTurnEvolution,
  stadiumAllowsSameTurnMegaEvolution,
  stadiumAllowsSameTurnTeraEvolution,
  stadiumBlocksHealing,
} from '../rules/stadium-effects.mjs';
import { rareCandyOptions, evolvableBasics, stage2EvolvesFromBasic, ownedCards, resetOnEvolve } from '../rules/evolved-pokemon.mjs';
import {
  activeOf,
  activesOf,
  benchRootsOf,
  evolvedView,
  isAttached,
  isRoot,
  rootsOf,
  shownName,
  topCardOf,
  watchStacks,
} from '../pokemon-in-play.mjs';
import {
  hasSpecialEnergyAbilityShield,
  hasSpecialEnergyEffectShield,
  isSpecialEnergyCard,
} from '../rules/special-energy-parse.mjs';
import { discardCurrentStadium } from './trainer.mjs';
import { resolveSpecialEnergyDiscard } from './special-energy.mjs';
import { applyStadiumSwitchTriggers, applyStadiumTriggerEffect } from './stadium-trigger-apply.mjs';
import { stadiumOnSwitchTriggers } from '../rules/stadium-triggers.mjs';
import {
  abilityCounterMoveLock,
  abilityGuardsActiveEnergy,
  abilityEvolutionCardLock,
  abilityPreventsCardEffects,
  abilityPreventsCardEffectsOnPlayer,
  benchLimitFor,
  healBlockedByAbility,
  pokemonBarredFromPlay,
  sideContextFor,
  stadiumEffectsPrevented,
  stadiumFor,
} from '../rules/ability-combat.mjs';
import { TYPE_LETTER, holderSwitchOutLocked } from '../rules/tool-combat.mjs';
import { attachedToolCards, isPokemonToolCard, toolCapacity } from '../rules/ability-executors.mjs';
import {
  attachTargetAllowed,
  energyRemovalGuarded,
  legacyAttachedTrainer,
} from '../rules/legacy-attached-trainer.mjs';
import { isSupporterTrainer, trainerPlayBlockReason } from '../rules/trainer-play-conditions.mjs';
import { parseTurnDamageBonus } from '../rules/turn-damage-bonus.mjs';
import { parseTrainerEffect, trainerEndsTurn } from '../rules/trainer-effects.mjs';
import {
  mayAttachAnyTechnicalMachine,
  parseTmAttachRestriction,
  tmAttachAllowed,
} from '../rules/tool-attacks.mjs';

import { BENCH_LIMIT } from './bench-limit.mjs';
export { BENCH_LIMIT };

// ── card and zone helpers ────────────────────────────────────────────────

function textOf(card, field) {
  const value = card?.[field];
  return (Array.isArray(value) ? value.join(' ') : String(value || '')).toLowerCase();
}

export function isToolCard(card) {
  // A Pokémon attached as a Tool (Shedinja, Unown Q) is removed and counted like any Tool.
  if (isAttachedAsTool(card)) return true;
  const kind = `${textOf(card, 'type')} ${textOf(card, 'trainerType')} ${textOf(card, 'subtypes')}`;
  return kind.includes('tool');
}

export function isStadiumCard(card) {
  const kind = `${textOf(card, 'type')} ${textOf(card, 'trainerType')} ${textOf(card, 'subtypes')}`;
  return kind.includes('stadium');
}

export function isBasicEnergy(card) {
  return isEnergy(card) && classifyEnergyEffect(card) === 'basic';
}

/**
 * Patrat CR: "Damage counters on each Pokémon … can't be moved to other
 * Pokémon." True when the board forbids counter movement, for any handler
 * that moves counters between Pokémon.
 */
export function damageCounterMoveLocked(ctx = {}) {
  return abilityCounterMoveLock({
    sideCards: [
      ...(ctx.player?.zones?.active || []),
      ...(ctx.player?.zones?.bench || []),
    ],
    opponentSideCards: [
      ...(ctx.opponent?.zones?.active || []),
      ...(ctx.opponent?.zones?.bench || []),
    ],
  });
}

export function isSpecialEnergy(card) {
  return isEnergy(card) && !isBasicEnergy(card);
}

export function stageOf(card) {
  return normalizeStage(card?.stage) || 'Basic';
}

/** How many Pokémon `side` may bench now (Sky Field, Eternal Zone, Roadblock…: benchLimitFor). */
function benchLimitIn(ctx, side) {
  return benchLimitFor(ctx.draft, side?.playerId);
}

export function attachedCards(player, rootId) {
  return [...(player?.zones?.active || []), ...(player?.zones?.bench || [])].filter(
    (c) => c.attachedTo === rootId
  );
}

/** The zone array holding an in-play root (active or bench), or null. */
export function zoneOfRoot(player, root) {
  if ((player?.zones?.active || []).includes(root)) return player.zones.active;
  if ((player?.zones?.bench || []).includes(root)) return player.zones.bench;
  return null;
}

/**
 * True when an attached special Energy shields this in-play Pokémon from `kind`
 * effects: 'effect' (Mist/Rocky/Wash/Wonder, attack effects) or 'ability'
 * (Fusion Strike, opponent Abilities). Reads the top of an evolution stack.
 */
export function specialEnergyShielded(player, root, kind = 'effect', stadium = null) {
  const zone = zoneOfRoot(player, root);
  if (!zone || !root) return false;
  const view = evolvedView(zone, root);
  return kind === 'ability'
    ? hasSpecialEnergyAbilityShield(view, zone, stadium)
    : hasSpecialEnergyEffectShield(view, zone, stadium);
}

/**
 * I219: the card effect a step runs as, in the words card-effect shields use — the Item or
 * Supporter the player played from hand, their Pokémon's Ability, or a Stadium — else null
 * (attacks have their own shields; a Tool's effect is not "played from hand").
 */
export function cardEffectSource(effectType, sourceCard) {
  if (effectType === 'ability') return 'Ability';
  if (effectType === 'stadium') return 'Stadium';
  if (effectType !== 'trainer') return null;
  const kind = `${sourceCard?.trainerType || ''} ${sourceCard?.type || ''} ${(sourceCard?.subtypes || []).join(' ')}`.toLowerCase();
  if (kind.includes('supporter')) return 'Supporter';
  if (kind.includes('stadium')) return 'Stadium';
  if (kind.includes('item')) return 'Item';
  return null;
}

/**
 * Origin Forme Dialga ex Temporal Freeze: "Trainer cards and Abilities can't affect either Active
 * Pokémon", for both sides until `effectFreezeUntilTurn`. Position-based, so a promoted Active is covered.
 * Giratina ex Shadow Force (customhb) "This Pokémon can't be affected by Trainer cards or Abilities":
 * a `cardEffectImmunity` marker on that Pokémon, live while it stays Active.
 */
function freezeShields(draft, owner, root, source) {
  if (!owner || !root || !['Item', 'Supporter', 'Stadium', 'Ability'].includes(source)) return false;
  const active = owner.zones?.active || [];
  if (!active.includes(root) || isAttached(root)) return false;
  const turnNumber = draft?.turn?.number || 1;
  if (owner.effectFreezeUntilTurn >= turnNumber) return true;
  return liveAttackMarkers(root, { turnNumber, zoneCards: active }).some((m) => m.kind === 'cardEffectImmunity');
}

/** Whether an Ability on `owner`'s side shields its in-play `root` from `source` (I219). */
export function cardEffectShielded(draft, { owner, root, source }) {
  if (!source || !owner || !root) return false;
  const zone = zoneOfRoot(owner, root);
  if (!zone) return false;
  if (freezeShields(draft, owner, root, source)) return true;
  if (source === 'Stadium' && stadiumEffectsPrevented(draft, owner.playerId)) return true;
  const other = Object.values(draft?.players || {}).find((p) => p && p.playerId !== owner.playerId);
  const sideCtx = { ...sideContextFor(draft, owner.playerId), opponentPrizesLeft: other?.zones?.prizes?.length };
  return abilityPreventsCardEffects(evolvedView(zone, root), source, sideCtx);
}

/**
 * True when the running Item/Supporter/Ability/Stadium effect may not touch `root`, one of the
 * other player's Pokémon: an Ability shield (Unnerve, Ninja Body, Lustrous Body, …) or, against
 * an Ability, Fusion Strike Energy. Target filters call it on every prompt, so it emits nothing.
 */
export function effectShieldBlocks(ctx, side, root) {
  if (!side || !root) return false;
  const source = cardEffectSource(ctx.effectType, ctx.sourceCard);
  if (!source) return false;
  // Card and Ability shields name the opponent's; Lunatone's "any Stadium" includes its own side's.
  // Temporal Freeze guards both Active Pokémon, the attacker's own included.
  if (side === ctx.player && source !== 'Stadium') return freezeShields(ctx.draft, side, root, source);
  if (source === 'Ability' && specialEnergyShielded(side, root, 'ability', ctx.draft.stadium)) return true;
  return cardEffectShielded(ctx.draft, { owner: side, root, source });
}

/**
 * Iron Burden: true when the running Ability, Item, Supporter or Stadium effect would switch out
 * `root`, a side's Active Pokémon, and an attached Tool forbids it. Attacks and retreating are
 * not card effects here, so they never reach this check.
 */
export function switchOutBlocked(ctx, side, root) {
  if (!side || !root) return false;
  // customhb Darkrai GX Dead End GX: "can't be moved from the Active Spot" (attack-markers.mjs).
  if ((side.zones?.active || []).includes(root) && (root.attackMarkers || []).some((m) => m.kind === 'cantSwitchOut')) {
    return true;
  }
  if (!cardEffectSource(ctx.effectType, ctx.sourceCard)) return false;
  return holderSwitchOutLocked(root, side.zones?.active, { stadium: ctx.draft?.stadium });
}

/**
 * True when the running card effect may not touch `side` itself or its hand: the other player
 * has Milotic Dew Guard in play and a Supporter is running (I219).
 */
export function playerShieldBlocks(ctx, side) {
  if (!side || side === ctx.player) return false;
  const source = cardEffectSource(ctx.effectType, ctx.sourceCard);
  return Boolean(source) && abilityPreventsCardEffectsOnPlayer(source, sideContextFor(ctx.draft, side.playerId));
}

// The other player's Pokémon the running effect may target (I219).
function targetableRoots(ctx, side) {
  return rootsOf(side).filter((root) => !effectShieldBlocks(ctx, side, root));
}

function zoneIdOf(player, card) {
  if ((player.zones.active || []).includes(card)) return 'active';
  if ((player.zones.bench || []).includes(card)) return 'bench';
  return null;
}

export function removeFromZones(player, card) {
  for (const zone of Object.values(player?.zones || {})) {
    if (!Array.isArray(zone)) continue;
    const i = zone.indexOf(card);
    if (i >= 0) {
      zone.splice(i, 1);
      return true;
    }
  }
  return false;
}

// An Energy attached in play goes back to its owner's hand.
function returnEnergyToHand(owner, energy, events) {
  removeFromZones(owner, energy);
  energy.attachedTo = null;
  owner.zones.hand.push(energy);
  events.push({ type: 'cardMoved', instanceId: energy.instanceId, from: 'inPlay', to: 'hand', playerId: owner.playerId });
}

function ownerOf(draft, card) {
  const ref = findCard(draft, card.instanceId);
  return ref ? draft.players[ref.playerId] : null;
}

export function discardCard(draft, card, events) {
  const owner = ownerOf(draft, card);
  if (!owner) return;
  // Special-energy on-discard triggers: Recycle Energy returns to hand, while
  // Boomerang/Burning Energy stay attached when discarded by their own attack.
  if (isEnergy(card) && isAttached(card)) {
    const host = findCard(draft, card.attachedTo)?.card;
    const hostRef = host ? findCard(draft, host.instanceId) : null;
    const resolution = resolveSpecialEnergyDiscard(draft, {
      energy: card,
      host,
      hostTop: host ? topCardOf(hostRef?.player, host) : null,
      hostPlayerId: hostRef?.playerId,
      hostZoneId: hostRef?.zoneId,
      events,
    });
    if (resolution === 'reattach') return;
    if (resolution === 'hand') {
      removeFromZones(owner, card);
      card.attachedTo = null;
      owner.zones.hand.push(card);
      events.push({
        type: 'cardMoved',
        instanceId: card.instanceId,
        from: hostRef?.zoneId,
        to: 'hand',
        playerId: owner.playerId,
      });
      return;
    }
  }
  removeFromZones(owner, card);
  card.attachedTo = null;
  discardCardToPlayerZone(owner, card);
  events.push({
    type: 'cardsDiscarded',
    playerId: owner.playerId,
    cards: [{ instanceId: card.instanceId, name: card.name }],
  });
}

export function attachTo(player, card, root, events) {
  // `from` lets the command tail run the hand-attach triggers (design 075 slice 15).
  const from = Object.keys(player?.zones || {}).find(
    (zoneId) => Array.isArray(player.zones[zoneId]) && player.zones[zoneId].includes(card)
  );
  removeFromZones(player, card);
  card.attachedTo = root.instanceId;
  player.zones[zoneIdOf(player, root)].push(card);
  events.push({
    type: 'cardAttached',
    instanceId: card.instanceId,
    targetInstanceId: root.instanceId,
    playerId: player.playerId,
    ...(from ? { from } : {}),
  });
}

export function drawCards(player, count, events) {
  if (isDrawLocked(player)) return;
  const deck = player.zones.deck || [];
  const drawn = deck.splice(0, Math.max(0, Math.min(count, deck.length)));
  player.zones.hand.push(...drawn);
  events.push({
    type: 'cardsDrawn',
    count: drawn.length,
    playerId: player.playerId,
    cards: drawn.map((c) => ({ instanceId: c.instanceId })),
  });
}

export function shuffleDeck(player, ctx) {
  if (ctx.activeRng) shuffleInPlace(ctx.activeRng, player.zones.deck);
  ctx.events.push({ type: 'deckShuffled', playerId: player.playerId });
}

// The chosen hand cards go to the bottom of the deck in the order picked.
function moveChosenToDeckBottom(player, chosen, events, extra = {}) {
  for (const card of chosen) removeFromZones(player, card);
  player.zones.deck.push(...chosen);
  events.push({ type: 'cardsMovedToDeckBottom', count: chosen.length, playerId: player.playerId, ...extra });
}

function handToDeckBottom(player, ctx) {
  const hand = player.zones.hand.splice(0);
  if (hand.length === 0) return 0;
  if (ctx.activeRng) shuffleInPlace(ctx.activeRng, hand);
  player.zones.deck.push(...hand);
  ctx.events.push({ type: 'cardsMovedToDeckBottom', count: hand.length, playerId: player.playerId });
  return hand.length;
}

export function pickById(cards, selection) {
  const ids = new Set(selection || []);
  return cards.filter((c) => ids.has(c.instanceId));
}

export function skip(ctx, reason) {
  ctx.events.push({ type: 'effectStepSkipped', reason, step: ctx.step.type });
  return null;
}

export function sourceName(ctx, fallback) {
  return shownName(ctx.draft, ctx.sourceCard) || fallback;
}

const TARGET_QUALIFIER_WORDS = new Set([
  '1', 'one', 'of', 'your', 'active', 'benched', 'basic', 'evolved', 'stage', '2', 'each', 'all', 'any', 'opponent',
]);

// Owned-name qualifier of a target phrase: "your Marnie's Pokémon" → "marnie",
// "1 of your Benched Team Rocket's Pokémon" → "team rocket", "Steven's Pokémon" → "steven".
export function ownerQualifier(target = '') {
  const m = String(target).toLowerCase().match(/([^{}]*?)['’]s pok/);
  if (!m) return null;
  const words = m[1].split(/\s+/).filter(Boolean);
  while (words.length && TARGET_QUALIFIER_WORDS.has(words[0])) words.shift();
  return words.length ? words.join(' ') : null;
}

// "1 of your Benched {D} Pokémon", "1 of your Stage 2 Pokémon", ... → root filter.
export function rootMatchesTarget(player, root, target = '') {
  const t = String(target).toLowerCase();
  if (t.includes('benched') && zoneIdOf(player, root) !== 'bench') return false;
  if (t.includes('active') && !t.includes('benched') && zoneIdOf(player, root) !== 'active') {
    return false;
  }
  const top = topCardOf(player, root);
  // "your Solgaleo or Lunala": printed names, not a category.
  const names = t.match(/^your ([a-z0-9 .'’-]+? or [a-z0-9 .'’-]+?)$/)?.[1];
  if (names && !/pok[eé]mon/.test(names)) {
    return names.split(' or ').some((n) => String(top?.name || '').toLowerCase().includes(n.trim()));
  }
  const owner = ownerQualifier(t);
  if (owner && !String(top?.name || '').toLowerCase().startsWith(`${owner}'s`)) return false;
  if (t.includes('stage 2') && stageOf(top) !== 'Stage 2') return false;
  if (/\bbasic (?:\{[a-z]\} )?pok[eé]mon\b/.test(t) && stageOf(top) !== 'Basic') return false;
  if (t.includes('evolved') && top === root) return false;
  if (/\bevolution pok[eé]mon\b/.test(t) && !t.includes('mega evolution') && stageOf(top) === 'Basic') return false;
  if (t.includes('mega evolution') && !/^mega .* ex$/i.test(top.name || '')) return false;
  if (/\bultra beast\b/.test(t) && !isUltraBeastCard(top)) return false;
  if (/\bancient pok[eé]mon\b/.test(t) && !isAncientCard(top)) return false;
  if (/\bfuture pok[eé]mon\b/.test(t) && !isFutureCard(top)) return false;
  // customhb Melony: "1 of your Rule Box Pokémon".
  if (/\brule box pok[eé]mon\b/.test(t) && !isRuleBoxPokemon(top)) return false;
  // "1 of your Pokémon V" (Melony) / "Pokémon VMAX" (Rose): isVCard covers V, VMAX, VSTAR, V-UNION;
  // a homebrew Pokémon ex is a Pokémon V here too (isHomebrewExCard).
  if (/\bpok[eé]mon vmax\b/.test(t) && !isVmaxCard(top)) return false;
  if (/\bpok[eé]mon v\b/.test(t) && !isVCard(top) && !isHomebrewExCard(top)) return false;
  // "your {P} Pokémon and {M} Pokémon" (X-Boot): a Pokémon of any listed type.
  const typed = [...t.matchAll(/\{([a-z])\}/g)].map((m) => m[1]).filter((letter) => letter !== 'c');
  // Archeops Primal Turbo (customcheck-017): "your {C} Pokémon" is the Colorless type, not any Pokémon.
  const wantsColorless = /\{c\}\s+pok[eé]mon/.test(t);
  if (typed.length > 0 || wantsColorless) {
    return (
      typed.some((letter) => pokemonHasType(top, letter)) ||
      (wantsColorless && (top.types || []).some((type) => String(type).toLowerCase() === 'colorless'))
    );
  }
  return true;
}

const SYMBOL_TYPES = {
  g: 'grass', r: 'fire', w: 'water', l: 'lightning', p: 'psychic',
  f: 'fighting', d: 'darkness', m: 'metal', n: 'dragon', y: 'fairy',
};

export function pokemonHasType(card, symbol) {
  const wanted = SYMBOL_TYPES[symbol];
  if (!wanted) return false;
  return (card.types || []).some((type) => {
    const t = String(type).toLowerCase();
    return t === wanted || (wanted === 'darkness' && t === 'dark');
  });
}

// ── step handlers ────────────────────────────────────────────────────────

const RULE_BOX_NAME = /(?:\b(?:ex|gx|v|vmax|vstar|v-union)|-ex|-gx)$/i;

// "Is this Energy of type X": the wanted word may sit in the card's energyType, its name
// ("Basic Fire Energy") or its types list, whichever the card source filled in.
function energyKindMatches(card, wanted) {
  const want = String(wanted || '').toLowerCase();
  if (!want) return true;
  return [card.energyType, card.name, ...(Array.isArray(card.types) ? card.types : [])].some((value) =>
    String(value || '').toLowerCase().includes(want)
  );
}

function handEnergyMatches(card, spec = {}) {
  if (!isEnergy(card)) return false;
  if (spec.basic && !isBasicEnergy(card)) return false;
  if (spec.special && !isSpecialEnergy(card)) return false;
  if (spec.name && !String(card.name || '').toLowerCase().includes(spec.name)) return false;
  const types = spec.types || [];
  return types.length === 0 || types.some((type) => energyKindMatches(card, type));
}

// Pokémon a hand-attach ability may target: the printed phrase ("1 of your Benched {R}
// Pokémon", "your Active Larry's Pokémon", "1 of your Latios", "… that doesn't have a Rule Box").
function handAttachTargets(ctx) {
  const { player, step } = ctx;
  const phrase = String(step.handTarget || '');
  if (/^this pok/.test(phrase)) return [sourceRoot(ctx)].filter(Boolean);
  const attackName = phrase.match(/that has the (.+?) attack/)?.[1];
  const bareName = phrase.match(/^(?:1|one) of your ([^{}]+)$/)?.[1];
  return rootsOf(player).filter((root) => {
    if (!rootMatchesTarget(player, root, phrase)) return false;
    const top = topCardOf(player, root);
    const name = String(top?.name || '').toLowerCase();
    if (/doesn't have a rule box/.test(phrase) && RULE_BOX_NAME.test(name)) return false;
    if (attackName && !(top?.attacks || []).some((a) => String(a?.name || '').toLowerCase() === attackName)) {
      return false;
    }
    if (bareName && !/pok[eé]mon/.test(bareName) && !name.includes(bareName.trim())) return false;
    return true;
  });
}

// "Once during your turn, you may attach a Basic {R} Energy card from your hand to 1 of your
// Benched {R} Pokémon" (Quaquaval, Ethan's Ho-Oh ex, Infernape …): pick the Energy, then the
// Pokémon (once per card when the text says "in any way you like").
function attachFromHand(ctx) {
  const { player, step } = ctx;
  // Gardenia's Vigor prints "Draw 2 cards. If you drew any cards in this way,
  // attach …": when the leading draw drew nothing the attach does not resolve.
  // First call only — a resume carries a fresh events array without the draw.
  if (
    step.requiresDraw &&
    !ctx.selection &&
    !ctx.memo?.phase &&
    !(ctx.events || []).some(
      (event) => event.type === 'cardsDrawn' && event.playerId === ctx.playerId && event.count > 0
    )
  ) {
    return skip(ctx, 'draw_failed');
  }
  const energies = () => (player.zones.hand || []).filter((c) => handEnergyMatches(c, step.handEnergy));
  const targets = handAttachTargets(ctx);
  const attachAll = (cards, root) => {
    for (const card of cards) attachTo(player, card, root, ctx.events);
    if (cards.length > 0) ctx.setAttachedRoot?.(root.instanceId);
    // "Put 1 damage counter on that Pokémon" (Energy Rain, I164): only on a real attach.
    if (cards.length > 0 && step.damage > 0) {
      root.damage = (root.damage || 0) + step.damage * 10;
      ctx.events.push({ type: 'damageUpdated', instanceId: root.instanceId, damage: root.damage });
      ctx.events.push({ type: 'damageCountersPlaced', instanceId: root.instanceId, damage: root.damage });
    }
  };
  const askTarget = (energyIds) => {
    const next = energies().find((c) => c.instanceId === energyIds[0]);
    return ctx.ask({
      prompt: `${sourceName(ctx, 'Ability')}: Choose a Pokémon to attach ${step.handAttachEach && next ? next.name : 'the Energy'} to`,
      options: targets,
      min: 1,
      max: 1,
      memo: { phase: 'target', energyIds },
    });
  };

  if (ctx.memo?.phase === 'target') {
    const root = targets.find((c) => c.instanceId === ctx.selection?.[0]);
    if (!root) return skip(ctx, 'target_not_found');
    const pending = ctx.memo.energyIds || [];
    const batch = step.handAttachEach ? pending.slice(0, 1) : pending;
    attachAll(energies().filter((c) => batch.includes(c.instanceId)), root);
    const remaining = step.handAttachEach
      ? pending.slice(1).filter((id) => energies().some((c) => c.instanceId === id))
      : [];
    return remaining.length > 0 ? askTarget(remaining) : null;
  }

  if (ctx.selection) {
    let picked = energies().filter((c) => ctx.selection.includes(c.instanceId));
    // "a Basic {R} Energy card, a Basic {F} Energy card, or 1 of each": at most one per type.
    if ((step.handEnergy?.types || []).length > 1 && !step.handEnergy.anyCombination) {
      picked = step.handEnergy.types
        .map((type) => picked.find((c) => handEnergyMatches(c, { types: [type] })))
        .filter(Boolean);
    }
    if (picked.length === 0) return skip(ctx, 'no_energy_selected');
    if (targets.length === 0) return skip(ctx, 'no_attach_target');
    if (targets.length === 1) {
      attachAll(picked, targets[0]);
      return null;
    }
    return askTarget(picked.map((c) => c.instanceId));
  }

  const candidates = energies();
  if (candidates.length === 0 || targets.length === 0) return skip(ctx, 'no_energy_or_target');
  return ctx.ask({
    prompt: `${sourceName(ctx, 'Ability')}: Choose Energy from your hand to attach`,
    options: candidates,
    min: 1,
    max: Math.min(step.handCount || 1, candidates.length),
    memo: {},
  });
}

function opponentDraw(ctx) {
  if (!ctx.opponent) return skip(ctx, 'no_opponent');
  // Milotic Dew Guard (Marnie: the shielded player keeps their hand and draws nothing).
  if (playerShieldBlocks(ctx, ctx.opponent)) return skip(ctx, 'effect_shield');
  drawCards(ctx.opponent, ctx.step.count || 1, ctx.events);
  return null;
}

function putHandOnBottom(ctx) {
  const { player, step } = ctx;
  const hand = player.zones.hand;
  if (ctx.selection) {
    moveChosenToDeckBottom(player, pickById(hand, ctx.selection), ctx.events, step.cost ? { handCost: true } : {});
    return null;
  }
  const count = Math.min(step.count || 1, hand.length);
  if (count === 0) return skip(ctx, 'empty_hand');
  return ctx.ask({
    prompt: `${sourceName(ctx, 'Trainer')}: Put ${count} card${count > 1 ? 's' : ''} from your hand on the bottom of your deck`,
    options: hand,
    min: count,
    max: count,
  });
}

function putHandOnTop(ctx) {
  const { player, step } = ctx;
  const hand = player.zones.hand;
  if (ctx.selection) {
    const chosen = pickById(hand, ctx.selection);
    for (const card of chosen) removeFromZones(player, card);
    player.zones.deck.unshift(...chosen);
    ctx.events.push({ type: 'cardsMovedToDeckTop', count: chosen.length, playerId: player.playerId, from: 'hand' });
    return null;
  }
  const count = Math.min(step.count || 1, hand.length);
  if (count === 0) return skip(ctx, 'empty_hand');
  return ctx.ask({
    prompt: `${sourceName(ctx, 'Trainer')}: Put ${count} card${count > 1 ? 's' : ''} from your hand on top of your deck`,
    options: hand,
    min: count,
    max: count,
  });
}

function opponentShuffleHandDraw(ctx) {
  const { opponent, step } = ctx;
  if (!opponent) return skip(ctx, 'no_opponent');
  if (playerShieldBlocks(ctx, opponent)) return skip(ctx, 'effect_shield');
  if (step.shuffle) {
    // Red Card / Impostor Professor Oak: the hand is shuffled into the deck, and the
    // opponent draws even when the hand was empty.
    const hand = opponent.zones.hand.splice(0);
    opponent.zones.deck.push(...hand);
    if (hand.length > 0) ctx.events.push({ type: 'cardsShuffledIntoDeck', count: hand.length, playerId: opponent.playerId, from: 'hand' });
    shuffleDeck(opponent, ctx);
    // Reset Stamp (Unified Minds 206): "a card for each of their remaining Prize cards" (I231).
    const count = step.perPrize ? (opponent.zones.prizes || []).length : step.count || 3;
    drawCards(opponent, count, ctx.events);
    return null;
  }
  const moved = handToDeckBottom(opponent, ctx);
  if (moved > 0) drawCards(opponent, step.count || 3, ctx.events);
  return null;
}

function opponentCountShuffleDraw(ctx) {
  const { opponent } = ctx;
  if (!opponent) return skip(ctx, 'no_opponent');
  if (playerShieldBlocks(ctx, opponent)) return skip(ctx, 'effect_shield');
  const moved = handToDeckBottom(opponent, ctx);
  if (moved > 0) drawCards(opponent, moved, ctx.events);
  return null;
}

function countShuffleDrawPlus(ctx) {
  const { player } = ctx;
  const count = player.zones.hand.length;
  player.zones.deck.push(...player.zones.hand.splice(0));
  shuffleDeck(player, ctx);
  drawCards(player, count + 1, ctx.events);
  return null;
}

function millSelf(ctx) {
  const { player, step } = ctx;
  if (ctx.memo?.energyIds) return attachMilledEnergy(ctx, ctx.memo.energyIds);
  const milled = player.zones.deck.splice(0, step.count || 1);
  for (const card of milled) discardCardToPlayerZone(player, card);
  ctx.events.push({
    type: 'cardsDiscarded',
    playerId: player.playerId,
    cards: namedCards(milled),
  });
  if (!step.attachEnergyTo) return null;
  return attachMilledEnergy(ctx, milled.filter(isBasicEnergy).map((c) => c.instanceId));
}

// N's Resolve (Cosmic Eclipse): "If any of those cards are Basic Energy cards, attach them to 1
// of your Benched {N} Pokémon." Every milled Basic Energy goes onto the one chosen Pokémon.
function attachMilledEnergy(ctx, energyIds) {
  const { player, step } = ctx;
  const energies = energyIds
    .map((id) => player.zones.discard.find((c) => c.instanceId === id))
    .filter(Boolean);
  if (energies.length === 0) return null;
  const targets = rootsOf(player).filter((root) => rootMatchesTarget(player, root, step.attachEnergyTo));
  if (targets.length === 0) return skip(ctx, 'no_target');
  const target =
    targets.length === 1 ? targets[0] : targets.find((root) => root.instanceId === ctx.selection?.[0]);
  if (!target) {
    return ctx.ask({
      prompt: `${sourceName(ctx, 'Trainer')}: Choose a Pokémon to attach ${energies.length} Basic Energy to`,
      options: targets,
      min: 1,
      max: 1,
      memo: { energyIds },
    });
  }
  for (const energy of energies) attachTo(player, energy, target, ctx.events);
  return null;
}

function reshufflePrizes(ctx) {
  const { player } = ctx;
  const count = player.zones.prizes.length;
  player.zones.deck.push(...player.zones.prizes.splice(0));
  shuffleDeck(player, ctx);
  player.zones.prizes.push(...player.zones.deck.splice(0, count));
  ctx.events.push({ type: 'prizesReset', playerId: player.playerId, count: player.zones.prizes.length });
  return null;
}

function variableDraw(ctx) {
  const { player, opponent, step } = ctx;
  let count = 0;
  if (step.source === 'ancientInPlay') {
    count = rootsOf(player).filter((root) => isAncientCard(topCardOf(player, root))).length;
  } else if (step.source === 'opponentBench') {
    count = benchRootsOf(opponent).length;
  } else if (step.source === 'opponentHandPokemon') {
    const hand = opponent?.zones?.hand || [];
    ctx.events.push({
      type: 'cardsRevealed',
      playerId: opponent?.playerId,
      cards: namedCards(hand),
    });
    count = hand.filter(isPokemon).length;
  } else if (step.source === 'opponentHandTrainer') {
    const hand = opponent?.zones?.hand || [];
    ctx.events.push({
      type: 'cardsRevealed',
      playerId: opponent?.playerId,
      cards: namedCards(hand),
    });
    count = hand.filter(isTrainerCard).length;
  } else if (step.source === 'opponentBenchBasic') {
    count = benchRootsOf(opponent).filter((root) => stageOf(topCardOf(opponent, root)) === 'Basic').length;
  } else if (step.source === 'opponentPokemonInPlay') {
    count = rootsOf(opponent).length;
  } else if (step.source === 'allBench') {
    count = benchRootsOf(player).length + benchRootsOf(opponent).length;
  } else if (step.source === 'opponentMegaExInPlay') {
    count = rootsOf(opponent).filter((root) =>
      /^mega .* ex$/i.test(topCardOf(opponent, root).name || '')
    ).length;
  }
  drawCards(player, count, ctx.events);
  return null;
}

// Look at the top/bottom N cards, optionally take one matching card, shuffle the rest back.
function lookAtDeckEnd(ctx, fromBottom) {
  const { player, step } = ctx;
  // Malamar Psychic Insight: the player only sees the cards; nothing moves or shuffles.
  if (step.lookOnly) {
    const owner = step.opponent ? ctx.opponent : player;
    const deck = owner?.zones?.deck || [];
    if (deck.length === 0) return skip(ctx, 'empty_deck');
    const seen = fromBottom ? deck.slice(-(step.count || 1)) : deck.slice(0, step.count || 1);
    ctx.events.push({
      type: 'cardsRevealed',
      playerId: owner.playerId,
      revealedTo: player.playerId,
      cards: namedCards(seen),
    });
    return null;
  }
  const deck = player.zones.deck;
  const count = Math.min(step.count || 7, deck.length);
  const viewed = fromBottom ? deck.slice(deck.length - count) : deck.slice(0, count);
  const pick = String(step.pick || 'any');

  if (ctx.memo?.phase === 'orderRest') return putRestOnBottom(ctx, ctx.memo.restIds);
  if (ctx.memo?.phase === 'attachTarget') {
    const energy = deck.find((c) => c.instanceId === ctx.memo.energyId);
    const root = rootsOf(player).find((c) => c.instanceId === ctx.selection?.[0]);
    if (energy && root) attachTo(player, energy, root, ctx.events);
    return finishLook(ctx, viewed);
  }

  if (ctx.selection) {
    const chosen = pickById(viewed, ctx.selection);
    if (pick === 'discard') {
      for (const card of chosen) {
        removeFromZones(player, card);
        discardCardToPlayerZone(player, card);
      }
      ctx.events.push({
        type: 'cardsDiscarded',
        playerId: player.playerId,
        cards: namedCards(chosen),
      });
      return null;
    }
    const card = chosen[0];
    if (card && pick.startsWith('Basic Energy')) {
      const roots = rootsOf(player);
      if (roots.length === 1) {
        attachTo(player, card, roots[0], ctx.events);
        return finishLook(ctx, viewed);
      }
      return ctx.ask({
        prompt: `${sourceName(ctx, 'Trainer')}: Choose a Pokémon to attach ${card.name} to`,
        options: roots,
        min: 1,
        max: 1,
        memo: { phase: 'attachTarget', energyId: card.instanceId },
      });
    }
    if (step.oneEach) {
      // Drayton: at most one card per category, however many the player ticked.
      const taken = oneOfEach(chosen, step.oneEach);
      for (const picked of taken) {
        removeFromZones(player, picked);
        player.zones.hand.push(picked);
        ctx.events.push({ type: 'cardMoved', instanceId: picked.instanceId, from: 'deck', to: 'hand', playerId: player.playerId });
        if (ctx.revealsPicks) {
          ctx.events.push({ type: 'cardsRevealed', playerId: player.playerId, cards: [{ instanceId: picked.instanceId, name: picked.name }] });
        }
      }
      return finishLook(ctx, viewed);
    }
    if (Number(step.takeUpTo) > 1) {
      // "up to N" (Bug Catching Set): take every chosen match, not just the first.
      const toBench = step.destination === 'bench';
      const destination = toBench ? player.zones.bench : player.zones.hand;
      for (const picked of chosen.slice(0, Number(step.takeUpTo))) {
        removeFromZones(player, picked);
        destination.push(picked);
        ctx.events.push({ type: 'cardMoved', instanceId: picked.instanceId, from: 'deck', to: toBench ? 'bench' : 'hand', playerId: player.playerId });
        if (toBench || ctx.revealsPicks) {
          ctx.events.push({ type: 'cardsRevealed', playerId: player.playerId, cards: [{ instanceId: picked.instanceId, name: picked.name }] });
        }
      }
      return finishLook(ctx, viewed);
    }
    if (card) {
      removeFromZones(player, card);
      const toBench = step.destination === 'bench';
      (toBench ? player.zones.bench : player.zones.hand).push(card);
      ctx.events.push({ type: 'cardMoved', instanceId: card.instanceId, from: 'deck', to: toBench ? 'bench' : 'hand', playerId: player.playerId });
      // Design 059: Great Ball reveals its pick; Explorer's Guidance puts it in the hand unseen.
      if (toBench || ctx.revealsPicks) {
        ctx.events.push({ type: 'cardsRevealed', playerId: player.playerId, cards: [{ instanceId: card.instanceId, name: card.name }] });
      }
    }
    return finishLook(ctx, viewed);
  }

  if (count === 0) return skip(ctx, 'empty_deck');
  if (pick === 'discard') {
    return ctx.ask({
      prompt: `${sourceName(ctx, 'Trainer')}: Discard any number of the ${fromBottom ? 'bottom' : 'top'} ${count} cards of your deck`,
      options: viewed,
      min: 0,
      max: count,
    });
  }
  const benchFull = step.destination === 'bench' && benchRootsOf(player).length >= benchLimitIn(ctx, player);
  const matches = benchFull
    ? []
    : viewed.filter((card) =>
        step.oneEach ? step.oneEach.some((what) => lookPickMatches(card, what)) : lookPickMatches(card, pick)
      );
  if (matches.length === 0) {
    ctx.events.push({ type: 'cardsLookedAt', playerId: player.playerId, count });
    return finishLook(ctx, viewed);
  }
  if (step.oneEach) {
    return ctx.ask({
      prompt: `${sourceName(ctx, 'Trainer')}: You may take ${step.oneEach.map((w) => `a ${w}`).join(' and ')} from the ${
        fromBottom ? 'bottom' : 'top'
      } ${count} cards of your deck`,
      options: matches,
      min: 0,
      max: Math.min(step.oneEach.length, matches.length),
    });
  }
  const takeMax = Math.max(1, Number(step.takeUpTo) || 1);
  const what = pick.replace(' (bench)', '');
  return ctx.ask({
    prompt: `${sourceName(ctx, 'Trainer')}: You may take ${
      takeMax > 1
        ? `up to ${takeMax} ${pick === 'any' ? 'cards' : what}`
        : pick === 'any'
          ? 'a card'
          : `a ${what}`
    } from the ${fromBottom ? 'bottom' : 'top'} ${count} cards of your deck`,
    options: matches,
    min: step.takeExact ? Math.min(takeMax, matches.length) : 0,
    max: Math.min(takeMax, matches.length),
  });
}

/**
 * Gardevoir Shining Arcana: "look at the top N cards of your deck and attach any number of basic
 * Energy cards you find there to your Pokémon in any way you like. Put the other cards into your
 * hand." Phases (memo): pick the Energy to attach → choose a Pokémon for each in turn → the rest
 * of the looked-at cards go to the hand.
 */
/** The Pokémon a looked-at Energy may go onto: `step.target` is printed wording ("your Benched {L} Pokémon"). */
function attachRoots(player, step) {
  return rootsOf(player).filter((root) => !step.target || rootMatchesTarget(player, root, step.target));
}

function lookAttachEnergy(ctx) {
  const { player, step, memo, selection, events } = ctx;
  const deck = player.zones.deck;
  const viewedIds = memo?.viewedIds || deck.slice(0, Math.min(step.count || 2, deck.length)).map((c) => c.instanceId);
  const viewed = viewedIds.map((id) => deck.find((c) => c.instanceId === id)).filter(Boolean);
  if (!memo) {
    if (viewed.length === 0) return skip(ctx, 'empty_deck');
    events.push({
      type: 'cardsRevealed',
      playerId: player.playerId,
      revealedTo: player.playerId,
      cards: namedCards(viewed),
    });
  }

  let queue = memo?.queue;
  if (memo?.phase === 'target') {
    const root = rootsOf(player).find((c) => c.instanceId === selection?.[0]);
    const energy = viewed.find((c) => c.instanceId === queue[0]);
    if (energy && root) attachTo(player, energy, root, events);
    queue = queue.slice(1);
  } else if (memo?.phase === 'pick') {
    queue = pickById(viewed, selection || []).map((c) => c.instanceId);
  } else {
    // Electric Generator (Scarlet & Violet): "up to 2 Basic {L} Energy cards … to your Benched
    // {L} Pokémon"; Shining Arcana takes any number of basic Energy for any of your Pokémon.
    const energies = viewed.filter((c) => isBasicEnergy(c) && (!step.energyWhat || matchesSearch(c, step.energyWhat)));
    if (energies.length > 0 && attachRoots(player, step).length > 0) {
      return ctx.ask({
        prompt: `${sourceName(ctx, 'Ability')}: Choose ${step.max ? `up to ${step.max}` : 'any number of'} ${step.energyWhat || 'basic Energy'} cards to attach`,
        options: energies,
        min: 0,
        max: Math.min(step.max || energies.length, energies.length),
        memo: { phase: 'pick', viewedIds },
      });
    }
    queue = [];
  }

  const roots = attachRoots(player, step);
  while (queue.length > 0) {
    const energy = viewed.find((c) => c.instanceId === queue[0]);
    if (!energy || roots.length === 0) {
      queue = queue.slice(1);
      continue;
    }
    if (roots.length === 1) {
      attachTo(player, energy, roots[0], events);
      queue = queue.slice(1);
      continue;
    }
    return ctx.ask({
      prompt: `${sourceName(ctx, 'Ability')}: Choose a Pokémon to attach ${energy.name} to`,
      options: roots,
      min: 1,
      max: 1,
      memo: { phase: 'target', viewedIds, queue },
    });
  }

  if (step.restTo === 'shuffle') {
    shuffleDeck(player, ctx);
    return null;
  }
  for (const card of viewed.filter((c) => deck.includes(c))) {
    removeFromZones(player, card);
    player.zones.hand.push(card);
    events.push({ type: 'cardMoved', instanceId: card.instanceId, from: 'deck', to: 'hand', playerId: player.playerId });
  }
  return null;
}

// First chosen card for each category, in category order; a card fills one slot only.
export function oneOfEach(cards, categories) {
  const taken = [];
  for (const what of categories) {
    const hit = cards.find((c) => !taken.includes(c) && lookPickMatches(c, what));
    if (hit) taken.push(hit);
  }
  return taken;
}

function lookPickMatches(card, pick) {
  if (pick === 'any') return true;
  if (pick === 'Supporter') return matchesSearch(card, 'Supporter');
  if (pick.startsWith('Basic Energy')) return isBasicEnergy(card);
  if (pick.endsWith(' (bench)')) return benchPickMatches(card, pick.slice(0, -8));
  if (pick === 'Pokémon') return isPokemon(card);
  return matchesSearch(card, pick);
}

// `(bench)` forms (I132): a named Pokémon ("Anorith (bench)"), a typed Pokémon
// of any Stage ("Darkness Pokémon (bench)" — Grimsley's Move says "a {D} Pokémon"),
// or any Basic ("Pokémon (bench)").
function benchPickMatches(card, what) {
  if (!isPokemon(card)) return false;
  const label = what.trim();
  if (label === 'Pokémon') return stageOf(card) === 'Basic';
  const typed = label.match(/^(.+) Pokémon$/);
  if (typed) {
    const symbol = typeSymbolForWord(typed[1]);
    return symbol != null && pokemonHasType(card, symbol);
  }
  return String(card.name || '').trim().toLowerCase() === label.toLowerCase();
}

function typeSymbolForWord(word) {
  const wanted = word.trim().toLowerCase();
  for (const [symbol, name] of Object.entries(SYMBOL_TYPES)) {
    if (name === wanted) return symbol;
  }
  return null;
}

function finishLook(ctx, viewed) {
  const { player, step } = ctx;
  if (step.restTo === 'discard' || step.restTo === 'lostZone') return disposeLookRest(ctx, viewed);
  if (step.restTo === 'bottomOrdered') return orderRestOnBottom(ctx, viewed);
  if (!step.restToBottom) {
    shuffleDeck(player, ctx);
    return null;
  }
  // Grimsley's Move: the looked-at cards left in the deck are shuffled onto its bottom.
  const deck = player.zones.deck;
  const rest = viewed.filter((card) => deck.includes(card));
  for (const card of rest) deck.splice(deck.indexOf(card), 1);
  if (ctx.activeRng) shuffleInPlace(ctx.activeRng, rest);
  deck.push(...rest);
  ctx.events.push({ type: 'cardsMovedToDeckBottom', count: rest.length, playerId: player.playerId });
  return null;
}

// Underground Expedition: "Put the other cards back on the bottom of your deck in any order."
// Two or more left: the player orders them; the last one picked becomes the bottom card.
function orderRestOnBottom(ctx, viewed) {
  const deck = ctx.player.zones.deck;
  const rest = viewed.filter((card) => deck.includes(card));
  if (rest.length <= 1) return putRestOnBottom(ctx, rest.map((card) => card.instanceId));
  return ctx.ask({
    prompt: `${sourceName(ctx, 'Trainer')}: Choose the order to put the other ${rest.length} cards on the bottom of your deck (the last card you pick is the bottom card)`,
    options: rest,
    min: rest.length,
    max: rest.length,
    memo: { phase: 'orderRest', restIds: rest.map((card) => card.instanceId) },
  });
}

function putRestOnBottom(ctx, restIds) {
  const { player } = ctx;
  const deck = player.zones.deck;
  const rest = restIds.map((id) => deck.find((card) => card.instanceId === id)).filter(Boolean);
  const byId = new Map(rest.map((card) => [card.instanceId, card]));
  const picked = (ctx.selection || []).map((id) => byId.get(id)).filter(Boolean);
  const order = picked.length === rest.length && new Set(picked).size === rest.length ? picked : rest;
  for (const card of order) deck.splice(deck.indexOf(card), 1);
  deck.push(...order);
  if (order.length > 0) ctx.events.push({ type: 'cardsMovedToDeckBottom', count: order.length, playerId: player.playerId });
  return null;
}

// Explorer's Guidance discards the untaken cards, Colress's Experiment Lost-Zones them; neither
// shuffles. Trekking Shoes draws when its one card was not taken.
function disposeLookRest(ctx, viewed) {
  const { player, step } = ctx;
  const rest = viewed.filter((card) => player.zones.deck.includes(card));
  const noneTaken = rest.length === viewed.length;
  for (const card of rest) {
    removeFromZones(player, card);
    if (step.restTo === 'lostZone') {
      pushToLostZone(player, card);
      ctx.events.push({ type: 'cardMoved', instanceId: card.instanceId, from: 'deck', to: 'lostZone', playerId: player.playerId });
    } else {
      discardCardToPlayerZone(player, card);
    }
  }
  if (step.restTo === 'discard' && rest.length > 0) {
    ctx.events.push({
      type: 'cardsDiscarded',
      playerId: player.playerId,
      cards: namedCards(rest),
    });
  }
  if (noneTaken && step.drawIfNoneTaken) drawCards(player, step.drawIfNoneTaken, ctx.events);
  return null;
}

function searchDeckSequence(ctx) {
  const { player, step } = ctx;
  const stages = step.stages || [];
  let stageIndex = ctx.memo?.stageIndex ?? 0;

  if (ctx.selection) {
    for (const card of pickById(player.zones.deck, ctx.selection)) {
      removeFromZones(player, card);
      player.zones.hand.push(card);
      ctx.events.push({ type: 'cardMoved', instanceId: card.instanceId, from: 'deck', to: 'hand', playerId: player.playerId });
      if (ctx.revealsPicks) {
        ctx.events.push({ type: 'cardsRevealed', playerId: player.playerId, cards: [{ instanceId: card.instanceId, name: card.name }] });
      }
    }
    stageIndex += 1;
  }

  for (; stageIndex < stages.length; stageIndex++) {
    const stage = stages[stageIndex];
    const matches = player.zones.deck.filter((c) => matchesKind(c, stage));
    if (matches.length === 0) continue;
    return ctx.ask({
      prompt: `${sourceName(ctx, 'Search')}: Select up to 1 ${stage.what} from your deck`,
      options: matches,
      min: 0,
      max: 1,
      memo: { stageIndex },
    });
  }
  shuffleDeck(player, ctx);
  return null;
}

// An Evolution card goes onto a Pokémon in play: it is stamped with the turn, the Pokémon
// recovers from Special Conditions, and the Pokémon is marked as evolved this turn.
function evolveInPlay(ctx, evolution, base) {
  const { player } = ctx;
  // Gen 6 Mega Evolution / Primal Reversion ends the turn however the evolution arrives; the
  // matching Spirit Link, read before the evolution joins the stack, exempts it.
  const fromHand = (player.zones.hand || []).includes(evolution);
  const endsTurn = requiresTurnEndOnEvolve(
    evolution,
    { attachedCards: attachedCards(player, base.instanceId) },
    stadiumFor(ctx.draft, player.playerId)
  );
  attachTo(player, evolution, base, ctx.events);
  watchStacks(ctx.draft);
  const turnNumber = ctx.draft?.turn?.number;
  if (turnNumber != null) {
    evolution.enteredPlayTurn = turnNumber;
    base.lastEvolvedTurn = turnNumber;
  }
  // Conditions and "can't attack / can't retreat" effects leave on evolving (compendium 317).
  resetOnEvolve(base, { stadium: ctx.draft?.stadium?.card || ctx.draft?.stadium });
  if (!player.flags) player.flags = {};
  if (!player.flags.evolved) player.flags.evolved = {};
  player.flags.evolved[base.instanceId] = true;
  ctx.events.push({ type: 'pokemonEvolved', playerId: player.playerId, instanceId: evolution.instanceId, targetInstanceId: base.instanceId });
  // Forest of Vitality, Po Town and other Stadium evolve hooks run once the effect has resolved.
  queueStadiumEvolve(ctx.draft, { hostInstanceId: base.instanceId, playerId: player.playerId, evolvingInstanceId: evolution.instanceId, fromHand });
  if (endsTurn) ctx.requestTurnEnd?.();
}

// Rare Candy: a Stage 2 from hand onto a Basic in play, skipping Stage 1.
// Aerodactyl Prehistoric Power ("No more Evolution cards can be played") stops it on every path.
function evolveStage2(ctx) {
  const { player } = ctx;
  if (abilityEvolutionCardLock(sideContextFor(ctx.draft, player.playerId))) return skip(ctx, 'evolution_cards_locked');
  const turnNumber = ctx.draft?.turn?.number;
  const options = rareCandyOptions(player, ownedCards(player), turnNumber);
  const optionFor = (stage2Id) => options.find((option) => option.stage2.instanceId === stage2Id);

  if (ctx.memo?.phase === 'basic') {
    const option = optionFor(ctx.memo.stage2Id);
    const basic = option?.basics.find((c) => c.instanceId === ctx.selection?.[0]);
    if (!option || !basic) return skip(ctx, 'target_not_found');
    evolveInPlay(ctx, option.stage2, basic);
    return null;
  }

  if (ctx.selection) {
    const option = optionFor(ctx.selection[0]);
    if (!option) return skip(ctx, 'target_not_found');
    return ctx.ask({
      prompt: `${sourceName(ctx, 'Rare Candy')}: Choose the Basic Pokémon ${option.stage2.name} evolves from`,
      options: option.basics,
      min: 1,
      max: 1,
      memo: { phase: 'basic', stage2Id: option.stage2.instanceId },
    });
  }

  if (options.length === 0) return skip(ctx, 'no_stage2_or_basic');
  return ctx.ask({
    prompt: `${sourceName(ctx, 'Rare Candy')}: Choose a Stage 2 card from your hand`,
    options: options.map((option) => option.stage2),
    min: 1,
    max: 1,
  });
}

// Cynthia's Ambition (customhb-1102): choose a Basic in play, then search the deck for a Stage 2 that
// evolves from it and put it on, skipping Stage 1. Rare Candy's gates: not a Basic put into play this
// turn, and no Evolution cards while Prehistoric Power works. The deck is shuffled after the search,
// found or not; the card's closing "Your turn ends." is the generic turnEnds step.
function searchStage2Evolve(ctx) {
  const { player } = ctx;
  if (abilityEvolutionCardLock(sideContextFor(ctx.draft, player.playerId))) return skip(ctx, 'evolution_cards_locked');
  const basics = evolvableBasics(player, ctx.draft?.turn?.number);
  const known = ownedCards(player);
  const stage2sFor = (basic) =>
    player.zones.deck.filter(
      (c) => isPokemon(c) && normalizeStage(c.stage) === 'Stage 2' && stage2EvolvesFromBasic(c, basic, known)
    );

  if (ctx.memo?.phase === 'stage2') {
    const basic = basics.find((c) => c.instanceId === ctx.memo.basicId);
    const card = basic && stage2sFor(basic).find((c) => c.instanceId === ctx.selection?.[0]);
    if (card) evolveInPlay(ctx, card, basic);
    shuffleDeck(player, ctx);
    return null;
  }

  if (ctx.selection) {
    const basic = basics.find((c) => c.instanceId === ctx.selection[0]);
    if (!basic) return skip(ctx, 'target_not_found');
    const options = stage2sFor(basic);
    if (options.length === 0) {
      shuffleDeck(player, ctx);
      return null;
    }
    return ctx.ask({
      prompt: `${sourceName(ctx, 'Cynthia\'s Ambition')}: Search your deck for a Stage 2 card that evolves from ${basic.name}`,
      options,
      min: 0,
      max: 1,
      memo: { phase: 'stage2', basicId: basic.instanceId },
    });
  }

  if (basics.length === 0) return skip(ctx, 'no_basic_to_evolve');
  return ctx.ask({
    prompt: `${sourceName(ctx, 'Cynthia\'s Ambition')}: Choose 1 of your Basic Pokémon in play`,
    options: basics,
    min: 1,
    max: 1,
  });
}

// Energy Switch: move a Basic Energy between your own Pokémon. Both Pokémon are picked on the
// mat; the Energy is asked for only when the source holds different Basic Energy cards.
function moveEnergy(ctx) {
  const { player } = ctx;
  const roots = rootsOf(player).filter((root) => !effectShieldBlocks(ctx, player, root));
  const basicEnergyOn = (root) => attachedCards(player, root.instanceId).filter(isBasicEnergy);
  const askTarget = (energy) =>
    ctx.ask({
      prompt: `${sourceName(ctx, 'Energy Switch')}: Choose a Pokémon to move ${energy.name} to`,
      options: roots.filter((c) => c.instanceId !== energy.attachedTo),
      min: 1,
      max: 1,
      memo: { phase: 'target', energyId: energy.instanceId, fromId: energy.attachedTo },
    });

  if (ctx.memo?.phase === 'target') {
    const energy = attachedCards(player, ctx.memo.fromId).find((c) => c.instanceId === ctx.memo.energyId);
    const target = roots.find((c) => c.instanceId === ctx.selection?.[0]);
    if (!energy || !target) return skip(ctx, 'target_not_found');
    attachTo(player, energy, target, ctx.events);
    return null;
  }

  if (ctx.memo?.phase === 'energy') {
    const source = roots.find((c) => c.instanceId === ctx.memo.fromId);
    const energy = source && basicEnergyOn(source).find((c) => c.instanceId === ctx.selection?.[0]);
    if (!energy) return skip(ctx, 'target_not_found');
    return askTarget(energy);
  }

  if (ctx.memo?.phase === 'source') {
    const source = roots.find((c) => c.instanceId === ctx.selection?.[0]);
    const energies = source ? basicEnergyOn(source) : [];
    if (energies.length === 0) return skip(ctx, 'target_not_found');
    if (new Set(energies.map((c) => c.name)).size === 1) return askTarget(energies[0]);
    return ctx.ask({
      prompt: `${sourceName(ctx, 'Energy Switch')}: Choose a Basic Energy on ${(topCardOf(player, source) || source).name} to move`,
      options: energies,
      min: 1,
      max: 1,
      memo: { phase: 'energy', fromId: source.instanceId },
    });
  }

  const sources = roots.filter((root) => basicEnergyOn(root).length > 0);
  if (sources.length === 0 || roots.length < 2) return skip(ctx, 'no_energy_to_move');
  return ctx.ask({
    prompt: `${sourceName(ctx, 'Energy Switch')}: Choose a Pokémon to move a Basic Energy from`,
    options: sources,
    min: 1,
    max: 1,
    memo: { phase: 'source' },
  });
}

function moveEnergyToActive(ctx) {
  const { player, step } = ctx;
  const active = activeOf(player);
  if (!active) return skip(ctx, 'no_active');
  if (effectShieldBlocks(ctx, player, active)) return skip(ctx, 'effect_shield');
  if (step.activeName) {
    const name = String(topCardOf(player, active)?.name || '').toLowerCase();
    if (!name.includes(String(step.activeName).toLowerCase())) {
      return skip(ctx, 'active_name_mismatch');
    }
  }
  const benchEnergy = benchRootsOf(player)
    .flatMap((root) => attachedCards(player, root.instanceId))
    .filter(isEnergy);

  if (ctx.selection) {
    for (const energy of pickById(benchEnergy, ctx.selection)) {
      attachTo(player, energy, active, ctx.events);
    }
    return null;
  }
  if (benchEnergy.length === 0) return skip(ctx, 'no_bench_energy');
  return ctx.ask({
    prompt: `${sourceName(ctx, 'Trainer')}: Move up to ${step.count || 2} Energy from your Benched Pokémon to your Active Pokémon`,
    options: benchEnergy,
    min: 0,
    max: Math.min(step.count || 2, benchEnergy.length),
  });
}

function devolve(ctx) {
  const { player, step } = ctx;
  const evolved = rootsOf(player).filter((root) => rootMatchesTarget(player, root, step.target));

  if (ctx.selection) {
    const root = evolved.find((c) => c.instanceId === ctx.selection[0]);
    if (!root) return skip(ctx, 'target_not_found');
    const top = topCardOf(player, root);
    removeFromZones(player, top);
    top.attachedTo = null;
    player.zones.hand.push(top);
    ctx.events.push({ type: 'pokemonDevolved', playerId: player.playerId, instanceId: top.instanceId, targetInstanceId: root.instanceId });
    return null;
  }
  if (evolved.length === 0) return skip(ctx, 'no_evolved_pokemon');
  return ctx.ask({
    prompt: `${sourceName(ctx, 'Devolve')}: Choose an evolved Pokémon to devolve`,
    options: evolved,
    min: 1,
    max: 1,
  });
}

/**
 * Brock's Protection (gym2-101): "Energy cards attached to that Pokémon can't be removed by your
 * opponent's attacks or Trainer cards." A Pokémon Power (Ability) still can.
 */
function energyRemovable(ctx, owner, card) {
  if (owner !== ctx.opponent || !isEnergy(card)) return true;
  // Blissey Happiness Protector guards its Active's Energy from Abilities too.
  const activeId = activeOf(owner)?.instanceId;
  if (isAttached(card) && card.attachedTo === activeId && abilityGuardsActiveEnergy(sideContextFor(ctx.draft, owner.playerId))) return false;
  if (ctx.effectType === 'ability') return true;
  const zone = [...(owner.zones?.active || []), ...(owner.zones?.bench || [])];
  return !energyRemovalGuarded(zone, card);
}

function allAttachedMatching(ctx, players, predicate) {
  return players
    .filter(Boolean)
    .flatMap((p) => targetableRoots(ctx, p).flatMap((root) => attachedCards(p, root.instanceId)))
    .filter(predicate);
}

function discardTools(ctx) {
  const tools = allAttachedMatching(ctx, [ctx.player, ctx.opponent], isToolCard);
  if (ctx.selection) {
    for (const tool of pickById(tools, ctx.selection)) discardCard(ctx.draft, tool, ctx.events);
    return null;
  }
  if (tools.length === 0) return skip(ctx, 'no_tools_in_play');
  return ctx.ask({
    prompt: `${sourceName(ctx, 'Tool Scrapper')}: Choose up to ${ctx.step.count || 2} Pokémon Tools to discard`,
    options: tools,
    min: 0,
    max: Math.min(ctx.step.count || 2, tools.length),
  });
}

// Grand Tree, Mega Dimension: "Whenever any player plays an Item or Supporter card from their hand, prevent all
// effects of that card done to this Stadium card." True when the Stadium in play says so and the
// effect being run is an Item's or a Supporter's.
function stadiumShieldedFromTrainer(ctx) {
  const stadium = ctx.draft.stadium?.card || ctx.draft.stadium;
  const text = String(stadium?.text || stadium?.effect || '').toLowerCase().replace(/[‘’]/g, "'");
  if (!/whenever any player plays an item or supporter card from their hand, prevent all effects of that card done to this stadium card/.test(text)) {
    return false;
  }
  return ctx.effectType === 'trainer' && (matchesSearch(ctx.sourceCard, 'item') || matchesSearch(ctx.sourceCard, 'supporter'));
}

// Blowtorch-style: a Tool or Special Energy on an opponent's Pokémon, or the Stadium in play.
function discardFromOpponent(ctx) {
  const options = allAttachedMatching(
    ctx,
    [ctx.opponent],
    (c) => isToolCard(c) || (isSpecialEnergy(c) && energyRemovable(ctx, ctx.opponent, c))
  );
  const includeStadium = /stadium/i.test(ctx.step.target || '') && ctx.draft.stadium && !stadiumShieldedFromTrainer(ctx);
  if (includeStadium) options.push(ctx.draft.stadium);

  if (ctx.selection) {
    const id = ctx.selection[0];
    if (ctx.draft.stadium?.instanceId === id) {
      discardCurrentStadium(ctx.draft, ctx.events, ctx.playerId);
      return null;
    }
    const card = options.find((c) => c.instanceId === id);
    if (card) discardCard(ctx.draft, card, ctx.events);
    return null;
  }
  if (options.length === 0) return skip(ctx, 'nothing_to_discard');
  return ctx.ask({
    prompt: `${sourceName(ctx, 'Trainer')}: Choose a card to discard`,
    options,
    min: 1,
    max: 1,
  });
}

function massDiscardAttached(ctx) {
  const cards = allAttachedMatching(
    ctx,
    [ctx.opponent],
    (c) => isToolCard(c) || (isSpecialEnergy(c) && energyRemovable(ctx, ctx.opponent, c))
  );
  for (const card of cards) discardCard(ctx.draft, card, ctx.events);
  if (ctx.draft.stadium && !stadiumShieldedFromTrainer(ctx)) discardCurrentStadium(ctx.draft, ctx.events, ctx.playerId);
  return null;
}

function discardToolAndSpecialEnergy(ctx) {
  const { opponent } = ctx;
  const removableSpecial = (c) => isSpecialEnergy(c) && energyRemovable(ctx, opponent, c);
  const candidates = targetableRoots(ctx, opponent).filter((root) =>
    attachedCards(opponent, root.instanceId).some((c) => isToolCard(c) || removableSpecial(c))
  );

  const discardBoth = (root, energy) => {
    const tool = attachedCards(opponent, root.instanceId).find(isToolCard);
    if (tool) discardCard(ctx.draft, tool, ctx.events);
    if (energy) discardCard(ctx.draft, energy, ctx.events);
    return null;
  };
  // Which Special Energy goes is the player's pick when the Pokémon has different ones.
  const discardFrom = (root) => {
    const specials = attachedCards(opponent, root.instanceId).filter(removableSpecial);
    if (new Set(specials.map((c) => c.name)).size <= 1) return discardBoth(root, specials[0]);
    return ctx.ask({
      prompt: `${sourceName(ctx, 'Trainer')}: Choose a Special Energy attached to ${topCardOf(opponent, root)?.name || 'that Pokémon'} to discard`,
      options: specials,
      min: 1,
      max: 1,
      memo: { stage: 'energy', hostId: root.instanceId },
    });
  };

  if (ctx.memo?.stage === 'energy') {
    const root = candidates.find((c) => c.instanceId === ctx.memo.hostId);
    if (!root) return skip(ctx, 'target_not_found');
    const energy = attachedCards(opponent, root.instanceId).filter(removableSpecial).find((c) => c.instanceId === ctx.selection?.[0]);
    return discardBoth(root, energy);
  }
  if (ctx.selection) {
    const root = candidates.find((c) => c.instanceId === ctx.selection[0]);
    return root ? discardFrom(root) : null;
  }
  if (candidates.length === 0) return skip(ctx, 'nothing_to_discard');
  if (candidates.length === 1) return discardFrom(candidates[0]);
  return ctx.ask({
    prompt: `${sourceName(ctx, 'Trainer')}: Choose 1 of your opponent's Pokémon`,
    options: candidates,
    min: 1,
    max: 1,
  });
}

function discardEnergyFromOpponent(ctx) {
  const { opponent, step } = ctx;
  if (!opponent) return skip(ctx, 'no_opponent');
  const kindMatches = step.energy === 'Special Energy' ? isSpecialEnergy : isEnergy;
  const matchesEnergy = (c) => kindMatches(c) && energyRemovable(ctx, opponent, c);

  if (step.scope === 'each Pokémon') return discardEnergyFromEach(ctx, matchesEnergy);
  if (step.energy === 'Special Energy' && step.scope === '1 Pokémon' && (step.count || 1) === 1 && step.action !== 'returnToHand') {
    return discardSpecialEnergyFromOnePokemon(ctx, matchesEnergy);
  }

  // scope 'Active': only the opponent's Active Pokémon (Crawdaunt Unruly Claw).
  const active = step.scope === 'Active' ? targetableRoots(ctx, opponent).find((r) => r === activeOf(opponent)) : null;
  const energies =
    step.scope === 'Active'
      ? (active ? attachedCards(opponent, active.instanceId).filter(matchesEnergy) : [])
      : allAttachedMatching(ctx, [opponent], matchesEnergy);
  if ((step.count || 1) > 1 && step.scope === '1 Pokémon') return discardEnergiesFromOneHost(ctx, matchesEnergy);
  if (ctx.selection) {
    const energy = energies.find((c) => c.instanceId === ctx.selection[0]);
    if (!energy) return skip(ctx, 'target_not_found');
    if (step.action === 'returnToHand') {
      returnEnergyToHand(opponent, energy, ctx.events);
    } else {
      discardCard(ctx.draft, energy, ctx.events);
    }
    return null;
  }
  if (energies.length === 0) return skip(ctx, 'no_opponent_energy');
  return ctx.ask({
    prompt: `${sourceName(ctx, 'Trainer')}: Choose an Energy attached to your opponent's ${step.scope === 'Active' ? 'Active ' : ''}Pokémon`,
    options: energies,
    min: 1,
    max: 1,
  });
}

// Enhanced Hammer: the Pokémon is picked on the mat first, then the Special Energy only when it
// holds different ones.
function discardSpecialEnergyFromOnePokemon(ctx, matchesEnergy) {
  const { opponent } = ctx;
  const energyOn = (root) => attachedCards(opponent, root.instanceId).filter(matchesEnergy);
  const hosts = targetableRoots(ctx, opponent).filter((root) => energyOn(root).length > 0);
  const discardFrom = (host) => {
    const energies = energyOn(host);
    if (new Set(energies.map((c) => c.name)).size <= 1) {
      discardCard(ctx.draft, energies[0], ctx.events);
      return null;
    }
    return ctx.ask({
      prompt: `${sourceName(ctx, 'Trainer')}: Choose a Special Energy attached to ${topCardOf(opponent, host)?.name || 'that Pokémon'} to discard`,
      options: energies,
      min: 1,
      max: 1,
      memo: { stage: 'energy', hostId: host.instanceId },
    });
  };

  if (ctx.memo?.stage === 'energy') {
    const host = hosts.find((root) => root.instanceId === ctx.memo.hostId);
    const energy = host && energyOn(host).find((c) => c.instanceId === ctx.selection?.[0]);
    if (!energy) return skip(ctx, 'target_not_found');
    discardCard(ctx.draft, energy, ctx.events);
    return null;
  }
  if (ctx.selection) {
    const host = hosts.find((root) => root.instanceId === ctx.selection[0]);
    return host ? discardFrom(host) : skip(ctx, 'target_not_found');
  }
  if (hosts.length === 0) return skip(ctx, 'no_opponent_energy');
  if (hosts.length === 1) return discardFrom(hosts[0]);
  return ctx.ask({
    prompt: `${sourceName(ctx, 'Trainer')}: Choose 1 of your opponent's Pokémon`,
    options: hosts,
    min: 1,
    max: 1,
    memo: { stage: 'host' },
  });
}

// "Discard an Energy from each of your opponent's Pokémon": one per Pokémon, the player picking
// wherever a Pokémon has different Energy attached.
function discardEnergyFromEach(ctx, matchesEnergy) {
  const { opponent } = ctx;
  const energyOn = (rootId) => attachedCards(opponent, rootId).filter(matchesEnergy);
  let pending = ctx.memo?.rootIds || targetableRoots(ctx, opponent).map((root) => root.instanceId);
  if (ctx.memo?.rootIds && ctx.selection) {
    const [current, ...rest] = pending;
    const energy = energyOn(current).find((c) => c.instanceId === ctx.selection[0]);
    if (energy) discardCard(ctx.draft, energy, ctx.events);
    pending = rest;
  }
  for (let index = 0; index < pending.length; index += 1) {
    const energies = energyOn(pending[index]);
    if (new Set(energies.map((c) => c.name)).size > 1) {
      return ctx.ask({
        prompt: `${sourceName(ctx, 'Trainer')}: Choose an Energy to discard from ${topCardOf(opponent, findCard(ctx.draft, pending[index])?.card)?.name || 'that Pokémon'}`,
        options: energies,
        min: 1,
        max: 1,
        memo: { rootIds: pending.slice(index) },
      });
    }
    if (energies.length > 0) discardCard(ctx.draft, energies[0], ctx.events);
  }
  return null;
}

// Super Energy Removal: choose 1 opponent Pokémon, then up to `count` Energy attached to it.
function discardEnergiesFromOneHost(ctx, matchesEnergy) {
  const { opponent, step } = ctx;
  const energyOn = (root) => attachedCards(opponent, root.instanceId).filter(matchesEnergy);
  const hosts = targetableRoots(ctx, opponent).filter((root) => energyOn(root).length > 0);

  if (ctx.memo?.stage === 'energy') {
    const host = hosts.find((root) => root.instanceId === ctx.memo.hostId);
    if (!host) return skip(ctx, 'target_not_found');
    for (const energy of pickById(energyOn(host), ctx.selection)) discardCard(ctx.draft, energy, ctx.events);
    return null;
  }
  if (ctx.memo?.stage === 'host') {
    const host = hosts.find((root) => root.instanceId === ctx.selection?.[0]);
    if (!host) return skip(ctx, 'target_not_found');
    const energies = energyOn(host);
    return ctx.ask({
      prompt: `${sourceName(ctx, 'Trainer')}: Choose up to ${step.count} Energy attached to ${topCardOf(opponent, host)?.name || 'that Pokémon'} to discard`,
      options: energies,
      min: 1,
      max: Math.min(step.count, energies.length),
      memo: { stage: 'energy', hostId: host.instanceId },
    });
  }
  if (hosts.length === 0) return skip(ctx, 'no_opponent_energy');
  return ctx.ask({
    prompt: `${sourceName(ctx, 'Trainer')}: Choose 1 of your opponent's Pokémon with Energy attached`,
    options: hosts,
    min: 1,
    max: 1,
    memo: { stage: 'host' },
  });
}

// Saffron City Gym: return a Basic Energy attached to a qualifying Pokémon to hand.
function returnOwnAttachedEnergy(ctx) {
  const { player, step } = ctx;
  const attached = rootsOf(player)
    .filter((root) => topNameIncludes(player, root, step.nameContains))
    .flatMap((root) => attachedCards(player, root.instanceId))
    .filter((c) => isEnergy(c) && (!step.basicOnly || isBasicEnergy(c)));

  if (ctx.selection) {
    const energy = attached.find((c) => c.instanceId === ctx.selection[0]);
    if (!energy) return skip(ctx, 'target_not_found');
    returnEnergyToHand(player, energy, ctx.events);
    return null;
  }
  if (attached.length === 0) return skip(ctx, 'no_energy_to_return');
  return ctx.ask({
    prompt: `${sourceName(ctx, 'Stadium')}: Choose a Basic Energy to return to your hand`,
    options: attached,
    min: 1,
    max: 1,
  });
}

// Celadon City Gym: discard an Energy attached to a qualifying Pokémon to cure it.
// `selfOnly`: an Ability's cost from its own Pokémon (Goodra Gooey Regeneration; `special`:
// Porygon-Z-GX Troubleshooting).
// Basic Energy carries its type in the printed name; some printings also set `types` (the same
// reading as executor.mjs matchesEnergyTypeFilter, which this module cannot import).
function energyMatchesTypes(card, energyTypes) {
  if (!Array.isArray(energyTypes) || energyTypes.length === 0) return true;
  const name = String(card?.name || '').toLowerCase();
  const types = (Array.isArray(card?.types) ? card.types : []).map((t) => String(t).toLowerCase());
  return energyTypes.some((type) => types.includes(type) || name.includes(type));
}

function discardOwnAttachedEnergy(ctx) {
  const { player, step } = ctx;
  const self = step.selfOnly ? sourceRoot(ctx) : null;
  const hosts = rootsOf(player).filter(
    (root) => (!step.selfOnly || root === self) && topNameIncludes(player, root, step.nameContains)
  );
  const attached = hosts
    .flatMap((root) => attachedCards(player, root.instanceId))
    .filter(
      (card) =>
        isEnergy(card) &&
        (!step.special || isSpecialEnergy(card)) &&
        (!step.basicOnly || isBasicEnergy(card)) &&
        energyMatchesTypes(card, step.energyTypes)
    );

  const applyDiscard = (energy) => {
    const host = hosts.find((root) => root.instanceId === energy.attachedTo);
    discardCard(ctx.draft, energy, ctx.events);
    // A Trainer's "Discard 1 Energy card attached to your Pokémon in order to …" cost:
    // the executor keeps the host for "that Pokémon" (Super Potion base1-90).
    if (step.cost && !step.selfOnly && host) {
      ctx.events.push({ type: 'ownEnergyCostPaid', playerId: player.playerId, hostInstanceId: host.instanceId });
    }
    if (step.cure && host && hasAnyCondition(host) && cureConditions(host)) {
      ctx.events.push({
        type: 'specialConditionUpdated',
        instanceId: host.instanceId,
        condition: null,
        conditions: [],
      });
    }
    return null;
  };

  if (ctx.selection) {
    const energy = attached.find((c) => c.instanceId === ctx.selection[0]);
    if (!energy) return skip(ctx, 'target_not_found');
    return applyDiscard(energy);
  }
  if (attached.length === 0) return skip(ctx, 'no_energy_to_discard');
  return ctx.ask({
    prompt: step.selfOnly
      ? `${sourceName(ctx, 'Ability')}: Choose an Energy to discard from this Pokémon`
      : step.cost
      ? `${sourceName(ctx, 'Trainer')}: Choose an Energy attached to 1 of your Pokémon to discard`
      : `${sourceName(ctx, 'Stadium')}: Choose an Energy to discard and cure the Pokémon`,
    options: attached,
    min: 1,
    max: 1,
  });
}

// customhb Dondozo ex Another Round: the Tool discarded from this Pokémon pays for the search that follows
// (a `cost` step: no Tool to discard ends the Ability).
function discardOwnAttachedTool(ctx) {
  const { player } = ctx;
  const self = sourceRoot(ctx);
  const tools = self ? attachedCards(player, self.instanceId).filter(isToolCard) : [];
  if (ctx.selection) {
    const tool = tools.find((c) => c.instanceId === ctx.selection[0]);
    if (!tool) return skip(ctx, 'target_not_found');
    discardCard(ctx.draft, tool, ctx.events);
    return null;
  }
  if (tools.length === 0) return skip(ctx, 'no_tool_to_discard');
  return ctx.ask({
    prompt: `${sourceName(ctx, 'Ability')}: Choose a Pokémon Tool to discard from this Pokémon`,
    options: tools,
    min: 1,
    max: 1,
  });
}

// Super Potion (Journey Together), Hyper Potion (Sword & Shield): "If you healed any damage in
// this way, discard N Energy from that Pokémon." The heal step's damageUpdated names the host.
function discardEnergyFromHealed(ctx) {
  const { player, step } = ctx;
  const hostId =
    ctx.memo?.hostId ??
    ctx.events.findLast((e) => e.type === 'damageUpdated' && e.healed > 0)?.instanceId;
  if (hostId == null) return skip(ctx, 'nothing_healed');
  const count = step.count || 1;
  const energies = attachedCards(player, hostId).filter(isEnergy);
  const discardAll = (cards) => {
    for (const energy of cards) discardCard(ctx.draft, energy, ctx.events);
    return null;
  };
  if (ctx.selection) {
    return discardAll(energies.filter((c) => ctx.selection.includes(c.instanceId)).slice(0, count));
  }
  if (energies.length <= count) return discardAll(energies);
  const host = rootsOf(player).find((root) => root.instanceId === hostId);
  return ctx.ask({
    prompt: `${sourceName(ctx, 'Trainer')}: Choose ${count} Energy to discard from ${topCardOf(player, host)?.name || 'that Pokémon'}`,
    options: energies,
    min: count,
    max: count,
    memo: { hostId },
  });
}

// Scramble Switch (Surging Sparks): "If you do, you may move any amount of Energy from the
// Pokémon you moved to your Bench to the new Active Pokémon." The switch's cardSwitched event
// names both Pokémon (activeId went to the Bench, benchId is the new Active).
function moveEnergyToNewActive(ctx) {
  const { player } = ctx;
  const swap =
    ctx.memo?.swap ??
    ctx.events.findLast((e) => e.type === 'cardSwitched' && e.playerId === player.playerId);
  if (!swap) return skip(ctx, 'not_switched');
  const roots = rootsOf(player);
  const newActive = roots.find((root) => root.instanceId === swap.benchId);
  if (!newActive) return skip(ctx, 'target_not_found');
  const energies = attachedCards(player, swap.activeId).filter(isEnergy);
  if (ctx.selection) {
    for (const energy of energies.filter((c) => ctx.selection.includes(c.instanceId))) {
      attachTo(player, energy, newActive, ctx.events);
    }
    return null;
  }
  if (energies.length === 0) return null;
  return ctx.ask({
    prompt: `${sourceName(ctx, 'Trainer')}: Move any amount of Energy to ${topCardOf(player, newActive)?.name || 'the new Active Pokémon'}`,
    options: energies,
    min: 0,
    max: energies.length,
    memo: { swap: { activeId: swap.activeId, benchId: swap.benchId } },
  });
}

// Greedy Dice (Steam Siege): "If heads, take 1 more Prize card." Owed like a Knock Out's Prizes.
function takeExtraPrize(ctx) {
  const { player, step } = ctx;
  const count = Math.min(step.count || 1, player.zones.prizes.length);
  if (count === 0) return skip(ctx, 'no_prizes');
  if (!player.flags) player.flags = {};
  player.flags.prizesOwed = (player.flags.prizesOwed || 0) + count;
  return null;
}

function damageCounters(ctx) {
  const { step } = ctx;
  const amount = (step.count || 1) * 10;
  const onOpponent = /opponent/i.test(step.target || '');
  const side = onOpponent ? ctx.opponent : ctx.player;
  if (!side) return skip(ctx, 'no_opponent');
  const victimPlayerId = side.playerId;
  const attackerPlayerId = onOpponent ? ctx.player?.playerId : ctx.opponent?.playerId;
  // Ability counters (moveDamageAbility) are an opponent's Ability effect: Fusion Strike
  // Energy prevents them on its host. Trainers keep the effect shield's own path.
  const shieldKind = step.abilityShield && onOpponent ? 'ability' : null;
  const shieldBlocks = (root) => {
    if (!shieldKind || !specialEnergyShielded(side, root, shieldKind, ctx.draft.stadium)) return false;
    ctx.events.push({
      type: 'damagePrevented',
      instanceId: root.instanceId,
      reason: 'special-energy-ability',
    });
    return true;
  };
  // Battle Cage (design 075 slice 12): effect-placed counters on Benched Pokémon are
  // prevented (damage from attacks is still taken, so only this counter path is gated).
  const benchCountersBlocked = stadiumBlocksBenchCountersFor(
    ctx.draft?.stadium?.card || ctx.draft?.stadium
  );
  const targets = (
    /this pokémon|^self$/.test(step.target || '')
      ? [rootsOf(side).find((c) => c.instanceId === (ctx.sourceCard?.attachedTo ?? ctx.sourceCard?.instanceId))].filter(Boolean)
      : /active/i.test(step.target || '')
        ? [activeOf(side)].filter(Boolean)
        : rootsOf(side)
  ).filter(
    (root) =>
      (!step.gxExOnly || isGxOrEx(topCardOf(side, root) || root)) &&
      !shieldBlocks(root) &&
      !effectShieldBlocks(ctx, side, root) &&
      !(benchCountersBlocked && zoneIdOf(side, root) === 'bench')

  );

  const apply = (card, placed = amount) => {
    card.damage = (card.damage || 0) + placed;
    ctx.events.push({ type: 'damageUpdated', instanceId: card.instanceId, damage: card.damage });
    markCountersPlaced(ctx, card, victimPlayerId, attackerPlayerId);
  };

  if (step.distribute) return distributeDamageCounters(ctx, targets, (card) => apply(card, 10));

  // "choose 2 of your opponent's Pokémon and put 2 damage counters on each of them"
  const targetCount = step.targetCount || 1;
  if (ctx.selection) {
    for (const card of pickById(targets, ctx.selection).slice(0, targetCount)) apply(card);
    return null;
  }
  if (targets.length === 0) return skip(ctx, 'no_target');
  if (targets.length <= targetCount) {
    targets.forEach((card) => apply(card));
    return null;
  }
  const which = targetCount > 1 ? `${targetCount} Pokémon` : 'a Pokémon';
  return ctx.ask({
    prompt: `${sourceName(ctx, 'Trainer')}: Choose ${which} to put ${step.count} damage counters on`,
    options: targets,
    min: targetCount,
    max: targetCount,
  });
}

const isGxOrEx = (card) => isGxCard(card) || /-EX$/.test(String(card?.name || ''));

// "Put 6 damage counters on your opponent's Pokémon in any way you like": one counter per pick,
// so the player splits them freely; `memo.remaining` carries the count across prompts.
function distributeDamageCounters(ctx, targets, placeOne) {
  let remaining = ctx.memo?.remaining ?? (ctx.step.count || 1);
  if (ctx.selection) {
    const [card] = pickById(targets, ctx.selection);
    if (!card) return skip(ctx, 'target_not_found');
    placeOne(card);
    remaining -= 1;
  }
  if (remaining <= 0) return null;
  if (targets.length === 0) return skip(ctx, 'no_target');
  return ctx.ask({
    prompt: `${sourceName(ctx, 'Trainer')}: Put a damage counter on 1 of your opponent's Pokémon (${remaining} left)`,
    options: targets,
    min: 1,
    max: 1,
    memo: { remaining },
  });
}

// Pseudo-option ids for "how many counters" prompts: -101 = 1 counter, -102 = 2, …
// (negative so they never collide with card instanceIds or BARGAIN_YES/NO).
const COUNTER_OPTION_BASE = -100;
const counterCountOption = (n) => COUNTER_OPTION_BASE - n;
function counterCountFromOption(id) {
  const n = COUNTER_OPTION_BASE - Number(id);
  return Number.isInteger(n) && n >= 1 ? n : null;
}

// Lethal counters must become a Knock Out. handleKnockout lives in reduce.mjs, which imports
// this module (importing it back would be circular), so the placement is marked for the
// reducer's post-command sweep. `attackerPlayerId` null awards the KO to the victim's opponent.
function markCountersPlaced(ctx, card, victimPlayerId, attackerPlayerId) {
  ctx.events.push({
    type: 'damageCountersPlaced',
    instanceId: card.instanceId,
    victimPlayerId,
    attackerPlayerId,
    damage: card.damage,
  });
}

function maxMovableCounters(step, from) {
  return Math.min(step.count || 1, Math.floor((from.damage || 0) / 10));
}

function moveDamageCounters(ctx, from, to, counters) {
  const { player, opponent } = ctx;
  // Patrat CR: "Damage counters on each Pokémon … can't be moved to other
  // Pokémon." Every counter-movement handler funnels through here.
  if (damageCounterMoveLocked(ctx)) {
    return skip(ctx, 'damage_counter_move_locked');
  }
  const moved = counters * 10;
  from.damage -= moved;
  to.damage = (to.damage || 0) + moved;
  ctx.events.push({ type: 'damageUpdated', instanceId: from.instanceId, damage: from.damage });
  ctx.events.push({ type: 'damageUpdated', instanceId: to.instanceId, damage: to.damage });
  markCountersPlaced(ctx, to, opponent.playerId, player.playerId);
  return null;
}

// Adrena-Brain: "if this Pokémon has any {D} Energy attached, you may move up to 3
// damage counters from 1 of your Pokémon to 1 of your opponent's Pokémon."
function moveOwnDamageToOpponent(ctx) {
  const { step, player, opponent } = ctx;
  if (!opponent) return skip(ctx, 'no_opponent');
  const sources = rootsOf(player).filter((c) => (c.damage || 0) > 0);
  // Fusion Strike Energy: the counters an opponent's Ability would place on its host
  // are prevented, so the host is not a legal destination.
  const destinations = rootsOf(opponent).filter((root) => {
    if (step.toActiveOnly && !(opponent.zones.active || []).includes(root)) return false;
    if (!specialEnergyShielded(opponent, root, 'ability', ctx.draft.stadium)) return !effectShieldBlocks(ctx, opponent, root);
    ctx.events.push({
      type: 'damagePrevented',
      instanceId: root.instanceId,
      reason: 'special-energy-ability',
    });
    return false;
  });

  if (ctx.selection && ctx.memo?.toId != null) {
    const from = sources.find((c) => c.instanceId === ctx.memo.fromId);
    const to = destinations.find((c) => c.instanceId === ctx.memo.toId);
    const counters = counterCountFromOption(ctx.selection[0]);
    if (!from || !to || counters == null) return skip(ctx, 'target_not_found');
    return moveDamageCounters(ctx, from, to, Math.min(counters, maxMovableCounters(step, from)));
  }

  if (ctx.selection && ctx.memo?.fromId != null) {
    const from = sources.find((c) => c.instanceId === ctx.memo.fromId);
    const to = destinations.find((c) => c.instanceId === ctx.selection[0]);
    if (!from || !to) return skip(ctx, 'target_not_found');
    const maxCounters = maxMovableCounters(step, from);
    // "up to N": the player picks how many; a fixed count, or only 1 available, moves at once.
    if (!step.upTo || maxCounters <= 1) return moveDamageCounters(ctx, from, to, maxCounters);
    return ctx.ask({
      prompt: `${sourceName(ctx, 'Ability')}: How many damage counters to move?`,
      options: Array.from({ length: maxCounters }, (_, i) => ({
        instanceId: counterCountOption(maxCounters - i),
        name: `${maxCounters - i} damage counter${maxCounters - i === 1 ? '' : 's'}`,
      })),
      min: 1,
      max: 1,
      memo: { fromId: from.instanceId, toId: to.instanceId },
    });
  }

  if (ctx.selection) {
    const from = sources.find((c) => c.instanceId === ctx.selection[0]);
    if (!from) return skip(ctx, 'target_not_found');
    return ctx.ask({
      prompt: `${sourceName(ctx, 'Ability')}: Choose your opponent's Pokémon to move the damage counters to`,
      options: destinations,
      min: 1,
      max: 1,
      memo: { fromId: from.instanceId },
    });
  }

  if (step.requiresAttachedEnergy) {
    const anyEnergy = step.requiresAttachedEnergy === 'any';
    const what = `{${step.requiresAttachedEnergy.toUpperCase()}} Energy`;
    const hasEnergy = attachedCards(player, sourceRoot(ctx)?.instanceId).some(
      (c) => isEnergy(c) && (anyEnergy || matchesSearch(c, what))
    );
    if (!hasEnergy) return skip(ctx, 'energy_condition_unmet');
  }
  if (sources.length === 0 || destinations.length === 0) return skip(ctx, 'no_damage_to_move');
  return ctx.ask({
    prompt: `${sourceName(ctx, 'Ability')}: Choose 1 of your Pokémon to move damage counters from`,
    options: sources,
    min: 1,
    max: 1,
  });
}

function fossilItem(ctx) {
  const { player, step, sourceCard } = ctx;
  const card = (player.zones.board || []).find((c) => c.instanceId === sourceCard?.instanceId);
  if (!card) return skip(ctx, 'card_not_on_board');
  if (benchRootsOf(player).length >= benchLimitIn(ctx, player)) return skip(ctx, 'bench_full');
  removeFromZones(player, card);
  becomeFossilPokemon(card, { hp: step.hp, turnNumber: ctx.draft?.turn?.number ?? null });
  player.zones.bench.push(card);
  ctx.events.push({ type: 'cardMoved', instanceId: card.instanceId, from: 'board', to: 'bench', playerId: player.playerId });
  return null;
}

// Scoop Up Cyclone (keeps attached cards) / Professor Turo's Scenario (discards them).
function returnPokemonToHand(ctx) {
  const { player, opponent, step } = ctx;
  // Minion of Team Rocket: the opponent's chosen Benched Pokémon and every attached
  // card go back to the opponent's hand.
  if (step.side === 'opponent') {
    if (!opponent) return skip(ctx, 'no_opponent');
    const bench = benchRootsOf(opponent).filter((root) => !effectShieldBlocks(ctx, opponent, root));
    const returnRoot = (root) => {
      for (const card of [root, ...attachedCards(opponent, root.instanceId)]) {
        removeFromZones(opponent, card);
        resetLeftPlay(card);
        opponent.zones.hand.push(card);
      }
      ctx.events.push({
        type: 'cardMoved',
        instanceId: root.instanceId,
        from: 'bench',
        to: 'hand',
        playerId: opponent.playerId,
      });
      return null;
    };
    if (ctx.selection) {
      const root = bench.find((c) => c.instanceId === ctx.selection[0]);
      return root ? returnRoot(root) : skip(ctx, 'target_not_found');
    }
    if (bench.length === 0) return skip(ctx, 'no_opponent_bench');
    if (bench.length === 1) return returnRoot(bench[0]);
    return ctx.ask({
      prompt: `${sourceName(ctx, 'Trainer')}: Choose 1 of your opponent's Benched Pokémon to return to their hand`,
      options: bench,
      min: 1,
      max: 1,
    });
  }

  const roots = rootsOf(player).filter((root) => returnLimitsAllow(player, root, step));

  if (ctx.memo?.phase === 'promote') return promoteChosenActive(ctx);

  if (ctx.selection) {
    const root = roots.find((c) => c.instanceId === ctx.selection[0]);
    if (!root) return skip(ctx, 'target_not_found');
    const wasActive = zoneIdOf(player, root) === 'active';
    for (const card of [root, ...attachedCards(player, root.instanceId)]) {
      removeFromZones(player, card);
      // Acerola: the Pokémon comes back to the hand as a fresh card, without its damage counters.
      resetLeftPlay(card);
      const keep = step.keepAttached || isPokemon(card);
      if (keep) player.zones.hand.push(card);
      else discardCardToPlayerZone(player, card);
    }
    ctx.events.push({ type: 'cardMoved', instanceId: root.instanceId, from: wasActive ? 'active' : 'bench', to: 'hand', playerId: player.playerId });
    return wasActive ? promoteAfterActiveLeaves(ctx, 'Trainer') : null;
  }

  const options = roots.filter((root) => mayLeavePlay(player, root));
  if (options.length === 0) return skip(ctx, 'no_pokemon');
  return ctx.ask({
    prompt: `${sourceName(ctx, 'Trainer')}: Choose 1 of your Pokémon to put into your hand`,
    options,
    min: 1,
    max: 1,
  });
}

// Resumes the `promote` prompt of promoteAfterActiveLeaves.
function promoteChosenActive(ctx) {
  const newActive = benchRootsOf(ctx.player).find((c) => c.instanceId === ctx.selection?.[0]);
  if (newActive) promoteToActive(ctx.player, newActive, ctx.events, ctx.draft?.turn?.number);
  return null;
}

// Pokémon SP carry their owner's mark after the name: G, GL, FB, C or 4 (Garchomp C LV.X).
const POKEMON_SP_NAME = / (?:G|GL|FB|C|4)(?: LV\.X)?$/;

const colorless = (card) => (card.types || []).some((type) => String(type).toLowerCase() === 'colorless');

// The printed limits of a returnPokemonToHand step (trainer-effects.mjs returnPokemonLimits).
function returnLimitsAllow(player, root, step) {
  const top = topCardOf(player, root) || root;
  if (step.damagedOnly && !(root.damage > 0)) return false;
  if (step.basicOnly && stageOf(top) !== 'Basic') return false;
  if (step.pokemonType && !(step.pokemonType === 'c' ? colorless(top) : pokemonHasType(top, step.pokemonType))) return false;
  if (step.excludeVGx && (isVCard(top) || isGxCard(top))) return false;
  if (step.spOnly && !POKEMON_SP_NAME.test(String(top.name || ''))) return false;
  return true;
}

function promoteToActive(player, benchRoot, events, turnNumber = 1) {
  for (const card of [benchRoot, ...attachedCards(player, benchRoot.instanceId)]) {
    removeFromZones(player, card);
    player.zones.active.push(card);
  }
  benchRoot.movedToActiveTurn = Math.max(1, Number(turnNumber) || 1);
  events.push({ type: 'pokemonPromoted', playerId: player.playerId, instanceId: benchRoot.instanceId });
}

function swapFilterMatches(card, filter) {
  if (!isPokemon(card)) return false;
  if (filter === 'Basic Pokémon') return stageOf(card) === 'Basic';
  if (filter === 'Pokémon ex (Ogerpon)') return /ogerpon.* ex$/i.test(card.name || '');
  return true;
}

// Ogre's Mask-style: a Pokémon in the discard pile takes the place of one in play.
function swapWithDiscard(ctx) {
  const { player, step } = ctx;
  const discardOptions = player.zones.discard.filter((c) => swapFilterMatches(c, step.filter));
  const inPlay = rootsOf(player).filter(
    (root) => topCardOf(player, root) === root && swapFilterMatches(root, step.filter)
  );

  if (ctx.memo?.phase === 'inPlay') {
    const incoming = discardOptions.find((c) => c.instanceId === ctx.memo.discardId);
    const outgoing = inPlay.find((c) => c.instanceId === ctx.selection?.[0]);
    if (!incoming || !outgoing) return skip(ctx, 'target_not_found');
    const zone = player.zones[zoneIdOf(player, outgoing)];
    removeFromZones(player, incoming);
    zone.splice(zone.indexOf(outgoing), 1, incoming);
    incoming.damage = outgoing.damage || 0;
    copyConditions(outgoing, incoming);
    for (const card of attachedCards(player, outgoing.instanceId)) card.attachedTo = incoming.instanceId;
    resetLeftPlay(outgoing);
    discardCardToPlayerZone(player, outgoing);
    ctx.events.push({ type: 'pokemonSwapped', playerId: player.playerId, instanceId: incoming.instanceId, replacedInstanceId: outgoing.instanceId });
    return null;
  }

  if (ctx.selection) {
    const incoming = discardOptions.find((c) => c.instanceId === ctx.selection[0]);
    if (!incoming) return skip(ctx, 'target_not_found');
    return ctx.ask({
      prompt: `${sourceName(ctx, 'Trainer')}: Choose the Pokémon in play to switch with ${incoming.name}`,
      options: inPlay,
      min: 1,
      max: 1,
      memo: { phase: 'inPlay', discardId: incoming.instanceId },
    });
  }
  if (discardOptions.length === 0 || inPlay.length === 0) return skip(ctx, 'no_swap_candidates');
  return ctx.ask({
    prompt: `${sourceName(ctx, 'Trainer')}: Choose a Pokémon in your discard pile`,
    options: discardOptions,
    min: 1,
    max: 1,
  });
}

function revealOpponentDeckBench(ctx) {
  const { opponent, step } = ctx;
  if (!opponent) return skip(ctx, 'no_opponent');
  const deck = opponent.zones.deck;
  const revealed = deck.slice(0, Math.min(step.count || 5, deck.length));
  const basics = revealed.filter((c) => isPokemon(c) && stageOf(c) === 'Basic');
  const slots = Math.max(0, benchLimitIn(ctx, opponent) - benchRootsOf(opponent).length);

  const finish = () => {
    shuffleDeck(opponent, ctx);
    return null;
  };

  if (ctx.selection) {
    for (const card of pickById(basics, ctx.selection).slice(0, slots)) {
      removeFromZones(opponent, card);
      opponent.zones.bench.push(card);
      ctx.events.push({ type: 'cardMoved', instanceId: card.instanceId, from: 'deck', to: 'bench', playerId: opponent.playerId });
    }
    return finish();
  }
  ctx.events.push({
    type: 'cardsRevealed',
    playerId: opponent.playerId,
    cards: namedCards(revealed),
  });
  if (basics.length === 0 || slots === 0) return finish();
  return ctx.ask({
    prompt: `${sourceName(ctx, 'Trainer')}: Put any Basic Pokémon you find onto your opponent's Bench`,
    options: basics,
    min: 0,
    max: Math.min(slots, basics.length),
  });
}

function attachMultipleFromDiscard(ctx) {
  const { player, step } = ctx;
  const targets = rootsOf(player).filter((root) => rootMatchesTarget(player, root, step.target));
  const energies = player.zones.discard.filter((c) => matchesSearch(c, step.energy || 'Basic Energy') && isEnergy(c));

  if (ctx.memo?.phase === 'energy') {
    const target = targets.find((c) => c.instanceId === ctx.memo.targetId);
    if (!target) return skip(ctx, 'target_not_found');
    for (const energy of pickById(energies, ctx.selection)) attachTo(player, energy, target, ctx.events);
    return null;
  }

  const askEnergy = (target) =>
    ctx.ask({
      prompt: `${sourceName(ctx, 'Trainer')}: Attach up to ${step.count || 2} ${step.energy || 'Basic Energy'} to ${(topCardOf(player, target) || target).name}`,
      options: energies,
      min: 0,
      max: Math.min(step.count || 2, energies.length),
      memo: { phase: 'energy', targetId: target.instanceId },
    });

  if (ctx.selection) {
    const target = targets.find((c) => c.instanceId === ctx.selection[0]);
    if (!target) return skip(ctx, 'target_not_found');
    return askEnergy(target);
  }
  if (targets.length === 0 || energies.length === 0) return skip(ctx, 'no_energy_or_target');
  if (targets.length === 1) return askEnergy(targets[0]);
  return ctx.ask({
    prompt: `${sourceName(ctx, 'Trainer')}: Choose ${step.target || '1 of your Pokémon'}`,
    options: targets,
    min: 1,
    max: 1,
  });
}

// Bother-Bot: a random card from the opponent's hand trades places with a random face-down Prize.
function opponentPrizeHandSwap(ctx) {
  const { opponent, activeRng } = ctx;
  if (!opponent) return skip(ctx, 'no_opponent');
  if (playerShieldBlocks(ctx, opponent)) return skip(ctx, 'effect_shield');
  const prizes = opponent.zones.prizes;
  const hand = opponent.zones.hand;
  if (prizes.length === 0 || hand.length === 0) return skip(ctx, 'no_prize_or_hand');
  const roll = (n) => Math.floor((activeRng ? activeRng.next() : 0) * n);
  const prizeIndex = roll(prizes.length);
  const handIndex = roll(hand.length);
  const [prize] = prizes.splice(prizeIndex, 1, hand[handIndex]);
  hand.splice(handIndex, 1, prize);
  prizes[prizeIndex].revealed = true;
  ctx.events.push({ type: 'prizeHandSwapped', playerId: opponent.playerId });
  return null;
}

function revealOpponentHand(ctx) {
  const hand = ctx.opponent?.zones?.hand || [];
  ctx.events.push({
    type: 'cardsRevealed',
    playerId: ctx.opponent?.playerId,
    revealedTo: ctx.playerId,
    cards: namedCards(hand),
  });
  return hand;
}

function revealOpponentHandDiscard(ctx) {
  const { opponent, step } = ctx;
  if (!opponent) return skip(ctx, 'no_opponent');
  if (playerShieldBlocks(ctx, opponent)) return skip(ctx, 'effect_shield');
  const matches = opponent.zones.hand.filter((c) => matchesSearch(c, step.what || 'Item'));
  if (ctx.selection) {
    for (const card of pickById(matches, ctx.selection)) discardCard(ctx.draft, card, ctx.events);
    return null;
  }
  revealOpponentHand(ctx);
  if (matches.length === 0) return null;
  // "Discard 2 …" is mandatory (Team Skull Grunt); only a printed "up to N"
  // lets the player discard fewer (Eri). min 0 here made the mandatory card
  // optional (audit S&M F7).
  const max = Math.min(step.count || 2, matches.length);
  return ctx.ask({
    prompt: `${sourceName(ctx, 'Trainer')}: Discard ${step.upTo ? 'up to ' : ''}${max} ${
      step.what || 'Item'
    } cards from your opponent's hand`,
    options: matches,
    min: step.upTo ? 0 : max,
    max,
  });
}

function opponentHandBottom(ctx) {
  const { opponent, step } = ctx;
  if (!opponent) return skip(ctx, 'no_opponent');
  if (playerShieldBlocks(ctx, opponent)) return skip(ctx, 'effect_shield');
  const matches = opponent.zones.hand.filter((c) => step.what === 'Energy' ? isEnergy(c) : true);
  if (ctx.selection) {
    const card = matches.find((c) => c.instanceId === ctx.selection[0]);
    if (card) {
      removeFromZones(opponent, card);
      opponent.zones.deck.push(card);
      ctx.events.push({ type: 'cardsMovedToDeckBottom', count: 1, playerId: opponent.playerId });
      // "Your opponent may draw a card": drawing is never worse for them, so it is applied.
      if (step.optionalOpponentDraw) drawCards(opponent, 1, ctx.events);
    }
    return null;
  }
  revealOpponentHand(ctx);
  if (matches.length === 0) return null;
  return ctx.ask({
    prompt: `${sourceName(ctx, 'Trainer')}: Choose a card from your opponent's hand to put on the bottom of their deck`,
    options: matches,
    min: 1,
    max: 1,
  });
}

/**
 * Hisuian Zoroark VSTAR Phantom Thief (set.json record customhb-1344, from cardback): "look at your
 * opponent's hand and put a non-ACE SPEC card from it into your hand." Looking reveals the hand to the
 * player; the card taken is theirs to choose among the cards the filter allows.
 */
function takeOpponentHandCardAbility(ctx) {
  const { player, opponent, step } = ctx;
  if (!opponent) return skip(ctx, 'no_opponent');
  if (playerShieldBlocks(ctx, opponent)) return skip(ctx, 'effect_shield');
  const takeable = (card) => (step.what === 'non-ace spec' ? !isAceSpecCard(card) : matchesSearch(card, step.what));
  const matches = opponent.zones.hand.filter(takeable);
  if (ctx.selection) {
    const [card] = pickById(matches, ctx.selection);
    if (!card) return skip(ctx, 'card_not_found');
    removeFromZones(opponent, card);
    player.zones.hand.push(card);
    ctx.events.push({ type: 'cardMoved', instanceId: card.instanceId, from: 'hand', to: 'hand', playerId: player.playerId });
    return null;
  }
  revealOpponentHand(ctx);
  if (matches.length === 0) return skip(ctx, 'no_matching_card');
  return ctx.ask({
    prompt: `${sourceName(ctx, 'Ability')}: Choose a card from your opponent's hand to put into your hand`,
    options: matches,
    min: 1,
    max: 1,
  });
}

function askDiscardDownTo(ctx, target, count, memo) {
  const excess = target.zones.hand.length - count;
  if (excess <= 0) return null;
  return ctx.ask({
    player: target.playerId,
    prompt: `${sourceName(ctx, 'Trainer')}: Discard ${excess} card${excess > 1 ? 's' : ''} until you have ${count} in your hand`,
    options: target.zones.hand,
    min: excess,
    max: excess,
    memo,
  });
}

function discardSelectedFromHand(ctx, target) {
  const chosen = pickById(target.zones.hand, ctx.selection);
  for (const card of chosen) {
    removeFromZones(target, card);
    discardCardToPlayerZone(target, card);
  }
  ctx.events.push({
    type: 'cardsDiscarded',
    playerId: target.playerId,
    cards: namedCards(chosen),
  });
}

function opponentDiscardUntil(ctx) {
  const { opponent, step } = ctx;
  if (!opponent) return skip(ctx, 'no_opponent');
  if (playerShieldBlocks(ctx, opponent)) return skip(ctx, 'effect_shield');
  if (ctx.selection) {
    discardSelectedFromHand(ctx, opponent);
    return null;
  }
  return askDiscardDownTo(ctx, opponent, step.count || 3, {});
}

function eachPlayerDiscardUntil(ctx) {
  const { player, opponent, step } = ctx;
  const count = step.count || 5;
  // Milotic Dew Guard (I219): a shielded opponent's hand sits the Supporter out.
  const order = [opponent, player].filter((side) => side && !playerShieldBlocks(ctx, side));
  if (!step.opponentFirst) order.reverse();
  let turn = ctx.memo?.turn ?? 0;

  if (ctx.selection) {
    discardSelectedFromHand(ctx, order[turn]);
    turn += 1;
  }
  for (; turn < order.length; turn++) {
    const choice = askDiscardDownTo(ctx, order[turn], count, { turn });
    if (choice) return choice;
  }
  return null;
}

function hasAbility(card) {
  return Boolean(card.ability) || (Array.isArray(card.abilities) && card.abilities.length > 0);
}

function evolvesFromTop(player, card) {
  return rootsOf(player).filter((root) => {
    const top = topCardOf(player, root);
    return evolvesOnto(card, top) && formsAllowEvolution(card, top);
  });
}

// Salvatore: search the deck for an Evolution card and put it onto the Pokémon it evolves from.
// Design 075 slice 10 target family (rules/attack-steps.mjs): `self` evolves only the source
// Pokémon (Kakuna Dangerous Evolution, Dwebble Ascension…), `chooseOne` picks 1 of your
// Pokémon first (Diancie Sparkling Wish, Leavanny Nurturing; typeFilter narrows it, Super
// Growth sets chainStage2), `eachBenched` evolves every Benched Pokémon (Vivillon Evo-Powder,
// Celebi Amazing Bloom; basicOnly for Leafeon-GX Grand Bloom-GX), `chooseUpTo` picks up to
// `count` (Team Rocket's Nidorina Dark Awakening) or up to a coin tally (`flipCount`,
// Clefable Moonlit Miracle). An attack-borne searchEvolve bypasses the first-turn and
// just-played bans (compendium 342, 2054); a trainer needs the printed Wally exception
// (`printedEvolveTiming`, which never lifts the evolved-this-turn gate). Grand Tree sets `step.chainStage2`, which offers the matching
// Stage 2 from the deck as a second, chained evolve onto the same Pokémon (printed exception
// on that card; the chain never skips a stage, compendium 1212). `step.ontoSource` is the
// legacy spelling of `self` (Kakuna: "… evolves from Kakuna and put it onto Kakuna").
function searchEvolve(ctx) {
  const { player, step } = ctx;
  const deck = player.zones.deck;
  // No evolving on the first turn of either player (turns 1–2) and no evolving a Pokémon
  // played this turn — unless the evolution is the effect itself: an attack's search-evolve
  // (compendium 342, 2054) or an Ability's (compendium Emerge/Pupate) both bypass the bans.
  // A Trainer's printed "first turn or … put into play this turn" (Wally, Salvatore) lifts the
  // first-turn and just-played gates only: a Pokémon that evolved this turn stays gated.
  const effectEvolves = ctx.effectType === 'attackSteps' || ctx.effectType === 'ability';
  const gameTurn = ctx.draft?.turn?.number;
  const onFirstTurns = !effectEvolves && !step.printedEvolveTiming && gameTurn != null && gameTurn <= 2;
  // The just-played and once-per-turn gates from canEvolve; an evolution-speed Stadium lifts them.
  const evolvedOrPlayedThisTurn = (root) =>
    !effectEvolves &&
    gameTurn != null &&
    ((!step.printedEvolveTiming && root.enteredPlayTurn === gameTurn) || Boolean(player.flags?.evolved?.[root.instanceId]));
  // Ascension GX names the card it puts onto this Pokémon, so its "evolves from" line is not read.
  const nameKey = (name) => String(name || '').toLowerCase().replace(/-/g, ' ').replace(/\s+/g, ' ').trim();
  const isNamed = (card) => !step.named || nameKey(card.name) === nameKey(step.named);
  const rootsFor = (card) =>
    step.named ? [sourceRoot(ctx)].filter(Boolean) : evolvesFromTop(player, card);
  const selfOnly = (root) => root.instanceId === sourceRoot(ctx)?.instanceId;
  const matchesType = (root) =>
    !step.typeFilter || pokemonHasType(topCardOf(player, root), String(step.typeFilter).toLowerCase());
  const inZone = (root, zone) => zoneIdOf(player, root) === zone;

  const evolveTargets = (card) => {
    if (onFirstTurns) return [];
    return rootsFor(card).filter(
      (root) =>
        (step.target === 'self' || step.ontoSource ? selfOnly(root) : true) &&
        (step.target === 'eachBenched' ? inZone(root, 'bench') : true) &&
        matchesType(root) &&
        (!evolvedOrPlayedThisTurn(root) ||
          stadiumAllowsSameTurnEvolution(ctx.draft?.stadium, { playerId: player.playerId, pokemon: root, evolution: card }) ||
          // Ange Floette: a Pokémon that evolved this turn may Mega Evolve, whatever puts the Mega in.
          stadiumAllowsSameTurnMegaEvolution(stadiumFor(ctx.draft, player.playerId), {
            evolution: card,
            evolvedThisTurn: evolvedThisTurn(zoneOfRoot(player, root) || [], root, gameTurn),
          }) ||
          // Area Zero Underdepths: the same for a Tera card.
          stadiumAllowsSameTurnTeraEvolution(stadiumFor(ctx.draft, player.playerId), {
            evolution: card,
            evolvedThisTurn: evolvedThisTurn(zoneOfRoot(player, root) || [], root, gameTurn),
          }))
    );
  };

  const evolveOnto = (card, root) => evolveInPlay(ctx, card, root);

  // The chained step: the deck's Stage 2 for the card just put into play, onto the same root.
  // Declining, or having no match, ends the chain. The deck is shuffled once, when it ends.
  const chainStage2 = (evolvedCard, root) => {
    if (!step.chainStage2) {
      shuffleDeck(player, ctx);
      return null;
    }
    // "a Stage 2 Pokémon that evolves from that Pokémon": not a MEGA, Tera or VMAX of the same name.
    const candidates = deck.filter(
      (c) =>
        isPokemon(c) &&
        normalizeStage(c.stage) === 'Stage 2' &&
        evolvesOnto(c, evolvedCard) &&
        formsAllowEvolution(c, evolvedCard)
    );
    if (candidates.length === 0) {
      shuffleDeck(player, ctx);
      return null;
    }
    return ctx.ask({
      prompt: `${sourceName(ctx, 'Trainer')}: Select a Stage 2 that evolves from ${evolvedCard.name}`,
      options: candidates,
      min: 0,
      max: 1,
      memo: { phase: 'stage2', rootId: root.instanceId },
    });
  };

  if (ctx.memo?.phase === 'stage2') {
    const card = deck.find((c) => c.instanceId === ctx.selection?.[0]);
    const root = rootsOf(player).find((c) => c.instanceId === ctx.memo.rootId);
    if (card && root) evolveOnto(card, root);
    shuffleDeck(player, ctx);
    return null;
  }

  if (ctx.memo?.phase === 'target') {
    const card = deck.find((c) => c.instanceId === ctx.memo.cardId);
    const root = card && evolveTargets(card).find((c) => c.instanceId === ctx.selection?.[0]);
    if (!card || !root) {
      shuffleDeck(player, ctx);
      return null;
    }
    evolveOnto(card, root);
    return chainStage2(card, root);
  }

  // ── Target-first flows (design 075 slice 10): pick the Pokémon, then its Evolution card. ──
  const deckEvolutionsFrom = (root) =>
    deck.filter(
      (c) => isPokemon(c) && evolvesFromTop(player, c).some((r) => r.instanceId === root.instanceId)
    );
  const rootsWithCandidates = (roots) => roots.filter((root) => deckEvolutionsFrom(root).length > 0);
  const allRoots = () => rootsOf(player).filter(matchesType);

  // Walk a queue of chosen roots, evolving each from the deck; shuffle once at the end.
  const evolveQueue = (queue) => {
    const memo = ctx.memo?.phase === 'queue' ? ctx.memo : { queue: queue.map((r) => r.instanceId), index: 0 };
    if (ctx.selection && ctx.memo?.phase === 'queue') {
      const root = rootsOf(player).find((c) => c.instanceId === memo.queue[memo.index]);
      const card = deck.find((c) => c.instanceId === ctx.selection?.[0]);
      if (!root || !card) {
        shuffleDeck(player, ctx);
        return null;
      }
      evolveOnto(card, root);
      memo.index += 1;
    }
    for (; memo.index < memo.queue.length; memo.index++) {
      const root = rootsOf(player).find((c) => c.instanceId === memo.queue[memo.index]);
      if (!root) continue;
      const candidates = deckEvolutionsFrom(root);
      if (candidates.length === 0) continue;
      return ctx.ask({
        prompt: `${sourceName(ctx, 'Trainer')}: Select a card that evolves from ${topCardOf(player, root).name}`,
        options: candidates,
        min: 0,
        max: 1,
        memo: { phase: 'queue', queue: memo.queue, index: memo.index },
      });
    }
    shuffleDeck(player, ctx);
    return null;
  };

  if (step.target === 'self') {
    const root = sourceRoot(ctx);
    if (!root) {
      shuffleDeck(player, ctx);
      return null;
    }
    return evolveQueue([root]);
  }

  if (step.target === 'eachBenched') {
    const bench = benchRootsOf(player).filter(
      (root) => (!step.basicOnly || topCardOf(player, root) === root) && matchesType(root)
    );
    return evolveQueue(rootsWithCandidates(bench));
  }

  if (step.target === 'chooseUpTo') {
    // Resume: the target pick was answered — walk the chosen roots (Moonlit Miracle's
    // flip tally stays memoized from the fresh run).
    if (ctx.selection && ctx.memo?.phase === 'queue') return evolveQueue([]);
    if (ctx.selection && ctx.memo?.phase === 'targets') {
      return evolveQueue(
        ctx.selection
          .map((id) => rootsOf(player).find((c) => c.instanceId === id))
          .filter(Boolean)
      );
    }
    let max = step.count;
    if (step.flipCount) {
      const memo = ctx.memo?.phase === 'targets' ? ctx.memo : { phase: 'targets', heads: null };
      if (memo.heads == null) {
        let heads = 0;
        for (let i = 0; i < Math.max(1, Number(step.flipCount) || 1); i++) {
          const face = ctx.activeRng ? flipCoin(ctx.activeRng) : 'heads';
          if (face === 'heads') heads += 1;
          ctx.events.push({ type: 'coinFlipped', playerId: player.playerId, face });
        }
        memo.heads = heads;
      }
      max = memo.heads;
    }
    const pool = rootsWithCandidates(allRoots());
    if (!max || max <= 0 || pool.length === 0) {
      shuffleDeck(player, ctx);
      return null;
    }
    return ctx.ask({
      prompt: `${sourceName(ctx, 'Trainer')}: Choose up to ${max} of your Pokémon`,
      options: pool,
      min: 0,
      max: Math.min(max, pool.length),
      memo: { phase: 'targets' },
    });
  }

  if (step.target === 'chooseOne') {
    if (ctx.memo?.phase === 'chooseOneTarget') {
      const root = rootsOf(player).find((c) => c.instanceId === ctx.selection?.[0]);
      if (!root) {
        shuffleDeck(player, ctx);
        return null;
      }
      const candidates = deckEvolutionsFrom(root);
      if (candidates.length === 0) {
        shuffleDeck(player, ctx);
        return null;
      }
      return ctx.ask({
        prompt: `${sourceName(ctx, 'Trainer')}: Select a card that evolves from ${topCardOf(player, root).name}`,
        options: candidates,
        min: 0,
        max: 1,
        memo: { phase: 'chooseOneCard', rootId: root.instanceId },
      });
    }
    if (ctx.memo?.phase === 'chooseOneCard') {
      const root = rootsOf(player).find((c) => c.instanceId === ctx.memo.rootId);
      const card = deck.find((c) => c.instanceId === ctx.selection?.[0]);
      if (!root || !card) {
        shuffleDeck(player, ctx);
        return null;
      }
      evolveOnto(card, root);
      return chainStage2(card, root);
    }
    const pool = rootsWithCandidates(allRoots());
    if (pool.length === 0) {
      shuffleDeck(player, ctx);
      return null;
    }
    return ctx.ask({
      prompt: `${sourceName(ctx, 'Trainer')}: Choose 1 of your Pokémon`,
      options: pool,
      min: 0,
      max: 1,
      memo: { phase: 'chooseOneTarget' },
    });
  }

  const candidates = deck.filter(
    (c) =>
      isPokemon(c) &&
      isNamed(c) &&
      evolveTargets(c).length > 0 &&
      !(step.noAbilities && hasAbility(c)) &&
      (!step.what || matchesSearch(c, step.what))
  );

  if (ctx.selection) {
    const card = candidates.find((c) => c.instanceId === ctx.selection[0]);
    if (!card) {
      shuffleDeck(player, ctx);
      return null;
    }
    const roots = evolveTargets(card);
    if (roots.length === 1) {
      evolveOnto(card, roots[0]);
      return chainStage2(card, roots[0]);
    }
    return ctx.ask({
      prompt: `${sourceName(ctx, 'Trainer')}: Choose the Pokémon to evolve into ${card.name}`,
      options: roots,
      min: 1,
      max: 1,
      memo: { phase: 'target', cardId: card.instanceId },
    });
  }

  if (candidates.length === 0) {
    shuffleDeck(player, ctx);
    return null;
  }
  return ctx.ask({
    prompt: `${sourceName(ctx, 'Trainer')}: Select a card that evolves from 1 of your Pokémon`,
    options: candidates,
    min: 0,
    max: 1,
  });
}

// Choice options must be cards, so a yes/no question uses two fixed pseudo-card ids.
export const BARGAIN_YES = -1;
export const BARGAIN_NO = -2;

// Lt. Surge's Bargain: the opponent picks whether each player takes a Prize card.
function prizeBargain(ctx) {
  const { player, opponent, step } = ctx;
  if (!opponent) {
    drawCards(player, step.drawCount || 4, ctx.events);
    return null;
  }
  if (ctx.selection) {
    if (ctx.selection[0] === BARGAIN_YES) {
      for (const p of [player, opponent]) {
        const prize = p.zones.prizes.shift();
        if (!prize) continue;
        p.zones.hand.push(prize);
        p.prizesTaken = (p.prizesTaken || 0) + 1;
        ctx.events.push({ type: 'prizeTaken', playerId: p.playerId, count: 1 });
      }
    } else {
      drawCards(player, step.drawCount || 4, ctx.events);
    }
    return null;
  }
  return ctx.ask({
    player: opponent.playerId,
    prompt: `${sourceName(ctx, 'Trainer')}: May each player take a Prize card? (No: your opponent draws ${step.drawCount || 4} cards)`,
    options: [
      { instanceId: BARGAIN_YES, name: 'Yes — each player takes a Prize card' },
      { instanceId: BARGAIN_NO, name: `No — opponent draws ${step.drawCount || 4} cards` },
    ],
    min: 1,
    max: 1,
  });
}

// Mount Coronet (customhb-1216): put 1 of your Prize cards into your hand, then put 1 card from your hand
// as a Prize card. The Prize count never changes, so no Prize is "taken" (no win check, no prize event).
function prizeSwap(ctx) {
  const { player } = ctx;
  const prizes = player.zones.prizes || [];
  if (ctx.memo?.prizeTakenId != null) {
    const [back] = pickById(player.zones.hand, ctx.selection || []);
    if (!back) return skip(ctx, 'no_card_chosen');
    removeFromZones(player, back);
    delete back.revealed;
    player.zones.prizes.push(back);
    ctx.events.push({ type: 'cardMoved', instanceId: back.instanceId, from: 'hand', to: 'prizes', playerId: player.playerId });
    return null;
  }
  if (ctx.selection) {
    const [prize] = pickById(prizes, ctx.selection);
    if (!prize) return skip(ctx, 'no_prize_chosen');
    prizes.splice(prizes.indexOf(prize), 1);
    delete prize.revealed;
    player.zones.hand.push(prize);
    ctx.events.push({ type: 'cardMoved', instanceId: prize.instanceId, from: 'prizes', to: 'hand', playerId: player.playerId });
    return ctx.ask({
      prompt: `${sourceName(ctx, 'Stadium')}: Choose a card from your hand to put as a Prize card`,
      options: player.zones.hand,
      min: 1,
      max: 1,
      memo: { prizeTakenId: prize.instanceId },
    });
  }
  if (prizes.length === 0) return skip(ctx, 'no_prize_cards');
  return ctx.ask({
    prompt: `${sourceName(ctx, 'Stadium')}: Choose a Prize card to put into your hand`,
    options: prizes,
    min: 1,
    max: 1,
  });
}

// Janine's Secret Art: for each chosen Pokémon, attach a matching Basic Energy from the deck.
function searchAttachEach(ctx) {
  const { player, step } = ctx;
  const targets = rootsOf(player).filter((root) => rootMatchesTarget(player, root, step.target));

  if (ctx.selection) {
    const active = activeOf(player);
    let attachedToActive = false;
    for (const root of pickById(targets, ctx.selection)) {
      const energy = player.zones.deck.find((c) => isEnergy(c) && matchesSearch(c, step.energy));
      if (!energy) break;
      attachTo(player, energy, root, ctx.events);
      if (root === active) attachedToActive = true;
    }
    shuffleDeck(player, ctx);
    if (step.poisonActive && attachedToActive) {
      addConditionInPlay(ctx.draft, active, 'Poisoned');
      ctx.events.push({ type: 'statusApplied', playerId: player.playerId, instanceId: active.instanceId, condition: 'Poisoned' });
    }
    return null;
  }
  if (targets.length === 0) {
    shuffleDeck(player, ctx);
    return null;
  }
  return ctx.ask({
    prompt: `${sourceName(ctx, 'Trainer')}: Choose up to ${step.count || 2} Pokémon to attach Energy to`,
    options: targets,
    min: 0,
    max: Math.min(step.count || 2, targets.length),
  });
}

// A Pokémon Tool played to the board without a target: attach it to a Pokémon without a Tool.
function attachTool(ctx) {
  const { player, sourceCard } = ctx;
  const tool = (player.zones.board || []).find((c) => c.instanceId === sourceCard?.instanceId);
  if (!tool) return skip(ctx, 'card_not_on_board');
  const targets = rootsOf(player).filter(
    (root) => !attachedCards(player, root.instanceId).some(isToolCard)
  );
  const target = targets.find((c) => c.instanceId === ctx.selection?.[0]) ||
    (targets.length === 1 ? targets[0] : null);
  if (target) {
    attachTo(player, tool, target, ctx.events);
    return null;
  }
  if (targets.length === 0) return skip(ctx, 'no_tool_target');
  return ctx.ask({
    prompt: `${sourceName(ctx, 'Pokémon Tool')}: Choose a Pokémon to attach ${tool.name} to`,
    options: targets,
    min: 1,
    max: 1,
  });
}

/**
 * I224: the Pokémon a WotC attach-Trainer (PlusPower, Defender, Koga's Ninja Trick, …) may go
 * on, by its printed target ("your Active Pokémon", "with Koga in its name"). Not a Tool, so
 * an attached Tool or another attach-Trainer never blocks it.
 */
export function legacyAttachTargets(player, card) {
  const spec = legacyAttachedTrainer(card);
  if (!spec) return [];
  const active = activeOf(player);
  return rootsOf(player).filter((root) =>
    attachTargetAllowed(spec, { top: topCardOf(player, root), isActive: root === active })
  );
}

/** Attaches an attach-Trainer and stamps the turn its printed discard timer counts from. */
export function attachLegacyTrainerTo(draft, player, card, root, events) {
  attachTo(player, card, root, events);
  card.attachedTurn = draft?.turn?.number || 1;
}

function attachLegacyTrainer(ctx) {
  const { player, sourceCard } = ctx;
  const card = (player.zones.board || []).find((c) => c.instanceId === sourceCard?.instanceId);
  if (!card) return skip(ctx, 'card_not_on_board');
  const targets = legacyAttachTargets(player, card);
  const target =
    targets.find((c) => c.instanceId === ctx.selection?.[0]) || (targets.length === 1 ? targets[0] : null);
  if (target) {
    attachLegacyTrainerTo(ctx.draft, player, card, target, ctx.events);
    return null;
  }
  if (targets.length === 0) return skip(ctx, 'no_attach_target');
  return ctx.ask({
    prompt: `${sourceName(ctx, 'Trainer')}: Choose a Pokémon to attach ${card.name} to`,
    options: targets,
    min: 1,
    max: 1,
  });
}

// ── I134a: auto/simple step kinds the executor's core switch never covered ──

// Full Heal / Double Full Heal — remove Special Conditions from the Active (or every own Pokémon).
function clearStatus(ctx) {
  const { player, step } = ctx;
  const targets = (step.target === 'allYourPokémon' ? rootsOf(player) : [activeOf(player)].filter(Boolean)).filter(
    (root) => !effectShieldBlocks(ctx, player, root)
  );
  if (targets.length === 0) return skip(ctx, 'no_target');
  for (const card of targets) {
    if (!hasAnyCondition(card) || !cureConditions(card)) continue;
    ctx.events.push({
      type: 'specialConditionUpdated',
      instanceId: card.instanceId,
      condition: null,
      conditions: [],
    });
  }
  return null;
}

function healCard(ctx, card, amount) {
  const oldDamage = card.damage || 0;
  if (oldDamage <= 0 || amount <= 0 || healLocked(card, ctx.draft?.turn?.number || 1)) return false;
  if (healBlockedByAbility(ctx.draft, card)) return false;
  card.damage = Math.max(0, oldDamage - amount);
  ctx.events.push({
    type: 'damageUpdated',
    instanceId: card.instanceId,
    damage: card.damage,
    healed: oldDamage - card.damage,
  });
  return true;
}

// Brock / Erika's Kindness / Tropical Wind — heal every damaged in-play Pokémon.
function healEachActive(ctx) {
  const { player, opponent, step } = ctx;
  if (stadiumBlocksHealing(ctx.draft.stadium)) return skip(ctx, 'healing_blocked');
  const amount = (step.amount || 0) * 10;
  const sides = step.scope === 'all' ? [player, opponent].filter(Boolean) : [player];
  let healed = 0;
  for (const side of sides) {
    for (const card of rootsOf(side)) {
      if (healCard(ctx, card, amount)) healed += 1;
    }
  }
  if (healed === 0) return skip(ctx, 'no_damaged_pokemon');
  return null;
}

// Paint Roller / Delinquent / Bonnie — discard the Stadium in play.
function discardStadium(ctx) {
  if (!ctx.draft.stadium) return skip(ctx, 'no_stadium');
  if (stadiumShieldedFromTrainer(ctx)) return skip(ctx, 'effect_shield');
  discardCurrentStadium(ctx.draft, ctx.events, ctx.playerId);
  return null;
}

// Karen / Lysandre's Trump Card — each player shuffles their discard pile into their deck.
// Karen moves only Pokémon; Lysandre's Trump Card moves every card.
function shuffleDiscardIntoDeck(ctx) {
  const sides = [ctx.player, ctx.opponent].filter(Boolean);
  let moved = 0;
  for (const side of sides) {
    const discard = side.zones.discard || [];
    const cards = (ctx.step.what === 'Pokémon' ? discard.filter(isPokemon) : [...discard]).filter((c) =>
      canLeaveDiscardTo(c, 'deck')
    );
    if (cards.length === 0) continue;
    for (const card of cards) {
      removeFromZones(side, card);
      side.zones.deck.push(card);
    }
    moved += cards.length;
    shuffleDeck(side, ctx);
  }
  if (moved === 0) return skip(ctx, 'empty_discard');
  return null;
}

// Energy Reset / Energy Flow — return any attached Energy (own) to hand.
function energyToHand(ctx) {
  const { player } = ctx;
  const attached = rootsOf(player)
    .flatMap((root) => attachedCards(player, root.instanceId))
    .filter(isEnergy);

  if (ctx.selection) {
    for (const energy of pickById(attached, ctx.selection)) returnEnergyToHand(player, energy, ctx.events);
    return null;
  }
  if (attached.length === 0) return skip(ctx, 'no_attached_energy');
  return ctx.ask({
    prompt: `${sourceName(ctx, 'Trainer')}: Choose any number of attached Energy to return to your hand`,
    options: attached,
    min: 0,
    max: attached.length,
  });
}

// Computer Error / Erika — each player draws up to N.
function eachPlayerDraw(ctx) {
  const { player, opponent, step } = ctx;
  const count = step.count || 0;
  drawCards(player, count, ctx.events);
  if (opponent) drawCards(opponent, count, ctx.events);
  return null;
}

// Moomoo Milk — flip N coins, then heal the chosen Pokémon by the heads total.
function healPerHeads(ctx) {
  const { player, step } = ctx;
  if (stadiumBlocksHealing(ctx.draft.stadium)) return skip(ctx, 'healing_blocked');
  let heads = ctx.memo?.heads;
  if (heads == null) {
    heads = 0;
    const coins = step.coins || 2;
    for (let i = 0; i < coins; i++) {
      const face = flipFace(ctx);
      if (face === 'heads') heads += 1;
      ctx.events.push({ type: 'coinFlipped', playerId: player.playerId, face });
    }
  }
  const amount = heads * (step.perHeads || 3) * 10;
  if (amount <= 0) return skip(ctx, 'no_healing');
  const candidates = rootsOf(player).filter((c) => (c.damage || 0) > 0 && !effectShieldBlocks(ctx, player, c));
  if (ctx.selection) {
    const target = candidates.find((c) => c.instanceId === ctx.selection[0]);
    if (!target) return skip(ctx, 'target_not_found');
    healCard(ctx, target, amount);
    return null;
  }
  if (candidates.length === 0) return skip(ctx, 'no_damaged_pokemon');
  if (candidates.length === 1) {
    healCard(ctx, candidates[0], amount);
    return null;
  }
  return ctx.ask({
    prompt: `${sourceName(ctx, 'Trainer')}: ${heads} heads — choose a Pokémon to heal`,
    options: candidates,
    min: 1,
    max: 1,
    memo: { heads },
  });
}

// Pseudo-option ids for Rotom Dex's "put them back in any order or shuffle them into your deck".
const REARRANGE_ORDER = -21;
const REARRANGE_SHUFFLE = -22;

// Pokédex / New Pokédex — the player reorders the top N cards of their deck. Rotom Dex—Poké Finder
// Mode (sm3-122, `orShuffle`) may instead shuffle them into the deck.
function rearrangeTop(ctx) {
  const { player, step } = ctx;
  const deck = player.zones.deck || [];
  const count = Math.min(step.count || 0, deck.length);
  if (count <= 1 && !step.orShuffle) return null;
  const viewed = deck.slice(0, count);

  if (step.orShuffle && !ctx.memo?.ordering) {
    if (ctx.selection?.[0] === REARRANGE_SHUFFLE) {
      if (ctx.activeRng) shuffleInPlace(ctx.activeRng, deck);
      ctx.events.push({ type: 'deckShuffled', playerId: player.playerId });
      return null;
    }
    if (ctx.selection?.[0] === REARRANGE_ORDER) {
      if (count <= 1) return null;
      return ctx.ask({
        prompt: `${sourceName(ctx, 'Trainer')}: Choose the order of the top ${count} cards (first is on top)`,
        options: viewed,
        min: count,
        max: count,
        memo: { ordering: true },
      });
    }
    if (count === 0) return null;
    ctx.events.push({ type: 'cardsLookedAt', playerId: player.playerId, count });
    return ctx.ask({
      prompt: `${sourceName(ctx, 'Trainer')}: Put the top ${count} cards back in any order, or shuffle them into your deck?`,
      options: [
        { instanceId: REARRANGE_ORDER, name: 'Put back in any order', type: 'option' },
        { instanceId: REARRANGE_SHUFFLE, name: 'Shuffle into deck', type: 'option' },
      ],
      min: 1,
      max: 1,
    });
  }

  if (ctx.selection) {
    const byId = new Map(viewed.map((c) => [c.instanceId, c]));
    const order = (ctx.selection || []).map((id) => byId.get(id)).filter(Boolean);
    if (order.length !== count) return skip(ctx, 'target_not_found');
    deck.splice(0, count, ...order);
    return null;
  }
  ctx.events.push({ type: 'cardsLookedAt', playerId: player.playerId, count });
  return ctx.ask({
    prompt: `${sourceName(ctx, 'Trainer')}: Choose the order of the top ${count} cards (first is on top)`,
    options: viewed,
    min: count,
    max: count,
  });
}

// A Pokémon leaving the Active Spot for the Bench sheds its conditions and attack effects,
// as a retreat does (reduce/retreat.mjs).
function clearActiveSpotState(card) {
  clearConditions(card);
  clearAttackMarkers(card);
  delete card.cannotAttackUntilTurn;
  delete card.cannotAttackAttackName;
  delete card.cannotRetreatUntilTurn;
}

// A card leaving play forgets everything that happened to it there.
function resetLeftPlay(card) {
  card.damage = 0;
  clearActiveSpotState(card);
  delete card.discardAtEndOfTurn;
  card.attachedTo = null;
}

// Mr. Fuji / Cassius — shuffle one of your Pokémon and its attachments into the deck.
function shufflePokemonIntoDeck(ctx) {
  const { player } = ctx;
  const roots = rootsOf(player);

  if (ctx.memo?.phase === 'promote') return promoteChosenActive(ctx);

  if (ctx.selection) {
    const root = roots.find((c) => c.instanceId === ctx.selection[0]);
    if (!root) return skip(ctx, 'target_not_found');
    const wasActive = zoneIdOf(player, root) === 'active';
    for (const card of [root, ...attachedCards(player, root.instanceId)]) {
      removeFromZones(player, card);
      resetLeftPlay(card);
      player.zones.deck.push(card);
    }
    ctx.events.push({
      type: 'cardMoved',
      instanceId: root.instanceId,
      from: wasActive ? 'active' : 'bench',
      to: 'deck',
      playerId: player.playerId,
    });
    shuffleDeck(player, ctx);
    return wasActive ? promoteAfterActiveLeaves(ctx, 'Trainer') : null;
  }

  const options = ctx.step.benchOnly ? benchRootsOf(player) : roots.filter((root) => mayLeavePlay(player, root));
  if (options.length === 0) return skip(ctx, 'no_pokemon');
  return ctx.ask({
    prompt: `${sourceName(ctx, 'Trainer')}: Choose 1 of your Pokémon to shuffle into your deck`,
    options,
    min: 1,
    max: 1,
  });
}

// Channeler / Pokémon Ranger — clear timed attack effects (markers).
function clearAttackEffects(ctx) {
  const sides = ctx.step.scope === 'all' ? [ctx.player, ctx.opponent].filter(Boolean) : [ctx.player];
  for (const side of sides) {
    for (const card of rootsOf(side)) clearAttackMarkers(card);
  }
  return null;
}

// Town Map / Here Comes Team Rocket! — turn Prize cards face up.
function revealPrizes(ctx) {
  const { player, opponent, step } = ctx;
  const sides = step.scope === 'all' ? [player, opponent].filter(Boolean) : [player];
  for (const side of sides) {
    if (!side.flags) side.flags = {};
    side.flags.prizesFaceUp = true;
    const prizes = side.zones.prizes || [];
    ctx.events.push({
      type: 'cardsRevealed',
      playerId: side.playerId,
      cards: namedCards(prizes),
    });
  }
  return null;
}

// ── I134b: choice-driven step kinds ──────────────────────────────────────

function pushToLostZone(player, card) {
  if (!player.zones.lostZone) player.zones.lostZone = [];
  player.zones.lostZone.push(card);
}

// Erika's Invitation: the chosen Basic takes the Active Spot, the old Active goes to the Bench.
function switchBenchToActive(draft, player, benchRoot, events) {
  const active = activeOf(player);
  if (!active) {
    promoteToActive(player, benchRoot, events, draft?.turn?.number);
    return;
  }
  for (const card of [active, ...attachedCards(player, active.instanceId)]) {
    removeFromZones(player, card);
    player.zones.bench.push(card);
  }
  for (const card of [benchRoot, ...attachedCards(player, benchRoot.instanceId)]) {
    removeFromZones(player, card);
    player.zones.active.push(card);
  }
  // The switch comes from a Trainer card, but it is the opponent's Active that
  // moved during the initiator's turn (Spikemuth's "their turn" doesn't hold).
  applyStadiumSwitchTriggers(draft, {
    switchedOut: active,
    switchedIn: benchRoot,
    switchedOutPlayerId: player.playerId,
    switchedInPlayerId: player.playerId,
    viaTrainer: true,
    duringOwnersTurn: false,
    events,
  });
  clearActiveSpotState(active);
  events.push({
    type: 'cardSwitched',
    playerId: player.playerId,
    activeId: active.instanceId,
    benchId: benchRoot.instanceId,
  });
}

// Revive / Echoing Horn / Pokémon Flute — a Basic from a discard pile onto that side's Bench.
function reviveFromDiscard(ctx) {
  const { player, opponent, step } = ctx;
  const side = step.side === 'opponent' ? opponent : player;
  if (!side) return skip(ctx, 'no_opponent');
  if (benchRootsOf(side).length >= benchLimitIn(ctx, side)) return skip(ctx, 'bench_full');
  // Max Revive (customcheck-001): any Pokémon that was Knocked Out, of any stage.
  // Archie's Ace in the Hole: any Stage of the printed type (`anyStage` + `pokemonType`).
  const basics = (side.zones.discard || []).filter(
    (c) =>
      isPokemon(c) &&
      (step.knockedOut ? c.knockedOut : step.anyStage || stageOf(c) === 'Basic') &&
      (!step.pokemonType || (c.types || []).some((t) => String(t).toLowerCase() === step.pokemonType)) &&
      !pokemonBarredFromPlay(ctx.draft, side.playerId, c)

  );
  if (ctx.selection) {
    const card = basics.find((c) => c.instanceId === ctx.selection[0]);
    if (!card) return skip(ctx, 'target_not_found');
    removeFromZones(side, card);
    delete card.knockedOut;
    side.zones.bench.push(card);
    ctx.events.push({
      type: 'cardMoved',
      instanceId: card.instanceId,
      from: 'discard',
      to: 'bench',
      playerId: side.playerId,
    });
    return null;
  }
  if (basics.length === 0) return skip(ctx, 'empty_discard');
  return ctx.ask({
    prompt: `${sourceName(ctx, 'Trainer')}: Choose ${step.knockedOut ? 'a Knocked Out Pokémon' : `a ${step.what || 'Basic Pokémon'}`} from ${

      side === player ? 'your' : "your opponent's"
    } discard pile to put onto the Bench`,
    options: basics,
    min: 1,
    max: 1,
  });
}

function moveCountersBetween(ctx, from, to, counters, fromSide, toSide) {
  const moved = counters * 10;
  from.damage = Math.max(0, (from.damage || 0) - moved);
  to.damage = (to.damage || 0) + moved;
  ctx.events.push({ type: 'damageUpdated', instanceId: from.instanceId, damage: from.damage });
  ctx.events.push({ type: 'damageUpdated', instanceId: to.instanceId, damage: to.damage });
  markCountersPlaced(ctx, to, toSide.playerId, fromSide.playerId);
}

// Damage Pump / Agatha / Grimsley / Damage Mover — move damage counters between Pokémon.
function moveDamageCountersStep(ctx) {
  const { player, opponent, step } = ctx;
  const fromSide = step.from === 'opponent' ? opponent : player;
  const toSide = step.to === 'opponent' || step.to === 'opponentActive' ? opponent : player;
  if (!fromSide || !toSide) return skip(ctx, 'no_opponent');
  if (damageCounterMoveLocked(ctx)) return skip(ctx, 'damage_counter_move_locked');

  const donors = (step.from === 'ownActive' ? [activeOf(player)].filter(Boolean) : rootsOf(fromSide)).filter(
    (c) => (c.damage || 0) > 0 && !effectShieldBlocks(ctx, fromSide, c)
  );
  const receivers = () =>
    (step.to === 'opponentActive' ? [activeOf(toSide)].filter(Boolean) : rootsOf(toSide)).filter(
      (c) => !effectShieldBlocks(ctx, toSide, c)
    );
  const countersFor = (from) => Math.min(step.count || 1, Math.floor((from.damage || 0) / 10));

  const move = (from, to) => {
    const counters = countersFor(from);
    if (counters <= 0) return skip(ctx, 'no_damage_to_move');
    moveCountersBetween(ctx, from, to, counters, fromSide, toSide);
    return null;
  };

  if (ctx.memo?.phase === 'target') {
    const from = donors.find((c) => c.instanceId === ctx.memo.fromId);
    const to = receivers().find((c) => c.instanceId === ctx.selection?.[0]);
    if (!from || !to) return skip(ctx, 'target_not_found');
    return move(from, to);
  }

  if (ctx.selection) {
    const from = donors.find((c) => c.instanceId === ctx.selection[0]);
    if (!from) return skip(ctx, 'target_not_found');
    const options = receivers().filter((c) => c.instanceId !== from.instanceId);
    if (options.length === 0) return skip(ctx, 'no_receiver');
    if (options.length === 1) return move(from, options[0]);
    return ctx.ask({
      prompt: `${sourceName(ctx, 'Trainer')}: Choose a Pokémon to move the damage counters to`,
      options,
      min: 1,
      max: 1,
      memo: { phase: 'target', fromId: from.instanceId },
    });
  }

  if (donors.length === 0) return skip(ctx, 'no_damage_to_move');
  if (donors.length === 1) {
    const from = donors[0];
    const options = receivers().filter((c) => c.instanceId !== from.instanceId);
    if (options.length === 0) return skip(ctx, 'no_receiver');
    if (options.length === 1) return move(from, options[0]);
    return ctx.ask({
      prompt: `${sourceName(ctx, 'Trainer')}: Choose a Pokémon to move the damage counters to`,
      options,
      min: 1,
      max: 1,
      memo: { phase: 'target', fromId: from.instanceId },
    });
  }
  return ctx.ask({
    prompt: `${sourceName(ctx, 'Trainer')}: Choose a Pokémon with damage counters to move`,
    options: donors,
    min: 1,
    max: 1,
  });
}

// Peonia / Gladion — take Prize cards into hand; `replace` sets the same number back from hand.
function prizeToHand(ctx) {
  const { player, step } = ctx;
  const prizes = player.zones.prizes || [];

  if (ctx.memo?.phase === 'replace') {
    const wanted = ctx.memo.takeCount || 0;
    const chosen = pickById(player.zones.hand || [], ctx.selection).slice(0, wanted);
    for (const card of chosen) {
      removeFromZones(player, card);
      card.revealed = false;
      player.zones.prizes.push(card);
      ctx.events.push({
        type: 'cardMoved',
        instanceId: card.instanceId,
        from: 'hand',
        to: 'prizes',
        playerId: player.playerId,
      });
    }
    return null;
  }

  if (ctx.selection) {
    const chosen = pickById(prizes, ctx.selection).slice(0, step.count || 1);
    for (const card of chosen) {
      removeFromZones(player, card);
      player.zones.hand.push(card);
    }
    if (chosen.length > 0) {
      ctx.events.push({ type: 'prizeTaken', playerId: player.playerId, count: chosen.length });
    }
    if (step.replace && chosen.length > 0 && (player.zones.hand || []).length > 0) {
      const wanted = Math.min(chosen.length, player.zones.hand.length);
      return ctx.ask({
        prompt: `${sourceName(ctx, 'Trainer')}: Choose ${wanted} card(s) from your hand to set face down as Prizes`,
        options: player.zones.hand,
        min: wanted,
        max: wanted,
        memo: { phase: 'replace', takeCount: wanted },
      });
    }
    return null;
  }

  if (prizes.length === 0) return skip(ctx, 'no_prizes');
  const count = Math.min(step.count || 1, prizes.length);
  // Azelf Time Walk: the owner looks at every Prize and may take a Pokémon found there.
  if (step.lookPokemon) {
    ctx.events.push({ type: 'cardsLookedAt', playerId: player.playerId, zone: 'prizes', count: prizes.length });
    const found = prizes.filter(isPokemon);
    if (found.length === 0) return null;
    return ctx.ask({
      prompt: `${sourceName(ctx, 'Ability')}: You may put a Pokémon from your Prize cards into your hand`,
      options: found,
      min: 0,
      max: count,
    });
  }
  // Prizes stay face down: the pick is blind, so the options carry no names (I141).
  return ctx.ask({
    prompt: `${sourceName(ctx, 'Trainer')}: Choose up to ${count} Prize card(s) to put into your hand`,
    options: prizes.map((c) => ({ ...c, faceDown: true })),
    min: 0,
    max: count,
  });
}

// Nest Ball / Beast Ball / Hisuian Heavy Ball / Daisy's Help — look at face-down Prizes; the item
// tools may take a matching card and leave the item itself in its place.
// The owner always gets to look: the matching cards are the picks (the picker's ALL tab shows the
// rest, choice-zone-view.mjs), and with none to pick, or with Daisy's Help, the Prizes are shown
// look-only. The public event carries the count, never names (I141).
function lookAtFaceDownPrize(ctx) {
  const { player, step } = ctx;
  const prizes = player.zones.prizes || [];
  const what = String(step.what || '').toLowerCase();
  const matches = (card) =>
    what.includes('ultra beast')
      ? isUltraBeastCard(card)
      : isPokemon(card) && stageOf(card) === 'Basic';
  const take = step.take !== false;
  const candidates = take ? prizes.filter(matches) : [];

  if (!ctx.selection) {
    ctx.events.push({ type: 'cardsLookedAt', playerId: player.playerId, count: prizes.length, zone: 'prizes' });
    if (prizes.length === 0) return take ? skip(ctx, 'no_matching_prize') : null;
    if (candidates.length > 0) {
      return ctx.ask({
        prompt: `${sourceName(ctx, 'Item')}: You may reveal a matching Prize card and put it into your hand`,
        options: candidates,
        min: 0,
        max: 1,
      });
    }
    return ctx.ask({
      prompt: `${sourceName(ctx, 'Item')}: ${take ? 'None of your Prize cards is a match' : 'Your Prize cards'}`,
      options: prizes,
      min: 0,
      max: 0,
      lookOnly: true,
    });
  }

  // Re-validate against the live Prizes; an empty pick declines ("you may").
  const [found] = pickById(candidates, ctx.selection);
  if (found) takePrizeFound(ctx, found);
  if (take && step.shuffle) shufflePrizes(ctx);
  if (found || !take) return null;
  return skip(ctx, candidates.length === 0 ? 'no_matching_prize' : 'declined');
}

function takePrizeFound(ctx, found) {
  const { player, step } = ctx;
  removeFromZones(player, found);
  player.zones.hand.push(found);
  ctx.events.push({
    type: 'cardsRevealed',
    playerId: player.playerId,
    cards: [{ instanceId: found.instanceId, name: found.name }],
  });
  ctx.events.push({ type: 'prizeTaken', playerId: player.playerId, count: 1 });

  if (step.replace) {
    const source = (player.zones.board || []).find((c) => c.instanceId === ctx.sourceCard?.instanceId);
    if (source) {
      removeFromZones(player, source);
      player.zones.prizes.push(source);
      ctx.events.push({
        type: 'cardMoved',
        instanceId: source.instanceId,
        from: 'board',
        to: 'prizes',
        playerId: player.playerId,
      });
    }
  }
}

function shufflePrizes(ctx) {
  const { player } = ctx;
  if (ctx.activeRng) shuffleInPlace(ctx.activeRng, player.zones.prizes);
  ctx.events.push({ type: 'zoneShuffled', zoneId: 'prizes', playerId: player.playerId });
}

// Captivating Poké Puff / Erika's Invitation — the initiator puts Basic Pokémon from the
// opponent's hand onto the opponent's Bench (and may switch one in).
function opponentHandToBenchBasic(ctx) {
  const { opponent, step } = ctx;
  if (!opponent) return skip(ctx, 'no_opponent');
  const basics = (opponent.zones.hand || []).filter((c) => isPokemon(c) && stageOf(c) === 'Basic');
  const space = Math.max(0, benchLimitIn(ctx, opponent) - benchRootsOf(opponent).length);

  if (ctx.selection) {
    const picks = pickById(basics, ctx.selection).slice(0, space);
    for (const card of picks) {
      removeFromZones(opponent, card);
      opponent.zones.bench.push(card);
      ctx.events.push({
        type: 'cardMoved',
        instanceId: card.instanceId,
        from: 'hand',
        to: 'bench',
        playerId: opponent.playerId,
      });
    }
    if (step.switchActive && picks[0]) {
      const outgoing = activeOf(opponent);
      if (switchOutBlocked(ctx, opponent, outgoing)) {
        ctx.events.push({ type: 'effectStepSkipped', reason: 'switch_locked', step: step.type, instanceId: outgoing.instanceId });
      } else {
        switchBenchToActive(ctx.draft, opponent, picks[0], ctx.events);
      }
    }
    return null;
  }

  revealOpponentHand(ctx);
  if (basics.length === 0 || space === 0) return skip(ctx, 'no_basic_or_space');
  const max = step.anyNumber ? Math.min(space, basics.length) : 1;
  return ctx.ask({
    prompt: `${sourceName(ctx, 'Trainer')}: Put ${
      step.anyNumber ? 'any number of Basic Pokémon' : 'a Basic Pokémon'
    } from your opponent's hand onto their Bench`,
    options: basics,
    min: step.anyNumber ? 0 : 1,
    max,
  });
}

// Nita / Team Star Grunt — an Energy on the opponent's Active goes on top of their deck.
function opponentActiveEnergyToDeck(ctx) {
  const { opponent } = ctx;
  if (!opponent) return skip(ctx, 'no_opponent');
  const energies = opponentActiveRemovableEnergy(ctx);

  if (ctx.selection) {
    const energy = energies.find((c) => c.instanceId === ctx.selection[0]);
    if (!energy) return skip(ctx, 'target_not_found');
    removeFromZones(opponent, energy);
    energy.attachedTo = null;
    opponent.zones.deck.unshift(energy);
    ctx.events.push({
      type: 'cardMoved',
      instanceId: energy.instanceId,
      from: 'inPlay',
      to: 'deck',
      playerId: opponent.playerId,
    });
    return null;
  }
  if (energies.length === 0) return skip(ctx, 'no_opponent_energy');
  return ctx.ask({
    prompt: `${sourceName(ctx, 'Trainer')}: Choose an Energy attached to your opponent's Active Pokémon to put on top of their deck`,
    options: energies,
    min: 1,
    max: 1,
  });
}

// Volo / Giovanni's Exile — discard own Benched Pokémon (and everything attached to them).
function discardOwnBenchPokemon(ctx) {
  const { player, step } = ctx;
  const matchesFilter = (root) => {
    if (step.filter === 'V') return / v$/i.test(String(topCardOf(player, root)?.name || ''));
    if (step.filter === 'no damage counters') return (root.damage || 0) === 0;
    return true;
  };
  const bench = benchRootsOf(player).filter(matchesFilter);

  if (ctx.selection) {
    for (const root of pickById(bench, ctx.selection).slice(0, step.count || 1)) {
      for (const card of [root, ...attachedCards(player, root.instanceId)]) {
        discardCard(ctx.draft, card, ctx.events);
      }
    }
    return null;
  }
  if (bench.length === 0) return skip(ctx, 'no_matching_bench');
  const count = Math.min(step.count || 1, bench.length);
  return ctx.ask({
    prompt: `${sourceName(ctx, 'Trainer')}: Choose ${step.required ? '' : 'up to '}${count} Benched Pokémon to discard`,
    options: bench,
    min: step.required ? count : 0,
    max: count,
  });
}

// Lost Blender / Lost Vacuum — hand cards to the Lost Zone (an unpayable cost is skipped).
// `energyType`: only that basic Energy qualifies (Ampharos Unseen Flash, "2 {L} Energy cards").
function lostZoneCost(ctx) {
  const { player, step } = ctx;
  const wanted = String(step.energyType || '').toLowerCase();
  // `kind` (customhb Mega Heatran ex "an Energy card", Lampent "a Pokémon Tool card") / `tool`: only that kind pays.
  const hand = (player.zones.hand || []).filter(
    (card) =>
      (!wanted || (isEnergy(card) && energyKindMatches(card, wanted))) &&
      (!step.kind || matchesSearch(card, step.kind)) &&
      (!step.tool || isToolCard(card))
  );
  const count = step.count || 1;

  if (ctx.selection) {
    for (const card of pickById(hand, ctx.selection).slice(0, count)) {
      removeFromZones(player, card);
      pushToLostZone(player, card);
      ctx.events.push({
        type: 'cardMoved',
        instanceId: card.instanceId,
        from: 'hand',
        to: 'lostZone',
        playerId: player.playerId,
      });
    }
    return null;
  }
  if (hand.length < count) return skip(ctx, 'not_enough_cards_to_pay');
  return ctx.ask({
    prompt: `${sourceName(ctx, 'Trainer')}: Put ${count} card${count > 1 ? 's' : ''} from your hand in the Lost Zone`,
    options: hand,
    min: count,
    max: count,
  });
}

// Mars' Bargain (customhb-1176): up to N hand cards go to the Lost Zone; for each, the top card of
// the opponent's deck follows. Choosing none is legal (the effect then does nothing).
function lostZoneHandPerOpponentTop(ctx) {
  const { player, opponent, step } = ctx;
  const hand = player.zones.hand || [];
  const max = Math.min(step.count || 1, hand.length);

  if (ctx.selection) {
    const picked = pickById(hand, ctx.selection).slice(0, max);
    for (const card of picked) {
      removeFromZones(player, card);
      pushToLostZone(player, card);
      ctx.events.push({ type: 'cardMoved', instanceId: card.instanceId, from: 'hand', to: 'lostZone', playerId: player.playerId });
    }
    if (!opponent) return null;
    for (const card of opponent.zones.deck.splice(0, picked.length)) {
      pushToLostZone(opponent, card);
      ctx.events.push({ type: 'cardMoved', instanceId: card.instanceId, from: 'deck', to: 'lostZone', playerId: opponent.playerId });
    }
    return null;
  }
  if (max === 0) return skip(ctx, 'empty_hand');
  return ctx.ask({
    prompt: `${sourceName(ctx, 'Trainer')}: Choose up to ${max} card${max > 1 ? 's' : ''} from your hand to put in the Lost Zone`,
    options: hand,
    min: 0,
    max,
  });
}

// Riley / Rival — the opponent chooses from the top of the initiator's deck.
function opponentChoosesFromTop(ctx) {
  const { player, opponent, step } = ctx;
  const deck = player.zones.deck || [];
  const count = Math.min(step.count || 1, deck.length);
  if (count === 0) return skip(ctx, 'empty_deck');
  const top = deck.slice(0, count);
  const chosenCount = Math.min(step.chosen || 1, count);

  const applyChoice = (picked) => {
    for (const card of picked) {
      if (step.chosenTo === 'discard') {
        discardCard(ctx.draft, card, ctx.events);
      } else {
        removeFromZones(player, card);
        player.zones.hand.push(card);
        ctx.events.push({
          type: 'cardMoved',
          instanceId: card.instanceId,
          from: 'deck',
          to: 'hand',
          playerId: player.playerId,
        });
      }
    }
    if (step.restTo === 'hand') {
      for (const card of top.filter((c) => deck.includes(c))) {
        removeFromZones(player, card);
        player.zones.hand.push(card);
        ctx.events.push({
          type: 'cardMoved',
          instanceId: card.instanceId,
          from: 'deck',
          to: 'hand',
          playerId: player.playerId,
        });
      }
    }
    return null;
  };

  if (ctx.selection) return applyChoice(pickById(top, ctx.selection).slice(0, chosenCount));
  ctx.events.push({
    type: 'cardsRevealed',
    playerId: player.playerId,
    cards: namedCards(top),
  });
  if (!opponent) return applyChoice(top.slice(0, chosenCount));
  return ctx.ask({
    player: opponent.playerId,
    prompt: `${sourceName(ctx, 'Trainer')}: Choose ${chosenCount} of the top ${count} cards of your opponent's deck`,
    options: top,
    min: chosenCount,
    max: chosenCount,
  });
}

// Hand Scope / Alph Lithograph / Psychic's Third Eye — reveal the opponent's hand.
function lookAtOpponentHand(ctx) {
  if (!ctx.opponent) return skip(ctx, 'no_opponent');
  revealOpponentHand(ctx);
  return null;
}

// Morty / Rocket's Sneak Attack / Team Rocket's Evil Deeds — the initiator shuffles
// chosen cards from the opponent's hand into their deck.
function opponentHandShuffleDeck(ctx) {
  const { opponent, step } = ctx;
  if (!opponent) return skip(ctx, 'no_opponent');
  const hand = opponent.zones.hand || [];
  const pool =
    step.what === 'Trainer'
      ? hand.filter(isTrainerCard)
      : hand;
  // Peeking Red Card shuffles the WHOLE hand ("those cards"), not a chosen 1.
  const count = step.all ? pool.length : Math.min(step.count || 1, pool.length);

  const finish = (moved) => {
    if (moved > 0) shuffleDeck(opponent, ctx);
    if (step.optionalOpponentDraw && moved > 0) drawCards(opponent, 1, ctx.events);
    // "…shuffle those cards into their deck, then draw that many cards."
    if (step.drawThatMany && moved > 0) drawCards(opponent, moved, ctx.events);
    return null;
  };

  if (ctx.selection) {
    const chosen = pickById(pool, ctx.selection).slice(0, count);
    for (const card of chosen) {
      removeFromZones(opponent, card);
      opponent.zones.deck.push(card);
    }
    return finish(chosen.length);
  }
  revealOpponentHand(ctx);
  if (pool.length === 0) return skip(ctx, 'no_matching_cards');
  // Whole-hand shuffle (Peeking Red Card): no picker — move everything.
  // Snapshot first: `pool` aliases opponent.zones.hand, and removing while
  // iterating it skips every other card.
  if (step.all) {
    const all = [...pool];
    for (const card of all) {
      removeFromZones(opponent, card);
      opponent.zones.deck.push(card);
    }
    return finish(all.length);
  }
  return ctx.ask({
    prompt: `${sourceName(ctx, 'Trainer')}: Choose ${step.upTo ? 'up to ' : ''}${count} card${
      count > 1 ? 's' : ''
    } from your opponent's hand to shuffle into their deck`,
    options: pool,
    min: step.upTo ? 0 : count,
    max: count,
  });
}

// Psychic's Third Eye / Secret Mission — discard any number from hand, then draw that many.
function discardAnyThenDraw(ctx) {
  const { player } = ctx;
  const hand = player.zones.hand || [];

  if (ctx.selection) {
    const chosen = pickById(hand, ctx.selection);
    for (const card of chosen) {
      removeFromZones(player, card);
      discardCardToPlayerZone(player, card);
    }
    if (chosen.length > 0) {
      ctx.events.push({
        type: 'cardsDiscarded',
        playerId: player.playerId,
        cards: namedCards(chosen),
      });
    }
    // Blaine's Gamble gym1-121: "then flip a coin. If heads, draw twice that many cards."
    if (ctx.step.coin) {
      const face = flipFace(ctx);
      ctx.events.push({ type: 'coinFlipped', playerId: player.playerId, face });
      if (face === 'tails') return null;
    }
    if (chosen.length > 0) drawCards(player, chosen.length * (ctx.step.drawPer || 1), ctx.events);
    return null;
  }
  if (hand.length === 0) return skip(ctx, 'empty_hand');
  return ctx.ask({
    prompt: ctx.step.coin
      ? `${sourceName(ctx, 'Trainer')}: Discard any number of cards from your hand, then flip a coin (heads: draw ${ctx.step.drawPer || 1}× that many)`
      : `${sourceName(ctx, 'Trainer')}: Discard any number of cards from your hand, then draw that many`,
    options: hand,
    min: 0,
    max: hand.length,
  });
}

// Gwynn — discard up to N (non-Rule-Box) Pokémon from hand, draw drawPer for each one.
function discardPokemonThenDraw(ctx) {
  const { player, step } = ctx;
  const eligible = (player.zones.hand || []).filter(
    (c) => isPokemon(c) && !(step.noRuleBox && isRuleBoxPokemon(c)) && (!step.what || matchesSearch(c, step.what))
  );

  if (ctx.selection) {
    const chosen = pickById(eligible, ctx.selection).slice(0, step.count || 1);
    for (const card of chosen) {
      removeFromZones(player, card);
      discardCardToPlayerZone(player, card);
    }
    if (chosen.length > 0) {
      ctx.events.push({
        type: 'cardsDiscarded',
        playerId: player.playerId,
        cards: namedCards(chosen),
      });
      drawCards(player, chosen.length * (step.drawPer || 1), ctx.events);
    }
    return null;
  }
  if (eligible.length === 0) return skip(ctx, 'no_eligible_pokemon_in_hand');
  return ctx.ask({
    prompt: `${sourceName(ctx, 'Trainer')}: Discard up to ${step.count} ${step.what ? `${step.what} cards` : 'Pokémon'}${
      step.noRuleBox ? " that don't have a Rule Box" : ''
    } from your hand, then draw ${step.drawPer} cards for each`,
    options: eligible,
    min: 0,
    max: Math.min(step.count || 1, eligible.length),
  });
}

// Maintenance / Mary — shuffle chosen cards from hand into the deck, then draw.
function shuffleHandCardsThenDraw(ctx) {
  const { player, step } = ctx;
  const hand = player.zones.hand || [];
  const count = Math.min(step.count || 1, hand.length);

  if (ctx.selection) {
    const chosen = pickById(hand, ctx.selection).slice(0, count);
    for (const card of chosen) {
      removeFromZones(player, card);
      player.zones.deck.push(card);
    }
    if (chosen.length > 0) shuffleDeck(player, ctx);
    drawCards(player, step.draw || 1, ctx.events);
    return null;
  }
  if (count === 0) return skip(ctx, 'empty_hand');
  return ctx.ask({
    prompt: `${sourceName(ctx, 'Trainer')}: Shuffle ${count} card${count > 1 ? 's' : ''} from your hand into your deck`,
    options: hand,
    min: count,
    max: count,
  });
}

// Quick Ball / Fast Ball / Random Receiver — reveal from the top until the first match.
function revealUntilCard(ctx) {
  const { player, step } = ctx;
  const deck = player.zones.deck || [];
  const what = String(step.what || '').toLowerCase();
  const matches = (card) => {
    if (what.includes('supporter')) return matchesSearch(card, 'Supporter');
    if (what.includes('pokémon')) {
      if (!isPokemon(card)) return false;
      return what.includes('evolution') ? stageOf(card) !== 'Basic' : true;
    }
    if (what.includes('evolution')) return isPokemon(card) && stageOf(card) !== 'Basic';
    return matchesSearch(card, step.what);
  };

  const index = deck.findIndex(matches);
  if (index < 0) {
    ctx.events.push({ type: 'cardsLookedAt', playerId: player.playerId, count: deck.length });
    shuffleDeck(player, ctx);
    return null;
  }
  const revealed = deck.slice(0, index + 1);
  const found = deck[index];
  removeFromZones(player, found);
  player.zones.hand.push(found);
  ctx.events.push({
    type: 'cardsRevealed',
    playerId: player.playerId,
    cards: namedCards(revealed),
  });
  ctx.events.push({
    type: 'cardMoved',
    instanceId: found.instanceId,
    from: 'deck',
    to: 'hand',
    playerId: player.playerId,
  });
  shuffleDeck(player, ctx);
  return null;
}

// Ether / Gutsy Pickaxe — reveal the top card; attach it when it is the named Energy.
function revealTopEnergy(ctx) {
  const { player, step } = ctx;
  const deck = player.zones.deck || [];
  const top = deck[0];
  if (!top) return skip(ctx, 'empty_deck');

  if (ctx.memo?.phase === 'attach') {
    const card = deck.find((c) => c.instanceId === ctx.memo.cardId);
    const target = rootsOf(player).find((c) => c.instanceId === ctx.selection?.[0]);
    if (!card || !target) return skip(ctx, 'target_not_found');
    attachTo(player, card, target, ctx.events);
    return null;
  }

  const want = String(step.energy || '').toLowerCase();
  const energyMatch =
    isEnergy(top) &&
    (want.includes('basic') ? isBasicEnergy(top) : matchesSearch(top, `${want} Energy`));
  ctx.events.push({
    type: 'cardsRevealed',
    playerId: player.playerId,
    cards: [{ instanceId: top.instanceId, name: top.name }],
  });

  if (!energyMatch) {
    // Ether's non-matching card stays on top ("return it to the top of your deck").
    if (step.restTo === 'top') return null;
    removeFromZones(player, top);
    player.zones.hand.push(top);
    ctx.events.push({
      type: 'cardMoved',
      instanceId: top.instanceId,
      from: 'deck',
      to: 'hand',
      playerId: player.playerId,
    });
    return null;
  }
  const targets = rootsOf(player).filter((root) => !step.toBench || zoneIdOf(player, root) === 'bench');
  if (targets.length === 0) return skip(ctx, 'no_attach_target');
  if (targets.length === 1) {
    attachTo(player, top, targets[0], ctx.events);
    return null;
  }
  return ctx.ask({
    prompt: `${sourceName(ctx, 'Trainer')}: Choose a Pokémon to attach ${top.name} to`,
    options: targets,
    min: 1,
    max: 1,
    memo: { phase: 'attach', cardId: top.instanceId },
  });
}

// The Stadium in play leaves the field; returns the player who owns the card (the acting
// player when the owner is not recorded).
function takeStadiumFromPlay(ctx) {
  const stadium = ctx.draft.stadium;
  ctx.draft.stadium = null;
  return ctx.draft.players[stadium.ownerId] || ctx.draft.players[stadium.playerId] || ctx.player;
}

// Lost Vacuum — a Tool attached to any Pokémon, or the Stadium in play, goes to the Lost Zone.
// Faba — a Tool/Special Energy on an OPPONENT's Pokémon, or any Stadium.
// The player picks the Pokémon (or the Stadium) on the mat, then, when that Pokémon carries more
// than one such card, which card: an attached Energy is a small token, too fiddly to click.
function toolOrStadiumToLostZone(ctx) {
  const sides = ctx.step.side === 'opponent' ? [ctx.opponent] : [ctx.player, ctx.opponent];
  const withEnergy = Boolean(ctx.step.includeSpecialEnergy);
  const tools = allAttachedMatching(ctx, sides, (c) => isToolCard(c) || (withEnergy && isSpecialEnergyCard(c)));
  const stadium = stadiumShieldedFromTrainer(ctx) ? null : ctx.draft.stadium;
  const hosts = [];
  for (const tool of tools) {
    const host = findCard(ctx.draft, tool.attachedTo)?.card;
    if (host && !hosts.includes(host)) hosts.push(host);
  }
  const what = withEnergy ? 'Pokémon Tool or Special Energy card' : 'Pokémon Tool';

  const sendToLostZone = (tool) => {
    const owner = findCard(ctx.draft, tool.instanceId)?.player || ctx.player;
    removeFromZones(owner, tool);
    tool.attachedTo = null;
    pushToLostZone(owner, tool);
    ctx.events.push({ type: 'cardMoved', instanceId: tool.instanceId, from: 'inPlay', to: 'lostZone', playerId: owner.playerId });
    return null;
  };

  if (ctx.selection) {
    const id = ctx.selection[0];
    if (stadium && stadium.instanceId === id) {
      const owner = takeStadiumFromPlay(ctx);
      pushToLostZone(owner, stadium);
      ctx.events.push({ type: 'cardMoved', instanceId: id, from: 'stadium', to: 'lostZone', playerId: owner.playerId });
      return null;
    }
    const tool = tools.find((c) => c.instanceId === id);
    if (tool) return sendToLostZone(tool);
    const host = hosts.find((c) => c.instanceId === id);
    if (!host) return skip(ctx, 'target_not_found');
    const onHost = tools.filter((c) => c.attachedTo === host.instanceId);
    if (onHost.length === 1) return sendToLostZone(onHost[0]);
    return ctx.ask({
      prompt: `${sourceName(ctx, 'Trainer')}: Choose the ${what} on ${shownName(ctx.draft, host)} to put in the Lost Zone`,
      options: onHost,
      min: 1,
      max: 1,
      memo: { phase: 'card' },
    });
  }
  if (hosts.length === 0 && !stadium) return skip(ctx, 'nothing_to_move');
  return ctx.ask({
    prompt: `${sourceName(ctx, 'Trainer')}: Choose a Pokémon with a ${what}${stadium ? ', or the Stadium,' : ''} to put it in the Lost Zone`,
    options: stadium ? [...hosts, stadium] : hosts,
    min: 1,
    max: 1,
    memo: { phase: 'host' },
  });
}

// Ancient Technical Machine / Cube Items — attach the Item to a Pokémon and grant its attack.
function attachAttackTool(ctx) {
  const { player, step, sourceCard } = ctx;
  const tool =
    (player.zones.board || []).find((c) => c.instanceId === sourceCard?.instanceId) ||
    (player.zones.hand || []).find((c) => c.instanceId === sourceCard?.instanceId);
  if (!tool) return skip(ctx, 'card_not_found');
  const restriction = parseTmAttachRestriction(
    [tool.text, tool.effect, tool.cardText].find((v) => typeof v === 'string' && v)
  );
  const targets = rootsOf(player).filter((root) => {
    if (!rootMatchesTarget(player, root, step.target)) return false;
    const top = topCardOf(player, root);
    return tmAttachAllowed(restriction, {
      top,
      evolved: top !== root,
      mayAttachAnyTm: mayAttachAnyTechnicalMachine(top),
    });
  });
  const attach = (target) => {
    attachTo(player, tool, target, ctx.events);
    if (step.discardAtEndOfTurn) tool.discardAtEndOfTurn = true;
    return null;
  };

  if (ctx.selection) {
    const target = targets.find((c) => c.instanceId === ctx.selection[0]);
    if (!target) return skip(ctx, 'target_not_found');
    return attach(target);
  }
  if (targets.length === 0) return skip(ctx, 'no_attach_target');
  if (targets.length === 1) return attach(targets[0]);
  return ctx.ask({
    prompt: `${sourceName(ctx, 'Pokémon Tool')}: Choose a Pokémon to attach ${tool.name} to`,
    options: targets,
    min: 1,
    max: 1,
  });
}

// ── design 034 slice 5b: generic energy-move ability ─────────────────────

function moveEnergyMatches(step, card) {
  if (!isEnergy(card)) return false;
  if (step.basic && !isBasicEnergy(card)) return false;
  if (step.special && !isSpecialEnergy(card)) return false;
  return energyKindMatches(card, step.energyType);
}

function rootHasTag(player, root, tag) {
  if (!tag) return true;
  const top = topCardOf(player, root);
  const words = `${top?.name || ''} ${textOf(top, 'subtypes')}`.toLowerCase();
  return words.includes(String(tag).replace(/'s$/, '').toLowerCase());
}

/** The Pokémon a move-Energy Ability may take Energy from, per its printed source. */
function moveEnergySources(player, step, self) {
  const others = rootsOf(player).filter((c) => c.instanceId !== self?.instanceId);
  if (step.source === 'bench') return benchRootsOf(player);
  if (step.source === 'active') return [activeOf(player)].filter(Boolean);
  if (step.source === 'self') return self ? [self] : [];
  if (step.source === 'any') return rootsOf(player);
  return others;
}

/** Candidate destinations for one chosen Energy; null when the printing fixes it. */
function moveEnergyTargets(player, step, self, energy) {
  if (step.target === 'bench') return benchRootsOf(player);
  if (step.target === 'between') {
    return rootsOf(player).filter(
      (c) => c.instanceId !== energy.attachedTo && rootHasTag(player, c, step.targetTag)
    );
  }
  return null;
}

// Design 034 slice 5b: generic move-Energy Ability. The printing fixes the destination
// (`step.target`, from parseMoveEnergyShape); the Energy and, for a Bench or "another of your
// Pokémon" destination, the receiving Pokémon are the player's choices.
//
// When a single Energy moves and more than one of your Pokémon holds one, the source Pokémon is
// chosen first (the client renders in-play roots on the mat picker, so the player clicks the
// Pokémon). A lone matching Energy on that Pokémon is taken automatically; only several matching
// Energies on one Pokémon fall back to the Energy card picker. Multi-Energy moves keep the
// Energy-first flow.
function moveEnergyAbility(ctx) {
  const { player, step } = ctx;
  const self = sourceRoot(ctx);
  const fixedDestination =
    step.target === 'active' ? activeOf(player) : step.target === 'bench' || step.target === 'between' ? null : self;
  const sources = moveEnergySources(player, step, self).filter(
    (c) => c.instanceId !== fixedDestination?.instanceId
  );
  const energiesOn = (root) =>
    attachedCards(player, root?.instanceId).filter((c) => moveEnergyMatches(step, c));
  const allEnergies = () => sources.flatMap((root) => energiesOn(root));

  const moveAll = (chosen, target) => {
    for (const energy of chosen) attachTo(player, energy, target, ctx.events);
    return null;
  };
  const toChosenTarget = (chosen) => {
    if (fixedDestination) return moveAll(chosen, fixedDestination);
    const targets = moveEnergyTargets(player, step, self, chosen[0]);
    if (targets.length === 0) return skip(ctx, 'no_target');
    if (targets.length === 1) return moveAll(chosen, targets[0]);
    return ctx.ask({
      prompt: `${sourceName(ctx, 'Ability')}: Choose a Pokémon to move the Energy to`,
      options: targets,
      min: 1,
      max: 1,
      memo: { phase: 'target', energyIds: chosen.map((c) => c.instanceId) },
    });
  };

  if (ctx.memo?.phase === 'target') {
    const chosen = pickById(allEnergies(), ctx.memo.energyIds || []);
    const target = rootsOf(player).find((c) => c.instanceId === ctx.selection?.[0]);
    if (!target || chosen.length === 0) return skip(ctx, 'target_not_found');
    return moveAll(chosen, target);
  }
  if (ctx.memo?.phase === 'energy') {
    const source = sources.find((c) => c.instanceId === ctx.memo.sourceId);
    const chosen = pickById(source ? energiesOn(source) : [], ctx.selection);
    if (chosen.length === 0) return skip(ctx, 'target_not_found');
    return toChosenTarget(chosen);
  }
  if (ctx.memo?.phase === 'source') {
    const source = sources.find((c) => c.instanceId === ctx.selection?.[0]);
    const onSource = source ? energiesOn(source) : [];
    if (onSource.length === 0) return skip(ctx, 'target_not_found');
    if (onSource.length === 1) return toChosenTarget(onSource);
    return ctx.ask({
      prompt: `${sourceName(ctx, 'Ability')}: Choose an Energy to move`,
      options: onSource,
      min: 1,
      max: 1,
      memo: { phase: 'energy', sourceId: source.instanceId },
    });
  }
  if (ctx.selection && !ctx.memo?.phase) {
    const chosen = pickById(allEnergies(), ctx.selection);
    if (chosen.length === 0) return skip(ctx, 'target_not_found');
    return toChosenTarget(chosen);
  }

  if (step.target !== 'bench' && step.target !== 'between' && !fixedDestination) {
    return skip(ctx, 'target_not_found');
  }
  if (step.source === 'self' && !self) return skip(ctx, 'source_not_in_play');

  const energies = allEnergies();
  if (energies.length === 0) return skip(ctx, 'no_energy_to_move');

  const cap = step.anyAmount ? energies.length : Math.min(Number(step.upTo) || 1, energies.length);
  const min = step.anyAmount ? 1 : step.exact ? cap : 1;
  // A forced move with nothing to decide (the only Energy that qualifies) needs no prompt.
  if (energies.length === min && min === cap) return toChosenTarget(energies);

  const sourcesWithEnergy = sources.filter((root) => energiesOn(root).length > 0);
  if (!step.anyAmount && cap === 1 && sourcesWithEnergy.length > 1) {
    return ctx.ask({
      prompt: `${sourceName(ctx, 'Ability')}: Choose a Pokémon to move Energy from`,
      options: sourcesWithEnergy,
      min: 1,
      max: 1,
      memo: { phase: 'source' },
    });
  }

  return ctx.ask({
    prompt: `${sourceName(ctx, 'Ability')}: Choose ${step.anyAmount ? 'any amount of' : cap === 1 ? 'an' : `up to ${cap}`} Energy to move`,
    options: energies,
    min,
    max: cap,
  });
}

// ── design 034 slice 5: ability-side executables ─────────────────────────

/**
 * Slowbro Strange Behavior / Team Rocket's Orbeetle Rocket Brain: "move 1 damage
 * counter from 1 of your Pokémon to another". Both endpoints are the acting
 * player's own Pokémon, unlike `moveOwnDamageToOpponent` (which moves to the
 * opponent's side).
 */
function moveDamageBetweenOwn(ctx) {
  const { player, step } = ctx;
  const roots = rootsOf(player);
  const sources = roots.filter((c) => (c.damage || 0) > 0);
  const targetsFor = (from) => roots.filter((c) => c.instanceId !== from.instanceId);

  if (ctx.selection && ctx.memo?.fromId != null) {
    const from = sources.find((c) => c.instanceId === ctx.memo.fromId);
    const to = targetsFor(from || {}).find((c) => c.instanceId === ctx.selection[0]);
    if (!from || !to) return skip(ctx, 'target_not_found');
    return moveDamageCounters(ctx, from, to, maxMovableCounters(step, from));
  }
  if (ctx.selection) {
    const from = sources.find((c) => c.instanceId === ctx.selection[0]);
    if (!from) return skip(ctx, 'target_not_found');
    // "to this Pokémon": the destination is fixed, so the source pick moves at once.
    if (step.toSelf) {
      const self = roots.find((c) => c.instanceId === sourceRoot(ctx)?.instanceId && c !== from);
      if (!self) return skip(ctx, 'target_not_found');
      return moveDamageCounters(ctx, from, self, maxMovableCounters(step, from));
    }
    const targets = targetsFor(from);
    if (targets.length === 0) return skip(ctx, 'no_target');
    return ctx.ask({
      prompt: `${sourceName(ctx, 'Ability')}: Choose a Pokémon to move the damage counter to`,
      options: targets,
      min: 1,
      max: 1,
      memo: { fromId: from.instanceId },
    });
  }
  if (sources.length === 0 || roots.length < 2) return skip(ctx, 'no_damage_to_move');
  return ctx.ask({
    prompt: `${sourceName(ctx, 'Ability')}: Choose 1 of your Pokémon to move a damage counter from`,
    options: sources,
    min: 1,
    max: 1,
  });
}

/**
 * Blissey Busybody Nurse: "Your Active Pokémon recovers from all Special
 * Conditions." Applies to the acting player's Active.
 */
function recoverStatusAbility(ctx) {
  const { player } = ctx;
  const active = activeOf(player);
  if (!active) return skip(ctx, 'no_active');
  if (!hasAnyCondition(active)) return skip(ctx, 'no_condition');
  if (!cureConditions(active)) return skip(ctx, 'status_locked');
  ctx.events.push({
    type: 'specialConditionUpdated',
    instanceId: active.instanceId,
    condition: null,
    conditions: [],
    playerId: player.playerId,
  });
  return null;
}

/**
 * Dodrio Zooming Draw / Feraligatr Torrential Heart: "put N damage counters on
 * this Pokémon" (an optional cost). `selfKnockOut` marks a self-KO for the
 * reducer's post-command KO sweep.
 */
function selfDamageAbility(ctx) {
  const { player, step } = ctx;
  const root = sourceRoot(ctx);
  if (!root) return skip(ctx, 'source_not_in_play');
  const amount = (step.count || 1) * 10;
  root.damage = (root.damage || 0) + amount;
  ctx.events.push({ type: 'damageUpdated', instanceId: root.instanceId, damage: root.damage });
  markCountersPlaced(ctx, root, player.playerId, null);
  return null;
}

/**
 * Mysterious Potion: "choose 1 of your Pokémon and flip a coin. If heads, heal 50 damage from
 * that Pokémon. If tails, put 2 damage counters on that Pokémon." One flip decides one outcome.
 */
function coinHealOrCountersAbility(ctx) {
  const { player, step } = ctx;
  const roots = rootsOf(player);
  if (!ctx.selection) {
    if (roots.length === 0) return skip(ctx, 'no_target');
    return ctx.ask({
      prompt: `${sourceName(ctx, 'Ability')}: Choose 1 of your Pokémon, then flip a coin (heads: heal ${step.heal}, tails: put ${step.counters} damage counters)`,
      options: roots,
      min: 1,
      max: 1,
    });
  }
  const target = roots.find((c) => c.instanceId === ctx.selection[0]);
  if (!target) return skip(ctx, 'target_not_found');
  const face = flipFace(ctx);
  ctx.events.push({ type: 'coinFlipped', playerId: player.playerId, face });
  if (face === 'heads') {
    if (stadiumBlocksHealing(ctx.draft.stadium)) return skip(ctx, 'healing_blocked');
    healCard(ctx, target, step.heal);
    return null;
  }
  target.damage = (target.damage || 0) + step.counters * 10;
  ctx.events.push({ type: 'damageUpdated', instanceId: target.instanceId, damage: target.damage });
  markCountersPlaced(ctx, target, player.playerId, null);
  return null;
}

/**
 * Luxray Swelling Flash / Klinklang Emergency Rotation: "if this Pokémon is in
 * your hand …, you may put this Pokémon onto your Bench." `step.condition`
 * carries the parsed gate; an unmet condition skips without consuming a Bench
 * slot.
 */
function selfBenchPlacementAbility(ctx) {
  const { player, step, sourceCard } = ctx;
  const card = (player.zones.hand || []).find(
    (c) => c.instanceId === sourceCard?.instanceId
  );
  if (!card) return skip(ctx, 'card_not_in_hand');
  if (benchRootsOf(player).length >= benchLimitIn(ctx, player)) return skip(ctx, 'bench_full');
  if (step.condition === 'morePrizes' && !morePrizesThanOpponent(ctx)) {
    return skip(ctx, 'condition_unmet');
  }
  if (step.condition === 'opponentStage2' && !opponentHasStage2(ctx)) {
    return skip(ctx, 'condition_unmet');
  }
  // Elusive Master: "if this Pokémon is the last card in your hand".
  if (step.condition === 'lastCardInHand' && player.zones.hand.length !== 1) {
    return skip(ctx, 'condition_unmet');
  }
  const active = step.swapActive ? activeOf(player) : null;
  if (step.swapActive && !active) return skip(ctx, 'no_active');
  if (step.swapActive && switchOutBlocked(ctx, player, active)) return skip(ctx, 'switch_locked');
  removeFromZones(player, card);
  card.attachedTo = null;
  // Put into play this turn: it can't evolve until the next one.
  card.enteredPlayTurn = ctx.draft?.turn?.number ?? null;
  if (step.swapActive) {
    // The Active goes to the Bench with everything on it, and leaves its Special Conditions behind.
    moveStackBetweenZones(player.zones.active, player.zones.bench, active.instanceId);
    clearConditions(active);
    player.zones.active.push(card);
    ctx.events.push({
      type: 'cardSwitched',
      playerId: player.playerId,
      activeId: active.instanceId,
      benchId: card.instanceId,
    });
    return null;
  }
  player.zones.bench.push(card);
  ctx.events.push({
    type: 'cardMoved',
    instanceId: card.instanceId,
    from: 'hand',
    to: 'bench',
    playerId: player.playerId,
  });
  return null;
}

function morePrizesThanOpponent(ctx) {
  const mine = (ctx.player?.zones?.prizes || []).length;
  const theirs = (ctx.opponent?.zones?.prizes || []).length;
  return mine > theirs;
}

function opponentHasStage2(ctx) {
  if (!ctx.opponent) return false;
  // An evolved Stage 2 is stored under its Basic: read the top card.
  return rootsOf(ctx.opponent).some(
    (root) => normalizeStage((topCardOf(ctx.opponent, root) || root).stage) === 'Stage 2'
  );
}

// False for a switch step with nothing on the Bench it may switch in (Serena's gust takes only a
// Benched Pokémon V). Every other step counts as able to resolve.
// A hybrid Tool's attach mode (hybrid-trainer.mjs) needs a Pokémon with no Tool.
function toolHasTarget(ctx, step) {
  if (step.type !== 'attachTool') return true;
  return rootsOf(ctx.player).some((root) => !attachedCards(ctx.player, root.instanceId).some(isToolCard));
}

function switchHasTarget(ctx, step) {
  const benched = (who) => (who?.zones.bench || []).filter(isRoot);
  if (step.type === 'switchOwn') return step.afterOpponentSwitch || benched(ctx.player).length > 0;
  if (step.type !== 'switchOpponent') return true;
  return benched(ctx.opponent).some(
    (c) =>
      (step.filter !== 'V' || isVCard(topCardOf(ctx.opponent, c) || c)) &&
      (step.filter !== 'MegaEx' || /^mega .* ex$/i.test(String(topCardOf(ctx.opponent, c)?.name || '').trim()))
  );
}

/** A Supporter mode's "during this turn, attacks do N more damage" boost (parseTurnDamageBonus shape). */
function turnDamageBonusTrainer(ctx) {
  const { player, step } = ctx;
  if (!(step.bonus?.amount > 0)) return skip(ctx, 'no_amount');
  if (!player.flags) player.flags = {};
  player.flags.turnDamageBonuses = [...(player.flags.turnDamageBonuses || []), step.bonus];
  ctx.events.push({ type: 'turnDamageBonus', playerId: player.playerId, amount: step.bonus.amount });
  return null;
}

/** Misty & Lorelei: this turn, the player's Pokémon of `pokemonType` may use a GX attack after one was used. */
function gxReuseTurn(ctx) {
  const { player, step } = ctx;
  if (!step.pokemonType) return skip(ctx, 'no_type');
  if (!player.flags) player.flags = {};
  player.flags.gxReuseTypes = [...new Set([...(player.flags.gxReuseTypes || []), step.pokemonType])];
  ctx.events.push({ type: 'gxReuseGranted', playerId: player.playerId, pokemonType: step.pokemonType });
  return null;
}

/**
 * Turn-scoped attack damage boost from an activated ability (Feraligatr
 * Torrential Heart, Skeledirge ex Incendiary Song). Pushes the same shape
 * `parseTurnDamageBonus` produces; `attackerInstanceId` scopes it to this
 * Pokémon's attacks ("attacks used by this Pokémon").
 */
function turnDamageBonusAbility(ctx) {
  const { player, step } = ctx;
  if (!(step.amount > 0)) return skip(ctx, 'no_amount');
  if (!player.flags) player.flags = {};
  player.flags.turnDamageBonuses = [
    ...(player.flags.turnDamageBonuses || []),
    {
      amount: step.amount,
      type: step.attackerTypeLetter ? TYPE_LETTER[step.attackerTypeLetter] || null : null,
      attackerNoRuleBox: false,
      attackerBasic: step.attackerBasic === true,
      defenderFilter: null,
      attackerInstanceId: step.team ? null : (sourceRoot(ctx) || ctx.sourceCard)?.instanceId ?? null,
    },
  ];
  ctx.events.push({
    type: 'turnDamageBonus',
    playerId: player.playerId,
    instanceId: ctx.sourceCard?.instanceId,
    amount: step.amount,
  });
  return null;
}

/**
 * "Put this Pokémon into your hand" self-return (Grumpig Energized Steps reuse,
 * ability wording). Attachments follow the root; an emptied Active auto-promotes
 * when a lone Benched Pokémon exists, else raises the same promote choice the
 * trainer Scoop Up path uses.
 */
/** The Pokémon a return-to-hand Ability names: its own (default), `target` 'active', or a chosen 'evolved' one. */
function returnToHandTargets(ctx) {
  const { player, step } = ctx;
  if (step.target === 'active') return [activeOf(player)].filter(Boolean);
  if (step.target !== 'evolved') return [sourceRoot(ctx)].filter(Boolean);
  return rootsOf(player).filter((root) => {
    const top = topCardOf(player, root);
    return top !== root && String(top.name || '').toLowerCase() !== step.exceptName;
  });
}

function returnSelfToHandAbility(ctx) {
  const { player, step } = ctx;
  if (ctx.memo?.phase === 'promote') return promoteChosenActive(ctx);
  const targets = returnToHandTargets(ctx);
  if (targets.length === 0) return skip(ctx, step.target ? 'no_target' : 'source_not_in_play');
  if (step.target === 'evolved' && !ctx.selection) {
    return ctx.ask({
      prompt: `${sourceName(ctx, 'Ability')}: Choose 1 of your Evolved Pokémon to return to your hand`,
      options: targets,
      min: 1,
      max: 1,
    });
  }
  const root = step.target === 'evolved' ? targets.find((c) => c.instanceId === ctx.selection[0]) : targets[0];
  if (!root) return skip(ctx, 'target_not_found');
  const wasActive = zoneIdOf(player, root) === 'active';
  for (const card of [root, ...attachedCards(player, root.instanceId)]) {
    removeFromZones(player, card);
    // Back in the hand it is a fresh card: no damage counters, no Special Conditions.
    resetLeftPlay(card);
    const keep = step.keepAttached || isPokemon(card);
    if (keep) player.zones.hand.push(card);
    else discardCardToPlayerZone(player, card);
  }
  ctx.events.push({
    type: 'cardMoved',
    instanceId: root.instanceId,
    from: wasActive ? 'active' : 'bench',
    to: 'hand',
    playerId: player.playerId,
  });
  if (!wasActive) return null;
  return promoteAfterActiveLeaves(ctx);
}

/** An emptied Active auto-promotes a lone Benched Pokémon, else asks (resumed as `promote`). */
// An Active Pokémon may leave play when a Benched Pokémon can replace it or, under Distortion
// World, another Active Pokémon stays (design 094 R8).
function mayLeavePlay(player, root) {
  if (zoneIdOf(player, root) !== 'active') return true;
  return benchRootsOf(player).length > 0 || activesOf(player).length > 1;
}

function promoteAfterActiveLeaves(ctx, fallbackName = 'Ability') {
  // Design 094 R8: no replacement while another Active Pokémon stays in play.
  if (activesOf(ctx.player).length > 0) return null;
  const bench = benchRootsOf(ctx.player);
  if (bench.length === 1) {
    promoteToActive(ctx.player, bench[0], ctx.events, ctx.draft?.turn?.number);
    return null;
  }
  if (bench.length === 0) return null;
  return ctx.ask({
    prompt: `${sourceName(ctx, fallbackName)}: Choose your new Active Pokémon`,
    options: bench,
    min: 1,
    max: 1,
    memo: { phase: 'promote' },
  });
}

/**
 * The Ability's own Pokémon leaves play as its cost or its "If you do," half (parse-hole sweep
 * D4). `to`: 'knockOut' (Cofagrigus Six Feet Under, Milotic Energy Grace, Electrode-GX Extra
 * Energy Bomb — the reducer's KO flow gives Prizes), 'discard' (Unown Farewell Letter),
 * 'lostZone' (Banette Puppet Offering, Tapu Koko Prism Star), 'deckTop' (Misty's Psyduck
 * Flustered Leap). The Pokémon cards of the stack move; other attached cards are discarded
 * unless `withAttached` (Chandelure Haunting Trade) sends them to the Lost Zone too.
 * `payDeckBottom`: first discard the bottom card of the deck, an unpayable cost when empty.
 */
function selfLeavesAbility(ctx) {
  const { player, step } = ctx;
  if (ctx.memo?.phase === 'promote') return promoteChosenActive(ctx);
  // Pyukumuku Pitch a Pyukumuku: the card is revealed from the hand onto the deck's bottom.
  if (step.fromHand) {
    const card = (player.zones.hand || []).find((c) => c.instanceId === ctx.sourceCard?.instanceId);
    if (!card) return skip(ctx, 'card_not_in_hand');
    removeFromZones(player, card);
    const discards = step.to === 'discard';
    if (discards) discardCardToPlayerZone(player, card);
    else player.zones.deck.push(card);
    ctx.events.push({ type: 'cardsRevealed', playerId: player.playerId, cards: [{ instanceId: card.instanceId, name: card.name }] });
    ctx.events.push({ type: 'cardMoved', instanceId: card.instanceId, from: 'hand', to: discards ? 'discard' : 'deck', playerId: player.playerId, reason: 'ability-self-leaves' });
    return null;
  }
  const root = sourceRoot(ctx);
  if (!root) return skip(ctx, 'source_not_in_play');
  if (step.to === 'knockOut') {
    ctx.events.push({ type: 'abilitySelfKnockOut', playerId: player.playerId, rootId: root.instanceId });
    return null;
  }
  if (step.payDeckBottom) {
    const deck = player.zones.deck || [];
    if (deck.length === 0) return skip(ctx, 'empty_deck');
    discardCard(ctx.draft, deck[deck.length - 1], ctx.events);
  }
  const from = zoneIdOf(player, root);
  for (const card of [root, ...attachedCards(player, root.instanceId)]) {
    removeFromZones(player, card);
    resetLeftPlay(card);
    // `withAttached` (Chandelure Haunting Trade): the attached cards follow the Pokémon to the Lost Zone.
    const keepsWithPokemon = isPokemon(card) || (step.withAttached && step.to === 'lostZone');
    if (!keepsWithPokemon || step.to === 'discard') discardCardToPlayerZone(player, card);
    else if (step.to === 'lostZone') pushToLostZone(player, card);
    else player.zones.deck.unshift(card);
  }
  ctx.events.push({
    type: 'cardMoved',
    instanceId: root.instanceId,
    from,
    to: step.to === 'deckTop' ? 'deck' : step.to,
    playerId: player.playerId,
    reason: 'ability-self-leaves',
  });
  return from === 'active' ? promoteAfterActiveLeaves(ctx) : null;
}

// ── design 034 slice 6: one-off ability executables ─────────────────────

/** The in-play root of the Pokémon using the Ability (its evolution card may be the source). */
function sourceRoot(ctx) {
  const id = ctx.sourceCard?.attachedTo ?? ctx.sourceCard?.instanceId;
  return rootsOf(ctx.player).find((c) => c.instanceId === id) || null;
}

/** Discards an in-play Pokémon with everything attached; counters and conditions leave with it. */
function discardInPlayPokemon(player, root, events) {
  const cards = [root, ...attachedCards(player, root.instanceId)];
  for (const card of cards) {
    removeFromZones(player, card);
    resetLeftPlay(card);
    discardCardToPlayerZone(player, card);
  }
  events.push({
    type: 'cardsDiscarded',
    playerId: player.playerId,
    cards: namedCards(cards),
  });
}

/**
 * Omastar Primordial Sacrifice: "discard 1 of your Benched Pokémon and move all Energy attached to
 * that Pokémon to this Pokémon." The Energy moves first so it survives the discard; the rest of
 * the stack (Tools, evolution cards) goes to the discard pile with the Pokémon.
 */
function discardBenchMoveEnergyAbility(ctx) {
  const { player } = ctx;
  const self = sourceRoot(ctx);
  if (!self) return skip(ctx, 'source_not_in_play');
  const candidates = benchRootsOf(player).filter((root) => root.instanceId !== self.instanceId);

  if (ctx.selection) {
    const chosen = candidates.find((root) => root.instanceId === ctx.selection[0]);
    if (!chosen) return skip(ctx, 'target_not_found');
    for (const energy of attachedCards(player, chosen.instanceId).filter(isEnergy)) {
      attachTo(player, energy, self, ctx.events);
    }
    discardInPlayPokemon(player, chosen, ctx.events);
    return null;
  }
  if (candidates.length === 0) return skip(ctx, 'no_bench_to_discard');
  return ctx.ask({
    prompt: `${sourceName(ctx, 'Ability')}: Choose 1 of your Benched Pokémon to discard (its Energy moves to this Pokémon)`,
    options: candidates,
    min: 1,
    max: 1,
  });
}

function winConditionMet(ctx, condition) {
  const { player, opponent } = ctx;
  if (condition.kind === 'opponentLostZoneSupporters') {
    const lost = opponent?.zones?.lostZone || [];
    return lost.filter(isSupporterTrainer).length >= condition.count;
  }
  if (condition.kind === 'handSize') return (player.zones.hand || []).length >= condition.count;
  if (condition.kind === 'benchDamageCounters') {
    const counters = benchRootsOf(player).reduce((sum, root) => sum + Math.floor((root.damage || 0) / 10), 0);
    return counters >= condition.count;
  }
  return false;
}

/**
 * Unown MISSING / HAND / DAMAGE: "If you do, you win this game." The reducer ends the game
 * on the `abilityWinsGame` event (setGameEnded lives there); an unmet threshold is not spent.
 */
function winGameAbility(ctx) {
  const { step, player } = ctx;
  if (!step.condition) return skip(ctx, 'unknown_condition');
  if (!winConditionMet(ctx, step.condition)) return skip(ctx, 'condition_unmet');
  ctx.events.push({
    type: 'abilityWinsGame',
    playerId: player.playerId,
    reason: `${sourceName(ctx, 'Ability')} Ability`,
  });
  return null;
}

/**
 * Swirlix Festival Lead (customhb): "If a Stadium in play has an effect that can be used only once
 * per turn, you may discard this Pokémon to use that effect 1 additional time." Discarding this
 * Pokémon (and its attached cards) frees the player's Stadium use for this turn again.
 */
function festivalLeadAbility(ctx) {
  const { player, draft } = ctx;
  const stadium = draft.stadium?.card || draft.stadium;
  if (!stadium || classifyStadiumEffect(stadium) !== 'once-per-turn') return skip(ctx, 'no_once_per_turn_stadium');
  if (!player.flags?.stadiumUsedThisTurn) return skip(ctx, 'stadium_not_used');
  const holder = sourceRoot(ctx);
  if (!holder) return skip(ctx, 'source_not_in_play');
  const wasActive = findCard(draft, holder.instanceId)?.zoneId === 'active';
  discardInPlayPokemon(player, holder, ctx.events);
  if (wasActive) player.promotionPending = true;
  player.flags.stadiumUsedThisTurn = false;
  return null;
}

/** Genesect V Fusion Strike System: draw until the hand matches the tagged Pokémon in play. */
function drawVariableAbility(ctx) {
  const { player, step } = ctx;
  if (!step.countTag) return skip(ctx, 'unknown_count');
  const target = rootsOf(player).filter((root) => rootHasTag(player, root, step.countTag)).length;
  const toDraw = Math.min(target - player.zones.hand.length, player.zones.deck.length);
  if (toDraw <= 0) return skip(ctx, 'nothing_to_draw');
  drawCards(player, toDraw, ctx.events);
  return null;
}

/** Rotom VSTAR Conversion Star: discard any number of cards from your hand, then draw that many. */
function discardForDrawAbility(ctx) {
  const { player } = ctx;
  if (ctx.selection) {
    const picked = pickById(player.zones.hand, ctx.selection);
    if (picked.length === 0) return skip(ctx, 'nothing_discarded');
    for (const card of picked) {
      removeFromZones(player, card);
      discardCardToPlayerZone(player, card);
    }
    ctx.events.push({
      type: 'cardsDiscarded',
      playerId: player.playerId,
      cards: namedCards(picked),
    });
    drawCards(player, picked.length, ctx.events);
    return null;
  }
  if (player.zones.hand.length === 0) return skip(ctx, 'empty_hand');
  return ctx.ask({
    prompt: `${sourceName(ctx, 'Ability')}: Choose cards to discard, then draw that many`,
    options: player.zones.hand,
    min: 1,
    max: player.zones.hand.length,
  });
}

/** Aipom Scampering Tail: the top card of the opponent's deck goes to the bottom, unseen. */
function deckPlaceAbility(ctx) {
  const deck = ctx.opponent?.zones?.deck || [];
  if (deck.length < 2) return skip(ctx, 'deck_too_small');
  deck.push(deck.shift());
  ctx.events.push({ type: 'cardsMovedToDeckBottom', count: 1, playerId: ctx.opponent.playerId });
  return null;
}

/** Hydreigon Weed Out: keep the chosen Benched Pokémon, discard the others. */
function discardBenchAbility(ctx) {
  const { player, step } = ctx;
  const bench = benchRootsOf(player);
  const keep = step.keep || 0;
  if (!(keep > 0)) return skip(ctx, 'unknown_keep_count');
  if (bench.length <= keep) return skip(ctx, 'nothing_to_discard');
  if (ctx.selection) {
    const kept = new Set(ctx.selection);
    if (kept.size !== keep) return skip(ctx, 'wrong_keep_count');
    for (const root of bench.filter((c) => !kept.has(c.instanceId))) {
      discardInPlayPokemon(player, root, ctx.events);
    }
    return null;
  }
  return ctx.ask({
    prompt: `${sourceName(ctx, 'Ability')}: Choose ${keep} Benched Pokémon to keep (the rest are discarded)`,
    options: bench,
    min: keep,
    max: keep,
  });
}

function basicEnergyKind(card) {
  const type = card.energyType || (Array.isArray(card.types) ? card.types[0] : null) || card.name || '';
  return String(type).toLowerCase().replace(/\s*energy$/, '');
}

/**
 * Smeargle Second Coat: switch a basic Energy attached to your Active Pokémon with a different
 * type of basic Energy card from your discard pile. Two picks: the attached Energy, then the
 * replacement.
 */
function energySwapAbility(ctx) {
  const { player } = ctx;
  const active = activeOf(player);
  if (!active) return skip(ctx, 'no_active');
  const attached = attachedCards(player, active.instanceId).filter(isBasicEnergy);
  const replacements = (outgoing) =>
    player.zones.discard.filter(
      (c) => isBasicEnergy(c) && basicEnergyKind(c) !== basicEnergyKind(outgoing)
    );

  if (ctx.memo?.phase === 'replacement') {
    const outgoing = attached.find((c) => c.instanceId === ctx.memo.outgoingId);
    const incoming = outgoing && replacements(outgoing).find((c) => c.instanceId === ctx.selection?.[0]);
    if (!incoming) return skip(ctx, 'target_not_found');
    removeFromZones(player, incoming);
    attachTo(player, incoming, active, ctx.events);
    removeFromZones(player, outgoing);
    outgoing.attachedTo = null;
    discardCardToPlayerZone(player, outgoing);
    ctx.events.push({
      type: 'cardMoved',
      instanceId: outgoing.instanceId,
      from: 'active',
      to: 'discard',
      playerId: player.playerId,
    });
    return null;
  }

  const swappable = attached.filter((c) => replacements(c).length > 0);
  if (ctx.selection) {
    const outgoing = swappable.find((c) => c.instanceId === ctx.selection[0]);
    if (!outgoing) return skip(ctx, 'target_not_found');
    return ctx.ask({
      prompt: `${sourceName(ctx, 'Ability')}: Choose a basic Energy from your discard pile to attach instead of ${outgoing.name}`,
      options: replacements(outgoing),
      min: 1,
      max: 1,
      memo: { phase: 'replacement', outgoingId: outgoing.instanceId },
    });
  }
  if (swappable.length === 0) return skip(ctx, 'no_swap_candidates');
  return ctx.ask({
    prompt: `${sourceName(ctx, 'Ability')}: Choose a basic Energy attached to your Active Pokémon to switch`,
    options: swappable,
    min: 1,
    max: 1,
  });
}

function putStadiumIntoPlay(ctx, card, from = 'discard') {
  const { draft, player } = ctx;
  removeFromZones(player, card);
  card.attachedTo = null;
  setStadiumController(card, player.playerId);
  draft.stadium = card;
  for (const p of Object.values(draft.players || {})) {
    if (p.flags) p.flags.stadiumUsedThisTurn = false;
  }
  ctx.events.push({
    type: 'cardMoved',
    instanceId: card.instanceId,
    from,
    to: 'stadium',
    playerId: player.playerId,
  });
}

// Chairman Rose (customhb): "Search your deck for a Stadium card named "Darkest Day" and put it into
// play." The Stadium in play goes to its owner's discard pile; a Stadium of the same name already in
// play stays (a Stadium can't replace its namesake). The deck is shuffled, found or not.
function searchStadiumIntoPlay(ctx) {
  const { draft, player, step } = ctx;
  const wanted = String(step.nameFilter || '').toLowerCase();
  const inPlayName = String(draft.stadium?.name || '').toLowerCase();
  const options = player.zones.deck.filter(
    (c) => matchesSearch(c, 'Stadium') && String(c.name || '').toLowerCase() === wanted && inPlayName !== wanted
  );
  if (ctx.selection) {
    const card = pickById(options, ctx.selection)[0];
    if (card) {
      if (draft.stadium) discardCurrentStadium(draft, ctx.events, ctx.playerId);
      putStadiumIntoPlay(ctx, card, 'deck');
    }
    shuffleDeck(player, ctx);
    return null;
  }
  if (options.length === 0) {
    shuffleDeck(player, ctx);
    return null;
  }
  return ctx.ask({
    prompt: `${sourceName(ctx, 'Trainer')}: Search your deck for a Stadium card named ${step.nameFilter} to put into play`,
    options,
    min: 0,
    max: 1,
  });
}

/**
 * "Discard any Stadium card in play" (Haxorus Grind Up, Marshadow Resetting Hole, Gothitelle
 * Teleport Room). `replace` then puts a differently named Stadium from your discard pile into
 * play; `discardSelf` discards this Benched Pokémon. The `abilityStadiumDiscarded` event gates
 * any "If you do, …" steps parsed after this one (`requiresStadiumDiscard`).
 */
function stadiumManipAbility(ctx) {
  const { draft, player, step } = ctx;
  if (ctx.memo?.phase === 'replace') {
    const incoming = player.zones.discard.find(
      (c) => c.instanceId === ctx.selection?.[0] && isStadiumCard(c) && c.name !== ctx.memo.discardedName
    );
    if (incoming) putStadiumIntoPlay(ctx, incoming);
    return null;
  }
  if (!draft.stadium) return skip(ctx, 'no_stadium');
  const self = step.discardSelf ? sourceRoot(ctx) : null;
  if (step.discardSelf && (!self || zoneIdOf(player, self) !== 'bench')) {
    return skip(ctx, 'source_not_on_bench');
  }
  const discarded = discardCurrentStadium(draft, ctx.events, player.playerId);
  ctx.events.push({ type: 'abilityStadiumDiscarded', playerId: player.playerId, instanceId: discarded?.instanceId });
  if (self) discardInPlayPokemon(player, self, ctx.events);
  if (!step.replace) return null;
  const options = player.zones.discard.filter((c) => isStadiumCard(c) && c.name !== discarded?.name);
  if (options.length === 0) return null;
  return ctx.ask({
    prompt: `${sourceName(ctx, 'Ability')}: Choose a Stadium from your discard pile to put into play`,
    options,
    min: 1,
    max: 1,
    memo: { phase: 'replace', discardedName: discarded?.name ?? null },
  });
}

// Per-Pokémon state that "any other effects remain on the new Pokémon" carries over.
const IN_PLAY_STATE_KEYS = [
  'damage',
  'enteredPlayTurn',
  'playedToBenchTurn',
  'lastEvolvedTurn',
  'movedToActiveTurn',
  'cannotAttackUntilTurn',
  'cannotRetreatUntilTurn',
  'cannotAttackAttackName',
  'attackMarkers',
];

function transformCandidates(ctx, outgoing) {
  const { player, step } = ctx;
  const pool = player.zones[step.source] || [];
  const except = step.except ? step.except.toLowerCase() : null;
  const wantsV = / v$/.test(step.what || '');
  return pool.filter((c) => {
    if (c === outgoing || !isPokemon(c)) return false;
    if (except && String(c.name || '').toLowerCase().includes(except)) return false;
    if (wantsV && !/\bv$/i.test(c.name || '') && !textOf(c, 'subtypes').split(' ').includes('v')) {
      return false;
    }
    return matchesSearch(c, (step.what || '').replace(/ v$/, ''));
  });
}

// `incoming` takes `outgoing`'s place in play with everything on it (Stance Change, Schooling,
// V Transformation). An evolution card on a stack is swapped within the stack.
function swapInPlace(player, outgoing, incoming, events) {
  const zone = player.zones[zoneIdOf(player, outgoing)];
  removeFromZones(player, incoming);
  zone.splice(zone.indexOf(outgoing), 1, incoming);
  if (isAttached(outgoing)) {
    incoming.attachedTo = outgoing.attachedTo;
  } else {
    incoming.attachedTo = null;
    for (const key of IN_PLAY_STATE_KEYS) {
      if (outgoing[key] !== undefined) incoming[key] = outgoing[key];
      delete outgoing[key];
    }
    outgoing.damage = 0;
    copyConditions(outgoing, incoming);
    clearConditions(outgoing);
    for (const card of attachedCards(player, outgoing.instanceId)) {
      card.attachedTo = incoming.instanceId;
    }
  }
  outgoing.attachedTo = null;
  // "Any other effects remain on the new Pokémon": attack effects that end when the Pokémon
  // evolves follow the new top card, and an Ability already used this turn stays used, so the
  // new Aegislash cannot Stance Change straight back.
  const root = isAttached(incoming) ? zone.find((c) => c.instanceId === incoming.attachedTo) : incoming;
  if (Array.isArray(root?.attackMarkers)) {
    root.attackMarkers = root.attackMarkers.map((m) =>
      m.topId === outgoing.instanceId ? { ...m, topId: incoming.instanceId } : m
    );
  }
  const used = player.flags?.abilitiesUsed || {};
  if (outgoing.abilityUsed || used[outgoing.instanceId]) {
    incoming.abilityUsed = true;
    player.flags = { ...player.flags, abilitiesUsed: { ...used, [incoming.instanceId]: true } };
  }
  // The card leaving play keeps no once-per-turn marker.
  outgoing.abilityUsed = false;
  events.push({
    type: 'pokemonSwapped',
    playerId: player.playerId,
    instanceId: incoming.instanceId,
    replacedInstanceId: outgoing.instanceId,
  });
}

/**
 * Transform Abilities (design 034 slice 6): Aegislash Stance Change / Wishiwashi Schooling
 * (a named card from hand, the old one returns to hand), Ditto V V Transformation (discard
 * pile, the old one is discarded), Zoroark Phantom Transformation / Ditto Transformative Start
 * (discard this Pokémon and its cards, the chosen Pokémon enters fresh in its place), Ditto
 * Transform (a hand Basic goes on top of this Pokémon). The chosen card is re-checked against
 * the live zone on resume, so a stale pick does nothing.
 */
function transformAbility(ctx) {
  const { draft, player, step } = ctx;
  const outgoing = findCard(draft, ctx.sourceCard?.instanceId)?.card;
  const root = sourceRoot(ctx);
  if (!outgoing || !root) return skip(ctx, 'source_not_in_play');
  const candidates = transformCandidates(ctx, outgoing);

  if (ctx.selection) {
    const incoming = candidates.find((c) => c.instanceId === ctx.selection[0]);
    if (!incoming) return skip(ctx, 'target_not_found');
    if (step.onTop) {
      attachTo(player, incoming, root, ctx.events);
    } else if (step.keepState) {
      swapInPlace(player, outgoing, incoming, ctx.events);
      // Deoxys Form Change (customhb): attached cards and damage counters move over; the
      // Pokémon that went back to the hand took its Special Conditions with it.
      if (step.keepConditions === false) clearConditions(incoming);
      if (step.source === 'hand') player.zones.hand.push(outgoing);
      // Deoxys Form Change, Castform Temperament: the old form goes back into the deck.
      else if (step.source === 'deck') player.zones.deck.unshift(outgoing);
      else discardCardToPlayerZone(player, outgoing);
    } else {
      const zone = player.zones[zoneIdOf(player, root)];
      discardInPlayPokemon(player, root, ctx.events);
      removeFromZones(player, incoming);
      incoming.attachedTo = null;
      incoming.enteredPlayTurn = draft.turn?.number ?? null;
      zone.push(incoming);
      ctx.events.push({
        type: 'pokemonSwapped',
        playerId: player.playerId,
        instanceId: incoming.instanceId,
        replacedInstanceId: root.instanceId,
      });
    }
    if (step.shuffle) shuffleDeck(player, ctx);
    return null;
  }
  if (candidates.length === 0) return skip(ctx, 'no_transform_target');
  return ctx.ask({
    prompt: `${sourceName(ctx, 'Ability')}: Choose the Pokémon to put in this Pokémon's place`,
    options: candidates,
    min: 1,
    max: 1,
  });
}

/** The player's in-play roots a self-attach-as-Energy step (Buzzap, Battery) may attach to. */
export function selfAttachTargets(ctx, self) {
  const { player, step } = ctx;
  const filter = step.targetFilter || '';
  const names = /\{[a-z]\}|^pok[eé]mon$/.test(filter) ? [] : filter.split(/\s+or\s+/);
  return rootsOf(player).filter((root) => {
    // A Knocked Out holder can't receive itself, whether or not the text says "other".
    if ((step.targetOther || step.knockOutSelf) && root.instanceId === self?.instanceId) return false;
    if (!rootMatchesTarget(player, root, filter)) return false;
    if (names.length === 0) return true;
    const name = String(topCardOf(player, root)?.name || '').toLowerCase();
    return names.some((n) => name === n.trim());
  });
}

/**
 * Electrode Buzzap / Buzzap Thunder (Knock Out this Pokémon and attach it as a Special Energy)
 * and Charjabug Battery (attach this card from your hand as a Special Energy). The attached card
 * carries `asEnergy.provides`; the Knock Out itself — Prizes, discarding the rest of the stack,
 * promotion — is the reducer's (`abilitySelfKnockOut`, settleAbilityOutcomes).
 * A Battery dropped onto a Pokémon (reduce/ability promoteSelfAttachDrop) names that Pokémon
 * as `step.targetId`, so the drop attaches there instead of asking.
 */
function selfAttachEnergyAbility(ctx) {
  const { draft, player, step } = ctx;
  const card = findCard(draft, ctx.sourceCard?.instanceId)?.card;
  if (!card || !step.provides) return skip(ctx, 'source_not_found');
  const self = step.fromHand ? null : sourceRoot(ctx);
  if (step.fromHand ? !player.zones.hand.includes(card) : !self) {
    return skip(ctx, 'source_not_found');
  }
  const targets = selfAttachTargets(ctx, self);

  const attach = (target) => {
    if (step.knockOutSelf) {
      ctx.events.push({
        type: 'abilitySelfKnockOut',
        playerId: player.playerId,
        rootId: self.instanceId,
        cardId: card.instanceId,
        targetId: target.instanceId,
        provides: [...step.provides],
      });
      return null;
    }
    card.asEnergy = { provides: [...step.provides] };
    attachTo(player, card, target, ctx.events);
    return null;
  };

  const chosenId = ctx.selection ? ctx.selection[0] : step.targetId;
  if (chosenId != null) {
    const target = targets.find((c) => c.instanceId === chosenId);
    if (!target) return skip(ctx, 'target_not_found');
    return attach(target);
  }
  if (targets.length === 0) return skip(ctx, 'no_attach_target');
  if (targets.length === 1) return attach(targets[0]);
  return ctx.ask({
    prompt: `${sourceName(ctx, 'Ability')}: Choose a Pokémon to attach this card to as Energy`,
    options: targets,
    min: 1,
    max: 1,
  });
}

/** Whether `root` has room for one more Pokémon Tool (θ Double raises the cap). */
function hasToolRoom(player, root) {
  const zone = zoneOfRoot(player, root) || [];
  return attachedToolCards(root, zone).length < toolCapacity(topCardOf(player, root), zone);
}

/**
 * Shedinja Vessel of Life, Klefki Wonder Lock, Unown Q/G/E (rules/self-attach-tool.mjs): discard
 * every card attached to this Pokémon, then attach the card itself to another of your Pokémon as
 * a Pokémon Tool carrying `asTool.text`. The cards it evolved from go to the discard pile with the
 * rest. Leaving the Active Spot is settled by the reducer (useAbilityCommand). A drop onto a
 * Pokémon names it as `step.targetId`, so the drop attaches there instead of asking.
 */
function selfAttachToolAbility(ctx) {
  const { draft, player, step } = ctx;
  const card = findCard(draft, ctx.sourceCard?.instanceId)?.card;
  const self = sourceRoot(ctx);
  if (!card || !self) return skip(ctx, 'source_not_found');
  const targets = rootsOf(player).filter(
    (root) => root.instanceId !== self.instanceId && hasToolRoom(player, root)
  );

  const attach = (target) => {
    const left = [self, ...attachedCards(player, self.instanceId)].filter((c) => c !== card);
    for (const discarded of left) {
      removeFromZones(player, discarded);
      discarded.attachedTo = null;
      discardCardToPlayerZone(player, discarded);
    }
    if (left.length > 0) {
      ctx.events.push({
        type: 'cardsDiscarded',
        playerId: player.playerId,
        cards: namedCards(left),
      });
    }
    // Damage and Special Conditions live on the root; neither the discarded root nor the card
    // carries them on.
    for (const cleared of new Set([self, card])) {
      cleared.damage = 0;
      clearConditions(cleared);
    }
    card.asTool = {
      text: step.toolText,
      ...(step.discardAfterOpponentTurn
        ? { discardAtEndOfTurn: (draft.turn?.number || 0) + 1 }
        : {}),
    };
    attachTo(player, card, target, ctx.events);
    return null;
  };

  const chosenId = ctx.selection ? ctx.selection[0] : step.targetId;
  if (chosenId != null) {
    const target = targets.find((c) => c.instanceId === chosenId);
    if (!target) return skip(ctx, 'target_not_found');
    return attach(target);
  }
  if (targets.length === 0) return skip(ctx, 'no_attach_target');
  if (targets.length === 1) return attach(targets[0]);
  return ctx.ask({
    prompt: `${sourceName(ctx, 'Ability')}: Choose a Pokémon to attach this card to as a Pokémon Tool`,
    options: targets,
    min: 1,
    max: 1,
  });
}

/**
 * The two Tool picks of a move or swap between the Active Pokémon: your Tool (`own`), then theirs
 * (`other`). Each answer replaces `ctx.selection`, so the first is carried in `memo`, or two
 * two-Tool Pokémon ask for each other forever.
 */
function toolPicks(ctx, mine, kind) {
  const byId = (cards, id) => cards.find((c) => c.instanceId === id);
  const carried = ctx.memo?.ownToolId;
  const own = mine.length === 1 ? mine[0] : byId(mine, carried ?? ctx.selection?.[0]);
  const answered = mine.length === 1 || carried != null;
  return {
    own,
    other: (cards) => (answered ? byId(cards, ctx.selection?.[0]) : undefined),
    ask: (cards, what) =>
      ctx.ask({
        prompt: `${sourceName(ctx, kind)}: Choose ${what}`,
        options: cards,
        min: 1,
        max: 1,
        memo: own ? { ownToolId: own.instanceId } : undefined,
      }),
  };
}

/**
 * Sableye / Grafaiai / Whimsicott Trickster and Technical Machine: Confuse's Trick: move the Tool on this Pokémon to the opponent's Active
 * Pokémon. A full Pokémon (θ Double holds two) discards one Tool first. One choice is asked per
 * resume: which of this Pokémon's Tools moves, else which of the opponent's Tools is discarded.
 * The moved card stays owned by its player (`ownerId`).
 */
export function moveToolToOpponent(ctx) {
  const { draft, player, opponent } = ctx;
  const self = sourceRoot(ctx);
  const target = opponent && activeOf(opponent);
  if (!self || !target) return skip(ctx, 'source_not_found');
  const mine = attachedToolCards(self, zoneOfRoot(player, self) || []);
  if (mine.length === 0) return skip(ctx, 'no_tool_attached');
  if (effectShieldBlocks(ctx, opponent, target)) return skip(ctx, 'effect_shield');

  const theirs = attachedToolCards(target, zoneOfRoot(opponent, target) || []);
  const full = !hasToolRoom(opponent, target);
  const pick = toolPicks(ctx, mine, 'Ability');
  if (!pick.own) return pick.ask(mine, "the Pokémon Tool to move to your opponent's Active Pokémon");
  const moved = pick.own;
  const discarded = full ? (theirs.length === 1 ? theirs[0] : pick.other(theirs)) : null;
  if (full && !discarded) return pick.ask(theirs, "the Pokémon Tool to discard from your opponent's Active Pokémon");

  if (discarded) discardCard(draft, discarded, ctx.events);
  moved.ownerId = moved.ownerId || player.playerId;
  removeFromZones(player, moved);
  moved.attachedTo = target.instanceId;
  opponent.zones[zoneIdOf(opponent, target)].push(moved);
  ctx.events.push({
    type: 'cardAttached',
    instanceId: moved.instanceId,
    targetInstanceId: target.instanceId,
    playerId: opponent.playerId,
  });
  return null;
}

/**
 * Hisuian Zorua Trick (customhb-749): "Switch your opponent's Active Pokémon Tool card with this
 * Pokémon's attached Pokémon Tool card." One Tool each way; an Active Pokémon with no Tool gives
 * nothing back and still takes this Pokémon's. A side holding two Tools (θ Double) is asked which
 * one trades. Skipped when this Pokémon has no Tool.
 */
export function swapToolsWithOpponent(ctx) {
  const { player, opponent } = ctx;
  const self = sourceRoot(ctx);
  const target = opponent && activeOf(opponent);
  if (!self || !target) return skip(ctx, 'source_not_found');
  const mine = attachedToolCards(self, zoneOfRoot(player, self) || []);
  const theirs = attachedToolCards(target, zoneOfRoot(opponent, target) || []);
  if (mine.length === 0) return skip(ctx, 'no_tool_attached');
  if (effectShieldBlocks(ctx, opponent, target)) return skip(ctx, 'effect_shield');

  const pick = toolPicks(ctx, mine, 'Attack');
  if (!pick.own) return pick.ask(mine, "the Pokémon Tool to switch to your opponent's Active Pokémon");
  const give = pick.own;
  const take = theirs.length === 1 ? theirs[0] : pick.other(theirs);
  if (theirs.length > 0 && !take) return pick.ask(theirs, "the Pokémon Tool of your opponent's Active Pokémon to switch");

  const mineZone = zoneIdOf(player, self);
  const theirZone = zoneIdOf(opponent, target);
  give.ownerId = give.ownerId || player.playerId;
  removeFromZones(player, give);
  give.attachedTo = target.instanceId;
  opponent.zones[theirZone].push(give);
  const moves = [[give, target, opponent]];
  if (take) {
    take.ownerId = take.ownerId || opponent.playerId;
    removeFromZones(opponent, take);
    take.attachedTo = self.instanceId;
    player.zones[mineZone].push(take);
    moves.push([take, self, player]);
  }
  for (const [card, host, owner] of moves) {
    ctx.events.push({ type: 'cardAttached', instanceId: card.instanceId, targetInstanceId: host.instanceId, playerId: owner.playerId });
  }
  return null;
}

/**
 * Alolan Meowth Thief (set.json record customhb-1352, from cardback): "If your opponent's Active Pokémon
 * has a Pokémon Tool, move it from that Pokémon to this Pokémon. Put that card into your opponent's
 * discard pile." The Tool moves onto this Pokémon and stays the opponent's card (`ownerId`), so it
 * reaches their discard pile when it leaves play; when this Pokémon has no room it goes there now.
 * A side holding two Tools (θ Double) is asked which one is taken.
 */
export function stealOppTool(ctx) {
  const { draft, player, opponent } = ctx;
  const self = sourceRoot(ctx);
  const target = opponent && activeOf(opponent);
  if (!self || !target) return skip(ctx, 'source_not_found');
  const theirs = attachedToolCards(target, zoneOfRoot(opponent, target) || []);
  if (theirs.length === 0) return skip(ctx, 'no_tool_attached');
  if (effectShieldBlocks(ctx, opponent, target)) return skip(ctx, 'effect_shield');
  const taken = theirs.length === 1 ? theirs[0] : pickById(theirs, ctx.selection)[0];
  if (!taken) {
    return ctx.ask({
      prompt: `${sourceName(ctx, 'Attack')}: Choose the Pokémon Tool to take from your opponent's Active Pokémon`,
      options: theirs,
      min: 1,
      max: 1,
    });
  }
  if (!hasToolRoom(player, self)) {
    discardCard(draft, taken, ctx.events);
    return null;
  }
  taken.ownerId = taken.ownerId || opponent.playerId;
  removeFromZones(opponent, taken);
  taken.attachedTo = self.instanceId;
  player.zones[zoneIdOf(player, self)].push(taken);
  ctx.events.push({ type: 'cardAttached', instanceId: taken.instanceId, targetInstanceId: self.instanceId, playerId: player.playerId });
  return null;
}

/**
 * Excadrill Excavation: you may attach a Pokémon Tool from your discard pile to this Pokémon.
 * Skipped (not used up) when the discard pile holds no Tool or this Pokémon has no room for one;
 * declining the pick (an empty selection) attaches nothing.
 */
function attachToolFromDiscardAbility(ctx) {
  const { player } = ctx;
  const self = sourceRoot(ctx);
  if (!self) return skip(ctx, 'source_not_found');
  const tools = (player.zones.discard || []).filter(isPokemonToolCard);
  if (tools.length === 0) return skip(ctx, 'no_tool_in_discard');
  if (!hasToolRoom(player, self)) return skip(ctx, 'no_tool_room');
  if (ctx.selection) {
    const [picked] = pickById(tools, ctx.selection);
    if (picked) attachTo(player, picked, self, ctx.events);
    return null;
  }
  return ctx.ask({
    prompt: `${sourceName(ctx, 'Ability')}: You may attach a Pokémon Tool from your discard pile to ${shownName(ctx.draft, self)}`,
    options: tools,
    min: 0,
    max: 1,
  });
}

/**
 * Homebrew Doduo Two Minds: look at the bottom 2 cards of your deck; you may move 1 of them to the
 * top. Declining (an empty selection) leaves the deck as it was.
 */
function bottomCardToTopAbility(ctx) {
  const { player, step } = ctx;
  const deck = player.zones.deck || [];
  if (deck.length === 0) return skip(ctx, 'empty_deck');
  const viewed = deck.slice(-Math.min(step.count || 2, deck.length));
  if (ctx.selection) {
    const card = viewed.find((c) => c.instanceId === ctx.selection[0]);
    if (!card) return null;
    removeFromZones(player, card);
    deck.unshift(card);
    ctx.events.push({ type: 'cardMoved', instanceId: card.instanceId, from: 'deck', to: 'deck', playerId: player.playerId });
    return null;
  }
  ctx.events.push({
    type: 'cardsRevealed',
    playerId: player.playerId,
    revealedTo: player.playerId,
    cards: namedCards(viewed),
  });
  return ctx.ask({
    prompt: `${sourceName(ctx, 'Ability')}: You may move 1 of the bottom ${viewed.length} cards of your deck to the top`,
    options: viewed,
    min: 0,
    max: 1,
  });
}

// ── I154: the parsed Trainer step kinds that had no server executor ───────

/** Attached Energy a step's `energy` filter selects ('Special Energy' or any). */
function attachedEnergyMatches(card, spec) {
  if (!isEnergy(card)) return false;
  return String(spec || '').includes('Special') ? isSpecialEnergy(card) : true;
}

// Any removable Energy on the opponent's Active Pokémon, when an effect may target it.
function opponentActiveRemovableEnergy(ctx) {
  const active = targetableRoots(ctx, ctx.opponent).find((root) => root === activeOf(ctx.opponent));
  return opponentRemovableEnergy(ctx, null, active ? [active] : []);
}

// The Energy `spec` selects on the opponent's targetable Pokémon that an effect may remove.
function opponentRemovableEnergy(ctx, spec, roots = targetableRoots(ctx, ctx.opponent)) {
  return roots
    .flatMap((root) => attachedCards(ctx.opponent, root.instanceId))
    .filter((c) => attachedEnergyMatches(c, spec) && energyRemovable(ctx, ctx.opponent, c));
}

// Alph Lithograph: return the Stadium in play to its owner's hand.
function returnStadiumToHand(ctx) {
  const stadium = ctx.draft.stadium;
  if (!stadium) return skip(ctx, 'no_stadium');
  if (stadiumShieldedFromTrainer(ctx)) return skip(ctx, 'effect_shield');
  const owner = takeStadiumFromPlay(ctx);
  owner.zones.hand.push(stadium);
  ctx.events.push({
    type: 'cardMoved',
    instanceId: stadium.instanceId,
    from: 'stadium',
    to: 'hand',
    playerId: owner.playerId,
  });
  return null;
}

// Alph Lithograph: shuffle your deck.
function shuffleDeckOnly(ctx) {
  shuffleDeck(ctx.player, ctx);
  return null;
}

// Pseudo-option ids for searchOrRecover's Choose 1 (negative: never a card instanceId).
export const FROM_DECK_OPTION = -201;
export const FROM_DISCARD_OPTION = -202;

// Fossil Excavation Map: "Choose 1: Search your deck for an <X> card, reveal it, and put it into
// your hand. Then, shuffle your deck. / Put an <X> card from your discard pile into your hand."
// The deck mode is always legal (a search may fail to find); the discard mode needs a match.
function searchOrRecover(ctx) {
  const { player, step } = ctx;
  const matching = (zone) =>
    (player.zones[zone] || []).filter(
      (c) => matchesSearch(c, step.what) && (zone !== 'discard' || canLeaveDiscardTo(c, 'hand'))
    );
  const toHand = (card, from) => {
    removeFromZones(player, card);
    player.zones.hand.push(card);
    ctx.events.push({ type: 'cardMoved', instanceId: card.instanceId, from, to: 'hand', playerId: player.playerId });
    // A discard-pile card was public already; a deck card is named only when revealed (design 059).
    if (from !== 'deck' || ctx.revealsPicks) {
      ctx.events.push({ type: 'cardsRevealed', playerId: player.playerId, cards: [{ instanceId: card.instanceId, name: card.name }] });
    }
  };
  const askFrom = (zone) => {
    const options = matching(zone);
    if (zone === 'deck' && options.length === 0) {
      shuffleDeck(player, ctx);
      return null;
    }
    return ctx.ask({
      prompt: `${sourceName(ctx, 'Trainer')}: Choose ${zone === 'deck' ? 'up to 1' : '1'} ${step.what} card from your ${
        zone === 'deck' ? 'deck' : 'discard pile'
      } to put into your hand`,
      options,
      min: zone === 'deck' ? 0 : 1,
      max: 1,
      memo: { phase: zone },
    });
  };

  const phase = ctx.memo?.phase;
  if (ctx.selection && (phase === 'deck' || phase === 'discard')) {
    const card = pickById(matching(phase), ctx.selection)[0];
    if (card) toHand(card, phase);
    if (phase === 'deck') shuffleDeck(player, ctx);
    return null;
  }
  if (ctx.selection && phase === 'mode') {
    return askFrom(ctx.selection[0] === FROM_DISCARD_OPTION ? 'discard' : 'deck');
  }
  if (matching('discard').length === 0) return askFrom('deck');
  return ctx.ask({
    prompt: `${sourceName(ctx, 'Trainer')}: Choose 1`,
    options: [
      { instanceId: FROM_DECK_OPTION, name: `Search your deck for a ${step.what} card` },
      { instanceId: FROM_DISCARD_OPTION, name: `Put a ${step.what} card from your discard pile into your hand` },
    ],
    min: 1,
    max: 1,
    memo: { phase: 'mode' },
  });
}

// Buddy-Buddy Rescue: each player takes a Pokémon from their discard; opponent first.
function eachPlayerRecoverPokemon(ctx) {
  const order = [ctx.opponent, ctx.player].filter(Boolean);
  let turn = ctx.memo?.turn ?? 0;
  const recover = (owner, card) => {
    removeFromZones(owner, card);
    owner.zones.hand.push(card);
    ctx.events.push({
      type: 'cardMoved',
      instanceId: card.instanceId,
      from: 'discard',
      to: 'hand',
      playerId: owner.playerId,
    });
    return null;
  };
  if (ctx.selection) {
    const owner = order[turn];
    const card = owner.zones.discard.find((c) => c.instanceId === ctx.selection[0]);
    if (card) recover(owner, card);
    turn += 1;
  }
  for (; turn < order.length; turn++) {
    const owner = order[turn];
    const candidates = (owner.zones.discard || []).filter((c) => isPokemon(c) && canLeaveDiscardTo(c, 'hand'));
    if (candidates.length === 0) continue;
    return ctx.ask({
      player: owner.playerId,
      prompt: `${sourceName(ctx, 'Trainer')}: Choose a Pokémon from your discard pile`,
      options: candidates,
      min: 1,
      max: 1,
      memo: { turn },
    });
  }
  return null;
}

// Caitlin: put any number of hand cards on the bottom, then draw that many.
function putHandBottomThenDraw(ctx) {
  const { player } = ctx;
  const hand = player.zones.hand || [];
  if (ctx.selection) {
    const chosen = pickById(hand, ctx.selection);
    moveChosenToDeckBottom(player, chosen, ctx.events);
    drawCards(player, chosen.length, ctx.events);
    return null;
  }
  if (hand.length === 0) return skip(ctx, 'empty_hand');
  return ctx.ask({
    prompt: `${sourceName(ctx, 'Trainer')}: Put any number of cards from your hand on the bottom of your deck`,
    options: hand,
    min: 0,
    max: hand.length,
  });
}

// Eneporter: move a Special Energy between the opponent's Pokémon.
function moveEnergyOpponent(ctx) {
  const { opponent, step } = ctx;
  if (!opponent) return skip(ctx, 'no_opponent');
  const roots = targetableRoots(ctx, opponent);
  const energies = opponentRemovableEnergy(ctx, step.energy, roots);
  if (ctx.memo?.phase === 'target') {
    const energy = energies.find((c) => c.instanceId === ctx.memo.energyId);
    const target = roots.find((c) => c.instanceId === ctx.selection?.[0]);
    if (!energy || !target) return skip(ctx, 'target_not_found');
    attachTo(opponent, energy, target, ctx.events);
    return null;
  }
  if (ctx.selection) {
    const energy = energies.find((c) => c.instanceId === ctx.selection[0]);
    if (!energy) return skip(ctx, 'target_not_found');
    const targets = roots.filter((c) => c.instanceId !== energy.attachedTo);
    if (targets.length === 0) return skip(ctx, 'no_target');
    return ctx.ask({
      prompt: `${sourceName(ctx, 'Trainer')}: Choose a Pokémon to move ${energy.name} to`,
      options: targets,
      min: 1,
      max: 1,
      memo: { phase: 'target', energyId: energy.instanceId },
    });
  }
  if (energies.length === 0 || roots.length < 2) return skip(ctx, 'no_energy_to_move');
  return ctx.ask({
    prompt: `${sourceName(ctx, 'Trainer')}: Choose an Energy to move`,
    options: energies,
    min: 1,
    max: 1,
  });
}

// Fan of Waves / Lost Remover: send an attached Special Energy to the deck bottom / Lost Zone.
function sendOpponentEnergy(ctx, destination) {
  const { opponent, step } = ctx;
  if (!opponent) return skip(ctx, 'no_opponent');
  const candidates = opponentRemovableEnergy(ctx, step.energy);
  const send = (energy) => {
    removeFromZones(opponent, energy);
    energy.attachedTo = null;
    if (destination === 'deck') opponent.zones.deck.push(energy);
    else pushToLostZone(opponent, energy);
    ctx.events.push({
      type: 'cardMoved',
      instanceId: energy.instanceId,
      from: 'inPlay',
      to: destination === 'deck' ? 'deck' : 'lostZone',
      playerId: opponent.playerId,
    });
    return null;
  };
  if (ctx.selection) {
    const energy = candidates.find((c) => c.instanceId === ctx.selection[0]);
    return energy ? send(energy) : skip(ctx, 'target_not_found');
  }
  if (candidates.length === 0) return skip(ctx, 'no_energy');
  if (candidates.length === 1) return send(candidates[0]);
  return ctx.ask({
    prompt: `${sourceName(ctx, 'Trainer')}: Choose an Energy to put ${
      destination === 'deck' ? "on the bottom of your opponent's deck" : 'in the Lost Zone'
    }`,
    options: candidates,
    min: 1,
    max: 1,
  });
}

const sendEnergyToDeckBottom = (ctx) => sendOpponentEnergy(ctx, 'deck');
const sendEnergyToLostZone = (ctx) => sendOpponentEnergy(ctx, 'lostZone');

// Quaking Hammer (customhb-333): "Choose 1 of your opponent's Pokémon and move 2 Energy attached
// to it to the Lost Zone." A Pokémon holding fewer Energy than that loses all it has.
function sendEnergiesToLostZoneFromOneHost(ctx) {
  const { opponent, step } = ctx;
  if (!opponent) return skip(ctx, 'no_opponent');
  const count = step.count || 1;
  const energyOn = (root) =>
    attachedCards(opponent, root.instanceId).filter(
      (c) => attachedEnergyMatches(c, step.energy) && energyRemovable(ctx, opponent, c)
    );
  const hosts = targetableRoots(ctx, opponent).filter((root) => energyOn(root).length > 0);
  const sendAll = (energies) => {
    for (const energy of energies) {
      removeFromZones(opponent, energy);
      energy.attachedTo = null;
      pushToLostZone(opponent, energy);
      ctx.events.push({ type: 'cardMoved', instanceId: energy.instanceId, from: 'inPlay', to: 'lostZone', playerId: opponent.playerId });
    }
    return null;
  };
  const pickEnergies = (host) => {
    const energies = energyOn(host);
    if (energies.length <= count) return sendAll(energies);
    return ctx.ask({
      prompt: `${sourceName(ctx, 'Trainer')}: Choose ${count} Energy attached to ${topCardOf(opponent, host)?.name || 'that Pokémon'} to put in the Lost Zone`,
      options: energies,
      min: count,
      max: count,
      memo: { stage: 'energy', hostId: host.instanceId },
    });
  };

  if (ctx.memo?.stage === 'energy') {
    const host = hosts.find((root) => root.instanceId === ctx.memo.hostId);
    if (!host) return skip(ctx, 'target_not_found');
    const picked = pickById(energyOn(host), ctx.selection);
    return picked.length === Math.min(count, energyOn(host).length) ? sendAll(picked) : skip(ctx, 'target_not_found');
  }
  if (ctx.selection) {
    const host = hosts.find((root) => root.instanceId === ctx.selection[0]);
    return host ? pickEnergies(host) : skip(ctx, 'target_not_found');
  }
  if (hosts.length === 0) return skip(ctx, 'no_opponent_energy');
  if (hosts.length === 1) return pickEnergies(hosts[0]);
  return ctx.ask({
    prompt: `${sourceName(ctx, 'Trainer')}: Choose 1 of your opponent's Pokémon with Energy attached`,
    options: hosts,
    min: 1,
    max: 1,
    memo: { stage: 'host' },
  });
}

const isItemKind = (card) =>
  isTrainer(card) && !isSupporterTrainer(card) && !isStadiumCard(card);

// Ghetsis: the opponent shuffles their hand's Item cards into their deck; you draw that many.
function opponentHandShuffleItemsDraw(ctx) {
  const { player, opponent } = ctx;
  if (!opponent) return skip(ctx, 'no_opponent');
  const hand = opponent.zones.hand || [];
  ctx.events.push({
    type: 'cardsRevealed',
    playerId: opponent.playerId,
    revealedTo: ctx.playerId,
    cards: namedCards(hand),
  });
  const items = hand.filter(isItemKind);
  if (items.length > 0) {
    for (const card of items) removeFromZones(opponent, card);
    opponent.zones.deck.push(...items);
    shuffleDeck(opponent, ctx);
  }
  drawCards(player, items.length, ctx.events);
  return null;
}

// Gym Badge: flip until tails, draw a card per heads.
function flipUntilTailsDraw(ctx) {
  const { player } = ctx;
  let heads = 0;
  for (let i = 0; i < 100; i++) {
    const face = flipFace(ctx);
    ctx.events.push({ type: 'coinFlipped', playerId: player.playerId, face });
    if (face === 'tails') break;
    heads += 1;
  }
  drawCards(player, heads, ctx.events);
  return null;
}

// Hugh: each player draws or discards down to N; opponent first.
function eachPlayerHandToFive(ctx) {
  const { player, opponent, step } = ctx;
  const target = step.count || 5;
  // Milotic Dew Guard (I219): a shielded opponent's hand sits the Supporter out.
  const order = [opponent, player].filter((side) => side && !playerShieldBlocks(ctx, side));
  if (!step.opponentFirst) order.reverse();
  let turn = ctx.memo?.turn ?? 0;
  if (ctx.selection) {
    discardSelectedFromHand(ctx, order[turn]);
    turn += 1;
  }
  for (; turn < order.length; turn++) {
    const owner = order[turn];
    const short = target - owner.zones.hand.length;
    if (short > 0) {
      drawCards(owner, short, ctx.events);
      continue;
    }
    const choice = askDiscardDownTo(ctx, owner, target, { turn });
    if (choice) return choice;
  }
  return null;
}

// Jessie & James: each player discards N; opponent first.
function eachPlayerDiscardFromHand(ctx) {
  const { player, opponent, step } = ctx;
  const count = step.count || 2;
  // Milotic Dew Guard (I219): a shielded opponent's hand sits the Supporter out.
  const order = [opponent, player].filter((side) => side && !playerShieldBlocks(ctx, side));
  if (!step.opponentFirst) order.reverse();
  let turn = ctx.memo?.turn ?? 0;
  if (ctx.selection) {
    discardSelectedFromHand(ctx, order[turn]);
    turn += 1;
  }
  for (; turn < order.length; turn++) {
    const owner = order[turn];
    const n = Math.min(count, owner.zones.hand.length);
    if (n === 0) continue;
    return ctx.ask({
      player: owner.playerId,
      prompt: `${sourceName(ctx, 'Trainer')}: Discard ${n} card${n > 1 ? 's' : ''} from your hand`,
      options: owner.zones.hand,
      min: n,
      max: n,
      memo: { turn },
    });
  }
  return null;
}

// Delinquent: "Discard any Stadium card in play. If you do, your opponent discards 3 cards
// from his or her hand." The opponent picks; the discard only happens when a Stadium went.
function opponentDiscardFromHand(ctx) {
  const { opponent, step } = ctx;
  if (!opponent) return skip(ctx, 'no_opponent');
  const stadiumWent = (ctx.events || []).some(
    (event) => event.type === 'cardMoved' && event.from === 'stadium'
  );
  if (!ctx.selection && step.requiresStadium && !stadiumWent) return skip(ctx, 'no_stadium');
  if (playerShieldBlocks(ctx, opponent)) return skip(ctx, 'effect_shield');
  if (ctx.selection) {
    discardSelectedFromHand(ctx, opponent);
    return null;
  }
  const count = Math.min(step.count || 1, opponent.zones.hand.length);
  if (count === 0) return skip(ctx, 'empty_hand');
  return ctx.ask({
    player: opponent.playerId,
    prompt: `${sourceName(ctx, 'Trainer')}: Discard ${count} card${count > 1 ? 's' : ''} from your hand`,
    options: opponent.zones.hand,
    min: count,
    max: count,
  });
}

// Lt. Surge: a Basic from hand takes the Active Spot; the old Active moves to the Bench.
function putHandBasicAsActive(ctx) {
  const { player } = ctx;
  const active = activeOf(player);
  if (!active || benchRootsOf(player).length >= benchLimitIn(ctx, player)) return skip(ctx, 'bench_full');
  if (switchOutBlocked(ctx, player, active)) return skip(ctx, 'switch_locked');
  const basics = (player.zones.hand || []).filter((c) => isPokemon(c) && stageOf(c) === 'Basic');
  const apply = (card) => {
    removeFromZones(player, card);
    card.attachedTo = null;
    for (const c of [active, ...attachedCards(player, active.instanceId)]) {
      removeFromZones(player, c);
      player.zones.bench.push(c);
    }
    player.zones.active.push(card);
    card.enteredPlayTurn = ctx.draft?.turn?.number;
    ctx.events.push({
      type: 'cardMoved',
      instanceId: card.instanceId,
      from: 'hand',
      to: 'active',
      playerId: player.playerId,
    });
    // The old Active moved to the Bench on its owner's turn (Spikemuth). Nothing was switched
    // with a Benched Pokémon, so Dust Island's and Ancient Hazard's "switch" wording is not met.
    const stadium = ctx.draft?.stadium?.card || ctx.draft?.stadium;
    for (const effect of stadiumOnSwitchTriggers(stadium, { switchedOut: active, switchedIn: card })) {
      applyStadiumTriggerEffect(ctx.draft, effect, { host: active, hostPlayerId: player.playerId, events: ctx.events });
    }
    clearActiveSpotState(active);
    ctx.events.push({
      type: 'cardSwitched',
      playerId: player.playerId,
      activeId: active.instanceId,
      benchId: card.instanceId,
    });
    return null;
  };
  if (ctx.selection) {
    const card = basics.find((c) => c.instanceId === ctx.selection[0]);
    return card ? apply(card) : skip(ctx, 'target_not_found');
  }
  if (basics.length === 0) return skip(ctx, 'no_basic_in_hand');
  if (basics.length === 1) return apply(basics[0]);
  return ctx.ask({
    prompt: `${sourceName(ctx, 'Trainer')}: Choose a Basic Pokémon from your hand to put in the Active Spot`,
    options: basics,
    min: 1,
    max: 1,
  });
}

// Lysandre Prism Star: one opponent discard card to the Lost Zone per qualifying Pokémon.
function opponentDiscardToLostZonePerPokemon(ctx) {
  const { player, opponent, step } = ctx;
  if (!opponent) return skip(ctx, 'no_opponent');
  const symbol = String(step.energyType || '').match(/\{([a-z])\}/i)?.[1]?.toLowerCase();
  const count = rootsOf(player).filter(
    (root) => !symbol || pokemonHasType(topCardOf(player, root), symbol)
  ).length;
  if (count === 0) return skip(ctx, 'no_qualifying_pokemon');
  let done = ctx.memo?.done ?? 0;
  if (ctx.selection) {
    const card = (opponent.zones.discard || []).find((c) => c.instanceId === ctx.selection[0]);
    if (card) {
      removeFromZones(opponent, card);
      pushToLostZone(opponent, card);
      ctx.events.push({
        type: 'cardMoved',
        instanceId: card.instanceId,
        from: 'discard',
        to: 'lostZone',
        playerId: opponent.playerId,
      });
    }
    done += 1;
  }
  if (done >= count) return null;
  const candidates = opponent.zones.discard || [];
  if (candidates.length === 0) return skip(ctx, 'empty_discard');
  return ctx.ask({
    prompt: `${sourceName(ctx, 'Trainer')}: Choose a card from your opponent's discard pile (${done + 1}/${count})`,
    options: candidates,
    min: 1,
    max: 1,
    memo: { done },
  });
}

// Max Revive / Recycle / Good Rod: a matching discard card goes on top of the deck.
function putDiscardOnTop(ctx) {
  const { player, step } = ctx;
  const what = String(step.what || 'card');
  const candidates = (player.zones.discard || []).filter((card) => {
    if (what === 'Pokémon') return isPokemon(card);
    if (what === 'Trainer') return isTrainer(card);
    return true;
  });
  const put = (card) => {
    removeFromZones(player, card);
    player.zones.deck.unshift(card);
    ctx.events.push({
      type: 'cardMoved',
      instanceId: card.instanceId,
      from: 'discard',
      to: 'deck',
      playerId: player.playerId,
    });
    return null;
  };
  if (ctx.selection) {
    const card = candidates.find((c) => c.instanceId === ctx.selection[0]);
    return card ? put(card) : skip(ctx, 'target_not_found');
  }
  if (candidates.length === 0) return skip(ctx, 'empty_discard');
  if (candidates.length === 1) return put(candidates[0]);
  return ctx.ask({
    prompt: `${sourceName(ctx, 'Trainer')}: Choose a card from your discard pile to put on top of your deck`,
    options: candidates,
    min: 1,
    max: 1,
  });
}

// Oracle: choose N deck cards, shuffle the rest, put the chosen cards on top.
function searchToTop(ctx) {
  const { player, step } = ctx;
  const deck = player.zones.deck;
  const count = Math.min(step.count || 2, deck.length);
  if (ctx.selection) {
    const chosen = pickById(deck, ctx.selection);
    for (const card of chosen) removeFromZones(player, card);
    shuffleDeck(player, ctx);
    player.zones.deck.unshift(...chosen);
    ctx.events.push({ type: 'cardsMovedToDeckTop', count: chosen.length, playerId: player.playerId });
    return null;
  }
  if (count === 0) return skip(ctx, 'empty_deck');
  return ctx.ask({
    prompt: `${sourceName(ctx, 'Trainer')}: Choose ${count} cards to put on top of your deck`,
    options: deck,
    min: count,
    max: count,
  });
}

// Pokémon Nurse / Pokémon Center: the Pokémon is fully healed and its attached Energy is discarded.
function healRootAndDiscardEnergy(ctx, root) {
  const { player } = ctx;
  root.damage = 0;
  ctx.events.push({ type: 'damageUpdated', instanceId: root.instanceId, damage: 0 });
  const energies = attachedCards(player, root.instanceId).filter(isEnergy);
  for (const energy of energies) {
    removeFromZones(player, energy);
    energy.attachedTo = null;
    discardCardToPlayerZone(player, energy);
  }
  if (energies.length > 0) {
    ctx.events.push({
      type: 'cardsDiscarded',
      playerId: player.playerId,
      cards: namedCards(energies),
    });
  }
}

// Pokémon Center: heal every damaged own Pokémon, then discard their Energy.
function healAllOwnAndDiscardEnergy(ctx) {
  const { player } = ctx;
  if (stadiumBlocksHealing(ctx.draft.stadium)) return skip(ctx, 'healing_blocked');
  const damaged = rootsOf(player).filter((root) => (root.damage || 0) > 0 && !effectShieldBlocks(ctx, player, root));
  if (damaged.length === 0) return skip(ctx, 'no_damaged_pokemon');
  for (const root of damaged) healRootAndDiscardEnergy(ctx, root);
  return null;
}

// Pokémon Nurse: heal 1 own Pokémon completely, then discard its Energy.
function healOneDiscardEnergy(ctx) {
  const { player } = ctx;
  if (stadiumBlocksHealing(ctx.draft.stadium)) return skip(ctx, 'healing_blocked');
  const candidates = rootsOf(player).filter((root) => (root.damage || 0) > 0 && !effectShieldBlocks(ctx, player, root));
  const apply = (root) => {
    healRootAndDiscardEnergy(ctx, root);
    return null;
  };
  if (ctx.selection) {
    const root = candidates.find((c) => c.instanceId === ctx.selection[0]);
    return root ? apply(root) : skip(ctx, 'target_not_found');
  }
  if (candidates.length === 0) return skip(ctx, 'no_damaged_pokemon');
  if (candidates.length === 1) return apply(candidates[0]);
  return ctx.ask({
    prompt: `${sourceName(ctx, 'Trainer')}: Choose a Pokémon to heal`,
    options: candidates,
    min: 1,
    max: 1,
  });
}

// Return Label / Surprise Box: a card from the opponent's discard to their deck bottom / hand.
function opponentDiscardMove(ctx, to) {
  const { opponent } = ctx;
  if (!opponent) return skip(ctx, 'no_opponent');
  const candidates = opponent.zones.discard || [];
  const move = (card) => {
    removeFromZones(opponent, card);
    if (to === 'deck') opponent.zones.deck.push(card);
    else opponent.zones.hand.push(card);
    ctx.events.push({
      type: 'cardMoved',
      instanceId: card.instanceId,
      from: 'discard',
      to,
      playerId: opponent.playerId,
    });
    return null;
  };
  if (ctx.selection) {
    const card = candidates.find((c) => c.instanceId === ctx.selection[0]);
    return card ? move(card) : skip(ctx, 'target_not_found');
  }
  if (candidates.length === 0) return skip(ctx, 'empty_discard');
  if (candidates.length === 1) return move(candidates[0]);
  return ctx.ask({
    prompt:
      to === 'deck'
        ? `${sourceName(ctx, 'Trainer')}: Choose a card from your opponent's discard pile to put on the bottom of their deck`
        : `${sourceName(ctx, 'Trainer')}: Choose a card from your opponent's discard pile to put into their hand`,
    options: candidates,
    min: 1,
    max: 1,
  });
}

const opponentDiscardToDeckBottom = (ctx) => opponentDiscardMove(ctx, 'deck');
const opponentDiscardToHand = (ctx) => opponentDiscardMove(ctx, 'hand');

// Seeker: each player returns a Benched Pokémon and its attachments to hand; you first.
function eachPlayerReturnBench(ctx) {
  const order = [ctx.player, ctx.opponent].filter(Boolean);
  let turn = ctx.memo?.turn ?? 0;
  const returnRoot = (owner, root) => {
    for (const card of [root, ...attachedCards(owner, root.instanceId)]) {
      removeFromZones(owner, card);
      card.attachedTo = null;
      owner.zones.hand.push(card);
    }
    ctx.events.push({
      type: 'cardMoved',
      instanceId: root.instanceId,
      from: 'bench',
      to: 'hand',
      playerId: owner.playerId,
    });
    return null;
  };
  if (ctx.selection) {
    const owner = order[turn];
    const root = benchRootsOf(owner).find((c) => c.instanceId === ctx.selection[0]);
    if (root) returnRoot(owner, root);
    turn += 1;
  }
  for (; turn < order.length; turn++) {
    const owner = order[turn];
    const bench = benchRootsOf(owner);
    if (bench.length === 0) continue;
    if (bench.length === 1) {
      returnRoot(owner, bench[0]);
      continue;
    }
    return ctx.ask({
      player: owner.playerId,
      prompt: `${sourceName(ctx, 'Trainer')}: Choose a Benched Pokémon to return to your hand`,
      options: bench,
      min: 1,
      max: 1,
      memo: { turn },
    });
  }
  return null;
}

// Switching Cups: trade a hand card for the top card of the deck.
function switchHandWithTop(ctx) {
  const { player } = ctx;
  const hand = player.zones.hand || [];
  const deck = player.zones.deck || [];
  const apply = (card) => {
    removeFromZones(player, card);
    const top = deck.shift();
    deck.unshift(card);
    player.zones.hand.push(top);
    ctx.events.push({
      type: 'cardMoved',
      instanceId: card.instanceId,
      from: 'hand',
      to: 'deck',
      playerId: player.playerId,
    });
    ctx.events.push({
      type: 'cardMoved',
      instanceId: top.instanceId,
      from: 'deck',
      to: 'hand',
      playerId: player.playerId,
    });
    return null;
  };
  if (ctx.selection) {
    const card = hand.find((c) => c.instanceId === ctx.selection[0]);
    if (!card || deck.length === 0) return skip(ctx, 'target_not_found');
    return apply(card);
  }
  if (hand.length === 0 || deck.length === 0) return skip(ctx, 'nothing_to_swap');
  if (hand.length === 1) return apply(hand[0]);
  return ctx.ask({
    prompt: `${sourceName(ctx, 'Trainer')}: Choose a card from your hand to put on top of your deck`,
    options: hand,
    min: 1,
    max: 1,
  });
}

// Team Rocket's Handiwork: flip N coins, mill per heads.
function millPerHeads(ctx) {
  const { opponent, step } = ctx;
  if (!opponent) return skip(ctx, 'no_opponent');
  let heads = 0;
  for (let i = 0; i < (step.coins || 2); i++) {
    const face = flipFace(ctx);
    ctx.events.push({ type: 'coinFlipped', playerId: ctx.player.playerId, face });
    if (face === 'heads') heads += 1;
  }
  const count = Math.min(heads * (step.per || 2), opponent.zones.deck.length);
  const milled = opponent.zones.deck.splice(0, count);
  for (const card of milled) discardCardToPlayerZone(opponent, card);
  if (milled.length > 0) {
    ctx.events.push({
      type: 'cardsDiscarded',
      playerId: opponent.playerId,
      cards: namedCards(milled),
    });
  }
  return null;
}

// Tool Retriever: up to N Tools attached to your Pokémon go to hand.
function toolsToHand(ctx) {
  const { player, step } = ctx;
  const attached = rootsOf(player)
    .flatMap((root) => attachedCards(player, root.instanceId))
    .filter(isToolCard);
  const max = Math.min(step.count || 2, attached.length);
  if (ctx.selection) {
    for (const tool of pickById(attached, ctx.selection)) {
      removeFromZones(player, tool);
      tool.attachedTo = null;
      player.zones.hand.push(tool);
      ctx.events.push({
        type: 'cardMoved',
        instanceId: tool.instanceId,
        from: 'attached',
        to: 'hand',
        playerId: player.playerId,
      });
    }
    return null;
  }
  if (attached.length === 0) return skip(ctx, 'no_tools');
  return ctx.ask({
    prompt: `${sourceName(ctx, 'Trainer')}: Choose up to ${max} Pokémon Tool card${max > 1 ? 's' : ''} to put into your hand`,
    options: attached,
    min: 0,
    max,
  });
}

// Tormenting Spray: reveal a random opponent's hand card; a Supporter is discarded.
function discardRandomOpponentHandIfSupporter(ctx) {
  const { opponent } = ctx;
  if (!opponent) return skip(ctx, 'no_opponent');
  // Mars prints "Draw 2 cards. If you do, discard …": when the draw clause
  // drew nothing, the follow-up does not resolve (review finding 6).
  if (
    ctx.step.requiresDraw &&
    !(ctx.events || []).some(
      (event) => event.type === 'cardsDrawn' && event.playerId === ctx.playerId && event.count > 0
    )
  ) {
    return skip(ctx, 'draw_failed');
  }
  const hand = opponent.zones.hand || [];
  if (hand.length === 0) return skip(ctx, 'empty_hand');
  const at = Math.floor((ctx.activeRng ? ctx.activeRng.next() : 0) * hand.length);
  const card = hand[at];
  ctx.events.push({
    type: 'cardsRevealed',
    playerId: opponent.playerId,
    revealedTo: ctx.playerId,
    cards: [{ instanceId: card.instanceId, name: card.name }],
  });
  // Mars discards the random card regardless of type; Tormenting Spray only
  // discards it when it is a Supporter.
  if (ctx.step.any || isSupporterTrainer(card)) {
    removeFromZones(opponent, card);
    discardCardToPlayerZone(opponent, card);
    ctx.events.push({
      type: 'cardsDiscarded',
      playerId: opponent.playerId,
      cards: [{ instanceId: card.instanceId, name: card.name }],
    });
  }
  return null;
}

// Drone Rotom (customhb): the opponent reveals one random hand card for each Pokémon in play
// (both sides) whose name has the word; a hand smaller than the count reveals all of it.
function revealOpponentRandomPerNamed(ctx) {
  const { opponent, player, step } = ctx;
  if (!opponent) return skip(ctx, 'no_opponent');
  if (playerShieldBlocks(ctx, opponent)) return skip(ctx, 'effect_shield');
  const count = [player, opponent]
    .flatMap((side) => rootsOf(side).map((root) => topNameIncludes(side, root, step.nameContains)))
    .filter(Boolean).length;
  if (count === 0) return skip(ctx, 'no_named_pokemon_in_play');
  const pool = [...(opponent.zones.hand || [])];
  if (pool.length === 0) return skip(ctx, 'empty_hand');
  const picked = [];
  while (picked.length < count && pool.length > 0) {
    const at = Math.floor((ctx.activeRng ? ctx.activeRng.next() : 0) * pool.length);
    picked.push(...pool.splice(at, 1));
  }
  ctx.events.push({
    type: 'cardsRevealed',
    playerId: opponent.playerId,
    revealedTo: ctx.playerId,
    cards: namedCards(picked),
  });
  return null;
}

// Silver Mirror (customhb): the two Active Pokémon swap Pokémon Tools. When only one of them
// holds a Tool, that Tool changes sides (the empty side is switched into holding it).
function swapActiveTools(ctx) {
  const { player, opponent } = ctx;
  if (!opponent) return skip(ctx, 'no_opponent');
  if (playerShieldBlocks(ctx, opponent)) return skip(ctx, 'effect_shield');
  const mine = activeOf(player);
  const theirs = activeOf(opponent);
  if (!mine || !theirs) return skip(ctx, 'no_active_pokemon');
  if (effectShieldBlocks(ctx, opponent, theirs)) return skip(ctx, 'effect_shield');
  const myTool = attachedCards(player, mine.instanceId).find(isToolCard);
  const theirTool = attachedCards(opponent, theirs.instanceId).find(isToolCard);
  if (!myTool && !theirTool) return skip(ctx, 'no_tools_on_actives');
  const give = (fromSide, tool, toSide, toRoot) => {
    if (!tool) return;
    removeFromZones(fromSide, tool);
    tool.attachedTo = toRoot.instanceId;
    toSide.zones[zoneIdOf(toSide, toRoot)].push(tool);
    ctx.events.push({
      type: 'cardAttached',
      instanceId: tool.instanceId,
      targetInstanceId: toRoot.instanceId,
      playerId: toSide.playerId,
    });
  };
  give(player, myTool, opponent, theirs);
  give(opponent, theirTool, player, mine);
  return null;
}

// Ultra Forest Kartenvoy: for the rest of the turn the player's Ultra Beast
// attacks ignore effects on the opponent's Active Pokémon.
function ignoreDefenderEffectsTurn(ctx) {
  const { player, step } = ctx;
  player.flags.ignoreDefenderEffectsTurn = { ultraBeast: Boolean(step.ultraBeast) };
  return null;
}

// Recall (Gym Heroes 116): for the rest of the turn the player's Active may use attacks from
// its previous Evolutions (design 049). Cleared at the end of the turn in reduce.mjs.
function evolutionAttacksTurn(ctx) {
  ctx.player.flags.evolutionAttacksTurn = true;
  return null;
}

export const WILL_HEADS = -3;
export const WILL_TAILS = -4;

// Will: choose heads or tails for the first coin flip this turn.
function chooseFirstCoin(ctx) {
  const { player } = ctx;
  if (ctx.selection) {
    player.flags.willFirstCoin = ctx.selection[0] === WILL_TAILS ? 'tails' : 'heads';
    return null;
  }
  return ctx.ask({
    prompt: `${sourceName(ctx, 'Trainer')}: Choose heads or tails for the first coin flip this turn`,
    options: [
      { instanceId: WILL_HEADS, name: 'Heads' },
      { instanceId: WILL_TAILS, name: 'Tails' },
    ],
    min: 1,
    max: 1,
  });
}

// Lt. Surge's Strategy: this turn's Supporter limit becomes `count` (ruling 1071). Player
// flags are rebuilt each turn, so the raise ends with the turn.
function supporterLimitTurn(ctx) {
  const { player, step } = ctx;
  player.flags.supporterLimitThisTurn = Math.max(player.flags.supporterLimitThisTurn || 1, step.count || 1);
  return null;
}

// Cyrus Prism Star: the opponent keeps 2 Benched Pokémon; the others and all
// cards attached to them shuffle into their deck.
function opponentShuffleBenchToDeck(ctx) {
  const { opponent } = ctx;
  if (!opponent) return skip(ctx, 'no_opponent');
  const bench = benchRootsOf(opponent);
  const shuffleRest = (keepIds) => {
    const rest = bench.filter((root) => !keepIds.includes(root.instanceId));
    if (rest.length === 0) return null;
    let moved = 0;
    for (const root of rest) {
      const cards = [root, ...attachedCards(opponent, root.instanceId)];
      for (const card of cards) {
        removeFromZones(opponent, card);
        card.attachedTo = null;
        opponent.zones.deck.push(card);
        moved++;
      }
    }
    shuffleDeck(opponent, ctx);
    ctx.events.push({
      type: 'cardsMovedToDeck',
      count: moved,
      playerId: opponent.playerId,
      from: 'bench',
    });
    return null;
  };
  // At 2 or fewer Benched Pokémon the whole board is kept (printed "chooses 2").
  if (bench.length <= 2) return null;
  if (ctx.selection) return shuffleRest(ctx.selection.map(Number));
  return ctx.ask({
    player: opponent.playerId,
    prompt: `${sourceName(ctx, 'Trainer')}: Choose 2 Benched Pokémon to keep; the rest shuffle into your deck`,
    options: bench,
    min: 2,
    max: 2,
  });
}

// Trash Exchange: shuffle the discard pile in, then mill that many.
function shuffleDiscardThenMill(ctx) {
  const { player } = ctx;
  const discard = player.zones.discard || [];
  const count = discard.length;
  if (count === 0) return skip(ctx, 'empty_discard');
  player.zones.deck.push(...discard.splice(0));
  shuffleDeck(player, ctx);
  const milled = player.zones.deck.splice(0, count);
  for (const card of milled) discardCardToPlayerZone(player, card);
  ctx.events.push({
    type: 'cardsDiscarded',
    playerId: player.playerId,
    cards: namedCards(milled),
  });
  return null;
}

// Wicke: each player shuffles their hand into their deck and draws that many.
function eachPlayerShuffleHandDraw(ctx) {
  for (const side of [ctx.player, ctx.opponent].filter((p) => p && !playerShieldBlocks(ctx, p))) {
    const count = side.zones.hand.length;
    side.zones.deck.push(...side.zones.hand.splice(0));
    shuffleDeck(side, ctx);
    drawCards(side, count, ctx.events);
  }
  return null;
}

// Super Energy Removal 2: discard all Energy from one side's Active Pokémon.
function discardAllEnergyFromActive(ctx) {
  const { player, opponent, step } = ctx;
  const side = step.side === 'opponent' ? opponent : player;
  if (!side) return skip(ctx, 'no_opponent');
  const active = activeOf(side);
  if (!active) return skip(ctx, 'no_active');
  if (effectShieldBlocks(ctx, side, active)) return skip(ctx, 'effect_shield');
  const energies = attachedCards(side, active.instanceId).filter(isEnergy);
  if (energies.length === 0) return skip(ctx, 'no_energy');
  for (const energy of energies) {
    removeFromZones(side, energy);
    energy.attachedTo = null;
    discardCardToPlayerZone(side, energy);
  }
  ctx.events.push({
    type: 'cardsDiscarded',
    playerId: side.playerId,
    cards: namedCards(energies),
  });
  return null;
}

// Tropical Tidal Wave: discard all Trainer cards (Tools) and the Stadium a side has in play.
function discardAllTrainerInPlay(ctx) {
  const { player, opponent, step } = ctx;
  const side = step.side === 'opponent' ? opponent : player;
  if (!side) return skip(ctx, 'no_opponent');
  const tools = targetableRoots(ctx, side)
    .flatMap((root) => attachedCards(side, root.instanceId))
    .filter(isToolCard);
  for (const tool of tools) {
    removeFromZones(side, tool);
    tool.attachedTo = null;
    discardCardToPlayerZone(side, tool);
  }
  let discardedStadium = false;
  if (ctx.draft.stadium && stadiumControllerOf(ctx.draft.stadium) === side.playerId) {
    discardCurrentStadium(ctx.draft, ctx.events, side.playerId);
    discardedStadium = true;
  }
  if (tools.length > 0) {
    ctx.events.push({
      type: 'cardsDiscarded',
      playerId: side.playerId,
      cards: namedCards(tools),
    });
  }
  if (tools.length === 0 && !discardedStadium) return skip(ctx, 'nothing_to_discard');
  return null;
}

// Professor Cozmo's Discovery: draw N cards from the bottom of the deck.
function drawBottom(ctx) {
  const { player, step } = ctx;
  if (isDrawLocked(player)) return skip(ctx, 'draw_locked');
  const deck = player.zones.deck || [];
  const count = Math.min(step.count || 1, deck.length);
  if (count === 0) return skip(ctx, 'empty_deck');
  const drawn = deck.splice(deck.length - count, count);
  player.zones.hand.push(...drawn);
  ctx.events.push({
    type: 'cardsDrawn',
    count: drawn.length,
    playerId: player.playerId,
    cards: drawn.map((c) => ({ instanceId: c.instanceId })),
  });
  return null;
}

// "Choose 1:" / "Choose 1 or both:" (Kieran, Klara, Judge Whistle, …): the player picks the
// mode(s); each chosen mode's steps then run in printed order, after this step. Options reuse the
// label-option shape the attack prompts use (instanceId = 1-based mode number). A mode that cannot
// do anything now (a Switch with an empty Bench, a gust with no Benched target) is not offered; a
// single remaining mode runs without a prompt.
function chooseMode(ctx) {
  const { step } = ctx;
  const modes = Array.isArray(step.modes) ? step.modes : [];
  if (modes.length === 0) return skip(ctx, 'no_modes');
  const offered = modes
    .map((mode, i) => ({ mode, n: i + 1 }))
    .filter(({ mode }) => mode.steps.every((s) => switchHasTarget(ctx, s) && toolHasTarget(ctx, s)));
  if (offered.length === 0) return skip(ctx, 'no_legal_mode');
  if (ctx.selection) {
    const legal = new Set(offered.map(({ n }) => n));
    const picked = [...new Set(ctx.selection.map(Number))]
      .filter((n) => legal.has(n))
      .sort((a, b) => a - b)
      .slice(0, step.max || 1);
    if (picked.length === 0) return skip(ctx, 'no_mode_chosen');
    ctx.insertSteps(picked.flatMap((n) => modes[n - 1].steps));
    return null;
  }
  if (offered.length === 1) {
    ctx.insertSteps(offered[0].mode.steps);
    return null;
  }
  return ctx.ask({
    prompt: `${sourceName(ctx, 'Trainer')}: Choose ${step.max > 1 ? '1 or both' : '1'}`,
    options: offered.map(({ mode, n }) => ({ instanceId: n, name: mode.label, type: 'option' })),
    min: 1,
    max: Math.min(step.max || 1, offered.length),
  });
}

// ── I190: multi-copy plays, copied Supporters, each-player mill and bench cut ──────────────

const cardNameKey = (card) => String(card?.name || '').toLowerCase().replace(/[’‘]/g, "'").trim();

/** The other copies of the played card still in hand. */
function otherCopiesInHand(ctx) {
  const name = cardNameKey(ctx.sourceCard);
  return (ctx.player.zones.hand || []).filter(
    (c) => c !== ctx.sourceCard && c.instanceId !== ctx.sourceCard?.instanceId && cardNameKey(c) === name
  );
}

function discardPlayedCopies(ctx, copies) {
  for (const card of copies) {
    removeFromZones(ctx.player, card);
    discardCardToPlayerZone(ctx.player, card);
  }
  ctx.events.push({
    type: 'cardsDiscarded',
    playerId: ctx.player.playerId,
    playedWith: ctx.sourceCard?.instanceId,
    cards: namedCards(copies),
  });
}

// Cross Switcher: "You must play 2 Cross Switcher cards at once." The play gate
// (copiesInHand>=2) checked the hand; the partner copy is discarded with this one.
function playCopies(ctx) {
  const needed = ctx.step.count || 1;
  const copies = otherCopiesInHand(ctx).slice(0, needed);
  if (copies.length < needed) return skip(ctx, 'not_enough_copies');
  discardPlayedCopies(ctx, copies);
  return null;
}

// Missing Clover: "You may play 4 Missing Clover cards at once. If you played 1 card, …
// If you played 4 cards, …". Option 1 plays this card alone, option 2 all N at once.
function playCopiesChoice(ctx) {
  const { step } = ctx;
  const count = step.count || 2;
  const copies = otherCopiesInHand(ctx);
  const playAll = () => {
    discardPlayedCopies(ctx, copies.slice(0, count - 1));
    ctx.insertSteps(step.multi || []);
    return null;
  };
  if (copies.length < count - 1) {
    ctx.insertSteps(step.single || []);
    return null;
  }
  if (ctx.selection) {
    if (ctx.selection.map(Number).includes(2)) return playAll();
    ctx.insertSteps(step.single || []);
    return null;
  }
  const name = ctx.sourceCard?.name || 'this card';
  return ctx.ask({
    prompt: `${sourceName(ctx, 'Trainer')}: Play 1 card, or ${count} at once?`,
    options: [
      { instanceId: 1, name: `Play 1 ${name}`, type: 'option' },
      { instanceId: 2, name: `Play ${count} ${name} cards at once`, type: 'option' },
    ],
    min: 1,
    max: 1,
  });
}

// Sabrina's Suggestion: the opponent reveals their hand; the player may pick a Supporter there
// and this card resolves that Supporter's effect. Another Sabrina's Suggestion is not offered.
function useOpponentSupporter(ctx) {
  const { opponent } = ctx;
  if (!opponent) return skip(ctx, 'no_opponent');
  // Milotic Dew Guard: the reveal is an effect done to that player's hand.
  if (playerShieldBlocks(ctx, opponent)) return skip(ctx, 'effect_shield');
  const own = cardNameKey(ctx.sourceCard);
  const supporters = (opponent.zones.hand || []).filter(
    (c) => isSupporterTrainer(c) && cardNameKey(c) !== own
  );
  if (ctx.selection) {
    const [chosen] = pickById(supporters, ctx.selection);
    if (!chosen) return skip(ctx, 'declined');
    const text = chosen.text || chosen.effect || chosen.cardText || '';
    const parsed = parseTrainerEffect(text);
    if (!parsed.recognizable || parsed.steps.length === 0) return skip(ctx, 'unrecognized_supporter');
    ctx.events.push({
      type: 'supporterEffectUsed',
      playerId: ctx.player.playerId,
      instanceId: chosen.instanceId,
      name: chosen.name,
    });
    // The copied card's text, not this one's, decides what its searches reveal, and its closing
    // "Your turn ends." still ends the turn once the copied effect has resolved.
    ctx.setEffectText?.(text);
    const endsTurn = trainerEndsTurn({ text }) ? [{ type: 'turnEnds' }] : [];
    ctx.insertSteps([...parsed.steps, ...endsTurn]);
    return null;
  }
  revealOpponentHand(ctx);
  if (supporters.length === 0) return skip(ctx, 'no_supporter_in_hand');
  return ctx.ask({
    prompt: `${sourceName(ctx, 'Supporter')}: You may choose a Supporter from your opponent's hand and use its effect`,
    options: supporters,
    min: 0,
    max: 1,
  });
}

// Missing Clover: "take a Prize card". The Prizes are face down, so the player gets a random one
// rather than a pick from a list that would name them.
function takeFaceDownPrize(ctx) {
  const { player, step } = ctx;
  const prizes = player.zones.prizes || [];
  const count = Math.min(step.count || 1, prizes.length);
  if (count === 0) return skip(ctx, 'no_prizes');
  const taken = [];
  for (let i = 0; i < count; i++) {
    const index = Math.floor((ctx.activeRng ? ctx.activeRng.next() : 0) * prizes.length);
    const [card] = prizes.splice(Math.min(index, prizes.length - 1), 1);
    delete card.revealed;
    player.zones.hand.push(card);
    taken.push(card);
  }
  ctx.events.push({ type: 'prizeTaken', playerId: player.playerId, count: taken.length });
  return null;
}

// Bellelba & Brycen-Man: "Discard 3 cards from the top of each player's deck."
function millEachPlayer(ctx) {
  for (const side of [ctx.player, ctx.opponent].filter((p) => p && !playerShieldBlocks(ctx, p))) {
    const milled = side.zones.deck.splice(0, ctx.step.count || 1);
    for (const card of milled) discardCardToPlayerZone(side, card);
    ctx.events.push({
      type: 'cardsDiscarded',
      playerId: side.playerId,
      cards: namedCards(milled),
    });
  }
  return null;
}

// Bellelba & Brycen-Man: "each player discards their Benched Pokémon until they have 3 Benched
// Pokémon. Your opponent discards first." Each player picks their own.
function eachPlayerDiscardBenchUntil(ctx) {
  const { player, opponent, step } = ctx;
  const keep = step.count ?? 3;
  const order = [opponent, player].filter(Boolean);
  if (!step.opponentFirst) order.reverse();
  let turn = ctx.memo?.turn ?? 0;
  if (ctx.selection) {
    const owner = order[turn];
    const bench = benchRootsOf(owner);
    for (const root of pickById(bench, ctx.selection).slice(0, Math.max(0, bench.length - keep))) {
      discardInPlayPokemon(owner, root, ctx.events);
    }
    turn += 1;
  }
  for (; turn < order.length; turn++) {
    const owner = order[turn];
    const bench = benchRootsOf(owner);
    const excess = bench.length - keep;
    if (excess <= 0) continue;
    return ctx.ask({
      player: owner.playerId,
      prompt: `${sourceName(ctx, 'Supporter')}: Discard ${excess} Benched Pokémon until you have ${keep}`,
      options: bench,
      min: excess,
      max: excess,
      memo: { turn },
    });
  }
  return null;
}

// "When you play this card, you may discard N other cards from your hand. If you do, …" (Guzma &
// Hala, Red & Blue): the player picks exactly N cards to pay, or declines (any other count). A paid
// cost tags its `cardsDiscarded` event `handCost`, which opens the later `requiresHandCost` steps.
function optionalDiscardCost(ctx) {
  const { player, step } = ctx;
  const count = step.count || 1;
  const hand = player.zones.hand.filter((c) => c.instanceId !== ctx.sourceCard?.instanceId);
  if (ctx.selection) {
    const picked = pickById(hand, ctx.selection);
    if (picked.length !== count) return skip(ctx, 'cost_declined');
    for (const card of picked) removeFromZones(player, card);
    for (const card of picked) discardCardToPlayerZone(player, card);
    ctx.events.push({
      type: 'cardsDiscarded',
      playerId: player.playerId,
      handCost: true,
      cards: namedCards(picked),
    });
    return null;
  }
  if (hand.length < count) return skip(ctx, 'not_enough_cards_to_discard');
  return ctx.ask({
    prompt: `${sourceName(ctx, 'Trainer')}: You may discard ${count} other cards from your hand for the bonus (choose ${count}, or none to skip)`,
    options: hand,
    min: 0,
    max: count,
    memo: {},
  });
}

// ── WotC Trainers (I225/I226) ───────────────────────────────────────────

// A Trainer card in a hand or discard pile, however its kind is recorded.
function isTrainerCard(card) {
  return isTrainer(card) || Boolean(card?.trainerType) || /trainer/i.test(String(card?.category || '')) || isStadiumCard(card) || isToolCard(card);
}

const topNameIncludes = (player, root, tag) =>
  String(topCardOf(player, root)?.name || '').toLowerCase().includes(String(tag || '').toLowerCase());

const flipFace = (ctx) => ((ctx.activeRng ? ctx.activeRng.next() : 0.5) < 0.5 ? 'heads' : 'tails');

const turnNumberOf = (ctx) => Number(ctx.draft?.turn?.number) || 1;

function namedCards(cards) {
  return cards.map((c) => ({ instanceId: c.instanceId, name: c.name }));
}

// Lass base1-75: both hands are shown to both players, then each player's Trainer cards go into
// their deck. The reveal is public, so the events name the cards.
function eachPlayerShuffleHandTrainers(ctx) {
  const sides = [ctx.player, ctx.opponent].filter((side) => side && !playerShieldBlocks(ctx, side));
  for (const side of sides) {
    ctx.events.push({ type: 'cardsRevealed', playerId: side.playerId, cards: namedCards(side.zones.hand || []) });
  }
  for (const side of sides) {
    const trainers = (side.zones.hand || []).filter(isTrainerCard);
    if (trainers.length === 0) continue;
    for (const card of trainers) {
      removeFromZones(side, card);
      side.zones.deck.push(card);
    }
    ctx.events.push({ type: 'cardsShuffledIntoDeck', count: trainers.length, playerId: side.playerId, cards: namedCards(trainers), from: 'hand' });
    shuffleDeck(side, ctx);
  }
  return null;
}

// Pokémon Communication / Pokémon Trader: a revealed card from the hand goes into the deck (the
// search that follows shuffles it). A `cost` step: with no such card the effect stops.
function handCardToDeck(ctx) {
  const { player, step } = ctx;
  const what = step.what || 'card';
  const matches = (player.zones.hand || []).filter((c) => matchesSearch(c, what));
  if (ctx.selection) {
    const [card] = pickById(matches, ctx.selection);
    if (!card) return skip(ctx, 'nothing_selected');
    ctx.events.push({ type: 'cardsRevealed', playerId: player.playerId, cards: namedCards([card]) });
    removeFromZones(player, card);
    player.zones.deck.push(card);
    ctx.events.push({ type: 'cardsMovedToDeck', count: 1, playerId: player.playerId, from: 'hand' });
    return null;
  }
  if (matches.length === 0) return skip(ctx, 'no_matching_hand_card');
  return ctx.ask({
    prompt: `${sourceName(ctx, 'Trainer')}: Choose a ${what} from your hand to reveal and put into your deck`,
    options: matches,
    min: 1,
    max: 1,
  });
}

// Arcade Game neo1-83: shuffle, reveal the top N; the cards sharing a name (at least 2) go to the
// hand, the rest are shuffled back in.
function revealTopSameName(ctx) {
  const { player, step } = ctx;
  shuffleDeck(player, ctx);
  const top = player.zones.deck.slice(0, step.count || 3);
  if (top.length === 0) return skip(ctx, 'empty_deck');
  ctx.events.push({ type: 'cardsRevealed', playerId: player.playerId, cards: namedCards(top) });
  const byName = new Map();
  for (const card of top) {
    const key = cardNameKey(card);
    byName.set(key, [...(byName.get(key) || []), card]);
  }
  const matched = [...byName.values()].find((group) => group.length >= 2) || [];
  for (const card of matched) {
    removeFromZones(player, card);
    player.zones.hand.push(card);
    ctx.events.push({ type: 'cardMoved', instanceId: card.instanceId, from: 'deck', to: 'hand', playerId: player.playerId });
  }
  shuffleDeck(player, ctx);
  return null;
}

// Digger base5-75: the players flip in turn, starting with the player; the first to flip tails
// does the damage to their own Active Pokémon. The reducer sweeps a Knock Out (damageCountersPlaced).
function alternatingFlipDamage(ctx) {
  const sides = [ctx.player, ctx.opponent].filter(Boolean);
  for (let flip = 0; flip < MAX_ALTERNATING_FLIPS; flip++) {
    const side = sides[flip % sides.length];
    const face = flipFace(ctx);
    ctx.events.push({ type: 'coinFlipped', playerId: side.playerId, face });
    if (face === 'heads') continue;
    const active = activeOf(side);
    if (!active) return skip(ctx, 'no_active');
    active.damage = (active.damage || 0) + (ctx.step.amount || 10);
    ctx.events.push({ type: 'damageUpdated', instanceId: active.instanceId, damage: active.damage, dealt: ctx.step.amount || 10 });
    markCountersPlaced(ctx, active, side.playerId, null);
    return null;
  }
  return null;
}
const MAX_ALTERNATING_FLIPS = 100;

// Impostor Professor Oak's Invention neo4-94: the player looks at the opponent's Prizes (the
// options reach only the chooser) and may have them shuffled in and replaced from the deck top.
// Any pick means yes; none means the Prizes stay.
function opponentPrizesReshuffle(ctx) {
  const { player, opponent } = ctx;
  if (!opponent) return skip(ctx, 'no_opponent');
  const prizes = opponent.zones.prizes || [];
  if (ctx.selection) {
    if (ctx.selection.length === 0) return null;
    const count = prizes.length;
    for (const card of prizes) delete card.revealed;
    opponent.zones.deck.push(...prizes.splice(0));
    shuffleDeck(opponent, ctx);
    prizes.push(...opponent.zones.deck.splice(0, count));
    ctx.events.push({ type: 'prizesReset', playerId: opponent.playerId, count: prizes.length });
    return null;
  }
  if (prizes.length === 0) return skip(ctx, 'no_prizes');
  ctx.events.push({ type: 'cardsLookedAt', playerId: player.playerId, owner: opponent.playerId, zone: 'prizes', count: prizes.length });
  return ctx.ask({
    prompt: `${sourceName(ctx, 'Trainer')}: These are your opponent's Prize cards. Select any of them to have your opponent shuffle all of them into their deck and set new Prizes from its top, or none to leave them`,
    options: prizes,
    min: 0,
    max: prizes.length,
  });
}

// Misty's Wish gym2-108: look at 1 Prize, then the opponent decides whether it may be switched
// with a card from the player's hand; a refusal lets the player draw a card.
// Sordward & Shielbert swsh5-135: "Choose a Trainer card from your discard pile. Then, ask your
// opponent if you may put it into your hand. If yes, … If no, draw 3 cards." The pick is public
// (the discard pile is), so the opponent's question names the card. With no opponent seated
// nobody can refuse, so the card goes to the hand.
function discardTrainerBargain(ctx) {
  const { player, opponent, step } = ctx;
  const discard = player.zones.discard || [];
  const memo = ctx.memo || {};
  const chosen = () => discard.find((c) => c.instanceId === memo.cardId);
  const takeToHand = (card, agreed) => {
    removeFromZones(player, card);
    player.zones.hand.push(card);
    ctx.events.push({ type: 'cardMoved', instanceId: card.instanceId, from: 'discard', to: 'hand', playerId: player.playerId });
    ctx.events.push({ type: 'trainerBargainAnswered', playerId: player.playerId, instanceId: card.instanceId, name: card.name, agreed });
    return null;
  };

  if (memo.phase === 'answer') {
    const card = chosen();
    if (!card) return skip(ctx, 'target_not_found');
    if (ctx.selection?.[0] === BARGAIN_YES) return takeToHand(card, true);
    ctx.events.push({ type: 'trainerBargainAnswered', playerId: player.playerId, instanceId: card.instanceId, name: card.name, agreed: false });
    drawCards(player, step.drawCount || 3, ctx.events);
    return null;
  }
  if (memo.phase === 'pick') {
    const [card] = pickById(eligibleBargainTrainers(player), ctx.selection);
    if (!card) return skip(ctx, 'target_not_found');
    if (!opponent) return takeToHand(card, true);
    const drawCount = step.drawCount || 3;
    return ctx.ask({
      player: opponent.playerId,
      prompt: `${sourceName(ctx, 'Trainer')}: May your opponent put ${card.name} from their discard pile into their hand? (No: they draw ${drawCount} card${drawCount === 1 ? '' : 's'})`,
      options: [
        { instanceId: BARGAIN_YES, name: 'Yes — they may put it into their hand' },
        { instanceId: BARGAIN_NO, name: `No — they draw ${drawCount} card${drawCount === 1 ? '' : 's'}` },
      ],
      min: 1,
      max: 1,
      memo: { phase: 'answer', cardId: card.instanceId },
    });
  }
  const options = eligibleBargainTrainers(player);
  if (options.length === 0) return skip(ctx, 'no_trainer_in_discard');
  return ctx.ask({
    prompt: `${sourceName(ctx, 'Trainer')}: Choose a Trainer card from your discard pile`,
    options,
    min: 1,
    max: 1,
    memo: { phase: 'pick' },
  });
}

const eligibleBargainTrainers = (player) =>
  (player.zones.discard || []).filter((c) => isTrainerCard(c) && canLeaveDiscardTo(c, 'hand'));

function prizeWishSwap(ctx) {
  const { player, opponent } = ctx;
  const prizes = player.zones.prizes || [];
  const hand = player.zones.hand || [];
  const memo = ctx.memo || {};
  const prize = () => prizes.find((c) => c.instanceId === memo.prizeId);

  if (memo.phase === 'swap') {
    const card = pickById(hand, ctx.selection)[0];
    const target = prize();
    if (!card || !target) return skip(ctx, 'target_not_found');
    const index = prizes.indexOf(target);
    removeFromZones(player, card);
    delete target.revealed;
    prizes.splice(index, 1, card);
    hand.push(target);
    ctx.events.push({ type: 'prizeSwapped', playerId: player.playerId, count: 1 });
    return null;
  }
  if (memo.phase === 'answer') {
    if (ctx.selection?.[0] !== BARGAIN_YES) {
      ctx.events.push({ type: 'prizeWishDeclined', playerId: player.playerId });
      drawCards(player, 1, ctx.events);
      return null;
    }
    if (hand.length === 0 || !prize()) return null;
    return ctx.ask({
      prompt: `${sourceName(ctx, 'Trainer')}: Choose a card from your hand to switch with that Prize card`,
      options: hand,
      min: 1,
      max: 1,
      memo: { phase: 'swap', prizeId: memo.prizeId },
    });
  }
  if (memo.phase === 'seen') {
    if (!opponent) return null;
    return ctx.ask({
      player: opponent.playerId,
      prompt: `${sourceName(ctx, 'Trainer')}: May your opponent switch the Prize card they looked at with a card from their hand? (No: they draw a card)`,
      options: [
        { instanceId: BARGAIN_YES, name: 'Yes — they may switch the cards' },
        { instanceId: BARGAIN_NO, name: 'No — they draw a card' },
      ],
      min: 1,
      max: 1,
      memo: { phase: 'answer', prizeId: memo.prizeId },
    });
  }
  if (memo.phase === 'pick') {
    const picked = prizes.find((c) => c.instanceId === ctx.selection?.[0]);
    if (!picked) return skip(ctx, 'target_not_found');
    ctx.events.push({ type: 'cardsLookedAt', playerId: player.playerId, zone: 'prizes', count: 1 });
    return ctx.ask({
      prompt: `${sourceName(ctx, 'Trainer')}: This is the Prize card you looked at`,
      options: [picked],
      min: 1,
      max: 1,
      memo: { phase: 'seen', prizeId: picked.instanceId },
    });
  }
  if (prizes.length === 0) return skip(ctx, 'no_prizes');
  // Prizes stay face down: the pick is blind (I141).
  return ctx.ask({
    prompt: `${sourceName(ctx, 'Trainer')}: Choose 1 of your Prize cards to look at`,
    options: prizes.map((c) => ({ ...c, faceDown: true })),
    min: 1,
    max: 1,
    memo: { phase: 'pick' },
  });
}

// "A Trainer card … that isn't put in play (like PlusPower or Mysterious Fossil)": Stadiums,
// Tools, attach-to-a-Pokémon cards and cards played as Pokémon are put in play.
function putIntoPlay(card, parsed) {
  if (isStadiumCard(card) || isToolCard(card)) return true;
  const text = String(card?.text || card?.effect || card?.cardText || '').trim();
  if (/^attach /i.test(text)) return true;
  return (parsed.steps || []).some((s) => s.type === 'fossilItem' || s.type === 'attachTool');
}

// Whether the player could play `card` now, as if it were in their hand (its costs and play
// conditions apply; the hand count includes it).
function playableFromHand(ctx, card) {
  const { player, opponent } = ctx;
  const inPlay = [...(player.zones.active || []), ...(player.zones.bench || [])];
  return !trainerPlayBlockReason({
    card,
    turnNumber: turnNumberOf(ctx),
    myPrizes: (player.zones.prizes || []).length,
    opponentPrizes: (opponent?.zones?.prizes || []).length,
    stadiumName: ctx.draft?.stadium?.name || null,
    handCount: (player.zones.hand || []).length + 1,
    benchCount: benchRootsOf(player).length,
    benchLimit: benchLimitIn(ctx, player),
    opponentBenchCount: benchRootsOf(opponent).length,
    ownAttachedEnergyCount: inPlay.filter((c) => isAttached(c) && isEnergy(c)).length,
    handEnergyCount: (player.zones.hand || []).filter(isEnergy).length,
    handPokemonCount: (player.zones.hand || []).filter(isPokemon).length,
    discardKnockedOutCount: (player.zones.discard || []).filter((c) => isPokemon(c) && c.knockedOut).length,
    evolutionCardsLocked: abilityEvolutionCardLock(sideContextFor(ctx.draft, player.playerId)),
  });
}

// Sabrina's Psychic Control gym2-121: the chosen card's own steps run as this card's effect and
// the card stays in the opponent's discard pile (Sabrina's Suggestion's mechanism). With
// `step.instanceId` only that card is offered (Chaos Gym gym2-102: the card its owner failed to play).
function useOpponentDiscardTrainer(ctx) {
  const { player, opponent, step } = ctx;
  if (!opponent) return skip(ctx, 'no_opponent');
  const usable = (opponent.zones.discard || []).filter((card) => {
    if (step.instanceId != null && card.instanceId !== step.instanceId) return false;
    if (!isTrainerCard(card)) return false;
    const text = card.text || card.effect || card.cardText || '';
    const parsed = parseTrainerEffect(text);
    if (!parsed.recognizable || putIntoPlay(card, parsed)) return false;
    const acts = parsed.steps.some((s) => s.type !== 'passive' && s.type !== 'discardCost') || parseTurnDamageBonus(text);
    return Boolean(acts) && playableFromHand(ctx, card);
  });
  if (ctx.selection) {
    const [chosen] = pickById(usable, ctx.selection);
    if (!chosen) return skip(ctx, 'declined');
    const text = chosen.text || chosen.effect || chosen.cardText || '';
    ctx.events.push({ type: 'trainerEffectUsed', playerId: player.playerId, instanceId: chosen.instanceId, name: chosen.name, from: 'opponentDiscard' });
    const bonus = parseTurnDamageBonus(text);
    if (bonus) {
      if (!player.flags) player.flags = {};
      player.flags.turnDamageBonuses = [...(player.flags.turnDamageBonuses || []), bonus];
    }
    ctx.setEffectText?.(text);
    const endsTurn = trainerEndsTurn({ text }) ? [{ type: 'turnEnds' }] : [];
    ctx.insertSteps([...parseTrainerEffect(text).steps, ...endsTurn]);
    return null;
  }
  if (usable.length === 0) return skip(ctx, 'no_usable_trainer');
  return ctx.ask({
    prompt: step.instanceId != null
      ? `${sourceName(ctx, 'Trainer')}: Your opponent couldn't play this card. You may use it as if it were in your hand`
      : `${sourceName(ctx, 'Trainer')}: You may choose a Trainer card in your opponent's discard pile and use it as if it were in your hand`,
    options: usable,
    min: 0,
    max: 1,
  });
}

// Thought Wave Machine neo4-96: flip until tails; each heads returns an Energy card attached to
// the opponent's Active Pokémon to their hand (all of them when there are fewer).
function flipReturnActiveEnergy(ctx) {
  const { opponent } = ctx;
  if (!opponent) return skip(ctx, 'no_opponent');
  const energies = opponentActiveRemovableEnergy(ctx);
  const returnToHand = (cards) => {
    for (const energy of cards) returnEnergyToHand(opponent, energy, ctx.events);
    return null;
  };
  if (ctx.selection) return returnToHand(pickById(energies, ctx.selection).slice(0, ctx.memo?.heads || 0));
  let heads = 0;
  for (let i = 0; i < MAX_ALTERNATING_FLIPS; i++) {
    const face = flipFace(ctx);
    ctx.events.push({ type: 'coinFlipped', playerId: ctx.player.playerId, face });
    if (face === 'tails') break;
    heads += 1;
  }
  if (heads === 0) return null;
  if (energies.length === 0) return skip(ctx, 'no_opponent_energy');
  if (energies.length <= heads) return returnToHand(energies);
  return ctx.ask({
    prompt: `${sourceName(ctx, 'Trainer')}: Choose ${heads} Energy card${heads > 1 ? 's' : ''} attached to your opponent's Active Pokémon to return to their hand`,
    options: energies,
    min: heads,
    max: heads,
    memo: { heads },
  });
}

// Time Capsule neo1-90: the opponent, then the player, may shuffle exactly `count` Pokémon and
// basic Energy cards from their discard pile into their deck (all or none when fewer).
function eachPlayerShuffleDiscardCards(ctx) {
  const { step } = ctx;
  const count = step.count || 5;
  const order = (step.opponentFirst ? [ctx.opponent, ctx.player] : [ctx.player, ctx.opponent]).filter(
    (side) => side && !playerShieldBlocks(ctx, side)
  );
  const eligible = (side) => (side.zones.discard || []).filter((c) => isPokemon(c) || isBasicEnergy(c));
  const shuffleIn = (side, cards) => {
    for (const card of cards) {
      removeFromZones(side, card);
      side.zones.deck.push(card);
    }
    ctx.events.push({ type: 'cardsShuffledIntoDeck', count: cards.length, playerId: side.playerId, cards: namedCards(cards), from: 'discard' });
    shuffleDeck(side, ctx);
  };
  let turn = ctx.memo?.turn ?? 0;
  if (ctx.memo?.phase === 'pick') {
    shuffleIn(order[turn], pickById(eligible(order[turn]), ctx.selection).slice(0, count));
    turn += 1;
  } else if (ctx.memo?.phase === 'ask') {
    const side = order[turn];
    const cards = eligible(side);
    if (ctx.selection?.[0] === BARGAIN_YES && cards.length > count) {
      return ctx.ask({
        player: side.playerId,
        prompt: `${sourceName(ctx, 'Trainer')}: Choose ${count} Pokémon and/or basic Energy cards from your discard pile to shuffle into your deck`,
        options: cards,
        min: count,
        max: count,
        memo: { turn, phase: 'pick' },
      });
    }
    if (ctx.selection?.[0] === BARGAIN_YES) shuffleIn(side, cards);
    turn += 1;
  }
  for (; turn < order.length; turn++) {
    const side = order[turn];
    const cards = eligible(side);
    if (cards.length === 0) continue;
    const amount = cards.length > count ? count : `all ${cards.length}`;
    return ctx.ask({
      player: side.playerId,
      prompt: `${sourceName(ctx, 'Trainer')}: Shuffle ${amount} Pokémon and/or basic Energy cards from your discard pile into your deck?`,
      options: [
        { instanceId: BARGAIN_YES, name: 'Yes — shuffle them in' },
        { instanceId: BARGAIN_NO, name: 'No' },
      ],
      min: 1,
      max: 1,
      memo: { turn, phase: 'ask' },
    });
  }
  return null;
}

// Time Capsule: "you can't play any more Trainer cards this turn" — a self play lock that the
// reducer's playLockReason enforces like an attack's.
function noMoreTrainersThisTurn(ctx) {
  const { player } = ctx;
  const turn = turnNumberOf(ctx);
  const live = (player.playLocks || []).filter((lock) => (lock.untilTurn || 0) >= turn);
  player.playLocks = [...live, { untilTurn: turn, kinds: ['trainer'], source: sourceName(ctx, 'Trainer') }];
  ctx.events.push({ type: 'playLockSet', playerId: player.playerId, kinds: ['trainer'], untilTurn: turn });
  return null;
}

// Sabrina gym2-20: all Energy cards move from 1 named Pokémon to another named one.
function moveAllEnergy(ctx) {
  const { player, step } = ctx;
  const named = rootsOf(player).filter((root) => topNameIncludes(player, root, step.nameTag));
  const energyOn = (root) => attachedCards(player, root.instanceId).filter(isEnergy);
  const moveAll = (source, target) => {
    for (const energy of energyOn(source)) attachTo(player, energy, target, ctx.events);
    return null;
  };
  if (ctx.memo?.phase === 'target') {
    const source = named.find((root) => root.instanceId === ctx.memo.fromId);
    const target = named.find((root) => root.instanceId === ctx.selection?.[0] && root !== source);
    if (!source || !target) return skip(ctx, 'target_not_found');
    return moveAll(source, target);
  }
  const askTarget = (source) => {
    const targets = named.filter((root) => root !== source);
    if (targets.length === 1) return moveAll(source, targets[0]);
    return ctx.ask({
      prompt: `${sourceName(ctx, 'Trainer')}: Choose a Pokémon with ${step.nameTag} in its name to move the Energy to`,
      options: targets,
      min: 1,
      max: 1,
      memo: { phase: 'target', fromId: source.instanceId },
    });
  };
  const sources = named.filter((root) => energyOn(root).length > 0);
  if (ctx.selection) {
    const source = sources.find((root) => root.instanceId === ctx.selection[0]);
    return source ? askTarget(source) : skip(ctx, 'target_not_found');
  }
  if (sources.length === 0 || named.length < 2) return skip(ctx, 'no_energy_to_move');
  if (sources.length === 1) return askTarget(sources[0]);
  return ctx.ask({
    prompt: `${sourceName(ctx, 'Trainer')}: Choose a Pokémon with ${step.nameTag} in its name to take all Energy cards from`,
    options: sources,
    min: 1,
    max: 1,
  });
}

// Goop Gas Attack base5-78: every player's Pokémon Powers stop until the end of the opponent's
// next turn. The `ability:power` play lock stops activation; `powersOff` makes isAbilitySuppressed
// silence passive Powers too (ability-combat sideContextFor).
function powersOff(ctx) {
  const untilTurn = turnNumberOf(ctx) + 1;
  for (const side of [ctx.player, ctx.opponent].filter(Boolean)) {
    const live = (side.playLocks || []).filter((lock) => (lock.untilTurn || 0) >= turnNumberOf(ctx));
    side.playLocks = [...live, { untilTurn, kinds: ['ability:power'], powersOff: true, source: sourceName(ctx, 'Trainer') }];
  }
  ctx.events.push({ type: 'powersOff', playerId: ctx.player.playerId, untilTurn });
  return null;
}

// Transparent Walls gym2-125: the reducer's damageBenchedPokemon reads the window.
function benchAttackShield(ctx) {
  const untilTurn = turnNumberOf(ctx) + 1;
  ctx.player.benchAttackShieldUntilTurn = Math.max(ctx.player.benchAttackShieldUntilTurn || 0, untilTurn);
  ctx.events.push({ type: 'benchAttackShield', playerId: ctx.player.playerId, untilTurn });
  return null;
}

// Fantina / Jasmine's Gaze / Iron Defender: the window the reducer reads for every Pokémon of the
// player's, the Bench and the ones that come into play meanwhile (reduce/shared.mjs
// teamDamageReductionMarkers, attack-damage.mjs damageBenchedPokemon).
function teamDamageReduction(ctx) {
  const { player, step } = ctx;
  const turn = turnNumberOf(ctx);
  const live = (player.teamDamageReductions || []).filter((r) => r.untilTurn >= turn);
  player.teamDamageReductions = [
    ...live,
    {
      amount: step.amount,
      untilTurn: turn + 1,
      pokemonType: step.pokemonType || null,
      attackerKind: step.attackerKind || null,
      source: sourceName(ctx, 'Trainer'),
    },
  ];
  ctx.events.push({ type: 'teamDamageReduction', playerId: player.playerId, amount: step.amount, untilTurn: turn + 1 });
  return null;
}

// Acerola's Mischief: "Choose 1 of your Pokémon in play. During your opponent's next turn, prevent all
// damage from and effects of attacks done to that Pokémon by your opponent's Pokémon <kind>." The shield is
// two attack markers on the chosen Pokémon (read on the Active and the Bench alike) that survive a retreat.
function shieldOwnPokemon(ctx) {
  const { player, step } = ctx;
  const shield = (root) => {
    const turn = turnNumberOf(ctx);
    const window = { fromTurn: markerFromTurn('opponentNextTurn', turn), untilTurn: markerUntilTurn('opponentNextTurn', turn), persistent: true };
    addAttackMarker(root, { kind: 'incomingPrevent', filter: step.attackerFilter, ...window });
    addAttackMarker(root, { kind: 'effectPrevent', filter: step.attackerFilter, ...window });
    ctx.events.push({ type: 'attackShieldSet', playerId: player.playerId, instanceId: root.instanceId, source: sourceName(ctx, 'Trainer') });
    return null;
  };
  const roots = rootsOf(player);
  if (ctx.selection) {
    const root = roots.find((c) => c.instanceId === ctx.selection[0]);
    return root ? shield(root) : skip(ctx, 'target_not_found');
  }
  if (roots.length === 0) return skip(ctx, 'no_pokemon');
  if (roots.length === 1) return shield(roots[0]);
  return ctx.ask({
    prompt: `${sourceName(ctx, 'Trainer')}: Choose 1 of your Pokémon in play`,
    options: roots,
    min: 1,
    max: 1,
  });
}

// Roxie's Performance: "During your opponent's next turn, their Poisoned Pokémon can't retreat. (This
// includes newly Poisoned Pokémon.)" The window sits on the opponent, so a Pokémon Poisoned after
// the card was played is locked too; reduce/legality.mjs reads it at retreat time.
function poisonedCannotRetreat(ctx) {
  const { opponent } = ctx;
  if (!opponent) return skip(ctx, 'no_opponent');
  const untilTurn = turnNumberOf(ctx) + 1;
  opponent.poisonedRetreatLockUntilTurn = Math.max(opponent.poisonedRetreatLockUntilTurn || 0, untilTurn);
  ctx.events.push({ type: 'poisonedRetreatLock', playerId: opponent.playerId, untilTurn });
  return null;
}

// Briar: "During this turn, if your opponent's Active Pokémon is Knocked Out by damage from an attack
// used by your Tera Pokémon, take 1 more Prize card." reduce/knockout.mjs reads the flag (cleared
// when the turn passes).
function turnKoPrizeBonus(ctx) {
  const { player } = ctx;
  if (!player.flags) player.flags = {};
  player.flags.briarActive = true;
  ctx.events.push({ type: 'koPrizeBonusSet', playerId: player.playerId });
  return null;
}

// Team Galactic Grunts: "For the rest of this turn, any Pokémon that are Knocked Out are moved to the
// Lost Zone along with all cards attached to them." reduce/knockout.mjs reads the flag on either
// player (it covers both sides' Pokémon); reduce/turn.mjs clears it when the turn passes.
function turnKoLostZone(ctx) {
  const { player } = ctx;
  if (!player.flags) player.flags = {};
  player.flags.koLostZoneTurn = true;
  ctx.events.push({ type: 'koLostZoneSet', playerId: player.playerId });
  return null;
}

// Koga gym2-19: the reducer applies the condition after this turn's attack damages the Defending
// Pokémon (flags are cleared when the turn passes).
function turnAttackRider(ctx) {
  const { player, step } = ctx;
  if (!player.flags) player.flags = {};
  const rider = { nameTag: step.nameTag, condition: step.condition, source: sourceName(ctx, 'Trainer') };
  player.flags.turnAttackRiders = [...(player.flags.turnAttackRiders || []), rider];
  ctx.events.push({ type: 'turnAttackRider', playerId: player.playerId, condition: step.condition });
  return null;
}

// Giovanni gym2-18: the chosen Pokémon (its stack root, so the evolved card keeps it) may evolve
// this turn regardless of the first-turn, just-played and once-per-turn evolution gates.
function freeEvolve(ctx) {
  const { player, step } = ctx;
  const named = rootsOf(player).filter((root) => topNameIncludes(player, root, step.nameTag));
  const grant = (root) => {
    if (!player.flags) player.flags = {};
    player.flags.freeEvolveRoots = [...new Set([...(player.flags.freeEvolveRoots || []), root.instanceId])];
    ctx.events.push({ type: 'freeEvolveGranted', playerId: player.playerId, instanceId: root.instanceId });
    return null;
  };
  if (ctx.selection) {
    const root = named.find((c) => c.instanceId === ctx.selection[0]);
    return root ? grant(root) : skip(ctx, 'target_not_found');
  }
  if (named.length === 0) return skip(ctx, 'no_named_pokemon');
  if (named.length === 1) return grant(named[0]);
  return ctx.ask({
    prompt: `${sourceName(ctx, 'Trainer')}: Choose 1 of your Pokémon with ${step.nameTag} in its name`,
    options: named,
    min: 1,
    max: 1,
  });
}

// Blaine gym2-17: the turn's Energy attachment may become `count` basic Energy cards of
// `energyType` on 1 named Pokémon. The reducer's attachCard gate and apply read the plan; extra
// copies played this turn do nothing.
function energyAttachPlan(ctx) {
  const { player, step } = ctx;
  if (!player.flags) player.flags = {};
  if (player.flags.energyAttachPlan) return skip(ctx, 'already_planned');
  player.flags.energyAttachPlan = { count: step.count, energyType: step.energyType, nameTag: step.nameTag, hostId: null, attached: 0 };
  ctx.events.push({ type: 'energyAttachPlanSet', playerId: player.playerId, count: step.count });
  return null;
}

// Tickling Machine gym1-119 (heads): the opponent's hand is set aside face down, off every zone so
// no view shows it, until the end of their next turn (reduce.mjs advanceTurn returns it).
function opponentHandSetAside(ctx) {
  const { opponent } = ctx;
  if (!opponent) return skip(ctx, 'no_opponent');
  if (playerShieldBlocks(ctx, opponent)) return skip(ctx, 'effect_shield');
  const cards = (opponent.zones.hand || []).splice(0);
  if (cards.length === 0) return skip(ctx, 'empty_hand');
  const previous = opponent.setAsideHand?.cards || [];
  opponent.setAsideHand = { cards: [...previous, ...cards], returnTurn: turnNumberOf(ctx) + 1 };
  ctx.events.push({ type: 'handSetAside', playerId: opponent.playerId, count: cards.length });
  return null;
}

export const EXTRA_STEP_HANDLERS = {
  takeExtraPrize,
  moveEnergyToNewActive,
  discardEnergyFromHealed,
  optionalDiscardCost,
  playCopies,
  playCopiesChoice,
  useOpponentSupporter,
  millEachPlayer,
  takeFaceDownPrize,
  eachPlayerDiscardBenchUntil,
  attachTool,
  attachLegacyTrainer,
  attachAttackTool,
  clearStatus,
  healEachActive,
  discardStadium,
  shuffleDiscardIntoDeck,
  energyToHand,
  eachPlayerDraw,
  healPerHeads,
  rearrangeTop,
  shufflePokemonIntoDeck,
  clearAttackEffects,
  revealPrizes,
  reviveFromDiscard,
  moveDamageCounters: moveDamageCountersStep,
  prizeToHand,
  lookAtFaceDownPrize,
  opponentHandToBenchBasic,
  opponentActiveEnergyToDeck,
  discardOwnBenchPokemon,
  lostZoneCost,
  lostZoneHandPerOpponentTop,
  opponentChoosesFromTop,
  lookAtOpponentHand,
  opponentHandShuffleDeck,
  discardAnyThenDraw,
  discardPokemonThenDraw,
  shuffleHandCardsThenDraw,
  revealUntilCard,
  revealTopEnergy,
  toolOrStadiumToLostZone,
  searchEvolve,
  prizeBargain,
  searchAttachEach,
  attachFromHand,
  opponentDraw,
  putHandOnBottom,
  putHandOnTop,
  prizeSwap,
  opponentShuffleHandDraw,
  opponentCountShuffleDraw,
  countShuffleDrawPlus,
  millSelf,
  reshufflePrizes,
  variableDraw,
  lookAtTop: (ctx) => lookAtDeckEnd(ctx, false),
  lookAtTopAbility: (ctx) => lookAtDeckEnd(ctx, false),
  lookAttachEnergyAbility: lookAttachEnergy,
  lookAttachEnergy,
  lookAtBottom: (ctx) => lookAtDeckEnd(ctx, true),
  searchDeckSequence,
  evolveStage2,
  searchStage2Evolve,
  searchStadiumIntoPlay,
  moveEnergy,
  moveEnergyToActive,
  devolve,
  discardTools,
  discardFromOpponent,
  massDiscardAttached,
  discardToolAndSpecialEnergy,
  discardEnergyFromOpponent,
  returnOwnAttachedEnergy,
  discardOwnAttachedEnergy,
  discardOwnAttachedTool,
  damageCounters,
  // Ability "place N damage counters on 1 of your opponent's Pokémon" step
  // (Mortal Shuriken et al.). Reuses the trainer damage-counter target picker,
  // which raises a PendingChoice over the in-play Pokémon (mat picker); the
  // ability step carries `count`/`onOpponent` instead of `target`.
  moveDamageAbility: (ctx) =>
    ctx.step.fromOwn ? moveOwnDamageToOpponent(ctx) : damageCounters({
      ...ctx,
      step: {
        ...ctx.step,
        target: ctx.step.onOpponent ? "opponent's Pokémon" : 'your Pokémon',
        abilityShield: true,
      },
    }),
  // Bench→Active promotion trigger (Cobalion ex Metal Road, Iron Valiant ex
  // Tachyon Bits, …). The parser emits the marker alongside a concrete step for
  // every family except damage, which the marker itself must resolve: place the
  // counters on 1 of the opponent's Pokémon through the same picker
  // moveDamageAbility uses. The other effects run their own step, so the marker
  // stays a no-op for them (reported as skipped, exactly as the unhandled step
  // did before this handler existed).
  onPromotionAbility: (ctx) => {
    if (ctx.step.effect !== 'damage' || !ctx.step.count) {
      ctx.events.push({
        type: 'effectStepSkipped',
        reason: 'unsupported_step',
        step: ctx.step.type,
      });
      return null;
    }
    return damageCounters({
      ...ctx,
      step: {
        ...ctx.step,
        target: "opponent's Pokémon",
        abilityShield: true,
      },
    });
  },
  // Design 034 slice 5 ability executables.
  moveEnergyAbility,
  moveDamageBetweenAbility: moveDamageBetweenOwn,
  recoverStatusAbility,
  selfDamageAbility,
  coinHealOrCountersAbility,
  selfBenchPlacementAbility,
  turnDamageBonusAbility,
  chooseMode,
  turnDamageBonusTrainer,
  gxReuseTurn,
  returnSelfToHandAbility,
  selfLeavesAbility,
  discardBenchMoveEnergyAbility,
  // Design 034 slice 6 one-offs.
  winGameAbility,
  festivalLeadAbility,
  drawVariableAbility,
  discardForDrawAbility,
  deckPlaceAbility,
  discardBenchAbility,
  energySwapAbility,
  stadiumManipAbility,
  transformAbility,
  selfAttachEnergyAbility,
  selfAttachToolAbility,
  moveToolToOpponentAbility: moveToolToOpponent,
  attachToolFromDiscardAbility,
  bottomCardToTopAbility,
  fossilItem,
  searchOrRecover,
  returnPokemonToHand,
  swapWithDiscard,
  revealOpponentDeckBench,
  attachMultipleFromDiscard,
  opponentPrizeHandSwap,
  revealOpponentHandDiscard,
  takeOpponentHandCardAbility,
  opponentHandBottom,
  opponentDiscardUntil,
  eachPlayerDiscardUntil,
  ignoreDefenderEffectsTurn,
  evolutionAttacksTurn,
  chooseFirstCoin,
  supporterLimitTurn,
  opponentShuffleBenchToDeck,
  // I154: parsed Trainer step kinds that had no server executor.
  returnStadiumToHand,
  shuffleDeckOnly,
  eachPlayerRecoverPokemon,
  putHandBottomThenDraw,
  moveEnergyOpponent,
  sendEnergyToDeckBottom,
  sendEnergyToLostZone,
  sendEnergiesToLostZoneFromOneHost,
  opponentHandShuffleItemsDraw,
  flipUntilTailsDraw,
  eachPlayerHandToFive,
  eachPlayerDiscardFromHand,
  opponentDiscardFromHand,
  putHandBasicAsActive,
  opponentDiscardToLostZonePerPokemon,
  putDiscardOnTop,
  searchToTop,
  healAllOwnAndDiscardEnergy,
  healOneDiscardEnergy,
  opponentDiscardToDeckBottom,
  opponentDiscardToHand,
  eachPlayerReturnBench,
  switchHandWithTop,
  millPerHeads,
  toolsToHand,
  discardRandomOpponentHandIfSupporter,
  revealOpponentRandomPerNamed,
  swapActiveTools,
  shuffleDiscardThenMill,
  eachPlayerShuffleHandDraw,
  discardAllEnergyFromActive,
  discardAllTrainerInPlay,
  drawBottom,
  eachPlayerShuffleHandTrainers,
  handCardToDeck,
  revealTopSameName,
  alternatingFlipDamage,
  opponentPrizesReshuffle,
  discardTrainerBargain,
  prizeWishSwap,
  useOpponentDiscardTrainer,
  flipReturnActiveEnergy,
  eachPlayerShuffleDiscardCards,
  noMoreTrainersThisTurn,
  moveAllEnergy,
  powersOff,
  benchAttackShield,
  teamDamageReduction,
  shieldOwnPokemon,
  poisonedCannotRetreat,
  turnKoPrizeBonus,
  turnKoLostZone,
  turnAttackRider,
  freeEvolve,
  energyAttachPlan,
  opponentHandSetAside,
};

