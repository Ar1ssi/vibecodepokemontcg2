// Attack effect classifier (taxonomy Section D, Gap #1) — Piece A.
//
// Today the live attack path (`attack()` in `chat-buttons.js`) does NO damage
// math and applies NO effect: it gates via `canPerformAction`, marks the turn
// attacked, announces, and ends the turn. The pure damage/cost math already
// exists in `attack-engine.mjs` (`computeAttackDamage` / `canPayAttackCost`)
// but is never called. Every attack-effect *family* (per-energy damage, status
// application, coin-flip branching, bench damage, heal, switch, …) is still ❌
// in the live path.
//
// This module is the first, announce-only piece (Piece A). It is pure +
// DOM-free (node:test friendly) and mirrors `ability-effects.mjs` /
// `stadium-effects.mjs`:
//   - `classifyAttackEffect` buckets an attack's printed `text` into a single
//     family (works before async card data loads, from `attack.text` alone).
//   - `describeAttackEffect` builds a human-readable announcement line.
//   - `applyAttackEffect` is an announce-only stub: it returns a result object
//     and does NOT mutate any game state. Per-family execution is deferred
//     pending explicit user confirmation (project doctrine: do not silently
//     build execution).
//
// Attack data shape (from `rules-state.mjs` `ensureCardData`): each `attacks[]`
// entry is `{ name, cost[], damage (number), text }`, so `attack.text` is the
// parser's real input. `attackerCard` (the Pokémon card) is optional and only
// used for a friendly name in descriptions.

// Effect families an attack can be classified into (taxonomy Section D).
import { optionalCostBonusClause } from './optional-cost-bonus.mjs';
import { canonicalEffectWording } from './effect-wording.mjs';

export const ATTACK_FAMILIES = [
  'flat', // bare "30" damage number
  'per-energy', // "× the number of Energy attached" / "for each Energy attached"
  'per-prize', // "for each of your opponent's Prize cards"
  'per-turn', // "for each turn" / turn counters
  'multi-target', // "do N to each of your opponent's Pokémon"
  'extra-by-type', // "+N if the Defending Pokémon is [type]"
  'conditional-damage', // "if …, this attack does N more"
  'bench-damage', // "you may also do N to a benched Pokémon"
  'discard-cost', // "discard an Energy / N cards from this Pokémon / your hand"
  'discard-opponent', // "discard … from your opponent's deck / hand / Energy"
  'shuffle-cost', // "shuffle into your deck, then draw"
  'status-asleep', // "put the Defending Pokémon to Sleep"
  'status-paralyzed', // "Paralyze the Defending Pokémon"
  'status-poisoned', // "Poison the Defending Pokémon"
  'status-burned', // "Burn the Defending Pokémon"
  'status-confused', // "Confuse the Defending Pokémon"
  'dual-status', // "now Asleep and Poisoned" (two statuses at once)
  'self-status', // "This Pokémon is now Asleep" (status on the attacker)
  'coin-flip', // "flip a coin; if heads, …"
  'per-heads-coin', // "flip … for each heads" (damage scales with heads count)
  'heal', // "remove N damage counters" / "Heal N damage"
  'draw-attach', // "draw N / attach an Energy"
  'draw-until', // "draw cards until you have N cards"
  'search-deck', // "search your deck for … put onto Bench / into hand"
  'switch', // "then switch your Active"
  'move-energy', // "move an Energy from this Pokémon to a Benched Pokémon"
  'reveal-hand', // "your opponent reveals their hand"
  'conditional-ko', // "if … Special Condition … Knocked Out"
  'once-per-turn', // "Once during your turn: …"
  'damage-prevention', // "takes N less damage" / "prevent all damage"
  'next-turn-lock', // "can't use [attack]" / "can't attack" / "can't retreat"
  'self-damage', // "this Pokémon also does N damage to itself"
  'immunity', // "damage isn't affected by Weakness/Resistance"
  'redirect-damage', // "place N damage counters on the Attacking Pokémon"
  'mirror-heal', // heal self for damage dealt this attack
  'copy-attack', // choose another Pokémon's attack and use it
  'supporter-effect', // use an in-play Supporter card's effect as this attack
  'retaliate', // thorns: damage attacker next turn if hit
  'return-self', // put this Pokémon and attachments into hand
  'deferred-damage', // damage at end of opponent's next turn
  'look-opponent-deck', // look at / reorder top of opponent's deck
  'next-turn-bonus', // named attack does more damage next turn
  'devolve-opponent', // devolve each opponent's evolved Pokémon
  'recover-status', // recovers from all Special Conditions
  'hp-cap-damage', // place counters until remaining HP is N
  'return-opponent-energy', // return opponent's Active Energy to their hand
  'look-own-deck', // look at top of your deck and reorder
  'first-turn-attack', // "if you go first, you can use this attack on your first turn"
  'effect-prevention', // "prevent all effects of attacks … done to this Pokémon"
  'lost-zone', // "put … in the Lost Zone"
  'look-any-deck', // "look at the top N of either player's deck and reorder"
  'devolve-self', // "devolve any number of your Benched Pokémon"
  'move-damage-counter', // "move N damage counters from … to …"
  'neutralize-opponent-energy', // turn an opponent's Energy face down / strip its effect
  'unknown', // attack we can't place
];

// Normalize curly quotes to straight so keyword checks work on card text.
const lower = (v) =>
  String(v ?? '')
    .toLowerCase()
    .replace(/[\u2018\u2019]/g, "'");

// Recognized Pokémon energy types (for the "extra by type" family).
const TYPES = [
  'grass',
  'fire',
  'water',
  'lightning',
  'psychic',
  'fighting',
  'dark',
  'metal',
  'fairy',
  'dragon',
];
const TYPE_RE = TYPES.join('|');
const hasTypeMention = (t) => new RegExp(`\\b(${TYPE_RE})\\b`).test(t);

// Detect a dual-status application: "now Asleep and Poisoned",
// "is now Burned and Confused", etc. Returns the two status nouns or null.
export function dualStatus(t) {
  // The printed nouns may be quoted ("'Paralyzed' and 'Poisoned'") or bare; both apostrophes
  // are optional (the old pattern required a closing one, so bare printings never matched).
  const m = t.match(
    /now\s+'?(asleep|paralyzed|poisoned|burned|confused)'?\s+and\s+'?(asleep|paralyzed|poisoned|burned|confused)'?/
  );
  if (m && m[1] !== m[2]) return [m[1], m[2]];
  // Any "X and Y" pair (the nouns are explicit even when the "now" clause is phrased oddly).
  const m2 = t.match(
    /(asleep|paralyzed|poisoned|burned|confused)\s+and\s+(asleep|paralyzed|poisoned|burned|confused)/
  );
  return m2 && m2[1] !== m2[2] ? [m2[1], m2[2]] : null;
}

