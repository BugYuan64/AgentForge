import fs from "node:fs";

export type ModelingVec3 = [number, number, number];

export interface GlbInspectionReport {
  valid: boolean;
  version?: number;
  byteLength: number;
  meshCount: number;
  materialCount: number;
  nodeCount: number;
  primitiveCount: number;
  hasBounds: boolean;
  bounds?: { min: ModelingVec3; max: ModelingVec3 };
  triangleCount?: number;
  vertexCount?: number;
  hasUv?: boolean;
  hasNormals?: boolean;
  degenerateTriangleCount?: number;
  animationCount?: number;
  animationNames?: string[];
  materialNames?: string[];
  textureCount?: number;
  maxTextureDimension?: number;
  extensionsUsed?: string[];
  dracoCompressed?: boolean;
  meshoptCompressed?: boolean;
  warnings?: string[];
  errors: string[];
}

export interface InspectGlbOptions {
  polycountBudget?: number;
  maxTextureDimensionBudget?: number;
  requireUv?: boolean;
}

export interface SvgBlueprintValidation {
  ok: boolean;
  hasViewBox: boolean;
  viewBox?: string;
  primitiveCount: number;
  errors: string[];
  warnings: string[];
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function isValidIndex(value: unknown, length: number): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value < length;
}

function componentSize(componentType: unknown): number {
  switch (componentType) {
    case 5120: // BYTE
    case 5121: // UNSIGNED_BYTE
      return 1;
    case 5122: // SHORT
    case 5123: // UNSIGNED_SHORT
      return 2;
    case 5125: // UNSIGNED_INT
    case 5126: // FLOAT
      return 4;
    default:
      return 0;
  }
}

function typeComponents(typeName: unknown): number {
  switch (typeName) {
    case "SCALAR":
      return 1;
    case "VEC2":
      return 2;
    case "VEC3":
      return 3;
    case "VEC4":
    case "MAT2":
      return 4;
    case "MAT3":
      return 9;
    case "MAT4":
      return 16;
    default:
      return 0;
  }
}

function parseImageDimensions(bytes: Buffer): { width: number; height: number } | undefined {
  if (bytes.length >= 24 && bytes.subarray(0, 8).toString("hex") === "89504e470d0a1a0a") {
    const width = bytes.readUInt32BE(16);
    const height = bytes.readUInt32BE(20);
    if (width > 0 && height > 0) return { width, height };
  }
  if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    let offset = 2;
    while (offset + 9 < bytes.length) {
      if (bytes[offset] !== 0xff) {
        offset++;
        continue;
      }
      const marker = bytes[offset + 1]!;
      offset += 2;
      if (marker === 0xd8 || marker === 0xd9) continue;
      if (offset + 2 > bytes.length) break;
      const segLen = bytes.readUInt16BE(offset);
      if (segLen < 2 || offset + segLen > bytes.length) break;
      if (
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf)
      ) {
        if (offset + 7 <= bytes.length) {
          const height = bytes.readUInt16BE(offset + 3);
          const width = bytes.readUInt16BE(offset + 5);
          if (width > 0 && height > 0) return { width, height };
        }
        break;
      }
      offset += segLen;
    }
  }
  return undefined;
}

