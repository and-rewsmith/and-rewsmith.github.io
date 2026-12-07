// Mounts the interactive energy-landscape widget into the lamulent hero.
// Tuned to the site's clean white look (white backdrop, no frosted paper).

import * as THREE from 'three';
import { ElevationWidget } from './widget.js';
import { THEMES, CONFIG } from './config.js';

// The ball's facet palette IS the page palette: the --c-* variables (and the
// --logo-stroke seam) are read from CSS at mount, so the gem, the logo
// triangles, and the diagrams always agree — in both themes, and after any
// future palette edit. Fallbacks cover a missing stylesheet.
const PALETTE_VARS = ['--c-pink', '--c-mint', '--c-orange', '--c-purple', '--c-teal', '--c-yellow', '--c-blue'];
const PALETTE_FALLBACK = ['#ef476f', '#06d6a0', '#f78c6b', '#9b5de5', '#0cb0a9', '#ffd166', '#6a8eea'];
// Parse '#rrggbb' or 'rgb(r, g, b)' (computed custom properties come back in
// either form) into [r, g, b].
function rgbOf(str) {
  const s = (str || '').trim();
  if (s[0] === '#' && s.length >= 7) {
    return [parseInt(s.slice(1, 3), 16), parseInt(s.slice(3, 5), 16), parseInt(s.slice(5, 7), 16)];
  }
  const m = s.match(/rgba?\(([^)]+)\)/);
  return m ? m[1].split(',').slice(0, 3).map(Number) : null;
}

// The facets use the mode's palette. In light mode the ball wears the logo
// colours verbatim; in dark mode the page palette is lifted toward pastel so it
// vibrates on near-black, but on the ball's lit 3D stage those brights glare —
// so we pull each facet a little darker (toward black) just for the gem.
function ballPalette(isDark) {
  const cs = getComputedStyle(document.documentElement);
  const k = isDark ? 0.78 : 1; // dark-mode dimming factor (1 = unchanged)
  return PALETTE_VARS.map((name, i) => {
    const rgb = rgbOf(cs.getPropertyValue(name)) || rgbOf(PALETTE_FALLBACK[i]);
    return `rgb(${Math.round(rgb[0] * k)}, ${Math.round(rgb[1] * k)}, ${Math.round(rgb[2] * k)})`;
  });
}

