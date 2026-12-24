interface GlbBufferView {
  buffer: number;
  byteOffset?: number;
  byteLength: number;
  [key: string]: unknown;
}

interface GlbAccessor {
  bufferView?: number;
  sparse?: {
    indices?: { bufferView?: number; [key: string]: unknown };
    values?: { bufferView?: number; [key: string]: unknown };
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

interface GlbTextureInfo {
  index: number;
  [key: string]: unknown;
}

interface GlbMaterial {
  name?: string;
  pbrMetallicRoughness?: {
    baseColorTexture?: GlbTextureInfo;
    metallicRoughnessTexture?: GlbTextureInfo;
    [key: string]: unknown;
  };
  normalTexture?: GlbTextureInfo;
  occlusionTexture?: GlbTextureInfo;
  emissiveTexture?: GlbTextureInfo;
  extensions?: Record<string, unknown>;
  [key: string]: unknown;
}

interface GlbImage {
  bufferView?: number;
  mimeType?: string;
  [key: string]: unknown;
}

interface GlbTexture {
  source?: number;
  extensions?: Record<string, unknown>;
  [key: string]: unknown;
}

interface GlbDocument {
  buffers: { byteLength: number; uri?: string }[];
  bufferViews: GlbBufferView[];
  accessors?: GlbAccessor[];
  materials: GlbMaterial[];
  meshes: { primitives: { material?: number; attributes: { TEXCOORD_0?: number } }[] }[];
  images?: GlbImage[];
  textures?: GlbTexture[];
  extensionsUsed?: string[];
  extensions?: Record<string, unknown>;
  extras?: unknown;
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

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function isValidIndex(value: unknown, length: number): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value < length;
}

function collectMaterialTextureInfos(
  material: GlbMaterial,
  options: { includeReplacedBodySlots: boolean },
): GlbTextureInfo[] {
  const infos: GlbTextureInfo[] = [];
  if (options.includeReplacedBodySlots) {
    if (isObjectRecord(material.pbrMetallicRoughness?.baseColorTexture)) {
      infos.push(material.pbrMetallicRoughness.baseColorTexture as GlbTextureInfo);
    }
    if (isObjectRecord(material.pbrMetallicRoughness?.metallicRoughnessTexture)) {
      infos.push(material.pbrMetallicRoughness.metallicRoughnessTexture as GlbTextureInfo);
    }
    if (isObjectRecord(material.normalTexture)) infos.push(material.normalTexture);
    if (isObjectRecord(material.occlusionTexture)) infos.push(material.occlusionTexture);
  }
  if (isObjectRecord(material.emissiveTexture)) infos.push(material.emissiveTexture);
  const walkExtension = (node: unknown) => {
    if (Array.isArray(node)) {
      for (const item of node) walkExtension(item);
      return;
    }
    if (!isObjectRecord(node)) return;
    for (const [key, value] of Object.entries(node)) {
      if (/texture/i.test(key) && isObjectRecord(value) && typeof value.index === "number") {
        infos.push(value as GlbTextureInfo);
      } else {
        walkExtension(value);
      }
    }
  };
  if (material.extensions) walkExtension(material.extensions);
  return infos;
}

function collectTextureImageRefs(texture: GlbTexture): Array<{ holder: Record<string, unknown> }> {
  const refs: Array<{ holder: Record<string, unknown> }> = [];
  if (typeof texture.source === "number") refs.push({ holder: texture });
  if (isObjectRecord(texture.extensions)) {
    for (const ext of Object.values(texture.extensions)) {
      if (isObjectRecord(ext) && typeof ext.source === "number") {
        refs.push({ holder: ext });
      }
    }
  }
  return refs;
}

function collectOtherBufferViewRefs(
  doc: GlbDocument,
  skipImages: ReadonlySet<number>,
): Array<{ holder: Record<string, unknown> }> {
  const refs: Array<{ holder: Record<string, unknown> }> = [];
  const visited = new Set<object>();
  const walk = (node: unknown, key?: string) => {
    if (!node || typeof node !== "object") return;
    if (visited.has(node)) return;
    visited.add(node);
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i++) {
        if (key === "images" && skipImages.has(i)) continue;
        walk(node[i]);
      }
      return;
    }
    const rec = node as Record<string, unknown>;
    if (typeof rec.bufferView === "number") {
      refs.push({ holder: rec });
    }
    for (const [childKey, value] of Object.entries(rec)) {
      if (node === doc && childKey === "bufferViews") continue;
      walk(value, childKey);
    }
  };
  walk(doc);
  return refs;
}

