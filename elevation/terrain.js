// terrain.js — analytic gaussian height-field rendered as a synced
// wireframe grid + glowing point cloud.
//
// The field is the sum of a few moving gaussian "features" (peaks when their
// amplitude is positive, valleys when negative) over a gentle outward bowl that
// keeps the ball framed. Because it's closed-form we get the exact gradient for
// free — that's what gives the ball clean, stable downhill physics — and
// morphing is just easing each feature's parameters toward new random targets.

import * as THREE from 'three';

export class HeightField {
  constructor(config, theme) {
    this.cfg = config;
    this.theme = theme;

    this.size = config.size;
    this.seg = config.segments;
    this.half = this.size / 2;
    this.step = this.size / this.seg;

    // Circular container clips the grid/surface to a disc; the ball also bounces
    // off this radius (see ball.js _clampToField).
    this.shape = config.shape || 'square';
    this.boundaryRadius = config.radius || this.half;

    // Locked edges: pin the surface to 0 near the rim so it always comes back
    // down. Flattening ramps from edgeLock·R out to the boundary radius.
    this._locked = this.shape === 'circle' && config.edgeLock !== false;
    this._lockEnd = this.boundaryRadius;
    this._lockStart = (config.edgeLock ?? 0.66) * this.boundaryRadius;

    // Soft height clamp keeps dips/peaks from getting deep enough to show their
    // undersides (smooth, so the gradient stays continuous for the physics).
    // clamp.back (optional): a higher ceiling at the back, see _clampMax.
    this._clamp = config.clamp || null;
    this._clampK = config.clamp?.softness ?? 0.32;

    // Front↔back height taper (see CONFIG.depthTaper): front features (toward
    // the camera on +Z) are scaled short so they don't occlude the ball; back
    // ones can go taller. Scaled by each feature's centre z, so it's a constant
    // multiplier per feature per frame → the analytic gradient stays exact.
    this._depthTaper = config.depthTaper || null;

    // config.seed (an integer) makes every random choice below repeatable:
    // the same seed always builds the same landscape and plays out the same
    // motion over time. Without it, a fresh one each load.
    this._random = config.seed != null ? mulberry32(config.seed) : Math.random;

    // Build the hills-and-valleys features. Each is anchored (so the overall
    // shape holds) but drifts continuously via slow sine oscillation, so the
    // gradient is always moving. Random freqs/phases keep them out of lockstep.
    const specs = config.featuresAuto ? this._autoFeatures(config.featuresAuto) : config.landscape;
    const TAU = Math.PI * 2;
    const sp = config.morphSpeed ?? 1; // overall drift-speed multiplier
    this.features = specs.map((spec) => ({
      spec,
      cx: spec.x, cz: spec.z,
      amp: config.featureAmp * spec.amp * this._depthScale(spec.z),
      sigma: spec.sigma,
      cut2: (_CUT * spec.sigma) ** 2,
      osc: {
        fx: this._rand(0.13, 0.32) * sp, px: this._rand(0, TAU),
        fz: this._rand(0.13, 0.32) * sp, pz: this._rand(0, TAU),
        fa: this._rand(0.09, 0.22) * sp, pa: this._rand(0, TAU),
        fs: this._rand(0.10, 0.24) * sp, ps: this._rand(0, TAU),
      },
    }));
    this._time = 0;

    // Relief floor (config.minRms, world units): the hills' heights rise and
    // sink out of step, and when several sink at once the interior went flat
    // (RMS height down to ~55% of its usual, for seconds at a time). Below the
    // floor, morph() scales every feature's amplitude up by one factor until
    // the interior's RMS height is back at it, capped at maxReliefScale. Above
    // the floor nothing changes. The amplitudes themselves are scaled, so
    // height() and gradient() stay exact and the ball rolls on what is drawn.
    // Sampled inside the edge lock, where the edge mask is 1.
    this._minRms = config.minRms || 0;
    this._maxReliefScale = config.maxReliefScale ?? 2.5;
    this.reliefScale = 1; // the factor applied this frame (read-only, for probing)
    this._rmsPts = [];
    for (let i = 0; i < 12; i++) {
      for (let a = 0; a < 24; a++) {
        const r = this._lockStart * (i + 0.5) / 12, th = (a + 0.5 * (i % 2)) / 24 * Math.PI * 2;
        this._rmsPts.push(r * Math.cos(th), r * Math.sin(th));
      }
    }

    // Transient local "lift": hovering raises the ground under the cursor
    // (and, without config.draw, so does a click), which relaxes back once
    // the pointer leaves. With config.draw it is the preview: a press keeps
    // exactly this bump (see drawStart), and its size comes from draw.sigma
    // and draw.height. Folded into the field (see height/gradient) so the
    // ball physics react to it as well.
    this._lift = { x: 0, z: 0, amp: 0 };
    this._liftTargetX = 0;
    this._liftTargetZ = 0;
    this._hovering = false;
    this._liftSigma = config.draw?.sigma ?? this.boundaryRadius * 0.16; // footprint of the raised area
    this._liftMax = config.draw?.height ?? 8;     // steady-state hover height
    this._liftPop = 13;                           // instant height from a click

    // Nudge: a soft hill that rises under a ball that has sat still, so the
    // landscape itself keeps it moving (driven by Ball, see cfg.ball.nudge).
    // Added AFTER the edge mask, unlike the lift: the mask flattens the rim
    // band, which is where a parked ball most needs a nudge.
    this._nudge = { x: 0, z: 0, amp: 0, sigma: this.boundaryRadius * 0.16 };
    this._bumpOut = [0, 0, 0];

    // Drawn ground (config.draw): hills and holes the user makes by pressing
    // and dragging. They hold for a moment, then sink back to 0. See the
    // drawing section below.
    // drawStrokes counts finished strokes (taps included), for anything that
    // wants to know the user has drawn.
    this.drawStrokes = 0;
    this._initDraw(config.draw);


    // config.startTime (seconds): begin the motion this far in, so one seed
    // can open on different moments of its run.
    if (config.startTime) { this._time = config.startTime; this.morph(0); }

    this._buildMeshes();
    this._buildGridConsts();
    this.update(true); // every vertex position/colour, for frame 0
  }

  // --- field math ---------------------------------------------------------

  // Sum of the features alone: no lift, edge mask or clamp.
  _featureSum(x, z) {
    let S = 0;
    for (const f of this.features) {
      const dx = x - f.cx;
      const dz = z - f.cz;
      const d2 = dx * dx + dz * dz;
      if (d2 > f.cut2) continue; // see _CUT below
      S += f.amp * Math.exp(-d2 / (2 * f.sigma * f.sigma));
    }
    return S;
  }

  // A transient gaussian bump {x, z, amp} of width sigma at (x, z): its
  // height and its gradient, written into _bumpOut as [g, dg/dx, dg/dz].
  _bump(b, sigma, x, z) {
    const o = this._bumpOut;
    if (b.amp <= 1e-3) { o[0] = o[1] = o[2] = 0; return o; }
    const dx = x - b.x, dz = z - b.z, s2 = sigma * sigma;
    const g = b.amp * Math.exp(-(dx * dx + dz * dz) / (2 * s2));
    o[0] = g; o[1] = -g * dx / s2; o[2] = -g * dz / s2;
    return o;
  }

  height(x, z) {
    return this._heightWith(x, z, this._bump(this._lift, this._liftSigma, x, z)[0], this._draw?.nodes);
  }

  // height() with `extra` in place of the lift and `nodes` as the drawn
  // ground. aimAt uses it to ask how high a bump would stand.
  //
  // With config.draw, the lift and the drawn ground (the user's layer, U)
  // are added AFTER the soft clamp, so the clamp limits only the
  // landscape's own hills. U has its own soft cap instead (draw.max for
  // hills, draw.depth for holes, see capDrawn). U is still scaled by the
  // edge mask, so it fades to 0 across the flat rim band. Without
  // config.draw the lift stays under the clamp, as before.
  _heightWith(x, z, extra, nodes) {
    let S = this._featureSum(x, z), U = extra;
    if (nodes) U += this._drawAt(x, z, false, nodes)[0];
    if (!this._draw) { S += U; U = 0; }
    // Locked edges: force the surface to 0 at the rim so it always comes back
    // down — hills/valleys live in the interior and slope into a flat rim.
    const m = this._locked ? this._edgeMask(Math.hypot(x, z)) : 1;
    let raw = this._locked ? m * S : this.cfg.baseBowl * (x * x + z * z) * 0.01 + S;
    raw += this._bump(this._nudge, this._nudge.sigma, x, z)[0];
    if (this._clamp) raw = softClamp(raw, this._clamp.min, this._clampMax(z)[0], this._clampK);
    return U ? raw + m * capDrawn(U, this._capHi, this._capLo) : raw;
  }

  // Returns [dH/dx, dH/dz]. Used by the ball to roll downhill. Mirrors
  // _heightWith term for term.
  gradient(x, z) {
    let S = 0, dSx = 0, dSz = 0;
    for (const f of this.features) {
      const dx = x - f.cx;
      const dz = z - f.cz;
      const d2 = dx * dx + dz * dz;
      if (d2 > f.cut2) continue;
      const g = f.amp * Math.exp(-d2 / (2 * f.sigma * f.sigma));
      const inv = 1 / (f.sigma * f.sigma);
      S += g;
      dSx += g * -dx * inv;
      dSz += g * -dz * inv;
    }
    // The user's layer: the lift, plus the drawn ground with config.draw.
    const lb = this._bump(this._lift, this._liftSigma, x, z);
    let U = lb[0], dUx = lb[1], dUz = lb[2];
    if (this._draw) { const dr = this._drawAt(x, z, true); U += dr[0]; dUx += dr[1]; dUz += dr[2]; }
    else { S += U; dSx += dUx; dSz += dUz; U = dUx = dUz = 0; }
    let raw, gx, gz, m = 1, dmx = 0, dmz = 0;
    if (this._locked) {
      // d/dx[ mask(r)·S ] = mask·dS + S·dmask/dr·(x/r)
      const r = Math.hypot(x, z);
      m = this._edgeMask(r);
      raw = m * S;
      gx = m * dSx; gz = m * dSz;
      if (r > 1e-5) {
        const dm = this._edgeMaskDeriv(r);
        dmx = dm * (x / r); dmz = dm * (z / r);
        gx += S * dmx;
        gz += S * dmz;
      }
    } else {
      raw = this.cfg.baseBowl * (x * x + z * z) * 0.01 + S;
      gx = this.cfg.baseBowl * 0.02 * x + dSx;
      gz = this.cfg.baseBowl * 0.02 * z + dSz;
    }
    const nb = this._bump(this._nudge, this._nudge.sigma, x, z); // after the mask, as in height()
    raw += nb[0]; gx += nb[1]; gz += nb[2];
    // Chain rule through the soft clamp: d(clamp(raw))/dx = clamp'(raw)·draw/dx.
    // The ceiling also moves with z (_clampMax), which adds dC/dhi·dhi/dz.
    if (this._clamp) {
      const [hi, dhi] = this._clampMax(z);
      const d = softClampDeriv(raw, this._clamp.min, hi, this._clampK);
      gx *= d; gz *= d;
      if (dhi) gz += softClampDHi(raw, this._clamp.min, hi, this._clampK) * dhi;
    }
    // The user's layer, after the clamp and through its cap:
    // d/dx[ mask·cap(U) ] = mask·cap'(U)·dU/dx + cap(U)·dmask/dx.
    if (U) {
      const c = capDrawn(U, this._capHi, this._capLo), dc = capDrawnDeriv(U, this._capHi, this._capLo);
      gx += m * dc * dUx + c * dmx;
      gz += m * dc * dUz + c * dmz;
    }
    return [gx, gz];
  }

