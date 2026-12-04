/**
 * terrain.js
 * Deterministic, local-only heightfield data for the isolated foothills test.
 * This module intentionally has no Three.js dependency: terrain queries can be
 * tested separately from rendering, while the existing world/physics systems
 * consume the same sampled surface.
 */

const DEFAULT_SIZE = 240;
const DEFAULT_SPACING = 2;
const DEFAULT_SEED = 0x5eed240;

/** Graded, seeded route corridors used by the blockout and later surface masks. */
export const TERRAIN_ROUTE_LAYOUT = Object.freeze([
  Object.freeze({
    id: 'saddle-track',
    halfWidth: 4.5,
    blendRadius: 13,
    points: Object.freeze([
      Object.freeze([0, 100]), Object.freeze([0, 82]), Object.freeze([0, 54]),
      Object.freeze([0, 0]), Object.freeze([4, -40]), Object.freeze([6, -40]),
      Object.freeze([30, -64]), Object.freeze([46, -64]),
    ]),
  }),
  Object.freeze({
    id: 'east-flank-trail',
    halfWidth: 3.2,
    blendRadius: 11,
    points: Object.freeze([
      Object.freeze([0, 82]), Object.freeze([24, 68]), Object.freeze([44, 48]),
      Object.freeze([60, 26]), Object.freeze([72, 6]), Object.freeze([82, -10]),
      Object.freeze([92, -24]),
    ]),
  }),
]);

function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0;
    a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function smooth(t) { return t * t * (3 - 2 * t); }
function gauss(v, sigma) { const q = v / sigma; return Math.exp(-0.5 * q * q); }

/** Seeded, smoothly interpolated value noise on a world-space lattice. */
class ValueNoise2D {
  constructor(seed, spacing, minX, minZ, size) {
    this.spacing = spacing;
    this.minX = minX;
    this.minZ = minZ;
    this.nx = Math.ceil(size / spacing) + 3;
    this.nz = Math.ceil(size / spacing) + 3;
    this.values = new Float32Array(this.nx * this.nz);
    const random = mulberry32(seed >>> 0);
    for (let i = 0; i < this.values.length; i++) this.values[i] = random() * 2 - 1;
  }

  at(x, z) {
    const fx = (x - this.minX) / this.spacing + 1;
    const fz = (z - this.minZ) / this.spacing + 1;
    const ix = Math.max(0, Math.min(this.nx - 2, Math.floor(fx)));
    const iz = Math.max(0, Math.min(this.nz - 2, Math.floor(fz)));
    const tx = smooth(fx - ix);
    const tz = smooth(fz - iz);
    const a = this.values[iz * this.nx + ix];
    const b = this.values[iz * this.nx + ix + 1];
    const c = this.values[(iz + 1) * this.nx + ix];
    const d = this.values[(iz + 1) * this.nx + ix + 1];
    const top = a + (b - a) * tx;
    const bottom = c + (d - c) * tx;
    return top + (bottom - top) * tz;
  }
}

function rayBox(origin, direction, bounds, maxDistance) {
  let near = 0, far = maxDistance;
  for (let axis = 0; axis < 3; axis++) {
    const o = axis === 0 ? origin.x : axis === 1 ? origin.y : origin.z;
    const d = axis === 0 ? direction.x : axis === 1 ? direction.y : direction.z;
    const lo = axis === 0 ? bounds.minX : axis === 1 ? bounds.minY : bounds.minZ;
    const hi = axis === 0 ? bounds.maxX : axis === 1 ? bounds.maxY : bounds.maxZ;
    if (Math.abs(d) < 1e-12) {
      if (o < lo || o > hi) return null;
      continue;
    }
    let a = (lo - o) / d, b = (hi - o) / d;
    if (a > b) { const swap = a; a = b; b = swap; }
    near = Math.max(near, a);
    far = Math.min(far, b);
    if (near > far) return null;
  }
  return { near, far };
}

