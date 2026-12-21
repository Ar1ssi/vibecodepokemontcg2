import test from 'node:test';
import assert from 'node:assert/strict';

const {
  buildInspectorModel,
  dimLevelFor,
  normalizeRetreatSymbols,
  splitDamageLabel,
  isInspectablePokemon,
  rawAbilityOf,
  bandsForFrame,
  frameKeyFor,
  finishFor,
  formatWeakResist,
} = await import('../card-inspector-model.mjs');

const { listAttacks } = await import(
  '../../../../../shared/engine/rules/attack-window.mjs'
);

const ARCANINE = {
  name: 'Arcanine ex',
  supertype: 'Pokémon',
  type: 'Fire',
  types: ['Fire'],
  hp: 280,
  damage: 20,
  evolvesFrom: 'Growlithe',
  stage: 1,
  retreatCost: ['Colorless', 'Colorless', 'Colorless'],
  weakness: { type: 'Water', value: 2 },
  attacks: [
    {
      name: 'Raging Claws',
      cost: ['Fire', 'Fire'],
      damage: '30+',
      text: 'This attack does 10 more damage for each damage counter on this Pokémon.',
    },
    {
      name: 'Bright Flame',
      cost: ['Fire', 'Fire', 'Fire'],
      damage: 250,
      text: 'Discard 2 Fire Energy from this Pokémon.',
    },
  ],
};

const THREE_FIRE = ['Fire', 'Fire', 'Fire'];
const TWO_FIRE = ['Fire', 'Fire'];
const ONE_GRASS = ['Grass'];

// ── dim rule ───────────────────────────────────────────────────────────────

test('dimLevelFor: any payable attack leaves the card unlit', () => {
  assert.equal(dimLevelFor([{ payable: true }, { payable: false }]), 'none');
  assert.equal(dimLevelFor([{ payable: true }]), 'none');
});

test('dimLevelFor: nothing payable dims the whole card', () => {
  assert.equal(dimLevelFor([{ payable: false }, { payable: false }]), 'full');
});

test('dimLevelFor: no attacks is not a failure (E5)', () => {
  assert.equal(dimLevelFor([]), 'none');
});

test('model: the server HP read replaces the printed HP and names its sources', () => {
  const hpModifiers = {
    base: 280,
    total: 330,
    parts: [{ kind: 'tool', name: 'Bravery Charm', amount: 50 }],
  };
  const m = buildInspectorModel(ARCANINE, { energyTypes: THREE_FIRE, hpModifiers });
  assert.equal(m.hp, 330);
  assert.equal(m.hpPrinted, 280);
  assert.deepEqual(m.hpParts, hpModifiers.parts);
});

test('model: without an HP read, or one equal to the printed HP, the printed HP stands', () => {
  for (const hpModifiers of [undefined, null, { base: 280, total: 280, parts: [] }]) {
    const m = buildInspectorModel(ARCANINE, { energyTypes: THREE_FIRE, hpModifiers });
    assert.equal(m.hp, 280);
    assert.equal(m.hpPrinted, 280);
    assert.deepEqual(m.hpParts, []);
  }
});

test('model: 3 Fire → no dim, both attacks actionable', () => {
  const m = buildInspectorModel(ARCANINE, { energyTypes: THREE_FIRE });
  assert.equal(m.dimLevel, 'none');
  assert.deepEqual(
    m.attacks.map((a) => a.recede),
    [false, false]
  );
});

test('model: 2 Fire → card stays lit, only the unpayable attack recedes (E3)', () => {
  const m = buildInspectorModel(ARCANINE, { energyTypes: TWO_FIRE });
  assert.equal(m.dimLevel, 'none');
  assert.equal(m.attacks[0].payable, true);
  assert.equal(m.attacks[1].payable, false);
  assert.deepEqual(
    m.attacks.map((a) => a.recede),
    [false, true]
  );
});

test('model: wrong type → whole card dims, actions stay live (E2)', () => {
  const m = buildInspectorModel(ARCANINE, { energyTypes: ONE_GRASS });
  assert.equal(m.dimLevel, 'full');
  assert.equal(
    m.interactive,
    true,
    'Retreat/Pass Turn must not be disabled by a dim'
  );
});

// ── payability parity: the panel must never disagree with the engine ────────

test('model payability equals listAttacks payability for every energy mix', () => {
  for (const energyTypes of [
    [],
    ONE_GRASS,
    TWO_FIRE,
    THREE_FIRE,
    ['Fire', 'Water'],
  ]) {
    const m = buildInspectorModel(ARCANINE, { energyTypes });
    const window = listAttacks(ARCANINE, { energyTypes });
    assert.deepEqual(
      m.attacks.map((a) => a.payable),
      window.map((w) => w.payable),
      `mismatch for ${JSON.stringify(energyTypes)}`
    );
  }
});

// ── resolved damage ────────────────────────────────────────────────────────

test('splitDamageLabel: printed string keeps both the number and the + suffix', () => {
  assert.deepEqual(splitDamageLabel('30+'), { base: 30, printed: '30+' });
  assert.deepEqual(splitDamageLabel(250), { base: 250, printed: '250' });
  assert.deepEqual(splitDamageLabel(null), { base: null, printed: null });
  assert.deepEqual(splitDamageLabel(''), { base: null, printed: null });
});

test('model: damage is RESOLVED, not printed — "30+" with 2 counters reads 50', () => {
  const m = buildInspectorModel(ARCANINE, {
    energyTypes: THREE_FIRE,
    damageCtx: { attackerDamage: 2 },
  });
  assert.equal(m.attacks[0].damageLabel, 50);
  assert.equal(m.attacks[0].printedLabel, '30+');
});

test('model: undamaged, "30+" resolves to its base', () => {
  const m = buildInspectorModel(ARCANINE, {
    energyTypes: THREE_FIRE,
    damageCtx: { attackerDamage: 0 },
  });
  assert.equal(m.attacks[0].damageLabel, 30);
});

test('model: a fixed-damage attack is unaffected by damage counters', () => {
  const m = buildInspectorModel(ARCANINE, {
    energyTypes: THREE_FIRE,
    damageCtx: { attackerDamage: 2 },
  });
  assert.equal(m.attacks[1].damageLabel, 250);
});

// ── card shape tolerance ───────────────────────────────────────────────────

test('normalizeRetreatSymbols: server array passes through (O4)', () => {
  assert.deepEqual(normalizeRetreatSymbols(['Fire', 'Colorless']), [
    'Fire',
    'Colorless',
  ]);
});

test('normalizeRetreatSymbols: client count fills Colorless, matching what is charged', () => {
  assert.deepEqual(normalizeRetreatSymbols(2), ['Colorless', 'Colorless']);
  assert.deepEqual(normalizeRetreatSymbols('3'), [
    'Colorless',
    'Colorless',
    'Colorless',
  ]);
});

