// Ultra Beast GX attacks that add Prize cards to the opponent's: Nihilego-GX Symbiont-GX (the top 2
// cards of their deck) and Xurkitree-GX Lighting-GX (a card found in their revealed hand). A side can
// then hold 7 or 8 Prize cards, so taking Prizes, winning and every "Prize cards taken" count must
// follow the Prize cards actually taken, not "6 minus the ones left".
// Card text is the corpus row of out/pkmn-gx-cards.json, read below: Nihilego-GX (Crimson Invasion 103)
// and Xurkitree-GX (Ultra Prism 142).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createGameState, createPlayerZones } from '../state.mjs';
import { createCard } from '../cards.mjs';
import { createRng } from '../rng.mjs';
import { applyCommand } from '../reduce.mjs';
import { settlePrizeEntitlements } from '../reduce/knockout.mjs';
import { viewFor } from '../view.mjs';

const GX_CORPUS = JSON.parse(readFileSync(new URL('../../../out/pkmn-gx-cards.json', import.meta.url), 'utf8'));

/** The effect paragraph printed under `attackName` on the corpus row `set number`. */
function printedEffect(cardName, set, number, attackName) {
  const row = GX_CORPUS.find((r) => r.name === cardName && r.set === set && String(r.number) === String(number));
  assert.ok(row, `${cardName} ${set} ${number} is in the GX corpus`);
  const match = new RegExp(`→ ${attackName}(?: : [^\\n]*)?\\n\\n([^\\n]+)`).exec(row.text);
  assert.ok(match, `${attackName} is printed on ${cardName}`);
  return match[1].trim();
}

const SYMBIONT = printedEffect('Nihilego-GX', 'Crimson Invasion', 103, 'Symbiont-GX');
const LIGHTING = printedEffect('Xurkitree-GX', 'Ultra Prism', 142, 'Lighting-GX');

let nextId = 1;
const mon = (name, extra = {}) =>
  createCard({ instanceId: nextId++, name, supertype: 'Pokémon', stage: 'Basic', hp: 300, types: ['Colorless'], ...extra });
const item = (name) => createCard({ instanceId: nextId++, name, supertype: 'Trainer', subtypes: ['Item'] });

/** p1 attacks p2. Each side: 6 Prizes, a deck of `deckSize`, an empty hand unless `setup` fills it. */
function board(text, { name = 'Attacker', damage = '', ability, deckSize = 15, setup = () => {} } = {}) {
  nextId = 1;
  const state = createGameState({ gameId: 'prize-add', seed: 9, rulesEnabled: true });
  for (const id of ['p1', 'p2']) {
    state.players[id] = { playerId: id, username: id, zones: createPlayerZones(), flags: {} };
    for (let i = 0; i < 6; i++) state.players[id].zones.prizes.push(mon(`${id} prize ${i}`));
    for (let i = 0; i < deckSize; i++) state.players[id].zones.deck.push(item(`${id} deck ${i}`));
  }
  state.turn = { player: 'p1', number: 5, phase: 'main' };
  const attacker = mon(name, {
    attacks: [{ name: 'Probe', cost: [], damage, text }],
    ...(ability ? { abilities: [ability] } : {}),
  });
  const defender = mon('Defender', { hp: 400 });
  state.players.p1.zones.active.push(attacker);
  state.players.p2.zones.active.push(defender);
  state.players.p2.zones.bench.push(mon('OppBench'));
  setup(state, { attacker, defender });
  return { state, attacker, defender };
}

const attack = (state, player = 'p1') =>
  applyCommand(state, { type: 'attack', playerId: player, payload: { attackIndex: 0 } }, createRng(9));
const choose = (res, selection) =>
  applyCommand(
    res.state,
    { type: 'resolveChoice', playerId: res.state.pendingChoice.player, payload: { choiceId: res.state.pendingChoice.choiceId, selection } },
    createRng(10)
  );
const zone = (state, pid, name) => state.players[pid].zones[name];
const ids = (cards) => cards.map((c) => c.instanceId);
const defenderDamage = (res) => zone(res.state, 'p2', 'active').find((c) => c.name === 'Defender').damage || 0;

// ── The printed texts ───────────────────────────────────────────────────────────────────────

