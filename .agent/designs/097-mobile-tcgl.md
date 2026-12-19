# 097: Mobile play — TCG Live's phone battle screen, landscape and portrait
Status: building — slices 1–7 built on `feature/mobile-tcgl`; slice 7 (portrait) designed from the extraction (TCG Live's portrait scene is not in the PC build)
Date: 2026-12-20 · Session: mobile-tcgl (user present; "swarm this": parallel research, then parallel slice builders)

## Problem
The site is unplayable on a phone. At 844×390 (a phone held sideways) the HTML sidebox keeps the right quarter of the
screen, the End Turn bar overlaps it, the hand is cut off and labels are tiny; at 390×844 (upright) the sidebox is
squeezed to one-letter tabs and End Turn covers the board (captures: `.agent/scratch/mobile/shots/`). Nothing reacts to
touch the way a phone player expects (no hover, no long-press, the page pinch-zooms). The user wants the site to work
on phones by copying Pokémon TCG Live's phone battle screen, in both orientations, as TCG Live does.

## User picks (2026-12-20, binding)
- P1 Both orientations, like TCG Live: the layout follows the screen's shape (`GameManager.GetGameOrientation`:
  width/height ≥ 1 → landscape, else portrait). Build landscape first, then portrait; the portrait board's zone layout
  comes from TCG Live's portrait board (scene "Match"), not invented.
- P2 Phones and tablets only: desktop keeps today's board + right-hand sidebox.
- P3 The sidebox's contents (Solo/Multiplayer, Opp Cards, Deck, Settings, chat/log) live in a slide-in drawer opened
  from a corner menu button; a separate log button opens the chat/log.
- P4 "Swarm this": research and building run as parallel agents on disjoint slices.

## Constraints
- No bundler, native browser ESM, no new runtime dependency (D4). Pure maths in `.mjs`, DOM/WebGL in `.js`; `.mjs`
  never imports `three` (STATE watch-out).
- The board is three.js only, WebGL2 required (D220). Animations are advisory and play through the FX queue
  (`netcode/advisory-animations.js`, CLAUDE.md code standard).
- Input rules stay: single-click = select-to-move, double-click = inspector (D53); single-click own Active → card
  focus (D208); in-play taps open the AttackOverlay or stack view (D219); carousels never set pointer capture over
  interactive slide content (D57). Touch maps onto these, it does not replace them.
- FX are never gated on the OS `prefers-reduced-motion` flag (the app's own setting only; user's machine reports reduce).
- Server-authoritative netcode (D216) untouched; no engine, rules or netcode change.
- Desktop (fine pointer with hover) renders exactly as today: every new rule is scoped under the touch HUD class.
- Phone browsers: iPhone Safari has no element fullscreen and no orientation lock; Android Chrome has both only from a
  user gesture in fullscreen. Landscape notches need `env(safe-area-inset-*)` (requires `viewport-fit=cover`). Mobile
  URL bars change the visible height: size with `dvh`/`innerHeight`, never `100vh`.
- Visual-only changes (CSS, layout) are checked by the user on localhost; JS logic ships with node tests that fail
  without it (CLAUDE.md).

## Current state
Read this session (two read-only mapping agents, spot-checked; paths relative to `client/`).

**Board fit.** `#board3dHost` is `position:fixed; inset:0` and the canvas fills it (`src/css/index.css:211-223`), so
the canvas already covers the viewport; only the *table* is confined to the left 75.5%: `boardWidthFrac(classList)`
returns 1 for `FULL_WIDTH_CLASSES = ['side-menu-collapsed','sidebox-hidden']`, else `IFRAME_WIDTH_FRAC = 0.755`
(`src/setup/board3d/board-layout.mjs:47-62`). `relayout()` (`src/setup/board3d/board3d.js:362-385`) re-runs on a host
ResizeObserver (`:598-606`), a DPR query (`:608-621`), a camera preset change (`:497-502`) and a body-class
MutationObserver (`:623-636`). Every size is a share of the viewport height; no minimum card size exists. Camera
presets `tilt12` (default) | `tcgl` (`src/setup/image-logic/fx-settings.mjs:19-21,36`). `cameraTcgLive`
(`board-camera.mjs:222-251`) at full width fits the table edge to edge: at 844×390 an Active card is ≈52 px tall
(13% of the height) — TCG Live's own landscape scale (FOV 20°, eye 183, card 8.9 → 8.9/(2·183·tan10°) = 13.8%).
Count-label font `clamp(10, 4% of half.h, 20)` (`board-scene.js:40-41,906-909`).

**Hand.** Strip `HAND_CROP_FRAC = 0.16·half.h`, card 2 strips tall, half of each card below the viewport bottom
(`board-layout.mjs:30,341-364`, `card-poses.mjs:155-174`, `hand-fan.mjs:22-65`); hover lift 0.35 card heights, mouse
only. The opponent's hand is the same fan turned 180° about the seam centre.

**Input.** Pointer Events (`board-input.js:392-405`) turned into synthetic `click`/`dblclick`/`contextmenu` on the
card's mirror twin (`:84-88,284-287,343-354`). Drag slop 6 px (`:18`), `DRAG_LIFT_PX = 24` (`:20`), click < 400 ms,
double-click < 350 ms (`input-gestures.mjs:21`). Hover is mouse-only in two places (`board-input.js:281,309`;
`image-logic/hover-preview-model.mjs:47`). No `touch-action` on the board (only `#boardButtonContainer`, the discard
viewer and the customize stage), so the browser can steal a touch drag as a pan/zoom and send `pointercancel`
(`board-input.js:319-326`). Long press has no timer: Android fires a native `contextmenu` (card menu), iOS nothing.
Tap routes: hand card → select (keybinds only), own Active → card focus (D208), own Bench → AttackOverlay or stack
view (D219), opponent → stack view, discard/Lost Zone → pile viewer, deck → nothing; double-tap → big preview /
carousel (`click-events.js:338-527`, `rules/card-focus-routing.mjs:13-19`). No `(hover:none)`/`(pointer:coarse)`
check anywhere in `src/`.

