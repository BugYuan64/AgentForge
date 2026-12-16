import type { z } from "zod";
import type {
  AdapterEnvironmentProbe,
  Artifact,
  CapabilityDeclaration,
  CheckResult,
  CoordinatorLease,
  CreationProject,
  CreationProjectSchema,
  ExecutorLease,
  Plan,
  PlanRevision,
  PlanTaskRecord,
  PlanTaskView,
  PlanTemplate,
  PlatformEvent,
  ResourceClaim,
  TaskAttempt,
} from "../../platform/contracts/index.js";
import {
  type AssetRecord,
  type ComponentCatalogItem,
  type DetectedAgent,
  type ModelRoutingAdvisory,
  type PipelineRunState,
  type PluginProbeItem,
  type PluginRegistryConfig,
  type ProjectLock,
  type ProjectState,
  type QcReport,
  type QcShowResult,
  type ReferenceArtifact,
  type ReferenceDelegation,
  type ReferenceRole,
  type RenderArtifactRecord,
  type ResolvedWorkerRuntime,
  type ReviewReportPackage,
  type Shot,
  type Storyboard,
  type StreamEvent,
  StreamEventSchema,
  type TemplatePreset,
  type ThemeId,
  type VisualComparisonReport,
  type VisualReviewReport,
} from "../../video/contracts/index.js";
import type { syncAudioTimeline } from "../../video/core/audio.js";
import type { BatchRenderSummary } from "../../video/core/batch.js";
import type {
  CleanupProjectBuildOptions,
  CleanupReport,
  ClearCacheOptions,
} from "../../video/core/cleanup.js";
import type { EnvDoctorReport } from "../../video/core/envCheck.js";
import type { CreateProjectOptions } from "../../video/core/interfaces.js";
import type { PluginSaveTarget } from "../../video/core/pluginRegistry.js";
import type {
  LibraryImportOptions,
  PresetSource,
  presetInventory,
  searchPresets,
} from "../../video/core/presetCatalog.js";
import type { RenderOptions, VideoRenderer } from "../../video/core/renderer.js";
import type { batchInputSchema, rerunTrackedShot } from "../../video/orchestration/trackedRuns.js";

export interface PlatformCapabilitiesResponse {
  adapters: AdapterEnvironmentProbe[];
  capabilities: CapabilityDeclaration[];
  checkers: string[];
  workspaceKinds: CreationProject["workspaceKinds"];
  claims: ResourceClaim[];
  executorLeases: ExecutorLease[];
  coordinatorLease?: CoordinatorLease;
}

export interface PlatformProjectsResponse {
  projects: CreationProject[];
}

export interface PlatformProjectResponse {
  project: CreationProject;
}

export interface PlatformPlanView {
  plan: Plan;
  revisions: PlanRevision[];
  tasks: PlanTaskView[];
  attempts: TaskAttempt[];
}

export interface PlatformProjectDetailResponse extends PlatformProjectResponse {
  plans: PlatformPlanView[];
  artifacts: Artifact[];
  checks: CheckResult[];
  claims: ResourceClaim[];
  events: PlatformEvent[];
}

export interface PlatformPlanDetailResponse extends PlatformPlanView {
  checks: CheckResult[];
  artifacts: Artifact[];
  claims: ResourceClaim[];
}

interface PlatformTick {
  launchedAttemptIds: string[];
  activeCount: number;
  skipped: Array<{ planId: string; taskId: string; reason: string }>;
}

export interface PlatformPlanResponse {
  plan: Plan;
}

export type PlatformStartPlanResponse =
  | (PlatformPlanResponse & { tick: PlatformTick })
  | Pick<PlatformPlanDetailResponse, "plan" | "tasks" | "artifacts" | "checks">;

export interface PlatformCancelTaskResponse {
  task: PlanTaskRecord;
  abortedInFlight: boolean;
}

export interface PlatformRetryTaskResponse {
  task: PlanTaskView;
  tick?: PlatformTick;
}

