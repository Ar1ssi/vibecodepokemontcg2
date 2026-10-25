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

# ── Black Market Prism Star: 1 fewer Prize for a Darkness attacker's KO ──
p = 'shared/engine/reduce/knockout.mjs'
s, nl = load(p)
if 'Black Market' not in s:
    s = rep(s, nl,
"""  // Attacker-side extra-Prize clauses cannot exceed the base count (ruling 336: a
  // "can't take any Prize cards for it" victim stays at 0 even for +1 clauses).
  const basePrizes = prizeCount;""",
"""  // Attacker-side extra-Prize clauses cannot exceed the base count (ruling 336: a
  // "can't take any Prize cards for it" victim stays at 0 even for +1 clauses).
  const basePrizes = prizeCount;

  // Black Market Prism Star (TEU 134, design 075 slice 12): "Whenever any player's
  // Darkness Pok\u00e9mon Knock Out an opponent's Active Pok\u00e9mon, that player takes 1
  // fewer Prize card."
  if (wasActive && koByOpponentAttack && basePrizes > 0 && attackerActive) {
    const bm = draft.stadium?.card || draft.stadium;
    if (/black market/.test(String(bm?.name || '').toLowerCase())) {
      const atkView = inPlayView(draft, attackerActive);
      const types = (atkView?.types || []).map((t) => String(t).toLowerCase());
      if (types.includes('darkness')) prizeCount = Math.max(0, prizeCount - 1);
    }
  }""")
    save(p, s, nl)
else:
    print('black market already present')

# ── Gravity Gemstone + tool retreat deltas ──
p = 'shared/engine/reduce/retreat.mjs'
s, nl = load(p)
if 'toolRetreatDeltaFor' not in s:
    s = rep(s, nl,
"""  // 5. Mystery Energy: "Retreat Cost is {C}{C} less".
  cost -= getSpecialEnergyRetreatReduction(inPlayView(state, card), activeZone);

  return Math.max(0, cost);""",
"""  // 5. Mystery Energy: "Retreat Cost is {C}{C} less".
  cost -= getSpecialEnergyRetreatReduction(inPlayView(state, card), activeZone);

  // 6. Tool retreat modifiers (design 075 slice 12): the holder's own tools, plus a
  // Gravity Gemstone on either Active ("the Retreat Cost of both Active Pok\u00e9mon is {C}
  // more") while its holder is in the Active Spot (compendium 2082).
  for (const t of attachedTools(card, isActive ? (state.players[playerId]?.zones?.active || []) : activeZone)) {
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
    if "toolRetreatDeltaFor" not in s.split(nl)[0:40].join('') and "from '../rules/tool-conditions.mjs'" not in s:
        s = rep(s, nl, "import { getStadiumRetreatCost, isStadiumToolNegation } from '../rules/stadium-effects.mjs';",
                "import { getStadiumRetreatCost, isStadiumToolNegation } from '../rules/stadium-effects.mjs';\nimport { toolRetreatDeltaFor } from '../rules/tool-conditions.mjs';\nimport { attachedTools } from '../rules/ability-executors.mjs';")
    save(p, s, nl)
else:
    print('retreat already wired')
