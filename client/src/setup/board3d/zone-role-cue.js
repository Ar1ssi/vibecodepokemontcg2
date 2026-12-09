// Design 094 slice 8: draws the swapped-zones cue (zone-role-cue.mjs) on the three.js board: per
// side, the lit frame (a rounded rect of violet light with corner brackets, its glow and the band
// that runs along it from a shader), the dashed reserve frame, and the "Active" / "Bench" labels
// (canvas-painted pills). All of it lies flat on the cloth in the table frame, under every card
// (depth-tested, a px over the cloth) and under the drop well and pick lights (drawn after it); it
// never takes a pick ray. The labels read upright from the near seat on both sides: they speak to
// the viewer, as a preview does, not to the seat. Time is the scene clock (a WAAPI animation).
// `three` is the namespace from `import('three')`; this module never imports it statically.
import { CUE_SIDES, CUE_TEXT, createZoneRoleState, cueLayout, frameRectAt } from './zone-role-cue.mjs';

/** Height over the cloth (flat px): the drop well's (drop-light.js), drawn before it. */
const CUE_Z = 1;
/** Room round a frame's rect for its outer glow (flat px). */
const HALO_PX = 16;
const CORNER_PX = 10;
const MAX_PIXEL_RATIO = 2;
const LABEL_FONT = '700 {px}px system-ui, -apple-system, "Segoe UI", sans-serif';

// Distortion World's violet (stadium-env-distortion.mjs VEIN), as light: core, body; the reserve's grey violet.
const FRONT = Object.freeze({ core: [0.8, 0.72, 1.0], body: [0.48, 0.34, 1.0] });
const RESERVE = Object.freeze({ core: [0.62, 0.56, 0.8], body: [0.4, 0.34, 0.6] });
const LABEL_STYLE = Object.freeze({
  row: { text: '#f1ecff', fill: 'rgba(28, 16, 58, 0.86)', edge: 'rgba(176, 150, 255, 0.95)', glow: 'rgba(124, 92, 255, 0.7)' },
  spot: { text: '#cfc6e6', fill: 'rgba(24, 18, 40, 0.8)', edge: 'rgba(150, 134, 196, 0.6)', glow: 'rgba(0, 0, 0, 0)' },
});

const FRAME_VERTEX = /* glsl */ `
uniform vec2 uPlane;
varying vec2 vPx;
void main() {
  vPx = position.xy * uPlane;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`;

// px from the frame's line: d < 0 inside. The lit frame is a raised rim of light: a core ~2-3 px
// wide, lighter on its far (up-table) side where the board's key light catches it, a soft shade cast
// just past it toward the near edge, a glow out from it that widens with uGlow (widest on the contact
// frame), a faint floor inside, brighter brackets at the corners, and a band of light running along
// it at uSweep. The reserve: the core alone, in dashes, with its shade.
const FRAME_FRAGMENT = /* glsl */ `
uniform vec2 uHalf;
uniform float uRadius;
uniform float uAlpha;
uniform float uGlow;
uniform float uDashed;
uniform float uSweep;
uniform vec3 uCore;
uniform vec3 uBody;
varying vec2 vPx;
float frameDistance(vec2 p) {
  vec2 q = abs(p) - (uHalf - uRadius);
  return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - uRadius;
}
void main() {
  float d = frameDistance(vPx);
  vec2 q = abs(vPx) - (uHalf - uRadius);
  float aa = max(fwidth(d), 0.5);
  float width = mix(1.0, 1.25 + 0.6 * uGlow, 1.0 - uDashed);
  float line = 1.0 - smoothstep(width, width + aa * 1.5, abs(d));
  // Dashes along each edge: by x on the long edges, by y on the short ones.
  float along = q.y > q.x ? vPx.x : vPx.y;
  line *= mix(1.0, step(0.45, fract(along / 11.0)), uDashed);
  // The rim's shade on the cloth, cast toward the near edge (the key light is up-table).
  float shadeD = frameDistance(vPx + vec2(1.5, 3.5));
  float shade = (1.0 - smoothstep(width, width + 3.5, abs(shadeD))) * (1.0 - line);
  float reach = 6.0 + 10.0 * uGlow;
  float halo = exp(-max(d, 0.0) / reach) * step(0.0, d) * (1.0 - uDashed);
  float floorTint = (1.0 - smoothstep(-2.0, 0.0, d)) * (1.0 - uDashed);
  vec2 corner = abs(vPx) - (uHalf - vec2(24.0));
  float bracket = smoothstep(-1.0, 1.0, min(corner.x, corner.y)) * line * (1.0 - uDashed);
  float band = uSweep < 0.0 ? 0.0 : exp(-pow((vPx.x - mix(-uHalf.x, uHalf.x, uSweep)) / 70.0, 2.0)) * (1.0 - uSweep * 0.7);
  // Lit on its far side: the line's top half catches the key light.
  float lit = 0.8 + 0.35 * smoothstep(-1.0, 1.0, vPx.y / max(uHalf.y, 1.0));
  vec3 core = uCore * lit;
  vec3 col = core * line + uBody * (halo * 0.8 + floorTint * 0.35);
  float a = line * (0.55 + 0.45 * uGlow) + halo * 0.55 * uGlow + floorTint * 0.08 * uGlow + bracket * 0.35;
  a += band * (line * 0.8 + halo * 0.9 + floorTint * 0.12);
  col = mix(col, uCore * 1.1, clamp(band * (line + halo) + bracket * 0.5, 0.0, 1.0));
  // Where nothing lights the cloth, the rim's shade darkens it.
  col = mix(col, vec3(0.0), shade * (1.0 - clamp(a, 0.0, 1.0)));
  a = max(a, shade * 0.3);
  gl_FragColor = vec4(col, clamp(a, 0.0, 1.0) * uAlpha);
}
`;