  // Scatter many small bumps across the disc with alternating signs (hills +,
  // valleys −) for fine-grained relief. Uniform-in-disc placement via sqrt.
  //
  // With opt.minSpacing, bumps are kept at least that far apart (rejection
  // sampling, up to 400 tries each), and each takes the opposite sign of its
  // nearest neighbour, so hills sit next to valleys. Keeps a few distinct
  // hills instead of neighbours merging into one big hill or one big valley.
  // May place fewer than opt.count if the disc is full.
  _autoFeatures(opt) {
    const R = this.boundaryRadius * (opt.spread ?? 0.62);
    const out = [];
    const minD = opt.minSpacing ?? 0;
    for (let i = 0, tries = 0; out.length < opt.count && tries < opt.count * 400; tries++) {
      const ang = this._rand(0, Math.PI * 2);
      const rad = Math.sqrt(this._random()) * R;
      const x = Math.cos(ang) * rad, z = Math.sin(ang) * rad;
      let sign = i % 2 === 0 ? 1 : -1;
      if (minD > 0) {
        let near = null, nd = Infinity;
        for (const o of out) { const d = Math.hypot(o.x - x, o.z - z); if (d < nd) { nd = d; near = o; } }
        if (nd < minD) continue;
        if (near) sign = near.amp > 0 ? -1 : 1;
      }
      i++;
      out.push({
        x,
        z,
        amp: sign * this._rand(opt.amp[0], opt.amp[1]),
        sigma: this._rand(opt.sigma[0], opt.sigma[1]),
        jitter: opt.jitter,
        ampJitter: opt.ampJitter,
      });
    }
    return out;
  }

  // Radial window: 1 in the interior, smoothly → 0 at the boundary radius.
  _edgeMask(r) {
    const a = this._lockStart, b = this._lockEnd;
    if (r <= a) return 1;
    if (r >= b) return 0;
    const u = (r - a) / (b - a);
    return 1 - u * u * (3 - 2 * u);
  }

  _edgeMaskDeriv(r) {
    const a = this._lockStart, b = this._lockEnd;
    if (r <= a || r >= b) return 0;
    const u = (r - a) / (b - a);
    return -(6 * u * (1 - u)) / (b - a);
  }

  // --- morphing -----------------------------------------------------------

  morph(dt) {
    // Continuously drive every feature from slow sine oscillation, so the
    // gradient never stops moving. Anchored + sign-preserving so the landscape
    // keeps its hills-and-valleys character.
    this._time += dt;
    const t = this._time;
    const amp = this.cfg.featureAmp;
    for (const f of this.features) {
      const s = f.spec, o = f.osc;
      f.cx = s.x + s.jitter * Math.sin(t * o.fx + o.px);
      f.cz = s.z + s.jitter * Math.cos(t * o.fz + o.pz);
      f.sigma = s.sigma * (1 + 0.07 * Math.sin(t * o.fs + o.ps));
      f.cut2 = (_CUT * f.sigma) ** 2;
    }
    if (this.cfg.featuresAuto?.keepApart) this._keepApart(this.cfg.featuresAuto);
    for (const f of this.features) {
      const s = f.spec, o = f.osc;
      // Depth taper follows the feature as it drifts front↔back, easing its
      // height smoothly (see _depthScale). Uses the final centre z, so it
      // runs after _keepApart.
      f.amp = amp * (s.amp + s.ampJitter * Math.sin(t * o.fa + o.pa)) * this._depthScale(f.cz);
    }
    if (this._minRms) this._applyReliefFloor();

    // Ease the transient lift: while hovering, slide the bump toward the cursor
    // and ramp its height up; otherwise relax it back down.
    const lf = this._lift;
    if (this._hovering) {
      const kp = Math.min(1, dt * 14);
      lf.x += (this._liftTargetX - lf.x) * kp;
      lf.z += (this._liftTargetZ - lf.z) * kp;
      lf.amp += (this._liftMax - lf.amp) * Math.min(1, dt * 8);
    } else if (lf.amp > 0) {
      lf.amp -= lf.amp * Math.min(1, dt * 3.2);
      if (lf.amp < 1e-3) lf.amp = 0;
    }

    // Drawing: a held press grows and builds where it is; with no press,
    // drawn ground fades (see _drawFrame).
    if (this._draw && dt > 0) this._drawFrame(dt);
  }

  // Keep the drifting features apart (featuresAuto.keepApart). They are placed
  // minSpacing apart, but each wanders up to `jitter` from its spot, so two
  // hills came within ~5 of each other and read as one lump, and a hill and a
  // valley could land on top of each other and cancel out.
  //
  // After the drift, each pair is pushed apart until its separation, measured
  // along the line between the two features' HOME spots (spec.x/z), is at
  // least minSpacing (hillSpacing for two hills). The home line never
  // changes. Pushing along the current line between them instead flipped
  // direction when a hill and valley drifted through each other, and they
  // swapped sides in one frame (a 7.9-unit jump). A few passes, then the
  // centres are held inside the radius they could reach anyway; where the disc
  // is too crowded to meet the spacing, the passes get as close as they can.
  _keepApart(opt) {
    const F = this.features;
    if (!this._apartPairs) {
      const gapAll = opt.minSpacing ?? 0, gapHills = opt.hillSpacing ?? gapAll;
      this._apartPairs = [];
      for (let i = 0; i < F.length; i++) {
        for (let j = i + 1; j < F.length; j++) {
          const a = F[i].spec, b = F[j].spec, d = Math.hypot(b.x - a.x, b.z - a.z);
          if (d < 1e-6) continue;
          const need = a.amp > 0 && b.amp > 0 ? gapHills : gapAll;
          this._apartPairs.push({ a: F[i], b: F[j], ux: (b.x - a.x) / d, uz: (b.z - a.z) / d, need });
        }
      }
    }
    const reach = this.boundaryRadius * (opt.spread ?? 0.62) + (opt.jitter ?? 0);
    for (let pass = 0; pass < 4; pass++) {
      for (const p of this._apartPairs) {
        const sep = (p.b.cx - p.a.cx) * p.ux + (p.b.cz - p.a.cz) * p.uz;
        if (sep >= p.need) continue;
        const k = (p.need - sep) / 2;
        p.a.cx -= p.ux * k; p.a.cz -= p.uz * k;
        p.b.cx += p.ux * k; p.b.cz += p.uz * k;
      }
      for (const f of F) {
        const r = Math.hypot(f.cx, f.cz);
        if (r > reach) { f.cx *= reach / r; f.cz *= reach / r; }
      }
    }
  }

  // See _minRms in the constructor.
  _applyReliefFloor() {
    const P = this._rmsPts;
    let ss = 0;
    for (let i = 0; i < P.length; i += 2) { const h = this._featureSum(P[i], P[i + 1]); ss += h * h; }
    const rms = Math.sqrt(ss / (P.length / 2));
    const k = rms > 1e-6 ? Math.min(this._maxReliefScale, Math.max(1, this._minRms / rms)) : 1;
    this.reliefScale = k;
    if (k > 1) for (const f of this.features) f.amp *= k;
  }

  // --- transient lift (driven by the widget's hover/click handlers) -------

  hoverAt(x, z) {
    if (this._lift.amp < 0.05) { this._lift.x = x; this._lift.z = z; } // snap when fresh
    this._liftTargetX = x;
    this._liftTargetZ = z;
    this._hovering = true;
  }
  hoverEnd() { this._hovering = false; }

  // The nudge hill (see constructor). Ball moves it and sets its height.
  get nudge() { return this._nudge; }
  burst(x, z) {
    this._lift.x = this._liftTargetX = x;
    this._lift.z = this._liftTargetZ = z;
    this._lift.amp = Math.max(this._lift.amp, this._liftPop);
  }

