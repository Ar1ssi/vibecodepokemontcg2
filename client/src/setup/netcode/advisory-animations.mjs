// Design 009 slice 5/6: pure plan from a server advisory event to a
// shuffle/draw/knockout animation intent. DOM-free so it can be unit-tested
// without a browser; the paired advisory-animations.js does the actual
// playShuffleFlight/playDrawToHand/playKnockoutGhost calls. The knockout ghost
// itself is captured earlier, by `onBeforeApply` (before the DOM diff removes
// the card) — this plan only carries the instanceId needed to find it.
//
// Design 022: event types in EVENT_FX become `{ kind: 'fx', effect, user, ...payload }`
// and are dispatched to the mat-fx registry. Several of those events (e.g.
// damageUpdated) carry no playerId, so `user` is null there and the effect
// finds its side from the card element instead.
//
// Design 027: a `cardMoved` that puts a Pokémon into play becomes the `enter`
// effect, which decides from the card itself whether a Mega/Tera entry plays.
// Design 024: an event may now produce SEVERAL plans, returned as an array and
// queued in order (fx-queue.mjs). `attackExecuted` is the reason: an attack
// must read as its name, then its impact — one event, two beats.
//
// Design 042: every way into the discard pile plays `discard`. A `cardMoved`
// into it (retreat Energy, a replaced Stadium, …) names its card; a
// `zoneMoved` into it (played Trainers swept off the board, discard-hand)
// names only a count, so its plan carries `sweep` — the source zone whose
// pre-diff cards the effect flies (origins.mjs `takeZoneSweep`).
//
// Every coin the engine flips plays the full-screen coin ceremony. The engine
// reports flips in several event shapes; each becomes one `coin-flip` plan whose
// `faces` lists every flip in order (coin-pose.mjs `coinFlipFaces`).
//
// Design 059: cards a player reveals from their deck into their hand play the
// Trainer reveal (deck → reveal spot → hand) as one `reveal` plan per player and
// batch; `deckRevealRuns` groups them before the batch is handled.
import { coinFlipFaces, MAX_CEREMONY_FLIPS } from './mat-fx/coin-pose.mjs';
import { deckSweepSource, pileTransitOf } from './mat-fx/lifecycle-pose.mjs';

export const EVENT_FX = {
  damageUpdated: 'damage',
  attackExecuted: 'attack',
  statusApplied: 'status',
  pokemonEvolved: 'evolve',
  cardAttached: 'attach',
  abilityUsed: 'ability-banner',
  cardRetreated: 'retreat',
  pokemonSwapped: 'retreat',
  // Design 089: Switch, Boss's Orders, gusts and attack switches slide like a retreat.
  cardSwitched: 'retreat',
  trainerPlayed: 'trainer-play',
  stadiumEffectUsed: 'stadium-play',
  turnStarted: 'turn-banner',
  gameEnded: 'game-over',
  // Design 024 slice 4: events the engine already emitted with no effect.
  prizesTaken: 'prize-claim',
  prizeTaken: 'prize-claim',
  pokemonPromoted: 'promote',
  pokemonDevolved: 'devolve',
  statusCleared: 'status-clear',
  cardsDiscarded: 'discard',
  // Design 089: what the engine reported and nothing showed. The Prize cards are dealt from the
  // deck; a blocked retreat, prevented damage and a Knock Out survived flash a shield; an attack
  // that does not happen says so; anything else that touches the Prizes pulses them.
  prizesSet: 'prizes-set',
  retreatBlocked: 'retreat-blocked',
  damagePrevented: 'block',
  koPrevented: 'block',
  attackPrevented: 'attack-fail',
  attackConditionFailed: 'attack-fail',
  attackConfusedFizzle: 'attack-fail',
  attackCopyNothing: 'attack-fail',
  prizesRevealed: 'prize-pulse',
  prizeSwapped: 'prize-pulse',
  prizesReset: 'prize-pulse',
  prizesRedrawn: 'prize-pulse',
  prizeHandSwapped: 'prize-pulse',
  prizesShuffledToDeckBottom: 'prize-pulse',
  // Design 064: sound-only effects (no visual): they exist so the dispatcher sounds them.
  playLockApplied: 'play-lock',
  deferredKnockOut: 'deferred-ko',
  // Crowd cheers for the once-per-game GX attack and VSTAR Power (no visual, no synth voice).
  gxAttackUsed: 'gx-used',
  vstarUsed: 'vstar-used',
  // Coin events (COIN_EVENTS below) plan the `coin-flip` ceremony with their faces.
};

// Effects with no visual: the registry and hold table have no entry for them, only a sound.
export const SOUND_ONLY_FX = new Set([
  'play-lock',
  'deferred-ko',
  'attack-marker',
  'gx-used',
  'vstar-used',
]);

const COIN_EVENTS = new Set([
  'coinFlipped',
  'attackCoinFlipped',
  'attackMarkerCoinFlipped',
  'attackFlipGateCoinFlipped',
]);

// An attack fans into a banner (+ target ring) and then the lunge itself.
const MULTI_FX = { attackExecuted: ['attack-banner', 'attack'] };

const sideOf = (playerId, selfPlayerId) =>
  playerId == null || selfPlayerId == null ? null : playerId === selfPlayerId ? 'self' : 'opp';

// `user` is the acting side. turnStarted names it `player`; gameEnded names the
// `winner` (so 'self' = you won, 'opp' = you lost, null = draw/no winner).
const fxPlan = (event, selfPlayerId, effect = EVENT_FX[event.type]) => {
  const { type, playerId, ...fields } = event;
  const actor = type === 'gameEnded' ? event.winner : (playerId ?? event.player);
  const base = { kind: 'fx', user: sideOf(actor, selfPlayerId), ...fields };
  const effects = MULTI_FX[type];
  if (effects) return effects.map((effect) => ({ ...base, effect }));
  return { ...base, effect };
};

