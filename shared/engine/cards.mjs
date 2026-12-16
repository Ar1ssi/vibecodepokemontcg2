/**
 * @file Pure Card data model and instanceId minting.
 * Strictly DOM-free; holds no HTMLImageElement or DOM references.
 */
import { unguarded } from './stack-guard.mjs';

import { applyErrata } from './rules/errata.mjs';

/**
 * Mint a new integer instanceId stable for the life of the game.
 *
 * @param {{ nextInstanceId?: number }} state
 * @returns {number}
 */
export function mintInstanceId(state) {
  if (!state) {
    throw new Error('mintInstanceId requires a state object');
  }
  state.nextInstanceId =
    (typeof state.nextInstanceId === 'number' ? state.nextInstanceId : 0) + 1;
  return state.nextInstanceId;
}

// TCGdex prints an attack's rules text as `effect`; every engine parser reads `text`.
function attackWithText(attack) {
  const copy = { ...attack };
  if (!copy.text && typeof copy.effect === 'string') copy.text = copy.effect;
  return copy;
}

/**
 * Creates a pure Card object.
 *
 * @param {object} props
 * @returns {object} Pure Card data object
 */
export function createCard(props = {}) {
  const instanceId = props.instanceId ?? props.syncInstance ?? null;
  const card = {
    instanceId,
    syncInstance: props.syncInstance ?? instanceId,
    ownerId: props.ownerId ?? null,
    name: props.name ?? '',
    set: props.set ?? '',
    number: props.number != null ? String(props.number) : '',
    id: props.id ?? '',
    src: props.src ?? '',
    type: props.type ?? '',
    supertype: props.supertype ?? '',
    subtypes: Array.isArray(props.subtypes) ? [...props.subtypes] : [],
    hp: props.hp != null ? props.hp : null,
    attacks: Array.isArray(props.attacks)
      ? props.attacks.map((a) => attackWithText(a))
      : [],
    weaknesses: Array.isArray(props.weaknesses)
      ? props.weaknesses.map((w) => ({ ...w }))
      : [],
    retreatCost: Array.isArray(props.retreatCost)
      ? [...props.retreatCost]
      : typeof props.retreatCost === 'number'
        ? props.retreatCost
        : [],
    damage:
      typeof props.damage === 'number' && props.damage > 0 ? props.damage : 0,
    specialCondition: props.specialCondition ?? null,
    abilityUsed:
      typeof props.abilityUsed === 'boolean' ? props.abilityUsed : false,
    attachedTo: props.attachedTo ?? null,
    revealed: typeof props.revealed === 'boolean' ? props.revealed : false,
  };

  // Preserve any extra non-DOM data properties that might have been supplied
  for (const [key, value] of Object.entries(props)) {
    if (key === 'image') continue; // Invariant 8 & H2: strictly no DOM references
    if (!(key in card)) {
      card[key] = value;
    }
  }

  // Official errata replace printed wording by TCGdex id (design 075 slice 24).
  return applyErrata(card);
}

/**
 * Pure copy of a Card object.
 *
 * @param {object} card
 * @returns {object} Cloned card
 */
export function cloneCard(card) {
  if (!card) return null;
  // A copy of the stored card, whatever sits on top of it.
  return unguarded(() => createCard(card));
}

/**
 * Formats a concise human-readable description of a card.
 *
 * @param {object} card
 * @returns {string}
 */
export function describeCard(card) {
  if (!card) return 'Empty';
  const name = card.name || 'Unknown';
  const setNum =
    card.set && card.number ? ` (${card.set} #${card.number})` : '';
  const idStr = card.instanceId != null ? ` [#${card.instanceId}]` : '';
  return `${name}${setNum}${idStr}`;
}

/**
 * Card type predicates.
 */
/** Whether the card is attached to another card (an Evolution, an Energy, a Tool on its Pokémon). */
export function isAttached(card) {
  return card?.attachedTo != null;
}

/** Whether the card stands in its zone by itself: in play, the card a Pokémon's state is kept on. */
export function isRoot(card) {
  return Boolean(card) && card.attachedTo == null;
}