export interface PlatformArtifactDecisionResponse {
  artifact: Artifact;
  project?: CreationProject;
}

export interface PlatformTemplatesResponse {
  templates: PlanTemplate[];
}

export interface PlatformSaveTemplateResponse {
  template: PlanTemplate;
}

type CreationProjectInput = z.input<typeof CreationProjectSchema>;
export type PlatformCreateProjectInput = Pick<
  CreationProjectInput,
  "name" | "goal" | "deliverables"
> &
  Partial<Pick<CreationProjectInput, "id" | "workspaceKinds">>;

export interface PlatformArtifactDecisionInput {
  decision: "accept" | "reject";
  deliverableId?: string;
  expectedPlanRevision?: number;
  note?: string;
}

export interface PlatformSaveTemplateInput {
  planId: string;
  id?: string;
  name: string;
  description?: string;
  tags?: string[];
}

export interface ProjectDetail {
  project: ProjectState;
  assetDataUris: Record<string, string>;
  qc: QcShowResult | null;
  report: ReviewReportPackage;
  reviews: VisualReviewReport[];
  runs: PipelineRunState[];
  lock: ProjectLock | null;
}

export interface PluginRegistryDetail {
  config: PluginRegistryConfig;
  configPath: string;
  localOverridePath?: string;
  hasLocalOverride?: boolean;
  effectiveWritePath?: string;
  probes: PluginProbeItem[];
  workerRuntimes?: ResolvedWorkerRuntime[];
  modelRoutingAdvisory?: ModelRoutingAdvisory;
  detectedAgents: DetectedAgent[];
}

export interface GenerateReferenceInput {
  shotId: string;
  prompt: string;
  negativePrompt?: string;
  providerId?: string;
  role?: ReferenceRole;
  mediaKind?: "image" | "video";
  model?: string;
  seed?: number;
  notes?: string;
  promoteToAsset?: boolean;
  assetId?: string;
  bindToShotProp?: string;
}

export interface ImportReferenceInput {
  shotId: string;
  sourcePath: string;
  providerId?: string;
  role?: ReferenceRole;
  prompt?: string;
  notes?: string;
  promoteToAsset?: boolean;
  assetId?: string;
  bindToShotProp?: string;
}

export interface ResourceLibraryItem {
  rank: number;
  id: string;
  category: string;
  title: string;
  creator: string;
  modelOrigin: string;
  license: string;
  commercialSafe: boolean;
  priorityScore: number;
  recommendedUse: string;
  entryPoint: string;
  previewImage?: string;
  relativeDir: string;
  packId?: string;
  packName?: string;
  installed?: boolean;
  glbFiles: string[];
  svgFiles: string[];
  notes?: string;
}

export type { PresetSource };
export type PresetSearchResponse = ReturnType<typeof searchPresets>;
export type PresetSearchItem = PresetSearchResponse["items"][number];

export interface PresetCatalogsResponse {
  hdri: Array<{ id: string; name: string; relativePath: string; useCases: string[] }>;
  audio: Array<{
    id: string;
    category: string;
    relativePath: string;
    durationSec: number;
    bpm?: number;
    loopable?: boolean;
    useCases: string[];
  }>;
  inventory: ReturnType<typeof presetInventory>;
}

type ProjectResult = { project: ProjectState };
type ReferenceResult = ProjectResult & { reference: ReferenceArtifact };
export type GenerateReferenceResponse =
  | (ReferenceResult & {
      status: "completed";
      path: "external_mcp" | "external_cli" | "external_http";
      providerId: string;
      asset?: AssetRecord;
      boundShotProp?: string;
    })
  | ReferenceDelegation;
