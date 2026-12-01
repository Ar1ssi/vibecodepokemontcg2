// Design 089 § D7 on the signature specs: contact times spread by family, and a star flare on the
// defender kept only where it is the move's own shape.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { S_CONTACT, deriveFamily, validateSpec } from '../../move-spec.mjs';
import { withoutImpactBeats } from '../../../impact/impact-select.mjs';
import {
  CONTACT_BAND_BY_FAMILY,
  isContactStar,
  retimed,
  signaturePass,
  spreadContactMs,
  warpMs,
  withoutContactStars,
} from '../signature-pass.mjs';
import { SIGNATURE_SPECS } from '../specs/index.mjs';
import { FIRE_SIGNATURE_SPECS } from '../specs/fire.mjs';
import { WATER_SIGNATURE_SPECS } from '../specs/water.mjs';
import { ELECTRIC_SIGNATURE_SPECS } from '../specs/electric.mjs';
import { PSYCHIC_SIGNATURE_SPECS } from '../specs/psychic.mjs';

const WRITTEN = { ...FIRE_SIGNATURE_SPECS, ...WATER_SIGNATURE_SPECS, ...ELECTRIC_SIGNATURE_SPECS, ...PSYCHIC_SIGNATURE_SPECS };

test('the signatures no longer all strike on one beat', () => {
  const contacts = Object.values(SIGNATURE_SPECS).map((spec) => spec.contactMs);
  const counts = new Map();
  for (const ms of contacts) counts.set(ms, (counts.get(ms) || 0) + 1);
  // As written, 54 of 81 struck at 1000 ms and 22 at 1100.
  assert.ok(Math.max(...counts.values()) / contacts.length <= 0.15, `the most shared contact holds ${Math.max(...counts.values())}`);
  assert.ok(counts.size >= 15, `${counts.size} contact times`);
  for (const ms of contacts) assert.ok(ms >= S_CONTACT[0] && ms <= S_CONTACT[1], `${ms} inside tier S`);
});

test('a body that travels into the defender strikes before a roar or a quake gathers', () => {
  for (const spec of Object.values(SIGNATURE_SPECS)) {
    const band = CONTACT_BAND_BY_FAMILY[spec.family];
    assert.ok(band, `${spec.id}: ${spec.family} has a band`);
    assert.ok(spec.contactMs >= band[0] && spec.contactMs <= band[1], `${spec.id}: ${spec.contactMs} in ${band}`);
  }
  const mean = (family) => {
    const own = Object.values(SIGNATURE_SPECS).filter((spec) => spec.family === family);
    return own.reduce((sum, spec) => sum + spec.contactMs, 0) / own.length;
  };
  assert.ok(mean('dash') < mean('burst') && mean('burst') < mean('roar'));
  assert.equal(spreadContactMs(WRITTEN['blue-flare']), spreadContactMs(WRITTEN['blue-flare']), 'the same on both clients');
});

test('retiming stretches the build-up to the new contact and moves the rest with it', () => {
  assert.equal(warpMs(500, 1000, 900), 450);
  assert.equal(warpMs(1000, 1000, 900), 900);
  assert.equal(warpMs(1400, 1000, 900), 1300);
  const written = WRITTEN['bolt-strike'];
  const played = retimed(written, 940);
  assert.equal(played.contactMs, 940);
  assert.equal(played.durationMs, written.durationMs + 940 - written.contactMs);
  // Bolt Strike's sphere lands on contact as written (065 Deviations, slice 7); it still does.
  const landing = (spec) => spec.beats.find((beat) => beat.drawer === 'projectile');
  assert.equal(landing(written).until, written.contactMs);
  assert.equal(landing(played).until, 940);
  assert.equal(retimed(written, written.contactMs), written);
  for (const burst of played.particles) assert.ok(burst.at <= played.durationMs);
});

test('every played signature is valid and keeps the family — and the hit sound — it was written with', () => {
  for (const [id, spec] of Object.entries(SIGNATURE_SPECS)) {
    assert.deepEqual(validateSpec(spec), [], id);
    assert.equal(deriveFamily(spec), spec.family, id);
  }
});

test('a contact star on the defender becomes the element’s contact flash; a star of the move’s own stays', () => {
  const stars = (spec) => spec.beats.filter((beat) => beat.drawer === 'starFlare');
  const written = Object.values({ ...WRITTEN }).filter((spec) => stars(spec).length > 0);
  assert.ok(written.length >= 15, 'the written tables carry stars');
  const left = Object.values(SIGNATURE_SPECS).filter((spec) => stars(spec).length > 0).map((spec) => spec.id);
  assert.deepEqual(left.sort(), ['ice-burn', 'prismatic-laser']);
  // Prismatic Laser's star is the prism on Necrozma, Ice Burn's late one the crystal flower.
  assert.ok(stars(SIGNATURE_SPECS['prismatic-laser']).every((beat) => beat.params.target === 'attacker'));
  assert.ok(stars(SIGNATURE_SPECS['ice-burn']).every((beat) => beat.at > SIGNATURE_SPECS['ice-burn'].contactMs + 200));
});

test('the flash that takes a star’s place absorbs the flash already there: one flash per hit', () => {
  const spec = WRITTEN['surging-strikes'];
  const trimmed = withoutContactStars(spec);
  const flashes = trimmed.beats.filter((beat) => beat.drawer === 'impactFlash');
  // Three strikes: two before contact, one on it (which absorbs the written flash at contact).
  assert.equal(flashes.length, 3);
  assert.deepEqual(flashes.map((beat) => beat.at), [500, 700, spec.contactMs]);
  // In a game the TCG Live impact replaces the one on contact; the earlier strikes keep theirs.
  const played = withoutImpactBeats(trimmed);
  assert.deepEqual(played.beats.filter((beat) => beat.drawer === 'impactFlash').map((beat) => beat.at), [500, 700]);
});

test('the rule reads a star by where and when it lands', () => {
  const star = (at, target) => ({ at, until: at + 300, layer: 'front', drawer: 'starFlare', params: target ? { target } : {} });
  assert.ok(isContactStar(star(1000), 1000));
  assert.ok(isContactStar(star(480, 'defender'), 1000), 'a strike ahead of contact');
  assert.ok(!isContactStar(star(1000, 'attacker'), 1000), 'a star on the attacker is its own shape');
  assert.ok(!isContactStar(star(1500), 1000), 'a payoff after the hit');
  assert.ok(!isContactStar({ ...star(1000), drawer: 'impactFlash' }, 1000));
  const unchanged = { id: 'x', contactMs: 1000, beats: [star(1000, 'attacker')] };
  assert.equal(withoutContactStars(unchanged), unchanged);
});

test('only tier S specs pass through; the pass is idempotent on its own output', () => {
  assert.equal(signaturePass(null), null);
  const generic = { id: 'x', tier: 3, contactMs: 700, beats: [] };
  assert.equal(signaturePass(generic), generic);
  for (const spec of Object.values(SIGNATURE_SPECS)) {
    assert.equal(signaturePass(spec).contactMs, spec.contactMs, `${spec.id} keeps its contact`);
  }
});
