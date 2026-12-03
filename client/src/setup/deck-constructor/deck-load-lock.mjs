// Once the cards are dealt, a deck swap would wipe the sender's board (the legacy loader resets
// it before the server answers) and the server refuses the load anyway. Only a server-run game
// is locked: `roomFormat.dealt` covers the window between the deal and both Starting Actives,
// where the rules state still reads "setup".
export const DECK_LOAD_LOCKED_MESSAGE = 'Cannot load a deck after the game has started. Reset the game first.';

export const deckLoadLocked = (systemState, rulesState) =>
  Boolean(
    systemState?.serverAuthoritative &&
      rulesState?.enabled &&
      (systemState.roomFormat?.dealt === true || rulesState.startingActiveDone === true || rulesState.turnNumber > 0)
  );
