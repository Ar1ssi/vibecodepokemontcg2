import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

import { board3dActive, disposeBoard3d, getBoardScene, initializeBoard3d } from '../board3d.js';

const PAGE =
  '<body><div id="board3dHost" hidden><canvas id="board3dCanvas"></canvas></div></body>';

const setup = ({ renderer = 'ok', systemState = {}, url = 'http://localhost/' } = {}) => {
  const dom = new JSDOM(PAGE, { url });
  const doc = dom.window.document;
  const host = doc.getElementById('board3dHost');
  Object.defineProperty(host, 'clientWidth', { value: 1920 });
  Object.defineProperty(host, 'clientHeight', { value: 1080 });

  const calls = { imports: 0, chat: [], renderers: [], scenes: [], onLost: [] };
  const fakeScene = () => {
    const scene = {
      applied: [],
      mats: [],
      layouts: [],
      cameras: [],
      viewports: [],
      disposed: false,
      applyModel: (model) => scene.applied.push(model),
      setMat: (spec) => scene.mats.push(spec),
      setLayout: (layout) => scene.layouts.push(layout),
      setCamera: (desc) => scene.cameras.push(desc),
      setViewport: (size) => scene.viewports.push(size),
      invalidate: () => {},
      inspect: () => ({ model: scene.applied.at(-1) ?? null }),
      dispose: () => {
        scene.disposed = true;
      },
    };
    calls.scenes.push(scene);
    return scene;
  };
  const clock = { now: 0, scheduled: [] };
  const deps = {
    document: doc,
    window: dom.window,
    // Rebuilds after a lost context run when the test says so (calls.runScheduled), on a test clock.
    now: () => clock.now,
    schedule: (fn, ms) => clock.scheduled.push({ fn, ms }),
    systemState: () => systemState,
    matSpec: () => ({ mode: 'one-player', src: null, profile: 'sim', scale: 1 }),
    chat: (message) => calls.chat.push(message),
    importThree: async () => {
      calls.imports += 1;
      return {};
    },
    loadModules: async () => {
      calls.imports += 1;
      return {
        createTextureCache: () => ({ acquire: async () => ({}), release: () => {} }),
        createSceneClock: () => ({ start: () => {}, stop: () => {}, dispose: () => {} }),
        createBoardScene: fakeScene,
        RoomEnvironment: null,
      };
    },
    createRenderer: ({ canvas, onLost }) => {
      calls.onLost.push(onLost);
      if (renderer === null) return null;
      // A GPU under pressure refuses the next `refuseRenderers` fresh contexts.
      if (calls.refuseRenderers > 0) {
        calls.refuseRenderers -= 1;
        return null;
      }
      const gl = {
        renderer: {},
        canvas,
        disposed: false,
        ratioSyncs: 0,
        syncPixelRatio: () => (gl.ratioSyncs += 1) > 0,
        dispose: () => (gl.disposed = true),
      };
      calls.renderers.push(gl);
      return gl;
    },
  };
  calls.runScheduled = () => {
    const due = clock.scheduled.splice(0);
    due.forEach(({ fn }) => fn());
    return due.map(({ ms }) => ms);
  };
  return { dom, doc, host, deps, calls, clock };
};

const flush = () => new Promise((resolve) => setImmediate(resolve));

afterEach(() => disposeBoard3d());

