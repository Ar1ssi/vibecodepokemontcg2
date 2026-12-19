// Design 097 D2: the queue behind the phone HUD's toasts (notices that would otherwise sit unseen in the shut drawer).

/**
 * One toast at a time, oldest first. `max` bounds the backlog: past it the oldest line not yet on screen is dropped
 * (the current one keeps its time). Blanks and a repeat of the newest queued line are refused.
 */
export function createToastQueue({ durationMs = 3500, max = 3 } = {}) {
  const lines = [];
  return {
    durationMs,
    push(text) {
      const line = typeof text === 'string' ? text.trim() : '';
      if (!line || line === lines[lines.length - 1]) return false;
      lines.push(line);
      while (lines.length > Math.max(1, max)) lines.splice(1, 1);
      return true;
    },
    current: () => lines[0] ?? null,
    advance() {
      lines.shift();
      return lines[0] ?? null;
    },
    size: () => lines.length,
  };
}
