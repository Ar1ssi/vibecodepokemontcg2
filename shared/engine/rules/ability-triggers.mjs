/**
 * @file Pure planners for ability-triggered effects (design 034 slice 4).
 *
 * These read in-play Pokémon on both sides and return plain effect descriptors
 * the reduce hooks run at the exact trigger sites: Pokémon Checkup, end of turn,
 * opponent-evolves, on-damage (thorns) and between-turns. Every reader filters
 * to Pokémon roots, skips Ancient Traits (D72) and skips holders whose Abilities
 * are suppressed (`isAbilitySuppressed`, design 034 slice 3), so a suppressed
 * holder never contributes a trigger.
 *
 * Dependency note (D125): this module may import `ability-combat.mjs` and
 * `tool-combat.mjs`; nothing those import may reach back here.
 *
 * Entries are `{ card, view, playerId, zone }`: `card` is the in-play root (damage,
 * conditions and writes live there), `view` its evolved view (pokemon-in-play.mjs), which
 * carries the top card's printed Ability. Entries without `view` read `card`. `ctx` is the
 * `abilitySideContext` shape used by `ability-combat.mjs`
 * (`sideCards`/`opponentSideCards`/`sideActive`/`sideBench`/…); holder-position
 * conditions fail closed when the context cannot say where the holder sits.
 */

import { isPokemon, isBasicPokemon } from '../cards.mjs';
import {
  cardAbilityText,
  parseOnOpponentEvolve,
  parseThorns,
} from './ability-executors.mjs';
import { parseAbility, isAncientTraitAbility } from './abilities.mjs';
import { isAbilitySuppressed, abilityPlayLocks, selfNamedText } from './ability-combat.mjs';
import { isAbilityCard } from './ability-effects.mjs';
import { hasCondition, listConditions } from './special-conditions.mjs';
import { attackerTypes, TYPE_LETTER } from './tool-combat.mjs';
import { resolveAttachedEnergyType } from './energy-effects.mjs';
import { isBasicEnergy, isExCard, isRuleBoxPokemon } from './card-classify.mjs';
import { evolvedView, isRoot } from '../pokemon-in-play.mjs';

const lower = (v) => String(v ?? '').toLowerCase();

/** In-play Pokémon roots, each with its evolved view, from both players' zones. */
export function inPlayEntries(state) {
  const out = [];
  for (const playerId of Object.keys(state?.players || {})) {
    const zones = state.players[playerId]?.zones || {};
    for (const zone of ['active', 'bench']) {
      for (const card of zones[zone] || []) {
        if (card && isRoot(card) && isPokemon(card)) {
          out.push({ card, view: evolvedView(zones[zone], card), playerId, zone });
        }
      }
    }
  }
  return out;
}

// The card whose printed text an entry's Ability reads: the top of the stack.
const printedOf = (entry) => entry.view || entry.card;

const sameCard = (a, b) =>
  Boolean(a && b) && (a === b || (a.instanceId != null && a.instanceId === b.instanceId));

function holderCanTrigger(card, ctx) {
  if (!card || !isPokemon(card)) return false;
  if (isAncientTraitAbility(card)) return false;
  if (isAbilitySuppressed(card, ctx)) return false;
  return true;
}

/** True when `card` is in the Active Spot of whichever side the ctx places it. */
function holderIsActive(card, ctx) {
  const within = (cards) => (cards || []).some((c) => sameCard(c, card));
  const onSide = within(ctx.sideActive) || within(ctx.sideBench);
  return within(onSide ? ctx.sideActive : ctx.opponentActive);
}

const CONDITION_WORDS = [
  ['poisoned', 'Poisoned'],
  ['burned', 'Burned'],
  ['asleep', 'Asleep'],
  ['confused', 'Confused'],
];

/**
 * Normalize a Checkup-damage wording: base counters, "N more", the condition
 * and type/basic/Ability target filters, the scope (own/opponent/both) and the
 * holder-Active gate.
 */
const HOLDER_ACTIVE_CLAUSE =
  /(?:if|as long as) this pok[eé]mon is (?:in the active spot|your active pok[eé]mon)/;

