import test from 'node:test';
import assert from 'node:assert/strict';
import { ShapeUtils, Vector2 } from 'three';

import { createGpuCanvas } from '../../../../../board3d/fx/gpu-canvas.mjs';
import { DRAWERS } from '../../move-drawers.js';
import { laneGeometry, localLane } from '../../move-geometry.mjs';
import { materialFor } from '../../materials/index.js';
import { UNITS } from '../../materials/_units.js';
import { UNIT_VOLUME_NAMES, emitUnitVolume } from '../_volumes.js';

const triangulate = (contour, holes) =>
  ShapeUtils.triangulateShape(
    contour.map((p) => new Vector2(p.x, p.y)),
    holes.map((hole) => hole.map((p) => new Vector2(p.x, p.y)))
  );

const live = () => {
  const canvas = createGpuCanvas({ triangulate, debug: () => {} });
  const emits = [];
  canvas.ctx.fxElements = { live: false, emit: (kind, params) => (emits.push({ kind, params }), true) };
  canvas.begin({ layer: 'front', z: 3, unit: 100 });
  return { canvas, ctx: canvas.ctx, emits };
};

test('design 095: every unit with a volume form is built from lit volumes, never paths', () => {
  const palette = materialFor('steel').palette;
  for (const unit of UNIT_VOLUME_NAMES) {
    assert.ok(Object.hasOwn(UNITS, unit), `${unit} is a design 065/092 unit`);
    const { canvas, ctx, emits } = live();
    assert.equal(emitUnitVolume(ctx, unit, { x: 0, y: 0, r: 20, headingDeg: 30, time: 0.4, seed: 2, alpha: 0.9 }, palette, 0.3), true);
    assert.equal(canvas.recording().vertexCount, 0, `${unit}: no flat paths`);
    assert.ok(emits.length > 0, `${unit}: emits volumes`);
    assert.ok(emits.every((e) => ['tube', 'rod', 'debris', 'sprite', 'light'].includes(e.kind)), `${unit}: ${emits.map((e) => e.kind)}`);
  }
  const { ctx } = live();
  assert.equal(emitUnitVolume(ctx, 'wheel', { x: 0, y: 0, r: 10, alpha: 1 }, palette), false, 'no volume form: the canvas unit draws');
});

test('design 095: a volley of units draws no flat paths while element kits are live, and the canvas units otherwise', () => {
  const lane = localLane(laneGeometry({ left: 0, top: 300, width: 90, height: 126 }, { left: 0, top: 0, width: 90, height: 126 }), { left: 0, top: 0 });
  const material = materialFor('rock');
  const info = { material, materialAt: () => material, params: { unit: 'facet', count: 4 }, elapsedMs: 300, time: 0.3, seed: 3, spec: {}, beatMs: 600 };
  const lit = live();
  DRAWERS.volley.draw(lit.ctx, lane, 0.5, info);
  assert.equal(lit.canvas.recording().vertexCount, 0);
  assert.ok(lit.emits.some((e) => e.kind === 'debris'));
  const flat = createGpuCanvas({ triangulate, debug: () => {} });
  flat.begin({ layer: 'front', z: 3, unit: 100 });
  DRAWERS.volley.draw(flat.ctx, lane, 0.5, info);
  assert.ok(flat.recording().vertexCount > 0);
});

test('design 095: grass and petal seeds and halos, and a stone kit halo, are lit volumes', () => {
  for (const key of ['grass', 'petal']) {
    const { canvas, ctx, emits } = live();
    const kit = materialFor(key);
    kit.projectile(ctx, { x: 0, y: 0, r: 12, headingDeg: 0, time: 0.2, seed: 1, alpha: 1 });
    kit.body(ctx, 0, 0, 10, 1, 1);
    kit.glow(ctx, 0, 0, 10, 1);
    assert.equal(canvas.recording().vertexCount, 0, key);
    assert.ok(emits.some((e) => e.kind === 'plasma') && emits.some((e) => e.kind === 'sprite'), key);
  }
  const { canvas, ctx, emits } = live();
  materialFor('rock').glow(ctx, 0, 0, 10, 1);
  assert.equal(canvas.recording().vertexCount, 0);
  assert.equal(emits[0].kind, 'sprite');
});
