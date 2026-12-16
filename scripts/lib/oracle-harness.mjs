// Behavioural oracle for attacks and abilities (promoted from the S265 scratch audit, I113).
// Runs each printed attack / ability through the authoritative engine in a fixed rich board over
// several seeds (auto-resolving choices), diffs the state, and records what changed plus the
// damage the attack dealt. The gate (oracle-gate.mjs) decides whether that counts as executed.
import { splitCard } from './split-card-text.mjs';
import { parseAbility } from '../../shared/engine/rules/abilities.mjs';
import { isDiscardActivatedAbility, isHandActivatedAbility } from '../../shared/engine/rules/ability-executors.mjs';
import { classifyAbility } from '../../shared/engine/rules/ability-effects.mjs';
import { classifyAttackEffect } from '../../shared/engine/rules/attack-effects.mjs';
import {
  createGameState,
  createPlayerZones,
} from '../../shared/engine/state.mjs';
import { createCard } from '../../shared/engine/cards.mjs';
import { createRng } from '../../shared/engine/rng.mjs';
import { normalizeAttackText } from '../../shared/engine/rules/attack-text.mjs';
import { applyCommand } from '../../shared/engine/reduce.mjs';

export const DEFAULT_SEEDS = [1, 2, 3, 4, 5, 6, 7, 8];
const MAX_CHOICES = 12;
const ALL_TYPES = [
  'Grass',
  'Fire',
  'Water',
  'Lightning',
  'Psychic',
  'Fighting',
  'Darkness',
  'Metal',
  'Dragon',
  'Fairy',
  'Colorless',
];
const ZONES = [
  'deck',
  'hand',
  'discard',
  'prizes',
  'active',
  'bench',
  'lostZone',
];

// Instance ids restart at 1 for every board so runs are reproducible card for card.
let nextId = 1;
const mk = (props) => createCard({ instanceId: nextId++, ...props });
const energy = (t, attachedTo = null) =>
  mk({
    name: `Basic ${t} Energy`,
    supertype: 'Energy',
    subtypes: ['Basic'],
    energyType: t,
    type: 'Energy',
    attachedTo,
  });
const specialEnergy = (attachedTo = null) =>
  mk({ name: 'Probe Special Energy', supertype: 'Energy', subtypes: ['Special'], type: 'Energy', attachedTo });

// Arceus Power Blast (customhb-1167): "Put a Special Energy attached to this card into the Lost Zone"
// finds nothing on a holder that carries only Basic Energy, so it reads as a dropped clause.
const SPECIAL_ENERGY_ON_SELF = /special energy(?: cards?)? attached to this (?:pokémon|pokemon|card)/i;
const holderNeedsSpecialEnergy = (card) =>
  [...(card?.attacks || []), ...(card?.abilities || [])].some((entry) =>
    SPECIAL_ENERGY_ON_SELF.test(`${entry?.text || ''} ${entry?.effect || ''}`)
  );
const trainer = (name, subtype) =>
  mk({ name, supertype: 'Trainer', subtypes: [subtype], type: subtype });
const tool = (name, attachedTo = null) =>
  mk({
    name,
    supertype: 'Trainer',
    subtypes: ['Pokémon Tool'],
    type: 'Pokémon Tool',
    attachedTo,
  });

/** A Basic Pokémon of every type, so type-gated effects find a match. */
export const mon = (name, extra = {}) =>
  mk({
    name,
    supertype: 'Pokémon',
    stage: 'Basic',
    subtypes: ['Basic'],
    types: ALL_TYPES,
    hp: 120,
    ...extra,
  });

