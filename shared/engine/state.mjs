/**
 * @file Pure GameState data model, zone accessors, and state hashing.
 * Absolutely no DOM dependencies. Absolute player IDs only (never 'self'/'opp' - H1).
 */

import { hashBoardSnapshot, hashZoneMap } from './zones/zone-hash.mjs';
import { cloneCard, createCard, isAttached } from './cards.mjs';
import { isPrismStarCard } from './rules/card-classify.mjs';
import { DECK_FORMAT_TCG, isDeckFormat } from './formats.mjs';

export const PLAYER_ZONES = [
  'deck',
  'hand',
  'prizes',
  'active',
  'bench',
  'discard',
  'lostZone',
  'board',
];

/**
 * Creates initial 8 pure zones for a player.
 *
 * @returns {Record<string, object[]>}
 */
export function createPlayerZones() {
  const zones = {};
  for (const zone of PLAYER_ZONES) {
    zones[zone] = [];
  }
  return zones;
}

/**
 * Puts a card that would be discarded into the discard pile — except a Prism
 * Star card, which goes to the Lost Zone instead (App. 17). Mutates the
 * player's zones and returns the destination zone key.
 *
 * @param {{ zones: Record<string, object[]> }} player
 * @param {object} card
 * @returns {'discard' | 'lostZone'}
 */
export function discardCardToPlayerZone(player, card) {
  // Unown I Hidden Power: a face-down Energy is face up again once it leaves play.
  if (card?.faceDownUntilTurn != null) {
    delete card.asEnergy;
    delete card.faceDownUntilTurn;
    delete card.faceDownHostId;
  }
  // A Pokémon attached as a Tool (Unown Q, Shedinja) is a plain Pokémon card again in the discard.
  delete card?.asTool;
  // Only a Knock Out marks a Pokémon "Knocked Out" (Max Revive); any other discard clears an old mark.
  delete card?.knockedOut;
  const zoneKey = isPrismStarCard(card) ? 'lostZone' : 'discard';
  if (!Array.isArray(player.zones[zoneKey])) player.zones[zoneKey] = [];
  player.zones[zoneKey].push(card);
  return zoneKey;
}

/**
 * Clears the "attached as" markers from every card that is no longer attached in play. A
 * Charjabug (Battery) or Electrode (Buzzap) is Energy only while attached, and a Shedinja or
 * Unown Q/G/E is a Tool only while attached. A card that left play keeps no marker, so it is
 * a plain Pokémon if it evolves or is attached again later. A face-down Energy (Unown I Hidden
 * Power) is face up once it leaves play. Mutates the state.
 *
 * @param {{ players?: Record<string, { zones?: Record<string, object[]> }> }} state
 */
export function clearDetachedCardMarkers(state) {
  const clear = (card) => {
    delete card.asEnergy;
    delete card.asTool;
    delete card.faceDownUntilTurn;
    delete card.faceDownHostId;
  };
  const stadium = state?.stadium?.card || state?.stadium;
  if (stadium && typeof stadium === 'object') clear(stadium);
  for (const player of Object.values(state?.players || {})) {
    for (const [zoneId, zone] of Object.entries(player?.zones || {})) {
      if (!Array.isArray(zone)) continue;
      const inPlay = zoneId === 'active' || zoneId === 'bench';
      for (const card of zone) {
        if (card && !(inPlay && isAttached(card))) clear(card);
        // Alolan Graveler Rolling Tackle counts uses while the Pokémon stays in play.
        if (card && !inPlay) {
          delete card.attackUses;
          delete card.grantedAbilities;
          delete card.disguiseUsed;
          delete card.stadiumNegated;
        }
      }
    }
  }
}

/**
 * Records who put a Stadium into play. `ownerId` stays the card's owner, whose discard pile it goes
 * to; `playedBy` is set only when someone else played it (a card taken with Phantom Thief), and is
 * who the Stadium's "you" and "opponent" read. Mutates the card.
 */
export function setStadiumController(card, playerId) {
  card.ownerId = card.ownerId || playerId;
  if (playerId && card.ownerId !== playerId) card.playedBy = playerId;
  else delete card.playedBy;
}

/** The player who controls a Stadium in play: whoever played it. */
export function stadiumControllerOf(card) {
  return card?.playedBy ?? card?.ownerId ?? card?.playerId ?? null;
}

const IN_PLAY_ZONES = ['active', 'bench'];

function inPlayInstanceIds(state) {
  const ids = new Set();
  if (state?.stadium) ids.add(state.stadium.instanceId);
  for (const player of Object.values(state?.players || {})) {
    for (const zoneId of IN_PLAY_ZONES) {
      for (const card of player?.zones?.[zoneId] || []) ids.add(card.instanceId);
    }
  }
  return ids;
}

