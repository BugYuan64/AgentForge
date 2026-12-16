import fs from "node:fs";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { z } from "zod";
import { createDefaultPlatformRuntime } from "../../adapters/index.js";
import { createPlatformRouteHandler } from "../../platform/server/planRoutes.js";
import {
  AspectPresetSchema,
  AssetRecordSchema,
  COMPONENT_CATALOG,
  type PipelineRunState,
  ProjectIdSchema,
  ReferenceRoleSchema,
  ShotIdSchema,
  ShotSchema,
  StillImageFormatSchema,
  StoryboardSchema,
  type StreamEvent,
  TEMPLATE_PRESETS,
  ThemeIdSchema,
  VideoCategorySchema,
  VideoCodecSchema,
} from "../contracts/index.js";
import {
  EdgeTtsProvider,
  OpenAiCompatibleTtsProvider,
  syncAudioTimeline,
  type TtsProvider,
} from "../core/audio.js";
import { runBatchRender } from "../core/batch.js";
import { recordWebScene } from "../core/capture.js";
import {
  CleanupProjectBuildOptionsSchema,
  ClearCacheOptionsSchema,
  cleanupProjectBuild,
  clearCache,
} from "../core/cleanup.js";
import { writeSharedShotModule } from "../core/customShotSandbox.js";
import { runEnvDoctor } from "../core/envCheck.js";
import { loadProjectEnv } from "../core/envLoader.js";
import { computeDirectoryHash } from "../core/hash.js";
import {
  normalizeSafeRelativePath,
  PathSecurityError,
  resolveContainedPath,
} from "../core/paths.js";
import {
  getAllowedCustomShotImports,
  loadOrCreatePluginRegistry,
  PluginRegistryError,
  savePluginRegistry,
  toOptionalAgentsConfig,
} from "../core/pluginRegistry.js";
import { libraryImportOptions, presetSources, searchPresets } from "../core/presetCatalog.js";
import { QcVerifier } from "../core/qc.js";
import {
  executeReferenceGenerationNode,
  importReference,
  promoteReferenceToAsset,
} from "../core/reference.js";
import { VideoRenderer } from "../core/renderer.js";
import { ReportBuilder } from "../core/report.js";
import {
  importLibraryAsset,
  listPresetCatalogs,
  resolveLibraryPreviewFile,
  resolvePresetPreviewFile,
  searchResourceLibrary,
} from "../core/resourceLibrary.js";
import { compareShotWithReference } from "../core/visualCompare.js";
import { RevisionConflictError, VideoWorkspace } from "../core/workspace.js";
import { detectLocalAgents } from "../orchestration/discovery.js";
import { PipelineOrchestrator, ShotLockError } from "../orchestration/orchestrator.js";
import {
  batchInputSchema,
  checkProjectRevision,
  errorMessage,
  optionalEvidence,
  pipelineInputSchema,
  rerunInputSchema,
  rerunTrackedShot,
  runTrackedPipeline,
} from "../orchestration/trackedRuns.js";
import { ANIMATION_PRIMITIVES_CATALOG } from "../remotion/primitives/index.js";
import { ControlPlaneStore, ProjectBusyError } from "./store.js";

export interface ControlPlaneServerOptions {
  repoRoot: string;
  dataRoot: string;
  pluginsConfigPath?: string;
  /** @deprecated Legacy alias preserved for test compatibility; maps to pluginsConfigPath when set. */
  configPath?: string;
  studioDistDir?: string;
  port?: number;
  host?: string;
}

class HttpError extends Error {
  constructor(
    readonly statusCode: number,
    message: string,
  ) {
    super(message);
  }
}

const createProjectSchema = z.object({
  id: ProjectIdSchema.optional(),
  name: z.string().trim().min(1).max(120),
  templateId: z.string().min(1).optional(),
  category: VideoCategorySchema.optional(),
  theme: ThemeIdSchema.optional(),
  aspect: AspectPresetSchema.optional(),
  fps: z.number().int().min(15).max(60).optional(),
  storyboard: StoryboardSchema.optional(),
});
const revision = z.number().int().positive();
const renderOptionsSchema = z.object({
  force: z.boolean().optional(),
  scale: z.number().positive().max(16).optional(),
  ensureAudioTrack: z.boolean().optional(),
  codec: VideoCodecSchema.optional(),
  normalizeLoudness: z.boolean().optional(),
  lutId: z.string().min(1).max(120).optional(),
  async: z.boolean().optional(),
  cleanupBuild: z.boolean().optional(),
});
const shotRenderSchema = renderOptionsSchema.extend({ shotId: ShotIdSchema });
const shotStillSchema = z.object({
  shotId: ShotIdSchema,
  frame: z.number().int().nonnegative().optional(),
  frames: z.array(z.number().int().nonnegative()).min(1).max(8).optional(),
  scale: z.number().positive().max(16).optional(),
  force: z.boolean().optional(),
  imageFormat: StillImageFormatSchema.optional(),
  transparent: z.boolean().optional(),
});
const qcOptionsSchema = z.object({
  videoPath: z.string().min(1).optional(),
  requireAudio: z.boolean().optional(),
  maxBlackFrameRatio: z.number().min(0).max(1).optional(),
  durationToleranceSec: z.number().nonnegative().optional(),
});
const mutableRoutes = new Set([
  "sync-audio",
  "render-still",
  "render-shot",
  "render",
  "qc",
  "report",
  "cleanup-build",
  "pipeline",
  "rerun-shot",
  "compare-reference",
]);
const mediaTypes: Record<string, string> = {
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".avif": "image/avif",
  ".glb": "model/gltf-binary",
  ".gltf": "model/gltf+json",
  ".hdr": "application/octet-stream",
  ".exr": "application/octet-stream",
  ".wasm": "application/wasm",
  ".wav": "audio/wav",
  ".mp3": "audio/mpeg",
  ".m4a": "audio/mp4",
  ".ogg": "audio/ogg",
  ".json": "application/json; charset=utf-8",
};
const studioTypes: Record<string, string> = {
  ...mediaTypes,
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".ico": "image/x-icon",
  ".wasm": "application/wasm",
};

