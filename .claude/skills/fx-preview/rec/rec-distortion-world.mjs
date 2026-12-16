// Design 094 slice 8: Distortion World's board, the swapped-zones cue and its scenes, as a game shows
// them: both players' zones filled with Homebrew card art, then
//   01-before       no Stadium (the mat)
//   02-board        Distortion World in play, roles not yet flipped (its board alone)
//   on-<ms>         the world inverting (both sides' roles flip), frozen at each ms of its scene
//   03-swapped      the settled swapped board (DPR as set), plus 03-swapped-tcgl (the other camera)
//   off-<ms>        the release (roles flip back), frozen at each ms
//   04-after        the Stadium gone, the mat again
// The views go through the real applyView with the production advisory hooks, so the FX queue, the
// hold and the cue run as in a game. The flip is pushed on its own view once the board has revealed,
// so its scene is shot by itself; the scene clock is frozen and stepped through it.
//
// usage: PORT=4417 node server/server.js   (worktree server; e2e bridge armed)
//        node .claude/skills/fx-preview/rec/rec-distortion-world.mjs
// env:   BASE_URL (default http://localhost:4417), OUT (default out/fx-preview/distortion-world),
//        W=1440 H=810 DPR=2, ON=0,90,…  OFF=0,120,…  (scene ms), PRESET=tilt12|tcgl (first camera),
//        CHROMIUM / CHROMIUM_PATH, SIO_JS (cloud container: see SKILL.md)
import { chromium } from 'playwright';
import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { launchOptions, openBoard } from '../board-mode.mjs';

const {
  BASE_URL = 'http://localhost:4417',
  OUT = 'out/fx-preview/distortion-world',
  W = '1440',
  H = '810',
  DPR = '2',
  PRESET = 'tilt12',
  SIO_JS,
} = process.env;
const ON = (process.env.ON ?? '0,90,300,410,520,620,740,860,1000').split(',').map(Number);
const OFF = (process.env.OFF ?? '0,100,200,300,400,480').split(',').map(Number);
const READY_MS = 120000;
const FRAME_SETTLE_MS = Number(process.env.FRAME_SETTLE_MS ?? 1800);
mkdirSync(OUT, { recursive: true });

const art = (number) => `/src/assets/custom-sets/customhb/${number}/high.webp`;
const STADIUM = {
  instanceId: 999,
  id: 'e2e-Far-distortion',
  set: 'e2e',
  number: '301',
  name: 'Distortion World',
  src: art('195'),
  supertype: 'Trainer',
  subtypes: ['Stadium'],
  types: [],
  rarity: 'Uncommon',
  ownerId: 'p2',
};

/** A full board: Active and five / four Bench a side, hands, prizes, piles. */
function boardState() {
  let id = 1000;
  const pokemon = (number, name, types, stage = 'Basic') => ({
    instanceId: (id += 1),
    name,
    src: art(number),
    supertype: 'Pokémon',
    subtypes: [stage],
    types,
    rarity: 'Common',
    hp: '120',
  });
  const trainer = (number, name, kind) => ({ instanceId: (id += 1), name, src: art(number), supertype: 'Trainer', subtypes: [kind], types: [], rarity: 'Uncommon' });
  const hidden = (count) => Array.from({ length: count }, () => ({ instanceId: (id += 1) }));
  return {
    self: {
      active: [pokemon('086', 'Blacephalon', ['Fire'])],
      bench: [
        pokemon('019', 'Thwackey', ['Grass'], 'Stage 1'),
        pokemon('041', 'Garchomp', ['Dragon'], 'Stage 2'),
        pokemon('104', 'Ralts', ['Psychic']),
        pokemon('202', 'Alolan Sandshrew', ['Water']),
        pokemon('224', 'Kubfu', ['Fighting']),
      ],
      hand: [trainer('028', 'Net Ball', 'Item'), trainer('046', 'Lance', 'Supporter'), pokemon('001', 'Weedle', ['Grass']), pokemon('122', 'Dreepy', ['Dragon'])],
      prizes: hidden(6),
      deck: 30,
      discard: [trainer('047', "N's Resolve", 'Supporter')],
    },
    opp: {
      active: [pokemon('140', 'Hisuian Samurott', ['Darkness'], 'Stage 2')],
      bench: [pokemon('149', 'Lairon', ['Metal'], 'Stage 1'), pokemon('068', 'Gastly', ['Darkness']), pokemon('233', 'Onix', ['Fighting']), pokemon('131', 'Tapu Lele', ['Psychic'])],
      hand: hidden(6),
      prizes: hidden(5),
      deck: 26,
      discard: [pokemon('158', 'Bisharp', ['Metal'], 'Stage 1')],
    },
  };
}