**HTML HUD.** All `position:fixed` body children (`index.ejs:76-215`): `#boardButtonContainer` (End Turn, Pass,
Coin, ⇅ flip, ↻ refresh, ⌞⌝ hide-sidebox; draggable, position saved inline under localStorage
`boardButtonContainerPosition`, `table/board-buttons.js:11,24-38,124-181`; `right:1.5%; top:50%; z-index:1310`,
fonts 1.4–1.8vh, `index.css:584-642`); `#topButtonContainer` tabs (Solo / Multiplayer / Opp Cards / Deck /
Settings, `index.ejs:111-117`, `index.css:655-685`); five `.sidebox` panels `#p1Box #p2Box #oppCardsBox #deckImport
#settings` (`width:24%; top:5vh; height:95vh; z-index:1300`, `index.css:702-716`), switched by inline
`style.display` in `src/setup/home-header/header-toggle.js:1-34`; the Solo panel holds `#chatbox`, the action pills
(`#attackButton #retreatButton #stadiumButton #undoButton`, 26 px), `#p1DeckLoader`, and the 44 px grid of
Set Up / Reset / Set Up Both / Reset Both / Restart / Options. `#sideMenuToggle` (▸, injected by
`sidebox/side-menu-toggle.js:15-56`) toggles the persisted `side-menu-collapsed` class, which slides tabs, panels and
filler out with `translateX(100%)` (`index.css:4021-4090`). Refused-action notices and rules blocks only reach the
log (`front-end.js:37-39` → `chatbox/append-message.js:3-35`; `rules/rules-bridge.js:1259-1261`). A `window.onload`
alert tells every mobile user agent to use a desktop (`index.ejs:44-52`). Viewport meta lacks `viewport-fit=cover`
(`:19`); `body{height:100vh; overflow:hidden}` (`index.css:75-80`).

**Overlays at 844×390.** Fit: card focus + attack rows (`rules/card-focus-geometry.mjs:41-63`, height ≈0.61·vh),
stack view (1920×1080 letterbox in `--pu`), card preview (0.94w×0.88h), prize pick, coin ceremonies, game-over,
banners. Do not fit: status popup `.tcgl-status` (`min-height:880pu` + 240pu header/footer ≈ 404 px in a
`max-height:92vh; overflow:hidden` window, `css/status-popup.css:24-28,81`); choose-cards picker (JS reserves
320 px: `reservedY = 320; maxCardH = max(180, vh-320)`, `image-logic/card-picker.js:425-428`; it also re-derives
the full-width classes itself, `:401-415`); choice modal (`max-height:80vh` + 55vh options + chrome,
`index.css:5002-5023`); browse viewer's action bar overlaps its stack (`index.css:2858-2860,3244-3257`). Centred on
the old 75.5% column: `.custom-popup` `left:37.75%` (`index.css:3811-3822`), the mirror's pile popups (`#deck
#discard #lostZone #viewCards #attachedCards`, `css/board3d-panels.css:11-55`, inside the shadow roots), prize
overlay `right:24%` unless collapsed (`index.css:5094-5099`).

**Home and deck builder.** `/` has no separate home screen: it auto-joins a solo room and shows the board plus the
Solo tab (`front-end.js:40`, `netcode/solo-room.js:70`). `/deck-builder` renders the same page with
`body.deck-builder-window` (`server/server.js:322-341`); its phone layout switches at `(max-width: 760px)` in
`css/deck-builder-phone.css:11` and `PHONE_LAYOUT_QUERY` (`setup/deck-builder/core/card-tap-gesture.mjs:2-5`), so a
landscape phone (844 wide) gets the desktop two-pane layout.

**TCG Live (decompile `E:/TCGLive_Extract/Code/TPCI.RainierClient`, scene dumps of the installed game).**
Orientation = aspect: `GameManager.GetGameOrientation()` (`GameManager.cs:425-443`) → scene "Match" (portrait) or
"Match_Landscape" (`_Rainier.Scripts.Match.Match/MatchSceneNames.cs`); per-orientation board prefab, playmat and
lighting (`_Rainier.Features.BattleBoard/BoardPresetLoader.cs:44-46`); `PortraitResolutionController`,
`PortraitBattleMenus`; coin/prompt anchors at 35% (landscape) vs 40% (portrait) of the screen height
(`CoinFlipOperation.cs:27`). Landscape camera: FOV 20°, eye 183 above the board (design 067, level6).
Portrait scene and both HUDs: §TCG Live reference below.

## TCG Live reference
Full reports (gitignored scratch): `.agent/scratch/mobile/tcgl-landscape-hud-ref.md`, `tcgl-portrait-ref.md`.

**Which layout a phone gets.** `ResolutionControllerFactory.Create` (decompile): iOS/Android get
`PortraitResolutionController` (`isPortrait` always true) unless `AssetBundleSceneManagerClass.isScreenCompatible()`,
which is a stub returning false in this (Windows) build (`AssetBundleSceneManagerClass.cs:57`); only then the
both-orientation `TabletResolutionController`. So in TCG Live a phone plays portrait and a capable tablet either way.
The user picked both orientations (P1); portrait is therefore the primary *phone* layout and landscape serves phones
held sideways and tablets. (Caveat: a mobile build may compile that stub differently; nothing in the data says so.)

**Landscape HUD** (level6 `Match_Landscape`, 16:9 desktop numbers; CanvasScaler 2560×1440, match height 1.0, so
every length below is a share of the screen height H and extra width goes to the middle):
| Element | Anchor | Position (share of H) | Size (share of H) | Look |
|---|---|---|---|---|
| End Turn | right | 6.4% from the right edge; spans 33.1%–44.2% from the top | 18.2 × 11.1 | near-white `btn_EndTurn`, "END TURN" Text_Bold, dark gradient #4d4d4d→#1a1a1a, spacing 2, black 50% shadow (+2.8%, +1.8%); shown only on the player's turn |
| Settings (menu) | top-right | 0.35% margin | 3.75 square | black 80% circle, white gear |
| Battle log | right | flush right; spans 58.6%–69.0% from the top | 9 square (hexagon) | base #303030, stroke #3b72c8; own side only |
| Prize tile / clock / turn bar | right column 9% wide | centred 38% from the top, own stack down, opponent's up | 8.9 / 4.9 / 1.7 tall | — (not copied: no new data) |
| Avatars, opponent name, hand-count pills, emote | left column / top / bottom centre | — | — | not copied (no avatars/names in this sim) |
Menu = a right-docked drawer 62.5% H wide (35% of a 16:9 width), full height, tap outside closes; the battle log is
its own right drawer 30% W, 0.2 s reveal. No SafeArea component: `PanelLetterbox` insets the settings button, name
and menus by `Screen.safeArea`; backgrounds stay full-bleed.

