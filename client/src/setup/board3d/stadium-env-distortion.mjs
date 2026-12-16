// Design 094 slice 8: Distortion World, Giratina's world turned inside out (Platinum, and Brilliant
// Diamond / Shining Pearl's floating isles). Every card lies on one great isle of dark slate-violet
// stone, its slabs parted by faint violet seams away from the cards; its cliffs fall into an indigo
// void that turns slowly about the board's middle, banded with violet nebula and a thin crimson wisp
// (Giratina's red, the one accent). Smaller isles drift round it in the margins: the near ones
// upright and low, some far and side ones upside down, their roots pointing at the sky, as the
// world's gravity is. Motes of violet light rise through the void and the air (BOARD_DRIFT). The
// field round the cards stays calm and dark, so the cards' borders read against it.
//
// The isles are Dimension Valley's (stadium-env-dimension.mjs: the island SDF, rockGeometry, the rock
// and void vertex shaders): only their layout, their stone and their light are this board's own.
//
// Bake, once per layout: BAKE_FIELD writes R height px (the slabs' low relief), G signed px from the
// isle's edge (negative on it), B a tone 0..1; the shared light bake adds normals and occlusion.
import {
  FILTERING,
  FOOTPRINTS,
  FULLSCREEN_VERTEX,
  NOISE,
  OUTPUT,
  REVEAL,
  TABLE_UNIFORMS,
  TERRAIN_UNIFORMS,
  VORONOI,
  bakeLightFragment,
} from './stadium-environment-glsl.mjs';
import { environmentFootprints, sceneBounds } from './stadium-environment-layout.mjs';
import {
  ISLAND_GLSL,
  MAX_ISLANDS,
  ROCK_VERTEX,
  SPARKLE_VERTEX,
  TERRAIN_VERTEX,
  VOID_VERTEX,
  islandDistance,
  rockGeometry,
} from './stadium-env-dimension.mjs';
import { STRATA } from './stadium-env-ground.mjs';
import { KIT_LIGHT, KIT_UNIFORMS, kitUniforms } from './stadium-kit.mjs';
import { tableBounds } from './table-uv.mjs';
import { distanceToRect, hash, oppHandRect, union } from './stadium-env-spots.mjs';

export const DISTORTION_KEY = 'distortion-world';
/** The great isle runs this far past the cards' box, its corners this round, its edge wandering this much. */
export const ISLE = Object.freeze({ margin: 70, corner: 110, wander: 30 });
/** How deep the void lies under the great isle, px. */
export const VOID_DEPTH = 380;
/** Least gap between any small isle, seen from above, and a card or the opponent's hand. */
export const ISLE_CARD_GAP_PX = 18;
/** Share of the far and side isles that hang upside down. */
export const INVERTED_SHARE = 0.55;
const MOTE_COUNT = 120;

/**
 * Distortion World's layout: the great isle round every card and its outline, and the small isles
 * round it, each `{ x, y, z, r, depth, phase, bob, seed, zone, tilt, inverted }` (an inverted one
 * is turned over about its cap, `top` its root's tip height). Null without a table or cards.
 * @param {ReturnType<typeof import('./board-layout.mjs').flatLayout>|null} layout
 */
