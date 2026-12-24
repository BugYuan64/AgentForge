import fs from "node:fs";
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { DomainPluginRegistryFileSchema } from "../../../../platform/config/registryCore.js";
import {
  loadDomainSliceRegistry,
  saveDomainSliceRegistry,
} from "../../../../platform/config/registryKernel.js";
import { ResourceDisabledError } from "../../../../platform/config/runtimeContext.js";
import {
  CREATION_MODE_ADVISORY,
  CreativeProposalBundleSchema,
  DirectorModeSchema,
  evaluateProposalBundleRichness,
  MetaPromptBriefSchema,
  PlatformSlotRoleSchema,
  PlatformVisualEvidenceBundleSchema,
  ProjectBibleSchema,
  type PromptRefInput,
  type PromptSpecInput,
  PromptSpecInputSchema,
  type ReferenceBindingRecord,
  TargetCapabilityDescriptorSchema,
  VideoResolutionSchema,
  WorkerAllocationSlotSchema,
} from "../../../../platform/contracts/index.js";
import { exportHandoffBundle, importHandoffBundle } from "../../../../platform/core/handoff.js";
import { platformShortId } from "../../../../platform/core/hash.js";
import { resolveDomainOutputRoot } from "../../../../platform/core/projectRoots.js";
import { PlatformStore } from "../../../../platform/core/store.js";
import { buildMcpErrorResult } from "../../../../platform/mcp/errorEnvelope.js";
import {
  dispatchPlatformDirector,
  dispatchPlatformVisualReview,
} from "../../../../platform/orchestration/index.js";
import { defaultToolDriverRegistry } from "../../../../platform/plugins/toolDriver.js";
import { adaptPromptForTarget, compilePromptSpec } from "../../../../platform/prompt/compiler.js";
import {
  buildMetaPromptExpansionContract,
  evaluateMetaPromptEnrichment,
  evaluatePromptGate,
} from "../../../../platform/prompt/methodology.js";
import { readDomainSkill } from "../../../../platform/skills/loader.js";
import {
  buildRoleExecutionRoster,
  listRoleModelCatalog,
  PersistedWorkerJobManager,
  switchRoleModel,
} from "../../../../platform/workers/index.js";
import "../drivers/index.js";
import { captureUiPage, recordWebScene } from "../image/capture.js";
import { analyzeAudioTrack, listAvailableTtsVoices, syncAudioTimeline } from "../shared/audio.js";
import {
  allImageProviders,
  COMPONENT_CATALOG,
  DOMAIN_TOOL_POOLS,
  PromptBlueprintInputSchema,
  type ReferenceImageInput,
  ReferenceImageRoleSchema,
  ResourceEnableApprovalError,
  ShotSchema,
  StoryboardSchema,
  TEMPLATE_PRESETS,
  totalStoryboardFrames,
  type VideoCategory,
  VisualReviewReportSchema,
} from "../shared/contracts/index.js";
import { analyzeStoryboardDirection } from "../shared/directorAdvisories.js";
import { computeDirectoryHash, shortId } from "../shared/hash.js";
import {
  cropImageAsset,
  extractAudioFromVideoAsset,
  extractVideoFrameAsset,
  sliceAudioAsset,
  transcribeAudioAssetAsr,
  trimVideoAsset,
} from "../shared/mediaEdit.js";
import { resolveContainedPath } from "../shared/paths.js";
import {
  getAllowedCustomShotImports,
  loadOrCreatePluginRegistry,
  patchPluginRegistry,
  toOptionalAgentsConfig,
} from "../shared/pluginRegistry.js";
import {
  findPreset,
  presetInventory,
  resolvePresetFile,
  searchPresets,
} from "../shared/presetCatalog.js";
import { applyShotPreset } from "../shared/productionPresets.js";
import {
  compileStoryboardShotPrompts,
  styleBibleToProjectBible,
  videoPromptSpecToCinematicBlueprint,
} from "../shared/promptBridge.js";
import { compilePromptBlueprint } from "../shared/promptCompiler/index.js";
import {
  executeReferenceGenerationNode,
  importReference,
  inspectReference,
  promoteReferenceToAsset,
  renderReferenceSheet,
} from "../shared/reference.js";
import { buildReplicationDraft } from "../shared/replicationDraft.js";
import {
  importLibraryAsset,
  listPresetCatalogs,
  readResourceLibraryCatalog,
  searchResourceLibrary,
} from "../shared/resourceLibrary.js";
import { compareVideoSequences } from "../shared/sequenceCompare.js";
import { defaultTtsProviderRegistry } from "../shared/ttsRegistry.js";
import { analyzeReferenceVideo, loadReferenceBreakdown } from "../shared/videoBreakdown.js";
import { compareShotWithReference } from "../shared/visualCompare.js";
import { VideoWorkspace } from "../shared/workspace.js";
import { runBatchRender } from "../video-code/batch.js";
import { cleanupProjectBuild, clearCache } from "../video-code/cleanup.js";
import {
  writeCustomShot,
  writeCustomShotsBatch,
  writeSharedShotModule,
} from "../video-code/customShotSandbox.js";
import { PipelineOrchestrator } from "../video-code/orchestration/orchestrator.js";
import { runPreflightCheck } from "../video-code/orchestration/preflight.js";
import { QcVerifier } from "../video-code/qc.js";
import { ANIMATION_PRIMITIVES_CATALOG } from "../video-code/remotion/primitives/index.js";
import { VideoRenderer } from "../video-code/renderer.js";
import { ReportBuilder } from "../video-code/report.js";
import { VideoDomainAdapter } from "../video-code/videoAdapter.js";
import { DiffusionJobLedger } from "../video-diffusion/jobLedger.js";
import { VideoDiffusionDomainAdapter } from "../video-diffusion/videoDiffusionAdapter.js";
import {
  describeVideoProviderCapabilities,
  routeShotVisualDriver,
} from "../video-diffusion/videoGenProviders.js";
import { createMediaProduceHandler } from "./handlers/produceHandlers.js";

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
    return JSON.parse(fs.readFileSync(path.resolve(filePath), "utf8")) as T;
  }
  if (inlineValue !== undefined) return inlineValue as T;
  throw new Error(`Missing required '${label}' (provide inline JSON or file path)`);
}

