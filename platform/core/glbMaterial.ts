interface GlbDocument {
  buffers: { byteLength: number; uri?: string }[];
  bufferViews: { buffer: number; byteOffset: number; byteLength: number }[];
  materials: { name?: string; extensions?: Record<string, unknown> }[];
  meshes: { primitives: { material?: number; attributes: { TEXCOORD_0?: number } }[] }[];
  images?: { bufferView: number; mimeType: string }[];
  textures?: { source: number }[];
  extensionsUsed?: string[];
}

export interface GlbPbrTextureMap {
  bytes: Buffer;
  mimeType: "image/png" | "image/jpeg";
}

export interface GlbPbrMaterialInput {
  maps: {
    baseColor: GlbPbrTextureMap;
    normal: GlbPbrTextureMap;
    orm: GlbPbrTextureMap;
  };
  parameters?: {
    transmission?: number;
    ior?: number;
    thickness?: number;
  };
}

function padded(bytes: Buffer, fill = 0) {
  return Buffer.concat([bytes, Buffer.alloc((4 - (bytes.length % 4)) % 4, fill)]);
}

/**
 * Pure GLB 2.0 binary PBR texture embedder. Preserves original geometry, screen,
 * animations, and UVs so self-contained GLBs can move cleanly across domains.
 */
export function embedGlbPbrMaterial(
  glb: Buffer,
  material: GlbPbrMaterialInput,
  options: { bodyMaterialName?: string; label?: string } = {},
): Buffer {
  const label = options.label ?? "model.glb";
  if (glb.length < 28) {
    throw new Error(`Expected a GLB 2.0 with one embedded buffer for '${label}'`);
  }
  const binHeader = 20 + glb.readUInt32LE(12);
  if (
    glb.toString("ascii", 0, 4) !== "glTF" ||
    glb.readUInt32LE(4) !== 2 ||
    glb.readUInt32LE(8) !== glb.length ||
    glb.toString("ascii", 16, 20) !== "JSON" ||
    glb.toString("ascii", binHeader + 4, binHeader + 8) !== "BIN\0" ||
    binHeader + 8 + glb.readUInt32LE(binHeader) !== glb.length
  ) {
    throw new Error(`Expected a GLB 2.0 with one embedded buffer for '${label}'`);
  }
  const doc: GlbDocument = JSON.parse(glb.toString("utf8", 20, binHeader));
  const materials = Array.isArray(doc.materials) ? doc.materials : [];
  let bodyIndex = options.bodyMaterialName
    ? materials.findIndex((m) => m.name === options.bodyMaterialName)
    : -1;
  if (bodyIndex < 0 && !options.bodyMaterialName) {
    const uvMaterialIndices = new Set(
      doc.meshes
        .flatMap((mesh) => mesh.primitives)
        .filter((part) => part.material !== undefined && part.attributes.TEXCOORD_0 !== undefined)
        .map((part) => part.material!),
    );
    const sortedUvMats = [...uvMaterialIndices]
      .filter((idx) => idx >= 0 && idx < materials.length)
      .sort((a, b) => a - b);
    const namedBodyMat = sortedUvMats.find(
      (idx) =>
        typeof materials[idx]?.name === "string" &&
        materials[idx]!.name!.trim().toLowerCase() === "body",
    );
    const chosenMat = namedBodyMat ?? sortedUvMats[0];
    if (chosenMat !== undefined) {
      bodyIndex = chosenMat;
    }
  }
  const primitives = doc.meshes
    .flatMap((mesh) => mesh.primitives)
    .filter((part) => part.material === bodyIndex);
  if (
    bodyIndex < 0 ||
    !primitives.length ||
    primitives.some((part) => part.attributes.TEXCOORD_0 === undefined) ||
    doc.buffers.length !== 1 ||
    doc.buffers[0]?.uri
  ) {
    throw new Error(`Model '${label}' requires a UV-mapped body with embedded geometry`);
  }
  const buffers = [glb.subarray(binHeader + 8)];
  let byteOffset = buffers[0]!.length;

  function appendMap(entry: GlbPbrTextureMap) {
    const bufferView =
      doc.bufferViews.push({ buffer: 0, byteOffset, byteLength: entry.bytes.length }) - 1;
    doc.images ??= [];
    doc.textures ??= [];
    const source = doc.images.push({ bufferView, mimeType: entry.mimeType }) - 1;
    const data = padded(entry.bytes);
    buffers.push(data);
    byteOffset += data.length;
    return { index: doc.textures.push({ source }) - 1 };
  }

  const orm = appendMap(material.maps.orm);
  const body = doc.materials[bodyIndex]!;
  Object.assign(body, {
    pbrMetallicRoughness: {
      baseColorTexture: appendMap(material.maps.baseColor),
      metallicRoughnessTexture: orm,
      metallicFactor: 1,
      roughnessFactor: 1,
    },
    normalTexture: appendMap(material.maps.normal),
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