export function distortionSpots(layout) {
  const table = tableBounds(layout);
  if (!layout?.self || !layout?.opp || !(table.w > 0 && table.h > 0)) return null;
  const { slabs, flats } = environmentFootprints(layout);
  const cards = [...slabs, ...flats];
  if (!cards.length) return null;
  const core = union(cards);
  const scene = sceneBounds(layout, DISTORTION_KEY);
  const u = (layout.self.cardBox?.active?.w ?? 100) / 100;
  const hand = oppHandRect(layout, core);
  const island = {
    x: core.x + core.w / 2,
    y: core.y + core.h / 2,
    hw: core.w / 2 + ISLE.margin * u,
    hh: core.h / 2 + ISLE.margin * u,
    corner: ISLE.corner * u,
    wander: ISLE.wander * u,
  };
  const outline = [];
  for (let k = 0; k < 240; k += 1) {
    const angle = (k / 240) * 2 * Math.PI;
    let low = 0;
    let high = Math.hypot(island.hw, island.hh) + island.wander * 2;
    for (let step = 0; step < 30; step += 1) {
      const mid = (low + high) / 2;
      if (islandDistance(island, island.x + Math.cos(angle) * mid, island.y + Math.sin(angle) * mid) < 0) low = mid;
      else high = mid;
    }
    outline.push([island.x + Math.cos(angle) * low, island.y + Math.sin(angle) * low]);
  }
  const obstacles = [...cards, ...(hand ? [hand] : [])];
  const clear = (x, y, r) => obstacles.every((rect) => distanceToRect(x, y, rect) >= r + ISLE_CARD_GAP_PX);

  const islands = [];
  const step = 190 * u;
  for (let gy = scene.y + step / 2; gy < scene.y + scene.h; gy += step) {
    for (let gx = scene.x + step / 2; gx < scene.x + scene.w; gx += step) {
      if (islands.length >= MAX_ISLANDS) break;
      const roll = (salt) => hash(gx, gy, salt + 90);
      const x = gx + (roll(1) - 0.5) * step * 0.6;
      const y = gy + (roll(2) - 0.5) * step * 0.6;
      const tier = roll(3) < 0.45 ? 0 : roll(3) < 0.85 ? 1 : 2;
      const r = [30 + 10 * roll(11), 52 + 14 * roll(11), 80 + 18 * roll(11)][tier] * u;
      if (roll(4) > 0.7 || islandDistance(island, x, y) < r + 60 * u) continue;
      if (x - r < scene.x || x + r > scene.x + scene.w || y - r < scene.y || y + r > scene.y + scene.h) continue;
      if (islands.some((other) => Math.hypot(x - other.x, y - other.y) < r + other.r + 30 * u)) continue;
      const zone = y > core.y + core.h ? 'far' : y < core.y ? 'near' : 'side';
      // Near the player an isle stays upright and low: a raised one would lean over their cards.
      const inverted = zone !== 'near' && roll(12) < INVERTED_SHARE;
      const z = (inverted ? -80 + 40 * roll(5) : zone === 'far' ? 10 + 45 * roll(5) : zone === 'side' ? -50 + 50 * roll(5) : -130 + 50 * roll(5)) * u;
      const depth = r * (inverted ? 1.0 + 0.4 * roll(6) : 1.5 + 0.8 * roll(6));
      const top = inverted ? z + depth : z;
      if (!clear(x, y, r + Math.max(top, 0) * 0.45)) continue;
      // Upright: tipped a little its own way. Inverted: turned over, a little off true.
      const tilt = inverted ? Math.PI - (0.1 + 0.25 * roll(10)) : 0.08 + 0.14 * roll(10);
      islands.push({ x, y, z, r, depth, top, phase: roll(7) * 6.28, bob: (4 + 4 * roll(8)) * u, seed: roll(9), zone, tilt, inverted });
    }
  }
  return { table, scene, core, u, hand, island, outline, islands, tree: null };
}

// Sampled from Distortion World stills (BDSP), darkened so the cards' borders lead: deep, body, hot,
// and the crimson accent. Linear-ish working values for the shaders.
const PALETTE = /* glsl */ `
const vec3 STONE = vec3(0.105, 0.088, 0.15);
const vec3 STONE_DARK = vec3(0.052, 0.042, 0.08);
const vec3 STONE_LIT = vec3(0.2, 0.17, 0.28);
const vec3 VEIN = vec3(0.42, 0.26, 0.85);
const vec3 VOID_DEEP = vec3(0.016, 0.011, 0.034);
const vec3 VOID_BODY = vec3(0.05, 0.03, 0.13);
const vec3 VOID_HOT = vec3(0.2, 0.12, 0.42);
const vec3 CRIMSON = vec3(0.5, 0.05, 0.1);
`;

const SWIRL = /* glsl */ `
// The void turns slowly about the scene's middle, more the nearer it is: the world's distortion.
vec2 swirl(vec2 p, float t) {
  vec2 c = uScene.xy + 0.5 * uScene.zw;
  vec2 d = p - c;
  float angle = t * 0.012 + 520.0 / (length(d) + 420.0);
  float s = sin(angle);
  float k = cos(angle);
  return vec2(k * d.x - s * d.y, s * d.x + k * d.y);
}
`;