// Build the hero theme for the current mode. Light fades into white; dark
// fades into the page's near-black. Either way the particle is a faceted
// triangle gem in the logo palette, seamed with the logo's stroke colour.
function buildTheme(isDark) {
  const base = isDark ? THEMES.ebmDark : THEMES.ebm;
  const css = getComputedStyle(document.documentElement);
  // Read --bg rather than hardcoding it: this colour feeds the scene fog, so if
  // it drifts from the page background the landscape's rim grows a visible halo.
  const bg = css.getPropertyValue('--bg').trim() || (isDark ? '#14151a' : '#f4f4f4');
  const seam = css.getPropertyValue('--logo-stroke').trim()
    || (isDark ? '#0d0e12' : '#2b2b2b');
  return {
    ...base,
    background: bg,
    bodyClass: null,                            // no paper backdrop — the panel matches the page
    fog: { color: bg, near: 130, far: 340 },    // edges fade into the page colour
    // Square grid as in the shared default, drawn on every second row and
    // column of an 88-cell grid (config.segments below): lines ~2.5 apart
    // (default 2.15), over a finer fill.
    //
    // The look below was picked by the owner on 2026-11-07/08 with a local
    // slider tuner (not committed), over many rounds. What each part does:
    //
    //   wireframe.solid   lines are drawn as their colour over the page and
    //                     then opaque (terrain.js LINE_SOLID), so the fill's
    //                     shadows do not show through and dim them (owner:
    //                     "I don't want the lines to fade"). 0.23 opacity.
    //   wireframe.facing  the lines' own shadow: on ground turned away from
    //                     the viewer (the far side of a crest) they keep 0.55
    //                     of their strength, from r = 0.2 (terrain.js
    //                     _addLineDepth), and shift toward a mid grey
    //                     (#a6a6ab, 0.8), so that side reads as shade rather
    //                     than as lines gone. No near/far ramp (depth) and no
    //                     lift on slopes facing the viewer: tried, and the
    //                     owner wanted even lines.
    //   wireframe.spacing lines fade out as the gap to their neighbour on
    //                     screen closes from 4 to 1.5 device pixels (terrain.js
    //                     _addLineSpacing). 1px lines that close alias into
    //                     moire bands that crawl as the hills move (owner saw
    //                     it with the grid turned up). The rim fade (base
    //                     edgeDim) is the other fade left, also by request.
    //   stride 1 (every line, ~1.25 apart) was tried and dropped.
    //
    // Measured 2026-11-06 for the depth/facing cues of that day (since
    // replaced, above): the disc's mean luminance moved by 1-2%, the page
    // outside it not at all. Tried and dropped then: the fill fading toward
    // the page with distance, and darker fill in valleys from the height
    // against the local mean (2-3 levels at most, not visible).
    wireframe: { ...base.wireframe, stride: 2, opacity: 0.23, solid: true, facing: { level: 0.55, from: 0.2, tint: '#a6a6ab', tintMix: 0.8 }, spacing: { from: 1.5, to: 4, level: 0 } },
    // The fill is shaded by slope (terrain.js _slopeTint), lit from the front
    // left ([-0.7, 0.8, 0.65]; it sat behind the hills, at z -0.5, until
    // 2026-11-07, so the faces toward the viewer were the dark ones). Shadow
    // only: slopes facing away from the light go toward colorLow (#0b0d13,
    // a slightly lifted, cool black) at gain 4, as far as floor 0; lit slopes
    // stay at the flat-ground colour, a touch under the page (flat 0.96).
    // Lifting them toward the page read as a pale glow on the hills. soft
    // 0.25 starts the shadow gradually: on a round hill the terminator is a
    // straight line along the ridge, and a hard start read as a crease. No
    // hilltop darkening (peakDim 0). edgeFade 0.62: the fill blends into the
    // page from there to the rim.
    surface: { ...base.surface, shade: 'slope', colorLow: '#0b0d13', light: [-0.7, 0.8, 0.65], flat: 0.96, gain: 4, soft: 0.25, highlights: false, peakDim: 0, floor: 0, edgeFade: 0.62 },
    // A dark band where the ground is seen nearly edge-on, just past each
    // crest (terrain.js _fillRim), so every hill has a shadow behind it.
    // Tried first as a light glow there; the owner wanted dark shadows.
    rim: { opacity: 0.32, width: 0.35, color: '#0e1116' },
    ball: { ...base.ball, style: 'facets', palette: ballPalette(isDark), line: seam, lineOpacity: 0.85, roughness: 0.82, detail: 1 },
    // No environment map: a hemisphere light on the ball stands in for it
    // (widget.js), and the page's load freeze loses the ~34 ms the map took
    // to build. Fitted 2026-11-11 against the map's render, ball at six
    // spots and turns, 1280x800: mean error 6.1 of 255 per channel, mean
    // bias -0.3 (without either, 23.4 darker). A second, directional light
    // only took the error to 5.9.
    env: { ...base.env, fill: { sky: '#ffffff', ground: '#888888', intensity: 1.5 } },
  };
}

// Landscapes picked by simulation. The first search (seeds 1–400 for 150 s,
// the best 8 for 10 min) picked 264, 377, 196, 329, 319 for this 12-bump
// layout at featureAmp 14, scored on how often the free-rolling ball, and any
// valley bottom a thrown ball could land in, is hidden behind a hill from
// this camera, and on how many distinct hills it shows.
// 2026-11-06, taller hills (featureAmp 16, below): the same seeds hid more.
// Re-scored the same way, seeds 1–400 for 60 s, the best 12 for 5 min, each
// at 1280×800 and at 375×812 (with the phones' old taller back). 264, 377 and 319
// still rank near the top; 196 and 329 hid the ball 7–10% of the time and
// were replaced by the next best, 398 and 299.
// Kept, 10 min per seed (desktop / phone):
//   ball hidden     2.9 ± 1.7% / 3.1 ± 1.7%  (0.7–5.8% per seed)
//   valleys hidden  4.2 ± 2.4% / 3.3 ± 1.8%  (worst seed 8.0%, worst minute 11.8%)
//   hills in view   4.7 on average (3.2–5.9 per seed)
// The old seeds at height 14, by the same code and the current ball: 0.9% /
// 0.6% ball, 1.7% / 0.8% valleys, 4.7 hills. So the taller hills hide the
// ball 3–5 times as often and the valleys 2.5–4 times; the ghost ball
// (below) shows it when they do. At 1280×800, 3 min per seed on the old
// seeds, height 15.5 hid the ball 3.4%, 16 hid 4.4%, 17 hid 6.7% and 20 hid
// 9.5%; 16 is the compromise.
// Re-run the search if featuresAuto, featureAmp, depthTaper, clamp,
// morphSpeed, minRms or the camera change; these numbers only hold for this
// config.
const HERO_SEEDS = [264, 377, 319, 398, 299];
// One seed per load, opening at a random moment in its first 5 minutes, so
// visits differ. 5 min in + 5 min on the page stays inside the 10 min tested
// (tested at morphSpeed 1.5: startTime is in seconds, scaled by the speed).
const seed = HERO_SEEDS[Math.floor(Math.random() * HERO_SEEDS.length)];
const startTime = Math.random() * 300;
const SMALL = window.matchMedia('(max-width: 640px)').matches; // phones: read once at load

