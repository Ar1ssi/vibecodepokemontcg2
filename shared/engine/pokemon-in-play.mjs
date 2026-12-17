// How a Pokémon in play is stored, in one place (D40, design 093). An evolved Pokémon is its
// Basic — the root, a card attached to nothing — with the Evolution cards attached to it. The root
// keeps the instanceId, the damage, the Special Conditions and the markers; what the Pokémon *is*
// (name, HP, attacks, Weakness, Retreat Cost, …: PRINTED_FIELDS) is printed on the top card.
// Read state off the root. Read what the Pokémon is off its view (`evolvedView`, an entry's
// `printed`). Read one card of a stack as itself with `cardItself`. In test runs a printed field
// read straight off the root of an evolved Pokémon throws (stack-guard.mjs). Pure and DOM-free.

import { isAttached, isPokemon, isRoot } from './cards.mjs';
import { normalizeStage, STAGE_RANK } from './rules/evolution.mjs';
import { PRINTED_FIELDS, armInOpenSession, guardSession, unguarded } from './stack-guard.mjs';

const IN_PLAY_ZONES = ['active', 'bench'];

// The two card-level predicates live with the other card predicates; they are part of this accessor.
export { isAttached, isRoot };

/** The cards of a list that are attached to nothing. */
export function unattachedIn(cards) {
  return (cards || []).filter(isRoot);
}

/** The Pokémon of a list of in-play cards, as their roots. */
export function rootsIn(cards) {
  return (cards || []).filter((card) => isRoot(card) && isPokemon(card));
}

// Design 094 § Focus: under a role swap a side may have several Active Pokémon. `activeFocus`
// (`{ id, among }`, `among` = the Active ids when it was set) says which one "the Active Pokémon"
// means: the focus while it is Active; else a newcomer (an Active not in `among` — "the new Active
// Pokémon"); else none (vacated). Unfocused reads of a side with 2+ Actives are noted in the open
// ledgers (innermost last), so the caller can tell whether the choice of Active mattered.
const ledgers = [];

/** The player's Active Pokémon, as its root; null when there is none (see the focus note above). */
export function activeOf(player) {
  const zone = player?.zones?.active;
  if (!zone) return null;
  const focus = player.activeFocus;
  if (focus) return focusedActive(zone, focus);
  const first = zone.find(isRoot) || null;
  if (first && ledgers.length > 0) noteUnfocusedRead(player, zone);
  return first;
}

function focusedActive(zone, focus) {
  let newcomer = null;
  for (const card of zone) {
    if (!isRoot(card)) continue;
    if (card.instanceId === focus.id) return card;
    if (!newcomer && !(focus.among || []).includes(card.instanceId)) newcomer = card;
  }
  return newcomer;
}

function noteUnfocusedRead(player, zone) {
  let roots = 0;
  for (const card of zone) if (isRoot(card)) roots += 1;
  if (roots < 2) return;
  const ledger = ledgers.at(-1);
  const side = player.playerId ?? null;
  if (ledger.misses.has(side)) return;
  ledger.misses.add(side);
  if (!ledger.firstSite) ledger.firstSite = String(new Error().stack || '').split('\n').slice(2, 5).join('\n');
}

/** Makes `id` "the Active Pokémon" of `player` for the effect being resolved (design 094). */
export function setActiveFocus(player, id) {
  if (!player?.zones) return;
  player.activeFocus = { id, among: (player.zones.active || []).filter(isRoot).map((card) => card.instanceId) };
}

/** Removes the player's focus: "the Active Pokémon" is the first Active again. */
export function clearActiveFocus(player) {
  if (player && 'activeFocus' in player) delete player.activeFocus;
}

/**
 * Runs `visit(root)` for each Active Pokémon of `player` (R12: an automatic effect naming "the
 * Active Pokémon" with nobody to choose applies to every one), each with the focus on it, and puts
 * the focus back as it was. With fewer than two Actives it is one `visit` of the Active (or null),
 * whatever the focus says: a lone remaining Active is still Active.
 * @param {object} player
 * @param {(root: object|null) => void} visit
 */
export function forEachActive(player, visit) {
  const zone = player?.zones?.active || [];
  const roots = zone.filter(isRoot);
  if (roots.length < 2) {
    visit(roots[0] || null);
    return;
  }
  const hadFocus = 'activeFocus' in player;
  const previous = player.activeFocus;
  try {
    for (const root of roots) {
      if (!zone.includes(root)) continue;
      setActiveFocus(player, root.instanceId);
      visit(root);
    }
  } finally {
    if (hadFocus) player.activeFocus = previous;
    else delete player.activeFocus;
  }
}

/**
 * Opens a ledger of unfocused "the Active Pokémon" reads of sides with 2+ Actives. Close it with
 * `disarmActiveLedger`.
 * @returns {{ misses: Set<string|null>, firstSite: string|null }}
 */