/** Bake: the isle's stone in broad slabs a px or two proud of their seams, a lip round its edge. */
export const BAKE_FIELD_FRAGMENT = /* glsl */ `
${TABLE_UNIFORMS}
varying vec2 vUv;
${NOISE}
${VORONOI}
${ISLAND_GLSL}
void main() {
  vec2 p = uMin + vUv * uSize;
  float sd = islandDistance(p);
  vec4 cell = voronoiCell(p / 150.0);
  float slab = smoothstep(0.0, 0.06, cell.x);
  float h = 1.2 * slab + 0.8 * fbm3(p / 70.0) + 2.0 * smoothstep(-24.0, -4.0, sd) * (1.0 - smoothstep(-4.0, 2.0, sd));
  gl_FragColor = vec4(h, sd, fbm3(p / 140.0 + 7.0), 0.0);
}
`;

export const TERRAIN_FRAGMENT = /* glsl */ `
${TERRAIN_UNIFORMS}
${NOISE}
${VORONOI}
${FILTERING}
${FOOTPRINTS}
${REVEAL}
${PALETTE}
${ISLAND_GLSL}
varying vec2 vPos;
varying vec2 vUv;
varying float vGrowth;
void main() {
  vec2 p = vPos;
  filterPixel = pixelSize(p);
  vec4 field = texture2D(uField, vUv);
  if (field.g > 0.0 || revealBurned(p) * exitKeep(p) < 0.5) discard;
  vec4 light = texture2D(uLight, vUv);
  vec2 nxy = light.rg * 2.0 - 1.0;
  float nz = sqrt(max(1.0 - dot(nxy, nxy), 0.02));
  vec3 n = normalize(vec3(nxy / nz * vGrowth, 1.0));
  float lit = clamp(dot(n, normalize(uSun)), 0.0, 1.0);
  // The field: no seam, vein or tone change within reach of a card.
  float calm = fieldCalm(p, 120.0);
  vec4 cell = voronoiCell(p / 150.0);
  float seam = (1.0 - smoothstep(0.0, 0.035, cell.x)) * patternFade(filterPixel, 30.0);
  vec3 col = mix(STONE_DARK, STONE, 0.45 + 0.55 * field.b);
  col *= mix(1.0, 0.86 + 0.28 * cell.y, 1.0 - calm);
  col = mix(col, STONE_LIT, 0.25 * smoothstep(0.55, 0.85, fbm3(p / 260.0 + 3.0)) * (1.0 - calm));
  col *= 0.55 + 0.6 * lit;
  col *= mix(0.6, 1.0, smoothstep(0.3, 0.9, light.b));
  col = mix(col, STONE_DARK * 0.6, seam * 0.7 * (1.0 - calm));
  // Faint violet light in the seams, breathing slowly, slab by slab.
  col += VEIN * seam * (1.0 - calm) * 0.1 * (0.55 + 0.45 * sin(uTime * 0.35 + cell.y * 6.2831853));
  // The edge: the stone darkens toward the lip, and the void's violet catches its rim from below.
  col = mix(col, col * 0.7, smoothstep(-30.0, -8.0, field.g));
  col += VEIN * 0.16 * (1.0 - smoothstep(0.0, 7.0, abs(field.g + 4.0)));
  vec3 shimmer = VEIN * 1.4;
  col += shimmer * revealGlow(p, 0.035) * 0.6;
  col += shimmer * exitGlow(p) * 0.6;
  gl_FragColor = vec4(col, 1.0);
${OUTPUT}
}
`;

