import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { matSpecFor, withBenchOverlays } from '../mat-spec.mjs';
import { readFileSync } from 'node:fs';
import { bench8Svg } from '../../../../../scripts/generate-bench8-overlay.mjs';
import { getMatById } from '../../deck-builder/core/mats.mjs';

const OVERLAY = '/src/assets/playmats/playmat_zones_overlay.svg';

describe('matSpecFor', () => {
  it('no mat: both halves show the zone overlay in the edge-to-edge box, no art', () => {
    const spec = matSpecFor({ self: null, opp: null });
    assert.equal(spec.mode, 'one-player');
    assert.equal(spec.src, null);
    assert.equal(spec.farSrc, null);
    assert.equal(spec.overlaySrc, OVERLAY);
    assert.equal(spec.farOverlaySrc, OVERLAY);
    assert.equal(spec.fit, 'cover');
    assert.equal(spec.boxAspect, 1.9394);
    assert.equal(spec.profile.id, 'edge-to-edge');
    assert.equal(spec.scale, 1);
  });

  it('one-player printed mat (catalog 2404-playmat): contain, box sized to the loaded art', () => {
    const mat = getMatById('2404-playmat');
    const spec = matSpecFor({ self: mat, opp: null }, { artAspect: { self: 1.7, opp: null }, scale: 1.2 });
    assert.equal(spec.mode, 'one-player');
    assert.equal(spec.src, `/${mat.board}`);
    assert.equal(spec.overlaySrc, null);
    assert.equal(spec.fit, 'contain');
    assert.equal(spec.boxAspect, 1.7);
    assert.equal(spec.imageAspect, 1.7);
    assert.equal(spec.farOverlaySrc, OVERLAY);
    assert.equal(spec.far.fit, 'cover');
    assert.equal(spec.scale, 1.2);
  });

  it('a full-size mat on the far side covers the whole table, turned to face that player', () => {
    const mat = getMatById('2143-official-playmat-green-1');
    const spec = matSpecFor({ self: null, opp: mat }, { artAspect: { self: null, opp: 1.9 } });
    assert.equal(spec.mode, 'two-player');
    assert.equal(spec.flip, true);
    assert.equal(spec.src, `/${mat.board}`);
    assert.equal(spec.farSrc, null);
    assert.equal(spec.imageAspect, 1.9);
    assert.equal(spec.profile.matMode, 'two-player');
  });
});

// Eternal Zone / Sky Field: a side that may bench more than five shows the 4×2 Bench overlay.
describe('withBenchOverlays', () => {
  const noMats = matSpecFor({ self: null, opp: null });
  it('swaps the zones overlay of each half whose side may bench more than five', () => {
    const both = withBenchOverlays(noMats, { self: 8, opp: 8 });
    assert.match(both.overlaySrc, /playmat_zones_overlay_bench8\.svg$/);
    assert.match(both.farOverlaySrc, /playmat_zones_overlay_bench8\.svg$/);
    const near = withBenchOverlays(noMats, { self: 8, opp: 5 });
    assert.match(near.overlaySrc, /bench8/);
    assert.equal(near.farOverlaySrc, noMats.farOverlaySrc);
  });
  it('leaves five-slot sides, missing capacities and printed art alone', () => {
    assert.equal(withBenchOverlays(noMats, { self: 5, opp: null }), noMats);
    assert.equal(withBenchOverlays(noMats), noMats);
    assert.equal(withBenchOverlays(null, { self: 8 }), null);
    const art = { ...noMats, overlaySrc: null, farOverlaySrc: null };
    assert.equal(withBenchOverlays(art, { self: 8, opp: 8 }), art);
  });
  it('the committed 4×2 overlay is what the generator writes', () => {
    const root = new URL('../../../../../', import.meta.url);
    const source = readFileSync(new URL('client/src/assets/playmats/playmat_zones_overlay.svg', root), 'utf8');
    const committed = readFileSync(new URL('client/src/assets/playmats/playmat_zones_overlay_bench8.svg', root), 'utf8');
    assert.equal(committed, bench8Svg(source));
    assert.equal((committed.match(/id="bench-slot-/g) || []).length, 8);
  });
});
