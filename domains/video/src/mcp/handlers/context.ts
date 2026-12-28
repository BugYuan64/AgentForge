import fs from "node:fs";
import path from "node:path";
import { resolveCommandOnPath } from "../../../../../platform/config/envCheck.js";
import type {
  PromptRefInput,
  PromptSpecInput,
  ReferenceBindingRecord,
} from "../../../../../platform/contracts/index.js";
import type { PlatformStore } from "../../../../../platform/core/store.js";
import {
  evaluateMetaPromptEnrichment,
  evaluatePromptGate,
} from "../../../../../platform/prompt/methodology.js";
import {
  type BuildResourceCardInput,
  buildCardInputFromAssetPack,
  buildCardInputFromEngine,
  buildCardInputFromImageProvider,
  buildCardInputFromToolchain,
  buildCardInputFromVideoProvider,
  buildResourceCardSummary,
  type ResourceCardProbeSummary,
} from "../../../../../platform/resources/resourceCard.js";
import type { PersistedWorkerJobManager } from "../../../../../platform/roles/shared/index.js";
import {
  allImageProviders,
  DOMAIN_TOOL_POOLS,
  type ProjectState,
  type ReferenceImageInput,
  ReferenceImageRoleSchema,
  type ToolchainPlugin,
} from "../../shared/contracts/index.js";
import type { loadOrCreatePluginRegistry } from "../../shared/pluginRegistry.js";
import { compileStoryboardShotPrompts } from "../../shared/promptBridge.js";
import type { VideoWorkspace } from "../../shared/workspace.js";
import type { QcVerifier } from "../../video-code/qc.js";
import type { VideoRenderer } from "../../video-code/renderer.js";
import type { ReportBuilder } from "../../video-code/report.js";
import type { VideoDomainAdapter } from "../../video-code/videoAdapter.js";
import type { VideoDiffusionDomainAdapter } from "../../video-diffusion/videoDiffusionAdapter.js";
import type { PipelineOrchestrator } from "../../workers/orchestrator.js";

export interface MediaServerOptions {
  repoRoot: string;
  dataRoot?: string;
  configPath?: string;
  legacyPluginsConfigPath?: string;
}

export interface MediaToolOutcome {
  data: unknown;
  inlineImages?: Array<{ path: string; mimeType?: string }>;
}

export type LegacyPluginSnapshot = ReturnType<typeof loadOrCreatePluginRegistry>;

export interface MediaHandlerContext {
  options: MediaServerOptions;
  repoRoot: string;
  dataRoot: string;
  configPath: string;
  skillsRoots: string[];
  serverVersion: string;
  startedAt: string;
  startSourceFingerprint: string;
  computeSourceFingerprint: () => string;
  store: PlatformStore;
  workspace: VideoWorkspace;
  renderer: VideoRenderer;
  qcVerifier: QcVerifier;
  reportBuilder: ReportBuilder;
  jobManager: PersistedWorkerJobManager;
  videoAdapter: VideoDomainAdapter;
  diffusionAdapter: VideoDiffusionDomainAdapter;
  activeDiffusionControllers: Map<string, AbortController>;
  readLegacySnapshot: (skipProbes?: boolean) => LegacyPluginSnapshot;
  readLegacyConfig: () => LegacyPluginSnapshot["config"];
  requireOrchestrator: () => PipelineOrchestrator;
  getCachedOrchestrator: () => PipelineOrchestrator | undefined;
  resetCachedOrchestrator: () => void;
  evaluateProjectPromptGate: (
    projectId: string,
    mode: "strict" | "advisory",
    allowOverride?: boolean,
  ) => ReturnType<typeof evaluatePromptGate>;
  summarizeLegacyRegistry: (snapshot: LegacyPluginSnapshot) => Record<string, unknown>;
}

/**
 * Strip the multi-kilobyte per-frame audioEnergyEnvelope array from default write responses
 * while keeping full storyboard/assets/references intact for callers and preserving the disk file.
 */