describe('initializeBoard3d', () => {
  it('no host: reports no-host to the console only and loads nothing', async () => {
    const { deps, calls, doc } = setup();
    const errors = [];
    const original = console.error;
    console.error = (...args) => errors.push(args.join(' '));
    try {
      const result = await initializeBoard3d({ host: null, deps });
      assert.deepEqual(result, { active: false, reason: 'no-host' });
    } finally {
      console.error = original;
    }
    assert.equal(calls.imports, 0);
    assert.equal(calls.chat.length, 0);
    assert.equal(errors.length, 1);
    assert.equal(doc.body.classList.contains('board3d-active'), false);
    assert.equal(board3dActive(), false);
  });

  it('legacy netcode: reports with one chat line before loading three', async () => {
    const { host, deps, calls } = setup({ systemState: { serverAuthoritative: false } });
    const result = await initializeBoard3d({ host, deps });
    assert.deepEqual(result, { active: false, reason: 'legacy-netcode' });
    assert.equal(calls.imports, 0);
    assert.deepEqual(calls.chat, ['3D board unavailable: legacy-netcode; this browser needs WebGL2']);
  });

  it('no WebGL2: reports with one chat line and shows no board', async () => {
    const { host, deps, calls, doc } = setup({ renderer: null });
    const result = await initializeBoard3d({ host, deps });
    assert.deepEqual(result, { active: false, reason: 'no-webgl2' });
    assert.deepEqual(calls.chat, ['3D board unavailable: no-webgl2; this browser needs WebGL2']);
    assert.equal(doc.body.classList.contains('board3d-active'), false);
    assert.equal(host.hidden, true);
    assert.equal(board3dActive(), false);
    assert.equal(getBoardScene(), null);
  });

  it('success: shows the host, marks the body, and sizes camera and layout to the host', async () => {
    const { host, deps, calls, doc } = setup();
    const result = await initializeBoard3d({ host, deps });
    assert.deepEqual(result, { active: true, reason: null });
    assert.equal(doc.body.classList.contains('board3d-active'), true);
    assert.equal(host.hidden, false);
    assert.equal(board3dActive(), true);
    const scene = calls.scenes[0];
    assert.equal(getBoardScene(), scene);
    assert.deepEqual(scene.viewports.at(-1), { w: 1920, h: 1080 });
    assert.equal(scene.cameras.at(-1).viewport.w, 1920);
    assert.ok(Math.abs(scene.layouts.at(-1).depth - 540 * 0.84) < 1e-9);
    assert.equal(scene.mats.length, 1);
    assert.equal(calls.chat.length, 0);
  });

  it('a mat change re-reads the mat and relays out', async () => {
    const { host, deps, calls, doc, dom } = setup();
    await initializeBoard3d({ host, deps });
    const scene = calls.scenes[0];
    doc.dispatchEvent(new dom.window.CustomEvent('mat-layout-applied', { detail: { target: 'self' } }));
    await flush();
    assert.equal(scene.mats.length, 2);
    assert.ok(scene.layouts.length >= 2);
  });

  it('a game view loads every card image of both decks into the texture cache; closing the board lets them go', async () => {
    const deckRow = (name, src) => ['1', name, 'Pokémon', src, '1', 'sv1', `sv1-${name}`];
    const systemState = {
      isTwoPlayer: true,
      selfDeckData: [deckRow('a', 'https://assets.tcgdex.net/a.png'), deckRow('b', 'https://assets.tcgdex.net/b.png')],
      p2OppDeckData: [deckRow('c', 'https://assets.tcgdex.net/c.png')],
    };
    const { host, deps } = setup({ systemState });
    const textures = { acquired: [], released: [] };
    const loadModules = deps.loadModules;
    deps.loadModules = async () => ({
      ...(await loadModules()),
      createTextureCache: () => ({
        acquire: async (url) => textures.acquired.push(url),
        release: (url) => textures.released.push(url),
      }),
      getLastAppliedView: () => ({ you: { zones: {} }, them: { zones: {} } }),
      boardModelFrom: () => ({}),
      cardBackSrcFor: (side) => `https://assets.tcgdex.net/${side}-back.png`,
    });
    await initializeBoard3d({ host, deps });
    await flush();
    const expected = ['a', 'b', 'c', 'self-back', 'opp-back'].map((n) => `https://assets.tcgdex.net/${n}.png`);
    assert.deepEqual([...textures.acquired].sort(), [...expected].sort());

    disposeBoard3d();
    assert.deepEqual([...textures.released].sort(), [...expected].sort());
  });

  it('collapsing the side menu relays out the board at the full viewport width, and back', async () => {
    const { host, deps, calls, doc } = setup();
    await initializeBoard3d({ host, deps });
    const scene = calls.scenes[0];
    assert.ok(Math.abs(scene.layouts.at(-1).half.w - 1920 * 0.755) < 1e-9);

    doc.body.classList.add('side-menu-collapsed');
    await flush();
    assert.equal(scene.layouts.at(-1).half.w, 1920);

    const relayouts = scene.layouts.length;
    doc.body.classList.add('dark-mode-1');
    await flush();
    assert.equal(scene.layouts.length, relayouts, 'an unrelated class change does not relayout');

    doc.body.classList.remove('side-menu-collapsed');
    await flush();
    assert.ok(Math.abs(scene.layouts.at(-1).half.w - 1920 * 0.755) < 1e-9);
  });

  it('a pixel-ratio change (another screen, no resize) syncs the renderer and relays out; re-arms', async () => {
    const { host, deps, calls, dom } = setup();
    const queries = [];
    dom.window.matchMedia = (media) => {
      const query = {
        media,
        listeners: new Set(),
        addEventListener: (type, fn) => type === 'change' && query.listeners.add(fn),
        removeEventListener: (type, fn) => query.listeners.delete(fn),
      };
      queries.push(query);
      return query;
    };
    dom.window.devicePixelRatio = 1;
    await initializeBoard3d({ host, deps });
    const scene = calls.scenes[0];
    const gl = calls.renderers[0];
    assert.equal(queries.at(-1).media, '(resolution: 1dppx)');
    const viewports = scene.viewports.length;
    const syncs = gl.ratioSyncs;

    dom.window.devicePixelRatio = 2;
    for (const fn of [...queries.at(-1).listeners]) fn();
    assert.equal(scene.viewports.length, viewports + 1);
    assert.equal(gl.ratioSyncs, syncs + 1);
    assert.equal(queries.at(-1).media, '(resolution: 2dppx)', 'watches the new ratio');
    assert.equal(queries.at(-2).listeners.size, 0, 'and lets the old query go');

    disposeBoard3d();
    assert.equal(queries.at(-1).listeners.size, 0);
  });

  // Design 097: phones drop WebGL contexts routinely; a second loss used to leave the board gone for good.
  it('a lost context rebuilds on a fresh canvas with the last model after a short wait; a second loss rebuilds too', async () => {
    const { host, deps, calls } = setup();
    await initializeBoard3d({ host, deps });
    const first = calls.scenes[0];
    const model = { version: 7 };
    first.applyModel(model);
    const oldCanvas = host.querySelector('canvas');

    calls.onLost[0]();
    await flush();
    assert.equal(calls.scenes.length, 1, 'nothing rebuilt before the wait');
    assert.deepEqual(calls.runScheduled(), [300]);
    assert.equal(first.disposed, true);
    assert.equal(calls.renderers[0].disposed, true);
    const second = calls.scenes[1];
    assert.ok(second, 'scene rebuilt');
    assert.notEqual(host.querySelector('canvas'), oldCanvas);
    assert.equal(host.querySelector('canvas').id, 'board3dCanvas');
    assert.deepEqual(second.applied, [model]);
    assert.equal(board3dActive(), true);

    calls.onLost[1]();
    await flush();
    calls.runScheduled();
    assert.ok(calls.scenes[2], 'the second loss rebuilds as well');
    assert.equal(board3dActive(), true);
    assert.equal(calls.chat.length, 0);
  });

  it('three losses within a minute give up; losses minutes apart keep rebuilding', async () => {
    const { host, deps, calls, clock, doc } = setup();
    await initializeBoard3d({ host, deps });
    for (let i = 0; i < 4; i += 1) {
      clock.now = i * 61000;
      calls.onLost.at(-1)();
      await flush();
      calls.runScheduled();
    }
    assert.equal(calls.scenes.length, 5, 'four spaced-out losses rebuilt four times');
    assert.equal(board3dActive(), true);

    clock.now += 1000;
    calls.onLost.at(-1)();
    await flush();
    calls.runScheduled();
    clock.now += 1000;
    calls.onLost.at(-1)();
    await flush();
    assert.equal(board3dActive(), false);
    assert.equal(getBoardScene(), null);
    assert.equal(doc.body.classList.contains('board3d-active'), false);
    assert.equal(host.hidden, true);
    assert.deepEqual(calls.chat, ['3D board unavailable: context-lost-twice; this browser needs WebGL2']);
  });

  it('a refused fresh context retries after longer waits, then reports no-webgl2', async () => {
    const { host, deps, calls } = setup();
    await initializeBoard3d({ host, deps });
    calls.refuseRenderers = 2;
    calls.onLost[0]();
    await flush();
    assert.deepEqual(calls.runScheduled(), [300]);
    assert.deepEqual(calls.runScheduled(), [1000], 'first refusal waits longer');
    assert.deepEqual(calls.runScheduled(), [3000]);
    assert.equal(board3dActive(), true, 'the third attempt got a context');
    assert.equal(calls.scenes.length, 2);

    calls.refuseRenderers = 9;
    calls.onLost.at(-1)();
    await flush();
    calls.runScheduled();
    calls.runScheduled();
    calls.runScheduled();
    assert.equal(board3dActive(), false);
    assert.deepEqual(calls.chat, ['3D board unavailable: no-webgl2; this browser needs WebGL2']);
  });

  it('a context lost in a hidden tab rebuilds once the tab is shown', async () => {
    const { host, deps, calls, doc, dom } = setup();
    await initializeBoard3d({ host, deps });
    let state = 'hidden';
    Object.defineProperty(doc, 'visibilityState', { configurable: true, get: () => state });
    calls.onLost[0]();
    await flush();
    assert.deepEqual(calls.runScheduled(), [], 'nothing scheduled while hidden');
    state = 'visible';
    doc.dispatchEvent(new dom.window.Event('visibilitychange'));
    assert.deepEqual(calls.runScheduled(), [300]);
    assert.ok(calls.scenes[1]);
  });

  it('a load failure reports load-failed with one chat line and leaves the URL alone', async () => {
    const { host, deps, calls, dom } = setup();
    deps.importThree = async () => {
      throw new Error('offline');
    };
    const warn = console.warn;
    console.warn = () => {};
    try {
      const result = await initializeBoard3d({ host, deps });
      assert.deepEqual(result, { active: false, reason: 'load-failed' });
    } finally {
      console.warn = warn;
    }
    assert.deepEqual(calls.chat, ['3D board unavailable: load-failed; this browser needs WebGL2']);
    assert.equal(dom.window.location.href, 'http://localhost/');
    assert.equal(board3dActive(), false);
  });

  it('syncs the board mirror at once and again once tweens settle, with no rendered frame', async () => {
    const { host, deps } = setup();
    const syncs = [];
    const loadModules = deps.loadModules;
    deps.loadModules = async () => {
      const modules = await loadModules();
      const createBoardScene = modules.createBoardScene;
      return {
        ...modules,
        createBoardScene: (args) => Object.assign(createBoardScene(args), { rects: () => ({ n: syncs.length }) }),
        boardMirror: { observe: () => () => {}, uiState: () => undefined, sync: (model, rects) => syncs.push(rects) },
      };
    };
    await initializeBoard3d({ host, deps });
    await flush();
    assert.equal(syncs.length, 1);
    await new Promise((resolve) => setTimeout(resolve, 450));
    assert.equal(syncs.length, 2);
    disposeBoard3d();
    await new Promise((resolve) => setTimeout(resolve, 450));
    assert.equal(syncs.length, 2);
  });
});

