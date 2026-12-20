// Design 098: whether a board scene lays the cards out — the three.js board (design 074) or the HTML board — so
// the mirror's DOM is a hidden twin that skips the old board's own layout, foil views and status loops.
import { board3dActive } from '../board3d/board3d.js';
import { board2dActive } from './board2d.js';

/** True while the three.js board or the HTML board draws the cards. */
export const boardSceneActive = () => board3dActive() || board2dActive();
