# Area: netcode (client transport, authoritative view adapters, mat FX)
<!-- Cap 60 lines. Moved out of MAP.md on 2026-09-24 (S286) to keep MAP under cap.
     Server side: server/server.js (HTTP + Socket.IO) → server/game/room.mjs (GameRoom: applies
     commands to shared/engine state, sends per-player views); deck-packet.mjs, sync-check.mjs beside it. -->
Purpose: how client actions reach the server and how server views/events render back.

## Action transport (relay-era pipeline, still used under server authority: design 087)
client/src/initialization/socket-event-listeners/socket-event-listeners.js — all inbound socket handlers; sync orchestration
client/src/setup/general/process-action.js — appends to action log, increments counter, emits pushAction/requestAction
client/src/setup/general/accept-action.js — 59-entry action→function dispatch table; the command vocabulary
client/src/initialization/global-variables/global-variables.js — `socket` + `systemState`; note `initiator` getter reads a CSS class

## Reconnect / desync
client/src/setup/netcode/peer-log-catchup.js — DOM-free peer-log request/response/replay logic
client/src/setup/netcode/request-action-queue.js — counter-ordered requestAction buffer (design 002
slice 1.2); gap open past 2s falls through to peer-log-catchup instead of misapplying
client/src/log/sync-log.js — `logSync`/`logDecision` for the legacy call sites, now entries (`sync`, `decision`) in the unified log → .agent/areas/logging.md
client/src/setup/general/sync-action-args.mjs — normalize emit/hint/RNG args across local vs replay
client/src/setup/netcode/sync-check.js + server/game/sync-check.mjs — desync detection (design 002
slice 3.11): client heartbeat sends per-zone hashes, server names first divergent zone, recovery
routes into peer-log-catchup.js above (no second recovery mechanism). `viewBackedGetZone`
(client) and `excludeOwnerSecretZones` (server) added S64/I24: hashes read through
`apply-view.js`'s view cache, not legacy `zoneArrays` (never populated), and `deck` is dropped
from the comparison (owner-secret, O4-A/I5)

## Authoritative adapters
client/src/setup/netcode/authoritative-dispatch.js — gated-action dispatch primitive (design 003
slice 0): cardRegistry-sourced card hints + emitAuthoritativeCommand; processAction injected, not
imported. Fails open to the legacy body when a command cannot be translated (D12)
client/src/setup/netcode/prize-picker-adapter.js — injected `prizePicker`: shows a server prize pendingChoice as the fly-up prize fan (actions/zones/prize-take-prompt.js, D46)
client/src/setup/netcode/choice-gate.mjs — a newly arrived pendingChoice's UI waits for its batch: FX queue idle, knockout scenes landed, attack scene over (9 s backstop); applyView holds it on `options.whenChoiceMayOpen` (advisory-animations.js)
client/src/setup/netcode/mat-picker-adapter.js + mat-pick-request.mjs — injected `matPicker`:
  routes a server pendingChoice whose options are all in-play Pokémon (single- OR multi-pick)
  to the legacy click-the-card UI (`rules/mat-picker.js`) instead of the carousel (design 016/017,
  D59/D60); covers retreat, Escape Rope, Boss's Orders/Switch, heals, and attack snipes
client/src/setup/netcode/manual-card-commands.mjs — pure planner for the manual board tools
  (damage/conditions/rotate/type/ability marker) from a registry card; manual-card-dispatch.js emits them
view-card-vocabulary.mjs `stampHolderState` — landmine: menu/glow/manual tool reads 0 damage on an evolved Pokémon → state is on the root, the tapped card is the top Evolution → `layoutCardStack` stamps the root's `HOLDER_STATE_FIELDS` on the visible card (add new root-state fields there);
  server side the manual damage/condition/rotate commands aimed at a top Evolution act on the root (reduce/board.mjs `stateHolderRef`)
client/src/setup/netcode/deck-peek.js + deck-peek-request.mjs — "look at top/bottom N cards":
  `peekDeck` socket request (server/game/room.mjs `peekDeck`, shared/engine/view.mjs `deckPeekFor`),
  shown in the card picker; picks leave the deck as moveCard commands (design 012, D49)
