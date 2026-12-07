// widget.js — assembles the scene: renderer, fixed drifting camera, lights,
// environment reflections, terrain, ball, optional bloom, and the render loop.
//
// Usage:
//   import { ElevationWidget } from './widget.js';
//   const w = new ElevationWidget(container, { theme, config });
//   ...later: w.dispose();

import * as THREE from 'three';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
// Bloom post-processing is loaded lazily (see _initBloom) only when a theme
// enables it, so the common no-bloom path never fetches those modules.

import { HeightField } from './terrain.js';
import { Ball } from './ball.js';
import { Tilt } from './tilt.js';

export class ElevationWidget {
  constructor(container, { theme, config }) {
    this.container = container;
    this.theme = theme;
    this.config = config;

    const w = container.clientWidth || window.innerWidth;
    const h = container.clientHeight || window.innerHeight;

    // Canvas bleed (config.bleedPx: {top, bottom, side, fadeTop}): the canvas
    // extends past the container box so the BALL can render beyond the hero
    // frame (over the caption below, up behind the buttons above) instead of
    // clipping at the edge. The terrain gets the top bleed too, so a tall
    // back hill is not sliced off at the top of the box. It stays cropped at
    // the sides and the bottom (_renderBled), because that crop is part of
    // the framing (_fitMinWidth dollies in and lets the disc crop on
    // purpose). fadeTop fades the canvas out over its top px, so a hill
    // taller than the bleed never ends in a hard line. A bleeding canvas is
    // pointer-events:none with input handled on the container, so page
    // content under the bleed stays clickable.
    this._bleedSpec = config.bleedPx || null;

    // --- renderer ---
    // Transparent themes (blueprint) let the CSS graph-paper show through.
    this.renderer = new THREE.WebGLRenderer({ antialias: true, alpha: !!theme.transparent });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.setSize(w, h);
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.1;
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    container.appendChild(this.renderer.domElement);

    // --- scene + atmosphere ---
    this.scene = new THREE.Scene();
    this.scene.fog = new THREE.Fog(theme.fog.color, theme.fog.near, theme.fog.far);
    // Backdrop is scoped to the widget's own container so the widget can be
    // embedded without touching the host page's <body>.
    if (theme.transparent) {
      this.scene.background = null;
      this.renderer.setClearColor(0x000000, 0);
      if (theme.bodyClass) container.classList.add(theme.bodyClass); // CSS paints the backdrop
    } else {
      this.scene.background = new THREE.Color(theme.background);
      container.style.background = theme.background;
    }
    this._bodyClass = theme.transparent ? theme.bodyClass : null;

    // Environment map drives the chrome ball's reflections. A theme with
    // env.fill skips it and lights the ball with a plain hemisphere light
    // instead (added below, once the ball's layer is known): building the
    // map took ~34 ms of the page's load freeze (2026-11-11).
    if (!theme.env.fill) {
      const pmrem = new THREE.PMREMGenerator(this.renderer);
      this._envRT = pmrem.fromScene(new RoomEnvironment(), 0.04);
      this.scene.environment = this._envRT.texture;
      pmrem.dispose();
    }

    // --- camera (fixed, gentle drift only) ---
    const cam = config.camera;
    this.camera = new THREE.PerspectiveCamera(cam.fov, w / h, 0.1, 2000);
    this._camBase = new THREE.Vector3(0, cam.height, cam.distance);
    this._camBase0 = this._camBase.clone(); // pristine framing; _fitMinWidth dollies from here
    this._lookY = cam.lookY ?? 0; // vertical framing offset of the look target
    this._applySize();
    this.camera.position.copy(this._camBase);
    this.camera.lookAt(0, this._lookY, 0);

    // --- lights (env already lights PBR; these add shape + a key highlight) ---
    // layers.enableAll so they light both render passes of the bleed path
    // (terrain on layer 0, ball on layer 1); a no-op for single-pass renders.
    const hemi = new THREE.HemisphereLight(0xeaf1fb, 0x9aa7bd, 0.7);
    const key = new THREE.DirectionalLight(0xffffff, 0.95);
    key.position.set(70, 120, 55); // soft top light — enough shape, no dark pits
    const fill = new THREE.DirectionalLight(0xdce6ff, 0.45);
    fill.position.set(-90, 70, -60);
    for (const l of [hemi, key, fill]) { l.layers.enableAll(); this.scene.add(l); }

    // --- content ---
    this.terrain = new HeightField(config, theme);
    this.scene.add(this.terrain.group);

    this.ball = new Ball(config, theme, this.terrain);
    this.scene.add(this.ball.group);
    // Events land on the container (the canvas may bleed past it and is then
    // pointer-events:none); NDC math uses the canvas rect, which the camera's
    // view offset makes the projection's frame.
    this.ball.attachControls(container, this.camera, this.renderer.domElement);
    if (this._bleedSpec) {
      // Ball + shadow on their own layer so the bleed path can render them
      // unscissored while the terrain stays clipped at the box's sides and
      // bottom.
      this.ball.group.traverse((o) => o.layers.set(1));
      this.renderer.autoClear = false; // _frame clears manually, scissor-free
      this._buildTopFade();
    }
    if (theme.env.fill) {
      // On the bleed path it sits on the ball's layer, so only the ball is
      // lit by it. (Without bleed it lights the terrain too.)
      const f = theme.env.fill;
      const light = new THREE.HemisphereLight(f.sky, f.ground, f.intensity);
      light.layers.set(this._bleedSpec ? 1 : 0);
      this.scene.add(light);
    }

    // --- optional bloom (lazy-loaded) ---
    if (theme.bloom.enabled) this._initBloom(w, h);

    // --- hover/click lift (pointer devices only) ---
    this._attachLift();
    // --- touch-only grab zone so the ball can be picked up without scrolling ---
    this._attachBallGrab();
    // --- phone tilt rolls the ball (tilt.js) ---
    this.tilt = Tilt.create(this, config.tilt);

    // --- loop + resize ---
    this.clock = new THREE.Clock();
    this._t = 0;
    this._resize = () => this._onResize();
    this._ro = new ResizeObserver(this._resize);
    this._ro.observe(container);
    window.addEventListener('resize', this._resize);

    this._tick = () => this._frame();
    this._raf = 0;
    this._visible = true;
    // Compile every shader before the first frame, without blocking: drawn
    // straight away they compiled inside that frame (~29 ms of the ~110 ms
    // the page froze on load, measured 2026-11-11, Chrome, M2 Pro). With
    // KHR_parallel_shader_compile the driver does it off the main thread;
    // without it compileAsync costs what the first frame did.
    const start = () => {
      this._ready = true;
      if (this._visible && !this._raf && !this._disposed) {
        this.clock.getDelta();
        this._raf = requestAnimationFrame(this._tick);
      }
    };
    this.renderer.compileAsync(this.scene, this.camera).then(start, start);

    // Stop rendering while the hero is scrolled out of view, and start again
    // when it comes back. Without this the scene draws 60 frames a second
    // the whole time the page is open, in every visible window. The margin
    // covers the canvas bleed, so a ball drawn past the box still animates.
    this._io = new IntersectionObserver(([entry]) => {
      this.tilt?.setVisible(entry.isIntersecting);  // no sensor while off screen
      this._visible = entry.isIntersecting;
      if (entry.isIntersecting) {
        if (!this._raf && this._ready) {
          this.clock.getDelta();                       // drop the paused time
          this._raf = requestAnimationFrame(this._tick);
        }
      } else if (this._raf) {
        cancelAnimationFrame(this._raf);
        this._raf = 0;
      }
    }, { rootMargin: '200px 0px' });
    this._io.observe(container);
  }

