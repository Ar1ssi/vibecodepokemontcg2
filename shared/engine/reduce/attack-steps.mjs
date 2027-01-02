/**
 * @file Attack-time prompts and executor step runs: search choices, discard/mill scaling, spread
 * attaches, optional costs, the attack resume context, planAttackSteps/runAttackSteps. Split out of
 * reduce.mjs (design 073 B, I250); reduce.mjs stays the public entry.
 */

import { findCard, discardCardToPlayerZone } from '../state.mjs';
import { isEnergy, isPokemon } from '../cards.mjs';
import { discardCurrentStadium } from '../effects/trainer.mjs';
import { createPendingChoice, attachToRoot, executeSteps } from '../effects/executor.mjs';
import { resolveAttackEnergyDiscard } from '../effects/special-energy.mjs';
import { parseAttackSteps, resolveCoinGates } from '../rules/attack-steps.mjs';
import { isBasicEnergy } from '../rules/card-classify.mjs';
import { isPokemonToolCard } from '../rules/ability-executors.mjs';
import { isAncientCard, isFutureCard } from '../rules/paradox-tags.mjs';
import { serverEnergyDescriptor } from '../rules/server-energy.mjs';
import { expandEnergyEntries } from '../rules/attack-engine.mjs';
import { clearConditions } from '../rules/special-conditions.mjs';
import { parseNextTurnLock } from '../rules/attack-effects.mjs';
import { matchesKind, matchesSearch } from '../rules/search-match.mjs';
import { benchLimitFor, pokemonBarredFromPlay, isAbilitySuppressed, perfectPreparationClauses } from '../rules/ability-combat.mjs';
import { cardAbilityText } from '../rules/ability-executors.mjs';
import { resolveAbilitySteps } from '../effects/ability.mjs';
import { isExecutableStepType } from '../effects/executor.mjs';
import { inPlayView, setGameEnded, isGameConcluded, shuffleDeckWithRng, abilitySideContext } from './shared.mjs';
import { activeOf, evolvedView, isAttached, isRoot, rootsIn, shownName, topCardOf } from '../pokemon-in-play.mjs';
import { addAttackMarker, markerFromTurn, markerUntilTurn } from '../rules/attack-markers.mjs';
import { attackViewFor } from './attack.mjs';
import { resolveDamageCounterKnockouts } from './knockout.mjs';
import { applyAttackTargets } from './attack-damage.mjs';
import { applyControlledAttack } from './controlled-attack.mjs';

/**
 * Builds the attack deck-search PendingChoice for the first stage (at or after
 * `fromIndex`) that has at least one legal card in the deck. A staged
 * `searchDeckSequence` is walked one stage per choice so each stage keeps its
 * own filter; collapsing the stages into one list previously left `what`
 * undefined and offered the entire deck. Returns null when no stage matches.
 *
 * @param {object} draft
 * @param {{ playerId: string, oppId: string, attackerId?: number, stages: object[], fromIndex?: number }} params
 * @returns {object|null}
 */
export function buildAttackSearchChoice(
  draft,
  { playerId, oppId, attackerId, stages, fromIndex = 0, reveal = false, damageContext = null }
) {
  const player = draft.players[playerId];
  const deck = player?.zones?.deck || [];
  for (let i = fromIndex; i < stages.length; i++) {
    const stage = stages[i] || {};
    const what = stage.what || 'card';
    const dest = stage.destination || 'hand';
    const matches = deck.filter(
      (c) => matchesKind(c, { what, exclude: stage.exclude }) && !(dest === 'bench' && pokemonBarredFromPlay(draft, playerId, c))
    );
    if (matches.length === 0) continue;

    let maxCount = stage.count || 1;
    if (dest === 'bench') {
      const benchCount = (player.zones.bench || []).filter(
        (c) => isRoot(c)
      ).length;
      maxCount = Math.min(maxCount, Math.max(0, benchLimitFor(draft, playerId) - benchCount));
    }
    if (maxCount <= 0) continue;
    // Compendium 2301: "up to" lets an attack take 0, but a search for any card (no kind named)
    // always finds one, so a printed count is taken in full.
    const minPick = what === 'card' && !stage.upTo ? Math.min(maxCount, matches.length) : 0;

    return createPendingChoice({
      player: playerId,
      source: 'attack',
      prompt: `Search your deck for up to ${Math.min(maxCount, matches.length)} ${what}${dest === 'lostZone' ? ' to put in the Lost Zone' : ''}.`,
      // src is required for the client's card picker: apply-view's
      // openChoiceInCardPicker only uses the carousel when every option carries
      // art, otherwise it falls back to the face-down grid modal.
      options: matches.map((c) => ({
        instanceId: c.instanceId,
        name: c.name,
        src: c.src || '',
        type: c.type || '',
      })),
      min: minPick,
      max: Math.min(maxCount, matches.length),
      resumeToken: {
        effectType: 'attack',
        initiatorPlayerId: playerId,
        oppId,
        attackerId,
        searchStages: stages,
        searchStageIndex: i,
        // Design 059: the attack's text reveals what it searches into the hand.
        reveal,
        // Design 075 slice 9: the damage settles after the last stage (choice.mjs).
        ...(damageContext ? { damageContext } : {}),
      },
    });
  }
  return null;
}

/**
 * Pure and total command reducer.
 *
 * @param {object} state GameState
 * @param {object} command Command envelope { type, payload, playerId, clientSeq }
 * @param {object} [rng] Optional seeded PRNG
 * @returns {{
 *   state: object,
 *   events: object[],
 *   pendingChoice: object|null,
 *   error?: string|null,
 *   reason?: string
 * }}
 */
/**
 * Candidate groups for a discard-to-scale attack: one per printed "… or …" group
 * (Dragon Burst: all basic {R} or all basic {L}), else the single clause. Only groups
 * with Energy to discard are returned; `max` is capped at the group's card count.
 *
 * @returns {{ cards: object[], max: number, all: boolean, energyType: string|null }[]}
 */
export function discardScalingGroups(draft, { playerId, attacker, scaling }) {
  const specs = Array.isArray(scaling.groups) ? scaling.groups : [scaling];
  return specs
    .map((spec) => {
      const cards = discardScalingCandidates(draft, {
        playerId,
        attacker,
        scaling: { ...scaling, ...spec },
      });
      return {
        cards,
        max: Math.min(spec.max, cards.length),
        all: Boolean(spec.all),
        energyType: spec.energyType || null,
      };
    })
    .filter((group) => group.cards.length > 0);
}

// Resume-token form of a discard group: ids and a finite cap (tokens must stay serialisable).
export const discardGroupToken = (group) => ({
  ids: group.cards.map((c) => c.instanceId),
  max: group.max,
});

/**
 * Narrows a discard-to-scale selection to ONE printed group ("… or …" forms): the
 * picked group for Dragon Burst's type choice, else the group of the first chosen card,
 * capped at that group's max. Tokens without groups pass the selection through.
 */
