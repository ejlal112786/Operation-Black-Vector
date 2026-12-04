/**
 * weapons.js
 * Original fictional weapons with independent handling characteristics and a
 * proper shot simulation pipeline:
 *
 *   input → weapon state → firing state → hitscan / projectile simulation
 *         → collision (world + entities) → material interaction → damage
 *
 *  VX-4  — 5.56-class assault rifle, full-auto, hitscan with tracer
 *  MR-7  — marksman rifle, semi-auto, simulated projectile travel + drop
 *  P9    — compact sidearm, semi-auto, hitscan
 *
 * View models are built from shared original primitives and depth-tested so
 * they remain correctly occluded; they animate procedurally (idle breathing,
 * sway, bob, recoil springs, reload keyframes, ADS transitions).
 * Weapon behaviour here is stylised game simulation, not a model of any
 * real-world firearm.
 */
import * as THREE from 'three';
import { rayAABBLocal } from './physics.js';
import { roundedBoxGeometry } from './geometry.js';

const DEG = Math.PI / 180;
const VM_HAND_MATS = {
  glove: new THREE.MeshStandardMaterial({ color: 0x222722, roughness: 0.94, metalness: 0.01, depthTest: true }),
  seam: new THREE.MeshStandardMaterial({ color: 0x394036, roughness: 0.96, metalness: 0.01, depthTest: true }),
  sleeve: new THREE.MeshStandardMaterial({ color: 0x394136, roughness: 0.96, metalness: 0.01, depthTest: true }),
  cuff: new THREE.MeshStandardMaterial({ color: 0x282e29, roughness: 0.92, metalness: 0.02, depthTest: true }),
};
const VM_CYLINDERS = new Map();
const VM_CAPSULES = new Map();
const VM_SPHERE = new THREE.SphereGeometry(1, 10, 8);
const VM_UP = new THREE.Vector3(0, 1, 0);
const VM_DIR = new THREE.Vector3();
const VM_MID = new THREE.Vector3();

export const WEAPON_DEFS = {
  vx4: {
    id: 'vx4', slot: 1, name: 'VX-4', klass: 'ASSAULT RIFLE',
    auto: true, rpm: 660,
    fireModes: ['semi', 'auto'], defaultFireMode: 'auto', burstCount: 3,
    penetration: 0.48, muzzleScale: 0.72,
    magSize: 30, startReserve: 150, reserveMax: 210,
    damage: 26,
    zoneMult: { head: 3.2, torso: 1.0, arms: 0.72, legs: 0.62 },
    falloff: { near: 35, far: 110, min: 0.55 },
    projectile: false,
    spread: { hip: 1.15 * DEG, hipMove: 2.6 * DEG, ads: 0.09 * DEG, adsMove: 0.5 * DEG, bloomPerShot: 0.16 * DEG, bloomMax: 1.7 * DEG, bloomRecover: 2.6 * DEG },
    recoil: { pitch: 0.62 * DEG, yaw: 0.24 * DEG, kickZ: 0.055, kickPitch: 3.2 * DEG, recover: 9 },
    adsTime: 0.26, adsFov: 55, sightY: 0.055,
    reload: { tactical: 2.3, dry: 3.0 },
    noiseRadius: 55,
    sound: 'vx4',
    handling: 1.0, // how much movement slows while equipped
    weight: 5.0,
  },
  mr7: {
    id: 'mr7', slot: 2, name: 'MR-7', klass: 'MARKSMAN RIFLE',
    auto: false, rpm: 150, // mechanical cyclic limit; semi delay below
    fireModes: ['semi'], defaultFireMode: 'semi',
    semiDelay: 0.5, penetration: 0.64, muzzleScale: 0.9,
    magSize: 10, startReserve: 40, reserveMax: 60,
    damage: 78,
    zoneMult: { head: 2.6, torso: 1.0, arms: 0.8, legs: 0.7 },
    falloff: { near: 90, far: 300, min: 0.7 },
    projectile: true, projSpeed: 260, projGravity: 9.81, projLife: 2.2,
    spread: { hip: 2.2 * DEG, hipMove: 4.0 * DEG, ads: 0.015 * DEG, adsMove: 0.25 * DEG, bloomPerShot: 0.9 * DEG, bloomMax: 3 * DEG, bloomRecover: 1.6 * DEG },
    recoil: { pitch: 2.1 * DEG, yaw: 0.5 * DEG, kickZ: 0.13, kickPitch: 9 * DEG, recover: 4.5 },
    adsTime: 0.42, adsFov: 34, sightY: 0.075,
    reload: { tactical: 3.1, dry: 3.8 },
    noiseRadius: 85,
    sound: 'mr7',
    handling: 0.82,
    weight: 6.0,
    shake: 0.1,
  },
  p9: {
    id: 'p9', slot: 3, name: 'PX-9', klass: 'SIDEARM',
    auto: false, rpm: 400,
    fireModes: ['semi'], defaultFireMode: 'semi',
    semiDelay: 0.13, penetration: 0.2, muzzleScale: 0.58,
    magSize: 15, startReserve: 60, reserveMax: 105,
    damage: 24,
    zoneMult: { head: 3.0, torso: 1.0, arms: 0.75, legs: 0.65 },
    falloff: { near: 18, far: 60, min: 0.5 },
    projectile: false,
    spread: { hip: 1.3 * DEG, hipMove: 2.8 * DEG, ads: 0.16 * DEG, adsMove: 0.7 * DEG, bloomPerShot: 0.3 * DEG, bloomMax: 2.2 * DEG, bloomRecover: 3.4 * DEG },
    recoil: { pitch: 0.95 * DEG, yaw: 0.4 * DEG, kickZ: 0.07, kickPitch: 5.5 * DEG, recover: 11 },
    adsTime: 0.17, adsFov: 62, sightY: 0.048,
    reload: { tactical: 1.7, dry: 2.2 },
    noiseRadius: 34,
    sound: 'p9',
    handling: 1.15,
    weight: 1.5,
  },

  // ---- C3 arsenal: fictional designs, gameplay-first identities ----
  st12: {
    id: 'st12', slot: 1, name: 'ST-12', klass: 'SHOTGUN',
    auto: false, rpm: 180, semiDelay: 0.36,
    fireModes: ['semi'], defaultFireMode: 'semi', reloadStyle: 'shell',
    magSize: 8, startReserve: 32, reserveMax: 56,
    damage: 10, pellets: 9, pelletRange: 48,
    zoneMult: { head: 1.65, torso: 1.0, arms: 0.8, legs: 0.7 },
    falloff: { near: 8, far: 34, min: 0.18 },
    projectile: false, penetration: 0.16, muzzleScale: 1.12, casingSize: 0.027,
    spread: { hip: 3.1 * DEG, hipMove: 4.2 * DEG, ads: 1.35 * DEG, adsMove: 2.2 * DEG, bloomPerShot: 0.72 * DEG, bloomMax: 4.2 * DEG, bloomRecover: 2.6 * DEG },
    recoil: { pitch: 2.2 * DEG, yaw: 0.55 * DEG, kickZ: 0.15, kickPitch: 10 * DEG, recover: 5.2 },
    adsTime: 0.31, adsFov: 56, sightY: 0.062,
    reload: { tactical: 0.42, dry: 0.55, shellStep: 0.48 },
    noiseRadius: 52,
    sound: 'st12',
    handling: 0.92,
    weight: 4.2,
    vmTint: 0x3a3f45,
  },
  vekp: {
    id: 'vekp', slot: 1, name: 'VEKTOR P', klass: 'SMG',
    auto: true, rpm: 920,
    fireModes: ['semi', 'burst', 'auto'], defaultFireMode: 'auto', burstCount: 3,
    magSize: 30, startReserve: 150, reserveMax: 210,
    damage: 17,
    zoneMult: { head: 2.8, torso: 1.0, arms: 0.72, legs: 0.6 },
    falloff: { near: 16, far: 52, min: 0.42 },
    projectile: false, penetration: 0.28, muzzleScale: 0.56,
    spread: { hip: 1.95 * DEG, hipMove: 3.4 * DEG, ads: 0.28 * DEG, adsMove: 0.95 * DEG, bloomPerShot: 0.3 * DEG, bloomMax: 3.1 * DEG, bloomRecover: 4.0 * DEG },
    recoil: { pitch: 0.58 * DEG, yaw: 0.34 * DEG, kickZ: 0.052, kickPitch: 3.8 * DEG, recover: 11 },
    adsTime: 0.18, adsFov: 61, sightY: 0.05,
    reload: { tactical: 1.85, dry: 2.35 },
    noiseRadius: 36,
    sound: 'vekp',
    handling: 1.22,
    weight: 3.1,
    vmTint: 0x2c2f34,
  },
  vx12: {
    id: 'vx12', slot: 1, name: 'VX-12 BREACHER', klass: 'SHOTGUN',
    auto: false, rpm: 70, semiDelay: 0.85,
    fireModes: ['semi'], defaultFireMode: 'semi', reloadStyle: 'shell',
    magSize: 6, startReserve: 24, reserveMax: 42,
    damage: 13, pellets: 8, pelletRange: 55,
    zoneMult: { head: 2.4, torso: 1.0, arms: 0.8, legs: 0.7 },
    falloff: { near: 9, far: 30, min: 0.12 },
    projectile: false, penetration: 0.2, muzzleScale: 1.25, casingSize: 0.029,
    spread: { hip: 3.4 * DEG, hipMove: 4.4 * DEG, ads: 1.7 * DEG, adsMove: 2.4 * DEG, bloomPerShot: 1.4 * DEG, bloomMax: 4 * DEG, bloomRecover: 2.2 * DEG },
    recoil: { pitch: 3.1 * DEG, yaw: 0.7 * DEG, kickZ: 0.19, kickPitch: 12 * DEG, recover: 4 },
    adsTime: 0.34, adsFov: 56, sightY: 0.062,
    reload: { tactical: 4.4, dry: 5.2 },
    noiseRadius: 62,
    sound: 'vx12',
    handling: 0.9,
    weight: 6.5,
    shake: 0.12,
    vmTint: 0x33302a,
  },
  mpx5: {
    id: 'mpx5', slot: 1, name: 'MPX-5', klass: 'SMG',
    auto: true, rpm: 850,
    fireModes: ['semi', 'auto'], defaultFireMode: 'auto', burstCount: 3,
    magSize: 30, startReserve: 150, reserveMax: 210,
    damage: 19,
    zoneMult: { head: 3.0, torso: 1.0, arms: 0.72, legs: 0.6 },
    falloff: { near: 22, far: 70, min: 0.45 },
    projectile: false, penetration: 0.25, muzzleScale: 0.58,
    spread: { hip: 1.5 * DEG, hipMove: 2.7 * DEG, ads: 0.22 * DEG, adsMove: 0.85 * DEG, bloomPerShot: 0.15 * DEG, bloomMax: 1.9 * DEG, bloomRecover: 3.0 * DEG },
    recoil: { pitch: 0.45 * DEG, yaw: 0.26 * DEG, kickZ: 0.042, kickPitch: 2.9 * DEG, recover: 12 },
    adsTime: 0.19, adsFov: 60, sightY: 0.052,
    reload: { tactical: 1.9, dry: 2.5 },
    noiseRadius: 42,
    sound: 'mpx5',
    handling: 1.25,
    weight: 3.5,
    vmTint: 0x26292e,
  },
  cr9: {
    id: 'cr9', slot: 1, name: 'CR-9', klass: 'ASSAULT RIFLE',
    auto: true, rpm: 700,
    fireModes: ['semi', 'burst', 'auto'], defaultFireMode: 'auto', burstCount: 3,
    magSize: 25, startReserve: 125, reserveMax: 175,
    damage: 23,
    zoneMult: { head: 3.0, torso: 1.0, arms: 0.72, legs: 0.62 },
    falloff: { near: 26, far: 80, min: 0.5 },
    projectile: false, penetration: 0.5, muzzleScale: 0.68,
    spread: { hip: 1.2 * DEG, hipMove: 2.3 * DEG, ads: 0.11 * DEG, adsMove: 0.6 * DEG, bloomPerShot: 0.11 * DEG, bloomMax: 1.4 * DEG, bloomRecover: 3.2 * DEG },
    recoil: { pitch: 0.38 * DEG, yaw: 0.16 * DEG, kickZ: 0.038, kickPitch: 2.4 * DEG, recover: 13 },
    adsTime: 0.23, adsFov: 58, sightY: 0.052,
    reload: { tactical: 2.1, dry: 2.7 },
    noiseRadius: 44,
    sound: 'cr9',
    handling: 1.1,
    weight: 4.0,
    vmTint: 0x2e3238,
  },
  rk4: {
    id: 'rk4', slot: 1, name: 'RK-4 LANCER', klass: 'ASSAULT RIFLE',
    auto: false, rpm: 600,
    fireModes: ['semi', 'burst'], defaultFireMode: 'burst', burstCount: 3,
    magSize: 25, startReserve: 125, reserveMax: 175,
    damage: 34,
    zoneMult: { head: 3.1, torso: 1.0, arms: 0.72, legs: 0.62 },
    falloff: { near: 40, far: 120, min: 0.6 },
    projectile: false,
    spread: { hip: 1.3 * DEG, hipMove: 2.8 * DEG, ads: 0.1 * DEG, adsMove: 0.55 * DEG, bloomPerShot: 0.2 * DEG, bloomMax: 2.1 * DEG, bloomRecover: 2.3 * DEG },
    recoil: { pitch: 0.85 * DEG, yaw: 0.34 * DEG, kickZ: 0.075, kickPitch: 4.4 * DEG, recover: 7.5 },
    adsTime: 0.3, adsFov: 52, sightY: 0.058,
    reload: { tactical: 2.6, dry: 3.3 },
    noiseRadius: 62, penetration: 0.58, muzzleScale: 0.82,
    sound: 'rk4',
    handling: 0.85,
    weight: 5.5,
    shake: 0.06,
    vmTint: 0x3c3a33,
  },
  sz8: {
    id: 'sz8', slot: 1, name: 'SZ-8 WASP', klass: 'MARKSMAN RIFLE',
    auto: false, rpm: 620,
    fireModes: ['semi', 'burst'], defaultFireMode: 'semi', burstCount: 3,
    magSize: 30, startReserve: 150, reserveMax: 210,
    damage: 25,
    zoneMult: { head: 2.7, torso: 1.0, arms: 0.78, legs: 0.7 },
    falloff: { near: 28, far: 90, min: 0.5 },
    projectile: false,
    spread: { hip: 1.35 * DEG, hipMove: 2.5 * DEG, ads: 0.13 * DEG, adsMove: 0.7 * DEG, bloomPerShot: 0.13 * DEG, bloomMax: 1.6 * DEG, bloomRecover: 2.8 * DEG },
    recoil: { pitch: 0.5 * DEG, yaw: 0.22 * DEG, kickZ: 0.048, kickPitch: 3 * DEG, recover: 11 },
    adsTime: 0.21, adsFov: 58, sightY: 0.054,
    reload: { tactical: 2.2, dry: 2.8 },
    noiseRadius: 58, penetration: 0.55, muzzleScale: 0.78,
    sound: 'sz8',
    handling: 1.2,
    weight: 4.0,
    vmTint: 0x28302c,
  },
  lb9: {
    id: 'lb9', slot: 1, name: 'LB-9 LONGBOW', klass: 'PRECISION RIFLE',
    auto: false, rpm: 52, semiDelay: 1.15,
    fireModes: ['semi'], defaultFireMode: 'semi',
    magSize: 5, startReserve: 20, reserveMax: 35,
    damage: 115,
    zoneMult: { head: 2.8, torso: 1.0, arms: 0.85, legs: 0.75 },
    falloff: { near: 120, far: 400, min: 0.75 },
    projectile: true, projSpeed: 420, projGravity: 9.81, projLife: 2.6,
    penetration: 0.86, muzzleScale: 1.0,
    spread: { hip: 3.2 * DEG, hipMove: 5.5 * DEG, ads: 0.008 * DEG, adsMove: 0.35 * DEG, bloomPerShot: 1.6 * DEG, bloomMax: 5 * DEG, bloomRecover: 1.1 * DEG },
    recoil: { pitch: 3.4 * DEG, yaw: 0.8 * DEG, kickZ: 0.22, kickPitch: 14 * DEG, recover: 3 },
    adsTime: 0.55, adsFov: 20, sightY: 0.082,
    reload: { tactical: 3.6, dry: 4.4 },
    noiseRadius: 110,
    sound: 'lb9',
    handling: 0.7,
    weight: 7.5,
    shake: 0.16,
    vmTint: 0x33382f,
  },
};
export const WEAPON_ORDER = ['vx4', 'mr7', 'p9', 'st12', 'vekp', 'vx12', 'mpx5', 'cr9', 'rk4', 'sz8', 'lb9'];