  // Lazy-load the post-processing stack and build the bloom composer. Only runs
  // for themes with bloom enabled; the render loop renders plainly until the
  // composer is ready. NOTE: these addons aren't vendored under /elevation/vendor
  // — add them there (or point the importmap at a CDN) before using a bloom theme.
  async _initBloom(w, h) {
    const [{ EffectComposer }, { RenderPass }, { UnrealBloomPass }, { OutputPass }] = await Promise.all([
      import('three/addons/postprocessing/EffectComposer.js'),
      import('three/addons/postprocessing/RenderPass.js'),
      import('three/addons/postprocessing/UnrealBloomPass.js'),
      import('three/addons/postprocessing/OutputPass.js'),
    ]);
    const b = this.theme.bloom;
    const composer = new EffectComposer(this.renderer);
    composer.addPass(new RenderPass(this.scene, this.camera));
    composer.addPass(new UnrealBloomPass(new THREE.Vector2(w, h), b.strength, b.radius, b.threshold));
    composer.addPass(new OutputPass());
    composer.setPixelRatio(this.renderer.getPixelRatio());
    composer.setSize(w, h);
    this.composer = composer;
  }

  // Hovering the terrain raises a bump with its peak under the cursor (a
  // preview). With config.draw, a left press keeps that bump where it
  // stands, a right press (or Ctrl-click, a Mac's right click) turns it into
  // a hole, and dragging lays it along the path. What is drawn holds for a
  // moment after release, then sinks back (terrain.js, drawing section).
  // A mouse press on the ball grabs the ball instead. Without config.draw a
  // press makes a short-lived pop (terrain.burst), as before.
  //
  // Touch (the hero is touch-action: pan-y): a vertical drag scrolls the
  // page, a horizontal drag raises along the path, a tap leaves the bump a
  // preview would show, and a press held still for draw.longPress seconds
  // digs, then keeps digging while held or dragged sideways. Without
  // config.draw a horizontal drag lifts and a tap pokes, both short-lived.
  _attachLift() {
    // Listeners live on the container (the canvas may bleed past it and is
    // then pointer-events:none); the NDC mapping uses the CANVAS rect, since
    // that is the frame the camera's view offset projects into.
    const dom = this.container;
    const view = this.renderer.domElement;
    const draw = this.terrain.canDraw;
    this._liftRay = new THREE.Raycaster();
    this._liftNdc = new THREE.Vector2();
    this._liftPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0); // ground plane y=0
    this._liftHit = new THREE.Vector3();
    this._stroke = null; // pointerId of the mouse stroke being drawn
    this._liftQuiet = null; // screen point where the last mouse stroke ended (see _onLiftMove)
    const full = this.config.draw?.height ?? 8; // a touch keeps a full-height bump

