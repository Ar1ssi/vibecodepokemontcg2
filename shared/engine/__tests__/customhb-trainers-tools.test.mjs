// Homebrew set customhb: Trainer, Tool, Stadium and Special Energy texts the engine ran partly,
// wrongly or not at all. Each test names the card by its HB number and reads the card's text
// from client/src/assets/custom-sets/customhb/set.json, so the text under test is the card's own.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createGameState, createPlayerZones } from '../state.mjs';
import { createCard } from '../cards.mjs';
import { createRng } from '../rng.mjs';
import { applyCommand } from '../reduce.mjs';
import { cardEffectiveHp } from '../reduce/shared.mjs';
import { attackViewFor } from '../reduce/attack.mjs';
import { computeEffectiveRetreatCost } from '../reduce/retreat.mjs';

const SET = JSON.parse(
  fs.readFileSync(new URL('../../../client/src/assets/custom-sets/customhb/set.json', import.meta.url), 'utf8')
);
function hbCard(localId) {
  const card = SET.cards.find((c) => c.localId === localId);
  assert.ok(card, `HB ${localId} exists`);
  return card;
}

let nextId = 1;
const mon = (name, extra = {}) =>
  createCard({
    instanceId: nextId++,
    name,
    supertype: 'Pokémon',
    stage: 'Basic',
    hp: 200,
    types: ['Colorless'],
    attacks: [{ name: 'Hit', cost: [], damage: '60', text: '' }],
    ...extra,
  });
const energy = (type, host = null) =>
  createCard({
    instanceId: nextId++,
    name: `Basic ${type} Energy`,
    supertype: 'Energy',
    subtypes: ['Basic'],
    energyType: type,
    attachedTo: host?.instanceId ?? null,
  });
const trainer = (name, subtype, extra = {}) =>
  createCard({ instanceId: nextId++, name, supertype: 'Trainer', subtypes: [subtype], type: subtype, ...extra });
/** HB `localId` as a Trainer card (Tool attached to `host` when given). */
const hbTrainer = (localId, host = null, extra = {}) => {
  const c = hbCard(localId);
  return trainer(c.name, c.trainerType === 'Tool' ? 'Pokémon Tool' : c.trainerType, {
    text: c.effect,
    attachedTo: host?.instanceId ?? null,
    attacks: (c.attacks || []).map((a) => ({ name: a.name, cost: a.cost, damage: String(a.damage ?? ''), text: a.effect })),
    ...extra,
  });
};
/** HB `localId` as a Special Energy card attached to `host`. */
const hbEnergy = (localId, host) => {
  const c = hbCard(localId);
  return createCard({
    instanceId: nextId++,
    name: c.name,
    supertype: 'Energy',
    type: 'Energy',
    subtypes: ['Special'],
    text: c.effect,
    attachedTo: host?.instanceId ?? null,
  });
};

function game({ p1 = [], p2 = [], p1Bench = [], p2Bench = [], stadium = null } = {}) {
  const state = createGameState({ gameId: 'customhb-tt', seed: 3, rulesEnabled: true });
  for (const id of ['p1', 'p2']) {
    state.players[id] = { playerId: id, username: id, zones: createPlayerZones(), flags: {} };
    for (let i = 0; i < 6; i++) state.players[id].zones.prizes.push(mon(`${id} prize ${i}`));
    for (let i = 0; i < 10; i++) state.players[id].zones.deck.push(trainer(`${id} deck ${i}`, 'Item'));
  }
  state.players.p1.zones.active.push(...p1);
  state.players.p2.zones.active.push(...p2);
  state.players.p1.zones.bench.push(...p1Bench);
  state.players.p2.zones.bench.push(...p2Bench);
  if (stadium) state.stadium = hbTrainer(stadium, null, { playerId: 'p1' });
  state.turn = { player: 'p1', number: 5, phase: 'main' };
  return state;
}
const attack = (state, attackIndex = 0) =>
  applyCommand(state, { type: 'attack', playerId: 'p1', payload: { attackIndex } }, createRng(3));
