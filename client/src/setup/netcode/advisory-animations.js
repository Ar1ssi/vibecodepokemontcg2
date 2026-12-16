// Design 009 slice 5: thin DOM caller for advisoryAnimationPlan (pure plan in
// advisory-animations.mjs). Wired as the `onAdvisoryEvent` handler on
// `applyView` in socket-event-listeners.js, so both players — originator
// included — animate from the SAME server event: one source, no double-play.
import { systemState } from '../../state.js';
import { log } from '../../log/client-log.js';
import { fxSettleHoldMs } from '../board3d/board-rects.js';
import { rulesState } from '../../../../shared/engine/rules/rules-state.mjs';
import {
  advisoryAnimationPlan,
  attackLeads,
  attackPowers,
  conditionChanges,
  pileToHandRuns,
  transitCardIds,
  coinFlipRuns,
  deckShuffles,
  attackHitIds,
  attackStrikes,
  deckRevealRuns,
  effectKnockoutIds,
  drawnCards,
  isOpeningDealBatch,
  prepareAttackBatch,
  settleDroppedPlan,
  strikeKnockouts,
  supersededDeals,
  zoneRoleFlips,
} from './advisory-animations.mjs';
import {
  getAuthoritativeDeckCount,
  getAuthoritativeZoneArray,
  getCardRegistry,
} from './apply-view.js';
import { shouldAnimateMirror } from '../image-logic/draw-flight-predicate.mjs';
import { playShuffleFlight } from '../image-logic/shuffle-flight.js';
import { drawFlightsEndAt, hideForFlight, playDrawBatch, showAfterFlight, takePrizeHandoff } from '../image-logic/draw-flight.js';
import { cancelPendingKnockouts, captureKnockoutGhost, KO_START_BACKSTOP_MS, playKnockoutGhost } from '../image-logic/knockout-flight.js';
import { KNOCKOUT_DURATION_MS, knockoutStackIds } from '../image-logic/knockout-pose.mjs';
import { fxDisabled, motionReduced, rectForInstance } from '../image-logic/mat-fx.mjs';
import { onFxSettingsChanged } from '../image-logic/fx-settings.js';
import { sideOfUser } from './view-card-vocabulary.mjs';
import { playFx } from './mat-fx/index.js';
import { holdZoneRoles, zoneRolesStill } from './mat-fx/zone-roles.js';
import { prizeDealEndsAt } from './mat-fx/transit.js';
import { pinKnockoutOrigins, pinSlideOrigins, pinTransitOrigins } from './mat-fx/lifecycle.js';
import { claimSlidePin, dropSlidePins, releaseSlidePins } from './mat-fx/slide-pin-store.js';
import { pileOf } from './mat-fx/card-flight.js';
import { listConditions } from '../../../../shared/engine/rules/special-conditions.mjs';
import { afterHit, attackSceneEndsAt, knockoutHoldFor } from './mat-fx/combat.js';
import { seedDamageBaselines } from './mat-fx/damage-hit.mjs';
import { playDeckReveal } from './mat-fx/deck-reveal.js';
import { playFxSound } from './mat-fx/fx-audio.js';
import { createBoardEnvironmentQueue } from './mat-fx/board-environment-queue.mjs';
import { createFxQueue } from './mat-fx/fx-queue.mjs';
import { createHeldBackstop } from './mat-fx/held-backstop.mjs';
import { holdFor, turnBannerLead } from './mat-fx/fx-holds.mjs';
import { drawSceneHold } from './mat-fx/draw-scene.mjs';
import { flightSrcOf } from './mat-fx/card-flight.mjs';
import { captureOrigins, discardOrigins, knockoutStack, zoneCardIds } from './mat-fx/origins.mjs';
import { KO_SCENE_MS } from './mat-fx/ko-scene.mjs';
import { createChoiceGate, createKnockoutScenes, waitOutFlights } from './choice-gate.mjs';

// instanceId -> ghost, captured by handleBeforeApply (card still on board)
// and consumed by handleAdvisoryEvent's 'knockout' branch (card already
// gone from the DOM diff by then). Edge case 17: capture failure just means
// no entry lands here, so the plan's lookup falls through to a no-op.
const pendingKnockoutGhosts = new Map();