export function armActiveLedger() {
  const ledger = { misses: new Set(), firstSite: null };
  ledgers.push(ledger);
  return ledger;
}

/**
 * Closes a ledger opened by `armActiveLedger`.
 * @returns {{ misses: (string|null)[], firstSite: string|null }} the sides read unfocused, by playerId
 */
export function disarmActiveLedger(ledger) {
  const index = ledgers.lastIndexOf(ledger);
  if (index >= 0) ledgers.splice(index, 1);
  return { misses: [...(ledger?.misses || [])], firstSite: ledger?.firstSite || null };
}

/** The player's Active Pokémon, as their roots: [] or one today; several under a role swap (design 094). */
export function activesOf(player) {
  return rootsIn(player?.zones?.active);
}

/** The player's Benched Pokémon, as their roots. */
export function benchRootsOf(player) {
  return unattachedIn(player?.zones?.bench);
}

/** The player's Pokémon in play, Active first, as their roots. */
export function rootsOf(player) {
  return [...unattachedIn(player?.zones?.active), ...benchRootsOf(player)];
}

const inPlayCardsOf = (player) => [...(player?.zones?.active || []), ...(player?.zones?.bench || [])];

function stageRank(card) {
  return STAGE_RANK[normalizeStage(card?.stage) || 'Basic'] ?? 0;
}

// A root without an instanceId has no stack: `attachedTo === undefined` would match every
// unattached card in the zone.
function evolutionCardsOn(zoneCards, root) {
  if (root?.instanceId == null) return [];
  return (zoneCards || []).filter((card) => card.attachedTo === root.instanceId && isPokemon(card));
}

/**
 * The stage a Pokémon in play stands at: 0 Basic, 1 Stage 1, 2 Stage 2, 3 Stage 3. A numbered card
 * is its own stage whatever it was put on (Rare Candy); a card that goes onto any stage (the
 * homebrew Mega, Tera, VMAX, VSTAR, BREAK, LV.X: rank 3) stands one above what is under it, so a
 * homebrew VMAX is Stage 1 on a Basic, Stage 2 on a Stage 1 and Stage 3 on a Stage 2.
 * @param {object[]} zoneCards Cards in the zone holding the root (active or bench)
 * @param {object} root The in-play Pokémon (a card with no attachedTo)
 * @returns {number}
 */
export function stageLevelOf(zoneCards, root) {
  return unguarded(() =>
    evolutionCardsOn(zoneCards, root)
      .sort((a, b) => stageRank(a) - stageRank(b))
      .reduce((level, card) => (stageRank(card) >= 3 ? level + 1 : Math.max(level, stageRank(card))), 0)
  );
}

/**
 * @param {object[]} zoneCards Cards in the zone holding the root (active or bench)
 * @param {object} root The in-play Pokémon (a card with no attachedTo)
 * @returns {object} The highest-stage Pokémon card in the stack; the root when unevolved
 */
export function topPokemonCard(zoneCards, root) {
  if (!root) return root;
  return unguarded(() =>
    evolutionCardsOn(zoneCards, root).reduce((top, card) => (stageRank(card) >= stageRank(top) ? card : top), root)
  );
}

/** `topPokemonCard` for a root wherever it stands among the player's Pokémon in play. */
export function topCardOf(player, root) {
  return topPokemonCard(inPlayCardsOf(player), root);
}

/**
 * One stored card as itself, whatever is on top of it: a plain copy, free to read. For code whose
 * card text means that one card — devolving, "the Basic under it", an Evolution line, a card
 * leaving the stack. Never a way to read what the Pokémon is.
 * @param {object|null} card
 * @returns {object|null}
 */
export function cardItself(card) {
  return card ? unguarded(() => ({ ...card })) : card;
}

/**
 * The Pokémon cards a "use attacks from previous Evolutions" effect may draw from: the Basic and
 * every Evolution card below the current top, in stage order, each as itself. [] when unevolved.
 * @param {object[]} zoneCards Cards in the zone holding the root (active or bench)
 * @param {object} root The in-play Pokémon (a card with no attachedTo)
 * @returns {object[]}
 */
export function priorEvolutionCards(zoneCards, root) {
  const top = topPokemonCard(zoneCards, root);
  if (!top || top === root) return [];
  return [cardItself(root), ...evolutionCardsOn(zoneCards, root).filter((card) => card !== top)];
}

/**
 * The card `card` evolved from: the highest-stage card of the stack ranked below it, or the
 * root when nothing is. Reads the stack after the evolution, so a Rare Candy jump names the Basic.
 * The root comes back as stored: read it through `cardItself`.
 * @param {object[]} zoneCards Cards in the zone holding the root (active or bench)
 * @param {object} root The in-play Pokémon (a card with no attachedTo)
 * @param {object} card An Evolution card in that stack
 * @returns {object}
 */