  // --- drawing (config.draw; driven by the widget's press/drag handlers) --
  //
  // The hover bump is the preview, and a press keeps it: same place, shape
  // and height, so nothing jumps at the click. Dragging leaves the same bump
  // along the path, and each further pass over it adds draw.perPass, so
  // going back and forth builds it taller. A right press (or a long touch)
  // turns it into a hole of the same shape.
  //
  // Drawn height is stored as values on a coarse square grid of nodes,
  // draw.cell units apart, and read back through a cubic B-spline. The
  // spline is smooth (no steps between cells), its gradient comes out of the
  // same formula, so the ball rolls on exactly what is drawn, and each read
  // touches 16 nodes, so the cost per frame is the same however long the
  // user draws. A list of stamps would grow with every stroke instead.
  //
  // The spline blurs the nodes a little (a spread of cell²/3 each way). So
  // a stamp writes a slightly narrower, taller Gaussian into the nodes, and
  // the spline brings it back to the preview's own sigma and height.
  //
  // A stamp works in two parts. First it raises each node to at least the
  // ground as it was when the press began plus the bump, which is how the
  // preview is kept and laid along a path without piling up. Where the node
  // is already that high, it adds instead. That is what builds on a second
  // pass. So that a tall hill does not become a spike (or a deep hole a
  // narrow well), the adding bump widens with the drawn height already under
  // the brush: sigma² = preview sigma² + (draw.widen · height)². A Gaussian
  // of height H and sigma s is steepest at 0.61·H/s, so with widen 0.6 a big
  // hill's flanks level off near a slope of 1 (45°), like a mountain, and a
  // big hole becomes a crater.
  //
  // Drawn height has a fixed cap (owner, 2026-11-06; there was none
  // before): draw.max for hills, draw.depth for holes. It is soft. The
  // surface reads the drawn height through capDrawn, which bends over
  // smoothly toward the cap and never reaches it, and gradient() takes the
  // same curve's slope. The nodes themselves stop at 1.5 times the cap
  // (_NODE_CAP), where the surface stands at 0.95 of it. Once the nodes
  // under the brush are there, further passes only raise the nodes around
  // them, so more drawing makes a broader hill or crater, not a taller or
  // deeper one. A hole was dug 51 deep near the front and showed below the
  // disc's front edge; draw.depth is set so that cannot happen (embed.js).
  //
  // Drawn ground is temporary. Nothing fades while a press is down. After
  // release each node holds for draw.keep seconds from its last stamp, then
  // decays exponentially (time constant draw.fade), with the rate eased in
  // over draw.fadeIn seconds so the sinking starts gently. The grid itself
  // fades, so height(), gradient() and the mesh all agree.
  //
  // The drawn height is scaled by the edge mask, like the features, so it
  // fades to 0 across the flat rim band, but added after the soft clamp, so
  // it can pass the landscape's own limits (see _heightWith).

  get canDraw() { return !!this._draw; }

  _initDraw(opt) {
    this._draw = null;
    this._capHi = opt?.max ?? Infinity;   // soft cap on drawn hills (capDrawn)
    this._capLo = opt?.depth ?? Infinity; // and on drawn holes, as a positive depth
    if (!opt) return;
    const h = opt.cell ?? 1.5;
    const ext = this.boundaryRadius + 3 * h; // the disc plus room for the spline's reach
    const n = Math.ceil((2 * ext) / h) + 1;
    const sig = this._liftSigma, sn2 = sig * sig - (h * h) / 3; // node Gaussian, before the blur
    const sn = Math.sqrt(sn2);
    const spacing = sn / 3;
    this._draw = {
      h, n, x0: -ext,
      nodes: new Float32Array(n * n),
      snap: new Float32Array(n * n), // the nodes as they were when the press began
      last: new Float32Array(n * n), // fade clock at each node's last stamp
      clock: 0,                      // runs only while no press is down
      sn2,
      inv2s2: 1 / (2 * sn2),
      gain: (sig * sig) / sn2,       // node height per unit of surface height
      cut: 3.5 * sn,                 // a stamp ends here, under 0.3% of its peak
      // Stamps along a drag sit this far apart. Each adds passAmt·g; summed
      // along a line they make a ridge perPass high on the surface.
      spacing,
      passAmt: ((opt.perPass ?? 3) * spacing * sig) / (sn2 * Math.sqrt(2 * Math.PI)),
      hold: opt.hold ?? 2.5,
      widen: opt.widen ?? 0.6,
      // No node goes past this, in the stroke's direction: the cap times
      // _NODE_CAP. See _stamp.
      limHi: this._capHi * _NODE_CAP,
      limLo: this._capLo * _NODE_CAP,
      keep: opt.keep ?? 2,
      fadeIn: opt.fadeIn ?? 1,
      fade: opt.fade ?? 3.5,
      aim: opt.aim ?? 1,
      // Box of nodes that hold any height; reads outside it return 0 early,
      // and the fade skips everything when it is empty.
      i0: n, i1: -1, j0: n, j1: -1,
      brush: { active: false, x: 0, z: 0, sign: 1, amp: 0, carry: 0 },
    };
    this._drawOut = [0, 0, 0];
    this._bwx = [0, 0, 0, 0]; this._bwz = [0, 0, 0, 0]; // spline weights (scratch)
    this._bdx = [0, 0, 0, 0]; this._bdz = [0, 0, 0, 0]; // and their slopes
  }

  // Drawn height at (x, z), and with grad its slope, into _drawOut as
  // [h, dh/dx, dh/dz]. Uniform cubic B-spline over the node grid N.
  _drawAt(x, z, grad, N = this._draw.nodes) {
    const D = this._draw, o = this._drawOut;
    o[0] = o[1] = o[2] = 0;
    const u = (x - D.x0) / D.h, v = (z - D.x0) / D.h;
    const i = Math.floor(u), j = Math.floor(v);
    // Nodes i-1..i+2 and j-1..j+2 carry this point.
    if (i + 2 < D.i0 || i - 1 > D.i1 || j + 2 < D.j0 || j - 1 > D.j1) return o;
    if (i < 1 || j < 1 || i + 2 >= D.n || j + 2 >= D.n) return o;
    const t = u - i, s = v - j;
    const wx = _bsW(t, this._bwx), wz = _bsW(s, this._bwz);
    const n = D.n;
    let H = 0;
    if (!grad) {
      for (let b = 0; b < 4; b++) {
        const row = (j - 1 + b) * n + i - 1;
        H += wz[b] * (wx[0] * N[row] + wx[1] * N[row + 1] + wx[2] * N[row + 2] + wx[3] * N[row + 3]);
      }
      o[0] = H;
      return o;
    }
    const dx = _bsD(t, this._bdx), dz = _bsD(s, this._bdz);
    let Hx = 0, Hz = 0;
    for (let b = 0; b < 4; b++) {
      const row = (j - 1 + b) * n + i - 1;
      const a0 = N[row], a1 = N[row + 1], a2 = N[row + 2], a3 = N[row + 3];
      const rw = wx[0] * a0 + wx[1] * a1 + wx[2] * a2 + wx[3] * a3;
      const rd = dx[0] * a0 + dx[1] * a1 + dx[2] * a2 + dx[3] * a3;
      H += wz[b] * rw;
      Hx += wz[b] * rd;
      Hz += dz[b] * rw;
    }
    o[0] = H; o[1] = Hx / D.h; o[2] = Hz / D.h;
    return o;
  }

  // One stamp of the brush at (x, z): raise (sign +1) or dig (−1) each node
  // to the press-time ground plus a bump `amp` high, and where it is already
  // there, add `add` at the centre in a bump that is wider the higher (or
  // deeper) the drawn ground under the brush already is. Stamps wholly
  // outside the disc are skipped.
  _stamp(x, z, sign, amp, add) {
    const D = this._draw;
    // Width of the adding bump: sigma grows by draw.widen per unit of drawn
    // height under the brush (added in quadrature, so small hills keep the
    // preview's width). Its height is scaled by sn/s, so one pass along a
    // line still adds perPass on the ridge as it widens.
    const Hc = add > 0 ? Math.max(0, sign * this._drawAt(x, z, false)[0]) : 0;
    const w = D.widen * Hc, s2 = D.sn2 + w * w, inv2 = 1 / (2 * s2);
    const addC = add * Math.sqrt(D.sn2 / s2);
    const c = 3.5 * Math.sqrt(s2), c2 = c * c, cn2 = D.cut * D.cut;
    if (Math.hypot(x, z) > this.boundaryRadius + c) return;
    const h = D.h, n = D.n, N = D.nodes, S = D.snap, L = D.last;
    const top = amp * D.gain, lim = sign > 0 ? D.limHi : D.limLo;
    const ia = Math.max(0, Math.ceil((x - c - D.x0) / h)), ib = Math.min(n - 1, Math.floor((x + c - D.x0) / h));
    const ja = Math.max(0, Math.ceil((z - c - D.x0) / h)), jb = Math.min(n - 1, Math.floor((z + c - D.x0) / h));
    if (ia > ib || ja > jb) return;
    for (let j = ja; j <= jb; j++) {
      const dz = D.x0 + j * h - z;
      for (let i = ia; i <= ib; i++) {
        const dx = D.x0 + i * h - x, d2 = dx * dx + dz * dz;
        if (d2 > c2) continue;
        const k = j * n + i, g = d2 < cn2 ? Math.exp(-d2 * D.inv2s2) : 0;
        const lvl = sign * S[k] + top * g; // measured in the stroke's direction
        let cur = sign * N[k], ga = 0;
        if (cur < lvl) cur = lvl;
        else if (addC > 0) { ga = Math.exp(-d2 * inv2); cur += addC * ga; }
        if (cur > lim) cur = lim;
        N[k] = sign * cur;
        if (g > 0.02 || ga > 0.02) L[k] = D.clock;
      }
    }
    if (ia < D.i0) D.i0 = ia;
    if (ib > D.i1) D.i1 = ib;
    if (ja < D.j0) D.j0 = ja;
    if (jb > D.j1) D.j1 = jb;
  }

  // Per frame. During a press: the kept bump keeps growing toward full
  // height, as the preview would have, and a press held in one spot builds
  // on it (draw.hold per second). Otherwise: fade. The fade walks only the
  // box of nodes with height and empties the box once they are all 0.
  _drawFrame(dt) {
    const D = this._draw, br = D.brush;
    if (br.active) {
      br.amp += (this._liftMax - br.amp) * Math.min(1, dt * 8);
      this._stamp(br.x, br.z, br.sign, br.amp, D.hold * dt);
      return;
    }
    if (D.i1 < 0) return;
    D.clock += dt;
    const N = D.nodes, L = D.last, n = D.n, rate = dt / D.fade;
    let live = false;
    for (let j = D.j0; j <= D.j1; j++) {
      for (let k = j * n + D.i0, e = j * n + D.i1; k <= e; k++) {
        const v = N[k];
        if (v === 0) continue;
        const age = D.clock - L[k] - D.keep;
        if (age > 0) {
          const nv = v - v * rate * Math.min(1, age / D.fadeIn);
          N[k] = Math.abs(nv) < 1e-3 ? 0 : nv;
        }
        if (N[k] !== 0) live = true;
      }
    }
    if (!live) { D.i0 = D.j0 = n; D.i1 = D.j1 = -1; }
  }

