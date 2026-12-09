// The three.js board's scene (design 074 §D3): camera matched to the CSS tilt, the table, the
// cards in play (C2), the piles, prizes, Stadium and zone counts (C3), both hands fanned with
// hover lift and the card-focus lowered pose (C4), in-card overlays and UI rings (C5), and
// on-demand rendering. `three` is the
// namespace from `import('three')`; this module never imports it statically.
import { projectToScreen, tableToWorld } from './board-camera.mjs';
import { diffModels, placementById } from './board-model.mjs';
import { CARD_UNITS, cardScaleFor } from './card-geometry.mjs';
import { createCardMeshPool } from './card-mesh.js';
import { createCardFrameDemand } from './card-frame-demand.mjs';
import { handGroupsOf, posesFor } from './card-poses.mjs';
import { createCountLabels, createStackBadges } from './count-labels.js';
import { createDropLights } from './drop-light.js';
import { createFramePacer } from './frame-pacer.mjs';
import { createFxLayer } from './fx/fx-layer.js';
import { FX_LAYER } from './fx/fx-layers.mjs';
import { createOverlayMeshes } from './overlay-meshes.js';
import { createPileMeshes } from './pile-mesh.js';
import { PILE_ZONES, pilePose, pileThicknessPx } from './pile-poses.mjs';
import { pileVisualCount } from './pile-stack.mjs';
import { compileForPass, createWarmupQueue } from './shader-warmup.mjs';
import { createTable } from './table-mesh.js';
import { createZoneRoleCue } from './zone-role-cue.js';
import { createStadiumEnvironment } from './stadium-environment-mesh.js';
import { createStadiumCardShadows } from './stadium-card-shadows.js';
import { tableBounds } from './table-uv.mjs';
import { easeOutCubic } from './tween.mjs';
import { DRAG_TILT, DRAG_TILT_STILL, createDragTilt, stepDragTilt } from '../image-logic/drag-tilt.mjs';
import { matTiltAngles } from '../deck-constructor/mat-tilt.mjs';

const DEG = Math.PI / 180;
/** A card moving between slots or stacks (design 074 §D3 "Cards"). */
const CARD_POSE_MS = 180;
/** Default flight of `lift` / `unlift` (card focus passes its own). */
const LIFT_FLIGHT_MS = 180;
const FOIL_ROLES = new Set(['root', 'stage']);
const SIDES = ['self', 'opp'];
/** Zones whose foil cards tilt toward the pointer (the old DOM mat ambient "Holo mat tilt"). Active stays flat. */
const POINTER_TILT_ZONES = new Set(['board']);
/** `.self-text { font-size: clamp(10px, 4vh, 20px) }` (self-containers.css), vh of the iframe. */
const COUNT_FONT = { minPx: 10, vh: 4, maxPx: 20 };
/** Card height per width of every card mesh (card-geometry.mjs). */
const CARD_HEIGHT_PER_WIDTH = CARD_UNITS.h / CARD_UNITS.w;
/** Lift of a card's underside off the cloth (card-mesh.js CARD_LIFT_PX, pile-mesh.js PILE_LIFT_PX). */
const CARD_LIFT_PX = 1.5;
/** Pose fields whose change re-poses a card (a tween) even when diffModels saw no move. */
const POSE_FIELDS = ['x', 'y', 'z', 'yawDeg', 'widthPx', 'face', 'hidden'];

const HAND_POSES = new Set(['normal', 'lowered']);
/** A picked-up card rises to its drag height over this long (design 074 D5 "Drag"). */
const LIFT_MS = 120;
/** Zone pick planes sit just over the cloth, under every card (CARD_LIFT_PX). */
const ZONE_PLANE_Z = 0.3;
/** Height of a resting card's face off the cloth (px), where an impact prefab stands. */
const IMPACT_FACE_Z = CARD_LIFT_PX + 1;
/** Drop-target light: index.css `.has-glow`'s default colour, as the mirror reads it. */
const DROP_GLOW_RGB = '120, 200, 255';
/**
 * The drop well (drop-light.js) lies under the resting cards (CARD_LIFT_PX) but a full px over the
 * cloth: nearer, the depth buffer's precision at the camera's distance hides it under the cloth.
 */
const DROP_LIGHT_Z = 1;
/** Foil programs compiled per idle slice by the shader warm-up: each is a large program. */
const FOIL_WARM_BATCH = 3;
const PLANE_ZONES = ['active', 'bench', 'prizes', 'board', 'hand', 'deck', 'discard', 'lostZone'];

/** Bounding rect of flat rects `{ x, y, w, h }`, or null for none. */
const unionRect = (rects) => {
  const list = (rects ?? []).filter((r) => r && Number.isFinite(r.x) && r.w > 0 && r.h > 0);
  if (list.length === 0) return null;
  const x = Math.min(...list.map((r) => r.x));
  const y = Math.min(...list.map((r) => r.y));
  return {
    x,
    y,
    w: Math.max(...list.map((r) => r.x + r.w)) - x,
    h: Math.max(...list.map((r) => r.y + r.h)) - y,
  };
};

/**
 * The flat footprint of each droppable zone (design 074 D5): the zone rect, the union of its
 * slots (bench, prizes), the hand strip's card band, and the shared Stadium slot (side null).
 */
function zonePlaneRects(layout) {
  const out = [];
  if (!layout) return out;
  for (const side of SIDES) {
    const zones = layout[side];
    if (!zones) continue;
    for (const zone of PLANE_ZONES) {
      let rect = null;
      if (zone === 'hand') {
        const cardH = zones.cardBox?.hand?.h ?? 0;
        const width = zones.hand?.width ?? 0;
        const base = zones.hand?.baselineY;
        if (cardH > 0 && width > 0 && Number.isFinite(base)) {
          rect = { x: -width / 2, y: side === 'opp' ? base - cardH : base, w: width, h: cardH };
        }
      } else {
        rect = Array.isArray(zones[zone]) ? unionRect(zones[zone]) : unionRect([zones[zone]]);
      }
      if (rect) out.push({ side, zone, rect });
    }
  }
  const stadium = unionRect([layout.stadium]);
  if (stadium) out.push({ side: null, zone: 'stadium', rect: stadium });
  return out;
}

const samePose = (a, b) => Boolean(a && b) && POSE_FIELDS.every((field) => a[field] === b[field]);

const defaultRequestFrame = (fn) => globalThis.requestAnimationFrame?.(fn) ?? globalThis.setTimeout(fn, 16);
const defaultCancelFrame = (id) => (globalThis.cancelAnimationFrame ?? globalThis.clearTimeout)?.(id);

const isPoint = (offset) =>
  offset && Number.isFinite(offset.x) && Number.isFinite(offset.y) && Number.isFinite(offset.ms);

/**
 * Screen offset at `elapsed` ms along a keyframe list `{ x, y, ms }` (ms from the shake's start,
 * ascending), interpolated linearly; past the last key it holds the last key.
 */
function offsetAt(keys, elapsed) {
  if (elapsed <= keys[0].ms) return keys[0];
  for (let i = 1; i < keys.length; i += 1) {
    const prev = keys[i - 1];
    const next = keys[i];
    if (elapsed <= next.ms) {
      const span = next.ms - prev.ms;
      const t = span > 0 ? (elapsed - prev.ms) / span : 1;
      return { x: prev.x + (next.x - prev.x) * t, y: prev.y + (next.y - prev.y) * t };
    }
  }
  return keys[keys.length - 1];
}

