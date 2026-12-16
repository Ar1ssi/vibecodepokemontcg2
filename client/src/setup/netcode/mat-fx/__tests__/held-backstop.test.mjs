import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHeldBackstop } from '../held-backstop.mjs';

/** A fake clock: `advance(ms)` runs every timer due by then, in order. */
function fakeClock() {
  let now = 0;
  let nextId = 1;
  const timers = new Map();
  return {
    schedule: (fn, ms) => {
      const id = nextId++;
      timers.set(id, { at: now + ms, fn });
      return id;
    },
    cancel: (id) => timers.delete(id),
    advance(ms) {
      const end = now + ms;
      for (;;) {
        const due = [...timers].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        timers.delete(due[0]);
        now = due[1].at;
        due[1].fn();
      }
      now = end;
    },
    pending: () => timers.size,
  };
}

const setup = () => {
  const clock = fakeClock();
  const state = { started: 0, fired: 0 };
  const backstop = createHeldBackstop({
    ms: 9000,
    progress: () => state.started,
    fire: () => (state.fired += 1),
    schedule: clock.schedule,
    cancel: clock.cancel,
  });
  return { clock, state, backstop };
};

// The opening on the second seat: the opponent's shuffle, hand and Prize deal play ahead of this
// seat's draw for longer than the backstop. The held hand used to flash in at 9 s and vanish again
// when its own draw started.
test('a queue still starting plans keeps the held cards hidden past the backstop', () => {
  const { clock, state, backstop } = setup();
  for (let ms = 0; ms < 14000; ms += 2000) {
    clock.advance(2000);
    state.started += 1;
  }
  assert.equal(state.fired, 0);
  backstop.cancel();
  clock.advance(60000);
  assert.equal(state.fired, 0);
  assert.equal(clock.pending(), 0);
});

test('a queue that starts nothing for the whole backstop shows the held cards, once', () => {
  const { clock, state } = setup();
  clock.advance(8999);
  assert.equal(state.fired, 0);
  clock.advance(1);
  assert.equal(state.fired, 1);
  clock.advance(60000);
  assert.equal(state.fired, 1);
});

test('a queue that drains and then stalls shows them one backstop after its last start', () => {
  const { clock, state } = setup();
  clock.advance(5000);
  state.started += 1;
  clock.advance(4000); // 9 s: progress seen, re-armed
  assert.equal(state.fired, 0);
  clock.advance(8999);
  assert.equal(state.fired, 0);
  clock.advance(1);
  assert.equal(state.fired, 1);
});

test('cancelling before it fires (the plan ran or was dropped) means it never fires', () => {
  const { clock, state, backstop } = setup();
  clock.advance(3000);
  backstop.cancel();
  backstop.cancel();
  clock.advance(60000);
  assert.equal(state.fired, 0);
});
