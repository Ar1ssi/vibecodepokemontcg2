// Fixture for task-workers.test.mjs: a function the workers can import by name.
export function scaled(task, { by = 1 } = {}) {
  if (task === 'boom') throw new Error('boom');
  return { value: task * by };
}
