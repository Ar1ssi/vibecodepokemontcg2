import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from '../../../vendor/three/three.module.min.js';
import { applyCutoutHooks, ownCompileHooks } from '../table-mesh.js';
import { withMapMipBias } from '../map-mip-bias.mjs';

const CUTOUT = { glsl: 'float environmentShown(vec2 p) { return 0.0; }', uniforms: { uTableFromWorld: { value: null } } };

const overlayMaterial = () => {
  const material = new THREE.MeshStandardMaterial({ transparent: true });
  material.onBeforeCompile = (shader) => {
    shader.fragmentShader = withMapMipBias(shader.fragmentShader, THREE.ShaderChunk.map_fragment);
  };
  material.customProgramCacheKey = () => 'overlay-bias';
  return material;
};

const compile = (material) => {
  const shader = {
    uniforms: {},
    vertexShader: '#include <common>\nvoid main() {\n#include <project_vertex>\n}',
    fragmentShader: '#include <common>\nvoid main() {\n#include <map_fragment>\n}',
  };
  material.onBeforeCompile(shader, null);
  return shader;
};

test('cutout on: the material’s own hook (the overlay mip bias) still runs, then the cutout', () => {
  const material = overlayMaterial();
  applyCutoutHooks(material, CUTOUT, ownCompileHooks(material));
  const shader = compile(material);
  assert.ok(shader.fragmentShader.includes('texture2D( map, vMapUv, -0.75 )'), 'mip bias kept');
  assert.ok(shader.fragmentShader.includes('environmentShown(vTablePos) >= 0.5) discard'), 'cutout added');
  assert.ok(shader.uniforms.uTableFromWorld, 'cutout uniforms');
  assert.equal(material.customProgramCacheKey(), 'stadium-env-cutout|overlay-bias');
});

test('cutout off: the material’s own hook is restored; a plain material goes back to three’s defaults', () => {
  const material = overlayMaterial();
  const own = ownCompileHooks(material);
  applyCutoutHooks(material, CUTOUT, own);
  applyCutoutHooks(material, null, own);
  assert.ok(compile(material).fragmentShader.includes('vMapUv, -0.75'));
  assert.equal(material.customProgramCacheKey(), 'overlay-bias');

  const plain = new THREE.MeshStandardMaterial();
  const plainOwn = ownCompileHooks(plain);
  assert.deepEqual(plainOwn, { compile: null, key: null });
  applyCutoutHooks(plain, CUTOUT, plainOwn);
  assert.equal(plain.customProgramCacheKey(), 'stadium-env-cutout');
  applyCutoutHooks(plain, null, plainOwn);
  assert.equal(Object.hasOwn(plain, 'onBeforeCompile'), false);
});
