import fs from "node:fs";
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult, ImageContent } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { createDefaultPlatformRuntime } from "../../adapters/index.js";
import {
  type PlatformToolSet,
  PlatformToolSetSchema,
  registerPlatformControlTools,
  registerPlatformWorkerTools,
  type TaskScopeContext,
} from "../../platform/mcp/index.js";
import type { PlatformRuntime } from "../../platform/orchestration/index.js";
import {
  type AgentRole,
  AgentRoleSchema,
  AspectPresetSchema,
  AssetPackPluginSchema,
  type AssetRecord,
  AssetRecordSchema,
  COMPONENT_CATALOG,
  DiffusionProviderPluginSchema,
  type DynamicOrchestration,
  DynamicOrchestrationSchema,
  type DynamicRoleOverride,
  EngineLibraryPluginSchema,
  type ExecutorEffort,
  ExecutorEffortSchema,
  ExternalBrainPluginSchema,
  ExternalMcpPluginSchema,
  ProjectIdSchema,
  type ProjectState,
  ReferenceRoleSchema,
  ShotIdSchema,
  ShotSchema,
  SkillPluginSchema,
  StillImageFormatSchema,
  StoryboardSchema,
  TEMPLATE_PRESETS,
  ThemeIdSchema,
  ToolchainPluginSchema,
  VideoCategorySchema,
  VideoCodecSchema,
  VisualReviewReportSchema,
  type WorkerRole,
  WorkerRoleSchema,
  WorkersPluginSectionSchema,
} from "../contracts/index.js";
import {
  EdgeTtsProvider,
  OpenAiCompatibleTtsProvider,
  syncAudioTimeline,
  type TtsProvider,
} from "../core/audio.js";
import { runBatchRender } from "../core/batch.js";
import { captureUiPage, recordWebScene } from "../core/capture.js";
import { cleanupProjectBuild, clearCache } from "../core/cleanup.js";
import { writeCustomShot, writeSharedShotModule } from "../core/customShotSandbox.js";
import { computeDirectoryHash } from "../core/hash.js";
import { resolveContainedPath } from "../core/paths.js";
import {
  getAllowedCustomShotImports,
  loadOrCreatePluginRegistry,
  patchPluginRegistry,
} from "../core/pluginRegistry.js";
import {
  findPreset,
  libraryImportOptions,
  loadPresets,
  presetInventory,
  presetSources,
  resolvePresetFile,
  searchPresets,
} from "../core/presetCatalog.js";
import {
  applyShotPreset,
  renderBlenderPreset,
  renderImageTemplate,
  renderManimScene,
  renderShader,
} from "../core/productionPresets.js";
import { QcVerifier } from "../core/qc.js";
import {
  executeReferenceGenerationNode,
  importReference,
  inspectReference,
  promoteReferenceToAsset,
} from "../core/reference.js";
import { VideoRenderer } from "../core/renderer.js";
import { ReportBuilder } from "../core/report.js";
import {
  importLibraryAsset,
  listPresetCatalogs,
  readResourceLibraryCatalog,
  searchResourceLibrary,
} from "../core/resourceLibrary.js";
import { compareShotWithReference } from "../core/visualCompare.js";
import { VideoWorkspace } from "../core/workspace.js";
import { ANIMATION_PRIMITIVES_CATALOG } from "../remotion/primitives/index.js";
import {
  assertScopeAccess,
  isToolAllowedForSession,
  type McpScopeContext,
  type McpToolName,
  ROLE_TOOL_ALLOWLIST,
  ScopeViolationError,
} from "./policy.js";

export interface VideoMcpServerOptions {
  role: AgentRole;
  toolset?: PlatformToolSet;
  taskScope?: TaskScopeContext;
  dataRoot: string;
  repoRoot: string;
  pluginsConfigPath?: string;
  boundProjectId?: string;
  boundShotId?: string;
  handlers?: {
    detectAgents?: () => unknown;
    dispatchWorker?: (input: {
      projectId: string;
      role: WorkerRole;
      brief: string;
      shotId?: string;
      executorId?: string;
      fallbackExecutorId?: string | null;
      model?: string;
      effort?: ExecutorEffort;
      skills?: string[];
      mcps?: string[];
      timeoutSec?: number;
      dryRun?: boolean;
    }) => Promise<unknown>;
    dispatchWorkers?: (input: {
      projectId: string;
      tasks: Array<{
        taskId?: string;
        role: WorkerRole;
        brief: string;
        shotId?: string;
        executorId?: string;
        fallbackExecutorId?: string | null;
        model?: string;
        effort?: ExecutorEffort;
        skills?: string[];
        mcps?: string[];
        timeoutSec?: number;
      }>;
      maxConcurrency?: number;
      dryRun?: boolean;
    }) => Promise<unknown>;
    dispatchPipeline?: (input: {
      projectId: string;
      brief: string;
      triggeredBy: "external_brain";
      orchestration?: DynamicOrchestration;
      skipDirector?: boolean;
      skipRender?: boolean;
      renderScale?: number;
    }) => Promise<unknown>;
    rerunShot?: (input: {
      projectId: string;
      shotId: string;
      instruction: string;
      override?: DynamicRoleOverride;
      skipRender?: boolean;
      renderScale?: number;
    }) => Promise<unknown>;
    getRunStatus?: (runId: string) => unknown;
  };
}

const fpsSchema = z.number().int().min(15).max(60);
const scaleSchema = z.number().positive().max(16);
const propsSchema = z.record(z.string(), z.unknown());
const renderOptions = {
  force: z.boolean().optional(),
  scale: scaleSchema.optional(),
  ensureAudioTrack: z.boolean().optional(),
  codec: VideoCodecSchema.optional(),
  normalizeLoudness: z.boolean().optional(),
  lutId: z.string().min(1).max(120).optional(),
  async: z.boolean().optional(),
};
const captureWaitSchema = z.number().min(0).max(10_000);
const captureActionSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("click"), selector: z.string().min(1) }),
  z.object({ type: z.literal("fill"), selector: z.string().min(1), text: z.string() }),
  z.object({ type: z.literal("wait"), ms: captureWaitSchema.optional() }),
]);
const maxImageBytes = 6 * 1024 * 1024;
const maxSkillBytes = 256 * 1024;

export const VIDEO_CREATOR_MCP_INSTRUCTIONS = [
  "VideoCreator is a headless, protocol-driven multi-domain creative orchestration platform for external AI Agents covering four tracks:",
  "1. 3D Modeling, Material Assembly & Studio Stills: pair external 3D companions (sculta-mcp / blender-3d) with local models, PBR materials, HDRIs, render_blender_preset, modeling.generate_glb, and model_3d_showcase WebGL shots.",
  "2. Precision & Diffusion Imaging: use render_image_template (exact auto-fit typography), render_shader(output='image'), capture_ui_page, style-anchors (import_reference + compare_with_reference), and optional generate_reference providers.",
  "3. Programmatic Video, Web Recording & Audio: author projects with templates, 8 components, apply_shot_preset (TSX recipes), sandboxed write_custom_shot / write_shared_module, render_manim_scene, record_web_scene, sync_audio_timeline, LUT grading, and -14 LUFS loudness normalization.",
  "4. Interactive Games (Godot 4.x / GDScript): scaffold projects, ingest immutable GLB models from modeling tasks, run headless import/script/logic checks, and keep graphical capture & version-matched export strictly verified (never fabricate passed when unavailable).",
  "",
  "Dual-Speed Control Surface:",
  "- Direct Speed (direct tools): fast single-step authoring/rendering; when linked to a CreationProject, direct outputs also register as immutable CAS artifacts and bump project revision.",
  "- Planned Multi-Domain DAG Orchestration (control tools): use platform_capabilities, creation_project, plan_manage, run_control, artifact_manage, and patch_submit (plus videocreator://platform-capabilities and videocreator://plan-templates) for multi-step, parallel, or cross-domain workflows with SQLite resource claims, replanning, and immutable CAS artifact handoffs.",
  "",
  "Recommended session workflow:",
  "- Start with get_server_info, get_plugin_registry, and platform_capabilities to inspect available tools, adapters, companion MCPs, pluggable assetPacks, skills, and optional workers.",
  "- Read skills directly over MCP with read_skill({ skillId: 'videocreator-platform' }) or browse videocreator://skills before authoring.",
  "- Discover assets via videocreator://production-presets, videocreator://asset-packs, and search_resource_library.",
  "- Iterate visually in seconds with render_shot_still before running render_final (use async=true for long/3D renders).",
  "- Acceptance rule: NEVER claim a video, model, or game check passed without running automatic verification (e.g. verify_qc + get_keyframes 3x2 contact sheet for video, modeling.glb_verify for 3D, or honest Godot checks) and inspecting evidence.",
  "- After completion, reclaim build artifacts safely with build_report({ projectId, cleanupBuild: true }), cleanup_project_build, or clear_cache.",
].join("\n");

