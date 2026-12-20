// Design 098: boot and wiring for the HTML board (phones and tablets; board-mode.mjs). It runs the three.js
// board's pipeline without WebGL: each applied view becomes a board model (board-model.mjs), laid out by the
// same layouts (board-layout.mjs) and drawn as DOM by board2d-scene.js; board-input.js turns taps, holds and
// drags on that layer into the mirror's events, and the mirror's rects follow the layer as they follow the
// 3D scene. `board3dActive()` stays false here, so the 3D-only effects (attack FX, Stadium boards, deck boxes)
// stay off; `board2dActive()` tells the DOM code that a board scene, not the mirror, owns the layout.
// Loaded by front-end.js through import(); the scene and input modules load from here.
import { boardWidthFrac, flatLayout, halfFromViewport, hudLayoutFor, portraitLayout, withBenchCapacity } from '../board3d/board-layout.mjs';

const ACTIVE_CLASS = 'board2d-active';

const defaultDeps = {
  loadModules: async () => {
    const [scene, model, applyView, handSort, hydrateHolo, containers, input, hover, dragActions] = await Promise.all([
      import('./board2d-scene.js'),
      import('../board3d/board-model.mjs'),
      import('../netcode/apply-view.js'),
      import('../netcode/hand-sort-context.js'),
      import('../deck-constructor/hydrate-holo.js'),
      import('../../initialization/global-variables/containers.js'),
      import('../board3d/board-input.js'),
      import('../image-logic/hover-preview.js'),
      import('../board3d/board-drag-actions.js'),
    ]);
    return {
      createBoard2dScene: scene.createBoard2dScene,
      boardModelFrom: model.boardModelFrom,
      getLastAppliedView: applyView.getLastAppliedView,
      sortZoneCards: handSort.sortZoneCardsForRender,
      cardBackSrcFor: hydrateHolo.cardBackSrcForUser,
      boardMirror: containers.boardMirror,
      createBoardInput: input.createBoardInput,
      getHoverPreview: hover.getHoverPreview,
      createBoardDragActions: dragActions.createBoardDragActions,
    };
  },
  systemState: async () => (await import('../../state.js')).systemState,
  matSpec: async () => (await import('../sizing/apply-mat-layout.js')).currentMatSpec(),
};

/** Each side's Bench limit from a server view (`benchLimit`, view.mjs), or null when not sent (board3d.js). */
const benchCapacitiesOf = (view) => ({
  self: Number.isFinite(view?.you?.benchLimit) ? view.you.benchLimit : null,
  opp: Number.isFinite(view?.them?.benchLimit) ? view.them.benchLimit : null,
});

let active = false;
let session = null;
let starting = null;

/** True while the HTML board is the board on screen. */
export const board2dActive = () => active;

/** The live HTML board scene, or null. */
export function getBoard2dScene() {
  return session?.scene ?? null;
}

/**
 * Starts the HTML board. A page that cannot run it reports why on the console and stays without a board.
 * @param {{ host?: HTMLElement|null, deps?: object }} [options] `deps` replaces the browser services (tests)
 * @returns {Promise<{ active: boolean, reason: string|null }>} reasons: 'no-host', 'legacy-netcode', 'load-failed'
 */
export async function initializeBoard2d(options) {
  if (session) return { active, reason: null };
  starting ??= startBoard2d(options).finally(() => {
    starting = null;
  });
  return starting;
}

const fail = (reason) => {
  console.error(`board2d: unavailable (${reason})`);
  return { active: false, reason };
};