// The engine's own "entered play" rule (reduce.mjs `enteredPlayTurn`): from a
// hand, deck or discard onto the Active Spot or Bench. Board-to-board moves
// (retreat, switch, promote) are not an entry.
const ENTRY_SOURCES = new Set(['hand', 'deck', 'discard']);
const ENTRY_TARGETS = new Set(['active', 'bench']);

// Design 064: the opening placement is sounded differently from a mid-game entry.
const withSetup = (plan, setup) => (setup ? { ...plan, setup: true } : plan);

// Draw events carry `[{instanceId}]`; a few engine sites emit bare ids.
export const drawnCards = (cards) => {
  if (!Array.isArray(cards)) return [];
  return cards
    .map((card) => (card != null && typeof card === 'object' ? card : { instanceId: card }))
    .filter((card) => card.instanceId != null);
};

const entersPlay = (event) =>
  event.instanceId != null && ENTRY_SOURCES.has(event.from) && ENTRY_TARGETS.has(event.to);

// Design 089: piles a card can come out of into the hand without a draw or a reveal naming it.
const HAND_SOURCES = new Set(['deck', 'discard', 'lostZone']);

const ATTACK_FAIL_CAUSE = {
  attackPrevented: 'prevented',
  attackConditionFailed: 'condition',
  attackConfusedFizzle: 'confused',
  attackCopyNothing: 'nothing-to-copy',
};

// Design 045: taken prizes naming their cards also fly into the hand, after the
// claim burst on the prize zone.
const PRIZE_TAKES = new Set(['prizesTaken', 'prizeTaken']);

const prizePlans = (event, selfPlayerId) => {
  const burst = fxPlan(event, selfPlayerId);
  const cards = drawnCards(event.cards);
  if (cards.length === 0 || burst.user == null) return burst;
  return [burst, { kind: 'draw', user: burst.user, cards, count: cards.length, source: 'prizes' }];
};

// `run` is this event's faces from coinFlipRuns: the whole run for its first
// flip, [] for a flip already folded into an earlier event's ceremony.
const coinPlan = (event, selfPlayerId, run) => {
  const faces = Array.isArray(run) ? run : coinFlipFaces(event);
  if (faces.length === 0) return null;
  // A marker event's own `kind` must not replace the plan kind. `blocking`: the
  // ceremony covers the board, so its hold survives the FX queue's flood budget.
  return { ...fxPlan(event, selfPlayerId, 'coin-flip'), kind: 'fx', blocking: true, faces };
};

/**
 * @param {object} event
 * @param {string|null} selfPlayerId
 * @param {string[]} [coinRun] this event's entry from coinFlipRuns, if any
 * @param {{ shuffleSound?: string, revealRun?: object[]|null, setup?: boolean, effectKo?: Set<number>, hits?: object[]|null,
 *   strike?: object|null, moreKnockouts?: boolean, conditionPlans?: object[]|null,
 *   handRun?: { source: string, cards: object[] }|null, transitTaken?: Set<*>|null, power?: string|null }} [options]
 *   `shuffleSound`: this event's entry from deckShuffles; a deck-shuffle event without one plans
 *   nothing. `revealRun`: this event's entry from deckRevealRuns, if any. `setup`: the batch
 *   arrived while the opening placement was unfinished (tags `enter` plans). `effectKo`: the batch's
 *   effectKnockoutIds (tags those `knockout` plans). `hits`: this `attackExecuted`'s entry from
 *   attackHitIds (design 069: rides on both attack plans as `plan.hits`). `strike`: this event's
 *   entry from attackStrikes (design 069: tags its `fx` and `knockout` plans as `plan.strike`).
 *   `moreKnockouts`: this knockout is in strikeKnockouts' `notLast` (tags it, with a `strike`).
 *   Design 089: `conditionPlans`: this `specialConditionUpdated`'s entry from conditionChanges;
 *   `handRun`: this `cardMoved`'s entry from pileToHandRuns; `transitTaken`: the batch's
 *   transitCardIds (a `cardsLostZoned` / `cardsPutInDeck` leaves those cards to their `cardMoved`);
 *   `power`: this `attackExecuted`'s entry from attackPowers ('gx' | 'vstar', on both attack plans).
 *   Design 094: `roleFlips`: this `zoneRolesChanged`'s entry from zoneRoleFlips.
 *   `openingDeal`: the batch is the opening deal (isOpeningDealBatch); its deal plans are tagged.
 */
export function advisoryAnimationPlan(event, selfPlayerId, coinRun, options = {}) {
  const planned = withOpeningDeal(planFor(event, selfPlayerId, coinRun, options), event, options?.openingDeal);
  const strike = options?.strike;
  if (!strike || !planned) return planned;
  // Design 069: an attack's plans and its hits' plans share the attack event as their strike key;
  // a knockout another of the same attack's knockouts follows is marked (it holds nothing).
  const more = Boolean(options.moreKnockouts);
  const tag = (plan) => {
    if (!plan || (plan.kind !== 'fx' && plan.kind !== 'knockout')) return plan;
    return plan.kind === 'knockout' && more ? { ...plan, strike, moreKnockouts: true } : { ...plan, strike };
  };
  return Array.isArray(planned) ? planned.map(tag) : tag(planned);
}

/** A deck shuffle an effect made: animated only when the batch gave it a sound (deckShuffles). */
const deckShufflePlan = (event, selfPlayerId, shuffleSound) => {
  const user = sideOf(event.playerId, selfPlayerId);
  return shuffleSound && user ? { kind: 'shuffle', user, zoneId: 'deck', sound: shuffleSound } : null;
};

/**
 * Design 089: a zone's cards put into the deck. The cards on screen fly there (`transit` with
 * `sweep`: the zone they left), a zone that shows no cards pulses the deck instead; then the
 * shuffle the event stands for, then the cards it drew.
 */