// Knockout scenes still playing, for the choice gate (choice-gate.mjs).
const knockoutScenes = createKnockoutScenes({
  landsMs: Math.max(KO_SCENE_MS, KNOCKOUT_DURATION_MS),
  startBackstopMs: KO_START_BACKSTOP_MS,
  setTimer: (fn, ms) => setTimeout(fn, ms),
  clearTimer: (id) => clearTimeout(id),
});

const shuffleZoneCount = (user, zoneId) => {
  const side = sideOfUser(user);
  return zoneId === 'deck'
    ? getAuthoritativeDeckCount(side)
    : getAuthoritativeZoneArray(side, zoneId).length;
};

// Deals a later mulligan replaced in the batch being applied (design 044).
let skippedDeals = new Set();
// Held cards show if this long passes with no plan started (held-backstop.mjs): their plan is stuck,
// not just queued behind a long chain. Covers the opening coin ceremony the deal waits behind.
const HELD_DRAW_BACKSTOP_MS = 9000;

/** Shows what a queued plan holds back if the queue stalls before the plan runs; `.cancel()` when it runs. */
const heldBackstop = (fire) =>
  createHeldBackstop({
    ms: HELD_DRAW_BACKSTOP_MS,
    progress: () => fxQueue.startedCount(),
    fire,
    schedule: (fn, ms) => setTimeout(fn, ms),
    cancel: (id) => clearTimeout(id),
  });
// Design 045: where each taken prize sat before the diff moved it to the hand.
let prizeSeats = new Map();
// Coin flips of the batch being applied, merged into one ceremony per run.
let coinRuns = new Map();
// The batch's deck shuffles that animate, each mapped to its sound (deckShuffles).
let shuffleSounds = new Map();
// Design 059: each player's deck → hand reveals in the batch, keyed by the reveal that plays them.
let revealRuns = new Map();
// Design 064: the batch being applied arrived before the opening Active placement finished.
let batchInSetup = false;
// The batch being applied is the opening deal (isOpeningDealBatch).
let batchDealsOpening = false;
// Design 064: the batch's knockouts no damage caused.
let effectKnockouts = new Set();
// The batch's attacks, keyed by the first hit each one plays ahead of (attackLeads).
let leadingAttacks = new Map();
let movedAttacks = new Set();
// Design 069: the cards each of the batch's attacks damaged (attackHitIds).
let attackHits = new Map();
// Design 069: the attack each of the batch's attacks, damages and knockouts belongs to.
let strikesOf = new Map();
// Design 069: each attack's knockouts, moved after its last damage (strikeKnockouts).
let strikeKos = { after: new Map(), moved: new Set(), notLast: new Set() };
// Design 089: the attack an earlier batch started and has not finished (prepareAttackBatch), and
// the batch's `attackExecuted` events whose attack already played with an earlier batch.
let openAttack = null;
let playedAttacks = new Set();
// Design 089: what each Special Condition update of the batch changed (conditionChanges), the
// cards each player takes out of a pile into the hand (pileToHandRuns), the cards a `cardMoved`
// flies into a pile (transitCardIds) and the batch's GX / VSTAR attacks (attackPowers).
let conditionPlansOf = new Map();
let handRuns = new Map();
let transitTaken = new Set();
let powersOf = new Map();
// Design 094: the batch's role flips, played as one scene (zoneRoleFlips).
let roleFlips = new Map();

// Design 089: each card's Special Conditions before this batch, for the cards whose conditions an
// event of the batch updates. Read off the board before the diff applies the new ones.
const conditionsBefore = (events, registry) =>
  new Map(
    events
      .filter((event) => event?.type === 'specialConditionUpdated' && event.instanceId != null)
      .map((event) => [event.instanceId, listConditions(registry.get(event.instanceId)?.card)])
  );

// Design 069: each damaged card's total before this batch, from its counter on the board (no
// counter = 0). Read before the diff applies the new totals.
const damageBaselinesBefore = (events, registry) =>
  events
    .filter((event) => event?.type === 'damageUpdated' && event.instanceId != null)
    .map((event) => ({ event, element: registry.get(event.instanceId)?.element }))
    .filter(({ element }) => element)
    .map(({ event, element }) => ({ instanceId: event.instanceId, damage: Number(element.dataset?.damage ?? 0) }));