/** Two-sided Moller–Trumbore intersection against one upward-wound triangle. */
function rayTriangle(origin, direction, maxDistance,
                     ax, ay, az, bx, by, bz, cx, cy, cz, radius) {
  const e1x = bx - ax, e1y = by - ay, e1z = bz - az;
  const e2x = cx - ax, e2y = cy - ay, e2z = cz - az;
  let nx = e1y * e2z - e1z * e2y;
  let ny = e1z * e2x - e1x * e2z;
  let nz = e1x * e2y - e1y * e2x;
  const normalLength = Math.hypot(nx, ny, nz);
  if (normalLength < 1e-10) return null;
  nx /= normalLength; ny /= normalLength; nz /= normalLength;
  if (ny < 0) { nx = -nx; ny = -ny; nz = -nz; }
  const surfaceOffset = radius > 0 ? radius / Math.max(0.25, ny) : 0;
  ay += surfaceOffset; by += surfaceOffset; cy += surfaceOffset;

  const px = direction.y * e2z - direction.z * e2y;
  const py = direction.z * e2x - direction.x * e2z;
  const pz = direction.x * e2y - direction.y * e2x;
  const det = e1x * px + e1y * py + e1z * pz;
  if (Math.abs(det) < 1e-10) return null;
  const inverse = 1 / det;
  const tx = origin.x - ax, ty = origin.y - ay, tz = origin.z - az;
  const u = (tx * px + ty * py + tz * pz) * inverse;
  const epsilon = 1e-8;
  if (u < -epsilon || u > 1 + epsilon) return null;
  const qx = ty * e1z - tz * e1y;
  const qy = tz * e1x - tx * e1z;
  const qz = tx * e1y - ty * e1x;
  const v = (direction.x * qx + direction.y * qy + direction.z * qz) * inverse;
  if (v < -epsilon || u + v > 1 + epsilon) return null;
  const distance = (e2x * qx + e2y * qy + e2z * qz) * inverse;
  if (distance < -epsilon || distance > maxDistance + epsilon) return null;
  return { distance: Math.max(0, distance), nx, ny, nz };
}

/**
 * A square deterministic heightfield centred on world origin.
 *
 * Public query contract:
 *   inBounds(x,z) -> boolean
 *   heightAt(x,z) -> metres, or null outside the field
 *   normalAt(x,z,out?) -> normalized upward vector-like object, or null
 *   slopeAt(x,z) -> degrees, or null
 *   supportAt(x,z,radius,out?) -> conservative sampled actor support, or null
 *   raycast(origin,direction,maxDistance,options?) -> exact mesh-triangle hit, or null
 *   materialAt(x,z) -> neutral data region, or null
 *
 * `spacing` is configurable so a coarser/finer candidate can use the exact
 * same seeded authored function when the performance comparison is run.
 */
export class HeightfieldTerrain {
  constructor({ size = DEFAULT_SIZE, spacing = DEFAULT_SPACING, seed = DEFAULT_SEED } = {}) {
    if (!Number.isFinite(size) || size <= 0) throw new RangeError('Terrain size must be a positive finite number.');
    if (!Number.isFinite(spacing) || spacing <= 0) throw new RangeError('Terrain spacing must be a positive finite number.');
    const intervals = size / spacing;
    if (Math.abs(intervals - Math.round(intervals)) > 1e-8) {
      throw new RangeError('Terrain size must be evenly divisible by the sample spacing.');
    }

    this.size = size;
    this.spacing = spacing;
    this.seed = seed >>> 0;
    const half = size * 0.5;
    this.bounds = Object.freeze({ minX: -half, maxX: half, minZ: -half, maxZ: half });
    this.columns = Math.round(intervals) + 1;
    this.rows = this.columns;
    this.sampleCount = this.columns * this.rows;
    this.samples = new Float32Array(this.sampleCount);

    const phaseRng = mulberry32(this.seed ^ 0x1b873593);
    this._ridgePhase = (phaseRng() - 0.5) * 0.9;
    this._noiseBroad = new ValueNoise2D(this.seed ^ 0x68bc21eb, 42, this.bounds.minX, this.bounds.minZ, size);
    this._noiseFine = new ValueNoise2D(this.seed ^ 0x02e5be93, 18, this.bounds.minX, this.bounds.minZ, size);
    this.routes = TERRAIN_ROUTE_LAYOUT;
    this._routeProfiles = this.routes.map(route => ({
      id: route.id,
      halfWidth: route.halfWidth,
      blendRadius: route.blendRadius,
      points: route.points.map(([x, z]) => ({ x, z, height: this._baseHeight(x, z) })),
    }));

    let low = Infinity, high = -Infinity;
    for (let row = 0; row < this.rows; row++) {
      const z = this.bounds.minZ + row * spacing;
      for (let col = 0; col < this.columns; col++) {
        const x = this.bounds.minX + col * spacing;
        const h = this._authoredHeight(x, z);
        const index = row * this.columns + col;
        this.samples[index] = h;
        if (h < low) low = h;
        if (h > high) high = h;
      }
    }
    this.minHeight = low;
    this.maxHeight = high;
  }