export function discardScaleSelection(token, selection) {
  const groups = Array.isArray(token.groups) ? token.groups : null;
  if (!groups) return { selection, allowedIds: token.allowedIds || [] };
  if (token.pickGroup) {
    const group = groups[Number((selection || [])[0]) - 1];
    return { selection: group?.ids || [], allowedIds: group?.ids || [] };
  }
  const chosen = selection || [];
  const firstId = chosen.find((id) => groups.some((g) => g.ids.includes(id)));
  const group = groups.find((g) => g.ids.includes(firstId));
  if (!group) return { selection: [], allowedIds: [] };
  const inGroup = [...new Set(chosen)].filter((id) => group.ids.includes(id));
  return { selection: inGroup.slice(0, group.max), allowedIds: group.ids };
}

/**
 * Energy a discard-to-scale attack may discard (Inferno X, Garland Ray,
 * Gholdengo ex): the attached Energy on the Pokémon the printed text names, or
 * the Energy cards in hand, filtered by printed type ({R}) and "basic".
 *
 * @param {object} draft
 * @param {{ playerId: string, attacker: object|null, scaling: object }} params
 * @returns {object[]} Attached Energy cards, in board order
 */
function discardScalingCandidates(draft, { playerId, attacker, scaling }) {
  const player = draft.players[playerId];
  if (!player || !attacker) return [];
  const stadiumCard = draft.stadium?.card || draft.stadium || null;
  const matchesFilter = (card, hostPokemon) => {
    if (!isEnergy(card)) return false;
    if (
      scaling.name &&
      !String(card.name || '').toLowerCase().includes(scaling.name.toLowerCase())
    ) {
      return false;
    }
    if (scaling.basicOnly && !isBasicEnergy(card)) return false;
    if (!scaling.energyType) return true;
    const provided = serverEnergyDescriptor(card, { stadiumCard, hostPokemon });
    return (
      provided.type === scaling.energyType ||
      provided.dualType === scaling.energyType
    );
  };
  if (scaling.source === 'hand') {
    return (player.zones?.hand || []).filter((c) => matchesFilter(c, null));
  }
  const zoneIds =
    scaling.source === 'self'
      ? ['active']
      : scaling.source === 'bench'
        ? ['bench']
        : ['active', 'bench'];
  const candidates = [];
  for (const zoneId of zoneIds) {
    const zone = player.zones?.[zoneId] || [];
    for (const host of zone.filter((c) => isRoot(c) && isPokemon(c))) {
      if (scaling.source === 'self' && host.instanceId !== attacker.instanceId) {
        continue;
      }
      const hostView = inPlayView(draft, host);
      for (const card of zone) {
        if (card.attachedTo !== host.instanceId) continue;
        if (matchesFilter(card, hostView)) candidates.push(card);
      }
    }
  }
  return candidates;
}

/**
 * Discards the chosen attached Energy for a discard-to-scale attack and returns
 * how many were actually discarded (ids outside `allowedIds` are ignored).
 */
// `destination: 'deck'` (Rocket Splash) shuffles the chosen Energy into the deck instead.
export function discardScalingEnergy(draft, { playerId, selection, allowedIds, destination, activeRng, events }) {
  const player = draft.players[playerId];
  let discarded = 0;
  for (const id of new Set(selection || [])) {
    if (!allowedIds.includes(id)) continue;
    const ref = findCard(draft, id);
    if (!ref || ref.playerId !== playerId) continue;
    const zone = player.zones[ref.zoneId];
    const idx = zone.findIndex((c) => c.instanceId === id);
    if (idx < 0) continue;
    const resolution = destination === 'deck' ? null : resolveAttackEnergyDiscard(draft, zone[idx]);
    if (resolution === 'reattach') {
      discarded++;
      continue;
    }
    const [card] = zone.splice(idx, 1);
    card.attachedTo = null;
    let to = 'deck';
    if (destination === 'deck') player.zones.deck.push(card);
    else if (resolution === 'hand') {
      player.zones.hand.push(card);
      to = 'hand';
    } else to = discardCardToPlayerZone(player, card);
    events.push({
      type: 'cardMoved',
      instanceId: id,
      from: ref.zoneId,
      to,
      playerId,
      reason: destination === 'deck' ? 'attack-energy-shuffle' : 'attack-energy-discard',
    });
    discarded++;
  }
  if (destination === 'deck' && discarded > 0) {
    shuffleDeckWithRng(player, activeRng);
    events.push({ type: 'deckShuffled', playerId });
  }
  return discarded;
}

/**
 * Reveals the top `reveal.count` cards of the attacker's deck, counts the printed kind,
 * discards the counted cards when the attack says so (Destructo-Press), and shuffles the
 * deck. Returns the count (0 for an empty deck).
 */
export function revealDeckTopForAttack(draft, { playerId, reveal, activeRng, events }) {
  const player = draft.players[playerId];
  const revealed = (player?.zones?.deck || []).slice(0, reveal.count);
  if (revealed.length === 0) return 0;
  events.push({
    type: 'cardsRevealed',
    playerId,
    cards: revealed.map((c) => ({ instanceId: c.instanceId, name: c.name })),
  });
  const matched = revealed.filter((c) => millFilterMatches(c, reveal.filter));
  if (reveal.discardMatched && matched.length > 0) {
    for (const card of matched) {
      player.zones.deck.splice(player.zones.deck.indexOf(card), 1);
      discardCardToPlayerZone(player, card);
    }
    events.push({
      type: 'cardsDiscarded',
      playerId,
      cards: matched.map((c) => ({ instanceId: c.instanceId, name: c.name })),
    });
  }
  const matches = matched.length;
  shuffleDeckWithRng(player, activeRng);
  events.push({ type: 'deckShuffled', playerId });
  return matches;
}

/** True when a discarded deck card is the kind a deck-mill attack counts. */
export function millFilterMatches(card, filter) {
  if (!card) return false;
  switch (filter.kind) {
    case 'any':
      return true;
    case 'energy': {
      if (!isEnergy(card)) return false;
      if (filter.basicOnly && !isBasicEnergy(card)) return false;
      if (!filter.energyType) return true;
      const provided = serverEnergyDescriptor(card);
      return (
        provided.type === filter.energyType ||
        provided.dualType === filter.energyType
      );
    }
    case 'pokemon':
      return isPokemon(card);
    case 'supporter':
      return /supporter/i.test(
        `${card.trainerType || ''} ${[].concat(card.subtypes || []).join(' ')}`
      );
    case 'ancient':
      return isAncientCard(card);
    case 'future':
      return isFutureCard(card);
    default:
      return String(card.name || '')
        .toLowerCase()
        .includes(String(filter.name || '').toLowerCase());
  }
}

/**
 * Discards from the top of the deck(s) a deck-mill attack names and returns
 * the instanceIds of the discarded cards that match its counted kind.
 */
export function millDecksForAttack(draft, { playerId, oppId, mill, count, events }) {
  const playerIds = mill.players === 'each' ? [playerId, oppId] : [playerId];
  const matchedIds = [];
  for (const id of playerIds) {
    const player = draft.players[id];
    const deck = player?.zones?.deck;
    if (!Array.isArray(deck)) continue;
    const toMill =
      mill.keep !== null
        ? Math.max(0, deck.length - mill.keep)
        : Math.min(Math.max(0, count), deck.length);
    for (const card of deck.splice(0, toMill)) {
      if (millFilterMatches(card, mill.filter)) matchedIds.push(card.instanceId);
      const to = discardCardToPlayerZone(player, card);
      events.push({
        type: 'cardMoved',
        instanceId: card.instanceId,
        from: 'deck',
        to,
        playerId: id,
        reason: 'attack-mill',
      });
    }
  }
  return matchedIds;
}

