// Design 095 § D2: effect light on the board. Three collector kinds (`light`, `dim`, `occluder`)
// take what element kits emit while an FX frame records; they draw nothing themselves. The relight
// pass then draws one full-screen triangle into the canvas over the board's own frame: each pixel
// is mapped to its table point and the board copy there is multiplied by the light that reaches it
// (fx-light.mjs RELIGHT_FRAGMENT). Card art, foil, cloth, piles and a Stadium's ground are lit alike.
import {
  MAX_DIMS,
  MAX_LIGHTS,
  MAX_OCCLUDERS,
  RELIGHT_FRAGMENT,
  dimWeight,
  keepStrongest,
  lightWeight,
  normalizeDim,
  normalizeLight,
  normalizeOccluder,
} from './fx-light.mjs';

/** One collector kind: validated params, kept to `cap` by `weight` at the frame's end. */
function defineCollector(name, { normalize, cap, weight }) {
  return ({ three }) => {
    const object3d = new three.Group();
    object3d.name = `board3d-fx-${name}`;
    let items = [];
    let kept = [];
    return {
      kind: name,
      object3d,
      // A light or a dim reads the board: the relight pass multiplies its copy.
      needsBoard: () => name !== 'occluder' && items.length > 0,
      begin() {
        items = [];
      },
      push(params) {
        const item = normalize(params);
        if (!item) return false;
        items.push(item);
        return true;
      },
      finish() {
        kept = weight ? keepStrongest(items, cap, weight) : items.slice(0, cap);
      },
      collected: () => kept,
      counts: () => kept.length,
      dispose() {
        items = [];
        kept = [];
      },
    };
  };
}

export const defineLight = defineCollector('light', { normalize: normalizeLight, cap: MAX_LIGHTS, weight: lightWeight });
export const defineDim = defineCollector('dim', { normalize: normalizeDim, cap: MAX_DIMS, weight: dimWeight });
export const defineOccluder = defineCollector('occluder', { normalize: normalizeOccluder, cap: MAX_OCCLUDERS, weight: null });

const VERTEX = `
precision highp float;
in vec3 position;
out vec2 vUv;
void main() {
  vUv = position.xy * 0.5 + 0.5;
  gl_Position = vec4(position.xy, 0.0, 1.0);
}
`;

/**
 * The relight pass: `draw(renderer, { board, lighting, camera, stageToWorld })` relights the bound
 * framebuffer (the canvas) from `board` (its copy taken after the board's render). False when there
 * is nothing to light.
 */
export function createRelightPass(three) {
  const uniforms = {
    uBoard: { value: null },
    uInvViewProj: { value: new three.Matrix4() },
    uWorldToStage: { value: new three.Matrix4() },
    uLights: { value: Array.from({ length: MAX_LIGHTS }, () => new three.Vector4()) },
    uLightRgb: { value: Array.from({ length: MAX_LIGHTS }, () => new three.Vector3()) },
    uLightCount: { value: 0 },
    uDims: { value: Array.from({ length: MAX_DIMS }, () => new three.Vector4()) },
    uDimTint: { value: Array.from({ length: MAX_DIMS }, () => new three.Vector4()) },
    uDimCount: { value: 0 },
    uOccluderXY: { value: Array.from({ length: MAX_OCCLUDERS * 2 }, () => new three.Vector4()) },
    uOccluderZ: { value: new Float32Array(MAX_OCCLUDERS) },
    uOccluderCount: { value: 0 },
  };
  const material = new three.RawShaderMaterial({
    name: 'fx-relight',
    glslVersion: three.GLSL3,
    vertexShader: VERTEX,
    fragmentShader: RELIGHT_FRAGMENT,
    uniforms,
    depthTest: false,
    depthWrite: false,
    blending: three.NoBlending,
  });
  const geometry = new three.BufferGeometry();
  geometry.setAttribute('position', new three.Float32BufferAttribute([-1, -1, 0, 3, -1, 0, -1, 3, 0], 3));
  const mesh = new three.Mesh(geometry, material);
  mesh.frustumCulled = false;
  const scene = new three.Scene();
  scene.add(mesh);
  const camera = new three.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  const stageToWorld = new three.Matrix4();

  const upload = ({ lights, dims, occluders }) => {
    uniforms.uLightCount.value = lights.length;
    lights.forEach((light, i) => {
      uniforms.uLights.value[i].set(light.at.x, light.at.y, light.at.z, light.radius);
      uniforms.uLightRgb.value[i].set(light.rgb[0], light.rgb[1], light.rgb[2]);
    });
    uniforms.uDimCount.value = dims.length;
    dims.forEach((dim, i) => {
      uniforms.uDims.value[i].set(dim.at.x, dim.at.y, dim.inner, dim.radius);
      uniforms.uDimTint.value[i].set(dim.tint[0], dim.tint[1], dim.tint[2], dim.amount);
    });
    uniforms.uOccluderCount.value = occluders.length;
    occluders.forEach((occluder, i) => {
      const [a, b, c, d] = occluder.corners;
      uniforms.uOccluderXY.value[i * 2].set(a.x, a.y, b.x, b.y);
      uniforms.uOccluderXY.value[i * 2 + 1].set(c.x, c.y, d.x, d.y);
      uniforms.uOccluderZ.value[i] = occluder.z;
    });
  };

  return {
    material,
    scene,
    camera,
    /** @param {{ board: object, lighting: { lights: object[], dims: object[], occluders: object[] }, camera: object, stageToWorld: ArrayLike<number> }} frame */
    draw(renderer, { board, lighting, camera: view, stageToWorld: matrix }) {
      if (!board || !lighting || (lighting.lights.length === 0 && lighting.dims.length === 0)) return false;
      upload(lighting);
      uniforms.uBoard.value = board;
      view.updateMatrixWorld();
      uniforms.uInvViewProj.value.multiplyMatrices(view.matrixWorld, view.projectionMatrixInverse);
      stageToWorld.fromArray(matrix);
      uniforms.uWorldToStage.value.copy(stageToWorld).invert();
      renderer.render(scene, camera);
      return true;
    },
    dispose() {
      geometry.dispose();
      material.dispose();
    },
  };
}