test('normalizeRetreatSymbols: absent or zero is an empty cost', () => {
  assert.deepEqual(normalizeRetreatSymbols(undefined), []);
  assert.deepEqual(normalizeRetreatSymbols([]), []);
  assert.deepEqual(normalizeRetreatSymbols(0), []);
});

test('model: reads singular weakness from a server-hydrated card', () => {
  const m = buildInspectorModel(ARCANINE, { energyTypes: THREE_FIRE });
  assert.deepEqual(m.weakness, { type: 'Water', value: 2 });
  assert.equal(m.resistance, null);
});

test('model: falls back to the plural weaknesses array (createCard shape)', () => {
  const card = {
    ...ARCANINE,
    weakness: undefined,
    weaknesses: [{ type: 'Water', value: '×2' }],
  };
  const m = buildInspectorModel(card, { energyTypes: THREE_FIRE });
  assert.deepEqual(m.weakness, { type: 'Water', value: 2 });
});

test('model: a string multiplier is normalised to a number', () => {
  const card = { ...ARCANINE, weakness: { type: 'Water', value: '×2' } };
  const m = buildInspectorModel(card, { energyTypes: THREE_FIRE });
  assert.equal(m.weakness.value, 2);
});

// ── which cards get chrome ─────────────────────────────────────────────────

test('isInspectablePokemon: Pokémon yes, Energy and Trainer no (E19)', () => {
  assert.equal(isInspectablePokemon(ARCANINE), true);
  assert.equal(
    isInspectablePokemon({ name: 'Basic Fire Energy', type: 'Energy' }),
    false
  );
  assert.equal(
    isInspectablePokemon({
      name: 'Potion',
      supertype: 'Trainer',
      type: 'Item',
    }),
    false
  );
  assert.equal(
    isInspectablePokemon({ name: 'No HP Pokémon', supertype: 'Pokémon' }),
    false
  );
  assert.equal(isInspectablePokemon(null), false);
});

test('model: a non-Pokémon degrades to a plain scan with no chrome', () => {
  const m = buildInspectorModel(
    { name: 'Basic Grass Energy', type: 'Energy' },
    {}
  );
  assert.equal(m.kind, 'plain');
  assert.deepEqual(m.attacks, []);
  assert.equal(m.dimLevel, 'none');
});

test('model: dual type reports types[0] but keeps the full list', () => {
  const card = { ...ARCANINE, types: ['Fire', 'Dragon'] };
  const m = buildInspectorModel(card, { energyTypes: THREE_FIRE });
  assert.equal(m.type, 'Fire');
  assert.deepEqual(m.types, ['Fire', 'Dragon']);
});

// ── geometry ───────────────────────────────────────────────────────────────

test('model: no attacks yields a null band rather than throwing (E5)', () => {
  const card = { ...ARCANINE, attacks: [] };
  const m = buildInspectorModel(card, { energyTypes: THREE_FIRE });
  assert.equal(m.kind, 'pokemon');
  assert.equal(m.bandTopPct, null);
  assert.equal(m.bandHeightPct, null);
  assert.equal(m.dimLevel, 'none');
});

test('model: an ability pushes the attack band down', () => {
  const without = buildInspectorModel(ARCANINE, { energyTypes: THREE_FIRE });
  const withAbility = buildInspectorModel(
    { ...ARCANINE, ability: { name: 'Tera', text: 'Rule box.' } },
    { energyTypes: THREE_FIRE }
  );
  assert.ok(withAbility.bandTopPct > without.bandTopPct);
});

test('bandsForFrame: an unmapped frame falls back to the default, not a crash (E16)', () => {
  assert.equal(
    bandsForFrame('no-such-frame').footH,
    bandsForFrame('default').footH
  );
  assert.equal(bandsForFrame().footH, bandsForFrame('default').footH);
});

test('frameKeyFor: modern Mega ex maps to mega-ex, everything else to default', () => {
  assert.equal(frameKeyFor({ name: 'Mega Charizard X ex', rarity: 'Mega Hyper Rare' }), 'mega-ex');
  assert.equal(frameKeyFor(ARCANINE), 'default');
  assert.equal(frameKeyFor(null), 'default');
});

test('model: a Mega ex stretches its stack over the frame band; a default card stays content-sized', () => {
  const mega = buildInspectorModel(
    { ...ARCANINE, name: 'Mega Charizard X ex', rarity: 'Mega Hyper Rare' },
    { energyTypes: THREE_FIRE }
  );
  assert.equal(mega.blockTopPct, 52);
  assert.equal(mega.blockHeightPct, 23);
  assert.equal(mega.attackWeights.length, mega.attacks.length);
  const plain = buildInspectorModel(ARCANINE, { energyTypes: THREE_FIRE });
  assert.equal(plain.blockHeightPct, null);
});

test('model: an explicit ctx.frameKey overrides the classifier', () => {
  const m = buildInspectorModel(ARCANINE, { energyTypes: THREE_FIRE, frameKey: 'mega-ex' });
  assert.equal(m.blockHeightPct, 23);
});

// ── read-only and rules-off ────────────────────────────────────────────────

test('model: opponent card is read-only — never dimmed, never actionable (E7)', () => {
  const m = buildInspectorModel(ARCANINE, { energyTypes: [], readOnly: true });
  assert.equal(m.dimLevel, 'none');
  assert.equal(m.interactive, false);
  assert.deepEqual(
    m.attacks.map((a) => a.recede),
    [false, false]
  );
});

test('model: rules off keeps the facts but drops the actions (E18)', () => {
  const m = buildInspectorModel(ARCANINE, {
    energyTypes: THREE_FIRE,
    rulesEnabled: false,
  });
  assert.equal(m.interactive, false);
  assert.equal(m.hp, 280);
  assert.equal(m.attacks.length, 2);
});

test('model: a once-per-turn attack already used recedes without dimming the card', () => {
  const card = {
    ...ARCANINE,
    attacks: [
      {
        name: 'Once',
        cost: ['Fire'],
        damage: 10,
        text: 'Once during your turn, you may do this.',
      },
      ARCANINE.attacks[0],
    ],
  };
  const m = buildInspectorModel(card, {
    energyTypes: THREE_FIRE,
    abilityUsed: true,
    damageCtx: { attackerDamage: 0 },
  });
  assert.equal(m.attacks[0].onceUsed, true);
  assert.equal(m.attacks[0].recede, true);
  assert.equal(
    m.dimLevel,
    'none',
    'a spent once-per-turn attack is not an energy problem'
  );
});

test('model: live HP is max HP with damage reported separately (O5)', () => {
  const m = buildInspectorModel(ARCANINE, { energyTypes: THREE_FIRE });
  assert.equal(m.hp, 280);
  assert.equal(m.damage, 20);
});