function sendJson(response: ServerResponse, status: number, data: unknown): void {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(data));
}

async function readJson(request: IncomingMessage): Promise<unknown> {
  const limit = 4 * 1024 * 1024;
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
    bytes += buffer.length;
    if (bytes > limit) {
      request.resume();
      throw new HttpError(413, "JSON request body exceeds 4 MiB");
    }
    chunks.push(buffer);
  }
  if (!bytes) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  } catch {
    throw new HttpError(400, "Invalid JSON request body");
  }
}

function byteRange(header: string, size: number): { start: number; end: number } | undefined {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(header.trim());
  if (!match || size === 0) return undefined;
  const [, first, last] = match;
  if (!first) {
    const suffix = Number(last);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return undefined;
    return { start: Math.max(0, size - suffix), end: size - 1 };
  }
  const start = Number(first);
  const end = last ? Math.min(Number(last), size - 1) : size - 1;
  return Number.isSafeInteger(start) && start <= end ? { start, end } : undefined;
}

async function serveFile(
  request: IncomingMessage,
  response: ServerResponse,
  filename: string,
  contentType: string,
  media: boolean,
): Promise<boolean> {
  const stat = fs.statSync(filename, { throwIfNoEntry: false });
  if (!stat?.isFile()) return false;
  const headers: http.OutgoingHttpHeaders = {
    "Content-Type": contentType,
    "Content-Length": stat.size,
  };
  if (media) {
    headers["Accept-Ranges"] = "bytes";
    headers["Content-Security-Policy"] = "sandbox; default-src 'none'";
  }
  const range =
    media && request.headers.range ? byteRange(request.headers.range, stat.size) : undefined;
  if (media && request.headers.range && !range) {
    response.writeHead(416, { "Accept-Ranges": "bytes", "Content-Range": `bytes */${stat.size}` });
    response.end();
    return true;
  }
  if (range) {
    headers["Content-Range"] = `bytes ${range.start}-${range.end}/${stat.size}`;
    headers["Content-Length"] = range.end - range.start + 1;
  }
  response.writeHead(range ? 206 : 200, headers);
  if (request.method === "HEAD") response.end();
  else await pipeline(fs.createReadStream(filename, range), response);
  return true;
}

function resolvePublicFile(root: string, relative: string): string {
  const safe = normalizeSafeRelativePath(relative);
  if (safe.split("/").some((segment) => /[. ]$|[<>"|?*\x00-\x1f]/.test(segment))) {
    throw new PathSecurityError("Invalid file path");
  }
  return resolveContainedPath(root, safe);
}

function eventCursor(value: string | undefined): number {
  if (value === undefined || value === "") return 0;
  const cursor = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(cursor))
    throw new HttpError(400, "Invalid event sequence");
  return cursor;
}

function wireEvent(event: StreamEvent): string {
  return `id: ${event.seq}\nevent: ${event.type.replace(/[\r\n\0]/g, "")}\ndata: ${JSON.stringify(event)}\n\n`;
}

function openEventStream(
  response: ServerResponse,
  store: ControlPlaneStore,
  streams: Set<ServerResponse>,
  projectId: string | undefined,
  afterSeq: number,
): void {
  response.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });
  response.flushHeaders();
  streams.add(response);
  let cursor = afterSeq;
  let blocked = false;
  const flush = () => {
    if (blocked || response.destroyed || response.writableEnded) return;
    try {
      const limit = 100;
      let events: StreamEvent[];
      do {
        events = store.listEvents({ projectId, afterSeq: cursor, limit });
        for (const event of events) {
          cursor = event.seq;
          if (!response.write(wireEvent(event))) {
            blocked = true;
            return;
          }
        }
      } while (events.length === limit);
    } catch (error) {
      response.destroy(error instanceof Error ? error : undefined);
    }
  };
  const unsubscribe = store.subscribe((event) => {
    if (!projectId || event.projectId === projectId) flush();
  });
  const poll = setInterval(flush, 1_000);
  const keepAlive = setInterval(() => {
    if (!blocked && !response.destroyed && !response.writableEnded)
      blocked = !response.write(": keepalive\n\n");
  }, 15_000);
  response.on("drain", () => {
    blocked = false;
    flush();
  });
  response.once("close", () => {
    streams.delete(response);
    unsubscribe();
    clearInterval(poll);
    clearInterval(keepAlive);
  });
  flush();
}

function responseStatus(error: unknown): number {
  if (error instanceof HttpError) return error.statusCode;
  if (
    error instanceof ProjectBusyError ||
    error instanceof RevisionConflictError ||
    error instanceof ShotLockError
  )
    return 409;
  if (
    error instanceof z.ZodError ||
    error instanceof PathSecurityError ||
    error instanceof URIError ||
    error instanceof PluginRegistryError
  )
    return 400;
  if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return 404;
  if ((error as NodeJS.ErrnoException)?.code === "EEXIST") return 409;
  if (
    /^(?:Unknown shot |Shot '.+' does not exist|Project '.+' does not exist|Unknown reference |Unknown asset |Unknown render job )/.test(
      errorMessage(error),
    )
  )
    return 404;
  if (/^Asset '.+' is still referenced /.test(errorMessage(error))) return 409;
  if (
    /^(?:Invalid props |Shot '.+' is not a template shot|Unknown template |Optional worker orchestration is disabled|No enabled diffusion provider|Unsupported reference )/.test(
      errorMessage(error),
    )
  )
    return 400;
  return 500;
}