  inBounds(x, z) {
    return Number.isFinite(x) && Number.isFinite(z) &&
      x >= this.bounds.minX && x <= this.bounds.maxX &&
      z >= this.bounds.minZ && z <= this.bounds.maxZ;
  }

  _baseHeight(x, z) {
    // Authored ridge system: a low southern valley, a serrated western
    // outcrop with a tilted rock face, a distinct eastern shoulder, and a
    // broad central saddle cut through the ridge. The steep-face fixture at
    // x=-66,z=30 is kept separate for repeatable Gate 2 rejection tests.
    const ridgeEnvelope = gauss(z + 40, 28);
    const ridgeWave = 0.84 + 0.16 * (0.5 + 0.5 * Math.cos(x / 41 + this._ridgePhase));
    const broadRidge = 10.5 * ridgeEnvelope * ridgeWave;
    const westShoulder = 2.3 * gauss(x + 52, 27) * gauss(z + 39, 23);
    const eastShoulder = 5.6 * gauss(x - 43, 25) * gauss(z + 28, 27);
    // A wide north-south saddle leaves a real low window through the ridge.
    const saddle = 10.0 * gauss(x - 4, 17) * gauss(z + 40, 30);
    const rockySpine = 4.2 * gauss(x + 52, 18) * gauss(z + 43, 13);
    const cliffEdge = -49 + 4 * Math.sin((x + 52) / 19) + 1.7 * Math.sin(x / 8);
    const outcropFace = 3.5 * 0.5 * (1 - Math.tanh((z - cliffEdge) / 3.8)) * gauss(x + 52, 29);
    // Deterministic bare collision fixture: a narrow shelf at x=-66.
    const steepFace = 5.0 * 0.5 * (1 + Math.tanh((x + 66) / 1.2)) * gauss(z - 30, 14);
    const southWestRoll = 3.2 * gauss(x + 78, 43) * gauss(z - 73, 38);
    const southEastRoll = 2.5 * gauss(x - 82, 46) * gauss(z - 89, 34);
    const northEastRoll = 1.7 * gauss(x - 89, 40) * gauss(z + 86, 32);
    const broadNoise = this._noiseBroad.at(x, z) * 0.35;
    const fineNoise = this._noiseFine.at(x, z) * 0.11;
    const h = 1.15 + broadRidge + westShoulder + eastShoulder - saddle + rockySpine +
      outcropFace + steepFace + southWestRoll + southEastRoll + northEastRoll + broadNoise + fineNoise;
    return Math.max(0, Math.min(18, h));
  }

  _nearestRouteSurface(x, z) {
    let nearest = null;
    let nearestDistanceSq = Infinity;
    for (const route of this._routeProfiles) {
      for (let i = 0; i < route.points.length - 1; i++) {
        const a = route.points[i], b = route.points[i + 1];
        const dx = b.x - a.x, dz = b.z - a.z;
        const lengthSq = dx * dx + dz * dz;
        const t = Math.max(0, Math.min(1, ((x - a.x) * dx + (z - a.z) * dz) / lengthSq));
        const px = a.x + dx * t, pz = a.z + dz * t;
        const ox = x - px, oz = z - pz;
        const distanceSq = ox * ox + oz * oz;
        if (distanceSq < nearestDistanceSq) {
          nearestDistanceSq = distanceSq;
          nearest = {
            id: route.id,
            halfWidth: route.halfWidth,
            blendRadius: route.blendRadius,
            distance: Math.sqrt(distanceSq),
            centerHeight: a.height + (b.height - a.height) * t,
          };
        }
      }
    }
    return nearest;
  }

