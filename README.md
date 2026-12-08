<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="img/Asset%2022%20white.png">
    <img src="img/Asset%2022.png" alt="max.js — Three.js Editor" width="640">
  </picture>
</p>

# max.js

**max.js** is a 3ds Max plugin that embeds a Three.js viewport through WebView2. Accelerated with shared buffers and compatible with modern 3ds Max workflows, it turns Autodesk 3ds Max into a seamless Three.js work environment.

Architecture is split between viewer and standalone into two optimized paths: the fully featured live viewer inside 3ds Max for authoring and the Snapshot Builder that builds a heavily optimized version of what you see in the viewer. Further optimizations can be made after export. 

## Features

- **Fast Sync** using native callbacks, shared buffer binary deltas.
- **Relay Mode** turns the DCC into a headless scene producer for a vanilla Three.js project, with one explicit Relay button and no duplicate local render loop.
- **Three.js Renderer** with WGL2, WebGPU and WebGPU with forced WebGL.
- **Snapshot Builder** exports your scene to a deployable website in one click, with optimized packed geometry, copied assets, runtime layers, camera/look state, lighting, materials, animation, and standalone viewer files ready to host.
- **Programmable (`ctx`)** — edit the live synced scene via `ctx.maxScene` (transforms, visibility, queries) and add JS-owned objects via `ctx.js`, wired from `project.maxjs.json` and `scripts/*.js`.
- **PostFX** includes SSGI, SSR, Bloom, Toon and much more. See full list below.
- **Materials** Huge material coverage including automatic translation of 3ds Max materials.

### Quick Start

**Starting the viewer:** You can start the viewer via macroscripts in search menu called "max.js" or stop using "kill max.js" 

**Releasing project manifest:** You must save your .max file and release the manifest using "Layers" menu to save your post processing and display settings.

**Three.js Materials:** All three.js materials and nodes will be registered to Material Editor including TSL, Toon, HTML and other ones.

**Three.js Objects:** In create menu you can find max.js objects like "Audio Origin"

**GPU Viewport:** Run "max.js GPU Viewport" from the max.js menu or the viewport's shading label menu to show the viewer inside the active 3ds Max viewport, under Max's own gizmos. Run it again in that viewport to turn it off.



## Renderer

max.js exposes three stable viewer pipelines:

| Mode | Purpose |
|---|---|
| **WGL2** | Simple WebGL2 compatibility path with a small safe FX stack. |
| **WebGPU** | Main advanced renderer path for the full max.js FX stack. |
| **TSL_GL** | The WebGPU renderer on its WebGL2 backend (**Force WebGL**). Runs TSL materials and the PostFX controller without native WebGPU, and takes over when WebGPU fails to start. |

## GPU Viewport

**max.js GPU Viewport** shows the viewer's frame inside a native 3ds Max viewport. 3ds Max still draws its own gizmos, wireframe overlay and viewport labels over the frame, and the viewer camera follows that viewport.

- Start it from the **max.js** menu or the viewport's shading label menu. It opens the viewer if needed and needs a Nitrous 3D viewport in a shaded style; 3ds Max draws Wireframe and Bounding Box itself.
- The frame stays in the viewport it was started in. Running the command from another viewport moves it there; running it in the viewport that shows the frame turns it off.
- The max.js window stays out of sight while it runs; the **max.js** toggle brings it up to reach the viewer controls. **Kill max.js** ends it and the viewport returns to 3ds Max's own shading.
- MAXScript: `MaxJSViewport.on()`, `.off()`, `.toggle()` and `.status()`. `MaxJSViewport.scale` (0.1 to 1) sets the render size as a share of the viewport's.

## Scene Data

### Geometry

- Meshes, splines, and generated geometry with vertex color, normals and UV channels.
- Automatic instancing
- HTML loading as a texture or scene object. You can load webpages to viewer. (uses in-canvas API)

### Materials

Supported Max materials are extracted into a portable PBR descriptor (`materialModel`, maps, scalars) and rebuilt in Three.js for the live viewer and snapshots.

