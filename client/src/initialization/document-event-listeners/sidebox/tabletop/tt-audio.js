import { assetUrl } from './tt-textures.js';

/**
 * The tabletop's sound (design 073): TCG Live's own card samples (D203) for cards sliding, landing,
 * flipping and leaving a pack. Nothing is synthesized, so the box, film and foil are silent. Starts on
 * the first gesture; never throws.
 */

const MANIFEST_PATH = 'src/assets/sfx/manifest.json';
const SFX_DIR = 'src/assets/sfx/';

/** Each sound the tabletop plays: its TCG Live cue and how it is played. */
const SOUNDS = {
  'cards-out': { key: 'card-drawn', gain: 0.9 },
  'card-slide': { key: 'card-swoosh', gain: 1.4, rate: 1.1 },
  'card-land': { key: 'card-place', gain: 0.9 },
  'card-flip': { key: 'card-flip', gain: 0.5 },
  'deck-down': { key: 'shuffle', gain: 0.35, rate: 1.2 },
};
const SAMPLE_KEYS = [...new Set(Object.values(SOUNDS).map((sound) => sound.key))];

/**
 * @param {{muted?: () => boolean, volume?: () => number}} options
 */
export function createTabletopAudio({ muted = () => false, volume = () => 0.8 } = {}) {
  let ctx = null;
  let master = null;
  const buffers = new Map();
  const warnedNames = new Set();
  let closed = false;

  const ensure = () => {
    if (closed) return null;
    try {
      if (!ctx) {
        const Ctor = window.AudioContext || window.webkitAudioContext;
        if (!Ctor) return null;
        ctx = new Ctor();
        master = ctx.createGain();
        master.connect(ctx.destination);
        loadSamples();
      }
      if (ctx.state === 'suspended') ctx.resume().catch(() => {});
      master.gain.value = Math.max(0, Math.min(1, Number(volume()) || 0)) * 0.9;
      return ctx;
    } catch {
      return null;
    }
  };

  const loadSamples = async () => {
    try {
      const response = await fetch(assetUrl(MANIFEST_PATH));
      if (!response.ok) return;
      const manifest = await response.json();
      await Promise.all(
        SAMPLE_KEYS.map(async (key) => {
          const files = manifest?.cues?.[key]?.files || [];
          const decoded = await Promise.all(
            files.map(async (file) => {
              try {
                const data = await (await fetch(assetUrl(SFX_DIR + file))).arrayBuffer();
                return await ctx.decodeAudioData(data);
              } catch {
                return null;
              }
            })
          );
          const list = decoded.filter(Boolean);
          if (list.length) buffers.set(key, list);
        })
      );
    } catch {
      // No samples: the tabletop stays silent.
    }
  };

  /** One variant of the cue at a slightly varied pitch; silent until its samples have decoded. */
  const playSample = ({ key, gain = 1, rate = 1 }) => {
    const list = buffers.get(key);
    if (!list) return;
    const source = ctx.createBufferSource();
    source.buffer = list[Math.floor(Math.random() * list.length)];
    source.playbackRate.value = rate * (0.96 + Math.random() * 0.08);
    const level = ctx.createGain();
    level.gain.value = gain;
    source.connect(level).connect(master);
    source.start(ctx.currentTime);
  };

  return {
    /** Call from a user gesture: browsers start audio only then. */
    unlock: () => {
      if (!muted()) ensure();
    },
    play: (name) => {
      if (muted()) return;
      const context = ensure();
      const sound = SOUNDS[name];
      if (!sound) {
        if (!warnedNames.has(name)) {
          warnedNames.add(name);
          console.warn('tt-audio: unknown cue', name);
        }
        return;
      }
      if (!context) return;
      try {
        playSample(sound);
      } catch {
        // A sound that cannot be scheduled is skipped.
      }
    },
    dispose: () => {
      closed = true;
      ctx?.close?.().catch(() => {});
      ctx = null;
    },
  };
}