type StillResult = { artifact: RenderArtifactRecord; absolutePath: string };

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function request<T>(
  path: string,
  options: { method?: string; body?: unknown; signal?: AbortSignal } = {},
): Promise<T> {
  const { method, body, signal } = options;
  const response = await fetch(`/api${path}`, {
    method,
    signal,
    cache: "no-store",
    headers: body === undefined ? undefined : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await response.json().catch(() => undefined);
  if (!response.ok) {
    throw new ApiError(response.status, data?.error ?? response.statusText);
  }
  if (data === undefined) throw new ApiError(response.status, "服务器未返回有效的 JSON。");
  return data as T;
}

const projectPath = (id: string) => `/projects/${encodeURIComponent(id)}`;
const platformPlanPath = (id: string) => `/platform/plans/${encodeURIComponent(id)}`;
const platformTaskPath = (planId: string, taskId: string) =>
  `${platformPlanPath(planId)}/tasks/${encodeURIComponent(taskId)}`;
const post = <T>(path: string, body: unknown) => request<T>(path, { method: "POST", body });
const put = <T>(path: string, body: unknown) => request<T>(path, { method: "PUT", body });

type RenderResult = Awaited<ReturnType<VideoRenderer["renderFinal"]>>;
export type BatchInput = z.input<typeof batchInputSchema>;
export type { BatchRenderSummary };

export const api = {
  platformCapabilities: (signal?: AbortSignal) =>
    request<PlatformCapabilitiesResponse>("/platform/capabilities", { signal }),
  platformProjects: (signal?: AbortSignal) =>
    request<PlatformProjectsResponse>("/platform/projects", { signal }),
  platformProjectDetail: (projectId: string, signal?: AbortSignal) =>
    request<PlatformProjectDetailResponse>(`/platform${projectPath(projectId)}`, { signal }),
  platformCreateProject: (body: PlatformCreateProjectInput) =>
    post<PlatformProjectResponse>("/platform/projects", body),
  platformPlanDetail: (planId: string, signal?: AbortSignal) =>
    request<PlatformPlanDetailResponse>(platformPlanPath(planId), { signal }),
  platformStartPlan: (
    planId: string,
    body: { runUntilSettled?: boolean; timeoutMs?: number } = {},
  ) => post<PlatformStartPlanResponse>(`${platformPlanPath(planId)}/start`, body),
  platformCancelPlan: (planId: string, reason?: string) =>
    post<PlatformPlanResponse>(`${platformPlanPath(planId)}/cancel`, { reason }),
  platformCancelTask: (planId: string, taskId: string, reason?: string) =>
    post<PlatformCancelTaskResponse>(`${platformTaskPath(planId, taskId)}/cancel`, { reason }),
  platformRetryTask: (planId: string, taskId: string, reason?: string) =>
    post<PlatformRetryTaskResponse>(`${platformTaskPath(planId, taskId)}/retry`, { reason }),
  platformArtifactDecision: (artifactId: string, body: PlatformArtifactDecisionInput) =>
    post<PlatformArtifactDecisionResponse>(
      `/platform/artifacts/${encodeURIComponent(artifactId)}/decision`,
      body,
    ),
  platformTemplates: () => request<PlatformTemplatesResponse>("/platform/templates"),
  platformSaveTemplate: (body: PlatformSaveTemplateInput) =>
    post<PlatformSaveTemplateResponse>("/platform/templates", body),
  health: () =>
    request<{
      ok: boolean;
      envDoctor: EnvDoctorReport;
      mode: "headless_pluggable";
      hasBuiltinBrain: false;
    }>("/health"),
  catalog: () =>
    request<{
      templates: TemplatePreset[];
      components: ComponentCatalogItem[];
      themes: ThemeId[];
      animationPrimitives: Array<{
        name: string;
        kind: "hook" | "component";
        summary: string;
        propsHint: string;
      }>;
    }>("/catalog"),
  searchLibrary: (
    params?: {
      category?: string;
      q?: string;
      commercialSafeOnly?: boolean;
      hasGlb?: boolean;
      limit?: number;
    },
    signal?: AbortSignal,
  ) => {
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(params ?? {})) {
      if (value !== undefined) query.set(key, String(value));
    }
    return request<{ totalProjects: number; matchedCount: number; items: ResourceLibraryItem[] }>(
      query.size ? `/library?${query}` : "/library",
      { signal },
    );
  },
  presets: () => request<PresetCatalogsResponse>("/presets"),
  searchPresets: (
    params: {
      source: PresetSource | "all";
      query?: string;
      packId?: string;
      commercialSafeOnly?: boolean;
      limit?: number;
      offset?: number;
    },
    signal?: AbortSignal,
  ) => {
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined) query.set(key, String(value));
    }
    return request<PresetSearchResponse>(`/presets?${query}`, { signal });
  },
  plugins: () => request<PluginRegistryDetail>("/plugins"),
  savePlugins: (config: PluginRegistryConfig, target?: PluginSaveTarget) =>
    put<PluginRegistryDetail>("/plugins", { config, ...(target ? { target } : {}) }),
  probePlugins: () => post<PluginRegistryDetail>("/plugins/probe", {}),
  clearCache: (options: ClearCacheOptions = {}) => post<CleanupReport>("/cache/clear", options),
  projects: () => request<{ projects: ProjectState[] }>("/projects"),
  project: (id: string, signal?: AbortSignal) =>
    request<ProjectDetail>(projectPath(id), { signal }),
  createProject: (input: CreateProjectOptions) => post<ProjectResult>("/projects", input),
  saveStoryboard: (id: string, storyboard: Storyboard, expectedRevision: number) =>
    put<ProjectResult>(`${projectPath(id)}/storyboard`, {
      storyboard,
      expectedRevision,
    }),
  addShot: (id: string, input: { shot: Shot; index?: number; expectedRevision?: number }) =>
    post<ProjectResult>(`${projectPath(id)}/shots`, input),
  deleteShot: (id: string, shotId: string) =>
    request<ProjectResult>(`${projectPath(id)}/shots/${encodeURIComponent(shotId)}`, {
      method: "DELETE",
    }),
  patchShotProps: (
    id: string,
    shotId: string,
    props: Record<string, unknown>,
    expectedRevision: number,
  ) =>
    request<ProjectResult>(`${projectPath(id)}/shots/${encodeURIComponent(shotId)}/props`, {
      method: "PATCH",
      body: { props, expectedRevision },
    }),
  importAsset: (
    id: string,
    input: { sourcePath: string; kind: AssetRecord["kind"]; id?: string; filename?: string },
  ) => post<ProjectResult & { asset: AssetRecord }>(`${projectPath(id)}/assets/import`, input),
  importLibraryAsset: (projectId: string, input: Omit<LibraryImportOptions, "assetPacks">) =>
    post<ProjectResult & { asset: AssetRecord; commercialSafe: boolean; license: string }>(
      `${projectPath(projectId)}/assets/import-library`,
      input,
    ),
  recordWebScene: (
    projectId: string,
    input: {
      url?: string;
      localDir?: string;
      entryFile?: string;
      durationSec?: number;
      fps?: number;
      width?: number;
      height?: number;
      assetId?: string;
    },
  ) =>
    post<
      ProjectResult & { asset: AssetRecord; frameCount: number; fps: number; durationSec: number }
    >(`${projectPath(projectId)}/capture-video`, input),
  syncAudio: (
    id: string,
    options: { paddingSec?: number; generateMissingForNarration?: boolean } = {},
  ) =>
    post<Awaited<ReturnType<typeof syncAudioTimeline>>>(`${projectPath(id)}/sync-audio`, options),
  renderStill: (
    id: string,
    input: { shotId: string; frame?: number; frames?: number[]; scale?: number; force?: boolean },
  ) =>
    post<StillResult & { frames: Array<StillResult & { frame: number }> }>(
      `${projectPath(id)}/render-still`,
      input,
    ),
  renderShot: (id: string, shotId: string, options: RenderOptions = {}) =>
    post<RenderResult>(`${projectPath(id)}/render-shot`, { ...options, shotId }),
  renderFinal: (id: string, options: RenderOptions = {}) =>
    post<RenderResult>(`${projectPath(id)}/render`, options),
  qc: (
    id: string,
    options: {
      videoPath?: string;
      requireAudio?: boolean;
      maxBlackFrameRatio?: number;
      durationToleranceSec?: number;
    } = {},
  ) => post<{ qc: QcReport }>(`${projectPath(id)}/qc`, options),
  report: (id: string) => post<{ report: ReviewReportPackage }>(`${projectPath(id)}/report`, {}),
  cleanupProjectBuild: (projectId: string, options: CleanupProjectBuildOptions = {}) =>
    post<CleanupReport>(`${projectPath(projectId)}/cleanup-build`, options),
  generateReference: (id: string, input: GenerateReferenceInput) =>
    post<GenerateReferenceResponse>(`${projectPath(id)}/references/generate`, input),
  importReference: (id: string, input: ImportReferenceInput) =>
    post<ReferenceResult>(`${projectPath(id)}/references/import`, input),
  promoteReference: (
    id: string,
    refId: string,
    input: { assetId?: string; filename?: string; bindToShotProp?: string } = {},
  ) =>
    post<ReferenceResult & { asset: AssetRecord; boundShotProp?: string }>(
      `${projectPath(id)}/references/${encodeURIComponent(refId)}/promote`,
      input,
    ),
  compareReference: (
    id: string,
    input: {
      shotId: string;
      referenceId?: string;
      frame?: number;
      scale?: number;
      forceRender?: boolean;
    },
  ) =>
    post<ProjectResult & { comparison: VisualComparisonReport }>(
      `${projectPath(id)}/compare-reference`,
      input,
    ),
  rerunShot: (
    id: string,
    input: { shotId: string; instruction: string; expectedRevision?: number },
  ) => post<Awaited<ReturnType<typeof rerunTrackedShot>>>(`${projectPath(id)}/rerun-shot`, input),
  batchRender: (input: BatchInput) => post<BatchRenderSummary>("/batch-render", input),
};

