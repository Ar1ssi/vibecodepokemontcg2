// Cards a queued plan will fly in (a draw, a reveal, the Prize deal) are hidden from the moment the
// plan is queued. If the plan never runs they must still show, so a backstop shows them. It fires
// only after `ms` in which the FX queue started no plan: a long chain that is still draining (the
// opponent's opening hand and Prize deal ahead of yours) is waited out, so held cards never flash
// in early and vanish again when their flight starts. `schedule` and `cancel` are injected so tests
// run on a fake clock.

/**
 * @param {{ ms: number, progress: () => number, fire: () => void,
 *   schedule: (fn: () => void, ms: number) => unknown, cancel: (id: unknown) => void }} options
 *   `progress` counts the plans the queue has started; `fire` shows the held cards.
 * @returns {{ cancel: () => void }} cancel when the plan runs or is dropped; never fires after it
 */
export function createHeldBackstop({ ms, progress, fire, schedule, cancel }) {
  let seen = progress();
  let timer = null;
  const arm = () => {
    timer = schedule(() => {
      timer = null;
      const now = progress();
      if (now !== seen) {
        seen = now;
        arm();
        return;
      }
      fire();
    }, ms);
  };
  arm();
  return {
    cancel() {
      if (timer === null) return;
      cancel(timer);
      timer = null;
    },
  };
}
