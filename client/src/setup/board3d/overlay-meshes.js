// In-card overlays of the three.js board (design 074 §D3 "Overlays in scene", O6-B): the damage
// counter, the Poison/Burn badges, the rotation-condition marker, the ability-used tab, the
// attached-Energy token row with its "Nx" badges, the held-condition idle loop, and the
// selection ring, glow ring and mat-pick ring. Every overlay is a plane parented to its
// card's mesh, so it tilts and tweens with the card. Placement comes from overlay-plan.mjs and
// status-loop-frame.mjs; looks follow the stylesheets the iframe board uses (the old DOM damage counter,
// the old DOM status marker, energy token, the `.self-tab`/`.opp-tab`, `.selectHighlight` and
// `.has-glow` rules); the mat-pick ring's looks are target-light.mjs's.
//
// Frames, as on the iframe board: the counter, markers, tab and tokens are placed on the card's
// FOOTPRINT (apply-view measures the turned card's bounding box), upright in its seat's frame,
// so they undo the server `rotation` but keep the far seat's 180°; rings hug the card itself;
// the idle loop's card parts turn with the card and its sky parts stay upright on the screen.
// The Tera crystal coat (mat-fx/tera-skin.js) rides the card's face: one shader plane (tera-coat.mjs)
// and its star glints, put on by `setUiState(id, { teraSkin: palette | null, teraFormAt?: ms })`.
// `three` is the namespace from `import('three')`; this module never imports it statically.
import { textureUrlFor } from '../gl/card-art-hosts.mjs';
import { STATUS_CONDITION_KEYS } from '../netcode/mat-fx/sfx-cues.mjs';
import { teraSkinGlints } from '../netcode/mat-fx/tera-skin.mjs';
import { CARD_UNITS, cardScaleFor } from './card-geometry.mjs';
import { counterPlan, energyRowPlan, markerPlan } from './overlay-plan.mjs';
import { PICKED_RGB, breath, cornerCaps, cornerGapPx, sparkTurnDeg, targetRgbFor } from './target-light.mjs';
import { STATUS_LOOP_PAINT, loopBoxOffset, loopPartFrame, statusLoopLayers } from './status-loop-frame.mjs';
import { TERA_COAT, TERA_COAT_FRAGMENT, TERA_COAT_VERTEX, teraCoatBreath, teraCoatForm, teraCoatSweep } from './tera-coat.mjs';
import { teraGlintFrame, teraSkinFade } from './tera-skin-frame.mjs';

const DEG = Math.PI / 180;
const ASSETS = '/src/assets';
/** The old DOM damage counter: one TCG Live orange coin for every amount (the tier classes no longer change it). */
const COUNTER_ART = `${ASSETS}/damage-counter/counter-flat.webp`;
/** The coin's darker underside, shown under it like the CSS `::before` (shifted 11 %, scaled 0.9). */
const COUNTER_BACK_ART = `${ASSETS}/damage-counter/counter-back.webp`;
const COUNTER_BACK = { drop: 0.11, scale: 0.9 };
const COUNTER_TEXT = { fill: '#fff4d6', stroke: '#3d2200', strokeEm: 0.08, dropEm: 0.06 };
/** status-token-assets.mjs STATUS_TOKEN_FRONT. */
const BADGE_ART = {
  poison: `${ASSETS}/status-markers/poison-badge.webp`,
  burn: `${ASSETS}/status-markers/burn-badge.webp`,
};
/** The old DOM status marker: the rotation-condition marker's colours, with apply-view's codes. */
const CONDITION_MARKER = {
  Asleep: { code: 'A', background: '#3b8dad', color: '#fff' },
  Paralyzed: { code: 'PA', background: '#f4d03f', color: '#111' },
  Confused: { code: 'C', background: '#8e44ad', color: '#fff' },
};
const DEFAULT_MARKER = { background: '#fff', color: '#111' };
/** `.self-tab` / `.opp-tab` (self/opp-containers.css). */
const TAB_COLOR = { self: 'rgba(59, 141, 173, 0.708)', opp: 'rgba(255, 60, 0, 0.392)' };
/** `.energy-token-count`: the pill's background. */
const PILL_BACKGROUND = 'rgba(0, 0, 0, 0.62)';
/** `.selectHighlight`: a 4 px ring that breathes a 14 px halo over 1.8 s. */
const SELECTED = { rgb: '143, 215, 153', alpha: 0.864, ringPx: 4, haloBlurPx: 14, haloSpreadPx: 5, periodMs: 1800 };
/** `.has-glow`: a 10 px halo and a lit rim whose two hotspot sets turn every 3.2 s and 4.9 s. */
const GLOW = { blurPx: 10, spreadPx: 2, alpha: 0.6, rimPx: 3, periods: [3200, 4900], defaultRgb: '120, 200, 255' };
/**
 * The mat-pick ring (target-light.mjs colours): a card you may pick wears a thin rim, a breathing
 * halo, a spark that runs round it and corner caps (following the card's rounded corners) that
 * breathe out; a picked card a green rim, a faint green wash, closed caps and a check badge.
 */
const MAT_PICK = { rimPx: 2, pickedRimPx: 3, haloBlurPx: 14, capPx: 3, capMaxGapPx: 7, sparkSpanDeg: 46, margin: 26, washAlpha: 0.14 };
/** The card corner radius of the board's images (`border-radius: 4.55% / 3.5%`). */
const CORNER = { x: 0.0455, y: 0.035 };
/** Each idle-loop part's draw order within its layer, after the layer's own order. */
const LOOP_PART_ORDER_STEP = 1e-4;
/** The radial-glow part's texture: a white-to-clear disc, tinted per part. */
const LOOP_RADIAL_PX = 128;
const MAX_PIXEL_RATIO = 2;
/** Heights above the card face (px) and draw order, bottom first. */
const LAYER = {
  loopUnder: { z: -0.3, order: 1 },
  teraCoat: { z: 0.3, order: 1.1 },
  teraGlint: { z: 0.42, order: 1.5 },
  ring: { z: 0.3, order: 2 },
  loop: { z: 0.3, order: 3 },
  tab: { z: 0.4, order: 4 },
  token: { z: 0.5, order: 5 },
  counterBack: { z: 0.5, order: 6 },
  counter: { z: 0.6, order: 7 },
  marker: { z: 0.6, order: 7 },
  text: { z: 0.7, order: 8 },
  loopSky: { z: 0.8, order: 9 },
};

const pixelRatio = () => {
  const ratio = Number(globalThis.devicePixelRatio);
  return Number.isFinite(ratio) && ratio > 0 ? Math.min(ratio, MAX_PIXEL_RATIO) : 1;
};

