import test from 'node:test';
import assert from 'node:assert/strict';
import { ShapeUtils, Vector2 } from 'three';

import { createGpuCanvas } from '../../../../../board3d/fx/gpu-canvas.mjs';
import { DRAWERS } from '../../move-drawers.js';
import { laneGeometry, localLane } from '../../move-geometry.mjs';
import { withDefaults } from '../../move-spec.mjs';
import { materialFor } from '../../materials/index.js';
import { volumeBeats } from '../_volume-beats.js';

const triangulate = (contour, holes) =>
  ShapeUtils.triangulateShape(
    contour.map((p) => new Vector2(p.x, p.y)),
    holes.map((hole) => hole.map((p) => new Vector2(p.x, p.y)))
  );
const lane = localLane(laneGeometry({ left: 300, top: 400, width: 90, height: 126 }, { left: 300, top: 100, width: 90, height: 126 }), { left: 0, top: 0 });

/** One draw of `drawer` with `params` at `s`, element kits live or not: path vertices and emitted kinds. */
function drawWith(drawer, key, params, s, live) {
  const canvas = createGpuCanvas({ triangulate, debug: () => {} });
  const kinds = [];
  canvas.ctx.fxElements = { live: false, emit: (kind) => (kinds.push(kind), true) };
  canvas.begin({ layer: 'front', z: 3, unit: lane.h, cast: live ? null : {} });
  const material = materialFor(key);
  DRAWERS[drawer].draw(canvas.ctx, lane, s, {
    material,
    materialAt: () => material,
    params: withDefaults(drawer, params),
    elapsedMs: 400,
    time: 0.4,
    seed: 5,
    spec: { contactMs: 500 },
    beatMs: 800,
  });
  return { vertices: canvas.recording().vertexCount, kinds };
}

const CASES = [
  ['ring', 'fairy', { kind: 'face' }, 0.4],
  ['ring', 'ground', { kind: 'floor' }, 0.4],
  ['shockRings', 'fairy', {}, 0.3],
  ['glyph', 'fairy', { kind: 'heart' }, 0.5],
  ['glyph', 'psychic', { kind: 'lattice' }, 0.5],
  ['glyph', 'steel', { kind: 'hex' }, 0.5],
  ['glyph', 'ghost', {}, 0.5],
  ['glyph', 'poison', {}, 0.5],
  ['glyph', 'ground', {}, 0.5],
  ['glyph', 'fighting', {}, 0.6],
  ['glyph', 'steel', {}, 0.5],
  ['terrain', 'ground', { kind: 'crack' }, 0.3],
  ['terrain', 'fire', { kind: 'crack' }, 0.3],
  ['terrain', 'rock', { kind: 'dust' }, 0.5],
  ['smoke', 'fighting', {}, 0.5],
  ['beam', 'steel', { kind: 'solid' }, 0.5],
  ['beam', 'psychic', { kind: 'segmented' }, 0.5],
  ['beam', 'flying', { kind: 'helix' }, 0.5],
  ['beam', 'dragon', { kind: 'widening' }, 0.5],
  ['chain', 'poison', { r: 0.12 }, 0.6],
  ['grip', 'normal', { size: 1.2 }, 0.6],
  ['chiCrescent', 'aura', {}, 0.4],
  ['auroraVeil', 'aurora', {}, 0.5],
  ['stormCloud', 'electric', {}, 0.5],
];

test('design 095: each converted drawer draws lit volumes, no flat paths, while element kits are live', () => {
  for (const [drawer, key, params, s] of CASES) {
    const lit = drawWith(drawer, key, params, s, true);
    assert.equal(lit.vertices, 0, `${drawer} ${key} ${JSON.stringify(params)}: no paths`);
    assert.ok(lit.kinds.length > 0, `${drawer} ${key}: emits`);
    assert.ok(lit.kinds.some((k) => ['tube', 'rod', 'smoke', 'debris', 'plasma', 'sprite', 'lens', 'waterDrop'].includes(k)), `${drawer} ${key}: ${lit.kinds}`);
  }
});

test('design 095: the same drawers keep their canvas drawing in the cast pass and with no GL (edge 5)', () => {
  for (const [drawer, key, params, s] of CASES) {
    const flat = drawWith(drawer, key, params, s, false);
    assert.equal(flat.kinds.length, 0, `${drawer} ${key}: nothing emitted off a lit pass`);
  }
  assert.ok(drawWith('ring', 'fairy', { kind: 'face' }, 0.4, false).vertices > 0);
  assert.ok(drawWith('terrain', 'ground', { kind: 'crack' }, 0.3, false).vertices > 0);
});

test('design 095: fins, ground waves and pulse trains stay with their drawers (they already draw volumes)', () => {
  const { ring, terrain, beam } = volumeBeats.beats;
  const material = materialFor('fire');
  const ctx = { fxElements: { live: true, emit: () => true }, stagePoint: (x, y) => ({ x, y, z: 0 }), stageScale: () => 1 };
  const info = (params) => ({ material, materialAt: () => material, params: withDefaults(params.drawer, params), seed: 1, time: 0, beatMs: 500 });
  assert.equal(ring(ctx, lane, 0.5, info({ drawer: 'ring', kind: 'fins' })), false);
  assert.equal(terrain(ctx, lane, 0.5, info({ drawer: 'terrain', kind: 'wave' })), false);
  assert.equal(terrain(ctx, lane, 0.5, info({ drawer: 'terrain', kind: 'quake' })), false);
  assert.equal(beam(ctx, lane, 0.5, info({ drawer: 'beam', kind: 'pulse-train' })), false);
});

test('design 095: a crack is a recess (a groove rod) and earth cracks carry no glow', () => {
  const canvas = createGpuCanvas({ triangulate, debug: () => {} });
  const emits = [];
  canvas.ctx.fxElements = { live: false, emit: (kind, params) => (emits.push({ kind, params }), true) };
  canvas.begin({ layer: 'back', z: 0.25, unit: lane.h });
  const material = materialFor('ground');
  DRAWERS.terrain.draw(canvas.ctx, lane, 0.3, { material, materialAt: () => material, params: withDefaults('terrain', { kind: 'crack' }), seed: 2, time: 0, beatMs: 600 });
  const rods = emits.filter((e) => e.kind === 'rod');
  assert.ok(rods.length > 0 && rods.every((e) => e.params.groove === true));
  assert.equal(emits.filter((e) => e.kind === 'tube').length, 0, 'ground cracks are dark');
});