/**
 * A Pokémon card attached as a Special Energy by its own Ability (Electrode Buzzap, Charjabug
 * Battery): `asEnergy.provides` lists the Energy it provides. It is Energy only while attached;
 * anywhere else it is the Pokémon card again, so the marker needs no cleanup.
 */
export function isAttachedAsEnergy(card) {
  return Boolean(card?.asEnergy && isAttached(card));
}

/**
 * A Pokémon card attached as a Pokémon Tool by its own Ability (Shedinja Vessel of Life, Klefki
 * Wonder Lock, Unown Q/G/E): `asTool.text` is the Tool effect it has while attached. Like
 * asEnergy, it is a Tool only while attached.
 */
export function isAttachedAsTool(card) {
  return Boolean(card?.asTool && isAttached(card));
}

// The kind predicates ask which kind of card this is, not what the Pokémon on top of it is: the
// printed fields they fall back on are read off the stored card (stack-guard.mjs).
export function isPokemon(card) {
  if (!card) return false;
  if (isTrainer(card) || isEnergy(card) || isAttachedAsTool(card)) return false;
  if (card.supertype === 'Pokémon' || card.supertype === 'Pokemon') return true;
  return unguarded(
    () =>
      Boolean(card.stage) ||
      card.hp != null ||
      (Array.isArray(card.types) && card.types.length > 0) ||
      Boolean(card.type && !['Trainer', 'Energy', 'Item', 'Supporter', 'Stadium'].includes(card.type))
  );
}

export function isEnergy(card) {
  if (!card) return false;
  if (isAttachedAsEnergy(card)) return true;
  // The name fallback is for bare Energy rows only: "Ancient Booster Energy Capsule" (a Tool) and
  // "Energy Retrieval" (an Item) are Trainers, and counting them spent the turn's Energy attach.
  if (isTrainer(card) || card.trainerType) return false;
  if (card.supertype === 'Energy' || card.type === 'Energy') return true;
  return unguarded(() => typeof card.name === 'string' && card.name.toLowerCase().includes('energy'));
}

export function isTrainer(card) {
  if (!card) return false;
  return (
    card.supertype === 'Trainer' ||
    [
      'Trainer',
      'Item',
      'Supporter',
      'Stadium',
      'Tool',
      'Pokémon Tool',
    ].includes(card.type)
  );
}

// TCGdex's own `stage` field is inconsistent across printings — some return
// "Stage 1", others "Stage1" (no space) — so compare on letters/digits only
// rather than the raw string, matching evolution.mjs's normalizeStage().
const collapseStage = (s) =>
  String(s || '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
const NON_BASIC_STAGES = new Set([
  'stage1',
  'stage2',
  'vmax',
  'vstar',
  'mega',
  'megahb',
  'terahb',
  'vmaxhb',
  'vstarhb',
  'vunion',
  'restored',
  'break',
  'legend',
  'levelup',
  'lvx',
]);

export function isBasicPokemon(card) {
  if (!isPokemon(card)) return false;
  // Pokémon LEGEND are played as a two-card pair, never from hand as a Basic
  // (glossary / App. 21) — the name marker is the reliable signal.
  if (/\blegend\b/i.test(String(card.name || ''))) return false;
  // TCGdex prints no stage on Pokémon-GX; an evolvesFrom still marks an Evolution.
  if (!card.stage && card.evolvesFrom) return false;
  const stage = collapseStage(card.stage || card.subtypes?.[0] || 'Basic');
  if (NON_BASIC_STAGES.has(stage)) {
    return false;
  }
  const subtypes = Array.isArray(card.subtypes)
    ? card.subtypes.map(collapseStage)
    : [];
  if (subtypes.some((s) => NON_BASIC_STAGES.has(s))) {
    return false;
  }
  return true;
}

export function getRetreatCostCount(card) {
  if (!card) return 0;
  if (typeof card.retreatCost === 'number')
    return Math.max(0, card.retreatCost);
  if (Array.isArray(card.retreatCost)) return card.retreatCost.length;
  return 0;
}
