// tilt.js — on phones and tablets, tilting the device rolls the ball.
//
// Usage (widget.js does this when config.tilt.enabled):
//   const tilt = Tilt.create(widget, config.tilt);   // null where unsupported
//   per frame:   tilt.update(dt)     -> sets widget.ball.push (world x, z)
//   tap poke:    tilt.noteTap()
//   in view:     tilt.setVisible(bool)
//   teardown:    tilt.dispose()
//
// Where the sensor needs no prompt, tilt is on from the start:
//  - Android and others: listening starts as soon as the hero is on screen,
//    with no UI. (Browsers without DeviceOrientationEvent.requestPermission,
//    and Chrome, whose requestPermission grants at once without a prompt.
//    We ask once at load, outside any gesture; see _probe.)
//  - iOS (requestPermission can only prompt inside a user gesture): that
//    first ask is rejected. Then nothing happens until the user is clearly
//    playing with the landscape (ENGAGE below). Then a small pill fades in
//    under the hero, "Roll by tilting [Turn on] x". Tapping it calls
//    requestPermission(). Granted: tilt starts, the pill goes. Denied, or
//    closed with its x: the pill goes and never comes back (localStorage).
//    The system prompt is never raised on its own.
//
// Angles. From beta/gamma we build the "up" vector in device coordinates,
// turn it into screen coordinates with screen.orientation.angle, and read two
// angles: how far the screen's right edge is below level, and how far its top
// edge is tipped up (atan2, so it stays continuous through upright). The
// "level" reference is the angle the phone is held at when tilt starts, and
// then eases toward the current angle with a 30 s time constant, so a change
// in how the phone is held stops pulling after a minute or so. A deliberate
// tilt held for 10 s loses 28% of its push.
//
// Screen to world. Tilt right rolls the ball right on screen; top away rolls
// it toward the back. Both are the camera's right and forward vectors laid
// flat on the ground, read every frame, so the camera's slow drift is
// followed.

import * as THREE from 'three';

// "Clearly engaging": two flicks of the ball, or 4 s of hands-on time.
// Only iOS waits for this, to show the pill. Android does not.
// Hands-on time counts the time the ball is held, the time a finger drags
// sideways to lift the ground, 0.5 s per tap (poke) and 1 s per drawn stroke
// (terrain.drawStrokes, if the drawing feature exists). A flick is a release
// at 12 units/s or more; a ball set down gently is not one.
const ENGAGE = { flicks: 2, seconds: 4, flickSpeed: 12, tapSeconds: 0.5, strokeSeconds: 1 };
const LEVEL_EASE_S = 30;              // time constant of the "level" reference
const STORE_KEY = 'lamulent.tilt';    // 'granted' | 'denied' (iOS answer)
const DEG = 180 / Math.PI;

function store(v) {
  try { if (v === undefined) return localStorage.getItem(STORE_KEY); localStorage.setItem(STORE_KEY, v); }
  catch (_) { /* private mode: no memory, the pill just shows again next visit */ }
  return null;
}

// Wrap an angle difference into [-180, 180).
const wrap = (d) => ((d + 540) % 360) - 180;

export class Tilt {
  // Only phones and tablets with an orientation sensor API.
  static create(widget, cfg) {
    if (!cfg || !cfg.enabled) return null;
    if (typeof window === 'undefined' || !('DeviceOrientationEvent' in window)) return null;
    if (!window.matchMedia || !window.matchMedia('(any-pointer: coarse)').matches) return null;
    return new Tilt(widget, cfg);
  }

  constructor(widget, cfg) {
    this.w = widget;
    this.cfg = {
      strength: 120, maxAngle: 25, deadZone: 3, smoothing: 0.15,
      zeroOnStart: true, pauseOnDrag: true, ...cfg,
    };
    this.needsPermission = typeof DeviceOrientationEvent.requestPermission === 'function';
    // Engagement
    this.engaged = false;
    this.flicks = 0;
    this.seconds = 0;
    this._wasDragging = false;
    this._strokes0 = this._strokes();
    // Sensor
    this.permitted = !this.needsPermission;   // no requestPermission: no prompt
    this.visible = false;      // until the widget's IntersectionObserver says so
    this.listening = false;
    this._rejected = false;    // the probe was refused: iOS, the pill is due
    this._raw = null;          // latest {right, up} in degrees, screen frame
    this._ref = null;          // the "level" reference, same frame
    this._smooth = new THREE.Vector2();   // smoothed screen push, -1..1 per axis
    this._right = new THREE.Vector3();
    this._fwd = new THREE.Vector3();
    this.push = widget.ball.push;         // world (x, z), written each frame

    this._onOrient = (e) => this._orient(e);
    this._onScreenTurn = () => { this._ref = null; };  // axes changed: re-zero

    // Ask once, now. A stored 'denied' means never.
    this._probeDue = this.needsPermission && store() !== 'denied';
    if (this._probeDue) this._probe();
  }

