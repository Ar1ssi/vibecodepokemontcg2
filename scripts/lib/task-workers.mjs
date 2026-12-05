// Runs one exported function over a list of independent tasks on worker threads and returns the
// results in task order. The behaviour audits play every card in a corpus through the engine one
// at a time; nothing is shared between two cards, so the corpus splits across the machine's cores.
// This file is also the worker's entry point.
import os from 'node:os';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';

/** Workers for `taskCount` tasks: `AUDIT_WORKERS` if set, else one per core, never more than tasks. */
export function workerCountFor(taskCount, requested = Number(process.env.AUDIT_WORKERS) || os.availableParallelism()) {
  return Math.max(1, Math.min(Math.floor(requested) || 1, taskCount));
}

/**
 * `tasks.map((task) => fn(task, options))`, where `fn` is the export `exportName` of the module at
 * `moduleUrl`, spread over worker threads. Tasks, options and results cross threads as structured
 * clones: plain data only. With one worker the function runs in this thread.
 * @param {object} args
 * @param {string} args.moduleUrl file URL of the module that exports the function
 * @param {string} args.exportName
 * @param {unknown[]} args.tasks
 * @param {object} [args.options] passed to every call
 * @param {number} [args.workers] defaults to `workerCountFor(tasks.length)`
 * @param {(done: number, total: number) => void} [args.onProgress] called as each task finishes
 * @returns {Promise<unknown[]>} one result per task, in task order
 */
export async function mapOnWorkers({ moduleUrl, exportName, tasks, options = {}, workers, onProgress }) {
  const count = workerCountFor(tasks.length, workers);
  if (count <= 1) {
    const fn = await loadExport(moduleUrl, exportName);
    return tasks.map((task, index) => {
      const result = fn(task, options);
      onProgress?.(index + 1, tasks.length);
      return result;
    });
  }
  return new Promise((resolve, reject) => {
    const results = new Array(tasks.length);
    const pool = [];
    let next = 0;
    let done = 0;
    let settled = false;
    const finish = (error) => {
      if (settled) return;
      settled = true;
      for (const worker of pool) worker.terminate();
      if (error) reject(error);
      else resolve(results);
    };
    const feed = (worker) => {
      if (next >= tasks.length) return;
      const index = next++;
      worker.postMessage({ index, task: tasks[index] });
    };
    for (let i = 0; i < count; i++) {
      const worker = new Worker(new URL(import.meta.url), { workerData: { moduleUrl, exportName, options } });
      pool.push(worker);
      worker.on('message', ({ index, result, error }) => {
        if (error) return finish(new Error(`task ${index}: ${error}`));
        results[index] = result;
        done += 1;
        onProgress?.(done, tasks.length);
        if (done === tasks.length) return finish(null);
        return feed(worker);
      });
      worker.on('error', finish);
      // A worker only stops once `finish` ends it: any earlier exit, clean or not, lost its task.
      worker.on('exit', (code) => finish(new Error(`worker stopped with exit code ${code}`)));
      feed(worker);
    }
  });
}

async function loadExport(moduleUrl, exportName) {
  const fn = (await import(moduleUrl))[exportName];
  if (typeof fn !== 'function') throw new Error(`${moduleUrl} has no function export ${exportName}`);
  return fn;
}

async function serveTasks() {
  const { moduleUrl, exportName, options } = workerData;
  const fn = await loadExport(moduleUrl, exportName);
  parentPort.on('message', ({ index, task }) => {
    try {
      parentPort.postMessage({ index, result: fn(task, options) });
    } catch (e) {
      parentPort.postMessage({ index, error: e?.stack || String(e) });
    }
  });
}

if (!isMainThread && workerData?.moduleUrl) await serveTasks();