function sweepToDeckPlans(event, selfPlayerId, shuffleSound) {
  const user = sideOf(event.playerId, selfPlayerId);
  if (!user) return null;
  const source = deckSweepSource(event);
  const plans = [
    source
      ? { kind: 'fx', effect: 'transit', user, to: 'deck', sweep: source }
      : { kind: 'fx', effect: 'pile-catch', user, zoneId: 'deck' },
  ];
  if (DECK_SHUFFLE_EVENTS.has(event.type)) plans.push(deckShufflePlan(event, selfPlayerId, shuffleSound));
  // event.zoneId is the SOURCE zone (hand, discard, board); the shuffle itself happens in the deck.
  else if (event.type === 'zoneShuffledIntoDeck') plans.push({ kind: 'shuffle', user, zoneId: 'deck' });
  const drawn = drawnCards(event.drawn);
  if (drawn.length > 0) plans.push({ kind: 'draw', user, cards: drawn, count: drawn.length });
  return plans.filter(Boolean);
}

/** Design 089: cards an event names as put into a pile, minus those a `cardMoved` already flies. */
function namedTransitPlan(event, selfPlayerId, transitTaken) {
  const user = sideOf(event.playerId, selfPlayerId);
  if (!user) return null;
  const { to, ids: named } = pileTransitOf(event);
  if (named.length === 0) return { kind: 'fx', effect: 'pile-catch', user, zoneId: to };
  const cards = named.filter((id) => !transitTaken?.has(id));
  return cards.length > 0 ? { kind: 'fx', effect: 'transit', user, to, cards } : null;
}

function planFor(
  event,
  selfPlayerId,
  coinRun,
  {
    shuffleSound = null,
    revealRun = null,
    setup = false,
    effectKo = null,
    hits = null,
    conditionPlans = null,
    handRun = null,
    transitTaken = null,
    power = null,
    roleFlips = null,
  } = {}
) {
  if (!event || typeof event !== 'object') return null;
  if (event.type === 'zoneRolesChanged') return zoneRolesPlan(event, selfPlayerId, roleFlips);
  if (deckSweepSource(event) !== undefined) return sweepToDeckPlans(event, selfPlayerId, shuffleSound);
  if (DECK_SHUFFLE_EVENTS.has(event.type)) return deckShufflePlan(event, selfPlayerId, shuffleSound);
  if (event.type !== 'cardMoved' && pileTransitOf(event)) return namedTransitPlan(event, selfPlayerId, transitTaken);
  if (event.type === 'specialConditionUpdated') {
    return Array.isArray(conditionPlans) && conditionPlans.length > 0 ? conditionPlans : null;
  }
  if (Object.hasOwn(ATTACK_FAIL_CAUSE, event.type)) {
    return { ...fxPlan(event, selfPlayerId), cause: ATTACK_FAIL_CAUSE[event.type] };
  }
  if (event.type === 'koPrevented') return { ...fxPlan(event, selfPlayerId), survived: true };
  // Explicit, never via fxPlan: its `...fields` spread would replace the plan `kind` with the marker's.
  if (event.type === 'attackMarkerAdded') {
    return {
      kind: 'fx',
      effect: 'attack-marker',
      user: sideOf(event.playerId, selfPlayerId),
      instanceId: event.instanceId,
      markerKind: event.kind,
    };
  }
  // `vstarUsed` carries its own `kind: 'vstar'`, which the spread would turn into the plan kind.
  if (event.type === 'vstarUsed') return { ...fxPlan(event, selfPlayerId), kind: 'fx' };
  if (COIN_EVENTS.has(event.type)) return coinPlan(event, selfPlayerId, coinRun);
  if (PRIZE_TAKES.has(event.type)) return prizePlans(event, selfPlayerId);
  if (event.type === 'attackExecuted' && (Array.isArray(hits) || power)) {
    const extra = { ...(Array.isArray(hits) ? { hits } : {}), ...(power ? { power } : {}) };
    return fxPlan(event, selfPlayerId).map((plan) => ({ ...plan, ...extra }));
  }
  if (Object.hasOwn(EVENT_FX, event.type)) return fxPlan(event, selfPlayerId);
  if (event.type === 'cardMoved') {
    if (event.to === 'discard' && event.instanceId != null) {
      return { ...fxPlan(event, selfPlayerId, 'discard'), cards: [event.instanceId] };
    }
    if (entersPlay(event)) return withSetup(fxPlan(event, selfPlayerId, 'enter'), setup);
    // Design 089: into the deck or the Lost Zone, the card flies there from where it was.
    if (pileTransitOf(event)) return { ...fxPlan(event, selfPlayerId, 'transit'), cards: [event.instanceId] };
    // Out of a pile into the hand with no draw or reveal naming it: it flies in like a draw.
    const user = sideOf(event.playerId, selfPlayerId);
    if (!handRun || handRun.cards.length === 0 || !user) return null;
    return {
      kind: 'draw',
      user,
      cards: handRun.cards,
      count: handRun.cards.length,
      ...(handRun.source === 'deck' ? {} : { source: handRun.source }),
    };
  }
  if (event.type === 'zoneMoved') {
    return event.to === 'discard' && event.from ? { ...fxPlan(event, selfPlayerId, 'discard'), sweep: event.from } : null;
  }
  if (event.playerId == null || selfPlayerId == null) return null;
  const user = event.playerId === selfPlayerId ? 'self' : 'opp';

  switch (event.type) {
    case 'zoneShuffled':
      if (!event.zoneId) return null;
      return { kind: 'shuffle', user, zoneId: event.zoneId };

    // Design 044: the opening hand, a mulligan redeal and a bonus draw fly in
    // like any other draw.
    case 'cardsDrawn':
    case 'openingHandDealt':
    case 'mulliganTaken':
    case 'bonusDrawAwarded': {
      const cards = drawnCards(event.cards);
      if (cards.length === 0) return null;
      return { kind: 'draw', user, cards, count: cards.length };
    }

    case 'pokemonKnockedOut':
      if (event.instanceId == null) return null;
      return {
        kind: 'knockout',
        user,
        instanceId: event.instanceId,
        ruleBoxes: Array.isArray(event.ruleBoxes) ? event.ruleBoxes.length : 0,
        ...(effectKo?.has(event.instanceId) ? { effectKo: true } : {}),
      };

    // Design 059: the group's first reveal plays every card the player revealed
    // from the deck into the hand in this batch; the others plan nothing.
    case 'cardsRevealed':
      if (!Array.isArray(revealRun) || revealRun.length === 0) return null;
      return { kind: 'reveal', user, cards: revealRun };

    default:
      return null;
  }
}