function readGlbChunks(bytes: Buffer): { document: Record<string, unknown>; bin?: Buffer } {
  if (bytes.length < 20) throw new Error("GLB header or JSON chunk header is truncated");
  if (bytes.readUInt32LE(0) !== 0x46546c67) throw new Error("Invalid GLB magic (expected glTF)");
  if (bytes.readUInt32LE(4) !== 2) throw new Error("Unsupported GLB version (expected 2)");
  if (bytes.readUInt32LE(8) !== bytes.length) {
    throw new Error("GLB length does not match file size");
  }
  const jsonLength = bytes.readUInt32LE(12);
  const jsonEnd = 20 + jsonLength;
  if (bytes.readUInt32LE(16) !== 0x4e4f534a) throw new Error("First GLB chunk must be JSON");
  if (jsonLength % 4 || jsonEnd > bytes.length) throw new Error("Invalid GLB JSON chunk length");
  let bin: Buffer | undefined;
  if (jsonEnd < bytes.length) {
    if (jsonEnd + 8 > bytes.length) throw new Error("GLB BIN chunk header is truncated");
    const binLength = bytes.readUInt32LE(jsonEnd);
    if (bytes.readUInt32LE(jsonEnd + 4) !== 0x004e4942) {
      throw new Error("Second GLB chunk must be BIN");
    }
    if (binLength % 4 || jsonEnd + 8 + binLength !== bytes.length) {
      throw new Error("Invalid GLB BIN chunk length");
    }
    bin = bytes.subarray(jsonEnd + 8, jsonEnd + 8 + binLength);
  }
  const json = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
    bytes.subarray(20, jsonEnd),
  );
  const document = asRecord(JSON.parse(json));
  if (!document || asRecord(document.asset)?.version !== "2.0") {
    throw new Error('GLB JSON must declare glTF asset version "2.0"');
  }
  return { document, bin };
}

function readAccessorSlice(
  bin: Buffer,
  bufferViews: unknown[],
  accessor: Record<string, unknown>,
  expectedComponents: number,
): { count: number; readValue: (elementIndex: number, comp: number) => number } | undefined {
  const viewIdx = accessor.bufferView;
  if (!isValidIndex(viewIdx, bufferViews.length)) return undefined;
  const view = asRecord(bufferViews[viewIdx]);
  if (!view || (view.buffer !== undefined && view.buffer !== 0)) return undefined;
  const count = accessor.count;
  const compType = accessor.componentType;
  const compSize = componentSize(compType);
  const comps = typeComponents(accessor.type);
  if (
    typeof count !== "number" ||
    !Number.isInteger(count) ||
    count < 0 ||
    compSize === 0 ||
    comps !== expectedComponents
  ) {
    return undefined;
  }
  const viewOffset = typeof view.byteOffset === "number" ? view.byteOffset : 0;
  const viewLength = typeof view.byteLength === "number" ? view.byteLength : 0;
  const accOffset = typeof accessor.byteOffset === "number" ? accessor.byteOffset : 0;
  const defaultStride = compSize * comps;
  const stride =
    typeof view.byteStride === "number" && view.byteStride >= defaultStride
      ? view.byteStride
      : defaultStride;
  const base = viewOffset + accOffset;
  if (base < 0 || viewOffset + viewLength > bin.length) return undefined;
  if (count > 0 && base + (count - 1) * stride + defaultStride > viewOffset + viewLength) {
    return undefined;
  }
  const readValue = (elementIndex: number, comp: number): number => {
    const pos = base + elementIndex * stride + comp * compSize;
    switch (compType) {
      case 5121:
        return bin.readUInt8(pos);
      case 5123:
        return bin.readUInt16LE(pos);
      case 5125:
        return bin.readUInt32LE(pos);
      case 5126:
        return bin.readFloatLE(pos);
      default:
        return 0;
    }
  };
  return { count, readValue };
}

