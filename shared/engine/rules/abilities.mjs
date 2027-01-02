// Pokémon ability parser: structured guidance for the starter decks'
// abilities, same style as the Trainer effect parser.
//
// Returns an ARRAY of step objects (bridge iterates directly).
// Each step: { type, guidance, ...extra }
//
// Design: additive — ALL matching action families are pushed (no early return).
// Passive fallback only if no other step matched.
//
// Backward-compat: the bridge auto-draws by finding `type === 'drawAbility'`
// and reading `.count`. That step type + property are preserved.
import { energySearchWhat, NAME_WORD_CLAUSE } from './search-match.mjs';

// "When you play this Pokémon from your hand to evolve 1 of your Pokémon during your turn, …" with
// no "you may": the effect is mandatory and runs on the evolve itself (effects/ability.mjs
// applyAutomaticEvolveAbility), not as an activation. Returns the steps it runs, or [].
const AUTOMATIC_EVOLVE = /when you play this pok[eé]mon from your hand to evolve 1 of your pok[eé]mon during your turn, (?!you may)/;
export function automaticEvolveSteps(abilityText) {
  const lowered = String(abilityText || '').toLowerCase().replace(/[‘’]/g, "'");
  if (!AUTOMATIC_EVOLVE.test(lowered)) return [];
  return parseAbility(lowered).filter((step) => step.type === 'turnDamageBonusAbility');
}
import { symbolizeTypeWords } from './attack-text.mjs';
import { textRevealsPicks } from './reveal-picks.mjs';
import { rewriteLegacyPowerWording } from './legacy-power-wording.mjs';
import { parseSelfAttachTool } from './self-attach-tool.mjs';
import { parseSearchDeckParams } from './trainer-effects.mjs';

export { rewriteLegacyPowerWording };

// Normalize printed card text before matching.
//   curly quotes  ' ' `  →  straight '
//   energy symbol { P } {G}  →  {P} (no inner spaces)
const tightenSymbols = (text) => text.replace(/\{\s*([A-Za-z])\s*\}/g, '{$1}');