describe('camera preset (design 074 H3)', () => {
  const withPreset = (deps, initial) => {
    const state = { preset: initial, listeners: new Set() };
    const loadModules = deps.loadModules;
    deps.loadModules = async () => ({
      ...(await loadModules()),
      cameraPreset: {
        current: () => state.preset,
        subscribe: (listener) => {
          state.listeners.add(listener);
          return () => state.listeners.delete(listener);
        },
      },
    });
    const change = (preset) => {
      state.preset = preset;
      for (const listener of state.listeners) listener(preset);
    };
    return { state, change };
  };

  it('defaults to the 12° tilt camera when no preset is offered', async () => {
    const { host, deps, calls } = setup();
    await initializeBoard3d({ host, deps });
    assert.equal(calls.scenes[0].cameras.at(-1).tiltDeg, 12);
  });

  it('starts on the stored preset and snaps to the other one when the setting changes', async () => {
    const { host, deps, calls } = setup();
    const preset = withPreset(deps, 'tcgl');
    await initializeBoard3d({ host, deps });
    const scene = calls.scenes[0];
    assert.equal(scene.cameras.at(-1).fov, 20);
    assert.equal(scene.cameras.at(-1).tiltDeg, 0);

    preset.change('tilt12');
    assert.equal(scene.cameras.at(-1).tiltDeg, 12);
    preset.change('tcgl');
    assert.equal(scene.cameras.at(-1).fov, 20);

    const count = scene.cameras.length;
    preset.change('tcgl');
    assert.equal(scene.cameras.length, count, 'an unrelated settings change does not relayout');

    disposeBoard3d();
    assert.equal(preset.state.listeners.size, 0, 'the subscription is released with the board');
  });
});

