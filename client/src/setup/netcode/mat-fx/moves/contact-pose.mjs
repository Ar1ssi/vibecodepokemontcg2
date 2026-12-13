// Our own hit contact (I324): where the matter a hit throws off is at each moment, in units of
// the contact's size. Pure, so the move drawers, the board's hit scene and the tests agree.
// Stage space: x right, y down the screen, z up off the cloth; headings are stage-plane degrees.

import { normalizeEnergyType } from '../../../../actions/move-card-bundle/energy-token-assets.mjs';
import { TCG_TO_MATERIAL } from './signature/signature-moves.mjs';

const DEG = Math.PI / 180;

/** How a contact scales with the hit: card heights per damage band, less on the Bench, more on weakness. */
export const CONTACT_SIZE = Object.freeze({ Small: 0.85, Medium: 1, Large: 1.25, bench: 0.75, weakness: 1.15 });
/** How long a contact plays (ms) per damage band. */
export const CONTACT_MS = Object.freeze({ Small: 620, Medium: 720, Large: 860 });

/** A repeatable 0–1 number for item `index` of a contact seeded `seed` (salt picks the quantity). */
export function hash01(seed, index, salt = 0) {
  const x = Math.sin((Number(seed) || 0) * 12.9898 + index * 78.233 + salt * 37.719) * 43758.5453;
  return x - Math.floor(x);
}

/**
 * The material a hit lands in: the move scene's own (it announces `contactMaterial`), else the
 * attacker's printed type, else a plain blow.
 */
export function contactMaterialKey(ctx) {
  if (typeof ctx?.contactMaterial === 'string' && ctx.contactMaterial) return ctx.contactMaterial;
  return TCG_TO_MATERIAL[normalizeEnergyType(ctx?.attackerCard?.types?.[0])] ?? 'normal';
}

/** The contact's size in stage px for a card `unit` px tall. */
export function contactSize(band, { unit, bench = false, weakness = false }) {
  const base = CONTACT_SIZE[band] ?? CONTACT_SIZE.Medium;
  return Math.max(0, Number(unit) || 0) * base * (bench ? CONTACT_SIZE.bench : 1) * (weakness ? CONTACT_SIZE.weakness : 1);
}

/** The flash's brightness at contact progress `s`: full at once, gone by a quarter of the way. */
export const flashAt = (s) => (s < 0 || s > 1 ? 0 : Math.max(0, 1 - s / 0.25) ** 2);

/** The light the contact casts at `s`: a hard spike that falls off fast, with a short tail out to 0. */
export const lightAt = (s) => (s < 0 || s > 1 ? 0 : (0.85 * Math.exp(-s * 9) + 0.15 * (1 - s)) * (1 - s));

/**
 * Where piece `index` of a contact is at progress `s`: thrown from the centre (or from `from` sizes
 * out along its heading) along a heading in a cone round `direction` (`spread` degrees wide; 360 =
 * all round), slowed by drag, arcing up by `lift` and falling back under `gravity` (both in sizes).
 * `delay` staggers its start (share of s).
 * @returns {{ x: number, y: number, z: number, headingDeg: number, speed: number, age: number } | null}
 *   offsets in sizes, the heading it travels on the cloth, its speed (sizes per unit s) and its own
 *   progress; null before it starts or once it has landed.
 */
export function flight(s, index, { seed = 0, direction = -90, spread = 360, reach = 0.6, from = 0, drag = 4, lift = 0.3, gravity = 0.6, delay = 0, life = 1, jitter = 0.45 } = {}) {
  const start = delay * hash01(seed, index, 1);
  const age = (s - start) / Math.max(1e-6, life * (0.75 + 0.25 * hash01(seed, index, 2)));
  if (!(age >= 0) || age > 1) return null;
  const headingDeg = direction + (hash01(seed, index, 3) - 0.5) * spread;
  const far = reach * (1 - jitter + jitter * 2 * hash01(seed, index, 4));
  const fall = 1 - Math.exp(-drag);
  const along = from + (far * (1 - Math.exp(-drag * age))) / fall;
  const speed = (far * drag * Math.exp(-drag * age)) / fall;
  const up = lift * (0.5 + hash01(seed, index, 5));
  const z = Math.max(0, up * 4 * age - gravity * 4 * age * age + up * 0.15);
  const h = headingDeg * DEG;
  return { x: Math.cos(h) * along, y: Math.sin(h) * along, z, headingDeg, speed, age };
}
