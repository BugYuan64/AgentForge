import fs from "node:fs";
import path from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult, ImageContent } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import {
  buildMcpErrorResult,
  type PlatformToolSet,
  type TaskScopeContext,
} from "../../platform/mcp/index.js";
import type { PlatformRuntime } from "../../platform/orchestration/index.js";
import type { WorkerJobStatus } from "../../platform/workers/index.js";
import {
  type AgentRole,
  allImageProviders,
  type DirectorMode,
  DOMAIN_TOOL_POOLS,
  type DynamicOrchestration,
  type DynamicRoleOverride,
  type ExecutorEffort,
  ProjectIdSchema,
  type ProjectState,
  ResourceEnableApprovalError,
  ShotIdSchema,
  VideoCodecSchema,
  type WorkerRole,
} from "../../video/contracts/index.js";
import { resolveContainedPath } from "../../video/core/paths.js";
import {
  loadOrCreatePluginRegistry,
  type PluginRegistrySnapshot,
} from "../../video/core/pluginRegistry.js";
import type { QcVerifier } from "../../video/core/qc.js";
import type { VideoRenderer } from "../../video/core/renderer.js";
import type { ReportBuilder } from "../../video/core/report.js";
import type { VideoWorkspace } from "../../video/core/workspace.js";
import {
  assertScopeAccess,
  DIRECT_TOOLS,
  isToolAllowedForSession,
  type McpScopeContext,
  type McpToolName,
  ScopeViolationError,
} from "../../video/mcp/policy.js";

export interface WorkerRunTaskInput {
  taskId?: string;
  role: WorkerRole;
  brief: string;
  shotId?: string;
  directorMode?: DirectorMode;
  executorId?: string;
  fallbackExecutorId?: string | null;
  model?: string;
  effort?: ExecutorEffort;
  skills?: string[];
  mcps?: string[];
  attachments?: string[];
  includeVideoCreatorMcp?: boolean;
  autoApply?: boolean;
  timeoutSec?: number;
  idleTimeoutSec?: number;
}

export interface WorkerRunInput {
  action: "probe" | "start" | "batch" | "status" | "wait" | "cancel";
  projectId?: string;
  role?: WorkerRole;
  brief?: string;
  shotId?: string;
  directorMode?: DirectorMode;
  executorId?: string;
  fallbackExecutorId?: string | null;
  model?: string;
  effort?: ExecutorEffort;
  skills?: string[];
  mcps?: string[];
  attachments?: string[];
  includeVideoCreatorMcp?: boolean;
  autoApply?: boolean;
  timeoutSec?: number;
  idleTimeoutSec?: number;
  async?: boolean;
  dryRun?: boolean;
  tasks?: WorkerRunTaskInput[];
  maxConcurrency?: number;
  jobId?: string;
  jobIds?: string[];
  batchId?: string;
  statusFilter?: WorkerJobStatus;
  limit?: number;
  timeoutMs?: number;
  targets?: string[];
  compact?: boolean;
}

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
    detectAgents?: (options?: { detail?: "summary" | "full" }) => unknown;
    workerRun?: (input: WorkerRunInput) => Promise<unknown> | unknown;
    dispatchWorker?: (input: {
      projectId: string;
      role: WorkerRole;
      brief: string;
      shotId?: string;
      directorMode?: DirectorMode;
      executorId?: string;
      fallbackExecutorId?: string | null;
      model?: string;
      effort?: ExecutorEffort;
      skills?: string[];
      mcps?: string[];
      attachments?: string[];
      includeVideoCreatorMcp?: boolean;
      autoApply?: boolean;
      timeoutSec?: number;
      idleTimeoutSec?: number;
      dryRun?: boolean;
      compact?: boolean;
    }) => Promise<unknown>;
    dispatchWorkers?: (input: {
      projectId: string;
      tasks: WorkerRunTaskInput[];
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

export const fpsSchema = z.number().int().min(15).max(60);
export const scaleSchema = z.number().positive().max(16);
export const propsSchema = z.record(z.string(), z.unknown());
export const renderOptions = {
  force: z.boolean().optional(),
  scale: scaleSchema.optional(),
  ensureAudioTrack: z.boolean().optional(),
  codec: VideoCodecSchema.optional(),
  normalizeLoudness: z.boolean().optional(),
  lutId: z.string().min(1).max(120).optional(),
  segmented: z.union([z.boolean(), z.literal("auto")]).optional(),
  async: z.boolean().optional(),
};
export const captureWaitSchema = z.number().min(0).max(10_000);
export const captureActionSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("click"), selector: z.string().min(1) }),
  z.object({ type: z.literal("fill"), selector: z.string().min(1), text: z.string() }),
  z.object({ type: z.literal("wait"), ms: captureWaitSchema.optional() }),
]);
const maxImageBytes = 6 * 1024 * 1024;
export const maxSkillBytes = 256 * 1024;

