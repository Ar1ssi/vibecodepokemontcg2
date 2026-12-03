// Design 073 flair: warm glints for the opening deal — a burst out of the box when its lid pops, one
// spark as each card leaves, a ring of sparks off the deck when the last card lands, and the light
// spilling out of the open box. Every spark's path is closed-form in its age (drag and gravity), so a
// frame at any ms draws the same picture however many frames came before. Lives in the deck boxes'
// group (table px: x right, y up the table, z off the cloth).
import * as THREE from 'three';

/** Deep, body and hot: the sparks cool from a pale-gold core to amber as they die. */
const SPARK_HOT = new THREE.Color('#fff0c2');
const SPARK_BODY = new THREE.Color('#ffc24a');
const SPARK_DEEP = new THREE.Color('#ff7a1a');
const GLOW_COLOR = new THREE.Color('#ff9a2e');
/** Velocity lost per second (exponential drag) and the fall (box units per s²; a box unit is `scale` table px). */
const DRAG = 2.4;
const GRAVITY_UNITS = 90;
const POOL_SIZE = 96;

const mulberry32 = (seed) => {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};

/** A soft four-point glint: a round core and two thin rays, white on clear (the material tints it). */
const glintTexture = () => {
  const size = 64;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const context = canvas.getContext('2d');
  const half = size / 2;
  const core = context.createRadialGradient(half, half, 0, half, half, half);
  core.addColorStop(0, 'rgba(255,255,255,1)');
  core.addColorStop(0.18, 'rgba(255,255,255,0.75)');
  core.addColorStop(0.45, 'rgba(255,255,255,0.12)');
  core.addColorStop(1, 'rgba(255,255,255,0)');
  context.fillStyle = core;
  context.fillRect(0, 0, size, size);
  for (const [w, h] of [
    [size, 3],
    [3, size],
  ]) {
    const ray = context.createLinearGradient(half - w / 2, half - h / 2, half + w / 2, half + h / 2);
    ray.addColorStop(0, 'rgba(255,255,255,0)');
    ray.addColorStop(0.5, 'rgba(255,255,255,0.9)');
    ray.addColorStop(1, 'rgba(255,255,255,0)');
    context.fillStyle = ray;
    context.fillRect(half - w / 2, half - h / 2, w, h);
  }
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  return texture;
};

/** A wide soft falloff for the light spilling from the box. */
const glowTexture = () => {
  const size = 64;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const context = canvas.getContext('2d');
  const half = size / 2;
  const fall = context.createRadialGradient(half, half, 0, half, half, half);
  fall.addColorStop(0, 'rgba(255,255,255,0.8)');
  fall.addColorStop(0.35, 'rgba(255,255,255,0.32)');
  fall.addColorStop(1, 'rgba(255,255,255,0)');
  context.fillStyle = fall;
  context.fillRect(0, 0, size, size);
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  return texture;
};

const additive = (map, color) =>
  new THREE.SpriteMaterial({
    map,
    color,
    blending: THREE.AdditiveBlending,
    transparent: true,
    depthWrite: false,
    toneMapped: false,
  });

/** Where a spark is `t` seconds after its birth: drag on its whole velocity, gravity down the table's z. */
const sparkPosition = (spark, t, out) => {
  const decay = (1 - Math.exp(-DRAG * t)) / DRAG;
  const fall = (spark.gravity / DRAG) * (t - decay);
  out.set(spark.origin.x + spark.velocity.x * decay, spark.origin.y + spark.velocity.y * decay, spark.origin.z + spark.velocity.z * decay - fall);
  return out;
};

/**
 * The sparks and glow for one deal. `group` is the deck boxes' group; `seed` keeps a deal's sparks the
 * same from run to run.
 */