test('model: a card with no damage field reports 0, never undefined', () => {
  const m = buildInspectorModel(
    { ...ARCANINE, damage: undefined },
    { energyTypes: THREE_FIRE }
  );
  assert.equal(m.damage, 0);
});

// ── abilities ──────────────────────────────────────────────────────────────

// Charmander from PFL 011/094 — one ability, one attack, no resistance. The reported bug was
// that its "Agile" ability never appeared in the inspector at all.
const CHARMANDER = {
  name: 'Charmander',
  supertype: 'Pokémon',
  type: 'Fire',
  types: ['Fire'],
  hp: 80,
  stage: 'Basic',
  ability: {
    name: 'Agile',
    text: 'If this Pokémon has no Energy attached, it has no Weakness.',
  },
  attacks: [{ name: 'Live Coal', cost: ['Fire'], damage: 20, text: '' }],
  weakness: { type: 'Water', value: 2 },
  retreatCost: ['Colorless', 'Colorless'],
};

test('rawAbilityOf: reads singular ability (client enrichment)', () => {
  assert.equal(rawAbilityOf(CHARMANDER).name, 'Agile');
});

test('rawAbilityOf: reads plural abilities (server hydration)', () => {
  const card = {
    name: 'Charmander',
    abilities: [
      { name: 'Agile', text: 'If this Pokémon has no Energy attached.' },
    ],
  };
  assert.equal(rawAbilityOf(card).name, 'Agile');
});

test('rawAbilityOf: a typed Ability counts', () => {
  const card = {
    abilities: [{ name: 'Tera', text: 'Rule box text.', type: 'Ability' }],
  };
  assert.equal(rawAbilityOf(card).name, 'Tera');
});

test('rawAbilityOf: rule-box text is NOT an ability (Tera ex, Stellar)', () => {
  const card = {
    abilities: [
      {
        name: 'Tera',
        text: 'As long as this Pokémon is on your Bench, prevent all damage.',
        type: 'Tera',
      },
    ],
  };
  assert.equal(rawAbilityOf(card), null);
});

test('rawAbilityOf: an entry with no text is not an ability', () => {
  assert.equal(
    rawAbilityOf({ abilities: [{ name: 'Empty', type: 'Ability' }] }),
    null
  );
  assert.equal(rawAbilityOf(null), null);
});

test('model: the ability is reported with its printed text', () => {
  const m = buildInspectorModel(CHARMANDER, { energyTypes: ['Fire'] });
  assert.equal(m.ability.name, 'Agile');
  assert.equal(m.ability.text, CHARMANDER.ability.text);
});

test('model: a passive ability is neither usable nor greyed', () => {
  const m = buildInspectorModel(CHARMANDER, { energyTypes: ['Fire'] });
  assert.equal(m.ability.usable, false);
  assert.equal(m.ability.recede, false);
});

test('model: ability.passive marks printed-only abilities, not ones the player triggers', () => {
  const passive = buildInspectorModel(CHARMANDER, { energyTypes: ['Fire'] });
  assert.equal(passive.ability.passive, true);

  const activated = buildInspectorModel(
    {
      ...CHARMANDER,
      ability: { name: 'Ember', text: 'Once during your turn, you may do this.' },
    },
    { energyTypes: ['Fire'] }
  );
  assert.equal(activated.ability.passive, false);
});

// customhb-074 Charmeleon as the user's published set prints it (game log 854d7223-ptcg-log_public_1_20261214-204232):
// the menu drew Heat Up as a passive, so the tap sent nothing.
const HEAT_UP_CHARMELEON = {
  ...CHARMANDER,
  instanceId: 244,
  name: 'Charmeleon',
  hp: 90,
  ability: {
    name: 'Heat Up',
    text: "You can use this Ability only if this Pokémon has any damage counters on it. Your opponent's Active Pokémon is now Burned.",
  },
};

test('model: Heat Up is an Ability the player uses, lit while the Pokémon has damage', () => {
  const m = buildInspectorModel({ ...HEAT_UP_CHARMELEON, damage: 20 }, { holderDamage: 20, holderConditions: [] });
  assert.equal(m.ability.passive, false);
  assert.equal(m.ability.usable, true);
  assert.equal(m.damage, 20);
});

test('model: Heat Up is greyed with the server\'s reason while the Pokémon has no damage', () => {
  const m = buildInspectorModel({ ...HEAT_UP_CHARMELEON, damage: 0 }, { holderDamage: 0, holderConditions: [] });
  assert.equal(m.ability.passive, false);
  assert.equal(m.ability.usable, false);
  assert.equal(m.ability.recede, true);
  assert.equal(m.ability.reason, 'This Pokémon has no damage counters on it.');
});

// One reading of "can the player use this": the engine's, which the server refuses on. Every
// Ability of the homebrew set (client/src/assets/custom-sets/customhb/set.json) must be drawn
// usable exactly when the engine would run it — Mega Absol Z ex Mercy Killing, Orthworm Earth
// Eater and Thwackey Jungle Opener were drawn passive by the menu's own shorter wording list.
test('model: the menu and the engine agree on which Abilities are activated', async () => {
  const { readFileSync } = await import('node:fs');
  const { isActivatedAbility } = await import('../../../../../shared/engine/rules/ability-executors.mjs');
  const set = JSON.parse(
    readFileSync(new URL('../../../assets/custom-sets/customhb/set.json', import.meta.url), 'utf8')
  );
  const disagreements = [];
  let checked = 0;
  for (const card of set.cards) {
    for (const printed of card.abilities || []) {
      const text = printed.text || printed.effect;
      if (!text) continue;
      const ability = { name: printed.name, type: 'Ability', text };
      const m = buildInspectorModel({ ...CHARMANDER, name: card.name, ability: undefined, abilities: [ability] }, {});
      checked += 1;
      if (m.ability.passive === isActivatedAbility({ abilities: [ability] })) disagreements.push(`${card.id} ${printed.name}`);
    }
  }
  assert.ok(checked > 200, `only ${checked} Abilities read`);
  assert.deepEqual(disagreements, []);
});

// customhb Mawile (set.json customhb-160): the printed text has no "during your turn".
test('model: a "When you play … onto your Bench" ability is activatable from the Bench', () => {
  const m = buildInspectorModel(
    {
      ...CHARMANDER,
      name: 'Mawile',
      ability: {
        name: 'Energy Crunch',
        text: "When you play this Pokémon from your hand onto your Bench, you may discard 1 Energy from 1 of your opponent's Pokémon.",
      },
    },
    { energyTypes: [], zone: 'bench' }
  );
  assert.equal(m.ability.passive, false);
  assert.equal(m.ability.usable, true);
});

test('model: attack.gx follows the GX name marker', () => {
  const card = {
    ...ARCANINE,
    attacks: [
      { name: 'Blaze Burn GX', cost: ['Fire', 'Fire'], damage: '200', text: '' },
      { name: 'Raging Claws', cost: ['Fire'], damage: '30', text: '' },
    ],
  };
  const m = buildInspectorModel(card, { energyTypes: THREE_FIRE });
  assert.deepEqual(
    m.attacks.map((a) => a.gx),
    [true, false]
  );
});

