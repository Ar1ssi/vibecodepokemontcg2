// I324: a hit on the 3D board is our own contact (`moves/elements/_contact.js`): the struck card
// throws off its attacker's matter and lights the board round it, in the material's contact style.
// It takes the place of TCG Live's impact prefab (design 068), whose flat glow squares and
// saturated disks read as rectangles over the board.
import { getBoardScene } from '../../board3d/board3d.js';
import { LAYER_Z } from '../../board3d/fx/fx-stage.mjs';
import { fxDisabled } from '../../image-logic/mat-fx.mjs';
import { playStageFx, stageCard } from './board-fx.js';
import { impactSizeFor } from './impact/impact-select.mjs';
import { materialFor } from './moves/materials/index.js';
import { CONTACT_MS, contactSize } from './moves/contact-pose.mjs';
import { emitContact } from './moves/elements/_contact.js';
import { CONTACT_STYLE } from './moves/elements/_shared-beats.js';

/**
 * Plays the contact of a hit for `amount` damage on the card drawn as `cardId`, in the material
 * `materialKey`, thrown along `direction` (stage degrees). False when no board scene draws that
 * card or effects are off; the caller then shows the page-overlay hit.
 */
export function playHitInScene({ cardId, materialKey, amount, bench = false, weakness = false, direction = -90, seed = 0, scene = getBoardScene() }) {
  if (!scene?.fx || fxDisabled()) return false;
  const card = stageCard(scene, cardId);
  if (!card) return false;
  const band = impactSizeFor(amount);
  const ms = CONTACT_MS[band];
  const size = contactSize(band, { unit: card.h, bench, weakness });
  const material = materialFor(materialKey);
  const style = Object.hasOwn(CONTACT_STYLE, material.key) ? CONTACT_STYLE[material.key] : 'spike';
  const at = { x: card.x, y: card.y, z: card.z };
  return playStageFx(scene, {
    ms,
    unit: card.h,
    seed,
    draw({ top }, t, elapsed) {
      top(Math.max(LAYER_Z.top, card.z), (ctx) => {
        emitContact(ctx, { at, size, s: t, palette: material.palette, style, key: material.key, seed, direction, time: elapsed / 1000 });
      });
    },
  });
}