function jsonText(result: unknown): string {
  return JSON.stringify(result ?? null, null, 2);
}

function unavailable(tool: McpToolName, service: "orchestrator" | "discovery") {
  return {
    ok: false,
    code: "handler_unavailable",
    tool,
    message: `The optional ${service} plugin is unavailable or disabled in videocreator.plugins.json.`,
  };
}

function projectShotView(project: ProjectState, shotId: string) {
  const {
    storyboard,
    customShots,
    shotRenders,
    shotStills,
    references,
    comparisons,
    latestFinalRender,
    latestQcId,
    latestReportId,
    ...metadata
  } = project;
  const shot = storyboard.shots.find((entry) => entry.id === shotId);
  if (!shot) throw new Error(`Unknown shot '${shotId}' in project '${project.id}'.`);
  return {
    ...metadata,
    storyboard: { ...storyboard, shots: [shot] },
    customShots: Object.hasOwn(customShots, shotId) ? { [shotId]: customShots[shotId] } : {},
    shotRenders: Object.hasOwn(shotRenders, shotId) ? { [shotId]: shotRenders[shotId] } : {},
    shotStills: Object.hasOwn(shotStills, shotId) ? { [shotId]: shotStills[shotId] } : {},
    references: references.filter((entry) => entry.shotId === shotId),
    comparisons: comparisons.filter((entry) => entry.shotId === shotId),
  };
}

