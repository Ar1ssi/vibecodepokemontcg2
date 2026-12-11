import test from 'node:test';
import assert from 'node:assert/strict';

import {
  LIT_FLOOR,
  MAX_LIGHTS,
  RELIGHT_FRAGMENT,
  SHADOW,
  dimAt,
  keepStrongest,
  lightAt,
  lightFalloff,
  lightWeight,
  normalizeDim,
  normalizeLight,
  normalizeOccluder,
  relitColour,
  relitRollOff,
  shadowed,
  stagePointOnTable,
} from '../fx-light.mjs';
import { ELEMENT_KINDS, ELEMENT_SAMPLES } from '../index.js';

const close = (a, b, eps = 1e-9) => assert.ok(Math.abs(a - b) <= eps, `${a} ≈ ${b}`);
const card = (cx, cy, w = 100, h = 140) => [
  { x: cx - w / 2, y: cy - h / 2 },
  { x: cx + w / 2, y: cy - h / 2 },
  { x: cx + w / 2, y: cy + h / 2 },
  { x: cx - w / 2, y: cy + h / 2 },
];

test('normalize rejects malformed lights, dims and occluders (edge 2)', () => {
  assert.equal(normalizeLight(null), null);
  assert.equal(normalizeLight({ at: { x: 0, y: 0 }, rgb: [1, 1, 1], radius: 0 }), null);
  assert.equal(normalizeLight({ at: { x: NaN, y: 0 }, rgb: [1, 1, 1], radius: 10 }), null);
  assert.equal(normalizeLight({ at: { x: 0, y: 0 }, rgb: [1, NaN, 1], radius: 10 }), null);
  assert.equal(normalizeLight({ at: { x: 0, y: 0 }, rgb: [0, 0, 0], radius: 10 }), null, 'a black light lights nothing');
  assert.deepEqual(normalizeLight({ at: { x: 1, y: 2, z: 3 }, rgb: [2, 1, 0.5], radius: 50 }), { at: { x: 1, y: 2, z: 3 }, rgb: [2, 1, 0.5], radius: 50 });
  assert.equal(normalizeDim({ at: { x: 0, y: 0 }, radius: 10, amount: 0 }), null);
  assert.deepEqual(normalizeDim({ at: { x: 0, y: 0 }, radius: 10, amount: 2, tint: [2, -1, 0.5] }).tint, [1, 0, 0.5]);
  assert.equal(normalizeOccluder({ corners: card(0, 0).slice(0, 3), z: 4 }), null);
  assert.equal(normalizeOccluder({ corners: [...card(0, 0).slice(0, 3), { x: NaN, y: 0 }], z: 4 }), null);
  assert.equal(normalizeOccluder({ corners: card(0, 0), z: -3 }).z, 0);
});

test('keepStrongest keeps the cap heaviest in emit order (edges 3, 4)', () => {
  const lights = Array.from({ length: MAX_LIGHTS + 1 }, (_, i) => ({ id: i, rgb: [i === 3 ? 0.1 : 1 + i, 0, 0] }));
  const kept = keepStrongest(lights, MAX_LIGHTS, lightWeight);
  assert.equal(kept.length, MAX_LIGHTS);
  assert.ok(!kept.some((light) => light.id === 3), 'the weakest goes');
  assert.deepEqual(
    kept.map((light) => light.id),
    lights.filter((light) => light.id !== 3).map((light) => light.id)
  );
  assert.equal(keepStrongest([], 4, lightWeight).length, 0);
});

test('lightFalloff: 1 at the light, half-ish at a quarter, 0 at and past the radius', () => {
  close(lightFalloff(0, 100), 1);
  assert.equal(lightFalloff(100, 100), 0);
  assert.equal(lightFalloff(150, 100), 0);
  assert.ok(lightFalloff(25, 100) > 0.45 && lightFalloff(25, 100) < 0.52);
  assert.equal(lightFalloff(10, 0), 0);
});

test('relitRollOff keeps hue: a white card under gold light turns gold-white, never a clipped slab (edge 6)', () => {
  const lit = relitColour([1, 1, 1], { x: 0, y: 0 }, { lights: [{ at: { x: 0, y: 0, z: 40 }, rgb: [1.2, 0.9, 0.2], radius: 400 }] });
  close(Math.max(...lit), 1);
  assert.ok(lit[2] < 0.9, `blue drops under gold light: ${lit}`);
  assert.ok(lit[1] < 1 && lit[1] > lit[2]);
  assert.deepEqual(relitRollOff([0.4, 0.5, 0.6]), [0.4, 0.5, 0.6], 'in range: unchanged');
  const huge = relitRollOff([50, 10, 0]);
  assert.ok(huge[2] > 0 && huge[2] < 0.4, 'leans to white only as tone allows');
});

test('no light, no dim: the board is unchanged (edge 1)', () => {
  assert.deepEqual(relitColour([0.2, 0.4, 0.6], { x: 10, y: 20 }), [0.2, 0.4, 0.6]);
});

test('a near-black cloth still takes a visible pool: the albedo floor', () => {
  const light = { at: { x: 0, y: 0, z: 50 }, rgb: [2, 1.6, 0.3], radius: 400 };
  const lit = relitColour([0.01, 0.01, 0.01], { x: 0, y: 0 }, { lights: [light] });
  assert.ok(lit[0] > 0.01 + LIT_FLOOR * 1.5, `gold reaches the cloth: ${lit}`);
  assert.ok(lit[0] > lit[2]);
});

