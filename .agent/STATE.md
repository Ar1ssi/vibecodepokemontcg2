# State — the single source of "now". Edited only in commits that land on main. Cap: 25 lines.
<!-- Keep exactly these sections. Pointers, not lists: the backlog lives in ISSUES.md (top = next).
     Every stale line here taxes every session. History belongs to git log (commit messages are the
     journal). Contradicts git log? Trust git: rebuild from `git log -20 main`. -->

Focus: Mobile play (097, D287–D290): phones/tablets get TCG Live's battle screen — body.touch-hud (`?hud=touch|desktop|auto`), the sidebox as a drawer (bottom sheet upright), gear/LOG/END TURN, notice toasts, touch gestures (400 ms hold = card menu, hand tap = big card), TCG Live's flat hand, a portrait table under a 1:1 camera, the deck builder on a sideways phone.
  Before it: effects in 3D (095, D277–D280): effects relight the board, bolts strike fractal and forked, every attack beat draws lit volumes. Rules-compendium conformance (075, D271–D276); deck card data by identity (D269), round-numbered turns (D270), the off-mat Lost Zone pile and rift FX.
  Earlier: Distortion World (094, D265–D268; `pnpm audit:distorted`); one in-play accessor (093, D264; twin audits D263); Gigantamax and Max Moves (D260, D261); 089 VFX (D248/D249), Tera/Mega (D259); unified logging (088, D254–D257); code-health pass (D251–D253).
Active: Render: set ADMIN_PASSWORD or the admin UI stays off. Distortion World waits on the user: publish its new text (I310, inert until then), confirm ruling R19 (Cloud Nine) and the no-cancel focus question (D266).
  Localhost checks — 097 on a real phone over the LAN, both orientations (load a deck in the drawer, drag from the hand, hold for the menu, tap the Active, End Turn), or `?hud=touch` in a desktop browser; the opening deal from both seats (PR 376: the opponent's shuffle, hand, Prizes and Active fly in like yours); the deck builder's card-text bar (PR 373); 095 (frames: .agent/scratch/vfx-frames/ in its worktree): Thunder, Nature's Madness, the Lost Zone rift's seal, Steel Beam, Disarming Voice's rings, any Max Move, both seats; the off-mat Lost Zone pile and its rift over the Stadium boards, turn labels as rounds (D270); Distortion World (swapped board, cue from both seats, sound; the sidebox Attack button now opens the attack overlay); log export (Options → Export full log; `node tools/log.mjs summary <file>`); 089 look (12 attacks, a Prize take, a shuffle, a switching attack); Tera/Mega
  entries (both seats), Gigantamax entry (a VMAX evolve, D260), Max/G-Max Moves (a VMAX's Max/G-Max attack; strip: `MOVES=max:<id> GPU=1 rec-move-strip`); signature pass (any legendary's signature attack, e.g. Nature's Madness, Fusion Bolt/Flare, Dark Void, Spectral Thief); the 22 restored Stadium boards (`?stadiumEnv=<key>`); deck box deal (073 rev B); 085; first custom-set publish; 088 `Client: bundle`, `KEEP_AWAKE`; I266, 074.
Next: maintain.md is due (caps over). 097 follow-ups I329 (portrait numbers from a mobile build), I330 (End Turn on your turn only). I283 (P1, D246); I322 (a 2-Energy Special Energy counts once in per-Energy bonuses), I317 (Climactic Gate), I313 (oracle gate red on main), I315 (Pokémon Catcher's coin); 075 leftovers I318–I321; I309, I308 (found by the twin audits); I294 (socket handlers uncaught), I295 (undo view dropped); I284 (e2e scripts), I291 (review 087, 078/079), I290 (formatting: the user's call),
  I287/I288, I282; tune 089/092 from the user's verdict (092's water-ice misses: its § Deviations); I264, I259, 072 coin prompts, I239, I227; ETB (057) slice 6.
Blocked: I86 needs design approval (029 30th Celebration); I87 needs the user's description; I235 needs a face-down-card design.

## Watch-outs (≤5)
- Gates after engine changes: `pnpm audit:oracle`, `audit:abilities`, `audit:trainers`, `audit:attacks`; GX scope: `node scripts/audit-gx-oracle.mjs` (~25 s). Live TCGdex: `pnpm test:live`. Harness caps: `pnpm harness:check`.
  `StackReadError` in a test = a printed field read off the Basic under an Evolution: read `inPlayView`/`evolvedView`, or `cardItself` when the text means that one card (093).
- FX checks: `pnpm fx:check-elements` (every element shader in Chromium, GL errors by step; GLSL3 has no gl_FragColor: `out vec4`);
  stills/videos via `.claude/skills/fx-preview/rec/rec-*.mjs` (`PORT=4100 pnpm start`; SwiftShader). One harness at a time.
- three.js is vendored; node tests import it only for mesh pools (card-mesh-flight.test): pure math stays in .mjs; bump only via
  `scripts/vendor-three.mjs` (test checks bytes). Box art: rerun `scripts/build-battle/vendor-box-art.mjs`.
- Bash heredoc eats `\` and mangles é → use the Edit/Write tools. Primary working copy is CRLF.
- Custom sets: local folder reload and bucket publish (D228; `--unpublish <set>`); cardback renumbers ids, so key on names (D252); run `node scripts/custom-sets/check.mjs` before
  committing a set. KO event names the root Basic (origins.knockoutStack); opacity on a preserve-3d card flattens it: fade the host (043).
