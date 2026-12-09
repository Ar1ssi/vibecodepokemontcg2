// Design 077 (prototype): a Stadium's place drawn under the real board. Builds the shown board's
// meshes (one builder per environment key, made the first time that key shows), bakes its ground
// once per layout, animates it, and hands the table a cutout (table-mesh.js setCutout) so the mat
// disappears where the environment shows. Cards, piles, labels and the zone-outline overlay stay the
// board's own, where and as large as they always are.
import * as glsl from './stadium-environment-glsl.mjs';
import * as forest from './stadium-env-forest.mjs';
import { MAX_BOG_LOBES, MAX_BOGS, MAX_CARD_RECTS, MAX_TREES, jungleLeaves, jungleSpots } from './stadium-env-forest-layout.mjs';
import * as highland from './stadium-env-highland.mjs';
import { fightingStadiumBoard } from './stadium-env-arena.mjs';
import { brookletHillBoard } from './stadium-env-brooklet.mjs';
import { darkCityBoard } from './stadium-env-city.mjs';
import { communityCenterBoard } from './stadium-env-community.mjs';
import { crystalCaveBoard } from './stadium-env-crystal.mjs';
import { dimensionValleyBoard } from './stadium-env-dimension.mjs';
import { distortionWorldBoard } from './stadium-env-distortion.mjs';
import { fairyGardenBoard } from './stadium-env-fairy.mjs';
import { fullMetalLabBoard } from './stadium-env-lab.mjs';
import { grandTreeBoard } from './stadium-env-grandtree.mjs';
import { levinciaBoard } from './stadium-env-levincia.mjs';
import { lumioseCityBoard } from './stadium-env-lumiose.mjs';
import { pokemonCenterBoard } from './stadium-env-pokecenter.mjs';
import { mysteryGardenBoard } from './stadium-env-garden.mjs';
import { magmaBasinBoard } from './stadium-env-magma.mjs';
import { magneticStormBoard } from './stadium-env-storm.mjs';
import { neutralizationZoneBoard } from './stadium-env-neutral.mjs';
import { mountainRingBoard } from './stadium-env-ring.mjs';
import { oldCemeteryBoard } from './stadium-env-cemetery.mjs';
import { shoppingCenterBoard } from './stadium-env-shopping.mjs';
import { steelShelterBoard } from './stadium-env-shelter.mjs';
import { surfingBeachBoard } from './stadium-env-beach.mjs';
import { forestOfVitalityBoard } from './stadium-env-vitality.mjs';
import * as volcanic from './stadium-env-volcanic.mjs';
import {
  ENVIRONMENT_KEYS,
  craterBowl,
  craterEmblem,
  environmentFootprints,
  mountainPeaks,
  sceneBounds,
  volcanoSpot,
  lavaPath,
} from './stadium-environment-layout.mjs';
import { createEnvironmentTimeline } from './stadium-environment-timeline.mjs';
import { LOOK, createPropBuilder } from './stadium-env-props.mjs';
import { createKitProps, paint } from './stadium-kit.mjs';
import { MAX_GLOWS } from './stadium-env-ground.mjs';
import { BOARD_DRIFT, createDrift, driftArea } from './stadium-env-drift.mjs';
import { oppHandRect, union } from './stadium-env-spots.mjs';
import { tableBounds } from './table-uv.mjs';

export { EXIT_MS, INTRO_MS } from './stadium-environment-timeline.mjs';
/** Render layer of the environment: board-scene.js draws it in a pass of its own, under the board. */
export const STADIUM_ENV_LAYER = 3;
export const AMBIENT_FPS = 30;
/**
 * The environment is drawn into a plate of its own (a half-float target) and the plate onto the
 * canvas: the plate keeps its pixels while nothing under it changed (a card tween, a hover), and
 * holds at most this many pixels however large the canvas, since the ground under the cards is
 * smooth and a 4K canvas gains nothing from shading every one of its pixels.
 */
export const PLATE_MAX_PIXELS = 1_600_000;
const PLATE_SAMPLES = 4;

/** The plate's scale on the canvas's drawing buffer: never above the CSS-pixel size, never above PLATE_MAX_PIXELS. */
export const plateScale = (width, height, pixelRatio = 1) =>
  Math.min(1, 1 / Math.max(1, pixelRatio), Math.sqrt(PLATE_MAX_PIXELS / Math.max(1, width * height)));
/**
 * Longest wait for a board's programs before it shows anyway (three then builds what is missing
 * on first draw): compileAsync polls each program until the driver reports it linked, which never
 * happens on a lost context.
 */
export const PREPARE_TIMEOUT_MS = 8000;
const EMBER_COUNT = 110;
const SMOKE_COUNT = 14;
const SPORE_COUNT = 90;
/**
 * Lightning slots: each strikes about once per cycle (s), at a random moment, some cycles not at all.
 * Design 080: a strike every few seconds round the rim, not every other second. Design 084: a rare
 * event, about one strike every 10-20 s, each a brief cool pulse of sky light over the scene.
 */
const BOLT_CYCLES_S = [21.5, 27.3];
const STRIKE_S = 0.6;
const STRIKE_CHANCE = 0.85;
/** Design 084: Stormy Mountains' emblem glow (its gold, the shared contact glow) and the far peak painted in the cloud sea. */
const EMBLEM_GLOW = Object.freeze({ colour: '#ffd36a', reach: 70, strength: 0.55 });
/**
 * Storm clouds a lightning arc runs between, over the cloud sea in a corner of the table (the scene
 * runs on past the table, but not every camera sees that far): `from` + up to `span` px past the
 * crater's rim, inside the table by `inset`, and low (`z` + up to 40 px) so the arc's height doesn't
 * lean it off the screen.
 */
const STORM_PX = { from: 100, span: 60, inset: 24, z: 96 };
/** Least turn round the mountain an arc spans (rad). */
const STORM_MIN_TURN = 0.08;
const STORM_ATTEMPTS = 6;

/**
 * Design 082: the diorama focus, BDSP's tilt-shift. A band through the middle of the screen
 * (`centre` ± `band`, fractions of its height) stays sharp; past it the plate softens toward the top
 * and bottom edges, to `edge` plate px of blur there. The cards are drawn over the plate, so they
 * stay sharp whatever lies under them.
 */
export const TILT_SHIFT = Object.freeze({ centre: 0.5, band: 0.2, edge: 5 });
/**
 * Design 082: BDSP's soft glow. What the plate holds brighter than `threshold` (linear, before tone
 * mapping) spills `strength` of its excess round itself, read off a coarse mip of the plate, so
 * lamps, crystals, lava and sunlit snow glow a little into what lies round them.
 */
export const BLOOM = Object.freeze({ threshold: 0.9, strength: 0.22, level: 4 });

/**
 * Lays the plate on the canvas, through the tilt-shift: eight taps on a disc of the blur's radius
 * round the pixel, from the plate's mip level of that size, so a wide blur costs no more than a
 * narrow one. During a swap the incoming board's plate (premultiplied: it cleared to transparent)
 * goes over the outgoing board's last plate, blurred alike.
 */
const PLATE_FRAGMENT = `uniform sampler2D uPlate;
uniform sampler2D uUnder;
uniform float uUnderOn;
uniform vec3 uTiltShift;
uniform vec3 uBloom;
varying vec2 vUv;
vec4 tiltShift(sampler2D plate, vec2 uv) {
  float away = smoothstep(uTiltShift.y, 0.5, abs(uv.y - uTiltShift.x));
  float radius = uTiltShift.z * away * away;
  // An explicit level: the radius varies down the screen, so implicit derivatives are not to be trusted here.
  if (radius < 0.35) return textureLod(plate, uv, 0.0);
  vec2 texel = 1.0 / vec2(textureSize(plate, 0));
  float lod = max(log2(radius) - 0.5, 0.0);
  vec4 sum = textureLod(plate, uv, lod) * 0.2;
  for (int k = 0; k < 8; k++) {
    float turn = float(k) * 2.39996;
    vec2 offset = vec2(cos(turn), sin(turn)) * sqrt((float(k) + 0.5) / 8.0) * radius;
    sum += textureLod(plate, uv + offset * texel, lod) * 0.1;
  }
  return sum;
}
// The glow round the plate's brightest parts: four taps on a coarse mip, past the threshold.
vec3 bloom(sampler2D plate, vec2 uv) {
  vec2 reach = 2.5 * exp2(uBloom.z) / vec2(textureSize(plate, 0));
  vec3 sum = vec3(0.0);
  for (int k = 0; k < 4; k++) {
    float turn = float(k) * 1.5708 + 0.4;
    sum += textureLod(plate, uv + vec2(cos(turn), sin(turn)) * reach, uBloom.z).rgb;
  }
  return max(sum * 0.25 - uBloom.x, 0.0) * uBloom.y;
}
void main() {
  vec4 top = tiltShift(uPlate, vUv);
  top.rgb += bloom(uPlate, vUv) * top.a;
  if (uUnderOn > 0.5) {
    vec4 under = tiltShift(uUnder, vUv);
    under.rgb += bloom(uUnder, vUv) * under.a;
    top = vec4(top.rgb + under.rgb * (1.0 - top.a), max(top.a, under.a));
  }
  gl_FragColor = top;
${glsl.OUTPUT}
}`;

