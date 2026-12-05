// The drop well a held card lights on a zone of the three.js board (design 046's look, rebuilt in
// the scene): a lit floor brighter toward the near edge, a shaded inner edge, a bright rim with a
// top-edge highlight, corner caps along its rounded corners, and an outer halo, painted once per (level, side, size) on a
// canvas and laid just over the cloth. `ready` (the Trainer board while an Item/Supporter is held) is
// the quiet form: rim, halo and a faint floor, breathing deeper. Looks and timing: target-light.mjs.
// `three` is the namespace from `import('three')`; this module never imports it statically.
import { cornerCaps, targetRgbFor, zoneLevelOf, zoneLightOpacity } from './target-light.mjs';

const MAX_PIXEL_RATIO = 2;
/** Room round the zone for the outer halo (flat px). */
const HALO_PX = 18;
/** Corner radius as a share of the zone's shorter side, capped (flat px). */
const CORNER_SHARE = 0.06;
const CORNER_MAX_PX = 14;
/** Width of the hover well's inner shade (flat px, one ring per px). */
const INSET_STEPS = 14;

const pixelRatio = () => {
  const ratio = Number(globalThis.devicePixelRatio);
  return Number.isFinite(ratio) && ratio > 0 ? Math.min(ratio, MAX_PIXEL_RATIO) : 1;
};

function roundedRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

/** Paints the well for a `w` × `h` zone inside a canvas grown by HALO_PX on every side. */
function paintWell(ctx, w, h, level, rgb) {
  const x = HALO_PX;
  const y = HALO_PX;
  const r = Math.min(CORNER_MAX_PX, Math.min(w, h) * CORNER_SHARE);
  const hover = level === 'hover';

  // Outer halo: a blurred stroke just outside the rim.
  ctx.save();
  ctx.shadowColor = `rgba(${rgb.light}, ${hover ? 0.85 : 0.6})`;
  ctx.shadowBlur = hover ? 16 : 12;
  roundedRect(ctx, x, y, w, h, r);
  ctx.lineWidth = 3;
  ctx.strokeStyle = `rgba(${rgb.light}, ${hover ? 0.5 : 0.35})`;
  ctx.stroke();
  ctx.restore();

  // Floor: a radial light, brighter toward the near (bottom) edge, deep at the far corners.
  ctx.save();
  roundedRect(ctx, x, y, w, h, r);
  ctx.clip();
  const floor = ctx.createRadialGradient(x + w / 2, y + h * 0.62, 0, x + w / 2, y + h * 0.62, Math.max(w, h) * 0.7);
  floor.addColorStop(0, `rgba(${rgb.light}, ${hover ? 0.34 : 0.1})`);
  floor.addColorStop(0.55, `rgba(${rgb.deep}, ${hover ? 0.2 : 0.06})`);
  floor.addColorStop(1, `rgba(${rgb.deep}, ${hover ? 0.1 : 0.03})`);
  ctx.fillStyle = floor;
  ctx.fillRect(x, y, w, h);
  if (hover) {
    // Inset shade: rings darkening toward the rim give the floor depth (a blurred canvas shadow
    // over a clip leaves hard seams on large zones).
    for (let step = 0; step < INSET_STEPS; step += 1) {
      const inset = step + 0.5;
      roundedRect(ctx, x + inset, y + inset, w - 2 * inset, h - 2 * inset, Math.max(0, r - inset));
      ctx.lineWidth = 1;
      ctx.strokeStyle = `rgba(0, 10, 30, ${0.32 * (1 - step / INSET_STEPS) ** 2})`;
      ctx.stroke();
    }
    // Fine scan lines, faint, so the floor reads as light rather than paint.
    ctx.fillStyle = `rgba(${rgb.light}, 0.05)`;
    for (let line = y + 3; line < y + h; line += 6) ctx.fillRect(x, line, w, 1.5);
  }
  ctx.restore();

  // Rim: coloured band, with a white highlight along the top edge.
  roundedRect(ctx, x + 1, y + 1, w - 2, h - 2, r);
  ctx.lineWidth = hover ? 2.5 : 1.5;
  ctx.strokeStyle = `rgba(${rgb.light}, ${hover ? 0.95 : 0.7})`;
  ctx.stroke();
  if (hover) {
    const sheen = ctx.createLinearGradient(0, y, 0, y + h);
    sheen.addColorStop(0, 'rgba(255, 255, 255, 0.85)');
    sheen.addColorStop(0.25, 'rgba(255, 255, 255, 0)');
    roundedRect(ctx, x + 1, y + 1, w - 2, h - 2, r);
    ctx.lineWidth = 1;
    ctx.strokeStyle = sheen;
    ctx.stroke();

    // Corner caps just inside the rim, following its rounded corners, mark the slot.
    const inset = 5;
    const capR = Math.max(0, r - inset);
    const caps = cornerCaps(x + inset, y + inset, w - 2 * inset, h - 2 * inset, { rx: capR, ry: capR, arm: 0.16 });
    ctx.save();
    ctx.lineCap = 'round';
    ctx.shadowColor = `rgba(${rgb.light}, 0.9)`;
    ctx.shadowBlur = 6;
    for (const pass of [
      { width: 3, style: `rgb(${rgb.light})` },
      { width: 1, style: 'rgba(255, 255, 255, 0.85)' },
    ]) {
      ctx.lineWidth = pass.width;
      ctx.strokeStyle = pass.style;
      for (const cap of caps) {
        ctx.beginPath();
        ctx.moveTo(...cap.from);
        ctx.ellipse(cap.cx, cap.cy, cap.rx, cap.ry, 0, cap.startRad, cap.endRad);
        ctx.lineTo(...cap.to);
        ctx.stroke();
      }
      ctx.shadowColor = 'transparent';
    }
    ctx.restore();
  }
}

