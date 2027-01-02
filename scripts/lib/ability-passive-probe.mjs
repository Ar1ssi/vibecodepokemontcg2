// Passive "behave" probes (design 034 slice 7b). A passive ability has nothing for useAbility to
// run, so the behaviour gate cannot watch the board change. Instead it asks the engine's own
// passive readers — the ones reduce.mjs and the effect modules consult at their rule sites — the
// same questions twice on one board: once with the ability printed on the holder, once with it
// stripped. Any answer that differs is a reader consuming the text. The probe is a lower bound:
// a condition the probe board does not meet (a named Stadium, a Pokémon ex Active) reads as
// unconsumed, never the other way round.
import { createCard, isPokemon } from '../../shared/engine/cards.mjs';
import { addCondition } from '../../shared/engine/rules/special-conditions.mjs';
import {
  abilityDamageBonus,
  abilityDamageMultiplier,
  abilityDamageReduction,
  abilityDamagePrevention,
  abilityLegacyDamageModifiers,
  abilityPreventsAttackEffects,
  abilityPreventsCardEffects,
  abilityPreventsCardEffectsOnPlayer,
  abilityHandDiscardProtector,
  abilityWeaknessOverride,
  abilityLostZoneKnockouts,
  abilityPrizeOnOwnKo,
  abilityTrainersToLostZone,
  abilityBenchShield,
  stadiumEffectsPrevented,
  abilityHpBonus,
  abilityPrizeModify,
  abilityRetreatCost,
  abilityNoRetreatCost,
  abilityAttackCostDiscount,
  abilityIgnoresDefenderEffects,
  abilityExtraTypes,
  abilityEnergyMultiplier,
  isAbilitySuppressed,
  abilityPlayLocks,
  abilityEvolveLock,
  abilityRetreatLock,
  abilityCounterMoveLock,
  abilityGuardsActiveEnergy,
  abilitySupporterLimit,
  abilityTurnNotEnd,
  abilityForcesOpponentTails,
  abilityAttackFlipGate,
  abilityVictoryStar,
  abilitySetupActive,
  abilityPrizeToBench,
  abilityStatusImmune,
  abilityEvolvePermission,
  abilitySummonRestricted,
  abilityFirstTurnAttack,
  abilityExtraAttack,
  abilityIgnoresDefenderAbilities,
  abilityIgnoresAttackerBoosts,
  abilityFlipPreventsAttackDamage,
  abilityDisguiseHolds,
  stadiumEffectsNegated,
  abilityKoDiscardsOpponentHand,
  abilityKoConfusesAttacker,
  abilityEnergyAttachCounters,
  abilityHealLocked,
  abilitySleepLock,
  abilityEnergyAttackerShield,
  abilityDamagedReturnsAttackerEnergy,
  abilityDamagedDiscardsAttackerDeck,
  abilityPrizesToLostZone,
  abilityPoisonHeal,
  benchLimitOfSide,
  abilityKoDeniesPrizes,
  abilityKoCountersOnOpponentActive,
  abilityAttackStatuses,
  abilityEvolveEnergySearch,
  abilityFreezesActives,
  perfectPreparationClauses,
} from '../../shared/engine/rules/ability-combat.mjs';
import {
  inPlayEntries,
  parseCheckupAbilities,
  parseOnOpponentEvolveAbilities,
  parseEndOfTurnAbilities,
  parseEndOfTurnHealAbilities,
  parseOnDamageAbilities,
  parseOnDamageStatus,
  parseOnEnergyAttachAbilities,
  parseAttachBenchSearch,
  parseAttachSelfDraw,
  parseOnKoAbilities,
  parseBetweenTurnsAbilities,
  parseSleepRecoveryLocks,
  sleepRecoveryBlocked,
  parseOpponentTurnStartDraws,
  parseOwnTurnStartDraws,
  parseConditionTurnStartDraws,
  parseOnDamageDraw,
  turnStartDrawSkipped,
  parseSupporterPlayDraws,
  parseAttackedLastTurnBurns,
  parseEndOfOpponentTurnShuffles,
  parseKoMoveAttached,
  parseOpponentSwitchDamage,
} from '../../shared/engine/rules/ability-triggers.mjs';
import {
  parseToolCap,
  preventsToolEffects,
  parseUnlimitedHandEnergyAcceleration,
  costDiscountRead,
  teamNoRetreatCostForActive,
  parseAttackInheritance,
} from '../../shared/engine/rules/ability-executors.mjs';
import { parseAttackBorrowAbility } from '../../shared/engine/rules/attack-copy.mjs';
import { combinedToolRetreatCost, evaluateToolKoPrevention } from '../../shared/engine/rules/tool-combat.mjs';
import { evolvedView } from '../../shared/engine/pokemon-in-play.mjs';
import { afterYouAttackStepsOf } from '../../shared/engine/reduce/attack-steps.mjs';
import { readsTrace } from '../../shared/engine/reduce/turn.mjs';
import { settleHandToBenchDraws, settleHealDraws, settleUltraBeastEntryDraws } from '../../shared/engine/reduce/knockout.mjs';
import { comesIntoPlayDrawCount } from '../../shared/engine/effects/ability.mjs';
import { TYPE_LETTER } from '../../shared/engine/rules/tool-combat.mjs';
import { buildState, mon } from './oracle-harness.mjs';

// One of each basic Energy, attached from the hand to the holder (energy-attach triggers).
const BASIC_ENERGY_NAMES = ['Grass', 'Fire', 'Water', 'Lightning', 'Psychic', 'Fighting', 'Darkness', 'Metal'].map(
  (type) => `${type} Energy`
);
const PROBE_ENERGY_TYPES = ['Grass', 'Fire', 'Water', 'Lightning', 'Psychic', 'Fighting', 'Darkness', 'Metal', 'Fairy'];
const CONDITIONS = ['asleep', 'burned', 'confused', 'paralyzed', 'poisoned'];

const roots = (cards) => (cards || []).filter((c) => !c.attachedTo);