/** Moves milled cards still in the discard pile onto `root` (Raikou). */
/**
 * Raises the next "which Benched Pokémon gets an Energy" pick for a spread attach
 * (Aura Jab). Returns false — no choice raised — when nothing is left to attach or
 * no Benched Pokémon exists.
 */
export function raiseSpreadAttachChoice(draft, { playerId, attackName, spread, remaining, token }) {
  const player = draft.players[playerId];
  const hasEnergy = (player?.zones?.discard || []).some((c) => matchesSearch(c, spread.search));
  const benched = (player?.zones?.bench || []).filter((c) => isRoot(c) && isPokemon(c));
  if (remaining <= 0 || !hasEnergy || benched.length === 0) return false;
  draft.pendingChoice = createPendingChoice({
    player: playerId,
    source: 'attack',
    prompt: `${attackName}: choose a Benched Pokémon for a ${spread.search} card (${remaining} left, none to stop)`,
    options: benched,
    min: 0,
    max: 1,
    resumeToken: { ...token, remaining, spread },
  });
  return true;
}

export function attachMilledCards(player, cardIds, root, events) {
  for (const id of cardIds) {
    const card = (player.zones.discard || []).find((c) => c.instanceId === id);
    if (card) attachToRoot(player, card, root, events);
  }
}

/**
 * Energy cards attached to `attacker` that satisfy the printed return-energy
 * type (Mega Greninja ex — Ninja Spinner). A null type matches any Energy.
 */
export function attachedEnergyCardsFor(draft, playerId, attacker, energyType) {
  if (!attacker) return [];
  const player = draft.players[playerId];
  const attached = [
    ...(player?.zones?.active || []),
    ...(player?.zones?.bench || []),
  ].filter((c) => c.attachedTo === attacker.instanceId && isEnergy(c));
  if (!energyType) return attached;
  return attached.filter((c) => matchesSearch(c, `${energyType} Energy`));
}

/**
 * Moves one attached Energy card (of `energyType`, or any when null) from the
 * attacker to its owner's hand. Returns true when a card moved. Used by the
 * optional return-energy-for-damage attack (Mega Greninja ex — Ninja Spinner).
 */
export function moveAttachedEnergyToHand(draft, { playerId, attacker, energyType, events }) {
  const player = draft.players[playerId];
  if (!player?.zones || !attacker) return false;
  for (const zoneKey of ['active', 'bench']) {
    const zone = player.zones[zoneKey];
    if (!Array.isArray(zone)) continue;
    const idx = zone.findIndex(
      (c) =>
        c.attachedTo === attacker.instanceId &&
        isEnergy(c) &&
        (!energyType || matchesSearch(c, `${energyType} Energy`))
    );
    if (idx === -1) continue;
    const [card] = zone.splice(idx, 1);
    card.attachedTo = null;
    player.zones.hand.push(card);
    events.push({
      type: 'cardMoved',
      instanceId: card.instanceId,
      from: zoneKey,
      to: 'hand',
      playerId,
      reason: 'attack-return-energy',
    });
    return true;
  }
  return false;
}

// The Benched Pokémon a "discard … Benched Pokémon" cost may take: an evolved stack is read at its
// top card, and `cost.pokemonType` ("Discard as many {F} Pokémon on your Bench") narrows by type.
function discardableBench(player, cost) {
  const bench = player?.zones?.bench || [];
  const wanted = cost.pokemonType ? String(cost.pokemonType).toLowerCase() : null;
  const named = cost.pokemonName ? String(cost.pokemonName).toLowerCase() : null;
  const isNamed = (root) => String(evolvedView(bench, root).name || '').toLowerCase().includes(named);
  const isType = (root) =>
    (evolvedView(bench, root).types || []).some((type) => {
      const t = String(type).toLowerCase();
      return (t === 'dark' ? 'darkness' : t) === wanted;
    });
  return bench.filter((c) => isRoot(c) && isPokemon(c) && (!wanted || isType(c)) && (!named || isNamed(c)));
}

const YES_NO_OPTIONS = (bonusLabel) => [
  // Numeric sentinels: the choice validator only accepts integer instanceIds.
  { instanceId: 1, name: `Yes — ${bonusLabel}`, type: 'option' },
  { instanceId: 2, name: 'No', type: 'option' },
];

const energyCardOptions = (cards) =>
  cards.map((c) => ({ instanceId: c.instanceId, name: c.name, src: c.src || '', type: c.type || 'Energy' }));

/**
 * The prompt for an optional "You may <cost>. If you do, …" bonus, or null when the cost cannot
 * be paid (the attack then deals its printed damage without asking). A cost with a card choice
 * lists the cards (picking none declines); a cost without one is a yes/no.
 */
