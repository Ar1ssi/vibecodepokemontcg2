// Which attack beats are drawn flat. Every beat of every move spec (base, signature, Max) is drawn
// on the GPU recorder with element kits live, as the board draws it, at five points of its life.
// A beat's output is either path triangles (Canvas2D fills and strokes recorded on a plane: a
// decal, however it is shaded) or element emits (the GLSL kinds: bolt, plasma, fireball, water
// drops and beams, flame jets, smoke, haze, lens, debris, and textured sprites). A beat that
// records paths is "flat"; one that only emits is "3d".
// usage: node scripts/fx/audit-flat-beats.mjs [--json] [--methods] [--textures] [--game] [--drawer <name>] [--move <id>]
// Design 095: the test (scripts/fx/__tests__/audit-flat-beats.test.mjs) holds it at zero.
import { pathToFileURL } from 'node:url';
import { ShapeUtils, Vector2 } from 'three';

import { createGpuCanvas } from '../../client/src/setup/board3d/fx/gpu-canvas.mjs';
import { resolveBeatColours, tintCache } from '../../client/src/setup/netcode/mat-fx/moves/beat-colours.js';
import { DRAWERS } from '../../client/src/setup/netcode/mat-fx/moves/move-drawers.js';
import { laneGeometry, localLane } from '../../client/src/setup/netcode/mat-fx/moves/move-geometry.mjs';
import { withDefaults } from '../../client/src/setup/netcode/mat-fx/moves/move-spec.mjs';
import { materialFor } from '../../client/src/setup/netcode/mat-fx/moves/materials/index.js';
import { MAX_SPECS } from '../../client/src/setup/netcode/mat-fx/moves/max/specs/index.mjs';
import { SIGNATURE_SPECS } from '../../client/src/setup/netcode/mat-fx/moves/signature/specs/index.mjs';
import { SPECS } from '../../client/src/setup/netcode/mat-fx/moves/specs/index.mjs';
import { withoutImpactBeats } from '../../client/src/setup/netcode/mat-fx/impact/impact-select.mjs';

const SAMPLES = [0.15, 0.35, 0.55, 0.75, 0.9];
const argv = process.argv.slice(2);
const flag = (name) => {
  const at = argv.indexOf(name);
  return at >= 0 ? argv[at + 1] : null;
};
const onlyDrawer = flag('--drawer');
const onlyMove = flag('--move');

const triangulate = (contour, holes) =>
  ShapeUtils.triangulateShape(
    contour.map((p) => new Vector2(p.x, p.y)),
    holes.map((hole) => hole.map((p) => new Vector2(p.x, p.y)))
  );

const canvas = createGpuCanvas({ triangulate, debug: () => {} });
const emits = [];
canvas.ctx.fxElements = { live: false, emit: (kind, params) => (emits.push({ kind, texture: kind === 'sprite' ? params?.texture ?? '?' : null }), true) };

// The board's own layout: the attacker's Active below, the defender's above, one card height apart.
const attackerRect = { left: 440, top: 520, width: 100, height: 140 };
const defenderRect = { left: 440, top: 220, width: 100, height: 140 };
const lane = localLane(laneGeometry(attackerRect, defenderRect), { left: 0, top: 0 });

/**
 * `--methods`: the material kit wrapped so each kit method's own path vertices (its nested kit
 * calls excluded) are counted, by `<material>.<method>`: which kit methods draw flat.
 */
const byMethod = argv.includes('--methods') ? {} : null;
const methodWrapped = new WeakMap();
function wrapKit(material) {
  if (!byMethod || !material || typeof material !== 'object') return material;
  if (methodWrapped.has(material)) return methodWrapped.get(material);
  const wrapped = { ...material };
  let depth = 0;
  for (const [name, fn] of Object.entries(material)) {
    if (typeof fn !== 'function' || name === 'withPalette' || name === 'drawBeat') continue;
    wrapped[name] = (...args) => {
      const before = canvas.recording().vertexCount;
      depth += 1;
      const nestedBefore = nestedVertices;
      try {
        return fn.apply(material, args);
      } finally {
        depth -= 1;
        const own = canvas.recording().vertexCount - before - (nestedVertices - nestedBefore);
        nestedVertices += own;
        if (own > 0) {
          const key = `${material.key ?? '?'}.${name}`;
          byMethod[key] = (byMethod[key] ?? 0) + own;
        }
      }
    };
  }
  methodWrapped.set(material, wrapped);
  return wrapped;
}
let nestedVertices = 0;

/** One beat at progress `s`: path vertices recorded and kinds emitted. */
function drawOnce(spec, beat, s, material) {
  canvas.reset();
  canvas.begin({ layer: beat.layer ?? 'front', z: 3, unit: lane.h, seed: 7 });
  emits.length = 0;
  const elapsedMs = beat.at + s * (beat.until - beat.at);
  const resolved = { ...beat, ...resolveBeatColours(material, withDefaults(beat.drawer, beat.params), tintCache()) };
  try {
    DRAWERS[beat.drawer]?.draw(canvas.ctx, lane, s, {
      elapsedMs,
      time: 7 * 0.37 + elapsedMs / 1000,
      seed: 7,
      material: wrapKit(resolved.material),
      materialAt: (i) => wrapKit(resolved.materialAt(i)),
      spec,
      params: resolved.params,
      beatMs: beat.until - beat.at,
    });
  } catch (error) {
    return { vertices: 0, kinds: [], error: error.message };
  }
  return { vertices: canvas.recording().vertexCount, kinds: emits.map((e) => e.kind), textures: emits.filter((e) => e.texture).map((e) => e.texture) };
}

