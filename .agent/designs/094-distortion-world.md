# 094: Distortion World — a Stadium that swaps the Bench and the Active Spot
Status: shipped (2026-12-09) · R19 awaits the user's confirmation · the card is inert until the set text is published (I310)
Date: 2026-12-09 · Session: S-cloud (branch claude/optimistic-clarke-2iv4hq)

Source text (directive 7: unreleased Homebrew card, the user's second scan of 2026-12-09, verbatim):

> While this Stadium is in play, each player's Bench is treated as their Active Spot, and each
> player's Active Spot is treated as their Bench. Any of a player's Benched Pokémon can attack any
> of their opponent's Benched Pokémon. Apply Weakness and Resistance for Benched Pokémon.
>
> If this card is played and either player has only 1 Pokémon in play, that player moves that
> Pokémon to their Bench.
>
> When this card leaves play and a player's Active Spot is empty, that player moves 1 of their
> Pokémon to the Active Spot.

User ruling, same day: "Attacks should let you pick the target."
Older wordings (first scan; the PR 355 text behind I310, "neither Active Pokémon can attack or be
attacked…") are superseded and are not recognized by this design.

## Problem
Distortion World is unimplemented (I310). Its first sentence exchanges the two zones every rule
and every card text is written against, so up to five Pokémon per side are "Active" at once. The
engine assumes exactly one Active per side in several hundred places. The user asked for a plan
covering every contingency, with switching attacks and Active-targeting Trainers examined by name.

## Constraints
- Server-authoritative pure reducer `applyCommand(state, command, rng)`; replay and `undo` re-run
  the command log and must reproduce the same hashes (`server/log/replay.mjs:44`).
- Homebrew features key on card text, never on a `customhb-NNN` number (D252: ids renumber).
- Evolved Pokémon are a Basic root plus attachments (D40); reads go through
  `shared/engine/pokemon-in-play.mjs` (D264) and the test-run stack guard stays green (D263).
- Card text is looked up, not recalled: every ruling below cites a corpus row.
- Engine changes ship with failing-first tests; the diff gets an independent review before `main`.
- The stored state, the view and the wire stay **physical** (the mat draws an Active Spot and a
  Bench row); no client may need to know roles to render a board correctly.
- No new dependency. No DB migration (rooms are in memory; nothing persisted changes shape).
- With no role-swap Stadium in play the engine path must be byte-for-byte what it is today.

## Current state
Facts read this session.
- `shared/engine/reduce.mjs:154` `applyCommand` → `guardStacks(state, () => applyCommandToState(...))`:
  shape check → `validateLegality(state, command)` on the un-cloned state → `cloneGameState` →
  handler switch → tail settles (486–533; `undo` returns early at 486, replaying through the
  public `applyCommand` at 111).
- One Active is assumed by: `activeOf(player)` (`pokemon-in-play.mjs`, 68 uses in `effects/`), 27
  `active?.find(isRoot)` + 4 other `.find(` reads in `reduce/`, 2 + one `[0]` in `effects/`, 21
  `rootsIn(...active...)` sites. Direct zone reads overall: `reduce/` ≈257 in 15 files, `effects/`
  ≈116, `rules/` ≈12, plus ≈59 `findCard().zoneId` compares and ≈50 literal `['active','bench']` loops.
- Attack: `reduce/legality.mjs:548 resolveAttacker` (Active, or a Benched root whose attack carries
  `BENCH_ATTACK_CLAUSE`); gate 1315–1479; `reduce/attack.mjs:1078 attackCommand` (defender =
  `payload.targetInstanceId` if given, else the opponent's Active); `reduce/shared.mjs:46`
  `activeAttackMarkers` (empty for a card outside `zones.active`); `reduce/attack-steps.mjs:899`
  `attackResumeContext` (attacker looked up in `zones.active`); `reduce/attack-damage.mjs:1086`
  `applyAttackTargets` (`zoneId === 'bench'` → flat damage, no Weakness/Resistance).
- Switching: `effects/attack-steps.mjs:288–440` (`swapActive`, `atkSwitchSelf`, `atkGust`);
  `effects/executor.mjs:1413–1700` (`switchOwn`, `switchAbility`, `switch`, `switchOpponent`,
  `switchOpponentOut`); Escape Rope is parsed as `switchOpponentOut` + `switchOwn`
  (`rules/trainer-effects.mjs:2440`); `reduce/retreat.mjs:190 applyRetreatSwap` (benching cleanup at 278–283).
- Knock Out and promotion: `reduce/knockout.mjs` `handleKnockout` (672–681 sets `promotionPending`),
  `settlePromotionChoices` (720: drops the marker when the Active zone is non-empty or the Bench is
  empty, auto-promotes a single candidate, else a `promote` choice), `stampActivePromotions` (829),
  `settleBenchLimits` (1695).
- Between turns: `reduce/turn.mjs:673 resolveCheckup` visits one Active per player.
- Stadium plumbing: `rules/ability-combat.mjs:2501 stadiumEffectsPrevented` (Dragonite ex Not For
  You shields the holder's opponent), `:2518 stadiumFor`, `:2634 benchLimitOfSide`;
  `rules/stadium-prizes.mjs` is the precedent for a text-keyed Stadium with a leave-play effect run
  from the tail (`settlePrizeStadium`).
- Direct pushes into a zone: Active ×5 (`effects/attack-steps.mjs:2235`, `effects/trainer-steps.mjs:2075`,
  `2954`, `4084`, `5383`); Bench ×15 (`trainer-steps` 7, `executor` 3, `knockout` 2, `ability` 1,
  `attach` 1, `choice` 1) plus `putOnBench` (`effects/attack-steps.mjs:1675`).
- View: `view.mjs:219 viewFor(state, playerId, { attackExtrasFor, costDiscountsFor, benchLimitFor,
  actionVerdictsFor })`, called from `server/game/room.mjs:603/626/640`; `reduce/action-verdicts.mjs:28`
  reports the Active only.
- RNG: `rng.mjs:38 createRng(seed, initialCursor)` exposes `cursor` and `advance(steps)`.
- Client attack path: `click-events.js:250` → `card-focus-routing.mjs:13` → `chat-buttons.js:50` →
  `authoritative-dispatch.js:237` → `dual-run-bridge.js:403` (builds `{attackIndex}` only) →
  `cmd-emitter.js:238`. In-play option choices already render through `apply-view.js:1764` →
  `mat-pick-request.mjs:64` → `mat-picker.js:51`. Attack FX anchor on instance ids
  (`mat-fx/combat.js:559`). Drag Active→Bench is a retreat (`drop-router.mjs:137`). The bot lists
  the Active's attacks only (`bot/bot.mjs:46`, `e2e-options.mjs:318`). No Distortion World board
  exists (`stadium-environment-layout.mjs:18`; I282).

## Options

### 1 · What "treated as" means
- A — attack-only patch: let Benched Pokémon attack Benched Pokémon with Weakness/Resistance, leave
  every other rule alone. Small, but contradicts sentence 1 for retreat, Special Conditions,
  Trainers and Abilities, and gives paragraphs 2–3 nothing to stand on.
- B — full role swap: while the Stadium applies to a side, every Pokémon on its physical Bench is
  an Active Pokémon (0–5 of them) and the Pokémon in its physical Active Spot is its one Benched
  Pokémon (the "reserve"). Paragraphs 2 and 3 become the ordinary "you must have an Active
  Pokémon" rule read through the swap.
- **Pick B.** It is what the text says, it is the only reading under which all three paragraphs
  agree, and printed 2-on-2 cards already word multi-Active play (Switch, HeartGold & SoulSilver
  102: "Switch 1 of your Active Pokémon with 1 of your Benched Pokémon.").

### 2 · How the engine sees the swap
- A — attack-only code paths (rejected with Option 1A).
- B — migrate every zone read to role-aware accessors: ≈500 edits across 40 files, each a place
  to pick the wrong role, and every future card has to remember.
- C — **role frame**: for the length of one command, exchange the `active` and `bench` arrays of
  each swapped side, so unmodified engine code reads roles; translate zone names at the boundary
  (payload in, events out); stored state stays physical.
- D — store roles, project the view back to physical: the boundary grows to every reader of state
  (view, hash, replay, sync-check, bot, tests).
- E — a third transient "flank" zone for the extra Actives: every zone loop has to learn it.
- **Pick C.** One boundary, zero overhead when no side is swapped, and the remaining risk (code
  that assumes one Active) is exactly what a corpus audit can enumerate.

### 3 · Which of several Actives is "the Active Pokémon"
- A — ordering: put the chosen one first in the array. Breaks the moment it leaves the zone (the
  next root silently becomes "the Active").
- B — move-site instrumentation: every switch/promotion site sets a focus id. ≈12 sites, and a
  missed one is silent.
- C — **derived focus**: `player.activeFocus = { id, among }`, where `among` is the ids of the
  Actives present when the focus was set. `activeOf(player)` returns the focus while it is in the
  zone; otherwise the first root not in `among` (a newcomer — "the new Active Pokémon"); otherwise
  `null` (vacated, exactly like an empty Active Spot mid-effect today). No move site changes.
- **Pick C.** Pure data, survives `cloneGameState`, and gives switching effects the right "new
  Active" without touching them.

### 4 · When to ask the player which Active an effect means
- A — parse card text for "your Active Pokémon" and prompt on a match. Over-prompts (Nest Ball
  never matters), under-prompts on composed effects, and is a second text recognizer to maintain.
- B — prompt on every Trainer/Ability while a side has 2+ Actives. Unusable.
- C — **probe and dry-run**: run the command with a recorder armed; if the engine never asked for
  "the Active" of a multi-Active side, it does not matter. If it did, dry-run the command once per
  candidate on a cloned RNG, group candidates by outcome, and prompt only when 2+ distinct
  outcomes exist. A command is legal if some candidate makes it legal.
- **Pick C**, with one exception fixed by the user's ruling: an **attack always asks for its
  target** when the opponent has 2+ Actives, whether or not the outcomes differ.

### 5 · Who chooses
- A — the owner of the Pokémon always. B — the acting player always.
- C — **acting player, except "each player switches their Active"**: the acting player picks which
  of the opponent's Actives an effect hits (Cyclone Energy, Stormfront 94: "switch 1 of the
  Defending Pokémon with 1 of your opponent's Benched Pokémon. Your opponent chooses the Benched
  Pokémon to switch."); the owner picks only in the opponent half of Escape Rope (Battle Styles
  125: "Each player switches their Active Pokémon…").
- **Pick C** — it follows the printed 2-on-2 precedent.

### 6 · Where a Pokémon goes when a card says "onto your Bench"
- A — literal: the role-Bench is the Active Spot, so Basics from hand, Nest Ball (Paldean Fates
  084: "…put it onto your Bench.") and every similar effect put the Pokémon in the Active Spot,
  which holds one. The number of fighters on the Bench row never grows while the Stadium stays;
  it only refills from the Active Spot by retreat, switch or promotion. No extra code.
- B — physical: placement keeps using the Bench row (the card itself says "Benched Pokémon" for
  the row in sentences 2–3 and paragraph 2). New Pokémon arrive as fighters; the Active Spot
  fills only by retreat/switch. Costs one placement helper at 16 sites (slice 5B) and a sentence
  on the card.
- **Pick A — user ruling 2026-12-09: "active spot. if the active spot is full, make the effect of that card fail".**
  A placement effect with the Active Spot occupied does nothing (the existing `bench_full` skip /
  rejection); the rest of the card still resolves as it does today with a full Bench.

### 7 · What happens to Special Conditions when roles flip
- A — a Pokémon that becomes Benched is cleaned as in any move to the Bench (conditions, "can't
  attack/retreat" effects, movement markers): playing the Stadium cures the old Active; its
  departure cures every fighter.
- B — nothing moved, nothing is cleaned; the reserve can sit Poisoned.
- **Pick A — user ruling 2026-12-09: "yes".** "Benched Pokémon can't have Special Conditions"
  stays an invariant the rest of the engine relies on.

### 8 · Automatic effects that name "the Active Pokémon" with nobody to choose
(Pokémon Checkup, between-turns and end-of-turn heals/damage.)
- A — every Active. B — only the Pokémon that attacked or was attacked. C — the owner picks.
- **Pick A**: Special Conditions are per Pokémon by nature, no prompt lands in `endTurn`, and the
  result is deterministic.

## Design

### Vocabulary
- **Physical zone**: what the state stores and the mat draws — `active` (the Active Spot), `bench`.
- **Role**: what the rules mean. For a swapped side, role-Active = physical `bench`; role-Bench =
  physical `active` (the **reserve**, 0 or 1 Pokémon).
- **Frame**: the transient per-command exchange of the two arrays for swapped sides.
- **Focus**: for one side, which Active is "the Active Pokémon" for the effect being resolved.

### Rulings (each one is a test)
| # | Ruling | Basis |
|---|---|---|
| R1 | Every Pokémon on a swapped side's Bench row is an Active Pokémon; the Active Spot Pokémon is its only Benched Pokémon. | sentence 1 |
| R2 | An attack names its attacker (any Pokémon on your Bench row) and its target (any Pokémon on the opponent's Bench row). The attacker always picks the target; the prompt is skipped only when exactly one target exists. The Active Spot Pokémon can neither attack nor be picked. | sentence 2; user ruling |
| R3 | One attack per turn per player, as always. Sentence 2 widens who may attack, not how often. | rulebook |
| R4 | The target is the Defending Pokémon: Weakness, Resistance and every "to your opponent's Active Pokémon" effect apply to it. Damage "to Benched Pokémon" lands on the Active Spot Pokémon with no Weakness/Resistance. Sentence 3 is a reminder of this. | sentences 1, 3 |
| R5 | Placement: a Pokémon put "onto your Bench" (from hand or by an effect) goes to the Active Spot, which holds one. With the Active Spot occupied that effect fails (nothing is placed). | sentence 1; user ruling 2026-12-09 |
| R6 | Retreat: once per turn, one Active of the player's choice pays its own Retreat Cost and swaps with the reserve. No reserve → no retreat. | sentence 1; rulebook |
| R7 | Any Pokémon on the Bench row can be Asleep, Burned, Confused, Paralyzed or Poisoned; Checkup resolves each one. The reserve cannot. A Pokémon that becomes Benched — by moving, or by roles flipping — is cleaned. | sentence 1; user ruling 2026-12-09 |
| R8 | A Knocked Out Active is replaced only when it was the last one: the reserve then moves to the Bench row automatically. A player with no Pokémon in play loses. Prizes are unchanged. | paragraph 2 generalised; rulebook |
| R9 | A singular "your Active Pokémon" / "your opponent's Active Pokémon" means one Active, chosen once per effect by the acting player, asked only when the choice changes the outcome. | Switch (HGSS 102); Cyclone Energy (Stormfront 94) |
| R10 | "Both Active Pokémon" means one per side: in an attack, the attacker and the Defending Pokémon (Jirachi V, Sword & Shield Promos SWSH299, Hypnostrike: "Both Active Pokémon are now Asleep."); in a Trainer, one chosen Active per side (Team Yell Towel, Shining Fates 063). | singular-focus rule applied twice |
| R11 | "Each player switches their Active Pokémon" (Escape Rope, Battle Styles 125): each player picks their own outgoing Active; the incoming Pokémon is that player's reserve; a player with no reserve does not switch. | card text |
| R12 | Automatic effects naming "the Active Pokémon" with no chooser apply to every Active (Option 8). | Option 8 |
| R13 | "Moved from your Bench to the Active Spot this turn" (Mega Lopunny ex, Phantasmal Flames 128, Gale Thrust) is true for a Pokémon that physically moved from the Active Spot to the Bench row this turn (retreat, switch, promotion, paragraph 2). Roles flipping in place is not a move. | card text |
| R14 | The Active Spot holds one Pokémon. Bench-size limits keep governing the Bench row. Nothing is discarded when the Stadium arrives. | physical space |
| R15 | Text gated "in the Active Spot" works for every Pokémon on the Bench row; text gated "on your Bench" works only in the Active Spot. An attack "usable even if this Pokémon is on your Bench" (Alakazam ex, Paldean Fates 215, Dimensional Hand) is usable from the Active Spot. | sentence 1 |
| R16 | While an effect is resolving, roles do not change: an attack that discards the Stadium finishes under the roles it was declared with; the Stadium's departure is processed afterwards. | rulebook timing |
| R17 | Dragonite ex Not For You (customhb-500 text) shields a side from the Stadium: that side keeps normal roles while the other is swapped. | `stadiumEffectsPrevented` |
| R18 | With rules disabled (manual mode) the Stadium does nothing. | existing `rulesEnabled` gate |
| R19 | An Ability that prevents all effects of Stadium cards while its holder is in the Active Spot (Homebrew Altaria GX, Cloud Nine) reads the Active Spot physically. In the Active Spot it prevents Distortion World (no swap, paragraph 2 included) until it leaves; on the Bench row it prevents nothing, although the swap makes it an Active Pokémon. A role read would switch the Stadium off, stop the holder being Active, and switch it on again, command after command. | review fix; decided while the user was away, to confirm |

Suggested clarifications for the card (the engine does not depend on them):
"…can attack any of their opponent's Benched Pokémon **(the attacking player chooses)**. A player
still attacks only once per turn.".

### Data model
- `state.zoneRoles: { [playerId]: true }` — sides currently swapped. Absent/empty = none. Stored,
  hashed, cloned, sent in the view. Changed only by `settleZoneRoles`.
- `player.activeFocus: { id: number, among: number[] } | undefined` — present inside a command and
  while a pending-choice chain is open; deleted by the frame at command end when
  `pendingChoice == null`. Stored/hashed only in the open-chain case.
- `draft.zoneFrame: { [playerId]: true }` — which sides' arrays are exchanged in memory right now.
  Exists only inside a command; deleted before the command returns.
- Command payload (any command): optional integers `ownActiveId`, `opponentActiveId`. For `attack`
  the existing `attackerInstanceId` / `targetInstanceId` are the same two values. `commands.mjs`
  validates all four as integers when present.
- Pending choice `source: 'zoneFocus'`: `resumeToken = { effectType: 'zoneFocus', side: 'own' |
  'opponent', command, suspended }` where `command` is the deferred command and `suspended` is the
  pending choice it was answering (or `null`). `options` = candidate instance ids, `min = max = 1`,
  `cancellable: true`, `player` = the chooser.
- Events: `zoneRolesChanged { playerId, swapped: boolean, source: <Stadium instance id> }`.
- View: `view.zoneRoles` (same shape); `actionVerdicts.pokemon: { [instanceId]: { attacks,
  retreat } }` for each Active of the viewer (today's `activeId/attacks/retreat` keep describing the
  physical Active Spot Pokémon so an old client still renders).

### Modules
| File | Role |
|---|---|
| `shared/engine/zone-roles.mjs` (new, leaf) | `frameState(state)`, `unframeDraft(draft)`, `flipSide(draft, playerId)`, `translateCommandZones(command, state)`, `translateEventZones(events, sidesAtEmit)`, `withZoneFrame(state, fn)` for readers outside a command |
| `shared/engine/rules/zone-roles.mjs` (new) | `isRoleSwapStadium(card)`, `rolesImpliedFor(state, playerId)`, `settleZoneRoles(draft, { events })` |
| `shared/engine/reduce/zone-focus.mjs` (new) | `applyWithFocus(state, command, rng, run)`: probe, dry-runs, focus prompt, resume |
| `shared/engine/pokemon-in-play.mjs` | `activeOf` becomes focus-aware; `activesOf(player)` (all role-Actives); `setActiveFocus(player, id)`; probe ledger |

### Recognizer
`isRoleSwapStadium(card)`: Stadium whose text, lower-cased with curly apostrophes normalised,
matches `/each player'?s bench is treated as their active spot,? and (?:each player'?s |their )active spot is treated as their bench/`.
Every other sentence of the card is a consequence of the rulings and is not parsed.
`rolesImpliedFor(state, playerId)` = `state.rulesEnabled` ∧ `isRoleSwapStadium(stadiumFor(state, playerId))`
(`stadiumFor` already returns `null` under Not For You, giving R17).

### The frame
`applyCommand` becomes `guardStacks(state, () => applyWithFocus(state, command, rng, runFramed))`.
`runFramed(state, command, rng)`:
1. `state.zoneRoles` empty → return `applyCommandToState(state, command, rng)` unchanged (today's path).
2. `command.type === 'undo'` → unchanged path (the replay re-enters `applyCommand` per logged command).
3. `framed = frameState(state)`: a shallow copy in which each swapped side's player object and
   `zones` object are new and `zones.active` / `zones.bench` reference each other's arrays;
   `framed.zoneFrame = { ...state.zoneRoles }`. No stored array or card is mutated, so
   `validateLegality` may run on it.
4. `translateCommandZones`: for a swapped side, zone-name fields of the payload (`from`, `to`,
   `zoneId`, `zone`) map `active` ↔ `bench`. The side is the command's `playerId` unless the
   payload names an `instanceId` owned by the other side.
5. `result = applyCommandToState(framed, translated, rng)`.
6. Error → return `{ ...result, state }` (the original physical state object).
7. Success → `translateEventZones(result.events, …)` (each event's `from` / `to` / `zone` / `zoneId`
   maps back for the side named by `event.playerId`, or the owner of `event.instanceId`, using the
   sides that were framed when the event was pushed — `settleZoneRoles` records the event index at
   which a side flipped); `unframeDraft(result.state)` exchanges the arrays back for every side
   still in `zoneFrame`, deletes `zoneFrame`, deletes `activeFocus` when no choice is pending.
Readers outside a command (`VIEW_READERS` in `server/game/room.mjs`: `actionVerdictsFor`,
`attackExtrasFor`, `costDiscountsFor`) call `withZoneFrame(state, fn)`; `benchLimitFor` and zone
projection stay physical.

### Focus
- `activeOf(player)`: `roots = active roots`. No `activeFocus` → `roots[0] || null`, and when
  `roots.length ≥ 2` the read is recorded in the probe ledger (a module-level `Set` of
  `zones.active` arrays, armed only by `applyWithFocus`). With `activeFocus` → the root with that
  id; else the first root whose id is not in `among`; else `null`.
- `setActiveFocus(player, id)` stores `{ id, among: ids of current active roots }`.
- Sources of focus, in order: payload (`ownActiveId` / `attackerInstanceId` for the acting side,
  `opponentActiveId` / `targetInstanceId` for the other); the persisted `activeFocus` of an open
  chain; none.
- `applyWithFocus(state, command, rng, run)`:
  1. No swapped side, or the command is `undo` → `run` once on `rng`.
  2. Never-prompt commands (`endTurn`, `pass`, setup commands, a `choose` answering a `promote` or
     `zoneFocus` choice): `run` once on `rng`. An unfocused singular read of a multi-Active side in
     these is a bug; in test runs the ledger throws (mode switch beside `setStackGuardMode`).
  3. `attack` with no `targetInstanceId` while the opponent has 2+ Actives: return the
     `zoneFocus` choice for `side: 'opponent'` over the targets whose dry-run is not an error
     (none → return the default run's error). One target → fill it in and continue.
  4. Probe: `run` on `createRng(state.seed, rng.cursor)` with the ledger armed. No miss → `run`
     on `rng`, return.
  5. For each side with a miss (acting side first): dry-run once per candidate with that side's
     focus field set, on fresh RNG clones; drop error results; group by
     `hashState(result.state) + JSON.stringify(result.events)`. No group → return the probe's
     result re-run on `rng`. One group → fill in its first candidate and continue. Two or more →
     return the `zoneFocus` choice (one option per candidate, all candidates of all groups).
  6. All flagged sides filled → `run` on `rng` with the completed payload.
  The run that is returned is always executed on the caller's `rng`; probes and dry-runs never
  advance it. Dry-runs carry explicit focus, so they never recurse into step 4.
- Resolving a `zoneFocus` choice (`reduce/choice.mjs`, routed on `resumeToken.effectType`): restore
  `pendingChoice = suspended`, then `applyCommand` the deferred command with the chosen id in the
  field for `side`. Cancelling restores `suspended` and emits nothing: the deferred command never ran.
- Chooser: the acting player (Option 5). Escape Rope's opponent half (`switchOpponentOut` raised
  by the `each player switches` parse) raises its own explicit choice to the owner before reading
  the Active, so the probe sees no miss there.

### Transitions — `settleZoneRoles(draft, { events })`
Runs in the tail immediately before the first `settlePromotionChoices`, and returns at once while
`draft.pendingChoice` is open (R16). For each player whose `rolesImpliedFor` differs from
`draft.zoneRoles[id]`:
- **Enter** (false → true): benching cleanup on the Pokémon in the Active Spot (`clearConditions`,
  `clearMovementMarkers`, delete `cannotAttackUntilTurn`, `cannotAttackAttackName`,
  `cannotRetreatUntilTurn` — the list at `reduce/retreat.mjs:278–283`, extracted as
  `benchCleanup(card)`); `flipSide`; set `zoneRoles[id]`; push `zoneRolesChanged`; if the role-Active
  zone has no root and the reserve exists → `promotionPending = 'distortion'` (the existing settle
  then moves the lone Pokémon to the Bench row = paragraph 2).
- **Leave** (true → false): `benchCleanup` on every root of the Bench row; `flipSide` back; delete
  `zoneRoles[id]` and `activeFocus`; push `zoneRolesChanged`; if the Active Spot is empty and the
  Bench has a root → `promotionPending = 'distortion'` (auto for one candidate, the existing
  `promote` choice for 2+ = paragraph 3).
`stampActivePromotions(prev, next)` skips a side whose `zoneRoles` differs between `prev` and
`next` (roles flipping is not a move — R13) and otherwise compares role-Active zones, so a reserve
that becomes an Active is stamped `movedToActiveTurn`.

### Rules that become plural
Each iterates `activesOf(player)` with `setActiveFocus` on the visited Pokémon and clears it after:
`resolveCheckup` (`reduce/turn.mjs:673`); every tail or turn-boundary loop the never-prompt guard
reports in slice 3 (found by the audit, each one listed in Deviations with its file:line).

### Attack flow under the frame
- `resolveAttacker`: `attackerInstanceId` may name any role-Active root (R2); a role-Bench root
  still needs `BENCH_ATTACK_CLAUSE` (R15). Missing id with 2+ Actives → illegal with new reason `attacker_required`.
- `attackCommand` sets own focus = attacker, opponent focus = target before any step.
  `activeAttackMarkers` and `attackResumeContext` already find the attacker in `zones.active`.
- `applyAttackTargets` is unchanged: the target sits in role-`active`, so Weakness/Resistance
  apply; the reserve sits in role-`bench`, so it takes flat damage (R4).
- One attack per turn stays on the player (`attackerAttacked`), not on the Pokémon (R3).

### Capacity
- `benchLimitOfSide` returns 1 for a swapped side (the reserve). The Bench row's own limit is
  enforced by `settleBenchLimits` (a falling limit trims the row) and by construction at the five
  Active pushes (swaps, or fills of an empty row). `moveCard` keeps `active_occupied`: with a
  fighter on the row nothing is put straight onto it from hand or from the Active Spot (R5).
- `settleBenchLimits` runs on roles, so it can only trim a reserve above 1 — which no path creates.
- Audits lift the reserve limit through a test-only switch so placement texts can be compared.

### Client and bot (slice 6)
- `view.zoneRoles` drives: attack buttons in the inspector for every Bench-row Pokémon of a swapped
  viewer (`card-inspector-model.mjs:491/496/562`), sending `attackerInstanceId`
  (`dual-run-bridge.js:403` forwards `attackerInstanceId`, `targetInstanceId`, `ownActiveId`,
  `opponentActiveId`); glow per Pokémon from `actionVerdicts.pokemon` (`card-glow-model.mjs:140`);
  drag Bench-row Pokémon → Active Spot = retreat with `ownActiveId` (`drop-router.mjs:137`).
- `zoneFocus` choices render through the existing mat picker; prompt strings: "Choose the Pokémon
  to attack", "Choose which of your Pokémon this applies to", "Choose which of your opponent's
  Pokémon this applies to".
- Bot and e2e option listing enumerate `actionVerdicts.pokemon` and answer `zoneFocus` choices.
- Slice 8 (visual, exempt from tests): a board for the Stadium and a cue that the zones are swapped.

### How switching attacks behave (tabulated from the corpus census; one test per row in slice 4)
| Class (rows / distinct texts) | Example (corpus row) | Under the Stadium |
|---|---|---|
| Self-switch (140 / 29) | Mega Zeraora ex, Mega Evolution Promos 089, Zepto Turn: "Switch this Pokémon with 1 of your Benched Pokémon." | Attacker ↔ reserve. The attacker lands in the Active Spot, is cleaned, and can no longer attack or be targeted. No reserve → no switch. |
| Gust (29 / 19) | Magnezone V, Lost Origin 175, Magnetic Tension: "Switch 1 of your opponent's Benched Pokémon with their Active Pokémon. This attack does 40 damage to the new Active Pokémon." | The Defending Pokémon ↔ the opponent's reserve; the 40 lands on the reserve, now an Active, with Weakness/Resistance. No reserve → no switch, and the 40 lands on the Defending Pokémon, as on a normal board with an empty Bench today. |
| Forced out (32 / 12) | Kyogre ex, Scarlet & Violet Promos 178, Winding Waves; Hisuian Goodra V, Lost Origin 187, Slip-'n'-Trip; Blastoise-EX, Evolutions 21, Rapid Spin | The Defending Pokémon goes to the Active Spot; the opponent's "choice" of new Active is the reserve. Rapid Spin: attacker ↔ own reserve, then Defending ↔ opposing reserve. |
| Effect on "the new Active" (31 / 19) | Magnetic Tension above | Resolved by the derived focus: the newcomer to role-Active. |
| Attacker leaves play (48 / 10) | Meowth ex, Perfect Order 121, Tuck Tail: "Put this Pokémon and all attached cards into your hand." | No replacement while another Active remains; last Active gone → reserve promoted; nothing left → loss. |
| Defending leaves play (17 / 6) | Tapu Fini-GX, Burning Shadows SV92, Tapu Storm-GX: "…If your opponent has no Benched Pokémon, this attack does nothing." | "No Benched Pokémon" reads the reserve: with an empty Active Spot the attack does nothing even if the opponent has four other fighters. |
| "Moved to the Active Spot this turn" (18 / 4) | Mega Lopunny ex, Phantasmal Flames 128, Gale Thrust | R13. |
| Usable from the Bench (5 / 1) | Alakazam ex, Paldean Fates 215, Dimensional Hand | Usable from the Active Spot and, as an ordinary attack, from the Bench row. |
| Defending can't retreat (131 / 18) | Krookodile ex, Chaos Rising 055, Corner | The marker is on the card; it blocks that Pokémon's retreat only. |
| "For each Benched Pokémon" (103 / 24) | Gengar, Perfect Order 050, Mind Jack | Counts the reserve: 0 or 1. |
| Bench damage (within 1,350 / 476 "Benched" mentions) | any "…to 1 of your opponent's Benched Pokémon" | Only the reserve is eligible; no Weakness/Resistance. "1 of your opponent's Pokémon" may pick any Pokémon; the engine's existing rule decides Weakness/Resistance by role. |

Abilities: switch own Active (31 rows / 11 texts) and gust (49 / 27) follow the Trainer rows
below; "in the Active Spot" (341 / 173) and "on your Bench" (37 / 17; Zoroark, 30th Celebration
096) follow R15; "when this Pokémon moves to the Active Spot" (26 / 11; Cobalion ex, Chaos Rising
103) fires on a physical move Active Spot → Bench row (R13).

### How Trainers that name the Active behave (one test per row in slice 4)
| Class (rows / names) | Example (corpus row) | Under the Stadium |
|---|---|---|
| Switch own (56 / 14) | Switch, 30th Celebration 127; Switch Cart, Astral Radiance 154 ("Switch your Active Basic Pokémon…") | The player picks which Active goes to the Active Spot (asked with 2+; Switch Cart offers only Basics); it swaps with the reserve. Unplayable with no reserve. |
| Gust (62 / 18) | Boss's Orders, Ascended Heroes 256: "Switch in 1 of your opponent's Benched Pokémon to the Active Spot."; Counter Catcher, Paradox Rift 264; Prime Catcher, Prismatic Evolutions 119 | The opponent's reserve comes onto the Bench row; the acting player picks which opposing Active goes to the Active Spot. In effect: bench any one opposing fighter. Unplayable when the opponent has no reserve. |
| Opponent switches (10 / 4) | Repel, Mega Evolution 126; Escape Rope, Battle Styles 125 | Repel: acting player picks the outgoing Active, the reserve comes in. Escape Rope: R11. |
| Names your Active (191 / 76) | Full Heal, Champion's Path 051: "Your Active Pokémon recovers from all Special Conditions." | One chosen Active; asked only when two candidates give different outcomes (Full Heal with every fighter in the same state never asks; with one Poisoned fighter among three it asks, edge row 38). |
| Names the opponent's Active (222 / 118) | Hypnotoxic Laser, Plasma Storm 123: "Your opponent's Active Pokémon is now Poisoned…" | One opposing Active chosen by the acting player. Play conditions on "your opponent's Active" are met if some choice meets them. |
| Both Actives (28 / 13) | Team Yell Towel, Shining Fates 063: "Heal 50 damage from both Active Pokémon." | R10: one chosen Active per side. |
| Puts Pokémon onto the Bench (120 / 71) | Nest Ball, Paldean Fates 084 | R5: lands in the Active Spot; fails when it is occupied. |
| Retreat helpers (115 / 66) | Float Stone, BREAKthrough 137 | Apply to the Pokémon they are attached to or name; R6. |
| Special Energy that switches | Warp Energy, Crimson Invasion 123; Jet Energy, Surging Sparks 252; Cyclone Energy, Skyridge 143 | Same as the matching Trainer row. |

## Edge cases & failure modes — the completeness contract; Builder ticks every row
| # | Case | Expected behavior | Covered by |
|---|---|---|---|
| 1 | No Stadium, or a Stadium that is not a role swap | `zoneRoles` empty; `applyCommand` takes today's path; full suite and oracle audit unchanged | [x] covered: distortion-world-transitions.test.mjs 'row 1: a Stadium that is not a role swap…'; full `pnpm test` green; slice 7: `pnpm audit:oracle` unchanged (12918 rows, 0 with engine errors, the same four ratchet lines) and `audit:attacks` / `audit:abilities` / `audit:trainers` print the same as at slice 6; `pnpm audit:distorted` passes its baseline |
| 2 | Malformed focus fields (`targetInstanceId: 'x'`, an id on the wrong side, an id in the Active Spot, a card that is not a root) | command rejected: `bad_command` (shape check) for non-integers; the legality gate's existing illegal-action result with new reason `invalid_focus_target` otherwise; state unchanged | [x] covered: distortion-world-attack.test.mjs 'row 2: malformed focus fields are rejected…' |
| 3 | Stadium played; a player has exactly 1 Pokémon (in the Active Spot) | it moves to the Bench row automatically; Active Spot empty; no prompt (paragraph 2) | [x] covered: distortion-world-transitions.test.mjs 'rows 3 and 4: Distortion World played…' |
| 4 | Stadium played; a player has Active + 1 Benched | no move: the Benched one is the only fighter, the old Active is the reserve and is cleaned | [x] covered: distortion-world-transitions.test.mjs 'rows 3 and 4: Distortion World played…' |
| 5 | Stadium played; a player has Active + 5 Benched | five fighters, one reserve, nothing discarded | [x] covered: distortion-world-transitions.test.mjs 'row 5: Active + 5 Benched…' |
| 6 | Stadium played while the old Active is Poisoned and Confused, with "can't attack next turn" | all removed from it (R7) | [x] covered: distortion-world-transitions.test.mjs 'row 6: the old Active is cleaned…' |
| 7 | Stadium leaves; Active Spot occupied | fighters become ordinary Benched Pokémon and are cleaned; no prompt | [x] covered: distortion-world-transitions.test.mjs 'rows 7 and 11: replaced by another Stadium…' |
| 8 | Stadium leaves; Active Spot empty; 1 Pokémon on the Bench | it moves to the Active Spot automatically (paragraph 3) | [x] covered: distortion-world-transitions.test.mjs 'row 8: Distortion World leaves, Active Spot empty, 1 on the Bench…' |
| 9 | Stadium leaves; Active Spot empty; 2+ on the Bench | owner gets the `promote` choice; the game waits on it | [x] covered: distortion-world-transitions.test.mjs 'row 9: … the owner gets the promote choice' |
| 10 | Stadium leaves; both players need to pick | two sequential `promote` choices, in the order the existing double `settlePromotionChoices` produces for a double Knock Out | [x] covered: distortion-world-transitions.test.mjs 'row 10: … two promote choices in player order' |
| 11 | Stadium replaced by another Stadium | leave transition, then the new Stadium's own effects | [x] covered: distortion-world-transitions.test.mjs 'rows 7 and 11: replaced by another Stadium…' |
| 12 | Stadium discarded by an attack's effect mid-attack | the attack finishes under swapped roles; transition runs in the tail (R16) | [x] covered: distortion-world-attack.test.mjs 'row 12: Great Tusk ex Bedrock Breaker (Scarlet & Violet 123)…' |
| 13 | Stadium discarded while a pending choice is open | transition deferred until the chain closes | [x] covered: distortion-world-transitions.test.mjs 'rows 13 and 51: roles stay frozen while a choice is open…'; zone-roles.test.mjs 'settleZoneRoles waits while a choice is open (R16)' |
| 14 | Dragonite ex Not For You holder in play | the shielded side keeps normal roles; the other side is swapped; attacks between them use each side's own roles (R17) | [x] covered: distortion-world-transitions.test.mjs 'row 14: a Not For You holder in play…' ; distortion-world-attack.test.mjs 'R17: a shielded side keeps one Active…' (attacks between the sides) |
| 15 | Not For You holder Knocked Out or its Ability switched off | the shielded side enters roles in the same tail (rows 3–6 apply) | [x] covered: distortion-world-transitions.test.mjs 'row 15: the Not For You holder leaves play…' (leave-play path; see Deviations) |
| 16 | Not For You holder arrives while roles are swapped | the newly shielded side leaves roles (rows 7–9 apply) | [x] covered: distortion-world-transitions.test.mjs 'rows 16 and 51: a Not For You holder arrives…' |
| 17 | Rules disabled, or disabled mid-game | no roles; turning rules off runs the leave transition | [x] covered: distortion-world-transitions.test.mjs 'row 17: with rules disabled…' |
| 18 | Attack with 1 fighter vs 1 fighter | no prompt; plays as a normal attack | [x] covered: distortion-world-attack.test.mjs 'row 18: 1 fighter against 1 fighter…' |
| 19 | Attack, opponent has 3 fighters, no target sent | `zoneFocus` choice to the attacker with 3 options; cancellable; nothing has happened yet | [x] covered: distortion-world-attack.test.mjs 'rows 19 and 20: no target against 3 fighters…', 'row 19: the answer attacks the chosen fighter…' |
| 20 | Attack prompt cancelled | choice cleared; no events; the player may still attack this turn | [x] covered: distortion-world-attack.test.mjs 'rows 19 and 20: …cancelling leaves the player free to attack' |
| 21 | Attack by a second fighter in the same turn | rejected by the existing `attackerAttacked` gate (`reduce/legality.mjs:1337`; extra-attack Abilities still open it) (R3) | [x] covered: distortion-world-attack.test.mjs 'row 21: a second fighter cannot attack…' |
| 22 | Attack declared by the Active Spot Pokémon | rejected unless its attack carries the from-the-Bench clause (R15) | [x] covered: distortion-world-attack.test.mjs 'row 22: the Pokémon in the Active Spot (the reserve) cannot attack…' (Alakazam ex Paldean Fates 215 can) |
| 23 | Target weak to the attacker (60 damage, ×2) / resistant (−30) | 120 / 30 | [x] covered: distortion-world-attack.test.mjs 'row 23: Weakness and Resistance apply to the target — Sand Pulse…' |
| 24 | Attack with bench damage ("…and 20 to each of your opponent's Benched Pokémon") | the target takes the main damage; only the reserve takes 20, flat; other fighters take nothing | [x] covered: distortion-world-attack.test.mjs 'row 24: Sand Pulse (Sandaconda VMAX, Chilling Reign 090)…' |
| 25 | Opponent has no fighters but has a reserve when a turn starts | cannot occur: the promotion settle moves the reserve the moment the last fighter leaves | [x] covered: distortion-world-attack.test.mjs 'rows 25 and 26: the last fighter Knocked Out with a reserve…' |
| 26 | Last fighter Knocked Out, reserve present | reserve promoted automatically after prizes are taken | [x] covered: distortion-world-attack.test.mjs 'rows 25 and 26: the last fighter Knocked Out with a reserve…' |
| 27 | Last fighter Knocked Out, no reserve | that player loses (no Pokémon in play) | [x] covered: distortion-world-attack.test.mjs 'row 27: the last fighter Knocked Out with no reserve…' |
| 28 | One of several fighters Knocked Out | no promotion, no prompt; play continues | [x] covered: distortion-world-attack.test.mjs 'row 28: one of several fighters Knocked Out…', 'row 28: Meowth ex Tuck Tail (Perfect Order 121)…' |
| 29 | Attacker Asleep / Paralyzed / Confused | only that Pokémon is stopped or flips; another fighter may attack instead | [x] covered: distortion-world-attack.test.mjs 'row 29: an Asleep or Paralyzed fighter cannot attack…' |
| 30 | Checkup with two Poisoned fighters and one Burned | each resolves in Bench-row order; the reserve is untouched | [x] covered: distortion-world-attack.test.mjs 'row 30: Checkup resolves every Poisoned and Burned fighter…' |
| 31 | Retreat with 2+ fighters | the dragged / named fighter pays its own cost and swaps with the reserve; once per turn | [x] covered: distortion-world-switching.test.mjs 'R6 and row 31: retreat with 2 fighters…' |
| 32 | Retreat with an empty Active Spot | rejected by the existing no-Benched-Pokémon retreat gate | [x] covered: distortion-world-switching.test.mjs 'row 32: retreat with an empty Active Spot…' |
| 33 | Self-switch attack with an empty Active Spot | attack resolves, the switch is skipped | [x] covered: distortion-world-switching.test.mjs 'row 33: Zepto Turn (Mega Evolution Promos 089) with an empty Active Spot…' |
| 34 | Gust attack/Trainer when the opponent has no reserve | attack: no switch; Trainer: unplayable | [x] covered: distortion-world-switching.test.mjs 'row 34: Magnetic Tension (Lost Origin 175) when the opponent has no reserve…' (see Deviations); distortion-world-trainers.test.mjs "row 34: Boss's Orders (Ascended Heroes 256) is unplayable…" |
| 35 | Effect switches the focus out and then acts on "the new Active" | acts on the newcomer (derived focus) | [x] covered: distortion-world-switching.test.mjs 'gust and row 35: Magnezone V Magnetic Tension (Lost Origin 175)…' |
| 36 | Effect removes the focus and nothing replaces it | later "Active" steps are skipped, as with an empty Active Spot today | [x] covered: zone-focus.test.mjs 'derived focus: vacated…' |
| 37 | Trainer names "your Active"; 3 fighters; outcomes identical | no prompt | [x] covered: distortion-world-trainers.test.mjs "row 37: Full Heal (Champion's Path 051) with 3 fighters…" |
| 38 | Trainer names "your Active"; outcomes differ for 2 of 3 | prompt with all 3 non-error candidates | [x] covered: distortion-world-trainers.test.mjs "row 38: Full Heal (Champion's Path 051) with 1 of 3 fighters Poisoned…" |
| 39 | Trainer legal for one fighter only (Switch Cart with one Basic fighter) | playable; applied to that fighter without a prompt | [x] covered: distortion-world-trainers.test.mjs 'row 39: Switch Cart (Astral Radiance 154) with one Basic fighter…' |
| 40 | Focus needed in the middle of a chain (a `choose` resumes into "switch your Active") | the `choose` is deferred behind a `zoneFocus` choice; cancelling restores the original choice | [x] covered: distortion-world-trainers.test.mjs "row 40: Escape Rope (Battle Styles 125) — the opponent's answer resumes…" |
| 41 | Effect with a coin flip dry-run across candidates | the committed run uses the caller's RNG once; replay of the log reproduces the same flips and hash | [x] covered: distortion-world-trainers.test.mjs 'row 41: a coin flip across dry-runs (Hypnotoxic Laser, Plasma Storm 123)…' |
| 42 | `undo` after a focus prompt and its answer | replays to the same state; `undo` itself never frames | [x] covered: distortion-world-trainers.test.mjs 'row 42: undo after a focus prompt and its answer…' |
| 43 | Basic played from hand with a reserve already there (ruling 6A) | rejected `bench_full` (existing reason); with an empty Active Spot it is placed there | [x] covered: distortion-world-placement.test.mjs 'row 43: a Basic played from hand to the Active Spot (the Bench under the swap)…' |
| 44 | Evolving, attaching Energy/Tools | any Pokémon in play, unchanged | [x] covered: distortion-world-placement.test.mjs 'row 44: evolving and attaching Energy or a Tool work on any Pokémon in play…' |
| 45 | "Active Spot"-gated Ability on a fighter; Bench-gated Ability on the reserve | both live (R15) | [x] covered: distortion-world-switching.test.mjs 'row 45 and R15: Venusaur ex Tranquil Flower (Stellar Crown 001)…' |
| 46 | Ability "when this Pokémon moves to the Active Spot" on the reserve promoted by row 26 | fires for a move on its owner's turn; a promotion after a Knock Out belongs to the Knock Out turn (design 075 slice 7, compendium 343, 2265) | [x] covered: distortion-world-switching.test.mjs 'row 46: Cobalion ex Metal Road (Chaos Rising 103) on the reserve promoted…', 'row 46: … moved from the Active Spot to the Bench row…' (see Deviations) |
| 47 | Gale Thrust by a Pokémon that was already on the Bench when the Stadium arrived | 60 (not moved); by a Pokémon that came from the Active Spot this turn → 230 | [x] covered: distortion-world-switching.test.mjs 'row 47 and R13: Mega Lopunny ex Gale Thrust (Phantasmal Flames 128)…' |
| 48 | Opponent disconnects / never answers a `zoneFocus` or `promote` choice | handled exactly as any open pending choice is today; no new waiting state | [x] covered: distortion-world-view.test.mjs 'row 48: an unanswered zoneFocus or promote choice waits like any open choice; the clock still ends the game' (see Deviations) |
| 49 | Crash between probe and committed run | none possible: probe and dry-runs are pure and discarded; one state replaces another atomically | [x] covered: distortion-world-audit-fixes.test.mjs 'Zacian V Intrepid Sword (30th Celebration 138) on a normal board: a command never writes into the state it was given', 'Zacian V Intrepid Sword (30th Celebration 138) on a swapped board: the probe run does not mark the Ability used before the real run'; distortion-world-review-fixes.test.mjs 'Spell Tag (Lost Thunder 190) under Distortion World places all 4 counters…' (see Deviations, slice 7 and review) |
| 50 | Repeated identical command (double click) | second attack rejected by the `attackerAttacked` gate; second focus answer rejected `no_pending_choice` (`reduce.mjs:238`) | [x] covered: distortion-world-attack.test.mjs 'row 50: a repeated attack and a repeated focus answer are both rejected' (see Deviations) |
| 51 | Events for a swapped side | `from` / `to` / `zone` name physical zones; ids unchanged; FX anchor on ids | [x] covered: distortion-world-transitions.test.mjs 'rows 13 and 51…', 'rows 16 and 51…', 'row 15…'; zone-roles.test.mjs 'translateEventZones…' |
| 52 | Old client (no `zoneRoles` handling) | renders the physical board correctly; can answer choices; cannot start a Bench-row attack (no button) | [x] covered: distortion-world-view.test.mjs 'row 52: an old client gets a physical board, a choice it can answer, and no Bench-row attack button' |
| 53 | Bot on a swapped board | lists every fighter's attacks, answers `zoneFocus` | [x] covered: bot/__tests__/distortion-world-bot.test.mjs 'row 53: a bot-vs-bot game under Distortion World plays 12 turns with no rejected command and no stall'; e2e-options.test.mjs swapped-side tests (see Deviations) |
| 54 | Stack guard: evolved fighters and an evolved reserve | no guard report; reads go through the top card | [x] covered: distortion-world-attack.test.mjs 'row 54: evolved fighters and an evolved reserve…' |
| 55 | Never-prompt command reads "the Active" of a multi-Active side unfocused | test runs throw; fixed by pluralising that loop | [x] covered: zone-focus.test.mjs 'step 2: a never-prompt command that reads a multi-Active side unfocused throws…' |
| 56 | The published set still carries the PR 355 wording for this card name | not recognised → the card is inert until its text is updated; I310 tracks the data update | [x] covered: zone-roles.test.mjs 'recognizer: the PR 355 Distortion World wording (I310) is not recognised' |
| 57 | Setup phase | struck: a Stadium cannot be in play before the first turn | n/a |
| 58 | Two role-swap Stadiums in succession | struck as a separate case: roles are derived from the Stadium in play at each tail, so it is row 11 with no net change | n/a |

## Test plan
- Unit: `zone-roles.test.mjs` (frame round-trip is the identity on state and hash; payload and
  event translation; recognizer accepts both scans, rejects the PR 355 text), `zone-focus.test.mjs`
  (derived focus: present, newcomer, vacated; probe/dry-run grouping; RNG untouched by dry-runs).
- Integration (`shared/engine/__tests__/distortion-world-*.test.mjs`, fixture style of
  `customhb-pr355.test.mjs`): one test per edge row and per row of the two interaction tables,
  each naming its corpus row.
- Corpus audit `pnpm audit:distorted` (new, modelled on the evolved twin, D263):
  (a) **isomorphism twin** — a board with one fighter per side and the old Active as reserve must
  produce, card by card, the outcome of the same board without the Stadium, mapped back;
  (b) **flank twin** — the same board plus two decoy fighters per side: decoys must be untouched
  unless the text is plural. Flags `distorted:outcome`, `distorted:error`, `distorted:flank`,
  `distorted:unplayed`; baseline committed; new flags fail the audit.
- Regression: full `pnpm test`, `TEST_BASE=origin/main pnpm gates`, `pnpm audit:oracle` and the
  three evolved audits unchanged (row 1).
- e2e: one Playwright game — play the Stadium, attack from the Bench row with a target pick,
  retreat, replace the Stadium, promote.
- Manual (user, localhost): the look of the swapped board and prompts (slices 6, 8).

## Migration / rollout
- No data migration: rooms live in memory; `zoneRoles` is absent on every existing state.
- The card stays inert until its text in the Homebrew set matches the recognizer (row 56).
- Revert path: revert the landing commits. Slice 1 (accessor refactor) is behaviour-neutral and can
  stay. A room that has `zoneRoles` set at the moment of a revert deploy is an in-memory room and
  is gone with the restart.
- Kill switch during rollout: `isRoleSwapStadium` is the single gate; returning `false` disables
  the feature with no other change.

## Work plan — slices ≤1 session, each leaving the repo green
Judgment ends above this line. Each slice is a pinned contract: a builder at low effort executes it
without choosing anything. Writing a row needs a choice? Make it in Options/Design first, then pin it.
| Slice | Files (create / modify) | Signatures & data shapes | Test cases: input → expected | Rulings used (source) | Green when |
|---|---|---|---|---|---|
| 1 | modify the files holding the 27 + 4 `reduce/` and 2 + 1 `effects/` singular reads and the 21 `rootsIn(...active...)` sites; `pokemon-in-play.mjs`; create `__tests__/single-active-reads.test.mjs` | `active?.find(isRoot)` → `activeOf(player)`; a `rootsIn(active)` result indexed `[0]` or destructured to one → `activeOf`; iterated results stay; add `activesOf(player)` = all active roots | harness test: no `active?.find(isRoot)` or `rootsIn(<…>.active)[0]` outside `pokemon-in-play.mjs` → 0 matches; no behaviour test (zero behaviour change) | n/a | `pnpm test:changed`; `npx eslint --quiet` on touched files |
| 2 | create `zone-roles.mjs`, `rules/zone-roles.mjs`, `reduce/zone-focus.mjs` (steps 1–2 of `applyWithFocus` only), `__tests__/zone-roles.test.mjs`, `__tests__/distortion-world-transitions.test.mjs`; modify `reduce.mjs` (wrapper, `settleZoneRoles` before the first `settlePromotionChoices`), `reduce/retreat.mjs` (`benchCleanup(card)` extracted), `reduce/knockout.mjs` (`stampActivePromotions` skip), `state.mjs` (`zoneRoles` in initial state, clone, hash), `view.mjs` (`zoneRoles`), `commands.mjs` (integer checks for the four focus fields) | as in Design: Data model, Recognizer, The frame, Transitions | edge rows 1, 3–11, 13–17, 51, 57–58; recognizer: scan 2 → true, scan 1 → true, PR 355 text → false; `hashState(unframe(frame(s))) === hashState(s)` | source text (user scan 2026-12-09); Dragonite ex Not For You (customhb-500 text, `set.json`) | `pnpm test:changed` |
| 3 | modify `pokemon-in-play.mjs` (focus-aware `activeOf`, `setActiveFocus`, ledger), `reduce/legality.mjs` (`resolveAttacker`; new reasons `attacker_required`, `invalid_focus_target`), `reduce/attack.mjs` (focus set), `reduce/zone-focus.mjs` (step 3), `reduce/choice.mjs` (`zoneFocus` resume/cancel), `reduce/turn.mjs` (`resolveCheckup` plural); create `__tests__/zone-focus.test.mjs`, `__tests__/distortion-world-attack.test.mjs` | as in Design: Focus, Attack flow, Rules that become plural | edge rows 2, 12, 18–30, 36, 50, 54, 55; row 23 numbers: 60 vs Weakness ×2 → 120, vs Resistance −30 → 30; row 24: target 60, reserve 20, other fighters 0 | R2–R4, R7, R8, R12; Jirachi V (Sword & Shield Promos SWSH299) for R10; Meowth ex (Perfect Order 121) row 28 | `pnpm test:changed`; `pnpm audit:oracle` unchanged |
| 4 | modify `reduce/zone-focus.mjs` (steps 4–6), `reduce/retreat.mjs` (`ownActiveId`), `effects/executor.mjs` (`switchOpponentOut` raised by the each-player parse asks the owner first), `rules/trainer-effects.mjs` (marks that step `ownerPicksOutgoing: true`); create `__tests__/distortion-world-switching.test.mjs`, `__tests__/distortion-world-trainers.test.mjs` | `applyWithFocus` complete; step field `ownerPicksOutgoing: boolean` | every row of both interaction tables with the corpus row named in the test title; edge rows 31–42, 45–47; row 47: 60 and 230 | R6, R9–R11, R13, R15; rows cited in the two tables | `pnpm test:changed`; `pnpm audit:oracle` unchanged |
| 5 | modify `rules/ability-combat.mjs` (`benchLimitOfSide` → 1 for a swapped side), `reduce/legality.mjs` (`moveCard` row-full check), the five Active push sites (row limit); create `__tests__/distortion-world-placement.test.mjs` | `benchLimitOfSide(ctx)` reads `ctx.state.zoneRoles`; view `benchLimit` stays physical | edge rows 43–44; Nest Ball with a reserve present → no Pokémon is placed (effect fails, existing `bench_full` skip); with an empty Active Spot → the Basic lands in the Active Spot; view `benchLimit` = 5 | R5 (6A), R14; Nest Ball (Paldean Fates 084) | `pnpm test:changed` |
| 6 | modify `reduce/action-verdicts.mjs`, `server/game/room.mjs` (`withZoneFrame` in `VIEW_READERS`), client files named in Design § Client and bot, `bot/bot.mjs`, `e2e-options.mjs`; create `__tests__/distortion-world-view.test.mjs`, one Playwright spec | `actionVerdicts.pokemon` shape as in Data model | edge rows 48, 52, 53; the e2e game in Test plan | R2, R6 | `pnpm test:changed`; the e2e spec |
| 7 | create `scripts/lib/distorted-twin.mjs`, `scripts/audit-distorted.mjs`, baseline file, `package.json` script `audit:distorted` | flags and twins as in Test plan | audit exits 0 against its committed baseline; every `distorted:flank` and `distorted:error` flag is either fixed with a test or listed in Deviations with its corpus row | n/a | `pnpm audit:distorted`; full `pnpm test`; `TEST_BASE=origin/main pnpm gates`; `pnpm audit:oracle`; review by an agent that did not write the diff |
| 8 (visual, `fx-designer`) | `stadium-environment-layout.mjs`, `stadium-environment-mesh.js`, mat CSS | a board keyed on the card name "Distortion World"; a swapped-zones cue driven by `view.zoneRoles` and the `zoneRolesChanged` event, queued through `netcode/advisory-animations.js` | visual: user checks on localhost | n/a | lint clean; `fx-preview` capture attached to the PR |
Landing commit also closes I310, adds the DECISIONS lines for Options 1–8, and updates MAP and STATE.
Banned in a slice row: "decide", "TBD", "as needed", "appropriate", "handle edge cases", "etc.".

## Deviations (Builder appends here during build)
- Slice 1: the re-taken census found 70 singular reads (60 `reduce/`, 10 `effects/`, 0 `rules/`/top level), incl. 8 multi-line or local-alias forms (`zone.find(isRoot)` after `const zone = …active…`); `single-active-reads.test.mjs` also matches the alias form. All 70 now go through `activeOf`.
- Slice 2: `translateEventZones(events, sidesAtEmit)` takes `sidesAtEmit(event, index) → boolean`, built by `eventFrameReader(initialFrame, flips, state)`; `flipSide(draft, id, { at })` records flips in a transient `draft.zoneFrameFlips` that `unframeDraft` deletes.
- Slice 2: an event's side is the holder of its `instanceId` first, then `event.playerId` (the zone belongs to the card's holder).
- Slice 2: `runFramed` also maps the logged command (`commandLog` tail) back to physical zones, so replay and `undo` frame it exactly once; it unframes a result whenever `zoneFrame` is set, which covers a Stadium arriving in a command that started with no swapped side.
- Slice 2: `zoneRolesChanged.source` is the role-swap Stadium in play, `null` on a leave after it is gone (`zoneRoles` stores `true`, not the id).
- Slice 2: `promotionPending = 'distortion'` gets its own prompt ("Your Active Spot is empty — choose a Benched Pokémon to move to the Active Spot") instead of the Knock Out wording; an existing `promotionPending` is never overwritten.
- Slice 2: `ownActiveId` / `opponentActiveId` are checked in `validateCommandShape` for every command; `attackerInstanceId` in the `attack` schema (`targetInstanceId` already was).
- Slice 2: `reduce/zone-focus.mjs` exports `focusPassApplies(state, command)` (the steps 1–2 gate; never-prompt types: `pass`, `takeTurn`, `setup`, `loadDeck`, `timeOut`, a `resolveChoice` answering `promote` / `zoneFocus`).
- Slice 2: `isRoleSwapStadium` reads `cardPrintedText` (a Cloud Nine–negated Stadium is inert) and requires Stadium typing or "this Stadium" in the text.
- Slice 2: row 15 is covered by the holder leaving play (`moveCard` → discard); manual damage counters do not Knock Out, and an attack KO is slice 3 work. Row 13 starts from a state whose Stadium is already gone and opens a retreat Energy choice in the same command.
- Slice 2: the PR 355 wording is not in the repo verbatim (set.json renumbered, I310 holds a summary); the recognizer test uses the opening sentence quoted in the design header.
- Slice 3: the `zoneFocus` choice has `min: 0, max: 1`: an empty answer cancels, the reducer's convention for every optional pick (the mat picker offers Cancel only when `min === 0`, `client/src/setup/netcode/mat-pick-request.mjs:108`).
- Slice 3: `reduce/choice.mjs` only puts `suspended` back; the deferred command is re-applied by `resolveFocusChoice` in `reduce/zone-focus.mjs` (it needs the reducer). The answer is checked by a run on a cloned RNG; the log keeps the `resolveChoice` (it replaces the deferred command's entry), so a replay asks and answers again.
- Slice 3: the ledger records sides by `playerId`, not `zones.active` arrays (`armActiveLedger()` / `disarmActiveLedger(ledger)`); `forEachActive(player, visit)` is the R12 helper; the guard's mode is `focusGuardMode` / `setFocusGuardMode` in `stack-guard.mjs` (env `FOCUS_GUARD`; throws only in test runs, after the run).
- Slice 3: `attackFocusReason` (`reduce/legality.mjs`) runs in `validateReferences`, the first gate (same result shape as a legality rejection), whenever the attacker's or the opponent's side is swapped; with neither swapped `targetInstanceId` keeps its old any-card meaning.
- Slice 3: step 3 with no legal target returns the default run's error (or the first target's dry-run error should the default run not fail); one legal target among several is filled in without a prompt.
- Slice 3: `attackCommand` sets focus only when a side is swapped (no swapped side: no `activeFocus`, today's state and hash).
- Slice 3: loops made plural with `forEachActive` (R12; the guard reports the unconditional reads on any `pass` — sleep locks, deferred markers, tool heals, Checkup, counter markers, turn-start barriers — the others are their conditional siblings in the same Checkup): `reduce/turn.mjs:59` applyAbilitySleepLocks, `:202` resolveDeferredKnockouts, `:255` applyDeferredActiveDamage, `:302` applyEndOfTurnToolHeals, `:330` applyEndOfTurnAbilityHeals, `:352` applyDeferredActiveHeal, `:611` applyCheckupCounterMarkers, `:673` applyAttackedLastTurnBurns (one flip, every Active Burned), `:791` resolveCheckup, `:861` applyOpponentTurnStartBarriers (one flip, every Active marked).
- Slice 3: `returnAttackerToHand` (`reduce/attack-steps.mjs`, Tuck Tail) ended the game when the attacker left with no reserve even with other fighters in play; it now returns while another Active remains (R8).
- Slice 3: pending choices are not translated at the frame boundary. Their options carry instance ids only (`createPendingChoice` keeps `instanceId/name/src/type`); zone names live only inside resume tokens (`hostZoneId`, …), which are read back under the same frame because roles never change while a choice is open (R16) — translating them would break the resume.
- Slice 3: row 50's repeated attack is rejected "It's not your turn." (the first attack ended the turn); the `attackerAttacked` gate itself is row 21.
- Slice 3: the reducer reads `weakness: { type, value }` / `resistance: { type, value }` (`rules/attack-engine.mjs:239,283`); the tests use that shape.
- Slice 4: step 5 groups dry-runs by `hashState` + events + `rngCursor` + the open choice, plus each side's `activeFocus` while a chain stays open (a later step of that chain reads the focus, so candidates that differ only there are different outcomes). One outcome re-enters `applyWithFocus` with that field filled, so the next side is probed afresh. No legal candidate → the unfocused run on the caller's RNG (its error).
- Slice 4: the chooser of a focus prompt is the acting player: for a `resolveChoice`, the open choice's `resumeToken.initiatorPlayerId` (Escape Rope's own-side prompt goes to the player who played it, after the opponent answered). Prompts: "Choose which of your Pokémon this applies to" / "Choose which of your opponent's Pokémon this applies to".
- Slice 4: `focusFromPayload` (`reduce/zone-focus.mjs`), called in `runFramed`, sets `activeFocus` from the command's focus fields (`ownActiveId` / `opponentActiveId`; `attackerInstanceId` / `targetInstanceId` for `attack`) on each swapped side; `focusFieldReason` (`reduce/legality.mjs`, in `validateReferences`) rejects an id that is not an Active of that side with `invalid_focus_target`. Retreat needed no `reduce/retreat.mjs` change: its gate and `applyRetreatSwap` read `activeOf`, which follows the payload focus (R6).
- Slice 4: the Trainer legality gate read both Actives for every Trainer (`ownActive` / `opponentActive`), so the probe saw unfocused reads on cards that name no Active (Escape Rope, Nest Ball) and asked. It now reads them only when the play condition names one (`playConditionActiveReads`, `rules/trainer-play-conditions.mjs`).
- Slice 4: Escape Rope's owner pick is stored in the executor context as `<stepIndex>:outgoing`; the resumed step's selection is that pick, and the reserve comes in without a second pick. One switchable fighter → no prompt; none → the half is skipped `switch_locked`. The card is now playable when either player can switch ("If a player does not have a Benched Pokémon, they don't switch"), on normal boards too; before, both players needed a Benched Pokémon.
- Slice 4: Full Heal (Champion's Path 051) with one Poisoned fighter among three asks, with all three as options: row 38 and § Focus step 5 say so; the Trainer table's "(Full Heal with one Poisoned fighter never asks)" contradicted them; the table now says the same as row 38.
- Slice 4: row 34 attack half: Magnetic Tension with no reserve does not switch, and its 40 lands on the Defending Pokémon (the focus never moved), exactly as on a normal board with an empty Bench today; the table's "no 'new Active' damage" would have needed a normal-board change too; the table now states parity with the normal board.
- Slice 4: row 46: (superseded by design 075 slice 7: the promotion now settles before the turn passes, so the reserve is stamped on the Knock Out turn and Metal Road's gate refuses it; compendium 343, 2265) originally the promotion settled after the turn passes, so the reserve was stamped on its owner's turn and Metal Road passed its gate; that board has no other Pokémon holding {M} Energy (putting one into play is slice 5 placement), so the Energy move itself is tested after a Switch in the owner's turn (R13).
- Slice 4: Nest Ball is tested with an empty Active Spot only (R5); the occupied Active Spot is slice 5.
- Slice 4: pre-existing bugs fixed on the way, each with a normal-board test: Switch Cart (Astral Radiance 154) parsed only its heal (now `switchOwn` + heal and play condition `activeStage=Basic`); Team Yell Towel (Shining Fates 063) healed only the player's Active (second `healAmount` step with `side: 'opponent'`; "your Active Pokémon" heals read `activeOf`, not the first zone card); Mega Gengar ex Shadowy Concealment applied to a Poison Knock Out (`handleKnockout` reads the attacker only for a Knock Out by an attack); Warp Energy (Crimson Invasion 123) switched `activeOf` instead of its host (`swapActiveBench` takes `outgoing`).
- Slice 4: Magic Bounce (`reduce/turn.mjs` `applyAbilityStatusImmunity`) visits every opposing Active (R12). The never-prompt guard missed it because a condition bounces only in the command that applied it (an attack, Trainer or Ability), never in `pass` / setup / a promote answer; inside an attack the focus is set. The guard has no hole.
- Slice 4: tail-settle `activeOf` reads outside `reduce/turn.mjs`, decided per R12: `reduce/knockout.mjs:353` and `:418` (attacker of a Knock Out) — read only for an attack Knock Out, where the attacker is focused (fixed: a Checkup Knock Out read p1 unfocused in `pass`); `reduce/knockout.mjs:144` (Tool moving Energy from the attacker) — inside the attack-only Tool effects, focused; `reduce/attach.mjs:200` (Psychic Charge-style counters on attach) and `:743` (Charmed Charm) — run in the attaching command, so the probe asks (R9), singular; `effects/special-energy.mjs:94` (`swapActiveBench`) — in the attach command, singular (R9) except Warp's host; `reduce/choice.mjs:164,182,669,729` — attack-chain resumes, where the chain's persisted focus answers. None needed `forEachActive`.
- Slice 5: the frame, not `zoneRoles`, sets the limits: `sideContextFor` carries `zoneFramed` (`state.zoneFrame[playerId]`); `benchLimitOfSide` returns 1 and the new `activeLimitOfSide` returns the Bench row's limit only then. The view's `benchLimitFor(state)` reads the stored physical state, so it stays 5 with no view change; a `zoneRoles` read would have made it 1.
- Slice 5: the row-full rejection keeps the existing reason `active_occupied` (reasons name roles, as row 43's `bench_full` does). `moveCard` from hand or from the Active Spot onto the Bench row is rejected `active_occupied` while a fighter is there, as on a normal board with an Active Pokémon (R5, Option 6A: the row refills only by retreat, switch or promotion); § Capacity first said "row full at the bench limit" and was corrected.
- Slice 5: the five Active push sites need no new check; each keeps the row size by construction and has a test: `effects/attack-steps.mjs` `atkMoveAttachedToNewActive` (attached cards only), `effects/trainer-steps.mjs` `promoteToActive` (only into an empty row, see the next line), `switchBenchToActive` (swap), `selfBenchPlacementAbility` with `swapActive` and `putHandBasicAsActive` (swaps gated on an empty reserve). The other entries (`moveStackBetweenZones` swaps in retreat, switch, gust; `promoteBenchToActive`, whose `promote` gate needs an empty row) are swaps or fill an empty row.
- Slice 5: `effects/trainer-steps.mjs` `promoteAfterActiveLeaves` promoted the reserve when one of several fighters left (Penny, Paldean Fates 239), and the pick-up filters of `returnPokemonToHand` / `shufflePokemonIntoDeck` refused a fighter with no reserve though another stayed; both now follow R8 (`mayLeavePlay`). Normal boards are unchanged (one Active at most).
- Slice 5: R14 on a falling limit: `settleBenchLimits` also trims the Bench row under the frame (`zoneId: 'active'` in the `benchLimitTrim` resume token; `resolveBenchLimitTrim` takes `zoneId`). Sky Field replaced by Distortion World with 7 on the Bench asks to discard 2 fighters; before, the row kept 7.
- Slice 6: the role frame for view readers is one helper, `framedReader(reader)` (`zone-roles.mjs`); `room.mjs` exports `VIEW_READERS` with `attackExtrasFor`, `costDiscountsFor` and `actionVerdictsFor` wrapped, `benchLimitFor` left physical (stays 5). `tools/log.mjs` wraps the same readers so an exported log's views match the room's.
- Slice 6: verdict shape on a swapped side: the reserve keeps the top-level `activeId` / `attacks` / `retreat` (reasons "A Benched Pokémon can't attack." / "A Benched Pokémon can't retreat.", unless its attack prints the Bench clause, R15); with no reserve the top-level fields are omitted. A fighter's damage preview with 2+ possible targets is `{ resolved, base }` (the target is not known yet); with one target it is the full outcome.
- Slice 6: row 48 is tested through the existing clock (`timeOut`), the only path an unanswered choice takes today; row 53 is a Node bot-vs-bot test (`viewFor` + `VIEW_READERS` + `enumerateOptions` + `decide`), not Playwright, so it runs in `pnpm test`.
- Slice 6: the client forwards focus fields for `attack` (`attackerInstanceId`, `targetInstanceId`, `ownActiveId`, `opponentActiveId`) and `retreat` (`ownActiveId`, `opponentActiveId`) only: those are the only commands the client sends that name a fighter; every other command gets its focus from the server's `zoneFocus` prompt.
- Slice 6: the sidebox Attack button on a swapped side opens the card focus of the first fighter that can attack (`openSwappedAttackOverlay`); the inspector's R15 gate uses a server verdict for a Bench-row card only when the card's role differs from its physical zone, so a normal Bench still ignores verdicts.
- Slice 6: the e2e fixture had no Trainer text, so `e2e-mode.mjs` `stampE2eCard` gives the fixture rows named Distortion World (design header, verbatim) and Penny (out/pkmn-trainer-cards.json, Paldean Fates 239) their printed text; the Playwright spec redeals until p1 goes first, because the armed e2e bridge (needed when `readyUp` rebuilds the decks) answers the coin for the winner.
- Slice 6: the bot's attacker lookup (`bot/heuristic-scorer.mjs` `attackerOf` / `optionDamage`) reads the option's `attackerInstanceId`; on a swapped side its Energy preference targets fighters with an unmet attack cost.
- Slice 6: pre-existing glow race fixed (`rules-bridge.js`): the glow refresh also runs on `board-view-applied`, because `rules-turn-view-applied` fires before `lastAppliedView` holds the new view, so a refresh it started scored the previous view (the reserve and a Basic in hand kept glowing beside the fighters); test `glow-view-refresh.test.mjs`.
- Slice 6: the Ability glow and the e2e Ability options read position gates by role: `collectUsableAbilityCandidates(..., { zoneSwapped })` gives each candidate a `roleZone` that `filterUsableAbilities` checks (`zone` stays physical). An "if this Pokémon is in the Active Spot" Ability (Mega Greninja ex, Chaos Rising 122) glows on a fighter and not on the reserve; the inspector already read `roleZone`.
- Slice 7: the isomorphism twin is the evolved-twin harness board (one Active, three Benched per side) with each side's zones exchanged: the lone Active is the one fighter, the three Benched are the reserve, so the audit lifts the reserve limit (§ Capacity) with `liftReserveLimit(true)` (`rules/ability-combat.mjs`, audit-only, nothing in play sets it). The lone board gets an inert stand-in Stadium named "Distortion World" with no text, so both boards print the same Stadium line; the iso board is read back with `outcomePrint(frameState(state))`.
- Slice 7: when the effect makes Distortion World leave play (256 rows: Stadium cards that replace it, effects that discard a Stadium) the outcome is not compared: with a lifted reserve of three the leave transition does not produce a board the lone one can match. The flank check still runs on those rows.
- Slice 7: on the flank board the probe attack names its attacker and target (the original fighters), so the exchange never asks; it stops when the opposing original has left play (only decoys would be left to hit). A `zoneFocus` question is answered with the original fighter of the side it asks about, and the answer runs on the command's own RNG seed, so a coin the deferred command flips lands as on the lone board (Igglybuff Sleepy Voice, Cosmic Eclipse 168, flagged `distorted:error` on another seed). A row whose seed-1 runs draw no random number plays that seed only.
- Slice 7: a plural text (`isPluralText`: "each/all/every … Pokémon", "each player's … Pokémon" but not "each player's Active Pokémon" (R10), a Checkup or between-turns effect on "your (opponent's) Active Pokémon" (R12)) may touch the decoys; the audit counts those under the expectation `PLURAL_REACH` (42 rows) instead of flagging them. `EXPECTED` (ruling-required outcome differences) is empty: no row needed one.
- Slice 7: engine bug found by the audit, normal boards too: `cloneGameState` copied `player.flags` one level deep, so `abilitiesUsed` / `evolved` / `energyAttachPlan` were shared and a command wrote into the state it was given. Under Distortion World the focus probe ran the command first, so every once-per-turn Ability was refused "Ability already used this turn." (903 `distorted:error` rows, e.g. Zacian V Intrepid Sword, 30th Celebration 138); `cloneFlags` (`state.mjs`) copies each list or object flag. Edge row 49 depends on it.
- Slice 7: engine bug found by the audit, normal boards too: Mr. Mime-GX Breakdown (Team Up 67, "…put 1 damage counter on their Active Pokémon for each card in your opponent's hand") put its counters on every opposing Pokémon (`atkCountersEach` ignored `scope: 'active'`); it now hits `activeOf` only, the Defending Pokémon under the swap (the one `distorted:flank` row).
- Slice 7: `canonicalEffectWording` (`rules/effect-wording.mjs`) remembers its last 4096 texts (a pure function the engine called on the same texts on every read, 12% of the audit's time); the audit runs in about 20 minutes on 4 workers.
- Slice 7: the baseline holds only the 94 `distorted:unplayed` rows, each with the lone board's refusal; all 94 are `twin:unplayed` in the evolved audits' baselines too (play conditions the harness board does not meet: Prize counts, last card in hand, first turn, a named partner in play).
- Slice 8: the board is keyed on the name alone (`NAME_ONLY_KEYS` in `stadium-environment-layout.mjs`): the card is in no `set.json` (it reaches the client from an upload or the e2e fixture's set `e2e`), and no printed Stadium shares the name; the set.json board test skips name-only keys. The board (`stadium-env-distortion.mjs`) reuses Dimension Valley's isles (`ISLAND_GLSL` exported from `stadium-env-dimension.mjs`, `rockGeometry`, its rock/void/sparkle vertex shaders) with its own layout (some far and side isles upside down), stone, void and light.
- Slice 8: no mat CSS: the legacy 2D mat is unreachable (D220, the board is three.js only), so the cue lives in the 3D scene only (`board3d/zone-role-cue.{mjs,js}`), driven by `boardModelFrom`'s new `zoneRoles: { self, opp }` (from `view.zoneRoles`), not by the event: a join or reconnect shows it from the view alone.
- Slice 8: a batch's `zoneRolesChanged` events plan one `zone-roles` scene (`zoneRoleFlips`, like `coinFlipRuns`) covering both sides; when queued it holds the sides' cue at what it showed (released by its play, a queue drop via `settleDroppedPlan` `release`, or the held-plan backstop), and it is pushed on a microtask so it plays after the Stadium board's reveal, which board3d.js queues on `board-view-applied`. Sound reuses samples: `discard-whoosh` (swap-on), `card-swoosh` (release).
- Review: every thrown-away run (the probe, each dry-run, the logged copy of a focus answer) runs on a deep copy of the state (`rehearse`, `reduce/zone-focus.mjs`), armed for the stack guard like the original; a refusal comes back on the caller's state. `cloneGameState` shared queues kept on the state, so the probe used up Spell Tag's counters (Lost Thunder 190 placed 2 of 4). `cloneGameState` now also copies every such queue (`__koToolCounters`, `queuedStadiumEvolves`, `pendingEffects`, …), on normal boards too.
- Review: a `zoneFocus` question raised after a rehearsal drew a random number or moved a card the chooser cannot see (a deck's order, the Prizes, another player's hand) has `min: 1` and `cancellable: false` (`readHidden`). Pokémon Reversal (HeartGold & SoulSilver 99) asked which Active only when its coin was heads, and Cancel then left the card in hand with the coin known. Questions that read nothing hidden stay cancellable (Slice 3 line above), and the attack-target question is unchanged. Not covered: a question whose appearance depends on a card that is looked at but not moved.
- Review: the chooser's view of a `zoneFocus` choice carries `resumeToken: { effectType, side }` only (`choice-zone-view.mjs`); the stored token keeps the deferred command and any suspended choice. `ZONE_FOCUS_EFFECT` lives in `zone-roles.mjs` (no imports) and is re-exported by `reduce/zone-focus.mjs`.
- Review: R19. `stadiumEffectsNegated` (`rules/ability-combat.mjs`) reads the physical Active Spot, and `syncStadiumNegation` also runs before `settleZoneRoles` (`reduce.mjs`): with Cloud Nine on the Bench row the roles flipped on every command, and with it in the Active Spot Distortion World took effect for one settle before the mark was set.
- Review: the sidebox Attack button builds its focus card from the renderer's registry (`image-logic/in-play-focus-card.mjs`, `openAttackOverlayFor` in `click-events.js`): under server views the zone arrays carry no image, so the button opened nothing and sent attack 0 with no attacker (refused `attacker_required` with 2+ fighters). An evolved Pokémon opens with its Evolution. The same on a normal board, where the button used to attack directly (design 074 A3 said it opens the overlay). Playwright steps 8b and 18b.
- Review: the swapped-zones cue frees label textures of sizes it no longer draws; FX switched off after a flip was queued lands the cue when the plan's turn comes instead of waiting for the backstop; the set.json board test lets a name-only board be in the set or not.
- Review, what `pnpm audit:distorted` does not test: plural wording is judged on a card's whole text, so a singular sentence on a card that also has plural text is not flank-checked; flank attacks name attacker and target, so the target question (R2) is covered by the unit tests only; the reserve limit is lifted, so R5 (an occupied Active Spot refuses the placement) is covered by `distortion-world-placement.test.mjs` only; the 256 rows where the Stadium leaves compare nothing after the leave; seeds 1 and 2 only, and a focus question is always answered with the original fighter.

---
Self-approval checklist (only when the user is unreachable):
- [ ] Every constraint traceable into the Design section
- [ ] Every edge-case row has an expected behavior (or a written strike reason)
- [ ] Interfaces fully named and typed — no hand-waving
- [ ] Slices each ≤1 session and independently green
- [ ] Every slice row is pinned: files, signatures, test cases with expected values, card rulings
      cited (corpus row / TCGdex id) — no banned words; a builder would make zero choices
- [ ] No section reads "TBD"