export function optionalCostOffer(draft, { playerId, attacker, attack, clause }) {
  const { cost, bonus, perEach } = clause;
  const bonusLabel = perEach ? 'more damage' : `+${bonus} damage`;
  const yesNo = (what) => ({
    prompt: `${attack.name}: ${what} for ${perEach ? 'more' : `${bonus} more`} damage?`,
    options: YES_NO_OPTIONS(bonusLabel),
    min: 1,
    max: 1,
    allowedIds: [],
  });
  const energy = costEnergyCards(draft, { playerId, attacker, cost });
  const typeLabel = cost.energyType ? `${[].concat(cost.energyType).join(' or ')} Energy` : 'Energy';
  switch (cost.kind) {
    case 'discardEnergy':
      if (cost.all) return energy.length > 0 ? yesNo(`discard all ${typeLabel} from this Pokémon`) : null;
      // Counted in Energy, not cards: one Double Colorless pays "discard 2 Energy" (compendium 652).
      if (unitsOf(energy, cost) < cost.count) return null;
      return {
        prompt: clause.mandatory
          ? `${attack.name}: choose ${cost.count} ${typeLabel} to discard.`
          : `${attack.name}: choose ${cost.count} ${typeLabel} to discard for ${bonus} more damage (pick none to decline).`,
        options: energyCardOptions(energy),
        min: clause.mandatory ? 1 : 0,
        max: Math.min(cost.count, energy.length),
        allowedIds: energy.map((c) => c.instanceId),
      };
    case 'lostZoneEnergy':
      if (unitsOf(energy, cost) < cost.count) return null;
      return {
        prompt: `${attack.name}: choose ${cost.count} Energy to move to the Lost Zone for its added effect (pick none to decline).`,
        options: energyCardOptions(energy),
        min: 0,
        max: Math.min(cost.count, energy.length),
        allowedIds: energy.map((c) => c.instanceId),
      };
    case 'returnEnergy':
      if (energy.length === 0) return null;
      if (cost.all) return yesNo(`return all ${typeLabel} to your hand`);
      return {
        prompt: `${attack.name}: choose ${typeLabel} to return to your hand for ${bonus} more damage (pick none to decline).`,
        options: energyCardOptions(energy),
        min: 0,
        max: 1,
        allowedIds: energy.map((c) => c.instanceId),
      };
    case 'discardStadium':
      return draft.stadium ? yesNo('discard the Stadium in play') : null;
    case 'discardTool': {
      const tools = attachedToolCards(draft, playerId, attacker);
      if (tools.length === 0) return null;
      return {
        prompt: clause.mandatory
          ? `${attack.name}: choose a Pokémon Tool to discard from this Pokémon.`
          : `${attack.name}: choose a Pokémon Tool to discard from this Pokémon for ${bonus} more damage (pick none to decline).`,
        options: tools.map((c) => ({ instanceId: c.instanceId, name: c.name, type: 'card' })),
        min: clause.mandatory ? 1 : 0,
        max: 1,
        allowedIds: tools.map((c) => c.instanceId),
      };
    }
    case 'shuffleEnergy':
      return energy.length > 0 ? yesNo('shuffle all Energy attached to this Pokémon into your deck') : null;
    case 'discardOppSpecialEnergy': {
      const specials = opponentActiveSpecialEnergy(draft, playerId);
      if (specials.length === 0) return null;
      return {
        prompt: `${attack.name}: choose a Special Energy to discard from your opponent's Active Pokémon.`,
        options: energyCardOptions(specials),
        min: 1,
        max: 1,
        allowedIds: specials.map((c) => c.instanceId),
      };
    }
    case 'discardOwnTools': {
      const tools = ownToolCards(draft, playerId);
      if (tools.length === 0) return null;
      return {
        prompt: `${attack.name}: choose Pokémon Tools to discard from your Pokémon (${bonus} more damage each, pick none to decline).`,
        options: tools.map((c) => ({ instanceId: c.instanceId, name: c.name, type: 'card' })),
        min: 0,
        max: tools.length,
        allowedIds: tools.map((c) => c.instanceId),
      };
    }
    case 'revealHandNamed': {
      const cards = namedHandCards(draft, playerId, cost.name);
      if (cards.length === 0) return null;
      return {
        prompt: `${attack.name}: choose ${cost.name} cards to reveal (${bonus} damage each).`,
        options: cards.map((c) => ({ instanceId: c.instanceId, name: c.name, type: 'card' })),
        min: 0,
        max: cards.length,
        allowedIds: cards.map((c) => c.instanceId),
      };
    }
    case 'discardBench': {
      const bench = discardableBench(draft.players[playerId], cost);
      if (bench.length === 0) return null;
      return {
        prompt: `${attack.name}: choose ${cost.pokemonName ? `a Benched ${cost.pokemonName.replace(/^./, (c) => c.toUpperCase())}` : cost.pokemonType ? `Benched ${cost.pokemonType} Pokémon` : 'Benched Pokémon'} to discard (${bonus} ${cost.millOpponent ? 'damage' : 'more damage'}${perEach ? ' each' : ''}, pick none to decline).`,
        options: bench.map((c) => ({ instanceId: c.instanceId, name: shownName(draft, c), type: 'card' })),
        min: 0,
        max: cost.count ? Math.min(cost.count, bench.length) : bench.length,
        allowedIds: bench.map((c) => c.instanceId),
      };
    }
    case 'forgoDamage':
      return {
        prompt: `${attack.name}: deal no damage this turn so it does ${cost.nextTurnBonus} more damage next turn?`,
        options: YES_NO_OPTIONS(`No damage now, +${cost.nextTurnBonus} next turn`),
        min: 1,
        max: 1,
        allowedIds: [],
      };
    case 'showHand':
      return yesNo('show your hand to your opponent');
    case 'mill':
      return (draft.players[playerId]?.zones?.deck || []).length > 0
        ? yesNo(`discard the top ${cost.count === 1 ? 'card' : `${cost.count} cards`} of your deck`)
        : null;
    case 'drawback':
      return yesNo(`do ${bonus} more damage (${cost.text.replace(/\.$/, '')})`);
    case 'selfCounters':
      if (cost.exactly && clause.benchSpread) {
        const { amount } = clause.benchSpread;
        return {
          prompt: `${attack.name}: put ${cost.exactly} damage counters on this Pokémon to do ${amount} damage to each of your opponent's Benched Pokémon?`,
          options: YES_NO_OPTIONS(`${amount} to each Benched Pokémon, ${cost.exactly} counters on this Pokémon`),
          min: 1,
          max: 1,
          allowedIds: [],
        };
      }
      if (cost.exactly && !clause.counterSwap) {
        return {
          prompt: `${attack.name}: put ${cost.exactly} damage counters on this Pokémon${bonus > 0 ? ` for ${bonus} more damage` : ' for its added effect'}?`,
          options: YES_NO_OPTIONS(bonus > 0 ? bonusLabel : 'Added effect'),
          min: 1,
          max: 1,
          allowedIds: [],
        };
      }
      if (cost.exactly) {
        const { paid, unpaid } = clause.counterSwap;
        return {
          prompt: `${attack.name}: put ${cost.exactly} damage counters on this Pokémon to put ${paid} instead of ${unpaid} damage counters on your opponent's Pokémon?`,
          options: YES_NO_OPTIONS(`${paid} counters, ${cost.exactly} on this Pokémon`),
          min: 1,
          max: 1,
          allowedIds: [],
        };
      }
      return {
        prompt: `${attack.name}: how many damage counters to put on this Pokémon?`,
        options: Array.from({ length: cost.upTo + 1 }, (_, k) => ({
          instanceId: k + 1,
          name: k === 0 ? "Don't" : `${k} damage counter${k === 1 ? '' : 's'}`,
          type: 'option',
        })),
        min: 1,
        max: 1,
        allowedIds: [],
      };
    default:
      return null;
  }
}

const sameEnergyType = (token, type) => {
  const norm = (v) => String(v || '').toLowerCase().replace(/[{}]/g, '').replace(/^darkness$/, 'dark');
  return norm(token) === norm(type);
};

/** How many Energy one attached card counts as toward a cost (of the printed type, when typed). */
function energyUnits(card, cost) {
  const types = [].concat(cost.energyType || []);
  const tokens = expandEnergyEntries([serverEnergyDescriptor(card)]);
  if (types.length === 0) return Math.max(1, tokens.length);
  const typed = tokens.filter((token) => token === 'Wildcard' || types.some((type) => sameEnergyType(token, type)));
  return Math.max(1, typed.length);
}

const unitsOf = (cards, cost) => cards.reduce((sum, card) => sum + energyUnits(card, cost), 0);

/**
 * A "discard N Energy" pick pays when it reaches N Energy and every picked card is needed
 * (design 075 slice 17, compendium 652): one Double Colorless alone pays 2.
 */
function paysExactly(draft, ids, cost) {
  const cards = ids.map((id) => findCard(draft, id)?.card).filter(Boolean);
  if (cards.length === 0 || cards.length !== ids.length) return false;
  const units = cards.map((card) => energyUnits(card, cost));
  const total = units.reduce((a, b) => a + b, 0);
  return total >= cost.count && total - Math.min(...units) < cost.count;
}

/** The attacker's Energy a cost may use: of the printed type(s), basic only when printed. */
function costEnergyCards(draft, { playerId, attacker, cost }) {
  const types = [].concat(cost.energyType || []);
  const cards = attachedEnergyCardsFor(draft, playerId, attacker, null).filter(
    (c) => !cost.basicOnly || isBasicEnergy(c)
  );
  if (types.length === 0) return cards;
  return cards.filter((c) => types.some((type) => matchesSearch(c, `${type} Energy`)));
}

