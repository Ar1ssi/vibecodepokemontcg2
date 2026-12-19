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