function collectArbitraryTextureOrImagePins(
  node: unknown,
  texCount: number,
  imgCount: number,
  pinnedTextures: Set<number>,
  pinnedImages: Set<number>,
  insideRootExtensions = false,
): void {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const item of node) {
      collectArbitraryTextureOrImagePins(
        item,
        texCount,
        imgCount,
        pinnedTextures,
        pinnedImages,
        insideRootExtensions,
      );
    }
    return;
  }
  const rec = node as Record<string, unknown>;
  for (const [key, value] of Object.entries(rec)) {
    if (
      /texture/i.test(key) &&
      isObjectRecord(value) &&
      isValidIndex(value.index, texCount) &&
      insideRootExtensions
    ) {
      pinnedTextures.add(value.index);
    }
    if (/source/i.test(key) && isValidIndex(value, imgCount) && insideRootExtensions) {
      pinnedImages.add(value);
    }
    collectArbitraryTextureOrImagePins(
      value,
      texCount,
      imgCount,
      pinnedTextures,
      pinnedImages,
      insideRootExtensions,
    );
  }
}

function compactReplacedBodyMaps(doc: GlbDocument, bodyIndex: number, oldBin: Buffer): Buffer {
  const textures = doc.textures ?? [];
  const images = doc.images ?? [];
  const bufferViews = doc.bufferViews ?? [];
  const body = doc.materials[bodyIndex]!;
  const replacedSlotInfos = [
    body.pbrMetallicRoughness?.baseColorTexture,
    body.pbrMetallicRoughness?.metallicRoughnessTexture,
    body.normalTexture,
    body.occlusionTexture,
  ].filter(
    (info): info is GlbTextureInfo => isObjectRecord(info) && typeof info.index === "number",
  );
  const candidateTexIndices = new Set(
    replacedSlotInfos.map((info) => info.index).filter((idx) => isValidIndex(idx, textures.length)),
  );
  if (candidateTexIndices.size === 0) return oldBin;

  // Clear replaced references before scanning survivors.
  if (body.pbrMetallicRoughness) {
    delete body.pbrMetallicRoughness.baseColorTexture;
    delete body.pbrMetallicRoughness.metallicRoughnessTexture;
  }
  delete body.normalTexture;
  delete body.occlusionTexture;

  const pinnedTextures = new Set<number>();
  const pinnedImages = new Set<number>();
  for (let i = 0; i < doc.materials.length; i++) {
    const mat = doc.materials[i]!;
    for (const info of collectMaterialTextureInfos(mat, { includeReplacedBodySlots: true })) {
      if (isValidIndex(info.index, textures.length)) pinnedTextures.add(info.index);
    }
  }
  if (doc.extensions) {
    collectArbitraryTextureOrImagePins(
      doc.extensions,
      textures.length,
      images.length,
      pinnedTextures,
      pinnedImages,
      true,
    );
  }
  if (doc.extras) {
    collectArbitraryTextureOrImagePins(
      doc.extras,
      textures.length,
      images.length,
      pinnedTextures,
      pinnedImages,
      true,
    );
  }

  const droppedTextures = new Set(
    [...candidateTexIndices].filter((idx) => !pinnedTextures.has(idx)),
  );
  if (droppedTextures.size === 0) return oldBin;

  const candidateImages = new Set<number>();
  for (const idx of droppedTextures) {
    const tex = textures[idx];
    if (!tex) continue;
    for (const ref of collectTextureImageRefs(tex)) {
      const src = ref.holder.source;
      if (isValidIndex(src, images.length)) candidateImages.add(src);
    }
  }
  for (let i = 0; i < textures.length; i++) {
    if (droppedTextures.has(i)) continue;
    const tex = textures[i]!;
    for (const ref of collectTextureImageRefs(tex)) {
      if (isValidIndex(ref.holder.source, images.length)) pinnedImages.add(ref.holder.source);
    }
  }
  const droppedImages = new Set([...candidateImages].filter((idx) => !pinnedImages.has(idx)));

  const candidateViews = new Set<number>();
  for (const idx of droppedImages) {
    const viewIdx = images[idx]?.bufferView;
    if (isValidIndex(viewIdx, bufferViews.length)) candidateViews.add(viewIdx);
  }
  const otherViewRefs = collectOtherBufferViewRefs(doc, droppedImages);
  const pinnedViews = new Set<number>();
  for (const ref of otherViewRefs) {
    if (isValidIndex(ref.holder.bufferView, bufferViews.length)) {
      pinnedViews.add(ref.holder.bufferView);
    }
  }
  const droppedViews = new Set([...candidateViews].filter((idx) => !pinnedViews.has(idx)));

  const canCompactBin =
    droppedViews.size > 0 &&
    bufferViews.every((view, idx) => {
      if (droppedViews.has(idx)) return true;
      const offset = view.byteOffset ?? 0;
      return (
        view.buffer === 0 &&
        Number.isInteger(offset) &&
        Number.isInteger(view.byteLength) &&
        offset >= 0 &&
        view.byteLength >= 0 &&
        offset + view.byteLength <= oldBin.length
      );
    });

  const effectiveDroppedViews = canCompactBin ? droppedViews : new Set<number>();
  if (droppedTextures.size === 0 && droppedImages.size === 0 && effectiveDroppedViews.size === 0) {
    return oldBin;
  }

  const texRemap = new Map<number, number>();
  const nextTextures: GlbTexture[] = [];
  for (let i = 0; i < textures.length; i++) {
    if (droppedTextures.has(i)) continue;
    texRemap.set(i, nextTextures.length);
    nextTextures.push(textures[i]!);
  }

  const imgRemap = new Map<number, number>();
  const nextImages: GlbImage[] = [];
  for (let i = 0; i < images.length; i++) {
    if (droppedImages.has(i)) continue;
    imgRemap.set(i, nextImages.length);
    nextImages.push(images[i]!);
  }

  const viewRemap = new Map<number, number>();
  const nextViews: GlbBufferView[] = [];
  const nextChunks: Buffer[] = [];
  let nextOffset = 0;
  if (canCompactBin) {
    for (let i = 0; i < bufferViews.length; i++) {
      if (effectiveDroppedViews.has(i)) continue;
      const view = bufferViews[i]!;
      const offset = view.byteOffset ?? 0;
      const slice = oldBin.subarray(offset, offset + view.byteLength);
      const chunk = padded(slice, 0);
      viewRemap.set(i, nextViews.length);
      nextViews.push({ ...view, byteOffset: nextOffset });
      nextChunks.push(chunk);
      nextOffset += chunk.length;
    }
  } else {
    for (let i = 0; i < bufferViews.length; i++) {
      viewRemap.set(i, i);
      nextViews.push(bufferViews[i]!);
    }
  }

  for (const mat of doc.materials) {
    for (const info of collectMaterialTextureInfos(mat, { includeReplacedBodySlots: true })) {
      const mapped = texRemap.get(info.index);
      if (mapped !== undefined) info.index = mapped;
    }
  }
  for (const tex of nextTextures) {
    for (const ref of collectTextureImageRefs(tex)) {
      const src = ref.holder.source;
      if (typeof src === "number") {
        const mapped = imgRemap.get(src);
        if (mapped !== undefined) ref.holder.source = mapped;
      }
    }
  }
  if (canCompactBin) {
    for (const ref of otherViewRefs) {
      const oldIdx = ref.holder.bufferView;
      if (typeof oldIdx === "number") {
        const mapped = viewRemap.get(oldIdx);
        if (mapped !== undefined) ref.holder.bufferView = mapped;
      }
    }
  }

  doc.textures = nextTextures;
  doc.images = nextImages;
  doc.bufferViews = nextViews;
  return canCompactBin ? Buffer.concat(nextChunks) : oldBin;
}

/**
 * Pure GLB 2.0 binary PBR texture embedder. Preserves original geometry, screen,
 * animations, and UVs so self-contained GLBs can move cleanly across domains.
 * Reclaiming replaced body texture blobs prevents unbounded GLB growth on re-materializing.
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
  const compactedBin = compactReplacedBodyMaps(doc, bodyIndex, glb.subarray(binHeader + 8));
  const buffers = [compactedBin];
  let byteOffset = compactedBin.length;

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