/** Applies a view (with or without the Stadium, with these roles) and its events, as a game does. */
async function push(page, { stadium, roles, events = [], version }) {
  await page.evaluate(
    async ([state, stadiumCard, zoneRoles, batch, stateVersion]) => {
      const { applyView } = await import('/src/setup/netcode/apply-view.js');
      const { handleBeforeApply, handleAdvisoryEvent } = await import('/src/setup/netcode/advisory-animations.js');
      const zones = (z = {}) => ({
        active: z.active ?? [],
        bench: z.bench ?? [],
        hand: z.hand ?? [],
        deck: { count: z.deck ?? 30 },
        prizes: z.prizes ?? [],
        discard: z.discard ?? [],
        lostZone: z.lostZone ?? [],
        board: z.board ?? [],
      });
      applyView(
        {
          stateVersion,
          you: { playerId: 'p1', zones: zones(state.self) },
          them: { playerId: 'p2', zones: zones(state.opp) },
          ...(stadiumCard ? { stadium: stadiumCard } : {}),
          ...(zoneRoles ? { zoneRoles } : {}),
        },
        batch,
        { onBeforeApply: handleBeforeApply, onAdvisoryEvent: handleAdvisoryEvent }
      );
    },
    [boardState(), stadium ? STADIUM : null, roles, events, version]
  );
}

/** True once the Distortion World board's group shows with its reveal ended (or gone, `gone`). */
async function boardState3d(gone) {
  const { getBoardScene } = await import('/src/setup/board3d/board3d.js');
  const holder = getBoardScene()?.inspect().scene.getObjectByName('board3d-stadium-env-distortion-world');
  if (gone) return !holder?.visible;
  if (!holder?.visible) return false;
  const material = holder.children.find((child) => child.material?.uniforms?.uReveal)?.material;
  return Boolean(material) && material.uniforms.uReveal.value >= 1 && material.uniforms.uExit.value <= 0;
}

/**
 * Applies a flip with every clock frozen (the FX queue runs on timers, so its plans still start), waits
 * for the cue's scene to start and returns when it started (scene ms); the scene stays at its first pose.
 */
async function pushFrozen(page, view) {
  await page.evaluate(() => window.__fxBoard.pauseAll());
  await push(page, view);
  await page.waitForFunction(
    async () => {
      const { getBoardScene } = await import('/src/setup/board3d/board3d.js');
      const state = getBoardScene()?.zoneRoleCue()?.state;
      return Boolean(state?.self?.transition || state?.opp?.transition);
    },
    null,
    { timeout: READY_MS, polling: 50 }
  );
  return page.evaluate(async () => {
    const { getBoardScene } = await import('/src/setup/board3d/board3d.js');
    const state = getBoardScene().zoneRoleCue().state;
    return (state.self.transition ?? state.opp.transition).startedAt;
  });
}

/** Sets the frozen scene clock to `ms` and gives the board time to draw it. */
async function sceneAt(page, ms) {
  await page.evaluate(async (time) => {
    const clock = document.getAnimations().find((animation) => animation.effect?.target?.id === 'board3dCanvas');
    clock.currentTime = time;
    const { getBoardScene } = await import('/src/setup/board3d/board3d.js');
    getBoardScene().invalidate();
  }, ms);
  await page.waitForTimeout(FRAME_SETTLE_MS);
}

const shot = async (page, name) => {
  const file = path.join(OUT, `${name}.png`);
  await page.screenshot({ path: file, timeout: 240000 });
  console.log(`${name} -> ${file}`);
  return file;
};

const resume = (page) => page.evaluate(() => document.getAnimations().forEach((animation) => animation.play()));