/** Special Energy attached to the opponent's Active Pokémon (Super Chomp's cost). */
function opponentActiveSpecialEnergy(draft, playerId) {
  const oppId = Object.keys(draft.players || {}).find((id) => id !== playerId);
  const active = draft.players[oppId]?.zones?.active || [];
  const root = activeOf(draft.players[oppId]);
  if (!root) return [];
  return active.filter((c) => c.attachedTo === root.instanceId && isEnergy(c) && !isBasicEnergy(c));
}

/** Every Pokémon Tool attached to the player's Pokémon (Pumpkin Bomb). */
function ownToolCards(draft, playerId) {
  const player = draft.players[playerId];
  return [...(player?.zones?.active || []), ...(player?.zones?.bench || [])].filter(
    (c) => isAttached(c) && isPokemonToolCard(c)
  );
}

/** Hand cards with the printed name (Milk Cannon: "Moomoo Milk"). */
function namedHandCards(draft, playerId, name) {
  const wanted = String(name || '').trim().toLowerCase();
  return (draft.players[playerId]?.zones?.hand || []).filter((c) => String(c.name || '').trim().toLowerCase() === wanted);
}

/** The Pokémon Tools attached to the attacker. */
function attachedToolCards(draft, playerId, attacker) {
  if (!attacker) return [];
  const player = draft.players[playerId];
  return [...(player?.zones?.active || []), ...(player?.zones?.bench || [])].filter(
    (c) => c.attachedTo === attacker.instanceId && isPokemonToolCard(c)
  );
}

/** Moves attached cards (by id) off the attacker to their owner's discard pile or hand. */
function moveAttachedCards(draft, { playerId, ids, to, reason, events }) {
  const player = draft.players[playerId];
  let moved = 0;
  for (const id of ids) {
    for (const zoneKey of ['active', 'bench']) {
      const zone = player?.zones?.[zoneKey] || [];
      const idx = zone.findIndex((c) => c.instanceId === id && isAttached(c));
      if (idx < 0) continue;
      const resolution = to === 'discard' ? resolveAttackEnergyDiscard(draft, zone[idx]) : null;
      if (resolution === 'reattach') {
        draft.attackDiscardedForDamage = [...(draft.attackDiscardedForDamage || []), id];
        moved++;
        break;
      }
      const [card] = zone.splice(idx, 1);
      card.attachedTo = null;
      if (to === 'lostZone') {
        if (!player.zones.lostZone) player.zones.lostZone = [];
        player.zones.lostZone.push(card);
        events.push({ type: 'cardsLostZoned', playerId, count: 1, cards: [{ instanceId: id, name: card.name }] });
        moved++;
        break;
      }
      let destination = 'hand';
      if (to === 'discard' && resolution !== 'hand') {
        destination = discardCardToPlayerZone(player, card);
        // Flareon Burn Booster / Magcargo Crushing Lava read what the cost discarded.
        draft.attackDiscardedForDamage = [...(draft.attackDiscardedForDamage || []), id];
      } else {
        player.zones.hand.push(card);
      }
      events.push({ type: 'cardMoved', instanceId: id, from: zoneKey, to: destination, playerId, reason });
      // Kindle / Swing and Skedaddle "If you do, …": read after a resumed choice too (executor.mjs).
      if (reason === 'attack-energy-discard') draft.attackEnergyDiscarded = true;
      moved++;
      break;
    }
  }
  return moved;
}

/**
 * Pays the optional cost the player accepted. Returns `{ paid, count }`: `paid` drives the
 * "if you do" bonus, `count` any "for each … you returned / put" scaling.
 *
 * `recordOnly` (design 075 slice 5, rulings 2423/2385): the Energy choices are
 * recorded as deferred cost moves instead of moving now — the cards stay
 * attached while the attack's damage is computed and move right after it. The
 * return then also carries `{ ids, destination, stadiumDiscard }` for
 * `payDeferredAttackCosts`.
 */
