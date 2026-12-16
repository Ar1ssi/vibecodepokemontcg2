// Fossil Items played as Basic Pokémon: Unidentified / Rare / Antique Fossils and the legacy
// Mysterious, Claw, Root, Helix, Dome, Skull, Armor Fossils and Old Amber. In play the card is a
// Pokémon (so it can evolve and be targeted as one); anywhere else it is the Item again.

import { unguarded } from '../stack-guard.mjs';
import { isAttached } from '../pokemon-in-play.mjs';

// "Play this card as if it were a 60-HP Basic {C} Pokémon" / "… a 60-HP Colorless Basic Pokémon"
// (TCGdex) / "Play Skull Fossil as if it were a Colorless Basic Pokémon" / "… a Basic Pokémon".
const PLAY_AS_POKEMON =
  /play (?:this card|[^.]{1,40}?) as if it were an? (?:(\d+)[- ]hp )?(?:(?:\{c\}|colorless) )?basic (?:(?:\{c\}|colorless) )?pok[eé]mon/i;
const NO_CONDITIONS = /can[’']t be (?:affected by (?:any )?special conditions|asleep, confused, paralyzed, or poisoned)/i;
// Lillie's Poké Doll: "If this Pokémon is Knocked Out by damage from an opponent's
// attack, the opponent can't take any Prize cards for it." (ruling 336)
export const NO_PRIZE_ON_KO = /can[’']t take any prize cards? for it/i;

const DEFAULT_FOSSIL_HP = 60;

// Fields the Item-to-Pokémon change overwrites; restored when the card leaves play. The Item's
// play text is set aside too: the engine reads `text` ahead of `abilities` as a Pokémon's
// Ability text, which hid the Antique Fossils' printed Abilities (Domed Armor, Protective Cover).
const ORIGIN_FIELDS = ['type', 'supertype', 'stage', 'hp', 'types', 'retreatCost', 'text', 'effect'];

const IN_PLAY_ZONES = new Set(['active', 'bench']);

function cardText(card) {
  const source = card?.fossilOrigin || card;
  return [source?.text, source?.effect].flat().filter(Boolean).join(' ');
}

/** The printed "play as a Basic Pokémon" clause: `{ hp }` (hp null when unprinted), or null. */
export function parseFossilPlay(text) {
  const match = String(text || '').match(PLAY_AS_POKEMON);
  if (!match) return null;
  return { hp: match[1] ? Number(match[1]) : null };
}

/**
 * Items that fetch Fossil cards by name (normalized lowercase text):
 *   Fossil Excavation Map FLI 107 — Choose 1: from the deck, or from the discard pile.
 *   Fossil Excavation Kit FCO 101 — "Put 2 in any combination of Helix Fossil Omanyte, …".
 */
export function parseNamedFossilSearch(lower) {
  const map = String(lower || '').match(
    // TCGdex bullets the modes ("Choose 1:\n\n•Search …\n•Put …"); the corpus runs them inline.
    /^choose 1:[\s•]*search your deck for an? ([a-z' ]+? fossil) card, reveal it, and put it into your hand\.\s*then, shuffle your deck\.[\s•]*put an? \1 card from your discard pile into your hand/
  );
  if (map) return { type: 'searchOrRecover', what: map[1] };
  const kit = String(lower || '').match(
    /^put (\d+) in any combination of ([^.]*fossil[^.]*?) cards from your discard pile into your hand/
  );
  if (kit) {
    const names = kit[2].replace(/,\s*(?:or\s+)?/g, ' or ');
    return { type: 'recursion', what: names, count: Number(kit[1]), from: 'discard' };
  }
  return null;
}

/** True for a Trainer card whose own text says it is played as a Basic Pokémon. */
export function isFossilItem(card) {
  if (!card) return false;
  if (card.fossilOrigin) return true;
  const trainer = card.supertype === 'Trainer' || /trainer|item/i.test(String(card.type || ''));
  return trainer && parseFossilPlay(cardText(card)) != null;
}

/**
 * Turns a Fossil Item into the Basic {C} Pokémon it is played as. HP: the printed "N-HP"
 * clause, else the card's own printed HP (TCGdex carries it for every fossil), else 60.
 */
export function becomeFossilPokemon(card, { hp = null, turnNumber = null } = {}) {
  if (!card) return card;
  if (!card.fossilOrigin) {
    card.fossilOrigin = Object.fromEntries(ORIGIN_FIELDS.map((f) => [f, card[f] ?? null]));
  }
  const printedText = cardText(card);
  const printedHp = parseFossilPlay(printedText)?.hp;
  Object.assign(card, {
    type: 'Pokémon',
    supertype: 'Pokémon',
    stage: 'Basic',
    hp: hp || printedHp || Number(card.fossilOrigin.hp) || DEFAULT_FOSSIL_HP,
    types: ['Colorless'],
    retreatCost: [],
    text: null,
    effect: null,
    playedAsPokemon: true,
    fossilCantRetreat: true,
  });
  if (NO_CONDITIONS.test(printedText)) card.fossilNoConditions = true;
  if (NO_PRIZE_ON_KO.test(printedText)) card.noPrizeOnKo = true;
  if (turnNumber != null) card.enteredPlayTurn = turnNumber;
  return card;
}

/** Restores the Item a fossil was before it was played. */
export function revertFossilPokemon(card) {
  if (!card?.fossilOrigin) return card;
  for (const field of ORIGIN_FIELDS) card[field] = card.fossilOrigin[field];
  delete card.fossilOrigin;
  delete card.playedAsPokemon;
  delete card.fossilCantRetreat;
  delete card.fossilNoConditions;
  return card;
}

const hasEvolvedFrom = (zoneCards, card) =>
  zoneCards.some((c) => c !== card && c.attachedTo === card.instanceId && (c.stage || c.evolvesFrom));

/**
 * Why `card` cannot be discarded by its own "At any time during your turn, you may discard this
 * card from play" clause, or null. Once something has evolved from it, only the evolution's text
 * applies, so the clause is gone.
 *
 * @param {object[]} zoneCards the zone the card sits in (attached cards included)
 */
export function fossilDiscardBlockReason(zoneCards, card) {
  if (!card?.fossilOrigin || isAttached(card)) {
    return 'Only a Fossil played as a Pokémon can be discarded from play this way.';
  }
  if (hasEvolvedFrom(zoneCards || [], card)) {
    return 'An evolved Fossil can no longer be discarded from play.';
  }
  return null;
}

/**
 * Post-command sweep: a fossil that left play (discarded, Knocked Out, returned to hand or
 * deck) is the Item again, and its own "can't retreat / no Special Conditions" clauses only
 * bind while nothing has evolved from it.
 */
export function settleFossilCards(state) {
  for (const player of Object.values(state?.players || {})) {
    for (const [zoneId, zone] of Object.entries(player?.zones || {})) {
      if (!Array.isArray(zone)) continue;
      for (const card of zone) {
        if (!card?.fossilOrigin) continue;
        if (!IN_PLAY_ZONES.has(zoneId) || isAttached(card)) {
          revertFossilPokemon(card);
          continue;
        }
        // A printed-stats resync (room.mjs cardStats) can write the Item text back. The text is this
        // stored card's own (the Fossil Item it was played as), whatever has evolved from it since.
        const itemText = unguarded(() => card.text);
        if (itemText && !card.fossilOrigin.text) card.fossilOrigin.text = itemText;
        card.text = null;
        card.effect = null;
        const evolved = hasEvolvedFrom(zone, card);
        card.fossilCantRetreat = !evolved;
        if (evolved) delete card.fossilNoConditions;
        else if (NO_CONDITIONS.test(cardText(card))) card.fossilNoConditions = true;
      }
    }
  }
}
