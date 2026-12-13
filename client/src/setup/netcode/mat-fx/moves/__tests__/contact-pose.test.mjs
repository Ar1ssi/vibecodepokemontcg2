// I324: our own hit contact's pure geometry — where thrown matter is, how big a contact is, and
// which material a hit lands in.
import test from 'node:test';
import assert from 'node:assert/strict';

import { CONTACT_MS, CONTACT_SIZE, contactMaterialKey, contactSize, flashAt, flight, lightAt } from '../contact-pose.mjs';

test('a piece flies out under drag, arcs up and comes down, the same for the same seed', () => {
  // Each piece lives 75–100 % of the contact, so a full-life one is sampled to 0.7.
  const options = { seed: 11, direction: 0, spread: 0, reach: 0.6, drag: 4, lift: 0.4, gravity: 0.8, jitter: 0 };
  const path = [0, 0.1, 0.25, 0.45, 0.6, 0.7].map((s) => flight(s, 3, options));
  assert.ok(path.every(Boolean));
  for (let i = 1; i < path.length; i += 1) assert.ok(path[i].x >= path[i - 1].x, 'it never comes back toward the hit');
  assert.ok(path[1].x - path[0].x > path[5].x - path[4].x, 'drag slows it');
  assert.ok(path[1].speed > path[5].speed);
  assert.ok(Math.abs(path[5].x - 0.6) < 0.05, 'it ends near its reach');
  assert.ok(path.every((p) => Math.abs(p.y) < 1e-9 && p.headingDeg === 0), 'a zero spread keeps it on its heading');
  const peak = Math.max(...path.map((p) => p.z));
  assert.ok(peak > path[0].z && peak > path[5].z, 'it rises, then falls');
  assert.ok(path.every((p) => p.z >= 0), 'never under the face');
  assert.deepEqual(flight(0.4, 3, options), flight(0.4, 3, options));
});

test('a piece waits for its delay and is gone after its life', () => {
  const late = [...Array(20).keys()].find((index) => flight(0.01, index, { seed: 4, delay: 0.5 }) === null);
  assert.notEqual(late, undefined, 'some piece starts late');
  assert.ok(flight(0.9, late, { seed: 4, delay: 0.5 }) !== null);
  assert.equal(flight(0.99, 0, { seed: 4, life: 0.3 }), null);
  assert.equal(flight(-0.1, 0, { seed: 4 }), null);
});

test('a spread throws pieces round the direction, inside the cone', () => {
  for (let index = 0; index < 30; index += 1) {
    const piece = flight(0.3, index, { seed: 9, direction: 90, spread: 120 });
    assert.ok(piece.headingDeg >= 30 && piece.headingDeg <= 150, `${piece.headingDeg}`);
  }
});

test('the flash is gone by a quarter of the way; the light spikes then falls off', () => {
  assert.equal(flashAt(0), 1);
  assert.equal(flashAt(0.3), 0);
  assert.equal(flashAt(1.2), 0);
  assert.ok(lightAt(0) > 0.95 && lightAt(0.3) < 0.2 && lightAt(1) === 0);
  for (let s = 0.05; s <= 1; s += 0.05) assert.ok(lightAt(s) <= lightAt(s - 0.05));
});

test('a contact scales with the damage band, the Bench and weakness', () => {
  assert.equal(contactSize('Medium', { unit: 100 }), 100);
  assert.equal(contactSize('Large', { unit: 100 }), 100 * CONTACT_SIZE.Large);
  assert.equal(contactSize('Small', { unit: 100, bench: true }), 100 * CONTACT_SIZE.Small * CONTACT_SIZE.bench);
  assert.ok(contactSize('Medium', { unit: 100, weakness: true }) > 100);
  assert.equal(contactSize('nope', { unit: 100 }), 100, 'an unknown band is Medium');
  assert.equal(contactSize('Large', { unit: undefined }), 0);
  assert.ok(CONTACT_MS.Small < CONTACT_MS.Medium && CONTACT_MS.Medium < CONTACT_MS.Large);
});

test('a hit lands in the scene\'s material, else the attacker\'s printed type, else a blow', () => {
  assert.equal(contactMaterialKey({ contactMaterial: 'ice', attackerCard: { types: ['Fire'] } }), 'ice');
  assert.equal(contactMaterialKey({ attackerCard: { types: ['Lightning'] } }), 'electric');
  assert.equal(contactMaterialKey({ attackerCard: { types: ['Metal'] } }), 'steel');
  assert.equal(contactMaterialKey({ attackerCard: { types: [] } }), 'normal');
  assert.equal(contactMaterialKey({ contactMaterial: '' }), 'normal');
  assert.equal(contactMaterialKey(null), 'normal');
});