// Detect a self-status application: "This Pokémon is now Asleep."
// (status applied to the attacker, not the opponent's Active).
export function selfStatus(t) {
  const m = t.match(
    /this pok[ée]mon\s+is\s+now\s+(asleep|paralyzed|poisoned|burned|confused)/
  );
  return m ? m[1] : null;
}

// Whether the text *applies* a status (an application verb / "is now X"),
// as opposed to merely referencing it inside a condition ("if … is Burned,
// … more damage"). This is what lets conditional-damage win over status when
// a status noun appears in the condition clause (fix: Roasting Heat).
function appliesStatus(t, status) {
  switch (status) {
    case 'asleep':
      return /to sleep|now asleep|sleeps/.test(t);
    case 'paralyzed':
      return /paralyz/.test(t);
    case 'poisoned':
      return /poison/.test(t);
    case 'burned':
      return /\bburn/.test(t);
    case 'confused':
      return /confus/.test(t);
    default:
      return false;
  }
}

// Bucket an attack into a single effect family from its printed `text`.
// The most distinctive effect keyword wins; a bare damage number is the
// `flat` fallback. Non-attack / unrecognizable inputs return 'unknown'.
//
// Ordering notes (intentional, see Mega Evolution attack audit A–J):
//   - conditional-damage / extra-by-type run BEFORE bare status checks so a
//     status noun inside a condition ("if … is Burned, … more damage") is not
//     misfiled as a status application (E: Roasting Heat).
//   - status checks require an application verb ("put … to Sleep", "is now
//     Asleep", "Paralyze the …") rather than the bare noun, so conditions are
//     never stolen into a status family.
//   - dual-status and self-status are detected before the single-status
//     families so "now Asleep and Poisoned" / "This Pokémon is now Asleep"
//     keep their distinct meaning (E).
export function classifyAttackEffect(attack) {
  const text = lower(attack?.text ?? '');
  const hasDamage = Number.isFinite(attack?.damage);
  if (!text) {
    if (/^collect$/i.test(attack?.name ?? '')) return 'draw-attach';
    return hasDamage ? 'flat' : 'unknown';
  }
  const t = text;

  // Dual-status application (two statuses at once) — most specific status form.
  if (dualStatus(t)) return 'dual-status';
  // Self-status application (status on the attacker, not the opponent).
  if (selfStatus(t)) return 'self-status';

  // Conditional / type-gated extra damage — BEFORE bare status so a status
  // noun inside the condition clause is not misfiled as a status application.
  // Coin-conditional bonuses ("if heads/if tails … more damage") are excluded
  // here and handled by the coin-flip / per-heads-coin families below.
  const hasCoin = /flip a coin|flip \d+ coins?|a coin/.test(t);
  if (/if the defending pok[ée]mon is/.test(t) && hasTypeMention(t))
    return 'extra-by-type';
  if (
    !hasCoin &&
    /if .*more damage|if .*this attack does|if the defending|base damage is \d+|when the song is finished/.test(
      t
    )
  ) {
    return 'conditional-damage';
  }

  // Conditional KO (Abyss Eye) — before status so Special Condition refs aren't misfiled.
  if (
    /if your opponent's active pok[ée]mon is affected by a special condition/i.test(
      t
    ) &&
    /knocked out/i.test(t)
  ) {
    return 'conditional-ko';
  }
  if (
    /if your opponent's active pok[ée]mon is a basic pok[ée]mon/i.test(t) &&
    /knocked out/i.test(t)
  ) {
    return 'conditional-ko';
  }
  if (
    /if your opponent's active pok[ée]mon has any special energy attached/i.test(
      t
    ) &&
    /knocked out/i.test(t)
  ) {
    return 'conditional-ko';
  }
  if (/both active pok[ée]mon are knocked out/i.test(t)) {
    return 'conditional-ko';
  }
  if (
    /if your opponent's active pok[ée]mon is an evolved pok[ée]mon/i.test(t) &&
    /devolve it by putting/i.test(t)
  ) {
    return 'devolve-opponent';
  }

  // Counter placement on opponent Pokémon (Snipe, Pulverize, …).
  if (
    /choose \d+ of your opponent's pok[ée]mon and put \d+ damage counters on each/i.test(
      t
    )
  ) {
    return 'multi-target';
  }
  if (
    !/during pok[ée]mon checkup/i.test(t) &&
    /(?:place|put) \d+ damage counters? on/i.test(t) &&
    /your opponent's|opponent's active|1 of your opponent's pok[ée]mon/i.test(t)
  ) {
    return 'bench-damage';
  }
  if (
    /choose 1 of your opponent's pok[ée]mon.*does \d+ damage to that pok[ée]mon/i.test(
      t
    )
  ) {
    return 'bench-damage';
  }
  if (/put damage counters on (?!the attacking)[^.]* equal to/i.test(t) && /opponent's/i.test(t)) {
    return 'bench-damage';
  }

  // Status application (single) — requires an application verb.
  if (appliesStatus(t, 'asleep')) return 'status-asleep';
  if (appliesStatus(t, 'paralyzed')) return 'status-paralyzed';
  if (appliesStatus(t, 'poisoned')) return 'status-poisoned';
  if (appliesStatus(t, 'burned')) return 'status-burned';
  if (appliesStatus(t, 'confused')) return 'status-confused';

  // Target shape — multi-Pokémon and bench damage.
  if (
    /each of your opponent's pok[ée]mon|to all of your opponent's|to every of|each pok[ée]mon|does \d+ damage to each defending pok[ée]mon/.test(
      t
    )
  ) {
    return 'multi-target';
  }
  if (
    /(benched pok[ée]mon|a benched|your bench)/.test(t) &&
    /damage|do \d|\d+ damage|hit/.test(t)
  ) {
    return 'bench-damage';
  }

  // An Energy attach the rest hangs off names the attack (I115): "Attach … from your hand.
  // If you do, switch/heal …" and a search-and-attach followed by "Then, …". A cost chain
  // ("Discard … If you do, <effect>") keeps its effect's family.
  const [first, second = ''] = t.split(/(?<=\.)\s+/);
  const attachChain =
    (/^if you do,/.test(second) && /^attach [^.]*from your hand/.test(first)) ||
    /^search your deck for [^.]*\battach\b/.test(first);
  if (second && attachChain) {
    const primary = classifyAttackEffect({ ...attack, text: first });
    if (primary !== 'flat' && primary !== 'unknown') return primary;
  }

  // Follow-up actions that ride on the attack.
  if (/your opponent reveal(?:s)? (?:their|his or her) hand/i.test(t))
    return 'reveal-hand';
  if (/reveal any number of .* from your hand/i.test(t))
    return 'conditional-damage';
  if (
    /move an? energy from this pok[ée]mon/i.test(t) ||
    (/move\b[^.;]*\benergy\b/i.test(t) &&
      /benched pok[ée]mon|your bench/i.test(t)) ||
    (/move\b[^.;]*\benergy\b/i.test(t) && /opponent's pok[ée]mon/i.test(t)) ||
    /move any amount of (?:\{[a-zA-Z]\} )?energy from your pok[ée]mon to your other pok[ée]mon/i.test(
      t
    ) ||
    /move any number of [^.]*energy [^.]*to your other pok[ée]mon/i.test(t) ||
    /move as many [^.]*energy attached[^.]*to your other pok[ée]mon/i.test(t) ||
    /move a? [^.;]*energy[^.;]*to 1 of your pok[ée]mon/i.test(t) ||
    /return (?:\d+|an?) [^.]*energy[^.]*to your hand/i.test(t)
  ) {
    return 'move-energy';
  }
  // Move damage counters between Pokémon (Transfer Pain).
  if (/\bmove \d+ damage counters? from [^.]* to /i.test(t)) {
    return 'move-damage-counter';
  }
  if (
    /(remove|heal)[^.]*damage counter|remove [^.]*counters|heal \d+ damage/.test(
      t
    )
  )
    return 'heal';
  if (/switch/.test(t)) return 'switch';
  if (/draw cards until you have \d+ cards/.test(t)) return 'draw-until';
  if (/each player draws \d+ cards?/.test(t)) return 'draw-attach';
  if (
    /draws? (?:a |the )?\d*\s*cards?|attach [^.]*energy|\bcollect\b/.test(t) ||
    /^collect$/i.test(attack?.name ?? '')
  )
    return 'draw-attach';

  // Coin-flip branching (per-heads scaling is the more specific form).
  if (/for each heads/.test(t) && /flip/.test(t)) return 'per-heads-coin';
  if (/flip a coin|flip \d+ coins?|a coin/.test(t)) return 'coin-flip';

  // Scaling damage.
  if (
    /number of energy|× the number|\* the number|times the (?:number|amount) of|for each damage counter|does \d+(?: more)? damage for each .*energy attached|for each (?:\{[a-zA-Z]\}\s*|[a-zA-Z]+\s+)?energy attached/.test(
      t
    ) ||
    /does \d+(?: more)? damage for each (of )?your pok[ée]mon in play/.test(
      t
    ) ||
    /for each of your .+ in play/.test(t) ||
    /for each \{[a-zA-Z]\} pok[ée]mon in play/.test(t) ||
    /round attack/.test(t) ||
    /team rocket's pok[ée]mon in play/.test(t) ||
    /ancient pok[ée]mon in play/.test(t) ||
    /beedrill and beedrill ex in play/.test(t) ||
    /special energy card attached to this pok[ée]mon/.test(t) ||
    /special condition affecting your opponent's active/.test(t) ||
    /for each card in your opponent's hand/.test(t) ||
    /for each [^.]*card in your opponent's hand/.test(t) ||
    /for each card in your hand/.test(t) ||
    /for each of your pok[ée]mon that has any damage counters/.test(t) ||
    /damage for each card in your hand/.test(t) ||
    /tauros.*in its name.*damage counter/.test(t) ||
    /for each \{c\} in your opponent's active pok[ée]mon's retreat cost/.test(t) ||
    /for each \{c\}(?: energy)? in the defending pok[ée]mon's retreat cost/.test(t) ||
    /count the (?:number|amount) of (?!prize).*put that many damage counters/.test(t) ||
    /special condition affecting (?:this pok[ée]mon|the defending)/.test(t) ||
    /times the total amount of energy attached/.test(t) ||
    /for each type of basic energy/.test(t) ||
    /for each trainer card your opponent has in play/.test(t) ||
    /for each card put in the lost zone/.test(t) ||
    /for each [^.]*you have in play/.test(t) ||
    /for each other pok[ée]mon in play/.test(t) ||
    /for each [^.]*energy card attached/.test(t) ||
    /for each technical machine/.test(t)
  ) {
    return 'per-energy';
  }
  if (
    /for each (of )?(your opponent's )?prize|each prize card|prize card/.test(t)
  )
    return 'per-prize';
  if (
    /for each turn|each turn|turn counter|this is the \d+th turn|this is the first turn/.test(
      t
    )
  ) {
    return 'per-turn';
  }
  // Per-heads coin scaling (damage scales with the number of heads).
  if (/for each heads/.test(t)) return 'per-heads-coin';

  // Self-damage (the attack deals damage to the attacker or its own side).
  if (
    /(this pok[ée]mon|it) (also )?does \d+ damage to (itself|itself)/.test(t) ||
    /does \d+ damage to itself/.test(t) ||
    /does \d+ damage to (?:1 of )?your pok[ée]mon/.test(t) ||
    /put \d+ damage counters? on (?:1 of )?your pok[ée]mon/.test(t) ||
    /put \d+ damage counters? on (?!the |your |1 of |this |that |each )[a-z]/.test(t) ||
    /put \d+ damage counters? on this pok[ée]mon/.test(t)
  ) {
    return 'self-damage';
  }

  // Damage prevention / next-turn protection.
  if (
    /takes \d+ less damage|prevent all damage|do \d+ less damage|less damage from attacks|damage done (?:by|to)[^.]*reduced by \d+|prevent that attack's damage|would be damaged by an attack, prevent/.test(
      t
    )
  ) {
    return 'damage-prevention';
  }

  // Effect prevention (protects against non-damage attack effects, sometimes
  // including damage — "prevent all effects of attacks … done to this Pokémon").
  if (/prevent all effects/.test(t)) {
    return 'effect-prevention';
  }

  // Next-turn lock (can't use / can't attack / can't retreat / can't play cards).
  if (
    /can't use|can't attack|can't retreat|cannot use|cannot attack|cannot retreat/.test(
      t
    ) ||
    /can't play any (item|supporter) cards?/.test(t) ||
    /can't play any [^.]*cards? from (?:their|his or her) hand/.test(t) ||
    /can't be healed/.test(t) ||
    /can't play any pok[ée]mon from (?:their|his or her) hand to evolve/.test(t) ||
    /energy cards? can't be attached from your opponent's hand/.test(t) ||
    /retreat cost is \{c\} more/.test(t) ||
    /attacks used by the defending pok[ée]mon cost \{c\} more/.test(t) ||
    /defending pok[ée]mon's attacks cost \{c\}/.test(t) ||
    /damage done to [^.]* by attacks is increased by \d+/.test(t) ||
    /defending pok[ée]mon's weakness is now \{c\}/.test(t)
  ) {
    return 'next-turn-lock';
  }

  // Mirror heal (heal self for damage dealt this attack).
  if (/heal from this pok[ée]mon the same amount of damage you did/.test(t)) {
    return 'mirror-heal';
  }

  // Copy another Pokémon's attack.
  if (
    /choose 1 of .* attacks and use it as this attack/.test(t) ||
    /choose an attack from .* and use it as this attack/.test(t) ||
    /choose 1 of your pok[ée]mon's attacks from the lost zone and use it as this attack/.test(t) ||
    /choose 1 of the defending pok[ée]mon's attacks/.test(t) ||
    /choose 1 of your opponent's benched pok[ée]mon's attacks/.test(t)
  ) {
    return 'copy-attack';
  }

  // Use an in-play Supporter card's effect as this attack (Detour).
  if (
    /use the effect (?:of|on) that card as the effect of this attack/.test(t)
  ) {
    return 'supporter-effect';
  }

  // Retaliate / thorns (damage attacker next turn if this Pokémon is hit).
  if (
    /(?:if this pok[ée]mon is damaged by an attack|if an attack does damage to)/.test(t) &&
    /(?:put (?:\d+ )?damage counters on the attacking pok[ée]mon|attacks your opponent's active pok[ée]mon for \d+ damage)/.test(
      t
    )
  ) {
    return 'retaliate';
  }

  // Return self to hand with attachments.
  if (
    /put this pok[ée]mon and all attached cards into your hand/.test(t) ||
    /put 1 of your benched pok[ée]mon and all attached cards into your hand/.test(
      t
    ) ||
    /return this pok[ée]mon and all (?:cards|energy cards) attached to it to your hand/.test(
      t
    ) ||
    /return [a-z][a-z'’.\- ]+ and all (?:cards|energy cards) attached to it to your hand/.test(
      t
    ) ||
    /and all cards attached to it on the bottom of your deck/.test(t)
  ) {
    return 'return-self';
  }

  // Deferred damage / delayed KO (end of opponent's next turn).
  if (
    /at the end of your opponent's next turn.*put .* damage counters/.test(t) ||
    /at the end of your opponent's next turn.*will be knocked out/.test(t)
  ) {
    return 'deferred-damage';
  }

  // Look at opponent's deck top.
  if (/look at the top .* of your opponent's deck/.test(t)) {
    return 'look-opponent-deck';
  }

  // Look at either player's deck top (choose which).
  if (/look at the top .* (?:of|on) either player's deck/.test(t)) {
    return 'look-any-deck';
  }

  // Look at your own deck top.
  if (/look at the top .* of your deck/.test(t)) {
    return 'look-own-deck';
  }

  // Next-turn attack bonus (Echoed Voice, Meteor Mash, …).
  if (
    /during your next turn.*attack does .* more damage/.test(t) ||
    /during your next turn, attacks used by this pok[ée]mon do \d+ more damage/.test(
      t
    ) ||
    /during your next turn, this pok[ée]mon's attacks do \d+ more damage/.test(t) ||
    /during your next turn, each of this pok[ée]mon's attacks does \d+ more damage/.test(
      t
    ) ||
    /during your next turn, [a-z'’]+'s attacks do \d+ more damage/.test(t) ||
    /during your next turn, [a-z'’]+'s retreat cost is 0/.test(t) ||
    /during your next turn, .* does \d+ damage plus \d+ more damage/.test(t) ||
    // Rayquaza VMAX Max Wyrmwind (customhb): "this Pokémon's Max Wyrmwind does 40 more damage".
    /during your next turn, this pok[ée]mon's [a-z' -]+? does \d+ more damage/.test(t)
  ) {
    return 'next-turn-bonus';
  }

  // Devolve opponent evolved Pokémon (single or all).
  if (
    /devolve each of your opponent's evolved pok[ée]mon/.test(t) ||
    /devolve 1 of your opponent's evolved pok[ée]mon/.test(t) ||
    /remove the highest stage evolution card/.test(t)
  ) {
    return 'devolve-opponent';
  }

  // Devolve your own Benched Pokémon (Time Distortion / Digital Reboot).
  if (/devolve (?:any number of|as many of) your benched pok[ée]mon/.test(t)) {
    return 'devolve-self';
  }

  // Recover from all Special Conditions.
  if (
    /recovers from all special conditions/.test(t) ||
    /remove (?:all special conditions|the special condition)/.test(t)
  ) {
    return 'recover-status';
  }

  // HP-cap damage placement.
  if (/until its remaining hp is \d+/.test(t)) {
    return 'hp-cap-damage';
  }

  // Return opponent Active's Energy to their hand.
  if (
    /put .* energy attached to your opponent's active pok[ée]mon into their hand/.test(
      t
    ) ||
    /put \d+ energy attached to your opponent's active stage 2 pok[ée]mon into their hand/.test(
      t
    )
  ) {
    return 'return-opponent-energy';
  }

  // Neutralize an opponent's Energy (face-down / no effect but providing Energy).
  if (/treat that card as a special energy card/.test(t)) {
    return 'neutralize-opponent-energy';
  }

  // Next-turn vulnerability on Defending Pokémon or this Pokémon.
  if (
    /defending pok[ée]mon takes \d+ more damage from attacks/.test(t) ||
    /this pok[ée]mon takes \d+ more damage from attacks/.test(t)
  ) {
    return 'next-turn-lock';
  }

  // Immunity (damage not affected by Weakness/Resistance/effects).
  if (
    /isn't affected by|is not affected by|not affected by (weakness|resistance)/.test(
      t
    ) ||
    /has no weakness/.test(t) ||
    /don't apply (?:weakness|resistance)/.test(t)
  ) {
    return 'immunity';
  }

  // Redirect-damage (place counters on the Attacking Pokémon).
  if (/place \d+ damage counters on the attacking pok[ée]mon/.test(t)) {
    return 'redirect-damage';
  }

  // Costs attached to the attack.
  if (
    /discard/.test(t) &&
    /your opponent's (deck|hand|active pok[ée]mon)/.test(t)
  ) {
    return 'discard-opponent';
  }
  if (/discard/.test(t)) return 'discard-cost';
  // Deck search (Call for Family, Flock, Lucky Find, …) — before shuffle so
  // trailing "then, shuffle your deck" is not misfiled as shuffle-cost.
  if (/search your deck for/i.test(t)) return 'search-deck';
  if (/shuffle\s+(?:your\s+)?hand\s+into\s+(?:your\s+|the\s+)?deck/i.test(t)) {
    return 'shuffle-cost';
  }
  if (/shuffle/.test(t)) return 'shuffle-cost';

  // Lost Zone placement (Energy / cards from deck or discard, either side).
  if (/in the lost zone/.test(t)) return 'lost-zone';

  // Turn-locked one-shot / bench attacks.
  if (/once (during your turn|per turn|during the game)/.test(t))
    return 'once-per-turn';
  if (
    /this attack can be used even if this pok[ée]mon is on the bench/.test(t)
  ) {
    return 'once-per-turn';
  }

  // Hand-scaling counter placement, return-energy, lowest-HP KO — before flat.
  if (
    /place \d+ damage counters? on your opponent's active.*for each card in your hand/.test(
      t
    )
  ) {
    return 'bench-damage';
  }
  if (/put (?:\d+|an?) .*energy .* into your hand/.test(t))
    return 'move-energy';
  if (
    /you may put all energy attached to this pok[ée]mon into your hand to have this attack do \d+ more damage/.test(
      t
    )
  ) {
    return 'conditional-damage';
  }
  if (
    /if this pok[ée]mon is affected by a special condition, ignore all energy in this attack's cost/.test(
      t
    )
  ) {
    return 'conditional-damage';
  }
  if (
    /you can use this attack only if this pok[ée]mon used .+ during your last turn/.test(
      t
    )
  ) {
    return 'conditional-damage';
  }
  if (/exactly \d+ damage counters/.test(t) && /knocked out/.test(t))
    return 'conditional-ko';
  if (
    /knock out 1 of your opponent's pok[ée]mon that has exactly \d+ damage counters/.test(
      t
    )
  ) {
    return 'conditional-ko';
  }
  if (/least hp remaining/.test(t) && /knocked out/.test(t))
    return 'conditional-ko';
  if (/fewest remaining hp/.test(t) && /knocked out/.test(t))
    return 'conditional-ko';
  if (/hp or less remaining/.test(t) && /knock(?:ed)? out/.test(t))
    return 'conditional-ko';
  if (
    /if your opponent's active pok[ée]mon is (?:asleep|paralyzed|poisoned|burned|confused)/.test(
      t
    ) &&
    /knocked out/.test(t)
  ) {
    return 'conditional-ko';
  }
  if (/for each damage counter/.test(t)) return 'per-energy';
  if (/this attack can be used for/.test(t)) return 'conditional-damage';

  // First-turn permission ("If you go first, you can use this attack …") — a
  // use grant, not an effect; only reached when no real effect matched above.
  if (/if you go first, you can use this attack/.test(t)) {
    return 'first-turn-attack';
  }

  return hasDamage ? 'flat' : 'unknown';
}

