/**
 * @file Design 094 (Distortion World) on the client: what an authoritative view's `zoneRoles` means
 * for one seat. The view stays physical — the mat still draws an Active Spot and a Bench row — and
 * `zoneRoles[playerId]` only says that the side's roles are exchanged: every Pokémon on its Bench
 * row is an Active Pokémon (a "fighter") and the Pokémon in its Active Spot is its one Benched
 * Pokémon (the "reserve"). Pure and DOM-free, so the inspector, glow, drag and bot paths that read
 * it run under `node --test`.
 */

const SWAP = { active: 'bench', bench: 'active' };

/**
 * Whether a view side's roles are exchanged.
 * @param {object|null} view authoritative view
 * @param {'you'|'them'} side
 * @returns {boolean}
 */
export function seatSwapped(view, side) {
  const playerId = view?.[side]?.playerId;
  return Boolean(playerId && view?.zoneRoles?.[playerId]);
}

/**
 * The zone a physical zone plays as: on a swapped side the Bench row is the Active role and the
 * Active Spot the Bench role. Any other zone (or an unswapped side) is itself.
 * @param {string} zoneId physical zone id
 * @param {boolean} swapped
 * @returns {string}
 */
export function roleZoneOf(zoneId, swapped) {
  return swapped && SWAP[zoneId] ? SWAP[zoneId] : zoneId;
}

/**
 * The server's verdict for one in-play Pokémon of the side (reduce/action-verdicts.mjs): a fighter's
 * entry in `pokemon`, or the top-level verdict when it is the Pokémon in the Active Spot. Each
 * carries the `activeId` it describes. A Benched Pokémon of a normal board has one only for the
 * attacks that print the Bench clause (`bench`: `attacks` alone, no Retreat). null when the view
 * judged no such Pokémon.
 * @param {object|null} verdicts the side's `actionVerdicts`
 * @param {number|null} rootId the Pokémon's in-play root
 * @returns {object|null}
 */
export function verdictsForPokemon(verdicts, rootId) {
  if (!verdicts || rootId == null) return null;
  const fighter = verdicts.pokemon?.[rootId];
  if (fighter) return { ...fighter, activeId: rootId };
  if (verdicts.activeId === rootId) return verdicts;
  const benched = verdicts.bench?.[rootId];
  return benched ? { ...benched, activeId: rootId } : null;
}

/**
 * The fighters of a swapped side whose verdict allows an attack, in instance-id order. Empty for a
 * view with no `pokemon` map (a normal board).
 * @param {object|null} verdicts
 * @returns {number[]}
 */
export function fightersThatCanAttack(verdicts) {
  return Object.entries(verdicts?.pokemon || {})
    .filter(([, verdict]) => (verdict?.attacks || []).some((attack) => attack?.allowed))
    .map(([id]) => Number(id));
}

/**
 * What a drag between the Active Spot and the Bench row of a swapped side asks for (R6): the fighter
 * named goes to the Active Spot and the reserve comes onto the row — a `retreat` naming the fighter
 * as `ownActiveId` and the reserve as `benchInstanceId`. A fighter dropped on the Active Spot, or the
 * reserve dropped on a fighter, names both; the reserve dropped on the empty row names only itself
 * (the server asks which fighter when there are several). null for any other drag.
 * @param {{ fromZone: string, toZone: string, draggedId: number|null, targetId: number|null,
 *   reserveId: number|null, attached?: boolean }} drag physical zones and instance ids
 * @returns {{ ownActiveId?: number, benchInstanceId?: number }|null}
 */
export function swappedRetreatFor({ fromZone, toZone, draggedId, targetId = null, reserveId = null, attached = false }) {
  if (attached || draggedId == null) return null;
  if (fromZone === 'bench' && toZone === 'active') {
    return { ownActiveId: draggedId, ...(reserveId != null ? { benchInstanceId: reserveId } : {}) };
  }
  if (fromZone === 'active' && toZone === 'bench') {
    return { benchInstanceId: draggedId, ...(targetId != null ? { ownActiveId: targetId } : {}) };
  }
  return null;
}
