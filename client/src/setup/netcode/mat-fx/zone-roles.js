// Design 094 slice 8: the `zone-roles` scene, when a role-swap Stadium (Distortion World) flips a
// side's roles. The cue itself lives in the three.js board (board3d/zone-role-cue.js), driven by the
// view; a flip's plan holds the sides it flips at what they showed when it was queued (`holdZoneRoles`)
// and, on its turn in the FX queue, plays the world inverting (or righting itself) on them and returns
// the scene's length as its hold. Reduced motion settles the cue at once (no scene); a dropped plan
// releases it (advisory-animations.mjs settleDroppedPlan). No board, nothing to do.
import { getBoardScene } from '../../board3d/board3d.js';

/**
 * Holds the cue of every side `plan` flips, so it does not jump ahead of the scene, and returns the
 * plan with `release` (a snap to the view, for a dropped plan) and the backstop made by `backstopFor`
 * (it releases the cue if the queue stalls before the plan runs). The plan itself when no board runs.
 * @param {{ sides?: { user: string }[] }} plan
 * @param {(fire: () => void) => { cancel: () => void }} backstopFor
 */
export function holdZoneRoles(plan, backstopFor) {
  const scene = getBoardScene();
  if (typeof scene?.holdZoneRoles !== 'function') return plan;
  scene.holdZoneRoles((plan.sides ?? []).map((side) => side.user));
  const release = () => getBoardScene()?.settleZoneRoles?.();
  return { ...plan, release, backstop: backstopFor(release) };
}

/** `zone-roles`: the frames cross between the Active Spot and the Bench row; returns the scene's length. */
export const zoneRoles = (plan) => {
  plan?.backstop?.cancel?.();
  const scene = getBoardScene();
  return typeof scene?.playZoneRoles === 'function' ? scene.playZoneRoles() : 0;
};

/** Reduced motion: the cue lands on the view at once. */
export const zoneRolesStill = (plan) => {
  plan?.backstop?.cancel?.();
  getBoardScene()?.settleZoneRoles?.();
  return 0;
};