export const VIDEO_CREATOR_MCP_INSTRUCTIONS = [
  "VideoCreator is a headless, protocol-driven multi-domain creative orchestration platform for external AI Agents covering four tracks:",
  "1. 3D Modeling, Material Assembly & Studio Stills: pair external 3D companions (sculta-mcp / blender-3d) with local models, PBR materials, HDRIs, render_blender_preset, modeling.generate_glb, and model_3d_showcase WebGL shots.",
  "2. Precision & Diffusion Imaging: use compile_prompt_blueprint (Track A static_visual / Track B cinematic_motion), render_image_template (exact auto-fit typography), render_shader(output='image'), capture_ui_page, style-anchors (import_reference + compare_with_reference), and optional generate_reference providers with role-isolated referenceImages.",
  "3. Programmatic Video, Web Recording & Audio: author projects with templates, 8 components, apply_shot_preset (TSX recipes), sandboxed write_custom_shot / write_shared_module, render_manim_scene, record_web_scene, sync_audio_timeline, LUT grading, and -14 LUFS loudness normalization.",
  "4. Interactive Games (Multi-Engine Pool): inspect platform_capabilities({ workspaceKind: 'game', includeWorkflowNodes: true }) -> gameEngines (primary game_engine entries separated from game_engine_addon dependencies). Confirm the single enabled engine for the workspace (currently godot4 -> game.godot.* independent resource sets), ingest immutable GLB models, and verify headless, graphical (unavailable on display failure vs failed on script error), and exact-template export boundaries.",
  "",
  "Dual Creation Modes (direct_generate vs guided_debug) & Extensible Workflow Nodes:",
  "- If the user did not specify creationMode on a new creative kickoff (outside localized tweaks/bugfixes), ask first whether to run 'direct_generate' (autonomously choose optimal enabled resources/proposals and execute end-to-end through QC) or 'guided_debug' (plan from WorkflowNodeRegistry via videocreator://workflow-nodes and pause at every controllable decision gate—even when only one enabled resource exists—presenting concrete options and resolving each gate via plan_manage({ action: 'resolve_gate' })).",
  "- Workflow nodes are extensible via WorkflowNodeRegistry and local videocreator.workflows.local.json (managed via plan_manage({ action: 'list_workflow_nodes' | 'configure_workflow_nodes' }) with Option B approval lock on node enabled changes).",
  "",
  "Dual-Speed Control Surface:",
  "- Direct Speed (direct tools): fast single-step authoring/rendering; when linked to a CreationProject, direct outputs also register as immutable CAS artifacts and bump project revision.",
  "- Planned Multi-Domain DAG Orchestration (control tools): use platform_capabilities, creation_project, plan_manage, run_control, artifact_manage, and patch_submit (plus videocreator://platform-capabilities and videocreator://plan-templates) for multi-step, parallel, or cross-domain workflows with SQLite resource claims, replanning, and immutable CAS artifact handoffs.",
  "",
  "Strict Resource Enablement Governance:",
  "- Resource pools are organized by functional domain, with MCP transport embedded in the relevant pool. Use only resources with enabled=true. Ask the user for explicit confirmation before changing any enabled flag, then pass userApprovedEnableToggle=true and an approvalNote citing the authorization to configure_plugins.",
  "",
  "Scene-Reference-First -> Code-Animated Video Workflow:",
  "- For visual narrative, promo, poster, and cultural videos, lock a project-level style/identity reference and per-scene reference images using only enabled imageProviders. Review whole-film visual consistency with render_reference_sheet before writing TSX.",
  "- Animate each scene via plate_animated (promote_reference_to_asset, then Remotion parallax, light, particles, and subtitles) or reference_guided_code (verify pixel alignment with compare_with_reference). If all enabled image providers fail, pause and ask the user how to proceed. Never silently mix AI plates with flat SVG scenes.",
  "",
  "Recommended session workflow:",
  "- Start with get_server_info, get_plugin_registry (summary default), platform_capabilities, and targeted preflight_check({ targets }) to verify candidate workers, companion MCPs, and media tools in ~1-2s.",
  "- Read built-in skills directly over MCP with read_skill({ skillId: 'videocreator-platform' }) and load progressive references on demand via read_skill({ skillId, relativePath }) or browse videocreator://skills before authoring.",
  "- Delegate isolated parallel work through worker_run (persisted async jobs, Codex -p vc-worker Zero-MCP default, controlled context snapshot, tsconfig.worker.json, file-based output/* delivery, and unified audit).",
  "- Creation Ideation & Thematic World Lens: in guided_debug (or whenever exploring options before lock-in), produce at least 3 stylistically and structurally distinct proposals specifying thematicLens, visualWorld, and authoringMode plus 1–3 concise clarifying questions (whether authored by the external Brain or via worker_run role='director', directorMode='ideation'). In direct_generate, autonomously select the strongest route strictly within enabled resources and deliver after full QC. Always follow Concept-First, Library-Second: never collapse original cultural/narrative worlds into SaaS cards—use storyboard.themeOverrides, StyleBible, gradient serif subtitles (emphasisGradients + fontFamily='serif'), volumetric/parallax primitives, or hybrid AI+code layering.",
  "- Discover assets via videocreator://production-presets, videocreator://asset-packs, and search_resource_library (bilingual tokenized weighted search, viewMode='craft_only' for pure craft inspiration without template lock-in, includeSource=true for L2 README/source craft breakdowns, includePreview=true for real PNG image blocks). Validate custom/built-in packs with validate_resource_pack.",
  "- Iterate visually in seconds with validate_storyboard (returns non-blocking directorAdvisories), render_storyboard_preview_sheet (whole-film contact sheet), and render_shot_still before running render_final (per-shot segment cache auto-enables on ≥120 frames; set showProgressBar=false for duration-shift-resilient segment caching; use write_custom_shots_batch for shared-program TSX validation; sync_audio_timeline supports generateCaptions=true, generateSubtitleCues=true, edge-tts, cloud TTS, and optional offline kokoro-local).",
  "- Acceptance rule: NEVER claim a video, model, or game check passed without running automatic verification (e.g. verify_qc({ sampleMode: 'per_shot' }) + get_keyframes contact sheet for video, modeling.glb_verify for 3D, or honest Godot checks) and inspecting evidence.",
  "- After completion, reclaim build artifacts safely with build_report({ projectId, cleanupBuild: true }), cleanup_project_build, or clear_cache.",
].join("\n");