**Landscape hand** (`FlatHandLayoutAsset`, not the fan): card 22.7% H tall (16.2% H wide), row centred at the bottom
with roughly its top half showing; gap 1.2% H; up to 10 cards fit with the gap inside (screen width − 3.5% H), then
an even overlap stride `(maxWidth − cardW)/(n − 1)`; identical cards stack with a count badge (this sim already
stacks, `card-poses.mjs:121-135`). Tap (< 0.4 s, < 30 px) opens the big-card overlay; tapping the card again closes
it; dragging *up* past 50 px picks the card up.

## Options
**O1 — How the page knows it is on a phone.**
A: CSS media queries only (`(hover:none) and (pointer:coarse)`). No JS state; the board's JS (width share, camera,
input) cannot read it without duplicating the query; no override for testing.
B: one pure resolver + one DOM module that sets body/html classes (`touch-hud`, `hud-landscape` | `hud-portrait`)
from the media query, an override (`?hud=touch|desktop`, localStorage `ptcg-touch-hud`), and the aspect rule; CSS and
JS both key on the classes; the board's existing body-class observer relayouts for free.
**Pick B.** One source of truth, testable, and the override lets the user try the phone HUD on a desktop browser.
Touch laptops (fine pointer with hover) stay desktop, per P2.

**O2 — Making room for the board.** A: reuse the persisted `side-menu-collapsed` class on phones — overwrites the
desktop preference saved in localStorage. B: add `touch-hud` to `FULL_WIDTH_CLASSES` and have every consumer import
that list (card-picker re-derives it today). **Pick B.**

**O3 — The drawer.** A: new markup wrapping the tabs and panels — moves ~100 lines of `index.ejs` and breaks the
id-based CSS (`#p1Box` etc.). B: CSS only under `body.touch-hud`: the existing fixed tab row + panels + filler slide
as one, exactly as `side-menu-collapsed` already does, open when `body.hud-drawer-open`; a new corner menu button and
scrim toggle that class. **Pick B** (the HUD mapper confirmed panels are only ever hidden, never detached).

**O4 — Touch gestures on the board.** Desktop keeps click / double-click / right-click / hover. Touch:
tap = click, double-tap = double-click (big preview, D53), drag = drag, long-press (held still 400 ms) = the
card's `contextmenu` (synthesized, so iOS gets it too; the native Android `contextmenu` on the canvas is swallowed
under touch so it never fires twice). A: long-press = hover-style peek instead — loses the context menu, which is
the free-play mode's only way to reach most manual moves. **Pick the context-menu mapping**, plus TCG Live's
behaviour for the hand per §TCG Live reference. `touch-action:none` and `-webkit-touch-callout:none` on the canvas
(harmless for mice, fixes touch laptops too); touch drag slop 10 px (finger jitter), mouse stays 6.

**O5 — Camera on phones.** A: keep `tilt12` — at 390 px tall the 1400 px eye makes it nearly orthographic and the
table sits off-centre. B: phones default to `tcgl` (TCG Live's own camera, already at TCG Live's card scale at full
width); a stored preference still wins. **Pick B.**

**O6 — Notices with the drawer shut.** A: open the drawer on every notice — fights the player. B: a toast host
mirrors `announcement` lines while the HUD is on and the drawer is closed (one at a time, 3.5 s, tap to dismiss).
**Pick B.**

**O7 — Portrait board.** A: rotate the landscape table 90° — sideways cards, nothing like TCG Live. B: a portrait
layout profile + camera from TCG Live's portrait board (§TCG Live reference). **Pick B** (P1).

**O8 — Deck builder on a sideways phone.** Widen the phone switch to
`(max-width: 760px), (max-height: 500px) and (pointer: coarse)` in both the CSS and `PHONE_LAYOUT_QUERY`; the
Cards/Deck panes then take turns at full width, which suits 390 px of height. No other option considered: the
desktop two-pane layout leaves ~250 px of list height.

## Design

### D1 · Touch HUD mode (slice 1)
`client/src/setup/sizing/touch-hud.mjs` (pure):
```js
export const TOUCH_MEDIA = '(hover: none) and (pointer: coarse)';
export const TOUCH_HUD_KEY = 'ptcg-touch-hud';            // stored 'on' | 'off'; anything else = auto
export const TOUCH_HUD_CLASS = 'touch-hud';
export const LANDSCAPE_CLASS = 'hud-landscape';
export const PORTRAIT_CLASS = 'hud-portrait';
export const DRAWER_OPEN_CLASS = 'hud-drawer-open';
export function hudOverride({ search = '', stored = null } = {}) {} // 'on' | 'off' | null; ?hud=touch|desktop beats stored
export function resolveTouchHud({ mediaMatches, override }) {}     // boolean; override wins
export function orientationOf({ w, h }) {}                         // w/h >= 1 → 'landscape' (GameManager.cs:425-443); bad input → 'landscape'
export function hudClasses({ touch, orientation }) {}              // [] | ['touch-hud', 'hud-landscape' | 'hud-portrait']
```
`client/src/setup/sizing/touch-hud.js` (DOM): `initTouchHud({ win = window, doc = document } = {})` (idempotent)
reads `?hud=` (`touch` → stores 'on', `desktop` → 'off', `auto` → removes the key), resolves, and puts the classes on
both `<html>` and `<body>` (as `side-menu-collapsed` does); re-resolves on the media query's `change`, `resize` and
`orientationchange`; on any class change dispatches `CustomEvent(TOUCH_HUD_EVENT = 'ptcg:touch-hud', { detail:
{ touch, orientation } })` on `document`. `touchHudState()` returns the last `{ touch, orientation }`. Called first in
`front-end.js` (before `initializeDOMEventListeners`), so the board's first relayout already sees the class.
- `board-layout.mjs`: `FULL_WIDTH_CLASSES = ['side-menu-collapsed', 'sidebox-hidden', 'touch-hud']`.
  `card-picker.js` `getPlaymatBounds` uses `boardWidthFrac(document.body.classList) === 1` instead of its own list.