| 3ds Max material | Synced model | Notes |
|---|---|---|
| **Physical Material** | `MeshPhysicalMaterial` | Autodesk physical shading path |
| **OpenPBR Material** | `MeshPhysicalMaterial` | OpenPBR field mapping |
| **V-Ray Material** | `MeshPhysicalMaterial` | Mapped fields only; unmapped inputs are ignored |
| **glTF Material** | `MeshStandardMaterial` → `MeshPhysicalMaterial` | Promoted when clearcoat, specular, transmission, volume, or IOR extensions are enabled |
| **USD Preview Surface** | `MeshStandardMaterial` → `MeshPhysicalMaterial` | Promoted when clearcoat is used or IOR ≠ 1.5 |
| **MaterialX** | `MaterialXMaterial` | File path, inline export, or live graph |
| **Standard / legacy** | `MeshLambertMaterial` | Diffuse, opacity, self-illum, and common map slots |
| **three.js Material** | `MeshStandardMaterial`, `MeshPhysicalMaterial`, or `MeshSSSNodeMaterial` | Mode selected on the native max.js material |
| **three.js Utility** | `MeshDepthMaterial`, `MeshLambertMaterial`, `MeshMatcapMaterial`, `MeshNormalMaterial`, `MeshPhongMaterial`, `MeshBackdropNodeMaterial` | Per utility preset |
| **three.js TSL** | `MeshTSLNodeMaterial` | JS shader source and/or MaterialX compiler sub-slot |
| **three.js Toon** | `MeshToonMaterial` | Gradient, outline, and map slots |
| **Shell Material** | *(first supported sub-material)* | Walks Shell slots for a supported material above |
| **Multi/Sub-Object** | Per face/material ID | Emits per-group materials when mesh groups carry distinct IDs |

Unsupported assignments fall back to the object wire color. TSL and MaterialX compile on the active renderer path (WebGPU or WGPU forced WebGL).

### Textures

- `UberBitmap.osl` translation.
- Bitmap, video, HTML, and TSL code paths.
- MP4/WebM video textures.
- Bake override maps with `_UV1` / `_UV2` suffix routing and UV2 fallback.

### Lights And Environment

| Light Type | Shadows | Synced Parameters |
|---|---|---|
| Directional | Yes | color, intensity, bias, radius, map size |
| Point | Yes | color, intensity, distance, decay |
| Spot | Yes | color, intensity, distance, decay, angle, penumbra |
| Rect Area | No | color, intensity, width, height |
| Hemisphere | No | sky color, ground color, intensity |
| Ambient | No | color, intensity |

Environment support includes HDRI, authored Three.js sky, camera clipping, and sky/sun linking.

max.js runs on Three.js **r187**. The physical material has a **Retroreflection /
Strength** control and the Sky map has **Clouds** plus optional **Cascaded shadows**. These
settings sync live and export with snapshots. Clouds are static for consistent
playback; the existing sky lighting approximation remains. See
[migration and patch notes](web/THREE_MIGRATION.md).

## PostFX

WebGPU and TSL_GL use the unified max.js PostFX controller. WGL2 uses `webgl_basicfx.js`, a smaller compatibility stack.

Stable viewer effects include:

- SSGI
- SSR
- GTAO
- TRAA
- Motion blur
- Bloom
- Depth of field
- Toon outline
- Contact shadows
- Volumetric look controls
- Pixel, retro, CRT, film, color, exposure, and tone controls
- Shader Lab


## Snapshots

Snapshots export a standalone web package from the current 3ds Max scene.

Exported snapshot folders can include:

- `index.html` seeded only when missing, so user-authored standalone edits are not overwritten.
- `snapshot.html` as the max.js-owned standalone runtime.
- `snapshot.json` scene metadata.
- `scene.m3` packed M3 scene payload
- `scene_anim.bin` optional binary animation payload.
- `assets/` copied texture/media files.
- `project.maxjs.json` and `scripts/` for scene-local runtime replay.
- `postfx.maxjs.json` for saved look state.
- `vendor/` runtime dependencies.

Snapshot export preserves scene hierarchy, transforms, materials, textures, lights, shadows, camera state, environment, sky, animation, runtime layers, and selected viewer UI state. WebGPU and TSL_GL snapshots replay the enabled PostFX; WGL2 snapshots run without PostFX. Shader Lab loads from esm.sh, so it needs a network connection.

Enable **Scene Cameras** to export every Max camera as a static, switchable snapshot record; this does not require animation, State Sets, or Camera Sequencer. Runtime layers can switch directly while preserving the same render camera and post-FX consumers:

```js
const cameras = ctx.camera.listSceneCameras();
ctx.camera.useSceneCameraByName('Closeup', { exact: true });
ctx.camera.useSceneCamera(cameras[0]);
ctx.camera.useViewport(); // restore the originally exported view
```

`usePhysicalCamera()` and `usePhysicalCameraByName()` remain compatible aliases. **Camera Animation / Cuts** is separate and only bakes animated active-camera motion or legacy State Sets cuts.

max.js treats runtime files as plugin-owned and `index.html` as project-owned. Re-exporting should refresh the runtime and scene payload without destroying standalone edits.

The production binary contract, including units, channel encodings, MXJB deltas, and compatibility rules, is documented in [docs/M3_FORMAT.md](docs/M3_FORMAT.md).

