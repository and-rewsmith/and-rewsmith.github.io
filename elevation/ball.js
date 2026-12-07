// ball.js — a glossy chrome ball that rolls downhill on the height-field.
//
// Physics: the ball is a point mass on the surface. Each step we read the exact
// terrain gradient under it and accelerate down-slope, with friction so it
// settles in basins but keeps enough momentum to climb a ridge and roll back.
//
// Interaction: pointer-down near the ball grabs it; while held it follows a
// point on the pointer's ray that moves over the ground without jumping, down
// the hidden far side of a hill included (see _aimAtCursor); releasing
// converts the recent pointer motion into a flick velocity. An optional
// follow delay (config.drag, off on the home page) makes the ball trail the
// pointer (see _follow). Left alone, the
// morphing landscape itself keeps the ball moving — basins shift under it, so
// no idle auto-nudge is needed (one existed and was removed: the random
// velocity kicks read as the ball jerking around on its own).

import * as THREE from 'three';

export class Ball {
  constructor(config, theme, terrain) {
    this.cfg = config.ball;
    // Touch drag: how far above the finger the ball's centre settles (CSS px).
    // See _touchTarget.
    this.touchCfg = { offsetPx: 0, ...config.touchFollow };
    // Held ball: slide speed over a hill (world units/s) and the follow
    // delays (ms). See _aimAtCursor and _follow.
    this.dragCfg = { slide: 120, mouseLagMs: 0, touchLagMs: 0, ...config.drag };
    this.terrain = terrain;
    this.half = terrain.half;

    // State lives in the XZ plane: pos.(x,y) == world (x,z). Start on a hilltop
    // (with a small downhill nudge) so the ball immediately rolls into a valley.
    this.pos = this._findHillStart();
    this.vel = new THREE.Vector2(0, 0);
    const [gx, gz] = terrain.gradient(this.pos.x, this.pos.y);
    const gm = Math.hypot(gx, gz);
    if (gm > 1e-3) this.vel.set(-gx / gm, -gz / gm).multiplyScalar(10);

    this.dragging = false;
    this._samples = [];           // recent pointer positions for flick velocity
    // Extra straight walls on the ground, each {nx, nz, d}: the ball's centre
    // stays where nx·x + nz·z ≥ d. The widget sets them where a narrow screen
    // crops the disc's sides, so the ball cannot roll out of view
    // (widget.js _fitWalls). Empty when the whole disc is on screen.
    this.walls = [];
    // Extra force in world (x, z), same units as gravity × slope. Tilting the
    // phone writes it every frame (tilt.js); zero otherwise.
    this.push = new THREE.Vector2(0, 0);

    this._N = new THREE.Vector3();        // current surface normal under the ball
    this._spinD = new THREE.Vector3();
    this._spinAxis = new THREE.Vector3();
    this._planeNormal = new THREE.Vector3(0, 0, 1); // PlaneGeometry's default normal

    this._buildMeshes(theme);
    this._syncMesh();
  }

  // Highest sampled point within the central half of the field — a hilltop the
  // ball can roll down from.
  _findHillStart() {
    const R = this.terrain.boundaryRadius * 0.5;
    let bx = 0, bz = 0, bh = -Infinity;
    const N = 26;
    for (let j = 0; j < N; j++) {
      for (let i = 0; i < N; i++) {
        const x = -R + (2 * R) * i / (N - 1);
        const z = -R + (2 * R) * j / (N - 1);
        if (x * x + z * z > R * R) continue;
        const h = this.terrain.height(x, z);
        if (h > bh) { bh = h; bx = x; bz = z; }
      }
    }
    return new THREE.Vector2(bx, bz);
  }

  _buildMeshes(theme) {
    this.group = new THREE.Group();
    this._disposables = [];

    if (theme.ball.style === 'wireframe') {
      this.mesh = this._buildWireframeBall(theme);
    } else if (theme.ball.style === 'glow') {
      this.mesh = this._buildGlowBall(theme);
    } else if (theme.ball.style === 'facets') {
      this.mesh = this._buildFacetedBall(theme);
    } else if (theme.ball.style === 'matte') {
      this.mesh = this._buildMatteBall(theme);
    } else {
      this.mesh = this._buildGlossyBall(theme);
    }
    this.mesh.castShadow = false;
    this.group.add(this.mesh);

    // Camera-facing additive halo so the particle reads as glowing.
    if (theme.ball.glow) {
      const haloTex = makeBlobTexture(theme.ball.glow);
      const haloMat = new THREE.SpriteMaterial({
        map: haloTex,
        color: 0xffffff,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
        transparent: true,
        opacity: theme.ball.glowOpacity ?? 0.9,
      });
      this.halo = new THREE.Sprite(haloMat);
      this.halo.scale.setScalar(this.cfg.radius * (theme.ball.glowSize || 4));
      this._disposables.push(haloTex, haloMat);
      this.group.add(this.halo);
    }

    // Soft blob under the ball: glow on dark, shadow on blueprint/light.
    const shadow = theme.shadow;
    const blobMat = new THREE.MeshBasicMaterial({
      map: makeBlobTexture(shadow.color),
      transparent: true,
      depthWrite: false,
      opacity: shadow.opacity,
      blending: shadow.additive ? THREE.AdditiveBlending : THREE.NormalBlending,
    });
    // Contact shadow — kept small + tight so it reads as the ball touching the
    // ground (not a big soft hover shadow). Oriented to the slope each frame.
    this.blob = new THREE.Mesh(new THREE.PlaneGeometry(this.cfg.radius * 3.4, this.cfg.radius * 3.4), blobMat);
    blobMat.polygonOffset = true;        // sit just above the surface, no z-fight
    blobMat.polygonOffsetFactor = -2;
    blobMat.polygonOffsetUnits = -2;
    this._disposables.push(this.blob.geometry, blobMat.map, blobMat);
    this.group.add(this.blob);
  }