// ---------------------------------------------------------------------------
// View model construction (all original shapes — no real weapon replicas)
// ---------------------------------------------------------------------------
function gunMetal(color = 0x23262a, rough = 0.42) {
  const m = new THREE.MeshStandardMaterial({ color, roughness: rough, metalness: 0.72, depthTest: true });
  return m;
}
function polymer(color = 0x2c3129) {
  return new THREE.MeshStandardMaterial({ color, roughness: 0.85, metalness: 0.05, depthTest: true });
}
function accent(color = 0x4a4f42) {
  return new THREE.MeshStandardMaterial({ color, roughness: 0.6, metalness: 0.3, depthTest: true });
}

class ViewModelBuilder {
  /** Keep viewmodel parts depth-tested, while sharing a deterministic render order. */
  static finalize(group) {
    group.traverse(o => {
      if (o.isMesh) {
        o.renderOrder = 8;
        o.castShadow = false;
        o.receiveShadow = false;
        o.frustumCulled = false;
      }
    });
    return group;
  }

  static box(parent, w, h, d, mat, x, y, z, rx = 0, ry = 0, rz = 0) {
    const m = new THREE.Mesh(roundedBoxGeometry(), mat);
    m.position.set(x, y, z);
    m.scale.set(w, h, d);
    m.rotation.set(rx, ry, rz);
    parent.add(m);
    return m;
  }
  static cyl(parent, rt, rb, h, seg, mat, x, y, z, rx = 0, rz = 0) {
    const radius = Math.max(rt, rb, 0.0001);
    const top = +(rt / radius).toFixed(3), bottom = +(rb / radius).toFixed(3);
    const key = `${seg}:${top}:${bottom}`;
    let geo = VM_CYLINDERS.get(key);
    if (!geo) { geo = new THREE.CylinderGeometry(top, bottom, 1, seg); VM_CYLINDERS.set(key, geo); }
    const m = new THREE.Mesh(geo, mat);
    m.scale.set(radius, h, radius);
    m.position.set(x, y, z);
    m.rotation.set(rx, 0, rz);
    parent.add(m);
    return m;
  }

  static capsuleBetween(parent, start, end, radius, mat, radial = 8) {
    VM_DIR.set(end[0] - start[0], end[1] - start[1], end[2] - start[2]);
    const length = VM_DIR.length();
    const inner = Math.max(0.012, length - radius * 2);
    const key = `${radius.toFixed(3)}:${inner.toFixed(3)}:${radial}`;
    let geo = VM_CAPSULES.get(key);
    if (!geo) { geo = new THREE.CapsuleGeometry(radius, inner, 3, radial); VM_CAPSULES.set(key, geo); }
    const mesh = new THREE.Mesh(geo, mat);
    VM_MID.set((start[0] + end[0]) * 0.5, (start[1] + end[1]) * 0.5, (start[2] + end[2]) * 0.5);
    mesh.position.copy(VM_MID);
    mesh.quaternion.setFromUnitVectors(VM_UP, VM_DIR.normalize());
    parent.add(mesh);
    return mesh;
  }

  static ellipsoid(parent, mat, pos, scale) {
    const m = new THREE.Mesh(VM_SPHERE, mat);
    m.position.set(pos[0], pos[1], pos[2]);
    m.scale.set(scale[0], scale[1], scale[2]);
    parent.add(m);
    return m;
  }