// A reveal both seats see: not a look only its player had (`peek`), not one shown
// to a single player (`revealedTo`), not a hand shown where it lies (`hand`).
const isPublicReveal = (event) =>
  event?.type === 'cardsRevealed' &&
  event.playerId != null &&
  !event.peek &&
  event.revealedTo == null &&
  !event.hand;

const movedDeckToHand = (event) =>
  event?.type === 'cardMoved' &&
  event.from === 'deck' &&
  event.to === 'hand' &&
  event.instanceId != null &&
  event.playerId != null;

/**
 * Design 059: the cards each player revealed from their deck into their hand in
 * one batch. A card counts when the batch both moves it deck → hand
 * (`cardMoved`) and names it in a public `cardsRevealed` by the same player —
 * the engine names a hand pick only when its text reveals it. The player's first
 * such event maps to the whole group (event order, no duplicates); the player's
 * later reveal events map to [], so one scene plays per player and batch.
 *
 * @param {object[]} events
 * @returns {Map<object, {instanceId: number, name?: string, src?: string}[]>}
 */
export function deckRevealRuns(events) {
  const runs = new Map();
  if (!Array.isArray(events)) return runs;
  const drawnFromDeck = new Map();
  for (const event of events) {
    if (!movedDeckToHand(event)) continue;
    if (!drawnFromDeck.has(event.playerId)) drawnFromDeck.set(event.playerId, new Set());
    drawnFromDeck.get(event.playerId).add(event.instanceId);
  }
  const leaders = new Map();
  for (const event of events) {
    if (!isPublicReveal(event)) continue;
    const fromDeck = drawnFromDeck.get(event.playerId);
    const cards = fromDeck ? drawnCards(event.cards).filter((card) => fromDeck.has(card.instanceId)) : [];
    if (cards.length === 0) continue;
    const leader = leaders.get(event.playerId);
    if (!leader) {
      leaders.set(event.playerId, event);
      runs.set(event, dedupeById(cards));
      continue;
    }
    runs.set(leader, dedupeById([...runs.get(leader), ...cards]));
    runs.set(event, []);
  }
  return runs;
}

const dedupeById = (cards) => {
  const seen = new Set();
  return cards.filter((card) => {
    if (seen.has(card.instanceId)) return false;
    seen.add(card.instanceId);
    return true;
  });
};

const DRAW_EVENTS = ['cardsDrawn', 'openingHandDealt', 'mulliganTaken', 'bonusDrawAwarded', 'prizesTaken', 'prizeTaken'];

/**
 * Design 089: the cards each player takes out of a pile into the hand with no flight of their own —
 * a `cardMoved` deck / discard / Lost Zone → hand that no draw event and no deck reveal of the
 * batch names (a search that reveals nothing, a card recovered from the discard pile). Grouped by
 * player and pile: the group's first event maps to every card, the others to an empty list, so
 * each group flies in once.
 *
 * @param {object[]} events
 * @param {Map<object, {instanceId: *}[]>} [revealRuns] deckRevealRuns of the batch
 * @returns {Map<object, { source: string, cards: {instanceId: *}[] }>}
 */
export function pileToHandRuns(events, revealRuns = new Map()) {
  const runs = new Map();
  if (!Array.isArray(events)) return runs;
  const flown = new Set();
  for (const cards of revealRuns.values()) for (const card of cards) flown.add(card.instanceId);
  for (const event of events) {
    if (DRAW_EVENTS.includes(event?.type)) for (const card of drawnCards(event.cards)) flown.add(card.instanceId);
    for (const card of drawnCards(event?.drawn)) flown.add(card.instanceId);
  }
  const leaders = new Map();
  for (const event of events) {
    const moved =
      event?.type === 'cardMoved' &&
      event.to === 'hand' &&
      HAND_SOURCES.has(event.from) &&
      event.instanceId != null &&
      event.playerId != null &&
      !flown.has(event.instanceId);
    if (!moved) continue;
    flown.add(event.instanceId);
    const key = `${event.playerId}|${event.from}`;
    const leader = leaders.get(key);
    if (!leader) {
      leaders.set(key, event);
      runs.set(event, { source: event.from, cards: [{ instanceId: event.instanceId }] });
      continue;
    }
    runs.get(leader).cards.push({ instanceId: event.instanceId });
    runs.set(event, { source: event.from, cards: [] });
  }
  return runs;
}

/** Design 089: the cards a `cardMoved` of the batch flies into the deck or the Lost Zone. */
export function transitCardIds(events) {
  const ids = new Set();
  if (!Array.isArray(events)) return ids;
  for (const event of events) {
    if (event?.type === 'cardMoved' && pileTransitOf(event)) ids.add(event.instanceId);
  }
  return ids;
}

