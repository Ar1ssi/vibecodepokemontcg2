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

p = 'shared/engine/reduce/attack-damage.mjs'
s, nl = load(p)
# 1) remove the stray comment from the parameter list
s = rep(s, nl,
"""  // Sky Pillar (design 075 slice 12): no attack effect — damage included — lands on
  // Benched Pokémon. The stadium sits on the draft.
    victim,""",
"""    victim,""")
# 2) find the function body start: the first statement after the closing `} = {})` of params
import re
m = re.search(r"export function damageBenchedPokemon\(.*?\} = \{\}\) \{", s, re.S)
assert m, 'fn not found'
body_at = m.end()
guard = nl.join([
  "",
  "  // Sky Pillar (design 075 slice 12): no attack effect — damage included — lands on",
  "  // Benched Pokémon. Battle Cage lets attack damage through (counters only are blocked).",
  "  const benchStadium = draft.stadium?.card || draft.stadium || null;",
  "  if (stadiumPreventsBenchEffectsFor(benchStadium)) return;",
])
s = s[:body_at] + guard + s[body_at:]
if "stadiumPreventsBenchEffectsFor" not in s.split("from '../rules/stadium-effects.mjs'")[0]:
    # add to the existing stadium-effects import
    anchor = "import { prizesTakenBy } from '../formats.mjs';"
    if s.count(anchor) >= 1:
        s = rep(s, nl, anchor, "import { stadiumPreventsBenchEffectsFor } from '../rules/stadium-effects.mjs';" + nl + anchor)
    else:
        print('NO IMPORT ANCHOR — manual fix needed')
save(p, s, nl)