    // Where the pointer points on the ground. With config.draw, the spot
    // whose bump would stand with its peak under the pointer
    // (terrain.aimAt). This used to be where the ray met the flat plane
    // y = 0, which on a hill or in a valley is 15 units or more from the
    // ground the pointer is on, so the bump landed behind or in front of the
    // cursor. The plane is still the fallback (a ray that misses), and
    // without config.draw it is used as before.
    const groundPoint = (e) => {
      const r = view.getBoundingClientRect();
      this._liftNdc.set(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
      this._liftRay.setFromCamera(this._liftNdc, this.camera);
      if (draw && this.terrain.aimAt(this._liftRay.ray, this._liftHit)) return this._liftHit;
      return this._liftRay.ray.intersectPlane(this._liftPlane, this._liftHit) ? this._liftHit : null;
    };

    // A burst at p (no config.draw). overBallOk lets touch taps poke the
    // ground near the ball too: touch picks the ball up only through the
    // grab zone (a tap on the zone never reaches here), so a tap beside it
    // is a poke. A mouse press near the ball is a grab.
    const burstAt = (p, overBallOk) => {
      if (!overBallOk && Math.hypot(p.x - this.ball.pos.x, p.z - this.ball.pos.y) < this.ball.cfg.radius * 2.4) return;
      this.terrain.burst(p.x, p.z);
    };

    const endStroke = () => {
      if (this._stroke == null) return;
      const id = this._stroke;
      this._stroke = null;
      this.terrain.drawEnd();
      try { if (dom.hasPointerCapture(id)) dom.releasePointerCapture(id); } catch (_) { /* gone */ }
    };

    this._onLiftMove = (e) => {
      if (e.pointerType === 'touch') { this._touchMove(e, groundPoint); return; }
      if (this._stroke != null) {
        // A release we never saw (e.g. it happened in another window).
        if (e.buttons === 0) { endStroke(); return; }
        const p = groundPoint(e);
        if (p) this.terrain.drawTo(p.x, p.z);
        return;
      }
      if (this.ball.dragging) { this.terrain.hoverEnd(); return; } // don't fight a ball drag
      // After a stroke the preview stays off until the pointer has moved
      // 30 px (about half a bump's width) from the release; a new preview
      // rising on the one just kept read as the hill still growing.
      const q = this._liftQuiet;
      if (q) {
        if (Math.hypot(e.clientX - q.x, e.clientY - q.y) < 30) return;
        this._liftQuiet = null;
      }
      const p = groundPoint(e);
      if (p) this.terrain.hoverAt(p.x, p.z); else this.terrain.hoverEnd();
    };
    this._onLiftLeave = () => { if (this._stroke == null) this.terrain.hoverEnd(); };

    this._onLiftDown = (e) => {
      // A press on the grab zone (a child, so it bubbles here now that the
      // listeners sit on the container) is a ball drag, not a draw/poke.
      if (this._grabZone && e.target === this._grabZone) return;
      if (e.pointerType === 'touch') { this._touchDown(e, groundPoint); return; }
      // The ball's pointerdown runs first (attached earlier, same element), so
      // a press that grabbed the ball is already a drag here.
      if (this.ball.dragging) return;
      const p = groundPoint(e);
      if (!p) return;
      if (!draw) { burstAt(p, false); return; }
      if (this._stroke != null || (e.button !== 0 && e.button !== 2)) return;
      e.preventDefault(); // no text selection while drawing
      // The press keeps the preview bump where it stands (a right press
      // turns it into a hole); terrain.drawStart takes it over.
      this.terrain.drawStart(p.x, p.z, e.button === 2 || e.ctrlKey ? -1 : 1);
      this._stroke = e.pointerId;
      // Capture, so a drag that leaves the hero keeps drawing until release.
      try { dom.setPointerCapture(e.pointerId); } catch (_) { /* older browsers */ }
    };
    this._onLiftUp = (e) => {
      if (e.pointerType !== 'touch') {
        if (this._stroke === e.pointerId) {
          endStroke();
          this._liftQuiet = { x: e.clientX, y: e.clientY };
        }
        return;
      }
      const tc = this._touch;
      if (!tc || tc.id !== e.pointerId) return;
      this._touch = null;
      clearTimeout(tc.timer);
      if (tc.mode === 'draw' || tc.mode === 'dig') { this.terrain.drawEnd(); return; }
      if (tc.mode === 'lift') { this.terrain.hoverEnd(); return; }
      // A quick, near-stationary touch is a tap: a small hill (or, without
      // config.draw, a poke), even over the ball.
      const moved = Math.hypot(e.clientX - tc.x, e.clientY - tc.y);
      if (tc.mode === 'pending' && moved <= 10 && e.timeStamp - tc.t <= 600) {
        const p = groundPoint(e);
        if (!p) return;
        // A drawn tap already counts toward tilt through terrain.drawStrokes.
        if (draw) { this.terrain.drawStart(p.x, p.z, 1, full); this.terrain.drawEnd(); }
        else { burstAt(p, true); this.tilt?.noteTap(); }
      }
    };
    this._onLiftCancel = (e) => {
      if (e.pointerType !== 'touch') { if (this._stroke === e.pointerId) endStroke(); return; }
      const tc = this._touch;
      if (!tc || tc.id !== e.pointerId) return;
      this._touch = null;
      clearTimeout(tc.timer);
      if (tc.mode === 'draw' || tc.mode === 'dig') this.terrain.drawEnd();
      else this.terrain.hoverEnd();
    };
    this._onLostCapture = (e) => { if (this._stroke === e.pointerId) endStroke(); };
    // Right-click digs, so the browser menu stays shut over the hero. This
    // also stops a long touch press opening it on Android.
    this._onContextMenu = (e) => { if (draw) e.preventDefault(); };

    dom.addEventListener('pointermove', this._onLiftMove);
    dom.addEventListener('pointerdown', this._onLiftDown);
    dom.addEventListener('pointerup', this._onLiftUp);
    dom.addEventListener('pointercancel', this._onLiftCancel);
    dom.addEventListener('pointerleave', this._onLiftLeave);
    dom.addEventListener('lostpointercapture', this._onLostCapture);
    dom.addEventListener('contextmenu', this._onContextMenu);
  }