function normalizeCheckup(text) {
  // "put 1 additional damage counter" (Heatran Burning Will) is the same extra counter as "more".
  const m = text.match(/put\s+(\d+)\s+(more\s+|additional\s+)?damage/);
  // "put 4 damage counters … instead of 2" (Pyroar) replaces the condition's own counters, which
  // Checkup already puts: the ability adds the difference.
  const instead = text.match(/instead of (\d+)/);
  const printed = m ? Number(m[1]) : 0;
  const count = instead ? Math.max(0, printed - Number(instead[1])) : printed;
  const more = Boolean(m && m[2]) || Boolean(instead);
  let condition = null;
  for (const [word, label] of CONDITION_WORDS) {
    if (new RegExp(`\\b${word}\\b`).test(text)) {
      condition = label;
      break;
    }
  }
  const basic = /\bbasic pok[eé]mon\b/.test(text);
  const typeMatch = text.match(/\{([a-z])\}\s*pok[eé]mon/);
  const type = typeMatch ? lower(TYPE_LETTER[typeMatch[1]]) : null;
  const holderActive = HOLDER_ACTIVE_CLAUSE.test(text);
  const targetActive = /your opponent's active pok[eé]mon/.test(text);
  const both = /\(both yours and your opponent's\)/.test(text);
  const opponent = /your opponent's/.test(text);
  const scope = both ? 'both' : opponent ? 'opponent' : 'own';
  const hasAbility = /has an ability|with an ability/.test(text);
  const exceptName =
    text.match(/except any ([^.,]+)/)?.[1]?.trim().toLowerCase() || null;
  return {
    count,
    more,
    insteadOf: instead ? Number(instead[1]) : null,
    condition,
    basic,
    type,
    holderActive,
    targetActive,
    scope,
    hasAbility,
    exceptName,
  };
}

function resolveCheckupTargets(effect, entries, holderPlayerId) {
  let pool = entries.filter((e) => e.card && isPokemon(e.card));
  if (effect.scope === 'opponent') {
    pool = pool.filter((e) => e.playerId !== holderPlayerId);
  } else if (effect.scope === 'own') {
    pool = pool.filter((e) => e.playerId === holderPlayerId);
  }
  if (effect.targetActive) pool = pool.filter((e) => e.zone === 'active');
  if (effect.bench) pool = pool.filter((e) => e.zone === 'bench');
  if (effect.condition) {
    pool = pool.filter((e) => hasCondition(e.card, effect.condition));
  }
  if (effect.basic) pool = pool.filter((e) => isBasicPokemon(printedOf(e)));
  if (effect.type) {
    pool = pool.filter((e) => attackerTypes(printedOf(e)).includes(effect.type));
  }
  if (effect.hasAbility) pool = pool.filter((e) => isAbilityCard(printedOf(e)));
  if (effect.exceptEx) pool = pool.filter((e) => !isExCard(printedOf(e)));
  if (effect.exceptName) {
    pool = pool.filter((e) => !lower(printedOf(e).name).includes(effect.exceptName));
  }
  return pool.map((e) => ({ card: e.card, playerId: e.playerId }));
}

/**
 * Pokémon Checkup damage abilities (Froslass Freezing Shroud, Magmortar Magma
 * Surge, Pecharunt Toxic Subjugation, Team Rocket's Tyranitar Sand Stream,
 * Trevenant Forest Miasma). Returns `{ holder, playerId, source, count, more,
 * targets }`; `more` means "add to the condition damage Checkup already deals".
 */
export function parseCheckupAbilities(entries = [], ctx = {}) {
  const out = [];
  for (const entry of entries) {
    const { card, playerId } = entry;
    const printed = printedOf(entry);
    if (!holderCanTrigger(printed, ctx)) continue;
    const text = cardAbilityText(printed);
    if (!text || !/checkup/.test(text) || !/damage counter/.test(text)) continue;
    if (!parseAbility(text).some((s) => s.type === 'checkupAbility')) continue;
    const effect = normalizeCheckup(text);
    if (!(effect.count > 0)) continue;
    // "as long as Pecharunt is your Active Pokémon": the printed name is the holder.
    effect.holderActive ||= HOLDER_ACTIVE_CLAUSE.test(selfNamedText(printed));
    if (effect.holderActive && !holderIsActive(card, ctx)) continue;
    const targets = resolveCheckupTargets(effect, entries, playerId);
    if (targets.length === 0) continue;
    out.push({
      holder: card,
      playerId,
      source: printed.name,
      ...effect,
      targets,
    });
  }
  return out;
}

/**
 * "Whenever your opponent plays a Pokémon from their hand to evolve 1 of their
 * Pokémon, put N damage counters on that Pokémon" (Team Rocket's Ampharos Darkest
 * Impulse). Non-stacking: one effect per source name.
 */
export function parseOnOpponentEvolveAbilities(entries = [], ctx = {}) {
  const out = [];
  const seen = new Set();
  for (const entry of entries) {
    const { card, playerId } = entry;
    const printed = printedOf(entry);
    if (!holderCanTrigger(printed, ctx)) continue;
    const text = cardAbilityText(printed);
    if (!text) continue;
    if (!parseAbility(text).some((s) => s.type === 'onOpponentEvolveAbility')) {
      continue;
    }
    const { count } = parseOnOpponentEvolve(printed);
    if (!(count > 0)) continue;
    const key = lower(printed.name);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ holder: card, playerId, count, source: printed.name });
  }
  return out;
}

/**
 * On-damage thorns (damage to the Attacking Pokémon). Returns the parsed thorns
 * when the holder's Ability is live, `{ count: 0, zone }` otherwise; an
 * Active-Spot-only wording is inert when the holder is not the Active.
 */
export function parseOnDamageAbilities(holder, ctx = {}) {
  if (!holderCanTrigger(holder, ctx)) return { count: 0, zone: 'any' };
  const thorns = parseThorns(holder);
  if (!thorns || !(thorns.count > 0)) return { count: 0, zone: 'any' };
  if (thorns.zone === 'active' && ctx.isActive !== true) {
    return { count: 0, zone: thorns.zone };
  }
  return thorns;
}

// "If this Pokémon is in the Active Spot and is damaged by an attack from your opponent's Pokémon
// (even if this Pokémon is Knocked Out), [flip a coin. If heads,] the Attacking Pokémon is now
// Poisoned [and …]." The whole clause must match: any other condition (a Pokémon-GX attacker,
// Energy attached) fails closed. Old printings say "the Defending Pokémon" for the attacker.
const STATUS_WORD = '(asleep|burned|confused|paralyzed|poisoned)';
const ON_DAMAGE_STATUS = new RegExp(
  "(?:^|\\.\\s)if this pokémon (?:is in the active spot|is your active pokémon) and is damaged by " +
    "(?:an attack from your opponent's pokémon|an opponent's attack) " +
    '\\(even if (?:this pokémon|it) is knocked out\\), (flip a coin\\. if heads, )?' +
    `(?:this |the )(?:attacking|defending) pokémon is now ${STATUS_WORD}(?: and ${STATUS_WORD})?\\.`
);
// Homebrew wordings (customhb): Volcarona Flame Body "If this Pokémon is damaged by an attack from
// your opponent's Pokémon, flip a coin. If heads, your opponent's Active Pokémon is now Burned.";
// Gloom Drowzy Drool "If this Pokémon takes damage from your opponent's Active Pokémon (even if
// this Pokémon is Knocked Out), your opponent flips a coin. If tails, your opponent's Active
// Pokémon is now Asleep." The opponent's Active is the Attacking Pokémon.
const ON_DAMAGE_STATUS_HOMEBREW = new RegExp(
  "(?:^|\\.\\s)if this pokémon (?:is damaged by an attack from your opponent's pokémon|takes damage from your opponent's active pokémon)" +
    '(?: \\(even if this pokémon is knocked out\\))?, (flip a coin\\. if heads|your opponent flips a coin\\. if tails), ' +
    `your opponent's active pokémon is now ${STATUS_WORD}(?: and ${STATUS_WORD})?\\.`
);
const capitalised = (word) => word[0].toUpperCase() + word.slice(1);

/**
 * On-damage Special Conditions for the Attacking Pokémon (Qwilfish, Numel, Venomoth, …):
 * `{ conditions, coin }`, or null when the holder's Ability is not live or its wording is not
 * this exact trigger. Every printing is Active-only, and the reduce hook runs for the Active.
 */
export function parseOnDamageStatus(holder, ctx = {}) {
  if (!holderCanTrigger(holder, ctx)) return null;
  const text = selfNamedText(holder).replace(/’/g, "'");
  const m = text.match(ON_DAMAGE_STATUS);
  if (m) {
    return {
      conditions: [m[2], m[3]].filter(Boolean).map(capitalised),
      coin: Boolean(m[1]),
      source: holder.name,
    };
  }
  const h = text.match(ON_DAMAGE_STATUS_HOMEBREW);
  if (!h) return null;
  const tails = /tails/.test(h[1]);
  return {
    conditions: [h[2], h[3]].filter(Boolean).map(capitalised),
    coin: true,
    // Drowzy Drool: the attacking player flips, and tails lands the condition.
    ...(tails ? { landsOn: 'tails', flipper: 'opponent' } : {}),
    source: holder.name,
  };
}