export function createMediaHandlers(options: MediaServerOptions) {
  const repoRoot = path.resolve(options.repoRoot);
  const dataRoot = path.resolve(options.dataRoot ?? path.join(repoRoot, "domains/media/.local"));
  const configPath = path.resolve(
    options.configPath ?? path.join(repoRoot, "domains/media/media.plugins.json"),
  );
  const skillsRoots = [
    path.join(repoRoot, "domains/media/skills/builtin"),
    path.join(repoRoot, "domains/media/skills/styles"),
    path.join(repoRoot, "host/skills"),
  ];
  fs.mkdirSync(dataRoot, { recursive: true });

  const serverVersion = "0.4.0";
  const startedAt = new Date().toISOString();
  const computeSourceFingerprint = () => {
    const roots = ["platform", "domains/media/src", "gateway/src"]
      .map((dir) => path.join(repoRoot, dir))
      .filter((dir) => fs.existsSync(dir));
    if (roots.length === 0) return "unavailable";
    return roots.map((dir) => `${path.basename(dir)}:${computeDirectoryHash(dir)}`).join("|");
  };
  const startSourceFingerprint = computeSourceFingerprint();

  const store = new PlatformStore(dataRoot);
  const workspace = new VideoWorkspace(dataRoot, { repoRoot });
  // Kept alive across calls inside this domain MCP process so Remotion bundles stay warm!
  const renderer = new VideoRenderer(workspace, { repoRoot });
  const qcVerifier = new QcVerifier(workspace);
  const reportBuilder = new ReportBuilder(workspace);
  const readLegacySnapshot = (skipProbes = true) =>
    loadOrCreatePluginRegistry(repoRoot, options.legacyPluginsConfigPath, { skipProbes });
  const readLegacyConfig = () => readLegacySnapshot(true).config;
  // Plan A: hydrate PlatformConfigContext at boot so Option B enabled=false gates apply on the very first tool call.
  try {
    readLegacySnapshot(true);
  } catch {
    // Allow isolated temp-dir tests without a registry file to start cleanly.
  }

  const evaluateProjectPromptGate = (
    projectId: string,
    mode: "strict" | "advisory",
    allowOverride = false,
  ) => {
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

  const summarizeLegacyRegistry = (snapshot: ReturnType<typeof readLegacySnapshot>) => {
    const { config } = snapshot;
    const imageProviders = allImageProviders(config);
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
      })),
      videoProviders: config.videoProviders.map((p) => ({
        id: p.id,
        enabled: p.enabled,
        isDefault: p.isDefault,
        kind: p.kind,
      })),
      assetPacks: config.assetPacks.map((p) => ({
        id: p.id,
        enabled: p.enabled,
        priority: p.priority,
        categories: p.categories,
      })),
      enabledSkillCount: config.skills.filter((s) => s.enabled).length,
      totalSkillCount: config.skills.length,
      disabledSkillIds: config.skills.filter((s) => !s.enabled).map((s) => s.id),
      disabledResources,
      detailHint: "Pass detail='full' for raw config and full availability probes.",
    };
  };
  const jobManager = new PersistedWorkerJobManager(dataRoot);
  let cachedOrchestrator: PipelineOrchestrator | undefined;
  const requireOrchestrator = (): PipelineOrchestrator => {
    const legacy = readLegacyConfig();
    const optionalAgents = toOptionalAgentsConfig(legacy);
    if (!optionalAgents) {
      throw new Error(
        "Optional worker orchestration is disabled (workers.enabled=false). Enable workers in plugins before dispatching worker jobs.",
      );
    }
    if (!cachedOrchestrator) {
      cachedOrchestrator = new PipelineOrchestrator({
        workspace,
        renderer,
        qcVerifier,
        reportBuilder,
        repoRoot,
        config: optionalAgents,
        pluginRegistry: legacy,
      });
    }
    return cachedOrchestrator;
  };

  const videoAdapter = new VideoDomainAdapter({
    repoRoot,
    dataRoot,
    videoWorkspace: workspace,
    renderer,
    qcVerifier,
    getPluginRegistryConfig: readLegacyConfig,
  });
  const diffusionAdapter = new VideoDiffusionDomainAdapter({
    repoRoot,
    dataRoot,
    getPluginRegistryConfig: readLegacyConfig,
  });
  const activeDiffusionControllers = new Map<string, AbortController>();

  const handlers: Record<string, (args: Record<string, unknown>) => Promise<MediaToolOutcome>> = {
    media_env: async (args) => {
      const action = String(args.action ?? "info");
      if (action === "info") {
        const liveSourceFingerprint = computeSourceFingerprint();
        return {
          data: {
            domain: "media",
            subdomains: ["image", "video-code", "video-diffusion"],
            server: "agentforge-media",
            name: "agentforge-media",
            version: serverVersion,
            pid: process.pid,
            startedAt,
            registeredToolCount: 15,
            startupSourceFingerprint: startSourceFingerprint,
            liveSourceFingerprint,
            staleSourceDetected: liveSourceFingerprint !== startSourceFingerprint,
            repoRoot,
            dataRoot,
            configPath,
            videoProbe: videoAdapter.probe(),
            diffusionProbe: diffusionAdapter.probe(),
          },
        };
      }
      if (action === "registry") {
        if (
          args.scope === "domain" ||
          (!options.legacyPluginsConfigPath && !args.detail && args.scope !== "registry")
        ) {
          return {
            data: loadDomainSliceRegistry({
              repoRoot,
              domain: "media",
              rootConfigPath: options.legacyPluginsConfigPath,
              fallbackDomainConfigPath: configPath,
            }),
          };
        }
        const snapshot = readLegacySnapshot(false);
        return {
          data: args.detail === "full" ? snapshot : summarizeLegacyRegistry(snapshot),
        };
      }
      if (action === "preflight") {
        return {
          data: await runPreflightCheck({
            repoRoot,
            pluginsConfigPath: options.legacyPluginsConfigPath,
            targets: Array.isArray(args.targets) ? (args.targets as string[]) : undefined,
            probeMode:
              args.probeMode === "live" || args.probeMode === "fast" ? args.probeMode : undefined,
          }),
        };
      }
      if (action === "list_models") {
        return {
          data: await listRoleModelCatalog({
            repoRoot,
            configPath: options.legacyPluginsConfigPath,
            probeContext: {
              probeMode: args.probeMode === "live" ? "live" : "fast",
              probeAgyCatalog: args.probeMode === "live",
            },
          }),
        };
      }
      if (action === "switch_model") {
        const allocationSet = Array.isArray(args.allocationSet)
          ? z.array(WorkerAllocationSlotSchema).parse(args.allocationSet)
          : undefined;
        const effectiveScope =
          args.scope === "executor" ||
          args.scope === "role_candidate" ||
          args.scope === "role_last_used" ||
          args.scope === "worker_allocation_set"
            ? args.scope
            : allocationSet
              ? "worker_allocation_set"
              : args.role
                ? "role_candidate"
                : "executor";
        const result = await switchRoleModel({
          repoRoot,
          configPath: options.legacyPluginsConfigPath,
          target:
            args.target === "base" || args.target === "local" || args.target === "auto"
              ? args.target
              : undefined,
          request: {
            scope: effectiveScope,
            role: typeof args.role === "string" ? (args.role as any) : undefined,
            candidateId: typeof args.candidateId === "string" ? args.candidateId : undefined,
            executorId: typeof args.executorId === "string" ? args.executorId : undefined,
            ...(effectiveScope === "worker_allocation_set"
              ? { allocationSet }
              : { model: String(args.model ?? "") }),
            effort: typeof args.effort === "string" ? (args.effort as any) : undefined,
            setAsLastUsed: typeof args.setAsLastUsed === "boolean" ? args.setAsLastUsed : undefined,
            note: typeof args.note === "string" ? args.note : undefined,
          },
          probeContext: { probeMode: "live", probeAgyCatalog: true, forceRefresh: true },
        });
        if (result.ok) cachedOrchestrator = undefined;
        return { data: result };
      }
      if (action === "configure") {
        cachedOrchestrator = undefined;
        if (args.patch && typeof args.patch === "object") {
          const patchPayload = {
            ...(args.patch as Record<string, unknown>),
            auditRoot: dataRoot,
            ...(args.target ? { target: args.target } : {}),
            ...(args.mergeMode ? { mergeMode: args.mergeMode } : {}),
            ...(args.userApprovedEnableToggle !== undefined
              ? { userApprovedEnableToggle: args.userApprovedEnableToggle }
              : args.approveEnable !== undefined
                ? { userApprovedEnableToggle: args.approveEnable }
                : {}),
            ...(args.approvalNote
              ? { approvalNote: args.approvalNote }
              : args.reason
                ? { approvalNote: args.reason }
                : {}),
          };
          return {
            data: patchPluginRegistry(
              repoRoot,
              options.legacyPluginsConfigPath,
              patchPayload as any,
            ),
          };
        }
        const nextConfig = DomainPluginRegistryFileSchema.parse(args.config);
        return {
          data: saveDomainSliceRegistry({
            repoRoot,
            domain: "media",
            nextConfig,
            rootConfigPath: options.legacyPluginsConfigPath,
            fallbackDomainConfigPath: configPath,
            target: args.target === "base" ? "base" : "local",
            approveEnable: args.approveEnable === true,
            userApprovedEnableToggle: args.userApprovedEnableToggle === true,
            approvalNote: typeof args.approvalNote === "string" ? args.approvalNote : undefined,
            reason: typeof args.reason === "string" ? args.reason : undefined,
            auditDir: dataRoot,
          }),
        };
      }
      throw new Error(`Unknown media_env action '${action}'`);
    },

    media_catalog: async (args) => {
      const action = String(args.action ?? "templates");
      if (action === "templates") return { data: { templates: TEMPLATE_PRESETS } };
      if (action === "components") return { data: { components: COMPONENT_CATALOG } };
      if (action === "primitives") return { data: { primitives: ANIMATION_PRIMITIVES_CATALOG } };
      if (action === "search_library") {
        const assetPacks = readLegacyConfig().assetPacks;
        const source = typeof args.source === "string" ? args.source : "library";
        if (source !== "library") {
          return {
            data: searchPresets(repoRoot, {
              ...(args as any),
              source,
              assetPacks,
            }),
          };
        }
        const result = searchResourceLibrary(repoRoot, {
          ...(args as any),
          query: typeof args.query === "string" ? args.query : undefined,
          limit: typeof args.limit === "number" ? args.limit : 20,
          assetPacks,
        });
        return {
          data:
            args.includePresets === true
              ? { ...result, presets: listPresetCatalogs(repoRoot, assetPacks) }
              : { ...result, inventory: presetInventory(repoRoot, { assetPacks }) },
        };
      }
      const listSkillsHelper = (includeDisabled: boolean) => {
        const snapshot = readLegacySnapshot(false);
        const probeById = new Map(
          snapshot.probes.filter((p) => p.category === "skills").map((p) => [p.id, p]),
        );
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
      };
      if (action === "list_skills") {
        return { data: listSkillsHelper(args.includeDisabled === true) };
      }
      if (action === "read_skill") {
        const skillId = typeof args.skillId === "string" ? args.skillId.trim() : "";
        if (!skillId) {
          return { data: listSkillsHelper(args.includeDisabled === true) };
        }
        const rel =
          typeof args.relativePath === "string"
            ? args.relativePath
            : typeof args.subPath === "string"
              ? args.subPath
              : undefined;
        const regEntry = readLegacyConfig().skills.find((s) => s.id === skillId);
        if (regEntry) {
          if (!regEntry.enabled) {
            throw new ResourceDisabledError("skills", skillId);
          }
          if (path.isAbsolute(regEntry.path)) {
            throw new Error(`External skill paths are not supported for '${skillId}'.`);
          }
          const resolvedSkillFile = resolveContainedPath(repoRoot, regEntry.path);
          const skillRootDir = path.dirname(resolvedSkillFile);
          const availableFiles = listBuiltInSkillSupportFiles(skillRootDir);
          let targetFile = resolvedSkillFile;
          let resolvedRelativePath = "SKILL.md";
          if (rel) {
            const normalized = rel.replaceAll("\\", "/").replace(/^\.\//, "");
            const topDir = normalized.split("/")[0] ?? "";
            if (!ALLOWED_SKILL_SUPPORT_DIRS.has(topDir) || !/\.(?:md|json)$/i.test(normalized)) {
              throw new Error(
                `relativePath '${rel}' must point to a .md or .json document under references/ or styles/.`,
              );
            }
            const candidate = resolveContainedPath(skillRootDir, normalized);
            const realRoot = fs.realpathSync(skillRootDir);
            const realCandidate = fs.realpathSync(candidate);
            const relCheck = path.relative(realRoot, realCandidate);
            if (relCheck.startsWith("..") || path.isAbsolute(relCheck)) {
              throw new Error(`relativePath '${rel}' escapes built-in skill directory.`);
            }
            targetFile = realCandidate;
            resolvedRelativePath = normalized;
          }
          const stat = fs.statSync(targetFile, { throwIfNoEntry: false });
          if (!stat?.isFile()) {
            throw new Error(`Skill document not found for '${skillId}': ${resolvedRelativePath}`);
          }
          if (stat.size > MAX_SKILL_BYTES) {
            throw new Error(
              `Skill document '${skillId}/${resolvedRelativePath}' exceeds the ${MAX_SKILL_BYTES} byte limit`,
            );
          }
          return {
            data: {
              id: regEntry.id,
              name: regEntry.name,
              enabled: regEntry.enabled,
              source: regEntry.source,
              tags: regEntry.tags,
              description: regEntry.description,
              relativePath: resolvedRelativePath,
              availableFiles,
              content: fs.readFileSync(targetFile, "utf8").replace(/^\uFEFF/, ""),
            },
          };
        }
        const doc = readDomainSkill(skillsRoots, skillId, rel);
        return {
          data: {
            ...doc,
            id: doc.skill.id,
            name: doc.skill.name,
            relativePath: rel ?? "SKILL.md",
            availableFiles: doc.skill.references,
          },
        };
      }
      throw new Error(`Unknown media_catalog action '${action}'`);
    },

    media_project: async (args) => {
      const action = String(args.action ?? "list");
      if (action === "create") {
        const projectKind = args.projectKind === "image" ? "image" : "video";
        const requestedProjectId =
          typeof args.projectId === "string" && args.projectId.trim()
            ? args.projectId.trim()
            : platformShortId("project");
        const resolvedRoot = resolveDomainOutputRoot({
          dataRoot,
          repoRoot,
          toolName: "media_project(create)",
          projectDir: typeof args.projectDir === "string" ? args.projectDir : undefined,
        });
        const storyboard =
          args.storyboard || args.storyboardFilePath
            ? StoryboardSchema.parse(
                loadJsonArg(args.storyboard, args.storyboardFilePath, "storyboard"),
              )
            : undefined;
        const creationMode =
          args.creationMode === "direct_generate" || args.creationMode === "guided_debug"
            ? args.creationMode
            : undefined;
        const blankCustom = args.blankCustom === true;
        const proposalBundleId =
          typeof args.proposalBundleId === "string" && args.proposalBundleId.trim()
            ? args.proposalBundleId.trim()
            : undefined;
        const proposalOptionId =
          typeof args.proposalOptionId === "string" && args.proposalOptionId.trim()
            ? args.proposalOptionId.trim()
            : undefined;
        const savedBundle = proposalBundleId
          ? store.getProposalBundle(proposalBundleId)
          : undefined;
        if (proposalBundleId && !savedBundle) {
          throw new Error(`Proposal bundle '${proposalBundleId}' not found.`);
        }
        const selectedOption = savedBundle
          ? savedBundle.bundle.proposals.find(
              (option) => option.id === (proposalOptionId ?? savedBundle.selectedProposalId),
            )
          : undefined;
        if (proposalOptionId && !selectedOption) {
          throw new Error(
            `Proposal option '${proposalOptionId}' not found in bundle '${proposalBundleId}'.`,
          );
        }
        const inheritedTheme = selectedOption?.recommendedTheme;
        const inheritedThemeOverrides = selectedOption?.themeOverrides;
        const created = workspace.createProject({
          id: requestedProjectId,
          projectDir: resolvedRoot.projectDir,
          name:
            typeof args.title === "string"
              ? args.title
              : typeof args.name === "string"
                ? args.name
                : projectKind === "image"
                  ? "Untitled Image Project"
                  : "Untitled Media Project",
          templateId: typeof args.templateId === "string" ? args.templateId : undefined,
          category:
            typeof args.category === "string"
              ? (args.category as VideoCategory)
              : typeof args.templateId === "string"
                ? undefined
                : projectKind === "image"
                  ? "motion_poster"
                  : blankCustom
                    ? "narrative_story"
                    : "product_promo",
          blankCustom,
          theme: typeof args.theme === "string" ? (args.theme as any) : (inheritedTheme as any),
          aspect: typeof args.aspect === "string" ? (args.aspect as any) : undefined,
          fps: typeof args.fps === "number" ? args.fps : undefined,
          creationMode,
          storyboard,
        });
        const customWidth = typeof args.width === "number" ? args.width : undefined;
        const customHeight = typeof args.height === "number" ? args.height : undefined;
        const effectiveThemeOverrides =
          args.themeOverrides && typeof args.themeOverrides === "object"
            ? {
                ...(inheritedThemeOverrides ?? {}),
                ...(args.themeOverrides as Record<string, unknown>),
              }
            : inheritedThemeOverrides;
        const hasThemeOverrides =
          effectiveThemeOverrides && Object.keys(effectiveThemeOverrides).length > 0;
        if (customWidth !== undefined || customHeight !== undefined || hasThemeOverrides) {
          workspace.updateStoryboard(created.id, {
            ...created.storyboard,
            ...(customWidth !== undefined ? { width: customWidth } : {}),
            ...(customHeight !== undefined ? { height: customHeight } : {}),
            ...(hasThemeOverrides ? { themeOverrides: effectiveThemeOverrides as any } : {}),
          });
        }
        const reloaded = workspace.loadProject(created.id);
        return {
          data: {
            projectKind,
            project: reloaded,
            ...(selectedOption
              ? {
                  inheritedFromProposal: {
                    bundleId: proposalBundleId,
                    optionId: selectedOption.id,
                    ...(inheritedTheme ? { recommendedTheme: inheritedTheme } : {}),
                    ...(inheritedThemeOverrides ? { themeOverrides: inheritedThemeOverrides } : {}),
                  },
                }
              : {}),
            ...(creationMode ? {} : { creationModeAdvisory: CREATION_MODE_ADVISORY }),
          },
        };
      }
      if (action === "get") {
        const project = workspace.loadProject(String(args.projectId ?? ""));
        if (typeof args.shotId === "string" && args.shotId.trim()) {
          const shot = project.storyboard.shots.find((s) => s.id === args.shotId);
          if (!shot) throw new Error(`Unknown shot '${args.shotId}' in project '${project.id}'.`);
          return {
            data: {
              ...project,
              storyboard: { ...project.storyboard, shots: [shot] },
              references: project.references.filter((r) => r.shotId === args.shotId),
              comparisons: project.comparisons.filter((c) => c.shotId === args.shotId),
            },
          };
        }
        return { data: project };
      }
      if (action === "list") {
        return { data: { projects: workspace.listProjects() } };
      }
      if (action === "cleanup") {
        return {
          data: cleanupProjectBuild(
            { workspace, repoRoot, renderer },
            String(args.projectId ?? ""),
            {
              dryRun: args.dryRun === true,
              ...(typeof args.tempFiles === "boolean" ? { tempFiles: args.tempFiles } : {}),
              ...(typeof args.shotPreviews === "boolean"
                ? { shotPreviews: args.shotPreviews }
                : {}),
              ...(typeof args.shotStills === "boolean" ? { shotStills: args.shotStills } : {}),
              ...(typeof args.supersededFinalRenders === "boolean"
                ? { supersededFinalRenders: args.supersededFinalRenders }
                : {}),
              ...(typeof args.comparisons === "boolean" ? { comparisons: args.comparisons } : {}),
              ...(typeof args.rejectedDraftClips === "boolean"
                ? { rejectedDraftClips: args.rejectedDraftClips }
                : {}),
              ...(typeof args.unusedAssets === "boolean"
                ? { unusedAssets: args.unusedAssets }
                : {}),
              ...(typeof args.remotionBundles === "boolean"
                ? { remotionBundles: args.remotionBundles }
                : {}),
              ...(typeof args.webpackCache === "boolean"
                ? { webpackCache: args.webpackCache }
                : {}),
            },
          ),
        };
      }
      if (action === "clear_cache") {
        return {
          data: clearCache(
            { repoRoot, dataRoot, renderer },
            {
              dryRun: args.dryRun === true,
              ...(typeof args.webpackCache === "boolean"
                ? { webpackCache: args.webpackCache }
                : {}),
              ...(typeof args.vitestCache === "boolean" ? { vitestCache: args.vitestCache } : {}),
              ...(typeof args.remotionBundles === "boolean"
                ? { remotionBundles: args.remotionBundles }
                : {}),
              ...(typeof args.workerRuns === "boolean" ? { workerRuns: args.workerRuns } : {}),
            },
          ),
        };
      }
      throw new Error(`Unknown media_project action '${action}'`);
    },

    media_ideation: async (args) => {
      const action = String(args.action ?? "list");
      if (action === "save") {
        const raw = loadJsonArg<Record<string, unknown>>(
          args.bundle,
          args.bundleFilePath,
          "bundle",
        );
        const domain = raw.domain === "image" ? "image" : "video";
        const bundle = CreativeProposalBundleSchema.parse({ ...raw, domain });
        const richnessAudit = evaluateProposalBundleRichness(bundle);
        if (args.strictRichness === true && !richnessAudit.passed) {
          throw new Error(
            `Media proposal bundle failed Phase-1 richness gate (score=${richnessAudit.score}/100): ${richnessAudit.warnings.join("; ")}`,
          );
        }
        const saved = store.saveProposalBundle({
          id: typeof args.bundleId === "string" ? args.bundleId : undefined,
          projectId: String(args.projectId ?? "media-default"),
          title: typeof args.title === "string" ? args.title : undefined,
          bundle,
        });
        const roleExecutionRoster = buildRoleExecutionRoster({
          repoRoot,
          configPath: options.legacyPluginsConfigPath,
        });
        return {
          data: { ...saved, richnessAudit, roleExecutionRoster },
        };
      }
      if (action === "get") {
        const found = store.getProposalBundle(String(args.bundleId ?? ""));
        if (!found) throw new Error(`Proposal bundle '${String(args.bundleId)}' not found`);
        return { data: found };
      }
      if (action === "list") {
        const domain = args.domain === "image" || args.domain === "video" ? args.domain : undefined;
        return {
          data: {
            bundles: store.listProposalBundles({
              projectId: typeof args.projectId === "string" ? args.projectId : undefined,
              domain,
            }),
          },
        };
      }
      if (action === "select") {
        return {
          data: store.selectProposalOption(
            String(args.bundleId ?? ""),
            String(args.selectedProposalId ?? ""),
            { notes: typeof args.notes === "string" ? args.notes : undefined },
          ),
        };
      }
      if (action === "dispatch_director") {
        const directorResult = await dispatchPlatformDirector({
          repoRoot,
          dataRoot,
          projectId: String(args.projectId ?? "media-default"),
          domain: "media",
          mode: DirectorModeSchema.parse(args.directorMode ?? "ideation"),
          brief: String(args.brief ?? args.notes ?? ""),
          userStyleNotes: typeof args.userStyleNotes === "string" ? args.userStyleNotes : undefined,
          candidateId: typeof args.candidateId === "string" ? args.candidateId : undefined,
          executorId: typeof args.executorId === "string" ? args.executorId : undefined,
          model: typeof args.model === "string" ? args.model : undefined,
          effort: typeof args.effort === "string" ? args.effort : undefined,
          skills: Array.isArray(args.skills)
            ? args.skills.filter((s): s is string => typeof s === "string")
            : undefined,
          skillSearchRoots: [
            "host/skills",
            "domains/media/skills/builtin",
            "domains/media/skills/styles",
          ],
          dryRun: args.dryRun === true,
        });
        return { data: directorResult };
      }
      throw new Error(`Unknown media_ideation action '${action}'`);
    },

    prompt_manage: async (args) => {
      const action = String(args.action ?? "evaluate");
      if (action === "expand_contract") {
        const rawBrief = loadJsonArg<Record<string, unknown>>(
          args.brief,
          args.briefFilePath,
          "brief",
        );
        const projectIdStr =
          typeof args.projectId === "string" && args.projectId.trim()
            ? args.projectId.trim()
            : undefined;
        let lockedProposal: Record<string, unknown> | undefined;
        let lockedPreservedConstraints: string[] = [];
        let lockedRichNotes: string | undefined;
        if (projectIdStr) {
          const lockedBundle = store
            .listProposalBundles({ projectId: projectIdStr })
            .find((b) => Boolean(b.selectedProposalId));
          if (lockedBundle?.selectedProposalId) {
            const option = lockedBundle.bundle.proposals.find(
              (p) => p.id === lockedBundle.selectedProposalId,
            );
            if (option) {
              lockedProposal = {
                bundleId: lockedBundle.id,
                selectedProposalId: lockedBundle.selectedProposalId,
                title: option.title,
                thematicLens: option.thematicLens,
                styleDirection: option.styleDirection,
                visualWorld: option.visualWorld,
                lookAndCraft: option.lookAndCraft,
                cinematography: option.cinematography,
                audioDirection: option.audioDirection,
                flowStructure: option.flowStructure,
                userIntentAnchor: lockedBundle.bundle.userIntentAnchor,
                preservedUserConstraints: option.preservedUserConstraints,
                creativeExpansions: option.creativeExpansions,
                roleModelPlan: option.roleModelPlan ?? lockedBundle.bundle.roleModelPlan,
                ...(lockedBundle.selectionNotes
                  ? { selectionNotes: lockedBundle.selectionNotes }
                  : {}),
              };
              lockedPreservedConstraints = [
                ...new Set([
                  ...(lockedBundle.bundle.userIntentAnchor?.preservedConstraints ?? []),
                  ...(option.preservedUserConstraints ?? []),
                ]),
              ];
              const noteParts: string[] = [
                `Locked direction '${option.title}': ${option.styleDirection}`,
              ];
              if (option.thematicLens) noteParts.push(`Thematic lens: ${option.thematicLens}`);
              if (option.visualWorld?.medium) {
                noteParts.push(`Visual medium: ${option.visualWorld.medium}`);
              }
              if (option.visualWorld?.typographyVoice) {
                noteParts.push(`Typography: ${option.visualWorld.typographyVoice}`);
              }
              if (option.lookAndCraft?.microSurface) {
                noteParts.push(`Micro-surface: ${option.lookAndCraft.microSurface}`);
              }
              if (option.lookAndCraft?.lightingArchitecture) {
                noteParts.push(`Lighting: ${option.lookAndCraft.lightingArchitecture}`);
              }
              if (option.lookAndCraft?.colorArc) {
                noteParts.push(`Color arc: ${option.lookAndCraft.colorArc}`);
              }
              if (option.cinematography?.shotScaleMix || option.cinematography?.cameraLanguage) {
                noteParts.push(
                  `Cinematography: ${[option.cinematography.shotScaleMix, option.cinematography.cameraLanguage, option.cinematography.opticalLook, option.cinematography.pacingAndMotion].filter(Boolean).join("; ")}`,
                );
              }
              if (option.audioDirection?.musicRole || option.audioDirection?.climaxSoundDesign) {
                noteParts.push(
                  `Audio: ${[option.audioDirection.musicRole, option.audioDirection.climaxSoundDesign, option.audioDirection.narrationBalance].filter(Boolean).join("; ")}`,
                );
              }
              if (option.flowStructure.length > 0) {
                noteParts.push(`Flow: ${option.flowStructure.join(" -> ")}`);
              }
              if (lockedBundle.selectionNotes) {
                noteParts.push(`User selection notes: ${lockedBundle.selectionNotes}`);
              }
              lockedRichNotes = noteParts.join("\n").slice(0, 4000);
            }
          }
        }
        const existingConstraints = Array.isArray(rawBrief.preservedConstraints)
          ? rawBrief.preservedConstraints.filter((c): c is string => typeof c === "string")
          : [];
        const mergedPreserved = [
          ...new Set([...existingConstraints, ...lockedPreservedConstraints]),
        ];
        const seededBrief = lockedProposal
          ? {
              ...rawBrief,
              ...(!rawBrief.userStyleNotes && lockedRichNotes
                ? { userStyleNotes: lockedRichNotes }
                : {}),
              ...(mergedPreserved.length > 0 ? { preservedConstraints: mergedPreserved } : {}),
            }
          : rawBrief;
        const brief = MetaPromptBriefSchema.parse(seededBrief);
        const contract = buildMetaPromptExpansionContract(brief);
        const roleExecutionRoster = buildRoleExecutionRoster({
          repoRoot,
          configPath: options.legacyPluginsConfigPath,
        });
        return {
          data: lockedProposal
            ? { ...contract, lockedProposal, roleExecutionRoster }
            : { ...contract, roleExecutionRoster },
        };
      }
      if (action === "list") {
        return {
          data: {
            specs: store.listPromptSpecs({
              projectId: typeof args.projectId === "string" ? args.projectId : undefined,
              domain: args.domain === "image" || args.domain === "video" ? args.domain : undefined,
            }),
          },
        };
      }
      if (action === "get") {
        const found = store.getPromptSpec(String(args.specId ?? ""));
        if (!found) throw new Error(`Prompt spec '${String(args.specId)}' not found`);
        return { data: found };
      }
      if (action === "compile_blueprint") {
        const rawBlueprint = loadJsonArg(args.blueprint, args.blueprintFilePath, "blueprint");
        const blueprintInput =
          rawBlueprint &&
          typeof rawBlueprint === "object" &&
          !Array.isArray(rawBlueprint) &&
          typeof args.includeExamplePacks === "boolean"
            ? {
                ...(rawBlueprint as Record<string, unknown>),
                includeExamplePacks: args.includeExamplePacks,
              }
            : rawBlueprint;
        const blueprint = PromptBlueprintInputSchema.parse(blueprintInput);
        const styleBible =
          typeof args.projectId === "string" && args.inheritStyleBible !== false
            ? workspace.loadProject(args.projectId).storyboard.styleBible
            : undefined;
        return {
          data: compilePromptBlueprint(blueprint, { repoRoot, styleBible }),
        };
      }
      if (action === "compile_storyboard") {
        const project = workspace.loadProject(String(args.projectId ?? ""));
        const videoProviders = readLegacyConfig().videoProviders;
        let storyboardTarget = args.target
          ? TargetCapabilityDescriptorSchema.parse(args.target)
          : undefined;
        if (!storyboardTarget && typeof args.videoProviderId === "string") {
          const provider = videoProviders.find((entry) => entry.id === args.videoProviderId);
          if (!provider) {
            throw new Error(`Unknown videoProviderId '${args.videoProviderId}' in videoProviders.`);
          }
          storyboardTarget = describeVideoProviderCapabilities(provider);
        }
        const compiled = compileStoryboardShotPrompts(project.storyboard, {
          references: project.references,
          genreGrammar: Array.isArray(args.genreGrammar) ? (args.genreGrammar as any) : undefined,
          sceneLock: typeof args.sceneLock === "string" ? args.sceneLock : undefined,
          defaultVisualDriver:
            typeof args.defaultVisualDriver === "string"
              ? (args.defaultVisualDriver as any)
              : undefined,
          target: storyboardTarget,
        });
        const routing = compiled.spec.shots.map((shot) =>
          routeShotVisualDriver(shot, videoProviders),
        );
        const routeByShotId = new Map(routing.map((item) => [item.shotId, item]));
        const enrichmentAudit = evaluateMetaPromptEnrichment(compiled.spec, compiled.bible, {
          requirePerSceneReference: args.requirePerSceneReference !== false,
          allowCodeOnlyExemption: args.allowCodeOnlyExemption !== false,
        });
        const gateMode =
          args.gateMode === "strict" || args.enforceGate === true ? "strict" : "advisory";
        const gate = evaluatePromptGate(enrichmentAudit, { mode: gateMode });
        if (gateMode === "strict" && !gate.passed && args.allowGateOverride !== true) {
          throw new Error(
            `Prompt gate blocked storyboard '${project.id}' (overall=${gate.overallScore}/${gate.minOverallScore}, blockingDimensions=[${gate.blockingDimensions.join(", ")}]): ${gate.blockers.join("; ")} (enrich the storyboard or pass gateMode='advisory' / allowGateOverride=true).`,
          );
        }
        const shotSpecById = new Map(compiled.spec.shots.map((s) => [s.id, s]));
        const combinedAntiDrift = [
          ...new Set([
            ...(compiled.spec.antiDriftNegatives ?? []),
            ...(compiled.bible?.antiDriftNegatives ?? []),
            ...(project.storyboard.antiDriftNegatives ?? []),
            ...(project.storyboard.styleBible?.antiDriftNegatives ?? []),
          ]),
        ];
        const diffusionShots: Record<string, Record<string, unknown>> = {};
        const routedShotEntries = Object.fromEntries(
          compiled.shotPackages.map((entry) => {
            const shotSpec = shotSpecById.get(entry.shotId);
            const decision = routeByShotId.get(entry.shotId);
            const resolvedDriver = decision?.resolvedDriver ?? "plate_animated";
            const isDiffusion = resolvedDriver.startsWith("diffusion_");
            if (isDiffusion && shotSpec) {
              const targetDescriptor =
                storyboardTarget ??
                (decision?.providerId
                  ? (() => {
                      const provider = videoProviders.find((p) => p.id === decision.providerId);
                      return provider ? describeVideoProviderCapabilities(provider) : undefined;
                    })()
                  : undefined);
              const targetModelMode =
                resolvedDriver === "diffusion_first_last"
                  ? "first_last_frame"
                  : resolvedDriver === "diffusion_full_ref"
                    ? "full_ref"
                    : resolvedDriver === "diffusion_t2v"
                      ? "text_to_video"
                      : "single_i2v";
              const singleShotSpec = {
                ...compiled.spec,
                title: shotSpec.title,
                totalDurationSec: shotSpec.durationSec,
                shots: [{ ...shotSpec, startSec: 0 }],
              };
              const blueprint = videoPromptSpecToCinematicBlueprint(
                singleShotSpec,
                compiled.bible,
                { targetModelMode },
              );
              const trackB = compilePromptBlueprint(blueprint, {
                repoRoot,
                styleBible: project.storyboard.styleBible,
              });
              const adapted = targetDescriptor
                ? adaptPromptForTarget(
                    {
                      ...entry.compiled,
                      positivePrompt: trackB.prompt,
                      negativePrompt: trackB.negativePrompt,
                    },
                    targetDescriptor,
                  )
                : {
                    ...entry.compiled,
                    positivePrompt: trackB.prompt,
                    negativePrompt: trackB.negativePrompt,
                  };
              const diffusionPackage = {
                track: "cinematic_motion" as const,
                providerId: decision?.providerId ?? targetDescriptor?.providerId,
                videoMode: decision?.videoMode,
                targetModelMode,
                positivePrompt: adapted.positivePrompt,
                negativePrompt: adapted.negativePrompt,
                referenceBindings: adapted.referenceBindings,
                adaptationsApplied: adapted.adaptationsApplied,
                lintIssues: trackB.lintIssues,
                executionTokens: entry.compiled.executionTokens
                  ? {
                      forDiffusion: entry.compiled.executionTokens.forDiffusion,
                      forVisualReviewer: entry.compiled.executionTokens.forVisualReviewer,
                    }
                  : undefined,
              };
              diffusionShots[entry.shotId] = diffusionPackage;
              return [
                entry.shotId,
                {
                  route: "video_diffusion" as const,
                  visualDriver: entry.visualDriver,
                  resolvedDriver,
                  positivePrompt: diffusionPackage.positivePrompt,
                  negativePrompt: diffusionPackage.negativePrompt,
                  ...(diffusionPackage.executionTokens
                    ? { executionTokens: diffusionPackage.executionTokens }
                    : {}),
                  diffusionPackage,
                  ...(shotSpec.handoff ? { handoff: shotSpec.handoff } : {}),
                },
              ];
            }
            const codePackage = {
              positivePrompt: entry.compiled.positivePrompt,
              ...(entry.compiled.executionTokens
                ? {
                    executionTokens: {
                      forRemotion: entry.compiled.executionTokens.forRemotion,
                      forVisualReviewer: entry.compiled.executionTokens.forVisualReviewer,
                    },
                  }
                : {}),
              ...(shotSpec?.handoff ? { handoff: shotSpec.handoff } : {}),
              ...(shotSpec?.subtitlePolicy ? { subtitlePolicy: shotSpec.subtitlePolicy } : {}),
            };
            return [
              entry.shotId,
              {
                route: "video_code" as const,
                visualDriver: entry.visualDriver,
                resolvedDriver,
                positivePrompt: entry.compiled.positivePrompt,
                negativePrompt: entry.compiled.negativePrompt,
                ...(codePackage.executionTokens
                  ? { executionTokens: codePackage.executionTokens }
                  : {}),
                codePackage,
                ...(shotSpec?.handoff ? { handoff: shotSpec.handoff } : {}),
              },
            ];
          }),
        );
        let persistedCompiledPath: string | undefined;
        let persistedDiffusionShotsPath: string | undefined;
        if (args.persist !== false) {
          const { projectDir } = workspace.getProjectPaths(project.id);
          const targetFile = resolveContainedPath(projectDir, "prompts/compiled-storyboard.json");
          fs.mkdirSync(path.dirname(targetFile), { recursive: true });
          const compiledAt = new Date().toISOString();
          const persistedPayload = {
            compiledAt,
            gate,
            enrichmentAudit,
            bible: compiled.bible,
            ...(compiled.storyboardPackage.executionTokens
              ? { executionTokens: compiled.storyboardPackage.executionTokens }
              : {}),
            ...(combinedAntiDrift.length > 0 ? { antiDriftNegatives: combinedAntiDrift } : {}),
            shots: routedShotEntries,
          };
          fs.writeFileSync(targetFile, `${JSON.stringify(persistedPayload, null, 2)}\n`, "utf8");
          const specFile = resolveContainedPath(projectDir, "prompts/compiled-spec.json");
          fs.writeFileSync(
            specFile,
            `${JSON.stringify(
              {
                compiledAt,
                domain: "video",
                projectId: project.id,
                gate,
                enrichmentAudit,
                bible: compiled.bible,
                spec: compiled.spec,
                positivePrompt: compiled.storyboardPackage.positivePrompt,
                negativePrompt: compiled.storyboardPackage.negativePrompt,
                ...(compiled.storyboardPackage.executionTokens
                  ? { executionTokens: compiled.storyboardPackage.executionTokens }
                  : {}),
                ...(combinedAntiDrift.length > 0 ? { antiDriftNegatives: combinedAntiDrift } : {}),
              },
              null,
              2,
            )}\n`,
            "utf8",
          );
          persistedCompiledPath = targetFile;
          if (Object.keys(diffusionShots).length > 0) {
            persistedDiffusionShotsPath = resolveContainedPath(
              projectDir,
              "prompts/compiled-diffusion-shots.json",
            );
            fs.writeFileSync(
              persistedDiffusionShotsPath,
              `${JSON.stringify(
                {
                  compiledAt,
                  projectId: project.id,
                  track: "cinematic_motion",
                  shots: diffusionShots,
                },
                null,
                2,
              )}\n`,
              "utf8",
            );
          }
        }
        return {
          data: {
            ...compiled,
            routing,
            routedShots: routedShotEntries,
            enrichmentAudit,
            audit: enrichmentAudit,
            gate,
            ...(persistedCompiledPath ? { persistedCompiledPath } : {}),
            ...(persistedDiffusionShotsPath ? { persistedDiffusionShotsPath } : {}),
          },
        };
      }

      const spec = PromptSpecInputSchema.parse(loadJsonArg(args.spec, args.specFilePath, "spec"));
      const effectiveBible = args.bible ? ProjectBibleSchema.parse(args.bible) : undefined;
      let effectiveTarget = args.target
        ? TargetCapabilityDescriptorSchema.parse(args.target)
        : undefined;
      if (!effectiveTarget && typeof args.videoProviderId === "string") {
        const provider = readLegacyConfig().videoProviders.find(
          (entry) => entry.id === args.videoProviderId,
        );
        if (!provider) {
          throw new Error(`Unknown videoProviderId '${args.videoProviderId}' in videoProviders.`);
        }
        effectiveTarget = describeVideoProviderCapabilities(provider);
      }

      if (action === "evaluate") {
        const audit = evaluateMetaPromptEnrichment(spec, effectiveBible, {
          requirePerSceneReference: args.requirePerSceneReference !== false,
          allowCodeOnlyExemption: args.allowCodeOnlyExemption !== false,
        });
        const gateMode = args.gateMode === "advisory" ? "advisory" : "strict";
        const gate = evaluatePromptGate(audit, { mode: gateMode });
        return {
          data: {
            ...audit,
            gate,
          },
        };
      }
      if (action === "compile_spec") {
        return {
          data: compilePromptSpec(spec, { bible: effectiveBible, target: effectiveTarget }),
        };
      }
      if (action === "save") {
        const compiled = compilePromptSpec(spec, {
          bible: effectiveBible,
          target: effectiveTarget,
        });
        const audit = evaluateMetaPromptEnrichment(spec, effectiveBible, {
          requirePerSceneReference: args.requirePerSceneReference !== false,
          allowCodeOnlyExemption: args.allowCodeOnlyExemption !== false,
        });
        const gateMode =
          args.gateMode === "strict" || args.enforceGate === true ? "strict" : "advisory";
        const gate = evaluatePromptGate(audit, { mode: gateMode });
        if (gateMode === "strict" && !gate.passed && args.allowGateOverride !== true) {
          throw new Error(
            `Prompt gate blocked prompt_manage(save) (overall=${gate.overallScore}/${gate.minOverallScore}, blockingDimensions=[${gate.blockingDimensions.join(", ")}]): ${gate.blockers.join("; ")} (enrich the spec or pass gateMode='advisory' / allowGateOverride=true).`,
          );
        }
        const record = store.savePromptSpec({
          id: typeof args.specId === "string" ? args.specId : platformShortId("spec"),
          projectId: String(args.projectId ?? "media-default"),
          title: String(args.title ?? "Media Prompt Spec"),
          bible: effectiveBible,
          spec,
          compiled,
        });
        let persistedSpecPath: string | undefined;
        if (typeof args.projectId === "string" && args.projectId.trim()) {
          try {
            const { projectDir } = workspace.getProjectPaths(args.projectId.trim());
            if (fs.statSync(projectDir, { throwIfNoEntry: false })?.isDirectory()) {
              const specFile = resolveContainedPath(projectDir, "prompts/compiled-spec.json");
              fs.mkdirSync(path.dirname(specFile), { recursive: true });
              fs.writeFileSync(
                specFile,
                `${JSON.stringify(
                  {
                    compiledAt: compiled.createdAt,
                    domain: spec.domain,
                    projectId: args.projectId.trim(),
                    specId: record.id,
                    gate,
                    enrichmentAudit: audit,
                    bible: effectiveBible,
                    spec,
                    positivePrompt: compiled.positivePrompt,
                    negativePrompt: compiled.negativePrompt,
                    ...(compiled.executionTokens
                      ? { executionTokens: compiled.executionTokens }
                      : {}),
                  },
                  null,
                  2,
                )}\n`,
                "utf8",
              );
              persistedSpecPath = specFile;
            }
          } catch {
            // Optional projectDir persistence when projectId is not yet an active video workspace.
          }
        }
        return {
          data: {
            record,
            audit,
            enrichmentAudit: audit,
            gate,
            ...(persistedSpecPath ? { persistedSpecPath } : {}),
          },
        };
      }
      throw new Error(`Unknown prompt_manage action '${action}'`);
    },

    storyboard_manage: async (args) => {
      const action = String(args.action ?? "get");
      const projectId = String(args.projectId ?? "");
      if (action === "get") return { data: workspace.loadProject(projectId).storyboard };
      if (action === "replace") {
        const storyboard = StoryboardSchema.parse(
          loadJsonArg(args.storyboard, args.storyboardFilePath, "storyboard"),
        );
        return { data: workspace.updateStoryboard(projectId, storyboard) };
      }
      if (action === "upsert_shot") {
        const shot = ShotSchema.parse(loadJsonArg(args.shot, args.shotFilePath, "shot"));
        return {
          data: workspace.upsertShot(
            projectId,
            shot,
            typeof args.insertIndex === "number" ? { index: args.insertIndex } : undefined,
          ),
        };
      }
      if (action === "delete_shot") {
        return { data: workspace.deleteShot(projectId, String(args.shotId ?? "")) };
      }
      if (action === "set_props") {
        const project = workspace.loadProject(projectId);
        const shotId = String(args.shotId ?? "");
        const shot = project.storyboard.shots.find((s) => s.id === shotId);
        if (!shot) throw new Error(`Unknown shot '${shotId}'`);
        const updated = ShotSchema.parse({
          ...shot,
          props: { ...shot.props, ...(args.props as Record<string, unknown>) },
        });
        const saved = workspace.upsertShot(projectId, updated);
        if (args.compact === true) {
          return {
            data: {
              ok: true,
              projectId: saved.id,
              shotId,
              revision: saved.revision,
              contentHash: saved.contentHash,
            },
          };
        }
        return { data: saved };
      }
      if (action === "validate") {
        const project = projectId ? workspace.loadProject(projectId) : undefined;
        const candidate =
          args.storyboard !== undefined || typeof args.storyboardFilePath === "string"
            ? loadJsonArg(args.storyboard, args.storyboardFilePath, "storyboard")
            : project?.storyboard;
        const parsed = StoryboardSchema.safeParse(candidate);
        return {
          data: parsed.success
            ? {
                ok: true,
                shotCount: parsed.data.shots.length,
                storyboard: parsed.data,
                directorAdvisories: project
                  ? analyzeStoryboardDirection(parsed.data, {
                      projectReferences: project.references,
                      videoProviders: readLegacyConfig().videoProviders,
                    })
                  : analyzeStoryboardDirection(parsed.data, {
                      videoProviders: readLegacyConfig().videoProviders,
                    }),
              }
            : { ok: false, issues: parsed.error.issues },
        };
      }
      throw new Error(`Unknown storyboard_manage action '${action}'`);
    },

    shot_code: async (args) => {
      const action = String(args.action ?? "write_shot");
      const projectId = String(args.projectId ?? "");
      if (action === "write_shot") {
        const code =
          typeof args.codeFilePath === "string"
            ? fs.readFileSync(path.resolve(args.codeFilePath), "utf8")
            : String(args.code ?? "");
        const allowedImports = getAllowedCustomShotImports(readLegacyConfig());
        return {
          data: await writeCustomShot(workspace, projectId, String(args.shotId ?? ""), code, {
            repoRoot,
            allowedImports,
          }),
        };
      }
      if (action === "write_shared") {
        const code =
          typeof args.codeFilePath === "string"
            ? fs.readFileSync(path.resolve(args.codeFilePath), "utf8")
            : String(args.code ?? "");
        const allowedImports = getAllowedCustomShotImports(readLegacyConfig());
        return {
          data: await writeSharedShotModule(
            workspace,
            projectId,
            String(args.moduleName ?? ""),
            code,
            {
              repoRoot,
              allowedImports,
            },
          ),
        };
      }
      if (action === "write_batch") {
        const allowedImports = getAllowedCustomShotImports(readLegacyConfig());
        return {
          data: await writeCustomShotsBatch(
            workspace,
            projectId,
            Array.isArray(args.shots) ? (args.shots as any[]) : [],
            { repoRoot, allowedImports },
          ),
        };
      }
      if (action === "apply_preset") {
        const allowedImports = getAllowedCustomShotImports(readLegacyConfig());
        return {
          data: applyShotPreset(workspace, repoRoot, projectId, {
            presetId: String(args.presetId ?? ""),
            shotId: String(args.shotId ?? ""),
            title: typeof args.title === "string" ? args.title : undefined,
            durationInFrames:
              typeof args.durationInFrames === "number" ? args.durationInFrames : undefined,
            props:
              args.props && typeof args.props === "object" && !Array.isArray(args.props)
                ? (args.props as Record<string, unknown>)
                : undefined,
            allowedImports,
          }),
        };
      }
      throw new Error(`Unknown shot_code action '${action}'`);
    },

    asset_manage: async (args) => {
      const action = String(args.action ?? "import");
      const projectId = String(args.projectId ?? "");
      if (action === "import") {
        return {
          data: workspace.registerAssetFromFile(
            projectId,
            path.resolve(String(args.sourcePath ?? "")),
            {
              kind: (args.kind as any) ?? "image",
              id: typeof args.assetId === "string" ? args.assetId : undefined,
              filename: typeof args.filename === "string" ? args.filename : undefined,
            },
          ),
        };
      }
      if (action === "import_library") {
        return {
          data: importLibraryAsset(workspace, repoRoot, projectId, {
            source: String(args.source ?? "vectors") as any,
            itemId: String(args.itemId ?? args.id ?? ""),
            assetId: typeof args.assetId === "string" ? args.assetId : undefined,
          } as any),
        };
      }
      if (action === "delete") {
        return { data: workspace.deleteAsset(projectId, String(args.assetId ?? "")) };
      }
      if (action === "prune") {
        return { data: workspace.pruneUnusedAssets(projectId) };
      }
      if (action === "trim_video") {
        const result = await trimVideoAsset(workspace, projectId, {
          sourceAssetId: String(args.sourceAssetId ?? args.assetId ?? ""),
          startSec: typeof args.startSec === "number" ? args.startSec : undefined,
          endSec: typeof args.endSec === "number" ? args.endSec : undefined,
          durationSec: typeof args.durationSec === "number" ? args.durationSec : undefined,
          cropRect: args.cropRect as any,
          focalPoint: args.focalPoint as any,
          width: typeof args.width === "number" ? args.width : undefined,
          height: typeof args.height === "number" ? args.height : undefined,
          fps: typeof args.fps === "number" ? args.fps : undefined,
          mute: args.mute === true,
          assetId: typeof args.outputAssetId === "string" ? args.outputAssetId : undefined,
        });
        return { data: result };
      }
      if (action === "crop_image") {
        const result = await cropImageAsset(workspace, projectId, {
          sourceAssetId: String(args.sourceAssetId ?? args.assetId ?? ""),
          cropRect: args.cropRect as any,
          focalPoint: args.focalPoint as any,
          width: typeof args.width === "number" ? args.width : undefined,
          height: typeof args.height === "number" ? args.height : undefined,
          format:
            args.format === "png" || args.format === "jpg" || args.format === "webp"
              ? args.format
              : undefined,
          engine:
            args.engine === "auto" || args.engine === "ffmpeg" || args.engine === "imagemagick"
              ? args.engine
              : undefined,
          assetId: typeof args.outputAssetId === "string" ? args.outputAssetId : undefined,
        });
        const cropMime = /\.png$/i.test(result.absolutePath)
          ? "image/png"
          : /\.webp$/i.test(result.absolutePath)
            ? "image/webp"
            : /\.jpe?g$/i.test(result.absolutePath)
              ? "image/jpeg"
              : undefined;
        return {
          data: result,
          inlineImages:
            args.returnImage !== false && cropMime
              ? [{ path: result.absolutePath, mimeType: cropMime }]
              : undefined,
        };
      }
      if (action === "slice_audio") {
        const result = await sliceAudioAsset(workspace, projectId, {
          sourceAssetId: String(args.sourceAssetId ?? args.assetId ?? ""),
          startSec: typeof args.startSec === "number" ? args.startSec : undefined,
          endSec: typeof args.endSec === "number" ? args.endSec : undefined,
          durationSec: typeof args.durationSec === "number" ? args.durationSec : undefined,
          fadeInSec: typeof args.fadeInSec === "number" ? args.fadeInSec : undefined,
          fadeOutSec: typeof args.fadeOutSec === "number" ? args.fadeOutSec : undefined,
          gainDb: typeof args.gainDb === "number" ? args.gainDb : undefined,
          normalize: args.normalize === true,
          format: args.format === "wav" || args.format === "mp3" ? args.format : undefined,
          engine:
            args.engine === "auto" || args.engine === "ffmpeg" || args.engine === "sox"
              ? args.engine
              : undefined,
          assetId: typeof args.outputAssetId === "string" ? args.outputAssetId : undefined,
        });
        return { data: result };
      }
      if (action === "extract_audio") {
        const result = await extractAudioFromVideoAsset(workspace, projectId, {
          sourceAssetId: String(args.sourceAssetId ?? args.assetId ?? ""),
          format: args.format === "mp3" ? "mp3" : "wav",
          sampleRate: typeof args.sampleRate === "number" ? args.sampleRate : undefined,
          channels: args.channels === 2 ? 2 : args.channels === 1 ? 1 : undefined,
          startSec: typeof args.startSec === "number" ? args.startSec : undefined,
          endSec: typeof args.endSec === "number" ? args.endSec : undefined,
          durationSec: typeof args.durationSec === "number" ? args.durationSec : undefined,
          assetId: typeof args.outputAssetId === "string" ? args.outputAssetId : undefined,
        });
        return { data: result };
      }
      if (action === "extract_frame") {
        const result = await extractVideoFrameAsset(workspace, projectId, {
          sourceAssetId: String(args.sourceAssetId ?? args.assetId ?? ""),
          timestampSec: typeof args.timestampSec === "number" ? args.timestampSec : undefined,
          fromEndSec: typeof args.fromEndSec === "number" ? args.fromEndSec : undefined,
          frame: typeof args.frame === "number" ? args.frame : undefined,
          fps: typeof args.fps === "number" ? args.fps : undefined,
          cropRect: args.cropRect as any,
          focalPoint: args.focalPoint as any,
          width: typeof args.width === "number" ? args.width : undefined,
          height: typeof args.height === "number" ? args.height : undefined,
          assetId: typeof args.outputAssetId === "string" ? args.outputAssetId : undefined,
        });
        return {
          data: result,
          inlineImages:
            args.returnImage !== false
              ? [{ path: result.absolutePath, mimeType: "image/png" }]
              : undefined,
        };
      }
      throw new Error(`Unknown asset_manage action '${action}'`);
    },

    audio_manage: async (args) => {
      const action = String(args.action ?? "analyze");
      const projectId = String(args.projectId ?? "");
      if (action === "analyze") {
        return {
          data: analyzeAudioTrack(workspace, projectId, String(args.assetId ?? ""), {
            fps: typeof args.fps === "number" ? args.fps : undefined,
            sensitivity: typeof args.sensitivity === "number" ? args.sensitivity : undefined,
          }),
        };
      }
      if (action === "sync_timeline") {
        const reg = readLegacyConfig();
        const voice = typeof args.voice === "string" ? args.voice : undefined;
        const rate = typeof args.rate === "string" ? args.rate : undefined;
        const pitch = typeof args.pitch === "string" ? args.pitch : undefined;
        const speed = typeof args.speed === "number" ? args.speed : undefined;
        const instructions = typeof args.instructions === "string" ? args.instructions : undefined;
        const responseFormat =
          args.responseFormat === "wav" ||
          args.responseFormat === "mp3" ||
          args.responseFormat === "opus" ||
          args.responseFormat === "flac"
            ? args.responseFormat
            : undefined;
        const ttsToolId =
          typeof args.ttsToolId === "string"
            ? args.ttsToolId
            : typeof args.ttsProvider === "string"
              ? args.ttsProvider
              : undefined;
        const buildProvider = (toolId: string) =>
          defaultTtsProviderRegistry.resolveProvider(reg, toolId, {
            voice,
            rate,
            pitch,
            speed,
            instructions,
            responseFormat,
            repoRoot,
          });
        let ttsProvider = ttsToolId ? buildProvider(ttsToolId) : undefined;
        if (!ttsProvider && args.generateMissingForNarration === true) {
          const preferredIds = ["kokoro-local", "edge-tts", "openai-tts"];
          const enabledReal = preferredIds.find((candidateId) => {
            const slot = reg.audioTools.find((t) => t.id === candidateId && t.enabled);
            if (!slot) return false;
            try {
              const driver = defaultToolDriverRegistry.get(candidateId);
              if (!driver) return false;
              const probe = driver.probe(
                {
                  id: slot.id,
                  enabled: slot.enabled,
                  command: slot.command,
                  args: slot.args,
                  probeArgs: slot.probeArgs,
                  env: slot.env,
                },
                { repoRoot },
              );
              return !(probe instanceof Promise) && probe.available;
            } catch {
              return false;
            }
          });
          if (enabledReal) {
            try {
              ttsProvider = buildProvider(enabledReal);
            } catch {
              // Fall back cleanly if provider construction fails in offline environments.
            }
          }
        }
        let resolvedBeatFrames = Array.isArray(args.beatFrames)
          ? (args.beatFrames as number[])
          : undefined;
        if (!resolvedBeatFrames?.length && typeof args.audioAnalysisAssetId === "string") {
          const analysis = analyzeAudioTrack(workspace, projectId, args.audioAnalysisAssetId);
          resolvedBeatFrames = analysis.beatFrames;
        }
        const out = await syncAudioTimeline(workspace, projectId, {
          paddingSec: typeof args.paddingSec === "number" ? args.paddingSec : undefined,
          generateMissingForNarration:
            typeof args.generateMissingForNarration === "boolean"
              ? args.generateMissingForNarration
              : undefined,
          generateCaptions:
            typeof args.generateCaptions === "boolean" ? args.generateCaptions : undefined,
          generateSubtitleCues:
            typeof args.generateSubtitleCues === "boolean" ? args.generateSubtitleCues : undefined,
          maxCueChars: typeof args.maxCueChars === "number" ? args.maxCueChars : undefined,
          overwriteSubtitleCues:
            typeof args.overwriteSubtitleCues === "boolean"
              ? args.overwriteSubtitleCues
              : undefined,
          ttsProvider,
          resolveTtsProvider: buildProvider,
          voice,
          rate,
          pitch,
          speed,
          instructions,
          snapToBeats: typeof args.snapToBeats === "boolean" ? args.snapToBeats : undefined,
          beatFrames: resolvedBeatFrames,
        });
        const compact = args.compact === true;
        return {
          data: compact
            ? {
                ok: true,
                projectId,
                syncedShots: out.syncedShots,
                revision: out.project.revision,
                contentHash: out.project.contentHash,
                totalFrames: totalStoryboardFrames(out.project.storyboard),
              }
            : out,
        };
      }
      if (action === "transcribe_asr") {
        const result = await transcribeAudioAssetAsr(workspace, projectId, {
          sourceAssetId: String(args.sourceAssetId ?? args.assetId ?? ""),
          repoRoot,
          model: typeof args.model === "string" ? args.model : undefined,
          language: typeof args.language === "string" ? args.language : undefined,
          device: typeof args.device === "string" ? args.device : undefined,
          computeType: typeof args.computeType === "string" ? args.computeType : undefined,
          assetId: typeof args.outputAssetId === "string" ? args.outputAssetId : undefined,
        });
        return { data: result };
      }
      throw new Error(`Unknown audio_manage action '${action}'`);
    },

    reference_manage: async (args) => {
      const action = String(args.action ?? "inspect");
      const projectId = String(args.projectId ?? "");
      if (action === "generate") {
        let prompt = typeof args.prompt === "string" ? args.prompt : undefined;
        let negativePrompt =
          typeof args.negativePrompt === "string" ? args.negativePrompt : undefined;
        let referenceImages = Array.isArray(args.referenceImages)
          ? (args.referenceImages as ReferenceImageInput[])
          : undefined;
        if (
          !prompt &&
          !args.blueprint &&
          (args.promptSpec || typeof args.promptSpecId === "string")
        ) {
          const saved =
            typeof args.promptSpecId === "string"
              ? store.getPromptSpec(args.promptSpecId)
              : undefined;
          if (typeof args.promptSpecId === "string" && !saved) {
            throw new Error(`Unknown prompt spec '${args.promptSpecId}'.`);
          }
          const rawSpec = args.promptSpec
            ? PromptSpecInputSchema.parse(args.promptSpec)
            : saved!.spec;
          const project = workspace.loadProject(projectId);
          const effectiveBible =
            saved?.bible ??
            (args.inheritStyleBible !== false
              ? styleBibleToProjectBible(project.storyboard.styleBible, {
                  category: project.storyboard.category,
                })
              : undefined);
          const compiled = compilePromptSpec(rawSpec, { bible: effectiveBible });
          const errors = compiled.lintIssues.filter((issue) => issue.severity === "error");
          if (errors.length > 0 && args.allowLintErrors !== true) {
            throw new Error(
              `PromptSpec validation failed with ${errors.length} error(s): ${errors
                .map((issue) => `[${issue.code}] ${issue.message}`)
                .join("; ")} (fix the issue or pass allowLintErrors=true to override).`,
            );
          }
          const diffusionDirectives =
            compiled.executionTokens?.forDiffusion?.conciseStyleDirectives?.filter(Boolean) ?? [];
          prompt =
            diffusionDirectives.length > 0 &&
            !compiled.positivePrompt.includes(diffusionDirectives[0]!)
              ? `${compiled.positivePrompt}\nStyle directives: ${diffusionDirectives.join(", ")}`
              : compiled.positivePrompt;
          const mergedNegatives = [
            ...new Set(
              [
                negativePrompt,
                compiled.negativePrompt,
                ...(compiled.executionTokens?.forDiffusion?.antiDriftNegatives ?? []),
              ]
                .filter((s): s is string => typeof s === "string" && s.trim().length > 0)
                .flatMap((s) =>
                  s
                    .split(",")
                    .map((p) => p.trim())
                    .filter(Boolean),
                ),
            ),
          ];
          negativePrompt = mergedNegatives.length > 0 ? mergedNegatives.join(", ") : undefined;
          if (referenceImages === undefined) {
            const mapped = mapCompiledReferenceBindings(compiled.referenceBindings, rawSpec);
            if (mapped.length > 0) referenceImages = mapped;
          }
        }
        if (!prompt && !args.blueprint && typeof args.shotId === "string" && args.shotId.trim()) {
          try {
            const compiledSbPath = resolveContainedPath(
              workspace.getProjectPaths(projectId).projectDir,
              "prompts/compiled-storyboard.json",
            );
            if (fs.statSync(compiledSbPath, { throwIfNoEntry: false })?.isFile()) {
              const compiledSb = JSON.parse(fs.readFileSync(compiledSbPath, "utf8")) as {
                antiDriftNegatives?: string[];
                executionTokens?: { forDiffusion?: { conciseStyleDirectives?: string[] } };
                shots?: Record<
                  string,
                  {
                    positivePrompt?: string;
                    negativePrompt?: string;
                    executionTokens?: { forDiffusion?: { conciseStyleDirectives?: string[] } };
                  }
                >;
              };
              const shotEntry = compiledSb.shots?.[args.shotId.trim()];
              if (shotEntry?.positivePrompt) {
                const directives =
                  shotEntry.executionTokens?.forDiffusion?.conciseStyleDirectives ??
                  compiledSb.executionTokens?.forDiffusion?.conciseStyleDirectives ??
                  [];
                prompt =
                  directives.length > 0
                    ? `${shotEntry.positivePrompt}\nStyle directives: ${directives.join(", ")}`
                    : shotEntry.positivePrompt;
                const mergedNeg = [
                  ...new Set(
                    [
                      negativePrompt,
                      shotEntry.negativePrompt,
                      ...(compiledSb.antiDriftNegatives ?? []),
                    ].filter((s): s is string => typeof s === "string" && s.trim().length > 0),
                  ),
                ];
                negativePrompt = mergedNeg.length > 0 ? mergedNeg.join(", ") : undefined;
              }
            }
          } catch {
            // Optional fallback to compiled storyboard shot prompt.
          }
        }
        if (!prompt && !args.blueprint) {
          throw new Error(
            "reference_manage(generate) requires 'prompt', 'blueprint', 'promptSpec', or 'promptSpecId'.",
          );
        }
        const promptGate =
          args.promptGateMode === "strict" || args.promptGateMode === "advisory"
            ? evaluateProjectPromptGate(
                projectId,
                args.promptGateMode,
                args.allowGateOverride === true,
              )
            : undefined;
        const effectiveInput = {
          ...(args as Record<string, unknown>),
          prompt,
          negativePrompt,
          ...(referenceImages ? { referenceImages } : {}),
        };
        const outcome = await executeReferenceGenerationNode(
          workspace,
          readLegacyConfig(),
          projectId,
          effectiveInput as any,
          repoRoot,
        );
        const previewPath =
          outcome.status !== "delegate_to_brain" && outcome.reference?.previewImageRelativePath
            ? resolveContainedPath(
                workspace.getProjectPaths(projectId).projectDir,
                outcome.reference.previewImageRelativePath,
              )
            : undefined;
        return {
          data: promptGate ? { ...outcome, promptGate } : outcome,
          inlineImages:
            args.returnImage !== false && previewPath
              ? [{ path: previewPath, mimeType: "image/png" }]
              : undefined,
        };
      }
      if (action === "import") {
        let sourcePath =
          typeof args.sourcePath === "string" && args.sourcePath.trim()
            ? path.resolve(args.sourcePath)
            : undefined;
        let anchorPrompt: string | undefined;
        let anchorProviderId: string | undefined;
        if (!sourcePath && typeof args.styleAnchorId === "string") {
          const anchor = findPreset(repoRoot, "style-anchors", args.styleAnchorId, {
            assetPacks: readLegacyConfig().assetPacks,
          });
          sourcePath = resolvePresetFile(repoRoot, "style-anchors", anchor);
          anchorPrompt = anchor.prompt;
          anchorProviderId = "style-anchors";
        }
        if (!sourcePath) {
          throw new Error("reference_manage(import) requires 'sourcePath' or 'styleAnchorId'.");
        }
        const reference = importReference(workspace, projectId, {
          sourcePath,
          scope: (args.scope as any) ?? (typeof args.shotId === "string" ? "shot" : "project"),
          shotId: typeof args.shotId === "string" ? args.shotId : undefined,
          role: (args.role as any) ?? "style_reference",
          prompt: typeof args.prompt === "string" ? args.prompt : anchorPrompt,
          providerId: typeof args.providerId === "string" ? args.providerId : anchorProviderId,
          model: typeof args.model === "string" ? args.model : undefined,
          seed: typeof args.seed === "number" ? args.seed : undefined,
          notes: typeof args.notes === "string" ? args.notes : undefined,
          promoteToAsset:
            typeof args.promoteToAsset === "boolean" ? args.promoteToAsset : undefined,
          assetId: typeof args.assetId === "string" ? args.assetId : undefined,
          bindToShotProp: typeof args.bindToShotProp === "string" ? args.bindToShotProp : undefined,
        });
        const previewPath = resolveContainedPath(
          workspace.getProjectPaths(projectId).projectDir,
          reference.previewImageRelativePath,
        );
        return {
          data: reference,
          inlineImages:
            args.returnImage !== false && fs.existsSync(previewPath)
              ? [{ path: previewPath, mimeType: "image/png" }]
              : undefined,
        };
      }
      if (action === "inspect") {
        const found = inspectReference(workspace, projectId, String(args.referenceId ?? ""));
        return {
          data: found.reference,
          inlineImages:
            args.returnImage !== false && fs.existsSync(found.previewAbsolutePath)
              ? [{ path: found.previewAbsolutePath, mimeType: "image/png" }]
              : undefined,
        };
      }
      if (action === "sheet") {
        const res = renderReferenceSheet(workspace, projectId, {
          scope: (args.scope as any) ?? "all",
        });
        return {
          data: res,
          inlineImages:
            args.returnImage !== false && res.absolutePath
              ? [{ path: res.absolutePath, mimeType: "image/png" }]
              : undefined,
        };
      }
      if (action === "compare") {
        const compared = await compareShotWithReference(workspace, renderer, projectId, {
          shotId: String(args.shotId ?? ""),
          referenceId: typeof args.referenceId === "string" ? args.referenceId : undefined,
          frame: typeof args.frame === "number" ? args.frame : undefined,
          scale: typeof args.scale === "number" ? args.scale : undefined,
        });
        const cmpPath = resolveContainedPath(
          workspace.getProjectPaths(projectId).projectDir,
          compared.comparison.comparisonImageRelativePath,
        );
        return {
          data: compared.comparison,
          inlineImages:
            args.returnImage !== false && fs.existsSync(cmpPath)
              ? [{ path: cmpPath, mimeType: "image/png" }]
              : undefined,
        };
      }
      if (action === "promote") {
        return {
          data: promoteReferenceToAsset(workspace, projectId, String(args.referenceId ?? ""), {
            assetId: typeof args.assetId === "string" ? args.assetId : undefined,
            filename: typeof args.filename === "string" ? args.filename : undefined,
            bindToShotProp:
              typeof args.bindToShotProp === "string" ? args.bindToShotProp : undefined,
            targetShotId: typeof args.targetShotId === "string" ? args.targetShotId : undefined,
          }),
        };
      }
      if (action === "analyze_video") {
        const res = await analyzeReferenceVideo(workspace, projectId, {
          sourceAssetId:
            typeof args.sourceAssetId === "string"
              ? args.sourceAssetId
              : typeof args.assetId === "string"
                ? args.assetId
                : undefined,
          sourcePath: typeof args.sourcePath === "string" ? args.sourcePath : undefined,
          sceneThreshold: typeof args.sceneThreshold === "number" ? args.sceneThreshold : undefined,
          minSegmentSec: typeof args.minSegmentSec === "number" ? args.minSegmentSec : undefined,
          maxSegments: typeof args.maxSegments === "number" ? args.maxSegments : undefined,
          analyzeAudio: args.analyzeAudio !== false,
          runAsr: args.runAsr === true,
          asrModel: typeof args.asrModel === "string" ? args.asrModel : undefined,
          asrLanguage: typeof args.asrLanguage === "string" ? args.asrLanguage : undefined,
          repoRoot,
          breakdownId: typeof args.breakdownId === "string" ? args.breakdownId : undefined,
        });
        return {
          data: res,
          inlineImages:
            args.returnImage !== false && fs.existsSync(res.contactSheetPath)
              ? [{ path: res.contactSheetPath, mimeType: "image/png" }]
              : undefined,
        };
      }
      if (action === "build_replication_draft") {
        const breakdown = loadReferenceBreakdown(
          workspace,
          projectId,
          typeof args.breakdownId === "string" ? args.breakdownId : undefined,
        );
        const mode =
          args.mode === "code" || args.mode === "diffusion" || args.mode === "hybrid"
            ? args.mode
            : "hybrid";
        const draft = await buildReplicationDraft(workspace, projectId, breakdown, {
          breakdownId: breakdown.breakdownId,
          mode,
          title: typeof args.title === "string" ? args.title : undefined,
          aspectPreset:
            args.aspectPreset === "16:9" ||
            args.aspectPreset === "9:16" ||
            args.aspectPreset === "1:1"
              ? args.aspectPreset
              : undefined,
          targetFps: typeof args.targetFps === "number" ? args.targetFps : undefined,
          targetDurationScale:
            typeof args.targetDurationScale === "number" ? args.targetDurationScale : undefined,
          snapToBeats: args.snapToBeats === true,
          autoSlicePacingVideos: args.autoSlicePacingVideos !== false,
          registerReferences: args.registerReferences !== false,
          providerId: typeof args.providerId === "string" ? args.providerId : undefined,
          segmentAnnotations: Array.isArray(args.segmentAnnotations)
            ? (args.segmentAnnotations as any[])
            : undefined,
          applyToStoryboard: args.applyToStoryboard === true,
        });
        return { data: draft };
      }
      if (action === "compare_video") {
        const breakdown =
          typeof args.breakdownId === "string" && args.breakdownId.trim()
            ? loadReferenceBreakdown(workspace, projectId, args.breakdownId)
            : typeof args.referencePath !== "string" && typeof args.sourcePath !== "string"
              ? loadReferenceBreakdown(workspace, projectId)
              : undefined;
        const candidatePath =
          typeof args.candidatePath === "string" && args.candidatePath.trim()
            ? path.resolve(args.candidatePath)
            : typeof args.candidateAssetId === "string" && args.candidateAssetId.trim()
              ? workspace.resolveAssetAbsolutePath(projectId, args.candidateAssetId.trim())
              : "";
        if (!candidatePath) {
          throw new Error(
            "reference_manage(compare_video) requires 'candidatePath' or 'candidateAssetId'.",
          );
        }
        const projectPaths = workspace.getProjectPaths(projectId);
        const report = await compareVideoSequences({
          breakdown,
          referenceVideoPath:
            typeof args.referencePath === "string"
              ? args.referencePath
              : typeof args.sourcePath === "string"
                ? args.sourcePath
                : undefined,
          candidateVideoPath: candidatePath,
          outputDir: path.join(projectPaths.comparisonsDir, "sequences"),
          sampleCount: typeof args.sampleCount === "number" ? args.sampleCount : undefined,
          sceneThreshold: typeof args.sceneThreshold === "number" ? args.sceneThreshold : undefined,
        });
        return {
          data: report,
          inlineImages:
            args.returnImage !== false && fs.existsSync(report.comparisonStripPath)
              ? [{ path: report.comparisonStripPath, mimeType: "image/png" }]
              : undefined,
        };
      }
      throw new Error(`Unknown reference_manage action '${action}'`);
    },

    web_capture: async (args) => {
      const action = String(args.action ?? "still");
      const projectId = String(args.projectId ?? "");
      if (action === "still") {
        const res = await captureUiPage(workspace, projectId, args as any);
        const abs = workspace.resolveAssetAbsolutePath(projectId, res.asset.id);
        return {
          data: res,
          inlineImages:
            args.returnImage !== false ? [{ path: abs, mimeType: "image/png" }] : undefined,
        };
      }
      if (action === "record") {
        return { data: await recordWebScene(workspace, projectId, { ...args, repoRoot } as any) };
      }
      throw new Error(`Unknown web_capture action '${action}'`);
    },

    media_produce: createMediaProduceHandler({
      repoRoot,
      dataRoot,
      workspace,
      store,
      videoAdapter,
      diffusionAdapter,
      readLegacyConfig,
      activeDiffusionControllers,
    }),

    render_media: async (args) => {
      const action = String(args.action ?? "still");
      const projectId = String(args.projectId ?? "");
      if (action === "still") {
        const rendered = await renderer.renderShotStill(projectId, String(args.shotId ?? ""), {
          repoRoot,
          frame: typeof args.frame === "number" ? args.frame : undefined,
          scale: typeof args.scale === "number" ? args.scale : undefined,
          imageFormat: "png",
        });
        return {
          data: rendered,
          inlineImages:
            args.returnImage !== false
              ? [{ path: rendered.absolutePath, mimeType: "image/png" }]
              : undefined,
        };
      }
      if (action === "preview_sheet") {
        const rendered = await renderer.renderStoryboardPreviewSheet(projectId, {
          repoRoot,
          scale: typeof args.scale === "number" ? args.scale : 0.45,
          sampleMode:
            args.sampleMode === "mid" || args.sampleMode === "tri" || args.sampleMode === "seam"
              ? args.sampleMode
              : undefined,
          columns: typeof args.columns === "number" ? args.columns : undefined,
          maxShots: typeof args.maxShots === "number" ? args.maxShots : undefined,
          lutId: typeof args.lutId === "string" ? args.lutId : undefined,
          force: args.force === true,
        });
        return {
          data: rendered,
          inlineImages:
            args.returnImage !== false
              ? [{ path: rendered.absolutePath, mimeType: "image/png" }]
              : undefined,
        };
      }
      if (action === "shot") {
        return {
          data: await renderer.renderShotPreview(projectId, String(args.shotId ?? ""), {
            repoRoot,
            scale: typeof args.scale === "number" ? args.scale : undefined,
            lutId: typeof args.lutId === "string" ? args.lutId : undefined,
          }),
        };
      }
      if (action === "final") {
        const opts = {
          repoRoot,
          scale: typeof args.scale === "number" ? args.scale : undefined,
          ensureAudioTrack:
            typeof args.ensureAudioTrack === "boolean" ? args.ensureAudioTrack : undefined,
          codec: typeof args.codec === "string" ? (args.codec as any) : undefined,
          normalizeLoudness: args.normalizeLoudness === true,
          lutId: typeof args.lutId === "string" ? args.lutId : undefined,
          requireVerifiedPreview: args.requireVerifiedPreview === true,
          requiredSampleMode:
            args.requiredSampleMode === "mid" ||
            args.requiredSampleMode === "tri" ||
            args.requiredSampleMode === "seam"
              ? (args.requiredSampleMode as "mid" | "tri" | "seam")
              : undefined,
          expectedPreviewHash:
            typeof args.expectedPreviewHash === "string" ? args.expectedPreviewHash : undefined,
          segmented:
            args.segmented === "auto"
              ? ("auto" as const)
              : typeof args.segmented === "boolean"
                ? args.segmented
                : undefined,
        };
        if (args.async === true) {
          return { data: { async: true, job: renderer.startFinalRenderJob(projectId, opts) } };
        }
        return { data: await renderer.renderFinal(projectId, opts) };
      }
      if (action === "status") {
        if (typeof args.jobId === "string" && args.jobId.trim()) {
          const job = renderer.getRenderJob(args.jobId);
          if (!job) throw new Error(`Unknown render job '${args.jobId}'`);
          return { data: { job } };
        }
        return { data: { jobs: renderer.listRenderJobs(projectId || undefined) } };
      }
      if (action === "cancel") {
        return { data: { job: renderer.cancelRenderJob(String(args.jobId ?? "")) } };
      }
      if (action === "batch") {
        return {
          data: await runBatchRender(workspace, renderer, qcVerifier, args as any),
        };
      }
      throw new Error(`Unknown render_media action '${action}'`);
    },

    qc_and_report: async (args) => {
      const action = String(args.action ?? "verify_qc");
      const projectId = String(args.projectId ?? "");
      if (action === "verify_qc") {
        const report = qcVerifier.verifyProject(projectId, {
          sampleMode: (args.sampleMode as any) ?? "per_shot",
          requireAudio: typeof args.requireAudio === "boolean" ? args.requireAudio : undefined,
          strictDelivery:
            typeof args.strictDelivery === "boolean" ? args.strictDelivery : undefined,
        });
        const sheetPath = path.join(
          workspace.getProjectPaths(projectId).projectDir,
          report.contactSheetRelativePath,
        );
        return {
          data: report,
          inlineImages:
            args.returnImage !== false && fs.existsSync(sheetPath)
              ? [{ path: sheetPath, mimeType: "image/png" }]
              : undefined,
        };
      }
      if (action === "show_qc") {
        return { data: qcVerifier.showQc(projectId) };
      }
      if (action === "keyframes") {
        const shown = qcVerifier.showQc(projectId);
        const dir = workspace.getProjectPaths(projectId).projectDir;
        const sheet = path.join(dir, shown.report.contactSheetRelativePath);
        return {
          data: {
            contactSheet: sheet,
            keyframes: shown.report.keyframeRelativePaths.map((p: string) => path.join(dir, p)),
          },
          inlineImages:
            args.returnImage !== false && fs.existsSync(sheet)
              ? [{ path: sheet, mimeType: "image/png" }]
              : undefined,
        };
      }
      if (action === "submit_review") {
        const raw =
          args.review && typeof args.review === "object" && !Array.isArray(args.review)
            ? (args.review as Record<string, unknown>)
            : (args as Record<string, unknown>);
        const rawVerdict = String(raw.verdict ?? "approve")
          .trim()
          .toLowerCase()
          .replace(/[\s-]+/g, "_");
        const normalizedVerdict =
          rawVerdict === "approve" ||
          rawVerdict === "approved" ||
          rawVerdict === "pass" ||
          rawVerdict === "passed" ||
          rawVerdict === "ok"
            ? "approve"
            : rawVerdict === "revise" ||
                rawVerdict === "fail" ||
                rawVerdict === "failed" ||
                rawVerdict === "reject" ||
                rawVerdict === "rejected" ||
                rawVerdict === "changes_requested"
              ? "revise"
              : raw.verdict;
        const existingReviews = workspace.listVisualReviews(projectId);
        const existingMaxRound = existingReviews.reduce(
          (max, item) => Math.max(max, item.round),
          0,
        );
        const rawAffected = Array.isArray(raw.affectedShotIds)
          ? raw.affectedShotIds.map((id) => String(id).trim()).filter(Boolean)
          : undefined;
        const validCategories = new Set([
          "layout",
          "legibility",
          "timing",
          "brand",
          "content",
          "other",
        ]);
        const normalizedIssues = Array.isArray(raw.issues)
          ? raw.issues.map((entry) => {
              const item =
                entry && typeof entry === "object" && !Array.isArray(entry)
                  ? (entry as Record<string, unknown>)
                  : { message: String(entry ?? "") };
              const msg = String(item.message ?? item.description ?? "Visual issue noted")
                .trim()
                .slice(0, 300);
              const rawSev = String(item.severity ?? "suggestion")
                .trim()
                .toLowerCase();
              const severity =
                rawSev === "blocking" || rawSev === "error" || rawSev === "critical"
                  ? "blocking"
                  : "suggestion";
              const rawCat = String(item.category ?? "other")
                .trim()
                .toLowerCase();
              const category = validCategories.has(rawCat) ? rawCat : "other";
              const shotId =
                typeof item.shotId === "string" && item.shotId.trim()
                  ? item.shotId.trim()
                  : (rawAffected?.[0] ?? "project");
              const suggestedFix = String(
                item.suggestedFix ?? item.fix ?? (msg || "Adjust shot framing or styling"),
              )
                .trim()
                .slice(0, 300);
              return {
                shotId,
                severity,
                category,
                message: msg || "Visual issue noted",
                suggestedFix: suggestedFix || "Adjust shot framing or styling",
              };
            })
          : [];
        const derivedAffectedShotIds = rawAffected ?? [
          ...new Set(normalizedIssues.map((i) => i.shotId).filter((id) => id !== "project")),
        ];
        const summaryText =
          typeof raw.summary === "string" && raw.summary.trim()
            ? raw.summary.trim().slice(0, 600)
            : normalizedVerdict === "approve"
              ? "Visual review approved."
              : "Visual review requested revisions.";
        const reviewInput = {
          reviewId:
            typeof raw.reviewId === "string" && raw.reviewId.trim()
              ? raw.reviewId.trim()
              : shortId("review"),
          projectId:
            typeof raw.projectId === "string" && raw.projectId.trim()
              ? raw.projectId.trim()
              : projectId,
          round:
            typeof raw.round === "number" && Number.isInteger(raw.round) && raw.round >= 1
              ? raw.round
              : existingMaxRound + 1,
          reviewerExecutor:
            typeof raw.reviewerExecutor === "string" && raw.reviewerExecutor.trim()
              ? raw.reviewerExecutor.trim()
              : typeof raw.reviewer === "string" && raw.reviewer.trim()
                ? raw.reviewer.trim()
                : "external_brain",
          contentHash:
            typeof raw.contentHash === "string" && raw.contentHash.length === 64
              ? raw.contentHash
              : workspace.computeLiveContentHash(projectId),
          verdict: normalizedVerdict,
          summary: summaryText,
          issues: normalizedIssues,
          affectedShotIds: derivedAffectedShotIds,
          createdAt:
            typeof raw.createdAt === "string" && raw.createdAt.trim()
              ? raw.createdAt.trim()
              : new Date().toISOString(),
        };
        const review = VisualReviewReportSchema.parse(reviewInput);
        return { data: workspace.saveVisualReview(projectId, review) };
      }
      if (action === "build_report") {
        const report = reportBuilder.buildReport(projectId);
        if (args.cleanupBuild === true) {
          return {
            data: {
              ...report,
              buildCleanup: cleanupProjectBuild({ workspace, repoRoot, renderer }, projectId),
            },
          };
        }
        return { data: report };
      }
      if (action === "show_report") {
        return { data: reportBuilder.showReport(projectId) };
      }
      if (action === "visual_review") {
        const project = workspace.loadProject(projectId);
        const dir = workspace.getProjectPaths(projectId).projectDir;
        const defaultImages: Array<{ path: string; kind: "contact_sheet" | "keyframe" }> = [];
        let defaultQcPassed: boolean | undefined;
        try {
          const shown = qcVerifier.showQc(projectId);
          defaultQcPassed = shown.report.state === "passed";
          const sheetPath = path.join(dir, shown.report.contactSheetRelativePath);
          if (fs.existsSync(sheetPath)) {
            defaultImages.push({ path: sheetPath, kind: "contact_sheet" });
          }
        } catch {
          // Allow caller-supplied evidence images before full QC exists.
        }
        if (typeof args.jobId === "string" && args.jobId.trim()) {
          const diffLedgerPath = path.join(dir, "diffusion", "jobs.json");
          if (fs.statSync(diffLedgerPath, { throwIfNoEntry: false })?.isFile()) {
            const job = new DiffusionJobLedger(path.join(dir, "diffusion")).get(args.jobId.trim());
            if (job?.verifySummary?.stripPath && fs.existsSync(job.verifySummary.stripPath)) {
              defaultImages.push({ path: job.verifySummary.stripPath, kind: "contact_sheet" });
            }
          }
        }
        if (Array.isArray(args.evidencePaths)) {
          for (const rawPath of args.evidencePaths) {
            if (typeof rawPath !== "string" || !rawPath.trim()) continue;
            const resolved = path.isAbsolute(rawPath) ? rawPath : path.resolve(dir, rawPath);
            if (fs.statSync(resolved, { throwIfNoEntry: false })?.isFile()) {
              const lower = path.basename(resolved).toLowerCase();
              defaultImages.push({
                path: resolved,
                kind:
                  lower.includes("strip") || lower.includes("sheet") ? "contact_sheet" : "keyframe",
              });
            }
          }
        }
        const styleFidelityChecks: string[] = Array.isArray(args.styleFidelityChecks)
          ? args.styleFidelityChecks.filter((s): s is string => typeof s === "string")
          : [];
        if (styleFidelityChecks.length === 0) {
          try {
            const specFile = resolveContainedPath(dir, "prompts/compiled-spec.json");
            if (fs.statSync(specFile, { throwIfNoEntry: false })?.isFile()) {
              const parsedSpec = JSON.parse(fs.readFileSync(specFile, "utf8")) as {
                executionTokens?: {
                  forVisualReviewer?:
                    | string[]
                    | {
                        styleFidelityChecks?: string[];
                        mustRejectArtifacts?: string[];
                      };
                };
              };
              const revTokens = parsedSpec.executionTokens?.forVisualReviewer;
              if (Array.isArray(revTokens)) {
                styleFidelityChecks.push(
                  ...revTokens.filter(
                    (entry): entry is string =>
                      typeof entry === "string" && entry.trim().length > 0,
                  ),
                );
              } else if (revTokens) {
                if (revTokens.styleFidelityChecks?.length) {
                  styleFidelityChecks.push(...revTokens.styleFidelityChecks);
                }
                if (revTokens.mustRejectArtifacts?.length) {
                  styleFidelityChecks.push(
                    ...revTokens.mustRejectArtifacts.map((a) => `Reject artifact: ${a}`),
                  );
                }
              }
            }
          } catch {
            // Optional compiled-spec.json enrichment for visual reviewer.
          }
        }
        const evidence = PlatformVisualEvidenceBundleSchema.parse({
          domain: "media",
          projectId,
          evidenceImages: defaultImages,
          qcPassed: typeof args.qcPassed === "boolean" ? args.qcPassed : defaultQcPassed,
          styleFidelityChecks,
          ...((args.evidence as Record<string, unknown> | undefined) ?? {}),
        });
        const reviewResult = await dispatchPlatformVisualReview({
          repoRoot,
          dataRoot,
          evidence,
          brief:
            typeof args.brief === "string"
              ? args.brief
              : `Audit video deliverables for project '${project.name}' (${project.storyboard.title}).`,
          executorId: typeof args.executorId === "string" ? args.executorId : undefined,
          model: typeof args.model === "string" ? args.model : undefined,
          effort: typeof args.effort === "string" ? args.effort : undefined,
          dryRun: args.dryRun === true,
        });
        return { data: reviewResult };
      }
      throw new Error(`Unknown qc_and_report action '${action}'`);
    },

    worker_and_handoff: async (args) => {
      const action = String(args.action ?? "worker_probe");
      if (action === "worker_probe") {
        return {
          data: await runPreflightCheck({
            repoRoot,
            pluginsConfigPath: options.legacyPluginsConfigPath,
            targets: Array.isArray(args.targets) ? (args.targets as string[]) : undefined,
            probeMode:
              args.probeMode === "live" || args.probeMode === "fast" ? args.probeMode : undefined,
          }),
        };
      }
      if (action === "worker_start") {
        const projectId = String(args.projectId ?? "");
        const promptGate =
          projectId && (args.promptGateMode === "strict" || args.promptGateMode === "advisory")
            ? evaluateProjectPromptGate(
                projectId,
                args.promptGateMode,
                args.allowGateOverride === true,
              )
            : undefined;
        const orch = requireOrchestrator();
        const dispatchOpts = {
          projectId,
          triggeredBy: "external_brain" as const,
          role: String(args.role ?? "shot_coder") as any,
          brief: String(args.taskBrief ?? args.brief ?? ""),
          shotId: typeof args.shotId === "string" ? args.shotId : undefined,
          directorMode:
            typeof args.directorMode === "string" ? (args.directorMode as any) : undefined,
          executorId:
            typeof args.executorId === "string"
              ? args.executorId
              : typeof args.executor === "string"
                ? args.executor
                : undefined,
          fallbackExecutorId:
            args.fallbackExecutorId === null || typeof args.fallbackExecutorId === "string"
              ? (args.fallbackExecutorId as string | null)
              : undefined,
          model: typeof args.model === "string" ? args.model : undefined,
          effort: typeof args.effort === "string" ? (args.effort as any) : undefined,
          skills: Array.isArray(args.skills) ? (args.skills as string[]) : undefined,
          mcps: Array.isArray(args.mcps) ? (args.mcps as string[]) : undefined,
          attachments: Array.isArray(args.attachments) ? (args.attachments as string[]) : undefined,
          includeVideoCreatorMcp:
            typeof args.includeVideoCreatorMcp === "boolean"
              ? args.includeVideoCreatorMcp
              : undefined,
          autoApply: typeof args.autoApply === "boolean" ? args.autoApply : undefined,
          smokePreview: typeof args.smokePreview === "boolean" ? args.smokePreview : undefined,
          maxSelfRepairs: typeof args.maxSelfRepairs === "number" ? args.maxSelfRepairs : undefined,
          timeoutSec: typeof args.timeoutSec === "number" ? args.timeoutSec : undefined,
          idleTimeoutSec: typeof args.idleTimeoutSec === "number" ? args.idleTimeoutSec : undefined,
          dryRun: args.dryRun === true,
        };
        if (args.async === false || args.dryRun === true) {
          const result = await orch.dispatchWorker(dispatchOpts);
          return { data: promptGate ? { ...result, promptGate } : result };
        }
        return {
          data: {
            async: true,
            job: orch.startWorkerJob(dispatchOpts),
            ...(promptGate ? { promptGate } : {}),
          },
        };
      }
      if (action === "worker_batch") {
        const projectId = String(args.projectId ?? "");
        const promptGate =
          projectId && (args.promptGateMode === "strict" || args.promptGateMode === "advisory")
            ? evaluateProjectPromptGate(
                projectId,
                args.promptGateMode,
                args.allowGateOverride === true,
              )
            : undefined;
        const orch = requireOrchestrator();
        const tasks = Array.isArray(args.tasks) ? (args.tasks as any[]) : [];
        const allocationSet = Array.isArray(args.allocationSet)
          ? z.array(WorkerAllocationSlotSchema).parse(args.allocationSet)
          : undefined;
        const batchOpts = {
          projectId,
          triggeredBy: "external_brain" as const,
          tasks,
          allocationSet,
          maxConcurrency: typeof args.maxConcurrency === "number" ? args.maxConcurrency : undefined,
          dryRun: args.dryRun === true,
        };
        if (args.async === false || args.dryRun === true) {
          const result = await orch.dispatchWorkers(batchOpts);
          return { data: promptGate ? { ...result, promptGate } : result };
        }
        return {
          data: {
            async: true,
            ...orch.startWorkerBatch(batchOpts),
            ...(promptGate ? { promptGate } : {}),
          },
        };
      }
      if (action === "worker_wait") {
        const ids = Array.isArray(args.jobIds)
          ? (args.jobIds as string[])
          : typeof args.jobId === "string"
            ? [args.jobId]
            : typeof args.batchId === "string"
              ? jobManager.listJobs({ batchId: args.batchId }).map((j) => j.jobId)
              : [];
        return {
          data: await jobManager.waitForJobs(
            ids,
            typeof args.timeoutMs === "number" ? args.timeoutMs : 30_000,
          ),
        };
      }
      if (action === "worker_status") {
        const jobId = typeof args.jobId === "string" ? args.jobId : "";
        if (jobId) {
          const job = cachedOrchestrator?.getWorkerJob(jobId) ?? jobManager.getJob(jobId);
          if (!job) throw new Error(`Unknown worker job '${jobId}'`);
          return { data: { job } };
        }
        return {
          data: {
            jobs: jobManager.listJobs({
              projectId: typeof args.projectId === "string" ? args.projectId : undefined,
              batchId: typeof args.batchId === "string" ? args.batchId : undefined,
              status:
                typeof args.statusFilter === "string" ? (args.statusFilter as any) : undefined,
              limit: typeof args.limit === "number" ? args.limit : undefined,
            }),
          },
        };
      }
      if (action === "worker_cancel") {
        const jobId = String(args.jobId ?? "");
        return {
          data: cachedOrchestrator
            ? cachedOrchestrator.cancelWorkerJob(jobId)
            : jobManager.cancelJob(jobId),
        };
      }
      if (action === "export_handoff") {
        const sourcePath = path.resolve(String(args.sourcePath ?? ""));
        const handoffProjectId =
          typeof args.projectId === "string" && args.projectId.trim() ? args.projectId.trim() : "";
        const outDir = resolveDomainOutputRoot({
          dataRoot,
          repoRoot,
          toolName: "worker_and_handoff(export_handoff)",
          projectDir: typeof args.projectDir === "string" ? args.projectDir : undefined,
          outputDir: typeof args.outputDir === "string" ? args.outputDir : undefined,
          registeredProjectDir:
            handoffProjectId && workspace.projectExists(handoffProjectId)
              ? workspace.getProjectPaths(handoffProjectId).projectDir
              : undefined,
          subDir: "handoffs",
        }).rootDir;
        return {
          data: exportHandoffBundle({
            outputDir: outDir,
            bundleId: typeof args.bundleId === "string" ? args.bundleId : undefined,
            title: typeof args.title === "string" ? args.title : "Media Asset Handoff",
            producer: {
              domain: "media",
              projectId: handoffProjectId || "media-default",
            },
            assets: [{ sourcePath, kind: (args.kind as any) ?? "video" }],
          }),
        };
      }
      if (action === "import_handoff") {
        const imported = importHandoffBundle(String(args.bundlePath ?? ""), {
          requirePassedChecks: args.requirePassedChecks !== false,
        });
        if (typeof args.projectId === "string" && args.projectId.trim()) {
          const registered = imported.assets.map(({ entry, absolutePath }) =>
            workspace.registerAssetFromFile(args.projectId as string, absolutePath, {
              kind:
                entry.kind === "model_3d"
                  ? "model_3d"
                  : entry.kind === "audio"
                    ? "audio"
                    : entry.kind === "video"
                      ? "video"
                      : "image",
              filename: entry.filename,
            }),
          );
          return { data: { manifest: imported.manifest, registeredAssets: registered } };
        }
        return { data: imported };
      }
      throw new Error(`Unknown worker_and_handoff action '${action}'`);
    },
  };

  return {
    repoRoot,
    dataRoot,
    configPath,
    store,
    workspace,
    renderer,
    qcVerifier,
    reportBuilder,
    readLegacySnapshot,
    readLegacyConfig,
    handlers,
    close: () => store.close(),
  };
}

