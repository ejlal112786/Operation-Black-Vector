/**
 * touch.js — unified mobile control layer.
 *
 * Writes into the SAME `game.input` command object the keyboard/mouse use, so
 * gameplay code is identical on every device (one command path, no duplicated
 * logic).
 *
 * Design rules:
 *  - TWO analog joysticks: left = movement, right = camera/look.
 *  - Ownership is tracked by POINTER ID and enforced with setPointerCapture, so
 *    a second finger can never steal a joystick that another finger owns, and
 *    `lostpointercapture` guarantees cleanup if the OS takes the pointer away.
 *  - Buttons track their owning pointerId too: a held button cannot be
 *    double-triggered, and releasing outside still fires exactly one release.
 *  - Everything is multi-touch by construction: move + look + fire + ADS can all
 *    be active simultaneously because each control owns a distinct pointer.
 *  - `touch-action: none` + preventDefault stops scroll/zoom/pinch during play.
 *  - Haptics always fail safe (feature-detected and wrapped).
 */
import * as THREE from 'three';
import { WEAPON_DEFS } from './weapons.js';

const VIBE = {
  shot: 10, hit: 22, damage: 45, objective: 30, collision: 26,
  pickup: 20, complete: [55, 70, 55], ui: 8,
};

// Look stick: peak turn rate in "mouse-pixel equivalents" per second at full
// deflection. ~850 * 0.0022 rad/unit ≈ 107°/s — controllable, not twitchy.
const LOOK_RATE = 850;
const DEAD_ZONE = 0.14;
const RESPONSE_CURVE = 1.35;   // >1 = finer control near the centre

export class TouchControls {
  constructor(game) {
    this.game = game;
    this.enabled = false;
    this.layer = document.getElementById('touch-controls');

    // joystick pointer ownership
    this.moveId = null;
    this.lookId = null;
    this.moveOrigin = { x: 0, y: 0 };
    this.lookOrigin = { x: 0, y: 0 };
    this.moveVec = { x: 0, y: 0 };       // normalised analog, -1..1
    this.lookVec = { x: 0, y: 0 };

    // button/action state owned by touch
    this._fireTouch = false;
    this._aimTouch = false;
    this._sprintBtn = false;
    this._sprintWrote = false;
    this._wheelTouch = false;
    this._interactTouch = false;
    this._brakeTouch = false;
    this._liftTouch = false;
    this._lowerTouch = false;
    this._touchHover = false;
    this._jumpHoldT = 0;
    this._autoFire = false;

    // haptics + deltas
    this._vibeCd = 0;
    this._lastShots = 0;
    this._lastHealth = 100;
    this._lastHpVeh = 0;
    this._lastStage = '';
    this._lastSpeed = 0;
    this._lastState = '';
    this._assistTarget = null;
    this._assistEye = new THREE.Vector3();
    this._assistTargetPoint = new THREE.Vector3();
    this._assistForward = new THREE.Vector3();
    this._layerShown = null;
    this._orientation = null;
    this.customizing = false;
    this._customDraft = null;
    this._customDrag = null;
    this._leftHanded = null;
    this._lastVehicleMode = null;
    this._lastHeliMode = null;
    this._lastDriveMode = null;
    this._lastHandsMode = null;
    this._lastFireMode = null;
    this._lastSprintVisual = null;
    this._lastInteractVisible = null;
    this.interactPrompt = document.getElementById('interact-prompt');

    this._buildDom();
    this._bindLayer();
    this._bindButtons();
  }

  // =========================================================================
  // DOM
  // =========================================================================
  _el(cls, text, parent) {
    const d = document.createElement('div');
    if (cls) d.className = cls;
    if (text != null) d.textContent = text;
    (parent || this.layer).appendChild(d);
    return d;
  }

  _buildDom() {
    this.layer.innerHTML = '';

    // Two owned pointer regions: move and look never steal one another.
    this.moveZone = this._el('tstick-zone left');
    this.lookZone = this._el('tstick-zone right');
    this.moveBase = this._el('tstick-base left');
    this.moveKnob = this._el('tstick-knob left');
    this.lookBase = this._el('tstick-base right');
    this.lookKnob = this._el('tstick-knob right');

    // Large, semantic buttons remain independently owned for multitouch.
    const mk = (cls, label, aria = label) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'tbtn ' + cls;
      const controlKey = cls.split(/\s+/).find((name) => name.startsWith('tbtn-')).slice(5);
      b.dataset.key = controlKey;
      b.dataset.control = controlKey;
      b.textContent = label;
      b.setAttribute('aria-label', aria);
      this.layer.appendChild(b);
      return b;
    };
    this.btnFire     = mk('tbtn-fire', 'FIRE', 'Fire weapon');
    this.btnAds      = mk('tbtn-ads', 'ADS', 'Aim down sights');
    this.btnReload   = mk('tbtn-reload', 'RELOAD', 'Reload weapon');
    this.btnMode     = mk('tbtn-mode', 'SEMI', 'Change fire mode');
    this.btnJump     = mk('tbtn-jump', 'JUMP', 'Jump');
    this.btnCrouch   = mk('tbtn-crouch', 'CROUCH', 'Toggle crouch');
    this.btnSwitch   = mk('tbtn-switch', 'SWAP', 'Switch weapon');
    this.btnSprint   = mk('tbtn-sprint', 'SPRINT', 'Hold to sprint');
    this.btnGear     = mk('tbtn-gear', 'EQP', 'Hold for equipment wheel');
    this.btnThrow    = mk('tbtn-throw', 'ITEM', 'Cycle weapon, throwable and utility');
    this.btnMap      = mk('tbtn-map', 'MAP', 'Open tactical map');
    this.btnCam      = mk('tbtn-cam hidden', 'CAM', 'Change vehicle camera');
    this.btnInteract = mk('tbtn-interact hidden', 'USE', 'Interact');
    this.btnPause    = mk('tbtn-pause', 'Ⅱ', 'Pause');