/**
 * Design 089: what each `specialConditionUpdated` changed on its card, as the `status` /
 * `status-clear` plans the pops play. The event carries the card's conditions after it
 * (`conditions`), or only the one it set (`condition`), or `condition: null` when it cleared them;
 * the change is read against the card's conditions before the batch (`before`, off the board) as
 * the batch's earlier events left them. A condition a `statusApplied` / `statusCleared` already
 * announced is not announced twice.
 *
 * @param {object[]} events
 * @param {Map<*, string[]>} [before] instanceId -> conditions before the batch
 * @returns {Map<object, object[]>} the event -> its plans (none for an event that changed nothing)
 */
export function conditionChanges(events, before = new Map()) {
  const changes = new Map();
  if (!Array.isArray(events)) return changes;
  const current = new Map();
  const conditionsOf = (instanceId) => {
    if (!current.has(instanceId)) current.set(instanceId, new Set(before.get(instanceId) ?? []));
    return current.get(instanceId);
  };
  for (const event of events) {
    if (event?.instanceId == null) continue;
    if (event.type === 'statusApplied' && event.condition) conditionsOf(event.instanceId).add(event.condition);
    else if (event.type === 'statusCleared' && event.condition) conditionsOf(event.instanceId).delete(event.condition);
    if (event.type !== 'specialConditionUpdated') continue;
    const had = conditionsOf(event.instanceId);
    const now = Array.isArray(event.conditions)
      ? new Set(event.conditions)
      : event.condition
        ? new Set([...had, event.condition])
        : new Set();
    const plan = (effect, condition) => ({ kind: 'fx', effect, user: null, instanceId: event.instanceId, condition });
    const plans = [
      ...[...had].filter((condition) => !now.has(condition)).map((condition) => plan('status-clear', condition)),
      ...[...now].filter((condition) => !had.has(condition)).map((condition) => plan('status', condition)),
    ];
    current.set(event.instanceId, now);
    if (plans.length > 0) changes.set(event, plans);
  }
  return changes;
}

const POWER_EVENTS = { gxAttackUsed: 'gx', vstarUsed: 'vstar' };

/**
 * Design 089: the attacks of the batch that spent the player's once-per-game GX attack or VSTAR
 * Power. The engine reports the spend right after `attackExecuted`; the attack's banner names it.
 *
 * @param {object[]} events
 * @returns {Map<object, 'gx'|'vstar'>} the `attackExecuted` -> its power
 */
export function attackPowers(events) {
  const powers = new Map();
  if (!Array.isArray(events)) return powers;
  let attack = null;
  for (const event of events) {
    if (event?.type === 'attackExecuted') attack = event;
    else if (event?.type === 'turnStarted' || event?.type === 'attackStarted') attack = null;
    else if (attack && Object.hasOwn(POWER_EVENTS, event?.type) && event.playerId === attack.playerId && event.attackName != null) {
      powers.set(attack, POWER_EVENTS[event.type]);
    }
  }
  return powers;
}

/**
 * Design 064: Pokémon knocked out by an effect rather than damage. A knockout counts when the
 * batch has no earlier `damageUpdated` for it and no `deferredKnockOut` (a marker resolving).
 *
 * @param {object[]} events
 * @returns {Set<number>} instanceIds
 */
export function effectKnockoutIds(events) {
  const ids = new Set();
  if (!Array.isArray(events)) return ids;
  const damaged = new Set();
  const deferred = new Set(events.filter((event) => event?.type === 'deferredKnockOut').map((event) => event.instanceId));
  for (const event of events) {
    if (event?.type === 'damageUpdated') damaged.add(event.instanceId);
    else if (event?.type === 'pokemonKnockedOut' && !damaged.has(event.instanceId) && !deferred.has(event.instanceId)) {
      ids.add(event.instanceId);
    }
  }
  return ids;
}

const DEAL_EVENTS = new Set(['openingHandDealt', 'mulliganTaken']);

// The opening deal's steps for each player: the shuffle, the hand, a redeal, a bonus draw, the Prizes.
const OPENING_DEAL_EVENTS = new Set(['deckShuffled', ...DEAL_EVENTS, 'bonusDrawAwarded', 'prizesSet']);

/**
 * Whether a batch is the opening deal: the one that deals the opening hands (setup.mjs setupGame).
 *
 * @param {object[]} events
 * @returns {boolean}
 */
export const isOpeningDealBatch = (events) =>
  Array.isArray(events) && events.some((event) => event?.type === 'openingHandDealt');

/**
 * The opening deal plays as one sequence, the same on both sides of the mat: each step is
 * `opening` (the opponent's hand holds until it has landed, as yours holds for its scene) and
 * `blocking` (the FX queue's flood budget never cuts it short, so the later steps never pile
 * onto one another).
 */
function withOpeningDeal(planned, event, openingDeal) {
  if (!openingDeal || !planned || !OPENING_DEAL_EVENTS.has(event?.type)) return planned;
  const tag = (plan) => (plan ? { ...plan, opening: true, blocking: true } : plan);
  return Array.isArray(planned) ? planned.map(tag) : tag(planned);
}

/**
 * Deals a later mulligan replaced (design 044): only each player's last deal in
 * a batch is animated, so a card kept through a redeal does not fly in twice.
 *
 * @param {object[]} events
 * @returns {Set<object>} the superseded deal events
 */
export function supersededDeals(events) {
  const superseded = new Set();
  if (!Array.isArray(events)) return superseded;
  const lastDeal = new Map();
  for (const event of events) {
    if (!DEAL_EVENTS.has(event?.type)) continue;
    const previous = lastDeal.get(event.playerId);
    if (previous) superseded.add(previous);
    lastDeal.set(event.playerId, event);
  }
  return superseded;
}

// Engine events that shuffle a player's deck outside a manual `zoneShuffled`.
const DECK_SHUFFLE_EVENTS = new Set(['deckShuffled', 'cardsShuffledIntoDeck', 'handShuffledIntoDeckAndDrawn']);