  // A small transparent disc that tracks the ball. Because it's touch-action:
  // none, a touch starting on it drags the ball freely (no page scroll), while
  // touches anywhere else on the canvas still scroll or draw. A mouse grabs
  // the ball straight off the canvas instead (_onGrab ignores mouse presses,
  // which bubble to Ball._pointerDown on the container).
  //
  // any-pointer, not pointer: a touchscreen laptop reports its primary pointer
  // as the trackpad (pointer: fine), so testing pointer left it with no way to
  // pick the ball up by touch.
  _attachBallGrab() {
    if (!window.matchMedia || !window.matchMedia('(any-pointer: coarse)').matches) return;
    const zone = document.createElement('div');
    Object.assign(zone.style, {
      position: 'absolute', left: '0', top: '0', transform: 'translate(-999px, -999px)',
      width: '76px', height: '76px', margin: '-38px 0 0 -38px',
      borderRadius: '50%', background: 'transparent', touchAction: 'none', zIndex: '3',
    });
    this.container.appendChild(zone);
    this._grabZone = zone;
    this._grabVec = new THREE.Vector3();

    this._onGrab = (e) => {
      if (e.pointerType !== 'touch') return;
      this.ball.grab(e);                             // shared window move/up finish the drag
      try { zone.setPointerCapture(e.pointerId); } catch (_) { /* older browsers */ }
      e.preventDefault();
    };
    zone.addEventListener('pointerdown', this._onGrab);
  }

