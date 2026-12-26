/**
 * @file Resumable Pokémon ability executor for server-authoritative netcode (Slice 6).
 * Handles activated once-per-turn abilities, step planning, and choice resumption.
 */

import { findCard } from '../state.mjs';
import { parseAbility, rewriteLegacyPowerWording, automaticEvolveSteps } from '../rules/abilities.mjs';
import { abilityLocksNextTurn, abilityNameLimitKeyFor, cardAbilityText } from '../rules/ability-executors.mjs';
import { planAbilitySteps } from '../rules/ability-step-plan.mjs';
import { parseAbilityEffectSteps, resolveCoinGates } from '../rules/attack-steps.mjs';
import { executeSteps, isExecutableStepType } from './executor.mjs';
import { flipCoin } from '../rng.mjs';
import { parseTimedAbilityEffect, addAbilityEffect } from '../rules/ability-effects.mjs';
import { drawCards } from './trainer-steps.mjs';
import { isAbilitySuppressed, sideContextFor } from '../rules/ability-combat.mjs';
import { prizesTakenBy } from '../formats.mjs';

/**
 * Executes a Pokemon ability or resumes a suspended ability choice.
 *
 * @param {object} draft Cloned GameState
 * @param {object} params
 * @param {object} params.card
 * @param {number} [params.abilityIndex=0]
 * @param {string} params.playerId
 * @param {object} params.activeRng
 * @param {Array} [params.events=[]]
 * @param {Array<number>|null} [params.selection=null]
 * @param {object|null} [params.resumeToken=null]
 * @param {number|null} [params.targetInstanceId=null] The Pokémon a self-attach card was
 *   dropped onto (Charjabug Battery): its attach step skips the target prompt.
 * @returns {{ pendingChoice: object|null, completed: boolean }}
 */