const TERA_GLINT_PX = 64;

const rgbOf = (palette, key) => (Array.isArray(palette?.[key]) ? palette[key].join(', ') : '255, 255, 255');

const isSideways = (rotation) => Math.abs(Math.round((Number(rotation) || 0) / 90)) % 2 === 1;

/** A canvas `wPx` × `hPx` CSS px at the device pixel ratio, its context scaled to CSS px. */
function makeCanvas(wPx, hPx) {
  const ratio = pixelRatio();
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.ceil(wPx * ratio));
  canvas.height = Math.max(1, Math.ceil(hPx * ratio));
  const ctx = canvas.getContext('2d');
  ctx?.scale(ratio, ratio);
  return { canvas, ctx };
}

let measureCtx = null;
/** One shared 1×1 context for measuring text (each badge sets its own font before measuring). */
const measureContext = () => (measureCtx ??= makeCanvas(1, 1).ctx);

/** `newPath: false` adds the outline to the current path (an even-odd frame round the card). */
function roundedRectPath(ctx, x, y, w, h, rx, ry, newPath = true) {
  if (newPath) ctx.beginPath();
  ctx.moveTo(x + rx, y);
  ctx.lineTo(x + w - rx, y);
  ctx.ellipse(x + w - rx, y + ry, rx, ry, 0, -Math.PI / 2, 0);
  ctx.lineTo(x + w, y + h - ry);
  ctx.ellipse(x + w - rx, y + h - ry, rx, ry, 0, 0, Math.PI / 2);
  ctx.lineTo(x + rx, y + h);
  ctx.ellipse(x + rx, y + h - ry, rx, ry, 0, Math.PI / 2, Math.PI);
  ctx.lineTo(x, y + ry);
  ctx.ellipse(x + rx, y + ry, rx, ry, 0, Math.PI, Math.PI * 1.5);
  ctx.closePath();
}

const fontOf = (px, weight = 800) => `${weight} ${px}px 'Arial Rounded MT Bold', Nunito, 'Segoe UI', sans-serif`;

/**
 * @param {{ group?: import('three').Object3D|null, three: typeof import('three'),
 *   textures: { acquire: (url: string, o?: object) => Promise<import('three').Texture>,
 *     release: (url: string, o?: object) => void },
 *   clock: { now: () => number }, motionReduced?: () => boolean, onNeedsRender?: () => void,
 *   loadImage?: (src: string) => Promise<CanvasImageSource> }} deps
 *   `group` is unused by the overlays themselves (they ride on card meshes) and accepted for the
 *   scene's uniform wiring; `loadImage` loads the idle-loop sprite sheets (default: an <img>).
 * @returns {{ sync: (instanceId: number, placement: object, cardMesh: import('three').Object3D,
 *     options: { widthPx: number, tokens?: object[] }) => void,
 *   remove: (instanceId: number) => void, update: (now: number) => boolean,
 *   count: () => number, dispose: () => void }}
 *   `placement` is the card's placement with the scene's UI state merged in (`selected`, `glow`,
 *   `matPick`); `tokens` = the `energyToken`s of the Energy attached to its stack (shown on the
 *   stack's visible card). `count()` = overlay meshes drawn.
 */