export function mediaUrl(projectId: string, relativePath: string, version?: string): string {
  const path = relativePath.split(/[\\/]/).map(encodeURIComponent).join("/");
  return `/media/${encodeURIComponent(projectId)}/${path}${version ? `?v=${encodeURIComponent(version)}` : ""}`;
}

const eventTypes = [
  "project.created",
  "project.storyboard_updated",
  "project.shot_props_updated",
  "render.started",
  "render.completed",
  "render.failed",
  "render.shot_completed",
  "qc.completed",
  "reference.created",
  "reference.promoted",
  "comparison.completed",
  "render.still_completed",
  "plugins.updated",
  "pipeline_started",
  "pipeline_finished",
  "stage_started",
  "worker_started",
  "worker_finished",
  "qc_completed",
  "revision_started",
  "shot_preview_completed",
  "shot_preview_failed",
  "visual_review_completed",
];

export type ConnectionStatus = "connecting" | "live" | "reconnecting";

export function subscribeToEvents(
  projectId: string | undefined,
  onEvent: (event: StreamEvent) => void,
  onStatus: (status: ConnectionStatus) => void,
): () => void {
  const query = projectId ? `?projectId=${encodeURIComponent(projectId)}` : "";
  const source = new EventSource(`/api/events${query}`);
  onStatus("connecting");
  source.onopen = () => onStatus("live");
  source.onerror = () => onStatus("reconnecting");
  const receive = (message: MessageEvent<string>) => {
    let data: unknown;
    try {
      data = JSON.parse(message.data);
    } catch {
      return;
    }
    const parsed = StreamEventSchema.safeParse(data);
    if (parsed.success) onEvent(parsed.data);
  };
  source.onmessage = receive;
  for (const type of eventTypes) source.addEventListener(type, receive as EventListener);
  return () => source.close();
}
