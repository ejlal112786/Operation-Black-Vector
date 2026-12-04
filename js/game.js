/**
 * game.js
 * Orchestrator: renderer/scene setup, game-state machine, input aggregation,
 * pointer lock, settings persistence, quality tiers, mission lifecycle
 * (start / checkpoint restart / complete / fail) and the main loop.
 */
import * as THREE from 'three';
import { PhysicsWorld } from './physics.js';
import { GameWorld } from './world.js';
import { Particles } from './particles.js';
import { AudioSystem } from './audio.js';
import { WeaponSystem, WEAPON_ORDER } from './weapons.js';
import { Player } from './player.js';
import { EnemyManager } from './enemies.js';
import { MissionManager, MISSION_DEFS } from './missions.js';
import { UI } from './ui.js';
import { TacticalMap } from './tacmap.js';
import { VehicleManager } from './vehicles.js';
import { ThrowableSystem, THROWABLE_DEFS } from './throwables.js';
import { Loadout } from './loadout.js';
import { Progress, MISSION_ORDER } from './progress.js';
import { PlayerBody } from './playerbody.js';
import { GLBAssetPipeline } from './asset-pipeline.js';

const SETTINGS_KEY = 'obv_settings_v1';

/** Throwable projectile: small swept collider, damped ricochet and per-type fuse. */
class Grenade {
  constructor(game, pos, vel, type = 'vxfrag', owner = null) {
    // Compatibility for the old enemy call shape: (pos, vel, enemyActor).
    if (typeof type !== 'string') { owner = type || owner; type = 'vxfrag'; }
    this.game = game;
    this.type = THROWABLE_DEFS[type] ? type : 'vxfrag';
    this.owner = owner || null;
    this.pos = pos.clone();
    this.vel = vel.clone();
    this.fuse = THROWABLE_DEFS[this.type].fuse;
    this.done = false;
    this.radius = 0.075;
    this.surfacePoint = new THREE.Vector3();
    this.surfaceNormal = new THREE.Vector3(0, 1, 0);
    this.surfaceMaterial = 'soil';
    this.hasSurface = false;
    this._next = new THREE.Vector3();
    this._travel = new THREE.Vector3();
    const mat = (game.throwables && game.throwables._mats[this.type]) || game._grenadeMat;
    this.mesh = new THREE.Mesh(game._grenadeGeo, mat);
    this.mesh.position.copy(pos);
    game.scene.add(this.mesh);
  }
  update(dt) {
    if (this.done || dt <= 0) return;
    let remaining = Math.min(dt, 0.18);
    const physics = this.game.physics;
    // Short integration steps plus a swept sphere keep fast throws from skipping
    // thin walls, doors and props on a long rendered frame.
    while (remaining > 0.0001 && !this.done) {
      const step = Math.min(remaining, 1 / 30);
      this.vel.y -= 9.81 * step;
      this._next.copy(this.pos).addScaledVector(this.vel, step);
      let passes = 0;
      while (physics && passes++ < 4) {
        const hit = physics.sweepSphere(this.pos, this._next, this.radius);
        if (!hit) { this.pos.copy(this._next); break; }
        const collider = hit.collider;
        this.surfacePoint.copy(hit.point).addScaledVector(hit.normal, -this.radius);
        this.surfaceNormal.copy(hit.normal);
        this.surfaceMaterial = collider.material || 'concrete';
        this.hasSurface = true;

        // Thin panes break on a direct hit; continue the same short segment so
        // the projectile still meets any solid geometry immediately beyond it.
        if (collider.breakable && collider.tag === 'glass' && this.game.world?.breakGlass) {
          this.game.world.breakGlass(collider);
          if (this.game.particles?.glassBurst) this.game.particles.glassBurst(this.surfacePoint, hit.normal);
          if (this.game.audio?.impact) this.game.audio.impact('glass', this.surfacePoint, 0.8);
          this._travel.copy(this._next).sub(hit.point).normalize();
          this.pos.copy(hit.point).addScaledVector(this._travel, 0.025);
          if (this.pos.distanceToSquared(this._next) < 0.0004) { this.pos.copy(this._next); break; }
          continue;
        }

        const impactSpeed = this.vel.dot(hit.normal);
        if (Math.abs(impactSpeed) > 2.4) {
          const energy = Math.min(1.2, Math.abs(impactSpeed) / 8);
          if (this.game.particles && this.game.particles.impact) this.game.particles.impact(this.surfacePoint, hit.normal, this.surfaceMaterial, energy);
          if (this.game.audio && this.game.audio.impact) this.game.audio.impact(this.surfaceMaterial, this.surfacePoint, Math.min(0.75, energy * 0.55));
        }
        if (impactSpeed < 0) {
          const restitution = collider.material === 'fabric' ? 0.18 : collider.material === 'wood' ? 0.26 : 0.34;
          this.vel.addScaledVector(hit.normal, -(1 + restitution) * impactSpeed);
          const normalSpeed = this.vel.dot(hit.normal);
          this._travel.copy(this.vel).addScaledVector(hit.normal, -normalSpeed).multiplyScalar(0.72);
          this.vel.copy(this._travel).addScaledVector(hit.normal, normalSpeed);
        }
        this.pos.copy(hit.point).addScaledVector(hit.normal, 0.018);
        if (hit.normal.y > 0.55 && Math.abs(this.vel.y) < 0.92 && Math.hypot(this.vel.x, this.vel.z) < 1.35) this.vel.set(0, 0, 0);
        break;
      }
      this.fuse -= step;
      remaining -= step;
      if (this.fuse <= 0) this.done = true;
    }
    this.mesh.position.copy(this.pos);
    this.mesh.rotation.x += Math.min(dt, 0.18) * 6;
  }
  dispose() { this.game.scene.remove(this.mesh); }
}

export const GameState = {
  BOOT: 'boot',
  MENU: 'menu',
  LOADING: 'loading',
  PLAYING: 'playing',
  PAUSED: 'paused',
  DEAD: 'dead',
  COMPLETE: 'complete',
  FAILED: 'failed',
};

const DEFAULT_SETTINGS = {
  sensitivity: 1.0,
  fov: 75,
  masterVolume: 0.8,
  sfxVolume: 0.9,
  ambVolume: 0.7,
  quality: 'medium',
  perfMode: false,
  dayMode: false,
  minimapOn: true,
  vehSteerInvert: false, vehSteerSens: 1.0, vehCamDist: 1.0,
  // Stage D — touch, accessibility, presentation
  touchControls: 'auto',      // 'auto' | 'on' | 'off'
  joySize: 1.0, joyOpacity: 0.55, btnSize: 1.0, btnOpacity: 0.8,
  lookStickSize: 1.0,          // right (camera) stick radius multiplier
  leftHanded: false, mobilePositions: {},
  mobileHudCompass: true, mobileHudObjective: true,
  mobileHudVitals: true, mobileHudAmmo: true,
  lookSens: 1.0, aimSens: 0.8, invertY: false,
  autoSprint: true, aimMode: 'hold', autoFire: false,
  aimAssist: 'low',           // 'off' | 'low' | 'medium' | 'high'
  vibration: true, hudScale: 1.0,
  highContrast: false, largeText: false, reduceMotion: false,
  shakeScale: 1.0, subtitles: true,
  minimapSize: 'm',
  minimapOpacity: 0.85,
  minimapRotate: 'north',
};

export class Game {
  constructor() {
    this.state = GameState.BOOT;
    this.time = 0;
    this._terrainTestActive = false;
    this.settings = { ...DEFAULT_SETTINGS };
    this._loadSettings();

    this.progress = new Progress();
    this.noiseMask = 1;
    this._worldEvT = 40;
    this._lastMission = 'facility';
    this.stats = { kills: 0, shots: 0, hits: 0, headshots: 0, missionTime: 0, dataSecured: false, damageTaken: 0, alarm: false, checkpointsUsed: 0, intelRun: 0, minHealth: 100, mapOpens: 0, equipCats: {}, usedVehicle: false, vehicleAbandoned: false, driveDist: 0, throwablesUsed: 0 };

    this.input = {
      moveF: 0, moveR: 0,
      sprint: false, crouch: false, spaceHeld: false,
      vehicleCollective: 0, vehicleHover: false, vehicleHorn: false,
      _spaceKeyHeld: false, _shiftKeyHeld: false, _hoverKey: false,
      _touchVehicleCollective: 0, _touchVehicleHover: false,
      jumpPressed: false,
      leanL: false, leanR: false,
      mouse0: false, mouse2: false,
      lookX: 0, lookY: 0,
      reloadPressed: false,
      fireModePressed: false,
      selectWeapon: null,
      interactPressed: false,
      interactHeld: false,
      escPressed: false,
      wheelHeld: false,
      camPressed: false,
      grenadePressed: false,
      bandageHeld: false,
      mapPressed: false,
    };

    this.audio = new AudioSystem();
    this.hackProgress = 0;
    this.hackTarget = null;
    this._zoneT = 0;
    this._fovCurrent = this.settings.fov;
    this._raf = 0;
    this._lastT = 0;
    this._tmpV1 = new THREE.Vector3();
    this._tmpV2 = new THREE.Vector3();
    this._blastDelta = new THREE.Vector3();
    this._blastDir = new THREE.Vector3();
    this._blastPoint = new THREE.Vector3();
    this._blastPoint2 = new THREE.Vector3();
    this._blastPoint3 = new THREE.Vector3();
    this._blastCenter = new THREE.Vector3();
    this._blastIgnore = new Set();
    this._blastRayOpts = { ignore: this._blastIgnore };
    this.shake = 0;
    this.interactTarget = null;   // touch layer reads the current interactable
    this.suppress = 0;
    this.grenades = [];
  }

  // =========================================================================
  // Boot
  // =========================================================================
  async boot() {
    this.ui = new UI(this);
    this.tacmap = new TacticalMap(this);
    this.ui.setLoading(0.05, 'CHECKING RENDERER…');
    await raf();

    // --- WebGL availability ---
    try {
      const test = document.createElement('canvas');
      const gl = test.getContext('webgl2') || test.getContext('webgl');
      if (!gl) throw new Error('no webgl');
    } catch (e) {
      this.ui.showError('WebGL is not available in this browser. Enable hardware acceleration or try a different browser (Chrome / Edge / Firefox).');
      return;
    }

    try {
      this.renderer = new THREE.WebGLRenderer({
        antialias: !this.settings.perfMode,
        powerPreference: 'high-performance',
      });
    } catch (e) {
      this.ui.showError('Failed to create the WebGL renderer: ' + e.message);
      return;
    }
    this.renderer.setSize(window.innerWidth, window.innerHeight);
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.18;
    document.getElementById('game-container').appendChild(this.renderer.domElement);

    this.scene = new THREE.Scene();
    this._grenadeGeo = new THREE.SphereGeometry(0.07, 6, 5);
    this._grenadeMat = new THREE.MeshStandardMaterial({ color: 0x2c3027, roughness: 0.8 });
    this._markers = [];
    for (let i = 0; i < 4; i++) {
      const ring = new THREE.Mesh(new THREE.RingGeometry(0.9, 1.15, 24),
        new THREE.MeshBasicMaterial({ color: 0xff3020, transparent: true, opacity: 0, depthWrite: false, side: THREE.DoubleSide }));
      ring.rotation.x = -Math.PI / 2;
      ring.position.y = 0.05;
      ring.visible = false;
      this.scene.add(ring);
      this._markers.push(ring);
    }
    this.scene.background = new THREE.Color(0x080c13);
    this.scene.fog = new THREE.FogExp2(0x0a0e14, 0.0095);

    this.camera = new THREE.PerspectiveCamera(this.settings.fov, window.innerWidth / window.innerHeight, 0.05, 220);
    this.scene.add(this.camera);

    // Opt-in asset loading shares this scene/camera/renderer and imports the
    // matching local GLTFLoader only when the controlled test showcase is used.
    this.assetPipeline = new GLBAssetPipeline(this);
    this.assetTestStatus = { status: 'idle' };

    this.physics = new PhysicsWorld();
    this.particles = new Particles(this.scene);
    this.world = new GameWorld();
    this.player = new Player(this);
    // Visible operator body (shared by first-person awareness and any
    // third-person camera) — one representation, never two.
    this.body = new PlayerBody(this);
    this.body.build();
    this.scene.add(this.body.root);
    this.weapons = new WeaponSystem(this);
    this.weapons.attachTo(this.camera);
    this.enemies = new EnemyManager(this);
    this.vehicles = new VehicleManager(this);
    this.vehicleMode = null;   // the Vehicle the player is currently driving
    this.throwables = new ThrowableSystem(this);
    this.loadout = new Loadout();
    this.handsMode = 'gun';    // 'gun' | 'throwable' | 'utility'
    this.wheelActive = false;
    this.wheelX = 0; this.wheelY = 0;
    this._throwCd = 0;
    this._mouse2Was = false;
    this.missions = new MissionManager(this);

    this.ui.setLoading(0.2, 'PREPARING SYSTEMS…');
    await raf();

    this._bindInput();
    this._bindUI();
    {
      const { TouchControls } = await import('./touch.js');
      this.touch = new TouchControls(this);
      this._detectDevice();
      // Device class must be known before the first resolution/shadow budget is set.
      this.applySettings(true);
    }
    this._losFn = (a, b) => this.physics.hasLOS(a, b);

    window.addEventListener('resize', () => this._onResize());
    window.addEventListener('orientationchange', () => setTimeout(() => this._onResize(), 120));
    document.addEventListener('fullscreenchange', () => this._onResize());
    if (window.visualViewport) window.visualViewport.addEventListener('resize', () => this._onResize());
    document.addEventListener('visibilitychange', () => {
      if (document.hidden && this.state === GameState.PLAYING) this.pause();
    });

    this.ui.setLoading(1, 'READY');
    await raf(250);
    this.setState(GameState.MENU);
    this._loop = this._loop.bind(this);
    this._lastT = performance.now();
    requestAnimationFrame(this._loop);
  }