function readContainedImage(projectDir: string, relativePath: string): ImageContent | undefined {
  const filename = resolveContainedPath(projectDir, relativePath);
  if (!fs.statSync(filename, { throwIfNoEntry: false })?.isFile()) return;
  const ext = path.extname(filename).toLowerCase();
  const mimeType =
    ext === ".jpg" || ext === ".jpeg" ? "image/jpeg" : ext === ".webp" ? "image/webp" : "image/png";
  try {
    const descriptor = fs.openSync(filename, "r");
    try {
      if (fs.fstatSync(descriptor).size > maxImageBytes) return;
      const buffer = Buffer.allocUnsafe(maxImageBytes + 1);
      let bytes = 0;
      while (bytes < buffer.length) {
        const read = fs.readSync(descriptor, buffer, bytes, buffer.length - bytes, null);
        if (read === 0) break;
        bytes += read;
      }
      if (bytes === 0 || bytes > maxImageBytes) return;
      return {
        type: "image",
        data: buffer.subarray(0, bytes).toString("base64"),
        mimeType,
      };
    } finally {
      fs.closeSync(descriptor);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

export function createVideoMcpServer(options: VideoMcpServerOptions): {
  server: McpServer;
  registeredTools: McpToolName[];
  workspace: VideoWorkspace;
  renderer: VideoRenderer;
  qcVerifier: QcVerifier;
  reportBuilder: ReportBuilder;
  platform: PlatformRuntime;
} {
  const ctx: McpScopeContext = {
    role: AgentRoleSchema.parse(options.role),
    boundProjectId: ProjectIdSchema.optional().parse(options.boundProjectId),
    boundShotId: ShotIdSchema.optional().parse(options.boundShotId),
  };
  const { role, boundProjectId, boundShotId } = ctx;
  const effectiveToolset: PlatformToolSet =
    role === "task_worker" ? "worker" : PlatformToolSetSchema.parse(options.toolset ?? "full");
  const { dataRoot, repoRoot, pluginsConfigPath, handlers } = options;
  const workspace = new VideoWorkspace(dataRoot);
  const renderer = new VideoRenderer(workspace, { repoRoot });
  const qcVerifier = new QcVerifier(workspace);
  const reportBuilder = new ReportBuilder(workspace);
  const platform = createDefaultPlatformRuntime({
    repoRoot,
    dataRoot,
    videoWorkspace: workspace,
    renderer,
    qcVerifier,
  });
  const serverVersion = "0.3.0";
  const startedAt = new Date().toISOString();
  const computeSourceFingerprint = () => {
    const videoDir = path.join(repoRoot, "video");
    return fs.existsSync(videoDir) ? computeDirectoryHash(videoDir) : "unavailable";
  };
  const startupSourceFingerprint = computeSourceFingerprint();
  const server = new McpServer(
    { name: "videocreator", version: serverVersion },
    { instructions: VIDEO_CREATOR_MCP_INSTRUCTIONS },
  );
  const originalServerClose = server.close.bind(server);
  server.close = async () => {
    try {
      await originalServerClose();
    } finally {
      await platform.close();
    }
  };
  const registeredTools: McpToolName[] = [];

  if (effectiveToolset === "worker" || role === "task_worker") {
    if (!options.taskScope) {
      void platform.close();
      throw new ScopeViolationError(
        "Task-scoped worker sessions require a verified taskScope (--plan, --task, --attempt, --staging-dir).",
      );
    }
    registerPlatformWorkerTools(server, platform, options.taskScope, {
      onToolRegistered: (name) => registeredTools.push(name),
    });
    return { server, registeredTools, workspace, renderer, qcVerifier, reportBuilder, platform };
  }

  const getRegistry = () => loadOrCreatePluginRegistry(repoRoot, pluginsConfigPath);
  // Sync configured toolchain paths (ffmpeg / ffprobe / chromium / tts) on server init.
  try {
    getRegistry();
  } catch {
    // Allow server startup even if custom plugins config needs repair via configure_plugins.
  }

  function resolveLinkedCreationProjectId(videoProjectId: string): string | undefined {
    const direct = platform.store.getCreationProject(videoProjectId);
    if (direct) return direct.id;
    const linked = platform.store
      .listCreationProjects()
      .find((entry) =>
        entry.workspaceRefs.some(
          (ref) => ref.kind === "video" && ref.workspaceId === videoProjectId,
        ),
      );
    return linked?.id;
  }

  function trackDirectArtifact(
    videoProjectId: string,
    absolutePath: string | undefined,
    kind: string,
    metadata: Record<string, unknown> = {},
  ): void {
    if (!absolutePath || !fs.existsSync(absolutePath)) return;
    const creationProjectId = resolveLinkedCreationProjectId(videoProjectId);
    if (!creationProjectId) return;
    platform.artifacts.registerDirectArtifact({
      projectId: creationProjectId,
      sourcePath: absolutePath,
      kind,
      filename: path.basename(absolutePath),
      metadata: { videoProjectId, ...metadata },
    });
  }

  function register<Shape extends z.ZodRawShape, Output>(
    name: McpToolName,
    description: string,
    shape: Shape,
    invoke: (input: z.output<z.ZodObject<Shape>>) => Output,
    toResult?: (output: Awaited<Output>) => CallToolResult,
  ): void {
    if (!isToolAllowedForSession(role, effectiveToolset, name)) return;
    const inputSchema = z.object(shape);
    server.registerTool(name, { description, inputSchema }, async (input) => {
      try {
        const output = await invoke(input);
        return toResult
          ? toResult(output)
          : { content: [{ type: "text", text: jsonText(output) }] };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const code = error instanceof ScopeViolationError ? "scope_violation" : "tool_failed";
        return {
          isError: true,
          content: [{ type: "text", text: jsonText({ ok: false, code, message }) }],
        };
      }
    });
    registeredTools.push(name);
  }

  function assertShotMutationAccess(projectId: string, shotId: string): void {
    assertScopeAccess(ctx, projectId, shotId);
    if (role === "shot_coder" && (boundProjectId === undefined || boundShotId === undefined)) {
      throw new ScopeViolationError(
        "The shot_coder role requires a bound project and shot to write or render custom shots.",
      );
    }
  }

  const projectInput = { projectId: ProjectIdSchema };
  const shotInput = { ...projectInput, shotId: ShotIdSchema };

  // 1. Catalog & Pluggable Resource Registry
  register("list_templates", "List the video & 3D template presets.", {}, () => TEMPLATE_PRESETS);
  register(
    "get_component_catalog",
    "List the supported video & 3D components and their validated props.",
    {},
    () => COMPONENT_CATALOG,
  );
  register(
    "get_animation_primitives",
    "List built-in motion & animation primitives importable from 'videocreator/primitives' in custom shots.",
    {},
    () => ANIMATION_PRIMITIVES_CATALOG,
  );
  register(
    "get_plugin_registry",
    "Inspect pluggable external resources (brains, optional diffusion providers, MCPs, skills, engines, toolchain tools, optional workers), live availability probes, resolved worker effective models/efforts (workerRuntimes), and modelRoutingAdvisory. External Brains should inspect workerRuntimes before dispatching workers.",
    {},
    () => getRegistry(),
  );
  register(
    "configure_plugins",
    "Configure pluggable external resource pools in videocreator.plugins.json (or gitignored videocreator.plugins.local.json when present or target='local'): workers, external MCPs, skill pool, optional diffusion providers, engines, toolchain tools, assetPacks (external/built-in resource directories), and brains. Supports partial section updates, validates via Zod, rejects plaintext secrets, persists atomically, and returns refreshed availability probes.",
    {
      brains: z.array(ExternalBrainPluginSchema).optional(),
      diffusionProviders: z.array(DiffusionProviderPluginSchema).optional(),
      mcps: z.array(ExternalMcpPluginSchema).optional(),
      skills: z.array(SkillPluginSchema).optional(),
      engines: z.array(EngineLibraryPluginSchema).optional(),
      tools: z.array(ToolchainPluginSchema).optional(),
      assetPacks: z.array(AssetPackPluginSchema).optional(),
      workers: WorkersPluginSectionSchema.partial().optional(),
      target: z.enum(["auto", "base", "local"]).optional(),
    },
    (input) => patchPluginRegistry(repoRoot, pluginsConfigPath, input),
  );
  register(
    "read_skill",
    "Discover registered VideoCreator skills or read the full SKILL.md content of a specific skill over MCP (start with skillId='videocreator-platform'). Respects enabled toggles in videocreator.plugins.json unless includeDisabled=true.",
    {
      skillId: z.string().min(1).max(64).optional(),
      includeDisabled: z.boolean().optional(),
    },
    ({ skillId, includeDisabled }) => {
      const snapshot = getRegistry();
      const probeById = new Map(
        snapshot.probes.filter((p) => p.category === "skills").map((p) => [p.id, p]),
      );
      if (!skillId) {
        const skills = snapshot.config.skills
          .filter((skill) => includeDisabled || skill.enabled)
          .map((skill) => ({
            id: skill.id,
            name: skill.name,
            enabled: skill.enabled,
            available: probeById.get(skill.id)?.available ?? false,
            source: skill.source,
            tags: skill.tags,
            description: skill.description,
          }));
        return { count: skills.length, skills };
      }
      const entry = snapshot.config.skills.find((s) => s.id === skillId);
      if (!entry) throw new Error(`Unknown skill '${skillId}'`);
      if (!entry.enabled && !includeDisabled) {
        throw new Error(
          `Skill '${skillId}' is disabled in the plugin registry. Enable it or pass includeDisabled=true.`,
        );
      }
      const resolved = path.isAbsolute(entry.path)
        ? path.resolve(entry.path)
        : resolveContainedPath(repoRoot, entry.path);
      const stat = fs.statSync(resolved, { throwIfNoEntry: false });
      if (!stat?.isFile()) {
        throw new Error(`Skill file not found for '${skillId}': ${entry.path}`);
      }
      if (stat.size > maxSkillBytes) {
        throw new Error(`Skill file '${skillId}' exceeds the ${maxSkillBytes} byte limit`);
      }
      return {
        id: entry.id,
        name: entry.name,
        enabled: entry.enabled,
        source: entry.source,
        tags: entry.tags,
        description: entry.description,
        content: fs.readFileSync(resolved, "utf8").replace(/^\uFEFF/, ""),
      };
    },
  );
  register(
    "get_server_info",
    "Inspect live MCP server version, registered tool count, startup timestamp, and source-code fingerprint drift detection (warns if running process predates edits on disk).",
    {},
    () => {
      const liveSourceFingerprint = computeSourceFingerprint();
      const staleSourceDetected = liveSourceFingerprint !== startupSourceFingerprint;
      return {
        name: "videocreator",
        version: serverVersion,
        role,
        pid: process.pid,
        startedAt,
        registeredToolCount: registeredTools.length,
        startupSourceFingerprint,
        liveSourceFingerprint,
        staleSourceDetected,
        hint: staleSourceDetected
          ? "Source files under video/ changed since this MCP server process started. Restart the MCP server to pick up the latest tools and schemas."
          : "Running MCP server matches current video/ source tree.",
      };
    },
  );

  // 2. Project & Storyboard CRUD
  register(
    "create_project",
    "Create a video project from a template or a supplied storyboard.",
    {
      id: ProjectIdSchema.optional(),
      name: z.string().min(1).max(120),
      templateId: z.string().min(1).optional(),
      category: VideoCategorySchema.optional(),
      theme: ThemeIdSchema.optional(),
      aspect: AspectPresetSchema.optional(),
      fps: fpsSchema.optional(),
      storyboard: StoryboardSchema.optional(),
    },
    (input) => {
      const id = input.id ?? boundProjectId;
      assertScopeAccess(ctx, id);
      return workspace.createProject({ ...input, id });
    },
  );
  register(
    "get_project_state",
    "Read a project's state (including references & comparisons) or the state for a single shot.",
    {
      ...projectInput,
      shotId: ShotIdSchema.optional(),
    },
    ({ projectId, shotId = boundShotId }) => {
      assertScopeAccess(ctx, projectId, shotId);
      const project = workspace.loadProject(projectId);
      return shotId === undefined ? project : projectShotView(project, shotId);
    },
  );
  register(
    "update_storyboard",
    "Replace the project's full storyboard with strict Zod validation and optional optimistic revision check.",
    {
      ...projectInput,
      storyboard: StoryboardSchema,
      expectedRevision: z.number().int().positive().optional(),
    },
    ({ projectId, storyboard, expectedRevision }) => {
      assertScopeAccess(ctx, projectId);
      return workspace.updateStoryboard(projectId, storyboard, expectedRevision);
    },
  );
  register(
    "upsert_shot",
    "Insert or update a single shot in the project's storyboard.",
    {
      ...projectInput,
      shot: ShotSchema,
      index: z.number().int().nonnegative().optional(),
      expectedRevision: z.number().int().positive().optional(),
    },
    ({ projectId, shot, index, expectedRevision }) => {
      assertScopeAccess(ctx, projectId, shot.id);
      return workspace.upsertShot(projectId, shot, { index, expectedRevision });
    },
  );
  register(
    "delete_shot",
    "Remove a shot from the project's storyboard (at least one shot must remain).",
    {
      ...shotInput,
      expectedRevision: z.number().int().positive().optional(),
    },
    ({ projectId, shotId, expectedRevision }) => {
      assertScopeAccess(ctx, projectId, shotId);
      return workspace.deleteShot(projectId, shotId, expectedRevision);
    },
  );
  register(
    "validate_storyboard",
    "Validate a supplied storyboard or the project's saved storyboard.",
    {
      projectId: ProjectIdSchema.optional(),
      storyboard: z.unknown().optional(),
    },
    ({ projectId = boundProjectId, storyboard }) => {
      assertScopeAccess(ctx, projectId);
      if (storyboard === undefined && projectId === undefined)
        throw new Error("Provide a projectId or storyboard.");
      const result = StoryboardSchema.safeParse(
        storyboard === undefined ? workspace.loadProject(projectId!).storyboard : storyboard,
      );
      return result.success
        ? { ok: true, storyboard: result.data }
        : { ok: false, issues: result.error.issues };
    },
  );

  // 3. Deterministic Assets, Audio & UI Capture
  register(
    "import_asset",
    "Import a local file (image, audio, video, ui_capture, .glb model_3d, .svg svg_blueprint, or .json captions) into project assets with SHA-256 hashing.",
    {
      ...projectInput,
      sourcePath: z.string().min(1),
      kind: AssetRecordSchema.shape.kind,
      assetId: z.string().min(1).max(64).optional(),
      filename: z.string().min(1).optional(),
    },
    ({ projectId, sourcePath, kind, assetId, filename }) => {
      assertScopeAccess(ctx, projectId);
      return workspace.registerAssetFromFile(projectId, sourcePath, {
        id: assetId,
        kind,
        filename,
      });
    },
  );
  register(
    "delete_asset",
    "Delete a project asset from disk and project metadata (refuses referenced assets unless force=true).",
    {
      ...projectInput,
      assetId: z.string().min(1).max(64),
      force: z.boolean().optional(),
      expectedRevision: z.number().int().positive().optional(),
    },
    ({ projectId, assetId, force, expectedRevision }) => {
      assertScopeAccess(ctx, projectId);
      return workspace.deleteAsset(projectId, assetId, { force, expectedRevision });
    },
  );
  register(
    "prune_unused_assets",
    "Remove unreferenced project assets from disk and project state while preserving storyboard, reference, and custom-shot referenced files.",
    {
      ...projectInput,
      expectedRevision: z.number().int().positive().optional(),
    },
    ({ projectId, expectedRevision }) => {
      assertScopeAccess(ctx, projectId);
      return workspace.pruneUnusedAssets(projectId, expectedRevision);
    },
  );
  register(
    "clear_cache",
    "Clear platform build caches (node_modules/.cache/webpack, <dataRoot>/.bundles + in-memory bundle map, optional vitest cache or stale worker runs) without touching projects, presets, or local media tools. Supports dryRun=true.",
    {
      webpackCache: z.boolean().optional(),
      vitestCache: z.boolean().optional(),
      remotionBundles: z.boolean().optional(),
      workerRuns: z.boolean().optional(),
      dryRun: z.boolean().optional(),
    },
    (input) => {
      assertScopeAccess(ctx);
      return clearCache({ repoRoot, dataRoot, renderer }, input);
    },
  );
  register(
    "cleanup_project_build",
    "Clean disposable build artifacts after a project completes (.tmp, .cache, renders/shots, renders/stills, superseded final renders, and optional comparisons, unusedAssets, Remotion bundles, and Webpack cache) while strictly preserving latestFinalRender, storyboard.json, shots, assets, latest QC, and review reports without marking the project stale. Supports dryRun=true.",
    {
      ...projectInput,
      tempFiles: z.boolean().optional(),
      shotPreviews: z.boolean().optional(),
      shotStills: z.boolean().optional(),
      supersededFinalRenders: z.boolean().optional(),
      comparisons: z.boolean().optional(),
      unusedAssets: z.boolean().optional(),
      remotionBundles: z.boolean().optional(),
      webpackCache: z.boolean().optional(),
      dryRun: z.boolean().optional(),
    },
    ({ projectId, ...cleanupOptions }) => {
      assertScopeAccess(ctx, projectId);
      return cleanupProjectBuild({ workspace, repoRoot, renderer }, projectId, cleanupOptions);
    },
  );
  register(
    "sync_audio_timeline",
    "Align all shots to their audio tracks and generate missing narration audio when enabled. Supports optional ttsToolId ('deterministic' | 'edge-tts' | 'openai-tts'), voice, rate (e.g. '+15%'), and pitch (e.g. '+2Hz').",
    {
      ...projectInput,
      paddingSec: z.number().finite().nonnegative().optional(),
      generateMissingForNarration: z.boolean().optional(),
      ttsToolId: z.enum(["deterministic", "edge-tts", "openai-tts"]).optional(),
      voice: z.string().min(1).max(80).optional(),
      rate: z.string().min(2).max(16).optional(),
      pitch: z.string().min(2).max(16).optional(),
    },
    ({ projectId, ttsToolId, voice, rate, pitch, ...audioOptions }) => {
      assertScopeAccess(ctx, projectId);
      let ttsProvider: TtsProvider | undefined;
      if (ttsToolId === "edge-tts") {
        const reg = getRegistry().config;
        const slot = reg.tools.find((t) => t.id === "edge-tts");
        if (slot && !slot.enabled) {
          throw new Error("Tool slot 'edge-tts' is disabled in videocreator.plugins.json.");
        }
        ttsProvider = new EdgeTtsProvider({
          command: slot?.command,
          defaultVoice: voice ?? slot?.defaultVoice,
          defaultRate: rate,
          defaultPitch: pitch,
        });
      } else if (ttsToolId === "openai-tts") {
        const reg = getRegistry().config;
        const slot = reg.tools.find((t) => t.id === "openai-tts");
        if (slot && !slot.enabled) {
          throw new Error("Tool slot 'openai-tts' is disabled in videocreator.plugins.json.");
        }
        ttsProvider = new OpenAiCompatibleTtsProvider({
          apiBaseUrl: slot?.baseUrlEnv ? process.env[slot.baseUrlEnv] : undefined,
          apiKey: slot?.apiKeyEnv ? process.env[slot.apiKeyEnv] : undefined,
          model: slot?.modelEnv ? process.env[slot.modelEnv] : undefined,
        });
      }
      return syncAudioTimeline(workspace, projectId, {
        ...audioOptions,
        ttsProvider,
        voice,
        rate,
        pitch,
      });
    },
  );
  register(
    "capture_ui_page",
    "Capture a web page or supplied HTML as a PNG project asset.",
    {
      ...projectInput,
      url: z
        .string()
        .url()
        .regex(/^(?:https?:|data:)/i, "Capture URL must use HTTP, HTTPS, or data")
        .optional(),
      htmlContent: z.string().optional(),
      assetId: z.string().min(1).max(64).optional(),
      filename: z.string().min(1).optional(),
      width: z.number().int().positive().optional(),
      height: z.number().int().positive().optional(),
      waitForSelector: z.string().min(1).optional(),
      waitMs: captureWaitSchema.optional(),
      fullPage: z.boolean().optional(),
      actions: z.array(captureActionSchema).max(10).optional(),
    },
    async ({ projectId, ...captureOptions }) => {
      assertScopeAccess(ctx, projectId);
      const output = await captureUiPage(workspace, projectId, captureOptions);
      const abs = workspace.resolveAssetAbsolutePath(projectId, output.asset.id);
      trackDirectArtifact(projectId, abs, "ui_capture", {
        tool: "capture_ui_page",
        assetId: output.asset.id,
      });
      return output;
    },
  );
  register(
    "record_web_scene",
    "Record URL, inline HTML, localDir or a libraryItemId into a project MP4. frameMode=renderAt awaits window.renderAt(seconds) on every frame. Library 02, 03, 36 default to clean deterministic capture. clean=true isolates the presentation canvas.",
    {
      ...projectInput,
      url: z
        .string()
        .url()
        .regex(/^(?:https?:|data:|file:)/i, "Capture URL must use HTTP, HTTPS, data, or file")
        .optional(),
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
      waitMs: captureWaitSchema.optional(),
      actions: z.array(captureActionSchema).max(10).optional(),
    },
    async ({ projectId, ...recordOptions }) => {
      assertScopeAccess(ctx, projectId);
      getRegistry();
      const output = await recordWebScene(workspace, projectId, { ...recordOptions, repoRoot });
      const abs = workspace.resolveAssetAbsolutePath(projectId, output.asset.id);
      trackDirectArtifact(projectId, abs, "video_clip", {
        tool: "record_web_scene",
        assetId: output.asset.id,
      });
      return output;
    },
  );
  register(
    "search_resource_library",
    "Discover production resources across active pluggable assetPacks. Default source=library lists curated showcase project cards and the inventory. source=all searches production presets, or select a single catalog. Specify itemId for full metadata/defaultProps, includeSource=true to read a recipe. Filter with packId, commercialSafeOnly, query and offset.",
    {
      source: z.enum(["library", "all", ...presetSources]).optional(),
      itemId: libraryImportOptions.itemId.optional(),
      includeSource: z.boolean().optional(),
      offset: z.number().int().nonnegative().optional(),
      packId: z.string().min(1).max(64).optional(),
      category: z.string().min(1).optional(),
      query: z.string().min(1).optional(),
      recommendedUse: z.string().min(1).optional(),
      license: z.string().min(1).optional(),
      commercialSafeOnly: z.boolean().optional(),
      hasGlb: z.boolean().optional(),
      limit: z.number().int().min(1).max(40).optional(),
      includePresets: z.boolean().optional(),
    },
    ({ includePresets, source, ...searchOptions }) => {
      const assetPacks = getRegistry().config.assetPacks;
      if (source && source !== "library")
        return searchPresets(repoRoot, { source, ...searchOptions, assetPacks });
      const result = searchResourceLibrary(repoRoot, { ...searchOptions, assetPacks });
      return includePresets
        ? { ...result, presets: listPresetCatalogs(repoRoot, assetPacks) }
        : { ...result, inventory: presetInventory(repoRoot, { assetPacks }) };
    },
  );
  register(
    "import_library_asset",
    "Import a local project, HDRI, audio, PBR map, GLB, font, SVG or style image from active pluggable assetPacks. For source=models set materialId to embed PBR maps in the body of the GLB. For materials use map. Use imported fonts as storyboard.fontAssetId or monoFontAssetId.",
    {
      ...projectInput,
      ...libraryImportOptions,
    },
    ({ projectId, ...importOptions }) => {
      assertScopeAccess(ctx, projectId);
      const assetPacks = getRegistry().config.assetPacks;
      return importLibraryAsset(workspace, repoRoot, projectId, { ...importOptions, assetPacks });
    },
  );

  const presetOutput = {
    ...projectInput,
    presetId: libraryImportOptions.itemId,
    assetId: libraryImportOptions.assetId,
  };
  // Return a viewable still alongside the asset id so an external Brain can review it in one call.
  function presetMediaResult(output: {
    project: ProjectState;
    asset: AssetRecord;
  }): CallToolResult {
    const content: CallToolResult["content"] = [{ type: "text", text: jsonText(output) }];
    if (output.asset.kind === "image") {
      const { projectDir } = workspace.getProjectPaths(output.project.id);
      const image = readContainedImage(projectDir, output.asset.relativePath);
      if (image) content.push(image);
    }
    return { content };
  }
  register(
    "render_blender_preset",
    "Render a models preset as a transparent Cycles PNG with optional materialId, hdriId and project screenAssetId. Use placement=right for launch-orbit or lower for a portrait poster. Place the resulting asset via render_image_template(imageAssetId).",
    {
      ...presetOutput,
      materialId: libraryImportOptions.materialId,
      hdriId: libraryImportOptions.itemId.optional(),
      screenAssetId: libraryImportOptions.assetId,
      width: z.number().int().min(64).max(3840).optional(),
      height: z.number().int().min(64).max(3840).optional(),
      samples: z.number().int().min(4).max(128).optional(),
      azimuth: z.number().min(-360).max(360).optional(),
      elevation: z.number().min(-89).max(89).optional(),
      placement: z.enum(["center", "left", "right", "lower"]).optional(),
    },
    async ({ projectId, ...input }) => {
      assertScopeAccess(ctx, projectId);
      getRegistry();
      const output = await renderBlenderPreset(workspace, repoRoot, projectId, input);
      const abs = workspace.resolveAssetAbsolutePath(projectId, output.asset.id);
      trackDirectArtifact(projectId, abs, "studio_still", {
        tool: "render_blender_preset",
        presetId: input.presetId,
        assetId: output.asset.id,
      });
      return output;
    },
    presetMediaResult,
  );
  register(
    "render_image_template",
    "Typeset exact text into a local image-templates design and save a PNG asset. Supply text fields from its defaultProps, optional project imageAssetId and catalog fontId.",
    {
      ...presetOutput,
      props: z.record(z.string(), z.string().max(2000)).optional(),
      imageAssetId: z.string().min(1).max(64).optional(),
      fontId: libraryImportOptions.itemId.optional(),
    },
    async ({ projectId, ...input }) => {
      assertScopeAccess(ctx, projectId);
      getRegistry();
      const output = await renderImageTemplate(workspace, repoRoot, projectId, input);
      const abs = workspace.resolveAssetAbsolutePath(projectId, output.asset.id);
      trackDirectArtifact(projectId, abs, "image_template", {
        tool: "render_image_template",
        presetId: input.presetId,
        assetId: output.asset.id,
      });
      return output;
    },
    presetMediaResult,
  );
  register(
    "render_shader",
    "Render a shaders preset as an image at timeSec (default midpoint) or deterministic MP4. Transitions require project images fromAssetId and toAssetId.",
    {
      ...presetOutput,
      output: z.enum(["image", "video"]).optional(),
      width: z.number().int().min(2).max(3840).optional(),
      height: z.number().int().min(2).max(2160).optional(),
      durationSec: z.number().min(0.5).max(30).optional(),
      fps: z.number().min(5).max(60).optional(),
      timeSec: z.number().nonnegative().max(3600).optional(),
      fromAssetId: libraryImportOptions.assetId,
      toAssetId: libraryImportOptions.assetId,
    },
    async ({ projectId, ...input }) => {
      assertScopeAccess(ctx, projectId);
      getRegistry();
      const output = await renderShader(workspace, repoRoot, projectId, input);
      const abs = workspace.resolveAssetAbsolutePath(projectId, output.asset.id);
      trackDirectArtifact(
        projectId,
        abs,
        output.asset.kind === "video" ? "video_clip" : "shader_still",
        { tool: "render_shader", presetId: input.presetId, assetId: output.asset.id },
      );
      return output;
    },
    presetMediaResult,
  );
  register(
    "render_manim_scene",
    "Render a curated manim scene with the enabled local Manim tool. Returns a project MP4 for video_clip. Default quality is preview.",
    {
      ...presetOutput,
      quality: z.enum(["preview", "high"]).optional(),
    },
    async ({ projectId, ...input }) => {
      assertScopeAccess(ctx, projectId);
      getRegistry();
      const output = await renderManimScene(workspace, repoRoot, projectId, input);
      const abs = workspace.resolveAssetAbsolutePath(projectId, output.asset.id);
      trackDirectArtifact(projectId, abs, "video_clip", {
        tool: "render_manim_scene",
        presetId: input.presetId,
        assetId: output.asset.id,
      });
      return output;
    },
  );
  register(
    "apply_shot_preset",
    "Append a sandboxed TSX shot or update an existing custom shot. Pass a shots presetId and override defaultProps with props. Reapplying the same source keeps edits, switching sources starts with fresh props. Check ok and diagnostics after validation and typechecking.",
    {
      ...shotInput,
      presetId: libraryImportOptions.itemId,
      title: z.string().min(1).max(100).optional(),
      durationInFrames: z.number().int().min(15).max(3600).optional(),
      props: propsSchema.optional(),
      expectedRevision: z.number().int().positive().optional(),
    },
    ({ projectId, ...input }) => {
      assertShotMutationAccess(projectId, input.shotId);
      return applyShotPreset(workspace, repoRoot, projectId, {
        ...input,
        allowedImports: getAllowedCustomShotImports(getRegistry().config),
      });
    },
  );

  // 4. Shot Editing & Custom Shot Sandbox
  register(
    "set_shot_props",
    "Merge validated component props into a template shot.",
    {
      ...shotInput,
      props: propsSchema,
      expectedRevision: z.number().int().positive().optional(),
    },
    ({ projectId, shotId, props, expectedRevision }) => {
      assertScopeAccess(ctx, projectId, shotId);
      const project = workspace.setShotProps(projectId, shotId, props, expectedRevision);
      return boundShotId === undefined ? project : projectShotView(project, shotId);
    },
  );
  register(
    "write_custom_shot",
    "Validate, typecheck, and save TSX for one custom shot (imports restricted to enabled pluggable engine libraries and project-local ./_shared/* helpers).",
    {
      ...shotInput,
      tsxCode: z.string().min(1),
    },
    async ({ projectId, shotId, tsxCode }) => {
      assertShotMutationAccess(projectId, shotId);
      const allowedImports = getAllowedCustomShotImports(getRegistry().config);
      const result = await writeCustomShot(workspace, projectId, shotId, tsxCode, {
        repoRoot,
        allowedImports,
      });
      return boundShotId === undefined || result.project === undefined
        ? result
        : { ...result, project: projectShotView(result.project, shotId) };
    },
  );
  register(
    "write_shared_module",
    "Validate, typecheck, and save a reusable TypeScript/TSX helper under shots/_shared/<moduleName> importable by project custom shots via './_shared/<name>'.",
    {
      ...projectInput,
      moduleName: z.string().min(1).max(64),
      tsxCode: z.string().min(1),
    },
    async ({ projectId, moduleName, tsxCode }) => {
      assertScopeAccess(ctx, projectId);
      const allowedImports = getAllowedCustomShotImports(getRegistry().config);
      return writeSharedShotModule(workspace, projectId, moduleName, tsxCode, {
        repoRoot,
        allowedImports,
      });
    },
  );

  // 5. Optional Pluggable Diffusion Visual Reference & Workflow Node Loop
  register(
    "generate_reference",
    "OPTIONAL: Generate an image/video reference or workflow asset node. Defaults to the external Brain's built-in image model (returning a structured delegate_to_brain handoff for import_reference), or invokes a configured external MCP/CLI/HTTP tool (such as comfyui-mcp via comfy-mcp) directly when selected or configured as default.",
    {
      ...shotInput,
      prompt: z.string().min(1).max(2000),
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
    },
    async ({ projectId, ...input }) => {
      assertScopeAccess(ctx, projectId, input.shotId);
      const registry = getRegistry().config;
      const outcome = await executeReferenceGenerationNode(workspace, registry, projectId, input);
      if (outcome.status === "delegate_to_brain") {
        return { outcome, image: undefined };
      }
      const { projectDir } = workspace.getProjectPaths(projectId);
      const image = readContainedImage(projectDir, outcome.reference.previewImageRelativePath);
      return { outcome, image };
    },
    ({ outcome, image }) => {
      const content: CallToolResult["content"] = [{ type: "text", text: jsonText(outcome) }];
      if (image) content.push(image);
      return { content };
    },
  );
  register(
    "import_reference",
    "Register a local sourcePath or a styleAnchorId from style-anchors as a shot reference, extract visual tokens and optionally promote and bind the image.",
    {
      ...shotInput,
      sourcePath: z.string().min(1).optional(),
      styleAnchorId: libraryImportOptions.itemId.optional(),
      providerId: z.string().min(1).max(64).optional(),
      role: ReferenceRoleSchema.optional(),
      prompt: z.string().max(2000).optional(),
      model: z.string().max(120).optional(),
      seed: z.number().int().optional(),
      notes: z.string().max(400).optional(),
      promoteToAsset: z.boolean().optional(),
      assetId: z.string().min(1).max(64).optional(),
      bindToShotProp: z.string().min(1).max(64).optional(),
    },
    ({ projectId, styleAnchorId, sourcePath, ...input }) => {
      assertScopeAccess(ctx, projectId, input.shotId);
      if (!!styleAnchorId === !!sourcePath)
        throw new Error("Specify exactly one of sourcePath or styleAnchorId");
      const assetPacks = getRegistry().config.assetPacks;
      const anchor = styleAnchorId
        ? findPreset(repoRoot, "style-anchors", styleAnchorId, { assetPacks })
        : undefined;
      const reference = importReference(workspace, projectId, {
        ...input,
        sourcePath: anchor ? resolvePresetFile(repoRoot, "style-anchors", anchor) : sourcePath!,
        prompt: input.prompt ?? anchor?.prompt,
        providerId: input.providerId ?? (anchor ? "style-anchors" : undefined),
      });
      const { projectDir } = workspace.getProjectPaths(projectId);
      const image = readContainedImage(projectDir, reference.previewImageRelativePath);
      return { reference, image };
    },
    ({ reference, image }) => {
      const content: CallToolResult["content"] = [{ type: "text", text: jsonText(reference) }];
      if (image) content.push(image);
      return { content };
    },
  );
  register(
    "inspect_reference",
    "Inspect a stored diffusion reference artifact, its visual tokens, and preview image.",
    {
      ...projectInput,
      referenceId: z.string().min(1).max(64),
    },
    ({ projectId, referenceId }) => {
      assertScopeAccess(ctx, projectId, boundShotId);
      const found = inspectReference(workspace, projectId, referenceId);
      assertScopeAccess(ctx, projectId, found.reference.shotId);
      const { projectDir } = workspace.getProjectPaths(projectId);
      const image = readContainedImage(projectDir, found.reference.previewImageRelativePath);
      return { reference: found.reference, image };
    },
    ({ reference, image }) => {
      const content: CallToolResult["content"] = [{ type: "text", text: jsonText(reference) }];
      if (image) content.push(image);
      return { content };
    },
  );
  register(
    "compare_with_reference",
    "Render the shot's current frame and generate a side-by-side comparison PNG (Reference vs Code Render) plus advisory palette/luma/layout alignment metrics.",
    {
      ...shotInput,
      referenceId: z.string().min(1).max(64).optional(),
      frame: z.number().int().nonnegative().optional(),
      scale: scaleSchema.optional(),
      forceRender: z.boolean().optional(),
    },
    async ({ projectId, ...input }) => {
      assertScopeAccess(ctx, projectId, input.shotId);
      const result = await compareShotWithReference(workspace, renderer, projectId, input);
      const { projectDir } = workspace.getProjectPaths(projectId);
      const image = readContainedImage(projectDir, result.comparison.comparisonImageRelativePath);
      return { comparison: result.comparison, image };
    },
    ({ comparison, image }) => {
      const content: CallToolResult["content"] = [{ type: "text", text: jsonText(comparison) }];
      if (image) content.push(image);
      return { content };
    },
  );
  register(
    "promote_reference_to_asset",
    "Promote a diffusion reference image into tracked project assets and optionally bind it to a shot prop (e.g. 'auto', 'backdropAssetId', 'assetId', 'productAssetId', 'screenAssetId').",
    {
      ...projectInput,
      referenceId: z.string().min(1).max(64),
      assetId: z.string().min(1).max(64).optional(),
      filename: z.string().min(1).optional(),
      bindToShotProp: z.string().min(1).max(64).optional(),
    },
    ({ projectId, referenceId, assetId, filename, bindToShotProp }) => {
      assertScopeAccess(ctx, projectId);
      return promoteReferenceToAsset(workspace, projectId, referenceId, {
        assetId,
        filename,
        bindToShotProp,
      });
    },
  );

  // 6. Fast Still Rendering, Video Rendering, Machine QC & Reports
  register(
    "render_shot_still",
    "Fast render one or more PNG/JPEG/WebP still frames of a shot (seconds instead of full MP4) and return the primary image directly.",
    {
      ...shotInput,
      frame: z.number().int().nonnegative().optional(),
      frames: z.array(z.number().int().nonnegative()).min(1).max(8).optional(),
      scale: scaleSchema.optional(),
      force: z.boolean().optional(),
      imageFormat: StillImageFormatSchema.optional(),
      transparent: z.boolean().optional(),
    },
    async ({ projectId, shotId, ...stillOptions }) => {
      assertShotMutationAccess(projectId, shotId);
      const rendered = await renderer.renderShotStill(projectId, shotId, stillOptions);
      trackDirectArtifact(projectId, rendered.absolutePath, "shot_still", {
        tool: "render_shot_still",
        shotId,
      });
      const { projectDir } = workspace.getProjectPaths(projectId);
      const image = readContainedImage(projectDir, rendered.artifact.relativePath);
      return { rendered, image };
    },
    ({ rendered, image }) => {
      const content: CallToolResult["content"] = [{ type: "text", text: jsonText(rendered) }];
      if (image) content.push(image);
      return { content };
    },
  );
  register(
    "render_shot_preview",
    "Render a single shot with optional H.264 lutId and narration. Pass async=true to launch a non-blocking job and poll with get_render_status.",
    {
      ...shotInput,
      ...renderOptions,
    },
    async ({ projectId, shotId, async: runAsync, ...renderConfig }) => {
      assertShotMutationAccess(projectId, shotId);
      if (runAsync) {
        return {
          async: true,
          job: renderer.startShotPreviewJob(projectId, shotId, renderConfig),
        };
      }
      const rendered = await renderer.renderShotPreview(projectId, shotId, renderConfig);
      trackDirectArtifact(projectId, rendered.absolutePath, "video_clip", {
        tool: "render_shot_preview",
        shotId,
      });
      return rendered;
    },
  );
  register(
    "render_final",
    "Render the full project. Choose lutId from luts for H.264 grading and normalizeLoudness=true for two-pass -14 LUFS audio. Pass cleanupBuild=true on synchronous renders to clean disposable build artifacts after completion while keeping the final render intact. For long or 3D renders pass async=true and poll get_render_status with the jobId.",
    {
      ...projectInput,
      ...renderOptions,
      cleanupBuild: z.boolean().optional(),
    },
    async ({ projectId, async: runAsync, cleanupBuild, ...renderConfig }) => {
      assertScopeAccess(ctx, projectId);
      getRegistry();
      if (runAsync) {
        return {
          async: true,
          job: renderer.startFinalRenderJob(projectId, renderConfig),
        };
      }
      const rendered = await renderer.renderFinal(projectId, renderConfig);
      trackDirectArtifact(projectId, rendered.absolutePath, "video_mp4", { tool: "render_final" });
      if (!cleanupBuild) return rendered;
      const buildCleanup = cleanupProjectBuild({ workspace, repoRoot, renderer }, projectId);
      return { ...rendered, buildCleanup };
    },
  );
  register(
    "get_render_status",
    "Inspect live progress, phase, rendered frames, ETA, and completed artifact for an async render job (or list jobs for a project).",
    {
      jobId: z.string().min(1).max(64).optional(),
      projectId: ProjectIdSchema.optional(),
    },
    ({ jobId, projectId = boundProjectId }) => {
      if (jobId) {
        const job = renderer.getRenderJob(jobId);
        if (!job) throw new Error(`Unknown render job '${jobId}'`);
        assertScopeAccess(ctx, job.projectId, job.shotId);
        return { job };
      }
      if (projectId !== undefined) {
        assertScopeAccess(ctx, projectId);
      } else {
        assertScopeAccess(ctx);
      }
      return { jobs: renderer.listRenderJobs(projectId) };
    },
  );
  register(
    "cancel_render",
    "Cancel an active async render job cleanly.",
    {
      jobId: z.string().min(1).max(64),
    },
    ({ jobId }) => {
      const existing = renderer.getRenderJob(jobId);
      if (!existing) throw new Error(`Unknown render job '${jobId}'`);
      assertScopeAccess(ctx, existing.projectId, existing.shotId);
      return { job: renderer.cancelRenderJob(jobId) };
    },
  );
  register(
    "verify_qc",
    "Run independent machine QC (ffprobe + blackframe + silence + 3x2 contact sheet) on the final render.",
    {
      ...projectInput,
      requireAudio: z.boolean().optional(),
      maxBlackFrameRatio: z.number().min(0).max(1).optional(),
      durationToleranceSec: z.number().finite().nonnegative().optional(),
    },
    ({ projectId, ...qcOptions }) => {
      assertScopeAccess(ctx, projectId);
      return qcVerifier.verifyProject(projectId, qcOptions);
    },
  );
  register(
    "show_qc",
    "Read the most recent QC report and its current hash validity.",
    projectInput,
    ({ projectId }) => {
      assertScopeAccess(ctx, projectId);
      return qcVerifier.showQc(projectId);
    },
  );
  register(
    "get_keyframes",
    "Read the latest QC keyframes and view their 3x2 contact sheet.",
    projectInput,
    ({ projectId }) => {
      assertScopeAccess(ctx, projectId);
      const { report, validForCurrentProject, staleReason } = qcVerifier.showQc(projectId);
      const { projectDir } = workspace.getProjectPaths(projectId);
      const image = readContainedImage(projectDir, report.contactSheetRelativePath);
      const result = {
        projectId,
        qcId: report.qcId,
        validForCurrentProject,
        staleReason,
        keyframeRelativePaths: report.keyframeRelativePaths,
        contactSheetRelativePath: report.contactSheetRelativePath,
      };
      return { result, image };
    },
    ({ result, image }) => {
      const content: CallToolResult["content"] = [{ type: "text", text: jsonText(result) }];
      if (image) content.push(image);
      return { content };
    },
  );
  register(
    "submit_review",
    "Record a visual review for the project.",
    {
      ...projectInput,
      review: VisualReviewReportSchema,
    },
    ({ projectId, review }) => {
      if (boundShotId === undefined) {
        assertScopeAccess(ctx, projectId);
      } else {
        const shotIds = [...review.affectedShotIds, ...review.issues.map(({ shotId }) => shotId)];
        assertScopeAccess(ctx, projectId, shotIds[0]);
        for (const shotId of shotIds) assertScopeAccess(ctx, projectId, shotId);
      }
      return workspace.saveVisualReview(projectId, review);
    },
  );
  register(
    "build_report",
    "Build a tamper-evident review report and collect project evidence. Pass cleanupBuild=true to automatically clean disposable build artifacts (.tmp, .cache, shot previews/stills, superseded final renders, Remotion/Webpack caches) right after the report is finalized while keeping the final render and report evidence intact.",
    {
      ...projectInput,
      cleanupBuild: z.boolean().optional(),
    },
    ({ projectId, cleanupBuild }) => {
      assertScopeAccess(ctx, projectId);
      const report = reportBuilder.buildReport(projectId);
      if (!cleanupBuild) return report;
      const buildCleanup = cleanupProjectBuild({ workspace, repoRoot, renderer }, projectId);
      return { ...report, buildCleanup };
    },
  );
  register(
    "show_report",
    "Read the latest review report and verify its evidence hashes.",
    projectInput,
    ({ projectId }) => {
      assertScopeAccess(ctx, projectId);
      return reportBuilder.showReport(projectId);
    },
  );
  register(
    "batch_render",
    "Create and render one video per input row using a template preset.",
    {
      templateId: z.string().min(1),
      rows: z.array(propsSchema),
      concurrency: z.number().int().positive().optional(),
      runQc: z.boolean().optional(),
      theme: ThemeIdSchema.optional(),
      aspect: AspectPresetSchema.optional(),
      fps: fpsSchema.optional(),
      scale: scaleSchema.optional(),
    },
    (input) => {
      assertScopeAccess(ctx);
      return runBatchRender(workspace, renderer, qcVerifier, input);
    },
  );

  // 7. Optional Pluggable Worker Dispatch
  register(
    "detect_agents",
    "Discover optional local worker CLIs, plugin configuration, each worker's actual resolved effectiveModel / effectiveEffort (workerRuntimes), local CLI model catalogs, and modelRoutingAdvisory. Call this BEFORE orchestrating workers so you route high-difficulty tasks to stronger models and low-difficulty tasks to lighter models while keeping thinking effort at max.",
    {},
    () => {
      return handlers?.detectAgents
        ? handlers.detectAgents()
        : unavailable("detect_agents", "discovery");
    },
  );
  register(
    "dispatch_worker",
    "Orchestrator real-time dispatch: inspect detect_agents/get_plugin_registry workerRuntimes first to verify each worker's actual effectiveModel, then select a configured worker (e.g. codex-cli / claude-cli — route high-difficulty tasks to stronger-model workers and low-difficulty tasks to lighter-model workers, keeping effort at 'max'), optional model/effort override, skill subset from the configured skill pool, and companion MCPs from the configured MCP pool to run a single role task in an isolated workspace. Set dryRun=true to stage & inspect the isolated bundle without spawning the CLI.",
    {
      ...projectInput,
      role: WorkerRoleSchema,
      brief: z.string().trim().min(1),
      shotId: ShotIdSchema.optional(),
      executorId: z.string().min(1).optional(),
      fallbackExecutorId: z.string().min(1).nullable().optional(),
      model: z.string().min(1).optional(),
      effort: ExecutorEffortSchema.optional(),
      skills: z.array(z.string().min(1)).optional(),
      mcps: z.array(z.string().min(1)).optional(),
      timeoutSec: z.number().int().min(10).max(900).optional(),
      dryRun: z.boolean().optional(),
    },
    (input) => {
      assertScopeAccess(ctx, input.projectId, input.shotId);
      return handlers?.dispatchWorker
        ? handlers.dispatchWorker(input)
        : unavailable("dispatch_worker", "orchestrator");
    },
  );
  register(
    "dispatch_workers",
    "Orchestrator parallel multi-instance fan-out: inspect workerRuntimes first to confirm actual effectiveModel per profile, then spawn multiple concurrent isolated worker instances across disjoint shots — routing complex shots to stronger models and lightweight tasks to lighter models while keeping thinking effort at 'max'.",
    {
      ...projectInput,
      tasks: z
        .array(
          z.object({
            taskId: z.string().min(1).max(64).optional(),
            role: WorkerRoleSchema,
            brief: z.string().trim().min(1),
            shotId: ShotIdSchema.optional(),
            executorId: z.string().min(1).optional(),
            fallbackExecutorId: z.string().min(1).nullable().optional(),
            model: z.string().min(1).optional(),
            effort: ExecutorEffortSchema.optional(),
            skills: z.array(z.string().min(1)).optional(),
            mcps: z.array(z.string().min(1)).optional(),
            timeoutSec: z.number().int().min(10).max(900).optional(),
          }),
        )
        .min(1)
        .max(12),
      maxConcurrency: z.number().int().min(1).max(12).optional(),
      dryRun: z.boolean().optional(),
    },
    (input) => {
      assertScopeAccess(ctx, input.projectId);
      for (const t of input.tasks) {
        assertScopeAccess(ctx, input.projectId, t.shotId);
      }
      return handlers?.dispatchWorkers
        ? handlers.dispatchWorkers(input)
        : unavailable("dispatch_workers", "orchestrator");
    },
  );
  register(
    "dispatch_pipeline",
    "OPTIONAL: Dispatch configured pluggable worker pipeline (requires workers.enabled=true in videocreator.plugins.json). Supports real-time per-role orchestration overrides selecting executorId, skills, and companion MCPs from the configured resource pools.",
    {
      ...projectInput,
      brief: z.string().trim().min(1),
      orchestration: DynamicOrchestrationSchema.optional(),
      skipDirector: z.boolean().optional(),
      skipRender: z.boolean().optional(),
      renderScale: scaleSchema.optional(),
    },
    (input) => {
      assertScopeAccess(ctx, input.projectId);
      return handlers?.dispatchPipeline
        ? handlers.dispatchPipeline({
            ...input,
            triggeredBy: "external_brain",
          })
        : unavailable("dispatch_pipeline", "orchestrator");
    },
  );
  register(
    "rerun_shot",
    "OPTIONAL: Dispatch a configured pluggable worker to revise and rerun a single shot, with optional real-time selection of executorId, skills, and companion MCPs from the configured resource pools.",
    {
      ...shotInput,
      instruction: z.string().trim().min(1),
      executorId: z.string().min(1).optional(),
      fallbackExecutorId: z.string().min(1).nullable().optional(),
      model: z.string().min(1).optional(),
      effort: ExecutorEffortSchema.optional(),
      skills: z.array(z.string().min(1)).optional(),
      mcps: z.array(z.string().min(1)).optional(),
      timeoutSec: z.number().int().min(10).max(900).optional(),
      skipRender: z.boolean().optional(),
      renderScale: scaleSchema.optional(),
    },
    (input) => {
      assertScopeAccess(ctx, input.projectId, input.shotId);
      const hasOverride =
        input.executorId !== undefined ||
        input.fallbackExecutorId !== undefined ||
        input.model !== undefined ||
        input.effort !== undefined ||
        input.skills !== undefined ||
        input.mcps !== undefined ||
        input.timeoutSec !== undefined;
      return handlers?.rerunShot
        ? handlers.rerunShot({
            projectId: input.projectId,
            shotId: input.shotId,
            instruction: input.instruction,
            override: hasOverride
              ? {
                  executorId: input.executorId,
                  fallbackExecutorId: input.fallbackExecutorId,
                  model: input.model,
                  effort: input.effort,
                  skills: input.skills,
                  mcps: input.mcps,
                  timeoutSec: input.timeoutSec,
                }
              : undefined,
            skipRender: input.skipRender,
            renderScale: input.renderScale,
          })
        : unavailable("rerun_shot", "orchestrator");
    },
  );
  register(
    "get_run_status",
    "Read the state of an optional worker pipeline run by ID.",
    {
      runId: z.string().regex(/^[a-z0-9_-]+$/i),
    },
    async ({ runId }) => {
      if (!handlers?.getRunStatus) return unavailable("get_run_status", "orchestrator");
      assertScopeAccess(ctx, boundProjectId);
      const status = await handlers.getRunStatus(runId);
      if (boundProjectId !== undefined) {
        const projectId = z.object({ projectId: ProjectIdSchema }).safeParse(status);
        assertScopeAccess(ctx, projectId.success ? projectId.data.projectId : undefined);
      }
      return status;
    },
  );

  const resourceLoaders: Record<string, () => unknown> = {
    templates: () => TEMPLATE_PRESETS,
    components: () => COMPONENT_CATALOG,
    primitives: () => ANIMATION_PRIMITIVES_CATALOG,
    skills: () => {
      const snapshot = getRegistry();
      const probeById = new Map(
        snapshot.probes.filter((p) => p.category === "skills").map((p) => [p.id, p]),
      );
      return {
        schemaVersion: 1,
        skills: snapshot.config.skills.map((skill) => ({
          id: skill.id,
          name: skill.name,
          enabled: skill.enabled,
          available: probeById.get(skill.id)?.available ?? false,
          source: skill.source,
          tags: skill.tags,
          description: skill.description,
        })),
      };
    },
    "asset-packs": () => {
      const snapshot = getRegistry();
      const probeById = new Map(
        snapshot.probes.filter((p) => p.category === "assetPacks").map((p) => [p.id, p]),
      );
      return {
        schemaVersion: 1,
        assetPacks: snapshot.config.assetPacks.map((pack) => ({
          ...pack,
          probe: probeById.get(pack.id),
        })),
        inventory: presetInventory(repoRoot, { assetPacks: snapshot.config.assetPacks }),
      };
    },
    "production-presets": () =>
      presetInventory(repoRoot, { assetPacks: getRegistry().config.assetPacks }),
    ...Object.fromEntries(
      presetSources.map((source) => [
        `${source}-presets`,
        () => ({
          schemaVersion: 1,
          source,
          assets: loadPresets(repoRoot, source, { assetPacks: getRegistry().config.assetPacks }),
        }),
      ]),
    ),
    "resource-library": () => readResourceLibraryCatalog(repoRoot, getRegistry().config.assetPacks),
    policy: () => ({ role, allowedTools: ROLE_TOOL_ALLOWLIST[role], boundProjectId, boundShotId }),
  };
  if (
    role === "external_brain" &&
    (effectiveToolset === "full" || effectiveToolset === "control")
  ) {
    registerPlatformControlTools(server, platform, {
      registerResources: true,
      onToolRegistered: (name) => registeredTools.push(name),
    });
  }

  for (const [name, loadData] of Object.entries(resourceLoaders)) {
    const uri = `videocreator://${name}`;
    const mimeType = "application/json";
    server.registerResource(name, uri, { mimeType }, (requestedUri) => ({
      contents: [{ uri: requestedUri.href, mimeType, text: jsonText(loadData()) }],
    }));
  }

  return { server, registeredTools, workspace, renderer, qcVerifier, reportBuilder, platform };
}
