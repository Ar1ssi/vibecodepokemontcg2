/**
 * @file Resumable trainer card executor for server-authoritative netcode (Slice 6).
 * Manages trainer activation, Supporter once-per-turn rules, tool attachment, and discard cleanup.
 */

import { parseTrainerEffect } from '../rules/trainer-effects.mjs';
import { parseTurnDamageBonus } from '../rules/turn-damage-bonus.mjs';
import { executeSteps } from './executor.mjs';
import {
  findCard,
  attachmentHostId,
  discardCardToPlayerZone,
  setStadiumController,
} from '../state.mjs';
import {
  isToolCard,
  isStadiumCard as isStadium,
  legacyAttachTargets,
  attachLegacyTrainerTo,
} from './trainer-steps.mjs';
import { legacyAttachedTrainer } from '../rules/legacy-attached-trainer.mjs';
import { abilityPlayLocks, abilityTrainersToLostZone } from '../rules/ability-combat.mjs';
import { hybridItemText } from '../rules/hybrid-trainer.mjs';
import { abilitySideContext, inPlayView } from '../reduce/shared.mjs';
import { rootsIn } from '../pokemon-in-play.mjs';

// Tyranitar-GX Lost Out: while an Active Pokémon on either side has it, a played Trainer goes to
// its owner's Lost Zone instead of the discard pile.
function playedTrainersGoToLostZone(draft) {
  return Object.values(draft.players || {}).some((side) => {
    const ctx = abilitySideContext(draft, side.playerId);
    return rootsIn(side.zones?.active).some((root) => abilityTrainersToLostZone(inPlayView(draft, root), ctx));
  });
}

/** Where a played Trainer ends up once its effect is done. */
function discardPlayedTrainer(draft, owner, card) {
  if (!playedTrainersGoToLostZone(draft)) return discardCardToPlayerZone(owner, card);
  if (!Array.isArray(owner.zones.lostZone)) owner.zones.lostZone = [];
  owner.zones.lostZone.push(card);
  return 'lostZone';
}

/**
 * Discards the currently active stadium card, moving it to its owner's discard zone.
 *
 * @param {object} draft Cloned GameState
 * @param {Array} [events=[]]
 * @param {string} [initiatorPlayerId=null]
 * @returns {object|null} The discarded stadium card or null
 */
export function discardCurrentStadium(draft, events = [], initiatorPlayerId = null) {
  if (!draft?.stadium) return null;

  const oldStadium = draft.stadium;
  draft.stadium = null;

  // Resolve owner of the stadium card
  let owner = null;
  const candidateOwnerId = oldStadium.ownerId || oldStadium.playerId;
  if (candidateOwnerId && draft.players?.[candidateOwnerId]) {
    owner = draft.players[candidateOwnerId];
  } else {
    for (const p of Object.values(draft.players || {})) {
      if (
        Array.isArray(p.deckList) &&
        p.deckList.some(
          (c) =>
            (c?.instanceId != null && c.instanceId === oldStadium.instanceId) ||
            (c?.syncInstance != null && c.syncInstance === oldStadium.syncInstance)
        )
      ) {
        owner = p;
        break;
      }
    }
  }

  if (!owner) {
    const playerIds = Object.keys(draft.players || {});
    if (playerIds.length === 1) {
      owner = draft.players[playerIds[0]];
    } else if (initiatorPlayerId && playerIds.length === 2) {
      const opponentId = playerIds.find((id) => id !== initiatorPlayerId);
      owner = draft.players[opponentId] || draft.players[initiatorPlayerId];
    } else if (draft.turn?.player && draft.players?.[draft.turn.player]) {
      owner = draft.players[draft.turn.player];
    } else if (playerIds.length > 0) {
      owner = draft.players[playerIds[0]];
    }
  }

  if (owner) {
    // Sky Field / Area Zero leaving play: "The owner of this card discards first" (settleBenchLimits).
    draft.__benchTrimFirst = owner.playerId;
    oldStadium.attachedTo = null;
    // A Prism Star Stadium goes to the Lost Zone, not the discard pile (App. 17).
    const to = discardCardToPlayerZone(owner, oldStadium);
    if (Array.isArray(events)) {
      events.push({
        type: 'cardMoved',
        instanceId: oldStadium.instanceId,
        from: 'stadium',
        to,
        playerId: owner.playerId,
      });
    }
  }

  return oldStadium;
}