  // Where to centre the preview or a stroke for a pointer ray: the point
  // where the ray meets the TOP of a full-height bump standing there, so the
  // bump's peak sits under the cursor (draw.aim 1; at 0 the bump is centred
  // on the visible ground under the cursor and its peak shows ~45 px above
  // it at 1280x800; in a valley much of it is hidden by the near wall). The
  // ground here leaves out the lift
  // itself, and during a press it uses the drawn ground as it was when the
  // press began. Both follow the cursor; counting them would pull the point
  // toward the camera as the bump grows under a still cursor. Marches the
  // ray in half-unit steps through the clamp's height range, then bisects.
  // Writes (x, y, z) into `out` and returns it, or null if the ray misses.
  aimAt(ray, out) {
    const D = this._draw;
    if (!D) return null;
    const o = ray.origin, d = ray.direction;
    if (d.y > -1e-4) return null;
    const nodes = D.brush.active ? D.snap : D.nodes, A = this._liftMax * D.aim;
    // Height range to search: the clamp's, widened by the tallest drawn node
    // (a spline value never passes its nodes) and the bump.
    let big = 0;
    for (let j = D.j0; j <= D.j1; j++) for (let k = j * D.n + D.i0, e = j * D.n + D.i1; k <= e; k++) big = Math.max(big, Math.abs(nodes[k]));
    const top = (this._clamp ? this._clamp.max : 40) + big + A + 1, bot = (this._clamp ? this._clamp.min : -40) - big - 1;
    const f = (t) => o.y + d.y * t - this._heightWith(o.x + d.x * t, o.z + d.z * t, A, nodes);
    let a = Math.max(0, (o.y - top) / -d.y);
    const end = (o.y - bot) / -d.y;
    if (f(a) <= 0) return null;
    let b = a;
    for (;;) {
      b = Math.min(end, a + 0.5);
      if (f(b) <= 0) break;
      if (b >= end) return null;
      a = b;
    }
    for (let k = 0; k < 20; k++) { const m = (a + b) / 2; if (f(m) > 0) a = m; else b = m; }
    return out.set(o.x + d.x * b, o.y + d.y * b, o.z + d.z * b);
  }

  // A stroke: drawStart where the press lands (sign +1 raises, −1 digs),
  // drawTo as it moves, drawEnd on release. With amp left out the press
  // takes over the preview as it stands (its spot and height) and the lift
  // drops to 0 in the same frame, so the surface does not move. Touch has
  // no preview and passes the height to start from.
  drawStart(x, z, sign, amp) {
    const D = this._draw;
    if (!D) return;
    const br = D.brush, lf = this._lift;
    if (amp == null) {
      amp = lf.amp;
      if (amp > 0.05) { x = lf.x; z = lf.z; }
    }
    lf.amp = 0;
    this._hovering = false;
    D.snap.set(D.nodes);
    br.active = true; br.x = x; br.z = z; br.sign = sign < 0 ? -1 : 1; br.amp = amp; br.carry = 0;
    this._stamp(x, z, br.sign, amp, 0);
  }

  drawTo(x, z) {
    const D = this._draw;
    const br = D?.brush;
    if (!br?.active) return;
    const dx = x - br.x, dz = z - br.z, len = Math.hypot(dx, dz);
    if (len < 1e-6) return;
    // Walk the segment; `carry` is the distance since the last stamp, so
    // slow moves (many short segments) stamp as often as one fast move.
    let d = D.spacing - br.carry;
    for (; d <= len; d += D.spacing) this._stamp(br.x + (dx * d) / len, br.z + (dz * d) / len, br.sign, br.amp, D.passAmt);
    br.carry = len - (d - D.spacing);
    br.x = x; br.z = z;
  }

  drawEnd() {
    const br = this._draw?.brush;
    if (!br?.active) return;
    br.active = false;
    this.drawStrokes++;
  }

  // Front↔back height multiplier for a feature centred at depth `cz`. The
  // camera is on +Z, so +ref is the front (nearest) → `front` scale, −ref is
  // the back (farthest) → `back` scale, clamped beyond. Linear from front to
  // `mid` at z = 0 and from `mid` to back, so the back can grow without
  // raising the middle; `mid` defaults to halfway (one straight line).
  // 1 if disabled.
  _depthScale(cz) {
    const dt = this._depthTaper;
    if (!dt) return 1;
    const ref = dt.ref ?? this.boundaryRadius * 0.8;
    const mid = dt.mid ?? (dt.front + dt.back) / 2;
    const u = Math.max(-1, Math.min(1, cz / ref)); // 1 at front, −1 at back
    return u >= 0 ? mid + (dt.front - mid) * u : mid + (mid - dt.back) * u;
  }

  // Clamp ceiling at depth z, and its z-derivative: [hi, dhi/dz]. clamp.max
  // from the front up to the centre, rising to clamp.back at z = −ref (the
  // depth taper's ref) with a smoothstep, so tall back hills are not flattened
  // while front and middle hills keep the lower ceiling. clamp.max everywhere
  // if clamp.back is unset.
  _clampMax(z) {
    const c = this._clamp, out = (this._hiOut ??= [0, 0]);
    out[0] = c.max; out[1] = 0;
    if (c.back == null || z >= 0) return out;
    const ref = this._depthTaper?.ref ?? 42, u = -z / ref;
    if (u >= 1) { out[0] = c.back; return out; }
    out[0] = c.max + (c.back - c.max) * u * u * (3 - 2 * u);
    out[1] = -(c.back - c.max) * 6 * u * (1 - u) / ref;
    return out;
  }

  _rand(a, b) { return a + this._random() * (b - a); }

  // --- polar grid (wireframe.style === 'polar') --------------------------

  // `rings` evenly spaced circles from the centre to the rim, all drawn at
  // full strength, and spokes in levels. `spokes / 4` spokes run from the
  // centre; once the gap between neighbours along a ring passes 1.4 ring
  // spacings, a new spoke starts halfway between each pair, up to `spokes`
  // in total. Each new spoke fades in over two ring spacings from where it
  // starts, so there is no visible seam where it begins.
  //
  // Tried and dropped: one fixed set of spokes from the centre (they sum to
  // a bright spot where they meet), fading the spokes near the centre (the
  // inner rings then read as a lone circle), fading rings and spokes
  // together (a blank middle), and new spokes that start at full strength
  // (a seam where each level begins).
  _buildPolar(opt) {
    const R = this.boundaryRadius * 0.995;
    const rings = opt.rings ?? 20;
    const gap = R / rings;                  // ring spacing
    const segLen = opt.segLen ?? 1.0;       // sample spacing along each line
    const xz = [];
    const weight = [];  // per-vertex line brightness, 0..1
    const index = [];
    const line = (pts, closed, w) => {
      const start = xz.length / 2;
      for (const [x, z] of pts) { xz.push(x, z); weight.push(w ? w(Math.hypot(x, z)) : 1); }
      const m = pts.length;
      for (let s = 0; s < m - 1; s++) index.push(start + s, start + s + 1);
      if (closed) index.push(start + m - 1, start);
    };
    for (let k = 1; k <= rings; k++) {
      const r = k * gap;
      const segs = Math.max(24, Math.ceil((2 * Math.PI * r) / segLen));
      const pts = [];
      for (let s = 0; s < segs; s++) {
        const th = (s / segs) * Math.PI * 2;
        pts.push([Math.cos(th) * r, Math.sin(th) * r]);
      }
      line(pts, true);
    }
    const maxSpokes = opt.spokes ?? 40;
    // spokeLevels: false draws exactly `spokes` full-length spokes from the
    // centre, with no added levels: a few straight lines over the rings.
    const base = opt.spokeLevels === false ? maxSpokes : Math.max(4, Math.round(maxSpokes / 4));
    const maxArc = gap * 1.4;
    const fadeLen = gap * 2;
    for (let c = base; c > 0 && c <= maxSpokes; c *= 2) {
      const r0 = c === base ? 0 : ((c / 2) * maxArc) / (2 * Math.PI);
      if (r0 >= R) break;
      const steps = Math.max(1, Math.ceil((R - r0) / segLen));
      // spokeOpacity: spokes drawn at this fraction of the rings' opacity.
      const sw = opt.spokeOpacity ?? 1;
      const fadeIn = c === base ? () => sw : (r) => {
        const u = Math.min(1, Math.max(0, (r - r0) / fadeLen));
        return sw * u * u * (3 - 2 * u);
      };
      for (let s = 0; s < c; s++) {
        if (c !== base && s % 2 === 0) continue; // drawn by a lower level
        const th = (s / c) * Math.PI * 2;
        const pts = [];
        for (let t = 0; t <= steps; t++) {
          const r = r0 + ((R - r0) * t) / steps;
          pts.push([Math.cos(th) * r, Math.sin(th) * r]);
        }
        line(pts, false, fadeIn);
      }
    }
    const count = xz.length / 2;
    const pos = new Float32Array(count * 3);
    for (let v = 0; v < count; v++) { pos[v * 3] = xz[v * 2]; pos[v * 3 + 2] = xz[v * 2 + 1]; }
    // `lift` raises the lines a hair above the fill: these vertices fall
    // between grid vertices, and in a valley the fill's flat triangles sit
    // above the true surface, which would otherwise hide the line.
    return { pos, index, count, weight: new Float32Array(weight), lift: opt.lift ?? 0.2 };
  }

  _updatePolar() {
    const p = this._polar;
    const pos = p.pos;
    for (let v = 0; v < p.count; v++) {
      const o = v * 3;
      pos[o + 1] = this.height(pos[o], pos[o + 2]) + p.lift;
    }
    this._polarAttr.needsUpdate = true;
  }