export function summarizePluginRegistry(snapshot: PluginRegistrySnapshot) {
  const { config } = snapshot;
  const imageProviders = allImageProviders(config);
  const probeStatus = (category: string, resource: { id: string; enabled: boolean }) =>
    resource.enabled
      ? (snapshot.probes.find((p) => p.category === category && p.id === resource.id)?.status ??
        "unknown")
      : "disabled";
  const disabledResources: { category: string; id: string }[] = [];
  const resourcePools = {
    brains: config.brains,
    imageProviders,
    ...Object.fromEntries(DOMAIN_TOOL_POOLS.map((pool) => [pool, config[pool]])),
    engines: config.engines,
    skills: config.skills,
    assetPacks: config.assetPacks,
    workers: [
      { id: "orchestration", enabled: config.workers.enabled },
      ...Object.entries(config.workers.executors).map(([id, executor]) => ({
        id,
        enabled: executor.enabled,
      })),
    ],
  } satisfies Record<string, readonly { id: string; enabled: boolean }[]>;
  for (const [category, resources] of Object.entries(resourcePools)) {
    for (const resource of resources) {
      if (resource.enabled === false) disabledResources.push({ category, id: resource.id });
    }
  }
  return {
    mode: config.mode,
    schemaVersion: config.schemaVersion,
    configPath: snapshot.configPath,
    localOverridePath: snapshot.localOverridePath,
    hasLocalOverride: snapshot.hasLocalOverride,
    effectiveWritePath: snapshot.effectiveWritePath,
    workersEnabled: config.workers.enabled,
    workerRuntimes: snapshot.workerRuntimes,
    modelRoutingAdvisory: snapshot.modelRoutingAdvisory,
    imageProviders: imageProviders.map((p) => ({
      id: p.id,
      enabled: p.enabled,
      isDefault: p.isDefault,
      kind: p.kind,
      transport: p.transport,
      status: probeStatus("imageProviders", p),
    })),
    modelingTools: config.modelingTools.map((t) => ({
      id: t.id,
      enabled: t.enabled,
      category: t.category,
      transport: t.transport,
      status: probeStatus("modelingTools", t),
    })),
    browserCapture: config.browserCapture.map((t) => ({
      id: t.id,
      enabled: t.enabled,
      category: t.category,
      transport: t.transport,
      status: probeStatus("browserCapture", t),
    })),
    audioTools: config.audioTools.map((t) => ({
      id: t.id,
      enabled: t.enabled,
      category: t.category,
      status: probeStatus("audioTools", t),
    })),
    mediaTools: config.mediaTools.map((t) => ({
      id: t.id,
      enabled: t.enabled,
      required: t.required,
      category: t.category,
      status: probeStatus("mediaTools", t),
    })),
    gameTools: config.gameTools.map((t) => ({
      id: t.id,
      enabled: t.enabled,
      category: t.category,
      ...(t.engineId ? { engineId: t.engineId } : {}),
      ...(t.parentToolId ? { parentToolId: t.parentToolId } : {}),
      status: probeStatus("gameTools", t),
    })),
    gameEngines: {
      engineSelectionPolicy: "single_engine_per_workspace_confirm_with_user",
      engines: config.gameTools
        .filter((t) => t.category === "game_engine")
        .map((engine) => ({
          engineId: engine.engineId ?? engine.id,
          toolId: engine.id,
          name: engine.name,
          enabled: engine.enabled,
          status: probeStatus("gameTools", engine),
          addonToolIds: config.gameTools
            .filter((addon) => addon.parentToolId === engine.id)
            .map((addon) => addon.id),
        })),
    },
    engines: config.engines.map((engine) => ({
      id: engine.id,
      enabled: engine.enabled,
      kind: engine.kind,
      status: probeStatus("engines", engine),
    })),
    assetPacks: config.assetPacks.map((p) => ({
      id: p.id,
      enabled: p.enabled,
      priority: p.priority,
      categories: p.categories,
    })),
    enabledSkillCount: config.skills.filter((s) => s.enabled).length,
    totalSkillCount: config.skills.length,
    disabledResources,
    approvalHint: "Do NOT toggle any disabled resource without explicit user instruction.",
    detailHint: "Pass detail='full' for raw plugin config and detailed probe entries.",
  };
}