const browser = await chromium.launch(launchOptions());
const page = await browser.newPage({ viewport: { width: Number(W), height: Number(H) }, deviceScaleFactor: Number(DPR) });
page.on('pageerror', (error) => console.log(`  pageerror ${error.message}`));
page.on('console', (message) => {
  if (message.type() !== 'warning' && message.type() !== 'error') return;
  const text = message.text();
  if (/stadium|shader|WebGL|GL_|mat-fx|zone/i.test(text) && !/PCFSoftShadowMap|KHR_parallel/.test(text)) console.log(`  ${message.type()} ${text.slice(0, 300)}`);
});
if (SIO_JS) await page.route('https://cdn.socket.io/**', (r) => r.fulfill({ path: SIO_JS, contentType: 'application/javascript' }));
await page.route('https://static.cloudflareinsights.com/**', (r) => r.abort());
await page.addInitScript((preset) => {
  localStorage.setItem('ptcg-camera-preset', preset);
  localStorage.removeItem('ptcg-stadium-env');
  localStorage.removeItem('ptcg-stadium-boards-off');
  localStorage.removeItem('ptcg-reduce-motion');
}, PRESET);
const started = Date.now();
await openBoard(page, BASE_URL);
await push(page, { stadium: false, roles: null, version: 901 });
await page.waitForTimeout(4000);
await shot(page, '01-before');

await push(page, { stadium: true, roles: null, version: 902 });
await page.waitForFunction(boardState3d, false, { timeout: READY_MS, polling: 500 });
await page.waitForTimeout(2500);
await shot(page, '02-board');
console.log(`board shown after ${((Date.now() - started) / 1000).toFixed(1)} s`);

// The world inverts for both players.
const flipOn = [true, true].map((swapped, k) => ({ type: 'zoneRolesChanged', playerId: k ? 'p2' : 'p1', swapped, source: 999 }));
const onAt = await pushFrozen(page, { stadium: true, roles: { p1: true, p2: true }, events: flipOn, version: 903 });
const onFiles = [];
for (const ms of ON) {
  await sceneAt(page, onAt + ms);
  onFiles.push(await shot(page, `on-${String(ms).padStart(4, '0')}`));
}
await sceneAt(page, onAt + 1400);
await shot(page, '03-swapped');
await resume(page);
await page.evaluate(async () => {
  const { setCameraPreset } = await import('/src/setup/image-logic/fx-settings.js');
  setCameraPreset('tcgl');
});
await page.waitForTimeout(4000);
await shot(page, '03-swapped-tcgl');
await page.evaluate(async (preset) => {
  const { setCameraPreset } = await import('/src/setup/image-logic/fx-settings.js');
  setCameraPreset(preset);
}, PRESET);
await page.waitForTimeout(3000);

// The world rights itself (the Stadium still in play, so the release is shot alone), then it leaves.
const flipOff = [false, false].map((swapped, k) => ({ type: 'zoneRolesChanged', playerId: k ? 'p2' : 'p1', swapped, source: null }));
const offAt = await pushFrozen(page, { stadium: true, roles: null, events: flipOff, version: 904 });
const offFiles = [];
for (const ms of OFF) {
  await sceneAt(page, offAt + ms);
  offFiles.push(await shot(page, `off-${String(ms).padStart(4, '0')}`));
}
await resume(page);
await push(page, { stadium: false, roles: null, version: 905 });
await page.waitForFunction(boardState3d, true, { timeout: READY_MS, polling: 500 });
await page.waitForTimeout(2500);
await shot(page, '04-after');
await browser.close();

// Frame strips: each scene's frames side by side, cropped to the play area, labelled with their ms.
for (const [name, files] of [['strip-on', onFiles], ['strip-off', offFiles]]) {
  const sheet = path.join(OUT, `${name}.png`);
  execFileSync('montage', [
    ...files.flatMap((file) => ['-label', path.basename(file, '.png'), file]),
    '-tile', `${Math.min(files.length, 3)}x`, '-geometry', '960x540+4+4', '-pointsize', '22', sheet,
  ]);
  console.log(`${name} -> ${sheet}`);
}
console.log(`done in ${((Date.now() - started) / 1000).toFixed(1)} s`);
