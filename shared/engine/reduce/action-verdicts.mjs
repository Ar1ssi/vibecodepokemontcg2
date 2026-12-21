// The server's own verdict on the actions a player's Active Pokémon can take right now: Retreat
// (and what it costs after every reduction) and each attack. The client prices its Retreat and
// attack tiles from these instead of re-deriving them, so a cost the server accepts (Dark Aura,
// Float Stone, an Ability's discount, Aura Break's Energy) never shows as unpaid.
//
// Design 094: while a role-swap Stadium swaps the player's side, every Pokémon on its Bench row is
// an Active Pokémon. `pokemon` then holds one verdict per Active (keyed by instance id), each read
// with the focus on that Pokémon, and the top-level `activeId/attacks/retreat` keep describing the
// Pokémon in the physical Active Spot (the reserve), so a client that knows nothing of roles still
// renders. With no swapped side the result is the same, plus `benchAttackers` when a Benched Pokémon prints an
// attack usable from the Bench (R15): its attacks' verdicts, keyed by instance id.
import { resolveAttacker, validateLegality, validateReferences } from './legality.mjs';
import { computeEffectiveRetreatCost } from './retreat.mjs';
import { attackExtrasFor } from './attack.mjs';
import { inPlayView } from './shared.mjs';
import { attackDamagePreview } from './attack-damage-preview.mjs';
import { activeOf, activesOf, isRoot, setActiveFocus } from '../pokemon-in-play.mjs';
import { frameState, hasSwappedSide } from '../zone-roles.mjs';

const NOT_ENOUGH_ENERGY = 'Not enough energy attached.';

// The reference gate's focus codes, as the sentence a player reads (design 094 R2, R6).
const FOCUS_REASONS = {
  attack: {
    attacker_required: 'Choose which of your Active Pokémon attacks.',
    invalid_focus_target: "A Benched Pokémon can't attack.",
  },
  retreat: {
    invalid_focus_target: "A Benched Pokémon can't retreat.",
  },
};

const verdictOf = (state, playerId, type, payload) => {
  const result = validateLegality(state, { type, playerId, payload });
  return result.allowed ? { allowed: true } : { allowed: false, reason: result.reason || '' };
};

// Under the frame the reference gate also checks who is named (attacker, `ownActiveId`).
const framedVerdictOf = (state, playerId, type, payload) => {
  const references = validateReferences(state, { type, playerId, payload });
  if (!references.valid) {
    return { allowed: false, reason: FOCUS_REASONS[type]?.[references.error] || references.error || '' };
  }
  return verdictOf(state, playerId, type, payload);
};

const attackCountOf = (state, pokemon) =>
  (inPlayView(state, pokemon)?.attacks?.length || 0) + attackExtrasFor(state, pokemon).length;

/**
 * @param {object} state GameState, physical or framed (a framed state is read as it is)
 * @param {string} playerId the player the verdicts are for
 * @returns {{ activeId: number, retreat: { allowed: boolean, reason?: string, cost: number },
 *   attacks: Array<{ allowed: boolean, reason?: string, energy: boolean, damage?: object }>,
 *   benchAttackers?: Record<number, { attacks: object[] }>,
 *   pokemon?: Record<number, { attacks: object[], retreat: object }> } | null}
 *   `attacks` in the server's attackIndex order (printed, then extras); `energy` is false only when
 *   the attached Energy cannot pay; `damage` is attackDamagePreview's read against the opponent's
 *   Active. `pokemon` only for a swapped side. null with rules off or no Active Pokémon.
 */
export function actionVerdictsFor(state, playerId) {
  if (!state?.rulesEnabled) return null;
  const framed = state.zoneFrame || !hasSwappedSide(state) ? state : frameState(state);
  if (framed.zoneFrame?.[playerId]) return swappedVerdictsFor(framed, playerId);
  const active = activeOf(framed.players?.[playerId]);
  if (!active) return null;
  const count = attackCountOf(framed, active);
  const attacks = Array.from({ length: count }, (_, attackIndex) => {
    const verdict = verdictOf(framed, playerId, 'attack', { attackIndex });
    const damage = attackDamagePreview(framed, playerId, attackIndex);
    return { ...verdict, energy: verdict.reason !== NOT_ENOUGH_ENERGY, ...(damage ? { damage } : {}) };
  });
  const benchAttackers = benchAttackerVerdicts(framed, playerId);
  return {
    activeId: active.instanceId,
    retreat: { ...verdictOf(framed, playerId, 'retreat', {}), cost: computeEffectiveRetreatCost(framed, active, playerId) },
    attacks,
    ...(benchAttackers ? { benchAttackers } : {}),
  };
}

