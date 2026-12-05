// mapOnWorkers: results come back in task order whatever thread ran them, and a throwing task
// rejects the whole map.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mapOnWorkers, workerCountFor } from './task-workers.mjs';

const moduleUrl = new URL('./task-workers.fixture.mjs', import.meta.url).href;
const tasks = Array.from({ length: 25 }, (_, i) => i);
const expected = tasks.map((i) => ({ value: i * 3 }));

test('workerCountFor: never more workers than tasks, never fewer than one', () => {
  assert.equal(workerCountFor(3, 8), 3);
  assert.equal(workerCountFor(0, 8), 1);
  assert.equal(workerCountFor(100, 4), 4);
});

test('mapOnWorkers keeps task order across several workers', async () => {
  const seen = [];
  const results = await mapOnWorkers({
    moduleUrl,
    exportName: 'scaled',
    tasks,
    options: { by: 3 },
    workers: 3,
    onProgress: (done) => seen.push(done),
  });
  assert.deepEqual(results, expected);
  assert.equal(seen.length, tasks.length);
});

test('mapOnWorkers with one worker runs in this thread, same results', async () => {
  assert.deepEqual(await mapOnWorkers({ moduleUrl, exportName: 'scaled', tasks, options: { by: 3 }, workers: 1 }), expected);
});

test('mapOnWorkers rejects when a task throws or the export is missing', async () => {
  await assert.rejects(mapOnWorkers({ moduleUrl, exportName: 'scaled', tasks: [1, 'boom', 2], workers: 2 }), /boom/);
  await assert.rejects(mapOnWorkers({ moduleUrl, exportName: 'missing', tasks: [1, 2], workers: 2 }), /no function export/);
});

test('mapOnWorkers rejects when a worker stops before its task is done, even with a clean exit', async () => {
  await assert.rejects(mapOnWorkers({ moduleUrl, exportName: 'scaled', tasks: [1, 'quit', 2], workers: 2 }), /worker stopped/);
});
