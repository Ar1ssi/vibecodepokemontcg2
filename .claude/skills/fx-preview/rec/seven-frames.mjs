// vfx-design skill: the seven rubric frames of one move spec on a frozen scene clock (the parity
// renderer's method): rest · anticipation peak · travel · contact · contact + 120 ms · mid-dissipation
// · settle, each a PNG cropped to the two cards at 2× pixel density. SwiftShader draws about one
// frame a second, so a real-time recording holds too few states to judge; freezing the WAAPI scene
// clock and seeking it is the only way to see a chosen beat here.
// env: MOVE (spec id; default hydro-pump), SIGNATURE (signature spec id; overrides MOVE), MAX (Max /
//      G-Max spec id, design 092; overrides both), GPU=1 (the machine's own GPU: seconds, not minutes),
//      SIDE (self | opp: who attacks; opp = the far seat), SEED, NOHIT=1 (no hit contact: I324's 3D
//      contact plays at contact as in the game, AMOUNT damage, default 100), CONTACT=1 (frames round
//      the contact instead: −30, +30, +90, +180, +320, +500, +700 ms), BASE_URL (default http://localhost:4100), OUT (default .agent/scratch/vfx-frames/<move>[-opp]),
//      CHROMIUM / CHROMIUM_PATH, CARD_IMG / CARD_DIR (card art when images.pokemontcg.io is blocked),
//      SIO_JS (local socket.io.min.js when the CDN is).
// Pair with rec/seven-sheet.sh to label, tile and stack the frames under a reference row.
import { chromium } from 'playwright';
import { mkdirSync, writeFileSync } from 'node:fs';
import { chromiumPath, launchOptions, openBoard } from '../board-mode.mjs';

const { MOVE = 'hydro-pump', SIGNATURE, MAX, GPU, BASE_URL = 'http://localhost:4100', SEED = '7', NOHIT, AMOUNT = '100', CONTACT, SIDE = 'self', SIO_JS } = process.env;
const MOVE_ID = MAX || SIGNATURE || MOVE;
const KIND = MAX ? 'max' : SIGNATURE ? 'sig' : 'move';
const OUT = process.env.OUT || `.agent/scratch/vfx-frames/${MAX ? `max-${MAX}` : SIGNATURE ? `signature-${SIGNATURE}` : MOVE}${SIDE === 'opp' ? '-opp' : ''}`;
mkdirSync(OUT, { recursive: true });

const launch = GPU === '1'
  ? { ...(chromiumPath() ? { executablePath: chromiumPath() } : {}), args: ['--use-angle=d3d11', '--ignore-gpu-blocklist', '--enable-gpu'] }
  : launchOptions();
const browser = await chromium.launch(launch);
const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 });
const errors = [];
page.on('pageerror', (e) => errors.push(`pageerror ${e.message}`));
page.on('console', (m) => m.type() === 'error' && errors.push(`console ${m.text()}`));
if (SIO_JS) await page.route('https://cdn.socket.io/**', (r) => r.fulfill({ path: SIO_JS, contentType: 'application/javascript' }));
await page.route('https://static.cloudflareinsights.com/**', (r) => r.abort());
await openBoard(page, BASE_URL);

const info = await page.evaluate(async ([side]) => {
  const { applyView, getCardRegistry } = await import('/src/setup/netcode/apply-view.js');
  const { rectForInstance } = await import('/src/setup/image-logic/mat-fx.mjs');
  const card = (instanceId, name, src, types) => ({ instanceId, name, src, supertype: 'Pokémon', subtypes: ['Basic'], types, hp: '330', rarity: 'Double Rare' });
  applyView(
    {
      stateVersion: 99,
      you: { playerId: 'p1', zones: { active: [card(101, 'Charizard', 'https://images.pokemontcg.io/sv3pt5/6_hires.png', ['Fire'])], bench: [], hand: [] } },
      them: { playerId: 'p2', zones: { active: [card(201, 'Venusaur', 'https://images.pokemontcg.io/sv3pt5/3_hires.png', ['Grass'])], bench: [], hand: [] } },
    },
    [],
    {}
  );
  await new Promise((r) => setTimeout(r, 4000));
  const registry = getCardRegistry();
  const decode = (id) => registry.get(id)?.element?.decode?.().catch(() => undefined);
  await Promise.all([decode(101), decode(201)]);
  const { getBoardScene } = await import('/src/setup/board3d/board3d.js');
  const scene = getBoardScene();
  const clock = scene.inspect().canvas.getAnimations()[0];
  clock.pause();
  window.__sevenFrames = { scene, clock, now: scene.clock.now(), attackerId: side === 'opp' ? 201 : 101, defenderId: side === 'opp' ? 101 : 201 };
  return { attacker: rectForInstance(101, registry), defender: rectForInstance(201, registry) };
}, [SIDE]);