    // Movement/look zone handles appear only in the dedicated customization mode.
    this.moveHandle = this._el('tstick-handle move', 'MOVE ZONE');
    this.moveHandle.dataset.control = 'move-zone';
    this.lookHandle = this._el('tstick-handle look', 'LOOK ZONE');
    this.lookHandle.dataset.control = 'look-zone';

    // Customization toolbar is inert during play and explicit about save/reset/cancel.
    this.customBar = document.createElement('div');
    this.customBar.className = 'hud-customize-toolbar';
    this.customBar.innerHTML =
      '<div class="hud-customize-copy"><strong>CUSTOMIZE HUD</strong><span>DRAG CONTROLS · SAFE-AREA GUIDES</span></div>' +
      '<div class="hud-customize-actions">' +
      '<button type="button" class="custom-action" data-action="save">SAVE</button>' +
      '<button type="button" class="custom-action" data-action="reset">RESET</button>' +
      '<button type="button" class="custom-action" data-action="cancel">CANCEL</button>' +
      '</div>';
    this.layer.appendChild(this.customBar);

    // Weapon pickup card (existing action, kept in the same input path).
    this.pickCard = document.createElement('div');
    this.pickCard.id = 'tpick-card';
    this.pickCard.classList.add('hidden');
    this.pickCard.innerHTML =
      '<div class="tpick-head">WEAPON FOUND</div>' +
      '<div class="tpick-name" id="tpick-name">—</div>' +
      '<div class="tpick-meta" id="tpick-meta"></div>' +
      '<button class="menu-btn tpick-btn" id="tpick-take" type="button">PICK UP</button>';
    this.layer.appendChild(this.pickCard);
    this._stop(this.pickCard);
    this.pickBtn = this.pickCard.querySelector('#tpick-take');