  // Keep the grab zone centred on the ball's projected screen position.
  // Projection NDC spans the CANVAS (view offset included); the zone is
  // positioned in container coordinates, so shift by the bleed offsets.
  //
  // Moved with a transform, not left/top, and only when the position has
  // changed: left/top made the browser lay the page out again every frame.
  // The canvas size comes from _applySize instead of reading the container
  // each frame.
  _positionGrabZone() {
    const bl = this._bl;
    const x = this.ball.pos.x, z = this.ball.pos.y;
    const y = this.terrain.height(x, z) + this.ball.cfg.radius; // ~ball centre
    this._grabVec.set(x, y, z).project(this.camera);
    const at = `translate(${((this._grabVec.x * 0.5 + 0.5) * this._vw - bl.l).toFixed(1)}px, ${((-this._grabVec.y * 0.5 + 0.5) * this._vh - bl.t).toFixed(1)}px)`;
    if (at !== this._zoneAt) { this._zoneAt = at; this._grabZone.style.transform = at; }
  }

  // Touch press: what it is gets decided on the first real movement
  // (_touchMove) or on release. With config.draw, a press held still for
  // draw.longPress seconds turns into digging at once, so the hole shows
  // while the finger is down. We never preventDefault, so a vertical drag
  // still scrolls the page.
  _touchDown(e, groundPoint) {
    if (this._touch) return; // one finger draws; a second is left alone
    const p = groundPoint(e);
    const tc = (this._touch = {
      id: e.pointerId, x: e.clientX, y: e.clientY, t: e.timeStamp, mode: 'pending',
      gx: p ? p.x : null, gz: p ? p.z : null, timer: 0,
    });
    const hold = this.config.draw?.longPress;
    if (this.terrain.canDraw && hold && p) {
      tc.timer = setTimeout(() => {
        if (this._touch !== tc || tc.mode !== 'pending' || this.ball.dragging) return;
        tc.mode = 'dig';
        this.terrain.drawStart(tc.gx, tc.gz, -1, 0); // the hole eases in
      }, hold * 1000);
    }
  }

  // Touch drag: lock to an axis on first real movement. Horizontal → raise
  // along the drag (kept with config.draw; without it, a short-lived lift);
  // vertical → leave it to the browser (pan-y scroll). After a long press
  // (mode 'dig') sideways moves dig along the path; a vertical move scrolls,
  // the browser cancels the touch, and that ends the stroke.
  _touchMove(e, groundPoint) {
    if (this.ball.dragging) return; // captured grab-zone moves bubble here too
    const tc = this._touch;
    if (!tc || tc.id !== e.pointerId || tc.mode === 'scroll') return;
    if (tc.mode === 'pending') {
      const dx = e.clientX - tc.x, dy = e.clientY - tc.y;
      if (Math.hypot(dx, dy) < 8) return;            // wait for a clear direction
      clearTimeout(tc.timer);
      if (Math.abs(dx) <= Math.abs(dy)) { tc.mode = 'scroll'; return; } // hand the gesture to the page
      if (this.terrain.canDraw && tc.gx != null) {
        tc.mode = 'draw';
        this.terrain.drawStart(tc.gx, tc.gz, 1, this.config.draw.height ?? 8); // a full-height bump
      } else tc.mode = 'lift';
    }
    const p = groundPoint(e);
    if (!p) return;
    if (tc.mode === 'lift') this.terrain.hoverAt(p.x, p.z);
    else this.terrain.drawTo(p.x, p.z);            // 'draw' or 'dig'
  }

