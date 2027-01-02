// Attack behaviour classes and ratchet gate over unique effect-text attacks (design 036 slice
// 16). attack-harness.mjs runs each unique attack on a rich board; this module judges the
// observation (ok / partial / ran-no-effect / engine-error), tallies per family, and compares
// every row with the committed baseline so an attack that stops working fails the gate instead
// of drifting back in silently.
import { createCard } from '../../shared/engine/cards.mjs';
import { classifyAttackEffect } from '../../shared/engine/rules/attack-effects.mjs';
import { parseAttackSteps } from '../../shared/engine/rules/attack-steps.mjs';
import { parseAttackDamage, parsePrizeOnKo } from '../../shared/engine/rules/damage-parser.mjs';
import { parseAttackCondition } from '../../shared/engine/rules/attack-conditions.mjs';
import { addCondition } from '../../shared/engine/rules/special-conditions.mjs';
import { mon, DEFAULT_SEEDS, printedBase } from './oracle-harness.mjs';
import { runAttackOnce, runAttackRich } from './attack-harness.mjs';
import { TWIN_SEEDS, flagsOf, stackOnDecoys, twinFindings } from './evolved-twin.mjs';
import { replayBonuses } from './condition-replay.mjs';
import { parseDrift } from './text-variants.mjs';
import { splitCard } from './split-card-text.mjs';

/**
 * ok           the attack executed and its printed sentences have a matching state change
 * partial      it ran, but a sentence mechanic has no observable state change
 * ran-no-effect it executed and changed nothing at all
 * engine-error the reducer threw on every seed that did not execute
 */
export const ATTACK_CLASSES = ['ok', 'partial', 'ran-no-effect', 'engine-error'];

const RANK = { ok: 3, partial: 2, 'ran-no-effect': 1, 'engine-error': 0 };

/** Higher is better; a verdict may only move up without a baseline refresh. */
export const verdictRank = (verdict) => RANK[verdict] ?? -1;