test('dims darken toward their tint, fully inside half the radius, none past it', () => {
  const dim = normalizeDim({ at: { x: 0, y: 0 }, radius: 100, amount: 0.5, tint: [0.2, 0.2, 0.4] });
  assert.deepEqual(dimAt({ x: 20, y: 0 }, [dim]), [0.6, 0.6, 0.7]);
  assert.deepEqual(dimAt({ x: 120, y: 0 }, [dim]), [1, 1, 1]);
  // A spotlight: with `inner`, the middle stays lit and the ring round it darkens.
  const ring = normalizeDim({ at: { x: 0, y: 0 }, radius: 160, inner: 55, amount: 0.5, tint: [0.2, 0.2, 0.4] });
  assert.deepEqual(dimAt({ x: 30, y: 0 }, [ring]), [1, 1, 1]);
  const peak = ring.inner + 0.45 * (ring.radius - ring.inner);
  assert.deepEqual(dimAt({ x: peak, y: 0 }, [ring]), [0.6, 0.6, 0.7]);
});

test('lambert: a light low on the table lights less straight under it than one overhead', () => {
  const p = { x: 100, y: 0 };
  const low = lightAt(p, [{ at: { x: 0, y: 0, z: 10 }, rgb: [1, 1, 1], radius: 500 }])[0];
  const high = lightAt(p, [{ at: { x: 0, y: 0, z: 100 }, rgb: [1, 1, 1], radius: 500 }])[0];
  assert.ok(high > low);
});

test('a lifted card shadows the cloth beyond it, not its own face (edge 14)', () => {
  const light = { at: { x: 0, y: -200, z: 200 }, rgb: [1, 1, 1], radius: 2000 };
  const occluder = normalizeOccluder({ corners: card(0, 0), z: 40 });
  // Beyond the card, away from the light: the ray to the light crosses the card at z 40.
  assert.equal(shadowed({ x: 0, y: 100 }, light, occluder), true);
  assert.equal(shadowed({ x: 0, y: 20 }, light, occluder), false, 'the card face itself stays lit');
  assert.equal(shadowed({ x: 300, y: 100 }, light, occluder), false, 'beside it: lit');
  const resting = normalizeOccluder({ corners: card(0, 0), z: 0 });
  assert.equal(shadowed({ x: 0, y: 100 }, light, resting), false, 'a card on the cloth casts no shadow from above');
  const lit = lightAt({ x: 0, y: 100 }, [light])[0];
  close(lightAt({ x: 0, y: 100 }, [light], [occluder])[0], lit * SHADOW.keep);
});

test('stagePointOnTable: the ray meets z 0; parallel or behind the eye → null (edge 7)', () => {
  assert.deepEqual(stagePointOnTable({ x: 0, y: 0, z: 100 }, { x: 10, y: 20, z: -100 }), { x: 5, y: 10, z: 0 });
  assert.equal(stagePointOnTable({ x: 0, y: 0, z: 5 }, { x: 10, y: 0, z: 5 }), null);
  assert.equal(stagePointOnTable({ x: 0, y: 0, z: 5 }, { x: 10, y: 0, z: 10 }), null);
});

test('the shader mirrors the maths: caps, falloff and the roll-off are in it', () => {
  assert.match(RELIGHT_FRAGMENT, new RegExp(`uLights\\[${MAX_LIGHTS}\\]`));
  assert.match(RELIGHT_FRAGMENT, /1\.0 \+ 16\.0 \* k \* k/);
  assert.match(RELIGHT_FRAGMENT, /relitRollOff\(colour\)/);
  assert.match(RELIGHT_FRAGMENT, /out vec4 outColor/);
  assert.doesNotMatch(RELIGHT_FRAGMENT, /gl_FragColor/);
});

test('the collectors are element kinds with samples, and keep their caps at finish', () => {
  for (const name of ['light', 'dim', 'occluder']) {
    assert.equal(typeof ELEMENT_KINDS[name], 'function');
    assert.ok(ELEMENT_SAMPLES[name]().length > 0);
  }
  const three = { Group: class { constructor() { this.name = ''; } } };
  const light = ELEMENT_KINDS.light({ three });
  light.begin();
  assert.equal(light.needsBoard(), false, 'empty: no board copy (edge 1)');
  assert.equal(light.push({ at: { x: 0, y: 0 }, rgb: [1, 1, 1], radius: 0 }), false);
  for (let i = 0; i < MAX_LIGHTS + 3; i += 1) light.push({ at: { x: i, y: 0, z: 10 }, rgb: [1 + i, 0, 0], radius: 50 });
  assert.equal(light.needsBoard(), true);
  light.finish();
  assert.equal(light.collected().length, MAX_LIGHTS);
  assert.equal(light.collected()[0].at.x, 3, 'the three weakest go');
  const occluder = ELEMENT_KINDS.occluder({ three });
  occluder.begin();
  occluder.push(ELEMENT_SAMPLES.occluder()[0]);
  assert.equal(occluder.needsBoard(), false, 'an occluder alone lights nothing');
});