function deckFor(pfx) {
  const out = [];
  const types = [
    'Fire',
    'Water',
    'Grass',
    'Lightning',
    'Psychic',
    'Fighting',
    'Darkness',
    'Metal',
  ];
  for (const t of types) out.push(energy(t));
  for (let i = 0; i < 4; i++)
    out.push(mon(`${pfx}Basic${i}`, { types: [types[i]] }));
  out.push(
    mon(`${pfx}Evo`, {
      stage: 'Stage 1',
      subtypes: ['Stage 1'],
      evolvesFrom: `${pfx}Basic0`,
    })
  );
  // "Search your deck for a Pokémon-ex" (Absol Legend Maker) needs a real ex: the bare
  // 'Pokémon-EX' filter used to match every Pokémon.
  out.push(mon(`${pfx}Star ex`));
  out.push(
    trainer('Potion', 'Item'),
    trainer('Great Ball', 'Item'),
    trainer('Professor', 'Supporter'),
    // Stadium searches need a real Stadium: until S333 the 'Stadium' filter matched every card.
    trainer('Stadium Card', 'Stadium'),
    tool('Tool Card')
  );
  out.push(energy('Fire'), energy('Water'), energy('Lightning'));
  // "Search your deck for a Special Energy card" (Primal Turbo): a Basic Energy never answers it.
  // Last in the deck so the cards drawn from the top do not move.
  out.push(
    mk({ name: 'Probe Special Energy', supertype: 'Energy', subtypes: ['Special'], type: 'Energy' }),
    mk({ name: 'Probe Special Energy', supertype: 'Energy', subtypes: ['Special'], type: 'Energy' })
  );
  return out;
}