  // Chrome sphere lit by the scene's environment map.
  _buildGlossyBall(theme) {
    const geo = new THREE.SphereGeometry(this.cfg.radius, 48, 32);
    const mat = new THREE.MeshStandardMaterial({
      color: new THREE.Color(theme.ball.color),
      metalness: theme.ball.metalness,
      roughness: theme.ball.roughness,
      emissive: new THREE.Color(theme.ball.emissive),
    });
    mat.envMapIntensity = theme.env.intensity;
    this._disposables.push(geo, mat);
    return new THREE.Mesh(geo, mat);
  }

  // Matte sphere with faint construction lines mapped on it, so the rotation is
  // visible as it rolls (a plain matte sphere shows no spin).
  _buildMatteBall(theme) {
    const geo = new THREE.SphereGeometry(this.cfg.radius, 48, 32);
    const tex = makeGridTexture(theme.ball.color, theme.ball.line, theme.ball.lon ?? 7, theme.ball.lat ?? 4, theme.ball.palette);
    const mat = new THREE.MeshStandardMaterial({
      map: tex,
      roughness: theme.ball.roughness ?? 0.88,
      metalness: 0.0,
    });
    mat.envMapIntensity = theme.env.intensity;
    this._disposables.push(geo, tex, mat);
    return new THREE.Mesh(geo, mat);
  }

  // Faceted polyhedron whose triangular faces are flat-shaded in the lamulent
  // logo palette and outlined with dark seams — a colourful "triangle" gem that
  // echoes the logo's triangle motif. Rolling reveals different coloured faces.
  _buildFacetedBall(theme) {
    const g = new THREE.Group();
    const detail = theme.ball.detail ?? 1; // 0 = 20 big faces, 1 = 80, ...
    const geo = new THREE.IcosahedronGeometry(this.cfg.radius, detail);

    // One palette colour per triangular face. IcosahedronGeometry is
    // non-indexed (3 unique verts per face), so we colour verts in triples.
    const palette = (theme.ball.palette && theme.ball.palette.length)
      ? theme.ball.palette : [theme.ball.color || '#ef476f'];
    const pos = geo.getAttribute('position');
    const colors = new Float32Array(pos.count * 3);
    const c = new THREE.Color();
    for (let f = 0; f < pos.count / 3; f++) {
      c.set(palette[f % palette.length]);
      for (let v = 0; v < 3; v++) {
        const idx = (f * 3 + v) * 3;
        colors[idx] = c.r; colors[idx + 1] = c.g; colors[idx + 2] = c.b;
      }
    }
    geo.setAttribute('color', new THREE.BufferAttribute(colors, 3));

    const mat = new THREE.MeshStandardMaterial({
      vertexColors: true,
      flatShading: true,
      roughness: theme.ball.roughness ?? 0.85,
      metalness: 0.0,
      // The seams lie exactly on these faces, so at equal depth rounding picked
      // a winner per pixel and they flickered as the camera drifted. Push the
      // faces just behind their seams.
      polygonOffset: true,
      polygonOffsetFactor: 1,
      polygonOffsetUnits: 1,
    });
    mat.envMapIntensity = theme.env.intensity;
    g.add(new THREE.Mesh(geo, mat));

    // Dark triangle seams, echoing the logo's pencil outlines. WireframeGeometry
    // draws every triangle edge (not just sharp creases).
    const edges = new THREE.WireframeGeometry(geo);
    const edgeMat = new THREE.LineBasicMaterial({
      color: new THREE.Color(theme.ball.line ?? '#2b2f38'),
      transparent: true,
      opacity: theme.ball.lineOpacity ?? 0.85,
      // Seam depth would sit nearer than the faces, and the ghost ball
      // (embed.js, GreaterDepth) would flicker on along the seams.
      depthWrite: false,
    });
    g.add(new THREE.LineSegments(edges, edgeMat));

    this._disposables.push(geo, mat, edges, edgeMat);
    return g;
  }

