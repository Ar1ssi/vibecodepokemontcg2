/**
 * @file Sends printed card data (hp, attacks, weakness, ...) to the authoritative server.
 *
 * Design 002 I26: `loadDeck`'s deck rows carry identity only —
 * [quantity, name, type, imageURL, number, set, tcgId] — so every server-side card was
 * created with `hp: null` and `attacks: []`. The server therefore could not adjudicate a
 * knockout (`koHp > 0` was never true) and fell back to a flat 10 damage for every attack.
 * The client resolves this data from TCGdex asynchronously (`ensureCardData`), so it cannot
 * ride along with the deck load and is sent separately once resolved.
 *
 * Kept free of `state.js` so it stays Node-importable: socket and roomId are injected.
 */

import { emitCmd } from './cmd-emitter.js';

// Exactly the fields the server's own reducers read: hp for the KO check
// (reduce.mjs 'attack'), attacks for damage/name, types+weakness+resistance for
// computeAttackDamage, retreatCost for getRetreatCostCount, stage for evolution legality,
// text/trainerType/subtypes for playTrainer and special Energy, evolvesFrom for Salvatore,
// abilities for useAbility.
function isTrainerCard(card) {
  return Boolean(card.trainerType) || /trainer|item|supporter|stadium|tool/i.test(card.type || '');
}

function isEnergyCard(card) {
  return /energy/i.test(card.type || card.supertype || '');
}

// The printed kind ("Pokemon Power", "Poke-POWER", "Poke-BODY", "Ability", ...) is how the
// server tells a Pokémon Power from a Poké-Body (Toxic Gas, Goop Gas, Seal Off read nothing else).
function abilityStat(ability) {
  const stat = { name: String(ability.name || ''), text: String(ability.text || '') };
  if (typeof ability.type === 'string' && ability.type) stat.type = ability.type;
  return stat;
}

// The card's identity rides along so the server can refuse an entry meant for another deck: a
// batch for a deck the player has since replaced addresses the same syncInstances (I26 follow-up).
function identityOf(card) {
  const identity = {};
  if (typeof card.name === 'string' && card.name) identity.name = card.name;
  if (typeof card.id === 'string' && card.id) identity.id = card.id;
  return identity;
}