const BAKE_OPTIONS = { depthTest: false, depthWrite: false, toneMapped: false };

/** The scene an object is in (its root). */
const sceneOf = (object) => {
  let root = object;
  while (root.parent) root = root.parent;
  return root;
};

let warnedFootprints = false;

/**
 * Design 080: card footprints (environmentFootprints) into the shared `uFootprints` /
 * `uFootprintCount` (the FOOTPRINTS chunk). Past MAX_FOOTPRINTS they are dropped with one warning:
 * those cards still lie on the board, only the ground round them is not kept calm.
 */
export function setFootprints(uniforms, { slabs = [], flats = [] } = {}) {
  const rects = [...slabs, ...flats];
  if (rects.length > glsl.MAX_FOOTPRINTS && !warnedFootprints) {
    warnedFootprints = true;
    console.warn(`board3d: ${rects.length} card footprints, the Stadium board keeps ${glsl.MAX_FOOTPRINTS} calm`);
  }
  const kept = rects.slice(0, glsl.MAX_FOOTPRINTS);
  uniforms.uFootprints.value.forEach((vector, i) => {
    const rect = kept[i];
    if (rect) vector.set(rect.x, rect.y, rect.x + rect.w, rect.y + rect.h);
    else vector.set(-1e5, -1e5, -1e5, -1e5);
  });
  uniforms.uFootprintCount.value = kept.length;
  if (!kept.length) {
    uniforms.uFootprintBox.value.set(-1e5, -1e5, -1e5, -1e5);
    return;
  }
  uniforms.uFootprintBox.value.set(
    Math.min(...kept.map((r) => r.x)),
    Math.min(...kept.map((r) => r.y)),
    Math.max(...kept.map((r) => r.x + r.w)),
    Math.max(...kept.map((r) => r.y + r.h))
  );
}

let warnedGlows = false;

/**
 * Design 084: a board's contact glows (its spots' `glows`) into the shared `uGlows`, `uGlowTints` and
 * `uGlowCount` (stadium-env-ground.mjs GLOW). Each glow is `{ x, y, r, colour: '#rrggbb', strength = 1,
 * breath = 0 }` (table px; breath in Hz, 0 steady); its colour is a light's (paint(hex, 2): shown at
 * its own colour). A glow with no finite place, no radius or no strength is skipped; past MAX_GLOWS
 * the rest are dropped with one warning.
 */
export function setGlows(uniforms, glows = []) {
  const valid = (Array.isArray(glows) ? glows : []).filter(
    (glow) => glow && [glow.x, glow.y, glow.r].every(Number.isFinite) && glow.r > 0 && (glow.strength ?? 1) > 0
  );
  if (valid.length > MAX_GLOWS && !warnedGlows) {
    warnedGlows = true;
    console.warn(`board3d: ${valid.length} Stadium glows, the board lights ${MAX_GLOWS}`);
  }
  const kept = valid.slice(0, MAX_GLOWS);
  const tints = kept.map((glow) => paint(glow.colour, 2));
  uniforms.uGlows.value.forEach((vector, i) => {
    const glow = kept[i];
    if (glow) vector.set(glow.x, glow.y, glow.r, glow.strength ?? 1);
    else vector.set(0, 0, 0, 0);
  });
  uniforms.uGlowTints.value.forEach((vector, i) => {
    const tint = tints[i];
    if (tint) vector.set(tint[0], tint[1], tint[2], Math.max(0, kept[i].breath ?? 0));
    else vector.set(0, 0, 0, 0);
  });
  uniforms.uGlowCount.value = kept.length;
}

/** A deterministic 0..1 from two integers, so a strike looks the same in every frame it spans. */
const unitHash = (a, b) => {
  let h = Math.imul(a | 0, 0x27d4eb2d) ^ Math.imul((b | 0) + 0x165667b1, 0x85ebca77);
  h = Math.imul(h ^ (h >>> 15), 0x2c1b3c6d);
  h = Math.imul(h ^ (h >>> 12), 0x297a2d39);
  return ((h ^ (h >>> 15)) >>> 0) / 4294967296;
};

/** A strike's power `age` s after it begins: a bright first stroke, then two fainter return strokes. */
export function strikePower(age) {
  if (!(age >= 0) || age > STRIKE_S) return 0;
  const stroke = (start, peak, decay) => (age >= start ? peak * Math.exp(-(age - start) / decay) : 0);
  return Math.min(1, Math.max(stroke(0, 1, 0.07), stroke(0.13, 0.6, 0.06), stroke(0.27, 0.85, 0.1)));
}

/** The table grid the terrain displaces. */
const terrainGrid = (three, bounds) => {
  const columns = Math.max(1, Math.round(bounds.w / glsl.TERRAIN_SPACING_PX));
  const rows = Math.max(1, Math.round(bounds.h / glsl.TERRAIN_SPACING_PX));
  return new three.PlaneGeometry(bounds.w, bounds.h, columns, rows).translate(
    bounds.x + bounds.w / 2,
    bounds.y + bounds.h / 2,
    0
  );
};

const replaceGeometry = (mesh, geometry) => {
  mesh.geometry.dispose();
  mesh.geometry = geometry;
};

/**
 * Scorched Earth: terrain with its lava, the river's sheet, embers and crater smoke. Design 085: the
 * river runs its own course (lavaPath: uRiver, uRiverCount) from the volcano's foot down the free strip
 * left of the cards.
 */
function scorchedEarthBoard({ three, material, seeded }) {
  const own = {
    uVolcano: { value: new three.Vector4() },
    uRiver: { value: Array.from({ length: volcanic.MAX_RIVER_POINTS }, () => new three.Vector4()) },
    uRiverCount: { value: 0 },
  };
  const make = (vertex, fragment, extra) => material(vertex, fragment, extra, own);
  const materials = {
    terrain: make(volcanic.TERRAIN_VERTEX, volcanic.TERRAIN_FRAGMENT),
    // Pushed back a hair so ground lying right at the river's level wins the depth test, not flickers.
    lava: make(volcanic.LAVA_VERTEX, volcanic.LAVA_FRAGMENT, {
      polygonOffset: true,
      polygonOffsetFactor: 1,
      polygonOffsetUnits: 2,
    }),
    embers: make(volcanic.EMBER_VERTEX, volcanic.EMBER_FRAGMENT, {
      transparent: true,
      depthWrite: false,
      blending: three.AdditiveBlending,
    }),
    smoke: make(volcanic.SMOKE_VERTEX, volcanic.SMOKE_FRAGMENT, { transparent: true, depthWrite: false }),
    bakeField: make(glsl.FULLSCREEN_VERTEX, volcanic.BAKE_FIELD_FRAGMENT, BAKE_OPTIONS),
  };
  const terrain = new three.Mesh(new three.BufferGeometry(), materials.terrain);
  const lava = new three.Mesh(new three.BufferGeometry(), materials.lava);
  const embers = new three.Points(seeded(EMBER_COUNT), materials.embers);
  const smoke = new three.Points(seeded(SMOKE_COUNT), materials.smoke);
  smoke.renderOrder = 1;
  embers.renderOrder = 2;
  return {
    objects: [terrain, lava, embers, smoke],
    materials: Object.values(materials),
    bakeField: materials.bakeField,
    spots: (layout) => {
      const footprints = environmentFootprints(layout);
      const volcano = volcanoSpot(layout, footprints);
      return { volcano, river: lavaPath(layout, volcano, footprints).slice(0, volcanic.MAX_RIVER_POINTS) };
    },
    apply({ volcano, river = [] }, bounds) {
      own.uVolcano.value.set(volcano?.x ?? 0, volcano?.y ?? 0, volcano?.r ?? 0, 0);
      own.uRiver.value.forEach((slot, i) => (river[i] ? slot.set(river[i].x, river[i].y, river[i].w, 0) : slot.set(0, 0, 0, 0)));
      own.uRiverCount.value = river.length;
      replaceGeometry(terrain, terrainGrid(three, bounds));
      replaceGeometry(
        lava,
        new three.PlaneGeometry(bounds.w, bounds.h).translate(
          bounds.x + bounds.w / 2,
          bounds.y + bounds.h / 2,
          volcanic.LAVA_LEVEL
        )
      );
    },
  };
}

/** One lightning ribbon: a stroke and its fork, each a strip of quads along 0..1, two sides. */
const boltGeometry = (three) => {
  const along = [];
  const side = [];
  const fork = [];
  const index = [];
  let first = 0;
  for (const [isFork, segments] of [
    [0, highland.BOLT_SEGMENTS.stroke],
    [1, highland.BOLT_SEGMENTS.fork],
  ]) {
    for (let i = 0; i <= segments; i += 1) {
      for (const s of [-1, 1]) {
        along.push(i / segments);
        side.push(s);
        fork.push(isFork);
      }
    }
    for (let i = 0; i < segments; i += 1) {
      const a = first + i * 2;
      index.push(a, a + 1, a + 2, a + 1, a + 3, a + 2);
    }
    first += (segments + 1) * 2;
  }
  const geometry = new three.BufferGeometry();
  geometry.setAttribute('position', new three.Float32BufferAttribute(new Float32Array(along.length * 3), 3));
  geometry.setAttribute('aAlong', new three.Float32BufferAttribute(along, 1));
  geometry.setAttribute('aSide', new three.Float32BufferAttribute(side, 1));
  geometry.setAttribute('aFork', new three.Float32BufferAttribute(fork, 1));
  geometry.setIndex(index);
  return geometry;
};