const activeDamage = (result, pid = 'p2') => result.state.players[pid].zones.active.find((c) => !c.attachedTo).damage || 0;
const exMon = (name) => mon(name, { subtypes: ['Basic', 'ex'], suffix: 'ex' });

test('HB 327 Great Potion: "Heal 50 damage from your Active Pokémon ex." heals only an ex', () => {
  for (const [active, want] of [[exMon('Big ex'), 30], [mon('Small'), 80]]) {
    active.damage = 80;
    const potion = hbTrainer('327');
    const state = game({ p1: [active], p2: [mon('Def')] });
    state.players.p1.zones.hand.push(potion);
    const result = applyCommand(state, { type: 'playTrainer', playerId: 'p1', payload: { instanceId: potion.instanceId } }, createRng(3));
    const after = result.error ? state : result.state;
    assert.equal(after.players.p1.zones.active[0].damage, want, active.name);
  }
});

test('HB 531/673/675/674: a Tool naming its holder grants its attack only to that Pokémon', () => {
  // G Booster (675) named "Genesect-EX" until the set regeneration da2d5701; it now names "Genesect".
  for (const [localId, right, wrong] of [
    ['531', 'Mega Zygarde ex', 'Zygarde'],
    ['673', 'Zygarde', 'Mega Zygarde ex'],
    ['675', 'Genesect', 'Genesect ex'],
    ['674', 'Genesect', 'Genesect ex'],
  ]) {
    const holder = mon(right);
    const other = mon(wrong);
    const s1 = game({ p1: [holder, hbTrainer(localId, holder)], p2: [mon('Def')] });
    const s2 = game({ p1: [other, hbTrainer(localId, other)], p2: [mon('Def')] });
    assert.equal(attackViewFor(s1, holder).attacks.length, 2, `${localId} on ${right}`);
    assert.equal(attackViewFor(s2, other).attacks.length, 1, `${localId} on ${wrong}`);
  }
});

test('HB 677 Crystal Edge: "If this card is attached to White Kyurem, … do N more damage" only for White Kyurem', () => {
  const bonus = Number(hbCard('677').effect.match(/(\d+) more damage/)[1]);
  const white = mon('White Kyurem');
  const other = mon('Reshiram');
  assert.equal(activeDamage(attack(game({ p1: [white, hbTrainer('677', white)], p2: [mon('Def')] }))), 60 + bonus);
  assert.equal(activeDamage(attack(game({ p1: [other, hbTrainer('677', other)], p2: [mon('Def')] }))), 60);
});

test('HB 676 Crystal Wall: "If this card is attached to Black Kyurem, its maximum HP is 200."', () => {
  const black = mon('Black Kyurem', { hp: 130 });
  const white = mon('White Kyurem', { hp: 130 });
  assert.equal(cardEffectiveHp(game({ p1: [black, hbTrainer('676', black)], p2: [mon('Def')] }), black, 'p1'), 200);
  assert.equal(cardEffectiveHp(game({ p1: [white, hbTrainer('676', white)], p2: [mon('Def')] }), white, 'p1'), 130);
});

test('HB 491 Mega Signal: a Basic Energy of 1 of the Mega ex\'s types provides both of its types', () => {
  for (const withSignal of [true, false]) {
    const mega = mon('Mega Charizard X ex', {
      types: ['Fire', 'Dragon'],
      attacks: [{ name: 'Blast', cost: ['Fire', 'Dragon'], damage: '60', text: '' }],
    });
    const cards = [mega, energy('Fire', mega), energy('Fire', mega)];
    if (withSignal) cards.push(hbTrainer('491', mega));
    const result = attack(game({ p1: cards, p2: [mon('Def')] }));
    assert.equal(!result.error, withSignal, `Mega Signal attached: ${withSignal}`);
  }
});

test('HB 491 Mega Signal: 3 Basic Darkness Energy pay Mega Absol Z ex\'s {P}{P}{C} (customhb 757 in the exported log)', () => {
  const absolZ = mon('Mega Absol Z ex', {
    types: ['Psychic', 'Darkness'],
    stage: 'Stage 1',
    attacks: [{ name: 'Blood-Red Fear', cost: ['Psychic', 'Psychic', 'Colorless'], damage: '100', text: '' }],
  });
  const cards = [absolZ, energy('Darkness', absolZ), energy('Darkness', absolZ), energy('Darkness', absolZ), hbTrainer('491', absolZ)];
  assert.equal(!attack(game({ p1: cards, p2: [mon('Def')] })).error, true);
});

