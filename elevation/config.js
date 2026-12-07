// config.js — theme presets and physics/visual tunables.
//
// The scene reads as an *energy landscape* for an energy-based model: a smooth
// multi-basin surface where the ball is a state descending the energy gradient
// into a low-energy well. The `ebm` theme is the one in use; embed.js spreads it
// and overrides the backdrop to white and the particle to a faceted logo-colour gem.

export const THEMES = {
  // Energy-based-model diagram: pale frosted background with faint contours, a
  // shaded slate quad-surface with peaks + a deep central well, and a glowing
  // amber particle that settles at the low-energy minimum.
  ebm: {
    background: '#e9edf3',
    transparent: true,
    bodyClass: 'ebm',
    fog: { color: '#e9edf3', near: 130, far: 320 },

    // Flat, paper-toned fill so the line work reads as a pencil drawing rather
    // than a shaded CG surface; it still occludes the back of the mesh. Kept
    // light + near-flat (tiny height tint) so there are no dark spots.
    surface: { enabled: true, colorLow: '#dde4ee', colorHigh: '#eef2f8', roughness: 0.97, metalness: 0.0 },

    // Graphite grid lines — the "pencil" of the sketch.
    wireframe: { color: '#2a3038', opacity: 0.45 },

    // No glowing point cloud on this theme — the surface + grid carry it.
    points: { enabled: false, colorLow: '#ffffff', colorHigh: '#ffffff', size: 1, opacity: 0, additive: false },

    // Matte particle with faint construction lines drawn on it, so its rotation
    // is visible as it rolls (a plain matte sphere shows no spin).
    ball: { style: 'matte', color: '#23262e', line: '#7b8494', roughness: 0.88, lon: 6, lat: 4 },
    shadow: { color: '#1c2128', opacity: 0.45, additive: false },

    bloom: { enabled: false, strength: 0, radius: 0.5, threshold: 0.9 },
    env: { intensity: 0.35 },
  },
};

// Dark companion to `ebm` — the same pencil-sketch language, inverted onto a
// near-black stage. The fill sits just above the page colour so the disc reads
// as part of the page (and still occludes the back of the mesh via depth),
// while a whitish-grey grid carries the line work. embed.js fades the rim into
// the page background and overrides the particle to a faceted logo-colour gem.
THEMES.ebmDark = {
  ...THEMES.ebm,
  background: '#14151a',
  fog: { color: '#14151a', near: 130, far: 320 },
  // Unlit fill (see terrain.js — toneMapped:false, so these hexes reach the
  // screen verbatim): contour carved by shading, mirroring the light theme's
  // contrast exactly. There, the disc is a slightly darker sheet than the
  // page — flats a touch below page white, valleys coolest and darkest,
  // peaks back up to ~page, nothing ever lighter than the page. Same here,
  // inverted in lightness: valleys pool toward deep black (#07080c), the
  // zero-plane sits a whisper below the page, peaks return to the page
  // colour — and NOTHING renders lighter than the page: depth-as-darkness
  // gives the contour, and anything lifted reads as a sheet laid over the
  // page.
  surface: { ...THEMES.ebm.surface, unlit: true, colorLow: '#050609', colorHigh: '#14151a' },
  // Whitish cool-grey grid; much lower opacity than the light theme — light-
  // on-dark lines read far louder than dark-on-light. Kept UNIFORM across
  // nearly the whole disc, like the light theme's ink: a dim band that starts
  // mid-disc turns the interior into a bright plate fading at the edges — a
  // spotlight — and the disc stops feeling like part of the page. So the
  // base opacity is low everywhere, and edgeDim (see terrain.js) trims only
  // the narrow rim zone where grazing-angle line stacking would otherwise
  // sum to a white haze on the near-black page.
  //
  // The grid is also dark mode's ONLY dim-viewing channel: the fill's whole
  // tonal range sits below the page colour, i.e. in the bottom ~20 8-bit
  // steps a dimmed screen crushes first, so on a dim display the lines are
  // what keeps the landscape legible at all. 0.25 is that balance — tuned
  // down from 0.30 for bright rooms, up from 0.17 after dim-light review,
  // then up again from 0.22 because dark reads fainter than light at the
  // same alpha on the same monitor. Thin lines can afford brightness a
  // broad wash can't.
  //
  // DON'T chase light mode's contrast number here. Light's ink over its fill
  // is 2.46:1 and this is 1.76:1, but matching them was tried side by side
  // (0.28/#d0d5df + edgeDim.start out at 0.80R, ~2.03:1) and reverted: the
  // brighter, more-uniform grid made the disc read as a plate laid over the
  // page rather than part of it, and it visibly worsened the shimmer. Thin
  // light-on-dark lines crawl because AA coverage jitter lands on the steep
  // part of the sRGB curve near black — adjacent pixels along one line differ
  // ~2.5x in luminance there vs ~1.2x in light mode — so every step brighter
  // costs static. Parity in contrast is not parity in appearance; trust the eye.
  wireframe: { color: '#c3c8d2', opacity: 0.25, edgeDim: { start: 0.72, end: 0.96, level: 0.6 } },
  ball: { ...THEMES.ebm.ball, line: '#9aa3b4' },
  // True contact shadow, same story as the light theme: ball blocks light,
  // ground darkens, ball has weight. This used to be impossible — the old
  // fill rendered valleys below ~#0f0f13 (tone-mapping crush), leaving a dark
  // blob nothing to subtract — and the light-grey halo compromise dates from
  // then. With the ground now rendering as the page (#14151a) there is room
  // to darken, and a brightening halo would be the one light-on-dark wash
  // left in the scene. Near-black with the page's cool hue, not #000 (reads
  // as a hole punched in the page).
  shadow: { color: '#07080b', opacity: 0.45, additive: false },
};

