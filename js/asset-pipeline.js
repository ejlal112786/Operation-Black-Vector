/**
 * asset-pipeline.js
 * Minimal, opt-in GLB path for the existing game scene. It reuses the game's
 * Three.js renderer/scene and imports the local r160 GLTFLoader only on demand,
 * so an unavailable optional asset never prevents the base game from booting.
 */
import * as THREE from 'three';

function finiteVector(v) {
  return v && Number.isFinite(v.x) && Number.isFinite(v.y) && Number.isFinite(v.z);
}

function loadedAssetStats(root, gltf) {
  const geometries = new Set();
  const materials = new Set();
  const textures = new Set();
  let meshCount = 0;
  let skinnedMeshCount = 0;
  let vertexCount = 0;
  let triangleCount = 0;
  let meshesWithNormals = 0;
  let meshesWithUV0 = 0;

  root.traverse((object) => {
    if (!object.isMesh) return;
    meshCount++;
    if (object.isSkinnedMesh) skinnedMeshCount++;
    const geometry = object.geometry;
    if (geometry) {
      geometries.add(geometry);
      const positions = geometry.getAttribute('position');
      if (positions) {
        vertexCount += positions.count;
        triangleCount += (geometry.index ? geometry.index.count : positions.count) / 3;
      }
      if (geometry.getAttribute('normal')) meshesWithNormals++;
      if (geometry.getAttribute('uv')) meshesWithUV0++;
    }
    const list = Array.isArray(object.material) ? object.material : [object.material];
    for (const material of list) {
      if (!material) continue;
      materials.add(material);
      for (const value of Object.values(material)) {
        if (value && value.isTexture) textures.add(value);
      }
    }
  });

  const json = gltf.parser && gltf.parser.json ? gltf.parser.json : {};
  const externalUris = [
    ...(json.buffers || []),
    ...(json.images || []),
  ].map((item) => item.uri).filter(Boolean);

  return {
    meshCount,
    geometryCount: geometries.size,
    vertexCount,
    triangleCount: Math.round(triangleCount),
    materialCount: materials.size,
    textureCount: textures.size,
    meshesWithNormals,
    meshesWithUV0,
    skinnedMeshCount,
    skinJointCount: (json.skins || []).reduce((sum, skin) => sum + (skin.joints || []).length, 0),
    embeddedImageCount: (json.images || []).filter((image) => image.bufferView != null).length,
    externalUris,
    animations: (gltf.animations || []).map((clip) => ({ name: clip.name, duration: clip.duration, tracks: clip.tracks.length })),
    gltfVersion: json.asset && json.asset.version ? json.asset.version : null,
  };
}

function disposeGLTF(gltf) {
  const geometries = new Set();
  const materials = new Set();
  const textures = new Set();
  const roots = gltf && gltf.scenes && gltf.scenes.length ? gltf.scenes : (gltf && gltf.scene ? [gltf.scene] : []);

  for (const root of roots) {
    root.traverse((object) => {
      if (object.geometry) geometries.add(object.geometry);
      const list = Array.isArray(object.material) ? object.material : [object.material];
      for (const material of list) {
        if (!material) continue;
        materials.add(material);
        for (const value of Object.values(material)) {
          if (value && value.isTexture) textures.add(value);
        }
      }
    });
  }
  for (const geometry of geometries) geometry.dispose();
  for (const material of materials) material.dispose();
  for (const texture of textures) texture.dispose();
}

export class GLBAssetPipeline {
  constructor(game) {
    this.game = game;
    this.loader = null;
    this.loaderPromise = null;
    this.records = new Map();
    this.pending = new Map();
  }

  async _getLoader() {
    if (this.loader) return this.loader;
    if (!this.loaderPromise) {
      this.loaderPromise = import('three/addons/loaders/GLTFLoader.js')
        .then(({ GLTFLoader }) => {
          if (typeof GLTFLoader !== 'function') throw new Error('Local GLTFLoader module did not export GLTFLoader.');
          this.loader = new GLTFLoader();
          return this.loader;
        })
        .catch((error) => {
          this.loaderPromise = null;
          throw new Error(`Could not initialize the local Three.js r160 GLTFLoader: ${error && error.message ? error.message : error}`);
        });
    }
    return this.loaderPromise;
  }

