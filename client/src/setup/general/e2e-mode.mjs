/**
 * True when the page was opened for the two-player Playwright harness.
 *
 * Requires BOTH the server to have armed the bridge (window.__PTCG_E2E_ALLOWED, templated in
 * by server/server.js's E2E_ENABLED) and the caller to have asked for it. The client half
 * alone is not enough: `?e2e=1` is typeable by any visitor, and the bridge it installs is a
 * scripting API over that player's own board. `allowed` is injectable for tests.
 */
export function isE2eMode(search = '', storage = null, allowed = undefined) {
  const armed =
    allowed !== undefined
      ? allowed === true
      : typeof window !== 'undefined' && window.__PTCG_E2E_ALLOWED === true;
  if (!armed) return false;
  try {
    const query = search || (typeof location !== 'undefined' ? location.search : '');
    if (new URLSearchParams(query).get('e2e') === '1') return true;
  } catch {
    // ignore
  }
  try {
    const store =
      storage ||
      (typeof localStorage !== 'undefined' ? localStorage : null);
    return store?.getItem('ptcg-sim.e2e') === '1';
  } catch {
    return false;
  }
}

// Fixture Trainers whose printed text an e2e spec needs, by card name: the server reads a Trainer's
// text from the client's card stats, and a fixture row has none. Distortion World (design 094) is an
// unreleased Homebrew card: its text is the user's second scan of 2026-12-09 (design 094 header),
// verbatim. Penny is the out/pkmn-trainer-cards.json row for Paldean Fates 239.
const E2E_TRAINER_TEXT = {
  Penny: {
    trainerType: 'Supporter',
    text: 'Put 1 of your Basic Pokémon and all attached cards into your hand.',
  },
  'Distortion World': {
    trainerType: 'Stadium',
    text: "While this Stadium is in play, each player's Bench is treated as their Active Spot, and each player's Active Spot is treated as their Bench. Any of a player's Benched Pokémon can attack any of their opponent's Benched Pokémon. Apply Weakness and Resistance for Benched Pokémon.\n\nIf this card is played and either player has only 1 Pokémon in play, that player moves that Pokémon to their Bench.\n\nWhen this card leaves play and a player's Active Spot is empty, that player moves 1 of their Pokémon to the Active Spot.",
  },
};

/** Skip live TCGdex enrichment so fixture Pokémon count as Basics; give fixture Trainers their text. */
export function stampE2eCard(card) {
  if (!card) return card;
  card.hp = card.hp || 60;
  card.stage = card.stage || 'Basic';
  if (card.weakness === undefined) card.weakness = null;
  if (!Array.isArray(card.attacks) || card.attacks.length === 0) {
    card.attacks = [{ name: 'Tackle', damage: '10', text: '' }];
  }
  const trainer = E2E_TRAINER_TEXT[card.name];
  if (trainer) {
    card.text = trainer.text;
    card.trainerType = trainer.trainerType;
    card.subtypes = [trainer.trainerType];
  }
  return card;
}

const FACE =
  'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==';

/** 20 uniquely named Basics — enough for prizes + hand without a live API. */
export function e2eFixtureDeck(prefix = 'E2E') {
  const rows = [];
  for (let i = 1; i <= 20; i++) {
    rows.push([
      '1',
      `${prefix} ${i}`,
      'Pokémon',
      FACE,
      String(i).padStart(3, '0'),
      'e2e',
      `e2e-${prefix}-${i}`,
    ]);
  }
  return rows;
}

/** Coin-flip / mulligan delays collapse in e2e so the harness can finish. */
export function e2eDelayMs(liveMs) {
  return isE2eMode() ? 0 : liveMs;
}

/**
 * Real 2P games always force rules enforcement back on at join (see
 * rules-bridge.js's forceRulesEnabledForMultiplayer) so one client can't cheat
 * the other. The e2e bridge is the one caller allowed to keep rules off in a
 * two-player game — it's the same tester-only scripting surface `isE2eMode`
 * already gates, used by bot-vs-bot debug testing that needs to break normal
 * legality (turn order, once-per-turn limits, deck-size minimums) on purpose.
 */
export function multiplayerLocksRulesEnabled(isTwoPlayer, e2eMode = isE2eMode()) {
  return Boolean(isTwoPlayer) && !e2eMode;
}