  // Emissive amber particle for the energy-based-model theme.
  _buildGlowBall(theme) {
    const geo = new THREE.SphereGeometry(this.cfg.radius, 32, 24);
    const mat = new THREE.MeshStandardMaterial({
      color: new THREE.Color(theme.ball.color),
      emissive: new THREE.Color(theme.ball.emissive),
      emissiveIntensity: theme.ball.emissiveIntensity ?? 1.2,
      roughness: 0.45,
      metalness: 0.0,
    });
    mat.envMapIntensity = theme.env.intensity;
    this._disposables.push(geo, mat);
    return new THREE.Mesh(geo, mat);
  }

  // Blueprint particle: a faint solid core (so it reads as a 3D sphere and
  // occludes the back of the cage) under a lat/long wireframe.
  _buildWireframeBall(theme) {
    const g = new THREE.Group();

    const coreGeo = new THREE.SphereGeometry(this.cfg.radius * 0.985, 24, 18);
    const coreMat = new THREE.MeshBasicMaterial({
      color: new THREE.Color(theme.ball.fill),
      transparent: true,
      opacity: theme.ball.fillOpacity,
      depthWrite: true, // write depth so back-facing cage lines are hidden
    });
    g.add(new THREE.Mesh(coreGeo, coreMat));

    const cageGeo = new THREE.SphereGeometry(this.cfg.radius, 16, 12);
    const cageMat = new THREE.MeshBasicMaterial({
      color: new THREE.Color(theme.ball.color),
      wireframe: true,
      transparent: true,
      opacity: theme.ball.lineOpacity,
    });
    g.add(new THREE.Mesh(cageGeo, cageMat));

    this._disposables.push(coreGeo, coreMat, cageGeo, cageMat);
    return g;
  }

  // --- simulation ---------------------------------------------------------

  update(dt) {
    // While held, re-aim every frame, not only on pointermove: the terrain
    // morphs and the camera drifts under a still cursor, and aiming only on
    // the next move made the ball jump to wherever the ground had gone.
    if (this.dragging) { if (this._aiming) this._aimAtCursor(); }
    else {
      // Integrate in small fixed sub-steps so the ball can't overshoot a steep
      // well in one frame (that overshoot is what made it ping-pong/"teleport").
      const steps = Math.min(8, Math.max(1, Math.ceil(dt / 0.008)));
      const h = dt / steps;
      for (let s = 0; s < steps; s++) this._integrate(h);
    }

    if (this.cfg.nudge) this._updateNudge(dt);
    this._syncMesh(dt);
  }

  // Stuck nudge (cfg.nudge). The ball counts as stuck once it has stayed
  // within `stay` units of one spot for `delay` seconds (slow creeping inside
  // a drifting valley counts; it is not going anywhere). Then a soft hill
  // (terrain.nudge) rises just off it, on the side away from the centre, at
  // `grow` per second up to `max`, until the ball has rolled `clear` hill
  // widths away from it (or `hold` seconds pass), and then sinks at `relax`
  // per second. This is what keeps the ball moving and brings it in from the
  // rim; there is no invisible inward push. A ball starting from rest on a
  // hill no taller than `max` cannot clear a full hill. Each nudge turns
  // 0.9 rad from the last, so a ball one nudge cannot shift gets tried from
  // another side. A new one starts only once the last has sunk to zero, so
  // the ground never jumps.
  _updateNudge(dt) {
    const n = this.cfg.nudge, hill = this.terrain.nudge;
    const x = this.pos.x, z = this.pos.y;
    // A ball held in place by a tilted phone is where the user wants it, not
    // stuck: no hill rises to push it back.
    const tilted = this.push.lengthSq() > 25 * 25;
    if (this.dragging || tilted || !this._anchor || Math.hypot(x - this._anchor.x, z - this._anchor.z) > n.stay) {
      this._anchor = { x, z };
      this._stuck = 0;
    } else this._stuck += dt;
    if (!this._nudging && hill.amp === 0 && this._stuck > n.delay) {
      const r = Math.hypot(x, z);
      const k = (this._nudges = (this._nudges || 0) + 1);
      let a = r > 0.1 * this.terrain.boundaryRadius ? Math.atan2(z, x) : 0;
      a += ((k % 3) - 1) * 0.9;
      const off = n.offset * hill.sigma;
      hill.x = x + Math.cos(a) * off;
      hill.z = z + Math.sin(a) * off;
      this._nudging = true;
      this._nudgeT = 0;
    }
    if (this._nudging) {
      this._nudgeT += dt;
      const away = Math.hypot(x - hill.x, z - hill.z) > n.clear * hill.sigma;
      if (this.dragging || away || this._nudgeT > n.hold) this._nudging = false;
      else hill.amp = Math.min(n.max, hill.amp + n.grow * dt);
    }
    if (!this._nudging && hill.amp > 0) hill.amp = Math.max(0, hill.amp - n.relax * dt);
  }

