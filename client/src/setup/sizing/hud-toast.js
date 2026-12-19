// Design 097 D2: shows refused-action notices over the board while the phone HUD is on and the drawer (and so the
// log) is shut. Tap dismisses; otherwise each line lasts the queue's duration.
import { DRAWER_OPEN_CLASS, TOUCH_HUD_CLASS } from './touch-hud.mjs';
import { createToastQueue } from './hud-toast.mjs';

const TOAST_ID = 'hudToast';
const queue = createToastQueue();
let timer = null;

function render(doc, setTimer, clearTimer) {
  const element = doc.getElementById(TOAST_ID);
  if (!element) return;
  clearTimer(timer);
  timer = null;
  const text = queue.current();
  element.hidden = text === null || !doc.body.classList.contains(TOUCH_HUD_CLASS);
  if (text === null) return;
  element.textContent = text;
  timer = setTimer(() => {
    queue.advance();
    render(doc, setTimer, clearTimer);
  }, queue.durationMs);
}

function ensureElement(doc, setTimer, clearTimer) {
  let element = doc.getElementById(TOAST_ID);
  if (element) return element;
  element = doc.createElement('div');
  element.id = TOAST_ID;
  element.hidden = true;
  element.setAttribute?.('role', 'status');
  element.addEventListener('click', () => {
    queue.advance();
    render(doc, setTimer, clearTimer);
  });
  doc.body.appendChild(element);
  return element;
}

/** Queues `text` for a toast; does nothing off the phone HUD or while the drawer is open. */
export function showHudToast(
  text,
  { doc = document, setTimer = setTimeout, clearTimer = clearTimeout } = {}
) {
  const body = doc.body;
  if (!body?.classList.contains(TOUCH_HUD_CLASS) || body.classList.contains(DRAWER_OPEN_CLASS)) return false;
  if (!queue.push(text)) return false;
  ensureElement(doc, setTimer, clearTimer);
  if (queue.size() === 1) render(doc, setTimer, clearTimer);
  return true;
}
