import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as three from 'three';
import { flatLayout } from '../board-layout.mjs';
import { getMatLayout } from '../../sizing/mat-layouts.mjs';
import { NO_MAT_LAYOUT_ID } from '../../sizing/mat-spec.mjs';
import { environmentFootprints, environmentKeyFor } from '../stadium-environment-layout.mjs';
import { MAX_ISLANDS, islandDistance, rockGeometry } from '../stadium-env-dimension.mjs';
import {
  BAKE_FIELD_FRAGMENT,
  DISTORTION_KEY,
  MOTE_FRAGMENT,
  ROCK_FRAGMENT,
  TERRAIN_FRAGMENT,
  VOID_FRAGMENT,
  distortionSpots,
} from '../stadium-env-distortion.mjs';
import { SCREEN_VIEWS, pointOnCard, screenView } from './stadium-screen.mjs';

const PROFILES = [NO_MAT_LAYOUT_ID, 'sim', 'one-player', 'two-player', 'edge-to-edge-two-player'];
const HALVES = [
  { w: 1449.6, h: 540 },
  { w: 1920, h: 540 },
];
const layouts = PROFILES.flatMap((profile) => HALVES.map((half) => flatLayout(getMatLayout(profile), half)));
const cardsOf = (layout) => {
  const { slabs, flats } = environmentFootprints(layout);
  return [...slabs, ...flats];
};

test('environmentKeyFor: Distortion World by its name (design 094)', () => {
  assert.equal(environmentKeyFor({ id: 'e2e-Far-distortion', set: 'e2e', name: 'Distortion World' }), DISTORTION_KEY);
});

test('distortionSpots: every card lies well inside the great isle; small isles stay off it', () => {
  for (const layout of layouts) {
    const { island, outline, islands, u } = distortionSpots(layout);
    for (const r of cardsOf(layout)) {
      for (const [x, y] of [[r.x, r.y], [r.x + r.w, r.y], [r.x, r.y + r.h], [r.x + r.w, r.y + r.h]]) {
        assert.ok(islandDistance(island, x, y) < -20 * u, `card corner (${x | 0}, ${y | 0}) near the edge`);
      }
    }
    for (const [x, y] of outline) assert.ok(Math.abs(islandDistance(island, x, y)) < 0.5);
    assert.ok(islands.length >= 3 && islands.length <= MAX_ISLANDS, `${islands.length} isles`);
    for (const each of islands) assert.ok(islandDistance(island, each.x, each.y) >= each.r + 60 * u - 1e-6);
  }
});

test('some isles hang upside down, never on the near side', () => {
  const all = layouts.flatMap((layout) => distortionSpots(layout).islands);
  assert.ok(all.some((each) => each.inverted), 'an inverted isle');
  assert.ok(all.some((each) => !each.inverted), 'an upright isle');
  for (const each of all.filter((isle) => isle.inverted)) {
    assert.notEqual(each.zone, 'near');
    assert.ok(each.tilt > Math.PI / 2, 'turned over');
    assert.ok(each.top > each.z, 'its root points up');
  }
});

test('no isle, upright or inverted, covers a card on screen, in either camera preset', () => {
  for (const view of SCREEN_VIEWS) {
    const { layout, projectors } = screenView(view);
    const { islands } = distortionSpots(layout);
    const points = islands.flatMap((each) => {
      const rim = Array.from({ length: 12 }, (_, k) => {
        const angle = (k / 12) * 2 * Math.PI;
        return [each.x + Math.cos(angle) * each.r * 1.1, each.y + Math.sin(angle) * each.r * 1.1, each.z + each.bob + each.r * 0.25];
      });
      if (!each.inverted) return rim;
      // An inverted isle's root: up to its tip, leaning off true by up to its tilt's remainder.
      const lean = Math.sin(Math.PI - each.tilt) * each.depth;
      const tips = Array.from({ length: 8 }, (_, k) => {
        const angle = (k / 8) * 2 * Math.PI;
        return [each.x + Math.cos(angle) * lean, each.y + Math.sin(angle) * lean, each.top + each.bob];
      });
      return [...rim, ...tips];
    });
    for (const { preset, project } of projectors) {
      const hit = pointOnCard(points, layout, project);
      assert.equal(hit, null, `${view.profile} ${view.viewport.w}x${view.viewport.h} ${preset}: ${hit}`);
    }
  }
});

test('distortionSpots is null without a layout; its isles build through the valley rock geometry', () => {
  assert.equal(distortionSpots(null), null);
  const spots = distortionSpots(layouts[0]);
  const rock = rockGeometry(three, spots);
  assert.ok(rock.getAttribute('position').count > spots.outline.length * 7);
});

test('Distortion World shaders declare no GLSL ES 3.00 reserved word and every one has a main', () => {
  const reserved = /\b(?:float|vec[234]|int|bool)\s+(?:flat|half|smooth|noperspective|sample|patch|input|output|filter|active|common|fixed|long|short|out|in|inout|round)\b/;
  for (const shader of [BAKE_FIELD_FRAGMENT, TERRAIN_FRAGMENT, ROCK_FRAGMENT, VOID_FRAGMENT, MOTE_FRAGMENT]) {
    assert.doesNotMatch(shader, reserved);
    assert.match(shader, /void main\(\)/);
  }
});