  _integrate(h) {
    // Down-slope acceleration from the analytic gradient.
    const [gx, gz] = this.terrain.gradient(this.pos.x, this.pos.y);
    this.vel.x += -this.cfg.gravity * gx * h;
    this.vel.y += -this.cfg.gravity * gz * h;
    this.vel.x += this.push.x * h;   // phone tilt (tilt.js)
    this.vel.y += this.push.y * h;

    // Hidden inward edge force: a radial pull toward the centre that grows
    // toward the rim, so the ball is always pushed back inward. edgePower < 1
    // widens the band so it's felt further in. edgeStart (a fraction of the
    // radius, default 0) is where it begins: 0 pushes everywhere, which in the
    // hills is as strong as their slopes and rolled the ball up them toward
    // the centre; set to the edge lock, it acts only on the flat rim band.
    if (this.cfg.edgePush) {
      const r = Math.hypot(this.pos.x, this.pos.y);
      const R = this.terrain.boundaryRadius, r0 = (this.cfg.edgeStart ?? 0) * R;
      if (r > r0 && r > 1e-3) {
        const f = this.cfg.edgePush * Math.pow((r - r0) / (R - r0), this.cfg.edgePower ?? 1);
        this.vel.x -= (this.pos.x / r) * f * h;
        this.vel.y -= (this.pos.y / r) * f * h;
      }
    }

    // Friction (frame-rate independent) and speed clamp.
    this.vel.multiplyScalar(Math.exp(-this.cfg.friction * h));
    const sp = this.vel.length();
    if (sp > this.cfg.maxSpeed) this.vel.multiplyScalar(this.cfg.maxSpeed / sp);

    // Integrate, then keep inside the field (reflect with damping at edges).
    this.pos.x += this.vel.x * h;
    this.pos.y += this.vel.y * h;
    this._clampToField();
  }

  _clampToField() {
    // Screen-edge walls: same soft bounce as the rim.
    for (const w of this.walls) {
      const s = w.nx * this.pos.x + w.nz * this.pos.y - w.d;
      if (s >= 0) continue;
      this.pos.x -= s * w.nx; this.pos.y -= s * w.nz;
      const vn = this.vel.x * w.nx + this.vel.y * w.nz; // negative = heading out
      if (vn < 0) { this.vel.x -= 1.4 * vn * w.nx; this.vel.y -= 1.4 * vn * w.nz; }
    }
    if (this.terrain.shape === 'circle') {
      // Keep the ball inside the disc; reflect off the rim with damping.
      const lim = this.terrain.boundaryRadius - this.cfg.radius;
      const d = Math.hypot(this.pos.x, this.pos.y);
      if (d > lim) {
        const nx = this.pos.x / d, nz = this.pos.y / d;
        this.pos.x = nx * lim;
        this.pos.y = nz * lim;
        const vn = this.vel.x * nx + this.vel.y * nz; // outward velocity component
        if (vn > 0) { this.vel.x -= 1.4 * vn * nx; this.vel.y -= 1.4 * vn * nz; }
      }
      return;
    }
    const lim = this.half - this.cfg.radius;
    if (this.pos.x < -lim) { this.pos.x = -lim; this.vel.x = Math.abs(this.vel.x) * 0.4; }
    else if (this.pos.x > lim) { this.pos.x = lim; this.vel.x = -Math.abs(this.vel.x) * 0.4; }
    if (this.pos.y < -lim) { this.pos.y = -lim; this.vel.y = Math.abs(this.vel.y) * 0.4; }
    else if (this.pos.y > lim) { this.pos.y = lim; this.vel.y = -Math.abs(this.vel.y) * 0.4; }
  }