  // --- engagement --------------------------------------------------------

  _strokes() {
    const n = this.w.terrain && this.w.terrain.drawStrokes;
    return typeof n === 'number' ? n : 0;
  }

  noteTap() { if (!this.engaged) { this.seconds += ENGAGE.tapSeconds; this._checkEngaged(); } }

  _trackEngagement(dt) {
    const ball = this.w.ball;
    if (ball.dragging) this.seconds += dt;
    else if (this._wasDragging && ball.vel.length() >= ENGAGE.flickSpeed) this.flicks++;
    this._wasDragging = ball.dragging;
    const m = this.w._touch && this.w._touch.mode;   // a touch shaping the ground
    if (m === 'lift' || m === 'draw' || m === 'dig') this.seconds += dt;
    const s = this._strokes();
    if (s > this._strokes0) { this.seconds += (s - this._strokes0) * ENGAGE.strokeSeconds; this._strokes0 = s; }
    this._checkEngaged();
  }

  _checkEngaged() {
    if (this.engaged || (this.flicks < ENGAGE.flicks && this.seconds < ENGAGE.seconds)) return;
    this.engaged = true;
    this._offerPill();
  }

  // The pill shows once the probe was refused and the user is engaged, in
  // either order.
  _offerPill() {
    if (this._rejected && this.engaged && store() !== 'denied') this._showPill();
  }

  // Ask once, at load, with no user gesture in reach, so it cannot raise the
  // system prompt: Safari rejects with NotAllowedError when it would need to
  // prompt, and resolves at once when the answer is already known. Chrome
  // resolves 'granted' with no prompt, so Android starts here with no UI.
  // Only a rejection, iOS with no answer yet, leads to the pill, after
  // engagement. We never ask again on our own.
  // "No gesture in reach": called from the constructor at page load, when
  // navigator.userActivation.isActive is false. If it is somehow true, the
  // frame loop tries again once it has expired (~5 s after the last touch),
  // so a browser that counted it as a gesture cannot pop the prompt unasked.
  _probe() {
    const ua = navigator.userActivation;
    if (ua && ua.isActive) return;
    this._probeDue = false;
    let asked;
    try { asked = Promise.resolve(DeviceOrientationEvent.requestPermission()); }
    catch (e) { asked = Promise.reject(e); }
    asked.then(
      (r) => this._answer(r, false),
      () => { this._rejected = true; this._offerPill(); },
    );
  }

  // remember: only an answer the user gave (pill tap or x) is stored; a
  // silent grant from the browser is not.
  _answer(result, remember = true) {
    if (this._disposed) return;
    if (remember || result !== 'granted') store(result === 'granted' ? 'granted' : 'denied');
    this._hidePill();
    if (result === 'granted') { this.permitted = true; this._sync(); }
  }

  // --- the iOS pill ------------------------------------------------------

  _showPill() {
    if (this._disposed || this.pill) return;
    const host = this.w.container.parentElement || this.w.container;
    const pill = document.createElement('div');
    pill.className = 'tilt-pill';
    // The whole left part is one button, so a tap on the words works too.
    // It must read as a button: on iPhone, "Tilt your phone to roll" read as
    // an instruction, people tilted, and nothing happened, because the tap
    // is what lets iOS ask for the sensor. So the words say what tilt does
    // and the filled "Turn on" says what to do. The phone icon rocks twice
    // as the pill fades in (CSS), then stays still.
    pill.innerHTML =
      '<button type="button" class="tilt-pill-go" aria-label="Turn on tilt: roll the ball by tilting your phone">' +
        '<svg viewBox="0 0 24 24" aria-hidden="true"><g class="tilt-pill-phone" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">' +
          '<rect x="7.5" y="3" width="9" height="17" rx="2"/>' +
          '<circle cx="12" cy="15.5" r="1.7" fill="currentColor" stroke="none"/></g></svg>' +
        '<span class="tilt-pill-msg">Roll by tilting</span>' +
        '<span class="tilt-pill-cta">Turn on</span>' +
      '</button>' +
      '<button type="button" class="tilt-pill-x" aria-label="No thanks">' +
        '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 7l10 10M17 7L7 17" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>' +
      '</button>';
    pill.querySelector('.tilt-pill-go').addEventListener('click', () => {
      // Inside the tap, as iOS requires.
      DeviceOrientationEvent.requestPermission()
        .then((r) => this._answer(r), () => this._answer('denied'));
    });
    pill.querySelector('.tilt-pill-x').addEventListener('click', () => this._answer('denied'));
    host.appendChild(pill);
    this.pill = pill;
    // Next frame, so the opacity transition runs from 0.
    requestAnimationFrame(() => requestAnimationFrame(() => pill.classList.add('is-on')));
  }

