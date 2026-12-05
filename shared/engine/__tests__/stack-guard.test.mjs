// The stack guard (stack-guard.mjs, design 093): while a command is applied in a test run, a
// printed field read straight off the Basic under an evolved Pokémon throws. These cases pin the
// mechanism: what is armed, when a read is free, and that a card comes back exactly as it was.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGameState, createPlayerZones } from '../state.mjs';
import { createCard } from '../cards.mjs';
import { cardItself, evolvedView, guardStacks, topPokemonCard, watchStacks } from '../pokemon-in-play.mjs';
import {
  GUARD_OFF,
  GUARD_RECORD,
  GUARD_THROW,
  StackReadError,
  recordedStackReads,
  setStackGuardMode,
  stackGuardMode,
  unguarded,
} from '../stack-guard.mjs';

const pokemon = (extra) => createCard({ supertype: 'Pokémon', stage: 'Basic', hp: 60, ...extra });

/** A game whose p1 Active is Charmeleon (id 2) on Charmander (id 1), with Squirtle (id 3) Benched. */
function evolvedGame() {
  const state = createGameState({ gameId: 'stack-guard', seed: 1, rulesEnabled: true });
  for (const playerId of ['p1', 'p2']) {
    state.players[playerId] = { playerId, username: playerId, zones: createPlayerZones(), flags: {} };
  }
  state.players.p1.zones.active.push(
    pokemon({ instanceId: 1, name: 'Charmander', hp: 70, damage: 20 }),
    pokemon({ instanceId: 2, name: 'Charmeleon', stage: 'Stage 1', hp: 100, attachedTo: 1 })
  );
  state.players.p1.zones.bench.push(pokemon({ instanceId: 3, name: 'Squirtle' }));
  return state;
}

const activeRoot = (state) => state.players.p1.zones.active[0];
const isArmed = (card, field = 'name') => typeof Object.getOwnPropertyDescriptor(card, field)?.get === 'function';

/** Runs `run` with the guard in `mode`, then puts the mode back. */
function inMode(mode, run) {
  const previous = setStackGuardMode(mode);
  try {
    return run();
  } finally {
    setStackGuardMode(previous);
  }
}

const throwing = (run) => inMode(GUARD_THROW, run);

test('inside a test run the guard throws unless STACK_GUARD says otherwise', () => {
  assert.equal(stackGuardMode(), process.env.STACK_GUARD || GUARD_THROW);
});

test('a printed field read off the Basic under an evolved Pokémon throws', () => {
  const state = evolvedGame();
  const root = activeRoot(state);

  for (const field of ['name', 'hp', 'stage', 'attacks', 'retreatCost', 'weakness']) {
    assert.throws(
      () => throwing(() => guardStacks(state, () => root[field])),
      (error) => error instanceof StackReadError && error.field === field,
      field
    );
  }
});

test('state on the root, the view, the card itself and a sanctioned read are free', () => {
  const state = evolvedGame();
  const root = activeRoot(state);
  const zone = state.players.p1.zones.active;

  const seen = throwing(() =>
    guardStacks(state, () => ({
      damage: root.damage,
      instanceId: root.instanceId,
      attachedTo: root.attachedTo,
      shown: evolvedView(zone, root).name,
      top: topPokemonCard(zone, root).name,
      under: cardItself(root).name,
      sanctioned: unguarded(() => root.hp),
    }))
  );

  assert.deepEqual(seen, {
    damage: 20,
    instanceId: 1,
    attachedTo: null,
    shown: 'Charmeleon',
    top: 'Charmeleon',
    under: 'Charmander',
    sanctioned: 70,
  });
});

test('an unevolved Pokémon reads freely', () => {
  const state = evolvedGame();
  const benched = state.players.p1.zones.bench[0];

  const seen = throwing(() => guardStacks(state, () => ({ name: benched.name, hp: benched.hp })));

  assert.deepEqual(seen, { name: 'Squirtle', hp: 60 });
});

test('a Pokémon that evolves during the work is guarded from then on', () => {
  const state = evolvedGame();
  const zone = state.players.p1.zones.bench;
  const benched = zone[0];

  assert.throws(
    () =>
      throwing(() =>
        guardStacks(state, () => {
          const before = benched.name;
          zone.push(pokemon({ instanceId: 4, name: 'Wartortle', stage: 'Stage 1', attachedTo: benched.instanceId }));
          return [before, benched.name];
        })
      ),
    (error) => error instanceof StackReadError && error.field === 'name'
  );
  assert.equal(benched.name, 'Squirtle');
});

test('a Pokémon that enters play and evolves during the work is guarded once watched', () => {
  const state = evolvedGame();
  const zone = state.players.p1.zones.bench;
  const arrived = pokemon({ instanceId: 5, name: 'Bulbasaur' });

  assert.throws(
    () =>
      throwing(() =>
        guardStacks(state, () => {
          zone.push(arrived, pokemon({ instanceId: 6, name: 'Ivysaur', stage: 'Stage 1', attachedTo: 5 }));
          const unwatched = arrived.name;
          watchStacks(state);
          return [unwatched, arrived.name];
        })
      ),
    (error) => error instanceof StackReadError && error.field === 'name'
  );
  assert.equal(isArmed(arrived), false);
});

