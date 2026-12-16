# 093: One accessor for the Pokémon in play, and a guard on the Basic under it
Status: shipped (self-approved — user unreachable; the user asked for this step by name: "do step 1 and the Round fix, then step 2")
Date: 2026-12-05 · Session: S-cloud (branch claude/zen-babbage-l1ez5k, PR 343)

## Problem
An evolved Pokémon is stored as its Basic (the root) with the Evolution cards attached to it (D40).
The root holds the id, damage and conditions; what the Pokémon *is* is printed on the top card. Any
code that reads a printed field off the root reads the Basic's — silently, and only when the Pokémon
is evolved. Step 1 (D263) finds such a read when it changes an outcome. This step makes the read
itself an error in test runs, and gives the engine one module that knows how a Pokémon is stored.

## Constraints
- D40 stays: storage is not flipped (ruled out with the user; netcode, saved states and the client
  all address a Pokémon by the root's instanceId).
- Production pays nothing: the guard is off unless a test run or an audit turns it on.
- `shared/engine` is DOM-free and also loaded by the browser: no Node-only API at module load.
- No new dependency. No schema or netcode change: the state shape and every event stay as they are.
- Card text is looked up, never recalled (directive 7): every test names its corpus row.

## Current state
- `rules/evolved-pokemon.mjs`: `topPokemonCard(zoneCards, root)`, `evolvedView(zoneCards, root)`
  (root's state + the top card's printed fields, BREAK merge), `shownName(state, card)`,
  `priorEvolutionCards`, `evolvedFromCard`, plus evolution rules (Rare Candy, `stampCanEvolve`).
- `reduce/shared.mjs`: `inPlayView(state, card)` (the view plus type changes from markers, Tools,
  Multitype), `rootsIn(cards)` (unattached Pokémon).
- `effects/trainer-steps.mjs`: `rootsOf(player)`, `activeOf(player)`, `benchRootsOf(player)`,
  `topPokemonCard(player, root)`. `effects/executor.mjs`: `inPlayRoots`, `inPlayTop`.
  `rules/ability-executors.mjs`: a second `rootsIn`. `rules/ability-combat.mjs`: `sideTops`, `rootsOf(cards)`.
- 159 inline tests of `attachedTo` for null in 27 engine files (`(c) => !c.attachedTo` and kin).
- The view's field list (11 fields) lacks `weaknesses`, `resistances`, `ability`, `evolvesFrom`,
  `evolvesFromBase`, `form`, `text`; and it copies a field only when the top card's is non-null. The
  client omits a null Weakness (`card-stats.js:63`), so an Evolution that prints no Weakness or
  Resistance keeps its Basic's (customhb: 10 Weakness pairs, 39 Resistance pairs).
- A census with a recording prototype of the guard (full test suite + the three twin audits) found
  104 read sites in 25 files: most are leaf readers (`card-classify`, `ability-executors`,
  `attack-damage-context`, `cards.mjs` `isBasicPokemon`/`getRetreatCostCount`) handed a root.

## Options
1. **Where the guard lives.** (A) Accessor properties armed on evolved roots for the length of one
   `applyCommand`, restored after — nothing leaks into results, snapshots or the wire. (B) A Proxy
   around every card — identity changes (`zone.includes(card)`, `===`) break across the engine.
   (C) Static lint only — cannot tell a root from a view. **Pick A.**
2. **When it is on.** (A) `STACK_GUARD` env, else `throw` when `NODE_TEST_CONTEXT` is set (every
   `node --test` child), else off; the twin probe turns it on for audits. (B) Each test file opts in
   — new tests forget. **Pick A.**
3. **Printed-field list.** (A) One list in the guard, shared by the view. (B) Invert: list the state
   fields and take everything else from the top card — a state flag missing from the list would be
   dropped from every view. **Pick A**; identity fields (`id`, `set`, `number`, `src`, `type`,
   `canEvolve`) stay the stored card's own and are not guarded.
4. **Absent field on the top card.** (A) A loaded top card (`hp != null`) decides every printed
   field, absent meaning "prints none"; an unloaded one (stats not landed) overrides only what it
   has. (B) Keep "non-null wins" and special-case Weakness/Resistance — the next field repeats the
   bug. **Pick A.**
5. **Helper names.** (A) Move the existing names (`rootsOf`, `activeOf`, `benchRootsOf`, `rootsIn`,
   `topPokemonCard`, `evolvedView`, `shownName`) into the accessor module unchanged, delete the
   duplicates, update imports. (B) Rename everything to a new vocabulary — ~650 call sites of churn
   for no behaviour. **Pick A**, plus the new entry API below.
6. **Cycle between `cards.mjs` and the guard.** `cards.mjs` must sanction its kind predicates; the
   guard must know what a stack is (`isPokemon`). (A) Split: `stack-guard.mjs` is a leaf (mode,
   sanction, property traps), `pokemon-in-play.mjs` owns the stack shape and opens guard sessions.
   (B) An import cycle. **Pick A.**
7. **Views frozen under the guard** (to catch writes through a view): out of scope, not asked for.

## Design
**`shared/engine/stack-guard.mjs`** (leaf, no imports)
- `PRINTED_FIELDS`: name, hp, types, stage, subtypes, attacks, abilities, ability, weakness,
  resistance, weaknesses, resistances, retreatCost, evolvesFrom, evolvesFromBase, form, text, rarity.
- `GUARD_OFF | GUARD_THROW | GUARD_RECORD`; `stackGuardMode()`; `setStackGuardMode(mode) → previous`.
  Initial mode: `process.env.STACK_GUARD` if valid, else `throw` when `process.env.NODE_TEST_CONTEXT`
  is set, else `off` (no `process`: off).
- `unguarded(read) → T`: runs `read` with the guard lifted (re-entrant).
- `StackReadError` (`.field`, message names the instanceId, the field and the reading `file:line`).
- `guardSession(arm, work) → T`: opens a session, calls `arm(armRoot)`, runs `work`, restores every
  armed card in `finally`, rethrows a violation `work` swallowed. `armRoot(card, isLive)`: replaces
  each printed field with an accessor whose getter reports when `isLive()` is true, the guard is on
  and no `unguarded` is open; setter stores. `armInOpenSession(arm)`: arms into the innermost session.
- `recordedStackReads()` for record mode.

**`shared/engine/pokemon-in-play.mjs`** (imports `cards.mjs`, `stack-guard.mjs`, `rules/evolution.mjs`)
- `isAttached(card) → boolean` (`card?.attachedTo != null`); `isRoot(card) → boolean` (a card, not attached).
- `unattachedIn(cards) → card[]`; `rootsIn(cards) → card[]` (unattached and `isPokemon`).
- `rootsOf(player) → card[]` (Active then Bench, unattached); `activeOf(player) → card|null`;
  `benchRootsOf(player) → card[]`.
- `topPokemonCard(zoneCards, root) → card`; `topCardOf(player, root) → card`.
- `evolvedView(zoneCards, root) → view` (rule of Option 4; BREAK merge unchanged).
- `shownName(state, card) → string`.
- `pokemonInPlay(player) → entry[]`, `activePokemon(player) → entry|null`, `benchPokemon(player) →
  entry[]`, `pokemonOf(state, cardOrId) → entry|null` (the Pokémon whose stack holds the card).
  `entry = { root, top, printed, zoneId, zoneCards }`: `root` is where state is read and written;
  `printed` is `evolvedView` (read-only; `=== root` when unevolved).
- `cardItself(card) → object`: an unguarded plain copy of one stored card, for code whose text means
  that card (devolve, "the Basic under it", an evolution line, a card leaving the stack).
- `guardStacks(state, work) → T` and `watchStacks(state)`: sessions over `guardSession`; every
  Pokémon root in play is armed, and `isLive` asks at each read whether a Pokémon card is attached
  to it now (`isPokemon`, so not a card attached as an Energy or Tool).
- Everything this module reads off a root runs inside `unguarded`.

**Wiring.** `reduce.mjs` `applyCommand` = `guardStacks(state, () => applyCommandToState(...))`, and
`watchStacks(draft)` after the clone. `cards.mjs`: `cloneCard`, and the kind predicates `isPokemon`,
`isEnergy` (heuristics that read `stage`/`hp`/`types`/`name` to tell a card's kind) run `unguarded`;
`isBasicPokemon` and `getRetreatCostCount` do not. `isPokemonToolCard` and `isSpecialEnergyCard`
(kind checks) likewise. `scripts/lib/evolved-twin.mjs` sets `GUARD_THROW` at load; a `StackReadError`
in a twin run is the finding `evolved:error`.

**Rule for a guarded read** (slice 2): the code is handed the Pokémon → read `evolvedView` /
`inPlayView` / an `entry.printed`; the code's card text names one card of the stack → `cardItself`;
the code asks a card's kind → the sanctioned predicate. No site is silenced by wrapping a caller in
`unguarded`.

**Lint.** `eslint.config.mjs`, for `shared/engine/**` except `pokemon-in-play.mjs` and tests:
`no-restricted-syntax` (error) on `!x.attachedTo`, `!x?.attachedTo`, and `x.attachedTo` compared to
`null`/`undefined` with `==`, `===`, `!=`, `!==`. Message names `isRoot` / `isAttached` / `rootsOf`.

## Edge cases & failure modes — the completeness contract; Builder ticks every row
| # | Case | Expected behavior | Covered by |
|---|---|---|---|
| 1 | no players / empty zones / null player | accessors return `[]` / `null`; `guardStacks` runs `work` | [x] pokemon-in-play.test: "empty and missing boards" |
| 2 | root without instanceId | has no stack: `topPokemonCard` is the root, never reported | [x] pokemon-in-play.test: "a root without an id has no stack" |
| 3 | unevolved Pokémon | `printed === root`; reads are free until it evolves, also mid-command | [x] stack-guard.test: "an unevolved Pokémon reads freely", "a Pokémon that evolves during the work is guarded from then on" |
| 4 | nested commands / a guard session inside a session | inner session restores only what it armed | [x] stack-guard.test: "sessions nest" |
| 5 | `work` throws | cards restored, error rethrown | [x] stack-guard.test: "restores the cards when the work throws" |
| 6 | a guarded read caught and swallowed by `work` | rethrown when the session closes, by every open session | [x] stack-guard.test: "a swallowed read is thrown at the end", "a read swallowed inside a nested session is thrown by the outer one" |
| 7 | the Pokémon devolves or leaves play mid-command | the root is itself again: reads are free | [x] stack-guard.test: "a root that is no longer evolved reads freely" |
| 8 | a Pokémon card attached as Energy/Tool (Electrode, Shedinja) | not an Evolution: host reads freely, `top` is the host | [x] pokemon-in-play.test: "a Pokémon attached as an Energy is not on top" |
| 9 | write to / delete of a printed field of an armed root (card stats land mid-game) | kept; the card is as the work left it | [x] stack-guard.test: "a write to an armed field is kept", "a field deleted while armed stays as the work left it" |
| 10 | armed card's key order and JSON after restore | identical to before the session | [x] stack-guard.test: "restore leaves the card as it was" |
| 11 | guard off (production) | `guardStacks` only calls `work`; no property is redefined | [x] stack-guard.test: "off: nothing is armed" |
| 12 | top card with stats not landed (`hp == null`) | overrides only fields it has (legacy rule) | [x] pokemon-in-play.test: "an unloaded top card keeps the root's stats" |
| 13 | loaded top card prints no Weakness / Resistance / Ability | the Pokémon has none | [x] pokemon-in-play.test: "a loaded top card decides every printed field", "an Evolution that prints no Weakness / no Resistance does not take the Basic's" (Duraludon VMAX, Malamar) |
| 14 | BREAK on top | keeps the previous Evolution's attacks, Ability, Weakness, Resistance, Retreat | [x] existing evolved-pokemon tests |
| 15 | concurrency | n/a — the reducer is synchronous; a session never spans an await | struck: no async in `applyCommand` |
| 16 | dependency failure | n/a — no I/O | struck |

## Test plan
Unit: `stack-guard.test.mjs`, `pokemon-in-play.test.mjs`. Integration: the whole suite runs with the
guard throwing (10k tests); the three twin audits run with it throwing over every corpus card.
Audit-only read sites get a case in `shared/engine/__tests__/stack-guard-reads.test.mjs`. Lint: the
rule is exercised by `npx eslint --quiet .` in CI.

## Migration / rollout
No data. Revert path: `STACK_GUARD=off` disables the guard at once; reverting the slice-3 commit
restores the inline filters (pure rename, no behaviour).

## Work plan — slices ≤1 session, each leaving the repo green
| Slice | Files (create / modify) | Signatures & data shapes | Test cases: input → expected | Rulings used (source) | Green when |
|---|---|---|---|---|---|
| 1 | create `stack-guard.mjs`, `pokemon-in-play.mjs`, `__tests__/stack-guard.test.mjs`, `__tests__/pokemon-in-play.test.mjs`; modify `rules/evolved-pokemon.mjs` (stack primitives move out, imports them), `reduce.mjs`, `cards.mjs`, `rules/ability-executors.mjs`, `rules/special-energy-parse.mjs`, importers of the moved names | as in Design; initial mode `off` in this slice | edge rows 1–14; Duraludon VMAX on Duraludon V hit by a Fire attack for 100 → 100 (was 200); Malamar on Inkay hit by a Fighting attack for 100 → 100 (was 70) | customhb-984 / customhb-790, customhb-655 / customhb-654 (`client/src/assets/custom-sets/customhb/set.json`) | `pnpm test:changed` |
| 2 | every file in the census (25 engine files); `stack-guard.mjs` (initial mode per Option 2); `scripts/lib/evolved-twin.mjs`; `__tests__/stack-guard-reads.test.mjs`; baselines only if a flag disappears | rule for a guarded read (Design) | each audit-only site: the command on an evolved board returns no error and the outcome reads the top card | each case names its corpus row | `pnpm test` with the guard throwing; three audits: no `evolved:error` |
| 3 | the 27 files with inline filters; `effects/trainer-steps.mjs`, `effects/executor.mjs`, `reduce/shared.mjs`, `rules/ability-executors.mjs`, `rules/ability-combat.mjs` (duplicates deleted); `eslint.config.mjs` | `find(!attachedTo)` on Active → `activeOf`; `filter(!attachedTo)` on Bench → `benchRootsOf`; on both → `rootsOf`; on a card list → `unattachedIn`; with `isPokemon` → `rootsIn`; a lone test → `isRoot` / `isAttached` | none new: zero behaviour change, the suite is the proof | n/a | `pnpm test`; `npx eslint --quiet .` |
| 4 | `.agent/DECISIONS.md` (D264), `.agent/MAP.md`, `.agent/STATE.md`, this file | n/a | n/a | n/a | `pnpm test`, `TEST_BASE=origin/main pnpm gates`, three audits, `audit:oracle`, review by a subagent |

## Deviations (Builder appends here during build)
- Slice 2 census: 37 guarded-read sites on HEAD, not the prototype's 104 (the prototype counted
  reads made through its own views). Census run in a scratch worktree with `STACK_GUARD=record`.
- `STACK_GUARD_DEPTH` (default 2): how many stack frames a record-mode key keeps. Census only.
- `isCoveredInPlay(state, card)` added to the accessor: `useAbility` naming a card under an
  Evolution is refused (`stale_view`). A BREAK keeps the Evolution under it uncovered.
- `addConditionInPlay(state, card, condition)` (special-conditions.mjs): immunity is read off the
  Pokémon, the condition is written on the root. `addCondition(card, condition, pokemon)` stays
  for cards that are not in a state (hand previews, tests).
- Found by the per-site tests and fixed in the slice: Sparkling Induction / Conductive Body was
  applied twice (parseRetreatCostModifier and abilityRetreatCost); an evolve-permission Ability on
  an Evolution did not lift the "already evolved this turn" gate (Luxio Fighting Roar); Holon Lake's
  δ filter did not read the "δ on its card" wording; `attachedEnergy` counted a Tool named "…Energy…".
- Slice 3: `isRoot` / `isAttached` are defined in cards.mjs (beside `isAttachedAsEnergy`) and
  re-exported by the accessor, so state.mjs and view.mjs use them without importing upward. 176
  inline tests replaced by codemod; the zone idioms (`zone.find(isRoot)`) were left as they are
  rather than rewritten to `activeOf(player)`, which returns null where `find` returns undefined.
- Slice 3: ability-combat's list filter `rootsOf(cards)` also drops legacy `.attached` cards, so it
  stays local, renamed `standingIn`. The ESLint rule exempts cards.mjs and test files only.
- Slice 4 (review): every Pokémon root is armed, not only the evolved ones, and liveness is asked
  at the read — a Pokémon that evolves mid-command was never guarded before (found at once: the
  Special Energy on-evolve trigger, now `cardItself`). Costs ~10% on the engine tests. The four
  evolve paths call `watchStacks` again, for a Pokémon that entered play during the same command.
- Slice 4 (review): `combinedToolRetreatCost` takes `isActive` (default true), so a Benched
  Magnemite / Beldum keeps its printed cost. Writes and deletes on an armed card are kept as made;
  a violation is recorded in every open session. The lint rule also covers `attachedTo` used as a
  yes/no (`if (c.attachedTo)`, `||`, `&&`, `? :`, arrow body) and `null == c.attachedTo`.
- A server a test spawns inherits `NODE_TEST_CONTEXT`, so it runs with the guard throwing: a
  guarded read there fails the command (`applyCommand` throws). Set `STACK_GUARD=off` to opt out.

---
Self-approval checklist (only when the user is unreachable):
- [x] Every constraint traceable into the Design section
- [x] Every edge-case row has an expected behavior (or a written strike reason)
- [x] Interfaces fully named and typed — no hand-waving
- [x] Slices each ≤1 session and independently green
- [x] Every slice row is pinned: files, signatures, test cases with expected values, card rulings
      cited (corpus row / TCGdex id) — no banned words; a builder would make zero choices
- [x] No section reads "TBD"