function countDegenerateTriangles(
  bin: Buffer,
  bufferViews: unknown[],
  posAcc: Record<string, unknown>,
  idxAcc: Record<string, unknown> | undefined,
  maxTrisRemaining: number,
): number {
  if (posAcc.componentType !== 5126) return 0;
  const positions = readAccessorSlice(bin, bufferViews, posAcc, 3);
  if (!positions) return 0;
  const indices = idxAcc ? readAccessorSlice(bin, bufferViews, idxAcc, 1) : undefined;
  const triCount = Math.min(
    maxTrisRemaining,
    Math.floor((indices ? indices.count : positions.count) / 3),
  );
  let degenerate = 0;
  for (let t = 0; t < triCount; t++) {
    const i0 = indices ? indices.readValue(t * 3, 0) : t * 3;
    const i1 = indices ? indices.readValue(t * 3 + 1, 0) : t * 3 + 1;
    const i2 = indices ? indices.readValue(t * 3 + 2, 0) : t * 3 + 2;
    if (i0 === i1 || i1 === i2 || i0 === i2) {
      degenerate++;
      continue;
    }
    if (i0 >= positions.count || i1 >= positions.count || i2 >= positions.count) continue;
    const ax = positions.readValue(i0, 0);
    const ay = positions.readValue(i0, 1);
    const az = positions.readValue(i0, 2);
    const bx = positions.readValue(i1, 0) - ax;
    const by = positions.readValue(i1, 1) - ay;
    const bz = positions.readValue(i1, 2) - az;
    const cx = positions.readValue(i2, 0) - ax;
    const cy = positions.readValue(i2, 1) - ay;
    const cz = positions.readValue(i2, 2) - az;
    const nx = by * cz - bz * cy;
    const ny = bz * cx - bx * cz;
    const nz = bx * cy - by * cx;
    const areaSq = nx * nx + ny * ny + nz * nz;
    if (!Number.isFinite(areaSq) || areaSq < 1e-24) degenerate++;
  }
  return degenerate;
}

