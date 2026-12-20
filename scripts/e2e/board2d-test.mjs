// Design 098: the HTML board on phones. Spawns its own authoritative server (e2e bridge armed), opens the page
// as a touch phone (portrait, then landscape) with no `?board=` so the device picks the board, deals a solo game
// with a deck of Basics and Energy, and checks: the HTML board runs and the page made no WebGL context; every
// card of both hands is drawn with its image; a mouse drag puts Basics on the Active Spot and the Bench and an
// Energy on the Active (its token drawn on the card); a tap on a hand card identifies it; a touch hold opens
// #cardContextMenu. Screenshots go to SHOTS (default: none).
// Usage: pnpm test:board2d   (PTCG_URL=http://host:port reuses a running server; CHROMIUM_PATH picks the browser)
import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const SHOTS = process.env.SHOTS || '';
const FACE = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==';
const ENERGY = 'Basic Fire Energy';
const deckRows = (prefix) => [
  ...Array.from({ length: 10 }, (_, i) => ['1', `${prefix} ${i + 1}`, 'Pokémon', FACE, String(i + 1).padStart(3, '0'), 'e2e', `e2e-${prefix}-${i + 1}`]),
  ['10', ENERGY, 'Energy', FACE, '101', 'e2e', `e2e-${prefix}-fire`],
];
const VIEWS = {
  portrait: { width: 390, height: 844 },
  landscape: { width: 844, height: 390 },
};
/** board-input.js LONG_PRESS_MS is 400. */
const HOLD_MS = 650;

let failed = 0;
const T = (name, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'} — ${name}${extra ? ` ${extra}` : ''}`);
  if (!cond) failed += 1;
};

const freePort = () =>
  new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });

