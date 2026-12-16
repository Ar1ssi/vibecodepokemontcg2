// Design 075 § FX layer: attack FX drawn inside the board's three.js scene on its one context.
// The board renders to the canvas exactly as before; while an attack scene runs, the FX render
// into a HalfFloat target after a depth prepass of the card meshes, are bloomed there (only
// the hot cores, see BLOOM), and are composited over the canvas premultiplied. Idle, it costs nothing.
import { FX_LAYER, OCCLUDER_LAYER } from './fx-layers.mjs';
import { createGpuCanvas } from './gpu-canvas.mjs';
import { createGpuCanvasMesh } from './gpu-canvas-mesh.js';
import { stageToWorldMatrix } from './fx-stage.mjs';
import { createElementLayer } from './elements/element-layer.js';
import { createRelightPass } from './elements/fx-light.js';
import { ROLL_OFF_GLSL, SPLIT_COVER_GLSL } from './tone.mjs';
import { compileForPass } from '../shader-warmup.mjs';

// UnrealBloomPass passes a texel's whole colour once its luma clears the threshold and sums five
// mips, so its glow is ~3 × strength × the source: ordinary additive overlaps (luma 1–2) stay out,
// only the hot cores the styles push past 2.4 bloom (design 075 slice 9; awaits the user's look check).
export const BLOOM = Object.freeze({ strength: 0.2, radius: 0.3, threshold: 2.4 });

/**
 * Share of the drawing buffer the FX target covers per side: CSS pixels, not device pixels. On a
 * high-DPI screen the soft glows and particles lose nothing visible at 1/ratio, and the target,
 * its depth prepass and the bloom chain cost 1/ratio² as much. Impact prefabs keep their own
 * full-size targets (impact-stage.js resizeTargets) and only resolve into this one.
 * @param {number} pixelRatio the renderer's pixel ratio
 */
export const fxTargetScale = (pixelRatio) => (Number.isFinite(pixelRatio) && pixelRatio > 1 ? 1 / pixelRatio : 1);

const COMPOSITE_VERTEX = `
precision highp float;
in vec3 position;
out vec2 vUv;
void main() {
  vUv = position.xy * 0.5 + 0.5;
  gl_Position = vec4(position.xy, 0.0, 1.0);
}
`;
// Design 089: the FX meet the board in two draws of the same texel. The FX target is premultiplied:
// alpha is how much of the board a texel covers (smoke, water, the board bent by a lens), and light
// is colour its alpha cannot account for. tone.mjs splits a texel into the two (`fxSplit`): the
// matter goes over the board exactly as before; the light is rolled off by its brightest channel,
// so it keeps its hue as it saturates, and is screened on. A card under a strong hit stays a card
// with coloured light on it: the old single draw added clamped light, which turned every strong
// hit into a white slab over the art.
//   board' = (board × (1 − a) + matter) × (1 − light) + light
// The cover draw multiplies the board by (1 − a)(1 − light); the light draw adds the rest.
const compositeFragment = (pass) => `
precision highp float;
uniform sampler2D uFx;
in vec2 vUv;
out vec4 outColor;
${ROLL_OFF_GLSL}
${SPLIT_COVER_GLSL}
void main() {
  vec3 matter;
  vec3 light;
  float cover;
  fxSplit(texture(uFx, vUv), matter, light, cover);
  ${
    pass === 'cover'
      ? 'outColor = vec4(vec3(1.0) - (1.0 - cover) * (vec3(1.0) - light), cover);'
      : 'outColor = vec4(matter * (vec3(1.0) - light) + light, cover);'
  }
}
`;

/**
 * @param {{ three: typeof import('three'), renderer: import('three').WebGLRenderer,
 *   scene: import('three').Scene, camera: import('three').Camera, clock: { now: () => number },
 *   tiltDeg?: () => number, UnrealBloomPass?: Function|null, motionReduced?: () => boolean,
 *   triangulate?: Function, elementKinds?: Record<string, Function>, debug?: (...args: unknown[]) => void }} options
 *   `elementKinds` overrides the design 079 element registry (tests).
 * @returns {{ add: (entry: { frame: (nowMs: number, ctx: object) => boolean }) => () => void,
 *   active: () => boolean, render: () => boolean, setImpacts: (host: object|null) => void,
 *   impactsActive: () => boolean,
 *   group: import('three').Group, canvas: object, dispose: () => void }}
 *   `entry.frame` records this frame's drawing on `ctx` (the gpu-canvas recorder) and returns false
 *   when it has finished. `render` is called after the board's own render; it returns whether
 *   another frame is needed.
 */