const capturePrizeSeats = (events, registry, selfPlayerId) => {
  prizeSeats = new Map();
  for (const event of events) {
    if (event?.type !== 'prizesTaken' && event?.type !== 'prizeTaken') continue;
    const user = event.playerId === selfPlayerId ? 'self' : 'opp';
    for (const { instanceId } of drawnCards(event.cards)) {
      const element = registry.get(instanceId)?.element;
      const ghost = element && captureKnockoutGhost(user, element);
      if (ghost) prizeSeats.set(instanceId, { rect: ghost.rect, turn: ghost.turn || 0 });
    }
  }
};

// A taken prize starts at its fan sleeve, else where it sat on the mat.
const prizeStartOf = (instanceId) => {
  const seat = prizeSeats.get(instanceId) || null;
  prizeSeats.delete(instanceId);
  return takePrizeHandoff(instanceId) || seat;
};

// Design 089: a card taken out of the discard pile or the Lost Zone starts its flight there.
const pileStartOf = (plan) => (plan.source === 'discard' || plan.source === 'lostZone' ? pileOf(plan.user, plan.source) : null);

/** The registry cards `ids` that are on the board now, as the flights' hide/show handles. */
const heldCards = (ids) => {
  const registry = getCardRegistry();
  return ids
    .map((instanceId) => ({ instanceId, record: registry.get(instanceId) }))
    .filter(({ record }) => record?.element?.isConnected)
    .map(({ instanceId, record }) => ({ instanceId, image: record.element, wrapper: record.holoCard?.wrapper }));
};

/**
 * Design 089: cards a queued plan will fly onto the board are already in their slots. They are
 * hidden until the plan runs (the Prize cards until their deal, a Pokémon put into play from the
 * deck until its flight); the backstop shows them if it never does.
 */
const holdUntilFlown = (plan, ids) => {
  if (fxDisabled() || motionReduced()) return { ...plan, held: [] };
  const held = heldCards(ids);
  held.forEach(hideForFlight);
  const backstop = heldBackstop(() => held.forEach(showAfterFlight));
  return { ...plan, held, backstop };
};

const FLOWN_ENTRY_SOURCES = new Set(['deck', 'discard']);

/**
 * Design 044: the drawn cards are in the hand as soon as the view applies.
 * Hide them now, so they do not show while earlier effects play; they fly in
 * when their plan runs. Cards no longer in the hand (a mulligan put them back)
 * are left out.
 */
const holdDrawnCards = (plan) => {
  const registry = getCardRegistry();
  const drawn = [];
  for (const { instanceId } of plan.cards) {
    const record = registry.get(instanceId);
    if (!record?.element?.isConnected || record.zone !== 'hand') continue;
    drawn.push({
      image: record.element,
      wrapper: record.holoCard?.wrapper,
      redacted: !!record.isRedacted,
      from: plan.source === 'prizes' ? prizeStartOf(instanceId) : pileStartOf(plan),
    });
  }
  drawn.forEach(hideForFlight);
  const backstop = heldBackstop(() => {
    for (const card of drawn) {
      card.from?.release?.();
      showAfterFlight(card);
    }
  });
  return { ...plan, drawn, backstop };
};

// Your own draw holds the queue for its scene; the opponent's flies alongside, except their
// opening hand: a step of the deal like yours, it holds until its last card has landed.
const playDrawPlan = (plan) => {
  plan.backstop?.cancel();
  const played = playDrawBatch(plan.user, plan.drawn || []);
  if (plan.user === 'self') return drawSceneHold(played);
  if (!plan.opening || played === 0) return 0;
  return Math.max(0, drawFlightsEndAt(plan.user) - performance.now());
};

// Design 059: the reveal is a mat effect like the Trainer preview it reuses, so it
// is skipped with effects off or reduced motion and the cards simply show.
const revealSceneAllowed = () => !fxDisabled() && !motionReduced();

/**
 * Design 059: the revealed cards are in the hand as soon as the view applies. Hide
 * them now, so they do not show while earlier effects play; they fly in when their
 * plan runs. A card no longer in the hand is left out. The art is the event's
 * (the opponent's hand shows only their sleeve), else the card's own face.
 */