/** The reduce.mjs `abilitySideContext` shape for `pid`, plus the target's position. */
function sideContext(state, pid) {
  const own = state.players[pid].zones;
  const other = state.players[pid === 'p1' ? 'p2' : 'p1'].zones;
  return {
    sideCards: [...own.active, ...own.bench],
    opponentSideCards: [...other.active, ...other.bench],
    sideActive: own.active,
    sideBench: own.bench,
    opponentActive: other.active,
    opponentBench: other.bench,
    turnNumber: state.turn.number,
    // The Prize counts reduce.mjs's attack context carries (Kingambit reads the opponent's).
    ownPrizesLeft: own.prizes.length,
    opponentPrizesLeft: other.prizes.length,
  };
}

// `root` fixes the position; the reader may be handed the evolved view of it.
const at = (ctx, root) => {
  const isActive = ctx.sideActive.includes(root);
  return { ...ctx, isActive, zone: isActive ? 'active' : 'bench' };
};

// The engine hands readers the evolved view (reduce.mjs inPlayView) of the Pokémon it asks
// about; on a flat board that is the root itself.
const viewOf = (zoneCards, root) => evolvedView(zoneCards, root);

// Cards a play or evolve lock can name. Fixed ids above the harness's so both boards match.
function playedCards() {
  const card = (instanceId, props) => createCard({ instanceId, ...props });
  const trainerCard = (instanceId, name, subtypes) =>
    card(instanceId, { name, supertype: 'Trainer', subtypes, type: subtypes[subtypes.length - 1] });
  return [
    trainerCard(9001, 'Probe Item', ['Item']),
    trainerCard(9002, 'Probe Supporter', ['Supporter']),
    trainerCard(9003, 'Probe Stadium', ['Stadium']),
    trainerCard(9004, 'Probe Tool', ['Pokémon Tool']),
    trainerCard(9005, 'Probe ACE', ['Item', 'ACE SPEC']),
    card(9006, { name: 'Probe Special Energy', supertype: 'Energy', subtypes: ['Special'], type: 'Energy' }),
    mon('Probe Basic', { instanceId: 9007 }),
    mon('Probe Ability Mon', {
      instanceId: 9008,
      abilities: [{ name: 'Probe Power', type: 'Ability', text: 'Once during your turn, you may draw a card.' }],
    }),
    mon('Probe Evolution', { instanceId: 9009, stage: 'Stage 1', subtypes: ['Stage 1'], evolvesFrom: 'p2Active' }),
  ];
}

// Stable text for a reader's answer: cards collapse to their instance id, so an answer that
// merely echoes the holder (which differs only by its printed ability) is not a read.
function answerKey(value) {
  return JSON.stringify(value ?? null, (_, v) =>
    v && typeof v === 'object' && 'instanceId' in v && 'supertype' in v ? `#${v.instanceId}` : v
  );
}

// "If you have Volbeat in play" / "If you have Simisage, Simisear, and Simipour in play": the
// Pokémon a condition names, so the probe board can have them on the Bench.
export function namedPartners(text) {
  const list = String(text).match(/[Ii]f you have ((?:[A-Z][\w'’.-]*(?: [A-Z][\w'’.-]*)*(?:, | and |, and )?)+) in play/)?.[1];
  return list ? list.split(/, and |, | and /).map((n) => n.trim()).filter(Boolean) : [];
}

/**
 * The probe board: `holder()` is p1's Active or first Benched Pokémon; named partners replace
 * p1's other Benched Pokémon; a `bare` holder has nothing attached and no damage (for "if this
 * Pokémon has no Energy attached" / "has full HP" conditions).
 */
function probeBoard(holder, zone, { bare, partners, stacked }) {
  const state = buildState(holder, zone);
  const z = state.players.p1.zones;
  const holderCard = [...z.active, ...z.bench].find(
    (c) => !c.attachedTo && c.name !== 'p1Active' && !/^p1Bench/.test(c.name)
  );
  // A `stacked` holder is an Evolution on top of an ability-less Basic of the same name, as in
  // play: the root keeps the position and damage, the top card carries the printed Ability.
  // Readers that look at the root instead of its evolved view lose the text here (evolved
  // Serperior ex Regal Cheer from the Bench, an evolved Gothitelle's Item lock).
  if (stacked && holderCard) {
    const top = createCard({
      ...holderCard,
      instanceId: 9100,
      stage: 'Stage 1',
      subtypes: ['Stage 1'],
      evolvesFrom: holderCard.name,
      attachedTo: holderCard.instanceId,
    });
    holderCard.abilities = [];
    z[zone].push(top);
  }
  const others = z.bench.filter((c) => !c.attachedTo && c !== holderCard);
  partners.forEach((name, i) => {
    if (others[i]) others[i].name = name;
  });
  // An opponent worth reacting to: a V (Rapid Strike), a VMAX and a GX on the Bench, and two
  // Prizes taken, so "if your opponent has any Pokémon V …" / "for each …" clauses can hold.
  const oppBench = state.players.p2.zones.bench.filter((c) => !c.attachedTo);
  const oppKinds = [['Basic', 'V', 'Rapid Strike'], ['VMAX'], ['Basic', 'GX']];
  oppBench.forEach((c, i) => {
    if (oppKinds[i]) c.subtypes = oppKinds[i];
  });
  state.players.p2.zones.prizes.splice(0, 2);
  // A Special Energy on the holder, for "if this Pokémon has any Special Energy attached" (Tyrantrum
  // Tyrannically Gutsy): the basics every probe Pokémon carries do not meet it.
  if (!bare && holderCard) {
    z[zone].push(
      createCard({
        instanceId: 9400,
        name: 'Probe Special Energy',
        supertype: 'Energy',
        subtypes: ['Special'],
        type: 'Energy',
        attachedTo: holderCard.instanceId,
      })
    );
  }
  if (bare && holderCard) {
    holderCard.damage = 0;
    for (const zoneName of ['active', 'bench']) {
      z[zoneName] = z[zoneName].filter((c) => c.attachedTo !== holderCard.instanceId);
    }
  }
  return { state, holderCard };
}

// I219 card-effect shields: each own Pokémon, plus a probe Benched Basic Pokémon V of the
// {W}/{Y}/{P} types with a {P} Energy attached (the team shields name Benched Basic, Benched V,
// {W}, {Y} and {P}-Energy Pokémon), asked with the opponent at 2 Prizes (Thievul).
const CARD_EFFECT_SOURCES = ['Item', 'Supporter', 'Ability', 'Stadium'];

