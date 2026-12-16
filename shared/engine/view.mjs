/**
 * @file Authoritative view generation and redaction.
 * Produces redacted per-player (and spectator) views with absolute IDs mapped to { you, them }.
 * A seated player never sees hidden information (deck contents, opponent hand cards, unrevealed
 * prizes). Spectators see both hands (design 069) but never decks or unrevealed prizes.
 */

import { cloneCard, isAttached } from './cards.mjs';
import { choiceForChooser } from './choice-zone-view.mjs';
import { parseStadiumPrizeReveal } from './rules/stadium-prizes.mjs';

/**
 * Strips all hidden card information, returning only identity.
 *
 * @param {object} card
 * @returns {{ instanceId: number }}
 */
function redactCard(card) {
  return { instanceId: card.instanceId };
}

/**
 * Clones and sanitizes a card for public or owner view.
 *
 * @param {object} card
 * @returns {object}
 */
function sanitizeCard(card) {
  if (!card) return null;
  return cloneCard(card);
}

/**
 * A board card played face down (design 012) stays hidden from everyone, its owner
 * included, until it is revealed — the same rule the legacy table applied.
 *
 * @param {object} card
 * @returns {object}
 */
function boardCard(card) {
  return card?.faceDown && !card.revealed ? redactCard(card) : sanitizeCard(card);
}

/**
 * The client-visible per-player flags. `oncePerGame` (App. 9/19 GX/VSTAR limits) is
 * game-scoped server state; it is projected here so the existing client buttons, which
 * read `flags.vstarUsed`/`flags.gxUsed`, keep their wire shape.
 *
 * @param {object} player
 * @returns {object}
 */
function playerFlags(player) {
  return { ...(player?.flags || {}), ...(player?.oncePerGame || {}) };
}

/**
 * A player's Prize cards as seen by any viewer: face down (identity only) until a
 * card was individually revealed or the player turned them all face up (Town Map /
 * Here Comes Team Rocket!, design 035 slice 7).
 *
 * @param {object} player
 * @returns {object[]}
 */
function prizeCards(player) {
  const prizes = player?.zones?.prizes || [];
  const faceUp = Boolean(player?.flags?.prizesFaceUp);
  return prizes.map((c) => (faceUp || c.revealed ? sanitizeCard(c) : redactCard(c)));
}

/**
 * While a Prize-revealing Stadium is in play (Mount Coronet) both players' Prize cards are face up:
 * the state the views read carries that as each player's `prizesFaceUp` flag.
 *
 * @param {object} state GameState
 * @returns {object} `state`, or a shallow copy with the flag set
 */
function withStadiumPrizesFaceUp(state) {
  if (!state?.stadium || !parseStadiumPrizeReveal(state.stadium)) return state;
  const players = {};
  for (const [id, player] of Object.entries(state.players || {})) {
    players[id] = { ...player, flags: { ...(player.flags || {}), prizesFaceUp: true } };
  }
  return { ...state, players };
}

/**
 * Redacts a player's zones for the owner ('you').
 *
 * @param {object} player
 * @returns {object} Redacted zones
 */
function redactOwnerZones(player) {
  const zones = player.zones || {};
  return {
    deck: { count: (zones.deck || []).length },
    hand: (zones.hand || []).map(sanitizeCard),
    prizes: prizeCards(player),
    active: (zones.active || []).map(sanitizeCard),
    bench: (zones.bench || []).map(sanitizeCard),
    discard: (zones.discard || []).map(sanitizeCard),
    lostZone: (zones.lostZone || []).map(sanitizeCard),
    board: (zones.board || []).map(boardCard),
  };
}

/**
 * Setup is still open: the starter's turn-1 draw is owed and some player has no Starting Active
 * yet (rules/opening-draw.mjs). The Starting Active is placed face down until then, so neither
 * player sees the other's choice before committing their own.
 *
 * @param {object} state
 * @returns {boolean}
 */
function openingSetupHidden(state) {
  if (state?.openingDrawPending == null) return false;
  return Object.values(state.players || {}).some((player) => !(player?.zones?.active || []).length);
}