- Camera default: `normalizeCameraPreset(value, fallback = DEFAULT_CAMERA_PRESET)` and
  `readSettings(storage, { touchHud = false } = {})` → `cameraPreset` falls back to `'tcgl'` when `touchHud`. Callers
  that read the preset (`board3d.js` `cameraPreset.current`, the settings checkbox in `sidebox/settings.js`) pass
  `{ touchHud: document.body.classList.contains('touch-hud') }`. A stored `'tilt12'` still wins.
- `index.ejs`: viewport meta `width=device-width, initial-scale=1.0, viewport-fit=cover`; the mobile `alert` script
  (lines 44-52) is deleted.

### D2 · Drawer, floating buttons, toasts (slice 2)
New `client/src/css/touch-hud.css`, `@import`ed last in the import list of `index.css`. Every rule is prefixed
`body.touch-hud` (portrait-only rules `body.touch-hud.hud-portrait`); rules that must beat inline styles
(`header-toggle.js` display, the saved button-bar position) use `!important`. Lengths are shares of the dynamic height
`dvh` (TCG Live scales with H), with px floors for finger targets (44 px).
- Page: `html, body` `height:100dvh; overscroll-behavior:none; -webkit-text-size-adjust:100%`.
- **Menu button** `#hudMenuButton` (injected): `top: calc(0.35dvh + env(safe-area-inset-top)); right: calc(0.35dvh +
  env(safe-area-inset-right))`, size `max(44px, 3.75dvh)`, circle `rgba(0,0,0,.8)`, white gear glyph (⚙ U+2699 in a
  14 px-padded circle, no image asset), `z-index: 3010`. Toggles the drawer.
- **Log button** `#hudLogButton` (injected): flush right (`right: env(safe-area-inset-right)`), `top: 58.6dvh`
  (portrait: §D7), size `max(44px, 9dvh)`, hexagon by `clip-path: polygon(25% 4%,75% 4%,100% 50%,75% 96%,25% 96%,0
  50%)`, fill #303030, 3 px #3b72c8 ring (outer hexagon #3b72c8 behind an inset #303030 one), white 💬-free glyph: the
  text "LOG" Text_Bold 12 px. Opens the drawer on the chat panel (`chatPanelFor`, below) and scrolls it to the end.
- **Drawer** = `#topButtonContainer` + the five `.sidebox` panels + `#greyFiller`, moved together:
  `right:0; width: var(--hud-drawer-w)`, landscape `--hud-drawer-w: min(92vw, max(340px, 62.5dvh))`; tab row `top:0;
  height:44px`; panels `top:44px; height: calc(100dvh - 44px)`; closed `transform: translateX(105%)`, open
  (`body.hud-drawer-open`) `transform:none`, `transition: transform 200ms ease-out`; `z-index` 3000 (tabs 3001), scrim
  `#hudDrawerScrim` `rgba(0,0,0,.45)` at 2990 shown only while open. Padding-right
  `env(safe-area-inset-right)`. `#sideMenuToggle` is `display:none`. Inside the drawer every vh-based font/size in
  the tab row and panels is overridden in px: tabs 13 px (min-height 44 px), body text and chat 14 px, headings
  18 px, inputs/selects/buttons `min-height:40px; font-size:14px`; the bottom 3-column button grid keeps 44 px rows.
- **Button bar** `#boardButtonContainer`: `left:auto!important; top: calc(33.1dvh + env(safe-area-inset-top))
  !important; right: calc(6.4dvh + env(safe-area-inset-right))!important; transform:none!important`; flex column,
  `align-items:flex-end`, gap 8 px, no panel background. `#endTurnButton`: `width: max(96px, 18.2dvh); height: max(44px,
  11.1dvh)`, background #f4f4f4, radius 10 px, text "END TURN" uppercase, weight 800, `letter-spacing:2px`, colour
  #1a1a1a→#4d4d4d gradient via `background-clip:text` on the label span if present else colour #2a2a2a, font
  `max(14px, 2.4dvh)`, `box-shadow: 2.8dvh 1.8dvh 0 rgba(0,0,0,.5)`. Pass / Coin / ⇅ / ↻ shrink to a row of 36 px
  circles under it; ⌞⌝ (`#fullscreenPlaymatButton`) is `display:none`. `board-buttons.js` skips starting a bar drag
  while `body.touch-hud` (the saved position is ignored by the `!important` rules, never deleted).
- `client/src/setup/sizing/hud-drawer.mjs` (pure): `chatPanelFor({ isTwoPlayer, solo })` → `{ panelId:'p2Box',
  buttonId:'p2Button' }` when `isTwoPlayer && !solo`, else `{ panelId:'p1Box', buttonId:'p1Button' }`;
  `CLOSE_AFTER_IDS = ['setupButton','setupBothButton','joinRoomButton','resetButton','resetBothButton','restartButton']`;
  `closesDrawer(targetId)` → `CLOSE_AFTER_IDS.includes(targetId)`.
- `client/src/setup/sizing/hud-drawer.js` (DOM): `initHudDrawer({ doc = document } = {})` (idempotent) injects the
  two buttons and the scrim, wires: menu button toggles `DRAWER_OPEN_CLASS` on body; scrim click and Escape close; a
  click (capture phase on `document`) whose target is inside an element with an id in `CLOSE_AFTER_IDS` closes after
  the click runs (`setTimeout 0`); log button → `show(panelId, button)` from `home-header/header-toggle.js`, open,
  scroll that panel's chat (`#chatbox` / `#p2Chatbox`) to `scrollHeight`. On init with the HUD on, the drawer starts
  **open** (the Solo tab is where a deck gets loaded); it starts closed when the HUD turns on later. Called from
  `front-end.js` right after `initTouchHud`. Does nothing visible while the HUD is off (buttons hidden by CSS).