/**
 * The turns (rad, 0 along the table's width, pi/2 along its length) at which a point `radius` from
 * the mountain's centre, toward any corner, lies inside `bounds` by STORM_PX.inset; null when none.
 */
const cornerWindow = (bowl, bounds, radius) => {
  const across = Math.min(bowl.x - bounds.x, bounds.x + bounds.w - bowl.x) - STORM_PX.inset;
  const along = Math.min(bowl.y - bounds.y, bounds.y + bounds.h - bowl.y) - STORM_PX.inset;
  if (!(across > 0 && along > 0 && radius > 0)) return null;
  const from = Math.acos(Math.min(1, across / radius));
  const to = Math.asin(Math.min(1, along / radius));
  return to - from >= STORM_MIN_TURN ? { from, to } : null;
};

/**
 * Where strike `index` of lightning slot `slot` runs: two times in three from the storm down onto a
 * peak's summit, falling from over the crater's side of it (a stroke from out past a peak at the
 * table's edge leans off the screen), else from one storm cloud to another, low over the cloud sea
 * in a corner of `bounds` (the table). Null without a mountain, or when neither fits.
 */
export function strikePath(index, slot, { bowl, peaks }, bounds) {
  if (!bowl) return null;
  const roll = (salt) => unitHash(index, slot * 31 + salt);
  const seed = (index * 7 + slot * 3) % 997;
  const summits = [peaks.left, peaks.right].filter(Boolean);
  if (summits.length && roll(1) < 0.65) {
    const peak = summits[Math.floor(roll(2) * summits.length)];
    const inward = Math.atan2(bowl.y - peak.y, bowl.x - peak.x) + (roll(4) - 0.5) * 1.4;
    const reach = peak.r * (1.2 + roll(3));
    const from = {
      x: peak.x + Math.cos(inward) * reach,
      y: peak.y + Math.sin(inward) * reach,
      z: peak.h + 100 + 80 * roll(5),
    };
    return { from, to: { x: peak.x, y: peak.y, z: peak.h }, seed };
  }
  if (!bounds) return null;
  for (let attempt = 0; attempt < STORM_ATTEMPTS; attempt += 1) {
    const salt = 10 + attempt * 8;
    const radii = [3, 4].map((k) => bowl.rim + STORM_PX.from + STORM_PX.span * roll(salt + k));
    const windows = radii.map((radius) => cornerWindow(bowl, bounds, radius));
    if (!windows[0] || !windows[1]) continue;
    const from = Math.max(windows[0].from, windows[1].from);
    const to = Math.min(windows[0].to, windows[1].to);
    if (to - from < STORM_MIN_TURN) continue;
    // From near one end of the corner's window to near the other.
    const turns = [from + (to - from) * 0.3 * roll(salt + 1), to - (to - from) * 0.3 * roll(salt + 2)];
    const corner = Math.floor(roll(salt) * 4);
    const signX = corner % 2 === 0 ? -1 : 1;
    const signY = corner < 2 ? -1 : 1;
    const [start, end] = [0, 1].map((k) => ({
      x: bowl.x + signX * radii[k] * Math.cos(turns[k]),
      y: bowl.y + signY * radii[k] * Math.sin(turns[k]),
      z: STORM_PX.z + 40 * roll(salt + 5 + k),
    }));
    return { from: start, to: end, seed };
  }
  return null;
}

/** The storm's light on the crater's kit solids: cold blue-white, a deep slate fill (designs 081, 082). */
const STORMY_MOOD = Object.freeze({
  key: [0.82, 0.9, 1.0],
  sky: [0.2, 0.25, 0.36],
  bounce: [0.08, 0.1, 0.14],
  sheen: [0.3, 0.55],
  shadow: [0.34, 0.4, 0.55, 0.55],
});

/**
 * Stormy Mountains: the mountain and its crater, the cloud sea round it, and two lightning ribbons
 * whose strikes the board schedules itself, lighting the ground and clouds as they fall; the crater's
 * dressing is the kit's (highland.craterDressing, craterProps).
 */
function stormyMountainsBoard({ three, material }) {
  const own = {
    uBowl: { value: new three.Vector4() },
    uFoot: { value: 0 },
    uPeakLeft: { value: new three.Vector4() },
    uPeakRight: { value: new three.Vector4() },
    uRidgeLeft: { value: new three.Vector2() },
    uRidgeRight: { value: new three.Vector2() },
    uEmblem: { value: new three.Vector3() },
    uFlash: { value: new three.Vector4() },
    uFarPeak: { value: new three.Vector3() },
  };
  const make = (vertex, fragment, extra, uniforms = own) => material(vertex, fragment, extra, uniforms);
  const materials = {
    terrain: make(highland.TERRAIN_VERTEX, highland.TERRAIN_FRAGMENT),
    clouds: make(highland.CLOUD_VERTEX, highland.CLOUD_FRAGMENT, { transparent: true, depthWrite: false }),
    bakePre: make(glsl.FULLSCREEN_VERTEX, highland.BAKE_MOUNTAIN_FRAGMENT, BAKE_OPTIONS),
    bakeField: make(glsl.FULLSCREEN_VERTEX, highland.BAKE_FIELD_FRAGMENT, BAKE_OPTIONS),
    // Mountain faces are steep: occlusion follows the slope, or every face would bake dark.
    bakeLight: make(glsl.FULLSCREEN_VERTEX, glsl.bakeLightFragment({ aoFollowsSlope: true }), BAKE_OPTIONS),
  };
  const terrain = new three.Mesh(new three.BufferGeometry(), materials.terrain);
  const clouds = new three.Mesh(new three.BufferGeometry(), materials.clouds);
  clouds.renderOrder = 1;
  // Design 081: the crater's boulders and pines are the kit's, standing on the baked mountain.
  const kit = createKitProps({ three, material, own, mood: STORMY_MOOD, reveal: 'vec3(0.7, 0.95, 1.1)', ground: true });
  const bolts = BOLT_CYCLES_S.map(() => {
    const uniforms = {
      uBoltFrom: { value: new three.Vector3() },
      uBoltTo: { value: new three.Vector3() },
      uBoltSeed: { value: 0 },
      uBoltPower: { value: 0 },
      uBoltGrow: { value: 0 },
    };
    const boltMaterial = make(
      highland.BOLT_VERTEX,
      highland.BOLT_FRAGMENT,
      // Double-sided: which way the ribbon winds on screen turns with the stroke.
      { transparent: true, depthWrite: false, blending: three.AdditiveBlending, side: three.DoubleSide },
      uniforms
    );
    const mesh = new three.Mesh(boltGeometry(three), boltMaterial);
    mesh.renderOrder = 2;
    mesh.visible = false;
    return { mesh, uniforms, material: boltMaterial };
  });
  let spots = null;
  let bounds = null;

  const hideStorm = () => {
    for (const bolt of bolts) bolt.mesh.visible = false;
    own.uFlash.value.w = 0;
  };

  return {
    objects: [terrain, ...kit.objects, clouds, ...bolts.map((bolt) => bolt.mesh)],
    materials: [...Object.values(materials), ...kit.materials, ...bolts.map((bolt) => bolt.material)],
    bakePre: materials.bakePre,
    bakeField: materials.bakeField,
    bakeLight: materials.bakeLight,
    spots(layout) {
      const bowl = craterBowl(layout);
      const peaks = mountainPeaks(layout, bowl);
      const emblem = craterEmblem(layout, bowl);
      // Design 084: the emblem is the scene's one bright thing; its gold lights the floor round it.
      const glows = emblem?.r > 0 ? [{ x: emblem.x, y: emblem.y, r: emblem.r + EMBLEM_GLOW.reach, colour: EMBLEM_GLOW.colour, strength: EMBLEM_GLOW.strength }] : [];
      return {
        bowl,
        peaks,
        emblem,
        table: tableBounds(layout),
        dressing: highland.craterDressing(layout, bowl, peaks),
        glows,
      };
    },
    apply(next, nextBounds) {
      spots = next;
      bounds = nextBounds;
      const { bowl, peaks, emblem } = next;
      own.uBowl.value.set(bowl?.x ?? 0, bowl?.y ?? 0, bowl?.floor ?? 0, bowl?.rim ?? 0);
      own.uFoot.value = bowl?.foot ?? 0;
      for (const [side, peak] of [
        ['Left', peaks.left],
        ['Right', peaks.right],
      ]) {
        own[`uPeak${side}`].value.set(peak?.x ?? 0, peak?.y ?? 0, peak?.r ?? 0, peak?.h ?? 0);
        own[`uRidge${side}`].value.set(peak?.ridge?.x ?? 0, peak?.ridge?.y ?? 0);
      }
      own.uEmblem.value.set(emblem?.x ?? 0, emblem?.y ?? 0, emblem?.r ?? 0);
      // A far peak painted in the cloud sea past the far-left corner, in the frame (not under the panel).
      const table = next.table;
      own.uFarPeak.value.set(table.x + table.w * 0.06, table.y + table.h * 1.24, bowl ? Math.min(220, table.w * 0.14) : 0);
      kit.set(next.dressing?.length ? highland.craterProps(next.dressing) : null);
      replaceGeometry(terrain, terrainGrid(three, bounds));
      clouds.visible = Boolean(bowl);
      replaceGeometry(
        clouds,
        new three.PlaneGeometry(
          bounds.w,
          bounds.h,
          Math.max(1, Math.round(bounds.w / highland.CLOUD_SPACING_PX)),
          Math.max(1, Math.round(bounds.h / highland.CLOUD_SPACING_PX))
        ).translate(bounds.x + bounds.w / 2, bounds.y + bounds.h / 2, 0)
      );
      hideStorm();
    },
    /** Lightning at `seconds` (null: frozen, none). */
    tick(seconds) {
      hideStorm();
      if (seconds === null || !spots || !bounds) return;
      let brightest = null;
      bolts.forEach((bolt, slot) => {
        const cycle = BOLT_CYCLES_S[slot];
        const index = Math.floor(seconds / cycle);
        if (unitHash(index, slot * 31 + 90) > STRIKE_CHANCE) return;
        const age = seconds - (index * cycle + unitHash(index, slot * 31 + 91) * (cycle - STRIKE_S));
        const power = strikePower(age);
        const path = power > 0 ? strikePath(index, slot, spots, spots.table) : null;
        if (!path) return;
        bolt.mesh.visible = true;
        bolt.uniforms.uBoltFrom.value.set(path.from.x, path.from.y, path.from.z);
        bolt.uniforms.uBoltTo.value.set(path.to.x, path.to.y, path.to.z);
        bolt.uniforms.uBoltSeed.value = path.seed;
        bolt.uniforms.uBoltPower.value = power;
        bolt.uniforms.uBoltGrow.value = Math.min(1, age / 0.06);
        if (!brightest || power > brightest.power) brightest = { power, at: path.to };
      });
      if (brightest) own.uFlash.value.set(brightest.at.x, brightest.at.y, brightest.at.z, brightest.power);
    },
  };
}

