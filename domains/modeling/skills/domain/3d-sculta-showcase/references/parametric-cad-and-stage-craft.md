# Parametric CAD and stage craft

## Build from dimensions

1. Lock nominal dimensions, clearances, revision and views. Use millimeters in the Sculta source via `units("mm")`.
2. Inspect a close recipe with `modeling_catalog({ action: "search", source: "models", query: "flange" })`. Write a separate `.sculta` recipe. Define stock dimensions, radii, wall thickness and hole pattern once, then derive profile coordinates and cutter placement from them.
3. Build the solid and subtract cutters that fully cross it. Apply bevels/chamfers where the part needs a highlight or a specific edge; keep dimensions and tolerances legible. Check the narrowest wall, clearance between cuts and any coincident or degenerate surfaces.
4. Use the external Sculta CLI/MCP for geometry and projection. Probe the live companion before choosing the export command. In a plan, `modeling.generate_glb` can use `sculta-parametric` with `parameters.scultaScript` containing the recipe text.
5. Export a closed, watertight GLB with named parts and clean normals. Inspect the mesh for boundaries, zero-area triangles and flipped faces. The adapter’s GLB container inspection establishes file validity; use geometric checks to establish watertightness.
6. Export front, top and side `.svg` projections from the same model revision via the companion. Check view alignment, silhouettes, the dimension callouts and the SVG `viewBox` at delivery size. Treat the blueprints as separate artifacts.

### Scale and registration

- Measure a known length through the import path. A dimension authored as `80 mm` should represent `0.08 m` in a real-scale glTF workflow. Keep CAD measurements independent of showcase camera framing or normalization.
- Establish origin, up axis and pivots before exporting. Hinge and assembly motions depend on stable pivots and readable component names.
- Register `.glb` as `model_3d`, `.svg` as `svg_blueprint`, and `.hdr` or `.exr` as `env_hdr` for video. Keep the GLB digest and blueprint revision together.
- Bind `blueprintAssetId` on `model_3d_showcase` for overlay. For a sequential trace, select artwork with known `pathData`, `viewBox`, and `strokeWidth` for `blueprint-trace`.

## Embed materials into the asset

- Choose a PBR material by surface behavior. Roughness sets highlight spread, metalness governs conductor response, and normal detail should remain visible at intended shot scale.
- On a library model in the media studio, use `asset_manage({ action: "import_library", projectId, source: "models", itemId: "phone", materialId: "brushed-metal" })` (or in `domains/modeling`, use `apply_material({ presetModelId: "phone", materialId: "brushed-metal", projectDir })`).
- For a planned bake, use `modeling.apply_material` with `parameters.materialId` and either a staged `.glb` input artifact or `parameters.presetModelId`. For staged geometry, `bodyMaterialName` can specify the intended material target. Preserve a separate screen material and its UVs where needed.
- Inspect the resulting GLB for embedded base-color, normal and ORM (occlusion/roughness/metalness) textures. The embed produces a new immutable derived model artifact under `assets/derived/`. Route its ID and SHA-256 to each consumer.
- Compare a close-up and wide view for consistent material scale, UV seams and readable silhouettes. Inspect an imported package if the same GLB feeds Godot.

## Design three presentation worlds

| Lens and world | Shot flow | Light and surfaces |
| --- | --- | --- |
| Conservation lab, exploded cutaway | Establish the assembled silhouette → separate components along assembly axes → stop on the mating faces → return to the assembly. | Neutral HDRI, edge rim and simple matte background. Distinguish active parts by material and labels. Author separate parts and a clip. |
| Catalog photography, studio turntable | Start on the identifying face → rotate through the working face → hold on the material detail. | `studio-softbox` HDRI, reflection bands along bevels, matte sweep and visible contact shadows. |
| Field equipment, contextual diorama | Establish location and scale → show the mounted item in use → isolate its critical interface. | `daylight-clean` or a location-relevant HDRI, plausible support geometry and surface wear. Add context and camera blocking in Blender or custom TSX when the showcase template lacks them. |

Choose camera and lighting around the question the viewer should answer. Exploded parts should follow the assembly order. A turntable should pause on the face that carries information. A diorama should show the model’s physical contact and intended use.

## Bind a showcase shot

```js
storyboard_manage({ action: "set_props", projectId, shotId, props: {
  title: "Flange assembly", modelAssetId, hdriAssetId, blueprintAssetId,
  lightingPreset: "studio", hdriIntensity: 1, enableShadows: true,
  cameraStartDeg: 25, cameraOrbitDeg: 75, cameraElevation: 1.35,
  calloutSpecs: ["6 mounting holes", "Chamfered bore"]
} })
```

- `animationClip` accepts a clip name or zero-based index. Check clip playback with `animationSpeed` and frame samples. Plan the desired opening and settled states explicitly.
- Use `screenAssetId` and `screenMeshName` for a captured UI on a compatible model; inspect orientation, crop and material isolation.
- Set a stable key, controlled fill and rim. Bring `hdriIntensity` down if reflections erase material contrast, and preserve an edge highlight on the silhouette.
- Use full-size stills from the front, at peak orbit and in the final pose. Check grounding, scale cues, labels, blueprint alignment and fine edges. Use playback for orbit and assembly continuity.

Verify the materialized GLB with `inspect_glb(action="qc")` and package it with `handoff_bundle(action="export")`. For direct Video intake, use `asset_manage(action="import", kind="model_3d", sourcePath=...)` on the verified GLB or `worker_and_handoff(action="import_handoff")` on the bundle. Bind the model to the showcase shot, then run `render_media(action="final")` and `qc_and_report(action="verify_qc")`. For Game, use `godot_import_asset` with `handoffBundlePath` and check the result with `godot_verify(check="headless_check")`. For a Control DAG, start from `dag-cross-domain-3d-to-video-and-game` to carry artifact dependencies between workspaces. Keep generated, materialized and presentation assets traceable by revision.

## Stage acceptance

- Compare the silhouette and cutout against all three blueprint views. Check the same feature on the SVG and the GLB at a known dimension.
- In an exploded view, verify each moving part has a readable start, travel and stop. Check that the camera can still see the mating face.
- For a diorama, inspect contact shadows, the support footprint and the apparent scale alongside a familiar object.
- Record the source digest, materialized GLB digest, viewpoint and frame index used to approve the stage.