/**
 * The deck shuffles a batch animates, each mapped to its sound (design 064): a
 * `deckShuffled` whose next event for that player is their opening hand or
 * mulligan redeal sounds `shuffle-flight`; every other shuffle an effect makes
 * (a search, a hand shuffled back in) sounds `search-shuffle`. An effect that
 * reports one shuffle twice — the cards it put in, beside the `deckShuffled` —
 * animates once, on the `deckShuffled`.
 *
 * @param {object[]} events
 * @returns {Map<object, string>} shuffle event -> sound effect
 */
export function deckShuffles(events) {
  const sounds = new Map();
  if (!Array.isArray(events)) return sounds;
  const byPlayer = new Map();
  for (const event of events) {
    if (event?.playerId == null) continue;
    if (!byPlayer.has(event.playerId)) byPlayer.set(event.playerId, []);
    byPlayer.get(event.playerId).push(event);
  }
  for (const own of byPlayer.values()) {
    own.forEach((event, i) => {
      if (!DECK_SHUFFLE_EVENTS.has(event.type)) return;
      const next = own[i + 1];
      if (event.type === 'deckShuffled') {
        sounds.set(event, DEAL_EVENTS.has(next?.type) ? 'shuffle-flight' : 'search-shuffle');
        return;
      }
      if ([own[i - 1], next].some((neighbour) => neighbour?.type === 'deckShuffled')) return;
      sounds.set(event, 'search-shuffle');
    });
  }
  return sounds;
}

const singleFlipFace = (event) => {
  if (event?.type !== 'coinFlipped' || event.heads !== undefined) return null;
  const faces = coinFlipFaces(event);
  return faces.length === 1 ? faces[0] : null;
};

/**
 * Design 094: a role-swap Stadium flips each side's roles with its own `zoneRolesChanged`, emitted
 * one after the other. The batch's flips play as one scene (the world inverts for both players at
 * once): the first flip's entry lists every flip of the batch, each later one gets [] (it plans
 * nothing).
 * @param {object[]} events
 * @returns {Map<object, { playerId: string, swapped: boolean }[]>}
 */
export function zoneRoleFlips(events) {
  const flips = new Map();
  if (!Array.isArray(events)) return flips;
  const batch = events.filter((event) => event?.type === 'zoneRolesChanged' && event.playerId != null);
  if (batch.length === 0) return flips;
  flips.set(batch[0], batch.map((event) => ({ playerId: event.playerId, swapped: Boolean(event.swapped) })));
  for (const event of batch.slice(1)) flips.set(event, []);
  return flips;
}

/**
 * Design 094: the `zone-roles` scene for a batch's flips (zoneRoleFlips; without one, this event's
 * flip alone): `sides` lists each flipped side as `{ user, swapped }`, `swapped` is true when any
 * side's roles were exchanged (the world inverts; else it rights itself). Null for a later flip of
 * the batch or a flip of nobody the viewer knows.
 */
function zoneRolesPlan(event, selfPlayerId, roleFlips) {
  const flips = Array.isArray(roleFlips) ? roleFlips : [{ playerId: event.playerId, swapped: Boolean(event.swapped) }];
  const sides = flips
    .map((flip) => ({ user: sideOf(flip.playerId, selfPlayerId), swapped: flip.swapped }))
    .filter((side) => side.user != null);
  if (sides.length === 0) return null;
  return {
    kind: 'fx',
    effect: 'zone-roles',
    user: sideOf(event.playerId, selfPlayerId),
    swapped: sides.some((side) => side.swapped),
    sides,
  };
}

/**
 * Back-to-back single flips by one player for one source ("Flip 3 coins" emits
 * three `coinFlipped`) play as ONE ceremony, one toss after another: the first
 * event maps to every face in the run, the others to [] so they plan nothing.
 *
 * @param {object[]} events
 * @returns {Map<object, string[]>}
 */
export function coinFlipRuns(events) {
  const runs = new Map();
  if (!Array.isArray(events)) return runs;
  let leader = null;
  for (const event of events) {
    const face = singleFlipFace(event);
    if (face == null) {
      leader = null;
      continue;
    }
    const faces = leader && runs.get(leader);
    const joins =
      faces &&
      leader.playerId === event.playerId &&
      leader.source === event.source &&
      faces.length < MAX_CEREMONY_FLIPS;
    if (joins) {
      faces.push(face);
      runs.set(event, []);
      continue;
    }
    leader = event;
    runs.set(event, [face]);
  }
  return runs;
}

// What an attack does to the board: these play after its banner and scene, not before.
const ATTACK_HIT_EVENTS = new Set(['damageUpdated', 'pokemonKnockedOut', 'statusApplied']);
const ATTACK_SEGMENT_BOUNDS = new Set(['attackExecuted', 'turnStarted']);

// Design 089: everything an attack's effect can visibly do to the board. An attack with no hit
// plays before the first of these (a switch, a draw, an attach), not after it.
const ATTACK_CONSEQUENCE_EVENTS = new Set([
  ...ATTACK_HIT_EVENTS,
  'cardSwitched',
  'pokemonSwapped',
  'pokemonPromoted',
  'cardMoved',
  'zoneMoved',
  'cardsDiscarded',
  'cardsDrawn',
  'cardAttached',
  'pokemonEvolved',
  'pokemonDevolved',
  'statusCleared',
  'specialConditionUpdated',
  'deckShuffled',
  'cardsShuffledIntoDeck',
  'handShuffledIntoDeckAndDrawn',
  'zoneShuffledIntoDeck',
  'cardsRevealed',
  'damagePrevented',
  'koPrevented',
  'damageCountersPlaced',
  'cardsLostZoned',
  'cardsPutInDeck',
  'cardsMovedToDeck',
  'cardsMovedToDeckTop',
  'cardsMovedToDeckBottom',
  'prizesTaken',
  'prizeTaken',
  'prizesRevealed',
  'prizeSwapped',
]);