export function executeAbility(draft, {
  card,
  abilityIndex = 0,
  playerId,
  activeRng,
  events = [],
  selection = null,
  resumeToken = null,
  targetInstanceId = null,
  forceEndsTurn = false,
}) {
  const actingPlayerId = resumeToken?.initiatorPlayerId || playerId;
  const player = draft.players[actingPlayerId];
  if (!player) return { pendingChoice: null, completed: true };

  if (resumeToken) {
    // Resuming suspended ability step
    const steps = resumeToken.steps || [];
    const stepIndex = resumeToken.stepIndex || 0;
    const budget = { count: resumeToken.budgetCount || 0 };

    const result = executeSteps(draft, {
      steps,
      fromStepIndex: stepIndex,
      effectType: 'ability',
      sourceCard: card,
      playerId: actingPlayerId,
      activeRng,
      events,
      selection,
      context: resumeToken?.context || {},
      budget,
    });

    if (result.pendingChoice) {
      draft.pendingChoice = result.pendingChoice;
      return result;
    }

    draft.pendingChoice = null;
    // The ability was spent when its first choice opened.
    return { pendingChoice: null, completed: true, turnEnds: Boolean(result.turnEnds) || !!resumeToken?.context?.abilityEndsTurn };
  }

  // Do not spend the once-per-turn ability before we know it has anything to do:
  // `actionableSteps.length === 0` means the parser found only non-interactive
  // steps, and an all-`effectStepSkipped` completion means the effect's own
  // precondition failed (no damaged Pokémon to heal, empty Bench to switch).
  // Marking up front consumed the ability with no effect and locked out a retry.
  const markUsed = () => {
    // "As often as you like during your turn" is never spent; it is still announced.
    if (!isRepeatableAbility(text)) spendAbility();
    applyTimedAbilityEffects(draft, { card, text, playerId });
    events.push({
      type: 'abilityUsed',
      instanceId: card.instanceId,
      name: card.name,
      playerId,
    });
  };
  const spendAbility = () => {
    // A card the ability moved out of play (Stance Change's old Aegislash) keeps no marker;
    // advanceTurn only resets in-play cards.
    const zoneAfter = findCard(draft, card.instanceId)?.zoneId;
    if (zoneAfter === 'active' || zoneAfter === 'bench') card.abilityUsed = true;
    if (!player.flags) player.flags = {};
    if (!player.flags.abilitiesUsed) player.flags.abilitiesUsed = {};
    // instanceId first: two Pokémon sharing a name must not share one used-flag
    // slot, or using one blocks the other's separate ability (I48).
    player.flags.abilitiesUsed[card.instanceId != null ? card.instanceId : card.name] = true;
    // "You can't use more than 1 Quick Search Ability each turn": a second copy is spent too,
    // including when this one left play (Dudunsparce).
    const limitKey = abilityNameLimitKeyFor(card, abilityIndex);
    if (limitKey) player.flags.abilitiesUsed[limitKey] = true;
    // Turn numbers count both players' turns, so this player's next turn is two on.
    if (abilityLocksNextTurn(text)) card.abilityLockedTurn = (draft.turn?.number || 0) + 2;
  };

  const ability = card.abilities?.[abilityIndex];
  const text = typeof ability === 'string'
    ? ability
    : ability?.text || card.abilityText || card.text || card.effect || '';
  // An Evolution that ends the turn as it evolves (Primal Reversion, Mega) runs its put-into-play Ability first
  // and the turn ends when that Ability has resolved, whatever it did (reduce/attach.mjs).
  const endsTurn = abilityEndsTurn(text) || forceEndsTurn;
  const plan = resolveAbilitySteps(text, { selfName: card.name });
  let actionableSteps = plan.steps;
  const holderZone = plan.holderZone;

  if (plan.source === 'template') {
    const zone = findCard(draft, card.instanceId)?.zoneId;
    if (holderZone && zone !== holderZone) {
      events.push({ type: 'effectStepSkipped', reason: `holder_not_${holderZone}`, step: 'ability' });
      draft.pendingChoice = null;
      return { pendingChoice: null, completed: true, ...(forceEndsTurn ? { turnEnds: true } : {}) };
    }
    // A bonus sentence for one spot ("If this Pokémon is in the Active Spot, draw 1 more card").
    actionableSteps = actionableSteps.filter((step) => !step.whenHolder || step.whenHolder === zone);
    let flip = { coin: null, headsCount: 0 };
    if (actionableSteps.some((step) => step.gate || step.perHeads)) {
      const face = flipCoin(activeRng);
      events.push({ type: 'coinFlipped', playerId, face });
      flip = { coin: face, headsCount: face === 'heads' ? 1 : 0 };
    }
    actionableSteps = resolveCoinGates(actionableSteps, flip);
    if (actionableSteps.length === 0) {
      // Tails on a heads-only effect: the flip was the Ability's use.
      markUsed();
      draft.pendingChoice = null;
      return { pendingChoice: null, completed: true, turnEnds: endsTurn };
    }
  } else if (isHeadsGatedAbility(text, actionableSteps)) {
    // "Flip a coin. If heads, …": the flip is the ability's use; tails spends it with no effect.
    const face = flipCoin(activeRng);
    events.push({ type: 'coinFlipped', playerId, face });
    if (face === 'tails') {
      markUsed();
      draft.pendingChoice = null;
      return { pendingChoice: null, completed: true, turnEnds: endsTurn };
    }
  }

  // A pure timed-effect Ability (Espathra Stance, Shield Star) parses to no
  // executable steps — at most a whenPlayedAbility trigger — so using it IS the
  // effect (design 075 slice 3).
  const onlyTriggerSteps =
    actionableSteps.length > 0 &&
    actionableSteps.every((step) => step.type === 'whenPlayedAbility');
  if (
    (actionableSteps.length === 0 || onlyTriggerSteps) &&
    parseTimedAbilityEffect(text)
  ) {
    markUsed();
    draft.pendingChoice = null;
    return { pendingChoice: null, completed: true, turnEnds: endsTurn };
  }

  if (actionableSteps.length === 0) {
    draft.pendingChoice = null;
    return { pendingChoice: null, completed: true, ...(forceEndsTurn ? { turnEnds: true } : {}) };
  }
  if (targetInstanceId != null) {
    actionableSteps = actionableSteps.map((step) =>
      SELF_ATTACH_STEPS.has(step.type) ? { ...step, targetId: targetInstanceId } : step
    );
  }

  const eventsBefore = events.length;
  const result = executeSteps(draft, {
    steps: actionableSteps,
    fromStepIndex: 0,
    effectType: 'ability',
    sourceCard: card,
    playerId,
    activeRng,
    events,
    // Design 059: the Ability's own text decides whether the cards it takes are revealed.
    context: { abilityEndsTurn: endsTurn, effectText: text },
  });

  if (result.pendingChoice) {
    // The ability is in progress (choice pending); it counts as used so a second
    // command cannot start it again while the choice is outstanding.
    markUsed();
    draft.pendingChoice = result.pendingChoice;
    return result;
  }

  const newEvents = events.slice(eventsBefore);
  const skippedOnly =
    newEvents.length > 0 &&
    newEvents.every(
      (e) => e.type === 'effectStepSkipped' || e.type === 'effectLoopAborted'
    );
  if (!skippedOnly) markUsed();

  draft.pendingChoice = null;
  return { pendingChoice: null, completed: true, turnEnds: Boolean(result.turnEnds) || (endsTurn && (!skippedOnly || forceEndsTurn)) };
}