- Toasts: `client/src/setup/sizing/hud-toast.mjs` (pure) `createToastQueue({ durationMs = 3500, max = 3 })` →
  `{ push(text) → boolean (false for blank / duplicate of the last), current() → string | null, advance() → string |
  null, size() }` (oldest dropped past `max`). `hud-toast.js` (DOM) `showHudToast(text)`: shows only while
  `body.touch-hud` and not `hud-drawer-open`; `#hudToast` top-centre `top: calc(8px + env(safe-area-inset-top))`,
  `max-width: min(90vw, 560px)`, dark pill rgba(20,20,20,.88), white 14 px, tap dismisses, auto-advance after
  `durationMs`. `chatbox/append-message.js` calls `showHudToast(message)` when `type === 'announcement'` (after
  appending, inside the existing replay guard).
- Old-column fixes in `index.css`: `:root { --board-col-center: 37.75% }`, `body.side-menu-collapsed,
  body.sidebox-hidden, body.touch-hud { --board-col-center: 50% }`; `.custom-popup` `left: var(--board-col-center)`;
  `css/board3d-panels.css` `left: var(--board-col-center, 37.75%)` (custom properties inherit into the mirror's shadow
  roots — also fixes the desktop collapsed-menu centring); the "pending-choice overlays leave the menu clickable"
  rules (`index.css:5094-5101`) add `:not(.touch-hud)` to each `body:not(...)` selector.

### D3 · Touch gestures on the board (slice 3)
- `input-gestures.mjs`: `MOUSE_DRAG_SLOP_PX = 6`, `TOUCH_DRAG_SLOP_PX = 10`, `dragSlopFor(pointerType)` (mouse → 6,
  else 10); `LONG_PRESS_MS = 400`; `tapEventFor({ pointerType, touchHud, zoneId, ownerIsSelf })` → `'dblclick'` when
  `pointerType !== 'mouse' && touchHud && zoneId === 'hand' && ownerIsSelf` (TCG Live: a tap on a hand card opens the
  big card), else `'click'`.
- `board-input.js`: uses `dragSlopFor(event.pointerType)` instead of `DRAG_SLOP_PX`; on a non-mouse `pointerdown` on a
  card starts a `LONG_PRESS_MS` timer, cancelled by movement past the slop, `pointerup`, `pointercancel` or a second
  pointer; when it fires it dispatches the same synthetic `contextmenu` the native path dispatches (at the press
  point) and marks the gesture spent (the release is neither a click nor a drop; no drag starts). While the last
  `pointerdown` was non-mouse, a native `contextmenu` on the canvas is `preventDefault`ed and ignored (Android would
  otherwise open the menu twice). The tap dispatch uses `tapEventFor` with `touchHud =
  document.body.classList.contains('touch-hud')`.
- `index.css` `#board3dCanvas`: `touch-action:none; -webkit-touch-callout:none` (no effect for mice).

### D4 · Overlays at phone heights (slice 4)
- `client/src/setup/image-logic/card-picker-layout.mjs` (new, pure): `chooseCardHeight(vh)` → `vh <= 500 ?
  Math.max(140, vh - 150) : Math.max(180, vh - 320)`; `card-picker.js` `syncChooseLayout` uses it in place of
  `reservedY`/`maxCardH`.
- `touch-hud.css` (slice 4 owns the "overlays" block at the end of the file; slice 2 owns everything above it):
  `.card-picker-choose` padding-top `calc(8px + env(safe-area-inset-top))`; status popup `.tcgl-modal` `--pu:
  max(min(calc(100vw / 1920), calc(100dvh / 1080)), 0.5px)`, `.tcgl-modal__window` `max-height: calc(100dvh -
  16px)`, `.tcgl-status` `min-height:0; overflow-y:auto` with header/footer `flex:0 0 auto` and the content `flex:1 1
  auto; min-height:0`; choice modal container `max-height: calc(100dvh - 16px)`, its options list `max-height:
  calc(100dvh - 150px)`; browse viewer stack `max-height: 56dvh`, its action bar `bottom: calc(8px +
  env(safe-area-inset-bottom))`. (Exact class names: the builder reads `index.css:2850-2880, 3240-3260, 5000-5030`
  and `status-popup.css`.)

### D6 · Landscape hand: TCG Live's flat row (slice 6, built inline)
Table units: `half.h` = half the viewport height; under `tcgl` at full width the table images ≈ 1:1 (scale 1.0).
- `hand-fan.mjs` `handFlatPoses(count, { width, cardW, cardH, gap, margin, crop = 0.5, hoverIndex = -1, lift =
  0.35 })` → same pose shape as `handFanPoses` (`{ x, y, z, yawDeg: 0, lift }`): usable `maxW = width - margin`; if
  `count*cardW + (count-1)*gap <= maxW` the stride is `cardW + gap`, else `(maxW - cardW)/(count-1)` (an even
  overlap, `FlatHandLayoutAsset.ArrangeSlots`); the row is centred on x = 0; `y = cardH*(0.5 - crop)` (+ the hover
  rise for `hoverIndex`, mouse only as today); `z` = slot index (hovered on top). count 0 → `[]`; 1 → one card at
  x = 0.
- `board-layout.mjs` `flatLayout(profile, half, { viewport, matScale, hud = null })`: with `hud === 'landscape'`
  the hand becomes `hand: { baselineY, edgeY: -cropPx, width: W, style: 'flat', gap: 0.024*half.h, margin:
  0.0694*half.h }` and `cardBox.hand = { w: 0.454*half.h*PLAY_CARD_ASPECT, h: 0.454*half.h }` (TCG Live: card 22.7% of
  H tall, gap 1.2%, margin 3.47%), `baselineY = edgeY - crop*h` with `crop = 0.5 - 0.02*half.h/h` (card centre 1% of
  H above the bottom edge). The field geometry and `cropPx` are unchanged, so the camera fit is unchanged and the
  bigger hand overlaps the field's bottom edge as TCG Live's does.