export function createControlPlaneServer(options: ControlPlaneServerOptions) {
  const repoRoot = path.resolve(options.repoRoot);
  loadProjectEnv(repoRoot);
  const host = options.host ?? "127.0.0.1";
  const studioDir = path.resolve(repoRoot, options.studioDistDir ?? "studio/dist");
  const workspace = new VideoWorkspace(options.dataRoot);
  const renderer = new VideoRenderer(workspace, { repoRoot });
  const qcVerifier = new QcVerifier(workspace);
  const reportBuilder = new ReportBuilder(workspace);
  const pluginsPath = options.pluginsConfigPath ?? options.configPath;
  let pluginSnapshot = loadOrCreatePluginRegistry(repoRoot, pluginsPath);
  const store = new ControlPlaneStore(workspace.dataRoot);
  const platform = createDefaultPlatformRuntime({
    repoRoot,
    dataRoot: workspace.dataRoot,
    videoWorkspace: workspace,
    renderer,
    qcVerifier,
  });
  const platformRoutes = createPlatformRouteHandler(platform);
  const startedAt = new Date().toISOString();
  const computeSourceFingerprint = () => {
    const videoDir = path.join(repoRoot, "video");
    return fs.existsSync(videoDir) ? computeDirectoryHash(videoDir) : "unavailable";
  };
  const startupSourceFingerprint = computeSourceFingerprint();

  const getDetectedAgents = () => detectLocalAgents();
  const buildPluginPayload = (refreshProbes = false) => {
    if (refreshProbes) {
      // MCP can update the file after Studio starts. Only an explicit probe queries agy.
      pluginSnapshot = loadOrCreatePluginRegistry(repoRoot, pluginSnapshot.configPath, {
        probeAgy: true,
      });
    }
    return {
      config: pluginSnapshot.config,
      configPath: pluginSnapshot.configPath,
      localOverridePath: pluginSnapshot.localOverridePath,
      hasLocalOverride: pluginSnapshot.hasLocalOverride,
      effectiveWritePath: pluginSnapshot.effectiveWritePath,
      probes: pluginSnapshot.probes,
      workerRuntimes: pluginSnapshot.workerRuntimes,
      modelRoutingAdvisory: pluginSnapshot.modelRoutingAdvisory,
      detectedAgents: getDetectedAgents(),
    };
  };

  const makeOptionalOrchestrator = () => {
    const optionalAgents = toOptionalAgentsConfig(pluginSnapshot.config);
    if (!optionalAgents) {
      throw new HttpError(
        400,
        "Optional worker orchestration is disabled in videocreator.plugins.json (workers.enabled=false). Enable it in 插件与资源管理 or drive shots directly via MCP.",
      );
    }
    return new PipelineOrchestrator({
      workspace,
      renderer,
      qcVerifier,
      reportBuilder,
      repoRoot,
      config: optionalAgents,
      pluginRegistry: pluginSnapshot.config,
    });
  };

  const streams = new Set<ServerResponse>();
  const tasks = new Set<Promise<unknown>>();
  let closing: Promise<void> | undefined;
  let listening: Promise<string> | undefined;

  function track<T>(task: Promise<T>): Promise<T> {
    tasks.add(task);
    const done = () => {
      tasks.delete(task);
    };
    void task.then(done, done);
    return task;
  }

  async function projectRoute(
    request: IncomingMessage,
    response: ServerResponse,
    url: URL,
    parts: string[],
  ) {
    const projectId = ProjectIdSchema.parse(parts[2]);
    if (!workspace.projectExists(projectId))
      throw new HttpError(404, `Project '${projectId}' does not exist`);
    const action = parts[3];

    if (parts.length === 3 && request.method === "GET") {
      const project = workspace.loadProject(projectId);
      sendJson(response, 200, {
        project,
        assetDataUris: {
          ...workspace.resolveAssetMediaUrls(projectId, (rel, sha) => {
            const encoded = rel.split(/[\\/]/).map(encodeURIComponent).join("/");
            return `/media/${encodeURIComponent(projectId)}/${encoded}?v=${sha.slice(0, 12)}`;
          }),
          __draco_decoder_path__: "/draco/",
        },
        qc: optionalEvidence(() => qcVerifier.showQc(projectId)),
        report: reportBuilder.showReport(projectId),
        reviews: workspace.listVisualReviews(projectId),
        runs: store.listRuns(projectId),
        lock: store.getLock(projectId) ?? null,
      });
      return;
    }

    const mutate = <T>(work: () => T | Promise<T>, ttlSec?: number) =>
      store.withProjectLock(projectId, "web_studio", work, ttlSec);
    const emit = (type: string, payload: Record<string, unknown>) =>
      store.appendEvent({ projectId, type, payload });

    if (parts.length === 4 && action === "storyboard" && request.method === "PUT") {
      const input = z
        .object({ expectedRevision: revision, storyboard: StoryboardSchema })
        .parse(await readJson(request));
      const project = await mutate(() => {
        const updated = workspace.updateStoryboard(
          projectId,
          input.storyboard,
          input.expectedRevision,
        );
        emit("project.storyboard_updated", { revision: updated.revision });
        return updated;
      });
      sendJson(response, 200, { project });
      return;
    }

    if (parts.length === 4 && action === "shots" && request.method === "POST") {
      const input = z
        .object({
          shot: ShotSchema,
          index: z.number().int().nonnegative().optional(),
          expectedRevision: revision.optional(),
        })
        .parse(await readJson(request));
      const project = await mutate(() => {
        const updated = workspace.upsertShot(projectId, input.shot, {
          index: input.index,
          expectedRevision: input.expectedRevision,
        });
        emit("project.storyboard_updated", { shotId: input.shot.id, revision: updated.revision });
        return updated;
      });
      sendJson(response, 200, { project });
      return;
    }

    if (parts.length === 5 && action === "shots" && request.method === "DELETE") {
      const shotId = ShotIdSchema.parse(parts[4]);
      const revRaw = url.searchParams.get("expectedRevision");
      const expectedRevision = revRaw ? revision.parse(Number(revRaw)) : undefined;
      const project = await mutate(() => {
        const updated = workspace.deleteShot(projectId, shotId, expectedRevision);
        emit("project.storyboard_updated", { shotId, revision: updated.revision });
        return updated;
      });
      sendJson(response, 200, { project });
      return;
    }

    if (
      parts.length === 6 &&
      action === "shots" &&
      parts[5] === "props" &&
      request.method === "PATCH"
    ) {
      const shotId = ShotIdSchema.parse(parts[4]);
      const input = z
        .object({ expectedRevision: revision, props: z.record(z.string(), z.unknown()) })
        .parse(await readJson(request));
      const project = await mutate(() => {
        const updated = workspace.setShotProps(
          projectId,
          shotId,
          input.props,
          input.expectedRevision,
        );
        emit("project.shot_props_updated", { shotId, revision: updated.revision });
        return updated;
      });
      sendJson(response, 200, { project });
      return;
    }

    if (
      parts.length === 5 &&
      action === "assets" &&
      parts[4] === "import" &&
      request.method === "POST"
    ) {
      const input = z
        .object({
          sourcePath: z.string().trim().min(1),
          kind: AssetRecordSchema.shape.kind,
          id: z.string().min(1).max(64).optional(),
          filename: z.string().min(1).optional(),
        })
        .parse(await readJson(request));
      const imported = await mutate(() => {
        const result = workspace.registerAssetFromFile(projectId, input.sourcePath, {
          id: input.id,
          kind: input.kind,
          filename: input.filename,
        });
        emit("project.asset_imported", { assetId: result.asset.id, kind: result.asset.kind });
        return result;
      });
      sendJson(response, 200, imported);
      return;
    }

    if (
      parts.length === 5 &&
      action === "assets" &&
      parts[4] === "import-library" &&
      request.method === "POST"
    ) {
      const input = z.object(libraryImportOptions).parse(await readJson(request));
      const imported = await mutate(() => {
        const result = importLibraryAsset(workspace, repoRoot, projectId, {
          ...input,
          assetPacks: pluginSnapshot.config.assetPacks,
        });
        emit("project.asset_imported", { assetId: result.asset.id, kind: result.asset.kind });
        return result;
      });
      sendJson(response, 200, imported);
      return;
    }

    if (parts.length === 4 && action === "capture-video" && request.method === "POST") {
      const input = z
        .object({
          url: z.string().url().optional(),
          htmlContent: z.string().optional(),
          localDir: z.string().min(1).optional(),
          libraryItemId: z.string().min(1).max(120).optional(),
          clean: z.boolean().optional(),
          frameMode: z.enum(["realtime", "renderAt"]).optional(),
          entryFile: z.string().min(1).optional(),
          assetId: z.string().min(1).max(64).optional(),
          filename: z.string().min(1).optional(),
          width: z.number().int().min(2).max(3840).optional(),
          height: z.number().int().min(2).max(2160).optional(),
          fps: z.number().min(5).max(60).optional(),
          durationSec: z.number().min(0.5).max(30).optional(),
          waitForSelector: z.string().min(1).optional(),
          waitMs: z.number().min(0).max(10_000).optional(),
        })
        .parse(await readJson(request));
      const recorded = await mutate(async () => {
        const result = await recordWebScene(workspace, projectId, { ...input, repoRoot });
        emit("project.asset_imported", { assetId: result.asset.id, kind: result.asset.kind });
        return result;
      }, 180);
      sendJson(response, 200, recorded);
      return;
    }

    if (
      parts.length === 5 &&
      action === "assets" &&
      parts[4] === "prune" &&
      request.method === "POST"
    ) {
      const input = z
        .object({ expectedRevision: revision.optional() })
        .parse(await readJson(request));
      const pruned = await mutate(() => {
        const result = workspace.pruneUnusedAssets(projectId, input.expectedRevision);
        if (result.removedAssetIds.length > 0) {
          emit("project.assets_pruned", {
            removedAssetIds: result.removedAssetIds,
            freedBytes: result.freedBytes,
          });
        }
        return result;
      });
      sendJson(response, 200, pruned);
      return;
    }

    if (parts.length === 5 && action === "assets" && request.method === "DELETE") {
      const assetId = parts[4]!;
      const force =
        url.searchParams.get("force") === "1" || url.searchParams.get("force") === "true";
      const revRaw = url.searchParams.get("expectedRevision");
      const expectedRevision = revRaw ? revision.parse(Number(revRaw)) : undefined;
      const deleted = await mutate(() => {
        const result = workspace.deleteAsset(projectId, assetId, { force, expectedRevision });
        emit("project.asset_deleted", { assetId });
        return result;
      });
      sendJson(response, 200, deleted);
      return;
    }

    if (parts.length === 4 && action === "shared-modules" && request.method === "POST") {
      const input = z
        .object({
          moduleName: z.string().trim().min(1).max(64),
          tsxCode: z.string().min(1),
        })
        .parse(await readJson(request));
      const result = await mutate(() =>
        writeSharedShotModule(workspace, projectId, input.moduleName, input.tsxCode, {
          repoRoot,
          allowedImports: getAllowedCustomShotImports(pluginSnapshot.config),
        }),
      );
      sendJson(response, result.ok ? 200 : 400, result);
      return;
    }

    if (parts.length === 4 && action === "render-jobs" && request.method === "GET") {
      sendJson(response, 200, { jobs: renderer.listRenderJobs(projectId) });
      return;
    }

    // Optional Diffusion Visual References routes
    if (parts.length === 4 && action === "references" && request.method === "GET") {
      const shotId = ShotIdSchema.optional().parse(url.searchParams.get("shotId") ?? undefined);
      sendJson(response, 200, {
        references: workspace.listReferences(projectId, shotId),
        comparisons: workspace.listComparisons(projectId, shotId),
      });
      return;
    }

    if (
      parts.length === 5 &&
      action === "references" &&
      parts[4] === "generate" &&
      request.method === "POST"
    ) {
      const input = z
        .object({
          shotId: ShotIdSchema,
          prompt: z.string().trim().min(1).max(2000),
          negativePrompt: z.string().max(1000).optional(),
          providerId: z.string().min(1).max(64).optional(),
          role: ReferenceRoleSchema.optional(),
          mediaKind: z.enum(["image", "video"]).optional(),
          model: z.string().max(120).optional(),
          seed: z.number().int().optional(),
          width: z.number().int().min(256).max(3840).optional(),
          height: z.number().int().min(256).max(3840).optional(),
          notes: z.string().max(400).optional(),
          promoteToAsset: z.boolean().optional(),
          assetId: z.string().min(1).max(64).optional(),
          bindToShotProp: z.string().min(1).max(64).optional(),
        })
        .parse(await readJson(request));
      const result = await mutate(async () => {
        const outcome = await executeReferenceGenerationNode(
          workspace,
          pluginSnapshot.config,
          projectId,
          input,
        );
        if (outcome.status === "completed") {
          emit("reference.created", {
            referenceId: outcome.reference.id,
            shotId: outcome.reference.shotId,
            providerId: outcome.reference.providerId,
            path: outcome.path,
            promotedAssetId: outcome.asset?.id,
            boundShotProp: outcome.boundShotProp,
          });
        }
        return outcome;
      }, 180);
      sendJson(response, 200, result);
      return;
    }

    if (
      parts.length === 5 &&
      action === "references" &&
      parts[4] === "import" &&
      request.method === "POST"
    ) {
      const input = z
        .object({
          shotId: ShotIdSchema,
          sourcePath: z.string().trim().min(1),
          providerId: z.string().min(1).max(64).optional(),
          role: ReferenceRoleSchema.optional(),
          prompt: z.string().max(2000).optional(),
          model: z.string().max(120).optional(),
          seed: z.number().int().optional(),
          notes: z.string().max(400).optional(),
          promoteToAsset: z.boolean().optional(),
          assetId: z.string().min(1).max(64).optional(),
          bindToShotProp: z.string().min(1).max(64).optional(),
        })
        .parse(await readJson(request));
      const result = await mutate(() => {
        const reference = importReference(workspace, projectId, input);
        emit("reference.created", {
          referenceId: reference.id,
          shotId: reference.shotId,
          providerId: reference.providerId,
          promotedAssetId: reference.promotedAssetId,
          boundShotProp: reference.boundShotProp,
        });
        return { reference, project: workspace.loadProject(projectId) };
      }, 60);
      sendJson(response, 200, result);
      return;
    }

    if (
      parts.length === 6 &&
      action === "references" &&
      parts[5] === "promote" &&
      request.method === "POST"
    ) {
      const refId = parts[4]!;
      const input = z
        .object({
          assetId: z.string().min(1).max(64).optional(),
          filename: z.string().min(1).optional(),
          bindToShotProp: z.string().min(1).max(64).optional(),
        })
        .parse(await readJson(request));
      const promoted = await mutate(() => {
        const result = promoteReferenceToAsset(workspace, projectId, refId, input);
        emit("reference.promoted", {
          referenceId: refId,
          assetId: result.asset.id,
          boundShotProp: result.boundShotProp,
        });
        return result;
      });
      sendJson(response, 200, promoted);
      return;
    }

    if (parts.length !== 4 || request.method !== "POST" || !action || !mutableRoutes.has(action)) {
      throw new HttpError(404, "Unknown project endpoint");
    }

    const body = await readJson(request);
    switch (action) {
      case "sync-audio": {
        const input = z
          .object({
            paddingSec: z.number().nonnegative().optional(),
            generateMissingForNarration: z.boolean().optional(),
            ttsToolId: z.enum(["deterministic", "edge-tts", "openai-tts"]).optional(),
            voice: z.string().min(1).max(80).optional(),
            rate: z.string().min(2).max(16).optional(),
            pitch: z.string().min(2).max(16).optional(),
          })
          .parse(body);
        const { ttsToolId, voice, rate, pitch, ...audioOpts } = input;
        let ttsProvider: TtsProvider | undefined;
        if (ttsToolId === "edge-tts") {
          const slot = pluginSnapshot.config.tools.find((t) => t.id === "edge-tts");
          ttsProvider = new EdgeTtsProvider({
            command: slot?.command,
            defaultVoice: voice ?? slot?.defaultVoice,
            defaultRate: rate,
            defaultPitch: pitch,
          });
        } else if (ttsToolId === "openai-tts") {
          const slot = pluginSnapshot.config.tools.find((t) => t.id === "openai-tts");
          ttsProvider = new OpenAiCompatibleTtsProvider({
            apiBaseUrl: slot?.baseUrlEnv ? process.env[slot.baseUrlEnv] : undefined,
            apiKey: slot?.apiKeyEnv ? process.env[slot.apiKeyEnv] : undefined,
            model: slot?.modelEnv ? process.env[slot.modelEnv] : undefined,
          });
        }
        sendJson(
          response,
          200,
          await mutate(
            () =>
              syncAudioTimeline(workspace, projectId, {
                ...audioOpts,
                ttsProvider,
                voice,
                rate,
                pitch,
              }),
            120,
          ),
        );
        return;
      }
      case "render-still": {
        const { shotId, ...input } = shotStillSchema.parse(body);
        const result = await mutate(async () => {
          const rendered = await renderer.renderShotStill(projectId, shotId, input);
          emit("render.still_completed", { shotId, artifact: rendered.artifact });
          return rendered;
        }, 120);
        sendJson(response, 200, result);
        return;
      }
      case "render-shot": {
        const { shotId, async: runAsync, ...input } = shotRenderSchema.parse(body);
        if (runAsync) {
          const job = renderer.startShotPreviewJob(projectId, shotId, input);
          emit("render.started", { jobId: job.jobId, shotId, async: true });
          sendJson(response, 202, { async: true, job });
          return;
        }
        const result = await mutate(async () => {
          const rendered = await renderer.renderShotPreview(projectId, shotId, input);
          emit("render.shot_completed", { shotId, artifact: rendered.artifact });
          return rendered;
        }, 120);
        sendJson(response, 200, result);
        return;
      }
      case "render": {
        const { async: runAsync, cleanupBuild, ...input } = renderOptionsSchema.parse(body);
        if (runAsync) {
          const job = renderer.startFinalRenderJob(projectId, input);
          emit("render.started", { jobId: job.jobId, async: true });
          sendJson(response, 202, { async: true, job });
          return;
        }
        const result = await mutate(async () => {
          emit("render.started", {});
          try {
            const rendered = await renderer.renderFinal(projectId, input);
            emit("render.completed", { artifact: rendered.artifact });
            if (!cleanupBuild) return rendered;
            const buildCleanup = cleanupProjectBuild({ workspace, repoRoot, renderer }, projectId);
            return { ...rendered, buildCleanup };
          } catch (error) {
            emit("render.failed", { error: errorMessage(error) });
            throw error;
          }
        }, 120);
        sendJson(response, 200, result);
        return;
      }
      case "qc": {
        const input = qcOptionsSchema.parse(body);
        const qc = await mutate(() => {
          const videoPath =
            input.videoPath &&
            resolvePublicFile(workspace.getProjectPaths(projectId).projectDir, input.videoPath);
          const report = qcVerifier.verifyProject(projectId, { ...input, videoPath });
          emit("qc.completed", { qcId: report.qcId, state: report.state });
          return report;
        }, 120);
        sendJson(response, 200, { qc });
        return;
      }
      case "report": {
        const input = z.object({ cleanupBuild: z.boolean().optional() }).parse(body);
        const payload = await mutate(() => {
          const report = reportBuilder.buildReport(projectId);
          if (!input.cleanupBuild) return { report };
          const buildCleanup = cleanupProjectBuild({ workspace, repoRoot, renderer }, projectId);
          return { report, buildCleanup };
        });
        sendJson(response, 200, payload);
        return;
      }
      case "cleanup-build": {
        const input = CleanupProjectBuildOptionsSchema.partial().parse(body);
        const cleanup = await mutate(() =>
          cleanupProjectBuild({ workspace, repoRoot, renderer }, projectId, input),
        );
        sendJson(response, 200, cleanup);
        return;
      }
      case "compare-reference": {
        const input = z
          .object({
            shotId: ShotIdSchema,
            referenceId: z.string().min(1).max(64).optional(),
            frame: z.number().int().nonnegative().optional(),
            scale: z.number().positive().max(16).optional(),
            forceRender: z.boolean().optional(),
          })
          .parse(body);
        const result = await mutate(async () => {
          const compared = await compareShotWithReference(workspace, renderer, projectId, input);
          emit("comparison.completed", {
            comparisonId: compared.comparison.comparisonId,
            shotId: input.shotId,
          });
          return {
            comparison: compared.comparison,
            project: workspace.loadProject(projectId),
          };
        }, 120);
        sendJson(response, 200, result);
        return;
      }
      case "pipeline": {
        const { expectedRevision, ...input } = pipelineInputSchema.parse(body);
        const worker = makeOptionalOrchestrator();
        let firstRun: PipelineRunState | undefined;
        const task = track(
          mutate(() => {
            checkProjectRevision(workspace.loadProject(projectId), expectedRevision);
            return runTrackedPipeline(
              worker,
              store,
              { ...input, projectId, triggeredBy: "studio_user" },
              (run) => {
                firstRun = { ...run };
              },
            );
          }),
        );
        if (url.searchParams.get("sync") === "1" || !firstRun) {
          const run = await task;
          sendJson(response, 200, { run, runId: run.runId });
        } else sendJson(response, 202, { run: firstRun, runId: firstRun.runId });
        return;
      }
      case "rerun-shot": {
        const { expectedRevision, ...input } = rerunInputSchema.parse(body);
        const worker = makeOptionalOrchestrator();
        const result = await mutate(() => {
          checkProjectRevision(workspace.loadProject(projectId), expectedRevision);
          return rerunTrackedShot(worker, store, {
            ...input,
            projectId,
            triggeredBy: "studio_user",
          });
        }, 120);
        sendJson(response, 200, result);
        return;
      }
    }
  }

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const method = request.method;
    const target = request.url ?? "/";
    if (!target.startsWith("/") || target.startsWith("//"))
      throw new HttpError(400, "Invalid request path");
    const url = new URL(target, "http://localhost");
    const rawPath = target.split("?", 1)[0]!;
    const parts = rawPath === "/" ? [] : rawPath.slice(1).split("/").map(decodeURIComponent);
    const origin = request.headers.origin;
    const localOrigin =
      origin && /^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/.test(origin);
    const sameOrigin =
      origin &&
      (origin === `http://${request.headers.host}` || origin === `https://${request.headers.host}`);
    if (origin) response.setHeader("Vary", "Origin");
    if (localOrigin || sameOrigin) response.setHeader("Access-Control-Allow-Origin", origin!);
    response.setHeader("X-Content-Type-Options", "nosniff");
    if (method === "OPTIONS") {
      response.writeHead(204, {
        "Access-Control-Allow-Methods": "GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type, Last-Event-ID, Range",
      });
      response.end();
      return;
    }
    if (closing) throw new HttpError(503, "Control plane is shutting down");
    if (rawPath.startsWith("/api/platform")) {
      if (await platformRoutes(request, response, url)) return;
    }

    switch (`${method} ${rawPath}`) {
      case "GET /api/health": {
        const liveSourceFingerprint = computeSourceFingerprint();
        sendJson(response, 200, {
          ok: true,
          mode: "headless_pluggable",
          hasBuiltinBrain: false,
          serverInfo: {
            version: "0.3.0",
            startedAt,
            startupSourceFingerprint,
            liveSourceFingerprint,
            staleSourceDetected: liveSourceFingerprint !== startupSourceFingerprint,
          },
          envDoctor: runEnvDoctor(),
        });
        return;
      }
      case "GET /api/catalog":
        sendJson(response, 200, {
          templates: TEMPLATE_PRESETS,
          components: COMPONENT_CATALOG,
          themes: ThemeIdSchema.options,
          animationPrimitives: ANIMATION_PRIMITIVES_CATALOG,
        });
        return;
      case "GET /api/library": {
        const limitRaw = url.searchParams.get("limit");
        const parsedLimit = limitRaw ? Number(limitRaw) : undefined;
        const hasGlbParam = url.searchParams.get("hasGlb");
        sendJson(
          response,
          200,
          searchResourceLibrary(repoRoot, {
            category: url.searchParams.get("category") || undefined,
            query: url.searchParams.get("q") || url.searchParams.get("query") || undefined,
            recommendedUse: url.searchParams.get("recommendedUse") || undefined,
            license: url.searchParams.get("license") || undefined,
            commercialSafeOnly:
              url.searchParams.get("commercialSafeOnly") === "1" ||
              url.searchParams.get("commercialSafeOnly") === "true",
            hasGlb:
              hasGlbParam === "1" || hasGlbParam === "true"
                ? true
                : hasGlbParam === "0" || hasGlbParam === "false"
                  ? false
                  : undefined,
            limit: Number.isFinite(parsedLimit) ? parsedLimit : undefined,
            assetPacks: pluginSnapshot.config.assetPacks,
          }),
        );
        return;
      }
      case "GET /api/presets": {
        const source = url.searchParams.get("source");
        const params = z.object({
          source: z.enum(["all", ...presetSources]),
          query: z.string().optional(),
          itemId: z.string().optional(),
          packId: z.string().optional(),
          offset: z.coerce.number().int().nonnegative().optional(),
          limit: z.coerce.number().int().min(1).max(40).optional(),
          commercialSafeOnly: z
            .enum(["true", "false", "1", "0"])
            .transform((v) => v === "1" || v === "true")
            .optional(),
        });
        sendJson(
          response,
          200,
          source
            ? searchPresets(repoRoot, {
                ...params.parse(Object.fromEntries(url.searchParams)),
                assetPacks: pluginSnapshot.config.assetPacks,
              })
            : listPresetCatalogs(repoRoot, pluginSnapshot.config.assetPacks),
        );
        return;
      }
      case "GET /api/plugins":
        sendJson(response, 200, buildPluginPayload(false));
        return;
      case "GET /api/projects":
        sendJson(response, 200, { projects: workspace.listProjects() });
        return;
      case "GET /api/events": {
        const projectId = ProjectIdSchema.optional().parse(
          url.searchParams.get("projectId") ?? undefined,
        );
        const header = request.headers["last-event-id"];
        const afterSeq = eventCursor(
          (Array.isArray(header) ? header[0] : header) ||
            url.searchParams.get("afterSeq") ||
            undefined,
        );
        openEventStream(response, store, streams, projectId, afterSeq);
        return;
      }
    }

    if (parts[0] === "api") {
      if (method !== "GET" && method !== "HEAD" && origin && !localOrigin && !sameOrigin) {
        throw new HttpError(403, "Origin is not permitted to modify Studio data");
      }
      switch (`${method} ${rawPath}`) {
        case "PUT /api/plugins": {
          const body = await readJson(request);
          const payload =
            typeof body === "object" && body !== null && "config" in body
              ? (body as { config: unknown; target?: "auto" | "base" | "local" })
              : { config: body, target: undefined };
          const target = z.enum(["auto", "base", "local"]).optional().parse(payload.target);
          pluginSnapshot = savePluginRegistry(repoRoot, pluginSnapshot.configPath, payload.config, {
            target,
          });
          store.appendEvent({
            projectId: "_system",
            type: "plugins.updated",
            payload: { updatedAt: new Date().toISOString() },
          });
          sendJson(response, 200, buildPluginPayload(false));
          return;
        }
        case "POST /api/plugins/probe": {
          sendJson(response, 200, buildPluginPayload(true));
          return;
        }
        case "POST /api/cache/clear": {
          const input = ClearCacheOptionsSchema.partial().parse(await readJson(request));
          const report = clearCache({ repoRoot, dataRoot: workspace.dataRoot, renderer }, input);
          sendJson(response, 200, report);
          return;
        }
        case "POST /api/projects": {
          const input = createProjectSchema.parse(await readJson(request));
          if (input.id && workspace.projectExists(input.id))
            throw new HttpError(409, `Project '${input.id}' already exists`);
          const project = workspace.createProject(input);
          store.appendEvent({
            projectId: project.id,
            type: "project.created",
            payload: { revision: project.revision },
          });
          sendJson(response, 201, { project });
          return;
        }
        case "POST /api/batch-render": {
          const input = batchInputSchema.parse(await readJson(request));
          const summary = await runBatchRender(workspace, renderer, qcVerifier, input);
          sendJson(response, 200, { ...summary });
          return;
        }
      }
      if (parts[1] === "render-jobs" && parts[2]) {
        const jobId = parts[2];
        if (parts.length === 3 && method === "GET") {
          const job = renderer.getRenderJob(jobId);
          if (!job) throw new HttpError(404, `Unknown render job '${jobId}'`);
          sendJson(response, 200, { job });
          return;
        }
        if (parts.length === 4 && parts[3] === "cancel" && method === "POST") {
          const job = renderer.cancelRenderJob(jobId);
          sendJson(response, 200, { job });
          return;
        }
      }
      if (
        parts[1] === "library-preview" &&
        parts.length >= 3 &&
        (method === "GET" || method === "HEAD")
      ) {
        const rawRel = parts.slice(2).join("/");
        const file = resolveLibraryPreviewFile(repoRoot, rawRel, pluginSnapshot.config.assetPacks);
        if (!file) throw new HttpError(404, "Preview image not found");
        const ext = path.extname(file).toLowerCase();
        if (await serveFile(request, response, file, mediaTypes[ext] ?? "image/png", true)) return;
        throw new HttpError(404, "Preview image not found");
      }
      if (
        parts[1] === "preset-preview" &&
        parts.length === 4 &&
        (method === "GET" || method === "HEAD")
      ) {
        const source = z.enum(presetSources).parse(parts[2]);
        const itemId = parts[3]!;
        const file = resolvePresetPreviewFile(
          repoRoot,
          source,
          itemId,
          pluginSnapshot.config.assetPacks,
        );
        if (!file) throw new HttpError(404, "Preview image not found");
        const ext = path.extname(file).toLowerCase();
        if (await serveFile(request, response, file, mediaTypes[ext] ?? "image/png", true)) return;
        throw new HttpError(404, "Preview image not found");
      }
      if (parts[1] === "projects" && parts[2]) return projectRoute(request, response, url, parts);
      throw new HttpError(404, "Unknown API endpoint");
    }

    if (method === "GET" || method === "HEAD") {
      if (parts[0] === "draco" && parts.length === 2) {
        const dracoRoot = path.resolve(
          repoRoot,
          "node_modules",
          "three",
          "examples",
          "jsm",
          "libs",
          "draco",
          "gltf",
        );
        const file = resolvePublicFile(dracoRoot, parts[1]!);
        const ext = path.extname(file).toLowerCase();
        if (
          await serveFile(
            request,
            response,
            file,
            studioTypes[ext] ?? "application/octet-stream",
            false,
          )
        )
          return;
        throw new HttpError(404, "Draco decoder asset not found");
      }
      if (parts[0] === "media") {
        const projectId = ProjectIdSchema.parse(parts[1]);
        const relative = parts.slice(2).join("/");
        const bucket = parts[2];
        if (
          !bucket ||
          !["renders", "qc", "assets", "reports", "references", "comparisons"].includes(bucket)
        )
          throw new HttpError(404, "Media not found");
        const { projectDir } = workspace.getProjectPaths(projectId);
        const file = resolvePublicFile(projectDir, relative);
        const type = mediaTypes[path.extname(file).toLowerCase()];
        if (
          (type || bucket === "assets") &&
          (await serveFile(request, response, file, type ?? "application/octet-stream", true))
        )
          return;
        throw new HttpError(404, "Media not found");
      }
      if (fs.statSync(studioDir, { throwIfNoEntry: false })?.isDirectory()) {
        const relative = parts.join("/").replace(/\/$/, "") || "index.html";
        const file = resolvePublicFile(studioDir, relative);
        const extension = path.extname(file).toLowerCase();
        if (
          await serveFile(
            request,
            response,
            file,
            studioTypes[extension] ?? "application/octet-stream",
            false,
          )
        )
          return;
        if (
          !extension &&
          parts[0] !== "assets" &&
          (await serveFile(
            request,
            response,
            resolvePublicFile(studioDir, "index.html"),
            studioTypes[".html"]!,
            false,
          ))
        )
          return;
      }
    }
    throw new HttpError(404, "Not found");
  }

  const server = http.createServer((request, response) => {
    void track(handle(request, response)).catch((error: unknown) => {
      if (response.destroyed || response.writableEnded) return;
      if (response.headersSent) response.destroy();
      else {
        const status = responseStatus(error);
        sendJson(response, status, { error: errorMessage(error) });
      }
    });
  });

  function getBaseUrl(): string {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Control plane is not listening");
    const hostname = address.address.includes(":") ? `[${address.address}]` : address.address;
    return `http://${hostname}:${address.port}`;
  }

  function listen(): Promise<string> {
    if (closing) return Promise.reject(new Error("Control plane is shutting down"));
    listening ??= new Promise<string>((resolve, reject) => {
      server.once("error", reject);
      server.listen(options.port ?? 4173, host, () => {
        server.off("error", reject);
        resolve(getBaseUrl());
      });
    });
    return listening;
  }

  function close(): Promise<void> {
    closing ??= (async () => {
      await listening?.catch(() => undefined);
      for (const response of streams) response.end();
      if (server.listening)
        await new Promise<void>((resolve, reject) => {
          server.close((error) => {
            if (error) reject(error);
            else resolve();
          });
        });
      await Promise.allSettled(tasks);
      await platform.close();
      store.close();
    })();
    return closing;
  }

  return {
    server,
    listen,
    close,
    workspace,
    store,
    platform,
    get plugins() {
      return pluginSnapshot;
    },
    getBaseUrl,
  };
}