/**
 * Every leaf as one instanced strip: LEAF_SEGMENTS along, three columns across (the midrib between
 * the halves); position.xy is (across -1..1, along 0..1), the leaf's own data per instance.
 */
const leafGeometry = (three, leaves) => {
  const positions = [];
  const index = [];
  for (let i = 0; i <= forest.LEAF_SEGMENTS; i += 1) {
    for (const across of [-1, 0, 1]) positions.push(across, i / forest.LEAF_SEGMENTS, 0);
  }
  for (let i = 0; i < forest.LEAF_SEGMENTS; i += 1) {
    for (let column = 0; column < 2; column += 1) {
      const a = i * 3 + column;
      index.push(a, a + 1, a + 3, a + 1, a + 4, a + 3);
    }
  }
  const root = new Float32Array(leaves.length * 4);
  const shape = new Float32Array(leaves.length * 4);
  const bend = new Float32Array(leaves.length * 4);
  leaves.forEach((leaf, i) => {
    root.set([leaf.x, leaf.y, leaf.yaw, leaf.follow], i * 4);
    shape.set([leaf.length, leaf.width, leaf.kind, leaf.tint], i * 4);
    bend.set([leaf.lift, leaf.droop, leaf.fold, leaf.seed], i * 4);
  });
  const geometry = new three.InstancedBufferGeometry();
  geometry.setAttribute('position', new three.Float32BufferAttribute(positions, 3));
  geometry.setIndex(index);
  geometry.setAttribute('aRoot', new three.InstancedBufferAttribute(root, 4));
  geometry.setAttribute('aShape', new three.InstancedBufferAttribute(shape, 4));
  geometry.setAttribute('aBend', new three.InstancedBufferAttribute(bend, 4));
  geometry.instanceCount = leaves.length;
  return geometry;
};

/** Indices of a ring-by-ring lathe `around` vertices wide, starting at vertex `first`. */
const latheIndex = (index, first, rings, around) => {
  for (let ring = 0; ring < rings; ring += 1) {
    for (let k = 0; k < around; k += 1) {
      const a0 = first + ring * around + k;
      const a1 = first + ring * around + ((k + 1) % around);
      index.push(a0, a0 + around, a1, a1, a0 + around, a1 + around);
    }
  }
};

/** An instanced geometry: `parts` per vertex (attribute `name`, `size` wide), `index`, and per-instance attributes. */
const instancedGeometry = (three, { name, size, parts, index }, instances) => {
  const geometry = new three.InstancedBufferGeometry();
  geometry.setAttribute('position', new three.Float32BufferAttribute(new Float32Array((parts.length / size) * 3), 3));
  geometry.setAttribute(name, new three.Float32BufferAttribute(parts, size));
  geometry.setIndex(index);
  for (const [attribute, width, values] of instances) {
    geometry.setAttribute(attribute, new three.InstancedBufferAttribute(Float32Array.from(values), width));
  }
  geometry.instanceCount = instances[0][2].length / instances[0][1];
  return geometry;
};

/** The bell flowers: per vertex aPart (stem ribbon, then the bell's lathe), per instance root and size. */
const bellGeometry = (three, bells) => {
  const { rings, around, stem } = forest.BELL_SEGMENTS;
  const parts = [];
  const index = [];
  for (let i = 0; i <= stem; i += 1) parts.push(0, i / stem, -1, 0, i / stem, 1);
  for (let i = 0; i < stem; i += 1) index.push(i * 2, i * 2 + 1, i * 2 + 2, i * 2 + 1, i * 2 + 3, i * 2 + 2);
  const first = (stem + 1) * 2;
  for (let ring = 0; ring <= rings; ring += 1) {
    for (let k = 0; k < around; k += 1) parts.push(1, ring / rings, (k / around) * 2 * Math.PI);
  }
  latheIndex(index, first, rings, around);
  return instancedGeometry(three, { name: 'aPart', size: 3, parts, index }, [
    ['aRoot', 4, bells.flatMap((bell) => [bell.x, bell.y, bell.yaw, bell.seed])],
    ['aSize', 3, bells.flatMap((bell) => [bell.height, bell.reach, bell.radius])],
  ]);
};

/** The flower spikes: per vertex aCone (up and round the lathe), per instance root and size. */
const spikeGeometry = (three, spikes) => {
  const { rings, around } = forest.SPIKE_SEGMENTS;
  const parts = [];
  const index = [];
  for (let ring = 0; ring <= rings; ring += 1) {
    for (let k = 0; k < around; k += 1) parts.push(ring / rings, (k / around) * 2 * Math.PI);
  }
  latheIndex(index, 0, rings, around);
  return instancedGeometry(three, { name: 'aCone', size: 2, parts, index }, [
    ['aRoot', 4, spikes.flatMap((spike) => [spike.x, spike.y, spike.leanYaw, spike.seed])],
    ['aSize', 3, spikes.flatMap((spike) => [spike.height, spike.radius, spike.lean])],
  ]);
};

/**
 * The jungle's trees in the kit's light (designs 081, 082): violet bark, crowns of teal or violet
 * leafy lumps, dark vines; a cool key, the shade violet from the jungle round it.
 */
const JUNGLE_MOOD = Object.freeze({
  key: [0.86, 0.9, 1.0],
  sky: [0.24, 0.22, 0.44],
  bounce: [0.12, 0.07, 0.18],
  sheen: [0.3, 0.55],
  shadow: [0.32, 0.26, 0.5, 0.55],
});
const JUNGLE_BARK = [0.13, 0.07, 0.22, 0];
// Design 084: every crown two-tone, as the card's: a deep teal body (two teals), its fringe tipped pink.
const JUNGLE_CROWNS = [
  { body: [0.03, 0.17, 0.16, 0], light: [0.07, 0.32, 0.28, 0] },
  { body: [0.03, 0.13, 0.17, 0], light: [0.06, 0.26, 0.3, 0] },
];
const JUNGLE_FRINGE = [0.92, 0.26, 0.68, 0];
const JUNGLE_VINE = [0.05, 0.015, 0.08, 0];
const JUNGLE_BEAD = [0.95, 0.36, 0.75, 0];

/** A point on the quadratic curve from `from` via `via` to `to` at t. */
const onLimb = ({ from, via, to }, t) => [0, 1, 2].map((k) => (1 - t) ** 2 * from[k] + 2 * (1 - t) * t * via[k] + t ** 2 * to[k]);

/**
 * Every tree as the kit's solids: each limb a tube up its curve (the trunk flaring at its foot), each
 * clump of the crown a foliage ball (its shade from the layout as how lit it sits), each vine a thin
 * dark strand hanging from the crown with pink beads down it.
 */