function cardShieldAnswers(ask, p1) {
  const defender = mon('Probe Shielded V', {
    instanceId: 9200,
    subtypes: ['Basic', 'V'],
    types: ['Water', 'Fairy', 'Psychic'],
  });
  const energy = createCard({
    instanceId: 9201,
    name: 'Basic Psychic Energy',
    supertype: 'Energy',
    subtypes: ['Basic'],
    types: ['Psychic'],
    attachedTo: 9200,
  });
  const ctx = {
    ...p1,
    sideCards: [...p1.sideCards, defender, energy],
    sideBench: [...p1.sideBench, defender, energy],
    opponentPrizesLeft: 2,
  };
  for (const source of CARD_EFFECT_SOURCES) {
    ask(`cardEffectShield:${source}:probeDefender`, () => abilityPreventsCardEffects(defender, source, ctx));
    ask(`playerShield:${source}`, () => abilityPreventsCardEffectsOnPlayer(source, ctx));
  }
}

/**
 * Every probe question, answered on each probe board (see `probeBoard`). Returns
 * `{ '<board>:<reader>:<case>': answerKey | 'THROW' }`.
 */
function probeAnswers(holder, { turnTrainerName, partners }) {
  const answers = {};
  const boards = [
    ['active', false, false],
    ['bench', false, false],
    ['active', true, false],
    ['bench', true, false],
    ['active', false, true],
    ['bench', false, true],
  ];
  for (const [zone, bare, stacked] of boards) {
    const board = `${stacked ? 'stack-' : ''}${zone}${bare ? '-bare' : ''}`;
    const { state, holderCard: holderRoot } = probeBoard(holder, zone, { bare, partners, stacked });
    const p1 = sideContext(state, 'p1');
    const p2 = sideContext(state, 'p2');
    const own = roots(p1.sideCards);
    const opp = roots(p2.sideCards);
    const [p1Active] = roots(p1.sideActive);
    const [p2Active] = roots(p2.sideActive);
    const holderCard = holderRoot && viewOf(p1.sideCards, holderRoot);
    // Suppression is only visible on a card that has an Ability of its own.
    p2Active.abilities = [{ name: 'Probe Power', type: 'Ability', text: 'Once during your turn, you may draw a card.' }];
    const played = playedCards();
    const ask = (label, fn) => {
      try {
        answers[`${board}:${label}`] = answerKey(fn());
      } catch {
        answers[`${board}:${label}`] = 'THROW';
      }
    };

    cardShieldAnswers(ask, p1);
    for (const root of own) {
      const ctx = at(p1, root);
      const card = viewOf(p1.sideCards, root);
      ask(`damageBonus:${card.name}`, () => abilityDamageBonus(card, p2Active, ctx));
      // Zweilous Hostility: "If your opponent's Active Pokémon has a Special Condition".
      ask(`damageBonus:defenderStatus:${card.name}`, () =>
        abilityDamageBonus(card, { ...p2Active, specialCondition: 'Asleep' }, ctx)
      );
      // Hisuian Overqwil Merciless: "If your opponent's Active Pokémon is Poisoned, … double damage to it".
      ask(`damageMultiplier:poisoned:${card.name}`, () =>
        abilityDamageMultiplier(card, { ...p2Active, specialCondition: 'Poisoned' }, ctx)
      );
      // Scizor GX Danger Perception: "If this Pokémon's remaining HP is 70 or less, …" needs a nearly KO'd holder.
      ask(`damageBonusLowHp:${card.name}`, () => abilityDamageBonus({ ...card, damage: Math.max(0, (card.hp || 0) - 10) }, p2Active, ctx));
      // Hisuian Zorua Crafty: Tools on the holder's stack have no effect on it.
      ask(`toolEffectsPrevented:${card.name}`, () => preventsToolEffects(card, ctx.sideCards));
      // Hisuian Sneasel Tipped Claws / Fezandipiti Toxic Chain: the holder's attacks add a status.
      ask(`attackStatuses:${card.name}`, () => abilityAttackStatuses(card, ctx));
      // Tyranitar GX Lost Out: the holder's Knock Outs go to the Lost Zone.
      ask(`lostZoneKnockouts:${card.name}`, () => abilityLostZoneKnockouts(card, ctx));
      // Hydreigon ex Greedy Eater: the holder's own Knock Outs pay more Prize cards (knockout.mjs).
      ask(`prizeOnOwnKo:${card.name}`, () => abilityPrizeOnOwnKo(card, ctx));
      // Tyranitar GX Lost Out (customhb): played Trainers go to the Lost Zone.
      ask(`trainersToLostZone:${card.name}`, () => abilityTrainersToLostZone(card, ctx));
      // Aggron Iron Armor: "your Benched Pokémon take no damage" (attack-damage.mjs bench shield).
      ask(`benchShield:${card.name}`, () => abilityBenchShield(card, ctx));
      ask(`damageReduction:${card.name}`, () => abilityDamageReduction(card, p2Active, ctx));
      // Bastiodon Primal Fortress (customcheck-003): "…from your opponent's Pokémon ex" needs an ex attacker.
      const exAttacker = { ...p2Active, name: 'Probe Pokémon ex', subtypes: ['Basic', 'ex'] };
      ask(`damageReduction:ex:${card.name}`, () => abilityDamageReduction(card, exAttacker, ctx));
      ask(`damagePrevention:${card.name}`, () => abilityDamagePrevention(card, p2Active, ctx));
      // WotC after-W/R modifiers; Unown D/M/N name the attacker's type.
      for (const type of [null, 'Darkness', 'Metal', 'Colorless']) {
        const attacker = type ? { ...p2Active, types: [type] } : p2Active;
        ask(`legacyDamage:${type || 'any'}:${card.name}`, () => abilityLegacyDamageModifiers(card, attacker, ctx));
      }
      ask(`effectPrevention:${card.name}`, () => abilityPreventsAttackEffects(card, p2Active, ctx));
      for (const source of CARD_EFFECT_SOURCES) {
        ask(`cardEffectShield:${source}:${card.name}`, () => abilityPreventsCardEffects(card, source, ctx));
      }
      ask(`handDiscardProtector:${card.name}`, () => abilityHandDiscardProtector(card, ctx));
      ask(`weakness:${card.name}`, () => abilityWeaknessOverride(card, ctx));
      // Jirachi GX Psychic Zone: "Don't apply Psychic Weakness …" needs a defender with that Weakness.
      ask(`weaknessPsychic:${card.name}`, () =>
        abilityWeaknessOverride({ ...card, weakness: { type: 'Psychic', value: '×2' }, weaknesses: [{ type: 'Psychic', value: '×2' }] }, ctx)
      );
      ask(`hp:${card.name}`, () => abilityHpBonus(card, { ...ctx, holderZone: ctx.isActive ? 'active' : 'bench' }));
      ask(`prize:${card.name}`, () => abilityPrizeModify(card, ctx));
      // Mega Gengar ex Shadowy Concealment: "Knocked Out by damage from an attack from your opponent's Rule Box Pokémon".
      ask(`prize:ruleBoxAttacker:${card.name}`, () =>
        abilityPrizeModify(card, { ...ctx, attackerIsEx: true, attackerIsRuleBox: true })
      );
      ask(`retreat:${card.name}`, () => abilityRetreatCost(card, ctx));
      // Wimpod Punk Out: "If your opponent has any Rule Box Pokémon in play, this Pokémon has no Retreat Cost."
      ask(`noRetreatCost:${card.name}`, () => abilityNoRetreatCost(card, ctx));
      ask(`costDiscount:${card.name}`, () => abilityAttackCostDiscount(card, ctx));
      ask(`extraTypes:${card.name}`, () => abilityExtraTypes(card, ctx));
      ask(`suppressed:${card.name}`, () => isAbilitySuppressed(card, ctx));
      const zoneCards = ctx.isActive ? p1.sideActive : p1.sideBench;
      ask(`ownRetreat:${card.name}`, () => combinedToolRetreatCost(2, card, zoneCards));
      ask(`koPrevention:${card.name}`, () =>
        evaluateToolKoPrevention(card, zoneCards, {
          currentDamage: card.damage || 0,
          incomingDamage: 1000,
          baseHp: card.hp,
          inHp: true,
          // Coin KO-prevention only applies on heads (design 038 I146); a heads flip shows the read.
          flipCoin: () => 'heads',
        })
      );
    }
    for (const root of opp) {
      const ctx = at(p2, root);
      const card = viewOf(p2.sideCards, root);
      ask(`opp:damageBonus:${card.name}`, () => abilityDamageBonus(card, p1Active, ctx));
      ask(`opp:damageReduction:${card.name}`, () => abilityDamageReduction(card, p1Active, ctx));
      ask(`opp:damagePrevention:${card.name}`, () => abilityDamagePrevention(card, p1Active, ctx));
      ask(`opp:weakness:${card.name}`, () => abilityWeaknessOverride(card, ctx));
      ask(`opp:hp:${card.name}`, () => abilityHpBonus(card, ctx));
      ask(`opp:prize:${card.name}`, () => abilityPrizeModify(card, ctx));
      ask(`opp:retreat:${card.name}`, () => abilityRetreatCost(card, ctx));
      ask(`opp:suppressed:${card.name}`, () => isAbilitySuppressed(card, ctx));
      // Toxic Gas ignores only Pokémon Powers, which the probe Ability above is not.
      const powerHolder = { ...card, abilities: [{ name: 'Probe Power', type: 'Pokémon Power', text: 'Once during your turn, you may draw a card.' }] };
      ask(`opp:suppressedPower:${card.name}`, () => isAbilitySuppressed(powerHolder, ctx));
    }
    for (const [side, ctx] of [['p1', p1], ['p2', p2]]) {
      for (const card of played) ask(`playLock:${side}:${card.name}`, () => abilityPlayLocks(card, ctx));
      ask(`evolveLock:${side}`, () => abilityEvolveLock(played[8], ctx));
      ask(`retreatLock:${side}`, () => abilityRetreatLock(roots(ctx.sideActive)[0], at(ctx, roots(ctx.sideActive)[0])));
      // Mega Gallade ex Duelist: "neither Active Pokémon ex can retreat" needs an ex Active.
      ask(`retreatLock:ex:${side}`, () => {
        const exActive = { ...roots(ctx.sideActive)[0], subtypes: ['Basic', 'ex'] };
        return abilityRetreatLock(exActive, at(ctx, roots(ctx.sideActive)[0]));
      });
      ask(`attackFlipGate:${side}`, () => abilityAttackFlipGate(roots(ctx.opponentActive)[0], ctx));
      ask(`forcesTails:${side}`, () => abilityForcesOpponentTails(ctx));
      ask(`victoryStar:${side}`, () => abilityVictoryStar(ctx));
      ask(`supporterLimit:${side}`, () => abilitySupporterLimit(ctx));
      ask(`turnNotEnd:${side}`, () => abilityTurnNotEnd({ name: turnTrainerName || 'Probe Supporter' }, ctx));
      // As reduce.mjs retreat cost passes it: evolved views, and the Active's zone for its Energy.
      ask(`noRetreatForActive:${side}`, () =>
        teamNoRetreatCostForActive(
          viewOf(ctx.sideActive, roots(ctx.sideActive)[0]),
          roots(ctx.sideBench).map((root) => viewOf(ctx.sideBench, root)),
          ctx.sideActive
        )
      );
      // "All of your Pokémon that have {Y} Energy attached have no Retreat Cost": the Active
      // carrying one Energy of the type (Clefable ex Lunar Zone, Archaludon Metal Bridge).
      for (const type of PROBE_ENERGY_TYPES) {
        ask(`noRetreatForActive:${side}:${type}`, () => {
          const active = roots(ctx.sideActive)[0];
          const attached = createCard({
            instanceId: 9400,
            name: `Basic ${type} Energy`,
            supertype: 'Energy',
            subtypes: ['Basic'],
            types: [type],
            energyType: type,
            attachedTo: active.instanceId,
          });
          return teamNoRetreatCostForActive(
            viewOf(ctx.sideActive, active),
            roots(ctx.sideBench).map((root) => viewOf(ctx.sideBench, root)),
            [...ctx.sideActive, attached]
          );
        });
      }
    }
    ask('counterMoveLock', () => abilityCounterMoveLock(p1));
    // Blissey Happiness Protector: the holder's side guards its Active's Energy from the opponent.
    ask('activeEnergyGuard', () => abilityGuardsActiveEnergy(p1));
    // Glimmora ex Dust Field: p1's holder caps the Bench p2 may have.
    ask('benchLimit', () => benchLimitOfSide(p2));
    // Customhb passives: each reader sees a board that can show it (a Dragon / Metal / EX
    // opponent, a same-named Bench, the holder as the attacker or the Knocked Out).
    ask('sleepLock', () => abilitySleepLock(p1));
    ask('healLocked:p2Active', () => abilityHealLocked(p2Active, p2));
    for (const root of own) {
      const ctx = at(p1, root);
      const card = viewOf(p1.sideCards, root);
      ask(`ignoresDefenderAbilities:${card.name}`, () => abilityIgnoresDefenderAbilities(card, ctx));
      ask(`energyAttackerShield:${card.name}`, () => abilityEnergyAttackerShield(card, ['water'], ctx));
      // Mega Zeraora ex Volt Absorb: the same shield keyed on the attacker's own type.
      ask(`typeAttackerShield:${card.name}`, () =>
        abilityEnergyAttackerShield(card, [], ctx, PROBE_ENERGY_TYPES.map((t) => t.toLowerCase()))
      );
      ask(`flipPreventsDamage:${card.name}`, () => abilityFlipPreventsAttackDamage(card, ctx));
      ask(`disguise:${card.name}`, () => abilityDisguiseHolds(card, ctx));
      // Fezandipiti Adrena-Pheromone: the flip needs a {D} Energy on the holder.
      for (const type of PROBE_ENERGY_TYPES) {
        const attached = createCard({
          instanceId: 9401,
          name: `Basic ${type} Energy`,
          supertype: 'Energy',
          subtypes: ['Basic'],
          types: [type],
          energyType: type,
          attachedTo: card.instanceId,
        });
        ask(`flipPreventsDamage:${type}:${card.name}`, () =>
          abilityFlipPreventsAttackDamage(card, { ...ctx, sideCards: [...ctx.sideCards, attached] })
        );
      }
      // Barbaracle Lost Block: the holder's side makes the opponent's Prizes go to the Lost Zone.
      ask(`prizesToLostZone:${card.name}`, () => abilityPrizesToLostZone(card, ctx));
      // Cramorant Lost Provisions: the Lost Zone holds enough cards.
      ask(`costDiscount:lostZone:${card.name}`, () => abilityAttackCostDiscount(card, { ...ctx, ownLostZoneCount: 10 }));
      // Mimikyu Safeguard / Decidueye Deep Forest Camo: a rule-box attacker (ex, V, GX, VMAX).
      for (const subtypes of [['Basic', 'ex'], ['Basic', 'V'], ['Basic', 'GX'], ['VMAX']]) {
        ask(`damagePrevention:${subtypes.join('+')}:${card.name}`, () =>
          abilityDamagePrevention(card, { ...p2Active, subtypes }, ctx)
        );
      }
      ask(`koDiscardsHand:${card.name}`, () => abilityKoDiscardsOpponentHand(card, ctx));
      ask(`koConfuses:${card.name}`, () => abilityKoConfusesAttacker(card, ctx));
      ask(`energyAttachCounters:${card.name}`, () => abilityEnergyAttachCounters(card, ctx));
      ask(`ignoresAttackerBoosts:${card.name}`, () => abilityIgnoresAttackerBoosts(card, ctx));
      // Magnemite Sparkling Induction: same-named Pokémon on the Bench.
      // The holder prices its own cost (combinedToolRetreatCost), never abilityRetreatCost.
      const twins = ctx.sideBench.filter((c) => !c.attachedTo).map((c) => ({ ...c, name: card.name }));
      ask(`ownRetreat:twinBench:${card.name}`, () =>
        combinedToolRetreatCost(2, card, ctx.isActive ? p1.sideActive : p1.sideBench, { benchCards: twins, isActive: ctx.isActive })
      );
      // Metang Dual Joining: "for each Beldum on your Bench" names another Pokémon.
      const beldums = ctx.sideBench.filter((c) => !c.attachedTo).map((c) => ({ ...c, name: 'Beldum' }));
      ask(`ownRetreat:namedBench:${card.name}`, () =>
        combinedToolRetreatCost(2, card, ctx.isActive ? p1.sideActive : p1.sideBench, { benchCards: beldums, isActive: ctx.isActive })
      );
      // Bastiodon Ancient Bulwark: an attacker with 2 or less Energy (the probe Active has 8).
      const lowEnergyCtx = { ...ctx, opponentSideCards: p2.sideCards.filter((c) => c.attachedTo !== p2Active.instanceId) };
      ask(`damagePrevention:lowEnergyAttacker:${card.name}`, () => abilityDamagePrevention(card, p2Active, lowEnergyCtx));
      // Bastiodon Primal Fortress: a Pokémon V attacker.
      ask(`damageReduction:vAttacker:${card.name}`, () =>
        abilityDamageReduction(card, { ...p2Active, subtypes: ['Basic', 'V'] }, ctx)
      );
      // Carracosta Primal Knowledge: the opponent's Active is an Evolution Pokémon.
      ask(`damageBonus:evolvedDefender:${card.name}`, () =>
        abilityDamageBonus(card, { ...p2Active, stage: 'Stage 1', subtypes: ['Stage 1'], evolvesFrom: 'p2Basic' }, ctx)
      );
      // Ninetales Luminous Barrier: a Pokémon-EX attacker.
      ask(`effectPrevention:exAttacker:${card.name}`, () =>
        abilityPreventsAttackEffects(card, { ...p2Active, subtypes: ['Basic', 'EX'] }, ctx)
      );
    }
    for (const root of opp) {
      const ctx = at(p2, root);
      const card = viewOf(p2.sideCards, root);
      // Klefki Fairy Lock: the opponent's {N} Pokémon is the defender.
      ask(`opp:weakness:dragon:${card.name}`, () => abilityWeaknessOverride({ ...card, types: ['Dragon'] }, ctx));
      // Magnezone Magnetic Pull: the opponent's {M} Active cannot retreat.
      ask(`opp:retreatLock:metal:${card.name}`, () => abilityRetreatLock({ ...card, types: ['Metal'] }, ctx));
    }
    ask('energyMultiplier', () => abilityEnergyMultiplier(p1.sideCards));
    ask('stadiumNegated', () => stadiumEffectsNegated(state));
    ask('checkup', () => parseCheckupAbilities(inPlayEntries(state), p1));
    ask('onOpponentEvolve', () => parseOnOpponentEvolveAbilities(inPlayEntries(state), p1));
    ask('endOfTurn', () => parseEndOfTurnAbilities(inPlayEntries(state), p1));
    ask('endOfTurnHeal', () => parseEndOfTurnHealAbilities(inPlayEntries(state), p1));
    ask('onKo', () => parseOnKoAbilities(inPlayEntries(state), p1));
    ask('betweenTurns', () => parseBetweenTurnsAbilities(inPlayEntries(state), p1));
    ask('startOfOpponentTurnDraw', () => parseOpponentTurnStartDraws(inPlayEntries(state), p1));
    ask('startOfOwnTurnDraw', () => parseOwnTurnStartDraws(inPlayEntries(state), p1, 'p1'));
    // Haunter Haunt: the opponent's Active Pokémon is affected by a Special Condition as the turn starts.
    ask('startOfTurnConditionDraw', () =>
      parseConditionTurnStartDraws(
        inPlayEntries(state).map((e) =>
          e.playerId === 'p2' && e.zone === 'active' ? { ...e, card: { ...e.card, specialCondition: 'Asleep' } } : e
        ),
        p1,
        'p1'
      )
    );
    // Litwick Waxy: the opponent's Active is a Rule Box Pokémon as their turn starts.
    ask('turnStartDrawSkipped', () => {
      const ruleBoxed = (c) => ({ ...c, subtypes: [...(c.subtypes || []), 'ex'] });
      const entries = inPlayEntries(state).map((e) =>
        e.playerId === 'p2' && e.zone === 'active' ? { ...e, card: ruleBoxed(e.card), view: ruleBoxed(e.view || e.card) } : e
      );
      return turnStartDrawSkipped(entries, p2, 'p2');
    });
    ask('onSupporterPlay', () => parseSupporterPlayDraws(inPlayEntries(state), p1, 'p1'));
    // The opponent's Active was switched in: the holders on the other side read it.
    ask('opponentSwitched', () => parseOpponentSwitchDamage(inPlayEntries(state), p1, 'p2'));
    // Wishiwashi Scatter: a damaged holder reads at the end of the opponent's turn.
    ask('endOfOpponentTurnShuffle', () =>
      parseEndOfOpponentTurnShuffles(
        inPlayEntries(state).map((entry) =>
          entry.card === holderRoot ? { ...entry, card: { ...entry.card, damage: 10 } } : entry
        ),
        p1
      )
    );
    // Damaged by an attack on the opponent's last turn (attackDamageTaken on the holder root).
    const attackedLastTurn = { turn: state.turn.number - 1, amount: 10 };
    ask('attackedLastTurn', () =>
      parseAttackedLastTurnBurns(
        inPlayEntries(state).map((entry) =>
          entry.card === holderRoot ? { ...entry, card: { ...entry.card, attackDamageTaken: attackedLastTurn } } : entry
        ),
        p1
      )
    );

    if (!holderCard) continue;
    const ctx = at(p1, holderCard);
    ask('poisonHeal', () => abilityPoisonHeal(holderCard, ctx));
    ask('koDeniesPrizes', () => abilityKoDeniesPrizes(holderCard, ctx));
    ask('koCountersOnOpponentActive', () => abilityKoCountersOnOpponentActive(holderCard, ctx) || null);
    // Tatsugiri Commander: the Knocked Out holder's attached cards move to a Benched {W} Pokémon.
    ask('koMoveAttached', () => parseKoMoveAttached(holderCard, ctx));
    // Dragonite ex Not For You: the holder's opponent sees no Stadium (stadiumFor in reduce/).
    ask('stadiumShield', () => stadiumEffectsPrevented({ ...state, stadium: { name: 'Probe Stadium' } }, 'p2'));
    ask('koDeniesPrizes:exAttacker', () => abilityKoDeniesPrizes(holderCard, { ...ctx, koByOpponentExAttack: true }));
    // Shedinja Wonder Guard: "Knocked Out by damage from an attack from your opponent's Rule Box Pokémon".
    ask('koDeniesPrizes:ruleBoxAttacker', () =>
      abilityKoDeniesPrizes(holderCard, { ...ctx, koByOpponentRuleBoxAttack: true })
    );
    ask('onDamage', () => parseOnDamageAbilities(holderCard, ctx));
    ask('onDamageStatus', () => parseOnDamageStatus(holderCard, ctx));
    ask('onDamageDraw', () => parseOnDamageDraw(holderCard, { ...ctx, isActive: true }));
    ask('onDamageReturnsAttackerEnergy', () => abilityDamagedReturnsAttackerEnergy(holderCard, ctx));
    ask('onDamageDiscardsAttackerDeck', () => abilityDamagedDiscardsAttackerDeck(holderCard, ctx) || null);
    ask('onEnergyAttach', () =>
      BASIC_ENERGY_NAMES.map((name) =>
        parseOnEnergyAttachAbilities(holderCard, createCard({ name, supertype: 'Energy', subtypes: ['Basic'] }), p1)
      )
    );
    // Goomy Water Down: a matching Energy attached from the hand offers a search for the holder.
    ask('attachBenchSearch', () =>
      BASIC_ENERGY_NAMES.map((name) =>
        parseAttachBenchSearch(holderCard, createCard({ name, supertype: 'Energy', subtypes: ['Basic'] }), p1)
      )
    );
    // Alolan Graveler Rock and Roll: any Energy attached to the holder draws.
    ask('attachSelfDraw', () =>
      BASIC_ENERGY_NAMES.map((name) =>
        parseAttachSelfDraw(holderCard, createCard({ name, supertype: 'Energy', subtypes: ['Basic'] }), p1)
      )
    );
    ask('ignoresDefenderEffects', () => abilityIgnoresDefenderEffects(holderCard));
    ask('setupActive', () => [abilitySetupActive(holderCard), abilitySetupActive(holderCard, { goingSecond: true })]);
    ask('prizeToBench', () => abilityPrizeToBench(holderCard));
    ask('statusImmune', () => CONDITIONS.map((c) => abilityStatusImmune(holderCard, c)));
    ask('evolvePermission', () => [1, 2].map((turnNumber) => abilityEvolvePermission(holderCard, { ...ctx, turnNumber })));
    ask('summonRestricted', () => abilitySummonRestricted(holderCard));
    ask('firstTurnAttack', () => abilityFirstTurnAttack(holderCard, { ...ctx, turnNumber: 1 }));
    ask('extraAttack', () => abilityExtraAttack(holderCard));
    ask('toolCap', () => parseToolCap(holderCard));
    ask('handEnergyAcceleration', () => parseUnlimitedHandEnergyAcceleration(holderCard));
    const discountCtx = {
      attacker: holderCard,
      ownHandCount: state.players.p1.zones.hand.length,
      ownPrizesLeft: state.players.p1.zones.prizes.length,
      opponentPrizesLeft: state.players.p2.zones.prizes.length,
      ownSideCards: p1.sideCards,
      opponentSideCards: p2.sideCards,
      opponentActive: p2.sideActive,
      ownDiscard: state.players.p1.zones.discard,
      turnNumber: state.turn.number,
    };
    ask('passiveCostDiscount', () => costDiscountRead(holderCard, discountCtx));
    // Kartana Beast Boost: the holder Knocked Out the opponent's Active on our previous turn.
    ask('passiveCostDiscount:koedLastTurn', () =>
      costDiscountRead({ ...holderCard, koedOpponentActiveTurn: state.turn.number - 2 }, discountCtx)
    );
    // Galarian Zapdos ex Fighting Instinct: an opponent's Pokémon ex in play.
    const opposingEx = mon('Probe Opposing ex', { instanceId: 9300, subtypes: ['Basic', 'ex'] });
    ask('passiveCostDiscount:opponentEx', () =>
      costDiscountRead(holderCard, { ...discountCtx, opponentSideCards: [...p2.sideCards, opposingEx] })
    );
    // Deino Irate: "for each damage counter on it" needs a damaged attacker.
    ask('passiveCostDiscount:damaged', () =>
      costDiscountRead({ ...holderCard, damage: 30 }, { ...discountCtx, attacker: { ...holderCard, damage: 30 } })
    );
    // Ivysaur Blooming Flower: a heal on the holder draws (reduce.mjs settleHealDraws).
    ask('healDraw', () => {
      const healed = (damage) => {
        const copy = structuredClone(state);
        const root = [...copy.players.p1.zones.active, ...copy.players.p1.zones.bench].find(
          (c) => c.instanceId === holderRoot.instanceId
        );
        root.damage = damage;
        return copy;
      };
      const events = [];
      settleHealDraws(healed(30), healed(10), { events });
      return events.length;
    });
    // Naganadel GX Ultra Acceleration: an Ultra Beast put onto the Bench draws (reduce.mjs settleUltraBeastEntryDraws).
    ask('ultraBeastEntryDraw', () => {
      const entering = mon('Probe Nihilego', { instanceId: 9310 });
      const before = structuredClone(state);
      before.players.p1.zones.hand.push(structuredClone(entering));
      const after = structuredClone(state);
      after.players.p1.zones.bench.push(entering);
      const events = [];
      settleUltraBeastEntryDraws(before, after, { events });
      return events.length;
    });
    // Alolan Geodude Geodude Growth: the named Pokémon put from the hand onto the Bench draws (settleHandToBenchDraws).
    ask('handToBenchDraw', () => {
      const abilityText = (holderCard.abilities || []).map((a) => a.text || a.effect || '').join(' ');
      const named = /whenever you put an? ([^,]+?) from your hand (?:on)?to your bench/i.exec(abilityText)?.[1];
      if (!named) return 0;
      const entering = mon(named, { instanceId: 9320 });
      const before = structuredClone(state);
      before.players.p1.zones.hand.push(structuredClone(entering));
      const after = structuredClone(state);
      after.players.p1.zones.bench.push(entering);
      const events = [];
      settleHandToBenchDraws(before, after, { events });
      return events.length;
    });
    ask('attackInheritance', () => parseAttackInheritance(holderCard));
    // Asleep holder: Drowziness reads its own Retreat Cost (as the Active or from the Bench).
    addCondition(holderRoot, 'Asleep');
    const holderZoneCards = at(p1, holderRoot).isActive ? p1.sideActive : p1.sideBench;
    ask('ownRetreat:asleep', () => combinedToolRetreatCost(2, viewOf(p1.sideCards, holderRoot), holderZoneCards));
    // Asleep Actives: Prankster keeps both from recovering at Checkup, except Whimsicott.
    const sleepLocks = parseSleepRecoveryLocks(inPlayEntries(state), p1);
    for (const active of [p1Active, p2Active]) addCondition(active, 'Asleep');
    ask('sleepRecovery', () => [p1Active, p2Active].map((active) => sleepRecoveryBlocked(active, sleepLocks)));
    // Last on this board: condition-targeted Checkup damage needs Poisoned/Burned/Asleep targets.
    for (const card of [...own, ...opp]) for (const c of ['Poisoned', 'Burned', 'Asleep']) addCondition(card, c);
    ask('checkup:conditioned', () => parseCheckupAbilities(inPlayEntries(state), p1));
  }
  return answers;
}

