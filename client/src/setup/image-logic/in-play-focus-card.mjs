/**
 * The card the sidebox Attack button opens the card focus with (designs 074 A3, 094).
 *
 * A tap on a Pokémon resolves its card from the clicked <img> (`resolvePreviewCard`). The Attack
 * button has no clicked element, and under server views the zone arrays hold plain data with no
 * image, so the card comes from the renderer's registry: the top of the Pokémon's stack (an
 * evolved Pokémon attacks with its Evolution's attacks, and the server reads `attackIndex`
 * against that card), paired with its <img> the same way a tap pairs them.
 *
 * Pure and DOM-free so it runs under `node --test`.
 */

import { topPokemonCard } from '../../../../shared/engine/pokemon-in-play.mjs';
import { resolvePreviewCard } from './preview-card.mjs';

const isRoot = (card) => card?.instanceId != null && card.attachedTo == null;

/**
 * The focus card of the in-play Pokémon whose root is `root`, or null when it has no rendered
 * image yet.
 *
 * @param {object[]} zoneCards the cards of the zone holding `root`
 * @param {object|null} root
 * @param {Map<number, {element?: object}>} registry apply-view.js's card registry
 * @returns {object|null}
 */
export function focusCardOf(zoneCards, root, registry) {
  if (!root) return null;
  const top = topPokemonCard(zoneCards, root) || root;
  return resolvePreviewCard(null, registry?.get?.(top.instanceId)?.element ?? null);
}

/**
 * The focus card of the Pokémon in the Active Spot, or null when the spot is empty.
 *
 * @param {object[]} activeCards
 * @param {Map} registry
 * @returns {object|null}
 */
export function activeFocusCard(activeCards, registry) {
  const cards = Array.isArray(activeCards) ? activeCards : [];
  return focusCardOf(cards, cards.find(isRoot) || null, registry);
}

/**
 * On a side a role-swap Stadium swaps (design 094): the focus card of a fighter on the Bench row,
 * one the server lets attack (`readyIds`, root ids) before the others, in row order.
 *
 * @param {object[]} benchCards
 * @param {number[]} readyIds
 * @param {Map} registry
 * @returns {object|null}
 */
export function fighterFocusCard(benchCards, readyIds, registry) {
  const cards = Array.isArray(benchCards) ? benchCards : [];
  const ready = new Set(readyIds || []);
  const roots = cards.filter(isRoot);
  const ordered = [...roots.filter((root) => ready.has(root.instanceId)), ...roots.filter((root) => !ready.has(root.instanceId))];
  for (const root of ordered) {
    const card = focusCardOf(cards, root, registry);
    if (card) return card;
  }
  return null;
}
