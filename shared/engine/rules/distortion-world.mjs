// customhb Distortion World (set.json record customhb-1268, from cardback). While it is in play each
// player's Bench is treated as their Active Spot and the Active Spot as their Bench: only Benched
// Pokémon attack, and they attack the opponent's Benched Pokémon (Weakness and Resistance apply).
// On play a player with 1 Pokémon in play moves it to the Bench; when it leaves play a player with an
// empty Active Spot moves 1 of their Pokémon there.
import { isRoot } from '../pokemon-in-play.mjs';
import { moveStackBetweenZones } from '../state.mjs';

const DISTORTION_WORLD = 'distortion world';

function isDistortionWorld(card) {
  return String(card?.name || '').toLowerCase().replace(/[‘’]/g, "'").trim() === DISTORTION_WORLD;
}

/** True while a Distortion World is the Stadium in play. */
export function distortionWorldInPlay(state) {
  const stadium = state?.stadium?.card || state?.stadium;
  return Boolean(stadium) && isDistortionWorld(stadium);
}

/** The Benched Pokémon (stack roots) of a player: attackers and targets under Distortion World. */
export function distortionBenchRoots(state, playerId) {
  return (state?.players?.[playerId]?.zones?.bench || []).filter(isRoot);
}

/**
 * Command-tail settle: the two edges of Distortion World's text. `draft.distortionWorldActive`
 * remembers that the play edge ran, so each edge fires once however the Stadium came or went
 * (played, replaced, discarded by an effect).
 */
export function settleDistortionWorld(draft, { events }) {
  const inPlay = distortionWorldInPlay(draft);
  if (inPlay === Boolean(draft.distortionWorldActive)) return;
  if (inPlay) {
    draft.distortionWorldActive = true;
    for (const [playerId, player] of Object.entries(draft.players || {})) {
      const zones = player?.zones;
      const roots = [...(zones?.active || []), ...(zones?.bench || [])].filter(isRoot);
      const lone = roots.length === 1 && (zones.active || []).includes(roots[0]) ? roots[0] : null;
      if (!lone) continue;
      moveStackBetweenZones(zones.active, zones.bench, lone.instanceId);
      events.push({ type: 'cardMoved', instanceId: lone.instanceId, from: 'active', to: 'bench', playerId });
    }
    return;
  }
  delete draft.distortionWorldActive;
  for (const player of Object.values(draft.players || {})) {
    const zones = player?.zones;
    const emptyActive = !(zones?.active || []).some(isRoot);
    if (emptyActive && (zones?.bench || []).some(isRoot)) player.promotionPending = 'distortionWorld';
  }
}
