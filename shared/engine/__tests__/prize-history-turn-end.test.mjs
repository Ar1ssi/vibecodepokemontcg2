// The Prize log (rules/prize-history.mjs) feeds "for each Prize card your opponent took during
// their last turn". An attack's Knock Out, its Prize and the turn handover all settle inside one
// command (design 075 slice 7), so the Prize must be logged against the turn that took it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGameState } from '../state.mjs';
import { createCard } from '../cards.mjs';
import { createRng } from '../rng.mjs';
import { applyCommand } from '../reduce.mjs';
import { prizesTakenOnTurn } from '../rules/prize-history.mjs';

const mon = (props) => createCard({ supertype: 'Pokémon', stage: 'Basic', ...props });
const rng = createRng(3);

function game({ benched }) {
  const state = createGameState({
    players: { p1: { username: 'Ash' }, p2: { username: 'Gary' } },
    rulesEnabled: true,
  });
  state.turn = { player: 'p1', number: 4, phase: 'main' };
  let fid = 500;
  for (const pid of ['p1', 'p2']) {
    for (let i = 0; i < 6; i++) {
      state.players[pid].zones.prizes.push(mon({ instanceId: fid++, name: 'Prize' }));
      state.players[pid].zones.deck.push(mon({ instanceId: fid++, name: 'Deck Card' }));
    }
  }
  state.players.p1.zones.active.push(
    mon({ instanceId: 1, name: 'Hitter', hp: 100, attacks: [{ name: 'Hit', cost: [], damage: '200', text: '' }] })
  );
  state.players.p2.zones.active.push(mon({ instanceId: 2, name: 'Victim', hp: 60 }));
  for (let i = 0; i < benched; i++) state.players.p2.zones.bench.push(mon({ instanceId: 3 + i, name: `Bench ${i}`, hp: 60 }));
  return state;
}

function attackAndSettle(state) {
  let res = applyCommand(state, { type: 'attack', payload: { attackIndex: 0 }, playerId: 'p1' }, rng);
  for (let guard = 0; res.state.pendingChoice && guard < 6; guard++) {
    const choice = res.state.pendingChoice;
    res = applyCommand(
      res.state,
      {
        type: 'resolveChoice',
        playerId: choice.player,
        payload: { choiceId: choice.choiceId, selection: [choice.options[0].instanceId] },
      },
      rng
    );
  }
  return res;
}

test('a Prize taken for an attack Knock Out is logged on the attacking turn, once', () => {
  const res = attackAndSettle(game({ benched: 1 }));
  assert.equal(res.state.turn.number, 5, 'the turn passed in the same exchange');
  assert.equal(res.state.players.p1.zones.prizes.length, 5);
  assert.equal(prizesTakenOnTurn(res.state.players.p1, 4), 1);
  assert.equal(prizesTakenOnTurn(res.state.players.p1, 5), 0);
});

test('the log is right when the opponent also chooses a new Active Pokémon', () => {
  const res = attackAndSettle(game({ benched: 2 }));
  assert.equal(res.state.turn.number, 5);
  assert.equal(prizesTakenOnTurn(res.state.players.p1, 4), 1);
  assert.equal(prizesTakenOnTurn(res.state.players.p1, 5), 0);
});