// Marker wording: corpus out/pkmn-*-cards.json VSTAR rows, as read by isVstarPowerAttack.
test('model: vstar follows the VSTAR Power marker on an attack and on an ability', () => {
  const marker = "(You can't use more than 1 VSTAR Power in a game.)";
  const card = {
    ...ARCANINE,
    ability: { name: 'Star Portal', text: `During your turn, you may do this. ${marker}` },
    attacks: [
      { name: 'Star Requiem', cost: ['Fire'], damage: '', text: marker },
      { name: 'Raging Claws', cost: ['Fire'], damage: '30', text: '' },
    ],
  };
  const m = buildInspectorModel(card, { energyTypes: THREE_FIRE });
  assert.deepEqual(
    m.attacks.map((a) => a.vstar),
    [true, false]
  );
  assert.equal(m.ability.vstar, true);
  assert.equal(buildInspectorModel(CHARMANDER, { energyTypes: ['Fire'] }).ability.vstar, false);
});

test('model: no ability leaves the field null rather than an empty object', () => {
  const m = buildInspectorModel(ARCANINE, { energyTypes: THREE_FIRE });
  assert.equal(m.ability, null);
});

test('model: an ability moves the stack up to the ability band', () => {
  const withAbility = buildInspectorModel(CHARMANDER, {
    energyTypes: ['Fire'],
  });
  const without = buildInspectorModel(
    { ...CHARMANDER, ability: undefined },
    { energyTypes: ['Fire'] }
  );
  // The ability band prints ABOVE the attacks, so the stack anchor is higher (smaller pct)
  // than the attack band, and the attack band itself shifts down to make room.
  assert.ok(withAbility.blockTopPct < withAbility.bandTopPct);
  assert.equal(without.blockTopPct, without.bandTopPct);
  assert.ok(withAbility.bandTopPct > without.bandTopPct);
});

test('model: blockTopPct falls back to the attack band with no ability', () => {
  const m = buildInspectorModel(ARCANINE, { energyTypes: THREE_FIRE });
  assert.equal(m.blockTopPct, m.bandTopPct);
});

test('model: an ability-only card still gets a stack', () => {
  const card = { ...CHARMANDER, attacks: [] };
  const m = buildInspectorModel(card, { energyTypes: [] });
  assert.equal(m.ability.name, 'Agile');
  assert.notEqual(m.blockTopPct, null);
  assert.deepEqual(m.attacks, []);
});

test('model: a spent once-per-turn ability recedes but stays readable', () => {
  const card = {
    ...CHARMANDER,
    ability: { name: 'Ember', text: 'Once during your turn, you may do this.' },
  };
  const fresh = buildInspectorModel(card, { energyTypes: ['Fire'] });
  assert.equal(fresh.ability.usable, true);
  assert.equal(fresh.ability.recede, false);

  const spent = buildInspectorModel(card, {
    energyTypes: ['Fire'],
    abilityUsed: true,
  });
  assert.equal(spent.ability.usable, false);
  assert.equal(spent.ability.recede, true);
  assert.match(spent.ability.reason, /once per turn/i);
});

test('model: an ability does not affect the attack dim', () => {
  const card = {
    ...CHARMANDER,
    ability: { name: 'Ember', text: 'Once during your turn, you may do this.' },
  };
  const spent = buildInspectorModel(card, {
    energyTypes: [],
    abilityUsed: true,
  });
  // No payable attack, so the card dims — a spent ability is not what drives it.
  assert.equal(spent.dimLevel, 'full');
});

test('model: an opponent card shows the ability but never fires it (E7)', () => {
  const m = buildInspectorModel(CHARMANDER, {
    energyTypes: ['Fire'],
    readOnly: true,
  });
  assert.equal(m.ability.name, 'Agile');
  assert.equal(m.ability.usable, false);
  assert.equal(
    m.ability.recede,
    false,
    'read-only is not "unpayable" — nothing recedes'
  );
});

test('model: rules off keeps the ability text but drops the action (E18)', () => {
  const m = buildInspectorModel(CHARMANDER, {
    energyTypes: ['Fire'],
    rulesEnabled: false,
  });
  assert.equal(m.ability.text, CHARMANDER.ability.text);
  assert.equal(m.ability.usable, false);
});

// ── bench ──────────────────────────────────────────────────────────────────

test('model: a benched Pokémon cannot attack, but the card does not dim', () => {
  const m = buildInspectorModel(CHARMANDER, {
    energyTypes: ['Fire'],
    zone: 'bench',
  });
  assert.equal(m.attackable, false);
  assert.equal(m.attacks[0].usable, false);
  // The reason is positional, not an energy shortage — so nothing recedes and the card stays lit.
  assert.equal(m.attacks[0].recede, false);
  assert.equal(m.dimLevel, 'none');
  assert.match(m.attacks[0].reason, /benched/i);
});

test('model: a benched Pokémon with no energy still does not dim', () => {
  const m = buildInspectorModel(ARCANINE, { energyTypes: [], zone: 'bench' });
  assert.equal(m.dimLevel, 'none');
  assert.equal(m.attacks[0].payable, false);
});

// Cross-layer regression: passiveCostDiscount used to return 1 for ANY ability text mentioning
// "cost" or "Energy", so Agile ("If this Pokémon has no Energy attached, it has no Weakness") read
// as a -1 cost reduction and made Live Coal ({R}) payable with zero Energy. The panel is faithful
// to the engine by design, so it showed the wrong thing until the rules layer was fixed — this
// asserts the whole path, not just the parser.
test('Agile no longer discounts attacks (fixed in the rules layer)', () => {
  const m = buildInspectorModel(CHARMANDER, { energyTypes: [] });
  assert.equal(
    m.attacks[0].payable,
    false,
    'Live Coal ({R}) needs a Fire Energy'
  );
  assert.equal(m.dimLevel, 'full');
});

test('model: a card without an ability behaves the same as one with an inert ability', () => {
  const m = buildInspectorModel(ARCANINE, { energyTypes: [] });
  assert.equal(m.attacks[0].payable, false);
  assert.equal(m.dimLevel, 'full');
});

test('model: an ability IS usable from the bench', () => {
  const m = buildInspectorModel(
    { ...CHARMANDER, ability: { name: 'Ember', text: 'Once during your turn, you may draw a card.' } },
    { energyTypes: ['Fire'], zone: 'bench' }
  );
  assert.equal(m.ability.usable, true);
});

test('model: zone defaults to active', () => {
  assert.equal(buildInspectorModel(CHARMANDER, {}).zone, 'active');
  assert.equal(buildInspectorModel(CHARMANDER, {}).attackable, true);
});

// ── retreat ────────────────────────────────────────────────────────────────

