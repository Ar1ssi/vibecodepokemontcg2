---
name: fx-preview
description: Host the app in e2e mode and capture screenshots/frame strips of board visual effects (Tera/Mega entry animations, Tera crystal skin, holo foil) without playing a real game, and record the Build & Battle unboxing scene in the builder tab. Use when changing anything under client/src/setup/netcode/mat-fx/, mat CSS, or the unboxing scene and you need to see the result.
---

# Previewing board effects in e2e mode

Unit tests prove the maths; only a screenshot proves an effect *looks* right. This is the
fast loop: host locally, open `/?e2e=1` in Playwright, fake the board state, fire the effect,
freeze time, screenshot.

## 1. Host in e2e mode

From the worktree root (each worktree needs its own `pnpm install` the first time):

```powershell
pnpm install
$env:PORT = 4000; pnpm start          # PowerShell
# PORT=4000 pnpm start                # bash
```

- The `?e2e=1` bridge (`window.__ptcg`) arms whenever `NODE_ENV` is not `production`
  (`server/server.js`, `E2E_ENABLED`). Leave `NODE_ENV` unset, or set `PTCG_E2E=1`.
  The startup log line says `e2e bridge: ARMED`.
- Open `http://localhost:4000/?e2e=1`. The page is ready when `window.__ptcg.ready === true`.
- Running two worktrees at once? Give each its own `PORT` and pass it as `BASE_URL`.
- Stop the server by its PID. `pkill -f "server/server.js"` also matches, and kills, the
  shell running that pkill.

## 2. One-time Playwright setup

Playwright is a devDependency. Install its browser once per machine:
`pnpm exec playwright install chromium`. In the cloud container, skip this and set
`CHROMIUM=/opt/pw-browsers/chromium`.

## 3. Capture

Both scripts need `CARD_IMG`: a local PNG/JPG of any card face, or a card image URL. Write
output under `.agent/scratch/`, which is not committed.