const NAMED_ITEM_SEARCH = /\bitem(?: cards?)? (?:that has|that have|with)\s*(?:the word )?["“”]([^"“”]+)["“”] in (?:its|their) names?/i;

/** The quoted name word of an Item search in the holder's Ability text, or null. */
function namedItemWord(card) {
  const text = (card?.abilities || []).map((a) => a?.text || '').join(' ');
  return NAMED_ITEM_SEARCH.exec(text)?.[1]?.trim() || null;
}

const HAND_TOOL_CLAUSE = /pok[ée]mon tool cards? from your hand/i;

const STADIUM_IN_PLAY_CLAUSE = /if you have a stadium in play/i;

/** Whether the holder's Ability text is gated on a Stadium being in play (Heatran VMAX Magma Gain). */
function needsStadiumInPlay(card) {
  return (card?.abilities || []).some((entry) => STADIUM_IN_PLAY_CLAUSE.test(entry?.text || ''));
}

/** Whether the holder's attack or Ability text names a Pokémon Tool in the hand. */
function needsHandTool(card) {
  const texts = [...(card?.abilities || []), ...(card?.attacks || [])].map((entry) => entry?.text || '');
  return texts.some((text) => HAND_TOOL_CLAUSE.test(text));
}

/**
 * Stages the matching Evolution for one printed search-evolve clause. Row-level: only the
 * replayed attack / Ability's own text stages a card, so no other row's board changes.
 * @param {object} state The built state (stages into p1's deck/bench)
 * @param {string} text The clause's printed text
 * @param {string} holderName The card under test's printed name
 * @param {string[]} [holderTypes] The card under test's printed types
 */
export function stageSearchEvolveText(state, text, holderName, holderTypes = []) {
  const norm = normalizeAttackText(text || '', holderName || '');
  if (!/evolves from (?:this|that|1 of your)/.test(norm) && !/for each of your benched/.test(norm)) return;
  const deck = state.players.p1.zones.deck;
  const typed = /\{([a-z])\} pok/.exec(norm)?.[1];
  const letterTypes = { g: 'Grass', r: 'Fire', w: 'Water', l: 'Lightning', p: 'Psychic', f: 'Fighting', d: 'Darkness', m: 'Metal', n: 'Dragon', y: 'Fairy' };
  if (/for each of your benched/.test(norm)) {
    const target = state.players.p1.zones.bench.find((c) => !c.attachedTo);
    if (target) {
      deck.push(mon(`${target.name} Evolved`, { stage: 'Stage 1', subtypes: ['Stage 1'], evolvesFrom: target.name, hp: 240 }));
    }
    return;
  }
  if (typed && !(holderTypes || []).some((t) => String(t).toLowerCase() === letterTypes[typed])) {
    const basic = mon('Staged Basic', { types: [letterTypes[typed] || 'Colorless'] });
    state.players.p1.zones.bench.push(basic);
    deck.push(mon('Staged Evolved', { stage: 'Stage 1', subtypes: ['Stage 1'], evolvesFrom: 'Staged Basic', hp: 240 }));
    return;
  }
  deck.push(mon(`${holderName} Evolved`, { stage: 'Stage 1', subtypes: ['Stage 1'], evolvesFrom: holderName, hp: 240 }));
}
/**
 * Turn 5, p1 to act. Each side: damaged Active with 8 Energy + a Tool, 3 damaged Benched Pokémon
 * with 1 Energy each, a stocked deck, hand, discard and 6 Prizes. `holder()` builds the card under
 * test and is placed as p1's Active or first Benched Pokémon.
 */
export function buildState(holder, holderZone) {
  nextId = 1;
  const state = createGameState({
    gameId: 'oracle',
    seed: 7,
    rulesEnabled: false,
  });
  state.players.p1 = {
    playerId: 'p1',
    username: 'A',
    zones: createPlayerZones(),
    flags: { abilitiesUsed: {} },
  };
  state.players.p2 = {
    playerId: 'p2',
    username: 'B',
    zones: createPlayerZones(),
    flags: { abilitiesUsed: {} },
  };
  state.turn = { player: 'p1', number: 5, phase: 'main' };
  for (const pid of ['p1', 'p2']) {
    const z = state.players[pid].zones;
    const own = pid === 'p1';
    const active =
      own && holderZone === 'active'
        ? holder()
        : mon(
            `${pid}Active`,
            own ? { hp: 200 } : { hp: 300, types: ['Water'] }
          );
    active.damage = 30;
    z.active.push(active);
    z.active.push(
      ...[
        'Fire',
        'Water',
        'Lightning',
        'Psychic',
        'Darkness',
        'Metal',
        'Grass',
        'Fighting',
      ].map((t) => energy(t, active.instanceId))
    );
    z.active.push(tool('Held Tool', active.instanceId));
    if (own && holderZone === 'active' && holderNeedsSpecialEnergy(active)) z.active.push(specialEnergy(active.instanceId));
    for (let b = 0; b < 3; b++) {
      const benched =
        own && holderZone === 'bench' && b === 0
          ? holder()
          : mon(
              `${pid}Bench${b}`,
              own ? {} : { types: [['Fire', 'Water', 'Grass'][b]] }
            );
      benched.damage = 20;
      z.bench.push(benched);
      // One own Psychic off the Active: "{P} Energy attached to all of your Pokémon" counts 2,
      // not the 1 that makes correct damage equal the printed base (Mega Symphonia, Wonder Storm).
      z.bench.push(energy(own && b === 1 ? 'Psychic' : 'Grass', benched.instanceId));
      if (own && holderZone === 'bench' && b === 0 && holderNeedsSpecialEnergy(benched)) {
        z.bench.push(specialEnergy(benched.instanceId));
      }
    }
    z.deck.push(...deckFor(pid));
    // "Search your deck for a Cynthia's Pokémon" (Cynthia's Gabite), "a Team Aqua Pokémon"
    // (Team Aqua's Sharpedo): an owner-named holder needs a deck card of the same owner, or
    // its filtered search finds nothing and the row reads as a dropped clause.
    const owner = own ? String(holder().name || '').match(/^(.+?)'s /)?.[1] : null;
    if (owner) z.deck.push(mon(`${owner}'s Deckmate`));
    // "an Item that has “Antique” in its name" (Relicanth Antique Search, customhb-890): the same
    // for a name-word Item search the stock deck cannot meet (Great Ball already meets "Ball").
    const itemWord = own ? namedItemWord(holder()) : null;
    if (itemWord && !z.deck.some((c) => c.name.toLowerCase().includes(itemWord.toLowerCase()))) {
      z.deck.push(trainer(`${itemWord} Deckmate`, 'Item'));
    }
    z.hand.push(
      energy('Fire'),
      trainer('Hand Item', 'Item'),
      mon(`${pid}HandMon`),
      trainer('Hand Sup', 'Supporter'),
      mon(`${pid}HandEvo`, {
        stage: 'Stage 1',
        subtypes: ['Stage 1'],
        evolvesFrom: `${pid}Active`,
      })
    );
    // "a Pokémon Tool card from your hand" (Lampent Lost And Found, customhb-1172). Staged only for a
    // holder that names one: a sixth hand card would stop every "7 or more cards in your hand" play
    // and every "draw until N" row on the stock board.
    if (own && needsHandTool(holder())) z.hand.push(tool('Hand Tool'));
    if (own && needsStadiumInPlay(holder())) state.stadium = trainer('Stadium In Play', 'Stadium');
    z.discard.push(
      ...ALL_TYPES.slice(0, 10).map((t) => energy(t)),
      energy('Fire'),
      energy('Lightning'),
      energy('Psychic'),
      mon(`${pid}DiscMon`),
      trainer('Disc Item', 'Item'),
      trainer('Disc Sup', 'Supporter'),
      trainer('Disc Stadium', 'Stadium'),
      tool('Disc Tool')
    );
    for (let i = 0; i < 6; i++) z.prizes.push(mon(`${pid}Prize${i}`));
    // A hand-activated Ability (Luxray Swelling Flash) is used from the hand.
    if (own && holderZone === 'hand') z.hand.unshift(holder());
    // A discard-activated Ability (Darkrai-GX Restoration) is used from the discard pile.
    if (own && holderZone === 'discard') z.discard.unshift(holder());
  }
  return state;
}

/** Total damage on one player's cards in a snapshot. */
function damageTotal(snap, pid) {
  let total = 0;
  for (const [, c] of snap.cards) if (c.pid === pid) total += c.damage || 0;
  return total;
}

/** Per-card position and markers, keyed by instanceId, plus both Active ids and the winner. */
export function snapshot(state) {
  const cards = new Map();
  for (const pid of ['p1', 'p2']) {
    const z = state.players[pid]?.zones || {};
    for (const zone of ZONES) {
      for (const c of z[zone] || []) {
        cards.set(c.instanceId, {
          pid,
          zone: c.attachedTo != null ? 'attached' : zone,
          attachedTo: c.attachedTo ?? null,
          damage: c.damage || 0,
          cond: JSON.stringify([
            c.specialCondition,
            c.asleep,
            c.paralyzed,
            c.confused,
            c.poisoned,
            c.burned,
            c.conditions,
          ]),
          locks: JSON.stringify([
            c.cannotAttackUntilTurn,
            c.cannotRetreatUntilTurn,
            c.cannotAttackAttackName,
            c.attackMarkers,
            c.attackLockedWhileActive,
            c.mustUseAttack,
            c.asEnergy,
          ]),
        });
      }
    }
  }
  const activeId = (pid) =>
    state.players[pid]?.zones?.active?.find((c) => c.attachedTo == null)
      ?.instanceId;
  return {
    cards,
    activeIds: [activeId('p1'), activeId('p2')],
    deckOrders: ['p1', 'p2'].map((pid) =>
      (state.players[pid]?.zones?.deck || []).map((c) => c.instanceId).join(',')
    ),
    winner: state.winner,
    stadiumId: state.stadium?.instanceId ?? null,
    // Player-scoped effects no card carries, so a per-card diff alone cannot see them: play
    // locks ("can't play Item cards"), Iron Rule attack locks, Bench traps, forced-tails coins.
    playerLocks: ['p1', 'p2'].map((pid) => {
      const p = state.players[pid] || {};
      return JSON.stringify([p.playLocks, p.attackLockUntilTurn, p.benchTraps, p.coinsTailsTurn]);
    }),
    // An activated Ability's lasting effect lives on the player too (design 075 slice 3:
    // Dummy Doll, Sonic Slip, Enthusiastic Dance).
    abilityEffects: ['p1', 'p2'].map((pid) => JSON.stringify(state.players[pid]?.abilityEffects ?? [])),
  };
}

/** Tags naming each observed change, from p1's point of view ('own' = p1, 'opp' = p2). */
export function diffTags(before, after, events) {
  const tags = new Set();
  const role = (pid) => (pid === 'p1' ? 'own' : 'opp');
  for (const [id, a] of after.cards) {
    const b = before.cards.get(id);
    if (!b) {
      tags.add(`${role(a.pid)}:new->${a.zone}`);
      continue;
    }
    if (b.pid !== a.pid) tags.add('owner-change');
    if (b.zone !== a.zone) tags.add(`${role(a.pid)}:${b.zone}->${a.zone}`);
    else if (b.zone === 'attached' && b.attachedTo !== a.attachedTo)
      tags.add(`${role(a.pid)}:attached-move`);
    if (a.damage > b.damage) tags.add(`${role(a.pid)}:${b.zone}+dmg`);
    if (a.damage < b.damage) tags.add(`${role(a.pid)}:heal`);
    if (a.cond !== b.cond) tags.add(`${role(a.pid)}:status`);
    if (a.locks !== b.locks) tags.add(`${role(a.pid)}:lock`);
  }
  for (const [id, b] of before.cards)
    if (!after.cards.has(id)) tags.add(`${role(b.pid)}:${b.zone}->gone`);
  if (before.activeIds[0] !== after.activeIds[0])
    tags.add('own:active-changed');
  if (before.activeIds[1] !== after.activeIds[1])
    tags.add('opp:active-changed');
  ['p1', 'p2'].forEach((pid, i) => {
    if ((before.playerLocks?.[i] ?? '') !== (after.playerLocks?.[i] ?? ''))
      tags.add(`${role(pid)}:play-lock`);
    if ((before.abilityEffects?.[i] ?? '[]') !== (after.abilityEffects?.[i] ?? '[]'))
      tags.add(`${role(pid)}:ability-effect`);
  });
  for (const e of events) {
    if (/coin|flip/i.test(e.type)) tags.add('coin');
    if (/shuffle/i.test(e.type)) tags.add('shuffle');
    // A search-evolve ("put it onto this Pokémon to evolve it") proves itself by evolving.
    if (e.type === 'pokemonEvolved') tags.add(`${role(e.playerId)}:evolved`);
    // A hand reveal changes no zone but is the whole effect of "reveal their hand" cards.
    // Only cards still in the opponent's hand count: a search's own reveal proves nothing.
    if (
      e.type === 'cardsRevealed' &&
      e.playerId === 'p2' &&
      (e.cards || []).length > 0 &&
      e.cards.every((c) => after.cards.get(c.instanceId)?.zone === 'hand')
    ) {
      tags.add('opp:hand-revealed');
    }
    if (/knock|KO/i.test(e.type)) tags.add('ko');
    if (e.type === 'effectStepSkipped') tags.add(`skipped:${e.reason}`);
    if (e.type === 'abilityUsed') tags.add('ability-used');
    if (e.type === 'abilityGranted') tags.add(`${role(e.playerId)}:ability-granted`);
    if (e.type === 'deferredHealScheduled') tags.add(`${role(e.playerId)}:deferred-heal`);
    if (e.type === 'deferredConditionScheduled') tags.add(`${role(e.playerId)}:deferred-status`);
    // A turn-scoped damage boost lives on the turn flags, not on any card.
    if (e.type === 'turnDamageBonus') tags.add(`${role(e.playerId)}:turn-bonus`);
  }
  // A top-to-bottom move (Aipom Scampering Tail) changes only the deck's order; a shuffle is
  // already tagged by its event.
  ['p1', 'p2'].forEach((pid, i) => {
    const shuffled = events.some((e) => /shuffle/i.test(e.type) && e.playerId === pid);
    const [was, now] = [before.deckOrders?.[i] ?? '', after.deckOrders?.[i] ?? ''];
    const sameCards = was.split(',').sort().join(',') === now.split(',').sort().join(',');
    if (!shuffled && sameCards && was !== now) {
      tags.add(`${role(pid)}:deck-reordered`);
    }
  });
  if (before.stadiumId !== after.stadiumId) tags.add('stadium-changed');
  if (after.winner && !before.winner) tags.add('game-won');
  return tags;
}

const DECLINE = /don't|no\b|decline|skip/i;

/** Picks up to 3 options (at least `min`), preferring anything that is not a decline. */
export function pickSelection(pc) {
  const opts = pc.options || [];
  const want = Math.max(pc.min || 0, Math.min(pc.max ?? 1, opts.length, 3));
  const sorted = [...opts].sort(
    (x, y) => (DECLINE.test(x.name) ? 1 : 0) - (DECLINE.test(y.name) ? 1 : 0)
  );
  return sorted.slice(0, want).map((o) => o.instanceId);
}

/** Leading number of a printed damage ("30", "30×", "10+", "50-"); 0 when blank. */
export function printedBase(damageText) {
  const m = String(damageText ?? '').match(/\d+/);
  return m ? Number(m[0]) : 0;
}

/**
 * Applies one command, auto-resolving up to MAX_CHOICES pending choices.
 * Returns `{ tags, eventTypes, dealt }` (dealt = attackExecuted damage, null when none fired)
 * or `{ error }` when the engine throws or rejects the command.
 */
export function runOnce(buildCmd, holder, holderZone, seed, mutate) {
  let state = buildState(holder, holderZone);
  mutate?.(state);
  const before = snapshot(state);
  const events = [];
  let res;
  try {
    res = applyCommand(state, buildCmd(state), createRng(seed));
    for (
      let n = 0;
      res && !res.error && res.state?.pendingChoice && n < MAX_CHOICES;
      n++
    ) {
      events.push(...(res.events || []));
      state = res.state;
      const pc = state.pendingChoice;
      const payload = { choiceId: pc.choiceId, selection: pickSelection(pc) };
      res = applyCommand(
        state,
        { type: 'resolveChoice', playerId: pc.player, payload },
        createRng(seed + 100)
      );
    }
  } catch (e) {
    return { error: `THROW ${e.message}` };
  }
  if (!res || res.error)
    return {
      error: `${res?.error || 'no-result'}${res?.reason ? ` ${res.reason}` : ''}`,
    };
  events.push(...(res.events || []));
  const executed = events.filter((e) => e.type === 'attackExecuted').pop();
  const after = snapshot(res.state);
  return {
    tags: diffTags(before, after, events),
    eventTypes: events.map((e) => e.type),
    dealt: executed ? executed.damage || 0 : null,
    // Damage on the opponent apart from `attackExecuted` (choose-target snipes, counter
    // placement): a zero-base attack's whole effect otherwise hides behind base tags.
    oppDamageDelta: damageTotal(after, 'p2') - damageTotal(before, 'p2'),
  };
}

/** Unions runOnce over the seeds; `dealt`/`deltas` keep one entry per successful seed. */
export function runAll(buildCmd, holder, holderZone, seeds = DEFAULT_SEEDS, mutate) {
  const tags = new Set();
  const errors = new Set();
  const eventTypes = new Set();
  const dealt = [];
  const deltas = [];
  for (const seed of seeds) {
    const r = runOnce(buildCmd, holder, holderZone, seed, mutate);
    if (r.error) {
      errors.add(r.error);
      continue;
    }
    for (const t of r.tags) tags.add(t);
    for (const t of r.eventTypes) eventTypes.add(t);
    dealt.push(r.dealt);
    deltas.push(r.oppDamageDelta);
  }
  return {
    tags: [...tags].sort(),
    errors: [...errors],
    eventTypes: [...eventTypes].sort(),
    dealt,
    deltas,
  };
}

function safe(fn, fallback) {
  try {
    return fn();
  } catch {
    return fallback;
  }
}

/**
 * One row per printed attack / ability in the corpus (pkmncards shape, see split-card-text.mjs).
 * `kinds` limits the rows to 'attack' and/or 'ability' (the ability-behaviour audit runs only
 * abilities).
 */
export function oracleCorpus(
  corpus,
  { seeds = DEFAULT_SEEDS, onCard, kinds = ['attack', 'ability'] } = {}
) {
  const rows = [];
  for (const card of corpus) {
    onCard?.(card);
    const { items } = splitCard(card);
    const attacks = items
      .filter((i) => i.kind === 'attack')
      .map((a) => ({
        name: a.name,
        cost: a.cost,
        damage: a.damageText || '',
        text: a.text,
      }));
    const abilities = items
      .filter((i) => i.kind === 'ability')
      .map((a) => ({ name: a.name, type: a.abilityType, text: a.text }));
    const holder = () => mon(card.name, { hp: 200, attacks, abilities });
    const where = { card: card.name, set: card.set, number: card.number };
    let attackIndex = 0;
    for (const entry of items) {
      if (entry.kind === 'attack') {
        const idx = attackIndex++;
        if (!kinds.includes('attack')) continue;
        const attackCmd = () => ({
          type: 'attack',
          playerId: 'p1',
          payload: { attackIndex: idx },
        });
        rows.push({
          kind: 'attack',
          ...where,
          name: entry.name,
          text: entry.text,
          family: safe(() => classifyAttackEffect(attacks[idx]), 'ERR'),
          printedBase: printedBase(attacks[idx].damage),
          ...runAll(attackCmd, holder, 'active', seeds, (st) => stageSearchEvolveText(st, entry.text, card.name, card.types)),
        });
        continue;
      }
      if (!kinds.includes('ability')) continue;
      const aIdx = abilities.findIndex((a) => a.name === entry.name);
      const useFrom = (zone) => (state) => ({
        type: 'useAbility',
        playerId: 'p1',
        payload: {
          instanceId: state.players.p1.zones[zone][0].instanceId,
          abilityIndex: aIdx,
        },
      });
      // The ability is used from wherever it is legal: the hand for a hand-activated one,
      // else the Active Spot and the Bench.
      const fromHand = isHandActivatedAbility({ abilities: [abilities[aIdx]] });
      const fromDiscard = isDiscardActivatedAbility({ abilities: [abilities[aIdx]] });
      const homeZone = fromHand ? 'hand' : fromDiscard ? 'discard' : 'active';
      const fromActive = runAll(useFrom(homeZone), holder, homeZone, seeds, (st) => stageSearchEvolveText(st, entry.text, card.name, card.types));
      const fromBench = fromHand || fromDiscard
        ? { tags: [], errors: [], eventTypes: [] }
        : runAll(useFrom('bench'), holder, 'bench', seeds, (st) => stageSearchEvolveText(st, entry.text, card.name, card.types));
      rows.push({
        kind: 'ability',
        ...where,
        name: entry.name,
        abilityType: entry.abilityType,
        text: entry.text,
        family: safe(
          () =>
            classifyAbility({ name: card.name, abilities: [abilities[aIdx]] }),
          'ERR'
        ),
        stepTypes: safe(
          () => (parseAbility(entry.text) || []).map((s) => s.type),
          []
        ),
        tags: [...new Set([...fromActive.tags, ...fromBench.tags])].sort(),
        errors: [...new Set([...fromActive.errors, ...fromBench.errors])],
        eventTypes: [
          ...new Set([...fromActive.eventTypes, ...fromBench.eventTypes]),
        ].sort(),
      });
    }
  }
  return rows;
}