const isAttackConsequence = (event) => ATTACK_CONSEQUENCE_EVENTS.has(event?.type);

/**
 * The engine emits `attackExecuted` after everything the attack resolved, so in arrival order
 * the hit would land before the attack's banner and scene. Each attack is moved to just before
 * its first hit in the batch (coin flips that decided it still play first). Design 089: an attack
 * with no hit whose start is known (`attackStarted` in its segment, or `carried`: it started in an
 * earlier batch) is moved before its first other consequence, so a switch or a draw it causes
 * plays after it. What happened before `attackStarted` (Koga's Ninja Trick) is not the attack's
 * and stays ahead of it.
 *
 * @param {object[]} events
 * @param {{ carried?: boolean }} [options] `carried`: the batch's first segment continues an
 *   attack an earlier batch started
 * @returns {Map<object, object>} the event -> the `attackExecuted` to play before it
 */
export function attackLeads(events, { carried = false } = {}) {
  const leads = new Map();
  if (!Array.isArray(events)) return leads;
  let firstHit = null;
  let firstConsequence = null;
  let started = Boolean(carried);
  for (const event of events) {
    if (event?.type === 'attackExecuted') {
      const lead = firstHit ?? (started ? firstConsequence : null);
      if (lead) leads.set(lead, event);
    }
    if (ATTACK_SEGMENT_BOUNDS.has(event?.type)) {
      firstHit = null;
      firstConsequence = null;
      started = false;
    } else if (event?.type === 'attackStarted') {
      firstHit = null;
      firstConsequence = null;
      started = true;
    } else {
      if (!firstHit && ATTACK_HIT_EVENTS.has(event?.type)) firstHit = event;
      if (!firstConsequence && isAttackConsequence(event)) firstConsequence = event;
    }
  }
  return leads;
}

const isAmount = (value) => typeof value === 'number' && Number.isFinite(value);

/**
 * What a suspended attack dealt so far, for its early strike: `damage` to its defender and
 * `benchDealt` to every other card but the attacker. An event without `dealt` counts its total.
 */
const dealtSoFar = (segment, { attackerId, defenderId }) => {
  let damage = 0;
  let benchDealt = 0;
  for (const event of segment) {
    if (event?.type !== 'damageUpdated' || event.instanceId == null || event.instanceId === attackerId) continue;
    const amount = isAmount(event.dealt) ? event.dealt : isAmount(event.damage) ? event.damage : 0;
    if (!(amount > 0)) continue;
    if (event.instanceId === defenderId) damage += amount;
    else benchDealt += amount;
  }
  return { damage, benchDealt };
};

const openAttackOf = ({ playerId, attackerId, defenderId, attackName }) => ({
  playerId,
  attackerId: attackerId ?? null,
  defenderId: defenderId ?? null,
  attackName,
  played: false,
});

/**
 * Design 089: fits a batch's attacks to what the client should play.
 *
 * An attack whose effect asks a choice after its damage (switch with 1 of your Benched Pokémon)
 * suspends: this batch carries `attackStarted` and the hits, and `attackExecuted` arrives only
 * with the batch that resumes it, after the switch. Such a batch gets an early strike — a
 * synthetic `attackExecuted` (`early: true`) at its end, with what the attack dealt so far — so
 * the scene plays with its hits; the real `attackExecuted` that follows is left out (`skipped`).
 * An attack that started but did nothing yet (a choice before any effect) stays open and plays
 * with the batch that resumes it.
 *
 * @param {object[]} events
 * @param {{ playerId: *, attackerId: *, defenderId: *, attackName?: string, played: boolean }|null} [open]
 *   the attack an earlier batch left open
 * @returns {{ events: object[], skipped: Set<object>, carried: boolean,
 *   open: { playerId: *, attackerId: *, defenderId: *, attackName?: string, played: boolean }|null }}
 *   `events`: the batch as the segment readers (attackLeads, attackHitIds, attackStrikes,
 *   strikeKnockouts) should see it; `carried`: its first segment continues an unplayed open attack
 */
export function prepareAttackBatch(events, open = null) {
  const skipped = new Set();
  if (!Array.isArray(events)) return { events: [], skipped, carried: false, open: open ?? null };
  const carried = Boolean(open && !open.played);
  const prepared = [];
  let current = open ? { ...open } : null;
  let segment = [];
  let acted = false;
  for (const event of events) {
    const type = event?.type;
    if (type === 'attackExecuted') {
      if (current?.played && current.playerId === event.playerId) skipped.add(event);
      else prepared.push(event);
      current = null;
      segment = [];
      acted = false;
      continue;
    }
    prepared.push(event);
    if (type === 'turnStarted') {
      current = null;
      segment = [];
      acted = false;
    } else if (type === 'attackStarted') {
      // The engine emits one marker per attack, so a marker always opens a new one. An attack
      // left open by a batch whose end this client never saw (its connection dropped before the
      // `attackExecuted`, and a resync view carries no events) must not pass for the next attack:
      // that attack's real `attackExecuted` was skipped, and it played with no banner or scene.
      current = openAttackOf(event);
      segment = [];
      acted = false;
    } else {
      segment.push(event);
      if (isAttackConsequence(event)) acted = true;
    }
  }
  if (current && !current.played && acted) {
    prepared.push({
      type: 'attackExecuted',
      early: true,
      playerId: current.playerId,
      attackerId: current.attackerId,
      defenderId: current.defenderId,
      attackName: current.attackName,
      ...dealtSoFar(segment, current),
    });
    current = { ...current, played: true };
  }
  return { events: prepared, skipped, carried, open: current };
}