  _authoredHeight(x, z) {
    const naturalHeight = this._baseHeight(x, z);
    const route = this._nearestRouteSurface(x, z);
    if (!route || route.distance >= route.blendRadius) return naturalHeight;
    const gradeBlend = 1 - smooth(route.distance / route.blendRadius);
    const trackCore = 1 - smooth(Math.min(1, route.distance / route.halfWidth));
    // The centerline follows an authored, piecewise graded profile; a broad
    // feather blends it into the landform while preserving a slight track cut.
    return Math.max(0, Math.min(18,
      naturalHeight + (route.centerHeight - naturalHeight) * gradeBlend - 0.07 * trackCore));
  }

  /** Nearest graded route corridor for future material masks and route tests. */
  routeAt(x, z) {
    if (!this.inBounds(x, z)) return null;
    const route = this._nearestRouteSurface(x, z);
    if (!route) return null;
    return {
      id: route.id,
      distance: route.distance,
      halfWidth: route.halfWidth,
      blendRadius: route.blendRadius,
      centerHeight: route.centerHeight,
    };
  }

  sampleAt(column, row) {
    if (!Number.isInteger(column) || !Number.isInteger(row) ||
        column < 0 || column >= this.columns || row < 0 || row >= this.rows) return null;
    return this.samples[row * this.columns + column];
  }

  heightAt(x, z) {
    if (!this.inBounds(x, z)) return null;
    const gx = (x - this.bounds.minX) / this.spacing;
    const gz = (z - this.bounds.minZ) / this.spacing;
    let col = Math.floor(gx), row = Math.floor(gz);
    if (col >= this.columns - 1) col = this.columns - 2;
    if (row >= this.rows - 1) row = this.rows - 2;
    const tx = gx - col, tz = gz - row;
    const h00 = this.samples[row * this.columns + col];
    const h10 = this.samples[row * this.columns + col + 1];
    const h01 = this.samples[(row + 1) * this.columns + col];
    const h11 = this.samples[(row + 1) * this.columns + col + 1];
    // Match the single-mesh renderer's a-c diagonal exactly. The returned
    // height is therefore the visible triangle surface, not a bilinear proxy.
    if (tx + tz <= 1) return h00 + tx * (h10 - h00) + tz * (h01 - h00);
    return h10 * (1 - tz) + h01 * (1 - tx) + h11 * (tx + tz - 1);
  }

  _gradientAt(x, z) {
    if (!this.inBounds(x, z)) return null;
    const gx = (x - this.bounds.minX) / this.spacing;
    const gz = (z - this.bounds.minZ) / this.spacing;
    let col = Math.floor(gx), row = Math.floor(gz);
    if (col >= this.columns - 1) col = this.columns - 2;
    if (row >= this.rows - 1) row = this.rows - 2;
    const tx = gx - col, tz = gz - row;
    const h00 = this.samples[row * this.columns + col];
    const h10 = this.samples[row * this.columns + col + 1];
    const h01 = this.samples[(row + 1) * this.columns + col];
    const h11 = this.samples[(row + 1) * this.columns + col + 1];
    // Use the selected rendered triangle's exact plane gradient rather than a
    // wider finite-difference estimate that could smooth across a steep seam.
    if (tx + tz <= 1) {
      return { dhdx: (h10 - h00) / this.spacing, dhdz: (h01 - h00) / this.spacing };
    }
    return { dhdx: (h11 - h01) / this.spacing, dhdz: (h11 - h10) / this.spacing };
  }

  normalAt(x, z, out = null) {
    const gradient = this._gradientAt(x, z);
    if (!gradient) return null;
    const nx = -gradient.dhdx, ny = 1, nz = -gradient.dhdz;
    const invLength = 1 / Math.hypot(nx, ny, nz);
    const target = out || {};
    const xNorm = nx * invLength, yNorm = ny * invLength, zNorm = nz * invLength;
    if (typeof target.set === 'function') target.set(xNorm, yNorm, zNorm);
    else { target.x = xNorm; target.y = yNorm; target.z = zNorm; }
    return target;
  }