  /** Detailed, original family silhouettes; pickups reuse the same compact geometry. */
  static generic(def) {
    const g = new THREE.Group();
    const steel = gunMetal(def.vmTint || 0x26292e, 0.38);
    const dark = gunMetal(0x17191c, 0.52);
    const poly = polymer(def.vmPoly || 0x31362c);
    const grip = polymer(0x222620);
    const accentMat = accent(def.vmAccent || 0x575748);
    const lensMat = new THREE.MeshStandardMaterial({ color: 0x101923, emissive: 0x172638, emissiveIntensity: 0.26, roughness: 0.2, metalness: 0.35, depthTest: true });
    const k = def.klass;
    const muzzle = new THREE.Object3D();
    const port = new THREE.Object3D();
    const sight = new THREE.Object3D();
    const ySight = def.sightY || 0.055;
    sight.position.set(0, ySight, 0);

    if (k === 'SIDEARM') {
      // Compact locked-slide pistol: slide, frame, ejection port and safe trigger opening.
      this.box(g, 0.047, 0.052, 0.228, steel, 0, 0.022, -0.085);
      this.box(g, 0.041, 0.031, 0.184, poly, 0, -0.012, -0.055);
      this.box(g, 0.039, 0.102, 0.056, grip, 0, -0.072, 0.022, 0.24);
      this.box(g, 0.048, 0.012, 0.055, dark, 0, 0.046, -0.10); // ejection port
      for (let i = 0; i < 5; i++) this.box(g, 0.05, 0.008, 0.009, dark, 0, 0.036, -0.01 + i * 0.014);
      this.box(g, 0.012, 0.009, 0.05, dark, 0, -0.035, -0.025); // trigger guard base
      this.box(g, 0.012, 0.037, 0.01, dark, 0, -0.018, -0.048);
      this.box(g, 0.01, 0.012, 0.012, accentMat, 0, 0.054, -0.184); // front sight
      this.box(g, 0.032, 0.014, 0.013, dark, 0, 0.054, 0.015); // rear sight
      const mag = new THREE.Group();
      this.box(mag, 0.036, 0.075, 0.043, poly, 0, 0, 0.01);
      this.box(mag, 0.046, 0.016, 0.042, dark, 0, -0.043, 0.008);
      for (let i = 0; i < 3; i++) this.box(mag, 0.036, 0.006, 0.012, accentMat, 0, 0.022 - i * 0.019, 0.031);
      mag.position.set(0, -0.082, 0.02);
      g.add(mag);
      g.userData.mag = mag;
      this.cyl(g, 0.008, 0.008, 0.025, 10, dark, 0, 0.02, -0.205, Math.PI / 2);
      muzzle.position.set(0, 0.02, -0.222);
      port.position.set(0.033, 0.03, -0.075);
    } else if (k === 'SHOTGUN') {
      const long = def.id === 'vx12';
      const barrelZ = long ? -0.49 : -0.43;
      const barrelLen = long ? 0.62 : 0.53;
      this.box(g, 0.062, 0.075, 0.32, steel, 0, 0.004, -0.095); // receiver
      this.box(g, 0.052, 0.029, 0.17, dark, 0, -0.036, -0.11); // lower receiver
      this.cyl(g, 0.015, 0.017, barrelLen, 12, dark, 0, 0.018, barrelZ, Math.PI / 2);
      this.cyl(g, 0.013, 0.014, long ? 0.48 : 0.38, 12, steel, 0, -0.025, long ? -0.405 : -0.36, Math.PI / 2); // magazine tube
      this.cyl(g, 0.018, 0.018, 0.055, 12, dark, 0, 0.018, barrelZ - barrelLen * 0.49, Math.PI / 2); // muzzle ring
      const pump = this.box(g, 0.059, 0.062, long ? 0.17 : 0.15, poly, 0, -0.005, long ? -0.34 : -0.29); // pump/fore-end
      pump.userData.baseZ = pump.position.z;
      g.userData.pump = pump;
      for (let i = 0; i < 4; i++) this.box(g, 0.062, 0.008, 0.018, grip, 0, 0.018, (long ? -0.27 : -0.22) - i * 0.034);
      this.box(g, 0.051, 0.068, 0.23, poly, 0, -0.008, 0.155, -0.07); // shoulder stock
      this.box(g, 0.054, 0.086, 0.032, grip, 0, -0.012, 0.263); // butt pad
      this.box(g, 0.044, 0.092, 0.05, grip, 0, -0.069, 0.015, 0.28); // pistol grip
      this.box(g, 0.012, 0.01, 0.07, dark, 0, -0.037, -0.025); // trigger guard
      this.box(g, 0.01, 0.032, 0.009, accentMat, 0, 0.047, -0.31); // front bead
      this.box(g, 0.027, 0.014, 0.018, dark, 0, 0.047, 0.012); // rear notch
      this.cyl(g, 0.006, 0.006, 0.045, 8, accentMat, 0.036, 0.008, -0.11, 0, Math.PI / 2); // safety/pin
      muzzle.position.set(0, 0.018, barrelZ - barrelLen * 0.5 - 0.014);
      port.position.set(0.038, 0.025, -0.105);
    } else if (k === 'SMG') {
      const pdw = def.id === 'vekp';
      this.box(g, 0.054, 0.067, 0.28, steel, 0, 0.004, -0.08);
      this.box(g, 0.049, 0.031, 0.205, poly, 0, -0.031, -0.055);
      this.box(g, 0.053, 0.055, pdw ? 0.15 : 0.18, poly, 0, 0.002, -0.285); // short ventilated handguard
      for (let i = 0; i < 4; i++) {
        const z = -0.235 - i * 0.036;
        this.box(g, 0.056, 0.009, 0.016, dark, 0, 0.029, z);
        this.box(g, 0.009, 0.016, 0.014, dark, 0.029, -0.008, z);
        this.box(g, 0.009, 0.016, 0.014, dark, -0.029, -0.008, z);
      }
      this.cyl(g, 0.011, 0.012, pdw ? 0.27 : 0.34, 10, dark, 0, 0.012, pdw ? -0.48 : -0.46, Math.PI / 2);
      this.cyl(g, 0.016, 0.016, 0.07, 10, steel, 0, 0.012, pdw ? -0.61 : -0.62, Math.PI / 2);
      const mag = new THREE.Group();
      this.box(mag, 0.038, 0.12, 0.058, poly, 0, 0, 0, 0.08);
      mag.position.set(0, -0.093, pdw ? 0.035 : -0.055);
      g.add(mag);
      g.userData.mag = mag;
      this.box(g, 0.044, 0.09, 0.052, grip, 0, -0.07, 0.038, 0.29); // pistol grip
      if (pdw) {
        this.box(g, 0.024, 0.04, 0.15, dark, 0, -0.008, 0.16); // side-folding brace
        this.box(g, 0.052, 0.03, 0.026, grip, 0, -0.012, 0.238);
      } else {
        this.cyl(g, 0.014, 0.014, 0.12, 10, dark, 0, 0, 0.13, Math.PI / 2);
        this.box(g, 0.047, 0.068, 0.18, poly, 0, -0.012, 0.19, -0.04);
        this.box(g, 0.051, 0.09, 0.032, grip, 0, -0.015, 0.28);
      }
      this.box(g, 0.018, 0.01, 0.32, dark, 0, 0.05, -0.15); // continuous top rail
      this.box(g, 0.048, 0.026, 0.052, dark, 0, ySight, -0.10); // reflex optic housing
      this.box(g, 0.021, 0.014, 0.009, lensMat, 0, ySight + 0.004, -0.10);
      this.box(g, 0.008, 0.024, 0.01, accentMat, 0, ySight, -0.4); // front post
      this.cyl(g, 0.006, 0.006, 0.055, 8, accentMat, 0.035, -0.008, -0.04, 0, Math.PI / 2); // selector
      muzzle.position.set(0, 0.012, pdw ? -0.624 : -0.64);
      port.position.set(0.035, 0.025, -0.10);
    } else if (k === 'PRECISION RIFLE' || k === 'MARKSMAN RIFLE') {
      const long = k === 'PRECISION RIFLE';
      const barrelLen = long ? 0.74 : 0.58;
      const barrelZ = long ? -0.59 : -0.48;
      this.box(g, 0.064, 0.079, 0.39, steel, 0, 0.004, -0.11); // upper receiver
      this.box(g, 0.052, 0.034, 0.27, dark, 0, -0.037, -0.075); // lower receiver
      this.cyl(g, long ? 0.014 : 0.012, long ? 0.016 : 0.013, barrelLen, 12, dark, 0, 0.016, barrelZ, Math.PI / 2);
      this.cyl(g, long ? 0.022 : 0.016, long ? 0.022 : 0.016, long ? 0.16 : 0.055, 12, steel, 0, 0.016, barrelZ - barrelLen * 0.5, Math.PI / 2); // brake/suppressor
      this.cyl(g, 0.021, 0.022, long ? 0.28 : 0.22, 14, dark, 0, ySight, -0.18, Math.PI / 2); // optic tube
      this.cyl(g, 0.028, 0.024, 0.046, 14, steel, 0, ySight, -0.30, Math.PI / 2);
      this.cyl(g, 0.026, 0.024, 0.04, 14, steel, 0, ySight, -0.055, Math.PI / 2);
      this.box(g, 0.035, 0.038, 0.045, dark, 0, 0.045, -0.25); // scope saddle
      this.box(g, 0.035, 0.038, 0.045, dark, 0, 0.045, -0.105);
      this.box(g, 0.022, 0.025, 0.025, accentMat, 0.028, ySight, -0.18); // windage knob
      this.cyl(g, 0.013, 0.013, 0.034, 10, accentMat, 0, ySight + 0.032, -0.18); // elevation turret
      this.box(g, 0.04, 0.085, 0.13, poly, 0, -0.01, 0.15); // cheek-rest stock
      this.box(g, 0.05, 0.072, 0.17, poly, 0, -0.025, 0.24);
      this.box(g, 0.054, 0.11, 0.031, grip, 0, -0.015, 0.32);
      this.box(g, 0.043, 0.09, 0.052, grip, 0, -0.075, 0.035, 0.27);
      const mag = new THREE.Group();
      this.box(mag, 0.045, 0.12, 0.052, poly, 0, 0, 0, 0.2);
      mag.position.set(0, -0.086, -0.06);
      g.add(mag);
      g.userData.mag = mag; // detachable magazine
      this.box(g, 0.009, 0.05, 0.016, dark, -0.019, -0.073, -0.41, 0.35); // folded bipod leg
      this.box(g, 0.009, 0.05, 0.016, dark, 0.019, -0.073, -0.41, -0.35);
      this.box(g, 0.013, 0.01, 0.34, dark, 0, 0.048, -0.18); // optic rail
      muzzle.position.set(0, 0.016, barrelZ - barrelLen * 0.5 - (long ? 0.08 : 0.028));
      port.position.set(0.039, 0.02, -0.11);
    } else { // ASSAULT RIFLE — upper/lower receiver, gas system, rail and adjustable stock
      this.box(g, 0.062, 0.077, 0.35, steel, 0, 0.004, -0.10); // upper
      this.box(g, 0.052, 0.038, 0.245, dark, 0, -0.039, -0.07); // lower
      this.box(g, 0.054, 0.058, 0.25, poly, 0, 0.003, -0.335); // handguard
      this.cyl(g, 0.011, 0.013, 0.46, 12, dark, 0, 0.013, -0.455, Math.PI / 2);
      this.cyl(g, 0.017, 0.017, 0.07, 10, steel, 0, 0.027, -0.37, Math.PI / 2); // gas block
      this.cyl(g, 0.015, 0.015, 0.05, 10, dark, 0, 0.013, -0.70, Math.PI / 2); // compensator
      this.box(g, 0.018, 0.013, 0.39, dark, 0, 0.046, -0.19); // full top rail
      for (let i = 0; i < 5; i++) {
        const z = -0.245 - i * 0.044;
        this.box(g, 0.06, 0.008, 0.012, dark, 0, 0.018, z); // top vents
        this.box(g, 0.009, 0.018, 0.012, dark, 0.03, -0.001, z); // side slots
        this.box(g, 0.009, 0.018, 0.012, dark, -0.03, -0.001, z);
      }
      this.box(g, 0.045, 0.095, 0.055, grip, 0, -0.075, 0.04, 0.29);
      this.box(g, 0.012, 0.009, 0.062, dark, 0, -0.034, -0.025); // trigger guard
      this.box(g, 0.012, 0.035, 0.009, dark, 0, -0.02, -0.056);
      const mag = new THREE.Group();
      this.box(mag, 0.043, 0.125, 0.056, poly, 0, 0, 0, 0.12); // curved mag body
      this.box(mag, 0.043, 0.045, 0.058, dark, 0, -0.069, 0.014, 0.16); // mag floorplate
      mag.position.set(0, -0.086, -0.065);
      g.add(mag);
      g.userData.mag = mag;
      this.cyl(g, 0.014, 0.014, 0.12, 10, dark, 0, 0.002, 0.13, Math.PI / 2); // buffer tube
      this.box(g, 0.05, 0.068, 0.18, poly, 0, -0.012, 0.20, -0.04); // adjustable stock
      this.box(g, 0.052, 0.09, 0.028, grip, 0, -0.02, 0.285); // rubber buttpad
      this.box(g, 0.049, 0.026, 0.062, dark, 0, ySight, -0.11); // red-dot hood
      this.box(g, 0.019, 0.014, 0.01, lensMat, 0, ySight + 0.004, -0.11);
      this.box(g, 0.008, 0.02, 0.01, accentMat, 0, ySight, -0.4); // front post
      this.box(g, 0.028, 0.023, 0.018, dark, 0, ySight - 0.009, 0.015); // rear aperture
      this.cyl(g, 0.006, 0.006, 0.05, 8, accentMat, 0.036, -0.007, 0.03, 0, Math.PI / 2); // selector
      this.cyl(g, 0.006, 0.006, 0.05, 8, dark, 0, -0.005, -0.15, 0, Math.PI / 2); // receiver pin
      this.box(g, 0.046, 0.018, 0.07, dark, 0.037, 0.005, -0.105); // ejection cover
      muzzle.position.set(0, 0.013, -0.725);
      port.position.set(0.041, 0.018, -0.105);
    }
    g.userData.muzzle = muzzle;
    g.userData.port = port;
    g.userData.sight = sight;
    g.add(muzzle, port, sight);

    if (def.reloadStyle === 'shell') {
      const shellMat = accent(0x86623a);
      const shell = this.cyl(g, 0.009, 0.009, 0.064, 10, shellMat, 0, -0.09, 0.12, Math.PI / 2);
      shell.visible = false;
      shell.name = 'reload-shell';
      g.userData.reloadShell = shell;
    }
    return this.finalize(g);
  }