test('model: the Active Spot Pokémon is retreatable', () => {
  const m = buildInspectorModel(ARCANINE, { energyTypes: THREE_FIRE });
  assert.equal(m.retreatable, true);
  assert.equal(m.retreatReason, null);
});

test('model: a benched Pokémon is not retreatable, with a positional reason', () => {
  const m = buildInspectorModel(ARCANINE, {
    energyTypes: THREE_FIRE,
    zone: 'bench',
  });
  assert.equal(m.retreatable, false);
  assert.match(m.retreatReason, /benched/i);
});

test('model: rules off drops the retreat action (E18)', () => {
  const m = buildInspectorModel(ARCANINE, {
    energyTypes: THREE_FIRE,
    rulesEnabled: false,
  });
  assert.equal(m.retreatable, false);
});

test('model: a read-only (opponent) card is not retreatable (E7)', () => {
  const m = buildInspectorModel(ARCANINE, {
    energyTypes: THREE_FIRE,
    readOnly: true,
  });
  assert.equal(m.retreatable, false);
});

// ── the server's verdicts (reduce/action-verdicts.mjs) ──────────────────────
// The client cannot see every cost reduction (Dark Aura, Float Stone, Aura Break's Energy), so
// when the server sent its verdict for this Active Pokémon the tiles follow it.

test('model: a server Retreat verdict at a reduced cost makes the tile usable with less Energy', () => {
  const oneFire = [{ type: 'Fire' }];
  const guessed = buildInspectorModel(ARCANINE, { energyTypes: oneFire });
  assert.equal(guessed.retreatUsable, false, 'the printed cost of 3 is not covered by 1 Energy');
  const m = buildInspectorModel(ARCANINE, {
    energyTypes: oneFire,
    serverVerdicts: { retreat: { allowed: true, cost: 1 }, attacks: [] },
  });
  assert.equal(m.retreatUsable, true);
  assert.deepEqual(m.retreat, ['Colorless']);
  assert.equal(m.retreatCount.needed, 1);
});