  async loadGLTF(url, { onProgress = null } = {}) {
    let resolved;
    try {
      resolved = new URL(url, document.baseURI);
    } catch (error) {
      throw new Error(`Invalid GLB asset URL "${url}": ${error && error.message ? error.message : error}`);
    }
    if (!/^https?:$/.test(resolved.protocol) || resolved.origin !== location.origin) {
      throw new Error(`Refusing non-local model URL "${resolved.href}"; game assets must be same-origin and self-hosted.`);
    }

    const loader = await this._getLoader();
    const start = performance.now();
    return new Promise((resolve, reject) => {
      loader.load(
        resolved.href,
        (gltf) => resolve({ gltf, url: resolved.href, loadMs: performance.now() - start }),
        (event) => {
          const loaded = Number(event && event.loaded) || 0;
          const total = Number(event && event.total) || 0;
          if (onProgress) {
            try {
              onProgress({ loaded, total, percent: total > 0 ? Math.min(100, loaded / total * 100) : null });
            } catch (error) {
              console.warn('[asset-pipeline] progress callback failed:', error);
            }
          }
        },
        (error) => reject(error || new Error('The GLTFLoader reported an unknown loading error.')),
      );
    }).catch((error) => {
      const detail = error && error.message ? error.message : String(error);
      throw new Error(`GLB load failed for ${resolved.href}: ${detail}`);
    });
  }

  async showPreview(id, url, {
    targetHeight = 1.25,
    distance = 4,
    rotationY = Math.PI,
    animation = 0,
    onProgress = null,
    showcaseLight = true,
  } = {}) {
    if (!id) throw new Error('A stable asset id is required.');
    this.remove(id);
    const token = {};
    this.pending.set(id, token);

    let gltf = null;
    try {
      const loaded = await this.loadGLTF(url, { onProgress });
      gltf = loaded.gltf;
      if (this.pending.get(id) !== token) {
        disposeGLTF(gltf);
        return { cancelled: true, id };
      }

      const model = gltf.scene || (gltf.scenes && gltf.scenes[0]);
      if (!model) throw new Error('GLB parsed successfully but contains no display scene.');
      const sourceBounds = new THREE.Box3().setFromObject(model);
      const sourceSize = sourceBounds.getSize(new THREE.Vector3());
      const sourceCenter = sourceBounds.getCenter(new THREE.Vector3());
      if (!finiteVector(sourceSize) || sourceBounds.isEmpty() || sourceSize.y <= 1e-6) {
        throw new Error('GLB scene bounds are empty or have no usable height.');
      }

      const fitScale = targetHeight / sourceSize.y;
      const normalized = new THREE.Group();
      normalized.name = `${id}-normalized-model`;
      normalized.scale.setScalar(fitScale);
      normalized.position.set(
        -sourceCenter.x * fitScale,
        -sourceBounds.min.y * fitScale,
        -sourceCenter.z * fitScale,
      );
      normalized.add(model);

      const display = new THREE.Group();
      display.name = `${id}-showcase`;
      display.rotation.y = rotationY;
      display.add(normalized);

      const camera = this.game.camera;
      camera.updateMatrixWorld(true);
      const forward = camera.getWorldDirection(new THREE.Vector3()).normalize();
      const placement = camera.position.clone().addScaledVector(forward, distance);
      placement.y -= targetHeight * 0.5;
      display.position.copy(placement);

      // A local point light makes the test asset inspectable in the game's night
      // renderer without changing the world lights or any source GLB materials.
      if (showcaseLight) {
        const light = new THREE.PointLight(0xffe6c5, 26, 8, 2);
        light.name = `${id}-temporary-showcase-light`;
        light.position.set(0.3, targetHeight * 0.9, 1.5);
        display.add(light);
      }

      const stats = loadedAssetStats(model, gltf);
      const mixer = gltf.animations && gltf.animations.length ? new THREE.AnimationMixer(model) : null;
      let activeAnimation = null;
      if (mixer) {
        const clip = typeof animation === 'string'
          ? gltf.animations.find((candidate) => candidate.name === animation)
          : gltf.animations[animation];
        if (clip) {
          mixer.clipAction(clip).reset().play();
          activeAnimation = clip.name;
        }
      }

      this.game.scene.add(display);
      const result = {
        id,
        url: loaded.url,
        loadMs: Number(loaded.loadMs.toFixed(2)),
        targetHeight,
        sourceBounds: {
          min: sourceBounds.min.toArray(),
          max: sourceBounds.max.toArray(),
          size: sourceSize.toArray(),
        },
        normalizationScale: fitScale,
        placement: display.position.toArray(),
        activeAnimation,
        stats,
      };
      this.records.set(id, { id, gltf, model, display, mixer, result });
      this.pending.delete(id);
      return result;
    } catch (error) {
      if (gltf) disposeGLTF(gltf);
      if (this.pending.get(id) === token) this.pending.delete(id);
      throw error;
    }
  }

  update(dt) {
    if (!Number.isFinite(dt) || dt <= 0) return;
    for (const record of this.records.values()) {
      if (record.mixer) record.mixer.update(dt);
    }
  }

  remove(id) {
    const wasPending = this.pending.delete(id);
    const record = this.records.get(id);
    if (!record) return wasPending;
    this.game.scene.remove(record.display);
    if (record.mixer) {
      record.mixer.stopAllAction();
      record.mixer.uncacheRoot(record.model);
    }
    disposeGLTF(record.gltf);
    this.records.delete(id);
    return true;
  }

  clear() {
    for (const id of [...this.records.keys()]) this.remove(id);
    this.pending.clear();
  }
}