**Entry animations** (the Tera, Mega and Gigantamax scenes: mat-fx/entry.js draws tera-crystal.mjs,
mega-orb.mjs, mega-vortex.mjs and gmax-entry.mjs on canvas stages through the stage-post.js bloom pass;
the Mega hex field is DOM/CSS; the Gigantamax card's swell is its own mesh, driven on the scene clock):

```powershell
$env:CARD_IMG = "C:\path\to\card.png"; $env:TYPE = "Fire"
node .claude/skills/fx-preview/capture-entry.mjs tera .agent/scratch/tera-fire 100 3000
node .claude/skills/fx-preview/capture-entry.mjs mega .agent/scratch/mega 100 3200
node .claude/skills/fx-preview/capture-entry.mjs gmax .agent/scratch/gmax 100 3200
```

The script puts a real Tera / Mega / VMAX card in the Active Spot, plays its entry on a frozen clock (the
scene's and the entry's own animations) and writes `t<ms>.png` every `stepMs` over `durationMs`,
cropped round the card at 2× density (`PAD` card heights each side, default 1.7; the scenes reach ~3.5).
`TIMES=0,400,1300,…` shoots chosen times instead, `SIDE=opp` the far seat, `GPU=1` runs on the
machine's own GPU (seconds instead of minutes; judge final frames on SwiftShader too). Read a
handful of them (the Read tool shows images), or tile them into one sheet with ffmpeg `tile`.
The burst is at 2490 ms (Tera, the card shows at 2640) / 1600 ms (Mega, the vortex runs to ~3100) /
1472 ms (Gigantamax: giant from ~1600, back in its slot at 2944, clouds gone at 3200).

**Persistent board looks** (Tera crystal skin, anything drawn from card state):

```powershell
node .claude/skills/fx-preview/capture-board.mjs .agent/scratch/skin
```

It writes `<prefix>-board.png` (active and bench, cropped) and `<prefix>-full.png`.

**Which board.** Every capture and `rec/` script below runs on the three.js board (design 074); there is no
board-selection env var. The browser needs WebGL2 (the scripts launch it on SwiftShader).
`board-mode.mjs` holds the launch options and the page-side `window.__fxBoard`
helpers (`zoneRect`, `pauseAll`, `stepTo`, `pushView`, `imageOf`); `window.__ptcg.cardRect(id)` and
`boardMode()` are the e2e API. `CHROMIUM_PATH` works wherever `CHROMIUM` does; `CARD_DIR` (a folder of
PNGs named like the card images) or `CARD_IMG` serve `images.pokemontcg.io` art offline. SwiftShader draws a
few frames a second: the 3D pages are slower, and frame-time probes (`rec-move`) read that, not the game.

## How it works (adapt it for new effects)

- **Fake state.** `import('/src/setup/netcode/apply-view.js')` then
  `applyView(view, [], {})` with
  `{stateVersion, you:{playerId, zones:{active,bench,hand}}, them:{…}}`. Cards need
  `instanceId, name, src, supertype, subtypes, types, rarity, hp`. Subtypes drive the
  effects: `'Tera'` gives the crystal skin and entry, `'MEGA'` gives the Mega entry, `'VMAX'` the Gigantamax one. This is the
  same path a server view takes, so what renders is real.
- **Board DOM** lives in the board mirror's open shadow roots
  (`document.getElementById('selfBoard').shadowRoot` holds `#active` and `#bench`);
  `window.__fxBoard.root(side)` returns the root and `__fxBoard.zoneRect(side, id)` the zone's
  page-space rect. `visualRectOf` (`/src/setup/board3d/board-rects.js`) gives the page-space rect of a
  mirror element.
- **Entry effects** are `playSignatureEntry(kind, instanceId, card)` from
  `/src/setup/netcode/mat-fx/entry.js`. The card must be on the board (push a view first): the
  scene draws round its mesh. Call it directly; there is no need to drive an evolution through
  the rules engine.
- **Freeze time.** Pause every `document.getAnimations()` (or the mirror root's, for
  on-board CSS animations). Set `currentTime = t` and wait two `requestAnimationFrame`s,
  then screenshot. This gives deterministic frames regardless of machine speed. Canvas-drawn
  effects are driven by the same animation clock. Long teardown timers (≥1.5 s) are stubbed
  out so the overlay stays up while time is stepped.
- **Holo foil** is a scene material fed by the TCG Live foil manifest (`tcgl-foil-store.js`);
  fabricated cards have no entry, so `capture-board.mjs` shows the Tera skins only.
- **Offline sandbox?** If `cdn.socket.io` is blocked, set `SIO_JS` to a local copy of
  `socket.io.min.js`; the scripts route the CDN request to it.

## Video recordings of whole scenes (`rec/`)

Frames prove a pose; a video proves pacing. `rec/rec-<effect>.mjs` records one scene on the e2e
board to `out/<effect>*.webm` (Playwright video, 1280×720): `evolve`, `ko`, `discard`, `opp-play`,
`draw`, `prize` (designs 041–045). Each imports the effect module straight from `/src/...` and
fakes only the card rects, so it needs no game state. Start a worktree server on :4100 first
(`PORT=4100 pnpm start`; the primary's :4000 may be running other code), then
`node .claude/skills/fx-preview/rec/rec-evolve.mjs`. New effect → copy the closest script.
Frame sheets from a video: ffmpeg (winget `Gyan.FFmpeg`).

`rec/rec-deck-reveal.mjs` (design 059) goes one step further: it pushes server-shaped views and
events through the real `applyView` with the production advisory hooks, so planning, queueing, hand
hiding and the scene all run as in a game. It prints each flight's start / spot / landing next to the
real hand card, writes frames, a video and frozen-time strips (`strip-self.png`, `strip-opp.png`) to
`.agent/scratch/deck-reveal/`. In the cloud container: `CHROMIUM=/opt/pw-browsers/chromium` and
`SIO_JS=<node_modules/.pnpm/socket.io@*/node_modules/socket.io/client-dist/socket.io.min.js>`.

## The seven rubric frames (vfx-design skill)

`rec/seven-frames.mjs` renders one move spec at the vfx-design skill's seven beats (rest ·
anticipation · travel · contact · contact + 120 ms · dissipation · settle) on a frozen scene clock,
cropped to the two cards at 2× density, to `.agent/scratch/vfx-frames/<move>/`; `SIDE=opp` is the
far seat, the game's 3D hit contact plays at contact (`NOHIT=1` leaves it out), `CARD_IMG=<png|webp>` puts art on the cards when
images.pokemontcg.io is blocked (a `client/src/assets/custom-sets/*/NNN/high.webp` works).
`rec/seven-sheet.sh <dir> ours <reference-row.png>` labels, tiles and stacks them under a reference
row for scoring. Use this, not `rec-move`, to judge a beat: SwiftShader records about one frame a
second, so a real-time video of a 1.6 s scene holds two states.

Design 089 added two frozen-clock recorders in the same folder. `rec/rec-move-strip.mjs` shoots many
moves in one page, six times each (`MOVES=a,b,sig:c`, `TIMES`, `SIDE`, `DPR=2`), to compare moves with
one another: `.agent/scratch/move-strip/`. `rec/rec-board-fx.mjs` shoots the board's non-attack
effects (`ONLY=block,heal,shuffle,prize-claim,status-burned,turn-banner,…`; the list is its `SHOTS`
table): `.agent/scratch/board-fx/`. The order of what plays when is asserted by
`PTCG_URL=http://localhost:4100 node scripts/e2e/fx-sequence-test.mjs` (sections A–G).

## Attack impact prefabs (design 068, WebGL)

TCG Live's impact prefabs draw on a WebGL2 canvas, so both recorders launch Chromium on
SwiftShader. Worktree server on :4100 first.

- `rec/rec-attack-impact.mjs` — contact sheets from the lab page
  (`/src/dev/attack-fx-lab.html?sheet=1`): one card per time, each effect frozen there, to
  `.agent/scratch/impact/<type>-<variant>.png`. `TYPES=fire,water`, `VARIANT=Large_C`,
  `TIMES=0.05,0.2`, `LIGHT=1` (light table), `FAR=1` (far seat). Exit 1 on a shader or page error.
- `rec/rec-attack-hit.mjs` — one real attack through combat.js on the e2e board: banner, move
  scene, hits on the impact queue. `BENCH=1` adds a Bench hit, `SIDE=opp` swaps the attacker,
  `WEBGL=0` checks the fallback to the DOM hit dressing. Frames to `.agent/scratch/attack-hit/`.
- By hand: open `/src/dev/attack-fx-lab.html`, pick a type and size, scrub the time slider.

## Stadium boards (design 077/080, `rec/rec-stadium-boards.mjs`)

Stills of every Stadium board as a game shows it: both players' zones filled with Homebrew card art,
the board's Stadium in play (the view picks the board, as in a game), each camera preset, 1920x1080.
One page per board; the first preset is set before the page loads, later presets switch in place (the
board's programs stay compiled, which is most of a still's time on SwiftShader: ~2-4 min a board).

```bash
PORT=4100 pnpm start &
SIO_JS=<node_modules/.pnpm/socket.io@*/node_modules/socket.io/client-dist/socket.io.min.js> \
  BOARDS=scorched-earth,levincia PRESETS=tilt12,tcgl OUT=.agent/scratch/stadium-boards \
  node .claude/skills/fx-preview/rec/rec-stadium-boards.mjs
```

- `<OUT>/<board>-<preset>.png`, plus `sheet-<preset>.png` (ImageMagick `montage`) when there are several.
- `EMPTY=1` shows the bare board. Shader errors and stadium warnings print as they happen.
- Judge playability on the stills: the cards' borders against the ground, nothing bright or busy beside a
  card, nothing over one (design 080 § Rules).

## The Stadium kit's asset gallery (designs 081, 082, `rec/rec-stadium-kit.mjs`)

Every kit asset (`stadium-kit-assets.mjs`) in the kit's light, drawn the way a board's plate draws it,
on ground painted with the BDSP ground kit (`stadium-env-ground.mjs`: a clover meadow, a fringed dirt
path, a flagstone plaza, a sand strip running wet into a pond), beside two cards for scale. No app
server: the script serves the repo root itself. Use it for asset, leaf, light or ground work before
looking at a board.

```bash
OUT=.agent/scratch/kit-gallery.png QUERY='zoom=2.6&cx=-380&cy=250&mood=night' \
  node .claude/skills/fx-preview/rec/rec-stadium-kit.mjs
```

- QUERY: `mood` (a MOODS key), `zoom`, `cx`/`cy` (where the camera looks), `tilt`, `t` (the clock), `grass` (#hex).
- The gallery draws no tilt-shift: the plate's focus blur lives in the board's composite (TILT_SHIFT).
- Exits non-zero on a shader or page error.

## Builder tab: the Build & Battle unboxing (`rec/rec-unboxing.mjs`)

The unboxing scene (design 052) lives in the builder tab, not on the board, so its recorder drives
the real page: `/build-and-battle?seed=<SEED>&e2e=1`, a fresh box (it clears
`ptcg-sim.build-battle.v1` from localStorage), then scripted clicks on the scene's own buttons
(`.bb-box__wrap`, `.bb-box__open`, `.bb-deck`, `.bb-pack__top`, `.bb-stack`, "Reveal all"; a
scripted click has `detail === 0`, which the tear buttons accept) plus one real pointer drag on
the wrap and the first pack.

```bash
PORT=4100 pnpm start &                     # worktree server
node .claude/skills/fx-preview/rec/rec-unboxing.mjs            # SEED=42 by default
SEED=18 node .claude/skills/fx-preview/rec/rec-unboxing.mjs    # seed 18 holds a tier-3 hit (SIR/MHR)
BOX=team-up node .claude/skills/fx-preview/rec/rec-unboxing.mjs # any catalog box (design 054); files get -<box>
```

- Pass 1 records the whole box at real speed to `out/unboxing.webm` (`out/unboxing-<seed>.webm`
  for other seeds) and prints PASS/FAIL for design 052 rows 4 (reload with 3 of 10 revealed),
  13 (fan ids equal `session.packs`, which never changes), 14 (no card face toward the camera
  before the flip midpoint) and the foil family of every fanned card. Exit code 1 on any FAIL.
- Pass 2 (skip with `STRIPS=0`) freezes each beat's animations at start / peak / settle and writes
  `.agent/scratch/unboxing[-<seed>]/<beat>-{start,peak,settle}.png` for `tear`, `lid`, `promo`,
  `pack-tear`, `flip-t0`, `flip-hit-t<tier>` (the box's best card) and `collapse`. A chained phase
  (promo after the unwrap, collapse after the last card) is timed from its own animation's start.
- Pass 3 shoots `phone-390.png` mid-pack and checks row 16 (no horizontal scroll).
- 3D packs (design 055): Chromium launches with `--use-angle=swiftshader --enable-unsafe-swiftshader
  --ignore-gpu-blocklist`, so WebGL runs headless. Pass 1 also checks the spread draws in WebGL
  (`#bbUnboxing[data-render='3d']`), a reload at the spread returns to it, and the pocket hand-off
  leaves the canvas empty (a screenshot with the `.bb-gl` canvas hidden is byte-identical). The
  WebGL clock is `requestAnimationFrame`, which the WAAPI seeks of pass 2 cannot freeze, so in 3D
  pass 2 shoots `fly-3d-landed.png` instead of the fly/cut strips, and pass 4 installs Playwright's
  fake clock (`page.clock.install()`, `pauseAt`, `runFor`) and writes `rip3d-{spread,peel-30,rip,
  strip-flight,cards-rising,handoff-before,handoff-after}.png` from a real drag. Pass 5 (always)
  checks reduced motion (no stage rAF loop at rest, the rip lands at once), 20 mount/unmount
  cycles (no leaked context), and a browser with `--disable-webgl` (the DOM scene).
- `CARD_IMG=<png|url>` serves one image for every card face (TCGdex, the Limitless promo
  host and images.pokemontcg.io). Use it where those hosts are blocked; without it a blocked face shows the card-back
  fallback and the foil layers have nothing to sit on. The card faces are then a stand-in: judge
  foil, flare and pacing from them, never the card art.

## Done means

Judge the effect from the frames, not the code. Check the key moments (start, peak, settle)
and the final resting state. Then run the unit tests next to the effect, e.g.
`node --test client/src/setup/netcode/mat-fx/`.