// A face-down Starting Active keeps `attachedTo` so a rules-off game's attachments still lay out.
const faceDownInPlay = (card) =>
  isAttached(card) ? { ...redactCard(card), attachedTo: card.attachedTo } : redactCard(card);

/**
 * Redacts a player's zones for the opponent ('them').
 *
 * @param {object} player
 * @param {{ setupHidden?: boolean }} [options] hide the Starting Active while setup is open
 * @returns {object} Redacted zones
 */
function redactOpponentZones(player, { setupHidden = false } = {}) {
  const zones = player.zones || {};
  return {
    deck: { count: (zones.deck || []).length },
    hand: (zones.hand || []).map((c) => (c.revealed ? sanitizeCard(c) : redactCard(c))),
    prizes: prizeCards(player),
    active: (zones.active || []).map(setupHidden ? faceDownInPlay : sanitizeCard),
    bench: (zones.bench || []).map(sanitizeCard),
    discard: (zones.discard || []).map(sanitizeCard),
    lostZone: (zones.lostZone || []).map(sanitizeCard),
    board: (zones.board || []).map(boardCard),
  };
}

/**
 * Redacts a player's zones for a spectator: both hands are shown so the spectator can follow
 * either player's point of view or the side-by-side broadcast layout (design 069). The client
 * hides the off-perspective hand itself; decks and unrevealed prizes stay hidden.
 *
 * @param {object} player
 * @returns {object} Redacted zones
 */
function redactSpectatorZones(player) {
  return redactOwnerZones(player);
}

/**
 * Redacts pending choice for a player who is not the choice's recipient.
 *
 * @param {object} choice
 * @returns {object}
 */
function redactPendingChoiceForOpponent(choice) {
  if (!choice) return null;
  return {
    choiceId: choice.choiceId,
    player: choice.player,
    prompt: choice.prompt,
    cancellable: false,
    optionsCount: Array.isArray(choice.options) ? choice.options.length : 0,
  };
}

/**
 * `{ attackExtras: { [instanceId]: Attack[] } }` for the owner's in-play Pokémon that can use
 * attacks they do not print (Memory Helix, Tool/Stadium grants; design 049), or `{}` when none
 * do or no gatherer was given. Only the owner attacks with them, so the opponent never gets it.
 */
function ownerAttackExtras(state, owner, attackExtrasFor, costDiscountsFor) {
  const extras = {};
  const discounts = {};
  for (const zoneId of ['active', 'bench']) {
    for (const card of owner?.zones?.[zoneId] || []) {
      if (isAttached(card) || card?.instanceId == null) continue;
      if (typeof attackExtrasFor === 'function') {
        const attacks = attackExtrasFor(state, card);
        if (attacks.length > 0) extras[card.instanceId] = JSON.parse(JSON.stringify(attacks));
      }
      if (typeof costDiscountsFor === 'function') {
        const reads = costDiscountsFor(state, card);
        if (reads.length > 0) {
          discounts[card.instanceId] = reads.map(({ count, symbol, ignore, attackName }) => ({
            count,
            symbol,
            ...(ignore ? { ignore } : {}),
            ...(attackName ? { attackName } : {}),
          }));
        }
      }
    }
  }
  return {
    ...(Object.keys(extras).length > 0 ? { attackExtras: extras } : {}),
    // The passive attack-cost discounts the server prices with (Ability and Tool, per Pokémon).
    ...(Object.keys(discounts).length > 0 ? { costDiscounts: discounts } : {}),
  };
}

/**
 * The HP modifiers on a side's Pokémon in play (reduce/hp-modifiers.mjs), `{}` when none. In-play
 * Pokémon are public, so every seat's side carries them; the opening's face-down Active has none.
 *
 * @param {object} state GameState
 * @param {string} id the side's player id
 * @param {Function|undefined} hpModifiersFor injected reader, like the ones above
 * @returns {{ hpModifiers?: object }}
 */
function hpModifiersOf(state, id, hpModifiersFor) {
  if (typeof hpModifiersFor !== 'function') return {};
  const mods = hpModifiersFor(state, id);
  return Object.keys(mods).length > 0 ? { hpModifiers: mods } : {};
}