export function evolvedFromCard(zoneCards, root, card) {
  return unguarded(() => {
    const rank = stageRank(card);
    return evolutionCardsOn(zoneCards, root)
      .filter((c) => c !== card && stageRank(c) < rank)
      .reduce((best, c) => (stageRank(c) >= stageRank(best) ? c : best), root);
  });
}

// The highest-stage card below the top, i.e. the Pokémon a BREAK card evolved from (the root when
// the stack has no other Evolution).
function previousTopPokemonCard(zoneCards, root, top) {
  return evolutionCardsOn(zoneCards, root)
    .filter((card) => card !== top)
    .reduce((best, card) => (stageRank(card) >= stageRank(best) ? card : best), root);
}

// Union of two printed entry lists (attacks / abilities), with the top card's own entry replacing
// the base's on a name collision.
function mergeNamedEntries(baseEntries, topEntries) {
  const merged = Array.isArray(baseEntries) ? [...baseEntries] : [];
  for (const entry of Array.isArray(topEntries) ? topEntries : []) {
    const name = String(entry?.name ?? '').toLowerCase();
    const idx = merged.findIndex((existing) => String(existing?.name ?? '').toLowerCase() === name);
    if (idx >= 0) merged[idx] = entry;
    else merged.push(entry);
  }
  return merged;
}

const isEmptyField = (value) =>
  value === undefined || value === null || (Array.isArray(value) && value.length === 0);

/**
 * Read-only view of an in-play Pokémon: the root's state with the top card's printed fields.
 * A top card whose stats have landed (it has HP) decides every printed field: one it does not
 * print — a Weakness, a Resistance, an Ability — the Pokémon does not have, whatever the cards
 * under it print. A top card still waiting for its stats overrides only what it carries.
 * A BREAK Evolution keeps the previous Evolution's attacks, Ability, Weakness, Resistance and
 * Retreat Cost (its own entries win on a collision).
 * Never write through it; write damage and conditions to the root.
 */
export function evolvedView(zoneCards, root) {
  const top = topPokemonCard(zoneCards, root);
  const view = !top || top === root ? root : unguarded(() => evolvedViewOf(zoneCards, root, top));
  return withGrantedAbilities(view, root);
}

// Aerodactyl VSTAR Ancient Star: "Until this Pokémon leaves play, it gains an Ability that has the
// effect …". The grant lives on the root (cleared when it leaves play, state.mjs) and shows here.
function withGrantedAbilities(view, root) {
  const granted = root?.grantedAbilities;
  if (!Array.isArray(granted) || granted.length === 0) return view;
  return { ...view, abilities: [...(Array.isArray(view.abilities) ? view.abilities : []), ...granted] };
}

function evolvedViewOf(zoneCards, root, top) {
  const view = { ...root, stageLevel: stageLevelOf(zoneCards, root) };
  const loaded = top.hp != null;
  for (const field of PRINTED_FIELDS) {
    if (top[field] !== undefined && top[field] !== null) view[field] = top[field];
    else if (loaded) delete view[field];
  }
  if (loaded && isEmptyField(top.abilities)) view.abilities = [];
  if (normalizeStage(top.stage) === 'BREAK') {
    const base = previousTopPokemonCard(zoneCards, root, top);
    view.attacks = mergeNamedEntries(base?.attacks, top.attacks);
    view.abilities = mergeNamedEntries(base?.abilities, top.abilities);
    for (const field of ['weakness', 'resistance', 'weaknesses', 'resistances', 'retreatCost']) {
      if (isEmptyField(top[field])) view[field] = base?.[field];
    }
  }
  return view;
}

/**
 * The name a player knows a card by. A Pokémon in play is stored as its root card, so an evolved
 * one is named on the card on top of its stack; any other card is named on itself.
 * @param {object} state Game state holding the players' zones
 * @param {object|null} card
 * @returns {string} '' when there is no card or it has no name
 */
export function shownName(state, card) {
  if (!card) return '';
  if (isRoot(card) && isPokemon(card)) {
    for (const player of Object.values(state?.players || {})) {
      for (const zoneId of IN_PLAY_ZONES) {
        const zone = player?.zones?.[zoneId] || [];
        if (zone.some((c) => c.instanceId === card.instanceId)) return topPokemonCard(zone, card).name || '';
      }
    }
  }
  return unguarded(() => card.name) || '';
}

/**
 * One Pokémon in play, its state and what it is kept apart.
 * @typedef {object} PokemonInPlay
 * @property {object} root the stored card: read and write damage, conditions and markers here
 * @property {object} top the card on top of the stack (the root itself when unevolved)
 * @property {object} printed `evolvedView`: what the Pokémon is. Read-only
 * @property {'active'|'bench'} zoneId
 * @property {object[]} zoneCards the zone array holding the stack
 */