  /** Add a matched two-hand grip and clothed forearms to an in-view weapon. */
  static addHands(g, def) {
    const { glove, seam, sleeve, cuff } = VM_HAND_MATS;
    const sidearm = def.klass === 'SIDEARM';
    const supportAnchor = def.klass === 'SHOTGUN' ? [-0.025, -0.036, -0.30]
      : sidearm ? [-0.028, -0.058, 0.048] : [-0.018, -0.04, -0.28];
    const firingAnchor = sidearm ? [0.012, -0.065, 0.027] : [0.034, -0.065, 0.035];

    const makeHand = (anchor, end, side, name) => {
      const root = new THREE.Group();
      root.name = name;
      root.position.set(anchor[0], anchor[1], anchor[2]);
      const localEnd = [end[0] - anchor[0], end[1] - anchor[1], end[2] - anchor[2]];
      this.capsuleBetween(root, [0, 0, 0], localEnd, sidearm ? 0.046 : 0.054, sleeve, 8);
      const cuffCenter = [localEnd[0] * 0.15, localEnd[1] * 0.15, localEnd[2] * 0.15];
      this.ellipsoid(root, cuff, cuffCenter, [0.061, 0.052, 0.066]);
      this.ellipsoid(root, glove, [0, -0.006, 0.012], sidearm ? [0.045, 0.033, 0.058] : [0.051, 0.036, 0.063]);
      // Four articulated-looking fingers and a thumb; all glove parts are cached primitives.
      for (let i = 0; i < 4; i++) {
        const fx = (i - 1.5) * 0.019;
        this.ellipsoid(root, glove, [fx, -0.03, 0.046], [0.0115, 0.014, 0.04]);
        this.ellipsoid(root, seam, [fx, -0.018, 0.027], [0.007, 0.0055, 0.008]);
      }
      this.ellipsoid(root, glove, [side * 0.046, 0.001, 0.018], [0.015, 0.015, 0.041]);
      g.add(root);
      return root;
    };
    const firing = makeHand(firingAnchor, [firingAnchor[0] + 0.14, firingAnchor[1] - 0.29, firingAnchor[2] + 0.27], 1, 'viewmodel-firing-hand');
    const support = makeHand(supportAnchor, [supportAnchor[0] - 0.16, supportAnchor[1] - 0.27, supportAnchor[2] + 0.34], -1, 'viewmodel-support-hand');
    g.userData.firingHand = firing;
    g.userData.supportHand = support;
    g.userData.supportBase = { x: supportAnchor[0], y: supportAnchor[1], z: supportAnchor[2] };
    g.userData.supportOffsets = { x: -0.045, y: -0.105, z: 0.12 };
    return this.finalize(g);
  }

  static vx4() {
    const g = new THREE.Group();
    const steel = gunMetal(0x23262a);
    const dark = gunMetal(0x17191c, 0.5);
    const poly = polymer(0x31362c);
    const tan = accent(0x5c5a44);

    // receiver
    this.box(g, 0.062, 0.085, 0.34, steel, 0, 0, -0.10);
    // barrel + gas tube
    this.cyl(g, 0.011, 0.011, 0.34, 8, dark, 0, 0.012, -0.44, Math.PI / 2);
    this.cyl(g, 0.016, 0.016, 0.2, 8, steel, 0, 0.028, -0.36, Math.PI / 2);
    // handguard with slots
    this.box(g, 0.058, 0.062, 0.24, poly, 0, 0.002, -0.34);
    for (let i = 0; i < 4; i++) {
      this.box(g, 0.062, 0.01, 0.026, dark, 0, 0.02, -0.26 - i * 0.055);
    }
    // muzzle brake
    this.cyl(g, 0.015, 0.015, 0.05, 8, dark, 0, 0.012, -0.625, Math.PI / 2);
    // magazine (slight curve via two segments)
    const mag = new THREE.Group();
    this.box(mag, 0.04, 0.13, 0.075, poly, 0, -0.075, 0);
    this.box(mag, 0.04, 0.07, 0.075, poly, 0, -0.16, 0.022, 0.35);
    mag.position.set(0, -0.04, -0.12);
    g.add(mag);
    // pistol grip + trigger guard
    this.box(g, 0.04, 0.11, 0.055, poly, 0, -0.085, 0.02, 0.28);
    this.box(g, 0.02, 0.012, 0.07, dark, 0, -0.045, -0.02);
    // stock + buffer tube
    this.cyl(g, 0.016, 0.016, 0.12, 8, dark, 0, 0.005, 0.12, Math.PI / 2);
    this.box(g, 0.045, 0.09, 0.14, poly, 0, -0.005, 0.17);
    this.box(g, 0.05, 0.11, 0.03, tan, 0, -0.005, 0.245);
    // rail + iron sights (front post, rear aperture)
    this.box(g, 0.03, 0.012, 0.3, dark, 0, 0.048, -0.2);
    this.box(g, 0.014, 0.03, 0.014, dark, 0, 0.062, -0.42);       // front post
    this.box(g, 0.03, 0.024, 0.02, dark, 0, 0.06, 0.02);           // rear base
    this.box(g, 0.008, 0.008, 0.016, tan, 0, 0.068, 0.02);         // rear aperture dot
    // selector / pins
    this.cyl(g, 0.006, 0.006, 0.07, 6, tan, 0, -0.01, 0.05, 0, Math.PI / 2);
    const muzzle = new THREE.Object3D(); muzzle.position.set(0, 0.012, -0.66); g.add(muzzle);
    const port = new THREE.Object3D(); port.position.set(0.04, 0.02, -0.06); g.add(port);
    g.userData = { mag, muzzle, port };
    return this.finalize(g);
  }

  static mr7() {
    const g = new THREE.Group();
    const steel = gunMetal(0x1e2124, 0.36);
    const dark = gunMetal(0x14161a, 0.5);
    const wood = new THREE.MeshStandardMaterial({ color: 0x4a3524, roughness: 0.7, metalness: 0.05, depthTest: true });
    const tan = accent(0x6a6450);

    // long heavy barrel
    this.cyl(g, 0.013, 0.016, 0.62, 10, steel, 0, 0.01, -0.52, Math.PI / 2);
    this.cyl(g, 0.02, 0.02, 0.06, 10, dark, 0, 0.01, -0.85, Math.PI / 2); // brake
    // receiver
    this.box(g, 0.066, 0.08, 0.3, steel, 0, 0.005, -0.12);
    // scope: tube + objectives + turrets
    this.cyl(g, 0.021, 0.021, 0.3, 12, dark, 0, 0.075, -0.16, Math.PI / 2);
    this.cyl(g, 0.028, 0.024, 0.05, 12, dark, 0, 0.075, -0.32, Math.PI / 2);
    this.cyl(g, 0.026, 0.026, 0.03, 12, dark, 0, 0.075, -0.015, Math.PI / 2);
    const lens = new THREE.Mesh(new THREE.CircleGeometry(0.02, 12),
      new THREE.MeshStandardMaterial({ color: 0x16212e, emissive: 0x22384e, emissiveIntensity: 0.7, roughness: 0.1, metalness: 0.4, depthTest: true }));
    lens.position.set(0, 0.075, -0.344);
    g.add(lens);
    this.cyl(g, 0.012, 0.012, 0.03, 8, tan, 0.03, 0.075, -0.16, 0, Math.PI / 2); // windage
    this.cyl(g, 0.012, 0.012, 0.03, 8, tan, 0, 0.105, -0.14);                    // elevation
    // scope mounts
    this.box(g, 0.03, 0.03, 0.04, dark, 0, 0.045, -0.24);
    this.box(g, 0.03, 0.03, 0.04, dark, 0, 0.045, -0.08);
    // iron sights (backup, low)
    this.box(g, 0.01, 0.018, 0.01, tan, 0, 0.05, -0.44);
    // stock (wooden, thumbhole vibe)
    this.box(g, 0.05, 0.085, 0.26, wood, 0, -0.01, 0.14);
    this.box(g, 0.05, 0.1, 0.05, wood, 0, -0.03, 0.03);
    this.box(g, 0.052, 0.12, 0.03, dark, 0, -0.01, 0.275); // buttpad
    // grip
    this.box(g, 0.04, 0.11, 0.05, wood, 0, -0.085, 0.02, 0.2);
    // magazine
    const mag = new THREE.Group();
    this.box(mag, 0.038, 0.1, 0.07, steel, 0, -0.06, 0);
    mag.position.set(0, -0.035, -0.14);
    g.add(mag);
    // bipod (folded)
    this.cyl(g, 0.007, 0.007, 0.09, 6, dark, -0.02, -0.035, -0.4, 0.5, 0.2);
    this.cyl(g, 0.007, 0.007, 0.09, 6, dark, 0.02, -0.035, -0.4, 0.5, -0.2);
    const muzzle = new THREE.Object3D(); muzzle.position.set(0, 0.01, -0.9); g.add(muzzle);
    const port = new THREE.Object3D(); port.position.set(0.04, 0.02, -0.08); g.add(port);
    g.userData = { mag, muzzle, port };
    return this.finalize(g);
  }

  static p9() {
    const g = new THREE.Group();
    const steel = gunMetal(0x202327, 0.38);
    const poly = polymer(0x2a2d28);
    const tan = accent(0x5c5a44);

    // slide
    this.box(g, 0.045, 0.05, 0.21, steel, 0, 0.028, -0.09);
    // serrations
    for (let i = 0; i < 4; i++) this.box(g, 0.047, 0.008, 0.008, poly, 0, 0.042, -0.02 - i * 0.014);
    // frame + grip
    this.box(g, 0.042, 0.035, 0.16, poly, 0, -0.005, -0.06);
    this.box(g, 0.042, 0.12, 0.055, poly, 0, -0.075, 0.015, 0.22);
    // trigger guard
    this.box(g, 0.012, 0.01, 0.05, poly, 0, -0.035, -0.035);
    this.box(g, 0.012, 0.035, 0.01, poly, 0, -0.02, -0.058);
    // barrel tip
    this.cyl(g, 0.009, 0.009, 0.02, 8, steel, 0, 0.015, -0.2, Math.PI / 2);
    // sights
    this.box(g, 0.008, 0.012, 0.008, tan, 0, 0.06, -0.185);
    this.box(g, 0.03, 0.012, 0.01, tan, 0, 0.06, -0.005);
    // magazine
    const mag = new THREE.Group();
    this.box(mag, 0.032, 0.1, 0.045, steel, 0, -0.06, 0);
    mag.position.set(0, -0.03, 0.01);
    mag.rotation.x = 0.22;
    g.add(mag);
    const muzzle = new THREE.Object3D(); muzzle.position.set(0, 0.015, -0.22); g.add(muzzle);
    const port = new THREE.Object3D(); port.position.set(0.035, 0.03, -0.05); g.add(port);
    g.userData = { mag, muzzle, port };
    return this.finalize(g);
  }
}

/** Build a compact world-space pickup model from the same original weapon vocabulary. */
export function buildPickupWeapon(weaponId) {
  const def = WEAPON_DEFS[weaponId];
  if (!def) return null;
  const model = ViewModelBuilder.generic(def);
  model.name = `pickup-${weaponId}`;
  const materialCopies = new Map();
  model.traverse(o => {
    if (!o.isMesh) return;
    const convert = (material) => {
      if (!materialCopies.has(material.uuid)) {
        const copy = material.clone();
        copy.depthTest = true;
        copy.depthWrite = true;
        materialCopies.set(material.uuid, copy);
      }
      return materialCopies.get(material.uuid);
    };
    o.material = Array.isArray(o.material) ? o.material.map(convert) : convert(o.material);
    o.renderOrder = 0;
    o.castShadow = true;
    o.receiveShadow = true;
    o.frustumCulled = true;
  });
  return model;
}

