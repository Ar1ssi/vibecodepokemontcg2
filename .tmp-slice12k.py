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

# ── 1) Risky Ruins on effect-driven benches (executor searchDeck bench dest) ──
p = 'shared/engine/effects/executor.mjs'
s, nl = load(p)
s = rep(s, nl,
"""              } else if (dest === 'bench') {
                // Fossil Quarry / Cara Liss bench Fossil Items: they arrive as Basic Pokémon.
                if (isFossilItem(c)) becomeFossilPokemon(c);
                c.enteredPlayTurn = draft.turn?.number ?? null;
                player.zones.bench.push(c);
              }""",
"""              } else if (dest === 'bench') {
                // Fossil Quarry / Cara Liss bench Fossil Items: they arrive as Basic Pokémon.
                if (isFossilItem(c)) becomeFossilPokemon(c);
                c.enteredPlayTurn = draft.turn?.number ?? null;
                player.zones.bench.push(c);
                applyBenchPlayStadium(draft, { card: c, playerId, events });
              }""")
if "applyBenchPlayStadium" not in s.split("from '../reduce/attach.mjs'")[0] and "from '../reduce/attach.mjs'" not in s:
    anchor = "import { benchLimitFor } from '../rules/bench-limit.mjs';"
    s = rep(s, nl, anchor, anchor + nl + "import { applyBenchPlayStadium } from '../reduce/attach.mjs';")
save(p, s, nl)

# ── 2) Black Market Prism Star: 1 fewer Prize for a Darkness attacker's KO ──
p = 'shared/engine/reduce/knockout.mjs'
s, nl = load(p)
s = rep(s, nl,
"""  // Attacker-side extra-Prize clauses cannot exceed the base count (ruling 336: a
  // "can't take any Prize cards for it" victim stays at 0 even for +1 clauses).
  const basePrizes = prizeCount;""",
"""  // Attacker-side extra-Prize clauses cannot exceed the base count (ruling 336: a
  // "can't take any Prize cards for it" victim stays at 0 even for +1 clauses).
  const basePrizes = prizeCount;

  // Black Market Prism Star (TEU 134, design 075 slice 12): "Whenever any player's
  // Darkness Pokémon Knock Out an opponent's Active Pokémon, that player takes 1
  // fewer Prize card."
  if (wasActive && koByOpponentAttack && basePrizes > 0) {
    const bm = draft.stadium?.card || draft.stadium;
    const bmText = String(bm?.text || bm?.effect || '').toLowerCase();
    if (/black market/.test(String(bm?.name || '').toLowerCase()) && attackerActive) {
      const atkView = inPlayView(draft, attackerActive);
      const types = (atkView?.types || []).map((t) => String(t).toLowerCase());
      if (types.includes('darkness')) prizeCount = Math.max(0, prizeCount - 1);
    }
  }""")
save(p, s, nl)

# ── 3) Gravity Gemstone: tool retreat deltas in the retreat path ──
p = 'shared/engine/reduce/retreat.mjs'
s, nl = load(p)
s = rep(s, nl,
"""  // 5. Mystery Energy: "Retreat Cost is {C}{C} less".
  cost -= getSpecialEnergyRetreatReduction(inPlayView(state, card), activeZone);

  return Math.max(0, cost);""",
"""  // 5. Mystery Energy: "Retreat Cost is {C}{C} less".
  cost -= getSpecialEnergyRetreatReduction(inPlayView(state, card), activeZone);

  // 6. Tool retreat modifiers (design 075 slice 12): the holder's own tools, plus a
  // Gravity Gemstone on either Active ("the Retreat Cost of both Active Pokémon is {C}
  // more") while its holder is in the Active Spot (compendium 2082).
  const zoneNow = isActive ? (state.players[playerId]?.zones?.active || []) : activeZone;
  for (const t of attachedTools(card, zoneNow)) {
    cost += toolRetreatDeltaFor(t, { isActive, zone: zoneId });
  }
  for (const sidePid of Object.keys(state.players || {})) {
    if (sidePid === playerId) continue;
    const oppActive = (state.players[sidePid]?.zones?.active || []).find((c) => !c.attachedTo);
    if (!oppActive) continue;
    for (const t of attachedTools(oppActive, state.players[sidePid].zones.active)) {
      const tText = String(t?.text || t?.effect || '').toLowerCase();
      if (/both active pok/.test(tText)) cost += toolRetreatDeltaFor(t, { isActive: true });
    }
  }

  return Math.max(0, cost);""")
if "toolRetreatDeltaFor" not in s.split("from '../rules/tool-conditions.mjs'")[0]:
    s = rep(s, nl, "import { getStadiumRetreatCost, isStadiumToolNegation } from '../rules/stadium-effects.mjs';",
            "import { getStadiumRetreatCost, isStadiumToolNegation } from '../rules/stadium-effects.mjs';\nimport { toolRetreatDeltaFor } from '../rules/tool-conditions.mjs';\nimport { attachedTools } from '../rules/ability-executors.mjs';")
save(p, s, nl)