test('corpus: Symbiont-GX and Lighting-GX print the Prize-adding sentences this suite drives', () => {
  assert.match(SYMBIONT, /^Add the top 2 cards of your opponent's deck to their Prize cards\./);
  assert.match(LIGHTING, /^Your opponent reveals their hand\. Add a card you find there to their Prize cards face down\./);
});

// ── Symbiont-GX ─────────────────────────────────────────────────────────────────────────────

test('Symbiont-GX (printed text): the top 2 cards of the opponent deck become 2 more Prize cards, face down', () => {
  const { state } = board(SYMBIONT);
  const [top, second, third] = zone(state, 'p2', 'deck');
  const res = attack(state);
  assert.equal(res.error, null);
  const prizes = zone(res.state, 'p2', 'prizes');
  assert.equal(prizes.length, 8, '6 + 2');
  assert.deepEqual(ids(prizes.slice(6)), [top.instanceId, second.instanceId], 'the top two, in order, after the six');
  assert.ok(prizes.slice(6).every((c) => !c.revealed), 'face down');
  assert.ok(!zone(res.state, 'p2', 'deck').some((c) => [top, second].some((t) => t.instanceId === c.instanceId)));
  assert.ok(zone(res.state, 'p2', 'deck').some((c) => c.instanceId === third.instanceId) || zone(res.state, 'p2', 'hand').some((c) => c.instanceId === third.instanceId), 'the third card is untouched (it may be drawn on their turn)');
  assert.equal(zone(res.state, 'p1', 'prizes').length, 6, "the attacker's own Prize cards do not change");
  const seen = viewFor(res.state, 'p2').players?.p2?.zones?.prizes ?? [];
  assert.ok(seen.length === 0 || seen.slice(6).every((c) => !c.name), 'the added cards stay hidden from their owner');
});

test('Symbiont-GX: a 1-card deck adds that card; an empty deck adds none', () => {
  const one = attack(board(SYMBIONT, { deckSize: 1 }).state);
  assert.equal(one.error, null);
  assert.equal(zone(one.state, 'p2', 'prizes').length, 7);
  const none = attack(board(SYMBIONT, { deckSize: 0 }).state);
  assert.equal(none.error, null, 'the attack still resolves');
  assert.equal(zone(none.state, 'p2', 'prizes').length, 6);
});

// ── Lighting-GX ─────────────────────────────────────────────────────────────────────────────

test('Lighting-GX (printed text): the attacker picks one revealed hand card, which becomes a face-down Prize card', () => {
  const { state } = board(LIGHTING, { setup: (s) => s.players.p2.zones.hand.push(item('A'), item('B'), item('C')) });
  const hand = ids(zone(state, 'p2', 'hand'));
  const offered = attack(state);
  assert.equal(offered.error, null);
  const pending = offered.state.pendingChoice;
  assert.equal(pending.player, 'p1', 'the attacker chooses');
  assert.deepEqual(pending.options.map((o) => o.instanceId).sort(), [...hand].sort());
  assert.equal(pending.max, 1);
  const res = choose(offered, [hand[1]]);
  assert.equal(res.error, null);
  const prizes = zone(res.state, 'p2', 'prizes');
  assert.equal(prizes.length, 7);
  assert.equal(prizes.at(-1).instanceId, hand[1]);
  assert.ok(!prizes.at(-1).revealed, 'face down');
  assert.ok(!zone(res.state, 'p2', 'hand').some((c) => c.instanceId === hand[1]));
  assert.deepEqual(
    [hand[0], hand[2]].filter((id) => zone(res.state, 'p2', 'hand').some((c) => c.instanceId === id)),
    [hand[0], hand[2]],
    'the other two stay in hand'
  );
});

test('Lighting-GX: an empty opposing hand adds no Prize card', () => {
  const res = attack(board(LIGHTING).state);
  assert.equal(res.error, null);
  assert.equal(zone(res.state, 'p2', 'prizes').length, 6);
});

// ── Taking Prize cards from a side holding more than six ───────────────────────────────────

/** p2's 8 Prizes after a Symbiont-GX; p2 Knocks Out p1's Pokémon-GX (2 Prizes). */
function afterSymbiontThenKnockOut() {
  const { state } = board(SYMBIONT, {
    name: 'Nihilego-GX',
    setup: (s, { attacker }) => {
      Object.assign(attacker, { subtypes: ['GX'], hp: 200 });
      s.players.p1.zones.bench.push(mon('Backup'));
    },
  });
  const symbiont = attack(state);
  assert.equal(zone(symbiont.state, 'p2', 'prizes').length, 8);
  const next = symbiont.state;
  assert.equal(next.turn.player, 'p2');
  const p2Active = zone(next, 'p2', 'active').find((c) => c.name === 'Defender');
  p2Active.attacks = [{ name: 'Finish', cost: [], damage: '250', text: '' }];
  return next;
}

test('after Symbiont-GX the Knockout of a Pokémon-GX offers all 8 Prize cards and takes 2 of them', () => {
  const res = attack(afterSymbiontThenKnockOut(), 'p2');
  assert.equal(res.error, null);
  const pending = res.state.pendingChoice;
  assert.equal(pending.player, 'p2');
  assert.equal(pending.options.length, 8);
  assert.equal(pending.max, 2);
  const taken = choose(res, pending.options.slice(0, 2).map((o) => o.instanceId));
  assert.equal(taken.error, null);
  assert.equal(zone(taken.state, 'p2', 'prizes').length, 6);
  assert.equal(taken.state.players.p2.prizesTaken, 2);
  assert.notEqual(taken.state.turn.phase, 'ended', 'two of eight is not a win');
});

test('a side holding 8 Prize cards wins only by taking the last one, not the sixth', () => {
  const { state } = board('', {
    setup: (s) => {
      for (let i = 0; i < 2; i++) s.players.p2.zones.prizes.push(mon(`p2 added ${i}`));
    },
  });
  const draft = structuredClone(state);
  draft.turn = { player: 'p2', number: 6, phase: 'main' };
  draft.players.p2.flags.prizesOwed = 6;
  settlePrizeEntitlements(draft, { events: [] });
  assert.equal(draft.pendingChoice.max, 6, 'six are owed and eight are offered');
  assert.equal(draft.pendingChoice.options.length, 8);
  const sixth = choose({ state: draft }, draft.pendingChoice.options.slice(0, 6).map((o) => o.instanceId));
  assert.equal(sixth.error, null);
  assert.equal(zone(sixth.state, 'p2', 'prizes').length, 2);
  assert.notEqual(sixth.state.turn.phase, 'ended', 'six taken of eight: the game goes on');

  const last = structuredClone(sixth.state);
  last.players.p2.flags.prizesOwed = 2;
  settlePrizeEntitlements(last, { events: [] });
  assert.equal(zone(last, 'p2', 'prizes').length, 0);
  assert.equal(last.turn.phase, 'ended');
  assert.equal(last.winner, 'p2');
});

// ── "Prize cards taken" counts after Prize cards were added ─────────────────────────────────
// Per-count wordings used to read "6 minus the Prize cards left", which is 0 for a side holding 7.

test('"for each Prize card you have taken" counts the Prize cards taken by a side holding 8', () => {
  const { state } = board('This attack does 40 damage for each Prize card you have taken.', {
    damage: '40×',
    setup: (s) => {
      s.players.p1.zones.prizes.push(mon('added 1'), mon('added 2'));
      s.players.p1.zones.prizes.shift();
      s.players.p1.prizesTaken = 1;
    },
  });
  assert.equal(zone(state, 'p1', 'prizes').length, 7);
  assert.equal(defenderDamage(attack(state)), 40);
});

test('"for each Prize card your opponent has taken" (ability) counts the Prize cards taken by a side holding 7', () => {
  const { state } = board('', {
    damage: '30',
    ability: {
      name: 'Supreme Overlord',
      type: 'Ability',
      text: "Attacks used by this Pokémon do 10 more damage to your opponent's Active Pokémon for each Prize card your opponent has taken (before applying Weakness and Resistance).",
    },
    setup: (s) => {
      s.players.p2.zones.prizes.push(mon('added 1'), mon('added 2'));
      s.players.p2.zones.prizes.shift();
      s.players.p2.prizesTaken = 1;
    },
  });
  assert.equal(zone(state, 'p2', 'prizes').length, 7);
  assert.equal(defenderDamage(attack(state)), 40);
});

test('"If your opponent has not taken any Prize cards" is false once they took one, however many are left', () => {
  const text = 'If your opponent has not taken any Prize cards, this attack does 50 more damage';
  const withTaken = (taken) =>
    board(text, {
      damage: '100+',
      setup: (s) => {
        s.players.p2.zones.prizes.push(mon('added 1'), mon('added 2'));
        if (taken) {
          s.players.p2.zones.prizes.shift();
          s.players.p2.prizesTaken = 1;
        }
      },
    }).state;
  assert.equal(defenderDamage(attack(withTaken(false))), 150, 'nothing taken: the bonus applies');
  assert.equal(defenderDamage(attack(withTaken(true))), 100, 'one taken (7 left): no bonus');
});