function toCallToolResult(outcome: MediaToolOutcome): CallToolResult {
  const content: CallToolResult["content"] = [
    { type: "text", text: JSON.stringify(outcome.data, null, 2) },
  ];
  for (const img of outcome.inlineImages ?? []) {
    if (fs.existsSync(img.path)) {
      content.push({
        type: "image",
        data: fs.readFileSync(img.path).toString("base64"),
        mimeType: img.mimeType ?? "image/png",
      });
    }
  }
  return { content };
}

export function createMediaMcpServer(options: MediaServerOptions) {
  const ctx = createMediaHandlers(options);
  const server = new McpServer(
    { name: "agentforge-media", version: "0.4.0" },
    {
      instructions:
        "Standalone Media Studio MCP (Image + Video-Code + Video-Diffusion, 15 consolidated low-token tools). Read skills via media_catalog(read_skill), pass user's absolute projectDir on media_project(create), verify final renders with qc_and_report(verify_qc), and reclaim caches via media_project(cleanup).",
    },
  );

  // Lightweight read-only MCP resources (0 tool schema tokens).
  const mediaResources: Record<string, () => unknown> = {
    skills: () => {
      const snapshot = ctx.readLegacySnapshot(false);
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
      const snapshot = ctx.readLegacySnapshot(false);
      const probeById = new Map(
        snapshot.probes.filter((p) => p.category === "assetPacks").map((p) => [p.id, p]),
      );
      return {
        schemaVersion: 1,
        assetPacks: snapshot.config.assetPacks.map((pack) => ({
          ...pack,
          probe: probeById.get(pack.id),
        })),
        inventory: presetInventory(ctx.repoRoot, { assetPacks: snapshot.config.assetPacks }),
      };
    },
    "resource-library": () =>
      readResourceLibraryCatalog(ctx.repoRoot, ctx.readLegacyConfig().assetPacks),
    "tts-voices": () => listAvailableTtsVoices(ctx.readLegacyConfig()),
  };
  for (const [name, loadData] of Object.entries(mediaResources)) {
    server.registerResource(
      name,
      `videocreator://${name}`,
      { mimeType: "application/json" },
      (requestedUri) => ({
        contents: [
          {
            uri: requestedUri.href,
            mimeType: "application/json",
            text: JSON.stringify(loadData(), null, 2),
          },
        ],
      }),
    );
  }

  const register = <S extends z.ZodRawShape>(
    name: string,
    description: string,
    schema: z.ZodObject<S>,
  ) => {
    server.registerTool(name, { description, inputSchema: schema }, async (args) => {
      try {
        const handler = ctx.handlers[name];
        if (!handler) throw new Error(`Unknown tool '${name}'`);
        return toCallToolResult(await handler(args as Record<string, unknown>));
      } catch (error) {
        if (
          error instanceof ResourceEnableApprovalError ||
          error instanceof ResourceDisabledError
        ) {
          const details =
            error instanceof ResourceEnableApprovalError
              ? { pendingApproval: error.pendingApproval }
              : { category: error.category, resourceId: error.resourceId };
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: JSON.stringify(
                  { ok: false, code: error.code, tool: name, message: error.message, details },
                  null,
                  2,
                ),
              },
            ],
          };
        }
        return buildMcpErrorResult(error, name);
      }
    });
  };

  register(
    "media_env",
    "Inspect, preflight, switch role models, or configure media plugins with approval lock.",
    z.object({
      action: z
        .enum(["info", "registry", "preflight", "configure", "list_models", "switch_model"])
        .default("info"),
      scope: z
        .enum([
          "domain",
          "registry",
          "role_candidate",
          "executor",
          "role_last_used",
          "worker_allocation_set",
        ])
        .optional(),
      detail: z.enum(["summary", "full"]).optional(),
      targets: z.array(z.string()).optional(),
      probeMode: z.enum(["fast", "live"]).optional(),
      category: z.string().optional(),
      patch: z.record(z.string(), z.unknown()).optional(),
      config: z.record(z.string(), z.unknown()).optional(),
      target: z.enum(["auto", "local", "base"]).optional(),
      mergeMode: z.enum(["merge", "replace"]).optional(),
      approveEnable: z.boolean().optional(),
      userApprovedEnableToggle: z.boolean().optional(),
      reason: z.string().optional(),
      approvalNote: z.string().optional(),
      role: PlatformSlotRoleSchema.optional(),
      candidateId: z.string().optional(),
      executorId: z.string().optional(),
      model: z.string().optional(),
      effort: z.enum(["low", "medium", "high", "xhigh", "max", "ultra"]).optional(),
      setAsLastUsed: z.boolean().optional(),
      allocationSet: z.array(WorkerAllocationSlotSchema).min(1).max(16).optional(),
      note: z.string().optional(),
    }),
  );
  register(
    "media_catalog",
    "Browse templates, Remotion components, animation primitives, media library assets, or read built-in SKILL.md docs.",
    z.object({
      action: z
        .enum([
          "templates",
          "components",
          "primitives",
          "search_library",
          "list_skills",
          "read_skill",
        ])
        .default("templates"),
      query: z.string().optional(),
      source: z.string().optional(),
      viewMode: z.enum(["full", "craft_only"]).optional(),
      itemId: z.string().optional(),
      includeSource: z.boolean().optional(),
      sourceFile: z.string().optional(),
      includePresets: z.boolean().optional(),
      packId: z.string().optional(),
      category: z.string().optional(),
      domain: z.string().optional(),
      limit: z.number().int().positive().optional(),
      skillId: z.string().optional(),
      subPath: z.string().optional(),
      relativePath: z.string().optional(),
      includeDisabled: z.boolean().optional(),
    }),
  );
  register(
    "media_project",
    "Create, inspect, list, or clean media projects.",
    z.object({
      action: z.enum(["create", "get", "list", "cleanup", "clear_cache"]).default("list"),
      projectId: z.string().optional(),
      projectDir: z.string().optional().describe("Absolute user dir."),
      projectKind: z.enum(["image", "video"]).optional(),
      title: z.string().optional(),
      name: z.string().optional(),
      templateId: z.string().optional(),
      blankCustom: z.boolean().optional().describe("Template-free custom shell."),
      category: z.string().optional().describe("Video category."),
      theme: z.string().optional(),
      themeOverrides: z.record(z.string(), z.unknown()).optional(),
      proposalBundleId: z.string().optional().describe("Phase-1 bundle id."),
      proposalOptionId: z.string().optional().describe("Option id in bundle."),
      aspect: z.string().optional(),
      width: z.number().int().positive().optional(),
      height: z.number().int().positive().optional(),
      fps: z.number().int().positive().optional(),
      creationMode: z.enum(["direct_generate", "guided_debug"]).optional(),
      storyboard: z.record(z.string(), z.unknown()).optional(),
      storyboardFilePath: z.string().optional(),
      shotId: z.string().optional(),
      dryRun: z.boolean().optional(),
      tempFiles: z.boolean().optional(),
      shotPreviews: z.boolean().optional(),
      shotStills: z.boolean().optional(),
      supersededFinalRenders: z.boolean().optional(),
      comparisons: z.boolean().optional(),
      rejectedDraftClips: z.boolean().optional(),
      unusedAssets: z.boolean().optional(),
      remotionBundles: z.boolean().optional(),
      webpackCache: z.boolean().optional(),
      vitestCache: z.boolean().optional(),
      workerRuns: z.boolean().optional(),
      removeFinalRender: z.boolean().optional(),
    }),
  );
  register(
    "media_ideation",
    "Manage CreativeProposalBundle proposals or dispatch Director.",
    z.object({
      action: z.enum(["save", "get", "list", "select", "dispatch_director"]).default("list"),
      projectId: z.string().optional(),
      domain: z.enum(["image", "video"]).optional(),
      bundleId: z.string().optional(),
      title: z.string().optional(),
      bundle: z.record(z.string(), z.unknown()).optional(),
      bundleFilePath: z.string().optional(),
      selectedProposalId: z.string().optional(),
      notes: z.string().optional(),
      strictRichness: z.boolean().optional(),
      directorMode: DirectorModeSchema.optional(),
      brief: z.string().optional(),
      userStyleNotes: z.string().optional(),
      candidateId: z.string().optional(),
      executorId: z.string().optional(),
      model: z.string().optional(),
      effort: z.string().optional(),
      skills: z.array(z.string()).optional(),
      dryRun: z.boolean().optional(),
    }),
  );
  register(
    "prompt_manage",
    "Evaluate, compile, expand, save, or list Image/Video prompt specs with dual-track routing.",
    z.object({
      action: z
        .enum([
          "evaluate",
          "compile_spec",
          "compile_blueprint",
          "compile_storyboard",
          "expand_contract",
          "save",
          "get",
          "list",
        ])
        .default("evaluate"),
      projectId: z.string().optional(),
      domain: z.enum(["image", "video"]).optional(),
      specId: z.string().optional(),
      title: z.string().optional(),
      spec: z.record(z.string(), z.unknown()).optional(),
      specFilePath: z.string().optional(),
      blueprint: z.record(z.string(), z.unknown()).optional(),
      blueprintFilePath: z.string().optional(),
      brief: z.record(z.string(), z.unknown()).optional(),
      briefFilePath: z.string().optional(),
      bible: z.record(z.string(), z.unknown()).optional(),
      target: z.record(z.string(), z.unknown()).optional(),
      videoProviderId: z.string().optional(),
      inheritStyleBible: z.boolean().optional(),
      genreGrammar: z.array(z.string()).optional(),
      sceneLock: z.string().optional(),
      defaultVisualDriver: z.string().optional(),
      includeExamplePacks: z.boolean().optional(),
      requirePerSceneReference: z.boolean().optional(),
      allowCodeOnlyExemption: z.boolean().optional(),
      gateMode: z.enum(["strict", "advisory"]).optional(),
      enforceGate: z.boolean().optional(),
      allowGateOverride: z.boolean().optional(),
      persist: z.boolean().optional(),
    }),
  );
  register(
    "storyboard_manage",
    "Get, replace, upsert/delete shots, set shot props, or validate a project storyboard.",
    z.object({
      action: z
        .enum(["get", "replace", "upsert_shot", "delete_shot", "set_props", "validate"])
        .default("get"),
      projectId: z.string().optional(),
      shotId: z.string().optional(),
      insertIndex: z.number().int().optional(),
      storyboard: z.record(z.string(), z.unknown()).optional(),
      storyboardFilePath: z.string().optional(),
      shot: z.record(z.string(), z.unknown()).optional(),
      shotFilePath: z.string().optional(),
      props: z.record(z.string(), z.unknown()).optional(),
      compact: z.boolean().optional(),
    }),
  );
  register(
    "shot_code",
    "Write sandboxed Remotion TSX shots, shared modules, or presets.",
    z.object({
      action: z
        .enum(["write_shot", "write_shared", "write_batch", "apply_preset"])
        .default("write_shot"),
      projectId: z.string().min(1),
      shotId: z.string().optional(),
      moduleName: z.string().optional(),
      presetId: z.string().optional(),
      title: z.string().optional(),
      durationInFrames: z.number().int().positive().optional(),
      code: z.string().optional(),
      codeFilePath: z.string().optional(),
      shots: z.array(z.record(z.string(), z.unknown())).optional(),
      props: z.record(z.string(), z.unknown()).optional(),
    }),
  );
  register(
    "asset_manage",
    "Import, derive (trim/crop/slice/extract), delete, or prune assets.",
    z.object({
      action: z
        .enum([
          "import",
          "import_library",
          "delete",
          "prune",
          "trim_video",
          "crop_image",
          "slice_audio",
          "extract_audio",
          "extract_frame",
        ])
        .default("import"),
      projectId: z.string().min(1),
      sourcePath: z.string().optional(),
      source: z.string().optional(),
      id: z.string().optional(),
      itemId: z.string().optional(),
      assetId: z.string().optional(),
      sourceAssetId: z.string().optional(),
      outputAssetId: z.string().optional(),
      kind: z.string().optional(),
      filename: z.string().optional(),
      startSec: z.number().nonnegative().optional(),
      endSec: z.number().positive().optional(),
      durationSec: z.number().positive().optional(),
      timestampSec: z.number().nonnegative().optional(),
      fromEndSec: z.number().nonnegative().optional(),
      frame: z.number().int().nonnegative().optional(),
      fps: z.number().positive().optional(),
      cropRect: z
        .object({
          x: z.number().min(0).max(1),
          y: z.number().min(0).max(1),
          width: z.number().gt(0).max(1),
          height: z.number().gt(0).max(1),
        })
        .optional(),
      focalPoint: z
        .object({
          x: z.number().min(0).max(1),
          y: z.number().min(0).max(1),
        })
        .optional(),
      width: z.number().int().positive().optional(),
      height: z.number().int().positive().optional(),
      fadeInSec: z.number().nonnegative().optional(),
      fadeOutSec: z.number().nonnegative().optional(),
      gainDb: z.number().optional(),
      normalize: z.boolean().optional(),
      mute: z.boolean().optional(),
      format: z.enum(["png", "jpg", "webp", "wav", "mp3"]).optional(),
      sampleRate: z.number().int().min(8000).max(96000).optional(),
      channels: z.union([z.literal(1), z.literal(2)]).optional(),
      engine: z.enum(["auto", "ffmpeg", "imagemagick", "sox"]).optional(),
      returnImage: z.boolean().optional(),
    }),
  );
  register(
    "audio_manage",
    "Analyze audio beats, run ASR, or sync TTS/BGM timeline.",
    z.object({
      action: z.enum(["analyze", "sync_timeline", "transcribe_asr"]).default("analyze"),
      projectId: z.string().min(1),
      assetId: z.string().optional(),
      sourceAssetId: z.string().optional(),
      outputAssetId: z.string().optional(),
      model: z.string().optional(),
      language: z.string().optional(),
      device: z.string().optional(),
      computeType: z.string().optional(),
      fps: z.number().positive().optional(),
      sensitivity: z.number().positive().optional(),
      paddingSec: z.number().nonnegative().optional(),
      generateMissingForNarration: z.boolean().optional(),
      generateCaptions: z.boolean().optional(),
      generateSubtitleCues: z.boolean().optional(),
      maxCueChars: z.number().int().positive().optional(),
      overwriteSubtitleCues: z.boolean().optional(),
      ttsToolId: z.string().optional(),
      ttsProvider: z.string().optional(),
      voice: z.string().optional(),
      rate: z.string().optional(),
      pitch: z.string().optional(),
      speed: z.number().positive().optional(),
      instructions: z.string().optional(),
      responseFormat: z.enum(["wav", "mp3", "opus", "flac"]).optional(),
      snapToBeats: z.boolean().optional(),
      beatFrames: z.array(z.number().int().nonnegative()).optional(),
      audioAnalysisAssetId: z.string().optional(),
      compact: z.boolean().optional(),
    }),
  );
  register(
    "reference_manage",
    "Manage references, video breakdown, replication drafts, and compare.",
    z.object({
      action: z
        .enum([
          "generate",
          "import",
          "inspect",
          "sheet",
          "compare",
          "promote",
          "analyze_video",
          "build_replication_draft",
          "compare_video",
        ])
        .default("inspect"),
      projectId: z.string().min(1),
      referenceId: z.string().optional(),
      promptSpecId: z.string().optional(),
      promptSpec: z.record(z.string(), z.unknown()).optional(),
      blueprint: z.record(z.string(), z.unknown()).optional(),
      styleAnchorId: z.string().optional(),
      prompt: z.string().optional(),
      negativePrompt: z.string().optional(),
      providerId: z.string().optional(),
      inheritStyleBible: z.boolean().optional(),
      inheritProjectReferences: z.boolean().optional(),
      allowLintErrors: z.boolean().optional(),
      targetModelMode: z.string().optional(),
      mediaKind: z.enum(["image", "video"]).optional(),
      model: z.string().optional(),
      seed: z.number().int().optional(),
      width: z.number().int().positive().optional(),
      height: z.number().int().positive().optional(),
      promoteToAsset: z.boolean().optional(),
      bindToShotProp: z.string().optional(),
      targetShotId: z.string().optional(),
      filename: z.string().optional(),
      scope: z.enum(["project", "shot", "all"]).optional(),
      shotId: z.string().optional(),
      role: z.string().optional(),
      sourcePath: z.string().optional(),
      referencePath: z.string().optional(),
      candidatePath: z.string().optional(),
      candidateAssetId: z.string().optional(),
      sourceAssetId: z.string().optional(),
      breakdownId: z.string().optional(),
      sceneThreshold: z.number().positive().optional(),
      minSegmentSec: z.number().positive().optional(),
      maxSegments: z.number().int().positive().max(32).optional(),
      sampleCount: z.number().int().positive().max(16).optional(),
      analyzeAudio: z.boolean().optional(),
      runAsr: z.boolean().optional(),
      asrModel: z.string().optional(),
      asrLanguage: z.string().optional(),
      mode: z.enum(["code", "diffusion", "hybrid"]).optional(),
      title: z.string().optional(),
      aspectPreset: z.enum(["16:9", "9:16", "1:1"]).optional(),
      targetFps: z.number().int().min(15).max(60).optional(),
      targetDurationScale: z.number().positive().optional(),
      snapToBeats: z.boolean().optional(),
      autoSlicePacingVideos: z.boolean().optional(),
      registerReferences: z.boolean().optional(),
      segmentAnnotations: z.array(z.record(z.string(), z.unknown())).optional(),
      applyToStoryboard: z.boolean().optional(),
      referenceImages: z.array(z.record(z.string(), z.unknown())).optional(),
      assetId: z.string().optional(),
      frame: z.number().int().nonnegative().optional(),
      scale: z.number().positive().optional(),
      notes: z.string().optional(),
      returnImage: z.boolean().optional(),
      promptGateMode: z.enum(["strict", "advisory", "off"]).optional(),
      allowGateOverride: z.boolean().optional(),
    }),
  );
  register(
    "web_capture",
    "Capture UI screenshots or recorded web demo clips.",
    z.object({
      action: z.enum(["still", "record"]).default("still"),
      projectId: z.string().min(1),
      url: z.string().optional(),
      htmlContent: z.string().optional(),
      assetId: z.string().optional(),
      filename: z.string().optional(),
      kind: z.enum(["ui_capture", "image"]).optional(),
      waitForSelector: z.string().optional(),
      waitMs: z.number().int().nonnegative().optional(),
      fullPage: z.boolean().optional(),
      actions: z.array(z.record(z.string(), z.unknown())).optional(),
      localDir: z.string().optional(),
      entryFile: z.string().optional(),
      libraryItemId: z.string().optional(),
      clean: z.boolean().optional(),
      frameMode: z.enum(["canvas", "page"]).optional(),
      width: z.number().int().positive().optional(),
      height: z.number().int().positive().optional(),
      durationSec: z.number().positive().optional(),
      fps: z.number().int().positive().optional(),
      returnImage: z.boolean().optional(),
    }),
  );
  register(
    "media_produce",
    "Produce templates, shaders, Manim, diffusion videos, or bind clips.",
    z.object({
      action: z
        .enum([
          "image_template",
          "shader",
          "manim",
          "diffusion_video",
          "provider_capabilities",
          "provider_assets",
          "verify_clip",
          "approve_draft",
          "diffusion_list",
          "diffusion_status",
          "diffusion_cancel",
          "bind_clip",
        ])
        .default("image_template"),
      projectId: z.string().optional(),
      presetId: z.string().optional(),
      props: z.record(z.string(), z.unknown()).optional(),
      imageAssetId: z.string().optional(),
      fontId: z.string().optional(),
      assetId: z.string().optional(),
      output: z.enum(["image", "video"]).optional(),
      width: z.number().int().positive().optional(),
      height: z.number().int().positive().optional(),
      fps: z.number().int().positive().optional(),
      timeSec: z.number().nonnegative().optional(),
      fromAssetId: z.string().optional(),
      toAssetId: z.string().optional(),
      quality: z.enum(["preview", "high"]).optional(),
      promptSpecId: z.string().optional(),
      promptSpec: z.record(z.string(), z.unknown()).optional(),
      prompt: z.string().optional(),
      negativePrompt: z.string().optional(),
      mode: z.enum(["t2v", "i2v", "first_last", "full_ref"]).optional(),
      providerId: z.string().optional(),
      model: z.string().optional(),
      seed: z.number().int().optional(),
      draftOnly: z.boolean().optional(),
      resolution: VideoResolutionSchema.optional(),
      stage: z.enum(["draft", "final"]).optional(),
      poll: z.boolean().optional(),
      noWatermark: z.boolean().optional(),
      providerParams: z.record(z.string(), z.unknown()).optional(),
      includeAccount: z.boolean().optional(),
      assetKind: z.enum(["elements", "motions", "voices", "workflows"]).optional(),
      jobId: z.string().optional(),
      jobIds: z.array(z.string()).optional(),
      draftJobId: z.string().optional(),
      verdict: z.enum(["pending", "approved", "rejected"]).optional(),
      notes: z.string().optional(),
      visualReviewId: z.string().optional(),
      stripSha256: z.string().optional(),
      skipCache: z.boolean().optional(),
      skipStrip: z.boolean().optional(),
      allowUnverified: z.boolean().optional(),
      normalizeStream: z.boolean().optional(),
      skipStrictProbe: z.boolean().optional(),
      maxRetries: z.number().int().min(0).max(3).optional(),
      budget: z
        .object({
          maxTotalJobs: z.number().int().positive().optional(),
          maxDraftJobsPerShot: z.number().int().positive().optional(),
          maxTotalDurationSec: z.number().positive().optional(),
        })
        .optional(),
      firstFrameRefPath: z.string().optional(),
      lastFrameRefPath: z.string().optional(),
      expectedDurationSec: z.number().positive().optional(),
      expectedWidth: z.number().int().positive().optional(),
      expectedHeight: z.number().int().positive().optional(),
      expectedFps: z.number().positive().optional(),
      requireAudio: z.boolean().optional(),
      sourceWorkRef: z.string().optional(),
      workflowId: z.string().optional(),
      referenceUrls: z
        .union([
          z.array(z.object({ role: z.string().min(1), url: z.string().url() })),
          z.record(z.string(), z.string()),
        ])
        .optional(),
      durationSec: z.number().positive().optional(),
      aspectRatio: z.string().optional(),
      generateAudio: z.boolean().optional(),
      referencePaths: z.record(z.string(), z.string()).optional(),
      clipPath: z.string().optional(),
      shotId: z.string().optional(),
      title: z.string().optional(),
      durationInFrames: z.number().int().positive().optional(),
      outputDir: z.string().optional(),
      projectDir: z.string().optional(),
      outputFilename: z.string().optional(),
      returnImage: z.boolean().optional(),
    }),
  );
  register(
    "render_media",
    "Render stills, preview sheets, shot previews, final MP4s, async status/cancel, or batch renders.",
    z.object({
      action: z
        .enum(["still", "preview_sheet", "shot", "final", "status", "cancel", "batch"])
        .default("still"),
      projectId: z.string().optional(),
      projectDir: z.string().optional(),
      shotId: z.string().optional(),
      jobId: z.string().optional(),
      async: z.boolean().optional(),
      frame: z.number().int().nonnegative().optional(),
      scale: z.number().positive().optional(),
      sampleMode: z.enum(["mid", "tri", "seam"]).optional(),
      columns: z.number().int().positive().optional(),
      maxShots: z.number().int().positive().optional(),
      force: z.boolean().optional(),
      ensureAudioTrack: z.boolean().optional(),
      codec: z.string().optional(),
      normalizeLoudness: z.boolean().optional(),
      lutId: z.string().optional(),
      requireVerifiedPreview: z.boolean().optional(),
      requiredSampleMode: z.enum(["mid", "tri", "seam"]).optional(),
      expectedPreviewHash: z.string().optional(),
      segmented: z.union([z.boolean(), z.literal("auto")]).optional(),
      templateId: z.string().optional(),
      rows: z.array(z.record(z.string(), z.unknown())).optional(),
      concurrency: z.number().int().positive().optional(),
      runQc: z.boolean().optional(),
      batchId: z.string().optional(),
      resumeFromBatchDir: z.string().optional(),
      retryFailedOnly: z.boolean().optional(),
      theme: z.string().optional(),
      aspect: z.string().optional(),
      fps: z.number().int().positive().optional(),
      outputDir: z.string().optional(),
      returnImage: z.boolean().optional(),
    }),
  );
  register(
    "qc_and_report",
    "Run machine QC, inspect keyframes, dispatch visual_review, submit reviews, and build/show reports.",
    z.object({
      action: z
        .enum([
          "verify_qc",
          "show_qc",
          "keyframes",
          "visual_review",
          "submit_review",
          "build_report",
          "show_report",
        ])
        .default("verify_qc"),
      projectId: z.string().min(1),
      sampleMode: z.enum(["even", "uniform", "per_shot"]).optional(),
      requireAudio: z.boolean().optional(),
      strictDelivery: z.boolean().optional(),
      cleanupBuild: z.boolean().optional(),
      evidence: z.record(z.string(), z.unknown()).optional(),
      evidencePaths: z.array(z.string()).optional(),
      jobId: z.string().optional(),
      brief: z.string().optional(),
      styleFidelityChecks: z.array(z.string()).optional(),
      qcPassed: z.boolean().optional(),
      executorId: z.string().optional(),
      model: z.string().optional(),
      effort: z.string().optional(),
      dryRun: z.boolean().optional(),
      review: z.record(z.string(), z.unknown()).optional(),
      reviewId: z.string().optional(),
      round: z.number().int().positive().optional(),
      reviewerExecutor: z.string().optional(),
      verdict: z.string().optional(),
      summary: z.string().optional(),
      issues: z.array(z.record(z.string(), z.unknown())).optional(),
      affectedShotIds: z.array(z.string()).optional(),
      returnImage: z.boolean().optional(),
    }),
  );
  register(
    "worker_and_handoff",
    "Run isolated media workers or exchange handoff.v1 bundles.",
    z.object({
      action: z
        .enum([
          "worker_probe",
          "worker_start",
          "worker_batch",
          "worker_wait",
          "worker_status",
          "worker_cancel",
          "export_handoff",
          "import_handoff",
        ])
        .default("worker_probe"),
      projectId: z.string().optional(),
      role: z.string().optional(),
      taskBrief: z.string().optional(),
      brief: z.string().optional(),
      shotId: z.string().optional(),
      directorMode: z.string().optional(),
      executor: z.string().optional(),
      executorId: z.string().optional(),
      fallbackExecutorId: z.string().nullable().optional(),
      model: z.string().optional(),
      effort: z.string().optional(),
      skills: z.array(z.string()).optional(),
      mcps: z.array(z.string()).optional(),
      attachments: z.array(z.string()).optional(),
      includeVideoCreatorMcp: z.boolean().optional(),
      autoApply: z.boolean().optional(),
      smokePreview: z.boolean().optional(),
      maxSelfRepairs: z.number().int().min(0).max(1).optional(),
      timeoutSec: z.number().positive().optional(),
      idleTimeoutSec: z.number().positive().optional(),
      async: z.boolean().optional(),
      dryRun: z.boolean().optional(),
      tasks: z.array(z.record(z.string(), z.unknown())).optional(),
      allocationSet: z.array(WorkerAllocationSlotSchema).min(1).max(16).optional(),
      maxConcurrency: z.number().int().positive().optional(),
      jobId: z.string().optional(),
      jobIds: z.array(z.string()).optional(),
      batchId: z.string().optional(),
      statusFilter: z.string().optional(),
      limit: z.number().int().positive().optional(),
      timeoutMs: z.number().int().positive().optional(),
      targets: z.array(z.string()).optional(),
      probeMode: z.enum(["fast", "live"]).optional(),
      bundlePath: z.string().optional(),
      sourcePath: z.string().optional(),
      kind: z.string().optional(),
      bundleId: z.string().optional(),
      title: z.string().optional(),
      outputDir: z.string().optional(),
      projectDir: z.string().optional(),
      requirePassedChecks: z.boolean().optional(),
      promptGateMode: z.enum(["strict", "advisory", "off"]).optional(),
      allowGateOverride: z.boolean().optional(),
    }),
  );

  const originalClose = server.close.bind(server);
  server.close = async () => {
    try {
      await originalClose();
    } finally {
      ctx.close();
    }
  };

  return { server, ctx };
}