  _frame() {
    this._raf = requestAnimationFrame(this._tick);
    const dt = Math.min(this.clock.getDelta(), 0.05); // clamp to avoid jumps on tab refocus
    this._t += dt;

    this.terrain.morph(dt);
    this.terrain.update();
    this.tilt?.update(dt);   // before the ball: sees a release's flick speed, sets ball.push
    this.ball.update(dt);

    // Subtle Lissajous camera breathing — depth without letting the user orbit.
    const d = this.config.camera.drift;
    this.camera.position.set(
      this._camBase.x + Math.sin(this._t * d.speed) * d.ampX,
      this._camBase.y,
      this._camBase.z + Math.cos(this._t * d.speed * 1.3) * d.ampZ,
    );
    this.camera.lookAt(0, this._lookY, 0);
    if (this._wallsDue) { this._wallsDue = false; this._fitWalls(); }

    if (this._grabZone) this._positionGrabZone();

    if (this.composer) this.composer.render();
    else if (this._bleedSpec) this._renderBled();
    else this.renderer.render(this.scene, this.camera);
  }

  // Bleed render: terrain scissored to the container box plus the top bleed,
  // then the ball + shadow (layer 1) over the whole canvas. The scissor runs
  // up to the canvas top, so a tall back hill is not cut at the box top; the
  // sides and bottom keep the box's crop, which is part of the framing. The
  // passes share one depth buffer, so the terrain still occludes a ball
  // behind a hill, in the box and above it; below and beside the box there
  // is no terrain to occlude. Scissor origin is the canvas's bottom-left,
  // hence bl.b.
  _renderBled() {
    const r = this.renderer, bl = this._bl;
    r.setScissorTest(false);
    r.clear();
    r.setScissorTest(true);
    r.setScissor(bl.l, bl.b, this.container.clientWidth, this.container.clientHeight + bl.t);
    this.camera.layers.set(0);
    r.render(this.scene, this.camera);
    r.setScissorTest(false);
    this.camera.layers.set(1);
    r.render(this.scene, this.camera);
    this.camera.layers.set(0);
  }

