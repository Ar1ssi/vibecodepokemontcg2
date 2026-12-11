// Design 095 § D6: every type's element beats for the drawers that painted paths on the GPU canvas.
// Each override keeps its drawer's pose (place, size, timing) and builds the beat from lit volumes
// instead: rings and shockwaves are tori (tube), beams are columns of light, glyph frames are
// tubes of light, cracks are recesses (groove rods) with heat or dust in them, dust and smoke are
// billowing puffs, chains are links of metal (rod), the giant hand is capsules, Rapid Flow's blades
// are tapered tubes, the aurora's curtains are sheets of light strands, the storm is a smoke mass
// lit from inside. A type's own element kit may still replace any of them; the canvas drawers stay
// the 2D fallback and the cast pass.
import { LIFT, anchorLift, burstLift, standOn } from '../beat-lift.mjs';
import { anchorOf, beamPoint, centreOf } from '../move-drawers.js';
import { anchorPoint, beamPose, chainPose, glyphPose, gripPose, releaseRings, ringPose, smokePuffs, terrainPose } from '../move-poses.mjs';
import { STORM_GREYS, stormCloudPose } from '../max/storm-cloud.mjs';
import { auroraVeilPose, chiCrescentCentre, chiCrescentPose } from '../max/water-ice-poses.mjs';
import { elementKit } from './_kit.js';
import { alphaOf, dissolveOf, emit, rgb01, stageLen, stageOf } from './_emit.js';
import { ellipsePoints, emitGlow, emitLightAt, emitPath, volumeColours } from './_volumes.js';

const TAU = Math.PI * 2;
const DEG = Math.PI / 180;
const HELIX_SAMPLES = 16;
/** A beam's light at its two ends (strength, radius in card heights before its width adds). */
const BEAM_LIGHT = Object.freeze({ tail: 0.5, tailRadius: 0.8, head: 1.1, headRadius: 1.1 });
/** Earth cracks are dark recesses; anything else's crack glows with its own heat inside. */
const EARTH = new Set(['ground', 'rock', 'ancient', 'fighting', 'mud']);

const itemPalette = (info, i) => (typeof info.materialAt === 'function' ? info.materialAt(i) : info.material).palette;

/** A dust or smoke puff: the smoke element in the material's dust colour, lit by its hot colour. */
function puff(ctx, info, x, y, r, alpha, index, { rise = 0.45, density = 0.5 } = {}) {
  const { palette } = info.material;
  emit(ctx, 'smoke', {
    at: stageOf(ctx, x, y),
    radius: stageLen(ctx, r) * 1.5,
    alpha: alphaOf(ctx, Math.min(1, alpha * 2)),
    seed: (info.seed ?? 0) + index * 1.37,
    tint: rgb01(info.material.smoke ?? palette.deep, 0.9),
    light: rgb01(palette.hot, 1.1),
    density,
    rise,
    glow: 0,
    dissolve: dissolveOf(ctx),
  });
}

/** `ring`: face rings stand round the target as tori of light; a floor ring rolls out on the cloth. */
function ring(ctx, lane, s, info) {
  const { kind } = info.params;
  if (kind === 'fins') return false;
  const face = kind === 'face';
  const c = anchorOf(lane, info.params);
  ctx.fxLift = face ? burstLift(c, { stand: LIFT.faceStand }) : null;
  const squash = face ? 1 : 0.45;
  ringPose(s, lane.h, info.params).forEach((r, index) => {
    const col = volumeColours(itemPalette(info, index));
    emitPath(ctx, ellipsePoints(c.x, c.y, r.r, r.r * squash, { tilt: face ? 0 : r.r * 0.08, count: 36 }), {
      radius: Math.max(1, r.width * 0.6),
      body: col.body,
      hot: col.hot,
      alpha: r.alpha,
      closed: true,
      flow: 1.2,
      glow: 1.3,
      seed: index,
    });
    if (index === 0) emitLightAt(ctx, c.x, c.y, col.hot, 1.2 * r.alpha, { rise: face ? 0.5 : 0.15, radius: Math.max(1, (r.r / lane.h) * 1.6) });
  });
}