  // Per-vertex fill colour from the surface's facing, as if lit from one
  // side. Slope from central differences on the grid (one-sided at the
  // edges); t = flat + gain·(n·L − flat ground's n·L), clamped to [0, 1],
  // so colorHigh (the page colour) is the ceiling and nothing glows.
  // With `all` false, only vertices in the disc (the fill draws no other).
  _slopeTint(all = true) {
    const n = this.seg + 1;
    const P = this._positions;
    const C = this._surfColors;
    const sl = this._slope;
    const lo = this._surfLow, hi = this._surfHigh;
    const g = this._grid;
    const LN = this._lineNormals; // the grid's normals, for wireframe.facing
    for (let j = 0; j < n; j++) {
      const j0 = j > 0 ? j - 1 : j, j1 = j < n - 1 ? j + 1 : j;
      for (let i = all ? 0 : g.in0[j], ie = all ? n - 1 : g.in1[j]; i <= ie; i++) {
        const i0 = i > 0 ? i - 1 : i, i1 = i < n - 1 ? i + 1 : i;
        const dx = (P[(j * n + i1) * 3 + 1] - P[(j * n + i0) * 3 + 1]) / ((i1 - i0) * this.step);
        const dz = (P[(j1 * n + i) * 3 + 1] - P[(j0 * n + i) * 3 + 1]) / ((j1 - j0) * this.step);
        // Normal of y = h(x, z) is (−dx, 1, −dz), normalised.
        const inv = 1 / Math.sqrt(dx * dx + 1 + dz * dz);
        const d = (-dx * sl.lx + sl.ly - dz * sl.lz) * inv;
        const o = (j * n + i) * 3;
        // soft: the shadow side starts quadratically (a² / (a + soft)
        // instead of a), so the terminator rolls in instead of drawing a
        // hard line. On a round hill the terminator is a straight line
        // along the ridge, and an abrupt one read as a crease.
        const a = d - sl.ly;
        const lit = sl.gain * (a < 0 && sl.soft ? -(a * a) / (sl.soft - a) : a);
        const up = sl.peakDim ? sl.peakDim * Math.max(0, P[o + 1]) / this.cfg.featureAmp : 0;
        const t = Math.min(1, Math.max(sl.floor, sl.flat - up + (sl.highlights ? lit : Math.min(0, lit))));
        C[o] = lo.r + (hi.r - lo.r) * t;
        C[o + 1] = lo.g + (hi.g - lo.g) * t;
        C[o + 2] = lo.b + (hi.b - lo.b) * t;
        if (LN) { LN[o] = -dx * inv; LN[o + 1] = inv; LN[o + 2] = -dz * inv; }
      }
    }
    if (LN) this._lineNormalAttr.needsUpdate = true;
  }

  // Depth cues for the grid lines, added to the line shader. Each scales
  // the line alpha; neither raises it anywhere except `depth.front`.
  //
  //   depth {front, back}: a factor that runs linearly from `front` at the
  //     near rim to `back` at the far rim, by distance from the camera. The
  //     distance is measured against the disc centre's, in disc radii, so it
  //     holds when the camera dollies in on narrow screens. Near lines are
  //     far apart and far lines are packed close, so this also moves light
  //     from where lines crowd (and crawl) to where they are sparse.
  //   facing {level, from}: dims the lines where the ground turns away from
  //     the camera, i.e. the far side of a hill just past its crest. With
  //     n the surface normal and v the direction to the camera,
  //     r = (n·v) / (up·v) is 1 on flat ground and 0 on ground seen edge-on;
  //     the alpha falls to `level` times as r falls from 1 to `from`. Ground
  //     facing the camera (r > 1) is left alone. There the lines crowd most,
  //     and the bright haze they made at each crest is what the dimming
  //     takes away, so the crest reads as an edge with ground behind it.
  //     tint (a colour) and tintMix (default 0.8 when a tint is set): lines
  //     shift toward `tint` as they go into that shadow, instead of only
  //     dimming.
  //
  // Chains any onBeforeCompile already on the material, so another addition
  // to the same shader can sit in its own function the same way.
  _addLineDepth(mat, depth, facing) {
    const prev = mat.onBeforeCompile, prevKey = mat.customProgramCacheKey;
    const R = this.boundaryRadius;
    mat.onBeforeCompile = (shader, renderer) => {
      if (prev) prev.call(mat, shader, renderer);
      shader.uniforms.uDepthR = { value: R };
      shader.uniforms.uDepthFront = { value: depth?.front ?? 1 };
      shader.uniforms.uDepthBack = { value: depth?.back ?? 1 };
      shader.uniforms.uFaceLevel = { value: facing?.level ?? 1 };
      shader.uniforms.uFaceFrom = { value: facing?.from ?? 0 };
      shader.uniforms.uShadeCol = { value: new THREE.Color(facing?.tint ?? '#ffffff').convertLinearToSRGB() };
      shader.uniforms.uShadeMix = { value: facing?.tint ? (facing.tintMix ?? 0.8) : 0 };
      shader.vertexShader = shader.vertexShader.replace('void main() {', `
        uniform float uDepthR; uniform float uDepthFront; uniform float uDepthBack;
        uniform float uFaceLevel; uniform float uFaceFrom;
        varying float vShade;
        varying float vDepthK;
        void main() {
          vec3 _toCam = cameraPosition - (modelMatrix * vec4(position, 1.0)).xyz;
          float _u = (length(_toCam) - length(cameraPosition)) / uDepthR;
          vDepthK = mix(uDepthFront, uDepthBack, clamp(0.5 + 0.5 * _u, 0.0, 1.0));
          vShade = 0.0;
          ${facing ? `
          vec3 _v = normalize(_toCam);
          float _r = dot(normalize(normal), _v) / max(_v.y, 1e-3);
          vShade = 1.0 - smoothstep(uFaceFrom, 1.0, _r);
          vDepthK *= mix(uFaceLevel, 1.0, smoothstep(uFaceFrom, 1.0, _r));` : ''}`);
      shader.fragmentShader = shader.fragmentShader
        .replace('void main() {', 'varying float vDepthK; varying float vShade; uniform vec3 uShadeCol; uniform float uShadeMix;\nvoid main() {')
        .replace('gl_FragColor = vec4(uColor, a);', 'gl_FragColor = vec4(uColor, a);\ngl_FragColor.a *= vDepthK;\ngl_FragColor.rgb = mix(gl_FragColor.rgb, uShadeCol, vShade * uShadeMix);');
    };
    mat.customProgramCacheKey = () => (prevKey ? prevKey.call(mat) : '') + (facing ? '|lineDepthFacing' : '|lineDepth');
  }

  // Fade grid lines where they crowd on screen (wireframe.spacing). Every
  // line is one device pixel wide, so where neighbouring parallel lines come
  // within a few pixels of each other (the foreshortened back of the disc,
  // the far side of a crest) some land on a pixel and some straddle two, and
  // the pattern of sharp and smeared lines reads as moire bands that crawl
  // as the hills move. This measures the gap where it happens instead of
  // guessing it from distance: per vertex, the step to the next row and the
  // next column, taken along the surface (its slope from the normal),
  // projected to device pixels; the gap between rows is the area of that
  // screen parallelogram over the row step's length, and likewise for
  // columns. A row keeps one z along its length, so in the fragment shader
  // fwidth of the world z is 0 on rows and not on columns: that picks the
  // gap that applies to the line being drawn.
  //
  //   spacing {from, to, level}: alpha runs from `level` at a gap of `from`
  //   device pixels to 1 at `to`. Device pixels, because the aliasing is
  //   in device pixels: a retina screen resolves lines twice as close.
  _addLineSpacing(mat, sp, cell) {
    const prev = mat.onBeforeCompile, prevKey = mat.customProgramCacheKey;
    this._lineViewport ??= { value: new THREE.Vector2(1, 1) };
    const vp = this._lineViewport;
    mat.onBeforeCompile = (shader, renderer) => {
      if (prev) prev.call(mat, shader, renderer);
      shader.uniforms.uViewport = vp;
      shader.uniforms.uCell = { value: cell };
      shader.uniforms.uSpFrom = { value: sp.from ?? 1.5 };
      shader.uniforms.uSpTo = { value: sp.to ?? 4 };
      shader.uniforms.uSpLevel = { value: sp.level ?? 0 };
      shader.vertexShader = shader.vertexShader.replace('void main() {', `
        uniform vec2 uViewport; uniform float uCell;
        varying vec2 vGap; varying vec2 vXZ;
        void main() {
          vec3 _n = normalize(normal);
          float _ny = max(_n.y, 0.05);
          vec3 _ox = vec3(uCell, -_n.x / _ny * uCell, 0.0);
          vec3 _oz = vec3(0.0, -_n.z / _ny * uCell, uCell);
          mat4 _mvp = projectionMatrix * modelViewMatrix;
          vec4 _c0 = _mvp * vec4(position, 1.0);
          vec4 _cx = _mvp * vec4(position + _ox, 1.0);
          vec4 _cz = _mvp * vec4(position + _oz, 1.0);
          vec2 _h = 0.5 * uViewport;
          vec2 _s0 = _c0.xy / _c0.w * _h;
          vec2 _dx = _cx.xy / _cx.w * _h - _s0;
          vec2 _dz = _cz.xy / _cz.w * _h - _s0;
          float _area = abs(_dx.x * _dz.y - _dx.y * _dz.x);
          // x: gap between rows (lines along x); y: gap between columns.
          vGap = vec2(_area / max(length(_dx), 1e-4), _area / max(length(_dz), 1e-4));
          vXZ = position.xz;`);
      shader.fragmentShader = shader.fragmentShader
        .replace('void main() {', 'uniform float uSpFrom; uniform float uSpTo; uniform float uSpLevel;\nvarying vec2 vGap; varying vec2 vXZ;\nvoid main() {')
        .replace('gl_FragColor = vec4(uColor, a);', `gl_FragColor = vec4(uColor, a);
          float _gap = fwidth(vXZ.y) < fwidth(vXZ.x) ? vGap.x : vGap.y;
          float _spk = mix(uSpLevel, 1.0, smoothstep(uSpFrom, uSpTo, _gap));
          gl_FragColor.a *= _spk;
          _cov *= _spk;`);
    };
    mat.customProgramCacheKey = () => (prevKey ? prevKey.call(mat) : '') + '|lineSpacing';
  }

