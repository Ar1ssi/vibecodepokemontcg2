// Design 098: which board a page runs. Phones and tablets (the touch HUD, design 097) get the HTML board, which
// needs no WebGL, so iOS has no GPU context to take away; every other page gets the three.js board.
// Pure, so it runs under `node --test`.

export const BOARD_MODE_KEY = 'ptcg-board-mode';
const MODES = new Set(['2d', '3d']);

/**
 * The forced board: `?board=2d|3d` beats the stored value; `?board=auto` (or nothing usable) means none.
 * @param {{ search?: string, stored?: string|null }} [input]
 * @returns {'2d' | '3d' | null}
 */
export function boardModeOverride({ search = '', stored = null } = {}) {
  let query = null;
  try {
    query = new URLSearchParams(search).get('board');
  } catch {
    query = null;
  }
  if (query === 'auto') return null;
  if (MODES.has(query)) return query;
  return MODES.has(stored) ? stored : null;
}

/**
 * The HTML board on a touch HUD, the three.js board elsewhere, unless an override says otherwise.
 * @param {{ touchHud?: boolean, override?: '2d'|'3d'|null }} [input]
 * @returns {'2d' | '3d'}
 */
export function resolveBoardMode({ touchHud = false, override = null } = {}) {
  if (MODES.has(override)) return override;
  return touchHud ? '2d' : '3d';
}

/**
 * What a `?board=` query does to the stored choice: `2d`/`3d` stick for later visits, `auto` forgets it.
 * @returns {{ set: '2d'|'3d' } | { remove: true } | null}
 */
export function storedModeChange(search = '') {
  let query = null;
  try {
    query = new URLSearchParams(search).get('board');
  } catch {
    return null;
  }
  if (MODES.has(query)) return { set: query };
  if (query === 'auto') return { remove: true };
  return null;
}

/**
 * The board this page runs: applies a `?board=` query to the stored choice, then resolves it.
 * @param {{ search?: string, storage?: { getItem: Function, setItem: Function, removeItem: Function }|null,
 *   touchHud?: boolean }} [input] `storage` = localStorage (unavailable storage still lets the query apply)
 * @returns {'2d' | '3d'}
 */
export function chooseBoardMode({ search = '', storage = null, touchHud = false } = {}) {
  const change = storedModeChange(search);
  try {
    if (change?.set) storage?.setItem(BOARD_MODE_KEY, change.set);
    else if (change?.remove) storage?.removeItem(BOARD_MODE_KEY);
  } catch {
    // storage unavailable: the query still applies to this page load
  }
  let stored = null;
  try {
    stored = storage?.getItem(BOARD_MODE_KEY) ?? null;
  } catch {
    stored = null;
  }
  return resolveBoardMode({ touchHud, override: boardModeOverride({ search, stored }) });
}