test("model: a server Retreat refusal greys the tile with the server's reason", () => {
  const m = buildInspectorModel(ARCANINE, {
    energyTypes: THREE_FIRE,
    serverVerdicts: { retreat: { allowed: false, reason: "The Defending Pokémon can't retreat.", cost: 3 }, attacks: [] },
  });
  assert.equal(m.retreatUsable, false);
  assert.match(m.retreatReason, /can't retreat/);
});

test('model: server attack verdicts decide payability, by attack index', () => {
  const m = buildInspectorModel(ARCANINE, {
    energyTypes: [],
    serverVerdicts: {
      retreat: { allowed: true, cost: 0 },
      attacks: [{ allowed: true, energy: true }, { allowed: false, reason: 'Not enough energy attached.', energy: false }],
    },
  });
  assert.equal(m.attacks[0].payable, true);
  assert.equal(m.attacks[0].usable, true);
  assert.equal(m.attacks[1].payable, false);
  assert.equal(m.attacks[1].usable, false);
});

test("model: the damage tab reads the server's damage, not the client's board read", () => {
  // Arcanine ex with 2 counters: the client parse reads 50 and a plain Bright Flame 250. The server
  // adds a Benched Ability's +20 and the Defending Pokémon's Weakness, which the client cannot see.
  const m = buildInspectorModel(ARCANINE, {
    energyTypes: THREE_FIRE,
    damageCtx: { attackerDamage: 20 },
    damagePreview: () => ({ total: 999, multiplier: 1, flat: 0, resistance: 0 }),
    serverVerdicts: {
      retreat: { allowed: true, cost: 3 },
      attacks: [
        { allowed: true, energy: true, damage: { resolved: true, base: 70, total: 140, multiplier: 2, flat: 0, resistance: 0, prevented: false } },
        { allowed: true, energy: true, damage: { resolved: false, base: 250 } },
      ],
    },
  });
  assert.equal(m.attacks[0].damageLabel, 70);
  assert.equal(m.attacks[0].readout.text, '140');
  assert.equal(m.attacks[0].readout.tone, 'weakness');
  // Unresolved on the server (a coin, a choice): the printed label, untinted.
  assert.equal(m.attacks[1].readout.text, '250');
  assert.equal(m.attacks[1].readout.tone, 'plain');
});

test('model: server verdicts are ignored off the Active Spot', () => {
  const m = buildInspectorModel(ARCANINE, {
    energyTypes: THREE_FIRE,
    zone: 'bench',
    serverVerdicts: { retreat: { allowed: true, cost: 0 }, attacks: [{ allowed: true, energy: true }] },
  });
  assert.equal(m.retreatable, false);
  assert.deepEqual(m.retreat, ARCANINE.retreatCost);
});

// ── positional abilities (design 015) ──────────────────────────────────────
// The panel is faithful to the engine by design, so once `listAbilities` became zone-aware the
// inspector has to stop offering a positional ability from the Bench. Contrast Agile above: it is
// not positional, so its bench test still expects usable.
const SLEEPY_HYPNOSIS = {
  ...CHARMANDER,
  name: 'Hypno',
  ability: {
    name: 'Sleepy Aura',
    text: "Once during your turn, if this Pokémon is in the Active Spot, you may make your opponent's Active Pokémon Asleep.",
  },
};

test('model: a positional ability is not usable from the bench (015)', () => {
  const m = buildInspectorModel(SLEEPY_HYPNOSIS, {
    energyTypes: ['Fire'],
    zone: 'bench',
  });
  assert.equal(m.ability.usable, false);
  assert.equal(m.ability.recede, true);
  assert.match(m.ability.reason, /active spot/i);
});

test('model: the same positional ability is usable from the active spot (015)', () => {
  const m = buildInspectorModel(SLEEPY_HYPNOSIS, {
    energyTypes: ['Fire'],
    zone: 'active',
  });
  assert.equal(m.ability.usable, true);
  assert.equal(m.ability.recede, false);
});

test('model: a positional ability does not dim the bench (015)', () => {
  // The card is out of position, not short of energy — dimming would report a problem that
  // does not exist, the same reasoning the bench dim rule already uses for attacks.
  const m = buildInspectorModel(SLEEPY_HYPNOSIS, {
    energyTypes: [],
    zone: 'bench',
  });
  assert.equal(m.dimLevel, 'none');
});

// ── Stadium (018) ────────────────────────────────────────────────────────────

const SAFARI_ZONE = {
  name: 'Safari Zone',
  supertype: 'Trainer',
  type: 'Stadium',
  text: 'Once per turn, search your deck for a Basic Pokémon.',
};

test('model: a Stadium gets kind stadium, not pokemon (018)', () => {
  const m = buildInspectorModel(SAFARI_ZONE);
  assert.equal(m.kind, 'stadium');
  assert.equal(m.name, 'Safari Zone');
  assert.equal(m.text, 'Once per turn, search your deck for a Basic Pokémon.');
  assert.equal(m.actionable, true);
  assert.equal(m.usable, true);
  assert.equal(m.recede, false);
  assert.equal(m.dimLevel, 'none');
  assert.ok(m.blockTopPct > 0);
});

test('model: stadium reads effect from card.effect when text is absent (018)', () => {
  const m = buildInspectorModel({
    name: 'Victory Road',
    type: 'Stadium',
    effect: 'When you play this card, draw 2 cards.',
  });
  assert.equal(m.kind, 'stadium');
  assert.equal(m.text, 'When you play this card, draw 2 cards.');
  assert.equal(m.actionable, true);
});

test('model: a once-per-turn Stadium already used recedes with a reason (018)', () => {
  const m = buildInspectorModel(SAFARI_ZONE, { stadiumUsed: true });
  assert.equal(m.usable, false);
  assert.equal(m.recede, true);
  assert.match(m.reason, /Already used/);
  assert.equal(m.interactive, false);
});

test('model: off-turn and rules-off Stadiums recede with a reason (018)', () => {
  const offTurn = buildInspectorModel(SAFARI_ZONE, { yourTurn: false });
  assert.equal(offTurn.usable, false);
  assert.match(offTurn.reason, /not your turn/);
  const rulesOff = buildInspectorModel(SAFARI_ZONE, { rulesEnabled: false });
  assert.equal(rulesOff.usable, false);
  assert.match(rulesOff.reason, /Rules mode/);
});

test('model: a continuous Stadium shows text but is never usable (018)', () => {
  const m = buildInspectorModel({
    name: 'Route 25',
    type: 'Stadium',
    text: 'Both players: Basic Pokémon have +20 HP.',
  });
  assert.equal(m.kind, 'stadium');
  assert.equal(m.actionable, false);
  assert.equal(m.usable, false);
  assert.equal(m.recede, false);
  assert.match(m.reason, /Continuous/);
});

test('model: Stadium extras render after printed attacks with merged indices', () => {
  const card = {
    name: 'Ivysaur',
    supertype: 'Pokémon',
    type: 'Grass',
    types: ['Grass'],
    hp: 100,
    stage: 'Stage 1',
    attacks: [{ name: 'Vine Whip', cost: ['Grass'], damage: 30 }],
  };
  const m = buildInspectorModel(card, {
    energyTypes: [],
    zone: 'active',
    extraAttacks: [
      { name: 'Tackle', cost: [], damage: 10, inherited: true },
      { name: 'Vine Whip', cost: ['Grass'], damage: 30, inherited: true },
    ],
  });
  // The printed attack wins the name collision; the merged index is the list
  // position the server resolves an `attackIndex` against.
  assert.deepEqual(
    m.attacks.map((a) => a.name),
    ['Vine Whip', 'Tackle']
  );
  assert.deepEqual(
    m.attacks.map((a) => a.index),
    [0, 1]
  );
  // Tackle is free, so the extra is payable even with no Energy attached.
  assert.equal(m.attacks[1].payable, true);
  assert.equal(m.attacks[1].usable, true);
  assert.equal(m.attacks[0].payable, false);
});

test('frameKeyFor: Stadiums are sorted by era from the set; unknown or missing set stays default', () => {
  const rough = { name: 'Rough Seas', supertype: 'Trainer', subtypes: ['Stadium'], set: 'xy5' };
  const setOf = (set) => frameKeyFor({ ...rough, set });
  assert.equal(setOf('xy5'), 'stadium-modern');
  assert.equal(setOf('PRC'), 'stadium-modern');
  for (const set of ['bw4', 'sm6', 'swsh2', 'sv02', 'me01']) assert.equal(setOf(set), 'stadium-modern');
  for (const set of ['gym1', 'ex7', 'dp4', 'pl2', 'hgss4', 'col1']) assert.equal(setOf(set), 'stadium-classic');
  assert.equal(setOf('ecard2'), 'stadium-ecard');
  assert.equal(setOf(null), 'default');
  assert.equal(setOf('zzz9'), 'default');
});

test('model: an XY Stadium is anchored over its printed box and stretched; default stays content-sized', () => {
  const rough = {
    name: 'Rough Seas',
    supertype: 'Trainer',
    subtypes: ['Stadium'],
    set: 'xy5',
    text: 'Heal 30.',
  };
  const xy = buildInspectorModel(rough, {});
  assert.equal(xy.kind, 'stadium');
  assert.equal(xy.blockTopPct, 60);
  assert.equal(xy.blockHeightPct, 18);
  const other = buildInspectorModel({ ...rough, set: null }, {});
  assert.equal(other.blockTopPct, 30);
  assert.equal(other.blockHeightPct, null);
});

test('model: retreat greys only when the cost is unpaid; the card is never dimmed', () => {
  const card = { ...ARCANINE, retreatCost: ['Colorless', 'Colorless', 'Colorless'] };
  // Rules mode off exposes no actions (E18), so there is no retreat to offer or grey out.
  const rulesOff = buildInspectorModel(card, { energyTypes: ['Fire'], rulesEnabled: false });
  assert.equal(rulesOff.retreatUsable, false);
  assert.equal(rulesOff.retreatRecede, false);
  const gated = buildInspectorModel(card, { energyTypes: ['Fire'] });
  assert.equal(typeof gated.retreatRecede, 'boolean');
  assert.equal(gated.retreatRecede, !gated.retreatUsable);
  const bench = buildInspectorModel(card, { energyTypes: ['Fire'], zone: 'bench' });
  assert.equal(bench.retreatRecede, false);
});

test('frameKeyFor: BW and XY Pokémon get the bottom-left Retreat frame; others do not', () => {
  const kyurem = { name: 'White Kyurem EX', supertype: 'Pokémon', set: 'bw11' };
  assert.equal(frameKeyFor(kyurem), 'pokemon-bwxy');
  assert.equal(frameKeyFor({ ...kyurem, set: 'LTR' }), 'pokemon-bwxy');
  assert.equal(frameKeyFor({ ...kyurem, set: 'xy1' }), 'pokemon-bwxy');
  assert.equal(frameKeyFor({ ...kyurem, set: 'sv02' }), 'pokemon-modern');
  assert.equal(frameKeyFor({ ...kyurem, set: null }), 'default');
});

test('model: a BW/XY frame reports a retreat corner; default reports none', () => {
  const card = { ...ARCANINE, set: 'bw11' };
  const m = buildInspectorModel(card, { energyTypes: THREE_FIRE });
  assert.ok(m.retreatCorner);
  const plain = buildInspectorModel({ ...ARCANINE, set: null }, { energyTypes: THREE_FIRE });
  assert.equal(plain.retreatCorner, null);
});

test('model: only XY M/Primal cards hang their stack from the band bottom', () => {
  const mega = { ...ARCANINE, name: 'Primal Kyogre-EX', set: 'xy5' };
  assert.equal(frameKeyFor(mega), 'pokemon-xy-mega');
  const m = buildInspectorModel(mega, { energyTypes: THREE_FIRE });
  assert.equal(m.blockBottomPct, 100 - 85);
  assert.ok(m.retreatCorner);
  const regular = buildInspectorModel({ ...ARCANINE, set: 'bw11' }, { energyTypes: THREE_FIRE });
  assert.equal(regular.blockBottomPct, null);
  const plain = buildInspectorModel({ ...ARCANINE, set: null }, { energyTypes: THREE_FIRE });
  assert.equal(plain.blockBottomPct, null);
});

test('finishFor: rarity picks the animation tier', () => {
  assert.equal(finishFor({ rarity: 'Common' }), 'plain');
  assert.equal(finishFor(null), 'plain');
  assert.equal(finishFor({ rarity: 'Rare Holo' }), 'holo');
  assert.equal(finishFor({ rarity: 'Double Rare' }), 'ultra');
  assert.equal(finishFor({ name: 'Mega Lucario ex', rarity: 'Rare' }), 'ultra');
  assert.equal(finishFor({ rarity: 'Special Illustration Rare' }), 'secret');
  assert.equal(finishFor({ rarity: 'Rare Holo ex' }), 'ultra');
});


// Design 049: extras from the server view render after the printed attacks, in the server's
// attackIndex order, labelled with where they come from.
test('049: server extras render after printed attacks with their source label', () => {
  const mew = {
    name: 'Mew ex',
    supertype: 'Pokémon',
    hp: 160,
    types: ['Psychic'],
    attacks: [{ name: 'Teleportation Burst', cost: ['Psychic'], damage: '30', text: '' }],
  };
  const m = buildInspectorModel(mew, {
    energyTypes: ['Psychic', 'Psychic'],
    extraAttacks: [
      { name: 'Great Swing', cost: ['Colorless', 'Colorless'], damage: '280', text: '', copiedFrom: 'Slaking ex' },
      { name: 'Teleportation Burst', cost: [], damage: '10', text: '', copiedFrom: 'Other Mew' },
    ],
  });
  assert.deepEqual(m.attacks.map((a) => [a.index, a.name, a.from]), [
    [0, 'Teleportation Burst', null],
    [1, 'Great Swing', 'Slaking ex'],
  ]);
});

test('049: a spent VSTAR Power / GX attack recedes with the server reason', () => {
  const card = {
    name: 'Spiritomb VSTAR',
    supertype: 'Pokémon',
    hp: 240,
    types: ['Darkness'],
    attacks: [
      { name: 'Star Requiem', cost: [], damage: '', text: "(You can't use more than 1 VSTAR Power in a game.)" },
      { name: 'Tackle-GX', cost: [], damage: '50', text: '' },
      { name: 'Slam', cost: [], damage: '30', text: '' },
    ],
  };
  const fresh = buildInspectorModel(card, { energyTypes: [], oncePerGame: { vstarUsed: false, gxUsed: false } });
  assert.deepEqual(fresh.attacks.map((a) => a.usable), [true, true, true]);
  const spent = buildInspectorModel(card, { energyTypes: [], oncePerGame: { vstarUsed: true, gxUsed: true } });
  assert.deepEqual(spent.attacks.map((a) => [a.usable, a.reason]), [
    [false, 'VSTAR Power already used this game.'],
    [false, 'Only one GX attack can be used per game.'],
    [true, null],
  ]);
});

test('I221: Misty & Lorelei re-opens a spent GX attack for a granted type only', () => {
  const card = (types) => ({
    name: 'Test-GX',
    supertype: 'Pokémon',
    hp: 200,
    types,
    attacks: [{ name: 'Tidal-GX', cost: [], damage: '50', text: '' }],
  });
  const oncePerGame = { vstarUsed: false, gxUsed: true, gxReuseTypes: ['water'] };
  assert.equal(buildInspectorModel(card(['Water']), { energyTypes: [], oncePerGame }).attacks[0].usable, true);
  assert.equal(buildInspectorModel(card(['Darkness']), { energyTypes: [], oncePerGame }).attacks[0].usable, false);
});

// ── retreat under a Benched team ability ───────────────────────────────────
// Latias ex "Skyliner" (TCGdex sv08-076): "Your Basic Pokémon in play have no Retreat Cost."
// The inspector's gate has to read the Bench, as the sidebox Retreat button does.

const { rulesState } = await import('../../../../../shared/engine/rules/rules-state.mjs');

const DREEPY = {
  name: 'Dreepy',
  supertype: 'Pokémon',
  type: 'Dragon',
  types: ['Dragon'],
  hp: 70,
  stage: 'Basic',
  retreatCost: ['Colorless'],
  attacks: [],
};
const LATIAS_EX = {
  instanceId: 2,
  name: 'Latias ex',
  supertype: 'Pokémon',
  types: ['Psychic'],
  hp: 210,
  stage: 'Basic',
  retreatCost: ['Colorless', 'Colorless'],
  ability: { name: 'Skyliner', text: 'Your Basic Pokémon in play have no Retreat Cost.' },
  attacks: [],
};

test('model: a Benched Latias ex (Skyliner) makes an unpaid Basic Active retreat usable', () => {
  const wasEnabled = rulesState.enabled;
  const wasTurnPlayer = rulesState.turnPlayer;
  rulesState.enabled = true;
  rulesState.turnPlayer = 'self';
  try {
    const bare = buildInspectorModel(DREEPY, { energyTypes: [] });
    assert.equal(bare.retreatUsable, false);
    const covered = buildInspectorModel(DREEPY, { energyTypes: [], benchCards: [LATIAS_EX] });
    assert.equal(covered.retreatUsable, true);
    assert.equal(covered.retreatRecede, false);
  } finally {
    rulesState.enabled = wasEnabled;
    rulesState.turnPlayer = wasTurnPlayer;
  }
});

test('formatWeakResist: modern ×2, older +20, resistance always a minus', () => {
  assert.equal(formatWeakResist('weakness', { type: 'Water', value: 2 }), '×2');
  assert.equal(formatWeakResist('weakness', { type: 'Water', value: 20 }), '+20');
  // parseTypeValue keeps an ASCII minus but drops a Unicode one, so both arrive here.
  assert.equal(formatWeakResist('resistance', { type: 'Fighting', value: -30 }), '−30');
  assert.equal(formatWeakResist('resistance', { type: 'Fighting', value: 30 }), '−30');
});

test('formatWeakResist: nothing printed means no modifier text', () => {
  assert.equal(formatWeakResist('weakness', null), '');
  assert.equal(formatWeakResist('resistance', undefined), '');
  assert.equal(formatWeakResist('weakness', { type: 'Water', value: 0 }), '');
  assert.equal(formatWeakResist('weakness', { type: 'Water', value: NaN }), '');
});

// Antique Plume Fossil (corpus out/pkmn-trainer-cards.json, White Flare 079): "At any time during
// your turn, you may discard this card from play." The server card carries `fossilOrigin` in play.
const PLUME_FOSSIL_IN_PLAY = {
  name: 'Antique Plume Fossil',
  supertype: 'Pokémon',
  stage: 'Basic',
  hp: 60,
  types: ['Colorless'],
  attacks: [],
  retreatCost: [],
  fossilOrigin: { supertype: 'Trainer', type: 'Item' },
};

test('fossil: a Fossil of yours in play offers Discard from play, greyed off your turn', () => {
  const bench = buildInspectorModel(PLUME_FOSSIL_IN_PLAY, { zone: 'bench', yourTurn: true, attackWindow: [] });
  assert.equal(bench.fossilDiscard?.usable, true);
  const offTurn = buildInspectorModel(PLUME_FOSSIL_IN_PLAY, { zone: 'active', yourTurn: false, attackWindow: [] });
  assert.equal(offTurn.fossilDiscard.usable, false);
  assert.equal(offTurn.fossilDiscard.recede, true);
});

test('fossil: no Discard row for an opponent’s Fossil, with rules off, or on a non-Fossil', () => {
  assert.equal(buildInspectorModel(PLUME_FOSSIL_IN_PLAY, { readOnly: true, attackWindow: [] }).fossilDiscard, null);
  assert.equal(buildInspectorModel(PLUME_FOSSIL_IN_PLAY, { rulesEnabled: false, attackWindow: [] }).fossilDiscard, null);
  const { fossilOrigin, ...plain } = PLUME_FOSSIL_IN_PLAY;
  assert.ok(fossilOrigin);
  assert.equal(buildInspectorModel(plain, { attackWindow: [] }).fossilDiscard, null);
});

// ── Distortion World (design 094): the role, not the spot, decides ─────────────────────────────
// A swapped side's Pokémon on the Bench row is an Active Pokémon (a fighter); the one in the Active
// Spot is its Benched Pokémon (the reserve). `zone` stays physical, `roleZone` is the role.

test('model: a fighter on the Bench row gets live attacks and Retreat from its own verdict (094)', () => {
  const m = buildInspectorModel(ARCANINE, {
    energyTypes: [],
    zone: 'bench',
    roleZone: 'active',
    serverVerdicts: {
      activeId: 7,
      retreat: { allowed: true, cost: 1 },
      attacks: [{ allowed: true, energy: true }, { allowed: false, reason: 'Not enough energy attached.', energy: false }],
    },
  });
  assert.equal(m.attackable, true);
  assert.equal(m.attacks[0].usable, true);
  assert.equal(m.attacks[1].usable, false);
  assert.equal(m.retreatable, true);
  assert.equal(m.retreatUsable, true);
  assert.equal(m.bench, false);
  assert.equal(m.roleZone, 'active');
});

test('model: the reserve in the Active Spot has no attacks and no Retreat (094)', () => {
  const m = buildInspectorModel(ARCANINE, {
    energyTypes: THREE_FIRE,
    zone: 'active',
    roleZone: 'bench',
    serverVerdicts: {
      activeId: 3,
      retreat: { allowed: false, reason: "A Benched Pokémon can't retreat.", cost: 3 },
      attacks: [{ allowed: false, reason: "A Benched Pokémon can't attack.", energy: true }, { allowed: false, reason: "A Benched Pokémon can't attack.", energy: true }],
    },
  });
  assert.equal(m.attackable, false);
  assert.ok(m.attacks.every((attack) => !attack.usable));
  assert.equal(m.retreatable, false);
  assert.equal(m.bench, true);
  assert.equal(m.dimLevel, 'none');
});

test('model: the reserve may use an attack the server allows from the Bench (R15, Alakazam ex Paldean Fates 215)', () => {
  // Alakazam ex, Paldean Fates 215 — Dimensional Hand: "This attack can be used even if this Pokémon is on the Bench."
  const alakazam = {
    name: 'Alakazam ex',
    supertype: 'Pokémon',
    types: ['Psychic'],
    hp: 310,
    attacks: [{ name: 'Mind Jack', cost: ['Psychic'], damage: '90+', text: '' }, { name: 'Dimensional Hand', cost: ['Psychic', 'Psychic'], damage: 120, text: 'This attack can be used even if this Pokémon is on the Bench.' }],
  };
  const m = buildInspectorModel(alakazam, {
    energyTypes: ['Psychic', 'Psychic'],
    zone: 'active',
    roleZone: 'bench',
    serverVerdicts: {
      activeId: 3,
      retreat: { allowed: false, reason: "A Benched Pokémon can't retreat.", cost: 0 },
      attacks: [{ allowed: false, reason: "A Benched Pokémon can't attack.", energy: true }, { allowed: true, energy: true }],
    },
  });
  assert.equal(m.attacks[0].usable, false);
  assert.equal(m.attacks[1].usable, true);
  assert.equal(m.bench, false, 'a usable attack lifts the Bench stamp');
  assert.equal(m.retreatable, false);
});

test('model: on a normal Bench no verdict means no attack is usable', () => {
  const m = buildInspectorModel(ARCANINE, { energyTypes: THREE_FIRE, zone: 'bench' });
  assert.ok(m.attacks.every((attack) => !attack.usable));
  assert.equal(m.roleZone, 'bench');
  assert.equal(m.bench, true);
});

test('model: a normal Bench lights the one attack the server allows from there (Hisuian Zorua Trick, customhb-749)', () => {
  const zorua = {
    name: 'Hisuian Zorua',
    supertype: 'Pokémon',
    types: ['Psychic'],
    hp: 60,
    attacks: [
      {
        name: 'Trick',
        cost: [],
        damage: 0,
        text: "Switch your opponent's Pokémon Tool card with this Pokémon's attached Pokémon Tool card. This attack can be used even if this Pokémon is on the Bench.",
      },
    ],
  };
  const m = buildInspectorModel(zorua, {
    energyTypes: [],
    zone: 'bench',
    serverVerdicts: { attacks: [{ allowed: true, energy: true }], activeId: 5 },
  });
  assert.equal(m.attacks[0].usable, true);
  assert.equal(m.bench, false, 'a usable attack lifts the Bench stamp');
  assert.equal(m.retreatable, false);
});

test('model: a normal Bench keeps an attack the server refuses inert', () => {
  const m = buildInspectorModel(ARCANINE, {
    energyTypes: THREE_FIRE,
    zone: 'bench',
    serverVerdicts: {
      attacks: [{ allowed: false, reason: "A Benched Pokémon can't attack.", energy: true }, { allowed: false, reason: "A Benched Pokémon can't attack.", energy: true }],
    },
  });
  assert.ok(m.attacks.every((attack) => !attack.usable));
});
