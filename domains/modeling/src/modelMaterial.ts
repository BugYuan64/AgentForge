import fs from "node:fs";
import { embedGlbPbrMaterial, type GlbPbrTextureMap } from "../../../platform/core/glbMaterial.js";
import { PlatformPathError } from "../../../platform/core/paths.js";
import { type ModelingPresetItem, resolveModelingPresetFile } from "./modelingPresets.js";

const GLB_CHANNELS = ["baseColor", "normal", "orm"] as const;
const SEPARATE_CHANNELS = ["roughness", "metalness", "metallic", "ao"] as const;

function hasMaterialMap(
  repoRoot: string,
  material: ModelingPresetItem,
  file: string | undefined,
): boolean {
  if (!file) return false;
  try {
    const mapPath = resolveModelingPresetFile(repoRoot, "materials", material, file);
    const stat = fs.statSync(mapPath, { throwIfNoEntry: false });
    return !!stat?.isFile() && stat.size > 0;
  } catch (error) {
    if (error instanceof PlatformPathError) return false;
    throw error;
  }
}

export function inspectMaterialGlbCompatibility(
  repoRoot: string,
  material: ModelingPresetItem,
): {
  compatible: boolean;
  missingForGlbEmbed: string[];
  separateChannelsPresent: string[];
  hint?: string;
} {
  const missingForGlbEmbed = GLB_CHANNELS.filter((key) => {
    const file = material.maps?.[key];
    return !file || !/\.(png|jpe?g)$/i.test(file) || !hasMaterialMap(repoRoot, material, file);
  });
  const separateChannelsPresent = SEPARATE_CHANNELS.filter((key) =>
    hasMaterialMap(repoRoot, material, material.maps?.[key]),
  );
  if (missingForGlbEmbed.length === 0) {
    return { compatible: true, missingForGlbEmbed, separateChannelsPresent };
  }

  const separateMaps = separateChannelsPresent.join(", ") || "none found";
  const remedy = missingForGlbEmbed.includes("orm")
    ? "Bind separate maps via Blender pbr.load_material(...) when available, or bake/pack an ORM texture and provide the remaining required maps before GLB embedding."
    : "Provide the missing maps as PNG or JPEG before GLB embedding.";
  return {
    compatible: false,
    missingForGlbEmbed,
    separateChannelsPresent,
    hint: `Material '${material.id}' requires a non-empty PNG or JPEG for each of these GLB channels: ${missingForGlbEmbed.join(", ")}. Separate maps (roughness, metalness/metallic, ao): ${separateMaps}. ${remedy}`,
  };
}

function readMaterialMap(
  repoRoot: string,
  material: ModelingPresetItem,
  key: (typeof GLB_CHANNELS)[number],
): GlbPbrTextureMap {
  const file = material.maps?.[key];
  if (!file) {
    throw new Error(`Missing ${key} map for '${material.id}'`);
  }
  return {
    bytes: fs.readFileSync(resolveModelingPresetFile(repoRoot, "materials", material, file)),
    mimeType: /\.png$/i.test(file) ? "image/png" : "image/jpeg",
  };
}

function readGlbMaterial(repoRoot: string, material: ModelingPresetItem) {
  const compatibility = inspectMaterialGlbCompatibility(repoRoot, material);
  if (!compatibility.compatible) throw new Error(compatibility.hint);
  return {
    maps: {
      baseColor: readMaterialMap(repoRoot, material, "baseColor"),
      normal: readMaterialMap(repoRoot, material, "normal"),
      orm: readMaterialMap(repoRoot, material, "orm"),
    },
    parameters: material.parameters,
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
  return embedGlbPbrMaterial(glb, readGlbMaterial(repoRoot, material), options);
}

export function embedMaterial(
  repoRoot: string,
  model: ModelingPresetItem,
  material: ModelingPresetItem,
) {
  if (!model.bodyMaterialName) {
    throw new Error(`Model '${model.id}' requires a UV-mapped body with embedded geometry`);
  }
  const glbMaterial = readGlbMaterial(repoRoot, material);
  const glb = fs.readFileSync(resolveModelingPresetFile(repoRoot, "models", model));
  return embedGlbPbrMaterial(glb, glbMaterial, {
    bodyMaterialName: model.bodyMaterialName,
    label: model.id,
  });
}
