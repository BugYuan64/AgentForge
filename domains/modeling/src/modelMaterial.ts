import fs from "node:fs";
import { embedGlbPbrMaterial, type GlbPbrTextureMap } from "../../../platform/core/glbMaterial.js";
import { type ModelingPresetItem, resolveModelingPresetFile } from "./modelingPresets.js";

function readMaterialMap(
  repoRoot: string,
  material: ModelingPresetItem,
  key: "baseColor" | "normal" | "orm",
): GlbPbrTextureMap {
  const file = material.maps?.[key];
  if (!file || !/\.(png|jpe?g)$/i.test(file)) {
    throw new Error(`Missing ${key} map for '${material.id}'`);
  }
  return {
    bytes: fs.readFileSync(resolveModelingPresetFile(repoRoot, "materials", material, file)),
    mimeType: /\.png$/i.test(file) ? "image/png" : "image/jpeg",
  };
}

// Keep the original geometry, screen, animations and UVs. Place the catalog maps in the
// same GLB so isolated Remotion, Blender, or Godot consumers can fetch a single self-contained asset.
export function embedMaterialBuffer(
  glb: Buffer,
  repoRoot: string,
  material: ModelingPresetItem,
  options: { bodyMaterialName?: string; label?: string } = {},
): Buffer {
  return embedGlbPbrMaterial(
    glb,
    {
      maps: {
        baseColor: readMaterialMap(repoRoot, material, "baseColor"),
        normal: readMaterialMap(repoRoot, material, "normal"),
        orm: readMaterialMap(repoRoot, material, "orm"),
      },
      parameters: material.parameters,
    },
    options,
  );
}

export function embedMaterial(
  repoRoot: string,
  model: ModelingPresetItem,
  material: ModelingPresetItem,
) {
  if (!model.bodyMaterialName) {
    throw new Error(`Model '${model.id}' requires a UV-mapped body with embedded geometry`);
  }
  const glb = fs.readFileSync(resolveModelingPresetFile(repoRoot, "models", model));
  return embedMaterialBuffer(glb, repoRoot, material, {
    bodyMaterialName: model.bodyMaterialName,
    label: model.id,
  });
}
