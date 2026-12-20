# 098: The HTML board on phones and tablets
Status: shipped (2026-12-20) — `patch/mobile-2d-board`, merged to main
Date: 2026-12-20 · Session: mobile-tcgl follow-up (user present)

## Problem
On the user's iPhone (Chrome on iOS, i.e. WebKit, many tabs open) the three.js board loses its WebGL context under
GPU memory pressure and the tab reloads when overlays open. Context-loss recovery and a phone GPU budget
(a9d7d2279) made it survivable, not reliable. The user asked: "just make it 2d on mobile", then picked "HTML board,
no WebGL" over "a flat view of the 3D board" (AskUserQuestion, 2026-12-20).

## Decision
Phones and tablets (the touch HUD, design 097) run an HTML board; every other page keeps the three.js board (D220).
`?board=2d|3d` overrides and sticks (localStorage `ptcg-board-mode`); `?board=auto` forgets it (board-mode.mjs).
The old iframe board (deleted in 074 G3) is not revived: the HTML board is the three.js board's pipeline drawn as DOM.

## Shape
- `board2d/board2d.js` boots instead of `board3d.js` (front-end.js): each `board-view-applied` view → `boardModelFrom`
  → `flatLayout` / `portraitLayout` (+ `withBenchCapacity`) → `board2d-scene.js`. The same layouts the 3D board uses,
  seen from straight above, one flat px to one CSS px, the seam on the screen's centre line (`board2d-geometry.mjs`
  `screenFrame`): in landscape the near hand strip's edge is the screen's bottom (half.h = half the screen); in portrait
  `portraitLayout` was already laid out for a 1:1 camera centred on the seam.
- The scene draws mats (`matHalves`: table-mesh.js fitHalf as CSS backgrounds, the far half turned 180°), drop lights
  (`zonePlaneRects`, moved to `board3d/zone-planes.mjs`), pile stacks and counts, and one element per posed card
  (`posesFor`) with its overlays from `overlay-plan.mjs` (damage counter, condition markers, ability tab, Energy
  tokens, the hand stack's "×N"). Cards slide between poses on a 180 ms CSS transition.
- Input is `board3d/board-input.js` unchanged, on the layer: the scene answers `hitTest` (turned card boxes, top
  first, then piles, then zone footprints — board-scene.js's order), `liftCard`/`moveLifted`/`dropCard`,
  `setZoneHighlight`/`setCardHighlight`, so taps, double-taps, the 400 ms hold menu and drags behave as on the 3D board.
- The mirror (board-mirror.js) stays the hidden logic DOM: `mirror.sync` gets the scene's rects and zone rects, so the
  hand labels, coin slot, popups and DOM consumers of mirror rects land where the cards are drawn.
- `board3dActive()` stays false, so every 3D-only effect (attack FX, Stadium boards, deck boxes, board foil) is off on
  phones. `boardSceneActive()` (3D or HTML board) replaces `board3dActive()` where the question is "does a scene own the
  layout": apply-view's px layout, hydrate-holo's foil views, full-view's attached-cards path, the DOM status loops.
- Card images use the host's small print (`smallCardSrc`: pokemontcg.io `N.png`, TCGdex / custom sets `low.*`), falling
  back to the full image on error: each full-size image decodes to megabytes on the phone.

## Out of scope
Attack and board FX on phones; Stadium boards; the deck-box deal (the dealt cards show when the deal's hold ends,
~1.5 s); a 2D board on desktop by default.

## Verification
`node --test client/src/setup/board2d/__tests__/*.test.mjs` (geometry, mode). `pnpm test:board2d`: a touch phone in
both orientations deals a solo game; HTML board on, zero WebGL contexts, both hands drawn, drags to Active / Bench /
attach (token drawn), a tap identifies a Bench card, a hold opens the card menu, a drawn card hides < 2 s.
