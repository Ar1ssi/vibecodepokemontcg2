// Shader warm-up: the board compiles the programs of materials it only makes on demand (a card's
// burn and glow, the attack FX layer and its bloom, the foil shaders, the deck boxes) while it is
// idle, so their first frame does not stall on a compile. three keys a program by the state of the
// pass that draws it (the render target bound: colour space and tone mapping; the lights the
// camera's layers see), so each warm-up compiles in its pass's state. A warm material is kept until
// the board goes: three frees a program with the last material that uses it. No three import.

/** @param {{ getContext?: () => { isContextLost?: () => boolean } }} renderer */
const contextLost = (renderer) => {
  try {
    return Boolean(renderer.getContext?.()?.isContextLost?.());
  } catch {
    return true;
  }
};

/**
 * Compiles every material under `root` (hidden objects included) as a pass drawing it would: with
 * `target` bound (null: the canvas) and the camera seeing layer `layer` only (null: as it is set),
 * lit by `lightsFrom`'s lights. Puts the target and the camera's layers back.
 * @param {import('three').WebGLRenderer} renderer
 * @param {import('three').Object3D} root
 * @param {import('three').Camera} camera
 * @param {{ lightsFrom?: import('three').Object3D|null, target?: import('three').WebGLRenderTarget|null,
 *   layer?: number|null }} [pass]
 * @returns {number} how many materials were compiled (0 when the context is lost or three threw)
 */
export function compileForPass(renderer, root, camera, { lightsFrom = null, target = null, layer = null } = {}) {
  if (!renderer || !root || !camera?.layers || contextLost(renderer)) return 0;
  const previousTarget = renderer.getRenderTarget();
  const previousMask = camera.layers.mask;
  try {
    if (layer !== null) camera.layers.set(layer);
    renderer.setRenderTarget(target);
    return renderer.compile(root, camera, lightsFrom ?? root)?.size ?? 0;
  } catch (error) {
    console.warn('board3d: shader warm-up failed', error?.message || error);
    return 0;
  } finally {
    camera.layers.mask = previousMask;
    renderer.setRenderTarget(previousTarget);
  }
}

const defaultIdle = (fn) =>
  typeof globalThis.requestIdleCallback === 'function'
    ? { idle: globalThis.requestIdleCallback(fn, { timeout: 2000 }) }
    : { timer: globalThis.setTimeout(fn, 50) };

const defaultCancel = (handle) => {
  if (handle?.idle !== undefined) globalThis.cancelIdleCallback?.(handle.idle);
  if (handle?.timer !== undefined) globalThis.clearTimeout(handle.timer);
};

/**
 * Runs warm-up jobs one per idle slice, in the order added, so a long list never takes one frame.
 * A job added again while it still waits runs once. A job that throws is reported and skipped.
 * @param {{ requestIdle?: (fn: () => void) => unknown, cancelIdle?: (handle: unknown) => void }} [timing]
 * @returns {{ add: (job: () => void) => void, pending: () => number, dispose: () => void }}
 */
export function createWarmupQueue({ requestIdle = defaultIdle, cancelIdle = defaultCancel } = {}) {
  const jobs = [];
  let handle = null;
  let disposed = false;

  const runNext = () => {
    handle = null;
    if (disposed) return;
    const job = jobs.shift();
    try {
      job?.();
    } catch (error) {
      console.warn('board3d: shader warm-up failed', error?.message || error);
    }
    schedule();
  };

  const schedule = () => {
    if (disposed || handle !== null || jobs.length === 0) return;
    handle = requestIdle(runNext);
  };

  return {
    add: (job) => {
      if (disposed || typeof job !== 'function' || jobs.includes(job)) return;
      jobs.push(job);
      schedule();
    },
    pending: () => jobs.length,
    dispose: () => {
      if (disposed) return;
      disposed = true;
      jobs.length = 0;
      if (handle !== null) cancelIdle(handle);
      handle = null;
    },
  };
}