const pixelRatio = () => {
  const ratio = Number(globalThis.devicePixelRatio);
  return Number.isFinite(ratio) && ratio > 0 ? Math.min(ratio, MAX_PIXEL_RATIO) : 1;
};

/** A pill with `text` in small caps, painted at the device ratio; its size in font px. */
function paintLabel(doc, text, fontPx, style) {
  const ratio = pixelRatio();
  const font = LABEL_FONT.replace('{px}', String(fontPx));
  const probe = doc.createElement('canvas').getContext('2d');
  const word = text.toUpperCase();
  const spacing = fontPx * 0.16;
  let textW = fontPx * word.length * 0.7;
  if (probe) {
    probe.font = font;
    textW = probe.measureText(word).width + spacing * (word.length - 1);
  }
  const padX = fontPx * 0.8;
  const pillH = fontPx * 1.7;
  const room = fontPx * 0.6;
  const w = Math.ceil(textW + 2 * padX + 2 * room);
  const h = Math.ceil(pillH + 2 * room);
  const canvas = doc.createElement('canvas');
  canvas.width = Math.ceil(w * ratio);
  canvas.height = Math.ceil(h * ratio);
  const ctx = canvas.getContext('2d');
  if (ctx) {
    ctx.scale(ratio, ratio);
    const x = room;
    const y = room;
    const pw = w - 2 * room;
    const r = pillH / 2;
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + pw, y, x + pw, y + pillH, r);
    ctx.arcTo(x + pw, y + pillH, x, y + pillH, r);
    ctx.arcTo(x, y + pillH, x, y, r);
    ctx.arcTo(x, y, x + pw, y, r);
    ctx.closePath();
    ctx.save();
    ctx.shadowColor = style.glow;
    ctx.shadowBlur = fontPx * 0.6;
    ctx.fillStyle = style.fill;
    ctx.fill();
    ctx.restore();
    ctx.lineWidth = Math.max(1, fontPx * 0.09);
    ctx.strokeStyle = style.edge;
    ctx.stroke();
    ctx.font = font;
    ctx.fillStyle = style.text;
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'left';
    if ('letterSpacing' in ctx) {
      ctx.letterSpacing = `${spacing}px`;
      ctx.fillText(word, x + padX, y + pillH / 2 + fontPx * 0.05);
    } else {
      let cursor = x + padX;
      for (const letter of word) {
        ctx.fillText(letter, cursor, y + pillH / 2 + fontPx * 0.05);
        cursor += ctx.measureText(letter).width + spacing;
      }
    }
  }
  return { canvas, w, h };
}

/**
 * @param {{ three: typeof import('three'), group: import('three').Object3D, document?: Document }} deps
 *   `group` lies in the table frame (board-scene.js).
 * @returns {{ setLayout: (layout: object|null) => void, setTarget: (roles: object|null) => void,
 *   hold: (sides: string[]) => void, play: (now: number) => number, settle: () => void,
 *   update: (now: number) => boolean, inspect: () => object, dispose: () => void }}
 *   `update` poses every mesh for `now` and returns true while a transition runs.
 */