/**
 * Generates an authoritative, redacted view of GameState for a specific player or spectator.
 * Maps absolute player IDs to { you, them } (Hazard H1).
 *
 * @param {object} state GameState
 * @param {string|null} playerId Absolute player ID (or null for spectator)
 * @param {{ attackExtrasFor?: (state: object, card: object) => object[] }} [options]
 *   `attackExtrasFor` (reduce.mjs) lists a Pokémon's non-printed attacks; injected so this
 *   module does not import the reducer (design 049 O2).
 * @returns {object} Redacted view
 */
export function viewFor(state, playerId, { attackExtrasFor, costDiscountsFor, benchLimitFor, actionVerdictsFor, hpModifiersFor } = {}) {
  if (!state) return null;
  state = withStadiumPrizesFaceUp(state);
  // How many Pokémon each player may bench (Eternal Zone, Sky Field…): the board lays the Bench out
  // for it (board3d bench grid). Injected like the readers above; absent, the view omits it.
  const benchLimitOf = (id) => (typeof benchLimitFor === 'function' ? { benchLimit: benchLimitFor(state, id) } : {});
  // The server's verdict on the seat's Retreat and attacks (reduce/action-verdicts.mjs), for its owner.
  const verdictsOf = (id) => {
    const verdicts = typeof actionVerdictsFor === 'function' ? actionVerdictsFor(state, id) : null;
    return verdicts ? { actionVerdicts: verdicts } : {};
  };

  const playerIds = Object.keys(state.players || {});
  const isSpectator = !playerId || !state.players?.[playerId];

  let pendingChoice = null;
  if (state.pendingChoice) {
    if (!isSpectator && state.pendingChoice.player === playerId) {
      pendingChoice = choiceForChooser(state, state.pendingChoice);
    } else {
      pendingChoice = redactPendingChoiceForOpponent(state.pendingChoice);
    }
  }

  const baseView = {
    gameId: state.gameId,
    stateVersion: state.stateVersion,
    rulesEnabled: state.rulesEnabled,
    turn: {
      player: state.turn.player,
      isYourTurn: !isSpectator && state.turn.player === playerId,
      number: state.turn.number,
      phase: state.turn.phase,
    },
    winner: state.winner || null,
    winReason: state.winReason || null,
    stadium: sanitizeCard(state.stadium),
    // Design 094: sides a role-swap Stadium swaps. The zones stay physical; this only says what they mean.
    zoneRoles: { ...(state.zoneRoles || {}) },
    pendingChoice,
  };

  if (isSpectator) {
    const spectatorPlayers = {};
    for (const [id, player] of Object.entries(state.players || {})) {
      spectatorPlayers[id] = {
        playerId: id,
        username: player.username,
        deckFormat: player.deckFormat,
        flags: playerFlags(player),
        ...benchLimitOf(id),
        ...hpModifiersOf(state, id, hpModifiersFor),
        zones: redactSpectatorZones(player),
      };
    }
    return {
      ...baseView,
      isSpectator: true,
      you: null,
      them: null,
      players: spectatorPlayers,
    };
  }

  const owner = state.players[playerId];
  const oppId = playerIds.find((id) => id !== playerId);
  const opponent = oppId ? state.players[oppId] : null;

  return {
    ...baseView,
    isSpectator: false,
    you: {
      playerId,
      username: owner.username,
      deckFormat: owner.deckFormat,
      flags: playerFlags(owner),
      ...benchLimitOf(playerId),
      ...verdictsOf(playerId),
      ...hpModifiersOf(state, playerId, hpModifiersFor),
      zones: redactOwnerZones(owner),
      ...ownerAttackExtras(state, owner, attackExtrasFor, costDiscountsFor),
    },
    them: opponent
      ? {
          playerId: opponent.playerId,
          username: opponent.username,
          deckFormat: opponent.deckFormat,
          flags: playerFlags(opponent),
          ...benchLimitOf(opponent.playerId),
          ...hpModifiersOf(state, opponent.playerId, hpModifiersFor),
          zones: redactOpponentZones(opponent, { setupHidden: openingSetupHidden(state) }),
        }
      : null,
  };
}

