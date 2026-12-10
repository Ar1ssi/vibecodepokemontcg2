// A player loaded one deck, then replaced it 2 s later; the first deck's cardStats batch landed
// after the replacement and, addressed only by syncInstance, filed the new deck's Double Colorless
// Energy as Supporters. Colress's Tenacity then found no Energy (public:1 log, 2026-12-10, game 3).
//
// Sources: client/src/assets/custom-sets/customhb/set.json customhb-378 (Double Colorless Energy,
// Special Energy), customhb-515 (Colress's Tenacity: "Search your deck for a Stadium card or an
// Energy card"), customhb-286 (Welder, Supporter: the replaced deck's card at the same position).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGameState } from '../state.mjs';
import { applyCommand } from '../reduce.mjs';
import { validateCommandShape } from '../commands.mjs';
import { matchesSearch } from '../rules/search-match.mjs';
import { buildCardStatsPayload } from '../../../client/src/setup/netcode/card-stats.js';

const DCE_TEXT = 'As long as this card is attached to a Pokémon, it provides {C}{C} Energy.';
const WELDER_TEXT = 'Attach a {R} Energy card from your hand to 1 of your Pokémon. If you do, draw 2 cards.';
const DCE_ROW = ['1', 'Double Colorless Energy', 'Energy', '/src/assets/custom-sets/customhb/378/high.webp', '378', 'customhb', 'customhb-378'];

function withReplacementDeck() {
  const state = createGameState({ players: { p1: { username: 'Ash' }, p2: { username: 'Gary' } }, rulesEnabled: true });
  const res = applyCommand(state, { type: 'loadDeck', playerId: 'p2', payload: { deckData: [DCE_ROW] } });
  assert.equal(res.error, null);
  return res.state;
}

// The client Card objects the replaced deck resolved: same syncInstance, another card.
const staleWelder = { syncInstance: 0, name: 'Welder', id: 'customhb-286', type: 'Trainer', trainerType: 'Supporter', subtypes: ['Supporter'], effect: WELDER_TEXT };
const freshDce = { syncInstance: 0, name: 'Double Colorless Energy', id: 'customhb-378', type: 'Energy', effect: DCE_TEXT };

const deckCard = (state) => state.players.p2.zones.deck.find((c) => c.syncInstance === 0);

test('a stale batch for a replaced deck leaves the new deck\'s cards alone', () => {
  let state = withReplacementDeck();
  for (const cards of [[staleWelder], [freshDce]]) {
    const res = applyCommand(state, { type: 'cardStats', playerId: 'p2', payload: buildCardStatsPayload(cards) });
    assert.equal(res.error, null);
    state = res.state;
  }
  const dce = deckCard(state);
  assert.equal(dce.trainerType ?? null, null);
  assert.deepEqual(dce.subtypes, []);
  assert.equal(dce.text, DCE_TEXT);
  assert.equal(matchesSearch(dce, 'Stadium or Energy'), true);
});

test('an entry naming the card it is for still applies', () => {
  const res = applyCommand(withReplacementDeck(), { type: 'cardStats', playerId: 'p2', payload: buildCardStatsPayload([freshDce]) });
  assert.equal(deckCard(res.state).text, DCE_TEXT);
});

test('an entry with no identity (an older client) still applies', () => {
  const payload = { stats: [{ syncInstance: 0, text: DCE_TEXT }] };
  const res = applyCommand(withReplacementDeck(), { type: 'cardStats', playerId: 'p2', payload });
  assert.equal(deckCard(res.state).text, DCE_TEXT);
});

test('the payload carries name and id, and a non-string identity is refused', () => {
  const { stats } = buildCardStatsPayload([freshDce]);
  assert.equal(stats[0].name, 'Double Colorless Energy');
  assert.equal(stats[0].id, 'customhb-378');
  const bad = validateCommandShape({ type: 'cardStats', playerId: 'p2', payload: { stats: [{ syncInstance: 0, name: 7 }] } });
  assert.equal(bad.valid, false);
});