/**
 * Runs an evolve-played Ability that has no "you may" (automaticEvolveSteps) as the evolve lands.
 * Activation is blocked for these (ability-combat abilityActivationBlockReason), so it runs once.
 */
const COMES_INTO_PLAY_DRAW = /when this pok[eé]mon comes into play, draw (\d+) cards? for each prize card your opponent has taken/;
const ONCE_PER_GAME_LIMIT = /you can't use more than one ([^.]+?) per game/;

/** The cards-per-Prize count of a "When this Pokémon comes into play, draw N cards for each Prize …" Ability, else 0. */
export function comesIntoPlayDrawCount(text) {
  const m = COMES_INTO_PLAY_DRAW.exec(String(text || '').toLowerCase().replace(/[‘’]/g, "'"));
  return m ? Number(m[1]) : 0;
}

/**
 * Mega Slowbro ex Slow Start (customhb-1292): "When this Pokémon comes into play, draw 2 cards for each Prize card your
 * opponent has taken. You can't use more than one Slow Start per game." Runs as it enters play: played to the Bench
 * from the hand, or evolved into. The per-game limit is spent by a draw that happened and lives on `player.oncePerGame`.
 */
export function applyComesIntoPlayDraw(draft, { card, playerId, events }) {
  const text = String(cardAbilityText(card) || '').toLowerCase().replace(/[‘’]/g, "'");
  const perPrize = comesIntoPlayDrawCount(text);
  const player = draft.players?.[playerId];
  if (!perPrize || !player) return;
  // Setup placements are not the card coming into play during the game; a locked Ability does nothing.
  if (draft.turn?.phase === 'setup' || !(Number(draft.turn?.number) >= 1)) return;
  if (isAbilitySuppressed(card, sideContextFor(draft, playerId))) return;
  const limitName = ONCE_PER_GAME_LIMIT.exec(text)?.[1];
  if (limitName && player.oncePerGame?.abilitiesUsed?.[limitName]) return;
  const opponent = Object.values(draft.players).find((p) => p.playerId !== playerId);
  const taken = prizesTakenBy(opponent);
  if (!(taken > 0)) return;
  drawCards(player, perPrize * taken, events);
  if (!limitName) return;
  player.oncePerGame = { vstarUsed: false, gxUsed: false, ...player.oncePerGame };
  player.oncePerGame.abilitiesUsed = { ...player.oncePerGame.abilitiesUsed, [limitName]: true };
}

export function applyAutomaticEvolveAbility(draft, { evolvedCard, playerId, events }) {
  applyComesIntoPlayDraw(draft, { card: evolvedCard, playerId, events });
  const steps = automaticEvolveSteps(cardAbilityText(evolvedCard));
  if (steps.length === 0) return;
  executeSteps(draft, { steps, effectType: 'ability', sourceCard: evolvedCard, playerId, events, context: {} });
}

// Steps that attach the Ability's own card to a Pokémon the player names.
const SELF_ATTACH_STEPS = new Set(['selfAttachEnergyAbility', 'selfAttachToolAbility']);

// A used activated Ability's timed shield/reduction effect (design 075 slice
// 3): the printed "until the end of your opponent's next turn" wording only
// describes what using it does. Recorded on the player, so it survives Bench
// moves and later Ability locks (rulings 1507, 1569). Turn-scoped damage
// boosts are NOT handled here — the turnDamageBonusAbility step executor owns
// those (Feraligatr Torrential Heart, Ludicolo Enthusiastic Dance).
function applyTimedAbilityEffects(draft, { card, text, playerId }) {
  const player = draft.players[playerId];
  if (!player || !text) return;
  const timed = parseTimedAbilityEffect(text);
  if (!timed) return;
  // Damage and conditions live on the stack root: an evolution's effect is
  // keyed to the root so the shields reading the defender match it.
  addAbilityEffect(player, timed, {
    turnNumber: draft.turn?.number,
    holderId: card.attachedTo ?? card.instanceId,
    source: card.name,
  });
}

const ABILITY_ENDS_TURN = /if you use this ability, your turn ends/;

/** "If you use this Ability, your turn ends." (Koraidon ex Dino Cry and others). */
export function abilityEndsTurn(text) {
  return ABILITY_ENDS_TURN.test(String(text || '').toLowerCase());
}

const REPEATABLE_ABILITY = /^as often as you like\b/;

/** "As often as you like during your turn, …": usable any number of times, never marked used. */
export function isRepeatableAbility(text) {
  return REPEATABLE_ABILITY.test(String(text || '').trim().toLowerCase());
}