// Zoom the camera in for the embed so the landscape reads large in the frame.
const config = {
  ...CONFIG,
  seed,
  startTime,
  // 88 (was 72; 100 on 2026-11-07, then 88 on 2026-11-08, owner's picks):
  // lines ~2.5 apart instead of 3.1, so the hills read
  // from the grid. At 100 the terrain update took 1.3 ms a frame (0.7 at
  // 72) at 1280x800, 61 fps either way.
  segments: 88,        // finer fill under the stride-2 grid (default 52)
  // Livelier ground than the shared defaults, so rolling the ball around is
  // a game: taller hills and deeper holes. featureAmp 16 (shared 11; 14 here
  // until 2026-11-06, owner: "more like that but taller hills"): every bump
  // 14% taller, the same 12 separate bumps. The clamp grows with the height.
  // The ball's gravity does not follow featureAmp, so the steeper slopes roll
  // it faster: dropped from every hilltop on the 5 seeds (3 moments each,
  // frozen, nudge off, ~490 runs), top speed 37.0 ± 8.8 -> 39.4 ± 10.1, and
  // 10% -> 25% of runs reach the cap of 50 (phones: 38.9 -> 42.2, 14% -> 37%).
  //
  // morphSpeed 1.5 (shared 1.8; 1.2 here until 2026-11-06, owner: "so the
  // ball is always moving on its own"). Rolling alone, 10 min per seed at
  // 1280×800, nudge on: the ball is nearly still (speed < 0.5) 4.1% of the
  // time at height 14 and morph 1.2, 3.7% at height 16, 2.5% at 16 and 1.5;
  // median speed while moving 3.1, 2.9, 3.3. The nudge does about half of
  // it: with the nudge off, nearly still 9.2% (old) and 5.0% (new), median
  // speed 1.5 and 2.1. Hills wander a shorter distance than the default
  // (jitter 6 vs 9).
  featureAmp: 16,
  morphSpeed: 1.5,
  // Back hills (far from the camera, −z) stand taller than front ones, so a
  // ball dropped off one has far to roll. depthTaper scales each bump by its
  // centre z: 0.5 at the front, 0.825 at the centre (as before), 1.3 at the
  // back, linear in between and reached at z = −32, about as far back as a
  // centre gets (terrain.js _depthScale). The clamp is the old one (−15 to
  // 16 at featureAmp 14) scaled with the height: −17 to 18 from the front to
  // the centre, rising at the back to 19.5 (terrain.js _clampMax).
  // Phones use the same values. They had their own, taller back (1.9, clamp
  // 26) until 2026-11-06; dropped once the desktop hills were already
  // taller (owner).
  // Tallest hill, mean (highest) over 10 min on each of the 5 seeds, at
  // height 14 with the old even taper -> now (desktop):
  //   back third    12.1 (15.9) -> 15.4 (19.4)
  //   middle third  10.4 (15.3) -> 11.4 (17.9)
  //   front third    8.0 (14.8) ->  8.4 (15.9)
  // Back hills can rise past the top of the hero box; the canvas bleed draws
  // them behind the buttons, fading out (bleedPx below).
  clamp: { ...CONFIG.clamp, min: -17, max: 18, back: 19.5 },
  depthTaper: { ...CONFIG.depthTaper, mid: 0.825, back: 1.3, ref: 32 },
  // Never let the interior go flat: when the hills sink together and the RMS
  // height of the interior drops below 5.7, scale them all back up to it
  // (terrain.js _applyReliefFloor). 5.7 is the old floor of 5 scaled with
  // the height (16 / 14), so it lifts the same flat moments as before. It
  // was set when 5 was just above the median RMS of the two flattest seeds
  // (264, 329: 4.4–4.5). Now it acts 16% of the time on desktop (0–50% per
  // seed; 264 most) (8% on phones with their old taller back);
  // the old seeds at height 14 had it on 31% of the time.
  minRms: 5.7,
  // Many separate hills and valleys: 12 bumps at least 16 apart, each the
  // opposite sign of its nearest neighbour (terrain.js _autoFeatures),
  // narrow enough (sigma 6–8.5) and wandering little enough that neighbours
  // never merge. The seeds above place 11 or 12, with 4–7 hills. Tried
  // 2026-11-06 and dropped: 7 bumps of sigma 9–11.5 (owner: too few) and 10
  // of 7.5–10 (owner preferred these many separate hills, only taller).
  // spread 0.6 keeps them inside the flat rim (edgeLock 0.66), where they
  // would be squashed. ampJitter stays below the smallest amp (0.55) so a
  // hill never briefly turns into a valley.
  // keepApart holds that spacing while they drift (terrain.js _keepApart):
  // any two at least 16 apart, two hills at least 24. Without it two hills
  // came within 4.5 (one lump) and a hill and valley within 0.2 (cancelled).
  featuresAuto: { ...CONFIG.featuresAuto, count: 12, minSpacing: 16, spread: 0.6, sigma: [6, 8.5], jitter: 6, ampJitter: 0.45, keepApart: true, hillSpacing: 24 },
  // Ball radius 3.2, 3.7 on phones (owner, 2026-11-07: "make the ball
  // smaller"; 20% under the 4.0 / 4.6 before, which were up from 3.6 on
  // both; shared default 3.8). Phones keep a larger ball for the thumb, and
  // the 76px touch grab zone (widget.js) does not shrink with it. The
  // contact shadow, the grab hit test, the rim and the screen-edge walls
  // all scale with the radius.
  //
  // Rolling (2026-11-06): longer rolls and throws that carry, at the same
  // speeds. Friction 1.8 (was the shared 3.4), and gravity at 0.7 of the
  // old pull (the shared 230 scaled by 11/14 for this hero's taller hills,
  // then by 0.7), so the lower friction does not also speed the ball up.
  // Measured on a frozen landscape, nudge off (5 seeds x 3 moments):
  //   dropped from every hilltop (328 runs):
  //     settles (last time at speed 1 or more)
  //                    median 3.6 s -> 5.6 s, 90% within 20 s -> 15 s
  //     rolls          41 -> 55 units
  //     top speed      36 -> 36 (mean); median speed while moving 4.3 -> 4.4
  //     turns back     0.7 -> 0.9 times a run: still settles, no ping-pong
  //   thrown at full speed (50) from every valley bottom (696 throws):
  //     travels        20 -> 40 units in 15 s
  // Rolling alone 50 min (nudge on), median speed while moving 2.4 -> 3.1,
  // 99th percentile 25 -> 27, below 0.5 for 5.3% -> 4.1% of the time.
  // Lower friction alone sped it up: 1.8 at full gravity took the top speed
  // after a drop from 36 to 43.
  //
  // Throw multiplier 2.0 (was the shared 1.5): pointer speed at release
  // times this is the throw speed, up to the cap. A mouse flick of 120px in
  // a quarter second already reached the cap at 1.5; the raise is for soft
  // flicks, which now reach it from 25 units/s of drag instead of 33.
  //
  // Speed cap 50 (shared 68), for rolling and throws alike: down a steep
  // slope the ball reached 62-67. Uncapped, it is above 50 for 0.006% of
  // free-rolling moving time, before and after the change above, so the cap
  // only trims the steepest runs. (Tried 25 and 35 first; owner chose 50.)
  //
  // A throw still cannot clear a hill, and that is now allowed (owner,
  // 2026-11-06: more momentum, fun to watch it drop around). From every
  // valley bottom in 8 directions at full speed, none went over one (climbed
  // 40% of its height and left on the far side), 0 -> 3 of 696 climbed 40%
  // and fell back, and rolling alone for 50 min never did. At the cap a
  // throw has the energy to climb about 10 units (50² / 2g; was 7), less
  // than a valley bottom to a hilltop. Getting over takes less gravity:
  // friction 1.2 at 0.35x the old pull let 0.3% over, and 0.8 at 0.3x (tried
  // 2026-11-06 and dropped) 3% at this cap, 18% at 68.
  //
  // The band around the hills stays flat and level, as on the live site.
  // A slight inward push acts on that flat band only: from the edge lock
  // (0.66 of the radius) out, linear, 30 at the rim (owner's pick; 40 was
  // too strong, the live site's push is 170-225 there). No slope there, so
  // it never pushes the ball uphill. Left at rest at the rim (5 seeds x 48
  // angles, nudge off, frozen landscape, 30 s), it ends at 0.59R (median)
  // with friction 3.4 and 1.8 alike; 26% -> 28% of runs carry on below 0.5R
  // down a hill, and 0 -> 2 of 240 passed the centre. Tried and dropped
  // 2026-11-06: a raised edge (a lip, a ramp tilted to the rim, a shelf) in
  // place of the push; the owner wants the edge flat.
  //
  // A ball that gets stuck is also moved by the landscape: once it has
  // stayed within 4 units of one spot for 1.5 s, a soft hill rises just off
  // it on the side away from the centre, up to 12 high, until it has rolled
  // 1.5 hill widths away; then the hill sinks (ball.js _updateNudge,
  // terrain.js nudge). Measured with no push (2ea151d7), over 50 min of
  // rolling alone (5 seeds), against a push of 20 from 0.85R:
  //   nearly still   34% -> 19% of the time
  //   left at rest at 0.8R or 0.93R, back inside 0.6R within 20 s:
  //                  64 -> 125 of 160
  //   over a hill    never, rolling or thrown at full speed (232 throws)
  // About 9 nudges a minute. Narrow screens also get walls at their edges
  // (widget.js _fitWalls).
  ball: {
    ...CONFIG.ball, radius: SMALL ? 3.7 : 3.2,
    gravity: CONFIG.ball.gravity * (CONFIG.featureAmp / 14) * 0.7, friction: 1.8, flickScale: 2.0,
    maxSpeed: 50, edgeStart: CONFIG.edgeLock, edgePush: 30, edgePower: 1,
    nudge: { stay: 4, delay: 1.5, offset: 0.6, max: 12, grow: 6, hold: 5, relax: 3, clear: 1.5 },
  },
  // Phones and tablets: tilting the device rolls the ball (tilt.js). Where
  // the sensor needs no prompt (Android), it is on from the start, whenever
  // the hero is on screen. On iOS it waits until the user is clearly playing
  // (two flicks of the ball or 4 s of hands-on time), then shows a pill to
  // tap for the sensor permission, never the system prompt by itself.
  //
  // strength 120 is below the push of a typical valley wall: gravity × the
  // steepest slope, averaged over 8 directions, is 105 / 159 / 221 (10th /
  // median / 90th percentile; 119 valley bottoms deeper than 3, seeds below
  // at 5 start times). Held at full tilt for 3 s from rest at a valley bottom
  // (8 directions, landscape frozen), then levelled, the ball ended up in
  // another place 53% of the time against 14% with no tilt, and moved a
  // median 20 units. At 60 (about 14 degrees): 28%, 4 units, so the
  // valleys win unless the phone is tipped well over. Measured with
  // friction 3.4 and gravity 181. When the ball's gravity dropped to 0.7x
  // (126.5) and friction to 1.8, strength went 120 -> 84, the same 0.7x, so
  // tilt against a valley wall balances as it did. Not re-measured. On flat
  // ground tilt's top speed is strength / friction: 84 / 1.8 = 47 (was 35),
  // under the cap of 50.
  tilt: {
    enabled: true,
    strength: 84,      // push at full tilt, same units as gravity (126.5 here)
    maxAngle: 25,      // degrees of tilt that count as full; more tilt pushes no harder
    deadZone: 3,       // degrees ignored, so a hand-held phone doesn't wobble the ball
    smoothing: 0.15,   // seconds; smooths out sensor jitter
    zeroOnStart: true, // the angle you hold the phone at when tilt starts counts as level
    pauseOnDrag: true, // tilt is off while a finger holds the ball
  },
  // lookY lifts the framing so the disc sits vertically centred with margin
  // top and bottom — otherwise the front rim hugs the bottom edge and the ball
  // gets clipped there when dragged forward.
  // Looks down at ~35° (height 77, distance 111; ~135 from the centre, as
  // before at 40°), so the hills read from more to the side. A ball in a
  // valley behind a tall hill is sometimes hidden; accepted by decision.
  // (Height 65 / fov 35 was tried 2026-11-07 and dropped: the owner kept
  // this framing.)
  camera: { ...CONFIG.camera, distance: 111, height: 77, fov: 36, lookY: -11 },
  // The landscape never renders narrower than the text column above it —
  // min(--text, viewport minus the page gutters). The widget dollies in and
  // lets the disc crop at the frame edges when the canvas is squat or
  // narrow. Read live so it tracks the CSS tokens.
  minVisualWidthPx: () => {
    const cs = getComputedStyle(document.documentElement);
    const text = parseFloat(cs.getPropertyValue('--text')) || 860;          // '860px'
    const padRem = parseFloat(cs.getPropertyValue('--pad')) || 2.5;         // '2.5rem'
    const padPx = padRem * (parseFloat(cs.fontSize) || 16);
    return Math.min(text, window.innerWidth - 2 * padPx);
  },
  // Let the dragged ball (and its contact shadow) render past the hero frame
  // instead of clipping: the canvas bleeds this far beyond the box — up
  // behind the CTA buttons, down over the caption, sideways only into space
  // the viewport actually has. The landscape gets the top bleed too, so tall
  // back hills are not cut at the top of the box; it stays cropped at the
  // box's sides and bottom (widget.js _renderBled). The hero text and
  // buttons stack above the canvas (index.html .hero), so hills pass behind
  // them. Hills at the clamp ceiling rise at most 53 px above the box
  // (1024×700; 50 at 1366×768, 39 at 1280×800, 7 at 375×812). fadeTop fades
  // the canvas in over its top 48 px, 72–120 px above the box: no clamped
  // hill reaches it, and a taller drawn hill fades out there instead of
  // ending in a straight line. A larger top bleed would put full-strength
  // hill lines behind the paragraph above the buttons.
  bleedPx: { top: 120, bottom: 160, side: 120, fadeTop: 48 },
  // Held ball (ball.js _aimAtCursor, _follow). The ball follows a point on
  // the pointer's ray that keeps to the ground it is on and, where that
  // ground ends at a hill's crest, moves on to the ground behind at up to
  // `slide` units/s, so dragging over a back hill rolls the ball down its
  // hidden far side instead of jumping or sticking on top. No follow delay:
  // the held ball sits under the pointer. A 180 ms trail (2026-11-06) read
  // as lag; the owner, 2026-11-11, preferred the ball simply picked up and
  // moved. The throw on release comes from the pointer's own motion, not
  // the ball's.
  drag: { slide: 120, mouseLagMs: 0, touchLagMs: 0 },
  // Touch drag: where the ball's centre settles, offsetPx above the finger
  // (ball.js _touchTarget). 0: on the finger. It was 60 until 2026-11-06,
  // so the finger never covered the ball.
  touchFollow: { offsetPx: 0 },
  // Drawing on the landscape (terrain.js drawing section, widget.js
  // _attachLift). Hovering shows a bump with its peak under the cursor; a
  // left press keeps it, a right press makes it a hole, a drag lays it along
  // the path. On touch: a sideways drag or a tap raises, a press held still
  // for longPress seconds digs. What is drawn holds, then sinks back to the
  // normal hills. Heights are world units; the hills here run to about 14.
  //   cell      grid spacing the drawn height is stored at (finer = more cost
  //             per stamp and per frame of fading)
  //   sigma     width of the preview and of what a press keeps (Gaussian
  //             sigma; half height at 1.18·sigma). Was 9 (0.16 of the
  //             radius), which spread a click over a patch ~21 across; 6.5
  //             puts half height within ~7.7 of the cursor
  //   height    preview height, and what a click or tap keeps
  //   aim       1: the bump's peak sits under the pointer (what reads as
  //             "here"); 0: the bump is centred on the visible ground under
  //             the pointer, its peak ~45 px above it, and in a valley the
  //             near wall hides most of it
  //   perPass   height each further pass of a drag adds on top, so going
  //             back and forth builds it taller, up to max or depth
  //   max       cap on drawn hills, depth on drawn holes (owner, 2026-11-06;
  //             there was no cap before). Soft: the ground bends over toward
  //             the cap and stops at 0.95 of it, and further passes make the
  //             hill or hole broader instead. The cap is on the drawn height
  //             alone, added after the landscape's soft clamp, so drawn on
  //             a hill or in a valley it adds to that.
  //             depth 15: a hole dug 51 deep near the front showed below
  //             the disc's front edge. For no point of a hole to show past
  //             the disc's outline, the line from the camera through it must
  //             cross height 0 inside the disc. Over the landscape's own
  //             front valleys (5 seeds, 600 s each), that allows a drawn
  //             depth of 21.6 at 1280×800 and 16.7 at 375×812, where a hole
  //             goes into a front-side valley 10 deep. 15 reaches 14.3.
  //             max 25: a full drawn hill at the back (on flat ground,
  //             reaching 23.8) peaks ~30 px above the buttons at 1280×800,
  //             in the top fade, and ~45 px below their top at 375×812.
  //             On a back hill of the landscape's own it stands higher
  //   widen     as it grows, the added bump's sigma grows by this much per
  //             unit of drawn height under the brush, so a big hill spreads
  //             into a mountain (flanks near 45°) instead of a spike, and a
  //             deep hole into a crater instead of a well
  //   hold      height added per second while a press stays in one spot
  //             (less as it widens)
  //   keep     seconds drawn ground stays at full height after its last
  //             stamp: long enough to see it and come back for another pass
  //   fadeIn    seconds over which the sinking eases in, so it starts gently
  //   fade      time constant of the exponential sinking after that. With
  //             2 / 1 / 3.5 a click's bump is half gone ~5 s after release
  //             and under 0.05 (from 8) by ~20 s, from 50 by ~27 s: slow
  //             enough that the ball rolls off it smoothly, quick enough
  //             that the landscape is back to its own hills soon after
  //   longPress touch: seconds a still press waits before it digs
  draw: {
    cell: 1.5, sigma: 6.5, height: 8, aim: 1, perPass: 3, max: 25, depth: 15, widen: 0.6,
    hold: 2.5, keep: 2, fadeIn: 1, fade: 3.5, longPress: 0.45,
  },
};

