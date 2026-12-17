// Design 024 slice 1 / design 064: the Web Audio driver for the board's sounds, which are the sampled
// TCG Live cues only (sfx-cues.mjs → sample-bank.js). Nothing is synthesized.
//
// Everything here is best-effort: a browser with no Web Audio, a blocked
// context, or a device failure must leave the game fully playable and silent.
// So every entry point is try/caught and the module never throws upward.
//
// Autoplay policy: a context created before any user gesture starts suspended
// and stays that way until `resume()` is called from inside a gesture. We
// create lazily and attach one-shot gesture listeners that resume it, rather
// than spamming resume() on every sound.
import { ambienceDisabled, crowdDisabled, fxVolume, soundDisabled } from '../../image-logic/mat-fx.mjs';
import { onFxSettingsChanged } from '../../image-logic/fx-settings.js';
import { clampGain } from './fx-audio.mjs';
import { CUES, UI_CUES, cuesFor } from './sfx-cues.mjs';
import { initSampleBank, onCueReady, playReaction, playSample, playSequence, startLoop, stopAllLoops } from './sample-bank.js';
import { createCrowdBed, crowdReactionFor } from './crowd.mjs';
import { createStatusAmbience } from './status-ambience.mjs';

// Design 064 O6: one loop per held condition, behind its own toggle.
const statusAmbience = createStatusAmbience({
  startLoop,
  enabled: () => !soundDisabled() && !ambienceDisabled(),
});

// Design 064 O7: the crowd beds, behind the Crowd toggle (own bus, no synthesized stand-in).
const crowdBed = createCrowdBed({
  startLoop,
  playSample,
  enabled: () => !soundDisabled() && !crowdDisabled(),
});

// A loop asked for before its cue could start (manifest still loading, crowd cues not preloaded)
// starts as soon as the cue can: the crowd bed is otherwise synced only when the prize piles change.
onCueReady(() => {
  statusAmbience.refresh();
  crowdBed.refresh();
});

let context = null;
let master = null;
let gestureBound = false;

const AudioContextCtor = () =>
  typeof globalThis !== 'undefined'
    ? globalThis.AudioContext || globalThis.webkitAudioContext || null
    : null;

const resumeContext = () => {
  try {
    if (context?.state === 'suspended') context.resume();
  } catch {
    /* a refused resume just means we stay silent until the next gesture */
  }
};

// Bound once, on the first context creation. `pointerdown`/`keydown` are the
// gestures a browser accepts as unlocking audio; `once` is not used because a
// context can be re-suspended (tab hidden, OS audio change) and needs resuming
// again — the listeners are cheap and idempotent.
const bindGestureUnlock = () => {
  if (gestureBound || typeof document === 'undefined') return;
  gestureBound = true;
  for (const type of ['pointerdown', 'keydown']) {
    document.addEventListener(type, resumeContext, { passive: true });
  }
  // Loops must not run under a hidden tab; they resume when it is visible and conditions still hold.
  document.addEventListener('visibilitychange', () => {
    const hidden = document.visibilityState === 'hidden';
    if (hidden) stopAllLoops();
    statusAmbience.setHidden(hidden);
    crowdBed.setHidden(hidden);
  });
};

const ensureContext = () => {
  if (context) return context;
  const Ctor = AudioContextCtor();
  if (!Ctor) return null;
  try {
    context = new Ctor();
    master = context.createGain();
    master.gain.value = clampGain(fxVolume());
    master.connect(context.destination);
    bindGestureUnlock();
    resumeContext();
    initSampleBank(context, master);
    return context;
  } catch {
    // A partially built context still holds audio hardware; close it and drop every derived handle.
    try {
      context?.close?.();
    } catch {
      /* nothing more we can do */
    }
    context = null;
    master = null;
    return null;
  }
};

/**
 * Play the sampled cues for one fx plan. Called by the dispatcher, which already checked the kill
 * switch; the mute is re-checked here so a direct caller cannot bypass it. An effect with no TCG Live
 * cue is silent, and so is a cue still decoding (it starts loading for next time).
 */
export function playFxSound(plan) {
  if (!plan?.effect || soundDisabled()) return;
  if (plan.effect === 'game-over') statusAmbience.halt();
  playCrowdReaction(plan);
  const cues = cuesFor(plan.effect, plan);
  if (cues.length === 0 || !ensureContext()) return;
  resumeContext();
  playSequence(cues);
}

// The crowd answers a moment independently of its sampled cue. A game's end is
// answered, then the beds fade out.
function playCrowdReaction(plan) {
  try {
    const pool = crowdDisabled() ? null : crowdReactionFor(plan.effect, plan);
    if (pool && ensureContext()) {
      resumeContext();
      playReaction(pool, { gain: CUES[pool].gain });
    }
    if (plan.effect === 'game-over') crowdBed.finish();
  } catch {
    /* the crowd is best-effort */
  }
}

/**
 * Follow the board's crowd state (see crowd.mjs `bedStateFor`): bed, large bed, crazy loop.
 */
export function syncCrowdBed(state) {
  try {
    if (state?.bed && !ensureContext()) return;
    crowdBed.sync(state);
  } catch {
    /* the crowd is best-effort */
  }
}

/** Room teardown: stop the crowd beds and re-arm after a game-over fade. */
export function resetCrowdBed() {
  crowdBed.reset();
}

/**
 * Play a sampled UI-chrome cue (no plan exists there). Samples only: with no sample the UI stays
 * silent, as it was before design 064.
 */
export function playUiCue(key) {
  if (!UI_CUES.has(key) || soundDisabled()) return;
  const ctx = ensureContext();
  if (!ctx) return;
  resumeContext();
  playSample(key, { gain: CUES[key].gain, delayMs: CUES[key].delayMs, bus: 'ui' });
}

/**
 * Keep the per-condition loops matched to the conditions now held on the board (status keys such
 * as 'poison'). Called on every applied view; a loop whose sample is not decoded yet is retried.
 */
export function syncStatusAmbience(statusKeys) {
  try {
    if (statusKeys?.length > 0 && !ensureContext()) return;
    statusAmbience.sync(statusKeys);
  } catch {
    /* ambience is best-effort */
  }
}

/** New game or room teardown: stop every status loop and re-arm after a game-over halt. */
export function resetStatusAmbience() {
  statusAmbience.reset();
}

// Follow the volume slider without polling; a muted game must not keep looping ambience.
onFxSettingsChanged((settings) => {
  if (master) master.gain.value = clampGain(settings.volume);
  if (settings.sfxOff || settings.fxOff) stopAllLoops();
  statusAmbience.refresh();
  crowdBed.refresh();
});