async function startServer() {
  const port = await freePort();
  const child = spawn(process.execPath, ['server/server.js'], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(port), PTCG_E2E: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', (chunk) => (output += chunk));
  child.stderr.on('data', (chunk) => (output += chunk));
  const base = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`server exited early:\n${output}`);
    try {
      const res = await fetch(base);
      if (res.ok) return { base, child };
    } catch {
      // not listening yet
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  child.kill('SIGKILL');
  throw new Error(`server did not start on ${base}:\n${output}`);
}

async function waitFor(page, fn, timeout = 25000, arg) {
  const started = Date.now();
  let last;
  while (Date.now() - started < timeout) {
    last = await page.evaluate(fn, arg);
    if (last) return last;
    await page.waitForTimeout(150);
  }
  throw new Error(`timeout waiting for ${fn.toString().slice(0, 80)} (last=${JSON.stringify(last)})`);
}

/** The HTML board's cards (names from the mirror imgs), their rects and the zone footprints. */
const board = (page) =>
  page.evaluate(async () => {
    const { getBoard2dScene } = await import('/src/setup/board2d/board2d.js');
    const scene = getBoard2dScene();
    const placements = scene?.inspect().model?.placements ?? [];
    const nameOf = (p) => {
      const host = document.getElementById(p.side === 'self' ? 'selfBoard' : 'oppBoard');
      return host.shadowRoot.querySelector(`img[data-instance-id="${p.instanceId}"]`)?.card?.name ?? '';
    };
    return {
      cards: placements.map((p) => ({ id: p.instanceId, side: p.side, zone: p.zone, role: p.role, name: nameOf(p) })),
      rects: scene?.rects() ?? {},
      zones: scene?.zoneRects() ?? {},
    };
  });

const centreOf = (rect) => ({ x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 });
/** A point on the visible part of a hand card (the screen edge crops the near hand's lower part). */
const visiblePointOf = (rect, viewport) => ({
  x: rect.left + rect.width / 2,
  y: Math.min(rect.top + rect.height / 2, (rect.top + viewport.height) / 2),
});

async function dragCard(page, from, to) {
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(from.x + 8, from.y - 8, { steps: 2 });
  await page.mouse.move(to.x, to.y, { steps: 10 });
  await page.waitForTimeout(150);
  await page.mouse.up();
}

/** Counts every WebGL context the page asks for, from the first script on. */
function countWebgl() {
  window.__webglContexts = 0;
  const original = HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.getContext = function getContext(type, ...rest) {
    if (/^(webgl|webgl2|experimental-webgl)$/.test(String(type))) window.__webglContexts += 1;
    return original.call(this, type, ...rest);
  };
}

async function dealSolo(browser, base, view, attempt) {
  const viewport = VIEWS[view];
  const context = await browser.newContext({ viewport, deviceScaleFactor: 3, isMobile: true, hasTouch: true });
  const page = await context.newPage();
  page.on('pageerror', (err) => console.log('PAGEERROR:', err.message));
  page.on('dialog', (dialog) => dialog.accept());
  await page.addInitScript(countWebgl);
  await page.goto(`${base}/?e2e=1`, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await waitFor(page, () => window.__ptcg?.ready === true, 30000);
  await waitFor(page, () => window.__ptcg.boardMode() === '2d', 15000).catch(() => null);
  await page.evaluate((name) => window.__ptcg.joinSolo(name), `Board2d-${view}-${attempt}`);
  await waitFor(page, () => window.__ptcg.soloSeat().solo === true);
  await page.evaluate(([near, far]) => {
    window.__ptcg.loadDeckList(near, undefined, 'self');
    window.__ptcg.loadDeckList(far, undefined, 'opp');
  }, [deckRows('Near'), deckRows('Far')]);
  await waitFor(page, () => {
    const loaded = window.__ptcg.instanceMapSeats();
    return loaded.includes('p1') && loaded.includes('p2');
  });
  await page.evaluate(() => window.__ptcg.debugMode(true));
  await page.evaluate(() => window.__ptcg.readyUp());
  await waitFor(page, () => window.__ptcg.zone('self', 'hand').count >= 7 && window.__ptcg.zone('opp', 'hand').count >= 7, 30000);
  const turn = await waitFor(page, () => window.__ptcg.rulesState.turnPlayer, 10000);
  if (turn === 'opp') {
    await page.locator('#flipBoardButton').dispatchEvent('click');
    await waitFor(page, () => window.__ptcg.soloSeat().nearSeat === 'p2' && window.__ptcg.rulesState.turnPlayer === 'self', 15000);
  }
  await waitFor(page, async () => {
    const { getBoard2dScene } = await import('/src/setup/board2d/board2d.js');
    const scene = getBoard2dScene();
    const hand = (scene?.inspect().model?.placements ?? []).filter((p) => p.zone === 'hand');
    return hand.length >= 14 && hand.every((p) => scene.rects()[p.instanceId]);
  });
  // The phone HUD opens with its drawer up (design 097); a player shuts it to play.
  await page.evaluate(() => document.body.classList.remove('hud-drawer-open'));
  // The deal holds the dealt cards hidden until its scene has played; then every hand card shows.
  await waitFor(page, () => {
    const cards = [...document.querySelectorAll('#board2dLayer .b2d-card')];
    return cards.length >= 14 && cards.every((el) => !el.classList.contains('is-hidden'));
  }, 15000);
  await page.waitForTimeout(400);
  const { cards } = await board(page);
  const hand = cards.filter((c) => c.side === 'self' && c.zone === 'hand');
  const basics = hand.filter((c) => c.name && c.name !== ENERGY);
  const energy = hand.find((c) => c.name === ENERGY);
  // A far Basic the board takes the press on (the HUD's gear covers the top-right corner in portrait).
  const farBasics = cards.filter((c) => c.side === 'opp' && c.zone === 'hand' && c.name && c.name !== ENERGY).map((c) => c.id);
  const farId = await page.evaluate(async (ids) => {
    const { getBoard2dScene } = await import('/src/setup/board2d/board2d.js');
    const rects = getBoard2dScene().rects();
    return ids.find((id) => {
      const r = rects[id];
      const x = r.left + r.width / 2;
      const y = Math.max(r.top + r.height / 2, 4);
      return document.elementFromPoint(x, y)?.id === 'board2dLayer';
    }) ?? null;
  }, farBasics);
  const farBasic = cards.find((c) => c.id === farId);
  if (basics.length >= 2 && energy && farBasic) return { page, context, basics, energy, farBasic };
  console.log(`${view} deal ${attempt}: near hand ${hand.map((c) => c.name).join(', ')} — dealing again`);
  await context.close();
  return null;
}

async function runView(browser, base, view) {
  const viewport = VIEWS[view];
  let dealt = null;
  for (let attempt = 1; attempt <= 4 && !dealt; attempt += 1) dealt = await dealSolo(browser, base, view, attempt);
  T(`${view} 1. a solo room was dealt with two Basics and an Energy in the near hand`, Boolean(dealt));
  if (!dealt) return;
  const { page, context, basics, energy, farBasic } = dealt;
  const rejected = () => page.evaluate(() => JSON.stringify(window.__ptcg.lastCmdRejected));
  const shot = async (name) => {
    if (!SHOTS) return;
    mkdirSync(SHOTS, { recursive: true });
    await page.screenshot({ path: join(SHOTS, `board2d-${view}-${name}.png`) });
  };

  const status = await page.evaluate(() => ({
    mode: window.__ptcg.boardMode(),
    active2d: document.body.classList.contains('board2d-active'),
    active3d: document.body.classList.contains('board3d-active'),
    touchHud: document.body.classList.contains('touch-hud'),
    webgl: window.__webglContexts,
    canvasShown: getComputedStyle(document.getElementById('board3dCanvas')).display !== 'none',
  }));
  T(`${view} 2. the touch phone runs the HTML board, not the 3D one`, status.mode === '2d' && status.active2d && !status.active3d && status.touchHud, JSON.stringify(status));
  T(`${view} 3. no WebGL context was created and the canvas is hidden`, status.webgl === 0 && !status.canvasShown, JSON.stringify(status));

  const drawn = await page.evaluate(async () => {
    const { getBoard2dScene } = await import('/src/setup/board2d/board2d.js');
    const placements = getBoard2dScene().inspect().model.placements.filter((p) => p.zone === 'hand');
    return placements.map((p) => {
      const el = document.querySelector(`#board2dLayer .b2d-card[data-instance-id="${p.instanceId}"]`);
      const img = el?.querySelector('img.b2d-face');
      const box = el?.getBoundingClientRect();
      return { id: p.instanceId, side: p.side, src: img?.getAttribute('src') ?? '', w: box?.width ?? 0, h: box?.height ?? 0, left: box?.left ?? -1, right: box?.right ?? -1, top: box?.top ?? -1, bottom: box?.bottom ?? -1 };
    });
  });
  const missing = drawn.filter((card) => !card.src || card.w < 10 || card.h < 10);
  T(`${view} 4. every card of both hands is drawn with an image (${drawn.length})`, drawn.length >= 14 && missing.length === 0, JSON.stringify(missing.slice(0, 3)));
  const offScreen = drawn.filter((card) => card.left < -1 || card.right > viewport.width + 1 || card.bottom < 0 || card.top > viewport.height);
  T(`${view} 5. every hand card is on screen across, and partly on screen down`, offScreen.length === 0, JSON.stringify(offScreen.slice(0, 3)));
  await shot('dealt');

  // The far seat places its Starting Active first (solo moves either seat's cards), so setup can end.
  let state = await board(page);
  const farAt = centreOf(state.rects[farBasic.id]);
  await dragCard(page, { x: farAt.x, y: Math.max(farAt.y, 4) }, centreOf(state.zones['opp:active']));
  const farActive = await waitFor(page, () => window.__ptcg.zone('opp', 'active').count === 1, 6000).catch(() => false);
  T(`${view} 6a. a far-seat hand Basic dragged to its Active Spot lands there`, Boolean(farActive), await rejected());

  await page.waitForTimeout(400);
  state = await board(page);
  await dragCard(page, visiblePointOf(state.rects[basics[0].id], viewport), centreOf(state.zones['self:active']));
  const active = await waitFor(page, () => window.__ptcg.zone('self', 'active').count === 1, 6000).catch(() => false);
  T(`${view} 6. a hand Basic dragged to the empty Active Spot lands there`, Boolean(active), await rejected());
  await shot('active');

  await page.waitForTimeout(400);
  state = await board(page);
  await dragCard(page, visiblePointOf(state.rects[basics[1].id], viewport), centreOf(state.zones['self:bench']));
  const bench = await waitFor(page, () => window.__ptcg.zone('self', 'bench').count === 1, 6000).catch(() => false);
  T(`${view} 7. a hand Basic dragged to the Bench lands there`, Boolean(bench), await rejected());

  await page.waitForTimeout(400);
  state = await board(page);
  await dragCard(page, visiblePointOf(state.rects[energy.id], viewport), centreOf(state.rects[basics[0].id]));
  const attached = await waitFor(page, () => window.__ptcg.observe().self.active?.attachedEnergy?.length === 1, 6000).catch(() => false);
  T(`${view} 8. an Energy dragged onto the Active attaches to it`, Boolean(attached), await rejected());
  const token = await waitFor(
    page,
    (id) => Boolean(document.querySelector(`#board2dLayer .b2d-card[data-instance-id="${id}"] .b2d-token`)),
    4000,
    basics[0].id
  ).catch(() => false);
  T(`${view} 9. … and its Energy token is drawn on the Active card`, Boolean(token));
  await page.waitForTimeout(400);
  await shot('played');

  state = await board(page);
  const handCard = state.cards.find((c) => c.side === 'self' && c.zone === 'hand');
  const handAt = visiblePointOf(state.rects[handCard.id], viewport);
  const benchAt = centreOf(state.rects[basics[1].id]);
  await page.touchscreen.tap(benchAt.x, benchAt.y);
  await page.waitForTimeout(250);
  const clicked = await page.evaluate(async () => {
    const { mouseClick } = await import('/src/state.js');
    return { instanceId: mouseClick.cardInstanceId, zone: mouseClick.zoneId, user: mouseClick.cardUser };
  });
  T(`${view} 10. a tap on a Bench card identifies it (its mirror img got the click)`, clicked.instanceId === basics[1].id && clicked.zone === 'bench', JSON.stringify(clicked));
  await page.keyboard.press('Escape');
  await page.evaluate(() => document.querySelectorAll('.card-preview-overlay, .card-preview').forEach((el) => el.remove()));

  const cdp = await context.newCDPSession(page);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: handAt.x, y: handAt.y }] });
  await page.waitForTimeout(HOLD_MS);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await page.waitForTimeout(250);
  const menu = await page.evaluate(() => {
    const el = document.getElementById('cardContextMenu');
    const box = el.getBoundingClientRect();
    return { visible: getComputedStyle(el).display !== 'none' && box.width > 0, box: box.toJSON() };
  });
  T(`${view} 11. a touch hold on a hand card opens the card menu`, menu.visible, JSON.stringify(menu.box));
  await shot('menu');
  await page.keyboard.press('Escape');

  // End the turn: the other player draws. A drawn card is held hidden only until its draw has played.
  await page.evaluate(() => {
    window.__hiddenSpans = [];
    const since = new Map();
    window.__hiddenTimer = setInterval(() => {
      for (const el of document.querySelectorAll('#board2dLayer .b2d-card')) {
        const id = el.dataset.instanceId;
        const hidden = el.classList.contains('is-hidden');
        if (hidden && !since.has(id)) since.set(id, performance.now());
        if (!hidden && since.has(id)) {
          window.__hiddenSpans.push(Math.round(performance.now() - since.get(id)));
          since.delete(id);
        }
      }
    }, 30);
  });
  const handsOf = () => page.evaluate(() => window.__ptcg.zone('self', 'hand').count + window.__ptcg.zone('opp', 'hand').count);
  const handBefore = await handsOf();
  await page.evaluate(() => window.__ptcg.passTurn());
  await page.waitForTimeout(2500);
  const afterDraws = await page.evaluate(() => ({ spans: window.__hiddenSpans, stillHidden: document.querySelectorAll('#board2dLayer .b2d-card.is-hidden').length }));
  afterDraws.hands = await handsOf();
  T(`${view} 12. after End Turn the other player drew, and no drawn card stays hidden past 2 s`,
    afterDraws.hands === handBefore + 1 && afterDraws.stillHidden === 0 && afterDraws.spans.every((ms) => ms < 2000), JSON.stringify(afterDraws));
  await context.close();
}

const server = process.env.PTCG_URL ? { base: process.env.PTCG_URL, child: null } : await startServer();
let browser = null;
try {
  browser = await chromium.launch({ headless: true, ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}) });
  for (const view of (process.env.VIEWS || 'portrait,landscape').split(',')) await runView(browser, server.base, view);
} catch (error) {
  console.log('FAIL — harness error', error?.stack || error);
  failed += 1;
} finally {
  await browser?.close();
  server.child?.kill('SIGKILL');
}
console.log(failed === 0 ? 'ALL PASS' : `${failed} FAILED`);
process.exit(failed === 0 ? 0 : 1);
