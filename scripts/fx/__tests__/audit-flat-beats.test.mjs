// Design 095 § A4: with WebGL every attack beat is drawn as 3D effects (element kinds), never as
// flat paths on the GPU canvas. The canvas kits stay the 2D fallback and the cast pass (D231).
import test from 'node:test';
import assert from 'node:assert/strict';

import { auditBeats } from '../audit-flat-beats.mjs';

test('design 095: no move beat is drawn flat or mixed while element kits are live', () => {
  const rows = auditBeats();
  assert.ok(rows.length > 1500, `every shipped spec audited (${rows.length} beats)`);
  const errors = rows.filter((row) => row.error);
  assert.deepEqual(errors.map((row) => `${row.table}:${row.move}/${row.drawer}: ${row.error}`), []);
  const flat = rows.filter((row) => row.verdict === 'flat' || row.verdict === 'mixed');
  assert.deepEqual(
    flat.map((row) => `${row.table}:${row.move}/${row.drawer}${row.kind ? `:${row.kind}` : ''} (${row.material}) ${row.verdict}`),
    []
  );
});