  // The top fade (bleedPx.fadeTop): the canvas fades in over its top
  // fadeTop px, so a hill taller than the top bleed (or a ball dragged that
  // high) fades out there instead of ending in a straight line. It is drawn
  // last in the ball pass as a strip over that band, whose blend multiplies
  // every pixel already drawn there, colour and alpha alike, by 0 at the
  // canvas top rising linearly to 1 at fadeTop px. The canvas is
  // premultiplied-alpha, so that is exactly what a CSS
  // mask-image: linear-gradient(transparent, #000 fadeTop px) did, for the
  // fill, the lines, the contact shadow and the ball alike, without the
  // mask's extra compositing pass over the whole canvas every frame.
  _buildTopFade() {
    const geo = new THREE.BufferGeometry();
    // A unit square; the vertex shader places it over the band.
    geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0, 1, 1, 0]), 3));
    geo.setIndex([0, 1, 2, 2, 1, 3]);
    const mat = new THREE.ShaderMaterial({
      uniforms: {
        uBand: { value: 0 },  // band height as a fraction of the canvas height
        uTop: { value: 1 },   // canvas height, drawing-buffer px
        uFade: { value: 1 },  // band height, drawing-buffer px
      },
      vertexShader: `
        uniform float uBand;
        void main() { gl_Position = vec4(position.x * 2.0 - 1.0, 1.0 - position.y * 2.0 * uBand, 0.0, 1.0); }`,
      fragmentShader: `
        uniform float uTop; uniform float uFade;
        void main() { gl_FragColor = vec4(0.0, 0.0, 0.0, clamp((uTop - gl_FragCoord.y) / uFade, 0.0, 1.0)); }`,
      transparent: true,
      depthTest: false,
      depthWrite: false,
      side: THREE.DoubleSide, // the y flip above winds it clockwise
      // destination × source alpha, in colour and alpha
      blending: THREE.CustomBlending,
      blendEquation: THREE.AddEquation,
      blendSrc: THREE.ZeroFactor,
      blendDst: THREE.SrcAlphaFactor,
      blendSrcAlpha: THREE.ZeroFactor,
      blendDstAlpha: THREE.SrcAlphaFactor,
    });
    const mesh = (this._topFade = new THREE.Mesh(geo, mat));
    mesh.frustumCulled = false;
    mesh.renderOrder = 1e9; // after everything else in the ball pass
    mesh.layers.set(1);
    mesh.visible = false;
    this.scene.add(mesh);
    if (this._topFadeArgs) this._setTopFade(...this._topFadeArgs);
  }

  // Size the top fade for a canvas vh CSS px tall; fade 0 turns it off.
  _setTopFade(fade, vh) {
    this._topFadeArgs = [fade, vh];
    const m = this._topFade;
    if (!m) return;
    const pr = this.renderer.getPixelRatio();
    m.visible = fade > 0;
    m.material.uniforms.uBand.value = fade / vh;
    m.material.uniforms.uTop.value = this.renderer.domElement.height;
    m.material.uniforms.uFade.value = fade * pr;
  }

  // How far the canvas may extend past the container on each side. Vertical
  // bleed is taken as given (absolute positioning can't add page height), but
  // side bleed is clamped to the space the viewport actually has — a canvas
  // poking past the page edge would give the whole site a horizontal
  // scrollbar. clientWidth (not innerWidth) so the scrollbar gutter the site
  // reserves doesn't count as available space.
  _bleed() {
    const spec = this._bleedSpec;
    if (!spec) return { l: 0, r: 0, t: 0, b: 0 };
    const rect = this.container.getBoundingClientRect();
    const vw = document.documentElement.clientWidth;
    return {
      l: Math.max(0, Math.min(spec.side ?? 0, rect.left)),
      r: Math.max(0, Math.min(spec.side ?? 0, vw - rect.right)),
      t: spec.top ?? 0,
      b: spec.bottom ?? 0,
    };
  }

  // Size renderer + camera for the container, plus any bleed. The camera's
  // fov/aspect describe the CONTAINER box — the framing everything else is
  // tuned against — and setViewOffset then renders that framing plus the
  // bleed margins around it, so enabling bleed changes nothing inside the box.
  _applySize() {
    const w = this.container.clientWidth || window.innerWidth;
    const h = this.container.clientHeight || window.innerHeight;
    const bl = (this._bl = this._bleed());
    const vw = (this._vw = w + bl.l + bl.r), vh = (this._vh = h + bl.t + bl.b);
    this.renderer.setSize(vw, vh);
    if (this._bleedSpec) {
      // Fade the canvas in over its top fadeTop px (_buildTopFade). Only a
      // hill taller than the top bleed (or a ball dragged that high) reaches
      // this band; it fades out there instead of ending in a straight line.
      this._setTopFade(bl.t > 0 ? Math.min(this._bleedSpec.fadeTop ?? 0, bl.t) : 0, vh);
      Object.assign(this.renderer.domElement.style, {
        position: 'absolute',
        left: -bl.l + 'px',
        top: -bl.t + 'px',
        // Input lands on the container; page content under the bleed (the
        // buttons above, the caption below) must stay hoverable + clickable.
        pointerEvents: 'none',
        // Above the caption below, so the ball draws over it. The hero text
        // and buttons above sit at z-index 3 (index.html .hero), so hills
        // and the ball pass behind them.
        zIndex: '2',
      });
      this.camera.setViewOffset(w, h, -bl.l, -bl.t, vw, vh);
    }
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.composer?.setSize(vw, vh);
    this._fitMinWidth();
    this._wallsDue = true; // measured in _frame, once the camera has moved
  }

  _onResize() {
    this._applySize();
  }

  // Floor on the landscape's RENDERED width: config.minVisualWidthPx (px, or
  // a function returning px). The camera has a fixed vertical fov, so canvas
  // width alone cannot grow the disc — its projected size follows canvas
  // height. When the disc would render narrower than the floor (squat or
  // narrow canvases), dolly the camera base toward the look target until the
  // disc's projected diameter meets it; the frame edges then CROP the
  // landscape rather than the landscape shrinking — the invariant is that
  // it is never narrower than the text column above it.
  _fitMinWidth() {
    const spec = this.config.minVisualWidthPx;
    if (!spec) return;
    const T = Math.max(1, typeof spec === 'function' ? spec() : spec);
    const h = this.container.clientHeight || window.innerHeight;
    const halfV = Math.tan((this.camera.fov * Math.PI) / 360);
    const W = this.config.radius ? this.config.radius * 2 : this.config.size;
    // px-per-world-unit at depth L is (h/2)/(L·halfV); disc px = W·(h/2)/(L·halfV).
    // Enforce disc px ≥ T  →  L ≤ W·h / (2·T·halfV).
    const Lmax = (W * h) / (2 * T * halfV);
    const target = new THREE.Vector3(0, this._lookY, 0);
    const L0 = this._camBase0.distanceTo(target);
    const s = Math.min(1, Lmax / L0);
    this._camBase.copy(target).addScaledVector(this._camBase0.clone().sub(target), s);
  }

  // On a narrow screen _fitMinWidth crops the sides of the disc (at 375px
  // wide, from 0.60 of the radius), and a ball rolling there went out of
  // view (16% of the time at 375px, once for 49 s). Wall it in instead: each
  // cropped side edge of the canvas, traced onto the ground (y = 0), is a
  // straight line; moved one ball radius inward, it becomes a wall the ball
  // bounces off (Ball.walls). Sides the disc does not reach get no wall.
  // Re-run after every resize, once the camera has moved.
  _fitWalls() {
    const R = this.terrain.boundaryRadius, br = this.ball.cfg.radius;
    this.camera.updateMatrixWorld();
    const rect = this.renderer.domElement.getBoundingClientRect();
    const ray = (this._wallRay ??= new THREE.Raycaster());
    const plane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
    const ndc = new THREE.Vector2(), a = new THREE.Vector3(), b = new THREE.Vector3();
    const ground = (px, ndcY, out) => {
      ndc.set((px / rect.width) * 2 - 1, ndcY);
      ray.setFromCamera(ndc, this.camera);
      return ray.ray.intersectPlane(plane, out);
    };
    const walls = [];
    // Visible part of the canvas, in canvas px (it may bleed past the page).
    for (const px of [Math.max(0, -rect.left), Math.min(rect.width, window.innerWidth - rect.left)]) {
      if (!ground(px, -0.9, a) || !ground(px, 0.2, b)) continue;
      const dx = b.x - a.x, dz = b.z - a.z, len = Math.hypot(dx, dz);
      if (len < 1e-6) continue;
      let nx = -dz / len, nz = dx / len;             // perpendicular to the edge line
      if (nx * -a.x + nz * -a.z < 0) { nx = -nx; nz = -nz; } // point it at the centre
      const d = nx * a.x + nz * a.z + br;            // one ball radius inside the edge
      if (d > -(R - br)) walls.push({ nx, nz, d });  // the line cuts the field
    }
    this.ball.walls = walls;
  }

  dispose() {
    this._disposed = true; // a compileAsync still pending must not start the loop
    cancelAnimationFrame(this._raf);
    this._raf = 0;
    this._io.disconnect();
    if (this._bodyClass) this.container.classList.remove(this._bodyClass);
    this._ro.disconnect();
    window.removeEventListener('resize', this._resize);
    const dom = this.container; // the lift listeners live on the container
    dom.removeEventListener('pointermove', this._onLiftMove);
    dom.removeEventListener('pointerdown', this._onLiftDown);
    dom.removeEventListener('pointerup', this._onLiftUp);
    dom.removeEventListener('pointercancel', this._onLiftCancel);
    dom.removeEventListener('pointerleave', this._onLiftLeave);
    dom.removeEventListener('lostpointercapture', this._onLostCapture);
    dom.removeEventListener('contextmenu', this._onContextMenu);
    clearTimeout(this._touch?.timer);
    if (this._grabZone) { this._grabZone.removeEventListener('pointerdown', this._onGrab); this._grabZone.remove(); }
    this.tilt?.dispose();
    this.ball.dispose();
    this.terrain.dispose();
    this._topFade?.geometry.dispose();
    this._topFade?.material.dispose();
    this._envRT?.dispose();
    this.composer?.dispose?.();
    this.renderer.dispose();
    // Release the WebGL context immediately rather than waiting for GC —
    // matters when the widget is rebuilt repeatedly (theme toggling), since
    // browsers cap live contexts and evict the oldest.
    this.renderer.forceContextLoss?.();
    this.renderer.domElement.remove();
  }
}