    this._customNodes = new Map([
      ['fire', this.btnFire], ['ads', this.btnAds], ['reload', this.btnReload],
      ['mode', this.btnMode], ['jump', this.btnJump], ['crouch', this.btnCrouch], ['switch', this.btnSwitch],
      ['sprint', this.btnSprint], ['gear', this.btnGear], ['throw', this.btnThrow],
      ['map', this.btnMap], ['cam', this.btnCam], ['interact', this.btnInteract],
      ['pause', this.btnPause], ['move-zone', this.moveZone], ['look-zone', this.lookZone],
    ]);
  }

  /** Swallow pointer traffic so a control never starts a background drag. */
  _stop(el) {
    for (const t of ['pointerdown', 'pointermove', 'pointerup', 'pointercancel']) {
      el.addEventListener(t, (e) => e.stopPropagation(), { passive: false });
    }
  }

  // =========================================================================
  // Joysticks — pointer-id ownership + capture
  // =========================================================================
  _bindLayer() {
    this._bindStick(this.moveZone, 'moveId', this.moveOrigin, this.moveVec,
                    this.moveBase, this.moveKnob, false);
    this._bindStick(this.lookZone, 'lookId', this.lookOrigin, this.lookVec,
                    this.lookBase, this.lookKnob, true);
    this._bindCustomizeHandles();
    this._bindCustomizeToolbar();
  }

  _bindStick(zone, idKey, origin, vecOut, baseEl, knobEl, isLook) {
    const g = () => this.game;

    zone.addEventListener('pointerdown', (e) => {
      if (this.customizing || !this.enabled || g().state !== 'playing') return;
      if (this[idKey] !== null) return;              // another finger already owns it
      if (e.button != null && e.button !== 0 && e.pointerType === 'mouse') return;
      this[idKey] = e.pointerId;
      try { zone.setPointerCapture(e.pointerId); } catch (_) { /* not fatal */ }
      origin.x = e.clientX; origin.y = e.clientY;
      vecOut.x = 0; vecOut.y = 0;
      baseEl.style.left = e.clientX + 'px';
      baseEl.style.top = e.clientY + 'px';
      knobEl.style.left = e.clientX + 'px';
      knobEl.style.top = e.clientY + 'px';
      baseEl.classList.add('show');
      knobEl.classList.add('show');
      if (e.cancelable) e.preventDefault();
      e.stopPropagation();
    }, { passive: false });

    zone.addEventListener('pointermove', (e) => {
      if (this[idKey] !== e.pointerId) return;       // not ours — ignore
      const R = this._radius(isLook);
      let dx = e.clientX - origin.x;
      let dy = e.clientY - origin.y;
      const d = Math.hypot(dx, dy);
      if (d > R) { dx *= R / d; dy *= R / d; }
      knobEl.style.left = (origin.x + dx) + 'px';
      knobEl.style.top = (origin.y + dy) + 'px';
      vecOut.x = dx / R;
      vecOut.y = dy / R;
      if (e.cancelable) e.preventDefault();
    }, { passive: false });

    const release = (e) => {
      if (this[idKey] !== e.pointerId) return;
      this[idKey] = null;
      try { zone.releasePointerCapture(e.pointerId); } catch (_) { /* already gone */ }
      vecOut.x = 0; vecOut.y = 0;
      baseEl.classList.remove('show');
      knobEl.classList.remove('show');
      if (!isLook) { g().input._touchF = 0; g().input._touchR = 0; }
    };
    zone.addEventListener('pointerup', release, { passive: false });
    zone.addEventListener('pointercancel', release, { passive: false });
    // Safety net: if the OS/browser steals the pointer, we still let go cleanly.
    zone.addEventListener('lostpointercapture', release, { passive: false });
  }

  _fitScale() {
    return Math.max(0.72, Math.min(1.02, (window.innerWidth + window.innerHeight) * 0.0008));
  }

  _syncResponsiveScale() {
    const fit = this._fitScale();
    const size = Math.max(0.7, Math.min(1.5, Number(this.game.settings.btnSize) || 1));
    const root = document.documentElement.style;
    root.setProperty('--tc-fit-global', fit.toFixed(4));
    root.setProperty('--tc-u-global', (fit * size).toFixed(4));
  }

  _radius(isLook) {
    const s = this.game.settings;
    return 56 * (isLook ? (s.lookStickSize || 1) : (s.joySize || 1)) * this._fitScale();
  }

  /** Dead zone + gentle exponential response for fine aim control. */
  static _shape(mag) {
    if (mag < DEAD_ZONE) return 0;
    const t = (mag - DEAD_ZONE) / (1 - DEAD_ZONE);
    return Math.pow(Math.min(1, t), RESPONSE_CURVE);
  }

  // =========================================================================
  // Buttons — one owning pointer each, no duplicate presses/releases
  // =========================================================================
  _btn(el, onPress, onRelease) {
    let owner = null;
    const press = (e) => {
      if (owner !== null) return;                    // one pointer owns this action
      if (this.customizing) {
        owner = e.pointerId;
        try { el.setPointerCapture(e.pointerId); } catch (_) { /* not fatal */ }
        this._startCustomDrag(el, e);
        if (e.cancelable) e.preventDefault();
        e.stopPropagation();
        return;
      }
      if (!this.enabled || this.game.state !== 'playing') return;
      owner = e.pointerId;
      try { el.setPointerCapture(e.pointerId); } catch (_) { /* not fatal */ }
      el.classList.add('press');
      this._lastTouchT = performance.now();
      if (onPress) onPress(e);
      if (e.cancelable) e.preventDefault();
      e.stopPropagation();
    };
    const move = (e) => {
      if (this.customizing && this._customDrag && this._customDrag.pointerId === e.pointerId) {
        this._moveCustomDrag(e);
        if (e.cancelable) e.preventDefault();
        e.stopPropagation();
      }
    };
    const release = (e) => {
      if (owner === null || e.pointerId !== owner) return;
      owner = null;
      if (this.customizing && this._customDrag && this._customDrag.pointerId === e.pointerId) {
        this._finishCustomDrag();
        return;
      }
      el.classList.remove('press');
      if (onRelease) onRelease(e);
    };
    el.addEventListener('pointerdown', press, { passive: false });
    el.addEventListener('pointermove', move, { passive: false });
    el.addEventListener('pointerup', release, { passive: false });
    el.addEventListener('pointercancel', release, { passive: false });
    el.addEventListener('lostpointercapture', release, { passive: false });
    // Keyboard/assistive activation for the semantic buttons; pointer clicks
    // are already handled by the owned pointer sequence above.
    el.addEventListener('click', (e) => {
      if (e.detail !== 0 || this.customizing || !this.enabled || this.game.state !== 'playing') return;
      if (onPress) onPress(e);
      if (onRelease) onRelease(e);
    });
  }

  _bindButtons() {
    const g = () => this.game;
    const inp = () => this.game.input;

    this._btn(this.btnFire,
      () => {
        if (g().state !== 'playing') return;
        this._fireTouch = true; inp().mouse0 = true; this.vibrate(VIBE.shot);
      },
      () => { this._fireTouch = false; inp().mouse0 = false; });

    this._btn(this.btnAds,
      () => {
        if (g().state !== 'playing') return;
        const s = g().settings;
        if (s.aimMode === 'toggle' && g().handsMode === 'gun') {
          this._aimTouch = !this._aimTouch;
          inp().mouse2 = this._aimTouch;
          this.btnAds.classList.toggle('on', this._aimTouch);
        } else {
          this._aimTouch = true; inp().mouse2 = true;
          this.btnAds.classList.add('on');
        }
      },
      () => {
        const s = g().settings;
        if (s.aimMode === 'toggle' && g().handsMode === 'gun') return;   // stays toggled
        this._aimTouch = false; inp().mouse2 = false;
        this.btnAds.classList.remove('on');
      });

    this._btn(this.btnReload,
      () => { if (g().state === 'playing') inp().reloadPressed = true; }, null);

    this._btn(this.btnMode,
      () => { if (g().state === 'playing' && g().handsMode === 'gun') inp().fireModePressed = true; }, null);

    this._btn(this.btnJump,
      () => {
        if (g().state !== 'playing') return;
        if (g().vehicleMode) {
          if (g().vehicleMode.isHelicopter) this._liftTouch = true;
          else this._brakeTouch = true;
          inp().spaceHeld = true;
        } else { inp().jumpPressed = true; inp().spaceHeld = true; this._jumpHoldT = 0.18; }
      },
      () => {
        this._brakeTouch = false; this._liftTouch = false;
        if (!this._jumpHoldT) inp().spaceHeld = !!inp()._spaceKeyHeld;
      });

    this._btn(this.btnCrouch,
      () => {
        if (g().state !== 'playing') return;
        if (g().vehicleMode && g().vehicleMode.isHelicopter) this._lowerTouch = true;
        else if (g().vehicleMode) g().vehicleMode.toggleHorn();
        else inp().crouch = !inp().crouch;
      },
      () => { this._lowerTouch = false; });

    // Weapon switch: swap slots through the SAME selectWeapon command the
    // keyboard uses, so no weapon state machine is duplicated.
    this._btn(this.btnSwitch,
      () => {
        if (g().state !== 'playing') return;
        const game = g();
        if (game.handsMode !== 'gun') { inp().selectWeapon = 'primary'; this.vibrate(VIBE.ui); return; }
        inp().selectWeapon = (game.weapons.currentId === game.loadout.primary) ? 'secondary' : 'primary';
        this.vibrate(VIBE.ui);
      }, null);

    this._btn(this.btnSprint,
      () => {
        if (g().vehicleMode && g().vehicleMode.isHelicopter) {
          this._touchHover = !this._touchHover;
          inp()._touchVehicleHover = this._touchHover;
          this.btnSprint.classList.toggle('on', this._touchHover);
        } else this._sprintBtn = true;
      },
      () => { this._sprintBtn = false; });

    this._btn(this.btnGear,
      () => {
        if (g().state !== 'playing') return;
        this._wheelTouch = true; inp().wheelHeld = true;
        g().wheelX = 0; g().wheelY = 0;
        if (g().ui && g().ui.moveWheelCursor) g().ui.moveWheelCursor(0, 0);
      },
      () => { this._wheelTouch = false; inp().wheelHeld = false; });

    this._btn(this.btnThrow,
      () => { if (g().state === 'playing') { inp().grenadePressed = true; this.vibrate(VIBE.ui); } }, null);

    this._btn(this.btnMap,
      () => { if (g().state === 'playing' && g().tacmap) g().tacmap.toggle(); }, null);

    this._btn(this.btnCam,
      () => { if (g().state === 'playing') inp().camPressed = true; }, null);

    this._btn(this.btnPause,
      () => {
        const st = g().state;
        if (st === 'playing') g().pause();
        else if (st === 'paused') g().resume();
      }, null);

    const pressInteract = () => {
      if (g().state !== 'playing') return;
      this._interactTouch = true;
      inp().interactPressed = true;
      inp().interactHeld = true;
    };
    const releaseInteract = () => { this._interactTouch = false; inp().interactHeld = false; };
    this._btn(this.btnInteract, pressInteract, releaseInteract);
    this._btn(this.pickBtn, pressInteract, releaseInteract);
  }

  // =========================================================================
  // Runtime
  // =========================================================================
  setEnabled(on) {
    this.enabled = !!on;
    this.layer.classList.toggle('hidden', !this.enabled && !this.customizing);
    if (!this.enabled) this._resetInputs();
  }

  _resetInputs() {
    const inp = this.game.input;
    inp._touchF = 0; inp._touchR = 0;
    inp.mouse0 = false; inp.mouse2 = false;
    inp.sprint = inp.sprint && !this._sprintBtn && !this._sprintWrote;
    inp.interactHeld = false; inp.wheelHeld = false; inp.spaceHeld = false;
    inp.vehicleCollective = 0; inp.vehicleHover = false;
    inp._touchVehicleCollective = 0; inp._touchVehicleHover = false;
    this.moveId = null; this.lookId = null;
    this.moveVec.x = 0; this.moveVec.y = 0;
    this.lookVec.x = 0; this.lookVec.y = 0;
    for (const el of [this.moveBase, this.moveKnob, this.lookBase, this.lookKnob]) {
      if (el) el.classList.remove('show');
    }
    if (this.btnAds) this.btnAds.classList.remove('on');
    this._sprintBtn = false; this._fireTouch = false; this._aimTouch = false;
    this._sprintWrote = false; this._autoFire = false;
    this._interactTouch = false; this._brakeTouch = false;
    this._liftTouch = false; this._lowerTouch = false; this._touchHover = false;
    this._wheelTouch = false; this._jumpHoldT = 0;
    for (const el of [this.btnFire, this.btnAds, this.btnReload, this.btnMode, this.btnSwitch,
      this.btnGear, this.btnThrow, this.btnMap, this.btnPause, this.btnInteract, this.pickBtn,
      this.btnJump, this.btnCrouch, this.btnSprint, this.btnCam]) {
      if (el && el.classList) { el.classList.remove('press'); el.classList.remove('on'); }
    }
    for (const el of [this.btnAds, this.btnGear, this.btnSprint, this.btnCrouch]) {
      if (el && el.setAttribute) el.setAttribute('aria-pressed', 'false');
    }
    this._lastSprintVisual = null;
  }

  resetForVehicleTransition() {
    this._resetInputs();
    const inp = this.game.input;
    if (!inp) return;
    // Drop touch-generated edges too, so a simultaneous tap cannot leak into
    // the newly selected driving/infantry context on the next frame.
    inp.jumpPressed = false; inp.reloadPressed = false; inp.fireModePressed = false;
    inp.selectWeapon = null; inp.grenadePressed = false; inp.interactPressed = false;
    inp.interactHeld = false; inp.camPressed = false; inp.vehicleHorn = false;
  }

  applySettings() {
    const s = this.game.settings;
    const leftHanded = !!s.leftHanded;
    if (this._leftHanded !== null && this._leftHanded !== leftHanded && s.mobilePositions) {
      // Keep saved controls in the same relative thumb position when mirroring.
      for (const layout of Object.values(s.mobilePositions)) {
        if (!layout) continue;
        for (const pos of Object.values(layout)) if (pos && Number.isFinite(pos.x)) pos.x = 100 - pos.x;
      }
      this.game.saveSettings();
    }
    this._leftHanded = leftHanded;
    this.layer.classList.toggle('left-handed', leftHanded);
    if (s.aimMode === 'hold') {
      this._aimTouch = false;
      if (this.btnAds) this.btnAds.classList.remove('on');
    }
    this._applyOrientation();
  }

  onResize() {
    // Browser cancels owned pointers on orientation changes; clear axes explicitly.
    this.moveId = null; this.lookId = null;
    this.moveVec.x = 0; this.moveVec.y = 0;
    this.lookVec.x = 0; this.lookVec.y = 0;
    const inp = this.game.input;
    if (inp) { inp._touchF = 0; inp._touchR = 0; }
    for (const el of [this.moveBase, this.moveKnob, this.lookBase, this.lookKnob]) {
      if (el) el.classList.remove('show');
    }
    this._finishCustomDrag();
    this._applyOrientation();
    if (this.customizing) this._renderCustomPositions();
  }

  _layoutKey() { return window.innerHeight > window.innerWidth ? 'portrait' : 'landscape'; }

  _orientationDefaults(name) {
    const leftHanded = !!this.game.settings.leftHanded;
    const mobile = this._layoutKey() === 'portrait';
    const moveX = leftHanded ? 78 : 22;
    const lookX = leftHanded ? 22 : 78;
    if (name === 'move-zone') return { x: moveX, y: mobile ? 67 : 66 };
    if (name === 'look-zone') return { x: lookX, y: mobile ? 66 : 58 };
    return null;
  }

  _positionStore(source = this.game.settings.mobilePositions) {
    if (!source || typeof source !== 'object') return {};
    return source[this._layoutKey()] || {};
  }

  _applyControlPositions(source = this.game.settings.mobilePositions) {
    const saved = this._positionStore(source);
    for (const [name, el] of this._customNodes) {
      const pos = saved[name];
      if (pos && Number.isFinite(pos.x) && Number.isFinite(pos.y)) {
        el.classList.add('positioned');
        el.style.left = pos.x + '%';
        el.style.top = pos.y + '%';
        el.style.right = 'auto';
        el.style.bottom = 'auto';
        el.style.transform = 'translate(-50%, -50%)';
      } else {
        el.classList.remove('positioned');
        el.style.removeProperty('left');
        el.style.removeProperty('top');
        el.style.removeProperty('right');
        el.style.removeProperty('bottom');
        el.style.removeProperty('transform');
      }
    }
    if (this.customizing) this._renderCustomPositions();
  }

  _applyOrientation() {
    this._syncResponsiveScale();
    const portrait = window.innerHeight > window.innerWidth;
    const cls = portrait ? 'portrait' : 'landscape';
    if (this._orientation !== cls) {
      this._orientation = cls;
      this.layer.classList.remove('portrait', 'landscape');
      this.layer.classList.add(cls);
    }
    this.layer.classList.toggle('left-handed', !!this.game.settings.leftHanded);
    this._applyControlPositions(this.customizing ? this._customDraft : this.game.settings.mobilePositions);
  }

  _bindCustomizeToolbar() {
    this.customBar.addEventListener('pointerdown', (e) => e.stopPropagation(), { passive: true });
    this.customBar.addEventListener('click', (e) => {
      const action = e.target.closest('[data-action]');
      if (!action) return;
      if (action.dataset.action === 'save') this.saveCustomization();
      else if (action.dataset.action === 'reset') this.resetCustomizationDraft();
      else if (action.dataset.action === 'cancel') this.cancelCustomization();
    });
  }

  _bindCustomizeHandles() {
    const bind = (handle, zone) => {
      handle.addEventListener('pointerdown', (e) => {
        if (!this.customizing) return;
        if (e.button != null && e.button !== 0 && e.pointerType === 'mouse') return;
        try { handle.setPointerCapture(e.pointerId); } catch (_) { /* not fatal */ }
        this._startCustomDrag(zone, e);
        if (e.cancelable) e.preventDefault();
        e.stopPropagation();
      }, { passive: false });
      handle.addEventListener('pointermove', (e) => {
        if (!this.customizing || !this._customDrag || this._customDrag.pointerId !== e.pointerId) return;
        this._moveCustomDrag(e);
        if (e.cancelable) e.preventDefault();
        e.stopPropagation();
      }, { passive: false });
      const release = (e) => {
        if (this._customDrag && this._customDrag.pointerId === e.pointerId) this._finishCustomDrag();
      };
      handle.addEventListener('pointerup', release, { passive: false });
      handle.addEventListener('pointercancel', release, { passive: false });
      handle.addEventListener('lostpointercapture', release, { passive: false });
    };
    bind(this.moveHandle, this.moveZone);
    bind(this.lookHandle, this.lookZone);
  }

  _clonePositions(positions) {
    try { return JSON.parse(JSON.stringify(positions || {})); } catch (_) { return {}; }
  }

  beginCustomization() {
    if (this.customizing) return;
    this._resetInputs();
    this.customizing = true;
    this._customDraft = this._clonePositions(this.game.settings.mobilePositions);
    const key = this._layoutKey();
    if (!this._customDraft[key]) this._customDraft[key] = {};
    this.layer.classList.remove('hidden');
    this.layer.classList.add('customizing');
    this.layer.style.visibility = 'visible';
    document.body.classList.add('hud-customizing');
    this._applyOrientation();
    this._renderCustomPositions();
  }

  _renderCustomPositions() {
    if (!this.customizing) return;
    const positions = this._positionStore(this._customDraft);
    const handDefaults = {
      'move-zone': this._orientationDefaults('move-zone'),
      'look-zone': this._orientationDefaults('look-zone'),
    };
    for (const [name, handle] of [['move-zone', this.moveHandle], ['look-zone', this.lookHandle]]) {
      const p = positions[name] || handDefaults[name];
      handle.style.left = p.x + '%';
      handle.style.top = p.y + '%';
    }
  }

  _startCustomDrag(el, e) {
    if (!this.customizing || !el || !el.dataset.control) return;
    const name = el.dataset.control;
    const rect = el.getBoundingClientRect();
    const positions = this._positionStore(this._customDraft);
    if (!positions[name]) {
      positions[name] = {
        x: ((rect.left + rect.width / 2) / Math.max(1, window.innerWidth)) * 100,
        y: ((rect.top + rect.height / 2) / Math.max(1, window.innerHeight)) * 100,
      };
    }
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;
    this._customDrag = { el, pointerId: e.pointerId, name, offsetX: e.clientX - cx, offsetY: e.clientY - cy };
    el.classList.add('dragging');
    this._moveCustomDrag(e);
  }

  _moveCustomDrag(e) {
    const drag = this._customDrag;
    if (!drag || e.pointerId !== drag.pointerId) return;
    const { el, name } = drag;
    const w = Math.max(1, window.innerWidth), h = Math.max(1, window.innerHeight);
    let x = (e.clientX - drag.offsetX) / w * 100;
    let y = (e.clientY - drag.offsetY) / h * 100;
    if (name === 'move-zone' || name === 'look-zone') {
      const leftHanded = !!this.game.settings.leftHanded;
      const moveOnRight = leftHanded;
      const isMove = name === 'move-zone';
      const center = (isMove === moveOnRight) ? 78 : 22;
      x = Math.max(center - 4, Math.min(center + 4, x));
      y = Math.max(36, Math.min(64, y));
    } else {
      const rect = el.getBoundingClientRect();
      const safe = getComputedStyle(document.documentElement);
      const sl = parseFloat(safe.getPropertyValue('--sal')) || 0;
      const sr = parseFloat(safe.getPropertyValue('--sar')) || 0;
      const st = parseFloat(safe.getPropertyValue('--sat')) || 0;
      const sb = parseFloat(safe.getPropertyValue('--sab')) || 0;
      const minX = (sl + rect.width / 2 + 4) / w * 100;
      const maxX = 100 - (sr + rect.width / 2 + 4) / w * 100;
      const minY = (st + rect.height / 2 + 4) / h * 100;
      const maxY = 100 - (sb + rect.height / 2 + 4) / h * 100;
      x = Math.max(minX, Math.min(maxX, x));
      y = Math.max(minY, Math.min(maxY, y));
    }
    const positions = this._positionStore(this._customDraft);
    positions[name] = { x: Math.round(x * 10) / 10, y: Math.round(y * 10) / 10 };
    this._applyControlPositions(this._customDraft);
  }

  _finishCustomDrag() {
    if (!this._customDrag) return;
    this._customDrag.el.classList.remove('dragging');
    this._customDrag = null;
  }

  resetCustomizationDraft() {
    if (!this.customizing) return;
    const key = this._layoutKey();
    if (this._customDraft && this._customDraft[key]) delete this._customDraft[key];
    this._customDraft[key] = {};
    this._applyControlPositions(this._customDraft);
  }

  saveCustomization() {
    if (!this.customizing) return;
    this.game.settings.mobilePositions = this._clonePositions(this._customDraft);
    this.game.saveSettings();
    this._exitCustomization();
  }

  cancelCustomization() { if (this.customizing) this._exitCustomization(); }

  _exitCustomization() {
    this._finishCustomDrag();
    this.customizing = false;
    this._customDraft = null;
    this.layer.classList.remove('customizing');
    document.body.classList.remove('hud-customizing');
    this._applyControlPositions(this.game.settings.mobilePositions);
    this.layer.classList.toggle('hidden', !this.enabled);
    this.layer.style.visibility = this.game.state === 'playing' ? 'visible' : 'hidden';
    if (this.game.ui) this.game.ui.showScreen('settings');
  }

  vibrate(pattern) {
    try {
      if (!this.enabled || !this.game.settings.vibration) return;
      if (typeof navigator === 'undefined' || !navigator.vibrate) return;  // fail safe
      const now = performance.now();
      if (now - this._vibeCd < 70) return;
      this._vibeCd = now;
      navigator.vibrate(pattern);
    } catch (_) { /* unsupported — never throw */ }
  }

  update(dt) {
    const g = this.game;
    if (this.customizing) {
      if (this.layer.style.visibility !== 'visible') this.layer.style.visibility = 'visible';
      return;
    }
    if (!this.enabled) return;
    const playing = g.state === 'playing';
    const mapOpen = g.tacmap && g.tacmap.open;

    // While the tactical map is up, only MAP and PAUSE stay reachable (the
    // `map-open` class filters the rest in CSS), so the same button that
    // opened the map can close it again.
    if (this._mapShown !== mapOpen) {
      this._mapShown = mapOpen;
      this.layer.classList.toggle('map-open', !!mapOpen);
      // the stick zones vanish with the class, so drop any held stick now —
      // otherwise a finger released over hidden DOM would leave it stuck on
      if (mapOpen) this._resetInputs();
    }
    if (this._layerShown !== playing) {
      this._layerShown = playing;
      this.layer.style.visibility = playing ? 'visible' : 'hidden';
      if (!playing) this._resetInputs();
    }
    if (!playing) return;
    if (mapOpen) return;              // no stick driving while the map is up

    const s = g.settings;

    // ---- movement stick -> analog move axes ------------------------------
    if (this.moveId !== null) {
      const mag = Math.min(1, Math.hypot(this.moveVec.x, this.moveVec.y));
      const shaped = TouchControls._shape(mag);
      const k = mag > 0.0001 ? shaped / mag : 0;
      g.input._touchF = -(this.moveVec.y * k);      // up on screen = forward
      g.input._touchR = this.moveVec.x * k;
    }

    // ---- look stick -> analog look rate ----------------------------------
    if (this.lookId !== null) {
      const mag = Math.min(1, Math.hypot(this.lookVec.x, this.lookVec.y));
      const shaped = TouchControls._shape(mag);
      const k = mag > 0.0001 ? shaped / mag : 0;
      const ads = g.input.mouse2 && g.handsMode === 'gun';
      const sens = (s.lookSens != null ? s.lookSens : 1) * (ads ? (s.aimSens != null ? s.aimSens : 0.8) : 1);
      const sticky = (ads && this._assistTarget) ? 0.68 : 1;
      g.input.lookX += this.lookVec.x * k * LOOK_RATE * sens * sticky * dt;
      g.input.lookY += (s.invertY ? -this.lookVec.y : this.lookVec.y) * k * LOOK_RATE * sens * sticky * dt;
    }

    // ---- vehicle context -------------------------------------------------
    const vehicle = g.vehicleMode;
    const inVeh = !!vehicle;
    const inHeli = !!(vehicle && vehicle.isHelicopter);
    const driveMode = !inVeh ? 'foot' : inHeli ? 'heli' : vehicle.lowRangeCapable ? '4wd' : 'road';
    this.layer.classList.toggle('vehicle-mode', inVeh);
    this.layer.classList.toggle('vehicle-ground', inVeh && !inHeli);
    this.layer.classList.toggle('vehicle-heli', inHeli);
    const vehicleContextChanged = this._lastVehicleMode !== inVeh || this._lastHeliMode !== inHeli || this._lastDriveMode !== driveMode;
    const wasInVehicle = this._lastVehicleMode;
    if (vehicleContextChanged) {
      this._lastVehicleMode = inVeh;
      this._lastHeliMode = inHeli;
      this._lastDriveMode = driveMode;
      if (wasInVehicle !== inVeh) {
        this._fireTouch = false; this._aimTouch = false; this._sprintBtn = false;
        this._wheelTouch = false; g.input.wheelHeld = false;
        this._brakeTouch = false; this._liftTouch = false; this._lowerTouch = false; this._touchHover = false;
        this._autoFire = false; this._assistTarget = null;
        if (this._sprintWrote) { g.input.sprint = false; this._sprintWrote = false; }
        g.input.mouse0 = false; g.input.mouse2 = false;
      }
      this.btnCam.classList.toggle('hidden', !inVeh);
      this.btnJump.textContent = !inVeh ? 'JUMP' : inHeli ? 'ASCEND' : 'BRAKE';
      this.btnJump.setAttribute('aria-label', !inVeh ? 'Jump' : inHeli ? 'Hold to ascend' : 'Hold handbrake');
      this.btnCrouch.textContent = !inVeh ? 'CROUCH' : inHeli ? 'DESCEND' : 'HORN';
      this.btnCrouch.setAttribute('aria-label', !inVeh ? 'Toggle crouch' : inHeli ? 'Hold to descend' : 'Sound vehicle horn');
      this.btnSprint.textContent = !inVeh ? 'SPRINT' : inHeli ? 'HOVER' : vehicle.lowRangeCapable ? '4WD' : 'LOW';
      this.btnSprint.setAttribute('aria-label', !inVeh ? 'Hold to sprint' : inHeli ? 'Toggle hover assist' : vehicle.lowRangeCapable ? 'Hold to engage low-range four-wheel drive' : 'Low-range drive unavailable');
      this.btnSprint.classList.toggle('hidden', inVeh && !inHeli && !vehicle.lowRangeCapable);
      for (const el of [this.btnFire, this.btnAds, this.btnReload, this.btnMode, this.btnSwitch, this.btnGear, this.btnThrow]) {
        el.classList.toggle('hidden', inVeh);
      }
      this.btnMap.classList.remove('hidden');
      this.btnPause.classList.remove('hidden');
    }
    if (inVeh) {
      if (inHeli) {
        g.input._touchVehicleCollective = (this._liftTouch ? 1 : 0) - (this._lowerTouch ? 1 : 0);
        g.input._touchVehicleHover = this._touchHover;
      } else {
        g.input._touchVehicleCollective = 0;
        g.input._touchVehicleHover = false;
        g.input.spaceHeld = !!(g.input._spaceKeyHeld || this._brakeTouch);
      }
    } else {
      g.input._touchVehicleCollective = 0;
      g.input._touchVehicleHover = false;
      if (this._jumpHoldT > 0) {
        this._jumpHoldT -= dt;
        if (this._jumpHoldT <= 0) g.input.spaceHeld = !!g.input._spaceKeyHeld;
      } else {
        g.input.spaceHeld = !!g.input._spaceKeyHeld;
      }
      this._brakeTouch = false;
      this._liftTouch = false;
      this._lowerTouch = false;
      this._touchHover = false;
    }

    // ---- ADS button doubles as USE/DETONATE ------------------------------
    const hands = g.handsMode || 'gun';
    if (this._lastHandsMode !== hands) {
      this._lastHandsMode = hands;
      const label = hands === 'gun' ? 'ADS' : hands === 'throwable' ? 'ALT' : 'USE';
      this.btnAds.textContent = label;
      this.btnAds.setAttribute('aria-label', hands === 'gun' ? 'Aim down sights' : hands === 'throwable' ? 'Alternate throwable action' : 'Use equipment');
    }
    if (hands !== 'gun' && this._aimTouch && s.aimMode === 'toggle') {
      this._aimTouch = false; g.input.mouse2 = false; this.btnAds.classList.remove('on');
    }

    const weaponId = g.weapons && g.weapons.currentId;
    const weaponState = weaponId && g.weapons.state ? g.weapons.state[weaponId] : null;
    const weaponDef = weaponId ? WEAPON_DEFS[weaponId] : null;
    const fireModes = weaponDef && weaponDef.fireModes ? weaponDef.fireModes : ['semi'];
    const currentFireMode = weaponState && weaponState.fireMode ? weaponState.fireMode : 'semi';
    const modeKey = `${weaponId || 'none'}:${currentFireMode}:${hands}:${inVeh}`;
    if (this._lastFireMode !== modeKey) {
      this._lastFireMode = modeKey;
      this.btnMode.textContent = currentFireMode.toUpperCase();
      this.btnMode.setAttribute('aria-label', `Change fire mode; current mode ${currentFireMode}`);
    }
    const canChangeFireMode = !inVeh && hands === 'gun' && fireModes.length > 1;
    this.btnMode.classList.toggle('inactive', !canChangeFireMode);
    this.btnMode.disabled = !canChangeFireMode;

    // ---- sprint / vehicle assist ----------------------------------------
    const moveMag = Math.hypot(g.input._touchF || 0, g.input._touchR || 0);
    const auto = !inVeh && s.autoSprint && moveMag > 0.93;
    const want = !!(this._sprintBtn || auto);
    if (want) { g.input.sprint = true; this._sprintWrote = true; }
    else if (this._sprintWrote) { g.input.sprint = false; this._sprintWrote = false; }
    const sprintVisual = inHeli ? this._touchHover : want;
    if (this._lastSprintVisual !== sprintVisual) {
      this._lastSprintVisual = sprintVisual;
      this.btnSprint.classList.toggle('on', sprintVisual);
      this.btnSprint.setAttribute('aria-pressed', String(sprintVisual));
    }
    const crouched = !inVeh && !!g.input.crouch;
    if (this.btnCrouch.classList.contains('on') !== crouched) {
      this.btnCrouch.classList.toggle('on', crouched);
      this.btnCrouch.setAttribute('aria-pressed', String(crouched));
    }
    if (this.btnGear.classList.contains('on') !== !!this._wheelTouch) this.btnGear.classList.toggle('on', !!this._wheelTouch);

    // ---- optional auto-fire (only with an aim-assist target while ADS) ----
    if (s.autoFire && hands === 'gun' && this._assistTarget && g.input.mouse2 && !this._fireTouch) {
      g.input.mouse0 = true;
      this._autoFire = true;
    } else if (this._autoFire && !this._fireTouch) {
      g.input.mouse0 = false; this._autoFire = false;
    }

    // ---- contextual INTERACT + pickup card -------------------------------
    const hasPrompt = !!(this.interactPrompt && !this.interactPrompt.classList.contains('hidden'));
    if (this._lastInteractVisible !== hasPrompt) {
      this._lastInteractVisible = hasPrompt;
      this.btnInteract.classList.toggle('hidden', !hasPrompt);
    }

    // ---- haptics and assist bookkeeping ---------------------------------
    this._haptics(dt);
    this._aimAssist(dt);
  }

  _haptics(dt) {
    const g = this.game;
    const st = g.stats || {};
    if (st.shots > this._lastShots) {
      this._lastShots = st.shots;
      if (this._fireTouch || this._autoFire) this.vibrate(VIBE.shot);
    }
    if (g.player && g.player.health < this._lastHealth) this.vibrate(VIBE.damage);
    if (g.player) this._lastHealth = g.player.health;
    if (g.state !== this._lastState) {
      if (g.state === 'complete') this.vibrate(VIBE.complete);
      this._lastState = g.state;
    }
  }

  _aimAssist(dt) {
    const g = this.game;
    const level = g.settings.aimAssist || 'off';
    if (level === 'off' || g.handsMode !== 'gun' || g.vehicleMode) { this._assistTarget = null; return; }
    if (!g.input.mouse2 || !g.camera || !g.player) { this._assistTarget = null; return; }
    let best = null, bestScore = Infinity;
    const range = level === 'high' ? 70 : level === 'medium' ? 58 : 44;
    const cone = level === 'high' ? 0.84 : level === 'medium' ? 0.90 : 0.94;
    const eye = this._assistEye.copy(g.camera.position);
    const forward = this._assistForward;
    if (g.camera.getWorldDirection) g.camera.getWorldDirection(forward);
    else forward.set(-Math.sin(g.player.yaw), 0, -Math.cos(g.player.yaw));
    const list = (g.enemies && g.enemies.list) || [];
    for (const e of list) {
      if (!e.alive || !e.pos) continue;
      const toTarget = this._assistTargetPoint
        .set(e.pos.x, e.pos.y + 1.05, e.pos.z)
        .sub(eye);
      const distSq = toTarget.lengthSq();
      if (distSq > range * range || distSq < 0.001) continue;
      const dist = Math.sqrt(distSq);
      const dot = toTarget.dot(forward) / dist;
      if (dot < cone) continue;
      const score = dist * (1 + (1 - dot) * 2.4);
      if (score < bestScore) { bestScore = score; best = e; }
    }
    this._assistTarget = best;
  }
}