  _hidePill() {
    const pill = this.pill;
    if (!pill) return;
    this.pill = null;
    pill.classList.remove('is-on');
    pill.inert = true;
    setTimeout(() => pill.remove(), 400);
  }

  // --- listening ---------------------------------------------------------

  setVisible(v) { this.visible = v; this._sync(); }

  // Listen only while permitted, in view and alive.
  _sync() {
    const want = !this._disposed && this.permitted && this.visible;
    if (want === this.listening) return;
    this.listening = want;
    const so = window.screen && window.screen.orientation;
    if (want) {
      window.addEventListener('deviceorientation', this._onOrient);
      if (so && so.addEventListener) so.addEventListener('change', this._onScreenTurn);
      else window.addEventListener('orientationchange', this._onScreenTurn);
    } else {
      window.removeEventListener('deviceorientation', this._onOrient);
      if (so && so.removeEventListener) so.removeEventListener('change', this._onScreenTurn);
      else window.removeEventListener('orientationchange', this._onScreenTurn);
      // Each start counts as a new start: zeroOnStart takes the angle the
      // phone is held at when the hero comes back into view.
      this._raw = null;
      this._ref = null;
      this._smooth.set(0, 0);
      this.push.set(0, 0);
    }
  }

  _orient(e) {
    if (e.beta == null || e.gamma == null) return;  // no sensor behind the API
    const b = e.beta / DEG, g = e.gamma / DEG;
    // Up (away from gravity) in device coordinates: x right, y top, z out of
    // the screen. Rotation order Z-X'-Y'' per the spec; alpha drops out.
    const ux = -Math.sin(g) * Math.cos(b), uy = Math.sin(b), uz = Math.cos(b) * Math.cos(g);
    // Into screen coordinates. angle 90: device turned a quarter
    // counter-clockwise, its right edge is the screen's top.
    const so = window.screen && window.screen.orientation;
    const a = ((so && typeof so.angle === 'number') ? so.angle : (window.orientation || 0)) / DEG;
    const sx = ux * Math.cos(a) - uy * Math.sin(a);   // up · screen right
    const sy = ux * Math.sin(a) + uy * Math.cos(a);   // up · screen top
    const raw = {
      right: -Math.asin(Math.max(-1, Math.min(1, sx))) * DEG, // right edge below level
      up: Math.atan2(sy, uz) * DEG,                            // top edge tipped up
    };
    this._raw = raw;
    if (!this._ref) this._ref = this.cfg.zeroOnStart ? { ...raw } : { right: 0, up: 0 };
  }

  // --- per frame ---------------------------------------------------------

  update(dt) {
    if (this._probeDue) this._probe();
    // Engagement only matters while the iOS pill may still be due.
    if (!this.engaged && !this.permitted) this._trackEngagement(dt);
    const c = this.cfg, ball = this.w.ball;
    let tx = 0, ty = 0;
    if (this.listening && this._raw && this._ref) {
      // Ease "level" toward how the phone is held now (a slow high-pass).
      const k = 1 - Math.exp(-dt / LEVEL_EASE_S);
      this._ref.right += (this._raw.right - this._ref.right) * k;
      this._ref.up += wrap(this._raw.up - this._ref.up) * k;
      const dRight = this._raw.right - this._ref.right;     // + rolls right
      const dAway = -wrap(this._raw.up - this._ref.up);     // + rolls to the back
      const m = Math.hypot(dRight, dAway);
      if (m > c.deadZone) {
        const f = Math.min(1, (m - c.deadZone) / Math.max(1e-6, c.maxAngle - c.deadZone));
        tx = (dRight / m) * f;
        ty = (dAway / m) * f;
      }
    }
    if (c.pauseOnDrag && ball.dragging) { this._smooth.set(0, 0); tx = ty = 0; }
    const s = c.smoothing > 0 ? 1 - Math.exp(-dt / c.smoothing) : 1;
    this._smooth.x += (tx - this._smooth.x) * s;
    this._smooth.y += (ty - this._smooth.y) * s;

    // Screen axes laid flat on the ground, from the camera as it is now.
    const q = this.w.camera.quaternion;
    const r = this._right.set(1, 0, 0).applyQuaternion(q).setY(0).normalize();
    const fw = this._fwd.set(0, 0, -1).applyQuaternion(q).setY(0).normalize();
    const px = this._smooth.x * c.strength, py = this._smooth.y * c.strength;
    this.push.set(r.x * px + fw.x * py, r.z * px + fw.z * py);
  }

  dispose() {
    this._disposed = true;
    this._sync();
    if (this.pill) { this.pill.remove(); this.pill = null; }
  }
}