// World + simulation tunables. Distances are in scene units; the terrain spans
// roughly [-SIZE/2, SIZE/2] on both X and Z. Kept small + bowl-shaped so the
// ball stays inside a contained dish and is always visible.
export const CONFIG = {
  // --- Terrain (the energy surface) ---
  size: 112,           // world extent of the bounding square
  segments: 52,        // grid resolution per side (segments+1 verts per side)
  shape: 'circle',     // 'circle' clips the grid/surface to a disc; 'square' = full square
  radius: 53,          // disc radius when shape === 'circle'
  edgeLock: 0.66,      // pin the surface to 0 from this fraction of the radius out to the rim
                       // (flat locked edge — the landscape always slopes back down to it)
  baseBowl: 0.08,      // very gentle outward bowl; the features below carry the shape
  featureAmp: 11,      // master amplitude scale for the landscape features
  morphSpeed: 1.8,     // overall drift speed of the hills/valleys (higher = quicker)
  // Soft height limits: keep dips/peaks shallow enough that you never see the
  // underside of a deep "pouch". Smooth (no hard crease); softness = sharpness.
  clamp: { min: -12, max: 13, softness: 0.32 },

  // Many small hills and valleys, generated procedurally and scattered across
  // the disc with alternating signs. Each drifts continuously (terrain.js morph)
  // so the gradient is always moving. amp is a fraction of featureAmp.
  featuresAuto: {
    count: 20,
    amp: [0.55, 0.95],   // |amplitude| fraction per bump
    sigma: [7, 12],      // small radii → fine-grained relief
    spread: 0.64,        // placed within this fraction of the radius
    jitter: 9,           // how far each wanders
    ampJitter: 0.4,      // how much each rises/sinks over time
  },

  // Depth taper: scale each feature's height by where its centre sits front↔back
  // (the camera is on +Z, so +Z is nearest). Front hills are kept short so they
  // never rise up and hide the ball; back hills can go taller so the landscape
  // still reads dramatic. Applied per-feature by its centre z, so the analytic
  // gradient the ball rides stays exact. Set to null to disable.
  depthTaper: {
    front: 0.5,          // height scale for features nearest the camera (+ref)
    back: 1.15,          // height scale for features farthest away (−ref)
    ref: 42,             // z at which front/back reach their extremes (clamped)
  },

  // --- Ball physics (a state descending the energy gradient) ---
  ball: {
    radius: 3.8,
    gravity: 230,      // pulls the ball down-slope (scales gradient → acceleration)
    friction: 3.4,     // velocity damping per second — settles smoothly, no ping-pong
    maxSpeed: 68,      // clamp to keep it in the dish (high enough that a hard throw isn't chopped)
    flickScale: 1.5,   // multiplier on release velocity from a drag — throws carry real momentum
    spin: true,        // roll the ball to match motion
    edgePush: 225,     // hidden inward force strength (higher = tilts inward more firmly)
    edgePower: 0.7,    // falloff exponent; <1 = wider band (felt further from the rim)
  },

  // --- Camera (fixed, fairly top-down so wells stay visible) ---
  camera: {
    distance: 116,
    height: 96,        // ~40° look — enough relief, but top-down enough to hide undersides
    fov: 48,
    drift: { ampX: 3.5, ampZ: 2.5, speed: 0.08 }, // subtle Lissajous breathing
  },
};