export function jungleTreeProps(trees) {
  const props = createPropBuilder();
  for (const tree of trees) {
    for (const limb of tree.limbs) {
      const points = Array.from({ length: 9 }, (_, i) => onLimb(limb, i / 8));
      const radii = points.map((_, i) => {
        const t = i / 8;
        return (limb.r0 + (limb.r1 - limb.r0) * t) * (1 + limb.flare * 0.6 * Math.exp(-t * 9));
      });
      props.tube(points, radii, JUNGLE_BARK, { sides: 12 });
    }
  }
  // Each crown a cluster of leafy lumps (design 082), dark in the creases between them, built about
  // the crown's centre so the leaves on its flat tops lie outward from it.
  for (const tree of trees) {
    const palette = JUNGLE_CROWNS[tree.palette] ?? JUNGLE_CROWNS[0];
    const lumps = tree.puffs.map((puff) => {
      const base = palette.body.map((v, k) => (k < 3 ? v + (palette.light[k] - v) * puff.shade : 0));
      const outward = [puff.x - tree.cx, puff.y - tree.cy];
      const length = Math.hypot(outward[0], outward[1]) || 1;
      // A fringe clump's outer, upper face pink-tipped; its body and every inner clump teal.
      const color = puff.fringe
        ? (d) => {
            const tip = Math.max(0, Math.min(1, ((d[0] * outward[0] + d[1] * outward[1]) / length) * 1.4 + d[2] * 0.6 - 0.5));
            return base.map((v, k) => (k < 3 ? v + (JUNGLE_FRINGE[k] - v) * tip * 0.75 : 0));
          }
        : base;
      return { x: puff.x - tree.cx, y: puff.y - tree.cy, z: puff.z, rx: puff.r, rz: puff.r * 0.8, color };
    });
    const leaf = Math.max(6, (tree.puffs.reduce((sum, puff) => sum + puff.r, 0) / Math.max(1, tree.puffs.length)) * 0.2);
    props.at({ x: tree.cx, y: tree.cy, ground: false }, () => props.look({ kind: LOOK.foliage, leaf, sway: 0.9 }, () => props.lumps(lumps, { crease: 0.5 })));
  }
  props.look({ kind: LOOK.foliage, sway: 0.8 }, () => {
    for (const tree of trees) {
      // Design 084: each vine a sagging curve from the crown down to the floor, beaded pink.
      for (const vine of tree.vines) {
        const strand = Array.from({ length: 11 }, (_, i) => {
          const t = i / 10;
          const along = [0, 1, 2].map((k) => vine[['x', 'y', 'z'][k]] + (vine.to[k] - vine[['x', 'y', 'z'][k]]) * t);
          along[2] -= vine.sag * vine.z * 4 * t * (1 - t);
          return [along[0], along[1], Math.max(along[2], 0)];
        });
        props.tube(strand, vine.width * 0.12, JUNGLE_VINE, { sides: 5 });
        for (let i = 2; i < 10; i += 3) props.blob({ x: strand[i][0], y: strand[i][1], z: strand[i][2], rx: vine.width * 0.2, color: JUNGLE_BEAD, sides: 8, rings: 6 });
      }
    }
  });
  return props;
}

/**
 * Perilous Jungle: the ground, the poison's sheet, every leaf, the bell flowers and flower spikes,
 * the trees (limbs, foliage, vines) and the spores.
 */
function perilousJungleBoard({ three, material, seeded }) {
  const own = {
    uCards: { value: Array.from({ length: MAX_CARD_RECTS }, () => new three.Vector4()) },
    uCore: { value: new three.Vector4() },
    uTable: { value: new three.Vector4() },
    uBogs: { value: Array.from({ length: MAX_BOGS * MAX_BOG_LOBES }, () => new three.Vector3()) },
    uIslands: { value: Array.from({ length: MAX_BOGS }, () => new three.Vector3()) },
    uCrowns: { value: Array.from({ length: MAX_TREES }, () => new three.Vector4()) },
    uTrunks: { value: Array.from({ length: MAX_TREES }, () => new three.Vector4()) },
  };
  const make = (vertex, fragment, extra) => material(vertex, fragment, extra, own);
  const materials = {
    terrain: make(forest.TERRAIN_VERTEX, forest.TERRAIN_FRAGMENT),
    // Pushed back a hair so the banks right at the poison's level win the depth test, not flicker.
    poison: make(forest.POISON_VERTEX, forest.POISON_FRAGMENT, {
      polygonOffset: true,
      polygonOffsetFactor: 1,
      polygonOffsetUnits: 2,
    }),
    // Both sides: a leaf curling over shows its underside. Edges by alpha to coverage.
    leaves: make(forest.LEAF_VERTEX, forest.LEAF_FRAGMENT, { side: three.DoubleSide, alphaToCoverage: true }),
    bells: make(forest.BELL_VERTEX, forest.BELL_FRAGMENT, { side: three.DoubleSide }),
    spikes: make(forest.SPIKE_VERTEX, forest.SPIKE_FRAGMENT),
    spores: make(forest.SPORE_VERTEX, forest.SPORE_FRAGMENT, {
      transparent: true,
      depthWrite: false,
      blending: three.AdditiveBlending,
    }),
    bakeField: make(glsl.FULLSCREEN_VERTEX, forest.BAKE_FIELD_FRAGMENT, BAKE_OPTIONS),
  };
  const terrain = new three.Mesh(new three.BufferGeometry(), materials.terrain);
  const poison = new three.Mesh(new three.BufferGeometry(), materials.poison);
  const leaves = new three.Mesh(new three.BufferGeometry(), materials.leaves);
  const bells = new three.Mesh(new three.BufferGeometry(), materials.bells);
  const spikes = new three.Mesh(new three.BufferGeometry(), materials.spikes);
  const kit = createKitProps({ three, material, own, mood: JUNGLE_MOOD, reveal: 'vec3(1.0, 0.45, 0.85)' });
  const spores = new three.Points(seeded(SPORE_COUNT), materials.spores);
  spores.renderOrder = 2;
  return {
    objects: [terrain, poison, leaves, bells, spikes, ...kit.objects, spores],
    materials: [...Object.values(materials), ...kit.materials],
    bakeField: materials.bakeField,
    spots: (layout) => jungleSpots(layout),
    apply(spots, bounds) {
      const { cards, core, table, bogs, trees } = spots;
      own.uTable.value.set(table.x, table.y, table.x + table.w, table.y + table.h);
      // Footprints not in use lie far off the table, so no clearing forms round them; lobes, islands
      // and trees not in use have no radius.
      const setRect = (vector, rect) =>
        rect ? vector.set(rect.x, rect.y, rect.x + rect.w, rect.y + rect.h) : vector.set(-1e5, -1e5, -1e5, -1e5);
      own.uCards.value.forEach((vector, i) => setRect(vector, cards[i]));
      setRect(own.uCore.value, core);
      const lobes = bogs.flatMap((bog) => bog.lobes);
      own.uBogs.value.forEach((vector, i) => (lobes[i] ? vector.set(lobes[i].x, lobes[i].y, lobes[i].r) : vector.set(0, 0, 0)));
      own.uIslands.value.forEach((vector, i) => {
        const island = bogs[i]?.island;
        return island ? vector.set(island.x, island.y, island.r) : vector.set(0, 0, 0);
      });
      own.uCrowns.value.forEach((crown, i) =>
        trees[i] ? crown.set(trees[i].cx, trees[i].cy, trees[i].crown, trees[i].cz) : crown.set(-1e5, -1e5, 0, 0)
      );
      own.uTrunks.value.forEach((trunk, i) =>
        trees[i] ? trunk.set(trees[i].x, trees[i].y, trees[i].trunk, trees[i].side) : trunk.set(-1e5, -1e5, 0, 0)
      );
      replaceGeometry(terrain, terrainGrid(three, bounds));
      replaceGeometry(
        poison,
        new three.PlaneGeometry(bounds.w, bounds.h).translate(
          bounds.x + bounds.w / 2,
          bounds.y + bounds.h / 2,
          forest.WATER_LEVEL
        )
      );
      replaceGeometry(leaves, leafGeometry(three, jungleLeaves(spots)));
      replaceGeometry(bells, bellGeometry(three, spots.bells));
      replaceGeometry(spikes, spikeGeometry(three, spots.spikes));
      kit.set(trees.length ? jungleTreeProps(trees) : null);
    },
  };
}

const BOARDS = {
  'brooklet-hill': brookletHillBoard,
  'community-center': communityCenterBoard,
  'crystal-cave': crystalCaveBoard,
  'dark-city': darkCityBoard,
  'dimension-valley': dimensionValleyBoard,
  'distortion-world': distortionWorldBoard,
  'fairy-garden': fairyGardenBoard,
  'fighting-stadium': fightingStadiumBoard,
  'forest-of-vitality': forestOfVitalityBoard,
  'full-metal-lab': fullMetalLabBoard,
  'grand-tree': grandTreeBoard,
  levincia: levinciaBoard,
  'lumiose-city': lumioseCityBoard,
  'magma-basin': magmaBasinBoard,
  'magnetic-storm': magneticStormBoard,
  'mountain-ring': mountainRingBoard,
  'neutralization-zone': neutralizationZoneBoard,
  'mystery-garden': mysteryGardenBoard,
  'old-cemetery': oldCemeteryBoard,
  'perilous-jungle': perilousJungleBoard,
  'pokemon-center': pokemonCenterBoard,
  'scorched-earth': scorchedEarthBoard,
  'shopping-center': shoppingCenterBoard,
  'steel-shelter': steelShelterBoard,
  'stormy-mountains': stormyMountainsBoard,
  'surfing-beach': surfingBeachBoard,
};