function entryOf(zoneCards, zoneId, root) {
  return { root, top: topPokemonCard(zoneCards, root), printed: evolvedView(zoneCards, root), zoneId, zoneCards };
}

function entriesIn(player, zoneId) {
  const zoneCards = player?.zones?.[zoneId] || [];
  return unattachedIn(zoneCards).map((root) => entryOf(zoneCards, zoneId, root));
}

/** @returns {PokemonInPlay[]} the player's Pokémon in play, Active first */
export function pokemonInPlay(player) {
  return IN_PLAY_ZONES.flatMap((zoneId) => entriesIn(player, zoneId));
}

/** @returns {PokemonInPlay|null} the player's Active Pokémon */
export function activePokemon(player) {
  return entriesIn(player, 'active')[0] || null;
}

/** @returns {PokemonInPlay[]} the player's Benched Pokémon */
export function benchPokemon(player) {
  return entriesIn(player, 'bench');
}

/**
 * The Pokémon in play whose stack holds a card: the card itself when it is a root, else the root
 * it is attached to.
 * @param {object} state Game state
 * @param {object|number|null} cardOrId a card, or an instanceId
 * @returns {PokemonInPlay|null} null when the card is not in play
 */
export function pokemonOf(state, cardOrId) {
  const instanceId = typeof cardOrId === 'object' ? cardOrId?.instanceId : cardOrId;
  if (instanceId == null) return null;
  for (const player of Object.values(state?.players || {})) {
    for (const zoneId of IN_PLAY_ZONES) {
      const zoneCards = player?.zones?.[zoneId] || [];
      const card = zoneCards.find((c) => c.instanceId === instanceId);
      if (!card) continue;
      const root = isRoot(card) ? card : zoneCards.find((c) => c.instanceId === card.attachedTo && isRoot(c));
      return root ? entryOf(zoneCards, zoneId, root) : null;
    }
  }
  return null;
}

/**
 * Whether a Pokémon card in play lies under an Evolution that replaces what it prints: its attacks
 * and Abilities are no longer the Pokémon's. A BREAK card keeps the card it went onto in use.
 * @param {object} state Game state
 * @param {object|null} card a card of a stack: its root, or an Evolution card on it
 * @returns {boolean} false for the top card, a card not in play, and a card attached as an Energy or Tool
 */
export function isCoveredInPlay(state, card) {
  if (!card || !isPokemon(card)) return false;
  const entry = pokemonOf(state, card);
  if (!entry || entry.top === card) return false;
  if (normalizeStage(entry.top.stage) !== 'BREAK') return true;
  return unguarded(() => previousTopPokemonCard(entry.zoneCards, entry.root, entry.top)) !== card;
}

const inPlayZonesOf = (state) =>
  Object.values(state?.players || {}).flatMap((player) =>
    IN_PLAY_ZONES.map((zoneId) => player?.zones?.[zoneId]).filter(Array.isArray)
  );

const isEvolvedRootIn = (zoneCards, card) => isRoot(card) && topPokemonCard(zoneCards, card) !== card;

// Asked at every read of an armed card, so it allocates nothing.
function isEvolvedRootInPlay(state, card) {
  for (const player of Object.values(state?.players || {})) {
    for (const zoneId of IN_PLAY_ZONES) {
      const zoneCards = player?.zones?.[zoneId];
      if (Array.isArray(zoneCards) && zoneCards.includes(card)) return isEvolvedRootIn(zoneCards, card);
    }
  }
  return false;
}

// Every Pokémon in play is armed, evolved or not: whether a read is reported is settled at the
// read, so a Pokémon that evolves while the command runs is guarded from that moment, and one
// that devolves or leaves play is itself again.
function armPokemonRoots(state, armRoot) {
  for (const zoneCards of inPlayZonesOf(state)) {
    for (const card of zoneCards) {
      if (isRoot(card) && isPokemon(card)) armRoot(card, () => isEvolvedRootInPlay(state, card));
    }
  }
}

/**
 * Runs `work` with the evolved Pokémon of `state` guarded (stack-guard.mjs) and lifts the guard
 * before returning. Only calls `work` when the guard is off.
 * @param {object} state Game state the work reads
 * @param {() => T} work
 * @returns {T}
 * @template T
 */
export function guardStacks(state, work) {
  return guardSession((armRoot) => armPokemonRoots(state, armRoot), work);
}

/** Guards the evolved Pokémon of a state made inside a `guardStacks` call (the command's draft). */
export function watchStacks(state) {
  armInOpenSession((armRoot) => armPokemonRoots(state, armRoot));
}