  // Crest band (theme.rim {opacity, width, color}): the fill moves toward
  // `color` where the ground is seen nearly edge-on, the strip just past
  // each crest, so with a dark colour every hill has a shadow behind it.
  // `width` is the cosine between the ground and the view at which the band
  // starts; it reaches full strength at 0 (edge-on). Uses the grid's
  // normals (_slopeTint writes them), shared onto the fill as its `normal`.
  // Returns a function that patches the fill shader, or null.
  _fillRim(surfGeo) {
    const rim = this.theme.rim;
    if (!rim?.opacity || !this._lineNormalAttr) return null;
    surfGeo.setAttribute('normal', this._lineNormalAttr);
    const U = {
      uRW: { value: rim.width ?? 0.3 },
      uROp: { value: rim.opacity },
      uRCol: { value: new THREE.Color(rim.color ?? this.theme.wireframe.color).convertLinearToSRGB() },
    };
    return (shader) => {
      Object.assign(shader.uniforms, U);
      shader.vertexShader = shader.vertexShader
        .replace('#include <common>', '#include <common>\nvarying vec3 vPN; varying vec3 vPV;')
        .replace('#include <begin_vertex>', `#include <begin_vertex>
          vPN = normal;
          vPV = cameraPosition - (modelMatrix * vec4(position, 1.0)).xyz;`);
      shader.fragmentShader = shader.fragmentShader
        .replace('#include <common>', `#include <common>
          varying vec3 vPN; varying vec3 vPV;
          uniform float uRW; uniform float uROp; uniform vec3 uRCol;`)
        .replace('#include <dithering_fragment>', `
          {
            float _ndv = dot(normalize(vPN), normalize(vPV));
            float _rim = smoothstep(uRW, 0.0, _ndv) * step(0.0, _ndv);
            gl_FragColor.rgb = mix(gl_FragColor.rgb, uRCol, clamp(_rim * uROp, 0.0, 1.0));
          }
          #include <dithering_fragment>`);
    };
  }

  // --- meshes -------------------------------------------------------------

  _buildMeshes() {
    const n = this.seg + 1;
    const count = n * n;
    this.vertCount = count;

    this._positions = new Float32Array(count * 3);
    this._colors = new Float32Array(count * 3);

    // Fill X/Z once (only Y changes per frame). `inside` masks vertices to the
    // circular container so we can clip the grid + surface to a disc.
    const inside = new Array(count);
    const circle = this.shape === 'circle';
    const R2 = this.boundaryRadius * this.boundaryRadius;
    for (let j = 0; j < n; j++) {
      for (let i = 0; i < n; i++) {
        const vi = j * n + i;
        const x = -this.half + i * this.step;
        const z = -this.half + j * this.step;
        this._positions[vi * 3] = x;
        this._positions[vi * 3 + 2] = z;
        inside[vi] = circle ? (x * x + z * z) <= R2 : true;
      }
    }

    const posAttr = new THREE.BufferAttribute(this._positions, 3);
    posAttr.setUsage(THREE.DynamicDrawUsage);
    this._posAttr = posAttr;

    // Line work. Two styles (theme.wireframe.style):
    //   'grid'  (default) — connect each vertex to its right and bottom
    //           neighbour, when both endpoints are inside the container.
    //   'polar' — rings around the centre plus spokes, laid over the surface
    //           (see _buildPolar). Own vertex buffer; Y is set in update().
    const lineGeo = new THREE.BufferGeometry();
    this._polar = circle && this.theme.wireframe.style === 'polar'
      ? this._buildPolar(this.theme.wireframe.polar || {})
      : null;
    if (this._polar) {
      this._polarAttr = new THREE.BufferAttribute(this._polar.pos, 3);
      this._polarAttr.setUsage(THREE.DynamicDrawUsage);
      lineGeo.setAttribute('aWeight', new THREE.BufferAttribute(this._polar.weight, 1));
      lineGeo.setAttribute('position', this._polarAttr);
      lineGeo.setIndex(this._polar.index);
    } else {
      // wireframe.stride: draw every stride-th row and column. Each drawn
      // line still runs through every vertex, so it follows the surface as
      // closely as the fill does; only the spacing between lines grows.
      const st = this.theme.wireframe.stride ?? 1;
      const lineIndex = [];
      for (let j = 0; j < n; j++) {
        for (let i = 0; i < n; i++) {
          const a = j * n + i;
          if (j % st === 0 && i < n - 1 && inside[a] && inside[a + 1]) lineIndex.push(a, a + 1);
          if (i % st === 0 && j < n - 1 && inside[a] && inside[a + n]) lineIndex.push(a, a + n);
        }
      }
      lineGeo.setAttribute('position', posAttr); // shared attribute
      lineGeo.setIndex(lineIndex);
    }

    // For circular fields, fade the grid lines to transparent in a thin band at
    // the very rim, so the disc has no hard circle outline. A tiny shader does
    // the per-vertex alpha (LineBasicMaterial can't). Themes can additionally
    // dim (not erase) the grid across the foreshortened outer band via
    // wireframe.edgeDim: near the rim many lines stack into few pixels, and
    // light-on-dark lines sum to a pale haze there (dark-on-light just reads
    // as pencil shading) — dimming counters the stacking while the thin final
    // fade still draws a soft, visible circle like the light theme's.
    let lineMat;
    if (circle) {
      const fadeStart = this.boundaryRadius *
        (this.theme.wireframe.edgeFade ?? this.cfg.edgeLineFade ?? 0.88);
      const dim = this.theme.wireframe.edgeDim; // {start, end, level} in R fractions
      lineMat = new THREE.ShaderMaterial({
        transparent: true,
        depthWrite: false,
        // fwidth (_addLineSpacing) needs OES_standard_derivatives where three
        // falls back to WebGL1; core in WebGL2, where this does nothing.
        extensions: { derivatives: true },
        uniforms: {
          // ShaderMaterial writes raw values to the (sRGB) framebuffer with no
          // colorspace pass, so the uniform must hold display-space values —
          // otherwise the lines render darker than the theme colour says.
          uColor: { value: new THREE.Color(this.theme.wireframe.color).convertLinearToSRGB() },
          uOpacity: { value: this.theme.wireframe.opacity },
          uFadeStart: { value: fadeStart },
          uFadeEnd: { value: this.boundaryRadius },
          uDimStart: { value: (dim?.start ?? 0) * this.boundaryRadius },
          uDimEnd: { value: (dim?.end ?? 1) * this.boundaryRadius },
          uDimLevel: { value: dim?.level ?? 1 }, // 1 = no dimming
          uLineBg: { value: new THREE.Color(this.theme.background).convertLinearToSRGB() },
        },
        // USE_WEIGHT: per-vertex brightness from the polar grid (aWeight).
        // LINE_SOLID (wireframe.solid): see the fragment shader.
        defines: { ...(this._polar ? { USE_WEIGHT: '' } : {}), ...(this.theme.wireframe.solid ? { LINE_SOLID: '' } : {}) },
        vertexShader: `
          varying float vR;
          #ifdef USE_WEIGHT
          attribute float aWeight;
          varying float vW;
          #endif
          void main() {
            vR = length(position.xz);
            #ifdef USE_WEIGHT
            vW = aWeight;
            #endif
            gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
          }`,
        fragmentShader: `
          uniform vec3 uColor; uniform float uOpacity; uniform float uFadeStart; uniform float uFadeEnd;
          uniform float uDimStart; uniform float uDimEnd; uniform float uDimLevel;
          uniform vec3 uLineBg;
          varying float vR;
          #ifdef USE_WEIGHT
          varying float vW;
          #endif
          void main() {
            float dim = mix(1.0, uDimLevel, smoothstep(uDimStart, uDimEnd, vR));
            // _cov: the factors that make a line disappear (rim fade, rim
            // dim, and the crowding fade that _addLineSpacing multiplies in).
            // Everything else in the alpha is the line's brightness.
            float _cov = dim * (1.0 - smoothstep(uFadeStart, uFadeEnd, vR));
            float a = uOpacity * _cov;
            #ifdef USE_WEIGHT
            a *= vW;
            #endif
            if (a <= 0.001) discard;
            gl_FragColor = vec4(uColor, a);
            #ifdef LINE_SOLID
            // Solid lines: colour the line as it would look over the page
            // (page colour mixed toward the line colour by its brightness),
            // then draw that with only the coverage as alpha. The fill under
            // the line no longer shows through it, so a line over a shadow
            // keeps its brightness; its own shadow (wireframe.facing) still
            // dims it, toward the page colour.
            {
              float _b = clamp(gl_FragColor.a / max(_cov, 1e-4), 0.0, 1.0);
              gl_FragColor = vec4(mix(uLineBg, gl_FragColor.rgb, _b), _cov);
            }
            #endif
          }`,
      });
    } else {
      lineMat = new THREE.LineBasicMaterial({
        color: new THREE.Color(this.theme.wireframe.color),
        transparent: true,
        opacity: this.theme.wireframe.opacity,
      });
    }
    // Depth cues on the grid (wireframe.depth, wireframe.facing; see
    // _addLineDepth). facing needs the surface normal, which _slopeTint
    // writes, so it works with the square grid over a slope-shaded fill.
    const wf = this.theme.wireframe;
    if (circle && !this._polar && (wf.depth || wf.facing || wf.spacing)) {
      if (wf.facing || wf.spacing) {
        this._lineNormals = new Float32Array(count * 3);
        for (let v = 0; v < count; v++) this._lineNormals[v * 3 + 1] = 1; // flat until the first tint
        this._lineNormalAttr = new THREE.BufferAttribute(this._lineNormals, 3);
        this._lineNormalAttr.setUsage(THREE.DynamicDrawUsage);
        lineGeo.setAttribute('normal', this._lineNormalAttr);
      }
      this._addLineDepth(lineMat, wf.depth, wf.facing);
      if (wf.spacing) this._addLineSpacing(lineMat, wf.spacing, this.step * (wf.stride ?? 1));
    }
    this.lines = new THREE.LineSegments(lineGeo, lineMat);
    if (this._lineViewport) {
      const vp = this._lineViewport.value;
      this.lines.onBeforeRender = (renderer) => renderer.getDrawingBufferSize(vp);
    }

    // Group everything so the widget can add/transform it together.
    this.group = new THREE.Group();

    // Optional filled, lit surface (gives the landscape real 3D form). Built
    // before the lines so the grid reads as drawn on top; polygonOffset keeps
    // the fill from z-fighting the lines.
    if (this.theme.surface?.enabled) {
      const tri = [];
      for (let j = 0; j < n - 1; j++) {
        for (let i = 0; i < n - 1; i++) {
          const a = j * n + i, b = a + 1, cc = a + n, d = a + n + 1;
          // Keep each triangle only if all its corners are inside the container.
          if (inside[a] && inside[cc] && inside[b]) tri.push(a, cc, b);
          if (inside[b] && inside[cc] && inside[d]) tri.push(b, cc, d); // +Y winding
        }
      }
      const sm = this.theme.surface;
      const surfGeo = new THREE.BufferGeometry();
      surfGeo.setAttribute('position', posAttr); // shared attribute
      surfGeo.setAttribute('normal', new THREE.BufferAttribute(new Float32Array(count * 3), 3));
      surfGeo.setIndex(tri);

      // Height-based vertex tint (dark valleys → light peaks) on top of lighting.
      const useTint = !!(sm.colorLow && sm.colorHigh);
      if (useTint) {
        this._surfColors = new Float32Array(count * 3);
        surfGeo.setAttribute('color', new THREE.BufferAttribute(this._surfColors, 3));
        this._surfColorAttr = surfGeo.getAttribute('color');
        this._surfLow = new THREE.Color(sm.colorLow);
        this._surfHigh = new THREE.Color(sm.colorHigh);
        // Which heights the colorLow→colorHigh ramp spans, in featureAmp units.
        // The default is symmetric, so the zero-plane sits at the 50% mix —
        // fine when that midpoint is the page colour, but a theme whose LOW
        // end is the page must start the ramp at 0 (tintRange: [0, …]) or the
        // flats (most of the disc) render lifted off the page.
        // shade: 'slope' colours by which way the ground faces instead of by
        // height (see _slopeTint): flat ground sits at `flat` on the
        // colorLow→colorHigh ramp, slopes facing `light` move toward
        // colorHigh, slopes facing away toward colorLow.
        if (sm.shade === 'slope') {
          const L = sm.light ?? [-0.6, 0.8, -0.5];
          const len = Math.hypot(L[0], L[1], L[2]);
          this._slope = {
            lx: L[0] / len, ly: L[1] / len, lz: L[2] / len,
            flat: sm.flat ?? 0.8,
            gain: sm.gain ?? 1.6,
            // highlights: false keeps only the shadow side: slopes facing
            // the light stay at `flat` instead of lifting toward colorHigh.
            highlights: sm.highlights !== false,
            // peakDim: how far the highest ground (featureAmp) drops below
            // `flat` on the ramp, linear in height, so hilltops don't read
            // as the lightest part of the hill. 0 = off.
            peakDim: sm.peakDim ?? 0,
            // floor: the darkest the ground gets, on the colorLow→colorHigh
            // ramp (0 = colorLow, near-black on the dark theme).
            floor: sm.floor ?? 0,
            // soft: how gradually the shadow side starts (see _slopeTint);
            // 0 = the old hard start.
            soft: sm.soft ?? 0,
          };
        }
        const tr = sm.tintRange ?? [-0.9, 0.9];
        this._tintLo = tr[0] * this.cfg.featureAmp;
        this._tintHi = tr[1] * this.cfg.featureAmp;
        // Dissolve the fill into the page background toward the rim, so the disc
        // has no hard coloured edge — it fades to the page colour as r → R.
        // The mix runs at dithering_fragment, AFTER the colorspace pass, so the
        // uniform must hold display-space values — on a dark page a linear-space
        // target fades visibly darker than the page (invisible on white).
        this._surfBg = new THREE.Color(this.theme.background).convertLinearToSRGB();
        this._surfFadeStart = this.boundaryRadius * (sm.edgeFade ?? 0.3);
        this._surfFadeEnd = this.boundaryRadius;
        // Alpha-dissolve the very rim to fully transparent before the clipped
        // triangle boundary (a jagged polygon, not a true circle — the clip
        // keeps whole grid cells, so the geometric edge wanders up to a cell
        // diagonal inside R). The colour mix above hides the edge only while
        // fill == page; during a theme toggle the page colour changes under
        // the old render and an opaque rim would flash its jagged silhouette.
        this._surfAFadeStart = this.boundaryRadius * 0.76;
        this._surfAFadeEnd = this.boundaryRadius * 0.93;
      }
      // Unlit fill (sm.unlit): a pure page-coloured occluder. On a near-black
      // page, lighting always shades slopes into visible grey patches, so the
      // dark theme skips lighting entirely — the fill renders as the page
      // colour (plus a whisper of height tint) and the grid carries the form.
      // transparent + depthWrite: the rim alpha-dissolve below needs blending,
      // while the depth write keeps the fill occluding the lines behind hills.
      const surfMat = sm.unlit
        ? new THREE.MeshBasicMaterial({
            color: useTint ? 0xffffff : new THREE.Color(sm.color),
            vertexColors: useTint,
            transparent: true,
            depthWrite: true,
            side: THREE.FrontSide,
            polygonOffset: true,
            polygonOffsetFactor: 3,
            polygonOffsetUnits: 2,
            // No ACES pass: tone mapping crushes near-blacks, so a fill
            // authored at the page colour renders visibly darker than the
            // page (~#0f1013 for #14151a). Unlit = authored colours are the
            // point; skip tone mapping so they reach the screen verbatim.
            toneMapped: false,
          })
        : new THREE.MeshStandardMaterial({
            color: useTint ? 0xffffff : new THREE.Color(sm.color),
            vertexColors: useTint,
            transparent: true,
            depthWrite: true,
            roughness: sm.roughness,
            metalness: sm.metalness,
            side: THREE.FrontSide, // cull undersides — no front/back z-fight on steep folds
            flatShading: false,
            polygonOffset: true,
            polygonOffsetFactor: 3, // push the fill behind the grid so lines never z-fight it
            polygonOffsetUnits: 2,
          });
      // Dissolve the fill into the page background toward the rim. Done in the
      // fragment shader *after* lighting so the very edge is the exact page
      // colour (a lit white vertex colour would render slightly off).
      // The crest band (theme.rim), drawn in the fill so the rim fade below
      // applies to it.
      const pat = this._fillRim(surfGeo);
      if (useTint) {
        surfMat.onBeforeCompile = (shader) => {
          if (pat) pat(shader);
          shader.uniforms.uBg = { value: this._surfBg };
          shader.uniforms.uFadeStart = { value: this._surfFadeStart };
          shader.uniforms.uFadeEnd = { value: this._surfFadeEnd };
          shader.uniforms.uAFadeStart = { value: this._surfAFadeStart };
          shader.uniforms.uAFadeEnd = { value: this._surfAFadeEnd };
          shader.vertexShader = shader.vertexShader
            .replace('#include <common>', '#include <common>\nvarying vec2 vSurfXZ;')
            .replace('#include <begin_vertex>', '#include <begin_vertex>\nvSurfXZ = position.xz;');
          shader.fragmentShader = shader.fragmentShader
            .replace('#include <common>', '#include <common>\nvarying vec2 vSurfXZ;\nuniform vec3 uBg;\nuniform float uFadeStart;\nuniform float uFadeEnd;\nuniform float uAFadeStart;\nuniform float uAFadeEnd;')
            .replace('#include <dithering_fragment>', '#include <dithering_fragment>\nfloat _r = length(vSurfXZ);\nfloat _bf = smoothstep(uFadeStart, uFadeEnd, _r);\ngl_FragColor.rgb = mix(gl_FragColor.rgb, uBg, _bf);\ngl_FragColor.a *= 1.0 - smoothstep(uAFadeStart, uAFadeEnd, _r);');
        };
      }
      if (pat) surfMat.customProgramCacheKey = () => 'fillRim';
      this.surface = new THREE.Mesh(surfGeo, surfMat);
      // Render the now-transparent fill before every other transparent object
      // (grid lines, ball blob) so it stays the bottom layer, as it was when
      // it drew in the opaque pass.
      this.surface.renderOrder = -1;
      this.surfaceGeo = surfGeo;
      this.group.add(this.surface);
    }

    this.group.add(this.lines);

    // Points: same positions + per-vertex colour graded by height (optional).
    if (this.theme.points.enabled !== false) {
      const pointGeo = new THREE.BufferGeometry();
      pointGeo.setAttribute('position', posAttr); // shared attribute
      pointGeo.setAttribute('color', new THREE.BufferAttribute(this._colors, 3));
      this._colorAttr = pointGeo.getAttribute('color');
      const pointMat = new THREE.PointsMaterial({
        size: this.theme.points.size,
        map: makeDotTexture(),
        vertexColors: true,
        transparent: true,
        opacity: this.theme.points.opacity,
        depthWrite: false,
        blending: this.theme.points.additive ? THREE.AdditiveBlending : THREE.NormalBlending,
        sizeAttenuation: true,
      });
      this.points = new THREE.Points(pointGeo, pointMat);

      this._colLow = new THREE.Color(this.theme.points.colorLow);
      this._colHigh = new THREE.Color(this.theme.points.colorHigh);
      this.group.add(this.points);
    }
  }