// The homebrew Mega Signal is a hybrid: its printed Tool text, or the Item it restyles (Mega Signal,
// Ascended Heroes 193, corpus out/pkmn-trainer-cards.json). Exported log ptcg-log_public_1_20261216-211925:
// played from hand, it went straight to the attach prompt.
function playMegaSignal({ toolOnEveryPokemon = false } = {}) {
  const active = mon('Latias ex', { types: ['Psychic'] });
  const benched = mon('Deoxys V', { types: ['Psychic'] });
  const p1 = [active];
  const p1Bench = [benched];
  if (toolOnEveryPokemon) {
    p1.push(trainer('Tool A', 'Pokémon Tool', { attachedTo: active.instanceId }));
    p1Bench.push(trainer('Tool B', 'Pokémon Tool', { attachedTo: benched.instanceId }));
  }
  const state = game({ p1, p1Bench, p2: [mon('Def')] });
  const megaEx = mon('Mega Latias ex', { stage: 'Stage 1', types: ['Dragon', 'Psychic'], subtypes: ['Stage 1', 'ex'] });
  state.players.p1.zones.deck.push(megaEx);
  const signal = hbTrainer('491', null, { id: 'customhb-491' });
  state.players.p1.zones.hand.push(signal);
  const result = applyCommand(state, { type: 'playTrainer', playerId: 'p1', payload: { instanceId: signal.instanceId } }, createRng(3));
  return { result, signal, megaEx, active, benched };
}
const answer = (result, selection) =>
  applyCommand(
    result.state,
    { type: 'resolveChoice', playerId: 'p1', payload: { choiceId: result.state.pendingChoice.choiceId, selection } },
    createRng(3)
  );
const where = (state, card) => {
  const zones = state.players.p1.zones;
  return Object.keys(zones).find((z) => zones[z].some((c) => c.instanceId === card.instanceId));
};

test('HB 491 Mega Signal: playing it asks Item or Tool; the Item searches the deck for a Mega Evolution Pokémon ex', () => {
  const { result, signal, megaEx } = playMegaSignal();
  assert.equal(result.error, null);
  const options = result.state.pendingChoice?.options || [];
  assert.equal(options.length, 2, 'two modes offered');
  assert.match(options[0].name, /Item/);
  assert.match(options[1].name, /Tool/);

  let after = answer(result, [1]);
  assert.equal(after.error, null);
  if (after.state.pendingChoice) after = answer(after, [megaEx.instanceId]);
  assert.equal(where(after.state, megaEx), 'hand', 'Mega ex searched into the hand');
  assert.equal(where(after.state, signal), 'discard', 'played as an Item, it is discarded');
});

test('HB 491 Mega Signal: the Tool mode attaches it', () => {
  const { result, signal, benched } = playMegaSignal();
  let after = answer(result, [2]);
  assert.equal(after.error, null);
  if (after.state.pendingChoice) after = answer(after, [benched.instanceId]);
  const attached = after.state.players.p1.zones.bench.find((c) => c.instanceId === signal.instanceId);
  assert.equal(attached?.attachedTo, benched.instanceId);
});

test('HB 491 Mega Signal: with a Tool on every Pokémon it still plays, as the Item', () => {
  const { result, signal } = playMegaSignal({ toolOnEveryPokemon: true });
  assert.equal(result.error, null);
  const prompt = result.state.pendingChoice;
  assert.ok(!prompt || !prompt.options.some((o) => /Tool/.test(o.name)), 'no Tool mode offered');
  assert.notEqual(where(result.state, signal), 'hand');
});