async function startBoard2d({
  deps: injected = {},
  host = (injected.document ?? globalThis.document)?.getElementById('board3dHost') ?? null,
} = {}) {
  const deps = { ...defaultDeps, ...injected };
  const doc = deps.document ?? globalThis.document;
  const win = deps.window ?? globalThis.window;
  if (!host || !doc) return fail('no-host');

  const systemState = await deps.systemState();
  // The legacy relay sends no server view to build a model from (board3d.js refuses it too).
  if (systemState?.serverAuthoritative === false) return fail('legacy-netcode');

  let modules;
  try {
    modules = await deps.loadModules();
  } catch (error) {
    console.warn('board2d: modules failed to load', error);
    return fail('load-failed');
  }
  if (session) return { active, reason: null };

  const mirror = modules.boardMirror ?? null;
  const scene = modules.createBoard2dScene({ host, doc, before: doc.getElementById('boardMirror') });
  const current = { model: null, warnedInvalid: false };
  let benchCaps = { self: null, opp: null };
  session = { host, scene, input: null, mat: null, cleanup: [] };

  const cardBackSrc = (side) => {
    try {
      return modules.cardBackSrcFor?.(side) ?? '';
    } catch {
      return '';
    }
  };

  /** The board's column: the whole host on a phone, its left share beside a desktop side menu. */
  const columnOf = () => {
    const box = host.getBoundingClientRect?.();
    if (!box || !(box.width > 0)) return null;
    return { left: box.left, top: box.top, width: box.width * boardWidthFrac(doc.body?.classList), height: box.height };
  };

  const syncMirror = () => {
    if (!mirror || !session) return;
    mirror.sync(current.model, scene.rects(), scene.zoneRects(), columnOf());
  };

  const relayout = () => {
    if (!session) return;
    const viewport = { w: host.clientWidth || win?.innerWidth || 0, h: host.clientHeight || win?.innerHeight || 0 };
    if (!(viewport.w > 0 && viewport.h > 0)) return;
    const half = halfFromViewport(viewport, boardWidthFrac(doc.body?.classList));
    const matScale = session.mat?.scale ?? 1;
    const hud = hudLayoutFor(doc.body?.classList);
    benchCaps = benchCapacitiesOf(modules.getLastAppliedView?.());
    const layout = withBenchCapacity(
      hud === 'portrait'
        ? portraitLayout(session.mat?.profile, viewport, { matScale })
        : flatLayout(session.mat?.profile, half, { viewport, matScale, hud }),
      benchCaps
    );
    scene.setLayout(layout, { viewport, column: columnOf() });
    syncMirror();
  };

  const readMat = async () => {
    try {
      return (await deps.matSpec()) ?? null;
    } catch (error) {
      console.warn('board2d: mat spec unavailable', error);
      return null;
    }
  };

  const onViewApplied = () => {
    if (!session || typeof modules.boardModelFrom !== 'function') return;
    const view = modules.getLastAppliedView?.();
    if (!view) return;
    current.model = modules.boardModelFrom(view, {
      selfPlayerId: view.you?.playerId || null,
      cardBackSrcFor: cardBackSrc,
      uiState: mirror?.uiState(),
      previous: current.model,
      sortHand: view.you ? (side, cards) => modules.sortZoneCards?.(side === 'self' ? 'you' : 'them', 'hand', cards) : null,
      onInvalid: (reason) => {
        if (current.warnedInvalid) return;
        current.warnedInvalid = true;
        console.warn(`board2d: view skipped (${reason})`);
      },
    });
    const caps = benchCapacitiesOf(view);
    if (caps.self !== benchCaps.self || caps.opp !== benchCaps.opp) relayout();
    scene.applyModel(current.model);
    syncMirror();
  };

  const input =
    mirror && typeof modules.createBoardInput === 'function'
      ? modules.createBoardInput({
          canvas: scene.layer,
          scene,
          mirror,
          hover: { setTarget: (el, pointer) => modules.getHoverPreview?.()?.setTarget(el, pointer) },
          dragActions: modules.createBoardDragActions?.() ?? null,
          doc,
        })
      : null;
  session.input = input;

  session.mat = await readMat();
  if (!session) return { active: false, reason: null };
  scene.setMat(session.mat);

  host.hidden = false;
  doc.body?.classList.add(ACTIVE_CLASS);
  active = true;
  relayout();

  const onMatApplied = async () => {
    const spec = await readMat();
    if (!session) return;
    session.mat = spec;
    scene.setMat(spec);
    relayout();
  };
  doc.addEventListener('mat-layout-applied', onMatApplied);
  session.cleanup.push(() => doc.removeEventListener('mat-layout-applied', onMatApplied));

  if (mirror) session.cleanup.push(mirror.observe((id, patch) => session?.scene?.setUiState(id, patch)));
  doc.addEventListener('board-view-applied', onViewApplied);
  session.cleanup.push(() => doc.removeEventListener('board-view-applied', onViewApplied));
  // Ticking a hand's Sort box re-lays that hand now (board3d.js does the same).
  for (const root of Object.values(mirror?.roots ?? {})) {
    const sortBox = root?.getElementById?.('sortHandCheckbox');
    if (!sortBox) continue;
    sortBox.addEventListener('change', onViewApplied);
    session.cleanup.push(() => sortBox.removeEventListener('change', onViewApplied));
  }
  onViewApplied();

  const ResizeObserverImpl = win?.ResizeObserver ?? globalThis.ResizeObserver;
  if (typeof ResizeObserverImpl === 'function') {
    const observer = new ResizeObserverImpl(() => relayout());
    observer.observe(host);
    session.cleanup.push(() => observer.disconnect());
  } else if (win) {
    win.addEventListener('resize', relayout);
    session.cleanup.push(() => win.removeEventListener('resize', relayout));
  }

  // The host is full-viewport: a body class that changes the board's width share or the phone layout relayouts.
  const MutationObserverImpl = win?.MutationObserver ?? globalThis.MutationObserver;
  if (typeof MutationObserverImpl === 'function' && doc.body) {
    const shapeOf = () => `${boardWidthFrac(doc.body.classList)}|${hudLayoutFor(doc.body.classList)}`;
    let shape = shapeOf();
    const observer = new MutationObserverImpl(() => {
      const next = shapeOf();
      if (next === shape) return;
      shape = next;
      relayout();
    });
    observer.observe(doc.body, { attributes: true, attributeFilter: ['class'] });
    session.cleanup.push(() => observer.disconnect());
  }

  if (win && new URLSearchParams(win.location?.search ?? '').get('e2e') === '1') {
    win.__board2d = { inspect: () => session?.scene?.inspect() ?? null, hitTest: (x, y) => session?.scene?.hitTest(x, y) ?? null };
    session.cleanup.push(() => {
      delete win.__board2d;
    });
  }

  return { active: true, reason: null };
}

/** Stops the HTML board and hides its host. */
export function disposeBoard2d() {
  if (!session) return;
  const { host, cleanup, scene, input } = session;
  for (const undo of cleanup.splice(0)) undo();
  input?.dispose();
  scene.dispose();
  session = null;
  active = false;
  host.hidden = true;
  host.ownerDocument?.body?.classList.remove(ACTIVE_CLASS);
}