client/src/setup/netcode/turn-order-call.js — transport for the server-owned opening coin (TCG Live flow: call,
flip, the winner chooses first or second; designs 013, 072): turns `turnOrderCall`/`turnOrderFlip`/`turnOrderResult`
and both `*Rejected` messages into `rules-turn-order-*` DOM events and caches flip and result for a late reader;
registered from socket-event-listeners.js, NOT the rules bridge, because the call arrives while setupPrizes() is
still awaiting dealOrder (D50). Server side: server/game/turn-order-transport.mjs (messages, answer timeouts).
client/src/setup/netcode/card-stats.js — sends printed card data (hp/attacks/types/weakness/
resistance/retreatCost/stage) to the server as the `cardStats` command (D15, I26); without it the
server cannot adjudicate a knockout. Sent from build-deck.js once ensureCardData settles
client/src/setup/netcode/server-battle-log.mjs + server-battle-log.js — server advisory event →
battle-log text under server authority (design 021/I71): pure mapper composes attack-announcements.mjs,
the DOM caller appends; wired as `onAdvisoryEvent` in socket-event-listeners.js, both clients phrase
from their own `playerId`. Needs the server's `trainerPlayed` event and non-Pokémon `cardAttached`

## Mat FX
client/src/setup/netcode/mat-fx/ — mat cosmetic effects (design 022, D94; polish design 026, D103: WAAPI via sampleKeyframes, particles.mjs, fx-colors.mjs, impact queue in combat-pose): dispatcher.mjs (guards), index.js (registry), combat/status/lifecycle/flow(.js + *-pose.mjs), origins.mjs (pre-diff snapshots), entry.js + entry-kind.mjs (Mega/Tera/Gigantamax signature entries, design 027; D259: designs 035–037's Canvas2D scenes on canvas stages through the stage-post.js bloom pass, each returns its hold and aligns the evolve sample to its burst; D260: every VMAX plays gmax-entry.mjs — Dynamax column, the card mesh's own swell via scene.drive, crimson cloud crown, red lightning) + tera-crystal.mjs (orb, flash, jewel, glass crystal cluster, burst) + mega-orb.mjs (keystone orb, glossy cracked shell) + mega-vortex.mjs/energy-ribbon.mjs (the burst's light-ribbon vortex) + entry-pose.mjs/entry-art.mjs (Mega hex field, lens, flash; DOM) + tera-palette.mjs (per-type crystal colours) + tera-skin.mjs/.js (persistent Tera coat, reconciled on `board-view-applied`; `formTeraSkinAt` times it inside the entry; drawn by board3d/tera-coat.mjs via overlay-meshes.js); canvas-stage.js (shared `playCanvasStage`, D154) + evolve-scene.mjs/.js + devolve-scene.mjs + evolve-geometry.mjs + tcgl-fx.mjs + tcgl-canvas.js (TCG Live Card_Evolution/Card_Devolution rebuilt from the E:/TCGLive_Extract prefab dump, textures in assets/fx/evolution, design 066, D207); opp-play.mjs/.js (opponent Trainer/Stadium TCG Live preview, design 043, D157); draw-scene.mjs/.js (TCG Live draws: your spread/preview, opponent sleeve flights; batched by image-logic/draw-flight.js, design 044, D158); prize-fan.mjs (prize pick fan arcs; picked prizes hand off to the draw scene, design 045, D159); deck-reveal.mjs/.js (a deck → hand reveal replays 043's preview from the deck via the reveal spot into the hand, both seats; planned by advisory-animations.mjs `deckRevealRuns`, design 059); deck-box.js + deck-box-stage.js (three) + deck-box-math/-gate/-state.mjs (both deck boxes in the blurred band; at both-ready each deals its deck onto the deck spot, the opening coin waits on deck-box-gate, design 073);
  primitives in image-logic/mat-fx.mjs; css/mat-fx.css (parent overlays); deck-constructor/mat-tilt.mjs
  Design 024 (D146–D148): fx-queue.mjs + fx-holds.mjs pace each advisory batch (dispatcher returns each plan's hold); fx-audio.mjs/.js plays the sampled TCG Live cues only, no synth fallback since 2026-12-03 (design 064, D203: sfx-cues.mjs → sample-bank.js; samples committed in assets/sfx, regenerated by `pnpm sfx:import`);
  banner.js shared banner (turn/ability/attack-name); prize/coin effects; toggles owned by image-logic/fx-settings.mjs/.js (mirrors fx-off into iframes). Combat hits still land on the lunge's impact (combat.js `afterImpact`).