export function createZoneRoleCue({ three, group, document: doc = globalThis.document }) {
  const state = createZoneRoleState();
  const plane = new three.PlaneGeometry(1, 1);
  const labelTextures = new Map();
  // Two labels at the sizes of both seats' rows, with room for one resize in flight.
  const LABEL_TEXTURE_LIMIT = 8;
  let geometries = { self: null, opp: null };
  let disposed = false;

  const frameMesh = (colours, dashed, name) => {
    const material = new three.ShaderMaterial({
      vertexShader: FRAME_VERTEX,
      fragmentShader: FRAME_FRAGMENT,
      uniforms: {
        uPlane: { value: new three.Vector2(1, 1) },
        uHalf: { value: new three.Vector2(1, 1) },
        uRadius: { value: CORNER_PX },
        uAlpha: { value: 0 },
        uGlow: { value: 0 },
        uDashed: { value: dashed ? 1 : 0 },
        uSweep: { value: -1 },
        uCore: { value: new three.Vector3(...colours.core) },
        uBody: { value: new three.Vector3(...colours.body) },
      },
      transparent: true,
      depthWrite: false,
      toneMapped: false,
      // A px over a tilted cloth is within the depth buffer's error (drop-light.js): pull it nearer.
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -8,
    });
    const mesh = new three.Mesh(plane, material);
    mesh.name = name;
    mesh.renderOrder = 0;
    mesh.visible = false;
    mesh.raycast = () => {};
    group.add(mesh);
    return mesh;
  };

  const labelMesh = (name) => {
    const material = new three.MeshBasicMaterial({
      transparent: true,
      depthWrite: false,
      toneMapped: false,
      opacity: 0,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -8,
    });
    const mesh = new three.Mesh(plane, material);
    mesh.name = name;
    mesh.renderOrder = 0;
    mesh.visible = false;
    mesh.raycast = () => {};
    group.add(mesh);
    return mesh;
  };

  const meshes = Object.fromEntries(
    CUE_SIDES.map((side) => [
      side,
      {
        front: frameMesh(FRONT, false, `board3d-zone-role-front-${side}`),
        reserve: frameMesh(RESERVE, true, `board3d-zone-role-reserve-${side}`),
        rowLabel: labelMesh(`board3d-zone-role-label-row-${side}`),
        spotLabel: labelMesh(`board3d-zone-role-label-spot-${side}`),
      },
    ])
  );

  const labelTexture = (which, fontPx) => {
    const key = `${which}:${fontPx.toFixed(1)}`;
    let entry = labelTextures.get(key);
    if (!entry && doc?.createElement) {
      const painted = paintLabel(doc, CUE_TEXT[which], fontPx, LABEL_STYLE[which]);
      const texture = new three.CanvasTexture(painted.canvas);
      texture.colorSpace = three.SRGBColorSpace;
      texture.generateMipmaps = false;
      texture.minFilter = three.LinearFilter;
      entry = { texture, w: painted.w, h: painted.h };
      labelTextures.set(key, entry);
      // A resize repaints the labels at a new size: the oldest sizes are freed.
      for (const stale of [...labelTextures.keys()].slice(0, Math.max(0, labelTextures.size - LABEL_TEXTURE_LIMIT))) {
        labelTextures.get(stale).texture.dispose();
        labelTextures.delete(stale);
      }
    }
    return entry ?? null;
  };

  const poseFrame = (mesh, geometry, pose) => {
    mesh.visible = pose.alpha > 0.001;
    if (!mesh.visible) return;
    const rect = frameRectAt(geometry, pose.at);
    const width = rect.w + 2 * HALO_PX;
    const height = rect.h + 2 * HALO_PX;
    const flip = Math.abs(pose.flip) < 0.02 ? 0.02 : pose.flip;
    mesh.position.set(rect.x + rect.w / 2, rect.y + rect.h / 2, CUE_Z);
    mesh.scale.set(width, height * flip, 1);
    const u = mesh.material.uniforms;
    u.uPlane.value.set(width, height);
    u.uHalf.value.set(rect.w / 2, rect.h / 2);
    u.uAlpha.value = pose.alpha;
    u.uGlow.value = pose.glow;
    u.uSweep.value = pose.sweep ?? -1;
  };

  const poseLabel = (mesh, which, at, fontPx, pose) => {
    const entry = pose.alpha > 0.001 ? labelTexture(which, fontPx) : null;
    mesh.visible = Boolean(entry);
    if (!entry) return;
    if (mesh.material.map !== entry.texture) {
      mesh.material.map = entry.texture;
      mesh.material.needsUpdate = true;
    }
    mesh.material.opacity = pose.alpha;
    mesh.position.set(at.x, at.y, CUE_Z);
    mesh.scale.set(entry.w, entry.h * Math.max(0.02, pose.flip), 1);
  };

  const hideSide = (side) => {
    for (const mesh of Object.values(meshes[side])) mesh.visible = false;
  };

  const update = (now) => {
    if (disposed) return false;
    const frames = state.frame(now);
    let running = false;
    for (const side of CUE_SIDES) {
      const { pose, running: moving } = frames[side];
      running ||= moving;
      const geometry = geometries[side];
      if (!geometry) {
        hideSide(side);
        continue;
      }
      const side3d = meshes[side];
      poseFrame(side3d.reserve, geometry, pose.reserve);
      poseFrame(side3d.front, geometry, pose.front);
      poseLabel(side3d.rowLabel, 'row', geometry.rowLabel, geometry.fontPx, pose.rowLabel);
      poseLabel(side3d.spotLabel, 'spot', geometry.spotLabel, geometry.fontPx, pose.spotLabel);
    }
    return running;
  };

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    for (const side of CUE_SIDES) {
      for (const mesh of Object.values(meshes[side])) {
        group.remove(mesh);
        mesh.material.dispose();
      }
    }
    for (const entry of labelTextures.values()) entry.texture.dispose();
    labelTextures.clear();
    plane.dispose();
  };

  return {
    setLayout: (next) => {
      geometries = cueLayout(next ?? null);
    },
    setTarget: (roles) => state.setTarget(roles),
    hold: (sides) => state.hold(sides),
    play: (now) => state.play(now),
    settle: () => state.settle(),
    update,
    inspect: () => ({ state: state.current(), meshes }),
    dispose,
  };
}