function normalizeText(text) {
  return tightenSymbols(symbolizeTypeWords(text).replace(/[\u2018\u2019\u201A\u201B`]/g, "'")).toLowerCase();
}

// Detect "attach" as a VERB (not the adjective "attached" describing state).
// /\battach\b/ matches "attach an Energy", "attach up to 2", "attach energy"
// but NOT "attached to this Pokémon" (no word boundary between h and e).
// Also matches the common "Put an Energy card ... onto a Pokémon" attach wording.
const hasVerbAttach = (t) =>
  t.includes('energy') &&
  (/\battach\b/.test(t) || (t.includes('put') && t.includes('onto')));

// True if `w` appears as a whole word (not a substring of a longer word).
// Fixes the 'remove' ⊃ 'move' false-positive (split on non-letters, no regex).
const hasWord = (t, w) => t.split(/[^a-z]/).includes(w);

// "Place 6 damage counters on …" uses "on", not only "to/onto". Do not rely on
// incidental "to" elsewhere (e.g. "in order to use this Ability").
const hasDamageCounterPlacement = (t) =>
  /\bdamage counters?\s+(?:on|to|onto)\b/.test(t) ||
  /(?:place|move)\s+(?:up to\s+)?\d+\s+damage counters?\s+on\b/.test(t);

// Continuous "damage from this Pokémon's attacks ignores effects/Resistance
// on the Defending Pokémon" (Azure Seas, Bladed Armament, Despotic Fang, …).
const ignoresDefenderEffects = (t) =>
  /(?:isn't|aren't|is not|are not) affected by (?:any )?effects? on/.test(t) ||
  /(?:isn't|aren't|is not|are not) affected by resistance/.test(t);

// Borrowing another Pokémon's printed attacks ("can use the attacks of any …",
// "can use any attack from any …", "can use X's attack as its own").
// Excludes the previous-Evolution case, which has its own family + step.
const canUseAttacksOf = (t) =>
  (/\bcan use the attacks? of\b/.test(t) ||
    /can use any attack from any/.test(t) ||
    /\bcan use [^.]*'s attack\b/.test(t)) &&
  !t.includes('previous evolution');

// Extra attacks per turn ("may attack twice a turn", Festival Lead, Ω Barrage).
const attacksTwice = (t) =>
  /may attack twice/.test(t) ||
  /attack twice (?:a|each) turn/.test(t) ||
  /may use an attack it has twice/.test(t);

// Special-Condition immunity: 'all' for the unnamed wording, else the named
// condition. Report E: "This Pokémon can't be Asleep" (Hoothoot PRE and the
// other named-condition immunities) used to fall into the statusAbility branch
// and apply the condition to its own side.
const statusImmunityCondition = (t) => {
  if (
    !t.includes('retreat') &&
    (/(?:can't|cannot|can not) be affected by (?:any )?special condition/.test(t) ||
      /recover(?:s)? from all special condition/.test(t) ||
      /remove any special condition/.test(t))
  ) {
    return 'all';
  }
  const named = t.match(
    /(?:can't|cannot|can not) be (?:affected by (?:any )?)?(asleep|burned|confused|paralyzed|poisoned)\b/
  );
  return named ? named[1] : null;
};

// Type-changing continuous text ("it is {F} and {P} type", "type is the same…",
// "in addition to its existing types", "provides … Energy of every type").
const typeChangeText = (t) =>
  /\bit is (?:a )?\{[a-z]\}/.test(t) ||
  /\btype is (?:the same|now|both|also|\{[a-z]\})/.test(t) ||
  /same type as/.test(t) ||
  /in addition to its existing type/.test(t) ||
  /provides? .*energy of every type/.test(t) ||
  /is both \{[a-z]\} and \{[a-z]\}/.test(t);

const OPPONENT_ACTIVE_ENERGY_DISCARD = /when you play [^.]*from your hand to evolve[^.]*, you may discard an energy attached to your opponent's active pok[eé]mon/;
// Orthworm Earth Eater (custom set): the Energy goes onto the holder, not to the opponent's Bench or
// between your own Pokémon, so neither move-Energy reading below may take it; the attack templates do.
// Zweilous Split the difference: a coin decides whether Energy moves onto your Pokémon or onto theirs.
const COIN_ENERGY_SWAP =
  /if heads, move an? [^.]*energy from 1 of your opponent's pok[eé]mon to 1 of your pok[eé]mon\. if tails, move an? [^.]*energy from 1 of your pok[eé]mon to 1 of your opponent's pok[eé]mon/;
const OPPONENT_ENERGY_TO_SELF = /from your opponent's active pok[eé]mon to this pok[eé]mon/;
// Mawile Energy Crunch (HB 160): played onto the Bench, one Energy from any of the opponent's Pokémon.
const OPPONENT_ANY_ENERGY_DISCARD = /when you play [^.]*from your hand (?:on)?to your bench[^.]*, you may discard (?:1|an?) energy from 1 of your opponent's pok[eé]mon/;

// Mist Concealment (HB 242): the evolve play shields the holder from the opponent's next turn.
const NAMED_MILL_ATTACH =
  /discard the top card of your deck\. if (?:that card|it)(?:'|’)?s? ?(?:is )?an? (?:\{([a-z])\} |(grass|fire|water|lightning|psychic|fighting|darkness|metal|fairy|dragon) )energy card, attach it to 1 of your pok[eé]mon/;
const NAMED_TYPE_LETTER = {
  grass: 'G', fire: 'R', water: 'W', lightning: 'L', psychic: 'P',
  fighting: 'F', darkness: 'D', metal: 'M', fairy: 'Y', dragon: 'N',
};
const DECK_BOTTOM_ATTACH =
  /look at the bottom card of your deck\. if it(?:'|’)?s an? (basic )?(?:\{([a-z])\} )?energy(?: card)?, attach it to (?:1|one) of your pok[eé]mon\.(?! otherwise, put)( otherwise, discard (?:that|the|this) card)?/;
const MIST_CONCEALMENT = /when you play this pok[eé]mon from your hand to evolve 1 of your pok[eé]mon, you may prevent all effects of attacks, including damage, done to this pok[eé]mon by your opponent[’']s pok[eé]mon during your opponent[’']s next turn/;

// Bench ↔ Active swap wording ("switch … Benched … with your Active …").
export const isBenchActiveSwitchText = (t) =>
  t.includes('switch') &&
  (t.includes('benched') || t.includes('bench')) &&
  t.includes('active');

// Printed once-per-turn usage cap — not effect prevention.
export const isAbilityUsageLimitText = (t) =>
  /can't use more than \d+/.test(t) ||
  /cannot use more than \d+/.test(t);

// App. 23: Ancient Traits are printed with an α/Ω/Δ/θ marker and are neither
// attacks nor Abilities, so effects that block/remove Abilities must not affect
// them. Returns a trait kind ('alpha'|'omega'|'delta'|'theta'), 'ancient' for a
// bare "Ancient Trait" header, or null. Markers (not wording) identify a trait —
// see D72. The printer uses four symbols: Δ Evolution/Δ Plus/Delta Wild, θ
// Stop/θ Double/θ Max, Ω Barrier/Ω Barrage, α Growth/α Recovery.
const ANCIENT_TRAIT_SYMBOLS = [
  ['\u03c9', 'omega'], // ω / Ω
  ['\u03b1', 'alpha'], // α / Α
  ['\u03b4', 'delta'], // δ / Δ
  ['\u03b8', 'theta'], // θ / Θ
];
// The one printing (M Rayquaza-EX, Roaring Skies 61) spells "Delta Wild" with no
// symbol; the Delta family is still a printed trait, so match it by name.
const ANCIENT_TRAIT_NAMES = [
  [/\bdelta evolution\b/, 'delta'],
  [/\bdelta plus\b/, 'delta'],
  [/\bdelta wild\b/, 'delta'],
];
export const ancientTraitIn = (text) => {
  const t = String(text ?? '').toLowerCase();
  // Upper-case Greek lowercases to the symbols above, so one lowercase check
  // covers both cases (checking the upper codepoints after toLowerCase() can
  // never match — the D72 defect).
  for (const [symbol, kind] of ANCIENT_TRAIT_SYMBOLS) {
    if (t.includes(symbol)) return kind;
  }
  for (const [re, kind] of ANCIENT_TRAIT_NAMES) {
    if (re.test(t)) return kind;
  }
  if (t.includes('ancient trait')) return 'ancient';
  return null;
};

/**
 * True when every parsed ability step on a card is an Ancient Trait, i.e. the
 * card has no real Ability for a "no Abilities" effect to suppress.
 */
export function isAncientTraitAbility(card) {
  // Server-hydrated cards carry abilities as a plural array (I128) whose entries use
  // `text` (cardStats) or TCGdex's `effect`; the singular `ability` slot is the fallback.
  const first = Array.isArray(card?.abilities) ? card.abilities[0] : null;
  const name =
    (typeof first?.name === 'string' ? first.name : '') ||
    (typeof card?.ability?.name === 'string' ? card.ability.name : '');
  const arrayText =
    typeof first === 'string' ? first : first?.text ?? first?.effect;
  const text =
    arrayText ??
    card?.ability?.text ??
    card?.abilityText ??
    card?.text ??
    card?.effect ??
    '';
  const steps = parseAbility(`${name} ${text}`.trim());
  return steps.length > 0 && steps.every((s) => s.trait);
}

// Discard-from-your-hand costs that affect the opponent are NOT opponent-disrupt.
const isSelfHandDiscardCost = (t) =>
  t.includes('discard') &&
  t.includes('from your hand') &&
  !t.includes("opponent's hand") &&
  !t.includes('from your opponent');

// Printed {X} Energy symbol letter → type name, the one table for every symbol read in this file.
const ENERGY_SYMBOL_TYPES = {
  g: 'Grass', r: 'Fire', w: 'Water', l: 'Lightning', p: 'Psychic',
  f: 'Fighting', d: 'Darkness', m: 'Metal', y: 'Fairy', n: 'Dragon', c: 'Colorless',
};

const parseEnergyTypeHint = (t) => {
  const types = [
    'water', 'fire', 'grass', 'lightning', 'psychic', 'fighting',
    'darkness', 'metal', 'dragon', 'fairy', 'colorless',
  ];
  for (const type of types) {
    if (t.includes(type)) return type;
  }
  const sym = t.match(/\{([a-z])\}/);
  if (sym) return ENERGY_SYMBOL_TYPES[sym[1]]?.toLowerCase() || null;
  return null;
};

// Every type a hand-Energy discard cost names before "Energy": customhb Heatran VMAX Max Magma
// "discard a {R} or {M} Energy card from your hand" accepts either type, not only the first.
function discardCostEnergyTypes(discardClauses, firstType) {
  const clause = discardClauses.find((c) => c.includes('energy')) || '';
  const named = clause.slice(0, clause.indexOf('energy'));
  const types = [...named.matchAll(/\{([a-z])\}/g)]
    .map((m) => ENERGY_SYMBOL_TYPES[m[1]]?.toLowerCase())
    .filter(Boolean);
  return types.length > 1 ? [...new Set(types)] : [firstType];
}

// Qualifier of a hand-card discard cost ("a card", "an Ultra Beast card", "a {M} Pokémon",
// "a Shelmet"). Returns the engine filter fields for the printed noun, or null when the noun
// is a relative clause ("a Pokémon that has the Mad Party attack") or an Energy cost (read by
// section 7) — those stay unread rather than silently accepting the wrong cards.
const discardCostFilterFromNoun = (noun) => {
  const raw = noun.trim();
  const n = raw.toLowerCase();
  if (!n || /^cards?$/.test(n)) return {}; // plain "a card": any card pays
  if (/ that | attached/.test(n)) return null;
  if (/\benergy\b/.test(n)) return null;
  if (/ultra beast/.test(n)) return { what: 'Ultra Beast' };
  if (/\bpok[eé]mon\b/.test(n)) {
    const type = parseEnergyTypeHint(n);
    return type ? { what: 'Pokémon', pokemonTypes: [type] } : { what: 'Pokémon' };
  }
  // Named card ("a Shelmet", "a Chill Teaser Toy card"): match by printed name.
  const name = raw.replace(/\s+cards?$/i, '').trim();
  return name ? { what: name } : {};
};

/**
 * Where a move-Energy Ability takes Energy from and puts it (design 034 slice 5b). The
 * printing fixes the destination: `self` ("to this Pokémon"), `active` ("to your Active
 * Pokémon"), `bench` ("to your Benched Pokémon", from this one) or `between` ("from 1 of your
 * Pokémon to another of your Pokémon", optionally a named kind: Rapid Strike, Deoxys).
 */
export function parseMoveEnergyShape(lower) {
  const anyAmount = /any (?:amount|number) of|move all\b/.test(lower);
  const count = lower.match(/move\s+(up to\s+)?(\d+|an?)\s+(?:basic\s+)?(?:\{[a-z]\}\s*)?(?:[a-z]+\s+)?energy/);
  const upTo = anyAmount || !count ? null : count[2].startsWith('a') ? 1 : Number(count[2]);
  const shape = {
    target: 'self',
    source: 'others',
    targetTag: null,
    upTo,
    anyAmount,
    exact: !anyAmount && Boolean(count) && !count[1],
    special: /\bspecial energy\b/.test(lower),
  };
  if (/to your active pok[eé]mon/.test(lower)) {
    shape.target = 'active';
    shape.source = 'bench';
  } else if (/to this pok[eé]mon/.test(lower)) {
    shape.source = /from your active pok[eé]mon to this/.test(lower) ? 'active' : 'others';
  } else if (/to your benched pok[eé]mon/.test(lower)) {
    shape.target = 'bench';
    shape.source = 'self';
  } else {
    shape.target = 'between';
    shape.source = 'any';
    const tag = lower.match(/to 1 of your ([^.]+?)(?: pok[eé]mon)?\./)?.[1];
    if (tag && !/^(?:other|benched|active)\b/.test(tag)) shape.targetTag = tag;
  }
  return shape;
}

/** Ability deck-search parsing — separate from trainer parseSearchDeckParams(). */
const GUESSED_POKEMON_WHATS = new Set(['a Pokémon', 'a Basic Pokémon']);
const GENERIC_POKEMON_KINDS = new Set(['Pokémon', 'Basic Pokémon']);

export function parseAbilitySearchParams(lower) {
  let what = 'a card';
  let count = 1;
  let destination = 'hand';
  let upTo = false;

  // Isolate the search clause so trigger clauses like "When you play this
  // Pokémon from your hand onto your Bench" do not fool the destination
  // check into thinking the searched card goes onto the Bench.
  const withoutTrigger = lower.replace(
    /when you play this pok[ée]mon[\s\S]*?onto your bench/g,
    ''
  );
  const searchScope =
    withoutTrigger.match(
      /(?:search your deck|look through your deck|(?:find|up to)[\s\S]*?from your deck|from your deck)[\s\S]*/
    )?.[0] || withoutTrigger;

  if (
    searchScope.includes('onto your bench') ||
    searchScope.includes('put it onto your bench') ||
    searchScope.includes('put them onto your bench')
  ) {
    destination = 'bench';
  }

  const typedHp = lower.match(
    /up to\s+(\d+)\s+\{([a-z])\}\s+pok[ée]mon(?:\s+cards?)?(?:\s+with\s+(\d+)\s+hp\s+or\s+less)?/
  );
  if (typedHp) {
    const sym = typedHp[2].toUpperCase();
    const hp = typedHp[3];
    return {
      what: hp ? `Basic {${sym}} Pokémon ≤${hp} HP` : `Basic {${sym}} Pokémon`,
      count: Number(typedHp[1]),
      destination,
      upTo: true,
    };
  }

  const typedEvolution = lower.match(
    /(?:up to\s+(\d+)\s+)?evolution\s+(\{[a-z]\})\s+pok[ée]mon/
  );
  if (typedEvolution) {
    const sym = typedEvolution[2].toUpperCase();
    const n = typedEvolution[1] ? Number(typedEvolution[1]) : 1;
    return {
      what: `Evolution ${sym} Pokémon`,
      count: n,
      destination,
      upTo: !!typedEvolution[1] || lower.includes('up to'),
    };
  }

  const typedBasicMon = lower.match(
    /(?:up to\s+(\d+)\s+)?basic\s+(\{[a-z]\})\s+pok[ée]mon/
  );
  if (typedBasicMon) {
    const sym = typedBasicMon[2].toUpperCase();
    const n = typedBasicMon[1] ? Number(typedBasicMon[1]) : 1;
    return {
      what: `Basic ${sym} Pokémon`,
      count: n,
      destination,
      upTo: !!typedBasicMon[1] || lower.includes('up to'),
    };
  }

  if (destination === 'bench' && lower.includes('basic pok') && lower.includes('hp or less')) {
    const m = lower.match(/up to\s+(\d+)\s+basic pok/);
    const hp = lower.match(/(\d+)\s+hp\s+or\s+less/);
    return {
      what: hp ? `Basic Pokémon ≤${hp[1]} HP` : 'Basic Pokémon',
      count: m ? Number(m[1]) : 1,
      destination: 'bench',
      upTo: true,
    };
  }

  const typedEnergyUpTo = lower.match(/up to\s+(\d+)\s+basic\s+(\{[a-z]\})\s+energy/);
  if (typedEnergyUpTo) {
    return {
      what: `Basic ${typedEnergyUpTo[2].toUpperCase()} Energy`,
      count: Number(typedEnergyUpTo[1]),
      destination,
      upTo: true,
    };
  }

  // Scope bare word-presence checks to the search target clause ("search your
  // deck for a Supporter card, ..."), not the whole ability text — otherwise
  // an unrelated "this Pokémon" earlier in the text (e.g. a usage condition
  // like "if this Pokémon is in the Active Spot") falsely matches "pokémon"
  // before the real target ("Supporter") is ever checked.
  const scope = lower.match(/(?:search your deck|look through your deck) for ([^.]*)/)?.[1] || lower;

  const typedEnergy = lower.match(/basic\s+(\{[a-z]\})\s+energy/);
  if (typedEnergy) {
    what = `Basic ${typedEnergy[1].toUpperCase()} Energy`;
  } else if (/\bspecial energy\b/.test(scope)) {
    // Archeops Primal Turbo (customcheck-017): "a Special Energy card" never matches a Basic Energy.
    what = 'Special Energy';
  } else if (/\{[a-z]\} energy/.test(scope)) {
    // "search your deck for up to 2 {G} Energy cards" (Rillaboom Voltage Beat)
    what = `${scope.match(/(\{[a-z]\}) energy/)[1].toUpperCase()} Energy`;
  } else if (/up to\s+(\d+)\s+basic energy/.test(scope)) {
    const m = scope.match(/up to\s+(\d+)\s+basic energy/);
    what = 'Basic Energy';
    count = Number(m[1]);
    upTo = true;
  } else if (scope.includes('basic energy')) {
    what = 'Basic Energy';
  } else if (/pok[eé]mon tool/.test(scope)) {
    // Farfetch'd Impromptu Carrier: a Tool, not a Pokémon.
    what = 'Pokémon Tool';
  } else if (/\bstadiums?\b/.test(scope) && !/supporter|item|trainer|energy|pok[eé]mon/.test(scope)) {
    // Continent Tow (user's scan): "search your deck for a Stadium" — no "card", no reveal.
    what = 'Stadium';
  } else if (scope.includes('supporter')) {
    what = 'Supporter';
  } else if (scope.includes('item')) {
    what = 'Item';
  } else if (scope.includes('trainer')) {
    what = 'Trainer';
  } else if (scope.includes('energy')) {
    what = 'Energy';
  } else if (/up to\s+(\d+)\s+basic pok/.test(scope)) {
    const m = scope.match(/up to\s+(\d+)\s+basic pok/);
    what = 'a Basic Pokémon';
    count = Number(m[1]);
    upTo = true;
  } else if (scope.includes('basic pokémon') || scope.includes('basic pokemon')) {
    what = 'a Basic Pokémon';
  } else if (/up to\s+(\d+)\s+pok/.test(scope)) {
    const m = scope.match(/up to\s+(\d+)\s+pok/);
    what = 'a Pokémon';
    count = Number(m[1]);
    upTo = true;
  } else if (scope.includes('pokémon') || scope.includes('pokemon')) {
    what = 'a Pokémon';
  }

  const nameWord = scope.match(NAME_WORD_CLAUSE)?.[0];
  if (nameWord && what) what = `${what} ${nameWord.trim()}`;

  if (!upTo) {
    const upToM = lower.match(/up to\s+(\d+)/);
    if (upToM) {
      count = Number(upToM[1]);
      upTo = true;
    }
  }

  // The branches above reduce a Pokémon kind to "a Pokémon" / "a Basic Pokémon". The printed
  // kind may say more ("a {C} Pokémon with 100 HP or less", "an Evolution Pokémon"): the shared
  // deck-search grammar reads it, so a reworded Ability keeps its type, stage and HP cap.
  if (GUESSED_POKEMON_WHATS.has(what)) {
    const searchClause = lower.match(/search your deck for [^.]*\.?/)?.[0];
    const printed = searchClause ? parseSearchDeckParams(searchClause) : null;
    const plain = !printed || printed.type || printed.alternatives || printed.nameFilter;
    if (!plain && /pokémon/i.test(printed.what) && !GENERIC_POKEMON_KINDS.has(printed.what)) what = printed.what;
  }

  return { what, count, destination, upTo };
}

// "attach a Basic {R} Energy card from your hand to 1 of your Benched {R} Pokémon" (Energy
// Carnival, Golden Flame, …) → which hand Energy may go where. Null when the text is not a
// hand attach. handTarget is the printed target phrase ("this pokémon", "1 of your pokémon").
function parseHandAttach(lower) {
  // The player's own attach action only: not "Whenever you attach…" / "To attach…" rules text.
  const clause = lower.match(/(?:^|\. |you may |if you do, )attach ([^.]*?) from your hand to ([^.]*?)(?:\.|$)/);
  if (!clause || /^this card\b/.test(clause[1])) return null;
  const [, what, rawTarget] = clause;
  const types = [...what.matchAll(/\{([a-z])\}/g)]
    .map((m) => ENERGY_SYMBOL_TYPES[m[1]])
    .filter(Boolean);
  const named = what.match(/^(?:an?|1) ([a-z'é -]+?) energy card/)?.[1] || null;
  const oneOfEach = /\bor 1 of each\b/.test(what);
  const upTo = Number(what.match(/up to (\d+)/)?.[1] || 0);
  return {
    handCount: upTo || (oneOfEach ? types.length : 1),
    handTarget: rawTarget.replace(/\s*\(.*$/, '').trim(),
    handEnergy: {
      types,
      basic: /\bbasic\b/.test(what),
      special: named === 'special',
      name: named && !/^(?:basic|special)\b/.test(named) && types.length === 0 ? named : null,
      // "up to 3 in any combination of {R} and {M}": several of one type are fine.
      anyCombination: /in any combination/.test(what),
    },
    handAttachEach: /in any way you like/.test(rawTarget),
  };
}

// Legacy Pokémon Power / Poké-Power use restriction: "This power can't be used if <this
// Pokémon> is Asleep, Confused, or Paralyzed" / "is affected by a Special Condition".
export const POWER_CONDITION_CLAUSE =
  /(?:this )?(?:pok[eé]mon )?power can't be used if [\s\S]*?(asleep, confused, or paralyzed|affected by a special condition)[^.]*\.?/g;

// "If Lanturn becomes Asleep, Confused, or Paralyzed after you have used this power, …" ends
// the power's effect; it inflicts nothing either.
const POWER_ENDS_CLAUSE = /if [^.]*? becomes asleep, confused, or paralyzed[^.]*\./g;

function stripPowerConditionClause(lower) {
  return lower.replace(POWER_CONDITION_CLAUSE, '').replace(POWER_ENDS_CLAUSE, '');
}

// Stance Change / Schooling (hand, by name), V Transformation / Phantom Transformation
// (discard pile), Transformative Start (deck) and Ditto Transform (hand Basic on top).
// `keepState`: attached cards, counters, conditions and effects stay on the new Pokémon;
// otherwise this Pokémon and its attached cards are discarded first.
function parseTransformShape(lower) {
  const onTop = /put a basic pok[eé]mon from your hand on top of this pok[eé]mon/.test(lower);
  const source = /search your deck/.test(lower)
    ? 'deck'
    : /discard pile/.test(lower)
      ? 'discard'
      : 'hand';
  // Deoxys Form Change, Castform Temperament, Ditto Duplicate, Unown Shuffle.
  const formChange = lower.match(/search your deck for (?:any|another) ([^.,]+?) and switch it with/)?.[1];
  const what =
    formChange ||
    lower.match(/switch this pok[eé]mon with an? ([^.,]+?) in your hand/)?.[1] ||
    lower.match(/choose an? ([^.,]+?)(?:, except any [^,]+,)? (?:from your discard pile|you find there)/)?.[1] ||
    (onTop ? 'basic pokémon' : null);
  return {
    source,
    what: what ? what.trim() : null,
    except: lower.match(/except any ([a-z0-9é' -]+?)[,.]/)?.[1]?.trim() || null,
    keepState: onTop || /(?:remain|are now) on the new pok[eé]mon/.test(lower),
    ...(/any cards attached to this pok[eé]mon and damage counters remain on the new pok[eé]mon/.test(lower)
      ? { keepConditions: false }
      : {}),
    onTop,
    shuffle: source === 'deck',
  };
}

// Buzzap / Buzzap Thunder / Battery: what the card provides once attached as Energy and
// which of your Pokémon may receive it.
function parseSelfAttachEnergyShape(lower) {
  const every = lower.match(/provides every type of energy but provides only (\d+) energy/);
  const typed = lower.match(/provides (\d+) \{([a-z])\} energy/);
  const provides = every
    ? Array(Number(every[1])).fill('Wildcard')
    : typed && ENERGY_SYMBOL_TYPES[typed[2]]
      ? Array(Number(typed[1])).fill(ENERGY_SYMBOL_TYPES[typed[2]])
      : null;
  const target = lower.match(
    /attach (?:this card|it) (?:from your hand )?to (?:1|one) of your (other )?([^.]*?) as a special energy/
  );
  return {
    fromHand: /attach this card from your hand/.test(lower),
    provides,
    targetOther: Boolean(target?.[1]),
    targetFilter: target?.[2]?.trim() || null,
  };
}

const SELF = 'this pok[eé]mon';

/**
 * Parse-hole sweep D4: the cost or the "If you do," half of an activated Ability that the
 * keyword branches drop. A `cost: true` step that skips stops the rest of the effect.
 */
function withIfYouDoHalves(lower, parsed) {
  let steps = parsed;
  const markCosts = () => {
    for (const step of steps) step.cost = true;
  };

  // Chandelure Haunting Trade (customhb-1170, from swsh11-026): this Pokémon and everything attached
  // goes to the Lost Zone as the cost, then one Energy of the opponent's follows it. The keyword
  // branches read "attached to 1 of your opponent's Pokémon" as moving Energy between your own.
  if (
    new RegExp(
      `you may move ${SELF} and all attached cards (?:in|into) the lost zone\\. if you do, move an energy attached to (?:1|one) of your opponent's pok[eé]mon (?:in|into) the lost zone`
    ).test(lower)
  ) {
    return [
      { type: 'selfLeavesAbility', to: 'lostZone', withAttached: true, cost: true, guidance: 'Put this Pokémon and all attached cards in the Lost Zone (cost).' },
      { type: 'sendEnergyToLostZone', energy: 'Energy', guidance: "Put an Energy attached to 1 of your opponent's Pokémon in the Lost Zone." },
    ];
  }

  // Misty's Psyduck Flustered Leap: bottom card of the deck, then this Pokémon onto the deck.
  if (new RegExp(`discard the bottom card of your deck\\. if you do, discard all cards from ${SELF} and put ${SELF} on top of your deck`).test(lower)) {
    return [{ type: 'selfLeavesAbility', to: 'deckTop', payDeckBottom: true, guidance: 'Once during your turn: discard the bottom card of your deck, then put this Pokémon on top of your deck.' }];
  }

  // Azelf Time Walk: look at the Prizes, take a Pokémon, set a hand card as a Prize.
  if (/look at all of your face-down prize cards\. if you do, you may choose 1 pok[eé]mon you find there[^.]*put it into your hand\. then, choose 1 card in your hand and put it as a prize card face down/.test(lower)) {
    return [{ type: 'prizeToHand', count: 1, lookPokemon: true, replace: true, guidance: 'Look at your Prize cards; you may swap a Pokémon there for a card from your hand.' }];
  }

  // Malamar Psychic Insight: two looks, no card moves.
  if (/look at the top card of your opponent's deck\. if you do, look at the top card of your deck/.test(lower)) {
    return [
      { type: 'lookAtTopAbility', count: 1, opponent: true, lookOnly: true, cost: true, guidance: "Look at the top card of your opponent's deck." },
      { type: 'lookAtTopAbility', count: 1, opponent: false, lookOnly: true, guidance: 'Look at the top card of your deck.' },
    ];
  }

  // Repeated discard-pile attaches: Milotic Energy Grace "attach 3 basic Energy cards … to 1 of
  // your Pokémon (excluding Pokémon-EX)", Electrode-GX "attach 5 Energy cards … to your Pokémon,
  // except Pokémon-GX or Pokémon-EX, in any way you like", Tapu Koko Prism Star "choose 2 of
  // your Benched Pokémon and attach a {L} Energy card … to each of them".
  const attach = steps.find((step) => step.type === 'attachAbility' && step.fromDiscard);
  const many = lower.match(/attach (\d+) (?:basic )?energy cards from your discard pile to (1 of )?your pok[eé]mon/);
  const each = lower.match(/choose (\d+) of your benched pok[eé]mon and attach an? \{[a-z]\} energy card from your discard pile to each of them/);
  if (attach && (many || each)) {
    attach.count = Number((many || each)[1]);
    if (many?.[2]) attach.sameTarget = true;
    if (each) Object.assign(attach, { distinctTargets: true, target: 'your benched pokémon' });
    const excluded = lower.match(/(?:except|excluding) (pok[eé]mon-gx or pok[eé]mon-ex|pok[eé]mon-ex|pok[eé]mon-gx)\b/)?.[1] || '';
    const kinds = [excluded.includes('-gx') && 'GX', excluded.includes('-ex') && 'EX'].filter(Boolean);
    if (kinds.length > 0) attach.excludeKinds = kinds;
  }

  // "Discard … from your hand. If you do, …" (Ninetales Nine Temptations): the discard is the
  // cost, so it runs first (its handler ends the effect when the hand cannot pay).
  const handCost = steps.find((step) => step.type === 'discardCostAbility');
  if (handCost && /from your hand\. if you do\b/.test(lower)) steps = [handCost, ...steps.filter((step) => step !== handCost)];

  // Elusive Master: the Bench placement is the cost, so it runs before "draw 3 cards".
  const placement = steps.find((step) => step.type === 'selfBenchPlacementAbility' && step.cost);
  if (placement) steps = [placement, ...steps.filter((step) => step !== placement)];

  // Pyukumuku Pitch a Pyukumuku: "reveal it and put it on the bottom of your deck. If you do".
  if (/if this pok[eé]mon is in your hand, you may reveal it and put it on the bottom of your deck\. if you do/.test(lower)) {
    steps = [{ type: 'selfLeavesAbility', fromHand: true, to: 'deckBottom', cost: true, guidance: 'Put this Pokémon from your hand on the bottom of your deck (cost).' }, ...steps];
  }

  // Audino Busybody (bw7-126, customhb-1375): "… you may reveal it. If you do, heal … Then, discard this Pokémon."
  if (/if this pok[eé]mon is in your hand, you may reveal it\. if you do, [^.]*\. then, discard this pok[eé]mon/.test(lower)) {
    steps = [...steps, { type: 'selfLeavesAbility', fromHand: true, to: 'discard', guidance: 'Discard this Pokémon from your hand.' }];
  }

  // Goodra Gooey Regeneration, Porygon-Z-GX Troubleshooting.
  const energyCost = lower.match(new RegExp(`you may discard (an|a special) energy (?:attached to|from) ${SELF}\\. if you do`));
  if (energyCost) {
    steps = [
      { type: 'discardOwnAttachedEnergy', selfOnly: true, special: energyCost[1] === 'a special', cost: true, guidance: 'Discard an Energy from this Pokémon (cost).' },
      ...steps,
    ];
  }

  // customhb Dondozo ex Another Round (set.json record customhb-1368): "You may discard a Pokémon Tool from this
  // Pokémon. If you do so, search your deck for a Pokémon Tool card." The Tool discard is the cost of the search.
  if (new RegExp(`you may discard an? pok[eé]mon tool(?: card)? (?:attached to|from) ${SELF}\\. if you do(?: so)?,`).test(lower)) {
    steps = [
      { type: 'discardOwnAttachedTool', selfOnly: true, cost: true, guidance: 'Discard a Pokémon Tool from this Pokémon (cost).' },
      ...steps,
    ];
  }

  // Iono's Kilowattrel Flashing Draw: "You must discard a Basic {L} Energy from this Pokémon in
  // order to use this Ability." The attached-Energy discard is the cost of the draw that follows.
  const mustDiscardOwn = lower.match(
    new RegExp(`you must discard an? (basic )?((?:\\{[a-z]\\}|[a-z]+) )?energy(?: card)? from ${SELF} in order to use this ability`)
  );
  if (mustDiscardOwn) {
    const energyType = mustDiscardOwn[2] ? parseEnergyTypeHint(mustDiscardOwn[2]) : null;
    steps = [
      {
        type: 'discardOwnAttachedEnergy',
        selfOnly: true,
        cost: true,
        ...(mustDiscardOwn[1] ? { basicOnly: true } : {}),
        ...(energyType ? { energyTypes: [energyType] } : {}),
        guidance: 'Discard an Energy from this Pokémon (cost).',
      },
      ...steps,
    ];
  }

  // Ampharos Unseen Flash: "put 2 {L} Energy cards from your hand in the Lost Zone. If you do".
  const lostCost = lower.match(/you may put (\d+) \{([a-z])\} energy cards? from your hand in the lost zone\. if you do/);
  if (lostCost) {
    steps = [
      { type: 'lostZoneCost', count: Number(lostCost[1]), energyType: ENERGY_SYMBOL_TYPES[lostCost[2]] || null, cost: true, guidance: 'Put Energy from your hand in the Lost Zone (cost).' },
      ...steps,
    ];
  }

  // Mega Heatran ex Burning Bargain (customhb-1190): "you may put a card from your hand into the
  // Lost Zone. If you do, …" — any hand card pays, and the effect after it only runs if one was put.
  // Lampent Lost And Found / Mega Heatran ex (published text): "a Pokémon Tool card", "an Energy card".
  const lostAnyCard = lower.match(/you may put (a|an|\d+) (energy |pokémon tool |item |trainer |supporter )?cards? from your hand (?:in|into) the lost zone\. if you do/);
  if (lostAnyCard && !lostCost) {
    const count = /^\d+$/.test(lostAnyCard[1]) ? Number(lostAnyCard[1]) : 1;
    const kind = lostAnyCard[2]?.trim();
    steps = [
      {
        type: 'lostZoneCost',
        count,
        ...(kind ? { kind } : {}),
        cost: true,
        guidance: `Put ${kind ? `a ${kind} card` : 'a card'} from your hand in the Lost Zone (cost).`,
      },
      ...steps,
    ];
  }

  // Tyrunt In Fighting (customcheck-012): the Benched Pokémon is the cost, so it runs before the draw.
  if (/you may discard (?:a|1) benched pok[eé]mon and all cards attached to it in order to/.test(lower)) {
    steps = [
      { type: 'discardOwnBenchPokemon', count: 1, required: true, cost: true, guidance: 'Discard a Benched Pokémon and all cards attached to it (cost).' },
      ...steps,
    ];
  }

  // Unown Farewell Letter: "discard this Pokémon and all cards attached to it (…). If you do".
  if (new RegExp(`you may discard ${SELF} and all cards attached to it[^.]*\\. if you do`).test(lower)) {
    steps = [{ type: 'selfLeavesAbility', to: 'discard', cost: true, guidance: 'Discard this Pokémon and its attached cards (cost).' }, ...steps];
  }

  // Cofagrigus Six Feet Under, Milotic Energy Grace: "you may Knock Out this Pokémon. If you do".
  const koFirst = new RegExp(`you may knock out ${SELF}\\. if you do`).test(lower);
  // Electrode-GX Extra Energy Bomb: "… If you do, this Pokémon is Knocked Out."
  const koAfter = new RegExp(`if you do, ${SELF} is knocked out`).test(lower);
  if (koFirst || koAfter) {
    if (koAfter) markCosts();
    for (const step of steps) if (step.type === 'attachAbility') step.excludeSelf = true;
    steps = [...steps, { type: 'selfLeavesAbility', to: 'knockOut', guidance: 'This Pokémon is Knocked Out.' }];
  }

  // Dusclops/Dusknoir Cursed Blast: "put N damage counters on 1 of your opponent's Pokémon. If you
  // use this Ability, this Pokémon is Knocked Out." The reducer's KO flow awards the Prizes.
  if (steps.some((step) => step.type === 'moveDamageAbility' && step.selfKnockOut)) {
    steps = [...steps, { type: 'selfLeavesAbility', to: 'knockOut', guidance: 'This Pokémon is Knocked Out.' }];
  }

  // Iron Bundle Hyper Blower: "If you do, discard this Pokémon and all attached cards."
  if (new RegExp(`if you do, discard ${SELF} and all attached cards`).test(lower)) {
    markCosts();
    steps = [...steps, { type: 'selfLeavesAbility', to: 'discard', guidance: 'Discard this Pokémon and its attached cards.' }];
  }

  // Banette Puppet Offering, Tapu Koko Prism Star Dance of the Ancients.
  if (new RegExp(`if you do, (?:put ${SELF} in the lost zone|discard all cards from ${SELF} and put it in the lost zone)`).test(lower)) {
    markCosts();
    steps = [...steps, { type: 'selfLeavesAbility', to: 'lostZone', guidance: 'Put this Pokémon in the Lost Zone; discard its attached cards.' }];
  }
  return steps;
}

// Unown MISSING / HAND / DAMAGE: the printed threshold that wins the game.
function parseWinCondition(lower) {
  const lostZone = lower.match(/opponent has (\d+) or more supporter cards in the lost zone/);
  if (lostZone) return { kind: 'opponentLostZoneSupporters', count: Number(lostZone[1]) };
  const hand = lower.match(/you have (\d+) or more cards in your hand/);
  if (hand) return { kind: 'handSize', count: Number(hand[1]) };
  const counters = lower.match(/(\d+) or more damage counters on your benched pok[eé]mon/);
  if (counters) return { kind: 'benchDamageCounters', count: Number(counters[1]) };
  return null;
}

const DISCARD_BENCH_MOVE_ENERGY =
  /you may discard (?:1|a|one) of your benched pok[eé]mon and move all energy(?: cards?)? attached to that pok[eé]mon to this pok[eé]mon/;

export const PLAY_LOCK_CLAUSE =/can'?t play [^.]*from (?:his or her|their) hand/;
// "each play" is the corpus typo for "each player"; it must not match the
// substring inside "each player's hand" (Chandelure TWM's draw text parsed as
// a play lock that would have blocked every card in hand).
export const EACH_PLAYER_LOCK = /(?:each player|neither player|each play) can'?t play any/;

export function parseAbility(text = '') {
  const lower = rewriteLegacyPowerWording(normalizeText(text));
  let steps = [];

  // Shedinja Vessel of Life, Klefki Wonder Lock, Unown Q/G/E: the card attaches itself as a
  // Pokémon Tool, and the rest of the text is that Tool's effect, not more Ability steps.
  const selfTool = parseSelfAttachTool(lower);
  if (selfTool) {
    return [
      {
        type: 'selfAttachToolAbility',
        ...selfTool,
        guidance:
          'Once during your turn: discard all cards attached to this Pokémon and attach it to 1 of your Pokémon as a Pokémon Tool card (as described).',
      },
    ];
  }

  // Sableye / Grafaiai / Whimsicott Trickster: move this Pokémon's Tool to the opponent's Active
  // Pokémon, discarding the Tool already there.
  if (
    /you may move the pok[eé]mon tool attached to this pok[eé]mon to your opponent's active pok[eé]mon/.test(
      lower.replace(/[‘’]/g, "'")
    )
  ) {
    return [
      {
        type: 'moveToolToOpponentAbility',
        guidance:
          "Once during your turn: move the Pokémon Tool attached to this Pokémon to your opponent's Active Pokémon, discarding any Tool already there (as described).",
      },
    ];
  }

  // Excadrill Excavation: attach a Pokémon Tool from your discard pile to this Pokémon.
  if (/you may attach a pok[eé]mon tool from your discard pile to this pok[eé]mon/.test(lower)) {
    return [
      {
        type: 'attachToolFromDiscardAbility',
        guidance:
          'Once during your turn: you may attach a Pokémon Tool from your discard pile to this Pokémon (as described).',
      },
    ];
  }

  // Doduo Two Minds: look at the bottom N cards of your deck, may move 1 of them to the top.
  {
    const twoMinds = lower.match(
      /look at the bottom (\d+) cards of your deck\. you may move 1 of those cards to the top of your deck/
    );
    if (twoMinds) {
      return [
        {
          type: 'bottomCardToTopAbility',
          count: Number(twoMinds[1]),
          guidance: `Once during your turn: look at the bottom ${twoMinds[1]} cards of your deck and you may move 1 of them to the top.`,
        },
      ];
    }
  }

  // ── 1. Search (deck → hand / bench) ─────────────────────────────────────
  // Karrablast Shell On (sm4-7): "search your deck for a card that evolves from this Pokémon and
  // put it onto this Pokémon to evolve it" evolves the holder (trainer-steps searchEvolve).
  const evolvesSelf = /search your deck for (?:a|an evolution) card that evolves from this pok[eé]mon and put it onto this pok[eé]mon/.test(lower);
  if (evolvesSelf) {
    steps.push({
      type: 'searchEvolve',
      ontoSource: true,
      guidance: 'Once during your turn: search your deck for a card that evolves from this Pokémon and evolve it.',
    });
  } else if (
    lower.includes('search your deck') ||
    lower.includes('look through your deck') ||
    (lower.includes('find') && lower.includes('from your deck')) ||
    (lower.includes('up to') && lower.includes('from your deck') && lower.includes('into your hand')) ||
    (lower.includes('from your deck') && lower.includes('into your hand'))
  ) {
    const parsed = parseAbilitySearchParams(lower);
    // Steven's Metagross ex X-Boot: "a Basic {P} Energy card, a Basic {M} Energy card, or 1 of
    // each" is up to 2 Basic Energy, at most one of each type.
    const oneOfEach = lower.match(
      /search your deck for an? basic \{([a-z])\} energy card, an? basic \{([a-z])\} energy card, or 1 of each/
    );
    const oneEachOf = oneOfEach ? [oneOfEach[1], oneOfEach[2]].map((l) => ENERGY_SYMBOL_TYPES[l]) : null;
    if (oneEachOf) Object.assign(parsed, { what: `Basic ${oneEachOf.join(' or ')} Energy`, count: 2, upTo: true });
    const what = parsed.what;
    // "…and attach it to 1 of your Benched {D} Pokémon" (Sinister Surge), "…attach them to this
    // Pokémon", "…attach them to your Pokémon in any way you like": the searched cards go onto
    // Pokémon, not into the hand. "…attach it to your Active Pokémon" (customhb Garchomp Excavation).
    // "…and attach to one of your Pokémon" (Alolan Golem Electrum Deposit) drops the pronoun.
    const attachClause = lower.match(
      /search your deck for [^.]*? and attach (?:(?:it|them) )?to (this pok[eé]mon|(?:1|one) of your [^.]*?pok[eé]mon|your (?:[^.]*?pok[eé]mon|[a-z0-9 .'’-]+? or [a-z0-9 .'’-]+?) in any way you like|your active pok[eé]mon)/
    )?.[1];
    const attachEach = Boolean(attachClause?.endsWith('in any way you like'));
    const attachTarget = !attachClause
      ? null
      : /^this pok/.test(attachClause)
        ? 'this pokémon'
        : attachClause.replace(/^(?:1|one) of /, '').replace(/ in any way you like$/, '');
    const attachDamage = attachTarget
      ? Number(lower.match(/in this way, place (\d+) damage counters? on that pok/)?.[1] || 0)
      : 0;
    const dest = attachTarget ? 'attach' : parsed.destination === 'bench' ? 'Bench' : 'hand';
    const count = parsed.count || 1;
    const destLabel = { Bench: 'put on Bench', hand: 'add to hand', attach: `attach it to ${attachTarget}` }[dest];
    steps.push({
      type: 'searchAbility',
      what,
      count,
      destination: dest,
      ...(attachTarget ? { attachTarget, attachDamage, ...(attachEach ? { attachEach } : {}) } : {}),
      ...(oneEachOf ? { oneEachOf } : {}),
      upTo: parsed.upTo || false,
      reveal: textRevealsPicks(lower),
      guidance: `Once during your turn: search your deck for ${count > 1 || parsed.upTo ? `up to ${count} ` : ''}${what} → ${destLabel}, then shuffle.`,
    });
  }

  // customhb Darkrai VSTAR Star Abyss (set.json record customhb-1349): "Each player puts all cards in
  // their hand into the Lost Zone. Then, each player draws 6 cards." The hand goes before the draw below.
  if (/each player puts all cards in their hand (?:in|into) the lost zone/.test(lower)) {
    steps.push({
      type: 'handToLostZone',
      eachPlayer: true,
      guidance: 'Once during your turn: each player puts all cards in their hand into the Lost Zone.',
    });
  }

  // ── 2. Draw (broadened: bare N, "a card", "until N", "each player", opponent) ──
  // "draw until you have N cards"
  const until = lower.match(/draw\s+cards?\s+until\s+you have\s+(\d+)\s+cards?/);
  if (until) {
    steps.push({
      type: 'drawAbility',
      count: Number(until[1]),
      until: true,
      guidance: `Once during your turn: draw cards until you have ${until[1]} in your hand.`,
    });
  } else if (lower.includes('each player draws') || lower.includes('each player must draw')) {
    // "Each player draws a card" / "Each player draws 3 cards" — both players draw N
    const eachCount = Number(lower.match(/each player (?:draws|must draw)\s+(\d+)\s+cards?/)?.[1] || 1);
    steps.push({
      type: 'drawAbility',
      count: eachCount,
      eachPlayer: true,
      guidance: `Once during your turn: each player draws ${eachCount} card${eachCount === 1 ? '' : 's'}.`,
    });
  } else if (lower.includes('your opponent draws')) {
    // "Your opponent draws N cards" — opponent-facing draw
    const oppM = lower.match(/your opponent draws?\s+(\d+)\s+cards?/);
    steps.push({
      type: 'opponentDraw',
      count: oppM ? Number(oppM[1]) : 1,
      guidance: `Once during your turn: your opponent draws ${oppM ? oppM[1] : '1'} card${oppM && oppM[1] !== '1' ? 's' : ''}.`,
    });
  } else if (/discard your hand and draw (\d+) cards?/.test(lower)) {
    // "Discard your hand and draw N cards" (Rayquaza VMAX Azure Pulse): the hand goes first.
    const m = lower.match(/discard your hand and draw (\d+) cards?/);
    steps.push({
      type: 'discardHandThenDraw',
      count: Number(m[1]),
      guidance: `Once during your turn: discard your hand and draw ${m[1]} cards.`,
    });
  } else if (/draw\s+(\d+)\s+cards?/.test(lower)) {
    // "Draw N cards" — standard
    const m = lower.match(/draw\s+(\d+)\s+cards?/);
    steps.push({
      type: 'drawAbility',
      count: Number(m[1]),
      guidance: `Once during your turn: draw ${m[1]} card${m[1] !== '1' ? 's' : ''}.`,
    });
  } else if (/draw\s+a\s+card/.test(lower)) {
    // "Draw a card" — no number
    steps.push({
      type: 'drawAbility',
      count: 1,
      guidance: 'Once during your turn: draw 1 card.',
    });
  }

  // ── 3. Switch / bring in ────────────────────────────────────────────────
  const isOpponentBenchSwitch = lower.includes("opponent's benched");
  // customhb Mega Darkrai ex Transmission: "attach … from your hand to 1 of your Benched Pokémon. If you
  // do, switch that Pokémon to the Active Spot." The switch follows the attach and takes that Pokémon in.
  const attachThenSwitch =
    /attach [^.]*? from your hand to [^.]*\. if you do, switch that pok[eé]mon to the active spot/.test(lower);
  if (
    !attachThenSwitch &&
    (isBenchActiveSwitchText(lower) ||
    ((lower.includes('switch your active') ||
      lower.includes('switch in 1 of') ||
      lower.includes('bring in 1 of')) &&
      (lower.includes('benched') || lower.includes('bench'))))
  ) {
    const typedBench = lower.match(/benched\s+\{([a-z])\}\s+pok/);
    const typedActive = lower.match(/switch your active\s+\{([a-z])\}\s+pok/);
    const poisonNewActive =
      lower.includes('if you do') &&
      (lower.includes('now poisoned') || lower.includes('is now poisoned'));
    // "If you do, your opponent switches their Active Pokémon with 1 of their Benched Pokémon"
    // (Vanilluxe Slippery Soles, Metagross Magnetic Warp, Hatterene Witch Rondo), "… switch out
    // your opponent's Active Pokémon to the Bench" (Samurott Torrential Whirlpool): the opponent
    // picks. Mawile VSTAR Star Rondo: "… switch 1 of your opponent's Benched Pokémon with their
    // Active Pokémon" — the player picks. Both follow the player's own switch.
    const opponentFollowUp = /if you do, (?:your opponent switches (?:their|his or her) active pok[eé]mon with 1 of (?:their|his or her) benched pok[eé]mon|switch out your opponent's active pok[eé]mon to the bench)/.test(lower)
      ? 'switchOpponentOut'
      : /if you do, switch 1 of your opponent's benched pok[eé]mon with their active pok[eé]mon/.test(lower) ||
          // customhb Sneasel Ambush: the whole effect is the player's own gust.
          /(?:^|[.,] )switch your opponent's active pok[eé]mon with 1 of their benched pok[eé]mon/.test(lower)
        ? 'switchOpponent'
        : null;
    // The follow-up comes after the player's own switch only when one is printed before "If
    // you do"; Ninetales Nine Temptations / Volcanion Prism Star Jet Geyser pay a hand discard.
    const ownSwitchFirst = /switch (?:your active pok[eé]mon with 1 of your benched|(?:it|this pok[eé]mon) with your active|1 of your benched [^.]*with your active)[^.]*[.,] if you do/.test(lower);
    // Mabosstiff Intimidating Howl, Shinx Big Roar, Iron Bundle Hyper Blower: the gust is the
    // whole effect and the opponent picks. The Active/Bench position gate lives in the executors.
    // Salamence Intimidating Roar (customhb): "you may have your opponent switch their Active
    // Pokémon with 1 of their Benched Pokémon" — the same gust, the opponent picks.
    const gustOnly =
      !opponentFollowUp &&
      /you may (?:switch out your opponent's active pok[eé]mon to the bench|have your opponent switch (?:their|his or her) active pok[eé]mon with 1 of (?:their|his or her) benched pok[eé]mon)/.test(lower);
    if (gustOnly) {
      steps.push({
        type: 'switchOpponentOut',
        guidance: "Once during your turn: switch out your opponent's Active Pokémon to the Bench (your opponent chooses the new Active).",
      });
    }
    if (opponentFollowUp && !ownSwitchFirst) {
      steps.push({
        type: opponentFollowUp,
        guidance:
          opponentFollowUp === 'switchOpponentOut'
            ? 'Your opponent switches their Active Pokémon with 1 of their Benched Pokémon.'
            : "Switch 1 of your opponent's Benched Pokémon with their Active Pokémon.",
      });
    }
    if (!gustOnly && (!opponentFollowUp || ownSwitchFirst)) steps.push({
      type: 'switchAbility',
      target: isOpponentBenchSwitch && !opponentFollowUp ? 'opponent' : 'self',
      // "switch it/this Pokémon with your Active" — the ability's own holder is the bench pick.
      selfSwap: /switch (?:it|this pok[eé]mon) with your active/.test(lower),
      pokemonType: typedBench ? parseEnergyTypeHint(`{${typedBench[1]}}`) : null,
      ...(typedActive ? { activePokemonType: parseEnergyTypeHint(`{${typedActive[1]}}`) } : {}),
      exceptName: lower.match(/except any ([^.,]+)/)?.[1]?.trim().toLowerCase() || null,
      poisonNewActive,
      guidance: isOpponentBenchSwitch && !opponentFollowUp
        ? 'Once during your turn: switch in 1 of your opponent\'s Benched Pokémon.'
        : poisonNewActive
          ? 'Once during your turn: switch your Active with 1 of your Benched Pokémon; the new Active is Poisoned.'
          : 'Once during your turn: switch your Active with 1 of your Benched Pokémon.',
    });
    if (opponentFollowUp && ownSwitchFirst) {
      steps.push({
        type: opponentFollowUp,
        afterOwnSwitch: true,
        guidance:
          opponentFollowUp === 'switchOpponentOut'
            ? 'Then your opponent switches their Active Pokémon with 1 of their Benched Pokémon.'
            : "Then switch 1 of your opponent's Benched Pokémon with their Active Pokémon.",
      });
    }
  }

  // Mysterious Potion: one coin flip picks heal OR counters, so neither generic step below applies.
  const coinHealOrCounters = lower.match(
    /choose 1 of your pok[eé]mon and flip a coin\. if heads, heal (\d+) damage from that pok[eé]mon\. if tails, (?:put|place) (\d+) damage counters? on that pok[eé]mon/
  );
  if (coinHealOrCounters) {
    steps.push({
      type: 'coinHealOrCountersAbility',
      heal: Number(coinHealOrCounters[1]),
      counters: Number(coinHealOrCounters[2]),
      guidance: `Once during your turn: choose 1 of your Pokémon and flip a coin. Heads: heal ${coinHealOrCounters[1]} damage. Tails: put ${coinHealOrCounters[2]} damage counters on it.`,
    });
  }

  // ── 4. Heal / remove damage counters ────────────────────────────────────
  if (!coinHealOrCounters && (lower.includes('heal') || (lower.includes('remove') && lower.includes('damage counter')))) {
    const amount = lower.match(/heal\s+(\d+)\s+damage/)?.[1] || lower.match(/remove\s+(?:up to\s+)?(\d+)\s+damage/)?.[1] || null;
    const all = lower.includes('all damage');
    const cure = lower.includes('special condition') || lower.includes('recover');
    // "Heal all damage from 1 of your Pokémon" (Primarina Enriching Melody) lets the
    // player pick ANY of their Pokémon, unlike a self/Active-only heal. Flag it so the
    // interactive executor opens a target picker instead of healing the ability's owner.
    // Miltank Milk Drink (customhb): "heal 10 damage from each of your Pokémon" heals every one.
    // customhb Garganacl Salt Cure: "heal 50 damage from one of your {F} Pokémon" names the type the pick is limited to.
    const typedTarget = /from (?:1|one) of your (\{[a-z]\}) pok[eé]mon/.exec(lower);
    const target = typedTarget
      ? `1 of your ${typedTarget[1]} Pokémon`
      : /from (?:1|one) of your pok[eé]mon/.test(lower)
        ? '1 of your Pokémon'
        : /heal \d+ damage from each of your pok[eé]mon/.test(lower)
          ? 'each of your Pokémon'
          : null;
    steps.push({
      type: 'healAbility',
      amount: amount ? Number(amount) : null,
      all,
      cure,
      target,
      guidance: all
        ? 'Once during your turn: heal all damage from the target Pokémon.'
        : amount
          ? `Once during your turn: heal ${amount} damage${cure ? ' and cure Special Conditions' : ''}.`
          : 'Once during your turn: remove damage counters as described.',
    });
  }

  // ── 5. Attach energy (FIXED: verb only, not "attached" describing state) ──
  // "Your opponent can't attach any Energy cards …" (Empoleon Emperor Aura) is a lock, not an attach.
  // Magcargo-GX Crushing Charge (design 048): "Discard the top card of your deck. If it's a
  // basic Energy card, attach it to 1 of your Pokémon." is ONE mill-then-maybe-attach step; the
  // generic attach branch below would drop the mill (and a source-less attach does not execute).
  // Excadrill Excavation (customhb-1194): "look at the bottom card of your deck. If it's a {F}
  // Energy, attach it to one of your Pokémon. Otherwise, discard that card." Without the last
  // sentence the card stays on the bottom; the "put that card in your hand" print is a template.
  const bottomAttach = DECK_BOTTOM_ATTACH.exec(lower);
  if (bottomAttach) {
    steps.push({
      type: 'atkDeckBottomAttachIfEnergy',
      ...(bottomAttach[1] ? { basic: true } : {}),
      ...(bottomAttach[2] ? { energyType: bottomAttach[2].toUpperCase() } : {}),
      ...(bottomAttach[3] ? { discardOtherwise: true } : {}),
      guidance: `Once during your turn: look at the bottom card of your deck; attach it if it's the printed Energy${
        bottomAttach[3] ? ', otherwise discard it' : ''
      }.`,
    });
  } else if (NAMED_MILL_ATTACH.test(lower)) {
    // Kyurem VMAX Glaciated World (customhb-1312): the milled card is attached when it is the named Energy.
    const named = NAMED_MILL_ATTACH.exec(lower);
    steps.push({
      type: 'atkMillAttachIfEnergy',
      energyType: named[1] ? named[1].toUpperCase() : NAMED_TYPE_LETTER[named[2]],
      ...(named[2] ? { basic: true } : {}),
      guidance: 'Once during your turn: discard the top card of your deck and attach it if it is the printed Energy.',
    });
  } else if (
    /discard the top card of your deck/.test(lower) &&
    /if it(?:'s| is) a basic energy card, attach it to 1 of your pok[eé]mon/.test(lower)
  ) {
    steps.push({
      type: 'atkMillAttachIfEnergy',
      guidance:
        "Once during your turn: discard the top card of your deck and attach it if it's a Basic Energy card.",
    });
  } else if (hasVerbAttach(lower) && !/can(?:'|’|no)t attach/.test(lower) && !(
    hasWord(lower, 'move') &&
    lower.includes('energy') &&
    (lower.includes('to 1 of your') || lower.includes('to another') || lower.includes('to your active'))
  )) {
    const fromDiscard = lower.includes('from your discard pile');
    const upTo = lower.match(/(?:attach|put)\s+up to\s+(\d+)/)?.[1] || null;
    // "When you attach an Energy card from your hand to this Pokémon ... you
    // may attach N Energy cards" — a passive trigger off your normal attach,
    // not a separate once-per-turn manual action. The trigger wording alone is
    // a real Ability; only the printed α/Ω/Δ/θ marker makes it an Ancient Trait
    // (App. 23 — the wording is not a marker; parseAbility tags the step).
    const mayAttach = lower.match(/may attach\s+(\d+)/)?.[1] || null;
    const basic = lower.includes('basic');
    // Coalossal Tar Engine: "attach a {R} Energy card, a {F} Energy card, or 1 of each from your
    // discard pile": either type is fine, and "1 of each" is at most one per type.
    const discardClause = fromDiscard ? lower.match(/attach ([^.]*?) from your discard pile/)?.[1] : null;
    const discardTypes = discardClause
      ? [...new Set([...discardClause.matchAll(/\{([a-z])\}/g)].map((m) => ENERGY_SYMBOL_TYPES[m[1]]?.toLowerCase()).filter(Boolean))]
      : [];
    const multiType = discardTypes.length > 1;
    const oneOfEach = multiType && /\bor 1 of each\b/.test(discardClause);
    const energyType = multiType ? null : parseEnergyTypeHint(lower);
    const triggeredByAttach = /when(?:ever)?\s+you attach an?\s+energy/.test(lower);
    // Executor filters for the discard-attach path (shared with attachFromDiscard).
    // The target keeps its own type/stage ("…to your Basic {F} Pokémon in any way you like",
    // Koraidon ex Dino Cry): separate from the Energy's type filter above.
    const target =
      lower.match(/from your discard pile to (?:1|one) of (your [^.]*?pok[eé]mon)/)?.[1] ||
      lower.match(/from your discard pile to (your [^.]*?pok[eé]mon) in any way you like/)?.[1] ||
      null;
    const handAttach = fromDiscard || triggeredByAttach ? null : parseHandAttach(lower);
    // customhb Larvesta Carry The Flame: "… from your discard pile to this Pokémon".
    const selfOnly = fromDiscard && /from your discard pile to this pok[eé]mon/.test(lower);
    steps.push({
      type: 'attachAbility',
      fromDiscard,
      ...(selfOnly ? { selfOnly: true } : {}),
      ...(handAttach ? { fromHand: true, ...handAttach } : {}),
      energy: energySearchWhat({ basic, energyType }),
      target,
      upTo: upTo ? Number(upTo) : mayAttach ? Number(mayAttach) : oneOfEach ? discardTypes.length : null,
      // "attach up to N … from your discard pile": N picks in all (the executor defaults to 1).
      ...(fromDiscard && upTo ? { count: Number(upTo) } : {}),
      ...(multiType ? { energyTypes: discardTypes } : {}),
      ...(oneOfEach ? { count: discardTypes.length, distinctEnergyTypes: true } : {}),
      basic,
      energyType,
      triggeredByAttach,
      guidance: fromDiscard
        ? 'Once during your turn: attach Energy from your discard pile.'
        : triggeredByAttach
          ? `Whenever you attach an Energy card from your hand to this Pokémon: you may attach ${mayAttach || 'more'} additional Energy card${mayAttach && mayAttach !== '1' ? 's' : ''} (triggers automatically on your normal attach — not a separate manual action).`
          : upTo
            ? `Once during your turn: attach up to ${upTo} Energy cards.`
            : 'Once during your turn: attach Energy as described.',
    });
    if (attachThenSwitch && handAttach) {
      steps.push({
        type: 'switchAbility',
        target: 'self',
        selfSwap: false,
        pokemonType: null,
        exceptName: null,
        poisonNewActive: false,
        switchInAttached: true,
        guidance: 'If you attached: switch that Pokémon to the Active Spot.',
      });
    }
  }

  // Bench → Active promotion trigger (Lustrous Assist, Tachyon Bits, …)
  const hasPromotionTrigger =
    lower.includes('moves from your bench to the active spot') ||
    lower.includes('move from your bench to the active spot') ||
    lower.includes('moves from your bench to become your active pokémon') ||
    lower.includes('move from your bench to become your active pokémon');

  // ── 6. Move energy between Pokémon ──────────────────────────────────────
  // Omastar Primordial Sacrifice: the Benched Pokémon is discarded, and its Energy moves on.
  const discardBenchMovesEnergy = DISCARD_BENCH_MOVE_ENERGY.test(lower);
  if (discardBenchMovesEnergy) {
    steps.push({
      type: 'discardBenchMoveEnergyAbility',
      guidance: 'Once during your turn: discard 1 of your Benched Pokémon and move all Energy attached to it to this Pokémon.',
    });
  }
  if (
    !discardBenchMovesEnergy &&
    !hasPromotionTrigger &&
    !lower.includes('knocked out') &&
    !OPPONENT_ENERGY_TO_SELF.test(lower) &&
    hasWord(lower, 'move') &&
    lower.includes('energy') &&
    // Energy must be what moves: Adrena-Brain's "has any {D} Energy attached, … move
    // up to 3 damage counters" is a condition, not an Energy move.
    /\bmove\b[^.]*\benergy\b/.test(lower) &&
    (lower.includes('to 1 of your') ||
      lower.includes('to another') ||
      lower.includes('to a different') ||
      lower.includes('to your active') ||
      lower.includes('to this pokémon') ||
      lower.includes('to this pokemon') ||
      lower.includes('to your benched'))
  ) {
    const shape = parseMoveEnergyShape(lower);
    const upTo = shape.upTo;
    const unlimited = lower.includes('as often as you like');
    const energyType = parseEnergyTypeHint(lower);
    const basic = lower.includes('basic');
    steps.push({
      type: 'moveEnergyAbility',
      ...shape,
      unlimited,
      energyType,
      basic,
      // The coin and the opponent's side are the effect templates' to run (effects/ability.mjs resolveAbilitySteps).
      ...(COIN_ENERGY_SWAP.test(lower) ? { templateOwned: true } : {}),
      guidance: unlimited
        ? 'During your turn (as often as you like): move Energy between your Pokémon as described.'
        : upTo
          ? `Once during your turn: move up to ${upTo} Energy from this Pokémon to another of your Pokémon.`
          : 'Once during your turn: move Energy from this Pokémon to another of your Pokémon.',
    });
  }

  // ── 6b. Discard an Energy from the opponent's Active ────────────────────
  // Crawdaunt Unruly Claw, Lycanroc-GX Twilight Eyes (played to evolve). "From your hand" there
  // names the evolution card, not a hand cost.
  if (OPPONENT_ACTIVE_ENERGY_DISCARD.test(lower)) {
    steps.push({
      type: 'discardEnergyFromOpponent',
      energy: 'any Energy',
      count: 1,
      scope: 'Active',
      guidance: "Discard an Energy attached to your opponent's Active Pokémon.",
    });
  }

  if (OPPONENT_ANY_ENERGY_DISCARD.test(lower)) {
    steps.push({
      type: 'discardEnergyFromOpponent',
      energy: 'any Energy',
      count: 1,
      scope: '1 Pokémon',
      guidance: "Discard an Energy attached to 1 of your opponent's Pokémon.",
    });
  }

  // ── 7. Discard cost (Energy from hand to use ability) ───────────────────
  if (
    lower.includes('discard') &&
    lower.includes('from your hand') &&
    lower.includes('energy') &&
    // Haxorus Grind Up: the discarded card is the Stadium in play, not a hand cost.
    !/discard (?:any|a) stadium card in play/.test(lower) &&
    !/(?:to attach|whenever you attach)[^.]*energy card from your hand[^.]*discard an energy card attached/.test(lower) &&
    !OPPONENT_ACTIVE_ENERGY_DISCARD.test(lower) &&
    !OPPONENT_ANY_ENERGY_DISCARD.test(lower)
  ) {
    const countMatch = lower.match(/discard\s+(?:up to\s+)?(\d+)\s+/);
    const count = countMatch ? Number(countMatch[1]) : 1;
    const basic = lower.includes('basic');
    const energyType = parseEnergyTypeHint(lower);
    // This family is a catch-all for "discard … from your hand" costs that
    // mention Energy somewhere in the card, so the discarded card is not
    // always Energy (e.g. "discard a card … draw 3 cards"). Scope the
    // Energy-only filter to the discard clause itself, and expose the same
    // engine fields (`energyOnly`/`basicOnly`/`energyTypes`) the server
    // executor's discard-cost step already reads (I: Mega Greninja ex let any
    // hand card be discarded). Without these the filter matches every card.
    const discardClauses = lower.match(/[^.]*\bdiscard\b[^.]*/g) || [];
    const energyInDiscard = discardClauses.some((clause) => clause.includes('energy'));
    const typeLabel = energyType
      ? `${basic ? 'Basic ' : ''}${energyType.charAt(0).toUpperCase()}${energyType.slice(1)} `
      : basic ? 'Basic ' : '';
    steps.push({
      type: 'discardCostAbility',
      count,
      basic,
      energyType,
      energyOnly: energyInDiscard,
      ...(energyInDiscard ? { basicOnly: basic } : {}),
      ...(energyInDiscard && energyType ? { energyTypes: discardCostEnergyTypes(discardClauses, energyType) } : {}),
      guidance: `Once during your turn: discard ${count > 1 ? `${count} ` : ''}${typeLabel}Energy from your hand (cost).`,
    });
  }

  // Self-KO cost ("If you use this Ability, this Pokémon is Knocked Out") — not a KO trigger.
  const selfKoOnUse =
    /if you use this ability.*knocked out/i.test(lower) ||
    (/this pokémon is knocked out/i.test(lower) && lower.includes('if you'));

  const betweenOwnDamage =
    !hasPromotionTrigger &&
    !lower.includes('checkup') &&
    hasWord(lower, 'move') &&
    lower.includes('damage counter') &&
    lower.includes('from') &&
    (lower.includes('to another') ||
      lower.includes('onto another') ||
      lower.includes('to this pokémon') ||
      lower.includes('to this pokemon') ||
      /to 1 of your (?!opponent)/.test(lower));

  // ── 8. Move / place / put damage counters (before KO-recursion false positives) ──
  // "When you play this Pokémon from your hand to evolve …" is this Pokémon's own evolution
  // (Team Rocket's Crobat ex Biting Spree), not the opponent-evolves trigger (section 32).
  const opponentEvolveTrigger =
    lower.includes('opponent') &&
    lower.includes('evolve') &&
    !/when you play this pok[eé]mon from your hand to evolve/.test(lower);
  if (
    !coinHealOrCounters &&
    !hasPromotionTrigger &&
    !/in this way, place \d+ damage counters? on that pok/.test(lower) &&
    !lower.includes('checkup') &&
    !opponentEvolveTrigger &&
    (hasWord(lower, 'move') || lower.includes('place') || hasWord(lower, 'put')) &&
    lower.includes('damage counter') &&
    (betweenOwnDamage ||
      hasDamageCounterPlacement(lower) ||
      lower.includes('on this pokémon') ||
      lower.includes('on this pokemon') ||
      lower.includes('on 1 of your opponent') ||
      (hasWord(lower, 'move') &&
        lower.includes('from') &&
        (lower.includes('to this pokémon') ||
          lower.includes('to this pokemon') ||
          lower.includes('to 1 of your opponent') ||
          lower.includes('to your opponent'))))
  ) {
    const upToMatch = lower.match(/(?:move|place|put)\s+up to\s+(\d+)\s+damage/);
    const exactMatch = lower.match(/(?:move|place|put)\s+(\d+)\s+damage/);
    const count = upToMatch ? Number(upToMatch[1]) : exactMatch ? Number(exactMatch[1]) : null;
    const onSelf =
      lower.includes('on this pokémon') || lower.includes('on this pokemon');
    const onOpponent = lower.includes('opponent');
    const betweenOwn = betweenOwnDamage;
    const verb = hasWord(lower, 'move') && !lower.includes('place') && !hasWord(lower, 'put')
      ? 'move'
      : hasWord(lower, 'put')
        ? 'put'
        : 'place';

    if (betweenOwn) {
      const unlimited = lower.includes('as often as you like');
      const toSelf =
        lower.includes('to this pokémon') || lower.includes('to this pokemon');
      steps.push({
        type: 'moveDamageBetweenAbility',
        count: count || 1,
        unlimited,
        toSelf,
        guidance: unlimited
          ? 'As often as you like during your turn: move 1 damage counter from 1 of your Pokémon to another.'
          : 'Once during your turn: move damage counters between your Pokémon as described.',
      });
    } else if (onSelf) {
      steps.push({
        type: 'selfDamageAbility',
        count,
        selfKnockOut: selfKoOnUse,
        guidance: count
          ? `Once during your turn: put ${count} damage counter${count !== 1 ? 's' : ''} on this Pokémon.`
          : 'Once during your turn: put damage counters on this Pokémon as described.',
      });
    } else {
      // Adrena-Brain: "if this Pokémon has any {D} Energy attached, you may move …
      // from 1 of your Pokémon to 1 of your opponent's Pokémon".
      const fromOwn =
        verb === 'move' &&
        /from (?:1|one) of your (?!opponent)[^.]*?to (?:1|one) of your opponent|from your pok[eé]mon to your opponent's active pok[eé]mon/.test(lower);
      // Hatterene VMAX Witch's Domain (customhb-985): the counters go to the opponent's Active Pokémon only.
      const toActiveOnly = fromOwn && /to your opponent's active pok[eé]mon/.test(lower);
      // Untyped "has any Energy attached" (customhb Chandelure Spirit Link) reads as 'any'.
      const requiresAttachedEnergy =
        lower.match(/if this pok[eé]mon has any \{([a-z])\} energy attached/)?.[1] ||
        (/if this pok[eé]mon has any energy attached/.test(lower) ? 'any' : null);
      // "choose 2 of your opponent's Pokémon and put 2 damage counters on each of them"
      const targetCount = Number(
        lower.match(/choose (\d+) of your opponent's pok[eé]mon and (?:put|place) \d+ damage counters? on each/)?.[1] || 0
      );
      steps.push({
        type: 'moveDamageAbility',
        count,
        upTo: upToMatch ? count : null,
        onOpponent,
        ...(targetCount > 1 ? { targetCount } : {}),
        ...(fromOwn ? { fromOwn } : {}),
        ...(toActiveOnly ? { toActiveOnly } : {}),
        // Shadow Pain / Cursed Shadow / Six Feet Under: "… in any way you like", one counter per pick.
        ...(!fromOwn && /in any way you like/.test(lower) ? { distribute: true } : {}),
        // Gengar [UNM] Shadow Pain: "… on your opponent's Pokémon-GX and Pokémon-EX …".
        ...(/opponent's pok[eé]mon-gx and pok[eé]mon-ex/.test(lower) ? { gxExOnly: true } : {}),
        ...(requiresAttachedEnergy ? { requiresAttachedEnergy } : {}),
        selfKnockOut: selfKoOnUse,
        guidance: count
          ? `Once during your turn: ${verb} ${upToMatch ? 'up to ' : ''}${count} damage counter${count !== 1 ? 's' : ''} ${onOpponent ? 'on your opponent\'s Pokémon' : 'as described'}.`
          : 'Once during your turn: move/place damage counters as described.',
      });
    }
  }

  // ── 8b. Turn-scoped attack damage bonus (Torrential Heart, …) ─────────────
  if (
    (lower.includes('once during your turn') || lower.includes('you may use this ability')) &&
    lower.includes('during this turn') &&
    lower.includes('more damage')
  ) {
    const amount =
      lower.match(/(\d+)\s+more\s+damage/)?.[1] ||
      lower.match(/do\s+(\d+)\s+more/)?.[1] ||
      null;
    // "your [Basic] [{R}] Pokémon's attacks" / "attacks used by your … Pokémon" boost the team;
    // only "attacks used by this Pokémon" is scoped to the holder.
    const team =
      lower.match(/your (basic )?(?:\{([a-z])\} )?pok[eé]mon['’]s attacks/) ||
      lower.match(/attacks used by your (basic )?(?:\{([a-z])\} )?pok[eé]mon/);
    steps.push({
      type: 'turnDamageBonusAbility',
      amount: amount ? Number(amount) : null,
      ...(team ? { team: true, attackerBasic: !!team[1], attackerTypeLetter: team[2] || null } : {}),
      guidance: amount
        ? `During this turn, this Pokémon's attacks do ${amount} more damage to your opponent's Active Pokémon.`
        : 'During this turn, this Pokémon\'s attacks do more damage (as described).',
    });
  }

  // ── 8c. Evolve-played turn boost: "… your Active Pokémon's attacks do N more damage for the rest
  // of your turn." Team scope: only the Active attacks, so every attack this turn is covered.
  const restOfTurnBoost = lower.match(/your active pok[eé]mon['’]s attacks do (\d+) more damage for the rest of your turn/);
  if (restOfTurnBoost) {
    steps.push({
      type: 'turnDamageBonusAbility',
      amount: Number(restOfTurnBoost[1]),
      team: true,
      guidance: `For the rest of this turn, your Active Pokémon's attacks do ${restOfTurnBoost[1]} more damage.`,
    });
  }

  // ── 9. Opponent disruption (discard / shuffle / return to opp hand) ─────
  if (
    lower.includes('opponent') &&
    !isSelfHandDiscardCost(lower) &&
    !/if you do, discard this pok[eé]mon and all attached cards/.test(lower) &&
    (lower.includes('discard') || lower.includes('shuffle') || lower.includes('reveal') ||
     (lower.includes('put') && (lower.includes('into their hand') || lower.includes("into your opponent's hand"))))
  ) {
    const n = lower.match(/discard\s+(?:up to\s+)?(\d+)\s+cards?/)?.[1] || null;
    const returnToHand = lower.includes('into their hand');
    const revealHand = lower.includes('reveal');
    steps.push({
      type: 'opponentDisruptAbility',
      count: n ? Number(n) : null,
      returnToHand,
      revealHand,
      guidance: revealHand
        ? 'Once during your turn: have your opponent reveal their hand (as described).'
        : returnToHand
          ? 'Once during your turn: return a card/Energy from your opponent\'s Pokémon to their hand (as described).'
          : n
            ? `Once during your turn: discard up to ${n} cards from your opponent (as described).`
            : 'Once during your turn: disrupt your opponent as described (discard/shuffle).',
    });
  }

  // ── 10. Recursion (KO-trigger: search/return from discard) ───────────────
  const koTrigger =
    (lower.includes('when this pokémon is knocked out') ||
      lower.includes('when it is knocked out') ||
      (lower.includes('when') && lower.includes('knocked out') && !lower.includes('if you use'))) &&
    !selfKoOnUse;
  if (
    koTrigger &&
    (lower.includes('search') || lower.includes('put') || lower.includes('return') || lower.includes('add'))
  ) {
    steps.push({
      type: 'recursionAbility',
      guidance: 'When this Pokémon is Knocked Out: search/return a card as described (recursion).',
    });
  }

  // Discard pile → top of deck (Munchlax Snack Search, Florges Wondrous Gift).
  if (
    lower.includes('discard pile') &&
    /top of your deck/.test(lower) &&
    (hasWord(lower, 'put') || lower.includes('place'))
  ) {
    steps.push({
      type: 'recursionAbility',
      coinFlip: lower.includes('flip a coin'),
      itemOnly: lower.includes('item card'),
      guidance: 'Once during your turn: put a card from your discard pile on top of your deck (as described).',
    });
  }

  // ── 11. Evolve (put an evolution card onto this Pokémon) ────────────────
  // Excludes the "when you play this Pokémon from your hand to evolve 1 of your
  // Pokémon" trigger wording: there "evolve" is the trigger condition, not an
  // activated ability that evolves this Pokémon (Primarina Enriching Melody).
  // Also excludes the opponent-facing evolve-lock wording ("your opponent can't
  // play any Pokémon from their hand to evolve their Pokémon", Primal Law):
  // without it a passive lock parsed as an activated evolve ability too.
  // Ditto Prism Star Almighty Evolution (sm8-154): "put any Stage 1 card from your hand onto this
  // Pokémon to evolve it" — any Stage 1, whatever it evolves from.
  const anyStageFromHand = /put any (stage 1|stage 2) card from your hand onto this pok[eé]mon to evolve it/.exec(lower);
  if (anyStageFromHand) {
    steps.push({
      type: 'evolveSelfFromHand',
      stage: anyStageFromHand[1] === 'stage 1' ? 'Stage 1' : 'Stage 2',
      anyName: true,
      guidance: `Once during your turn: put any ${anyStageFromHand[1]} card from your hand onto this Pokémon.`,
    });
  } else if (
    !evolvesSelf &&
    lower.includes('evolve') &&
    (lower.includes('this pokémon') || lower.includes('onto this pokémon')) &&
    !/from (?:your|his or her|their) hand to evolve/.test(lower) &&
    // Zygarde Multicell: "This Pokémon and all cards that evolve from it can have 2 Pokémon Tools …"
    !/cards? that evolve from (?:it|this pokémon)/.test(lower)
  ) {
    steps.push({
      type: 'evolveAbility',
      guidance: 'Once during your turn: evolve this Pokémon using a card from your hand (as described).',
    });
  }

  // ── 12. Look at top of deck ─────────────────────────────────────────────
  if (lower.includes('look at the top') || /look at \d+ cards? from the top/.test(lower)) {
    const n =
      lower.match(/top\s+(\d+)\s+cards?/)?.[1] ||
      lower.match(/(\d+)\s+cards? from the top/)?.[1] ||
      null;
    const opponent = lower.includes("opponent's deck");
    steps.push({
      type: 'lookAtTopAbility',
      count: n ? Number(n) : null,
      opponent,
      guidance: n
        ? `Once during your turn: look at the top ${n} cards of ${opponent ? "your opponent's" : 'your'} deck (as described).`
        : 'Once during your turn: look at the top of your deck (as described).',
    });
  }

  // ── 13. When-played (one-shot on play) ──────────────────────────────────
  // Mist Concealment: the evolve play prevents attack effects and damage during the opponent's
  // next turn (the window the executor's marker covers).
  if (MIST_CONCEALMENT.test(lower)) {
    steps.push({
      type: 'evolvePreventAbility',
      guidance: 'When you evolve this Pokémon from your hand: prevent attack effects and damage to it during your opponent\'s next turn.',
    });
  }

  if (lower.includes('when you play')) {
    // "from your hand to evolve 1 of your Pokémon" is the evolve trigger (Primarina
    // Enriching Melody), gated by the turn that Pokémon evolved — not the played-to-
    // Bench window. Flagged so the orchestrators pick the right gate.
    const evolve = /when you play (?:this pok[eé]mon|(?!an? )[a-z0-9é' -]+?) from your hand to evolve(?! this pok[eé]mon)/.test(lower);
    const toBench = /when you play this pok[eé]mon from your hand (?:on)?to your bench/.test(lower);
    steps.push({
      type: 'whenPlayedAbility',
      evolve,
      toBench,
      guidance: 'When you play this Pokémon: resolve the one-shot effect as described.',
    });
  }

  // ── 14. End-of-turn trigger ─────────────────────────────────────────────
  if (lower.includes('end of your turn') || lower.includes('at the end of your turn')) {
    steps.push({
      type: 'endOfTurnAbility',
      guidance: 'At the end of your turn: resolve the effect as described.',
    });
  }

  // ── 14. Status conditions (Confuse / Burn / Poison / Asleep) ────────────
  // "This power can't be used if … is Asleep, Confused, or Paralyzed" is a use
  // restriction (abilityConditionUseBlocked), not a condition the power inflicts.
  const statusText = stripPowerConditionClause(lower);
  const namesStatus =
    statusText.includes('confused') ||
    statusText.includes('burned') ||
    statusText.includes('poisoned') ||
    statusText.includes('asleep') ||
    statusText.includes('paralyzed');
  const conditionalPoisonOnSwitch =
    isBenchActiveSwitchText(statusText) &&
    statusText.includes('if you do') &&
    statusText.includes('poisoned');
  const coinFlipStatus = statusText.includes('flip a coin') && namesStatus;
  if (
    !conditionalPoisonOnSwitch &&
    !statusImmunityCondition(statusText) &&
    (coinFlipStatus ||
      namesStatus ||
      (statusText.includes('special condition') && namesStatus && !statusText.includes('recover')))
  ) {
    // "The Defending Pokémon" / "1 of the Defending Pokémon" (Houndoom, Blaziken Fire Breath) is the opponent's Active.
    // Nihilego GX Empty Light: "… leave both Active Pokémon Confused and Poisoned" lands on both sides.
    const bothActive = /\bboth active pok[eé]mon\b/.test(statusText);
    const target = bothActive
      ? 'bothActiveAll'
      : statusText.includes('opponent') || /defending pok[eé]mon/.test(statusText)
        ? 'opponent'
        : 'attacker';
    let status = null;
    if (statusText.includes('asleep')) status = 'asleep';
    else if (statusText.includes('burned')) status = 'burned';
    else if (statusText.includes('poisoned')) status = 'poisoned';
    else if (statusText.includes('confused')) status = 'confused';
    else if (statusText.includes('paralyzed')) status = 'paralyzed';
    // Hisuian Typhlosion Supernatural Orb (customhb-1204): "… Active Pokémon Burned and Confused" lands both.
    const both = /\b(asleep|burned|confused|paralyzed|poisoned) and (asleep|burned|confused|paralyzed|poisoned)\b/.exec(statusText);
    steps.push({
      type: 'statusAbility',
      target,
      status,
      ...(both ? { statuses: [both[1], both[2]] } : {}),
      coinFlip: coinFlipStatus,
      guidance: coinFlipStatus
        ? 'Once during your turn: flip a coin — if heads, apply the Special Condition as described.'
        : `Apply a Special Condition to ${target === 'bothActiveAll' ? 'both Active Pokémon' : target === 'opponent' ? 'the opponent\'s Active Pokémon' : 'the attacking Pokémon'} as described.`,
    });
  }

  // ── 15. KO-prevention (coin flip or full-HP survive) ─────────────────────
  if (
    (lower.includes('knocked out') &&
      (lower.includes('prevent') ||
        lower.includes("can't") ||
        lower.includes('coin') ||
        lower.includes('flip'))) ||
    (lower.includes('full hp') &&
      lower.includes('would be knocked out') &&
      lower.includes('not knocked out'))
  ) {
    const fullHp = lower.includes('full hp');
    steps.push({
      type: 'koPreventionAbility',
      fullHp,
      guidance: fullHp
        ? 'When this Pokémon has full HP and would be Knocked Out by an attack: it is not Knocked Out and its remaining HP becomes 10 (as described).'
        : 'When this Pokémon would be Knocked Out: flip a coin — if heads, it is not Knocked Out (as described).',
    });
  }

  // ── 17. Retreat cost modifier ───────────────────────────────────────────
  if (
    lower.includes('retreat cost') ||
    /(?:less|more|no energy cost|free) to retreat/.test(lower) ||
    (/\bpay\b/.test(lower) && lower.includes('to retreat'))
  ) {
    const increased =
      lower.includes('more') || lower.includes('increase') || lower.includes('additional');
    steps.push({
      type: 'retreatCostAbility',
      increased,
      guidance: increased
        ? 'Passive: increases the Retreat Cost of the target as described.'
        : 'Passive: modifies Retreat Cost as described.',
    });
  }

  // ── 18. Cost discount (ignore energy in cost) ───────────────────────────
  if (
    (lower.includes('cost') || lower.includes('energy')) &&
    (lower.includes('less') || lower.includes('ignore') || lower.includes('reduce') || lower.includes('more')) &&
    lower.includes('attack')
  ) {
    steps.push({
      type: 'costDiscountAbility',
      guidance: 'Passive: reduce the cost of attacks as described (ignore energy symbols).',
    });
  }

  // ── 18. HP bonus ────────────────────────────────────────────────────────
  if (
    lower.includes('hp') &&
    (lower.includes('more') ||
      lower.includes('increase') ||
      lower.includes('treated as') ||
      lower.includes('gets +') ||
      /maximum hp|max hp/.test(lower) ||
      /-\d+\s+hp/.test(lower) ||
      /\+\d+\s+hp/.test(lower))
  ) {
    const bonus =
      lower.match(/(\d+)\s+more\s+hp/)?.[1] ||
      lower.match(/(\d+)\s+hp\s+more/)?.[1] ||
      lower.match(/gets\s+\+(\d+)\s+hp/)?.[1] ||
      lower.match(/\+(\d+)\s+hp/)?.[1] ||
      null;
    steps.push({
      type: 'hpBonusAbility',
      bonus: bonus ? Number(bonus) : null,
      guidance: bonus
        ? `Passive: this Pokémon gets +${bonus} HP (as described).`
        : 'Passive: modifies this Pokémon\'s HP as described.',
    });
  }

  // ── 20. Weakness / Resistance change ────────────────────────────────────
  if (
    (lower.includes('weakness') || lower.includes('resistance')) &&
    !ignoresDefenderEffects(lower)
  ) {
    steps.push({
      type: 'weaknessAbility',
      guidance: 'Passive: modifies this Pokémon\'s Weakness/Resistance as described.',
    });
  }

  // ── 21. Damage reduction ────────────────────────────────────────────────
  if (
    lower.includes('less damage') ||
    lower.includes('reduce damage') ||
    lower.includes('damage dealt to') ||
    /damage (?:done|dealt) to [^.]*is reduced/.test(lower)
  ) {
    const amount = lower.match(/(\d+)\s+less\s+damage/)?.[1] || lower.match(/reduce.*?(\d+)/)?.[1] || lower.match(/reduced by\s+(\d+)/)?.[1] || null;
    steps.push({
      type: 'damageReductionAbility',
      amount: amount ? Number(amount) : null,
      guidance: amount
        ? `Passive: this Pokémon takes ${amount} less damage from attacks.`
        : 'Passive: this Pokémon takes less damage from attacks (as described).',
    });
  }

  // ── 22. Damage bonus ────────────────────────────────────────────────────
  // "66 or more damage counters" (Unown DAMAGE) is a count, not a damage bonus.
  if (/more damage(?! counters?)/.test(lower) && (lower.includes('attack') || lower.includes('this pokémon'))) {
    const amount = lower.match(/(\d+)\s+more\s+damage/)?.[1] || null;
    steps.push({
      type: 'damageBonusAbility',
      amount: amount ? Number(amount) : null,
      guidance: amount
        ? `Passive: attacks from this Pokémon deal ${amount} more damage (as described).`
        : 'Passive: attacks deal more damage (as described).',
    });
  }

  // ── 23. Damage prevention ───────────────────────────────────────────────
  // Mist Concealment prevents only during the opponent's next turn: its evolvePreventAbility step owns that.
  if (
    !MIST_CONCEALMENT.test(lower) &&
    ((lower.includes('prevent') && lower.includes('damage')) ||
      lower.includes("can't be damaged") ||
      lower.includes('immune to damage'))
  ) {
    steps.push({
      type: 'damagePreventAbility',
      guidance: 'Passive: prevent damage dealt to this Pokémon as described.',
    });
  }

  // ── 24. Setup / face-down placement ─────────────────────────────────────
  if (lower.includes('face-down') || lower.includes('face down')) {
    steps.push({
      type: 'setupAbility',
      guidance: 'When you play this Pokémon: place it face-down in the Active Spot (as described).',
    });
  }

  // Bench protection (Aurora Veil: Benched Pokémon take no damage from attacks).
  if (/benched pok[eé]mon (?:take no damage|(?:do not|don't|does not|doesn't) take damage)/.test(lower)) {
    steps.push({
      type: 'damagePreventAbility',
      bench: true,
      guidance: "Passive: your Benched Pokémon take no damage from (and aren't affected by) attacks (as described).",
    });
  }

  // ── 25. Tool cap / extra Tool slot ──────────────────────────────────────
  if (lower.includes('tool') && (lower.includes('attach') || lower.includes('slot') || lower.includes('more'))) {
    steps.push({
      type: 'toolCapAbility',
      guidance: 'Passive: this Pokémon can have an extra Pokémon Tool attached (as described).',
    });
  }

  // ── 26. Prize modification ──────────────────────────────────────────────
  if (
    lower.includes('prize card') &&
    (lower.includes('less') ||
      lower.includes('fewer') ||
      lower.includes('more') ||
      lower.includes('extra') ||
      /doesn'?t take any prize|does not take any prize/.test(lower))
  ) {
    steps.push({
      type: 'prizeModifyAbility',
      guidance: 'Passive: modifies the number of Prize cards taken when this Pokémon is Knocked Out (as described).',
    });
  }

  // ── 27. Effect prevention / negation ────────────────────────────────────
  // "This power can't be used if …" restricts use (statusText drops it); it prevents nothing.
  if (
    !isAbilityUsageLimitText(lower) &&
    !MIST_CONCEALMENT.test(lower) &&
    (((lower.includes('prevent') ||
      statusText.includes("can't") ||
      lower.includes('have no effect') ||
      lower.includes('has no effect') ||
      lower.includes('have no abilities') ||
      lower.includes('has no abilities') ||
      lower.includes('lose any abilit')) &&
      (lower.includes('effect') ||
        lower.includes('ability') ||
        lower.includes('abilities') ||
        lower.includes('attack') ||
        lower.includes('poké-power') ||
        lower.includes('poké-powers') ||
        lower.includes('poké-body') ||
        lower.includes('poké-bodies') ||
        lower.includes('poke-power') ||
        lower.includes('poke-powers') ||
        lower.includes('poke-body') ||
        lower.includes('poke-bodies'))) ||
    (lower.includes('active spot') && lower.includes('no abilit')))
  ) {
    // "Whenever your opponent plays a Trainer card ..., prevent all effects of
    // that card done to this Pokémon" — scope the guidance to Trainer-card
    // effects specifically instead of the generic catch-all. As above, the
    // trigger wording is a real Ability; only the printed α/Ω/Δ/θ marker makes
    // it an Ancient Trait (App. 23; parseAbility tags the step).
    const trainerTriggered = /(?:whenever|when)\s+your opponent plays a trainer card/.test(lower);
    const toolStadiumExcluded =
      trainerTriggered && lower.includes('excluding') &&
      (lower.includes('pokémon tool') || lower.includes('pokemon tool') || lower.includes('stadium'));
    steps.push({
      type: 'effectPreventAbility',
      trainerTriggered,
      guidance: trainerTriggered
        ? `Whenever your opponent plays a Trainer card${toolStadiumExcluded ? ' (excluding Pokémon Tools/Stadium)' : ''}: prevent all effects of that card done to this Pokémon.`
        : 'Passive: prevent or negate effects/abilities as described.',
    });
  }

  // ── 27. Energy ×N / double energy ───────────────────────────────────────
  if (
    lower.includes('energy') &&
    (lower.includes('×') ||
      lower.includes('x2') ||
      lower.includes('counts as') ||
      lower.includes('treated as') ||
      /instead of (?:its|their) usual type/.test(lower) ||
      (/\bprovide[sd]?\b/.test(lower) &&
        (/\{[a-z]\}\{[a-z]\}/.test(lower) || lower.includes('basic'))))
  ) {
    steps.push({
      type: 'energyMultiplierAbility',
      guidance: 'Passive: Energy attached to this Pokémon counts as/provides another type (as described).',
    });
  }

  // ── 29. Thorns / damage-on-attacker ─────────────────────────────────────
  if (
    lower.includes('damage counter') &&
    (lower.includes('put') || lower.includes('place')) &&
    (lower.includes('attacker') || lower.includes('attacking pokémon'))
  ) {
    const n = lower.match(/(\d+)\s+damage/)?.[1] || null;
    steps.push({
      type: 'thornsAbility',
      count: n ? Number(n) : null,
      guidance: n
        ? `Passive: when this Pokémon is damaged by an attack, put ${n} damage counter${n !== '1' ? 's' : ''} on the Attacking Pokémon.`
        : 'Passive: put damage counters on the Attacking Pokémon when this Pokémon is damaged.',
    });
  }

  // ── 29. Discard pile → hand ─────────────────────────────────────────────
  if (
    lower.includes('discard pile') &&
    lower.includes('into your hand') &&
    (lower.includes('put') || lower.includes('return') || lower.includes('add'))
  ) {
    const upTo = lower.match(/up to\s+(\d+)/)?.[1] || null;
    let what = 'card';
    if (lower.includes('energy')) what = 'Energy';
    else if (lower.includes('supporter')) what = 'Supporter';
    else if (lower.includes('trainer')) what = 'Trainer';
    else if (lower.includes('item')) what = 'Item';
    else if (lower.includes('pokémon') || lower.includes('pokemon')) what = 'Pokémon';
    steps.push({
      type: 'recursionFromDiscardAbility',
      upTo: upTo ? Number(upTo) : null,
      what,
      guidance: upTo
        ? `Once during your turn: put up to ${upTo} cards from your discard pile into your hand.`
        : 'Once during your turn: put cards from your discard pile into your hand.',
    });
  }

  // ── 30. Pokémon Checkup damage ──────────────────────────────────────────
  if (lower.includes('checkup') && lower.includes('damage counter')) {
    const n = lower.match(/put\s+(\d+)\s+damage/)?.[1] || null;
    steps.push({
      type: 'checkupAbility',
      count: n ? Number(n) : null,
      guidance: n
        ? `During Pokémon Checkup: put ${n} damage counter${n !== '1' ? 's' : ''} as described.`
        : 'During Pokémon Checkup: put damage counters as described.',
    });
  }

  // ── 31. Attack inheritance from previous Evolutions ─────────────────────
  if (
    (lower.includes('previous evolution') || lower.includes('previous evolutions')) &&
    (lower.includes('attack') || lower.includes('attacks'))
  ) {
    steps.push({
      type: 'attackInheritanceAbility',
      guidance: 'Passive: this Pokémon (or your evolved Pokémon) can use attacks from its previous Evolutions (as described).',
    });
  }

  // ── 32. Opponent evolution trigger ──────────────────────────────────────
  if (opponentEvolveTrigger && lower.includes('damage counter')) {
    const n = lower.match(/put\s+(\d+)\s+damage/)?.[1] || null;
    steps.push({
      type: 'onOpponentEvolveAbility',
      count: n ? Number(n) : null,
      guidance: n
        ? `Whenever your opponent evolves: put ${n} damage counter${n !== '1' ? 's' : ''} on that Pokémon.`
        : 'Whenever your opponent evolves: put damage counters as described.',
    });
  }

  // ── 33. Bench → Active promotion trigger ────────────────────────────────
  if (hasPromotionTrigger) {
    let effect = 'other';
    if (hasWord(lower, 'move') && lower.includes('energy')) effect = 'moveEnergy';
    else if (lower.includes('damage counter')) effect = 'damage';
    const n = lower.match(/put\s+(\d+)\s+damage/)?.[1] || null;
    steps.push({
      type: 'onPromotionAbility',
      effect,
      count: n ? Number(n) : null,
      guidance:
        effect === 'moveEnergy'
          ? 'When this Pokémon moves from your Bench to the Active Spot: move Energy as described.'
          : effect === 'damage'
            ? `When this Pokémon moves from your Bench to the Active Spot: put ${n || ''} damage counter${n && n !== '1' ? 's' : ''} as described.`
            : 'When this Pokémon moves from your Bench to the Active Spot: resolve the effect as described.',
    });
  }

  // ── 34. First-turn attack permission ────────────────────────────────────
  if (
    (lower.includes('first turn') && (lower.includes('attack') || lower.includes('attacks'))) ||
    (lower.includes('go first') && (lower.includes('attack') || lower.includes('attacks')))
  ) {
    steps.push({
      type: 'firstTurnAttackAbility',
      guidance: 'Passive: this Pokémon can use attacks during your first turn (as described).',
    });
  }

  // ── 35. Continuous type change ──────────────────────────────────────────
  if (
    typeChangeText(lower) ||
    /\b(?:is|are)\s+\{[a-z]\}(?:\s*,\s*\{[a-z]\})+(?:\s*,?\s*and\s+\{[a-z]\})?\s*type/.test(lower) ||
    /treat .* as a pok[eé]mon that has δ/.test(lower)
  ) {
    steps.push({
      type: 'typeChangeAbility',
      guidance: 'Passive: this Pokémon\'s type changes while the stated condition holds (as described).',
    });
  }

  // ── 36. Special-Condition immunity ──────────────────────────────────────
  const immuneCondition = statusImmunityCondition(lower);
  if (immuneCondition) {
    steps.push({
      type: 'statusImmunityAbility',
      condition:
        immuneCondition === 'all'
          ? null
          : immuneCondition[0].toUpperCase() + immuneCondition.slice(1),
      guidance: 'Passive: this Pokémon can\'t be affected by Special Conditions (as described).',
    });
  }

  // ── 37. Attack copying (borrow another Pokémon's attacks) ───────────────
  if (canUseAttacksOf(lower)) {
    steps.push({
      type: 'attackCopyAbility',
      guidance: 'Passive: this Pokémon can use the listed Pokémon\'s attacks (Energy still required, as described).',
    });
  }

  // ── 38. Extra attacks per turn ──────────────────────────────────────────
  if (attacksTwice(lower)) {
    steps.push({
      type: 'extraAttackAbility',
      guidance: 'Passive: this Pokémon may attack twice during your turn (as described).',
    });
  }

  // ── 39. Attacks ignore effects on the Defending Pokémon ─────────────────
  if (ignoresDefenderEffects(lower)) {
    steps.push({
      type: 'ignoreDefenderEffectsAbility',
      guidance: 'Passive: damage from this Pokémon\'s attacks isn\'t affected by effects on the Defending Pokémon (as described).',
    });
  }

  // ── 40. Evolve during first turn / turn played (Δ Evolution) ────────────
  if (
    lower.includes('evolve') &&
    (/first turn or the turn you play/.test(lower) ||
      /evolve during the turn you play/.test(lower) ||
      // Spearow 151: "If you go second, this Pokémon can evolve during your first turn."
      /evolve during your first turn/.test(lower))
  ) {
    steps.push({
      type: 'evolvePermissionAbility',
      guidance: 'Passive: you may evolve this Pokémon during your first turn or the turn it was played (Δ Evolution).',
    });
  }

  // ── 41. When-drawn placement (Top Entry) ────────────────────────────────
  if (lower.includes('if you drew this pokémon from your deck')) {
    steps.push({
      type: 'whenDrawnAbility',
      guidance: 'When you draw this Pokémon at the start of your turn: you may put it onto your Bench (as described).',
    });
  }

  // ── 42. Hand ↔ top-of-deck swap (Primate Wisdom) ────────────────────────
  if (
    (lower.includes('switch') &&
      lower.includes('card from your hand') &&
      lower.includes('top card of your deck')) ||
    /shuffles? (?:his or her|their|your) hand into (?:his or her|their|your) deck/.test(lower)
  ) {
    steps.push({
      type: 'handDeckSwapAbility',
      guidance: 'Once during your turn: switch a card from your hand with the top card of your deck (as described).',
    });
  }

  // ── 43. Discard pile → Bench (recursion) ────────────────────────────────
  if (lower.includes('discard pile') && lower.includes('onto your bench')) {
    steps.push({
      type: 'benchFromDiscardAbility',
      guidance: 'Once during your turn: put Pokémon from your discard pile onto your Bench (as described).',
    });
  }

  // ── 44. Draw until hand matches a board count (variable) ────────────────
  if (lower.includes('draw cards until you have as many')) {
    steps.push({
      type: 'drawVariableAbility',
      // Genesect V: "… as many cards in your hand as you have Fusion Strike Pokémon in play."
      countTag: lower.match(/as you have ([a-z' -]+?) pok[eé]mon in play/)?.[1]?.trim() || null,
      guidance: 'Once during your turn: draw until your hand has as many cards as described (see card text).',
    });
  }

  // ── 45. Shuffle this Pokémon into the deck (self-return) ────────────────
  if (
    (/\bshuffle\b[^.]*into your deck/.test(lower) && lower.includes('this pokémon')) ||
    /put this pok[eé]mon on (?:the )?(?:bottom|top) of your deck/.test(lower) ||
    /discard all cards (?:attached to |from )[^.]*and put [^.]* on (?:the )?(?:bottom|top) of your deck/.test(lower) ||
    /shuffle that pok[eé]mon back into your deck/.test(lower)
  ) {
    steps.push({
      type: 'returnSelfToDeckAbility',
      // Only the shuffle wording executes; the top/bottom-of-deck variants stay announce-only.
      shuffleSelf: /\bshuffle\b[^.]*this pokémon[^.]*into your deck/.test(lower),
      requiresDraw: /if you drew/.test(lower),
      guidance: 'Once during your turn: shuffle this Pokémon and its attached cards into your deck (as described).',
    });
  }

  // ── 46. Summon restriction (Zero to Hero) ───────────────────────────────
  if (lower.includes('put this pokémon into play only with the effect')) {
    steps.push({
      type: 'summonRestrictionAbility',
      guidance: 'Passive: this Pokémon can only be put into play by the stated effect (as described).',
    });
  }

  // ── 47. Card-play / evolve locks (continuous) ───────────────────────────
  const canPlayLock = PLAY_LOCK_CLAUSE.test(lower);
  const eachPlayerLock = EACH_PLAYER_LOCK.test(lower);
  const neitherCanPlay = /neither player can play/.test(lower);
  // Walrein ex Chilling Breath: a one-shot lock for the opponent's next turn, set when the
  // Ability is used (the attack step's player-level playLocks).
  const nextTurnTrainerLock =
    /your opponent can'?t play any (item|supporter|stadium|trainer) cards from (?:his or her|their) hand during your opponent's next turn/.exec(
      lower
    );
  if (nextTurnTrainerLock) {
    steps.push({
      type: 'atkOppPlayLock',
      kinds: [nextTurnTrainerLock[1]],
      guidance: `Your opponent can't play ${nextTurnTrainerLock[1]} cards during their next turn.`,
    });
  } else if (canPlayLock || eachPlayerLock || neitherCanPlay) {
    // "to evolve" in the lock itself, not in a "when you play … to evolve" trigger.
    const evolveLock = /can(?:'?t)? play [^.]*to evolve/.test(lower);
    if (evolveLock) {
      steps.push({
        type: 'evolveLockAbility',
        eachPlayer: eachPlayerLock || neitherCanPlay,
        benchOnly: lower.includes('benched'),
        guidance: `Passive: ${eachPlayerLock || neitherCanPlay ? 'each player' : 'your opponent'} can't play Pokémon to evolve${lower.includes('benched') ? ' Benched Pokémon' : ' Pokémon in play'} (as described).`,
      });
    } else {
      const cards = [];
      if (lower.includes('item card')) cards.push('Item');
      if (lower.includes('pokémon tool')) cards.push('Pokémon Tool');
      if (lower.includes('supporter')) cards.push('Supporter');
      if (lower.includes('stadium')) cards.push('Stadium');
      if (lower.includes('special energy')) cards.push('Special Energy');
      if (lower.includes('ace spec')) cards.push('ACE SPEC');
      if (!cards.length && lower.includes('trainer')) cards.push('Trainer');
      if (!cards.length && lower.includes('pokémon')) cards.push('Pokémon');
      steps.push({
        type: 'playLockAbility',
        eachPlayer: eachPlayerLock || neitherCanPlay,
        cards: cards.length ? cards : ['card'],
        guidance: `Passive: ${eachPlayerLock || neitherCanPlay ? 'each player' : 'your opponent'} can't play ${cards.length ? cards.join('/') : 'the listed cards'} from hand (as described).`,
      });
    }
  }

  // ── 48. Retreat locks (continuous) ──────────────────────────────────────
  if (/(?:opponent's|defending)[^.]*can'?t retreat/.test(lower)) {
    steps.push({
      type: 'retreatLockAbility',
      conditioned: lower.includes('special condition'),
      guidance: lower.includes('special condition')
        ? "Passive: your opponent's Pokémon affected by Special Conditions can't retreat (as described)."
        : "Passive: the opponent's Active Pokémon can't retreat (as described).",
    });
  }

  // ── 49. Ability suppression / ignore (continuous) ───────────────────────
  if (
    /ignore all pok[eé]-powers and pok[eé]-bodies/.test(lower) ||
    /ignore all pok[eé]mon powers/.test(lower) ||
    (/has a pok[eé]mon power/.test(lower) && /that power stops working/.test(lower))
  ) {
    steps.push({
      type: 'powerSuppressAbility',
      guidance: 'Passive: suppresses or ignores the stated Abilities/Poké-Powers (as described).',
    });
  }

  // ── 50. Damage-counter movement lock (continuous) ───────────────────────
  if (/damage counters?[^.]*can'?t be moved/.test(lower)) {
    steps.push({
      type: 'damageCounterLockAbility',
      guidance: "Passive: damage counters can't be moved between Pokémon (as described).",
    });
  }

  // ── 51. Move Energy onto this Pokémon / opponent's / on KO ──────────────
  if (
    hasWord(lower, 'move') &&
    lower.includes('energy') &&
    !OPPONENT_ENERGY_TO_SELF.test(lower) &&
    !steps.some((s) => s.type === 'moveEnergyAbility' || s.type === 'discardBenchMoveEnergyAbility')
  ) {
    if (/from your opponent's active pok[eé]mon to/.test(lower)) {
      steps.push({
        type: 'moveOpponentEnergyAbility',
        coinFlip: lower.includes('flip a coin'),
        guidance: "Once during your turn: move an Energy from your opponent's Active Pokémon to their Bench (as described).",
      });
    } else if (lower.includes('knocked out') && lower.includes('opponent')) {
      steps.push({
        type: 'energyOnKoAbility',
        basic: lower.includes('basic'),
        upTo:
          lower.match(
            /move\s+up to\s+(\d+)\s+(?:basic\s+)?(?:\{[a-z]\}\s*)?energy/
          )?.[1] || null,
        guidance: lower.includes('benched')
          ? 'When this Pokémon is Knocked Out: move Energy from it to your Benched Pokémon (as described).'
          : 'When 1 of your Pokémon is Knocked Out: move Energy from it to this Pokémon (as described).',
      });
    } else if (
      lower.includes('to this pokémon') ||
      lower.includes('to this pokemon') ||
      /to (?:1 of )?your active/.test(lower) ||
      lower.includes('to your benched')
    ) {
      const shape = parseMoveEnergyShape(lower);
      steps.push({
        type: 'moveEnergyAbility',
        ...shape,
        unlimited: lower.includes('as often as you like'),
        energyType: parseEnergyTypeHint(lower),
        basic: lower.includes('basic'),
        guidance:
          shape.target === 'active'
            ? 'Move Energy from your Benched Pokémon to your Active Pokémon (as described).'
            : shape.target === 'bench'
              ? 'Move Energy from this Pokémon to your Benched Pokémon (as described).'
              : 'Move Energy from your other Pokémon to this Pokémon (as described).',
      });
    }
  }

  // ── 52. Energy type swap with the discard pile (Second Coat) ────────────
  if (/switch .*energy .*with .*energy/.test(lower) && lower.includes('discard pile')) {
    steps.push({
      type: 'energySwapAbility',
      basic: lower.includes('basic'),
      guidance: 'Once during your turn: swap an attached basic Energy with a different basic Energy from your discard pile (as described).',
    });
  }

  // ── 53. Transform / replace this Pokémon (Stance Change, V Transformation, Schooling, Form Variation, Phantom Transformation) ──
  if (
    (/switch this pok[eé]mon with/.test(lower) &&
      (lower.includes('in your hand') || lower.includes('discard pile'))) ||
    (/switch it with/.test(lower) && lower.includes('discard pile')) ||
    /put a basic pok[eé]mon from your hand on top of this pok[eé]mon/.test(lower) ||
    /put the chosen pok[eé]mon in its place/.test(lower) ||
    /search your deck for (?:any|another) [^.,]+? and switch it with/.test(lower)
  ) {
    steps.push({
      type: 'transformAbility',
      fromDiscard: lower.includes('discard pile'),
      ...parseTransformShape(lower),
      guidance:
        'Once during your turn: replace this Pokémon with the named card (attached cards, counters and conditions remain, as described).',
    });
  }

  // ── 54. Recover / transfer Special Conditions ───────────────────────────
  if (
    /recover(?:s|ed)? from all special conditions?/.test(lower) ||
    /remove (?:all |a |1 |that )?special conditions?/.test(lower)
  ) {
    steps.push({
      type: 'recoverStatusAbility',
      guidance: 'Once during your turn: remove/recover from Special Conditions (as described).',
    });
  }
  if (/choose 1 special condition/.test(lower) && /defending pok[eé]mon is now affected/.test(lower)) {
    steps.push({
      type: 'transferStatusAbility',
      guidance: 'Once during your turn: move a Special Condition from your Pokémon to the Defending Pokémon (as described).',
    });
  }

  // Swirlix Festival Lead (customhb).
  if (/if a stadium in play has an effect that can be used only once per turn, you may discard this pok[eé]mon to use that effect 1 additional time/.test(lower)) {
    steps.length = 0;
    steps.push({
      type: 'festivalLeadAbility',
      guidance: "Discard this Pokémon to use the Stadium's once-per-turn effect 1 more time this turn.",
    });
  }

  // ── 55. Win condition (Unown MISSING / HAND) ────────────────────────────
  if (/you win this game/.test(lower)) {
    steps.push({
      type: 'winGameAbility',
      condition: parseWinCondition(lower),
      guidance: 'Once during your turn: if the stated condition holds, you win this game (as described).',
    });
  }

  // ── 56. Lost Zone from the top of the deck (Darkness Send) ──────────────
  if (/lost zone/.test(lower) && /top card/.test(lower) && lower.includes('flip')) {
    steps.push({
      type: 'lostZoneFromDeckAbility',
      guidance: "Once during your turn: flip coins — put the top card(s) of your opponent's deck in the Lost Zone (as described).",
    });
  }

  // ── 57. Peek at the opponent's deck / hand ──────────────────────────────
  if (/look at \d+ cards? from the top of your opponent's deck/.test(lower)) {
    steps.push({
      type: 'deckPeekAbility',
      target: 'opponentDeck',
      count: Number(lower.match(/(\d+)\s+cards? from the top/)?.[1] || 0) || null,
      guidance: "Once during your turn: look at the top cards of your opponent's deck and put them back in the same order (as described).",
    });
  } else if (/look at your opponent's hand and put (?:a|an|1) [^.]+? card from it into your hand/.test(lower)) {
    // Hisuian Zoroark VSTAR Phantom Thief (customhb-1344): the peek and the take are one step.
    const what = lower.match(/look at your opponent's hand and put (?:a|an|1) ([^.]+?) card from it into your hand/)[1];
    steps.push({
      type: 'takeOpponentHandCardAbility',
      what,
      guidance: `Once during your turn: look at your opponent's hand and put a ${what} card from it into your hand (as described).`,
    });
  } else if (lower.includes("look at your opponent's hand")) {
    steps.push({
      type: 'deckPeekAbility',
      target: 'opponentHand',
      guidance: "Once during your turn: look at your opponent's hand (as described).",
    });
  }
  if (/put the top card of your opponent's deck on the bottom/.test(lower)) {
    steps.push({
      type: 'deckPlaceAbility',
      to: 'bottom',
      guidance: "Once during your turn: put the top card of your opponent's deck on the bottom without looking (as described).",
    });
  }
  if (/plays with (?:his or her|their) hand face up/.test(lower)) {
    steps.push({
      type: 'deckPeekAbility',
      target: 'opponentHandRevealed',
      guidance: "Passive: your opponent plays with their hand revealed (as described).",
    });
  }

  // ── 58. Discard any number of cards, then draw that many (Conversion Star) ──
  if (/discard any number of cards from your hand/.test(lower) && lower.includes('draw that many')) {
    steps.push({
      type: 'discardForDrawAbility',
      guidance: 'Once during your turn: discard any number of cards from your hand, then draw that many (as described).',
    });
  }

  // ── 59. Self-attach as a Special Energy (Battery, Buzzap Thunder) ───────
  if (
    /attach this card from your hand to 1 of your/.test(lower) ||
    /knock out this pok[eé]mon and attach it/.test(lower)
  ) {
    steps.push({
      type: 'selfAttachEnergyAbility',
      knockOutSelf: /knock out this pok[eé]mon/.test(lower),
      ...parseSelfAttachEnergyShape(lower),
      guidance: /knock out this pok[eé]mon/.test(lower)
        ? 'Once during your turn: Knock Out this Pokémon and attach it to one of your Pokémon as a Special Energy card (as described).'
        : 'Once during your turn: attach this card from your hand as a Special Energy card (as described).',
    });
  }

  // ── 60. Return this Pokémon to hand / put it on the deck ────────────────
  if (/return [^.]*and all cards attached to it to your hand/.test(lower)) {
    // Unown U [Undo] returns "your Active Pokémon"; Shiftry Evolutionary Fan "1 of your Evolved
    // Pokémon in play (excluding any Shiftry)". Every other printing returns the Ability's own Pokémon.
    const chosenEvolved = /choose 1 of your evolved pok[eé]mon[^.]*\. return that pok[eé]mon and all cards/.test(lower);
    steps.push({
      type: 'returnSelfToHandAbility',
      ...(/return your active pok[eé]mon and all cards/.test(lower) ? { target: 'active' } : {}),
      ...(chosenEvolved ? { target: 'evolved', exceptName: lower.match(/\(excluding any ([^)]+)\)/)?.[1] || null } : {}),
      coinFlip: lower.includes('flip a coin'),
      // "… and all cards attached to it to your hand": nothing is discarded.
      keepAttached: true,
      guidance: 'Once during your turn: return this Pokémon and all attached cards to your hand (as described).',
    });
  }

  // ── 61. Put this Pokémon onto the Bench / swap with the Active ──────────
  if (
    (/put this pok[eé]mon onto your bench/.test(lower) ||
      /play this pok[eé]mon onto your bench/.test(lower) ||
      // Elusive Master: "if this Pokémon is the last card in your hand, you may play it onto your Bench".
      /last card in your hand, you may play it onto your bench/.test(lower) ||
      /play this pok[eé]mon as your new active pok[eé]mon/.test(lower)) &&
    !lower.includes('when you play')
  ) {
    const morePrizes = /more prize cards? remaining than your opponent/.test(lower);
    const opponentStage2 = /opponent has any stage 2/.test(lower);
    const lastCard = /last card in your hand/.test(lower);
    steps.push({
      type: 'selfBenchPlacementAbility',
      swapActive: /move your active pok[eé]mon to your bench/.test(lower),
      condition: morePrizes ? 'morePrizes' : opponentStage2 ? 'opponentStage2' : lastCard ? 'lastCardInHand' : null,
      // "If you do, draw 3 cards" only follows a real placement.
      ...(lastCard ? { cost: true } : {}),
      guidance: /move your active pok[eé]mon to your bench/.test(lower)
        ? 'Once during your turn: move your Active Pokémon to the Bench and put this Pokémon in the Active Spot (as described).'
        : 'Once during your turn: put this Pokémon from your hand onto your Bench (as described).',
    });
  }

  // ── 62. Stadium manipulation (Crush Chance, Resetting Hole, Teleport Room) ──
  if (/discard (?:any|a) stadium card in play/.test(lower)) {
    steps.push({
      type: 'stadiumManipAbility',
      replace: /put a stadium card with a different name from your discard pile into play/.test(lower),
      discardSelf: /discard this pok[eé]mon/.test(lower),
      guidance: /put a stadium card with a different name/.test(lower)
        ? 'Once during your turn: discard the Stadium in play, then put a different Stadium from your discard pile into play (as described).'
        : 'Once during your turn: discard a Stadium card in play (as described).',
    });
  }

  // ── 63. Energy provides a different type / has no effect (Chlorophyll, Spectral Breach) ──
  if (
    /energy cards? that provide only .* provide .* instead/.test(lower) ||
    /all special energy attached .* provide .* and have no other effect/.test(lower)
  ) {
    steps.push({
      type: 'energyTypeChangeAbility',
      guidance: 'Passive: the stated Energy provides a different type (or has no other effect) as described.',
    });
  }

  // ── 64. Attack-cost modification (Insight, Tuning Echo, Star Light, Δ Aura, Glistening Bubbles) ──
  if (
    /attack cost/.test(lower) ||
    /ignore all energy in the cost/.test(lower) ||
    /pays .* less energy to use/.test(lower) ||
    /can use the [^.]* attack for \{/.test(lower)
  ) {
    steps.push({
      type: 'attackCostAbility',
      guidance: 'Passive: modifies the Energy cost of the stated attack(s) (as described).',
    });
  }

  // ── 65. Coin-flip control (Victory Star, Contrary/Unlucky Wind, Pattern Distraction) ──
  if (
    /after you flip any coins for an attack[^.]*begin flipping those coins again/.test(lower) ||
    /whenever your opponent flips a coin[^.]*treat it as tails/.test(lower) ||
    (/flips a coin/.test(lower) && /that attack does nothing/.test(lower))
  ) {
    steps.push({
      type: 'coinFlipControlAbility',
      reroll: /begin flipping those coins again/.test(lower),
      opponentTails: /treat it as tails/.test(lower),
      attackFail: /that attack does nothing/.test(lower),
      guidance: /begin flipping those coins again/.test(lower)
        ? 'Once during your turn: ignore the results of an attack\'s coin flips and reroll them (as described).'
        : /treat it as tails/.test(lower)
          ? 'Passive: your opponent\'s coin flips are treated as tails (as described).'
          : 'Passive: your opponent flips a coin when attacking — tails means the attack does nothing (as described).',
    });
  }

  // ── 66. Misc one-off continuous / trigger abilities ─────────────────────
  if (/you may play 2 supporter cards/.test(lower)) {
    steps.push({
      type: 'playExtraSupporterAbility',
      guidance: 'Passive: you may play 2 Supporter cards during your turn (as described).',
    });
  }
  if (/your turn does not end when you use/.test(lower)) {
    steps.push({
      type: 'turnNotEndAbility',
      guidance: 'Passive: your turn does not end when you use the stated card (as described).',
    });
  }
  if (/at the beginning of the game, you go first/.test(lower)) {
    steps.push({
      type: 'goFirstAbility',
      guidance: 'Passive: if this Pokémon is your Active Pokémon at the start of the game, you go first (as described).',
    });
  }
  if (/do \d+ of that damage to/.test(lower) && lower.includes('benched')) {
    steps.push({
      type: 'benchGuardAbility',
      guidance: 'Passive: damage done to your Benched Pokémon may be redirected to this Benched Pokémon (as described).',
    });
  }
  if (
    /attach [^.]*energy card from your hand[^.]*discard an energy card attached/.test(lower) ||
    /you must discard an energy card attached/.test(lower)
  ) {
    steps.push({
      type: 'attachRestrictionAbility',
      guidance: 'Passive: attaching the stated Energy from your hand to this Pokémon requires discarding an Energy attached to it (as described).',
    });
  }
  if (/attach any technical machine/.test(lower)) {
    steps.push({
      type: 'attachPermissionAbility',
      guidance: 'Passive: you may attach any Technical Machine to this Pokémon (as described).',
    });
  }
  if (/hold this card and throw it/.test(lower)) {
    steps.push({
      type: 'jokeAbility',
      guidance: 'Joke ability: printed for fun — no game effect.',
    });
  }
  if (/search your discard pile for a .* and attach it to/.test(lower)) {
    steps.push({
      type: 'searchDiscardAttachAbility',
      energyType: parseEnergyTypeHint(lower),
      basic: lower.includes('basic'),
      guidance: 'Once during your turn: search your discard pile for a card and attach it to this Pokémon (as described).',
    });
  }
  if (/discard your other benched pok[eé]mon/.test(lower)) {
    steps.push({
      type: 'discardBenchAbility',
      keep: Number(lower.match(/choose (\d+) of your benched/)?.[1] || 0),
      guidance: 'Once during your turn: keep the chosen Benched Pokémon and discard your other Benched Pokémon (as described).',
    });
  }
  if (/shuffles all cards in play/.test(lower)) {
    steps.push({
      type: 'resetInPlayAbility',
      guidance: 'Once per game: each player shuffles the stated cards in play into their deck (as described).',
    });
  }
  if (/use the effect of a supporter card you find there/.test(lower)) {
    steps.push({
      type: 'useSupporterAbility',
      guidance: "Once during your turn: use the effect of a Supporter card in your opponent's hand (as described).",
    });
  }
  if (/discard the top card of your opponent's deck/.test(lower)) {
    steps.push({
      type: 'discardOpponentDeckAbility',
      guidance: "Once during your turn: discard the top card of your opponent's deck (as described).",
    });
  }
  if (/defending pok[eé]mon retreats/.test(lower) && lower.includes('discard')) {
    steps.push({
      type: 'opponentDisruptAbility',
      onRetreat: true,
      guidance: 'Passive: when the Defending Pokémon retreats, discard the Energy attached to it (as described).',
    });
  }
  if (/damaged by an opponent's attack/.test(lower) && lower.includes("into your opponent's hand")) {
    steps.push({
      type: 'opponentDisruptAbility',
      returnToHand: true,
      guidance: "Passive: when this Pokémon is damaged, put an Energy from the Attacking Pokémon into your opponent's hand (as described).",
    });
  }

  // ── Hand-card discard cost ("You must discard a card from your hand in order to use this
  // Ability", "you may discard 2 cards from your hand. If you do, draw …"). The printed
  // qualifier filters which cards can pay (Ultra Beast, Pokémon, a named card). Energy-only
  // costs are section 7; a relative clause ("a Pokémon that has the Mad Party attack") is
  // left unread.
  const handCardCost = lower.match(
    /discard (a|an|\d+) ([^.]*?) from your hand(?: in order to (?:use this ability|draw)|\. (?:if you do|then)\b)/
  );
  if (handCardCost && !steps.some((step) => step.type === 'discardCostAbility')) {
    const count = /^\d+$/.test(handCardCost[1]) ? Number(handCardCost[1]) : 1;
    // Read the noun from the printed text so the guidance keeps its original casing; the
    // symbols are tightened the same way as `lower` so "{ R }" still reads as a type.
    const printedCost = tightenSymbols(String(text || '')).match(
      /discard (a|an|\d+) ([^.]*?) from your hand(?: in order to (?:use this ability|draw)|\. (?:if you do|then)\b)/i
    );
    const noun = (printedCost?.[2] || handCardCost[2]).trim();
    const filter = discardCostFilterFromNoun(noun);
    if (filter) {
      const article = /^[aeiou]/i.test(noun) ? 'an' : 'a';
      const plain = /^cards?$/i.test(noun);
      const label = plain
        ? count > 1
          ? `${count} cards`
          : 'a card'
        : count > 1
          ? `${count} ${noun}`
          : `${article} ${noun}`;
      steps.push({
        type: 'discardCostAbility',
        count,
        energyOnly: false,
        ...filter,
        guidance: `Once during your turn: discard ${label} from your hand (cost).`,
      });
    }
  }
  // "You must put a card from your hand on the bottom of your deck in order to use this
  // Ability" (Quaquaval Up-Tempo): like the discard-cost family, but the card is not
  // discarded — the player picks which card goes under the deck. The draw is gated on
  // the cost through `requiresHandCost` (the handler tags its event `handCost`).
  const bottomCost = lower.match(
    /put (a|an|\d+) cards? from your hand on the bottom of your deck in order to use this ability/
  );
  if (bottomCost) {
    const count = /^\d+$/.test(bottomCost[1]) ? Number(bottomCost[1]) : 1;
    steps.push({
      type: 'putHandOnBottom',
      count,
      cost: true,
      guidance: `Once during your turn: put ${count > 1 ? `${count} cards` : 'a card'} from your hand on the bottom of your deck (cost).`,
    });
  }

  // A cost printed before the effect is paid first: the executor runs steps in order, and
  // drawing before discarding let the player discard a card they had just drawn.
  const costIndex = steps.findIndex((step) => step.type === 'discardCostAbility');
  if (costIndex > 0 && lower.indexOf('discard') < lower.search(/\bdraw/)) {
    steps.unshift(...steps.splice(costIndex, 1));
  }
  // The bottom-of-deck cost is always paid before the effect it gates.
  const bottomCostIndex = steps.findIndex((step) => step.type === 'putHandOnBottom' && step.cost);
  if (bottomCostIndex > 0) {
    steps.unshift(...steps.splice(bottomCostIndex, 1));
    for (const step of steps) {
      if (step.type !== 'putHandOnBottom') step.requiresHandCost = true;
    }
  }

  // customhb Mega Clefable ex Fairy Flight: "Switch your Active Pokémon with 1 of your Benched Pokémon. If you do, draw
  // 2 cards." — the switch comes first; the draw is its "If you do".
  if (/switch your active pok[eé]mon with (?:1|one) of your benched pok[eé]mon\. if you do, draw/.test(lower)) {
    const switchIndex = steps.findIndex((step) => step.type === 'switchAbility');
    const drawIndex = steps.findIndex((step) => step.type === 'drawAbility');
    if (drawIndex >= 0 && switchIndex > drawIndex) steps.splice(drawIndex, 0, ...steps.splice(switchIndex, 1));
  }

  // "If you attached Energy to a Pokémon in this way, <bonus>" (Teal Dance, Ripening Charge,
  // Psychic Embrace): the attach runs first, the bonus only follows a real attach, and "that
  // Pokémon" is the one that received the Energy.
  // customhb Gardevoir ex Psychic Embrace (set.json record customhb-138, from cardback) words it "If you
  // attach any Energy this way, remove 3 damage counters from that Pokémon."
  const attachBonus = lower.match(/if you attach(?:ed)? (?:any )?energy[^.]*? (?:in )?this way, ([^.]*)/)?.[1];
  const attachStepIndex = steps.findIndex(
    (step) => step.type === 'attachAbility' || (step.type === 'searchAbility' && step.destination === 'attach')
  );
  if (attachBonus && attachStepIndex >= 0) {
    const [attachStep] = steps.splice(attachStepIndex, 1);
    steps.unshift(attachStep);
    const counters = Number(attachBonus.match(/(?:put|place) (\d+) damage counters? on that pok/)?.[1] || 0);
    if (counters > 0) {
      if (attachStep.type === 'searchAbility') attachStep.attachDamage = counters;
      else attachStep.damage = counters;
      const counterIndex = steps.findIndex((step) => step.type === 'moveDamageAbility');
      if (counterIndex > 0) steps.splice(counterIndex, 1);
    }
    for (const step of steps.slice(1)) {
      step.requiresAttach = true;
      if (step.type === 'healAbility' && /from that pok/.test(attachBonus)) step.target = 'attached Pokémon';
    }
  }

  // "Attach … to 1 of your Pokémon. Put 1 damage counter on that Pokémon." (Blastoise ex Energy
  // Rain, I164): the counters land on the attach target, and only when an attach happened.
  // customhb Armarouge Fire Off prints "If you do, put 2 damage counters on that Pokémon."
  const attachCounters = !attachBonus && lower.match(/\battach[^.]*\.\s*(?:if you do, )?(?:put|place) (\d+) damage counters? on that pok/);
  const handAttach = steps.find((step) => step.type === 'attachAbility' && step.fromHand);
  if (attachCounters && handAttach) {
    handAttach.damage = Number(attachCounters[1]);
    const counterIndex = steps.findIndex((step) => step.type === 'moveDamageAbility');
    if (counterIndex >= 0) steps.splice(counterIndex, 1);
  }

  // "Discard any Stadium card in play. If you do, <effect>" (Haxorus Grind Up): the Stadium
  // discard runs first and the rest only follows a real discard.
  const stadiumIndex = steps.findIndex((step) => step.type === 'stadiumManipAbility');
  if (stadiumIndex >= 0 && /stadium card in play\. if you do\b/.test(lower)) {
    const [stadiumStep] = steps.splice(stadiumIndex, 1);
    for (const step of steps) step.requiresStadiumDiscard = true;
    steps.unshift(stadiumStep);
  }

  // Transformative Start searches the deck itself; Buzzap / Battery attach the card itself.
  if (steps.some((step) => step.type === 'transformAbility' && step.source === 'deck')) {
    steps = steps.filter((step) => step.type !== 'searchAbility');
  }
  // A deck search that attaches its own cards: the generic attach branch only echoes it, and a
  // source-less attach does nothing in the executor.
  if (steps.some((step) => step.type === 'searchAbility' && step.destination === 'attach')) {
    steps = steps.filter((step) => step.type !== 'attachAbility' || step.fromHand || step.fromDiscard);
  }
  if (steps.some((step) => step.type === 'selfAttachEnergyAbility')) {
    steps = steps.filter((step) => step.type !== 'attachAbility');
  }

  // Gardevoir Shining Arcana: one look-then-attach step, not a hand attach plus a bare look.
  const lookAttach = lower.match(
    /look at the top (\d+) cards? of your deck and attach any number of basic energy cards you find there to your pok[eé]mon in any way you like/
  );
  if (lookAttach) {
    steps = steps.filter((step) => step.type !== 'attachAbility' && step.type !== 'lookAtTopAbility');
    steps.unshift({
      type: 'lookAttachEnergyAbility',
      count: Number(lookAttach[1]),
      guidance: `Once during your turn: look at the top ${lookAttach[1]} cards of your deck, attach any number of basic Energy cards to your Pokémon in any way you like, and put the rest into your hand.`,
    });
  }

  steps = withIfYouDoHalves(lower, steps);

  // ── Passive fallback (only if NO other step matched) ────────────────────
  if (steps.length === 0 && text) {
    steps.push({
      type: 'passiveAbility',
      guidance: 'Passive ability — always active while in play (see card text for details).',
    });
  }

  // App. 23 / D72: a printed Ancient-Trait marker (or a spelled Delta name) tags
  // EVERY step this ability parsed to, so `isAncientTraitAbility` can tell a
  // trait from a real Ability. Wording alone never matches (`ancientTraitIn` is
  // marker/name based). Done once here, after the fallback, so a trait whose
  // body matched no branch still carries at least one tagged step.
  const trait = ancientTraitIn(text);
  if (trait) {
    for (const step of steps) step.trait = trait;
  }

  return steps;
}