/** `shockRings`: release rings rolling off the anchor, tori of the body colour. */
function shockRings(ctx, lane, s, info) {
  const c = anchorOf(lane, { target: info.params.target ?? 'attacker', dx: info.params.dx, dy: info.params.dy });
  const col = volumeColours(info.material.palette);
  for (const r of releaseRings(s, lane.h, info.params)) {
    emitPath(ctx, ellipsePoints(c.x, c.y, r.r, r.r * info.params.squash, { count: 32 }), { radius: Math.max(1, r.width * 0.6), body: col.body, hot: col.hot, alpha: r.alpha, closed: true, glow: 1.2 });
  }
}

/** A heart outline (the canvas heartPath's two lobes over a point), as points. */
function heartPoints(x, y, k, n = 36) {
  const bez = (p0, p1, p2, p3, t) => {
    const u = 1 - t;
    return [0, 1].map((i) => u * u * u * p0[i] + 3 * u * u * t * p1[i] + 3 * u * t * t * p2[i] + t * t * t * p3[i]);
  };
  const half = n / 2;
  const left = Array.from({ length: half }, (_, i) => bez([0, k], [-k * 1.3, k * 0.1], [-k * 0.9, -k], [0, -k * 0.45], i / half));
  const right = Array.from({ length: half }, (_, i) => bez([0, -k * 0.45], [k * 0.9, -k], [k * 1.3, k * 0.1], [0, k], i / half));
  return [...left, ...right].map(([px, py]) => [x + px, y + py]);
}

/** `glyph`: its frames (lattice, hex, heart) as tubes of light; a material sigil is the kit's (_sigils.js). */
function glyph(ctx, lane, s, info) {
  const kind = info.params.kind ?? 'material';
  if (kind === 'material') return false;
  const pose = glyphPose(s, lane.h, info.params);
  if (!(pose.alpha > 0)) return undefined;
  const c = anchorOf(lane, info.params);
  const col = volumeColours(info.material.palette);
  const a = pose.alpha;
  if (kind === 'lattice') {
    const turn = 20 * s * (info.beatMs / 1000) * DEG;
    const at = (gx, gy) => [c.x + gx * Math.cos(turn) - gy * Math.sin(turn), c.y + gx * Math.sin(turn) + gy * Math.cos(turn)];
    const w = pose.r;
    const hh = pose.r * 0.75;
    const look = { radius: lane.h * 0.008, body: col.body, hot: col.hot, alpha: a, glow: 1.5 };
    for (let i = 0; i <= 4; i += 1) emitPath(ctx, [at(-w + (2 * w * i) / 4, -hh), at(-w + (2 * w * i) / 4, hh)], look);
    for (let j = 0; j <= 3; j += 1) emitPath(ctx, [at(-w, -hh + (2 * hh * j) / 3), at(w, -hh + (2 * hh * j) / 3)], look);
    emitLightAt(ctx, c.x, c.y, col.hot, 0.9 * a, { rise: 0.4, radius: 1.2 });
    return undefined;
  }
  if (kind === 'hex') {
    const points = Array.from({ length: 6 }, (_, k) => {
      const t = pose.spin * DEG + (k * TAU) / 6;
      return [c.x + Math.cos(t) * pose.r, c.y + Math.sin(t) * pose.r];
    });
    emitPath(ctx, points, { radius: lane.h * 0.018, body: col.body, hot: col.core, alpha: a, closed: true, glow: 1 });
    emitGlow(ctx, c.x, c.y, pose.r, col.body, a * 0.7, { light: 1.2 });
    return undefined;
  }
  // Heart: a shield of light — its rim a tube, its face a soft glow, lighting the card it covers.
  const pulse = 1 + 0.06 * Math.sin(TAU * 2 * s * (info.beatMs / 1000));
  emitPath(ctx, heartPoints(c.x, c.y, pose.r * pulse), { radius: lane.h * 0.028, body: col.body, hot: col.hot, alpha: a, closed: true, glow: 1.1, flow: 0.6 });
  emitGlow(ctx, c.x, c.y - pose.r * 0.1, pose.r * 1.05, col.body, a * 0.75, { light: 1.4 });
  return undefined;
}