/** The isles' stone in the kit's light, in strata, lit from beneath by the void's violet. */
export const ROCK_FRAGMENT = /* glsl */ `
${TERRAIN_UNIFORMS}
${KIT_UNIFORMS}
${NOISE}
${VORONOI}
${FILTERING}
${STRATA}
${REVEAL}
${PALETTE}
${ISLAND_GLSL}
${SWIRL}
varying vec4 vColor;
varying vec3 vNormal;
varying vec3 vWorld;
${KIT_LIGHT}
void main() {
  filterPixel = pixelSize(vWorld.xy);
  if (revealBurned(vWorld.xy) * exitKeep(vWorld.xy) < 0.5) discard;
  vec3 n = normalize(gl_FrontFacing ? vNormal : -vNormal);
  vec2 course = strata(vWorld.z, vWorld.xy, 14.0);
  // rockGeometry's colours darken down the cliff: their brightness is the depth shade here.
  float down = clamp(dot(vColor.rgb, vec3(0.3, 0.55, 0.15)) / 0.4, 0.35, 1.0);
  vec3 cliff = mix(STONE_DARK, STONE * 1.25, down) * mix(0.7, 1.05, course.x) * (0.88 + 0.24 * course.y);
  // A small isle's top: cracked into slabs like the great isle, darkening to its lip (rockGeometry's
  // cap colour falls from 0.62 green at its middle to 0.45 at its loop), so it reads as stone, not a disc.
  float middle = clamp((vColor.g - 0.4464) / 0.1736, 0.0, 1.0);
  vec4 cell = voronoiCell(vWorld.xy / 38.0);
  float seam = 1.0 - smoothstep(0.0, 0.06, cell.x);
  vec3 face = mix(STONE_DARK, STONE, 0.35 + 0.65 * fbm3(vWorld.xy / 30.0)) * (0.82 + 0.3 * cell.y);
  face = mix(face, STONE_DARK * 0.5, seam * 0.75) * mix(0.5, 1.0, smoothstep(0.0, 0.7, middle));
  vec3 albedo = mix(cliff, face, vColor.a);
  vec3 col = kitLight(albedo, n, vWorld, vec4(0.0, 0.0, 1.0, 0.0), 0.0);
  // The void's light from beneath, violet, where the rock hangs over it.
  col += albedo * mix(VOID_HOT, VEIN, 0.4) * 1.3 * max(-n.z + 0.25, 0.0);
  // Faint violet in a top's seams and round its lip, as on the great isle.
  col += VEIN * vColor.a * (0.08 * seam + 0.14 * (1.0 - smoothstep(0.0, 0.25, middle)));
  col += VEIN * 1.4 * revealGlow(vWorld.xy, 0.035) * 0.6;
  gl_FragColor = vec4(col, 1.0);
${OUTPUT}
}
`;

/** The void far below: indigo turning about the middle, violet nebula bands, one crimson wisp. */
export const VOID_FRAGMENT = /* glsl */ `
${TERRAIN_UNIFORMS}
${NOISE}
${REVEAL}
${PALETTE}
${ISLAND_GLSL}
${SWIRL}
varying vec2 vPos;
void main() {
  vec2 p = vPos;
  if (revealBurned(p) * exitKeep(p) < 0.5) discard;
  float t = uTime;
  vec2 q = swirl(p, t);
  float nebula = fbm3(q / 300.0 + vec2(t * 0.01, -t * 0.006));
  float bands = smoothstep(0.34, 0.8, fbm3(vec2(q.x / 560.0, q.y / 210.0) + 4.0));
  vec3 col = mix(VOID_DEEP, VOID_BODY, 0.2 + 0.8 * bands * (0.6 + 0.4 * nebula));
  col += VOID_HOT * 0.16 * smoothstep(0.62, 0.9, bands * nebula * 1.6);
  // Giratina's red: one thin wisp threading the bands, never more than a trace.
  float wisp = 1.0 - smoothstep(0.0, 0.035, abs(gnoise(q / 420.0 + vec2(t * 0.008, 1.7)) - 0.5));
  col += CRIMSON * wisp * 0.1 * smoothstep(0.3, 0.7, nebula);
  // The great isle's soft shadow on the mist below it, and each small isle's.
  col *= mix(0.35, 1.0, smoothstep(0.0, 260.0, islandDistance(p + vec2(30.0, 40.0))));
  for (int i = 0; i < ${MAX_ISLANDS}; i++) {
    vec4 slab = uSlabs[i];
    if (slab.z <= 0.0) continue;
    col *= mix(0.55, 1.0, smoothstep(0.0, slab.z * 1.1, distance(p + vec2(26.0, 34.0), slab.xy) - slab.z * 0.8));
  }
  gl_FragColor = vec4(col, 1.0);
${OUTPUT}
}
`;

