import test from 'node:test';
import assert from 'node:assert/strict';
import * as three from 'three';

import { cameraFromCssTilt } from '../board-camera.mjs';
import { createCardMeshPool } from '../card-mesh.js';
import { createFxLayer } from '../fx/fx-layer.js';
import { FX_LAYER, OCCLUDER_LAYER } from '../fx/fx-layers.mjs';
import { compileForPass, createWarmupQueue } from '../shader-warmup.mjs';

/** A WebGLRenderer stand-in that records the state each `compile` ran in. */
function fakeRenderer({ lost = false, failCompile = false } = {}) {
  let current = null;
  const compiles = [];
  return {
    compiles,
    getContext: () => ({ isContextLost: () => lost }),
    getRenderTarget: () => current,
    setRenderTarget(target) {
      current = target;
    },
    getDrawingBufferSize: (v) => v.set(800, 600),
    getPixelRatio: () => 1,
    compile(root, camera, lightsFrom) {
      if (failCompile) throw new Error('link failed');
      const materials = new Set();
      root.traverse((object) => [object.material ?? []].flat().forEach((material) => materials.add(material)));
      compiles.push({ root, target: current, mask: camera.layers.mask, lightsFrom, materials: [...materials] });
      return materials;
    },
  };
}

const quietly = (t) => t.mock.method(console, 'warn', () => {});

test('a pass compiles with its target bound and its layer seen, then both are put back', () => {
  const renderer = fakeRenderer();
  const camera = new three.PerspectiveCamera();
  camera.layers.enableAll();
  const before = camera.layers.mask;
  const canvasTarget = { name: 'previous' };
  renderer.setRenderTarget(canvasTarget);
  const root = new three.Mesh(new three.PlaneGeometry(), new three.MeshBasicMaterial());
  const lights = new three.Scene();
  const fxTarget = { name: 'fx' };

  assert.equal(compileForPass(renderer, root, camera, { lightsFrom: lights, target: fxTarget, layer: FX_LAYER }), 1);
  const [pass] = renderer.compiles;
  assert.equal(pass.target, fxTarget);
  assert.equal(pass.mask, 1 << FX_LAYER);
  assert.equal(pass.lightsFrom, lights);
  assert.equal(renderer.getRenderTarget(), canvasTarget, 'the previous target is bound again');
  assert.equal(camera.layers.mask, before, 'the camera sees what it saw');

  compileForPass(renderer, root, camera);
  assert.equal(renderer.compiles[1].target, null, 'no target: the canvas pass');
  assert.equal(renderer.compiles[1].mask, before, 'no layer: the camera as it is');
  assert.equal(renderer.compiles[1].lightsFrom, root, 'no light source: the root lights itself');
});

test('a failed compile is reported and changes nothing; a lost context compiles nothing', (t) => {
  const warn = quietly(t);
  const camera = new three.PerspectiveCamera();
  const before = camera.layers.mask;
  const failing = fakeRenderer({ failCompile: true });
  const root = new three.Group();
  assert.equal(compileForPass(failing, root, camera, { target: { name: 'fx' }, layer: OCCLUDER_LAYER }), 0);
  assert.equal(failing.getRenderTarget(), null);
  assert.equal(camera.layers.mask, before);
  assert.equal(warn.mock.callCount(), 1);

  const lost = fakeRenderer({ lost: true });
  assert.equal(compileForPass(lost, root, camera), 0);
  assert.equal(lost.compiles.length, 0);
  assert.equal(compileForPass(null, root, camera), 0);
});

test('the queue runs one job per idle slice, in order; a repeat waits once; dispose drops the rest', (t) => {
  quietly(t);
  const slices = [];
  const cancelled = [];
  const queue = createWarmupQueue({
    requestIdle: (fn) => slices.push(fn) - 1,
    cancelIdle: (handle) => cancelled.push(handle),
  });
  const ran = [];
  const first = () => ran.push('first');
  queue.add(first);
  queue.add(first);
  queue.add(() => {
    throw new Error('broken');
  });
  queue.add(() => ran.push('third'));
  assert.equal(queue.pending(), 3, 'the repeat is not queued twice');
  assert.equal(slices.length, 1, 'one slice asked for at a time');

  slices.shift()();
  assert.deepEqual(ran, ['first']);
  slices.shift()();
  assert.deepEqual(ran, ['first'], 'a job that throws is skipped');
  slices.shift()();
  assert.deepEqual(ran, ['first', 'third']);
  assert.equal(slices.length, 0, 'nothing left, no slice asked for');

  queue.add(() => ran.push('never'));
  queue.dispose();
  assert.deepEqual(cancelled, [0]);
  assert.equal(queue.pending(), 0);
  queue.add(() => ran.push('after'));
  assert.equal(queue.pending(), 0);
});