// customhb Aron Armored Draw (set.json record customhb-144, from cardback): "Whenever this Pokémon
// is in the Active Spot and is damaged by an opponent's attack (even if this Pokémon is Knocked
// Out), draw a card."
const ON_DAMAGE_DRAW =
  /(?:^|\.\s)whenever this pokémon is in the active spot and is damaged by an opponent's attack(?: \(even if this pokémon is knocked out\))?, draw (a|an|\d+) cards?\.(?:\s|$)/;

/** Cards the Active holder draws after an opponent's attack damaged it; 0 when not live or not this wording. */
export function parseOnDamageDraw(holder, ctx = {}) {
  if (!holderCanTrigger(holder, ctx)) return 0;
  const m = selfNamedText(holder).replace(/’/g, "'").match(ON_DAMAGE_DRAW);
  if (!m) return 0;
  return /^\d+$/.test(m[1]) ? Number(m[1]) : 1;
}

// Golisopod ex (customhb Emergency Exit): "During your opponent's turn, if this Pokémon is
// attacked, switch this Pokémon with 1 of your Benched Pokémon." The whole sentence must match.
const ON_ATTACKED_SWITCH =
  /(?:^|\.\s)during your opponent's turn, if this pokémon is attacked, switch this pokémon with 1 of your benched pokémon\./;

/** True when the holder's live Ability switches it out after it is attacked. */
export function parseOnAttackedSwitch(holder, ctx = {}) {
  if (!holderCanTrigger(holder, ctx)) return false;
  return ON_ATTACKED_SWITCH.test(selfNamedText(holder).replace(/’/g, "'"));
}

// Energy-attach triggers. Self: "when(ever) you attach a [Basic] [{W}] Energy card from your hand
// to this Pokémon [during your turn], <effect>." Team: "as long as this Pokémon is in the Active
// Spot / your Active Pokémon, whenever you attach an Energy card from your hand to 1 of your
// Pokémon, <effect> from that Pokémon." Effects: recover from all Special Conditions, heal N,
// remove N / all damage counters, draw N (self trigger). Any other wording, or a Poké-Power with printed stop
// conditions, fails closed.
const ATTACH_SELF = new RegExp(
  "(?:^|\\.\\s)when(?:ever)? you attach an? (basic )?(?:\\{([a-z])\\} )?(basic )?energy card from your hand " +
    "to this pokémon(?: during your turn)?, ([^.]+)\\.(?:\\s|$)"
);
const ATTACH_TEAM = new RegExp(
  "(?:^|\\.\\s)as long as this pokémon is (?:in the active spot|your active pokémon), whenever you attach " +
    "an energy card from your hand to 1 of your pokémon, ([^.]+) from that pokémon\\.(?:\\s|$)"
);
const SELF_REF = "(?:it|this pokémon)";

function attachEffect(clause, ref) {
  const recover = new RegExp(
    `^(?:${ref} recovers from all special conditions|remove all special conditions (?:from|affecting) ${ref})$`
  );
  if (recover.test(clause)) return { recover: true, heal: 0 };
  const heal = clause.match(new RegExp(`^heal (\\d+) damage from ${ref}$`));
  if (heal) return { recover: false, heal: Number(heal[1]) };
  // customhb Charmeleon Heat Up (set.json record customhb-074, from cardback): "draw a card".
  const draw = clause.match(/^draw (a|an|\d+) cards?$/);
  if (draw) return { recover: false, heal: 0, draw: /^\d+$/.test(draw[1]) ? Number(draw[1]) : 1 };
  const counters = clause.match(
    new RegExp(`^remove (all special conditions and )?(\\d+|a|an|all) damage counters? from ${ref}(?:, if it has any)?$`)
  );
  if (!counters) return null;
  const n = counters[2] === 'all' ? Infinity : /^an?$/.test(counters[2]) ? 1 : Number(counters[2]);
  return { recover: Boolean(counters[1]), heal: n * 10 };
}

/**
 * The effects an Energy attached from the hand to `host` triggers (`ctx` is the attaching
 * player's `abilitySideContext`): `[{ target, recover, heal, source }]`, `heal` in damage
 * (Infinity = all). Self triggers come from the host; team triggers from the Active.
 * The opponent's punisher (Gnawing Curse) is ability-combat.mjs abilityEnergyAttachCounters.
 */
