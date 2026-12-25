/**
 * @file Attacks a Pokémon Tool grants to its holder (design 035, slice 7).
 *
 * TM/Cube Items print their attack in the card text ("{F} → Violent Rage : 10× …")
 * rather than in `attacks[]`, so the server reads either source and returns attacks
 * shaped like printed ones, tagged `granted`. Pure: no state, no randomness.
 * Also owns the Technical Machine attach restriction and end-of-turn discard clause.
 */

import { isEnergy, isPokemon } from '../cards.mjs';
import { isExCard } from './card-classify.mjs';
import { titleTypeForSymbol, typeForSymbol } from './energy-symbols.mjs';
import { cardPrintedText } from './trainer-card-text.mjs';

const ARROW = /[→⇢]/;
// The cost symbols immediately before an arrow ("… discard Fighting Cube 01. {F} →").
const COST_RUN = /((?:\{[A-Za-z]\}\s*)+)$/;
const DAMAGE_SPLIT = /^\s*(.*?)\s*:\s*([0-9]+\s*[+×xX-]?)(?:\s+|$)(.*)$/s;
// Sentence starts that begin an attack's effect text (used when the attack prints no
// damage, so there is no ": <damage>" delimiter to split on).
const EFFECT_STARTERS =
  /(?:^|\s)(The Defending|If |Flip |Devolve |Choose|Before doing damage|This attack|Your opponent|Draw |Put |Search |Each |During |You may|For each|Remove |Attach |Shuffle |Move |Look at|Take |Prevent |Does |Return |Switch |Reveal |Until |Whenever |Once |As long as|When |Then, |You can|Do |Both |At the end|Discard |Knock Out|Heal |Place )/;

/** The printed cost as type names, or null when it holds a symbol that is not an Energy type. */
function parseCost(prefix) {
  const cost = [];
  for (const m of String(prefix || '').matchAll(/\{([A-Za-z])\}/g)) {
    const name = titleTypeForSymbol(m[1]);
    if (!name) return null;
    cost.push(name);
  }
  return cost;
}

function splitBody(body) {
  const damage = body.match(DAMAGE_SPLIT);
  if (damage) {
    return { name: damage[1].trim(), damage: damage[2].trim(), text: damage[3].trim() };
  }
  const starter = body.match(EFFECT_STARTERS);
  if (starter && starter.index > 0) {
    return {
      name: body.slice(0, starter.index).trim(),
      damage: 0,
      text: body.slice(starter.index).trim(),
    };
  }
  return { name: body.trim(), damage: 0, text: '' };
}

/**
 * The attacks `card` grants when attached to a Pokémon: its `attacks[]` when the
 * card data carries them, otherwise the printed "→" lines in its text.
 *
 * @param {object} card
 * @returns {object[]} attacks tagged `granted` ([] when the card grants none)
 */
export function parseGrantedAttacks(card) {
  if (!card) return [];
  const printed = Array.isArray(card.attacks) ? card.attacks.filter((a) => a?.name) : [];
  if (printed.length > 0) return printed.map((a) => ({ ...a, granted: true }));

  const text = cardPrintedText(card);
  const segments = text.split(ARROW);
  if (segments.length < 2) return knownAttacksFor(card);

  const out = [];
  for (let i = 1; i < segments.length; i++) {
    const costPrefix = (segments[i - 1].match(COST_RUN) || [''])[0];
    const body = segments[i].trim();
    if (!body) continue;
    const parsed = splitBody(body);
    const cost = parseCost(costPrefix);
    if (!parsed.name || !cost) continue;
    out.push({ ...parsed, cost, granted: true });
  }
  return out;
}

const normalizeName = (name) =>
  String(name || '')
    .replace(/[‘’]/g, "'")
    .toLowerCase()
    .trim();

// TCGdex ships these Technical Machines with an empty `attacks: [{}]` and no "→" line in
// `effect` (dp6-136, dp6-137), so their attacks come from the pkmncards corpus rows
// (out/pkmn-trainer-cards.json, Legends Awakened 136/137). The printed cost is {@}: no Energy.
const KNOWN_TM_ATTACKS = {
  'technical machine ts-1': {
    name: 'Evoluter',
    damage: 0,
    text:
      'Search your deck for a card that evolves from 1 of your Pokémon and put it onto that Pokémon. (This counts as evolving that Pokémon.) Shuffle your deck afterward.',
    cost: [],
  },
  'technical machine ts-2': {
    name: 'Devoluter',
    damage: 0,
    text:
      "Choose 1 of your opponent's Evolved Pokémon (excluding Pokémon LV.X). Remove the highest Stage Evolution card from that Pokémon and put that card back into your opponent's hand.",
    cost: [],
  },
};

