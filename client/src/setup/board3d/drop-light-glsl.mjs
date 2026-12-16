// The moving light over a drop well (drop-light.js): a soft band of light that sweeps across the
// well's floor, and two sparks that run round its rim on opposite sides. Drawn additively on a
// plane the size of the well's canvas (zone + halo), so the well's painted look stays underneath.
// Pure strings and numbers, no three import.

/** One sweep across the floor (s), one lap of the rim sparks (s); the sweep rests a beat between passes. */
export const DROP_SWEEP_S = 2.6;
export const DROP_SPARK_LAP_S = 3.2;
/** Strength of the moving light at each level: the held-Trainer board's ready light is quieter. */
export const DROP_MOTION_STRENGTH = Object.freeze({ hover: 1, ready: 0.55 });

export const DROP_LIGHT_VERTEX = /* glsl */ `
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`;

export const DROP_LIGHT_FRAGMENT = /* glsl */ `
precision highp float;
varying vec2 vUv;
uniform vec2 uPlane;      // the plane's size, px (zone + halo each side)
uniform vec2 uHalf;       // the zone's half size, px
uniform float uRadius;    // its corner radius, px
uniform vec3 uLight;      // the side's light colour, 0..1
uniform float uTime;      // seconds; held while motion is off
uniform float uStrength;  // 0 still … 1 the hover well
uniform float uSweepS;
uniform float uLapS;

float roundBox(vec2 p, vec2 halfSize, float r) {
  vec2 q = abs(p) - halfSize + vec2(r);
  return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - r;
}

void main() {
  vec2 p = (vUv - 0.5) * uPlane;
  float d = roundBox(p, uHalf, uRadius);
  float inside = 1.0 - smoothstep(-1.5, 0.5, d);

  // Sweep: a slanted band crossing the floor left to right, then a rest before the next pass.
  float reach = uHalf.x + uHalf.y * 0.6;
  float phase = fract(uTime / uSweepS) * 1.35;
  float centre = mix(-reach - 40.0, reach + 40.0, clamp(phase, 0.0, 1.0));
  float s = p.x + p.y * 0.6;
  float band = exp(-pow((s - centre) / 38.0, 2.0)) * step(phase, 1.0);
  // Brighter toward the near edge, like the floor light under it.
  float near = 0.55 + 0.45 * smoothstep(uHalf.y, -uHalf.y, p.y);
  vec3 sweep = uLight * band * near * inside * 0.28;

  // Rim sparks: two heads half a lap apart, each with a short fading tail, on the outline.
  float rim = exp(-pow(d / 2.2, 2.0));
  float angle = atan(p.y / uHalf.y, p.x / uHalf.x);
  float turn = fract(uTime / uLapS) * 6.2831853;
  float sparks = 0.0;
  for (int i = 0; i < 2; i++) {
    float head = turn + float(i) * 3.1415927;
    float behind = mod(head - angle, 6.2831853);
    sparks += exp(-behind * 5.0) * (1.0 - step(3.0, behind));
  }
  vec3 spark = mix(uLight, vec3(1.0), 0.6) * rim * sparks * 0.9;

  vec3 colour = (sweep + spark) * uStrength;
  gl_FragColor = vec4(colour, 1.0);
}
`;