// customhb 721 is not in the checked-in set.json; its ability text is verbatim from the exported log (ptcg-log 20261123-142340).
const DARK_SHIELD = { name: 'Dark Shield', type: 'Ability', text: 'As long as this Pokémon is in play, prevent all damage done to your Benched {D} Pokémon.' };
test('HB 721 Umbreon Dark Shield: "prevent all damage done to your Benched {D} Pokémon" leaves the Active and non-{D} Pokémon alone', () => {
  const umbreon = () => mon('Umbreon', { types: ['Darkness'], abilities: [DARK_SHIELD] });
  const hit = (defender, bench) => activeDamage(attack(game({ p1: [mon('Hitter', { attacks: [{ name: 'Hit', cost: [], damage: '40', text: '' }] })], p2: [defender], p2Bench: bench })));
  assert.equal(hit(mon('Absol', { types: ['Darkness'] }), [umbreon()]), 40, 'Active {D} Pokémon takes damage');

  const sweep = { name: 'Sweep', cost: [], damage: '', text: "This attack does 30 damage to each of your opponent's Benched Pokémon." };
  const benchDamage = (benched) => {
    const state = game({ p1: [mon('Sweeper', { attacks: [sweep] })], p2: [mon('Def')], p2Bench: [benched, umbreon()] });
    return attack(state).state.players.p2.zones.bench.find((c) => c.instanceId === benched.instanceId).damage || 0;
  };
  assert.equal(benchDamage(mon('Dark Bench', { types: ['Darkness'] })), 0, 'Benched {D} Pokémon is protected');
  assert.equal(benchDamage(mon('Fire Bench', { types: ['Fire'] })), 30, 'Benched non-{D} Pokémon is not');
});

// Source: exported log ptcg-log_public_1_20261130-200741 (Sylveon on an Eevee stack; Fusion Bolt hit Benched {Y} Zacian ex and Diancie).
test('Sylveon Fairy Shield: an Evolution on the Bench still shields Benched {Y} Pokémon', () => {
  const eevee = mon('Eevee', { hp: 60 });
  const sylveon = mon('Sylveon', {
    stage: 'Stage 1',
    types: ['Fairy'],
    attachedTo: eevee.instanceId,
    abilities: [{ name: 'Fairy Shield', type: 'Ability', text: 'As long as this Pokémon is in play, prevent all damage done to your Benched {Y} Pokémon.' }],
  });
  const sweep = { name: 'Sweep', cost: [], damage: '', text: "This attack does 20 damage to each of your opponent's Benched Pokémon." };
  const benchDamage = (benched) => {
    const state = game({ p1: [mon('Sweeper', { attacks: [sweep] })], p2: [mon('Def')], p2Bench: [benched, eevee, sylveon] });
    return attack(state).state.players.p2.zones.bench.find((c) => c.instanceId === benched.instanceId).damage || 0;
  };
  assert.equal(benchDamage(mon('Fairy Bench', { types: ['Fairy'] })), 0, 'Benched {Y} Pokémon is protected');
  assert.equal(benchDamage(mon('Fire Bench', { types: ['Fire'] })), 20, 'Benched non-{Y} Pokémon is not');
});

// Source: exported log ptcg-log_public_1_20261130-194428 (two Luxurious Capes on an Antique Jaw Fossil -> Tyrunt -> Tyrantrum stack).
test('Pokémon Tool slots are counted on the stack root, whichever card of the stack the Tool is dropped on', () => {
  const basic = mon('Tyrunt', { hp: 80 });
  const stage1 = mon('Tyrantrum', { stage: 'Stage 1', attachedTo: basic.instanceId });
  const state = game({ p1: [mon('Active')], p1Bench: [basic, stage1] });
  const cape = () => trainer('Luxurious Cape', 'Pokémon Tool', { text: 'If the Pokémon this card is attached to doesn’t have a Rule Box, it gets +100 HP.' });
  const [first, second] = [cape(), cape()];
  state.players.p1.zones.hand.push(first, second);
  const attach = (st, tool, target) =>
    applyCommand(st, { type: 'attachCard', playerId: 'p1', payload: { instanceId: tool.instanceId, targetInstanceId: target.instanceId } }, createRng(3));
  const one = attach(state, first, basic);
  assert.equal(one.error, null, 'the first Tool attaches');
  const two = attach(one.state, second, stage1);
  assert.ok(two.error, 'a second Tool dropped on the Evolution is refused');
  assert.equal(two.state.players.p1.zones.bench.filter((c) => c.attachedTo === basic.instanceId && c.name === 'Luxurious Cape').length, 1);
});