/**
 * @param {{ host: HTMLElement, canvas: HTMLCanvasElement, renderer: import('three').WebGLRenderer,
 *   textures: { acquire: Function, release: Function },
 *   clock: ReturnType<typeof import('./scene-clock.js').createSceneClock>,
 *   three: typeof import('three'), RoomEnvironment?: Function|null,
 *   foil?: { recordFor: (placement: object) => object|null, createMaterial: Function,
 *     uv?: Function|object }|null, motionReduced?: () => boolean, pointerTiltEnabled?: () => boolean,
 *   requestFrame?: (fn: FrameRequestCallback) => number, cancelFrame?: (id: number) => void,
 *   onRender?: ((frame: { cardsMoving: boolean, kind: 'change'|'ambient'|'motion', shadowPass: boolean,
 *     ms: number, calls: number, triangles: number }) => void)|null, UnrealBloomPass?: Function|null }} deps
 *   The scene does not own `renderer`, `textures` or `clock`; its `dispose()` leaves them to the caller.
 *   `foil` (card-mesh.js) dresses the visible card of a stack in its TCG Live foil; null = none.
 *   `onRender` hears every drawn frame and whether a card was still tweening in it (the board
 *   mirror re-syncs its rects from it, board3d.js), plus the frame's kind, whether it redrew the
 *   shadow map, its CPU ms and the board pass's draw calls (the `?perf=1` readout, perf-hud.js).
 *   `UnrealBloomPass` (the vendored addon) blooms attack FX (design 075); null = no bloom.
 * @returns {{ applyModel: (model: object) => void, setLayout: (layout: object) => void,
 *   setCamera: (desc: ReturnType<typeof import('./board-camera.mjs').cameraFromCssTilt>) => void,
 *   setViewport: (size: { w: number, h: number }) => void, invalidate: () => void, render: () => void,
 *   rects: () => Record<string, { left: number, top: number, width: number, height: number }>,
 *   zoneRects: () => Record<string, { left: number, top: number, width: number, height: number }>,
 *   artRects: () => { left: number, top: number, width: number, height: number }[],
 *   hitTest: (clientX: number, clientY: number, options?: { ignore?: number|null }) =>
 *     ({ instanceId: number|null, side: string|null, zone: string, index?: number, pile?: true,
 *     plane?: true, point: number[] })|null, refreshCards: () => void,
 *   warmShaders: (root: import('three').Object3D) => void, warmFoil: (materials: import('three').Material[]) => void,
 *   liftCard: (id: number, o: { z?: number, clientX: number, clientY: number }) => boolean,
 *   moveLifted: (clientX: number, clientY: number) => void,
 *   dropCard: (id: number, o?: { holdMs?: number }) => void,
 *   setZoneHighlight: (side: 'self'|'opp'|null, zone: string, on: boolean, level?: 'ready'|'hover') => void,
 *   setCardHighlight: (id: number|null) => void,
 *   shake: (offsets: { x: number, y: number, ms: number }[]) => Promise<void>,
 *   tween: (instanceId: number, poseFn: (t: number) => object, ms: number,
 *     options?: { ease?: (t: number) => number, still?: boolean }) => Promise<void>,
 *   lift: (instanceId: number, pose: { rect: object, tiltXDeg?: number, lift?: number,
 *     rotateZDeg?: number, flipDeg?: number, ms?: number, ease?: (t: number) => number }) => Promise<void>,
 *   unlift: (instanceId: number, options?: { ms?: number, ease?: (t: number) => number }) => Promise<void>,
 *   drive: (instanceId: number, offsetAt: (elapsedMs: number) => object|null, ms: number) => Promise<void>,
 *   cardFx: (instanceId: number, fx: { at: (elapsedMs: number) => ({ dissolve?: number, rim?: number }|null),
 *     ms: number, cut?: boolean, edgeRgb?: number[], rimRgb?: number[] }) => Promise<void>,
 *   cardTablePose: (instanceId: number) => object|null, cardFrontMap: (instanceId: number) => object|null,
 *   cardModelRect: (instanceId: number) => { left: number, top: number, width: number, height: number }|null,
 *   pinCard: (instanceId: number) => boolean, unpinCard: (instanceId: number, o?: { ms?: number }) => void,
 *   retainCard: (instanceId: number) => boolean, releaseCard: (instanceId: number) => void,
 *   spawnGhostCard: (o: { src?: string|null, backSrc?: string|null, face?: 'front'|'back',
 *     widthPx?: number }) => number|null, removeGhostCard: (id: number) => void,
 *   fx: { add: Function, active: () => boolean, impactsActive: () => boolean, setImpacts: Function,
 *     tiltDeg: () => number },
 *   playShuffle: (side: 'self'|'opp', zone: string, o?: { count?: number }) => number,
 *   setUiState: (id: number, patch: object) => void, setMat: (spec: object|null) => void,
 *   setHover: (instanceId: number|null) => void, setHandPose: (pose: 'normal'|'lowered') => void,
 *   setPointerTilt: (instanceId: number|null, clientX?: number, clientY?: number) => void,
 *   inspect: () => { scene: import('three').Scene, camera: import('three').PerspectiveCamera,
 *     host: HTMLElement, canvas: HTMLCanvasElement, layout: object|null, cameraDesc: object|null, model: object|null, uiState: Map<number, object>,
 *     cards: ReturnType<typeof createCardMeshPool>, piles: ReturnType<typeof createPileMeshes>,
 *     labels: ReturnType<typeof createCountLabels>, badges: ReturnType<typeof createStackBadges>,
 *     overlays: ReturnType<typeof createOverlayMeshes>,
 *     hover: number|null, handPose: 'normal'|'lowered', lifted: number|null, focusLifted: number|null },
 *   dispose: () => void, clock: object }}
 */