/** Puts a card back into its owner's deck where it sat in the holder's: top, bottom or at random. */
function insertIntoDeck(deck, card, { atTop, atBottom, rng }) {
  if (atTop) deck.unshift(card);
  else if (atBottom || !rng) deck.push(card);
  else deck.splice(rng.int(deck.length + 1), 0, card);
}

/**
 * A card in a discard pile, Lost Zone or deck belongs in its owner's, and so does a card that has
 * just left play for a hand. Moves file a card with the player whose zone held it, so a Tool that
 * crossed the table (Trickster, a Team Flare Hyper Gear) or a card taken from the opponent's hand
 * (Phantom Thief) would land on the wrong side. A card taken into a hand stays there. Rules mode
 * only. Mutates the state.
 *
 * @param {{ rulesEnabled?: boolean, players?: Record<string, { zones?: Record<string, object[]> }> }} state
 * @param {{ before?: object, rng?: { int: (n: number) => number } }} [options] `before`: the state
 *   this command started from, which says what was in play.
 */
export function returnOffBoardCardsToOwners(state, { before, rng } = {}) {
  if (!state?.rulesEnabled) return;
  const players = state.players || {};
  const wasInPlay = inPlayInstanceIds(before);
  for (const [holderId, holder] of Object.entries(players)) {
    for (const zoneId of ['discard', 'lostZone', 'deck', 'hand']) {
      const zone = holder?.zones?.[zoneId];
      if (!Array.isArray(zone)) continue;
      for (let i = zone.length - 1; i >= 0; i--) {
        const card = zone[i];
        const owner = card?.ownerId && card.ownerId !== holderId ? players[card.ownerId] : null;
        if (!owner?.zones) continue;
        if (zoneId === 'hand' && !wasInPlay.has(card.instanceId)) continue;
        const atTop = i === 0;
        const atBottom = i === zone.length - 1;
        zone.splice(i, 1);
        if (!Array.isArray(owner.zones[zoneId])) owner.zones[zoneId] = [];
        if (zoneId === 'deck') insertIntoDeck(owner.zones.deck, card, { atTop, atBottom, rng });
        else owner.zones[zoneId].push(card);
      }
    }
  }
}

/**
 * Resets the once-per-turn ability bookkeeping for cards that left play
 * (hand/deck/discard/lostZone/prizes): a plain "Once during your turn" Ability
 * may be used again the same turn after the Pokémon re-enters play (ruling
 * 1707). Name-limited Abilities ("You can't use more than 1 <Name> Ability each
 * turn") keep their own `abilityName:<name>` key in flags.abilitiesUsed, which is NOT
 * reset (rulings 72, 1509). Mutates the state.
 */
export function clearOffBoardAbilityUse(state) {
  for (const player of Object.values(state?.players || {})) {
    const used = player?.flags?.abilitiesUsed;
    for (const [zoneId, zone] of Object.entries(player?.zones || {})) {
      if (zoneId === 'active' || zoneId === 'bench' || !Array.isArray(zone)) continue;
      for (const card of zone) {
        if (!card || card.abilityUsed == null) continue;
        delete card.abilityUsed;
        if (used && card.instanceId != null) delete used[card.instanceId];
      }
    }
  }
}

/**
 * Creates a fresh authoritative GameState.
 *
 * @param {object} options
 * @param {string} [options.gameId]
 * @param {string|number} [options.seed]
 * @param {Record<string, object>|Array<{ playerId: string, username?: string, deckList?: object[] }>} [options.players]
 * @param {boolean} [options.rulesEnabled=true]
 * @returns {object} GameState
 */
export function createGameState({
  gameId = 'game-' + Date.now(),
  seed = 0,
  players = {},
  rulesEnabled = true,
} = {}) {
  const state = {
    gameId,
    stateVersion: 0,
    seed,
    rngCursor: 0,
    rulesEnabled: Boolean(rulesEnabled),
    nextInstanceId: 0,
    players: {},
    stadium: null,
    winner: null,
    winReason: null,
    turn: {
      player: null,
      number: 1,
      phase: 'setup', // 'setup' | 'main' | 'attack' | 'tiebreak' | 'ended'
    },
    pendingChoice: null,
    commandLog: [],
    // Design 094: sides a role-swap Stadium swaps (`{ [playerId]: true }`); set by settleZoneRoles.
    zoneRoles: {},
  };

  const playerEntries = Array.isArray(players)
    ? players.map((p) => [p.playerId, p])
    : Object.entries(players);

  for (const [playerId, pData] of playerEntries) {
    if (!playerId) continue;
    state.players[playerId] = {
      playerId,
      username: pData.username || playerId,
      deckList: Array.isArray(pData.deckList) ? [...pData.deckList] : [],
      deckFormat: isDeckFormat(pData.deckFormat) ? pData.deckFormat : DECK_FORMAT_TCG,
      zones: createPlayerZones(),
      flags: { ...(pData.flags || {}) },
        // Per-player, per-game once-only allowances. Unlike `flags`, this object
        // survives `advanceTurn`'s flags reset (rulebook 30c 1.2): a VSTAR Power
        // and a GX attack are each once per game, independently.
        oncePerGame: {
          vstarUsed: Boolean(pData.oncePerGame?.vstarUsed),
          gxUsed: Boolean(pData.oncePerGame?.gxUsed),
        },
    };

    // If initial cards were provided for any zone
    if (pData.zones) {
      for (const zone of PLAYER_ZONES) {
        if (Array.isArray(pData.zones[zone])) {
          state.players[playerId].zones[zone] = pData.zones[zone].map((c) =>
            createCard({ ownerId: playerId, ...c })
          );
        }
      }
    }
  }

  const playerIds = Object.keys(state.players);
  if (playerIds.length > 0) {
    state.turn.player = playerIds[0];
  }

  return state;
}