function knownAttacksFor(card) {
  const known = KNOWN_TM_ATTACKS[normalizeName(card?.name)];
  return known ? [{ ...known, granted: true }] : [];
}

const normalizeText = (text) => String(text || '').replace(/[‘’]/g, "'").toLowerCase();

/**
 * True when a Pokémon Tool / Technical Machine discards itself at the end of its owner's
 * turn: SV TMs ("If this card is attached to 1 of your Pokémon, discard it at the end of
 * your turn") and older TM/Cube Items ("At the end of your turn, discard <name>").
 * Pokémon and Energy cards never qualify (Special Energy has its own sweep).
 */
export function toolDiscardsAtEndOfTurn(card) {
  if (!card || isPokemon(card) || isEnergy(card)) return false;
  const t = normalizeText(cardPrintedText(card));
  return /discard it at the end of your turn|at the end of your turn, discard /.test(t);
}

/**
 * "At the end of your turn, if the Pokémon this card is attached to is in the Active Spot, heal
 * 20 damage from it." (Leftovers MEW 163). The amount healed, or 0 for any other Tool.
 */
export function toolEndOfTurnActiveHeal(card) {
  if (!card || isPokemon(card) || isEnergy(card)) return 0;
  const m = normalizeText(cardPrintedText(card)).match(
    /at the end of your turn, if the pok[eé]mon this card is attached to is (?:in the active spot|your active pok[eé]mon), heal (\d+) damage from it/
  );
  return m ? Number(m[1]) : 0;
}

/**
 * "If the Pokémon this card is attached to is a {D} Pokémon, heal 10 damage from that Pokémon during
 * Pokémon Checkup. Otherwise, that Pokémon takes 20 damage during Pokémon Checkup." (customhb Poison
 * Barb). Null for any other Tool.
 * @returns {{ symbol: string, heal: number, damage: number } | null}
 */
export function toolCheckupEffect(card) {
  if (!card || isPokemon(card) || isEnergy(card)) return null;
  const m = normalizeText(cardPrintedText(card)).match(
    /if the pok[eé]mon this card is attached to is an? \{([a-z])\} pok[eé]mon, heal (\d+) damage from that pok[eé]mon during pok[eé]mon checkup\. otherwise, that pok[eé]mon takes (\d+) damage during pok[eé]mon checkup/
  );
  return m ? { symbol: m[1].toUpperCase(), heal: Number(m[2]), damage: Number(m[3]) } : null;
}

/**
 * "If you did any damage to your opponent's Active Pokémon with this Pokémon, put 2 damage counters
 * on this Pokémon during Pokémon Checkup." (custom-set Life Orb). The counters, or 0 for any other Tool.
 */
export function toolCheckupCountersAfterDamaging(card) {
  if (!card || isPokemon(card) || isEnergy(card)) return 0;
  const m = normalizeText(cardPrintedText(card)).match(
    /if you did any damage to your opponent's active pok[eé]mon with this pok[eé]mon, put (\d+) damage counters? on this pok[eé]mon during pok[eé]mon checkup/
  );
  return m ? Number(m[1]) : 0;
}

/**
 * True when a Pokémon Tool discards itself at the end of its owner's opponent's turn:
 * "If this card is attached to 1 of your Pokémon, discard it at the end of your opponent's turn"
 * (Metal Core Barrier sm10-180, customhb-165).
 */
export function toolDiscardsAtEndOfOpponentTurn(card) {
  if (!card || isPokemon(card) || isEnergy(card)) return false;
  return /discard it at the end of your opponent's turn/.test(normalizeText(cardPrintedText(card)));
}

/**
 * "If this card is attached to an Evolution Pokémon, discard this card." (Bravery Charm, custom set):
 * the Tool goes to the discard pile as soon as its holder is an Evolution.
 */
export function toolDiscardsOnEvolution(card) {
  if (!card || isPokemon(card) || isEnergy(card)) return false;
  return /if this card is attached to an evolution pok[eé]mon, discard this card/.test(normalizeText(cardPrintedText(card)));
}

/**
 * The Pokémon a Technical Machine may be attached to, read from "Attach this card to 1 of
 * your <X> in play" (ex5-84, ex4 Team Magma/Aqua TM 01, pl2-95). Null when unrestricted
 * or when the card prints no such clause (SV TMs attach like any Tool).
 * @returns {{ evolved?: true, excludeEx?: true, excludeOwners?: true, sp?: true,
 *   nameIncludes?: string, types?: string[], unrecognized?: true }|null}
 */