export function compactProjectEnvelope(
  project: ProjectState,
  includeEnvelope = false,
): ProjectState & { audioEnergyEnvelopeFrames?: number } {
  if (includeEnvelope || !project.storyboard.audioEnergyEnvelope) {
    return project;
  }
  const frameCount = project.storyboard.audioEnergyEnvelope.rms.length;
  const { audioEnergyEnvelope: _omitted, ...restStoryboard } = project.storyboard;
  return {
    ...project,
    storyboard: restStoryboard,
    audioEnergyEnvelopeFrames: frameCount,
  };
}

/**
 * Compact mutation summary for callers passing `detail: "summary"` to avoid echoing 50-100KB
 * project envelopes on storyboard, shot_code, asset, or reference updates.
 */
export function summarizeProjectMutation(
  project: ProjectState,
  extra?: Record<string, unknown>,
): Record<string, unknown> {
  return {
    ok: true,
    projectId: project.id,
    revision: project.revision,
    contentHash: project.contentHash,
    shotCount: project.storyboard.shots.length,
    assetCount: project.assets.length,
    referenceCount: project.references.length,
    ...extra,
  };
}

interface RoleExecutorEntryShape {
  id?: string;
  enabled?: boolean;
  command?: string;
  binary?: string;
  kind?: string;
  capabilities?: string[];
}

function collectExecutorMap(
  config: LegacyPluginSnapshot["config"],
): Map<string, RoleExecutorEntryShape> {
  const rawConfig = config as unknown as {
    executors?: Record<string, RoleExecutorEntryShape> | RoleExecutorEntryShape[];
    workers?: RoleExecutorEntryShape[] | Record<string, unknown>;
  };
  const byId = new Map<string, RoleExecutorEntryShape>();
  if (Array.isArray(rawConfig.executors)) {
    for (const entry of rawConfig.executors) {
      if (entry?.id) byId.set(entry.id, entry);
    }
  } else if (rawConfig.executors && typeof rawConfig.executors === "object") {
    for (const [id, entry] of Object.entries(rawConfig.executors)) {
      if (entry && typeof entry === "object") {
        byId.set(id, { ...entry, id: entry.id ?? id });
      }
    }
  }
  if (Array.isArray(rawConfig.workers)) {
    for (const entry of rawConfig.workers) {
      if (entry?.id && !byId.has(entry.id)) byId.set(entry.id, entry);
    }
  }
  return byId;
}

function isRoleExecutorAvailable(byId: Map<string, RoleExecutorEntryShape>, id: string): boolean {
  const entry = byId.get(id);
  if (!entry || entry.enabled === false) return false;
  if (entry.kind === "builtin_api" || entry.kind === "deterministic_local") return true;
  const bin =
    entry.command ||
    entry.binary ||
    (id === "agy-cli" ? "agy" : id === "codex-cli" ? "codex" : id === "claude-cli" ? "claude" : "");
  if (!bin) return true;
  return fs.existsSync(bin) || Boolean(resolveCommandOnPath(bin));
}

/**
 * Returns enabled status and ready executor IDs for a platform role slot (`director`, `visualReviewer`, or `workers`).
 */