/**
 * Design 012: the top or bottom `count` cards of a deck, shown only to the player who asked
 * ("look at the top N cards"). Nothing in state changes, so it is answered outside the
 * command log. With rules on, a player may look only at their own deck — card effects that
 * reveal the opponent's deck go through the server's own choices.
 *
 * @param {object} state GameState
 * @param {string} playerId the asking player
 * @param {{ side?: 'you'|'them', count?: number, fromTop?: boolean }} request
 * @returns {{ ok: true, cards: object[], deckCount: number } | { ok: false, reason: string }}
 */
export function deckPeekFor(state, playerId, request = {}) {
  const player = state?.players?.[playerId];
  if (!player) return { ok: false, reason: 'Only a seated player can look at a deck.' };

  const side = request.side ?? 'you';
  if (side !== 'you' && side !== 'them') return { ok: false, reason: 'Unknown deck.' };
  if (side === 'them' && state.rulesEnabled) {
    return { ok: false, reason: "You can't look at your opponent's deck with rules on." };
  }
  const deckOwner =
    side === 'you'
      ? player
      : Object.values(state.players).find((p) => p !== player) || null;
  if (!deckOwner) return { ok: false, reason: 'There is no opponent deck to look at.' };

  const count = request.count;
  if (!Number.isInteger(count) || count < 1) {
    return { ok: false, reason: 'Look at 1 or more cards.' };
  }
  const deck = deckOwner.zones?.deck || [];
  if (deck.length === 0) return { ok: false, reason: 'That deck is empty.' };

  const shown = Math.min(count, deck.length);
  const slice = request.fromTop === false ? deck.slice(deck.length - shown) : deck.slice(0, shown);
  return { ok: true, cards: slice.map(sanitizeCard), deckCount: deck.length };
}

/**
 * Solo mode (design 074 D7): one client plays both seats of a server-authoritative room. The
 * near seat gets its ordinary `viewFor` view; the far seat (`them`) is then shown as its owner
 * would see it (full hand, its non-printed attacks), and whichever seat owns the open choice
 * gets the full choice, named by `choiceSeat`. Decks and face-down unrevealed board cards stay
 * hidden from both seats, exactly as each owner's own view hides them.
 *
 * @param {object} state GameState
 * @param {string} nearId the seat drawn at the bottom of the board
 * @param {{ attackExtrasFor?: (state: object, card: object) => object[] }} [options]
 * @returns {object|null} the solo view, or null when `state` is missing or `nearId` is not seated
 */
export function viewForSolo(state, nearId, { attackExtrasFor, costDiscountsFor, benchLimitFor, actionVerdictsFor, hpModifiersFor } = {}) {
  if (!state || !nearId || !state.players?.[nearId]) return null;
  state = withStadiumPrizesFaceUp(state);

  const view = viewFor(state, nearId, { attackExtrasFor, costDiscountsFor, benchLimitFor, actionVerdictsFor, hpModifiersFor });
  const farId = Object.keys(state.players).find((id) => id !== nearId) || null;
  const far = farId ? state.players[farId] : null;

  // The far seat's own Retreat and attack verdicts: one client plays it too.
  const farVerdicts = () => {
    const verdicts = farId && typeof actionVerdictsFor === 'function' ? actionVerdictsFor(state, farId) : null;
    return verdicts ? { actionVerdicts: verdicts } : {};
  };
  const choice = state.pendingChoice;
  const choiceSeat = choice && state.players[choice.player] ? choice.player : null;

  return {
    ...view,
    solo: true,
    choiceSeat,
    pendingChoice: choiceSeat ? choiceForChooser(state, choice) : view.pendingChoice,
    them: far
      ? {
          ...view.them,
          zones: redactOwnerZones(far),
          ...farVerdicts(),
          ...ownerAttackExtras(state, far, attackExtrasFor, costDiscountsFor),
        }
      : null,
  };
}
