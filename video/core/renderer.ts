import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import path from "node:path";
import { pipeline } from "node:stream";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { bundle } from "@remotion/bundler";
import {
  type CancelSignal,
  makeCancelSignal,
  renderMedia,
  renderStill,
  selectComposition,
} from "@remotion/renderer";
import {
  computeShotTimeline,
  type ProjectState,
  type RenderArtifactRecord,
  type RenderJob,
  RenderJobSchema,
  type Shot,
  type StillImageFormat,
  stripOpaqueLightSvgBackgrounds,
  totalStoryboardFrames,
  type VideoCodec,
} from "../contracts/index.js";
import { computeDirectoryHash, sha256File, sha256Json, shortId } from "./hash.js";
import type { IVideoWorkspace } from "./interfaces.js";
import { assertShotCodePath, resolveContainedPath } from "./paths.js";
import { resolveConfiguredBrowserExecutable, resolveRuntimeToolCommand } from "./pluginRegistry.js";
import { findPreset, resolvePresetFile } from "./presetCatalog.js";
import { probeMedia } from "./qc.js";

export interface RenderProgressUpdate {
  phase: RenderJob["phase"];
  progress: number;
  renderedFrames: number;
  totalFrames: number;
}

export interface RenderOptions {
  force?: boolean;
  scale?: number;
  browserExecutablePath?: string;
  repoRoot?: string;
  ensureAudioTrack?: boolean;
  codec?: VideoCodec;
  normalizeLoudness?: boolean;
  lutId?: string;
  transparent?: boolean;
  onProgress?: (update: RenderProgressUpdate) => void;
  cancelSignal?: CancelSignal;
}

export interface RenderStillOptions {
  frame?: number;
  frames?: number[];
  scale?: number;
  force?: boolean;
  imageFormat?: StillImageFormat;
  transparent?: boolean;
  browserExecutablePath?: string;
  repoRoot?: string;
}

interface ShotStill {
  frame: number;
  artifact: RenderArtifactRecord;
  absolutePath: string;
}

export interface AudioClip {
  kind: "narration" | "bgm" | "sfx";
  assetId: string;
  startFrame: number;
  durationInFrames: number;
  volume: number;
  loop?: boolean;
  duckUnderWindowsSec?: Array<{ startSec: number; endSec: number }>;
  duckFactor?: number;
  trimDurationSec?: number;
}

interface CustomShotSource {
  id: string;
  filename: string;
  sha256: string;
}

interface ActiveRenderJobEntry {
  job: RenderJob;
  cancel: () => void;
  cancelled: boolean;
  formatKey: string;
}

interface LoopbackAssetServer {
  assetUrls: Record<string, string>;
  close: () => Promise<void>;
}

const runFile = promisify(execFile);
const defaultRepoRoot = fileURLToPath(new URL("../../", import.meta.url));
const sampleRate = 48_000;