const holdRevealedCards = (plan) => {
  const registry = getCardRegistry();
  const held = [];
  for (const { instanceId, src } of plan.cards) {
    const record = registry.get(instanceId);
    if (!record?.element?.isConnected || record.zone !== 'hand') continue;
    const redacted = !!record.isRedacted;
    const ownFace = redacted ? null : record.element.currentSrc || record.element.src || null;
    held.push({ image: record.element, wrapper: record.holoCard?.wrapper, redacted, faceSrc: src || ownFace });
  }
  if (!revealSceneAllowed()) return { ...plan, held };
  held.forEach(hideForFlight);
  const backstop = heldBackstop(() => held.forEach(showAfterFlight));
  return { ...plan, held, backstop };
};

// Sound for a plan that never reaches the fx dispatcher. Audio is best-effort: it never breaks the plan.
const soundPlan = (plan) => {
  try {
    playFxSound(plan);
  } catch (err) {
    log.warn('fx', 'sound.failed', { effect: plan.effect, message: String(err?.message ?? err) });
  }
};

const playRevealSound = (user) => soundPlan({ effect: 'deck-reveal', user });

// Sound follows the dispatcher's rule: off with effects off, on under reduced motion;
// with the scene it plays as the cards leave the deck.
const playRevealPlan = (plan) => {
  plan.backstop?.cancel();
  const held = plan.held || [];
  if (held.length === 0 || fxDisabled()) {
    held.forEach(showAfterFlight);
    return 0;
  }
  if (motionReduced()) {
    playRevealSound(plan.user);
    held.forEach(showAfterFlight);
    return 0;
  }
  held.forEach(hideForFlight);
  try {
    return playDeckReveal(plan.user, held, showAfterFlight, { onStart: () => playRevealSound(plan.user) });
  } catch (err) {
    log.warn('fx', 'deck-reveal.failed', { message: String(err?.message ?? err) });
    held.forEach(showAfterFlight);
    return 0;
  }
};

/**
 * Called by apply-view.js's `onBeforeApply` hook, BEFORE the DOM diff removes
 * any knocked-out card. Captures a ghost snapshot (rect + image src) for each
 * `pokemonKnockedOut` event while the real card element still exists, keyed
 * by instanceId for `handleAdvisoryEvent`'s later 'knockout' branch to find.
 *
 * @param {object[]} events
 * @param {string|null} selfPlayerId
 */
export function handleBeforeApply(events, selfPlayerId) {
  skippedDeals = supersededDeals(events);
  coinRuns = coinFlipRuns(events);
  shuffleSounds = deckShuffles(events);
  revealRuns = deckRevealRuns(events);
  batchInSetup = !rulesState.startingActiveDone;
  batchDealsOpening = isOpeningDealBatch(events);
  effectKnockouts = effectKnockoutIds(events);
  // Design 089: a suspended attack plays with its first hits; the batch's segment readers see
  // the batch with that early strike in it and without an attack that already played.
  const attackBatch = prepareAttackBatch(events, openAttack);
  openAttack = attackBatch.open;
  playedAttacks = attackBatch.skipped;
  leadingAttacks = attackLeads(attackBatch.events, { carried: attackBatch.carried });
  movedAttacks = new Set(leadingAttacks.values());
  attackHits = attackHitIds(attackBatch.events);
  strikesOf = attackStrikes(attackBatch.events);
  strikeKos = strikeKnockouts(attackBatch.events);
  powersOf = attackPowers(attackBatch.events);
  handRuns = pileToHandRuns(events, revealRuns);
  transitTaken = transitCardIds(events);
  roleFlips = zoneRoleFlips(events);
  conditionPlansOf = new Map();
  if (!Array.isArray(events) || selfPlayerId == null) return;
  // Design 074 §D6: on the 3D board the batch's effects start once its moved cards have landed.
  holdFxQueue(fxSettleHoldMs(events));
  const registry = getCardRegistry();
  seedDamageBaselines(damageBaselinesBefore(events, registry));
  capturePrizeSeats(events, registry, selfPlayerId);
  conditionPlansOf = conditionChanges(events, conditionsBefore(events, registry));
  for (const event of events) {
    if (!event || event.type !== 'pokemonKnockedOut' || event.instanceId == null) continue;
    // Design 042: the card drawn on top (an evolution sits over its Basic),
    // plus the cards it goes down with, which fan out and fly with it.
    const { shown, rest } = knockoutStack(registry, event.instanceId);
    if (!shown?.element) continue;
    const user = event.playerId === selfPlayerId ? 'self' : 'opp';
    const ghost = captureKnockoutGhost(user, shown.element);
    if (!ghost) continue;
    // The ids let the knockout scene fly each card's own mesh on the 3D board (design 074 H1).
    const attached = rest
      .map((member) => ({ src: flightSrcOf(member.element), instanceId: member.card?.instanceId }))
      .filter((a) => a.src);
    pendingKnockoutGhosts.set(event.instanceId, { ...ghost, attached, instanceId: shown.card?.instanceId });
  }
  if (!fxDisabled() && !motionReduced()) {
    captureOrigins(
      events,
      registry,
      captureKnockoutGhost,
      (event) => (event.playerId === selfPlayerId ? 'self' : 'opp'),
      (instanceId) => rectForInstance(instanceId, registry)
    );
    pinSlideOrigins(events, registry);
    pinKnockoutOrigins(events, registry);
    pinTransitOrigins(events, registry, (event) => (event.playerId === selfPlayerId ? 'self' : 'opp'));
    // The batch's plans are queued after this hook returns. Asked now, an idle queue would
    // answer at once and drop the pins before the scenes they wait for (design 089).
    queueMicrotask(() => fxQueue.whenIdle().then(releaseSlidePins));
  }
}

