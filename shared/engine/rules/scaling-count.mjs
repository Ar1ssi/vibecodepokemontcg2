/**
 * @file "for each <unit>" / "equal to the number of <unit>" → a board count.
 *
 * The damage parser's scaling chain and the attack coin flipper ("Flip a coin for each …")
 * both need the same count. `countUnit(unit, ctx)` reads one normalized unit phrase against a
 * server-built ctx (buildServerAttackContext) and returns `{ count, label }`, or null for a
 * unit it does not read — the caller then keeps its unresolved note. Units are normalized by
 * `normalizeUnit`: the attacker's own name is "this pokémon" and the Defending Pokémon is
 * "your opponent's active pokémon".
 * Pure.
 */

import { kindsOf } from './attack-conditions.mjs';
import { escapeRegExp, symbolizeTypeWords } from './attack-text.mjs';
import { prizesTakenOf } from '../formats.mjs';
import { hybridsPaidByType } from './hybrid-cost.mjs';

const LETTER_TYPES = {
  g: 'grass',
  r: 'fire',
  w: 'water',
  l: 'lightning',
  p: 'psychic',
  f: 'fighting',
  d: 'darkness',
  m: 'metal',
  y: 'fairy',
  n: 'dragon',
  c: 'colorless',
};

const list = (value) => (Array.isArray(value) ? value : []);
const lower = (value) => String(value ?? '').toLowerCase();
const sameType = (a, b) => {
  const x = lower(a) === 'dark' ? 'darkness' : lower(a);
  const y = lower(b) === 'dark' ? 'darkness' : lower(b);
  return x === y;
};

