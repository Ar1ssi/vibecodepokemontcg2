import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateCommandShape, DISPOSITION_TABLE, PROTOCOL_VERSION } from '../commands.mjs';

test('commands: validateCommandShape rejects non-objects and unknown command types (Edge Case 2)', () => {
  assert.equal(validateCommandShape(null).valid, false);
  assert.equal(validateCommandShape(undefined).valid, false);
  assert.equal(validateCommandShape('string').valid, false);
  assert.equal(validateCommandShape({}).valid, false);
  assert.equal(validateCommandShape({ type: '' }).valid, false);
  assert.equal(validateCommandShape({ type: 'unknownCommand' }).valid, false);
});

test('commands: moveCard schema validation', () => {
  const valid = {
    type: 'moveCard',
    payload: { instanceId: 1, from: 'hand', to: 'bench', targetIndex: 0 },
  };
  assert.equal(validateCommandShape(valid).valid, true);

  // Missing instanceId
  assert.equal(
    validateCommandShape({
      type: 'moveCard',
      payload: { from: 'hand', to: 'bench' },
    }).valid,
    false
  );
  // Invalid zone
  assert.equal(
    validateCommandShape({
      type: 'moveCard',
      payload: { instanceId: 1, from: 'invalidZone', to: 'bench' },
    }).valid,
    false
  );
  // Invalid targetIndex
  assert.equal(
    validateCommandShape({
      type: 'moveCard',
      payload: { instanceId: 1, from: 'hand', to: 'bench', targetIndex: -1 },
    }).valid,
    false
  );
});

test('commands: draw schema validation', () => {
  assert.equal(validateCommandShape({ type: 'draw', payload: {} }).valid, true);
  assert.equal(
    validateCommandShape({ type: 'draw', payload: { count: 3 } }).valid,
    true
  );
  assert.equal(
    validateCommandShape({ type: 'draw', payload: { count: 0 } }).valid,
    false
  );
  assert.equal(
    validateCommandShape({ type: 'draw', payload: { count: -1 } }).valid,
    false
  );
  assert.equal(
    validateCommandShape({ type: 'draw', payload: { count: 1.5 } }).valid,
    false
  );
});

test('commands: attachCard schema validation', () => {
  assert.equal(
    validateCommandShape({
      type: 'attachCard',
      payload: { instanceId: 10, targetInstanceId: 20 },
    }).valid,
    true
  );
  // Same instanceId
  assert.equal(
    validateCommandShape({
      type: 'attachCard',
      payload: { instanceId: 10, targetInstanceId: 10 },
    }).valid,
    false
  );
  // Non-integer
  assert.equal(
    validateCommandShape({
      type: 'attachCard',
      payload: { instanceId: '10', targetInstanceId: 20 },
    }).valid,
    false
  );
});

test('commands: manual counter and status schema validation', () => {
  assert.equal(
    validateCommandShape({
      type: 'addDamageCounter',
      payload: { instanceId: 1, amount: 20 },
    }).valid,
    true
  );
  assert.equal(
    validateCommandShape({
      type: 'updateDamageCounter',
      payload: { instanceId: 1, amount: 0 },
    }).valid,
    true
  );
  assert.equal(
    validateCommandShape({
      type: 'removeDamageCounter',
      payload: { instanceId: 1, amount: 10 },
    }).valid,
    true
  );
  assert.equal(
    validateCommandShape({
      type: 'addSpecialCondition',
      payload: { instanceId: 1, condition: 'Poisoned' },
    }).valid,
    true
  );
  assert.equal(
    validateCommandShape({
      type: 'addSpecialCondition',
      payload: { instanceId: 1, condition: 'Invalid' },
    }).valid,
    false
  );
  assert.equal(
    validateCommandShape({
      type: 'updateSpecialCondition',
      payload: { instanceId: 1, condition: null },
    }).valid,
    true
  );
  assert.equal(
    validateCommandShape({
      type: 'removeSpecialCondition',
      payload: { instanceId: 1 },
    }).valid,
    true
  );
  assert.equal(
    validateCommandShape({
      type: 'removeAbilityCounter',
      payload: { instanceId: 1 },
    }).valid,
    true
  );
  assert.equal(
    validateCommandShape({
      type: 'changeType',
      payload: { instanceId: 1, type: 'Water' },
    }).valid,
    true
  );
  assert.equal(
    validateCommandShape({
      type: 'rotateCard',
      payload: { instanceId: 1, rotation: 90 },
    }).valid,
    true
  );
});