export function getReadyRoleExecutors(
  config: LegacyPluginSnapshot["config"],
  roleKey: "director" | "visualReviewer" | "workers",
): { enabled: boolean; readyExecutorIds: string[] } {
  const rawConfig = config as unknown as {
    roles?: Record<
      string,
      {
        enabled?: boolean;
        primary?: string;
        lastUsed?: {
          adapterId?: string;
          allocationSet?: Array<{ adapterId?: string; executorId?: string; enabled?: boolean }>;
        };
        adapters?: Array<{ executorId?: string; enabled?: boolean }>;
        candidates?: Array<{ executorId?: string; enabled?: boolean }>;
        allocationSet?: Array<{ adapterId?: string; executorId?: string; enabled?: boolean }>;
      }
    >;
  };
  const slot = rawConfig.roles?.[roleKey];
  if (!slot || slot.enabled === false) return { enabled: false, readyExecutorIds: [] };
  const byId = collectExecutorMap(config);
  const candidates = new Set<string>();
  if (slot.lastUsed?.adapterId) candidates.add(slot.lastUsed.adapterId);
  if (slot.primary) candidates.add(slot.primary);
  for (const item of [...(slot.adapters ?? []), ...(slot.candidates ?? [])]) {
    if (item.enabled !== false && item.executorId) candidates.add(item.executorId);
  }
  for (const alloc of [...(slot.allocationSet ?? []), ...(slot.lastUsed?.allocationSet ?? [])]) {
    if (alloc.enabled === false) continue;
    const id = alloc.adapterId ?? alloc.executorId;
    if (id) candidates.add(id);
  }
  const readyExecutorIds = [...candidates].filter((id) => isRoleExecutorAvailable(byId, id));
  return { enabled: true, readyExecutorIds };
}

/**
 * Returns enabled multimodal visual-reviewer executor IDs whose local binaries are ready on this host.
 */
export function getReadyVisualReviewerExecutors(config: LegacyPluginSnapshot["config"]): string[] {
  return getReadyRoleExecutors(config, "visualReviewer").readyExecutorIds;
}

/**
 * Check enabled roles' primary/active executors for local binary availability so External Brain sees
 * actionable role-routing warnings (e.g. visualReviewer.primary='agy-cli' missing locally).
 */
export function collectRoleHealthWarnings(config: LegacyPluginSnapshot["config"]): string[] {
  const warnings: string[] = [];
  const rawConfig = config as unknown as {
    roles?: Record<
      string,
      {
        enabled?: boolean;
        primary?: string;
        lastUsed?: { adapterId?: string };
        adapters?: Array<{ executorId?: string; enabled?: boolean }>;
        candidates?: Array<{ executorId?: string; enabled?: boolean }>;
      }
    >;
  };
  const byId = collectExecutorMap(config);
  const roles = rawConfig.roles;
  if (!roles) return warnings;
  for (const roleName of ["director", "visualReviewer"] as const) {
    const slot = roles[roleName];
    const activeId = slot?.lastUsed?.adapterId || slot?.primary;
    if (!slot || slot.enabled === false || !activeId) continue;
    if (!isRoleExecutorAvailable(byId, activeId)) {
      const adapterIds = [
        ...new Set(
          [...(slot.adapters ?? []), ...(slot.candidates ?? [])]
            .filter((a) => a.enabled !== false)
            .map((a) => a.executorId)
            .filter((id): id is string => typeof id === "string" && id.length > 0),
        ),
      ];
      const readyAlts = adapterIds.filter(
        (id) => id !== activeId && isRoleExecutorAvailable(byId, id),
      );
      warnings.push(
        `Role '${roleName}' active executor '${activeId}' is not available on this host${readyAlts.length > 0 ? `; ready enabled fallback(s): ${readyAlts.join(", ")}` : "; install the CLI or switch role adapter via media_env(switch_model)"}.`,
      );
    }
  }
  return warnings;
}

function trimToLimit(text: string, limit: number): string {
  if (text.length <= limit) return text;
  let end = limit;
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return text.slice(0, Math.max(0, end));
}

function mapCompiledReferenceBindings(
  bindings: readonly ReferenceBindingRecord[],
  spec: PromptSpecInput,
): ReferenceImageInput[] {
  const specRefs: PromptRefInput[] =
    spec.domain === "video"
      ? [...spec.references, ...spec.shots.flatMap((shot) => shot.references)]
      : [...spec.references];
  const mapped: ReferenceImageInput[] = [];
  const seen = new Set<string>();
  for (const [index, binding] of bindings.entries()) {
    if (!binding.included) continue;
    const parsedRole = ReferenceImageRoleSchema.safeParse(binding.role);
    if (!parsedRole.success) continue;
    if (!binding.sourcePath && !binding.refId) continue;
    const key = JSON.stringify([
      parsedRole.data,
      binding.refId,
      binding.sourcePath,
      binding.gridCell,
    ]);
    if (seen.has(key)) continue;
    seen.add(key);
    const rawNotes = specRefs[index]?.notes?.trim();
    mapped.push({
      role: parsedRole.data,
      ...(binding.sourcePath ? { sourcePath: binding.sourcePath } : {}),
      ...(binding.refId ? { referenceId: binding.refId } : {}),
      ...(binding.gridCell ? { gridCell: binding.gridCell } : {}),
      ...(binding.label ? { label: trimToLimit(binding.label.trim(), 80) } : {}),
      ...(rawNotes ? { notes: trimToLimit(rawNotes, 300) } : {}),
    });
    if (mapped.length === 8) break;
  }
  return mapped;
}