  // =========================================================================
  // Settings
  // =========================================================================
  _loadSettings() {
    try {
      const raw = localStorage.getItem(SETTINGS_KEY);
      if (raw) this.settings = { ...DEFAULT_SETTINGS, ...JSON.parse(raw) };
    } catch (e) { /* first run */ }
  }
  saveSettings() {
    try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(this.settings)); } catch (e) { /* ignore */ }
  }

  applySettings(initial = false) {
    const s = this.settings;
    s.sensitivity = THREE.MathUtils.clamp(s.sensitivity, 0.2, 3);
    s.fov = THREE.MathUtils.clamp(Math.round(s.fov), 60, 100);

    if (!this.renderer) return;
    const q = s.perfMode ? 'low' : s.quality;

    // resolution — a handheld GPU pushes far fewer pixels per frame than a
    // desktop one, so cap the device pixel ratio harder on phones/tablets.
    // Desktop tiers keep their existing caps.
    const handheld = !!(this.device && (this.device.isPhone || this.device.isTablet));
    const prCap = q === 'high' ? (handheld ? 1.5 : 2)
                : q === 'medium' ? (handheld ? 1.25 : 1.5) : 1;
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, prCap));
    this.renderer.setSize(window.innerWidth, window.innerHeight);

    // draw distance + fog
    const far = q === 'high' ? 260 : q === 'medium' ? 220 : 160;
    const fogD = q === 'high' ? 0.0075 : q === 'medium' ? 0.0095 : 0.013;
    this.camera.far = far;
    if (this.scene.fog) this.scene.fog.density = fogD * (this.world && this.world.fogMul ? this.world.fogMul : 1);
    this.camera.fov = this._fovCurrent = s.fov;
    this.camera.updateProjectionMatrix();

    // shadows
    if (this.world && this.world.shadowLights) {
      for (const l of this.world.shadowLights) {
        const isMoon = l.isDirectionalLight;
        const wantShadow = isMoon ? true : q === 'high' || q === 'medium';
        if (l.castShadow !== wantShadow) l.castShadow = wantShadow;
        let size = isMoon ? (q === 'high' ? 2048 : q === 'medium' ? 1536 : 1024) : (q === 'high' ? 1024 : 512);
        if (handheld) size = Math.min(size, 1024);   // handheld shadow budget
        if (l.shadow.mapSize.x !== size) {
          l.shadow.mapSize.set(size, size);
          if (l.shadow.map) { l.shadow.map.dispose(); l.shadow.map = null; }
        }
      }
    }

    // player body shadows follow the same quality ladder as the world
    if (this.body && this.body.built) {
      this.body.setShadows(q === 'high' || q === 'medium');
    }

    // white mode (daylight relight)
    if (this.world && this.world.scene) this.world.setLightingMode(s.dayMode ? 'day' : 'night');
    document.body.classList.toggle('daymode', !!s.dayMode);
    document.body.classList.toggle('contrast-high', !!s.highContrast);
    document.body.classList.toggle('text-lg', !!s.largeText);
    document.body.classList.toggle('reduce-motion', !!s.reduceMotion);
    document.body.classList.toggle('hide-touch-compass', s.mobileHudCompass === false);
    document.body.classList.toggle('hide-touch-objective', s.mobileHudObjective === false);
    document.body.classList.toggle('hide-touch-vitals', s.mobileHudVitals === false);
    document.body.classList.toggle('hide-touch-ammo', s.mobileHudAmmo === false);
    const rootStyle = document.documentElement.style;
    rootStyle.setProperty('--touch-scale', String(s.btnSize != null ? s.btnSize : 1));
    rootStyle.setProperty('--joy-scale', String(s.joySize != null ? s.joySize : 1));
    rootStyle.setProperty('--joy-op', String(s.joyOpacity != null ? s.joyOpacity : 0.55));
    rootStyle.setProperty('--btn-op', String(s.btnOpacity != null ? s.btnOpacity : 0.8));
    rootStyle.setProperty('--hud-scale', String(s.hudScale != null ? s.hudScale : 1));
    rootStyle.setProperty('--look-scale', String(s.lookStickSize != null ? s.lookStickSize : 1));
    const tcFit = Math.max(0.72, Math.min(1.02, (window.innerWidth + window.innerHeight) * 0.0008));
    const tcButtonScale = THREE.MathUtils.clamp(s.btnSize != null ? s.btnSize : 1, 0.7, 1.5);
    rootStyle.setProperty('--tc-fit-global', tcFit.toFixed(4));
    rootStyle.setProperty('--tc-u-global', (tcFit * tcButtonScale).toFixed(4));
    if (this.touch) this.touch.applySettings();

    // particles
    this.particles && this.particles.setQuality(s.quality, s.perfMode);

    // audio
    this.audio.setVolumes(s.masterVolume, s.sfxVolume, s.ambVolume);

    if (!initial) this.saveSettings();
    this.ui && this.ui.syncSettingsControls(s);
  }

  setActiveFov(fov) {
    if (Math.abs(fov - this._fovCurrent) > 0.02) {
      this._fovCurrent = fov;
      this.camera.fov = fov;
      this.camera.updateProjectionMatrix();
    }
  }

  _onResize() {
    if (!this.renderer) return;
    const vv = window.visualViewport;
    const w = Math.max(320, vv ? Math.round(vv.width) : window.innerWidth);
    const h = Math.max(240, vv ? Math.round(vv.height) : window.innerHeight);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(w, h);
    if (this.touch && this.touch.onResize) this.touch.onResize(w, h);
    if (this.tacmap && this.tacmap.open) this.tacmap.render2D();
    this._updateRotateOverlay();
  }

  /** Portrait gameplay on a touch phone is unplayable — say so, never break. */
  _updateRotateOverlay() {
    const el = document.getElementById('rotate-overlay');
    if (!el) return;
    const portrait = window.innerHeight > window.innerWidth;
    const show = !!this._touchPrimary && portrait && this.device && this.device.isPhone
      && this.state === GameState.PLAYING;
    el.classList.toggle('hidden', !show);
  }

  /** Classify the device ONCE (capability detection, not UA alone). */
  _detectDevice() {
    const coarse = window.matchMedia('(pointer: coarse)').matches;
    const touches = (navigator.maxTouchPoints || 0) > 0;
    const ua = navigator.userAgent || '';
    const isPhone = /iPhone|iPod|Android.+Mobile|Windows Phone/i.test(ua)
      || (coarse && Math.min(window.screen ? screen.width : 9999, window.screen ? screen.height : 9999) < 760);
    const isTablet = !isPhone && (/iPad|Android|Tablet|PlayBook/i.test(ua) || (coarse && touches));
    this.device = { coarse, touches, isPhone, isTablet, isDesktop: !coarse && !touches };
    const mode = this.settings.touchControls;
    this._touchPrimary = mode === 'on' ? true : mode === 'off' ? false : coarse;
    document.body.classList.toggle('touch-device', !!this._touchPrimary);
    document.body.classList.toggle('touch-on', !!this._touchPrimary);
    if (this.touch) this.touch.setEnabled(!!this._touchPrimary);
    this._maybeSuggestPerf();
  }

  /** One-shot, NON-BLOCKING performance suggestion — main menu only, auto-hides. */
  _maybeSuggestPerf() {
    try {
      if (this._perfSuggestDone) return;
      if (this.state !== GameState.MENU) return;
      const weak = (navigator.deviceMemory && navigator.deviceMemory <= 4)
        || (navigator.hardwareConcurrency && navigator.hardwareConcurrency <= 4);
      if (!this._touchPrimary || !weak || localStorage.getItem('obv_perf_suggested')
          || this.settings.perfMode || this.settings.quality === 'low') return;
      this._perfSuggestDone = true;
      const el = document.getElementById('perf-suggest');
      if (!el) return;
      el.classList.remove('hidden');
      setTimeout(() => el.classList.add('hidden'), 12000);   // never in the way for long
    } catch (e) { /* never block on detection */ }
  }

  // =========================================================================
  // Input
  // =========================================================================
  _bindInput() {
    const inp = this.input;

    document.addEventListener('keydown', (e) => {
      this._unlockAudioOnce();
      if (e.repeat) {
        if (e.code === 'Space') e.preventDefault();
        return;
      }
      switch (e.code) {
        case 'KeyW': case 'ArrowUp': inp._w = true; break;
        case 'KeyS': case 'ArrowDown': inp._s = true; break;
        case 'KeyA': case 'ArrowLeft': inp._a = true; break;
        case 'KeyD': case 'ArrowRight': inp._d = true; break;
        case 'ShiftLeft': case 'ShiftRight': inp._shiftKeyHeld = true; inp.sprint = true; break;
        case 'ControlLeft': case 'ControlRight':
          if (this.state === GameState.PLAYING) inp.crouch = !inp.crouch;
          e.preventDefault();
          break;
        case 'Space': inp.jumpPressed = true; inp._spaceKeyHeld = true; inp.spaceHeld = true; e.preventDefault(); break;
        case 'KeyQ': inp.wheelHeld = true; break;
        case 'KeyE': inp.leanR = true; break;
        case 'KeyZ': inp.leanL = true; break;
        case 'KeyX': inp.leanR = true; break;
        case 'KeyC': inp.camPressed = true; break;
        case 'KeyR': inp.reloadPressed = true; break;
        case 'KeyB': if (this.state === GameState.PLAYING) inp.fireModePressed = true; break;
        case 'KeyG': inp.grenadePressed = true; break;
        case 'KeyH': inp.bandageHeld = !this.vehicleMode; break;
        case 'KeyV': if (this.vehicleMode && this.vehicleMode.isHelicopter) inp._hoverKey = !inp._hoverKey; break;
        case 'KeyT': if (this.vehicleMode && !this.vehicleMode.isHelicopter) this.vehicleMode.toggleHorn(); break;
        case 'KeyM': inp.mapPressed = true; break;
        case 'KeyF': inp.interactPressed = true; inp.interactHeld = true; break;
        case 'Digit1': inp.selectWeapon = 'primary'; break;
        case 'Digit2': inp.selectWeapon = 'secondary'; break;
        case 'Digit3': inp.selectWeapon = 'throwable'; break;
        case 'Digit4': inp.selectWeapon = 'utility'; break;
        case 'Escape':
          if (this.tacmap && this.tacmap.open) this.tacmap.close();
          else if (this.state === GameState.PLAYING) this.pause();
          else if (this.state === GameState.PAUSED) this.resume();
          break;
        default: break;
      }
    });

    document.addEventListener('keyup', (e) => {
      switch (e.code) {
        case 'KeyW': case 'ArrowUp': inp._w = false; break;
        case 'KeyS': case 'ArrowDown': inp._s = false; break;
        case 'KeyA': case 'ArrowLeft': inp._a = false; break;
        case 'KeyD': case 'ArrowRight': inp._d = false; break;
        case 'ShiftLeft': case 'ShiftRight': inp._shiftKeyHeld = false; inp.sprint = false; break;
        case 'Space': inp.jumpPressed = false; inp._spaceKeyHeld = false; inp.spaceHeld = false; break;
        case 'KeyQ': inp.wheelHeld = false; break;
        case 'KeyE': inp.leanR = false; break;
        case 'KeyZ': inp.leanL = false; break;
        case 'KeyX': inp.leanR = false; break;
        case 'KeyH': inp.bandageHeld = false; break;
        case 'KeyF': inp.interactHeld = false; inp.interactPressed = false; break;
        default: break;
      }
    });

    document.addEventListener('mousemove', (e) => {
      if (document.pointerLockElement !== this.renderer.domElement) return;
      const cap = 160; // ignore ridiculous spikes from high-rate mice
      this.input.lookX += THREE.MathUtils.clamp(e.movementX || 0, -cap, cap);
      this.input.lookY += THREE.MathUtils.clamp(e.movementY || 0, -cap, cap);
    });

    document.addEventListener('mousedown', (e) => {
      if (e.target && e.target.closest && e.target.closest('#weapon-mode, #touch-controls')) return;
      this._unlockAudioOnce();
      if (this.state !== GameState.PLAYING) return;
      if (!this._touchPrimary && document.pointerLockElement !== this.renderer.domElement) {
        this._requestLock();
        return;
      }
      if (e.button === 0) this.input.mouse0 = true;
      if (e.button === 2) this.input.mouse2 = true;
    });

    document.addEventListener('mouseup', (e) => {
      if (e.button === 0) this.input.mouse0 = false;
      if (e.button === 2) this.input.mouse2 = false;
    });

    document.addEventListener('contextmenu', (e) => e.preventDefault());

    document.addEventListener('pointerlockchange', () => {
      const locked = document.pointerLockElement === this.renderer.domElement;
      this._locked = locked;
      if (!locked && this.state === GameState.PLAYING && !(this.tacmap && this.tacmap.open)) {
        // browser dropped the lock (ESC etc.) → pause rather than play blind
        // (the tactical map intentionally releases the lock while open)
        this.pause();
      }
    });
    document.addEventListener('pointerlockerror', () => {
      if (this.state === GameState.PLAYING) {
        this.ui.toastBrief('CLICK TO RE-CAPTURE MOUSE');
      }
    });
  }

  toggleFullscreen() {
    try {
      if (!document.fullscreenElement) {
        const p = document.documentElement.requestFullscreen
          ? document.documentElement.requestFullscreen({ navigationUI: 'hide' }) : null;
        if (p && p.catch) p.catch(() => this.ui.toastBrief('FULLSCREEN UNAVAILABLE ON THIS DEVICE'));
      } else if (document.exitFullscreen) {
        const p = document.exitFullscreen();
        if (p && p.catch) p.catch(() => {});
      }
    } catch (e) { this.ui.toastBrief('FULLSCREEN UNAVAILABLE ON THIS DEVICE'); }
  }

  _requestLock() {
    if (this._touchPrimary) return;   // touch devices play without pointer lock
    const el = this.renderer.domElement;
    try {
      const p = el.requestPointerLock();
      if (p && p.catch) p.catch(() => { this.ui.toastBrief('POINTER LOCK FAILED — CLICK AGAIN'); });
    } catch (e) {
      this.ui.toastBrief('POINTER LOCK FAILED — CLICK AGAIN');
    }
  }

  _unlockAudioOnce() {
    if (!this.audio.ready) {
      if (this.audio.init()) {
        this.applySettings(true);
        if (this.world.map) this.audio.startAmbience(this.world.machinePositions);
      }
    } else {
      this.audio.resume();
    }
  }

  /** Aggregate raw key flags into movement axes each frame. */
  _pollInput() {
    const inp = this.input;
    const keyF = (inp._w ? 1 : 0) - (inp._s ? 1 : 0);
    const keyR = (inp._d ? 1 : 0) - (inp._a ? 1 : 0);
    // touch joysticks contribute analog axes through the SAME command object
    inp.moveF = THREE.MathUtils.clamp(keyF + (inp._touchF || 0), -1, 1);
    inp.moveR = THREE.MathUtils.clamp(keyR + (inp._touchR || 0), -1, 1);
    if (this.vehicleMode && this.vehicleMode.isHelicopter) {
      const keyboard = (inp._spaceKeyHeld ? 1 : 0) - (inp._shiftKeyHeld ? 1 : 0);
      inp.vehicleCollective = THREE.MathUtils.clamp(keyboard + (inp._touchVehicleCollective || 0), -1, 1);
      inp.vehicleHover = !!(inp._hoverKey || inp._touchVehicleHover);
    } else {
      inp.vehicleCollective = 0;
      inp.vehicleHover = false;
    }
  }

  // =========================================================================
  // UI wiring
  // =========================================================================
  _bindUI() {
    const click = (id, fn) => {
      const el = document.getElementById(id);
      if (!el) return;
      el.addEventListener('click', () => {
        this.audio.init(); this.audio.resume(); this.audio.uiConfirm();
        fn();
      });
      el.addEventListener('mouseenter', () => { if (this.audio.ready) this.audio.uiHover(); });
    };
    const fireModeButton = document.getElementById('weapon-mode');
    if (fireModeButton) fireModeButton.addEventListener('click', (e) => {
      e.preventDefault(); e.stopPropagation();
      if (this.state !== GameState.PLAYING || this.vehicleMode || this.handsMode !== 'gun') return;
      this.audio.init(); this.audio.resume(); this.audio.uiConfirm();
      this.input.fireModePressed = true;
    });

    click('btn-campaign', () => { this.ui.showScreen('select'); });
    click('btn-fullscreen', () => this.toggleFullscreen());
    click('btn-pause-objectives', () => { this.ui.buildObjectivesPanel(); this.ui.showScreen('objectives'); });
    click('btn-objectives-back', () => this.ui.showScreen('pause'));
    click('btn-pause-map', () => { this.resume(); this.tacmap.toggle(); });
    click('btn-pause-equipment', () => { this.ui.buildEquipmentPanel(); this.ui.showScreen('objectives'); });
    const perfApply = document.getElementById('btn-perf-apply');
    if (perfApply) perfApply.addEventListener('click', () => {
      this.settings.perfMode = true; this.saveSettings(); this.applySettings();
      document.getElementById('perf-suggest').classList.add('hidden');
      try { localStorage.setItem('obv_perf_suggested', '1'); } catch (e) { /* ignore */ }
      this.ui.syncSettingsControls(this.settings);
    });
    const perfDismiss = document.getElementById('btn-perf-dismiss');
    if (perfDismiss) perfDismiss.addEventListener('click', () => {
      document.getElementById('perf-suggest').classList.add('hidden');
      try { localStorage.setItem('obv_perf_suggested', '1'); } catch (e) { /* ignore */ }
    });
    click('btn-select-back', () => { this.ui.refreshMenuBadges(); this.ui.showScreen('menu'); });
    click('btn-mission-facility', () => this.ui.showBrief('facility', 'select'));
    click('btn-mission-snow', () => this.ui.showBrief('snow', 'select'));
    click('btn-mission-desert', () => this.ui.showBrief('desert', 'select'));
    click('btn-mission-urban', () => this.ui.showBrief('urban', 'select'));
    click('btn-brief-start', () => { if (this.ui._briefId) this.startMission(this.ui._briefId); });
    click('btn-brief-back', () => { this.ui.refreshMenuBadges(); this.ui.showScreen(this.ui._briefOrigin || 'select'); });
    click('btn-brief-loadout', () => this.ui.showScreen('select'));
    click('btn-training', () => this.ui.showTutorial('menu'));
    click('btn-tutorial-prev', () => this.ui.previousTutorialStep());
    click('btn-tutorial-next', () => this.ui.nextTutorialStep());
    click('btn-tutorial-range', () => this.startMission('range'));
    click('btn-tutorial-back', () => this.ui.closeTutorial());
    click('btn-settings-tutorial', () => this.ui.showTutorial('settings'));
    click('btn-stats-tutorial', () => this.ui.showTutorial('stats'));
    click('btn-missions', () => { this.ui.buildMissionsList(); this.ui.showScreen('missions'); });
    click('btn-missions-back', () => { this.ui.refreshMenuBadges(); this.ui.showScreen('menu'); });
    click('btn-loadout', () => { this.ui.buildLoadoutList(); this.ui.showScreen('loadout'); });
    click('btn-loadout-back', () => this.ui.showScreen('menu'));
    click('btn-intel', () => { this.ui.buildIntelList(); this.ui.showScreen('intel'); });
    click('btn-intel-back', () => this.ui.showScreen('menu'));
    click('btn-awards', () => { this.ui.buildAwardsList(); this.ui.showScreen('awards'); });
    click('btn-awards-back', () => this.ui.showScreen('menu'));
    click('btn-stats', () => { this.ui.buildStatsList(); this.ui.showScreen('stats'); });
    click('btn-stats-back', () => this.ui.showScreen('menu'));
    click('btn-complete-retry', () => this.startMission(this._lastMission));
    click('btn-complete-next', () => {
      const next = MISSION_ORDER[MISSION_ORDER.indexOf(this._lastMission) + 1];
      if (next && this.progress.isMissionUnlocked(next)) this.startMission(next);
      else this.abortToMenu();
    });
    const diffSel = document.getElementById('set-difficulty');
    if (diffSel) diffSel.addEventListener('change', (e) => {
      this.progress.setDifficulty(e.target.value);
      this.ui.syncDifficultyControl();
    });
    click('btn-settings', () => { this.ui.syncSettingsControls(this.settings); this.ui.showScreen('settings'); });
    click('btn-credits', () => { this.ui.showScreen('credits'); });
    click('btn-settings-back', () => {
      if (this.state === GameState.PAUSED) this.ui.showScreen('pause');
      else this.ui.showScreen('menu');
    });
    click('btn-customize-hud', () => {
      if (!this.touch) return;
      this.ui.showScreen(null);
      this.touch.beginCustomization();
    });
    const mobileLayoutKeys = [
      'btnSize', 'btnOpacity', 'joySize', 'joyOpacity', 'lookStickSize', 'hudScale',
      'leftHanded', 'mobilePositions', 'mobileHudCompass', 'mobileHudObjective',
      'mobileHudVitals', 'mobileHudAmmo',
    ];
    click('btn-save-mobile-layout', () => {
      try {
        const snapshot = {};
        for (const key of mobileLayoutKeys) snapshot[key] = this.settings[key];
        localStorage.setItem('obv_mobile_layout_saved', JSON.stringify(snapshot));
        this.ui.toastBrief('MOBILE LAYOUT SAVED');
      } catch (_) { this.ui.toastBrief('LAYOUT SAVE UNAVAILABLE'); }
    });
    click('btn-restore-mobile-layout', () => {
      try {
        const raw = localStorage.getItem('obv_mobile_layout_saved');
        if (!raw) { this.ui.toastBrief('NO SAVED MOBILE LAYOUT'); return; }
        const snapshot = JSON.parse(raw);
        for (const key of mobileLayoutKeys) {
          if (Object.prototype.hasOwnProperty.call(snapshot, key)) this.settings[key] = snapshot[key];
        }
        this.applySettings();
        this.ui.syncSettingsControls(this.settings);
        this.ui.toastBrief('MOBILE LAYOUT RESTORED');
      } catch (_) { this.ui.toastBrief('SAVED LAYOUT COULD NOT BE READ'); }
    });
    click('btn-reset-mobile-layout', () => {
      Object.assign(this.settings, {
        btnSize: DEFAULT_SETTINGS.btnSize, btnOpacity: DEFAULT_SETTINGS.btnOpacity,
        joySize: DEFAULT_SETTINGS.joySize, joyOpacity: DEFAULT_SETTINGS.joyOpacity,
        lookStickSize: DEFAULT_SETTINGS.lookStickSize, hudScale: DEFAULT_SETTINGS.hudScale,
        leftHanded: DEFAULT_SETTINGS.leftHanded, mobilePositions: {},
        mobileHudCompass: true, mobileHudObjective: true, mobileHudVitals: true, mobileHudAmmo: true,
      });
      this.applySettings();
      this.ui.syncSettingsControls(this.settings);
      this.ui.toastBrief('MOBILE LAYOUT RESET');
    });
    click('btn-credits-back', () => this.ui.showScreen('menu'));

    click('btn-resume', () => this.resume());
    click('btn-pause-settings', () => { this.ui.settingsReturnTo = 'pause'; this.ui.syncSettingsControls(this.settings); this.ui.showScreen('settings'); });
    click('btn-restart-cp', () => this.restartFromCheckpoint());
    click('btn-restart-mission', () => this.startMission(this.missions.missionId || 'facility'));
    click('btn-quit', () => this.abortToMenu());

    click('btn-death-cp', () => this.restartFromCheckpoint());
    click('btn-death-mission', () => this.startMission(this.missions.missionId || 'facility'));
    click('btn-death-menu', () => this.abortToMenu());

    click('btn-failed-cp', () => this.restartFromCheckpoint());
    click('btn-failed-mission', () => this.startMission(this.missions.missionId || 'facility'));
    click('btn-failed-menu', () => this.abortToMenu());

    click('btn-complete-menu', () => this.abortToMenu());

    // tactical map controls + HUD map button
    click('hud-mapbtn', () => this.tacmap.toggle());
    click('tac-zoomin', () => this.tacmap.setZoom(1));
    click('tac-zoomout', () => this.tacmap.setZoom(-1));
    click('tac-rotbtn', () => this.tacmap.setRotate(this.tacmap.rotateMode === 'player' ? 'north' : 'player'));
    click('tac-routebtn', () => this.tacmap.setRoute(
      this.tacmap.routeSel === 'primary' ? 'optional' : this.tacmap.routeSel === 'optional' ? 'extraction' : 'primary'));
    click('tac-close', () => this.tacmap.close());

    // mini-map settings
    const mmOn = document.getElementById('set-minimap');
    if (mmOn) mmOn.addEventListener('change', e => { this.settings.minimapOn = e.target.checked; this.saveSettings(); });
    const mmSize = document.getElementById('set-minimap-size');
    if (mmSize) mmSize.addEventListener('change', e => { this.settings.minimapSize = e.target.value; this.saveSettings(); });
    const mmRot = document.getElementById('set-minimap-rotate');
    if (mmRot) mmRot.addEventListener('change', e => { this.settings.minimapRotate = e.target.value; this.saveSettings(); });

    // settings controls
    const bindRange = (id, valId, key, fmt, live) => {
      const el = document.getElementById(id);
      el.addEventListener('input', () => {
        const v = parseFloat(el.value);
        this.settings[key] = v;
        document.getElementById(valId).textContent = fmt(v);
        if (live) live(v);
        this.saveSettings();
      });
    };
    bindRange('set-sens', 'val-sens', 'sensitivity', v => v.toFixed(2));
    bindRange('set-fov', 'val-fov', 'fov', v => String(v | 0), () => this.applySettings());
    bindRange('set-master', 'val-master', 'masterVolume', v => v.toFixed(2), v => this.audio.setVolumes(v, this.settings.sfxVolume, this.settings.ambVolume));
    bindRange('set-sfx', 'val-sfx', 'sfxVolume', v => v.toFixed(2), v => this.audio.setVolumes(this.settings.masterVolume, v, this.settings.ambVolume));
    bindRange('set-amb', 'val-amb', 'ambVolume', v => v.toFixed(2), v => this.audio.setVolumes(this.settings.masterVolume, this.settings.sfxVolume, v));
    bindRange('set-minimap-opacity', 'val-minimap-opacity', 'minimapOpacity', v => v.toFixed(2));
    bindRange('set-veh-sens', 'val-veh-sens', 'vehSteerSens', v => v.toFixed(2));
    bindRange('set-veh-cam', 'val-veh-cam', 'vehCamDist', v => v.toFixed(2));
    const vInv = document.getElementById('set-veh-invert');
    if (vInv) vInv.addEventListener('change', e => { this.settings.vehSteerInvert = e.target.checked; this.saveSettings(); });

    // touch controls + accessibility (Stage D)
    const bindSelect = (id, key, after) => {
      const el = document.getElementById(id);
      if (el) el.addEventListener('change', e => {
        this.settings[key] = e.target.value; this.saveSettings();
        if (after) after(e.target.value);
      });
    };
    const bindCheck = (id, key, after) => {
      const el = document.getElementById(id);
      if (el) el.addEventListener('change', e => {
        this.settings[key] = e.target.checked; this.saveSettings(); this.applySettings();
        if (after) after(e.target.checked);
      });
    };
    bindSelect('set-touch-mode', 'touchControls', () => { this._detectDevice(); });
    const handLayout = document.getElementById('set-handed-layout');
    if (handLayout) handLayout.addEventListener('change', (e) => {
      this.settings.leftHanded = e.target.value === 'left';
      this.saveSettings(); this.applySettings();
    });
    bindCheck('set-mobile-hud-compass', 'mobileHudCompass');
    bindCheck('set-mobile-hud-objective', 'mobileHudObjective');
    bindCheck('set-mobile-hud-vitals', 'mobileHudVitals');
    bindCheck('set-mobile-hud-ammo', 'mobileHudAmmo');
    const syncTouchLayout = () => {
      const root = document.documentElement.style;
      root.setProperty('--touch-scale', String(this.settings.btnSize != null ? this.settings.btnSize : 1));
      root.setProperty('--joy-scale', String(this.settings.joySize != null ? this.settings.joySize : 1));
      root.setProperty('--joy-op', String(this.settings.joyOpacity != null ? this.settings.joyOpacity : 0.55));
      root.setProperty('--btn-op', String(this.settings.btnOpacity != null ? this.settings.btnOpacity : 0.8));
      root.setProperty('--hud-scale', String(this.settings.hudScale != null ? this.settings.hudScale : 1));
      root.setProperty('--look-scale', String(this.settings.lookStickSize != null ? this.settings.lookStickSize : 1));
      if (this.touch) this.touch.applySettings();
    };
    bindRange('set-joy-size', 'val-joy-size', 'joySize', v => v.toFixed(2), syncTouchLayout);
    bindRange('set-look-stick-size', 'val-look-stick-size', 'lookStickSize', v => v.toFixed(2), syncTouchLayout);
    bindRange('set-joy-opacity', 'val-joy-opacity', 'joyOpacity', v => v.toFixed(2), syncTouchLayout);
    bindRange('set-look-sens', 'val-look-sens', 'lookSens', v => v.toFixed(2));
    bindRange('set-aim-sens', 'val-aim-sens', 'aimSens', v => v.toFixed(2));
    bindRange('set-btn-size', 'val-btn-size', 'btnSize', v => v.toFixed(2), syncTouchLayout);
    bindRange('set-btn-opacity', 'val-btn-opacity', 'btnOpacity', v => v.toFixed(2), syncTouchLayout);
    bindRange('set-hud-scale', 'val-hud-scale', 'hudScale', v => v.toFixed(2), syncTouchLayout);
    bindRange('set-shake', 'val-shake', 'shakeScale', v => v.toFixed(2));
    bindCheck('set-invert-y', 'invertY');
    bindCheck('set-auto-sprint', 'autoSprint');
    bindCheck('set-auto-fire', 'autoFire');
    bindCheck('set-vibration', 'vibration');
    bindSelect('set-aim-mode', 'aimMode', () => this.touch && this.touch.applySettings());
    bindSelect('set-aim-assist', 'aimAssist');
    bindCheck('set-contrast', 'highContrast');
    bindCheck('set-large-text', 'largeText');
    bindCheck('set-reduce-motion', 'reduceMotion');
    bindCheck('set-subtitles', 'subtitles');
    document.getElementById('set-quality').addEventListener('change', (e) => {
      this.settings.quality = e.target.value;
      this.saveSettings();
      this.applySettings();
    });
    document.getElementById('set-perf').addEventListener('change', (e) => {
      this.settings.perfMode = e.target.checked;
      this.saveSettings();
      this.applySettings();
    });
    document.getElementById('set-daymode').addEventListener('change', (e) => {
      this.settings.dayMode = e.target.checked;
      this.saveSettings();
      this.applySettings();
    });
  }

  // =========================================================================
  // State machine
  // =========================================================================
  setState(s) {
    if (s === GameState.MENU && this.ui) { this.ui.refreshMenuBadges(); this.ui.syncDifficultyControl(); }
    const prev = this.state;
    if (prev === s) return;
    this.state = s;
    this._updateRotateOverlay();

    switch (s) {
      case GameState.MENU:
        this.ui.showScreen('menu');
        this._maybeSuggestPerf();
        break;
      case GameState.LOADING:
        this.ui.showScreen('loading');
        break;
      case GameState.PLAYING:
        this.ui.hideAll();
        this.ui.hud.classList.remove('hidden');
        break;
      case GameState.PAUSED:
        this.ui.showScreen('pause');
        document.getElementById('btn-restart-cp').style.display = this.missions.hasCheckpoint ? '' : 'none';
        break;
      case GameState.DEAD:
        break; // death screen shown by onPlayerDeath (needs cause)
      case GameState.COMPLETE:
        break; // shown by missionComplete
      case GameState.FAILED:
        break; // shown by missionFailed
      default: break;
    }
  }

  pause() {
    if (this.state !== GameState.PLAYING) return;
    this.setState(GameState.PAUSED);
    if (document.pointerLockElement) document.exitPointerLock();
    this.input.mouse0 = false; this.input.mouse2 = false;
    this.weapons.blockTriggerUntilRelease();
    this.wheelActive = false;
    this.ui.hideEqWheel();
    this.audio.suspend();
  }

  resume() {
    if (this.state !== GameState.PAUSED) return;
    this.audio.resume();
    this.setState(GameState.PLAYING);
    this._requestLock();
    // zero accumulated look deltas so the resume click doesn't jerk the view
    this.input.lookX = 0; this.input.lookY = 0;
  }

  /**
   * Opt-in Phase 1 diagnostic: load one local test GLB into the running game
   * scene, in front of the active camera. It does not alter a mission's world,
   * controls, objectives, or default startup path.
   */
  async showAssetTest(url = './assets/models/characters/fox-khronos-test-d97044e7.glb') {
    if (!this.assetPipeline || !this.scene || !this.camera || !this.renderer) {
      const error = 'The game renderer is not ready for the GLB showcase.';
      this.assetTestStatus = { status: 'failed', error };
      return { ok: false, error };
    }
    if (this.state !== GameState.PLAYING) {
      const error = 'Start an active mission before opening the GLB showcase.';
      this.assetTestStatus = { status: 'failed', error };
      return { ok: false, error };
    }

    const requestId = (this._assetTestRequestId || 0) + 1;
    this._assetTestRequestId = requestId;
    this.assetTestStatus = { status: 'loading', url, progress: null };
    try {
      const result = await this.assetPipeline.showPreview('khronos-fox-test', url, {
        targetHeight: 1.25,
        distance: 4,
        rotationY: Math.PI,
        animation: 'Survey',
        onProgress: (progress) => {
          if (this._assetTestRequestId === requestId) {
            this.assetTestStatus = { status: 'loading', url, progress };
          }
        },
      });
      if (result.cancelled) {
        const cancelled = { status: 'cancelled', url };
        if (this._assetTestRequestId === requestId) this.assetTestStatus = cancelled;
        return { ok: false, ...cancelled };
      }
      const complete = { status: 'loaded', ...result };
      if (this._assetTestRequestId === requestId) this.assetTestStatus = complete;
      return { ok: true, ...complete };
    } catch (error) {
      const message = error && error.message ? error.message : String(error);
      const failed = { status: 'failed', url, error: message };
      if (this._assetTestRequestId === requestId) this.assetTestStatus = failed;
      console.error('[asset-pipeline] controlled GLB test failed:', message);
      return { ok: false, ...failed };
    }
  }

  /** Remove the optional showcase and release its model GPU resources. */
  hideAssetTest() {
    this._assetTestRequestId = (this._assetTestRequestId || 0) + 1;
    const removed = this.assetPipeline ? this.assetPipeline.remove('khronos-fox-test') : false;
    this.assetTestStatus = { status: removed ? 'removed' : 'idle' };
    return removed;
  }

  // =========================================================================
  // Hidden development/test map entry — intentionally absent from all menus
  // and mission/progression definitions. Localhost and Arena preview hosts are
  // accepted only when the explicit query flag is present.
  // =========================================================================
  _terrainTestEntryAllowed() {
    const host = String(window.location.hostname || '').toLowerCase();
    const developmentHost = host === 'localhost' || host === '127.0.0.1' || host === '::1' || host.endsWith('.e2b.app');
    return developmentHost && new URLSearchParams(window.location.search).get('obv-test') === 'terrain';
  }

  async startTerrainTest() {
    if (!this._terrainTestEntryAllowed()) return { ok: false, reason: 'development terrain entry is disabled' };
    if (this.state !== GameState.MENU) return { ok: false, reason: 'terrain test can only start from the main menu' };
    this._terrainTestActive = true;
    try {
      await this.startMission('range');
    } catch (error) {
      this._terrainTestActive = false;
      throw error;
    }
    if (this.state !== GameState.PLAYING || this.world.map !== 'foothills_test') {
      this._terrainTestActive = false;
      return { ok: false, reason: 'terrain map did not finish building' };
    }
    this.ui.setObjective('DEVELOPMENT TERRAIN TEST', 'NEUTRAL HEIGHTFIELD · TEST ONLY · NO CAMPAIGN PROGRESSION');
    this.ui.toast('DEVELOPMENT TEST MAP', 'FOOTHILLS HEIGHTFIELD · NO CAMPAIGN PROGRESSION');
    return { ok: true, map: this.world.map, missionId: this.missions.missionId };
  }

  // =========================================================================
  // Mission lifecycle
  // =========================================================================
  async startMission(id, checkpoint = null) {
    if (this.state === GameState.LOADING) return;
    const terrainTest = id === 'range' && this._terrainTestActive && this._terrainTestEntryAllowed();
    this._terrainTestActive = terrainTest;
    const def = MISSION_DEFS[id] || (id === 'range' ? null : MISSION_DEFS.facility);
    this.setState(GameState.LOADING);
    this.ui.setLoading(0.05, 'DEPLOYING…', id);
    await raf(60);

    // tear down any previous mission
    this._teardownMission();

    this.ui.setLoading(0.15, 'GENERATING TERRAIN…', id);
    await raf();

    this.stats = { kills: 0, shots: 0, hits: 0, headshots: 0, missionTime: 0, dataSecured: false, damageTaken: 0, alarm: false, checkpointsUsed: 0, intelRun: 0, minHealth: 100, mapOpens: 0, equipCats: {}, usedVehicle: false, vehicleAbandoned: false, driveDist: 0, throwablesUsed: 0 };
    this.physics.clear();
    this.world.terminalUsed = false;

    this.ui.setLoading(0.35, def ? `CONSTRUCTING ${def.title}…` : 'BUILDING RANGE…', id);
    await raf();
    if (id !== 'range' && !this.progress.isMissionUnlocked(id)) {
      this.ui.toast('MISSION LOCKED', 'COMPLETE THE PREVIOUS OPERATION FIRST');
      this.setState(GameState.MENU);
      return;
    }
    this.world.buildByMap(terrainTest ? 'foothills_test' : def ? def.map : 'range', this.scene, this.physics);
    this.noiseMask = { rain: 0.72, snow: 0.88, dust: 0.94, fog: 1 }[this.world.weather] || 1;
    this._worldEvT = 35 + Math.random() * 45;
    this.tacmap.reset();

    this.ui.setLoading(0.6, 'DEPLOYING UNITS…', id);
    await raf();
    this.enemies.reset();
    this.enemies.group.clear();
    if (id !== 'range') {
      this.enemies.spawnInitial(id, def);
      this.enemies.spawnNPCs();
    }
    this.vehicleMode = null;
    this.vehicles.reset();
    this.vehicles.spawnFromWorld();
    this.ui.hideVehicleHUD();

    this.ui.setLoading(0.75, 'CALIBRATING WEAPONS…', id);
    await raf();
    this.weapons.reset(id === 'range');
    if (id === 'range') {
      for (const wid of WEAPON_ORDER) this.weapons.state[wid].reserve = 9999;
      this.throwables.reset({ throwable: 'vxfrag', throwableCount: 3, utility: 'medkit', utilityCount: 2 });
    } else {
      if (this.loadout.validate()) {   // invalid stored loadout → fall back to defaults
        Object.assign(this.loadout, { primary: 'vx4', secondary: 'p9', throwable: 'vxfrag', throwableCount: 2, utility: 'medkit', utilityCount: 1 });
        this.loadout.save();
      }
      const loc = this.loadout.current();
      this.weapons.applyLoadout(loc.primary, loc.secondary);
      this.throwables.reset(loc);
    }
    this.handsMode = 'gun';
    this.wheelActive = false;
    this.ui.hideEqWheel();
    this.player.reset(this.world.spawnPoint, this.world.spawnYaw);
    if (this.body && this.body.built) {
      this.body.setVisible(true);
      this.body.setThirdPerson(false);
      this.body.snug();          // avoid a one-frame lerp from the previous spawn
    }
    const diff = this.progress.difficulty;
    this.player.armor = diff.armor;
    this.player.bandageCdRate = diff.bandageCd;
    for (const ws of Object.values(this.weapons.state)) {
      if (ws.reserve > 1000) continue;
      ws.reserve = Math.max(0, Math.round(ws.reserve * diff.reserve));
    }
    this.weapons.applyFinish();
    this.particles.clear();
    this._clearGrenades();

    this.ui.setLoading(0.9, 'SYNCING OBJECTIVES…', id);
    await raf();
    if (!checkpoint && !terrainTest) MissionManager.clearStoredCheckpoint();
    this.missions.checkpointData = null;
    this.missions._wave2 = false;
    this.missions.start(id, checkpoint);
    if (this.missions.def && this.missions.def.setup) {
      try { this.missions.def.setup(this); } catch (e) { console.warn('mission setup failed', e); }
    }

    this.particles.setWeather(this.world.weather || null);
    this.audio.setWind(this.world.windLevel || 0);
    if (this.audio.ready) {
      this.audio.startAmbience(this.world.machinePositions);
      this.audio.setZone('open');
    }
    this.applySettings();

    this.ui.setLoading(1, 'INSERTION COMPLETE — CLICK TO TAKE CONTROL', id);
    await raf(350);
    this.setState(GameState.PLAYING);
    this._requestLock();
    if (id === 'range') this.ui.toast('OPERATION: BLACK VECTOR', 'WEAPONS TRAINING — FIRE AT WILL');
    else if (checkpoint) this.ui.toast('CHECKPOINT', 'RESTORED — OBJECTIVE ACTIVE');
    else this.ui.toast('OPERATION: BLACK VECTOR — ' + def.title, def.flow === 'assault' ? 'ASSAULT — YOU ARE ON FOOT' : 'NIGHT INSERTION — YOU ARE ON FOOT');
  }

  _teardownMission() {
    // The diagnostic preview is transient and never follows a player into the
    // next mission or persists in a normal gameplay scene.
    this.hideAssetTest();
    if (this.world.group) {
      this.world.dispose(this.scene);
    }
    this.enemies.reset();
    this.vehicles.reset();
    this.vehicleMode = null;
    this.throwables.clearField();
    this.handsMode = 'gun';
    this.wheelActive = false;
    this.ui.hideEqWheel();
    if (this.audio.ready && this.audio.engineStop) this.audio.engineStop();
    this.particles.clear();
    this._clearGrenades();
    this.audio.stopAmbience();
    this.physics.clear();
    this.world.group = null;
    this.world.terminalUsed = false;
  }

  /** In-place reset back to the last checkpoint (fast — no world rebuild). */
  restartFromCheckpoint() {
    const cp = this.missions.checkpointData || MissionManager.loadStoredCheckpoint();
    if (!cp) { this.startMission(this.missions.missionId || 'facility'); return; }
    if (cp.mission && cp.mission !== this.missions.missionId) {
      this.startMission(cp.mission, cp);
      return;
    }

    // reset doors to their initial closed state
    for (const d of this.world.doors) {
      d.open = false; d.t = 0; d.moving = false;
      if (!d.slideUp) d.pivot.rotation.y = d.rotY;
      else d.mesh.position.y = d.height / 2;
      d.colliderObj.enabled = true;
      const c = d._makeCollider();
      d.colliderObj.min.copy(c.min);
      d.colliderObj.max.copy(c.max);
    }
    // Reset the explicit Phase 7 prop whitelist on an in-place checkpoint retry.
    // Old checkpoint data has no destruction field, so the world state remains
    // additive and backward-compatible rather than requiring a save migration.
    if (this.world.resetDestructibles) this.world.resetDestructibles();
    // reset pickups
    for (const it of this.world.interactables) {
      if (it.reset) it.reset();
      else if (it.id !== 'terminal') it.used = false;
    }
    // reset enemies & effects
    this.enemies.reset();
    this.enemies.group.clear();
    this.enemies.spawnInitial(this._lastMission, MISSION_DEFS[this._lastMission]);
    this.enemies.spawnNPCs();
    this.vehicleMode = null;
    this.vehicles.reset();
    this.vehicles.spawnFromWorld();
    this.ui.hideVehicleHUD();
    this.particles.clear();
    this._clearGrenades();
    this.hackProgress = 0;
    this.hackTarget = null;

    this.stats.checkpointsUsed++;
    this.missions._wave2 = false;
    this.missions.checkpointData = cp;
    this.missions.start(cp.mission, cp);
    if (this.missions.def && this.missions.def.setup) {
      try { this.missions.def.setup(this); } catch (e) { console.warn('mission setup failed', e); }
    }
    this.player.restoreSnapshot(cp.player);
    if (cp.throwables) this.throwables.restoreInv(cp.throwables);
    else this.throwables.reset(this.loadout.current());
    this.throwables.clearField();
    this.handsMode = 'gun';
    this.weapons.rig.visible = true;
    this.ui.setThrowHighlight(null);

    if (this.audio.ready) {
      this.audio.resume();
      this.audio.startAmbience(this.world.machinePositions);
    }
    this.setState(GameState.PLAYING);
    this._requestLock();
    this.ui.toast('CHECKPOINT', 'RESTORED — OBJECTIVE ACTIVE');
  }

  missionComplete() {
    if (this.state !== GameState.PLAYING) return;
    this._clearVehicleMode();
    this.stats.dataSecured = this.world.terminalUsed;
    this.setState(GameState.COMPLETE);
    if (document.pointerLockElement) document.exitPointerLock();
    MissionManager.clearStoredCheckpoint();
    this.progress.save();
    this._lastMission = this.missions.missionId;
    const ctx = this.missions.missionRunContext(true);
    const result = this.progress.evaluateMission(ctx);
    this.ui.showDebrief(result, this.missions.def, ctx);
    this.audio.objectiveComplete();
  }

  missionFailed(reason) {
    if (this.state !== GameState.PLAYING) return;
    this._clearVehicleMode();
    this.progress.recordFailure(this.missions.missionId);
    this.setState(GameState.FAILED);
    if (document.pointerLockElement) document.exitPointerLock();
    this.ui.showFailed(reason, !!this.missions.checkpointData);
  }

  onPlayerDeath(cause) {
    if (this.state !== GameState.PLAYING) return;
    this._clearVehicleMode();
    this.setState(GameState.DEAD);
    if (document.pointerLockElement) document.exitPointerLock();
    this.input.mouse0 = false;
    this.weapons.rig.visible = false;
    // let the death cam play for a beat before the screen
    setTimeout(() => {
      if (this.state === GameState.DEAD) {
        this.ui.showDeath(
          cause === 'injuries' ? 'You succumbed to your injuries.' : 'You were eliminated by hostile fire.',
          !!this.missions.checkpointData
        );
      }
    }, 1400);
  }

  abortToMenu() {
    this.particles.setWeather(null);
    if (this.audio.ready) this.audio.setWind(0);
    this.setState(GameState.MENU);
    if (document.pointerLockElement) document.exitPointerLock();
    this._teardownMission();
    this._terrainTestActive = false;
    this.missions.missionId = null;
    this.missions.stage = null;
    this.audio.stopAmbience();
  }

  onAlarmRaised(force = false) {
    void force;
    this.stats.alarm = true;
  }

  // =========================================================================
  // Shared simulation hooks
  // =========================================================================
  emitNoise(pos, radius, kind, source = null, intensity = null) {
    if (radius <= 0) return;
    this.enemies.hearNoise(pos, radius * this.noiseMask, kind, source, intensity);
  }

  /** ambient world events: distant firefights, intercepted radio chatter */
  _worldEvent() {
    if (this.missions.missionId === 'range') return;
    const b = this.world.bounds || { minX: -60, maxX: 60, minZ: -60, maxZ: 60 };
    const a = Math.random() * Math.PI * 2;
    const d = 60 + Math.random() * 55;
    const px = THREE.MathUtils.clamp(this.player.pos.x + Math.cos(a) * d, b.minX + 4, b.maxX - 4);
    const pz = THREE.MathUtils.clamp(this.player.pos.z + Math.sin(a) * d, b.minZ + 4, b.maxZ - 4);
    if (Math.random() < 0.62) {
      const p = new THREE.Vector3(px, 1, pz);
      const n = 1 + Math.floor(Math.random() * 4);
      let t = 0;
      for (let i = 0; i < n; i++) { this.audio.gunshot('enemy_ar', p, { delay: t }); t += 0.12 + Math.random() * 0.35; }
    } else {
      const lines = {
        facility: 'RADIO (intercepted): "…conveyor two is jammed again — send the welder down…"',
        snow: 'RADIO (intercepted): "…relay goes dark at oh-three-hundred. Count your batteries…"',
        desert: 'RADIO (intercepted): "…sand in everything. The wadi route is hot — avoid it…"',
        urban: 'RADIO (intercepted): "…toll booths are closed. Nobody enters the district tonight…"',
        metro: 'RADIO (intercepted): "…northbound trains are suspended. Keep the civic ledger off the line…"',
        industrial: 'RADIO (intercepted): "…forge is running hot. Night shift stays clear of the hall…"',
        rural: 'RADIO (intercepted): "…livestock is spooked again. Check the fence line at dawn…"',
      };
      this.audio.radioSquelch(null);
      this.ui.radio(lines[this.world.map] || lines.facility);
    }
  }

  /** an intel document was picked up on the current map */
  onIntelPicked(map, idx, label) {
    const fresh = this.progress.recordIntel(map, idx);
    if (fresh) this.stats.intelRun++;
    this.audio.pickup(this.player.pos);
    this.ui.radio(fresh ? 'INTEL RECOVERED — ' + label : 'INTEL ALREADY IN ARCHIVE — ' + label);
    return fresh;
  }

  spawnGrenade(pos, vel, type = 'vxfrag', owner = null) {
    this.grenades.push(new Grenade(this, pos, vel, type, owner));
    const marker = this._markers.find(m => !m.visible);
    if (marker) {
      marker.visible = true;
      marker.position.set(pos.x + vel.x * 0.9, 0.05, pos.z + vel.z * 0.9);
      marker.userData.t = 0;
    }
    this.audio.impact('metal', pos, 0.5);
  }

  /** Convenience wrapper kept for compatibility — routes through the throwable system. */
  spawnThrowable(pos, vel, type, owner = null) {
    this.spawnGrenade(pos, vel, type || 'vxfrag', owner);
  }

  throwPlayerGrenade() {
    this.throwables.throwCurrent(false);
  }

  // =========================================================================
  // Hands state machine (C3): gun / throwable / utility + equipment wheel
  // =========================================================================
  equipGun() {
    if (this.handsMode === 'gun') return;
    this.weapons.blockTriggerUntilRelease();
    this.handsMode = 'gun';
    this.weapons.rig.visible = !this.vehicleMode;
    this.ui.setThrowHighlight(null);
  }

  equipThrowable(id) {
    if (this.vehicleMode) return;
    if (id) { if (!this.throwables.select(id)) { this.ui.radio('NONE LEFT'); return; } }
    else if (!this.throwables.equipped || this.throwables.count(this.throwables.equipped) <= 0) {
      if (!this.throwables.cycle('throwable')) { this.ui.radio('NO THROWABLES LEFT'); return; }
    }
    this.weapons.cancelForEquipment();
    this.input.mouse0 = false; this.input.mouse2 = false; this._mouse2Was = false;
    this.handsMode = 'throwable';
    this.weapons.rig.visible = false;
    this.stats.equipCats.throwable = true;
    this.ui.setThrowHighlight('throwable');
    this.ui.toastBrief(THROWABLE_DEFS[this.throwables.equipped].name + ' — LMB THROW · RMB SOFT TOSS · G CYCLE · 1 BACK TO GUN');
  }

  equipUtility(id) {
    if (this.vehicleMode) return;
    if (id) { if (!this.throwables.select(id)) { this.ui.radio('NONE LEFT'); return; } }
    else if (!this.throwables.utility || this.throwables.count(this.throwables.utility) <= 0) {
      if (!this.throwables.cycle('utility')) { this.ui.radio('NO UTILITY ITEMS LEFT'); return; }
    }
    this.weapons.cancelForEquipment();
    this.input.mouse0 = false; this.input.mouse2 = false; this._mouse2Was = false;
    this.handsMode = 'utility';
    this.weapons.rig.visible = false;
    this.stats.equipCats.utility = true;
    this.ui.setThrowHighlight('utility');
    const d = THROWABLE_DEFS[this.throwables.utility];
    this.ui.toastBrief(d.name + (d.kind === 'place' ? ' — LMB PLACE · RMB DETONATE' : ' — LMB USE · 1 BACK TO GUN'));
  }

  _cycleHands() {
    if (this.vehicleMode) return;
    if (this.handsMode === 'gun') this.equipThrowable();
    else if (this.handsMode === 'throwable') {
      const id = this.throwables.cycle('throwable');
      if (id) this.ui.toastBrief(THROWABLE_DEFS[id].name + ' READY');
      else this.equipGun();
    } else {
      const id = this.throwables.cycle('utility');
      if (id) this.ui.toastBrief(THROWABLE_DEFS[id].name + ' READY');
      else this.equipGun();
    }
  }

  _selectSlot(slot) {
    if (slot === 'throwable') { this.equipThrowable(); return; }
    if (slot === 'utility') { this.equipUtility(); return; }
    const id = slot === 'secondary' ? this.loadout.secondary : this.loadout.primary;
    if (!id || !this.weapons.owned.has(id)) { this.ui.radio('NOT IN LOADOUT'); return; }
    this.equipGun();
    this.weapons.select(id);
  }

  _applyWheel(sel) {
    if (!sel) return;
    if (sel.cat === 'primary') { this.loadout.primary = sel.id; this.weapons.owned.add(sel.id); this.equipGun(); this.weapons.select(sel.id); this.stats.equipCats.primary = true; }
    else if (sel.cat === 'secondary') { this.loadout.secondary = sel.id; this.weapons.owned.add(sel.id); this.equipGun(); this.weapons.select(sel.id); this.stats.equipCats.secondary = true; }
    else if (sel.cat === 'throwable') this.equipThrowable(sel.id);
    else if (sel.cat === 'utility') this.equipUtility(sel.id);
    else if (sel.cat === 'mission') this.ui.toastBrief('MISSION GEAR IS ALWAYS CARRIED');
  }

  /** LMB/RMB while holding a throwable or utility item. */
  _handsFire(dt, inp) {
    this._throwCd -= dt;
    if (inp.mouse0 && this._throwCd <= 0) {
      this._throwCd = 0.5;
      this.throwables.throwCurrent(false);
    }
    if (inp.mouse2 && !this._mouse2Was) {
      this._throwCd = Math.max(this._throwCd, 0.35);
      this.throwables.altUse();
    }
    this._mouse2Was = inp.mouse2;
  }

  _blastPointForBox(box, anchor, out) {
    if (!box || !box.min || !box.max) return out.copy(anchor);
    return out.set(
      THREE.MathUtils.clamp(anchor.x, box.min.x, box.max.x),
      THREE.MathUtils.clamp(anchor.y, box.min.y, box.max.y),
      THREE.MathUtils.clamp(anchor.z, box.min.z, box.max.z),
    );
  }

  _blastFactor(origin, target, radius, ignoreColliderId = null) {
    const distance = origin.distanceTo(target);
    if (distance >= radius) return 0;
    const transmission = this._blastTransmission(origin, target, ignoreColliderId);
    return transmission > 0 ? Math.pow(1 - distance / radius, 1.35) * transmission : 0;
  }

  /** Ray-check an explosive path. Solid cover blocks pressure; breakable glass
   * is shattered once and transmits a reduced, not full-strength, blast. */
  _blastTransmission(origin, target, ignoreColliderId = null) {
    if (!this.physics || !this.physics.raycast) return 1;
    const delta = this._blastDelta.copy(target).sub(origin);
    const distance = delta.length();
    if (distance < 0.08) return 1;
    const dir = this._blastDir.copy(delta).multiplyScalar(1 / distance);
    this._blastIgnore.clear();
    if (ignoreColliderId != null) this._blastIgnore.add(ignoreColliderId);
    let transmission = 1;
    for (let pass = 0; pass < 5; pass++) {
      const hit = this.physics.raycast(origin, dir, Math.max(0, distance - 0.035), this._blastRayOpts);
      if (!hit) return transmission;
      const c = hit.collider;
      if (c && c.tag === 'glass' && c.breakable) {
        this._breakGlassFromBlast(c, hit.point, hit.normal);
        this._blastIgnore.add(c.id);
        transmission *= 0.62;
        if (transmission < 0.12) return 0;
        continue;
      }
      return 0;
    }
    return 0;
  }

  _breakGlassFromBlast(collider, point, normal) {
    if (!collider || !collider.breakable || !this.world || !this.world.breakGlass) return false;
    this.world.breakGlass(collider);
    if (this.particles && this.particles.glassBurst) this.particles.glassBurst(point, normal || _upTmp);
    if (this.audio && this.audio.impact) this.audio.impact('glass', point, 0.9);
    return true;
  }

  explodeAt(pos, options = {}) {
    const breach = options.type === 'breach' || options.type === 'brx' || !!options.forceDoors;
    const radius = Number.isFinite(options.radius) ? options.radius : breach ? 6.4 : 7.5;
    const playerBase = breach ? 78 : 92;
    const enemyBase = breach ? 112 : 135;
    const vehicleBase = breach ? 150 : 112;
    const objectBase = breach ? 190 : 150;
    let surfacePoint = options.surfacePoint || null;
    let surfaceNormal = options.surfaceNormal || null;
    let surfaceMaterial = options.surfaceMaterial || null;

    // Find the actual nearby floor/prop surface for dust and the pooled scorch
    // decal. Airbursts remain volumetric and do not stamp a decal at y=0.
    if (!surfacePoint && this.physics && this.physics.raycast) {
      const origin = this._blastCenter.copy(pos).addScaledVector(_upTmp, 0.08);
      const maxDown = Math.min(6, Math.max(0.6, pos.y + 0.75));
      const hit = this.physics.raycast(origin, _downTmp, maxDown);
      if (hit) {
        surfacePoint = hit.point;
        surfaceNormal = hit.normal;
        surfaceMaterial = hit.collider.material || 'concrete';
      }
    }
    const fxNormal = surfaceNormal || _upTmp;
    if (this.particles) {
      if (this.particles.explosion) this.particles.explosion(pos, fxNormal, breach ? 1.0 : 1.15);
      else if (this.particles.muzzleFlash) this.particles.muzzleFlash(pos, fxNormal, true, breach ? 1 : 1.15);
      if (surfacePoint && this.particles.impact) this.particles.impact(surfacePoint, fxNormal, surfaceMaterial || 'concrete', breach ? 1.5 : 1.8);
      if (surfacePoint && this.particles.decals) this.particles.decals.spawn(surfacePoint, fxNormal, 'scorch', breach ? 1.2 : 1.5);
    }
    if (this.audio && this.audio.explosion) this.audio.explosion(pos);
    if (this.emitNoise) this.emitNoise(pos, breach ? 84 : 90, 'explosion', options.owner || options.source || null);

    // An explosive BR-X charge can force a door only if the charge has a clear
    // pressure path to that door. Ordinary fragmentation does not unlock doors.
    if (breach && this.world && this.world.doors) {
      const forceRadius = Math.min(radius, options.doorRadius || 5.6);
      for (const door of this.world.doors) {
        if (!door || !door.pos || (door.open && !door.locked)) continue;
        const angle = door.rotY || 0;
        this._blastCenter.set(
          door.pos.x + Math.cos(angle) * door.width * 0.5,
          door.pos.y + door.height * 0.5,
          door.pos.z - Math.sin(angle) * door.width * 0.5,
        );
        if (pos.distanceTo(this._blastCenter) >= forceRadius) continue;
        const transmission = this._blastTransmission(pos, this._blastCenter, door.colliderObj ? door.colliderObj.id : null);
        if (transmission > 0 && door.forceOpen) door.forceOpen(this, true);
      }
    }

    // Glass is stateful world geometry: break only panes actually reached by
    // this blast, and preserve their collision removal/debris path.
    if (this.world && this.world.glassPanes) {
      for (let i = this.world.glassPanes.length - 1; i >= 0; i--) {
        const pane = this.world.glassPanes[i];
        const c = pane && pane.collider;
        if (!c || !c.enabled || !c.breakable) continue;
        this._blastCenter.set((c.min.x + c.max.x) * 0.5, (c.min.y + c.max.y) * 0.5, (c.min.z + c.max.z) * 0.5);
        if (pos.distanceTo(this._blastCenter) >= radius * 0.92) continue;
        if (this._blastTransmission(pos, this._blastCenter, c.id) > 0) {
          const normal = this._blastDelta.copy(this._blastCenter).sub(pos).normalize();
          this._breakGlassFromBlast(c, this._blastCenter, normal);
        }
      }
    }

    let playerFactor = 0;
    const playerBox = this.player && this.player.box;
    if (this.player && this.player.alive) {
      this._blastPointForBox(playerBox, pos, this._blastPoint);
      playerFactor = this._blastFactor(pos, this._blastPoint, radius);
      if (playerBox) {
        const p = this.player.pos;
        this._blastPoint2.set(
          THREE.MathUtils.clamp(p.x, playerBox.min.x, playerBox.max.x),
          THREE.MathUtils.clamp(p.y + 1.02, playerBox.min.y, playerBox.max.y),
          THREE.MathUtils.clamp(p.z, playerBox.min.z, playerBox.max.z),
        );
        playerFactor = Math.max(playerFactor, this._blastFactor(pos, this._blastPoint2, radius));
        this._blastPoint3.set(
          THREE.MathUtils.clamp(p.x, playerBox.min.x, playerBox.max.x),
          THREE.MathUtils.clamp(p.y + 1.55, playerBox.min.y, playerBox.max.y),
          THREE.MathUtils.clamp(p.z, playerBox.min.z, playerBox.max.z),
        );
        playerFactor = Math.max(playerFactor, this._blastFactor(pos, this._blastPoint3, radius));
      }
      if (playerFactor > 0.005) {
        this.applyDamageToPlayer('torso', playerBase * playerFactor, pos.clone());
        if (this.player.addSuppress) this.player.addSuppress(Math.min(0.9, 0.9 * playerFactor));
      }
    }
    const playerVehicleDamaged = !!(this.vehicleMode && playerFactor > 0.005);

    // Route all soldier damage through EnemyManager.damage so armor, hit state,
    // morale, death/corpse handling and mission kill counts remain authoritative.
    if (this.enemies && this.enemies.list) {
      for (const enemy of this.enemies.list) {
        if (!enemy.alive) continue;
        const box = enemy.box;
        this._blastPointForBox(box, pos, this._blastPoint);
        let factor = this._blastFactor(pos, this._blastPoint, radius);
        if (box) {
          this._blastPoint2.set(
            THREE.MathUtils.clamp(enemy.pos.x, box.min.x, box.max.x),
            THREE.MathUtils.clamp(enemy.pos.y + 0.98, box.min.y, box.max.y),
            THREE.MathUtils.clamp(enemy.pos.z, box.min.z, box.max.z),
          );
          factor = Math.max(factor, this._blastFactor(pos, this._blastPoint2, radius));
          this._blastPoint3.set(
            THREE.MathUtils.clamp(enemy.pos.x, box.min.x, box.max.x),
            THREE.MathUtils.clamp(enemy.pos.y + 1.58, box.min.y, box.max.y),
            THREE.MathUtils.clamp(enemy.pos.z, box.min.z, box.max.z),
          );
          factor = Math.max(factor, this._blastFactor(pos, this._blastPoint3, radius));
        }
        if (factor > 0.005) {
          this._blastDir.copy(enemy.pos).sub(pos).setY(0).normalize();
          this.enemies.damage(enemy, 'torso', enemyBase * factor, pos.clone(), this._blastDir);
        }
      }
    }

    // Vehicles use their existing health/state/effects path. When the player is
    // in a vehicle, applyDamageToPlayer already routes the exposed blast to it;
    // skip that same vehicle here to avoid double damage from one detonation.
    if (this.vehicles && this.vehicles.list) {
      for (const vehicle of this.vehicles.list) {
        if (!vehicle || vehicle.hp <= 0) continue;
        const box = vehicle.box;
        this._blastPointForBox(box, pos, this._blastPoint);
        let factor = this._blastFactor(pos, this._blastPoint, radius);
        if (box) {
          this._blastPoint2.set(
            THREE.MathUtils.clamp(vehicle.pos.x, box.min.x, box.max.x),
            THREE.MathUtils.clamp(vehicle.pos.y + (vehicle.def ? vehicle.def.h * 0.55 : 1), box.min.y, box.max.y),
            THREE.MathUtils.clamp(vehicle.pos.z, box.min.z, box.max.z),
          );
          factor = Math.max(factor, this._blastFactor(pos, this._blastPoint2, radius));
        }
        if (factor <= 0.005) continue;
        if (vehicle === this.vehicleMode && playerVehicleDamaged) continue;
        vehicle.damage(vehicleBase * factor, this, this._blastPoint.clone(), 'body');
      }
    }

    // Only a few authored industrial props are eligible. Their own collider is
    // excluded from the visibility ray; all other world cover remains intact.
    if (this.world && this.world.destructibles && this.world.damageDestructible) {
      for (const item of this.world.destructibles) {
        if (!item || item.destroyed || !item.collider) continue;
        this._blastPointForBox(item.collider, pos, this._blastPoint);
        const factor = this._blastFactor(pos, this._blastPoint, radius, item.collider.id);
        if (factor <= 0.005) continue;
        const incoming = this._blastDelta.copy(item.pos).sub(pos).normalize();
        this.world.damageDestructible(item, objectBase * factor, this, this._blastPoint, incoming);
      }
    }

    const playerDistance = this.player ? pos.distanceTo(this.player.pos) : radius;
    if (playerDistance < 16 && this.addShake) {
      const coverScale = playerFactor > 0 ? Math.max(0.18, playerFactor) : 0.18;
      this.addShake(Math.min(0.9, 0.85 * (1 - playerDistance / 16) * coverScale));
    }
  }

  _clearGrenades() {
    for (const gr of this.grenades) gr.dispose();
    this.grenades.length = 0;
    for (const m of this._markers) { m.visible = false; m.material.opacity = 0; }
    this.suppress = 0;
  }

  addShake(amount) {
    this.shake = Math.min(1, this.shake + amount * (this.settings.shakeScale != null ? this.settings.shakeScale : 1));
  }

  // =========================================================================
  // Vehicles (C2)
  // =========================================================================
  enterVehicle(v) {
    if (this.state !== GameState.PLAYING || this.vehicleMode || !v.drivable) return false;
    if (v.isHelicopter && (v.pos.y > 1.25 || !v.landed && v.pos.y > 0.5)) return false;
    if (v.driver === 'ai' && Math.abs(v.speed) > 2.5) return false;
    if (this.touch && this.touch.resetForVehicleTransition) this.touch.resetForVehicleTransition();
    if (v.driver === 'ai') { v.driver = null; v.aiMode = 'parked'; } // commandeered, route no longer drives
    if (this.vehicles && this.vehicles._safeExit(v, this._tmpV1)) v._lastSafeExit.copy(this._tmpV1);
    else v._lastSafeExit.copy(this.player.pos);
    v.openForEntry(this.player.pos);
    v.entryT = v.entryDuration;
    v.engineStarted = true;
    v.firstPerson = false;
    v.cameraYaw = 0;
    v.cameraPitch = v.isHelicopter ? 0.16 : 0.19;
    v.hoverAltitude = null;
    v.occupants = 1;
    this.vehicleMode = v;
    v.driver = 'player';
    this.stats.usedVehicle = true;
    this.stats.equipCats.vehicle = true;
    this.weapons.cancelForEquipment();
    this.input.mouse0 = false; this.input.mouse2 = false; this._mouse2Was = false;
    this.input._touchVehicleCollective = 0; this.input._touchVehicleHover = false;
    this.input._hoverKey = false;
    this.input.vehicleCollective = 0; this.input.vehicleHover = false;
    this.weapons.rig.visible = false;
    // Camera eases into the seat/chase orbit; the shared operator rig moves to
    // the selected driver seat during the short, door-animated entry sequence.
    this.body.setThirdPerson(!v.firstPerson);
    this.body.setVisible(!v.firstPerson);
    this.ui.showVehicleHUD(v);
    const controls = v.isHelicopter
      ? 'W/S forward · A/D yaw · SPACE climb · SHIFT descend · V hover · C camera · F exit'
      : `W/S throttle · A/D steer · SPACE handbrake · ${v.lowRangeCapable ? 'SHIFT low-range 4WD · ' : ''}T horn · C camera · F exit`;
    this.ui.toast('VEHICLE ACQUIRED', v.def.name + ' — ' + controls);
    this.emitNoise(v.pos, v.isHelicopter ? 22 : 16, v.isHelicopter ? 'rotor' : 'machine', v);
    return true;
  }

  exitVehicle(forced = false) {
    const v = this.vehicleMode;
    if (!v) return false;
    const chosen = this._tmpV1;
    let safe = this.vehicles && this.vehicles._safeExit(v, chosen);
    if (!safe && forced) {
      const last = v._lastSafeExit;
      if (last && last.distanceToSquared(v.pos) < 11 * 11) { chosen.copy(last); safe = true; }
    }
    if (!safe) {
      if (!forced) this.ui.toastBrief(v.isHelicopter ? 'LAND AND STABILIZE BEFORE EXITING' : 'NO CLEAR EGRESS — MOVE THE VEHICLE');
      return false;
    }
    if (this.touch && this.touch.resetForVehicleTransition) this.touch.resetForVehicleTransition();
    v.setDoor(true, v.entryDoorSide);
    v._exitDoorTimer = 0.52;
    if (v.driver === 'player') v.driver = null;
    if (!forced && this.missions.isDriveStepActive) this.stats.vehicleAbandoned = true;
    this.vehicleMode = null;
    this.input._touchVehicleCollective = 0; this.input._touchVehicleHover = false;
    this.input.vehicleCollective = 0; this.input.vehicleHover = false; this.input._hoverKey = false;
    if (!this.input._spaceKeyHeld) this.input.spaceHeld = false;
    this.player.pos.copy(chosen);
    this.player.vel.set(0, 0, 0);
    this.player.yaw = v.heading;
    this.weapons.rig.visible = true;
    this.body.setThirdPerson(false);
    this.body.setVisible(true);
    this.ui.hideVehicleHUD();
    if (forced) this.ui.toast('VEHICLE LOST', 'CONTINUE ON FOOT');
    return true;
  }

  /** Clear vehicle state without side effects (death / failure / completion). */
  _clearVehicleMode() {
    if (!this.vehicleMode) return;
    if (this.touch && this.touch.resetForVehicleTransition) this.touch.resetForVehicleTransition();
    if (this.vehicleMode.driver === 'player') this.vehicleMode.driver = null;
    this.vehicleMode = null;
    this.input._touchVehicleCollective = 0; this.input._touchVehicleHover = false;
    this.input.vehicleCollective = 0; this.input.vehicleHover = false; this.input._hoverKey = false;
    if (!this.input._spaceKeyHeld) this.input.spaceHeld = false;
    this.weapons.rig.visible = true;
    this.body.setThirdPerson(false);
    this.ui.hideVehicleHUD();
    if (this.audio.ready && this.audio.engineStop) this.audio.engineStop();
    if (this.audio.ready && this.audio.rotorStop) this.audio.rotorStop();
  }

  /** Central damage gate: while driving, most incoming damage goes to the vehicle. */
  applyDamageToPlayer(zone, amount, fromPos) {
    const v = this.vehicleMode;
    if (v && v.drivable) {
      let impact = null;
      if (fromPos) {
        const dir = this._tmpV2.copy(this.player.pos).sub(fromPos);
        const dist = dir.length();
        if (dist > 0.001) {
          dir.divideScalar(dist);
          const hit = v.visibleHit(fromPos, dir, dist + 5);
          impact = hit ? this._tmpV1.copy(hit.point) : v.pos;
        }
      }
      v.damage(amount * 1.6, this, impact);
      this.player.damage(zone, amount * 0.12, fromPos);   // small shock bleed-through
      return;
    }
    this.player.damage(zone, amount, fromPos);
  }

  onWorldImpact(point, normal, material, energy) {
    this.particles.impact(point, normal, material, energy);
    const d = point.distanceTo(this.player.pos);
    if (d < 14) this.addShake(0.22 * energy * (1 - d / 14));
    if (material !== 'glass') this.particles.decals.spawn(point, normal, 'hole', 0.1 + energy * 0.05);
    this.audio.impact(material, point, energy);
    if (material === 'metal' && energy > 1) this.emitNoise(point, 8, 'impact');
  }

  // =========================================================================
  // Interaction (doors, terminal, pickups)
  // =========================================================================
  _updateInteraction(dt) {
    const inp = this.input;
    const cam = this.camera;
    cam.getWorldDirection(this._tmpV1);
    const it = this.world.findInteractable(cam.position, this._tmpV1, 2.6);

    this.interactTarget = it || null;
    if (!it || it.hold <= 0) {
      // instant interactions on key press edge
      if (this.hackTarget && (!it || it !== this.hackTarget)) {
        this.hackProgress = Math.max(0, this.hackProgress - dt * 2);
        if (this.hackProgress <= 0.001) this.hackTarget = null;
      }
      if (it && inp.interactPressed) {
        inp.interactPressed = false;
        const result = it.action(this);
        if (result !== false && !it.reusable && it.hold <= 0 && !it.id.startsWith('door')) it.used = true;
      }
      this.ui.setInteract(it ? (it.getPrompt ? it.getPrompt() : it.prompt) : null);
      if (!this.hackTarget) this.ui.setHackProgress(null);
      return;
    }

    // hold interaction (terminal / resupply)
    this.ui.setInteract(`HOLD [F] — ${it.getPrompt ? it.getPrompt() : it.prompt}`);
    this.hackTarget = it;
    if (inp.interactHeld) {
      this.hackProgress += dt / it.hold;
      if (this.hackProgress >= 1) {
        this.hackProgress = 0;
        this.hackTarget = null;
        it.action(this);
        if (!it.reusable) it.used = true;
        this.ui.setHackProgress(null);
        return;
      }
      if (Math.random() < dt * 6) this.audio.terminalBeep(it.pos);
    } else {
      this.hackProgress = Math.max(0, this.hackProgress - dt * 0.8);
    }
    this.ui.setHackProgress(this.hackProgress, it.id === 'terminal' ? 'DOWNLOADING TARGET DATA…' : 'RESUPPLYING…');
  }

  // =========================================================================
  // Main loop
  // =========================================================================
  _loop(nowMs) {
    requestAnimationFrame(this._loop);
    let dt = (nowMs - this._lastT) / 1000;
    this._lastT = nowMs;
    if (!isFinite(dt) || dt <= 0) dt = 0.016;
    dt = Math.min(dt, 0.05); // clamp after tab-outs; simulation stays stable

    if (this.touch) this.touch.update(dt);

    const st = this.state;
    if (st === GameState.PLAYING) {
      this._pollInput();
      if (this.input.mapPressed) { this.input.mapPressed = false; this.tacmap.toggle(); }
      if (this.tacmap.open) {
        // partial pause: discard gameplay edge inputs so map interaction never
        // queues a delayed reload, weapon swap or fire-mode change.
        this.input.lookX = 0; this.input.lookY = 0;
        this.input.jumpPressed = false; this.input.interactPressed = false;
        this.input.reloadPressed = false; this.input.fireModePressed = false;
        this.input.selectWeapon = null; this.input.grenadePressed = false;
        this.input.mouse0 = false; this.input.mouse2 = false;
        this.weapons.blockTriggerUntilRelease();
        this.ui.updateHUD(dt);
        this.renderer.render(this.scene, this.camera);
        return;
      }
      this.time += dt;
      this.stats.missionTime += dt;
      if (!this._terrainTestActive) this.progress.tick(dt);
      if (this.player.health < this.stats.minHealth) this.stats.minHealth = this.player.health;

      const inp = this.input;

      // weapon / hands commands (edge-triggered)
      if (inp.reloadPressed) {
        inp.reloadPressed = false;
        if (this.handsMode !== 'gun') this.equipGun();
        else this.weapons.startReload();
      }
      if (inp.fireModePressed) {
        inp.fireModePressed = false;
        if (!this.vehicleMode && this.handsMode === 'gun') this.weapons.cycleFireMode();
      }
      if (inp.selectWeapon) { const slot = inp.selectWeapon; inp.selectWeapon = null; this._selectSlot(slot); }

      if (this.vehicleMode) {
        // edge inputs only — simulation happens in vehicles.update() below
        const v = this.vehicleMode;
        if (inp.camPressed) {
          inp.camPressed = false; v.firstPerson = !v.firstPerson;
          this.ui.toastBrief(v.firstPerson ? 'DRIVER CAMERA' : 'CHASE CAMERA');
          this.body.setThirdPerson(!v.firstPerson);
          this.body.setVisible(!v.firstPerson);
        }
        if (inp.interactPressed) { inp.interactPressed = false; this.exitVehicle(); }
      } else {
        this.player.update(dt, inp);
        if (this.handsMode === 'gun') {
          this.weapons.tryFire(this.time, inp.mouse0);
          this.weapons.update(dt, this.time, this.player);
          this._mouse2Was = inp.mouse2;
        } else {
          this._handsFire(dt, inp);
        }
      }
      if (this.shake > 0.001) {
        const s = this.shake;
        this.camera.rotation.x += (Math.random() - 0.5) * 0.028 * s;
        this.camera.rotation.y += (Math.random() - 0.5) * 0.028 * s;
        this.camera.rotation.z += (Math.random() - 0.5) * 0.02 * s;
        this.shake *= Math.exp(-6 * dt);
      } else this.shake = 0;
      this.enemies.update(dt);
      this.missions.update(dt);
      this._worldEvT -= dt;
      if (this._worldEvT <= 0) {
        this._worldEvT = 55 + Math.random() * 75;
        this._worldEvent();
      }
      // equipment wheel (hold Q): virtual cursor from mouse deltas, resolve on release
      if (inp.wheelHeld && !this.wheelActive && !this.vehicleMode && !this.tacmap.open) {
        this.wheelActive = true;
        this.wheelX = 0; this.wheelY = 0;
        this.ui.showEqWheel(this);
      }
      if (this.wheelActive) {
        if (inp.wheelHeld) {
          this.wheelX = THREE.MathUtils.clamp(this.wheelX + inp.lookX * 0.55, -180, 180);
          this.wheelY = THREE.MathUtils.clamp(this.wheelY - inp.lookY * 0.55, -180, 180);
          this.ui.moveWheelCursor(this.wheelX, this.wheelY);
          inp.lookX = 0; inp.lookY = 0;
        } else {
          this.wheelActive = false;
          const sel = this.ui.resolveWheel(this.wheelX, this.wheelY);
          this.ui.hideEqWheel();
          this._applyWheel(sel);
        }
      }

      // interaction while driving: the contextual action IS exiting (F / touch INTERACT)
      if (this.vehicleMode) {
        this.interactTarget = null;
        this.ui.setInteract('EXIT VEHICLE');
        if (this.hackTarget) { this.hackTarget = null; this.hackProgress = 0; this.ui.setHackProgress(null); }
      } else {
        this._updateInteraction(dt);
      }

      // consumed once per frame
      inp.lookX = 0; inp.lookY = 0;
      inp.jumpPressed = false;
      inp.interactPressed = false;
      inp.camPressed = false;

      this.world.update(dt, this);
      this.vehicles.update(dt);
      this.throwables.update(dt);
      const vm = this.vehicleMode;
      if (vm) {
        // the player entity rides the vehicle so triggers/missions/AI target it
        this.player.pos.copy(vm.pos);
        this.player.yaw = vm.heading;
        this.player.vel.set(0, 0, 0);
        vm.updateCamera(dt, this);
        this.ui.updateVehicleHUD(vm);
        this.stats.driveDist += Math.abs(vm.speed) * dt;
        if (this.shake > 0.001) {
          this.camera.rotation.x += (Math.random() - 0.5) * 0.028 * this.shake;
          this.camera.rotation.y += (Math.random() - 0.5) * 0.028 * this.shake;
          this.camera.rotation.z += (Math.random() - 0.5) * 0.02 * this.shake;
        }
        // engine noise attracts attention
        vm._noiseT = (vm._noiseT || 0) - dt;
        if (vm._noiseT <= 0 && Math.abs(vm.speed) > 1.5) {
          vm._noiseT = 0.5;
          this.emitNoise(vm.pos, 12 + Math.abs(vm.speed) * 0.9, 'machine');
        }
      }
      if (this.input.grenadePressed) { this.input.grenadePressed = false; this._cycleHands(); }
      this.tacmap.update(dt);
      for (let i = this.grenades.length - 1; i >= 0; i--) {
        const gr = this.grenades[i];
        gr.update(dt);
        if (gr.done) { this.throwables.detonate(gr.type, gr.pos, gr); gr.dispose(); this.grenades.splice(i, 1); }
      }
      for (const m of this._markers) {
        if (!m.visible) continue;
        m.userData.t += dt;
        m.material.opacity = 0.35 + 0.3 * Math.sin(m.userData.t * 10);
        if (m.userData.t > 2.7) { m.visible = false; m.material.opacity = 0; }
      }
      this.suppress *= Math.exp(-0.85 * dt);
      if (this.suppress < 0.01) this.suppress = 0;
      this.audio.setSuppression(this.suppress);
      this.ui.setPinned(this.suppress > 0.5);
      this.particles.update(dt, this);

      // visible operator body: the same rig in first and third person
      if (this.body && this.body.built) {
        const bodyOn = !(this.vehicleMode && this.vehicleMode.firstPerson);
        if (this._bodyOn !== bodyOn) { this._bodyOn = bodyOn; this.body.setVisible(bodyOn); }
        if (bodyOn) {
          if (this.vehicleMode) this.body.updateVehicle(dt, this.player, this.vehicleMode);
          else this.body.update(dt, this.player);
        }
      }

      // audio listener + zone
      this._zoneT -= dt;
      if (this._zoneT <= 0) {
        this._zoneT = 0.5;
        this.audio.setZone(this.world.getAudioZone(this.player.pos));
      }
      this.audio.update(this.camera, this.time, this._losFn);

      this.ui.updateHUD(dt);
      if (this.assetPipeline) this.assetPipeline.update(dt);
      this.renderer.render(this.scene, this.camera);
    } else if (st === GameState.PAUSED || st === GameState.DEAD || st === GameState.COMPLETE || st === GameState.FAILED) {
      // keep rendering the frozen world behind the panel; death cam keeps animating
      if (st === GameState.DEAD) {
        this.player.update(dt, this.input);
        this.particles.update(dt, this);
        this.world.update(dt, this);
        this.enemies.update(dt);
        // the death camera sinks to the ground — hide the rig so it cannot clip
        if (this.body && this.body.built) this.body.setVisible(false);
      }
      this.renderer.render(this.scene, this.camera);
    } else if (st === GameState.LOADING) {
      this.renderer.render(this.scene, this.camera);
    }
    // MENU / BOOT: nothing rendered (opaque menu covers the viewport)
  }
}

function raf(delay = 0) {
  return new Promise(res => {
    if (delay > 0) setTimeout(() => requestAnimationFrame(() => res()), delay);
    else requestAnimationFrame(() => res());
  });
}

const _upTmp = new THREE.Vector3(0, 1, 0);
const _downTmp = new THREE.Vector3(0, -1, 0);
