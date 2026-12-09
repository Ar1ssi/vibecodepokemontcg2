// The role frame (design 094): while a role-swap Stadium (Distortion World) applies to a side, its
// Bench row holds its Active Pokémon and its Active Spot holds its one Benched Pokémon. The stored
// state stays physical; for the length of one command each swapped side's `active` and `bench`
// arrays are exchanged, so engine code written for one Active Spot reads roles unchanged. Zone
// names crossing the boundary (command payload in, events out) are translated back to physical.
// Leaf module: it reads plain state and imports nothing.

/** The pending choice that asks which of a swapped side's Active Pokémon a command means (reduce/zone-focus.mjs). */
export const ZONE_FOCUS_EFFECT = 'zoneFocus';

const SWAP = { active: 'bench', bench: 'active' };
const ZONE_FIELDS = ['from', 'to', 'zone', 'zoneId'];

/** The ids of the sides `state.zoneRoles` marks as swapped. */
export function swappedSides(state) {
  return Object.keys(state?.zoneRoles || {}).filter((id) => state.zoneRoles[id] && state.players?.[id]);
}

/** Whether any side of `state` is swapped. */
export function hasSwappedSide(state) {
  return swappedSides(state).length > 0;
}

function exchangeArrays(player) {
  const zones = player.zones;
  player.zones = { ...zones, active: zones.bench, bench: zones.active };
}

/**
 * A shallow copy of `state` with each swapped side's `active` and `bench` arrays exchanged. Only
 * the swapped sides' player and zones objects are new; no stored array or card is mutated.
 * @param {object} state physical state
 * @returns {object} the framed state; `zoneFrame` names the exchanged sides
 */
export function frameState(state) {
  const sides = swappedSides(state);
  if (sides.length === 0) return state;
  const framed = { ...state, players: { ...state.players }, zoneFrame: {} };
  for (const id of sides) {
    framed.players[id] = { ...state.players[id] };
    exchangeArrays(framed.players[id]);
    framed.zoneFrame[id] = true;
  }
  return framed;
}

/**
 * Exchanges one side's arrays in a draft and records it in `draft.zoneFrame`. `at` (the length of
 * the command's event list) records where the flip happened, for `translateEventZones`.
 * @param {object} draft command draft
 * @param {string} playerId
 * @param {{ at?: number }} [options]
 */
export function flipSide(draft, playerId, { at } = {}) {
  const player = draft?.players?.[playerId];
  if (!player?.zones) return;
  exchangeArrays(player);
  if (!draft.zoneFrame) draft.zoneFrame = {};
  if (draft.zoneFrame[playerId]) delete draft.zoneFrame[playerId];
  else draft.zoneFrame[playerId] = true;
  if (Number.isInteger(at)) {
    if (!draft.zoneFrameFlips) draft.zoneFrameFlips = [];
    draft.zoneFrameFlips.push({ playerId, at });
  }
}

/**
 * Puts a draft back in physical form: exchanges the arrays of every side still in `zoneFrame`,
 * deletes the frame bookkeeping, and deletes `activeFocus` when no choice is pending.
 * @param {object} draft
 */
export function unframeDraft(draft) {
  if (!draft) return;
  for (const id of Object.keys(draft.zoneFrame || {})) {
    if (draft.zoneFrame[id] && draft.players?.[id]?.zones) exchangeArrays(draft.players[id]);
  }
  delete draft.zoneFrame;
  delete draft.zoneFrameFlips;
  if (draft.pendingChoice) return;
  for (const player of Object.values(draft.players || {})) {
    if (player && 'activeFocus' in player) delete player.activeFocus;
  }
}

// The side whose zones hold `instanceId`, else null.
function holderOf(state, instanceId) {
  if (instanceId == null) return null;
  for (const [id, player] of Object.entries(state?.players || {})) {
    for (const zone of Object.values(player?.zones || {})) {
      if (Array.isArray(zone) && zone.some((card) => card?.instanceId === instanceId)) return id;
    }
  }
  return null;
}

function swapZoneFields(record) {
  let out = record;
  for (const field of ZONE_FIELDS) {
    const name = record[field];
    if (typeof name !== 'string' || !SWAP[name]) continue;
    if (out === record) out = { ...record };
    out[field] = SWAP[name];
  }
  return out;
}

/**
 * The command as a framed engine reads it: the payload's zone names (`from`, `to`, `zone`,
 * `zoneId`) map `active` ↔ `bench` when the side they name is swapped. The side is the command's
 * player unless the payload's `instanceId` sits in the other side's zones. An involution for a
 * given state, so the same call maps a framed command back.
 * @param {object} command
 * @param {object} state physical state the command is applied to
 * @returns {object} `command` itself when nothing changes
 */
export function translateCommandZones(command, state) {
  const payload = command?.payload;
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return command;
  const side = holderOf(state, payload.instanceId) || command.playerId;
  if (!state?.zoneRoles?.[side]) return command;
  const translated = swapZoneFields(payload);
  return translated === payload ? command : { ...command, payload: translated };
}

/**
 * The frame each event was emitted under: `initialFrame` (the sides framed when the command
 * started), changed by each recorded flip at its event index. Each event's side is the holder of
 * its `instanceId` in `state`, else its `playerId`.
 * @param {Record<string, boolean>} initialFrame
 * @param {{ playerId: string, at: number }[]} flips
 * @param {object} state the command's resulting state (any frame)
 * @returns {(event: object, index: number) => boolean} whether that event's side was framed
 */
export function eventFrameReader(initialFrame, flips, state) {
  return (event, index) => {
    const side = holderOf(state, event?.instanceId) || event?.playerId;
    if (!side) return false;
    let framed = Boolean(initialFrame?.[side]);
    for (const flip of flips || []) {
      if (flip.playerId === side && flip.at <= index) framed = !framed;
    }
    return framed;
  };
}

/**
 * Maps the zone names of events emitted under the frame back to physical zones.
 * @param {object[]} events
 * @param {(event: object, index: number) => boolean} sidesAtEmit whether an event's side was framed
 *   when it was pushed (`eventFrameReader`)
 * @returns {object[]} a new list; untouched events are the same objects
 */
export function translateEventZones(events, sidesAtEmit) {
  return (events || []).map((event, index) =>
    event && typeof event === 'object' && sidesAtEmit(event, index) ? swapZoneFields(event) : event
  );
}

/**
 * Runs a reader outside a command (view helpers) against roles: `fn(frameState(state))`.
 * @template T
 * @param {object} state physical state
 * @param {(framed: object) => T} fn must not mutate its argument
 * @returns {T}
 */
export function withZoneFrame(state, fn) {
  return fn(frameState(state));
}

/**
 * A view reader `(state, ...args)` that reads roles: it runs under `withZoneFrame`. With no swapped
 * side the frame is the state itself, so the reader's answer is unchanged.
 * @template {(state: object, ...args: any[]) => any} F
 * @param {F} reader
 * @returns {F}
 */
export function framedReader(reader) {
  return (state, ...args) => withZoneFrame(state, (framed) => reader(framed, ...args));
}