test('sessions nest', () => {
  const outer = evolvedGame();
  const inner = evolvedGame();
  const outerRoot = activeRoot(outer);
  const innerRoot = activeRoot(inner);

  const seen = throwing(() =>
    guardStacks(outer, () => {
      const during = guardStacks(inner, () => ({ outer: isArmed(outerRoot), inner: isArmed(innerRoot) }));
      // The same state guarded again arms nothing new, so closing it lifts nothing.
      guardStacks(outer, () => null);
      return { during, after: { outer: isArmed(outerRoot), inner: isArmed(innerRoot) } };
    })
  );

  assert.deepEqual(seen, { during: { outer: true, inner: true }, after: { outer: true, inner: false } });
  assert.equal(isArmed(outerRoot), false);
});

test('a state made during the work is guarded by watchStacks', () => {
  const state = evolvedGame();
  const draft = evolvedGame();

  assert.throws(
    () =>
      throwing(() =>
        guardStacks(state, () => {
          watchStacks(draft);
          return activeRoot(draft).name;
        })
      ),
    StackReadError
  );
  assert.equal(isArmed(activeRoot(draft)), false);
  // Outside a session there is nothing to arm into.
  throwing(() => watchStacks(draft));
  assert.equal(isArmed(activeRoot(draft)), false);
});

test('restores the cards when the work throws', () => {
  const state = evolvedGame();
  const root = activeRoot(state);

  assert.throws(
    () =>
      throwing(() =>
        guardStacks(state, () => {
          throw new Error('boom');
        })
      ),
    /boom/
  );
  assert.equal(isArmed(root), false);
  assert.equal(root.name, 'Charmander');
});

test('a swallowed read is thrown at the end', () => {
  const state = evolvedGame();
  const root = activeRoot(state);

  assert.throws(
    () =>
      throwing(() =>
        guardStacks(state, () => {
          try {
            return root.name;
          } catch {
            return 'swallowed';
          }
        })
      ),
    (error) => error instanceof StackReadError && error.field === 'name'
  );
  assert.equal(isArmed(root), false);
});

test('a root that is no longer evolved reads freely', () => {
  const devolved = evolvedGame();
  const left = evolvedGame();

  const seen = throwing(() => ({
    devolved: guardStacks(devolved, () => {
      const zone = devolved.players.p1.zones.active;
      zone.splice(1, 1);
      return zone[0].name;
    }),
    leftPlay: guardStacks(left, () => {
      const [root] = left.players.p1.zones.active.splice(0, 2);
      left.players.p1.zones.discard.push(root);
      return root.hp;
    }),
  }));

  assert.deepEqual(seen, { devolved: 'Charmander', leftPlay: 70 });
});

test('a write to an armed field is kept', () => {
  const state = evolvedGame();
  const root = activeRoot(state);
  delete root.weakness;

  const during = throwing(() =>
    guardStacks(state, () => {
      root.hp = 80;
      root.weakness = { type: 'Water', value: 2 };
      return { keys: Object.keys(root) };
    })
  );

  assert.ok(during.keys.includes('weakness'), 'a field written while armed is listed at once');
  assert.equal(root.hp, 80);
  assert.deepEqual(root.weakness, { type: 'Water', value: 2 });
  assert.ok(Object.keys(root).includes('weakness'), 'a field written while armed is the card’s own afterwards');
});

test('a field deleted while armed stays as the work left it', () => {
  const state = evolvedGame();
  const root = activeRoot(state);

  throwing(() =>
    guardStacks(state, () => {
      delete root.rarity;
      delete root.stage;
      root.stage = 'Restored';
    })
  );

  assert.equal('rarity' in root, false);
  assert.equal(root.stage, 'Restored');
});

test('a read swallowed inside a nested session is thrown by the outer one', () => {
  const outer = evolvedGame();
  const inner = evolvedGame();

  assert.throws(
    () =>
      throwing(() =>
        guardStacks(outer, () => {
          try {
            guardStacks(inner, () => activeRoot(inner).hp);
          } catch {
            // The caller of the inner command swallows its error.
          }
          return 'done';
        })
      ),
    (error) => error instanceof StackReadError && error.field === 'hp'
  );
});

test('restore leaves the card as it was', () => {
  const state = evolvedGame();
  const root = activeRoot(state);
  delete root.rarity;
  const keysBefore = Object.keys(root);
  const jsonBefore = JSON.stringify(root);

  const during = throwing(() =>
    guardStacks(state, () => ({ keys: Object.keys(root) }))
  );

  assert.deepEqual(during.keys, keysBefore, 'an armed card lists the same keys in the same order');
  assert.deepEqual(Object.keys(root), keysBefore);
  assert.equal(JSON.stringify(root), jsonBefore);
  assert.equal('rarity' in root, false, 'a field the card never carried is gone again');
  for (const field of keysBefore) {
    assert.equal(isArmed(root, field), false, field);
  }
});

test('off: nothing is armed', () => {
  const state = evolvedGame();
  const root = activeRoot(state);

  const seen = inMode(GUARD_OFF, () => guardStacks(state, () => ({ armed: isArmed(root), name: root.name })));

  assert.deepEqual(seen, { armed: false, name: 'Charmander' });
});

test('record: a guarded read is counted with its site instead of thrown', () => {
  const state = evolvedGame();
  const root = activeRoot(state);

  const name = inMode(GUARD_RECORD, () => guardStacks(state, () => root.name));

  assert.equal(name, 'Charmander');
  const [site, count] = recordedStackReads().find(([key]) => key.includes('stack-guard.test.mjs')) || [];
  assert.match(String(site), /stack-guard\.test\.mjs:\d+:\d+.* read name$/);
  assert.equal(count, 1);
});