export function createBoardScene({
  host,
  canvas,
  renderer,
  textures,
  clock,
  three,
  RoomEnvironment = null,
  foil = null,
  motionReduced = () => false,
  pointerTiltEnabled = () => true,
  requestFrame = defaultRequestFrame,
  cancelFrame = defaultCancelFrame,
  onRender = null,
  UnrealBloomPass = null,
}) {
  const scene = new three.Scene();
  scene.name = 'board3d';
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = three.PCFSoftShadowMap;
  // Shadows are redrawn only on frames that follow a change (render below): an ambient frame
  // (foil, Tera, status loop, glow) moves no caster, so it reuses the last shadow map.
  renderer.shadowMap.autoUpdate = false;
  renderer.shadowMap.needsUpdate = true;

  // The table frame of board-layout.mjs, turned by the tilt about the pivot (board-camera.mjs).
  const tableFrame = new three.Group();
  tableFrame.name = 'board3d-table-frame';
  scene.add(tableFrame);

  const table = createTable({ scene, textures, three, renderer, RoomEnvironment });
  tableFrame.add(table.group);
  // Design 077 (prototype): a Stadium's place under the board; off until setStadiumEnvironment.
  const environment = createStadiumEnvironment({
    three,
    renderer,
    parent: tableFrame,
    motionReduced,
    onNeedsRender: () => invalidate(),
  });
  // The table's materials carry the cutout from the start, off (uCutoutOn 0) while no board shows,
  // so showing one never recompiles them.
  table.setCutout(environment.cutout);
  // Where a Stadium shows, the cards' and piles' shadows on its ground (the cloth that took them is
  // cut away there), in its light.
  const groundShadows = createStadiumCardShadows({ three, parent: tableFrame, cutout: environment.cutout });
  /** The sun the key light follows (a Stadium's), or null: the table's own light. */
  let groundSun = null;

  // Piles and count labels sit in the table frame, so they tilt with the cloth.
  const pilesGroup = new three.Group();
  pilesGroup.name = 'board3d-piles';
  tableFrame.add(pilesGroup);
  const labelsGroup = new three.Group();
  labelsGroup.name = 'board3d-count-labels';
  tableFrame.add(labelsGroup);
  // Invisible pick targets for each zone (a drop onto an empty zone), lit as the drop target.
  // Design 094: the swapped-zones cue lies on the cloth under the cards and under the drop well.
  const zoneRolesGroup = new three.Group();
  zoneRolesGroup.name = 'board3d-zone-roles';
  tableFrame.add(zoneRolesGroup);
  const zoneRoleCue = createZoneRoleCue({ three, group: zoneRolesGroup });
  const zonePlanesGroup = new three.Group();
  zonePlanesGroup.name = 'board3d-zone-planes';
  tableFrame.add(zonePlanesGroup);
  const zonePlanes = new Map();
  const dropLights = createDropLights({ three, group: zonePlanesGroup, z: DROP_LIGHT_Z, motionReduced });

  const camera = new three.PerspectiveCamera(30, 1, 1, 10000);
  let cameraDesc = null;
  // Design 075: attack FX in this scene, on this context, through this camera.
  const fxLayer = createFxLayer({
    three,
    renderer,
    scene,
    camera,
    clock,
    tiltDeg: () => cameraDesc?.tiltDeg ?? 0,
    UnrealBloomPass,
    motionReduced,
  });
  let layout = null;
  let model = null;
  /** Last pose given to each card mesh, so a pose change without a diff move still tweens. */
  const appliedPoses = new Map();
  /**
   * Design 089: cards the model no longer poses whose mesh an effect still uses (a knocked-out
   * stack waiting for its scene, a card in flight, a ghost). Freed when the effect lets go.
   */
  const orphans = new Set();
  let nextGhostId = -1;
  /** Height of each pile's top surface off its resting height (flat px), by `side:zone`. */
  const pileTops = new Map();
  /** Hand card under the pointer (its fan slot lifts) and the near hand's pose (card focus). */
  let hover = null;
  let handPose = 'normal';
  /** The card being dragged (liftCard → dropCard) and one dropped with a hold, awaiting its view. */
  let lifted = null;
  let held = null;
  /** The drop target's light: one card (a glow ring) and the lit zones' levels ('ready'|'hover'), by `side:zone`. */
  let litCard = null;
  const litZones = new Map();
  const uiState = new Map();
  let shakeOffset = { x: 0, y: 0 };
  let stopShake = null;
  let disposed = false;
  // rects()/hitTest advance the card tweens between frames (card-frame-demand.mjs): a frame after a
  // call that finished a tween still reports the cards moved, so `onRender` listeners (the mirror's
  // rect sync) see the final pose; with frames far apart a whole tween can even start and end
  // between two frames, which `posedSinceRender` covers.
  const cardDemand = createCardFrameDemand();
  let posedSinceRender = false;
  const advanceCards = () => {
    pool.update(clock.now());
    cardDemand.advancedBetweenFrames(pool.moving(), pacer.pending());
  };

  const contextLost = () => {
    try {
      return renderer.getContext().isContextLost();
    } catch {
      return true;
    }
  };

  // Cards live in world space: card-mesh.js places them with tableToWorld (the camera's tilt).
  const cardsGroup = new three.Group();
  cardsGroup.name = 'board3d-cards';
  scene.add(cardsGroup);
  const raycaster = new three.Raycaster();

  /**
   * Renders one frame. Motion (a card, pile or attack FX moving) asks for the next frame at once;
   * a frame wanted only by an ambient loop (foil, overlays) comes at the pacer's ambient rate.
   * `kind` 'change' = something changed since the last frame (the shadow map is redrawn).
   */
  const render = (kind = 'change') => {
    if (disposed || contextLost()) return;
    const startedAt = globalThis.performance?.now?.() ?? Date.now();
    const now = clock.now();
    const cardsAnimating = pool.update(now);
    overlays.suppress(pool.liftedId());
    const cardsMoving = cardDemand.drawn(pool.moving());
    const pilesMoving = piles.update(now);
    const overlaysAnimating = overlays.update(now);
    const lightsAnimating = dropLights.update(now);
    const rolesMoving = zoneRoleCue.update(now);
    const environmentAnimating = environment.update(now, camera);
    const sunMoved = syncGroundShadows(environment.active() ? environment.lighting() : null);
    const shadowPass = kind === 'change' || cardsMoving || pilesMoving || sunMoved;
    renderer.shadowMap.needsUpdate = shadowPass;
    if (environment.active()) renderUnderEnvironment();
    else renderer.render(scene, camera);
    // The board pass's counts: the FX passes below reset renderer.info as they draw.
    const calls = renderer.info?.render?.calls ?? 0;
    const triangles = renderer.info?.render?.triangles ?? 0;
    const fxRunning = fxLayer.active() && fxLayer.render();
    if (!warmQueued) warmBoardShaders();
    if (cardsMoving || pilesMoving || fxRunning || rolesMoving) invalidate();
    else if (cardsAnimating || overlaysAnimating || lightsAnimating || environmentAnimating) pacer.invalidateAmbient();
    onRender?.({
      cardsMoving: cardsMoving || posedSinceRender,
      kind: cardsMoving || pilesMoving || fxRunning ? 'motion' : kind,
      shadowPass,
      ms: (globalThis.performance?.now?.() ?? Date.now()) - startedAt,
      calls,
      triangles,
    });
    posedSinceRender = false;
  };

  /**
   * With a Stadium showing: the key light along its sun, and the shadows of every card and pile
   * resting on the table (the hands' cards fan over the edges, not on the ground) laid on its
   * ground; without one, the table's own light and no ground shadows. True when the sun moved
   * (the shadow map is redrawn).
   */
  const syncGroundShadows = (lighting) => {
    const sun = lighting?.sun ?? null;
    const moved = sun?.join(',') !== groundSun?.join(',');
    if (moved) {
      table.setSun(sun);
      groundSun = sun;
    }
    let footprints = [];
    if (lighting) {
      const hand = new Set((model?.placements ?? []).filter((p) => p.zone === 'hand').map((p) => p.instanceId));
      footprints = [...pool.restingPoses().filter((pose) => !hand.has(pose.id)), ...piles.footprints()];
    }
    groundShadows.update({ lighting, footprints });
    return moved;
  };

  /**
   * Design 077: the environment's plate laid on the canvas, then the board over it with the depth
   * cleared, so cards, piles and labels always lie on top and the ground under them can rise freely.
   */
  const renderUnderEnvironment = () => {
    const autoClear = renderer.autoClear;
    environment.drawPlate(scene, camera);
    renderer.clearDepth();
    renderer.autoClear = false;
    renderer.render(scene, camera);
    renderer.autoClear = autoClear;
  };

  // ── shader warm-up (shader-warmup.mjs): once the board has drawn, while it idles, the programs
  // of what the board only makes on demand are compiled, each in its pass's state.
  const warmups = createWarmupQueue();
  let warmQueued = false;
  /** Foil materials kept for their programs, with the geometry their stand-in meshes share. */
  let foilWarm = null;

  /** Runs `fn` with a 1×1 target that stands in for any offscreen pass's (shadow map, FX target). */
  const withStandInTarget = (fn) => {
    const stand = new three.WebGLRenderTarget(1, 1, { depthBuffer: false });
    try {
      fn(stand);
    } finally {
      stand.dispose();
    }
  };

  const compileInPass = (stand) => (pass, root) =>
    compileForPass(renderer, root, camera, {
      lightsFrom: scene,
      target: pass === 'board' ? null : stand,
      layer: pass === 'fx' ? FX_LAYER : null,
    });

  const warmBoardShaders = () => {
    warmQueued = true;
    warmups.add(() => withStandInTarget((stand) => pool.warmShaders(compileInPass(stand))));
    warmups.add(() => withStandInTarget((stand) => fxLayer.warmShaders(stand)));
    warmups.add(() => compileInPass(null)('board', dropLights.warmRoot()));
  };

  /** Compiles the materials under `root` for the board's own pass when the board next idles. */
  const warmShaders = (root) => {
    if (disposed || !root) return;
    warmups.add(() => {
      if (!disposed) compileForPass(renderer, root, camera, { lightsFrom: scene });
    });
  };

  /**
   * Takes the foil's warm-up materials (one per shader, tcgl-foil-material.js) and compiles them a
   * few per idle slice: each is a large program. Kept until dispose, so their programs stay.
   */
  const warmFoil = (materials) => {
    const list = Array.isArray(materials) ? materials.filter((material) => material?.isMaterial) : [];
    if (disposed || foilWarm || list.length === 0) {
      for (const material of list) material.dispose();
      return;
    }
    const geometry = new three.PlaneGeometry(1, 1);
    foilWarm = { geometry, materials: list };
    for (let start = 0; start < list.length; start += FOIL_WARM_BATCH) {
      const batch = new three.Group();
      for (const material of list.slice(start, start + FOIL_WARM_BATCH)) batch.add(new three.Mesh(geometry, material));
      warmShaders(batch);
    }
  };

  const pacer = createFramePacer({ onFrame: render, requestFrame, cancelFrame });
  const invalidate = () => {
    if (disposed) return;
    pacer.invalidate();
  };

  const pool = createCardMeshPool({
    group: cardsGroup,
    three,
    textures,
    clock,
    foil,
    motionReduced,
    onNeedsRender: invalidate,
    onUnretained: (id) => freeIfOrphan(id),
    viewOrigin: () => canvasBox() ?? { left: 0, top: 0 },
  });

  const piles = createPileMeshes({
    group: pilesGroup,
    three,
    textures,
    clock,
    motionReduced,
    onNeedsRender: invalidate,
  });
  const labels = createCountLabels({ group: labelsGroup, three });
  const badges = createStackBadges({ three });
  const overlays = createOverlayMeshes({ three, textures, clock, motionReduced, onNeedsRender: invalidate });

  table.onChange(invalidate);

  const fx = {
    /** Starts an FX entry (`frame(nowMs, canvas) → keep?`); returns its remover. */
    add: (entry) => {
      const remove = fxLayer.add(entry);
      invalidate();
      return remove;
    },
    active: () => fxLayer.active(),
    impactsActive: () => fxLayer.impactsActive(),
    setImpacts: (host) => {
      fxLayer.setImpacts(host);
      invalidate();
    },
    tiltDeg: () => cameraDesc?.tiltDeg ?? 0,
    /** Starts loading element textures by file name, so a scene's later beats find them ready. */
    warm: (names) => {
      for (const name of Array.isArray(names) ? names : []) fxLayer.elements.textures.get(name);
    },
  };

  /**
   * Design 075: where an impact prefab on a card sits — its face centre in the world, the table's
   * axes, its drawn height and its seat turn (impact-stage.js scene host). Null when not drawn.
   */
  const impactPlacement = (id) => {
    if (disposed || !cameraDesc) return null;
    const pose = pool.tablePoseOf(id);
    if (!pose) return null;
    const rad = (cameraDesc.tiltDeg ?? 0) * DEG;
    const yaw = (((pose.yawDeg ?? 0) % 360) + 360) % 360;
    return {
      centre: tableToWorld({ x: pose.x, y: pose.y, z: pose.z + IMPACT_FACE_Z }, cameraDesc),
      table: { x: [1, 0, 0], y: [0, Math.cos(rad), -Math.sin(rad)], z: [0, Math.sin(rad), Math.cos(rad)] },
      heightPx: pose.heightPx,
      turnDeg: Math.abs(yaw - 180) < 90 ? 180 : 0,
    };
  };

  /** Design 075: moves a card along an attack lane on top of its own pose (card-mesh.js drive). */
  const drive = (id, offsetAt, ms) => {
    if (disposed) return Promise.resolve();
    const done = pool.drive(id, offsetAt, ms);
    invalidate();
    return done;
  };

  /**
   * Design 078: a shader effect on a card (card-mesh.js `cardFx`: dissolve, rim). While a burn
   * (`cut`) runs the FX layer stays active, so the card's ember line is drawn and bloomed.
   */
  const cardFx = (id, spec) => {
    if (disposed) return Promise.resolve();
    let running = true;
    const done = pool.cardFx(id, spec).then(() => {
      running = false;
    });
    if (spec?.cut) fx.add({ frame: () => running });
    else invalidate();
    return done;
  };

  /** A screen-px shake moves the image, so it shifts the view window, not the eye. */
  const applyViewOffset = () => {
    if (!cameraDesc) return;
    const view = cameraDesc.viewOffset;
    camera.setViewOffset(
      view.fullWidth,
      view.fullHeight,
      view.x - shakeOffset.x,
      view.y - shakeOffset.y,
      view.width,
      view.height
    );
  };

  const setCamera = (desc) => {
    if (disposed || !desc) return;
    cameraDesc = desc;
    camera.fov = desc.fov;
    camera.aspect = desc.aspect;
    camera.near = desc.near;
    camera.far = desc.far;
    camera.position.set(...desc.position);
    camera.up.set(...desc.up);
    camera.lookAt(...desc.target);
    tableFrame.rotation.x = -desc.tiltDeg * DEG;
    camera.updateProjectionMatrix();
    applyViewOffset();
    pool.setCamera(desc);
    invalidate();
  };

  const setViewport = ({ w, h } = {}) => {
    if (disposed || !(w > 0 && h > 0)) return;
    renderer.setSize(Math.round(w), Math.round(h), false);
    if (!cameraDesc) {
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
    }
    invalidate();
  };

  const setLayout = (next) => {
    if (disposed || !next) return;
    layout = next;
    table.setLayout(next);
    environment.setLayout(next);
    zoneRoleCue.setLayout(next);
    groundShadows.setBounds(tableBounds(next));
    syncZonePlanes();
    syncCards(model, model, { relayout: true });
    syncPiles(model);
    invalidate();
  };

  const setMat = (spec) => {
    if (disposed) return;
    table.setMat(spec);
    invalidate();
  };

  /**
   * Design 077: the Stadium board the view wants (`key`, or null for the mat). True when that
   * changed: the caller then queues `playStadiumEnvironment` (the reveal, swap or dissolve; returns
   * its hold) or calls `settleStadiumEnvironment` (snap) when no animation may play.
   */
  const setStadiumEnvironment = (key) => !disposed && environment.setTarget(key);
  const playStadiumEnvironment = () => {
    if (disposed) return 0;
    const hold = environment.play();
    invalidate();
    return hold;
  };
  const settleStadiumEnvironment = () => {
    if (disposed) return;
    environment.settle();
    invalidate();
  };

  /**
   * Design 094: the swapped-zones cue (zone-role-cue.js). The view sets what it shows at once; a
   * flip whose scene is queued holds its sides (`holdZoneRoles`) until the FX queue plays it
   * (`playZoneRoles`, returns its length) or drops it (`settleZoneRoles`, a snap to the view).
   */
  const holdZoneRoles = (sides) => {
    if (!disposed) zoneRoleCue.hold(sides);
  };
  const playZoneRoles = () => {
    if (disposed) return 0;
    const ms = zoneRoleCue.play(clock.now());
    invalidate();
    return ms;
  };
  const settleZoneRoles = () => {
    if (disposed) return;
    zoneRoleCue.settle();
    invalidate();
  };

  /** The visible card of a stack (no offset, not a Tool/Energy) keeps its foil, as apply-view does. */
  const foilRecordOf = (placement) => {
    if (!foil || placement.face !== 'front' || !FOIL_ROLES.has(placement.role)) return null;
    const [right, up] = placement.stackOffset ?? [0, 0];
    if (right !== 0 || up !== 0) return null;
    try {
      return foil.recordFor?.(placement) ?? null;
    } catch (error) {
      console.warn('board3d: foil lookup failed', error);
      return null;
    }
  };

  const facesOf = (placement) => ({
    src: placement.face === 'front' ? placement.src : null,
    backSrc: placement.backSrc,
    face: placement.face,
    foilRecord: foilRecordOf(placement),
  });

  /** The Stadium as a card for the pool: face up, no sleeve, no foil (role outside FOIL_ROLES). */
  const stadiumCardOf = (stadium) => ({
    instanceId: stadium.instanceId,
    face: 'front',
    src: stadium.src,
    backSrc: null,
    role: 'stadium',
  });

  const isStadium = (source, id) => source?.stadium?.instanceId === id;

  /** What the pool draws for an instance id: its placement, or the Stadium. */
  const cardOf = (source, id) =>
    isStadium(source, id) ? stadiumCardOf(source.stadium) : placementById(source, id);

  /**
   * Reconciles the card meshes with `next` (§D3 "Reconcile"): new cards appear at their pose,
   * moved or restyled ones tween there, cards without a pose (hand, deck, buried discard /
   * Lost Zone cards, Energy tokens) or gone from the view are released. A card whose pose
   * changed without a move (a discard top settling as its pile shrinks) tweens too; the Stadium
   * re-dresses when it changes (a facing toggle turns it 180°). `relayout` snaps every card to
   * the new layout; `refresh` re-applies every card's faces (the foil manifest arrived).
   */
  function syncCards(prev, next, { relayout = false, refresh = false } = {}) {
    const handOptions = { hover: hover === null ? null : { instanceId: hover }, lowered: handPose === 'lowered' };
    const poses = layout && next ? posesFor(next, layout, handOptions) : new Map();
    for (const id of pool.ids()) {
      if (poses.has(id)) {
        orphans.delete(id);
        continue;
      }
      if (lifted?.id === id) endLift();
      if (held?.id === id) endHold();
      // An effect still uses this mesh: it stays, overlays and all, until the effect lets go.
      if (pool.retained(id)) orphans.add(id);
      else freeCard(id);
    }
    const diff = diffModels(prev, next);
    for (const [id, pose] of poses) {
      const card = cardOf(next, id);
      if (!pool.has(id)) {
        pool.acquire(id, { widthPx: pose.widthPx });
        pool.setDim(id, Boolean(uiState.get(id)?.pending));
        pool.setFaces(id, facesOf(card));
        pool.setHidden(id, hiddenOf(id, pose));
        pool.setPose(id, pose, 0);
        appliedPoses.set(id, pose);
        continue;
      }
      const restyled = diff.restyled.has(id) || (isStadium(next, id) && diff.stadiumChanged);
      if (restyled || refresh) {
        pool.setFaces(id, facesOf(card));
        pool.setHidden(id, hiddenOf(id, pose));
      }
      const posed = !samePose(appliedPoses.get(id), pose);
      if (posed && held?.id === id) endHold();
      // A held card stays under the pointer; dropCard sends it to its latest pose.
      if (lifted?.id !== id) {
        if (relayout) pool.setPose(id, pose, 0);
        else if (restyled || posed || diff.moved.has(id)) pool.setPose(id, pose, CARD_POSE_MS);
      }
      appliedPoses.set(id, pose);
    }
    syncStackBadges(next);
    // A pinned card still shows where it stood, so it keeps the overlays it had there.
    for (const id of poses.keys()) if (!pool.pinned(id)) syncOverlaysOf(next, id);
  }

  /** Frees a card the model does not pose: its overlays and its mesh. */
  function freeCard(id) {
    orphans.delete(id);
    overlays.remove(id);
    pool.release(id);
    appliedPoses.delete(id);
  }

  /** The last effect let go of card `id`: free it if the model dropped it meanwhile. */
  function freeIfOrphan(id) {
    if (disposed || !orphans.has(id)) return;
    freeCard(id);
    invalidate();
  }

  /**
   * Design 089: freezes a card where it stands and keeps its mesh, whatever the next models say,
   * until `unpinCard`: a knocked-out stack waits whole in its slot for its scene, a switched card
   * for its slide. False when the scene does not draw the card.
   */
  const pinCard = (id) => {
    if (disposed) return false;
    if (pool.pinned(id)) return true;
    if (!pool.pinPose(id)) return false;
    pool.retain(id);
    return true;
  };

  /**
   * Lets a pinned card go to where the model has it, over `ms` (0 = at once: a flight on the card
   * already carries it there). A card the model dropped is freed once nothing else retains it.
   */
  const unpinCard = (id, { ms = 0 } = {}) => {
    if (disposed || !pool.pinned(id)) return;
    pool.unpinPose(id, { ms });
    if (!orphans.has(id)) syncOverlaysOf(model, id);
    pool.unretain(id);
    invalidate();
  };

  /** Keeps a card's mesh alive for an effect (counted); `releaseCard` gives it back. */
  const retainCard = (id) => !disposed && pool.retain(id);
  const releaseCard = (id) => {
    if (!disposed) pool.unretain(id);
  };

  /**
   * Design 089: a card mesh that belongs to no card in the model, for a flight of a card the board
   * does not draw (an Energy shown as a token, a card from a hand or a pile). It is hidden until a
   * `tween` flies it and is drawn, lit and depth-sorted like every other card. Returns its id (a
   * negative number), or null when the scene cannot draw it; `removeGhostCard` frees it.
   */
  const spawnGhostCard = ({ src = null, backSrc = null, face = 'front', widthPx = 0 } = {}) => {
    if (disposed || !cameraDesc) return null;
    const id = nextGhostId;
    nextGhostId -= 1;
    const width = widthPx > 0 ? widthPx : (layout?.self?.cardBox?.active?.w ?? CARD_UNITS.w);
    pool.acquire(id, { widthPx: width });
    pool.setFaces(id, { src: face === 'back' ? null : src, backSrc, face, foilRecord: null });
    pool.setHidden(id, true);
    pool.setPose(id, { x: 0, y: 0, z: 0, yawDeg: 0, widthPx: width, face }, 0);
    pool.retain(id);
    orphans.add(id);
    return id;
  };

  const removeGhostCard = (id) => {
    if (!disposed && typeof id === 'number' && id < 0) pool.unretain(id);
  };

  /** A card's placement with the scene's UI state (selection, glow, mat pick, hidden) over it. */
  const withUiState = (card, id) => ({
    ...card,
    ...(uiState.get(id) || {}),
    ...(id === litCard ? { glow: DROP_GLOW_RGB } : {}),
  });

  const hiddenOf = (id, pose) => {
    const hidden = uiState.get(id)?.hidden;
    return typeof hidden === 'boolean' ? hidden : Boolean(pose?.hidden);
  };

  /**
   * The Energy tokens a card shows: those attached to its stack, on the stack's visible card
   * only (a root or Stage with no offset), as apply-view draws the row over the visible card.
   */
  const tokensOf = (source, card) => {
    if (!card || !FOIL_ROLES.has(card.role)) return [];
    const [right, up] = card.stackOffset ?? [0, 0];
    if (right !== 0 || up !== 0) return [];
    const rootId = card.host ?? card.instanceId;
    return (source?.placements ?? [])
      .filter((p) => p.role === 'energy' && p.energyToken && p.host === rootId && p.side === card.side)
      .map((p) => p.energyToken);
  };

  /** Re-dresses one card's overlays (overlay-meshes.js compares and skips an unchanged card). */
  function syncOverlaysOf(source, id) {
    const card = cardOf(source, id);
    const widthPx = appliedPoses.get(id)?.widthPx;
    overlays.sync(id, card ? withUiState(card, id) : null, pool.meshOf(id), {
      widthPx,
      tokens: tokensOf(source, card),
    });
  }

  /** "×N" on the front card of every hand stack of two or more (design 014), centred near its top. */
  function syncStackBadges(source) {
    const wanted = [];
    const fontPx = countFontPx();
    for (const side of SIDES) {
      for (const ids of source ? handGroupsOf(source, side) : []) {
        const mesh = ids.length >= 2 ? pool.meshOf(ids[0]) : null;
        if (!mesh) continue;
        const widthPx = appliedPoses.get(ids[0])?.widthPx ?? 0;
        const offsetY = (widthPx * CARD_HEIGHT_PER_WIDTH) / 2 - fontPx * 0.8;
        wanted.push({ id: ids[0], mesh, text: `×${ids.length}`, offsetY, fontPx });
      }
    }
    badges.sync(wanted);
  }

  /** Lifts the hovered hand card's fan slot (null = none); the hand re-poses on a 180 ms tween. */
  const setHover = (instanceId) => {
    const next = Number.isFinite(instanceId) ? instanceId : null;
    if (disposed || next === hover) return;
    hover = next;
    syncCards(model, model);
    invalidate();
  };

  let pointerTilted = null;

  /**
   * Tilts a foil card in the active/board zone (not the bench) toward the pointer over it, up to 5° (mat-tilt.mjs, design 022
   * slice 5); any other id, or null, lays the last one flat. Measured on the card's flat rect,
   * so the tilt never moves the edge under the pointer.
   */
  const setPointerTilt = (instanceId, clientX, clientY) => {
    if (disposed) return;
    const placement = Number.isFinite(instanceId) && model ? placementById(model, instanceId) : null;
    const tilts =
      Boolean(placement) &&
      POINTER_TILT_ZONES.has(placement.zone) &&
      lifted?.id !== instanceId &&
      pool.wearsFoil(instanceId) &&
      !motionReduced() &&
      pointerTiltEnabled();
    const next = tilts ? instanceId : null;
    if (pointerTilted !== null && pointerTilted !== next) pool.setHoverTilt(pointerTilted, null);
    pointerTilted = next;
    if (next === null) return;
    const box = canvasBox();
    const rect = box ? screenRectOf(pool.cornersOf(next, { rest: true }) ?? [], box) : null;
    const { x, y } = matTiltAngles(rect, clientX, clientY);
    pool.setHoverTilt(next, { x, y });
  };

  /** 'lowered' drops the near hand below the screen edge (card focus), 'normal' brings it back. */
  const setHandPose = (pose) => {
    if (disposed || !HAND_POSES.has(pose) || pose === handPose) return;
    handPose = pose;
    syncCards(model, model);
    invalidate();
  };

  const countFontPx = () => {
    const px = (COUNT_FONT.vh * (layout?.half?.h ?? 0)) / 100;
    return Math.min(COUNT_FONT.maxPx, Math.max(COUNT_FONT.minPx, px));
  };

  /** The prize area's bounding box on `side` as a count anchor (the label centres above it). */
  const prizeAnchorOf = (side) => {
    const slots = layout?.[side]?.prizes ?? [];
    if (slots.length === 0) return null;
    const left = Math.min(...slots.map((r) => r.x));
    const right = Math.max(...slots.map((r) => r.x + r.w));
    const bottom = Math.min(...slots.map((r) => r.y));
    const top = Math.max(...slots.map((r) => r.y + r.h));
    const cardW = layout[side].cardBox.prizes.w;
    return {
      x: (left + right) / 2,
      y: (bottom + top) / 2,
      z: pileThicknessPx(slots.length, cardScaleFor(cardW)),
      yawDeg: side === 'opp' ? 180 : 0,
      widthPx: right - left,
      heightPx: top - bottom,
      fontPx: countFontPx(),
    };
  };

  /**
   * Draws `source.piles` (§D3 "Piles"): the deck as `layers` sleeve-topped layers, discard and
   * Lost Zone as `pileVisualCount(count) - 1` plain layers under the face-up top card the pool
   * draws, nothing for an empty pile (edge case 7), and every "(N)" count label (prizes too).
   */
  function syncPiles(source) {
    pileTops.clear();
    for (const side of SIDES) {
      const sidePiles = source?.piles?.[side] ?? null;
      for (const zone of PILE_ZONES) {
        const pose = layout ? pilePose(side, zone, layout) : null;
        const pile = sidePiles?.[zone] ?? null;
        const count = Math.max(0, Number(pile?.count) || 0);
        const isDeck = zone === 'deck';
        const layers = isDeck ? Math.max(0, Number(pile?.layers) || 0) : Math.max(0, pileVisualCount(count) - 1);
        const scale = pose ? cardScaleFor(pose.widthPx) : 0;
        const thicknessPx = pileThicknessPx(layers, scale);
        piles.setPile(side, zone, { count, layers, topSrc: isDeck ? pile?.sleeve : null }, pose, { thicknessPx });
        // The open piles' face-up top card adds one card thickness above the layers.
        const top = thicknessPx + (!isDeck && count > 0 ? CARD_UNITS.t * scale : 0);
        pileTops.set(`${side}:${zone}`, top);
        labels.setCount(side, zone, count, pose && sidePiles ? { ...pose, z: top, fontPx: countFontPx() } : null);
      }
      const prizeCount = Math.max(0, Number(sidePiles?.prizes?.count) || 0);
      labels.setCount(side, 'prizes', prizeCount, layout && sidePiles ? prizeAnchorOf(side) : null);
    }
  }

  let pilesApplied = false;

  /**
   * Renders a board model (board-model.mjs `boardModelFrom`): reconciles the card meshes (prizes,
   * pile tops and the Stadium among them) and, on the first apply or when the piles or the
   * Stadium changed, the pile stacks and the count labels.
   */
  const applyModel = (next) => {
    if (disposed) return;
    const prev = model;
    model = next ?? null;
    zoneRoleCue.setTarget(model?.zoneRoles ?? null);
    syncCards(prev, model);
    const diff = diffModels(prev, model);
    if (!pilesApplied || diff.pilesChanged || diff.stadiumChanged) {
      syncPiles(model);
      pilesApplied = true;
    }
    posedSinceRender = true;
    invalidate();
  };

  /**
   * Design 089: riffle-shuffles a pile (the deck) with its own card layers; answers how long the
   * shuffle runs in ms (0 when the pile is not drawn or holds under two cards).
   */
  const playShuffle = (side, zone, options) => {
    if (disposed) return 0;
    const ms = piles.shuffle(side, zone, options);
    if (ms > 0) invalidate();
    return ms;
  };

  /** Re-applies every card's faces, e.g. once the foil manifest has loaded. */
  const refreshCards = () => {
    if (disposed) return;
    syncCards(model, model, { refresh: true });
    invalidate();
  };

  /**
   * Selection / glow / mat-pick / hidden / pending state per card instance (`pending`: a sent
   * command acts on it, drawn dimmed), merged over the model's (the
   * mirror's read-back, §D4): re-dresses that card's rings and overlays and its visibility now.
   */
  const setUiState = (id, patch) => {
    if (disposed || id === undefined || id === null || !patch || typeof patch !== 'object') return;
    uiState.set(id, { ...(uiState.get(id) || {}), ...patch });
    if (pool.has(id)) {
      pool.setHidden(id, hiddenOf(id, appliedPoses.get(id)));
      pool.setDim(id, Boolean(uiState.get(id)?.pending));
      syncOverlaysOf(model, id);
    }
    invalidate();
  };

  const canvasBox = () => {
    const box = canvas.getBoundingClientRect?.();
    return box && box.width > 0 && box.height > 0 ? box : null;
  };

  /** Client-px bounding box of world points, or null when one is at or behind the eye. */
  const screenRectOf = (corners, box) => {
    const points = corners.map((corner) => projectToScreen(cameraDesc, corner));
    if (points.length !== 4 || points.some((point) => !point)) return null;
    const xs = points.map((point) => point.x);
    const ys = points.map((point) => point.y);
    const left = Math.min(...xs);
    const top = Math.min(...ys);
    return {
      left: box.left + left,
      top: box.top + top,
      width: Math.max(...xs) - left,
      height: Math.max(...ys) - top,
    };
  };

  /** World corners of a flat table footprint centred at (x, y), `w` × `h`, `z` off the cloth. */
  const footprintCorners = ({ x, y }, w, h, z) =>
    [
      [-w / 2, -h / 2],
      [w / 2, -h / 2],
      [w / 2, h / 2],
      [-w / 2, h / 2],
    ].map(([dx, dy]) => tableToWorld({ x: x + dx, y: y + dy, z }, cameraDesc));

  /**
   * Client-px rects keyed by card instance id (every card that stands somewhere, hidden or not:
   * the bounding box of its front face's four corners), `pile:<side>:<zone>` (each deck / discard / Lost Zone footprint at its
   * stack's top, drawn or empty) and `stadium` (the Stadium zone's card footprint). Projected
   * with the pure camera description (board-camera.mjs `projectToScreen`, the same math
   * `PerspectiveCamera` runs) and offset by the canvas's page position. A running shake is not
   * included. A card held by `lift` reports the rect of its own slot, not the lifted mesh's.
   */
  const rects = () => {
    const out = {};
    if (disposed || !cameraDesc) return out;
    advanceCards();
    const box = canvasBox() ?? { left: 0, top: 0 };
    for (const id of pool.ids()) {
      // A card hidden by an effect (a draw held until its flight) still stands where its pose puts it.
      // A ghost (negative id) is no card of the board.
      if (!pool.placed(id) || (typeof id === 'number' && id < 0)) continue;
      const rect = screenRectOf(pool.cornersOf(id, { rest: true }) ?? [], box);
      if (rect) out[id] = rect;
    }
    if (!layout) return out;
    for (const side of SIDES) {
      for (const zone of PILE_ZONES) {
        const pose = pilePose(side, zone, layout);
        if (!pose) continue;
        const z = CARD_LIFT_PX + (pileTops.get(`${side}:${zone}`) ?? 0);
        const corners = footprintCorners(pose, pose.widthPx, pose.widthPx * CARD_HEIGHT_PER_WIDTH, z);
        const rect = screenRectOf(corners, box);
        if (rect) out[`pile:${side}:${zone}`] = rect;
      }
    }
    if (layout.stadium) {
      const { x, y, w } = layout.stadium;
      const centre = { x: x + w / 2, y: y + layout.stadium.h / 2 };
      const rect = screenRectOf(footprintCorners(centre, w, w * CARD_HEIGHT_PER_WIDTH, CARD_LIFT_PX), box);
      if (rect) out.stadium = rect;
    }
    return out;
  };

  /**
   * Client-px rect of where the model has card `id` (the last pose it was given), whatever its mesh
   * is doing: a pinned card (design 089) still shows, and `rects()` still reports, its old slot.
   * Null for a card the model does not pose.
   */
  const cardModelRect = (id) => {
    const pose = appliedPoses.get(id);
    if (disposed || !cameraDesc || !pose || orphans.has(id)) return null;
    const box = canvasBox() ?? { left: 0, top: 0 };
    const heightPx = pose.widthPx * CARD_HEIGHT_PER_WIDTH;
    return screenRectOf(footprintCorners(pose, pose.widthPx, heightPx, CARD_LIFT_PX + (pose.z ?? 0)), box);
  };

  /** Points the raycaster through a client-px point; false when the canvas has no box. */
  const aimAt = (clientX, clientY) => {
    const box = canvasBox();
    if (!box || !cameraDesc) return false;
    const ndc = new three.Vector2(
      ((clientX - box.left) / box.width) * 2 - 1,
      -((clientY - box.top) / box.height) * 2 + 1
    );
    camera.updateMatrixWorld();
    raycaster.setFromCamera(ndc, camera);
    return true;
  };

  /**
   * Nearest thing under a client-px point (raycast against the card meshes, the pile stacks and
   * the zone planes): a card `{ instanceId, side, zone, index, point }`, the Stadium
   * `{ zone: 'stadium', side: null, instanceId, point }`, a pile stack `{ zone, side,
   * instanceId: null, pile: true, point }`, a zone's empty footprint `{ zone, side, instanceId:
   * null, plane: true, point }` (side null for the Stadium slot), or null.
   * `ignore` skips one card (the one being dragged, which is under the pointer).
   */
  const hitTest = (clientX, clientY, { ignore = null } = {}) => {
    if (disposed || !cameraDesc || !model) return null;
    if (!Number.isFinite(clientX) || !Number.isFinite(clientY)) return null;
    advanceCards();
    if (!aimAt(clientX, clientY)) return null;
    const meshes = pool
      .ids()
      .filter((id) => id !== ignore)
      .map((id) => pool.meshOf(id))
      .filter((mesh) => mesh?.visible);
    const targets = [...meshes, ...piles.objects(), ...[...zonePlanes.values()].map((entry) => entry.mesh)];
    for (const hit of raycaster.intersectObjects(targets, true)) {
      const point = hit.point.toArray();
      const plane = hit.object.userData?.boardZonePlane;
      if (plane) return { zone: plane.zone, side: plane.side, instanceId: null, plane: true, point };
      const pile = piles.pileAt(hit.object);
      if (pile) return { zone: pile.zone, side: pile.side, instanceId: null, pile: true, point };
      const id = pool.idAt(hit.object);
      if (id !== null && isStadium(model, id)) return { zone: 'stadium', side: null, instanceId: id, point };
      const placement = id === null ? null : placementById(model, id);
      if (!placement) continue;
      return { instanceId: id, side: placement.side, zone: placement.zone, index: placement.index, point };
    }
    return null;
  };

  const planeKey = (side, zone) => `${side ?? 'shared'}:${zone}`;

  /** Rebuilds the zone pick planes for the current layout (they keep their lit state). */
  function syncZonePlanes() {
    for (const entry of zonePlanes.values()) {
      zonePlanesGroup.remove(entry.mesh);
      entry.mesh.geometry.dispose();
      entry.mesh.material.dispose();
    }
    zonePlanes.clear();
    for (const { side, zone, rect } of zonePlaneRects(layout)) {
      const key = planeKey(side, zone);
      // Never drawn (opacity 0): a pick target only; the light is drop-light.js's.
      const material = new three.MeshBasicMaterial({ transparent: true, opacity: 0, depthWrite: false });
      const mesh = new three.Mesh(new three.PlaneGeometry(rect.w, rect.h), material);
      mesh.name = `board3d-zone-${key}`;
      mesh.position.set(rect.x + rect.w / 2, rect.y + rect.h / 2, ZONE_PLANE_Z);
      mesh.userData.boardZonePlane = { side, zone };
      zonePlanesGroup.add(mesh);
      zonePlanes.set(key, { mesh, rect, side, zone });
    }
    dropLights.clear();
    for (const [key, level] of litZones) {
      const entry = zonePlanes.get(key);
      if (entry) dropLights.set(key, entry.rect, entry.side, level);
    }
  }

  /**
   * Lights (or clears) a zone's footprint as the drop target; `side` null is the Stadium slot.
   * `level` 'ready' is the quiet light of the Trainer board while an Item/Supporter is held.
   */
  const setZoneHighlight = (side, zone, on, level = 'hover') => {
    if (disposed) return;
    const key = planeKey(side, zone);
    if (on) litZones.set(key, level === 'ready' ? 'ready' : 'hover');
    else litZones.delete(key);
    const entry = zonePlanes.get(key);
    dropLights.set(key, entry?.rect ?? null, entry?.side ?? side, on ? litZones.get(key) : null);
    invalidate();
  };

  /** Rings one card as the drop target (attach / evolve / switch); null clears it. */
  const setCardHighlight = (id) => {
    const next = Number.isFinite(id) ? id : null;
    if (disposed || next === litCard) return;
    const previous = litCard;
    litCard = next;
    for (const changed of [previous, next]) if (changed !== null && pool.has(changed)) syncOverlaysOf(model, changed);
    invalidate();
  };

  /** Client-px rects of the zone footprints, keyed `<side>:<zone>` (`shared:stadium`). */
  const zoneRects = () => {
    const out = {};
    const box = canvasBox();
    if (disposed || !cameraDesc || !box) return out;
    for (const [key, { rect }] of zonePlanes) {
      const centre = { x: rect.x + rect.w / 2, y: rect.y + rect.h / 2 };
      const screen = screenRectOf(footprintCorners(centre, rect.w, rect.h, ZONE_PLANE_Z), box);
      if (screen) out[key] = screen;
    }
    return out;
  };

  /** Client-px rects of each shown half's mat art (empty with no art), for placing the hover preview off the mat. */
  const artRects = () => {
    const box = canvasBox();
    if (disposed || !cameraDesc || !box) return [];
    return table
      .artRects()
      .map(({ x0, y0, x1, y1 }) =>
        screenRectOf(footprintCorners({ x: (x0 + x1) / 2, y: (y0 + y1) / 2 }, x1 - x0, y1 - y0, 0), box)
      )
      .filter(Boolean);
  };

  /** The flat table point under a client-px point at height `z` off the cloth, or null. */
  const tablePointAt = (clientX, clientY, z) => {
    if (!aimAt(clientX, clientY)) return null;
    const rad = (cameraDesc.tiltDeg ?? 0) * DEG;
    const normal = new three.Vector3(0, Math.sin(rad), Math.cos(rad));
    const origin = new three.Vector3(...tableToWorld({ x: 0, y: 0, z }, cameraDesc));
    const plane = new three.Plane().setFromNormalAndCoplanarPoint(normal, origin);
    const world = raycaster.ray.intersectPlane(plane, new three.Vector3());
    if (!world) return null;
    // Inverse of tableToWorld's rotation about x.
    return { x: world.x, y: world.y * Math.cos(rad) - world.z * Math.sin(rad) };
  };

  let softShadow = null;
  /** A blurred shadow under a held card (it casts no hard shadow while lifted); null without 2D canvas. */
  const ensureSoftShadow = () => {
    if (softShadow) return softShadow;
    const paper = canvas.ownerDocument?.createElement?.('canvas');
    const ctx = paper?.getContext?.('2d');
    if (!ctx) return null;
    paper.width = 128;
    paper.height = 128;
    const gradient = ctx.createRadialGradient(64, 64, 6, 64, 64, 64);
    gradient.addColorStop(0, 'rgba(0, 0, 0, 0.6)');
    gradient.addColorStop(1, 'rgba(0, 0, 0, 0)');
    ctx.fillStyle = gradient;
    ctx.fillRect(0, 0, 128, 128);
    const texture = new three.CanvasTexture(paper);
    const material = new three.MeshBasicMaterial({ map: texture, transparent: true, depthWrite: false });
    const mesh = new three.Mesh(new three.PlaneGeometry(1, 1), material);
    mesh.name = 'board3d-drag-shadow';
    mesh.visible = false;
    cardsGroup.add(mesh);
    softShadow = { mesh, texture, material };
    return softShadow;
  };

  const placeSoftShadow = (pose) => {
    const shadow = ensureSoftShadow();
    if (!shadow || !cameraDesc) return;
    const w = pose.widthPx * 1.3;
    shadow.mesh.scale.set(w, w * CARD_HEIGHT_PER_WIDTH * 1.12, 1);
    // The higher the card, the further below it and the fainter its shadow falls.
    shadow.mesh.position.set(...tableToWorld({ x: pose.x, y: pose.y - pose.z * 0.35, z: 0.6 }, cameraDesc));
    shadow.mesh.rotation.set(-(cameraDesc.tiltDeg ?? 0) * DEG, 0, -pose.yawDeg * DEG, 'XZY');
    shadow.material.opacity = Math.max(0.35, 0.9 - pose.z / 60);
    shadow.mesh.visible = true;
  };

  const hideSoftShadow = () => {
    if (softShadow) softShadow.mesh.visible = false;
  };

  /** One frame of a held card: it rises over LIFT_MS, follows the pointer and swings (drag-tilt.mjs). */
  const stepLift = (time) => {
    if (!lifted) return;
    const reduced = motionReduced();
    const k = reduced ? 1 : easeOutCubic(Math.min(1, Math.max(0, (time - lifted.t0) / LIFT_MS)));
    lifted.tilt = stepDragTilt(lifted.tilt, lifted.pointer, time - lifted.last, reduced ? DRAG_TILT_STILL : DRAG_TILT);
    lifted.last = time;
    const z = lifted.rest.z + (lifted.z - lifted.rest.z) * k;
    const under = tablePointAt(lifted.pointer.x, lifted.pointer.y, z);
    const pose = {
      ...lifted.rest,
      x: under ? under.x + lifted.grab.dx : lifted.rest.x,
      y: under ? under.y + lifted.grab.dy : lifted.rest.y,
      z,
      yawDeg: lifted.rest.yawDeg + (lifted.yawDeg - lifted.rest.yawDeg) * k,
    };
    pool.setPose(lifted.id, pose, 0);
    pool.setTilt(lifted.id, lifted.tilt);
    placeSoftShadow(pose);
  };

  /** Ends a lift where the card is (no fly-back): its tick, swing, shadow. */
  function endLift() {
    if (!lifted) return;
    const { id, unsubscribe } = lifted;
    lifted = null;
    unsubscribe?.();
    pool.setTilt(id, null);
    const mesh = pool.meshOf(id);
    if (mesh) mesh.castShadow = true;
    hideSoftShadow();
    invalidate();
  }

  function endHold() {
    if (!held) return;
    held.unsubscribe?.();
    held = null;
  }

  const flyBack = (id) => {
    const pose = appliedPoses.get(id);
    if (pose) pool.setPose(id, pose, CARD_POSE_MS);
    invalidate();
  };

  /**
   * Picks a card up for a drag: it rises `z` px off the cloth over LIFT_MS, turns square to its
   * seat, follows the pointer (`moveLifted`) holding the spot it was grabbed by, and swings with
   * the pointer's velocity; its hard shadow gives way to a soft one. False when it is not drawn.
   */
  const liftCard = (id, { z = 24, clientX, clientY } = {}) => {
    if (disposed || !pool.has(id) || !cameraDesc) return false;
    const rest = appliedPoses.get(id);
    if (!rest || !Number.isFinite(clientX) || !Number.isFinite(clientY)) return false;
    endLift();
    endHold();
    const now = clock.now();
    const grabbed = tablePointAt(clientX, clientY, rest.z ?? 0);
    const pointer = { x: clientX, y: clientY };
    lifted = {
      id,
      rest: { ...rest, z: rest.z ?? 0 },
      z,
      t0: now,
      last: now,
      grab: grabbed ? { dx: rest.x - grabbed.x, dy: rest.y - grabbed.y } : { dx: 0, dy: 0 },
      yawDeg: Math.round((rest.yawDeg ?? 0) / 180) * 180,
      pointer,
      tilt: createDragTilt(pointer),
      unsubscribe: null,
    };
    const mesh = pool.meshOf(id);
    if (mesh) mesh.castShadow = false;
    lifted.unsubscribe = clock.onTick(stepLift);
    stepLift(now);
    return true;
  };

  /** Moves the held card under a new client-px pointer position. */
  const moveLifted = (clientX, clientY) => {
    if (!lifted || !Number.isFinite(clientX) || !Number.isFinite(clientY)) return;
    lifted.pointer = { x: clientX, y: clientY };
    invalidate();
  };

  /**
   * Lets go of the held card. It flies back to its slot over CARD_POSE_MS; with `holdMs` it
   * first waits that long where it was dropped for a view that moves it (a sent command), and
   * flies from there to wherever that view puts it, or back if none comes.
   */
  const dropCard = (id, { holdMs = 0 } = {}) => {
    if (!lifted || lifted.id !== id) return;
    endLift();
    if (!(holdMs > 0)) {
      flyBack(id);
      return;
    }
    const until = clock.now() + holdMs;
    held = { id, unsubscribe: null };
    held.unsubscribe = clock.onTick((time) => {
      if (time < until) return;
      endHold();
      flyBack(id);
    });
  };

  /**
   * Flies a card's mesh (design 074 H1): for `ms` of scene time each drawn frame calls `poseFn(t)`
   * (t eased 0 → 1 with `ease`, default easeOutCubic; pass `(t) => t` for a linear track) and
   * the mesh sits at the pose it returns, `{ rect: {left, top, width, height}, rotateZDeg?,
   * tiltXDeg?, lift?, flipDeg? }` in viewport px (flight-pose.mjs). The card's own pose is
   * suspended and the mesh shown, hidden or not. Resolves when t reaches 1, when another tween on
   * the card replaces it, or when the card leaves the board; resolves at once for a card the scene
   * does not draw. End a flight at the card's rect: the next frame puts the mesh on its own pose.
   */
  const tween = (id, poseFn, ms, options) => {
    if (disposed) return Promise.resolve();
    return pool.tween(id, poseFn, ms, options);
  };

  /**
   * Lifts a card's mesh to a held pose (design 074 H2, card focus): it flies from where it stands to
   * `{ rect, tiltXDeg = 0, lift = 0, rotateZDeg, flipDeg }` (the tween pose shape, viewport px) in
   * `ms` (default 180) of scene time and stays there, shown, until `unlift`. The card's own pose
   * is suspended meanwhile (hover and hand-fan re-poses do not move it), and the held pose is
   * re-fitted each frame, so a camera change keeps its screen rect. Lifting a held card again
   * retargets it with no flight at `ms` 0, else flies from the held pose. Resolves when it has
   * landed; at once for a card the scene does not draw.
   */
  const lift = (id, { ms = LIFT_FLIGHT_MS, ease, ...pose } = {}) => {
    if (disposed) return Promise.resolve();
    return pool.lift(id, { ...pose, tiltXDeg: pose.tiltXDeg ?? 0, lift: pose.lift ?? 0 }, { ms, ease });
  };

  /** Flies a lifted card back to its own pose in `ms` (default 180), then hands it back to the model. */
  const unlift = (id, { ms = LIFT_FLIGHT_MS, ease } = {}) => {
    if (disposed) return Promise.resolve();
    return pool.unlift(id, { ms, ease });
  };

  /**
   * Screen shake as a camera view-offset sequence on the scene clock. `offsets` are keyframes
   * `{ x, y, ms }` in screen px, `ms` from the start (combat-pose.mjs `screenShakeKeyframes`
   * spread over its duration). A new shake replaces a running one. Resolves when it ends.
   */
  const shake = (offsets) => {
    const keys = Array.isArray(offsets) ? offsets.filter(isPoint).sort((a, b) => a.ms - b.ms) : [];
    stopShake?.();
    if (disposed || keys.length === 0) return Promise.resolve();
    return new Promise((resolve) => {
      const start = clock.now();
      let unsubscribe = null;
      const finish = () => {
        unsubscribe?.();
        unsubscribe = null;
        if (stopShake === finish) stopShake = null;
        shakeOffset = { x: 0, y: 0 };
        applyViewOffset();
        invalidate();
        resolve();
      };
      stopShake = finish;
      unsubscribe = clock.onTick((time) => {
        const elapsed = time - start;
        const offset = offsetAt(keys, elapsed);
        shakeOffset = { x: offset.x, y: offset.y };
        applyViewOffset();
        render();
        if (elapsed >= keys[keys.length - 1].ms) finish();
      });
    });
  };

  // `host` sizes the canvas; the boot code observes it and calls setViewport/setCamera.
  const inspect = () => ({
    scene,
    camera,
    host,
    canvas,
    layout,
    cameraDesc,
    model,
    uiState,
    cards: pool,
    piles,
    labels,
    badges,
    overlays,
    hover,
    handPose,
    lifted: lifted?.id ?? null,
    focusLifted: pool.liftedId(),
    held: held?.id ?? null,
    litCard,
    litZones: [...litZones.keys()],
    litZoneLevels: Object.fromEntries(litZones),
  });

  const dispose = () => {
    if (disposed) return;
    fxLayer.dispose();
    stopShake?.();
    endLift();
    endHold();
    disposed = true;
    pacer.dispose();
    warmups.dispose();
    if (foilWarm) {
      for (const material of foilWarm.materials) material.dispose();
      foilWarm.geometry.dispose();
      foilWarm = null;
    }
    overlays.dispose();
    pool.dispose();
    scene.remove(cardsGroup);
    piles.dispose();
    labels.dispose();
    badges.dispose();
    tableFrame.remove(pilesGroup);
    tableFrame.remove(labelsGroup);
    dropLights.dispose();
    for (const entry of zonePlanes.values()) {
      entry.mesh.geometry.dispose();
      entry.mesh.material.dispose();
    }
    zonePlanes.clear();
    tableFrame.remove(zonePlanesGroup);
    zoneRoleCue.dispose();
    tableFrame.remove(zoneRolesGroup);
    if (softShadow) {
      cardsGroup.remove(softShadow.mesh);
      softShadow.mesh.geometry.dispose();
      softShadow.material.dispose();
      softShadow.texture.dispose();
      softShadow = null;
    }
    appliedPoses.clear();
    orphans.clear();
    pileTops.clear();
    groundShadows.dispose();
    environment.dispose();
    table.dispose();
    scene.remove(tableFrame);
    uiState.clear();
    model = null;
  };

  return {
    applyModel,
    refreshCards,
    warmShaders,
    warmFoil,
    setLayout,
    setCamera,
    setViewport,
    invalidate,
    render,
    rects,
    zoneRects,
    artRects,
    hitTest,
    liftCard,
    moveLifted,
    dropCard,
    setZoneHighlight,
    setCardHighlight,
    shake,
    tween,
    lift,
    unlift,
    drive,
    cardFx,
    cardTablePose: (id) => (disposed ? null : pool.tablePoseOf(id)),
    cardModelRect,
    pinCard,
    unpinCard,
    retainCard,
    releaseCard,
    spawnGhostCard,
    removeGhostCard,
    playShuffle,
    cardFrontMap: (id) => (disposed ? null : pool.frontMapOf(id)),
    impactPlacement,
    fx,
    setUiState,
    setMat,
    setStadiumEnvironment,
    playStadiumEnvironment,
    settleStadiumEnvironment,
    holdZoneRoles,
    playZoneRoles,
    settleZoneRoles,
    zoneRoleCue: () => (disposed ? null : zoneRoleCue.inspect()),
    setHover,
    setPointerTilt,
    setHandPose,
    inspect,
    dispose,
    clock,
  };
}