- `card-poses.mjs` `handPoses`: `strip.style === 'flat'` → `handFlatPoses(groups.length, { width, cardW, cardH, gap,
  margin, crop, hoverIndex })` for **self**; the opponent's hand keeps the fan (TCG Live draws the opponent's hand as a
  separate row of backs at the top edge; ours stays the mirrored fan). Flat self-hand cards get `z +=
  HAND_FLAT_LIFT_PX = 6` so they draw over the field cards they overlap.
- `board3d.js` `relayout()` passes `hud: touchHudState-equivalent` read from body classes: `'landscape'` when
  `body.touch-hud.hud-landscape`, `'portrait'` when `hud-portrait`, else null; the body-class MutationObserver also
  relayouts when that value changes (today it only watches the width share).

### D7 · Portrait board and HUD (slice 7, built inline)
The portrait scene ("Match"), its camera, slots and HUD ship only in the iOS/Android builds; none is on this PC
(`tcgl-portrait-ref.md` §1). What is real data: the portrait mat `NGBB_Portrait` 73.36 × 97.32 units with a
44.66 × 67.35 oval (the landscape oval is 103.5 × 58.4, so portrait is not the landscape board turned), the landscape
slot span ≈ ±34.3 × (−21.5…28.8) units, which the portrait mat just wraps (73.36 wide) — so portrait plausibly keeps
the slot arrangement on a narrower mat; portrait canvases are 1440×2560 matching width; portrait menus are bottom
drawers. Design from those facts:
- `board-layout.mjs` `portraitHalf(profile, viewport)`: the tallest virtual landscape half `{ w: viewport.w, h }`
  whose layout keeps every zone and in-play card inside the width (`zoneExtentX`) and no Bench card wider than the
  Bench pitch, capped at `PORTRAIT_TABLE_MAX_SHARE = 0.6` of the screen height (binary search; zones sit by share of
  the width or an aspect-locked mat, cards by height, so it cannot be solved in closed form). `portraitLayout`
  lays that table out and puts the hands on the screen edges: near `edgeY = depth − viewport.h/2`, far mirrored;
  flat rows of cards `viewport.w/6` wide, 30% below the edge (`PORTRAIT_HAND`).
- `board-camera.mjs` `cameraPortrait({ viewportW, viewportH, depth })`: straight down at the seam, FOV 20°, eye at
  `viewportH / (2·tan 10°)` so table px image 1:1; `board3d.js` `cameraFor` gives portrait phones this camera
  whatever the stored preset; `hudLayoutFor(classList)` picks the layout; the body-class observer relayouts when it
  changes.
- `touch-hud.css` portrait block (vw lengths): End Turn bottom-right just above the hand
  (`--hud-hand-clear`), the utility circles left of it, LOG bottom-left, the drawer a full-width bottom sheet from
  12dvh (the gear above it closes it, as does the scrim).

### D5 · Deck builder on a sideways phone (slice 5)
`PHONE_LAYOUT_QUERY = '(max-width: 760px), (max-height: 500px) and (pointer: coarse)'`
(`deck-builder/core/card-tap-gesture.mjs`); `css/deck-builder-phone.css:11` uses the same media query text.

