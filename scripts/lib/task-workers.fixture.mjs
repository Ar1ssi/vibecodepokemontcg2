// Fixture for task-workers.test.mjs: a function the workers can import by name.
export function scaled(task, { by = 1 } = {}) {
  if (task === 'boom') throw new Error('boom');
  // In a worker this ends the thread, not the process, and with a clean exit code.
  if (task === 'quit') process.exit(0);
  return { value: task * by };
}
