// The damage an attack of the Active Pokémon would do to the opponent's Active right now, read the
// way the attack phase reads it (attack-effect.mjs): parseAttackDamage on the server's own board
// counts, then defendingPokemonDamage. The client's damage tab shows this instead of re-deriving it
// from the public board, which lacks Abilities' bonuses, prize counts, turn bonuses and the rest.
// Read-only: nothing here flips a coin, asks a choice or writes to the state.
import { parseAttackDamage } from '../rules/damage-parser.mjs';
import { buildServerAttackContext } from '../rules/attack-damage-context.mjs';
import { turnDamageBonusAfterWR } from '../rules/turn-damage-bonus.mjs';
import { attackViewFor, withSelfNamedAttack } from './attack.mjs';
import { defendingPokemonDamage } from './attack-damage.mjs';
import { inPlayView, rootsIn } from './shared.mjs';

// The attack phase counts this use before it reads "for each time this Pokémon used …" (Rolling
// Tackle); the preview runs before the use, so it counts it here.
const withThisUse = (attacker, attackName) => ({
  ...attacker,
  attackUses: { ...(attacker.attackUses || {}), [attackName]: (attacker.attackUses?.[attackName] || 0) + 1 },
});

/**
 * @param {object} state GameState
 * @param {string} playerId the attacking player
 * @param {number} attackIndex the server's attackIndex (printed, then extras)
 * @returns {null | { resolved: boolean, base: number, total?: number, multiplier?: number,
 *   flat?: number, resistance?: number, prevented?: boolean }}
 *   `base` is the attack's own damage after its text (before Weakness and Resistance). `resolved`
 *   false: it hangs on a coin, a choice or a cost paid during the attack, so the tab keeps the
 *   printed label. The W/R fields are absent when the opponent has no Active Pokémon.
 */
export function attackDamagePreview(state, playerId, attackIndex) {
  const attacker = rootsIn(state.players?.[playerId]?.zones?.active)[0];
  if (!attacker) return null;
  const attackerView = attackViewFor(state, attacker);
  const printed = attackerView?.attacks?.[attackIndex];
  if (!printed) return null;
  const { attack } = withSelfNamedAttack({ attacker, attackerView, attack: printed });

  const defenderPlayerId = Object.keys(state.players || {}).find((id) => id !== playerId);
  const defender = rootsIn(state.players?.[defenderPlayerId]?.zones?.active)[0] || null;
  const defenderView = defender ? inPlayView(state, defender) : null;

  const parsed = parseAttackDamage(
    attack,
    attackerView,
    defenderView || {},
    buildServerAttackContext(state, {
      attackerPlayerId: playerId,
      defenderPlayerId,
      attacker: withThisUse(attacker, attack.name),
      defender,
      attackerView,
      attack,
      defenderView,
    })
  );
  const resolved = Boolean(parsed.resolved);
  const base = Number(parsed.total) || 0;
  if (!resolved || !defender) return { resolved, base };

  const effectiveAttack = base !== parsed.base ? { ...attack, damage: base } : attack;
  const { result, abilityReads, attackerView: hitterView } = defendingPokemonDamage(state, {
    playerId,
    defenderPlayerId,
    attacker,
    defender,
    attack: effectiveAttack,
  });
  let total = result.total;
  // Misty: +N after Weakness and Resistance to an attack that does damage (attack-effect.mjs).
  const afterWr = turnDamageBonusAfterWR(state.players[playerId]?.flags?.turnDamageBonuses, hitterView);
  if (afterWr > 0 && total > 0 && !abilityReads.ignoresAttackerBoosts) total += afterWr;
  return {
    resolved,
    base,
    total,
    multiplier: result.multiplier,
    flat: result.flat,
    resistance: result.resistance,
    prevented: Boolean(result.prevented),
  };
}
