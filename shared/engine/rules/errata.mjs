/**
 * @file Official errata (design 075 slice 24): replacement wording keyed by TCGdex id, applied
 * where card data enters the engine (createCard and the cardStats hydration, beside D202's
 * legacy Trainer typing). Every row quotes its compendium ruling verbatim; the texts are kept
 * in .agent/designs/refs/075-ruling-texts.md. Leaf module: no engine imports.
 */

// Ruling 1104: "The wording of PlusPower is now as follows, … This card no longer attaches to a
// Pokémon when used." Every printing that still attaches (TCGdex ids).
const PLUSPOWER_TEXT =
  "During this turn, your Pokémon's attacks do 10 more damage to the Active Pokémon (before applying Weakness and Resistance).";
const PLUSPOWER_ERRATA = { text: PLUSPOWER_TEXT, trainerType: 'Item' };

const ERRATA = {
  // Ruling 708: EX Hidden Legends Machamp — Weakness applies to Brick Smash.
  'ex5-9': {
    attacks: {
      'Brick Smash':
        "This attack's damage isn't affected by Resistance, Poké-Powers, Poké-Bodies, or any other effects on the Defending Pokémon.",
    },
  },
  // Ruling 705: EX Hidden Legends Feebas — Ascension flips first (Vulpix's Ascension does not).
  'ex5-61': {
    attacks: {
      Ascension:
        'Flip a coin. If heads, search your deck for a card that evolves from Feebas and put it on Feebas. (This counts as evolving Feebas.) Shuffle your deck afterward.',
    },
  },
  // Ruling 727: Secret Wonders Banette — Ghost Head can't Knock Out Banette.
  'dp3-23': {
    attacks: {
      'Ghost Head':
        "Put as many damage counters as you like on Banette. (You can't Knock Out Banette.) Put that many damage counters on the Defending Pokémon.",
    },
  },
  // Ruling 725: Stormfront Gengar — Fainting Spell Knocks Out the Attacking Pokémon.
  'dp7-18': {
    abilities: {
      'Fainting Spell':
        'Once during your opponent\'s turn, if Gengar would be Knocked Out by damage from an attack, you may flip a coin. If heads, the Attacking Pokémon is Knocked Out.',
    },
  },
  'base1-84': PLUSPOWER_ERRATA,
  'base4-113': PLUSPOWER_ERRATA,
  'dp1-109': PLUSPOWER_ERRATA,
  'dp3-121': PLUSPOWER_ERRATA,
  'pl1-112': PLUSPOWER_ERRATA,
  'hgss2-80': PLUSPOWER_ERRATA,
};

// Replaces the text of each named row; a row that also carries TCGdex's `effect` gets it too.
const rewriteNamed = (entries, replacements) =>
  entries.map((entry) => {
    const text = entry ? replacements[entry.name] : null;
    if (text == null) return entry;
    return { ...entry, text, ...(entry.effect != null ? { effect: text } : {}) };
  });

/**
 * The card with its errata applied, or the same card when `card.id` has none. Pure: a matched
 * card is copied, never mutated. Attack and Ability rows are matched by printed name, so a row
 * the card data doesn't carry yet (before hydration) is left alone.
 */
export function applyErrata(card) {
  const errata = card?.id ? ERRATA[card.id] : null;
  if (!errata) return card;
  const out = { ...card };
  if (errata.attacks && Array.isArray(card.attacks)) out.attacks = rewriteNamed(card.attacks, errata.attacks);
  if (errata.abilities && Array.isArray(card.abilities)) out.abilities = rewriteNamed(card.abilities, errata.abilities);
  if (errata.text != null && (card.text != null || card.effect != null)) {
    out.text = errata.text;
    if (card.effect != null) out.effect = errata.text;
  }
  if (errata.trainerType) out.trainerType = errata.trainerType;
  return out;
}

/** The TCGdex ids that carry errata (for tests and audits). */
export const ERRATA_IDS = Object.freeze(Object.keys(ERRATA));
