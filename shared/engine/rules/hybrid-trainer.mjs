// Hybrid Trainers: a homebrew card that plays either as the Pokémon Tool it prints or as the Item
// it restyles. The player picks the mode when it is played (effects/trainer.mjs). Pure and DOM-free.

import { isCustomCardId } from '../../custom-sets/custom-set-schema.mjs';

// Mega Signal, Ascended Heroes 193 (corpus out/pkmn-trainer-cards.json; the source printing of
// customhb 491, me02.5-193): the Item half of the homebrew Tool.
export const MEGA_SIGNAL_ITEM_TEXT =
  'Search your deck for a Mega Evolution Pokémon ex, reveal it, and put it into your hand. Then, shuffle your deck.';

const kindOf = (card) =>
  `${card?.type || ''} ${card?.trainerType || ''} ${[].concat(card?.subtypes || []).join(' ')}`.toLowerCase();

/**
 * The printed Mega Signal (ASC 193 / MEG 121, 171) is an Item that searches the deck; the homebrew
 * one is a Pokémon Tool (or any custom-set card) of the same name.
 */
export function isHomebrewMegaSignal(card) {
  if (String(card?.name || '').trim().toLowerCase() !== 'mega signal') return false;
  return isCustomCardId(card?.id) || kindOf(card).includes('tool');
}

/**
 * The Item text a hybrid Tool can be played as instead of attached, or null for any other card.
 * @param {object|null} card
 * @returns {string|null}
 */
export function hybridItemText(card) {
  if (!kindOf(card).includes('tool')) return null;
  return isHomebrewMegaSignal(card) ? MEGA_SIGNAL_ITEM_TEXT : null;
}