  slopeAt(x, z) {
    const gradient = this._gradientAt(x, z);
    if (!gradient) return null;
    return Math.atan(Math.hypot(gradient.dhdx, gradient.dhdz)) * 180 / Math.PI;
  }

  /**
   * Query conservative support under a small axis-aligned actor footprint.
   * The highest sampled point prevents downhill/edge-side sink; the maximum
   * local grade lets actors reject steep faces without snapping onto them.
   */
  supportAt(x, z, radius = 0.36, out = null) {
    if (!this.inBounds(x, z) || !Number.isFinite(radius) || radius < 0) return null;
    const target = out || {};
    let maxHeight = -Infinity, minHeight = Infinity, maxSlope = -Infinity;
    let supportX = x, supportZ = z, slopeX = x, slopeZ = z;
    const offsets = radius > 0 ? [-radius, 0, radius] : [0];
    for (const dz of offsets) {
      for (const dx of offsets) {
        const sx = x + dx, sz = z + dz;
        if (!this.inBounds(sx, sz)) continue;
        const height = this.heightAt(sx, sz);
        if (height > maxHeight) { maxHeight = height; supportX = sx; supportZ = sz; }
        if (height < minHeight) minHeight = height;
        const gradient = this._gradientAt(sx, sz);
        const slope = Math.atan(Math.hypot(gradient.dhdx, gradient.dhdz)) * 180 / Math.PI;
        if (slope > maxSlope) { maxSlope = slope; slopeX = sx; slopeZ = sz; }
      }
    }
    if (!Number.isFinite(maxHeight)) return null;
    const gradient = this._gradientAt(slopeX, slopeZ);
    target.height = maxHeight;
    target.minHeight = minHeight;
    target.slope = maxSlope;
    target.supportX = supportX;
    target.supportZ = supportZ;
    target.gradientX = gradient.dhdx;
    target.gradientZ = gradient.dhdz;
    return target;
  }