// ---------------------------------------------------------------------------
// Projectile (marksman rifle)
// ---------------------------------------------------------------------------
class Projectile {
  constructor(def, origin, dir, game) {
    this.def = def;
    this.game = game;
    this.pos = origin.clone();
    this.vel = dir.clone().multiplyScalar(def.projSpeed);
    this.life = def.projLife;
    this.dead = false;
    this.damageMult = 1;
    this.woodPenetrated = false;
    this._last = new THREE.Vector3();
  }

  update(dt) {
    const g = this.game;
    this.life -= dt;
    if (this.life <= 0) { this.dead = true; return; }

    this.vel.y -= this.def.projGravity * dt;
    this._last.copy(this.pos);
    this.pos.addScaledVector(this.vel, dt);

    const seg = _seg.copy(this.pos).sub(this._last);
    const segLen = seg.length();
    if (segLen < 0.0001) return;
    seg.divideScalar(segLen);

    // entities along the segment
    let bestT = segLen, bestHit = null, bestZone = null, bestEnemy = null, bestVehicle = null;

    for (const e of g.enemies.list) {
      if (!e.alive) continue;
      const d = rayAABBLocal(this._last, seg, e.box.min, e.box.max, bestT, _local);
      if (d !== null) {
        bestT = d; bestEnemy = e; bestHit = null;
        bestZone = zoneFromLocal(_local, e);
      }
    }
    if (g.vehicles && g.vehicles.list) {
      for (const vehicle of g.vehicles.list) {
        if (vehicle.hp <= 0) continue;
        const hit = vehicle.visibleHit(this._last, seg, bestT);
        if (hit && hit.dist < bestT) { bestT = hit.dist; bestVehicle = vehicle; bestHit = null; bestEnemy = null; }
      }
    }
    for (const t of g.world.rangeTargets) {
      const hit = t.rayTest(this._last, seg, bestT);
      if (hit) { bestT = hit.dist; bestHit = { target: t, zone: hit.zone }; bestEnemy = null; bestVehicle = null; }
    }

    const worldHit = g.physics.raycast(this._last, seg, bestT);
    if (worldHit) {
      bestT = worldHit.dist; bestEnemy = null; bestVehicle = null; bestHit = worldHit;
    }

    if (bestEnemy) {
      const point = _p1.copy(this._last).addScaledVector(seg, bestT);
      g.stats.hits++;
      if (bestZone === 'head') g.stats.headshots++;
      g.enemies.damage(bestEnemy, bestZone, this._damageAt(point.distanceTo(g.camera.position)) * this.damageMult, point, seg);
      this.dead = true;
    } else if (bestVehicle) {
      const point = _p1.copy(this._last).addScaledVector(seg, bestT);
      const damage = this._damageAt(point.distanceTo(g.camera.position)) * this.damageMult;
      g.stats.hits++;
      bestVehicle.damage(damage, g, point);
      if (g.ui && g.ui.hitMarker) g.ui.hitMarker(false);
      this.dead = true;
    } else if (bestHit && bestHit.target) {
      bestHit.target.hit();
      g.audio.wpnClick(1800, 0.4);
      g.particles.impact(_p1.copy(this._last).addScaledVector(seg, bestT), _n1.set(0, 0, 1), 'metal', 0.5);
      this.dead = true;
    } else if (bestHit && bestHit.collider) {
      const point = bestHit.point;
      const c = bestHit.collider;
      if (c.breakable) {
        g.world.breakGlass(c);
        g.particles.glassBurst(point, bestHit.normal);
        g.audio.impact('glass', point);
        g.emitNoise(point, 30, 'glass');
        if ((this.def.penetration || 0) >= 0.18 && this.life > 0.05) {
          this.pos.copy(point).addScaledVector(seg, 0.05);
          this.vel.multiplyScalar(0.92);
          this.damageMult *= 0.85;
          return;
        }
      }
      if (c.material === 'wood' && !this.woodPenetrated && (this.def.penetration || 0) >= 0.72 && this.life > 0.05) {
        g.particles.impact(point, bestHit.normal, 'wood', 0.8);
        g.audio.impact('wood', point);
        this.pos.copy(point).addScaledVector(seg, 0.14);
        this.vel.multiplyScalar(0.78);
        this.damageMult *= 0.6;
        this.woodPenetrated = true;
        return;
      }
      g.onWorldImpact(point, bestHit.normal, c.material, 1.4);
      this.dead = true;
    }

    // tracer streak for the projectile itself
    g.particles.projectileTrail(this.pos, _n2.copy(this.vel).normalize());
  }

  _damageAt(dist) {
    const f = this.def.falloff;
    const k = dist <= f.near ? 1 : Math.max(f.min, 1 - (dist - f.near) / (f.far - f.near) * (1 - f.min));
    return this.def.damage * k;
  }
}

const _seg = new THREE.Vector3();
const _p1 = new THREE.Vector3();
const _n1 = new THREE.Vector3();
const _n2 = new THREE.Vector3();
const _oc = new THREE.Vector3();
const _local = { x: 0, y: 0, z: 0, dist: 0 };

/** Derive the hit zone from local hit coordinates relative to an enemy box. */
function zoneFromLocal(local, enemy) {
  const h = local.y; // height above feet
  const total = enemy.box.max.y - enemy.box.min.y;
  const rel = h / total;
  // lateral offset decides arms vs torso on the upper body
  const cx = (enemy.box.min.x + enemy.box.max.x) / 2;
  const cz = (enemy.box.min.z + enemy.box.max.z) / 2;
  const lateral = Math.max(Math.abs(local.x - cx), Math.abs(local.z - cz));
  if (rel > 0.84) return 'head';
  if (rel > 0.55) return lateral > 0.34 ? 'arms' : 'torso';
  if (rel > 0.42) return lateral > 0.3 ? 'arms' : 'torso';
  return 'legs';
}

// ---------------------------------------------------------------------------
// WeaponSystem
// ---------------------------------------------------------------------------
export class WeaponSystem {
  constructor(game) {
    this.game = game;
    this.defs = WEAPON_DEFS;

    // per-weapon runtime state
    this.state = {};
    for (const id of WEAPON_ORDER) {
      const def = WEAPON_DEFS[id];
      this.state[id] = {
        mag: def.magSize,
        reserve: def.startReserve,
        bloom: 0,
        heat: 0,
        malf: false,
        shotIdx: 0,
        fireMode: def.defaultFireMode || (def.auto ? 'auto' : 'semi'),
        burstRemaining: 0,
      };
    }

    // view model rig (attached to the camera)
    this.rig = new THREE.Group();
    this.models = {};
    const CUSTOM = { vx4: () => ViewModelBuilder.vx4(), mr7: () => ViewModelBuilder.mr7(), p9: () => ViewModelBuilder.p9() };
    for (const id of WEAPON_ORDER) {
      const def = WEAPON_DEFS[id];
      this.models[id] = CUSTOM[id] ? CUSTOM[id]() : ViewModelBuilder.generic(def);
      ViewModelBuilder.addHands(this.models[id], def);
    }
    for (const m of Object.values(this.models)) {
      m.visible = false;
      this.rig.add(m);
    }
    this.owned = new Set(WEAPON_ORDER);   // narrowed by applyLoadout() per mission

    this.currentId = 'vx4';
    this.models[this.currentId].visible = true;

    // animation state
    this.adsT = 0;          // 0 hip → 1 sights
    this.sprintT = 0;
    this.state_ = 'ready';  // ready | reloading | stowing | drawing
    this.stateT = 0;
    this.stateDur = 0;
    this.pendingSelect = null;
    this.queuedSelect = null;
    this.nextShotAt = 0;
    this.triggerWasDown = false;
    this.triggerBlockedUntilRelease = false;
    this._shellReload = false; this._rackMalf = false;
    this.kickZ = 0; this.kickPitch = 0;
    this.pumpT = 0;
    this.swayX = 0; this.swayY = 0;
    this.swayVX = 0; this.swayVY = 0;
    this.bobT = 0;
    this.landDip = 0;
    this.projectiles = [];
    this.reloadEvents = [];   // {t, fired, fn}
    this.dryFireLatch = false;

    this.hipPos = new THREE.Vector3(0.13, -0.115, -0.28);
    this.hipRot = new THREE.Vector3(0, -0.05, 0);
    this._targetPos = new THREE.Vector3();
    this._targetRot = new THREE.Vector3();
    this._muzzleWorld = new THREE.Vector3();
    this._camDir = new THREE.Vector3();
    this._right = new THREE.Vector3();
    this._up = new THREE.Vector3();
    this._shotDir = new THREE.Vector3();
    this._pelletDir = new THREE.Vector3();
  }

  get def() { return WEAPON_DEFS[this.currentId]; }
  get st() { return this.state[this.currentId]; }
  get model() { return this.models[this.currentId]; }

  cycleFireMode() {
    const modes = this.def.fireModes || [this.def.auto ? 'auto' : 'semi'];
    if (modes.length < 2 || this.state_ !== 'ready') return false;
    const current = modes.indexOf(this.st.fireMode);
    this.st.fireMode = modes[(current + 1 + modes.length) % modes.length];
    this.st.burstRemaining = 0;
    this.game.ui.toastBrief('FIRE MODE: ' + this.st.fireMode.toUpperCase());
    return true;
  }

  blockTriggerUntilRelease() {
    this.triggerBlockedUntilRelease = true;
    this.triggerWasDown = !!(this.game.input && this.game.input.mouse0);
    if (this.st) this.st.burstRemaining = 0;
  }

  _restoreWeaponVisual(id) {
    const model = this.models[id];
    if (!model) return;
    const mag = model.userData.mag;
    if (mag) {
      mag.visible = true;
      if (mag.userData.baseY !== undefined) mag.position.y = mag.userData.baseY;
    }
    const shell = model.userData.reloadShell;
    if (shell) shell.visible = false;
    const pump = model.userData.pump;
    if (pump && pump.userData.baseZ !== undefined) pump.position.z = pump.userData.baseZ;
  }

  _queueShellReloadEvents() {
    this.reloadEvents.length = 0;
    const audio = this.game.audio;
    if (this._shellReloadStep === 0) this.reloadEvents.push({ t: 0.02, fired: false, fn: () => audio.wpnRaise(0) });
    this.reloadEvents.push({ t: this.stateDur * 0.52, fired: false, fn: () => audio.wpnMagIn(0) });
    this.reloadEvents.push({ t: this.stateDur * 0.82, fired: false, fn: () => audio.wpnClick(1250, 0.28) });
  }

  /** rank-earned cosmetic finish: tint the metalwork of every view model */
  applyFinish() {
    const f = this.game.progress.finish;
    for (const model of Object.values(this.models)) {
      model.traverse(o => {
        if (!o.isMesh || !o.material || o.material.metalness === undefined) return;
        if (o.userData._baseColor === undefined) o.userData._baseColor = o.material.color.getHex();
        if (o.material.metalness <= 0.5) return;
        if (f.color === null) o.material.color.setHex(o.userData._baseColor);
        else o.material.color.set(o.userData._baseColor).lerp(_finishColor.setHex(f.color), 0.55);
      });
    }
  }

