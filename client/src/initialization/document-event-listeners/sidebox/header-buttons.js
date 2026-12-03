import { reset } from '../../../actions/general/reset.js';
import { socket, systemState } from '../../../state.js';
import { cleanActionData } from '../../../setup/general/clean-action-data.js';
import { processAction } from '../../../setup/general/process-action.js';
import { restoreOwnDeck } from '../../../setup/deck-constructor/own-deck.mjs';
import { show } from '../../../setup/home-header/header-toggle.js';
import { handleSpectatorButtons } from '../../../setup/spectator/handle-spectator-buttons.js';
import { openDeckBuilderFromDeckTab } from './import-deck.js';
import { joinSoloRoom, leaveSoloRoom } from '../../../setup/netcode/solo-room.js';
import {
  removeSyncIntervals,
  resetNetcodeForRoomChange,
} from '../../socket-event-listeners/socket-event-listeners.js';

export const initializeHeaderButtons = () => {
  const connectedRoom = document.getElementById('connectedRoom');
  const lobby = document.getElementById('lobby');
  const p2Chatbox = document.getElementById('p2Chatbox');
  const p2ExplanationBox = document.getElementById('p2ExplanationBox');

  // Design 074 D7: the Solo tab plays a solo room through the server (solo-room.js).
  const p1Button = document.getElementById('p1Button');
  p1Button.addEventListener('click', () => {
    if (systemState.solo || !systemState.isTwoPlayer) {
      show('p1Box', p1Button);
      closeOverlays();
      joinSoloRoom();
    } else if (
      window.confirm(
        'Are you sure you want to leave the room? Battle log will be erased.'
      )
    ) {
      const isSpectator =
        systemState.isTwoPlayer &&
        document.getElementById('spectatorModeCheckbox').checked;
      const username = isSpectator
        ? systemState.spectatorUsername
        : systemState.p2SelfUsername;
      const data = {
        roomId: systemState.roomId,
        username: username,
        isSpectator:
          document.getElementById('spectatorModeCheckbox').checked &&
          systemState.isTwoPlayer,
      };
      socket.emit('leaveRoom', data);
      p2ExplanationBox.style.display = 'block';
      lobby.style.display = 'block';
      connectedRoom.style.display = 'none';
      document.getElementById('flipBoardButton').style.display = 'inline-block';
      systemState.isTwoPlayer = false;
      systemState.serverAuthoritative = false;
      systemState.roomId = '';
      cleanActionData('self');
      cleanActionData('opp');
      reset('opp', true, true, false, true);

      // Put back the deck this player loaded (spectating or the room may have
      // replaced the self slot).
      restoreOwnDeck(systemState);

      reset('self', true, true, false, true);
      p2Chatbox.innerHTML = '';
      systemState.coachingMode = false;
      show('p1Box', p1Button);
      handleSpectatorButtons();
      removeSyncIntervals();
      // Design 002 slice 3.10: leaving must clear the renderer's registries
      // and client-seq counter, not just the sync intervals, so the next
      // room starts clean.
      resetNetcodeForRoomChange();
      if (systemState.selfDeckData) {
        processAction('self', true, 'loadDeckData', [
          systemState.selfDeckData,
          systemState.deckFormat.self,
        ]);
      }
      if (systemState.p1OppDeckData) {
        processAction('opp', true, 'loadDeckData', [
          systemState.p1OppDeckData,
          systemState.deckFormat.p1Opp,
        ]);
      }
      joinSoloRoom();
    }
  });

  const closeOverlays = () => {
    document.dispatchEvent(new CustomEvent('deck-builder-closing'));
    const panel = document.getElementById('nativeDeckBuilderWorkspace');
    if (panel) panel.classList.remove('open');
    const changelog = document.getElementById('changelog');
    if (changelog) changelog.style.display = 'none';
    const donationsPage = document.getElementById('donationsPage');
    if (donationsPage) donationsPage.style.display = 'none';
  };

  const p2Button = document.getElementById('p2Button');
  p2Button.addEventListener('click', () => {
    if (
      systemState.solo &&
      !window.confirm('Are you sure you want to leave the solo game? Its board will be lost.')
    ) {
      return;
    }
    leaveSoloRoom();
    show('p2Box', p2Button);
    closeOverlays();
  });

  const oppCardsButton = document.getElementById('oppCardsButton');
  oppCardsButton?.addEventListener('click', () => {
    show('oppCardsBox', oppCardsButton);
    closeOverlays();
  });

  const deckImportButton = document.getElementById('deckImportButton');
  deckImportButton.addEventListener('click', () => {
    show('deckImport', deckImportButton);
    closeOverlays();
    openDeckBuilderFromDeckTab();
  });

  const settingsButton = document.getElementById('settingsButton');
  settingsButton.addEventListener('click', () => {
    show('settings', settingsButton);
    closeOverlays();
  });
};