/** `terrain`: cracks are recesses (dark, or glowing with heat), dust is billowing puffs; waves and quakes keep their drawer. */
function terrain(ctx, lane, s, info) {
  const kind = info.params.kind;
  if (kind !== 'crack' && kind !== 'dust') return false;
  const c = centreOf(lane, info.params.target);
  const pose = terrainPose(s, lane.h, info.seed, info.params);
  if (kind === 'dust') {
    pose.dust.forEach((p, index) => puff(ctx, info, c.x + p.dx, c.y + p.dy, p.r, p.alpha, index, { rise: 0.35, density: 0.55 }));
    return undefined;
  }
  const col = volumeColours(info.material.palette);
  const glows = !EARTH.has(info.material.key);
  for (const [index, line] of pose.cracks.entries()) {
    const path = line.map(([x, y]) => [c.x + x, c.y + y]);
    emitPath(ctx, path, { kind: 'rod', groove: true, radius: lane.h * 0.028, radiusEnd: lane.h * 0.008, body: col.deep, hot: col.body, alpha: pose.alpha, grain: 0.7, seed: index });
    if (glows) emitPath(ctx, path, { radius: lane.h * 0.009, radiusEnd: lane.h * 0.002, body: col.hot, hot: col.core, alpha: pose.alpha * 0.85, glow: 1.6, flow: 0.5, seed: index });
    // A chip of the cloth thrown up where each crack opens.
    const tip = path[path.length - 1];
    if (s < 0.5) {
      emit(ctx, 'debris', {
        at: { ...stageOf(ctx, tip[0], tip[1]), z: stageLen(ctx, lane.h) * 0.25 * Math.sin(Math.PI * s * 2) },
        size: stageLen(ctx, lane.h) * 0.035,
        alpha: alphaOf(ctx, pose.alpha),
        seed: index * 3.1,
        colour: col.deep,
        light: col.hot,
        spin: s * 9 + index,
      });
    }
  }
  if (glows) emitLightAt(ctx, c.x, c.y, col.hot, 0.9 * pose.alpha, { rise: 0.15, radius: 1.3 });
  return undefined;
}

/** `smoke`: puffs for a material with a smoke colour (the canvas rule), billowing smoke elements. */
function smoke(ctx, lane, s, info) {
  if (!info.material?.smoke) return undefined;
  const c = centreOf(lane, info.params.target);
  smokePuffs(s, lane.h, info.params).forEach((p, index) => puff(ctx, info, c.x + p.dx, c.y + p.dy, p.r, p.alpha, index));
  return undefined;
}

/**
 * `beam`: a column of light (a tube with a hot core and flowing grain) from the attacker's face to
 * its head, segmented or twisted as its kind says; bodies streaming down it, glows at both ends,
 * and light on the board where it starts and where it lands. A pulse train is bodies only.
 */
function beam(ctx, lane, s, info) {
  const pose = beamPose(s, lane, info.params);
  const { material, params: p } = info;
  if (p.kind === 'pulse-train') return false;
  if (pose.to <= pose.from) return undefined;
  const col = volumeColours(material.palette);
  const tube = { body: col.body, hot: col.hot, flow: 4, glow: 1.3, grain: 0.6, seed: info.seed ?? 0 };
  const at = (f, side = 0) => {
    const point = beamPoint(lane, f, side);
    return [point.x, point.y];
  };
  if (p.kind === 'helix') {
    emitPath(ctx, [at(pose.from), at(pose.to)], { ...tube, radius: pose.width * 0.14 });
    for (const strand of pose.segments) {
      const points = Array.from({ length: HELIX_SAMPLES + 1 }, (_, i) => {
        const u = i / HELIX_SAMPLES;
        const angle = strand.turns * TAU * u + strand.phase;
        const [x, y] = at(strand.f0 + (strand.f1 - strand.f0) * u, strand.side * Math.sin(angle));
        // The strand winds round the core: up over it and down under it.
        return [x, y, Math.cos(angle) * pose.width * 0.5];
      });
      emitPath(ctx, points, { ...tube, radius: pose.width * 0.13 });
    }
  } else {
    const segmented = p.kind === 'segmented';
    for (const seg of pose.segments) {
      emitPath(ctx, [at(seg.f0), at(seg.f1)], { ...tube, radius: pose.width * (segmented ? 0.36 : 0.45), alpha: seg.alpha });
    }
    const reach = pose.to - pose.from;
    for (let i = 0; i < 4; i += 1) {
      const f = pose.from + reach * ((i / 4 + info.time * 1.3) % 1);
      const [mx, my] = at(f, Math.sin(info.time * 7 + i * 2.1) * pose.width * 0.18);
      material.body(ctx, mx, my, pose.width * 0.3, 0.85, 0.9);
    }
  }
  const [tx, ty] = at(pose.from);
  const [hx, hy] = at(pose.to);
  material.glow(ctx, tx, ty, pose.width * 1.1, 0.4);
  material.glow(ctx, hx, hy, pose.width * 1.8, 0.5);
  material.body(ctx, hx, hy, pose.width * 0.55, 0.9, 1);
  // Light in the beam's body colour (a pale hot light fogs the board white), local to its ends.
  const span = Math.min(1, pose.width / lane.h);
  emitLightAt(ctx, tx, ty, col.body, BEAM_LIGHT.tail, { rise: 0.2, radius: BEAM_LIGHT.tailRadius + span * 0.4 });
  emitLightAt(ctx, hx, hy, col.body, BEAM_LIGHT.head, { rise: 0.25, radius: BEAM_LIGHT.headRadius + span * 0.5 });
  return undefined;
}