/**
 * @param {{ three: typeof import('three'), renderer: import('three').WebGLRenderer,
 *   parent: import('three').Object3D, motionReduced?: () => boolean, onNeedsRender?: () => void,
 *   isHidden?: () => boolean, random?: () => number }} deps
 *   `parent` is the table frame (board-scene.js `tableFrame`); `onNeedsRender` asks the scene for a
 *   frame (ambient animation, 30 fps while shown).
 * @returns {{ setLayout: (layout: object) => void, setTarget: (key: string|null) => boolean,
 *   play: () => number, settle: () => void, setKey: (key: string|null) => boolean,
 *   update: (now: number, camera?: import('three').PerspectiveCamera) => boolean, active: () => boolean,
 *   cutout: { glsl: string, uniforms: object }, dispose: () => void }}
 *   `setTarget` records the board the view wants (true when that changed); `play` animates from the
 *   shown board to it and returns the hold (stadium-environment-timeline.mjs): a reveal over the mat,
 *   a reveal over the outgoing board's last plate (a swap), or a dissolve; `settle` snaps to it.
 *   `setKey` is `setTarget` then `play`. `update` (each frame, before the scene renders) bakes when
 *   needed and returns true while a transition runs.
 */
export function createStadiumEnvironment({
  three,
  renderer,
  parent,
  motionReduced = () => false,
  onNeedsRender = () => {},
  isHidden = () => globalThis.document?.hidden === true,
  random = Math.random,
}) {
  const group = new three.Group();
  group.name = 'board3d-stadium-env';
  group.visible = false;
  parent.add(group);

  const uniforms = {
    uMin: { value: new three.Vector2() },
    uSize: { value: new three.Vector2(1, 1) },
    uOrigin: { value: new three.Vector2() },
    uReveal: { value: 0 },
    uExit: { value: 0 },
    uTime: { value: 0 },
    uSun: { value: new three.Vector3(...glsl.SUN_DIRECTION).normalize() },
    uField: { value: null },
    uPre: { value: null },
    uLight: { value: null },
    uTexel: { value: new three.Vector2() },
    uFocal: { value: 1000 },
    uEye: { value: new three.Vector3() },
    // Design 080: every card footprint, for the shared FOOTPRINTS chunk (fieldCalm).
    uFootprints: { value: Array.from({ length: glsl.MAX_FOOTPRINTS }, () => new three.Vector4()) },
    uFootprintCount: { value: 0 },
    uFootprintBox: { value: new three.Vector4(-1e5, -1e5, -1e5, -1e5) },
    // Design 084: the shown board's contact glows, for the shared GLOW chunk (setGlows).
    uGlows: { value: Array.from({ length: MAX_GLOWS }, () => new three.Vector4()) },
    uGlowTints: { value: Array.from({ length: MAX_GLOWS }, () => new three.Vector4()) },
    uGlowCount: { value: 0 },
  };
  const cutout = {
    glsl: glsl.CUTOUT_GLSL,
    uniforms: {
      uMin: uniforms.uMin,
      uSize: uniforms.uSize,
      uOrigin: uniforms.uOrigin,
      uReveal: uniforms.uReveal,
      uExit: uniforms.uExit,
      uCutoutOn: { value: 0 },
      uUnderOn: { value: 0 },
      uUnderMin: { value: new three.Vector2() },
      uUnderSize: { value: new three.Vector2() },
      uTableFromWorld: { value: new three.Matrix4() },
    },
  };

  const kit = {
    three,
    /** A board material: the shared uniforms plus the board's own (same uniform objects, shared values). */
    material: (vertexShader, fragmentShader, extra = {}, own = {}) =>
      new three.ShaderMaterial({ vertexShader, fragmentShader, uniforms: { ...uniforms, ...own }, ...extra }),
    seeded: (count) => {
      const geometry = new three.BufferGeometry();
      geometry.setAttribute('position', new three.BufferAttribute(new Float32Array(count * 3), 3));
      geometry.setAttribute(
        'aSeed',
        new three.BufferAttribute(Float32Array.from({ length: count * 4 }, () => random()), 4)
      );
      return geometry;
    },
    // For boards built in their own modules (stadium-env-<board>.mjs).
    bakeOptions: BAKE_OPTIONS,
    terrainGrid: (bounds) => terrainGrid(three, bounds),
    replaceGeometry,
  };
  const bakeLight = kit.material(glsl.FULLSCREEN_VERTEX, glsl.BAKE_LIGHT_FRAGMENT, BAKE_OPTIONS);
  const bakeCamera = new three.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  const bakeQuad = new three.Mesh(new three.PlaneGeometry(2, 2), bakeLight);
  bakeQuad.frustumCulled = false;
  const bakeScene = new three.Scene();
  bakeScene.add(bakeQuad);
  const bufferSize = new three.Vector2();
  /** Bake programs are built for a render target (linear output): they compile with this one bound. */
  const compileTarget = new three.WebGLRenderTarget(1, 1, { depthBuffer: false });

  /** Boards built so far, by key, each in a group of its own. */
  const boards = new Map();
  let key = null;
  let layout = null;
  let dirty = false;
  let appliedFor = '';
  let bakedFor = '';
  let targets = null;
  const timeline = createEnvironmentTimeline();
  /** The outgoing board's last plate while the incoming one reveals over it (a swap). */
  let underTarget = null;
  /** The plate shows the shown board fully revealed: a swap can lay the next board over it. */
  let plateSettled = false;
  let ambientTimer = null;
  let disposed = false;
  // The plate (see PLATE_MAX_PIXELS): made when first needed; stale when what it shows is out of date.
  let plateTarget = null;
  let plateStale = true;
  let lastStep = Number.NaN;
  let plateMaterial = null;
  let plateScene = null;
  const clearColour = new three.Color();
  const watched = new Float64Array(3 + 4 + 16 + 16 + 2);
  const onContextRestored = () => {
    plateStale = true;
    onNeedsRender();
  };
  renderer.domElement?.addEventListener?.('webglcontextrestored', onContextRestored);
  let unsupported = false;
  /** The last camera update was given: a board compiles for it even on a frame given none. */
  let lastCamera = null;
  /** Compiles still running: three polls their materials, so dispose waits for them. */
  const inFlight = new Set();

  const plateTargetOf = () => {
    // Mipmapped for the tilt-shift's taps (three resolves the samples, then builds the chain).
    plateTarget ??= new three.WebGLRenderTarget(1, 1, {
      type: three.HalfFloatType,
      samples: PLATE_SAMPLES,
      generateMipmaps: true,
      minFilter: three.LinearMipmapLinearFilter,
    });
    return plateTarget;
  };

  /** True when the camera, the table or the canvas differ from the last time it was asked. */
  const viewChanged = (camera) => {
    let changed = false;
    const mark = (index, value) => {
      if (watched[index] === value) return;
      watched[index] = value;
      changed = true;
    };
    let index = 0;
    for (const value of [
      ...camera.position.toArray(),
      ...camera.quaternion.toArray(),
      ...camera.projectionMatrix.elements,
      ...group.matrixWorld.elements,
      bufferSize.x,
      bufferSize.y,
    ]) {
      mark(index, value);
      index += 1;
    }
    return changed;
  };

  const boardOf = (wanted) => {
    if (!boards.has(wanted)) {
      const board = BOARDS[wanted](kit);
      // Design 083: the board's ambient drift (stadium-env-drift.mjs BOARD_DRIFT), drawn with it.
      board.drift = createDrift(kit, BOARD_DRIFT[wanted] ?? []);
      board.objects = [...board.objects, ...board.drift.objects];
      board.materials = [...board.materials, ...board.drift.materials];
      board.holder = new three.Group();
      board.holder.name = `board3d-stadium-env-${wanted}`;
      for (const object of board.objects) {
        object.frustumCulled = false;
        object.layers.set(STADIUM_ENV_LAYER);
        board.holder.add(object);
      }
      group.add(board.holder);
      boards.set(wanted, board);
    }
    return boards.get(wanted);
  };

  const stopAmbient = () => {
    if (ambientTimer !== null) clearTimeout(ambientTimer);
    ambientTimer = null;
  };

  const scheduleAmbient = () => {
    if (ambientTimer !== null || motionReduced() || isHidden()) return;
    // A fifth short: the frame this asks for waits for the next vsync, so the pace holds at AMBIENT_FPS.
    ambientTimer = setTimeout(() => {
      ambientTimer = null;
      if (key && !disposed) onNeedsRender();
    }, (1000 / AMBIENT_FPS) * 0.8);
  };

  const renderBake = (target, material) => {
    bakeQuad.material = material;
    renderer.setRenderTarget(target);
    renderer.render(bakeScene, bakeCamera);
  };

  const halfFloatTarget = (width, height) =>
    new three.WebGLRenderTarget(width, height, {
      type: three.HalfFloatType,
      minFilter: three.LinearFilter,
      magFilter: three.LinearFilter,
      depthBuffer: false,
    });

  const disposeTargets = () => {
    targets?.field.dispose();
    targets?.light.dispose();
    targets?.pre?.dispose();
  };

  /**
   * The board's ground field and its light, at ~BAKE_TEXELS_PER_PX texels per px of its scene, fewer
   * when that would pass BAKE_MAX_TEXEL_AREA. A board's first pass (`bakePre`) bakes before its
   * field, which reads it as uPre.
   */
  const bake = (bounds, board) => {
    const texelsPerPx = Math.min(glsl.BAKE_TEXELS_PER_PX, Math.sqrt(glsl.BAKE_MAX_TEXEL_AREA / (bounds.w * bounds.h)));
    const width = Math.max(2, Math.min(glsl.BAKE_MAX_TEXELS, Math.round(bounds.w * texelsPerPx)));
    const height = Math.max(2, Math.round((width * bounds.h) / bounds.w));
    if (!targets || targets.field.width !== width || targets.field.height !== height) {
      disposeTargets();
      targets = {
        pre: null,
        field: halfFloatTarget(width, height),
        light: new three.WebGLRenderTarget(width, height, {
          type: three.UnsignedByteType,
          minFilter: three.LinearMipmapLinearFilter,
          magFilter: three.LinearFilter,
          generateMipmaps: true,
          depthBuffer: false,
        }),
      };
    }
    uniforms.uTexel.value.set(1 / width, 1 / height);
    const previous = renderer.getRenderTarget();
    if (board.bakePre) {
      targets.pre ??= halfFloatTarget(width, height);
      renderBake(targets.pre, board.bakePre);
      uniforms.uPre.value = targets.pre.texture;
    }
    renderBake(targets.field, board.bakeField);
    uniforms.uField.value = targets.field.texture;
    renderBake(targets.light, board.bakeLight ?? bakeLight);
    uniforms.uLight.value = targets.light.texture;
    renderer.setRenderTarget(previous);
  };

  /**
   * The shown board's landmarks from the layout: its meshes and uniforms, then (unless `bakeToo` is
   * false) its bake. Each runs again only when the landmarks or the board changed.
   */
  const applyLayout = (bakeToo = true) => {
    const bounds = sceneBounds(layout, key);
    if (!(bounds.w > 0 && bounds.h > 0)) return false;
    const board = boardOf(key);
    const spots = board.spots(layout);
    const stadium = layout.stadium;
    const origin = stadium
      ? { x: stadium.x + stadium.w / 2, y: stadium.y + stadium.h / 2 }
      : { x: bounds.x + bounds.w / 2, y: layout.depth };
    // The footprints too: a board's bake may keep its ground calm round them (design 080).
    const footprints = environmentFootprints(layout);
    const signature = JSON.stringify([key, bounds, spots, origin, footprints]);
    if (signature !== appliedFor) {
      uniforms.uMin.value.set(bounds.x, bounds.y);
      uniforms.uSize.value.set(bounds.w, bounds.h);
      uniforms.uOrigin.value.set(origin.x, origin.y);
      setFootprints(uniforms, footprints);
      setGlows(uniforms, spots?.glows ?? []);
      board.apply(spots, bounds);
      board.drift.setEmitters(spots?.driftEmitters ?? []);
      board.drift.setArea(driftArea(tableBounds(layout), bounds));
      const cards = [...footprints.slabs, ...footprints.flats];
      board.drift.setAvoid(cards.length ? oppHandRect(layout, union(cards)) : null);
      appliedFor = signature;
    }
    if (!bakeToo || signature === bakedFor) return true;
    bake(bounds, board);
    bakedFor = signature;
    return true;
  };

  const setLayout = (next) => {
    if (disposed || !next) return;
    layout = next;
    dirty = true;
  };

  /** A board shows once its programs are ready; without compileAsync, update compiles them itself. */
  const showable = (board) => board.compiled || !renderer.compileAsync;

  /**
   * `compile` (renderer.compile or compileAsync) on the board's meshes as board-scene.js draws them:
   * in the environment's own pass, the camera on STADIUM_ENV_LAYER (only lights on that layer
   * count), into the plate. A program built for another light count or for a render target has
   * another cache key, and three would build it again, on the main thread, the first time the pass
   * draws.
   */
  const compileMeshes = (compile, board, camera) => {
    const mask = camera.layers.mask;
    const previous = renderer.getRenderTarget();
    try {
      camera.layers.set(STADIUM_ENV_LAYER);
      renderer.setRenderTarget(plateTargetOf());
      return compile(board.holder, camera, sceneOf(group));
    } finally {
      camera.layers.mask = mask;
      renderer.setRenderTarget(previous);
    }
  };

  /** compileAsync on the bake passes, a render target bound as when they bake. */
  const compileBakes = (board) => {
    const passes = new three.Scene();
    for (const material of new Set([board.bakePre, board.bakeField, board.bakeLight ?? bakeLight].filter(Boolean))) {
      const quad = new three.Mesh(bakeQuad.geometry, material);
      quad.frustumCulled = false;
      passes.add(quad);
    }
    const previous = renderer.getRenderTarget();
    try {
      renderer.setRenderTarget(compileTarget);
      return renderer.compileAsync(passes, bakeCamera);
    } finally {
      renderer.setRenderTarget(previous);
    }
  };

  /**
   * Compiles a board's programs with compileAsync, so the driver compiles and links them in
   * parallel (KHR_parallel_shader_compile) while frames go on: its bake passes, and every mesh,
   * hidden ones too (the lightning shows only when it strikes). The board stays hidden and the mat
   * shows meanwhile; once ready (or after PREPARE_TIMEOUT_MS), the next frame bakes and starts the
   * reveal. A compile that fails shows the board anyway: three then builds on first draw, as it
   * would without compileAsync.
   */
  const warnCompile = (error) => console.warn('board3d: stadium environment compile failed', error?.message || error);

  /** Starts one compile; resolves when it ends, a failure (thrown or rejected) only a warning. */
  const attempt = (start) => {
    try {
      return Promise.resolve(start()).catch(warnCompile);
    } catch (error) {
      warnCompile(error);
      return Promise.resolve();
    }
  };

  /** A lost context never reports a program linked: compileAsync would poll for ever. */
  const contextLost = () => renderer.getContext?.()?.isContextLost?.() === true;

  const prepare = (board, camera) => {
    if (board.preparing) return;
    // Each compile on its own, so one that throws doesn't stop the other; each tracked from the
    // moment it starts, so dispose knows three still polls its materials.
    const compiles = contextLost()
      ? []
      : [attempt(() => compileBakes(board)), attempt(() => compileMeshes(renderer.compileAsync.bind(renderer), board, camera))];
    for (const compile of compiles) {
      inFlight.add(compile);
      compile.then(() => inFlight.delete(compile));
    }
    const late = new Promise((resolve) => {
      board.lateTimer = setTimeout(resolve, PREPARE_TIMEOUT_MS);
    });
    board.preparing = Promise.race([Promise.all(compiles), late]).then(() => {
      clearTimeout(board.lateTimer);
      board.lateTimer = null;
      board.preparing = null;
      board.compiled = true;
      plateStale = true;
      if (disposed) return;
      board.holder.visible = boards.get(key) === board;
      onNeedsRender();
    });
  };

  /** The board the shown frame draws (a transition's incoming board), or none. */
  const showKey = (next) => {
    if (next === key) return;
    key = next;
    if (key) boardOf(key);
    for (const [boardKey, board] of boards) board.holder.visible = boardKey === key && showable(board);
    group.visible = Boolean(key);
    cutout.uniforms.uCutoutOn.value = key ? 1 : 0;
    uniforms.uReveal.value = 0;
    uniforms.uExit.value = 0;
    dirty = true;
    plateStale = true;
    plateSettled = false;
    lastStep = Number.NaN;
    stopAmbient();
  };

  const dropUnder = () => {
    underTarget?.dispose();
    underTarget = null;
    cutout.uniforms.uUnderOn.value = 0;
  };

  /** Puts the timeline's frame on the board: its key, and the swap's under plate once that ends. */
  const showFrame = (frame) => {
    showKey(frame.key);
    if (!frame.under && underTarget) {
      dropUnder();
      plateStale = true;
    }
    uniforms.uReveal.value = frame.reveal;
    uniforms.uExit.value = frame.exit;
    return frame;
  };

  const setTarget = (next) => {
    if (disposed) return false;
    const wanted = ENVIRONMENT_KEYS.includes(next) && BOARDS[next] ? next : null;
    if (wanted && !unsupported && renderer.extensions?.has?.('EXT_color_buffer_float') === false) {
      console.warn('board3d: stadium environment needs EXT_color_buffer_float; the mat stays');
      unsupported = true;
    }
    return timeline.setTarget(unsupported ? null : wanted);
  };

  const settle = () => {
    if (disposed) return;
    timeline.settle();
    dropUnder();
    showFrame(timeline.frame(0));
    onNeedsRender();
  };

  const play = () => {
    if (disposed) return 0;
    if (motionReduced()) {
      settle();
      return 0;
    }
    const swapReady = Boolean(key) && plateSettled && Boolean(plateTarget) && !timeline.frame(0).animating;
    const outgoing = key;
    const hold = timeline.play({ swapReady });
    const { phase } = timeline.current();
    // A board leaving before it ever showed has nothing to dissolve.
    if (phase === 'exit' && !showable(boards.get(outgoing))) {
      settle();
      return 0;
    }
    if (phase === 'swap') {
      dropUnder();
      underTarget = plateTarget;
      plateTarget = null;
      cutout.uniforms.uUnderOn.value = 1;
      cutout.uniforms.uUnderMin.value.copy(uniforms.uMin.value);
      cutout.uniforms.uUnderSize.value.copy(uniforms.uSize.value);
    }
    showFrame(timeline.frame(0));
    if (hold > 0) onNeedsRender();
    return hold;
  };

  const setKey = (next) => {
    if (!setTarget(next)) return false;
    play();
    return true;
  };

  const update = (now, camera) => {
    if (disposed) return false;
    if (camera) lastCamera = camera;
    showFrame(timeline.frame(now));
    if (!key || !layout) return false;
    const shown = boards.get(key);
    if (!showable(shown)) {
      // The meshes first: a program's cache key depends on its geometry's attributes (three r185:
      // vertexNormals, hasPositionAttribute), so they compile with the geometry they will draw.
      if (lastCamera && applyLayout(false)) prepare(shown, lastCamera);
      return false;
    }
    if (dirty) {
      if (!applyLayout()) return false;
      dirty = false;
      plateStale = true;
      lastStep = Number.NaN;
    }
    const board = shown;
    if (camera && !board.compiled) {
      // No compileAsync: every program now, hidden meshes too, so the first strike doesn't stall a
      // frame compiling its shader. This frame stalls instead: the reveal starts with the next one,
      // or it would run its course while the compile holds the screen.
      if (renderer.compile) compileMeshes(renderer.compile.bind(renderer), board, camera);
      board.compiled = true;
      plateStale = true;
      uniforms.uReveal.value = timeline.frame(now).reveal;
      return true;
    }
    const reduced = motionReduced();
    timeline.start(now);
    const frame = showFrame(timeline.frame(now));
    if (!key) return false;
    // The ambient clock steps at AMBIENT_FPS: frames between steps (a card moving) leave the plate as it is.
    const step = reduced ? 0 : Math.floor((now / 1000) * AMBIENT_FPS) / AMBIENT_FPS;
    if (step !== lastStep) {
      lastStep = step;
      uniforms.uTime.value = step;
      board.tick?.(reduced ? null : step);
      plateStale = true;
    }
    renderer.getDrawingBufferSize(bufferSize);
    group.updateWorldMatrix(true, false);
    if (camera) {
      const scale = plateScale(bufferSize.x, bufferSize.y, renderer.getPixelRatio?.());
      uniforms.uFocal.value = (camera.projectionMatrix.elements[5] * bufferSize.y * scale) / 2;
      if (viewChanged(camera)) plateStale = true;
    }
    cutout.uniforms.uTableFromWorld.value.copy(group.matrixWorld).invert();
    if (camera) uniforms.uEye.value.copy(camera.position).applyMatrix4(cutout.uniforms.uTableFromWorld.value);
    const changing = frame.animating;
    if (changing) plateStale = true;
    if (!changing) scheduleAmbient();
    return changing;
  };

  /**
   * Draws the environment under the board: redraws the plate when it is stale (a time step, a
   * camera, a layout), then lays the plate on the canvas, clearing it first. `scene` and `camera`
   * are the board's; the camera's layers are restored.
   */
  const drawPlate = (scene, camera) => {
    const target = plateTargetOf();
    renderer.getDrawingBufferSize(bufferSize);
    const scale = plateScale(bufferSize.x, bufferSize.y, renderer.getPixelRatio?.());
    const width = Math.max(2, Math.round(bufferSize.x * scale));
    const height = Math.max(2, Math.round(bufferSize.y * scale));
    if (target.width !== width || target.height !== height) {
      target.setSize(width, height);
      plateStale = true;
    }
    if (plateStale) {
      const mask = camera.layers.mask;
      const shadowsAuto = renderer.shadowMap.autoUpdate;
      // three draws shadow casters on the camera's layers only, and any render clears the map's
      // pending redraw. Drawn here (environment layer: no cards), the map would lose the cards'
      // shadows until the next redraw, so they flicker: the board pass below redraws it instead.
      const shadowsDue = renderer.shadowMap.needsUpdate;
      const previous = renderer.getRenderTarget();
      // Over an outgoing board the plate clears to transparent: where the incoming one hasn't
      // revealed yet, the under plate shows through it.
      const clearAlpha = underTarget ? renderer.getClearAlpha() : null;
      if (underTarget) {
        renderer.getClearColor(clearColour);
        renderer.setClearColor(0x000000, 0);
      }
      camera.layers.set(STADIUM_ENV_LAYER);
      renderer.shadowMap.autoUpdate = false;
      renderer.shadowMap.needsUpdate = false;
      renderer.setRenderTarget(target);
      try {
        renderer.render(scene, camera);
      } finally {
        renderer.setRenderTarget(previous);
        renderer.shadowMap.autoUpdate = shadowsAuto;
        renderer.shadowMap.needsUpdate = shadowsDue;
        camera.layers.mask = mask;
        if (clearAlpha !== null) renderer.setClearColor(clearColour, clearAlpha);
      }
      plateStale = false;
      plateSettled =
        !underTarget && showable(boards.get(key)) && uniforms.uReveal.value >= 1 && uniforms.uExit.value <= 0;
    }
    if (!plateScene) {
      plateMaterial = new three.ShaderMaterial({
        vertexShader: glsl.FULLSCREEN_VERTEX,
        fragmentShader: PLATE_FRAGMENT,
        uniforms: {
          uPlate: { value: target.texture },
          uUnder: { value: null },
          uUnderOn: { value: 0 },
          uTiltShift: { value: new three.Vector3(TILT_SHIFT.centre, TILT_SHIFT.band, TILT_SHIFT.edge) },
          uBloom: { value: new three.Vector3(BLOOM.threshold, BLOOM.strength, BLOOM.level) },
        },
        depthTest: false,
        depthWrite: false,
      });
      const quad = new three.Mesh(bakeQuad.geometry, plateMaterial);
      quad.frustumCulled = false;
      plateScene = new three.Scene();
      plateScene.add(quad);
    }
    plateMaterial.uniforms.uPlate.value = target.texture;
    plateMaterial.uniforms.uUnder.value = underTarget?.texture ?? null;
    plateMaterial.uniforms.uUnderOn.value = underTarget ? 1 : 0;
    renderer.render(plateScene, bakeCamera);
  };

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    renderer.domElement?.removeEventListener?.('webglcontextrestored', onContextRestored);
    stopAmbient();
    key = null;
    cutout.uniforms.uCutoutOn.value = 0;
    parent.remove(group);
    const released = [...boards.values()];
    boards.clear();
    for (const board of released) clearTimeout(board.lateTimer);
    const release = () => {
      for (const board of released) {
        for (const object of board.objects) object.geometry.dispose();
        for (const material of board.materials) material.dispose();
      }
      bakeQuad.geometry.dispose();
      bakeLight.dispose();
      compileTarget.dispose();
      plateTarget?.dispose();
      underTarget?.dispose();
      plateMaterial?.dispose();
      disposeTargets();
      targets = null;
    };
    // A compile still polling reads its materials' state: they go once it ends, or after
    // PREPARE_TIMEOUT_MS if it never does (the context was lost mid-compile: three's poll then
    // throws once on the released materials and stops).
    if (!inFlight.size) {
      release();
      return;
    }
    let timer = null;
    const late = new Promise((resolve) => {
      timer = setTimeout(resolve, PREPARE_TIMEOUT_MS);
    });
    Promise.race([Promise.all(inFlight), late]).then(() => {
      clearTimeout(timer);
      release();
    });
  };

  /**
   * The shown board's light for what stands on it (the cards' shadows): `sun`, toward its sun or
   * moon (table frame, unit), and `shadow`, its kit's shadow tint and strength [r, g, b, s] (linear).
   * Read off the board's own materials (its uSun, its kit's uKitShadow), the shared defaults where
   * it has none; null while no board shows.
   */
  const lighting = () => {
    if (!key) return null;
    const board = boards.get(key);
    if (!board) return null;
    if (!board.lighting) board.lighting = boardLighting(board.materials, uniforms.uSun.value);
    return board.lighting;
  };

  return { setLayout, setTarget, play, settle, setKey, update, drawPlate, active: () => key !== null, lighting, cutout, dispose };
}