export function inspectGlbBuffer(
  bytes: Buffer,
  options: InspectGlbOptions = {},
): GlbInspectionReport {
  const warnings: string[] = [];
  const report: GlbInspectionReport = {
    valid: false,
    byteLength: bytes.length,
    meshCount: 0,
    materialCount: 0,
    nodeCount: 0,
    primitiveCount: 0,
    hasBounds: false,
    vertexCount: 0,
    triangleCount: 0,
    hasUv: false,
    hasNormals: false,
    degenerateTriangleCount: 0,
    animationCount: 0,
    animationNames: [],
    materialNames: [],
    textureCount: 0,
    extensionsUsed: [],
    dracoCompressed: false,
    meshoptCompressed: false,
    warnings,
    errors: [],
  };

  try {
    if (bytes.length >= 8 && bytes.readUInt32LE(0) === 0x46546c67) {
      report.version = bytes.readUInt32LE(4);
    }
    const { document, bin } = readGlbChunks(bytes);
    const meshes = Array.isArray(document.meshes) ? document.meshes : [];
    const accessors = Array.isArray(document.accessors) ? document.accessors : [];
    const materials = Array.isArray(document.materials) ? document.materials : [];
    const bufferViews = Array.isArray(document.bufferViews) ? document.bufferViews : [];
    const images = Array.isArray(document.images) ? document.images : [];
    const textures = Array.isArray(document.textures) ? document.textures : [];
    const animations = Array.isArray(document.animations) ? document.animations : [];
    const extensionsUsed = Array.isArray(document.extensionsUsed)
      ? document.extensionsUsed.filter((x): x is string => typeof x === "string")
      : [];

    report.meshCount = meshes.length;
    report.materialCount = materials.length;
    report.nodeCount = Array.isArray(document.nodes) ? document.nodes.length : 0;
    report.textureCount = textures.length;
    report.animationCount = animations.length;
    report.animationNames = animations.map((anim, i) => {
      const name = asRecord(anim)?.name;
      return typeof name === "string" && name.trim() ? name : `clip_${i}`;
    });
    report.materialNames = materials.map((mat, i) => {
      const name = asRecord(mat)?.name;
      return typeof name === "string" && name.trim() ? name : `material_${i}`;
    });
    report.extensionsUsed = extensionsUsed;
    report.dracoCompressed = extensionsUsed.includes("KHR_draco_mesh_compression");
    report.meshoptCompressed = extensionsUsed.includes("EXT_meshopt_compression");

    if (!meshes.length) report.errors.push("GLB contains no meshes");
    if (report.dracoCompressed) {
      warnings.push(
        "GLB uses KHR_draco_mesh_compression; downstream Three.js viewers must provide dracoDecoderPath.",
      );
    }

    let minBounds: ModelingVec3 | undefined;
    let maxBounds: ModelingVec3 | undefined;
    let totalVerts = 0;
    let totalTris = 0;
    let anyUv = false;
    let anyNormal = false;
    let totalDegenerate = 0;
    let trisCheckedForDegeneracy = 0;

    for (let m = 0; m < meshes.length; m++) {
      const primitives = asRecord(meshes[m])?.primitives;
      if (!Array.isArray(primitives) || !primitives.length) {
        report.errors.push(`Mesh ${m} contains no primitives`);
        continue;
      }
      for (let p = 0; p < primitives.length; p++) {
        report.primitiveCount++;
        const primitive = asRecord(primitives[p]);
        const attributes = asRecord(primitive?.attributes);
        if (!primitive || !attributes) {
          report.errors.push(`Mesh ${m} primitive ${p} is invalid`);
          continue;
        }
        if (
          primitive.material !== undefined &&
          !isValidIndex(primitive.material, materials.length)
        ) {
          report.errors.push(`Mesh ${m} primitive ${p} references invalid material`);
        }
        if (attributes.TEXCOORD_0 !== undefined) anyUv = true;
        if (attributes.NORMAL !== undefined) anyNormal = true;

        const posIndex = attributes.POSITION;
        if (!isValidIndex(posIndex, accessors.length)) {
          report.errors.push(`Mesh ${m} primitive ${p} has missing or invalid POSITION accessor`);
          continue;
        }
        const accessor = asRecord(accessors[posIndex]);
        if (!accessor) continue;
        if (
          typeof accessor.count === "number" &&
          Number.isInteger(accessor.count) &&
          accessor.count > 0
        ) {
          totalVerts += accessor.count;
        }
        const min = accessor.min;
        const max = accessor.max;
        const isVec3 = (v: unknown): v is ModelingVec3 =>
          Array.isArray(v) &&
          v.length === 3 &&
          v.every((n) => typeof n === "number" && Number.isFinite(n));
        if (!isVec3(min) || !isVec3(max)) {
          report.errors.push(
            `Mesh ${m} primitive ${p} POSITION accessor lacks finite min/max bounds`,
          );
        } else {
          if (!minBounds || !maxBounds) {
            minBounds = [...min] as ModelingVec3;
            maxBounds = [...max] as ModelingVec3;
          } else {
            for (let axis = 0; axis < 3; axis++) {
              minBounds[axis] = Math.min(minBounds[axis]!, min[axis]!);
              maxBounds[axis] = Math.max(maxBounds[axis]!, max[axis]!);
            }
          }
        }

        const mode = typeof primitive.mode === "number" ? primitive.mode : 4;
        const idxAcc =
          primitive.indices !== undefined && isValidIndex(primitive.indices, accessors.length)
            ? asRecord(accessors[primitive.indices])
            : undefined;
        const elemCount =
          typeof idxAcc?.count === "number"
            ? idxAcc.count
            : typeof accessor.count === "number"
              ? accessor.count
              : 0;
        if (mode === 4) totalTris += Math.floor(elemCount / 3);
        else if (mode === 5 || mode === 6) totalTris += Math.max(0, elemCount - 2);

        if (
          bin &&
          !report.dracoCompressed &&
          !report.meshoptCompressed &&
          mode === 4 &&
          trisCheckedForDegeneracy < 200_000
        ) {
          const remaining = 200_000 - trisCheckedForDegeneracy;
          const primTris = Math.min(remaining, Math.floor(elemCount / 3));
          totalDegenerate += countDegenerateTriangles(
            bin,
            bufferViews,
            accessor,
            idxAcc,
            remaining,
          );
          trisCheckedForDegeneracy += primTris;
        }
      }
    }

    report.vertexCount = totalVerts;
    report.triangleCount = totalTris;
    report.hasUv = anyUv;
    report.hasNormals = anyNormal;
    report.degenerateTriangleCount = totalDegenerate;
    if (minBounds && maxBounds) {
      report.hasBounds = true;
      report.bounds = { min: minBounds, max: maxBounds };
    }

    if (bin && images.length > 0) {
      let maxDim = 0;
      for (const rawImg of images) {
        const img = asRecord(rawImg);
        if (!img || !isValidIndex(img.bufferView, bufferViews.length)) continue;
        const view = asRecord(bufferViews[img.bufferView]);
        if (!view || (view.buffer !== undefined && view.buffer !== 0)) continue;
        const offset = typeof view.byteOffset === "number" ? view.byteOffset : 0;
        const len = typeof view.byteLength === "number" ? view.byteLength : 0;
        if (offset < 0 || len <= 0 || offset + len > bin.length) continue;
        const dims = parseImageDimensions(bin.subarray(offset, offset + len));
        if (dims) maxDim = Math.max(maxDim, dims.width, dims.height);
      }
      if (maxDim > 0) report.maxTextureDimension = maxDim;
    }

    if (!anyUv) {
      if (options.requireUv) report.errors.push("GLB lacks TEXCOORD_0 UV coordinates");
      else warnings.push("GLB lacks TEXCOORD_0 UV coordinates; PBR texture mapping may not apply.");
    }
    if (!anyNormal) warnings.push("GLB lacks vertex NORMAL attributes.");
    if (totalDegenerate > 0) {
      warnings.push(`Detected ${totalDegenerate} degenerate/zero-area triangle(s).`);
    }
    const maxTexBudget = options.maxTextureDimensionBudget ?? 4096;
    if (report.maxTextureDimension && report.maxTextureDimension > maxTexBudget) {
      warnings.push(
        `Max embedded texture dimension (${report.maxTextureDimension}px) exceeds budget (${maxTexBudget}px).`,
      );
    }
    if (options.polycountBudget !== undefined && totalTris > options.polycountBudget) {
      report.errors.push(
        `Triangle count (${totalTris}) exceeds polycountBudget (${options.polycountBudget}).`,
      );
    }
  } catch (error) {
    report.errors.push((error as Error).message);
  }

  report.valid = report.errors.length === 0 && report.hasBounds && report.meshCount > 0;
  return report;
}