  // Per-vertex constants for _gridHeights, built once (the grid's x and z
  // never move): the edge mask at each vertex, the clamp ceiling of each row,
  // and the columns of each row anything reads. A vertex is read if it is in
  // the disc (lines and fill draw it) or next to one that is (_slopeTint's
  // central differences use it). The rest are never drawn or read, and
  // _gridHeights leaves them at their first value. A theme with points draws
  // every vertex, so then every column is live.
  _buildGridConsts() {
    const n = this.seg + 1, P = this._positions, R2 = this.boundaryRadius * this.boundaryRadius;
    const all = !!this._colorAttr || this.shape !== 'circle';
    const inside = (i, j) => i >= 0 && j >= 0 && i < n && j < n &&
      P[(j * n + i) * 3] ** 2 + P[(j * n + i) * 3 + 2] ** 2 <= R2;
    const g = (this._grid = {
      mask: new Float64Array(n * n),
      hi: new Float64Array(n),
      live0: new Int32Array(n), live1: new Int32Array(n), // read columns of row j: [live0, live1]
      in0: new Int32Array(n), in1: new Int32Array(n),     // drawn columns (in the disc)
      fx: null, fz: null,                                 // per-bump column/row factors (_gridHeights)
    });
    for (let j = 0; j < n; j++) {
      g.hi[j] = this._clamp ? this._clampMax(P[j * n * 3 + 2])[0] : 0;
      let l0 = n, l1 = -1, i0 = n, i1 = -1;
      for (let i = 0; i < n; i++) {
        const v = j * n + i;
        g.mask[v] = this._locked ? this._edgeMask(Math.hypot(P[v * 3], P[v * 3 + 2])) : 1;
        if (inside(i, j)) { if (i < i0) i0 = i; i1 = i; }
        if (all || inside(i, j) || inside(i - 1, j) || inside(i + 1, j) || inside(i, j - 1) || inside(i, j + 1)) {
          if (i < l0) l0 = i;
          l1 = i;
        }
      }
      g.live0[j] = l0; g.live1[j] = l1; g.in0[j] = i0; g.in1[j] = i1;
    }
  }

