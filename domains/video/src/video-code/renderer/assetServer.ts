import { randomBytes } from "node:crypto";
import fs from "node:fs";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import path from "node:path";
import { pipeline } from "node:stream";
import {
  type ProjectState,
  type Shot,
  stripOpaqueLightSvgBackgrounds,
} from "../../shared/contracts/index.js";
import { computeDirectoryHash } from "../../shared/hash.js";
import type { IVideoWorkspace } from "../../shared/interfaces.js";
import { resolveContainedPath } from "../../shared/paths.js";
import { type LoopbackAssetServer, TEMPLATE_ASSET_PROP_KEYS } from "./types.js";

export const LOOPBACK_MIME_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml; charset=utf-8",
  ".glb": "model/gltf-binary",
  ".gltf": "model/gltf+json",
  ".json": "application/json; charset=utf-8",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
  ".wav": "audio/wav",
  ".mp3": "audio/mpeg",
  ".m4a": "audio/mp4",
  ".ogg": "audio/ogg",
  ".hdr": "application/octet-stream",
  ".exr": "application/octet-stream",
  ".wasm": "application/wasm",
  ".js": "text/javascript; charset=utf-8",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
};

export function collectScopedAssetIds(
  storyboard: ProjectState["storyboard"],
  shot?: Shot,
): Set<string> | undefined {
  if (!shot || shot.kind === "custom") {
    return undefined;
  }
  const ids = new Set<string>();
  if (storyboard.fontAssetId) ids.add(storyboard.fontAssetId);
  if (storyboard.sansFontAssetId) ids.add(storyboard.sansFontAssetId);
  if (storyboard.monoFontAssetId) ids.add(storyboard.monoFontAssetId);
  if (storyboard.lyricsAssetId) ids.add(storyboard.lyricsAssetId);
  if (shot.captionAssetId) ids.add(shot.captionAssetId);
  for (const key of TEMPLATE_ASSET_PROP_KEYS) {
    const val = shot.props[key];
    if (typeof val === "string" && val.length > 0) ids.add(val);
  }
  return ids;
}

interface ServedAsset {
  filePath: string;
  isBlueprint?: boolean;
  supportsRanges?: boolean;
}

function parseByteRange(range: string, size: number): { start: number; end: number } | undefined {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(range.trim());
  if (!match || size === 0) return undefined;
  const [, from, to] = match;
  if (!from) {
    const suffixLength = Number(to);
    if (!(suffixLength > 0)) return undefined;
    return { start: Math.max(0, size - suffixLength), end: size - 1 };
  }
  const start = Number(from);
  const end = to ? Math.min(Number(to), size - 1) : size - 1;
  return start <= end ? { start, end } : undefined;
}

function serveAsset(req: IncomingMessage, res: ServerResponse, entry: ServedAsset): void {
  const { filePath, isBlueprint, supportsRanges } = entry;
  const stat = fs.lstatSync(filePath, { throwIfNoEntry: false });
  if (!stat?.isFile()) {
    res.writeHead(404).end();
    return;
  }
  const headers: Record<string, string | number> = {
    "Content-Type":
      LOOPBACK_MIME_TYPES[path.extname(filePath).toLowerCase()] ?? "application/octet-stream",
    "Access-Control-Allow-Origin": "*",
    "Cache-Control": "no-store",
  };
  if (supportsRanges) {
    headers["Accept-Ranges"] = "bytes";
    headers["Access-Control-Expose-Headers"] = "Accept-Ranges, Content-Range";
  }
  if (isBlueprint) {
    const body = Buffer.from(
      stripOpaqueLightSvgBackgrounds(fs.readFileSync(filePath, "utf8")),
      "utf8",
    );
    res.writeHead(200, { ...headers, "Content-Length": body.byteLength });
    res.end(req.method === "HEAD" ? undefined : body);
    return;
  }
  const range =
    supportsRanges && req.headers.range ? parseByteRange(req.headers.range, stat.size) : undefined;
  if (range) {
    headers["Content-Range"] = `bytes ${range.start}-${range.end}/${stat.size}`;
    headers["Content-Length"] = range.end - range.start + 1;
  } else if (supportsRanges && req.headers.range) {
    res.writeHead(416, { ...headers, "Content-Range": `bytes */${stat.size}` }).end();
    return;
  } else {
    headers["Content-Length"] = stat.size;
  }
  res.writeHead(range ? 206 : 200, headers);
  if (req.method === "HEAD") res.end();
  else pipeline(fs.createReadStream(filePath, range), res, () => {});
}

