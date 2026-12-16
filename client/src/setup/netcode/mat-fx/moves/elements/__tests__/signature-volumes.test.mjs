// The signature pass (design 089 § D7): the drawers signature moves lean on draw lit volumes on
// the GPU canvas, not flat canvas shapes — tongues of the kits that had none, domes and portals,
// lightning of any type, terrain waves.
import test from 'node:test';
import assert from 'node:assert/strict';
import { ShapeUtils, Vector2 } from 'three';

import { createGpuCanvas } from '../../../../../board3d/fx/gpu-canvas.mjs';
import { DRAWERS } from '../../move-drawers.js';
import { laneGeometry, localLane } from '../../move-geometry.mjs';
import { materialFor } from '../../materials/index.js';

const triangulate = (contour, holes) =>
  ShapeUtils.triangulateShape(
    contour.map((p) => new Vector2(p.x, p.y)),
    holes.map((hole) => hole.map((p) => new Vector2(p.x, p.y)))
  );

const CARD = 100;
const live = () => {
  const canvas = createGpuCanvas({ triangulate, debug: () => {} });
  const emits = [];
  canvas.ctx.fxElements = { live: false, emit: (kind, params) => (emits.push({ kind, params }), true) };
  canvas.begin({ layer: 'front', z: 3, unit: CARD });
  return { ctx: canvas.ctx, emits };
};
const lane = localLane(laneGeometry({ left: 0, top: 300, width: 90, height: 126 }, { left: 0, top: 0, width: 90, height: 126 }), { left: 0, top: 0 });
const info = (key, params = {}) => {
  const material = materialFor(key);
  return { material, materialAt: () => material, params, elapsedMs: 700, beatMs: 1000, time: 0.7, seed: 4, spec: {} };
};
const kinds = (emits) => new Set(emits.map((e) => e.kind));
const tongue = { x: 0, y: 0, angleDeg: -90, length: 60, width: 12, time: 0.3, seed: 2 };

test('psychic, fairy and stellar tongues are streaks of light, brightest at the root', () => {
  for (const key of ['psychic', 'fairy', 'stellar']) {
    const { ctx, emits } = live();
    materialFor(key).tongue(ctx, tongue, { alpha: 1, hot: 1 });
    assert.deepEqual([...kinds(emits)], ['sprite'], key);
    const streak = emits.find((e) => e.params.texture === 'TEX_VFX_Trail_Soft.webp');
    assert.ok(streak, `${key}: a soft streak`);
    assert.ok(Number.isFinite(streak.params.alignDeg) && streak.params.aspect < 1, `${key}: laid along the tongue`);
  }
});

test('ghost and dark tongues are wisps of their smoke', () => {
  for (const key of ['ghost', 'dark']) {
    const { ctx, emits } = live();
    materialFor(key).tongue(ctx, tongue, { alpha: 1 });
    const puffs = emits.filter((e) => e.kind === 'smoke');
    assert.equal(puffs.length, 3, key);
    assert.ok(puffs[0].params.radius > puffs[2].params.radius, `${key}: thick at the root, thin at the tip`);
  }
});

test('a star flare of a fairy move is light, not a filled star', () => {
  const { ctx, emits } = live();
  DRAWERS.starFlare.draw(ctx, lane, 0.4, info('fairy', { arms: 'cross', size: 0.5, width: 0.3, core: 0.2, grow: 0.1 }));
  assert.ok(emits.filter((e) => e.params.texture === 'TEX_VFX_Trail_Soft.webp').length >= 4);
});

test('lightning of any type is the shader bolt in its own palette', () => {
  for (const key of ['fairy', 'dragon', 'fighting', 'electric']) {
    const { ctx, emits } = live();
    DRAWERS.bolt.draw(ctx, lane, 0.5, info(key, { from: 'sky', segments: 8, branches: 1 }));
    assert.ok(emits.some((e) => e.kind === 'bolt'), key);
  }
});

test('a dome or sphere is a lit shell no wider than its card; dark ones hold ink', () => {
  const shell = (key, params) => {
    const { ctx, emits } = live();
    DRAWERS.shade.draw(ctx, lane, 0.5, info(key, { r: 1.6, fillAlpha: 0.5, ...params }));
    return emits;
  };
  const fairy = shell('fairy', { kind: 'sphere' });
  const plasma = fairy.find((e) => e.kind === 'plasma');
  assert.ok(plasma, 'a shell');
  assert.equal(plasma.params.arcs, 0);
  assert.ok(plasma.params.radius <= CARD * 0.72 + 1e-9, `radius ${plasma.params.radius}`);
  assert.ok(!kinds(fairy).has('smoke'), 'light inside a fairy dome');
  const dark = shell('dark', { kind: 'dome' });
  assert.ok(kinds(dark).has('smoke') && kinds(dark).has('plasma'), 'ink under a lit shell');
});

test('a portal is a rift of smoke; a shadow giant a column of it with lit eyes; a 092 bubble a sphere of energy', () => {
  const draw = (key, params) => {
    const { ctx, emits } = live();
    DRAWERS.shade.draw(ctx, lane, 0.5, info(key, params));
    return emits;
  };
  assert.ok(kinds(draw('psychic', { kind: 'disc' })).has('smoke'));
  const giant = draw('ghost', { kind: 'giant', eyes: true });
  assert.equal(giant.filter((e) => e.kind === 'smoke').length, 5);
  assert.equal(giant.filter((e) => e.kind === 'sprite').length, 2);
  // Design 095: the bubble was the one shade left on the canvas; it is a lit sphere of energy now.
  const bubble = draw('ground', { kind: 'bubble' });
  assert.ok(bubble.length > 0 && bubble.every((e) => ['plasma', 'sprite', 'smoke', 'light'].includes(e.kind)), bubble.map((e) => e.kind).join(' '));
});

test('a terrain wave throws up dust along its front instead of a ring on the cloth', () => {
  const { ctx, emits } = live();
  DRAWERS.terrain.draw(ctx, lane, 0.3, info('ground', { kind: 'wave', radius: 1.6 }));
  const puffs = emits.filter((e) => e.kind === 'smoke');
  assert.ok(puffs.length >= 12, `${puffs.length} puffs`);
});