  // height() at every live grid vertex, written into _positions. The same
  // sum in the same order as _heightWith, but each Gaussian
  // exp(-(dx² + dz²)/2s²) is taken as exp(-dx²/2s²)·exp(-dz²/2s²), from one
  // table per column and one per row, so a frame costs ~150 exps per bump
  // instead of one per vertex per bump. The product differs from the direct
  // exp in the last bits (~1e-15 at these heights), under float32's step.
  // The edge mask and the clamp ceiling are per-vertex constants (_grid).
  _gridHeights(all) {
    const g = this._grid, n = this.seg + 1, P = this._positions;
    const F = this.features, nf = F.length;
    if (!g.fx || g.fx.length !== nf * n) { g.fx = new Float64Array(nf * n); g.fz = new Float64Array(nf * n); }
    // Column and row factors of each bump. A factor stays exact on its own
    // axis, so a vertex past the bump's cut (d2 > cut2) is still skipped by
    // the same test as _featureSum.
    for (let k = 0; k < nf; k++) {
      const f = F[k], den = 2 * f.sigma * f.sigma, o = k * n;
      for (let i = 0; i < n; i++) { const d = P[i * 3] - f.cx; g.fx[o + i] = Math.exp(-(d * d) / den); }
      for (let j = 0; j < n; j++) { const d = P[j * n * 3 + 2] - f.cz; g.fz[o + j] = Math.exp(-(d * d) / den); }
    }
    // The lift (the user's layer) and the nudge (after the mask), as _bump.
    const lf = this._lift, nu = this._nudge;
    const hasLift = lf.amp > 1e-3, hasNudge = nu.amp > 1e-3;
    const lx = (g.lx ??= new Float64Array(n)), lz = (g.lz ??= new Float64Array(n));
    const ux = (g.ux ??= new Float64Array(n)), uz = (g.uz ??= new Float64Array(n));
    if (hasLift) this._bumpAxes(lf, this._liftSigma, lx, lz);
    if (hasNudge) this._bumpAxes(nu, nu.sigma, ux, uz);
    const draw = this._draw, nodes = draw?.nodes, drawn = !!draw && draw.i1 >= 0;
    const locked = this._locked, bowl = this.cfg.baseBowl, cl = this._clamp;
    const lo = cl?.min, ck = this._clampK;
    for (let j = 0; j < n; j++) {
      const a = all ? 0 : g.live0[j], b = all ? n - 1 : g.live1[j];
      if (a > b) continue;
      const z = P[j * n * 3 + 2], hi = g.hi[j];
      for (let i = a; i <= b; i++) {
        const v = j * n + i, x = P[v * 3];
        let S = 0;
        for (let k = 0; k < nf; k++) {
          const f = F[k];
          const dx = x - f.cx, dz = z - f.cz;
          if (dx * dx + dz * dz > f.cut2) continue;
          S += f.amp * (g.fx[k * n + i] * g.fz[k * n + j]);
        }
        let U = hasLift ? lf.amp * (lx[i] * lz[j]) : 0;
        if (drawn) U += this._drawAt(x, z, false, nodes)[0];
        if (!draw) { S += U; U = 0; }
        const m = g.mask[v];
        let raw = locked ? m * S : bowl * (x * x + z * z) * 0.01 + S;
        raw += hasNudge ? nu.amp * (ux[i] * uz[j]) : 0;
        if (cl) raw = softClamp(raw, lo, hi, ck);
        P[v * 3 + 1] = U ? raw + m * capDrawn(U, this._capHi, this._capLo) : raw;
      }
    }
  }

  // Column and row factors of a transient bump {x, z, amp} of width sigma.
  _bumpAxes(b, sigma, ax, az) {
    const n = this.seg + 1, P = this._positions, den = 2 * (sigma * sigma);
    for (let i = 0; i < n; i++) { const d = P[i * 3] - b.x; ax[i] = Math.exp(-(d * d) / den); }
    for (let j = 0; j < n; j++) { const d = P[j * n * 3 + 2] - b.z; az[j] = Math.exp(-(d * d) / den); }
  }

  // Recompute Y and the colours of every vertex that is drawn or read (all
  // of them with `all`, as on the first frame). See _gridHeights.
  update(all = false) {
    const n = this.seg + 1, g = this._grid;
    this._gridHeights(all);
    const grade = !!this._colorAttr, tint = !!this._surfColorAttr;
    if (grade || (tint && !this._slope)) {
      const amp = this.cfg.featureAmp, P = this._positions, c = this._tmpColor ??= new THREE.Color();
      const low = this._colLow, high = this._colHigh, sLow = this._surfLow, sHigh = this._surfHigh;
      for (let j = 0; j < n; j++) {
        for (let i = all ? 0 : g.live0[j], ie = all ? n - 1 : g.live1[j]; i <= ie; i++) {
          const idx = (j * n + i) * 3, y = P[idx + 1];
          if (grade) {
            const t = THREE.MathUtils.clamp((y + amp) / (2 * amp), 0, 1);
            c.copy(low).lerp(high, t);
            this._colors[idx] = c.r; this._colors[idx + 1] = c.g; this._colors[idx + 2] = c.b;
          }
          if (tint && !this._slope) {
            const ts = THREE.MathUtils.clamp((y - this._tintLo) / (this._tintHi - this._tintLo), 0, 1);
            c.copy(sLow).lerp(sHigh, ts);
            this._surfColors[idx] = c.r; this._surfColors[idx + 1] = c.g; this._surfColors[idx + 2] = c.b;
          }
        }
      }
    }
    this._posAttr.needsUpdate = true;
    if (this._polar) this._updatePolar();
    if (grade) this._colorAttr.needsUpdate = true;
    if (tint && this._slope) this._slopeTint(all);
    if (tint) this._surfColorAttr.needsUpdate = true;
    if (this.surfaceGeo && !this.theme.surface.unlit) this.surfaceGeo.computeVertexNormals();
  }

  dispose() {
    this.lines.geometry.dispose();
    this.lines.material.dispose();
    if (this.surface) {
      this.surface.geometry.dispose();
      this.surface.material.dispose();
    }
    if (this.points) {
      this.points.geometry.dispose();
      this.points.material.map?.dispose();
      this.points.material.dispose();
    }
  }
}

// A bump is skipped beyond this many sigmas from its centre: there it adds
// under amp·e^(-10), below 0.001 units at the heights used, and each point
// then sums only the few bumps near it instead of all of them.
const _CUT = 4.5;

// Drawn nodes stop at 1.5 times the drawn-height cap (see the drawing
// section). There the capped surface stands at 0.95 of the cap, so a
// full hill or hole reaches nearly all of it, and the fade starts from
// at most 1.5 times the cap rather than from however long the user drew.
const _NODE_CAP = 1.5;

// Uniform cubic B-spline weights of the four nodes around a point at
// fraction t (0..1) between the middle two, and their slopes in t.
function _bsW(t, w) {
  const t2 = t * t, t3 = t2 * t, m = 1 - t;
  w[0] = (m * m * m) / 6;
  w[1] = (3 * t3 - 6 * t2 + 4) / 6;
  w[2] = (-3 * t3 + 3 * t2 + 3 * t + 1) / 6;
  w[3] = t3 / 6;
  return w;
}
function _bsD(t, d) {
  const m = 1 - t;
  d[0] = -(m * m) / 2;
  d[1] = (3 * t * t - 4 * t) / 2;
  d[2] = (-3 * t * t + 2 * t + 1) / 2;
  d[3] = (t * t) / 2;
  return d;
}

// Small seeded PRNG (mulberry32): uniform floats in [0, 1) from a 32-bit seed.
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function smoothstep(a, b, x) {
  const t = THREE.MathUtils.clamp((x - a) / (b - a), 0, 1);
  return t * t * (3 - 2 * t);
}

// Numerically stable softplus: ~max(x,0), smoothly rounded near 0.
function softplus(x, k) {
  const kx = k * x;
  return (Math.max(kx, 0) + Math.log1p(Math.exp(-Math.abs(kx)))) / k;
}
function sigmoid(x) { return 1 / (1 + Math.exp(-x)); }

// Soft cap on the drawn layer U (the user's hills and holes): cap c is
// `hi` for U > 0 and `lo` (a positive depth) for U < 0. U / (1 + (U/c)⁴)^¼
// is U itself near 0 (1.5% lower at half the cap), bends over smoothly
// and never reaches c. Its slope is (1 + (U/c)⁴)^(-5/4): 1 at 0, 0 at the
// cap, continuous everywhere, so there is no crease. An infinite cap is U.
function capDrawn(U, hi, lo) {
  const q = U / (U > 0 ? hi : lo), q2 = q * q;
  return U / Math.sqrt(Math.sqrt(1 + q2 * q2));
}
function capDrawnDeriv(U, hi, lo) {
  const q = U / (U > 0 ? hi : lo), q2 = q * q, s = 1 + q2 * q2;
  return 1 / (s * Math.sqrt(Math.sqrt(s)));
}

// Smoothly limit h to [lo, hi] (soft floor then soft ceiling) and its derivative
// w.r.t. h, so deep dips/tall peaks flatten gently instead of clipping hard.
function softClamp(h, lo, hi, k) {
  const floored = lo + softplus(h - lo, k);
  return hi - softplus(hi - floored, k);
}
function softClampDeriv(h, lo, hi, k) {
  const floored = lo + softplus(h - lo, k);
  return sigmoid(k * (h - lo)) * sigmoid(k * (hi - floored));
}
// Derivative of softClamp w.r.t. the ceiling hi.
function softClampDHi(h, lo, hi, k) {
  return 1 - sigmoid(k * (hi - (lo + softplus(h - lo, k))));
}

// Soft circular sprite so the point cloud reads as round glowing dots rather
// than hard squares.
function makeDotTexture() {
  const s = 64;
  const cv = document.createElement('canvas');
  cv.width = cv.height = s;
  const ctx = cv.getContext('2d');
  const g = ctx.createRadialGradient(s / 2, s / 2, 0, s / 2, s / 2, s / 2);
  g.addColorStop(0.0, 'rgba(255,255,255,1)');
  g.addColorStop(0.35, 'rgba(255,255,255,0.85)');
  g.addColorStop(1.0, 'rgba(255,255,255,0)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, s, s);
  const tex = new THREE.CanvasTexture(cv);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}