export function createOverlayMeshes({
  three,
  textures,
  clock,
  motionReduced = () => false,
  onNeedsRender = () => {},
  loadImage = (src) =>
    new Promise((resolve, reject) => {
      const image = new Image();
      image.onload = () => resolve(image);
      image.onerror = () => reject(new Error(`image failed: ${src}`));
      image.src = src;
    }),
}) {
  const entries = new Map();
  const art = new Map();
  const shared = new Map();
  const sheets = new Map();
  const sheetImages = new Map();
  /** The idle loop's GPU textures: processed sheets and radial discs, by sheets' key. Parts wear clones. */
  const loopTextures = new Map();
  // When each card's Tera skin went on, so a re-dress (damage, a ring) does not fade it in again.
  const teraSince = new Map();
  const plane = new three.PlaneGeometry(1, 1);
  const disc = new three.CircleGeometry(0.5, 40);
  let frozenAt = null;
  let disposed = false;

  const basicMaterial = (map = null) =>
    new three.MeshBasicMaterial({ map, transparent: true, depthWrite: false, toneMapped: false, side: three.DoubleSide });

  const canvasTexture = (canvas) => {
    const texture = new three.CanvasTexture(canvas);
    texture.colorSpace = three.SRGBColorSpace;
    return texture;
  };

  // ── art textures (counter coin, badges, Energy tokens): one material per src, refcounted.
  const holdArt = (src) => {
    let entry = art.get(src);
    if (!entry) {
      const material = basicMaterial();
      material.opacity = 0;
      entry = { src, url: textureUrlFor(src), refs: 0, material, texture: null, released: false };
      art.set(src, entry);
      const pending = entry;
      textures.acquire(pending.url, { colorSpace: 'srgb' }).then(
        (texture) => {
          if (pending.released || disposed) {
            textures.release(pending.url, { colorSpace: 'srgb' });
            return;
          }
          pending.texture = texture;
          pending.material.map = texture;
          pending.material.opacity = 1;
          pending.material.needsUpdate = true;
          onNeedsRender();
        },
        (error) => {
          if (!pending.released) console.warn(`board3d: overlay art failed (${pending.url})`, error?.message || error);
        }
      );
    }
    entry.refs += 1;
    return entry;
  };

  const dropArt = (src) => {
    const entry = art.get(src);
    if (!entry) return;
    entry.refs -= 1;
    if (entry.refs > 0) return;
    art.delete(src);
    entry.released = true;
    if (entry.texture) textures.release(entry.url, { colorSpace: 'srgb' });
    entry.material.dispose();
  };

  // ── shared canvas materials (tab, rings, halo, glow), refcounted by key.
  const holdShared = (key, build) => {
    let entry = shared.get(key);
    if (!entry) {
      entry = { key, refs: 0, ...build() };
      shared.set(key, entry);
    }
    entry.refs += 1;
    return entry;
  };

  const dropShared = (key) => {
    const entry = shared.get(key);
    if (!entry) return;
    entry.refs -= 1;
    if (entry.refs > 0) return;
    shared.delete(key);
    entry.material.map?.dispose();
    entry.material.dispose();
  };

  const tabMaterial = (side) =>
    holdShared(`tab:${side}`, () => {
      const { canvas, ctx } = makeCanvas(100, 20);
      if (ctx) {
        roundedRectPath(ctx, 0, 0, 100, 20, 10, 2);
        ctx.fillStyle = TAB_COLOR[side] ?? TAB_COLOR.self;
        ctx.fill();
      }
      return { material: basicMaterial(canvasTexture(canvas)) };
    });

  /** A ring around a card `w` × `h` px: `draw(ctx, x, y, w, h)` paints it inside `margin`. */
  const ringMaterial = (key, w, h, margin, draw, extra = {}) =>
    holdShared(key, () => {
      const W = w + 2 * margin;
      const H = h + 2 * margin;
      const { canvas, ctx } = makeCanvas(W, H);
      if (ctx) draw(ctx, margin, margin, w, h);
      return { material: basicMaterial(canvasTexture(canvas)), canvas, ctx, w, h, margin, size: [W, H], ...extra };
    });

  const sizeKey = (w, h) => `${Math.round(w)}x${Math.round(h)}`;

  const cardPath = (ctx, x, y, w, h, grow = 0, newPath = true) =>
    roundedRectPath(ctx, x - grow, y - grow, w + 2 * grow, h + 2 * grow, w * CORNER.x + grow, h * CORNER.y + grow, newPath);

  const selectedRing = (w, h) =>
    ringMaterial(`selected-ring:${sizeKey(w, h)}`, w, h, SELECTED.ringPx + 1, (ctx, x, y, cw, ch) => {
      cardPath(ctx, x, y, cw, ch, SELECTED.ringPx / 2);
      ctx.lineWidth = SELECTED.ringPx;
      ctx.strokeStyle = `rgba(${SELECTED.rgb}, ${SELECTED.alpha})`;
      ctx.stroke();
    });

  const selectedHalo = (w, h) =>
    ringMaterial(
      `selected-halo:${sizeKey(w, h)}`,
      w,
      h,
      SELECTED.haloBlurPx + SELECTED.haloSpreadPx + 4,
      (ctx, x, y, cw, ch) => {
        ctx.shadowColor = `rgba(${SELECTED.rgb}, 0.55)`;
        ctx.shadowBlur = SELECTED.haloBlurPx;
        cardPath(ctx, x, y, cw, ch, SELECTED.ringPx + SELECTED.haloSpreadPx);
        ctx.lineWidth = 2;
        ctx.strokeStyle = `rgba(${SELECTED.rgb}, 0.55)`;
        ctx.stroke();
      },
      { animated: 'pulse' }
    );

  const matPickRing = (state, side, w, h) => {
    const rgb = state === 'picked' ? PICKED_RGB : targetRgbFor(side);
    // The far seat's cards are turned 180°: its check badge is painted turned, so it reads upright, top right.
    const turned = state === 'picked' && side === 'opp';
    return ringMaterial(`matpick:${state}:${rgb.light}:${turned ? 'turned:' : ''}${sizeKey(w, h)}`, w, h, MAT_PICK.margin, () => {}, {
      animated: state === 'picked' ? null : 'matpick',
      pickState: state,
      pickRgb: rgb,
      pickTurned: turned,
    });
  };

  /** The pick halo, painted once per material; each frame copies it in at the breath's strength. */
  const bakePickHalo = ({ w, h, margin, size, pickRgb, pickState }) => {
    const { canvas, ctx } = makeCanvas(size[0], size[1]);
    if (!ctx) return null;
    ctx.shadowColor = `rgba(${pickRgb.light}, 0.9)`;
    ctx.shadowBlur = MAT_PICK.haloBlurPx;
    cardPath(ctx, margin, margin, w, h, pickState === 'picked' ? 3 : 2);
    ctx.lineWidth = 3;
    ctx.strokeStyle = `rgba(${pickRgb.light}, 0.6)`;
    ctx.stroke();
    return canvas;
  };

  /** Corner caps: the card's rounded outline grown by `gap`, stroked only at its four corners. */
  const strokeCorners = (ctx, x, y, w, h, gap, rgb) => {
    const caps = cornerCaps(x - gap, y - gap, w + 2 * gap, h + 2 * gap, {
      rx: w * CORNER.x + gap,
      ry: h * CORNER.y + gap,
    });
    ctx.save();
    ctx.lineCap = 'round';
    ctx.shadowColor = `rgba(${rgb.light}, 0.9)`;
    ctx.shadowBlur = 6;
    for (const pass of [
      { width: MAT_PICK.capPx, style: `rgb(${rgb.light})` },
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
  };

  /** The check badge on a picked card's top-right corner (bottom-left, turned, on a card the seat turns). */
  const paintCheck = (ctx, x, y, w, h, rgb, turned) => {
    const r = Math.min(14, Math.max(7, w * 0.12));
    const cx = x + w - r * 0.35;
    const cy = y + r * 0.35;
    ctx.save();
    if (turned) {
      ctx.translate(x + w / 2, y + h / 2);
      ctx.rotate(Math.PI);
      ctx.translate(-(x + w / 2), -(y + h / 2));
    }
    ctx.shadowColor = 'rgba(0, 0, 0, 0.45)';
    ctx.shadowBlur = 4;
    ctx.shadowOffsetY = 1;
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
    const fill = ctx.createLinearGradient(0, cy - r, 0, cy + r);
    fill.addColorStop(0, `rgb(${rgb.light})`);
    fill.addColorStop(1, `rgb(${rgb.deep})`);
    ctx.fillStyle = fill;
    ctx.fill();
    ctx.shadowColor = 'transparent';
    ctx.lineWidth = Math.max(1.5, r * 0.16);
    ctx.strokeStyle = '#ffffff';
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(cx - r * 0.45, cy + r * 0.02);
    ctx.lineTo(cx - r * 0.1, cy + r * 0.36);
    ctx.lineTo(cx + r * 0.48, cy - r * 0.32);
    ctx.lineWidth = Math.max(2, r * 0.24);
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.stroke();
    ctx.restore();
  };

  /** A mat-pick ring at `now`: a waiting card breathes and its spark turns; a picked one holds still. */
  const paintMatPick = (entry, now) => {
    const { ctx, w, h, margin, size, pickRgb: rgb, pickState: state } = entry;
    if (!ctx) return;
    const picked = state === 'picked';
    entry.halo ??= bakePickHalo(entry);
    ctx.clearRect(0, 0, size[0], size[1]);
    if (entry.halo) {
      // Both canvases are at the device pixel ratio: copy pixel for pixel.
      ctx.save();
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.globalAlpha = picked ? 1 : 0.35 + 0.65 * breath(now);
      ctx.drawImage(entry.halo, 0, 0);
      ctx.restore();
    }
    if (picked) {
      cardPath(ctx, margin, margin, w, h);
      ctx.fillStyle = `rgba(${rgb.light}, ${MAT_PICK.washAlpha})`;
      ctx.fill();
    }
    // Rim: a dark hairline outside keeps it readable on a light mat, then the coloured band
    // (with a white core once picked).
    const rimPx = picked ? MAT_PICK.pickedRimPx : MAT_PICK.rimPx;
    cardPath(ctx, margin, margin, w, h, rimPx + 0.5);
    ctx.lineWidth = 1;
    ctx.strokeStyle = 'rgba(0, 12, 30, 0.45)';
    ctx.stroke();
    cardPath(ctx, margin, margin, w, h, rimPx / 2);
    ctx.lineWidth = rimPx;
    ctx.strokeStyle = `rgb(${rgb.light})`;
    ctx.stroke();
    if (picked) {
      ctx.lineWidth = 1;
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.8)';
      ctx.stroke();
    } else if (ctx.createConicGradient) {
      // The spark: a short white run along the rim, fading off both ends.
      const span = MAT_PICK.sparkSpanDeg / 360;
      const gradient = ctx.createConicGradient((sparkTurnDeg(now) - 90) * DEG, margin + w / 2, margin + h / 2);
      gradient.addColorStop(0, 'rgba(255, 255, 255, 0)');
      gradient.addColorStop(span * 0.7, 'rgba(255, 255, 255, 0.95)');
      gradient.addColorStop(span, 'rgba(255, 255, 255, 0)');
      gradient.addColorStop(1, 'rgba(255, 255, 255, 0)');
      ctx.lineWidth = rimPx + 1;
      ctx.strokeStyle = gradient;
      ctx.stroke();
    }
    strokeCorners(ctx, margin, margin, w, h, cornerGapPx(state, now, { min: 3, max: MAT_PICK.capMaxGapPx }), rgb);
    if (picked) paintCheck(ctx, margin, margin, w, h, rgb, entry.pickTurned);
    entry.material.map.needsUpdate = true;
  };

  /** The glow's blurred halo, which never changes: painted once, then copied under each rim frame. */
  const bakeGlowHalo = ({ w, h, margin, rgb, size }) => {
    const { canvas, ctx } = makeCanvas(size[0], size[1]);
    if (!ctx) return null;
    ctx.shadowColor = `rgba(${rgb}, ${GLOW.alpha})`;
    ctx.shadowBlur = GLOW.blurPx;
    cardPath(ctx, margin, margin, w, h, GLOW.spreadPx);
    ctx.lineWidth = 1.5;
    ctx.strokeStyle = `rgba(${rgb}, ${GLOW.alpha})`;
    ctx.stroke();
    return canvas;
  };

  /** The glow halo and rim; the rim's hotspots are repainted as the clock turns them. */
  const paintGlow = (entry, now) => {
    const { ctx, w, h, margin, rgb, size } = entry;
    if (!ctx) return;
    entry.halo ??= bakeGlowHalo(entry);
    ctx.clearRect(0, 0, size[0], size[1]);
    if (entry.halo) {
      // Both canvases are at the device pixel ratio: copy pixel for pixel.
      ctx.save();
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.drawImage(entry.halo, 0, 0);
      ctx.restore();
    }
    const cx = margin + w / 2;
    const cy = margin + h / 2;
    const rim = ctx.createConicGradient ? [0, 1] : [];
    cardPath(ctx, margin, margin, w, h, GLOW.rimPx / 2);
    ctx.lineWidth = GLOW.rimPx;
    ctx.strokeStyle = `rgb(${rgb})`;
    ctx.stroke();
    for (const set of rim) {
      const turn = ((now % GLOW.periods[set]) / GLOW.periods[set]) * 360 * (set === 0 ? 1 : -1);
      const gradient = ctx.createConicGradient((turn - 90) * DEG, cx, cy);
      const stops =
        set === 0
          ? [[0, 0], [30, 0.85], [70, 0], [150, 0], [175, 0.7], [205, 0], [250, 0], [290, 0.8], [320, 0], [360, 0]]
          : [[0, 0], [40, 0.6], [95, 0], [200, 0], [235, 0.6], [280, 0], [360, 0]];
      for (const [deg, alpha] of stops) gradient.addColorStop(deg / 360, `rgba(255, 255, 255, ${alpha})`);
      ctx.strokeStyle = gradient;
      ctx.stroke();
    }
    entry.material.map.needsUpdate = true;
  };

  const glowRing = (rgb, w, h) =>
    ringMaterial(`glow:${rgb}:${sizeKey(w, h)}`, w, h, GLOW.blurPx + GLOW.spreadPx + 6, () => {}, {
      animated: 'glow',
      rgb,
    });

  // ── idle-loop sprite sheets, processed once per (sprite, tint) as the stylesheet paints them.
  const sheetImage = (src) => {
    let pending = sheetImages.get(src);
    if (!pending) {
      pending = { image: null, failed: false };
      sheetImages.set(src, pending);
      loadImage(src).then(
        (image) => {
          pending.image = image;
          onNeedsRender();
        },
        (error) => {
          pending.failed = true;
          console.warn('board3d: status loop sheet failed', error?.message || error);
        }
      );
    }
    return pending.image;
  };

  const processSheet = (image, paint, tint) => {
    const w = image.naturalWidth || image.width;
    const h = image.naturalHeight || image.height;
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    if (!ctx || !w || !h) return null;
    const color = `rgb(${tint ?? '255, 255, 255'})`;
    if (paint === 'multiply' || paint === 'alpha') {
      if (paint === 'multiply') {
        ctx.drawImage(image, 0, 0);
        ctx.globalCompositeOperation = 'multiply';
      }
      ctx.fillStyle = color;
      ctx.fillRect(0, 0, w, h);
      ctx.globalCompositeOperation = 'destination-in';
      ctx.drawImage(image, 0, 0);
      return canvas;
    }
    ctx.drawImage(image, 0, 0);
    const pixels = ctx.getImageData(0, 0, w, h);
    const data = pixels.data;
    const [tr, tg, tb] = (tint ?? '255, 255, 255').split(',').map(Number);
    for (let i = 0; i < data.length; i += 4) {
      const luma = (0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2]) / 255;
      let alpha = luma * data[i + 3];
      if (paint === 'wisp') {
        const px = (i / 4) % w;
        const py = Math.floor(i / 4 / w);
        const dist = Math.hypot((px + 0.5) / w - 0.5, (py + 0.5) / h - 0.5) * 2;
        alpha *= Math.max(0, 1 - dist);
      }
      if (paint !== 'self') {
        data[i] = tr;
        data[i + 1] = tg;
        data[i + 2] = tb;
      }
      data[i + 3] = alpha;
    }
    ctx.putImageData(pixels, 0, 0);
    return canvas;
  };

  const sheetFor = (part) => {
    const look = STATUS_LOOP_PAINT[part.sprite];
    if (!look?.src) return null;
    const key = `${part.sprite}|${part.tint ?? ''}`;
    if (sheets.has(key)) return sheets.get(key);
    const image = sheetImage(look.src);
    if (!image) return null;
    const sheet = processSheet(image, look.paint, part.tint);
    sheets.set(key, sheet);
    return sheet;
  };

  /** A texture the loop's parts share (one upload), made once per key; null until it can be. */
  const loopTextureFor = (part) => {
    const radial = STATUS_LOOP_PAINT[part.sprite]?.paint === 'radial';
    const key = radial ? `radial|${part.tint ?? ''}` : `${part.sprite}|${part.tint ?? ''}`;
    if (loopTextures.has(key)) return loopTextures.get(key);
    let canvas = null;
    if (radial) {
      canvas = document.createElement('canvas');
      canvas.width = LOOP_RADIAL_PX;
      canvas.height = LOOP_RADIAL_PX;
      const ctx = canvas.getContext('2d');
      if (!ctx) return null;
      const r = LOOP_RADIAL_PX / 2;
      const gradient = ctx.createRadialGradient(r, r, 0, r, r, r);
      gradient.addColorStop(0, `rgba(${part.tint ?? '255, 255, 255'}, 1)`);
      gradient.addColorStop(1, `rgba(${part.tint ?? '255, 255, 255'}, 0)`);
      ctx.fillStyle = gradient;
      ctx.fillRect(0, 0, LOOP_RADIAL_PX, LOOP_RADIAL_PX);
    } else {
      canvas = sheetFor(part);
    }
    if (!canvas) return null;
    const texture = canvasTexture(canvas);
    // Sampled like the canvas drawImage it replaces: no mips, so a frame never bleeds its neighbours.
    texture.generateMipmaps = false;
    texture.minFilter = three.LinearFilter;
    loopTextures.set(key, texture);
    return texture;
  };

  /** Gives a part its own clone of the shared texture (its own frame offset, one GPU upload). */
  const dressLoopPiece = (piece) => {
    if (piece.material.map) return true;
    const texture = loopTextureFor(piece.part);
    if (!texture) return false;
    piece.material.map = texture.clone();
    piece.material.needsUpdate = true;
    return true;
  };

  /**
   * One part at `t` ms of the loop: its plane's place, turn, size, opacity and sprite frame, as
   * the stylesheet's keyframes put them (status-loop-frame.mjs). Card widths → px by `cardW`.
   */
  const poseLoopPiece = (piece, t, { cardW, sky, sideways }) => {
    const { mesh, material, part } = piece;
    const frame = loopPartFrame(part, t);
    if (!frame || !dressLoopPiece(piece)) {
      mesh.visible = false;
      return;
    }
    const offset = loopBoxOffset(frame, part, { sky, sideways });
    mesh.visible = true;
    mesh.position.x = offset.x * cardW;
    mesh.position.y = -offset.y * cardW;
    mesh.rotation.z = -frame.rotateDeg * DEG;
    mesh.scale.set(frame.w * cardW * frame.scale, frame.h * cardW * frame.scale, 1);
    material.opacity = Math.max(0, Math.min(1, frame.alpha));
    if (STATUS_LOOP_PAINT[part.sprite]?.paint !== 'radial') {
      material.map.repeat.set(1 / frame.cols, 1 / frame.rows);
      material.map.offset.set(frame.col / frame.cols, 1 - (frame.row + 1) / frame.rows);
    }
  };

  /** Poses every part of a card's loop; answers whether a part still waits for its sheet. */
  const poseLoop = (loop, now) => {
    const t = now - loop.start;
    let waiting = false;
    for (const layer of loop.layers) {
      for (const piece of layer.pieces) {
        poseLoopPiece(piece, t, layer);
        if (!piece.material.map && loopPartFrame(piece.part, t)) waiting = true;
      }
    }
    loop.waiting = waiting;
    return waiting;
  };

  // ── per card
  const addMesh = (entry, parent, geometry, material, { x = 0, y = 0, z = 0, w = 1, h = 1, order = 0 }) => {
    const mesh = new three.Mesh(geometry, material);
    mesh.position.set(x, y, z);
    mesh.scale.set(w, h, 1);
    mesh.renderOrder = order;
    parent.add(mesh);
    entry.meshes.push(mesh);
    return mesh;
  };

  const addCanvasPlane = (entry, parent, wPx, hPx, paint, layout) => {
    const { canvas, ctx } = makeCanvas(wPx, hPx);
    if (ctx) paint(ctx);
    const material = basicMaterial(canvasTexture(canvas));
    entry.owned.push(material);
    return addMesh(entry, parent, plane, material, { ...layout, w: wPx, h: hPx });
  };

  const buildCounter = (entry, root, plan, box) => {
    const size = plan.size * box.w;
    const [u, v] = plan.anchor;
    const x = u * box.w;
    const y = v * box.h;
    entry.art.push(COUNTER_BACK_ART, COUNTER_ART);
    const back = COUNTER_BACK.scale * size;
    addMesh(entry, root, disc, holdArt(COUNTER_BACK_ART).material, {
      x,
      y: y - COUNTER_BACK.drop * size,
      z: LAYER.counterBack.z,
      w: back,
      h: back,
      order: LAYER.counterBack.order,
    });
    addMesh(entry, root, disc, holdArt(COUNTER_ART).material, { x, y, z: LAYER.counter.z, w: size, h: size, order: LAYER.counter.order });
    // The old DOM damage counter: font-size = card width / 6 (half the coin), heavy, stroked, dropped shadow.
    const fontPx = size / 2;
    addCanvasPlane(entry, root, size * 1.4, size, (ctx) => {
      ctx.font = fontOf(fontPx, 900);
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.lineJoin = 'round';
      const cx = (size * 1.4) / 2;
      const cy = size / 2;
      ctx.lineWidth = COUNTER_TEXT.strokeEm * fontPx * 2;
      ctx.strokeStyle = COUNTER_TEXT.stroke;
      ctx.fillStyle = COUNTER_TEXT.stroke;
      ctx.strokeText(plan.digits, cx, cy + COUNTER_TEXT.dropEm * fontPx);
      ctx.fillText(plan.digits, cx, cy + COUNTER_TEXT.dropEm * fontPx);
      ctx.strokeText(plan.digits, cx, cy);
      ctx.fillStyle = COUNTER_TEXT.fill;
      ctx.fillText(plan.digits, cx, cy);
    }, { x, y, z: LAYER.text.z, order: LAYER.text.order });
  };

  const buildMarkers = (entry, root, plan, box, side) => {
    const size = plan.markerSize * box.w;
    for (const key of ['poison', 'burn']) {
      const anchor = plan[key];
      if (!anchor) continue;
      entry.art.push(BADGE_ART[key]);
      addMesh(entry, root, plane, holdArt(BADGE_ART[key]).material, {
        x: anchor[0] * box.w,
        y: anchor[1] * box.h,
        z: LAYER.marker.z,
        w: size,
        h: size,
        order: LAYER.marker.order,
      });
    }
    if (plan.conditionLabel) {
      const look = CONDITION_MARKER[plan.conditionLabel.text] ?? { ...DEFAULT_MARKER, code: plan.conditionLabel.text };
      const [u, v] = plan.conditionLabel.anchor;
      // The old DOM status marker: a filled circle with an inset shade; apply-view sizes the code at width / 4.
      const fontPx = box.w / 4;
      addCanvasPlane(entry, root, size, size, (ctx) => {
        ctx.beginPath();
        ctx.arc(size / 2, size / 2, size / 2, 0, Math.PI * 2);
        ctx.fillStyle = look.background;
        ctx.fill();
        ctx.lineWidth = 0.14 * fontPx * 2;
        ctx.strokeStyle = 'rgba(0, 0, 0, 0.35)';
        ctx.save();
        ctx.clip();
        ctx.stroke();
        ctx.restore();
        ctx.font = fontOf(fontPx * (look.code.length > 1 ? 0.8 : 1), 800);
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillStyle = look.color;
        ctx.fillText(look.code, size / 2, size / 2 + fontPx * 0.04);
      }, { x: u * box.w, y: v * box.h, z: LAYER.text.z, order: LAYER.text.order });
    }
    if (plan.abilityTab) {
      const [tw, th] = plan.abilityTabSize;
      entry.shared.push(`tab:${side}`);
      addMesh(entry, root, plane, tabMaterial(side).material, {
        x: plan.abilityTab[0] * box.w,
        y: plan.abilityTab[1] * box.h,
        z: LAYER.tab.z,
        w: tw * box.w,
        h: th * box.w,
        order: LAYER.tab.order,
      });
    }
  };

  const buildTokens = (entry, root, tokens, box) => {
    const ordered = [...tokens].sort((a, b) => (a.zIndex ?? 0) - (b.zIndex ?? 0));
    const row = energyRowPlan(
      ordered.map((token) => token.src),
      1,
      { aspect: box.h / box.w }
    );
    const size = row.tokenSize * box.w;
    row.tokens.forEach((token, i) => {
      const { src, double } = ordered[i];
      entry.art.push(src);
      // The old DOM energy token: single tokens are round-cropped discs; two-orb tokens keep their square art.
      addMesh(entry, root, double ? plane : disc, holdArt(src).material, {
        x: token.anchor[0] * box.w,
        y: token.anchor[1] * box.h,
        z: LAYER.token.z + i * 0.02,
        w: size,
        h: size,
        order: LAYER.token.order,
      });
    });
    for (const badge of row.badges) {
      const fontPx = badge.fontSize * box.w;
      const heightPx = 1.4 * fontPx;
      const ctxProbe = measureContext();
      if (ctxProbe) ctxProbe.font = fontOf(fontPx, 800);
      const textW = ctxProbe ? ctxProbe.measureText(badge.label).width : badge.label.length * 0.62 * fontPx;
      const widthPx = textW + 0.5 * fontPx;
      addCanvasPlane(entry, root, widthPx, heightPx, (ctx) => {
        roundedRectPath(ctx, 0, 0, widthPx, heightPx, heightPx / 2, heightPx / 2);
        ctx.fillStyle = PILL_BACKGROUND;
        ctx.fill();
        ctx.font = fontOf(fontPx, 800);
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillStyle = '#fff';
        ctx.fillText(badge.label, widthPx / 2, heightPx / 2);
      }, {
        x: badge.anchor[0] * box.w + widthPx / 2,
        // `margin-bottom: 0.3em` lifts the pill off the tokens' bottom line.
        y: badge.anchor[1] * box.h + 0.3 * fontPx + heightPx / 2,
        z: LAYER.text.z,
        order: LAYER.text.order,
      });
    }
  };

  const buildRings = (entry, ringRoot, placement, card) => {
    const { w, h } = card;
    const add = (key, material) => {
      entry.shared.push(key.key);
      const [W, H] = key.size;
      addMesh(entry, ringRoot, plane, material, { z: 0, w: W, h: H, order: LAYER.ring.order });
    };
    if (placement.selected) {
      const halo = selectedHalo(w, h);
      add(halo, halo.material);
      const ring = selectedRing(w, h);
      add(ring, ring.material);
    }
    if (placement.glow) {
      const glow = glowRing(String(placement.glow).trim() || GLOW.defaultRgb, w, h);
      if (!glow.painted) {
        paintGlow(glow, clock.now());
        glow.painted = true;
      }
      add(glow, glow.material);
    }
    if (placement.matPick === 'idle' || placement.matPick === 'picked') {
      const ring = matPickRing(placement.matPick, placement.side, w, h);
      if (!ring.painted) {
        paintMatPick(ring, clock.now());
        ring.painted = true;
      }
      add(ring, ring.material);
    }
  };

  // Each part is its own sprite plane posed per frame (no canvas repainted and re-uploaded per
  // frame), drawn in the stylesheet's order inside its layer.
  const buildLoop = (entry, root, sky, keys, card, sideways, now) => {
    const layers = statusLoopLayers(keys);
    const loopLayers = [];
    const addLayer = (parts, parent, z, order, isSky) => {
      if (parts.length === 0) return;
      const pieces = parts.map((part, index) => {
        const material = basicMaterial();
        entry.owned.push(material);
        const mesh = addMesh(entry, parent, plane, material, { z, order: order + (index + 1) * LOOP_PART_ORDER_STEP });
        mesh.visible = false;
        return { part, mesh, material };
      });
      loopLayers.push({ pieces, cardW: card.w, sky: isSky, sideways });
    };
    addLayer(layers.under, entry.cardRoot, LAYER.loopUnder.z - card.t, LAYER.loopUnder.order, false);
    addLayer(layers.card, entry.cardRoot, LAYER.loop.z, LAYER.loop.order, false);
    addLayer(layers.sky, sky, LAYER.loopSky.z, LAYER.loopSky.order, true);
    if (loopLayers.length === 0) return;
    entry.loop = { start: now, layers: loopLayers, waiting: false };
    poseLoop(entry.loop, frozenAt ?? now);
  };

  // ── the Tera crystal coat, on the card's face.
  const unitRgb = (palette, key) => {
    const rgb = Array.isArray(palette?.[key]) ? palette[key] : [255, 255, 255];
    return new three.Vector3(rgb[0] / 255, rgb[1] / 255, rgb[2] / 255);
  };

  /**
   * The coat's plane (tera-coat.mjs): the card and a margin for its glow. Premultiplied: its alpha
   * is the crystal covering the art, its colour past that is light.
   */
  const buildTeraCoat = (entry, instanceId, palette, w, h) => {
    const margin = TERA_COAT.margin * w;
    const W = w + 2 * margin;
    const H = h + 2 * margin;
    const material = new three.ShaderMaterial({
      vertexShader: TERA_COAT_VERTEX,
      fragmentShader: TERA_COAT_FRAGMENT,
      uniforms: {
        uPlane: { value: new three.Vector2(W / h, H / h) },
        uHalf: { value: new three.Vector2(w / (2 * h), 0.5) },
        uRadius: { value: (CORNER.x * w) / h },
        uDeep: { value: unitRgb(palette, 'deep') },
        uBody: { value: unitRgb(palette, 'cyan') },
        uHot: { value: unitRgb(palette, 'ice').lerp(new three.Vector3(1, 1, 1), 0.55) },
        uSeed: { value: (Math.abs(Number(instanceId)) || 0) % 977 },
        uTime: { value: 0 },
        uForm: { value: 1 },
        uSweep: { value: -0.2 },
        uBreath: { value: 1 },
        uFade: { value: 1 },
      },
      transparent: true,
      depthWrite: false,
      toneMapped: false,
      side: three.DoubleSide,
      blending: three.CustomBlending,
      blendEquation: three.AddEquation,
      blendSrc: three.OneFactor,
      blendDst: three.OneMinusSrcAlphaFactor,
      blendSrcAlpha: three.ZeroFactor,
      blendDstAlpha: three.OneFactor,
    });
    entry.owned.push(material);
    addMesh(entry, entry.cardRoot, plane, material, { z: LAYER.teraCoat.z, w: W, h: H, order: LAYER.teraCoat.order });
    return material;
  };

  /** The coat's star glint: a radial star with two crossed diamond rays. */
  const glintTexture = (palette) => {
    const S = TERA_GLINT_PX;
    const { canvas, ctx } = makeCanvas(S, S);
    if (ctx) {
      const c = S / 2;
      const radial = ctx.createRadialGradient(c, c, 0, c, c, Math.SQRT2 * c);
      radial.addColorStop(0, '#fff');
      radial.addColorStop(0.09, '#fff');
      radial.addColorStop(0.16, `rgba(${rgbOf(palette, 'ice')}, 0.85)`);
      radial.addColorStop(0.3, `rgba(${rgbOf(palette, 'cyan')}, 0.35)`);
      radial.addColorStop(0.48, `rgba(${rgbOf(palette, 'cyan')}, 0)`);
      ctx.fillStyle = radial;
      ctx.fillRect(0, 0, S, S);
      for (const turn of [0, 90]) {
        ctx.save();
        ctx.translate(c, c);
        ctx.rotate(turn * DEG);
        ctx.translate(-c, -c);
        const ray = ctx.createLinearGradient(0, 0, S, 0);
        ray.addColorStop(0, `rgba(${rgbOf(palette, 'ice')}, 0)`);
        ray.addColorStop(0.3, `rgba(${rgbOf(palette, 'ice')}, 0.9)`);
        ray.addColorStop(0.5, '#fff');
        ray.addColorStop(0.7, `rgba(${rgbOf(palette, 'ice')}, 0.9)`);
        ray.addColorStop(1, `rgba(${rgbOf(palette, 'ice')}, 0)`);
        ctx.beginPath();
        ctx.moveTo(0, c);
        ctx.lineTo(c, 0.44 * S);
        ctx.lineTo(S, c);
        ctx.lineTo(c, 0.56 * S);
        ctx.closePath();
        ctx.fillStyle = ray;
        ctx.fill();
        ctx.restore();
      }
    }
    return canvasTexture(canvas);
  };

  const buildTeraGlints = (entry, instanceId, palette, w, h) => {
    const texture = glintTexture(palette);
    entry.owned.push({ dispose: () => texture.dispose() });
    return teraSkinGlints(instanceId).map((glint) => {
      const material = basicMaterial(texture);
      entry.owned.push({ dispose: () => material.dispose() });
      const size = glint.size * w;
      const mesh = addMesh(entry, entry.cardRoot, plane, material, {
        x: (glint.x / 100 - 0.5) * w,
        y: (0.5 - glint.y / 100) * h,
        z: LAYER.teraGlint.z,
        w: size,
        h: size,
        order: LAYER.teraGlint.order,
      });
      return { mesh, material, size, delay: glint.delay };
    });
  };

  /** Poses the coat and its glints at `t` ms; `still` = motion off: the formed coat, held. */
  const paintTera = (tera, t, still) => {
    const elapsed = t - tera.start;
    const shown = still || elapsed >= 0;
    const coat = tera.coat.uniforms;
    coat.uForm.value = still ? 1 : teraCoatForm(elapsed);
    coat.uFade.value = shown ? 1 : 0;
    coat.uTime.value = still ? 0 : Math.max(0, elapsed) / 1000;
    coat.uSweep.value = still ? -0.2 : teraCoatSweep(elapsed);
    coat.uBreath.value = still ? 1 : teraCoatBreath(elapsed);
    const fade = still ? 1 : teraSkinFade(elapsed - TERA_COAT.formMs);
    for (const glint of tera.glints) {
      const frame = still ? { scale: 0, rotateDeg: 0, opacity: 0 } : teraGlintFrame(elapsed - TERA_COAT.formMs, glint.delay);
      glint.mesh.visible = frame.opacity > 0 && frame.scale > 0;
      glint.mesh.scale.set(glint.size * frame.scale, glint.size * frame.scale, 1);
      glint.mesh.rotation.z = -frame.rotateDeg * DEG;
      glint.material.opacity = frame.opacity * fade;
    }
  };

  const buildTera = (entry, instanceId, palette, card, now, formAt) => {
    // An entry (mat-fx/entry.js) says when its coat forms; any other card's forms as it goes on.
    if (Number.isFinite(formAt)) teraSince.set(instanceId, formAt);
    else if (!teraSince.has(instanceId)) teraSince.set(instanceId, now);
    const { w, h } = card;
    entry.tera = {
      start: teraSince.get(instanceId),
      coat: buildTeraCoat(entry, instanceId, palette, w, h),
      glints: buildTeraGlints(entry, instanceId, palette, w, h),
    };
    paintTera(entry.tera, frozenAt ?? now, motionReduced());
  };

  const clearEntry = (entry) => {
    entry.root.removeFromParent();
    entry.ringRoot.removeFromParent();
    entry.cardRoot.removeFromParent();
    for (const material of entry.owned) {
      material.map?.dispose();
      material.dispose();
    }
    for (const src of entry.art) dropArt(src);
    for (const key of entry.shared) dropShared(key);
  };

  // Card focus (design 067): the lifted card shows bare; the popup draws its own Energy and HUD.
  let suppressedId = null;
  const applySuppression = (instanceId, entry) => {
    entry.root.visible = instanceId !== suppressedId;
  };

  /** Hides the in-card overlays (coin, badges, tokens, status loop) of one card; null shows all. */
  const suppress = (instanceId) => {
    const next = Number.isFinite(instanceId) ? instanceId : null;
    if (disposed || next === suppressedId) return;
    suppressedId = next;
    for (const [id, entry] of entries) applySuppression(id, entry);
    onNeedsRender();
  };

  const remove = (instanceId) => {
    teraSince.delete(instanceId);
    const entry = entries.get(instanceId);
    if (!entry) return;
    entries.delete(instanceId);
    clearEntry(entry);
    onNeedsRender();
  };

  const keyOf = (placement, widthPx, tokens) =>
    JSON.stringify([
      widthPx,
      placement.side,
      placement.face,
      placement.rotation,
      placement.damage,
      placement.conditions,
      placement.abilityUsed,
      placement.selected,
      placement.glow,
      placement.matPick,
      placement.teraSkin ?? null,
      placement.teraFormAt ?? null,
      tokens.map((token) => [token.src, token.double, token.zIndex]),
    ]);

  const sync = (instanceId, placement, cardMesh, { widthPx, tokens = [] } = {}) => {
    if (disposed) return;
    if (!placement || !cardMesh || !(widthPx > 0)) {
      remove(instanceId);
      return;
    }
    const list = Array.isArray(tokens) ? tokens.filter((token) => token?.src) : [];
    const key = keyOf(placement, widthPx, list);
    const existing = entries.get(instanceId);
    if (existing && existing.key === key && existing.parent === cardMesh) return;
    if (existing) {
      entries.delete(instanceId);
      clearEntry(existing);
    }

    const w = widthPx;
    const h = (w * CARD_UNITS.h) / CARD_UNITS.w;
    const t = CARD_UNITS.t * cardScaleFor(w);
    const card = { w, h, t };
    const rotation = Number(placement.rotation) || 0;
    const sideways = isSideways(rotation);
    const box = sideways ? { w: h, h: w } : { w, h };
    const front = placement.face !== 'back';
    const seatYaw = rotation + (placement.side === 'opp' ? 180 : 0);

    // Footprint frame: the server turn undone, on the front face.
    const root = new three.Group();
    root.rotation.z = rotation * DEG;
    root.position.z = t / 2;
    // Card frame on the visible face (a face-down card is turned over).
    const cardRoot = new three.Group();
    cardRoot.position.z = t / 2;
    const ringRoot = new three.Group();
    ringRoot.position.z = (front ? 1 : -1) * (t / 2 + LAYER.ring.z);
    // Screen-upright: also undoes the far seat's 180° (opp-containers.css --status-fx-upright).
    const sky = new three.Group();
    sky.rotation.z = (seatYaw - rotation) * DEG;
    root.add(sky);
    cardMesh.add(root, cardRoot, ringRoot);

    const entry = { key, parent: cardMesh, root, cardRoot, ringRoot, meshes: [], owned: [], art: [], shared: [], loop: null, tera: null };
    entries.set(instanceId, entry);
    applySuppression(instanceId, entry);

    if (front) {
      const aspect = box.h / box.w;
      const counter = counterPlan(placement, { aspect });
      if (counter) buildCounter(entry, root, counter, box);
      buildMarkers(entry, root, markerPlan(placement, { aspect }), box, placement.side === 'opp' ? 'opp' : 'self');
      if (list.length > 0) buildTokens(entry, root, list, box);
      // status-loop.mjs statusLoopKeys over the placement's conditions (already in Checkup order).
      const keys = (placement.conditions ?? []).map((c) => STATUS_CONDITION_KEYS[c]).filter(Boolean);
      if (keys.length > 0) buildLoop(entry, root, sky, keys, card, sideways, clock.now());
    }
    if (front && placement.teraSkin) buildTera(entry, instanceId, placement.teraSkin, card, clock.now(), placement.teraFormAt);
    else teraSince.delete(instanceId);
    buildRings(entry, ringRoot, placement, card);
    onNeedsRender();
  };

  const update = (nowMs) => {
    if (disposed) return false;
    const now = Number.isFinite(nowMs) ? nowMs : clock.now();
    const still = motionReduced();
    if (still && frozenAt === null) frozenAt = now;
    if (!still) frozenAt = null;
    const t = frozenAt ?? now;
    let animating = false;
    for (const entry of entries.values()) {
      if (!entry.parent.visible) continue;
      if (entry.tera) {
        paintTera(entry.tera, t, still);
        animating = true;
      }
      if (!entry.loop) continue;
      // Held still, a part whose sheet loaded since is still posed once.
      if (!still || entry.loop.waiting) poseLoop(entry.loop, t);
      animating = true;
    }
    for (const entry of shared.values()) {
      if (entry.animated === 'glow') {
        if (!still) paintGlow(entry, t);
        animating = true;
      } else if (entry.animated === 'matpick') {
        if (!still) paintMatPick(entry, t);
        animating = true;
      } else if (entry.animated === 'pulse') {
        // `select-highlight-pulse`: the halo breathes in and out over 1.8 s, eased.
        const phase = (t % SELECTED.periodMs) / SELECTED.periodMs;
        const k = phase < 0.5 ? phase * 2 : (1 - phase) * 2;
        entry.material.opacity = k * k * (3 - 2 * k);
        animating = true;
      }
    }
    return animating && !still;
  };

  const count = () => [...entries.values()].reduce((sum, entry) => sum + entry.meshes.length, 0);

  const dispose = () => {
    if (disposed) return;
    for (const id of [...entries.keys()]) remove(id);
    disposed = true;
    plane.dispose();
    disc.dispose();
    for (const texture of loopTextures.values()) texture.dispose();
    loopTextures.clear();
    sheets.clear();
    sheetImages.clear();
    teraSince.clear();
  };

  return { sync, remove, suppress, update, count, dispose };
}
