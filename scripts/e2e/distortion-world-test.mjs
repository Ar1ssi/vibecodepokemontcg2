// Design 094 slice 6: one game with Distortion World in play, end to end on the 3D board. Spawns its
// own authoritative server (e2e bridge armed), joins a solo room and plays both seats:
//   turn 1 (near, p1): Starting Actives, two Basics benched, pass;
//   turn 2 (far, p2):  two Basics benched, Distortion World played → both sides' roles flip; Penny
//                      takes p2's reserve (its Active Spot empties); a Bench-row fighter attacks from
//                      the card focus, the target pick opens on the mat with Cancel, Cancel declines,
//                      the second try picks a target;
//   turn 3 (near, p1): Energy on a fighter, the fighter dragged onto the Active Spot retreats with the
//                      reserve; another Stadium replaces Distortion World → p2, not the turn player,
//                      gets the promotion prompt on the mat.
// Card texts: Distortion World is the user's second scan of 2026-12-09 (design 094 header); Penny is the
// out/pkmn-trainer-cards.json row for Paldean Fates 239 (both through e2e-mode.mjs stampE2eCard).
// Usage: pnpm test:distortion-world   (PTCG_URL=http://host:port reuses a running server;
//        CHROMIUM_PATH=/path/to/chrome picks the browser, as the other e2e harnesses do)
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
// No GPU in CI containers: WebGL2 through SwiftShader.
const GL_ARGS = ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'];
const FACE = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==';
const ENERGY = 'Basic Fire Energy';
const OTHER_STADIUM = 'E2E Stadium';
const DISTORTION_WORLD = 'Distortion World';
const PENNY = 'Penny';
const MAX_DEALS = 20;

// e2e-mode.mjs fixture rows ([quantity, name, type, image, number, set, tcgId]). The near seat goes
// first and needs Basics, an Energy and the replacing Stadium; the far seat needs Basics, Distortion
// World and Penny. Fifteen cards each: seven in hand (eight for the first player) and six Prizes.
const nearDeck = [
  ...Array.from({ length: 9 }, (_, i) => ['1', `Near ${i + 1}`, 'Pokémon', FACE, String(i + 1).padStart(3, '0'), 'e2e', `e2e-Near-${i + 1}`]),
  ['3', ENERGY, 'Energy', FACE, '101', 'e2e', 'e2e-Near-fire'],
  ['3', OTHER_STADIUM, 'Stadium', FACE, '201', 'e2e', 'e2e-Near-stadium'],
];
const farDeck = [
  ...Array.from({ length: 9 }, (_, i) => ['1', `Far ${i + 1}`, 'Pokémon', FACE, String(i + 1).padStart(3, '0'), 'e2e', `e2e-Far-${i + 1}`]),
  ['3', DISTORTION_WORLD, 'Stadium', FACE, '301', 'e2e', 'e2e-Far-distortion'],
  ['3', PENNY, 'Supporter', FACE, '302', 'e2e', 'e2e-Far-penny'],
];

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

async function waitFor(page, fn, timeout = 20000, arg) {
  const started = Date.now();
  let last;
  while (Date.now() - started < timeout) {
    last = await page.evaluate(fn, arg);
    if (last) return last;
    await page.waitForTimeout(150);
  }
  throw new Error(`timeout waiting for ${fn.toString().slice(0, 100)} (last=${JSON.stringify(last)})`);
}

/** Polls `fn` until truthy; null (not a throw) on timeout, for checks that report FAIL. */
const eventually = (page, fn, timeout = 8000, arg) => waitFor(page, fn, timeout, arg).catch(() => null);

/** The scene's projected card rects, by instance id. */
const cardRects = (page) =>
  page.evaluate(async () => {
    const { getBoardScene } = await import('/src/setup/board3d/board3d.js');
    return getBoardScene()?.rects() ?? {};
  });

const sceneSettled = (page) =>
  waitFor(
    page,
    async () => {
      const { getBoardScene } = await import('/src/setup/board3d/board3d.js');
      const scene = getBoardScene();
      const info = scene?.inspect();
      return Boolean(info) && info.lifted === null && info.held === null && !info.cards.update(scene.clock.now());
    },
    12000
  );