## Relay Mode (WIP)

Relay Mode streams the same M3 full-scene baseline and live updates into a normal Three.js/Vite project. The DCC remains the level editor and source of truth; the receiving project owns rendering, gameplay, Rapier, UI, and its normal application loop. Every viewer boot starts with Relay off; the producer module and host observer are installed only after the explicit RELAY toggle. Once a relay consumer has accepted its baseline, the Max viewer stops rendering.

Use the reusable `maxjsRelay` Vite plugin and `RelayClient`; no max.js editor page is required in the receiving project.

## Runtime Layers

Scene-local runtime code lives beside the `.max` scene:

```text
scene_folder/
  scene.max
  project.maxjs.json
  scripts/
    behavior.js
    effects.js
```

Runtime layers read authored Max data through `ctx.maxScene` and create JS-owned objects through `ctx.js`. For partitioned skeletons, `ctx.rig.bind('BoneName')` returns one hierarchy-aware control whose additive `setRotationEuler()` / `setQuaternion()` calls drive every private bone copy and descendant-only skin island. Snapshot export replays project layers when `project.maxjs.json` and `scripts/` are present. Legacy projects using `inlines/` remain readable as a fallback.

Static Max meshes can be reused procedurally without duplicating them per
placement: `ctx.js.instanceFromMax()` creates a fixed-capacity runtime batch,
and `ctx.kits.capture()` turns a tagged hierarchy into reusable modules and
sockets. Follow mode keeps authoritative Multi/Sub and TSL material identity;
clone mode can isolate classic geometry/material resources once per batch.
These new batch/kit paths reject NodeMaterial cloning in v1 because Three.js
only shallow-clones its node graph; use followed instance batches rather than
one-off kit instantiation for TSL modules. See the tracked
[maxjs-runtime reference](skills/maxjs-runtime/SKILL.md#procedural-mesh-reuse-and-modular-kits)
for the modular-building workflow and snapshot boundary.

Partitioned facial morphs can be driven by channel name without object coupling: `ctx.morph.setMatching('Eye_Blink_L', weight, { clamp: true })` applies to every current or later-synced object exposing that morph, and `clearMatching()` restores each object's own authored value.

Use runtime layers for interactive behavior, particles, overlays, camera logic, UI, gameplay-style logic, and deployable scene-specific code.

Camera takeover is exclusive and transactional. Borrow the existing Max-style
viewer controls with `ctx.camera.takeOver({ controls: 'viewer' })`, or pass
`controls: 'none'` when the layer owns pointer input. Takeover wins over Viewer
Camera Lock and incoming Max camera packets; `ctx.camera.release()` or automatic
layer teardown restores the previous camera, orbit target, control mappings,
navigation settings, and lock state. A non-owner cannot steal or release the
camera. The older `useScriptMode({ enableOrbitControls: true })` spelling remains
compatible.

## Animation

Snapshot animation can include:

- Transform animation.
- Material scalar animation.
- Geometry, bone and vertex-level animation.
- Camera animation.
- Visibility tracks.
- Runtime layer animation when replayed from project sidecars.

## Build

Requirements:

- Visual Studio 2022 with the v143 toolset.
- CMake 3.20 or newer.
- 3ds Max SDK for the target version.
- WebView2 Runtime.

The web runtime is vendored in `web/vendor` (Three.js r187, three-mesh-bvh and the other runtime packages). Building, running and exporting snapshots need no `npm install`; `web/package.json` is only for the Node smoke tests in `tools/`.

Build and deploy for the installed target:

```bat
build.bat
build.bat 2027
```

Build without deploying:

```bat
set MAXJS_SKIP_DEPLOY=1
build.bat 2026
build.bat 2027
```

`build.bat` builds `maxjs.gup` and deploys `maxjs_web` unless `MAXJS_SKIP_DEPLOY=1` is set. Restart 3ds Max after replacing the plugin. `maxjs_web` is the `web/` folder without `snapshots/`, `node_modules/` and the npm manifests.

The plugin version is set in one place, `project(... VERSION ...)` in `CMakeLists.txt`. The 3ds Max Plug-in Manager shows it in the plugin's description and `maxjs.gup` carries it in its file properties.

## Release Packaging

Release ZIP shape:

```text
maxjs.gup
maxjs_web/
```

## Acknowledgments

- [three.js](https://threejs.org/)
- [WebView2](https://developer.microsoft.com/en-us/microsoft-edge/webview2/)
- [Shader Lab](https://github.com/basementstudio/shader-lab)
- [Rapier](https://rapier.rs/)

## License

MIT