// Human-readable, guidance-only description of the attack family (for
// announcements). Complements the printed card text; use for a single-line
// family summary.
export function describeAttackEffect(attack, attackerCard = {}) {
  const family = classifyAttackEffect(attack, attackerCard);
  const name = attackerCard?.name || attack?.name || 'This attack';
  const attackName = attack?.name || 'the attack';
  const damage = Number.isFinite(attack?.damage)
    ? attack.damage
    : 'the printed';

  switch (family) {
    case 'flat':
      return `${name}: "${attackName}" deals ${damage} damage (plus weakness/resistance).`;
    case 'per-energy':
      return `${name}: "${attackName}" scales with the number of Energy attached — count the relevant Energy for the total.`;
    case 'per-prize':
      return `${name}: "${attackName}" deals more the fewer Prize cards remain — count the relevant Prizes.`;
    case 'per-turn':
      return `${name}: "${attackName}" scales with how many turns it has been played — track the turn counter.`;
    case 'first-turn-attack':
      return `${name}: "${attackName}" can be used on your first turn if you go first — no other effect.`;
    case 'multi-target':
      return `${name}: "${attackName}" hits each of your opponent's Pokémon — apply damage to all of them, not just the Active.`;
    case 'extra-by-type':
      return `${name}: "${attackName}" deals bonus damage if the Defending Pokémon matches a certain type — check its type before resolving.`;
    case 'conditional-damage':
      return `${name}: "${attackName}" has a conditional bonus — resolve the stated condition before finalizing the damage.`;
    case 'bench-damage':
      return `${name}: "${attackName}" can also deal damage to a benched Pokémon — pick the bench target if you choose.`;
    case 'discard-cost':
      return `${name}: "${attackName}" requires discarding cards as a cost — pay it before resolving the effect.`;
    case 'lost-zone':
      return `${name}: "${attackName}" puts cards into the Lost Zone — move them there as printed.`;
    case 'discard-opponent':
      return `${name}: "${attackName}" discards cards from your opponent's deck/hand/Energy — resolve the discard as printed.`;
    case 'shuffle-cost':
      return `${name}: "${attackName}" involves shuffling into your deck and/or drawing — resolve the shuffle/draw order as printed.`;
    case 'status-asleep':
      return `${name}: "${attackName}" puts the Defending Pokémon to Sleep — it will need to flip heads to act next turn.`;
    case 'status-paralyzed':
      return `${name}: "${attackName}" Paralyzes the Defending Pokémon — it can't attack next turn, then it clears.`;
    case 'status-poisoned':
      return `${name}: "${attackName}" Poisons the Defending Pokémon — it loses 10 HP at the end of its owner's turn.`;
    case 'status-burned':
      return `${name}: "${attackName}" Burns the Defending Pokémon — each turn its owner flips a coin; on tails, 20 damage.`;
    case 'status-confused':
      return `${name}: "${attackName}" Confuses the Defending Pokémon — before it attacks, its owner flips; on tails it does 30 to itself.`;
    case 'dual-status':
      return `${name}: "${attackName}" applies TWO status conditions at once — read the card text for both.`;
    case 'self-status':
      return `${name}: "${attackName}" applies a status to itself (the attacker), not the opponent — read the card text.`;
    case 'coin-flip':
      return `${name}: "${attackName}" depends on a coin flip — resolve heads/tails before applying the outcome.`;
    case 'per-heads-coin':
      return `${name}: "${attackName}" deals more damage per heads — flip the printed number of coins and count heads.`;
    case 'heal':
      return `${name}: "${attackName}" heals/removes damage counters — choose which Pokémon to heal as printed.`;
    case 'draw-attach':
      return `${name}: "${attackName}" draws cards and/or attaches Energy as part of its effect.`;
    case 'draw-until':
      return `${name}: "${attackName}" draws until you reach a hand-size target — count your hand before drawing.`;
    case 'search-deck':
      return `${name}: "${attackName}" searches your deck — pick the matching card(s), put them on your Bench or into your hand, then shuffle.`;
    case 'switch':
      return `${name}: "${attackName}" includes a switch — bring in or swap a Pokémon after resolving damage.`;
    case 'move-energy':
      return `${name}: "${attackName}" moves Energy from this Pokémon to a Benched Pokémon — pick the Energy and destination as printed.`;
    case 'move-damage-counter':
      return `${name}: "${attackName}" moves damage counters between Pokémon — move them as printed.`;
    case 'reveal-hand':
      return `${name}: "${attackName}" reveals your opponent's hand — list the cards for both players.`;
    case 'conditional-ko':
      return `${name}: "${attackName}" Knocks Out the opponent's Active if it has a Special Condition — check status before resolving.`;
    case 'once-per-turn':
      return `${name}: "${attackName}" has a once-per-turn effect — it can be used only once before your next turn.`;
    case 'damage-prevention':
      return `${name}: "${attackName}" reduces or prevents damage to this Pokémon on the next turn — track the protection window.`;
    case 'effect-prevention':
      return `${name}: "${attackName}" prevents attack effects (and sometimes damage) done to this Pokémon next turn — track the protection window.`;
    case 'next-turn-lock':
      return `${name}: "${attackName}" locks this Pokémon out of an action next turn — remember the restriction.`;
    case 'self-damage':
      return `${name}: "${attackName}" also deals damage to itself — apply the self-damage after the main hit.`;
    case 'immunity':
      return `${name}: "${attackName}"'s damage ignores Weakness/Resistance and certain effects — skip those modifiers.`;
    case 'redirect-damage':
      return `${name}: "${attackName}" redirects damage onto the Attacking Pokémon — apply the counters as printed.`;
    case 'mirror-heal':
      return `${name}: "${attackName}" heals this Pokémon for the same amount of damage it dealt to the opponent's Active.`;
    case 'copy-attack':
      return `${name}: "${attackName}" lets you choose another Pokémon's attack and use it as this attack — pick the attack to copy.`;
    case 'supporter-effect':
      return `${name}: "${attackName}" uses the effect of an in-play Supporter card as this attack — resolve that card's effect.`;
    case 'retaliate':
      return `${name}: "${attackName}" punishes the Attacking Pokémon next turn if this Pokémon is damaged — track the thorns effect.`;
    case 'return-self':
      return `${name}: "${attackName}" returns this Pokémon and all attached cards to your hand.`;
    case 'deferred-damage':
      return `${name}: "${attackName}" places damage counters at the end of your opponent's next turn — remember the delayed hit.`;
    case 'look-opponent-deck':
      return `${name}: "${attackName}" lets you look at the top of your opponent's deck and put the cards back in any order.`;
    case 'look-own-deck':
      return `${name}: "${attackName}" lets you look at the top of your deck and put the cards back in any order.`;
    case 'look-any-deck':
      return `${name}: "${attackName}" lets you look at the top of either player's deck and put the cards back in any order.`;
    case 'next-turn-bonus':
      return `${name}: "${attackName}" boosts a named attack's damage on your next turn — track the bonus.`;
    case 'devolve-opponent':
      return `${name}: "${attackName}" devolves each of your opponent's evolved Pokémon — resolve each evolution stack.`;
    case 'devolve-self':
      return `${name}: "${attackName}" devolves your own Benched Pokémon — resolve each evolution stack and return the Evolution cards as printed.`;
    case 'recover-status':
      return `${name}: "${attackName}" clears all Special Conditions from this Pokémon.`;
    case 'hp-cap-damage':
      return `${name}: "${attackName}" places damage counters until the Defending Pokémon's remaining HP hits the printed cap.`;
    case 'return-opponent-energy':
      return `${name}: "${attackName}" returns Energy from your opponent's Active Pokémon to their hand.`;
    case 'neutralize-opponent-energy':
      return `${name}: "${attackName}" turns an opponent's Energy face down so it only provides Energy — track it until the effect ends.`;
    case 'unknown':
    default:
      return `${name}: attack present (no specific family recognized — read the card text for the full effect).`;
  }
}