  /**
   * Raycast the exact rendered triangle field using grid DDA. `radius` sweeps
   * the ray centre over a conservative parallel offset of the terrain surface.
   * The return shape is compatible with PhysicsWorld.raycast consumers.
   */
  raycast(origin, direction, maxDistance, { radius = 0 } = {}) {
    if (!origin || !direction || !Number.isFinite(maxDistance) || maxDistance < 0 ||
        !Number.isFinite(radius) || radius < 0) return null;
    const length = Math.hypot(direction.x, direction.y, direction.z);
    if (length < 1e-10) return null;
    const dir = { x: direction.x / length, y: direction.y / length, z: direction.z / length };

    if (this.inBounds(origin.x, origin.z)) {
      const height = this.heightAt(origin.x, origin.z);
      const normal = this.normalAt(origin.x, origin.z);
      const surfaceY = height + radius / Math.max(0.25, normal.y);
      const signedHeight = origin.y - surfaceY;
      const intoSurface = dir.x * normal.x + dir.y * normal.y + dir.z * normal.z < -1e-7;
      if (signedHeight < -1e-4 || (signedHeight <= 1e-4 && intoSurface)) {
        const surface = this.materialAt(origin.x, origin.z);
        return {
          dist: 0,
          point: { x: origin.x, y: origin.y, z: origin.z },
          normal: { x: normal.x, y: normal.y, z: normal.z },
          collider: { terrain: true, terrainSurface: surface,
            material: surface === 'rock' ? 'gravel' : 'soil', breakable: false },
        };
      }
    }

    const margin = radius * 4;
    const broadBounds = {
      minX: this.bounds.minX, maxX: this.bounds.maxX,
      minY: this.minHeight - margin, maxY: this.maxHeight + margin,
      minZ: this.bounds.minZ, maxZ: this.bounds.maxZ,
    };
    const interval = rayBox(origin, dir, broadBounds, maxDistance);
    if (!interval) return null;
    const entry = Math.max(0, interval.near);
    const exit = Math.min(maxDistance, interval.far);
    if (entry > exit) return null;

    const spacing = this.spacing;
    const startX = origin.x + dir.x * entry;
    const startZ = origin.z + dir.z * entry;
    const gridX = (startX - this.bounds.minX) / spacing;
    const gridZ = (startZ - this.bounds.minZ) / spacing;
    const stepX = dir.x > 1e-12 ? 1 : dir.x < -1e-12 ? -1 : 0;
    const stepZ = dir.z > 1e-12 ? 1 : dir.z < -1e-12 ? -1 : 0;
    let col = Math.floor(gridX), row = Math.floor(gridZ);
    if (stepX < 0 && Math.abs(gridX - Math.round(gridX)) < 1e-8) col--;
    if (stepZ < 0 && Math.abs(gridZ - Math.round(gridZ)) < 1e-8) row--;
    col = Math.max(0, Math.min(this.columns - 2, col));
    row = Math.max(0, Math.min(this.rows - 2, row));

    const deltaX = stepX ? spacing / Math.abs(dir.x) : Infinity;
    const deltaZ = stepZ ? spacing / Math.abs(dir.z) : Infinity;
    let nextX = stepX ? (this.bounds.minX + (stepX > 0 ? col + 1 : col) * spacing - origin.x) / dir.x : Infinity;
    let nextZ = stepZ ? (this.bounds.minZ + (stepZ > 0 ? row + 1 : row) * spacing - origin.z) / dir.z : Infinity;
    while (nextX < entry - 1e-8) nextX += deltaX;
    while (nextZ < entry - 1e-8) nextZ += deltaZ;

    const maxCells = this.columns + this.rows + 8;
    let current = entry;
    for (let visited = 0; visited < maxCells && col >= 0 && col < this.columns - 1 &&
         row >= 0 && row < this.rows - 1 && current <= exit + 1e-8; visited++) {
      const cellEnd = Math.min(nextX, nextZ, exit);
      const i00 = row * this.columns + col;
      const i10 = i00 + 1;
      const i01 = i00 + this.columns;
      const i11 = i01 + 1;
      const x0 = this.bounds.minX + col * spacing;
      const z0 = this.bounds.minZ + row * spacing;
      const h00 = this.samples[i00], h10 = this.samples[i10];
      const h01 = this.samples[i01], h11 = this.samples[i11];
      const first = rayTriangle(origin, dir, maxDistance,
        x0, h00, z0, x0, h01, z0 + spacing, x0 + spacing, h10, z0, radius);
      const second = rayTriangle(origin, dir, maxDistance,
        x0 + spacing, h10, z0, x0, h01, z0 + spacing,
        x0 + spacing, h11, z0 + spacing, radius);
      let hit = null;
      if (first && first.distance >= current - 1e-7 && first.distance <= cellEnd + 1e-7) hit = first;
      if (second && second.distance >= current - 1e-7 && second.distance <= cellEnd + 1e-7 &&
          (!hit || second.distance < hit.distance)) hit = second;
      if (hit) {
        const point = {
          x: origin.x + dir.x * hit.distance,
          y: origin.y + dir.y * hit.distance,
          z: origin.z + dir.z * hit.distance,
        };
        const normal = { x: hit.nx, y: hit.ny, z: hit.nz };
        const surface = this.materialAt(point.x, point.z);
        return {
          dist: hit.distance,
          point,
          normal,
          collider: { terrain: true, terrainSurface: surface,
            material: surface === 'rock' ? 'gravel' : 'soil', breakable: false },
        };
      }
      if (cellEnd >= exit - 1e-8) break;
      current = cellEnd;
      const crossX = nextX <= nextZ + 1e-9;
      const crossZ = nextZ <= nextX + 1e-9;
      if (crossX) { col += stepX; nextX += deltaX; }
      if (crossZ) { row += stepZ; nextZ += deltaZ; }
      if (!stepX && !stepZ) break;
    }
    return null;
  }

  /** Neutral blockout region labels for later blended surface masks. */
  materialAt(x, z) {
    if (!this.inBounds(x, z)) return null;
    const height = this.heightAt(x, z);
    const slope = this.slopeAt(x, z);
    if (slope >= 24 || height >= 13.5) return 'rock';
    if (height <= 2.4) return 'grass';
    return 'grass';
  }
}

export const TERRAIN_DEFAULTS = Object.freeze({ size: DEFAULT_SIZE, spacing: DEFAULT_SPACING, seed: DEFAULT_SEED });
