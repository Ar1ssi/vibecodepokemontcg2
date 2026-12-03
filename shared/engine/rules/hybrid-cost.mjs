// Hybrid attack cost symbols (custom sets: "Fire|Water", one symbol paid by one Energy of either
// type). Pure helpers with no engine imports, so attack-engine, ability-executors and the attack
// rules that count Energy beyond the cost can all use them without an import cycle.

/**
 * How many of the cost's hybrid symbols that `type` can pay must be paid with an Energy that
 * provides `type`: the fewest over every way the attached Energy pays the cost's coloured symbols.
 * "Extra {X} Energy (in addition to this attack's cost)" counts subtract these besides the plain
 * {X} symbols: a Fire|Water symbol leaves the Water free when a Fire Energy can pay it.
 * When no way pays them all (the attack is not usable anyway), every such hybrid counts as paid by `type`.
 *
 * @param {string} type the counted type, in the caller's spelling
 * @param {(string[]|'*')[]} units each attached Energy unit: the types it provides, or '*' for any type
 * @param {string[][]} symbols the cost's coloured symbols: one type, or two for a hybrid
 * @param {(a: string, b: string) => boolean} [same] type equality in the caller's spelling
 * @returns {number}
 */
export function hybridsPaidByType(type, units = [], symbols = [], same = (a, b) => a === b) {
  const provides = (unit, t) => unit === '*' || unit.some((u) => same(u, t));
  const counted = (symbol) => symbol.length > 1 && symbol.some((t) => same(t, type));
  const worst = symbols.filter(counted).length;
  if (worst === 0) return 0;
  // ≤ 5 symbols (the schema's MAX_COST): every assignment is cheap to try.
  const used = new Array(units.length).fill(false);
  let best = Infinity;
  const place = (i, spent) => {
    if (spent >= best) return;
    if (i === symbols.length) {
      best = spent;
      return;
    }
    const symbol = symbols[i];
    for (let k = 0; k < units.length; k++) {
      if (used[k] || !symbol.some((t) => provides(units[k], t))) continue;
      used[k] = true;
      place(i + 1, spent + (counted(symbol) && units[k] !== '*' && provides(units[k], type) ? 1 : 0));
      used[k] = false;
    }
  };
  place(0, 0);
  return best === Infinity ? worst : best;
}