  _syncMesh(dt = 0) {
    const x = this.pos.x, z = this.pos.y;
    const surfaceY = this.terrain.height(x, z);
    const r = this.cfg.radius;

    // Seat the ball along the surface normal so it nestles into the slope and
    // sits *in* a well, rather than floating straight above the ground.
    const [gx, gz] = this.terrain.gradient(x, z);
    this._N.set(-gx, 1, -gz).normalize();
    this.mesh.position.set(x + this._N.x * r, surfaceY + this._N.y * r, z + this._N.z * r);

    // Contact shadow hugs the surface (lies along the slope, just under the ball).
    this.blob.position.set(x + this._N.x * 0.25, surfaceY + this._N.y * 0.25, z + this._N.z * 0.25);
    this.blob.quaternion.setFromUnitVectors(this._planeNormal, this._N);

    if (this.halo) this.halo.position.copy(this.mesh.position);

    // Roll the ball by how far it actually moved since the last frame
    // (rolling without slipping): axis = surface normal × displacement, angle
    // = distance / radius. Turning it by velocity instead spun it in place
    // whenever velocity and movement disagreed: jittering at a valley bottom,
    // the velocity flipped within a frame while the position barely changed
    // (spin covering 4-7 units in a second it moved under a third of that).
    // Moves made while dragging (dt = 0) are picked up on the next frame.
    if (this.cfg.spin && dt > 0) {
      const p = this.mesh.position, last = (this._lastMeshPos ??= p.clone());
      const d = this._spinD.subVectors(p, last);
      const axis = this._spinAxis.crossVectors(this._N, d);
      const len = axis.length();
      if (len > 1e-5) this.mesh.rotateOnWorldAxis(axis.divideScalar(len), len / this.cfg.radius);
      last.copy(p);
    }
  }

  // --- pointer controls ---------------------------------------------------

  // domElement receives the pointer events and the cursor classes (the hero
  // container); viewElement is the canvas whose rect maps pointer → NDC. They
  // were one element until the canvas learned to bleed past the container
  // (pointer-events:none there, so it can't take events itself).
  attachControls(domElement, camera, viewElement) {
    this.dom = domElement;
    this.view = viewElement || domElement;
    this.camera = camera;
    this._raycaster = new THREE.Raycaster();
    this._ndc = new THREE.Vector2();
    this._closest = new THREE.Vector3();
    this._proj = new THREE.Vector3();
    this._grabOff = new THREE.Vector2(); // see _pointerMove
    this._aim = new THREE.Vector2();
    this._aiming = false; // true once a held drag has a pointer position to follow
    this._touchDrag = false; // the held drag came from the touch grab zone (see grab)
    this._touchSampleOff = new THREE.Vector2(); // flick samples' offset on a touch drag (see _recordSample)
    this._centreProj = new THREE.Vector3();
    // The hand: the point on the pointer's ray the held ball follows, and
    // when it last moved (see _aimAtCursor).
    this._handX = 0; this._handZ = 0; this._handH = 0;
    this._aimTime = 0;

    this._onDown = (e) => this._pointerDown(e);
    this._onMove = (e) => this._pointerMove(e);
    this._onUp = (e) => this._pointerUp(e);

    domElement.addEventListener('pointerdown', this._onDown);
    window.addEventListener('pointermove', this._onMove);
    window.addEventListener('pointerup', this._onUp);
    window.addEventListener('pointercancel', this._onUp);
  }

  _setNdc(e) {
    const r = this.view.getBoundingClientRect();
    this._ndc.set(
      ((e.clientX - r.left) / r.width) * 2 - 1,
      -((e.clientY - r.top) / r.height) * 2 + 1,
    );
  }

  // Is the pointer over (or very near) the ball?
  _isOverBall(e) {
    this._setNdc(e);
    this._raycaster.setFromCamera(this._ndc, this.camera);
    const center = this.mesh.position;
    this._raycaster.ray.closestPointToPoint(center, this._closest);
    return this._closest.distanceTo(center) <= this.cfg.radius * 2.4;
  }

  // Begin a drag started by the widget's touch grab-zone, bypassing the
  // over-ball hit test and the touch guard that _pointerDown applies to
  // presses on the canvas. The shared window pointermove/up handlers (set in
  // attachControls) then drive and end the drag.
  //
  // A touch drag used to hold the ball 60 px above the finger
  // (touchFollow.offsetPx); on the home page it sits under the finger. The
  // hand starts on the ball's ground contact (_takeGrabOff), so touch-down
  // moves nothing.
  grab(e) {
    this.dragging = true;
    this.vel.set(0, 0);
    this._samples.length = 0;
    this.dom.classList.add('is-grabbing');
    if (e && e.clientX != null) {
      this._setNdc(e);
      this._takeGrabOff();
      this._touchTarget(this._touchSampleOff);
      this._touchDrag = true;
      this._aiming = true;
      this._recordSample(this._touchSampleOff);
    } else {
      this._aiming = false; // the ball stays put until the pointer moves
      this._recordSample(null);
    }
  }

  // Offset between the cursor and the ball's ground contact on screen, kept
  // for the rest of the drag (see _pointerMove). The hand starts on that
  // contact, so the first aim finds the ball where it is.
  _takeGrabOff() {
    const x = this.pos.x, z = this.pos.y, h = this.terrain.height(x, z);
    this._proj.set(x, h, z).project(this.camera);
    this._grabOff.set(this._proj.x - this._ndc.x, this._proj.y - this._ndc.y);
    this._handX = x; this._handZ = z; this._handH = h;
    this._aimTime = performance.now();
  }