/**
 * Plays one plan and returns its choreography hold in ms (design 024). Every
 * plan kind goes through here, not just `fx`, so a batch that mixes a lunge, a
 * damage pop and a knockout still plays in the order the engine emitted it.
 *
 * @param {object} plan
 * @returns {number}
 */
function runPlan(plan) {
  if (plan.kind === 'shuffle') {
    const hold = playShuffleFlight(plan.user, plan.zoneId, shuffleZoneCount(plan.user, plan.zoneId));
    soundPlan({ effect: plan.sound || 'shuffle-flight', user: plan.user });
    return hold;
  }
  if (plan.kind === 'draw') return playDrawPlan(plan);
  if (plan.kind === 'reveal') return playRevealPlan(plan);
  if (plan.kind === 'knockout') {
    const ghost = pendingKnockoutGhosts.get(plan.instanceId);
    pendingKnockoutGhosts.delete(plan.instanceId);
    soundPlan({ effect: 'knockout', user: plan.user, ruleBoxes: plan.ruleBoxes, effectKo: plan.effectKo });
    if (!ghost) return 0;
    // Design 089: the scene starts on its hit, which may come after the queue has gone idle; its
    // cards stay pinned until it takes them.
    knockoutStackIds(ghost).forEach(claimSlidePin);
    const sceneStarted = knockoutScenes.track();
    // Design 069: a knockout lands on its own card's hit (a ripple hit lands after the contact).
    playKnockoutGhost(ghost, {
      deferStart: (start) =>
        afterHit(plan, () => {
          start();
          sceneStarted();
        }),
    });
    return knockoutHoldFor(plan, holdFor('knockout'));
  }
  if (plan.kind === 'fx') {
    // FX switched off after the flip was queued: no scene will play, so the cue it holds lands now.
    if (plan.effect === 'zone-roles' && fxDisabled()) zoneRolesStill(plan);
    return playFx(plan);
  }
  if (plan.kind === 'wait') return plan.ms;
  if (plan.kind === 'board-environment') return boardEnvironments.run(plan);
  return 0;
}

// Cosmetic only: board state is already applied when plans arrive here, so the
// queue never gates input or rendering. `setTimeout` is injected rather than
// called inside fx-queue.mjs so the queue stays testable on a fake clock.
const fxQueue = createFxQueue({
  run: runPlan,
  schedule: (fn, ms) => setTimeout(fn, ms),
  cancel: (id) => clearTimeout(id),
  leadIn: (plan) => turnBannerLead(plan, attackSceneEndsAt(), performance.now()),
  onDrop: (plan) =>
    settleDroppedPlan(plan, {
      show: showAfterFlight,
      clearTimer: (backstop) => backstop?.cancel?.(),
      forgetKnockout: (instanceId) => pendingKnockoutGhosts.delete(instanceId),
    }),
  onEvent: ({ type, plan, hold, pending, dropped }) =>
    log.debug('fx', type, {
      effect: plan?.effect ?? plan?.kind ?? null,
      instanceId: plan?.instanceId ?? null,
      hold: hold ?? null,
      pending: pending ?? null,
      dropped: dropped ?? null,
    }),
});