const centreOf = (rect) => ({ x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 });
const cmdCount = (page) => page.evaluate(() => window.__ptcg.cmdLog.length);
const cmdsSince = (page, from) => page.evaluate((n) => window.__ptcg.cmdLog.slice(n), from);
const rejections = (page) => page.evaluate(() => window.__ptcg.cmdRejections.map((r) => `${r.command?.type}: ${r.reason ?? r.code ?? r.error ?? ''}`));

/** The Pokémon in play (roots) of one side's physical zone, from the last applied view. */
const rootsIn = (page, side, zone) =>
  page.evaluate(
    async ([s, z]) => {
      const { getAuthoritativeZoneArray } = await import('/src/setup/netcode/apply-view.js');
      return getAuthoritativeZoneArray(s === 'self' ? 'you' : 'them', z)
        .filter((c) => c.attachedTo == null)
        .map((c) => ({ id: c.instanceId, name: c.name, damage: c.damage ?? 0 }));
    },
    [side, zone]
  );

const swapped = (page) =>
  page.evaluate(async () => {
    const { isZoneSwapped } = await import('/src/setup/netcode/apply-view.js');
    return { self: isZoneSwapped('self'), opp: isZoneSwapped('opp') };
  });

async function playFromHand(page, name, dest, user = 'self') {
  return page.evaluate(
    async ([n, d, u]) => {
      const index = window.__ptcg.zone(u, 'hand').names.indexOf(n);
      if (index < 0) return false;
      await window.__ptcg.playFromHand(index, d, u);
      return true;
    },
    [name, dest, user]
  );
}

/** A real mouse drag on the canvas: press at `from`, move in steps to `to`, release. */
async function dragCard(page, from, to) {
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(from.x + 10, from.y - 10, { steps: 2 });
  await page.mouse.move(to.x, to.y, { steps: 12 });
  await page.waitForTimeout(250);
  await page.mouse.up();
}

/** Clicks one of your in-play cards' board image (board-input.js re-dispatches canvas taps to it). */
const tapOwnCard = (page, instanceId) =>
  page.evaluate((id) => {
    const img = window.__boardRoot('self').querySelector(`img[data-instance-id="${id}"]`);
    if (!img) return false;
    const r = img.getBoundingClientRect();
    const { MouseEvent: BoardMouseEvent } = img.ownerDocument.defaultView;
    img.dispatchEvent(new BoardMouseEvent('click', { bubbles: true, cancelable: true, clientX: r.x + r.width / 2, clientY: r.y + r.height / 2 }));
    return true;
  }, instanceId);

const flipTo = async (page, seat) => {
  if ((await page.evaluate(() => window.__ptcg.soloSeat().nearSeat)) === seat) return;
  await page.locator('#flipBoardButton').dispatchEvent('click');
  await waitFor(page, (s) => window.__ptcg.soloSeat().nearSeat === s, 15000, seat);
};

const handHas = (names, wanted, basics) =>
  names.filter((n) => basics.test(n)).length >= 3 && wanted.every((w) => names.includes(w));