export function inspectGlbFile(
  filePath: string,
  options: InspectGlbOptions = {},
): GlbInspectionReport {
  try {
    return inspectGlbBuffer(fs.readFileSync(filePath), options);
  } catch (error) {
    return {
      valid: false,
      byteLength: 0,
      meshCount: 0,
      materialCount: 0,
      nodeCount: 0,
      primitiveCount: 0,
      hasBounds: false,
      errors: [(error as Error).message],
      warnings: [],
    };
  }
}

export function validateSvgBlueprint(
  svgPathOrContent: string,
  options: { isPath?: boolean } = {},
): SvgBlueprintValidation {
  const errors: string[] = [];
  const warnings: string[] = [];
  let svg: string;
  try {
    svg = options.isPath ? fs.readFileSync(svgPathOrContent, "utf8") : svgPathOrContent;
  } catch (error) {
    return {
      ok: false,
      hasViewBox: false,
      primitiveCount: 0,
      errors: [(error as Error).message],
      warnings,
    };
  }
  if (!/<svg\b/i.test(svg)) {
    errors.push("Missing <svg> root element.");
  }
  if (/<script\b/i.test(svg) || /\bon(?:load|error|click|mouseover)\s*=/i.test(svg)) {
    errors.push("SVG blueprint contains disallowed script or inline event handler.");
  }
  const viewBoxMatch = /\bviewBox\s*=\s*["']([^"']+)["']/i.exec(svg);
  const hasViewBox = Boolean(viewBoxMatch?.[1]?.trim());
  if (!hasViewBox) {
    warnings.push("SVG blueprint is missing a viewBox attribute.");
  }
  const primitiveMatches = svg.match(/<(?:path|line|circle|rect|polyline|polygon|ellipse)\b/gi);
  const primitiveCount = primitiveMatches?.length ?? 0;
  if (primitiveCount === 0) {
    errors.push("SVG blueprint contains no drawing primitives.");
  }
  return {
    ok: errors.length === 0,
    hasViewBox,
    ...(hasViewBox ? { viewBox: viewBoxMatch![1]!.trim() } : {}),
    primitiveCount,
    errors,
    warnings,
  };
}