export function parseOnEnergyAttachAbilities(host, energy, ctx = {}) {
  const out = [];
  if (!host || !energy) return out;
  const energyType = lower(resolveAttachedEnergyType(energy));
  const zoneCards = ctx.sideCards || [...(ctx.sideActive || []), ...(ctx.sideBench || [])];
  const holders = [host, ...(ctx.sideActive || []).filter((c) => c && isRoot(c) && !sameCard(c, host))];
  for (const root of holders) {
    const holder = evolvedView(zoneCards, root);
    if (!holderCanTrigger(holder, ctx)) continue;
    const text = selfNamedText(holder).replace(/’/g, "'");
    if (/this power (?:stops working|can't be used)/.test(text)) continue;
    const self = sameCard(holder, host) ? text.match(ATTACH_SELF) : null;
    if (self) {
      const typeOk = !self[2] || TYPE_LETTER[self[2]] === energyType;
      const basicOk = !(self[1] || self[3]) || isBasicEnergy(energy);
      const effect = typeOk && basicOk ? attachEffect(self[4], SELF_REF) : null;
      if (effect) out.push({ target: host, ...effect, source: holder.name });
    }
    const team = holderIsActive(holder, ctx) ? text.match(ATTACH_TEAM) : null;
    if (team) {
      const effect = attachEffect(`${team[1]} from that pokémon`, 'that pokémon');
      if (effect) out.push({ target: host, ...effect, source: holder.name });
    }
  }
  return out;
}

const ATTACH_BENCH_SEARCH =
  /(?:^|\.\s)when(?:ever)? you attach an? (basic )?(?:\{([a-z])\} )?(basic )?energy card from your hand to this pokémon(?: during your turn)?, you may search your deck for ([a-z0-9 .'é-]+?) and put (?:it|that pokémon) onto your bench\.(?:\s|$)/;

/**
 * Goomy Water Down: "Whenever you attach a {W} Energy card from your hand to this Pokémon, you may
 * search your deck for Goomy and put it onto your Bench." Returns `{ name, source }` (the printed
 * name of the card to fetch) when `energy` attached to `host` meets the printed Energy kind, else null.
 */
export function parseAttachBenchSearch(host, energy, ctx = {}) {
  if (!host || !energy || !holderCanTrigger(host, ctx)) return null;
  const text = cardAbilityText(host).replace(/’/g, "'");
  const m = text.match(ATTACH_BENCH_SEARCH);
  if (!m) return null;
  if (m[2] && TYPE_LETTER[m[2]] !== lower(resolveAttachedEnergyType(energy))) return null;
  if ((m[1] || m[3]) && !isBasicEnergy(energy)) return null;
  return { name: m[4].trim(), source: host.name };
}

// customhb Tapu Lele GX Psychic Charge: "Whenever you attach a {P} Energy to this Pokémon, put a damage
// counter on your opponent's Active Pokémon." Any attach counts (hand, Ability, Trainer, attack).
const ATTACH_SELF_COUNTERS =
  /(?:^|\.\s)whenever you attach an? (?:\{([a-z])\} )?(basic )?energy(?: card)? to this pokémon, put (a|an|\d+) damage counters? on your opponent's active pokémon\.?(?:\s|$)/;

/**
 * The damage counters an Energy attached to `host` puts on the opponent's Active Pokémon
 * (`{ counters, source }`), or null when the holder's wording or the Energy's kind does not match.
 */
export function parseAttachSelfCounters(host, energy, ctx = {}) {
  if (!host || !energy || !holderCanTrigger(host, ctx)) return null;
  const m = selfNamedText(host).replace(/[’‘]/g, "'").match(ATTACH_SELF_COUNTERS);
  if (!m) return null;
  if (m[1] && lower(TYPE_LETTER[m[1]]) !== lower(resolveAttachedEnergyType(energy))) return null;
  if (m[2] && !isBasicEnergy(energy)) return null;
  return { counters: /^an?$/.test(m[3]) ? 1 : Number(m[3]), source: host.name };
}

// customhb Alolan Graveler Rock and Roll (set.json record customhb-267, from cardback): "Whenever you attach an
// Energy card to this Pokémon, draw a card." Any attach counts (hand, Ability, Trainer, attack).
const ATTACH_SELF_DRAW =
  /(?:^|\.\s)whenever you attach an? (?:\{([a-z])\} )?(basic )?energy(?: card)? to this pokémon, draw (a|an|\d+) cards?\.?(?:\s|$)/;

/** The cards an Energy attached to `host` draws (`{ count, source }`), or null when the wording or the Energy's kind does not match. */
export function parseAttachSelfDraw(host, energy, ctx = {}) {
  if (!host || !energy || !holderCanTrigger(host, ctx)) return null;
  const m = selfNamedText(host).replace(/[’‘]/g, "'").match(ATTACH_SELF_DRAW);
  if (!m) return null;
  if (m[1] && lower(TYPE_LETTER[m[1]]) !== lower(resolveAttachedEnergyType(energy))) return null;
  if (m[2] && !isBasicEnergy(energy)) return null;
  return { count: /^\d+$/.test(m[3]) ? Number(m[3]) : 1, source: host.name };
}

// The printed α marker identifies the trait (D72); marker-less wording is a real Ability
// and is not this trait. `effect` is TCGdex's field name for `text`.
function firstNamedAbility(card) {
  const entries = Array.isArray(card?.abilities) ? card.abilities : [];
  for (const entry of entries) {
    if (!entry) continue;
    if (typeof entry === 'string') return { name: '', text: entry };
    const text = entry.text ?? entry.effect;
    if (typeof text === 'string') return { name: String(entry.name || ''), text };
  }
  const single = card?.ability;
  if (single) {
    if (typeof single === 'string') return { name: '', text: single };
    const text = single.text ?? single.effect;
    if (typeof text === 'string') return { name: String(single.name || ''), text };
  }
  const fallback = card?.abilityText ?? card?.text ?? card?.effect;
  return typeof fallback === 'string' && fallback ? { name: '', text: fallback } : null;
}

/**
 * Ancient Trait α Growth: "When you attach an Energy card from your hand to this Pokémon
 * (except with an attack, Ability, or Trainer card), you may attach 2 Energy cards."
 * Returns `{ count }` (the printed number) or null. Read the TOP card of the stack — an
 * evolved Primal Kyogre-EX prints the trait — and only the printed α marker counts.
 */
export function parseAlphaGrowthAttach(host) {
  const ability = firstNamedAbility(host);
  if (!ability) return null;
  const steps = parseAbility(`${ability.name} ${ability.text}`.trim());
  const step = steps.find((s) => s.type === 'attachAbility' && s.triggeredByAttach);
  if (!step || step.trait !== 'alpha' || !(step.upTo > 0)) return null;
  return { count: step.upTo };
}

/**
 * Mandatory end-of-turn effects (Great Tusk ex Quaking Demolition: "if this
 * Pokémon is in the Active Spot, you must discard the top 5 cards of your
 * deck"). Optional end-of-turn abilities are activated through useAbility, not
 * this hook. Returns `{ holder, playerId, kind: 'discardTop', n }`.
 */
/**
 * Holders of an optional "Once at the end of your turn (after your attack),
 * you may use this Ability" wording (design 075 slice 8): the turn-end
 * sequence offers each once per turn.
 */
export function listEndOfTurnAbilityHolders(entries = [], ctx = {}) {
  const out = [];
  for (const entry of entries || []) {
    const { card, playerId } = entry;
    const printed = printedOf(entry);
    if (!holderCanTrigger(printed, ctx)) continue;
    const text = cardAbilityText(printed);
    if (!text) continue;
    const t = String(text).toLowerCase();
    if (!/^once at the end of your turn/.test(t) && !/^at the end of your turn \(after your attack\), you may/.test(t)) continue;
    if (!/you may use this ability/.test(t)) continue;
    const abilityName = Array.isArray(printed.abilities) && printed.abilities[0]?.name
      ? printed.abilities[0].name
      : printed.name;
    out.push({ holder: card, playerId, label: `${printed.name} — ${abilityName}` });
  }
  return out;
}

export function parseEndOfTurnAbilities(entries = [], ctx = {}) {
  const out = [];
  for (const entry of entries) {
    const { card, playerId } = entry;
    const printed = printedOf(entry);
    if (!holderCanTrigger(printed, ctx)) continue;
    const text = cardAbilityText(printed);
    if (!text || !/end of your turn/.test(text)) continue;
    const discard = text.match(/discard the top (\d+) cards? of your deck/);
    if (!discard) continue;
    if (HOLDER_ACTIVE_CLAUSE.test(selfNamedText(printed)) && !holderIsActive(card, ctx)) continue;
    out.push({
      holder: card,
      playerId,
      kind: 'discardTop',
      n: Number(discard[1]) || 0,
      source: printed.name,
    });
  }
  return out;
}

// customhb Jirachi Wishing Star: "As long as this Pokémon is in play, heal 20 damage from your
// Active Pokémon at the end of your turn."
const END_OF_TURN_ACTIVE_HEAL =
  /(?:^|[.,] )(?:as long as this pok[eé]mon is (?:in play|in the active spot|your active pok[eé]mon), )?heal (\d+) damage from your active pok[eé]mon at the end of your turn/;

/**
 * Passive end-of-turn heals: `{ holder, playerId, amount, source }` per holder whose Ability
 * reads as above, gated like `parseEndOfTurnAbilities`. Resolves as the turn ends, before
 * Pokémon Checkup.
 */
export function parseEndOfTurnHealAbilities(entries = [], ctx = {}) {
  const out = [];
  for (const entry of entries) {
    const { card, playerId } = entry;
    const printed = printedOf(entry);
    if (!holderCanTrigger(printed, ctx)) continue;
    const text = selfNamedText(printed);
    const m = text.match(END_OF_TURN_ACTIVE_HEAL);
    if (!m) continue;
    if (HOLDER_ACTIVE_CLAUSE.test(text) && !holderIsActive(card, ctx)) continue;
    out.push({ holder: card, playerId, amount: Number(m[1]) || 0, source: printed.name });
  }
  return out;
}

/**
 * "In between turns" ability effects (I163): the pre-Checkup wording family.
 * Returns typed descriptors the Checkup hook runs:
 *   { kind: 'damage', count, more, insteadOf, scope, targetActive, bench, condition, basic, type, exceptEx }
 *   { kind: 'heal', amount, scope: 'holder'|'own'|'opponent'|'both', bench?, exceptEx? }
 *   { kind: 'sleepFlips', flips }
 * A holder clause ("as long as X is your Active Pokémon", "if this Pokémon remains
 * Asleep") gates the effect; any wording the parser cannot resolve is dropped.
 */
export function parseBetweenTurnsAbilities(entries = [], ctx = {}) {
  const out = [];
  for (const entry of entries) {
    const { card, playerId } = entry;
    const printed = printedOf(entry);
    if (!holderCanTrigger(printed, ctx)) continue;
    const text = cardAbilityText(printed);
    if (!text) continue;
    const isBetweenTurns = /between turns/.test(text);
    const isCheckup = /during (?:each )?pok[eé]mon checkup/.test(text);
    if (!isBetweenTurns && !isCheckup) continue;
    const named = selfNamedText(printed);
    const holderActive = HOLDER_ACTIVE_CLAUSE.test(named);
    if (holderActive && !holderIsActive(card, ctx)) continue;

    // "If this Pokémon is Asleep, flip 2 coins instead of 1 between turns."
    const flips = text.match(/flip (\d+) coins? instead of (\d+)/);
    if (flips && /asleep/.test(text)) {
      out.push({
        holder: card,
        playerId,
        source: printed.name,
        kind: 'sleepFlips',
        flips: Number(flips[1]) || 2,
      });
      continue;
    }
    // "heal N damage from …" / "remove N damage counter(s) from …" — between turns or during Checkup.
    const heal =
      text.match(/heal (\d+) damage from ([^.]*)/) ||
      text.match(/remove (\d+) damage counters? from ([^.]*)/);
    if (heal) {
      const amount = /^heal/.test(heal[0]) ? Number(heal[1]) : (Number(heal[1]) || 0) * 10;
      const target = betweenTurnsHealTarget(heal[2], printed);
      if (amount > 0 && target) {
        out.push({ holder: card, playerId, source: printed.name, kind: 'heal', amount, ...target });
      }
      continue;
    }

    // Modern Checkup damage belongs to parseCheckupAbilities; this reader owns the
    // pre-Checkup "between turns" wording only.
    if (!isBetweenTurns) continue;

    // "Put N [more] damage counters …" — spreads and condition-damage modifiers.
    const put = text.match(
      /put\s+(\d+)\s+(more\s+)?damage counters?\s*(?:instead of \d+\s+)?(?:on|to)\s+([^.]*)/
    );
    if (!put) continue;
    // "as long as X remains Asleep" is the HOLDER's condition, not a target filter.
    const holderCondition = /remains asleep/.test(named) ? 'Asleep' : null;
    if (holderCondition && !hasCondition(card, holderCondition)) continue;
    const target = betweenTurnsDamageTarget(put[3]);
    if (!target) continue;
    const instead = text.match(/instead of (\d+)/);
    const printedCount = Number(put[1]) || 0;
    out.push({
      holder: card,
      playerId,
      source: printed.name,
      kind: 'damage',
      // "put 6 damage counters instead of 2" replaces the condition's own 2, so the
      // ability contributes the difference (normalizeCheckup's rule).
      count: instead ? Math.max(0, printedCount - Number(instead[1])) : printedCount,
      more: Boolean(put[2]) || Boolean(instead),
      insteadOf: instead ? Number(instead[1]) : null,
      ...target,
    });
  }
  return out;
}

// Target phrase of a between-turns damage clause. Null when the scope cannot be read.
function betweenTurnsDamageTarget(clause) {
  const t = lower(clause);
  const scope = /both yours and your opponent's|each player's/.test(t)
    ? 'both'
    : /your opponent's/.test(t)
      ? 'opponent'
      : /your (?:benched )?pok[eé]mon/.test(t)
        ? 'own'
        : null;
  if (!scope) return null;
  const condition =
    CONDITION_WORDS.find(([word]) => new RegExp(`\\b${word}\\b`).test(t))?.[1] || null;
  const typeMatch = t.match(/\{([a-z])\}/);
  return {
    scope,
    targetActive: /active pok[eé]mon|defending pok[eé]mon/.test(t),
    bench: /benched/.test(t),
    condition,
    basic: /\bbasic pok[eé]mon\b/.test(t),
    type: typeMatch ? lower(TYPE_LETTER[typeMatch[1]]) : null,
    exceptEx: /excluding pok[eé]mon-ex/.test(t),
  };
}

// Target phrase of a between-turns heal clause. Null when the scope cannot be read.
function betweenTurnsHealTarget(clause, holder) {
  const t = lower(clause);
  const holderName = lower(holder?.name);
  if (/this pok[eé]mon|itself/.test(t) || (holderName && t.includes(holderName))) {
    return { scope: 'holder' };
  }
  // "from each {G} Pokémon in play" (Grassy Surge): every Pokémon of that type, both sides.
  const typed = t.match(/^each \{([a-z])\} pok[eé]mon in play$/);
  if (typed) {
    return { scope: 'both', type: lower(TYPE_LETTER[typed[1]]), bench: false, exceptEx: false };
  }
  const scope = /both yours and your opponent's/.test(t)
    ? 'both'
    : /your opponent's/.test(t)
      ? 'opponent'
      : /your (?:benched )?pok[eé]mon/.test(t)
        ? 'own'
        : null;
  if (!scope) return null;
  return { scope, bench: /benched/.test(t), exceptEx: /excluding pok[eé]mon-ex/.test(t) };
}

/**
 * Resolve a between-turns descriptor to `{ card, playerId }[]`. Damage effects
 * filter by the condition/basic/type/position the clause printed; heals by the
 * holder's side and position. Exported for the Checkup hook (I163).
 */
export function resolveBetweenTurnsTargets(effect, entries, holderPlayerId) {
  if (effect.kind === 'heal' && effect.scope === 'holder') {
    return [{ card: effect.holder, playerId: holderPlayerId }];
  }
  return resolveCheckupTargets(effect, entries, holderPlayerId);
}

/**
 * On-Knockout energy moves (Miraidon Photon Cord, Raichu Electrical Grounding,
 * Veluza Fillet Memento). Reader only: moving Energy needs a target choice and
 * belongs to the executor batches (slice 5/6); the parsed step is returned so
 * the KO path can announce it without guessing.
 */
export function parseOnKoAbilities(entries = [], ctx = {}) {
  const out = [];
  for (const entry of entries) {
    const { card, playerId } = entry;
    const printed = printedOf(entry);
    if (!holderCanTrigger(printed, ctx)) continue;
    const text = cardAbilityText(printed);
    if (!text) continue;
    const step = parseAbility(text).find((s) => s.type === 'energyOnKoAbility');
    if (!step) continue;
    const move = text.match(
      /move\s+(?:up to\s+(\d+)\s+)?(?:(?:a|an|\d+)\s+)?(?:basic\s+)?(?:\{([a-z])\}\s*)?energy/
    );
    out.push({
      holder: card,
      playerId,
      source: printed.name,
      basic: Boolean(step.basic),
      upTo: step.upTo ? Number(step.upTo) : move?.[1] ? Number(move[1]) : null,
      // Printed Energy symbol ({L} → 'lightning'), or null for "any Energy".
      energyType: move?.[2] ? TYPE_LETTER[move[2]] || null : null,
      // 'bench' = "move … to 1 of your Benched Pokémon"; 'holder' = "to this Pokémon".
      targetKind: /benched/.test(text) ? 'bench' : 'holder',
      // True when the holder is itself the Pokémon that must be Knocked Out.
      selfSource: /this pok[eé]mon is in the active spot and is knocked out/.test(
        text
      ),
      activeOnly: /in the active spot/.test(text),
    });
  }
  return out;
}

const BY_OPPONENT_ATTACK =
  "knocked out by damage from (?:an attack from your opponent[’']s pok[eé]mon|an opponent[’']s attack)";

// Fainting Spell family: Gengar ex (30th Celebration 154), Chandelure (Phantom Forces 43), Weezing
// Let's Have a Blast (151 110), Galarian Cursola Perish Body (Shining Fates SV050), Froslass Drag
// Along (Generations RC8), and Stormfront Gengar (dp7-18) as errata'd by ruling 725 ("if Gengar
// would be Knocked Out by damage from an attack, you may flip a coin"). Flipping never costs the
// holder anything, so the "you may" is always taken. Group 1 marks the Active-only wordings.
const FAINTING_SPELL =
  /(?:if|when) [^,.]+? (?:(is in the active spot|is your active pok[eé]mon) and )?(?:is|would be) knocked out by damage from (?:an attack from your opponent[’']s pok[eé]mon|an opponent[’']s attack|an attack), (?:you may )?flip a coin\. if heads, the attacking pok[eé]mon is knocked out/;

/**
 * The Knocked Out Pokémon's own on-KO Ability (design 075 slice 21, rulings 1990, 2308).
 * Both clauses need a Knock Out by damage from the opponent's attack:
 *   toHand — Reuniclus Persistent Cells, Aegislash Durable Blade: "put it into your hand
 *            instead of the discard pile" (attached cards are still discarded).
 *   search — Radiant Jirachi Entrusted Wishes, Gengar Last Gift, Spiritomb Cursed Message:
 *            "search your deck for up to N cards / a card and put them into your hand";
 *            `activeOnly` for "if this Pokémon is in the Active Spot and is Knocked Out".
 * `view` is the victim's evolved view; null when it prints neither or is suppressed.
 */
export function parseVictimKoAbility(view, ctx = {}) {
  if (!holderCanTrigger(view, ctx)) return null;
  const text = cardAbilityText(view);
  if (!text) return null;
  const toHand = new RegExp(`${BY_OPPONENT_ATTACK}, put it into your hand instead of the discard pile`).test(text);
  const searchMatch = text.match(
    new RegExp(
      `(?:if|when) this pok[eé]mon (is in the active spot and )?is ${BY_OPPONENT_ATTACK}, search your deck for (?:up to (\\d+) cards|a card) and put (?:them|it) into your hand`
    )
  );
  const search = searchMatch ? { upTo: Number(searchMatch[2]) || 1, activeOnly: Boolean(searchMatch[1]) } : null;
  const spellMatch = text.match(FAINTING_SPELL);
  const flipKoAttacker = spellMatch ? { activeOnly: Boolean(spellMatch[1]) } : null;
  if (!toHand && !search && !flipKoAttacker) return null;
  return { toHand, search, flipKoAttacker, source: view.name };
}

/**
 * Bench→Active promotion triggers (Cobalion ex Metal Road, Iron Valiant ex
 * Tachyon Bits, …). Reader for the on-promotion window; the effect itself runs
 * through the ability templates once the window is legal (slice 4 enforces the
 * window, `abilityActivationBlockReason`).
 */
export function parseOnPromotionAbilities(entries = [], ctx = {}) {
  const out = [];
  for (const entry of entries) {
    const { card, playerId } = entry;
    const printed = printedOf(entry);
    if (!holderCanTrigger(printed, ctx)) continue;
    const text = cardAbilityText(printed);
    if (!text) continue;
    const step = parseAbility(text).find((s) => s.type === 'onPromotionAbility');
    if (!step) continue;
    out.push({
      holder: card,
      playerId,
      source: printed.name,
      effect: step.effect,
      count: step.count ?? null,
    });
  }
  return out;
}

/**
 * Ability play locks (thin re-export of `abilityPlayLocks` under the slice-4
 * naming contract, so trigger consumers have one import for play locks).
 */
export function parsePlayLocks(card, ctx = {}) {
  return abilityPlayLocks(card, ctx);
}

// Whimsicott Prankster: "Neither Active Pokémon can recover from sleep during Pokémon Checkup,
// except Whimsicott." Each live holder is a lock on both Active Pokémon, from the Bench too.
const PRANKSTER_CLAUSE =
  /neither active pok[eé]mon can recover from sleep during pok[eé]mon checkup, except ([^.]+)/;

/** `{ holder, playerId, source, except }` per live Prankster holder (`except`: the exempt name). */
export function parseSleepRecoveryLocks(entries = [], ctx = {}) {
  const out = [];
  for (const entry of entries) {
    const printed = printedOf(entry);
    if (!holderCanTrigger(printed, ctx)) continue;
    const text = cardAbilityText(printed);
    const m = text && text.match(PRANKSTER_CLAUSE);
    if (!m) continue;
    out.push({ holder: entry.card, playerId: entry.playerId, source: printed.name, except: m[1].trim() });
  }
  return out;
}

/** True when a Prankster lock keeps `pokemon` (a root in play) from recovering from Sleep at Checkup. */
export function sleepRecoveryBlocked(pokemon, locks = []) {
  // The holder is the exception even as an Evolution: its root card is named for the Basic below.
  return locks.some((lock) => pokemon !== lock.holder && lower(pokemon?.name) !== lower(lock.except));
}

// Landorus Abundance: "As long as this Pokémon is in play, you may draw a card at the start of your
// opponent's turn." Returns `{ holder, playerId, source, count }` per live holder.
const OPPONENT_TURN_START_DRAW = /you may draw a card at the start of your opponent's turn/;

export function parseOpponentTurnStartDraws(entries = [], ctx = {}) {
  const out = [];
  for (const entry of entries) {
    const printed = printedOf(entry);
    if (!holderCanTrigger(printed, ctx)) continue;
    const text = cardAbilityText(printed);
    if (!text || !OPPONENT_TURN_START_DRAW.test(text)) continue;
    out.push({ holder: entry.card, playerId: entry.playerId, source: printed.name });
  }
  return out;
}

// customhb Electivire ex Generator: "As long as this Pokémon is in play, draw a second card at the
// start of your turn." One extra card per live holder on the side whose turn is starting.
const OWN_TURN_START_DRAW =
  /as long as this pok[eé]mon is in play, draw an? (?:second|additional|extra) card at the start of your turn/;

/** `{ holder, playerId, source }` per live holder of `playerId` that draws a second card as their turn starts. */
export function parseOwnTurnStartDraws(entries = [], ctx = {}, playerId) {
  const out = [];
  for (const entry of entries) {
    if (entry.playerId !== playerId) continue;
    const printed = printedOf(entry);
    if (!holderCanTrigger(printed, ctx)) continue;
    const text = cardAbilityText(printed).replace(/’/g, "'");
    if (!text || !OWN_TURN_START_DRAW.test(text)) continue;
    out.push({ holder: entry.card, playerId: entry.playerId, source: printed.name });
  }
  return out;
}

// customhb Haunter Haunt (set.json record customhb-069, from cardback): "If your opponent's Active
// Pokémon is affected by a Special Condition, draw a card at the start of your turn."
const CONDITION_TURN_START_DRAW =
  /(?:^|\.\s)if your opponent's active pok[eé]mon is affected by a special condition, draw (a|an|\d+) cards? at the start of your turn\.?(?:\s|$)/;

/**
 * `{ holder, playerId, source, count }` per live holder of `playerId` whose Ability draws as the
 * turn starts because the other side's Active Pokémon has a Special Condition. `entries` holds
 * both sides.
 */
export function parseConditionTurnStartDraws(entries = [], ctx = {}, playerId) {
  const opponentActive = entries.find((entry) => entry.playerId !== playerId && entry.zone === 'active');
  if (!opponentActive || listConditions(opponentActive.card).length === 0) return [];
  const out = [];
  for (const entry of entries) {
    if (entry.playerId !== playerId) continue;
    const printed = printedOf(entry);
    if (!holderCanTrigger(printed, ctx)) continue;
    const m = CONDITION_TURN_START_DRAW.exec(cardAbilityText(printed).replace(/’/g, "'"));
    if (!m) continue;
    out.push({ holder: entry.card, playerId, source: printed.name, count: /^\d+$/.test(m[1]) ? Number(m[1]) : 1 });
  }
  return out;
}

// customhb Litwick Waxy (set.json record customhb-1276, from cardback): "As long as this Pokémon is
// in the Active Spot, if your opponent's Active Pokémon has a Rule Box, they no longer draw a card
// at the start of their turn."
const TURN_DRAW_SKIP_CLAUSE =
  /as long as this pok[eé]mon is in the active spot, if your opponent's active pok[eé]mon has a rule box, they no longer draw a card at the start of their turn/;

/**
 * True when a live holder in its side's Active Spot stops `playerId` taking the turn's own draw:
 * the holder is on the other side and `playerId`'s Active Pokémon has a Rule Box.
 */
export function turnStartDrawSkipped(entries = [], ctx = {}, playerId) {
  const active = entries.find((entry) => entry.playerId === playerId && entry.zone === 'active');
  if (!active || !isRuleBoxPokemon(printedOf(active))) return false;
  return entries.some((entry) => {
    if (entry.playerId === playerId || entry.zone !== 'active') return false;
    const printed = printedOf(entry);
    if (!holderCanTrigger(printed, ctx)) return false;
    const text = cardAbilityText(printed).replace(/’/g, "'");
    return Boolean(text) && TURN_DRAW_SKIP_CLAUSE.test(text);
  });
}

// customhb Scizor GX Flight: "As long as this Pokémon is in play, every time you play a Supporter
// card, draw a card." Read when `playerId` plays a Supporter: one draw per live holder on that side.
const SUPPORTER_PLAY_DRAW =
  /(?:^|\.\s)as long as this pok[eé]mon is in play, (?:every time|whenever) you play an? supporter(?: card)?(?: from your hand)?, draw (a|an|\d+) cards?(?:\.|$)/;

/** `{ holder, playerId, source, count }` per live holder of `playerId` that draws on a Supporter play. */
export function parseSupporterPlayDraws(entries = [], ctx = {}, playerId) {
  const out = [];
  for (const entry of entries) {
    if (entry.playerId !== playerId) continue;
    const printed = printedOf(entry);
    if (!holderCanTrigger(printed, ctx)) continue;
    const match = SUPPORTER_PLAY_DRAW.exec(cardAbilityText(printed).replace(/’/g, "'"));
    if (!match) continue;
    const count = /^\d+$/.test(match[1]) ? Number(match[1]) : 1;
    out.push({ holder: entry.card, playerId, source: printed.name, count });
  }
  return out;
}

// Volcarona Flame Body: "If this Pokémon was attacked last turn, flip a coin. If heads, your
// opponents Active Pokémon is now Burned." Read at the holder's own Pokémon Checkup: the attack
// that damaged it was on the opponent's turn, the turn before (`attackDamageTaken`, set by damage).
const FLAME_BODY_CLAUSE =
  /if this pok[eé]mon was attacked last turn, flip a coin\. if heads, your opponent(?:'s|s)? active pok[eé]mon is now burned/;

/** `{ holder, playerId, source }` for each live holder that was damaged by an attack last turn. */
export function parseAttackedLastTurnBurns(entries = [], ctx = {}) {
  const out = [];
  for (const entry of entries) {
    const printed = printedOf(entry);
    if (!holderCanTrigger(printed, ctx)) continue;
    const text = cardAbilityText(printed);
    if (!text || !FLAME_BODY_CLAUSE.test(text)) continue;
    const hit = entry.card.attackDamageTaken;
    if (!hit || Number(hit.turn) !== Number(ctx.turnNumber) - 1) continue;
    out.push({ holder: entry.card, playerId: entry.playerId, source: printed.name });
  }
  return out;
}

// customhb Wishiwashi Scatter (set.json record customhb-1367): "At the end of your opponent's turn, if this
// Pokémon has any damage counters on it, flip a coin. If tails, shuffle this Pokémon and all cards attached
// to it into your deck." Read for the holders of the side whose opponent's turn just ended.
const SCATTER_CLAUSE =
  /(?:^|\. )at the end of your opponent's turn, if this pok[eé]mon has any damage counters on it, flip a coin\. if tails, shuffle this pok[eé]mon and all cards attached to it into your deck/;

/** `{ holder, playerId, source }` for each live holder with damage counters on it. */
export function parseEndOfOpponentTurnShuffles(entries = [], ctx = {}) {
  const out = [];
  for (const entry of entries) {
    const printed = printedOf(entry);
    if (!holderCanTrigger(printed, ctx)) continue;
    const text = cardAbilityText(printed).replace(/[’‘]/g, "'");
    if (!text || !SCATTER_CLAUSE.test(text) || !(entry.card.damage > 0)) continue;
    out.push({ holder: entry.card, playerId: entry.playerId, source: printed.name });
  }
  return out;
}

// customhb Tatsugiri Commander (set.json record customhb-1370): "When this Pokémon is Knocked Out, move all
// cards attached to this Pokémon to one of your Benched {W} Pokémon." Energy and Tools only: the Pokémon
// stack itself goes to the discard pile as for any Knock Out.
const KO_MOVE_ATTACHED_CLAUSE =
  /when this pok[eé]mon is knocked out, move all cards attached to this pok[eé]mon to (?:1|one) of your benched(?: \{([a-z])\})? pok[eé]mon/;

/** `{ energyType, source }` (energyType the Benched Pokémon's printed type, or null) when `view` prints it. */
export function parseKoMoveAttached(view, ctx = {}) {
  if (!holderCanTrigger(view, ctx)) return null;
  const m = KO_MOVE_ATTACHED_CLAUSE.exec(cardAbilityText(view));
  return m ? { energyType: m[1] ? String(TYPE_LETTER[m[1]] || '').toLowerCase() || null : null, source: view.name } : null;
}

// Hisuian Samurott ex / V Ancient Hazard ("If" / "Whenever"): "If your opponent's Active Pokémon is switched, put 3 damage
// counters on the new Active Pokémon." Holders on the side opposite the switched Active trigger it.
const ANCIENT_HAZARD_CLAUSE =
  /(?:if|whenever) your opponent's active pok[eé]mon is switched, put (\d+) damage counters on the new active pok[eé]mon/;

/** `{ holder, playerId, source, count }` for each live holder that is not on `switchedPlayerId`'s side. */
export function parseOpponentSwitchDamage(entries = [], ctx = {}, switchedPlayerId) {
  const out = [];
  for (const entry of entries) {
    if (entry.playerId === switchedPlayerId) continue;
    const printed = printedOf(entry);
    if (!holderCanTrigger(printed, ctx)) continue;
    const text = cardAbilityText(printed);
    const m = text && text.match(ANCIENT_HAZARD_CLAUSE);
    const count = m ? Number(m[1]) || 0 : 0;
    if (!(count > 0)) continue;
    // customhb Hisuian Samurott V: "As long as this Pokémon is in the Active Spot, whenever …".
    if (/as long as this pok[eé]mon is in the active spot/.test(text) && entry.zone !== 'active') continue;
    out.push({ holder: entry.card, playerId: entry.playerId, source: printed.name, count });
  }
  return out;
}

// Gardevoir SIT 069 Magic Barrier: "At the start of your opponent's turn (before they attack), flip
// a coin. If heads, your Active Pokémon is protected from the effects of attacks used by your
// opponent's Active Pokémon." Read at the holder's own Checkup, the step right before that turn.
const MAGIC_BARRIER_CLAUSE =
  /at the start of your opponent(?:'s|s)? turn(?: \(before they attack\))?, flip a coin\. if heads, your active pok[eé]mon is protected from the effects of attacks used by your opponent(?:'s|s)? active pok[eé]mon/;

/** `{ holder, playerId, source }` for each live holder whose Ability prints the Magic Barrier coin. */
export function parseOpponentTurnStartBarriers(entries = [], ctx = {}) {
  const out = [];
  for (const entry of entries) {
    const printed = printedOf(entry);
    if (!holderCanTrigger(printed, ctx)) continue;
    const text = cardAbilityText(printed);
    if (!text || !MAGIC_BARRIER_CLAUSE.test(text)) continue;
    out.push({ holder: entry.card, playerId: entry.playerId, source: printed.name });
  }
  return out;
}
