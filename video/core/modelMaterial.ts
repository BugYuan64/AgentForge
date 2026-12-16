import fs from "node:fs";
import { type ProductionPreset, resolvePresetFile } from "./presetCatalog.js";

interface GlbDocument {
  buffers: { byteLength: number; uri?: string }[];
  bufferViews: { buffer: number; byteOffset: number; byteLength: number }[];
  materials: { name: string; extensions?: Record<string, unknown> }[];
  meshes: { primitives: { material?: number; attributes: { TEXCOORD_0?: number } }[] }[];
  images?: { bufferView: number; mimeType: string }[];
  textures?: { source: number }[];
  extensionsUsed?: string[];
}

function padded(bytes: Buffer, fill = 0) {
  return Buffer.concat([bytes, Buffer.alloc((4 - (bytes.length % 4)) % 4, fill)]);
}

// Keep the original geometry, screen, animations and UVs. Place the catalog maps in the
// same GLB so both the Studio and isolated Remotion browser can fetch a single asset.
export function embedMaterial(
  repoRoot: string,
  model: ProductionPreset,
  material: ProductionPreset,
) {
  const glb = fs.readFileSync(resolvePresetFile(repoRoot, "models", model));
  const binHeader = 20 + glb.readUInt32LE(12);
  if (
    glb.toString("ascii", 0, 4) !== "glTF" ||
    glb.readUInt32LE(4) !== 2 ||
    glb.readUInt32LE(8) !== glb.length ||
    glb.toString("ascii", 16, 20) !== "JSON" ||
    glb.toString("ascii", binHeader + 4, binHeader + 8) !== "BIN\0" ||
    binHeader + 8 + glb.readUInt32LE(binHeader) !== glb.length
  ) {
    throw new Error(`Expected a GLB 2.0 with one embedded buffer for '${model.id}'`);
  }
  const doc: GlbDocument = JSON.parse(glb.toString("utf8", 20, binHeader));
  const bodyIndex = doc.materials.findIndex((m) => m.name === model.bodyMaterialName);
  const primitives = doc.meshes
    .flatMap((mesh) => mesh.primitives)
    .filter((part) => part.material === bodyIndex);
  if (
    !model.bodyMaterialName ||
    bodyIndex < 0 ||
    !primitives.length ||
    primitives.some((part) => part.attributes.TEXCOORD_0 === undefined) ||
    doc.buffers.length !== 1 ||
    doc.buffers[0]?.uri
  ) {
    throw new Error(`Model '${model.id}' requires a UV-mapped body with embedded geometry`);
  }
  const buffers = [glb.subarray(binHeader + 8)];
  let byteOffset = buffers[0]!.length;
  function appendMap(key: "baseColor" | "normal" | "orm") {
    const file = material.maps?.[key];
    if (!file || !/\.(png|jpe?g)$/i.test(file))
      throw new Error(`Missing ${key} map for '${material.id}'`);
    const bytes = fs.readFileSync(resolvePresetFile(repoRoot, "materials", material, file));
    const bufferView =
      doc.bufferViews.push({ buffer: 0, byteOffset, byteLength: bytes.length }) - 1;
    const mimeType = /\.png$/i.test(file) ? "image/png" : "image/jpeg";
    doc.images ??= [];
    doc.textures ??= [];
    const source = doc.images.push({ bufferView, mimeType }) - 1;
    const data = padded(bytes);
    buffers.push(data);
    byteOffset += data.length;
    return { index: doc.textures.push({ source }) - 1 };
  }
  const orm = appendMap("orm");
  const body = doc.materials[bodyIndex]!;
  Object.assign(body, {
    pbrMetallicRoughness: {
      baseColorTexture: appendMap("baseColor"),
      metallicRoughnessTexture: orm,
      metallicFactor: 1,
      roughnessFactor: 1,
    },
    normalTexture: appendMap("normal"),
    occlusionTexture: orm,
  });
  if (material.parameters?.transmission) {
    const { transmission, ior = 1.5, thickness = 0 } = material.parameters;
    const extensions = {
      KHR_materials_transmission: { transmissionFactor: transmission },
      KHR_materials_ior: { ior },
      KHR_materials_volume: { thicknessFactor: thickness },
    };
    body.extensions = { ...body.extensions, ...extensions };
    doc.extensionsUsed = [...new Set([...(doc.extensionsUsed ?? []), ...Object.keys(extensions)])];
  }
  doc.buffers[0]!.byteLength = byteOffset;
  const json = padded(Buffer.from(JSON.stringify(doc)), 32);
  const header = Buffer.from(glb.subarray(0, 20));
  header.writeUInt32LE(28 + json.length + byteOffset, 8);
  header.writeUInt32LE(json.length, 12);
  const bin = Buffer.from(glb.subarray(binHeader, binHeader + 8));
  bin.writeUInt32LE(byteOffset, 0);
  return Buffer.concat([header, json, bin, ...buffers]);
}
