import io

def load(p):
    s = io.open(p, encoding='utf-8', newline='').read()
    return s, '\r\n' if '\r\n' in s else '\n'

def save(p, s, nl):
    io.open(p, 'w', encoding='utf-8', newline='').write(s)
    print('saved', p)

def rep(s, nl, old, new, n=1):
    o = old.replace('\n', nl)
    assert s.count(o) >= n, (old[:90], s.count(o))
    return s.replace(o, new.replace('\n', nl), n)

# ── reduce/ability.mjs bench gates ──
p = 'shared/engine/reduce/ability.mjs'
s, nl = load(p)
s = rep(s, nl, "  if (rootsIn(player?.zones?.bench || []).length >= 5) return 'Your Bench is full.';",
            "  if (rootsIn(player?.zones?.bench || []).length >= benchLimitFor(state, playerId))\n    return 'Your Bench is full.';")
s = rep(s, nl, "    if (!card || !isBasicPokemon(card) || rootsIn(player.zones.bench).length >= 5) continue;",
            "    if (\n      !card ||\n      !isBasicPokemon(card) ||\n      rootsIn(player.zones.bench).length >= benchLimitFor(state, playerId)\n    )\n      continue;")
if "from '../rules/bench-limit.mjs'" not in s:
    anchor = "import { findCard, discardCardToPlayerZone } from '../state.mjs';"
    if s.count(anchor) >= 1:
        s = rep(s, nl, anchor, anchor + nl + "import { benchLimitFor } from '../rules/bench-limit.mjs';")
    else:
        # fall back to any state import line
        anchor = s.split(nl)[6]
        print('ability.mjs anchor?', anchor[:80])
        raise SystemExit(1)
save(p, s, nl)

# ── reduce/knockout.mjs: offerPrizeToBench / offerPrizeAttach ──
p = 'shared/engine/reduce/knockout.mjs'
s, nl = load(p)
s = rep(s, nl, "  if (rootsIn(player.zones.bench).length >= 5) return;",
        "  if (rootsIn(player.zones.bench).length >= benchLimitFor(draft, playerId)) return;", 2)
s = rep(s, nl, "  if (!card || rootsIn(player.zones.bench).length >= 5) return;",
        "  if (!card || rootsIn(player.zones.bench).length >= benchLimitFor(draft, playerId)) return;")
if "from '../rules/bench-limit.mjs'" not in s:
    anchor = "import { prizesTakenBy } from '../formats.mjs';"
    s = rep(s, nl, anchor, anchor + nl + "import { benchLimitFor } from '../rules/bench-limit.mjs';")
save(p, s, nl)

# ── effects/executor.mjs bench checks ──
p = 'shared/engine/effects/executor.mjs'
s, nl = load(p)
s = rep(s, nl,
"""              const currentBench = player.zones.bench || [];
              const benchCount = currentBench.filter((b) => !b.attachedTo).length;
              if (benchCount >= 5) {""",
"""              const currentBench = player.zones.bench || [];
              const benchCount = currentBench.filter((b) => !b.attachedTo).length;
              if (benchCount >= benchLimitFor(draft, playerId)) {""")
s = rep(s, nl,
"""        if (bench.filter((c) => !c.attachedTo).length >= 5) {""",
"""        if (bench.filter((c) => !c.attachedTo).length >= benchLimitFor(draft, playerId)) {""")
if "from '../rules/bench-limit.mjs'" not in s:
    anchor = "import { applyStadiumSwitchTriggers } from './stadium-trigger-apply.mjs';"
    s = rep(s, nl, anchor, anchor + nl + "import { benchLimitFor } from '../rules/bench-limit.mjs';")
save(p, s, nl)