export function payOptionalCost(draft, { playerId, attacker, token, selection, activeRng, events, recordOnly = false }) {
  const cost = token.cost || {};
  const picked = (selection || []).map(Number).filter((id) => (token.allowedIds || []).includes(id));
  const yes = Number((selection || [])[0]) === 1;
  const declined = { paid: false, count: 0 };
  const energyIds = () => costEnergyCards(draft, { playerId, attacker, cost }).map((c) => c.instanceId);
  const defer = (paid, count, ids, destination) => ({ paid, count, ...(ids ? { ids, destination } : {}) });
  switch (cost.kind) {
    case 'discardEnergy': {
      if (cost.all) {
        if (!yes) return declined;
        const ids = energyIds();
        if (recordOnly) return defer(ids.length > 0, ids.length, ids, 'discard');
        const n = moveAttachedCards(draft, { playerId, ids, to: 'discard', reason: 'attack-energy-discard', events });
        return { paid: n > 0, count: n };
      }
      const ids = [...new Set(picked)];
      if (!paysExactly(draft, ids, cost)) return declined;
      if (recordOnly) return defer(true, ids.length, ids, 'discard');
      const n = moveAttachedCards(draft, { playerId, ids, to: 'discard', reason: 'attack-energy-discard', events });
      return { paid: n === ids.length, count: n };
    }
    case 'lostZoneEnergy': {
      const ids = [...new Set(picked)];
      if (!paysExactly(draft, ids, cost)) return declined;
      if (recordOnly) return defer(true, ids.length, ids, 'lostZone');
      const n = moveAttachedCards(draft, { playerId, ids, to: 'lostZone', reason: 'attack-energy-lost-zone', events });
      return { paid: n === ids.length, count: n };
    }
    case 'returnEnergy': {
      const ids = cost.all ? (yes ? energyIds() : []) : picked.slice(0, 1);
      if (ids.length === 0) return declined;
      if (recordOnly) return defer(true, ids.length, ids, 'hand');
      const n = moveAttachedCards(draft, { playerId, ids, to: 'hand', reason: 'attack-return-energy', events });
      return { paid: n > 0, count: n };
    }
    case 'forgoDamage': {
      if (!yes || !attacker) return declined;
      const turn = draft.turn?.number || 1;
      const player = draft.players[playerId];
      addAttackMarker(attacker, {
        kind: 'nextTurnBonus',
        amount: cost.nextTurnBonus,
        attackName: String(token.attackName || '').toLowerCase(),
        untilTurn: markerUntilTurn('yourNextTurn', turn),
        fromTurn: markerFromTurn('yourNextTurn', turn),
        topId: topCardOf(player, attacker)?.instanceId ?? attacker.instanceId,
        sourceAttack: token.attackName,
      });
      events.push({ type: 'attackMarkerAdded', kind: 'nextTurnBonus', instanceId: attacker.instanceId, playerId });
      return { paid: true, count: 0 };
    }
    case 'discardOwnTools': {
      if (picked.length === 0) return declined;
      const n = moveAttachedCards(draft, { playerId, ids: [...new Set(picked)], to: 'discard', reason: 'attack-tool-discard', events });
      return { paid: n > 0, count: n };
    }
    case 'revealHandNamed': {
      const cards = namedHandCards(draft, playerId, cost.name).filter((c) => picked.includes(c.instanceId));
      if (cards.length === 0) return declined;
      events.push({ type: 'cardsRevealed', playerId, cards: cards.map((c) => ({ instanceId: c.instanceId, name: c.name })) });
      return { paid: true, count: cards.length };
    }
    case 'discardTool': {
      const ids = picked.slice(0, 1);
      if (ids.length === 0) return declined;
      const n = moveAttachedCards(draft, { playerId, ids, to: 'discard', reason: 'attack-tool-discard', events });
      if (n > 0 && cost.then) {
        const steps = parseAttackSteps(cost.then).after;
        const oppId = Object.keys(draft.players || {}).find((id) => id !== playerId);
        if (steps.length > 0) runAttackSteps(draft, { steps, attackerId: attacker?.instanceId, playerId, oppId, activeRng, events });
      }
      return { paid: n > 0, count: n };
    }
    case 'discardOppSpecialEnergy': {
      const chosen = opponentActiveSpecialEnergy(draft, playerId).find((c) => c.instanceId === picked[0]);
      if (!chosen) return declined;
      const oppId = Object.keys(draft.players || {}).find((id) => id !== playerId);
      runAttackSteps(draft, {
        steps: [{ type: 'atkDiscardOppEnergy', scope: 'active', count: 1, special: true }],
        selection: [chosen.instanceId],
        attackerId: attacker?.instanceId,
        playerId,
        oppId,
        activeRng,
        events,
      });
      // A replaced discard (the Energy stays attached) or an effect-shielded one pays nothing.
      const paid = !isAttached(findCard(draft, chosen.instanceId)?.card);
      return { paid, count: paid ? 1 : 0 };
    }
    case 'discardBench': {
      const player = draft.players[playerId];
      const bench = player?.zones?.bench || [];
      const allowed = discardableBench(player, cost);
      let n = 0;
      for (const id of [...new Set(picked)].slice(0, cost.count || Infinity)) {
        const root = allowed.find((c) => c.instanceId === id);
        if (!root) continue;
        const cards = [root, ...bench.filter((c) => c.attachedTo === id)];
        for (const card of cards) {
          bench.splice(bench.indexOf(card), 1);
          card.attachedTo = null;
          discardCardToPlayerZone(player, card);
        }
        root.damage = 0;
        clearConditions(root);
        events.push({
          type: 'cardsDiscarded',
          playerId,
          reason: 'attack-bench-discard',
          cards: cards.map((c) => ({ instanceId: c.instanceId, name: c.name })),
        });
        n++;
      }
      if (n > 0 && cost.millOpponent) {
        const oppId = Object.keys(draft.players || {}).find((id) => id !== playerId);
        runAttackSteps(draft, {
          steps: [{ type: 'atkMill', side: 'opponent', count: n }],
          attackerId: attacker?.instanceId,
          playerId,
          oppId,
          activeRng,
          events,
        });
      }
      return { paid: n > 0, count: n };
    }
    case 'shuffleEnergy': {
      if (!yes) return declined;
      const ids = energyIds();
      if (recordOnly) return defer(ids.length > 0, ids.length, ids, 'deck');
      const player = draft.players[playerId];
      let n = 0;
      for (const id of ids) {
        const ref = findCard(draft, id);
        const zone = ref?.player?.zones?.[ref.zoneId];
        const idx = zone ? zone.findIndex((c) => c.instanceId === id) : -1;
        if (idx < 0) continue;
        const [card] = zone.splice(idx, 1);
        card.attachedTo = null;
        player.zones.deck.push(card);
        events.push({ type: 'cardMoved', instanceId: id, from: ref.zoneId, to: 'deck', playerId, reason: 'attack-energy-shuffle' });
        n++;
      }
      if (n > 0) {
        shuffleDeckWithRng(player, activeRng);
        events.push({ type: 'deckShuffled', playerId });
      }
      return { paid: n > 0, count: n };
    }
    case 'discardStadium':
      if (!yes || !draft.stadium) return declined;
      if (recordOnly) return { paid: true, count: 1, stadiumDiscard: true };
      discardCurrentStadium(draft, events, playerId);
      return { paid: true, count: 1 };
    case 'mill': {
      if (!yes) return declined;
      const player = draft.players[playerId];
      const cards = (player?.zones?.deck || []).splice(0, cost.count);
      if (cards.length === 0) return declined;
      for (const card of cards) discardCardToPlayerZone(player, card);
      events.push({
        type: 'cardsDiscarded',
        playerId,
        reason: 'attack-mill',
        cards: cards.map((c) => ({ instanceId: c.instanceId, name: c.name })),
      });
      return { paid: true, count: cards.length };
    }
    case 'showHand': {
      if (!yes) return declined;
      const hand = draft.players[playerId]?.zones?.hand || [];
      events.push({
        type: 'cardsRevealed',
        playerId,
        cards: hand.map((c) => ({ instanceId: c.instanceId, name: c.name })),
      });
      return { paid: true, count: 0 };
    }
    case 'drawback': {
      if (!yes) return declined;
      const steps = parseAttackSteps(cost.text).after;
      // M Ampharos-EX Exavolt: the accepted offer also leaves the opponent's Active Paralyzed.
      if (cost.condition) steps.push({ type: 'atkApplyCondition', condition: cost.condition });
      if (steps.length > 0) {
        const oppId = Object.keys(draft.players || {}).find((id) => id !== playerId);
        runAttackSteps(draft, { steps, attackerId: attacker?.instanceId, playerId, oppId, activeRng, events });
      }
      // Nasal Lariat / Strong-Arm Lariat: "If you do, during your next turn, this Pokémon can't
      // attack." The attack's own lock pass skips "If you do" sentences, so acceptance sets it here.
      const lock = parseNextTurnLock({ text: cost.text });
      if (lock?.selfCannotAttack && attacker) attacker.cannotAttackUntilTurn = (draft.turn?.number || 1) + 2;
      return { paid: true, count: 0 };
    }
    case 'selfCounters': {
      const k = cost.exactly
        ? (yes ? cost.exactly : 0)
        : Math.max(0, Math.min(cost.upTo, Number((selection || [])[0]) - 1 || 0));
      if (k === 0 || !attacker) return declined;
      attacker.damage = (attacker.damage || 0) + k * 10;
      events.push({ type: 'damageCountersPlaced', instanceId: attacker.instanceId, count: k, playerId });
      events.push({ type: 'damageUpdated', instanceId: attacker.instanceId, damage: attacker.damage });
      if (cost.then) {
        const steps = parseAttackSteps(cost.then).after;
        const oppId = Object.keys(draft.players || {}).find((id) => id !== playerId);
        if (steps.length > 0) runAttackSteps(draft, { steps, attackerId: attacker.instanceId, playerId, oppId, activeRng, events });
      }
      return { paid: true, count: k };
    }
    default:
      return declined;
  }
}