  attachTo(camera) {
    camera.add(this.rig);
    // soft cool fill so the view model reads against dark interiors
    this.gunLight = new THREE.PointLight(0xcfe0f0, 1.15, 2.4, 2);
    this.gunLight.position.set(0.32, 0.24, -0.55);
    camera.add(this.gunLight);
  }

  reset(fullAmmo = false) {
    this.owned = new Set(WEAPON_ORDER);   // narrowed by applyLoadout() for missions
    for (const id of WEAPON_ORDER) {
      const def = WEAPON_DEFS[id];
      this.state[id].mag = def.magSize;
      this.state[id].reserve = fullAmmo ? def.reserveMax : def.startReserve;
      this.state[id].bloom = 0;
      this.state[id].heat = 0;
      this.state[id].malf = false;
      this.state[id].shotIdx = 0;
      this.state[id].fireMode = def.defaultFireMode || (def.auto ? 'auto' : 'semi');
      this.state[id].burstRemaining = 0;
      this._restoreWeaponVisual(id);
    }
    this.currentId = 'vx4';
    for (const m of Object.values(this.models)) m.visible = false;
    this.models.vx4.visible = true;
    this.adsT = 0; this.sprintT = 0; this.pumpT = 0;
    this.state_ = 'ready';
    this.stateT = 0; this.stateDur = 0; this.pendingSelect = null; this.queuedSelect = null;
    this.nextShotAt = 0;
    this.reloadEvents.length = 0;
    this._shellReload = false; this._rackMalf = false;
    this.triggerWasDown = false; this.triggerBlockedUntilRelease = false;
    this.dryFireLatch = false;
    this.projectiles.length = 0;
    this.rig.position.copy(this.hipPos);
    this.rig.rotation.set(0, -0.05, 0);
  }

  /** Carry only the loadout weapons; everything else stays at zero until picked up. */
  applyLoadout(primaryId, secondaryId, fullAmmo = false) {
    const ids = [primaryId, secondaryId].filter(id => WEAPON_DEFS[id]);
    this.owned = new Set(ids);
    for (const id of WEAPON_ORDER) {
      const def = WEAPON_DEFS[id];
      const carry = ids.indexOf(id) >= 0;
      this.state[id].mag = carry ? def.magSize : 0;
      this.state[id].reserve = carry ? (fullAmmo ? def.reserveMax : def.startReserve) : 0;
      this.state[id].bloom = 0;
      this.state[id].heat = 0;
      this.state[id].malf = false;
      this.state[id].shotIdx = 0;
      this.state[id].fireMode = def.defaultFireMode || (def.auto ? 'auto' : 'semi');
      this.state[id].burstRemaining = 0;
      this._restoreWeaponVisual(id);
    }
    this.currentId = ids[0] || 'vx4';
    for (const m of Object.values(this.models)) m.visible = false;
    this.models[this.currentId].visible = true;
    this.adsT = 0;
    this.state_ = 'ready';
    this.stateT = 0; this.stateDur = 0; this.pendingSelect = null; this.queuedSelect = null;
    this.nextShotAt = 0;
    this.reloadEvents.length = 0;
    this._shellReload = false; this._rackMalf = false;
    this.triggerWasDown = false; this.triggerBlockedUntilRelease = false;
    this.dryFireLatch = false;
  }

  /** After a checkpoint restore: re-derive carry from restored ammo state. */
  rebuildOwned() {
    this.owned = new Set();
    for (const id of WEAPON_ORDER) {
      const st = this.state[id];
      if (st && (st.mag > 0 || st.reserve > 0)) this.owned.add(id);
    }
    this.owned.add(this.currentId);
  }

  cancelForEquipment() {
    this.reloadEvents.length = 0;
    this._shellReload = false;
    this._rackMalf = false; // a malfunction remains on the weapon until rack-cleared
    this.pendingSelect = null;
    this.queuedSelect = null;
    this.state_ = 'ready';
    this.stateT = 0;
    this.stateDur = 0;
    this._restoreWeaponVisual(this.currentId);
    this.blockTriggerUntilRelease();
  }

  /** §21 slot limits: picking up `id` would displace the occupant of its slot. */
  isSlotFull(id) {
    const def = WEAPON_DEFS[id];
    if (!def) return false;
    return def.klass === 'SIDEARM' ? !!this.game.loadout.secondary : !!this.game.loadout.primary;
  }
  select(id) {
    if (!WEAPON_DEFS[id]) return;
    if (this.owned && !this.owned.has(id)) return;   // not carried — no ghost slots
    if (this.state_ === 'stowing') {
      this.blockTriggerUntilRelease();
      if (id === this.currentId) {
        this.pendingSelect = null;
        this.state_ = 'ready'; this.stateT = 0; this.stateDur = 0;
        this._restoreWeaponVisual(this.currentId);
      } else this.pendingSelect = id;
      return;
    }
    if (this.state_ === 'drawing') {
      this.blockTriggerUntilRelease();
      this.queuedSelect = id === this.currentId ? null : id;
      return;
    }
    if (id === this.currentId) return;
    this._restoreWeaponVisual(this.currentId);
    this.blockTriggerUntilRelease();
    this._shellReload = false;
    this.reloadEvents.length = 0;
    this.state_ = 'stowing';
    this.stateT = 0;
    this.stateDur = 0.22;
    this.pendingSelect = id;
    this.queuedSelect = null;
  }

  startReload(force = false) {
    if (this.state_ !== 'ready') return;
    const st = this.st, def = this.def;
    if (st.malf) {
      // Tap-rack clears the stoppage without changing ammunition.
      this.game.emitNoise(this.game.player.headPos || this.game.player.pos, 7, 'reload');
      const handling = this.game.player.handlingMultiplier();
      this.blockTriggerUntilRelease();
      this.reloadEvents.length = 0;
      this._shellReload = false;
      this.state_ = 'reloading';
      this.stateT = 0;
      this.stateDur = 1.15 * handling;
      this._rackMalf = true;
      this.malfLatch = false;
      const audio = this.game.audio;
      this.reloadEvents.push({ t: 0.05, fired: false, fn: () => audio.wpnClick(500, 0.5) });
      this.reloadEvents.push({ t: this.stateDur * 0.5, fired: false, fn: () => audio.wpnBolt(0) });
      this.reloadEvents.push({ t: this.stateDur * 0.85, fired: false, fn: () => audio.wpnClick(1900, 0.35) });
      return;
    }
    if (st.mag >= def.magSize) return;
    if (st.reserve <= 0 && !force) {
      this.game.ui.toastBrief('NO RESERVE AMMO');
      return;
    }
    this.game.emitNoise(this.game.player.headPos || this.game.player.pos, 7, 'reload');
    const dry = st.mag === 0;
    const base = dry ? def.reload.dry : def.reload.tactical;
    const handling = this.game.player.handlingMultiplier(); // arm injuries slow reloads
    this.blockTriggerUntilRelease();
    this.reloadEvents.length = 0;
    this.state_ = 'reloading';
    this.stateT = 0;
    this.stateDur = base * handling;
    this.dryFireLatch = false;
    this._rackMalf = false;
    this._shellReload = def.reloadStyle === 'shell';

    if (this._shellReload) {
      this._shellReloadStep = 0;
      this._shellStepDuration = Math.max(0.2, def.reload.shellStep || 0.5) * handling;
      this.stateDur = this._shellStepDuration;
      this._queueShellReloadEvents();
      return;
    }

    // Detachable-magazine swap: ammunition transfers exactly once, at completion.
    const audio = this.game.audio;
    const ev = [];
    ev.push({ t: 0.02, fn: () => audio.wpnRaise(0) });
    ev.push({ t: this.stateDur * 0.18, fn: () => audio.wpnMagOut(0) });
    ev.push({ t: this.stateDur * 0.55, fn: () => audio.wpnMagIn(0) });
    if (dry) ev.push({ t: this.stateDur * 0.78, fn: () => audio.wpnBolt(0) });
    ev.push({ t: this.stateDur * 0.92, fn: () => audio.wpnClick(1900, 0.35) });
    ev.forEach(e => this.reloadEvents.push({ t: e.t, fired: false, fn: e.fn }));
  }

  _finishReload() {
    const st = this.st, def = this.def;
    if (this._rackMalf) {
      this._rackMalf = false;
      st.malf = false;
      this.state_ = 'ready';
      this._shellReload = false;
      return;
    }
    const need = Math.max(0, def.magSize - st.mag);
    const take = Math.min(need, Math.max(0, st.reserve));
    st.mag += take;
    st.reserve -= take;
    this.state_ = 'ready';
    this._shellReload = false;
    const shell = this.model.userData.reloadShell;
    if (shell) shell.visible = false;
  }

  _finishShellStep(overshoot = 0) {
    const st = this.st, def = this.def;
    if (st.mag < def.magSize && st.reserve > 0) {
      st.mag++;
      st.reserve--;
      this._shellReloadStep++;
    }
    if (st.mag >= def.magSize || st.reserve <= 0) {
      this.state_ = 'ready';
      this.stateT = 0;
      this._shellReload = false;
      this.reloadEvents.length = 0;
      const shell = this.model.userData.reloadShell;
      if (shell) shell.visible = false;
      return;
    }
    this.stateT = Math.max(0, overshoot);
    this.stateDur = this._shellStepDuration;
    this._queueShellReloadEvents();
  }