/** A daylight shadow's tint and strength where a board's kit gives none (stadium-kit.mjs MOODS.day). */
export const DEFAULT_GROUND_SHADOW = Object.freeze([0.42, 0.47, 0.62, 0.62]);

/**
 * A board's light from its materials: the first own `uSun` that differs from the shared one (else
 * the shared sun), the first `uKitShadow` (else DEFAULT_GROUND_SHADOW).
 * @param {import('three').ShaderMaterial[]} materials
 * @param {import('three').Vector3} sharedSun
 * @returns {{ sun: number[], shadow: number[] }}
 */
export function boardLighting(materials, sharedSun) {
  let sun = null;
  let shadow = null;
  for (const material of materials ?? []) {
    const own = material?.uniforms?.uSun?.value;
    if (!sun && own && own !== sharedSun && [own.x, own.y, own.z].every(Number.isFinite)) sun = [own.x, own.y, own.z];
    const tint = material?.uniforms?.uKitShadow?.value;
    if (!shadow && tint && [tint.x, tint.y, tint.z, tint.w].every(Number.isFinite)) shadow = [tint.x, tint.y, tint.z, tint.w];
  }
  const s = sun ?? [sharedSun.x, sharedSun.y, sharedSun.z];
  const length = Math.hypot(s[0], s[1], s[2]) || 1;
  return { sun: s.map((v) => v / length), shadow: shadow ?? [...DEFAULT_GROUND_SHADOW] };
}
