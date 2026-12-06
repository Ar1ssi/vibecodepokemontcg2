// An evolve inside a Trainer or attack effect (Rare Candy, Salvatore, Ditto Prism Star Almighty
// Evolution) cannot run the Stadium's evolve hooks where it happens: Forest of Vitality's offer is a
// choice, and the effect may still be resolving its own. The evolve queues them here; the reducer
// settles the queue after the command (reduce/attach.mjs settleQueuedStadiumEvolves).

/**
 * @param {object} draft Game state being reduced
 * @param {{ hostInstanceId: number, playerId: string, evolvingInstanceId: number, fromHand: boolean }} evolve
 *   `fromHand`: the Evolution card was played from the hand (Rare Candy), not put in from the deck.
 */
export function queueStadiumEvolve(draft, { hostInstanceId, playerId, evolvingInstanceId, fromHand }) {
  if (!draft || hostInstanceId == null) return;
  draft.queuedStadiumEvolves = [
    ...(draft.queuedStadiumEvolves || []),
    { hostInstanceId, playerId, evolvingInstanceId, fromHand: Boolean(fromHand), triggered: false },
  ];
}