/** Joins a fresh solo room and keeps the deal when p1 goes first and both hands can play the game. */
async function deal(browser, base, attempt) {
  const context = await browser.newContext({ viewport: { width: 1920, height: 1080 } });
  const page = await context.newPage();
  page.on('pageerror', (err) => console.log('PAGEERROR:', err.message));
  page.on('dialog', (dialog) => dialog.accept());
  await page.goto(`${base}/?e2e=1&board=3d`, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await waitFor(page, () => window.__ptcg?.ready === true, 30000);
  await page.evaluate(() => {
    window.__boardRoot = (side) => document.getElementById(side === 'opp' ? 'oppBoard' : 'selfBoard')?.shadowRoot ?? null;
  });
  await page.evaluate((name) => window.__ptcg.joinSolo(name), `Distortion-E2E-${attempt}`);
  await waitFor(page, () => window.__ptcg.soloSeat().solo === true);
  await page.evaluate(([near, far]) => {
    window.__ptcg.loadDeckList(near, undefined, 'self');
    window.__ptcg.loadDeckList(far, undefined, 'opp');
  }, [nearDeck, farDeck]);
  await waitFor(page, () => {
    const loaded = window.__ptcg.instanceMapSeats();
    return loaded.includes('p1') && loaded.includes('p2');
  });
  // Rules on; the bridge stays armed through the deal: readyUp rebuilds both decks, and only an
  // armed bridge stamps the fixture Trainers' text that the cardStats send carries to the server.
  // Its coin answer sends the winner first, so a deal where p2 won is dealt again.
  await page.evaluate(() => {
    window.__ptcg.debugMode(false);
    window.__ptcg.readyUp();
  });
  await waitFor(page, () => window.__ptcg.zone('self', 'hand').count >= 7 && window.__ptcg.zone('opp', 'hand').count >= 7, 30000);
  const first = await waitFor(page, () => {
    const chat = document.getElementById('chatbox')?.textContent || '';
    if (chat.includes('Your opponent will go first.')) return 'p2';
    return chat.includes('You will go first.') ? 'p1' : null;
  }, 15000);
  if (first !== 'p1') {
    console.log(`deal ${attempt}: p2 won the opening coin — dealing again`);
    await context.close();
    return null;
  }
  const near = await page.evaluate(() => window.__ptcg.zone('self', 'hand').names);
  const far = await page.evaluate(() => window.__ptcg.zone('opp', 'hand').names);
  if (handHas(near, [ENERGY, OTHER_STADIUM], /^Near /) && handHas(far, [DISTORTION_WORLD, PENNY], /^Far /)) {
    return { page, context, near, far };
  }
  console.log(`deal ${attempt}: near ${near.join(', ')} | far ${far.join(', ')} — dealing again`);
  await context.close();
  return null;
}

const server = process.env.PTCG_URL ? { base: process.env.PTCG_URL, child: null } : await startServer();
let browser = null;
try {
  browser = await chromium.launch({
    headless: true,
    args: GL_ARGS,
    ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}),
  });
  let dealt = null;
  for (let attempt = 1; attempt <= MAX_DEALS && !dealt; attempt += 1) dealt = await deal(browser, server.base, attempt);
  T('1. a solo room was dealt with p1 first, both hands holding what the game plays', Boolean(dealt));
  if (!dealt) throw new Error('no usable deal');
  const { page } = dealt;
  const turnPlayerSeat = () =>
    page.evaluate(() => {
      const { turnPlayer } = window.__ptcg.rulesState;
      const near = window.__ptcg.soloSeat().nearSeat;
      return turnPlayer === 'self' ? near : near === 'p1' ? 'p2' : 'p1';
    });
  T('2. p1 goes first', (await waitFor(page, async () => window.__ptcg.rulesState.turnPlayer, 10000)) === 'self' && (await turnPlayerSeat()) === 'p1');

  // Starting Actives and turn 1 through the e2e bridge (other specs cover those gestures).
  const nearBasics = dealt.near.filter((n) => /^Near /.test(n));
  const farBasics = dealt.far.filter((n) => /^Far /.test(n));
  await page.evaluate(() => window.__ptcg.debugMode(true));
  await playFromHand(page, farBasics[0], 'active', 'opp');
  await playFromHand(page, nearBasics[0], 'active', 'self');
  await waitFor(page, () => window.__ptcg.zone('self', 'active').count === 1 && window.__ptcg.zone('opp', 'active').count === 1, 10000);
  for (const name of nearBasics.slice(1, 3)) {
    const before = await page.evaluate(() => window.__ptcg.zone('self', 'bench').count);
    await playFromHand(page, name, 'bench', 'self');
    await waitFor(page, (n) => window.__ptcg.zone('self', 'bench').count === n + 1, 8000, before);
  }
  // Rules back on in the client, announced as the rules toggle announces it (rules-bridge.js).
  await page.evaluate(() => {
    window.__ptcg.debugMode(false);
    document.dispatchEvent(new CustomEvent('rules-mode-changed', { detail: { enabled: true } }));
  });
  T('3. turn 1: p1 has its Starting Active and two Benched Pokémon', (await rootsIn(page, 'self', 'bench')).length === 2);
  await page.evaluate(() => window.__ptcg.passTurn());
  await waitFor(page, () => window.__ptcg.rulesState.turnPlayer === 'opp', 15000);
  await flipTo(page, 'p2');
  await waitFor(page, () => window.__ptcg.rulesState.turnPlayer === 'self', 15000);

  // Turn 2 (p2 near): two Basics benched, then Distortion World.
  for (const name of farBasics.slice(1, 3)) {
    const before = await page.evaluate(() => window.__ptcg.zone('self', 'bench').count);
    await playFromHand(page, name, 'bench', 'self');
    await waitFor(page, (n) => window.__ptcg.zone('self', 'bench').count === n + 1, 8000, before);
  }
  const p2Reserve = (await rootsIn(page, 'self', 'active'))[0];
  const p2Fighters = await rootsIn(page, 'self', 'bench');
  T('4. turn 2: p2 has its Starting Active and two Benched Pokémon', Boolean(p2Reserve) && p2Fighters.length === 2);
  await playFromHand(page, DISTORTION_WORLD, 'stadium', 'self');
  const flipped = await eventually(page, async () => {
    const { isZoneSwapped } = await import('/src/setup/netcode/apply-view.js');
    return isZoneSwapped('self') && isZoneSwapped('opp');
  }, 10000);
  T('5. Distortion World in play: both sides\' roles flip (view.zoneRoles)', Boolean(flipped), JSON.stringify({ swapped: await swapped(page), stadium: await page.evaluate(() => window.__ptcg.observe().stadium), rejections: await rejections(page) }));
  const view = await page.evaluate(async () => {
    const { getAuthoritativeSideVerdicts } = await import('/src/setup/netcode/apply-view.js');
    return { verdicts: getAuthoritativeSideVerdicts('self'), active: window.__ptcg.zone('self', 'active').count, bench: window.__ptcg.zone('self', 'bench').count };
  });
  T(
    '6. the view stays physical: the reserve in the Active Spot, two fighters on the Bench row, a verdict per fighter',
    view.verdicts?.activeId === p2Reserve.id && Object.keys(view.verdicts?.pokemon || {}).map(Number).sort().join() === p2Fighters.map((f) => f.id).sort().join(),
    JSON.stringify(view)
  );

  // Glow: the fighters that may attack glow, the reserve does not (the scene's merged glow state).
  const glowIds = [...p2Fighters.map((f) => f.id), p2Reserve.id];
  const glowsOf = () =>
    page.evaluate(async (ids) => {
      const { getBoardScene } = await import('/src/setup/board3d/board3d.js');
      const ui = getBoardScene()?.inspect().uiState;
      return ids.map((id) => ui?.get(id)?.glow ?? null);
    }, glowIds);
  const settledGlow = async () => {
    const deadline = Date.now() + 10000;
    let lit = await glowsOf();
    while (Date.now() < deadline && !(lit[0] && lit[1] && lit[2] === null)) {
      await page.waitForTimeout(150);
      lit = await glowsOf();
    }
    return lit;
  };
  const lit = await settledGlow();
  T('7. the fighters glow and the reserve does not', Boolean(lit[0] && lit[1]) && lit[2] === null, JSON.stringify(lit));

  // Penny takes p2's reserve: p2's Active Spot empties (for the promotion at the end).
  await playFromHand(page, PENNY, 'board', 'self');
  const pennyPick = await waitFor(page, () => {
    const state = window.__ptcg.picker();
    return state.open ? state : null;
  }, 15000);
  const reserveIndex = pennyPick.candidates.findIndex((c) => c.name === p2Reserve.name);
  await page.evaluate((i) => window.__ptcg.pick([i]), reserveIndex);
  const emptied = await eventually(page, () => window.__ptcg.zone('self', 'active').count === 0, 10000);
  T('8. Penny put the reserve into the hand: p2\'s Active Spot is empty, two fighters remain', Boolean(emptied), JSON.stringify({ pennyPick, rejections: await rejections(page) }));

  // A fighter attacks from its card focus; the target pick opens on the mat with Cancel.
  const attacker = p2Fighters[0];
  const p1Fighters = await rootsIn(page, 'opp', 'bench');
  const openAttack = async () => {
    await sceneSettled(page);
    await tapOwnCard(page, attacker.id);
    await page.locator('.card-focus .tcgl-opt--attack.tcgl-opt--usable').first().waitFor({ state: 'visible', timeout: 10000 });
    const before = await cmdCount(page);
    // A real click at the row (as a player clicks it). Not locator.click: its post-click wait
    // outlasts the renderer's busy frames under SwiftShader once the focus closes (the inspector
    // spec hits the same timeout on a normal board).
    const row = await page.locator('.card-focus .tcgl-opt--attack.tcgl-opt--usable').first().boundingBox();
    await page.mouse.click(row.x + row.width / 2, row.y + row.height / 2);
    return before;
  };
  // The sidebox Attack button: no clicked card, so the focus card comes from the renderer's registry.
  const pressAttackButton = async () => {
    await sceneSettled(page);
    await page.evaluate(() => document.getElementById('attackButton').click());
    const opened = await eventually(
      page,
      () => {
        const focus = document.querySelector('.card-focus');
        return focus ? focus.querySelectorAll('.tcgl-opt--attack').length : null;
      },
      10000
    );
    const sent = (await rejections(page)).length;
    await page.evaluate(async () => (await import('/src/setup/rules/card-focus.mjs')).closeCardFocus({ immediate: true }));
    return { opened, sent };
  };

  let before = await cmdCount(page);
  const swappedButton = await pressAttackButton();
  T(
    '8b. the sidebox Attack button opens a fighter\'s card focus with its attacks, and sends no attack by itself',
    Boolean(swappedButton.opened) && !(await cmdsSince(page, before)).some((cmd) => cmd.type === 'attack'),
    JSON.stringify(swappedButton)
  );
  before = await openAttack();
  const targetPick = await waitFor(page, () => {
    const state = window.__ptcg.picker();
    return state.open && state.type === 'matPick' ? state : null;
  }, 15000);
  const attackCmd = (await cmdsSince(page, before)).find((cmd) => cmd.type === 'attack');
  T('9. a Bench-row fighter\'s card focus attacks, naming it (attackerInstanceId)', attackCmd?.payload?.attackerInstanceId === attacker.id, JSON.stringify(attackCmd));
  T(
    '10. the target pick renders on the mat: "Choose the Pokémon to attack", the opponent\'s two fighters',
    targetPick.title === 'Choose the Pokémon to attack' && targetPick.candidates.length === 2 &&
      targetPick.candidates.every((c) => p1Fighters.some((f) => f.name === c.name)),
    JSON.stringify(targetPick)
  );
  const cancelShown = await page.locator('.mat-pick-banner .mat-pick-cancel').isVisible();
  await page.locator('.mat-pick-banner .mat-pick-cancel').click();
  const declined = await eventually(page, () => !window.__ptcg.picker().open && window.__ptcg.rulesState.turnPlayer === 'self', 10000);
  const untouched = (await rootsIn(page, 'opp', 'bench')).every((f) => f.damage === 0);
  T('11. Cancel declines: the attack never happened and it is still p2\'s turn', cancelShown && Boolean(declined) && untouched);

  before = await openAttack();
  await waitFor(page, () => window.__ptcg.picker().type === 'matPick', 15000);
  const target = (await page.evaluate(() => window.__ptcg.picker().candidates[0].name));
  await page.evaluate(() => window.__ptcg.pick([0]));
  const hit = await eventually(page, async (name) => {
    const { getAuthoritativeZoneArray } = await import('/src/setup/netcode/apply-view.js');
    const card = getAuthoritativeZoneArray('them', 'bench').find((c) => c.name === name && c.attachedTo == null);
    return card && (card.damage ?? 0) > 0 ? card.damage : null;
  }, 15000, target);
  T('12. the picked fighter took the damage', Boolean(hit), JSON.stringify({ target, hit, rejections: await rejections(page) }));

  // Turn 3 (p1 near): Energy on a fighter, then the fighter dragged onto the Active Spot retreats.
  await waitFor(page, () => window.__ptcg.rulesState.turnPlayer === 'opp', 20000);
  await flipTo(page, 'p1');
  await waitFor(page, () => window.__ptcg.rulesState.turnPlayer === 'self', 15000);
  const p1Reserve = (await rootsIn(page, 'self', 'active'))[0];
  const retreater = (await rootsIn(page, 'self', 'bench'))[0];
  const attach = await page.evaluate(async (id) => {
    const option = (await window.__ptcg.options('self')).find((o) => o.kind === 'attach' && o.targetInstanceId === id);
    return option ? window.__ptcg.act(option) : { ok: false, error: 'no attach option' };
  }, retreater.id);
  await waitFor(page, (id) => {
    const card = window.__ptcg.observe().self.bench.find((c) => c.instanceId === id);
    return card?.attachedEnergy?.length === 1;
  }, 10000, retreater.id);
  T('13. turn 3: an Energy went onto a fighter', attach?.ok === true, JSON.stringify(attach));
  await sceneSettled(page);
  const rects = await cardRects(page);
  before = await cmdCount(page);
  await dragCard(page, centreOf(rects[retreater.id]), centreOf(rects[p1Reserve.id]));
  const retreated = await eventually(page, ([fighter, reserve]) => {
    const active = window.__ptcg.observe().self.active;
    const bench = window.__ptcg.observe().self.bench.map((c) => c.instanceId);
    return active?.instanceId === fighter && bench.includes(reserve);
  }, 12000, [retreater.id, p1Reserve.id]);
  const retreatCmd = (await cmdsSince(page, before)).find((cmd) => cmd.type === 'retreat');
  T(
    '14. dragging the fighter onto the Active Spot sends retreat naming it and the reserve',
    retreatCmd?.payload?.ownActiveId === retreater.id && retreatCmd?.payload?.benchInstanceId === p1Reserve.id,
    JSON.stringify(retreatCmd)
  );
  T('15. … and they exchanged places: the fighter in the Active Spot, the reserve on the Bench row', Boolean(retreated), JSON.stringify(await rejections(page)));

  // Another Stadium replaces Distortion World: p2's Active Spot is empty with two on its Bench.
  await playFromHand(page, OTHER_STADIUM, 'stadium', 'self');
  const unswapped = await eventually(page, async () => {
    const { isZoneSwapped } = await import('/src/setup/netcode/apply-view.js');
    return !isZoneSwapped('self') && !isZoneSwapped('opp');
  }, 10000);
  T('16. the Stadium is replaced and the roles are back', Boolean(unswapped));
  const promote = await eventually(page, () => {
    const state = window.__ptcg.picker();
    return state.open && state.type === 'matPick' ? state : null;
  }, 15000);
  T(
    '17. p2 — not the turn player — gets the promotion prompt on the mat for its two Pokémon',
    /Active Spot is empty/.test(promote?.title || '') && promote?.candidates?.length === 2 && (await turnPlayerSeat()) === 'p1',
    JSON.stringify(promote)
  );
  if (promote) {
    await page.evaluate(() => window.__ptcg.pick([0]));
    const promoted = await eventually(page, () => window.__ptcg.zone('opp', 'active').count === 1, 10000);
    T('18. the pick moves one into p2\'s Active Spot', Boolean(promoted));
  }
  // Normal board again (p1 near, its turn): the same button opens the Active Pokémon's focus.
  before = await cmdCount(page);
  const normalButton = await pressAttackButton();
  T(
    '18b. on a normal board the sidebox Attack button opens the Active Pokémon\'s card focus, and sends no attack by itself',
    Boolean(normalButton.opened) && !(await cmdsSince(page, before)).some((cmd) => cmd.type === 'attack'),
    JSON.stringify(normalButton)
  );
  T('19. no command was rejected', (await rejections(page)).length === 0, JSON.stringify(await rejections(page)));
} catch (err) {
  failed += 1;
  console.log('TEST ERROR:', err.message);
} finally {
  await browser?.close();
  server.child?.kill('SIGTERM');
}

console.log(failed ? `FAILED (${failed})` : 'ALL PASS');
process.exit(failed ? 1 : 0);