  tryFire(now, triggerDown) {
    const down = !!triggerDown;
    if (this.game.state !== 'playing') {
      this.triggerWasDown = false;
      this.triggerBlockedUntilRelease = true;
      for (const st of Object.values(this.state)) st.burstRemaining = 0;
      return;
    }

    const wasDown = this.triggerWasDown;
    const freshPress = down && !wasDown;
    this.triggerWasDown = down;
    if (!down) {
      this.triggerBlockedUntilRelease = false;
      this.dryFireLatch = false;
    } else if (this.triggerBlockedUntilRelease) {
      return;
    }

    const def = this.def, st = this.st;
    const player = this.game.player;
    const validModes = def.fireModes || [def.auto ? 'auto' : 'semi'];
    const mode = validModes.includes(st.fireMode) ? st.fireMode : (def.defaultFireMode || 'semi');
    st.fireMode = mode;

    // Tube-fed weapons can be topped up shell-by-shell and interrupted as soon
    // as a round is available. Detachable-magazine reloads remain locked.
    if (this.state_ === 'reloading') {
      if (this._shellReload && freshPress && st.mag > 0 && !player.sprinting) {
        this._shellReload = false;
        this.state_ = 'ready';
        this.stateT = 0;
        this.reloadEvents.length = 0;
        const shell = this.model.userData.reloadShell;
        if (shell) shell.visible = false;
      } else {
        return;
      }
    }
    if (this.state_ !== 'ready' || player.sprinting) {
      st.burstRemaining = 0;
      return;
    }

    // Semi requires a new press; burst arms a finite queue; auto repeats only
    // while held. A burst is deliberately allowed to finish after release.
    if (mode === 'burst' && freshPress && st.burstRemaining === 0) {
      st.burstRemaining = Math.max(1, def.burstCount || 3);
    }
    const burstActive = mode === 'burst' && st.burstRemaining > 0;
    const canFire = mode === 'auto' ? down : (mode === 'burst' ? burstActive : freshPress);
    if (!canFire) return;
    if (now < this.nextShotAt) return;

    if (st.malf) {
      st.burstRemaining = 0;
      if (!this.malfLatch) {
        this.game.audio.wpnClick(320, 0.5); // dead click
        this.malfLatch = true;
        this.nextShotAt = now + 0.25;
      }
      return;
    }
    if (st.mag <= 0) {
      st.burstRemaining = 0;
      if (!this.dryFireLatch) {
        this.game.audio.dryFire();
        this.dryFireLatch = true;
        this.nextShotAt = now + 0.3;
      }
      return;
    }

    const shotInterval = mode === 'semi' ? (def.semiDelay || 60 / def.rpm) : 60 / def.rpm;
    this.nextShotAt = now + shotInterval;
    st.mag--;
    if (mode === 'burst') st.burstRemaining = Math.max(0, st.burstRemaining - 1);
    if (this.model.userData.pump) this.pumpT = 0.18;
    this.dryFireLatch = false;
    this.game.stats.shots++;

    // --- shot direction: camera forward + dispersion cone ---
    const cam = this.game.camera;
    cam.getWorldDirection(this._camDir);
    const speed = player.speed;
    const moving = speed > 0.6;
    const s = def.spread;
    let spread = (this.adsT > 0.6 ? THREE.MathUtils.lerp(s.ads, s.adsMove, Math.min(1, speed / 2)) : THREE.MathUtils.lerp(s.hip, s.hipMove, Math.min(1, speed / 3.2)));
    spread += st.bloom;
    spread *= player.spreadMultiplier();
    if (!player.onGround) spread *= 2.4;

    this._right.set(1, 0, 0).applyQuaternion(cam.quaternion);
    this._up.set(0, 1, 0).applyQuaternion(cam.quaternion);
    const a = Math.random() * Math.PI * 2;
    const r = Math.sqrt(Math.random()) * spread;
    this._shotDir.copy(this._camDir)
      .addScaledVector(this._right, Math.cos(a) * r)
      .addScaledVector(this._up, Math.sin(a) * r)
      .normalize();

    // muzzle world position
    const muzzleObj = this.model.userData.muzzle;
    muzzleObj.getWorldPosition(this._muzzleWorld);

    // bloom + heat
    st.bloom = Math.min(s.bloomMax, st.bloom + s.bloomPerShot);
    st.heat = Math.min(20, st.heat + 1);
    // hot guns jam: rare when clean, more likely soaked in heat
    const jamChance = st.heat > 14 ? 0.02 : st.heat > 9 ? 0.006 : 0.002;
    if (Math.random() < jamChance) st.malf = true;

    // recoil into the camera (player applies + recovers)
    const rec = def.recoil;
    st.shotIdx = (st.shotIdx || 0) + 1;
    const si = st.shotIdx;
    // signature curve: mild first round, strong early climb, settled group after
    const ramp = si <= 1 ? 0.72 : si <= 6 ? 0.95 + si * 0.05 : 0.9;
    const yawSig = Math.sin(si * (def.id === 'vx4' ? 1.9 : def.id === 'p9' ? 2.3 : 3.1))
      * (def.id === 'mr7' ? 0.25 : 0.8);
    player.addRecoil(
      rec.pitch * ramp * (0.92 + Math.random() * 0.16),
      rec.yaw * yawSig + (Math.random() - 0.5) * rec.yaw * 0.5
    );
    this.kickZ += rec.kickZ;
    this.kickPitch += rec.kickPitch;

    // the operator's body absorbs the shot too, not just the view model
    if (this.game.body && this.game.body.built) {
      this.game.body.addRecoil(THREE.MathUtils.clamp(rec.kickPitch / 0.22, 0.15, 1));
    }

    // audio + visuals
    this.game.addShake(def.shake != null ? def.shake : 0.045);
    this.game.audio.gunshot(def.sound, null);
    this.game.emitNoise(player.headPos, def.noiseRadius, 'gunshot');
    this.game.particles.muzzleFlash(this._muzzleWorld, this._shotDir, true, def.muzzleScale || 1);
    if (st.heat > 6) this.game.particles.gunSmoke(this._muzzleWorld, this._shotDir);
    this.game.audio.casingDrop(null, 0.28);
    this._ejectCasing();

    // simulation
    if (def.pellets) {
      // shotgun: independent cone roll per pellet, hard range cap
      for (let i = 0; i < def.pellets; i++) {
        const ap = Math.random() * Math.PI * 2;
        const rp = Math.sqrt(Math.random()) * spread;
        this._pelletDir.copy(this._camDir)
          .addScaledVector(this._right, Math.cos(ap) * rp)
          .addScaledVector(this._up, Math.sin(ap) * rp)
          .normalize();
        this._hitscan(this._muzzleWorld, this._pelletDir, def.pelletRange || 60);
      }
    } else if (def.projectile) {
      const p = new Projectile(def, this._muzzleWorld.clone(), this._shotDir.clone(), this.game);
      this.projectiles.push(p);
    } else {
      this._hitscan(this._muzzleWorld, this._shotDir, 300);
    }
  }

  _ejectCasing() {
    const cam = this.game.camera;
    const port = this.model.userData.port;
    port.getWorldPosition(_p1);
    _n1.set(1, 0.6, 0.2).applyQuaternion(cam.quaternion).multiplyScalar(1.6 + Math.random());
    this.game.particles.debris.spawn(_p1, _n1, this.def.casingSize || 0.018, _casingColor, 1.4, 16);
  }

  /**
   * Hitscan with glass penetration: rays pass through breakable panes
   * (shattering them) and keep going.
   */
  _hitscan(origin, dir, maxRange) {
    const g = this.game;
    this._penMult = 1;
    let from = origin;
    let remaining = maxRange;
    const finalPoint = _p1.copy(origin).addScaledVector(dir, maxRange);
    let woodPenetrated = false;

    // Each pass resolves the nearest candidate across entities, lamps, range
    // targets and world geometry. A wall always wins when it is nearer.
    for (let pass = 0; pass < 4 && remaining > 0.1; pass++) {
      let nearest = remaining;
      let hitKind = null;
      let bestEnemy = null, bestZone = null, bestTarget = null, bestShoot = null, bestVehicle = null;

      for (const e of g.enemies.list) {
        if (!e.alive) continue;
        const d = rayAABBLocal(from, dir, e.box.min, e.box.max, nearest, _local);
        if (d !== null && d < nearest) {
          nearest = d; hitKind = 'enemy'; bestEnemy = e; bestZone = zoneFromLocal(_local, e);
          bestTarget = null; bestShoot = null;
        }
      }
      if (g.vehicles && g.vehicles.list) {
        for (const vehicle of g.vehicles.list) {
          if (vehicle.hp <= 0) continue;
          const hit = vehicle.visibleHit(from, dir, nearest);
          if (hit && hit.dist < nearest) {
            nearest = hit.dist; hitKind = 'vehicle'; bestVehicle = vehicle;
            bestEnemy = null; bestTarget = null; bestShoot = null;
          }
        }
      }
      for (const target of g.world.rangeTargets) {
        const hit = target.rayTest(from, dir, nearest);
        if (hit && hit.dist < nearest) {
          nearest = hit.dist; hitKind = 'target'; bestTarget = target;
          bestEnemy = null; bestShoot = null; bestVehicle = null;
        }
      }
      for (const sh of g.world.shootables) {
        if (sh.dead) continue;
        _oc.copy(sh.pos).sub(from);
        const tca = _oc.dot(dir);
        if (tca < 0 || tca >= nearest) continue;
        const d2 = _oc.lengthSq() - tca * tca;
        if (d2 > sh.r * sh.r) continue;
        const d0 = tca - Math.sqrt(sh.r * sh.r - d2);
        if (d0 >= 0 && d0 < nearest) {
          nearest = d0; hitKind = 'shootable'; bestShoot = sh;
          bestEnemy = null; bestTarget = null; bestVehicle = null;
        }
      }

      const worldLimit = Math.min(remaining, nearest + 0.001);
      const worldHit = g.physics.raycast(from, dir, worldLimit);
      if (worldHit && worldHit.dist <= nearest) {
        const c = worldHit.collider;
        if (c.breakable) {
          g.world.breakGlass(c);
          g.particles.glassBurst(worldHit.point, worldHit.normal);
          g.audio.impact('glass', worldHit.point);
          g.emitNoise(worldHit.point, 30, 'glass');
          if ((this.def.penetration || 0) >= 0.18 && pass < 3) {
            this._penMult *= 0.85;
            from = _p3.copy(worldHit.point).addScaledVector(dir, 0.06);
            remaining -= worldHit.dist + 0.06;
            continue;
          }
          finalPoint.copy(worldHit.point);
          break;
        }
        if (c.material === 'wood' && !woodPenetrated && (this.def.penetration || 0) >= 0.42 && pass < 3) {
          g.particles.impact(worldHit.point, worldHit.normal, 'wood', 0.8);
          g.audio.impact('wood', worldHit.point);
          this._penMult *= 0.6;
          woodPenetrated = true;
          from = _p3.copy(worldHit.point).addScaledVector(dir, 0.14);
          remaining -= worldHit.dist + 0.14;
          continue;
        }
        finalPoint.copy(worldHit.point);
        g.onWorldImpact(worldHit.point, worldHit.normal, c.material, 1.2);
        break;
      }

      if (hitKind === 'enemy' && bestEnemy) {
        const point = _p2.copy(from).addScaledVector(dir, nearest);
        const dmg = this._damageAt(this.def, point.distanceTo(g.camera.position)) * this._penMult;
        g.stats.hits++;
        if (bestZone === 'head') g.stats.headshots++;
        g.enemies.damage(bestEnemy, bestZone, dmg, point, dir);
        finalPoint.copy(point);
        break;
      }
      if (hitKind === 'vehicle' && bestVehicle) {
        const point = _p2.copy(from).addScaledVector(dir, nearest);
        const damage = this._damageAt(this.def, point.distanceTo(g.camera.position)) * this._penMult;
        g.stats.hits++;
        bestVehicle.damage(damage, g, point);
        if (g.ui && g.ui.hitMarker) g.ui.hitMarker(false);
        finalPoint.copy(point);
        break;
      }
      if (hitKind === 'target' && bestTarget) {
        const point = _p2.copy(from).addScaledVector(dir, nearest);
        bestTarget.hit();
        g.audio.wpnClick(1800, 0.4);
        g.particles.impact(point, _n1.copy(dir).negate(), 'metal', 0.6);
        finalPoint.copy(point);
        break;
      }
      if (hitKind === 'shootable' && bestShoot) {
        const point = _p2.copy(from).addScaledVector(dir, nearest);
        bestShoot.dead = true;
        bestShoot.light.userData.dead = true;
        bestShoot.light.intensity = 0;
        if (bestShoot.bulb) bestShoot.bulb.material = g.world.mat.burntBulb;
        g.particles.impact(point, _n1.copy(dir).negate(), 'metal', 1.4);
        g.audio.impact('metal', point, 1.4);
        g.audio.wpnClick(140, 0.6);
        g.emitNoise(point, 10, 'impact');
        from = _p3.copy(point).addScaledVector(dir, 0.06);
        remaining -= nearest + 0.06;
        continue;
      }
      break; // unobstructed to the range limit
    }

    g.particles.tracer(this._muzzleWorld, finalPoint);
  }

  _damageAt(def, dist) {
    const f = def.falloff;
    const k = dist <= f.near ? 1 : Math.max(f.min, 1 - (dist - f.near) / (f.far - f.near) * (1 - f.min));
    return def.damage * k;
  }

