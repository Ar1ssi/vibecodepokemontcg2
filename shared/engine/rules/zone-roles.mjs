/**
 * @file Role-swap Stadiums (design 094). Distortion World, the user's scan of 2026-12-09 (unreleased
 * Homebrew card, verbatim): "While this Stadium is in play, each player's Bench is treated as their
 * Active Spot, and each player's Active Spot is treated as their Bench. Any of a player's Benched
 * Pokémon can attack any of their opponent's Benched Pokémon. Apply Weakness and Resistance for
 * Benched Pokémon. / If this card is played and either player has only 1 Pokémon in play, that
 * player moves that Pokémon to their Bench. / When this card leaves play and a player's Active Spot
 * is empty, that player moves 1 of their Pokémon to the Active Spot."
 * Only the first sentence is recognised; the rest follows from the role swap and the existing
 * promotion settle. `settleZoneRoles` runs from the command tail, like `settlePrizeStadium`.
 */

import { flipSide } from '../zone-roles.mjs';
import { rootsIn, unattachedIn } from '../pokemon-in-play.mjs';
import { benchCleanup } from '../reduce/retreat.mjs';
import { stadiumFor } from './ability-combat.mjs';
import { cardPrintedText } from './trainer-card-text.mjs';

// Both printed wordings: "each player's Bench … and each player's Active Spot …" (second scan) and
// "each players Bench … and their Active Spot …" (first scan).
const ROLE_SWAP =
  /each player'?s bench is treated as their active spot,? and (?:each player'?s |their )active spot is treated as their bench/;

const cardOf = (stadium) => stadium?.card || stadium || null;

function isStadiumCard(card, text) {
  const typing = [card?.trainerType, card?.type, ...(Array.isArray(card?.subtypes) ? card.subtypes : [])];
  return typing.some((t) => String(t || '').toLowerCase() === 'stadium') || /\bthis stadium\b/.test(text);
}

/** Whether `card` (a Stadium, or the Stadium slot's wrapper) swaps the Bench and the Active Spot. */
export function isRoleSwapStadium(card) {
  const stadium = cardOf(card);
  if (!stadium) return false;
  const text = cardPrintedText(stadium).toLowerCase().replace(/[‘’]/g, "'");
  return isStadiumCard(stadium, text) && ROLE_SWAP.test(text);
}

/**
 * Whether `playerId`'s side should be swapped now: rules on and a role-swap Stadium in play that
 * reaches the side (`stadiumFor` returns null under Dragonite ex Not For You, R17).
 */
export function rolesImpliedFor(state, playerId) {
  return Boolean(state?.rulesEnabled) && isRoleSwapStadium(stadiumFor(state, playerId));
}

// The array a side's physical zone is held in right now, framed or not.
function physicalZone(draft, playerId, zoneId) {
  const zones = draft.players[playerId].zones;
  if (!draft.zoneFrame?.[playerId]) return zones[zoneId];
  return zoneId === 'active' ? zones.bench : zones.active;
}

// The new role-Active zone has nobody while the new role-Bench has a Pokémon: the existing promotion
// settle moves one over (paragraph 2 on entry, paragraph 3 on leaving).
function markPromotionIfEmpty(player) {
  if (player.promotionPending) return;
  if (unattachedIn(player.zones.active).length === 0 && rootsIn(player.zones.bench).length > 0) {
    player.promotionPending = 'distortion';
  }
}

function enterRoles(draft, playerId, { source, events }) {
  for (const root of unattachedIn(physicalZone(draft, playerId, 'active'))) benchCleanup(root);
  if (!draft.zoneFrame?.[playerId]) flipSide(draft, playerId, { at: events.length });
  draft.zoneRoles = { ...(draft.zoneRoles || {}), [playerId]: true };
  events.push({ type: 'zoneRolesChanged', playerId, swapped: true, source });
  markPromotionIfEmpty(draft.players[playerId]);
}

function leaveRoles(draft, playerId, { source, events }) {
  const player = draft.players[playerId];
  for (const root of unattachedIn(physicalZone(draft, playerId, 'bench'))) benchCleanup(root);
  if (draft.zoneFrame?.[playerId]) flipSide(draft, playerId, { at: events.length });
  const roles = { ...(draft.zoneRoles || {}) };
  delete roles[playerId];
  draft.zoneRoles = roles;
  delete player.activeFocus;
  events.push({ type: 'zoneRolesChanged', playerId, swapped: false, source });
  markPromotionIfEmpty(player);
}

/**
 * Command-tail sweep, run just before the first `settlePromotionChoices`: brings each side's roles
 * in line with the Stadium in play. Entering cleans the Pokémon in the Active Spot (it becomes
 * Benched); leaving cleans every Pokémon on the Bench row. Roles never change while a choice is
 * open (R16): the sweep waits for the chain to close.
 * @param {object} draft command draft (framed for the sides swapped when the command started)
 * @param {{ events: object[] }} options
 */
export function settleZoneRoles(draft, { events }) {
  if (!draft?.players || draft.pendingChoice) return;
  const swappedNow = Object.values(draft.zoneRoles || {}).some(Boolean);
  if (!swappedNow && !(draft.rulesEnabled && isRoleSwapStadium(draft.stadium))) return;
  const stadium = isRoleSwapStadium(draft.stadium) ? draft.stadium : null;
  const source = stadium?.instanceId ?? cardOf(stadium)?.instanceId ?? null;
  for (const playerId of Object.keys(draft.players)) {
    if (!draft.players[playerId]?.zones) continue;
    const implied = rolesImpliedFor(draft, playerId);
    if (implied === Boolean(draft.zoneRoles?.[playerId])) continue;
    if (implied) enterRoles(draft, playerId, { source, events });
    else leaveRoles(draft, playerId, { source, events });
  }
}