/** False during catch-up replay or in a hidden tab (edge cases 5, 6): plans are dropped, not queued. */
const mirrorMayAnimate = () =>
  shouldAnimateMirror({
    syncReplaying: !!systemState.syncReplaying,
    isCatchingUp: !!systemState.isCatchingUp,
    hidden: typeof document !== 'undefined' && !!document.hidden,
  });

// Design 077: Stadium board changes wait in the queue; every clear settles the ones it drops.
const boardEnvironments = createBoardEnvironmentQueue({
  push: (plan) => fxQueue.push(plan),
  clear: () => fxQueue.clear(),
  mayAnimate: () => !fxDisabled() && mirrorMayAnimate(),
});
const clearFxQueue = () => boardEnvironments.clear();

/**
 * Design 077: queues a Stadium board's change (board3d.js, after the view set its target) so it
 * plays after the Stadium card's own play; settles at once when it may not animate.
 *
 * @param {{ play: () => number, settle: () => void }} transition
 */
export function queueBoardEnvironment(transition) {
  boardEnvironments.queue(transition);
}

// Two ways choreography must stop mid-chain (edge 11):
// turning effects off — the dispatcher would skip each remaining plan anyway,
// but the queue would keep ticking timers to do it — and a restart or a player
// leaving, where the plans describe a board that no longer exists.
onFxSettingsChanged((settings) => {
  if (settings.fxOff) clearFxQueue();
});

if (typeof document !== 'undefined') {
  document.addEventListener('game-restarted', () => {
    openAttack = null;
    clearFxQueue();
    // Design 089 edge 10: no scene of the old game is coming for the cards it pinned.
    cancelPendingKnockouts();
    dropSlidePins();
  });
  // Design 073: what arrives while the deck boxes deal plays after them.
  document.addEventListener('opening-deal-started', (event) => holdFxQueue(event.detail?.ms));
}

/**
 * Holds the FX queue for `ms` while something outside it covers the board (the
 * opening coin ceremony), so the plans that arrive meanwhile — the opening deal —
 * play after it instead of under it.
 *
 * @param {number} ms
 */
export function holdFxQueue(ms) {
  if (!(ms > 0)) return;
  fxQueue.push({ kind: 'wait', ms, blocking: true });
}

/**
 * Holds the FX queue until `promise` settles: the opening coin ceremony, whose real end depends on
 * its renderer loading, so the deal queued behind it never plays under the coin.
 *
 * @param {Promise<unknown>} promise
 */
export function holdFxQueueUntil(promise) {
  if (typeof promise?.then !== 'function') return;
  fxQueue.push({ kind: 'gate', until: promise, blocking: true });
}

/**
 * Resolves once every queued effect has played out its hold and its cards have landed (the
 * opening deal, so the Starting Active picker opens after it instead of over it). Holds end
 * before the last flight does: the opponent's draw holds nothing, your draw skips its last
 * drop, the Prize deal ends at 60% of its last card. The backstop keeps a caller
 * that gates input on this from waiting forever: it fires only after HELD_DRAW_BACKSTOP_MS
 * in which no plan started, so a long chain that is still moving is waited out.
 *
 * @returns {Promise<void>}
 */
export function whenFxQueueIdle() {
  const queueIdle = new Promise((resolve) => {
    const backstop = heldBackstop(resolve);
    fxQueue.whenIdle().then(() => {
      backstop.cancel();
      resolve();
    });
  });
  return queueIdle.then(() =>
    waitOutFlights({
      endsAt: () => Math.max(drawFlightsEndAt(), prizeDealEndsAt()),
      now: () => performance.now(),
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    })
  );
}

const waitForChoiceTurn = createChoiceGate({
  queueIdle: () => fxQueue.whenIdle(),
  knockoutScenes: knockoutScenes.playing,
  attackSceneEndsAt,
  now: () => performance.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  onError: (error) => log.warn('fx', 'choice-gate.waiter_failed', { message: String(error?.message ?? error) }),
});

