// Design 089 § D7, applied to the signature specs (design 065): the two rules 089 planned for them
// and left undone. Every signature struck at 1000 or 1100 ms, so a run of legendaries all thumped
// on the same beat; and 46 of 81 ended on the same small five-spike or cross star flare on the
// defender, a flat clip-art star that the game then covers with the TCG Live impact (design 068).
//
// Like motion-variety.mjs, this is a rule applied where the per-type tables are merged: the spec
// files stay as written (the 065 tests that pin them still read them) and what plays is what
// SIGNATURE_SPECS holds. Pure and deterministic: the pick is a hash of the spec id.
import { hashString } from '../hash.mjs';
import { S_CONTACT, TIER_BAND } from '../move-spec.mjs';

/**
 * Where each family lands its hit (ms, inside tier S's [900, 1200]): a body that travels into
 * the defender strikes early, a cast or a beam a little later, a roar or a quake gathers longest.
 */
export const CONTACT_BAND_BY_FAMILY = Object.freeze({
  dash: [900, 980],
  punch: [900, 980],
  slash: [900, 980],
  electric: [960, 1060],
  projectile: [960, 1060],
  splash: [960, 1060],
  wind: [960, 1060],
  burst: [1000, 1120],
  beam: [1000, 1120],
  chime: [1000, 1120],
  ghost: [1000, 1120],
  charge: [1000, 1120],
  roar: [1100, 1200],
  quake: [1100, 1200],
});
const CONTACT_STEP_MS = 10;

/** A star flare starting this close to contact is the hit's dressing (Surging Strikes' strikes run 500 ms ahead). */
const CONTACT_STAR_WINDOW_MS = Object.freeze([-520, 200]);

const clamp = (value, [low, high]) => Math.min(high, Math.max(low, value));

/** The contact time `spec` plays at: its family's band, picked by its id. */
export function spreadContactMs(spec) {
  const band = CONTACT_BAND_BY_FAMILY[spec.family] ?? CONTACT_BAND_BY_FAMILY.burst;
  const steps = Math.floor((band[1] - band[0]) / CONTACT_STEP_MS);
  const picked = band[0] + (hashString(`${spec.id}|contact`) % (steps + 1)) * CONTACT_STEP_MS;
  return clamp(picked, S_CONTACT);
}

/**
 * A time on the old clock → the new one: the build-up stretches or squeezes to the new contact,
 * and everything from contact on keeps its spacing, moved by the difference.
 */
export const warpMs = (ms, fromContact, toContact) => (ms <= fromContact ? (ms * toContact) / fromContact : ms + toContact - fromContact);

/** `spec` struck at `contactMs`: every beat and burst moved with it, the total moved by the difference. */
export function retimed(spec, contactMs) {
  const from = spec.contactMs;
  if (!(from > 0) || contactMs === from) return spec;
  const warp = (ms) => Math.round(warpMs(ms, from, contactMs));
  const durationMs = clamp(spec.durationMs + contactMs - from, TIER_BAND.S);
  return {
    ...spec,
    contactMs,
    durationMs,
    beats: spec.beats.map((beat) => ({ ...beat, at: warp(beat.at), until: Math.min(durationMs, warp(beat.until)) })),
    particles: (spec.particles ?? []).map((burst) => ({ ...burst, at: Math.min(durationMs, warp(burst.at)) })),
  };
}

/** True for a star flare that only dresses the hit on the defender. */
export function isContactStar(beat, contactMs) {
  if (beat?.drawer !== 'starFlare') return false;
  if ((beat.params?.target ?? 'defender') !== 'defender') return false;
  const offset = beat.at - contactMs;
  return offset >= CONTACT_STAR_WINDOW_MS[0] && offset <= CONTACT_STAR_WINDOW_MS[1];
}

/** How long a contact flash that takes a star's place lasts when none was there to keep (ms). */
const FLASH_MS = 180;
const FLASH_PARAMS = Object.freeze({ r0: 0.3, r1: 0.8 });

const onDefender = (beat) => (beat.params?.target ?? 'defender') === 'defender';
const overlaps = (a, b) => a.at < b.until && b.at < a.until;

/**
 * The flash that dresses a hit where a star did: the impact flash already overlapping it (its
 * size and tint), else one in the star's tint. It is the element's own contact style (design 089:
 * a splash, a crack, shards, a bloom…), and the TCG Live impact replaces it in a game, as it does
 * for every move. It stays on the star's layer, so the hit keeps the family — and the sound — the
 * star gave it.
 */
function flashFor(star, kept, contactMs) {
  const length = kept ? kept.until - kept.at : FLASH_MS;
  // A star over the contact frame dresses the hit itself: its flash lands on contact.
  const at = star.at <= contactMs && contactMs < star.until ? contactMs : star.at;
  const tint = star.params?.tint === undefined ? {} : { tint: star.params.tint };
  return { at, until: at + length, layer: star.layer, drawer: 'impactFlash', params: kept ? { ...kept.params } : { ...FLASH_PARAMS, ...tint } };
}

/**
 * `spec` with each contact-dressing star flare turned into its element's contact flash. A star
 * that is the move's own shape is not on the defender at contact: Prismatic Laser's prism on
 * Necrozma, Ice Burn's crystal flower half a second after the hit. Blue Flare's magenta spikes
 * were kept at first as its own and rendered as the same five-point sticker; they go too.
 */
export function withoutContactStars(spec) {
  const stars = spec.beats.filter((beat) => isContactStar(beat, spec.contactMs));
  if (stars.length === 0) return spec;
  const absorbed = new Set();
  const flashes = new Map();
  for (const star of stars) {
    const kept = spec.beats.find((beat) => beat.drawer === 'impactFlash' && onDefender(beat) && !absorbed.has(beat) && overlaps(beat, star));
    if (kept) absorbed.add(kept);
    flashes.set(star, flashFor(star, kept, spec.contactMs));
  }
  const beats = spec.beats.filter((beat) => !absorbed.has(beat)).map((beat) => flashes.get(beat) ?? beat);
  return { ...spec, beats };
}

/** One signature spec as it plays: its stars trimmed, then struck at its family's contact. */
export function signaturePass(spec) {
  if (!spec || spec.tier !== 'S') return spec;
  const trimmed = withoutContactStars(spec);
  const next = retimed(trimmed, spreadContactMs(trimmed));
  return next === spec ? spec : Object.freeze(next);
}

/** A table of signature specs with the pass applied to each. */
export const passedSignatures = (table) => Object.fromEntries(Object.entries(table).map(([id, spec]) => [id, signaturePass(spec)]));