// A WotC Power read in its modern wording (legacy-power-wording.mjs) so the effect templates see
// the same text the parser does (Feraligatr Berserk → Rowdy). Other texts pass through untouched.
function modernPowerText(text) {
  const lowered = String(text || '').toLowerCase().replace(/[\u2018\u2019]/g, "'");
  const rewritten = rewriteLegacyPowerWording(lowered);
  return rewritten === lowered ? text : rewritten;
}

// TCGdex drops "during your turn" from some when-played triggers (sm3-67 Rhyperior Toppling
// Wind); a Pokémon played from the hand is always played on its owner's turn. Read only when the
// parser found no effect, so printings it already reads (Crawdaunt Unruly Claw) keep its steps.
const WHEN_PLAYED_NO_WINDOW =
  /^(when you play this pok[eé]mon from your hand (?:to evolve 1 of your pok[eé]mon|(?:on)?to your bench)),/i;

function templateEffectSteps(text, actionable, { selfName }) {
  const template = parseAbilityEffectSteps(text, { selfName });
  const parserReadEffect = actionable.some((step) => step.type !== 'whenPlayedAbility');
  const trimmed = String(text || '').trim();
  if (template.steps.length > 0 || parserReadEffect || !WHEN_PLAYED_NO_WINDOW.test(trimmed)) return template;
  return parseAbilityEffectSteps(trimmed.replace(WHEN_PLAYED_NO_WINDOW, '$1 during your turn,'), { selfName });
}

/**
 * The steps an activated ability runs: the parser's actionable (non-passive) steps, or the
 * shared effect templates when the parser reads none or leaves one without an executor (I89)
 * or reads the effect as passive only (I95). `source` is 'parser' | 'template'; `holderZone`
 * is the template's position clause. Pure — the ability-behaviour audit reads the same plan.
 */
export function resolveAbilitySteps(rawText, { selfName } = {}) {
  const text = modernPowerText(rawText);
  const parsedSteps = parseAbility(text);
  const steps = Array.isArray(parsedSteps) ? parsedSteps : (parsedSteps?.steps || []);
  const actionable = planAbilitySteps(steps, { mode: 'interactive' })
    .filter((p) => p.action !== 'skip')
    .map((p) => p.step);
  const { steps: templateSteps, holderZone } = templateEffectSteps(text, actionable, { selfName });
  const parserFallsShort =
    actionable.length === 0 || actionable.some((step) => !isExecutableStepType(step.type));
  // The attack templates read more of the text than the parser did (Buggy Turbo's tails branch,
  // Vikavolt Strong Charge's second Energy, Ninetales Exploding Energy's Knock Out). VSTAR Powers
  // and "When you play this Pokémon" triggers keep their parser steps (their own gates).
  // "Look at the top N cards" without the rest of the sentence read (lookAtTopAbility only
  // offers a card): the template's reading names what happens to every card looked at
  // (Drakloak Recon Directive, Hydreigon Tri Howl, Premonition).
  // Excadrill Excavation: the parser reads the attach alone, the template owns the whole look-at-the-bottom move.
  // Mega Abomasnow ex Avalanche: the parser reads the counters alone and drops the discard that buys them.
  const templateReadsMore =
    (templateSteps.length > actionable.length ||
      actionable.some((step) => step.type === 'lookAtTopAbility' || step.templateOwned) ||
      templateSteps.some((step) => ['atkLookBottomAttachElseHand', 'atkCountersPerHandDiscard'].includes(step.type))) &&
    !/vstar power|^when you play/i.test(String(text || '').trim());
  if ((parserFallsShort || templateReadsMore) && templateSteps.length > 0) {
    return { source: 'template', steps: templateSteps, holderZone, parsedSteps: steps };
  }
  // "When you play this Pokémon …" is the trigger, not an effect — abilityActivationBlockReason
  // enforces its window. Dropped only beside other steps, so a marker-only read still reports
  // the effect as unexecutable instead of running as nothing.
  const effects = actionable.filter((step) => step.type !== 'whenPlayedAbility');
  return {
    source: 'parser',
    steps: effects.length > 0 ? effects : actionable,
    holderZone: null,
    parsedSteps: steps,
  };
}

// A single "flip a coin. If heads, …" gate on the whole effect. Texts with their own tails
// branch or per-heads scaling, and steps that flip for themselves, are left to the steps.
const HEADS_GATE = /flip a coin[.,]\s*if heads,/;
const SELF_FLIPPING_STEPS = new Set(['statusAbility']);

function isHeadsGatedAbility(text, steps) {
  const lower = String(text || '').toLowerCase();
  if (!HEADS_GATE.test(lower) || /if tails|for each heads/.test(lower)) return false;
  return !steps.some((step) => SELF_FLIPPING_STEPS.has(step.type) && step.coinFlip);
}