export function parseTmAttachRestriction(text) {
  const t = normalizeText(text);
  const m = t.match(/attach this card to 1 of your (.+?)(?: in play)?\.(?:\s|$)/);
  if (!m) return null;
  const target = m[1];
  const out = {};
  if (/^evolved pok[ée]mon/.test(target)) out.evolved = true;
  if (/excluding pok[ée]mon-ex/.test(target)) out.excludeEx = true;
  if (/pok[ée]mon that has an owner in its name/.test(target)) out.excludeOwners = true;
  if (/^pok[ée]mon sp$/.test(target)) out.sp = true;
  const named = target.match(/^pok[ée]mon that has (.+?) in its name$/);
  if (named) out.nameIncludes = named[1];
  // "{W} Pokémon" (Water Cube 01), "Evolved {G}, {W}, or {L} Pokémon" (Miracle Sphere γ).
  const typed = target.match(/^(?:evolved )?((?:\{[a-z]\}(?:,\s*|,?\s+or\s+|\s+and\s+)?)+) pok[ée]mon$/);
  if (typed) {
    out.types = [...typed[1].matchAll(/\{([a-z])\}/g)].map((sym) => typeForSymbol(sym[1]));
    if (/^evolved /.test(target)) out.evolved = true;
  }
  if (Object.keys(out).length > 0) return out;
  // Plain "Pokémon" is unrestricted; any other wording is a restriction this parser does not
  // know, and an unknown restriction must block the attach rather than lift it.
  return /^pok[ée]mon$/.test(target) ? null : { unrecognized: true };
}

// Owner's Pokémon print a possessive trainer name ("Team Magma's Groudon", "Brock's Onix").
const hasOwnerInName = (name) => /'s\s/.test(normalizeText(name));
const isSpPokemon = (card) =>
  (card?.subtypes || []).some((s) => /^sp$/i.test(String(s))) ||
  /\s(?:G|GL|FB|C|E4|4)(?:\s+LV\.?\s*X)?$/.test(String(card?.name ?? ''));

/**
 * Whether a Technical Machine with `restriction` may attach to the Pokémon whose top card is
 * `top`. `evolved` says the stack holds an Evolution; `mayAttachAnyTm` is Xatu Synchronicity
 * (Skyridge 35: "You may attach any Technical Machine to Xatu").
 */
export function tmAttachAllowed(restriction, { top, evolved = false, mayAttachAnyTm = false } = {}) {
  if (!restriction || mayAttachAnyTm) return true;
  if (!top || restriction.unrecognized) return false;
  if (restriction.types) {
    const held = (top.types || []).map((type) => String(type).toLowerCase());
    if (!restriction.types.some((type) => held.includes(type))) return false;
  }
  const name = normalizeText(top.name);
  if (restriction.evolved && !evolved) return false;
  if (restriction.excludeEx && isExCard(top)) return false;
  if (restriction.excludeOwners && hasOwnerInName(top.name)) return false;
  if (restriction.sp && !isSpPokemon(top)) return false;
  if (restriction.nameIncludes && !name.includes(restriction.nameIncludes)) return false;
  return true;
}

/** Xatu Synchronicity: the holder's own text lets any Technical Machine attach to it. */
export function mayAttachAnyTechnicalMachine(top) {
  if (!top) return false;
  const texts = [
    ...(Array.isArray(top.abilities) ? top.abilities.map((a) => a?.text || a?.effect) : []),
    top.ability?.text,
    cardPrintedText(top),
  ];
  return texts.some((t) => /attach any technical machine to/.test(normalizeText(t)));
}

const normalizedPokemonName = (name) =>
  String(name || '')
    .toLowerCase()
    .replace(/-(ex|gx|v)$/, ' $1')
    .trim();

/**
 * Whether `tool` grants its attack to `holder`: "The Mega Zygarde ex this card is attached to can use
 * the attack on this card" (Core Memory, G Booster, G Scope, Power Memory; customhb) names the only
 * holder that gets it; "The {C} Pokémon this card is attached to can use the GX attack on this card"
 * (Z-Crystals: Normalium Z, Dragonium Z; customhb) grants it to holders of that type only;
 * "The Pokémon this card is attached to …" grants it to any holder.
 */
export function toolGrantsAttackTo(tool, holder) {
  const named = /the ([^.]+?) this card is attached to can (?:also )?use the (?:gx )?attack on this card/i.exec(cardPrintedText(tool))?.[1];
  if (!named || /^pok[ée]mon$/i.test(named.trim())) return true;
  const typed = named.trim().match(/^\{([a-z])\}\s+pok[ée]mon$/i);
  if (typed) {
    const wanted = typeForSymbol(typed[1].toLowerCase());
    return (holder?.types || []).some((type) => String(type).toLowerCase() === wanted);
  }
  return normalizedPokemonName(holder?.name) === normalizedPokemonName(named);
}