  // Touch drag: the _grabOff that puts the ball's centre offsetPx straight
  // above the finger (0 on the home page: on the finger). _grabOff places the
  // ground contact; the centre sits a radius up the surface normal from it
  // (as in _syncMesh), which on screen is some px up and to one side, so
  // take that off. Re-read every aim, as the slope under the ball changes.
  // The step from the touch-down offset to this one is a few px; the
  // follow delay turns it into a short drift, not a jump.
  _touchTarget(out) {
    const rect = this.view.getBoundingClientRect();
    const lift = (this.touchCfg.offsetPx * 2) / rect.height; // CSS px -> NDC (y is up)
    const x = this.pos.x, z = this.pos.y, h = this.terrain.height(x, z), r = this.cfg.radius;
    const [gx, gz] = this.terrain.gradient(x, z);
    const n = 1 / Math.hypot(gx, 1, gz);
    const c = this._centreProj.set(x - gx * n * r, h + n * r, z - gz * n * r).project(this.camera);
    const g = this._proj.set(x, h, z).project(this.camera);
    return out.set(g.x - c.x, lift + g.y - c.y);
  }

  _pointerDown(e) {
    if (e.pointerType === 'touch') return; // touch grabs via the widget's grab zone; elsewhere it scrolls the page
    if (!this._isOverBall(e)) return; // only grab when on the ball

    e.preventDefault(); // a grab is never a text-selection start
    this.dragging = true;
    this._aiming = false; // the ball stays put until the pointer moves
    this.vel.set(0, 0);
    this._samples.length = 0;
    this.dom.classList.remove('is-grab');
    this.dom.classList.add('is-grabbing');
    this._recordSample(null);
  }

  _pointerMove(e) {
    if (!this.dragging) {
      // Show the grab cursor only while hovering the ball.
      this.dom.classList.toggle('is-grab', this._isOverBall(e));
      return;
    }
    this._setNdc(e);
    if (!this._aiming) {
      // First move of this drag: remember where the ball's ground contact sits
      // on screen relative to the cursor and keep that offset. Aiming the
      // cursor itself snapped the ball 7-14px on the first 1px move: the
      // ball's centre is a radius above the ground, so a press on its centre
      // points at the ground behind it. (A touch drag takes it at touch-down
      // instead; see grab.)
      this._takeGrabOff();
      this._aiming = true;
    }
    this._aimAtCursor();
    this._recordSample(this._touchDrag ? this._touchSampleOff : this._grabOff);
    this._syncMesh();
  }

  _pointerUp(e) {
    if (!this.dragging) return;
    this.dragging = false;
    this._aiming = false;
    this._touchDrag = false;
    this.dom.classList.remove('is-grabbing');
    // Keep the grab cursor if we're still hovering the ball, else default.
    if (e && e.clientX != null) this.dom.classList.toggle('is-grab', this._isOverBall(e));

    // Flick: velocity from pointer motion over the last ~120ms. Each sample
    // is the pointer's ray (_recordSample); both rays are cut at the height
    // of the hand, so the throw is the pointer's motion at the ball's depth.
    // Not the ball's own motion: that includes the slide over a hill and the
    // touch follow delay, neither of which the hand did.
    const now = performance.now();
    const recent = this._samples.filter((s) => now - s.t < 120);
    if (recent.length >= 2) {
      const a = recent[0], b = recent[recent.length - 1];
      const span = (b.t - a.t) / 1000;
      if (span > 0.001) {
        const h = this._handH, ta = (a.oy - h) / -a.dy, tb = (b.oy - h) / -b.dy;
        this.vel.set(
          (b.ox + b.dx * tb - a.ox - a.dx * ta) / span,
          (b.oz + b.dz * tb - a.oz - a.dz * ta) / span,
        ).multiplyScalar(this.cfg.flickScale);
        const sp = this.vel.length();
        if (sp > this.cfg.maxSpeed) this.vel.multiplyScalar(this.cfg.maxSpeed / sp);
      }
    }
  }