/**
 * Design 069: the cards each attack damaged — the `damageUpdated` events of its segment (the same
 * segment `attackLeads` uses), one entry per card in first-seen order with the last event's totals.
 * The attacker's own damage (recoil, a defender's on-damage Ability) is not a hit of the attack.
 *
 * @param {object[]} events
 * @returns {Map<object, {instanceId: *, damage?: number, dealt?: number, healed?: number}[]>}
 *   the `attackExecuted` event -> its hits
 */
export function attackHitIds(events) {
  const hits = new Map();
  if (!Array.isArray(events)) return hits;
  let segment = new Map();
  for (const event of events) {
    if (event?.type === 'attackExecuted') {
      hits.set(
        event,
        [...segment.values()].filter((hit) => event.attackerId == null || hit.instanceId !== event.attackerId)
      );
    }
    if (ATTACK_SEGMENT_BOUNDS.has(event?.type)) segment = new Map();
    else if (event?.type === 'damageUpdated' && event.instanceId != null) {
      segment.set(event.instanceId, mergeHit(segment.get(event.instanceId), event));
    }
  }
  return hits;
}

const STRIKE_HIT_EVENTS = new Set(['damageUpdated', 'pokemonKnockedOut']);

/**
 * Design 069: which attack each event belongs to. The attack's `fx` plans announce its contact;
 * its damage and knockout plans run after the queue held the attack until contact, so they find
 * that announcement through the attack event they share (combat.js keeps it per strike key).
 * The attacker's own damage and knockout (recoil, a defender's on-damage Ability) are not hits of
 * its attack, so they keep the plain impact-queue path.
 *
 * @param {object[]} events
 * @returns {Map<object, object>} an `attackExecuted`, or a damage / knockout of its segment ->
 *   that `attackExecuted`
 */
export function attackStrikes(events) {
  const strikes = new Map();
  if (!Array.isArray(events)) return strikes;
  let segment = [];
  for (const event of events) {
    if (event?.type === 'attackExecuted') {
      strikes.set(event, event);
      for (const hit of segment) {
        if (event.attackerId == null || hit.instanceId !== event.attackerId) strikes.set(hit, event);
      }
    }
    if (ATTACK_SEGMENT_BOUNDS.has(event?.type)) segment = [];
    else if (STRIKE_HIT_EVENTS.has(event?.type)) segment.push(event);
  }
  return strikes;
}

/**
 * Design 069: the engine Knocks Out a card as soon as its damage lands, so in a spread attack the
 * Active's knockout sits between the Bench hits — and its hold would push them past their ripple
 * times. Each attack's knockouts move to just after its last damage; `notLast` names every one but
 * the last of its attack (combat.js lets those hold nothing, the last holds for all).
 *
 * @param {object[]} events
 * @returns {{after: Map<object, object[]>, moved: Set<object>, notLast: Set<object>}} `after`: the
 *   attack's last `damageUpdated` -> the knockouts to play right after it; `moved`: those knockouts
 */
export function strikeKnockouts(events) {
  const after = new Map();
  const moved = new Set();
  const notLast = new Set();
  if (!Array.isArray(events)) return { after, moved, notLast };
  let segment = [];
  for (const event of events) {
    if (event?.type === 'attackExecuted') {
      const lastDamageAt = segment.findLastIndex((entry) => entry.type === 'damageUpdated');
      const knockouts = segment.filter((entry) => entry.type === 'pokemonKnockedOut');
      const early = knockouts.filter((knockout) => segment.indexOf(knockout) < lastDamageAt);
      if (early.length > 0) {
        after.set(segment[lastDamageAt], early);
        for (const knockout of early) moved.add(knockout);
      }
      const order = [...early, ...knockouts.filter((knockout) => !moved.has(knockout))];
      for (const knockout of order.slice(0, -1)) notLast.add(knockout);
    }
    if (ATTACK_SEGMENT_BOUNDS.has(event?.type)) segment = [];
    else if (STRIKE_HIT_EVENTS.has(event?.type)) segment.push(event);
  }
  return { after, moved, notLast };
}

/**
 * Design 089: a plan the FX queue dropped without running gives up what it was holding back. A
 * draw or reveal hid its cards when it was queued (they are already in the hand): they show now,
 * their backstop timer is cancelled and a Prize's fan sleeve is released; a knockout forgets the
 * snapshot kept for its scene; a role flip (design 094) releases the cue it held (`release`). Any
 * other plan held nothing.
 *
 * @param {object} plan
 * @param {{ show: (card: object) => void, clearTimer: (id: unknown) => void,
 *   forgetKnockout: (instanceId: *) => void }} deps
 */
export function settleDroppedPlan(plan, { show, clearTimer, forgetKnockout }) {
  if (!plan || typeof plan !== 'object') return;
  if (plan.kind === 'knockout') {
    forgetKnockout(plan.instanceId);
    return;
  }
  // Design 094: a flip's cue held for its scene snaps to the view.
  if (typeof plan.release === 'function') {
    if (plan.backstop != null) clearTimer(plan.backstop);
    plan.release();
    return;
  }
  // A draw holds `drawn`; a reveal and a Prize deal hold `held`.
  const cards = plan.kind === 'draw' ? plan.drawn : plan.held;
  if (!Array.isArray(cards)) return;
  if (plan.backstop != null) clearTimer(plan.backstop);
  for (const card of cards) {
    card?.from?.release?.();
    show(card);
  }
}

// A card hit twice in one attack (a clause, then a counter placement) is one hit: the last
// cumulative total, and `dealt` summed while every event names it (else the total decides).
const mergeHit = (previous, event) => {
  const hit = { instanceId: event.instanceId };
  if (isAmount(event.damage)) hit.damage = event.damage;
  else if (isAmount(previous?.damage)) hit.damage = previous.damage;
  const priorDealt = previous ? previous.dealt : 0;
  if (isAmount(event.dealt) && isAmount(priorDealt)) hit.dealt = priorDealt + event.dealt;
  if (event.weakness || previous?.weakness) hit.weakness = true;
  return hit;
};
