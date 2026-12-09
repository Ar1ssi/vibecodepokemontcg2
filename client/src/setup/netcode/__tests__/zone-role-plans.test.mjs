// Design 094 slice 8: a role-swap Stadium's `zoneRolesChanged` events plan one `zone-roles` scene per
// batch, and a dropped scene releases the cue it held.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { advisoryAnimationPlan, settleDroppedPlan, zoneRoleFlips } from '../advisory-animations.mjs';
import { HOLD_MS } from '../mat-fx/fx-holds.mjs';
import { SWAP_ON_MS } from '../../board3d/zone-role-cue.mjs';
import { cuesFor } from '../mat-fx/sfx-cues.mjs';

const on1 = { type: 'zoneRolesChanged', playerId: 'p1', swapped: true, source: 7 };
const on2 = { type: 'zoneRolesChanged', playerId: 'p2', swapped: true, source: 7 };

test('zoneRoleFlips: the first flip of a batch carries every flip, the later ones nothing', () => {
  const flips = zoneRoleFlips([{ type: 'trainerPlayed' }, on1, on2]);
  assert.deepEqual(flips.get(on1), [
    { playerId: 'p1', swapped: true },
    { playerId: 'p2', swapped: true },
  ]);
  assert.deepEqual(flips.get(on2), []);
  assert.equal(zoneRoleFlips(null).size, 0);
  assert.equal(zoneRoleFlips([{ type: 'turnStarted' }]).size, 0);
});

test('advisoryAnimationPlan: one zone-roles scene for both sides, seen from either seat', () => {
  const flips = zoneRoleFlips([on1, on2]);
  const plan = advisoryAnimationPlan(on1, 'p2', undefined, { roleFlips: flips.get(on1) });
  assert.deepEqual(plan, {
    kind: 'fx',
    effect: 'zone-roles',
    user: 'opp',
    swapped: true,
    sides: [
      { user: 'opp', swapped: true },
      { user: 'self', swapped: true },
    ],
  });
  assert.equal(advisoryAnimationPlan(on2, 'p2', undefined, { roleFlips: flips.get(on2) }), null);
});

test('advisoryAnimationPlan: a lone flip (no batch pre-pass) and a release', () => {
  const off = { type: 'zoneRolesChanged', playerId: 'p1', swapped: false, source: null };
  const plan = advisoryAnimationPlan(off, 'p1');
  assert.equal(plan.effect, 'zone-roles');
  assert.equal(plan.swapped, false);
  assert.deepEqual(plan.sides, [{ user: 'self', swapped: false }]);
  assert.equal(advisoryAnimationPlan({ ...off, playerId: null }, 'p1'), null);
});

test('the scene holds the queue for its length and sounds before it plays', () => {
  assert.equal(HOLD_MS['zone-roles'], SWAP_ON_MS);
  assert.deepEqual(cuesFor('zone-roles', { swapped: true }).map((cue) => cue.key), ['discard-whoosh']);
  assert.deepEqual(cuesFor('zone-roles', { swapped: false }).map((cue) => cue.key), ['card-swoosh']);
});

test('settleDroppedPlan: a dropped flip releases its cue and cancels its backstop', () => {
  let released = 0;
  const cleared = [];
  const backstop = { cancel() {} };
  settleDroppedPlan(
    { kind: 'fx', effect: 'zone-roles', release: () => (released += 1), backstop },
    { show: () => assert.fail('no cards'), clearTimer: (timer) => cleared.push(timer), forgetKnockout: () => assert.fail('no knockout') }
  );
  assert.equal(released, 1);
  assert.deepEqual(cleared, [backstop]);
});