const LOOPBACK_MIME_TYPES: Record<string, string> = {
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

const TEMPLATE_ASSET_PROP_KEYS = [
  "assetId",
  "productAssetId",
  "modelAssetId",
  "blueprintAssetId",
  "screenAssetId",
  "backdropAssetId",
  "hdriAssetId",
  "videoAssetId",
] as const;

const VIDEO_EXTENSIONS: Record<VideoCodec, string> = {
  h264: "mp4",
  vp9: "webm",
  prores: "mov",
  gif: "gif",
};

const MUX_AUDIO_CODECS = { h264: "aac", vp9: "libopus", prores: "pcm_s16le" } as const;

function renderFormat(options?: RenderOptions) {
  const codec = options?.codec ?? "h264";
  if (options?.lutId && codec !== "h264") throw new Error("LUT grading requires the h264 codec");
  return {
    codec,
    lutId: options?.lutId,
    transparent: options?.transparent === true && (codec === "vp9" || codec === "prores"),
    normalizeLoudness: options?.normalizeLoudness === true && codec !== "gif",
  };
}

function renderScale(scale = 1): number {
  if (!Number.isFinite(scale) || scale <= 0 || scale > 16) {
    throw new Error("Render scale must be greater than 0 and at most 16");
  }
  return scale;
}

function fmtNum(value: number): string {
  if (!Number.isFinite(value) || Math.abs(value) < 1e-6) return "0";
  return Number(value.toFixed(4)).toString();
}

function moduleSpecifier(entry: string, filename: string): string {
  const relative = path.relative(path.dirname(entry), filename).replaceAll("\\", "/");
  const specifier =
    path.isAbsolute(relative) || relative.startsWith("../") ? relative : `./${relative}`;
  return JSON.stringify(specifier.replace(/\.tsx?$/, ".js"));
}

function customEntry(entry: string, remotionDir: string, sources: CustomShotSource[]): string {
  const imports = sources.map(
    ({ filename }, index) => `import * as Shot${index} from ${moduleSpecifier(entry, filename)};`,
  );
  const renderers = sources.map(
    ({ id }, index) => `  ${JSON.stringify(id)}: Shot${index}.CustomShot ?? Shot${index}.default,`,
  );
  return [
    'import React from "react";',
    'import { Composition, registerRoot } from "remotion";',
    `import { RemotionRoot } from ${moduleSpecifier(entry, path.join(remotionDir, "Root.tsx"))};`,
    ...imports,
    "const customShotRenderers = {",
    ...renderers,
    "};",
    // Wrap each registered composition without putting React components in serialized input props.
    "function injectRenderers(children) {",
    "  return React.Children.map(children, (child) => {",
    "    if (!React.isValidElement(child)) return child;",
    "    if (child.type === Composition) {",
    "      const Component = child.props.component;",
    "      return React.cloneElement(child, {",
    "        component: (props) => <Component {...props} customShotRenderers={customShotRenderers} />,",
    "      });",
    "    }",
    "    return child.props.children ? React.cloneElement(child, {}, injectRenderers(child.props.children)) : child;",
    "  });",
    "}",
    "function CustomRoot() {",
    "  return <>{injectRenderers(RemotionRoot({}))}</>;",
    "}",
    "registerRoot(CustomRoot);",
    "",
  ].join("\n");
}

function mergeTimeWindows(
  windows: Array<{ startSec: number; endSec: number }>,
): Array<{ startSec: number; endSec: number }> {
  if (windows.length <= 1) return windows;
  const sorted = [...windows].sort((a, b) => a.startSec - b.startSec);
  const merged: Array<{ startSec: number; endSec: number }> = [sorted[0]!];
  for (let i = 1; i < sorted.length; i++) {
    const next = sorted[i]!;
    const current = merged[merged.length - 1]!;
    if (next.startSec <= current.endSec + 0.05) {
      current.endSec = Math.max(current.endSec, next.endSec);
    } else {
      merged.push({ ...next });
    }
  }
  return merged;
}

function buildDuckedVolumeFilter(
  baseVolume: number,
  duckFactor: number,
  windows: Array<{ startSec: number; endSec: number }>,
): string {
  if (windows.length === 0 || duckFactor >= 0.999) {
    return `volume=${fmtNum(baseVolume)}`;
  }
  const merged = mergeTimeWindows(windows);
  const ramp = 0.12;
  const duckTerms = merged.map(({ startSec, endSec }) => {
    const s = Math.max(0, startSec);
    const e = Math.max(s + 0.02, endSec);
    const r = Math.min(ramp, (e - s) / 3);
    const sIn = fmtNum(s);
    const sHold = fmtNum(s + r);
    const eHold = fmtNum(e - r);
    const eOut = fmtNum(e);
    if (r < 0.01) {
      return `between(t,${sIn},${eOut})`;
    }
    return `if(between(t,${sIn},${sHold}),(t-${sIn})/${fmtNum(r)},if(between(t,${sHold},${eHold}),1,if(between(t,${eHold},${eOut}),(${eOut}-t)/${fmtNum(r)},0)))`;
  });
  const maskExpr = duckTerms.length === 1 ? duckTerms[0]! : `min(1,${duckTerms.join("+")})`;
  const depth = fmtNum(1 - duckFactor);
  const base = fmtNum(baseVolume);
  return `volume='${base}*(1-${depth}*${maskExpr})':eval=frame`;
}

export function collectAudioClips(project: ProjectState, shot?: Shot): AudioClip[] {
  const { storyboard } = project;
  const { fps } = storyboard;
  const clips: AudioClip[] = [];
  const narrationWindows: Array<{ startSec: number; endSec: number }> = [];

  if (shot) {
    if (shot.audioAssetId) {
      clips.push({
        kind: "narration",
        assetId: shot.audioAssetId,
        startFrame: 0,
        durationInFrames: shot.durationInFrames,
        volume: 1,
      });
    }
    return clips;
  }

  const timeline = computeShotTimeline(storyboard);
  const totalFrames = totalStoryboardFrames(storyboard);
  for (const { shot: item, startFrame } of timeline) {
    if (item.audioAssetId) {
      const assetMeta = project.assets.find((entry) => entry.id === item.audioAssetId);
      const startSec = startFrame / fps;
      const maxEndSec = (startFrame + item.durationInFrames) / fps;
      const endSec = assetMeta?.durationSec
        ? Math.min(maxEndSec, startSec + assetMeta.durationSec)
        : maxEndSec;
      narrationWindows.push({ startSec, endSec });
      clips.push({
        kind: "narration",
        assetId: item.audioAssetId,
        startFrame,
        durationInFrames: item.durationInFrames,
        volume: 1,
      });
    }
  }

  if (storyboard.backgroundAudioAssetId) {
    const duckDb = storyboard.backgroundAudioDuckingDb ?? -10;
    const duckFactor = duckDb < 0 ? 10 ** (duckDb / 20) : 1;
    clips.push({
      kind: "bgm",
      assetId: storyboard.backgroundAudioAssetId,
      startFrame: 0,
      durationInFrames: totalFrames,
      volume: storyboard.backgroundAudioVolume ?? 0.22,
      loop: storyboard.backgroundAudioLoop ?? true,
      duckUnderWindowsSec: narrationWindows,
      duckFactor,
    });
  }

  for (const cue of storyboard.sfxCues ?? []) {
    if (cue.frame >= totalFrames) continue;
    clips.push({
      kind: "sfx",
      assetId: cue.assetId,
      startFrame: cue.frame,
      durationInFrames: Math.max(1, totalFrames - cue.frame),
      volume: cue.volume ?? 0.65,
      trimDurationSec: cue.durationSec,
    });
  }

  return clips;
}

// A catalog basename and FFmpeg's cwd keep Windows drive letters out of the filter graph.
function videoEncoding(lutPath?: string) {
  if (!lutPath) return ["-c:v", "copy"];
  const file = path.basename(lutPath);
  if (!/^[a-z0-9_-]+\.cube$/i.test(file)) throw new Error("Invalid LUT filename");
  return [
    "-vf",
    `lut3d=file=${file}:interp=tetrahedral`,
    "-c:v",
    "libx264",
    "-crf",
    "16",
    "-pix_fmt",
    "yuv420p",
  ];
}

export function buildMuxAudioArgs(params: {
  source: string;
  destination: string;
  clips: AudioClip[];
  resolveAsset: (id: string) => string;
  fps: number;
  durationInFrames: number;
  includeSourceAudio?: boolean;
  codec?: keyof typeof MUX_AUDIO_CODECS;
  normalizeLoudness?: boolean;
  lutPath?: string;
  loudnessPass?:
    | "measure"
    | { inputI: number; inputTp: number; inputLra: number; threshold: number; offset: number };
}): string[] {
  const {
    source,
    destination,
    clips,
    resolveAsset,
    fps,
    durationInFrames,
    includeSourceAudio,
    codec = "h264",
    normalizeLoudness = false,
  } = params;
  const durationSec = durationInFrames / fps;
  const args = ["-y", "-hide_banner", "-loglevel", "error", "-nostdin", "-i", source];

  if (clips.length === 0 && !includeSourceAudio) {
    args.push(
      "-f",
      "lavfi",
      "-i",
      `anullsrc=r=${sampleRate}:cl=stereo`,
      "-map",
      "0:v:0",
      "-map",
      "1:a:0",
    );
  } else {
    const filters: string[] = [];
    const mixLabels: string[] = [];

    if (includeSourceAudio) {
      filters.push(
        `[0:a:0]aformat=sample_rates=${sampleRate}:channel_layouts=stereo,` +
          `asetpts=PTS-STARTPTS,atrim=duration=${fmtNum(durationSec)}[acomp]`,
      );
      mixLabels.push("[acomp]");
    }

    clips.forEach((clip, index) => {
      if (clip.kind === "bgm" && clip.loop) {
        args.push("-stream_loop", "-1");
      }
      args.push("-i", resolveAsset(clip.assetId));
      const inputIdx = index + 1;
      const delaySamples = Math.round((clip.startFrame * sampleRate) / fps);
      const trimSec =
        clip.trimDurationSec !== undefined
          ? Math.min(clip.trimDurationSec, clip.durationInFrames / fps)
          : clip.durationInFrames / fps;
      const chain: string[] = [
        `aformat=sample_rates=${sampleRate}:channel_layouts=stereo`,
        "asetpts=PTS-STARTPTS",
        `atrim=duration=${fmtNum(trimSec)}`,
      ];
      if (clip.kind === "bgm") {
        chain.push(
          buildDuckedVolumeFilter(
            clip.volume,
            clip.duckFactor ?? 1,
            clip.duckUnderWindowsSec ?? [],
          ),
        );
      } else if (Math.abs(clip.volume - 1) > 1e-4) {
        chain.push(`volume=${fmtNum(clip.volume)}`);
      }
      if (delaySamples > 0) {
        chain.push(`adelay=${delaySamples}S:all=1`);
      }
      filters.push(`[${inputIdx}:a:0]${chain.join(",")}[a${index}]`);
      mixLabels.push(`[a${index}]`);
    });

    const pass = params.loudnessPass;
    let loudness = "loudnorm=I=-14:TP=-1.5:LRA=11";
    if (pass === "measure") loudness += ":print_format=json";
    else if (pass) {
      loudness += `:measured_I=${pass.inputI}:measured_TP=${pass.inputTp}:measured_LRA=${pass.inputLra}:measured_thresh=${pass.threshold}:offset=${pass.offset}:linear=true`;
    }
    // The limiter's automatic makeup gain would raise a normalized mix above its target.
    const masterFilters = [
      `apad=whole_dur=${fmtNum(durationSec)}`,
      `atrim=duration=${fmtNum(durationSec)}`,
      normalizeLoudness ? `${loudness}[audio]` : "alimiter=limit=0.95[audio]",
    ].join(",");
    if (mixLabels.length === 1) {
      filters.push(`${mixLabels[0]}${masterFilters}`);
    } else {
      filters.push(
        `${mixLabels.join("")}amix=inputs=${mixLabels.length}:normalize=0,${masterFilters}`,
      );
    }
    args.push("-filter_complex", filters.join(";"));
    if (pass === "measure") {
      args.push("-loglevel", "info", "-nostats", "-map", "[audio]", "-f", "null", "-");
      return args;
    }
    args.push("-map", "0:v:0", "-map", "[audio]");
  }

  args.push(...videoEncoding(params.lutPath), "-c:a", MUX_AUDIO_CODECS[codec]);
  if (normalizeLoudness) args.push("-ar", String(sampleRate));
  args.push("-t", fmtNum(durationSec), "-shortest");
  if (codec !== "vp9") args.push("-movflags", "+faststart");
  args.push(destination);
  return args;
}

async function finishVideo(
  params: Parameters<typeof buildMuxAudioArgs>[0],
  mixAudio: boolean,
): Promise<void> {
  const ffmpeg = resolveRuntimeToolCommand("ffmpeg", "ffmpeg");
  if (params.normalizeLoudness && (params.clips.length || params.includeSourceAudio)) {
    // Measure the mixed timeline, including narration ducking, before encoding the delivery file.
    const firstPass = buildMuxAudioArgs({ ...params, loudnessPass: "measure" });
    const { stderr } = await runFile(ffmpeg, firstPass, { windowsHide: true });
    const report = stderr.match(/\{\s*"input_i"[^}]+\}/)?.[0];
    if (!report) throw new Error("Missing FFmpeg loudness measurement");
    const measured = JSON.parse(report);
    const values = {
      inputI: Number(measured.input_i),
      inputTp: Number(measured.input_tp),
      inputLra: Number(measured.input_lra),
      threshold: Number(measured.input_thresh),
      offset: Number(measured.target_offset),
    };
    // Silence and clips shorter than an EBU gating interval may return -inf.
    if (Object.values(values).every(Number.isFinite)) params.loudnessPass = values;
  }
  const args = mixAudio
    ? buildMuxAudioArgs(params)
    : [
        "-y",
        "-hide_banner",
        "-loglevel",
        "error",
        "-nostdin",
        "-i",
        params.source,
        ...videoEncoding(params.lutPath),
        "-c:a",
        "copy",
        "-movflags",
        "+faststart",
        params.destination,
      ];
  await runFile(ffmpeg, args, {
    windowsHide: true,
    cwd: params.lutPath ? path.dirname(params.lutPath) : undefined,
  });
}