const ALLOWED_SKILL_SUPPORT_DIRS = new Set(["references", "styles"]);
const MAX_SKILL_BYTES = 128 * 1024;

function listBuiltInSkillSupportFiles(skillRootDir: string): string[] {
  let realRoot: string;
  try {
    realRoot = fs.realpathSync(skillRootDir);
  } catch {
    return [];
  }
  const found: string[] = [];
  const walk = (dir: string, prefix: string) => {
    for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, item.name);
      const rel = prefix ? `${prefix}/${item.name}` : item.name;
      let realTarget: string;
      try {
        realTarget = fs.realpathSync(abs);
      } catch {
        continue;
      }
      const checkRel = path.relative(realRoot, realTarget);
      if (checkRel.startsWith("..") || path.isAbsolute(checkRel)) continue;
      if (item.isDirectory()) {
        if (prefix === "" && !ALLOWED_SKILL_SUPPORT_DIRS.has(item.name)) continue;
        if (
          prefix !== "" &&
          fs.statSync(path.join(abs, "SKILL.md"), { throwIfNoEntry: false })?.isFile()
        ) {
          continue;
        }
        walk(abs, rel);
      } else if (item.isFile() && prefix !== "" && /\.(?:md|json)$/i.test(item.name)) {
        found.push(rel);
      }
    }
  };
  walk(skillRootDir, "");
  return found.sort();
}

function loadJsonArg<T = Record<string, unknown>>(
  inlineValue: unknown,
  filePath: unknown,
  label: string,
): T {
  if (typeof filePath === "string" && filePath.trim()) {
    return JSON.parse(fs.readFileSync(path.resolve(filePath), "utf8").replace(/^\uFEFF/, "")) as T;
  }
  if (inlineValue !== undefined) return inlineValue as T;
  throw new Error(`Missing required '${label}' (provide inline JSON or file path)`);
}

export {
  ALLOWED_SKILL_SUPPORT_DIRS,
  listBuiltInSkillSupportFiles,
  loadJsonArg,
  MAX_SKILL_BYTES,
  mapCompiledReferenceBindings,
  trimToLimit,
};

export function createPromptGateEvaluator(workspace: VideoWorkspace) {
  return (projectId: string, mode: "strict" | "advisory", allowOverride = false) => {
    const project = workspace.loadProject(projectId);
    const compiled = compileStoryboardShotPrompts(project.storyboard, {
      references: project.references,
    });
    const audit = evaluateMetaPromptEnrichment(compiled.spec, compiled.bible);
    const gate = evaluatePromptGate(audit, { mode });
    if (mode === "strict" && !gate.passed && !allowOverride) {
      throw new Error(
        `Prompt gate blocked operation on project '${projectId}' (overall=${gate.overallScore}/${gate.minOverallScore}, blockingDimensions=[${gate.blockingDimensions.join(", ")}]): ${gate.blockers.join("; ")} (run prompt_manage(compile_storyboard) and enrich the storyboard, or pass promptGateMode='advisory' / allowGateOverride=true).`,
      );
    }
    return gate;
  };
}

export function resourceCardProbesByKey(
  snapshot: LegacyPluginSnapshot,
): ReadonlyMap<string, ResourceCardProbeSummary> {
  return new Map(
    snapshot.probes.map(({ category, id, available, status, detail }) => [
      `${category}:${id}`,
      { available, status, detail: detail.slice(0, 400) },
    ]),
  );
}