const SWELL_CLAUSE = /whenever either player plays a stadium card from their hand, discard that stadium card after discarding this one/i;

/**
 * Puts a Stadium played from the hand into play, discarding the one it replaces. Under
 * Chaotic Swell (CEC 187) the new Stadium is discarded right after it and has no effect
 * (ruling 965). Returns true when the new Stadium stays in play.
 */
export function placeStadiumFromHand(draft, { card, playerId, events }) {
  const replaced = draft.stadium && draft.stadium.instanceId !== card.instanceId ? draft.stadium : null;
  if (replaced) discardCurrentStadium(draft, events, playerId);
  card.attachedTo = null;
  setStadiumController(card, playerId);
  if (replaced && SWELL_CLAUSE.test(String(replaced.text || replaced.effect || ''))) {
    const to = discardCardToPlayerZone(draft.players[playerId], card);
    events.push({ type: 'cardMoved', instanceId: card.instanceId, from: 'hand', to, playerId, source: replaced.name });
    return false;
  }
  draft.stadium = card;
  for (const p of Object.values(draft.players || {})) {
    if (p.flags) p.flags.stadiumUsedThisTurn = false;
  }
  return true;
}

/**
 * Executes a trainer card effect from hand or resumes a suspended trainer choice.
 *
 * @param {object} draft Cloned GameState
 * @param {object} params
 * @param {object} params.card
 * @param {string} params.playerId
 * @param {object} params.activeRng
 * @param {Array} [params.events=[]]
 * @param {Array<number>|null} [params.selection=null]
 * @param {object|null} [params.resumeToken=null]
 * @param {number|null} [params.targetInstanceId=null]
 * @returns {{ pendingChoice: object|null, completed: boolean }}
 */
