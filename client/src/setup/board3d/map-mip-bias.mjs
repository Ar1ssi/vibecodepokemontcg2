// A sharper sample of a material's colour map on the tilted table. The tilt foreshortens the mat's
// overlay (the zone outlines) toward the far edge, and with a 2048 px raster on a ~900 px wide
// half the GPU's mip choice lands between two downscaled levels, so the thin outlines and labels go
// soft and grey. A negative LOD bias samples one notch finer; anisotropic filtering (set on the
// texture) keeps the foreshortened direction from aliasing. Pure strings, no three import.

/** How many mip levels finer the overlay samples. */
export const OVERLAY_MIP_BIAS = -0.75;

/** The colour-map fetch in three's `map_fragment` chunk. */
const MAP_FETCH = 'texture2D( map, vMapUv )';

/**
 * `fragmentShader` with its `#include <map_fragment>` replaced by `mapChunk` (three's
 * ShaderChunk.map_fragment) sampling the map at `bias`. Returns the shader unchanged when either
 * piece is missing (a three upgrade that renames them leaves the map as it was, not broken).
 */
export function withMapMipBias(fragmentShader, mapChunk, bias = OVERLAY_MIP_BIAS) {
  const include = '#include <map_fragment>';
  if (typeof fragmentShader !== 'string' || typeof mapChunk !== 'string') return fragmentShader;
  if (!fragmentShader.includes(include) || !mapChunk.includes(MAP_FETCH)) return fragmentShader;
  const biased = mapChunk.replace(MAP_FETCH, `texture2D( map, vMapUv, ${Number(bias).toFixed(2)} )`);
  return fragmentShader.replace(include, biased);
}