/**
 * The passive readers that consume `text` printed on a Pokémon named `name`: the probe labels
 * (`<zone>:<reader>:<case>`) whose answer changes when the ability is stripped. Empty when no
 * reader reads it. A question that throws on either board is left out (reported by the caller
 * via `probeErrors`).
 */
export function passiveReads(text, { name = 'Probe Holder', abilityName = 'Probe', abilityType = 'Ability' } = {}) {
  const opts = {
    turnTrainerName: String(text).match(/when you use ([^,.]+)/i)?.[1],
    partners: namedPartners(text),
  };
  const withAbility = probeAnswers(
    () => mon(name, { hp: 200, abilities: [{ name: abilityName, type: abilityType, text }] }),
    opts
  );
  const stripped = probeAnswers(() => mon(name, { hp: 200, abilities: [] }), opts);
  const reads = [];
  for (const [label, answer] of Object.entries(withAbility)) {
    if (answer === 'THROW' || stripped[label] === 'THROW') continue;
    if (answer !== stripped[label]) reads.push(label);
  }
  // Attack borrowing is read straight off the text (reduce.mjs attackViewFor).
  if (parseAttackBorrowAbility(text)) reads.push('attackBorrow');
  // "After you attack, …" runs its steps at the end of the holder's attack (reduce/attack-effect.mjs).
  if (afterYouAttackStepsOf(text, name).steps.length > 0) reads.push('afterYouAttack');
  // "When this Pokémon comes into play, draw N cards for each Prize card …" runs as it enters play (effects/ability.mjs).
  if (comesIntoPlayDrawCount(text) > 0) reads.push('comesIntoPlayDraw');
  // Trace copies an Ability by a sweep after every command (reduce/turn.mjs applyTracedAbilities).
  if (readsTrace(text)) reads.push('trace');
  // Draconic Evolution offers a search when a Pokémon of the named type evolves (reduce/attach.mjs).
  const evolveType = /whenever you evolve 1 of your \{([a-z])\} pok/i.exec(text)?.[1];
  if (evolveType) {
    const holder = mon(name, { hp: 200, abilities: [{ name: abilityName, type: abilityType, text }] });
    const from = mon('Probe Evolved From', { types: [TYPE_LETTER[evolveType.toLowerCase()]] });
    const ctx = { sideCards: [holder], sideActive: [holder], sideBench: [], opponentSideCards: [], opponentActive: [], opponentBench: [] };
    if (abilityEvolveEnergySearch(ctx, { evolvedFrom: from, evolvedInto: holder })) reads.push('evolveEnergySearch');
  }
  // Perfect Preparation: a holder with one Energy of the clause's type and none of the other named types.
  const moreEnergy = [...String(text).matchAll(/if this pok[eé]mon has more \{([a-z])\} energy attached/gi)].map((m) => m[1].toLowerCase());
  if (moreEnergy.length > 0) {
    const holder = mon(name, { hp: 200, abilities: [{ name: abilityName, type: abilityType, text }] });
    const attached = moreEnergy.map((letter, i) =>
      createCard({ instanceId: 9500 + i, name: `${TYPE_LETTER[letter]} Energy`, supertype: 'Energy', energyType: TYPE_LETTER[letter], types: [TYPE_LETTER[letter]], attachedTo: holder.instanceId })
    );
    for (const energy of attached) {
      const { statuses, lostZoneEnergy } = perfectPreparationClauses(holder, { sideCards: [holder, energy] });
      if ((statuses.length > 0 || lostZoneEnergy > 0) && !reads.includes('attackClauses')) reads.push('attackClauses');
    }
  }
  // Adaptability: a holder carrying one Energy of each type the clause names gets the printed bonus.
  const bothEnergy = /this pok[eé]mon has both an? \{([a-z])\} energy and an? \{([a-z])\} energy attached/i.exec(text);
  if (bothEnergy) {
    const holder = mon(name, { hp: 200, abilities: [{ name: abilityName, type: abilityType, text }] });
    const attached = [bothEnergy[1], bothEnergy[2]].map((letter, i) =>
      createCard({ instanceId: 9600 + i, name: `${TYPE_LETTER[letter.toLowerCase()]} Energy`, supertype: 'Energy', energyType: TYPE_LETTER[letter.toLowerCase()], types: [TYPE_LETTER[letter.toLowerCase()]], attachedTo: holder.instanceId })
    );
    const ctx = { sideCards: [holder, ...attached], sideActive: [holder, ...attached], sideBench: [], opponentSideCards: [], opponentActive: [], opponentBench: [] };
    if (abilityDamageBonus(holder, mon('Probe Defender', { hp: 200 }), ctx) > 0) reads.push('damageBonus:bothEnergy');
  }
  // Stellar Power: the Active Tera Pokémon takes the attacker's type as its Weakness.
  if (/always hit your opponent's active tera pok[eé]mon for weakness/i.test(text)) {
    const holder = mon(name, { hp: 200, types: ['Lightning'], abilities: [{ name: abilityName, type: abilityType, text }] });
    const tera = mon('Probe Tera', { subtypes: ['Tera'], types: ['Water'] });
    const ctx = { sideCards: [tera], sideActive: [tera], sideBench: [], opponentSideCards: [holder], opponentActive: [holder], opponentBench: [] };
    if (abilityWeaknessOverride(tera, ctx)) reads.push('teraWeakness');
  }
  // Honor freezes both Active Pokémon while its holder is Active (heal lock and Special Condition sweep).
  if (/neither active pok[eé]mon can be affected by special conditions or healed/i.test(text)) {
    const holder = mon(name, { hp: 200, abilities: [{ name: abilityName, type: abilityType, text }] });
    const ctx = { sideCards: [holder], sideActive: [holder], sideBench: [], opponentSideCards: [], opponentActive: [], opponentBench: [] };
    if (abilityFreezesActives(ctx)) reads.push('freezesActives');
  }
  return reads.sort();
}

// Wordings whose answer depends on the holder's stage ("your Basic Pokémon's attacks", "it can
// evolve during your first turn"): the stacked holder is a Stage 1, so its read may differ for real.
const STAGE_WORDING = /\bbasic\b(?! energy)|\bcan evolve\b/i;

/**
 * Reads the flat board sees but the evolved-stack board loses: `['stack-<zone>:<reader>:<case>']`
 * for every `<zone>:<reader>:<case>` read whose stacked twin is not read. An Ability printed on
 * an Evolution that works only when the card sits in play as a Basic. Pass the ability `text` to
 * skip stage-dependent wordings (`STAGE_WORDING`).
 */
export function stackDrops(reads, text = '') {
  if (STAGE_WORDING.test(String(text))) return [];
  const have = new Set(reads);
  return reads
    .filter((label) => /^(active|bench):/.test(label))
    .map((label) => `stack-${label}`)
    .filter((label) => !have.has(label));
}