// The Benched Pokémon of a normal board with an attack that "can be used even if this Pokémon is on
// the Bench"; their other attacks stay refused. null when there is none.
function benchAttackerVerdicts(state, playerId) {
  const entries = [];
  for (const benched of (state.players?.[playerId]?.zones?.bench || []).filter(isRoot)) {
    const attackerInstanceId = benched.instanceId;
    const payloads = Array.from({ length: attackCountOf(state, benched) }, (_, attackIndex) => ({ attackIndex, attackerInstanceId }));
    const fromBench = payloads.map((payload) => Boolean(resolveAttacker(state, playerId, payload)));
    if (!fromBench.some(Boolean)) continue;
    const attacks = payloads.map((payload, i) => {
      if (!fromBench[i]) return { allowed: false, reason: FOCUS_REASONS.attack.invalid_focus_target, energy: true };
      const verdict = verdictOf(state, playerId, 'attack', payload);
      return { ...verdict, energy: verdict.reason !== NOT_ENOUGH_ENERGY };
    });
    entries.push([attackerInstanceId, { attacks }]);
  }
  return entries.length > 0 ? Object.fromEntries(entries) : null;
}

// A copy of a framed state whose `playerId` side has the focus on `instanceId`; nothing stored changes.
function focusedOn(framed, playerId, instanceId) {
  const player = { ...framed.players[playerId] };
  setActiveFocus(player, instanceId);
  return { ...framed, players: { ...framed.players, [playerId]: player } };
}

const opponentOf = (state, playerId) => Object.keys(state.players || {}).find((id) => id !== playerId) || null;

// With several Pokémon to attack the target is picked after the attack is declared (R2), so the
// preview keeps the attack's own number and drops the outcome against one of them.
function previewFor(state, playerId, attackIndex) {
  const damage = attackDamagePreview(state, playerId, attackIndex);
  if (!damage) return null;
  if (activesOf(state.players?.[opponentOf(state, playerId)]).length < 2) return damage;
  return { resolved: damage.resolved, base: damage.base };
}

// One Active of a swapped side: each attack and Retreat as a command naming it would be judged.
function fighterVerdicts(framed, playerId, fighter) {
  const focused = focusedOn(framed, playerId, fighter.instanceId);
  const attackerInstanceId = fighter.instanceId;
  const attacks = Array.from({ length: attackCountOf(focused, fighter) }, (_, attackIndex) => {
    const verdict = framedVerdictOf(focused, playerId, 'attack', { attackIndex, attackerInstanceId });
    const damage = previewFor(focused, playerId, attackIndex);
    return { ...verdict, energy: verdict.reason !== NOT_ENOUGH_ENERGY, ...(damage ? { damage } : {}) };
  });
  const retreat = framedVerdictOf(focused, playerId, 'retreat', { ownActiveId: attackerInstanceId });
  return { attacks, retreat: { ...retreat, cost: computeEffectiveRetreatCost(focused, fighter, playerId) } };
}

// The reserve (the Pokémon in the Active Spot, role-Benched): it attacks only with an attack that
// prints the Bench clause (R15), and it is never the one that retreats.
function reserveVerdicts(framed, playerId, reserve) {
  const attacks = Array.from({ length: attackCountOf(framed, reserve) }, (_, attackIndex) => {
    const verdict = framedVerdictOf(framed, playerId, 'attack', { attackIndex, attackerInstanceId: reserve.instanceId });
    return { ...verdict, energy: verdict.reason !== NOT_ENOUGH_ENERGY };
  });
  return {
    activeId: reserve.instanceId,
    retreat: {
      ...framedVerdictOf(framed, playerId, 'retreat', { ownActiveId: reserve.instanceId }),
      cost: computeEffectiveRetreatCost(framed, reserve, playerId),
    },
    attacks,
  };
}

function swappedVerdictsFor(framed, playerId) {
  const player = framed.players?.[playerId];
  const fighters = activesOf(player);
  const reserve = (player?.zones?.bench || []).find(isRoot) || null;
  if (fighters.length === 0 && !reserve) return null;
  const pokemon = {};
  for (const fighter of fighters) pokemon[fighter.instanceId] = fighterVerdicts(framed, playerId, fighter);
  return { ...(reserve ? reserveVerdicts(framed, playerId, reserve) : {}), pokemon };
}