/**
 * Accessor for any zone in GameState.
 *
 * @param {object} state
 * @param {string} playerId
 * @param {string} zoneId
 * @returns {object[]} Array of cards
 */
export function getZone(state, playerId, zoneId) {
  if (!state) return [];
  if (zoneId === 'stadium') {
    return state.stadium ? [state.stadium] : [];
  }
  return state.players?.[playerId]?.zones?.[zoneId] ?? [];
}

/**
 * Finds a card anywhere in GameState by its instanceId.
 * Disambiguates cards with identical names (Edge Case 20).
 *
 * @param {object} state
 * @param {number} instanceId
 * @returns {{
 *   player: object|null,
 *   playerId: string|null,
 *   zoneId: string,
 *   index: number,
 *   card: object
 * }|null}
 */
/**
 * Moves a Pokémon root and every card attached to it from one zone to another, keeping their
 * order (root, then Evolutions, then Energy/Tools): the mat stacks cards in array order, so a
 * reversed move would put the Basic on top of its Evolutions.
 * @returns {object[]} the cards moved, in order
 */
export function moveStackBetweenZones(from, to, rootId) {
  const members = from.filter((c) => c.instanceId === rootId || c.attachedTo === rootId);
  for (const card of members) from.splice(from.indexOf(card), 1);
  to.push(...members);
  return members;
}

export function findCard(state, instanceId) {
  if (!state || instanceId == null) return null;

  if (state.stadium && state.stadium.instanceId === instanceId) {
    const ownerId = stadiumControllerOf(state.stadium);
    const player = ownerId && state.players ? state.players[ownerId] : null;
    return {
      player,
      playerId: ownerId,
      zoneId: 'stadium',
      index: 0,
      card: state.stadium,
    };
  }

  for (const [playerId, player] of Object.entries(state.players || {})) {
    for (const zoneId of PLAYER_ZONES) {
      const zone = player.zones?.[zoneId];
      if (!Array.isArray(zone)) continue;
      for (let i = 0; i < zone.length; i++) {
        if (zone[i]?.instanceId === instanceId) {
          return {
            player,
            playerId,
            zoneId,
            index: i,
            card: zone[i],
          };
        }
      }
    }
  }

  return null;
}

/**
 * The instanceId an in-play attachment hangs off: its stack's ROOT (the Basic).
 *
 * Clients address the card the player actually sees — for a stacked Pokémon that is the
 * top Evolution — so an attach command can name any card in the stack. Every in-play
 * attachment is stored against the root (D40), which is what `topPokemonCard` and the
 * engine's `attachedTo === <root>` attachment lookups assume.
 *
 * @param {object} state
 * @param {number} instanceId
 * @returns {number|null} the root's instanceId, or `instanceId` unchanged when it is
 *   already a root or not found (callers keep their own not-found handling).
 */
export function attachmentHostId(state, instanceId) {
  if (!state || instanceId == null) return instanceId ?? null;

  let ref = findCard(state, instanceId);
  // `seen` only guards a malformed state that points `attachedTo` at itself or into a
  // cycle; a well-formed state has at most one hop (evolutions attach to the Basic).
  const seen = new Set();
  while (isAttached(ref?.card) && !seen.has(ref.card.instanceId)) {
    seen.add(ref.card.instanceId);
    ref = findCard(state, ref.card.attachedTo);
  }
  return ref?.card?.instanceId ?? instanceId;
}

/**
 * Locates all cards attached to a given card instance.
 *
 * @param {object} state
 * @param {number} targetInstanceId
 * @returns {object[]}
 */
export function getAttachedCards(state, targetInstanceId) {
  if (!state || targetInstanceId == null) return [];
  const attached = [];

  for (const player of Object.values(state.players || {})) {
    for (const zoneId of PLAYER_ZONES) {
      const zone = player.zones?.[zoneId];
      if (!Array.isArray(zone)) continue;
      for (const card of zone) {
        if (card?.attachedTo === targetInstanceId) {
          attached.push(card);
        }
      }
    }
  }

  return attached;
}

