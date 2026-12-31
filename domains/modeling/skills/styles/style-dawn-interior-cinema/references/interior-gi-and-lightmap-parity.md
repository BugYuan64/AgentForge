# Interior GI & Lightmap Parity Reference (Clean-Room)

UV-channel discipline, lighting calibration, and WebGL2 interior camera rules for `style-dawn-interior-cinema`.

## 1. Strict Dual-UV Separation

| UV Channel | Purpose | Overlap Allowed? | Packing Rule |
| --- | --- | --- | --- |
| `TEXCOORD_0` | Tiled PBR `BaseColor`, `Roughness`, `Normal` | Yes (physical meters per repeat) | Shared origin across adjoining walls/floors |
| `TEXCOORD_1` | Baked indirect GI `lightMap` & optional `aoMap` | **No** (strictly unique islands) | Margin `>= 4–8 px` at `2048 px` atlas resolution |

When rebuilding deterministic interior clutter (bedding wrinkles, vines, curtain folds), lock random seeds and vertex ordering so `TEXCOORD_1` caches stay valid across lookdev revisions.

## 2. Two-Pass Indirect GI Smoothing Principle

For ultra-clean baked vertex or lightmap GI on interior walls:

1. **Pass 1 (Draft Diffuse GI)**: bake low-sample diffuse indirect irradiance excluding the live direct sun key (so WebGL2 renders crisp live shadows without doubling).
2. **Pass 2 (Denoised Final Gather)**: apply edge-preserving bilateral/OIDN denoising or multi-bounce smoothing across adjacent faces sharing normals, preventing blotchy ceiling speckles.

## 3. WebGL2 Lightmap + Live Sun Wiring (Three.js 0.187)

```ts
// Attach baked indirect GI only on receiving architectural meshes with TEXCOORD_1
lightMapTex.channel = 1;
lightMapTex.flipY = false; // glTF UV convention
material.lightMap = lightMapTex;
material.lightMapIntensity = 1.0;

// Prevent double-occlusion when GI already captures corner shadowing
if (material.aoMap) material.aoMapIntensity = Math.min(material.aoMapIntensity, 0.35);

// Cap grazing-angle floor anisotropy
for (const map of [material.map, material.normalMap, material.roughnessMap]) {
  if (map) map.anisotropy = Math.min(6, renderer.capabilities.getMaxAnisotropy());
}
```

Note on Three.js r152+ color management: never call `.convertSRGBToLinear()` a second time on `THREE.Color("#hex")`.

## 4. Window-Aperture Shadow Frustum Fitting

- Fit the `DirectionalLight` orthographic shadow camera tightly around the room interior bounds (`±halfWidth`, `±halfHeight`, tight `near`/`far`) excluding distant horizon mountains so 2048×2048 shadow maps render razor-sharp mullion bars on floors.
- Tune `shadow.bias` (e.g., `-0.0004`) and `shadow.normalBias` (`0.015–0.03`) to stop wall acne without detaching furniture feet from contact shadows.

## 5. Interior Camera & Thin-Lens Notes

- For Cycles cinematic still renders, use `28–40 mm` equivalent architectural focal lengths with vertical lines kept plumb (camera pitch near level or subtle shift) and `f/5.6–f/8.0`.
- For animated Cycles film sequences, reserve subtle shutter motion blur and gentle aperture DoF strictly for macro morning dust/coffee/curtain inserts.