export async function startLoopbackAssetServer(
  workspace: IVideoWorkspace,
  project: ProjectState,
  repoRoot: string,
  shot?: Shot,
): Promise<LoopbackAssetServer> {
  const { projectDir } = workspace.getProjectPaths(project.id);
  const scopedIds = collectScopedAssetIds(project.storyboard, shot);
  const captionIds: string[] = [];
  const servedAssets = new Map<string, ServedAsset>();

  for (const asset of project.assets) {
    if (scopedIds && !scopedIds.has(asset.id)) continue;
    if (asset.kind === "captions") {
      captionIds.push(asset.id);
      continue;
    }
    const filePath = resolveContainedPath(projectDir, asset.relativePath);
    if (!fs.statSync(filePath, { throwIfNoEntry: false })?.isFile()) continue;
    servedAssets.set(asset.id, {
      filePath,
      isBlueprint:
        asset.kind === "svg_blueprint" || path.extname(filePath).toLowerCase() === ".svg",
      supportsRanges: asset.kind === "video" || asset.kind === "audio",
    });
  }

  // Keep small captions JSON inline so compositions decode synchronously with zero async fetch.
  const inlineCaptions =
    captionIds.length > 0
      ? workspace.resolveAssetDataUris(project.id, { assetIds: captionIds, includeCaptions: true })
      : {};
  const dracoDir = path.join(
    repoRoot,
    "node_modules",
    "three",
    "examples",
    "jsm",
    "libs",
    "draco",
    "gltf",
  );
  const hasDraco = fs.statSync(dracoDir, { throwIfNoEntry: false })?.isDirectory() === true;

  if (servedAssets.size === 0 && !hasDraco) {
    return { assetUrls: inlineCaptions, close: async () => undefined };
  }

  const token = randomBytes(16).toString("hex");
  const assetPrefix = `/${token}/assets/`;
  const dracoPrefix = `/${token}/draco/`;
  const server = http.createServer((req, res) => {
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405, { Allow: "GET, HEAD" }).end();
      return;
    }
    const urlPath = (req.url ?? "").split("?", 1)[0]!;
    let entry: ServedAsset | undefined;
    try {
      if (urlPath.startsWith(assetPrefix)) {
        const encodedId = urlPath.slice(assetPrefix.length).split("/", 1)[0]!;
        entry = servedAssets.get(decodeURIComponent(encodedId));
      } else if (hasDraco && urlPath.startsWith(dracoPrefix)) {
        const relativePath = decodeURIComponent(urlPath.slice(dracoPrefix.length));
        entry = { filePath: resolveContainedPath(dracoDir, relativePath) };
      }
    } catch {
      res.writeHead(404).end();
      return;
    }
    if (!entry) {
      res.writeHead(404).end();
      return;
    }
    try {
      serveAsset(req, res, entry);
    } catch {
      if (res.headersSent) res.destroy();
      else res.writeHead(500).end();
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });

  const addr = server.address();
  if (!addr || typeof addr === "string") {
    server.close();
    throw new Error("Failed to bind loopback asset server");
  }
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const assetUrls = {
    ...inlineCaptions,
    ...Object.fromEntries(
      Array.from(servedAssets, ([id, { filePath }]) => [
        id,
        `${baseUrl}${assetPrefix}${encodeURIComponent(id)}/${encodeURIComponent(path.basename(filePath))}`,
      ]),
    ),
    ...(hasDraco ? { __draco_decoder_path__: `${baseUrl}${dracoPrefix}` } : {}),
  };
  return {
    assetUrls,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

export function computeSharedModulesHash(projectDir: string): string | undefined {
  const sharedDir = resolveContainedPath(projectDir, "shots/_shared");
  if (!fs.statSync(sharedDir, { throwIfNoEntry: false })?.isDirectory()) {
    return undefined;
  }
  return computeDirectoryHash(sharedDir);
}
