// Leaf module: the one builder for a PendingChoice. Kept apart from executor so special-energy
// can use it without closing an import cycle through trainer-steps.
import { unguarded } from '../stack-guard.mjs';

// An option is the stored card under its instanceId. An evolved Pokémon in play is stored as its
// Basic, so the option carries the Basic's own name and art; the players are shown the card on
// top when the choice is sent (choice-zone-view.mjs withShownPokemonOptions).
const storedOption = (opt) =>
  unguarded(() => ({
    instanceId: opt.instanceId,
    name: opt.name || '',
    src: opt.src || '',
    type: opt.type || '',
  }));

/**
 * Deterministically creates a PendingChoice without Math.random (Invariant 6).
 */
export function createPendingChoice({
  choiceId = null,
  player,
  prompt,
  source = '',
  options = [],
  min = 1,
  max = 1,
  cancellable = false,
  // The chooser is only shown the options (looking at their Prize cards): nothing is picked.
  lookOnly = false,
  resumeToken = {},
  stateVersion = 0,
  stepIndex = 0,
}) {
  const token = resumeToken ? { ...resumeToken } : {};
  if (token && !token.initiatorPlayerId && player) {
    token.initiatorPlayerId = player;
  }
  return {
    choiceId: choiceId || `choice_${player}_${stateVersion}_${stepIndex}`,
    player,
    prompt,
    source,
    // Blind picks (face-down Prizes) reach the chooser without name or image (I141).
    options: options.map((opt) => (opt.faceDown ? { instanceId: opt.instanceId, faceDown: true } : storedOption(opt))),
    min,
    max,
    cancellable: Boolean(cancellable),
    ...(lookOnly ? { lookOnly: true } : {}),
    resumeToken: token,
  };
}
