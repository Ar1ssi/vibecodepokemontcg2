// Trainer/Supporter effect parser: converts printed card text into
// structured effect steps the rules engine can guide a player through.
// Grounded in the actual text of the Mega Battle starter decks.

// Effect step vocabulary:
//   { type: 'draw', count: N }
//   { type: 'drawUntil', target: N, bonusTarget?: M }
//   { type: 'opponentDraw', count: N }
//   { type: 'shuffleHandThenDraw', count: N, bonusCount: M, bonusWhen: 'prizes==6' }
//   { type: 'discardHandThenDraw', count: N }
//   { type: 'discardPokemonThenDraw', count: N, drawPer: M, noRuleBox: bool, what?: 'Ultra Beast' }
//   { type: 'searchDeck', what: 'Item+Tool' | 'Basic Pokemon' | 'Pokemon' | ... , destination: 'hand'|'bench'|'attach', count: N }
//   { type: 'coinFlip', heads: Step, tails: Step }  (or `count` + `outcomes: [{ headsExactly, steps }]`)
//   { type: 'putHandOnBottom', count: N }
//   { type: 'opponentShuffleHandDraw', count: N, prizeCondition?: string }
//   { type: 'lookAtTop', count: N, pick: 'Supporter'|'Dark Pokemon', destination: 'hand'|'bench' }
//   { type: 'lookAtBottom', count: N, pick: 'Pokémon'|..., destination: 'hand'|'bench' }
//   { type: 'switchOwn' }
//   { type: 'switchOpponent' }
//   { type: 'discardCost', count: N }
//   { type: 'optionalDiscardCost', count: N }   ("you may discard N other cards. If you do, …": the steps after
//     it that carry `requiresHandCost` run only when the player discarded; `searchDeck.countIf` and
//     `searchDeck.attachTarget: 'evolved'` are the other design 061 slice 4 fields; I221 adds
//     `searchDeck.distinctTypes`, `healAmount.target: 'switchedOut'` and the step below)
//   { type: 'gxReuseTurn', pokemonType: 'water' }   (this turn, that type's GX attacks ignore a spent GX attack)
//   { type: 'playCopies', count: N }   (N more copies from hand are played with this one: Cross Switcher)
//   { type: 'playCopiesChoice', count: N, single: [steps], multi: [steps] }   (Missing Clover: 1 or N at once)
//   { type: 'useOpponentSupporter' }   (Sabrina's Suggestion: run a Supporter from the opponent's revealed hand)
//   { type: 'takeFaceDownPrize', count: N }   (take N Prize cards blind: no pick among face-down cards)
//   { type: 'millEachPlayer', count: N }
//   { type: 'eachPlayerDiscardBenchUntil', count: N, opponentFirst?: true }
//   { type: 'recursion', what: 'Pokemon|Energy', from: 'discard' }
//   { type: 'heal', target: 'Mega Evolution ex' }
//   { type: 'healAmount', amount: N, target: 'Active Pokémon'|'1 of your Pokémon', cure?: true, side?: 'opponent' }
//   { type: 'attachFromDiscard', energy: 'Basic {P} Energy'|'Basic Energy', target: '1 of your Benched …' }
//   { type: 'ionoShuffle' }
//   { type: 'evolveStage2', source: 'hand', skipStage: 1 }
//   { type: 'moveEnergy' }
//   { type: 'devolve', target: '1 of your evolved {P} Pokémon' }
//   { type: 'discardTools', count: N }
//   { type: 'discardFromOpponent', target: '…' }
//   { type: 'switchOpponentOut', ownerPicksOutgoing?: true }   (true: Escape Rope's "each player switches")
//   { type: 'variableDraw', source: 'ancientInPlay'|'opponentBench'|'opponentHandPokemon'|'opponentMegaExInPlay', per: 'card' }
//   { type: 'countShuffleDrawPlus' }
//   { type: 'shuffleFromDiscard', what: 'Basic Energy'|'Pokémon'|..., count: N, choices?: [...] }
//   { type: 'applyStatus', target: 'opponentActive'|'bothActiveNonDark', conditions: ['Burned','Confused',...] }
//   { type: 'fossilItem', hp?: 60 }
//   { type: 'searchOrRecover', what: 'unidentified fossil' }   (Choose 1: deck or discard → hand)
//   { type: 'moveEnergyToActive', count: N }
//   { type: 'returnPokemonToHand', keepAttached?: boolean }
//   { type: 'swapWithDiscard', filter: 'Basic Pokémon'|'Pokémon ex (Ogerpon)'|... }
//   { type: 'massDiscardAttached' }
//   { type: 'discardToolAndSpecialEnergy' }
//   { type: 'reshufflePrizes' }
//   { type: 'revealOpponentDeckBench', count: N }
//   { type: 'attachMultipleFromDiscard', count: N, energy: '…', target: '…' }
//   { type: 'opponentPrizeHandSwap' }
//   { type: 'revealOpponentRandomPerNamed', nameContains: 'Rotom' }   (Drone Rotom: 1 random opponent hand card per such Pokémon in play)
//   { type: 'swapActiveTools' }   (Silver Mirror: the Active Pokémon swap their Pokémon Tools)
//   { type: 'revealOpponentHandDiscard', what: 'Item', count: N }
//   { type: 'opponentHandBottom', what: 'card'|'Energy', optionalOpponentDraw?: true }
//   { type: 'opponentDiscardUntil', count: N }
//   { type: 'eachPlayerDiscardUntil', count: N, opponentFirst?: true }
//   { type: 'opponentCountShuffleDraw' }
//   { type: 'discardEnergyFromOpponent', energy: 'Special Energy'|'any Energy', count: N, scope: '1 Pokémon'|'each Pokémon', action?: 'returnToHand' }
//   { type: 'damageCounters', count: N, target: '…' }
//   { type: 'millSelf', count: N }
//   { type: 'passive', detail?: '…' }
//   { type: 'searchEvolve', target?: 'self'|'chooseOne'|'eachBenched'|'chooseUpTo', count?, typeFilter?, flipCount?, basicOnly?, chainStage2?, noAbilities?: true, printedEvolveTiming?: true } (design 075 slice 10)
//   { type: 'searchStage2Evolve' }
//   { type: 'prizeBargain', drawCount: N }
//   { type: 'discardTrainerBargain', drawCount: N }
//   { type: 'searchAttachEach', count: N, energy: '…', target: '…', poisonActive?: true }
// parseTrainerEffect also returns `playCondition` (see parsePlayCondition; e.g. 'opponentPrizes<=N',
// 'lostZone>=N', 'koedLastTurn:type=p', 'handCount<=N') when the card can only be played under it.

import { WORD_POKEMON_TYPES } from './pokemon-type-words.mjs';
import { symbolizeTypeWords } from './attack-text.mjs';
import { parseFossilPlay, parseNamedFossilSearch } from './fossil.mjs';
import { parseTurnDamageBonus } from './turn-damage-bonus.mjs';
import { rewriteLegacyTrainerWording } from './legacy-trainer-wording.mjs';
import { cardPrintedText } from './trainer-card-text.mjs';
import { SYMBOL_TO_TYPE, titleTypeForSymbol } from './energy-symbols.mjs';

const POKEMON_TYPE_WORDS = Object.keys(WORD_POKEMON_TYPES).join('|');
// Grass, Fire, Water, Lightning, Psychic, Fighting, Darkness, Metal, Fairy.
const BASIC_ENERGY_TYPE_COUNT = 9;

// "Search your deck for a Water Pokémon" / "up to 2 Basic Psychic Pokémon" name
// the type in words. Without this, the generic Pokémon fallback drops the
// qualifier and the deck picker shows every Pokémon (Dive Ball).
const TYPED_POKEMON_SEARCH_RE = new RegExp(
  `search your deck for (?:up to\\s+\\d+\\s+)?(?:an?\\s+)?(?:(basic|evolution)\\s+)?(?:${POKEMON_TYPE_WORDS})(?:-type)?\\s+pok[ée]mon`,
);
const TYPED_POKEMON_TYPE_RE = new RegExp(
  `\\b(${POKEMON_TYPE_WORDS})(?:-type)?\\s+pok[ée]mon`,
);

// "Search your deck for a Lightning Energy card" (Thundurus' Charge) names the
// energy type in words, with no {L} symbol and no "Basic". Without this the
// generic fallback leaves `what` as 'card', so the filter lets the whole deck
// through. Mirrors TYPED_POKEMON_SEARCH_RE.
const TYPED_ENERGY_SEARCH_RE = new RegExp(
  `search your deck for (?:up to\\s+\\d+\\s+)?(?:an?\\s+)?(?:basic\\s+)?(${POKEMON_TYPE_WORDS})\\s+energy`,
);

function typedPokemonSearchWhat(lower) {
  const clause = lower.match(TYPED_POKEMON_SEARCH_RE);
  if (!clause) return null;
  const typed = clause[0].match(TYPED_POKEMON_TYPE_RE);
  if (!typed) return null;
  const type = WORD_POKEMON_TYPES[typed[1]];
  if (!type) return null;
  const stage = clause[1] ? `${clause[1][0].toUpperCase()}${clause[1].slice(1)} ` : '';
  return `${stage}${type} Pokémon`;
}

