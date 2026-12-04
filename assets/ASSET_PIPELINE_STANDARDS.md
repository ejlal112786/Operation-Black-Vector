# 3D asset pipeline — acquisition and quality standards

These checks apply to future production assets added to OPERATION: BLACK VECTOR.
The Phase 1 Fox is a licensed technical sample and is **not** a quality benchmark
or production character.

## 1. Rights and provenance — required before import

- Acquire the exact file from a traceable, model-specific source page or directly
  from its credited author. Record the source URL, retrieval date, filename, and
  SHA-256; do not rely on a search-result snippet or a repository-wide default
  license.
- Check the model's own license and any separately licensed components, including
  textures, rigging, animations, scans, and embedded media. Confirm that the
  intended use (commercial/game redistribution, modification, and bundling) is
  permitted. Do not use an asset whose rights or provenance are unclear or
  conflicting.
- Put per-contributor credits, SPDX-style license identifiers where available,
  license URLs, required notices, modification notes, and redistribution
  conditions in `asset-manifest.json` and `asset-licenses.md`. Retain the source
  README/license record used for the review.
- Do not assume an author's model license grants rights to a real person's likeness,
  trademarks, logos, or third-party artwork. Resolve those separately before use.
- Do not introduce AI-generated 3D or use an account-locked source unless the owner
  has separately authorized that specific source and access.

## 2. File, path, and runtime requirements

- Prefer self-contained glTF 2.0 binary `.glb` for the first integration path. If an
  asset uses external buffers or images, document every URI and prove each resource
  resolves under the project's same-origin asset path.
- Store production models beneath `assets/models/<category>/` with a stable,
  content-hash-suffixed filename. Keep the manifest URL identical to the path used
  by runtime code, the service worker, and hosting configuration.
- Use the project's pinned Three.js core and its matching locally hosted add-ons;
  do not add a second Three.js core or a third-party CDN runtime dependency.
- Register a new model in the service-worker precache only after its path, payload,
  and offline-cache implications are reviewed. Use immutable hosting cache headers
  only when the filename changes with content.

## 3. Technical quality gate — required per asset

1. Run the Khronos glTF Validator on the exact project copy. Require zero errors;
   investigate and document every warning, info, and hint rather than silently
   accepting it. Save the report and record validator version/results in the
   manifest.
2. Inspect scene bounds, scale, up-axis, origin/pivot, handedness, materials,
   textures, UVs, normals/tangents, skin weights, skeleton, and animation names.
   Record omissions or runtime conversions; do not silently rewrite the source.
3. Load the model through the pinned local `GLTFLoader` in the real game renderer.
   Verify appearance, culling, lighting, material response, animation behavior when
   applicable, removal/disposal, missing-file handling, and unaffected controls.
4. Verify every local file returns HTTP 200 with a suitable content type, then test
   fresh service-worker installation, offline reload, and offline model loading.
   Perform a deployment check before claiming hosting/CDN/cache headers work in
   production.
5. Record file size, vertices, triangles, draw calls, materials, texture count and
   dimensions, skin/joint counts, animation clips, and measured load time. Include
   test device/browser/settings; a single desktop software-rendering sample is not
   a mobile-performance result.

## 4. Production art and performance review

- A technically valid GLB is not automatically acceptable art. Review silhouette,
  material readability, animation, scale against existing actors/props, and fit with
  the game's established visual direction before placing it in missions.
- Set numerical polygon, texture, memory, and load-time budgets only after measuring
  representative target devices. Until then, record per-asset measurements and flag
  large assets for review; do not claim an unmeasured universal budget.
- Test lower-end mobile settings and representative desktop hardware before adding
  expensive meshes, texture sets, skeletal complexity, or many simultaneous assets.
- Keep test/showcase content opt-in until the production asset has passed the art,
  licensing, performance, lifecycle, gameplay, and offline gates.

## 5. Manifest minimum fields

Each record should include a stable ID, category, intended use, project path, source
and source directory, contributor credits, component licenses and URLs, attribution
text, modification note, retrieval date, file size, SHA-256, validator/tool results,
external dependencies, geometry/material/texture/skeleton/animation summary, runtime
scale/orientation notes, and known quality limitations.