export function createDealSparks({ group, seed = 73 }) {
  const glint = glintTexture();
  const glow = glowTexture();
  let random = mulberry32(seed);
  const pool = Array.from({ length: POOL_SIZE }, () => {
    const sprite = new THREE.Sprite(additive(glint, SPARK_BODY.clone()));
    sprite.visible = false;
    sprite.renderOrder = 40;
    group.add(sprite);
    return sprite;
  });
  const halos = new Map();
  /** Every spark born so far: `{ birthMs, lifeMs, origin, velocity, gravity, size, hot }`. */
  const sparks = [];
  const position = new THREE.Vector3();

  /**
   * `count` sparks born at `birthMs` from `origin` (table px), flung along `direction` (unit vector)
   * within a cone of `spreadDeg`, at `speed` px/s (±40 %), sized `size` px (±35 %). `hot` sparks start
   * pale gold; `ring` spreads them evenly around the axis, each starting `radius` px out from the origin.
   */
  const burst = ({ birthMs, origin, direction, spreadDeg, count, speed, size, lifeMs, gravity, hot = false, ring = false, radius = 0 }) => {
    const axis = direction.clone().normalize();
    const side = Math.abs(axis.z) < 0.9 ? new THREE.Vector3(0, 0, 1) : new THREE.Vector3(1, 0, 0);
    const u = new THREE.Vector3().crossVectors(axis, side).normalize();
    const v = new THREE.Vector3().crossVectors(axis, u).normalize();
    for (let i = 0; i < count; i += 1) {
      const around = ring ? ((i + random() * 0.6) / count) * Math.PI * 2 : random() * Math.PI * 2;
      const tilt = ((ring ? 0.85 + random() * 0.15 : Math.sqrt(random())) * spreadDeg * Math.PI) / 180;
      const dir = axis
        .clone()
        .multiplyScalar(Math.cos(tilt))
        .add(u.clone().multiplyScalar(Math.sin(tilt) * Math.cos(around)))
        .add(v.clone().multiplyScalar(Math.sin(tilt) * Math.sin(around)));
      const outward = u.clone().multiplyScalar(Math.cos(around)).add(v.clone().multiplyScalar(Math.sin(around)));
      sparks.push({
        birthMs,
        lifeMs: lifeMs * (0.7 + random() * 0.6),
        origin: origin.clone().addScaledVector(outward, radius),
        velocity: dir.multiplyScalar(speed * (0.6 + random() * 0.8)),
        gravity,
        size: size * (0.65 + random() * 0.7),
        hot: hot && random() < 0.6,
        spin: (random() - 0.5) * 6,
      });
    }
  };

  /** The light spilling out of an open box: `key` names it, `opacity` 0 hides it. */
  const setGlow = (key, { position: at, size, opacity }) => {
    let halo = halos.get(key);
    if (!halo) {
      halo = new THREE.Sprite(additive(glow, GLOW_COLOR.clone()));
      halo.renderOrder = 39;
      group.add(halo);
      halos.set(key, halo);
    }
    halo.visible = opacity > 0.005;
    if (!halo.visible) return;
    halo.position.copy(at);
    halo.scale.set(size, size, 1);
    halo.material.opacity = opacity;
  };

  /** Draws every live spark at `ms` into the deal. */
  const update = (ms) => {
    let slot = 0;
    for (const spark of sparks) {
      const age = ms - spark.birthMs;
      if (age < 0 || age >= spark.lifeMs || slot >= pool.length) continue;
      const life = age / spark.lifeMs;
      const sprite = pool[slot];
      slot += 1;
      sprite.visible = true;
      sprite.position.copy(sparkPosition(spark, age / 1000, position));
      const shrink = 1 - life ** 1.6;
      const flare = Math.min(1, age / 60);
      sprite.scale.setScalar(spark.size * shrink * (0.6 + 0.4 * flare));
      sprite.material.rotation = spark.spin * (age / 1000);
      const color = sprite.material.color;
      if (spark.hot && life < 0.3) color.copy(SPARK_HOT).lerp(SPARK_BODY, life / 0.3);
      else color.copy(SPARK_BODY).lerp(SPARK_DEEP, Math.min(1, life * 1.2));
      sprite.material.opacity = life < 0.6 ? 1 : 1 - (life - 0.6) / 0.4;
    }
    for (; slot < pool.length; slot += 1) pool[slot].visible = false;
  };

  /** Forgets every spark and hides the glow, ready for the next deal (same seed, same sparks). */
  const reset = () => {
    sparks.length = 0;
    random = mulberry32(seed);
    for (const sprite of pool) sprite.visible = false;
    for (const halo of halos.values()) halo.visible = false;
  };

  const dispose = () => {
    for (const sprite of pool) {
      group.remove(sprite);
      sprite.material.dispose();
    }
    for (const halo of halos.values()) {
      group.remove(halo);
      halo.material.dispose();
    }
    glint.dispose();
    glow.dispose();
  };

  return { burst, setGlow, update, reset, dispose, gravityFor: (scale) => GRAVITY_UNITS * scale };
}