/** The unit text a count reads: its own clause only, own name and Defending Pokémon normalized. */
export function normalizeUnit(unit, selfName = '') {
  // TCGdex type words ("Water Energy", Corsola Bubble Shoot sm7.5-27) read as {X} symbols.
  let out = lower(symbolizeTypeWords(String(unit ?? '')))
    .replace(/[’‘]/g, "'")
    .replace(/pokemon/g, 'pokémon')
    .replace(/[“”]/g, '"')
    // Shieldon Shield Bash: "damage counter on itself" is "on this Pokémon".
    .replace(/\b(on|attached to) itself\b/g, '$1 this pokémon')
    // Porygon2 Garbage Attack: the Lost Zone of both players, counted once (see lostZoneCount).
    .replace(/ in the lost zone \(both yours and your opponent's\)/, " in both players' lost zones")
    // Empoleon / Grumpig: "Pokémon in play (both yours and your opponent's), excluding Grumpig".
    .replace(/ \(both yours and your opponent's\)/, '')
    // Jumpluff Lost March: "except {*} (Prism Star) Pokémon" (TCGdex sm12-147: "◇ (Prism Star)")
    // — keep it past the "(" split below.
    .replace(/(?:\{\*\}|◇) \(prism star\) pokémon/g, 'prism star pokémon')
    .split(/\.\s|\.$|;|\(/)[0]
    .replace(/\s+/g, ' ')
    .trim();
  // Only "attached to <name>" / "on <name>" name the attacker itself; elsewhere a name counts
  // cards by name (Spiritomb "for each Spiritomb in your discard pile").
  const name = lower(selfName).trim();
  if (name) {
    out = out.replace(
      new RegExp(`\\b(attached to|on|under|excluding) ${escapeRegExp(name)}(?![\\w'])`, 'g'),
      '$1 this pokémon'
    );
  }
  return out
    .replace(/\bthe defending pokémon\b/g, "your opponent's active pokémon")
    .replace(/\byour opponent's active pokémon's\b/g, "your opponent's active pokémon's");
}

function nameIs(actual, wanted) {
  const name = lower(actual);
  const word = lower(wanted).trim();
  if (!name || !word) return false;
  return new RegExp(`(?:^|[^a-z0-9])${escapeRegExp(word)}(?:$|[^a-z0-9])`).test(name);
}

/** "wishiwashi and wishiwashi-gx" / "omanyte, omastar, kabuto, and kabutops" → names. */
function namesOf(phrase) {
  const names = lower(phrase)
    .split(/,\s*(?:and\s+)?|\s+and\s+/)
    .map((n) => n.trim())
    .filter(Boolean);
  if (names.length === 0) return null;
  if (names.some((n) => /\b(pokémon|card|cards|energy|any|each)\b/.test(n))) return null;
  return names;
}

/**
 * A printed Pokémon description → predicate over a `{ name, kinds }` entry. Kinds come from
 * attack-damage-context.mjs ruleBoxKinds. Plural "Pokémon-EX" / "Ultra Beasts" read as singular.
 */
function pokemonMatcher(phrase) {
  const text = lower(phrase)
    .replace(/^(?:an? |any )/, '')
    .replace(/\bpokémon-ex\b/, 'pokémon-ex')
    .trim();
  if (text === 'pokémon') return () => true;
  // Relicanth Fossil Beatdown (customhb-890): 'Pokémon that has "Antique" in its name'.
  const inName = /^pokémon (?:that (?:has|have)|with) ["“”]([^"“”]+)["“”] in (?:its|their) name$/.exec(text);
  if (inName) return (entry) => lower(entry.name).includes(inName[1]);
  // An owner family ("Ranger's Pokémon", "Team Rocket's Pokémon"): the card's name starts with the owner.
  const owner = /^([a-z][a-z .'-]*?)'s pokémon$/.exec(text);
  if (owner) return (entry) => lower(entry.name).replace(/[’‘]/g, "'").startsWith(`${owner[1]}'s `);
  const parts = text.split(/\s+and\s+/);
  const kindSets = parts.map((part) => kindsOf(part.replace(/s$/, '')) || kindsOf(part));
  if (kindSets.every(Boolean)) {
    const wanted = kindSets.flat();
    return (entry) => wanted.some((kind) => list(entry.kinds).includes(kind));
  }
  const names = namesOf(text);
  return names ? (entry) => names.some((n) => nameIs(entry.name, n)) : null;
}

// ── discard pile ──────────────────────────────────────────────────────────────

/** A printed discard-pile card description → predicate over a ctx discard entry, or null. */
function discardMatcher(phrase) {
  const text = lower(phrase).trim();
  if (/^cards?$/.test(text)) return () => true;
  const named = /^supporter cards? that has "(.+?)" in its name$/.exec(text);
  if (named) return (c) => c.trainerKind === 'supporter' && lower(c.name).includes(named[1]);
  if (/^supporter cards?$/.test(text)) return (c) => c.trainerKind === 'supporter';
  if (/^item cards?$/.test(text)) return (c) => c.trainerKind === 'item';
  if (/^pokémon tool cards?$/.test(text)) return (c) => c.trainerKind === 'tool';
  if (/^trainer cards?$/.test(text)) return (c) => c.category === 'trainer';
  const energy = /^(basic )?(?:\{([a-z])\} )?energy(?: cards?)?$/.exec(text);
  if (energy) {
    return (c) =>
      c.category === 'energy' &&
      (!energy[1] || c.basicEnergy) &&
      (!energy[2] || sameType(c.energyType, LETTER_TYPES[energy[2]]));
  }
  if (/^basic pokémon and each evolution card$/.test(text)) return (c) => c.category === 'pokemon';
  const typedMon = /^\{([a-z])\} pokémon$/.exec(text);
  if (typedMon) {
    return (c) => c.category === 'pokemon' && list(c.pokemonTypes).some((t) => sameType(t, LETTER_TYPES[typedMon[1]]));
  }
  if (/^pokémon$/.test(text)) return (c) => c.category === 'pokemon';
  // customhb Absol ex Absolute Disaster: "for each card in your opponent's discard pile".
  if (/^cards?$/.test(text)) return () => true;
  const card = /^(.+?) cards?$/.exec(text);
  const names = namesOf(card ? card[1] : text);
  return names ? (c) => names.some((n) => nameIs(c.name, n)) : null;
}

function discardCount(unit, ctx) {
  // Alolan Exeggutor Tropical Shake (sm6-2): "each type of basic Energy card in your discard pile".
  if (/^(?:different )?types? of basic energy cards? in your discard pile$/.test(unit) && Array.isArray(ctx.ownDiscardCards)) {
    const types = new Set(
      ctx.ownDiscardCards.filter((c) => c.category === 'energy' && c.basicEnergy).map((c) => lower(c.energyType))
    );
    return { count: types.size, label: 'types of basic Energy in your discard pile' };
  }
  const m = /^(.+?) in your (opponent's )?discard pile(?: that has the (.+?) attack)?$/.exec(unit);
  if (!m) return null;
  const matches = discardMatcher(m[1]);
  const pile = m[2] ? ctx.opponentDiscardCards : ctx.ownDiscardCards;
  if (!matches || !Array.isArray(pile)) return null;
  const attack = m[3];
  const count = pile.filter(
    (c) => matches(c) && (!attack || list(c.attackNames).some((a) => lower(a) === attack))
  ).length;
  return { count, label: `${m[1]} in ${m[2] ? "opponent's " : ''}discard pile` };
}

// Porygon2 Garbage Attack (swsh11-141): "each Pokémon Tool card in the Lost Zone (both yours and
// your opponent's)" — normalizeUnit turns the parenthesis into "both players' lost zones". A bare
// "the Lost Zone" is the attacker's own (Arceus Purge: "for each card in the Lost Zone").
// "Your Pokémon in the Lost Zone" (Lost March) stays with inPlayCount's Prism Star reading.
function lostZoneCount(unit, ctx) {
  const m = /^(.+?) in (?:(the|your|your opponent's) lost zone|(both players' lost zones))$/.exec(unit);
  if (!m || /^(?:of )?your /.test(m[1])) return null;
  const matches = discardMatcher(m[1]);
  const own = ctx.ownLostZoneCards;
  const opp = ctx.opponentLostZoneCards;
  if (!matches || !Array.isArray(own) || !Array.isArray(opp)) return null;
  const pile = m[3] ? [...own, ...opp] : m[2] === "your opponent's" ? opp : own;
  return { count: pile.filter(matches).length, label: `${m[1]} in the Lost Zone` };
}

// ── in play ───────────────────────────────────────────────────────────────────

function inPlayCount(unit, ctx) {
  const own = ctx.ownPokemon;
  const opp = ctx.opponentPokemon;
  if (!Array.isArray(own) || !Array.isArray(opp)) return null;
  const count = (entries, phrase, label) => {
    const matches = pokemonMatcher(phrase);
    return matches ? { count: entries.filter(matches).length, label } : null;
  };
  let m;
  // "for each of your …" and the older "times the number of your …" read the same.
  unit = unit.replace(/^of /, '');
  // Empoleon Attack Command: "Pokémon in play (both yours and your opponent's)"; Grumpig
  // Circular Steps: "… , excluding this Pokémon".
  if ((m = /^pokémon in play(, excluding this pokémon)?$/.exec(unit))) {
    return { count: own.length + opp.length - (m[1] ? 1 : 0), label: `Pokémon in play${m[1] ? ', excluding this Pokémon' : ''}` };
  }
  if (/^pokémon your opponent has in play$/.test(unit)) return { count: opp.length, label: "opponent's Pokémon in play" };
  // Weavile Evil Admonition (sm5-74): "each of your opponent's Pokémon that has an Ability".
  if (/^your opponent's pokémon (?:in play )?that (?:has|have) an ability$/.test(unit)) {
    return { count: opp.filter((e) => e.hasAbility).length, label: "opponent's Pokémon with an Ability" };
  }
  // Eevee Palette of Friends (sm5-105): "each different type of Pokémon on your Bench".
  if (/^different types? of pokémon on your bench$/.test(unit)) {
    const types = new Set(own.filter((e) => e.bench).flatMap((e) => list(e.types).map((t) => (lower(t) === 'dark' ? 'darkness' : lower(t)))));
    return { count: types.size, label: 'types of Pokémon on your Bench' };
  }
  // Jumpluff Lost March (sm8-14): "each of your Pokémon, except Prism Star Pokémon, in the Lost Zone".
  if ((m = /^your pokémon(, except prism star pokémon,)? in the lost zone$/.exec(unit)) && Array.isArray(ctx.ownLostZonePokemon)) {
    return {
      count: ctx.ownLostZonePokemon.filter((e) => !m[1] || !e.prismStar).length,
      label: 'your Pokémon in the Lost Zone',
    };
  }
  // Hisuian Samurott V Slice and Dice (customhb-1198): "for each Pokémon on your opponent's Bench".
  if ((m = /^(.+?) on your opponent's bench$/.exec(unit))) {
    return count(opp.filter((e) => e.bench), m[1], `${m[1]} on the opponent's Bench`);
  }
  if ((m = /^your opponent's benched (.+)$/.exec(unit))) return count(opp.filter((e) => e.bench), m[1], `opponent's Benched ${m[1]}`);
  if ((m = /^your opponent's (.+?)(?: in play)?$/.exec(unit))) return count(opp, m[1], `opponent's ${m[1]}`);
  if ((m = /^your benched (.+)$/.exec(unit))) return count(own.filter((e) => e.bench), m[1], `benched ${m[1]}`);
  if ((m = /^your (.+?) in play$/.exec(unit))) return count(own, m[1], `your ${m[1]} in play`);
  if ((m = /^(.+?) you have in play that has δ on its card$/.exec(unit))) {
    return { count: own.filter((e) => e.delta).length, label: 'δ Pokémon in play' };
  }
  if ((m = /^(.+?) you have in play$/.exec(unit))) return count(own, m[1], `${m[1]} in play`);
  if ((m = /^(.+?)(?: you have)? on your bench$/.exec(unit))) return count(own.filter((e) => e.bench), m[1], `${m[1]} on your Bench`);
  if (/^trainer cards? your opponent has in play$/.test(unit) && typeof ctx.opponentTrainersInPlay === 'number') {
    return { count: ctx.opponentTrainersInPlay, label: "opponent's Trainer cards in play" };
  }
  // Tauros Stampede (customhb-460): "for each Pokémon with "Tauros" in its name in play" counts both sides.
  if ((m = /^(.+?) in play$/.exec(unit)) && !/\byou(?:r)?\b/.test(unit)) {
    return count([...own, ...opp], m[1], `${m[1]} in play`);
  }
  // Gardevoir Psyshock: "for each Pokémon ex your opponent has in play".
  if ((m = /^(.+?) your opponent has in play$/.exec(unit))) return count(opp, m[1], `opponent's ${m[1]} in play`);
  return null;
}

/**
 * How many different types a pool of Energy units provides. A hybrid ("A|B") or Wildcard unit takes
 * a type no other unit already covers when it can.
 */
function distinctProvidedTypes(units) {
  const typeName = (value) => (lower(value) === 'dark' ? 'darkness' : lower(value));
  const covered = new Set();
  const flexible = [];
  for (const unit of units) {
    const options = lower(unit) === 'wildcard' ? Object.values(LETTER_TYPES) : lower(unit).split('|').map(typeName);
    if (options.length === 1) covered.add(options[0]);
    else flexible.push(options);
  }
  for (const options of flexible) {
    const uncovered = options.find((type) => !covered.has(type));
    if (uncovered) covered.add(uncovered);
  }
  return covered.size;
}

// ── attached to this Pokémon ──────────────────────────────────────────────────

function attachedCount(unit, ctx) {
  const cards = ctx.attackerAttachedCards;
  if (!Array.isArray(cards)) return null;
  let m;
  if (/^(?:different )?types? of basic energy cards? attached to this pokémon$/.test(unit)) {
    const types = new Set(cards.filter((c) => c.energy && c.basicEnergy).map((c) => lower(c.energyType)));
    return { count: types.size, label: 'types of basic Energy attached' };
  }
  // customhb Hisuian Zoroark VSTAR Energy Rush (set.json record customhb-1344): "for each different type of
  // Energy attached to this Pokémon" counts the types the attached Energy provides.
  if (/^different types? of energy(?: cards?)? attached to this pokémon$/.test(unit) && Array.isArray(ctx.attackerEnergyUnits)) {
    return { count: distinctProvidedTypes(ctx.attackerEnergyUnits), label: 'different types of Energy attached' };
  }
  // Haxorus Tri Charge (customhb-044): "40 times the number of unique Energy cards attached" —
  // copies of one card (Basic {F} twice) count once; a special Energy counts apart from its basic.
  if ((m = /^unique (?:\{([a-z])\} )?energy cards? attached to this pokémon$/.exec(unit))) {
    const type = LETTER_TYPES[m[1]];
    const names = cards
      .filter((c) => c.energy && (!type || sameType(c.energyType, type)))
      .map((c) => lower(c.name).replace(/^basic /, '').trim());
    return { count: new Set(names).size, label: 'unique Energy cards attached' };
  }
  if (/^technical machine cards? attached to this pokémon$/.test(unit)) {
    return { count: cards.filter((c) => /technical machine/i.test(c.name)).length, label: 'Technical Machines attached' };
  }
  if ((m = /^basic energy cards? attached to this pokémon( but not used to pay for this attack's energy cost)?$/.exec(unit))) {
    const basic = cards.filter((c) => c.energy && c.basicEnergy).length;
    const spent = m[1] ? list(ctx.attackCost).length : 0;
    return { count: Math.max(0, basic - spent), label: 'basic Energy attached' };
  }
  // Single Strike Urshifu Wicked Blow: "for each additional {D} Energy attached" counts the type
  // beyond the attack's own cost symbols of that type. Melmetal VMAX G-Max Juggernaut (PGO)
  // prints "extra {M} Energy … (in addition to this attack's cost)" — same count.
  if (
    (m = /^(?:additional|extra) (?:\{([a-z])\} )?energy(?: cards?)? attached to this pokémon$/.exec(unit)) &&
    Array.isArray(ctx.attackerEnergyUnits)
  ) {
    const type = LETTER_TYPES[m[1]];
    const attached = ctx.attackerEnergyUnits.filter(
      (u) => !type || lower(u).split('|').some((part) => sameType(part, type))
    ).length;
    const cost = list(ctx.attackCost).map((symbol) =>
      lower(symbol)
        .replace(/[{}]/g, '')
        .split('|')
        .map((part) => LETTER_TYPES[part.trim()] || part.trim())
    );
    let paid = cost.length;
    if (type) {
      // A hybrid symbol ("Fire|Water") spends the counted type only when no other Energy can pay it.
      const pool = ctx.attackerEnergyUnits.map((u) => (lower(u) === 'wildcard' ? '*' : lower(u).split('|')));
      const coloured = cost.filter((symbol) => !(symbol.length === 1 && symbol[0] === 'colorless'));
      paid =
        cost.filter((symbol) => symbol.length === 1 && sameType(symbol[0], type)).length +
        hybridsPaidByType(type, pool, coloured, sameType);
    }
    return { count: Math.max(0, attached - paid), label: `extra ${type ? `${type} ` : ''}Energy attached` };
  }
  if ((m = /^(?:\{([a-z])\} )?energy attached to this pokémon$/.exec(unit)) && Array.isArray(ctx.attackerEnergyUnits)) {
    const type = LETTER_TYPES[m[1]];
    const units = ctx.attackerEnergyUnits.filter(
      // Beast Energy / Rainbow-style "every type" Energy counts as the named type too.
      (u) => !type || lower(u) === 'wildcard' || lower(u).split('|').some((part) => sameType(part, type))
    );
    return { count: units.length, label: `${type ? `${type} ` : ''}Energy attached` };
  }
  if ((m = /^(?:\{([a-z])\} )?energy cards? attached to this pokémon$/.exec(unit))) {
    const type = LETTER_TYPES[m[1]];
    return {
      count: cards.filter((c) => c.energy && (!type || sameType(c.energyType, type))).length,
      label: 'Energy cards attached',
    };
  }
  if ((m = /^(.+?) energy cards? attached to this pokémon$/.exec(unit))) {
    const word = m[1];
    return { count: cards.filter((c) => c.energy && lower(c.name).includes(word)).length, label: `${word} Energy attached` };
  }
  return null;
}

// ── both Actives / board-wide Energy ─────────────────────────────────────────

function energyAcrossCount(unit, ctx) {
  const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  if (/^(basic )?energy(?: cards?)? attached to this pokémon and your opponent's active pokémon$/.test(unit)) {
    const basic = /^basic /.test(unit);
    const own = basic ? list(ctx.attackerBasicEnergyTypes).length : num(ctx.energyCount);
    const opp = basic ? num(ctx.defenderBasicEnergyCount) : num(ctx.opponentEnergyCount);
    return own == null || opp == null ? null : { count: own + opp, label: 'Energy on both Active Pokémon' };
  }
  if (/^energy(?: cards?)? attached to your opponent's active pokémon$/.test(unit) && num(ctx.opponentEnergyCount) != null) {
    return { count: ctx.opponentEnergyCount, label: "Energy on the Defending Pokémon" };
  }
  if (/^energy attached to all of your active pokémon$/.test(unit) && num(ctx.energyCount) != null) {
    return { count: ctx.energyCount, label: 'Energy on your Active Pokémon' };
  }
  // Blacephalon Fireball Circus: "{R} Energy attached to all your Pokémon". customhb Darkrai VSTAR Dark Pulse
  // (set.json record customhb-1349): "{D} Energy attached to your Pokémon in play".
  const typedOwn = /^{([a-z])} energy attached to (?:all (?:of )?)?your pokémon(?: in play)?$/.exec(unit);
  if (typedOwn && Array.isArray(ctx.ownEnergyUnits)) {
    const type = LETTER_TYPES[typedOwn[1]];
    const units = ctx.ownEnergyUnits.filter((u) => lower(u).split('|').some((part) => sameType(part, type)));
    return { count: units.length, label: `${type} Energy on all your Pokémon` };
  }
  const typedAll = /^{([a-z])} energy attached to all pokémon$/.exec(unit);
  if (typedAll && Array.isArray(ctx.allEnergyUnits)) {
    const type = LETTER_TYPES[typedAll[1]];
    const units = ctx.allEnergyUnits.filter((u) => lower(u).split('|').some((part) => sameType(part, type)));
    return { count: units.length, label: `${type} Energy on all Pokémon` };
  }
  if (/^energy attached to all pokémon$/.test(unit)) {
    const own = num(ctx.ownEnergyCount);
    const opp = num(ctx.opponentAllEnergyCount);
    return own == null || opp == null ? null : { count: own + opp, label: 'Energy on all Pokémon' };
  }
  if (/^\{c\} energy in your opponent's active pokémon's retreat cost/.test(unit) && num(ctx.retreatCostColorless) != null) {
    return { count: ctx.retreatCostColorless, label: "{C} in the Defending Pokémon's Retreat Cost" };
  }
  return null;
}

// ── damage counters and conditions ───────────────────────────────────────────

// Carracosta Shell Smash (customcheck-014): this Pokémon's earlier uses of the attack (reduce/attack.mjs).
function usesCount(unit, ctx) {
  if (!/^times? you have used this attack$/.test(unit) || !Number.isFinite(ctx.earlierUses)) return null;
  return { count: ctx.earlierUses, label: 'earlier uses of this attack' };
}

function counterCount(unit, ctx) {
  const counters = (damage) => Math.max(0, Math.floor((Number(damage) || 0) / 10));
  let m;
  if (/^damage counters? on this pokémon$/.test(unit) && ctx.attackerDamage != null) {
    return { count: counters(ctx.attackerDamage), label: 'damage counters on this Pokémon' };
  }
  if (/^damage counters? on your opponent's active pokémon$/.test(unit) && ctx.defenderDamage != null) {
    return { count: counters(ctx.defenderDamage), label: "damage counters on the Defending Pokémon" };
  }
  if ((m = /^damage counters? on each of your benched (.+)$/.exec(unit)) && Array.isArray(ctx.ownPokemon)) {
    const matches = pokemonMatcher(m[1]);
    if (!matches) return null;
    const total = ctx.ownPokemon.filter((e) => e.bench && matches(e)).reduce((sum, e) => sum + (e.counters || 0), 0);
    return { count: total, label: `damage counters on your Benched ${m[1]}` };
  }
  // Honchkrow Raven's Claw (sm2-79), Chandelure Vortex of Pain (sm8-103).
  if (/^damage counters? on (?:all (?:of )?)?your opponent's pokémon$/.test(unit) && Array.isArray(ctx.opponentPokemon)) {
    return {
      count: ctx.opponentPokemon.reduce((sum, e) => sum + (e.counters || 0), 0),
      label: "damage counters on all of your opponent's Pokémon",
    };
  }
  // Toxapex Venom Fever (sm8-69): "… Active Pokémon is Poisoned, … each damage counter on that Pokémon".
  if (/^damage counters? on that pokémon$/.test(unit) && ctx.defenderDamage != null) {
    return { count: counters(ctx.defenderDamage), label: "damage counters on the Defending Pokémon" };
  }
  if (/^special conditions? affecting this pokémon$/.test(unit)) {
    return { count: list(ctx.attackerConditions).length, label: 'Special Conditions on this Pokémon' };
  }
  if (/^of those special conditions$/.test(unit) && Array.isArray(ctx.defenderConditions)) {
    return { count: ctx.defenderConditions.length, label: 'Special Conditions on the Defending Pokémon' };
  }
  // Heracross Get Even: "for each Prize card more than your opponent" (you have left).
  if (/^prize cards? more than your opponent$/.test(unit) && ctx.ownPrizes != null && ctx.opponentPrizes != null) {
    return { count: Math.max(0, ctx.ownPrizes - ctx.opponentPrizes), label: 'Prize cards more than your opponent' };
  }
  // Dusknoir Hard Feelings: the opponent started with their format's Prizes (Standard 6, B&B 4).
  if (/^prize cards? your opponent has taken$/.test(unit) && typeof ctx.opponentPrizes === 'number') {
    return {
      // A returned Prize (Injection-GX) still counts as taken (ruling 1522).
      count: prizesTakenOf(ctx.opponentPrizesTaken, ctx.opponentPrizes, ctx.opponentDeckFormat),
      label: 'Prize cards your opponent has taken',
    };
  }
  // Mega Mawile ex Gobble Down (customhb): "for each Prize card you have taken".
  if (/^prize cards? you have taken$/.test(unit) && typeof ctx.ownPrizes === 'number') {
    return { count: prizesTakenOf(ctx.ownPrizesTaken, ctx.ownPrizes, ctx.ownDeckFormat), label: 'Prize cards you have taken' };
  }
  // Kartana-GX Cut Down (sm4-70, customhb-1034): "for each 10 more maximum HP your opponent's
  // Active Pokémon has than this Pokémon" — whole steps of N by which the Defending Pokémon's HP
  // exceeds the attacker's (never negative).
  if ((m = /^(\d+) more maximum hp your opponent's active pokémon has than this pokémon$/.exec(unit))) {
    const step = Number(m[1]);
    if (!(step > 0) || !Number.isFinite(ctx.attackerHp) || !Number.isFinite(ctx.defenderMaxHp)) return null;
    return {
      count: Math.max(0, Math.floor((ctx.defenderMaxHp - ctx.attackerHp) / step)),
      label: `${step} more maximum HP than this Pokémon`,
    };
  }
  // Aggron V Heavy Slam (swsh9-096, set.json record customhb-147 from cardback, printed "your this
  // Pokémon"): the mirror of Cut Down — whole steps of N by which this Pokémon's HP exceeds the Defender's.
  if ((m = /^(\d+) more maximum hp (?:your )?this pokémon has than your opponent's active pokémon$/.exec(unit))) {
    const step = Number(m[1]);
    if (!(step > 0) || !Number.isFinite(ctx.attackerHp) || !Number.isFinite(ctx.defenderMaxHp)) return null;
    return {
      count: Math.max(0, Math.floor((ctx.attackerHp - ctx.defenderMaxHp) / step)),
      label: `${step} more maximum HP than the Defending Pokémon`,
    };
  }
  // Azelf LV.X Deep Balance.
  if (/^energy attached to all of your opponent's pokémon$/.test(unit) && typeof ctx.opponentAllEnergyCount === 'number') {
    return { count: ctx.opponentAllEnergyCount, label: "Energy on your opponent's Pokémon" };
  }
  // Unown G Hidden Power: "the number of your Pokémon that have any damage counters on them".
  if (
    /^(?:of those pokémon|your pokémon that have any damage counters on them)$/.test(unit) &&
    typeof ctx.damagedOwnPokemonCount === 'number'
  ) {
    return { count: ctx.damagedOwnPokemonCount, label: 'your Pokémon with damage counters' };
  }
  return null;
}

// ── what this attack's own before-damage step did ────────────────────────────

function paidCount(unit, ctx) {
  if (/^(?:\{[a-z]\} )?energy(?: cards?)? attached in this way$/.test(unit) && typeof ctx.attachedForDamage === 'number') {
    return { count: ctx.attachedForDamage, label: 'Energy attached in this way' };
  }
  if (/^cards? you discarded(?: in this way)?$/.test(unit) && typeof ctx.handDiscarded === 'number') {
    return { count: ctx.handDiscarded, label: 'cards you discarded' };
  }
  return null;
}

function handCount(unit, ctx) {
  if (/^cards? in your hand$/.test(unit) && typeof ctx.ownHandCount === 'number') {
    return { count: ctx.ownHandCount, label: 'cards in your hand' };
  }
  if (/^cards? in your opponent's hand$/.test(unit) && typeof ctx.opponentHandCount === 'number') {
    return { count: ctx.opponentHandCount, label: "cards in your opponent's hand" };
  }
  // Slowbro Open Book (customhb-1306): "for each {P} Energy card you revealed in this way" (the Prize cards).
  const revealed = /^\{([a-z])\} energy cards? you revealed in this way$/.exec(unit);
  if (revealed && Array.isArray(ctx.ownPrizeEnergyTypes)) {
    const type = LETTER_TYPES[revealed[1]];
    return { count: ctx.ownPrizeEnergyTypes.filter((t) => sameType(t, type)).length, label: `${type} Energy among your Prize cards` };
  }
  // Gengar Poltergeist: "Trainer, Supporter, and Stadium cards" — every Trainer card.
  if (
    /^trainer(?:, supporter,? and stadium)? cards? in your opponent's hand$/.test(unit) &&
    typeof ctx.opponentHandTrainerCount === 'number'
  ) {
    return { count: ctx.opponentHandTrainerCount, label: "Trainer cards in your opponent's hand" };
  }
  return null;
}

// Banette ex Poltergeist (customhb-177, set.json record): "for each Trainer card your opponent played
// during their last turn" — the opponent's flags keep that turn's count until their next turn starts.
function lastTurnPlaysCount(unit, ctx) {
  // Hydreigon Dragon Counter (customhb-1221, set.json record): "for each Prize card your opponent
  // took during their last turn".
  if (/^prize cards? your opponent took during their last turn$/.test(unit)) {
    if (typeof ctx.opponentPrizesTakenLastTurn !== 'number') return null;
    return { count: ctx.opponentPrizesTakenLastTurn, label: 'Prize cards the opponent took last turn' };
  }
  if (!/^trainer cards? your opponent played during their last turn$/.test(unit)) return null;
  if (typeof ctx.opponentTrainersPlayedLastTurn !== 'number') return null;
  return { count: ctx.opponentTrainersPlayedLastTurn, label: 'Trainer cards the opponent played last turn' };
}

/**
 * @param {string} unit Unit phrase, normalized by `normalizeUnit`
 * @param {object} ctx Server-built attack ctx
 * @returns {{ count: number, label: string }|null}
 */
export function countUnit(unit, ctx = {}) {
  const text = lower(unit).trim();
  if (!text) return null;
  return (
    paidCount(text, ctx) ??
    handCount(text, ctx) ??
    discardCount(text, ctx) ??
    lostZoneCount(text, ctx) ??
    attachedCount(text, ctx) ??
    energyAcrossCount(text, ctx) ??
    counterCount(text, ctx) ??
    usesCount(text, ctx) ??
    lastTurnPlaysCount(text, ctx) ??
    inPlayCount(text, ctx)
  );
}

/**
 * "You can't add (do) more than 60 damage in this way." → 60, else null. customhb Absol ex Absolute
 * Disaster words the whole-damage cap "This attack's damage can't be higher than 150."
 */
export function scalingCap(text) {
  const t = lower(text).replace(/[’‘]/g, "'");
  const m =
    /you can't (?:add|do) more than (\d+) damage in this way/.exec(t) ??
    /this attack's damage can't be higher than (\d+)/.exec(t);
  return m ? Number(m[1]) : null;
}
