// Design 097 D2: the phone HUD's menu button, log button and scrim, and the open/closed state of the sidebox drawer
// (CSS does the sliding; this only toggles body.hud-drawer-open).
import { DRAWER_OPEN_CLASS, TOUCH_HUD_CLASS } from './touch-hud.mjs';
import { TOUCH_HUD_EVENT, touchHudState } from './touch-hud.js';
import { CLOSE_AFTER_IDS, chatPanelFor, closesDrawer } from './hud-drawer.mjs';
import { show } from '../home-header/header-toggle.js';

let initialized = false;
const CLOSE_SELECTOR = CLOSE_AFTER_IDS.map((id) => `#${id}`).join(',');

function addControl(doc, tag, id, text, label) {
  const element = doc.createElement(tag);
  element.id = id;
  if (text) element.textContent = text;
  if (label) element.setAttribute('aria-label', label);
  doc.body.appendChild(element);
  return element;
}

function openChat(doc, readRoom, showPanel) {
  const { panelId, buttonId } = chatPanelFor(readRoom());
  const panel = doc.getElementById(panelId);
  const button = doc.getElementById(buttonId);
  if (!panel || !button) return;
  showPanel(panelId, button);
  const chat = doc.getElementById(panelId === 'p2Box' ? 'p2Chatbox' : 'chatbox');
  if (chat) chat.scrollTop = chat.scrollHeight;
}

/**
 * Injects the HUD buttons and wires the drawer. Idempotent; does nothing on the deck-builder window.
 * Starts open when the HUD is already on (the Solo tab is where a deck gets loaded).
 */
export function initHudDrawer({
  doc = document,
  readRoom = () => ({}),
  showPanel = show,
  defer = (fn) => setTimeout(fn, 0),
} = {}) {
  if (initialized) return;
  const body = doc.body;
  if (!body || body.classList.contains('deck-builder-window')) return;
  initialized = true;

  const setOpen = (open) => body.classList.toggle(DRAWER_OPEN_CLASS, open);
  const isOpen = () => body.classList.contains(DRAWER_OPEN_CLASS);

  const menuButton = addControl(doc, 'button', 'hudMenuButton', '\u2699', 'Menu');
  const logButton = addControl(doc, 'button', 'hudLogButton', 'LOG', 'Battle log');
  const scrim = addControl(doc, 'div', 'hudDrawerScrim');
  // The sheet only styles these under body.touch-hud; off the HUD they stay out of the page.
  const controls = [menuButton, logButton, scrim];
  const syncVisibility = (touch) => {
    for (const control of controls) control.hidden = !touch;
    const toast = doc.getElementById('hudToast');
    if (toast && !touch) toast.hidden = true;
  };
  syncVisibility(touchHudState().touch);
  menuButton.addEventListener('click', () => setOpen(!isOpen()));
  scrim.addEventListener('click', () => setOpen(false));
  logButton.addEventListener('click', () => {
    openChat(doc, readRoom, showPanel);
    setOpen(true);
  });

  doc.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') setOpen(false);
  });
  doc.addEventListener(
    'click',
    (event) => {
      const hit = event.target?.closest?.(CLOSE_SELECTOR);
      if (hit && closesDrawer(hit.id)) defer(() => setOpen(false));
    },
    true
  );
  // Rotating keeps the drawer as it is; the HUD going off drops it so a later switch-on starts closed.
  doc.addEventListener(TOUCH_HUD_EVENT, (event) => {
    const touch = Boolean(event.detail?.touch);
    syncVisibility(touch);
    if (!touch) setOpen(false);
  });

  if (touchHudState().touch && body.classList.contains(TOUCH_HUD_CLASS)) setOpen(true);
}
