// How many Prize cards a player took on each recent turn ("for each Prize card your opponent took
// during their last turn", customhb-1221 Hydreigon Dragon Counter). The log lives on the player's
// flags, which are rebuilt only when that player's own turn starts, so during the opponent's turn
// it still holds what the player took in their last one. Turn numbers rise by one per player turn.

const KEPT_TURNS = 2;

/** Adds `count` Prize cards taken on `turnNumber` to the player's log (keeps the last two turns). */
export function recordPrizesTaken(player, turnNumber, count) {
  if (!player || !(count > 0) || !Number.isFinite(turnNumber)) return;
  if (!player.flags) player.flags = {};
  const log = Array.isArray(player.flags.prizesTakenLog) ? player.flags.prizesTakenLog : [];
  const entry = log.find((e) => e.turn === turnNumber);
  if (entry) entry.count += count;
  else log.push({ turn: turnNumber, count });
  player.flags.prizesTakenLog = log.slice(-KEPT_TURNS);
}

/** Prize cards the player took on `turnNumber` (0 when none were logged). */
export function prizesTakenOnTurn(player, turnNumber) {
  const log = player?.flags?.prizesTakenLog;
  if (!Array.isArray(log)) return 0;
  return log.find((e) => e.turn === turnNumber)?.count || 0;
}

// How far each command's event list has been logged, so the call before the turn advances and the
// call at the command's tail never count one Prize twice.
const loggedUpTo = new WeakMap();

/**
 * Logs the `prizesTaken` events of one command that are not logged yet, against the current turn.
 * The turn-end sequence takes Prizes and hands the turn over inside one command (design 075), so
 * `advanceTurn` calls this before the turn number rises and the command's tail calls it again.
 */
export function recordPrizesTakenFromEvents(draft, events) {
  if (!Array.isArray(events)) return;
  const turnNumber = draft.turn?.number;
  for (let index = loggedUpTo.get(events) || 0; index < events.length; index++) {
    const event = events[index];
    if (event?.type !== 'prizesTaken') continue;
    recordPrizesTaken(draft.players?.[event.playerId], turnNumber, event.count);
  }
  loggedUpTo.set(events, events.length);
}
