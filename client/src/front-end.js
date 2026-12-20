import './log/boot.js';
export * from './state.js';
import { systemState } from './state.js';

import { initializeDOMEventListeners } from './initialization/document-event-listeners/initialize-document-event-listeners.js';
import { initializeMutationObservers } from './initialization/mutation-observers/initialize-mutation-observers.js';
import { initializeSocketEventListeners } from './initialization/socket-event-listeners/socket-event-listeners.js';
import { initializeMatLayout } from './setup/sizing/apply-mat-layout.js';
import { installE2eApi } from './setup/general/e2e-api.js';
import { initializeRoomFormatPanel } from './setup/general/room-format-panel.js';
import { initializeHomebrewClockPanel } from './setup/general/homebrew-clock-panel.js';
import { applyFxSettings, watchFxSettingTargets } from './setup/image-logic/fx-settings.js';
import { initializeHoverPreview } from './setup/image-logic/hover-preview.js';
import { loadFoilManifest } from './setup/foil/tcgl-foil-store.js';
import { installDeckBoxes } from './setup/netcode/mat-fx/deck-box.js';
import { setAuthoritativeDispatchContext } from './setup/netcode/authoritative-dispatch.js';
import { autoJoinSoloAtLoad } from './setup/netcode/solo-room.js';
import { appendMessage } from './setup/chatbox/append-message.js';
import { initTouchHud } from './setup/sizing/touch-hud.js';
import { initHudDrawer } from './setup/sizing/hud-drawer.js';
import { isTouchHud } from './setup/sizing/touch-hud.mjs';
import { chooseBoardMode } from './setup/board2d/board-mode.mjs';

/** localStorage, or null where reading it throws (private modes, blocked storage). */
const safeLocalStorage = () => {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
};

// Design 097 D1: the phone battle screen's classes go on first; settings, layout and the board all read them.
initTouchHud();
initHudDrawer({ readRoom: () => systemState });
applyFxSettings();
loadFoilManifest();
watchFxSettingTargets();
initializeSocketEventListeners();
initializeRoomFormatPanel();
initializeHomebrewClockPanel();
initializeDOMEventListeners();
initializeMutationObservers();
initializeMatLayout();
// Design 098: phones and tablets get the HTML board (no WebGL for iOS to take away), every other page the
// three.js board (design 074); `?board=2d|3d|auto` overrides. Each loads through import() so the page still boots if it fails.
if (chooseBoardMode({ search: location.search, storage: safeLocalStorage(), touchHud: isTouchHud(document.body.classList) }) === '2d') {
  import('./setup/board2d/board2d.js')
    .then((board2d) => board2d.initializeBoard2d())
    .catch((error) => console.error('board2d failed to start', error));
} else {
  import('./setup/board3d/board3d.js')
    .then((board3d) => board3d.initializeBoard3d())
    .catch((error) => console.error('board3d failed to start', error));
}
initializeHoverPreview();
installDeckBoxes();
installE2eApi();
// Design 090: with no room every gated action refuses and the board draws nothing, so the page
// opens in its solo room and tells the player when an action is refused for want of one.
setAuthoritativeDispatchContext({
  notify: (text) => appendMessage('', text, 'announcement', false),
});
autoJoinSoloAtLoad();