test('commands: DISPOSITION_TABLE accounts for all 59 legacy dispatch entries', () => {
  const legacyActionKeys = [
    'exchangeData',
    'loadDeckData',
    'changeCardBack',
    'changePlaymat',
    'reset',
    'restartGame',
    'setup',
    'setupPrizes',
    'drawOpeningHand',
    'readyUp',
    'takeTurn',
    'draw',
    'moveCardBundle',
    'shuffleIntoDeck',
    'moveToDeckTop',
    'switchWithDeckTop',
    'viewDeck',
    'shuffleAll',
    'shuffleBottom',
    'discardAll',
    'lostZoneAll',
    'handAll',
    'leaveAll',
    'discardAndDraw',
    'shuffleAndDraw',
    'shuffleBottomAndDraw',
    'shufflePrizesToDeckBottom',
    'takePrizes',
    'takePrizesByIndex',
    'shuffleZone',
    'useAbility',
    'removeAbilityCounter',
    'addDamageCounter',
    'updateDamageCounter',
    'removeDamageCounter',
    'addSpecialCondition',
    'updateSpecialCondition',
    'removeSpecialCondition',
    'discardBoard',
    'handBoard',
    'shuffleBoard',
    'lostZoneBoard',
    'lookAtCards',
    'stopLookingAtCards',
    'revealCards',
    'hideCards',
    'revealShortcut',
    'hideShortcut',
    'lookShortcut',
    'stopLookingShortcut',
    'playRandomCardFaceDown',
    'rotateCard',
    'changeType',
    'attack',
    'pass',
    'retreat',
    'stadium-effect',
    'VSTARGXFunction',
    'undo',
  ];

  assert.equal(
    legacyActionKeys.length,
    59,
    'Should have exactly 59 legacy actions'
  );
  assert.equal(
    Object.keys(DISPOSITION_TABLE).length,
    59,
    'Disposition table must have 59 entries'
  );

  for (const key of legacyActionKeys) {
    assert.ok(
      DISPOSITION_TABLE[key],
      `Missing disposition entry for legacy action: ${key}`
    );
    assert.ok(
      DISPOSITION_TABLE[key].disposition,
      `Missing disposition category for: ${key}`
    );
  }

  // Check categories
  const categories = new Set(
    Object.values(DISPOSITION_TABLE).map((d) => d.disposition)
  );
  assert.ok(categories.has('server_command'));
  assert.ok(categories.has('manual_override'));
  assert.ok(categories.has('server_lifecycle'));
  assert.ok(categories.has('replaced_by_protocol'));
  assert.ok(categories.has('replaced_by_redaction'));
  assert.ok(categories.has('announcement_only'));
  // 'undo' disposition category retired in design 002 slice 3.4e / I16: undo is now a real,
  // implemented server_command (deterministic commandLog replay minus tail), not deferred.
  assert.equal(DISPOSITION_TABLE.undo.disposition, 'server_command');
  assert.equal(DISPOSITION_TABLE.undo.commandType, 'undo');
});

test('commands: Slice 5 schemas validation (attack, retreat, pass, takePrizes, takePrizesByIndex, setup, promote)', () => {
  // attack
  assert.equal(
    validateCommandShape({ type: 'attack', payload: {} }).valid,
    true
  );
  assert.equal(
    validateCommandShape({ type: 'attack', payload: { attackIndex: 1 } }).valid,
    true
  );
  assert.equal(
    validateCommandShape({ type: 'attack', payload: { attackIndex: -1 } })
      .valid,
    false
  );
  assert.equal(
    validateCommandShape({
      type: 'attack',
      payload: { targetInstanceId: 'abc' },
    }).valid,
    false
  );

  // retreat
  assert.equal(
    validateCommandShape({ type: 'retreat', payload: {} }).valid,
    true
  );
  assert.equal(
    validateCommandShape({
      type: 'retreat',
      payload: { benchInstanceId: 4, discardEnergyIds: [1, 2] },
    }).valid,
    true
  );
  assert.equal(
    validateCommandShape({
      type: 'retreat',
      payload: { benchInstanceId: 'bad' },
    }).valid,
    false
  );
  assert.equal(
    validateCommandShape({
      type: 'retreat',
      payload: { discardEnergyIds: 'bad' },
    }).valid,
    false
  );

  // pass
  assert.equal(validateCommandShape({ type: 'pass', payload: {} }).valid, true);

  // takePrizes
  assert.equal(
    validateCommandShape({ type: 'takePrizes', payload: { count: 2 } }).valid,
    true
  );
  assert.equal(
    validateCommandShape({ type: 'takePrizes', payload: { count: 0 } }).valid,
    false
  );

  // takePrizesByIndex
  assert.equal(
    validateCommandShape({
      type: 'takePrizesByIndex',
      payload: { indices: [0, 2] },
    }).valid,
    true
  );
  assert.equal(
    validateCommandShape({
      type: 'takePrizesByIndex',
      payload: { indices: [] },
    }).valid,
    false
  );
  assert.equal(
    validateCommandShape({
      type: 'takePrizesByIndex',
      payload: { indices: [-1] },
    }).valid,
    false
  );

  // setup
  assert.equal(
    validateCommandShape({ type: 'setup', payload: {} }).valid,
    true
  );
  assert.equal(
    validateCommandShape({ type: 'setup', payload: { firstPlayerId: 'p1' } })
      .valid,
    true
  );
  assert.equal(
    validateCommandShape({ type: 'setup', payload: { firstPlayerId: 123 } })
      .valid,
    false
  );

  // promote
  assert.equal(
    validateCommandShape({ type: 'promote', payload: { instanceId: 42 } })
      .valid,
    true
  );
  assert.equal(
    validateCommandShape({ type: 'promote', payload: {} }).valid,
    false
  );
});

test('commands: an optional seat p1/p2 is accepted on any command (design 074 D7, protocol 2.2.0)', () => {
  // Seats arrived with 2.2.0; 2.3.0 (design 073) added the deck box param, 2.4.0 cardStats identity (D269).
  assert.ok(['2.2.0', '2.3.0', '2.4.0'].includes(PROTOCOL_VERSION));
  assert.equal(validateCommandShape({ type: 'draw', payload: {} }).valid, true);
  assert.equal(validateCommandShape({ type: 'draw', payload: {}, seat: 'p1' }).valid, true);
  assert.equal(validateCommandShape({ type: 'pass', payload: {}, seat: 'p2' }).valid, true);
  for (const seat of ['p3', null, 2, '']) {
    const res = validateCommandShape({ type: 'draw', payload: {}, seat });
    assert.equal(res.valid, false);
    assert.match(res.reason, /seat/);
  }
});