## Edge cases & failure modes
| # | Case | Expected behavior | Covered by |
|---|---|---|---|
| 1 | No override, no media match (desktop) | no HUD class; page identical to today | [x] covered: touch-hud.test "a desktop gets no classes" |
| 2 | Junk `?hud=` / junk stored value | ignored → auto | [x] covered: touch-hud.test "junk input means no override" |
| 3 | Square viewport / zero or NaN size | square = landscape; bad size = landscape | [x] covered: touch-hud.test orientationOf ×2 |
| 4 | Repeated `initTouchHud`; resize with no change | wires once; no duplicate event | [x] covered: touch-hud.test "idempotent", "unchanged resize does not announce" |
| 5 | localStorage throws (private mode) | query still applies this load; camera default still resolves | [x] covered: touch-hud.test "storage that throws"; fx-settings.test throwingStorage + touchHud |
| 6 | Rotating mid-game (or the URL bar resizing) | classes swap, board relayouts through its ResizeObserver; drawer state kept | [x] covered: hud-drawer.test "row 6, rotating keeps the drawer as it is"; board relayout via ResizeObserver (existing) + body-class observer on `hudLayoutFor` |
| 7 | A stored camera preference on a phone | stored value wins; unset → tcgl | [x] covered: fx-settings.test "unset camera is tcgl; stored tilt12 still wins" |
| 8 | Saved desktop button-bar drag position | ignored on the HUD by `!important`, kept in storage for desktop; no drag starts on touch | [x] covered: touch-hud-css.test "button bar beats the saved drag position" + "board-buttons.js starts no bar drag" |
| 9 | Desktop `side-menu-collapsed` stored, then the HUD turns on | drawer rules win (open/closed by `hud-drawer-open` only); the stored desktop value is not written | [x] covered: touch-hud-css.test "drawer is open or shut by body.hud-drawer-open alone"; hud-drawer.test "never calls the side-menu toggle" |
| 10 | Notice while the drawer is open | no toast (the log is visible) | [x] covered: hud-toast.test "no toast while the drawer is open (row 10)" |
| 11 | Notices arrive faster than 3.5 s / duplicates / blanks | queued (max 3, oldest dropped), duplicate of the last and blank skipped | [x] covered: hud-toast.test queue ×3 (repeat skipped, blank refused, oldest dropped/FIFO) |
| 12 | Catch-up replay (`syncReplaying`/`isCatchingUp`) | no toasts (inside appendMessage's existing guard) | [x] covered: touch-hud-css.test "append-message.js toasts announcements inside the replay guard" |
| 13 | Long-press then move past the slop | timer cancelled; becomes a drag | [x] covered: board-input.test "moving past the 10 px slop cancels the timer and becomes a drag" |
| 14 | Long-press fires, finger lifts | contextmenu once; no click, no drop | [x] covered: board-input.test "opens its menu once at the press point; the release is no click"; "once it fires no drag can start" |
| 15 | Second finger during a press | long-press cancelled (existing: second touch ignored while a card is held) | [x] covered: board-input.test "a second finger cancels the long press" |
| 16 | Android native `contextmenu` after a touch press | swallowed; only the synthetic one opens the menu | [x] covered: board-input.test "the native contextmenu after a touch press is swallowed" |
| 17 | Mouse on a touch-capable desktop | mouse slop 6, no long-press timer, tap event 'click' | [x] covered: input-gestures.test dragSlopFor; board-input.test "a mouse press … start no long-press timer", "mouse click past 6 px is not" |
| 18 | Tap on own hand card on the HUD | dblclick → big preview (TCG Live); opponent hand / in-play unchanged (click routes, D219) | [x] covered: input-gestures.test tapEventFor; board-input.test "a tap on your own hand card is a dblclick" |
| 19 | Choose picker at 390 px | card height `max(140, vh-150)` = 240 | [x] covered: card-picker-layout.test "phone landscape (390) reserves 150 px" |
| 20 | Choose picker at desktop heights | unchanged `max(180, vh-320)` | [x] covered: card-picker-layout.test "desktop heights keep max(180, vh - 320)", "500 … 501" |
| 21 | Deck builder at 844×390 coarse pointer / 1280×400 mouse | phone layout / desktop layout | [x] covered: card-tap-gesture.test "PHONE_LAYOUT_QUERY covers a sideways phone and matches the phone css media query" |
| 22 | WebGL2 missing on the phone | existing notice (D220); the HUD still works (drawer, deck load) | n/a — unchanged path (`board3d.js` ANNOUNCED_REASONS) |
| 23 | Deck builder pages (`body.deck-builder-window`) | no drawer buttons, no toasts (initHudDrawer returns early) | [x] covered: hud-drawer.test "row 23, the deck-builder window gets no buttons and no listeners" |
| 24 | Spectating (`body.spectating`) | drawer still opens (Leave Room lives there); Pass/⇅ stay hidden as today | [x] covered: touch-hud-css.test "spectating hide rules are untouched" |

## Test plan
- Unit (`node --test`): touch-hud (pure + DOM fakes), fx-settings camera default, board-layout width share,
  hud-drawer.mjs, hud-toast.mjs, input-gestures (slop, long-press constant, tapEventFor), board-input long-press /
  native contextmenu / tap mapping (its existing fake-scene tests), card-picker-layout, card-tap-gesture query,
  board geometry (§D6/D7 rows).
- CSS contract tests (string checks, as `mat-holo-sizing-css.test.mjs` does): every touch-hud.css rule is scoped
  under `body.touch-hud`; index.css imports touch-hud.css last; `#board3dCanvas` carries `touch-action: none`.
- Captures (not gates; the user checks visuals): `.agent/scratch/mobile/cap-mobile.mjs` with `QUERY='&hud=touch'` at
  844×390 and 390×844 (board, drawer open/closed) and 1440×900 without the query (desktop unchanged).
- Manual (user): a real phone on the LAN (`http://<pc-ip>:4000`), both orientations: load a deck from the drawer,
  drag a card from the hand, long-press for the menu, tap the Active for the attack panel, End Turn.

## Migration / rollout
No data or netcode change. Everything is behind `body.touch-hud`, which desktops never get unless asked
(`?hud=touch`). Revert path: `git revert` the merge commit; a user stuck in a forced mode clears it with `?hud=auto`.

## Work plan — slices ≤1 session, each leaving the repo green
Slice 1 runs first (built inline; it defines the class names). Slices 2–5 then run in parallel in isolated worktrees
branched from `feature/mobile-tcgl` (disjoint files, except `index.css` where each owns the hunks named in its row and
`touch-hud.css` where slice 2 owns everything above the `/* === overlays (slice 4) === */` marker and slice 4 below
it). Slice 6 (board geometry) and 7 (portrait HUD) follow §D6/§D7.
| Slice | Files (create / modify) | Signatures & data shapes | Test cases: input → expected | Rulings used (source) | Green when |
|---|---|---|---|---|---|
| 1 | C `sizing/touch-hud.mjs`, `sizing/touch-hud.js`, `sizing/__tests__/touch-hud.test.mjs`; M `board3d/board-layout.mjs` (FULL_WIDTH_CLASSES), `image-logic/card-picker.js` (getPlaymatBounds), `image-logic/fx-settings.mjs`, `front-end.js`, `index.ejs` (meta, alert), C `css/touch-hud.css` (header + the two section markers) and its `@import` (last) in `css/index.css` + their tests | §D1 | rows 1–5, 7; `boardWidthFrac(['touch-hud'])` → 1 | TCG Live `GameManager.cs:425-443` | done: touch-hud 12/12, fx-settings + board-layout 37/37, picker/bundle 45/45, eslint clean |
| 2 | C `css/touch-hud.css` (above the overlays marker), `sizing/hud-drawer.mjs`, `sizing/hud-drawer.js`, `sizing/hud-toast.mjs`, `sizing/hud-toast.js`, tests `sizing/__tests__/hud-drawer.test.mjs`, `hud-toast.test.mjs`, `touch-hud-css.test.mjs`; M `css/index.css` (`:root` `--board-col-center`; `.custom-popup` left; lines 5094-5101 selectors), `css/board3d-panels.css` (left var), `chatbox/append-message.js`, `table/board-buttons.js` (no drag on the HUD), `front-end.js` (call `initHudDrawer()` after `initTouchHud()`) | §D2 exactly (ids `hudMenuButton`, `hudLogButton`, `hudDrawerScrim`, `hudToast`; `chatPanelFor`, `CLOSE_AFTER_IDS`, `closesDrawer`, `initHudDrawer`, `createToastQueue`, `showHudToast`) | `chatPanelFor({isTwoPlayer:true,solo:false})` → p2Box/p2Button; `({isTwoPlayer:true,solo:true})` → p1Box; `closesDrawer('setupButton')` → true, `('attackButton')` → false; queue: push 'a','a' → size 1; push '' → false; 4 pushes with max 3 → oldest gone; advance order FIFO; rows 6, 8–12, 23, 24; CSS test: every selector in touch-hud.css above the marker starts with `body.touch-hud` or `html.touch-hud`; index.css's last `@import` is touch-hud.css | TCG Live HUD table (§TCG Live reference) | new tests pass; `node --test` on touched modules' existing tests; eslint clean on touched JS |
| 3 | M `board3d/input-gestures.mjs`, `board3d/board-input.js`, `css/index.css` (`#board3dCanvas` rule only), tests `board3d/__tests__/input-gestures.test.mjs` + board-input's existing test file | §D3 (`MOUSE_DRAG_SLOP_PX`, `TOUCH_DRAG_SLOP_PX`, `dragSlopFor`, `LONG_PRESS_MS`, `tapEventFor`) | `dragSlopFor('mouse')` → 6, `('touch')` → 10, `('pen')` → 10; `tapEventFor({pointerType:'touch',touchHud:true,zoneId:'hand',ownerIsSelf:true})` → 'dblclick'; same with `touchHud:false` → 'click'; `pointerType:'mouse'` → 'click'; `ownerIsSelf:false` → 'click'; `zoneId:'active'` → 'click'; rows 13–18 | TCG Live hand tap (§TCG Live reference: < 0.4 s, < 30 px opens the big card) | tests pass; eslint clean |
| 4 | C `image-logic/card-picker-layout.mjs` + test; M `image-logic/card-picker.js` (syncChooseLayout only), `css/touch-hud.css` (below the overlays marker only) | §D4 (`chooseCardHeight(vh)`) | `chooseCardHeight(390)` → 240; `(500)` → 350; `(501)` → 181; `(900)` → 580; `(200)` → 140; rows 19–20 | — | tests pass; eslint clean |
| 6 | M `board3d/hand-fan.mjs` (`handFlatPoses`), `board3d/board-layout.mjs` (`LANDSCAPE_HAND`, `flatLayout` `hud`), `board3d/card-poses.mjs` (`HAND_FLAT_LIFT_PX`), `board3d/board3d.js` + tests | §D6 | flat rows, fits/overlap/centre/crop/hover; layout numbers at 844×390 (card 88.5 px, gap 4.7, margin 13.5, centre 3.9 px above the edge) | TCG Live FlatHandLayoutAsset (§TCG Live reference) | done: board3d 813/813 |
| 7 | M `board3d/board-layout.mjs` (`hudLayoutFor`, `zoneExtentX`, `portraitHalf`, `portraitLayout`), `board3d/board-camera.mjs` (`cameraPortrait`), `board3d/board3d.js` (`cameraFor`), `css/touch-hud.css` (portrait block) + tests | §D7 | 4 profiles fit 390×844; camera maps W/2 → screen edge, depth ∓ H/2 → bottom/top; cameraFor portrait whatever the preset | TCG Live portrait mat/canvas/menu data (§D7) | done: see close |
| 5 | M `deck-builder/core/card-tap-gesture.mjs`, `css/deck-builder-phone.css:11`, test in `deck-builder/core/__tests__/` | §D5 | `PHONE_LAYOUT_QUERY` equals the §D5 string; the CSS file contains `@media (max-width: 760px), (max-height: 500px) and (pointer: coarse)`; row 21 | — | tests pass |

## Deviations (Builder appends here during build)
- D6: the opponent's hand also uses the flat row on the HUD (TCG Live draws it as a straight row of backs at the
  top edge), not the mirrored fan.