/** Stable case/whitespace-insensitive form for keys and sentence checks. */
export function normalizeAttackText(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

/** Unique-attack key: reprints of the same name + text share one key. */
export function attackKey(name, text) {
  const norm = `${normalizeAttackText(name)}|${normalizeAttackText(text)}`;
  let hash = 0;
  for (let i = 0; i < norm.length; i++) hash = (hash * 31 + norm.charCodeAt(i)) >>> 0;
  return `${normalizeAttackText(name) || '(unnamed)'}#${hash.toString(36)}`;
}

// "Discard the top N cards of your deck. If any of those cards are Energy cards, attach them …"; Hisuian Basculin
// Swim (customhb-1201) draws the card instead: "Draw a card. If it's an Energy card, attach it to this Pokémon."
const MILL_ATTACHES = /(?:discard the top (?:\d+ cards?|card) of your deck|draw a card)\. if [^.]*\battach (?:it|them)\b/;
const MILL_ATTACHED = /^own:deck->(?:discard|attached)$/;

// Sentence mechanics with the state tag that proves each one ran (S279 probe's cross-check).
const MECH = [
  ['switch-self', /switch this pokémon with 1 of your benched/, /^own:active-changed$/],
  [
    'gust',
    /(switch (in|out)[^.]*your opponent's|your opponent switches|switch[^.]*your opponent's benched pokémon with)/,
    /^opp:active-changed$/,
  ],
  // Blacephalon-GX Burst-GX: the discarded Prize card is the Energy that gets attached.
  // customhb Caterpie Feed prints the same sentence after a deck mill: the mill's tag proves it.
  ['attach-from-prize', /^if it's an energy card, attach it to/, /^own:prizes->(attached|discard)$/, MILL_ATTACHES],
  [
    'attach-from-deck',
    // "take 1 {G} Energy card attached to 1 of your Pokémon and attach it to …" (Energy Trans) moves
    // Energy already in play, so it is not a deck attach.
    /(search your deck for[^.]*energy[^.]*attach|attach[^.]*from your deck|(?<!attached to [^.]* and )attach (it|them) to)/,
    /^own:(deck|discard)->attached$/,
    // Excadrill Excavation: the bottom card is discarded unless it attaches.
    /look at the bottom card of your deck\. if [^.]*\battach it\b[^.]*\. otherwise, discard/,
  ],
  ['attach-from-hand', /attach[^.]*from your hand/, /^own:hand->attached$/],
  ['attach-from-discard', /attach[^.]*from your discard pile/, /^own:discard->attached$/],
  [
    'search-to-bench',
    // "if Mew ex is on your Bench" (Holon Phantoms 100) is a position condition, not a placement;
    // "for each Stage 2 Pokémon on your Bench" (Mamoswine ex) and "for each Ranger's Pokémon on your Bench" count the Bench.
    // "Discard as many {F} Pokémon on your Bench as you like" (Golem ex Dynamic Roll) removes from the Bench.
    /(put (it|them|that card|those cards) (on|onto) your bench|(?<!\bis |\bfor each [^.]*|\bdiscard (?:as many|any number of|all) [^.]*)(on|onto|to) your bench(?!ed))/,
    /^own:(deck|discard)->bench$/,
  ],
  // Mew See Off (hgss4-97): "Search your deck for 1 Pokémon and put it in the Lost Zone."
  ['search-to-lost-zone', /search your deck for [^.]*put (?:it|them) in the lost zone/, /^own:deck->lostZone$/],
  // Glaceon V Frozen Awakening (swsh7-175): "Search your deck for a card that evolves from this
  // Pokémon and put it onto this Pokémon to evolve it." The card ends up on the Pokémon, not in hand.
  ['search-to-evolve', /search your deck for [^.]*put it onto [^.]*to evolve it/, /^own:deck->attached$/],
  // Design 075 slice 10: a search-evolve clause evolves in play — never search-to-hand.
  [
    'search-evolve',
    /search your deck for [^.]*? that evolves from/,
    /^own:evolved$/,
  ],
  ['search-to-hand', /(search your deck for|look through your deck)/, /^own:deck->hand$/],
  ['draw', /(?<!can't )draw (a|an|\d+|\w+) cards?|draw cards until/, /^own:deck->hand$/],
  ['draw-opp', /your opponent draws/, /^opp:deck->hand$/],
  [
    'discard-opp-hand',
    /(your opponent discards|discard[^.]*from your opponent's hand)/,
    /^opp:hand->(discard|deck)$/,
  ],
  [
    'discard-own-hand',
    /(discard your hand|discard \d+ cards? from your hand|discard a card from your hand)/,
    /^own:hand->(discard|deck)$/,
  ],
  ['heal-deferred', /^at the end of your next turn, heal \d+ damage/, /^own:deferred-heal$/],
  // Caterpie Feed: "Otherwise, heal 20 damage" follows a mill-and-attach; a card milled and attached shows no heal.
  ['heal', /heal \d+ damage/, /^own:heal$/, /if it(?:'s| is) an? [^.]*energy card, attach it[^.]*\. otherwise, heal/],
  [
    'status-opp',
    // A reaction ("If this Pokémon is hit by an attack …, your opponent's Active Pokémon is now Poisoned", Alolan
    // Muk Solid Sludge) fires on the opponent's next turn, so the attack's own run shows none.
    /^(?!if this pokémon is (?:hit|damaged) by an attack).*?(opponent's active pokémon|opponent's pokémon|defending pokémon)[^.]*is now (asleep|burned|confused|paralyzed|poisoned)/,
    /^opp:status$/,
  ],
  ['status-self-deferred', /^at the end of your next turn, this pokémon is now (asleep|burned|confused|paralyzed|poisoned)/, /^own:deferred-status$/],
  ['status-self', /this pokémon is now (asleep|burned|confused|paralyzed|poisoned)/, /^own:status$/],
  [
    'counters-opp',
    /(put|place) (\d+|a|an|\w+) damage counters? on[^.]*opponent/,
    /^opp:(active|bench|attached)\+dmg$/,
  ],
  [
    'move-damage',
    /\bmove (\d+|up to \d+|all|a) damage counters?/,
    /(opp|own):(active|bench)\+dmg|own:heal/,
  ],
  [
    'move-energy',
    // "Move 2 Energy attached to this Pokémon into the Lost Zone" (Bulky Bump), "… to the Lost Zone"
    // (Mega Heatran ex Magma Storm) is a Lost Zone move.
    /\bmove (an|a|\d+|all|up to \d+) (?![^.]*\b(?:into|to|in) the lost zone)[^.]*energy[^.]*(from|to)/,
    /attached-move|own:(bench|active)->attached|own:attached->attached/,
  ],
  // customhb Krookodile Super Chomp: "discard 1 of those Special Energy from it" is the opponent's
  // Active Pokémon's Energy, not this Pokémon's.
  [
    'discard-opp-energy',
    /^if your opponent's active pokémon has [^,]*energy[^,]*attached, discard [^.]* from it\.?$/,
    /^opp:attached->(discard|gone|lostZone)$/,
  ],
  [
    'discard-self-energy',
    /discard (an|a|\d+|all|up to \d+|all basic|as many|any (?:number|amount) of)[^.]*energy[^.]*(from|attached to) (this pokémon|it\b)/,
    /^own:attached->(discard|lostZone|gone)$/,
  ],
  [
    'discard-opp-energy',
    /discard (an|a|\d+|all|up to \d+|a special)[^.]*energy[^.]*(from|attached to) (your opponent's|the defending|each of your opponent's|1 of your opponent's)/,
    /^opp:attached->(discard|gone|lostZone)$/,
  ],
  ['recover-to-hand', /put[^.]*from your discard pile into your hand/, /^own:discard->hand$/],
  ['recover-to-deck', /shuffle[^.]*from your discard pile into your deck/, /^own:discard->deck$/],
  ['shuffle-self-deck', /shuffle this pokémon and all attached cards into your deck/, /^own:active->deck$/],
  [
    'bounce-opp',
    /(put|return|shuffle) your opponent's active pokémon and all attached cards into (his or her|their) (hand|deck)/,
    /^opp:active->(hand|deck)$/,
  ],
  ['take-prize', /take (\d+|an?|1) (more )?prize cards?/, /^own:prizes->hand$/],
  ['opp-shuffle-hand', /your opponent shuffles (his or her|their) hand/, /^opp:hand->deck$/],
  ['discard-opp-tool', /discard (a|all|\d+)? ?pokémon tools?[^.]*your opponent|and (?:discard )?all pokémon tools attached to your opponent/, /^opp:attached->(discard|gone)$/],
  ['devolve', /devolve/, /^opp:(attached|active|bench)->(hand|deck)$/],
  // Guzzlord-GX Eat Sloppily: the milled Energy is attached, so it never rests in the discard pile.
  ['mill-self', /discard the top (\d+ cards?|card) of your deck/, /^own:deck->discard$/, MILL_ATTACHES],
  ['mill-opp', /discard the top (\d+ cards?|card) of your opponent's deck/, /^opp:deck->discard$/],
  // Dusk Mane / Dawn Wings Necrozma-GX (customhb): both decks, so the opponent's must move too.
  ['mill-both', /discard the top \d+ cards? of both yours and your opponent's deck/, /^opp:deck->discard$/],
  ['lost-zone-both', /put the top \d+ cards? of both yours and your opponent's deck (in|into) the lost zone/, /^opp:deck->lostZone$/],
  ['lost-zone', /(put|send|move)[^.]*(in|into|to) the lost zone/, /->lostZone$/],
  // Alolan Ninetales-GX Moonblast (customhb): the marker lands on the Defending Pokémon.
  ['outgoing-reduce', /(your opponent's active pokémon|the defending pokémon)(?:'s attacks)? (?:does|do) \d+ less damage/, /^opp:lock$/],
  // Dialga-GX Roar of Time (customhb): a play lock on the opponent's evolutions.
  ['lock-opp-evolve', /(they|your opponent) can't evolve/, /^opp:play-lock$/],
  // Locks leave no zone change: the snapshot's per-card locks/markers and per-player play locks
  // (oracle-harness.mjs) are their only evidence. Budew Itchy Pollen's Item lock parsed to
  // nothing and still read `ok` because its 10 damage counted as the effect.
  ['lock-opp-play', /(your opponent|they) can't (play|draw) any/, /^opp:play-lock$/],
  [
    'lock-opp-pokemon',
    // "can no longer retreat" (Gengar VMAX Fear and Panic) is the same lock as "can't retreat".
    /(defending pokémon|your opponent's active pokémon) (?:can't|can no longer) (attack|retreat|use)/,
    /^opp:(lock|play-lock)$/,
  ],
  ['lock-self', /this pokémon (?:can't|can no longer) (attack|retreat|use)/, /^own:lock$/],
  // Nacli Bunker Down (customhb-1191): a statusImmunity marker on this Pokémon.
  ['status-immune', /this pokémon can't be affected by special conditions/, /^own:lock$/],
  // Hisuian Zorua Trick (customhb-749): the two Tools change sides.
  ['swap-tools', /switch your opponent's pokémon tool card with this pokémon's attached pokémon tool card/, /^owner-change$/],
  // Alolan Meowth Thief (customhb-1352): the Defending Pokémon's Tool moves onto this Pokémon, or is discarded when it has no room.
  ['steal-tool', /move it from that pokémon to this pokémon\. put that card into your opponent's discard pile/, /^(?:owner-change|opp:attached->(?:discard|gone))$/],
  // Aerodactyl VSTAR Ancient Star (customhb-1325): the Pokémon gains an Ability until it leaves play.
  ['grant-ability', /until this pokémon leaves play, it gains an ability that has the effect/, /^own:ability-granted$/],
  // Sprigatito Cat's Eye (customhb-702): the revealed Item moves from their hand to yours.
  ['take-revealed-item', /your opponent reveals an item card from their hand\. you may put that card into your hand/, /^owner-change$/],
];

// Damage-parser notes that mean a printed count or condition was not understood (the engine
// deals the base damage and says so). Coin notes are outcomes, not gaps.
const UNRESOLVED_NOTE = /resolve the printed|pending — pass/;

/** Engine damage notes naming an unread count/condition, as mismatches. */
export function unresolvedNoteMismatches(scaled) {
  const notes = new Set();
  for (const s of scaled || []) for (const n of s.notes || []) if (UNRESOLVED_NOTE.test(n) && !/^coin/.test(n)) notes.add(n);
  return [...notes].sort().map((note) => ({ mech: 'unresolved-damage', sentence: note, conditional: false }));
}

// Parsers whose output decides what an attack does in play; family is display-only.
const attackParsers = (item, selfName) => ({
  steps: (t) => parseAttackSteps(t, { selfName }),
  damage: (t) => {
    const r = parseAttackDamage({ damage: item.damageText || '', text: t }, {}, {}, {});
    return [r.total, r.components, r.notes];
  },
  condition: (t) => parseAttackCondition(t, { selfName }),
});

const CONDITIONAL =
  /\bif\b|\bwhen(ever)?\b|during your next turn|during your opponent's next turn|until the end|as long as|for each|\bunless\b/;

// Events only these producers emit: their presence is evidence the attack's text ran even when
// the board diff alone shows nothing (a pure look, a marker, an entitlement).
export const MEANINGFUL = new Set([
  'attackMarkerAdded',
  'cardsLookedAt',
  'cardsRevealed',
  'deckReordered',
  'cardsLostZoned',
  'prizeEntitlementGranted',
  'prizeSwapped',
  'prizeHandSwapped',
  'prizesTaken',
  'prizesRevealed',
  'turnStartDrawGranted',
  'knockOutMarked',
  'deferredDamageScheduled',
  'pokemonDevolved',
  'pokemonEvolved',
  'cardsMovedToDeckBottom',
  'cardsMovedToDeckTop',
  'energyReturned',
  'abilityGranted',
]);

// "Search your deck for a card. Shuffle your deck, then put that card on top of it." (Beldum
// Magnetic Lift): the search ends on top of the deck, not in the hand.
const SEARCH_TO_DECK_TOP =
  /search your deck for [^.]*\.\s+shuffle your deck,? (?:then|and) put (?:that card|those cards|it|them) on top of (?:it|your deck)/;

const EXTRA_ENERGY_TYPES = {
  g: 'Grass', r: 'Fire', w: 'Water', l: 'Lightning', p: 'Psychic', f: 'Fighting',
  d: 'Darkness', m: 'Metal', y: 'Fairy', n: 'Dragon', c: 'Colorless',
};

const DRAW_UNTIL = /draw cards until you have (\d+) cards in your hand/i;
const STADIUM_IN_PLAY = /\bstadium(?: card)? in play\b/i;

/**
 * Board changes an attack's text needs to show an effect: a "draw cards until you have N cards"
 * attack draws nothing on the rich board's stocked hand, and "Discard the Stadium in play" needs
 * one in play. Undefined when the rich board already serves the text.
 */
export function attackBoardFor(text) {
  const t = String(text || '');
  const steps = [];
  if (DRAW_UNTIL.test(t)) steps.push((state) => state.players.p1.zones.hand.splice(1));
  if (STADIUM_IN_PLAY.test(t)) {
    steps.push((state) => {
      state.stadium = createCard({
        instanceId: 99002,
        name: 'Probe Stadium',
        supertype: 'Trainer',
        subtypes: ['Stadium'],
        type: 'Stadium',
        ownerId: 'p2',
      });
    });
  }
  // "For each Prize card they have taken, …" (Buzzwole GX Steroid GX, Naganadel GX Stinger GX): the rich board
  // starts both sides at 6 Prizes, so the per-Prize count is 0 and nothing happens.
  if (/for each prize card (?:they|your opponent) (?:has|have) taken/i.test(t)) {
    steps.push((state) => state.players.p2.zones.prizes.splice(0, 2));
  }
  // "You can use this attack only if your opponent has 3 or less Prize cards remaining" (Celesteela GX
  // Desperation GX): the printed gate refuses the attack at 6.
  const prizeGate = /only if your opponent has (?:more )?(\d+) or (?:less|fewer) prize cards/i.exec(t);
  if (prizeGate) steps.push((state) => state.players.p2.zones.prizes.splice(0, 6 - Number(prizeGate[1])));
  // "You can use this attack only if you go second, and only during your first turn" (Scream Tail ex
  // Scream): the rich board is turn 5, where the printed gate refuses the attack and its effect never shows.
  if (/only if you go second/i.test(t)) {
    steps.push((state) => {
      state.turn.number = 2;
    });
  }
  // "If your opponent's Active Pokémon is Asleep, heal 20 damage" (customhb Haunter Dream Eater): the
  // stock Defending Pokémon has no Special Condition, so the gated effect never shows.
  const defenderStatus = /if your opponent['’]s active pok[eé]mon is (asleep|burned|confused|paralyzed|poisoned), heal \d+ damage/i.exec(t);
  if (defenderStatus) {
    steps.push((state) => {
      const defender = state.players.p2.zones.active.find((c) => c.attachedTo == null);
      if (defender) addCondition(defender, defenderStatus[1][0].toUpperCase() + defenderStatus[1].slice(1).toLowerCase());
    });
  }
  // "Search your deck for a card that evolves from this Pokémon" (Glaceon V Frozen Awakening,
  // Magikarp Waterfall Evolution) finds nothing in a deck with no Evolution of the holder, and
  // the rich board's holder entered play this turn, which no Pokémon may evolve on.
  if (/search your deck for a card that evolves from this pok[ée]mon/i.test(t)) {
    steps.push((state) => {
      const holder = state.players.p1.zones.active.find((c) => c.attachedTo == null);
      if (holder) holder.enteredPlayTurn = state.turn.number - 1;
      state.players.p1.zones.deck.push(
        mon('Probe Holder Evolution', { stage: 'Stage 1', subtypes: ['Stage 1'], evolvesFrom: holder?.name })
      );
    });
  }
  // Ho-Oh-GX Eternal Flame GX: "Put 3 in any combination of Fire Pokémon-GX or Fire Pokémon-EX from
  // your discard pile onto your Bench" needs rule-box Pokémon of every type in the discard pile.
  if (/pok[ée]mon-(?:gx|ex)[^.]*from your discard pile (?:onto|on) your bench/i.test(t)) {
    steps.push((state) =>
      state.players.p1.zones.discard.push(
        mon('Probe Discard GX', { subtypes: ['Basic', 'GX'] }),
        mon('Probe Discard EX', { subtypes: ['Basic', 'EX'] }),
        mon('Probe Discard GX 2', { subtypes: ['Basic', 'GX'] })
      )
    );
  }
  // "If your opponent's Active Pokémon is an Evolved Pokémon, devolve it …" (customhb Dialga
  // Timewinder): the stock Defending Pokémon is a Basic, so the devolve never finds a target.
  if (/devolve it\b/i.test(t) && /opponent[’']s active pok[ée]mon is an evolved pok[ée]mon/i.test(t)) {
    steps.push((state) => {
      const zone = state.players.p2.zones.active;
      const defender = zone.find((c) => !c.attachedTo);
      zone.push(
        createCard({
          instanceId: 99120,
          name: 'Probe Defender Evolution',
          supertype: 'Pokémon',
          type: 'Pokémon',
          stage: 'Stage 1',
          subtypes: ['Stage 1'],
          types: ['Colorless'],
          hp: 90,
          evolvesFrom: defender.name,
          attachedTo: defender.instanceId,
          ownerId: 'p2',
        })
      );
    });
  }
  // "If this Pokémon has at least 1 extra {D} Energy attached" (customhb Greninja V Poison Tipped
  // Shurikens): the cost pool pays the attack exactly, so the condition needs spare Energy.
  const extra = /at least (\d+) extra (?:\{([a-z])\} )?energy attached/i.exec(t);
  if (extra) {
    steps.push((state) => {
      const zone = state.players.p1.zones.active;
      const attacker = zone.find((c) => !c.attachedTo);
      const type = EXTRA_ENERGY_TYPES[(extra[2] || 'c').toLowerCase()] || 'Colorless';
      for (let i = 0; i < Number(extra[1]); i++) {
        zone.push(
          createCard({
            instanceId: 99100 + i,
            name: `Basic ${type} Energy`,
            supertype: 'Energy',
            subtypes: ['Basic'],
            energyType: type,
            type: 'Energy',
            attachedTo: attacker.instanceId,
            ownerId: 'p1',
          })
        );
      }
    });
  }
  // "If your opponent's Active Pokémon has any Special Energy attached" (customhb Krookodile Super
  // Chomp) and "Discard a Special Energy attached to the Defending Pokémon" (customhb Garchomp
  // Crunch): the stock board has Basic Energy only.
  if (
    /your opponent's active pok[ée]mon has any special energy/i.test(t) ||
    /discard[^.]*special energy[^.]*(?:from|attached to) (?:your opponent[’']s active pok[ée]mon|the defending pok[ée]mon)/i.test(t)
  ) {
    steps.push((state) => {
      const zone = state.players.p2.zones.active;
      const defender = zone.find((c) => !c.attachedTo);
      zone.push(
        createCard({
          instanceId: 99110,
          name: 'Probe Special Energy',
          supertype: 'Energy',
          subtypes: ['Special'],
          energyType: 'Colorless',
          type: 'Energy',
          attachedTo: defender.instanceId,
          ownerId: 'p2',
        })
      );
    });
  }
  // "If your opponent's Active Pokémon is an Evolved Pokémon, devolve it …" (Dialga Timewinder)
  // shows nothing on a Basic Active: stack a Stage 1 on it.
  if (/your opponent[’']s active pok[ée]mon is an evolved pok[ée]mon, devolve/i.test(t)) {
    steps.push((state) => {
      const root = state.players.p2.zones.active.find((c) => !c.attachedTo);
      if (!root) return;
      state.players.p2.zones.active.push(
        mon('Probe Opponent Evolution', {
          instanceId: 99004,
          stage: 'Stage 1',
          subtypes: ['Stage 1'],
          evolvesFrom: root.name,
          attachedTo: root.instanceId,
        })
      );
    });
  }
  // "50 damage for each Prize card your opponent has taken" (Pheromosa GX Beauty GX) deals 0 until
  // some Prize cards are gone.
  if (/prize cards? your opponent has taken/i.test(t)) steps.push((state) => state.players.p2.zones.prizes.splice(0, 2));
  if (/prize cards? you have taken/i.test(t)) steps.push((state) => state.players.p1.zones.prizes.splice(0, 2));
  // "…to each of your opponent's Pokémon-GX and Pokémon-EX" (Necrozma-GX Black Ray GX, Hoopa-GX
  // Devilish Hands GX) has no target on a board without a rule-box Pokémon.
  if (/your opponent[’']s pok[ée]mon-(?:gx|ex)\b/i.test(t)) {
    steps.push((state) => {
      const bench = state.players.p2.zones.bench.filter((c) => c.attachedTo == null);
      if (bench[1]) bench[1].subtypes = [...(bench[1].subtypes || []), 'GX'];
      if (bench[2]) bench[2].subtypes = [...(bench[2].subtypes || []), 'EX'];
    });
  }
  return steps.length ? (state) => steps.forEach((step) => step(state)) : undefined;
}

const LOST_ZONE_ON_KO = /knocked out by (?:damage from )?this (?:attack|damage), put [^.]* in the lost zone instead of/;

/** Printed sentences whose mechanic has no matching state tag. */
export function attackMismatches(text, tags) {
  const mismatches = [];
  const whole = normalizeAttackText(text);
  const searchesToTop = SEARCH_TO_DECK_TOP.test(whole);
  // "…, take N more Prize cards" on a Knock Out is paid by handleKnockout (parsePrizeOnKo) after the
  // attack, so a run that knocks nothing out cannot show it.
  const paysPrizeOnKo = parsePrizeOnKo(text) != null;
  // Hand-typed "Acitve" (customcheck-004 Rock Tomb) hid its lock from the sentence checks below.
  for (const sentence of whole.replace(/\bacitve\b/g, 'active').split(/(?<=\.)\s+/)) {
    for (const [mech, re, expect, alsoWhen] of MECH) {
      if (!re.test(sentence)) continue;
      if (mech === 'search-to-hand' && searchesToTop) break;
      if (mech === 'take-prize' && paysPrizeOnKo) break;
      // "If a Pokémon is Knocked Out by this damage, put that Pokémon … in the Lost Zone instead" (Alolan Marowak GX
      // Lost Boomerang GX): handleKnockout reads the attack's flag, so only a run that knocks something out shows it.
      if (mech === 'lost-zone' && LOST_ZONE_ON_KO.test(sentence)) break;
      const wanted = alsoWhen && alsoWhen.test(whole) ? MILL_ATTACHED : expect;
      if (!(tags || []).some((t) => wanted.test(t)))
        mismatches.push({ mech, sentence, conditional: CONDITIONAL.test(sentence) });
      break;
    }
  }
  return mismatches;
}

/**
 * The verdict for one attack's multi-seed observation (`runAttackRich` output plus the
 * `attackMismatches` list). A failed condition gate (`skipped:condition_unmet`) is an
 * observation, not a no-effect bug; the turn-start draw is not the attack's effect.
 */
export function attackVerdict({
  tags = [],
  dealt = [],
  errors = [],
  preTurnEvents = [],
  skipped = [],
  mismatches = [],
  oppDrew = false,
  scaled = [],
} = {}) {
  const executed = dealt.some((d) => d != null);
  const noise = oppDrew ? [] : ['opp:deck->hand'];
  const stateTags = tags.filter(
    (t) => !noise.includes(t) && !t.startsWith('skipped:') && t !== 'coin' && t !== 'ability-used'
  );
  const hasEventEvidence = preTurnEvents.some((e) => MEANINGFUL.has(e));
  const gated = skipped.includes('condition_unmet');
  if (errors.length && !executed) return 'engine-error';
  if (executed && stateTags.length === 0 && !hasEventEvidence && !tags.includes('shuffle') && !gated)
    return 'ran-no-effect';
  // A count or condition the damage parser could not resolve deals the printed number, not
  // the card's damage (parse-hole sweep D1): partial, never ok. Coin notes are not unresolved.
  const unresolved = scaled.some((s) =>
    (s?.notes || []).some((note) => /resolve the printed/.test(note) && !/\bcoin\b/.test(note))
  );
  if (mismatches.length || unresolved) return 'partial';
  return 'ok';
}

/**
 * The max copies of each cost symbol across the card's attacks (makes the printed cost payable).
 * A hybrid symbol ("Fire|Water") is paid by its first type, so it adds a real Energy, not an "A|B" one.
 */
export function costPoolFor(attacks) {
  const pool = {};
  for (const a of attacks) {
    const counts = {};
    for (const printed of a.cost || []) {
      const sym = typeof printed === 'string' ? printed.split('|')[0] : printed;
      counts[sym] = (counts[sym] || 0) + 1;
    }
    for (const [sym, n] of Object.entries(counts)) pool[sym] = Math.max(pool[sym] || 0, n);
  }
  return pool;
}

const familyOf = (attack) => {
  try {
    return classifyAttackEffect(attack) || 'unknown';
  } catch {
    return 'ERR';
  }
};

/**
 * The attack on the evolved twin of the rich board (evolved-twin.mjs), seed by seed against the
 * lone-card run `runAttackRich` already made: `[{ flag, detail }]`.
 */
export function attackTwinFindings(holder, attackIndex, { text, costPool, board, bySeed, seeds = TWIN_SEEDS }) {
  const twinBoard = (state) => {
    board?.(state);
    stackOnDecoys(state);
  };
  return seeds.flatMap((seed) => {
    const lone = bySeed?.[seed] || runAttackOnce(holder, attackIndex, seed, costPool, board);
    return twinFindings(text, lone, runAttackOnce(holder, attackIndex, seed, costPool, twinBoard));
  });
}

/**
 * Runs one unique attack on the rich board and classes it. `allAttacks` is the holder card's
 * attack list (alias-mapped costs); `attackIndex` is this attack's index in it.
 */
export function classifyAttackRow(card, item, attackIndex, allAttacks, { seeds = DEFAULT_SEEDS } = {}) {
  const attack = {
    name: item.name,
    cost: item.cost,
    damage: item.damageText || '',
    text: item.text,
  };
  const holder = () => {
    const m = mon(card.name, { hp: 200, attacks: allAttacks });
    m.type = 'Pokémon';
    return m;
  };
  const costPool = costPoolFor(allAttacks);
  const board = attackBoardFor(item.text);
  const run = runAttackRich(holder, attackIndex, { seeds, costPool, mutate: board });
  const twin = attackTwinFindings(holder, attackIndex, { text: item.text, costPool, board, bySeed: run.bySeed });
  const replay = replayBonuses(holder, attackIndex, {
    text: item.text,
    printedBase: printedBase(item.damageText),
    costPool,
  });
  const drift = parseDrift(item.text, attackParsers(item, card.name));
  const mismatches = [
    ...attackMismatches(item.text, run.tags),
    ...unresolvedNoteMismatches(run.scaled),
    ...replay.failed.map((f) => ({
      mech: 'bonus-not-applied',
      sentence: `${f.clause} (dealt ${f.dealt}, want ≥ ${f.want})`,
      conditional: true,
    })),
    ...drift.map((d) => ({ mech: 'typography', sentence: d, conditional: false })),
  ];
  return {
    key: attackKey(item.name, item.text),
    card: card.name,
    set: card.set,
    number: card.number,
    attack: item.name,
    family: familyOf(attack),
    cost: item.cost,
    damage: attack.damage,
    text: item.text,
    verdict: attackVerdict({ ...run, mismatches }),
    tags: run.tags,
    dealt: run.dealt,
    skipped: run.skipped,
    scaled: run.scaled,
    errors: run.errors,
    mismatches,
    // Evolved-twin findings, ratcheted per row beside the verdict (checkAttackGate).
    flags: flagsOf(twin),
    twin,
    untestedBonus: replay.untested,
    printings: [],
  };
}

// The shared splitter spells the Darkness symbol 'Dark'; the engine's Energy descriptors spell
// it 'Darkness', so an un-mapped cost would never be payable.
const COST_ALIAS = { Dark: 'Darkness' };
const engineCost = (cost) => (cost || []).map((s) => COST_ALIAS[s] || s);

export const engineAttacksOf = (items) =>
  items
    .filter((i) => i.kind === 'attack')
    .map((a) => ({ name: a.name, cost: engineCost(a.cost), damage: a.damageText || '', text: a.text }));

/**
 * The unique effect-text attacks of a pkmncards corpus, first printing first: printings sharing a
 * name and text are one task, damage-only attacks are skipped. Each task is classed on its own
 * (`classifyAttackTask`), so the list can be split across workers.
 * @returns {{ card: object, index: number, printings: string[] }[]} `index` counts the card's attacks
 */
export function attackTasks(corpus) {
  const tasks = [];
  const seen = new Map();
  for (const card of corpus || []) {
    const printing = `${card.name} [${card.set} ${card.number}]`;
    let index = -1;
    for (const item of splitCard(card).items) {
      if (item.kind !== 'attack') continue;
      index += 1;
      if (!String(item.text || '').trim()) continue;
      const key = attackKey(item.name, item.text);
      const existing = seen.get(key);
      if (existing) {
        existing.printings.push(printing);
        continue;
      }
      const task = { card, index, printings: [printing] };
      seen.set(key, task);
      tasks.push(task);
    }
  }
  return tasks;
}

/** One `attackTasks` task classed (`classifyAttackRow`), carrying its printings. */
export function classifyAttackTask(task, { seeds = DEFAULT_SEEDS } = {}) {
  const { items } = splitCard(task.card);
  const item = items.filter((i) => i.kind === 'attack')[task.index];
  const row = classifyAttackRow(task.card, item, task.index, engineAttacksOf(items), { seeds });
  row.printings.push(...task.printings);
  return row;
}

/** Classes every unique effect-text attack in a pkmncards corpus, in this thread. */
export function scanCorpus(corpus, { seeds = DEFAULT_SEEDS } = {}) {
  return attackTasks(corpus).map((task) => classifyAttackTask(task, { seeds }));
}

/** `{ <family>: { n, ok, partial, ran-no-effect, engine-error } }` over classed rows. */
export function classCounts(rows) {
  const counts = {};
  for (const row of rows) {
    const c = (counts[row.family] ??= {
      n: 0,
      ...Object.fromEntries(ATTACK_CLASSES.map((k) => [k, 0])),
    });
    c.n++;
    c[row.verdict]++;
  }
  return counts;
}

/** Sums every family's counts into one totals row. */
export function totalCounts(counts) {
  const total = {
    n: 0,
    ...Object.fromEntries(ATTACK_CLASSES.map((k) => [k, 0])),
  };
  for (const c of Object.values(counts)) {
    total.n += c.n;
    for (const k of ATTACK_CLASSES) total[k] += c[k] || 0;
  }
  return total;
}

/**
 * The committed snapshot: every unique attack's family and verdict, keyed by attackKey. Rows
 * that threw on some seed carry their `errors`, so a later run can tell a new throw from a
 * known one.
 */
export function baselineOf(rows, { seeds = DEFAULT_SEEDS, corpus = 'out/pkmn-pokemon-cards.json' } = {}) {
  const entries = {};
  for (const row of [...rows].sort((a, b) => a.key.localeCompare(b.key))) {
    entries[row.key] = {
      name: row.card,
      attack: row.attack,
      family: row.family,
      verdict: row.verdict,
      ...(row.errors?.length ? { errors: [...row.errors].sort() } : {}),
      ...(row.flags?.length ? { flags: [...row.flags].sort() } : {}),
    };
  }
  return { corpus, seeds, unique: rows.length, entries };
}

const label = (row) => `${row.name || row.card} ${row.attack}`;

const twinDetail = (row, flag) => {
  const detail = (row.twin || []).find((f) => f.flag === flag)?.detail;
  return detail ? ` — ${detail}` : '';
};

/**
 * Compares the run with the baseline. A row's verdict may only move up and its error strings
 * and evolved-twin flags may only disappear (a failure needs `--update-baseline`); a vanished
 * key is a corpus/text edit and a new key is report-only (trainer-gate precedent), but a new
 * engine error or evolved-twin flag always fails, on a new attack too.
 */
export function checkAttackGate(rows, baseline) {
  const failures = [];
  const improvements = [];
  const warnings = [];
  const entries = baseline?.entries || {};
  const now = new Map(rows.map((r) => [r.key, r]));
  for (const [key, before] of Object.entries(entries)) {
    const row = now.get(key);
    if (!row) {
      warnings.push(`${label(before)}: in baseline but not in the corpus (text edited?)`);
      continue;
    }
    if (row.verdict !== before.verdict) {
      const line = `${label(row)}: ${before.verdict} → ${row.verdict}`;
      if (verdictRank(row.verdict) > verdictRank(before.verdict)) improvements.push(line);
      else failures.push(line);
    }
    const beforeErrors = new Set(before.errors || []);
    const nowErrors = new Set(row.errors || []);
    for (const error of nowErrors)
      if (!beforeErrors.has(error)) failures.push(`${label(row)}: engine error ${error}`);
    for (const error of beforeErrors)
      if (!nowErrors.has(error)) improvements.push(`${label(row)}: engine error gone (${error})`);
    const beforeFlags = new Set(before.flags || []);
    const nowFlags = new Set(row.flags || []);
    for (const flag of nowFlags) if (!beforeFlags.has(flag)) failures.push(`${label(row)}: new ${flag}${twinDetail(row, flag)}`);
    for (const flag of beforeFlags) if (!nowFlags.has(flag)) improvements.push(`${label(row)}: ${flag} gone`);
    if (row.family !== before.family)
      warnings.push(`${label(row)}: family ${before.family} → ${row.family}`);
  }
  for (const row of rows) {
    if (entries[row.key]) continue;
    if (row.verdict === 'engine-error' || row.errors?.length)
      failures.push(`${label(row)}: engine-error (new attack)`);
    else warnings.push(`${label(row)}: new to the corpus (${row.verdict})`);
    for (const flag of row.flags || []) failures.push(`${label(row)}: ${flag} (new attack)${twinDetail(row, flag)}`);
  }
  return { failures, improvements, warnings };
}