// Every input three keys a material's program on that differs between these materials: a program
// compiled for the stand-in is the one the real material finds.
const programOf = (material) =>
  [
    material.type,
    material.customProgramCacheKey(),
    material.vertexShader ?? '',
    material.fragmentShader ?? '',
    material.transparent,
    material.side,
    Boolean(material.map),
    material.toneMapped,
  ].join('|');

const flipped = { [three.FrontSide]: three.BackSide, [three.BackSide]: three.FrontSide, [three.DoubleSide]: three.DoubleSide };

async function makePool() {
  const clock = { t: 0, now() { return this.t; } };
  const pool = createCardMeshPool({
    group: new three.Group(),
    three,
    textures: { acquire: async () => new three.Texture(), release() {} },
    clock,
    viewOrigin: () => ({ left: 0, top: 0 }),
  });
  pool.setCamera(cameraFromCssTilt({ viewportW: 1920, viewportH: 1080 }));
  for (const id of [1, 2, 3]) {
    pool.acquire(id, { widthPx: 90 });
    pool.setPose(id, { x: id * 100, y: 300, z: 0, yawDeg: 0, widthPx: 90 }, 0);
    pool.setFaces(id, { src: `front-${id}.png`, backSrc: 'back.png', face: 'front' });
  }
  await new Promise((resolve) => setTimeout(resolve, 0));
  pool.update(0);
  return pool;
}

test('the stand-in card compiles every program a burn, a rim glow and a pending dim make, in their passes', async () => {
  const pool = await makePool();
  const compiled = { board: new Set(), offscreen: new Set(), fx: new Set() };
  pool.warmShaders((pass, root) => {
    root.traverse((object) => [object.material ?? []].flat().forEach((material) => compiled[pass].add(programOf(material))));
  });

  // The real thing: card 1 burns (a KO), card 2 glows at its rim, card 3 waits on a command.
  pool.cardFx(1, { at: () => ({ dissolve: 0.5 }), ms: 1000, cut: true });
  pool.cardFx(2, { at: () => ({ rim: 1 }), ms: 1000 });
  pool.setDim(3, true);
  const burning = pool.meshOf(1);
  const glowTwin = (id) => pool.meshOf(id).children.find((child) => child.name === 'board3d-card-glow');

  for (const material of burning.material) assert.ok(compiled.board.has(programOf(material)), `cut ${material.type}`);
  assert.ok(compiled.board.has(programOf(glowTwin(2).material)), "a rim glow's twin draws in the board pass");
  assert.equal(glowTwin(2).layers.mask, 1);
  assert.ok(compiled.fx.has(programOf(glowTwin(1).material)), "a burn's twin draws on the FX layer");
  assert.equal(glowTwin(1).layers.mask, 1 << FX_LAYER);
  const dimmedFront = pool.meshOf(3).material[0];
  assert.equal(dimmedFront.transparent, true);
  assert.ok(compiled.board.has(programOf(dimmedFront)), 'a pending card’s see-through front');

  // The shadow pass draws the burn's depth once per face, with that face's map and opposite side.
  const depth = burning.customDepthMaterial;
  for (const face of burning.material) {
    depth.side = flipped[face.side];
    depth.map = face.map ?? null;
    assert.ok(compiled.offscreen.has(programOf(depth)), `depth behind a ${face.type} face`);
  }
});