/**
 * Deterministic fingerprint of GameState.
 * When playerId is provided, returns the hash matching the client's boardHash (hashBoardSnapshot).
 * When omitted, produces a combined deterministic hash of the entire game.
 *
 * @param {object} state
 * @param {string} [playerId]
 * @returns {string}
 */
function playerHashZones(state, playerId) {
  const player = state.players?.[playerId];
  if (!player) return null;
  return {
    ...player.zones,
    stadium: state.stadium ? [state.stadium] : [],
  };
}

export function hashState(state, playerId) {
  if (!state) return '';

  if (playerId) {
    const zones = playerHashZones(state, playerId);
    if (!zones) return '';
    return hashBoardSnapshot(zones);
  }

  // Entire game state deterministic hash
  const playerIds = Object.keys(state.players || {}).sort();
  const playerHashes = playerIds.map((id) => `${id}:${hashState(state, id)}`).join(';');
  const stadiumHash = state.stadium
    ? hashBoardSnapshot({ stadium: [state.stadium] })
    : 'stadium:none';

  return `v:${state.stateVersion}|turn:${state.turn?.player},${state.turn?.number},${state.turn?.phase}|stadium:${stadiumHash}|players:${playerHashes}${zoneRolesHash(state)}`;
}

// Design 094: swapped sides join the hash; a state with none hashes as it always has.
function zoneRolesHash(state) {
  const swapped = Object.keys(state.zoneRoles || {}).filter((id) => state.zoneRoles[id]).sort();
  return swapped.length > 0 ? `|roles:${swapped.join(',')}` : '';
}

/**
 * Per-zone hash map for one player — the same zones `hashState(state, playerId)`
 * joins into one string, kept separate so a sync check can name exactly which
 * zone diverged (design 002 slice 3.11).
 *
 * @param {object} state
 * @param {string} playerId
 * @returns {Record<string, string>|null} null when the player doesn't exist.
 */
export function hashStateZones(state, playerId) {
  if (!state) return null;
  const zones = playerHashZones(state, playerId);
  return zones ? hashZoneMap(zones) : null;
}

// A flag holding an object or a list (abilitiesUsed, evolved, energyAttachPlan, …) is written in
// place by its handler: each is copied, so a command never writes into the state it was given (the
// Distortion World probe and dry-runs apply one command to the same state several times).
function cloneFlags(flags) {
  const out = { ...flags };
  for (const [key, value] of Object.entries(out)) {
    if (Array.isArray(value)) out[key] = [...value];
    else if (value && typeof value === 'object') out[key] = { ...value };
  }
  return out;
}

// The fields `cloneGameState` copies one by one.
const CLONED_BY_NAME = new Set(['turn', 'pendingChoice', 'commandLog', 'stadium', 'players', 'zoneRoles', 'zoneFrame']);

/**
 * Deep clones a GameState object.
 *
 * @param {object} state
 * @returns {object}
 */
export function cloneGameState(state) {
  if (!state) return null;
  const cloned = {
    ...state,
    turn: { ...state.turn },
    pendingChoice: state.pendingChoice ? JSON.parse(JSON.stringify(state.pendingChoice)) : null,
    commandLog: state.commandLog.map((cmd) => ({ ...cmd, payload: { ...cmd.payload } })),
    stadium: state.stadium ? cloneCard(state.stadium) : null,
    players: {},
  };
  // Design 094: the role-swap record and, inside a command, the frame (zone-roles.mjs).
  if (state.zoneRoles) cloned.zoneRoles = { ...state.zoneRoles };
  if (state.zoneFrame) cloned.zoneFrame = { ...state.zoneFrame };
  // Any other field holding an object or a list is a queue an effect keeps between choices
  // (`__koToolCounters`, `queuedStadiumEvolves`, `pendingEffects`, …) and writes in place: copied
  // whole, so a command never writes into the state it was given.
  for (const [key, value] of Object.entries(state)) {
    if (value && typeof value === 'object' && !CLONED_BY_NAME.has(key)) cloned[key] = structuredClone(value);
  }

  for (const [id, player] of Object.entries(state.players || {})) {
    cloned.players[id] = {
      ...player,
      flags: cloneFlags(player.flags),
        oncePerGame: {
          vstarUsed: Boolean(player.oncePerGame?.vstarUsed),
          gxUsed: Boolean(player.oncePerGame?.gxUsed),
        },
      deckList: Array.isArray(player.deckList) ? [...player.deckList] : [],
      zones: {},
    };
    for (const zoneId of PLAYER_ZONES) {
      cloned.players[id].zones[zoneId] = (player.zones?.[zoneId] || []).map(cloneCard);
    }
  }

  return cloned;
}
