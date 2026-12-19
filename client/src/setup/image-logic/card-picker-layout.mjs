// Phone-height landscapes (<= 500 px) reserve 150 px for the picker's chrome; taller viewports keep 320 px.
const PHONE_MAX_VH = 500;
const PHONE_RESERVED_Y = 150;
const PHONE_MIN_CARD_H = 140;
const DESKTOP_RESERVED_Y = 320;
const DESKTOP_MIN_CARD_H = 180;

export const chooseCardHeight = (vh) =>
  vh <= PHONE_MAX_VH
    ? Math.max(PHONE_MIN_CARD_H, vh - PHONE_RESERVED_Y)
    : Math.max(DESKTOP_MIN_CARD_H, vh - DESKTOP_RESERVED_Y);

// The choose picker's card is 28 % of the playmat's width on a desktop board; an upright phone's
// playmat is the whole 400 px screen, which left a 115 px card in the middle of a tall empty screen.
// The touch HUD widens it to what fits beside at most `TOUCH_PEEKS` neighbours (24 % each) and the
// Trigger card, if any.
const DESKTOP_WIDTH_SHARE = 0.28;
const MAX_CARD_W = 220;
const TOUCH_SIDE_PAD = 16;
const TOUCH_PEEKS = 3;
const PEEK_SHARE = 0.24;
const TOUCH_TRIGGER_GAP = 26;

export const chooseCardWidth = ({ playmatW, cardWFromH, touchHud = false, hasTrigger = false }) => {
  const desktop = Math.min(playmatW * DESKTOP_WIDTH_SHARE, MAX_CARD_W, cardWFromH);
  if (!touchHud) return desktop;
  const rowUnits = 1 + PEEK_SHARE * TOUCH_PEEKS + (hasTrigger ? 1 : 0);
  const gaps = 2 * TOUCH_SIDE_PAD + (hasTrigger ? TOUCH_TRIGGER_GAP : 0);
  const fit = (playmatW - gaps) / rowUnits;
  return Math.max(desktop, Math.min(fit, MAX_CARD_W, cardWFromH));
};

export const touchPeekCounts = ({ ahead, behind }) => ({
  ahead: Math.min(ahead, 2),
  behind: Math.min(behind, 1),
});