export function jsonText(result: unknown): string {
  return JSON.stringify(result ?? null, null, 2);
}

export function unavailable(tool: McpToolName, service: "orchestrator" | "discovery") {
  return {
    ok: false,
    code: "handler_unavailable",
    tool,
    message: `The optional ${service} plugin is unavailable or disabled in videocreator.plugins.json.`,
  };
}

export function projectShotView(project: ProjectState, shotId: string) {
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

export function readImageFile(filename: string): ImageContent | undefined {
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

export function readContainedImage(
  projectDir: string,
  relativePath: string,
): ImageContent | undefined {
  return readImageFile(resolveContainedPath(projectDir, relativePath));
}

export interface HostMcpContext {
  server: McpServer;
  role: AgentRole;
  effectiveToolset: PlatformToolSet;
  ctx: McpScopeContext;
  boundProjectId?: string;
  boundShotId?: string;
  dataRoot: string;
  repoRoot: string;
  pluginsConfigPath?: string;
  handlers?: VideoMcpServerOptions["handlers"];
  workspace: VideoWorkspace;
  renderer: VideoRenderer;
  qcVerifier: QcVerifier;
  reportBuilder: ReportBuilder;
  platform: PlatformRuntime;
  registeredTools: McpToolName[];
  serverVersion: string;
  startedAt: string;
  startSourceFingerprint: string;
  computeSourceFingerprint: () => string;
  getRegistry: () => PluginRegistrySnapshot;
  getRegistryConfig: () => PluginRegistrySnapshot;
  trackDirectArtifact: (
    videoProjectId: string,
    absolutePath: string | undefined,
    kind: string,
    metadata?: Record<string, unknown>,
  ) => void;
  register: <Shape extends z.ZodRawShape, Output>(
    name: McpToolName,
    description: string,
    shape: Shape,
    invoke: (input: z.output<z.ZodObject<Shape>>) => Output,
    toResult?: (output: Awaited<Output>) => CallToolResult,
  ) => void;
  assertShotMutationAccess: (projectId: string, shotId: string) => void;
  projectInput: typeof projectInput;
  shotInput: typeof shotInput;
}

const projectInput = { projectId: ProjectIdSchema };
const shotInput = { ...projectInput, shotId: ShotIdSchema };

// Keep the legacy listTools order even when related tools live in separate modules.
const directRegistrationOrder = DIRECT_TOOLS.filter((name) => name !== "apply_shot_preset");
const legacyDirectRegistrationOrder: McpToolName[] = directRegistrationOrder.flatMap<McpToolName>(
  (name) => (name === "render_manim_scene" ? [name, "apply_shot_preset"] : [name]),
);

type DirectToolContext = Pick<
  HostMcpContext,
  | "getRegistry"
  | "getRegistryConfig"
  | "trackDirectArtifact"
  | "register"
  | "assertShotMutationAccess"
  | "projectInput"
  | "shotInput"
>;

export function createHostMcpContext(
  base: Omit<HostMcpContext, keyof DirectToolContext>,
): HostMcpContext & { registerDirectTools: () => void } {
  const {
    server,
    role,
    effectiveToolset,
    ctx,
    boundProjectId,
    boundShotId,
    repoRoot,
    pluginsConfigPath,
    platform,
    registeredTools,
  } = base;
  const pendingRegistrations = new Map<McpToolName, () => void>();
  const getRegistry = () => loadOrCreatePluginRegistry(repoRoot, pluginsConfigPath);
  const getRegistryConfig = () =>
    loadOrCreatePluginRegistry(repoRoot, pluginsConfigPath, { skipProbes: true });
  // Sync configured toolchain paths (ffmpeg / ffprobe / chromium / tts) on server init without blocking on full probes.
  try {
    getRegistryConfig();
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
    if (pendingRegistrations.has(name)) throw new Error(`Duplicate direct tool '${name}'`);
    pendingRegistrations.set(name, () => {
      const inputSchema = z.object(shape);
      server.registerTool(name, { description, inputSchema }, async (input) => {
        try {
          const output = await invoke(input);
          return toResult
            ? toResult(output)
            : { content: [{ type: "text", text: jsonText(output) }] };
        } catch (error) {
          if (error instanceof ResourceEnableApprovalError) {
            return {
              isError: true,
              content: [
                {
                  type: "text",
                  text: jsonText({
                    ok: false,
                    code: error.code,
                    tool: name,
                    message: error.message,
                    details: { pendingApproval: error.pendingApproval },
                  }),
                },
              ],
            };
          }
          return buildMcpErrorResult(error, name);
        }
      });
      registeredTools.push(name);
    });
  }

  function assertShotMutationAccess(projectId: string, shotId: string): void {
    assertScopeAccess(ctx, projectId, shotId);
    if (role === "shot_coder" && (boundProjectId === undefined || boundShotId === undefined)) {
      throw new ScopeViolationError(
        "The shot_coder role requires a bound project and shot to write or render custom shots.",
      );
    }
  }

  return {
    ...base,
    getRegistry,
    getRegistryConfig,
    trackDirectArtifact,
    register,
    assertShotMutationAccess,
    projectInput,
    shotInput,
    registerDirectTools: () => {
      for (const name of legacyDirectRegistrationOrder) pendingRegistrations.get(name)?.();
      pendingRegistrations.clear();
    },
  };
}