function scaledH264Dimension(dimension: number, scale: number): number {
  // Remotion reduces the composition dimension until the scaled H.264 dimension is even.
  let scaled = Math.round(dimension * scale);
  while (scaled % 2 !== 0) {
    dimension -= 1;
    scaled = Math.round(dimension * scale);
  }
  return scaled;
}

function collectScopedAssetIds(
  storyboard: ProjectState["storyboard"],
  shot?: Shot,
): Set<string> | undefined {
  if (!shot || shot.kind === "custom") {
    return undefined;
  }
  const ids = new Set<string>();
  if (storyboard.fontAssetId) ids.add(storyboard.fontAssetId);
  if (storyboard.monoFontAssetId) ids.add(storyboard.monoFontAssetId);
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

async function startLoopbackAssetServer(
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

function computeSharedModulesHash(projectDir: string): string | undefined {
  const sharedDir = resolveContainedPath(projectDir, "shots/_shared");
  if (!fs.statSync(sharedDir, { throwIfNoEntry: false })?.isDirectory()) {
    return undefined;
  }
  return computeDirectoryHash(sharedDir);
}

export class VideoRenderer {
  private readonly bundles = new Map<string, Promise<string>>();
  private readonly jobs = new Map<string, ActiveRenderJobEntry>();

  constructor(
    private readonly workspace: IVideoWorkspace,
    private readonly options: { repoRoot?: string; browserExecutablePath?: string } = {},
  ) {}

  startFinalRenderJob(projectId: string, options?: RenderOptions): RenderJob {
    return this.startRenderJob(projectId, "final", undefined, options);
  }

  startShotPreviewJob(projectId: string, shotId: string, options?: RenderOptions): RenderJob {
    return this.startRenderJob(projectId, "shot_preview", shotId, options);
  }

  getRenderJob(jobId: string): RenderJob | undefined {
    const entry = this.jobs.get(jobId);
    return entry ? { ...entry.job } : undefined;
  }

  listRenderJobs(projectId?: string): RenderJob[] {
    const all = Array.from(this.jobs.values(), ({ job }) => ({ ...job }));
    const filtered = projectId ? all.filter((job) => job.projectId === projectId) : all;
    return filtered.sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
  }

  hasActiveRenderJobs(projectId?: string): boolean {
    for (const entry of this.jobs.values()) {
      if (projectId !== undefined && entry.job.projectId !== projectId) continue;
      if (entry.job.status === "queued" || entry.job.status === "running") return true;
    }
    return false;
  }

  clearBundleCache(): { clearedMemoryEntries: number } {
    if (this.hasActiveRenderJobs()) {
      throw new Error("Cannot clear Remotion bundle cache while render jobs are queued or running");
    }
    const clearedMemoryEntries = this.bundles.size;
    this.bundles.clear();
    return { clearedMemoryEntries };
  }

  cancelRenderJob(jobId: string): RenderJob {
    const entry = this.jobs.get(jobId);
    if (!entry) {
      throw new Error(`Unknown render job '${jobId}'`);
    }
    if (entry.job.status === "queued" || entry.job.status === "running") {
      entry.cancelled = true;
      const now = new Date().toISOString();
      entry.job = RenderJobSchema.parse({
        ...entry.job,
        status: "cancelled",
        phase: "cancelled",
        updatedAt: now,
        completedAt: now,
        etaSec: undefined,
      });
      try {
        entry.cancel();
      } catch {
        // Ignore cancellation signal errors if already terminated.
      }
    }
    return { ...entry.job };
  }

  private startRenderJob(
    projectId: string,
    kind: "final" | "shot_preview",
    shotId: string | undefined,
    options?: RenderOptions,
  ): RenderJob {
    const project = this.workspace.loadProject(projectId);
    const shot = shotId ? project.storyboard.shots.find((s) => s.id === shotId) : undefined;
    if (shotId && !shot) {
      throw new Error(`Shot ${shotId} does not exist in project ${projectId}`);
    }

    // Deduplicate concurrent active renders for the same target and output format.
    const formatKey = sha256Json({
      ...renderFormat(options),
      scale: options?.scale ?? 1,
      ensureAudioTrack: !!options?.ensureAudioTrack,
    });
    for (const existing of this.jobs.values()) {
      if (
        existing.job.projectId === projectId &&
        existing.job.kind === kind &&
        existing.job.shotId === shotId &&
        existing.formatKey === formatKey &&
        (existing.job.status === "queued" || existing.job.status === "running")
      ) {
        return { ...existing.job };
      }
    }

    const totalFrames = shot ? shot.durationInFrames : totalStoryboardFrames(project.storyboard);
    const now = new Date().toISOString();
    const jobId = shortId("rjob");
    const { cancelSignal, cancel } = makeCancelSignal();
    const entry: ActiveRenderJobEntry = {
      job: RenderJobSchema.parse({
        jobId,
        projectId,
        kind,
        shotId,
        status: "queued",
        phase: "queued",
        progress: 0,
        renderedFrames: 0,
        totalFrames,
        startedAt: now,
        updatedAt: now,
      }),
      cancel,
      cancelled: false,
      formatKey,
    };
    this.jobs.set(jobId, entry);

    const renderStartedMs = Date.now();
    const mergedOptions: RenderOptions = {
      ...options,
      cancelSignal,
      onProgress: (update) => {
        options?.onProgress?.(update);
        if (entry.cancelled) return;
        const elapsedSec = (Date.now() - renderStartedMs) / 1000;
        const etaSec =
          update.phase === "rendering" && update.progress > 0.02 && update.progress < 1
            ? Math.max(0, Math.round((elapsedSec * (1 - update.progress)) / update.progress))
            : undefined;
        entry.job = RenderJobSchema.parse({
          ...entry.job,
          status: "running",
          phase: update.phase,
          progress: Math.min(1, Math.max(0, update.progress)),
          renderedFrames: update.renderedFrames,
          totalFrames: update.totalFrames,
          etaSec,
          updatedAt: new Date().toISOString(),
        });
      },
    };

    const run =
      kind === "shot_preview" && shotId
        ? this.renderShotPreview(projectId, shotId, mergedOptions)
        : this.renderFinal(projectId, mergedOptions);

    void run.then(
      (result) => {
        if (entry.cancelled) return;
        const finished = new Date().toISOString();
        entry.job = RenderJobSchema.parse({
          ...entry.job,
          status: "completed",
          phase: "completed",
          progress: 1,
          renderedFrames: totalFrames,
          totalFrames,
          etaSec: 0,
          updatedAt: finished,
          completedAt: finished,
          artifact: result.artifact,
          absolutePath: result.absolutePath,
        });
      },
      (error: unknown) => {
        if (entry.cancelled) return;
        const finished = new Date().toISOString();
        entry.job = RenderJobSchema.parse({
          ...entry.job,
          status: "failed",
          phase: "failed",
          etaSec: undefined,
          updatedAt: finished,
          completedAt: finished,
          error: error instanceof Error ? error.message : String(error),
        });
      },
    );

    return { ...entry.job };
  }

  async renderShotPreview(
    projectId: string,
    shotId: string,
    options?: RenderOptions,
  ): Promise<{
    artifact: RenderArtifactRecord;
    absolutePath: string;
  }> {
    const project = this.workspace.loadProject(projectId);
    const shot = project.storyboard.shots.find((item) => item.id === shotId);
    if (!shot) throw new Error(`Shot ${shotId} does not exist in project ${projectId}`);
    return this.render(project, options, shot);
  }

  async renderShotStill(
    projectId: string,
    shotId: string,
    options?: RenderStillOptions,
  ): Promise<{ artifact: RenderArtifactRecord; absolutePath: string; frames: ShotStill[] }> {
    const project = this.workspace.loadProject(projectId);
    const shot = project.storyboard.shots.find((item) => item.id === shotId);
    if (!shot) throw new Error(`Shot ${shotId} does not exist in project ${projectId}`);
    const scale = renderScale(options?.scale);
    const imageFormat = options?.imageFormat ?? "png";
    const stillFormat = imageFormat === "webp" ? "png" : imageFormat;
    const transparent = options?.transparent && stillFormat === "png" ? true : undefined;
    const midpoint = Math.floor(shot.durationInFrames / 2);
    const requested = options?.frames?.length ? options.frames : [options?.frame ?? midpoint];
    const targets = new Set(
      requested.map((frame) =>
        Math.min(
          shot.durationInFrames - 1,
          Math.max(0, Math.trunc(Number.isNaN(frame) ? midpoint : frame)),
        ),
      ),
    );
    const { projectDir } = this.workspace.getProjectPaths(project.id);
    const sources = this.getCustomSources(project, [shot]);
    const sharedModulesHash = computeSharedModulesHash(projectDir);
    const inputs = this.shotInputs(project, shot, scale, sources, [], sharedModulesHash);
    const jobs = Array.from(targets, (frame) => ({
      frame,
      inputHash: sha256Json({ ...inputs, frame, imageFormat, transparent }),
    }));
    const previous = project.shotStills[shot.id];
    if (!options?.force && jobs.length === 1 && previous?.inputHash === jobs[0]!.inputHash) {
      const absolutePath = resolveContainedPath(projectDir, previous.relativePath);
      if (
        fs.statSync(absolutePath, { throwIfNoEntry: false })?.isFile() &&
        sha256File(absolutePath).sha256 === previous.sha256
      ) {
        const artifact = { ...previous, cacheHit: true };
        return {
          artifact,
          absolutePath,
          frames: [{ frame: jobs[0]!.frame, artifact, absolutePath }],
        };
      }
    }

    const contentHash = this.workspace.computeLiveContentHash(project.id);
    const assetServer = await startLoopbackAssetServer(
      this.workspace,
      project,
      this.resolveRepoRoot(options),
      shot,
    );
    const frames: ShotStill[] = [];
    const outputs: string[] = [];
    try {
      const setup = await this.prepareRender(
        project,
        sources,
        sharedModulesHash,
        assetServer.assetUrls,
        options,
        shot,
      );
      const width = Math.round(setup.composition.width * scale);
      const height = Math.round(setup.composition.height * scale);
      if (width < 1 || height < 1) throw new Error("The scaled still must be at least 1 x 1 pixel");
      for (const { frame, inputHash } of jobs) {
        const started = Date.now();
        const renderId = shortId("render");
        const ext = imageFormat === "jpeg" ? "jpg" : imageFormat;
        const relativePath = `renders/stills/${shot.id}-f${frame}-${renderId}.${ext}`;
        const absolutePath = resolveContainedPath(projectDir, relativePath);
        fs.mkdirSync(path.dirname(absolutePath), { recursive: true });
        outputs.push(absolutePath);
        const output = imageFormat === "webp" ? `${absolutePath}.png` : absolutePath;
        try {
          await renderStill({
            ...setup,
            frame,
            scale,
            imageFormat: stillFormat,
            output,
            chromiumOptions: { gl: "angle" },
          });
          if (imageFormat === "webp") {
            await runFile(
              resolveRuntimeToolCommand("ffmpeg", "ffmpeg"),
              ["-y", "-i", output, "-c:v", "libwebp", "-quality", "90", absolutePath],
              { windowsHide: true },
            );
          }
        } finally {
          if (imageFormat === "webp") fs.rmSync(output, { force: true });
        }
        const artifact: RenderArtifactRecord = {
          renderId,
          kind: "shot_still",
          shotId: shot.id,
          frame,
          relativePath,
          ...sha256File(absolutePath),
          durationMs: Date.now() - started,
          cacheHit: false,
          inputHash,
          width,
          height,
          fps: inputs.fps,
          createdAt: new Date().toISOString(),
        };
        frames.push({ frame, artifact, absolutePath });
      }
      if (this.workspace.computeLiveContentHash(project.id) !== contentHash) {
        throw new Error(`Project ${project.id} changed during rendering`);
      }
      const { artifact, absolutePath } = frames[0]!;
      this.workspace.recordShotStill(project.id, artifact);
      return { artifact, absolutePath, frames };
    } catch (error) {
      for (const output of outputs) fs.rmSync(output, { force: true });
      throw error;
    } finally {
      await assetServer.close();
    }
  }

  private shotInputs(
    project: ProjectState,
    shot: Shot,
    scale: number,
    sources: CustomShotSource[],
    clips: AudioClip[],
    sharedModulesHash?: string,
  ) {
    const { theme, width, height, fps, subtitleStyle, enableCompositionAudio } = project.storyboard;
    const assetIds = collectScopedAssetIds(project.storyboard, shot);
    for (const { assetId } of clips) assetIds?.add(assetId);
    const assetHashes = project.assets
      .filter((asset) => !assetIds || assetIds.has(asset.id))
      .map(({ id }) => {
        const filename = this.workspace.resolveAssetAbsolutePath(project.id, id);
        const exists = fs.statSync(filename, { throwIfNoEntry: false })?.isFile();
        return { id, sha256: exists ? sha256File(filename).sha256 : null };
      })
      .sort((a, b) => a.id.localeCompare(b.id));
    return {
      shot,
      theme,
      fontAssetId: project.storyboard.fontAssetId,
      monoFontAssetId: project.storyboard.monoFontAssetId,
      width,
      height,
      fps,
      scale,
      subtitleStyle,
      enableCompositionAudio,
      assetHashes,
      customShotHash: sources.find(({ id }) => id === shot.id)?.sha256,
      sharedModulesHash: shot.kind === "custom" ? sharedModulesHash : undefined,
    };
  }

  private resolveRepoRoot(options?: { repoRoot?: string }): string {
    return path.resolve(options?.repoRoot ?? this.options.repoRoot ?? defaultRepoRoot);
  }

  private async prepareRender(
    project: ProjectState,
    sources: CustomShotSource[],
    sharedModulesHash: string | undefined,
    assetDataUris: Record<string, string>,
    options?: RenderOptions,
    shot?: Shot,
  ) {
    const { storyboard } = project;
    const repoRoot = this.resolveRepoRoot(options);
    const browserExecutable =
      options?.browserExecutablePath ??
      this.options.browserExecutablePath ??
      resolveConfiguredBrowserExecutable();
    const serveUrl = await this.getServeUrl(repoRoot, sources, sharedModulesHash);
    const inputProps = {
      storyboard,
      assetDataUris,
      ...(shot ? { activeShotId: shot.id } : {}),
    };
    const composition = await selectComposition({
      serveUrl,
      id: shot ? "SingleShotPreview" : "StoryboardVideo",
      inputProps,
      browserExecutable,
      chromiumOptions: { gl: "angle" },
    });
    return { serveUrl, inputProps, browserExecutable, composition };
  }

  async renderFinal(
    projectId: string,
    options?: RenderOptions,
  ): Promise<{
    artifact: RenderArtifactRecord;
    absolutePath: string;
  }> {
    return this.render(this.workspace.loadProject(projectId), options);
  }

  private getCustomSources(project: ProjectState, shots: Shot[]): CustomShotSource[] {
    const { projectDir } = this.workspace.getProjectPaths(project.id);
    return shots.flatMap((shot) => {
      if (shot.kind !== "custom") return [];
      const source = project.customShots[shot.id];
      if (!source) return [];
      const filename = resolveContainedPath(
        projectDir,
        assertShotCodePath(shot.id, source.relativePath),
      );
      return [{ id: shot.id, filename, sha256: sha256File(filename).sha256 }];
    });
  }

  private getServeUrl(
    repoRoot: string,
    sources: CustomShotSource[],
    sharedModulesHash?: string,
  ): Promise<string> {
    const remotionDir = path.join(repoRoot, "video", "remotion");
    const lockfile = path.join(repoRoot, "package-lock.json");
    const hash = sha256Json({
      repoRoot,
      remotion: computeDirectoryHash(remotionDir),
      contracts: computeDirectoryHash(path.join(repoRoot, "video", "contracts")),
      lockfile: fs.existsSync(lockfile) ? sha256File(lockfile).sha256 : undefined,
      sources,
      sharedModulesHash: sources.length ? sharedModulesHash : undefined,
      customEntry: sources.length ? customEntry.toString() : undefined,
      version: 3,
    });
    const bundlesDir = resolveContainedPath(this.workspace.dataRoot, ".bundles");
    const outDir = resolveContainedPath(bundlesDir, hash);
    const complete = () =>
      fs.existsSync(path.join(outDir, "index.html")) &&
      fs.existsSync(path.join(outDir, "bundle.js"));
    const existing = this.bundles.get(hash);
    if (existing) return existing;
    if (complete()) {
      const cached = Promise.resolve(outDir);
      this.bundles.set(hash, cached);
      return cached;
    }

    const build = async () => {
      fs.mkdirSync(bundlesDir, { recursive: true });
      let entry = path.join(remotionDir, "index.ts");
      const createdTempEntry = sources.length > 0;
      if (createdTempEntry) {
        entry = resolveContainedPath(bundlesDir, `entry-${hash}.tsx`);
        fs.writeFileSync(entry, customEntry(entry, remotionDir, sources));
      }
      const stagingDir = fs.mkdtempSync(path.join(bundlesDir, `build-${hash}-`));
      try {
        await bundle({
          entryPoint: entry,
          rootDir: repoRoot,
          outDir: stagingDir,
          // VideoRenderer already caches finished bundles by content hash under <dataRoot>/.bundles/.
          // Disabling Webpack persistent disk cache prevents multi-GB bloat in node_modules/.cache/webpack.
          enableCaching: false,
          webpackOverride: (config) => ({
            ...config,
            cache: false,
            resolve: {
              ...config.resolve,
              alias: {
                ...config.resolve?.alias,
                "videocreator/primitives": path.join(remotionDir, "primitives", "index.tsx"),
              },
              extensionAlias: {
                ...config.resolve?.extensionAlias,
                ".js": [".ts", ".tsx", ".js", ".jsx"],
              },
              modules: [
                ...(config.resolve?.modules ?? ["node_modules"]),
                path.join(repoRoot, "node_modules"),
              ],
            },
          }),
        });
        try {
          fs.renameSync(stagingDir, outDir);
        } catch (error) {
          if (!complete()) throw error;
        }
        return outDir;
      } finally {
        fs.rmSync(stagingDir, { recursive: true, force: true });
        if (createdTempEntry) {
          fs.rmSync(entry, { force: true });
        }
      }
    };
    const pending = build().catch((error: unknown) => {
      this.bundles.delete(hash);
      throw error;
    });
    this.bundles.set(hash, pending);
    return pending;
  }

  private async render(
    project: ProjectState,
    options?: RenderOptions,
    shot?: Shot,
  ): Promise<{
    artifact: RenderArtifactRecord;
    absolutePath: string;
  }> {
    const started = Date.now();
    const scale = renderScale(options?.scale);
    const { storyboard } = project;
    const { fps } = storyboard;
    const { projectDir } = this.workspace.getProjectPaths(project.id);
    const sources = this.getCustomSources(project, shot ? [shot] : storyboard.shots);
    const sharedModulesHash = computeSharedModulesHash(projectDir);
    const clips = collectAudioClips(project, shot);
    const contentHash = this.workspace.computeLiveContentHash(project.id);
    const totalFrames = shot ? shot.durationInFrames : totalStoryboardFrames(storyboard);
    const { codec, transparent, normalizeLoudness, lutId } = renderFormat(options);
    const repoRoot = this.resolveRepoRoot(options);
    const lutPath = lutId
      ? resolvePresetFile(repoRoot, "luts", findPreset(repoRoot, "luts", lutId))
      : undefined;
    const renderConfig = {
      lut: lutPath ? sha256File(lutPath).sha256 : undefined,
      codec: codec === "h264" ? undefined : codec,
      transparent: transparent || undefined,
      normalizeLoudness: normalizeLoudness ? "ebu-r128-two-pass" : undefined,
    };
    const inputs = shot
      ? this.shotInputs(project, shot, scale, sources, clips, sharedModulesHash)
      : { storyboard, contentHash, scale };
    const inputHash = sha256Json({ ...inputs, ...renderConfig });
    const previous = shot ? project.shotRenders[shot.id] : project.latestFinalRender;
    if (!options?.force && previous?.inputHash === inputHash) {
      const absolutePath = resolveContainedPath(projectDir, previous.relativePath);
      if (
        fs.existsSync(absolutePath) &&
        fs.statSync(absolutePath).isFile() &&
        sha256File(absolutePath).sha256 === previous.sha256 &&
        (codec === "gif" ||
          !options?.ensureAudioTrack ||
          clips.length > 0 ||
          probeMedia(absolutePath).hasAudio)
      ) {
        options?.onProgress?.({
          phase: "completed",
          progress: 1,
          renderedFrames: totalFrames,
          totalFrames,
        });
        return { artifact: { ...previous, cacheHit: true }, absolutePath };
      }
    }

    options?.onProgress?.({
      phase: "bundling",
      progress: 0,
      renderedFrames: 0,
      totalFrames,
    });

    const enableCompositionAudio = codec !== "gif" && storyboard.enableCompositionAudio === true;
    const needsAudioTrack = clips.length > 0 || options?.ensureAudioTrack === true;
    const needsMux =
      codec !== "gif" &&
      (!!lutPath || needsAudioTrack || (normalizeLoudness && enableCompositionAudio));
    const renderId = shortId("render");
    const extension = VIDEO_EXTENSIONS[codec];
    const relativePath = shot
      ? `renders/shots/${shot.id}-${renderId}.${extension}`
      : `renders/final-${renderId}.${extension}`;
    const absolutePath = resolveContainedPath(projectDir, relativePath);
    const tempPath = path.join(
      path.dirname(absolutePath),
      `${path.parse(absolutePath).name}.video-only.${extension}`,
    );
    fs.mkdirSync(path.dirname(absolutePath), { recursive: true });
    const assetServer = await startLoopbackAssetServer(
      this.workspace,
      project,
      this.resolveRepoRoot(options),
      shot,
    );
    try {
      const setup = await this.prepareRender(
        project,
        sources,
        sharedModulesHash,
        assetServer.assetUrls,
        options,
        shot,
      );
      const { composition } = setup;
      const renderWidth =
        codec === "h264"
          ? scaledH264Dimension(composition.width, scale)
          : Math.round(composition.width * scale);
      const renderHeight =
        codec === "h264"
          ? scaledH264Dimension(composition.height, scale)
          : Math.round(composition.height * scale);
      const minDimension = codec === "h264" ? 2 : 1;
      if (renderWidth < minDimension || renderHeight < minDimension) {
        throw new Error(
          `The scaled ${codec} render must be at least ${minDimension} x ${minDimension} pixels`,
        );
      }

      options?.onProgress?.({
        phase: "rendering",
        progress: 0,
        renderedFrames: 0,
        totalFrames: composition.durationInFrames,
      });

      await renderMedia({
        ...setup,
        scale,
        chromiumOptions: { gl: "angle" },
        codec,
        ...(codec === "vp9" && { audioCodec: "opus" }),
        ...(codec === "vp9" && transparent && { imageFormat: "png", pixelFormat: "yuva420p" }),
        ...(codec === "prores" && { proResProfile: "4444", audioCodec: "pcm-16" }),
        ...(codec === "prores" &&
          transparent && { imageFormat: "png", pixelFormat: "yuva444p10le" }),
        muted: !enableCompositionAudio,
        cancelSignal: options?.cancelSignal,
        onProgress: ({ renderedFrames, progress }) => {
          options?.onProgress?.({
            phase: "rendering",
            progress: Math.min(0.95, Math.max(0, progress * 0.95)),
            renderedFrames,
            totalFrames: composition.durationInFrames,
          });
        },
        outputLocation: needsMux ? tempPath : absolutePath,
      });

      if (needsMux) {
        const includeSourceAudio = enableCompositionAudio && probeMedia(tempPath).hasAudio;
        if (includeSourceAudio || needsAudioTrack || lutPath) {
          options?.onProgress?.({
            phase: "muxing",
            progress: 0.96,
            renderedFrames: composition.durationInFrames,
            totalFrames: composition.durationInFrames,
          });
          await finishVideo(
            {
              source: tempPath,
              destination: absolutePath,
              clips,
              resolveAsset: (id) => this.workspace.resolveAssetAbsolutePath(project.id, id),
              fps,
              durationInFrames: totalFrames,
              includeSourceAudio,
              codec,
              normalizeLoudness,
              lutPath,
            },
            needsAudioTrack || (includeSourceAudio && normalizeLoudness),
          );
        } else {
          fs.renameSync(tempPath, absolutePath);
        }
      }

      if (this.workspace.computeLiveContentHash(project.id) !== contentHash) {
        throw new Error(`Project ${project.id} changed during rendering`);
      }
      const artifact: RenderArtifactRecord = {
        renderId,
        kind: shot ? "shot_preview" : "final",
        shotId: shot?.id,
        relativePath,
        ...sha256File(absolutePath),
        durationMs: Date.now() - started,
        cacheHit: false,
        inputHash,
        width: renderWidth,
        height: renderHeight,
        fps,
        createdAt: new Date().toISOString(),
      };
      if (shot) this.workspace.recordShotRender(project.id, artifact);
      else this.workspace.recordFinalRender(project.id, artifact);
      options?.onProgress?.({
        phase: "completed",
        progress: 1,
        renderedFrames: totalFrames,
        totalFrames,
      });
      return { artifact, absolutePath };
    } catch (error) {
      fs.rmSync(absolutePath, { force: true });
      throw error;
    } finally {
      if (needsMux) fs.rmSync(tempPath, { force: true });
      await assetServer.close();
    }
  }
}