// Crop: both cards plus a card height around them (where the effect lives).
const pad = Math.max(info.attacker.height, info.defender.height) * 1.05;
const left = Math.max(0, Math.min(info.attacker.left, info.defender.left) - pad);
const top = Math.max(0, Math.min(info.attacker.top, info.defender.top) - pad);
const right = Math.min(1280, Math.max(info.attacker.left + info.attacker.width, info.defender.left + info.defender.width) + pad);
const bottom = Math.min(800, Math.max(info.attacker.top + info.attacker.height, info.defender.top + info.defender.height) + pad);
const clip = { x: Math.round(left), y: Math.round(top), width: Math.round(right - left), height: Math.round(bottom - top) };

const spec = await page.evaluate(
  async ([id, kind]) => {
    const { SPECS } = await import('/src/setup/netcode/mat-fx/moves/specs/index.mjs');
    const { SIGNATURE_SPECS } = await import('/src/setup/netcode/mat-fx/moves/signature/specs/index.mjs');
    const { MAX_SPECS } = await import('/src/setup/netcode/mat-fx/moves/max/specs/index.mjs');
    const s = (kind === 'max' ? MAX_SPECS : kind === 'sig' ? SIGNATURE_SPECS : SPECS)[id];
    return s ? { contactMs: s.contactMs, durationMs: s.durationMs } : null;
  },
  [MOVE_ID, KIND]
);
if (!spec) {
  console.log('no spec for', MOVE_ID);
  await browser.close();
  process.exit(1);
}
const c = spec.contactMs;
const d = spec.durationMs;
const CONTACT_BEATS = [-30, 30, 90, 180, 320, 500, 700];
const beats = CONTACT === '1' ? [['1-rest', -50], ...CONTACT_BEATS.map((dt, i) => [`${i + 2}-c${dt < 0 ? dt : `+${dt}`}`, c + dt])] : [
  ['1-rest', -50],
  ['2-anticipation', Math.round(0.55 * c)],
  ['3-travel', Math.max(1, c - 100)],
  ['4-contact', c],
  ['5-contact+120', c + 120],
  ['6-dissipation', Math.round((c + d) / 2)],
  ['7-settle', d + 300],
];

// The rest frame first, before the move exists on the scene.
await page.evaluate(() => {
  const p = window.__sevenFrames;
  p.start = p.now + 50;
  p.clock.currentTime = p.start - 50;
  p.scene.render();
});
await page.screenshot({ path: `${OUT}/${beats[0][0]}.png`, clip });

const played = await page.evaluate(
  async ([id, kind, seed, withHit, amount]) => {
    const { playMoveInScene } = await import('/src/setup/netcode/mat-fx/moves/scene-move-player.js');
    const { SPECS } = await import('/src/setup/netcode/mat-fx/moves/specs/index.mjs');
    const { SIGNATURE_SPECS } = await import('/src/setup/netcode/mat-fx/moves/signature/specs/index.mjs');
    const { MAX_SPECS } = await import('/src/setup/netcode/mat-fx/moves/max/specs/index.mjs');
    const select = await import('/src/setup/netcode/mat-fx/impact/impact-select.mjs');
    const { playHitInScene } = await import('/src/setup/netcode/mat-fx/hit-scene.js');
    const p = window.__sevenFrames;
    p.clock.currentTime = p.start;
    p.scene.render();
    const full = (kind === 'max' ? MAX_SPECS : kind === 'sig' ? SIGNATURE_SPECS : SPECS)[id];
    // As the game plays it: the spec without the contact dressing, and the hit's own contact
    // (combat.js damage → playHitInScene) when the scene announces its contact.
    p.contactMs = full.contactMs;
    p.hit = withHit
      ? () => playHitInScene({ scene: p.scene, cardId: p.defenderId, materialKey: p.strike?.contactMaterial, amount, direction: p.strike?.direction ?? -90, seed: 3 })
      : null;
    const spec = select.withoutImpactBeats(full);
    const impacts = { strikeIn: (_ms, ctx) => (p.strike = ctx) };
    return Boolean(playMoveInScene({ scene: p.scene, spec, attackerId: p.attackerId, defenderId: p.defenderId, seed: Number(seed), impacts }));
  },
  [MOVE_ID, KIND, SEED, NOHIT !== '1', Number(AMOUNT)]
);
if (!played) {
  console.log('FAILED to play', MOVE_ID);
  await browser.close();
  process.exit(1);
}
for (const [name, ms] of beats.slice(1)) {
  await page.evaluate((t) => {
    const p = window.__sevenFrames;
    p.clock.currentTime = p.start + t;
    if (p.hit && t >= p.contactMs) {
      // Started on the frozen scene clock at the contact, so later frames seek it with the move.
      p.clock.currentTime = p.start + p.contactMs;
      p.hit();
      p.hit = null;
      p.clock.currentTime = p.start + t;
    }
    p.scene.render();
  }, ms);
  await page.screenshot({ path: `${OUT}/${name}.png`, clip });
}
writeFileSync(`${OUT}/meta.json`, JSON.stringify({ move: MOVE_ID, side: SIDE, hit: NOHIT !== '1', amount: Number(AMOUNT), spec, beats, clip, rects: info, errors }, null, 1));
console.log('wrote', OUT, JSON.stringify({ beats: beats.map(([n, ms]) => `${n}@${ms}`), clip }));
if (errors.length) console.log('errors', errors.slice(0, 6));
await browser.close();