test('the stand-in card is built once and freed with the pool', async () => {
  const pool = await makePool();
  const roots = [];
  pool.warmShaders((pass, root) => roots.push(root));
  const firstRoots = [...roots];
  pool.warmShaders((pass, root) => roots.push(root));
  assert.deepEqual(roots.slice(firstRoots.length), firstRoots, 'the same stand-ins again');

  const materials = new Set();
  for (const root of firstRoots) root.traverse((object) => [object.material ?? []].flat().forEach((m) => materials.add(m)));
  let freed = 0;
  for (const material of materials) material.addEventListener('dispose', () => (freed += 1));
  pool.dispose();
  assert.equal(freed, materials.size, 'every stand-in material is disposed');
  roots.length = 0;
  pool.warmShaders((pass, root) => roots.push(root));
  assert.equal(roots.length, 0, 'a disposed pool warms nothing');
});

class FakeBloom {
  constructor(resolution) {
    this.resolution = resolution.clone();
    this.materialHighPassFilter = new three.ShaderMaterial({ name: 'high-pass' });
    this.separableBlurMaterials = [new three.ShaderMaterial({ name: 'blur-0' }), new three.ShaderMaterial({ name: 'blur-1' })];
    this.compositeMaterial = new three.ShaderMaterial({ name: 'bloom-composite' });
    this.blendMaterial = new three.ShaderMaterial({ name: 'blend' });
    this.basic = new three.MeshBasicMaterial({ name: 'to-screen' });
  }
  render() {}
  setSize() {}
  dispose() {}
}

test('the FX layer compiles its meshes on the FX layer, the prepass, the bloom chain unlit, the composite and the relight', () => {
  const renderer = fakeRenderer();
  const scene = new three.Scene();
  const camera = new three.PerspectiveCamera();
  const layer = createFxLayer({ three, renderer, scene, camera, clock: { now: () => 0 }, UnrealBloomPass: FakeBloom, debug: () => {} });
  const stand = { name: 'stand-in' };

  layer.warmShaders(stand);
  const passes = renderer.compiles.map(({ root, target, mask, lightsFrom, materials }) => ({
    root,
    target,
    mask,
    lit: lightsFrom === scene,
    names: materials.map((material) => material.name),
  }));
  const [fxPass, occluder, bloom, composite, relight] = passes;
  assert.equal(passes.length, 5);
  assert.deepEqual([fxPass.root, fxPass.target, fxPass.mask, fxPass.lit], [layer.group, stand, 1 << FX_LAYER, true]);
  assert.ok(Object.keys(layer.elements.counts().sprite).length > 0, 'a sprite bucket exists to compile');
  assert.deepEqual([occluder.target, occluder.mask, occluder.lit], [stand, 1 << OCCLUDER_LAYER, true]);
  assert.deepEqual([bloom.target, bloom.lit], [stand, false]);
  assert.deepEqual(bloom.names.sort(), ['blend', 'bloom-composite', 'blur-0', 'blur-1', 'high-pass']);
  assert.deepEqual([composite.root, composite.target], [layer.composite, null]);
  assert.deepEqual(composite.names, ['fx-composite-cover', 'fx-composite-light']);
  // Design 095: the relight pass draws to the canvas like the composite.
  assert.deepEqual([relight.target, relight.names], [null, ['fx-relight']]);
  assert.equal(renderer.getRenderTarget(), null);
  layer.dispose();
  layer.warmShaders(stand);
  assert.equal(renderer.compiles.length, 5, 'a disposed layer warms nothing');
});

test('a pending card whose images have not loaded keeps its opaque plain back, not a white see-through face', async () => {
  const pool = createCardMeshPool({
    group: new three.Group(),
    three,
    textures: { acquire: () => new Promise(() => {}), release() {} },
    clock: { now: () => 0 },
    viewOrigin: () => ({ left: 0, top: 0 }),
  });
  pool.setCamera(cameraFromCssTilt({ viewportW: 1920, viewportH: 1080 }));
  pool.acquire(1, { widthPx: 90 });
  pool.setPose(1, { x: 100, y: 300, z: 0, yawDeg: 0, widthPx: 90 }, 0);
  pool.setFaces(1, { src: 'front.png', backSrc: 'back.png', face: 'front' });
  const plainBack = pool.meshOf(1).material[1];
  pool.setDim(1, true);
  const front = pool.meshOf(1).material[0];
  assert.equal(front, plainBack, 'the front shows the plain back');
  assert.equal(front.transparent, false);
});