  // Move the held ball with the pointer. "The cursor" is the pointer plus the
  // grab offset (on a touch drag, _touchTarget).
  //
  // The hand is a point on the cursor's ray. Each aim takes the new ray at
  // the hand's last height (the hand carried level with the pointer), then
  // walks along the ray to the nearest ground crossing in the direction of
  // the ground (_groundAlong): forward if that point is above the ground,
  // back if it is under it. So the hand keeps to the crossing it was on and
  // follows it smoothly. On open ground that crossing is the ground under the
  // cursor, so the ball is under it.
  //
  // Where the crossing ends, the hand moves on to the next one. Dragging up
  // over a back hill, the crossing on the front slope ends at the crest and
  // the next is on the ground behind the hill, or past the rim if there is
  // none (the ground is taken as level from the rim out, _groundAt). Dragging
  // back down from behind a hill, the hand keeps to the far side, hidden,
  // until the ray no longer meets it, then comes back over the crest. The walk
  // along the ray is capped at `slide` units/s plus 3x the distance the
  // pointer carried the hand this aim, so a change of crossing is a quick
  // roll over the hill, not a jump; on ground the pointer can see, the cap is
  // not reached. The hand stays on the cursor's ray, so even behind a hill
  // the ball is at the cursor on screen (embed.js ghostBall shows it there).
  //
  // Tried before (2026-11): the ground point the cursor's ray hits first,
  // else the field point nearest the cursor on screen. The first hit jumps
  // from the crest to the ground behind (26.8 units in one 3 px step over a
  // 16-high hill), and with nothing behind a hill near the rim the nearest
  // point was the crest, so the ball stuck there. Before that, a ray march
  // that switched to a flat plane off the ground jumped 75-145 px at the
  // disc's sides while the cursor moved 11 px. Nothing here switches method.
  // Measured 2026-11-06 at 1280x800, dragging up in 3 px steps: the largest
  // move in one frame went from 26.8 to 7.5 units over that hill and from
  // 20.0 to 7.6 dragging back over a 10-high one; past a hill near the rim
  // the ball now goes down its far side to the rim (r 49.4, was stuck on
  // the crest at r 38). On open ground the contact stays within 0.01 px of
  // the cursor.
  _aimAtCursor() {
    if (this._touchDrag) this._touchTarget(this._grabOff);
    const now = performance.now();
    const dt = Math.min(0.05, Math.max(0, (now - this._aimTime) / 1000));
    this._aimTime = now;
    const { origin: o, direction: d } = this._setRay(this._aim.copy(this._ndc).add(this._grabOff));
    const t0 = Math.max(0, (o.y - this._handH) / -d.y);
    const t1 = this._groundAlong(o, d, t0);
    const xz = Math.hypot(d.x, d.z);
    const carried = Math.hypot(o.x + d.x * t0 - this._handX, o.z + d.z * t0 - this._handZ);
    const cap = (this.dragCfg.slide * dt + 3 * carried) / xz;
    const t = t0 + Math.max(-cap, Math.min(cap, t1 - t0));
    this._handX = o.x + d.x * t; this._handZ = o.z + d.z * t; this._handH = o.y + d.y * t;
    this._follow(dt);
  }

  // The ball goes to the hand, kept inside the field and the screen-edge
  // walls. With a follow delay (touchLagMs on touch, mouseLagMs with a
  // mouse; ms) it closes the gap by 1 - e^(-dt/delay) per aim instead, so a
  // moving finger leads the ball by about speed x delay and the ball settles
  // under a finger that stops. The field is convex, so a point between the
  // ball and the clamped hand is inside it too.
  _follow(dt) {
    const x = this.pos.x, z = this.pos.y;
    this.pos.set(this._handX, this._handZ);
    this._clampToField(); // vel is 0 while held
    const ms = this._touchDrag ? this.dragCfg.touchLagMs : this.dragCfg.mouseLagMs;
    if (ms > 0) {
      const k = 1 - Math.exp((-dt * 1000) / ms);
      this.pos.set(x + (this.pos.x - x) * k, z + (this.pos.y - z) * k);
    }
  }

  // Point the raycaster at an NDC point. The ray is kept at least a little
  // downward, so it always meets the ground plane however far above the
  // canvas the pointer goes.
  _setRay(ndc) {
    this._raycaster.setFromCamera(ndc, this.camera);
    const d = this._raycaster.ray.direction;
    if (d.y > -0.05) {
      const s = Math.sqrt((1 - 0.05 * 0.05) / (d.x * d.x + d.z * d.z));
      d.set(d.x * s, -0.05, d.z * s);
    }
    return this._raycaster.ray;
  }

  // Ground height, taken as level past the ball's field limit (the height at
  // the limit), so a ray past the rim still crosses it and the ball stops at
  // the rim rather than on the last crest before it.
  _groundAt(x, z) {
    const lim = this._fieldLimit();
    if (this.terrain.shape === 'circle') {
      const r = Math.hypot(x, z);
      if (r > lim) { x *= lim / r; z *= lim / r; }
    } else {
      x = Math.max(-lim, Math.min(lim, x)); z = Math.max(-lim, Math.min(lim, z));
    }
    return this.terrain.height(x, z);
  }

  // Ray parameter of the ground crossing nearest t0 on the side the ground
  // lies: forward if the ray at t0 is above the ground, back if below. Steps
  // of 0.5 units (hills are 6+ wide), then bisection. One always exists: the
  // ray starts at the camera, above everything, and keeps going down.
  _groundAlong(o, d, t0) {
    const above = (t) => o.y + d.y * t - this._groundAt(o.x + d.x * t, o.z + d.z * t);
    const f0 = above(t0);
    if (f0 === 0) return t0;
    const up = f0 > 0, dir = up ? 0.5 : -0.5;
    let a = t0;
    for (let i = 0; i < 4000; i++) {
      const b = Math.max(0, a + dir);
      if ((above(b) > 0) !== up) {
        let lo = a, hi = b;
        for (let k = 0; k < 14; k++) {
          const m = (lo + hi) / 2;
          if ((above(m) > 0) === up) lo = m; else hi = m;
        }
        return (lo + hi) / 2;
      }
      if (b === 0) return 0;
      a = b;
    }
    return a;
  }