// Normalize printed card text before matching. Real card text (and the
// pkmncards.com dump) uses curly apostrophes (U+2019) and renders energy
// symbols with inner spaces ("{ P }"). Both broke exact substring matches,
// so normalize them once up front:
//   curly quotes  ’ ‘ ‚ ʼ `  →  straight '
//   energy symbol { P } {G}  →  {P} (no inner spaces)
// TCGdex spells Energy symbols as type words ("your Fire Pokémon"); symbolizeTypeWords turns them back.
function normalizeText(text) {
  return symbolizeTypeWords(String(text ?? ''))
    .replace(/[\u2018\u2019\u201A\u201B\u201A`]/g, "'")
    .replace(/\{\s*([A-Za-z])\s*\}/g, '{$1}')
    .toLowerCase();
}

// A "You can use this card only if you discard…" cost. Two printed wordings
// both resolve to the same cost: the newer "discard N other cards" and the
// older "Discard N cards from your hand. If you do, …" (e.g. Ultra Ball
// sm3.5-68). Match both so the cost is always seen — otherwise the
// discard-cost picker in rules-bridge.js never opens. Applied wherever a
// cost can precede the main effect (search, draw-until, …).
function appendDiscardCost(steps, lower) {
  const costMatch = lower.match(/discard\s+(\d+)\s+(other\s+)?cards/);
  if (costMatch) {
    steps.unshift({ type: 'discardCost', count: Number(costMatch[1]) });
  } else if (lower.includes('discard another card')) {
    steps.unshift({ type: 'discardCost', count: 1 });
  }
}

// WotC Trainers lead with "Discard … in order to …": the cost precedes the effect the branch
// parsed, which never saw it (Computer Search base1-71, Super Potion base1-90).
const LEADING_TRAINER_COSTS = [
  [/^discard (\d+) (?:of the )?other cards (?:from|in) your hand in order to/, (m) => ({ type: 'discardCost', count: Number(m[1]) })],
  [/^discard (\d+) energy cards from your hand in order to/, (m) => ({ type: 'discardCost', count: Number(m[1]), energyOnly: true })],
  [/^discard a card from your hand in order to/, () => ({ type: 'discardCost', count: 1 })],
  // Mysterious Treasure (sm6-113): "Discard a card from your hand. If you do, search …".
  [/^discard (a|\d+) cards? from your hand\. if you do, /, (m) => ({ type: 'discardCost', count: m[1] === 'a' ? 1 : Number(m[1]) })],
  // Typed hand-discard cost: Team Plasma Grunt, Fiery Torch, Engineer's Adjustments.
  [/^discard an? ((?:team plasma|energy|\{[a-z]\} energy)) card from your hand\./, (m) => ({ type: 'discardCost', count: 1, what: `${m[1]} card` })],
  [/^discard 1 energy card attached to (?:1 of )?your (?:own )?pokémon in order to/, () => ({ type: 'discardOwnAttachedEnergy', cost: true })],
];

// customhb prints the same cost as "You must discard a card from your hand in order to play this
// card." (Evolution Incense, customhb-1307): the leading "you must " is the only difference.
const MUST_PREFIX_RE = /^you must (?=discard )/;

function leadingTrainerCost(lower) {
  const text = lower.replace(MUST_PREFIX_RE, '');
  for (const [pattern, build] of LEADING_TRAINER_COSTS) {
    const m = text.match(pattern);
    if (m) return build(m);
  }
  return null;
}

// Short human description for passive/turn-scoped/conditional effects, chosen
// from the keyword that matched. Falls back to a generic note.
function passiveDetail(lower) {
  if (/draw\s+\d+\s+more cards/.test(lower)) return 'Conditional bonus draw — draw the extra cards when the printed condition is met.';
  if (lower.includes('your turn does not end')) return 'Spirit Link — your turn continues after Mega Evolving the attached Pokémon.';
  if (lower.includes('at any time between turns')) return 'Between-turns trigger — resolve it manually when its condition is met.';
  if (lower.includes('more damage')) return 'Turn-scoped attack damage boost — applies automatically.';
  if (lower.includes('less damage')) return 'Passive damage reduction — applies automatically.';
  if (lower.includes('prevent all damage')) return 'Prevents damage / attack effects — applies automatically.';
  if (/more prize cards?/.test(lower)) return 'Bonus prize cards under a condition — applies when the condition is met.';
  if (/gets \+\d+ hp/.test(lower)) return 'HP boost — applies automatically while attached.';
  if (lower.includes('recovers from all special conditions') || lower.includes("can't be affected by any special condition")) {
    return 'Special Condition immunity/recovery — applies automatically while attached.';
  }
  if (lower.includes('have no abilities') || lower.includes('has no abilities')) return 'Negates Abilities — applies automatically.';
  if (lower.includes('powers stop working')) return 'Turns off Pokémon Powers until the stated turn ends.';
  if (lower.includes('has no weakness')) return 'No Weakness — applies automatically while attached.';
  if (lower.includes('can attack even if')) return 'Attack-while-Asleep/Paralyzed — applies automatically while attached.';
  if (lower.includes('have no effect')) return 'Negates Pokémon Tool effects — applies automatically.';
  if (lower.includes('cost {c} more') || lower.includes('cost {c} less')) return 'Attack cost modifier — applies automatically.';
  if (lower.includes('can evolve into')) return 'Evolution timing modifier — applies automatically.';
  if (lower.includes("don't recover") || lower.includes('do not recover')) return 'Special Condition modifier — applies automatically.';
  if (lower.includes('retreat cost')) return 'Retreat Cost modifier — applies automatically.';
  if (lower.includes("can't retreat")) return 'Retreat restriction — Poisoned Pokémon cannot retreat.';
  if (lower.includes('fewer prize card')) return 'Fewer Prize cards on KO — applies when the Pokémon is Knocked Out.';
  if (lower.includes('would be knocked out') && lower.includes('is not knocked out')) return 'KO prevention — applies when the condition is met.';
  if (lower.includes('can use the attack on this card') || lower.includes('can use the gx attack on this card')) return 'Grants an attack — applies while attached.';
  if (lower.includes('costs 1 energy less') || lower.includes('cost 1 energy less')) return 'Attack cost reduction — applies automatically.';
  if (lower.includes('damage counters on the attacking pokémon')) {
    return 'Reactive tool damage — when the attached Pokémon is damaged or Knocked Out, put damage counters on the Attacking Pokémon (applied automatically by tool-combat).';
  }
  if (lower.includes('damaged by an opponent') || lower.includes('knocked out by damage')) {
    return 'Reactive tool effect — triggers when the attached Pokémon is damaged or Knocked Out (applied automatically by tool-combat).';
  }
  return 'Passive / conditional effect — applies automatically or when its condition is met.';
}

// Keywords that mark a card as a passive / turn-scoped / conditional modifier.
// Module scope so the leading-action precedence check and the passive fallback
// share one definition.
const PASSIVE_KEYWORDS = [
  'retreat cost',
  'whenever any player',
  'is damaged by an attack',
  'damaged by an opponent',
  'knocked out by damage',
  'once during each player',
  'once during your turn',
  'once during their turn',
  'more damage',
  'less damage',
  'prevent all damage',
  'prevent all effects',
  'any damage done to the pokémon this card is attached to',
  'is reduced by',
  'is not affected by',
  "isn't affected by",
  'as long as the pokémon this card is attached to',
  'your turn does not end',
  'at any time between turns',
  'more prize cards',
  'more prize card',
  'have no abilities',
  'has no abilities',
  'powers stop working',
  'poké-powers or poké-bodies',
  'has no weakness',
  'can attack even if',
  'this card is attached to is a ',
  'use the attack on this card',
  'can use any attack from',
  'maximum hp is',
  'regardless of the amount or type of energy',
  'is affected by weakness and resistance',
  'apply it as x3',
  'at the end of any turn',
  'at the end of your turn, remove',
  'at the end of your turn, draw a card',
  "an opponent's attack damages it",
  'have no effect',
  'cost {c} more',
  'cost {c} less',
  'can evolve into',
  "don't recover",
  'do not recover',
  "can't retreat",
  'fewer prize card',
  'would be knocked out',
  'can use the attack on this card',
  'costs 1 energy less',
  'cost 1 energy less',
  'recovers from all special conditions',
  "can't be affected by any special condition",
  // Tool / attached-card modifiers (batch 10). Reached only after every active
  // branch fails, so these broad substrings cannot shadow a playable effect.
  'vstar power',
  'gx attack on this card',
  'use the gx attack',
  'the pokémon this card is attached to',
  'this card is attached to a pokémon',
  'is attached to a pokémon',
  'at the end of each turn',
  'at the end of your turn',
  'discard this card at the end of the turn',
  "don't apply resistance",
  "don't apply weakness",
  'attacking pokémon',
  're-flip',
  'choose heads or tails',
  'energy cards attached to that pokémon',
  'as long as team galactic',
  'with exp.all attached',
  'instead of discarding energy',
  'is then poisoned',
  'even if you just played',
  'instead of attaching your free energy',
  'when your opponent attacks',
  'you may switch this pokémon',
  'you may move an energy card attached',
  'the attack cost of that pokémon',
  'reduce that damage',
  'as often as you like during your turn',
  'pokémon that has an owner',
  'damage porter',
  'devoluter',
];

function isPassiveText(lower) {
  return PASSIVE_KEYWORDS.some((k) => lower.includes(k)) || /gets \+\d+ hp/.test(lower);
}

function parseEnergyType(lower) {
  const m = lower.match(/\{([a-z])\}/);
  return m ? `{${m[1].toUpperCase()}}` : null;
}

// Legacy discard-pile wording ("Search your discard pile for X …") names the
// target loosely; map it to the closest search filter.
// Energy-type word → symbol, for "a Fire Energy card" / "basic Water Energy" kinds.
const TYPE_WORD_SYMBOLS = Object.fromEntries(
  Object.entries(SYMBOL_TO_TYPE).map(([letter, type]) => [type, letter.toUpperCase()])
);

// Printed after "Pokémon": modern ex stays lowercase, the V family is capitalized.
const RULE_BOX_WORDS = { ex: 'ex', v: 'V', vmax: 'VMAX', vstar: 'VSTAR' };

function titleCaseKind(phrase) {
  return phrase
    .split(' ')
    .map((word) => {
      if (/^\{[a-z]\}$/.test(word)) return titleTypeForSymbol(word[1]) || word.toUpperCase();
      if (word === 'pokémon-gx') return 'Pokémon-GX';
      if (word === 'pokémon-ex') return 'Pokémon-EX';
      if (RULE_BOX_WORDS[word]) return RULE_BOX_WORDS[word];
      return word.replace(/^[a-z]/, (ch) => ch.toUpperCase());
    })
    .join(' ');
}

// A printed card kind ("Item card", "Pokémon Tool", "basic {F} Energy", "{W} Pokémon",
// "Evolution Pokémon") → the `what` string matchesSearch reads. Null for a phrase that names
// no kind the matcher knows.
function knownKindWhat(phrase) {
  const p = String(phrase || '')
    .trim()
    .replace(/\s+/g, ' ')
    .replace(/ and\/or /g, ' or ')
    .replace(/,\s*$/, '')
    .replace(/\s+cards?$/, '');
  if (!p) return null;
  if (/^cards?$/.test(p)) return 'card';
  // "Pokémon, each with 90 HP or less" (Rescue Carrier): the kind plus an HP cap.
  const capped = p.match(/^(.+?),? (?:(?:each )?with|that (?:each )?ha(?:s|ve)) (\d+) hp or less$/);
  if (capped) {
    const kind = knownKindWhat(capped[1]);
    return kind ? `${kind} ≤${capped[2]} HP` : null;
  }
  // "a Pokémon or a Supporter card" (Crossceiver), "Baby Pokémon, Basic Pokémon, or Evolution
  // card" (Old Rod): any of the kinds; matchesSearch splits on " or ".
  const either = p.split(/,? or (?:an? )?|, /);
  if (either.length > 1) {
    // Mysterious Treasure (sm6-113): "a {P} or {N} Pokémon" — the bare types share the noun.
    const noun = either.at(-1).match(/^\{[a-z]\} (pokémon)$/)?.[1];
    const whats = either.map((part) => (noun && /^\{[a-z]\}$/.test(part) ? `${part} ${noun}` : part)).map(knownKindWhat);
    return whats.every(Boolean) ? whats.join(' or ') : null;
  }
  if (p === 'evolution') return 'Evolution Pokémon';
  // A clause, not a kind ("card that evolves from that Pokémon", "Basic Pokémon card other
  // than a Baby Pokémon"): the caller keeps what it already had.
  if (/\b(?:that|from|which|with|other|than|named|in|and)\b/.test(p)) return null;
  // Lisia (sm7-137): "up to 2 ◇ (Prism Star) cards" (pkmncards prints "{*} (Prism Star)").
  if (/^(?:◇|\{\*\})? ?\(?prism star\)?$/.test(p)) return 'Prism Star card';
  if (/^(?:pokémon )?tool$/.test(p)) return 'Pokémon Tool';
  if (p === 'item') return 'Item';
  if (p === 'supporter') return 'Supporter';
  if (p === 'stadium') return 'Stadium';
  if (p === 'trainer') return 'Trainer';
  if (/^pokémon or (?:a )?basic energy$/.test(p)) return 'Pokémon or Basic Energy';
  if (p === 'special energy') return 'Special Energy';
  const energy = p.match(/^(basic )?(?:(\{[a-z]\}) |([a-z]+) )?energy$/);
  if (energy) {
    const sym = energy[2] ? energy[2][1].toUpperCase() : TYPE_WORD_SYMBOLS[energy[3] || ''];
    if (energy[3] && !sym) return null;
    // A typed Energy card ("{R} Energy card") is read as its Basic printing.
    if (sym) return `Basic {${sym}} Energy`;
    return energy[1] ? 'Basic Energy' : 'Energy';
  }
  // "up to 2 Pokémon ex" (Cyrano), "up to 3 Pokémon V" (Adventurer's Discovery): the rule-box
  // kind is part of the kind; dropping it searched for any Pokémon.
  if (/pokémon(?:-gx|-ex| ex| v| vmax| vstar)?$/.test(p)) return titleCaseKind(p);
  return null;
}

// A kind phrase as printed after the count: a plain kind, or "in any combination of A and B"
// (Ethan's Adventure, Roseanne's Research), which is one pool holding each listed kind.
function printedKindWhat(phrase) {
  const combination = String(phrase || '').match(/^(?:in )?any combination of (.+)$/);
  if (!combination) return knownKindWhat(phrase);
  const kinds = combination[1].split(/,? and |, | or /).map(knownKindWhat);
  return kinds.every((kind) => kind && kind !== 'card') ? kinds.join(' or ') : null;
}

// Any kind phrase, falling back to a card-name needle ("Nemona", "Judge", "Team Plasma").
function cardKindWhat(phrase) {
  const known = knownKindWhat(phrase);
  if (known) return known;
  const p = String(phrase || '').trim().replace(/\s+/g, ' ').replace(/\s+cards?$/, '');
  if (!p || /^cards?$/.test(p)) return 'card';
  return titleCaseKind(p);
}

// "Item cards that have the word “Ball” in their name", "a Pokémon with the word "Rotom" in the name",
// "a Pokémon with Team Aqua in its name", "a Pokémon that has "Hisuian" in its name" (Hisuian Heavy Ball, customhb-1209),
// "cards named Looker": the kind before the clause plus the name needle. The text arrives
// lowercased, so the needle is title-cased back; the executor compares case-insensitively.
const NAME_CLAUSE_RE =
  /^((?:different )?(?:cards?|pokémon|trainer cards?|item cards?|evolution cards?|pokémon tool cards?)) (?:that (?:have|has)|with) (?:the word )?["“]?([^"”]+?)["”]? in (?:its|their|the) names?/;
const NAMED_CARDS_RE = /^cards? named ([a-z0-9' .-]+?)(?=,|\.| and| that)/;

function nameClause(phrase) {
  const withName = phrase.match(NAME_CLAUSE_RE);
  if (withName) {
    const kind = withName[1].replace(/^different /, '');
    return {
      what: knownKindWhat(kind) || 'card',
      nameFilter: titleCaseKind(withName[2].trim()),
      ...(withName[1].startsWith('different ') ? { distinctNames: true } : {}),
    };
  }
  const named = phrase.match(NAMED_CARDS_RE);
  if (named) return { what: 'card', nameFilter: titleCaseKind(named[1].trim()) };
  return null;
}

const NAME_SEARCH_RE = /search your deck for (up to )?(\d+|an?) ([^.]+)/;

function parseNameFilteredSearch(lower, destination, reveal) {
  const m = lower.match(NAME_SEARCH_RE);
  const clause = m && nameClause(m[3]);
  if (!clause) return null;
  return {
    what: clause.what,
    count: /^\d+$/.test(m[2]) ? Number(m[2]) : 1,
    destination,
    ...(m[1] ? { upTo: true } : {}),
    nameFilter: clause.nameFilter,
    ...(clause.distinctNames ? { distinctNames: true } : {}),
    ...(reveal ? { reveal: true } : {}),
  };
}

// "Search your deck for a <kind> [card], a <kind> card, and a <kind> card, …" — two or more
// kinds, one of each (Arven, Rosa, Larry's Skill, Secret Box). A kind may bar cards from its own
// pick: "an Item card (excluding Rare Candy)" (customhb Korrina).
const KIND_ITEM = '(?:an?|\\d+|up to \\d+) [^,.]+?';
const KIND_LIST_SEARCH_RE = new RegExp(
  `search your deck for (${KIND_ITEM}(?:, ${KIND_ITEM})*,? and ${KIND_ITEM})(?=,|\\.| that you find| and (?:reveal|put|show|attach|switch))`
);

function kindCount(article) {
  const n = article.match(/\d+/);
  return n ? Number(n[0]) : 1;
}

function parseTwoKindSearch(lower) {
  const m = lower.match(KIND_LIST_SEARCH_RE);
  if (!m) return null;
  const stages = [];
  for (const item of m[1].split(/,? and |, /)) {
    const parts = item.match(/^(an?|\d+|up to \d+) (.+?)(?: \(excluding ([^)]+)\))?$/);
    const what = parts && knownKindWhat(parts[2]);
    if (!what) return null;
    stages.push({
      what,
      count: kindCount(parts[1]),
      destination: 'hand',
      ...(parts[1].startsWith('up to') ? { upTo: true } : {}),
      ...(parts[3] ? { exclude: cardKindWhat(parts[3]) } : {}),
    });
  }
  if (stages.length < 2) return null;
  return { type: 'searchDeckSequence', stages };
}

// "Put [up to] N <kind> cards from your discard pile into your hand" — a kinded, counted pick.
const DISCARD_KINDED_RE = /put (up to )?(\d+|an?) ([^.•]+?) from your discard pile into your hand/;

function discardSearchWhat(lower) {
  if (lower.includes('pokémon') && lower.includes('energy')) return 'Pokémon or Basic Energy';
  if (lower.includes('supporter')) return 'Supporter';
  if (lower.includes('trainer')) return 'Trainer';
  if (lower.includes('pokémon')) return 'Pokémon';
  if (lower.includes('basic energy')) return 'Basic Energy';
  if (lower.includes('energy')) return 'Energy';
  return 'card';
}

function discardSearchCount(lower) {
  const m = lower.match(/\bfor\s+(?:up to\s+)?(\d+)\b/);
  return m ? Number(m[1]) : 1;
}


// Look-at-deck cards that bench a card ("…onto your Bench", I132). Grimsley's
// Move picks a {D} Pokémon; the fossil Items name the Pokémon in their own text
// ("reveal an Anorith you find there"). The generic fallback benches any Basic.
function benchLookPick(lower) {
  const named = lower.match(/reveal an? ([a-z0-9 .'-]+?) you find there/);
  if (named) {
    // Restore the printed capitalisation for prompts; matching is case-insensitive.
    const name = named[1]
      .trim()
      .replace(/(^|[\s-])([a-z])/g, (_m, lead, ch) => lead + ch.toUpperCase());
    return `${name} (bench)`;
  }
  const typed = lower.match(/\{([a-z])\} pok[eé]mon you find there/);
  if (typed && titleTypeForSymbol(typed[1])) {
    return `${titleTypeForSymbol(typed[1])} Pokémon (bench)`;
  }
  return 'Pokémon (bench)';
}

// "…in any combination of {F} Pokémon and Basic {F} Energy cards…" → a single
// `or`-joined filter the executor's matchesSearch already understands
// ("Fighting Pokémon or Basic {F} Energy"). Keeps the type qualifier on both
// halves so the picker can't offer the whole discard pile.
function combinationDiscardWhat(clause) {
  const parts = clause
    .split(/\s+and\s+/)
    .map((p) => p.trim())
    .filter(Boolean);
  const converted = parts.map((part) => {
    const sym = part.match(/\{([a-z])\}/);
    if (part.includes('energy')) {
      if (sym) {
        const basic = part.includes('basic') ? 'Basic ' : '';
        return `${basic}{${sym[1].toUpperCase()}} Energy`;
      }
      return part.includes('basic') ? 'Basic Energy' : 'Energy';
    }
    if (part.includes('pokémon') || part.includes('pokemon')) {
      const stage = part.includes('evolution')
        ? 'Evolution '
        : part.includes('basic')
          ? 'Basic '
          : '';
      const word = sym ? titleTypeForSymbol(sym[1]) : null;
      // Lana's Aid: "Pokémon that don't have a Rule Box" keeps its filter (search-match reads it).
      const noRuleBox = /(?:don't|do not|doesn't|does not) have a rule box|without a rule box/.test(part)
        ? " that don't have a Rule Box"
        : '';
      return word ? `${stage}${word} Pokémon${noRuleBox}` : `${stage}Pokémon${noRuleBox}`;
    }
    if (part.includes('supporter')) return 'Supporter';
    if (part.includes('trainer')) return 'Trainer';
    return knownKindWhat(part) || 'card';
  });
  return converted.join(' or ');
}

// Boss's Orders, Lisia's Appeal, etc. — optional stage/type words between "Benched" and "Pokémon".
function matchesSwitchOpponentIn(lower) {
  return (
    (lower.includes("switch in 1 of your opponent's benched") &&
      lower.includes('pokémon') &&
      lower.includes('active spot')) ||
    (lower.includes("switch 1 of your opponent's benched") &&
      lower.includes('pokémon') &&
      (lower.includes('active pokémon') || lower.includes('active spot') || lower.includes('defending pokémon'))) ||
    (lower.includes("choose 1 of your opponent's benched pokémon") && lower.includes('switch'))
  );
}


// The Pokémon a "Heal N damage from …" Trainer may pick, kept with its printed zone and type so
// rootMatchesTarget filters it: "your Active {N} Pokémon" (Dragon Elixir, Surging Sparks),
// "1 of your {P} Pokémon" (Jacinthe, Perfect Order), "your Active Pokémon-GX" (Great Potion).
const HEAL_TARGET_RE = /heal \d+ damage from (1 of )?your (active )?(?:\{([a-z])\} )?(?:rule box )?pok[ée]mon/;

function healAmountTarget(lower) {
  if (lower.includes('each of your pokémon')) return 'each of your Pokémon';
  const m = lower.match(HEAL_TARGET_RE);
  if (!m) return lower.includes('active pokémon') ? 'Active Pokémon' : '1 of your Pokémon';
  const typed = m[3] ? `{${m[3].toUpperCase()}} ` : '';
  if (m[2]) return typed ? `Active ${typed}Pokémon` : 'Active Pokémon';
  return `1 of your ${typed}Pokémon`;
}

// Printed limits on which Pokémon a heal may pick (each read by the healAmount executor):
// Pokémon-GX (Great Potion), "that has at least 2 Energy attached" (Hyper Potion, Sword &
// Shield), "that has any {Y} Energy attached to it" (Fairy Drop, Fates Collide), "that has 30 HP
// or less remaining" (Last Chance Potion, Celestial Storm).
function healTargetConditions(lower) {
  const target = lower.match(/heal \d+ damage from ([^.]*)/)?.[1] || '';
  const conditions = {};
  if (/pok[ée]mon-gx\b/.test(target)) conditions.subtypes = ['gx'];
  // Homebrew Great Potion (customhb): "Heal 50 damage from your Active Pokémon ex."
  if (/pok[ée]mon ex\b/.test(target)) conditions.subtypes = ['ex'];
  // customhb Great Potion: "Heal 50 damage from your Active Rule Box Pokémon."
  if (/\brule box pok[ée]mon\b/.test(target)) conditions.ruleBox = true;
  const minEnergy = target.match(/that has at least (\d+) energy attached/);
  if (minEnergy) conditions.minEnergy = Number(minEnergy[1]);
  const energyType = target.match(/that has any \{([a-z])\} energy attached/);
  if (energyType) conditions.energyType = SYMBOL_TO_TYPE[energyType[1]];
  const maxHp = target.match(/that has (\d+) hp or less remaining/);
  if (maxHp) conditions.maxRemainingHp = Number(maxHp[1]);
  return conditions;
}

const PARADOX_TAG_WORD = { ancient: 'Ancient', future: 'Future' };

// Design 058. Professor Sada's Vitality: "Choose up to 2 of your Ancient Pokémon and attach a Basic
// Energy card from your discard pile to each of them. If you attached any Energy in this way, draw
// 3 cards." Reboot Pod: "Attach a Basic Energy card from your discard pile to each of your Future
// Pokémon." One Energy per Pokémon, in play (Active or Bench), picked by the printed tag.
function parseParadoxDiscardAttach(lower) {
  const chosen = lower.match(
    /choose up to (\d+) of your (ancient|future) pok[ée]mon and attach a basic energy card from your discard pile to each of them/
  );
  if (chosen) {
    const count = Number(chosen[1]);
    const steps = [
      {
        type: 'attachFromDiscard',
        energy: 'Basic Energy',
        target: `up to ${count} of your ${PARADOX_TAG_WORD[chosen[2]]} Pokémon`,
        count,
        distinctTargets: true,
        upTo: true,
      },
    ];
    const draw = lower.match(/if you attached any energy in this way, draw (\d+) cards?/);
    if (draw) steps.push({ type: 'draw', count: Number(draw[1]), requiresAttach: true });
    return steps;
  }
  const each = lower.match(
    /attach a basic energy card from your discard pile to each of your (ancient|future) pok[ée]mon/
  );
  if (each) {
    return [
      {
        type: 'attachFromDiscard',
        energy: 'Basic Energy',
        target: `each of your ${PARADOX_TAG_WORD[each[1]]} Pokémon`,
        each: true,
        distinctTargets: true,
      },
    ];
  }
  return null;
}

// "…from your discard pile to 1 of your {M} Pokémon" → "1 of your {M} Pokémon", in the casing
// rootMatchesTarget and the prompts use. Null when the text names no single target.
function printedAttachTarget(lower) {
  const m = lower.match(/from your discard pile to ((?:1 of your|your active)(?: [a-z0-9{}']+)*? pokémon(?: ex| v| vmax| vstar)?)(?=[.,]| and | in )/);
  if (!m) return null;
  return m[1]
    .replace(/\{([a-z])\}/g, (_, symbol) => `{${symbol.toUpperCase()}}`)
    .replace(/\bpokémon\b/g, 'Pokémon')
    .replace(/\b(active|benched|basic|stage|evolved|ancient|future|tera)\b/g, (word) => word[0].toUpperCase() + word.slice(1))
    .replace(/ (ex|v|vmax|vstar)$/, (suffix) => (suffix === ' ex' ? suffix : suffix.toUpperCase()));
}

function appendTrailingDraw(steps, lower) {
  // A trailing draw clause that wasn't consumed by the primary branch.
  // "draw cards until you have N" takes precedence over a bare "draw N".
  const until = lower.match(/draw\s+cards(?:\s+from\s+your\s+deck)?\s+until\s+you have\s+(\d+)\s+cards?/i);
  if (until) {
    steps.push({ type: 'drawUntil', target: { kind: 'fixed', n: Number(until[1]) } });
    return;
  }
  const m = lower.match(/(?:then\s+)?draw\s+(?:a|an|one|(\d+))\s+cards?\.?/i);
  if (m) {
    steps.push({ type: 'draw', count: m[1] ? Number(m[1]) : 1 });
  }
}

// "draw cards until you have N cards" / "…as many cards as your opponent" /
// "…N more card(s) than your opponent" as a target descriptor (design 035 slice 8).
function drawUntilTarget(text) {
  const more = text.match(/until you have\s+(\d+)\s+more cards? (?:in your hand )?than your opponent/);
  if (more) return { kind: 'opponentHandPlus', n: Number(more[1]) };
  if (/until you have (?:the same number of cards|as many cards) in your hand as your opponent/.test(text)) {
    return { kind: 'opponentHand' };
  }
  const fixed = text.match(/until you have\s+(\d+)\s+cards?/);
  return fixed ? { kind: 'fixed', n: Number(fixed[1]) } : null;
}

// The "…N cards in your hand instead / if <condition>" second clause: the target and
// the condition that must hold for it (Lillie, Grusha, Cynthia's Ambition, Ariana).
function drawUntilBonus(text) {
  const all = [...text.matchAll(/until you have\s+(\d+)\s+cards?/g)];
  if (all.length < 2) return null;
  let when = null;
  if (/if it[’']s your first turn/.test(text)) when = 'firstTurn';
  else if (/none of your pokémon have any energy attached/.test(text)) when = 'noEnergyAttached';
  else if (/knocked out during your opponent[’']s last turn/.test(text)) when = 'koedLastTurn';
  else if (/all of your pokémon in play are team rocket[’']s pokémon/.test(text)) when = 'teamRocketInPlay';
  if (!when) return null;
  return {
    target: { kind: 'fixed', n: Number(all[all.length - 1][1]) },
    when,
  };
}

const BASIC_OR_EVOLUTION_SEARCH_RE =
  /search your deck for up to\s+(\d+)\s+basic pok[ée]mon or\s+(\d+)\s+evolution pok[ée]mon/;
const EITHER_KIND_SEARCH_RE =
  /search your deck for (?:up to )?(\d+) ([^,.()]+?) or (?:up to )?(\d+) ([^,.()]+?)(?: \(except for ([^)]*)\))?(?=,|\.| and )/;

// "up to 2 Basic Pokémon or up to 2 basic Energy cards" (Sonia), "1 Basic Pokémon-EX or 3 Basic
// Pokémon (except for Pokémon-EX)" (Brigette): one branch, not a mixed pick. The "(except for …)"
// exclusion rides on the second alternative. Brock's Scouting keeps its own hand-only branch.
function parseEitherKindSearch(lower, destination, reveal) {
  if (BASIC_OR_EVOLUTION_SEARCH_RE.test(lower)) return null;
  const m = lower.match(EITHER_KIND_SEARCH_RE);
  if (!m) return null;
  const whatA = knownKindWhat(m[2]);
  const whatB = knownKindWhat(m[4]);
  if (!whatA || !whatB || whatA === 'card' || whatB === 'card') return null;
  const countA = Number(m[1]);
  const countB = Number(m[3]);
  const exclude = m[5] ? knownKindWhat(m[5]) : null;
  return {
    what: `${whatA} or ${whatB}`,
    count: Math.max(countA, countB),
    destination,
    upTo: true,
    alternatives: [
      { what: whatA, count: countA },
      { what: whatB, count: countB, ...(exclude ? { exclude } : {}) },
    ],
    ...(reveal ? { reveal: true } : {}),
  };
}

// "other than a Baby Pokémon card" (Dual Ball EXP 139), "(excluding Baby Pokémon)" (Lanette's Net
// Search): the kind minus Baby Pokémon (I220). Stripped before the kind is read.
const BABY_EXCLUSION_RE = /\s*(?:other than a baby pokémon card|\(excluding baby pokémon\))/;

// Printed markers a search kind may carry (I220): "up to 3 Basic Rapid Strike Pokémon" (Brawly),
// "up to 2 TAG TEAM cards" (Tag Call), "up to 2 {*} (Prism Star) cards" (Lisia). Read by
// matchesSearch through the card-markers table.
const SEARCH_MARKER_WORDS = {
  tera: 'Tera',
  'team plasma': 'Team Plasma',
  'single strike': 'Single Strike',
  'rapid strike': 'Rapid Strike',
  'fusion strike': 'Fusion Strike',
  'tag team': 'TAG TEAM',
  '{*} (prism star)': 'Prism Star',
};
const MARKER_SEARCH_RE = new RegExp(
  `search your deck for (?:an?|up to\\s+(\\d+))\\s+(basic\\s+)?(${Object.keys(SEARCH_MARKER_WORDS)
    .map((w) => w.replace(/[{}*()]/g, '\\$&'))
    .join('|')})\\s+(pokémon|supporter cards?|cards?)\\b`
);

function parseMarkerSearch(lower, destination, reveal) {
  const m = lower.match(MARKER_SEARCH_RE);
  if (!m) return null;
  const kind = m[4].startsWith('pokémon') ? 'Pokémon' : m[4].startsWith('supporter') ? 'Supporter' : 'card';
  return {
    what: `${m[2] ? 'Basic ' : ''}${SEARCH_MARKER_WORDS[m[3]]} ${kind}`,
    count: m[1] ? Number(m[1]) : 1,
    destination,
    ...(m[1] ? { upTo: true } : {}),
    ...(reveal ? { reveal: true } : {}),
  };
}

// Kinds that need more than a `what` word (I220): Traveling Salesman's two kinds, Friend Ball's
// "same type as 1 of your opponent's Pokémon", Lanette's Net Search's "different types".
function parseSpecialKindSearch(lower, destination, reveal) {
  const base = { destination, ...(reveal ? { reveal: true } : {}) };
  const tmOrTool = lower.match(/search your deck for (?:up to (\d+)|an?) technical machine and\/or pokémon tool cards?/);
  if (tmOrTool) {
    const counted = tmOrTool[1] ? { count: Number(tmOrTool[1]), upTo: true } : { count: 1 };
    return { what: 'Technical Machine or Pokémon Tool', ...counted, ...base };
  }
  if (
    /search your deck for a pokémon with the same type as 1 of your opponent's pokémon in play/.test(lower) ||
    /search your deck for a baby pokémon, basic pokémon, or evolution card of the same type \(color\)/.test(lower)
  ) {
    return { what: 'Pokémon', count: 1, sameTypeAsOpponent: true, ...base };
  }
  const differentTypes = lower.match(/search your deck for up to (\d+) different types of basic (pokémon|energy) cards/);
  if (differentTypes) {
    const what = differentTypes[2] === 'energy' ? 'Basic Energy' : 'Basic Pokémon';
    return { what, count: Number(differentTypes[1]), upTo: true, distinctTypes: true, ...base };
  }
  // Energy Search Pro (SSP 176): "any number of Basic Energy cards of different types" — one per
  // type, so the count is the number of Basic Energy types (ruling 2063).
  if (/search your deck for any number of basic energy cards of different types/.test(lower)) {
    return { what: 'Basic Energy', count: BASIC_ENERGY_TYPE_COUNT, upTo: true, distinctTypes: true, ...base };
  }
  return null;
}

// "a Basic {F} Energy card or a Basic {F} Pokémon" (Fighting Gong, Mega Evolution), "a {P}
// Energy card or a Basic {P} Pokémon" (Fog Crystal), "a Basic {G} Pokémon or a {G} Energy card"
// (Net Ball): both kinds keep their printed type. Untyped wordings return null.
const ENERGY_OR_POKEMON_PART = '((?:basic )?(?:\\{[a-z]\\} )?(?:energy card|pokémon))';
const ENERGY_OR_POKEMON_RE = new RegExp(
  `search your deck for an? ${ENERGY_OR_POKEMON_PART} or an? ${ENERGY_OR_POKEMON_PART}`
);

function typedEnergyOrPokemonWhat(lower) {
  const m = lower.match(ENERGY_OR_POKEMON_RE);
  if (!m || !/\{[a-z]\}/.test(m[1] + m[2])) return null;
  const label = (part) =>
    part
      .replace(/ card$/, '')
      .replace(/\{([a-z])\}/, (_, sym) => `{${sym.toUpperCase()}}`)
      .replace(/\bbasic\b/, 'Basic')
      .replace(/\benergy\b/, 'Energy')
      .replace(/\bpokémon\b/, 'Pokémon');
  return `${label(m[1])} or ${label(m[2])}`;
}

// Shared search-deck target parsing — used by the main search branch, coin-flip
// sub-clauses, and attack search (parseAttackSearchClause in damage-parser.mjs).
export function parseSearchDeckParams(lower) {
  if (!BABY_EXCLUSION_RE.test(lower)) return withPrintedOrList(parseSearchDeckKind(lower), lower);
  const stripped = lower.replace(BABY_EXCLUSION_RE, '');
  const params = withPrintedOrList(parseSearchDeckKind(stripped), stripped);
  return params.type ? params : { ...params, exclude: 'Baby Pokémon' };
}

// "a Stadium card or an Energy card", "a Supporter card, an Item card, or a Stadium card", "up
// to 2 Item or Supporter cards": one pool holding every listed kind. Null when the clause is not
// an or-list of kinds the matcher knows ("90 HP or less"), or when a kind carries its own count.
const OR_LIST_SEARCH_RE =
  /search your deck for (up to )?(\d+|an?) ([^.]+?)(?=, (?:reveal|show)|,? and (?:put|discard|reveal|show|shuffle|attach|switch)|\.)/;

function printedOrListSearch(lower) {
  const m = lower.match(OR_LIST_SEARCH_RE);
  if (!m || !/ or /.test(m[3])) return null;
  const kinds = m[3].split(/,? or |, /).map((item) => knownKindWhat(item.replace(/^an? /, '')));
  if (kinds.length < 2 || !kinds.every(Boolean) || kinds.includes('card')) return null;
  return { what: kinds.join(' or '), count: /^\d+$/.test(m[2]) ? Number(m[2]) : 1, upTo: Boolean(m[1]) };
}

const orKindCount = (what) => String(what).split(' or ').length;

// The branches of parseSearchDeckKind each read one printed wording, and several latch onto the
// first kind of an or-list. A printed or-list naming more kinds than the branch kept wins, so a
// reworded card ("and" → "or", a third kind added) needs no branch of its own.
function withPrintedOrList(params, lower) {
  if (params.type || params.alternatives || params.nameFilter) return params;
  const printed = printedOrListSearch(lower);
  if (!printed || orKindCount(params.what) >= orKindCount(printed.what)) return params;
  return {
    ...params,
    what: printed.what,
    count: printed.count,
    ...(printed.upTo ? { upTo: true } : {}),
  };
}

function parseSearchDeckKind(lower) {
  let what = 'card';
  let count = 1;
  let destination = 'hand';
  const reveal = /\breveal\b/.test(lower);
  if (
    /shuffle your deck,? (?:then|and) put (?:those cards|that card) on top of (?:it|your deck)/.test(lower) ||
    // customhb Stakataka GX Assembly Line GX: "Search your deck for 5 cards and put them on top of your deck
    // in any way you like. Shuffle your deck afterwards." — the rest is shuffled, the picks sit on top.
    /search your deck for [^.]*?\band put (?:it|them|those cards|that card) on top of your deck/.test(lower)
  ) {
    // Mallow, Ciphermaniac's Codebreaking, Reserved Ticket: the picks go back on top after the shuffle.
    destination = 'deckTop';
  } else if (
    lower.includes('onto your bench') ||
    lower.includes('put it onto your bench') ||
    lower.includes('put them onto your bench')
  ) {
    destination = 'bench';
  } else if (
    lower.includes('attach them to') ||
    lower.includes('attach them to 1') ||
    lower.includes('attach it to this pok') ||
    lower.includes('attach it to 1 of your') ||
    (lower.includes('attach') && lower.includes('energy') && lower.includes('to 1 of your'))
  ) {
    destination = 'attach';
  } else if (/search your deck for [^.]*\band discard (?:it|them)\b/.test(lower)) {
    // Brilliant Blender, Professor Burnet, Battle Compressor Team Flare Gear
    destination = 'discard';
  } else if (/search your deck for [^.]*\band put (?:it|them) in the lost zone\b/.test(lower)) {
    // Mew See Off (hgss4-97): "Search your deck for 1 Pokémon and put it in the Lost Zone."
    destination = 'lostZone';
  }

  // Techno Radar (design 058): "Search your deck for up to 2 Future Pokémon".
  const paradoxSearch = lower.match(
    /search your deck for (?:an?|up to\s+(\d+))\s+(ancient|future) pok[ée]mon\b/
  );
  if (paradoxSearch) {
    return {
      what: `${PARADOX_TAG_WORD[paradoxSearch[2]]} Pokémon`,
      count: paradoxSearch[1] ? Number(paradoxSearch[1]) : 1,
      destination,
      ...(paradoxSearch[1] ? { upTo: true } : {}),
      ...(reveal ? { reveal: true } : {}),
    };
  }

  // Summon Lightning: "any combination of 2 {L} Pokémon and Basic Energy" is N picks from one
  // pool holding both kinds, not the Energy kind alone.
  const searchCombo = lower.match(
    /search your deck for any combination of (\d+) ([^,.]+?)(?=,|\.| and put)/
  );
  if (searchCombo) {
    return {
      what: combinationDiscardWhat(searchCombo[2]),
      count: Number(searchCombo[1]),
      destination,
      upTo: true,
      ...(reveal ? { reveal: true } : {}),
    };
  }

  // Precious Trolley: "any number of Basic Pokémon … onto your Bench". The executor caps picks at
  // the open Bench slots, so a count of 5 (the full Bench) means "as many as fit".
  if (/search your deck for any number of basic pok[ée]mon\b/.test(lower) && destination === 'bench') {
    return { what: 'Basic Pokémon', count: 5, destination, upTo: true };
  }

  const marked = parseMarkerSearch(lower, destination, reveal) || parseSpecialKindSearch(lower, destination, reveal);
  if (marked) return marked;

  // "a X and a Y card" is one card of each kind, never two picks from one shared pool and
  // never the first kind alone (Arven, Colress's Tenacity, Hilda, Irida, Korrina, Piers,
  // Steven, Volkner, the Team Magma/Aqua Great Balls). Each stage is its own optional pick.
  const twoKinds = parseTwoKindSearch(lower);
  if (twoKinds) return twoKinds;
  const nameFiltered = parseNameFilteredSearch(lower, destination, reveal);
  if (nameFiltered) return nameFiltered;
  const eitherKind = parseEitherKindSearch(lower, destination, reveal);
  if (eitherKind) return eitherKind;
  if (lower.includes('basic pokémon, a stage 1 pokémon, and a stage 2 pokémon')) {
    return {
      type: 'searchDeckSequence',
      stages: [
        { what: 'Basic Pokémon', count: 1, destination: 'hand' },
        { what: 'Stage 1 Pokémon', count: 1, destination: 'hand' },
        { what: 'Stage 2 Pokémon', count: 1, destination: 'hand' },
      ],
    };
  }
  if (
    /search your deck for up to\s+(\d+)\s+([a-z][\w\s'\-.]+?)\s+and put them onto your bench/.test(
      lower,
    ) &&
    !lower.includes('basic pok')
  ) {
    const namedBenchMulti = lower.match(
      /search your deck for up to\s+(\d+)\s+([a-z][\w\s'\-.]+?)\s+and put them onto your bench/
    );
    return {
      what: namedBenchMulti[2].trim(),
      count: Number(namedBenchMulti[1]),
      destination: 'bench',
      upTo: true,
    };
  }
  if (
    /search your deck for an item card/.test(lower) &&
    !lower.includes('pokémon tool') &&
    lower.includes('into your hand')
  ) {
    return { what: 'Item', count: 1, destination: 'hand' };
  }
  if (/search your deck for a basic energy card/.test(lower) && lower.includes('into your hand')) {
    return { what: 'Basic Energy', count: 1, destination: 'hand' };
  }
  // Energy Search Pro (Surging Sparks): "any number of Basic Energy cards of different types";
  // 9 is every Basic Energy type, and distinctTypes keeps one of each.
  if (/search your deck for any number of basic energy cards of different types/.test(lower)) {
    return { what: 'Basic Energy', count: 9, destination: 'hand', upTo: true, reveal: true, distinctTypes: true };
  }
  // The Retreat Cost rides in `what`, so matchesSearch filters the deck on the server and in the
  // client picker alike. Feather Ball (Astral Radiance): "a Pokémon that has no Retreat Cost".
  if (/search your deck for a pokémon that has no retreat cost/.test(lower)) {
    return { what: 'Pokémon with no Retreat Cost', count: 1, destination: 'hand', reveal: true };
  }
  // Heavy Ball (Next Destinies, BREAKthrough): "a Pokémon with a Retreat Cost of 3 or more";
  // Poké Maniac: "up to 3 Pokémon that have a Retreat Cost of exactly 4".
  const retreatSearch = lower.match(
    /search your deck for (?:a|up to (\d+)) pokémon (?:with|that (?:has|have)) a retreat cost of (exactly \d+|\d+ or more)/
  );
  if (retreatSearch && lower.includes('into your hand')) {
    return {
      what: `Pokémon with a Retreat Cost of ${retreatSearch[2]}`,
      count: retreatSearch[1] ? Number(retreatSearch[1]) : 1,
      destination: 'hand',
      reveal: true,
      ...(retreatSearch[1] ? { upTo: true } : {}),
    };
  }
  // Love Ball (Twilight Masquerade): "a Pokémon with the same name as 1 of your opponent's
  // Pokémon in play".
  if (/search your deck for a pokémon with the same name as 1 of your opponent's pokémon in play/.test(lower)) {
    return { what: 'Pokémon', count: 1, destination: 'hand', reveal: true, sameNameAsOpponent: true };
  }
  // Crispin (Prismatic Evolutions 171): 1 pick goes to the hand, the other onto a Pokémon.
  const splitEnergy = lower.match(
    /search your deck for up to (\d+) basic energy cards of different types, reveal them, and put 1 of them into your hand\. attach the other to 1 of your pokémon/
  );
  if (splitEnergy) {
    return { what: 'Basic Energy', count: Number(splitEnergy[1]), destination: 'hand', upTo: true, reveal: true, distinctTypes: true, attachRest: true };
  }
  const basicEnergyHand = lower.match(/search your deck for up to\s+(\d+)\s+basic energy cards/);
  if (basicEnergyHand && lower.includes('into your hand')) {
    return { what: 'Basic Energy', count: Number(basicEnergyHand[1]), destination: 'hand', upTo: true };
  }

  // Word-form typed Energy ("a Lightning Energy card"). Checked before the
  // generic fallbacks so `what` keeps the type instead of collapsing to 'card'
  // (which would let every deck card match).
  if (!/\bor\b/.test(lower)) {
    const typedEnergy = lower.match(TYPED_ENERGY_SEARCH_RE);
    if (typedEnergy) {
      const type = WORD_POKEMON_TYPES[typedEnergy[1]];
      if (type) {
        const upToMatch = lower.match(/up to\s+(\d+)/);
        return {
          what: `Basic ${type} Energy`,
          count: upToMatch ? Number(upToMatch[1]) : 1,
          destination,
          ...(upToMatch ? { upTo: true } : {}),
          ...(reveal ? { reveal: true } : {}),
        };
      }
    }

    // Generic Energy with no type word ("an Energy card", "a Basic Energy
    // card", "a {L} Energy card"). Must precede the Pokémon fallback, which
    // otherwise latches onto a trailing "this Pokémon" and searches Pokémon.
    const genericEnergy = lower.match(
      /search your deck for (?:up to\s+(\d+)\s+)?(?:an?\s+)?(?:basic\s+)?(\{[a-z]\})?\s*energy/
    );
    if (genericEnergy) {
      const gSym = genericEnergy[2];
      // Lusamine (customhb): "attach them to your Ultra Beast Pokémon in any way you like" picks a
      // Pokémon per Energy, from the named group only.
      const attachClause =
        destination === 'attach' ? lower.match(/attach (?:them|it) to (your [^,.]*?pok[ée]mon)( in any way you like)?(?=[,.]|$)/) : null;
      return {
        ...(attachClause?.[1] && attachClause[1] !== 'your pokémon' ? { attachTarget: attachClause[1] } : {}),
        ...(attachClause?.[2] ? { attachEach: true } : {}),
        // "a {L} Energy card" is any Energy card of that type; only a printed "Basic" narrows it.
        what: gSym
          ? `${/\bbasic\b/.test(lower) ? 'Basic ' : ''}${gSym.toUpperCase()} Energy`
          : /\bbasic\b/.test(lower)
            ? 'Basic Energy'
            : 'Energy',
        count: genericEnergy[1] ? Number(genericEnergy[1]) : 1,
        destination,
        ...(genericEnergy[1] ? { upTo: true } : {}),
        ...(reveal ? { reveal: true } : {}),
      };
    }
  }

  const typedHpBench = lower.match(
    /search your deck for up to\s+(\d+)\s+\{([a-z])\}\s+pok[ée]mon(?:\s+cards?)?(?:\s+with\s+(\d+)\s+hp\s+or\s+less)?/
  );
  if (typedHpBench && lower.includes('onto your bench')) {
    const sym = typedHpBench[2].toUpperCase();
    const hp = typedHpBench[3];
    return {
      what: hp ? `Basic {${sym}} Pokémon ≤${hp} HP` : `Basic {${sym}} Pokémon`,
      count: Number(typedHpBench[1]),
      destination: 'bench',
      upTo: true,
    };
  }

  const pkmnHpHand = lower.match(
    /search your deck for (?:a|an|up to\s+(\d+))\s+pok[ée]mon(?:\s+cards?)?\s+with\s+(\d+)\s+hp\s+or\s+less/
  );
  if (pkmnHpHand && (lower.includes('into your hand') || lower.includes('put it into your hand') || lower.includes('put them into your hand'))) {
    const cnt = pkmnHpHand[1] ? Number(pkmnHpHand[1]) : 1;
    const hp = pkmnHpHand[2];
    return {
      what: `Pokémon ≤${hp} HP`,
      count: cnt,
      destination: 'hand',
      ...(pkmnHpHand[1] ? { upTo: true } : {}),
      ...(reveal ? { reveal: true } : {}),
    };
  }

  // "up to 2 Basic Pokémon or 1 Evolution Pokémon" (Brock's Scouting): one branch, not a mixed pick.
  const basicOrEvo = lower.match(BASIC_OR_EVOLUTION_SEARCH_RE);
  if (basicOrEvo && !lower.includes('onto your bench')) {
    return {
      what: 'Basic Pokémon or Evolution Pokémon',
      count: Math.max(Number(basicOrEvo[1]), Number(basicOrEvo[2])),
      destination: 'hand',
      upTo: true,
      alternatives: [
        { what: 'Basic Pokémon', count: Number(basicOrEvo[1]) },
        { what: 'Evolution Pokémon', count: Number(basicOrEvo[2]) },
      ],
      ...(reveal ? { reveal: true } : {}),
    };
  }

  // up to N Basic Pokémon → bench WITH an HP cap (Buddy-Buddy Poffin, etc.)
  const basicHpBench = lower.match(
    /search your deck for (?:up to\s+)?(\d+|an?)\s+basic pok[ée]mon(?:\s+cards?)?\s+with\s+(\d+)\s+hp\s+or\s+less/
  );
  if (basicHpBench && lower.includes('onto your bench')) {
    return {
      what: `Basic Pokémon ≤${basicHpBench[2]} HP`,
      count: /^\d+$/.test(basicHpBench[1]) ? Number(basicHpBench[1]) : 1,
      destination: 'bench',
      upTo: true,
    };
  }

  // up to N Basic Pokémon → bench, no HP cap (Call for Family on Pidgey, etc.)
  const basicBenchUpTo = lower.match(
    /search your deck for up to\s+(\d+)\s+basic pok[ée]mon\b/
  );
  if (basicBenchUpTo && lower.includes('onto your bench')) {
    return {
      what: 'Basic Pokémon',
      count: Number(basicBenchUpTo[1]),
      destination: 'bench',
      upTo: true,
    };
  }

  // exactly one Basic Pokémon → bench (Call for Family on many Basics)
  if (/search your deck for a basic pok[ée]mon\b/.test(lower) && lower.includes('onto your bench')) {
    return { what: 'Basic Pokémon', count: 1, destination: 'bench', upTo: false };
  }

  const typedPokemonWhat = typedPokemonSearchWhat(lower);
  if (/search your deck for (?:a|an)\s+pok[ée]mon-gx\b/.test(lower)) {
    what = 'Pokémon-GX';
  } else if (typedPokemonWhat) {
    what = typedPokemonWhat;
    const upToMatch = lower.match(/up to\s+(\d+)/);
    if (upToMatch) count = Number(upToMatch[1]);
  } else if (lower.includes('evolution team rocket')) what = "Evolution Team Rocket's Pokémon";
  else if (lower.includes('basic team rocket')) {
    what = "Basic Team Rocket's Pokémon";
    const m = lower.match(/up to\s+(\d+)/);
    if (m) count = Number(m[1]);
  } else if (lower.includes('mega evolution pokémon ex')) what = 'Mega Evolution Pokémon ex';
  else if (/search your deck for (?:an?|up to\s+(\d+))\s+evolution pok[ée]mon/i.test(lower) && !lower.includes('mega evolution')) {
    const evoMatch = lower.match(/search your deck for (?:an?|up to\s+(\d+))\s+evolution pok[ée]mon/i);
    what = 'Evolution Pokémon';
    if (evoMatch && evoMatch[1]) count = Number(evoMatch[1]);
  } else if (
    /pok[ée]mon (?:that (?:doesn't|does not|don't|do not) have a rule box|without a rule box)/i.test(lower) ||
    (/(?:doesn't|does not|don't|do not) have a rule box|without a rule box/i.test(lower) && /pok[ée]mon/i.test(lower))
  ) {
    const isBasic = /\bbasic\b/i.test(lower);
    what = isBasic ? 'Basic Pokémon without a Rule Box' : 'Pokémon without a Rule Box';
    const m = lower.match(/up to\s+(\d+)/);
    if (m) count = Number(m[1]);
  } else if (/search your deck for (?:an?|up to\s+\d+) (?:basic )?pok[ée]mon (?:with|that (?:has|have)) a rule box/i.test(lower)) {
    // Archaludon Bridge to Heaven (customhb-1320): "a Pokémon with a Rule Box" — search-match reads the filter.
    what = /search your deck for (?:an?|up to\s+\d+) basic /i.test(lower) ? 'Basic Pokémon with a Rule Box' : 'Pokémon with a Rule Box';
    const m = lower.match(/up to\s+(\d+)/);
    if (m) count = Number(m[1]);
  }
  else if (lower.includes('supporter card')) what = 'Supporter';
  else if (lower.includes('trainer card')) what = 'Trainer';
  // Energy before generic Pokémon fallback (Misty's Vitality, etc.)
  else if (/up to\s+(\d+)\s+basic\s+\{[a-z]\}\s+energy/.test(lower)) {
    const m = lower.match(/up to\s+(\d+)\s+basic\s+(\{[a-z]\})\s+energy/);
    return {
      what: `Basic ${m[2].toUpperCase()} Energy`,
      count: Number(m[1]),
      destination,
      upTo: true,
      ...(reveal ? { reveal: true } : {}),
    };
  } else if (/up to\s+(\d+)\s+basic\s+energy/.test(lower)) {
    const m = lower.match(/up to\s+(\d+)\s+basic\s+energy/);
    return {
      what: 'Basic Energy',
      count: Number(m[1]),
      destination,
      upTo: true,
      ...(reveal ? { reveal: true } : {}),
    };
  } else if (lower.includes('basic') && lower.includes('energy') && !/\bor\b/.test(lower)) {
    const typed = lower.match(/basic\s+(\{[a-z]\})\s+energy/);
    const countMatch = lower.match(/up to\s+(\d+)/);
    if (countMatch) count = Number(countMatch[1]);
    what = typed ? `Basic ${typed[1].toUpperCase()} Energy` : 'Basic Energy';
  } else if (/search your deck for up to\s+\d+\s+(?:\{\s*[a-z]\s*\}\s+)?pok[ée]mon\b/.test(lower)) {
    what = 'Pokémon';
    count = Number(lower.match(/search your deck for up to\s+(\d+)/)[1]);
  } else if (lower.includes('energy') && /\bor\b/.test(lower) && lower.includes('pokémon')) {
    what = typedEnergyOrPokemonWhat(lower) || 'Basic Energy or Basic Pokémon';
  } else if (lower.includes('pokémon')) what = 'Pokémon';

  // The printed count and kind of a plain search ("up to 2 Basic Pokémon", "3 Pokémon Tool
  // cards", "up to 2 Supporter and/or Stadium cards"). The branches above each read one
  // wording; every other wording collapsed to one card of a kind guessed from the whole text.
  const generic = lower.match(
    /search your deck for (up to )?(\d+|an?) ([^.]+?)(?=,|\.| and (?:put|discard|reveal|show|shuffle|attach|switch))/
  );
  if (generic) {
    if (/^\d+$/.test(generic[2])) count = Number(generic[2]);
    // A printed kind the matcher knows beats a kind guessed from words anywhere in the text;
    // it never replaces an or-list a branch above already read, nor narrows a kind to "card".
    const kind = printedKindWhat(generic[3]);
    const keepsBranch = kind === 'card' || what.includes(' or ');
    if (kind && (GUESSED_WHATS.has(what) || !keepsBranch)) what = kind;
  }

  return {
    what,
    count,
    destination,
    ...(/search your deck for up to\s+\d+/.test(lower) ? { upTo: true } : {}),
    ...(reveal ? { reveal: true } : {}),
  };
}

// The `what` values the fallbacks above guess from words anywhere in the text.
const GUESSED_WHATS = new Set(['card', 'Pokémon', 'Supporter', 'Trainer']);

// Old Rod (Neo Revelation 64, Dragon Frontiers 78): two heads recover one kind, two tails
// another, one head does nothing.
const BOTH_FLIPS_RECOVERY_RES = [
  /^flip 2 coins\. if both are heads, put (.+?) from your discard pile into your hand\. if both are tails, put (.+?) from your discard pile into your hand\.$/,
  /^flip 2 coins\. if both are heads, search your discard pile for (.+?), show it to your opponent, and put it into your hand\. if both are tails, search your discard pile for (.+?), show it to your opponent, and put it into your hand\.$/,
];

function parseBothFlipsRecovery(lower) {
  for (const re of BOTH_FLIPS_RECOVERY_RES) {
    const m = lower.match(re);
    if (!m) continue;
    const [heads, tails] = [m[1], m[2]].map((kind) => knownKindWhat(kind.replace(/^an? /, '')));
    if (!heads || !tails) return null;
    const recover = (what) => [{ type: 'recursion', what, count: 1, from: 'discard' }];
    return {
      type: 'coinFlip',
      count: 2,
      outcomes: [
        { headsExactly: 2, steps: recover(heads) },
        { headsExactly: 0, steps: recover(tails) },
      ],
    };
  }
  return null;
}

// "Flip a coin" / "Flip N coins": the count is read where a clause needs it.
const FLIPS_COINS_RE = /flip (?:a coin|\d+ coins)/;
// "Flip 2 coins. If both [of them] are heads" / "Flip 3 coins. If all of them are heads": every
// coin must be heads, so the step needs as many heads as coins.
const ALL_HEADS = 'flip (\\d+) coins\\. if (?:both|all)(?: of them)? are heads, ';

function parseCoinFlipStep(lower) {
  if (!FLIPS_COINS_RE.test(lower)) return null;

  // Tickling Machine — heads: the opponent's hand is set aside face down (returned at the
  // end of their next turn); tails: the turn ends immediately.
  if (/your opponent sets aside all the cards in (?:his or her|their) hand face down/.test(lower)) {
    return {
      type: 'coinFlip',
      heads: [{ type: 'opponentHandSetAside' }],
      tails: [{ type: 'turnEnds' }],
    };
  }

  // Minion of Team Rocket — both heads: return an opponent's Benched Pokémon and its
  // attached cards to their hand; otherwise the turn ends immediately.
  const allHeadsBounce = lower.match(new RegExp(`${ALL_HEADS}choose 1 of your opponent's bench`));
  if (allHeadsBounce) {
    return {
      type: 'coinFlip',
      count: Number(allHeadsBounce[1]),
      headsAtLeast: Number(allHeadsBounce[1]),
      heads: [{ type: 'returnPokemonToHand', side: 'opponent', keepAttached: true }],
      tails: [{ type: 'turnEnds' }],
    };
  }

  // Old PC — both heads: put any card from the discard pile into the hand.
  const allHeadsRecover = lower.match(new RegExp(`^${ALL_HEADS}put a card from your discard pile into your hand\\.$`));
  if (allHeadsRecover) {
    return {
      type: 'coinFlip',
      count: Number(allHeadsRecover[1]),
      headsAtLeast: Number(allHeadsRecover[1]),
      heads: [{ type: 'recursion', what: 'card', count: 1, from: 'discard' }],
      tails: [],
    };
  }

  const bothFlips = parseBothFlipsRecovery(lower);
  if (bothFlips) return bothFlips;

  const headsDraw = lower.match(/if heads,?\s+draw\s+(\d+)\s+cards?/);
  const tailsDraw = lower.match(/if tails,?\s+draw\s+(\d+)\s+cards?/);
  if (headsDraw && tailsDraw) {
    return {
      type: 'coinFlip',
      heads: { type: 'draw', count: Number(headsDraw[1]) },
      tails: { type: 'draw', count: Number(tailsDraw[1]) },
    };
  }

  // Dual Ball: "Flip 2 coins. For each heads, search your deck for a Basic Pokémon …".
  const perHeads = lower.match(/^flip (\d+) coins\. for each heads, search your deck for /);
  if (perHeads) {
    const search = parseSearchDeckParams(lower);
    const flips = Number(perHeads[1]);
    if (!search.type) {
      return {
        type: 'coinFlip',
        count: flips,
        outcomes: Array.from({ length: flips }, (_, i) => ({
          headsExactly: i + 1,
          steps: [{ type: 'searchDeck', ...search, count: i + 1, ...(i > 0 ? { upTo: true } : {}) }],
        })),
      };
    }
  }

  // Energy Coin (Black Bolt): "Flip 2 coins. If both of them are heads, search your deck …".
  const bothHeadsSearch = lower.match(new RegExp(`^${ALL_HEADS}(search your deck .+)$`));
  if (bothHeadsSearch) {
    return {
      type: 'coinFlip',
      count: Number(bothHeadsSearch[1]),
      headsAtLeast: Number(bothHeadsSearch[1]),
      heads: [{ type: 'searchDeck', ...parseSearchDeckParams(bothHeadsSearch[2]) }],
      tails: [],
    };
  }

  // Energy Sticker (151): "If heads, attach a Basic Energy card from your discard pile to 1 of
  // your Benched Pokémon."
  const headsAttach = lower.match(
    /if heads, attach an? basic (\{[a-z]\} )?energy card from your discard pile to (1 of your (?:benched )?(?:\{[a-z]\} )?pokémon)/
  );
  if (headsAttach) {
    const energy = headsAttach[1] ? `Basic ${headsAttach[1].trim().toUpperCase()} Energy` : 'Basic Energy';
    const target = headsAttach[2].replace('benched', 'Benched').replace('pokémon', 'Pokémon');
    return { type: 'coinFlip', heads: [{ type: 'attachFromDiscard', energy, target }], tails: [] };
  }

  if (lower.includes('search your deck')) {
    const headsMatch = lower.match(/if heads,?\s+(.+?)(?:\.\s*(?:if tails|then, shuffle)|$)/);
    const tailsMatch = lower.match(/if tails,?\s+(.+?)(?:\.\s*(?:then, shuffle)|$)/);
    let heads = null;
    let tails = null;
    if (headsMatch && headsMatch[1].includes('search')) {
      heads = { type: 'searchDeck', ...parseSearchDeckParams(headsMatch[1]) };
    }
    if (tailsMatch && tailsMatch[1].includes('search')) {
      tails = { type: 'searchDeck', ...parseSearchDeckParams(tailsMatch[1]) };
    }
    if (heads || tails) {
      return { type: 'coinFlip', heads, tails };
    }
  }

  // Energy Pickup — heads: attach a basic Energy from the discard pile
  if (/if heads, search your discard pile for a basic energy card and attach it/.test(lower)) {
    return { type: 'coinFlip', heads: [{ type: 'attachFromDiscard', energy: 'Basic Energy', target: '1 of your Pokémon' }], tails: [] };
  }
  // Super Rod — heads Evolution / tails Basic from the discard pile to hand
  if (/if heads, put an evolution card from your discard pile/.test(lower)) {
    return { type: 'coinFlip', heads: [{ type: 'recursion', what: 'Evolution', from: 'discard' }], tails: [{ type: 'recursion', what: 'Basic Pokémon', from: 'discard' }] };
  }
  // Good Rod — heads Pokémon / tails Trainer from discard to top of deck
  if (/if heads, search your discard pile for a pokémon/.test(lower)) {
    return { type: 'coinFlip', heads: [{ type: 'putDiscardOnTop', what: 'Pokémon' }], tails: [{ type: 'putDiscardOnTop', what: 'Trainer' }] };
  }
  // Heal Powder — heads: cure Special Conditions and remove 2 damage counters
  if (/if heads, your active pokémon is no longer asleep/.test(lower)) {
    return { type: 'coinFlip', heads: [{ type: 'clearStatus', target: 'yourActive' }, { type: 'healAmount', amount: 2, target: 'Active Pokémon' }], tails: [] };
  }

  // Homebrew Crushing Hammer (the user's scan, 2026-11-20): "Flip a coin. If heads, discard an
  // Energy from your opponent's Active Pokémon." Only the Active's Energy can go.
  if (/if heads,?\s+discard an energy from your opponent's active pokémon/.test(lower)) {
    return {
      type: 'coinFlip',
      heads: [{ type: 'discardEnergyFromOpponent', energy: 'any Energy', count: 1, scope: 'Active' }],
      tails: [],
    };
  }

  const headsEnergy = lower.match(/if heads,?\s+discard an energy from 1 of your opponent's pokémon/);
  if (headsEnergy) {
    return {
      type: 'coinFlip',
      heads: [{ type: 'discardEnergyFromOpponent', energy: 'any Energy', count: 1, scope: '1 Pokémon' }],
      tails: [],
    };
  }

  const headsDmg = lower.match(/if heads,?\s+put\s+(\d+)\s+damage counters? on 1 of your opponent's pok[ée]mon/);
  const tailsDmg = lower.match(/if tails,?\s+put\s+(\d+)\s+damage counters? on (?:your active pok[ée]mon|1 of your pok[ée]mon)/);
  if (headsDmg && tailsDmg) {
    return {
      type: 'coinFlip',
      heads: [{ type: 'damageCounters', count: Number(headsDmg[1]), target: "1 of your opponent's Pokémon" }],
      tails: [{ type: 'damageCounters', count: Number(tailsDmg[1]), target: 'your Active Pokémon' }],
    };
  }

  // Tropical Tidal Wave — heads/tails discard all Trainer cards in play
  if (/discard all trainer/.test(lower) && /if tails/.test(lower)) {
    const excludeSupporters = /excluding supporter cards\)? you have in play/.test(lower);
    return {
      type: 'coinFlip',
      heads: [{ type: 'discardAllTrainerInPlay', side: 'opponent', excludeSupporters: false }],
      tails: [{ type: 'discardAllTrainerInPlay', side: 'self', excludeSupporters }],
    };
  }

  // Heads-only legacy variants: discard an opponent's Energy, switch the
  // opponent, return one of your Pokémon to hand, or put the opponent's Active
  // to Sleep. (Crushing Hammer, Energy Removal 2, Pokémon Reversal, Super Scoop
  // Up, Sleep!)
  if (/if heads/.test(lower)) {
    // Hooligans Jim & Cas / The Rocket's Trap — random cards from the
    // opponent's hand shuffled into their deck.
    const randHand = lower.match(/choose\s+(\d+)\s+random cards? from your opponent'?s? hand/);
    if (randHand) {
      return { type: 'coinFlip', heads: [{ type: 'opponentHandShuffleDeck', count: Number(randHand[1]), what: 'card' }], tails: [] };
    }
    const upToRandHand = lower.match(/choose up to (\d+) cards? at random from your opponent'?s? hand/);
    if (upToRandHand) {
      return { type: 'coinFlip', heads: [{ type: 'opponentHandShuffleDeck', count: Number(upToRandHand[1]), upTo: true, what: 'card' }], tails: [] };
    }
    // Life Herb — clear Special Conditions and remove N damage counters.
    const lifeHerb = lower.match(/remove all special conditions and (\d+) damage counters/);
    if (lifeHerb) {
      return { type: 'coinFlip', heads: [{ type: 'healAmount', amount: Number(lifeHerb[1]), target: '1 of your pokémon', cure: true }], tails: [] };
    }
    if (/choose 1 energy card attached to 1 of your opponent's pok[ée]mon and discard/.test(lower)) {
      return {
        type: 'coinFlip',
        heads: [{ type: 'discardEnergyFromOpponent', energy: 'any Energy', count: 1, scope: '1 Pokémon' }],
        tails: [],
      };
    }
    if (/discard an energy/.test(lower) && /opponent's pok[ée]mon/.test(lower)) {
      return {
        type: 'coinFlip',
        heads: [{ type: 'discardEnergyFromOpponent', energy: 'any Energy', count: 1, scope: '1 Pokémon' }],
        tails: [],
      };
    }
    if (/your opponent switches 1 of (?:his or her|their) active/.test(lower)) {
      return { type: 'coinFlip', heads: [{ type: 'switchOpponentOut' }], tails: [] };
    }
    if (/switch (?:it|that pok[ée]mon) with (?:your opponent's active|the defending pok[ée]mon)/.test(lower) ||
        (/choose 1 of your opponent's benched pok[ée]mon/.test(lower) && /switch/.test(lower))) {
      return { type: 'coinFlip', heads: [{ type: 'switchOpponent' }], tails: [] };
    }
    if (/put a card (?:in|from) your discard pile on top of your deck/.test(lower)) {
      return { type: 'coinFlip', heads: [{ type: 'putDiscardOnTop', what: 'card' }], tails: [] };
    }
    if (/return 1 of your pok[ée]mon/.test(lower) || /put 1 of your pok[ée]mon/.test(lower)) {
      const keepAttached = /(?:all attached cards|all cards attached)[^.]*?(?:into|to) your hand/.test(lower) ||
        lower.includes('and all attached cards');
      return { type: 'coinFlip', heads: [{ type: 'returnPokemonToHand', keepAttached }], tails: [] };
    }
    if (/defending pok[ée]mon is now asleep/.test(lower) || /opponent's active pok[ée]mon is now asleep/.test(lower)) {
      return {
        type: 'coinFlip',
        heads: [{ type: 'applyStatus', target: 'opponentActive', conditions: ['Asleep'] }],
        tails: [],
      };
    }
  }

  return null;
}

const PLAY_STAGE_WORDS = { basic: 'Basic', 'stage 1': 'Stage 1', 'stage 2': 'Stage 2' };

// Card-printed "only if …" / "you can't play this card if …" restrictions, as one condition
// string evaluated by trainer-play-conditions.mjs. Hand counts include the Trainer itself.
// "You can play this card only if you took it as a face-down Prize card, before you put it into
// your hand." (Greedy Dice, Steam Siege; Dream Ball, Evolving Skies)
export const FROM_PRIZE_PLAY_RE = /you can play this card only if you took it as a face-down prize card, before you put it into your hand\.\s*/;

function parsePlayCondition(lower) {
  if (FROM_PRIZE_PLAY_RE.test(lower)) return 'fromPrizeOnly';
  const oppPrizes = lower.match(/only if your opponent has\s+(\d+)\s+or fewer prize cards remaining/);
  if (oppPrizes) return `opponentPrizes<=${oppPrizes[1]}`;
  const exactPrizes = lower.match(/only if your opponent has exactly\s+(\d+)(?:\s+or\s+(\d+))?\s+prize cards remaining/);
  if (exactPrizes) return `opponentPrizes==${[exactPrizes[1], exactPrizes[2]].filter(Boolean).join('|')}`;
  if (/only if you have more prize cards (?:remaining|left) than your opponent/.test(lower) ||
    /only if your opponent has fewer (?:remaining )?prize cards (?:remaining |left )?than you/.test(lower)) {
    return 'morePrizesThanOpponent';
  }
  const lostZone = lower.match(/only if you have\s+(\d+)\s+or more cards in the lost zone/);
  if (lostZone) return `lostZone>=${lostZone[1]}`;
  if (lower.includes('only if there is any stadium card in play')) return 'stadiumInPlay';
  // Switch Raft (sm7.5-62): "Switch your Active {W} Pokémon with 1 of your Benched Pokémon."
  const switchActiveType = lower.match(/^switch your active \{([a-z])\} pokémon with 1 of your benched pokémon/);
  if (switchActiveType) return `activeType=${switchActiveType[1].toUpperCase()}`;
  // Switch Cart (Astral Radiance 154): "Switch your Active Basic Pokémon with 1 of your Benched Pokémon."
  if (/^switch your active basic pokémon with 1 of your benched pokémon/.test(lower)) return 'activeStage=Basic';
  // Cyrus Prism Star: "only if your Active Pokémon is a {W} or {M} Pokémon."
  const ownActiveTypes = lower.match(
    /only if your active pokémon is a (?:\{([a-z])\} or )?\{([a-z])\} pokémon/
  );
  if (ownActiveTypes) {
    const symbols = [ownActiveTypes[1], ownActiveTypes[2]]
      .filter(Boolean)
      .map((s) => s.toUpperCase());
    return `activeType=${[...new Set(symbols)].join('|')}`;
  }
  const oppStage = lower.match(/only if your opponent's active pokémon is a (basic|stage 1|stage 2) pokémon/);
  if (oppStage) return `opponentActiveStage=${PLAY_STAGE_WORDS[oppStage[1]]}`;
  if (lower.includes("only if your opponent's active pokémon is poisoned")) return 'opponentActivePoisoned';
  const koed = lower.match(
    /only if (?:any of your|1 of your) (\{[a-z]\} |team rocket's )?pokémon (?:were|was) knocked out during your opponent's last turn/
  );
  if (koed) {
    const qualifier = (koed[1] || '').trim();
    if (!qualifier) return 'koedLastTurn';
    const symbol = qualifier.match(/^\{([a-z])\}$/);
    return symbol ? `koedLastTurn:type=${symbol[1]}` : `koedLastTurn:name=${qualifier}`;
  }
  // Cross Switcher: "You must play 2 Cross Switcher cards at once."
  const copies = lower.match(/you must play (\d+) [^.]+? cards at once/);
  if (copies) return `copiesInHand>=${copies[1]}`;
  if (/only when it is the last card in your hand/.test(lower)) return 'lastCardInHand';
  if (/can't play this card if you have any cards in your hand other than/.test(lower)) return 'onlyCopiesInHand';
  const fewerOthers = lower.match(/only if you have\s+(\d+)\s+or fewer other cards in your hand/);
  if (fewerOthers) return `handCount<=${Number(fewerOthers[1]) + 1}`;
  const tooMany = lower.match(/if you have\s+(\d+)\s+or more cards (?:\(including this one\) )?in your hand(?: \(including this one\))?, you can't play this card/)
    || lower.match(/can't play this card if you have\s+(\d+)\s+or more cards in your hand/);
  if (tooMany) return `handCount<=${Number(tooMany[1]) - 1}`;
  const moreThan = lower.match(/if you have more than\s+(\d+)\s+cards (?:\(including this one\) )?in your hand, you can't play this card/);
  if (moreThan) return `handCount<=${moreThan[1]}`;
  if (
    /if you have no other cards in your hand, you can't (?:use|play) this card/.test(lower) ||
    /if this is the only card in your hand, you can't play this card/.test(lower)
  ) {
    return 'handCount>=2';
  }
  if (/only if you go second, and only (?:during|on) your first turn/.test(lower)) return 'secondPlayerFirstTurn';
  if (/can use this card only during your first turn/.test(lower)) return 'firstTurnOnly';
  if (lower.includes("can't use this card during your first turn")) return 'notFirstTurn';
  return null;
}

/**
 * "… Your turn ends." as the card's closing sentence (Café Master, Kiawe, Rotom Bike, …).
 * Coin-conditional endings ("If tails, your turn ends immediately") are not this.
 */
export function trainerEndsTurn(card) {
  const text = cardPrintedText(card).trim();
  return /(?:^|[.!)]\s+)your turn ends\.$/i.test(text);
}

// "You can use this card during your first turn or on a Pokémon that was put into play this turn."
// (Wally, Boost Shake, Dusk Stone) and Salvatore's "on a Pokémon you put down when you were setting
// up to play or on a Pokémon that was put into play this turn": the card's own evolution timing.
const PRINTED_EVOLVE_TIMING_RE =
  /you can use this card (?:during your first turn|on a pokémon you put down when you were setting up to play) or on a pokémon that was put into play this turn/;

// The printed limits on the Pokémon a returnPokemonToHand Trainer may pick: Acerola / Cheren's Care
// "that has any damage counters on it", Cheren's Care "{C} Pokémon", Penny "Basic Pokémon",
// Scoop Up Net "that isn't a Pokémon V or a Pokémon-GX", Poké Turn "Pokémon SP".
function returnPokemonLimits(lower) {
  const limits = {};
  const typed = /^(?:put|return) 1 of your \{([a-z])\} pokémon/.exec(lower);
  if (typed) limits.pokemonType = typed[1];
  if (/^(?:put|return) 1 of your basic pokémon/.test(lower)) limits.basicOnly = true;
  if (/pokémon that has any damage counters on it/.test(lower)) limits.damagedOnly = true;
  if (/that isn['’]t a pokémon v or a pokémon-gx/.test(lower)) limits.excludeVGx = true;
  if (/^(?:put|return) 1 of your pokémon sp\b/.test(lower)) limits.spOnly = true;
  return limits;
}

// Chairman Rose (customhb-1174, set.json record from cardback): an Energy hand-discard cost, a named
// Stadium searched into play, then a named Pokémon searched onto the Bench with one shuffle at the end.
const STADIUM_THEN_BENCH_SEARCH_RE =
  /^you can use this card only if you discard (\d+) energy cards? from your hand\.\s*search your deck for an? stadium(?: card)? named "([^"]+)" and put it into play\.\s*search your deck for an? ([^.]+?) and put it onto your bench\.\s*then, shuffle your deck\.?$/;

function parseStadiumThenBenchSearch(lower) {
  const m = lower.match(STADIUM_THEN_BENCH_SEARCH_RE);
  if (!m) return null;
  return [
    { type: 'discardCost', count: Number(m[1]), energyOnly: true },
    { type: 'searchStadiumIntoPlay', nameFilter: titleCaseKind(m[2].trim()) },
    { type: 'searchDeck', what: 'Pokémon', count: 1, destination: 'bench', nameFilter: titleCaseKind(m[3].trim()) },
  ];
}

// Max Revive (customcheck-001, set.json record from cardback): an optional hand-discard cost, then any
// Pokémon in the discard pile that was Knocked Out (not a Basic only) goes onto the Bench. The closing
// "can't be put into your hand or your deck from your discard pile" bar is read off the card by
// discard-recovery.mjs, so it adds no step. `destination: 'bench'` lets the play check refuse a full Bench.
const KNOCKED_OUT_REVIVE_RE =
  /^(?:you (?:may|can) (?:only )?(?:play|use) this card (?:only )?if you discard (\d+) (?:other )?cards? from your hand\.\s*)?put (?:1|a|an) pok[ée]mon (?:in|from) your discard pile that was knocked out onto your bench\.?(?:\s*this card can't be put into your hand or (?:your )?deck from your discard pile\.?)?$/;

function parseKnockedOutRevive(lower) {
  const m = lower.trim().match(KNOCKED_OUT_REVIVE_RE);
  if (!m) return null;
  const steps = [{ type: 'reviveFromDiscard', what: 'Pokémon', side: 'own', knockedOut: true, destination: 'bench' }];
  if (m[1]) steps.unshift({ type: 'discardCost', count: Number(m[1]) });
  return steps;
}

export function parseTrainerEffect(text = '') {
  const lower = rewriteLegacyTrainerWording(normalizeText(text));
  const stadiumThenBench = parseStadiumThenBenchSearch(lower);
  if (stadiumThenBench) return { steps: stadiumThenBench, recognizable: true };
  const knockedOutRevive = parseKnockedOutRevive(lower);
  if (knockedOutRevive) return { steps: knockedOutRevive, recognizable: true };
  // Fossil Items: the "play as a Basic Pokémon" clause is the whole effect; legacy wordings
  // ("Play Skull Fossil as if it were a Colorless Basic Pokémon … Poké-BODY") would otherwise
  // fall into the passive or search branches.
  const fossil = parseFossilPlay(lower);
  if (fossil) {
    return { steps: [{ type: 'fossilItem', ...(fossil.hp ? { hp: fossil.hp } : {}) }], recognizable: true };
  }
  // Rotom Dex—Poké Finder Mode (sm3-122): nothing is taken; the cards go back or are shuffled in.
  const lookBack = lower.match(/^look at the top (\d+) cards of your deck and put them back in any order or shuffle them into your deck\.?$/);
  if (lookBack) return { steps: [{ type: 'rearrangeTop', count: Number(lookBack[1]), orShuffle: true }], recognizable: true };
  // customhb Psychic's Third Eye (set.json record customhb-1168, from cardback): "Draw a card for
  // each card you put in the Lost Zone." — every card in this player's Lost Zone (the user's ruling).
  const perLostZone = lower.match(/^draw (\d+|an?) cards? for each card you put in the lost zone\.?$/);
  if (perLostZone) {
    const count = /^\d+$/.test(perLostZone[1]) ? Number(perLostZone[1]) : 1;
    return { steps: [{ type: 'draw', count, perLostZone: true }], recognizable: true };
  }
  // customhb Norman (set.json record customhb-739, from cardback): "Draw 2 cards. If your opponent's
  // Active Pokémon has a Rule Box, draw 2 more cards."
  const ruleBoxDraw = lower.match(
    /^draw (\d+) cards?\. if your opponent's active pokémon has a rule box, draw (\d+) more cards?\.?$/
  );
  if (ruleBoxDraw) {
    return {
      steps: [
        { type: 'draw', count: Number(ruleBoxDraw[1]) },
        { type: 'draw', count: Number(ruleBoxDraw[2]), opponentActiveRuleBox: true },
      ],
      recognizable: true,
    };
  }
  const fossilSearch = parseNamedFossilSearch(lower);
  if (fossilSearch) return { steps: [fossilSearch], recognizable: true };
  const playCondition = parsePlayCondition(lower);
  const result = parseTrainerSteps(lower);
  const leadingCost = result.recognizable && !result.steps.some((s) => s.type === 'discardCost') ? leadingTrainerCost(lower) : null;
  if (leadingCost) result.steps.unshift(leadingCost);
  // The other copies played together go to the discard pile with this one (Cross Switcher).
  const copies = playCondition?.match(/^copiesInHand>=(\d+)$/);
  if (copies && result.recognizable) result.steps.unshift({ type: 'playCopies', count: Number(copies[1]) - 1 });
  // Wally's "during your first turn" is evolution timing only: it does not lift the rule that
  // the player going first can't play a Supporter (compendium 1498).
  if (/if you go first, you may (?:use|play) this card during your first turn/.test(lower)) {
    result.turnOnePermission = true;
  }
  // A leading "Draw N cards." is its own effect whatever branch reads the rest (Daisy's Help,
  // Ryme, Roark). A branch that already drew, or draws as part of a bigger step, keeps its own.
  const leadingDraw = lower.match(/^draw (\d+|an?) cards?\./);
  if (leadingDraw && result.recognizable && !result.steps.some((s) => /draw/i.test(s.type))) {
    result.steps.unshift({ type: 'draw', count: /^\d+$/.test(leadingDraw[1]) ? Number(leadingDraw[1]) : 1 });
  }
  // Switch Raft (sm7.5-62): "If you do, heal 30 damage from the Pokémon you moved to your Bench."
  if (/if you do, heal \d+ damage from the pokémon you moved to your bench/.test(lower)) {
    result.steps = result.steps.map((s) => (s.type === 'healAmount' ? { ...s, target: 'switchedOut' } : s));
  }
  // Blaine's Last Stand (sm7.5-58): "Draw 2 cards for each {R} Pokémon you have in play."
  const perType = lower.match(/draw (\d+) cards? for each \{([a-z])\} pokémon you have in play/);
  if (perType) {
    result.steps = result.steps.map((s) => (s.type === 'draw' ? { ...s, count: Number(perType[1]), perOwnType: perType[2] } : s));
  }
  if (result.recognizable && Array.isArray(result.steps)) {
    markSameNameSearch(result.steps, lower);
    markDependentLastStep(result.steps, lower);
  }
  return playCondition ? { ...result, playCondition } : result;
}

// Repeat Ball (corpus Primal Clash 136): "a Pokémon with the same name as 1 of your Pokémon in play".
function markSameNameSearch(steps, lower) {
  if (!/with the same name as 1 of your pokémon in play/.test(lower)) return;
  for (const step of steps) {
    if (step.type === 'searchDeck') step.sameNameInPlay = true;
  }
}

const TRAILING_SHUFFLE_RE = /^(?:then, )?shuffle your deck(?: afterward)?\.?$/;
const DEPENDENT_CLAUSE_RE = /^if you (?:do\b|[^.,]*\bin this way\b)/;
const PAID_STEP_TYPES = new Set(['discardCost', 'optionalDiscardCost', 'playCopies']);

// Design 075 slice 14: the last effect step of a card whose last sentence opens with
// "If you do" / "If you … in this way" depends on the step before it (Ultra Ball's search
// on its discard, Single Strike Style Mustard's draw on its search). Only the final
// sentence is read, so a mid-text clause never marks a later, independent step.
function markDependentLastStep(steps, lower) {
  const sentences = lower
    .replace(/\([^)]*\)/g, ' ')
    .split(/(?<=\.)\s+/)
    .map((sentence) => sentence.trim())
    .filter((sentence) => sentence && !TRAILING_SHUFFLE_RE.test(sentence));
  if (!DEPENDENT_CLAUSE_RE.test(sentences.at(-1) || '')) return;
  const last = steps.at(-1);
  if (steps.length < 2 || !last || PAID_STEP_TYPES.has(last.type)) return;
  // A branch that already recorded the dependency (requiresAttach, requiresHandCost, …) keeps its own marker.
  if (Object.keys(last).some((key) => key.startsWith('requires'))) return;
  last.requiresPrevious = true;
}

// Costs printed in the first sentence are not part of every branch's parse, so
// lift them out in one wrapper:
//   "Discard N [other] cards from your hand."        (Sophocles, Plumeria, …)
//   "Discard N {X} Energy cards from your hand."     (Crasher Wake, Molayne, …)
// Only a leading, non-optional sentence counts — a later "discard" is an effect,
// not a cost, and "you may discard …" is optional (that needs a decline path).
// Branches that already emitted a discardCost win (no duplicates).
function appendLeadingHandDiscardCost(steps, lower) {
  if (steps.some((s) => s.type === 'discardCost')) return;
  const first = (lower.split('.')[0] || '').trim();
  const discardAt = first.indexOf('discard');
  if (discardAt < 0) return;
  if (/\bmay\b/.test(first.slice(0, discardAt))) return;
  const typed = first.match(/discard (\d+) \{([a-z])\} energy cards? from your hand/);
  if (typed) {
    const type = SYMBOL_TO_TYPE[typed[2]];
    steps.unshift({
      type: 'discardCost',
      count: Number(typed[1]),
      energyOnly: true,
      basicOnly: true,
      ...(type ? { energyTypes: [type] } : {}),
    });
    return;
  }
  const plain = first.match(/discard (\d+) (?:other )?cards from your hand/);
  if (plain) steps.unshift({ type: 'discardCost', count: Number(plain[1]) });
}

// Primary switches some branches parse past (Switch Raft and Switch Cart parse only their heal;
// Mallow & Lana already emits switchOwn). A "Choose 1:" card must NOT get this:
// its switch is an alternative mode, not a follow-up (Tate & Liza).
function appendMissingOwnSwitch(steps, lower) {
  if (steps.some((s) => s.type === 'switchOwn')) return;
  if (/\bchoose 1\b/.test(lower)) return;
  if (!/switch your active (?:\{[a-z]\} |basic )?pokémon with 1 of your benched pokémon/.test(lower)) return;
  steps.unshift({ type: 'switchOwn' });
}

// "Choose 1:" / "Choose 1 or both:" cards (Kieran, Klara, Judge Whistle, …). Modes are the
// printed bullets, or — where the corpus dropped them — the sentences, a "Then, …" sentence
// belonging to the mode before it. Ingo & Emmet first looks at the top card.
const CHOOSE_MODES_RE = /^\s*(look at the top card of your deck, and then )?choose 1( or both)?:\s*/;

function splitModeTexts(body) {
  if (body.includes('•')) return body.split('•').map((s) => s.trim()).filter(Boolean);
  const modes = [];
  for (const sentence of body.split(/(?<=\.)\s+/).map((s) => s.trim()).filter(Boolean)) {
    if (modes.length > 0 && /^then[, ]/.test(sentence)) modes[modes.length - 1] += ` ${sentence}`;
    else modes.push(sentence);
  }
  return modes;
}

// The corpus text is lowercased for matching; restore the casing the picker shows.
function modeLabel(text) {
  const label = text
    .replace(/\.$/, '')
    .replace(/\bpokémon\b/g, 'Pokémon')
    .replace(/\benergy\b/g, 'Energy')
    .replace(/\{([a-z])\}/g, (_, letter) => `{${letter.toUpperCase()}}`);
  return label.charAt(0).toUpperCase() + label.slice(1);
}

function parseModeSteps(text) {
  if (/^during this turn,.*\bmore damage\b/.test(text)) {
    const bonus = parseTurnDamageBonus(text);
    return bonus ? { steps: [{ type: 'turnDamageBonusTrainer', bonus }], recognizable: true } : null;
  }
  const plainDraw = text.match(/^draw (\d+|an?) cards?\.?$/);
  if (plainDraw) return { steps: [{ type: 'draw', count: /^\d+$/.test(plainDraw[1]) ? Number(plainDraw[1]) : 1 }], recognizable: true };
  return parseTrainerSteps(text);
}

function parseChooseModes(lower) {
  const head = lower.match(CHOOSE_MODES_RE);
  if (!head) return null;
  const modeTexts = splitModeTexts(lower.slice(head[0].length));
  const unrecognized = { steps: [], recognizable: false };
  if (modeTexts.length < 2) return unrecognized;
  const modes = [];
  for (const text of modeTexts) {
    const parsed = parseModeSteps(text);
    if (!parsed?.recognizable || !Array.isArray(parsed.steps) || parsed.steps.length === 0) return unrecognized;
    if (parsed.steps.some((s) => s.type === 'passive')) return unrecognized;
    modes.push({ label: modeLabel(text), steps: parsed.steps });
  }
  const steps = [{ type: 'chooseMode', max: head[2] ? 2 : 1, modes }];
  if (head[1]) steps.unshift({ type: 'lookAtTop', count: 1, lookOnly: true });
  return { steps, recognizable: true };
}

// "When you play this card, you may discard N other cards from your hand. If you do, <bonus>."
// (Guzma & Hala, Red & Blue, Sabrina & Brycen, …): the discard is paid up front and optional;
// the bonus steps carry `requiresHandCost` so they run only when it was paid. The main effect
// is the text before the sentence.
const OPTIONAL_HAND_COST_RE =
  /\s*when you play this card, you may discard (\d+) other cards? from your hand\.\s*if you do,\s*(.*)$/;

function splitOptionalHandCost(lower) {
  const m = lower.match(OPTIONAL_HAND_COST_RE);
  if (!m) return null;
  return { main: lower.slice(0, m.index).trim(), count: Number(m[1]), tail: m[2].trim() };
}

// The bonus after "If you do,". Only the printed wordings below are understood; any other
// bonus yields no steps, so its card keeps just the main effect and the optional discard.
function parseOptionalCostBonus(tail) {
  const attach = tail.match(/^search your deck for up to (\d+) basic energy cards and attach them to the pokémon you evolved in this way\.?$/);
  if (attach) {
    return [
      { type: 'searchDeck', what: 'Basic Energy', count: Number(attach[1]), destination: 'attach', upTo: true, attachTarget: 'evolved' },
    ];
  }
  const also = tail.match(/^you may also search for (.+?) in this way\.?$/);
  // Sabrina & Brycen (SM246): "up to 3 Pokémon of different types".
  const distinctTypes = also && also[1].match(/^up to (\d+) pokémon of different types$/);
  if (distinctTypes) {
    return [
      { type: 'searchDeck', what: 'Pokémon', count: Number(distinctTypes[1]), destination: 'hand', upTo: true, reveal: true, distinctTypes: true },
    ];
  }
  const search = also && parseTwoKindSearch(`search your deck for ${also[1]},`);
  if (search) return [search];
  // Mallow & Lana (CEC 198/231): the Pokémon the main effect's own switch benched.
  const heal = tail.match(/^heal (\d+) damage from the pokémon you moved to your bench\.?$/);
  if (heal) return [{ type: 'healAmount', amount: Number(heal[1]), target: 'switchedOut' }];
  // Bellelba & Brycen-Man (CEC 186): "each player discards their Benched Pokémon until they have 3
  // Benched Pokémon. Your opponent discards first."
  const benchCut = tail.match(/^each player discards their benched pokémon until they have (\d+) benched pokémon\. your opponent discards first\.?$/);
  if (benchCut) return [{ type: 'eachPlayerDiscardBenchUntil', count: Number(benchCut[1]), opponentFirst: true }];
  // Misty & Lorelei (CEC 199): a spent GX attack does not stop that type's GX attacks this turn.
  const gxReuse = tail.match(/^during this turn, your \{([a-z])\} pokémon can use their gx attacks even if you have used your gx attack\.?$/);
  const gxReuseType = gxReuse && SYMBOL_TO_TYPE[gxReuse[1]];
  if (gxReuseType) return [{ type: 'gxReuseTurn', pokemonType: gxReuseType }];
  return [];
}

function applyOptionalHandCost(steps, optional) {
  const bonus = parseOptionalCostBonus(optional.tail);
  if (bonus.length === 0) return;
  steps.unshift({ type: 'optionalDiscardCost', count: optional.count });
  for (const step of bonus) steps.push({ ...step, requiresHandCost: true });
}

// "If you go second and it's your first turn, search for N X instead of 1." (Jasmine, Energy
// Spinner): the searchDeck count the executor uses on the second player's first turn.
const GOING_SECOND_SEARCH_RE = /if you go second and it's your first turn, search for (?:up to )?(\d+) [^.]*? instead of (?:1|a)\b/;

function applyGoingSecondCount(steps, lower) {
  const m = lower.match(GOING_SECOND_SEARCH_RE);
  const search = m && steps.find((s) => s.type === 'searchDeck');
  if (search) search.countIf = { goingSecondFirstTurn: Number(m[1]) };
}

function parseTrainerSteps(lower) {
  const timed = parseTimedTrainerEffect(lower);
  if (timed) return timed;
  const chosen = parseChooseModes(lower);
  if (chosen) return chosen;
  const optional = splitOptionalHandCost(lower);
  const main = optional ? optional.main : lower;
  const result = parseTrainerStepsInner(main);
  if (result?.recognizable && Array.isArray(result.steps) && result.steps.length > 0) {
    appendLeadingHandDiscardCost(result.steps, main);
    appendMissingOwnSwitch(result.steps, main);
    prependWholeHandDiscard(result.steps, main);
    applyGoingSecondCount(result.steps, main);
    if (optional) applyOptionalHandCost(result.steps, optional);
  }
  return result;
}

// Attackers a "by your opponent's Pokémon …" shield may name: the `attackerFilter` an attack marker reads.
const SHIELD_ATTACKERS = { 'pokémon ex': { any: ['ex'] }, 'rule box pokémon': { any: ['ruleBox'] } };

// Supporters whose whole effect is a window on a later turn, after the "You can use this card only if …"
// sentence (Acerola's Mischief, Roxie's Performance, Briar). Null when the text is anything else.
function parseTimedTrainerEffect(lower) {
  const text = lower.replace(/\s+/g, ' ').trim().replace(/^you can use this card only if [^.]*\.\s*/, '');
  const shield = text.match(
    /^choose 1 of your pokémon in play\. during your opponent's next turn, prevent all damage from and effects of attacks done to that pokémon by your opponent's (pokémon ex|rule box pokémon)\.$/
  );
  if (shield) {
    return { steps: [{ type: 'shieldOwnPokemon', attackerFilter: SHIELD_ATTACKERS[shield[1]] }], recognizable: true };
  }
  if (/^during your opponent's next turn, their poisoned pokémon can't retreat\.(?: \(this includes newly poisoned pokémon\.\))?$/.test(text)) {
    return { steps: [{ type: 'poisonedCannotRetreat' }], recognizable: true };
  }
  if (
    /^during this turn, if your opponent's active pokémon is knocked out by damage from an attack used by your tera pokémon, take 1 more prize card\.$/.test(
      text
    )
  ) {
    return { steps: [{ type: 'turnKoPrizeBonus' }], recognizable: true };
  }
  // Team Galactic Grunts (customhb-1169, from dp2-115).
  if (
    /^for the rest of this turn, any pokémon that are knocked out are moved to the lost zone along with all cards attached to them\.$/.test(
      text
    )
  ) {
    return { steps: [{ type: 'turnKoLostZone' }], recognizable: true };
  }
  return null;
}

// Peony, Larry's Skill: the whole hand is discarded before the search resolves.
function prependWholeHandDiscard(steps, lower) {
  if (!lower.trimStart().startsWith('discard your hand and search your deck')) return;
  steps.unshift({ type: 'discardHand' });
}

// Status words a WotC Trainer can attach to an attack this turn (Koga gym2-19).
const RIDER_CONDITIONS = { poisoned: 'Poisoned', burned: 'Burned', confused: 'Confused', asleep: 'Asleep', paralyzed: 'Paralyzed' };

// WotC Trainers with no modern twin (I225/I226): each pattern is anchored on the TCGdex wording
// (out/tcgdex-wotc-trainers.json), so no modern card reaches these branches. Null when none match.
function parseWotcTrainerSteps(lower) {
  const text = lower.trim();
  // Lass base1-75
  if (/^you and your opponent show each other your hands, then shuffle all the trainer cards from your hands into your decks\./.test(text)) {
    return [{ type: 'eachPlayerShuffleHandTrainers' }];
  }
  // Arcade Game neo1-83
  const arcade = text.match(/^shuffle your deck, then reveal the top (\d+) cards of it\. if at least 2 of those cards share the same name, put all (?:of )?the ones with that name into your hand/);
  if (arcade) return [{ type: 'revealTopSameName', count: Number(arcade[1]) }];
  // Blaine's Gamble gym1-121
  if (/^discard any number of other cards from your hand, then flip a coin\. if heads, draw twice that many cards\./.test(text)) {
    return [{ type: 'discardAnyThenDraw', coin: true, drawPer: 2 }];
  }
  // Digger base5-75
  const digger = text.match(/^flip a coin\. if tails, do (\d+) damage to your active pokémon\. if heads, your opponent flips a coin\. if tails, your opponent does \1 damage to (?:his or her|their) active pokémon\. if heads, you flip a coin\. keep doing this until a player gets tails\./);
  if (digger) return [{ type: 'alternatingFlipDamage', amount: Number(digger[1]) }];
  // Impostor Professor Oak's Invention neo4-94
  if (/^look at your opponent's prize cards\. you may have your opponent shuffle them into (?:his or her|their) deck\. if you do, your opponent takes that many cards from the top of (?:his or her|their) deck and sets them aside as (?:his or her|their) new prize cards/.test(text)) {
    return [{ type: 'opponentPrizesReshuffle' }];
  }
  // Misty's Duel gym1-123: the printed fallback ("flip a coin to decide who's the winner") stands
  // in for Rock-Paper-Scissors; heads, the player who played it wins.
  const duel = text.match(/^you and your opponent play a game of rock-paper-scissors\. the winner shuffles (?:his or her|their) hand into (?:his or her|their) deck and draws a new hand of (\d+) cards\./);
  if (duel) {
    const count = Number(duel[1]);
    return [{
      type: 'coinFlip',
      heads: [{ type: 'shuffleHandThenDraw', count }],
      tails: [{ type: 'opponentShuffleHandDraw', count, prizeCondition: null, shuffle: true }],
    }];
  }
  // Misty's Wish gym2-108
  if (/^look at 1 of your prize cards\. then, ask your opponent if you may switch that card with 1 of the cards in your hand\./.test(text)) {
    return [{ type: 'prizeWishSwap' }];
  }
  // Sordward & Shielbert swsh5-135 (sit-TG28); the customhb copy is the same text.
  const trainerBargain = text.match(
    /^choose a trainer card from your discard pile\. then, ask your opponent if you may put it into your hand\. if yes, put that card into your hand\. if no, draw (\d+) cards?\.?$/
  );
  if (trainerBargain) return [{ type: 'discardTrainerBargain', drawCount: Number(trainerBargain[1]) }];
  // Sabrina's Psychic Control gym2-121
  if (/^flip a coin\. if heads, choose a trainer card in your opponent's discard pile that isn't put in play .*you may use that card as if it were in your hand/.test(text)) {
    return [{ type: 'coinFlip', heads: [{ type: 'useOpponentDiscardTrainer' }], tails: [] }];
  }
  // Thought Wave Machine neo4-96: "Your turn is over now" ends the turn once the effect resolves.
  if (/^flip a coin until you get tails\. for each heads, return an energy card attached to your opponent's active pokémon to your opponent's hand\./.test(text)) {
    const steps = [{ type: 'flipReturnActiveEnergy' }];
    if (/your turn is over now/.test(text)) steps.push({ type: 'turnEnds' });
    return steps;
  }
  // Time Capsule neo1-90
  const capsule = text.match(/^your opponent may choose (\d+) basic pokémon, evolution, and\/or basic energy cards in (?:his or her|their) discard pile\./);
  if (capsule) {
    const steps = [{ type: 'eachPlayerShuffleDiscardCards', count: Number(capsule[1]), opponentFirst: true }];
    if (/you can't play any more trainer cards this turn/.test(text)) steps.push({ type: 'noMoreTrainersThisTurn' });
    return steps;
  }
  // Sabrina gym2-20: every Energy card moves, and both Pokémon carry the printed name.
  const sabrina = text.match(/^take all energy cards attached to 1 of your pokémon with ([a-z.' ]+?) in its name and attach them to another 1 of your pokémon with \1 in its name\./);
  if (sabrina) return [{ type: 'moveAllEnergy', nameTag: sabrina[1] }];
  // Goop Gas Attack base5-78
  if (/^all pokémon powers stop working until the end of your opponent's next turn\./.test(text)) {
    return [{ type: 'powersOff' }];
  }
  // Transparent Walls gym2-125
  if (/^until the end of your opponent's next turn, prevent all damage from attacks done to your benched pokémon\./.test(text)) {
    return [{ type: 'benchAttackShield' }];
  }
  // Koga gym2-19
  const koga = text.match(/^if an attack from a pokémon with ([a-z.' ]+?) in its name does damage to a defending pokémon this turn, that pokémon is then (poisoned|burned|confused|asleep|paralyzed)\./);
  if (koga) return [{ type: 'turnAttackRider', nameTag: koga[1], condition: RIDER_CONDITIONS[koga[2]] }];
  // Giovanni gym2-18
  const giovanni = text.match(/^choose 1 of your pokémon in play with ([a-z.' ]+?) in its name\. for the rest of your turn, you may evolve that pokémon even if you just played or evolved it this turn or if this is your first turn\./);
  if (giovanni) return [{ type: 'freeEvolve', nameTag: giovanni[1] }];
  // Blaine gym2-17
  // (pkmncards prints "2 {R} Energy cards", TCGdex "2 Fire Energy cards".)
  const blaine = text.match(/^during this turn, instead of attaching your free energy card, you may instead attach (\d+) (?:\{([a-z])\}|([a-z]+)) energy cards to 1 of your pokémon with ([a-z.' ]+?) in its name\./);
  if (blaine) {
    const energyType = blaine[2] ? SYMBOL_TO_TYPE[blaine[2]] : blaine[3];
    return [{ type: 'energyAttachPlan', count: Number(blaine[1]), energyType, nameTag: blaine[4] }];
  }
  return null;
}

// Fantina (swsh11-157), Jasmine's Gaze, Iron Defender: "During your opponent's next turn, all of your
// [{M}] Pokémon take N less damage from attacks [from your opponent's Pokémon ex] (after applying
// Weakness and Resistance)." Read by reduce/shared.mjs teamDamageReductionMarkers.
const TEAM_DAMAGE_REDUCTION =
  /(?:^|\.\s+)during your opponent's next turn, all of your (?:\{([a-z])\} )?pokémon take (\d+) less damage from attacks(?: from your opponent's (pokémon ex|pokémon-ex|pokémon v|pokémon vmax|pokémon-gx|rule box pokémon|pokémon))?/;
const TEAM_REDUCTION_ATTACKER_KINDS = {
  'pokémon ex': 'ex',
  'pokémon-ex': 'EX',
  'pokémon v': 'v',
  'pokémon vmax': 'vmax',
  'pokémon-gx': 'gx',
  // customhb-1018 Fantina: "from your opponent's Rule Box Pokémon".
  'rule box pokémon': 'ruleBox',
};

function parseTeamDamageReduction(lower) {
  const m = TEAM_DAMAGE_REDUCTION.exec(lower);
  if (!m) return null;
  const attackerKind = TEAM_REDUCTION_ATTACKER_KINDS[m[3]];
  return {
    type: 'teamDamageReduction',
    amount: Number(m[2]),
    ...(m[1] ? { pokemonType: m[1] } : {}),
    ...(attackerKind ? { attackerKind } : {}),
  };
}

function parseTrainerStepsInner(lower) {
  const steps = [];

  const wotc = parseWotcTrainerSteps(lower);
  if (wotc) return { steps: wotc, recognizable: true };

  const teamReduction = parseTeamDamageReduction(lower);
  if (teamReduction) return { steps: [teamReduction], recognizable: true };

  // Pokémon Communication (Team Up 152, Black & White Trainer Kit 24, HeartGold & SoulSilver 98)
  // and Pokémon Trader (via legacy-trainer-wording): the Pokémon from hand goes into the deck
  // first, and is the cost — without one the search does not happen.
  if (/^(?:reveal a pokémon (?:from|in) your hand and put it (?:into|on top of) your deck|choose 1 pokémon in your hand, show it to your opponent, and put it on top of your deck)\. if you do, search your deck for a pokémon/.test(lower.trim())) {
    steps.push({ type: 'handCardToDeck', what: 'Pokémon', cost: true });
    steps.push({ type: 'searchDeck', what: 'Pokémon', count: 1, destination: 'hand', reveal: true });
    return { steps, recognizable: true };
  }

  // Gwynn — discard up to N Pokémon (without a Rule Box) from hand, draw M per card discarded
  const pokemonDraw = lower.match(
    /discard up to (\d+) pok[ée]mon(?: that (?:doesn't|does not|don't|do not) have a rule box)? from your hand, and draw (\d+) cards? for each card you discarded/
  );
  if (pokemonDraw) {
    steps.push({
      type: 'discardPokemonThenDraw',
      count: Number(pokemonDraw[1]),
      drawPer: Number(pokemonDraw[2]),
      noRuleBox: /have a rule box/.test(pokemonDraw[0]),
    });
    return { steps, recognizable: true };
  }

  // Ultra Recon Squad (Forbidden Light) — the same shape as Gwynn, for Ultra Beast cards.
  const ultraBeastDraw = lower.match(
    /^discard up to (\d+) ultra beast cards? from your hand\. draw (\d+) cards? for each card you discarded/
  );
  if (ultraBeastDraw) {
    steps.push({
      type: 'discardPokemonThenDraw',
      count: Number(ultraBeastDraw[1]),
      drawPer: Number(ultraBeastDraw[2]),
      what: 'Ultra Beast',
    });
    return { steps, recognizable: true };
  }

  // Lt. Surge's Bargain — opponent chooses: each player takes a Prize, or you draw
  if (lower.includes('ask your opponent if each player may take a prize card')) {
    const m = lower.match(/if no, you draw\s+(\d+)\s+cards?/);
    steps.push({ type: 'prizeBargain', drawCount: m ? Number(m[1]) : 4 });
    return { steps, recognizable: true };
  }

  // Cynthia's Ambition (customhb) — choose a Basic, search the deck for a Stage 2 that evolves from it
  // and put it on, skipping Stage 1. Before Rare Candy's "skipping the Stage 1": that one reads the hand.
  if (/choose 1 of your basic pokémon in play\. search your deck for a stage 2 card that evolves from that pokémon/.test(lower)) {
    steps.push({ type: 'searchStage2Evolve' });
    return { steps, recognizable: true };
  }

  // Salvatore — search for an Evolution that evolves from 1 of your Pokémon and evolve it
  if (lower.includes('evolves from 1 of your pokémon') && lower.includes('put it onto that pokémon')) {
    steps.push({
      type: 'searchEvolve',
      ...(lower.includes('no abilities') ? { noAbilities: true } : {}),
      // Wally, Boost Shake, Dusk Stone: printed permission to evolve on the first turn and on a Pokémon played this turn.
      ...(PRINTED_EVOLVE_TIMING_RE.test(lower) ? { printedEvolveTiming: true } : {}),
      ...(lower.includes('a pokémon-gx that evolves') ? { what: 'Pokémon-GX' } : {}),
    });
    return { steps, recognizable: true };
  }

  // Janine's Secret Art — for each chosen Pokémon, search a Basic Energy and attach it
  const eachAttach = lower.match(/choose up to\s+(\d+)\s+of your\s+(\{[a-z]\}\s+)?pokémon\. for each of those pokémon, search your deck for a basic\s+(\{[a-z]\}\s+)?energy/);
  if (eachAttach) {
    const typeSym = (eachAttach[2] || '').trim().toUpperCase();
    const energySym = (eachAttach[3] || '').trim().toUpperCase();
    steps.push({
      type: 'searchAttachEach',
      count: Number(eachAttach[1]),
      energy: energySym ? `Basic ${energySym} Energy` : 'Basic Energy',
      target: typeSym ? `1 of your ${typeSym} Pokémon` : '1 of your Pokémon',
      ...(lower.includes('active pokémon in this way, it is now poisoned') ? { poisonActive: true } : {}),
    });
    return { steps, recognizable: true };
  }

  // "Discard up to 3 cards from your hand. (You must discard at least 1 card.) If you do, draw
  // cards until you have 5 cards in your hand." (Serena)
  const discardSomeDrawUntil = lower.match(
    /^\s*discard up to (\d+) cards from your hand\. \(you must discard at least 1 card\.\) if you do, draw cards until you have (\d+) cards in your hand/
  );
  if (discardSomeDrawUntil) {
    steps.push(
      { type: 'discardCost', count: Number(discardSomeDrawUntil[1]), min: 1 },
      { type: 'drawUntil', target: { kind: 'fixed', n: Number(discardSomeDrawUntil[2]) } }
    );
    return { steps, recognizable: true };
  }

  // discard-hand-then-draw (Professor's Research); Ingo & Emmet draws from the bottom
  // The Prize-only play condition is parsePlayCondition's; the effect is the rest of the text.
  if (FROM_PRIZE_PLAY_RE.test(lower)) {
    const rest = lower.replace(FROM_PRIZE_PLAY_RE, '').trim();
    // Greedy Dice: "Flip a coin. If heads, take 1 more Prize card."
    const extraPrize = rest.match(/^flip a coin\. if heads, take (\d+) more prize cards?\.?$/);
    if (extraPrize) {
      steps.push({ type: 'coinFlip', heads: [{ type: 'takeExtraPrize', count: Number(extraPrize[1]) }], tails: [] });
      return { steps, recognizable: true };
    }
    return parseTrainerStepsInner(rest);
  }

  // Full Heal (Rebel Clash): a one-shot cure, not a lasting immunity.
  if (/^your active pok[ée]mon recovers from all special conditions\.?$/.test(lower.trim())) {
    steps.push({ type: 'clearStatus', target: 'yourActive' });
    return { steps, recognizable: true };
  }

  if (lower.includes('discard your hand and draw')) {
    const m = lower.match(/draw\s+(\d+)\s+cards?/);
    steps.push({
      type: 'discardHandThenDraw',
      count: m ? Number(m[1]) : 7,
      ...(lower.includes('from the bottom of your deck') ? { fromBottom: true } : {}),
    });
    return { steps, recognizable: true };
  }

  // shuffle hand then draw (Lillie's Determination)
  if (lower.includes('shuffle your hand into your deck')) {
    // "Shuffle your hand into your deck [and/. Then,] flip a coin. If heads, draw X cards. If
    // tails, draw Y cards." (Professor Birch's Observations, Drasna, Gambler): the hand is
    // shuffled once and the coin picks the count. parseCoinFlipStep owns the heads/tails read.
    const flipDraw = parseCoinFlipStep(lower);
    if (flipDraw?.heads?.type === 'draw' && flipDraw?.tails?.type === 'draw') {
      steps.push({
        type: 'coinFlip',
        heads: [{ type: 'shuffleHandThenDraw', count: flipDraw.heads.count }],
        tails: [{ type: 'shuffleHandThenDraw', count: flipDraw.tails.count }],
      });
      return { steps, recognizable: true };
    }
    const m = lower.match(/draw\s+(\d+)\s+cards?/);
    const b = lower.match(/draw\s+(\d+)\s+cards?\s+instead/);
    steps.push({
      type: 'shuffleHandThenDraw',
      count: m ? Number(m[1]) : 6,
      bonusCount: b ? Number(b[1]) : null,
      bonusWhen: 'prizesRemaining==6',
    });
    return { steps, recognizable: true };
  }

  // Heads-only draw flips (Bug Catcher, Kahili-style): "Draw 2 cards. Flip a
  // coin. If heads, draw 2 more cards." The coin gate used to be dropped and
  // the heads draw ran unconditionally (audit S&M, Bug Catcher).
  {
    const headsOnly = lower.match(
      /flip a coin\. if heads,?\s+draw\s+(\d+)\s+(?:more\s+)?cards?/
    );
    if (headsOnly && !/if tails,?\s+draw/.test(lower)) {
      const leading = lower.match(/^\s*draw\s+(\d+)\s+cards?\b/);
      if (leading) steps.push({ type: 'draw', count: Number(leading[1]) });
      steps.push({
        type: 'coinFlip',
        heads: [{ type: 'draw', count: Number(headsOnly[1]) }],
        tails: [],
      });
      return { steps, recognizable: true };
    }
  }

  // coin flip (Picnicker, Poké Ball, Team Rocket's Great Ball) — before search/draw
  const coinFlip = parseCoinFlipStep(lower);
  if (coinFlip) {
    steps.push(coinFlip);
    return { steps, recognizable: true };
  }

  // put hand cards on bottom then draw (Kofu)
  if (lower.includes('from your hand on the bottom of your deck')) {
    const m = lower.match(/put\s+(\d+)\s+cards?\s+from your hand on the bottom/);
    steps.push({ type: 'putHandOnBottom', count: m ? Number(m[1]) : 1 });
    appendTrailingDraw(steps, lower);
    return { steps, recognizable: true };
  }

  // Stadium once-per-turn text is not a one-shot trainer. Must beat
  // searchDeck / draw (Grand Tree: "once during each player's turn …
  // search your deck for a Stage 1"; Mesagoza draw-until; Factory draw).
  if (
    /once during (?:each|either) player/.test(lower) ||
    (/once per turn/.test(lower) && /that player may/.test(lower)) ||
    /this stadium stays in play/.test(lower)
  ) {
    return { steps: [{ type: 'passive', detail: passiveDetail(lower) }], recognizable: true };
  }

  // opponent shuffles hand to bottom then draws (Special Red Card)
  if (lower.includes('your opponent shuffles their hand') && lower.includes('bottom of their deck')) {
    const drawM = lower.match(/they draw\s+(\d+)\s+cards?/);
    const prizeM = lower.match(/only if your opponent has\s+(\d+)\s+or fewer prize cards remaining/);
    steps.push({
      type: 'opponentShuffleHandDraw',
      count: drawM ? Number(drawM[1]) : 3,
      prizeCondition: prizeM ? `opponentPrizes<=${prizeM[1]}` : null,
    });
    return { steps, recognizable: true };
  }

  // Red Card / Imposter Professor Oak — opponent shuffles hand into their deck,
  // then draws a fixed number. Reset Stamp (Unified Minds 206) draws "a card for each of their
  // remaining Prize cards" instead (I231).
  if (/your opponent shuffles (?:his or her|their) hand into (?:his or her|their) deck/.test(lower)) {
    const drawM = lower.match(/draws?\s+(\d+)\s+cards?/);
    const perPrize = /draws? a card for each of (?:his or her|their) remaining prize cards/.test(lower);
    steps.push({
      type: 'opponentShuffleHandDraw',
      count: drawM ? Number(drawM[1]) : perPrize ? 0 : 4,
      prizeCondition: null,
      shuffle: true,
      ...(perPrize ? { perPrize: true } : {}),
    });
    appendDiscardCost(steps, lower);
    return { steps, recognizable: true };
  }

  // search deck → hand/bench/attach (with optional discard cost)
  if (lower.includes('search your deck for')) {
    const parsed = parseSearchDeckParams(lower);
    steps.push({ type: 'searchDeck', ...parsed });
    appendDiscardCost(steps, lower);
    // Compound effects: search-then-draw is common; append the trailing draw
    appendTrailingDraw(steps, lower);
    return { steps, recognizable: true };
  }

  // Missing Clover — "You may play 4 Missing Clover cards at once. If you played 1 card, look at
  // the top card of your deck. If you played 4 cards, take a Prize card." The single mode only
  // LOOKS at the top card (review finding 7); the 4-card mode discards 3 more copies (I190).
  if (lower.includes('you may play 4 missing clover cards at once')) {
    steps.push({
      type: 'playCopiesChoice',
      count: 4,
      single: [{ type: 'peekReturn', count: 1 }],
      multi: [{ type: 'takeFaceDownPrize', count: 1 }],
    });
    return { steps, recognizable: true };
  }

  // Sabrina's Suggestion (Hidden Fates 65): "Your opponent reveals their hand. You may choose a
  // Supporter card you find there and use the effect of that card as the effect of this card."
  if (/^your opponent reveals their hand\. you may choose a supporter card you find there and use the effect of that card as the effect of this card\.?$/.test(lower.trim())) {
    steps.push({ type: 'useOpponentSupporter' });
    return { steps, recognizable: true };
  }

  // Drone Rotom (customhb-972): "Your opponent reveals a random card from their hand for each
  // Pokémon in play that has Rotom in its name."
  const randomRevealPer = lower
    .trim()
    .match(/^your opponent reveals a random card from their hand for each pokémon in play that has (?:the word )?["“]?([^"”.]+?)["”]? in (?:its|their) names?\.?$/);
  if (randomRevealPer) {
    steps.push({ type: 'revealOpponentRandomPerNamed', nameContains: titleCaseKind(randomRevealPer[1].trim()) });
    return { steps, recognizable: true };
  }

  // Silver Mirror (customhb-1182): the two Active Pokémon swap their Pokémon Tools.
  if (/^switch your active pokémon's pokémon tool with your opponent's active pokémon's pokémon tool\.?$/.test(lower.trim())) {
    steps.push({ type: 'swapActiveTools' });
    return { steps, recognizable: true };
  }

  // Bellelba & Brycen-Man (Cosmic Eclipse 186): "Discard 3 cards from the top of each player's deck."
  const millEach = lower.trim().match(/^discard (\d+) cards? from the top of each player's deck\.?$/);
  if (millEach) {
    steps.push({ type: 'millEachPlayer', count: Number(millEach[1]) });
    return { steps, recognizable: true };
  }

  // look at top N (Pokégear, Grimsley's Move, Master Ball's "look at 7 cards
  // from the top")
  if (lower.includes('look at the top') || /look at \d+ cards? from the top/.test(lower)) {
    const m =
      lower.match(/top\s+(\d+)\s+cards?/) ||
      lower.match(/look at (\d+) cards? from the top/) ||
      (/look at the top card\b/.test(lower) ? [null, '1'] : null);

    // Bug Catching Set: "reveal up to 2 in any combination of {G} Pokémon and
    // Basic {G} Energy cards you find there …". Without this the generic branch
    // below defaulted to `pick: 'any'` (every viewed card offered) and the
    // executor capped the take at 1.
    const combo = lower.match(/reveal (?:up to )?(\d+) in any combination of (.+?) cards? you find there/);
    if (combo) {
      steps.push({
        type: 'lookAtTop',
        count: m ? Number(m[1]) : 7,
        pick: combinationDiscardWhat(combo[2]),
        destination: lower.includes('onto your bench') ? 'bench' : 'hand',
        takeUpTo: Number(combo[1]),
        ...(lower.includes('put them on the bottom of your deck') ? { restToBottom: true } : {}),
      });
      appendTrailingDraw(steps, lower);
      return { steps, recognizable: true };
    }

    // Drayton: one Pokémon AND one Trainer, not "a card".
    if (/reveal a pok[eé]mon and a trainer card you find there/.test(lower)) {
      steps.push({
        type: 'lookAtTop',
        count: m ? Number(m[1]) : 7,
        pick: 'Pokémon and Trainer',
        oneEach: ['Pokémon', 'Trainer'],
        destination: 'hand',
      });
      return { steps, recognizable: true };
    }

    // Electric Generator (Scarlet & Violet): the found Energy is attached, not taken.
    const generator = lower.match(
      /attach up to (\d+) (basic \{([a-z])\} energy) cards you find there to your (benched (?:\{[a-z]\} )?pokémon) in any way you like\. shuffle the other cards back into your deck/
    );
    if (generator) {
      steps.push({
        type: 'lookAttachEnergy',
        count: m ? Number(m[1]) : 5,
        max: Number(generator[1]),
        energyWhat: `Basic {${generator[3].toUpperCase()}} Energy`,
        target: `your ${generator[4]}`,
        restTo: 'shuffle',
      });
      return { steps, recognizable: true };
    }

    // Tool Box: "reveal any number of Pokémon Tool cards you find there" — only that kind is
    // offered, and every one of them may be taken (not just the first).
    const anyNumberKind = lower.includes('discard any number of them')
      ? null
      : knownKindWhat(lower.match(/reveal any number of (.+?) cards? you find there/)?.[1]);
    // Bill's Analysis (customhb-1111): "reveal up to 2 Trainer cards you find there" — that kind
    // only, and as many as printed.
    const upToMatch = anyNumberKind || lower.includes('onto your bench') ? null : lower.match(/reveal up to (\d+) (.+?) cards? you find there/);
    const upToKind = upToMatch && knownKindWhat(upToMatch[2]);
    let pick = 'any';
    if (anyNumberKind) pick = anyNumberKind;
    else if (upToKind) pick = upToKind;
    else if (lower.includes('discard any number of them')) pick = 'discard';
    // Energy Loto (Guardians Rising): "You may reveal an Energy card you find there".
    else if (/reveal an energy card you find there/.test(lower)) pick = 'Energy';
    else if (lower.includes('supporter card')) pick = 'Supporter';
    else if (lower.includes('attach a basic energy')) pick = 'Basic Energy (attach)';
    else if (lower.includes('onto your bench')) pick = benchLookPick(lower);
    else if (lower.includes('basic pokémon or evolution card')) pick = 'Pokémon or Evolution';
    else if (/reveal an? pok[eé]mon you find there/.test(lower)) pick = 'Pokémon';
    // Hassel "put up to 3 of them", Rika "put 2 of them", Sage's Training "choose any 2 cards"
    // (exact counts are mandatory takes).
    const takeN =
      lower.match(/put (up to )?(\d+) of them into your hand/) ||
      lower.match(/choose any ()(\d+) cards you find there and put them into your hand/);
    // Explorer's Guidance / Acro Bike discard the rest, Colress's Experiment Lost-Zones them.
    const restTo = /discard the other cards?\b/.test(lower)
      ? 'discard'
      : /put the other cards in the lost zone/.test(lower)
        ? 'lostZone'
        : null;
    // Trekking Shoes: "If you don't, discard that card and draw a card."
    const declineDiscardDraw = /if you don['’]t, discard that card and draw a card/.test(lower);
    steps.push({
      type: 'lookAtTop',
      count: m ? Number(m[1]) : 7,
      pick,
      destination: lower.includes('onto your bench') ? 'bench' : 'hand',
      ...(lower.includes('put them on the bottom of your deck') ? { restToBottom: true } : {}),
      ...(takeN ? { takeUpTo: Number(takeN[2]) } : {}),
      ...(takeN && !takeN[1] ? { takeExact: true } : {}),
      ...(anyNumberKind ? { takeUpTo: m ? Number(m[1]) : 7 } : {}),
      ...(upToKind ? { takeUpTo: Number(upToMatch[1]) } : {}),
      ...(restTo ? { restTo } : {}),
      ...(declineDiscardDraw ? { restTo: 'discard', drawIfNoneTaken: 1 } : {}),
    });
    if (declineDiscardDraw) return { steps, recognizable: true };
    // Compound effects: look-then-draw is common
    appendTrailingDraw(steps, lower);
    return { steps, recognizable: true };
  }

  // look at bottom N (Dusk Ball, Underground Expedition)
  if (lower.includes('look at the bottom') || /look at (?:the )?\d+ cards? from the bottom/.test(lower)) {
    const m = lower.match(/bottom\s+(\d+)\s+cards?/) || lower.match(/look at (?:the )?(\d+) cards? from the bottom/);
    let pick = 'any';
    if (lower.includes('supporter card')) pick = 'Supporter';
    else if (lower.includes('onto your bench')) pick = benchLookPick(lower);
    else if (lower.includes('pokémon')) pick = 'Pokémon';
    else if (lower.includes('attach a basic energy')) pick = 'Basic Energy (attach)';
    // Underground Expedition: "put 2 of them into your hand. Put the other cards back on the
    // bottom of your deck in any order." — an exact take, and the rest stay on the bottom.
    const takeN = lower.match(/put (up to )?(\d+) of them into your hand/);
    const restBottom = /put the other cards back on the bottom of your deck in any order/.test(lower);
    steps.push({
      type: 'lookAtBottom',
      count: m ? Number(m[1]) : 7,
      pick,
      destination: lower.includes('onto your bench') ? 'bench' : 'hand',
      ...(takeN ? { takeUpTo: Number(takeN[2]) } : {}),
      ...(takeN && !takeN[1] ? { takeExact: true } : {}),
      ...(restBottom ? { restTo: 'bottomOrdered' } : {}),
    });
    appendTrailingDraw(steps, lower);
    return { steps, recognizable: true };
  }

  // switches (with optional trailing draw)
  if (matchesSwitchOpponentIn(lower)) {
    // Giovanni: switch your own Team Rocket's Pokémon, then the opponent's. Prime Catcher
    // (Temporal Forces) prints the opponent's switch first and gates yours on it ("If you do").
    if (
      lower.includes('switch your active') &&
      lower.includes('switch in 1 of your opponent') &&
      lower.indexOf('switch your active') < lower.indexOf('switch in 1 of your opponent')
    ) {
      steps.push({ type: 'switchOwn' });
      steps.push({ type: 'switchOpponent' });
    } else {
      const condition = lower.match(/the new active pokémon is now (burned|confused|poisoned|asleep|paralyzed)/);
      steps.push({
        type: 'switchOpponent',
        ...(lower.includes("opponent's benched basic pokémon") ? { filter: 'Basic' } : {}),
        // Serena: "Switch 1 of your opponent's Benched Pokémon V with their Active Pokémon."
        ...(/opponent's benched pok[ée]mon v\b/.test(lower) ? { filter: 'V' } : {}),
        // Mega Catcher: "Switch 1 of your opponent's Benched Mega Evolution Pokémon ex with …"
        ...(/opponent's benched mega evolution pok[ée]mon ex\b/.test(lower) ? { filter: 'MegaEx' } : {}),
        ...(condition ? { thenCondition: condition[1][0].toUpperCase() + condition[1].slice(1) } : {}),
      });
      // Guzma: "If you do, switch your Active Pokémon with 1 of your Benched Pokémon."
      if (/if you do, switch your active pok[ée]mon with 1 of your benched pok[ée]mon/.test(lower)) {
        steps.push({ type: 'switchOwn', afterOpponentSwitch: true });
      }
    }
    appendTrailingDraw(steps, lower);
    return { steps, recognizable: true };
  }
  // Warp Point / Double Gust — both Active Pokémon are switched for a Benched
  // one (each player chooses their own replacement)
  if (
    /your opponent switches the defending pokémon with 1 of (?:his or her|their) benched/.test(lower) ||
    (/switches it with his or her active pokémon/.test(lower) && /you switch 1 of them with your active/.test(lower)) ||
    (/switches it with your active pokémon/.test(lower) && /switch it with his or her active pokémon/.test(lower))
  ) {
    steps.push({ type: 'switchOwn' });
    steps.push({ type: 'switchOpponentOut' });
    appendTrailingDraw(steps, lower);
    return { steps, recognizable: true };
  }

  // Warp Point — your opponent switches their Active out, then you switch yours
  if (/your opponent switches 1 of (?:his or her|their) (?:active|defending) pok[ée]mon/.test(lower) &&
      /you switch 1 of your active pok[ée]mon/.test(lower)) {
    steps.push({ type: 'switchOpponentOut' });
    steps.push({ type: 'switchOwn' });
    appendTrailingDraw(steps, lower);
    return { steps, recognizable: true };
  }

  if ((lower.includes('switch your active pokémon with 1 of your benched pokémon') ||
      lower.includes("switch your active team rocket's pokémon") ||
      lower.includes('switch 1 of your active pokémon with 1 of your benched pokémon') ||
      lower.includes('switch 1 of your own benched pokémon with your active pokémon') ||
      lower.includes('switch 1 of your benched pokémon with your active pokémon')) &&
      !lower.includes('opponent switches') && !lower.includes("opponent's")) {
    steps.push({ type: 'switchOwn' });
    // Scramble Switch (Surging Sparks): the Energy may follow to the new Active Pokémon.
    if (/if you do, you may move any amount of energy from the pokémon you moved to your bench to the new active pokémon/.test(lower)) {
      steps.push({ type: 'moveEnergyToNewActive' });
    }
    // AZ's Tranquility (Chaos Rising): "If you moved a Pokémon ex to your Bench in this way, heal 80
    // damage from that Pokémon." The heal runs only when the benched Pokémon is an ex.
    // customhb-903 prints "a Rule Box Pokémon" for the same heal.
    const exHeal = lower.match(/if you moved an? (pok[ée]mon ex|rule box pok[ée]mon) to your bench in this way, heal (\d+) damage from that pok[ée]mon/);
    if (exHeal) {
      steps.push({
        type: 'healAmount',
        amount: Number(exHeal[2]),
        target: 'switchedOut',
        ...(/rule box/.test(exHeal[1]) ? { ruleBox: true } : { subtypes: ['ex'] }),
      });
    }
    appendTrailingDraw(steps, lower);
    return { steps, recognizable: true };
  }

  // your opponent switches their own Active out (Pokémon Circulator, Repel).
  // Coin-flip heads versions are handled earlier.
  if (/your opponent switches (?:1 of )?(?:his or her|their) (?:active|defending) pok[ée]mon/.test(lower)) {
    steps.push({ type: 'switchOpponentOut' });
    appendTrailingDraw(steps, lower);
    return { steps, recognizable: true };
  }

  // Legacy gust wording — "Switch your opponent's Active Pokémon with 1 of his
  // or her Benched Pokémon." (Pokémon Catcher). Unlike Repel/Circulator the
  // player playing the card chooses, so this is switchOpponent.
  if (/switch your opponent's active pok[ée]mon with (?:1 of )?(?:his or her|their) benched/.test(lower)) {
    steps.push({ type: 'switchOpponent' });
    appendTrailingDraw(steps, lower);
    return { steps, recognizable: true };
  }

  // Escape Rope: each player switches their own Active with a Benched Pokémon. Modelled as two
  // sequential switch steps so each seat gets its own choice; "Your opponent switches first"
  // (Battle Styles) puts the opponent's step first.
  if (
    /each player switches (?:their|his or her) active pok[ée]mon with 1 of (?:their|his or her) benched pok[ée]mon/.test(
      lower
    )
  ) {
    // Under a role swap the opponent picks which of their Active Pokémon goes out (design 094 R11).
    const opponentHalf = { type: 'switchOpponentOut', ownerPicksOutgoing: true };
    if (lower.includes('your opponent switches first')) steps.push(opponentHalf, { type: 'switchOwn' });
    else steps.push({ type: 'switchOwn' }, opponentHalf);
    appendTrailingDraw(steps, lower);
    return { steps, recognizable: true };
  }

  // legacy recursion — "Search your discard pile for X, show it to your
  // opponent, and put it into your hand." (VS Seeker, Junk Arm, Fisherman,
  // Pokémon Rescue). The wording never contains "from your discard pile".
  if (
    lower.includes('search your discard pile for') &&
    /put (?:it|them) into your hand/.test(lower) &&
    !lower.includes('into your deck')
  ) {
    steps.push({ type: 'recursion', what: discardSearchWhat(lower), from: 'discard' });
    appendDiscardCost(steps, lower);
    return { steps, recognizable: true };
  }

  // Flower Shop Lady (UD 74): "3 Pokémon and 3 basic Energy cards" — no "up to", so each kind
  // takes as many as the discard pile holds, up to its count (ruling 1011). One pick per kind.
  {
    const twoKinds = lower.match(
      /search your discard pile for (\d+) pokémon and (\d+) basic energy cards\. show them to your opponent and shuffle them into your deck/
    );
    if (twoKinds) {
      steps.push(
        { type: 'shuffleFromDiscard', what: 'Pokémon', count: Number(twoKinds[1]), exact: true },
        { type: 'shuffleFromDiscard', what: 'Basic Energy', count: Number(twoKinds[2]), exact: true }
      );
      return { steps, recognizable: true };
    }
  }

  // legacy discard → deck — "Search your discard pile for X … shuffle them
  // into your deck." (Energy Returner, Night Maintenance, Palmer's Contribution)
  if (lower.includes('search your discard pile for') && lower.includes('into your deck')) {
    steps.push({
      type: 'shuffleFromDiscard',
      what: discardSearchWhat(lower).replace(' or Basic Energy', ''),
      count: discardSearchCount(lower),
    });
    return { steps, recognizable: true };
  }

  // Energy Restore — flip 3 coins, one basic Energy from the discard pile per heads.
  const restoreFlips = lower.match(/^flip (\d+) coins\. for each heads, put a basic energy card from your discard pile into your hand\./);
  if (restoreFlips) {
    steps.push({ type: 'recursion', what: 'Basic Energy', from: 'discard', coins: Number(restoreFlips[1]), perHeads: 1 });
    return { steps, recognizable: true };
  }

  // recursion from discard (Night Stretcher, Lana's Aid)
  if (lower.includes('from your discard pile into your hand')) {
    // "Put up to 4 in any combination of {F} Pokémon and Basic {F} Energy cards
    // from your discard pile into your hand." (Tarragon) — a count plus a
    // two-clause filter, which the plain branch below drops (it saw `what:
    // 'card'` and a single-card pick).
    const combo = lower.match(
      /put (up to )?(\d+) in any combination of (.+?) cards? from your discard pile into your hand/
    );
    if (combo) {
      steps.push({
        type: 'recursion',
        what: combinationDiscardWhat(combo[3]),
        count: Number(combo[2]),
        from: 'discard',
        ...(combo[1] ? { upTo: true } : {}),
      });
      appendTrailingDraw(steps, lower);
      return { steps, recognizable: true };
    }
    // A kinded, counted pick (Energy Retrieval, VS Seeker, Miracle Headset, Fire Crystal,
    // Nemona's Backpack, Roark). The plain branch below offered every discard card, one at
    // a time, whatever kind or count the card printed.
    const kinded = lower.match(DISCARD_KINDED_RE);
    if (kinded) {
      const count = /^\d+$/.test(kinded[2]) ? Number(kinded[2]) : 1;
      // Roark: "Draw 2 cards." leads the recovery, so the draw step comes first.
      const leadingDraw = lower.match(/^draw (\d+|a|an) cards?\./);
      if (leadingDraw) {
        steps.push({ type: 'draw', count: /^\d+$/.test(leadingDraw[1]) ? Number(leadingDraw[1]) : 1 });
      }
      const named = nameClause(kinded[3]);
      steps.push({
        type: 'recursion',
        what: named ? named.what : cardKindWhat(kinded[3]) || 'card',
        count,
        from: 'discard',
        ...(kinded[1] ? { upTo: true } : {}),
        ...(named ? { nameFilter: named.nameFilter } : {}),
      });
      if (!leadingDraw) appendTrailingDraw(steps, lower);
      return { steps, recognizable: true };
    }
    let what = 'card';
    if (lower.includes('pokémon or a basic energy')) what = 'Pokémon or Basic Energy';
    else if (
      (lower.includes("doesn't have a rule box") || lower.includes("don't have a rule box") || lower.includes('without a rule box')) &&
      lower.includes('basic energy')
    ) {
      what = 'Pokémon without a Rule Box or Basic Energy';
    }
    steps.push({ type: 'recursion', what, from: 'discard' });
    appendTrailingDraw(steps, lower);
    return { steps, recognizable: true };
  }

  // Moomoo Milk (custom, from LOT 185): "Choose up to 2 of your {C} Pokémon and heal each of
  // them for 30 HP." Typed by the top card, so an evolved Pokémon counts by its own type.
  const healChosen = lower.match(
    /^choose up to (\d+) of your (?:\{([a-z])\} )?pok[ée]mon and heal each of them for (\d+) hp/
  );
  if (healChosen) {
    const type = healChosen[2] ? SYMBOL_TO_TYPE[healChosen[2]] : null;
    steps.push({
      type: 'healAmount',
      amount: Number(healChosen[3]),
      target: `up to ${healChosen[1]} of your ${healChosen[2] ? `{${healChosen[2].toUpperCase()}} ` : ''}Pokémon`,
      count: Number(healChosen[1]),
      ...(type ? { types: [type] } : {}),
    });
    return { steps, recognizable: true };
  }

  // heal a fixed amount (Pokémon Center Lady, Jumbo Ice Cream)
  if (/heal\s+(\d+)\s+damage/.test(lower)) {
    const m = lower.match(/heal\s+(\d+)\s+damage/);
    steps.push({
      type: 'healAmount',
      amount: Number(m[1]),
      target: healAmountTarget(lower),
      cure: lower.includes('special condition'),
      ...healTargetConditions(lower),
    });
    // Team Yell Towel (Shining Fates 063): "Heal 50 damage from both Active Pokémon."
    if (/from both active pokémon/.test(lower)) steps.push({ ...steps.at(-1), side: 'opponent' });
    // "If you healed any damage in this way, discard an Energy from that Pokémon" (Super
    // Potion, Journey Together; Hyper Potion, Sword & Shield): paid only when damage was healed.
    const discard = lower.match(
      /if you healed any damage in this way, discard (an|\d+) energy from (?:it|that pokémon)/
    );
    if (discard) {
      steps.push({ type: 'discardEnergyFromHealed', count: discard[1] === 'an' ? 1 : Number(discard[1]) });
    }
    appendTrailingDraw(steps, lower);
    return { steps, recognizable: true };
  }

  // Cheryl (BST 173): every damaged Evolution Pokémon is healed, then each one healed
  // discards all its Energy (ruling 1518).
  if (/heal all damage from each of your evolution pokémon/.test(lower)) {
    steps.push({
      type: 'heal',
      target: 'each of your Evolution Pokémon',
      discardEnergyOfHealed: /discard all energy from the pokémon that were healed/.test(lower),
    });
    return { steps, recognizable: true };
  }

  // Max Potion — heal all damage, then discard that Pokémon's Energy. The
  // discard-all clause had no step, so the heal ran but the printed cost did
  // not (audit S&M, §2). healOneDiscardEnergy already had the exact shape.
  if (
    lower.includes('heal all damage') &&
    /discard all energy (?:cards? )?(?:from|attached to) (?:that|this) pokémon/.test(lower)
  ) {
    steps.push({ type: 'healOneDiscardEnergy' });
    appendTrailingDraw(steps, lower);
    return { steps, recognizable: true };
  }

  // heal all damage (Wally's Compassion)
  if (lower.includes('heal all damage')) {
    steps.push({
      type: 'heal',
      target: lower.includes('mega evolution') ? 'Mega Evolution Pokémon ex' : 'Pokémon',
      // "If you healed any damage in this way, put all Energy attached to that
      // Pokémon into your hand." Only fires when the heal actually removed damage.
      returnEnergy: /put all energy attached to that pok[ée]mon into your hand/.test(lower),
    });
    appendTrailingDraw(steps, lower);
    return { steps, recognizable: true };
  }

  // remove a fixed number of damage counters from one Pokémon (Potion,
  // Bertha's Warmth). Anchored at the start of the text so coin-flip /
  // "for each heads" / conditional removals (Moomoo Milk, Life Herb, Hyper
  // Potion) are not mistaken for an unconditional heal.
  const removeCounters = lower.match(/^remove (?:up to )?(\d+) damage counters? from 1 of your pokémon/);
  if (removeCounters) {
    steps.push({
      type: 'healAmount',
      amount: Number(removeCounters[1]),
      target: '1 of your Pokémon',
    });
    appendTrailingDraw(steps, lower);
    return { steps, recognizable: true };
  }

  const paradoxAttach = parseParadoxDiscardAttach(lower);
  if (paradoxAttach) return { steps: [...steps, ...paradoxAttach], recognizable: true };

  // attach multiple from discard (Philippe — up to N typed Energy to one Pokémon)
  if (
    /\battach\s+(?:up to\s+)?\d+\b/.test(lower) &&
    lower.includes('energy') &&
    lower.includes('from your discard pile')
  ) {
    const countMatch = lower.match(/attach\s+(?:up to\s+)?(\d+)/);
    const count = countMatch ? Number(countMatch[1]) : 2;
    const type = parseEnergyType(lower);
    const energy = type ? `Basic ${type} Energy` : 'Basic Energy';
    let target = '1 of your Pokémon';
    if (type && lower.includes(`${type.toLowerCase()} pokémon`)) target = `1 of your ${type} Pokémon`;
    else if (lower.includes('stage 2 pokémon')) target = '1 of your Stage 2 Pokémon';
    else if (lower.includes('benched')) target = '1 of your Benched Pokémon';
    steps.push({ type: 'attachMultipleFromDiscard', count, energy, target });
    appendTrailingDraw(steps, lower);
    return { steps, recognizable: true };
  }

  // attach from discard (Wondrous Patch, Glass Trumpet, N's PP Up, Metal
  // Saucer, Aqua Patch — the older wording omits "basic").
  if (lower.includes('attach') && lower.includes('energy') && lower.includes('from your discard pile')) {
    const typedEnergy = lower.match(/attach\s+(?:a\s+)?(?:basic\s+)?(\{[a-z]\})\s+energy/);
    const energy = typedEnergy ? `Basic ${typedEnergy[1].toUpperCase()} Energy` : 'Basic Energy';
    let target;
    if (lower.includes('up to 2') && lower.includes('benched')) target = 'up to 2 of your Benched {C} Pokémon';
    else if (typedEnergy && lower.includes(`${typedEnergy[1]} pokémon`)) target = `1 of your Benched ${typedEnergy[1].toUpperCase()} Pokémon`;
    else if (lower.includes("n's pokémon")) target = "1 of your Benched N's Pokémon";
    else target = '1 of your Benched Pokémon';
    // The branches above assume the Bench (Wondrous Patch, Aqua Patch). A card that prints
    // another place ("to 1 of your {M} Pokémon", "to your Active Pokémon") keeps its own target.
    const printedTarget = printedAttachTarget(lower);
    if (printedTarget && !/benched/i.test(printedTarget) && !/up to/.test(target)) target = printedTarget;
    steps.push({ type: 'attachFromDiscard', energy, target });
    appendTrailingDraw(steps, lower);
    return { steps, recognizable: true };
  }

  // Judge — each player shuffles their hand into their deck and draws a fixed number
  const eachDraws = lower.match(/each player shuffles their hand into their deck and draws\s+(\d+)\s+cards?/);
  if (eachDraws) {
    steps.push({ type: 'ionoShuffle', drawCount: Number(eachDraws[1]) });
    return { steps, recognizable: true };
  }

  // both players shuffle hands (Iono — matches both the SV wording
  // "each player shuffles their hand" and PAL 185
  // "each player shuffles the cards in their hand into their deck")
  if (lower.includes('each player shuffles') && lower.includes('hand')) {
    const isBottom = lower.includes('bottom of their deck');
    const hasExplicitDraw = Boolean(lower.match(/draw\s+\d+/i) || lower.match(/opponent draws?\s+\d+/i));
    const isPrizeDraw = lower.includes('prize card') || !hasExplicitDraw;
    // Iono (PAL 185): "If either player put any cards on the bottom of their deck in this way, each player
    // draws …" gates the draw; N (DEX 96) prints no condition, so its draw always happens.
    const ifAnyPut = /if either player put any cards/.test(lower);
    steps.push({
      type: 'ionoShuffle',
      ...(isBottom ? { bottom: true } : {}),
      ...(isPrizeDraw ? { drawPrizes: true } : {}),
      ...(ifAnyPut ? { ifAnyPut: true } : {}),
    });
    appendTrailingDraw(steps, lower);
    // Archer: "you draw 5 cards, and your opponent draws 3 cards"
    const oppDraw = lower.match(/your opponent draws?\s+(\d+)\s+cards?/i);
    if (oppDraw) steps.push({ type: 'opponentDraw', count: Number(oppDraw[1]) });
    return { steps, recognizable: true };
  }

  // draw until you have N (standalone — Iris's Fighting Spirit, Ariana,
  // Professor Birch's "draw cards from your deck until you have 6")
  if (/draw\s+cards(?:\s+from\s+your\s+deck)?\s+until\s+you have/.test(lower)) {
    const bonus = drawUntilBonus(lower);
    steps.push({
      type: 'drawUntil',
      target: drawUntilTarget(lower),
      ...(bonus ? { bonusTarget: bonus.target, bonusWhen: bonus.when } : {}),
    });
    appendDiscardCost(steps, lower);
    return { steps, recognizable: true };
  }

  // ── choice-based / guided actions (recognized, not auto-executed) ──────
  // These are discrete player actions. They are matched BEFORE the passive
  // fallback and the bare-draw fallback so they are never swallowed.

  // Rare Candy / Pokémon Breeder — evolve a Basic directly to Stage 2,
  // skipping Stage 1
  if (lower.includes('skipping the stage 1') ||
      (lower.includes('stage 1 or stage 2') && lower.includes('evolves from that pokémon')) ||
      (lower.includes('stage 2 evolution card from your hand') && lower.includes('matching basic')) ||
      (lower.includes('stage 2 card in your hand') && lower.includes('evolve'))) {
    steps.push({ type: 'evolveStage2', source: 'hand', skipStage: 1 });
    return { steps, recognizable: true };
  }

  // Energy Switch — move a Basic Energy between your own Pokémon
  // N's Plan — move Energy from Bench to Active (must precede generic moveEnergy)
  if (lower.includes('move up to') && lower.includes('energy') &&
      lower.includes('benched') && lower.includes('active')) {
    const countMatch = lower.match(/move up to\s+(\d+)/);
    steps.push({
      type: 'moveEnergyToActive',
      count: countMatch ? Number(countMatch[1]) : 2,
    });
    return { steps, recognizable: true };
  }

  if (lower.includes('move a basic energy')) {
    steps.push({ type: 'moveEnergy' });
    return { steps, recognizable: true };
  }

  // move Energy between your own Pokémon — generic wording (Poppy, Tag Switch,
  // Lucian's Assignment, Misty's Water Command). Multi Switch moves Bench →
  // Active and is modelled as moveEnergyToActive.
  if (lower.startsWith('move') && lower.includes('energy') &&
      !lower.includes('opponent') && !lower.includes('damage counter')) {
    if (lower.includes('benched') && lower.includes('active')) {
      const m = lower.match(/move (?:up to\s+)?(\d+)/);
      steps.push({ type: 'moveEnergyToActive', count: m ? Number(m[1]) : 1 });
    } else {
      steps.push({ type: 'moveEnergy' });
    }
    appendTrailingDraw(steps, lower);
    return { steps, recognizable: true };
  }

  // Sabrina — move all Energy between two specific Pokémon (modelled as moveEnergy)
  if (/take all energy cards attached to 1 of your pokémon .*attach them to another/.test(lower)) {
    steps.push({ type: 'moveEnergy' });
    return { steps, recognizable: true };
  }

  // Strange Timepiece — devolve an evolved Pokémon. Matched specifically
  // ("devolve 1 of your …") so a Stadium that merely mentions the word
  // (e.g. Dizzying Valley: "…when they evolve or devolve.") stays passive.
  if (lower.includes('devolve 1 of your') ||
      lower.includes('take the highest stage evolution card from that pokémon') ||
      lower.includes('discard all evolution cards of that stage or higher')) {
    steps.push({ type: 'devolve', target: lower.includes('{p}') ? '1 of your evolved {P} Pokémon' : '1 of your evolved Pokémon' });
    return { steps, recognizable: true };
  }

  // Tool Scrapper / Field Blower — discard up to 2 attached Pokémon Tools
  // (Field Blower's Stadium half is not modelled here)
  // customhb Tool Scrapper (customhb-1185): "Choose up to a Pokémon Tool attached to a Pokémon (yours or your
  // opponent's) and discard it." The printed count is read; the classic wordings stay at 2.
  const singleTool = /choose up to (?:a|an|1) pokémon tool attached to a pokémon \(yours or your opponent's\) and discard it/.test(lower);
  if (singleTool ||
      lower.includes('pokémon tools attached to pokémon') ||
      lower.includes('pokémon tool cards attached to pokémon in play') ||
      lower.includes('combination of pokémon tool cards and stadium cards in play')) {
    const printed = Number(lower.match(/choose up to (\d+) pokémon tool/)?.[1]);
    steps.push({ type: 'discardTools', count: singleTool ? 1 : printed || 2 });
    return { steps, recognizable: true };
  }

  // Startling Megaphone — discard all Tools from each opponent Pokémon
  if (lower.includes('discard all pokémon tool cards attached to each')) {
    steps.push({ type: 'discardTools', count: 8 });
    return { steps, recognizable: true };
  }

  // Blowtorch — discard a Tool/Special Energy from an opponent's Pokémon,
  // or a Stadium in play (opponent-facing, choice-based)
  if (lower.includes('discard a pokémon tool or special energy')) {
    // Dangerous Drill: "You can play this card only if you discard a {D} Pokémon from your hand."
    const pokemonCost = lower.match(/only if you discard an? (?:\{([a-z])\} )?pokémon from your hand/);
    if (pokemonCost) {
      const type = SYMBOL_TO_TYPE[pokemonCost[1]];
      steps.push({
        type: 'discardCost',
        count: 1,
        what: 'Pokémon',
        ...(type ? { pokemonTypes: [type] } : {}),
      });
    }
    steps.push({ type: 'discardFromOpponent', target: "a Pokémon Tool or Special Energy from 1 of your opponent's Pokémon, or a Stadium in play" });
    return { steps, recognizable: true };
  }

  // Repel — switch OUT the opponent's Active Pokémon (distinct from
  // switchOpponent, which switches an opponent's benched Pokémon IN)
  if (lower.includes("switch out your opponent's active pokémon")) {
    steps.push({ type: 'switchOpponentOut' });
    return { steps, recognizable: true };
  }

  // Scoop Up Cyclone / Professor Turo's Scenario / Cheren's Care / Poké Turn /
  // Penny / Mr. Briney's Compassion / Scoop Up — return one of your Pokémon
  // (optionally of a type) to your hand
  const returnYourPokemon =
    /^(?:put|return) 1 of your (?:basic |\{[a-z]\} )?pokémon/.test(lower) ||
    /return that pokémon(?: and all cards attached to it)? to your hand/.test(lower) ||
    /and return its basic pokémon card to your hand/.test(lower);
  if (returnYourPokemon &&
      (lower.includes('into your hand') || lower.includes('to your hand'))) {
    const keepAttached = /(?:all attached cards|all cards attached)[^.]*?(?:into|to) your hand/.test(lower) ||
      lower.includes('and all attached cards');
    steps.push({ type: 'returnPokemonToHand', keepAttached, ...returnPokemonLimits(lower) });
    return { steps, recognizable: true };
  }

  // Revive / Echoing Horn / Target Whistle — put a Basic Pokémon from a discard
  // pile onto a Bench (yours, or the opponent's for the gust tools)
  if (/put (?:a|1) basic pok[ée]mon(?: card)? from (?:your|your opponent's) discard pile onto/.test(lower) ||
      /choose 1 basic pok[ée]mon card from your opponent's discard pile and put it onto/.test(lower)) {
    steps.push({
      type: 'reviveFromDiscard',
      what: 'Basic Pokémon',
      side: lower.includes("opponent's discard pile") ? 'opponent' : 'own',
    });
    appendTrailingDraw(steps, lower);
    return { steps, recognizable: true };
  }
  // Archie's Ace in the Hole / Maxie's Hidden Ball Trick (corpus Primal Clash 157/158):
  // "Put a {W} Pokémon from your discard pile onto your Bench" — any Stage of that type.
  const typedRevive = lower.match(/put an? \{([a-z])\} pok[ée]mon from your discard pile onto your bench/);
  if (typedRevive && SYMBOL_TO_TYPE[typedRevive[1]]) {
    const typeWord = SYMBOL_TO_TYPE[typedRevive[1]];
    steps.push({
      type: 'reviveFromDiscard',
      what: `${typeWord[0].toUpperCase()}${typeWord.slice(1)} Pokémon`,
      side: 'own',
      pokemonType: SYMBOL_TO_TYPE[typedRevive[1]],
      anyStage: true,
    });
    appendTrailingDraw(steps, lower);
    return { steps, recognizable: true };
  }

  // Move damage counters between Pokémon (Damage Pump, Agatha, Grimsley,
  // Damage Mover)
  {
    const mv = lower.match(
      /move (?:up to )?(\d+) damage counters? from (your active pok[ée]mon|1 of your pok[ée]mon|1 of your opponent's pok[ée]mon) to (your other pok[ée]mon|another of your pok[ée]mon|your opponent's active pok[ée]mon|another of their pok[ée]mon)/
    );
    if (mv) {
      const from = mv[2].includes("opponent's") ? 'opponent'
        : mv[2].includes('active') ? 'ownActive' : 'own';
      const to = mv[3].includes("opponent's active") ? 'opponentActive'
        : mv[3].includes('their') ? 'opponent' : 'own';
      steps.push({ type: 'moveDamageCounters', count: Number(mv[1]), from, to });
      return { steps, recognizable: true };
    }
  }

  // Bare reveal of the opponent's hand (Hand Scope, Alph Lithograph)
  if (/^(?:look at your opponents?['’]?s? hand|your opponent reveals (?:his or her|their) hand)[.!]?$/.test(lower)) {
    steps.push({ type: 'lookAtOpponentHand' });
    return { steps, recognizable: true };
  }

  // Super Potion — discard an own Energy as a cost, then remove damage counters
  // (the cost step is prepended by leadingTrainerCost; the heal lands on the cost's host)
  {
    const potion = lower.match(/in order to remove (?:up to )?(\d+) damage counters/);
    if (potion) {
      steps.push({ type: 'healAmount', amount: Number(potion[1]) * 10, target: 'costHost' });
      return { steps, recognizable: true };
    }
  }

  // Attach Energy from your hand (Bede, Brock's Training, Flint's Willpower,
  // The Masked Royal, Zinnia, Welder). The typed symbol form ("attach up to 2
  // {R} Energy cards") used to miss this branch entirely (audit S&M, §2).
  {
    const at = lower.match(
      /attach (?:up to )?(\d+|a|an)?\s*(?:\{([a-z])\}\s*)?(basic\s*)?(?:\{([a-z])\}\s*|(grass|fire|water|lightning|psychic|fighting|darkness|metal|dragon|fairy)\s+)?energy cards? from your hand/
    );
    if (at) {
      const raw = at[1] || '1';
      const count = raw === 'a' || raw === 'an' ? 1 : Number(raw);
      let target = '1 of your Pokémon';
      // The printed type of the receiving Pokémon: "to 1 of your {N} Pokémon" (Zinnia, Dragon Majesty).
      const typedTarget = lower.match(/from your hand to 1 of your (benched )?\{([a-z])\} pokémon/);
      if (typedTarget) target = `1 of your ${typedTarget[1] ? 'Benched ' : ''}{${typedTarget[2].toUpperCase()}} Pokémon`;
      else if (lower.includes('benched')) target = '1 of your Benched Pokémon';
      else if (lower.includes('stage 2')) {
        // The Masked Royal (sm7-139): "to one of your Stage 2 {G}, {R}, or {W} Pokémon".
        const types = lower.match(/stage 2 ((?:\{[a-z]\}(?:,? or |, )?)+) pokémon/)?.[1];
        target = types ? `1 of your Stage 2 ${types.replace(/\{([a-z])\}/g, (m) => m.toUpperCase())} Pokémon` : '1 of your Stage 2 Pokémon';
      }
      const symbol = at[2] || at[4];
      const typeWord = symbol ? SYMBOL_TO_TYPE[symbol] : at[5] || null;
      // Only a printed "Basic" (or an old type word) restricts to Basic Energy: "{R} Energy
      // cards" (Welder) also takes Special Energy that provides {R}, like Nitro Fire Energy.
      const basic = Boolean(at[3] || (typeWord && !symbol));
      // Gardenia's Vigor prints "Draw 2 cards. If you drew any cards in this
      // way, attach …": the draw leads and the attach follows it (review 5).
      const leadingDraw = lower.match(/^\s*draw\s+(\d+)\s+cards?/);
      if (leadingDraw) steps.push({ type: 'draw', count: Number(leadingDraw[1]) });
      steps.push({
        type: 'attachFromHand',
        count,
        energy: basic ? 'Basic Energy' : 'Energy',
        target,
        handCount: count,
        handTarget: target.toLowerCase(),
        handEnergy: typeWord ? { ...(basic ? { basic: true } : {}), types: [typeWord] } : basic ? { basic: true } : {},
        // "If you drew any cards in this way" (Gardenia's Vigor): the attach
        // only resolves when the leading draw actually drew (review finding 4).
        ...(leadingDraw ? { requiresDraw: true } : {}),
      });
      if (!leadingDraw) {
        appendTrailingDraw(steps, lower);
        // "Attach … from your hand. If you do, draw N cards" (Welder): the draw needs a real attach.
        const draw = steps[steps.length - 1];
        if (draw.type === 'draw' && /if you do, draw/.test(lower)) draw.requiresAttach = true;
      }
      return { steps, recognizable: true };
    }
  }

  // Cube / Technical Machine items — attach this card to a Pokémon that may
  // then use the attack printed on it
  if (/attach this card to 1 of your .*pok[ée]mon/.test(lower) && lower.includes("this card's attack")) {
    steps.push({
      type: 'attachAttackTool',
      target: '1 of your Pokémon',
      discardAtEndOfTurn: /at the end of your turn/.test(lower),
    });
    return { steps, recognizable: true };
  }

  // Turn Prize cards face up (Town Map, Here Comes Team Rocket!, Alph Lithograph)
  if (/turns? (?:all of )?(?:your|his or her|their) prize cards face up/.test(lower) ||
      /plays with (?:his or her|their) prize cards face up/.test(lower) ||
      /look at all of your face ?down prize cards/.test(lower)) {
    steps.push({ type: 'revealPrizes', scope: lower.includes('each player') ? 'all' : 'own' });
    return { steps, recognizable: true };
  }

  // Take Prize cards into hand (Peonia, Gladion)
  if (/put up to (\d+) prize cards? into your hand/.test(lower)) {
    const m = lower.match(/put up to (\d+) prize cards? into your hand/);
    steps.push({ type: 'prizeToHand', count: Number(m[1]), replace: lower.includes('face down as a prize card') });
    return { steps, recognizable: true };
  }
  if (lower.includes('put 1 of them into your hand') && lower.includes('face-down prize')) {
    steps.push({ type: 'prizeToHand', count: 1, replace: false });
    return { steps, recognizable: true };
  }

  // Full Heal / Double Full Heal — clear Special Conditions (not coin-based)
  if (!FLIPS_COINS_RE.test(lower) &&
      (/remove all special conditions from (?:your active|each of your active|all of your)/.test(lower) ||
       /(?:is|are) no longer (?:asleep|confused|paralyzed|poisoned|burned)/.test(lower))) {
    steps.push({
      type: 'clearStatus',
      target: /each of your|all of your pokémon|each player/.test(lower) ? 'allYourPokémon' : 'yourActive',
    });
    return { steps, recognizable: true };
  }

  // Delinquent (BREAKpoint 98a/98b): discard a Stadium; if you do, the opponent discards N from hand
  {
    const m = lower.match(
      /^\s*discard any stadium card in play\. if you do, your opponent discards (\d+) cards? from (?:his or her|their) hand\.?\s*$/
    );
    if (m) {
      steps.push({ type: 'discardStadium' });
      steps.push({ type: 'opponentDiscardFromHand', count: Number(m[1]), requiresStadium: true });
      return { steps, recognizable: true };
    }
  }

  // Discard a Stadium in play (Paint Roller, Bonnie)
  if (/(?:discard|remove) any stadium card in play/.test(lower) || /discard that stadium card/.test(lower)) {
    steps.push({ type: 'discardStadium' });
    appendTrailingDraw(steps, lower);
    return { steps, recognizable: true };
  }

  // Alph Lithograph — return a Stadium in play to its owner's hand
  if (/return any stadium card in play to its player'?s? hand/.test(lower)) {
    steps.push({ type: 'returnStadiumToHand' });
    return { steps, recognizable: true };
  }

  // Alph Lithograph — only "SHUFFLE YOUR DECK!"
  if (/^\s*shuffle your deck!?\s*$/.test(lower)) {
    steps.push({ type: 'shuffleDeckOnly' });
    return { steps, recognizable: true };
  }

  // Channeler / Pokémon Ranger — remove all effects of attacks
  if (/remove all effects of attacks on/.test(lower)) {
    steps.push({ type: 'clearAttackEffects', scope: /each player/.test(lower) ? 'all' : 'own' });
    return { steps, recognizable: true };
  }

  // Reveal from the top until you find a card (Random Receiver, Quick Ball, Fast Ball)
  {
    const m = lower.match(/reveal cards from (?:the top of )?your deck until you reveal an? ([a-zé ]+?)(?: card)?[.,]/);
    if (m) {
      steps.push({ type: 'revealUntilCard', what: m[1].trim() });
      appendTrailingDraw(steps, lower);
      return { steps, recognizable: true };
    }
  }

  // Hisuian Heavy Ball / Beast Ball — trade a face-down Prize for a revealed card
  if (/look at your face-down prize cards/.test(lower)) {
    steps.push({
      type: 'lookAtFaceDownPrize',
      what: /ultra beast/.test(lower) ? 'Ultra Beast' : 'Basic',
      replace: /put this .* in its place/.test(lower),
      // Daisy's Help only looks; the Ball cards take a matching card into hand.
      take: /put it into your hand/.test(lower),
      // Nest Ball / Hisuian Heavy Ball end with "Then, shuffle your face-down Prize cards."
      shuffle: /shuffle your face-down prize cards/.test(lower),
    });
    return { steps, recognizable: true };
  }

  // Lt. Surge — put a Basic from hand into play as your Active, old Active to Bench
  if (/put a basic pokémon card from your hand into play as your active pokémon/.test(lower)) {
    steps.push({ type: 'putHandBasicAsActive' });
    return { steps, recognizable: true };
  }

  // Max Revive — put a Pokémon from your discard pile on top of your deck
  if (/put a pokémon from your discard pile on top of your deck/.test(lower)) {
    steps.push({ type: 'putDiscardOnTop', what: 'Pokémon' });
    return { steps, recognizable: true };
  }

  // Energy Reset / Energy Flow — return attached Energy to hand
  if (/put as many energy attached to your pokémon as you like into your hand/.test(lower)) {
    steps.push({ type: 'energyToHand', scope: 'allYour' });
    return { steps, recognizable: true };
  }
  if (/return any number of energy cards attached to it to your hand/.test(lower)) {
    steps.push({ type: 'energyToHand', scope: 'eachYour' });
    return { steps, recognizable: true };
  }

  // Mr. Fuji / Cassius — shuffle one of your Pokémon (and its attachments) into deck
  if (/shuffle 1 of your pokémon and all cards attached to it into your deck/.test(lower) ||
      /shuffle it and any cards attached to it into your deck/.test(lower)) {
    steps.push({
      type: 'shufflePokemonIntoDeck',
      ...(/pokémon on your bench/.test(lower) ? { benchOnly: true } : {}),
    });
    return { steps, recognizable: true };
  }

  // Volo / Giovanni's Exile — discard own Benched Pokémon (and attachments)
  if (/discard 1 of your benched pokémon v and all attached cards/.test(lower)) {
    steps.push({ type: 'discardOwnBenchPokemon', count: 1, filter: 'V' });
    return { steps, recognizable: true };
  }
  {
    const exile = lower.match(/discard up to (\d+) of your benched pokémon that have no damage counters/);
    if (exile) {
      steps.push({ type: 'discardOwnBenchPokemon', count: Number(exile[1]), filter: 'no damage counters' });
      return { steps, recognizable: true };
    }
  }

  // Karen / Lysandre's Trump Card — each player shuffles their discard pile into deck
  {
    const m = lower.match(/each player shuffles all (pokémon|cards) in (?:his or her|their) discard pile into (?:his or her|their) deck/);
    if (m) {
      steps.push({
        type: 'shuffleDiscardIntoDeck',
        scope: 'each',
        what: m[1] === 'pokémon' ? 'Pokémon' : 'all',
      });
      return { steps, recognizable: true };
    }
  }

  // Surprise Box / Return Label — move a card from the opponent's discard pile
  if (/put a card from your opponent's discard pile into their hand/.test(lower)) {
    steps.push({ type: 'opponentDiscardToHand' });
    return { steps, recognizable: true };
  }
  if (/put a card from your opponent's discard pile on the bottom of their deck/.test(lower)) {
    steps.push({ type: 'opponentDiscardToDeckBottom' });
    return { steps, recognizable: true };
  }

  // Ogre's Mask / Transformation Tome — swap in-play Pokémon with discard counterpart
  if (lower.includes('in your discard pile') && lower.includes('switch it with') &&
      lower.includes('in play')) {
    let filter = 'Pokémon';
    if (lower.includes('basic pokémon')) filter = 'Basic Pokémon';
    else if (lower.includes('ogerpon')) filter = 'Pokémon ex (Ogerpon)';
    steps.push({ type: 'swapWithDiscard', filter });
    return { steps, recognizable: true };
  }

  // Megaton Blower — mass discard opponent Tools/Special Energy + Stadium
  if (lower.includes('discard all pokémon tools and special energy') &&
      lower.includes("opponent's pokémon")) {
    steps.push({ type: 'massDiscardAttached' });
    return { steps, recognizable: true };
  }

  // Ruffian — discard one Tool and one Special Energy from opponent's Pokémon
  if (lower.includes('discard a pokémon tool and a special energy') &&
      lower.includes("opponent's pokémon")) {
    steps.push({ type: 'discardToolAndSpecialEnergy' });
    return { steps, recognizable: true };
  }

  // Redeemable Ticket / Rotom Dex — count Prize cards, shuffle into deck, redraw
  if (/count(?:ing)? your prize cards/.test(lower) && /shuffle (?:them|those cards)/.test(lower)) {
    steps.push({ type: 'reshufflePrizes' });
    return { steps, recognizable: true };
  }

  // Accompanying Flute — reveal opponent deck top, bench Basic Pokémon
  if (lower.includes("opponent's deck") && (lower.includes('onto their bench') || lower.includes("onto your opponent's bench"))) {
    const m = lower.match(/top\s+(\d+)\s+cards?/);
    steps.push({
      type: 'revealOpponentDeckBench',
      count: m ? Number(m[1]) : 5,
    });
    return { steps, recognizable: true };
  }

  // Team Rocket's Bother-Bot — face-up Prize + random hand swap
  if (lower.includes('face-down prize') && lower.includes('random card from your opponent')) {
    steps.push({ type: 'opponentPrizeHandSwap' });
    return { steps, recognizable: true };
  }

  // variable draw — one card per counted Pokémon (Awakening Drum, Morty's
  // Conviction, Emma, Jett)
  if (/draw\s+a\s+card\s+for\s+each/.test(lower)) {
    let source;
    if (lower.includes('ancient pokémon in play')) source = 'ancientInPlay';
    else if (lower.includes("opponent's benched basic pokémon")) source = 'opponentBenchBasic';
    else if (lower.includes("opponent's benched pokémon")) source = 'opponentBench';
    else if (lower.includes('opponent reveals their hand') && lower.includes('pokémon you find')) {
      source = 'opponentHandPokemon';
    } else if (lower.includes('opponent reveals their hand') && lower.includes('trainer card you find')) {
      source = 'opponentHandTrainer';
    } else if (lower.includes("opponent's mega evolution pokémon ex in play")) {
      source = 'opponentMegaExInPlay';
    } else if (lower.includes("opponent's pokémon in play")) {
      source = 'opponentPokemonInPlay';
    } else if (lower.includes('for each benched pokémon (both')) {
      source = 'allBench';
    }
    if (source) {
      steps.push({ type: 'variableDraw', source, per: 'card' });
      appendDiscardCost(steps, lower);
      return { steps, recognizable: true };
    }
  }

  // Steven's Advice — draw up to a number equal to the opponent's Pokémon in play
  if (/draw a number of cards up to the number of your opponent's pokémon in play/.test(lower)) {
    steps.push({ type: 'variableDraw', source: 'opponentPokemonInPlay', per: 'card' });
    return { steps, recognizable: true };
  }

  // Brassius — count hand, shuffle in, draw count+1
  if (
    lower.includes('count the cards in your hand') &&
    lower.includes('shuffle those cards into your deck') &&
    lower.includes('draw that many cards plus')
  ) {
    steps.push({ type: 'countShuffleDrawPlus' });
    return { steps, recognizable: true };
  }

  // shuffle from discard into deck (Energy Recycler, Sacred Ash, Great Haul
  // Net, Super Rod — "from your discard pile back into your deck")
  if (lower.includes('from your discard pile') && /(?:back )?into your deck/.test(lower)) {
    // Homebrew Steven's Resolve: "Flip 2 coins. For each heads, shuffle a card from your discard
    // pile back into your deck." — any card, one per heads.
    const perHeadsAny = lower.match(
      /^flip (\d+) coins\. for each heads, shuffle an? card from your discard pile (?:back )?into your deck/
    );
    if (perHeadsAny) {
      steps.push({ type: 'shuffleFromDiscard', what: 'card', coins: Number(perHeadsAny[1]), perHeads: 1 });
      return { steps, recognizable: true };
    }
    // Electrocharger (Team Up): "Flip 2 coins. For each heads, shuffle an Electropower card …".
    const perHeads = lower.match(
      /^flip (\d+) coins\. for each heads, shuffle an? ([^.]+?) card from your discard pile into your deck/
    );
    if (perHeads) {
      steps.push({ type: 'shuffleFromDiscard', what: 'card', nameFilter: perHeads[2], coins: Number(perHeads[1]), perHeads: 1 });
      return { steps, recognizable: true };
    }
    // Lana's Fishing Rod (Cosmic Eclipse): one Pokémon and one Pokémon Tool card.
    if (/shuffle a pokémon and a pokémon tool card from your discard pile into your deck/.test(lower)) {
      steps.push({ type: 'shuffleFromDiscard', choices: [{ what: 'Pokémon', count: 1 }, { what: 'Pokémon Tool', count: 1 }] });
      return { steps, recognizable: true };
    }
    // Special Charge (Steam Siege): "Shuffle 2 Special Energy cards …".
    const special = lower.match(/shuffle (?:up to )?(\d+) special energy cards? from your discard pile/);
    if (special) {
      steps.push({ type: 'shuffleFromDiscard', what: 'Special Energy', count: Number(special[1]) });
      return { steps, recognizable: true };
    }
    const countMatch = lower.match(/shuffle\s+(?:up to\s+)?(\d+)/);
    const count = countMatch ? Number(countMatch[1]) : 5;
    // "up to 3 {W} Pokémon" / "up to 3 Basic {W} Energy cards" (Great Haul Net's modes).
    const typed = lower.match(/shuffle\s+(?:up to\s+)?\d+\s+(basic\s+)?\{([a-z])\}\s+(pokémon|energy)/);
    let what = 'card';
    if (typed) what = typed[3] === 'energy' ? `Basic {${typed[2].toUpperCase()}} Energy` : `{${typed[2].toUpperCase()}} Pokémon`;
    else if (lower.includes('pokémon') && lower.includes('basic energy')) what = 'Pokémon or Basic Energy';
    else if (lower.includes('basic energy')) what = 'Basic Energy';
    else if (lower.includes('pokémon')) what = 'Pokémon';
    else {
      // Pal Pad (sm5-132): "Shuffle 2 Supporter cards from your discard pile into your deck."
      const kind = lower.match(/shuffle\s+(?:up to\s+)?\d+\s+([a-z ]+?) cards? from your discard pile/)?.[1];
      const known = kind ? knownKindWhat(kind) : null;
      if (known) what = known;
    }
    steps.push({ type: 'shuffleFromDiscard', what, count });
    return { steps, recognizable: true };
  }

  // apply Special Conditions (Dangerous Laser, Dark Bell, Yell Horn, Imakuni?)
  if ((lower.includes(' is now ') || lower.includes(' are now ')) && !lower.includes('flip a coin')) {
    const conditions = [];
    if (lower.includes('burned')) conditions.push('Burned');
    if (lower.includes('confused')) conditions.push('Confused');
    if (lower.includes('poisoned')) conditions.push('Poisoned');
    if (lower.includes('asleep')) conditions.push('Asleep');
    if (lower.includes('paralyzed')) conditions.push('Paralyzed');
    if (conditions.length) {
      if (lower.includes("opponent's active pokémon is now") || lower.includes("opponent's active pokémon are now")) {
        steps.push({ type: 'applyStatus', target: 'opponentActive', conditions });
        return { steps, recognizable: true };
      }
      if (/both active pokémon are now/.test(lower)) {
        steps.push({ type: 'applyStatus', target: 'bothActiveAll', conditions });
        return { steps, recognizable: true };
      }
      if (lower.includes('both active') && lower.includes('non-{d}') && lower.includes('confused')) {
        steps.push({ type: 'applyStatus', target: 'bothActiveNonDark', conditions: ['Confused'] });
        return { steps, recognizable: true };
      }
      if (/your active pokémon is now/.test(lower)) {
        steps.push({ type: 'applyStatus', target: 'ownActive', conditions });
        return { steps, recognizable: true };
      }
    }
  }

  // Eri — reveal opponent hand, discard Items found there
  if (lower.includes('opponent reveals their hand') && lower.includes('discard') && lower.includes('item')) {
    const m = lower.match(/discard up to (\d+) item cards?/);
    steps.push({
      type: 'revealOpponentHandDiscard',
      what: 'Item',
      count: m ? Number(m[1]) : 2,
      upTo: /discard up to \d+ item/.test(lower),
    });
    return { steps, recognizable: true };
  }

  // Ortega / Energy Swatter — reveal hand, put chosen card on bottom
  if (lower.includes('opponent reveals their hand') && lower.includes('bottom of their deck')) {
    const what = lower.includes('energy card') ? 'Energy' : 'card';
    const step = { type: 'opponentHandBottom', what };
    if (lower.includes('opponent may draw')) step.optionalOpponentDraw = true;
    steps.push(step);
    return { steps, recognizable: true };
  }

  // Peeking Red Card — optional: opponent shuffles their WHOLE hand into their
  // deck, then draws that many. The Morty branch below grabbed it and shuffled
  // 1 card with no draw (audit S&M, §2).
  if (/shuffle those cards into their deck, then draw that many cards/.test(lower)) {
    steps.push({ type: 'opponentHandShuffleDeck', what: 'card', all: true, drawThatMany: true });
    return { steps, recognizable: true };
  }

  // Morty / Team Rocket's Evil Deeds / Rocket's Sneak Attack — look at (or
  // reveal) the opponent's hand, then shuffle chosen card(s) into their deck.
  if (
    /shuffles? (?:that|those) cards? into (?:his or her|their) deck/.test(lower) &&
    /(?:look at your opponent'?s? hand|opponent reveals (?:their|his or her) hand)/.test(lower)
  ) {
    const m = lower.match(/choose\s+(\d+|up to \d+)\s+(?:cards?|of them)/);
    const step = {
      type: 'opponentHandShuffleDeck',
      count: m ? Number(m[1].replace(/[^0-9]/g, '')) : 1,
      what: lower.includes('trainer card') ? 'Trainer' : 'card',
    };
    if (m && /up to/.test(m[1])) step.upTo = true;
    if (lower.includes('opponent may draw')) step.optionalOpponentDraw = true;
    steps.push(step);
    return { steps, recognizable: true };
  }

  // Nita — put an Energy from the opponent's Active Pokémon on top of their deck
  if (/put an energy (?:from|attached to) your opponent'?s? active pokémon on top of (?:their|his or her) deck/.test(lower)) {
    steps.push({ type: 'opponentActiveEnergyToDeck' });
    return { steps, recognizable: true };
  }

  // Meddling Memo — opponent counts/shuffles hand to bottom, then redraws
  if (lower.includes('counts the cards in their hand') && lower.includes('bottom of their deck')) {
    steps.push({ type: 'opponentCountShuffleDraw' });
    return { steps, recognizable: true };
  }

  // Hand Trimmer — each player discards until N (opponent first)
  if (lower.includes('each player discards cards from their hand until they have')) {
    const m = lower.match(/until they have\s+(\d+)\s+cards? in their hand/);
    steps.push({
      type: 'eachPlayerDiscardUntil',
      count: m ? Number(m[1]) : 5,
      opponentFirst: lower.includes('opponent discards first'),
    });
    return { steps, recognizable: true };
  }

  // Xerosic's Machinations — opponent discards until N
  if (lower.includes('your opponent discards cards from their hand until they have')) {
    const m = lower.match(/until they have\s+(\d+)\s+cards? in their hand/);
    steps.push({
      type: 'opponentDiscardUntil',
      count: m ? Number(m[1]) : 3,
    });
    return { steps, recognizable: true };
  }

  // Opponent-hand Basic Pokémon placed onto the opponent's Bench (Erika's
  // Invitation, Captivating Poké Puff, Erika's Perfume)
  if (
    /put (?:a|any number of) basic pokémon you find there onto your opponent'?s? bench/.test(lower) ||
    (/look at your opponent'?s? hand/.test(lower) && /put any number of them onto your opponent'?s? bench/.test(lower))
  ) {
    steps.push({
      type: 'opponentHandToBenchBasic',
      anyNumber: lower.includes('any number'),
      switchActive: /switch in that pokémon/.test(lower),
    });
    return { steps, recognizable: true };
  }

  // Jessie & James — each player discards N from hand (opponent first)
  {
    const m = lower.match(/each player discards\s+(\d+)\s+cards? from (?:his or her|their) hand/);
    if (m) {
      steps.push({ type: 'eachPlayerDiscardFromHand', count: Number(m[1]), opponentFirst: /opponent discards first/.test(lower) });
      return { steps, recognizable: true };
    }
  }

  // Erika — each player draws up to N (you first)
  {
    const m = lower.match(/each player may draw up to\s+(\d+)\s+cards?/);
    if (m) {
      steps.push({ type: 'eachPlayerDraw', count: Number(m[1]) });
      return { steps, recognizable: true };
    }
  }

  // Seeker — each player returns 1 Benched Pokémon (and attachments) to hand
  if (/each player returns 1 of (?:his or her|their) benched pokémon/.test(lower)) {
    steps.push({ type: 'eachPlayerReturnBench' });
    return { steps, recognizable: true };
  }

  // Wicke — each player shuffles hand into deck, then draws that many
  if (/each player counts the cards in (?:his or her|their) hand, shuffles those cards into (?:his or her|their) deck, then draws that many/.test(lower)) {
    steps.push({ type: 'eachPlayerShuffleHandDraw' });
    return { steps, recognizable: true };
  }

  // Hugh — each player normalizes their hand to N by drawing or discarding
  {
    const m = lower.match(/each player either draws or discards? cards? until (?:he or she|they) has? (\d+) cards/);
    if (m) {
      steps.push({ type: 'eachPlayerHandToFive', count: Number(m[1]), opponentFirst: /opponent does this first/.test(lower) });
      return { steps, recognizable: true };
    }
  }

  // Buddy-Buddy Rescue — each player recovers a Pokémon from their discard
  if (/each player puts a pokémon from (?:his or her|their) discard pile into (?:his or her|their) hand/.test(lower)) {
    steps.push({ type: 'eachPlayerRecoverPokemon' });
    return { steps, recognizable: true };
  }

  // Psychic's Third Eye / Secret Mission — discard any number from hand, then draw that many
  if (
    /discard as many (?:other )?cards as you (?:like|want) from your hand and draw that many/.test(lower) ||
    /discard as many cards as you like from your hand\.? then,? draw that many/.test(lower)
  ) {
    if (/look at your opponent'?s? hand|opponent reveals (?:his or her|their) hand/.test(lower)) {
      steps.push({ type: 'lookAtOpponentHand' });
    }
    steps.push({ type: 'discardAnyThenDraw' });
    return { steps, recognizable: true };
  }

  // Ghetsis — opponent shuffles all Item cards from hand into deck; you draw that many
  if (/shuffles all item cards found there into (?:his or her|their) deck/.test(lower)) {
    steps.push({ type: 'opponentHandShuffleItemsDraw' });
    return { steps, recognizable: true };
  }

  // Chill Teaser Toy — return attached Energy to opponent's hand
  if (lower.includes("put an energy attached to 1 of your opponent's pokémon into their hand")) {
    steps.push({
      type: 'discardEnergyFromOpponent',
      energy: 'any Energy',
      count: 1,
      scope: '1 Pokémon',
      action: 'returnToHand',
    });
    return { steps, recognizable: true };
  }

  // Giacomo — discard Special Energy from each opponent Pokémon
  if (lower.includes('discard a special energy from each of your opponent')) {
    steps.push({
      type: 'discardEnergyFromOpponent',
      energy: 'Special Energy',
      count: 1,
      scope: 'each Pokémon',
    });
    return { steps, recognizable: true };
  }

  // Enhanced Hammer — discard Special Energy from 1 opponent Pokémon
  if (lower.includes('discard a special energy from 1 of your opponent')) {
    steps.push({
      type: 'discardEnergyFromOpponent',
      energy: 'Special Energy',
      count: 1,
      scope: '1 Pokémon',
    });
    return { steps, recognizable: true };
  }

  // "Choose 1 Energy card attached to 1 of your opponent's Pokémon and discard
  // it" (Energy Removal, Energy Removal 2)
  if (/choose 1 energy card attached to 1 of your opponent's pokémon and discard/.test(lower)) {
    steps.push({ type: 'discardEnergyFromOpponent', energy: 'any Energy', count: 1, scope: '1 Pokémon' });
    return { steps, recognizable: true };
  }

  // Discard an Energy "attached to" an opponent's Pokémon (Team Flare Grunt,
  // Enhanced Hammer, Plumeria). Optional preceding "discard N cards" cost.
  const oppAttachedEnergy = lower.match(/discard (?:a|an) (special )?energy (?:card )?attached to (?:1 of )?your opponent/);
  if (oppAttachedEnergy) {
    steps.push({
      type: 'discardEnergyFromOpponent',
      energy: oppAttachedEnergy[1] ? 'Special Energy' : 'any Energy',
      count: 1,
      scope: '1 Pokémon',
    });
    appendDiscardCost(steps, lower);
    return { steps, recognizable: true };
  }

  // Super Energy Removal — discard up to N Energy from an opponent's Pokémon
  {
    const removal = lower.match(/choose 1 of your opponent's pokémon and up to (\d+) energy cards attached to it/);
    if (removal) {
      steps.push({ type: 'discardEnergyFromOpponent', energy: 'any Energy', count: Number(removal[1]), upTo: true, scope: '1 Pokémon' });
      return { steps, recognizable: true };
    }
  }

  // Faba — choose an opponent Pokémon's Tool/Special Energy, or any Stadium,
  // and put it in the Lost Zone (the Xerosic branch below discarded instead).
  if (
    /choose a pokémon tool or special energy card attached to 1 of your opponent'?s pokémon, or any stadium card in play, and put it in the lost zone/.test(
      lower
    )
  ) {
    steps.push({ type: 'toolOrStadiumToLostZone', side: 'opponent', includeSpecialEnergy: true });
    return { steps, recognizable: true };
  }

  // Xerosic — choose a Tool or Special Energy on any Pokémon and discard it
  if (lower.includes('choose a pokémon tool or special energy card')) {
    steps.push({ type: 'discardFromOpponent', target: "a Pokémon Tool or Special Energy card attached to a Pokémon in play" });
    appendDiscardCost(steps, lower);
    return { steps, recognizable: true };
  }

  // Rust Syndicate Grunt / generic — discard any Energy from 1 opponent Pokémon
  if (lower.includes('discard an energy from 1 of your opponent')) {
    steps.push({
      type: 'discardEnergyFromOpponent',
      energy: 'any Energy',
      count: 1,
      scope: '1 Pokémon',
    });
    return { steps, recognizable: true };
  }

  // Hole-Digging Shovel — mill top N of your deck
  if (lower.includes('discard the top') && lower.includes('cards of your deck')) {
    const m = lower.match(/discard the top\s+(\d+)\s+cards? of your deck/);
    const attach = lower.match(
      /if any of those cards are basic energy cards, attach them to (1 of your (?:benched )?(?:\{[a-z]\} )?pokémon)/
    );
    steps.push({
      type: 'millSelf',
      count: m ? Number(m[1]) : 2,
      ...(attach ? { attachEnergyTo: attach[1] } : {}),
    });
    return { steps, recognizable: true };
  }

  // ── legacy mechanisms (batch 11) ────────────────────────────────────────
  // Moomoo Milk / Moo-Moo Milk — choose 1, flip 2 coins, heal per heads
  const milkFlips = lower.match(/choose 1 of your pokémon\. flip (\d+) coins/);
  if (milkFlips &&
      /(?:for each heads, remove \d+ damage counters?|remove \d+ damage counters? times the number of heads)/.test(lower)) {
    const m = lower.match(/for each heads, remove (\d+) damage counters?/) ||
      lower.match(/remove (\d+) damage counters? times the number of heads/);
    steps.push({ type: 'healPerHeads', coins: Number(milkFlips[1]), perHeads: m ? Number(m[1]) : 3 });
    return { steps, recognizable: true };
  }

  // Tropical Wind — coin: heal each Active, else Sleep each Active
  if (/if heads, remove (\d+) damage counters from each active pokémon/.test(lower) && /if tails/.test(lower)) {
    const m = lower.match(/if heads, remove (\d+) damage counters from each active pokémon/);
    steps.push({
      type: 'coinFlip',
      heads: [{ type: 'healEachActive', amount: Number(m[1]), scope: 'all' }],
      tails: [{ type: 'applyStatus', target: 'bothActiveAll', conditions: ['Asleep'] }],
    });
    return { steps, recognizable: true };
  }

  // Brock / Erika's Kindness — remove N damage counters from each Pokémon
  {
    const m = lower.match(/remove (\d+) damage counters? from each (?:pokémon|of your pokémon)/);
    if (m) {
      steps.push({
        type: 'healEachActive',
        amount: Number(m[1]),
        scope: /yours and your opponent's|each pokémon \(/.test(lower) ? 'all' : 'own',
      });
      return { steps, recognizable: true };
    }
  }

  // Riley / Rival — reveal top N, the opponent picks which to keep
  {
    let m = lower.match(/reveal the top (\d+) cards of your deck and have your opponent choose (\d+)/);
    if (m) {
      steps.push({
        type: 'opponentChoosesFromTop',
        count: Number(m[1]),
        chosen: Number(m[2]),
        chosenTo: /discard the chosen/.test(lower) ? 'discard' : 'hand',
        restTo: /put the remaining cards into your hand/.test(lower) ? 'hand' : 'top',
      });
      return { steps, recognizable: true };
    }
    m = lower.match(/reveal the top (\d+) cards of your deck\. your opponent chooses (\d+)/);
    if (m) {
      steps.push({ type: 'opponentChoosesFromTop', count: Number(m[1]), chosen: Number(m[2]), chosenTo: 'hand', restTo: 'top' });
      return { steps, recognizable: true };
    }
  }

  // Energy Retrieval / Super Energy Retrieval — trade hand cards for basic Energy
  {
    const m = lower.match(/trade\s+(\d+)\s+of the other cards in your hand for (up to )?(\d+) basic energy/);
    if (m) {
      steps.push({ type: 'discardCost', count: Number(m[1]) });
      steps.push({ type: 'recursion', what: 'Basic Energy', count: Number(m[3]), from: 'discard', ...(m[2] ? { upTo: true } : {}) });
      return { steps, recognizable: true };
    }
  }

  // Team Rocket's Handiwork — flip 2 coins, mill N per heads
  {
    const m = lower.match(/flip (\d+) coins\. for each heads, discard (a card|\d+ cards?) from the top of your opponent's deck/);
    if (m) {
      steps.push({ type: 'millPerHeads', coins: Number(m[1]), per: m[2] === 'a card' ? 1 : parseInt(m[2], 10) });
      return { steps, recognizable: true };
    }
  }

  // Gym Badge — flip until tails, draw a card per heads
  if (/flip a coin until you get tails\. for each heads, draw a card/.test(lower)) {
    steps.push({ type: 'flipUntilTailsDraw' });
    return { steps, recognizable: true };
  }

  // Tool Retriever — return attached Pokémon Tools to hand
  {
    const m = lower.match(/choose up to (\d+) pokémon tool cards attached to your pokémon and put them into your hand/);
    if (m) {
      steps.push({ type: 'toolsToHand', count: Number(m[1]) });
      return { steps, recognizable: true };
    }
  }

  // Switching Cups — swap a card in hand with the top card of your deck
  if (/switch a card from your hand with the top card of your deck/.test(lower)) {
    steps.push({ type: 'switchHandWithTop' });
    return { steps, recognizable: true };
  }

  // Caitlin — put any number from hand on the bottom, draw that many
  if (/put as many cards from your hand as you like on the bottom of your deck/.test(lower)) {
    steps.push({ type: 'putHandBottomThenDraw' });
    return { steps, recognizable: true };
  }

  // Team Skull Grunt / Sidney — opponent reveals hand; discard Energy / any cards
  if (/opponent reveals (?:their|his or her) hand\.? discard (\d+) energy cards? from it/.test(lower)) {
    steps.push({ type: 'revealOpponentHandDiscard', what: 'Energy', count: Number(lower.match(/discard (\d+) energy/)[1]) });
    return { steps, recognizable: true };
  }
  if (/discard up to (\d+) in any combination of/.test(lower)) {
    steps.push({
      type: 'revealOpponentHandDiscard',
      what: 'card',
      count: Number(lower.match(/discard up to (\d+)/)[1]),
      upTo: true,
    });
    return { steps, recognizable: true };
  }

  // Fan of Waves — Special Energy to the bottom of the opponent's deck
  if (/put a special energy attached to 1 of your opponent's pokémon on the bottom of their deck/.test(lower)) {
    steps.push({ type: 'sendEnergyToDeckBottom', energy: 'Special Energy' });
    return { steps, recognizable: true };
  }

  // Eneporter — move a Special Energy between the opponent's Pokémon
  if (/move a special energy from 1 of your opponent's pokémon to another of their pokémon/.test(lower)) {
    steps.push({ type: 'moveEnergyOpponent', energy: 'Special Energy' });
    return { steps, recognizable: true };
  }

  // Hypnotoxic Laser — Poison the opponent's Active, then coin for Asleep
  if (/your opponent's active pokémon is now poisoned\. flip a coin/.test(lower)) {
    steps.push({ type: 'applyStatus', target: 'opponentActive', conditions: ['Poisoned'] });
    if (/if heads/.test(lower)) {
      steps.push({ type: 'coinFlip', heads: [{ type: 'applyStatus', target: 'opponentActive', conditions: ['Asleep'] }], tails: [] });
    }
    return { steps, recognizable: true };
  }

  // Professor Cozmo's Discovery — heads draw the bottom N, tails the top M
  {
    const m = lower.match(/if heads, draw the bottom (\d+) cards/);
    if (m) {
      const t = lower.match(/if tails, draw the top (\d+) cards/);
      steps.push({
        type: 'coinFlip',
        heads: [{ type: 'drawBottom', count: Number(m[1]) }],
        tails: [{ type: 'draw', count: t ? Number(t[1]) : 2 }],
      });
      return { steps, recognizable: true };
    }
  }

  // Maintenance — shuffle N cards from hand into deck, then draw
  {
    const m = lower.match(/shuffle (\d+)(?: of the other)? cards? from your hand into your deck/);
    if (m && /draw a card|draw \d+ cards/.test(lower)) {
      const d = lower.match(/draw (\d+) cards?/);
      steps.push({ type: 'shuffleHandCardsThenDraw', count: Number(m[1]), draw: d ? Number(d[1]) : 1 });
      return { steps, recognizable: true };
    }
  }

  // First Ticket — pre-game coin: you go first
  if (/before you flip a coin to decide who goes first/.test(lower)) {
    steps.push({ type: 'passive', detail: 'Pre-game: you go first (skip the coin flip).' });
    return { steps, recognizable: true };
  }

  // ── legacy mechanisms (batch 12) ────────────────────────────────────────
  // Ether / Gutsy Pickaxe — reveal the top card; attach it if it is Energy
  {
    const m = lower.match(/reveal the top card of your deck\. if that card is an? ([a-zé{}]+(?: [a-zé{}]+)?) energy card, attach it to 1 of your (?:benched )?pokémon/);
    if (m) {
      steps.push({
        type: 'revealTopEnergy',
        energy: m[1].trim(),
        toBench: lower.includes('benched pokémon'),
        // Gutsy Pickaxe puts the non-matching card into hand; Ether leaves it on top.
        restTo: /put it into your hand/.test(lower) ? 'hand' : 'top',
      });
      return { steps, recognizable: true };
    }
  }

  // Lure Ball — flip 3 coins, take an Evolution card per heads
  const lureFlips = lower.match(/flip (\d+) coins\. for each heads, choose an evolution card from your discard pile/);
  if (lureFlips) {
    steps.push({ type: 'recursion', what: 'Evolution', from: 'discard', count: Number(lureFlips[1]), perHeads: true });
    return { steps, recognizable: true };
  }

  // Fisherman — take up to 4 basic Energy from the discard pile
  const fishedEnergy = lower.match(/choose (\d+) basic energy cards? from your discard pile/);
  if (fishedEnergy) {
    steps.push({ type: 'recursion', what: 'Basic Energy', from: 'discard', count: Number(fishedEnergy[1]) });
    return { steps, recognizable: true };
  }

  // Super Energy Removal 2 — double coin: strip all Energy from an Active
  if (/if both are heads, discard all energy cards attached to the defending pokémon/.test(lower)) {
    steps.push({
      type: 'coinFlip',
      heads: [{ type: 'discardAllEnergyFromActive', side: 'opponent' }],
      tails: [{ type: 'discardAllEnergyFromActive', side: 'self' }],
    });
    return { steps, recognizable: true };
  }

  // Fervor — show the top 3, take Energy, discard the rest
  const shownTop = lower.match(/show the top (\d+) cards of your deck to all players/);
  if (shownTop) {
    steps.push({ type: 'lookAtTop', count: Number(shownTop[1]), pick: 'Energy', destination: 'hand' });
    return { steps, recognizable: true };
  }

  // Mary's Request — draw 1, plus 2 more without a Stage 2 in play
  if (/^draw a card\.? if you don't have any stage 2/.test(lower)) {
    steps.push({ type: 'draw', count: 1 });
    steps.push({ type: 'passive', detail: 'Draw 2 more cards if you have no Stage 2 Pokémon in play.' });
    return { steps, recognizable: true };
  }

  // Oracle — choose 2 cards from the deck, put them on top
  {
    const m = lower.match(/choose (\d+) cards? from your deck and shuffle the rest of your deck/);
    if (m) {
      steps.push({ type: 'searchToTop', count: Number(m[1]) });
      return { steps, recognizable: true };
    }
  }

  // Pokémon Center — heal all your Pokémon, then discard their attached Energy
  if (/remove all damage counters from all of your own pokémon with damage counters on them, then discard all energy/.test(lower)) {
    steps.push({ type: 'healAllOwnAndDiscardEnergy' });
    return { steps, recognizable: true };
  }

  // Pokémon Nurse — heal 1 Pokémon, then discard its attached Energy
  if (/remove all damage counters from 1 of your pokémon\. then discard all energy cards attached to it/.test(lower)) {
    steps.push({ type: 'healOneDiscardEnergy' });
    return { steps, recognizable: true };
  }

  // Giovanni's Last Resort — heal 1, then discard your hand
  if (/remove all damage counters from 1 of your pokémon with giovanni in its name\. then discard your hand/.test(lower)) {
    steps.push({ type: 'heal', target: 'Giovanni Pokémon' });
    steps.push({ type: 'discardHandThenDraw', count: 0 });
    return { steps, recognizable: true };
  }

  // ── legacy mechanisms (batch 13) ────────────────────────────────────────
  // Erika / Computer Error — you draw up to N, then the opponent draws up to N
  {
    const m = lower.match(/you may draw up to\s+(\d+)\s+cards?,? then your opponent may draw up to\s+(\d+)\s+cards?/);
    if (m) {
      steps.push({ type: 'eachPlayerDraw', count: Number(m[1]) });
      return { steps, recognizable: true };
    }
  }

  // Holon Farmer — discard a card, then recycle basic Energy + Pokémon to the top
  const farmed = lower.match(/search your discard pile for (\d+) basic energy cards? and any combination of (\d+) basic pokémon or evolution cards/);
  if (farmed) {
    steps.push({ type: 'discardCost', count: 1 });
    steps.push({ type: 'shuffleFromDiscard', choices: [{ what: 'Basic Energy', count: Number(farmed[1]) }, { what: 'Basic Pokémon', count: Number(farmed[2]) }] });
    return { steps, recognizable: true };
  }

  // Holon Lass — discard a card, then dig the top for Energy
  if (/count the total number of prize cards left/.test(lower) && /look at that many cards from the top of your deck, choose as many energy cards/.test(lower)) {
    steps.push({ type: 'discardCost', count: 1 });
    steps.push({ type: 'lookAtTop', count: 6, pick: 'Energy', destination: 'hand' });
    return { steps, recognizable: true };
  }

  // Poké Healer + — play 2: remove 8 damage counters and all Special Conditions
  if (/you may play 2 poké healer \+ at the same time/.test(lower)) {
    steps.push({ type: 'healAmount', amount: 8, target: 'Active Pokémon', cure: true });
    return { steps, recognizable: true };
  }

  // New Pokédex / Pokédex — look at the top and rearrange them
  {
    const m = lower.match(/look at up to\s+(\d+)\s+cards from the top of your deck and rearrange/);
    if (m) {
      steps.push({ type: 'rearrangeTop', count: Number(m[1]) });
      return { steps, recognizable: true };
    }
  }

  // Trash Exchange — shuffle the discard pile in, then mill that many
  if (/count the number of cards in your discard pile and shuffle them into your deck\. then discard that many cards from the top of your deck/.test(lower)) {
    steps.push({ type: 'shuffleDiscardThenMill' });
    return { steps, recognizable: true };
  }

  // Tormenting Spray — discard a random Supporter from the opponent's hand
  if (/choose a random card from your opponent's hand\. your opponent reveals that card\. if it's a supporter card, discard it/.test(lower)) {
    steps.push({ type: 'discardRandomOpponentHandIfSupporter' });
    return { steps, recognizable: true };
  }

  // ── Lost Zone cards (batch 14) ──────────────────────────────────────────
  // Lost Vacuum — hand card to the Lost Zone, then a Tool/Stadium there
  if (/choose a pokémon tool attached to any pokémon, or any stadium in play, and put it in the lost zone/.test(lower)) {
    if (/put another card from your hand in the lost zone/.test(lower)) {
      steps.push({ type: 'lostZoneCost', count: 1 });
    }
    steps.push({ type: 'toolOrStadiumToLostZone' });
    return { steps, recognizable: true };
  }

  // Lost Blender — 2 hand cards to the Lost Zone, then draw a card
  const blended = lower.match(/put (a card|\d+ cards?) from your hand in the lost zone\. if you do, draw (a card|\d+ cards?)/);
  if (blended) {
    const cards = (phrase) => (phrase === 'a card' ? 1 : parseInt(phrase, 10));
    steps.push({ type: 'lostZoneCost', count: cards(blended[1]) });
    steps.push({ type: 'draw', count: cards(blended[2]) });
    return { steps, recognizable: true };
  }

  // Mars' Bargain (customhb-1176, from cardback): hand cards to the Lost Zone, the opponent's top cards follow.
  const bargain = lower.match(
    /^put up to (\d+) cards? from your hand (?:in|into) the lost zone\. for each card you put (?:in|into) the lost zone in this way, put the top card of your opponent's deck (?:in|into) the lost zone\.?$/
  );
  if (bargain) {
    steps.push({ type: 'lostZoneHandPerOpponentTop', count: Number(bargain[1]) });
    return { steps, recognizable: true };
  }

  // Quaking Hammer (customhb-333): N Energy from 1 opponent Pokémon to the Lost Zone.
  const hammer = lower.match(
    /choose 1 of your opponent's pokémon and move (\d+) energy (?:cards? )?attached to it to the lost zone/
  );
  if (hammer) {
    steps.push({ type: 'sendEnergiesToLostZoneFromOneHost', energy: 'Energy', count: Number(hammer[1]) });
    return { steps, recognizable: true };
  }

  // Lost Remover — an opponent's Special Energy to the Lost Zone
  if (/put 1 special energy card attached to 1 of your opponent's pokémon in the lost zone/.test(lower)) {
    steps.push({ type: 'sendEnergyToLostZone', energy: 'Special Energy' });
    return { steps, recognizable: true };
  }

  // Lysandre Prism Star — one opponent discard card to the Lost Zone per {R} Pokémon
  if (/for each of your \{r\} pokémon in play, put a card from your opponent's discard pile in the lost zone/.test(lower)) {
    steps.push({ type: 'opponentDiscardToLostZonePerPokemon', energyType: '{R}' });
    return { steps, recognizable: true };
  }

  // ── passive / turn-scoped / conditional effects ─────────────────────────
  // Recognized (recognizable: true) but not stepped — they are modifiers or
  // conditional effects that apply automatically or over a turn, and must NOT
  // fall through to the bare-draw branch. A short `detail` is attached so the
  // announcement is descriptive instead of a generic "passive".

  // Cyrus Prism Star — the opponent keeps 2 Benched Pokémon; the rest shuffle
  // into their deck (with everything attached to them).
  if (/your opponent chooses 2 benched pokémon and shuffles the others/.test(lower)) {
    steps.push({ type: 'opponentShuffleBenchToDeck' });
    return { steps, recognizable: true };
  }

  // Ultra Forest Kartenvoy — Ultra Beasts ignore defender effects this turn
  if (
    /during this turn, damage from your ultra beasts' attacks isn't affected by any effects on your opponent's active pokémon/.test(
      lower
    )
  ) {
    steps.push({ type: 'ignoreDefenderEffectsTurn', ultraBeast: true });
    return { steps, recognizable: true };
  }

  // Recall (Gym Heroes 116) — this turn the Active may use its previous Evolutions' attacks
  // (design 049; the grant itself is read by reduce.mjs grantedAttacksFor).
  if (
    /for your attack this turn, your active pok[eé]mon can use any attack from its basic pok[eé]mon card or any evolution card attached to it/.test(
      lower
    )
  ) {
    steps.push({ type: 'evolutionAttacksTurn' });
    return { steps, recognizable: true };
  }

  // Lt. Surge's Strategy (HIF 60): "During this turn, you can play 3 Supporter cards
  // (including this card)." Its play condition is read by trainerPlayCondition.
  {
    const supporters = lower.match(/during this turn, you can play (\d+) supporter cards \(including this card\)/);
    if (supporters) {
      steps.push({ type: 'supporterLimitTurn', count: Number(supporters[1]) });
      return { steps, recognizable: true };
    }
  }

  // Will — choose the first coin flip this turn
  if (lower.includes('choose heads or tails for the first coin flip')) {
    steps.push({ type: 'chooseFirstCoin' });
    return { steps, recognizable: true };
  }

  // Mars — draw 2, then discard a random card from the opponent's hand. Must
  // run before the leading-draw block below, which would return draw-only.
  {
    const mars = lower.match(
      /^draw (\d+) cards?\. if you do, discard a random card from your opponent's hand/
    );
    if (mars) {
      steps.push({ type: 'draw', count: Number(mars[1]) });
      steps.push({
        type: 'discardRandomOpponentHandIfSupporter',
        any: true,
        count: 1,
        // "If you do": the discard follows the draw, it is not unconditional.
        requiresDraw: true,
      });
      return { steps, recognizable: true };
    }
  }

  // A card whose *primary* clause is an unconditional "Draw N cards." must
  // still execute that draw, even when a later clause trips a passive keyword
  // (Aroma Lady, Buck's Training, Professor Kukui, Emcee's Hype). The passive
  // fallback below otherwise swallowed the whole card.
  const leadingDraw = lower.match(/^\s*draw\s+(\d+)\s+cards?\b/);
  if (leadingDraw) {
    const leadingSteps = [{ type: 'draw', count: Number(leadingDraw[1]) }];
    if (isPassiveText(lower)) {
      leadingSteps.push({ type: 'passive', detail: passiveDetail(lower) });
    }
    return { steps: leadingSteps, recognizable: true };
  }

  if (isPassiveText(lower)) {
    return { steps: [{ type: 'passive', detail: passiveDetail(lower) }], recognizable: true };
  }

  // bare draw (standalone, e.g. "Draw 2 cards." / "Then, draw 3 cards.")
  // placed LAST so compound effects are handled by their primary branch,
  // and only truly standalone draws fall through here
  if (/draw\s+(\d+)\s+cards?/.test(lower)) {
    const m = lower.match(/draw\s+(\d+)\s+cards?/);
    steps.push({ type: 'draw', count: Number(m[1]) });
    return { steps, recognizable: true };
  }

  return { steps: [], recognizable: false };
}

// Human-readable guidance for each step — this is what gets announced.
function lookRestText(step) {
  if (step.drawIfNoneTaken) return `otherwise discard it and draw ${step.drawIfNoneTaken}`;
  if (step.restTo === 'discard') return 'discard the rest';
  if (step.restTo === 'lostZone') return 'put the rest in the Lost Zone';
  if (step.restTo === 'bottomOrdered') return 'put the rest back on the bottom of your deck in any order';
  if (step.restToBottom) return 'shuffle the rest onto the bottom of your deck';
  return 'shuffle the rest';
}

function describeNameFilter(step) {
  if (!step.nameFilter) return '';
  return step.what === 'card' ? ` named "${step.nameFilter}"` : ` with "${step.nameFilter}" in its name`;
}

export function describeStep(step) {
  const text = describeStepBody(step);
  return step.requiresHandCost ? `If you discarded the cards: ${text}` : text;
}

function describeStepBody(step) {
  switch (step.type) {
    case 'optionalDiscardCost': return `You may discard ${step.count} other cards from your hand (optional cost).`;
    case 'draw':
      if (step.perLostZone) {
        return `Draw ${step.count} card${step.count > 1 ? 's' : ''} for each card in your Lost Zone.`;
      }
      return `Draw ${step.count} card${step.count > 1 ? 's' : ''}.`;
    case 'drawUntil': {
      const describe = (target) => {
        if (target && typeof target === 'object') {
          if (target.kind === 'opponentHand') return 'as many cards as your opponent';
          if (target.kind === 'opponentHandPlus') return `${target.n} more card${target.n === 1 ? '' : 's'} than your opponent`;
          return String(target.n ?? 5);
        }
        return String(target ?? 5);
      };
      return `Draw cards until you have ${describe(step.target)} cards in your hand${
        step.bonusTarget ? ` (${describe(step.bonusTarget)} instead if the condition is met)` : ''
      }.`;
    }
    case 'opponentDraw': return `Your opponent draws ${step.count} card${step.count > 1 ? 's' : ''}.`;
    case 'discardHand': return 'Discard your hand.';
    case 'discardHandThenDraw': return `Discard your hand, then draw ${step.count} cards.`;
    case 'shuffleHandThenDraw': return `Shuffle your hand into the deck, then draw ${step.count} cards${step.bonusCount ? ` (${step.bonusCount} if 6 prizes left)` : ''}.`;
    case 'searchDeck': {
      if (step.destination === 'discard') {
        return `Search your deck for ${step.upTo ? 'up to ' : ''}${step.count} ${step.what === 'card' ? 'cards' : step.what} and discard them.`;
      }
      const dest =
        step.destination === 'bench' ? 'put on Bench'
        : step.destination === 'attach' ? (step.attachTarget === 'evolved' ? 'attach to the Pokémon you evolved' : 'attach to a Pokémon')
        : step.destination === 'deckTop' ? 'put on top of your deck in any order'
        : step.attachRest ? 'add 1 to hand, attach the other to a Pokémon'
        : 'add to hand';
      const kind = [
        step.what,
        step.distinctTypes ? ' of different types' : '',
        step.exclude ? ` (not ${step.exclude})` : '',
        step.sameTypeAsOpponent ? " of the same type as 1 of your opponent's Pokémon" : '',
      ].join('');
      return `Search your deck for ${step.count > 1 ? step.count + ' ' : ''}${kind}${describeNameFilter(step)} → ${dest}, then shuffle.`;
    }
    case 'chooseMode':
      return `Choose ${step.max > 1 ? '1 or both' : '1'}: ${step.modes.map((m) => m.label).join(' / ')}.`;
    case 'searchDeckSequence':
      return `Search your deck for ${step.stages.map((s) => (s.exclude ? `${s.what} (excluding ${s.exclude})` : s.what)).join(', ')} (one at a time), reveal them, add to hand, then shuffle.`;
    case 'coinFlip': {
      const fmt = (branch) => {
        if (!branch) return 'nothing';
        const list = Array.isArray(branch) ? branch : [branch];
        if (list.length === 0) return 'nothing';
        return list.map((s) => {
          if (s.type === 'draw') return `draw ${s.count}`;
          if (s.type === 'shuffleHandThenDraw') return `shuffle, then draw ${s.count}`;
          if (s.type === 'searchDeck') return `search for ${s.what}`;
          if (s.type === 'discardEnergyFromOpponent') return 'discard Energy from opponent';
          if (s.type === 'damageCounters') return `put ${s.count} damage on ${s.target}`;
          if (s.type === 'recursion') return `put a ${s.what} from your discard pile into your hand`;
          return s.type;
        }).join('; ');
      };
      if (Array.isArray(step.outcomes)) {
        return `Flip ${step.count || 1} coins — ${step.outcomes
          .map((o) => `${o.headsExactly === 0 ? 'all tails' : `${o.headsExactly} heads`}: ${fmt(o.steps)}`)
          .join('; ')}.`;
      }
      return `Flip a coin — heads: ${fmt(step.heads)}; tails: ${fmt(step.tails)}.`;
    }
    case 'putHandOnBottom': return `Put ${step.count} card${step.count > 1 ? 's' : ''} from your hand on the bottom of your deck.`;
    case 'opponentShuffleHandDraw':
      if (step.perPrize) return 'Your opponent shuffles their hand into their deck, then draws a card for each of their remaining Prize cards.';
      return `Your opponent shuffles their hand into their deck${step.shuffle ? '' : ' (on bottom)'}${step.prizeCondition ? ` (${step.prizeCondition})` : ''}, then draws ${step.count} card${step.count > 1 ? 's' : ''}.`;
    case 'lookAtTop':
      if (step.lookOnly) return `Look at the top ${step.count} card${step.count > 1 ? 's' : ''} of your deck.`;
      if (step.oneEach) return `Look at the top ${step.count} cards; take ${step.oneEach.map((w) => `a ${w}`).join(' and ')} to hand, shuffle the rest.`;
      return `Look at the top ${step.count} cards; take ${Number(step.takeUpTo) > 1 ? `${step.takeExact ? '' : 'up to '}${step.takeUpTo}` : 'a'} ${step.pick} to ${step.destination === 'bench' ? 'Bench' : 'hand'}, ${lookRestText(step)}.`;
    case 'lookAtBottom': return `Look at the bottom ${step.count} cards; take ${Number(step.takeUpTo) > 1 ? `${step.takeExact ? '' : 'up to '}${step.takeUpTo}` : 'a'} ${step.pick} to ${step.destination === 'bench' ? 'Bench' : 'hand'}, ${lookRestText(step)}.`;
    case 'switchOpponent':
      return step.filter === 'MegaEx'
        ? "Choose 1 of your opponent's Benched Mega Evolution Pokémon ex to switch into the Active Spot."
        : "Choose 1 of your opponent's Benched Pokémon to switch into the Active Spot.";
    case 'turnDamageBonusTrainer': return `During this turn, attacks do ${step.bonus.amount} more damage to the opponent's Active Pokémon.`;
    case 'switchOwn': return 'Switch your Active Pokémon with 1 of your Benched Pokémon.';
    case 'discardCost': return `Discard ${step.count} other card${step.count > 1 ? 's' : ''} from your hand (cost).`;
    case 'recursion':
      if (step.coins) {
        return `Flip ${step.coins} coins; put ${step.perHeads || 1} ${step.what}${describeNameFilter(step)} from your discard pile into your hand per heads.`;
      }
      return `Put a ${step.what}${describeNameFilter(step)} from your discard pile into your hand.`;
    case 'heal': return `Heal all damage from your ${step.target}${step.returnEnergy ? ', then put all its Energy into your hand' : ''}.`;
    case 'playCopies': return `Play ${step.count} more ${step.count > 1 ? 'copies' : 'copy'} of this card from your hand with it.`;
    case 'playCopiesChoice': return `Play 1 card, or ${step.count} at once for the bigger effect.`;
    case 'useOpponentSupporter': return "Your opponent reveals their hand; you may use the effect of a Supporter there.";
    case 'takeFaceDownPrize': return `Take ${step.count > 1 ? `${step.count} Prize cards` : 'a Prize card'}.`;
    case 'millEachPlayer': return `Discard ${step.count} cards from the top of each player's deck.`;
    case 'eachPlayerDiscardBenchUntil': return `Each player discards Benched Pokémon until they have ${step.count}${step.opponentFirst ? ' (opponent first)' : ''}.`;
    case 'gxReuseTurn': return `During this turn, your ${step.pokemonType} Pokémon can use their GX attacks even if you have used your GX attack.`;
    case 'discardOwnAttachedEnergy': return step.cost ? 'Discard an Energy attached to 1 of your Pokémon (cost).' : 'Discard an Energy attached to 1 of your Pokémon.';
    case 'discardEnergyFromHealed': return `If damage was healed, discard ${step.count} Energy from that Pokémon.`;
    case 'lookAttachEnergy': return `Look at the top ${step.count} cards; attach up to ${step.max} ${step.energyWhat} to ${step.target}, then shuffle.`;
    case 'moveEnergyToNewActive': return 'You may move any amount of Energy from the Pokémon you moved to your Bench to the new Active Pokémon.';
    case 'takeExtraPrize': return `Take ${step.count} more Prize card${step.count > 1 ? 's' : ''}.`;
    case 'healAmount': return `Heal ${step.amount} damage from ${step.target === 'switchedOut' ? 'the Pokémon you moved to your Bench' : step.target === 'costHost' ? 'that Pokémon' : step.target}${step.cure ? ', and it recovers from Special Conditions' : ''}.`;
    case 'attachFromDiscard': return `Attach a ${step.energy} from your discard pile to ${step.target}.`;
    case 'attachMultipleFromDiscard': return `Attach up to ${step.count} ${step.energy} cards from your discard pile to ${step.target}.`;
    case 'ionoShuffle':
      return step.drawPrizes
        ? 'Both players shuffle the cards in their hands and put them on the bottom of their decks, then draw cards equal to remaining Prize cards.'
        : 'Both players shuffle the cards in their hands into their decks.';
    case 'evolveStage2': return 'Choose 1 of your Basic Pokémon in play; if you have a Stage 2 that evolves from it in your hand, put it on to evolve, skipping the Stage 1.';
    case 'moveEnergy': return 'Move a Basic Energy from 1 of your Pokémon to another of your Pokémon.';
    case 'moveEnergyToActive': return `Move up to ${step.count} Energy from your Benched Pokémon to your Active Pokémon.`;
    case 'devolve': return `Devolve ${step.target} by putting its Evolution cards into your hand (it can't evolve this turn).`;
    case 'discardTools': return `Choose up to ${step.count} Pokémon Tool${step.count === 1 ? '' : 's'} attached to Pokémon (yours or your opponent's) and discard ${step.count === 1 ? 'it' : 'them'}.`;
    case 'discardFromOpponent': return `Discard ${step.target}.`;
    case 'switchOpponentOut': return "Switch out your opponent's Active Pokémon to the Bench (your opponent chooses the new Active).";
    case 'variableDraw': {
      const labels = {
        ancientInPlay: 'each of your Ancient Pokémon in play',
        opponentBench: "each of your opponent's Benched Pokémon",
        opponentHandPokemon: 'each Pokémon in your opponent\'s revealed hand',
        opponentMegaExInPlay: "each of your opponent's Mega Evolution Pokémon ex in play",
        opponentPokemonInPlay: "each of your opponent's Pokémon in play",
        opponentBenchBasic: "each of your opponent's Benched Basic Pokémon",
        opponentHandTrainer: "each Trainer card in your opponent's revealed hand",
        allBench: 'each Benched Pokémon (both players\')',
      };
      return `Draw a card for ${labels[step.source] || 'each matching Pokémon'}.`;
    }
    case 'countShuffleDrawPlus':
      return 'Count the cards in your hand, shuffle them into your deck, then draw that many cards plus 1.';
    case 'shuffleFromDiscard': {
      if (step.choices?.length) {
        const parts = step.choices.map((c) => `up to ${c.count} ${c.what}`);
        return `Choose 1 or both: shuffle ${parts.join(' and/or ')} from your discard pile into your deck.`;
      }
      return `Shuffle up to ${step.count} ${step.what} from your discard pile into your deck.`;
    }
    case 'applyStatus': {
      const cond = step.conditions.join(' and ');
      if (step.target === 'opponentActive') {
        return `Your opponent's Active Pokémon is now ${cond}.`;
      }
      if (step.target === 'bothActiveNonDark') {
        return `Both Active non-{D} Pokémon are now ${cond}.`;
      }
      if (step.target === 'bothActiveAll') {
        return `Both Active Pokémon are now ${cond}.`;
      }
      if (step.target === 'ownActive') {
        return `Your Active Pokémon is now ${cond}.`;
      }
      return `Apply ${cond}.`;
    }
    case 'searchOrRecover': return `Choose 1: search your deck for a ${step.what} card and put it into your hand (then shuffle), or put a ${step.what} card from your discard pile into your hand.`;
    case 'fossilItem': return `Play this card as if it were a ${step.hp ? `${step.hp}-HP ` : ''}Basic {C} Pokémon (can't retreat; discard from play any time during your turn).`;
    case 'returnPokemonToHand': return step.keepAttached
      ? 'Put 1 of your Pokémon and all attached cards into your hand.'
      : 'Put 1 of your Pokémon in play into your hand (discard all cards attached to that Pokémon).';
    case 'swapWithDiscard': return `Choose a ${step.filter} in your discard pile and switch it with 1 of your ${step.filter} in play (attached cards, damage, and effects stay on the new Pokémon).`;
    case 'massDiscardAttached': return "Discard all Pokémon Tools and Special Energy from all of your opponent's Pokémon, and discard a Stadium in play.";
    case 'discardToolAndSpecialEnergy': return "Discard a Pokémon Tool and a Special Energy from 1 of your opponent's Pokémon.";
    case 'reshufflePrizes': return 'Count your Prize cards, shuffle them into your deck, then set that many new Prize cards from the top of your deck.';
    case 'revealOpponentDeckBench': return `Reveal the top ${step.count} cards of your opponent's deck; you may put any Basic Pokémon found onto their Bench, then they shuffle the rest.`;
    case 'opponentPrizeHandSwap': return "Turn 1 of your opponent's face-down Prize cards face up, reveal a random card from their hand, and optionally swap those cards (that Prize stays face up).";
    case 'revealOpponentRandomPerNamed': return `Your opponent reveals a random card from their hand for each Pokémon in play that has ${step.nameContains} in its name.`;
    case 'swapActiveTools': return "Switch your Active Pokémon's Pokémon Tool with your opponent's Active Pokémon's Pokémon Tool.";
    case 'revealOpponentHandDiscard':
      return `Your opponent reveals their hand; discard up to ${step.count} ${step.what} card${step.count > 1 ? 's' : ''} you find there.`;
    case 'opponentHandBottom':
      return `Your opponent reveals their hand; choose a ${step.what} and put it on the bottom of their deck${step.optionalOpponentDraw ? ' (they may draw a card)' : ''}.`;
    case 'opponentHandShuffleDeck':
      if (step.all) {
        return `Your opponent shuffles their whole hand into their deck${
          step.drawThatMany ? ', then draws that many cards' : ''
        }.`;
      }
      return `Look at your opponent's hand; ${step.upTo ? 'shuffle up to' : 'shuffle'} ${step.count} ${step.what === 'Trainer' ? 'Trainer card' : 'card'}${step.count > 1 ? 's' : ''} from it into their deck${step.optionalOpponentDraw ? ' (they may draw a card)' : ''}.`;
    case 'opponentActiveEnergyToDeck':
      return "Put an Energy from your opponent's Active Pokémon on top of their deck.";
    case 'opponentHandToBenchBasic':
      return `Put ${step.anyNumber ? 'any number of' : 'a'} Basic Pokémon from your opponent's hand onto their Bench${step.switchActive ? ', then switch it to the Active Spot' : ''}.`;
    case 'eachPlayerDiscardFromHand':
      return `Each player discards ${step.count} card${step.count > 1 ? 's' : ''} from their hand${step.opponentFirst ? ' (opponent first)' : ''}.`;
    case 'eachPlayerDraw':
      return `Each player draws up to ${step.count} cards (you draw first).`;
    case 'eachPlayerReturnBench':
      return 'Each player returns 1 of their Benched Pokémon and all cards attached to it to their hand.';
    case 'eachPlayerShuffleHandDraw':
      return 'Each player shuffles their hand into their deck, then draws that many cards.';
    case 'eachPlayerHandToFive':
      return `Each player draws or discards until they have ${step.count} cards in their hand${step.opponentFirst ? ' (opponent first)' : ''}.`;
    case 'eachPlayerRecoverPokemon':
      return 'Each player puts a Pokémon from their discard pile into their hand.';
    case 'discardPokemonThenDraw':
      return `Discard up to ${step.count} ${step.what ? `${step.what} cards` : 'Pokémon'}${step.noRuleBox ? " that don't have a Rule Box" : ''} from your hand, and draw ${step.drawPer} cards for each card discarded.`;
    case 'discardAnyThenDraw':
      if (step.coin) return `Discard any number of other cards from your hand, then flip a coin. If heads, draw ${step.drawPer || 1}× that many cards.`;
      return 'Discard any number of cards from your hand, then draw that many.';
    case 'eachPlayerShuffleHandTrainers':
      return 'Both players reveal their hands, then shuffle the Trainer cards from them into their decks.';
    case 'handCardToDeck':
      return `Reveal a ${step.what || 'card'} from your hand and put it into your deck (cost).`;
    case 'revealTopSameName':
      return `Shuffle your deck and reveal the top ${step.count} cards; if 2 or more share a name, put those into your hand. Shuffle the rest back.`;
    case 'alternatingFlipDamage':
      return `Players take turns flipping coins (you first); the first player to flip tails does ${step.amount} damage to their own Active Pokémon.`;
    case 'opponentPrizesReshuffle':
      return "Look at your opponent's Prize cards; you may have them shuffled into their deck and replaced from its top.";
    case 'discardTrainerBargain':
      return `Choose a Trainer card in your discard pile; if your opponent agrees, put it into your hand, otherwise draw ${step.drawCount} card${step.drawCount === 1 ? '' : 's'}.`;
    case 'prizeWishSwap':
      return 'Look at 1 of your Prize cards; if your opponent agrees, swap it with a card from your hand, otherwise draw a card.';
    case 'useOpponentDiscardTrainer':
      return "Use the effect of a Trainer card in your opponent's discard pile that isn't put into play.";
    case 'flipReturnActiveEnergy':
      return "Flip coins until tails; for each heads, return an Energy card attached to your opponent's Active Pokémon to their hand.";
    case 'eachPlayerShuffleDiscardCards':
      return `Each player (your opponent first) may shuffle ${step.count} Pokémon and basic Energy cards from their discard pile into their deck.`;
    case 'noMoreTrainersThisTurn':
      return "You can't play any more Trainer cards this turn.";
    case 'moveAllEnergy':
      return `Move all Energy cards from 1 of your Pokémon with ${step.nameTag} in its name to another.`;
    case 'powersOff':
      return "All Pokémon Powers stop working until the end of your opponent's next turn.";
    case 'benchAttackShield':
      return "Until the end of your opponent's next turn, prevent all damage from attacks done to your Benched Pokémon.";
    case 'teamDamageReduction':
      return "During your opponent's next turn, your " + (step.pokemonType ? '{' + step.pokemonType.toUpperCase() + '} ' : '') + 'Pokémon take ' + step.amount + ' less damage from attacks' + (step.attackerKind ? ' from your opponent\'s rule-box Pokémon' : '') + '.';
    case 'shieldOwnPokemon':
      return "Choose 1 of your Pokémon in play: during your opponent's next turn, prevent all damage from and effects of attacks done to it by your opponent's " + (step.attackerFilter?.any?.includes('ruleBox') ? 'Rule Box Pokémon.' : 'Pokémon ex.');
    case 'poisonedCannotRetreat':
      return "During your opponent's next turn, their Poisoned Pokémon can't retreat.";
    case 'turnKoPrizeBonus':
      return "This turn, if your opponent's Active Pokémon is Knocked Out by damage from an attack used by your Tera Pokémon, take 1 more Prize card.";
    case 'turnKoLostZone':
      return 'For the rest of this turn, any Pokémon that are Knocked Out are moved to the Lost Zone along with all cards attached to them.';
    case 'turnAttackRider':
      return `This turn, an attack from a Pokémon with ${step.nameTag} in its name that damages the Defending Pokémon leaves it ${step.condition}.`;
    case 'freeEvolve':
      return `Choose 1 of your Pokémon with ${step.nameTag} in its name: it may evolve again this turn.`;
    case 'energyAttachPlan':
      return `Instead of your Energy attachment this turn, you may attach ${step.count} ${step.energyType} Energy cards to 1 of your Pokémon with ${step.nameTag} in its name.`;
    case 'opponentHandSetAside':
      return "Your opponent sets their hand aside face down until the end of their next turn.";
    case 'opponentHandShuffleItemsDraw':
      return 'Your opponent shuffles all Item cards from their hand into their deck; you draw that many cards.';
    case 'discardAllTrainerInPlay':
      return `Discard all Trainer cards ${step.side === 'opponent' ? 'your opponent has' : 'you have'} in play${step.excludeSupporters ? ' (excluding Supporter cards)' : ''}.`;
    case 'returnStadiumToHand':
      return "Return any Stadium card in play to its owner's hand.";
    case 'shuffleDeckOnly':
      return 'Shuffle your deck.';
    case 'clearAttackEffects':
      return step.scope === 'all' ? 'Remove all effects of attacks on each player and their Pokémon.' : 'Remove all effects of attacks on you and your Pokémon.';
    case 'revealUntilCard':
      return `Reveal cards from the top of your deck until you reveal a ${step.what} card; put it into your hand and shuffle the rest back.`;
    case 'lookAtFaceDownPrize':
      return `Look at your face-down Prize cards; you may reveal a ${step.what} card, put it into your hand${step.replace ? ', and put this card in its place' : ''}${step.shuffle ? ', then shuffle your prizes' : ''}.`;
    case 'putHandBasicAsActive':
      return 'Put a Basic Pokémon from your hand into play as your Active Pokémon (your old Active moves to the Bench).';
    case 'healPerHeads':
      return `Flip ${step.coins} coins; remove ${step.perHeads} damage counters from a chosen Pokémon per heads.`;
    case 'healEachActive':
      return `Remove ${step.amount} damage counter${step.amount > 1 ? 's' : ''} from ${step.scope === 'all' ? "each player's Pokémon" : 'each of your Pokémon'} that has damage counters on it.`;
    case 'opponentChoosesFromTop':
      return `Reveal the top ${step.count} cards; your opponent picks ${step.chosen} to put into your hand, the rest to the ${step.restTo === 'top' ? 'top of your deck' : 'discard pile'}.`;
    case 'millPerHeads':
      return `Flip ${step.coins} coins; discard ${step.per} card${step.per > 1 ? 's' : ''} from the top of your opponent's deck per heads.`;
    case 'flipUntilTailsDraw':
      return 'Flip a coin until you get tails; draw a card for each heads.';
    case 'toolsToHand':
      return `Choose up to ${step.count} attached Pokémon Tool${step.count > 1 ? 's' : ''} and put them into your hand.`;
    case 'switchHandWithTop':
      return 'Switch a card from your hand with the top card of your deck.';
    case 'putHandBottomThenDraw':
      return 'Put any number of cards from your hand on the bottom of your deck, then draw that many.';
    case 'shuffleHandCardsThenDraw':
      return `Shuffle ${step.count} card${step.count > 1 ? 's' : ''} from your hand into your deck, then draw ${step.draw}.`;
    case 'drawBottom':
      return `Draw the bottom ${step.count} card${step.count > 1 ? 's' : ''} of your deck.`;
    case 'moveEnergyOpponent':
      return `Move a ${step.energy} from 1 of your opponent's Pokémon to another of their Pokémon.`;
    case 'sendEnergyToDeckBottom':
      return `Put a ${step.energy} attached to 1 of your opponent's Pokémon on the bottom of their deck.`;
    case 'revealTopEnergy':
      return `Reveal the top card of your deck; if it is a ${step.energy} Energy card, attach it to 1 of your Pokémon, otherwise put it into your hand.`;
    case 'discardAllEnergyFromActive':
      return `Discard all Energy attached to ${step.side === 'opponent' ? "your opponent's Active Pokémon" : 'your Active Pokémon'}.`;
    case 'searchToTop':
      return `Choose ${step.count} card${step.count > 1 ? 's' : ''} from your deck, shuffle the rest, then put the chosen card${step.count > 1 ? 's' : ''} on top.`;
    case 'healAllOwnAndDiscardEnergy':
      return 'Remove all damage counters from your damaged Pokémon, then discard all Energy attached to them.';
    case 'healOneDiscardEnergy':
      return 'Remove all damage counters from 1 of your Pokémon, then discard all Energy attached to it.';
    case 'rearrangeTop':
      return `Look at the top ${step.count} cards of your deck and rearrange them as you like.`;
    case 'shuffleDiscardThenMill':
      return 'Shuffle your discard pile into your deck, then discard that many cards from the top of your deck.';
    case 'discardRandomOpponentHandIfSupporter':
      return "Reveal a random card from your opponent's hand; discard it if it is a Supporter.";
    case 'lostZoneCost':
      return `Put ${step.count} card${step.count > 1 ? 's' : ''} from your hand in the Lost Zone.`;
    case 'lostZoneHandPerOpponentTop':
      return `Put up to ${step.count} cards from your hand in the Lost Zone. For each card, put the top card of your opponent's deck in the Lost Zone.`;
    case 'toolOrStadiumToLostZone':
      return step.side === 'opponent'
        ? `Choose a Pokémon Tool${
            step.includeSpecialEnergy ? ' or Special Energy' : ''
          } attached to 1 of your opponent's Pokémon, or a Stadium in play, and put it in the Lost Zone.`
        : 'Choose a Pokémon Tool attached to any Pokémon, or a Stadium in play, and put it in the Lost Zone.';
    case 'sendEnergiesToLostZoneFromOneHost':
      return `Choose 1 of your opponent's Pokémon and put ${step.count} Energy attached to it in the Lost Zone.`;
    case 'sendEnergyToLostZone':
      return `Put a ${step.energy} attached to 1 of your opponent's Pokémon in the Lost Zone.`;
    case 'opponentDiscardToLostZonePerPokemon':
      return `For each of your ${step.energyType} Pokémon in play, put a card from your opponent's discard pile in the Lost Zone.`;
    case 'opponentDiscardUntil':
      return `Your opponent discards cards from their hand until they have ${step.count} cards in their hand.`;
    case 'eachPlayerDiscardUntil':
      return `Each player discards cards from their hand until they have ${step.count} cards in their hand${step.opponentFirst ? ' (opponent first)' : ''}.`;
    case 'opponentCountShuffleDraw':
      return 'Your opponent counts their hand, shuffles it to the bottom of their deck, then draws that many cards.';
    case 'discardEnergyFromOpponent': {
      const dest = step.action === 'returnToHand' ? "into their hand" : 'to the discard pile';
      const scope = step.scope === 'each Pokémon' ? 'each of their Pokémon' : '1 of their Pokémon';
      return `${step.action === 'returnToHand' ? 'Put' : 'Discard'} ${step.count > 1 ? step.count + ' ' : 'a '}${step.energy} from ${scope} ${dest}.`;
    }
    case 'damageCounters':
      return `Put ${step.count} damage counter${step.count > 1 ? 's' : ''} on ${step.target}.`;
    case 'millSelf':
      return `Discard the top ${step.count} card${step.count > 1 ? 's' : ''} of your deck.`;
    case 'reviveFromDiscard':
      if (step.knockedOut) return `Put 1 ${step.what} in your discard pile that was Knocked Out onto your Bench.`;
      return `Put a ${step.what} from ${step.side === 'opponent' ? "your opponent's" : 'your'} discard pile onto the Bench.`;
    case 'moveDamageCounters': {
      const fromLabel = step.from === 'ownActive' ? 'your Active Pokémon'
        : step.from === 'opponent' ? "your opponent's Pokémon" : '1 of your Pokémon';
      const toLabel = step.to === 'opponentActive' ? "your opponent's Active Pokémon"
        : step.to === 'opponent' ? "another of your opponent's Pokémon" : 'another of your Pokémon';
      return `Move up to ${step.count} damage counter${step.count > 1 ? 's' : ''} from ${fromLabel} to ${toLabel}.`;
    }
    case 'lookAtOpponentHand': return "Look at your opponent's hand.";
    case 'attachFromHand': return `Attach ${step.count > 1 ? `up to ${step.count}` : 'a'} ${step.energy} card${step.count > 1 ? 's' : ''} from your hand to ${step.target}.`;
    case 'attachAttackTool': return `Attach ${step.target === '1 of your Pokémon' ? 'this card to 1 of your Pokémon' : `this card to ${step.target}`}; it may use the printed attack${step.discardAtEndOfTurn ? ' (discard this card at the end of the turn)' : ''}.`;
    case 'revealPrizes': return step.scope === 'all' ? 'Turn all players\' Prize cards face up.' : 'Turn your Prize cards face up.';
    case 'prizeToHand': return `Put up to ${step.count} Prize card${step.count > 1 ? 's' : ''} into your hand${step.replace ? ', then set that many cards from your hand face down as Prizes' : ''}.`;
    case 'clearStatus': return step.target === 'allYourPokémon'
      ? 'Remove all Special Conditions from all of your Pokémon.'
      : 'Remove all Special Conditions from your Active Pokémon.';
    case 'discardStadium': return 'Discard any Stadium card in play.';
    case 'opponentDiscardFromHand':
      return `${step.requiresStadium ? 'If you discarded a Stadium, your' : 'Your'} opponent discards ${step.count} card${step.count > 1 ? 's' : ''} from their hand.`;
    case 'putDiscardOnTop': return `Put a ${step.what} from your discard pile on top of your deck.`;
    case 'energyToHand': return 'Return attached Energy cards to your hand.';
    case 'opponentDiscardToHand': return "Put a card from your opponent's discard pile into their hand.";
    case 'opponentDiscardToDeckBottom': return "Put a card from your opponent's discard pile on the bottom of their deck.";
    case 'shufflePokemonIntoDeck': return 'Choose 1 of your Pokémon and shuffle it and all attached cards into your deck.';
    case 'discardOwnBenchPokemon': return `Discard ${step.count > 1 ? `up to ${step.count}` : '1'} of your Benched Pokémon${step.filter && step.filter !== 'no damage counters' ? ` ${step.filter}` : ''} and all attached cards.`;
    case 'shuffleDiscardIntoDeck': return "Each player shuffles the cards in their discard pile into their deck.";
    case 'passive': return step.detail || 'Passive effect — stays in play.';
    case 'searchEvolve': return 'Search your deck for a card that evolves from 1 of your Pokémon and evolve it, then shuffle.';
    case 'searchStage2Evolve': return 'Choose 1 of your Basic Pokémon in play; search your deck for a Stage 2 that evolves from it and put it on to evolve, skipping the Stage 1, then shuffle.';
    case 'prizeBargain': return `Your opponent chooses: each player takes a Prize card, or you draw ${step.drawCount} card${step.drawCount === 1 ? '' : 's'}.`;
    case 'searchAttachEach': return `Choose up to ${step.count} of your Pokémon; attach a ${step.energy} from your deck to each, then shuffle.`;
    default: return '';
  }
}