/** Moves the chosen cards from a player's hand to their discard pile; returns how many moved. */
export function discardHandCards(draft, { playerId, instanceIds, events }) {
  const player = draft.players[playerId];
  const hand = player?.zones?.hand || [];
  const moved = [];
  for (const id of instanceIds) {
    const index = hand.findIndex((c) => c.instanceId === id);
    if (index < 0) continue;
    const [card] = hand.splice(index, 1);
    discardCardToPlayerZone(player, card);
    moved.push({ instanceId: card.instanceId, name: card.name });
  }
  if (moved.length > 0) events.push({ type: 'cardsDiscarded', playerId, cards: moved });
  return moved.length;
}

/**
 * Pays the attack costs that were chosen before damage, right after damage is
 * placed (design 075 slice 5, rulings 2423/2385/2002). `ctx.deferredCostMoves`
 * holds `{ ids, destination: 'discard'|'hand'|'deck', reason }` entries; ids no
 * longer attached in play (the attacker was Knocked Out, the Energy was moved
 * by an effect) are skipped without throwing.
 */
export function payDeferredAttackCosts(draft, { playerId, ctx, activeRng, events }) {
  if (!ctx) return;
  const moves = Array.isArray(ctx.deferredCostMoves) ? ctx.deferredCostMoves : [];
  for (const move of moves) {
    const ids = (move.ids || []).filter((id) => {
      const ref = findCard(draft, id);
      return (
        ref &&
        ref.playerId === playerId &&
        // In-play attachments (hand-discard costs keep no board presence to lose).
        (ref.zoneId === 'active' || ref.zoneId === 'bench' || ref.zoneId === 'hand')
      );
    });
    if (ids.length === 0) continue;
    if (move.destination === 'deck' || move.destination === 'discard') {
      discardScalingEnergy(draft, {
        playerId,
        selection: ids,
        allowedIds: ids,
        destination: move.destination,
        activeRng,
        events,
      });
    } else if (move.destination === 'hand') {
      moveAttachedCards(draft, { playerId, ids, to: 'hand', reason: move.reason || 'attack-return-energy', events });
    } else if (move.destination === 'lostZone') {
      moveAttachedCards(draft, { playerId, ids, to: 'lostZone', reason: move.reason || 'attack-energy-lost-zone', events });
    }
  }
  if (ctx.stadiumDiscardDeferred && draft.stadium) {
    discardCurrentStadium(draft, events, playerId);
  }
}

/**
 * Rebuilds the attack context an attack-phase PendingChoice suspended, from its
 * resumeToken. Returns null when the attacker or attack is no longer in play.
 */
export function attackResumeContext(draft, token, { activeRng, events }) {
  const playerId = token.initiatorPlayerId;
  const attackerPlayer = draft.players[playerId];
  const attacker = attackerPlayer?.zones?.active?.find(
    (c) => isRoot(c) && c.instanceId === token.attackerId
  );
  if (!attacker) return null;
  const attackerView = attackViewFor(draft, attacker);
  const attack =
    token.copiedAttack || attackerView?.attacks?.find((a) => a?.name === token.attackName);
  if (!attack) return null;
  const oppId = Object.keys(draft.players || {}).find((id) => id !== playerId);
  let defender = null;
  let defenderPlayerId = oppId;
  if (token.targetInstanceId != null) {
    const targetRef = findCard(draft, token.targetInstanceId);
    defender = targetRef?.card || null;
    if (targetRef?.playerId) defenderPlayerId = targetRef.playerId;
  }
  const { coin = null, headsCount, flips = [] } = token.coinResult || {};
  return {
    playerId,
    activeRng,
    events,
    attacker,
    defender,
    defenderPlayerId,
    oppId,
    attack,
    attackerPlayer,
    attackerView,
    coin,
    headsCount,
    flips,
    milledMatches: token.milledMatches,
    revealedMatches: token.revealedMatches,
    selfDiscardPicks: token.selfDiscardPicks,
    copiedAttack: token.copiedAttack || null,
    conditionChecked: token.conditionChecked === true,
    statusConditionsMet: token.statusConditionsMet,
    // Deferred attack costs (design 075 slice 5): paid after damage.
    deferredCostMoves: token.deferredCostMoves,
    stadiumDiscardDeferred: token.stadiumDiscardDeferred,
  };
}

/**
 * "Put this Pokémon and all attached cards into your hand." (Meowth ex / Tuck
 * Tail). Runs after damage; the emptied Active is refilled by the command-tail
 * promotion, and a player left with no Pokémon in play loses.
 */
export function returnAttackerToHand(draft, { playerId, attacker, oppId, events }) {
  const player = draft.players[playerId];
  const active = player?.zones?.active || [];
  if (!attacker || !active.some((c) => c.instanceId === attacker.instanceId)) {
    return;
  }
  for (let i = active.length - 1; i >= 0; i--) {
    const card = active[i];
    if (card.instanceId !== attacker.instanceId && card.attachedTo !== attacker.instanceId) {
      continue;
    }
    active.splice(i, 1);
    card.attachedTo = null;
    card.damage = 0;
    clearConditions(card);
    player.zones.hand.push(card);
  }
  events.push({
    type: 'cardMoved',
    instanceId: attacker.instanceId,
    from: 'active',
    to: 'hand',
    playerId,
    reason: 'attack-return-self',
  });
  // Design 094 R8: another Active Pokémon still in play means nothing needs replacing.
  if (active.some((c) => isRoot(c) && isPokemon(c))) return;
  const benchRoots = (player.zones.bench || []).filter(
    (c) => isRoot(c) && isPokemon(c)
  );
  if (benchRoots.length > 0) {
    player.promotionPending = true;
  } else {
    setGameEnded(draft, { winner: oppId, reason: 'no Pokémon in play', events });
  }
}

// Step kinds that own an attack's heal sentence; the generic self-heal stands down for them.
export const HEAL_STEP_TYPES = ['atkHealEach', 'atkHealCounted', 'atkMirrorHeal', 'atkHealBenchSwitch'];

/**
 * The attack's printed clauses that run as executor steps (design 030), with the attack's
 * own coin result applied: "If heads/tails" steps are dropped on the other face and
 * "For each heads" steps scale their count by the heads flipped. `attacker` must be the evolved
 * view, not the stack root (Dreepy under Dragapult): "this Pokémon" is the top card's printed name.
 */
export function planAttackSteps(attack, attacker, { coin, headsCount, flips = [] }) {
  const parsed = parseAttackSteps(attack?.text, { selfName: attacker?.name });
  const resolve = (steps) =>
    resolveCoinGates(steps, { coin, headsCount, flips }).map((step) => ({
      ...step,
      attackName: attack?.name || 'Attack',
    }));
  return {
    before: resolve(parsed.before),
    after: resolve(parsed.after),
    handlesSearch: parsed.handlesSearch,
    // Printed step kinds before the coin gates, so a helper can stand down for a clause
    // the steps own even when the coin dropped it.
    printed: new Set([...parsed.before, ...parsed.after].map((step) => step.type)),
  };
}

// customhb Hisuian Arcanine V Rock Head: "If this Pokémon attacks, during your opponent's next turn, …"
// is the same trigger as "After this Pokémon attacks, …".
// customhb Mega Abomasnow ex Avalanche: "Whenever this Pokémon attacks, …" likewise.
const AFTER_YOU_ATTACK = /^(?:after (you attack|this pokémon attacks)|(?:if|whenever) (this pokémon) attacks), (.+)$/;

