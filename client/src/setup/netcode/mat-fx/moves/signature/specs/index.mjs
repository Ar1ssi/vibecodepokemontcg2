// Design 065: signature move specs (tier 'S'), merged from the per-type files as slices 5–15
// ship them. Never merged with 063's SPECS (ids such as `aeroblast` exist in both).
import { variedSpecs } from '../../motion-variety.mjs';
import { passedSignatures } from '../signature-pass.mjs';
import { FIRE_SIGNATURE_SPECS } from './fire.mjs';
import { GRASS_SIGNATURE_SPECS } from './grass.mjs';
import { WATER_SIGNATURE_SPECS } from './water.mjs';
import { ICE_SIGNATURE_SPECS } from './ice.mjs';
import { ELECTRIC_SIGNATURE_SPECS } from './electric.mjs';
import { GROUND_SIGNATURE_SPECS } from './ground.mjs';
import { ROCK_SIGNATURE_SPECS } from './rock.mjs';
import { FIGHTING_SIGNATURE_SPECS } from './fighting.mjs';
import { POISON_SIGNATURE_SPECS } from './poison.mjs';
import { FAIRY_SIGNATURE_SPECS } from './fairy.mjs';
import { PSYCHIC_SIGNATURE_SPECS } from './psychic.mjs';
import { FLYING_SIGNATURE_SPECS } from './flying.mjs';
import { STEEL_SIGNATURE_SPECS } from './steel.mjs';
import { DRAGON_SIGNATURE_SPECS } from './dragon.mjs';
import { GHOST_SIGNATURE_SPECS } from './ghost.mjs';
import { DARK_SIGNATURE_SPECS } from './dark.mjs';
import { NORMAL_SIGNATURE_SPECS } from './normal.mjs';

// Design 089: as written per type; what plays is struck at its family's contact with its contact
// stars turned into the element's own flash (signature-pass.mjs), its card motions spread (motion-variety.mjs).
export const SIGNATURE_SPECS = variedSpecs(passedSignatures({
  ...FIRE_SIGNATURE_SPECS,
  ...GRASS_SIGNATURE_SPECS,
  ...WATER_SIGNATURE_SPECS,
  ...ICE_SIGNATURE_SPECS,
  ...ELECTRIC_SIGNATURE_SPECS,
  ...GROUND_SIGNATURE_SPECS,
  ...ROCK_SIGNATURE_SPECS,
  ...FIGHTING_SIGNATURE_SPECS,
  ...POISON_SIGNATURE_SPECS,
  ...FAIRY_SIGNATURE_SPECS,
  ...PSYCHIC_SIGNATURE_SPECS,
  ...FLYING_SIGNATURE_SPECS,
  ...STEEL_SIGNATURE_SPECS,
  ...DRAGON_SIGNATURE_SPECS,
  ...GHOST_SIGNATURE_SPECS,
  ...DARK_SIGNATURE_SPECS,
  ...NORMAL_SIGNATURE_SPECS,
}));
