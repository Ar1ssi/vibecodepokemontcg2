/**
 * @file Card-glow model (design 023).
 *
 * Composes the three existing legality decisions into one plain, DOM-free object:
 *   - hand playability  → `enumerateOptions` (the bot's legal-move enum, same gates
 *     the server enforces),
 *   - attack + in-play abilities → `computeActionAffordances` (the sidebox's own path),
 *   - Stadium activatability → `stadiumActivationStatus`.
 *
 * The model is a *renderer* of those decisions (C2): it never re-derives legality.
 * Each glow carries the card's colour from `card-glow-colors.mjs` so the DOM glue
 * only has to paint. Pure and node-tested.
 */

import {
  enumerateOptions,
  defaultStatusKey,
} from '../general/e2e-options.mjs';
import { computeActionAffordances } from './action-affordances.mjs';
import { attachedCardsFor } from './attack-preview-sources.mjs';
import { glowColorFor } from './card-glow-colors.mjs';
import { stadiumActivationStatus } from '../../../../shared/engine/rules/stadium-effects.mjs';
import { rulesState } from '../../../../shared/engine/rules/rules-state.mjs';
import { specialEnergyBoard } from '../../../../shared/engine/rules/special-energy-parse.mjs';
import { fightersThatCanAttack } from '../netcode/zone-roles-view.mjs';

// Hand-move kinds that make a hand card glow. `moveCard` is NOT included:
// `enumerateOptions` emits `playTrainer` (not `moveCard`) for every Trainer,
// Stadium included, so a Trainer that reaches the option list is always tagged.
export const HAND_GLOW_KINDS = new Set(['playBasic', 'evolve', 'attach', 'playTrainer']);

// The client marks a used Stadium `stadiumUsed`; the server's per-turn flag (merged
// into rulesState.flags by apply-view.js under authoritative netcode) is
// `stadiumUsedThisTurn`. Read either so the once-per-turn gate holds in both modes.
const stadiumUsedFlagFor = (user) => {
  const flags = rulesState.flags?.[user] || {};
  return !!(flags.stadiumUsed || flags.stadiumUsedThisTurn);
};

/**
 * @param {object} board same shape the glue already assembles for
 *   `computeActionAffordances` plus the hand-legality context for `enumerateOptions`
 * @returns {Promise<{
 *   handPlayable: Map<object, {tone:string, rgb:number[]}>,
 *   activeCanAttack: boolean,
 *   activeColor: {tone:string, rgb:number[]},
 *   fightersCanAttack: number[],
 *   abilityCards: Array<{card:object, zone:string, index:number, family:string, abilityName:string}>,
 *   stadiumUsable: boolean,
 *   stadiumColor: {tone:string, rgb:number[]},
 *   stadiumReason: string|null,
 * }>}
 */
export async function computeCardGlows({
  user = 'self',
  handCards = [],
  activeCard = null,
  attachedEnergyCards = [],
  benchCards = [],
  activeZoneCards = [],
  stadiumCard = null,
  extraAttacks = [],
  // The server's passive cost-discount reads for the Active Pokémon, when the view carries them.
  costDiscounts = null,
  isAbilityUsed = () => false,
  ensureCardData = async () => {},
  // hand-legality context, forwarded verbatim to enumerateOptions
  prizeCounts = null,
  deckList = [],
  stadiumName = null,
  statusKey = defaultStatusKey,
  attachedCardsOf = undefined,
  // stadium-legality context (defaults read the live singleton, as the glue does)
  rulesEnabled = rulesState.enabled,
  yourTurn = rulesState.turnPlayer === user,
  stadiumUsedThisTurn = stadiumUsedFlagFor(user),
  flags = rulesState.flags?.[user] || {},
  // The on-promotion window compares a card's `movedToActiveTurn` stamp with the
  // current turn, so the authoritative glow only lights on the promotion turn.
  turnNumber = rulesState.turnNumber,
  // Design 094: a role-swap Stadium swaps this side. `activeCard` is then the reserve (its one
  // Benched Pokémon) and the fighters on the Bench row are its Active Pokémon; who may attack is
  // read from the server's per-Pokémon `verdicts` (the side's `actionVerdicts`).
  zoneSwapped = false,
  verdicts = null,
} = {}) {
  // 1. Attack + in-play abilities reuse the exact affordability path the sidebox uses.
  //    Gated on the turn so a direct call for the other player returns no glows
  //    (the glue only calls for the turn player; this keeps the model honest too).
  const affordance = yourTurn
    ? await computeActionAffordances({
        activeCard,
        attachedEnergyCards,
        attachedCards: attachedCardsFor(activeCard, activeZoneCards),
        benchCards,
        handCards,
        stadiumCard,
        extraAttacks,
        costDiscounts,
        board: specialEnergyBoard({
          ownPrizes: prizeCounts?.self,
          opponentPrizes: prizeCounts?.opponent,
          inPlayPokemon: [activeCard, ...benchCards.filter((c) => c?.type === 'Pokémon')],
        }),
        isAbilityUsed,
        ensureCardData,
        // The view's flag is authoritative when present; without it the
        // Fezandipiti-style KO-window ability must not glow (server refuses it).
        koedLastOppTurn: !!flags.koedLastOppTurn,
        turnNumber,
        zoneSwapped,
      })
    : { attackAvailable: false, usableAbilities: [] };

  // 2. Hand playability = the bot's legal-move enum, filtered to hand entries.
  const options = await enumerateOptions({
    user,
    hand: handCards,
    active: activeCard,
    bench: benchCards,
    activeZoneCards,
    isAbilityUsed,
    statusKey,
    attachedCardsOf,
    prizeCounts,
    stadiumName,
    deckList,
    zoneSwapped,
    verdicts,
  });
  const handPlayable = new Map();
  for (const option of options) {
    if (!HAND_GLOW_KINDS.has(option.kind) || !Number.isInteger(option.handIndex)) continue;
    const card = handCards[option.handIndex];
    if (card) handPlayable.set(card, glowColorFor(card));
  }

  // 3. Stadium activatability.
  const stadium = stadiumCard
    ? stadiumActivationStatus(stadiumCard, {
        rulesEnabled,
        yourTurn,
        usedThisTurn: stadiumUsedThisTurn,
        flags,
      })
    : { usable: false, reason: 'No Stadium in play.' };

  // On a swapped side the reserve glows only for an attack the server lets it use from the Bench
  // (R15); the fighters that may attack glow instead.
  const reserveCanAttack = Boolean(yourTurn && (verdicts?.attacks || []).some((attack) => attack?.allowed));
  return {
    handPlayable, // Map<Card, {tone, rgb}>
    activeCanAttack: zoneSwapped ? reserveCanAttack : affordance.attackAvailable,
    fightersCanAttack: zoneSwapped && yourTurn ? fightersThatCanAttack(verdicts) : [],
    activeColor: glowColorFor(activeCard), // Pokémon → default cyan (C8)
    abilityCards: affordance.usableAbilities, // [{card, zone, index, family, abilityName}]
    stadiumUsable: stadium.usable,
    stadiumColor: glowColorFor(stadiumCard), // green when usable and when in hand (C7)
    stadiumReason: stadium.reason,
  };
}
