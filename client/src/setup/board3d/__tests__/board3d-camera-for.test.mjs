// Design 097: which camera relayout() hands the scene — portrait phones always the portrait camera.
import test from 'node:test';
import assert from 'node:assert/strict';

import { getMatLayout } from '../../sizing/mat-layouts.mjs';
import { flatLayout, portraitLayout } from '../board-layout.mjs';
import { cameraFor } from '../board3d.js';

const landscapeParams = { viewportW: 844, viewportH: 390, nearHalf: { w: 844, h: 195 } };
const landscape = flatLayout(getMatLayout('sim'), { w: 844, h: 195 }, { viewport: { w: 844, h: 390 }, hud: 'landscape' });

test('cameraFor: a portrait phone gets the 1:1 portrait camera whatever the stored preset', () => {
  const layout = portraitLayout(getMatLayout('sim'), { w: 390, h: 844 });
  const params = { viewportW: 390, viewportH: 844, nearHalf: layout.half };
  for (const preset of ['tilt12', 'tcgl']) {
    const camera = cameraFor('portrait', preset, params, layout);
    assert.equal(camera.distanceScale, 1);
    assert.deepEqual(camera.target, [0, layout.depth, 0]);
    assert.equal(camera.tiltDeg, 0);
  }
});

test('cameraFor: landscape and desktop follow the preset', () => {
  assert.equal(cameraFor('landscape', 'tcgl', landscapeParams, landscape).fov, 20);
  assert.equal(cameraFor(null, 'tilt12', landscapeParams, landscape).tiltDeg, 12);
  assert.equal(cameraFor('landscape', 'tilt12', landscapeParams, landscape).tiltDeg, 12);
});
