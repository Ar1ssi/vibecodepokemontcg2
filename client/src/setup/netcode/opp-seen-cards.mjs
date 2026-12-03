// The opponent's known cards: every card of theirs this client has seen face up this game (in play,
// in the discard pile or Lost Zone, their Stadium, revealed hand or Prize cards) and every card of
// theirs an effect revealed to this player. Each physical card (instance) counts once however often
// it moves, so the list reads like the part of their decklist that is known. Pure.

import { isEnergy, isPokemon, isTrainer } from '../../../../shared/engine/cards.mjs';

const SECTIONS = Object.freeze([
  ['pokemon', 'Pokémon'],
  ['trainer', 'Trainer'],
  ['energy', 'Energy'],
  [null, 'Other'],
]);

const VIEW_ZONES = Object.freeze(['active', 'bench', 'board', 'discard', 'lostZone', 'hand', 'prizes']);

/** @returns {{ gameId: string|null, byInstance: Map<number|string, { name: string, supertype: string|null, src: string }> }} */
export function createSeenCards() {
  return { gameId: null, byInstance: new Map() };
}

/** @returns {boolean} whether anything was forgotten */
export function resetSeenCards(seen) {
  const had = seen.byInstance.size > 0;
  seen.byInstance.clear();
  return had;
}

/**
 * The card's printed kind, by the engine's own tests (a deck row's kind travels in `type`). A card
 * known only by name (a reveal event) has no kind yet: its name alone would call Energy Retrieval
 * an Energy. Read unattached, so a Pokémon attached as Energy is still a Pokémon.
 */
function sectionOf(card) {
  if (!card.supertype && !card.type && card.hp == null && !card.stage) return null;
  const printed = { ...card, attachedTo: null };
  if (isTrainer(printed)) return 'trainer';
  if (isEnergy(printed)) return 'energy';
  if (isPokemon(printed)) return 'pokemon';
  return null;
}

/** Remembers one card; a later, fuller sight of the same card fills in what an event left out. */
function note(seen, card) {
  if (!card || card.instanceId == null) return false;
  const name = typeof card.name === 'string' ? card.name.trim() : '';
  if (!name) return false;
  const before = seen.byInstance.get(card.instanceId);
  const same = before?.name === name;
  const next = {
    name,
    supertype: sectionOf(card) ?? (same ? before.supertype : null),
    src: (typeof card.src === 'string' && card.src) || (same ? before.src : ''),
  };
  if (same && before.supertype === next.supertype && before.src === next.src) return false;
  seen.byInstance.set(card.instanceId, next);
  return true;
}

/**
 * Notes the opponent's face-up cards in an applied view. A view of another game (a new room)
 * starts the list again.
 * @returns {boolean} whether the list changed
 */
export function noteView(seen, view) {
  if (!view || typeof view !== 'object') return false;
  let changed = false;
  if (view.gameId != null && view.gameId !== seen.gameId) {
    // A batch's events are noted before its view, so the first game id adopts what they showed.
    if (seen.gameId != null) changed = resetSeenCards(seen);
    seen.gameId = view.gameId;
  }
  const them = view.them;
  if (!them?.zones) return changed;
  for (const zone of VIEW_ZONES) {
    const cards = them.zones[zone];
    if (!Array.isArray(cards)) continue;
    for (const card of cards) changed = note(seen, card) || changed;
  }
  const stadium = view.stadium;
  if (stadium?.ownerId != null && stadium.ownerId === them.playerId) changed = note(seen, stadium) || changed;
  return changed;
}

/**
 * Notes the opponent's cards an advisory event showed this player: a Trainer they played, or cards
 * of theirs revealed to everyone or to this player. A peek (only its owner looked) shows nothing.
 * @returns {boolean} whether the list changed
 */
export function noteEvent(seen, event, selfPlayerId) {
  if (!event || event.playerId == null || event.playerId === selfPlayerId) return false;
  if (event.type === 'trainerPlayed') {
    return note(seen, { instanceId: event.instanceId, name: event.name, supertype: 'Trainer' });
  }
  if (event.type !== 'cardsRevealed' || event.peek || !Array.isArray(event.cards)) return false;
  const shownTo = event.revealedTo ?? event.toPlayerId ?? null;
  if (shownTo != null && shownTo !== selfPlayerId) return false;
  let changed = false;
  for (const card of event.cards) changed = note(seen, card) || changed;
  return changed;
}

/**
 * The known cards as a decklist: sections in deck order (Pokémon, Trainer, Energy, then any card
 * whose kind is not known yet), each row one card name with its count, most copies first.
 * @returns {{ key: string, title: string, total: number, rows: { name: string, count: number, src: string }[] }[]}
 */
export function seenDecklist(seen) {
  const byName = new Map();
  for (const card of seen.byInstance.values()) {
    const row = byName.get(card.name) ?? { name: card.name, supertype: null, src: '', count: 0 };
    row.count += 1;
    row.supertype ??= card.supertype;
    if (!row.src && card.src) row.src = card.src;
    byName.set(card.name, row);
  }
  const rows = [...byName.values()];
  return SECTIONS.map(([key, title]) => {
    const inSection = rows
      .filter((row) => row.supertype === key)
      .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))
      .map(({ name, count, src }) => ({ name, count, src }));
    return { key: key ?? 'other', title, total: inSection.reduce((sum, row) => sum + row.count, 0), rows: inSection };
  }).filter((section) => section.rows.length > 0);
}