/**
 * The executable steps of an "After you attack, …" / "After this Pokémon attacks, …" Ability text,
 * as `{ steps, ownOnly }` (`ownOnly`: only when the holder is the attacker); no steps for any other wording.
 */
export function afterYouAttackStepsOf(text, selfName = '') {
  const m = AFTER_YOU_ATTACK.exec(String(text || '').toLowerCase().replace(/[‘’]/g, "'").trim());
  if (!m) return { steps: [], ownOnly: false };
  const clause = m[3].replace(/[.\s]+$/, '');
  const attackAfter = parseAttackSteps(clause, { selfName }).after;
  // Both parsers read "draw a card"; the attack-side `atkDraw` stays so the draw runs once.
  const attackDraws = attackAfter.some((step) => step.type === 'atkDraw');
  const steps = [
    ...resolveAbilitySteps(clause, { selfName }).steps.filter(
      (step) => isExecutableStepType(step.type) && !(attackDraws && step.type === 'drawAbility')
    ),
    ...attackAfter,
  ];
  return { steps, ownOnly: m[1] === 'this pokémon attacks' || Boolean(m[2]) };
}

/**
 * Metagross GX Geotech System (customhb-763, set.json record): "After you attack, search your deck
 * for a card and put it into your hand." Greninja ex Grapple (customhb-498): "After this Pokémon
 * attacks, your opponent's Active Pokémon can't retreat." Each live holder on the attacker's side
 * (for Grapple, the attacker itself) contributes the steps of the clause after the comma, run once
 * the attack's own steps are done.
 */
export function afterYouAttackAbilitySteps(draft, playerId, attackerId = null) {
  const player = draft.players?.[playerId];
  if (!player || isGameConcluded(draft)) return [];
  const ctx = abilitySideContext(draft, playerId);
  const steps = [];
  for (const root of rootsIn([...(player.zones.active || []), ...(player.zones.bench || [])])) {
    const view = inPlayView(draft, root) || root;
    const { steps: holderSteps, ownOnly } = afterYouAttackStepsOf(cardAbilityText(view), view.name);
    // Mega Greninja ex Perfect Preparation: its attacks also put Energy of the opponent's Active in the Lost Zone.
    const lostEnergy = root.instanceId === attackerId ? perfectPreparationClauses(view, ctx).lostZoneEnergy : 0;
    if (lostEnergy > 0) steps.push({ type: 'atkLostZoneEnergy', from: 'opponentActive', count: lostEnergy, attackName: view.name });
    if (holderSteps.length === 0 || (ownOnly && root.instanceId !== attackerId) || isAbilitySuppressed(view, ctx)) continue;
    steps.push(...holderSteps.map((step) => ({ ...step, attackName: view.name })));
  }
  return steps;
}

/**
 * Ends the game when an attack's effect (not a Knock Out) left a side with no Pokémon in play
 * — GG End-GX / Big Throw-GX discard Pokémon outright. Prize-based wins keep their own tail
 * settlement, so this only reads the board (design 048).
 */
function settleWipedSides(draft, { events }) {
  const playerIds = Object.keys(draft.players || {});
  if (playerIds.length !== 2 || isGameConcluded(draft)) return;
  const [a, b] = playerIds;
  const wiped = (pid) =>
    ![...(draft.players[pid].zones?.active || []), ...(draft.players[pid].zones?.bench || [])].some(
      (c) => isRoot(c) && isPokemon(c)
    );
  const aWins = wiped(b);
  const bWins = wiped(a);
  if (!aWins && !bWins) return;
  if (aWins && bWins) {
    setGameEnded(draft, {
      simultaneous: [a, b],
      ways: { [a]: ['no Pokémon in play'], [b]: ['no Pokémon in play'] },
      events,
    });
    return;
  }
  setGameEnded(draft, { winner: aWins ? a : b, reason: 'no Pokémon in play', events });
}

/**
 * A step that took the attacker out of play (shuffle into the deck) leaves its Active Spot
 * empty: promote from the Bench, or lose with no Pokémon left in play.
 */
export function settleVacatedActive(draft, { playerId, oppId, events }) {
  const player = draft.players[playerId];
  if (!player || (player.zones.active || []).some((c) => isRoot(c) && isPokemon(c))) return;
  const benchRoots = (player.zones.bench || []).filter((c) => isRoot(c) && isPokemon(c));
  if (benchRoots.length > 0) {
    player.promotionPending = true;
  } else if (!isGameConcluded(draft)) {
    setGameEnded(draft, { winner: oppId, reason: 'no Pokémon in play', events });
  }
}

/**
 * Runs (or resumes) attack steps through the shared executor. Knock Outs the steps caused
 * are resolved immediately so they count before the turn ends. Returns false while a
 * choice is pending — the `attackSteps` resume continues from the token.
 */
/**
 * Applies the `attackDamageRequest` events steps queue (Dragapult Dragon Launcher) as attack damage
 * through the same path as a chosen-target clause, so damage prevention, Knock Out hooks and
 * Prize entitlements all run. A step handler cannot call them itself: knockout.mjs imports it.
 */
function applyAttackDamageRequests(draft, { events, playerId, activeRng }) {
  const requests = events.filter((e) => e.type === 'attackDamageRequest');
  if (requests.length === 0) return;
  for (let i = events.length - 1; i >= 0; i--) if (events[i].type === 'attackDamageRequest') events.splice(i, 1);
  for (const request of requests) {
    if (isGameConcluded(draft)) return;
    if (request.controlled) {
      applyControlledAttack(draft, {
        userId: request.controlled.userId,
        ownerId: request.victimPlayerId,
        targetId: request.instanceId,
        attack: request.controlled.attack,
        controllerId: playerId,
        attackName: request.attackName,
        activeRng,
        events,
      });
      continue;
    }
    applyAttackTargets(draft, {
      selection: [request.instanceId],
      clause: { kind: 'damage', amount: request.amount, activeWR: true, immunity: request.immunity || {} },
      defenderPlayerId: request.victimPlayerId,
      attackerPlayerId: playerId,
      attackName: request.attackName,
      activeRng,
      events,
    });
  }
}

export function runAttackSteps(
  draft,
  { steps, fromStepIndex = 0, attackerId, playerId, oppId, activeRng, events, selection = null, context, budget }
) {
  const attacker = attackerId != null ? findCard(draft, attackerId)?.card : null;
  const result = executeSteps(draft, {
    steps,
    fromStepIndex,
    effectType: 'attackSteps',
    sourceCard: attacker || (attackerId != null ? { instanceId: attackerId } : null),
    playerId,
    activeRng,
    events,
    selection,
    context,
    budget,
  });
  applyAttackDamageRequests(draft, { events, playerId, activeRng });
  resolveDamageCounterKnockouts(draft, { events });
  // A discard effect (GG End-GX / Big Throw-GX) can wipe a side without any Knock Out event;
  // prize entitlements keep their own tail settlement, so this only reads the board for an
  // emptied side (design 048).
  settleWipedSides(draft, { events });
  settleVacatedActive(draft, { playerId, oppId, events });
  if (result.pendingChoice && !isGameConcluded(draft)) {
    draft.pendingChoice = result.pendingChoice;
    return false;
  }
  return true;
}