/**
 * @param {{ three: typeof import('three'), group: import('three').Object3D, z: number,
 *   motionReduced?: () => boolean }} deps  `z` = the light's height over the cloth (flat px).
 * @returns {{ set: (key: string, rect: {x:number,y:number,w:number,h:number}|null, side: string|null,
 *     level: 'ready'|'hover'|null) => void, update: (now: number) => boolean,
 *   clear: () => void, dispose: () => void }}
 *   `set` with a null level (or rect) puts the light at `key` out. `update` returns true while a
 *   light breathes (reduced motion holds each at full).
 */
export function createDropLights({ three, group, z, motionReduced = () => false }) {
  const textures = new Map();
  const lights = new Map();
  const plane = new three.PlaneGeometry(1, 1);

  const textureFor = (level, side, w, h) => {
    const rgb = targetRgbFor(side);
    const key = `${level}:${rgb.light}:${Math.round(w)}x${Math.round(h)}`;
    let entry = textures.get(key);
    if (!entry) {
      const ratio = pixelRatio();
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.ceil((w + 2 * HALO_PX) * ratio));
      canvas.height = Math.max(1, Math.ceil((h + 2 * HALO_PX) * ratio));
      const ctx = canvas.getContext('2d');
      if (ctx) {
        ctx.scale(ratio, ratio);
        paintWell(ctx, w, h, level, rgb);
      }
      const texture = new three.CanvasTexture(canvas);
      texture.colorSpace = three.SRGBColorSpace;
      entry = { texture, refs: 0 };
      textures.set(key, entry);
    }
    entry.refs += 1;
    return { key, texture: entry.texture };
  };

  const releaseTexture = (key) => {
    const entry = textures.get(key);
    if (!entry) return;
    entry.refs -= 1;
    if (entry.refs > 0) return;
    entry.texture.dispose();
    textures.delete(key);
  };

  const remove = (key) => {
    const light = lights.get(key);
    if (!light) return;
    group.remove(light.mesh);
    light.mesh.material.dispose();
    releaseTexture(light.textureKey);
    lights.delete(key);
  };

  const set = (key, rect, side, level) => {
    const valid = rect && rect.w > 0 && rect.h > 0;
    if (!level || !valid) {
      remove(key);
      return;
    }
    const lvl = zoneLevelOf(level);
    const current = lights.get(key);
    const sizeKey = `${rect.x},${rect.y},${rect.w},${rect.h}`;
    if (current && current.level === lvl && current.sizeKey === sizeKey && current.side === side) return;
    remove(key);
    const { key: textureKey, texture } = textureFor(lvl, side, rect.w, rect.h);
    const material = new three.MeshBasicMaterial({
      map: texture,
      transparent: true,
      depthWrite: false,
      toneMapped: false,
      opacity: zoneLightOpacity(lvl, Number.NaN),
      // A px over a tilted cloth seen from far off is within the depth buffer's error: pull the
      // light toward the camera in depth so the cloth never shows through part of it.
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -8,
    });
    const mesh = new three.Mesh(plane, material);
    mesh.name = `board3d-drop-light-${key}`;
    mesh.scale.set(rect.w + 2 * HALO_PX, rect.h + 2 * HALO_PX, 1);
    mesh.position.set(rect.x + rect.w / 2, rect.y + rect.h / 2, z);
    mesh.renderOrder = 1;
    // Pick rays go to the zone planes underneath, never to the light.
    mesh.raycast = () => {};
    group.add(mesh);
    lights.set(key, { mesh, level: lvl, side, sizeKey, textureKey });
  };

  const update = (now) => {
    if (lights.size === 0) return false;
    const still = motionReduced();
    for (const light of lights.values()) light.mesh.material.opacity = zoneLightOpacity(light.level, still ? Number.NaN : now);
    return !still;
  };

  const clear = () => {
    for (const key of [...lights.keys()]) remove(key);
  };

  const dispose = () => {
    clear();
    for (const entry of textures.values()) entry.texture.dispose();
    textures.clear();
    plane.dispose();
  };

  return { set, update, clear, dispose };
}