- D2: the utility circles sit above End Turn in landscape (below, they covered the off-mat Lost Zone counts and LOG);
  the bar's top is `33.1dvh − 42px` so End Turn keeps TCG Live's 33.1% line. LOG's z-index is 1320 (under the scrim),
  not the menu button's 3010. Drawer panels scroll (`overflow-y:auto`). `⌞⌝` hide needs two ids to beat the
  `.tooltip` display rule (contract test updated). Builder choices kept: buttons get `hidden` off the HUD; the drawer
  closes when the HUD turns off; the tab row pads right for the gear.
- D5: a sideways phone also needs a short-height block (`@media (max-height: 500px) and (pointer: coarse)`): one
  header row, a one-line notice, + Custom Card on the search row — otherwise ≈20 px was left for the card grid.
- D7 `PORTRAIT_FIT_SHARE` (96% of the width) was replaced by "nothing past the width and no Bench overlap": the `sim`
  profile spans 98% of the width by design, so the 96% rule collapsed its table (caught by the new test).
- Slice 3 added optional `setTimer`/`clearTimer` deps to `createBoardInput` and a per-release slop to
  `createClickTracker().up` (both backward compatible).
- Review (fresh-eyes agent, 2026-12-20) folded in: the long press is 400 ms (= the click tracker's `clickMs`; 450
  left a 400–450 ms hold that was neither tap nor menu); only a *primary* touch/pen press hands the menu to the timer
  (a pen's barrel button keeps the native menu); utility circles 40 px (finger floor); `#deckImport` named by id in
  the drawer rules (a stored desktop collapse out-ranked `.sidebox`); a toast burst drops the oldest *waiting* line;
  the toast hides while the drawer is open; `html/body.touch-hud { touch-action: pan-x pan-y }` stops page zoom;
  `closesDrawer` became `CLOSE_SELECTOR`; `initHudDrawer` takes `readHud` (start-open path now tested);
  `readSettings` is pure again (callers pass `touchHud`; DOM read in `fx-settings.js` `touchHudOn` via
  `touch-hud.mjs` `isTouchHud`); portrait functions guard zero/NaN screens; class names come from `touch-hud.mjs`.
- Kept on desktop on purpose (both strictly fix overflow/centring there): `chooseCardHeight` applies to any window
  ≤ 500 px tall, and `--board-col-center` centres popups at 50% when the desktop side menu is collapsed (they sat at
  37.75% over a full-width board before).
- Pre-existing, not ours: `mat-spec.test.mjs` "the committed 4×2 overlay is what the generator writes" fails on this
  Windows checkout (CRLF working copy vs the generator's LF splice) on pristine `main` too.