export function summarizeLegacyRegistry(snapshot: LegacyPluginSnapshot): Record<string, unknown> {
  const { config } = snapshot;
  const imageProviders = allImageProviders(config);
  const probesByKey = resourceCardProbesByKey(snapshot);
  const summarizeCard = (category: string, input: BuildResourceCardInput) => {
    const { id, enabled, status, name, summary, quickCapabilities, setupHint } =
      buildResourceCardSummary({ ...input, probe: probesByKey.get(`${category}:${input.id}`) });
    return {
      id,
      enabled,
      status,
      name,
      summary,
      quickCapabilities,
      ...(setupHint ? { setupHint } : {}),
    };
  };
  const disabledResources: Array<{ category: string; id: string }> = [];
  const pools: Record<string, ReadonlyArray<{ id: string; enabled: boolean }>> = {
    brains: config.brains,
    imageProviders,
    videoProviders: config.videoProviders,
    ...Object.fromEntries(DOMAIN_TOOL_POOLS.map((p) => [p, config[p]])),
    engines: config.engines,
    skills: config.skills,
    assetPacks: config.assetPacks,
    workers: [
      { id: "orchestration", enabled: config.workers.enabled },
      ...Object.entries(config.workers.executors).map(([id, ex]) => ({
        id,
        enabled: ex.enabled,
      })),
    ],
  };
  for (const [category, list] of Object.entries(pools)) {
    for (const item of list) {
      if (item.enabled === false) disabledResources.push({ category, id: item.id });
    }
  }
  const summarizeTools = (category: string, items: readonly ToolchainPlugin[]) =>
    items.map((item) => summarizeCard(category, buildCardInputFromToolchain(category, item)));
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
      ...summarizeCard("imageProviders", buildCardInputFromImageProvider(p)),
      isDefault: p.isDefault,
      kind: p.kind,
      modes: p.mediaKinds,
    })),
    videoProviders: config.videoProviders.map((p) => ({
      ...summarizeCard("videoProviders", buildCardInputFromVideoProvider(p)),
      isDefault: p.isDefault,
      kind: p.kind,
      ...(p.region ? { region: p.region } : {}),
      modes: p.modes,
      ...(p.durationRangeSec ? { durationRangeSec: p.durationRangeSec } : {}),
      ...(p.minDurationSec !== undefined ? { minDurationSec: p.minDurationSec } : {}),
      ...(p.supportsDraftToFinal !== undefined
        ? { supportsDraftToFinal: p.supportsDraftToFinal }
        : {}),
      ...(p.supportsSeed !== undefined ? { supportsSeed: p.supportsSeed } : {}),
      ...(p.supportsFirstFrameDataUrl !== undefined
        ? { supportsFirstFrameDataUrl: p.supportsFirstFrameDataUrl }
        : {}),
    })),
    browserCapture: summarizeTools("browserCapture", config.browserCapture),
    audioTools: summarizeTools("audioTools", config.audioTools),
    mediaTools: summarizeTools("mediaTools", config.mediaTools),
    modelingTools: summarizeTools("modelingTools", config.modelingTools),
    gameTools: summarizeTools("gameTools", config.gameTools),
    engines: config.engines.map((p) => summarizeCard("engines", buildCardInputFromEngine(p))),
    assetPacks: config.assetPacks.map((p) => ({
      ...summarizeCard("assetPacks", buildCardInputFromAssetPack(p)),
      priority: p.priority,
      categories: p.categories,
    })),
    enabledSkillCount: config.skills.filter((s) => s.enabled).length,
    totalSkillCount: config.skills.length,
    disabledSkillIds: config.skills.filter((s) => !s.enabled).map((s) => s.id),
    disabledResources,
    detailHint:
      "Pass action='describe_resource' with resourceId for the full resource card, or detail='full' for raw config and full availability probes.",
  };
}