/** Motes rising through the void past the isles (Dimension Valley's sparkle vertex), in violet. */
export const MOTE_FRAGMENT = /* glsl */ `
${PALETTE}
varying vec3 vHue;
varying float vGlow;
void main() {
  float d = length(gl_PointCoord - 0.5) * 2.0;
  float core = 1.0 - smoothstep(0.2, 0.5, d);
  float halo = exp(-d * d * 4.0) * 0.45;
  vec3 hue = mix(VEIN * 1.3, vec3(0.75, 0.62, 1.0), 0.35 * vHue.g);
  gl_FragColor = vec4(hue * (core + halo) * vGlow * 0.7, 1.0);
${OUTPUT}
}
`;

/** Cool, dim light from above; the fill a violet of the void, the shadows deep indigo. */
export const DISTORTION_MOOD = Object.freeze({
  key: [0.78, 0.74, 0.92],
  sky: [0.2, 0.16, 0.32],
  bounce: [0.16, 0.09, 0.24],
  sheen: [0.25, 0.5],
  shadow: [0.3, 0.26, 0.46, 0.66],
});

/** Distortion World's board (stadium-environment-mesh.js BOARDS). */
export function distortionWorldBoard({ three, material, seeded, terrainGrid, replaceGeometry, bakeOptions }) {
  const own = {
    uIsland: { value: new three.Vector4() },
    uIslandShape: { value: new three.Vector2() },
    uScene: { value: new three.Vector4(0, 0, 1, 1) },
    uSlabs: { value: Array.from({ length: MAX_ISLANDS }, () => new three.Vector4()) },
    ...kitUniforms(three, DISTORTION_MOOD),
  };
  const make = (vertex, fragment, extra) => material(vertex, fragment, extra, own);
  const materials = {
    terrain: make(TERRAIN_VERTEX, TERRAIN_FRAGMENT),
    rock: make(ROCK_VERTEX, ROCK_FRAGMENT, { side: three.DoubleSide }),
    void: make(VOID_VERTEX, VOID_FRAGMENT),
    motes: make(SPARKLE_VERTEX, MOTE_FRAGMENT, { transparent: true, depthWrite: false, blending: three.AdditiveBlending }),
    bakeField: make(FULLSCREEN_VERTEX, BAKE_FIELD_FRAGMENT, bakeOptions),
    bakeLight: make(FULLSCREEN_VERTEX, bakeLightFragment(), bakeOptions),
  };
  const terrain = new three.Mesh(new three.BufferGeometry(), materials.terrain);
  const rock = new three.Mesh(new three.BufferGeometry(), materials.rock);
  const voidPlane = new three.Mesh(new three.BufferGeometry(), materials.void);
  const motes = new three.Points(seeded(MOTE_COUNT), materials.motes);
  motes.renderOrder = 2;
  return {
    objects: [voidPlane, terrain, rock, motes],
    materials: Object.values(materials),
    bakeField: materials.bakeField,
    bakeLight: materials.bakeLight,
    spots: (layout) => distortionSpots(layout),
    apply(spots, bounds) {
      const island = spots?.island;
      own.uIsland.value.set(island?.x ?? 0, island?.y ?? 0, island?.hw ?? 0, island?.hh ?? 0);
      own.uIslandShape.value.set(island?.corner ?? 0, island?.wander ?? 0);
      own.uScene.value.set(bounds.x, bounds.y, bounds.w, bounds.h);
      own.uSlabs.value.forEach((slot, i) => {
        const slab = spots?.islands[i];
        return slab ? slot.set(slab.x, slab.y, slab.r, 0) : slot.set(0, 0, 0, 0);
      });
      replaceGeometry(terrain, terrainGrid(bounds));
      // The void reaches well past the scene: lying deep, it shows round the scene's edges on screen.
      const depth = VOID_DEPTH * (spots?.u ?? 1);
      replaceGeometry(voidPlane, new three.PlaneGeometry(bounds.w * 2.2, bounds.h * 2.2).translate(bounds.x + bounds.w / 2, bounds.y + bounds.h / 2, -depth));
      rock.visible = Boolean(spots);
      if (spots) replaceGeometry(rock, rockGeometry(three, spots));
    },
  };
}