function extractStats(card) {
  const stats = { syncInstance: card.syncInstance, ...identityOf(card) };
  let hasAny = false;

  if (card.hp != null && card.hp !== '') {
    const hp = Number(card.hp);
    if (Number.isFinite(hp) && hp > 0) {
      stats.hp = hp;
      hasAny = true;
    }
  }
  if (Array.isArray(card.attacks) && card.attacks.length > 0) {
    stats.attacks = card.attacks.map((attack) => ({
      name: attack?.name ?? '',
      // Damage is a printed string ('10', '30+', ''); the server's computeAttackDamage
      // coerces it, so it is passed through unchanged rather than parsed here.
      damage: attack?.damage ?? 0,
      text: attack?.text || attack?.effect || '',
      ...(attack?.cost ? { cost: attack.cost } : {}),
    }));
    hasAny = true;
  }
  if (Array.isArray(card.types) && card.types.length > 0) {
    stats.types = [...card.types];
    hasAny = true;
  }
  if (card.weakness !== undefined && card.weakness !== null) {
    stats.weakness = card.weakness;
    hasAny = true;
  }
  if (card.resistance !== undefined && card.resistance !== null) {
    stats.resistance = card.resistance;
    hasAny = true;
  }
  if (Array.isArray(card.retreatCost) && card.retreatCost.length > 0) {
    stats.retreatCost = [...card.retreatCost];
    hasAny = true;
  } else if (Number.isInteger(card.retreatCost) && card.retreatCost > 0) {
    // Board cards carry the parsed Colorless count; the server contract is an array
    // (audit B-6: dropping the number made every retreat free).
    stats.retreatCost = new Array(card.retreatCost).fill('Colorless');
    hasAny = true;
  }
  if (card.stage) {
    stats.stage = card.stage;
    hasAny = true;
  }
  if (card.evolvesFrom) {
    stats.evolvesFrom = String(card.evolvesFrom);
    hasAny = true;
  }
  // The Basic a Stage 2 descends from: Rare Candy's line check on the server (evolved-pokemon.mjs).
  if (typeof card.evolvesFromBase === 'string' && card.evolvesFromBase) {
    stats.evolvesFromBase = card.evolvesFromBase;
    hasAny = true;
  }
  // Zygarde's form (pokemon-forms.mjs): the server tells the forms apart for evolution with it.
  if (typeof card.form === 'string' && card.form) {
    stats.form = card.form;
    hasAny = true;
  }
  if (Array.isArray(card.abilities) && card.abilities.length > 0) {
    stats.abilities = card.abilities
      .filter((a) => a && (typeof a === 'string' || typeof a.text === 'string'))
      .map((a) => (typeof a === 'string' ? { name: '', text: a } : abilityStat(a)));
    hasAny = true;
  } else if (card.ability?.text) {
    stats.abilities = [abilityStat(card.ability)];
    hasAny = true;
  }
  // Trainers and Energy only: playTrainer and the special-Energy triggers/pricing parse this
  // text server-side (audit SE1 — without it every text-derived special Energy did nothing
  // under server authority). Kept off Pokémon, where the server reads card.text as an
  // ability fallback and subtypes as a stage fallback.
  if (!isTrainerCard(card) && !isEnergyCard(card)) {
    // Exception: "Ultra Beast" exists only as a subtype, and Beast Energy's provision and
    // bonus read it server-side (review of audit SE2). Same for the Ancient/Future tag
    // (design 058), which the server also derives from the printing when a card carries an id,
    // and "Tera" for a custom-set Tera, which has no printing to derive it from.
    if (
      Array.isArray(card.subtypes) &&
      card.subtypes.some((s) => /^(?:ultra beast|ancient|future|tera)$/i.test(String(s).trim()))
    ) {
      stats.subtypes = card.subtypes.map(String);
      hasAny = true;
    }
    return hasAny ? stats : null;
  }
  const effectText = [card.effect || card.text || []].flat().join(' ').trim();
  if (effectText) {
    stats.text = effectText;
    hasAny = true;
  }
  if (typeof card.trainerType === 'string' && card.trainerType) {
    stats.trainerType = card.trainerType;
    hasAny = true;
  }
  if (Array.isArray(card.subtypes) && card.subtypes.length > 0) {
    stats.subtypes = card.subtypes.map(String);
    hasAny = true;
  }

  return hasAny ? stats : null;
}

/**
 * Builds the `cardStats` command payload from client-side Card objects.
 *
 * Cards with no resolved data are omitted rather than sent as empty entries, so an
 * unenriched deck produces no command at all instead of a no-op round trip.
 *
 * @param {Array<object>} cards Client Card objects (must carry `syncInstance`)
 * @returns {{ stats: Array<object> }}
 */
export function buildCardStatsPayload(cards = []) {
  const stats = [];
  for (const card of cards) {
    if (!card || !Number.isInteger(card.syncInstance) || card.syncInstance < 0) continue;
    const entry = extractStats(card);
    if (entry) stats.push(entry);
  }
  return { stats };
}

/**
 * Emits the player's resolved card data to the server. No-op when nothing resolved.
 *
 * @param {object} options
 * @param {object} options.socket
 * @param {string} options.roomId
 * @param {Array<object>} options.cards
 * @param {'p1'|'p2'} [options.seat] whose cards, in a solo room (design 074 D7)
 * @returns {Promise<{ success: boolean, error?: string }>}
 */
export async function emitCardStats({ socket, roomId, cards = [], seat } = {}) {
  const payload = buildCardStatsPayload(cards);
  if (payload.stats.length === 0) {
    return { success: false, error: 'no_resolved_card_data' };
  }
  return emitCmd({ socket, roomId, type: 'cardStats', payload, seat });
}
