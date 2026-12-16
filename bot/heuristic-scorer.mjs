// Design 004 slice 5: the default scorer. Greedy, deterministic given a seed —
// the RNG is only consulted to break ties within a priority tier, never to pick
// between tiers. Pure Node; only ever sees the plain JSON observation the bot
// scaffold hands it (see bot.mjs), never live cards or DOM.
//
// Priority order (ported from the Kaggle repo's measured ordering — attack-first
// scored 7.5% vs random because it under-developed the board):
//   evolve → playBasic → playTrainer → attach → ability → attack → retreat → pass
// plus three guards:
//   1. Never pass or attack with an empty bench if a Basic can be benched.
//      (Satisfied by the order itself: playBasic-to-bench always outranks
//      attack/pass, so this tier is never skipped over while such an option
//      exists — no special-casing needed. Covered by heuristic-scorer.test.mjs.)
//   2. Among attack options pick highest expected damage; among attach options
//      prefer the active Pokémon's unmet attack cost.
//   3. A Trainer that stayed in hand after being played resolved to nothing this
//      client can execute. Replaying it would burn the turn's whole action budget
//      and drown out real findings, so the runner feeds those back in
//      `observation.triedThisTurn` (see optionKey) and they are skipped until the
//      turn ends. Trainers rank above `attach` because draw/search Supporters are
//      what find the Energy an attach would otherwise be guessing at.

import { pickRandom } from './pick-random.mjs';

/**
 * Stable identity for an option across a single turn, used by the runner to mark a
 * `playTrainer` that produced no state change (guard 3). Keyed by card NAME, not
 * handIndex: a hand index shifts as other cards leave the hand, a name does not.
 * Every other kind gets a key that is never excluded, so this narrows nothing else.
 * @returns {string}
 */
export function optionKey(option, observation) {
  if (option?.kind !== 'playTrainer') return `${option?.kind}`;
  const hand = observation?.self?.hand || [];
  return `playTrainer:${hand[option.handIndex]?.name || option.handIndex}`;
}

// "20", "30+", "10x", "" (no fixed damage / effect-only attack) → a comparable
// number. An attack with no parseable leading digits (pure-effect attacks like
// "Flip a coin...") is not preferred over one with real expected damage.
function parseDamage(attack) {
  const match = /^\d+/.exec(String(attack?.damage ?? ''));
  return match ? Number(match[0]) : 0;
}

// The Pokémon an attack option attacks with: the one it names (design 094 — on a side Distortion
// World swaps, any fighter on the Bench row), else the Active Pokémon.
function attackerOf(self, option) {
  if (option.attackerInstanceId == null) return self?.active || null;
  return [self?.active, ...(self?.bench || [])].find((card) => card?.instanceId === option.attackerInstanceId) || null;
}

function optionDamage(self, option) {
  const attack = (attackerOf(self, option)?.attacks || []).find((a) => a.index === option.attackIndex);
  return parseDamage(attack);
}

// Whether `active` still needs more Energy to pay for at least one of its
// attacks, given what's already attached — used to steer `attach` toward the
// active Pokémon instead of the bench when the active is the one blocked.
function activeHasUnmetCost(active) {
  if (!active) return false;
  const attachedCount = (active.attachedEnergy || []).length;
  const attacks = active.attacks || [];
  if (!attacks.length) return false;
  return attacks.every((attack) => (attack.cost || []).length > attachedCount);
}

export function createHeuristicScorer({ rng = Math.random } = {}) {
  return {
    choose(observation) {
      const allOptions = observation?.options || [];
      if (!allOptions.length) return null;
      // Guard 3: skip Trainers already shown to be inert this turn. `pass` is never
      // excluded, so this can never empty the list of every terminating option.
      const tried = new Set(observation?.triedThisTurn || []);
      const options = allOptions.filter(
        (option) => !tried.has(optionKey(option, observation))
      );
      if (!options.length) return null;
      const byKind = (kind) => options.filter((option) => option.kind === kind);

      const evolves = byKind('evolve');
      if (evolves.length) return pickRandom(evolves, rng);

      const playBasics = byKind('playBasic');
      if (playBasics.length) return pickRandom(playBasics, rng);

      const trainers = byKind('playTrainer');
      if (trainers.length) return pickRandom(trainers, rng);

      const attaches = byKind('attach');
      if (attaches.length) {
        const self = observation?.self;
        // Prefer an Active Pokémon that still cannot pay for an attack. On a swapped side
        // (design 094) the Active Pokémon are the fighters on the Bench row.
        const preferred = self?.zoneSwapped
          ? attaches.filter((option) =>
              activeHasUnmetCost((self.bench || []).find((card) => card?.instanceId === option.targetInstanceId))
            )
          : activeHasUnmetCost(self?.active)
            ? attaches.filter((option) => option.targetZone === 'active')
            : [];
        return pickRandom(preferred.length ? preferred : attaches, rng);
      }

      const abilities = byKind('ability');
      if (abilities.length) return pickRandom(abilities, rng);

      const attacks = byKind('attack');
      if (attacks.length) {
        const self = observation?.self;
        const best = Math.max(...attacks.map((option) => optionDamage(self, option)));
        const bestOptions = attacks.filter((option) => optionDamage(self, option) === best);
        return pickRandom(bestOptions, rng);
      }

      const retreats = byKind('retreat');
      if (retreats.length) return pickRandom(retreats, rng);

      const passes = byKind('pass');
      if (passes.length) return passes[0];

      return null;
    },
  };
}