test('HB 574 Sky Pillar: {N} Pokémon take 20 less damage only from Pokémon with {W}, {F} or {P} Energy', () => {
  const water = mon('Waterish');
  const fire = mon('Fireish');
  const hit = (attacker, type) =>
    activeDamage(attack(game({ p1: [attacker, energy(type, attacker)], p2: [mon('Dragonish', { types: ['Dragon'] })], stadium: '574' })));
  assert.equal(hit(water, 'Water'), 40);
  assert.equal(hit(fire, 'Fire'), 60);
});

test('HB 576 Altar of the Sunne: a {R} Pokémon has no Weakness', () => {
  const defender = mon('Firey', { types: ['Fire'], weakness: { type: 'Water', value: 2 } });
  const result = attack(game({ p1: [mon('Wet', { types: ['Water'] })], p2: [defender], stadium: '576' }));
  assert.equal(activeDamage(result), 60);
});

test('HB 575 Altar of the Moone: a Pokémon with {P} Energy attached retreats for {C}{C} less', () => {
  const withPsychic = mon('X', { retreatCost: ['Colorless', 'Colorless', 'Colorless'] });
  const withFire = mon('Y', { retreatCost: ['Colorless', 'Colorless', 'Colorless'] });
  const s1 = game({ p1: [withPsychic, energy('Psychic', withPsychic)], p2: [mon('Def')], stadium: '575' });
  const s2 = game({ p1: [withFire, energy('Fire', withFire)], p2: [mon('Def')], stadium: '575' });
  assert.equal(computeEffectiveRetreatCost(s1, withPsychic, 'p1'), 1);
  assert.equal(computeEffectiveRetreatCost(s2, withFire, 'p1'), 3);
});

test('HB 420 Wonder Energy: "it provides {Y} Energy" on any Pokémon', () => {
  const holder = mon('Plain', { attacks: [{ name: 'Hit', cost: ['Fairy'], damage: '60', text: '' }] });
  assert.equal(attack(game({ p1: [holder, hbEnergy('420', holder)], p2: [mon('Def')] })).error ?? null, null);
});

test('HB 625 Guard Energy: a no-Rule-Box holder takes 30 less from Pokémon ex, once at a time', () => {
  const hit = (attacker, defender, copies = 1) => {
    const attached = Array.from({ length: copies }, () => hbEnergy('625', defender));
    return activeDamage(attack(game({ p1: [attacker], p2: [defender, ...attached] })));
  };
  assert.equal(hit(exMon('Big ex'), mon('Plain')), 30);
  assert.equal(hit(mon('Small'), mon('Plain')), 60);
  assert.equal(hit(exMon('Big ex'), exMon('Other ex')), 60);
  assert.equal(hit(exMon('Big ex'), mon('Plain'), 2), 30);
});

// "For each Prize card you have taken" counts the attacker's own taken Prizes, not the opponent's
// remaining ones. Corpus rows: Salazzle-GX Burning Shadows 151 Diabolical Claws ("50×"), Gallade V
// Lost Origin 181 Rising Sword ("20+"); the same wording as HB 448 Mega Mawile ex Gobble Down.
test('"… for each Prize card you have taken" scales with the attacker\'s taken Prizes', () => {
  const claws = { name: 'Diabolical Claws', cost: [], damage: '50×', text: 'This attack does 50 damage for each Prize card you have taken.' };
  const sword = { name: 'Rising Sword', cost: [], damage: '20+', text: 'This attack does 50 more damage for each Prize card you have taken.' };
  for (const taken of [0, 2, 4]) {
    for (const [move, base] of [[claws, 0], [sword, 20]]) {
      const state = game({ p1: [mon('Attacker', { attacks: [move] })], p2: [mon('Def', { hp: 400 })] });
      state.players.p1.zones.prizes.splice(0, taken);
      state.players.p2.zones.prizes.splice(0, 1);
      assert.equal(activeDamage(attack(state)), base + 50 * taken, `${move.name}, ${taken} taken`);
    }
  }
});