const mountEl = document.getElementById('energy-hero');

// The ball can settle in a valley behind a hill. Where terrain covers it, a
// faint copy of the gem shows through, so the decision is never lost from
// view. The copy only draws where it is BEHIND something (GreaterDepth): where
// the real gem is visible the two depths are equal and the copy stays off.
// As in /v2/hero.js, but fainter: 0.1 here against 0.36 there.
function ghostBall(widget) {
  const facet = widget.ball.mesh.children.find((o) => o.isMesh);
  if (!facet) return;
  const ghost = new THREE.Mesh(facet.geometry, new THREE.MeshBasicMaterial({
    vertexColors: true,
    transparent: true,
    opacity: 0.1,
    depthFunc: THREE.GreaterDepth,
    depthWrite: false,
    toneMapped: false,
  }));
  ghost.layers.set(1);   // the ball's render pass (see widget.js _renderBled)
  ghost.renderOrder = 5;
  facet.add(ghost);
}

function mount(isDark) {
  if (!mountEl) return;
  const widget = new ElevationWidget(mountEl, { theme: buildTheme(isDark), config });
  ghostBall(widget);
  window.__energyWidget = widget;
}


mount(document.documentElement.dataset.theme === 'dark');


// Re-theme when the user toggles dark mode. The widget bakes its theme at
// construction (no live setter), so tear down and rebuild — the particle
// resets to centre, which is fine here. A quick opacity dip masks the swap so
// it reads as part of the page's colour cross-fade rather than a hard cut.
window.addEventListener('themechange', (e) => {
  if (!mountEl) return;
  const dark = !!(e.detail && e.detail.dark);
  mountEl.style.transition = 'opacity 0.2s ease';
  mountEl.style.opacity = '0';
  setTimeout(() => {
    window.__energyWidget?.dispose();
    mount(dark);
    mountEl.style.opacity = '1';
  }, 210);
});