describe('Stadium boards (design 077)', () => {
  const scorched = { cardId: 'customhb-293', set: 'customhb', name: 'Scorched Earth' };
  const withStadiums = (deps) => {
    const state = { view: { stadium: null }, off: false, listeners: new Set(), queued: [], log: [] };
    const loadModules = deps.loadModules;
    deps.loadModules = async () => {
      const modules = await loadModules();
      return {
        ...modules,
        createBoardScene: (args) => {
          const scene = modules.createBoardScene(args);
          let target = null;
          return Object.assign(scene, {
            setStadiumEnvironment: (key) => {
              if (key === target) return false;
              target = key;
              state.log.push(`target:${key}`);
              return true;
            },
            playStadiumEnvironment: () => {
              state.log.push('play');
              return 1600;
            },
            settleStadiumEnvironment: () => state.log.push('settle'),
          });
        },
        getLastAppliedView: () => state.view,
        boardModelFrom: (view) => ({ stadium: view.stadium }),
        stadiumBoards: {
          off: () => state.off,
          subscribe: (listener) => {
            state.listeners.add(listener);
            return () => state.listeners.delete(listener);
          },
        },
        queueBoardEnvironment: (transition) => {
          state.queued.push(transition);
          state.log.push('queued');
        },
      };
    };
    const toggle = (off) => {
      state.off = off;
      for (const listener of state.listeners) listener(off);
    };
    return { state, toggle };
  };

  it('a Stadium already in play when the board starts snaps in; later changes queue their animation', async () => {
    const { host, deps, doc } = setup();
    const { state } = withStadiums(deps);
    state.view = { stadium: scorched };
    await initializeBoard3d({ host, deps });
    assert.deepEqual(state.log, ['target:scorched-earth', 'settle']);

    state.log.length = 0;
    state.view = { stadium: null };
    doc.dispatchEvent(new doc.defaultView.Event('board-view-applied'));
    assert.deepEqual(state.log, ['target:null', 'queued']);
    assert.equal(state.queued[0].play(), 1600, 'the queued plan plays the scene transition');

    state.log.length = 0;
    // Mesagoza, Scarlet & Violet 178 (out/pkmn-trainer-cards.json): a printed Stadium, so no board.
    state.view = { stadium: { cardId: 'sv1-178', set: 'sv1', name: 'Mesagoza' } };
    doc.dispatchEvent(new doc.defaultView.Event('board-view-applied'));
    assert.deepEqual(state.log, [], 'a Stadium with no board changes nothing');
  });

  it('turning Stadium boards off removes the board at once; on again snaps it back', async () => {
    const { host, deps } = setup();
    const { state, toggle } = withStadiums(deps);
    state.view = { stadium: scorched };
    await initializeBoard3d({ host, deps });
    state.log.length = 0;
    toggle(true);
    assert.deepEqual(state.log, ['target:null', 'settle']);
    toggle(false);
    assert.deepEqual(state.log, ['target:null', 'settle', 'target:scorched-earth', 'settle']);
    disposeBoard3d();
    assert.equal(state.listeners.size, 0, 'the subscription is released with the board');
  });

  it('the dev override shows its board whatever the Stadium in play', async () => {
    const { host, deps } = setup({ url: 'http://localhost/?stadiumEnv=surfing-beach' });
    const { state } = withStadiums(deps);
    state.view = { stadium: scorched };
    await initializeBoard3d({ host, deps });
    assert.deepEqual(state.log, ['target:surfing-beach', 'settle']);
  });
});