/** `chain`: links of metal (rod tori) strung from the attacker and wrapping the defender. */
function chain(ctx, lane, s, info) {
  const pose = chainPose(s, lane.h, { ...info.params, length: lane.length });
  if (!(pose.alpha > 0)) return undefined;
  const col = volumeColours(info.material.palette);
  const R = info.params.r * lane.h;
  const toScreen = (x, y) => [lane.bx + lane.ux * x + lane.nx * y, lane.by + lane.uy * x + lane.ny * y];
  pose.links.forEach((link, index) => {
    const [x, y] = toScreen(link.x, link.y);
    const upright = link.rotDeg !== 0;
    // Alternate links stand on edge (a narrow ellipse) and lie flat, as a chain's do.
    emitPath(ctx, ellipsePoints(x, y, R * 1.2, upright ? R * 0.35 : R, { turnDeg: lane.angleDeg + link.rotDeg, count: 18 }), {
      kind: 'rod',
      radius: lane.h * 0.016,
      body: col.body,
      hot: col.core,
      alpha: pose.alpha,
      closed: true,
      grain: 0.2,
      seed: index,
    });
  });
  return undefined;
}

/** `grip`: the giant hand coming down from the sky — a palm and five fingers of capsules, curling shut. */
function grip(ctx, lane, s, info) {
  const pose = gripPose(s);
  if (!(pose.alpha > 0)) return undefined;
  const sky = anchorPoint(lane, 'sky');
  const x = sky.x + (lane.bx - sky.x) * pose.y;
  const y = sky.y + (lane.by - sky.y) * pose.y;
  const size = info.params.size * lane.h * 0.5;
  const col = volumeColours(info.material.palette);
  const look = { kind: 'rod', body: col.body, hot: col.core, alpha: pose.alpha, grain: 0.15 };
  const palmW = size * 0.9;
  const palmH = size * 0.7;
  emitPath(ctx, [[x - palmW * 0.25, y - palmH * 0.5, size * 0.4], [x + palmW * 0.25, y - palmH * 0.5, size * 0.4]], { ...look, radius: palmH * 0.5 });
  const curl = (pose.curl * Math.PI) / 180;
  for (let i = 0; i < 5; i += 1) {
    const thumb = i === 0;
    const fx = thumb ? -palmW * 0.55 : -palmW * 0.36 + (palmW * 0.72 * (i - 1)) / 3;
    const fy = thumb ? -palmH * 0.5 : -palmH * 0.05;
    const len = size * (thumb ? 0.4 : 0.55);
    const turn = (thumb ? -0.6 : 0) + (fx < 0 ? 1 : -1) * curl * 0.5;
    // Fingers hang toward the card and curl in: their tips drop as they close over it.
    const tip = [x + fx - Math.sin(turn) * len, y + fy + Math.cos(turn) * len, size * (0.35 - 0.3 * (curl / 1.22))];
    emitPath(ctx, [[x + fx, y + fy, size * 0.4], tip], { ...look, radius: size * 0.075, radiusEnd: size * 0.065, seed: i });
  }
  return undefined;
}