function auditSpec(table, spec) {
  const material = materialFor(spec.material);
  return spec.beats
    .filter((beat) => !onlyDrawer || beat.drawer === onlyDrawer)
    .map((beat) => {
      let vertices = 0;
      const kinds = {};
      const textures = {};
      let error = null;
      for (const s of SAMPLES) {
        const out = drawOnce(spec, beat, s, material);
        vertices += out.vertices;
        for (const kind of out.kinds) kinds[kind] = (kinds[kind] ?? 0) + 1;
        for (const texture of out.textures ?? []) textures[texture] = (textures[texture] ?? 0) + 1;
        error ??= out.error ?? null;
      }
      const emitted = Object.values(kinds).reduce((sum, n) => sum + n, 0);
      const verdict = vertices > 0 && emitted === 0 ? 'flat' : vertices > 0 ? 'mixed' : emitted > 0 ? '3d' : 'empty';
      return { table, move: spec.id, material: spec.material, drawer: beat.drawer, kind: beat.params?.kind ?? null, verdict, vertices, kinds, textures, error };
    });
}

const tables = [
  ['base', SPECS],
  ['signature', SIGNATURE_SPECS],
  ['max', MAX_SPECS],
];

/** Every beat of every shipped move spec (base, signature, Max), audited. */
export function auditBeats() {
  return tables.flatMap(([table, specs]) =>
    Object.values(specs)
      .filter((spec) => !onlyMove || spec.id === onlyMove)
      // `--game`: as a damaging hit plays them, the contact dressing left to the TCG Live prefab.
      .flatMap((spec) => auditSpec(table, argv.includes('--game') ? withoutImpactBeats(spec) : spec))
  );
}

const cli = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(process.argv[1]).href;
const rows = cli ? auditBeats() : [];

if (!cli) {
  // Imported (the test): nothing printed.
} else if (argv.includes('--json')) {
  console.log(JSON.stringify(rows, null, 1));
} else {
  const count = (pred) => rows.filter(pred).length;
  const moves = new Set(rows.map((row) => `${row.table}:${row.move}`));
  const flatMoves = new Set(rows.filter((row) => row.verdict !== '3d' && row.verdict !== 'empty').map((row) => `${row.table}:${row.move}`));
  console.log(`beats ${rows.length} · flat ${count((r) => r.verdict === 'flat')} · mixed ${count((r) => r.verdict === 'mixed')} · 3d ${count((r) => r.verdict === '3d')} · empty ${count((r) => r.verdict === 'empty')}`);
  console.log(`moves ${moves.size} · with any flat beat ${flatMoves.size}`);
  const byDrawer = {};
  for (const row of rows) {
    const key = row.drawer + (row.kind ? `:${row.kind}` : '');
    byDrawer[key] ??= { flat: 0, mixed: 0, '3d': 0, empty: 0, materials: new Set() };
    byDrawer[key][row.verdict] += 1;
    if (row.verdict === 'flat' || row.verdict === 'mixed') byDrawer[key].materials.add(row.material);
  }
  console.log('\ndrawer(:kind)            flat mixed   3d empty  materials drawn flat');
  for (const [key, v] of Object.entries(byDrawer).sort((a, b) => b[1].flat + b[1].mixed - (a[1].flat + a[1].mixed))) {
    console.log(`${key.padEnd(24)} ${String(v.flat).padStart(4)} ${String(v.mixed).padStart(5)} ${String(v['3d']).padStart(4)} ${String(v.empty).padStart(5)}  ${[...v.materials].sort().join(' ')}`);
  }
  if (argv.includes('--textures')) {
    // Sprites are flat billboards: which textures the beats stamp, how often, in how many moves.
    const byTexture = {};
    for (const row of rows) {
      for (const [texture, n] of Object.entries(row.textures ?? {})) {
        byTexture[texture] ??= { n: 0, moves: new Set(), drawers: new Set() };
        byTexture[texture].n += n;
        byTexture[texture].moves.add(row.move);
        byTexture[texture].drawers.add(row.drawer);
      }
    }
    console.log('\nsprite texture                          emits  moves  drawers');
    for (const [texture, v] of Object.entries(byTexture).sort((a, b) => b[1].moves.size - a[1].moves.size)) {
      console.log(`${texture.padEnd(40)} ${String(v.n).padStart(5)} ${String(v.moves.size).padStart(6)}  ${[...v.drawers].sort().join(' ')}`);
    }
  }
  if (byMethod) {
    console.log('\nflat vertices by kit method (material.method):');
    for (const [key, n] of Object.entries(byMethod).sort((a, b) => b[1] - a[1])) console.log(`${key.padEnd(28)} ${n}`);
  }
  const errors = rows.filter((row) => row.error);
  if (errors.length) console.log(`\nerrors ${errors.length}:`, errors.slice(0, 5).map((row) => `${row.move}/${row.drawer}: ${row.error}`));
}