export function executeTrainer(draft, {
  card,
  playerId,
  activeRng,
  events = [],
  selection = null,
  resumeToken = null,
  targetInstanceId = null,
}) {
  const actingPlayerId = resumeToken?.initiatorPlayerId || playerId;
  const player = draft.players[actingPlayerId];
  if (!player) return { pendingChoice: null, completed: true };

  if (resumeToken) {
    // Resuming suspended execution
    const steps = resumeToken.steps || [];
    const stepIndex = resumeToken.stepIndex || 0;
    const budget = { count: resumeToken.budgetCount || 0 };

    const result = executeSteps(draft, {
      steps,
      fromStepIndex: stepIndex,
      effectType: 'trainer',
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

    // Effect completed: clean up trainer card from board to discard (unless tool/stadium)
    if (card?.instanceId != null) {
      let foundBoardCard = null;
      let ownerPlayer = player;
      const boardIdx = (player.zones.board || []).findIndex((c) => c.instanceId === card.instanceId);
      if (boardIdx >= 0) {
        [foundBoardCard] = player.zones.board.splice(boardIdx, 1);
      } else {
        // Fallback: locate card across player boards in case of mismatch
        const cardRef = findCard(draft, card.instanceId);
        if (cardRef && cardRef.zoneId === 'board' && draft.players[cardRef.playerId]) {
          ownerPlayer = draft.players[cardRef.playerId];
          const bIdx = ownerPlayer.zones.board.findIndex((c) => c.instanceId === card.instanceId);
          if (bIdx >= 0) {
            [foundBoardCard] = ownerPlayer.zones.board.splice(bIdx, 1);
          }
        }
      }


      if (foundBoardCard) {
        if (isStadium(foundBoardCard)) {
          if (draft.stadium && draft.stadium.instanceId !== foundBoardCard.instanceId) {
            discardCurrentStadium(draft, events, actingPlayerId);
          }
          setStadiumController(foundBoardCard, actingPlayerId);
          draft.stadium = foundBoardCard;
          for (const p of Object.values(draft.players || {})) {
            if (p.flags) p.flags.stadiumUsedThisTurn = false;
          }
        } else {
          discardPlayedTrainer(draft, ownerPlayer, foundBoardCard);
        }
      }
    }

    draft.pendingChoice = null;
    return { pendingChoice: null, completed: true };
  }

  // Initial play: move card from hand to board (or discard)
  const handIdx = (player.zones.hand || []).findIndex((c) => c.instanceId === card.instanceId);
  if (handIdx >= 0) {
    const [played] = player.zones.hand.splice(handIdx, 1);
    // Banette ex Poltergeist counts these on the opponent's turn after (advanceTurn rebuilds flags).
    if (!player.flags) player.flags = {};
    player.flags.trainersPlayedCount = (player.flags.trainersPlayedCount || 0) + 1;
    if (isStadium(played)) {
      if (!player.flags) player.flags = {};
      player.flags.stadiumPlayedThisTurn = true;
      if (!placeStadiumFromHand(draft, { card: played, playerId, events })) {
        events.push({ type: 'trainerPlayed', playerId, instanceId: played.instanceId, name: played.name, stadium: true });
        return { pendingChoice: null, completed: true };
      }
      events.push({
        type: 'cardMoved',
        instanceId: played.instanceId,
        from: 'hand',
        to: 'stadium',
        playerId,
      });
    } else {
      player.zones.board.push(played);
    }
    // Design 021 / I71: announce the play so the authoritative battle log narrates it.
    // Tools are announced by their `cardAttached` event instead.
    if (!isToolCard(played)) {
      events.push({
        type: 'trainerPlayed',
        playerId,
        instanceId: played.instanceId,
        name: played.name,
        stadium: isStadium(played),
      });
    }
  }

  // Supporter turn restriction
  const typeStr = String(card.type || '').toLowerCase();
  const subStr = `${card.subtypes || ''} ${card.trainerType || ''}`.toLowerCase();
  const isSupporter = typeStr.includes('supporter') || subStr.includes('supporter');
  if (isSupporter) {
    if (!player.flags) player.flags = {};
    player.flags.supporterPlayed = true;
    // Magnezone Dual Brains allows a second Supporter (abilitySupporterLimit).
    player.flags.supportersPlayedCount = (player.flags.supportersPlayedCount || 0) + 1;
    // Server-projected so the client's Stadium `named-supporter` condition
    // ("a Supporter with X in its name") can be evaluated under authority;
    // without it the once-per-turn Stadium never lit up.
    player.flags.lastSupporterName = card.name || '';
    // Every Supporter this turn (Dual Brains allows two), for "if you played <name> from your
    // hand during this turn" attack conditions.
    player.flags.supporterNamesThisTurn = [...(player.flags.supporterNamesThisTurn || []), card.name || ''];
  }

  // Tool attachment: attach to target in play
  if (isToolCard(card) && targetInstanceId != null) {
    // Store against the stack root (D40), like applyCommand's attachCard: the client sends the
    // card the player sees, which for a stacked Pokémon is the top Evolution, while
    // `attachedTools`/tool-combat and every `attachedTo === <root>` lookup read the Basic.
    const hostId = attachmentHostId(draft, targetInstanceId);
    const hostRef = findCard(draft, hostId);
    if (hostRef && ['active', 'bench'].includes(hostRef.zoneId) && hostRef.playerId === playerId) {
      const boardIdx = (player.zones.board || []).findIndex((c) => c.instanceId === card.instanceId);
      if (boardIdx >= 0) {
        const [toolCard] = player.zones.board.splice(boardIdx, 1);
        toolCard.attachedTo = hostId;
        const targetZone = player.zones[hostRef.zoneId];
        targetZone.push(toolCard);
        events.push({
          type: 'cardAttached',
          instanceId: card.instanceId,
          targetInstanceId,
          playerId,
        });
        draft.pendingChoice = null;
        return { pendingChoice: null, completed: true };
      }
    }
  }

  // I224: a WotC attach-Trainer aimed at a Pokémon attaches there when its printed target allows.
  const attachSpec = legacyAttachedTrainer(card);
  if (attachSpec && targetInstanceId != null) {
    const hostId = attachmentHostId(draft, targetInstanceId);
    const host = legacyAttachTargets(player, card).find((root) => root.instanceId === hostId);
    const boardCard = (player.zones.board || []).find((c) => c.instanceId === card.instanceId);
    if (host && boardCard) {
      attachLegacyTrainerTo(draft, player, boardCard, host, events);
      draft.pendingChoice = null;
      return { pendingChoice: null, completed: true };
    }
  }

  // A Stadium's text is a standing effect, used through the stadium-effect command, not on play.
  if (isStadium(card)) {
    draft.pendingChoice = null;
    return { pendingChoice: null, completed: true };
  }

  // A Tool's text is a passive modifier; playing it without a target means attaching it.
  // A hybrid Tool (homebrew Mega Signal) asks first: play it as its Item, or attach it.
  const text = card.text || card.effect || card.cardText || '';
  const itemText = hybridItemText(card);
  const parsed = itemText
    ? hybridToolOrItemSteps(draft, player, card, itemText)
    : isToolCard(card)
      ? { steps: [{ type: 'attachTool' }] }
      : attachSpec
        ? { steps: [{ type: 'attachLegacyTrainer' }] }
        : parseTrainerEffect(text);

  // A "Choose 1:" card queues its damage bonus only when that mode is chosen (turnDamageBonusTrainer step).
  const modal = Boolean(parsed?.steps?.some((s) => s.type === 'chooseMode'));
  const turnBonus = isToolCard(card) || attachSpec || modal ? null : parseTurnDamageBonus(text);
  if (turnBonus) {
    if (!player.flags) player.flags = {};
    player.flags.turnDamageBonuses = [...(player.flags.turnDamageBonuses || []), turnBonus];
  }

  if (!parsed || !parsed.steps || parsed.steps.length === 0) {
    // No steps or passive only: clean up to discard
    const bIdx = (player.zones.board || []).findIndex((c) => c.instanceId === card.instanceId);
    if (bIdx >= 0) {
      const [boardCard] = player.zones.board.splice(bIdx, 1);
      discardPlayedTrainer(draft, player, boardCard);
    }
    draft.pendingChoice = null;
    return { pendingChoice: null, completed: true };
  }

  // Run parsed steps
  const result = executeSteps(draft, {
    steps: parsed.steps,
    fromStepIndex: 0,
    effectType: 'trainer',
    sourceCard: card,
    playerId,
    activeRng,
    events,
  });

  if (result.pendingChoice) {
    draft.pendingChoice = result.pendingChoice;
    return result;
  }

  // Completed without choices: move from board to discard
  const bIdx = (player.zones.board || []).findIndex((c) => c.instanceId === card.instanceId);
  if (bIdx >= 0) {
    const [boardCard] = player.zones.board.splice(bIdx, 1);
    discardPlayedTrainer(draft, player, boardCard);
  }

  draft.pendingChoice = null;
  return { pendingChoice: null, completed: true };
}

/**
 * A hybrid Tool's play: "Choose 1" between its Item text and attaching it (chooseMode offers only
 * the modes that can run, and runs a lone one without asking). An Item lock leaves the Tool.
 */
function hybridToolOrItemSteps(draft, player, card, itemText) {
  const toolMode = { label: 'Attach it as a Pokémon Tool', steps: [{ type: 'attachTool' }] };
  if (itemModeLocked(draft, player, card)) return { steps: [toolMode.steps[0]] };
  const itemSteps = parseTrainerEffect(itemText).steps || [];
  const itemMode = { label: `Play it as an Item: ${itemText}`, steps: itemSteps };
  return { steps: [{ type: 'chooseMode', max: 1, modes: [itemMode, toolMode] }] };
}

// The locks legality.mjs reads for an Item: an opponent's attack (playLocks) or an in-play Ability.
function itemModeLocked(draft, player, card) {
  const turnNumber = draft.turn?.number || 1;
  const attackLock = (player.playLocks || []).some(
    (lock) => (lock.untilTurn || 0) >= turnNumber && (lock.kinds || []).some((kind) => ['any', 'item', 'trainer'].includes(kind))
  );
  const asItem = { ...card, type: 'Trainer', trainerType: 'Item', subtypes: ['Item'] };
  return attackLock || Boolean(abilityPlayLocks(asItem, abilitySideContext(draft, player.playerId)));
}
