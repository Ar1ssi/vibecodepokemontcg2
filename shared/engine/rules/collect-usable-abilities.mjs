// Pure helpers: scan active + bench for once-per-turn abilities the player can
// use interactively.

import { isAbilityCard, classifyAbility } from './ability-effects.mjs';
import { parseAbility } from './abilities.mjs';
import { planAbilitySteps, actionableAbilityPlan } from './ability-step-plan.mjs';
import { cardAbilityText, isHandActivatedAbility } from './ability-executors.mjs';
import { abilityActivationBlockReason } from './ability-combat.mjs';
import { listConditions } from './special-conditions.mjs';

/**
 * The `holderDamage` / `holderConditions` the Ability gates read (Charmeleon Heat Up, legacy
 * Powers), off the card a picker was handed. That card must carry its Pokémon's own state: the
 * root of its stack, or the visible card the client stamped with it (apply-view.js
 * `stampHolderState`). A card with no `instanceId` is not a server card and reports null for both,
 * so the gates stay open instead of reading a damage it never tracked.
 */
export function holderGateContext(card) {
  if (card?.instanceId == null) return { holderDamage: null, holderConditions: null };
  return {
    holderDamage: typeof card.damage === 'number' ? card.damage : 0,
    holderConditions: listConditions(card),
  };
}

/**
 * True when a card has an ability with at least one interactive step and is not
 * already marked used this turn, and every position/turn gate passes.
 *
 * The gates come from `abilityActivationBlockReason`, the same reader the
 * server's validateLegality calls, so the picker greys out exactly what the
 * server would reject (design 034 slice 3). Callers with board context
 * (sideCards/opponentSideCards/sideActive/…) get suppression parity too;
 * callers without it only lose the checks that need that context.
 *
 * `zone` defaults to 'active' (no position gate) and `koedLastOppTurn` defaults
 * to true (no KO-turn gate) so callers without that context keep today's
 * behavior; the glow/affordance path threads the real values.
 */
export function isUsableAbilityCard(card, opts = {}) {
  const {
    rulesEnabled = true,
    used = false,
    zone = 'active',
    koedLastOppTurn = true,
    ...ctx
  } = opts;
  if (!card || !isAbilityCard(card)) return false;
  const blocked = abilityActivationBlockReason(card, {
    ...ctx,
    rulesEnabled,
    used,
    zone,
    koedLastOppTurn,
  });
  if (blocked) return false;

  const steps = parseAbility(cardAbilityText(card));
  const plan = planAbilitySteps(steps, { mode: 'interactive' });
  const actionable = actionableAbilityPlan(plan, { mode: 'interactive' });
  // A marker-only Bench→Active promotion trigger (Iron Valiant ex Tachyon Bits)
  // has no other interactive step. Its window is readable only when the
  // authoritative view stamped `movedToActiveTurn`, so offer it on that turn
  // alone; legacy cards carry no stamp and the legacy move path auto-runs the
  // trigger, so the picker must not offer it there.
  if (actionable.length > 0 && actionable.every((item) => item.action === 'promotion')) {
    const stamped = card.movedToActiveTurn;
    return (
      stamped != null &&
      ctx.turnNumber != null &&
      Number(stamped) === Number(ctx.turnNumber)
    );
  }
  if (actionable.length > 0) return true;
  // Luxray Swelling Flash / Charjabug Battery (I155): activated from the hand, but their
  // steps have no client-side executor, so the plan reads them as announce-only. They are
  // still legal commands (the server executes them), so the picker/glow must offer them.
  return zone === 'hand' && isHandActivatedAbility(card);
}

/**
 * True when a card carries an ability with at least one interactive step,
 * independent of whether it's already been used this turn (design 008 D6 —
 * the bench-overlay-opens gate cares only about presence, not usability; the
 * overlay itself renders an already-used ability plain-but-visible per D4).
 */
export function benchCardHasAbility(card) {
  return isUsableAbilityCard(card, { rulesEnabled: false });
}

/**
 * Build scan candidates from active + bench (bench Pokémon only) plus the hand
 * (hand-activated abilities like Luxray Swelling Flash). The zone gate in
 * `filterUsableAbilities` rejects every hand card whose ability is not
 * hand-activated, so the caller can pass the whole hand safely.
 *
 * `zoneSwapped` (design 094): a role-swap Stadium swaps the side, so the Pokémon on the Bench row
 * are its Active Pokémon and the one in the Active Spot its Benched Pokémon. `zone` stays the
 * physical zone (where the card is found); `roleZone` is the one position gates read.
 */
export function collectUsableAbilityCandidates(activeCard, benchCards = [], handCards = [], { zoneSwapped = false } = {}) {
  const candidates = [];
  if (activeCard) {
    candidates.push({ card: activeCard, zone: 'active', roleZone: zoneSwapped ? 'bench' : 'active', index: 0 });
  }
  benchCards.forEach((card, index) => {
    if (card?.type === 'Pokémon') {
      candidates.push({ card, zone: 'bench', roleZone: zoneSwapped ? 'active' : 'bench', index });
    }
  });
  handCards.forEach((card, index) => {
    if (card?.type === 'Pokémon' || card?.supertype === 'Pokémon') {
      candidates.push({ card, zone: 'hand', index });
    }
  });
  return candidates;
}

/**
 * Filter enriched candidates to usable abilities.
 * @param {Array<{ card, zone, roleZone?, index }>} candidates
 * @param {{ rulesEnabled?: boolean, isUsed?: (card) => boolean,
 *           koedLastOppTurn?: boolean }} opts
 *   Extra keys (sideCards/opponentSideCards/sideActive/…) pass through to
 *   `abilityActivationBlockReason` so callers with board context get
 *   suppression parity with the server.
 */
export function filterUsableAbilities(
  candidates = [],
  { rulesEnabled = true, isUsed = () => false, koedLastOppTurn = true, ...ctx } = {}
) {
  const usable = [];
  for (const entry of candidates) {
    const { card, zone, index } = entry;
    if (
      !isUsableAbilityCard(card, {
        // The turn this card entered play, so the evolve/just-played windows read as on the server;
        // a card with no stamp fails open.
        enteredPlayTurn: card.enteredPlayTurn ?? undefined,
        ...ctx,
        // In play, the Pokémon's own damage and conditions; a card in the hand has none to read.
        ...(zone === 'hand' ? {} : holderGateContext(card)),
        rulesEnabled,
        used: isUsed(card),
        zone: entry.roleZone ?? zone,
        koedLastOppTurn,
      })
    ) {
      continue;
    }
    const firstAbility =
      Array.isArray(card.abilities) && card.abilities.length > 0 ? card.abilities[0] : null;
    const abilityName =
      (typeof firstAbility === 'object' ? firstAbility?.name : null) ||
      card.ability?.name ||
      'Ability';
    usable.push({
      card,
      zone,
      index,
      family: classifyAbility(card),
      abilityName,
    });
  }
  return usable;
}
