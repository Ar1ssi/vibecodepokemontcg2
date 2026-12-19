// Design 097 D2: the phone HUD's drawer rules that need no DOM. The drawer holds the sidebox panels; the log button
// opens whichever one carries the chat.

export const CLOSE_AFTER_IDS = [
  'setupButton',
  'setupBothButton',
  'joinRoomButton',
  'resetButton',
  'resetBothButton',
  'restartButton',
];

/** The panel (and its tab) that shows the chat: the room's in a two-player room, else the Solo tab's. */
export function chatPanelFor({ isTwoPlayer = false, solo = false } = {}) {
  return isTwoPlayer && !solo
    ? { panelId: 'p2Box', buttonId: 'p2Button' }
    : { panelId: 'p1Box', buttonId: 'p1Button' };
}

/** Whether a click on this element ends with the drawer closing (the board is what the player wants to see next). */
export const closesDrawer = (targetId) => CLOSE_AFTER_IDS.includes(targetId);