export function createFxLayer({
  three,
  renderer,
  scene,
  camera,
  clock,
  tiltDeg = () => 0,
  UnrealBloomPass = null,
  motionReduced = () => false,
  triangulate = (contour, holes) =>
    three.ShapeUtils.triangulateShape(
      contour.map((p) => new three.Vector2(p.x, p.y)),
      holes.map((hole) => hole.map((p) => new three.Vector2(p.x, p.y)))
    ),
  elementKinds = undefined,
  debug = (...args) => console.debug(...args),
}) {
  const group = new three.Group();
  group.name = 'board3d-fx';
  group.layers.set(FX_LAYER);
  scene.add(group);

  const recorder = createGpuCanvas({ triangulate, debug });
  const mesh = createGpuCanvasMesh({ three });
  group.add(mesh.object3d);
  // Design 079: per-type shader meshes; element kits emit into them through the recorder's ctx.
  const elements = createElementLayer({ three, renderer, group, layer: FX_LAYER, kinds: elementKinds, debug });
  recorder.ctx.fxElements = elements.emitter;
  // Design 095: effect light — the board relit from its copy before the FX go over it.
  const relight = createRelightPass(three);

  const entries = new Set();
  const failed = new Set();
  let impacts = null;
  let disposed = false;

  const depthOnly = new three.MeshBasicMaterial({ colorWrite: false });
  const size = new three.Vector2();
  let target = null;
  let bloom = null;
  const clearColour = new three.Color();

  const compositeUniforms = { uFx: { value: null } };
  const compositeMaterialOf = (pass, blend) =>
    new three.RawShaderMaterial({
      name: `fx-composite-${pass}`,
      glslVersion: three.GLSL3,
      vertexShader: COMPOSITE_VERTEX,
      fragmentShader: compositeFragment(pass),
      uniforms: compositeUniforms,
      depthTest: false,
      depthWrite: false,
      transparent: true,
      blending: three.CustomBlending,
      blendEquation: three.AddEquation,
      ...blend,
    });
  // Cover: the board × (1 − what this draw outputs); the canvas's own alpha is left as it is.
  const coverMaterial = compositeMaterialOf('cover', {
    blendSrc: three.ZeroFactor,
    blendDst: three.OneMinusSrcColorFactor,
    blendSrcAlpha: three.ZeroFactor,
    blendDstAlpha: three.OneFactor,
  });
  // Light: the rolled-off colour added to what the cover draw left; alpha as a premultiplied over.
  const lightMaterial = compositeMaterialOf('light', {
    blendSrc: three.OneFactor,
    blendDst: three.OneFactor,
    blendSrcAlpha: three.OneFactor,
    blendDstAlpha: three.OneMinusSrcAlphaFactor,
  });
  const fullScreen = new three.BufferGeometry();
  fullScreen.setAttribute('position', new three.Float32BufferAttribute([-1, -1, 0, 3, -1, 0, -1, 3, 0], 3));
  const compositeScene = new three.Scene();
  [coverMaterial, lightMaterial].forEach((material, order) => {
    const quad = new three.Mesh(fullScreen, material);
    quad.frustumCulled = false;
    quad.renderOrder = order;
    compositeScene.add(quad);
  });
  const compositeCamera = new three.OrthographicCamera(-1, 1, 1, -1, 0, 1);

  /** The FX target and bloom at the drawing buffer's CSS-pixel size (re-made when it changes). */
  const ensureTarget = () => {
    renderer.getDrawingBufferSize(size);
    const scale = fxTargetScale(renderer.getPixelRatio?.() ?? 1);
    const width = Math.max(1, Math.round(size.x * scale));
    const height = Math.max(1, Math.round(size.y * scale));
    if (!target) {
      target = new three.WebGLRenderTarget(width, height, {
        type: three.HalfFloatType,
        depthBuffer: true,
        stencilBuffer: true,
        samples: 0,
      });
      target.texture.name = 'board3d-fx-target';
    } else if (target.width !== width || target.height !== height) {
      target.setSize(width, height);
    }
    if (UnrealBloomPass && !bloom) {
      bloom = new UnrealBloomPass(new three.Vector2(width, height), BLOOM.strength, BLOOM.radius, BLOOM.threshold);
      // The pass adds its own alpha on composite, which would darken the board under every
      // glow; glow is light only, so its alpha write is turned off.
      bloom.blendMaterial.blending = three.CustomBlending;
      bloom.blendMaterial.blendEquation = three.AddEquation;
      bloom.blendMaterial.blendSrc = three.OneFactor;
      bloom.blendMaterial.blendDst = three.OneFactor;
      bloom.blendMaterial.blendSrcAlpha = three.ZeroFactor;
      bloom.blendMaterial.blendDstAlpha = three.OneFactor;
    } else if (bloom && (bloom.resolution.x !== width || bloom.resolution.y !== height)) {
      bloom.resolution.set(width, height);
      bloom.setSize(width, height);
    }
    return target;
  };

  const add = (entry) => {
    if (disposed || typeof entry?.frame !== 'function') return () => {};
    entries.add(entry);
    return () => entries.delete(entry);
  };

  const active = () => !disposed && (entries.size > 0 || Boolean(impacts?.active?.()));

  const recordEntries = (now) => {
    recorder.reset();
    for (const entry of [...entries]) {
      let keep = false;
      try {
        keep = entry.frame(now, recorder) !== false;
      } catch (error) {
        if (!failed.has(entry)) {
          failed.add(entry);
          console.warn('board3d fx: an effect stopped', error?.message || error);
        }
      }
      if (!keep) entries.delete(entry);
    }
  };

  const render = () => {
    if (!active()) return false;
    const now = clock.now();
    const stageToWorld = stageToWorldMatrix(tiltDeg());
    elements.begin();
    recordEntries(now);
    mesh.upload(recorder.recording(), { timeSeconds: now / 1000, stageToWorld });
    elements.finish({ timeSeconds: now / 1000, stageToWorld });

    const previousTarget = renderer.getRenderTarget();
    const previousAutoClear = renderer.autoClear;
    const previousAlpha = renderer.getClearAlpha();
    renderer.getClearColor(clearColour);
    const previousOverride = scene.overrideMaterial;
    const previousBackground = scene.background;
    const previousMask = camera.layers.mask;
    // The board's own render already drew this frame's shadow maps.
    const shadowMap = renderer.shadowMap;
    const previousShadowUpdate = shadowMap?.autoUpdate;
    if (shadowMap) shadowMap.autoUpdate = false;
    try {
      // Refracting kinds read the board as drawn this frame, copied before the FX target binds.
      elements.captureBoard();
      const lighting = elements.lighting();
      const fxTarget = ensureTarget();
      elements.setViewport(fxTarget.width, fxTarget.height);
      renderer.setRenderTarget(fxTarget);
      renderer.setClearColor(0x000000, 0);
      renderer.clear(true, true, true);
      renderer.autoClear = false;
      scene.background = null;

      // Depth of the card meshes only: the FX back layer hides behind them.
      camera.layers.set(OCCLUDER_LAYER);
      scene.overrideMaterial = depthOnly;
      renderer.render(scene, camera);
      scene.overrideMaterial = previousOverride;

      camera.layers.set(FX_LAYER);
      renderer.render(scene, camera);
      camera.layers.mask = previousMask;

      if (impacts?.active?.()) {
        impacts.draw({ renderer, target, camera });
        renderer.resetState();
        renderer.setRenderTarget(target);
      }
      if (bloom && !motionReduced()) bloom.render(renderer, null, target, 0, false);

      renderer.setRenderTarget(previousTarget);
      relight.draw(renderer, { board: lighting.board, lighting, camera, stageToWorld });
      compositeUniforms.uFx.value = target.texture;
      renderer.render(compositeScene, compositeCamera);
    } finally {
      camera.layers.mask = previousMask;
      scene.overrideMaterial = previousOverride;
      scene.background = previousBackground;
      renderer.autoClear = previousAutoClear;
      renderer.setClearColor(clearColour, previousAlpha);
      renderer.setRenderTarget(previousTarget);
      if (shadowMap) shadowMap.autoUpdate = previousShadowUpdate;
    }
    return active();
  };

  /**
   * Compiles this layer's programs ahead of the first attack (shader-warmup.mjs), each in the state
   * its pass draws in: the FX meshes on the FX layer, the occluder prepass, the bloom chain and the
   * composite. `stand` stands in for the FX target (any bound target keys the same programs), so
   * the full-size one is not allocated before an attack needs it.
   * @param {import('three').WebGLRenderTarget} stand
   */
  const warmShaders = (stand) => {
    if (disposed || !stand) return;
    elements.warm();
    const lit = { lightsFrom: scene, target: stand };
    compileForPass(renderer, group, camera, { ...lit, layer: FX_LAYER });
    // The prepass draws the card meshes (normals, no map) with depthOnly as the override.
    const occluder = new three.Mesh(new three.PlaneGeometry(1, 1), depthOnly);
    compileForPass(renderer, occluder, camera, { ...lit, layer: OCCLUDER_LAYER });
    occluder.geometry.dispose();
    // The bloom chain draws full-screen triangles (no normals) in an unlit scene of its own.
    ensureTarget();
    const post = new three.Scene();
    for (const material of bloomMaterials()) post.add(new three.Mesh(fullScreen, material));
    compileForPass(renderer, post, compositeCamera, { target: stand });
    compileForPass(renderer, compositeScene, compositeCamera);
    compileForPass(renderer, relight.scene, relight.camera);
  };

  /** The bloom pass's shader materials (its plain copy material only draws to the screen). */
  const bloomMaterials = () =>
    bloom ? Object.values(bloom).flat().filter((value) => value?.isShaderMaterial === true) : [];

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    entries.clear();
    impacts?.detach?.();
    impacts = null;
    mesh.dispose();
    elements.dispose();
    scene.remove(group);
    depthOnly.dispose();
    coverMaterial.dispose();
    lightMaterial.dispose();
    relight.dispose();
    fullScreen.dispose();
    target?.dispose();
    bloom?.dispose();
  };

  return {
    add,
    active,
    render,
    /** Design 075 slice 7: the impact stage running on this context (`active`, `draw`, `detach`). */
    setImpacts: (host) => {
      impacts = host ?? null;
    },
    /** Whether an impact prefab is playing now (fx-preview scripts read it). */
    impactsActive: () => !disposed && Boolean(impacts?.active?.()),
    group,
    canvas: recorder,
    /** Design 079: the element layer (fx-preview scripts read `counts()`). */
    elements,
    /** Design 089: the composite's two draws (cover, then light), for the tests. */
    composite: compositeScene,
    warmShaders,
    dispose,
  };
}