  // Ball centre limit: the rim (or square edge) less one ball radius.
  _fieldLimit() {
    const t = this.terrain;
    return (t.shape === 'circle' ? t.boundaryRadius : t.half) - this.cfg.radius;
  }

  // Flick sample: the ray through the pointer plus `off` (the grab offset
  // with a mouse; on a touch drag the fixed _touchSampleOff, as _grabOff
  // moves with the slope under the ball), or with no offset yet (a press, a
  // grab before any move) the ray through the ball's ground contact, which is
  // where the first move's offset puts it. Rays, not ball positions: the
  // ball's motion includes the slide and the touch delay. (Sampling the ball
  // while the old touch offset eased in sent a 62 px/s flick off at ~50, the
  // speed cap, straight up the screen.)
  _recordSample(off) {
    const r = this._raycaster.ray;
    if (off) this._setRay(this._aim.copy(this._ndc).add(off));
    else {
      r.origin.setFromMatrixPosition(this.camera.matrixWorld);
      r.direction.set(this.pos.x, this.terrain.height(this.pos.x, this.pos.y), this.pos.y).sub(r.origin).normalize();
    }
    const o = r.origin, d = r.direction;
    this._samples.push({ ox: o.x, oy: o.y, oz: o.z, dx: d.x, dy: d.y, dz: d.z, t: performance.now() });
    if (this._samples.length > 8) this._samples.shift();
  }


  dispose() {
    this.dom?.removeEventListener('pointerdown', this._onDown);
    window.removeEventListener('pointermove', this._onMove);
    window.removeEventListener('pointerup', this._onUp);
    window.removeEventListener('pointercancel', this._onUp);
    for (const d of this._disposables) d?.dispose?.();
  }
}

// Radial blob texture in the given color; the material sets blending/opacity so
// the same texture serves as a glow (additive) or a soft shadow (normal).
function makeBlobTexture(color) {
  const c = new THREE.Color(color);
  const rgb = `${Math.round(c.r * 255)},${Math.round(c.g * 255)},${Math.round(c.b * 255)}`;
  const s = 128;
  const cv = document.createElement('canvas');
  cv.width = cv.height = s;
  const ctx = cv.getContext('2d');
  const g = ctx.createRadialGradient(s / 2, s / 2, 0, s / 2, s / 2, s / 2);
  g.addColorStop(0.0, `rgba(${rgb},0.9)`);
  g.addColorStop(0.5, `rgba(${rgb},0.3)`);
  g.addColorStop(1.0, `rgba(${rgb},0)`);
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, s, s);
  return new THREE.CanvasTexture(cv);
}

// Sphere texture so a matte ball's rotation is visible as it rolls. Without a
// palette: a dark base with faint construction lines. With a palette: coloured
// longitude panels (a "beach-ball") separated by thin seams.
function makeGridTexture(baseHex, lineHex, lon, lat, palette) {
  const w = 256, h = 128;
  const cv = document.createElement('canvas');
  cv.width = w; cv.height = h;
  const ctx = cv.getContext('2d');

  if (palette && palette.length) {
    const n = palette.length;
    for (let k = 0; k < n; k++) {            // coloured longitude panels
      ctx.fillStyle = palette[k];
      ctx.fillRect(Math.floor((k / n) * w), 0, Math.ceil(w / n) + 1, h);
    }
    ctx.strokeStyle = lineHex;
    ctx.lineWidth = 2;
    for (let k = 0; k <= n; k++) {            // panel seams
      const x = (k / n) * w;
      ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, h); ctx.stroke();
    }
    for (let k = 1; k < lat; k++) {           // a couple of parallels for spin
      const y = (k / lat) * h;
      ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(w, y); ctx.stroke();
    }
  } else {
    ctx.fillStyle = baseHex;
    ctx.fillRect(0, 0, w, h);
    ctx.strokeStyle = lineHex;
    ctx.lineWidth = 3;
    ctx.lineCap = 'round';
    for (let k = 0; k < lon; k++) {            // meridians
      const x = (k + 0.5) / lon * w;
      ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, h); ctx.stroke();
    }
    for (let k = 1; k < lat; k++) {            // parallels
      const y = k / lat * h;
      ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(w, y); ctx.stroke();
    }
  }

  const tex = new THREE.CanvasTexture(cv);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  return tex;
}