/** `chiCrescent`: Rapid Flow's blades, tubes of light tapering to their tips, lit on their leading edge. */
function chiCrescent(ctx, lane, s, info) {
  const target = centreOf(lane, info.params.target);
  ctx.fxLift = burstLift(target);
  const offset = chiCrescentCentre(info.params, lane.h);
  const c = { x: target.x + offset.x, y: target.y + offset.y };
  const col = volumeColours(info.material.palette);
  for (const blade of chiCrescentPose(s, lane.h, info.params)) {
    if (!(blade.alpha > 0) || blade.points.length < 2) continue;
    const points = blade.points.map((pt) => [c.x + pt.x, c.y + pt.y]);
    const fattest = blade.points.reduce((best, pt, k) => (pt.half > blade.points[best].half ? k : best), 0);
    const look = { body: col.body, hot: col.hot, alpha: blade.alpha, glow: 1.2, flow: 2, seed: blade.index };
    const max = blade.points[fattest].half;
    emitPath(ctx, points.slice(0, fattest + 1), { ...look, radius: max * 0.1, radiusEnd: max });
    emitPath(ctx, points.slice(fattest), { ...look, radius: max, radiusEnd: max * 0.1 });
  }
  emitLightAt(ctx, target.x, target.y, col.hot, 1.2, { rise: 0.35, radius: 1.5 });
  return undefined;
}

/** `auroraVeil`: curtains of light standing round the card, each a sheet of swaying strands. */
function auroraVeil(ctx, lane, s, info) {
  const p = info.params;
  const c = centreOf(lane, p.target);
  for (const curtain of auroraVeilPose(s, lane.h, info.seed, p)) {
    if (!(curtain.alpha > 0) || !(curtain.height > 1)) continue;
    const col = volumeColours(itemPalette(info, curtain.index));
    const footX = c.x + curtain.x;
    const footY = c.y + curtain.y;
    ctx.fxLift = standOn({ x: footX, y: footY });
    const strands = 4;
    for (let k = 0; k < strands; k += 1) {
      const across = (k / (strands - 1) - 0.5) * curtain.width;
      const points = Array.from({ length: 9 }, (_, j) => {
        const v = j / 8;
        const sway = Math.sin(v * 4 + info.time * 2 + curtain.index * 1.7 + k) * curtain.width * 0.25;
        return [footX + across * (1 - 0.4 * v) + sway, footY - v * curtain.height];
      });
      emitPath(ctx, points, { radius: curtain.width * 0.09, radiusEnd: curtain.width * 0.02, body: col.body, hot: col.hot, alpha: curtain.alpha * 0.7, glow: 2, flow: -1.5, seed: curtain.index * 4 + k });
    }
  }
  emitLightAt(ctx, c.x, c.y, rgb01(info.material.palette.body), 1.1, { rise: 0.6, radius: 1.8 });
  return undefined;
}

/** `stormCloud`: a dark mass of billows hanging over the target, lit faintly under and by its flashes. */
function stormCloud(ctx, lane, s, info) {
  const p = info.params;
  const pose = stormCloudPose(s, lane.h, info.seed, p);
  if (!(pose.alpha > 0)) return undefined;
  const c = anchorOf(lane, p);
  ctx.fxLift = anchorLift(lane, p.target, c, { stand: 0, z: LIFT.travelZ });
  const { palette } = info.material;
  pose.lobes.forEach((lobe, index) => {
    emit(ctx, 'smoke', {
      at: stageOf(ctx, c.x + lobe.x, c.y + lobe.y),
      radius: stageLen(ctx, lobe.r) * 1.25,
      alpha: alphaOf(ctx, pose.alpha * 0.95),
      seed: (info.seed ?? 0) + index * 1.9,
      tint: rgb01(STORM_GREYS.shadow).map((v, i) => v + (rgb01(STORM_GREYS.lit)[i] - v) * lobe.shade * 0.5),
      light: rgb01(palette.body, 0.7),
      density: 0.85,
      rise: 0.08,
      glow: 0.12,
    });
  });
  if (pose.flash) {
    const { x, y, r, alpha } = pose.flash;
    emitGlow(ctx, c.x + x, c.y + y, r, rgb01(palette.hot), alpha * pose.alpha * 0.8);
    emitLightAt(ctx, c.x + x, c.y + y, rgb01(palette.hot), 2.2 * alpha * pose.alpha, { rise: 0.1, radius: 2.2 });
  }
  return undefined;
}

export const volumeBeats = elementKit({ beats: { ring, shockRings, glyph, terrain, smoke, beam, chain, grip, chiCrescent, auroraVeil, stormCloud } });
