// Regression: these readers once held a literal backspace (\x08) where `\b` was meant, so they never
// matched. Wording sources: Mew Lost Link (set.json record customhb-1177, from cardback) as quoted in
// attack-copy.mjs; the "You can't use <attack> during your next turn" self-lock that
// attack-effects.mjs and attack-pending-effects.mjs read for Aegislash King's Shield (customhb-688).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseAttackBorrowAbility } from '../attack-copy.mjs';
import { parseNextTurnLock } from '../attack-effects.mjs';
import { parsePendingAttackEffects } from '../attack-pending-effects.mjs';

const BORROW_TAIL = ' (You still need the necessary Energy to use each attack.)';

test("Lost Link: 'any of your Pokémon in the Lost Zone' borrows from your own Lost Zone only", () => {
  const out = parseAttackBorrowAbility(
    `This Pokémon can use the attacks of any of your Pokémon in the Lost Zone as its own.${BORROW_TAIL}`
  );
  assert.deepEqual(out?.scopes, ['ownLostZone']);
});

test("Lost Link: 'your opponent's Pokémon in the Lost Zone' borrows from theirs only", () => {
  const out = parseAttackBorrowAbility(
    `This Pokémon can use the attacks of any of your opponent's Pokémon in the Lost Zone as its own.${BORROW_TAIL}`
  );
  assert.deepEqual(out?.scopes, ['oppLostZone']);
});

const KINGS_SHIELD_YOU =
  "Prevent all damage done to this Pokémon by attacks during your opponent's next turn. You can't use King's Shield during your next turn.";

test("'You can't use King's Shield during your next turn' sets the next-turn lock", () => {
  const out = parseNextTurnLock({ name: "King's Shield", text: KINGS_SHIELD_YOU });
  assert.equal(out.selfCannotUseAttack, "king's shield");
});

test("'You can't use King's Shield during your next turn' queues a pending self lock", () => {
  const lock = parsePendingAttackEffects(KINGS_SHIELD_YOU, "King's Shield").find((e) => e.kind === 'cant-use-attack');
  assert.equal(lock?.attackName, "king's shield");
  assert.equal(lock?.window, 'self-next-turn');
});