/**
 * Resolves when a pending choice that just arrived may open its picker (choice-gate.mjs): once
 * the batch's effects have played. With effects off or the tab hidden nothing plays, so at once.
 * Injected into applyView as `whenChoiceMayOpen`.
 *
 * @returns {Promise<void>}
 */
export function whenChoiceMayOpen() {
  const hidden = typeof document !== 'undefined' && !!document.hidden;
  return fxDisabled() || hidden ? Promise.resolve() : waitForChoiceTurn();
}

/**
 * Queue depth and plans started so far, for the log export snapshot (design 088 §6).
 *
 * @returns {{ pending: number, started: number }}
 */
export function fxQueueStats() {
  return { pending: fxQueue.pending(), started: fxQueue.startedCount() };
}

/**
 * Handles one server advisory event: builds the plan (pure), then — unless
 * catch-up replay or a hidden tab (edge cases 5, 6) — queues the animation.
 * An event may produce several plans (an attack is a banner then a lunge);
 * they are queued in order. An attack is queued ahead of the hits it caused,
 * which the engine emits before it (attackLeads).
 *
 * @param {object} event
 * @param {string|null} selfPlayerId
 */
export function handleAdvisoryEvent(event, selfPlayerId) {
  if (movedAttacks.has(event) || strikeKos.moved.has(event) || playedAttacks.has(event)) return;
  const attack = leadingAttacks.get(event);
  if (attack) queueEvent(attack, selfPlayerId);
  queueEvent(event, selfPlayerId);
  for (const knockout of strikeKos.after.get(event) ?? []) queueEvent(knockout, selfPlayerId);
}

function queueEvent(event, selfPlayerId) {
  if (skippedDeals.has(event)) return;
  const planned = advisoryAnimationPlan(event, selfPlayerId, coinRuns.get(event), {
    shuffleSound: shuffleSounds.get(event),
    revealRun: revealRuns.get(event),
    setup: batchInSetup,
    openingDeal: batchDealsOpening,
    effectKo: effectKnockouts,
    hits: attackHits.get(event) ?? null,
    strike: strikesOf.get(event) ?? null,
    moreKnockouts: strikeKos.notLast.has(event),
    conditionPlans: conditionPlansOf.get(event) ?? null,
    handRun: handRuns.get(event) ?? null,
    transitTaken,
    power: powersOf.get(event) ?? null,
    roleFlips: roleFlips.get(event) ?? null,
  });
  if (!planned) return;
  const plans = Array.isArray(planned) ? planned : [planned];
  if (plans.length === 0) return;

  if (!mirrorMayAnimate()) {
    for (const plan of plans) {
      if (plan.kind === 'knockout') pendingKnockoutGhosts.delete(plan.instanceId);
    }
    // Once per EVENT: a fanned-out event's plans all share the same origins.
    if (plans.some((plan) => plan.kind === 'fx')) discardOrigins(event);
    clearFxQueue();
    return;
  }

  for (const plan of plans) {
    const queued = queuedPlan(plan);
    // Design 094: the world inverts once the Stadium's board has revealed, which board3d.js queues
    // on `board-view-applied`, after this batch's events: the flip waits for the applyView to return.
    if (plan.effect === 'zone-roles') queueMicrotask(() => fxQueue.push(queued));
    else fxQueue.push(queued);
  }
}

// Cards a plan flies into the hand are hidden from the moment it is queued.
const queuedPlan = (plan) => {
  if (plan.kind === 'draw') return holdDrawnCards(plan);
  if (plan.kind === 'reveal') return holdRevealedCards(plan);
  if (plan.kind !== 'fx') return plan;
  // Design 089: the Prize cards wait hidden for their deal; so does a Pokémon that flies in from a pile.
  if (plan.effect === 'prizes-set' && plan.user) {
    return holdUntilFlown(plan, zoneCardIds(getCardRegistry(), plan.user, 'prizes'));
  }
  if (plan.effect === 'enter' && FLOWN_ENTRY_SOURCES.has(plan.from)) return holdUntilFlown(plan, [plan.instanceId]);
  // Design 094: the swapped-zones cue keeps what it showed until the flip's scene plays.
  if (plan.effect === 'zone-roles' && !fxDisabled() && !motionReduced()) return holdZoneRoles(plan, heldBackstop);
  return plan;
};