// Announce-only stub. Returns a result describing the recognized family and a
// message, but performs NO game-state mutation. `executed` is always false
// until a family's execution is explicitly built + user-confirmed (Pieces
// B–D in the handoff plan).
export function applyAttackEffect(attack, attackerCard = {}) {
  const family = classifyAttackEffect(attack, attackerCard);
  const description = describeAttackEffect(attack, attackerCard);
  return {
    family,
    executed: false,
    message: `✦ ${description} (announce-only — effect execution not yet implemented)`,
  };
}

// Gates of a multi-coin attack, read against the attack's own flips.
const MULTI_COIN_GATES = [
  [/^if both (?:of them )?are heads,\s*/, () => ({ headsCount }) => headsCount >= 2],
  [/^if all (?:of them )?are heads,\s*/, () => ({ headsCount, flips }) => flips.length > 0 && headsCount === flips.length],
  [/^if (?:at least (\d+) of them are|(\d+) or more (?:of them )?are) heads,\s*/, (m) => ({ headsCount }) => headsCount >= Number(m[1] || m[2])],
];

function multiCoinGate(sentence) {
  for (const [re, build] of MULTI_COIN_GATES) {
    const m = re.exec(sentence);
    if (m) return { length: m[0].length, holds: build(m) };
  }
  return null;
}