  // -------------------------------------------------------------------------
  update(dt, now, player) {
    const g = this.game;
    const def = this.def, st = this.st;

    // ---- breathing sway on the aimed camera ----
    if (this.isAds() && g.state === 'playing') {
      const t = g.time;
      const fatigue = 1 + (1 - player.stamina / 100) * 2.2 + (player.health < 40 ? 1.2 : 0);
      const amp = 0.00042 * fatigue * (player.armInjury > 0 ? 1.8 : 1) * (1 + (g.suppress || 0) * 3.5);
      g.camera.rotation.x += Math.sin(t * 1.7) * amp + Math.sin(t * 3.9 + 1.7) * amp * 0.45;
      g.camera.rotation.y += Math.cos(t * 1.3 + 0.6) * amp * 0.6;
    }

    // ---- projectiles ----
    for (let i = this.projectiles.length - 1; i >= 0; i--) {
      const p = this.projectiles[i];
      p.update(dt);
      if (p.dead) this.projectiles.splice(i, 1);
    }

    // ---- bloom / heat recovery ----
    st.bloom = Math.max(0, st.bloom - def.spread.bloomRecover * dt);
    if (st.bloom <= 0.0001 && this.state_ === 'ready') st.shotIdx = 0;
    st.heat = Math.max(0, st.heat - dt * 1.4);

    // ---- state machine (reload / swap timelines) ----
    this.stateT += dt;
    if (this.state_ === 'reloading') {
      for (const ev of this.reloadEvents) {
        if (!ev.fired && this.stateT >= ev.t) { ev.fired = true; ev.fn(); }
      }
      if (this.stateT >= this.stateDur) {
        if (this._shellReload) {
          const overshoot = this.stateT - this.stateDur;
          this._finishShellStep(overshoot);
        } else {
          this._finishReload();
          this.reloadEvents.length = 0;
          this.stateT = 0;
        }
      }
    } else if (this.state_ === 'stowing') {
      if (this.stateT >= this.stateDur) {
        this.models[this.currentId].visible = false;
        this.currentId = this.pendingSelect || 'vx4';
        this.pendingSelect = null;
        this.state[this.currentId].burstRemaining = 0;
        this.models[this.currentId].visible = true;
        this.state_ = 'drawing';
        this.stateT = 0;
        const newDef = WEAPON_DEFS[this.currentId];
        this.stateDur = (0.42 / (newDef.handling || 1)) * player.handlingMultiplier();
        g.audio.wpnRaise();
      }
    } else if (this.state_ === 'drawing') {
      if (this.stateT >= this.stateDur) {
        this.state_ = 'ready'; this.stateT = 0; this.nextShotAt = now;
        const queued = this.queuedSelect;
        this.queuedSelect = null;
        if (queued && queued !== this.currentId) this.select(queued);
      }
    }

    // ---- ADS ----
    const wantsAds = g.input.mouse2 && this.state_ === 'ready' && !player.sprinting && player.speed < 4.2;
    const adsSpeed = 1 / (def.adsTime * player.handlingMultiplier());
    this.adsT = THREE.MathUtils.clamp(this.adsT + (wantsAds ? adsSpeed : -adsSpeed * 1.3) * dt, 0, 1);
    // camera FOV
    const baseFov = g.settings.fov;
    g.setActiveFov(THREE.MathUtils.lerp(baseFov, def.adsFov, this.easeInOut(this.adsT)));

    // ---- sprint pose ----
    const wantsSprint = player.sprinting && player.speed > 1.2;
    this.sprintT = THREE.MathUtils.clamp(this.sprintT + (wantsSprint ? 5 : -6) * dt, 0, 1);

    // ---- procedural pose target ----
    const model = this.model;
    const adsPos = _adsPos.set(0, -def.sightY - 0.008, -0.24);
    const sprintPos = _sprintPos.set(0.02, -0.16, -0.24);
    const sprintRot = _sprintRot.set(0.28, -0.5, -0.42);

    this._targetPos.copy(this.hipPos).lerp(adsPos, this.easeInOut(this.adsT));
    this._targetRot.set(
      THREE.MathUtils.lerp(this.hipRot.x, 0, this.adsT),
      THREE.MathUtils.lerp(this.hipRot.y, 0, this.adsT),
      0
    );
    // sprint blend
    this._targetPos.lerp(sprintPos, this.sprintT);
    this._targetRot.lerp(sprintRot, this.sprintT);

    // reload pose: dip the weapon down-left and tilt; mag hand-off motion
    if (this.state_ === 'reloading') {
      const t = this.stateT / this.stateDur;
      const dip = Math.sin(Math.min(1, t) * Math.PI);        // down and back up
      const tilt = Math.sin(Math.min(1, t * 1.1) * Math.PI); // roll
      this._targetPos.x += -0.045 * dip * (1 - this.adsT * 0.5);
      this._targetPos.y += -0.075 * dip;
      this._targetPos.z += 0.05 * dip;
      this._targetRot.x += 0.42 * dip;
      this._targetRot.z += 0.4 * tilt;
      this._targetRot.y += -0.18 * dip;
      // magazine visual: drops out and comes back (models without a tagged
      // magazine — pistols, shotgun shells — simply skip this detail)
      const mag = model.userData.mag;
      if (mag) {
        const magDrop = t < 0.18 ? 0 : t < 0.32 ? (t - 0.18) / 0.14 : t < 0.5 ? 1 : t < 0.62 ? 1 - (t - 0.5) / 0.12 : 0;
        mag.position.y = mag.userData.baseY === undefined ? (mag.userData.baseY = mag.position.y) : mag.userData.baseY;
        mag.position.y = mag.userData.baseY - magDrop * 0.35;
        mag.visible = !(t > 0.2 && t < 0.5);
      }
    } else if (model.userData.mag) {
      model.userData.mag.visible = true;
      if (model.userData.mag.userData.baseY !== undefined) model.userData.mag.position.y = model.userData.mag.userData.baseY;
    }

    // The support hand leaves the fore-end for a short, controlled reload
    // reach; tube-fed weapons bring the visible shell to the loading port.
    const support = model.userData.supportHand;
    const supportBase = model.userData.supportBase;
    const reloadPhase = this.state_ === 'reloading'
      ? THREE.MathUtils.clamp(this.stateT / Math.max(0.001, this.stateDur), 0, 1) : 0;
    const reach = this.state_ === 'reloading' ? Math.sin(reloadPhase * Math.PI) : 0;
    if (support && supportBase) {
      support.position.set(
        supportBase.x - 0.04 * reach,
        supportBase.y - 0.065 * reach,
        supportBase.z + (def.klass === 'SIDEARM' ? 0.1 : def.reloadStyle === 'shell' ? 0.09 : 0.19) * reach
      );
    }
    const reloadShell = model.userData.reloadShell;
    if (reloadShell) {
      const shellT = this._shellReload && this.state_ === 'reloading' ? reloadPhase : 0;
      reloadShell.visible = shellT > 0.28 && shellT < 0.88;
      reloadShell.position.set(0.068 * (1 - shellT), -0.058 + 0.016 * shellT, -0.19);
    }
    this.pumpT = Math.max(0, this.pumpT - dt);
    const pump = model.userData.pump;
    if (pump && pump.userData.baseZ !== undefined) {
      const p = this.pumpT > 0 ? Math.sin((1 - this.pumpT / 0.18) * Math.PI) * 0.035 : 0;
      pump.position.z = pump.userData.baseZ + p;
    }
    // stow / draw dip
    if (this.state_ === 'stowing') {
      const t = Math.min(1, this.stateT / this.stateDur);
      this._targetPos.y -= 0.35 * t;
      this._targetRot.x += 0.5 * t;
    } else if (this.state_ === 'drawing') {
      const t = Math.min(1, this.stateT / this.stateDur);
      this._targetPos.y -= 0.35 * (1 - t);
      this._targetRot.x += 0.5 * (1 - t);
    }

    // ---- head bob + landing dip + sway spring ----
    const bob = player.weaponBob(); // {x,y} small offsets
    this._targetPos.x += bob.x * (1 - this.adsT * 0.85);
    this._targetPos.y += bob.y * (1 - this.adsT * 0.85);

    this.landDip = THREE.MathUtils.lerp(this.landDip, player.landImpulse, 1 - Math.exp(-14 * dt));
    this._targetPos.y -= this.landDip * 0.045;
    this._targetRot.x += this.landDip * 0.16;

    // look sway (weapon trails camera rotation)
    // A braced stance visibly settles the weapon, not just the crosshair.
    const stab = player.stabilityMultiplier ? player.stabilityMultiplier() : 1;
    const swayK = 26, swayD = 9;
    this.swayVX += (-player.lookDeltaX * 0.02 * swayK * stab - this.swayX * swayK - this.swayVX * swayD) * dt;
    this.swayVY += (-player.lookDeltaY * 0.02 * swayK * stab - this.swayY * swayK - this.swayVY * swayD) * dt;
    const swayCap = 0.06 * Math.max(0.35, stab);
    this.swayX = THREE.MathUtils.clamp(this.swayX + this.swayVX * dt, -swayCap, swayCap);
    this.swayY = THREE.MathUtils.clamp(this.swayY + this.swayVY * dt, -swayCap, swayCap);
    this._targetPos.x += this.swayX * (1 - this.adsT * 0.9);
    this._targetPos.y += this.swayY * (1 - this.adsT * 0.9);
    this._targetRot.y += -this.swayX * 2.2;
    this._targetRot.z += this.swayX * 1.4;
    this._targetRot.x += this.swayY * 1.6;

    // ---- recoil kick spring on the view model ----
    const rec = def.recoil.recover;
    this.kickZ = THREE.MathUtils.lerp(this.kickZ, 0, 1 - Math.exp(-rec * dt));
    this.kickPitch = THREE.MathUtils.lerp(this.kickPitch, 0, 1 - Math.exp(-rec * dt));
    this._targetPos.z += this.kickZ;
    this._targetRot.x += this.kickPitch;

    // ---- smooth toward target (faster when ads for responsiveness) ----
    const k = this.adsT > 0.5 ? 16 : 11;
    const f = 1 - Math.exp(-k * dt);
    this.rig.position.lerp(this._targetPos, f);
    this.rig.rotation.x = THREE.MathUtils.lerp(this.rig.rotation.x, this._targetRot.x, f);
    this.rig.rotation.y = THREE.MathUtils.lerp(this.rig.rotation.y, this._targetRot.y, f);
    this.rig.rotation.z = THREE.MathUtils.lerp(this.rig.rotation.z, this._targetRot.z, f);

    // idle breathing when nearly still
    const still = player.speed < 0.4 && this.state_ === 'ready' ? 1 : 0;
    this.bobT += dt;
    if (still > 0) {
      const br = Math.sin(this.bobT * 1.4) * 0.0022 + Math.sin(this.bobT * 0.9) * 0.0015;
      this.rig.position.y += br * (1 - this.adsT * 0.4);
      this.rig.rotation.z += Math.sin(this.bobT * 0.7) * 0.0016;
    }

    // hide the whole rig while dead / menus
    this.rig.visible = g.state === 'playing';
  }

  easeInOut(t) { return t * t * (3 - 2 * t); }

  /** Crosshair spread in pixels-ish units for the HUD. */
  currentSpreadDegrees() {
    const def = this.def, st = this.st;
    const player = this.game.player;
    const s = def.spread;
    const speed = player.speed;
    let spread = (this.adsT > 0.6 ? THREE.MathUtils.lerp(s.ads, s.adsMove, Math.min(1, speed / 2)) : THREE.MathUtils.lerp(s.hip, s.hipMove, Math.min(1, speed / 3.2)));
    spread += st.bloom;
    spread *= player.spreadMultiplier();
    if (!player.onGround) spread *= 2.4;
    return spread / DEG;
  }

  isAds() { return this.adsT > 0.6; }
}

const _casingColor = new THREE.Color(0.72, 0.55, 0.3);
const _adsPos = new THREE.Vector3();
const _sprintPos = new THREE.Vector3();
const _sprintRot = new THREE.Vector3();
const _p2 = new THREE.Vector3();
const _p3 = new THREE.Vector3();

const _finishColor = new THREE.Color();
