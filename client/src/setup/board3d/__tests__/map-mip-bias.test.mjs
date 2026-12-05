import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from '../../../vendor/three/three.module.min.js';
import { OVERLAY_MIP_BIAS, withMapMipBias } from '../map-mip-bias.mjs';

test('withMapMipBias: the vendored three map chunk samples the map at the bias', () => {
  const shader = 'void main() {\n#include <map_fragment>\n}';
  const out = withMapMipBias(shader, THREE.ShaderChunk.map_fragment);
  assert.ok(out.includes('texture2D( map, vMapUv, -0.75 )'), out);
  assert.ok(!out.includes('#include <map_fragment>'));
  assert.ok(OVERLAY_MIP_BIAS < 0, 'sharper, not softer');
});

test('withMapMipBias: missing pieces leave the shader unchanged', () => {
  assert.equal(withMapMipBias('void main() {}', THREE.ShaderChunk.map_fragment), 'void main() {}');
  const shader = '#include <map_fragment>';
  assert.equal(withMapMipBias(shader, 'no fetch here'), shader);
  assert.equal(withMapMipBias(shader, null), shader);
});
