# 095: Effects in 3D — scene light, lightning, and every flat-drawn move beat
Status: shipped (PR #371, merged 2026-12-13; self-approved one-shot)
Date: 2026-12-11 · Session: S-fx3d (branch claude/serene-ritchie-f8kk36)

## Problem
The user, verbatim (2026-12-11):
> why do lightning effects tend to look consistently flat? look at the lost zone lightning effect, the natures wrath lightning,, and thunderbolt. they all share clip arty themes.
> look at 0960
> Make everything 3d and properly detailed then. Then find all moves that are 2d drawn instead of 3d effects and convert them.

Answers to the scope questions (AskUserQuestion, same day): real scene light (light pools, lit card
faces, short cast shadows; it replaces the 183 flat vignette beats) · scope = all attack moves + the
Lost Zone rift + the shared card rim/heat glows (other board effects audited and filed) · conversion
per drawer · one-shot, results shown at the end.

Diagnosis (frames in `.agent/scratch/vfx-frames/`, 2026-12-11): lightning reads as clip art because
(1) every bolt and the rift are 2D lines laid on a plane under a near-top-down camera; (2) nothing in
the scene is lit by them — only card-shaped halos (cardHalo/cardEdge, the rim twin, the heat veil);
(3) bolt paths are one-octave zigzags (`boltPose`: evenly spaced points, one jag scale, stub forks);
(4) bolts fade in and out over 600 ms like a graphic (alpha ramp 10 % / 40 %, strobe 0.78–1.0);
(5) the rift seam is a smooth two-sine stroke with round caps over a light card, lit only by a
card-outline glow (frame 0960). The audit `scripts/fx/audit-flat-beats.mjs` found 1828 beats over 276
moves: 358 flat, 61 mixed (paths + emits), of which 183 vignettes and 236 others in 142 moves, 37
drawer kinds.

## Constraints
- D249: the FX composite never clips to white; light keeps its hue (tone.mjs). The relight obeys it.
- D231: element kits draw only with WebGL; the canvas kits stay the 2D fallback and the cast pass.
  Every conversion keeps the canvas path for the fallback (`elementsLive(ctx)` false).
- D103/D118: one clock — everything is a pure function of scene ms; no free rAF.
- House rules (vfx skill this-repo.md): no whiteouts, no floor rings round the attacker, no
  full-screen tints, one palette start to payoff, both seats, sequence never stack.
- Cosmetic only: no state, netcode or rules change. Node tests import no `three` except mesh pools.
- Card art is unlit MeshBasic (card-art-material.js: the key light washed faces out); foil faces are
  TCG Live RawShaderMaterials. Lighting them per material would touch every card shader.

## Current state
- `board3d/board-scene.js render()`: board pass to the canvas, then `fxLayer.render()`.
- `board3d/fx/fx-layer.js`: records the FX entries (gpu-canvas recorder + element kinds), copies the
  board when a kind needs it (`elements.captureBoard`), renders FX into a HalfFloat target after an
  occluder depth prepass, blooms, composites cover + light over the canvas (tone.mjs).
- `board3d/fx/elements/element-layer.js`: kinds registry (`ELEMENT_KINDS`), `emitter.emit(kind, params)`
  live only in lit passes; `needsBoard()` drives the board copy.
- `board3d/fx/elements/bolt.{js,mjs}`: capsule segments, MAX blend, crackle + strobe in GLSL.
- `netcode/mat-fx/moves/move-poses.mjs boltPose/boltPoses/boltAfterimage/boltStep`: the bolt path.
- `netcode/mat-fx/moves/elements/electric.js jagStroke`: bolt polylines → `bolt` segments (+ a glow sprite).
- `netcode/mat-fx/moves/move-drawers.js`: DRAWERS (canvas kits), `elementable(name, fn)` lets a kit
  replace a whole beat; `vignette` (flat shade donut), `bolt` drawer.
- `netcode/mat-fx/moves/scene-move-player.js`: one scene per attack; draws rim (`drawRim`) and heat
  (`drawHeat`) on the GPU canvas; `scene.cardFx` rim twin on the attacker mesh.
- `netcode/mat-fx/lost-zone-rift.{js,mjs}`: Canvas2D tear, lips and seam; `cardHalo`/`cardEdge`.

## Options
1. **How effects light the board.**
   A. three.js PointLights in the scene: lights the Standard table and piles, but card art is unlit
      MeshBasic and foil is raw TCG Live GLSL; every card shader would need patching, and changing
      light counts recompiles programs.
   B. Inject a shared `fxLit()` chunk into every board material: same reach problem for foil, many files.
   C. **A screen-space relight pass** in fx-layer: the board copy already exists (`captureBoard`);
      each canvas pixel is mapped to the table plane (camera ray ∩ stage z = 0) and multiplied by
      the effect lights there; one draw, every surface (art, foil, cloth, piles, Stadium ground)
      lit alike, no recompiles, idle cost zero.
   Pick C. Tradeoff accepted: every surface is treated as facing up (cards lie flat; a card tilted
   mid-knock is lit as flat), and the light multiplies the board's own colour (albedo ≈ board).
2. **Shadows.** A. point-light shadow maps (cube maps per light: 6 extra renders, SwiftShader cost).
   B. **Analytic**: up to 4 occluder quads (the scene's moved cards, at their lift) tested per light
   in the relight shader; a pixel whose ray to the light crosses a quad loses that light. Pick B:
   a card resting on the cloth casts no visible shadow from a light above it (physically right); a
   lifted, knocked or swooping card does.
3. **White under strong light** (D249). A. clamp per channel (white stays white, lit white = no
   change). B. **hue-keeping relit roll-off**: a relit colour whose brightest channel passes 1 is
   divided by it and leans toward white only as tone.mjs's `whiten` allows: a white card under a
   gold strike turns gold-white, never a white slab. Pick B (same rule as the FX composite).
4. **Bolt path.** A. more segments of the same jag (still one scale). B. **macro kinks + midpoint
   displacement** (two octaves at 0.38× and 0.16× of the macro jag, seeded per re-roll), branches as
   fractal polylines that fork once more. Pick B.
5. **Bolt timing.** A. keep the alpha ramp. B. **strike envelope**: on at full on frame one, each
   re-roll is a stroke whose brightness is seeded (a re-strike 0.55–1.0, one in four a dark gap
   at 0.12), the last 28 % of the beat is afterglow only (the last path, thin, decaying from 0.35).
   Pick B (electric.md: instant on, snap off, flicker by re-strike).
6. **Drawer conversion.** A. per move (142 moves). B. **per drawer**, user's pick: each drawer's
   element override (`elementable`) draws GL kinds; the canvas kit stays as fallback.
7. **New kinds.** The flat drawers fall in five shapes: energy tubes and rings (beams, rings,
   glyph strokes, coils, columns, chains, vines, ribbons, crescents, veils, tornado sheets), solids
   (volley stones, shards, props, bubbles, furniture), gases (dust, smoke, clouds, domes, storm
   cloud), charges (projectile, core/orbit charge) and ground (crack). A. one bespoke kind per
   drawer (37 shaders). B. **one new `tube` kind** (lit tube along a polyline: rebuilt round normal,
   Lambert from the scene's key direction, Fresnel rim, flowing interior noise, energy or matter mode,
   open or closed, taper, MAX-free premultiplied output) + the existing kinds (debris, smoke, plasma,
   sprite, bolt, waterBeam, flameJet) + one new `fissure` kind for cracks (a ground ribbon whose
   fragment fakes depth: two parallax walls, a lit far lip, an emissive floor). Pick B.

## Design
### D1 · Light and dim emits (pure half: `board3d/fx/elements/fx-light.mjs`)
- `emit(ctx, 'light', { at:{x,y,z} stage px, rgb:[r,g,b] 0–∞ (intensity folded in), radius:px })`.
- `emit(ctx, 'dim',   { at:{x,y,z}, radius:px, amount:0–1, tint:[r,g,b] 0–1 })` — what the light at
  that spot becomes (1,1,1 = no change); used by storm darkening and the vignettes.
- `emit(ctx, 'occluder', { corners:[4 × {x,y}], z:px })` — a card quad at height z.
- `normalizeLight / normalizeDim / normalizeOccluder` validate (non-finite or ≤0 radius → null).
- Caps: `MAX_LIGHTS 12`, `MAX_DIMS 4`, `MAX_OCCLUDERS 4`; overflow keeps the strongest
  (lights by max channel, dims by amount) — `keepStrongest(list, cap, weight)`.
- `lightFalloff(d, r) = sat(1 − (d/r)⁴)² / (1 + 16 (d/r)²)`; lambert `max(0, (Lz − pz)/d)`;
  `relit(board, lights, dims, p)` in JS mirrors the GLSL for tests.
- `relitRollOff(c)`: peak ≤ 1 → c; else `mix(c / peak, 1, TONE.whiten · smoothstep(whitenFrom, whitenTo, peak))`.

### D2 · The light kind and the relight pass (`fx-light.js`, `fx-layer.js`)
- `defineLight()` registers as kind `light` (and `dim`, `occluder` aliases through one collector) in
  `ELEMENT_KINDS`; it draws nothing (empty Group), `needsBoard()` is true while it holds any light
  or dim, `finish(uniforms)` packs arrays into `RELIGHT_UNIFORMS` (uLights[12] vec4 pos+radius,
  uLightRgb[12] vec3, uLightCount; uDims[4] vec4, uDimTint[4] vec4(rgb, amount), uDimCount;
  uOccluders[4×2] vec4 corners + vec4 z, uOccluderCount).
- fx-layer: after bloom, before the composite, when the collector is non-empty: draw a full-screen
  triangle into the canvas with the board copy: `out = relitRollOff(board × dimFactor × (1 + Σ L))`,
  replacing the pixel (blending off). Pixel → stage: `uInvViewProj` (camera), `uWorldToStage`
  (inverse of stageToWorld): near/far points, ray ∩ z = 0. A pixel whose ray misses the plane
  (horizon) is left as board.
- Occluders: for each light, `q = p + (L − p) · (z_occ / L_z)`; q inside the quad and p outside the
  quad's own footprint → that light × 0.12 (soft edge 3 % of the card width).

### D3 · Lightning
- `boltPose` keeps its contract (`points`, `branches[]` polylines, `alpha`, `width`); points come
  from `fractalBolt(start, end, { kinks: segments, jag, seed })`: macro points at seeded fractions
  (spacing 0.6–1.4 of even), offset ±jag·h; two midpoint-displacement octaves (0.38, 0.16 of
  jag·h·segmentShare). Branches: `branches` count, each a fractal polyline (kinks 3) of reach
  0.25–0.55 h leaving at 25–55° from the trunk's local heading, each forking once more (reach 0.5×)
  on a seeded 50 %. All seeded by `seed + step·7919` as now.
- `boltPose.alpha` = `strikeEnvelope(elapsedMs, beatMs, rerollMs, seed)`; `boltAfterimage` keeps
  the previous re-roll; during the afterglow tail only the afterimage draws (alpha 0.35 → 0).
- `bolt.js` fragment: strobe range 0.55–1.0 (from 0.78–1.0).
- `electric.js jagStroke`: emits `light` at the strike end (z +0.35 h, rgb = body × 2.6 × alpha,
  radius 2.2 h) and at the trunk's middle point (× 0.7, radius 1.4 h); the flat glow sprite at the
  end goes.

### D4 · Card glows and vignettes become light
- `scene-move-player.js`: with elements live, `drawRim`/`drawHeat` are not drawn; instead the
  attacker's charge emits `light` (hot × 1.8 × glow, z 0.6 h over its centre, radius 1.7 h) and the
  defender's heat emits `light` (hot × 2.2 × heat, z 0.5 h, radius 1.9 h); the moved cards emit
  `occluder`s at their drive lift. The attacker's `scene.cardFx` rim twin is no longer requested.
- `vignette` gets an element override (`_shared-beats.js`): `dim` at the target (radius = the pose's
  outer radius, amount = alpha × 1.4 clamped to 0.6, tint = the material shade lifted 25 % to white).

### D5 · Lost Zone rift
- Lips: `bolt` segments along the tear outline in the rift palette (hot = RIFT hot, glow = body),
  width 0.03 h, crackling; the void stays a cover fill (matter), with an inner-wall band (the outline
  shrunk 12 % and shifted 4 % of h toward the screen's bottom, deep → black gradient) and stars
  offset by depth parallax (0.03 h per depth unit toward the screen's top).
- Seam: `bolt` along `tearSpine` displaced by `fractalBolt` jitter (kinks 8, jag 0.05) with the
  strike envelope over SEAM_HOLD + 2 τ; the scar keeps its thin stroke as fallback only.
- `light`: violet at the pile (z 0.4 h, radius 2 h) ∝ opening and a seal flash (× 3, decaying τ 90 ms);
  `cardHalo`/`cardEdge` drawn only when elements are not live.

### D6 · Drawer conversions (one element override per drawer; canvas kit stays fallback)
| Group | Drawers (flat/mixed count) | Kinds | Representative moves to render |
|---|---|---|---|
| G1 tube | beam:solid 20, beam:segmented 8, beam:helix 5, beam:widening 10 (path parts) | tube (energy), bolt inside segmented | solar-beam, psybeam, aurora-beam, dragon-breath |
| G2 rings & strokes | ring:face 3, ring:floor 2, shockRings 1, glyph 16, glyph:heart 3, hoopCoil 3, skyColumn 8, chiCrescent 9, auroraVeil 2, chain 1, grip 1, vine 1, darkRibbons 4 | tube (closed / open), light | disarming-voice, hex, max-mindstorm, g-max-rapid-flow, malignant-chain |
| G3 solids | volley 16, shards 13, prop:* 6, shade:bubble 2, hauntedFurniture 2 | debris, sprite (leaves/petals), tube (matter) for stems/roots | razor-leaf, diamond-storm, max-overgrowth, max-quake, max-phantasm |
| G4 gases | terrain:dust 16, smoke 10, cloud 8, stormCloud 3, darkDome 6, tornado 2, wyrmTornado 4 | smoke, haze, tube (wind sheets) | earthquake, close-combat, seed-flare, max-lightning, max-darkness, max-airstream |
| G5 charges & ground | projectile 11, coreCharge 11, orbitCharge 4, rain 3, terrain:crack 22 | plasma, fireball, sprite streaks, fissure, debris | psycho-cut, rock-blast, max-flutterby, petal-dance, earthquake |
Each group: the audit shows its drawers `3d` for every material listed; the seven frames of each
representative move scored ≥ 4 on Volume & depth and Light & value (vfx-design rubric).

## Edge cases & failure modes
| # | Case | Expected behavior | Covered by |
|---|---|---|---|
| 1 | No lights or dims emitted this frame | relight pass skipped; board copy only if another kind needs it | [x] fx-light.test `the collectors are element kinds…` (needsBoard false empty) |
| 2 | Bad light params (NaN, radius ≤ 0, missing at) | dropped, emit returns false | [x] fx-light.test `normalize rejects malformed…` |
| 3 | More than 12 lights / 4 dims / 4 occluders | strongest kept | [x] fx-light.test `keepStrongest keeps the cap heaviest…` |
| 4 | Two scenes overlap (queue misuse) | lights summed, still capped | [x] covered by #3 (caps hold whatever the source) |
| 5 | WebGL lost / Canvas2D fallback | no emits; canvas kits draw rim, heat, vignette, rift as before | [x] elements-routing `a vignette dims the scene…`; volume-beats `keep their canvas drawing…` |
| 6 | Lit white card | gold-white, never (1,1,1) clipped slab | [x] fx-light.test `relitRollOff keeps hue…` |
| 7 | Pixel ray parallel to the table (horizon) | board unchanged | [x] fx-light.test `stagePointOnTable…` |
| 8 | Far seat (board turned 180°) | same maths via camera matrices | [x] shared maths (camera matrices); far-seat frame left to the user's localhost look (Look at) |
| 9 | Reduced motion | lights still drawn (they carry the hit), no flicker strobe change needed | struck — the envelope is pure; lights carry the hit and stay on |
| 10 | Bolt seed / re-roll determinism | same seed + ms → same path both clients | [x] move-poses `fractalBolt has bends inside its bends…` |
| 11 | Bolt with segments 1 or jag 0 | straight line, no NaN | [x] move-poses `fractalBolt…` (one kink / zero length) |
| 12 | Strike envelope at beat start | full on at ms 0 of the beat | [x] move-poses `strikeEnvelope is on in full at once…`, `strikeTailAt…` |
| 13 | Rift with no cards | opens, seals, lights, ends at timeline.ms | [x] lost-zone-rift.test `the rift lights the board…` + timeline tests |
| 14 | Occluder pixel inside its own footprint | lit, not shadowed | [x] fx-light.test `a lifted card shadows the cloth beyond it…` |
| 15 | Hidden info | untouched: lights carry no card data | struck — no card data flows |

## Test plan
Unit (`node --test`): fx-light.test.mjs (normalize, caps, falloff, relit, roll-off, ray-plane,
occluder), move-poses tests for fractalBolt/strikeEnvelope, electric kit emits a light, vignette
override emits a dim, scene-move-player emits lights instead of rim/heat when live, rift lights.
`scripts/fx/__tests__/audit-flat-beats.test.mjs`: after G1–G5, no beat is `flat` or `mixed`.
Shader: `pnpm fx:check-elements` (new kinds) — SwiftShader compile and draw. Visual: seven frames
of Thunder, Nature's Madness, the rift, and each group's representative moves, scored.

## Migration / rollout
n/a — cosmetic client code. Revert path: revert the branch's commits; no data.

## Work plan
| Slice | Files | Signatures & data | Tests: input → expected | Rulings | Green when |
|---|---|---|---|---|---|
| 1 light rig | create board3d/fx/elements/fx-light.{mjs,js}, fx-light.test.mjs; modify elements/index.js, fx-layer.js | D1, D2 | empty → no board; NaN radius → null; 13 lights → 12 strongest; white × gold → peak 1, b < 1; ray parallel → null; own footprint → lit | n/a | tests + fx:check-elements green |
| 2 lightning | move-poses.mjs (fractalBolt, strikeEnvelope, boltPose), electric.js, bolt.js, move-drawers.js (borrowed bolt light) + tests | D3 | seed same → same points; segments 1 → 2 points; envelope(0) = 1; tail → trunk alpha 0; jagStroke emits ≥1 light | n/a | node tests; Thunder + NM frames |
| 3 glows & vignette | scene-move-player.js, _shared-beats.js + tests | D4 | live → no rim/heat paths, lights emitted; vignette live → 1 dim, 0 vertices; fallback → paths | n/a | tests; frames |
| 4 rift | lost-zone-rift.{js,mjs} + test | D5 | seal ms → light rgb peak; lips emit bolt | n/a | tests; rift frames |
| 5–9 G1–G5 | per D6 group: elements/*.js, new tube/fissure kinds | D6, D7 | audit: group drawers 3d | n/a | audit + frames scored |
| 10 gate | scripts/fx/__tests__/audit-flat-beats.test.mjs | — | rows flat+mixed = 0 | n/a | full test |

## Deviations (Builder appends here during build)
- Slice 2 (cosmetic): the relight adds each light × max(board, LIT_FLOOR 0.18) instead of × board:
  the board copy is the cloth as the dim room lights it, so a near-black cloth took no visible pool.
- Slice 2 (cosmetic): `strikeTailAt` — a bolt beat holding the contact frame strikes through it
  (+90 ms) before its afterglow; a fixed 72 % tail left Nature's Madness in afterglow at the hit.
- Slice 3 (cosmetic): dims take an `inner` radius (vignettes keep the card lit: a spotlight).
- Slice 4 (cosmetic): star parallax dropped (a still frame shows no parallax; the stars already
  drift); the lips keep 35 % of their light at the tips (a dark ragged lip read as torn paper);
  the seal flash is ×2.4, not ×3.2 (it washed the pile card). Main had restyled the rift's 2D strokes
  (efdaa545) after the diagnosis; that look stays as the fallback.
- Slices 5–8 (structural, re-pinned): the G1–G5 grouping by drawer gave way to the audit's own
  attribution (`--methods`): flat paths came from (a) the 065/092 units → `drawUnit` emits lit
  volumes (_volumes.js); (b) kit methods missing an element form (grass/petal body, glow,
  projectile; stone glow; five sigils → _sigils.js); (c) drawers painting paths themselves →
  shared element beats (_volume-beats.js); (d) the 092 Max drawers → `elementsLive` branches in
  their own files. Slice 5 = kinds + units + kit gaps, 6 = (b)+(c), 7 = (d), 8 = the audit gate.
  No `fissure` kind: a crack is a `rod` with `groove: true` (lit on its far wall), which the
  sigils and terrain share. Beam lights take the body colour and stay ≤ 1.6 h: steel's near-white
  hot colour at the beam's width-scaled radius fogged the whole board (frames c-steel-beam).

---
Self-approval checklist:
- [x] Every constraint traceable into the Design section (D249 → D1 roll-off; D231 → fallbacks D4–D6)
- [x] Every edge-case row has an expected behavior (or a written strike reason)
- [x] Interfaces fully named and typed
- [x] Slices each ≤1 session and independently green
- [x] Slice rows pinned (G1–G5 carry their drawer lists, kinds and representative moves)
- [x] No section reads "TBD"

## Acceptance
| # | Criterion (the brief's words) | Evidence |
|---|---|---|
| A1 | Lightning (Lost Zone rift, Nature's Madness, Thunder) no longer clip-art: 3D and properly detailed | frames thunder-r3, nm-r3, rift-r2 (fractal forked strikes, board lit, crackling seam); the user's look decides |
| A2 | "Make everything 3d": effects light the scene (pools, lit faces, shadows), card-shaped glows gone | fx-light.test, scene-move-player `lights replace the rim and heat`, `a lifted card shadows the lights`; frames r3 |
| A3 | "Find all moves that are 2d drawn": the audit lists them | audit-flat-beats.mjs: 142 moves / 419 beats flat or mixed at start (+183 vignettes) |
| A4 | "…and convert them": no move beat drawn flat or mixed with WebGL | audit-flat-beats.test.mjs: 1805 beats 3D, 0 flat, 0 mixed |

## Assumptions
- (assumed) "Nature's Wrath" = Nature's Madness (Tapu signature); "Thunderbolt" = the electric sky-bolt family (Thunder spec), the only bolt a Thunderbolt-named attack plays.
- (assumed) Card art stays unlit by the key light (card-art-material.js); only effect light changes it.
- (assumed) The 2D canvas kits stay as the no-WebGL fallback (D231), so "converted" means the WebGL path.