/**
 * Next-turn locks from attack text:
 * - selfCannotAttack: "can't attack during your next turn"
 * - selfCannotUseAttack: "can't use [Attack Name] during your next turn"
 * - oppCannotRetreat: "the Defending Pokémon can't retreat during your opponent's next turn"
 * - oppCannotAttack: "the Defending Pokémon can't attack during your opponent's next turn"
 *
 * A sentence gated "If heads," / "If tails," counts only when the coin shows that face; any
 * other "If <condition>, …" sentence counts when `conditionHolds(condition)` is true (Dialga-EX
 * Chrono Wind: "If the Defending Pokémon is a Pokémon-EX, it can't attack …").
 * @param {object} attack Printed attack ({ name, text })
 * @param {{ coin?: 'heads'|'tails'|null, headsCount?: number, flips?: string[],
 *   conditionHolds?: (condition: string) => boolean }} [flip] The attack's coin result and a
 *   board-condition reader; without one, conditional sentences set no lock
 */
export function parseNextTurnLock(
  attack,
  { coin = null, headsCount = 0, flips = [], conditionHolds = () => false } = {}
) {
  const shows = (face) => coin === face || (face === 'heads' && headsCount > 0);
  const t = lower(canonicalEffectWording(attack?.text ?? ''))
    .split(/(?<=\.)\s+/)
    .flatMap((sentence) => {
      const gate = /^if (heads|tails),\s*/.exec(sentence);
      if (gate) return shows(gate[1]) ? [sentence.slice(gate[0].length)] : [];
      // Several coins: "If both are heads, …" (Melmetal ex), "If at least 2 of them are heads, …".
      const multi = multiCoinGate(sentence);
      if (multi) return multi.holds({ headsCount, flips }) ? [sentence.slice(multi.length)] : [];
      const condition = /^if ([^,]+), (.+)$/.exec(sentence);
      if (condition) return conditionHolds(condition[1]) === true ? [condition[2]] : [];
      return /^if\b/.test(sentence) ? [] : [sentence];
    })
    .join(' ');
  if (!t) return null;

  const out = {
    selfCannotAttack: false,
    selfCannotUseAttack: null,
    oppCannotRetreat: false,
    oppCannotAttack: false,
  };

  // Spinarak [Neo Genesis 75] Scary Face: "until the end of your opponent's next turn, the
  // Defending Pokémon can't attack or retreat."
  if (
    /(?:during|until\s+the\s+end\s+of)\s+your\s+opponent's\s+next\s+turn,\s+the\s+defending\s+pok[ée]mon\s+can(?:'t|not)\s+attack\s+or\s+retreat/i.test(t) ||
    /defending\s+pok[ée]mon\s+can(?:'t|not)\s+attack\s+or\s+retreat\s+(?:during|until\s+the\s+end\s+of)\s+your\s+opponent's\s+next\s+turn/i.test(t)
  ) {
    out.oppCannotAttack = true;
    out.oppCannotRetreat = true;
  }

  // Opponent retreat lock
  if (
    /(?:defending pok[ée]mon|it)\s+can(?:'t|not)\s+retreat\s+during\s+your\s+opponent's\s+next\s+turn/i.test(
      t
    ) ||
    /during\s+your\s+opponent's\s+next\s+turn,\s+the\s+defending\s+pok[ée]mon\s+can(?:'t|not)\s+retreat/i.test(
      t
    ) ||
    /can(?:'t|not)\s+retreat\s+during\s+your\s+opponent's\s+next\s+turn/i.test(
      t
    ) ||
    // Older wording with no duration (Pinsir Vise Grip): "the Defending Pokémon can't retreat."
    /(?:^|[.,] )(?:the defending pok[ée]mon|your opponent's active pok[ée]mon) can't retreat(?:\.|$)/.test(t) ||
    // customhb Charizard VMAX G-Max Wildfire: "Your opponent's Active Pokémon is now Burned and can't retreat."
    /(?:the defending pok[ée]mon|your opponent's active pok[ée]mon) is now [a-z]+(?:,? (?:and )?[a-z]+)* and can(?:'t|not) retreat\b/.test(t) ||
    // Carvanha Big Bite: "… can't retreat until the end of your opponent's next turn"; Umbreon
    // ex Black Cry: "… can't retreat or use any Poké-Powers during …".
    /(?:defending pok[ée]mon|it)\s+can(?:'t|not)\s+retreat(?:\s+or\s+[^.]*?)?\s+(?:during|until\s+the\s+end\s+of)\s+your\s+opponent's\s+next\s+turn/i.test(
      t
    )
  ) {
    out.oppCannotRetreat = true;
  }

  // Opponent attack lock (the Defending Pokémon can't attack next turn)
  if (
    /(?:defending pok[ée]mon|it)\s+can(?:'t|not)\s+attack\s+during\s+your\s+opponent's\s+next\s+turn/i.test(
      t
    ) ||
    /during\s+your\s+opponent's\s+next\s+turn,\s+the\s+defending\s+pok[ée]mon\s+can(?:'t|not)\s+attack/i.test(
      t
    ) ||
    /can(?:'t|not)\s+attack\s+during\s+your\s+opponent's\s+next\s+turn/i.test(t) ||
    // Aurorus Freezing Chill: "During your opponent's next turn, the Defending Pokémon can't use
    // attacks."
    /during\s+your\s+opponent's\s+next\s+turn,\s+the\s+defending\s+pok[ée]mon\s+can(?:'t|not)\s+use\s+attacks/i.test(t) ||
    /defending\s+pok[ée]mon\s+can(?:'t|not)\s+use\s+attacks\s+during\s+your\s+opponent's\s+next\s+turn/i.test(t)
  ) {
    out.oppCannotAttack = true;
  }

  // Self cannot use specific attack
  const specificMatch =
    t.match(
      /during your next turn, this pok[ée]mon can(?:'t|not) use ([^.]+)/i
    ) ||
    t.match(/this pok[ée]mon can(?:'t|not) use ([^.]+) during your next turn/i) ||
    // Homebrew Aegislash King's Shield: "You can't use King's Shield during your next turn."
    t.match(/\byou can(?:'t|not) use (?!this attack\b)([^.]+?) during your next turn/i);
  if (specificMatch) {
    out.selfCannotUseAttack = specificMatch[1].trim();
  } else if (/you can(?:'t|not) use this attack during your next turn/.test(t) && attack?.name) {
    // Sabrina's Alakazam Mega Burn.
    out.selfCannotUseAttack = attack.name;
  } else if (
    /during your next turn, this pok[ée]mon can(?:'t|not) attack/i.test(t) ||
    /this pok[ée]mon can(?:'t|not) attack during your next turn/i.test(t)
  ) {
    out.selfCannotAttack = true;
  }

  // Giratina ex Shadow Force (customhb): "This Pokémon cannot retreat during your next turn."
  // Garchomp Outrage (customhb-041, set.json record): "During your next turn, this Pokémon can't retreat, and …".
  if (/this pok[ée]mon can't retreat during your next turn|during your next turn, this pok[ée]mon can't retreat\b/.test(t)) {
    out.selfCannotRetreat = true;
  }

  // Gouging Fire ex Blaze Blitz: "This Pokémon can't use Blaze Blitz again until it leaves the
  // Active Spot."
  const whileActive = t.match(/this pok[ée]mon can(?:'t|not) use ([^.]+?) again until it leaves the active spot/);
  if (whileActive) out.selfCannotUseAttackWhileActive = whileActive[1].trim();

  if (
    !out.selfCannotAttack &&
    !out.selfCannotUseAttack &&
    !out.selfCannotUseAttackWhileActive &&
    !out.selfCannotRetreat &&
    !out.oppCannotRetreat &&
    !out.oppCannotAttack
  ) {
    return null;
  }
  return out;
}

const ENERGY_SYMBOL_WORDS = {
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
};
const DISCARD_ENERGY_TYPES = [
  'fire',
  'water',
  'grass',
  'lightning',
  'psychic',
  'fighting',
  'darkness',
  'metal',
  'fairy',
  'dragon',
];

const energyTypeName = (word) =>
  DISCARD_ENERGY_TYPES.includes(word) ? word.charAt(0).toUpperCase() + word.slice(1) : null;
const discardCount = (raw) =>
  raw === 'a' || raw === 'an' ? 1 : parseInt(raw, 10) || 1;

/**
 * Energy discard requirements from attacker:
 * - all: discard all energy from this Pokémon
 * - count: number of energy cards to discard (Infinity = all of energyType)
 * - energyType: specific type if required (e.g. 'Fire')
 * - special: only Special Energy cards count (Infinity count = all of them)
 * - parts: several typed requirements ("a {W} and a {L} Energy"), each { count, energyType }
 *
 * Printed text uses symbols ("Discard 2 {R} Energy"); they are read as type words. Costs that
 * need a player decision ("… or all basic {L} Energy", "as many as you like", "any amount",
 * "up to") or depend on a coin ("If tails, discard …") return null.
 */
export function parseAttackEnergyDiscard(attack) {
  const t = lower(attack?.text ?? '')
    .replace(/\{([a-z])\}/g, (m, letter) => ENERGY_SYMBOL_WORDS[letter] || m)
    .replace(/\bbasic (?=[a-z]+ energy)/g, '')
    // "Discard all {R} Energy cards attached to Arcanine" reads as "… Energy attached to …".
    .replace(/\benergy cards?\b/g, 'energy');
  if (!t || !t.includes('discard')) return null;

  const sentence = t
    .split(/(?<=\.)\s+/)
    .find((s) => /discard\b[^.]*\benergy\b[^.]*(?:attached to|from) this pok[ée]mon/.test(s));
  // A coin-gated discard is the atkDiscardSelfEnergy step's (design 032).
  if (!sentence || /^(?:if heads|if tails|for each heads)\b/.test(sentence)) return null;
  // "You may discard … If you do, …" is offered and paid before damage (optional-cost-bonus.mjs).
  if (optionalCostBonusClause(attack?.text)?.cost?.kind === 'discardEnergy') return null;
  // "You may discard … If you do, <effect>" (Hydreigon Dark Destruction) is an optional step whose
  // cost gates the effect (attack-steps.mjs).
  if (/^you may discard\b/.test(sentence) && /\bif you do, (?!this attack does)/.test(t)) return null;
  // "… from this Pokémon and your opponent's Active Pokémon" is atkDiscardBothActiveEnergy's.
  if (/\bthis pok[ée]mon and your opponent's active pok[ée]mon\b/.test(sentence)) return null;

  // "Discard all Energy from this Pokémon" / "Discard all Energy attached to this Pokémon"
  if (/discard all energy (?:attached to|from) this pok[ée]mon/i.test(sentence)) {
    return { all: true, count: Infinity, energyType: null };
  }

  // What follows "in order to" is what the cost buys (Dark Golduck Third Eye: "… in order to draw
  // up to 3 cards"), not part of the count.
  const costClause = sentence.replace(/\s+in order to\b.*$/, '');
  if (/\bor (?:all|up to|any amount|an?|\d+)\b|as many|any amount|up to/.test(costClause)) return null;

  // "Discard a {W} and a {L} Energy attached to this Pokémon"; Lugia ex Elemental Blast lists
  // three: "Discard a {R} Energy, {W} Energy, and {L} Energy attached to …".
  const GROUP = String.raw`(?:(?:\d+|an?)\s+)?[a-z]+(?:\s+energy)?`;
  const list = new RegExp(
    String.raw`discard\s+(${GROUP}(?:,\s*(?:and\s+)?${GROUP})*,?\s+and\s+${GROUP})\s+(?:attached to|from)\s+this\s+pok[ée]mon`
  ).exec(sentence);
  if (list) {
    const parts = list[1].split(/,\s*(?:and\s+)?|\s+and\s+/).map((group) => {
      const m = /^(?:(\d+|an?)\s+)?([a-z]+)(?:\s+energy)?$/.exec(group.trim());
      return m && energyTypeName(m[2]) ? { count: m[1] ? discardCount(m[1]) : 1, energyType: energyTypeName(m[2]) } : null;
    });
    if (parts.length > 1 && parts.every(Boolean)) {
      return { all: false, count: parts.reduce((sum, part) => sum + part.count, 0), energyType: null, parts };
    }
  }

  // "Discard all Special Energy from this Pokémon" (Magearna ex Fleur Cannon)
  if (/discard all special energy (?:attached to|from) this pok[ée]mon/.test(sentence)) {
    return { all: false, count: Infinity, energyType: null, special: true };
  }

  // "Discard all {M} Energy from this Pokémon"
  const allTyped = sentence.match(
    /discard\s+all\s+([a-z]+)\s+energy\s+(?:attached to|from)\s+this\s+pok[ée]mon/
  );
  if (allTyped && energyTypeName(allTyped[1])) {
    return { all: false, count: Infinity, energyType: energyTypeName(allTyped[1]) };
  }

  // "Discard [N] [Type] Energy from this Pokémon"
  const typeMatch = sentence.match(
    /discard\s+(\d+|an?)\s+([a-z]+)\s+energy\s+(?:attached to|from)\s+this\s+pok[ée]mon/i
  );
  if (typeMatch) {
    return {
      all: false,
      count: discardCount(typeMatch[1].toLowerCase()),
      energyType: energyTypeName(typeMatch[2].toLowerCase()),
    };
  }

  // "Discard [N] Energy from this Pokémon"
  const generalMatch = sentence.match(
    /discard\s+(\d+|an?)\s+energy\s+(?:attached to|from)\s+this\s+pok[ée]mon/i
  );
  if (generalMatch) {
    return { all: false, count: discardCount(generalMatch[1].toLowerCase()), energyType: null };
  }

  // "discard an Energy card attached to this Pokémon"
  if (
    /discard\s+(?:an?|1)\s+energy\s+card\s+attached\s+to\s+this\s+pok[ée]mon/i.test(
      sentence
    )
  ) {
    return { all: false, count: 1, energyType: null };
  }

  return null;
}
